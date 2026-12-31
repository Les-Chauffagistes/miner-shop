import { createDeletionConsumer } from "@chauffagistes/cmn/deletion";
import { deleteAccount } from "./account-deletion";

// Sur globalThis : un seul consommateur par processus, même si `next dev` recharge les modules.
const globalForConsumer = globalThis as typeof globalThis & { deletionConsumerStarted?: boolean };

/** Démarre la lecture périodique des suppressions de compte (src/instrumentation-node.ts). */
export function startDeletionConsumer(config: { url: string; token: string }): void {
  if (globalForConsumer.deletionConsumerStarted) return;
  globalForConsumer.deletionConsumerStarted = true;
  createDeletionConsumer({ authUrl: config.url, token: config.token, handler: deleteAccount }).start();
}
