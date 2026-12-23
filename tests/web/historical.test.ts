// react is a workspace dependency of @markethub/web, not the repo root.
import { readFileSync } from "node:fs";
import { createElement } from "../../apps/web/node_modules/react";
import { renderToStaticMarkup } from "../../apps/web/node_modules/react-dom/server";
import { afterEach, describe, expect, test } from "bun:test";
import {
  backfillRequestSchema,
  candleIntervalSchema,
  istCalendarParts, istDateString, istDayStartMs, istMonthStartMs, nextIstMonthStartMs,
  parseIstDateOnly, parseIstDateRange, retentionCleanupResultSchema, retentionSettingsSchema,
  retentionSettingsViewSchema, type HistoricalCandle, type HistoricalSyncConfig,
  type HistoricalSyncJobView, type RetentionDataClass, type RetentionSettingsView
} from "../../packages/contracts/src/index";
import {
  buildBackfillRequest, cancelHistoricalJob, deleteSyncConfig, fetchCachedCandles, fetchCoverage,
  fetchHistoricalJob, fetchHistoricalJobs, fetchMarketSessions, fetchOnDemandCandles, fetchRetention,
  fetchRoutingSettings, fetchSchedulerStatus,
  fetchSyncConfigs, HistoricalHttpError, parseJobUnavailable, parseProvidersTried, parseScheduleMinutes,
  previewBackfill, refreshMarketCalendar, resetSchedulerBudget,
  resumeHistoricalJob, runRetentionCleanup, sanitizeJobError, saveRetention, saveRoutingSettings, saveSchedulerSettings,
  saveSyncConfig, scheduleJsonFromMinutes, scheduleMinutesOf, startBackfill
} from "../../apps/web/src/lib/historical";
import {
  draftFromView, parseRetentionDraft, retentionSaveDecision, retentionStatusInfo,
  type RetentionDraft, type RetentionLoadState
} from "../../apps/web/src/lib/retention-form";
import { HistoricalPanel, historicalFocusToForm, RetentionFieldsView, ScheduleFieldsView } from "../../apps/web/src/components/HistoricalPanel";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function fakeFetch(handler: (url: string, init?: RequestInit) => { status: number; body: unknown }) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { status, body } = handler(String(input), init);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
}

describe("retention client with ACTIVITY", () => {
  test("cleanup result includes activitiesDeleted and settings preserve ACTIVITY", async () => {
    fakeFetch(() => ({ status: 200, body: { ran: true, reason: null, candlesDeleted: 1, snapshotsDeleted: 2, activitiesDeleted: 3 } }));
    const result = await runRetentionCleanup();
    expect(result.activitiesDeleted).toBe(3);

    fakeFetch(() => ({
      status: 200,
      body: { settings: { version: 1, classes: { CANDLE: { maxAgeDays: 5 }, SNAPSHOT: { maxAgeDays: 7 }, ACTIVITY: { maxAgeDays: 9 } } }, valid: true, error: null }
    }));
    const view = await fetchRetention();
    expect(view.settings?.classes.ACTIVITY?.maxAgeDays).toBe(9);
    expect(view.settings?.classes.CANDLE?.maxAgeDays).toBe(5);
    expect(view.settings?.classes.SNAPSHOT?.maxAgeDays).toBe(7);
  });
});

const candle: HistoricalCandle = {
  canonicalId: "A", interval: "1D", tsMs: 1700000000000, open: 10, high: 12, low: 9, close: 11,
  volume: 100, oi: null, provider: "UPSTOX",
  provenance: { source: "provider-feed", provider: "UPSTOX", receivedAt: "2026-01-01T00:00:00.000Z" },
  receivedAtMs: 1700000000000
};

const config: HistoricalSyncConfig = {
  id: "sync-1", canonicalId: "A", interval: "1D", enabled: true,
  dateRangeJson: null, scheduleJson: null, providerPolicyJson: null,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
};

const request = { canonicalId: "A", interval: "1D" as const, fromMs: 1, toMs: 2 };

describe("India-local date-only range", () => {
  test("date-only selection maps to inclusive IST boundaries", () => {
    const range = parseIstDateRange("2026-01-05", "2026-01-05");
    expect(range).not.toBeNull();
    // 2026-01-05 00:00 IST = 2026-01-04 18:30Z; end = 23:59:59.999 IST
    expect(range!.fromMs).toBe(Date.parse("2026-01-04T18:30:00.000Z"));
    expect(range!.toMs).toBe(Date.parse("2026-01-05T18:29:59.999Z"));
  });

  test("multi-day selection covers the full final date and rejects inverted ranges", () => {
    const range = parseIstDateRange("2026-01-05", "2026-01-06");
    expect(range!.toMs).toBe(Date.parse("2026-01-06T18:29:59.999Z"));
    expect(parseIstDateRange("2026-01-06", "2026-01-05")).toBeNull();
    expect(parseIstDateRange("not-a-date", "2026-01-05")).toBeNull();
  });

  test("valid ordinary dates and leap day are accepted", () => {
    expect(Number.isFinite(parseIstDateOnly("2026-01-05"))).toBe(true);
    expect(Number.isFinite(parseIstDateOnly("2024-02-29"))).toBe(true); // leap day
    expect(parseIstDateOnly("2024-02-29")).toBe(Date.parse("2024-02-28T18:30:00.000Z"));
    expect(Number.isFinite(parseIstDateOnly("2000-02-29"))).toBe(true); // century leap year
  });

  test("impossible calendar dates are rejected, not normalized", () => {
    for (const invalid of [
      "2025-02-29", // non-leap year
      "1900-02-29", // century non-leap year
      "2026-02-30", // February has at most 29 days
      "2026-04-31", // April has 30 days
      "2026-00-10", // month 00
      "2026-13-10", // month 13
      "2026-01-00", // day 00
      "2026-01-32"  // day 32
    ]) {
      expect(Number.isNaN(parseIstDateOnly(invalid))).toBe(true);
      expect(parseIstDateRange(invalid, "2026-01-05")).toBeNull();
      expect(parseIstDateRange("2026-01-05", invalid)).toBeNull();
    }
  });

  test("four-digit year boundaries are handled without Date.UTC 0-99 remapping", () => {
    // Date.UTC(5, ...) would mean 1905; the four-digit string "0005" must mean year 5.
    // Verify via IST calendar parts: 00:00 IST is the previous UTC day, so UTC
    // getters would report year 4 for "0005-01-01".
    const year5 = parseIstDateOnly("0005-01-01");
    expect(Number.isFinite(year5)).toBe(true);
    expect(istCalendarParts(year5)).toEqual({ year: 5, month: 0, day: 1, weekday: istCalendarParts(year5).weekday });

    const year99 = parseIstDateOnly("0099-12-31");
    expect(istCalendarParts(year99).year).toBe(99);
    expect(istCalendarParts(year99).month).toBe(11);
    expect(istCalendarParts(year99).day).toBe(31);

    expect(Number.isFinite(parseIstDateOnly("9999-12-31"))).toBe(true);
    expect(istCalendarParts(parseIstDateOnly("0000-01-01")).year).toBe(0); // year 0 is a valid four-digit year
  });

  test("all IST boundary helpers avoid Date.UTC 0-99 remapping", () => {
    // A timestamp whose IST calendar date is 0005-01-15.
    const ts = parseIstDateOnly("0005-01-15");
    expect(istCalendarParts(istDayStartMs(ts))).toMatchObject({ year: 5, month: 0, day: 15 });
    expect(istCalendarParts(istMonthStartMs(ts))).toMatchObject({ year: 5, month: 0, day: 1 });
    expect(istCalendarParts(nextIstMonthStartMs(ts))).toMatchObject({ year: 5, month: 1, day: 1 });

    // December of year 0099 rolls into year 0100 for the next-month helper.
    const dec = parseIstDateOnly("0099-12-10");
    expect(istCalendarParts(nextIstMonthStartMs(dec))).toMatchObject({ year: 100, month: 0, day: 1 });
  });

  test("istDateString zero-pads years below 1000", () => {
    expect(istDateString(parseIstDateOnly("0005-01-15"))).toBe("0005-01-15");
    expect(istDateString(parseIstDateOnly("0099-12-31"))).toBe("0099-12-31");
    expect(istDateString(parseIstDateOnly("2026-01-05"))).toBe("2026-01-05");
  });
});

