import { describe, expect, it } from 'vitest';
import { aliasesFor, cleanText, isRelevant, parseRss, tagSymbols } from '../src/lib/ngx/news.js';
import { computeIndicators, rsi } from '../src/lib/ngx/indicators.js';
import { inRunWindow, periodKey, sanitizePick, scorePick } from '../src/lib/ngx/picks.js';

const RSS = `<?xml version="1.0"?><rss><channel>
<item><title><![CDATA[GTCO posts N1.2trn profit; Zenith Bank shares rally]]></title>
<link>https://example.ng/gtco-profit</link><pubDate>Thu, 10 Dec 2026 09:00:00 +0000</pubDate>
<description><![CDATA[<p>Guaranty Trust Holding &amp; others&#8230;</p>]]></description></item>
<item><title>Bad date</title><link>https://example.ng/x</link><pubDate>not a date</pubDate></item>
<item><title>No link</title><pubDate>Thu, 10 Dec 2026 09:00:00 +0000</pubDate></item>
</channel></rss>`;

describe('NGX news', () => {
  it('parses RSS items and drops broken ones', () => {
    const items = parseRss(RSS);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      title: 'GTCO posts N1.2trn profit; Zenith Bank shares rally',
      link: 'https://example.ng/gtco-profit',
      summary: 'Guaranty Trust Holding & others…',
    });
    expect(items[0].publishedAt.toISOString()).toBe('2026-12-10T09:00:00.000Z');
  });

  it('cleans tags and entities', () => {
    expect(cleanText('<b>Dangote</b> &amp; BUA&#8217;s   plans')).toBe('Dangote & BUA’s plans');
  });

  it('tags companies by known names and by distinctive names, as whole words', () => {
    const aliases = aliasesFor([
      { symbol: 'GTCO', name: 'GUARANTY TRUST HOLDING COMPANY PLC' },
      { symbol: 'ZENITHBANK', name: 'ZENITH BANK PLC' },
      { symbol: 'MTNN', name: 'MTN NIGERIA COMMUNICATIONS PLC' },
      { symbol: 'STERLINGNG', name: 'STERLING FINANCIAL HOLDINGS COMPANY PLC' },
      { symbol: 'MECURE', name: 'MECURE INDUSTRIES PLC' },
    ]);
    expect(tagSymbols('GTCO posts profit; Zenith Bank shares rally', aliases).sort()).toEqual(['GTCO', 'ZENITHBANK']);
    // "MTN" must be upper case and a whole word; "pound sterling" is not the bank.
    expect(tagSymbols('Smtn happened to the pound sterling', aliases)).toEqual([]);
    expect(tagSymbols('MTN Nigeria raises tariffs', aliases)).toEqual(['MTNN']);
    expect(tagSymbols('Mecure Industries lists new shares', aliases)).toEqual(['MECURE']);
    expect(tagSymbols('Brokers like Zenith; prices at their zenith', aliases)).toEqual(['ZENITHBANK']);
  });

  it('keeps market-wide stories and drops unrelated ones', () => {
    expect(isRelevant('CBN holds interest rate at MPC meeting', [])).toBe(true);
    expect(isRelevant('Lagos traffic update', [])).toBe(false);
    expect(isRelevant('Anything', ['GTCO'])).toBe(true);
  });
});

describe('NGX indicators', () => {
  const bars = (closes: number[]) =>
    closes.map((close, i) => ({ date: `2026-01-${String(i + 1).padStart(2, '0')}`, close, high: close, low: close, volume: 1000 }));

  it('needs enough history for each value', () => {
    const ind = computeIndicators(bars([10, 11, 12]));
    expect(ind).toMatchObject({ days: 3, ret5: null, sma20: null, rsi14: null, maxDrawdown: null });
  });

  it('computes returns, averages and drawdown', () => {
    const closes = Array.from({ length: 30 }, (_, i) => 100 + i);
    const ind = computeIndicators(bars(closes));
    expect(ind.ret5).toBeCloseTo(((129 - 124) / 124) * 100, 2);
    expect(ind.sma20).toBeCloseTo(119.5, 2);
    expect(ind.rsi14).toBe(100);
    expect(ind.maxDrawdown).toBe(0);
    expect(ind.volRatio).toBe(1);
  });

  it('RSI is 50 on a flat series and low on a falling one', () => {
    expect(rsi(Array(20).fill(5))).toBe(50);
    expect(rsi(Array.from({ length: 20 }, (_, i) => 100 - i))).toBe(0);
  });
});

