/**
 * Candidate signals on a weekly horizon. Research only.
 *
 *   npm run swing:import                     # rates + CFTC positioning
 *   RESEARCH_PAIRS=1 npm run backtest:swing  # Dukascopy daily candles
 *
 * Rules fixed before looking at results (no parameters tuned):
 * - Each Monday a direction per pair from information already public; entry
 *   at Monday's daily open, exit at the next Monday's open.
 * - Carry: long the higher-rate currency when the 3-month rate gap is
 *   ≥ 0.25 pp. Monthly rates count from two months after their month (when
 *   they are published); daily ones from the next day.
 * - COT contrarian: leveraged funds' net position ÷ open interest in the
 *   currency future, as a z-score over the trailing 156 weeks (≥ 104).
 *   z ≥ +1.5 → short the currency; z ≤ −1.5 → long; else flat. A report
 *   (as of Tuesday) counts from the following Monday.
 * - Momentum: the sign of the pair's 12-week change.
 * - Carry + momentum: only when both agree.
 * - Costs: the real spread (Dukascopy) + slippage + commission whenever a
 *   position opens or flips. Swap: the rate gap paid or earned daily, minus a
 *   1 pp/year broker markup, on every open week.
 * - Unit: return ÷ (daily ATR20 × √5), about one week's normal move.
 *   Significance from the weekly portfolio average (pairs move together).
 *
 * Research weeks: 2018-01-01 → the holdout, and the development period after
 * it. The holdout itself stays locked.
 */
import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { candleTime } from '../src/lib/liveData.js';
import { fetchDukascopyHistory } from '../src/lib/dukascopy.js';
import { PAIRS, pipSize, RESEARCH_PAIRS } from '../src/lib/market.js';
import type { PairCode } from '../src/lib/model.js';
import { COMMISSION_PIPS, EXECUTION_COST_PIPS, SLIPPAGE_PIPS } from '../src/lib/risk.js';
import { atr, type Candle } from '../src/lib/technical.js';
import { carrySide, foreign, pairDirection as pairDir, rateAt, swapPips, type RateBook } from '../src/lib/carry.js';

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const to = new Date('2026-10-17T00:00:00Z');
const holdoutFrom = new Date('2024-10-17T00:00:00Z');
const holdoutTo = new Date('2025-04-17T00:00:00Z');
const researchFrom = new Date(process.env.SWING_FROM ?? '2018-01-01T00:00:00Z');
/** Matches the cached Dukascopy daily file (2018-01-01 minus 300 days of warm-up). */
const dailyFrom = new Date('2017-03-07T00:00:00Z');
const pairs = process.env.RESEARCH_PAIRS === '1' ? [...PAIRS, ...RESEARCH_PAIRS] : PAIRS;

const COT_Z = 1.5;
const COT_WEEKS = 156;
const COT_MIN_WEEKS = 104;
const MOMENTUM_WEEKS = 12;

interface Cot {
  currency: string;
  date: string;
  openInterest: number;
  levLong: number;
  levShort: number;
}

const inResearch = (t: number) =>
  t >= researchFrom.getTime() && t < to.getTime() - WEEK && !(t >= holdoutFrom.getTime() - WEEK && t < holdoutTo.getTime());





function cotSignal(cot: Cot[], ccy: string, t: number): number {
  // A Tuesday report is released on Friday; usable from the next Monday.
  const known = cot.filter((r) => r.currency === ccy && Date.parse(r.date) + 6 * DAY <= t).slice(-COT_WEEKS);
  if (known.length < COT_MIN_WEEKS) return 0;
  const nets = known.map((r) => (r.levLong - r.levShort) / r.openInterest);
  const mean = nets.reduce((a, b) => a + b, 0) / nets.length;
  const sd = Math.sqrt(nets.reduce((a, b) => a + (b - mean) ** 2, 0) / (nets.length - 1));
  const z = sd > 0 ? (nets[nets.length - 1] - mean) / sd : 0;
  return z >= COT_Z ? -1 : z <= -COT_Z ? 1 : 0;
}