describe("M6-C Finding 3 — activity historical ref navigation uses IST dates", () => {
  test("focus conversion uses India-local calendar dates, not UTC slicing", () => {
    // 2026-01-05 00:00 IST = 2026-01-04T18:30:00.000Z. UTC slicing would
    // produce "2026-01-04"; istDateString must produce "2026-01-05".
    const fromMs = Date.parse("2026-01-04T18:30:00.000Z");
    const toMs = Date.parse("2026-01-05T18:29:59.999Z");
    const form = historicalFocusToForm({ canonicalId: "NIFTY", interval: "1D", fromMs, toMs });
    expect(form).not.toBeNull();
    expect(form!.from).toBe("2026-01-05");
    expect(form!.to).toBe("2026-01-05");
    expect(form!.canonicalId).toBe("NIFTY");
    expect(form!.interval).toBe("1D");
  });

  test("focus conversion validates the interval against the canonical contract", () => {
    const fromMs = Date.parse("2026-01-04T18:30:00.000Z");
    expect(historicalFocusToForm({ canonicalId: "NIFTY", interval: "BOGUS", fromMs, toMs: fromMs })).toBeNull();
    expect(historicalFocusToForm({ canonicalId: "NIFTY", interval: "60m", fromMs, toMs: fromMs })?.interval).toBe("60m");
  });

  test("panel renders the instrument picker, not a manual canonical-ID input", () => {
    const html = renderToStaticMarkup(createElement(HistoricalPanel, {}));
    expect(html).toContain("picker-value");
    expect(html).not.toContain('aria-label="Canonical instrument ID"');
  });

  test("interval selector renders every shared contract value including 30m", () => {
    // HistoricalPanel uses hooks, so render it rather than calling it directly.
    const html = renderToStaticMarkup(createElement(HistoricalPanel, {}));
    expect(candleIntervalSchema.options).toHaveLength(16);
    for (const interval of candleIntervalSchema.options) {
      expect(html).toContain(`value="${interval}"`);
    }
    expect(html).toContain('value="30m"');
    expect(html).toMatch(/<option value="1D" selected="">1D<\/option>/);
  });

  test("IST boundary near midnight maps to the correct local date", () => {
    // 23:30 IST on 2026-03-10 = 18:00Z on 2026-03-10; UTC slicing also gives
    // 03-10 here, but a late-evening UTC timestamp (e.g. 20:00Z) is already
    // 01:30 IST the next day and must roll forward.
    const lateMs = Date.parse("2026-03-10T20:00:00.000Z"); // 2026-03-11 01:30 IST
    const form = historicalFocusToForm({ canonicalId: "A", interval: "1D", fromMs: lateMs, toMs: lateMs });
    expect(form!.from).toBe("2026-03-11");
    expect(new Date(lateMs).toISOString().slice(0, 10)).toBe("2026-03-10"); // proves UTC slicing differs
  });
});

describe("historical web client", () => {
  test("cached candles are validated with the contracts schema", async () => {
    fakeFetch(() => ({ status: 200, body: { candles: [candle] } }));
    const result = await fetchCachedCandles(request);
    expect(result.candles.length).toBe(1);
    expect(result.candles[0]!.close).toBe(11);
  });

  test("invalid candle payload is rejected", async () => {
    fakeFetch(() => ({ status: 200, body: { candles: [{ close: "bad" }] } }));
    await expect(fetchCachedCandles(request)).rejects.toBeDefined();
  });

  test("coverage preserves unconfirmed gaps, basis and unavailable notes", async () => {
    fakeFetch(() => ({
      status: 200,
      body: {
        gaps: [{ canonicalId: "A", interval: "1D", fromMs: 1, toMs: 2, basis: "WEEKDAY_ONLY", confirmed: false, reason: "no candle stored" }],
        basis: "WEEKDAY_ONLY", confirmed: false,
        unavailableNotes: [{
          canonicalId: "A", interval: "1D", provider: "FYERS", rangeStartMs: 3, rangeEndMs: 4,
          kind: "UNAVAILABLE", reasonCode: "NO_DATA", reasonJson: "{}",
          requestedAtMs: 5, updatedAtMs: 5
        }]
      }
    }));
    const result = await fetchCoverage(request);
    expect(result.gaps[0]!.basis).toBe("WEEKDAY_ONLY");
    expect(result.gaps[0]!.confirmed).toBe(false);
    expect(result.confirmed).toBe(false);
    expect(result.unavailableNotes[0]!.reasonCode).toBe("NO_DATA");
    expect(result.unavailableNotes[0]!.provider).toBe("FYERS");
  });

  test("sync config CRUD round-trips and 403 is forbidden", async () => {
    fakeFetch(() => ({ status: 200, body: { configs: [config] } }));
    expect((await fetchSyncConfigs()).length).toBe(1);

    fakeFetch(() => ({ status: 200, body: { config } }));
    expect((await saveSyncConfig(config)).id).toBe("sync-1");

    fakeFetch(() => ({ status: 200, body: { ok: true } }));
    await expect(deleteSyncConfig("sync-1")).resolves.toBeUndefined();

    fakeFetch(() => ({ status: 403, body: { error: "forbidden", message: "local only" } }));
    try {
      await saveSyncConfig(config);
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(HistoricalHttpError);
      expect((error as HistoricalHttpError).kind).toBe("forbidden");
    }
  });

  test("retention view, save and cleanup fail-safe are surfaced", async () => {
    fakeFetch(() => ({ status: 200, body: { settings: null, valid: false, error: "not configured" } }));
    const invalid = await fetchRetention();
    expect(invalid.valid).toBe(false);
    expect(invalid.settings).toBeNull();

    fakeFetch(() => ({ status: 200, body: { settings: { version: 1, classes: { CANDLE: { maxAgeDays: 30 } } }, valid: true, error: null } }));
    const saved = await saveRetention({ version: 1, classes: { CANDLE: { maxAgeDays: 30 } } });
    expect(saved.valid).toBe(true);
    expect(saved.settings?.classes.CANDLE?.maxAgeDays).toBe(30);

    fakeFetch(() => ({ status: 200, body: { ran: false, reason: "invalid", candlesDeleted: 0, snapshotsDeleted: 0, activitiesDeleted: 0 } }));
    const cleanup = await runRetentionCleanup();
    expect(cleanup.ran).toBe(false);
    expect(cleanup.candlesDeleted).toBe(0);
  });
});

