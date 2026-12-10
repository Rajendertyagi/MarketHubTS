import { useEffect, useRef, useState } from "react";
import type { CanonicalInstrument, IndexFamily, SubscriptionSelection, SubscriptionStateView } from "@markethub/contracts";
import {
  fetchSubscriptions, getWriteGeneration, isWritePending, replaceSubscriptions,
  SubscriptionHttpError, type SubscriptionErrorKind
} from "../lib/subscriptions";
import {
  formatInstrumentLabel, hasCatalogSearchGate, INDEX_FAMILY_OPTIONS,
  searchInstruments as searchCatalogInstruments
} from "../lib/catalog";
import { createSubscriptionPoller, type SubscriptionPoller } from "../lib/subscription-poller";
import { createRetrySleep } from "../lib/retry-sleep";
import { useLiveStore, type SubscriptionErrorState } from "../store/live-store";
import { InstrumentPicker } from "./InstrumentPicker";
import { StatusBadge } from "./StatusBadge";
import { SubscriptionRuntimeView } from "./SubscriptionRuntimeView";

const ERROR_LABELS: Record<SubscriptionErrorKind | "runtime", string> = {
  forbidden: "Local-owner only — subscription changes must be made on the application host.",
  validation: "Validation error",
  persistence: "Persistence failure — desired state was not saved.",
  internal: "Internal error",
  runtime: "Desired state saved; runtime reconciliation failed"
};

function errorState(error: unknown): SubscriptionErrorState {
  if (error instanceof SubscriptionHttpError) {
    return { kind: error.kind, message: `${ERROR_LABELS[error.kind]}: ${error.message}` };
  }
  return { kind: "internal", message: error instanceof Error ? error.message : "Unexpected error" };
}

/**
 * Write orchestration extracted so the suspend/resume-around-write contract is
 * directly testable without React DOM. The component uses this exact function.
 */
export function createCommitHandler(deps: {
  replace: typeof replaceSubscriptions;
  getPoller: () => Pick<SubscriptionPoller, "suspend" | "resume"> | null;
  applyView: (view: SubscriptionStateView) => void;
  setError: (error: SubscriptionErrorState | null) => void;
  setBusy: (busy: boolean) => void;
}) {
  return async (next: SubscriptionSelection[]): Promise<void> => {
    deps.setBusy(true);
    deps.setError(null);
    // Suspend before the PUT so no poll can start or apply while the write is
    // in flight. The PUT-returned view stays authoritative.
    deps.getPoller()?.suspend();
    try {
      const result = await deps.replace(next);
      if (result.view) deps.applyView(result.view);
      if (result.runtimeError) {
        deps.setError({ kind: "runtime", message: `${ERROR_LABELS.runtime}: ${result.runtimeError}` });
      }
    } catch (cause) {
      deps.setError(errorState(cause));
    } finally {
      // Always resume, including on failure, so the panel never gets stuck.
      deps.getPoller()?.resume();
      deps.setBusy(false);
    }
  };
}

/**
 * Merge catalogue instruments into the desired streaming selections (Stage 5
 * bulk/individual selection). Pure and deduping: existing selections keep
 * their order and enabled flag; new instruments are appended enabled in the
 * order given. This is user selection only — it says nothing about provider
 * subscription capability, which the runtime view reports separately. The
 * result is persisted through the existing replaceSubscriptions path
 * (SQLite `streaming_subscriptions` via SubscriptionRepository); no competing
 * configuration system is introduced.
 */
export function mergeSelectionsWithInstruments(
  existing: readonly SubscriptionSelection[],
  instruments: readonly Pick<CanonicalInstrument, "canonicalId">[]
): SubscriptionSelection[] {
  const seen = new Set(existing.map((s) => s.canonicalId));
  const merged: SubscriptionSelection[] = [...existing];
  for (const instrument of instruments) {
    const canonicalId = instrument.canonicalId.trim();
    if (!canonicalId || seen.has(canonicalId)) continue;
    seen.add(canonicalId);
    merged.push({ canonicalId, enabled: true });
  }
  return merged;
}

