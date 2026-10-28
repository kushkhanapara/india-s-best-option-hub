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
 *  - breakout20 / emaPullback / oiFollow (positional, daily): the rules in ./rules.ts. A signal at a close is
 *    entered at the next open with the rule's own stop, target and maximum hold; the rule's exit signal closes
 *    at the next open; stop and target are checked against each later session's range (stop first), and a
 *    position reaching its maximum hold closes at that session's close. The rule's levels move with the price
 *    gap at a roll.
 *
 * Fills: a breakout fills at the trigger, or at the bar's open when the bar gapped through it; daily
 * signals fill at the next session's open; slippage worsens every fill by `slippagePct`. When one bar
 * touches both Dual Thrust triggers, the one nearer the bar's open is taken first. Charges (brokerage,
 * STT, exchange, SEBI, stamp, GST) come from the dated rate table per fill. Positional trades held over
 * an expiry are rolled at both contracts' closes on the expiry day (two charged fills).
 *
 * Optional exits and filters:
 *  - stopPct / targetPct: % of the entry fill. Checked from the bar after an intraday entry (15-minute
 *    bars do not say what came first inside the entry bar) and on the entry day for daily strategies
 *    (the daily high and low come after the open fill). When one bar reaches both, the stop is assumed
 *    first. After a stop or target, intraday strategies stay flat for the rest of the day; daily ones
 *    wait for the signal to change before re-entering.
 *  - trendFilter: longs only while the daily SAR (or MACD) trend is up, shorts only while it is down,
 *    using completed sessions only (no look-ahead). A filtered-out signal still closes the open side.
 *    The trend filter and the SAR / MACD strategies read the underlying's daily bars, which the data
 *    carries from ~120 days before the range, so they signal from the first day (and see no roll jumps).
 *  - maxReversals (Dual Thrust): reversals allowed per day; once used up, the opposite trigger only
 *    exits and the day is over.
 *  - oiFilter: a new position needs open interest rising (long buildup for longs, short buildup for
 *    shorts). "day" compares the OI at the last completed bar with the previous session's closing OI;
 *    "recent" compares it with the OI OI_LOOKBACK_BARS bars earlier. Both read completed bars only and the
 *    same contract only (no comparison across a roll), and need the rise to exceed oiMinPct. Daily
 *    strategies compare the signal day's closing OI with the day before. It gates entries only: an open
 *    position is never closed for lack of OI. Spot data has no OI, so the filter is reported unavailable
 *    and not applied.
 *
 * The split compares the first two-thirds of the sessions with the last third: a rule tuned to the
 * whole period often holds up in the first part only.
 *
 * Corporate actions: buildSeries finds splits and bonuses as overnight price jumps (JUMP_DOWN / JUMP_UP) and
 * back-adjusts everything before them (prices × ratio, OI and lot sizes ÷ ratio), as charting platforms do.
 * Without it a 1:1 bonus reads as a 50% crash and wrecks indicators, stops and P&L.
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
import { getRule, type RuleBar, type RuleSignal } from "./rules";

export type StrategyId = "dual-thrust" | "orb" | "sar" | "macd" | "breakout20" | "emaPullback" | "oiFollow";
export type ExitNote = "reverse" | "opposite" | "stop" | "target" | "session" | "signal" | "time" | "roll" | "end";
export type TrendFilter = "none" | "sar" | "macd";
export type OiFilter = "none" | "day" | "recent";
/** Bars back for the "recent" OI filter. */
export const OI_LOOKBACK_BARS = 3;

export type BarInterval = "1m" | "3m" | "5m" | "15m" | "1d";
/** Intraday bar sizes the backtester offers (Upstox serves 1–15 minute bars back to January 2022). */
export const BAR_INTERVALS: ReadonlyArray<{ id: BarInterval; label: string; maxDays: number }> = [
  { id: "1m", label: "1-minute", maxDays: 186 },
  { id: "3m", label: "3-minute", maxDays: 370 },
  { id: "5m", label: "5-minute", maxDays: 370 },
  { id: "15m", label: "15-minute", maxDays: 370 },
  { id: "1d", label: "daily", maxDays: 1830 },
];

