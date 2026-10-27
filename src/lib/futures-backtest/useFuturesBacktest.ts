/**
 * Futures backtest data + run. Candles are fetched once per (symbol, interval, period) and cached;
 * parameter changes re-run the pure engine on the same candles instantly.
 */
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { proxyGet } from "@/lib/api/proxyClient";
import { istDateString } from "@/lib/options";
import { hasLiveFuturesBroker } from "@/lib/futures-screener/useFuturesScreener";
import { BAR_INTERVALS, buildSeries, isIntraday, runFuturesBacktest, type BacktestDataDTO, type BarInterval, type FuturesBacktestConfig } from "./engine";

export const PERIODS = [
  { id: "1M", label: "1M", days: 31 },
  { id: "3M", label: "3M", days: 92 },
  { id: "6M", label: "6M", days: 183 },
  { id: "1Y", label: "1Y", days: 365 },
  { id: "2Y", label: "2Y", days: 730, dailyOnly: true },
  { id: "5Y", label: "5Y", days: 1826, dailyOnly: true },
] as const;
export type PeriodId = (typeof PERIODS)[number]["id"];

export interface BacktestRequest {
  symbol: string;
  interval: BarInterval;
  from: string;
  to: string;
}

export function requestFor(
  symbol: string,
  strategy: FuturesBacktestConfig["strategy"],
  period: PeriodId,
  barSize: Exclude<BarInterval, "1d"> = "15m",
  now: Date = new Date(),
): BacktestRequest {
  const p = PERIODS.find((x) => x.id === period) ?? PERIODS[2];
  const intraday = isIntraday(strategy);
  const interval: BarInterval = intraday ? barSize : "1d";
  const maxDays = BAR_INTERVALS.find((x) => x.id === interval)?.maxDays ?? 365;
  const days = Math.min(p.days, maxDays - 1);
  const to = istDateString(now);
  const from = istDateString(new Date(now.getTime() - days * 86_400_000));
  return { symbol: symbol.toUpperCase(), interval, from, to };
}

/** `request` is null until the user presses Run; `runId` changes on every press so Run always refetches. */
export function useFuturesBacktest(request: BacktestRequest | null, cfg: FuturesBacktestConfig, runId = 0) {
  const available = hasLiveFuturesBroker();
  const q = useQuery({
    queryKey: ["futures-backtest-data", request, runId],
    enabled: available && request !== null,
    queryFn: ({ signal }) =>
      proxyGet<BacktestDataDTO>("/api/x/futures-backtest-data", request ? { ...request } : undefined, { timeoutMs: 180_000, signal }),
    staleTime: 10 * 60_000,
    gcTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    retry: 0,
  });
  const series = useMemo(() => buildSeries(q.data?.data), [q.data]);
  const result = useMemo(() => (series ? runFuturesBacktest(series, cfg) : null), [series, cfg]);
  return {
    available,
    isLoading: q.isFetching,
    error: q.data && !q.data.data ? q.data.meta.reason ?? "No candles returned" : null,
    source: series?.source ?? null,
    reason: q.data?.data?.reason,
    series,
    result,
  };
}
