import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { openDatabase } from "./index";
import {
  assertExpiryRetirementTablesPresent,
  ExpiryRetirementGenerationError,
  generateExpiryRetirementDescriptorFromMaster
} from "./expiry-retirements";
import { loadUpstoxMasterRows } from "./mapping-transitions";

// Read-only expiry-retirement descriptor generator (WP2). Usage:
//   bun run db:generate-expiry-retirements <upstox-master.json[.gz]> [out-file]
//                                           [--db-path <path>]
//                                           [--snapshot-date <YYYY-MM-DD>]
//                                           [--generated-at <iso8601>]
//                                           [--mapping-ids <id,id,...>]
// Derives retirements from the pinned master file and the stored current
// mappings (allowlisted UPSTOX/NSE_FO, old contract expired strictly before
// the snapshot date with trusted evidence, incoming contract live,
// exchange-token provenance proven), and writes the checksummed descriptor
// to out-file (or stdout). The descriptor is an external reviewed artifact:
// keep it outside the public repository. It never writes mappings or
// canonicals. MARKETHUB_DB_PATH selects the database when --db-path is
// absent. The generation report (candidates/accepted/rejected) goes to
// stderr so stdout stays a clean descriptor when no out-file is given.
const args = process.argv.slice(2);
let masterPath: string | undefined;
let outPath: string | undefined;
let dbPathArg: string | undefined;
let snapshotDateArg: string | undefined;
let generatedAtArg: string | undefined;
let mappingIdsArg: string | undefined;
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (arg === "--db-path") dbPathArg = args[++i];
  else if (arg === "--snapshot-date") snapshotDateArg = args[++i];
  else if (arg === "--generated-at") generatedAtArg = args[++i];
  else if (arg === "--mapping-ids") mappingIdsArg = args[++i];
  else if (!masterPath) masterPath = arg;
  else if (!outPath) outPath = arg;
  else {
    console.error(`Unexpected argument: ${arg}`);
    process.exitCode = 1;
  }
}
if (!masterPath) {
  console.error("Usage: bun run db:generate-expiry-retirements <upstox-master.json[.gz]> [out-file] [--db-path <path>] [--snapshot-date <YYYY-MM-DD>] [--generated-at <iso>] [--mapping-ids <id,id,...>]");
  process.exit(1);
}

let onlyOldMappingIds: Set<number> | undefined;
if (mappingIdsArg) {
  onlyOldMappingIds = new Set<number>();
  for (const part of mappingIdsArg.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const n = Number(trimmed);
    if (!Number.isInteger(n) || n <= 0) {
      console.error(`Invalid --mapping-ids entry: "${part}"`);
      process.exit(1);
    }
    onlyOldMappingIds.add(n);
  }
}

let masterSha256: string;
try {
  masterSha256 = createHash("sha256").update(readFileSync(masterPath!)).digest("hex");
} catch (error) {
  console.error(`Cannot read master file "${masterPath}": ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const dbPath = dbPathArg ?? process.env.MARKETHUB_DB_PATH;
const handle = openDatabase(dbPath ? { dbPath } : {});
try {
  assertExpiryRetirementTablesPresent(handle.sqlite);
  const rows = loadUpstoxMasterRows(masterPath!);
  const generatedAt = generatedAtArg ?? new Date().toISOString();
  const snapshotDate = snapshotDateArg ?? generatedAt.slice(0, 10);
  const { descriptor, report } = await generateExpiryRetirementDescriptorFromMaster(handle, rows, {
    generatedAt,
    snapshotDate,
    masterSha256: masterSha256!,
    ...(onlyOldMappingIds ? { onlyOldMappingIds } : {})
  });
  const json = JSON.stringify(descriptor, null, 2);
  if (outPath) writeFileSync(outPath, json + "\n", "utf8");
  else console.log(json);
  console.error(JSON.stringify({ report, checksum: descriptor.checksum, retirements: descriptor.retirements.length, masterSha256 }));
} catch (error) {
  if (error instanceof ExpiryRetirementGenerationError) {
    console.error(`Expiry-retirement descriptor generation failed (${error.code}):`);
    for (const e of error.errors) console.error(`  - ${e}`);
  } else {
    console.error(`Expiry-retirement descriptor generation failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exitCode = 1;
} finally {
  handle.close();
}
