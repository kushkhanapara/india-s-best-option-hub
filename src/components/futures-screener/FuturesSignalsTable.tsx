import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollRegion } from "@/components/ScrollRegion";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { EmptyState, Signed } from "@/components/screener/ScreenerUi";
import { formatNumberIN } from "@/lib/options";
import {
  RSI_OVERBOUGHT,
  RSI_OVERSOLD,
  type LevelState,
  type OrState,
  type SignalRow,
  type SignalSortKey,
} from "@/lib/futures-screener/signals";
import { cn } from "@/lib/utils";

interface Column {
  key: SignalSortKey | null;
  label: string;
  title: string;
  align?: "left" | "right";
}

const COLUMNS: readonly Column[] = [
  { key: "symbol", label: "Symbol", title: "Underlying (near-month future)", align: "left" },
  { key: "ltp", label: "Fut LTP", title: "Near-month futures price (₹)" },
  { key: "chgPct", label: "Chg %", title: "Change from the previous close" },
  { key: "dtDist", label: "Dual Thrust", title: "Buy / sell triggers from today's open ± k × the recent range. Sorts by distance beyond the nearer trigger", align: "left" },
  { key: "orDist", label: "Opening range", title: "High / low of the first minutes from 09:15. Sorts by distance beyond the range", align: "left" },
  { key: null, label: "SAR", title: "Parabolic SAR trend on daily bars. Flip = reversed today (provisional until the close)", align: "left" },
  { key: null, label: "MACD", title: "MACD 12/26/9 on daily bars: above or below its signal line. Cross = crossed today (provisional)", align: "left" },
  { key: "rsi", label: "RSI", title: `14-day RSI. Below ${RSI_OVERSOLD} oversold, above ${RSI_OVERBOUGHT} overbought` },
  { key: "pctB", label: "%B", title: "Position in the 20-day, 2σ Bollinger Bands: 0 = lower band, 1 = upper band" },
];

const PAGE = 50;
const SKELETON_KEYS = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"];
const HEAD = "whitespace-nowrap px-1 py-0 text-label text-muted-foreground shadow-[inset_0_calc(-1*var(--hairline))_0_hsl(var(--separator-strong))]";
const STICKY_ZEBRA = "[background-image:linear-gradient(hsl(var(--zebra)),hsl(var(--zebra)))]";
const STICKY_HOVER = "group-hover:[background-image:linear-gradient(hsl(var(--control-track)),hsl(var(--control-track)))]";
const dash = <span className="text-muted-foreground">—</span>;
const px = (v: number | null) => (v === null ? "—" : formatNumberIN(v, 2));

function SortIcon({ active, dir }: { active: boolean; dir: "asc" | "desc" }) {
  if (!active) return <ChevronDown className="h-2.5 w-2.5 opacity-0 transition-opacity duration-fast group-hover/sort:opacity-40" aria-hidden="true" />;
  return dir === "asc" ? <ChevronUp className="h-2.5 w-2.5" aria-hidden="true" /> : <ChevronDown className="h-2.5 w-2.5" aria-hidden="true" />;
}

function StateChip({ state }: { state: LevelState | OrState | null }) {
  if (state === null) return null;
  if (state === "forming") return <span className="inline-flex items-center gap-0.5 text-micro text-muted-foreground"><Loader2 className="h-2.5 w-2.5 animate-spin" aria-hidden="true" />forming</span>;
  if (state === "inside") return <span className="text-micro text-muted-foreground">inside</span>;
  const up = state === "above";
  return (
    <span className={cn("inline-flex items-center gap-0.5 rounded-chip px-1 text-micro font-semibold uppercase", up ? "bg-wash-profit text-bullish" : "bg-wash-loss text-bearish")}>
      {up ? <ArrowUp className="h-2.5 w-2.5" aria-hidden="true" /> : <ArrowDown className="h-2.5 w-2.5" aria-hidden="true" />}
      {up ? "Long" : "Short"}
    </span>
  );
}

function Levels({ upper, lower, state }: { upper: number | null; lower: number | null; state: LevelState | OrState | null }) {
  if (upper === null || lower === null) return dash;
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="font-num tabular-nums text-body-sm">
        <span className={cn(state === "above" && "font-semibold text-bullish")}>{px(upper)}</span>
        <span className="text-muted-foreground"> / </span>
        <span className={cn(state === "below" && "font-semibold text-bearish")}>{px(lower)}</span>
      </span>
      <StateChip state={state} />
    </span>
  );
}

function Trend({ dir, event }: { dir: "bull" | "bear" | null; event: string | null }) {
  if (dir === null) return dash;
  const up = dir === "bull";
  return (
    <span className="inline-flex items-center gap-1">
      <span className={cn("inline-flex items-center", up ? "text-bullish" : "text-bearish")} aria-label={up ? "Bullish" : "Bearish"}>
        {up ? <ArrowUp className="h-3 w-3" aria-hidden="true" /> : <ArrowDown className="h-3 w-3" aria-hidden="true" />}
      </span>
      {event ? <span className="rounded-chip bg-wash-info px-1 text-micro font-semibold uppercase text-info">{event}</span> : null}
    </span>
  );
}

export interface FuturesSignalsTableProps {
  rows: SignalRow[];
  sortKey: SignalSortKey;
  sortDir: "asc" | "desc";
  onSort: (key: SignalSortKey) => void;
  isLoading?: boolean;
  onClearFilters?: () => void;
}