describe("WP6A — retention client validates complete envelopes", () => {
  test("fetchRetention rejects malformed full response envelopes", async () => {
    const malformed: unknown[] = [
      { settings: { version: 1, classes: {} }, valid: true, error: "unexpected error" },
      { settings: null, valid: false, error: "" },
      { settings: null, valid: true, error: null },
      { settings: { version: 1, classes: {} }, valid: "yes", error: null },
      { settings: { version: 99, classes: {} }, valid: true, error: null },
      { valid: false, error: "missing settings" },
      null
    ];
    for (const body of malformed) {
      fakeFetch(() => ({ status: 200, body }));
      await expect(fetchRetention()).rejects.toBeDefined();
    }
  });

  test("runRetentionCleanup rejects malformed or incomplete payloads instead of zero-defaulting", async () => {
    const ok = { ran: true, reason: null, candlesDeleted: 1, snapshotsDeleted: 2, activitiesDeleted: 3 };
    const malformed: unknown[] = [
      { ...ok, activitiesDeleted: undefined },
      { ran: true, reason: null, candlesDeleted: 1, snapshotsDeleted: 2 },
      { ...ok, candlesDeleted: 1.5 },
      { ...ok, candlesDeleted: -1 },
      { ...ok, candlesDeleted: "1" },
      { ...ok, reason: 5 },
      { ...ok, ran: "true" },
      null
    ];
    for (const body of malformed) {
      fakeFetch(() => ({ status: 200, body }));
      await expect(runRetentionCleanup()).rejects.toBeDefined();
    }
  });

  test("all three classes round-trip through the client and shared schemas", async () => {
    const settings = {
      version: 1 as const,
      classes: { CANDLE: { maxAgeDays: 5 }, SNAPSHOT: { maxAgeDays: 7 }, ACTIVITY: { maxAgeDays: 9 } }
    };
    fakeFetch(() => ({ status: 200, body: { settings, valid: true, error: null } }));
    const fetched = await fetchRetention();
    expect(retentionSettingsViewSchema.safeParse(fetched).success).toBe(true);
    expect(fetched.settings?.classes.CANDLE?.maxAgeDays).toBe(5);
    expect(fetched.settings?.classes.SNAPSHOT?.maxAgeDays).toBe(7);
    expect(fetched.settings?.classes.ACTIVITY?.maxAgeDays).toBe(9);

    fakeFetch(() => ({ status: 200, body: { settings, valid: true, error: null } }));
    const saved = await saveRetention(settings);
    expect(saved.valid).toBe(true);
    expect(saved.settings?.classes.ACTIVITY?.maxAgeDays).toBe(9);

    const cleanup = { ran: true, reason: null, candlesDeleted: 1, snapshotsDeleted: 2, activitiesDeleted: 3 };
    fakeFetch(() => ({ status: 200, body: cleanup }));
    const result = await runRetentionCleanup();
    expect(retentionCleanupResultSchema.safeParse(result).success).toBe(true);
    expect(result).toEqual(cleanup);
  });
});

