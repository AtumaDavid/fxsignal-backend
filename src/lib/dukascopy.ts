import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { PairCode } from './model.js';
import type { Candle, Timeframe } from './technical.js';

// ---- Dukascopy bid/ask history (backtest only) ---------------------------------
//
// Dukascopy publishes free historical bid and ask candles, with no account or
// key, from any country. Like the OANDA loader, each candle is the mid price
// with the closing spread kept on it, so a backtest trade pays the spread that
// was really there at its fill. Candles are UTC-aligned (daily at 00:00 UTC,
// H4 at 00/04/08...), matching the live engine's Twelve Data candles.
//
//   HISTORY_SOURCE=dukascopy npm run backtest:compare
//
// dukascopy-node is a dev dependency: never loaded by the running API.

const TIMEFRAME: Partial<Record<Timeframe, string>> = {
  DAILY: 'd1',
  H4: 'h4',
  H1: 'h1',
  M15: 'm15',
};
const HISTORY_DIR = resolve(process.cwd(), '.cache', 'history');

interface DukaCandle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

/** 1747008000000 → "2025-05-12 00:00:00" ("2025-05-12" for daily). */
function datetimeOf(ms: number, daily: boolean) {
  const iso = new Date(ms).toISOString();
  return daily ? iso.slice(0, 10) : iso.slice(0, 19).replace('T', ' ');
}

/** Mid OHLC from matching bid and ask candles, closing spread kept. */
export function joinBidAsk(bid: DukaCandle[], ask: DukaCandle[], daily: boolean): Candle[] {
  const asks = new Map(ask.map((c) => [c.timestamp, c]));
  const out: Candle[] = [];
  for (const b of bid) {
    const a = asks.get(b.timestamp);
    if (!a) continue;
    const candle: Candle = {
      datetime: datetimeOf(b.timestamp, daily),
      open: (b.open + a.open) / 2,
      high: (b.high + a.high) / 2,
      low: (b.low + a.low) / 2,
      close: (b.close + a.close) / 2,
      spread: a.close - b.close,
    };
    if ([candle.open, candle.high, candle.low, candle.close].every(Number.isFinite))
      out.push(candle);
  }
  return out.sort((x, y) => x.datetime.localeCompare(y.datetime));
}

/** Oldest-first bid/ask-derived candles for [from, to], cached on disk. */
export async function fetchDukascopyHistory(
  pair: PairCode,
  tf: Timeframe,
  from: Date,
  to: Date
): Promise<Candle[]> {
  const timeframe = TIMEFRAME[tf];
  if (!timeframe) throw new Error(`No Dukascopy timeframe for ${tf}.`);
  const file = resolve(
    HISTORY_DIR,
    `duka-${pair.replace('/', '')}-${tf}-${from.toISOString().slice(0, 10)}-${to.toISOString().slice(0, 10)}.json`
  );
  try {
    return JSON.parse(await readFile(file, 'utf8')) as Candle[];
  } catch {
    // Not downloaded yet.
  }
  // Loaded on demand so the API never needs the dev dependency.
  const { getHistoricalRates } = await import('dukascopy-node');
  const load = (priceType: 'bid' | 'ask') =>
    getHistoricalRates({
      instrument: pair.replace('/', '').toLowerCase() as never,
      dates: { from, to },
      timeframe: timeframe as never,
      priceType,
      format: 'json',
      volumes: false,
      batchSize: 10,
      pauseBetweenBatchesMs: 500,
      retryCount: 3,
    }) as unknown as Promise<DukaCandle[]>;
  const bid = await load('bid');
  const ask = await load('ask');
  const out = joinBidAsk(bid, ask, tf === 'DAILY');
  if (out.length === 0) throw new Error(`Dukascopy returned no ${pair} ${tf} candles.`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(out), 'utf8');
  return out;
}
