// ---- NGN Market API client (Nigerian Exchange data) ---------------------------
//
// https://docs.ngnmarket.com — REST, `Authorization: Bearer ngm_…`, every
// response wrapped as { success, data, meta }. Plans gate endpoints (403
// PLAN_REQUIRED) and share one monthly call quota per account (429
// QUOTA_EXCEEDED); the free plan also caps bursts at 30 requests a minute.
//
// What the free plan covers, and what this app uses it for:
//   /market/status, /market/snapshot, /companies (every stock's price, day
//   range and volume), /indices, /disclosures.
// Price history (/companies/:symbol/chart, /indices/:symbol/chart) needs the
// Hobby plan or higher. Without it, collect.ts builds history by saving the
// free end-of-day snapshot once per trading day.

const BASE_URL = 'https://api.ngnmarket.com/v1';
const TIMEOUT_MS = 15_000;
/** Stay under the free plan's 30 requests/minute. */
const MAX_PER_MINUTE = 25;
/** Background jobs stop when the month's remaining calls fall to this. */
export const MONTHLY_RESERVE = 100;

export type NgnPlan = 'free' | 'hobby' | 'starter' | 'pro' | 'business' | 'enterprise';

export interface NgnMeta {
  plan?: NgnPlan;
  calls_used?: number;
  calls_remaining?: number;
  reset_at?: string;
  request_id?: string;
}

export class NgnMarketError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly requiredPlan?: string
  ) {
    super(message);
    this.name = 'NgnMarketError';
  }
  /** The endpoint needs a higher plan than this key has. */
  get planRequired() {
    return this.code === 'PLAN_REQUIRED';
  }
}

export function ngnMarketEnabled() {
  return Boolean(process.env.NGN_MARKET_API_KEY?.trim());
}

// ---- Usage + throttling ---------------------------------------------------------

let lastMeta: NgnMeta | null = null;
let blockedUntil = 0;
const recent: number[] = [];

/** Plan and quota as of the last response (null before the first call). */
export function ngnUsage(): NgnMeta | null {
  return lastMeta;
}

