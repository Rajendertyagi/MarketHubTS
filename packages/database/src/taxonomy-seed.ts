import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Database } from "bun:sqlite";
import { and, eq } from "drizzle-orm";
import { normIndexCode } from "@markethub/market-core";
import type { MarketHubDb } from "./index";
import { appMeta, indexTaxonomy, indexTaxonomyAlias } from "./schema";

/**
 * Offline, versioned, checksum-verified import of the curated index taxonomy
 * seed (CATALOG_COMPLETENESS_PLAN WP4, Stage 2). The seed lives outside the
 * repository by design; this module only reads a local file, validates it,
 * and loads it into `index_taxonomy` / `index_taxonomy_alias` plus
 * `taxonomy_seed_*` provenance rows in `app_meta`, all in one transaction.
 * No network access and no writes to any provider/catalogue table.
 *
 * Validation is hand-rolled: the database layer has no zod dependency
 * (zod schemas live in @markethub/contracts), and adding one here only for
 * this local file format is not warranted.
 */

/**
 * Declarative/documentation only: the currently deployed taxonomy seed
 * revision. This constant is not an enforcement gate. Enforcement is the
 * downgrade rejection and the same-version checksum gate in
 * `importTaxonomySeed`, plus the parser's positive-integer version check
 * in `parseTaxonomySeed`.
 */
export const SUPPORTED_TAXONOMY_SEED_VERSION = 2;

/**
 * Default seed location: repo-relative `data/index-taxonomy-seed-v2.json`.
 * No developer-machine absolute paths are baked in. Operators place the
 * (externally curated, see CATALOG_COMPLETENESS_PLAN WP4 licensing note)
 * seed file there, pass an explicit path, or set
 * MARKETHUB_TAXONOMY_SEED_PATH; otherwise the import fails closed.
 */
export const DEFAULT_TAXONOMY_SEED_PATH = "data/index-taxonomy-seed-v2.json";

export const TAXONOMY_SEED_PATH_ENV = "MARKETHUB_TAXONOMY_SEED_PATH";

const taxonomySeedPackageDir = dirname(fileURLToPath(import.meta.url));
const taxonomySeedRepoRoot = resolve(taxonomySeedPackageDir, "../../..");

/**
 * Resolves the taxonomy seed path: explicit argument wins, then
 * MARKETHUB_TAXONOMY_SEED_PATH, then the repo-relative default.
 * Relative paths resolve against the repository root.
 */
export function resolveTaxonomySeedPath(explicit?: string): string {
  const chosen = explicit ?? process.env[TAXONOMY_SEED_PATH_ENV] ?? DEFAULT_TAXONOMY_SEED_PATH;
  if (isAbsolute(chosen)) return resolve(chosen);
  return resolve(taxonomySeedRepoRoot, chosen);
}

export const TAXONOMY_SEED_META_KEYS = {
  version: "taxonomy_seed_version",
  checksum: "taxonomy_seed_checksum",
  sourcesJson: "taxonomy_seed_sources_json",
  verifiedAt: "taxonomy_seed_verified_at",
  importedAt: "taxonomy_seed_imported_at",
  resultJson: "taxonomy_seed_result_json"
} as const;

export interface TaxonomySeedEntry {
  taxonomyId: string;
  officialName: string;
  officialAliases: string[];
  family: string;
  assetScope: string;
  sourceUrl: string;
  verifiedAt: string;
}

export interface TaxonomySeedAlias {
  taxonomyId: string;
  provider: string;
  sourceField: string;
  exchange: string;
  providerSegment: string;
  alias: string;
  normalizedAlias: string;
  sourceUrl: string;
  verifiedAt: string;
}

export interface TaxonomySeedFile {
  version: number;
  checksum: string;
  generatedAt?: string;
  sources?: Record<string, string>;
  counts: { entries: number; aliases: number };
  entries: TaxonomySeedEntry[];
  aliases: TaxonomySeedAlias[];
}

export interface TaxonomySeedImportOptions {
  /** Import timestamp recorded in app_meta; defaults to now. */
  now?: Date;
}

export interface TaxonomySeedImportResult {
  version: number;
  checksum: string;
  entriesInserted: number;
  entriesExisting: number;
  entriesUpdated: number;
  aliasesInserted: number;
  aliasesExisting: number;
  aliasesUpdated: number;
  aliasesPruned: number;
  entriesTotal: number;
  aliasesTotal: number;
  importedAt: string;
}

