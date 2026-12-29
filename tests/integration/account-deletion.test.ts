import { describe, expect, it } from "vitest";
import { deleteAccount } from "@/server/account-deletion";
import { findOrCreateUser } from "@/server/auth";
import { prisma } from "./db";
import {
  authUserIdOf,
  barrier,
  changeMachine,
  createBatch,
  createCatalog,
  createCustomerWithEmail,
  createStockBatch,
  createUser,
  manualSale,
  pay,
  placeOrder,
  receiveAndCheck,
  receivePayment,
  restock,
  untilAnotherSessionWaitsOnLock,
  wish,
  writeOrder,
} from "./fixtures";

const authIdOf = async (userId: string) => (await authUserIdOf(prisma, userId)).toString();
const userRow = (userId: string) => prisma.user.findUniqueOrThrow({ where: { id: userId }, include: { addresses: true } });

async function preorderBatch() {
  const catalog = await createCatalog();
  return { catalog, batchId: await createBatch(catalog, { quantity: 5 }) };
}

/** Vente manuelle sur un lot de stock, machine attribuée ; `deliver` la mène jusqu'à la livraison. */
async function soldMachine({ deliver }: { deliver: boolean }) {
  const catalog = await createCatalog();
  const batchId = await createStockBatch(catalog);
  const { machines } = await restock(catalog, batchId, 1);
  await receiveAndCheck(machines[0].id);
  const customer = await createCustomerWithEmail("jean@exemple.fr");
  const orderId = await manualSale({ catalog, batchId, customer, machines: [machines[0].id] });
  if (deliver) {
    for (const logistical of ["in_preparation", "ready", "in_transit", "delivered"] as const) {
      await changeMachine(prisma, machines[0].id, { logistical });
    }
  }
  return { customer, orderId, machineId: machines[0].id, batchId };
}

it("compte inconnu : terminé, et aucun profil ne sera créé", async () => {
  await expect(deleteAccount("42")).resolves.toBeUndefined();
  await expect(findOrCreateUser("42")).rejects.toMatchObject({ code: "account_deleted" });
  await expect(prisma.user.create({ data: { auth_user_id: 42n } })).rejects.toThrow();
  expect(await prisma.user.count()).toBe(0);
});

it("sans commande : profil anonymisé, adresses et wishlists supprimées, idempotent", async () => {
  const catalog = await createCatalog();
  const batchId = await createBatch(catalog, { quantity: 5, status: "survey" });
  const customer = await createCustomerWithEmail("jean@exemple.fr");
  await wish(catalog, batchId, customer);
  const authId = await authIdOf(customer.userId);

  await expect(deleteAccount(authId)).resolves.toBeUndefined();
  await expect(deleteAccount(authId)).resolves.toBeUndefined();

  const user = await userRow(customer.userId);
  expect(user).toMatchObject({ email: null, pseudo: null, addresses: [] });
  expect(user.auth_user_id < 0n).toBe(true);
  expect(user.deleted_at).not.toBeNull();
  expect(await prisma.wishlist.count()).toBe(0);
  expect(await prisma.configuration.count()).toBe(0);
  await expect(findOrCreateUser(authId, "jean")).rejects.toMatchObject({ code: "account_deleted" });
  await expect(prisma.user.update({ where: { id: customer.userId }, data: { email: "a@b.fr" } })).rejects.toThrow();
});

