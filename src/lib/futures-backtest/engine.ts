/**
 * Futures backtest engine (pure, synchronous, deterministic).
 *
 * Strategies (rules adapted from je-suis-tm/quant-trading, Apache-2.0, for NSE futures):
 *  - dual-thrust (intraday): triggers at today's open ± k × range of the last N sessions,
 *    range = max(HH − LC, HC − LL). Crossing a trigger opens (or reverses into) that side; flat at the
 *    session exit time.
 *  - orb (intraday): opening range from 09:15; the first break of its high or low opens a trade, the
 *    other side of the range is the stop, flat at the session exit time. One trade a day.
 *  - sar / macd (positional, daily): the daily signal at a close sets the position for the next open
 *    (Parabolic SAR trend, or MACD 12/26/9 above/below its signal). Held overnight.
 *
 * Fills: a breakout fills at the trigger, or at the bar's open when the bar gapped through it; daily
 * signals fill at the next session's open; slippage worsens every fill by `slippagePct`. When one bar
 * touches both Dual Thrust triggers, the one nearer the bar's open is taken first. Charges (brokerage,
 * STT, exchange, SEBI, stamp, GST) come from the dated rate table per fill. Positional trades held over
 * an expiry are rolled at both contracts' closes on the expiry day (two charged fills).
 */
import {
  BROKER_PRESETS,
  calcCharges,
  calendarDaysBetween,
  getLotSize,
  istDateString,
  nowIST,
} from "@/lib/options";
import { computeStats, withDrawdown } from "@/lib/backtest/stats";
import type { BacktestStats, EquityPoint, Trade } from "@/lib/backtest/types";
import { emaSeries, parabolicSar, type Bar } from "@/lib/futures-screener/signals";

export type StrategyId = "dual-thrust" | "orb" | "sar" | "macd";
export type ExitNote = "reverse" | "stop" | "session" | "signal" | "roll" | "end";

export const STRATEGIES: ReadonlyArray<{ id: StrategyId; label: string; intraday: boolean; hint: string }> = [
  { id: "dual-thrust", label: "Dual Thrust", intraday: true, hint: "Intraday breakout of open ± k × recent range, reverses on the opposite trigger, flat by the session exit" },
  { id: "orb", label: "Opening-range breakout", intraday: true, hint: "Trades the first break of the opening range, stop at the other side, flat by the session exit" },
  { id: "sar", label: "Parabolic SAR", intraday: false, hint: "Daily stop-and-reverse trend following, held overnight" },
  { id: "macd", label: "MACD crossover", intraday: false, hint: "Daily MACD 12/26/9 above or below its signal line, held overnight" },
];

export function isIntraday(id: StrategyId): boolean {
  return STRATEGIES.find((s) => s.id === id)?.intraday ?? true;
}

export interface FuturesBacktestConfig {
  symbol: string;
  strategy: StrategyId;
  k1: number;
  k2: number;
  lookback: number;
  orMinutes: number;
  /** Skip short entries (short signals only close longs). */
  longOnly: boolean;
  lots: number;
  /** Per fill, % of price. */
  slippagePct: number;
  brokerId: string;
  capital: number;
  /** Intraday flat time, minutes after midnight IST (default 15:15). */
  exitMinutes: number;
}

export const DEFAULT_FB_CONFIG: Omit<FuturesBacktestConfig, "symbol"> = {
  strategy: "dual-thrust",
  k1: 0.5,
  k2: 0.5,
  lookback: 1,
  orMinutes: 15,
  longOnly: false,
  lots: 1,
  slippagePct: 0.02,
  brokerId: "upstox",
  capital: 500_000,
  exitMinutes: 15 * 60 + 15,
};

// ── Input series ──

export interface SegmentDTO {
  key?: string;
  expiry?: string | null;
  lotSize?: number | null;
  prevExpiry?: string | null;
  bars?: Bar[];
}

export interface BacktestDataDTO {
  symbol?: string;
  interval?: "15m" | "1d";
  source?: "futures" | "spot";
  reason?: string;
  segments?: SegmentDTO[];
}

interface SeriesBar {
  t: number;
  date: string;
  minutes: number;
  o: number;
  h: number;
  l: number;
  c: number;
  seg: number;
}

interface Segment {
  expiry: string | null;
  lotSize: number;
  /** This contract's close on the previous expiry day (roll-in price), when known. */
  rollInClose: number | null;
}

