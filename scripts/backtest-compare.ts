/**
 * Compares engine variants on the same history, one change at a time.
 *
 *   npm run backtest:compare                 # development period only
 *   npm run backtest:compare -- --holdout    # the locked holdout, once, at the end
 *
 * History: MONTHS (default 24) months up to TO (default: today 00:00 UTC),
 * downloaded once and cached in .cache/history (≈16 provider credits per pair
 * the first time). The oldest HOLDOUT_MONTHS (default 6) are the holdout:
 * never looked at while choosing rules. The rest is the development period,
 * reported as a whole and in WALK_FOLD_MONTHS (default 3) walk-forward folds —
 * the rules have no fitted parameters, so the folds show whether a result
 * holds across market regimes rather than in one lucky stretch.
 *
 * Every variant pays spread + slippage (risk.ts). With HISTORY_SOURCE=oanda
 * (and OANDA_API_TOKEN from a free practice account) the history is bid/ask,
 * and each trade pays the real spread at its fill plus slippage instead of
 * the fixed estimate. News comes from the local calendar table when the
 * database is reachable, plus the imported history (npm run news:import).
 * RESEARCH_PAIRS=1 adds GBP/USD, AUD/USD and USD/CAD (backtest only).
 */
import 'dotenv/config';
import {
  loadHistories,
  simulatePortfolio,
  summarize,
  type BacktestTrade,
  type PortfolioRules,
} from '../src/lib/backtest.js';
import { prisma } from '../src/lib/prisma.js';
import type { LiveMarketEvent } from '../src/lib/liveData.js';
import { PAIRS, RESEARCH_PAIRS } from '../src/lib/market.js';
import { dedupe, loadNewsHistory } from '../src/lib/newsHistory.js';

const months = Number(process.env.MONTHS ?? 24);
const holdoutMonths = Number(process.env.HOLDOUT_MONTHS ?? 6);
const foldMonths = Number(process.env.WALK_FOLD_MONTHS ?? 3);
const showHoldout = process.argv.includes('--holdout');
const source = (['oanda', 'dukascopy'] as const).find((s) => s === process.env.HISTORY_SOURCE) ?? 'twelvedata';
const pairs = process.env.RESEARCH_PAIRS === '1' ? [...PAIRS, ...RESEARCH_PAIRS] : PAIRS;

const to = process.env.TO ? new Date(process.env.TO) : new Date();
to.setUTCHours(0, 0, 0, 0);
const from = new Date(to);
from.setUTCMonth(from.getUTCMonth() - months);
const devFrom = new Date(from);
devFrom.setUTCMonth(devFrom.getUTCMonth() + holdoutMonths);

type Engine = Parameters<typeof simulatePortfolio>[4];
type Variant = { name: string; engine: Engine; rules?: PortfolioRules; news?: boolean };
/** The live engine with its default filters (DEFAULT_FILTERS). */
const LIVE: Engine = { levelModel: 'atr', entryTrigger: 'M15_CLOSE' };
/** All direction/regime filters off: the baseline each filter was tested against. */
const NO_FILTERS = { contextAgreement: false, h1Aligned: false, minContextScore: 15, choppy: false, maxAtrRatio: null };
const UNFILTERED: Engine = { ...LIVE, filters: NO_FILTERS };
const LIVE_RULES: PortfolioRules = { scans: 'rearm' };