export const STRATEGIES: ReadonlyArray<{ id: StrategyId; label: string; intraday: boolean; hint: string }> = [
  { id: "dual-thrust", label: "Dual Thrust", intraday: true, hint: "Intraday breakout of open ± k × recent range, reverses on the opposite trigger, flat by the session exit" },
  { id: "orb", label: "Opening-range breakout", intraday: true, hint: "Trades the first break of the opening range, stop at the other side, flat by the session exit" },
  { id: "sar", label: "Parabolic SAR", intraday: false, hint: "Daily stop-and-reverse trend following, held overnight" },
  { id: "macd", label: "MACD crossover", intraday: false, hint: "Daily MACD 12/26/9 above or below its signal line, held overnight" },
  { id: "breakout20", label: "20-day breakout", intraday: false, hint: "Close beyond the prior 20-session high or low, stop 2 × ATR, exit on a 10-session reversal, up to 40 sessions" },
  { id: "emaPullback", label: "EMA trend pullback", intraday: false, hint: "Dip to the 20 EMA in a 20/50 EMA trend, stop at the 5-session extreme, target 2 × risk, up to 15 sessions" },
  { id: "oiFollow", label: "OI buildup follow-through", intraday: false, hint: "Three closes one way with OI rising each day, stop 1.5 × ATR, target 3 × ATR, up to 10 sessions (needs futures OI)" },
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
  /** Stop-loss, % of the entry fill (null = off). */
  stopPct: number | null;
  /** Profit target, % of the entry fill (null = off). */
  targetPct: number | null;
  trendFilter: TrendFilter;
  /** Dual Thrust reversals per day (null = unlimited, 0 = never reverse). */
  maxReversals: number | null;
  /** Only enter when open interest is rising (see the header). */
  oiFilter: OiFilter;
  /** Minimum OI rise for the filter, % (0 = any rise). */
  oiMinPct: number;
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
  stopPct: null,
  targetPct: null,
  trendFilter: "none",
  maxReversals: null,
  oiFilter: "none",
  oiMinPct: 0,
};

// ── Input series ──

export interface SegmentDTO {
  key?: string;
  expiry?: string | null;
  lotSize?: number | null;
  prevExpiry?: string | null;
  /** [epochSec, o, h, l, c, volume, oi?]: futures candles carry the OI at the close. */
  bars?: CandleRow[];
}

export type CandleRow = [number, number, number, number, number, number, (number | null)?];

export interface BacktestDataDTO {
  symbol?: string;
  interval?: BarInterval;
  source?: "futures" | "spot";
  reason?: string;
  segments?: SegmentDTO[];
  /** Daily bars of the underlying from ~120 days before the range: trend filter and daily signals. */
  signalDaily?: Bar[] | null;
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
  /** Open interest at the bar's close (null: unknown, e.g. spot data). */
  oi: number | null;
  /** Position in Series.bars. */
  idx: number;
}

interface OhlcDay {
  date: string;
  o: number;
  h: number;
  l: number;
  c: number;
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
  interval: BarInterval;
  bars: SeriesBar[];
  segments: Segment[];
  /** Underlying daily bars incl. warm-up before the first traded day (null: indicators use the traded days). */
  signalDays: OhlcDay[] | null;
  /** Corporate actions (splits, bonuses) found as overnight price jumps; earlier data is back-adjusted. */
  adjustments: PriceAdjustment[];
}

export interface PriceAdjustment {
  /** First session at the new price scale. */
  date: string;
  /** New price ÷ old price at the jump (0.5 for a 1:1 bonus or 2-for-1 split). */
  ratio: number;
}

/**
 * An overnight move outside these bounds is treated as a corporate action, not trading: NSE F&O stocks and
 * indices do not fall 40% or rise 65% between one close and the next open on news, while a 1:1 bonus or a
 * 2-for-1 split halves the price (ratio 0.5) and a 1:5 split cuts it to a fifth.
 */
export const JUMP_DOWN = 0.6;
export const JUMP_UP = 1.65;

