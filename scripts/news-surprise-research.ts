/**
 * Candidate signal: post-news drift. Research only.
 *
 *   HISTORY_SOURCE=dukascopy RESEARCH_PAIRS=1 npm run backtest:news
 *
 * Past consensus forecasts are not freely available, so the surprise is read
 * from the market's own first reaction (the usual proxy): a large move in the
 * first 15 minutes means the number surprised. Question: does price keep
 * drifting the way it first reacted?
 *
 * Rules fixed before looking at results (no parameters tuned):
 * - Events: high-impact USD releases in the imported news history (NFP, CPI,
 *   GDP, retail sales, FOMC). Every pair here is a USD pair.
 * - Reaction: close of the M15 candle ending at the release → close of the
 *   M15 candle ending 15 min after it, in H1 ATRs (ATR14 of H1 closed before).
 * - Trade only if |reaction| ≥ 0.5 ATR, in the reaction's direction, filled
 *   at the reaction candle's close (real spread there + slippage).
 * - Stop: the pre-release price (the move fully retraced); 10–60 pips.
 * - Target: 2R after costs. Stop and target in the same candle = stop.
 *   Otherwise closed at the M15 close 4 hours after entry.
 * - Also reported: the raw move after entry at +1 h and +4 h (no stop or
 *   target), and t-stats on per-event averages, because one release moves
 *   all five pairs together.
 *
 * Development period only; the holdout stays locked. EXTENDED_FROM=2018-01-01
 * adds the years from that date up to the holdout as further research data
 * (the holdout itself is still skipped), reported year by year.
 */
import 'dotenv/config';
import { loadHistories, type HistorySet } from '../src/lib/backtest.js';
import { candleTime, type LiveMarketEvent } from '../src/lib/liveData.js';
import { PAIRS, pipSize, RESEARCH_PAIRS } from '../src/lib/market.js';
import type { PairCode } from '../src/lib/model.js';
import { loadNewsHistory } from '../src/lib/newsHistory.js';
import { COMMISSION_PIPS, EXECUTION_COST_PIPS, SLIPPAGE_PIPS } from '../src/lib/risk.js';
import { atr, type Candle } from '../src/lib/technical.js';

const months = Number(process.env.MONTHS ?? 24);
const holdoutMonths = Number(process.env.HOLDOUT_MONTHS ?? 6);
const to = new Date(process.env.TO ?? '2026-10-17');
to.setUTCHours(0, 0, 0, 0);
const from = new Date(to);
from.setUTCMonth(from.getUTCMonth() - months);
const devFrom = new Date(from);
devFrom.setUTCMonth(devFrom.getUTCMonth() + holdoutMonths);
const source = (['oanda', 'dukascopy'] as const).find((s) => s === process.env.HISTORY_SOURCE) ?? 'twelvedata';
const pairs = process.env.RESEARCH_PAIRS === '1' ? [...PAIRS, ...RESEARCH_PAIRS] : PAIRS;
/** Optional earlier research years; [from, devFrom) is the holdout either way. */
const extendedFrom = process.env.EXTENDED_FROM ? new Date(process.env.EXTENDED_FROM) : null;
const ranges: [Date, Date][] = [...(extendedFrom ? [[extendedFrom, from] as [Date, Date]] : []), [devFrom, to]];
const inResearch = (t: number) => ranges.some(([a, b]) => t >= a.getTime() && t < b.getTime());

const M15 = 15 * 60_000;
const H = 3_600_000;
const MIN_REACTION_ATR = 0.5;
const MIN_STOP_PIPS = 10;
const MAX_STOP_PIPS = 60;
const HOLD_MS = 4 * H;

interface Trade {
  pair: PairCode;
  event: string;
  title: string;
  at: number;
  reactionAtr: number;
  r: number;
  exit: 'target' | 'stop' | 'time';
  /** Raw move after entry in the reaction's direction, in H1 ATRs. */
  drift1h: number | null;
  drift4h: number | null;
}