/** SUITE=models (default): level models. SUITE=direction: direction, regime and scan rules, one at a time. */
const SUITES: Record<string, Variant[]> = {
  models: [
    { name: 'ATR zone, fill on touch (old)', engine: { levelModel: 'atr', entryTrigger: 'TOUCH' } },
    { name: 'ATR zone, M15-close trigger (live)', engine: LIVE, rules: LIVE_RULES },
    { name: 'Zones: S/R levels + pivots', engine: { levelModel: 'zones', zoneSources: { demandSupply: false, orderBlocks: false } }, rules: LIVE_RULES },
    { name: 'Zones: + demand/supply', engine: { levelModel: 'zones', zoneSources: { orderBlocks: false } }, rules: LIVE_RULES },
    { name: 'Zones: + H1 order blocks', engine: { levelModel: 'zones' }, rules: LIVE_RULES },
    {
      name: 'Live, without news/portfolio rules',
      engine: LIVE,
      rules: { ...LIVE_RULES, usdCap: false, dailyLossLimit: false },
      news: false,
    },
  ],
  direction: [
    { name: 'No filters (baseline)', engine: UNFILTERED, rules: LIVE_RULES },
    { name: '+ Daily and H4 must agree', engine: { ...LIVE, filters: { ...NO_FILTERS, contextAgreement: true } }, rules: LIVE_RULES },
    { name: '+ H1 must agree (not just not oppose)', engine: { ...LIVE, filters: { ...NO_FILTERS, h1Aligned: true } }, rules: LIVE_RULES },
    { name: '+ context score ≥ 30', engine: { ...LIVE, filters: { ...NO_FILTERS, minContextScore: 30 } }, rules: LIVE_RULES },
    { name: '+ stand aside when H1 is choppy', engine: { ...LIVE, filters: { ...NO_FILTERS, choppy: true } }, rules: LIVE_RULES },
    { name: '+ stand aside at ≥ 2× usual volatility', engine: { ...LIVE, filters: { ...NO_FILTERS, maxAtrRatio: 2 } }, rules: LIVE_RULES },
    { name: 'Live filters (agreement + volatility guard)', engine: LIVE, rules: LIVE_RULES },
    { name: 'Live filters, scans at window start only', engine: LIVE, rules: { ...LIVE_RULES, scans: 'none' } },
    { name: 'Live filters, scans every H1 close (spec)', engine: LIVE, rules: { ...LIVE_RULES, scans: 'hourly' } },
    { name: 'Live filters, no duplicate-setup cooldown', engine: LIVE, rules: { ...LIVE_RULES, setupCooldownMs: 0 } },
  ],
  // Research (signal-research.ts): price moved against the Daily/H4 call over
  // 6–24 h. Same calls, opposite side. Chosen before looking at these results.
  fade: [
    { name: 'Live (trend)', engine: LIVE, rules: LIVE_RULES },
    { name: 'Fade, live filters', engine: { ...LIVE, fade: true }, rules: LIVE_RULES },
    { name: 'Fade, no filters', engine: { ...UNFILTERED, fade: true }, rules: LIVE_RULES },
    { name: 'Fade, live filters, window start only', engine: { ...LIVE, fade: true }, rules: { ...LIVE_RULES, scans: 'none' } },
    { name: 'Fade, live filters, no USD cap / loss limit', engine: { ...LIVE, fade: true }, rules: { ...LIVE_RULES, usdCap: false, dailyLossLimit: false } },
  ],
  // The news rule on its own: live rules with and without the calendar.
  news: [
    { name: 'Live, with news', engine: LIVE, rules: LIVE_RULES },
    { name: 'Live, no news rule', engine: LIVE, rules: LIVE_RULES, news: false },
  ],
  selected: [
    { name: 'No filters (baseline)', engine: UNFILTERED, rules: LIVE_RULES },
    { name: 'Live filters (agreement + volatility guard)', engine: LIVE, rules: LIVE_RULES },
  ],
  analysis: [
    { name: 'Old live filters (agreement + high-vol guard only)', engine: { ...LIVE, filters: { contextAgreement: true, h1Aligned: false, minContextScore: 15, choppy: false, maxAtrRatio: 2, minAtrRatio: null, minEfficiency: null, maxTrendAge: null } }, rules: LIVE_RULES },
    { name: 'New filters (all three added)', engine: LIVE, rules: LIVE_RULES },
    { name: '+ low vol only (≤ 0.65)', engine: { ...LIVE, filters: { ...NO_FILTERS, contextAgreement: true, maxAtrRatio: 2, minAtrRatio: 0.65, minEfficiency: null, maxTrendAge: null } }, rules: LIVE_RULES },
    { name: '+ momentum only (eff ≥ 0.12)', engine: { ...LIVE, filters: { ...NO_FILTERS, contextAgreement: true, maxAtrRatio: 2, minAtrRatio: null, minEfficiency: 0.12, maxTrendAge: null } }, rules: LIVE_RULES },
    { name: '+ trend age only (≤ 35 bars)', engine: { ...LIVE, filters: { ...NO_FILTERS, contextAgreement: true, maxAtrRatio: 2, minAtrRatio: null, minEfficiency: null, maxTrendAge: 35 } }, rules: LIVE_RULES },
  ],
};
const suite = process.env.SUITE ?? 'models';
const VARIANTS = SUITES[suite] ?? SUITES.models;

async function storedEvents(): Promise<LiveMarketEvent[]> {
  return dedupe([...(await databaseEvents()), ...(await loadNewsHistory(from, to))]);
}

