import { Link, useSearchParams } from "react-router-dom";
import { Lightbulb, RefreshCw, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PageHeader } from "@/components/PageHeader";
import { EmptyState, Kpi } from "@/components/screener/ScreenerUi";
import { CallCard } from "@/components/trade-ideas/CallCard";
import { QualificationTable } from "@/components/trade-ideas/QualificationTable";
import { CallLogTable } from "@/components/trade-ideas/CallLogTable";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { formatTimeIST } from "@/lib/options";
import { GATE } from "@/lib/calls/qualify";
import { IDEAS_UNIVERSE, useTradeIdeas } from "@/lib/calls/useTradeIdeas";
import { POSITIONAL_RULES } from "@/lib/futures-backtest/rules";

const TABS = ["calls", "qualification", "log"] as const;
type Tab = (typeof TABS)[number];

export default function TradeIdeas() {
  useDocumentTitle("Trade Ideas");
  const [params, setParams] = useSearchParams();
  const tabParam = params.get("tab");
  const tab: Tab = TABS.includes(tabParam as Tab) ? (tabParam as Tab) : "calls";
  const t = useTradeIdeas();
  const q = t.qualification;
  const triggered = t.calls.filter((c) => c.status === "triggered");
  const forming = t.calls.filter((c) => c.status === "forming");

  const header = (
    <PageHeader
      icon={Lightbulb}
      title="Trade Ideas"
      description="Buy or sell futures calls from positional rules that passed a backtest on that future and on others, each with its levels, holding period and evidence. Rule outputs for research, not investment advice."
      actions={
        t.available ? (
          <Button variant="outline" size="sm" onClick={() => void t.load()} disabled={t.progress.running}>
            <RefreshCw className={t.progress.running ? "animate-spin" : undefined} aria-hidden="true" />
            {t.progress.running
              ? `Loading ${t.progress.current} (${t.progress.done + 1}/${t.progress.total})`
              : "Reload data"}
          </Button>
        ) : null
      }
    />
  );

  if (!t.available) {
    return (
      <div className="mx-auto w-full max-w-[1500px] space-y-4">
        {header}
        <EmptyState
          title="Trade Ideas need a live Upstox connection"
          body="The rules are backtested on Upstox daily candles and scanned against live futures prices. Save an Upstox access token in Broker Settings and set Upstox active."
          action={
            <Button asChild variant="outline" size="sm">
              <Link to="/broker-settings">Open Broker Settings</Link>
            </Button>
          }
        />
      </div>
    );
  }

  const setTab = (v: string) => {
    const next = new URLSearchParams(params);
    if (v === "calls") next.delete("tab");
    else next.set("tab", v);
    setParams(next, { replace: true });
  };

  return (
    <div className="mx-auto w-full max-w-[1500px] space-y-4">
      {header}

      <div
        className="flex items-start gap-2 rounded-tile bg-wash-warning px-3 py-2 text-body-sm text-warning"
        role="note"
      >
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <p>
          These are mechanical rule outputs with their backtest attached, not recommendations, and past results do not
          predict future ones. This tool is for your own research; sharing buy or sell calls with others in India
          requires SEBI Research Analyst registration.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Kpi
          label="Calls (enter at open)"
          value={triggered.length}
          tone="text-primary-ink"
          onClick={() => setTab("calls")}
          pressed={tab === "calls"}
        />
        <Kpi
          label="Forming today"
          value={forming.length}
          tone="text-muted-foreground"
          onClick={() => setTab("calls")}
        />
        <Kpi
          label={`Live rules (of ${POSITIONAL_RULES.length})`}
          value={q.liveRules.length}
          tone={q.liveRules.length ? "text-bullish" : "text-bearish"}
          onClick={() => setTab("qualification")}
          pressed={tab === "qualification"}
        />
        <Kpi
          label="Logged calls"
          value={t.log.length}
          tone="text-foreground"
          onClick={() => setTab("log")}
          pressed={tab === "log"}
        />
      </div>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="w-max">
          <TabsTrigger value="calls" className="text-body">
            Calls
          </TabsTrigger>
          <TabsTrigger value="qualification" className="text-body">
            Qualification
          </TabsTrigger>
          <TabsTrigger value="log" className="text-body">
            Call log
          </TabsTrigger>
        </TabsList>

        <TabsContent value="calls" className="mt-4 space-y-3">
          {t.progress.running && t.loaded === 0 ? (
            <p className="text-body-sm text-muted-foreground" role="status">
              Loading daily candles for {IDEAS_UNIVERSE.length} futures, one at a time to stay within Upstox's limits.
              The first load of the day takes a few minutes; later visits use the proxy's cache.
            </p>
          ) : null}
          {t.failed.length > 0 ? <p className="text-body-sm text-warning">No data for {t.failed.join(", ")}.</p> : null}
          {!t.liveOn ? (
            <p className="text-body-sm text-muted-foreground">
              Live futures prices are not streaming, so only calls from the last close are shown (no "forming" calls).
            </p>
          ) : null}
          {t.calls.length > 0 ? (
            <div className="grid gap-3 lg:grid-cols-2">
              {t.calls.map((c) => (
                <CallCard key={c.id} call={c} breadth={q.breadth[c.ruleId] ?? 0} universe={IDEAS_UNIVERSE.length} />
              ))}
            </div>
          ) : !t.progress.running ? (
            <EmptyState
              title={
                q.liveRules.length === 0
                  ? "No rule has earned the right to make calls"
                  : "No qualified rule fired today"
              }
              body={
                q.liveRules.length === 0
                  ? `None of the ${POSITIONAL_RULES.length} rules passed the backtest check on at least ${GATE.minBreadth} futures while also making money across all futures combined, so there are no calls. That is the honest outcome when no rule shows an edge after costs. See the Qualification tab for each rule's numbers.`
                  : "Live rules exist, but none of their qualified futures triggered at the last close or is forming now. Calls appear here when they do."
              }
              action={
                <Button variant="outline" size="sm" onClick={() => setTab("qualification")}>
                  See qualification
                </Button>
              }
            />
          ) : null}
          {t.loadedAt ? (
            <p className="text-micro text-muted-foreground">
              Data loaded {formatTimeIST(t.loadedAt)} IST · {t.loaded} futures · forming calls update with live prices.
            </p>
          ) : null}
        </TabsContent>

        <TabsContent value="qualification" className="mt-4">
          <QualificationTable q={q} symbols={IDEAS_UNIVERSE.length} />
        </TabsContent>

        <TabsContent value="log" className="mt-4">
          <CallLogTable log={t.log} onClear={t.clearLog} />
        </TabsContent>
      </Tabs>

      <p className="hairline-t pt-3 text-body-sm text-muted-foreground">
        Data for education and research. Not investment advice. Price rules are backtested on about two years of daily
        candles: stitched near-month futures where Upstox has the expired contracts (Upstox Plus), otherwise spot prices
        with futures charges (rows marked "spot"). The OI rule uses the most recent six months of futures with open
        interest. Prices are back-adjusted for splits and bonuses (rows marked "split-adj."). Rules adapted from
        well-known trend-following and OI-buildup methods.
      </p>
    </div>
  );
}
