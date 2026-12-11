import { writeFileSync } from "node:fs";
import { UPSTOX_MASTER_URL } from "@markethub/market-core";
import { openDatabase } from "./index";
import {
  assertMappingTransitionTablesPresent,
  generateMappingTransitionDescriptorFromMaster,
  loadUpstoxMasterRows
} from "./mapping-transitions";

// Read-only mapping-transition descriptor generator (WP2, plan §3.1). Usage:
//   bun run db:generate-mapping-transitions <upstox-master.json[.gz]> [out-file]
//                                           [--db-path <path>]
//                                           [--generated-at <iso8601>]
//                                           [--source-version <version>]
// Derives transitions from the current Upstox master and the stored ACTIVE
// mappings, validates every row (same ISIN/expiry/option type/category,
// oldStrike = 2 x newStrike per row, no duplicates), and writes the
// checksummed descriptor to out-file (or stdout). It never writes mappings
// or canonicals. MARKETHUB_DB_PATH selects the database when --db-path is
// absent. The generation report (candidates/accepted/rejected) goes to
// stderr so stdout stays a clean descriptor when no out-file is given.
const args = process.argv.slice(2);
let masterPath: string | undefined;
let outPath: string | undefined;
let dbPathArg: string | undefined;
let generatedAtArg: string | undefined;
let sourceVersionArg: string | undefined;
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (arg === "--db-path") dbPathArg = args[++i];
  else if (arg === "--generated-at") generatedAtArg = args[++i];
  else if (arg === "--source-version") sourceVersionArg = args[++i];
  else if (!masterPath) masterPath = arg;
  else if (!outPath) outPath = arg;
  else {
    console.error(`Unexpected argument: ${arg}`);
    process.exitCode = 1;
  }
}
if (!masterPath) {
  console.error("Usage: bun run db:generate-mapping-transitions <upstox-master.json[.gz]> [out-file] [--db-path <path>] [--generated-at <iso>] [--source-version <v>]");
  process.exit(1);
}

const dbPath = dbPathArg ?? process.env.MARKETHUB_DB_PATH;
const handle = openDatabase(dbPath ? { dbPath } : {});
try {
  assertMappingTransitionTablesPresent(handle.sqlite);
  const rows = loadUpstoxMasterRows(masterPath!);
  const generatedAt = generatedAtArg ?? new Date().toISOString();
  const { descriptor, report } = await generateMappingTransitionDescriptorFromMaster(handle, rows, {
    generatedAt,
    masterUrl: UPSTOX_MASTER_URL,
    basis: "old = stored ACTIVE mapping; new = canonical derived from the current Upstox master",
    ...(sourceVersionArg !== undefined ? { sourceVersion: sourceVersionArg } : {})
  });
  const json = JSON.stringify(descriptor, null, 2);
  if (outPath) writeFileSync(outPath, json + "\n", "utf8");
  else console.log(json);
  console.error(JSON.stringify({ report, checksum: descriptor.checksum, transitions: descriptor.transitions.length }));
} catch (error) {
  console.error(`Mapping-transition descriptor generation failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  handle.close();
}