/** True when background work should leave the remaining calls alone. */
export function quotaLow() {
  return (
    lastMeta?.calls_remaining !== undefined &&
    lastMeta.calls_remaining <= MONTHLY_RESERVE
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function throttle() {
  for (;;) {
    const now = Date.now();
    while (recent.length && now - recent[0] >= 60_000) recent.shift();
    if (recent.length < MAX_PER_MINUTE) {
      recent.push(now);
      return;
    }
    await sleep(60_000 - (now - recent[0]) + 50);
  }
}

/** Test hook: forget usage, throttle and back-off state. */
export function resetNgnState() {
  lastMeta = null;
  blockedUntil = 0;
  recent.length = 0;
}

// ---- Transport --------------------------------------------------------------------

type Query = Record<string, string | number | boolean | undefined | null>;

export async function ngnGet<T>(path: string, query: Query = {}): Promise<T> {
  const key = process.env.NGN_MARKET_API_KEY?.trim();
  if (!key) throw new NgnMarketError('NGN_MARKET_API_KEY is not configured.', 0, 'NOT_CONFIGURED');
  if (Date.now() < blockedUntil) {
    throw new NgnMarketError(
      `NGN Market is rate-limited until ${new Date(blockedUntil).toISOString()}.`,
      429,
      'BACKING_OFF'
    );
  }

  const url = new URL(BASE_URL + path);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }

  await throttle();
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  let body: {
    success?: boolean;
    data?: T;
    meta?: NgnMeta;
    error?: { code?: string; message?: string; required_plan?: string } | string;
  };
  try {
    body = JSON.parse(text);
  } catch {
    throw new NgnMarketError(
      `NGN Market returned a non-JSON response (${response.status}): ${text.slice(0, 160)}`,
      response.status,
      'BAD_RESPONSE'
    );
  }
  if (body.meta) lastMeta = { ...lastMeta, ...body.meta };

  if (!response.ok || body.success === false) {
    const err = typeof body.error === 'object' ? body.error : { message: body.error };
    const code = err?.code ?? `HTTP_${response.status}`;
    if (response.status === 429) {
      // Monthly quota: wait for the reset; a burst limit clears within a minute.
      const reset = code === 'QUOTA_EXCEEDED' ? Date.parse(body.meta?.reset_at ?? '') : NaN;
      blockedUntil = Number.isFinite(reset) ? reset : Date.now() + 60_000;
    }
    throw new NgnMarketError(
      `NGN Market ${path} failed (${response.status} ${code}): ${err?.message ?? text.slice(0, 160)}`,
      response.status,
      code,
      err?.required_plan
    );
  }
  return body.data as T;
}

// ---- Endpoints (free plan) ----------------------------------------------------------

export interface NgnMarketStatus {
  is_open: boolean;
  status: 'open' | 'closed';
  reason: 'open' | 'weekend' | 'holiday' | 'pre_market' | 'after_hours';
  session?: { open_time: string; close_time: string; timezone: string };
  holiday?: { name: string; date: string } | null;
  next_open?: { date: string; datetime: string; label: string } | null;
  as_of?: string;
}

export function marketStatus() {
  return ngnGet<NgnMarketStatus>('/market/status');
}

export interface NgnSnapshot {
  /** Trading date, YYYY-MM-DD. */
  date: string;
  asi: number;
  asi_change: number;
  asi_change_percent: number;
  deals: number;
  volume: number;
  value_traded: number;
  market_cap: { equity: number; bonds: number; etfs: number; total: number };
  ytd_asi_change_percent?: number | null;
  breadth?: {
    advancers: number;
    decliners: number;
    unchanged: number;
    total: number;
    adv_dec_ratio: number | null;
  };
  updated_at?: string;
}

/** Whole-market summary for a trading day (latest when `date` is omitted). */
/** The snapshot's trading date comes back as a timestamp; keep YYYY-MM-DD. */
export async function marketSnapshot(date?: string) {
  const snap = await ngnGet<NgnSnapshot>('/market/snapshot', { date });
  return { ...snap, date: String(snap.date ?? '').slice(0, 10) };
}

export interface NgnCompany {
  id: number;
  symbol: string;
  name: string;
  logo_url?: string;
  sector?: string;
  sub_sector?: string;
  market_classification?: string;
  shares_outstanding?: number;
  website?: string;
  price: number;
  prev_close?: number;
  day_high?: number;
  day_low?: number;
  volume?: number;
  market_cap?: number;
  price_change?: number;
  price_change_percent?: number;
  change7dPercent?: number;
  change52wPercent?: number;
  high52wk?: number;
  low52wk?: number;
  last_updated?: string;
}

interface Paged<T> {
  data: T[];
  pagination: { page: number; limit: number; total: number; total_pages: number };
}

export function listCompanies(
  query: {
    page?: number;
    limit?: number;
    sector?: string;
    search?: string;
    sort?: string;
    order?: 'asc' | 'desc';
  } = {}
) {
  return ngnGet<Paged<NgnCompany>>('/companies', { limit: 200, ...query });
}

/** Every listed company with its latest price (one call per 200 companies). */
export async function allCompanies(maxPages = 5): Promise<NgnCompany[]> {
  const out: NgnCompany[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const res = await listCompanies({ page, limit: 200, sort: 'symbol', order: 'asc' });
    out.push(...(res.data ?? []));
    if (page >= (res.pagination?.total_pages ?? 1)) break;
  }
  return out;
}

export interface NgnIndex {
  symbol: string;
  name: string;
  value: number;
  change_pct: number;
}

/** Raw /indices rows: the live API nests the list and uses longer field names. */
interface RawIndex {
  symbol: string;
  index_name?: string;
  name?: string;
  current_value?: number;
  value?: number;
  price_change_percent?: number;
  change_pct?: number;
}

export function toIndex(r: RawIndex): NgnIndex {
  return {
    symbol: r.symbol,
    name: r.index_name ?? r.name ?? r.symbol,
    value: Number(r.current_value ?? r.value),
    change_pct: Number(r.price_change_percent ?? r.change_pct),
  };
}

export async function indices(): Promise<NgnIndex[]> {
  const raw = await ngnGet<RawIndex[] | { data: RawIndex[] }>('/indices');
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
  return list.filter((r) => r?.symbol).map(toIndex);
}

export interface NgnDisclosure {
  title: string;
  company_name: string;
  company_symbol: string;
  isin?: string;
  category: string | null;
  submission_type: string;
  document_url: string;
  disclosed_at: string;
  modified_at?: string;
}

interface DisclosurePage {
  data: NgnDisclosure[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    pages: number;
    has_next: boolean;
    has_prev: boolean;
  };
}

/** Official NGX filings, newest first. */
export function disclosures(
  query: {
    symbol?: string;
    type?: string;
    category?: string;
    search?: string;
    from?: string;
    to?: string;
    page?: number;
    limit?: number;
  } = {}
) {
  return ngnGet<DisclosurePage>('/disclosures', {
    sort: 'disclosed_at',
    order: 'desc',
    limit: 100,
    ...query,
  });
}

/** Plan, calls used and remaining this month. */
export function accountUsage() {
  return ngnGet<Record<string, unknown>>('/account/usage');
}

// ---- Endpoints (Hobby plan or higher) ---------------------------------------------

export interface NgnBar {
  date: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number;
  volume: number | null;
  valueTraded: number | null;
  vwap: number | null;
  trades: number | null;
}

interface ChartRowDetailed {
  timestamp?: number;
  date?: string;
  price?: number;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  volume?: number;
  value_traded?: number;
  vwap?: number;
  trade_count?: number;
  value?: number;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Normalises a detailed chart row (company or index) to a daily bar. */
export function toBar(row: ChartRowDetailed): NgnBar | null {
  const close = num(row.close) ?? num(row.price) ?? num(row.value);
  const date =
    row.date ?? (row.timestamp ? new Date(row.timestamp).toISOString().slice(0, 10) : null);
  if (close === null || !date) return null;
  return {
    date: date.slice(0, 10),
    open: num(row.open),
    high: num(row.high),
    low: num(row.low),
    close,
    volume: num(row.volume),
    valueTraded: num(row.value_traded),
    vwap: num(row.vwap),
    trades: num(row.trade_count),
  };
}

type ChartRange = { period?: '7d' | '30d' | '90d' | '1y' | '5y' | 'all'; from?: string; to?: string };

/** Daily price history for one stock. Needs Hobby (2y), Starter (5y) or Pro (all). */
export async function companyChart(symbol: string, range: ChartRange = { period: '1y' }) {
  const res = await ngnGet<{ data: ChartRowDetailed[]; statistics?: Record<string, unknown> }>(
    `/companies/${encodeURIComponent(symbol)}/chart`,
    { ...range, format: 'detailed' }
  );
  return (res.data ?? []).map(toBar).filter((b): b is NgnBar => b !== null);
}

/** Daily history for an index such as ASI or NGX30. Needs Hobby or higher. */
export async function indexChart(symbol: string, range: ChartRange = { period: '1y' }) {
  const res = await ngnGet<{ data: ChartRowDetailed[] }>(
    `/indices/${encodeURIComponent(symbol)}/chart`,
    { ...range, format: 'detailed' }
  );
  return (res.data ?? []).map(toBar).filter((b): b is NgnBar => b !== null);
}

export interface NgnNewsItem {
  title: string;
  link: string;
  source: string;
  pub_date: string;
  days_old?: number;
  guid?: string;
}

/** Press coverage of one company. Needs Starter or higher. */
export async function companyNews(symbol: string, limit = 10, maxAge = 30) {
  const res = await ngnGet<{ data: NgnNewsItem[] }>(
    `/companies/${encodeURIComponent(symbol)}/news`,
    { limit, maxAge }
  );
  return res.data ?? [];
}
