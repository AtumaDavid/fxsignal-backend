/**
 * Carry, widened and stress-tested, plus value and month-end flows. Research only.
 *
 *   npm run swing:import       # rates, VIX, S&P 500, BIS real exchange rates
 *   npm run backtest:carry     # downloads Dukascopy daily candles for the crosses once
 *
 * Rules fixed before looking at results (nothing tuned):
 * - Universe: every pair of USD, EUR, JPY, GBP, AUD, CAD, NZD (21), in market
 *   quoting. All of them, so no pair is picked for how it did.
 * - Carry (from swing-research): long the higher-rate currency when the gap is
 *   ≥ 0.25 pp; Monday open to next Monday open; swap minus a 1 pp/year markup;
 *   costs when a position opens or flips. Unit: daily ATR20 × √5 (one week's
 *   normal move), so every pair carries the same risk: the portfolio average
 *   of units is the volatility-scaled (equal-risk) portfolio.
 * - Risk-off filter: no carry positions in a week whose last known VIX close
 *   is 30 or more. One threshold, the conventional one; no variants.
 * - Value: per currency, the 5-year change in the log BIS real effective
 *   exchange rate (a monthly value counts from two months after its month).
 *   On a pair, base change − quote change: ≥ +10% → short (the base got dear),
 *   ≤ −10% → long, else flat. Weekly hold, same costs.
 * - Carry + value: the two weekly portfolios averaged, half the risk each.
 * - Month-end flows (USD pairs, H1): if US stocks (S&P 500) are up for the
 *   month as of the last close before the second-to-last trading day, sell
 *   USD from 16:00 UTC that day to 15:00 UTC on the last trading day (before
 *   the London 4 pm fix); if down, buy USD. Unit: daily ATR20.
 *
 * Research weeks: 2018-01-01 → 2026-10-17 without the holdout
 * (2024-10-17 → 2025-04-17), which stays locked.
 */
import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { candleTime } from '../src/lib/liveData.js';
import { fetchDukascopyHistory } from '../src/lib/dukascopy.js';
import { pipSize } from '../src/lib/market.js';
import type { PairCode } from '../src/lib/model.js';
import { COMMISSION_PIPS, SLIPPAGE_PIPS } from '../src/lib/risk.js';
import { atr, type Candle } from '../src/lib/technical.js';
import { carrySide, crossSwapPips, legs, rateAt, type RateBook, type Series } from '../src/lib/carry.js';

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const to = new Date('2026-10-17T00:00:00Z');
const holdoutFrom = new Date('2024-10-17T00:00:00Z');
const holdoutTo = new Date('2025-04-17T00:00:00Z');
const researchFrom = new Date('2018-01-01T00:00:00Z');
const dailyFrom = new Date('2017-03-07T00:00:00Z');
const h1From = new Date('2017-12-17T00:00:00Z');

const USD_PAIRS = ['EUR/USD', 'USD/JPY', 'GBP/USD', 'AUD/USD', 'USD/CAD'] as const;
const ALL_PAIRS = [
  'EUR/USD', 'USD/JPY', 'GBP/USD', 'AUD/USD', 'USD/CAD', 'NZD/USD',
  'EUR/GBP', 'EUR/JPY', 'EUR/AUD', 'EUR/CAD', 'EUR/NZD',
  'GBP/JPY', 'GBP/AUD', 'GBP/CAD', 'GBP/NZD',
  'AUD/JPY', 'AUD/CAD', 'AUD/NZD', 'NZD/JPY', 'NZD/CAD', 'CAD/JPY',
] as PairCode[];

const VIX_LIMIT = 30;
const VALUE_MONTHS = 60;
const VALUE_GAP = 0.1;
/** Used only when a candle has no bid/ask spread. */
const FALLBACK_COST_PIPS = 3;

interface Macro {
  vix: Series;
  sp500: Series;
  reer: Record<string, Series>;
}

/**
 * HOLDOUT_ONLY=1 runs the same rules on the locked holdout weeks instead. Once,
 * after the live carry review (Admin → Research review); never to tune.
 */
const HOLDOUT_ONLY = process.env.HOLDOUT_ONLY === '1';
const inResearch = (t: number) =>
  HOLDOUT_ONLY
    ? t >= holdoutFrom.getTime() && t < holdoutTo.getTime() - WEEK
    : t >= researchFrom.getTime() && t < to.getTime() - WEEK && !(t >= holdoutFrom.getTime() - WEEK && t < holdoutTo.getTime());

