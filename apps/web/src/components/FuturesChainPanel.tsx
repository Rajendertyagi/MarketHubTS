import { useState } from "react";
import { providerIdSchema, type ProviderId } from "@markethub/contracts";
import { fetchFuturesChain, FuturesChainHttpError, type FuturesChainResult } from "../lib/futures-chain";
import { selectedProviderOrError } from "../lib/snapshot-form";
import { InstrumentPicker } from "./InstrumentPicker";
import { StatusBadge } from "./StatusBadge";

export function toError(error: unknown): string {
  if (error instanceof FuturesChainHttpError) {
    const prefix = error.kind === "forbidden" ? "Local-owner only"
      : error.kind === "validation" ? "Validation error"
      : error.kind === "unavailable" ? "Unavailable (locked or no provider wired)"
      : error.kind === "provider" ? "Provider error"
      : "Error";
    return `${prefix}: ${error.message}`;
  }
  return error instanceof Error ? error.message : "Unexpected error";
}

function fmt(value: number | string | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return String(value);
}

const input = "w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100";
const button = "rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50";

export function FuturesChainPanel() {
  const [underlying, setUnderlying] = useState("");
  const [provider, setProvider] = useState<ProviderId | "">("");
  const [expiryDate, setExpiryDate] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<FuturesChainResult | null>(null);

  const load = async () => {
    const selectedProvider = selectedProviderOrError(provider);
    if (selectedProvider === null) { setError("Choose a provider before requesting."); return; }
    const id = underlying.trim();
    if (!id) { setError("Select an underlying instrument first."); return; }
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const response = await fetchFuturesChain({
        provider: selectedProvider,
        underlying: id,
        underlyingIsCanonicalId: true,
        ...(expiryDate.trim() ? { expiryDate: expiryDate.trim() } : {})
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
      <h3 className="text-base font-semibold">Futures chain</h3>
      <p className="mt-1 text-xs text-slate-400">
        Read-only futures chain through the shared service. Derivation is attributed honestly: FYERS uses a native endpoint; Upstox is derived from catalogue rows plus quotes. No OI, Greeks, or IV are fabricated.
      </p>

      <div className="mt-3 grid gap-2 sm:grid-cols-4">
        <InstrumentPicker
          value={underlying}
          onChange={setUnderlying}
          label="Underlying"
          placeholder="Search by symbol or name…"
          disabled={loading}
        />
        <label className="text-xs text-slate-300">
          Provider
          <select aria-label="Provider" className={`${input} mt-1`} value={provider} disabled={loading} onChange={(e) => setProvider(e.target.value as ProviderId | "")}>
            <option value="">Choose provider</option>
            {providerIdSchema.options.map((id) => <option key={id} value={id}>{id}</option>)}
          </select>
        </label>
        <label className="text-xs text-slate-300">
          Expiry filter (optional)
          <input
            aria-label="Expiry filter"
            type="date"
            className={`${input} mt-1`}
            value={expiryDate}
            disabled={loading}
            onChange={(e) => setExpiryDate(e.target.value)}
          />
        </label>
        <div className="flex items-end">
          <button type="button" disabled={loading || !provider} className={button} onClick={() => void load()}>Load futures chain</button>
        </div>
      </div>

      <p className="mt-2 text-xs text-slate-400">
        Provider selection is explicit. Only the provider you choose is attempted; there is no fallback and no Automatic option. In locked production composition this read reports unavailable honestly.
      </p>

      {error && <p className="mt-3 rounded-lg border border-amber-800/50 bg-amber-950/20 p-3 text-xs text-amber-100" role="alert">{error}</p>}
      {loading && <p className="mt-3 text-xs text-slate-400" role="status">Loading futures chain...</p>}

      {result && (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge label={result.provider} tone="neutral" />
            <StatusBadge label={result.derivation} tone={result.derivation === "NATIVE_ENDPOINT" ? "ok" : "warn"} />
            <span className="text-xs text-slate-400">Received {new Date(result.receivedAtMs).toISOString()}</span>
          </div>
          <p className="text-xs text-slate-300 break-all"><span className="text-slate-400">Attribution:</span> {result.notes}</p>

          {result.underlying && (
            <div className="rounded-lg border border-slate-800 bg-slate-950/40 p-3">
              <h4 className="text-xs font-semibold text-slate-200">Underlying</h4>
              <p className="mt-1 text-xs text-slate-300 break-all">{result.underlying.nativeIdentifier} — LTP {fmt(result.underlying.ltp)} — Change {fmt(result.underlying.change)} ({fmt(result.underlying.changePercent)}%) — Vol {fmt(result.underlying.volume)}</p>
            </div>
          )}

          <div>
            <h4 className="text-sm font-semibold text-slate-200">Contracts ({result.contracts.length})</h4>
            {result.contracts.length === 0 && <p className="mt-1 text-xs text-slate-400">No current contracts returned.</p>}
            {result.contracts.length > 0 && (
              <div className="oc-table mt-2 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="text-slate-400">
                    <tr>
                      <th className="py-1 pr-2">Expiry</th>
                      <th className="pr-2">Native identifier</th>
                      <th className="pr-2">LTP</th>
                      <th className="pr-2">Change</th>
                      <th className="pr-2">Chg%</th>
                      <th className="pr-2">Volume</th>
                      <th className="pr-2">Derivation</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.contracts.map((contract, index) => (
                      <tr key={`${contract.nativeIdentifier}-${contract.expiryDate ?? index}`} className="border-t border-slate-800/80 text-slate-200">
                        <td className="py-1 pr-2">{fmt(contract.expiryDate)}</td>
                        <td className="pr-2 break-all">{contract.nativeIdentifier}</td>
                        <td className="pr-2">{fmt(contract.ltp)}</td>
                        <td className="pr-2">{fmt(contract.change)}</td>
                        <td className="pr-2">{fmt(contract.changePercent)}</td>
                        <td className="pr-2">{fmt(contract.volume)}</td>
                        <td className="pr-2">{contract.derivation}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {result.expired.length > 0 && (
            <div className="rounded-lg border border-amber-800/50 bg-amber-950/20 p-3">
              <h4 className="text-xs font-semibold text-amber-200">Expired / routed to expiry-date flow ({result.expired.length})</h4>
              <ul className="mt-1 space-y-1">
                {result.expired.map((notice, index) => (
                  <li key={`${notice.nativeIdentifier}-${index}`} className="text-xs text-amber-100 break-all">
                    {notice.nativeIdentifier} — {fmt(notice.expiryDate)} — {notice.reason}. {notice.note}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {result.unmapped.length > 0 && (
            <div className="rounded-lg border border-amber-800/50 bg-amber-950/20 p-3">
              <h4 className="text-xs font-semibold text-amber-200">Unmapped imported futures ({result.unmapped.length})</h4>
              <ul className="mt-1 space-y-1">
                {result.unmapped.map((notice, index) => (
                  <li key={`${notice.canonicalId}-${index}`} className="text-xs text-amber-100 break-all">
                    {notice.canonicalId} — {fmt(notice.expiryDate)} — {notice.reason}. {notice.note}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {result.invalid.length > 0 && (
            <div className="rounded-lg border border-amber-800/50 bg-amber-950/20 p-3">
              <h4 className="text-xs font-semibold text-amber-200">Invalid expiry notices ({result.invalid.length})</h4>
              <ul className="mt-1 space-y-1">
                {result.invalid.map((notice, index) => (
                  <li key={`${notice.nativeIdentifier}-${index}`} className="text-xs text-amber-100 break-all">
                    {notice.nativeIdentifier} — raw expiry {formatRaw(notice.rawExpiry)} — {notice.reason}. {notice.note}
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

function formatRaw(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  try { return JSON.stringify(value); } catch { return String(value); }
}