/** Distinct from post-commit write/runtime errors: the last good view is kept. */
export function RefreshErrorNotice({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="mt-3 rounded-lg border border-sky-800/60 bg-sky-950/20 p-3 text-xs text-sky-100" role="status" data-testid="refresh-error">
      <span>Refresh unavailable — showing last known state</span>
      <span className="ml-2 text-sky-200/80">{message}</span>
      <button
        type="button"
        className="ml-3 rounded-md border border-sky-700 bg-sky-900/40 px-2 py-1 font-medium hover:bg-sky-900/70"
        onClick={onRetry}
      >
        Retry
      </button>
    </div>
  );
}

export function SubscriptionPanel() {
  const view = useLiveStore((s) => s.subscriptions);
  const setSubscriptions = useLiveStore((s) => s.setSubscriptions);
  const error = useLiveStore((s) => s.subscriptionError);
  const setError = useLiveStore((s) => s.setSubscriptionError);
  const [draftId, setDraftId] = useState("");
  const [busy, setBusy] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const pollerRef = useRef<SubscriptionPoller | null>(null);
  // Catalogue browsing (Stage 5): availability only, distinct from the
  // desired selections below and from per-provider runtime capability.
  const [browseFamily, setBrowseFamily] = useState<string>("");
  const [browseText, setBrowseText] = useState("");
  const [browseResults, setBrowseResults] = useState<CanonicalInstrument[]>([]);
  const [browseCursor, setBrowseCursor] = useState<string | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [browseSearched, setBrowseSearched] = useState(false);
  const browseAbortRef = useRef<AbortController | null>(null);
  const browseGenerationRef = useRef(0);

  // First load only. The bounded refresh below is a separate concern and
  // reports into `refreshError`, never into the write/runtime `subscriptionError`.
  useEffect(() => {
    let active = true;
    // Guard the first load with the same write-generation invariant the poller
    // uses: a GET started before a newer write must never overwrite that
    // write's authoritative view, even if it resolves after the PUT.
    const writeGenBefore = getWriteGeneration();
    const stillCurrent = () => active &&
      writeGenBefore === getWriteGeneration() && !isWritePending();
    void fetchSubscriptions()
      .then((loaded) => { if (stillCurrent()) setSubscriptions(loaded); })
      .catch((cause) => { if (stillCurrent()) setError(errorState(cause)); });
    return () => { active = false; };
  }, [setSubscriptions, setError]);

  useEffect(() => {
    const poller = createSubscriptionPoller({
      fetchView: fetchSubscriptions,
      getWriteGeneration,
      isWritePending,
      applyView: setSubscriptions,
      onRefreshError: setRefreshError,
      sleep: createRetrySleep()
    });
    pollerRef.current = poller;
    poller.start();
    return () => {
      poller.dispose();
      if (pollerRef.current === poller) pollerRef.current = null;
    };
  }, [setSubscriptions]);

  const selections: SubscriptionSelection[] = view?.selections ?? [];

  // Prefer the per-provider runtime map when it is populated. The legacy
  // `runtime` field is the coordinator's first runtime, so rendering it in
  // addition to a populated `runtimes` map would duplicate that entry.
  const runtimeEntries = view?.runtimes && Object.keys(view.runtimes).length > 0
    ? Object.entries(view.runtimes)
    : null;

  const commit = createCommitHandler({
    replace: replaceSubscriptions,
    getPoller: () => pollerRef.current,
    applyView: setSubscriptions,
    setError,
    setBusy
  });

  const add = () => {
    const canonicalId = draftId.trim();
    if (!canonicalId || selections.some((s) => s.canonicalId === canonicalId)) return;
    setDraftId("");
    void commit([...selections, { canonicalId, enabled: true }]);
  };

  const toggle = (canonicalId: string) => {
    void commit(selections.map((s) => s.canonicalId === canonicalId ? { ...s, enabled: !s.enabled } : s));
  };

  const remove = (canonicalId: string) => {
    void commit(selections.filter((s) => s.canonicalId !== canonicalId));
  };

  const runBrowse = (overrides: { family?: string; text?: string; cursor?: string | null; append?: boolean } = {}) => {
    const family = overrides.family ?? browseFamily;
    const text = overrides.text ?? browseText;
    const append = overrides.append ?? false;
    const indexFamily = family ? (family as IndexFamily) : undefined;
    const query = {
      text,
      ...(indexFamily ? { indexFamily } : {}),
      limit: 25,
      ...(append && overrides.cursor ? { cursor: overrides.cursor } : {})
    };
    if (!hasCatalogSearchGate(query)) {
      browseGenerationRef.current++;
      browseAbortRef.current?.abort();
      setBrowseResults([]);
      setBrowseCursor(null);
      setBrowseSearched(false);
      setBrowseError(null);
      return;
    }
    const generation = ++browseGenerationRef.current;
    browseAbortRef.current?.abort();
    const controller = new AbortController();
    browseAbortRef.current = controller;
    setBrowseLoading(true);
    setBrowseError(null);
    setBrowseSearched(true);
    void searchCatalogInstruments({ ...query, signal: controller.signal })
      .then((page) => {
        if (generation !== browseGenerationRef.current) return;
        setBrowseResults((prev) => {
          if (!append) return page.instruments;
          const seen = new Set(prev.map((i) => i.canonicalId));
          return [...prev, ...page.instruments.filter((i) => !seen.has(i.canonicalId))];
        });
        setBrowseCursor(page.nextCursor);
      })
      .catch((cause) => {
        if (generation !== browseGenerationRef.current) return;
        if (cause instanceof Error && cause.name === "AbortError") return;
        setBrowseError(cause instanceof Error ? cause.message : "Catalogue browse failed");
        if (!append) { setBrowseResults([]); setBrowseCursor(null); }
      })
      .finally(() => {
        if (generation === browseGenerationRef.current) setBrowseLoading(false);
      });
  };

  const onBrowseFamilyChange = (family: string) => {
    setBrowseFamily(family);
    runBrowse({ family, cursor: null, append: false });
  };

  const addFromBrowse = (instruments: readonly Pick<CanonicalInstrument, "canonicalId">[]) => {
    const next = mergeSelectionsWithInstruments(selections, instruments);
    if (next.length === selections.length) return;
    void commit(next);
  };

  const input = "w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100";
  const button = "rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50";

  return (
    <section className="mt-6 rounded-xl border border-slate-800 bg-slate-900/60 p-5">
      <h3 className="text-base font-semibold">Streaming selections</h3>
      <p className="mt-1 text-xs text-slate-400">
        Search the canonical catalog to add an instrument to your streaming selections.
      </p>

      <div className="mt-3 flex items-end gap-2">
        <div className="flex-1">
          <InstrumentPicker
            value={draftId}
            onChange={setDraftId}
            label="Instrument"
            placeholder="Search by symbol or name…"
            disabled={busy}
          />
        </div>
        <button type="button" disabled={busy || draftId.trim().length === 0} className={button} onClick={add}>Add</button>
      </div>

      <div className="mt-4 rounded-lg border border-slate-800 bg-slate-950/40 p-3" data-testid="catalogue-browse">
        <h4 className="text-sm font-semibold text-slate-200">Browse catalogue by index family</h4>
        <p className="mt-1 text-xs text-slate-400">
          Catalogue availability (what the local catalogue contains) is distinct from your
          user selections (desired state, saved in SQLite) and from provider subscription
          capability (reported per selection under Runtime). Selecting here only changes
          your desired selections; it does not guarantee a provider can stream the instrument.
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-xs text-slate-300">
            Index family
            <select
              aria-label="Index family"
              data-testid="browse-family-select"
              className={input}
              value={browseFamily}
              disabled={busy || browseLoading}
              onChange={(e) => onBrowseFamilyChange(e.target.value)}
            >
              <option value="">All families</option>
              {INDEX_FAMILY_OPTIONS.map((family) => (
                <option key={family} value={family}>{family}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-1 flex-col gap-1 text-xs text-slate-300">
            Filter text (optional)
            <input
              aria-label="Browse filter text"
              data-testid="browse-text-input"
              className={input}
              value={browseText}
              disabled={busy || browseLoading}
              placeholder="Filter by symbol or name…"
              onChange={(e) => setBrowseText(e.target.value)}
            />
          </label>
          <button
            type="button"
            className={button}
            disabled={busy || browseLoading || !hasCatalogSearchGate({ text: browseText, ...(browseFamily ? { indexFamily: browseFamily as IndexFamily } : {}) })}
            onClick={() => runBrowse({ cursor: null, append: false })}
          >
            Browse
          </button>
          <button
            type="button"
            className={button}
            data-testid="browse-add-all"
            disabled={busy || browseResults.length === 0 || browseResults.every((i) => selections.some((s) => s.canonicalId === i.canonicalId))}
            onClick={() => addFromBrowse(browseResults)}
          >
            Add all loaded
          </button>
        </div>
        {browseLoading && <p className="mt-2 text-xs text-slate-400" role="status">Browsing catalogue…</p>}
        {browseError && (
          <div className="mt-2 flex items-center gap-2" role="alert">
            <span className="text-xs text-amber-300">{browseError}</span>
            <button type="button" className={button} disabled={busy || browseLoading} onClick={() => runBrowse({ cursor: null, append: false })}>Retry</button>
          </div>
        )}
        {browseSearched && !browseLoading && !browseError && browseResults.length === 0 && (
          <p className="mt-2 text-xs text-slate-400" role="status">No matching instruments in the catalogue.</p>
        )}
        {browseResults.length > 0 && (
          <ul className="mt-2 space-y-2" data-testid="browse-results">
            {browseResults.map((instrument) => {
              const alreadySelected = selections.some((s) => s.canonicalId === instrument.canonicalId);
              return (
                <li key={instrument.canonicalId} className="flex items-center justify-between gap-2 rounded-md border border-slate-800 bg-slate-900/60 px-2 py-1.5">
                  <span className="text-xs text-slate-200">
                    {formatInstrumentLabel(instrument)}
                    {instrument.indexFamily && <span className="ml-2 text-slate-400" data-testid="browse-family-label">{instrument.indexFamily}</span>}
                  </span>
                  <button
                    type="button"
                    className={button}
                    disabled={busy || alreadySelected}
                    onClick={() => addFromBrowse([instrument])}
                  >
                    {alreadySelected ? "Selected" : "Add"}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {browseCursor && !browseLoading && (
          <button type="button" className={`${button} mt-2`} disabled={busy} onClick={() => runBrowse({ cursor: browseCursor, append: true })}>
            Load more
          </button>
        )}
      </div>

      {error && (
        <p className="mt-3 rounded-lg border border-amber-800/50 bg-amber-950/20 p-3 text-xs text-amber-100" role="alert">
          {error.message}
        </p>
      )}

      {refreshError && (
        <RefreshErrorNotice message={refreshError} onRetry={() => pollerRef.current?.refreshNow()} />
      )}

      {view && (
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <div>
            <h4 className="mb-2 text-sm font-semibold text-slate-200">Desired state</h4>
            <p className="mb-2 text-xs text-slate-400">Generation {view.generation} · Applied {view.runtime.generation}</p>
            <ul className="space-y-2">
              {selections.length === 0 && <li className="text-xs text-slate-400">No selections.</li>}
              {selections.map((selection) => {
                const resolution = view.runtime.resolutions.find((r) => r.canonicalId === selection.canonicalId);
                return (
                  <li key={selection.canonicalId} className="rounded-lg border border-slate-800 bg-slate-950/40 p-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-slate-200 break-all">{selection.canonicalId}</span>
                      <StatusBadge label={selection.enabled ? "Enabled" : "Disabled"} tone={selection.enabled ? "ok" : "neutral"} />
                    </div>
                    <p className="mt-1 text-xs text-slate-400">
                      {resolution?.available ? "Mapping available" : (resolution?.reason ?? "No resolution")}
                    </p>
                    <div className="mt-2 flex gap-2">
                      <button type="button" disabled={busy} className={button} onClick={() => toggle(selection.canonicalId)}>
                        {selection.enabled ? "Disable" : "Enable"}
                      </button>
                      <button type="button" disabled={busy} className={button} onClick={() => remove(selection.canonicalId)}>Remove</button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
          <div>
            <h4 className="mb-2 text-sm font-semibold text-slate-200">Runtime</h4>
            {runtimeEntries ? (
              <div className="space-y-3">
                {runtimeEntries.map(([providerKey, runtime]) => (
                  <SubscriptionRuntimeView key={providerKey} runtime={runtime} providerKey={providerKey} />
                ))}
              </div>
            ) : (
              <SubscriptionRuntimeView runtime={view.runtime} />
            )}
          </div>
        </div>
      )}
    </section>
  );
}
