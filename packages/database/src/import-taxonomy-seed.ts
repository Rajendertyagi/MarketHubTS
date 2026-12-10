import { defaultMigrationsFolder, openDatabase } from "./index";
import { DEFAULT_TAXONOMY_SEED_PATH, assertSchemaCurrent, importTaxonomySeedFromFile } from "./taxonomy-seed";

// Offline taxonomy seed import (Stage 2). Usage:
//   bun run db:seed-taxonomy [seed-path]
// Defaults to DEFAULT_TAXONOMY_SEED_PATH. The command never applies migrations:
// it requires the schema to be current and stops otherwise (run `bun run db:migrate`
// first, which is a separate authorized step). MARKETHUB_DB_PATH selects the DB.
const seedPath = process.argv[2] ?? DEFAULT_TAXONOMY_SEED_PATH;
const dbPath = process.env.MARKETHUB_DB_PATH;
const handle = openDatabase(dbPath ? { dbPath } : {});
try {
  assertSchemaCurrent(handle.sqlite, defaultMigrationsFolder);
  const result = importTaxonomySeedFromFile(handle, seedPath);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(`Taxonomy seed import failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  handle.close();
}