describe("WP6A — retention form helpers", () => {
  const classes: RetentionDataClass[] = ["CANDLE", "SNAPSHOT", "ACTIVITY"];
  const cases: Array<{ raw: string; ok: boolean; value?: number }> = [
    { raw: "", ok: true },
    { raw: "   ", ok: true },
    { raw: "30", ok: true, value: 30 },
    { raw: "01", ok: true, value: 1 },
    { raw: "0", ok: false },
    { raw: "-1", ok: false },
    { raw: "1.5", ok: false },
    { raw: "1e2", ok: false },
    { raw: "1.0", ok: false },
    { raw: "1,000", ok: false },
    { raw: "+1", ok: false },
    { raw: "abc", ok: false },
    { raw: "9007199254740992", ok: false }
  ];

  test("parseRetentionDraft table-driven cases for every class", () => {
    for (const dataClass of classes) {
      for (const c of cases) {
        const draft: RetentionDraft = { CANDLE: "", SNAPSHOT: "", ACTIVITY: "", [dataClass]: c.raw };
        const { settings, errors } = parseRetentionDraft(draft);
        if (c.ok) {
          expect(settings).not.toBeNull();
          expect(Object.keys(errors)).toHaveLength(0);
          expect(settings!.classes[dataClass]?.maxAgeDays).toBe(c.value);
        } else {
          expect(settings).toBeNull();
          expect(typeof errors[dataClass]).toBe("string");
          expect(errors[dataClass]!.length).toBeGreaterThan(0);
        }
      }
    }
  });

  test("parseRetentionDraft does not mutate the supplied draft", () => {
    const draft: RetentionDraft = { CANDLE: " 30 ", SNAPSHOT: "abc", ACTIVITY: "" };
    const before = JSON.stringify(draft);
    parseRetentionDraft(draft);
    expect(JSON.stringify(draft)).toBe(before);
  });

  test("parseRetentionDraft returns field-specific errors for multiple invalid fields", () => {
    const { settings, errors } = parseRetentionDraft({ CANDLE: "-1", SNAPSHOT: "1.5", ACTIVITY: "30" });
    expect(settings).toBeNull();
    expect(typeof errors.CANDLE).toBe("string");
    expect(typeof errors.SNAPSHOT).toBe("string");
    expect(errors.ACTIVITY).toBeUndefined();
  });

  test("parseRetentionDraft returns a schema-valid settings object when all fields are valid", () => {
    const { settings, errors } = parseRetentionDraft({ CANDLE: "30", SNAPSHOT: "01", ACTIVITY: "9" });
    expect(errors).toEqual({});
    expect(settings).toEqual({
      version: 1,
      classes: { CANDLE: { maxAgeDays: 30 }, SNAPSHOT: { maxAgeDays: 1 }, ACTIVITY: { maxAgeDays: 9 } }
    });
    expect(retentionSettingsSchema.safeParse(settings).success).toBe(true);
  });

  test("draftFromView maps valid views to digit strings and invalid/missing views to blanks", () => {
    const validView: RetentionSettingsView = {
      settings: { version: 1, classes: { CANDLE: { maxAgeDays: 30 }, ACTIVITY: { maxAgeDays: 9 } } },
      valid: true,
      error: null
    };
    expect(draftFromView(validView)).toEqual({ CANDLE: "30", SNAPSHOT: "", ACTIVITY: "9" });

    const emptyView: RetentionSettingsView = { settings: { version: 1, classes: {} }, valid: true, error: null };
    expect(draftFromView(emptyView)).toEqual({ CANDLE: "", SNAPSHOT: "", ACTIVITY: "" });

    const invalidView: RetentionSettingsView = { settings: null, valid: false, error: "not configured" };
    expect(draftFromView(invalidView)).toEqual({ CANDLE: "", SNAPSHOT: "", ACTIVITY: "" });
  });
});

describe("WP6A — retention panel static rendering", () => {
  test("renders three text/numeric inputs, no number inputs, and honest status copy", () => {
    const html = renderToStaticMarkup(createElement(HistoricalPanel, {}));
    const labels = ["Candle max age days", "Snapshot max age days", "Activity max age days"];
    for (const label of labels) {
      expect(html).toContain(`aria-label="${label}"`);
      expect(html).toMatch(new RegExp(`aria-label="${label}"[^>]*value=""`));
    }
    expect(html.match(/type="text"/g)?.length).toBe(3);
    expect(html.toLowerCase().match(/inputmode="numeric"/g)?.length).toBe(3);
    expect(html).not.toContain('type="number"');
    // Initial render is the loading state: Save is disabled until the read succeeds.
    expect(html).toContain("Loading saved retention settings…");
    const saveButton = html.match(/<button[^>]*>Save retention<\/button>/)?.[0] ?? "";
    expect(saveButton).toContain('disabled=""');
    expect(html).toContain("Edits are not saved until you select Save retention.");
    expect(html).toContain("Run cleanup uses the saved settings, not this unsaved draft.");
    expect(html).toContain("Valid settings with no limits delete nothing.");
  });

  test("shared status helper pins all three distinct persisted-state messages", () => {
    const source = readFileSync(new URL("../../apps/web/src/lib/retention-form.ts", import.meta.url), "utf8");
    expect(source).toContain("No valid saved retention settings. Cleanup is disabled and deletes nothing.");
    expect(source).toContain("Saved settings are valid, but no retention limits are configured. Cleanup will delete nothing.");
    expect(source).toContain("Saved retention limits apply only to the configured data classes.");
  });
});