/** Index of the first daily candle at or after `t`. */
function firstFrom(daily: Candle[], t: number) {
  let lo = 0;
  let hi = daily.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candleTime(daily[mid]) < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

interface Position {
  pair: PairCode;
  week: number;
  dir: number;
  /** All in weekly units (daily ATR × √5). */
  price: number;
  swap: number;
  cost: number;
  net: number;
}

type Rule = (pair: PairCode, t: number) => number;

function run(rule: Rule, daily: Record<string, Candle[]>, rates: RateBook) {
  const positions: Position[] = [];
  for (const pair of pairs) {
    const candles = daily[pair];
    if (!candles) continue;
    const pip = pipSize(pair);
    const { ccy } = foreign(pair);
    let prevDir = 0;
    // Mondays 00:00 UTC.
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
      const unitPips = (a / pip) * Math.sqrt(5);
      const entry = candles[i].open;
      const exit = candles[j].open;
      const pricePips = (dir * (exit - entry)) / pip;
      // Swap on the foreign-currency leg, minus the broker's markup.
      const rf = rateAt(rates, ccy, t);
      const ru = rateAt(rates, 'USD', t);
      const swap = swapPips(pair, dir, entry, rf, ru);
      const spread = candles[i].spread;
      const cost =
        dir !== prevDir
          ? spread != null
            ? spread / pip + SLIPPAGE_PIPS + COMMISSION_PIPS
            : EXECUTION_COST_PIPS[pair]
          : 0;
      prevDir = dir;
      positions.push({
        pair,
        week: t,
        dir,
        price: pricePips / unitPips,
        swap: swap / unitPips,
        cost: cost / unitPips,
        net: (pricePips + swap - cost) / unitPips,
      });
    }
  }
  return positions;
}

// ---- Reporting -------------------------------------------------------------------

const f = (n: number, d = 2) => (Number.isFinite(n) ? (n > 0 ? '+' : '') + n.toFixed(d) : '—');

function weekly(positions: Position[], value: (p: Position) => number) {
  const by = new Map<number, number[]>();
  for (const p of positions) by.set(p.week, [...(by.get(p.week) ?? []), value(p)]);
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([week, vs]) => ({ week, r: vs.reduce((a, b) => a + b, 0) / vs.length }));
}

function report(name: string, positions: Position[]) {
  const weeks = weekly(positions, (p) => p.net);
  const rs = weeks.map((w) => w.r);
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
  const avg = (k: keyof Position) => positions.reduce((a, p) => a + (p[k] as number), 0) / positions.length;
  console.log(`■ ${name}`);
  console.log(
    `  ${positions.length} pair-weeks over ${n} weeks · ${f(avg('net'))} per position (price ${f(avg('price'))}, swap ${f(avg('swap'))}, cost ${f(-avg('cost'))})`
  );
  console.log(
    `  Weekly portfolio: ${f(mean, 3)} · Sharpe ${f((mean / sd) * Math.sqrt(52))} · t ${f(mean / (sd / Math.sqrt(n)), 1)} · up weeks ${Math.round((rs.filter((r) => r > 0).length / n) * 100)}% · max DD ${dd.toFixed(1)}`
  );
  const years = [...new Set(weeks.map((w) => new Date(w.week).getUTCFullYear()))];
  console.log(
    `  By year: ${years.map((y) => `${y} ${f(weeks.filter((w) => new Date(w.week).getUTCFullYear() === y).reduce((a, w) => a + w.r, 0), 1)}`).join(' | ')}`
  );
  console.log(
    `  By pair: ${pairs.map((p) => { const ps = positions.filter((x) => x.pair === p); return `${p} ${ps.length} ${f(ps.reduce((a, x) => a + x.net, 0) / (ps.length || 1))}`; }).join(' · ')}\n`
  );
}

async function main() {
  const rates = JSON.parse(await readFile(resolve(process.cwd(), '.cache/swing/rates.json'), 'utf8')) as RateBook;
  const cot = JSON.parse(await readFile(resolve(process.cwd(), '.cache/swing/cot.json'), 'utf8')) as Cot[];
  const daily: Record<string, Candle[]> = {};
  for (const p of pairs) daily[p] = await fetchDukascopyHistory(p, 'DAILY', dailyFrom, to);

  const momentum: Rule = (pair, t) => {
    const c = daily[pair];
    const now = firstFrom(c, t) - 1;
    const then = firstFrom(c, t - MOMENTUM_WEEKS * WEEK) - 1;
    if (now < 1 || then < 0) return 0;
    return Math.sign(c[now].close - c[then].close);
  };
  const carry: Rule = (pair, t) => carrySide(rates, pair, t);
  const cotRule: Rule = (pair, t) => pairDir(pair, cotSignal(cot, foreign(pair).ccy, t));
  const carryMomentum: Rule = (pair, t) => {
    const c = carry(pair, t);
    return c !== 0 && c === momentum(pair, t) ? c : 0;
  };

  console.log(
    `Swing research · weekly · ${pairs.join(', ')} · research weeks ${researchFrom.toISOString().slice(0, 10)} → ${to.toISOString().slice(0, 10)}, holdout ${holdoutFrom.toISOString().slice(0, 10)} → ${holdoutTo.toISOString().slice(0, 10)} locked\n` +
      'Units: one week\'s normal move (daily ATR × √5). t above ~2 is unlikely to be luck.\n'
  );
  report('Carry (long the higher-rate currency)', run(carry, daily, rates));
  report('Positioning, contrarian (CFTC leveraged funds, |z| ≥ 1.5)', run(cotRule, daily, rates));
  report('Momentum (12-week direction)', run(momentum, daily, rates));
  report('Carry + momentum (both agree)', run(carryMomentum, daily, rates));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