export interface Series {
  symbol: string;
  source: "futures" | "spot";
  interval: "15m" | "1d";
  bars: SeriesBar[];
  segments: Segment[];
}

const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const dayOf = (sec: number) => istDateString(new Date(sec * 1000));
const minutesOf = (sec: number) => {
  const t = nowIST(new Date(sec * 1000));
  return t.hh * 60 + t.mm;
};

/** Stitch the near-month segments into one series (each contract after the previous expiry). */
export function buildSeries(dto: BacktestDataDTO | null | undefined): Series | null {
  if (!dto?.segments?.length) return null;
  const symbol = String(dto.symbol ?? "").toUpperCase();
  const segments: Segment[] = [];
  const bars: SeriesBar[] = [];
  for (const s of dto.segments) {
    const raw = (s.bars ?? []).filter((b) => Array.isArray(b) && b.slice(0, 5).every(fin) && b[4] > 0);
    const prev = s.prevExpiry ?? null;
    const own = raw.filter((b) => !prev || dayOf(b[0]) > prev);
    const onPrev = prev ? raw.filter((b) => dayOf(b[0]) === prev) : [];
    if (own.length === 0) continue;
    const seg = segments.length;
    const lot = fin(s.lotSize) && s.lotSize > 0 ? s.lotSize : getLotSize(symbol, s.expiry ?? undefined) ?? 1;
    segments.push({ expiry: s.expiry ?? null, lotSize: lot, rollInClose: onPrev.length ? onPrev[onPrev.length - 1][4] : null });
    for (const b of own) {
      if (bars.length && b[0] <= bars[bars.length - 1].t) continue;
      bars.push({ t: b[0], date: dayOf(b[0]), minutes: minutesOf(b[0]), o: b[1], h: b[2], l: b[3], c: b[4], seg });
    }
  }
  if (bars.length === 0) return null;
  return { symbol, source: dto.source === "futures" ? "futures" : "spot", interval: dto.interval === "1d" ? "1d" : "15m", bars, segments };
}

// ── Engine ──

export interface FuturesTrade extends Trade {
  side: "LONG" | "SHORT";
  exitNote: ExitNote;
}

export interface FuturesBacktestResult {
  trades: FuturesTrade[];
  equity: EquityPoint[];
  stats: BacktestStats;
  days: number;
  from: string | null;
  to: string | null;
}

interface Open {
  dir: 1 | -1;
  entry: number;
  t: number;
  date: string;
  seg: number;
  qty: number;
  lots: number;
  mae: number;
  mfe: number;
}

interface Day {
  date: string;
  bars: SeriesBar[];
  o: number;
  h: number;
  l: number;
  c: number;
}

function groupDays(bars: readonly SeriesBar[]): Day[] {
  const out: Day[] = [];
  for (const b of bars) {
    const d = out[out.length - 1];
    if (d && d.date === b.date) {
      d.bars.push(b);
      d.h = Math.max(d.h, b.h);
      d.l = Math.min(d.l, b.l);
      d.c = b.c;
    } else out.push({ date: b.date, bars: [b], o: b.o, h: b.h, l: b.l, c: b.c });
  }
  return out;
}

