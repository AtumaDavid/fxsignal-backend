/**
 * Candidate signal: Asia-range breakout at the London open. Research only.
 *
 *   HISTORY_SOURCE=dukascopy RESEARCH_PAIRS=1 npm run backtest:breakout
 *
 * Rules fixed before looking at results (no parameters tuned):
 * - Range: high/low of the M15 candles 00:00–07:00 UTC.
 * - Entry: the first M15 close beyond the range between 07:00 and 10:00 UTC,
 *   filled at that close.
 * - Stop: the range midpoint; 12–60 pips from the fill (the engine's limits),
 *   otherwise no trade that day.
 * - Target: 2R after costs (reward = 2 × risk + cost). Stop and target hit in
 *   the same candle counts as the stop. Anything open at 16:00 UTC closes at
 *   that candle's close.
 * - One trade per pair per day. No fill within 30 min of a high-impact
 *   release for either currency (imported news history).
 * - Costs: the real spread at the fill + slippage (+ commission) on bid/ask
 *   history, else the fixed estimate.
 * - Variants: any direction; only with the Daily bias (analyzeTimeframe).
 *
 * Development period only; the holdout stays locked.
 */
import 'dotenv/config';
import { loadHistories, type HistorySet } from '../src/lib/backtest.js';
import { candleTime, type LiveMarketEvent } from '../src/lib/liveData.js';
import { PAIRS, pipSize, RESEARCH_PAIRS } from '../src/lib/market.js';
import type { PairCode } from '../src/lib/model.js';
import { loadNewsHistory } from '../src/lib/newsHistory.js';
import { COMMISSION_PIPS, EXECUTION_COST_PIPS, newsBlackouts, SLIPPAGE_PIPS } from '../src/lib/risk.js';
import { analyzeTimeframe, type Candle } from '../src/lib/technical.js';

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

const H = 3_600_000;
const M15 = 15 * 60_000;
const MIN_STOP_PIPS = 12;
const MAX_STOP_PIPS = 60;

interface Trade {
  pair: PairCode;
  day: string;
  direction: 'LONG' | 'SHORT';
  r: number;
  exit: 'target' | 'stop' | 'time';
}

function dailyBias(daily: Candle[], dayStart: number, pair: PairCode) {
  // Daily candles closed before this day; analyzeTimeframe wants newest first.
  const closed = daily.filter((c) => candleTime(c) + 24 * H <= dayStart).slice(-200).reverse();
  return closed.length >= 50 ? analyzeTimeframe(pair, 'DAILY', closed)?.bias ?? 'NEUTRAL' : 'NEUTRAL';
}

function simulate(pair: PairCode, history: HistorySet, events: LiveMarketEvent[], withTrend: boolean): Trade[] {
  const m15 = history.M15 ?? [];
  const daily = history.DAILY ?? [];
  const pip = pipSize(pair);
  const byDay = new Map<number, Candle[]>();
  for (const c of m15) {
    const t = candleTime(c);
    if (t < devFrom.getTime() || t >= to.getTime()) continue;
    const day = t - (t % (24 * H));
    byDay.set(day, [...(byDay.get(day) ?? []), c]);
  }
  const trades: Trade[] = [];
  for (const [day, candles] of byDay) {
    const dow = new Date(day).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const asia = candles.filter((c) => candleTime(c) < day + 7 * H);
    if (asia.length < 20) continue; // a thin or holiday session
    const high = Math.max(...asia.map((c) => c.high));
    const low = Math.min(...asia.map((c) => c.low));
    const mid = (high + low) / 2;
    const bias = withTrend ? dailyBias(daily, day, pair) : null;
    const blackouts = newsBlackouts(events, pair, day + 7 * H, day + 16 * H);

    const session = candles.filter((c) => candleTime(c) >= day + 7 * H && candleTime(c) < day + 16 * H);
    let entryIdx = -1;
    let direction: 'LONG' | 'SHORT' | null = null;
    for (let i = 0; i < session.length; i += 1) {
      const t = candleTime(session[i]);
      if (t + M15 > day + 10 * H) break; // the entry must close by 10:00
      const c = session[i].close;
      const dir = c > high ? 'LONG' : c < low ? 'SHORT' : null;
      if (!dir) continue;
      // First break decides the day; a blocked or filtered break is no trade.
      const closeAt = t + M15;
      const blocked = blackouts.some((b) => closeAt >= b.from && closeAt <= b.to);
      const againstTrend = withTrend && (bias === 'NEUTRAL' || (bias === 'BULLISH') !== (dir === 'LONG'));
      if (!blocked && !againstTrend) {
        entryIdx = i;
        direction = dir;
      }
      break;
    }
    if (entryIdx < 0 || !direction) continue;

    const fill = session[entryIdx].close;
    const riskPips = Math.abs(fill - mid) / pip;
    if (riskPips < MIN_STOP_PIPS || riskPips > MAX_STOP_PIPS) continue;
    const spread = session[entryIdx].spread;
    const cost = spread != null ? spread / pip + SLIPPAGE_PIPS + COMMISSION_PIPS : EXECUTION_COST_PIPS[pair];
    const sign = direction === 'LONG' ? 1 : -1;
    const stop = mid;
    const target = fill + sign * (2 * riskPips + cost) * pip;

    let exitPips: number | null = null;
    let exit: Trade['exit'] = 'time';
    for (let i = entryIdx + 1; i < session.length; i += 1) {
      const c = session[i];
      const hitStop = sign > 0 ? c.low <= stop : c.high >= stop;
      const hitTarget = sign > 0 ? c.high >= target : c.low <= target;
      if (hitStop) {
        exitPips = -riskPips;
        exit = 'stop';
        break;
      }
      if (hitTarget) {
        exitPips = 2 * riskPips + cost;
        exit = 'target';
        break;
      }
    }
    if (exitPips === null) {
      const last = session[session.length - 1];
      exitPips = (sign * (last.close - fill)) / pip;
    }
    trades.push({
      pair,
      day: new Date(day).toISOString().slice(0, 10),
      direction,
      r: Number(((exitPips - cost) / riskPips).toFixed(3)),
      exit,
    });
  }
  return trades;
}