export function FuturesSignalsTable({ rows, sortKey, sortDir, onSort, isLoading, onClearFilters }: FuturesSignalsTableProps) {
  const [limit, setLimit] = useState(PAGE);
  useEffect(() => setLimit(PAGE), [sortKey, sortDir, rows.length]);

  if (isLoading) {
    return (
      <div className="space-y-2 p-4" role="status" aria-busy="true" aria-label="Loading futures signals">
        <p className="text-body-sm text-muted-foreground">Loading candles for every future. The first load of the day takes up to a minute.</p>
        {SKELETON_KEYS.map((k) => (
          <div key={k} className="h-6 animate-pulse rounded-sm bg-control-track" />
        ))}
      </div>
    );
  }
  if (rows.length === 0) {
    return (
      <EmptyState
        title="No futures match these signals"
        body="Pick another signal, switch between index and stock futures or clear the search."
        action={
          onClearFilters ? (
            <Button variant="outline" size="sm" onClick={onClearFilters}>
              Clear filters
            </Button>
          ) : undefined
        }
      />
    );
  }

  const shown = rows.slice(0, limit);
  return (
    <div>
      <ScrollRegion label="Futures signals" className="relative">
        <table className="w-full min-w-[1020px] border-collapse text-body-sm">
          <caption className="sr-only">Futures signals, {rows.length} rows. Use the column buttons to sort.</caption>
          <thead>
            <tr className="bg-surface">
              {COLUMNS.map((c, i) => {
                const active = c.key !== null && sortKey === c.key;
                return (
                  <th
                    key={c.label}
                    scope="col"
                    aria-sort={active ? (sortDir === "asc" ? "ascending" : "descending") : c.key ? "none" : undefined}
                    className={cn(HEAD, c.align === "left" ? "text-left" : "text-right", i === 0 && "sticky left-0 z-10 bg-surface pl-2", i === COLUMNS.length - 1 && "pr-4")}
                  >
                    <Tooltip>
                      <TooltipTrigger asChild>
                        {c.key ? (
                          <button
                            type="button"
                            onClick={() => onSort(c.key!)}
                            className={cn(
                              "group/sort inline-flex h-7 items-center gap-1 rounded-chip px-1.5 transition-colors duration-fast hover:bg-control-track hover:text-foreground focus-visible:shadow-focus focus-visible:outline-none",
                              c.align !== "left" && "flex-row-reverse",
                              active && "text-foreground",
                            )}
                          >
                            {c.label}
                            <SortIcon active={active} dir={sortDir} />
                          </button>
                        ) : (
                          <span tabIndex={0} className="inline-flex h-7 items-center rounded-chip px-1.5 focus-visible:shadow-focus focus-visible:outline-none">
                            {c.label}
                          </span>
                        )}
                      </TooltipTrigger>
                      <TooltipContent className="max-w-[260px] text-body-sm normal-case">{c.title}</TooltipContent>
                    </Tooltip>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="zebra-rows">
            {shown.map((r, idx) => (
              <tr key={r.symbol} className="group transition-colors duration-fast hover:bg-control-track [&>td]:py-1">
                <th scope="row" className={cn("sticky left-0 z-10 bg-card py-0.5 pl-2 pr-2 text-left font-normal", idx % 2 === 1 && STICKY_ZEBRA, STICKY_HOVER)}>
                  <div className="flex items-baseline gap-1.5">
                    <Link
                      to={`/futures?symbol=${encodeURIComponent(r.symbol)}`}
                      className="rounded-chip font-semibold text-foreground hover:text-primary-ink focus-visible:shadow-focus focus-visible:outline-none"
                      title={`Open ${r.symbol} in Futures & Rollover`}
                    >
                      {r.symbol}
                    </Link>
                    {r.kind === "INDEX" ? <span className="text-micro text-muted-foreground">Index</span> : null}
                  </div>
                </th>
                <td className="px-2 text-right">{r.ltp === null ? dash : <span className="font-num tabular-nums">{formatNumberIN(r.ltp, 2)}</span>}</td>
                <td className="px-2 text-right">
                  <Signed value={r.chgPct} />
                </td>
                <td className="px-2">
                  <Levels upper={r.dtBuy} lower={r.dtSell} state={r.dtState} />
                </td>
                <td className="px-2">
                  <Levels upper={r.orHigh} lower={r.orLow} state={r.orState} />
                </td>
                <td className="px-2">
                  <Trend dir={r.sarTrend === null ? null : r.sarTrend === "up" ? "bull" : "bear"} event={r.sarFlip ? "flip" : null} />
                </td>
                <td className="px-2">
                  <Trend dir={r.macdState} event={r.macdCross ? "cross" : null} />
                </td>
                <td
                  className={cn(
                    "px-2 text-right",
                    r.rsi !== null && r.rsi < RSI_OVERSOLD && "font-semibold text-bullish",
                    r.rsi !== null && r.rsi > RSI_OVERBOUGHT && "font-semibold text-bearish",
                  )}
                >
                  {r.rsi === null ? dash : <span className="font-num tabular-nums">{r.rsi.toFixed(0)}</span>}
                </td>
                <td className={cn("px-2 pr-4 text-right", r.pctB !== null && (r.pctB < 0 || r.pctB > 1) && "font-semibold text-warning")}>
                  {r.pctB === null ? dash : <span className="font-num tabular-nums">{r.pctB.toFixed(2)}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollRegion>
      <div className="hairline-t flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-body-sm text-muted-foreground">
        <span>
          Showing {shown.length} of {rows.length}
        </span>
        {rows.length > shown.length ? (
          <Button variant="outline" size="sm" onClick={() => setLimit((l) => l + PAGE)}>
            Show {Math.min(PAGE, rows.length - shown.length)} more
          </Button>
        ) : null}
      </div>
    </div>
  );
}
