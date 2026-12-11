import { prisma } from '../prisma.js';
import { syncNews } from './news.js';
import { clearStaleRuns, maintainPicks } from './picks.js';
import {
  allCompanies,
  disclosures,
  indices,
  marketSnapshot,
  ngnMarketEnabled,
  quotaLow,
  type NgnCompany,
  type NgnDisclosure,
} from './ngnMarket.js';

// ---- NGX collector -----------------------------------------------------------
//
// Runs from the 10-minute maintenance loop and spends very few calls:
//   - end of day (once per Lagos trading day, from 17:00 WAT, an hour after the
//     16:00 close): market snapshot + every company (1–2 pages) + indices
//     = about 4 calls a day;
//   - disclosures: every 6 hours, only filings newer than the latest stored
//     one = about 4 calls a day.
// Roughly 250 calls a month of the free plan's 3,000, leaving room for manual
// checks. Each step is idempotent, so restarts and retries are harmless.

const HOUR = 3_600_000;
const LAGOS_OFFSET_MS = HOUR; // WAT is UTC+1 all year (no daylight saving).
/** Capture after 17:00 Lagos time: prices refresh every 20 minutes until the 16:00 close. */
const EOD_HOUR_LAGOS = 17;
const DISCLOSURE_EVERY_MS = 6 * HOUR;
const RETRY_AFTER_FAILURE_MS = HOUR;

