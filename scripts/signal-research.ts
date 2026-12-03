/**
 * Where does the engine's edge go? Three questions on the development period:
 *
 *   1. Direction: does the published direction predict the next 6/12/24 hours,
 *      with no entry, stop or target at all? (vs always-long on the same pair)
 *   2. Costs: R per trade before and after spread + slippage.
 *   3. Where: live results by session, pair, regime and confidence.
 *
 *   npm run backtest:research            # TO defaults to the cached 2026-10-17
 *
 * Uses the cached history only (same MONTHS / HOLDOUT_MONTHS / TO as
 * backtest:compare), so it costs no provider credits once that has run.
 */
import 'dotenv/config';
import {
  loadHistories,
  simulatePortfolio,
  type BacktestTrade,
  type HistorySet,
} from '../src/lib/backtest.js';
import { candleTime, type LiveMarketEvent } from '../src/lib/liveData.js';
import { PAIRS, pipSize, RESEARCH_PAIRS } from '../src/lib/market.js';
import { loadNewsHistory } from '../src/lib/newsHistory.js';
import type { PairCode } from '../src/lib/model.js';
import type { Candle } from '../src/lib/technical.js';

const months = Number(process.env.MONTHS ?? 24);
const holdoutMonths = Number(process.env.HOLDOUT_MONTHS ?? 6);
const to = new Date(process.env.TO ?? '2026-10-17');
to.setUTCHours(0, 0, 0, 0);
const from = new Date(to);
from.setUTCMonth(from.getUTCMonth() - months);
const devFrom = new Date(from);
devFrom.setUTCMonth(devFrom.getUTCMonth() + holdoutMonths);

const NO_FILTERS = { contextAgreement: false, h1Aligned: false, minContextScore: 15, choppy: false, maxAtrRatio: null };
const HORIZONS = [6, 12, 24];
const source = (['oanda', 'dukascopy'] as const).find((s) => s === process.env.HISTORY_SOURCE) ?? 'twelvedata';
const pairs = process.env.RESEARCH_PAIRS === '1' ? [...PAIRS, ...RESEARCH_PAIRS] : PAIRS;
let events: LiveMarketEvent[] = [];

// ---- Small stats helpers ------------------------------------------------------

function stats(xs: number[]) {
  const n = xs.length;
  if (n === 0) return { n, mean: NaN, t: NaN, hit: NaN };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  return {
    n,
    mean,
    // |t| above ~2 is unlikely to be luck; below ~1 is noise.
    t: sd > 0 ? mean / (sd / Math.sqrt(n)) : 0,
    hit: xs.filter((x) => x > 0).length / n,
  };
}
const f = (n: number, d = 2) => (Number.isFinite(n) ? (n > 0 ? '+' : '') + n.toFixed(d) : '—');
const pct = (n: number) => (Number.isFinite(n) ? `${Math.round(n * 100)}%` : '—');

