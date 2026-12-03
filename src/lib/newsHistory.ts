import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { LiveMarketEvent } from './liveData.js';

// ---- Past high-impact news, for the backtest only ------------------------------
//
// The live engine reads the calendar from Trading Economics. The backtest needs
// the same releases for past dates, from free official sources:
//
// - FOMC rate decisions: the Federal Reserve's meeting calendar (no key).
// - US data releases (NFP, CPI, GDP, retail sales): actual past release dates
//   from FRED, the St. Louis Fed's free API (FRED_API_KEY, free sign-up). Real
//   dates, so delays such as the 2025 government shutdown are right.
// - ForexFactory's weekly feed (no key, current week only, all currencies):
//   archived on every import, so the archive grows from now on.
//
// Everything is merged into .cache/news/history.json. Nothing is written to
// the database, so the app's own calendar is never touched.

const NEWS_DIR = resolve(process.cwd(), '.cache', 'news');
const HISTORY_FILE = resolve(NEWS_DIR, 'history.json');
const FF_ARCHIVE_FILE = resolve(NEWS_DIR, 'forexfactory-archive.json');
const USER_AGENT = 'Mozilla/5.0 (FXSignal backtest research)';

/** Wall-clock time in New York → UTC, with the DST offset of that date. */
export function newYorkToUtc(y: number, m: number, d: number, hh: number, mm: number): Date {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(guess));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asNy = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return new Date(guess + (guess - asNy));
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const monthIndex = (name: string) =>
  MONTHS.findIndex((m) => m.startsWith(name.trim().toLowerCase().slice(0, 3))) + 1;

/**
 * FOMC statements (14:00 New York) from the Fed's calendar page. Scheduled
 * meetings only: notation votes and other non-meeting rows are skipped.
 */
export function parseFomcCalendar(html: string): LiveMarketEvent[] {
  const out: LiveMarketEvent[] = [];
  const panels = html.split(/(\d{4}) FOMC Meetings/);
  // split with a capture group: [before, year, body, year, body, ...]
  for (let i = 1; i < panels.length; i += 2) {
    const year = Number(panels[i]);
    const body = panels[i + 1] ?? '';
    const rows = body.matchAll(
      /fomc-meeting__month[^>]*>\s*<strong>([^<]+)<\/strong>[\s\S]*?fomc-meeting__date[^>]*>([^<]+)</g
    );
    for (const [, monthText, dateText] of rows) {
      const date = dateText.trim();
      // "28-29", "17-18*", "30-1" (across months, with "Apr/May"). Skip "22 (notation vote)".
      const match = /^(\d{1,2})(?:-(\d{1,2}))?\*?$/.exec(date);
      if (!match) continue;
      const months = monthText.split('/');
      const month = monthIndex(months[months.length - 1]);
      if (month < 1) continue;
      const day = Number(match[2] ?? match[1]);
      const eventDate = newYorkToUtc(year, month, day, 14, 0);
      out.push({
        externalId: `fed-fomc-${eventDate.toISOString().slice(0, 10)}`,
        currency: 'USD',
        title: 'FOMC Rate Decision',
        eventDate,
        impact: 'HIGH',
        forecast: null,
        previousValue: null,
      });
    }
  }
  return out;
}

/**
 * The Fed's yearly history pages (years before the current calendar page):
 * headings like "January 29-30 Meeting - 2019" or "April/May 30-1 Meeting -
 * 2019". Unscheduled meetings and calls are skipped: their announcement time
 * is not the usual 14:00.
 */
export function parseFomcHistorical(html: string): LiveMarketEvent[] {
  const out: LiveMarketEvent[] = [];
  for (const [, monthText, first, last, year] of html.matchAll(
    /<h5[^>]*>\s*([A-Za-z/]+)\s+(\d{1,2})(?:-(\d{1,2}))?\s+Meeting\s*-\s*(\d{4})\s*<\/h5>/g
  )) {
    const months = monthText.split('/');
    const month = monthIndex(months[months.length - 1]);
    if (month < 1) continue;
    const eventDate = newYorkToUtc(Number(year), month, Number(last ?? first), 14, 0);
    out.push({
      externalId: `fed-fomc-${eventDate.toISOString().slice(0, 10)}`,
      currency: 'USD',
      title: 'FOMC Rate Decision',
      eventDate,
      impact: 'HIGH',
      forecast: null,
      previousValue: null,
    });
  }
  return out;
}

async function fedPage(path: string) {
  const res = await fetch(`https://www.federalreserve.gov/monetarypolicy/${path}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Fed ${path} ${res.status}`);
  return res.text();
}

/** FOMC decisions from `fromYear`: history pages before 2021, then the calendar page. */
export async function fetchFomcDecisions(fromYear = 2021): Promise<LiveMarketEvent[]> {
  const out = parseFomcCalendar(await fedPage('fomccalendars.htm'));
  const calendarYears = new Set(out.map((e) => e.eventDate.getUTCFullYear()));
  for (let year = fromYear; year < 2021; year += 1) {
    if (calendarYears.has(year)) continue;
    out.push(...parseFomcHistorical(await fedPage(`fomchistorical${year}.htm`)));
  }
  return out;
}