describe("WP6A — retention save decision (component wiring seam)", () => {
  test("invalid draft blocks save with field-specific errors and no settings", () => {
    const decision = retentionSaveDecision({ CANDLE: "", SNAPSHOT: "", ACTIVITY: "1.5" });
    expect(decision.kind).toBe("block");
    if (decision.kind === "block") {
      expect(decision.errors.ACTIVITY).toBeDefined();
      expect(decision.errors.CANDLE).toBeUndefined();
      expect(decision.errors.SNAPSHOT).toBeUndefined();
      expect("settings" in decision).toBe(false);
    }
  });

  test("valid draft returns a schema-valid settings object for save", () => {
    const decision = retentionSaveDecision({ CANDLE: "30", SNAPSHOT: "01", ACTIVITY: "9" });
    expect(decision.kind).toBe("save");
    if (decision.kind === "save") {
      expect(retentionSettingsSchema.safeParse(decision.settings).success).toBe(true);
      expect(decision.settings).toEqual({
        version: 1,
        classes: { CANDLE: { maxAgeDays: 30 }, SNAPSHOT: { maxAgeDays: 1 }, ACTIVITY: { maxAgeDays: 9 } }
      });
    }
  });

  test("blank draft saves a valid empty settings object", () => {
    const decision = retentionSaveDecision({ CANDLE: "", SNAPSHOT: "", ACTIVITY: "" });
    expect(decision.kind).toBe("save");
    if (decision.kind === "save") {
      expect(decision.settings).toEqual({ version: 1, classes: {} });
      expect(retentionSettingsSchema.safeParse(decision.settings).success).toBe(true);
    }
  });

  test("component routes save through the decision seam with a single save call", () => {
    const source = readFileSync(new URL("../../apps/web/src/components/HistoricalPanel.tsx", import.meta.url), "utf8");
    expect(source).toContain("retentionSaveDecision(retentionDraft)");
    expect(source).toContain("saveRetention(decision.settings)");
    expect(source.match(/saveRetention\(/g)?.length).toBe(1);
  });
});

describe("WP6A — retention fields view static rendering", () => {
  test("retains invalid raw text, shows field error and aria-invalid without a DOM", () => {
    const status = "No valid saved retention settings. Cleanup is disabled and deletes nothing.";
    const html = renderToStaticMarkup(createElement(RetentionFieldsView, {
      draft: { CANDLE: "", SNAPSHOT: "", ACTIVITY: "1.5" },
      errors: { ACTIVITY: "Enter a positive whole number of days." },
      status,
      saveDisabled: false,
      onChange: () => {},
      onSave: () => {},
      onCleanup: () => {}
    }));

    // Raw invalid text is retained verbatim in the controlled input.
    expect(html).toContain('aria-label="Activity max age days"');
    expect(html).toMatch(/aria-label="Activity max age days"[^>]*value="1\.5"/);
    expect(html.match(/aria-invalid="true"/g)?.length).toBe(1);
    expect(html.match(/aria-invalid="false"/g)?.length).toBe(2);
    expect(html).toContain("Enter a positive whole number of days.");
    expect(html).toContain('role="alert"');

    // Three text/numeric inputs, no number input.
    expect(html.match(/type="text"/g)?.length).toBe(3);
    expect(html.toLowerCase().match(/inputmode="numeric"/g)?.length).toBe(3);
    expect(html).not.toContain('type="number"');

    // Status, saved-vs-unsaved copy and both actions.
    expect(html).toContain(status);
    expect(html).toContain("Edits are not saved until you select Save retention.");
    expect(html).toContain("Run cleanup uses the saved settings, not this unsaved draft.");
    expect(html).toContain("Save retention");
    expect(html).toContain("Run cleanup");
  });
});

describe("WP6A — retention load state gating", () => {
  test("loading blocks save with a loading message", () => {
    const loadState: RetentionLoadState = "loading";
    const info = retentionStatusInfo(loadState, null);
    expect(info.canSave).toBe(false);
    expect(info.text).toContain("Loading saved retention settings");
  });

  test("failed load blocks save and asks for a reload", () => {
    const info = retentionStatusInfo("failed", null);
    expect(info.canSave).toBe(false);
    expect(info.text).toContain("Could not load saved retention settings");
  });

  test("loaded invalid view allows a deliberate empty save", () => {
    const view: RetentionSettingsView = { settings: null, valid: false, error: "retention settings not configured" };
    const info = retentionStatusInfo("loaded", view);
    expect(info.canSave).toBe(true);
    expect(info.text).toBe("No valid saved retention settings. Cleanup is disabled and deletes nothing.");
  });

  test("loaded valid empty view allows save with the valid-empty message", () => {
    const view: RetentionSettingsView = { settings: { version: 1, classes: {} }, valid: true, error: null };
    const info = retentionStatusInfo("loaded", view);
    expect(info.canSave).toBe(true);
    expect(info.text).toBe("Saved settings are valid, but no retention limits are configured. Cleanup will delete nothing.");
  });

  test("loaded valid view with a CANDLE limit allows save with the limits message", () => {
    const view: RetentionSettingsView = {
      settings: { version: 1, classes: { CANDLE: { maxAgeDays: 30 } } }, valid: true, error: null
    };
    const info = retentionStatusInfo("loaded", view);
    expect(info.canSave).toBe(true);
    expect(info.text).toBe("Saved retention limits apply only to the configured data classes.");
  });

  test("component wires load state into status, saveDisabled and the handler guard", () => {
    const source = readFileSync(new URL("../../apps/web/src/components/HistoricalPanel.tsx", import.meta.url), "utf8");
    expect(source).toContain("retentionStatusInfo(retentionLoadState, retentionView)");
    expect(source).toContain("saveDisabled={!statusInfo.canSave}");
    expect(source).toContain('if (retentionLoadState !== "loaded") return;');
    // Existing single-save-call assertion remains intact.
    expect(source).toContain("saveRetention(decision.settings)");
    expect(source.match(/saveRetention\(/g)?.length).toBe(1);
  });
});

describe("WP6A — retention save button disabled state", () => {
  function render(saveDisabled: boolean): string {
    return renderToStaticMarkup(createElement(RetentionFieldsView, {
      draft: { CANDLE: "", SNAPSHOT: "", ACTIVITY: "" },
      errors: {},
      status: "Loading saved retention settings…",
      saveDisabled,
      onChange: () => {},
      onSave: () => {},
      onCleanup: () => {}
    }));
  }

  test("saveDisabled true renders a disabled Save button but leaves cleanup enabled", () => {
    const html = render(true);
    const saveButton = html.match(/<button[^>]*>Save retention<\/button>/)?.[0] ?? "";
    expect(saveButton).toContain('disabled=""');
    const cleanupButton = html.match(/<button[^>]*>Run cleanup<\/button>/)?.[0] ?? "";
    expect(cleanupButton).not.toContain('disabled=""');
  });

  test("saveDisabled false renders an enabled Save button", () => {
    const html = render(false);
    const saveButton = html.match(/<button[^>]*>Save retention<\/button>/)?.[0] ?? "";
    expect(saveButton).not.toContain('disabled=""');
  });
});

describe("historical on-demand fetch (P1 integration)", () => {
  test("client calls POST /api/historical/fetch with canonical ID only", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    fakeFetch((url, init) => {
      seenUrl = url;
      seenInit = init;
      return {
        status: 200,
        body: {
          candles: [candle],
          gaps: [],
          unavailable: [],
          conflicts: 0,
          providersTried: ["UPSTOX"]
        }
      };
    });

    const result = await fetchOnDemandCandles(request);
    expect(seenUrl).toBe("/api/historical/fetch");
    expect(seenInit?.method).toBe("POST");
    expect((seenInit?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    const body = JSON.parse(String(seenInit?.body));
    expect(body).toEqual({ canonicalId: "A", interval: "1D", fromMs: 1, toMs: 2 });
    expect(body.nativeIdentifier).toBeUndefined();
    expect(result.candles).toHaveLength(1);
    expect(result.providersTried).toEqual(["UPSTOX"]);
    expect(result.conflicts).toBe(0);
  });

  test("client surfaces 503 locked/unavailable honestly", async () => {
    fakeFetch(() => ({ status: 503, body: { error: "unavailable", message: "Historical providers are locked" } }));
    try {
      await fetchOnDemandCandles(request);
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(HistoricalHttpError);
      expect((error as HistoricalHttpError).kind).toBe("unavailable");
      expect((error as HistoricalHttpError).message).toContain("locked");
    }
  });

  test("client rejects malformed on-demand payloads", async () => {
    fakeFetch(() => ({ status: 200, body: { candles: [], gaps: [], unavailable: [], conflicts: "nope", providersTried: [] } }));
    await expect(fetchOnDemandCandles(request)).rejects.toBeInstanceOf(HistoricalHttpError);
  });

  test("panel renders Fetch from provider action", () => {
    const html = renderToStaticMarkup(createElement(HistoricalPanel, {}));
    expect(html).toContain("Fetch from provider");
    expect(html).toContain("Read cached");
  });
});

// --- Phase 3 WP 3c: schedule editor, backfill preview/start, jobs list ---

const job: HistoricalSyncJobView = {
  runId: "run-1", configId: null, canonicalId: "A", interval: "1D", kind: "BACKFILL", status: "QUEUED",
  requestedFromMs: 1, requestedToMs: 2, nextFromMs: null, nextAttemptAtMs: null, pauseReason: null,
  scheduledForMs: null, sessionDate: null, taskKind: null, requestedMode: null,
  attemptCount: 0, providerRequests: 0, consecutiveEmpty: 0,
  providersTriedJson: "[]", unavailableJson: "[]", candlesInserted: 0, candlesUnchanged: 0,
  conflicts: 0, candlesRefreshed: 0, lastErrorCode: null, lastErrorDetail: null,
  createdAt: "2026-01-01T00:00:00.000Z", startedAt: null, finishedAt: null, updatedAt: "2026-01-01T00:00:00.000Z"
};

const previewOk = {
  ok: true, providers: ["FYERS"], chunkCount: 2, estimatedRequests: 2, backfillCapRemaining: 8,
  firstChunk: { fromMs: 1, toMs: 2 }, warnings: ["range starts before documented availability"]
};

describe("Phase 3 WP 3c — backfill request mapping", () => {
  test("date-only values map to the inclusive IST range and validate against the contract", () => {
    const built = buildBackfillRequest({ canonicalId: " NIFTY ", interval: "1D", from: "2026-01-05", to: "2026-01-06" });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request).toEqual({
      canonicalId: "NIFTY", interval: "1D",
      fromMs: Date.parse("2026-01-04T18:30:00.000Z"),
      toMs: Date.parse("2026-01-06T18:29:59.999Z")
    });
    expect(backfillRequestSchema.safeParse(built.request).success).toBe(true);
  });

  test("blank instrument, invalid or inverted dates are rejected before any call", () => {
    expect(buildBackfillRequest({ canonicalId: "  ", interval: "1D", from: "2026-01-05", to: "2026-01-05" }).ok).toBe(false);
    expect(buildBackfillRequest({ canonicalId: "A", interval: "1D", from: "not-a-date", to: "2026-01-05" }).ok).toBe(false);
    expect(buildBackfillRequest({ canonicalId: "A", interval: "1D", from: "2026-01-06", to: "2026-01-05" }).ok).toBe(false);
  });

  test("provider is passed through only when valid", () => {
    const withProvider = buildBackfillRequest({ canonicalId: "A", interval: "1D", from: "2026-01-05", to: "2026-01-05", provider: "UPSTOX" });
    expect(withProvider.ok).toBe(true);
    if (withProvider.ok) expect(withProvider.request.provider).toBe("UPSTOX");
    expect(buildBackfillRequest({ canonicalId: "A", interval: "1D", from: "2026-01-05", to: "2026-01-05", provider: "BOGUS" }).ok).toBe(false);
  });
});

describe("Phase 3 WP 3c — backfill preview/start error handling", () => {
  test("preview posts the validated request and parses an estimate", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    fakeFetch((url, init) => {
      seenUrl = url;
      seenInit = init;
      return { status: 200, body: previewOk };
    });

    const result = await previewBackfill(request);
    expect(seenUrl).toBe("/api/historical/jobs/backfill/preview");
    expect(seenInit?.method).toBe("POST");
    expect(JSON.parse(String(seenInit?.body))).toEqual(request);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.providers).toEqual(["FYERS"]);
      expect(result.chunkCount).toBe(2);
      expect(result.estimatedRequests).toBe(2);
      expect(result.warnings).toHaveLength(1);
    }
  });

  test("a preview refusal is returned as data, not thrown", async () => {
    fakeFetch(() => ({ status: 200, body: { ok: false, reason: "NO_ELIGIBLE_PROVIDER", message: "no ACTIVE catalog mapping" } }));
    const refused = await previewBackfill(request);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.reason).toBe("NO_ELIGIBLE_PROVIDER");
      expect(refused.message).toContain("ACTIVE");
    }
  });

  test("malformed preview payloads and auth failures are surfaced as HistoricalHttpError", async () => {
    fakeFetch(() => ({ status: 200, body: { ok: true, providers: ["FYERS"] } }));
    await expect(previewBackfill(request)).rejects.toBeInstanceOf(HistoricalHttpError);

    fakeFetch(() => ({ status: 403, body: { error: "forbidden", message: "Backfill is local-owner only" } }));
    try {
      await previewBackfill(request);
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(HistoricalHttpError);
      expect((error as HistoricalHttpError).kind).toBe("forbidden");
    }
  });

  test("start returns the queued job on 202", async () => {
    fakeFetch(() => ({ status: 202, body: { job, preview: previewOk } }));
    const started = await startBackfill(request);
    expect(started.ok).toBe(true);
    if (started.ok) {
      expect(started.job.runId).toBe("run-1");
      expect(started.preview.chunkCount).toBe(2);
    }
  });

  test("a 409 start refusal is returned as preview data and creates no job", async () => {
    fakeFetch(() => ({ status: 409, body: { ok: false, reason: "BACKFILL_DAILY_CAP", message: "backfill daily cap reached" } }));
    const refused = await startBackfill(request);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.preview.reason).toBe("BACKFILL_DAILY_CAP");
  });

  test("start rejects a malformed success payload", async () => {
    fakeFetch(() => ({ status: 202, body: { job, preview: { ok: true } } }));
    await expect(startBackfill(request)).rejects.toBeInstanceOf(HistoricalHttpError);
  });
});

