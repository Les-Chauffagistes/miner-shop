import { getConfig } from "./server/config";

// Une configuration invalide arrête le processus avec un message clair (le conteneur
// échoue) au lieu de servir des 500. Ignoré pendant `next build`, qui s'exécute sans
// les variables d'exécution.
if (process.env.NEXT_PHASE !== "phase-production-build") {
  let deletion;
  try {
    ({ deletion } = getConfig());
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  if (deletion) {
    const { startDeletionConsumer } = await import("./server/deletion-consumer");
    startDeletionConsumer(deletion);
  } else {
    console.warn("Suppressions de compte désactivées : AUTH_SERVICE_URL et DELETION_TOKEN non définis.");
  }
}
