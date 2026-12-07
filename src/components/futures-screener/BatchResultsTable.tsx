import { useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { ScrollRegion } from "@/components/ScrollRegion";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatNumberIN } from "@/lib/options";
import {
  VERDICT_LABEL,
  batchTotals,
  sortBatch,
  type BatchRow,
  type BatchSortKey,
  type Verdict,
} from "@/lib/futures-backtest/batch";
import { cn } from "@/lib/utils";

type SortKey = BatchSortKey | "verdict";

const COLUMNS: ReadonlyArray<{ key: SortKey; label: string; title: string; align?: "left" }> = [
  { key: "symbol", label: "Symbol", title: "Click a row to open it as a single-symbol backtest", align: "left" },
  {
    key: "verdict",
    label: "Verdict",
    title: "Holds up = profitable after charges in both the first two-thirds and the last third",
    align: "left",
  },
  { key: "netPnl", label: "Net P&L", title: "After slippage and every charge" },
  { key: "trades", label: "Trades", title: "Number of trades" },
  { key: "winRate", label: "Win %", title: "Share of trades with a net profit" },
  { key: "profitFactor", label: "PF", title: "Profit factor: net winnings ÷ net losses (above 1 makes money)" },
  { key: "maxDrawdown", label: "Max DD", title: "Largest peak-to-trough fall of the equity curve" },
  { key: "firstNet", label: "First ⅔", title: "Net P&L of the first two-thirds of the sessions" },
  { key: "lastNet", label: "Last ⅓", title: "Net P&L of the last third of the sessions" },
];

const VERDICT_TONE: Record<Verdict, string> = {
  both: "bg-wash-profit text-bullish",
  last: "bg-wash-warning text-warning",
  first: "bg-wash-warning text-warning",
  neither: "bg-wash-loss text-bearish",
  none: "bg-control-track text-muted-foreground",
};

function Money({ v }: { v: number | null }) {
  if (v === null || !Number.isFinite(v)) return <span className="text-muted-foreground">—</span>;
  return (
    <span
      className={cn("font-num tabular-nums", v > 0 ? "text-bullish" : v < 0 ? "text-bearish" : "text-muted-foreground")}
    >
      {v > 0 ? "+" : v < 0 ? "−" : ""}₹{formatNumberIN(Math.abs(v), 0)}
    </span>
  );
}

export function BatchResultsTable({ rows, onOpen }: { rows: BatchRow[]; onOpen: (symbol: string) => void }) {
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "netPnl", dir: "desc" });
  const sorted = sortBatch(rows, sort.key, sort.dir);
  const t = batchTotals(rows);
  const onSort = (key: SortKey) =>
    setSort((s) =>
      s.key === key
        ? { key, dir: s.dir === "asc" ? "desc" : "asc" }
        : { key, dir: key === "symbol" || key === "verdict" || key === "maxDrawdown" ? "asc" : "desc" },
    );

  return (
    <div className="overflow-hidden rounded-tile border border-separator">
      <div className="hairline-b flex flex-wrap items-baseline justify-between gap-2 px-4 py-2 text-body-sm">
        <span>
          <span className="font-semibold">{t.holdUp}</span> of {t.symbols} hold up in both parts ·{" "}
          <span className="font-semibold">{t.profitable}</span> profitable overall
        </span>
        <span className="text-muted-foreground">
          All symbols together: <Money v={t.netPnl} /> over {t.trades} trades, ₹{formatNumberIN(t.charges, 0)} charges
        </span>
      </div>
      <ScrollRegion label="Results by symbol" className="relative">
        <table className="w-full min-w-[820px] border-collapse text-body-sm">
          <caption className="sr-only">
            Backtest results by symbol. Use the column buttons to sort; select a row to open it.
          </caption>
          <thead>
            <tr className="bg-surface">
              {COLUMNS.map((c) => {
                const active = sort.key === c.key;
                return (
                  <th
                    key={c.key}
                    scope="col"
                    aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
                    className={cn(
                      "whitespace-nowrap px-1 py-0 text-label text-muted-foreground shadow-[inset_0_calc(-1*var(--hairline))_0_hsl(var(--separator-strong))]",
                      c.align === "left" ? "text-left first:pl-3" : "text-right last:pr-3",
                    )}
                  >
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={() => onSort(c.key)}
                          className={cn(
                            "group/sort inline-flex h-7 items-center gap-1 rounded-chip px-1.5 transition-colors duration-fast hover:bg-control-track hover:text-foreground focus-visible:shadow-focus focus-visible:outline-none",
                            c.align !== "left" && "flex-row-reverse",
                            active && "text-foreground",
                          )}
                        >
                          {c.label}
                          {active ? (
                            sort.dir === "asc" ? (
                              <ChevronUp className="h-2.5 w-2.5" aria-hidden="true" />
                            ) : (
                              <ChevronDown className="h-2.5 w-2.5" aria-hidden="true" />
                            )
                          ) : null}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-[260px] text-body-sm normal-case">{c.title}</TooltipContent>
                    </Tooltip>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="zebra-rows">
            {sorted.map((r) => (
              <tr
                key={r.symbol}
                className="cursor-pointer transition-colors duration-fast hover:bg-control-track [&>td]:px-2.5 [&>td]:py-1"
                onClick={() => onOpen(r.symbol)}
              >
                <td className="pl-4">
                  <button
                    type="button"
                    className="rounded-chip font-semibold hover:text-primary-ink focus-visible:shadow-focus focus-visible:outline-none"
                    onClick={() => onOpen(r.symbol)}
                  >
                    {r.symbol}
                  </button>
                  {r.source === "spot" ? (
                    <span className="ml-1.5 text-micro text-warning" title="Spot used as a stand-in for the future">
                      spot
                    </span>
                  ) : null}
                </td>
                <td>
                  <span className={cn("rounded-chip px-1.5 py-0.5 text-micro font-semibold", VERDICT_TONE[r.verdict])}>
                    {VERDICT_LABEL[r.verdict]}
                  </span>
                </td>
                <td className="text-right font-semibold">
                  <Money v={r.netPnl} />
                </td>
                <td className="text-right font-num tabular-nums">{r.trades}</td>
                <td className="text-right font-num tabular-nums">
                  {Number.isFinite(r.winRate) ? `${r.winRate.toFixed(0)}%` : "—"}
                </td>
                <td className={cn("text-right font-num tabular-nums", r.profitFactor > 1 && "text-bullish")}>
                  {r.profitFactor === Infinity
                    ? "∞"
                    : Number.isFinite(r.profitFactor)
                      ? r.profitFactor.toFixed(2)
                      : "—"}
                </td>
                <td className="text-right font-num tabular-nums text-muted-foreground">
                  {r.maxDrawdown > 0 ? `−₹${formatNumberIN(r.maxDrawdown, 0)}` : "—"}
                </td>
                <td className="text-right">
                  <Money v={r.firstNet} />
                </td>
                <td className="pr-4 text-right">
                  <Money v={r.lastNet} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollRegion>
    </div>
  );
}
