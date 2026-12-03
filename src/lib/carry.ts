import { candleTime, fetchTimeframeCandles, liveDataEnabled } from './liveData.js';
import { EXECUTION_COST_PIPS } from './risk.js';
import { PAIRS, pipSize, RESEARCH_PAIRS } from './market.js';
import type { Direction, PairCode } from './model.js';
import { prisma } from './prisma.js';
import { cached } from './rateCache.js';
import { atr, type Candle } from './technical.js';

// ---- Carry bias: tracked, not traded --------------------------------------------
//
// Weekly research (docs/technical-guide.md 5.11) found carry, holding the
// higher-rate currency for a week, the strongest candidate so far but short
// of proof (Sharpe +0.53, t +1.5 over 2018–2026). The live tracker records
// each Monday's carry side for every pair and settles it a week later in the
// same units as the backtest, so forward evidence accumulates before carry
// becomes a signal. The rules here are shared with scripts/swing-research.ts.

const DAY = 86_400_000;
const WEEK = 7 * DAY;

/** Smallest rate gap (percentage points) that sets a side. */
export const MIN_CARRY_GAP = 0.25;
/** Broker markup on swap, percentage points per year, paid on either side. */
export const SWAP_MARKUP = 1.0;

/** Monthly OECD 3-month rate, and a daily series to continue it when stale. */
export const RATE_SERIES: Record<string, { monthly: string; daily?: string }> = {
  USD: { monthly: 'IR3TIB01USM156N', daily: 'DFF' },
  EUR: { monthly: 'IR3TIB01EZM156N', daily: 'ECBDFR' },
  JPY: { monthly: 'IR3TIB01JPM156N' },
  GBP: { monthly: 'IR3TIB01GBM156N', daily: 'IUDSOIA' },
  AUD: { monthly: 'IR3TIB01AUM156N' },
  CAD: { monthly: 'IR3TIB01CAM156N' },
  NZD: { monthly: 'IR3TIB01NZM156N' },
};

export type Series = { date: string; value: number }[];
export type RateBook = Record<string, { monthly: Series; daily: Series }>;

/** The currency traded against USD, and whether it is the pair's base. */
export function foreign(pair: PairCode) {
  const [base, quote] = pair.split('/');
  return base === 'USD' ? { ccy: quote, isBase: false } : { ccy: base, isBase: true };
}

/** +1 = long the foreign currency → the direction on the pair. */
export function pairDirection(pair: PairCode, sForeign: number) {
  return foreign(pair).isBase ? sForeign : -sForeign;
}

function lastBefore(series: Series, t: number, lagMs: number) {
  let found: Series[number] | null = null;
  for (const o of series) {
    if (Date.parse(o.date) + lagMs <= t) found = o;
    else break;
  }
  return found;
}

/**
 * Short rate known at `t`. A monthly average counts from two months after the
 * month starts (about when it is published); a daily value from the next day.
 * When the monthly series has gone stale (discontinued), the daily one takes over.
 */
export function rateAt(rates: RateBook, ccy: string, t: number): number | null {
  const r = rates[ccy];
  if (!r) return null;
  const monthly = lastBefore(r.monthly, t, 61 * DAY);
  const daily = lastBefore(r.daily, t, DAY);
  if (monthly && t - Date.parse(monthly.date) <= 120 * DAY) return monthly.value;
  return daily?.value ?? monthly?.value ?? null;
}

/** Base and quote currency of any pair, USD or cross. */
export function legs(pair: string) {
  const [base, quote] = pair.split('/');
  return { base, quote };
}

/**
 * The carry side on a pair at `t` (+1 long, −1 short, 0 = gap too small or
 * unknown): long when the base currency pays more than the quote. Works for
 * crosses; on USD pairs it is the same as comparing the foreign rate to USD.
 */
export function carrySide(rates: RateBook, pair: PairCode, t: number): number {
  const { base, quote } = legs(pair);
  const rb = rateAt(rates, base, t);
  const rq = rateAt(rates, quote, t);
  if (rb === null || rq === null || Math.abs(rb - rq) < MIN_CARRY_GAP) return 0;
  return Math.sign(rb - rq);
}

/** A week's swap in pips on any pair, from base and quote rates, after the markup. */
export function crossSwapPips(pair: PairCode, dir: number, entry: number, rb: number | null, rq: number | null) {
  const carryPct = rb !== null && rq !== null ? dir * (rb - rq) - SWAP_MARKUP : -SWAP_MARKUP;
  return ((carryPct / 100) * (7 / 365) * entry) / pipSize(pair);
}

