import {
  istDayStartMs,
  istMonthStartMs,
  istWeekStartMs,
  type CandleInterval
} from "@markethub/contracts";

/**
 * Canonical exchange-local candle start (IST) for period-class intervals.
 *
 * Providers disagree on the timestamp convention for daily/weekly/monthly
 * candles for the same IST trading date: FYERS stamps UTC midnight of the
 * date while Upstox stamps IST midnight (18:30Z the previous day). Storing
 * both as-is produces two rows for one trading date that first-write-wins can
 * never detect as duplicates, and coverage counts one date twice.
 *
 * Canonical convention: the start of the exchange-local (Asia/Kolkata)
 * period containing the timestamp — IST day start for `1D`, IST Monday
 * 00:00 for `1W`, IST 1st-of-month 00:00 for `1M`. This is idempotent and
 * maps both provider conventions to the same value. Intraday intervals are
 * untouched: their timestamps are already absolute candle starts.
 */
export function normalizeCandleStartMs(tsMs: number, interval: CandleInterval): number {
  if (!Number.isFinite(tsMs)) return tsMs;
  if (interval === "1D") return istDayStartMs(tsMs);
  if (interval === "1W") return istWeekStartMs(tsMs);
  if (interval === "1M") return istMonthStartMs(tsMs);
  return tsMs;
}
