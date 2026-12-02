/**
 * Seed the local demo library.
 *
 * This script writes synthetic examples only. The content lives in
 * `scripts/demo-content.ts`; every organization, person and figure there is
 * fictional. It never contacts a remote storage provider and never copies
 * customer material.
 *
 * Requirements:
 *   - STORAGE_DRIVER=local (the default)
 *   - AUTH_DATABASE_URL so the active owner created by `/setup` can be found
 *   - MIGRATE_DATABASE_URL so the catalogue is written as `ingest_runtime`
 *
 * Slugs and IDs are fixed, storage keys are rewritten in place, and item rows
 * are upserted, so running this repeatedly does not create duplicate demo
 * items. Changesets are append-only: unchanged content reuses its row, changed
 * content appends a new one. Demo-owned items that the current content no
 * longer lists are pruned in the same transaction, so reseeding an older demo
 * database leaves exactly the current items; non-demo items are untouched.
 *
 * This is the local/dev seeder. The hosted read-only public demo has its own
 * seeder (`pnpm seed:public-demo`) with dedicated environment variables.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { DEMO_COLLECTION, DEMO_ITEMS } from "./demo-content";
import {
  DEFAULT_STORAGE_ROOT,
  prepareItem,
  seedCatalogue,
  writeStorage,
} from "./demo-seed-lib";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(MODULE_DIR, "..");

type OwnerRow = { id: string };

function requiredStorageDriver(): void {
  const driver = process.env.STORAGE_DRIVER?.trim() || "local";
  if (driver !== "local") {
    throw new Error(
      `The demo seed writes local storage only; STORAGE_DRIVER is "${driver}". ` +
        "Set STORAGE_DRIVER=local and rerun pnpm seed:demo.",
    );
  }
}

function databaseUrls(): { authUrl: string; migrateUrl: string } {
  const authUrl = process.env.AUTH_DATABASE_URL?.trim();
  if (!authUrl) {
    throw new Error(
      "AUTH_DATABASE_URL is required to resolve the active owner created by /setup. " +
        "Set it and rerun pnpm seed:demo.",
    );
  }
  const migrateUrl = process.env.MIGRATE_DATABASE_URL?.trim();
  if (!migrateUrl) {
    throw new Error(
      "MIGRATE_DATABASE_URL is required. The demo seed writes the catalogue as ingest_runtime.",
    );
  }
  return { authUrl, migrateUrl };
}

async function resolveOwnerId(authUrl: string): Promise<string> {
  const auth = new Pool({ connectionString: authUrl, max: 1 });
  try {
    const result = await auth.query<OwnerRow>(
      `select id
         from public.users
        where is_owner and status = 'active'
        order by created_at
        limit 1`,
    );
    const id = result.rows[0]?.id;
    if (!id) {
      throw new Error("No active owner found. Complete /setup first, then rerun pnpm seed:demo.");
    }
    return id;
  } finally {
    await auth.end().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  requiredStorageDriver();

  const { authUrl, migrateUrl } = databaseUrls();
  const storageRoot = process.env.STORAGE_LOCAL_ROOT?.trim() || DEFAULT_STORAGE_ROOT;
  const root = path.resolve(WEB_ROOT, storageRoot);
  const items = DEMO_ITEMS.map(prepareItem);
  const semanticCount = items.filter((item) => item.contentKind === "semantic").length;
  const interactiveCount = items.filter((item) => item.interactive).length;
  const legacyCount = items.length - semanticCount - interactiveCount;

  const ownerId = await resolveOwnerId(authUrl);
  await writeStorage(root, items);
  await seedCatalogue(ownerId, items, migrateUrl, { pruneDemoItems: true });

  console.log(
    `Seeded ${items.length} demo items (${semanticCount} semantic, ` +
      `${interactiveCount} interactive, ${legacyCount} legacy) ` +
      `and the "${DEMO_COLLECTION.name}" collection.`,
  );
  console.log(`Local storage: ${root}`);
  console.log("Next: pnpm dev");
}

main().catch((error: unknown) => {
  console.error(`seed-demo failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