function firstFrom(c: Candle[], t: number) {
  let lo = 0;
  let hi = c.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candleTime(c[mid]) < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lastKnown(series: Series, t: number, lagMs: number): number {
  let i = -1;
  for (let k = 0; k < series.length && Date.parse(series[k].date) + lagMs <= t; k += 1) i = k;
  return i;
}

const cost = (pair: PairCode, c: Candle) =>
  c.spread != null ? c.spread / pipSize(pair) + SLIPPAGE_PIPS + COMMISSION_PIPS : FALLBACK_COST_PIPS;

// ---- Weekly engine --------------------------------------------------------------

interface Position {
  pair: PairCode;
  week: number;
  net: number;
  price: number;
  swap: number;
  cost: number;
}
type Rule = (pair: PairCode, t: number) => number;

function runWeekly(pairs: readonly PairCode[], rule: Rule, daily: Record<string, Candle[]>, rates: RateBook) {
  const out: Position[] = [];
  for (const pair of pairs) {
    const candles = daily[pair];
    if (!candles?.length) continue;
    const pip = pipSize(pair);
    const { base, quote } = legs(pair);
    let prevDir = 0;
    const first = new Date(researchFrom);
    first.setUTCDate(first.getUTCDate() + ((8 - first.getUTCDay()) % 7));
    for (let t = first.getTime(); t < to.getTime() - WEEK; t += WEEK) {
      if (!inResearch(t)) {
        prevDir = 0;
        continue;
      }
      const i = firstFrom(candles, t);
      const j = firstFrom(candles, t + WEEK);
      if (i >= candles.length || j >= candles.length || candleTime(candles[i]) >= t + 5 * DAY) continue;
      const dir = rule(pair, t);
      if (dir === 0) {
        prevDir = 0;
        continue;
      }
      const a = atr(candles.slice(Math.max(0, i - 21), i).reverse(), 20);
      if (!a) continue;
      const unit = (a / pip) * Math.sqrt(5);
      const entry = candles[i].open;
      const pricePips = (dir * (candles[j].open - entry)) / pip;
      const swap = crossSwapPips(pair, dir, entry, rateAt(rates, base, t), rateAt(rates, quote, t));
      const c = dir !== prevDir ? cost(pair, candles[i]) : 0;
      prevDir = dir;
      out.push({ pair, week: t, price: pricePips / unit, swap: swap / unit, cost: c / unit, net: (pricePips + swap - c) / unit });
    }
  }
  return out;
}

// ---- Reporting --------------------------------------------------------------------

const f = (n: number, d = 2) => (Number.isFinite(n) ? (n > 0 ? '+' : '') + n.toFixed(d) : '—');

function byPeriod(positions: { week: number; net: number }[]) {
  const by = new Map<number, number[]>();
  for (const p of positions) by.set(p.week, [...(by.get(p.week) ?? []), p.net]);
  return new Map([...by.entries()].sort((a, b) => a[0] - b[0]).map(([w, vs]) => [w, vs.reduce((a, b) => a + b, 0) / vs.length]));
}

function stats(series: Map<number, number>, perYear: number) {
  const rs = [...series.values()];
  const n = rs.length;
  const mean = rs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
  let run = 0;
  let peak = 0;
  let dd = 0;
  for (const r of rs) {
    run += r;
    peak = Math.max(peak, run);
    dd = Math.max(dd, peak - run);
  }
  const years = [...new Set([...series.keys()].map((w) => new Date(w).getUTCFullYear()))];
  const yearSums = years.map((y) => [y, [...series.entries()].filter(([w]) => new Date(w).getUTCFullYear() === y).reduce((a, [, r]) => a + r, 0)] as const);
  return {
    n,
    mean,
    sharpe: (mean / sd) * Math.sqrt(perYear),
    t: mean / (sd / Math.sqrt(n)),
    up: rs.filter((r) => r > 0).length / n,
    dd,
    yearSums,
    positiveYears: `${yearSums.filter(([, s]) => s > 0).length} of ${yearSums.length}`,
  };
}

function print(name: string, series: Map<number, number>, perYear: number, extra: string[]) {
  const s = stats(series, perYear);
  console.log(`■ ${name}`);
  for (const line of extra) console.log(`  ${line}`);
  console.log(
    `  Portfolio: ${f(s.mean, 3)} per period · Sharpe ${f(s.sharpe)} · t ${f(s.t, 1)} · up ${Math.round(s.up * 100)}% · max DD ${s.dd.toFixed(1)} · positive years ${s.positiveYears}`
  );
  console.log(`  By year: ${s.yearSums.map(([y, v]) => `${y} ${f(v, 1)}`).join(' | ')}\n`);
}

function printWeekly(name: string, positions: Position[], pairs: readonly PairCode[]) {
  const avg = (k: keyof Position) => positions.reduce((a, p) => a + (p[k] as number), 0) / positions.length;
  const perPair = pairs
    .map((p) => {
      const ps = positions.filter((x) => x.pair === p);
      return ps.length ? `${p} ${f(ps.reduce((a, x) => a + x.net, 0) / ps.length)}` : null;
    })
    .filter(Boolean);
  print(name, byPeriod(positions), 52, [
    `${positions.length} pair-weeks · ${f(avg('net'))} per position (price ${f(avg('price'))}, swap ${f(avg('swap'))}, cost ${f(-avg('cost'))})`,
    `By pair: ${perPair.join(' · ')}`,
  ]);
}

// ---- Month-end flows -------------------------------------------------------------

function monthEnd(h1: Record<string, Candle[]>, daily: Record<string, Candle[]>, sp500: Series) {
  const trades: { pair: PairCode; week: number; net: number }[] = [];
  for (const pair of USD_PAIRS) {
    const candles = h1[pair];
    const pip = pipSize(pair);
    const usdBase = pair.startsWith('USD/');
    // Trading days per month (UTC dates of weekday H1 candles).
    const days = new Map<string, string[]>();
    for (const c of candles) {
      const d = new Date(candleTime(c));
      if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
      const iso = d.toISOString().slice(0, 10);
      const list = days.get(iso.slice(0, 7)) ?? [];
      if (list[list.length - 1] !== iso) list.push(iso);
      days.set(iso.slice(0, 7), list);
    }
    for (const [month, list] of days) {
      if (list.length < 5) continue;
      const prev = list[list.length - 2];
      const last = list[list.length - 1];
      const tIn = Date.parse(`${prev}T16:00:00Z`);
      const tOut = Date.parse(`${last}T15:00:00Z`);
      if (!inResearch(tIn)) continue;
      const i = firstFrom(candles, tIn);
      const j = firstFrom(candles, tOut);
      if (i >= candles.length || j >= candles.length || candleTime(candles[i]) !== tIn || candleTime(candles[j]) !== tOut) continue;
      // S&P 500 month-to-date, from closes dated before `prev`.
      const before = sp500.filter((o) => o.date < `${month}-01`);
      const inMonth = sp500.filter((o) => o.date >= `${month}-01` && o.date < prev);
      if (!before.length || !inMonth.length) continue;
      const mtd = inMonth[inMonth.length - 1].value / before[before.length - 1].value - 1;
      if (mtd === 0) continue;
      const sUsd = mtd > 0 ? -1 : 1;
      const dir = usdBase ? sUsd : -sUsd;
      const d = daily[pair];
      const k = firstFrom(d, Date.parse(`${prev}T00:00:00Z`));
      const a = atr(d.slice(Math.max(0, k - 21), k).reverse(), 20);
      if (!a) continue;
      const pips = (dir * (candles[j].open - candles[i].open)) / pip - cost(pair, candles[i]);
      trades.push({ pair, week: Date.parse(`${month}-01T00:00:00Z`), net: pips / (a / pip) });
    }
  }
  return trades;
}

// ---- Main -----------------------------------------------------------------------

async function main() {
  const dir = resolve(process.cwd(), '.cache/swing');
  const rates = JSON.parse(await readFile(resolve(dir, 'rates.json'), 'utf8')) as RateBook;
  const macro = JSON.parse(await readFile(resolve(dir, 'macro.json'), 'utf8')) as Macro;

  const daily: Record<string, Candle[]> = {};
  for (const p of ALL_PAIRS) {
    try {
      daily[p] = await fetchDukascopyHistory(p, 'DAILY', dailyFrom, to);
    } catch (error) {
      console.warn(`${p}: ${error instanceof Error ? error.message : error}`);
    }
  }
  const h1: Record<string, Candle[]> = {};
  for (const p of USD_PAIRS) h1[p] = await fetchDukascopyHistory(p as PairCode, 'H1', h1From, to);
  const pairs = ALL_PAIRS.filter((p) => daily[p]?.length);

  const carry: Rule = (pair, t) => carrySide(rates, pair, t);
  const vixAt = (t: number) => {
    const i = lastKnown(macro.vix, t, DAY);
    return i >= 0 ? macro.vix[i].value : null;
  };
  const carryCalm: Rule = (pair, t) => ((vixAt(t) ?? 0) >= VIX_LIMIT ? 0 : carry(pair, t));
  const valueChange = (ccy: string, t: number) => {
    const s = macro.reer[ccy];
    const i = s ? lastKnown(s, t, 61 * DAY) : -1;
    if (i < VALUE_MONTHS) return null;
    return Math.log(s[i].value / s[i - VALUE_MONTHS].value);
  };
  const value: Rule = (pair, t) => {
    const { base, quote } = legs(pair);
    const b = valueChange(base, t);
    const q = valueChange(quote, t);
    if (b === null || q === null) return 0;
    const d = b - q;
    return d >= VALUE_GAP ? -1 : d <= -VALUE_GAP ? 1 : 0;
  };

  if (HOLDOUT_ONLY) console.log('*** HOLDOUT RUN: the one-time final check. Record the numbers; do not change rules after this. ***\n');
  console.log(
    `Carry research · ${pairs.length} pairs · research ${researchFrom.toISOString().slice(0, 10)} → ${to.toISOString().slice(0, 10)}, holdout ${holdoutFrom.toISOString().slice(0, 10)} → ${holdoutTo.toISOString().slice(0, 10)} locked\n` +
      "Units: one period's normal move per pair (equal risk). t above ~2 is unlikely to be luck.\n"
  );
  const usd = USD_PAIRS as unknown as PairCode[];
  printWeekly('Carry, 5 USD pairs (reference: Sharpe +0.53, t +1.5)', runWeekly(usd, carry, daily, rates), usd);
  const c21 = runWeekly(pairs, carry, daily, rates);
  printWeekly(`Carry, all ${pairs.length} pairs`, c21, pairs);
  const vixWeeks = (() => {
    let n = 0;
    for (let t = researchFrom.getTime(); t < to.getTime() - WEEK; t += WEEK) if (inResearch(t) && (vixAt(t) ?? 0) >= VIX_LIMIT) n += 1;
    return n;
  })();
  console.log(`  (VIX ≥ ${VIX_LIMIT} in ${vixWeeks} research weeks)`);
  printWeekly(`Carry, all pairs, flat when VIX ≥ ${VIX_LIMIT}`, runWeekly(pairs, carryCalm, daily, rates), pairs);
  const v21 = runWeekly(pairs, value, daily, rates);
  printWeekly('Value (5-year real exchange rate, |gap| ≥ 10%)', v21, pairs);

  const cw = byPeriod(c21);
  const vw = byPeriod(v21);
  const combo = new Map<number, number>();
  for (const w of [...new Set([...cw.keys(), ...vw.keys()])].sort((a, b) => a - b)) combo.set(w, ((cw.get(w) ?? 0) + (vw.get(w) ?? 0)) / 2);
  const corr = (() => {
    const ws = [...cw.keys()].filter((w) => vw.has(w));
    const x = ws.map((w) => cw.get(w)!);
    const y = ws.map((w) => vw.get(w)!);
    const mx = x.reduce((a, b) => a + b, 0) / x.length;
    const my = y.reduce((a, b) => a + b, 0) / y.length;
    const cov = x.reduce((a, xi, k) => a + (xi - mx) * (y[k] - my), 0);
    return cov / Math.sqrt(x.reduce((a, xi) => a + (xi - mx) ** 2, 0) * y.reduce((a, yi) => a + (yi - my) ** 2, 0));
  })();
  print('Carry + value, half the risk each', combo, 52, [`Weekly correlation of the two: ${f(corr)}`]);

  const me = monthEnd(h1, daily, macro.sp500);
  print('Month-end flows (USD pairs, 16:00 UTC day −2 → 15:00 UTC last day)', byPeriod(me), 12, [
    `${me.length} pair-months · ${f(me.reduce((a, x) => a + x.net, 0) / me.length)} daily-ATR units per trade after costs`,
  ]);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
