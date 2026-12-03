/**
 * Data for the swing research (scripts/swing-research.ts), all free:
 *
 * - Short-term interest rates per currency from FRED (FRED_API_KEY): OECD
 *   3-month rates (monthly), with the ECB deposit rate and SONIA (daily)
 *   where the monthly series stops early.
 * - CFTC "Traders in Financial Futures": weekly positions of leveraged funds
 *   (hedge funds, CTAs) in each currency future, from the yearly files.
 *
 *   npm run swing:import          # writes .cache/swing/{rates,cot}.json
 */
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { RATE_SERIES } from '../src/lib/carry.js';

const OUT = resolve(process.cwd(), '.cache', 'swing');
const FIRST_YEAR = Number(process.env.SWING_FROM_YEAR ?? 2014);
const UA = 'Mozilla/5.0 (X11; Linux x86_64) FXSignal research';

/** CFTC market names (prefix) for each currency's CME future. */
export const COT_MARKETS: Record<string, string> = {
  EUR: 'EURO FX - ',
  JPY: 'JAPANESE YEN - ',
  GBP: 'BRITISH POUND',
  AUD: 'AUSTRALIAN DOLLAR - ',
  CAD: 'CANADIAN DOLLAR - ',
};

/** BIS real broad effective exchange rates (monthly, CPI-based). */
const REER_SERIES: Record<string, string> = {
  USD: 'RBUSBIS', EUR: 'RBXMBIS', JPY: 'RBJPBIS', GBP: 'RBGBBIS', AUD: 'RBAUBIS', CAD: 'RBCABIS', NZD: 'RBNZBIS',
};

async function fred(series: string, start = `${FIRST_YEAR}-01-01`) {
  const key = process.env.FRED_API_KEY;
  if (!key) throw new Error('FRED_API_KEY is not set.');
  const params = new URLSearchParams({
    series_id: series,
    api_key: key,
    file_type: 'json',
    observation_start: start,
  });
  const res = await fetch(`https://api.stlouisfed.org/fred/series/observations?${params}`, {
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json()) as { observations?: { date: string; value: string }[]; error_message?: string };
  if (!res.ok) throw new Error(`FRED ${series}: ${body.error_message ?? res.status}`);
  return (body.observations ?? [])
    .filter((o) => o.value !== '.')
    .map((o) => ({ date: o.date, value: Number(o.value) }));
}

/** Splits one CSV line, honouring quoted fields. */
function csv(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    else if (ch === ',' && !quoted) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

async function cotYear(year: number) {
  const res = await fetch(`https://www.cftc.gov/files/dea/history/fut_fin_txt_${year}.zip`, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`CFTC ${year}: ${res.status}`);
  const zip = resolve(OUT, `cot-${year}.zip`);
  await writeFile(zip, Buffer.from(await res.arrayBuffer()));
  // One text file inside; unzip -p writes it to stdout.
  const text = execFileSync('unzip', ['-p', zip], { maxBuffer: 64 * 1024 * 1024 }).toString('utf8');
  const lines = text.split(/\r?\n/).filter(Boolean);
  const head = csv(lines[0]);
  const col = (name: string) => {
    const i = head.indexOf(name);
    if (i < 0) throw new Error(`CFTC ${year}: no column ${name}`);
    return i;
  };
  const [cName, cDate, cOi, cLong, cShort] = [
    col('Market_and_Exchange_Names'),
    col('Report_Date_as_YYYY-MM-DD'),
    col('Open_Interest_All'),
    col('Lev_Money_Positions_Long_All'),
    col('Lev_Money_Positions_Short_All'),
  ];
  const rows: { currency: string; date: string; openInterest: number; levLong: number; levShort: number }[] = [];
  for (const line of lines.slice(1)) {
    const f = csv(line);
    const currency = Object.entries(COT_MARKETS).find(([, prefix]) => f[cName]?.startsWith(prefix))?.[0];
    if (!currency) continue;
    rows.push({
      currency,
      date: f[cDate].slice(0, 10),
      openInterest: Number(f[cOi]),
      levLong: Number(f[cLong]),
      levShort: Number(f[cShort]),
    });
  }
  return rows;
}

async function main() {
  await mkdir(OUT, { recursive: true });

  const rates: Record<string, { monthly: { date: string; value: number }[]; daily: { date: string; value: number }[] }> = {};
  for (const [ccy, s] of Object.entries(RATE_SERIES)) {
    rates[ccy] = { monthly: await fred(s.monthly), daily: s.daily ? await fred(s.daily) : [] };
    const m = rates[ccy].monthly;
    console.log(`${ccy} rates: ${m.length} monthly (${m[0]?.date} → ${m[m.length - 1]?.date})${s.daily ? `, ${rates[ccy].daily.length} daily` : ''}`);
  }
  await writeFile(resolve(OUT, 'rates.json'), JSON.stringify(rates), 'utf8');

  // For scripts/carry-research.ts: risk-off gauge, US stocks (month-end
  // flows) and BIS real effective exchange rates (value).
  const macro = {
    vix: await fred('VIXCLS'),
    sp500: await fred('SP500'),
    reer: Object.fromEntries(
      await Promise.all(Object.entries(REER_SERIES).map(async ([ccy, id]) => [ccy, await fred(id, '2010-01-01')] as const))
    ),
  };
  console.log(`VIX ${macro.vix.length} days, S&P 500 ${macro.sp500.length} days, real exchange rates: ${Object.entries(macro.reer).map(([c, s]) => `${c} ${s.length}`).join(', ')}`);
  await writeFile(resolve(OUT, 'macro.json'), JSON.stringify(macro), 'utf8');

  const cot: Awaited<ReturnType<typeof cotYear>> = [];
  const thisYear = new Date().getUTCFullYear();
  for (let year = FIRST_YEAR; year <= thisYear; year += 1) {
    try {
      const rows = await cotYear(year);
      cot.push(...rows);
      console.log(`CFTC ${year}: ${rows.length} rows`);
    } catch (error) {
      console.warn(error instanceof Error ? error.message : error);
    }
  }
  cot.sort((a, b) => a.date.localeCompare(b.date) || a.currency.localeCompare(b.currency));
  const per = Object.keys(COT_MARKETS).map((c) => `${c} ${cot.filter((r) => r.currency === c).length}`).join(', ');
  console.log(`CFTC weeks per currency: ${per}`);
  await writeFile(resolve(OUT, 'cot.json'), JSON.stringify(cot), 'utf8');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