/** Index of the M15 candle that ends exactly at `t`, by binary search. */
function endingAt(m15: Candle[], t: number): number {
  let lo = 0;
  let hi = m15.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const end = candleTime(m15[mid]) + M15;
    if (end === t) return mid;
    if (end < t) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

function h1AtrBefore(h1: Candle[], t: number): number | null {
  const closed = h1.filter((c) => candleTime(c) + H <= t).slice(-60);
  return closed.length >= 15 ? atr(closed, 14) : null;
}

function simulate(pair: PairCode, history: HistorySet, events: LiveMarketEvent[]): { trades: Trade[]; seen: number } {
  const m15 = history.M15 ?? [];
  const h1 = history.H1 ?? [];
  const pip = pipSize(pair);
  const trades: Trade[] = [];
  let seen = 0;
  for (const e of events) {
    const t = e.eventDate.getTime();
    // Releases fall on the hour or half hour; align to the M15 grid.
    if (t % M15 !== 0) continue;
    const pre = endingAt(m15, t);
    const react = endingAt(m15, t + M15);
    if (pre < 0 || react < 0 || react !== pre + 1) continue;
    const a = h1AtrBefore(h1, t);
    if (!a) continue;
    seen += 1;
    const p0 = m15[pre].close;
    const fill = m15[react].close;
    const reactionAtr = (fill - p0) / a;
    if (Math.abs(reactionAtr) < MIN_REACTION_ATR) continue;
    const sign = reactionAtr > 0 ? 1 : -1;
    const riskPips = Math.abs(fill - p0) / pip;
    if (riskPips < MIN_STOP_PIPS || riskPips > MAX_STOP_PIPS) continue;

    const spread = m15[react].spread;
    const cost = spread != null ? spread / pip + SLIPPAGE_PIPS + COMMISSION_PIPS : EXECUTION_COST_PIPS[pair];
    const stop = p0;
    const target = fill + sign * (2 * riskPips + cost) * pip;
    const entryAt = t + M15;

    let exitPips: number | null = null;
    let exit: Trade['exit'] = 'time';
    let i = react + 1;
    for (; i < m15.length && candleTime(m15[i]) + M15 <= entryAt + HOLD_MS; i += 1) {
      const c = m15[i];
      if (sign > 0 ? c.low <= stop : c.high >= stop) {
        exitPips = -riskPips;
        exit = 'stop';
        break;
      }
      if (sign > 0 ? c.high >= target : c.low <= target) {
        exitPips = 2 * riskPips + cost;
        exit = 'target';
        break;
      }
    }
    if (exitPips === null) {
      const last = m15[Math.min(i, m15.length) - 1];
      exitPips = (sign * (last.close - fill)) / pip;
    }
    const driftAt = (ms: number) => {
      const k = endingAt(m15, entryAt + ms);
      return k < 0 ? null : (sign * (m15[k].close - fill)) / a;
    };
    trades.push({
      pair,
      event: `${e.title} ${e.eventDate.toISOString().slice(0, 16)}`,
      title: e.title,
      at: t,
      reactionAtr: Number(reactionAtr.toFixed(2)),
      r: Number(((exitPips - cost) / riskPips).toFixed(3)),
      exit,
      drift1h: driftAt(H),
      drift4h: driftAt(4 * H),
    });
  }
  return { trades, seen };
}

// ---- Reporting -------------------------------------------------------------------

const f = (n: number, d = 2) => (Number.isFinite(n) ? (n > 0 ? '+' : '') + n.toFixed(d) : '—');

function stats(xs: number[]) {
  const n = xs.length;
  const net = xs.reduce((a, b) => a + b, 0);
  const mean = n ? net / n : NaN;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  return { n, net, mean, t: sd > 0 ? mean / (sd / Math.sqrt(n)) : 0, hit: xs.filter((x) => x > 0).length / (n || 1) };
}

/** Average per release, so five pairs moving together count once. */
function perEvent(trades: Trade[], value: (t: Trade) => number | null) {
  const by = new Map<string, number[]>();
  for (const t of trades) {
    const v = value(t);
    if (v === null) continue;
    by.set(t.event, [...(by.get(t.event) ?? []), v]);
  }
  return [...by.values()].map((vs) => vs.reduce((a, b) => a + b, 0) / vs.length);
}

function maxDrawdown(rs: number[]) {
  let peak = 0;
  let run = 0;
  let dd = 0;
  for (const r of rs) {
    run += r;
    peak = Math.max(peak, run);
    dd = Math.max(dd, peak - run);
  }
  return dd;
}

async function main() {
  const histories = await loadHistories(extendedFrom ?? from, to, source, pairs);
  const events = (await loadNewsHistory(extendedFrom ?? devFrom, to)).filter(
    (e) => e.impact === 'HIGH' && e.currency === 'USD' && inResearch(e.eventDate.getTime())
  );
  const day = (d: Date) => d.toISOString().slice(0, 10);
  console.log(
    `Post-news drift · research ${ranges.map(([a, b]) => `${day(a)} → ${day(b)}`).join(' + ')} (holdout ${day(from)} → ${day(devFrom)} locked)\n` +
      `Pairs: ${pairs.join(', ')} · history ${source} · ${events.length} high-impact USD releases\n`
  );

  const all: Trade[] = [];
  let seen = 0;
  for (const p of pairs) {
    if (!histories[p]) continue;
    const res = simulate(p, histories[p]!, events);
    all.push(...res.trades);
    seen += res.seen;
  }
  all.sort((a, b) => a.at - b.at);
  const rs = all.map((t) => t.r);
  const s = stats(rs);
  const ev = stats(perEvent(all, (t) => t.r));
  const exits = (['target', 'stop', 'time'] as const).map((e) => `${e} ${all.filter((t) => t.exit === e).length}`).join(', ');

  console.log(`Reactions ≥ ${MIN_REACTION_ATR} ATR: ${all.length} of ${seen} pair-releases traded\n`);
  console.log('■ Trade with the first reaction (2R after costs, stop at the pre-release price, 4 h max)');
  console.log(`  ${s.n} trades · net ${f(s.net, 1)}R · ${f(s.mean)}R/trade · win ${Math.round(s.hit * 100)}% · maxDD ${maxDrawdown(rs).toFixed(1)}R · exits: ${exits}`);
  console.log(`  Per release (${ev.n} releases, pairs averaged): ${f(ev.mean)}R · t ${f(ev.t, 1)}  ← the honest significance`);

  console.log('\n■ Raw drift after entry, in H1 ATRs, in the reaction\'s direction (no stop or target)');
  for (const [label, key] of [['+1h', 'drift1h'], ['+4h', 'drift4h']] as const) {
    const d = stats(perEvent(all, (t) => t[key]));
    console.log(`  ${label}: ${f(d.mean)} ATR per release · continued ${Math.round(d.hit * 100)}% · t ${f(d.t, 1)}`);
  }

  console.log('\n■ By release type (per-release averages)');
  for (const title of [...new Set(all.map((t) => t.title))]) {
    const sub = all.filter((t) => t.title === title);
    const e = stats(perEvent(sub, (t) => t.r));
    const d = stats(perEvent(sub, (t) => t.drift4h));
    console.log(`  ${title.padEnd(20)} ${String(e.n).padStart(3)} releases  ${f(e.mean)}R  t ${f(e.t, 1)}  ·  drift +4h ${f(d.mean)} ATR (t ${f(d.t, 1)})`);
  }

  console.log('\n■ By pair');
  for (const p of pairs) {
    const sub = stats(all.filter((t) => t.pair === p).map((t) => t.r));
    console.log(`  ${p.padEnd(8)} ${String(sub.n).padStart(3)} trades  ${f(sub.mean)}R/trade  net ${f(sub.net, 1)}R`);
  }

  console.log('\n■ By reaction size');
  for (const [label, lo, hi] of [['0.5–1 ATR', 0.5, 1], ['1–2 ATR', 1, 2], ['≥ 2 ATR', 2, Infinity]] as const) {
    const sub = all.filter((t) => Math.abs(t.reactionAtr) >= lo && Math.abs(t.reactionAtr) < hi);
    const e = stats(perEvent(sub, (t) => t.r));
    console.log(`  ${label.padEnd(10)} ${String(sub.length).padStart(3)} trades  ${e.n} releases  ${f(e.mean)}R per release  t ${f(e.t, 1)}`);
  }

  if (extendedFrom) {
    console.log('\n■ By year (per-release averages)');
    for (const year of [...new Set(all.map((t) => new Date(t.at).getUTCFullYear()))].sort()) {
      const sub = all.filter((t) => new Date(t.at).getUTCFullYear() === year);
      const e = stats(perEvent(sub, (t) => t.r));
      const d = stats(perEvent(sub, (t) => t.drift4h));
      console.log(`  ${year}  ${String(e.n).padStart(3)} releases  ${f(e.mean)}R  net ${f(sub.reduce((a, t) => a + t.r, 0), 1)}R  ·  drift +4h ${f(d.mean)} ATR`);
    }
    return;
  }
  const cells: string[] = [];
  const cur = new Date(devFrom);
  while (cur < to) {
    const next = new Date(cur);
    next.setUTCMonth(next.getUTCMonth() + 3);
    const sub = all.filter((t) => t.at >= cur.getTime() && t.at < next.getTime()).map((t) => t.r);
    cells.push(`${cur.toISOString().slice(0, 7)} ${sub.length}t ${f(sub.reduce((a, b) => a + b, 0), 1)}R`);
    cur.setTime(next.getTime());
  }
  console.log(`\nFolds: ${cells.join(' | ')}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
