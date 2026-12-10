import { defaultMigrationsFolder, openDatabase, runMigrations } from "./index";
import { DEFAULT_TAXONOMY_SEED_PATH, importTaxonomySeedFromFile } from "./taxonomy-seed";

// Offline taxonomy seed import (Stage 2). Usage:
//   bun run db:seed-taxonomy [seed-path]
// Defaults to DEFAULT_TAXONOMY_SEED_PATH. Migrations are applied first so a
// fresh database can be seeded in one step; MARKETHUB_DB_PATH selects the DB.
const seedPath = process.argv[2] ?? DEFAULT_TAXONOMY_SEED_PATH;
const dbPath = process.env.MARKETHUB_DB_PATH;
const handle = openDatabase(dbPath ? { dbPath } : {});
try {
  runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
  const result = importTaxonomySeedFromFile(handle, seedPath);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(`Taxonomy seed import failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  handle.close();
}
