/**
 * Futures Screener data: the live broker snapshot when Upstox is the active broker (one batched
 * quote call covers every NSE future, refreshed every 15 s in session), otherwise the NSE F&O
 * bhavcopy overview for the liquid futures the Futures page tracks (end of day, then saved copies,
 * then labelled sample data).
 */
import { useQuery } from "@tanstack/react-query";
import { activeOtherBroker, proxyGet } from "@/lib/api/proxyClient";
import { INDEX_FUTURES, STOCK_FUTURES, loadOverview } from "@/lib/futures/api";
import { isLiveSession } from "@/lib/marketData/policy";
import { rowsFromLive, rowsFromOverview, type FuturesScreenerRow, type LiveSnapshotDTO } from "./model";

export type FuturesScreenerMode = "live" | "eod" | "cache" | "sample";

export interface FuturesScreenerData {
  rows: FuturesScreenerRow[];
  mode: FuturesScreenerMode;
  /** "upstox" for the live snapshot, "nse" for the bhavcopy, "cache" / "sample" otherwise. */
  source: string;
  asOf: number;
  /** Why the live snapshot was not used, or why the EOD data is a saved copy. */
  reason?: string;
}

export const LIVE_REFRESH_MS = 15_000;

/** True when the active broker can serve the live snapshot. */
export function hasLiveFuturesBroker(): boolean {
  return activeOtherBroker()?.brokerId === "upstox";
}

async function loadFuturesScreener(signal?: AbortSignal): Promise<FuturesScreenerData> {
  let reason: string | undefined;
  if (hasLiveFuturesBroker()) {
    const env = await proxyGet<LiveSnapshotDTO>("/api/x/futures-screener", undefined, { timeoutMs: 30_000, signal });
    const rows = rowsFromLive(env.data);
    if (rows.length > 0) {
      return {
        rows,
        mode: env.meta.stale ? "cache" : "live",
        source: env.meta.stale ? "cache" : "upstox",
        asOf: env.data?.asOf ?? env.meta.asOf,
        reason: env.meta.stale ? env.meta.reason : undefined,
      };
    }
    reason = `Upstox snapshot unavailable${env.meta.reason ? ` (${env.meta.reason})` : ""}: showing end-of-day futures.`;
  } else {
    reason = "Connect Upstox in Broker Settings for live futures across every F&O stock.";
  }
  const overview = await loadOverview([...INDEX_FUTURES, ...STOCK_FUTURES], { signal });
  const asOf = overview.asOfDate ? Date.parse(`${overview.asOfDate}T15:30:00+05:30`) : Date.now();
  if (overview.mode === "sample") return { rows: rowsFromOverview(overview), mode: "sample", source: "sample", asOf, reason: overview.reason ?? reason };
  return {
    rows: rowsFromOverview(overview),
    mode: overview.mode === "live" ? "eod" : "cache",
    source: overview.mode === "live" ? "nse" : "cache",
    asOf,
    reason: overview.reason ?? reason,
  };
}

export function useFuturesScreener() {
  const live = hasLiveFuturesBroker();
  return useQuery({
    queryKey: ["futures-screener", live ? "live" : "eod"],
    queryFn: ({ signal }) => loadFuturesScreener(signal),
    refetchInterval: (q) => (q.state.data?.mode === "live" && isLiveSession() ? LIVE_REFRESH_MS : false),
    staleTime: live ? LIVE_REFRESH_MS : 30 * 60_000,
    refetchOnWindowFocus: false,
    retry: 0,
  });
}
