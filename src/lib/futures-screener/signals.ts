/**
 * Futures signals (pure): Dual Thrust and opening-range levels, Parabolic SAR, MACD, RSI and
 * Bollinger Bands, computed from the candles of /api/x/futures-signals plus today's live bar from the
 * futures snapshot. Ideas from je-suis-tm/quant-trading (Apache-2.0), rewritten for NSE futures.
 *
 * Today's bar is still forming, so a SAR flip or MACD cross seen during the session is provisional
 * until the close. No I/O, never throws: missing data gives null.
 */

/** [epochSec, open, high, low, close, volume], ascending. */
export type Bar = [number, number, number, number, number, number];

export interface SignalSettings {
  /** Dual Thrust: buy trigger = today's open + k1 × range. */
  k1: number;
  /** Dual Thrust: sell trigger = today's open − k2 × range. */
  k2: number;
  /** Dual Thrust: sessions in the range (1–5). */
  lookback: number;
  /** Opening range length from 09:15 IST: 15, 30, 45 or 60 minutes. */
  orMinutes: 15 | 30 | 45 | 60;
}

export const DEFAULT_SIGNAL_SETTINGS: SignalSettings = { k1: 0.5, k2: 0.5, lookback: 1, orMinutes: 15 };
export const OR_CHOICES = [15, 30, 45, 60] as const;

export const RSI_OVERSOLD = 30;
export const RSI_OVERBOUGHT = 70;

const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const last = <T>(a: readonly T[]): T | undefined => a[a.length - 1];

/** Clamp untrusted settings (saved in the browser) to the supported ranges. */
export function normaliseSettings(s: Partial<SignalSettings> | null | undefined): SignalSettings {
  const clamp = (v: unknown, lo: number, hi: number, d: number) => (fin(v) ? Math.min(hi, Math.max(lo, v)) : d);
  const or = OR_CHOICES.find((m) => m === s?.orMinutes) ?? DEFAULT_SIGNAL_SETTINGS.orMinutes;
  return {
    k1: clamp(s?.k1, 0.1, 2, DEFAULT_SIGNAL_SETTINGS.k1),
    k2: clamp(s?.k2, 0.1, 2, DEFAULT_SIGNAL_SETTINGS.k2),
    lookback: Math.round(clamp(s?.lookback, 1, 5, DEFAULT_SIGNAL_SETTINGS.lookback)),
    orMinutes: or,
  };
}

// ── Indicators ──

/** Exponential moving average series (seeded with the SMA of the first n values); null before n values. */
export function emaSeries(values: readonly number[], n: number): Array<number | null> {
  const out: Array<number | null> = [];
  if (n < 1) return values.map(() => null);
  const k = 2 / (n + 1);
  let prev: number | null = null;
  let sum = 0;
  values.forEach((v, i) => {
    if (prev === null) {
      sum += v;
      if (i === n - 1) prev = sum / n;
      out.push(prev);
    } else {
      prev = v * k + prev * (1 - k);
      out.push(prev);
    }
  });
  return out;
}