/** A week's swap in pips for `dir` on the pair, after the broker markup. */
export function swapPips(pair: PairCode, dir: number, entry: number, rf: number | null, ru: number | null) {
  const sForeign = foreign(pair).isBase ? dir : -dir;
  const carryPct = rf !== null && ru !== null ? sForeign * (rf - ru) - SWAP_MARKUP : -SWAP_MARKUP;
  return ((carryPct / 100) * (7 / 365) * entry) / pipSize(pair);
}

/** Monday 00:00 UTC of the week containing `t`. */
export function weekStartOf(t: number) {
  const d = new Date(t);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d;
}

// ---- Live rates (FRED) ---------------------------------------------------------

async function fredSeries(series: string): Promise<Series> {
  return cached(
    `fred:${series}`,
    async () => {
      const key = process.env.FRED_API_KEY;
      if (!key) throw new Error('FRED_API_KEY is not set.');
      const start = new Date(Date.now() - 400 * DAY).toISOString().slice(0, 10);
      const params = new URLSearchParams({ series_id: series, api_key: key, file_type: 'json', observation_start: start });
      const res = await fetch(`https://api.stlouisfed.org/fred/series/observations?${params}`, {
        signal: AbortSignal.timeout(20_000),
      });
      const body = (await res.json()) as { observations?: { date: string; value: string }[]; error_message?: string };
      if (!res.ok) throw new Error(`FRED ${series}: ${body.error_message ?? res.status}`);
      return (body.observations ?? []).filter((o) => o.value !== '.').map((o) => ({ date: o.date, value: Number(o.value) }));
    },
    // Rates change monthly at most; twice a day is plenty.
    { ttlMs: 12 * 3_600_000, serveStaleOnError: true }
  );
}

export async function liveRates(): Promise<RateBook> {
  const book: RateBook = {};
  for (const [ccy, s] of Object.entries(RATE_SERIES)) {
    book[ccy] = { monthly: await fredSeries(s.monthly), daily: s.daily ? await fredSeries(s.daily) : [] };
  }
  return book;
}

// ---- Weekly tracker -------------------------------------------------------------

/** Every pair is tracked (more evidence, faster); only published pairs are shown. */
const TRACKED: PairCode[] = [...PAIRS, ...RESEARCH_PAIRS];
const DIR = (s: number): Direction => (s > 0 ? 'LONG' : s < 0 ? 'SHORT' : 'NEUTRAL');
const SIGN: Record<Direction, number> = { LONG: 1, SHORT: -1, NEUTRAL: 0 };

/** Monday's open: the first H1 candle starting at or after the week start. */
function weekOpen(h1NewestFirst: Candle[], start: number): number | null {
  const first = [...h1NewestFirst]
    .filter((c) => candleTime(c) >= start && candleTime(c) < start + 5 * DAY)
    .sort((a, b) => candleTime(a) - candleTime(b))[0];
  return first ? first.open : null;
}

let lastAttempt = 0;

/**
 * Records this week's carry side for each pair (once, after Monday 00:00 UTC)
 * and settles last week's: exit at this Monday's open, plus a week of swap,
 * minus the spread when a position opened or flipped. Called by maintenance.
 */