/** Calendar date in Lagos, YYYY-MM-DD. */
export function lagosDate(now: Date) {
  return new Date(now.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

/** A weekday in Lagos, after the end-of-day capture time. */
export function isEodWindow(now: Date) {
  const lagos = new Date(now.getTime() + LAGOS_OFFSET_MS);
  const day = lagos.getUTCDay();
  return day >= 1 && day <= 5 && lagos.getUTCHours() >= EOD_HOUR_LAGOS;
}

const finite = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** A stored daily row from one company in the free /companies list. */
export function priceRowFromCompany(c: NgnCompany, date: string) {
  const close = finite(c.price);
  if (close === null || close <= 0 || !c.symbol) return null;
  return {
    symbol: c.symbol.trim().toUpperCase(),
    date,
    open: null,
    high: finite(c.day_high),
    low: finite(c.day_low),
    close,
    prevClose: finite(c.prev_close),
    volume: finite(c.volume),
    valueTraded: null,
    marketCap: finite(c.market_cap),
    changePercent: finite(c.price_change_percent),
    change7dPercent: finite(c.change7dPercent),
    change52wPercent: finite(c.change52wPercent),
    high52w: finite(c.high52wk),
    low52w: finite(c.low52wk),
    source: 'snapshot',
  };
}

export function disclosureRow(d: NgnDisclosure) {
  const disclosedAt = new Date(d.disclosed_at);
  if (!d.document_url || Number.isNaN(disclosedAt.getTime())) return null;
  return {
    documentUrl: d.document_url,
    symbol: d.company_symbol ? d.company_symbol.trim().toUpperCase() : null,
    companyName: d.company_name ?? '',
    title: d.title ?? '',
    category: d.category ?? null,
    submissionType: d.submission_type ?? null,
    disclosedAt,
  };
}

// ---- End of day ---------------------------------------------------------------------

let eodDoneFor: string | null = null;
let lastEodAttempt = 0;

/**
 * Saves the trading day's market summary, every stock's closing price and the
 * indices. Returns the trading date captured (the snapshot's, which on a
 * holiday is the previous session) or null when nothing was due.
 */
export async function captureEndOfDay(now = new Date(), force = false) {
  const today = lagosDate(now);
  if (!force) {
    if (!isEodWindow(now) || eodDoneFor === today) return null;
    if (await prisma.ngxMarketDay.findUnique({ where: { date: today } })) {
      eodDoneFor = today;
      return null;
    }
    if (Date.now() - lastEodAttempt < RETRY_AFTER_FAILURE_MS || quotaLow()) return null;
  }
  lastEodAttempt = Date.now();

  const snap = await marketSnapshot();
  const date = snap.date;
  const companies = await allCompanies();
  const rows = companies
    .map((c) => priceRowFromCompany(c, date))
    .filter((r): r is NonNullable<typeof r> => r !== null);

  await prisma.$transaction([
    ...companies
      .filter((c) => c.symbol && c.name)
      .map((c) => {
        const data = {
          name: c.name,
          sector: c.sector ?? null,
          subSector: c.sub_sector ?? null,
          classification: c.market_classification ?? null,
          sharesOutstanding: finite(c.shares_outstanding),
        };
        return prisma.ngxCompany.upsert({
          where: { symbol: c.symbol.trim().toUpperCase() },
          create: { symbol: c.symbol.trim().toUpperCase(), ...data },
          update: data,
        });
      }),
    ...rows.map((r) =>
      prisma.ngxDailyPrice.upsert({
        where: { symbol_date: { symbol: r.symbol, date: r.date } },
        create: r,
        // A paid-chart row (with open and traded value) is kept over a snapshot.
        update: { ...r, open: undefined, valueTraded: undefined, source: undefined },
      })
    ),
  ]);

  const idx = await indices().catch(() => []);
  for (const i of idx) {
    const value = finite(i.value);
    if (!i.symbol || value === null) continue;
    await prisma.ngxIndexDay.upsert({
      where: { symbol_date: { symbol: i.symbol, date } },
      create: { symbol: i.symbol, date, name: i.name, value, changePercent: finite(i.change_pct) },
      update: { name: i.name, value, changePercent: finite(i.change_pct) },
    });
  }

  // Written last: its presence marks the day as fully captured.
  const day = {
    asi: snap.asi,
    asiChange: finite(snap.asi_change),
    asiChangePercent: finite(snap.asi_change_percent),
    deals: finite(snap.deals),
    volume: finite(snap.volume),
    valueTraded: finite(snap.value_traded),
    marketCapEquity: finite(snap.market_cap?.equity),
    advancers: finite(snap.breadth?.advancers),
    decliners: finite(snap.breadth?.decliners),
    unchanged: finite(snap.breadth?.unchanged),
  };
  await prisma.ngxMarketDay.upsert({ where: { date }, create: { date, ...day }, update: day });

  eodDoneFor = today;
  console.log(`NGX end of day ${date}: ${rows.length} stocks, ${idx.length} indices, ASI ${snap.asi}.`);
  return date;
}

// ---- Disclosures ----------------------------------------------------------------------

let lastDisclosureRun = 0;

/** Stores filings newer than the latest one on file (first run: last 30 days). */
export async function syncDisclosures(force = false, maxPages = 10) {
  if (!force && (Date.now() - lastDisclosureRun < DISCLOSURE_EVERY_MS || quotaLow())) return 0;
  lastDisclosureRun = Date.now();

  const latest = await prisma.ngxDisclosure.findFirst({ orderBy: { disclosedAt: 'desc' } });
  const since = latest
    ? new Date(latest.disclosedAt.getTime() - 24 * HOUR)
    : new Date(Date.now() - 30 * 24 * HOUR);
  const from = since.toISOString().slice(0, 10);

  let added = 0;
  for (let page = 1; page <= maxPages; page += 1) {
    const res = await disclosures({ from, page, limit: 100 });
    const rows = (res.data ?? [])
      .map(disclosureRow)
      .filter((r): r is NonNullable<typeof r> => r !== null);
    if (rows.length) {
      const { count } = await prisma.ngxDisclosure.createMany({ data: rows, skipDuplicates: true });
      added += count;
    }
    if (!res.pagination?.has_next) break;
  }
  if (added) console.log(`NGX disclosures: ${added} new since ${from}.`);
  return added;
}

/** Maintenance hook: no-op unless NGN_MARKET_API_KEY is set. */
let staleCleared = false;

export async function maintainNgx(now = new Date()) {
  if (!ngnMarketEnabled()) return;
  if (!staleCleared) {
    staleCleared = true;
    await clearStaleRuns().catch(() => undefined);
  }
  await syncNews().catch((error) =>
    console.warn('NGX news sync failed.', error instanceof Error ? error.message : error)
  );
  await captureEndOfDay(now).catch((error) =>
    console.warn('NGX end-of-day capture failed.', error instanceof Error ? error.message : error)
  );
  await syncDisclosures().catch((error) =>
    console.warn('NGX disclosure sync failed.', error instanceof Error ? error.message : error)
  );
  // Runs in the background: an AI run takes a minute or two and must not
  // hold up the rest of the 10-minute maintenance tick.
  void maintainPicks(now).catch((error) =>
    console.warn('NGX picks failed.', error instanceof Error ? error.message : error)
  );
}