/** Wilder RSI of the last value, or null with fewer than n + 1 closes. */
export function rsi(closes: readonly number[], n = 14): number | null {
  if (closes.length < n + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

export type Direction = "bull" | "bear";

export interface MacdResult {
  macd: number;
  signal: number;
  hist: number;
  state: Direction;
  /** Set when the MACD line crossed the signal line on the last bar. */
  cross: Direction | null;
}

export function macd(closes: readonly number[], fast = 12, slow = 26, sig = 9): MacdResult | null {
  const f = emaSeries(closes, fast);
  const s = emaSeries(closes, slow);
  const line: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    const a = f[i];
    const b = s[i];
    if (a !== null && b !== null) line.push(a - b);
  }
  const signal = emaSeries(line, sig);
  const m = last(line);
  const sg = last(signal);
  if (m === undefined || sg === undefined || sg === null) return null;
  const hist = m - sg;
  const state: Direction = hist >= 0 ? "bull" : "bear";
  const pm = line[line.length - 2];
  const ps = signal[signal.length - 2];
  let cross: Direction | null = null;
  if (pm !== undefined && ps !== null && ps !== undefined) {
    const prevHist = pm - ps;
    if (prevHist < 0 && hist >= 0) cross = "bull";
    else if (prevHist >= 0 && hist < 0) cross = "bear";
  }
  return { macd: m, signal: sg, hist, state, cross };
}

export interface BollingerResult {
  mid: number;
  upper: number;
  lower: number;
  /** Where the last close sits: 0 = lower band, 1 = upper band (outside the bands goes below 0 / above 1). */
  pctB: number;
}

export function bollinger(closes: readonly number[], n = 20, k = 2): BollingerResult | null {
  if (closes.length < n) return null;
  const w = closes.slice(-n);
  const mid = w.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(w.reduce((a, b) => a + (b - mid) ** 2, 0) / n);
  const upper = mid + k * sd;
  const lower = mid - k * sd;
  const c = closes[closes.length - 1];
  return { mid, upper, lower, pctB: upper === lower ? 0.5 : (c - lower) / (upper - lower) };
}

export interface SarResult {
  sar: number;
  trend: "up" | "down";
  /** Set when the trend reversed on the last bar. */
  flipped: boolean;
}

/** Wilder's Parabolic SAR (step 0.02, max 0.2). Needs at least 3 bars. */
export function parabolicSar(bars: readonly Bar[], step = 0.02, max = 0.2): SarResult | null {
  if (bars.length < 3) return null;
  let up = bars[1][4] >= bars[0][4];
  let sar = up ? bars[0][3] : bars[0][2];
  let ep = up ? bars[1][2] : bars[1][3];
  let af = step;
  let flipped = false;
  for (let i = 1; i < bars.length; i++) {
    const [, , h, l] = bars[i];
    const [, , ph, pl] = bars[i - 1];
    flipped = false;
    sar = sar + af * (ep - sar);
    if (up) {
      sar = Math.min(sar, pl, i > 1 ? bars[i - 2][3] : pl);
      if (l < sar) {
        up = false;
        flipped = true;
        sar = ep;
        ep = l;
        af = step;
      } else if (h > ep) {
        ep = h;
        af = Math.min(af + step, max);
      }
    } else {
      sar = Math.max(sar, ph, i > 1 ? bars[i - 2][2] : ph);
      if (h > sar) {
        up = true;
        flipped = true;
        sar = ep;
        ep = h;
        af = step;
      } else if (l < ep) {
        ep = l;
        af = Math.min(af + step, max);
      }
    }
  }
  return { sar, trend: up ? "up" : "down", flipped };
}

// ── Levels ──

export interface DualThrustLevels {
  range: number;
  buy: number;
  sell: number;
}

/**
 * Dual Thrust: range = max(HH − LC, HC − LL) over the last `lookback` completed sessions; triggers sit
 * k1 × range above and k2 × range below today's open.
 */
export function dualThrust(daily: readonly Bar[], open: number | null, k1: number, k2: number, lookback: number): DualThrustLevels | null {
  if (!fin(open) || open <= 0 || daily.length < lookback || lookback < 1) return null;
  const w = daily.slice(-lookback);
  const hh = Math.max(...w.map((b) => b[2]));
  const ll = Math.min(...w.map((b) => b[3]));
  const hc = Math.max(...w.map((b) => b[4]));
  const lc = Math.min(...w.map((b) => b[4]));
  const range = Math.max(hh - lc, hc - ll);
  if (!(range > 0)) return null;
  return { range, buy: open + k1 * range, sell: open - k2 * range };
}

export interface OpeningRange {
  high: number;
  low: number;
  /** False while the window is still running. */
  complete: boolean;
}

/** High and low of the first `minutes` of the session from 15-minute bars (09:15 first). */
export function openingRange(bars: readonly Bar[], minutes: number, nowIstMinutes: number): OpeningRange | null {
  const n = Math.max(1, Math.round(minutes / 15));
  const w = bars.slice(0, n);
  if (w.length === 0) return null;
  const complete = w.length === n && nowIstMinutes >= 9 * 60 + 15 + minutes;
  return { high: Math.max(...w.map((b) => b[2])), low: Math.min(...w.map((b) => b[3])), complete };
}

export type LevelState = "above" | "below" | "inside";

export function levelState(price: number | null, upper: number | null, lower: number | null): LevelState | null {
  if (!fin(price) || !fin(upper) || !fin(lower)) return null;
  if (price > upper) return "above";
  if (price < lower) return "below";
  return "inside";
}

// ── Rows ──

export interface SignalCandlesDTO {
  asOf?: number;
  skipped?: number;
  rows?: Array<{ symbol?: string; kind?: string; token?: string; expiry?: string; daily?: Bar[]; opening?: Bar[] }>;
}

/** Live near-month bar for a symbol (from the futures snapshot). */
export interface LiveBar {
  ltp: number | null;
  chgPct: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  volume: number | null;
}

export type OrState = LevelState | "forming";

export interface SignalRow {
  symbol: string;
  kind: "INDEX" | "STOCK";
  expiry: string;
  ltp: number | null;
  chgPct: number | null;
  dtBuy: number | null;
  dtSell: number | null;
  dtState: LevelState | null;
  orHigh: number | null;
  orLow: number | null;
  orState: OrState | null;
  sarTrend: "up" | "down" | null;
  sarFlip: boolean;
  macdState: Direction | null;
  macdCross: Direction | null;
  rsi: number | null;
  pctB: number | null;
}

const validBar = (b: unknown): b is Bar => Array.isArray(b) && b.length >= 5 && b.slice(0, 5).every(fin) && (b[4] as number) > 0;

export function buildSignalRows(
  data: SignalCandlesDTO | null | undefined,
  live: ReadonlyMap<string, LiveBar>,
  settings: SignalSettings,
  nowIstMinutes: number,
  nowSec: number = Math.floor(Date.now() / 1000),
): SignalRow[] {
  const out: SignalRow[] = [];
  for (const r of data?.rows ?? []) {
    const symbol = String(r.symbol ?? "").toUpperCase();
    const daily = (r.daily ?? []).filter(validBar);
    if (!symbol || daily.length === 0) continue;
    const lv = live.get(symbol);
    const ltp = lv?.ltp ?? null;
    // Today's forming bar, when the snapshot has it, so indicators read the live price.
    const bars: Bar[] =
      fin(ltp) && fin(lv?.open) && fin(lv?.high) && fin(lv?.low)
        ? [...daily, [nowSec, lv!.open!, Math.max(lv!.high!, ltp), Math.min(lv!.low!, ltp), ltp, lv?.volume ?? 0]]
        : daily;
    const closes = bars.map((b) => b[4]);
    const dt = dualThrust(daily, lv?.open ?? null, settings.k1, settings.k2, settings.lookback);
    const or = openingRange((r.opening ?? []).filter(validBar), settings.orMinutes, nowIstMinutes);
    const sar = parabolicSar(bars);
    const m = macd(closes);
    const bb = bollinger(closes);
    out.push({
      symbol,
      kind: r.kind === "FUTIDX" ? "INDEX" : "STOCK",
      expiry: String(r.expiry ?? ""),
      ltp,
      chgPct: lv?.chgPct ?? null,
      dtBuy: dt?.buy ?? null,
      dtSell: dt?.sell ?? null,
      dtState: dt ? levelState(ltp, dt.buy, dt.sell) : null,
      orHigh: or?.high ?? null,
      orLow: or?.low ?? null,
      orState: or ? (or.complete ? levelState(ltp, or.high, or.low) : "forming") : null,
      sarTrend: sar?.trend ?? null,
      sarFlip: sar?.flipped ?? false,
      macdState: m?.state ?? null,
      macdCross: m?.cross ?? null,
      rsi: rsi(closes),
      pctB: bb?.pctB ?? null,
    });
  }
  return out;
}

// ── Presets and sorting ──

export type SignalPresetId =
  | "dt-long"
  | "dt-short"
  | "or-up"
  | "or-down"
  | "sar-flip"
  | "macd-cross"
  | "rsi-oversold"
  | "rsi-overbought"
  | "outside-bands";

export interface SignalPreset {
  id: SignalPresetId;
  label: string;
  hint: string;
  tone: "bullish" | "bearish" | "info" | "warning";
  match: (r: SignalRow) => boolean;
}

export const SIGNAL_PRESETS: readonly SignalPreset[] = [
  { id: "dt-long", label: "Dual Thrust long", hint: "Price above today's Dual Thrust buy trigger", tone: "bullish", match: (r) => r.dtState === "above" },
  { id: "dt-short", label: "Dual Thrust short", hint: "Price below today's Dual Thrust sell trigger", tone: "bearish", match: (r) => r.dtState === "below" },
  { id: "or-up", label: "Range breakout", hint: "Price above the opening-range high", tone: "bullish", match: (r) => r.orState === "above" },
  { id: "or-down", label: "Range breakdown", hint: "Price below the opening-range low", tone: "bearish", match: (r) => r.orState === "below" },
  { id: "sar-flip", label: "SAR flip", hint: "Parabolic SAR reversed today (provisional until the close)", tone: "info", match: (r) => r.sarFlip },
  { id: "macd-cross", label: "MACD cross", hint: "MACD crossed its signal line today (provisional until the close)", tone: "info", match: (r) => r.macdCross !== null },
  { id: "rsi-oversold", label: `RSI < ${RSI_OVERSOLD}`, hint: "14-day RSI oversold", tone: "bullish", match: (r) => r.rsi !== null && r.rsi < RSI_OVERSOLD },
  { id: "rsi-overbought", label: `RSI > ${RSI_OVERBOUGHT}`, hint: "14-day RSI overbought", tone: "bearish", match: (r) => r.rsi !== null && r.rsi > RSI_OVERBOUGHT },
  { id: "outside-bands", label: "Outside bands", hint: "Price outside the 20-day, 2σ Bollinger Bands", tone: "warning", match: (r) => r.pctB !== null && (r.pctB < 0 || r.pctB > 1) },
];

export function getSignalPreset(id: string | null | undefined): SignalPreset | null {
  return SIGNAL_PRESETS.find((p) => p.id === id) ?? null;
}

export function signalCounts(rows: readonly SignalRow[]): Record<SignalPresetId, number> {
  const out = {} as Record<SignalPresetId, number>;
  for (const p of SIGNAL_PRESETS) out[p.id] = rows.filter(p.match).length;
  return out;
}

export type SignalSortKey = "symbol" | "ltp" | "chgPct" | "dtDist" | "orDist" | "rsi" | "pctB";

/** Distance from the nearer trigger as % of price: positive beyond a trigger, negative inside. */
export function triggerDistancePct(ltp: number | null, upper: number | null, lower: number | null): number | null {
  if (!fin(ltp) || !fin(upper) || !fin(lower) || ltp <= 0) return null;
  if (ltp > upper) return ((ltp - upper) / ltp) * 100;
  if (ltp < lower) return ((lower - ltp) / ltp) * 100;
  return (-Math.min(upper - ltp, ltp - lower) / ltp) * 100;
}

function sortValue(r: SignalRow, key: SignalSortKey): number | null {
  switch (key) {
    case "dtDist":
      return triggerDistancePct(r.ltp, r.dtBuy, r.dtSell);
    case "orDist":
      return r.orState === "forming" ? null : triggerDistancePct(r.ltp, r.orHigh, r.orLow);
    case "symbol":
      return null;
    default:
      return r[key];
  }
}

export function sortSignals(rows: readonly SignalRow[], key: SignalSortKey, dir: "asc" | "desc"): SignalRow[] {
  const sign = dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (key === "symbol") return sign * a.symbol.localeCompare(b.symbol);
    const x = sortValue(a, key);
    const y = sortValue(b, key);
    if (x === null && y === null) return a.symbol.localeCompare(b.symbol);
    if (x === null) return 1;
    if (y === null) return -1;
    return sign * (x - y) || a.symbol.localeCompare(b.symbol);
  });
}
