import { defaultMigrationsFolder, openDatabase, runMigrations } from "./index";

const dbPath = process.env.MARKETHUB_DB_PATH;
const handle = openDatabase(dbPath ? { dbPath } : {});
try {
  runMigrations(handle.db, {
    migrationsFolder: defaultMigrationsFolder,
    sqlite: handle.sqlite,
    logger: { info: (msg, meta) => console.log(JSON.stringify({ msg, ...(meta ? { meta } : {}) })) }
  });
  console.log(`Migrations applied to ${handle.path}`);
} finally {
  handle.close();
}