export async function maintainCarry(now = new Date()) {
  if (!liveDataEnabled() || !process.env.FRED_API_KEY) return;
  const start = weekStartOf(now.getTime());
  // The Monday 00:00 candle must exist before Monday's open is known.
  if (now.getTime() < start.getTime() + 15 * 60_000) return;
  const weekKey = start.toISOString().slice(0, 10);
  const existing = await prisma.carryBias.findMany({ where: { weekKey } });
  if (existing.length >= TRACKED.length) return;
  // A provider failure retries at most hourly, not every maintenance pass.
  if (Date.now() - lastAttempt < 60 * 60_000) return;
  lastAttempt = Date.now();

  const rates = await liveRates();
  for (const pair of TRACKED) {
    if (existing.some((r) => r.pairCode === pair)) continue;
    try {
      const h1 = await fetchTimeframeCandles(pair, 'H1', start.getTime());
      const entry = weekOpen(h1, start.getTime());
      if (entry === null) continue;
      const dailyNewest = await fetchTimeframeCandles(pair, 'DAILY');
      // ATR20 of daily candles closed before the week opened.
      const closed = dailyNewest.filter((c) => candleTime(c) + DAY <= start.getTime()).slice(0, 21);
      const a = atr([...closed].reverse(), 20);
      const unitPips = a ? (a / pipSize(pair)) * Math.sqrt(5) : null;
      const side = carrySide(rates, pair, start.getTime());
      const rf = rateAt(rates, foreign(pair).ccy, start.getTime());
      const ru = rateAt(rates, 'USD', start.getTime());

      // Settle last week's row at this open.
      const prev = await prisma.carryBias.findFirst({
        where: { pairCode: pair, weekStart: { lt: start }, exitPrice: null },
        orderBy: { weekStart: 'desc' },
      });
      if (prev && prev.entryPrice !== null && start.getTime() - prev.weekStart.getTime() <= WEEK) {
        const dir = SIGN[prev.direction];
        const pricePips = (dir * (entry - prev.entryPrice)) / pipSize(pair);
        const swap = dir === 0 ? 0 : swapPips(pair, dir, prev.entryPrice, prev.foreignRate, prev.usdRate);
        await prisma.carryBias.update({
          where: { id: prev.id },
          data: {
            exitPrice: entry,
            pricePips: dir === 0 ? 0 : pricePips,
            swapPips: swap,
            resultUnits:
              dir === 0 || !prev.unitPips ? null : (pricePips + swap - prev.costPips) / prev.unitPips,
            closedAt: now,
          },
        });
      }
      // The spread is paid when a position opens or flips (holding costs nothing).
      const before = prev && start.getTime() - prev.weekStart.getTime() <= WEEK ? SIGN[prev.direction] : 0;
      const costPips = side !== 0 && side !== before ? EXECUTION_COST_PIPS[pair] : 0;
      await prisma.carryBias.create({
        data: {
          weekKey,
          weekStart: start,
          pairCode: pair,
          direction: DIR(side),
          foreignRate: rf,
          usdRate: ru,
          entryPrice: entry,
          unitPips,
          costPips,
        },
      });
    } catch (error) {
      console.warn(`Carry tracker: ${pair} skipped.`, error instanceof Error ? error.message : error);
    }
  }
}

// ---- Report -------------------------------------------------------------------------

export interface CarryReport {
  weekKey: string | null;
  /** This week's side for the published pairs. */
  current: {
    pairCode: string;
    direction: Direction;
    foreignCurrency: string;
    foreignRate: number | null;
    usdRate: number | null;
    /** What holding the carry side earns a year, before the broker's markup. */
    gapPct: number | null;
  }[];
  /** Every settled week since tracking began, all tracked pairs. */
  record: {
    since: string | null;
    weeks: number;
    positions: number;
    avgUnits: number | null;
    netUnits: number;
    upShare: number | null;
  };
  backtest: { sharpe: number; t: number; positiveYears: string };
}

export async function carryReport(): Promise<CarryReport> {
  const latest = await prisma.carryBias.findFirst({ orderBy: { weekStart: 'desc' } });
  const current = latest
    ? await prisma.carryBias.findMany({ where: { weekKey: latest.weekKey, pairCode: { in: PAIRS } }, orderBy: { pairCode: 'asc' } })
    : [];
  const settled = await prisma.carryBias.findMany({
    where: { resultUnits: { not: null } },
    orderBy: { weekStart: 'asc' },
  });
  const units = settled.map((r) => r.resultUnits!);
  return {
    weekKey: latest?.weekKey ?? null,
    current: current.map((r) => ({
      pairCode: r.pairCode,
      direction: r.direction,
      foreignCurrency: foreign(r.pairCode as PairCode).ccy,
      foreignRate: r.foreignRate,
      usdRate: r.usdRate,
      gapPct:
        r.foreignRate !== null && r.usdRate !== null && r.direction !== 'NEUTRAL'
          ? Number(Math.abs(r.foreignRate - r.usdRate).toFixed(2))
          : null,
    })),
    record: {
      since: settled[0]?.weekKey ?? null,
      weeks: new Set(settled.map((r) => r.weekKey)).size,
      positions: settled.length,
      avgUnits: units.length ? Number((units.reduce((a, b) => a + b, 0) / units.length).toFixed(3)) : null,
      netUnits: Number(units.reduce((a, b) => a + b, 0).toFixed(2)),
      upShare: units.length ? Number((units.filter((u) => u > 0).length / units.length).toFixed(2)) : null,
    },
    // Research reference (guide 5.11), so the forward record has a yardstick.
    backtest: { sharpe: 0.53, t: 1.5, positiveYears: '6 of 9' },
  };
}