export class TaxonomySeedError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TaxonomySeedError";
    this.code = code;
  }
}

function fail(code: string, message: string): never {
  throw new TaxonomySeedError(code, message);
}

const FAMILIES = new Set(["BROAD_MARKET", "SECTORAL", "THEMATIC", "STRATEGY", "FIXED_INCOME"]);
const ASSET_SCOPES = new Set(["EQUITY", "FIXED_INCOME", "HYBRID"]);
const PROVIDER_FIELDS = new Set([
  "UPSTOX|trading_symbol",
  "UPSTOX|name",
  "FYERS|symTicker",
  "FYERS|exSymName",
  "NSE_FEED|indexSymbol"
]);
const PROVIDER_SCOPES = new Set(["UPSTOX|NSE|NSE_INDEX", "FYERS|10|10", "NSE_FEED|NSE|FEED"]);
const SLUG_RE = /^idx-[a-z0-9-]+$/;
const NORMALIZED_RE = /^[A-Z0-9]+$/;
const CHECKSUM_RE = /^sha256:[0-9a-f]{64}$/;

/** SHA-256 (hex) over the UTF-8 of JSON.stringify(payload without the checksum key). */
export function computeTaxonomySeedChecksum(payloadWithoutChecksum: unknown): string {
  const hex = createHash("sha256").update(JSON.stringify(payloadWithoutChecksum), "utf8").digest("hex");
  return `sha256:${hex}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reqString(obj: Record<string, unknown>, field: string, ctx: string): string {
  const value = obj[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    fail("INVALID_SEED", `${ctx}: field "${field}" must be a non-empty string`);
  }
  return value as string;
}

/**
 * Parses and fully validates seed file text. Throws TaxonomySeedError before
 * any database work: checksum integrity first, then version, counts, and
 * per-row legality against the DB CHECK constraints.
 */
export function parseTaxonomySeed(raw: string): TaxonomySeedFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail("INVALID_SEED", `Seed file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) fail("INVALID_SEED", "Seed file must contain a JSON object");

  const { checksum, ...payload } = parsed;
  if (typeof checksum !== "string" || !CHECKSUM_RE.test(checksum)) {
    fail("INVALID_SEED", 'Seed field "checksum" must be a "sha256:<64 hex>" string');
  }
  const computed = computeTaxonomySeedChecksum(payload);
  if (computed !== checksum) {
    fail("CHECKSUM_MISMATCH", `Seed checksum mismatch: file declares ${checksum}, computed ${computed}`);
  }

  // `version` is a seed revision (corrections bump it), not a format schema;
  // the structure below is validated independently of the revision.
  const version = parsed.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    fail(
      "UNSUPPORTED_VERSION",
      `Invalid taxonomy seed version: ${JSON.stringify(parsed.version)} (expected a positive integer revision)`
    );
  }

  if (!Array.isArray(parsed.entries)) fail("INVALID_SEED", 'Seed field "entries" must be an array');
  if (!Array.isArray(parsed.aliases)) fail("INVALID_SEED", 'Seed field "aliases" must be an array');

  if (!isRecord(parsed.counts)) fail("INVALID_SEED", 'Seed field "counts" must be an object');
  const { entries: declaredEntries, aliases: declaredAliases } = parsed.counts;
  if (
    typeof declaredEntries !== "number" || !Number.isInteger(declaredEntries) || declaredEntries < 0 ||
    typeof declaredAliases !== "number" || !Number.isInteger(declaredAliases) || declaredAliases < 0
  ) {
    fail("INVALID_SEED", 'Seed field "counts" must hold non-negative integer entries/aliases');
  }
  if (declaredEntries !== parsed.entries.length || declaredAliases !== parsed.aliases.length) {
    fail(
      "COUNTS_MISMATCH",
      `Seed counts mismatch: declared entries=${declaredEntries} aliases=${declaredAliases}, ` +
        `actual entries=${parsed.entries.length} aliases=${parsed.aliases.length}`
    );
  }

  let generatedAt: string | undefined;
  if (parsed.generatedAt !== undefined) {
    if (typeof parsed.generatedAt !== "string" || parsed.generatedAt.trim().length === 0) {
      fail("INVALID_SEED", 'Seed field "generatedAt" must be a non-empty string when present');
    }
    generatedAt = parsed.generatedAt;
  }
  let sources: Record<string, string> | undefined;
  if (parsed.sources !== undefined) {
    if (!isRecord(parsed.sources)) fail("INVALID_SEED", 'Seed field "sources" must be an object when present');
    sources = {};
    for (const [key, value] of Object.entries(parsed.sources)) {
      if (typeof value !== "string") fail("INVALID_SEED", `Seed sources.${key} must be a string`);
      sources[key] = value;
    }
  }

  const entries: TaxonomySeedEntry[] = [];
  const taxonomyIds = new Set<string>();
  const officialNames = new Set<string>();
  parsed.entries.forEach((rawEntry: unknown, i: number) => {
    const ctx = `entries[${i}]`;
    if (!isRecord(rawEntry)) fail("INVALID_SEED", `${ctx} must be an object`);
    const taxonomyId = reqString(rawEntry, "taxonomyId", ctx);
    if (!SLUG_RE.test(taxonomyId) || taxonomyId.length <= "idx-".length) {
      fail("INVALID_SEED", `${ctx}: taxonomyId "${taxonomyId}" must match slug charset [a-z0-9-] and start with "idx-"`);
    }
    if (taxonomyIds.has(taxonomyId)) fail("INVALID_SEED", `${ctx}: duplicate taxonomyId "${taxonomyId}"`);
    taxonomyIds.add(taxonomyId);

    const officialName = reqString(rawEntry, "officialName", ctx);
    if (officialNames.has(officialName)) fail("INVALID_SEED", `${ctx}: duplicate officialName "${officialName}"`);
    officialNames.add(officialName);

    let officialAliases: string[] = [];
    if (rawEntry.officialAliases !== undefined) {
      if (!Array.isArray(rawEntry.officialAliases)) fail("INVALID_SEED", `${ctx}: officialAliases must be an array`);
      officialAliases = rawEntry.officialAliases.map((a: unknown, j: number) => {
        if (typeof a !== "string" || a.trim().length === 0) {
          fail("INVALID_SEED", `${ctx}.officialAliases[${j}] must be a non-empty string`);
        }
        return a as string;
      });
    }

    const family = reqString(rawEntry, "family", ctx);
    if (!FAMILIES.has(family)) fail("INVALID_SEED", `${ctx}: family "${family}" is not a legal taxonomy family`);
    const assetScope = reqString(rawEntry, "assetScope", ctx);
    if (!ASSET_SCOPES.has(assetScope)) fail("INVALID_SEED", `${ctx}: assetScope "${assetScope}" is not a legal asset scope`);

    entries.push({
      taxonomyId,
      officialName,
      officialAliases,
      family,
      assetScope,
      sourceUrl: reqString(rawEntry, "sourceUrl", ctx),
      verifiedAt: reqString(rawEntry, "verifiedAt", ctx)
    });
  });

  const aliases: TaxonomySeedAlias[] = [];
  const tuples = new Set<string>();
  parsed.aliases.forEach((rawAlias: unknown, i: number) => {
    const ctx = `aliases[${i}]`;
    if (!isRecord(rawAlias)) fail("INVALID_SEED", `${ctx} must be an object`);
    const taxonomyId = reqString(rawAlias, "taxonomyId", ctx);
    if (!taxonomyIds.has(taxonomyId)) {
      fail("ALIAS_TAXONOMY_MISSING", `${ctx}: taxonomyId "${taxonomyId}" has no matching entry`);
    }
    const provider = reqString(rawAlias, "provider", ctx);
    const sourceField = reqString(rawAlias, "sourceField", ctx);
    if (!PROVIDER_FIELDS.has(`${provider}|${sourceField}`)) {
      fail("INVALID_SEED", `${ctx}: (provider, sourceField) tuple (${provider}, ${sourceField}) is not approved`);
    }
    const exchange = reqString(rawAlias, "exchange", ctx);
    const providerSegment = reqString(rawAlias, "providerSegment", ctx);
    if (!PROVIDER_SCOPES.has(`${provider}|${exchange}|${providerSegment}`)) {
      fail("INVALID_SEED", `${ctx}: (provider, exchange, providerSegment) tuple (${provider}, ${exchange}, ${providerSegment}) is not approved`);
    }
    const alias = reqString(rawAlias, "alias", ctx);
    const normalizedAlias = reqString(rawAlias, "normalizedAlias", ctx);
    if (!NORMALIZED_RE.test(normalizedAlias)) {
      fail("INVALID_SEED", `${ctx}: normalizedAlias "${normalizedAlias}" must be non-empty uppercase alphanumeric`);
    }
    if (normalizedAlias !== normIndexCode(alias)) {
      fail("INVALID_SEED", `${ctx}: normalizedAlias "${normalizedAlias}" does not equal normIndexCode(alias "${alias}")`);
    }
    const tuple = `${provider}|${sourceField}|${exchange}|${providerSegment}|${normalizedAlias}`;
    if (tuples.has(tuple)) fail("INVALID_SEED", `${ctx}: duplicate alias tuple (${tuple})`);
    tuples.add(tuple);

    aliases.push({
      taxonomyId,
      provider,
      sourceField,
      exchange,
      providerSegment,
      alias,
      normalizedAlias,
      sourceUrl: reqString(rawAlias, "sourceUrl", ctx),
      verifiedAt: reqString(rawAlias, "verifiedAt", ctx)
    });
  });

  return {
    version,
    checksum,
    ...(generatedAt !== undefined ? { generatedAt } : {}),
    ...(sources !== undefined ? { sources } : {}),
    counts: { entries: entries.length, aliases: aliases.length },
    entries,
    aliases
  };
}

