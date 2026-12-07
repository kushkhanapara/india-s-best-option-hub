import { Card } from "@/components/ui/card";
import { ScrollRegion } from "@/components/ScrollRegion";
import { PanelHeader } from "@/components/screener/ScreenerUi";
import { formatNumberIN } from "@/lib/options";
import { GATE, type PairResult, type Qualification } from "@/lib/calls/qualify";
import { POSITIONAL_RULES } from "@/lib/futures-backtest/rules";
import { cn } from "@/lib/utils";

const money = (v: number | null) =>
  v === null || !Number.isFinite(v) ? (
    <span className="text-muted-foreground">—</span>
  ) : (
    <span className={cn("font-num tabular-nums", v > 0 ? "text-bullish" : v < 0 ? "text-bearish" : "")}>
      {v > 0 ? "+" : v < 0 ? "−" : ""}₹{formatNumberIN(Math.abs(v), 0)}
    </span>
  );
const pf = (v: number) => (v === Infinity ? "∞" : Number.isFinite(v) ? v.toFixed(2) : "—");

function RuleTable({ rows }: { rows: PairResult[] }) {
  const sorted = [...rows].sort((a, b) => Number(b.passes) - Number(a.passes) || b.netPnl - a.netPnl);
  return (
    <ScrollRegion label="Qualification results" className="relative">
      <table className="w-full min-w-[860px] border-collapse text-body-sm">
        <thead>
          <tr className="bg-surface text-label text-muted-foreground [&>th]:whitespace-nowrap [&>th]:px-2 [&>th]:py-1.5 [&>th]:font-medium [&>th]:shadow-[inset_0_calc(-1*var(--hairline))_0_hsl(var(--separator-strong))]">
            <th className="pl-4 text-left">Symbol</th>
            <th className="text-left">Result</th>
            <th className="text-right">Trades</th>
            <th className="text-right">Net / lot</th>
            <th className="text-right">PF</th>
            <th className="text-right">Win %</th>
            <th className="text-right">Avg hold</th>
            <th className="text-right">First ⅔</th>
            <th className="text-right">Last ⅓</th>
            <th className="pr-4 text-left">Why it failed</th>
          </tr>
        </thead>
        <tbody className="zebra-rows">
          {sorted.map((r) => (
            <tr key={r.symbol} className="[&>td]:px-2 [&>td]:py-1">
              <td className="pl-4 font-semibold">
                {r.symbol}
                {r.source === "spot" ? (
                  <span className="ml-1.5 text-micro font-normal text-muted-foreground">spot</span>
                ) : null}
                {r.adjustments.length > 0 ? (
                  <span
                    className="ml-1.5 text-micro font-normal text-info"
                    title={r.adjustments
                      .map((a) => `Price ×${a.ratio} from ${a.date} (split or bonus); earlier data back-adjusted`)
                      .join("\n")}
                  >
                    split-adj.
                  </span>
                ) : null}
              </td>
              <td>
                <span
                  className={cn(
                    "rounded-chip px-1.5 py-0.5 text-micro font-semibold",
                    r.passes ? "bg-wash-profit text-bullish" : "bg-wash-loss text-bearish",
                  )}
                >
                  {r.passes ? "Passes" : "Fails"}
                </span>
              </td>
              <td className="text-right font-num tabular-nums">{r.trades}</td>
              <td className="text-right">{money(r.netPnl)}</td>
              <td className={cn("text-right font-num tabular-nums", r.profitFactor >= GATE.minPf && "text-bullish")}>
                {pf(r.profitFactor)}
              </td>
              <td className="text-right font-num tabular-nums">
                {Number.isFinite(r.winRate) ? `${r.winRate.toFixed(0)}%` : "—"}
              </td>
              <td className="text-right font-num tabular-nums">
                {Number.isFinite(r.avgHold) ? r.avgHold.toFixed(1) : "—"}
              </td>
              <td className="text-right">{money(r.firstNet)}</td>
              <td className="text-right">{money(r.lastNet)}</td>
              <td className="pr-4 text-muted-foreground">{r.failures.join(" · ") || "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollRegion>
  );
}

export function QualificationTable({ q, symbols }: { q: Qualification; symbols: number }) {
  return (
    <div className="space-y-4">
      <p className="text-body-sm text-muted-foreground">
        Every rule is backtested on every future after slippage and all charges. A symbol passes with at least{" "}
        {GATE.minTrades} trades, profit factor ≥ {GATE.minPf}, and profits in both the first two-thirds and the last
        third. A rule goes live, and can make calls, once it passes on at least {GATE.minBreadth} symbols <em>and</em>{" "}
        works across all of them: profitable when every symbol is added up, and profitable on at least half. Testing one
        rule on many symbols produces a few passes by luck, so a rule that loses money overall is not trusted on its
        best few.
      </p>
      {POSITIONAL_RULES.map((rule) => {
        const rows = q.pairs.filter((p) => p.ruleId === rule.id);
        const live = q.liveRules.includes(rule.id);
        const u = q.universe[rule.id];
        return (
          <Card key={rule.id} className="overflow-hidden">
            <PanelHeader title={rule.label} help={rule.description}>
              <span
                className={cn(
                  "rounded-chip px-1.5 py-0.5 text-micro font-semibold",
                  live ? "bg-wash-profit text-bullish" : "bg-control-track text-muted-foreground",
                )}
              >
                {live ? "Live: makes calls" : "Not live"}
              </span>
              <span className="text-body-sm text-muted-foreground">
                Passes on {q.breadth[rule.id] ?? 0} of {rows.length || symbols}
              </span>
              {u && u.tested > 0 ? (
                <span className="text-body-sm text-muted-foreground">
                  · All symbols combined {money(u.net)} · profitable on {u.profitable} of {u.tested}
                </span>
              ) : null}
            </PanelHeader>
            {u && u.failures.length > 0 && rows.length > 0 ? (
              <p className="px-4 pb-2 text-body-sm text-muted-foreground">Not live: {u.failures.join(" · ")}.</p>
            ) : null}
            {rows.length > 0 ? (
              <RuleTable rows={rows} />
            ) : (
              <p className="px-4 py-3 text-body-sm text-muted-foreground">No data yet.</p>
            )}
          </Card>
        );
      })}
    </div>
  );
}