describe("Phase 3 WP 3c — historical jobs client", () => {
  test("list, detail, cancel and resume parse job views", async () => {
    fakeFetch(() => ({ status: 200, body: { jobs: [job] } }));
    const jobs = await fetchHistoricalJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.runId).toBe("run-1");

    fakeFetch(() => ({ status: 200, body: { job } }));
    expect((await fetchHistoricalJob("run-1")).status).toBe("QUEUED");

    let cancelUrl = "";
    fakeFetch((url) => {
      cancelUrl = url;
      return { status: 200, body: { ok: true, job: { ...job, status: "CANCELLED" } } };
    });
    expect((await cancelHistoricalJob("run-1")).status).toBe("CANCELLED");
    expect(cancelUrl).toBe("/api/historical/jobs/run-1/cancel");

    fakeFetch(() => ({ status: 200, body: { ok: true, job: { ...job, status: "PAUSED" } } }));
    expect((await resumeHistoricalJob("run-1")).status).toBe("PAUSED");
  });

  test("malformed job payloads are rejected", async () => {
    fakeFetch(() => ({ status: 200, body: { jobs: [{ runId: "run-1" }] } }));
    await expect(fetchHistoricalJobs()).rejects.toBeDefined();

    fakeFetch(() => ({ status: 200, body: { ok: true } }));
    await expect(cancelHistoricalJob("run-1")).rejects.toBeInstanceOf(HistoricalHttpError);
  });

  test("a 404 job control surfaces the server message", async () => {
    fakeFetch(() => ({ status: 404, body: { error: "not_found", message: "Job not found or already finished" } }));
    await expect(cancelHistoricalJob("run-1")).rejects.toMatchObject({ message: "Job not found or already finished" });
  });

  test("saveSyncConfig updates by id with PUT", async () => {
    let seenUrl = "";
    let seenMethod = "";
    fakeFetch((url, init) => {
      seenUrl = url;
      seenMethod = String(init?.method);
      return { status: 200, body: { config: { ...config, scheduleJson: '{"everyMinutes":15}' } } };
    });
    const saved = await saveSyncConfig({ ...config, scheduleJson: scheduleJsonFromMinutes(15) });
    expect(seenUrl).toBe("/api/historical/sync-configs/sync-1");
    expect(seenMethod).toBe("PUT");
    expect(saved.scheduleJson).toBe('{"everyMinutes":15}');
  });
});