/** Reads, parses and validates a seed file from disk. No database access. */
export function loadTaxonomySeedFile(seedPath: string): TaxonomySeedFile {
  let raw: string;
  try {
    raw = readFileSync(seedPath, "utf8");
  } catch (error) {
    fail("INVALID_SEED", `Cannot read taxonomy seed file "${seedPath}": ${error instanceof Error ? error.message : String(error)} (pass a seed path explicitly or set ${TAXONOMY_SEED_PATH_ENV}; the repo-relative default is ${DEFAULT_TAXONOMY_SEED_PATH})`);
  }
  return parseTaxonomySeed(raw);
}

/**
 * Fails when the database migration history is not exactly the expected one.
 * Compares the applied migration timestamps (drizzle stores each journal
 * entry's `when`) with the journal in order - a count comparison alone would
 * accept extra or substituted migrations, while content hashes are brittle
 * because line-ending changes alter the file hash of an already-applied
 * migration. The seed command never applies migrations itself - migration
 * authorization is a separate step.
 */
export function assertSchemaCurrent(sqlite: Database, migrationsFolder: string): void {
  const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8")) as { entries: Array<{ when: number }> };
  const expected = journal.entries.map((e) => Number(e.when));
  let applied: number[] = [];
  try {
    applied = (sqlite.query("SELECT created_at FROM __drizzle_migrations ORDER BY created_at ASC").all() as Array<{ created_at: number }>).map((r) => Number(r.created_at));
  } catch {
    applied = [];
  }
  const exact = applied.length === expected.length && applied.every((when, i) => when === expected[i]);
  if (!exact) {
    fail(
      "MIGRATIONS_PENDING",
      `Database schema is not the exact expected migration history (${applied.length}/${expected.length} migrations applied). Run "bun run db:migrate" first - the taxonomy seed command never applies migrations.`
    );
  }
}

