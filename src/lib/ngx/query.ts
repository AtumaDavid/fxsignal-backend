import { prisma } from '../prisma.js';
import { ngnMarketEnabled, ngnUsage } from './ngnMarket.js';

// Read side of the NGX data: everything comes from our own tables, so the
// routes never spend NGN Market calls.

/** Collector health: what is stored and the provider quota last seen. */
export async function ngxStatus() {
  const [lastDay, firstDay, days, stocks, prices, filings, lastFiling] = await Promise.all([
    prisma.ngxMarketDay.findFirst({ orderBy: { date: 'desc' } }),
    prisma.ngxMarketDay.findFirst({ orderBy: { date: 'asc' } }),
    prisma.ngxMarketDay.count(),
    prisma.ngxCompany.count(),
    prisma.ngxDailyPrice.count(),
    prisma.ngxDisclosure.count(),
    prisma.ngxDisclosure.findFirst({ orderBy: { disclosedAt: 'desc' } }),
  ]);
  return {
    enabled: ngnMarketEnabled(),
    usage: ngnUsage(),
    tradingDays: days,
    firstDay: firstDay?.date ?? null,
    lastDay: lastDay?.date ?? null,
    companies: stocks,
    priceRows: prices,
    disclosures: filings,
    lastDisclosureAt: lastFiling?.disclosedAt ?? null,
  };
}

/** Market summary: latest day, ASI history and the latest index values. */
export async function ngxMarket(days = 120) {
  const history = await prisma.ngxMarketDay.findMany({
    orderBy: { date: 'desc' },
    take: Math.min(Math.max(days, 1), 2000),
  });
  const latest = history[0] ?? null;
  const idx = latest
    ? await prisma.ngxIndexDay.findMany({ where: { date: latest.date }, orderBy: { symbol: 'asc' } })
    : [];
  return { latest, history: history.reverse(), indices: idx };
}

const SORTS = {
  symbol: (a: Row, b: Row) => a.symbol.localeCompare(b.symbol),
  change: (a: Row, b: Row) => (b.changePercent ?? -Infinity) - (a.changePercent ?? -Infinity),
  volume: (a: Row, b: Row) => (b.volume ?? 0) - (a.volume ?? 0),
  marketCap: (a: Row, b: Row) => (b.marketCap ?? 0) - (a.marketCap ?? 0),
} as const;
type Row = {
  symbol: string;
  changePercent: number | null;
  volume: number | null;
  marketCap: number | null;
};
export type NgxSort = keyof typeof SORTS;

/** Every stock on the latest stored trading day, with its company details. */
export async function ngxStocks(sort: NgxSort = 'marketCap', sector?: string) {
  const last = await prisma.ngxMarketDay.findFirst({ orderBy: { date: 'desc' } });
  const date =
    last?.date ??
    (await prisma.ngxDailyPrice.findFirst({ orderBy: { date: 'desc' } }))?.date;
  if (!date) return { date: null, stocks: [] };
  const [prices, companies] = await Promise.all([
    prisma.ngxDailyPrice.findMany({ where: { date } }),
    prisma.ngxCompany.findMany(),
  ]);
  const bySymbol = new Map(companies.map((c) => [c.symbol, c]));
  const stocks = prices
    .map((p) => {
      const c = bySymbol.get(p.symbol);
      return {
        symbol: p.symbol,
        name: c?.name ?? p.symbol,
        sector: c?.sector ?? null,
        close: p.close,
        prevClose: p.prevClose,
        high: p.high,
        low: p.low,
        changePercent: p.changePercent,
        volume: p.volume,
        marketCap: p.marketCap,
      };
    })
    .filter((s) => !sector || s.sector === sector)
    .sort(SORTS[sort] ?? SORTS.marketCap);
  return { date, stocks };
}

/** One stock: company details, daily history and its latest filings. */
export async function ngxStock(symbol: string, days = 365) {
  const sym = symbol.trim().toUpperCase();
  const [company, history, filings] = await Promise.all([
    prisma.ngxCompany.findUnique({ where: { symbol: sym } }),
    prisma.ngxDailyPrice.findMany({
      where: { symbol: sym },
      orderBy: { date: 'desc' },
      take: Math.min(Math.max(days, 1), 5000),
    }),
    prisma.ngxDisclosure.findMany({
      where: { symbol: sym },
      orderBy: { disclosedAt: 'desc' },
      take: 20,
    }),
  ]);
  if (!company && history.length === 0) return null;
  return { symbol: sym, company, history: history.reverse(), disclosures: filings };
}

/** Stored filings, newest first. */
export async function ngxDisclosures(opts: { symbol?: string; page?: number; limit?: number }) {
  const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
  const page = Math.max(opts.page ?? 1, 1);
  const where = opts.symbol ? { symbol: opts.symbol.trim().toUpperCase() } : {};
  const [items, total] = await Promise.all([
    prisma.ngxDisclosure.findMany({
      where,
      orderBy: { disclosedAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.ngxDisclosure.count({ where }),
  ]);
  return { items, page, limit, total };
}