describe("Phase 3 WP 3c — schedule validation passthrough", () => {
  test("parseScheduleMinutes accepts only blank or whole minutes 5-1440", () => {
    expect(parseScheduleMinutes("")).toEqual({ ok: true, minutes: null });
    expect(parseScheduleMinutes("   ")).toEqual({ ok: true, minutes: null });
    expect(parseScheduleMinutes("5")).toEqual({ ok: true, minutes: 5 });
    expect(parseScheduleMinutes("1440")).toEqual({ ok: true, minutes: 1440 });
    for (const raw of ["0", "4", "1441", "-5", "1.5", "1e2", "abc", "+60"]) {
      expect(parseScheduleMinutes(raw).ok).toBe(false);
    }
  });

  test("scheduleMinutesOf never defaults invalid stored JSON", () => {
    expect(scheduleMinutesOf(null)).toEqual({ ok: true, minutes: null });
    expect(scheduleMinutesOf('{"everyMinutes":15}')).toEqual({ ok: true, minutes: 15 });
    expect(scheduleMinutesOf("not json").ok).toBe(false);
    expect(scheduleMinutesOf('{"everyMinutes":1}').ok).toBe(false);
  });

  test("scheduleJsonFromMinutes round-trips and null stays unscheduled", () => {
    expect(scheduleJsonFromMinutes(null)).toBeNull();
    const json = scheduleJsonFromMinutes(15);
    expect(json).toBe('{"everyMinutes":15}');
    expect(scheduleMinutesOf(json)).toEqual({ ok: true, minutes: 15 });
  });

  test("sanitizeJobError bounds and flattens provider text", () => {
    expect(sanitizeJobError(null, null)).toBeNull();
    expect(sanitizeJobError("RATE_LIMITED", null)).toBe("RATE_LIMITED");
    expect(sanitizeJobError(null, "a\n\tb   c")).toBe("a b c");
    expect(sanitizeJobError("CODE", "   ")).toBe("CODE");
    const long = sanitizeJobError("CODE", "x".repeat(500));
    expect(long).not.toBeNull();
    expect(long!.startsWith("CODE: ")).toBe(true);
    expect(long!.endsWith("…")).toBe(true);
    expect(long!.length).toBeLessThan(250);
  });
});

describe("Phase 3 WP 3c — schedule view and panel actions", () => {
  test("ScheduleFieldsView renders the raw draft, saved cadence and field error", () => {
    const html = renderToStaticMarkup(createElement(ScheduleFieldsView, {
      configId: "sync-1",
      value: "4",
      error: "Enter whole minutes between 5 and 1440, or leave blank for unscheduled.",
      savedMinutes: 15,
      onChange: () => {},
      onSave: () => {},
      onClear: () => {}
    }));
    expect(html).toContain('aria-label="Schedule minutes for sync-1"');
    expect(html).toMatch(/aria-label="Schedule minutes for sync-1"[^>]*value="4"/);
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain("Saved: every 15 min");
    expect(html).toContain("Save schedule");
    expect(html).toContain("Clear");
    expect(html).toContain("Enter whole minutes between 5 and 1440");
  });

  test("panel renders backfill actions with Start disabled until a preview succeeds", () => {
    const html = renderToStaticMarkup(createElement(HistoricalPanel, {}));
    expect(html).toContain("Preview backfill");
    const startButton = html.match(/<button[^>]*>Start backfill<\/button>/)?.[0] ?? "";
    expect(startButton).toContain('disabled=""');
    expect(html).toContain("Historical jobs");
    expect(html).toContain("Refresh jobs");
  });
});

