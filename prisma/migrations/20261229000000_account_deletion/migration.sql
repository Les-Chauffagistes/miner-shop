-- ═════════════════════════════════════════════
-- Suppression de compte publiée par auth-service (src/server/account-deletion.ts).
--   * AccountDeletion : identifiants supprimés, sans aucun lien vers la ligne User. Une nouvelle connexion avec
--     un de ces identifiants ne recrée pas de profil.
--   * La ligne User reste (les factures la référencent) : auth_user_id remplacé par un numéro négatif sans
--     rapport avec l'ancien, e-mail et pseudo effacés.
--   * Les gardes d'immuabilité sont suspendues pour la seule transaction d'anonymisation
--     (set_config('shop.anonymizing', 'on', true)).
-- ═════════════════════════════════════════════

ALTER TABLE "User" ADD COLUMN "deleted_at" TIMESTAMPTZ(6);

CREATE TABLE "AccountDeletion" (
    "auth_user_id" BIGINT NOT NULL,
    "deleted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AccountDeletion_pkey" PRIMARY KEY ("auth_user_id")
);

CREATE SEQUENCE "deleted_account_seq";

ALTER TABLE "User" DROP CONSTRAINT "User_auth_user_id_check";
ALTER TABLE "User" ADD CONSTRAINT "User_auth_user_id_check"
  CHECK (CASE WHEN "deleted_at" IS NULL THEN "auth_user_id" > 0 ELSE "auth_user_id" < 0 END);

-- Journal des adresses de remboursement : l'auteur « user » d'un compte supprimé prend le numéro négatif.
ALTER TABLE "OrderRefundAddressChange" DROP CONSTRAINT "OrderRefundAddressChange_actor_auth_user_id_check";
ALTER TABLE "OrderRefundAddressChange" ADD CONSTRAINT "OrderRefundAddressChange_actor_auth_user_id_check"
  CHECK ("actor_auth_user_id" > 0 OR ("actor" = 'user' AND "actor_auth_user_id" < 0));

-- ─── Aucun profil recréé pour un compte supprimé ───
-- Le même verrou consultatif est pris par l'anonymisation : une création concurrente attend son COMMIT.
CREATE FUNCTION "User_guard_deleted_account"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('account:' || NEW."auth_user_id", 0));
    IF NOT EXISTS (SELECT 1 FROM "AccountDeletion" WHERE "auth_user_id" = NEW."auth_user_id") THEN
      RETURN NEW;
    END IF;
  ELSIF OLD."deleted_at" IS NULL THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'This account was deleted (constraint "Account_deleted")'
    USING ERRCODE = 'check_violation', CONSTRAINT = 'Account_deleted';
END;
$$;

CREATE TRIGGER "User_account_deleted"
  BEFORE INSERT OR UPDATE ON "User"
  FOR EACH ROW WHEN (current_setting('shop.anonymizing', true) IS DISTINCT FROM 'on')
  EXECUTE FUNCTION "User_guard_deleted_account"();

-- ─── Rien de nouveau sur un compte supprimé (requête en cours pendant la suppression) ───
-- La lecture verrouillante attend l'anonymisation et relit la ligne validée. Nom en « account » : ces triggers
-- passent avant les autres BEFORE INSERT (ordre alphabétique).
CREATE FUNCTION "refuse_deleted_account"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  gone timestamptz;
BEGIN
  SELECT "deleted_at" INTO gone FROM "User" WHERE "id" = NEW."user_id" FOR NO KEY UPDATE;
  IF gone IS NOT NULL THEN
    RAISE EXCEPTION 'This account was deleted (constraint "Account_deleted")'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'Account_deleted';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Address_account_active" BEFORE INSERT ON "Address"
