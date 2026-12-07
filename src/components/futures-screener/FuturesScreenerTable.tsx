import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollRegion } from "@/components/ScrollRegion";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { BuildupBadge, EmptyState, Signed } from "@/components/screener/ScreenerUi";
import { formatCompactIN, formatDateIST, formatNumberIN } from "@/lib/options";
import type { FuturesScreenerRow, FuturesSortKey, SortDir } from "@/lib/futures-screener/model";
import { cn } from "@/lib/utils";

interface Column {
  key: FuturesSortKey;
  label: string;
  title: string;
  align?: "left" | "right";
}

const COLUMNS: readonly Column[] = [
  { key: "symbol", label: "Symbol", title: "Underlying and near-month expiry", align: "left" },
  { key: "ltp", label: "Fut LTP", title: "Near-month futures price (₹)" },
  { key: "chgPct", label: "Chg %", title: "Futures change from the previous close" },
  { key: "oi", label: "OI", title: "Near-month open interest" },
  { key: "oiChgPct", label: "OI %", title: "Near-month OI change from the previous session's last OI" },
  { key: "volume", label: "Volume", title: "Near-month traded volume today" },
  { key: "basisPct", label: "Basis", title: "Near future minus spot, as % of spot. Negative = discount" },
  { key: "carryPct", label: "Carry", title: "Annualised cost of carry: (F/S − 1) × 365 / days to expiry" },
  { key: "rolloverPct", label: "Rollover", title: "Share of futures OI in the next and far months" },
  { key: "dte", label: "DTE", title: "Calendar days to the near-month expiry" },
];

const PAGE = 50;
const SKELETON_KEYS = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"];

const STICKY_ZEBRA = "[background-image:linear-gradient(hsl(var(--zebra)),hsl(var(--zebra)))]";
const STICKY_HOVER = "group-hover:[background-image:linear-gradient(hsl(var(--control-track)),hsl(var(--control-track)))]";

function SortIcon({ active, dir }: { active: boolean; dir: SortDir }) {
  if (!active) return <ChevronDown className="h-2.5 w-2.5 opacity-0 transition-opacity duration-fast group-hover/sort:opacity-40" aria-hidden="true" />;
  return dir === "asc" ? <ChevronUp className="h-2.5 w-2.5" aria-hidden="true" /> : <ChevronDown className="h-2.5 w-2.5" aria-hidden="true" />;
}

const dash = <span className="text-muted-foreground">—</span>;

function num(v: number | null, dp = 2, suffix = "") {
  if (v === null || !Number.isFinite(v)) return dash;
  return (
    <span className="font-num tabular-nums">
      {formatNumberIN(v, dp)}
      {suffix}
    </span>
  );
}

const compact = (v: number | null) => (v === null || !(v > 0) ? dash : <span className="font-num tabular-nums">{formatCompactIN(v, { decimals: 1 })}</span>);

export interface FuturesScreenerTableProps {
  rows: FuturesScreenerRow[];
  sortKey: FuturesSortKey;
  sortDir: SortDir;
  onSort: (key: FuturesSortKey) => void;
  isLoading?: boolean;
  onClearFilters?: () => void;
}

export function FuturesScreenerTable({ rows, sortKey, sortDir, onSort, isLoading, onClearFilters }: FuturesScreenerTableProps) {
  const [limit, setLimit] = useState(PAGE);
  useEffect(() => setLimit(PAGE), [sortKey, sortDir, rows.length]);

  if (isLoading) {
    return (
      <div className="space-y-2 p-4" role="status" aria-busy="true" aria-label="Loading futures screener">
        {SKELETON_KEYS.map((k) => (
          <div key={k} className="h-6 animate-pulse rounded-sm bg-control-track" />
        ))}
      </div>
    );
  }
  if (rows.length === 0) {
    return (
      <EmptyState
        title="No futures match these filters"
        body="Pick another preset, switch between index and stock futures or clear the search."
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
      <ScrollRegion label="Futures screener results" className="relative">
        <table className="w-full min-w-[960px] border-collapse text-body-sm">
          <caption className="sr-only">Futures screener results, {rows.length} rows. Use the column buttons to sort.</caption>
          <thead>
            <tr className="bg-surface">
              {COLUMNS.map((c, i) => {
                const active = sortKey === c.key;
                return (
                  <th
                    key={c.key}
                    scope="col"
                    aria-sort={active ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                    className={cn(
                      "whitespace-nowrap px-1 py-0 text-label text-muted-foreground shadow-[inset_0_calc(-1*var(--hairline))_0_hsl(var(--separator-strong))]",
                      c.align === "left" ? "text-left" : "text-right",
                      i === 0 && "sticky left-0 z-10 bg-surface pl-2",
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
                          <SortIcon active={active} dir={sortDir} />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-[260px] text-body-sm normal-case">{c.title}</TooltipContent>
                    </Tooltip>
                  </th>
                );
              })}
              <th scope="col" className="whitespace-nowrap px-2 pr-4 text-left text-label text-muted-foreground shadow-[inset_0_calc(-1*var(--hairline))_0_hsl(var(--separator-strong))]">
                Buildup
              </th>
            </tr>
          </thead>
          <tbody className="zebra-rows">
            {shown.map((r, idx) => (
              <tr key={r.symbol} className="group transition-colors duration-fast hover:bg-control-track [&>td]:py-1">
                <th
                  scope="row"
                  className={cn("sticky left-0 z-10 bg-card py-0.5 pl-2 pr-2 text-left font-normal", idx % 2 === 1 && STICKY_ZEBRA, STICKY_HOVER)}
                >
                  <div className="flex items-baseline gap-1.5">
                    <Link
                      to={`/futures?symbol=${encodeURIComponent(r.symbol)}`}
                      className="rounded-chip font-semibold text-foreground hover:text-primary-ink focus-visible:shadow-focus focus-visible:outline-none"
                      title={`Open ${r.symbol} in Futures & Rollover`}
                    >
                      {r.symbol}
                    </Link>
                    <span className="text-micro text-muted-foreground">
                      {r.kind === "INDEX" ? "Index · " : ""}
                      {r.expiry ? formatDateIST(r.expiry) : ""}
                    </span>
                  </div>
                </th>
                <td className="px-2 text-right">{num(r.ltp, 2)}</td>
                <td className="px-2 text-right">
                  <Signed value={r.chgPct} />
                </td>
                <td className="px-2 text-right">{compact(r.oi)}</td>
                <td className={cn("px-2 text-right", r.oiChgPct !== null && Math.abs(r.oiChgPct) >= 5 && "font-semibold")}>
                  {r.oiChgPct === null ? (
                    <span className="text-muted-foreground" title="Needs the previous session's OI">
                      —
                    </span>
                  ) : (
                    <Signed value={r.oiChgPct} />
                  )}
                </td>
                <td className="px-2 text-right">{compact(r.volume)}</td>
                <td className="px-2 text-right">
                  <Signed value={r.basisPct} />
                </td>
                <td className="px-2 text-right">
                  <Signed value={r.carryPct} decimals={1} />
                </td>
                <td className="px-2 text-right">{num(r.rolloverPct, 0, "%")}</td>
                <td className="px-2 text-right">{r.dte === null ? dash : <span className="font-num tabular-nums">{r.dte}</span>}</td>
                <td className="px-2 pr-4">{r.oiChgPct === null ? dash : <BuildupBadge buildup={r.buildup} short />}</td>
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
