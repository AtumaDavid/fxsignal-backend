// Indicators the picks model is shown per stock, from our stored daily closes.
// Every value needs enough history; with too little it is null, and the model
// falls back to the provider's rolling 7-day / 52-week figures.

export interface Bar {
  date: string;
  close: number;
  high: number | null;
  low: number | null;
  volume: number | null;
}

export interface Indicators {
  days: number;
  ret5: number | null;
  ret20: number | null;
  ret60: number | null;
  sma20: number | null;
  sma50: number | null;
  rsi14: number | null;
  /** Average daily traded value (close × volume) over the last 20 days, ₦. */
  avgValue20: number | null;
  /** Today's volume relative to the 20-day average. */
  volRatio: number | null;
  /** Largest fall from a closing high within the stored window, %. */
  maxDrawdown: number | null;
}

const round = (v: number | null, d = 2) => (v === null || !Number.isFinite(v) ? null : Number(v.toFixed(d)));

function ret(closes: number[], n: number) {
  if (closes.length <= n) return null;
  const a = closes[closes.length - 1 - n];
  return a > 0 ? ((closes[closes.length - 1] - a) / a) * 100 : null;
}

function sma(values: number[], n: number) {
  if (values.length < n) return null;
  return values.slice(-n).reduce((s, v) => s + v, 0) / n;
}

/** Wilder's RSI over `n` periods. */
export function rsi(closes: number[], n = 14) {
  if (closes.length <= n) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d;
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

export function computeIndicators(bars: Bar[]): Indicators {
  const sorted = [...bars].sort((a, b) => a.date.localeCompare(b.date));
  const closes = sorted.map((b) => b.close);
  const values = sorted.map((b) => (b.volume ?? 0) * b.close);
  const vols = sorted.map((b) => b.volume ?? 0);
  let peak = -Infinity;
  let dd = 0;
  for (const c of closes) {
    peak = Math.max(peak, c);
    if (peak > 0) dd = Math.min(dd, ((c - peak) / peak) * 100);
  }
  const avgVol = sma(vols, 20);
  return {
    days: closes.length,
    ret5: round(ret(closes, 5)),
    ret20: round(ret(closes, 20)),
    ret60: round(ret(closes, 60)),
    sma20: round(sma(closes, 20)),
    sma50: round(sma(closes, 50)),
    rsi14: round(rsi(closes, 14), 1),
    avgValue20: closes.length >= 5 ? round(sma(values, Math.min(20, values.length)), 0) : null,
    volRatio: avgVol && avgVol > 0 ? round(vols[vols.length - 1] / avgVol) : null,
    maxDrawdown: closes.length >= 20 ? round(dd) : null,
  };
}