async function databaseEvents(): Promise<LiveMarketEvent[]> {
  try {
    const rows = await prisma.marketEvent.findMany({
      where: { eventDate: { gte: from, lte: to } },
    });
    return rows.map((e) => ({
      externalId: e.externalId,
      currency: e.currency,
      title: e.title,
      eventDate: e.eventDate,
      impact: e.impact,
      forecast: e.forecast,
      previousValue: e.previousValue,
    })) as LiveMarketEvent[];
  } catch {
    console.warn('Calendar table unreachable — running without news.');
    return [];
  }
}

function folds(start: Date, end: Date) {
  const out: [Date, Date][] = [];
  const cur = new Date(start);
  while (cur < end) {
    const next = new Date(cur);
    next.setUTCMonth(next.getUTCMonth() + foldMonths);
    out.push([new Date(cur), next < end ? next : new Date(end)]);
    cur.setTime(next.getTime());
  }
  return out;
}

const fmt = (n: number | null | undefined, d = 2) =>
  n === null || n === undefined ? '—' : (n > 0 ? '+' : '') + n.toFixed(d);

async function main() {
  console.log(
    `History ${from.toISOString().slice(0, 10)} → ${to.toISOString().slice(0, 10)}; ` +
      `holdout ${from.toISOString().slice(0, 10)} → ${devFrom.toISOString().slice(0, 10)}` +
      (showHoldout ? ' (REPORTED — use once)' : ' (locked)')
  );
  const histories = await loadHistories(from, to, source, pairs);
  console.log(`Pairs: ${pairs.join(', ')}`);
  console.log(`History source: ${source === 'twelvedata' ? 'Twelve Data (fixed cost estimate)' : `${source === 'oanda' ? 'OANDA' : 'Dukascopy'} bid/ask (real spreads)`}`);
  const events = await storedEvents();
  console.log(`${events.filter((e) => e.impact === 'HIGH').length} high-impact events in range.\n`);

  const [rangeFrom, rangeTo] = showHoldout ? [from, devFrom] : [devFrom, to];
  const foldList = showHoldout ? [] : folds(rangeFrom, rangeTo);

  for (const v of VARIANTS) {
    const run = simulatePortfolio(histories, v.news === false ? [] : events, rangeFrom, rangeTo, v.engine, v.rules);
    const s = summarize(run.trades, rangeFrom, rangeTo, run);
    const mc = s.monteCarlo;
    console.log(`■ ${v.name}`);
    console.log(
      `  ${s.trades} trades · net ${fmt(s.netR)}R · ${fmt(s.avgR)}R/trade · PF ${s.profitFactor ?? '—'} · ` +
        `maxDD ${s.maxDrawdownR}R · not triggered ${s.notTriggered} · blocked ${s.portfolioBlocked} · ` +
        `cost ${Object.entries(s.costPips).map(([p, c]) => `${p} ${c}p`).join(', ')}`
    );
    if (mc)
      console.log(
        `  Monte Carlo: net 90% ${fmt(mc.netR.p5)}…${fmt(mc.netR.p95)}R, P(profit) ${Math.round(mc.probProfit * 100)}%, ` +
          `maxDD p95 ${mc.maxDrawdownR.p95}R, losing run p95 ${mc.longestLosingStreak.p95}`
      );
    for (const g of s.byPair) {
      const pTrades = run.trades.filter((t: BacktestTrade) => t.pairCode === g.key && t.filled);
      const ps = summarize(pTrades, rangeFrom, rangeTo, { standAsides: 0, skippedOpen: 0 });
      const pmc = ps.monteCarlo;
      console.log(
        `  ${g.key}: ${g.trades}t net ${fmt(g.netR)}R` +
          (pmc ? ` · P(profit) ${Math.round(pmc.probProfit * 100)}% · maxDD p95 ${pmc.maxDrawdownR.p95}R` : '')
      );
    }
    if (foldList.length > 0) {
      const cells = foldList.map(([a, b]) => {
        const inFold = run.trades.filter(
          (t: BacktestTrade) => t.publishedAt >= a.toISOString() && t.publishedAt < b.toISOString()
        );
        const f = summarize(inFold, a, b, { standAsides: 0, skippedOpen: 0 });
        return `${a.toISOString().slice(0, 7)} ${f.trades}t ${fmt(f.netR, 1)}R`;
      });
      console.log(`  Folds: ${cells.join(' | ')}`);
    }
    console.log('');
  }
  await prisma.$disconnect().catch(() => undefined);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
