import { existsSync } from "node:fs";
import { loadConfig } from "@markethub/config";
import { defaultMigrationsFolder, openDatabase, resolveDatabasePath } from "./index";
import { assertSchemaCurrent } from "./taxonomy-seed";
import {
  TAXONOMY_EVIDENCE_RETENTION_BACKUP_PREREQUISITE,
  TaxonomyEvidenceRetentionError,
  pruneTaxonomyEvidence,
  resolveApiProbeTarget
} from "./taxonomy-evidence-retention";

// Evidence-only taxonomy retention operator command (RETENTION_PLAN_2026-12-12
// Option A). Usage:
//   bun run db:prune-taxonomy-evidence [--apply --confirm] [--db-path <path>]
// Default is a DRY RUN: candidate runs and totals are printed as JSON and
// nothing is written (not even the audit marker). --apply deletes evidence
// rows for superseded eligible runs and requires --confirm as an explicit
// acknowledgement; the backup prerequisite is printed before any deletion.
// catalog_sync_runs rows and conflicts_json are never touched. The command
// refuses to run (both modes) while the API is listening at the configured
// host/port (loadConfig MARKETHUB_HOST/MARKETHUB_PORT, wildcards normalized
// to loopback) or a catalog sync run started within the last 2 hours is
// unfinished.
// MARKETHUB_DB_PATH selects the database when --db-path is absent. The
// command never applies migrations: it requires the schema to be current
// and stops otherwise (run `bun run db:migrate` first).
const args = process.argv.slice(2);
let apply = false;
let confirm = false;
let dbPathArg: string | undefined;
let argError: string | undefined;
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (arg === "--apply") apply = true;
  else if (arg === "--confirm") confirm = true;
  else if (arg === "--db-path") {
    // Reject missing/empty/option-looking values BEFORE opening any database:
    // silently falling back to MARKETHUB_DB_PATH or the default path could
    // delete evidence from a different database than the operator intended.
    const next = args[i + 1];
    if (next === undefined || next.trim() === "" || next.startsWith("-")) {
      argError = "--db-path requires a non-empty path value";
      break;
    }
    dbPathArg = next;
    i++;
  }
  else if (arg === "--help" || arg === "-h") {
    console.log(
      "Usage: bun run db:prune-taxonomy-evidence [--apply --confirm] [--db-path <path>]\n" +
        "Dry-run by default (prints candidates, writes nothing). --apply --confirm deletes\n" +
        "superseded taxonomy evidence (keeps latest 2 eligible runs per provider tuple and\n" +
        "any referenced run). Stop the app and take a backup before --apply.\n" +
        "A --db-path value starting with '-' is rejected; use ./-name for such files."
    );
    process.exit(0);
  } else {
    argError = `Unexpected argument: ${arg}`;
  }
}
if (argError) {
  console.error(argError);
  console.error("Usage: bun run db:prune-taxonomy-evidence [--apply --confirm] [--db-path <path>]");
  process.exit(1);
}
if (apply && !confirm) {
  console.log(
    JSON.stringify(
      {
        pass: "pruneTaxonomyEvidence",
        dryRun: false,
        refused: true,
        code: "CONFIRMATION_REQUIRED",
        error: "--apply requires the explicit --confirm flag (acknowledges irreversible evidence deletion; take a backup first)",
        backupPrerequisite: TAXONOMY_EVIDENCE_RETENTION_BACKUP_PREREQUISITE
      },
      null,
      2
    )
  );
  process.exit(1);
}

const rawDbPath = dbPathArg ?? process.env.MARKETHUB_DB_PATH;
const dbPath = rawDbPath !== undefined ? rawDbPath.trim() : undefined;
if (rawDbPath !== undefined && (dbPath === undefined || dbPath === "")) {
  console.error("database path is empty (check --db-path / MARKETHUB_DB_PATH)");
  process.exit(1);
}
// A destructive CLI must never let a mistyped path create a new empty SQLite
// file (openDatabase uses create: true) and then operate on it. Refuse when an
// explicitly selected database does not exist yet.
if (dbPath !== undefined) {
  const resolved = resolveDatabasePath(dbPath);
  if (!existsSync(resolved)) {
    console.error(
      `database file does not exist: ${resolved} (refusing to create a new empty database; check --db-path / MARKETHUB_DB_PATH)`
    );
    process.exit(1);
  }
}
const handle = openDatabase(dbPath ? { dbPath } : {});
try {
  assertSchemaCurrent(handle.sqlite, defaultMigrationsFolder);
  if (apply) {
    // Printed before any deletion (stderr; stdout carries the JSON result).
    console.error(`PREREQUISITE: ${TAXONOMY_EVIDENCE_RETENTION_BACKUP_PREREQUISITE}`);
  }
  const appConfig = loadConfig();
  const probeTarget = resolveApiProbeTarget(appConfig.host, appConfig.port);
  const result = await pruneTaxonomyEvidence(handle, {
    apply,
    apiProbeHost: probeTarget.host,
    apiProbePort: probeTarget.port
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.reconciliationStop) {
    console.error(`STOP: ${result.stopReason ?? "reconciliation issues increased during pruning"}`);
    process.exitCode = 1;
  }
  if (result.markerWriteError !== undefined) {
    console.error(
      `WARNING: ${result.rowsDeleted} evidence rows were deleted but the audit marker could not be written: ${result.markerWriteError}. ` +
        "The deletion is committed; record this run manually before any further apply."
    );
    process.exitCode = 1;
  }
} catch (error) {
  if (error instanceof TaxonomyEvidenceRetentionError) {
    console.log(
      JSON.stringify(
        {
          pass: "pruneTaxonomyEvidence",
          dryRun: !apply,
          refused: true,
          code: error.code,
          error: error.message,
          ...(error.details ? { details: error.details } : {}),
          backupPrerequisite: TAXONOMY_EVIDENCE_RETENTION_BACKUP_PREREQUISITE
        },
        null,
        2
      )
    );
  } else {
    console.error(
      `Taxonomy evidence retention ${apply ? "apply" : "dry run"} failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  process.exitCode = 1;
} finally {
  handle.close();
}
