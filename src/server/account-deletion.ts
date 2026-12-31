import type { DeletionResult } from "@chauffagistes/cmn/deletion";
import type { Prisma } from "../../prisma/generated/client";
import { authUserIdToDb } from "./auth";
import { getDb } from "./db";

/**
 * Suppression d'un compte publiée par auth-service (migration *_account_deletion).
 *
 * Refusée (`blocked`) tant qu'une commande n'est pas livrée, qu'un paiement est en cours ou que de l'argent reste
 * à rendre ou à traiter. Sinon le profil est anonymisé ; les factures et les traces d'admin restent.
 * Idempotent et sûr avec plusieurs réplicas.
 */

type Tx = Prisma.TransactionClient;

const ANONYMIZED = "Anonymisé";
const TRANSACTION_TIMEOUT_MS = 30_000;

export async function deleteAccount(authUserId: string): Promise<DeletionResult> {
  const id = authUserIdToDb(authUserId);
  return getDb().$transaction(
    async (tx) => {
      // Même verrou que la création d'un profil (User_guard_deleted_account)
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('account:' || ${id}::bigint, 0))`;
      // FOR UPDATE : attend les commandes et wishlists en cours, et retient les suivantes jusqu'au COMMIT
      const [user] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "User" WHERE "auth_user_id" = ${id} FOR UPDATE`;
      if (user) {
        const reason = await blockingReason(tx, user.id);
        if (reason) return { blocked: reason };
        await anonymize(tx, user.id);
      }
      await tx.accountDeletion.createMany({ data: [{ auth_user_id: id }], skipDuplicates: true });
    },
    { timeout: TRANSACTION_TIMEOUT_MS },
  );
}

/** Raison du refus, sans donnée personnelle (des nombres seulement), ou `null`. */
async function blockingReason(tx: Tx, userId: string): Promise<string | null> {
  // Verrou des factures (utilisateur puis factures, comme partout) : un paiement ne s'enregistre pas pendant la décision
  await tx.$queryRaw`SELECT 1 FROM "Order" WHERE "user_id" = ${userId}::uuid ORDER BY "id" FOR NO KEY UPDATE`;
  const [counts] = await tx.$queryRaw<{ pending: number; undelivered: number; refunds: number; unsettled: number }[]>`
    SELECT
      (SELECT count(*)::int FROM "Order"
        WHERE "user_id" = ${userId}::uuid AND "status" = 'pending_payment' AND "expires_at" > now()) AS "pending",
      (SELECT count(DISTINCT o."id")::int FROM "Order" o
        JOIN "OrderLine" l ON l."order_id" = o."id" AND l."refund_id" IS NULL
        LEFT JOIN "Machine" m ON m."id" = l."machine_id"
        WHERE o."user_id" = ${userId}::uuid AND o."status" = 'paid'
          AND m."logistical_status" IS DISTINCT FROM 'delivered') AS "undelivered",
      (SELECT count(*)::int FROM "Refund" r JOIN "Order" o ON o."id" = r."order_id"
        WHERE o."user_id" = ${userId}::uuid AND r."sent_at" IS NULL) AS "refunds",
      (SELECT count(*)::int FROM "order_payment_balance"
        WHERE "user_id" = ${userId}::uuid AND "unsettled_sats" > 0) AS "unsettled"`;
  const reasons = [
    [counts.pending, "paiement(s) en attente"],
    [counts.undelivered, "commande(s) payée(s) non livrée(s)"],
    [counts.refunds, "remboursement(s) à envoyer"],
    [counts.unsettled, "facture(s) avec un versement à traiter"],
  ].flatMap(([count, what]) => (count ? [`${count} ${what}`] : []));
  return reasons.length ? `Boutique : ${reasons.join(", ")}.` : null;
}

