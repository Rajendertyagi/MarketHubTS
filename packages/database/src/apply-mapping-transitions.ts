import { readFileSync } from "node:fs";
import { buildUpstoxImport, parseMappingTransitionDescriptor } from "@markethub/market-core";
import { openDatabase } from "./index";
import {
  applyMappingTransitionDescriptor,
  assertMappingTransitionTablesPresent,
  loadUpstoxMasterRows,
  MappingTransitionApplyError
} from "./mapping-transitions";

// Reviewed mapping-transition descriptor operator command (WP2). Usage:
//   bun run db:apply-mapping-transitions <descriptor-file> [--apply]
//                                           [--master <upstox-master.json[.gz]>]
//                                           [--db-path <path>]
// Default is a DRY RUN: the descriptor and DB state are validated and the
// planned result is printed; nothing is written. With --apply, transition
// rows are inserted into provider_mapping_transitions in one transaction
// together with app_meta provenance. The command never edits
// provider_instrument_mappings or canonical_instruments. MARKETHUB_DB_PATH
// selects the database when --db-path is absent. The command never applies
// migrations: it requires the needed tables to exist (run db:migrate first).
const args = process.argv.slice(2);
let descriptorPath: string | undefined;
let masterPath: string | undefined;
let dbPathArg: string | undefined;
let apply = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (arg === "--apply") apply = true;
  else if (arg === "--master") masterPath = args[++i];
  else if (arg === "--db-path") dbPathArg = args[++i];
  else if (!descriptorPath) descriptorPath = arg;
  else {
    console.error(`Unexpected argument: ${arg}`);
    process.exitCode = 1;
  }
}
if (!descriptorPath) {
  console.error("Usage: bun run db:apply-mapping-transitions <descriptor-file> [--apply] [--master <master-file>] [--db-path <path>]");
  process.exit(1);
}

let raw: string;
try {
  raw = readFileSync(descriptorPath, "utf8");
} catch (error) {
  console.error(`Cannot read descriptor file "${descriptorPath}": ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const dbPath = dbPathArg ?? process.env.MARKETHUB_DB_PATH;
const handle = openDatabase(dbPath ? { dbPath } : {});
try {
  assertMappingTransitionTablesPresent(handle.sqlite);
  const descriptor = parseMappingTransitionDescriptor(raw!);
  let masterDerivedByNative: Map<string, string> | undefined;
  if (masterPath) {
    const rows = loadUpstoxMasterRows(masterPath);
    const built = buildUpstoxImport(rows, { now: descriptor.generatedAt, sourceObservedAt: descriptor.generatedAt });
    masterDerivedByNative = new Map(built.batch.mappings.map((m) => [m.nativeIdentifier, m.canonicalId]));
  }
  const result = await applyMappingTransitionDescriptor(handle, descriptor, {
    apply,
    ...(masterDerivedByNative ? { masterDerivedByNative } : {})
  });
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  if (error instanceof MappingTransitionApplyError) {
    console.error(`Mapping-transition descriptor ${apply ? "apply" : "dry run"} failed (${error.code}):`);
    for (const e of error.errors) console.error(`  - ${e}`);
  } else {
    console.error(`Mapping-transition descriptor ${apply ? "apply" : "dry run"} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exitCode = 1;
} finally {
  handle.close();
}