/** H1 close at or before `t` (oldest-first series), by binary search. */
function closeAt(h1: Candle[], t: number): number | null {
  let lo = 0;
  let hi = h1.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (candleTime(h1[mid]) + 3_600_000 <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found < 0 ? null : h1[found].close;
}

/** Signed move after publish, in H1 ATRs (so EUR/USD and USD/JPY compare). */
function forwardMoves(trades: BacktestTrade[], histories: Partial<Record<PairCode, HistorySet>>, sign: (t: BacktestTrade) => number) {
  const out: Record<number, number[]> = Object.fromEntries(HORIZONS.map((h) => [h, []]));
  for (const t of trades) {
    const h1 = histories[t.pairCode]?.H1;
    if (!h1 || !t.atrPips) continue;
    const at = Date.parse(t.publishedAt);
    const p0 = closeAt(h1, at);
    if (p0 === null) continue;
    for (const h of HORIZONS) {
      const p1 = closeAt(h1, at + h * 3_600_000);
      if (p1 === null || p1 === p0) continue;
      const pips = (p1 - p0) / pipSize(t.pairCode);
      out[h].push((sign(t) * pips) / t.atrPips);
    }
  }
  return out;
}

function groupR(trades: BacktestTrade[], key: (t: BacktestTrade) => string) {
  const groups = new Map<string, number[]>();
  for (const t of trades) {
    if (!t.filled || t.r === null) continue;
    const k = key(t);
    groups.set(k, [...(groups.get(k) ?? []), t.r]);
  }
  return [...groups.entries()]
    .map(([k, rs]) => ({ k, ...stats(rs), net: rs.reduce((a, b) => a + b, 0) }))
    .sort((a, b) => b.mean - a.mean);
}

function printGroups(title: string, rows: ReturnType<typeof groupR>) {
  console.log(`  ${title}`);
  for (const r of rows)
    console.log(
      `    ${r.k.padEnd(22)} ${String(r.n).padStart(4)} trades  ${f(r.mean)}R/trade  net ${f(r.net, 1)}R  win ${pct(r.hit)}  t ${f(r.t, 1)}${r.n < 30 ? '  (small)' : ''}`
    );
}

async function main() {
  console.log(`Development period ${devFrom.toISOString().slice(0, 10)} → ${to.toISOString().slice(0, 10)} (holdout locked)\n`);
  const histories = await loadHistories(from, to, source, pairs);
  events = await loadNewsHistory(from, to);
  console.log(`Pairs: ${pairs.join(', ')} · history ${source} · ${events.filter((e) => e.impact === 'HIGH').length} high-impact events\n`);

  // ---- 1. Direction ------------------------------------------------------------
  // Every direction the engine calls at a window start, unfiltered and without
  // portfolio rules, so the sample is as large as the engine allows.
  const calls = simulatePortfolio(histories, events, devFrom, to, { levelModel: 'atr', entryTrigger: 'M15_CLOSE', filters: NO_FILTERS }, { scans: 'none', usdCap: false, dailyLossLimit: false, setupCooldownMs: 0 }).trades;
  const live = simulatePortfolio(histories, events, devFrom, to, { levelModel: 'atr', entryTrigger: 'M15_CLOSE' }, { scans: 'rearm' }).trades;

  console.log('1. DIRECTION: move after publish, in H1 ATRs (no entry, stop or target)');
  for (const [name, set] of [['All engine calls (unfiltered)', calls], ['Live filters', live]] as const) {
    const moves = forwardMoves(set, histories, (t) => (t.direction === 'LONG' ? 1 : -1));
    const drift = forwardMoves(set, histories, () => 1);
    console.log(`  ${name}: ${set.length} calls`);
    for (const h of HORIZONS) {
      const s = stats(moves[h]);
      const d = stats(drift[h]);
      console.log(
        `    +${String(h).padStart(2)}h  with the call ${f(s.mean)} ATR  right ${pct(s.hit)}  t ${f(s.t, 1)}   |  always-long ${f(d.mean)} ATR`
      );
    }
  }
  const byPair = (set: BacktestTrade[]) =>
    [...new Set(set.map((t) => t.pairCode))].map((p) => {
      const sub = set.filter((t) => t.pairCode === p);
      const s = stats(forwardMoves(sub, histories, (t) => (t.direction === 'LONG' ? 1 : -1))[12]);
      const longs = sub.filter((t) => t.direction === 'LONG').length;
      return `${p} ${f(s.mean)} ATR @12h (t ${f(s.t, 1)}, ${pct(longs / sub.length)} longs)`;
    });
  console.log(`  By pair (unfiltered): ${byPair(calls).join(' · ')}\n`);

  // ---- 2. Costs ------------------------------------------------------------------
  const gross = simulatePortfolio(histories, events, devFrom, to, { levelModel: 'atr', entryTrigger: 'M15_CLOSE' }, { scans: 'rearm', costs: false }).trades;
  const filledNet = live.filter((t) => t.filled && t.r !== null);
  const filledGross = gross.filter((t) => t.filled && t.r !== null);
  const costR = filledNet.map((t) => t.costPips / t.stopPips);
  const stops = filledNet.map((t) => t.stopPips).sort((a, b) => a - b);
  console.log('2. COSTS (live rules)');
  console.log(`  Before costs ${f(stats(filledGross.map((t) => t.r!)).mean)}R/trade over ${filledGross.length} · after costs ${f(stats(filledNet.map((t) => t.r!)).mean)}R/trade over ${filledNet.length}`);
  console.log(`  Cost per trade: ${f(stats(costR).mean)}R on average · median stop ${stops[Math.floor(stops.length / 2)]} pips (p10 ${stops[Math.floor(stops.length * 0.1)]}, p90 ${stops[Math.floor(stops.length * 0.9)]})`);
  const wideStop = groupR(live, (t) => (t.stopPips >= 25 ? 'stop ≥ 25 pips' : 'stop < 25 pips'));
  printGroups('By stop size (after costs):', wideStop);
  console.log('');

  // ---- 3. Where --------------------------------------------------------------------
  console.log('3. WHERE (live rules, after costs; t below ~2 is not a reliable difference)');
  printGroups('Session:', groupR(live, (t) => t.session));
  printGroups('Pair + direction:', groupR(live, (t) => `${t.pairCode} ${t.direction}`));
  printGroups('Trend label:', groupR(live, (t) => t.features?.trend ?? 'unknown'));
  printGroups('Volatility:', groupR(live, (t) => t.features?.volatility ?? 'unknown'));
  printGroups('Confidence:', groupR(live, (t) => (t.confidence >= 70 ? '≥ 70' : t.confidence >= 60 ? '60–69' : '< 60')));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