describe("WP5P-3 — scheduler client and panel section", () => {
  const status = {
    enabled: false,
    sessionSchedulerEnabled: false,
    routing: { mode: "AUTO", provider: null },
    jobsByStatus: { QUEUED: 2, SUCCEEDED: 5 },
    stateValid: true,
    backfillCap: { remainingByProvider: { FYERS: 480, UPSTOX: 100 } }
  };

  test("fetchSchedulerStatus parses the shared status schema", async () => {
    let seenUrl = "";
    fakeFetch((url) => { seenUrl = url; return { status: 200, body: status }; });
    const result = await fetchSchedulerStatus();
    expect(seenUrl).toBe("/api/historical/scheduler");
    expect(result.enabled).toBe(false); // default OFF preserved from server
    expect(result.jobsByStatus).toEqual({ QUEUED: 2, SUCCEEDED: 5 });
    expect(result.backfillCap.remainingByProvider.FYERS).toBe(480);
  });

  test("malformed scheduler status payloads are rejected", async () => {
    fakeFetch(() => ({ status: 200, body: { enabled: "yes" } }));
    await expect(fetchSchedulerStatus()).rejects.toBeInstanceOf(HistoricalHttpError);
  });

  test("saveSchedulerSettings PUTs the strict {enabled} body and parses the reply", async () => {
    let seenMethod = "";
    let seenBody = "";
    fakeFetch((_url, init) => {
      seenMethod = String(init?.method);
      seenBody = String(init?.body ?? "");
      return { status: 200, body: { enabled: true } };
    });
    const saved = await saveSchedulerSettings(true);
    expect(seenMethod).toBe("PUT");
    expect(JSON.parse(seenBody)).toEqual({ enabled: true });
    expect(saved.enabled).toBe(true);
  });

  test("resetSchedulerBudget posts and parses; a 409 refusal surfaces honestly", async () => {
    fakeFetch(() => ({ status: 200, body: { reset: true, providers: ["FYERS"], istDate: "2026-12-14" } }));
    expect(await resetSchedulerBudget()).toEqual({ providers: ["FYERS"], istDate: "2026-12-14" });

    fakeFetch(() => ({ status: 409, body: { error: "invalid_request", message: "No corrupt gate state to reset" } }));
    await expect(resetSchedulerBudget()).rejects.toMatchObject({ message: "No corrupt gate state to reset" });
  });

  test("routing settings round-trip through the strict contract", async () => {
    let seenBody = "";
    fakeFetch((_url, init) => {
      if (String(init?.method) === "PUT") {
        seenBody = String(init?.body ?? "");
        return { status: 200, body: JSON.parse(seenBody) };
      }
      return { status: 200, body: { mode: "AUTO", provider: null } };
    });
    expect(await fetchRoutingSettings()).toEqual({ mode: "AUTO", provider: null });
    expect(await saveRoutingSettings({ mode: "MANUAL", provider: "FYERS" })).toEqual({ mode: "MANUAL", provider: "FYERS" });
    expect(JSON.parse(seenBody)).toEqual({ mode: "MANUAL", provider: "FYERS" });
    fakeFetch(() => ({ status: 200, body: { mode: "MANUAL", provider: null } })); // MANUAL needs a provider
    await expect(fetchRoutingSettings()).rejects.toBeInstanceOf(HistoricalHttpError);
  });

  test("market session query and refresh parse the shared contracts", async () => {
    const session = {
      exchange: "NSE", segment: "CASH", sessionDate: "2026-01-05", state: "OPEN",
      windowsJson: "[]", source: "upstox:timings", fetchedAtMs: 1, expiresAtMs: 2
    };
    let seenRefresh = false;
    fakeFetch((url) => {
      if (url.startsWith("/api/market/sessions/refresh")) {
        seenRefresh = true;
        return { status: 200, body: { refreshed: true, reason: null, sessions: [session] } };
      }
      return { status: 200, body: { date: "2026-01-05", sessions: [session] } };
    });
    expect(await fetchMarketSessions("2026-01-05")).toEqual([session]);
    const refresh = await refreshMarketCalendar("2026-01-05");
    expect(refresh.refreshed).toBe(true);
    expect(refresh.sessions).toEqual([session]);
    expect(seenRefresh).toBe(true);
  });

  test("panel renders the P1 routing and calendar configuration surfaces", () => {
    const html = renderToStaticMarkup(createElement(HistoricalPanel, {}));
    expect(html).toContain("Market session calendar");
    expect(html).toContain("Refresh from provider");
    const source = readFileSync(new URL("../../apps/web/src/components/HistoricalPanel.tsx", import.meta.url), "utf8");
    expect(source).toContain("Routing mode");
    expect(source).toContain("MANUAL routing requires an explicit provider");
    expect(source).toContain("Enable session scheduler");
    // The toggle stays visible but the refusal is explained (P1-05).
    expect(source).toContain("Phase 2 acceptance");
  });

  test("panel renders the scheduler section with the enqueue-gate copy in source", () => {
    const html = renderToStaticMarkup(createElement(HistoricalPanel, {}));
    expect(html).toContain("Historical scheduler");
    expect(html).toContain("Refresh scheduler");
    const source = readFileSync(new URL("../../apps/web/src/components/HistoricalPanel.tsx", import.meta.url), "utf8");
    expect(source).toContain("does not cancel already-queued");
    expect(source).toContain("not a kill switch");
    expect(source).toContain("OFF (default)");
  });
});

describe("WP5P-4/5 — provider selector, job detail, evidence fields", () => {
  test("job evidence parsers are defensive and never throw", () => {
    expect(parseProvidersTried('["FYERS","UPSTOX"]')).toEqual(["FYERS", "UPSTOX"]);
    expect(parseProvidersTried("not json")).toEqual([]);
    expect(parseProvidersTried('{"a":1}')).toEqual([]);
    expect(parseProvidersTried('["FYERS", 3]')).toEqual(["FYERS"]);
    expect(parseJobUnavailable('[{"provider":"FYERS","reasonCode":"DATE_LIMIT","detail":"before window"}]'))
      .toEqual([{ provider: "FYERS", reasonCode: "DATE_LIMIT", detail: "before window" }]);
    expect(parseJobUnavailable("[]")).toEqual([]);
    expect(parseJobUnavailable("broken")).toEqual([]);
    expect(parseJobUnavailable('[{"provider":"FYERS"}]')).toEqual([]);
  });

  test("job views carry evidence fields through the client schema", async () => {
    const evidenced = {
      ...job, consecutiveEmpty: 2,
      providersTriedJson: '["FYERS"]',
      unavailableJson: '[{"provider":"FYERS","reasonCode":"DATE_LIMIT","detail":"before window"}]'
    };
    fakeFetch(() => ({ status: 200, body: { jobs: [evidenced] } }));
    const jobs = await fetchHistoricalJobs();
    expect(jobs[0]!.consecutiveEmpty).toBe(2);
    expect(parseProvidersTried(jobs[0]!.providersTriedJson)).toEqual(["FYERS"]);
    expect(parseJobUnavailable(jobs[0]!.unavailableJson)[0]!.reasonCode).toBe("DATE_LIMIT");
  });

  test("panel renders the backfill provider selector and job detail affordance", () => {
    const html = renderToStaticMarkup(createElement(HistoricalPanel, {}));
    expect(html).toContain('aria-label="Backfill provider"');
    expect(html).toMatch(/<option value=""[^>]*>Any provider<\/option>/);
    expect(html).toContain('<option value="FYERS">FYERS</option>');
    expect(html).toContain('<option value="UPSTOX">UPSTOX</option>');
    const source = readFileSync(new URL("../../apps/web/src/components/HistoricalPanel.tsx", import.meta.url), "utf8");
    expect(source).toContain("Cursor (next from)");
    expect(source).toContain("Consecutive empty");
    expect(source).toContain("Providers tried");
    expect(source).toContain("Hide details");
  });

  test("pinned provider flows into the validated backfill request", () => {
    const built = buildBackfillRequest({
      canonicalId: "NIFTY", interval: "1D", from: "2026-01-05", to: "2026-01-06", provider: "UPSTOX"
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.provider).toBe("UPSTOX");
  });
});