/** FRED release ids for the US prints that move every USD pair (08:30 New York). */
export const FRED_RELEASES: { id: number; title: string }[] = [
  { id: 50, title: 'Non-Farm Payrolls' },
  { id: 10, title: 'CPI' },
  { id: 53, title: 'GDP' },
  { id: 9, title: 'Retail Sales' },
];

export async function fetchFredReleases(
  from: Date,
  to: Date,
  apiKey: string
): Promise<{ events: LiveMarketEvent[]; names: Record<number, string> }> {
  const events: LiveMarketEvent[] = [];
  const names: Record<number, string> = {};
  for (const release of FRED_RELEASES) {
    const params = new URLSearchParams({
      release_id: String(release.id),
      api_key: apiKey,
      file_type: 'json',
      realtime_start: from.toISOString().slice(0, 10),
      realtime_end: to.toISOString().slice(0, 10),
      include_release_dates_with_no_data: 'false',
      limit: '1000',
    });
    const res = await fetch(`https://api.stlouisfed.org/fred/release/dates?${params}`, {
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json()) as {
      release_dates?: { release_id: number; release_name?: string; date: string }[];
      error_message?: string;
    };
    if (!res.ok) throw new Error(`FRED ${res.status}: ${body.error_message ?? 'request failed'}`);
    for (const row of body.release_dates ?? []) {
      if (row.release_name) names[release.id] = row.release_name;
      const [y, m, d] = row.date.split('-').map(Number);
      const eventDate = newYorkToUtc(y, m, d, 8, 30);
      events.push({
        externalId: `fred-${release.id}-${row.date}`,
        currency: 'USD',
        title: release.title,
        eventDate,
        impact: 'HIGH',
        forecast: null,
        previousValue: null,
      });
    }
  }
  return { events, names };
}

interface FfRow {
  title?: string;
  country?: string;
  date?: string;
  impact?: string;
  forecast?: string;
  previous?: string;
}

/** ForexFactory's weekly feed, merged into the local archive. Returns the archive. */
export async function archiveForexFactoryWeek(): Promise<LiveMarketEvent[]> {
  const archive = await readEvents(FF_ARCHIVE_FILE);
  const res = await fetch('https://nfs.faireconomy.media/ff_calendar_thisweek.json', {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`ForexFactory feed ${res.status}`);
  const rows = (await res.json()) as FfRow[];
  const impact = (s?: string) =>
    s === 'High' ? 'HIGH' : s === 'Medium' ? 'MEDIUM' : 'LOW';
  for (const row of rows) {
    if (!row.title || !row.country || !row.date) continue;
    const eventDate = new Date(row.date);
    if (Number.isNaN(eventDate.getTime())) continue;
    archive.push({
      externalId: `ff-${row.country}-${row.title}-${eventDate.toISOString()}`,
      currency: row.country.toUpperCase(),
      title: row.title,
      eventDate,
      impact: impact(row.impact),
      forecast: row.forecast || null,
      previousValue: row.previous || null,
    });
  }
  const merged = dedupe(archive);
  await writeEvents(FF_ARCHIVE_FILE, merged);
  return merged;
}

/**
 * Drops repeats: the same id, or the same currency's high-impact release
 * within 10 minutes from another source (e.g. FOMC from the Fed and from FF).
 */
export function dedupe(events: LiveMarketEvent[]): LiveMarketEvent[] {
  const byId = new Map<string, LiveMarketEvent>();
  for (const e of events) byId.set(e.externalId, e);
  const sorted = [...byId.values()].sort((a, b) => a.eventDate.getTime() - b.eventDate.getTime());
  const out: LiveMarketEvent[] = [];
  for (const e of sorted) {
    const twin = out.find(
      (o) =>
        o.currency === e.currency &&
        o.impact === 'HIGH' &&
        e.impact === 'HIGH' &&
        Math.abs(o.eventDate.getTime() - e.eventDate.getTime()) <= 10 * 60_000
    );
    if (!twin) out.push(e);
  }
  return out;
}

async function readEvents(file: string): Promise<LiveMarketEvent[]> {
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as (LiveMarketEvent & { eventDate: string })[];
    return raw.map((e) => ({ ...e, eventDate: new Date(e.eventDate) }));
  } catch {
    return [];
  }
}

async function writeEvents(file: string, events: LiveMarketEvent[]) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(events, null, 1), 'utf8');
}

export async function saveNewsHistory(events: LiveMarketEvent[]) {
  await writeEvents(HISTORY_FILE, dedupe(events));
}

/** The imported history for [from, to] (empty until `npm run news:import`). */
export async function loadNewsHistory(from: Date, to: Date): Promise<LiveMarketEvent[]> {
  return (await readEvents(HISTORY_FILE)).filter(
    (e) => e.eventDate >= from && e.eventDate <= to
  );
}