FOR EACH ROW EXECUTE FUNCTION "refuse_deleted_account"();
CREATE TRIGGER "Order_account_active" BEFORE INSERT ON "Order"
FOR EACH ROW EXECUTE FUNCTION "refuse_deleted_account"();
CREATE TRIGGER "Wishlist_account_active" BEFORE INSERT ON "Wishlist"
FOR EACH ROW EXECUTE FUNCTION "refuse_deleted_account"();

-- ─── Gardes d'immuabilité suspendues pendant l'anonymisation ───
-- Mêmes triggers (noms, moments, fonctions), avec la seule condition WHEN en plus.
DROP TRIGGER "Address_guard" ON "Address";
CREATE TRIGGER "Address_guard" BEFORE UPDATE ON "Address"
FOR EACH ROW WHEN (current_setting('shop.anonymizing', true) IS DISTINCT FROM 'on')
EXECUTE FUNCTION "Address_guard"();

DROP TRIGGER "Order_guard" ON "Order";
CREATE TRIGGER "Order_guard" BEFORE INSERT OR UPDATE ON "Order"
FOR EACH ROW WHEN (current_setting('shop.anonymizing', true) IS DISTINCT FROM 'on')
EXECUTE FUNCTION "Order_guard"();

DROP TRIGGER "Order_contact_email_frozen" ON "Order";
CREATE TRIGGER "Order_contact_email_frozen" BEFORE UPDATE OF "contact_email" ON "Order"
FOR EACH ROW WHEN (current_setting('shop.anonymizing', true) IS DISTINCT FROM 'on')
EXECUTE FUNCTION "Order_guard_contact_email"();

DROP TRIGGER "Refund_guard" ON "Refund";
CREATE TRIGGER "Refund_guard" BEFORE INSERT OR UPDATE OR DELETE ON "Refund"
FOR EACH ROW WHEN (current_setting('shop.anonymizing', true) IS DISTINCT FROM 'on')
EXECUTE FUNCTION "Refund_guard"();

DROP TRIGGER "OrderRefundAddressChange_append_only" ON "OrderRefundAddressChange";
CREATE TRIGGER "OrderRefundAddressChange_append_only" BEFORE UPDATE OR DELETE ON "OrderRefundAddressChange"
FOR EACH ROW WHEN (current_setting('shop.anonymizing', true) IS DISTINCT FROM 'on')
EXECUTE FUNCTION "OrderRefundAddressChange_guard"();

DROP TRIGGER "OrderLineAssignment_append_only" ON "OrderLineAssignment";
CREATE TRIGGER "OrderLineAssignment_append_only" BEFORE UPDATE OR DELETE ON "OrderLineAssignment"
FOR EACH ROW WHEN (current_setting('shop.anonymizing', true) IS DISTINCT FROM 'on')
EXECUTE FUNCTION "raise_append_only"();

DROP TRIGGER "OrderBlockRelease_append_only" ON "OrderBlockRelease";
CREATE TRIGGER "OrderBlockRelease_append_only" BEFORE UPDATE OR DELETE ON "OrderBlockRelease"
FOR EACH ROW WHEN (current_setting('shop.anonymizing', true) IS DISTINCT FROM 'on')
EXECUTE FUNCTION "raise_append_only"();

DROP TRIGGER "OrderExcessDismissal_append_only" ON "OrderExcessDismissal";
CREATE TRIGGER "OrderExcessDismissal_append_only" BEFORE UPDATE OR DELETE ON "OrderExcessDismissal"
FOR EACH ROW WHEN (current_setting('shop.anonymizing', true) IS DISTINCT FROM 'on')
EXECUTE FUNCTION "raise_append_only"();

DROP TRIGGER "WishlistOptionWithdrawal_append_only" ON "WishlistOptionWithdrawal";
CREATE TRIGGER "WishlistOptionWithdrawal_append_only" BEFORE UPDATE OR DELETE ON "WishlistOptionWithdrawal"
FOR EACH ROW WHEN (current_setting('shop.anonymizing', true) IS DISTINCT FROM 'on')
EXECUTE FUNCTION "raise_append_only"();