// ---- Reporting -------------------------------------------------------------------

const f = (n: number, d = 2) => (Number.isFinite(n) ? (n > 0 ? '+' : '') + n.toFixed(d) : '—');

function summary(rs: number[]) {
  const n = rs.length;
  const net = rs.reduce((a, b) => a + b, 0);
  const mean = n ? net / n : NaN;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  // Seeded bootstrap: share of resampled runs that end positive.
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  let positive = 0;
  for (let k = 0; k < 2000; k += 1) {
    let s = 0;
    for (let i = 0; i < n; i += 1) s += rs[Math.floor(rand() * n)];
    if (s > 0) positive += 1;
  }
  let peak = 0;
  let run = 0;
  let maxDd = 0;
  for (const r of rs) {
    run += r;
    peak = Math.max(peak, run);
    maxDd = Math.max(maxDd, peak - run);
  }
  return { n, net, mean, t: sd > 0 ? mean / (sd / Math.sqrt(n)) : 0, win: rs.filter((r) => r > 0).length / (n || 1), pProfit: positive / 2000, maxDd };
}

function folds(trades: Trade[]) {
  const out: string[] = [];
  const cur = new Date(devFrom);
  while (cur < to) {
    const next = new Date(cur);
    next.setUTCMonth(next.getUTCMonth() + 3);
    const a = cur.toISOString().slice(0, 10);
    const b = next.toISOString().slice(0, 10);
    const rs = trades.filter((t) => t.day >= a && t.day < b).map((t) => t.r);
    out.push(`${a.slice(0, 7)} ${rs.length}t ${f(rs.reduce((x, y) => x + y, 0), 1)}R`);
    cur.setTime(next.getTime());
  }
  return out.join(' | ');
}

async function main() {
  const histories = await loadHistories(from, to, source, pairs);
  const events = await loadNewsHistory(from, to);
  console.log(
    `London breakout · development period ${devFrom.toISOString().slice(0, 10)} → ${to.toISOString().slice(0, 10)} (holdout locked)\n` +
      `Pairs: ${pairs.join(', ')} · history ${source} · ${events.filter((e) => e.impact === 'HIGH').length} high-impact events\n`
  );
  for (const [name, withTrend] of [['Any direction', false], ['With the Daily bias only', true]] as const) {
    const trades = pairs
      .flatMap((p) => (histories[p] ? simulate(p, histories[p]!, events, withTrend) : []))
      .sort((a, b) => a.day.localeCompare(b.day));
    const s = summary(trades.map((t) => t.r));
    const exits = (['target', 'stop', 'time'] as const).map((e) => `${e} ${trades.filter((t) => t.exit === e).length}`).join(', ');
    console.log(`■ ${name}`);
    console.log(`  ${s.n} trades · net ${f(s.net, 1)}R · ${f(s.mean)}R/trade · win ${Math.round(s.win * 100)}% · t ${f(s.t, 1)} · maxDD ${s.maxDd.toFixed(1)}R · P(profit) ${Math.round(s.pProfit * 100)}% · exits: ${exits}`);
    for (const p of pairs) {
      const ps = summary(trades.filter((t) => t.pair === p).map((t) => t.r));
      console.log(`    ${p.padEnd(8)} ${String(ps.n).padStart(4)} trades  ${f(ps.mean)}R/trade  net ${f(ps.net, 1)}R  t ${f(ps.t, 1)}`);
    }
    console.log(`  Folds: ${folds(trades)}\n`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
