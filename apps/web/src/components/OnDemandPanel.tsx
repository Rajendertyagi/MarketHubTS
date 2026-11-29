import { useState } from "react";
import { providerIdSchema, type ProviderId } from "@markethub/contracts";
import { fetchOnDemandQuotes, OnDemandHttpError, type OnDemandQuoteResult } from "../lib/on-demand";
import { selectedProviderOrError } from "../lib/snapshot-form";
import { InstrumentPicker } from "./InstrumentPicker";
import { StatusBadge } from "./StatusBadge";

export function toError(error: unknown): string {
  if (error instanceof OnDemandHttpError) {
    const prefix = error.kind === "forbidden" ? "Local-owner only"
      : error.kind === "validation" ? "Validation error"
      : error.kind === "unavailable" ? "Unavailable (locked or no provider wired)"
      : error.kind === "provider" ? "Provider error"
      : "Error";
    return `${prefix}: ${error.message}`;
  }
  return error instanceof Error ? error.message : "Unexpected error";
}

function formatValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "—";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  try { return JSON.stringify(value); } catch { return String(value); }
}

const input = "w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100";
const button = "rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50";

export function OnDemandPanel() {
  const [canonicalId, setCanonicalId] = useState("");
  const [nativeIdentifier, setNativeIdentifier] = useState("");
  const [provider, setProvider] = useState<ProviderId | "">("");
  const [component, setComponent] = useState<"quote" | "depth">("quote");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<OnDemandQuoteResult | null>(null);

  const requestQuote = async () => {
    const selectedProvider = selectedProviderOrError(provider);
    if (selectedProvider === null) { setError("Choose a provider before requesting."); return; }
    const canonical = canonicalId.trim();
    const native = nativeIdentifier.trim();
    if (!canonical || !native) { setError("Enter a canonical instrument and a provider-native identifier."); return; }
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const response = await fetchOnDemandQuotes({
        provider: selectedProvider,
        component,
        instruments: [{ canonicalId: canonical, nativeIdentifier: native }]
      });
      setResult(response);
    } catch (cause) {
      setError(toError(cause));
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="mt-6 rounded-xl border border-slate-800 bg-slate-900/60 p-5">
      <h3 className="text-base font-semibold">On-demand quote / depth</h3>
      <p className="mt-1 text-xs text-slate-400">
        One-time REST read through the dedicated non-live path. Results carry <span className="font-medium text-amber-300">provider-rest</span> provenance and are <span className="font-medium text-amber-300">not live ticks</span>. No live selection, SSE event, or persistent tick storage is created.
      </p>

      <div className="mt-3 grid gap-2 sm:grid-cols-4">
        <InstrumentPicker
          value={canonicalId}
          onChange={setCanonicalId}
          label="Instrument"
          placeholder="Search by symbol or name…"
          disabled={loading}
        />
        <label className="text-xs text-slate-300">
          Native identifier
          <input
            aria-label="Native identifier"
            className={`${input} mt-1`}
            placeholder="e.g. NSE_EQ|INE002A01018 or NSE:SBIN-EQ"
            value={nativeIdentifier}
            disabled={loading}
            onChange={(e) => setNativeIdentifier(e.target.value)}
          />
        </label>
        <label className="text-xs text-slate-300">
          Provider
          <select aria-label="Provider" className={`${input} mt-1`} value={provider} disabled={loading} onChange={(e) => setProvider(e.target.value as ProviderId | "")}>
            <option value="">Choose provider</option>
            {providerIdSchema.options.map((id) => <option key={id} value={id}>{id}</option>)}
          </select>
        </label>
        <label className="text-xs text-slate-300">
          Component
          <select aria-label="Component" className={`${input} mt-1`} value={component} disabled={loading} onChange={(e) => setComponent(e.target.value as "quote" | "depth")}>
            <option value="quote">quote</option>
            <option value="depth">depth</option>
          </select>
        </label>
      </div>

      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" disabled={loading || !provider} className={button} onClick={() => void requestQuote()}>Request snapshot</button>
      </div>

      <p className="mt-2 text-xs text-slate-400">
        Provider selection is explicit. Only the provider you choose is attempted; there is no fallback and no Automatic option. In locked production composition this read reports unavailable honestly.
      </p>

      {error && <p className="mt-3 rounded-lg border border-amber-800/50 bg-amber-950/20 p-3 text-xs text-amber-100" role="alert">{error}</p>}
      {loading && <p className="mt-3 text-xs text-slate-400" role="status">Requesting provider-rest snapshot...</p>}

      {result && (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge label="provider-rest" tone="warn" />
            <span className="text-xs text-amber-300">Not a live tick. Not a streaming observation.</span>
          </div>

          {result.snapshots.length === 0 && result.failures.length === 0 && (
            <p className="text-xs text-slate-400">No snapshots or failures returned.</p>
          )}

          {result.snapshots.map((snapshot, index) => (
            <div key={`${snapshot.update.canonicalId}-${index}`} className="rounded-lg border border-slate-800 bg-slate-950/40 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-slate-200 break-all">{snapshot.update.canonicalId}</span>
                <StatusBadge label={snapshot.update.component} tone="neutral" />
                <StatusBadge label={snapshot.update.availability ?? "UNKNOWN"} tone={snapshot.update.availability === "AVAILABLE" ? "ok" : "warn"} />
                <StatusBadge label={snapshot.update.provenance.source} tone="warn" />
              </div>
              <dl className="mt-2 grid gap-1 text-xs">
                <div className="flex gap-2"><dt className="text-slate-400">Provider</dt><dd className="text-slate-200">{snapshot.update.provider}</dd></div>
                <div className="flex gap-2"><dt className="text-slate-400">Received</dt><dd className="text-slate-200 break-all">{snapshot.update.provenance.receivedAt ?? "—"}</dd></div>
                <div className="flex gap-2"><dt className="text-slate-400">Provenance note</dt><dd className="text-amber-300 break-all">{snapshot.update.provenance.notes ?? "—"}</dd></div>
              </dl>
              <div className="mt-2">
                <h4 className="text-xs font-semibold text-slate-300">Fields</h4>
                <div className="oc-table mt-1 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="text-slate-400"><tr><th className="py-1 pr-3">Field</th><th>Value</th></tr></thead>
                    <tbody>
                      {Object.entries(snapshot.update.set).map(([key, field]) => (
                        <tr key={key} className="border-t border-slate-800/80 text-slate-200">
                          <td className="py-1 pr-3 align-top text-slate-400">{key}</td>
                          <td className="py-1 break-all">{formatValue((field as { value?: unknown }).value)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              {Object.keys(snapshot.providerExtensions).length > 0 && (
                <div className="mt-2">
                  <h4 className="text-xs font-semibold text-slate-300">Provider extensions (attributed, not canonical)</h4>
                  <pre className="mt-1 overflow-x-auto rounded bg-slate-950 p-2 text-xs text-slate-300">{JSON.stringify(snapshot.providerExtensions, null, 2)}</pre>
                </div>
              )}
            </div>
          ))}

          {result.failures.length > 0 && (
            <div className="rounded-lg border border-amber-800/50 bg-amber-950/20 p-3">
              <h4 className="text-xs font-semibold text-amber-200">Failures ({result.failures.length})</h4>
              <ul className="mt-1 space-y-1">
                {result.failures.map((failure, index) => (
                  <li key={`${failure.canonicalId}-${failure.nativeIdentifier}-${index}`} className="text-xs text-amber-100 break-all">
                    {failure.canonicalId} / {failure.nativeIdentifier} — {failure.reason}{failure.status ? ` (${failure.status})` : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