async function anonymize(tx: Tx, userId: string): Promise<void> {
  // Suspend les gardes d'immuabilité, pour cette transaction seulement
  await tx.$executeRaw`SELECT set_config('shop.anonymizing', 'on', true)`;

  const [{ alias }] = await tx.$queryRaw<{ alias: bigint }[]>`SELECT -nextval('deleted_account_seq') AS "alias"`;
  await tx.$executeRaw`
    UPDATE "User" SET "auth_user_id" = ${alias}, "email" = NULL, "pseudo" = NULL, "deleted_at" = now()
    WHERE "id" = ${userId}::uuid`;
  await tx.$executeRaw`
    UPDATE "OrderRefundAddressChange" c SET "actor_auth_user_id" = ${alias}
    FROM "Order" o WHERE o."id" = c."order_id" AND o."user_id" = ${userId}::uuid AND c."actor" = 'user'`;

  await anonymizeAddresses(tx, userId);
  await anonymizeTexts(tx, userId);
  await deleteWishlists(tx, userId);

  await tx.$executeRaw`SELECT set_config('shop.anonymizing', '', true)`;
}

/**
 * Une facture est « comptable » dès que de l'argent a été reçu : ses adresses de facturation et de livraison sont
 * conservées, sans le téléphone. Une commande sans aucun versement garde sa ligne mais plus l'adresse. Une adresse
 * sans commande est supprimée.
 */
async function anonymizeAddresses(tx: Tx, userId: string): Promise<void> {
  await tx.$executeRaw`
    DELETE FROM "Address" a WHERE a."user_id" = ${userId}::uuid
      AND NOT EXISTS (SELECT 1 FROM "Order" o WHERE a."id" IN (o."billing_address_id", o."shipping_address_id"))`;
  await tx.$executeRaw`
    UPDATE "Address" a SET
      "full_name" = ${ANONYMIZED}, "company" = NULL, "line1" = ${ANONYMIZED}, "line2" = NULL,
      "postal_code" = '00000', "city" = ${ANONYMIZED}
    WHERE a."user_id" = ${userId}::uuid
      AND NOT EXISTS (SELECT 1 FROM "Order" o
        WHERE a."id" IN (o."billing_address_id", o."shipping_address_id")
          AND (o."paid_at" IS NOT NULL OR o."received_sats" > 0 OR o."received_cents" > 0))`;
  await tx.$executeRaw`
    UPDATE "Address" SET "phone" = NULL, "archived_at" = coalesce("archived_at", now()) WHERE "user_id" = ${userId}::uuid`;
}

/** Données recopiées sur les factures et commentaires libres qui les concernent. */
async function anonymizeTexts(tx: Tx, userId: string): Promise<void> {
  await tx.$executeRaw`
    UPDATE "Order" SET "contact_email" = NULL,
      "manual_reason" = CASE WHEN "manual_reason" IS NOT NULL THEN ${ANONYMIZED} END
    WHERE "user_id" = ${userId}::uuid`;
  await tx.$executeRaw`
    UPDATE "Refund" r SET "reason" = ${ANONYMIZED}
    FROM "Order" o WHERE o."id" = r."order_id" AND o."user_id" = ${userId}::uuid`;
  await tx.$executeRaw`
    UPDATE "OrderExcessDismissal" d SET "reason" = NULL
    FROM "Order" o WHERE o."id" = d."order_id" AND o."user_id" = ${userId}::uuid`;
  await tx.$executeRaw`UPDATE "OrderBlockRelease" SET "reason" = NULL WHERE "user_id" = ${userId}::uuid`;
  await tx.$executeRaw`
    UPDATE "OrderLineAssignment" a SET "reason" = ${ANONYMIZED}
    FROM "OrderLine" l WHERE l."id" = a."order_line_id" AND l."user_id" = ${userId}::uuid AND a."reason" IS NOT NULL`;
}

/** Wishlists et leurs configurations, sauf celles qu'une ligne de commande référence. */
async function deleteWishlists(tx: Tx, userId: string): Promise<void> {
  const wishlists = await tx.wishlist.findMany({
    where: { user_id: userId, order_lines: { none: {} } },
    select: { id: true, configuration_id: true },
  });
  const ids = wishlists.map((w) => w.id);
  const configurationIds = wishlists.map((w) => w.configuration_id);
  await tx.wishlistOptionWithdrawal.deleteMany({ where: { wishlist_id: { in: ids } } });
  await tx.wishlist.deleteMany({ where: { id: { in: ids } } });
  // Les items suivent (ON DELETE CASCADE)
  await tx.configuration.deleteMany({ where: { id: { in: configurationIds }, order_line: null } });
}