describe('NGX picks', () => {
  it('keys runs by Lagos week, month and quarter', () => {
    const now = new Date('2026-12-07T08:00:00Z'); // Monday 09:00 Lagos
    expect(periodKey('WEEK', now)).toBe('2026-W50');
    expect(periodKey('MONTH', now)).toBe('2026-12');
    expect(periodKey('QUARTER', now)).toBe('2026-Q4');
    expect(periodKey('LONG', now)).toBe('2026-Q4-L');
    // 23:30 UTC on 31 Dec is already 1 Jan in Lagos.
    expect(periodKey('MONTH', new Date('2026-12-31T23:30:00Z'))).toBe('2027-01');
  });

  it('runs on weekday evenings from 18:00 Lagos', () => {
    expect(inRunWindow(new Date('2026-12-07T16:59:00Z'))).toBe(false); // 17:59 Lagos
    expect(inRunWindow(new Date('2026-12-07T17:00:00Z'))).toBe(true);  // 18:00 Lagos
    expect(inRunWindow(new Date('2026-12-12T10:00:00Z'))).toBe(false); // Saturday
  });

  it('drops levels on the wrong side of the entry or in the wrong units', () => {
    const base = { symbol: ' gtco ', conviction: 120, rationale: ' ok ', catalysts: [' a '], risks: [] };
    expect(sanitizePick({ ...base, action: 'BUY', target: 120, stop: 95 }, 100)).toMatchObject({
      symbol: 'GTCO', conviction: 100, target: 120, stop: 95, catalysts: ['a'],
    });
    expect(sanitizePick({ ...base, action: 'BUY', target: 90, stop: 105 }, 100)).toMatchObject({ target: null, stop: null });
    expect(sanitizePick({ ...base, action: 'SELL', target: 85, stop: 110 }, 100)).toMatchObject({ target: 85, stop: 110 });
    expect(sanitizePick({ ...base, action: 'BUY', target: 12000, stop: null }, 100)).toMatchObject({ target: null });
  });

  it('scores a buy: return, index and the first level touched', () => {
    const pick = { action: 'BUY', entryPrice: 100, target: 110, stop: 95 };
    const bars = [
      { date: '2026-12-08', close: 104, high: 105, low: 101 },
      { date: '2026-12-09', close: 111, high: 112, low: 103 },
      { date: '2026-12-10', close: 108, high: 109, low: 107 },
    ];
    expect(scorePick(pick, bars, { start: 1000, end: 1020 }, false)).toEqual({
      last: 108, lastDate: '2026-12-10', returnPct: 8, asiPct: 2, outcome: 'TARGET', outcomeDate: '2026-12-09',
      trail: [
        { date: '2026-12-08', close: 104, returnPct: 4, changePct: 4 },
        { date: '2026-12-09', close: 111, returnPct: 11, changePct: 6.73 },
        { date: '2026-12-10', close: 108, returnPct: 8, changePct: -2.7 },
      ],
    });
  });

  it('scores a sell as positive when the price falls, and stop wins a tie', () => {
    const sell = scorePick({ action: 'SELL', entryPrice: 100, target: 90, stop: 105 }, [{ date: 'd1', close: 95, high: 106, low: 89 }], { start: null, end: null }, true);
    expect(sell).toMatchObject({ returnPct: 5, outcome: 'STOP', asiPct: null });
    expect(scorePick({ action: 'BUY', entryPrice: 100, target: null, stop: null }, [], { start: 1, end: null }, true)).toMatchObject({
      outcome: 'ENDED', returnPct: null,
    });
  });
});