export function runFuturesBacktest(series: Series, cfg: FuturesBacktestConfig): FuturesBacktestResult {
  const broker = BROKER_PRESETS.find((b) => b.id === cfg.brokerId) ?? BROKER_PRESETS[0];
  const lots = Math.max(1, Math.round(cfg.lots));
  const slip = Math.max(0, cfg.slippagePct) / 100;
  const trades: FuturesTrade[] = [];
  const days = groupDays(series.bars);
  let realised = 0;
  let pos: Open | null = null;
  const equityRaw: Array<Omit<EquityPoint, "drawdown" | "drawdownPct">> = [];

  const fillPrice = (price: number, buying: boolean) => price * (buying ? 1 + slip : 1 - slip);

  const open = (dir: 1 | -1, price: number, b: { t: number; date: string; seg: number }) => {
    const lotSize = series.segments[b.seg]?.lotSize ?? 1;
    pos = { dir, entry: fillPrice(price, dir === 1), t: b.t, date: b.date, seg: b.seg, qty: lots * lotSize, lots, mae: 0, mfe: 0 };
  };

  const close = (price: number, b: { t: number; date: string }, note: ExitNote) => {
    const p = pos;
    if (!p) return;
    pos = null;
    const exit = fillPrice(price, p.dir === -1);
    const gross = (exit - p.entry) * p.dir * p.qty;
    const buy = p.dir === 1 ? p.entry : exit;
    const sell = p.dir === 1 ? exit : p.entry;
    const charges = calcCharges(
      [
        { type: "FUT", side: "BUY", price: buy, qty: p.qty },
        { type: "FUT", side: "SELL", price: sell, qty: p.qty },
      ],
      { broker, onDate: b.date },
    ).total;
    const seg = series.segments[p.seg];
    const expiry = seg?.expiry ?? "";
    realised += gross - charges;
    const lotSize = p.qty / p.lots;
    trades.push({
      id: trades.length + 1,
      entryDate: p.date,
      exitDate: b.date,
      expiry,
      entryDte: expiry ? Math.max(0, calendarDaysBetween(p.date, expiry)) : 0,
      entrySpot: p.entry,
      exitSpot: exit,
      vix: null,
      weekday: new Date(`${p.date}T00:00:00Z`).getUTCDay() || 7,
      legs: [{ type: "FUT", side: p.dir === 1 ? "BUY" : "SELL", strike: 0, expiry, lots: p.lots, lotSize, entry: p.entry, exit }],
      netPremium: 0,
      basis: p.entry * p.qty,
      basisKind: "margin",
      margin: p.entry * p.qty * 0.12,
      gross,
      charges,
      net: gross - charges,
      daysHeld: Math.max(0, days.findIndex((d) => d.date === b.date) - days.findIndex((d) => d.date === p.date)),
      reason: note === "session" ? "time" : note === "roll" ? "expiry" : note === "end" ? "end" : "stop",
      mae: p.mae,
      mfe: p.mfe,
      modelFills: 0,
      side: p.dir === 1 ? "LONG" : "SHORT",
      exitNote: note,
    });
  };

  const mark = (price: number) => {
    const p = pos;
    if (!p) return 0;
    const m = (price - p.entry) * p.dir * p.qty;
    p.mae = Math.min(p.mae, m);
    p.mfe = Math.max(p.mfe, m);
    return m;
  };

  const record = (d: Day) => {
    const m = mark(d.c);
    equityRaw.push({ date: d.date, equity: cfg.capital + realised + m, pnl: realised + m, inTrade: pos !== null });
  };

  if (isIntraday(cfg.strategy)) {
    for (let i = 0; i < days.length; i++) {
      const d = days[i];
      const bars = d.bars;
      const exitIdx = bars.findIndex((b) => b.minutes >= cfg.exitMinutes);
      const tradeBars = exitIdx === -1 ? bars : bars.slice(0, exitIdx);
      if (cfg.strategy === "dual-thrust" && i >= cfg.lookback) {
        const w = days.slice(i - cfg.lookback, i);
        const range = Math.max(Math.max(...w.map((x) => x.h)) - Math.min(...w.map((x) => x.c)), Math.max(...w.map((x) => x.c)) - Math.min(...w.map((x) => x.l)));
        const buy = d.o + cfg.k1 * range;
        const sell = d.o - cfg.k2 * range;
        if (range > 0) {
          for (const b of tradeBars) {
            const hitBuy = b.h >= buy;
            const hitSell = b.l <= sell;
            const order: Array<"buy" | "sell"> = hitBuy && hitSell ? (Math.abs(b.o - buy) <= Math.abs(b.o - sell) ? ["buy", "sell"] : ["sell", "buy"]) : hitBuy ? ["buy"] : hitSell ? ["sell"] : [];
            for (const side of order) {
              const cur = pos as Open | null;
              if (side === "buy" && (!cur || cur.dir === -1)) {
                const px = Math.max(b.o, buy);
                if (cur) close(px, b, "reverse");
                open(1, px, b);
              } else if (side === "sell" && (!cur || cur.dir === 1)) {
                const px = Math.min(b.o, sell);
                if (cur) close(px, b, "reverse");
                if (!cfg.longOnly) open(-1, px, b);
              }
            }
            mark(b.c);
          }
        }
      } else if (cfg.strategy === "orb") {
        const rangeEnd = 9 * 60 + 15 + cfg.orMinutes;
        const rangeBars = bars.filter((b) => b.minutes < rangeEnd);
        if (rangeBars.length > 0 && rangeBars.length < bars.length) {
          const hi = Math.max(...rangeBars.map((b) => b.h));
          const lo = Math.min(...rangeBars.map((b) => b.l));
          let traded = false;
          for (const b of tradeBars) {
            if (b.minutes < rangeEnd) continue;
            const cur = pos as Open | null;
            if (cur) {
              if (cur.dir === 1 && b.l <= lo) close(Math.min(b.o, lo), b, "stop");
              else if (cur.dir === -1 && b.h >= hi) close(Math.max(b.o, hi), b, "stop");
            } else if (!traded) {
              if (b.h > hi) {
                open(1, Math.max(b.o, hi), b);
                traded = true;
              } else if (b.l < lo && !cfg.longOnly) {
                open(-1, Math.min(b.o, lo), b);
                traded = true;
              }
            }
            mark(b.c);
          }
        }
      }
      // Flat by the session exit: at the open of the first bar at or after it, else the day's last close.
      if (pos) {
        const xb = exitIdx === -1 ? bars[bars.length - 1] : bars[exitIdx];
        close(exitIdx === -1 ? xb.c : xb.o, xb, "session");
      }
      record(d);
    }
  } else {
    // Daily signals: computed on the close, acted on at the next session's open.
    const closes = days.map((d) => d.c);
    const fast = emaSeries(closes, 12);
    const slow = emaSeries(closes, 26);
    const macdLine = closes.map((_, i) => (fast[i] !== null && slow[i] !== null ? fast[i]! - slow[i]! : null));
    const firstMacd = macdLine.findIndex((v) => v !== null);
    const signalLine = firstMacd === -1 ? [] : emaSeries(macdLine.slice(firstMacd) as number[], 9);
    const dailyBars: Bar[] = days.map((d) => [0, d.o, d.h, d.l, d.c, 0]);
    let wanted: 0 | 1 | -1 = 0;
    for (let i = 0; i < days.length; i++) {
      const d = days[i];
      const first = d.bars[0];
      // Roll an open position into the new contract at both closes on the previous expiry day.
      const p = pos as Open | null;
      if (p && first.seg !== p.seg) {
        const prevDay = days[i - 1];
        const rollIn = series.segments[first.seg]?.rollInClose ?? first.o;
        const dir = p.dir;
        close(prevDay.c, { t: prevDay.bars[prevDay.bars.length - 1].t, date: prevDay.date }, "roll");
        open(dir, rollIn, { t: prevDay.bars[prevDay.bars.length - 1].t, date: prevDay.date, seg: first.seg });
      }
      const cur = pos as Open | null;
      if (wanted !== (cur?.dir ?? 0)) {
        if (cur) close(first.o, first, "signal");
        if (wanted !== 0) open(wanted, first.o, first);
      }
      record(d);
      // Signal for tomorrow from today's close.
      let dir: 0 | 1 | -1 = 0;
      if (cfg.strategy === "sar") {
        const s = parabolicSar(dailyBars.slice(0, i + 1));
        dir = s ? (s.trend === "up" ? 1 : -1) : 0;
      } else {
        const sig = i >= firstMacd && firstMacd !== -1 ? signalLine[i - firstMacd] : null;
        const m = macdLine[i];
        dir = sig !== null && sig !== undefined && m !== null ? (m >= sig ? 1 : -1) : 0;
      }
      wanted = cfg.longOnly && dir === -1 ? 0 : dir;
    }
    const last = days[days.length - 1];
    if (pos && last) {
      close(last.c, { t: last.bars[last.bars.length - 1].t, date: last.date }, "end");
      equityRaw[equityRaw.length - 1] = { ...equityRaw[equityRaw.length - 1], equity: cfg.capital + realised, pnl: realised };
    }
  }

  const equity = withDrawdown(equityRaw);
  return {
    trades,
    equity,
    stats: computeStats(trades, equity, cfg.capital),
    days: days.length,
    from: days[0]?.date ?? null,
    to: days[days.length - 1]?.date ?? null,
  };
}

const csvCell = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "number" ? String(Math.round(v * 100) / 100) : `"${String(v).replace(/"/g, '""')}"`);

export function futuresTradesToCsv(trades: readonly FuturesTrade[], symbol: string): string {
  const head = ["#", "Symbol", "Side", "Entry date", "Exit date", "Expiry", "Lots", "Lot size", "Entry", "Exit", "Gross", "Charges", "Net", "Exit"];
  const rows = trades.map((t) =>
    [t.id, symbol, t.side, t.entryDate, t.exitDate, t.expiry, t.legs[0]?.lots, t.legs[0]?.lotSize, t.entrySpot, t.exitSpot, t.gross, t.charges, t.net, t.exitNote].map(csvCell).join(","),
  );
  return [head.join(","), ...rows].join("\n");
}