/** Overnight jumps (first bar of a day vs the last bar of the previous day) that look like corporate actions. */
function findJumps(rows: ReadonlyArray<{ date: string; o: number; c: number }>): Map<number, number> {
  const jumps = new Map<number, number>(); // index of the first bar at the new scale -> ratio
  for (let k = 1; k < rows.length; k++) {
    if (rows[k].date === rows[k - 1].date) continue;
    const r = rows[k].o / rows[k - 1].c;
    if (r < JUMP_DOWN || r > JUMP_UP) jumps.set(k, r);
  }
  return jumps;
}

/** Scale every row before each jump by the product of the later jump ratios (prices, and inverse for OI). */
function backAdjust<T extends { o: number; h: number; l: number; c: number; oi?: number | null }>(rows: T[], jumps: Map<number, number>): number[] {
  const factors = new Array<number>(rows.length).fill(1);
  let factor = 1;
  for (let k = rows.length - 1; k >= 0; k--) {
    factors[k] = factor;
    if (factor !== 1) {
      const row = rows[k];
      row.o *= factor;
      row.h *= factor;
      row.l *= factor;
      row.c *= factor;
      if (row.oi !== undefined && row.oi !== null) row.oi = row.oi / factor;
    }
    const r = jumps.get(k);
    if (r !== undefined) factor *= r;
  }
  return factors;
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
      const oi = b[6];
      bars.push({ t: b[0], date: dayOf(b[0]), minutes: minutesOf(b[0]), o: b[1], h: b[2], l: b[3], c: b[4], seg, oi: fin(oi) && oi > 0 ? oi : null, idx: bars.length });
    }
  }
  if (bars.length === 0) return null;
  // Splits and bonuses: back-adjust earlier prices, OI and lot sizes so the series is continuous and P&L stays
  // per today's lot (notional unchanged: price × factor, lot ÷ factor).
  const jumps = findJumps(bars);
  const factors = backAdjust(bars, jumps);
  const adjustments: PriceAdjustment[] = [...jumps.entries()].sort((a, b) => a[0] - b[0]).map(([k, r]) => ({ date: bars[k].date, ratio: Math.round(r * 1000) / 1000 }));
  if (jumps.size > 0) {
    segments.forEach((sg, seg) => {
      const first = bars.find((b) => b.seg === seg);
      const factor = first ? factors[first.idx] : 1;
      if (factor === 1) return;
      sg.lotSize = Math.max(1, Math.round(sg.lotSize / factor));
      if (sg.rollInClose !== null) sg.rollInClose *= factor;
    });
  }
  const signalDays = (dto.signalDaily ?? [])
    .filter((b) => Array.isArray(b) && b.slice(0, 5).every(fin) && b[4] > 0)
    .map((b) => ({ date: dayOf(b[0]), o: b[1], h: b[2], l: b[3], c: b[4] }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .filter((d, i, a) => i === 0 || d.date !== a[i - 1].date);
  backAdjust(signalDays, findJumps(signalDays));
  return {
    symbol,
    source: dto.source === "futures" ? "futures" : "spot",
    interval: BAR_INTERVALS.some((x) => x.id === dto.interval) ? dto.interval! : "15m",
    bars,
    segments,
    signalDays: signalDays.length > 0 ? signalDays : null,
    adjustments,
  };
}

// ── Engine ──

export interface FuturesTrade extends Trade {
  side: "LONG" | "SHORT";
  exitNote: ExitNote;
}

export interface SplitHalf {
  label: string;
  from: string | null;
  to: string | null;
  stats: BacktestStats;
}

export interface FuturesBacktestResult {
  trades: FuturesTrade[];
  equity: EquityPoint[];
  stats: BacktestStats;
  days: number;
  from: string | null;
  to: string | null;
  /** First two-thirds of the sessions vs the last third (null with under 6 sessions). */
  split: { first: SplitHalf; last: SplitHalf } | null;
  /** "unavailable" when the filter was asked for but the data has no OI (spot), so it was not applied. */
  oiFilter: "off" | "applied" | "unavailable";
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
  /** Positional rules: absolute stop / target and the hold limit. */
  stopPx?: number;
  targetPx?: number | null;
  maxHold?: number;
  held?: number;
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

/** MACD 12/26/9 direction per session close: 1 above the signal line, -1 below, 0 before it exists. */
function macdDirections(closes: readonly number[]): Array<0 | 1 | -1> {
  const fast = emaSeries(closes, 12);
  const slow = emaSeries(closes, 26);
  const line = closes.map((_, i) => (fast[i] !== null && slow[i] !== null ? fast[i]! - slow[i]! : null));
  const first = line.findIndex((v) => v !== null);
  const signal = first === -1 ? [] : emaSeries(line.slice(first) as number[], 9);
  return closes.map((_, i) => {
    const m = line[i];
    const s = first !== -1 && i >= first ? signal[i - first] : null;
    return m === null || s === null || s === undefined ? 0 : m >= s ? 1 : -1;
  });
}

/** Parabolic SAR trend per session close (computed on each prefix, so no look-ahead). */
function sarDirections(days: ReadonlyArray<{ o: number; h: number; l: number; c: number }>): Array<0 | 1 | -1> {
  const bars: Bar[] = days.map((d) => [0, d.o, d.h, d.l, d.c, 0]);
  return days.map((_, i) => {
    const s = parabolicSar(bars.slice(0, i + 1));
    return s ? (s.trend === "up" ? 1 : -1) : 0;
  });
}

/** Stats for the trades entered in [from, to], with the equity curve restarted at the capital. */
function halfStats(label: string, trades: FuturesTrade[], equity: EquityPoint[], capital: number, from: string, to: string): SplitHalf {
  const t = trades.filter((x) => x.entryDate >= from && x.entryDate <= to);
  const pts = equity.filter((p) => p.date >= from && p.date <= to);
  const before = equity.filter((p) => p.date < from);
  const base = before.length ? before[before.length - 1].pnl : 0;
  const eq = withDrawdown(pts.map((p) => ({ date: p.date, pnl: p.pnl - base, equity: capital + p.pnl - base, inTrade: p.inTrade })));
  return { label, from, to, stats: computeStats(t, eq, capital) };
}

export function runFuturesBacktest(series: Series, cfg: FuturesBacktestConfig): FuturesBacktestResult {
  const broker = BROKER_PRESETS.find((b) => b.id === cfg.brokerId) ?? BROKER_PRESETS[0];
  const lots = Math.max(1, Math.round(cfg.lots));
  const slip = Math.max(0, cfg.slippagePct) / 100;
  const stopFrac = fin(cfg.stopPct) && cfg.stopPct > 0 ? cfg.stopPct / 100 : null;
  const targetFrac = fin(cfg.targetPct) && cfg.targetPct > 0 ? cfg.targetPct / 100 : null;
  const maxRev = fin(cfg.maxReversals) && cfg.maxReversals >= 0 ? Math.floor(cfg.maxReversals) : null;
  const trades: FuturesTrade[] = [];
  const days = groupDays(series.bars);
  // Indicators read the underlying's daily bars (with warm-up history) when the data has them, so the trend
  // filter and the daily strategies signal from the first day and ignore the price jumps at futures rolls.
  const sigDays: ReadonlyArray<{ date: string; o: number; h: number; l: number; c: number }> = series.signalDays ?? days;
  const directions = (kind: "sar" | "macd") => (kind === "sar" ? sarDirections(sigDays) : macdDirections(sigDays.map((d) => d.c)));
  /** Direction from the last signal day on (inclusive) or before (exclusive) `date`; 0 when none. */
  const asOf = (dirs: ReadonlyArray<0 | 1 | -1>, date: string, inclusive: boolean): 0 | 1 | -1 => {
    let lo = 0;
    let hi = sigDays.length - 1;
    let at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const d = sigDays[mid].date;
      if (d < date || (inclusive && d === date)) {
        at = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return at === -1 ? 0 : dirs[at];
  };
  const trend = cfg.trendFilter === "none" ? null : directions(cfg.trendFilter);

  // OI confirmation: rising OI on the same contract, read from completed bars only.
  const all = series.bars;
  const oiUsable = all.some((b) => b.oi !== null);
  const oiOn = cfg.oiFilter !== "none" && oiUsable;
  const minRise = 1 + Math.max(0, fin(cfg.oiMinPct) ? cfg.oiMinPct : 0) / 100;
  const lastIdxBefore = new Map<string, number>(); // date -> index of the previous session's last bar
  {
    let prevLast = -1;
    for (let k = 0; k < all.length; k++) {
      if (k > 0 && all[k].date !== all[k - 1].date) prevLast = k - 1;
      if (!lastIdxBefore.has(all[k].date)) lastIdxBefore.set(all[k].date, prevLast);
    }
  }
  const rising = (now: SeriesBar | undefined, ref: SeriesBar | undefined) =>
    !!now && !!ref && now.seg === ref.seg && now.oi !== null && ref.oi !== null && now.oi > ref.oi * minRise;
  /** May an intraday entry on bar `b` go ahead under the OI filter? */
  const oiOkAt = (b: SeriesBar) => {
    if (!oiOn) return true;
    const now = all[b.idx - 1];
    if (!now) return false;
    const ref = cfg.oiFilter === "recent" ? all[now.idx - OI_LOOKBACK_BARS] : all[lastIdxBefore.get(now.date) ?? -1];
    return rising(now, ref);
  };
  let realised = 0;
  let pos: Open | null = null;
  const equityRaw: Array<Omit<EquityPoint, "drawdown" | "drawdownPct">> = [];

  /** May a new position open in `dir`, given long-only and the trend as of `date`? */
  const allowed = (dir: 1 | -1, date: string, inclusive: boolean) => {
    if (cfg.longOnly && dir === -1) return false;
    if (!trend) return true;
    return asOf(trend, date, inclusive) === dir;
  };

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
      reason: note === "session" || note === "time" ? "time" : note === "roll" ? "expiry" : note === "end" ? "end" : note === "target" ? "target" : "stop",
      mae: p.mae,
      mfe: p.mfe,
      modelFills: 0,
      side: p.dir === 1 ? "LONG" : "SHORT",
      exitNote: note,
    });
  };

  /** Stop / target on bar `b` (stop first when both are reached). True when the position was closed. */
  const checkExits = (b: { t: number; date: string; o: number; h: number; l: number }): boolean => {
    const p = pos as Open | null;
    if (!p || (stopFrac === null && targetFrac === null)) return false;
    const stop = stopFrac === null ? null : p.entry * (1 - p.dir * stopFrac);
    const target = targetFrac === null ? null : p.entry * (1 + p.dir * targetFrac);
    if (stop !== null && (p.dir === 1 ? b.l <= stop : b.h >= stop)) {
      close(p.dir === 1 ? Math.min(b.o, stop) : Math.max(b.o, stop), b, "stop");
      return true;
    }
    if (target !== null && (p.dir === 1 ? b.h >= target : b.l <= target)) {
      close(p.dir === 1 ? Math.max(b.o, target) : Math.min(b.o, target), b, "target");
      return true;
    }
    return false;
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
      // The trend filter reads completed sessions only.
      const can = (dir: 1 | -1, b: SeriesBar) => allowed(dir, d.date, false) && oiOkAt(b);
      let dayDone = false;
      if (cfg.strategy === "dual-thrust" && i >= cfg.lookback) {
        const w = days.slice(i - cfg.lookback, i);
        const range = Math.max(Math.max(...w.map((x) => x.h)) - Math.min(...w.map((x) => x.c)), Math.max(...w.map((x) => x.c)) - Math.min(...w.map((x) => x.l)));
        const buy = d.o + cfg.k1 * range;
        const sell = d.o - cfg.k2 * range;
        let reversals = 0;
        if (range > 0) {
          for (const b of tradeBars) {
            const held = pos as Open | null;
            if (held && held.t < b.t && checkExits(b)) dayDone = true;
            if (!dayDone) {
              const hitBuy = b.h >= buy;
              const hitSell = b.l <= sell;
              const order: Array<1 | -1> = hitBuy && hitSell ? (Math.abs(b.o - buy) <= Math.abs(b.o - sell) ? [1, -1] : [-1, 1]) : hitBuy ? [1] : hitSell ? [-1] : [];
              for (const dir of order) {
                const cur = pos as Open | null;
                if (cur?.dir === dir) continue;
                const px = dir === 1 ? Math.max(b.o, buy) : Math.min(b.o, sell);
                if (cur) {
                  const capped = maxRev !== null && reversals >= maxRev;
                  if (capped || !can(dir, b)) {
                    close(px, b, "opposite");
                    if (capped) {
                      dayDone = true;
                      break;
                    }
                    continue;
                  }
                  close(px, b, "reverse");
                  reversals += 1;
                }
                if (can(dir, b)) open(dir, px, b);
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
              // Percentage stop / target first, then the range stop.
              if (!(cur.t < b.t && checkExits(b))) {
                if (cur.dir === 1 && b.l <= lo) close(Math.min(b.o, lo), b, "stop");
                else if (cur.dir === -1 && b.h >= hi) close(Math.max(b.o, hi), b, "stop");
              }
            } else if (!traded) {
              if (b.h > hi && can(1, b)) {
                open(1, Math.max(b.o, hi), b);
                traded = true;
              } else if (b.l < lo && can(-1, b)) {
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
  } else if (getRule(cfg.strategy)) {
    const rule = getRule(cfg.strategy)!;
    const rb: RuleBar[] = days.map((d) => {
      const lastBar = d.bars[d.bars.length - 1];
      return { date: d.date, o: d.o, h: d.h, l: d.l, c: d.c, oi: lastBar.oi, seg: lastBar.seg };
    });
    let pendingEntry: RuleSignal | null = null;
    let pendingExit: string | null = null;
    for (let i = 0; i < days.length; i++) {
      const d = days[i];
      const first = d.bars[0];
      const p = pos as Open | null;
      if (p && first.seg !== p.seg) {
        // Roll at both closes on the previous expiry day; the rule's levels move by the price gap.
        const prevDay = days[i - 1];
        const rollIn = series.segments[first.seg]?.rollInClose ?? first.o;
        const gap = rollIn - prevDay.c;
        const keep = { dir: p.dir, stopPx: p.stopPx, targetPx: p.targetPx, maxHold: p.maxHold, held: p.held };
        const at = { t: prevDay.bars[prevDay.bars.length - 1].t, date: prevDay.date };
        close(prevDay.c, at, "roll");
        open(keep.dir, rollIn, { ...at, seg: first.seg });
        const np = pos as Open | null;
        if (np) {
          np.stopPx = keep.stopPx === undefined ? undefined : keep.stopPx + gap;
          np.targetPx = keep.targetPx === null || keep.targetPx === undefined ? keep.targetPx : keep.targetPx + gap;
          np.maxHold = keep.maxHold;
          np.held = keep.held;
        }
      }
      const cur = pos as Open | null;
      if (cur && pendingExit) close(first.o, first, "signal");
      else if (!cur && pendingEntry) {
        const sig: RuleSignal = pendingEntry;
        open(sig.dir, first.o, first);
        const np = pos as Open | null;
        if (np) {
          np.stopPx = sig.stop;
          np.targetPx = sig.target;
          np.maxHold = sig.maxHold;
          np.held = 0;
        }
      }
      pendingEntry = null;
      pendingExit = null;
      // Stop (first) and target against today's range, then the hold limit at the close.
      const h = pos as Open | null;
      if (h) {
        const stop = h.stopPx;
        const tgt = h.targetPx;
        if (stop !== undefined && (h.dir === 1 ? d.l <= stop : d.h >= stop)) close(h.dir === 1 ? Math.min(d.o, stop) : Math.max(d.o, stop), first, "stop");
        else if (tgt !== null && tgt !== undefined && (h.dir === 1 ? d.h >= tgt : d.l <= tgt)) close(h.dir === 1 ? Math.max(d.o, tgt) : Math.min(d.o, tgt), first, "target");
        else {
          h.held = (h.held ?? 0) + 1;
          if (h.maxHold !== undefined && h.held >= h.maxHold) close(d.c, { t: d.bars[d.bars.length - 1].t, date: d.date }, "time");
        }
      }
      record(d);
      // Signals at today's close for the next open.
      const open2 = pos as Open | null;
      if (open2) pendingExit = rule.exit(rb, i, open2.dir);
      else {
        const sig = rule.entry(rb, i);
        const oiOk = !oiOn || rising(d.bars[d.bars.length - 1], all[lastIdxBefore.get(d.date) ?? -1]);
        if (sig && allowed(sig.dir, d.date, true) && oiOk) pendingEntry = sig;
      }
    }
    const last = days[days.length - 1];
    if (pos && last) {
      close(last.c, { t: last.bars[last.bars.length - 1].t, date: last.date }, "end");
      equityRaw[equityRaw.length - 1] = { ...equityRaw[equityRaw.length - 1], equity: cfg.capital + realised, pnl: realised };
    }
  } else {
    // Daily signals: computed on the close, acted on at the next session's open.
    const own = directions(cfg.strategy === "sar" ? "sar" : "macd");
    let wanted: 0 | 1 | -1 = 0;
    /** Direction stopped out or taken profit in; not re-entered until the signal changes. */
    let blocked: 0 | 1 | -1 = 0;
    /** The signal day's closing OI rose (daily bars: one bar per day). */
    let entryOiOk = !oiOn;
    for (let i = 0; i < days.length; i++) {
      const d = days[i];
      const first = d.bars[0];
      // Roll an open position into the new contract at both closes on the previous expiry day.
      const p = pos as Open | null;
      if (p && first.seg !== p.seg) {
        const prevDay = days[i - 1];
        const rollIn = series.segments[first.seg]?.rollInClose ?? first.o;
        const dir = p.dir;
        const at = { t: prevDay.bars[prevDay.bars.length - 1].t, date: prevDay.date };
        close(prevDay.c, at, "roll");
        open(dir, rollIn, { ...at, seg: first.seg });
      }
      if (blocked !== 0 && wanted !== blocked) blocked = 0;
      let target: 0 | 1 | -1 = wanted === blocked ? 0 : wanted;
      const cur = pos as Open | null;
      // OI gates new entries only; a position already on the signalled side is kept.
      if (target !== 0 && target !== (cur?.dir ?? 0) && !entryOiOk) target = 0;
      if (target !== (cur?.dir ?? 0)) {
        if (cur) close(first.o, first, "signal");
        if (target !== 0) open(target, first.o, first);
      }
      // Stop / target against today's range (the open fill came first).
      const held = pos as Open | null;
      if (held && checkExits({ t: first.t, date: d.date, o: d.o, h: d.h, l: d.l })) blocked = held.dir;
      record(d);
      // Signal for tomorrow from today's close.
      const dir = asOf(own, d.date, true);
      wanted = dir !== 0 && allowed(dir, d.date, true) ? dir : 0;
      if (oiOn) {
        const today = d.bars[d.bars.length - 1];
        entryOiOk = rising(today, all[lastIdxBefore.get(d.date) ?? -1]);
      }
    }
    const last = days[days.length - 1];
    if (pos && last) {
      close(last.c, { t: last.bars[last.bars.length - 1].t, date: last.date }, "end");
      equityRaw[equityRaw.length - 1] = { ...equityRaw[equityRaw.length - 1], equity: cfg.capital + realised, pnl: realised };
    }
  }

  const equity = withDrawdown(equityRaw);
  let split: FuturesBacktestResult["split"] = null;
  if (days.length >= 6) {
    const cut = Math.floor((days.length * 2) / 3);
    split = {
      first: halfStats("First two-thirds", trades, equity, cfg.capital, days[0].date, days[cut - 1].date),
      last: halfStats("Last third", trades, equity, cfg.capital, days[cut].date, days[days.length - 1].date),
    };
  }
  return {
    trades,
    equity,
    stats: computeStats(trades, equity, cfg.capital),
    days: days.length,
    from: days[0]?.date ?? null,
    to: days[days.length - 1]?.date ?? null,
    split,
    oiFilter: cfg.oiFilter === "none" ? "off" : oiUsable ? "applied" : "unavailable",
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
