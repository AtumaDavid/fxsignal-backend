import { prisma } from '../prisma.js';

// Nigerian business news for the NGX picks. Public RSS feeds only: headline,
// link, date and the feed's own short summary. Each story is tagged with the
// listed companies it names, so the model can tie news to stocks. Feed text
// is untrusted input: it is stored and shown as data, never acted on.

export const FEEDS = [
  { source: 'Nairametrics', url: 'https://nairametrics.com/category/market-news/feed/' },
  { source: 'Nairametrics', url: 'https://nairametrics.com/feed/' },
  { source: 'BusinessDay', url: 'https://businessday.ng/feed/' },
  { source: 'Punch', url: 'https://punchng.com/topics/business/feed/' },
];

const SYNC_EVERY_MS = 2 * 60 * 60_000;
const KEEP_DAYS = 180;
let lastSync = 0;

export interface FeedItem {
  title: string;
  link: string;
  summary: string | null;
  publishedAt: Date;
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#8217': '’', '#8216': '‘',
  '#8220': '“', '#8221': '”', '#8211': '–', '#8212': '—', '#038': '&', '#8230': '…',
};

/** Strips CDATA, tags and common entities from one RSS field. */
export function cleanText(raw: string) {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#?\w+);/g, (m, e: string) =>
      ENTITIES[e] ?? (e.startsWith('#') && /^\#\d+$/.test(e) ? String.fromCharCode(Number(e.slice(1))) : m)
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/** Minimal RSS 2.0 reader: enough for WordPress-style feeds. */
export function parseRss(xml: string): FeedItem[] {
  const items: FeedItem[] = [];
  for (const block of xml.match(/<item[\s>][\s\S]*?<\/item>/g) ?? []) {
    const field = (name: string) => {
      const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
      return m ? cleanText(m[1]) : '';
    };
    const title = field('title');
    const link = field('link') || field('guid');
    const date = new Date(field('pubDate'));
    if (!title || !/^https?:\/\//.test(link) || Number.isNaN(date.getTime())) continue;
    const summary = field('description');
    items.push({
      title: title.slice(0, 300),
      link: link.slice(0, 600),
      summary: summary ? summary.slice(0, 600) : null,
      publishedAt: date,
    });
  }
  return items;
}

// ---- tagging -------------------------------------------------------------------

/** Names people actually write, for the most-traded companies. */
const KNOWN: Record<string, string[]> = {
  DANGCEM: ['Dangote Cement'],
  DANGSUGAR: ['Dangote Sugar'],
  MTNN: ['MTN Nigeria', 'MTN'],
  AIRTELAFRI: ['Airtel Africa', 'Airtel'],
  GTCO: ['GTCO', 'Guaranty Trust', 'GTBank'],
  ZENITHBANK: ['Zenith Bank', 'Zenith'],
  ACCESSCORP: ['Access Holdings', 'Access Bank'],
  FIRSTHOLDCO: ['First HoldCo', 'FirstHoldco', 'First Bank', 'FirstBank', 'FBN Holdings'],
  UBA: ['UBA', 'United Bank for Africa'],
  FIDELITYBK: ['Fidelity Bank'],
  STANBIC: ['Stanbic IBTC'],
  FCMB: ['FCMB'],
  WEMABANK: ['Wema Bank'],
  STERLINGNG: ['Sterling Financial', 'Sterling Bank'],
  SEPLAT: ['Seplat'],
  ARADEL: ['Aradel'],
  OANDO: ['Oando'],
  TOTAL: ['TotalEnergies Marketing'],
  CONOIL: ['Conoil'],
  BUACEMENT: ['BUA Cement'],
  BUAFOODS: ['BUA Foods'],
  WAPCO: ['Lafarge Africa', 'Lafarge'],
  NESTLE: ['Nestle Nigeria', 'Nestlé Nigeria'],
  NB: ['Nigerian Breweries'],
  GUINNESS: ['Guinness Nigeria'],
  INTBREW: ['International Breweries'],
  UNILEVER: ['Unilever Nigeria'],
  FLOURMILL: ['Flour Mills'],
  PRESCO: ['Presco'],
  OKOMUOIL: ['Okomu'],
  TRANSCORP: ['Transcorp'],
  TRANSCOHOT: ['Transcorp Hotels'],
  TRANSPOWER: ['Transcorp Power'],
  GEREGU: ['Geregu'],
  NAHCO: ['NAHCO'],
  JBERGER: ['Julius Berger'],
  CADBURY: ['Cadbury Nigeria'],
  PZ: ['PZ Cussons'],
  UACN: ['UAC of Nigeria', 'UACN'],
  NGXGROUP: ['NGX Group'],
  AIICO: ['AIICO'],
  CUSTODIAN: ['Custodian Investment'],
  ETERNA: ['Eterna'],
  JAIZBANK: ['Jaiz Bank'],
  ETI: ['Ecobank Transnational', 'Ecobank'],
};

const GENERIC = new Set([
  'NIGERIA', 'NIGERIAN', 'AFRICA', 'AFRICAN', 'INTERNATIONAL', 'NATIONAL', 'UNITED', 'FIRST', 'GREAT',
  'GROUP', 'HOLDINGS', 'HOLDING', 'INVESTMENT', 'INVESTMENTS', 'INDUSTRIES', 'GLOBAL', 'CAPITAL', 'ROYAL',
]);
const SUFFIX = /\b(PLC|LIMITED|LTD|NIGERIA|NIG|HOLDINGS?|COMPANY|CO|GROUP|INC|AND)\b\.?/gi;

/** Search terms per symbol: known aliases, else a distinctive form of the name. */
export function aliasesFor(companies: { symbol: string; name: string }[]) {
  const out = new Map<string, string[]>();
  for (const c of companies) {
    const known = KNOWN[c.symbol];
    if (known) {
      out.set(c.symbol, known);
      continue;
    }
    const core = c.name.replace(SUFFIX, ' ').replace(/\s+/g, ' ').trim();
    const words = core.split(' ').filter(Boolean);
    const terms: string[] = [];
    if (words.length >= 2 && core.length >= 8) terms.push(words.slice(0, 2).join(' '));
    else if (words.length === 1 && core.length >= 6 && !GENERIC.has(core.toUpperCase())) terms.push(core);
    if (terms.length) out.set(c.symbol, terms);
  }
  return out;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Symbols whose names appear in the text, as whole words. */
export function tagSymbols(text: string, aliases: Map<string, string[]>) {
  const found: string[] = [];
  for (const [symbol, terms] of aliases) {
    for (const t of terms) {
      // Single words (MTN, Zenith, Presco) must match case, so "zenith" or
      // "sterling" in ordinary prose does not count; longer names match any case.
      const caseSensitive = !t.includes(' ');
      const re = new RegExp(`(^|[^A-Za-z0-9])${escape(t)}(?![A-Za-z0-9])`, caseSensitive ? '' : 'i');
      if (re.test(text)) {
        found.push(symbol);
        break;
      }
    }
  }
  return found;
}

/** Market-wide stories worth keeping even when no company is named. */
const MARKET = /\b(NGX|stock market|equities|equity market|all[- ]share|bourse|stock exchange|dividend|interim|full[- ]year results|profit after tax|CBN|MPC|interest rate|monetary policy|inflation|naira|treasury bills?|FGN bonds?|Brent|crude oil|capital market|SEC Nigeria|listing|rights issue|recapitali[sz]ation)\b/i;

export function isRelevant(text: string, symbols: string[]) {
  return symbols.length > 0 || MARKET.test(text);
}

// ---- sync ------------------------------------------------------------------------

async function fetchFeed(url: string) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; FXSignal news reader)', Accept: 'application/rss+xml, text/xml' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseRss(await res.text());
}

/** Fetches every feed, keeps relevant stories, tags symbols. Returns rows added. */
export async function syncNews(force = false) {
  if (!force && Date.now() - lastSync < SYNC_EVERY_MS) return 0;
  lastSync = Date.now();
  const companies = await prisma.ngxCompany.findMany({ select: { symbol: true, name: true } });
  const aliases = aliasesFor(companies);
  let added = 0;
  for (const feed of FEEDS) {
    try {
      const items = await fetchFeed(feed.url);
      const rows = items
        .map((i) => {
          const symbols = tagSymbols(`${i.title} ${i.summary ?? ''}`, aliases);
          return { ...i, symbols };
        })
        .filter((i) => isRelevant(`${i.title} ${i.summary ?? ''}`, i.symbols))
        .map((i) => ({
          link: i.link,
          source: feed.source,
          title: i.title,
          summary: i.summary,
          symbols: i.symbols.join(','),
          publishedAt: i.publishedAt,
        }));
      if (rows.length) added += (await prisma.ngxNews.createMany({ data: rows, skipDuplicates: true })).count;
    } catch (error) {
      console.warn(`NGX news feed ${feed.url} failed:`, error instanceof Error ? error.message : error);
    }
  }
  await prisma.ngxNews.deleteMany({ where: { publishedAt: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) } } });
  if (added) console.log(`NGX news: ${added} new stories.`);
  return added;
}