function parseOfficialAliasesJson(json: string | null): string[] | null {
  if (json === null) return [];
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) return null;
    return value as string[];
  } catch {
    return null;
  }
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * Imports a validated seed into an already-migrated database inside ONE
 * transaction. Identical existing rows are no-ops; a taxonomy_id, official
 * name or alias-tuple collision with different content aborts the whole
 * import with no partial state (including the app_meta provenance rows).
 */
export function importTaxonomySeed(
  handle: { db: MarketHubDb; sqlite: Database },
  seed: TaxonomySeedFile,
  options: TaxonomySeedImportOptions = {}
): TaxonomySeedImportResult {
  const { db, sqlite } = handle;
  const now = options.now ?? new Date();
  const importedAt = now.toISOString();

  let entriesInserted = 0;
  let entriesExisting = 0;
  let entriesUpdated = 0;
  let aliasesInserted = 0;
  let aliasesExisting = 0;
  let aliasesUpdated = 0;
  let aliasesPruned = 0;

  sqlite.exec("BEGIN IMMEDIATE");
  try {
    // Read the stored revision inside the write transaction so two concurrent
    // imports cannot both pass the version check with a stale value.
    const storedVersionRow = db.select().from(appMeta).where(eq(appMeta.key, TAXONOMY_SEED_META_KEYS.version)).get();
    const storedVersion = storedVersionRow ? Number(storedVersionRow.value) : null;
    const storedChecksumRow = db.select().from(appMeta).where(eq(appMeta.key, TAXONOMY_SEED_META_KEYS.checksum)).get();
    const storedChecksum = storedChecksumRow ? storedChecksumRow.value : null;
    if (storedVersion !== null && seed.version < storedVersion) {
      fail("SEED_DOWNGRADE", `Seed version ${seed.version} is older than the already imported version ${storedVersion}`);
    }
    // Corrections are only allowed from a strictly newer seed version.
    const canUpdate = storedVersion !== null && seed.version > storedVersion;
    for (const entry of seed.entries) {
      const byName = db.select().from(indexTaxonomy).where(eq(indexTaxonomy.officialName, entry.officialName)).get();
      if (byName && byName.taxonomyId !== entry.taxonomyId) {
        fail(
          "COLLISION",
          `officialName "${entry.officialName}" already belongs to taxonomyId "${byName.taxonomyId}" (seed wants "${entry.taxonomyId}")`
        );
      }
      const existing = db.select().from(indexTaxonomy).where(eq(indexTaxonomy.taxonomyId, entry.taxonomyId)).get();
      if (existing) {
        const existingAliases = parseOfficialAliasesJson(existing.officialAliasesJson);
        const identical =
          existingAliases !== null &&
          sameStringArray(existingAliases, entry.officialAliases) &&
          existing.officialName === entry.officialName &&
          existing.family === entry.family &&
          existing.assetScope === entry.assetScope &&
          existing.sourceUrl === entry.sourceUrl &&
          existing.verifiedAt === entry.verifiedAt;
        if (!identical) {
          if (!canUpdate) {
            fail("COLLISION", `taxonomyId "${entry.taxonomyId}" already exists with different content`);
          }
          db.update(indexTaxonomy)
            .set({
              officialName: entry.officialName,
              officialAliasesJson: entry.officialAliases.length > 0 ? JSON.stringify(entry.officialAliases) : null,
              family: entry.family,
              assetScope: entry.assetScope,
              sourceUrl: entry.sourceUrl,
              verifiedAt: entry.verifiedAt
            })
            .where(eq(indexTaxonomy.taxonomyId, entry.taxonomyId))
            .run();
          entriesUpdated++;
          continue;
        }
        entriesExisting++;
        continue;
      }
      db.insert(indexTaxonomy).values({
        taxonomyId: entry.taxonomyId,
        officialName: entry.officialName,
        officialAliasesJson: entry.officialAliases.length > 0 ? JSON.stringify(entry.officialAliases) : null,
        family: entry.family,
        assetScope: entry.assetScope,
        sourceUrl: entry.sourceUrl,
        verifiedAt: entry.verifiedAt
      }).run();
      entriesInserted++;
    }

    for (const alias of seed.aliases) {
      const existing = db.select().from(indexTaxonomyAlias).where(and(
        eq(indexTaxonomyAlias.provider, alias.provider),
        eq(indexTaxonomyAlias.sourceField, alias.sourceField),
        eq(indexTaxonomyAlias.exchange, alias.exchange),
        eq(indexTaxonomyAlias.providerSegment, alias.providerSegment),
        eq(indexTaxonomyAlias.normalizedAlias, alias.normalizedAlias)
      )).get();
      if (existing) {
        const identical =
          existing.taxonomyId === alias.taxonomyId &&
          existing.alias === alias.alias &&
          existing.sourceUrl === alias.sourceUrl &&
          existing.verifiedAt === alias.verifiedAt;
        if (!identical) {
          if (!canUpdate) {
            fail(
              "COLLISION",
              `Alias tuple (${alias.provider}, ${alias.sourceField}, ${alias.exchange}, ${alias.providerSegment}, ${alias.normalizedAlias}) ` +
                `already exists with different content (taxonomyId "${existing.taxonomyId}", seed wants "${alias.taxonomyId}")`
            );
          }
          db.update(indexTaxonomyAlias)
            .set({ taxonomyId: alias.taxonomyId, alias: alias.alias, sourceUrl: alias.sourceUrl, verifiedAt: alias.verifiedAt })
            .where(eq(indexTaxonomyAlias.id, existing.id))
            .run();
          aliasesUpdated++;
          continue;
        }
        aliasesExisting++;
        continue;
      }
      db.insert(indexTaxonomyAlias).values({
        taxonomyId: alias.taxonomyId,
        provider: alias.provider,
        sourceField: alias.sourceField,
        exchange: alias.exchange,
        providerSegment: alias.providerSegment,
        alias: alias.alias,
        normalizedAlias: alias.normalizedAlias,
        sourceUrl: alias.sourceUrl,
        verifiedAt: alias.verifiedAt
      }).run();
      aliasesInserted++;
    }

    // A newer seed version is authoritative for the taxonomy entries it
    // contains: aliases of those entries that it no longer lists are removed.
    if (canUpdate) {
      const entryIds = new Set(seed.entries.map((e) => e.taxonomyId));
      const seededTuples = new Set(
        seed.aliases.map((a) => `${a.provider}|${a.sourceField}|${a.exchange}|${a.providerSegment}|${a.normalizedAlias}`)
      );
      for (const row of db.select().from(indexTaxonomyAlias).all()) {
        if (!entryIds.has(row.taxonomyId)) continue;
        const tuple = `${row.provider}|${row.sourceField}|${row.exchange}|${row.providerSegment}|${row.normalizedAlias}`;
        if (!seededTuples.has(tuple)) {
          db.delete(indexTaxonomyAlias).where(eq(indexTaxonomyAlias.id, row.id)).run();
          aliasesPruned++;
        }
      }
    }

    // Same-version re-import with a different checksum must fail closed:
    // corrections (including alias removals, which the same-version path
    // does not prune) require a strictly newer seed version. Without this
    // check a same-version file that merely drops an alias would succeed,
    // leave the removed alias in place, and overwrite the stored checksum.
    // Checked after the per-row collision checks so genuine collisions
    // still report COLLISION; the transaction rolls back either way.
    if (storedVersion !== null && seed.version === storedVersion && storedChecksum !== null && storedChecksum !== seed.checksum) {
      fail(
        "SEED_CHECKSUM_MISMATCH",
        `Seed version ${seed.version} was already imported with checksum ${storedChecksum}; ` +
          `refusing same-version re-import with different checksum ${seed.checksum} (bump the seed version for corrections)`
      );
    }

    const verifiedCandidates = [...seed.entries.map((e) => e.verifiedAt), ...seed.aliases.map((a) => a.verifiedAt)];
    const verifiedAt = verifiedCandidates.length > 0
      ? verifiedCandidates.reduce((max, v) => (v > max ? v : max))
      : (seed.generatedAt?.slice(0, 10) ?? importedAt.slice(0, 10));

    const result: TaxonomySeedImportResult = {
      version: seed.version,
      checksum: seed.checksum,
      entriesInserted,
      entriesExisting,
      entriesUpdated,
      aliasesInserted,
      aliasesExisting,
      aliasesUpdated,
      aliasesPruned,
      entriesTotal: seed.entries.length,
      aliasesTotal: seed.aliases.length,
      importedAt
    };

    const upsertMeta = (key: string, value: string) => {
      db.insert(appMeta)
        .values({ key, value, updatedAt: now })
        .onConflictDoUpdate({ target: appMeta.key, set: { value, updatedAt: now } })
        .run();
    };
    upsertMeta(TAXONOMY_SEED_META_KEYS.version, String(seed.version));
    upsertMeta(TAXONOMY_SEED_META_KEYS.checksum, seed.checksum);
    upsertMeta(TAXONOMY_SEED_META_KEYS.sourcesJson, JSON.stringify(seed.sources ?? {}));
    upsertMeta(TAXONOMY_SEED_META_KEYS.verifiedAt, verifiedAt);
    upsertMeta(TAXONOMY_SEED_META_KEYS.importedAt, importedAt);
    upsertMeta(TAXONOMY_SEED_META_KEYS.resultJson, JSON.stringify({ ...result, ...(seed.generatedAt !== undefined ? { generatedAt: seed.generatedAt } : {}) }));

    sqlite.exec("COMMIT");
    return result;
  } catch (error) {
    try { sqlite.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

/** Reads + validates a seed file, then imports it. Validation failures write nothing. */
export function importTaxonomySeedFromFile(
  handle: { db: MarketHubDb; sqlite: Database },
  seedPath: string,
  options: TaxonomySeedImportOptions = {}
): TaxonomySeedImportResult {
  const seed = loadTaxonomySeedFile(seedPath);
  return importTaxonomySeed(handle, seed, options);
}
