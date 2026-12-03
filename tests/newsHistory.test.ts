import { describe, expect, it } from 'vitest';
import { dedupe, newYorkToUtc, parseFomcCalendar, parseFomcHistorical } from '../src/lib/newsHistory.js';
import { pipSize, decimals } from '../src/lib/market.js';

const row = (month: string, date: string) =>
  `<div class="fomc-meeting__month col-xs-5"><strong>${month}</strong></div>
   <div class="x"></div><div class="fomc-meeting__date col-xs-4">${date}</div>`;

describe('news history', () => {
  it('converts New York time to UTC across daylight saving', () => {
    expect(newYorkToUtc(2025, 1, 29, 14, 0).toISOString()).toBe('2025-01-29T19:00:00.000Z');
    expect(newYorkToUtc(2025, 7, 30, 14, 0).toISOString()).toBe('2025-07-30T18:00:00.000Z');
    expect(newYorkToUtc(2025, 6, 6, 8, 30).toISOString()).toBe('2025-06-06T12:30:00.000Z');
  });

  it('reads scheduled FOMC meetings and skips notation votes', () => {
    const html =
      '<h4>2025 FOMC Meetings</h4>' +
      row('January', '28-29') +
      row('March', '18-19*') +
      row('August', '22 (notation vote)') +
      row('Apr/May', '30-1');
    const events = parseFomcCalendar(html);
    expect(events.map((e) => e.eventDate.toISOString())).toEqual([
      '2025-01-29T19:00:00.000Z',
      '2025-03-19T18:00:00.000Z',
      '2025-05-01T18:00:00.000Z',
    ]);
    expect(events.every((e) => e.currency === 'USD' && e.impact === 'HIGH')).toBe(true);
  });

  it('reads the yearly history pages and skips unscheduled meetings', () => {
    const h = (t: string) => `<h5 class="panel-heading">${t}</h5>`;
    const events = parseFomcHistorical(
      h('January 29-30 Meeting - 2019') + h('April/May 30-1 Meeting - 2019') + h('October 4 (unscheduled) - 2019')
    );
    expect(events.map((e) => e.eventDate.toISOString())).toEqual([
      '2019-01-30T19:00:00.000Z',
      '2019-05-01T18:00:00.000Z',
    ]);
  });

  it('drops the same high-impact release from two sources', () => {
    const at = new Date('2025-07-30T18:00:00Z');
    const e = (id: string, ms = 0) => ({
      externalId: id, currency: 'USD', title: id, eventDate: new Date(at.getTime() + ms),
      impact: 'HIGH' as const, forecast: null, previousValue: null,
    });
    expect(dedupe([e('fed'), e('ff', 5 * 60_000), e('later', 3_600_000)]).map((x) => x.externalId)).toEqual(['fed', 'later']);
  });
});

describe('research pairs', () => {
  it('use 0.0001 pips except JPY-quoted pairs', () => {
    expect(pipSize('GBP/USD')).toBe(0.0001);
    expect(pipSize('USD/CAD')).toBe(0.0001);
    expect(pipSize('USD/JPY')).toBe(0.01);
    expect(decimals('AUD/USD')).toBe(5);
  });
});

describe('dukascopy bid/ask', () => {
  it('builds mid candles with the closing spread, matched by time', async () => {
    const { joinBidAsk } = await import('../src/lib/dukascopy.js');
    const t = Date.UTC(2025, 4, 12, 8);
    const bid = [{ timestamp: t, open: 1.3, high: 1.31, low: 1.29, close: 1.305 }, { timestamp: t + 900_000, open: 1, high: 1, low: 1, close: 1 }];
    const ask = [{ timestamp: t, open: 1.3002, high: 1.3102, low: 1.2902, close: 1.3052 }];
    const out = joinBidAsk(bid, ask, false);
    expect(out).toHaveLength(1);
    expect(out[0].datetime).toBe('2025-05-12 08:00:00');
    expect(out[0].close).toBeCloseTo(1.3051, 6);
    expect(out[0].spread).toBeCloseTo(0.0002, 6);
    expect(joinBidAsk(bid, ask, true)[0].datetime).toBe('2025-05-12');
  });
});

describe('ForexFactory live calendar', () => {
  it('keeps USD/EUR/JPY events with impact, drops holidays and other currencies', async () => {
    const { fromForexFactory } = await import('../src/lib/liveData.js');
    const nfp = fromForexFactory({ title: 'Non-Farm Employment Change', country: 'USD', date: '2026-12-04T08:30:00-05:00', impact: 'High', forecast: '150K', previous: '' });
    expect(nfp).toMatchObject({ currency: 'USD', impact: 'HIGH', forecast: '150K', previousValue: null });
    expect(nfp!.eventDate.toISOString()).toBe('2026-12-04T13:30:00.000Z');
    expect(nfp!.externalId).toBe('ff-USD-Non-Farm Employment Change-2026-12-04T13:30:00.000Z');
    expect(fromForexFactory({ title: 'Bank Holiday', country: 'JPY', date: '2026-12-03T00:00:00-05:00', impact: 'Holiday' })).toBeNull();
    expect(fromForexFactory({ title: 'CPI', country: 'GBP', date: '2026-12-03T02:00:00-05:00', impact: 'High' })).toBeNull();
    expect(fromForexFactory({ title: 'OPEC Meetings', country: 'All', date: '2026-11-29T05:15:00-05:00', impact: 'Medium' })).toBeNull();
  });
});
