import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, SqliteCatalogRepository } from "../../packages/database/src/index";
import {
  CatalogSyncService, buildUpstoxImport, buildFyersImport, dryRunUpstoxMaster, dryRunFyersMaster,
  parseIndiaExpiry, serializeProviderCoverageScope, UPSTOX_COVERAGE, FYERS_COVERAGE
} from "../../packages/market-core/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";
import { fyersFiles, upstoxRows } from "../fixtures/provider-masters";

const NOW = "2026-11-24T06:00:00.000Z";
const OPTS = { now: NOW, sourceVersion: "fixture-v1", sourceObservedAt: NOW };

describe("WP4A provider master parsers", () => {
  test("Upstox BOD fixture: in-scope stock/index options and required underlyings only", () => {
    const { batch, reconciliation, report } = buildUpstoxImport(upstoxRows, OPTS);
    expect(report.rowsSeen).toBe(upstoxRows.length);
    expect(report.inScopeUnderlyings).toBe(3); // NSE EQ/INDEX + BSE INDEX (BSE EQ TCS not referenced by in-scope derivative)
    expect(report.inScopeOptions).toBe(3); // NSE CE/PE + BSE SENSEX PE (BSE stock options out of product scope)
    expect(report.skippedOutOfScope).toBe(4); // currency, commodity + BSE stock option + its unreferenced BSE EQ underlying
    expect(report.unresolvedUnderlyings).toEqual([]);
    expect(batch.completeness).toBe("COMPLETE");
    expect(batch.provider).toBe("UPSTOX");

    const ce = batch.instruments.find((i) => i.canonicalSymbol === "RELIANCE" && i.derivative?.optionType === "CE")!;
    expect(ce.instrumentCategory).toBe("STOCK_OPTION");
    expect(ce.derivative?.expiryDate).toBe("2026-12-29");
    expect(ce.derivative?.strike).toBe(3000);
    expect(ce.derivative?.lotSize).toBe(250);
    expect(ce.derivative?.tickSize).toBe(0.05);
    expect(ce.derivative?.quantityFreeze).toBe(10000);

    const pe = batch.instruments.find((i) => i.derivative?.optionType === "PE")!;
    expect(pe.instrumentCategory).toBe("INDEX_OPTION");
    expect(pe.derivative?.expiryDate).toBe("2026-12-29");

    const ceMap = batch.mappings.find((m) => m.nativeIdentifier === "NSE_FO|REL-CE-1")!;
    expect(ceMap.nativeIdentifier).toBe("NSE_FO|REL-CE-1");
    expect(ceMap.segment).toBe("NSE_FO");
    expect(ceMap.status).toBe("ACTIVE");
    expect(reconciliation.activeNativeIdentifiers.has("NSE_FO|REL-CE-1")).toBe(true);
    // WP5I: the FUTSTK row is now imported and participates in reconciliation.
    expect(reconciliation.activeNativeIdentifiers.has("NSE_FO|REL-FUT-1")).toBe(true);

    // BSE stock derivatives are out of product scope; SENSEX index derivatives remain in scope.
    expect(batch.instruments.some((i) => i.canonicalSymbol === "TCS" && i.derivative?.optionType === "CE")).toBe(false);
    expect(batch.mappings.some((m) => m.nativeIdentifier === "BSE_FO|TCS-CE-1")).toBe(false);
    expect(batch.mappings.some((m) => m.nativeIdentifier === "BSE_EQ|INE467B01029")).toBe(false);
    const bseIndex = batch.instruments.find((i) => i.canonicalSymbol === "SENSEX" && i.derivative?.optionType === "PE")!;
    expect(bseIndex.exchange).toBe("BSE");
    expect(bseIndex.instrumentCategory).toBe("INDEX_OPTION");
    expect(reconciliation.activeNativeIdentifiers.has("BSE_FO|TCS-CE-1")).toBe(false);
    expect(reconciliation.coverage.some((t) => t.exchange === "BSE" && t.segment === "BSE_FO")).toBe(true);
  });

  test("FYERS fixture: symTicker native ID, fyToken metadata, epoch-seconds expiry, inactive status", () => {
    const { batch, reconciliation, report } = buildFyersImport(fyersFiles, OPTS);
    expect(report.inScopeUnderlyings).toBe(3); // NSE + BSE SENSEX referenced underlyings only (BSE EQ TCS out of scope)
    expect(report.inScopeOptions).toBe(4); // NSE CE/PE + inactive PE + BSE SENSEX PE (BSE stock options out of scope)
    expect(report.skippedOutOfScope).toBeGreaterThan(0); // unused CM row + FO future

    const ce = batch.instruments.find((i) => i.canonicalSymbol === "RELIANCE" && i.derivative?.optionType === "CE")!;
    expect(ce.instrumentCategory).toBe("STOCK_OPTION");
    expect(ce.derivative?.expiryDate).toBe("2026-12-29");
    expect(ce.derivative?.lotSize).toBe(250);
    expect(ce.derivative?.quantityFreeze).toBe(10000);

    const ceMap = batch.mappings.find((m) => m.nativeIdentifier === "NSE:RELIANCE26DEC3000CE")!;
    expect(ceMap.nativeIdentifier).toBe("NSE:RELIANCE26DEC3000CE"); // option-chain symbol, not fyToken
    expect(ceMap.nativeIdentifier).not.toContain("1011270223158568");
    expect(ceMap.sourceMeta?.fyToken).toBe("1011270223158568");
    expect(ceMap.sourceMeta?.underFyTok).toBe("101000000015982");
    expect(ceMap.status).toBe("ACTIVE");

    const inactive = batch.mappings.find((m) => m.nativeIdentifier === "NSE:RELIANCE26DEC3100PE")!;
    expect(inactive.status).toBe("INACTIVE");
    expect(reconciliation.activeNativeIdentifiers.has("NSE:RELIANCE26DEC3100PE")).toBe(false);
    expect(reconciliation.activeNativeIdentifiers.has("NSE:RELIANCE26DEC3000CE")).toBe(true);

    // BSE stock derivatives are out of product scope; SENSEX index derivatives remain in scope.
    expect(batch.instruments.some((i) => i.canonicalSymbol === "TCS" && i.derivative?.optionType === "CE")).toBe(false);
    expect(batch.mappings.some((m) => m.nativeIdentifier === "BSE:TCS26DEC4000CE")).toBe(false);
    const bseIndex = batch.instruments.find((i) => i.canonicalSymbol === "SENSEX" && i.derivative?.optionType === "PE")!;
    expect(bseIndex.exchange).toBe("BSE");
    expect(bseIndex.instrumentCategory).toBe("INDEX_OPTION");
    expect(reconciliation.activeNativeIdentifiers.has("BSE:TCS26DEC4000CE")).toBe(false);
    expect(reconciliation.coverage.some((t) => t.exchange === "BSE" && t.segment === "BSE_CM")).toBe(true);
  });

  test("FYERS source date derives from in-scope lastUpdate, never from the fetch-time option", () => {
    const { batch } = buildFyersImport(fyersFiles, {
      ...OPTS,
      sourceObservedAt: "2026-11-24T10:00:00.000Z" // deliberately misleading fetch time
    });
    // All fixture rows carry lastUpdate 2026-11-23; the fetch-time option is ignored.
    expect(batch.sourceObservedAt).toBe("2026-11-23T00:00:00.000Z");

    const files = JSON.parse(JSON.stringify(fyersFiles)) as any;
    delete files.NSE_FO["NSE:RELIANCE26DEC3000CE"].lastUpdate;
    const noRowDate = buildFyersImport(files, { ...OPTS, sourceObservedAt: "2026-11-24T10:00:00.000Z" });
    const opt = noRowDate.batch.instruments.find(
      (i) => i.canonicalSymbol === "RELIANCE" && i.derivative?.optionType === "CE"
    )!;
    expect(opt.derivative?.contractObservedAt).toBeUndefined(); // no fetch-time fallback
  });

  test("FYERS unresolved underFyTok is reported and never guessed from underSym", () => {
    const broken = {
      NSE_FO: {
        "NSE:XYZ26DEC100CE": {
          fyToken: "1", exToken: 1, exSymbol: "XYZ", symTicker: "NSE:XYZ26DEC100CE",
          exchangeName: "NSE", optType: "CE", underSym: "RELIANCE", underFyTok: "missing-token",
          expiryDate: "1798539000", strikePrice: 100, minLotSize: 1, tickSize: 0.05,
          qtyFreeze: "100", tradeStatus: 1, lastUpdate: "2026-11-23"
        }
      }
    };
    const { batch, report } = buildFyersImport(broken, OPTS);
    expect(report.unresolvedUnderlyings).toContain("missing-token");
    expect(batch.instruments.length).toBe(0);
    expect(batch.mappings.length).toBe(0);
  });

  test("India expiry conversion: seconds vs milliseconds, IST rollover, invalid inputs", () => {
    // Real FYERS sample: 1798539000 seconds -> 2026-12-29 IST (10:10 UTC).
    expect(parseIndiaExpiry("1798539000")).toEqual({ ok: true, date: "2026-12-29", epochMs: 1798539000000 });
    expect(parseIndiaExpiry(1798539000000)).toEqual({ ok: true, date: "2026-12-29", epochMs: 1798539000000 });
    // 18:30 UTC on 2026-12-29 is 00:00 IST on 2026-12-30 (date rollover).
    expect(parseIndiaExpiry("2026-12-29T18:30:00Z").ok).toBe(true);
    expect(parseIndiaExpiry("2026-12-29T18:30:00Z")).toMatchObject({ ok: true, date: "2026-12-30" });
    expect(parseIndiaExpiry("2026-12-29T23:59:00+05:30")).toMatchObject({ ok: true, date: "2026-12-29" });
    expect(parseIndiaExpiry("2026-12-29")).toMatchObject({ ok: true, date: "2026-12-29" });
    for (const bad of [0, -1, "0", "-5", "not-a-date", "2026-02-30", "", null, {}, Number.NaN, 1e17]) {
      expect(parseIndiaExpiry(bad).ok).toBe(false);
    }
  });

  test("deterministic scope serializer: stable key order, coverage only, no source metadata", () => {
    const a = serializeProviderCoverageScope(UPSTOX_COVERAGE);
    const b = serializeProviderCoverageScope([...UPSTOX_COVERAGE].reverse());
    expect(a).toBe(b);
    expect(a).toContain('"version":1');
    expect(a).toContain('"exchange":"NSE"');
    expect(a).not.toContain("UPSTOX");
    expect(a).not.toContain("sourceVersion");
    expect(a).not.toContain("syncedAt");
    expect(serializeProviderCoverageScope(FYERS_COVERAGE)).not.toBe(a);
  });

  test("dry-run reports counts and issues without DB writes", () => {
    const up = dryRunUpstoxMaster(upstoxRows, OPTS);
    const fy = dryRunFyersMaster(fyersFiles, OPTS);
    expect(up.inScopeOptions).toBe(3); // BSE stock option out of product scope
    expect(fy.inScopeOptions).toBe(4); // BSE stock option out of product scope
    expect(up.unresolvedUnderlyings).toEqual([]);
    expect(fy.duplicateIdentities).toEqual([]);
    expect(fy.mappingConflicts).toEqual([]);
  });

  test("Upstox imports only underlyings referenced by in-scope options (WP4A §3)", () => {
    const rows = [
      ...upstoxRows,
      {
        segment: "NSE_EQ", name: "UNRELATED LTD", exchange: "NSE", isin: "INE999A01020",
        instrument_type: "EQ", instrument_key: "NSE_EQ|UNRELATED", lot_size: 1,
        exchange_token: "7777", tick_size: 0.05, trading_symbol: "UNRELATED", short_name: "UNRELATED"
      },
      {
        segment: "NSE_INDEX", name: "UNRELATED INDEX", exchange: "NSE", instrument_type: "INDEX",
        instrument_key: "NSE_INDEX|Unrelated Index", exchange_token: "7778", tick_size: 0.05,
        trading_symbol: "UNRELATEDIDX", short_name: "UIDX"
      }
    ];
    const { batch, reconciliation, report } = buildUpstoxImport(rows, OPTS);

    // WP2: unreferenced NSE INDEX rows are now imported (full cash-index
    // catalogue); unreferenced EQ rows are still skipped.
    expect(report.inScopeUnderlyings).toBe(4); // NSE EQ/INDEX + BSE SENSEX + unrelated NSE index (BSE EQ TCS not referenced by in-scope derivative)
    expect(report.inScopeOptions).toBe(3); // BSE stock option out of product scope
    expect(report.skippedOutOfScope).toBe(5); // original 2 + unrelated EQ + BSE stock option + unreferenced BSE EQ
    expect(report.unresolvedUnderlyings).toEqual([]);

    const nativeIds = batch.mappings.map((m) => m.nativeIdentifier);
    expect(nativeIds).not.toContain("NSE_EQ|UNRELATED");
    expect(nativeIds).toContain("NSE_INDEX|Unrelated Index");
    expect(batch.instruments.some((i) => i.canonicalSymbol === "UNRELATED")).toBe(false);
    expect(batch.instruments.some((i) => i.canonicalSymbol === "UNRELATEDIDX")).toBe(true);
    expect(reconciliation.activeNativeIdentifiers.has("NSE_EQ|UNRELATED")).toBe(false);
    // WP2: the unreferenced NSE catalogue index is active in reconciliation.
    expect(reconciliation.activeNativeIdentifiers.has("NSE_INDEX|Unrelated Index")).toBe(true);
    // The genuinely referenced in-scope underlyings are still imported and mapped.
    for (const key of ["NSE_EQ|INE002A01018", "NSE_INDEX|Nifty 50", "BSE_INDEX|SENSEX"]) {
      expect(nativeIds).toContain(key);
      expect(reconciliation.activeNativeIdentifiers.has(key)).toBe(true);
    }
    // BSE EQ TCS is no longer imported: its only referencing derivative (BSE stock option) is out of scope.
    expect(nativeIds).not.toContain("BSE_EQ|INE467B01029");
  });

  test("index option: each provider resolves its own verified index underlying; no shared index identifier is fabricated", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wp4a-index-"));
    const handle = openDatabase({ dbPath: join(dir, "test.sqlite"), migrate: true });
    try {
      const repo = new SqliteCatalogRepository(handle.db, handle.sqlite);
      const sync = new CatalogSyncService(repo);
      const up = buildUpstoxImport(upstoxRows, OPTS);
      const fy = buildFyersImport(fyersFiles, OPTS);
      expect((await sync.applyBatch(up.batch)).status).toBe("COMPLETED");
      expect((await sync.applyBatch(fy.batch)).status).toBe("COMPLETED");

      // Upstox: NSE_INDEX|Nifty 50 (documented Upstox index key) resolves within its own snapshot.
      const upOpt = up.batch.instruments.find(
        (i) => i.instrumentCategory === "INDEX_OPTION" && i.exchange === "NSE" && i.derivative?.optionType === "PE"
      )!;
      const upUnderlying = up.batch.instruments.find((i) => i.canonicalId === upOpt.derivative!.underlyingCanonicalId)!;
      expect(upUnderlying.instrumentCategory).toBe("INDEX");
      expect(upUnderlying.stableIdentifier).toBe("NSE_INDEX|Nifty 50");
      expect(upUnderlying.exchangeSecurityId).toBe("9999");
      expect(upOpt.derivative!.underlyingCanonicalId).toBe(upUnderlying.canonicalId);
      expect((await repo.getMapping("UPSTOX", "NSE_INDEX|Nifty 50"))?.canonicalId).toBe(upUnderlying.canonicalId);

      // FYERS: NSE:NIFTY50-INDEX (documented option-chain symbol) resolves via underFyTok within its own snapshot.
      const fyOpt = fy.batch.instruments.find(
        (i) => i.instrumentCategory === "INDEX_OPTION" && i.exchange === "NSE" && i.derivative?.optionType === "PE"
      )!;
      const fyUnderlying = fy.batch.instruments.find((i) => i.canonicalId === fyOpt.derivative!.underlyingCanonicalId)!;
      expect(fyUnderlying.instrumentCategory).toBe("INDEX");
      expect(fyUnderlying.sourceMeta?.fyToken).toBe("101000000026009");
      expect(fyOpt.derivative!.underlyingCanonicalId).toBe(fyUnderlying.canonicalId);
      const fyUnderlyingMap = await repo.getMapping("FYERS", "NSE:NIFTY50-INDEX");
      expect(fyUnderlyingMap?.canonicalId).toBe(fyUnderlying.canonicalId);
      expect(fyUnderlyingMap?.sourceMeta?.fyToken).toBe("101000000026009");

      // Honest gap: the two masters carry provider-specific index tokens
      // (Upstox exchange_token 9999 vs FYERS exToken 26009) and no shared ISIN,
      // so the index underlyings do NOT converge. Do not fabricate a shared ID.
      expect(upUnderlying.canonicalId).not.toBe(fyUnderlying.canonicalId);
      expect(upOpt.canonicalId).not.toBe(fyOpt.canonicalId);
      expect(await repo.getMapping("UPSTOX", "NSE:NIFTY50-INDEX")).toBeNull();
      expect(await repo.getMapping("FYERS", "NSE_INDEX|Nifty 50")).toBeNull();
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("cross-provider convergence: same stock option -> one canonical ID, two mappings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wp4a-conv-"));
    const handle = openDatabase({ dbPath: join(dir, "test.sqlite"), migrate: true });
    try {
      const repo = new SqliteCatalogRepository(handle.db, handle.sqlite);
      const sync = new CatalogSyncService(repo);
      const up = buildUpstoxImport(upstoxRows, OPTS);
      const fy = buildFyersImport(fyersFiles, OPTS);
      expect((await sync.applyBatch(up.batch)).status).toBe("COMPLETED");
      expect((await sync.applyBatch(fy.batch)).status).toBe("COMPLETED");

      const upOpt = up.batch.instruments.find((i) => i.canonicalSymbol === "RELIANCE" && i.derivative?.optionType === "CE")!;
      const fyOpt = fy.batch.instruments.find((i) => i.canonicalSymbol === "RELIANCE" && i.derivative?.optionType === "CE")!;
      expect(upOpt.identityKey).toBe(fyOpt.identityKey);
      expect(upOpt.canonicalId).toBe(fyOpt.canonicalId);

      const maps = await repo.listMappingsByCanonicalId(upOpt.canonicalId);
      expect(maps.map((m) => m.provider).sort()).toEqual(["FYERS", "UPSTOX"]);
      expect(maps.find((m) => m.provider === "UPSTOX")?.nativeIdentifier).toBe("NSE_FO|REL-CE-1");
      expect(maps.find((m) => m.provider === "FYERS")?.nativeIdentifier).toBe("NSE:RELIANCE26DEC3000CE");
      expect((await repo.listInstruments()).length).toBeLessThan(up.batch.instruments.length + fy.batch.instruments.length);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });
});