describe("bloquant", () => {
  const blockedBy = async (userId: string, what: RegExp) => {
    const result = await deleteAccount(await authIdOf(userId));
    expect(result?.blocked).toMatch(what);
    expect(result?.blocked).not.toMatch(/@|Client/);
    expect((await userRow(userId)).deleted_at).toBeNull();
    expect(await prisma.accountDeletion.count()).toBe(0);
  };

  it("paiement en attente", async () => {
    const { catalog, batchId } = await preorderBatch();
    const customer = await createUser();
    await placeOrder({ catalog, batchId, customer });
    await blockedBy(customer.userId, /paiement\(s\) en attente/);
  });

  it("commande payée non livrée", async () => {
    const { customer } = await soldMachine({ deliver: false });
    await blockedBy(customer.userId, /non livrée/);
  });

  it("versement partiel sur une facture expirée", async () => {
    const { catalog, batchId } = await preorderBatch();
    const customer = await createUser();
    const orderId = await placeOrder({ catalog, batchId, customer, expiredMinutesAgo: 5 });
    await receivePayment(prisma, orderId, 10n);
    await blockedBy(customer.userId, /versement à traiter/);
  });

  it("commande payée sans machine", async () => {
    const { catalog, batchId } = await preorderBatch();
    const customer = await createUser();
    await pay(await placeOrder({ catalog, batchId, customer }));
    await blockedBy(customer.userId, /non livrée/);
  });
});

it("commande livrée : facture et adresse conservées, données recopiées effacées", async () => {
  const { customer, orderId } = await soldMachine({ deliver: true });
  const authId = await authIdOf(customer.userId);
  await prisma.address.create({
    data: { user_id: customer.userId, full_name: "Autre", line1: "3 rue", postal_code: "69003", city: "Lyon", country: "FR" },
  });

  await expect(deleteAccount(authId)).resolves.toBeUndefined();

  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { billing_address: true, lines: true } });
  expect(order).toMatchObject({ status: "paid", contact_email: null, manual_reason: "Anonymisé" });
  expect(order.created_by_auth_user_id).toBe(1n);
  expect(order.billing_address).toMatchObject({ full_name: "Client Comptoir", line1: "2 quai", phone: null });
  expect(order.lines).toHaveLength(1);
  expect((await userRow(customer.userId)).addresses).toHaveLength(1);
});

it("commande annulée sans versement : adresse effacée, auteur du journal anonymisé", async () => {
  const { catalog, batchId } = await preorderBatch();
  const customer = await createUser();
  const orderId = await placeOrder({ catalog, batchId, customer });
  await prisma.order.update({ where: { id: orderId }, data: { status: "cancelled" } });
  const authId = await authIdOf(customer.userId);

  await expect(deleteAccount(authId)).resolves.toBeUndefined();

  expect((await userRow(customer.userId)).addresses[0]).toMatchObject({ full_name: "Anonymisé", line1: "Anonymisé" });
  const journal = await prisma.orderRefundAddressChange.findFirstOrThrow({ where: { order_id: orderId } });
  expect(journal.actor_auth_user_id).not.toBe(BigInt(authId));
  // Les gardes sont rétablies après la transaction
  await expect(prisma.order.update({ where: { id: orderId }, data: { total_amount: 1n } })).rejects.toThrow();
});

it("commande créée pendant la suppression : la suppression l'attend et refuse", async () => {
  const { catalog, batchId } = await preorderBatch();
  const customer = await createUser();
  const authId = await authIdOf(customer.userId);
  const written = barrier(2);
  const commit = barrier(2);
  const order = prisma.$transaction(async (tx) => {
    await writeOrder(tx, { catalog, batchId, customer });
    await written.wait();
    await commit.wait();
  });
  await written.wait();
  const deletion = deleteAccount(authId);
  await untilAnotherSessionWaitsOnLock();
  await commit.wait();
  await order;
  expect((await deletion)?.blocked).toMatch(/paiement\(s\) en attente/);
});

it("commande demandée après la suppression : refusée par la base", async () => {
  const { catalog, batchId } = await preorderBatch();
  const customer = await createUser();
  await deleteAccount(await authIdOf(customer.userId));
  await expect(
    prisma.$transaction((tx) => writeOrder(tx, { catalog, batchId, customer, refundAddress: null })),
  ).rejects.toThrow();
  expect(await prisma.order.count()).toBe(0);
});
