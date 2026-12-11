import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  allCompanies,
  companyChart,
  marketSnapshot,
  NgnMarketError,
  ngnUsage,
  quotaLow,
  resetNgnState,
  toBar,
  indices,
  type NgnCompany,
} from '../src/lib/ngx/ngnMarket.js';
import { disclosureRow, isEodWindow, lagosDate, priceRowFromCompany } from '../src/lib/ngx/collect.js';

const meta = { plan: 'free', calls_used: 10, calls_remaining: 2990, reset_at: '2027-01-01T00:00:00.000Z' };

function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('NGN Market client', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    resetNgnState();
    process.env.NGN_MARKET_API_KEY = 'ngm_test_key';
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.NGN_MARKET_API_KEY;
  });

  it('sends the bearer key, unwraps data and records the quota', async () => {
    fetchMock.mockResolvedValueOnce(
      reply(200, { success: true, data: { date: '2026-12-10', asi: 105432.18 }, meta })
    );
    const snap = await marketSnapshot();
    expect(snap.asi).toBe(105432.18);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://api.ngnmarket.com/v1/market/snapshot');
    expect(init.headers.Authorization).toBe('Bearer ngm_test_key');
    expect(ngnUsage()?.calls_remaining).toBe(2990);
    expect(quotaLow()).toBe(false);
  });

  it('cuts the snapshot timestamp to a trading date', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { success: true, data: { date: '2026-12-11T00:00:00.000Z', asi: 1 }, meta }));
    expect((await marketSnapshot()).date).toBe('2026-12-11');
  });

  it('reads the nested index list the live API returns', async () => {
    fetchMock.mockResolvedValueOnce(
      reply(200, { success: true, data: { data: [{ id: 5, symbol: 'NGX30', index_name: 'NGX 30', current_value: 8721.77, price_change_percent: -2.1776 }] }, meta })
    );
    expect(await indices()).toEqual([{ symbol: 'NGX30', name: 'NGX 30', value: 8721.77, change_pct: -2.1776 }]);
  });

  it('turns PLAN_REQUIRED into a typed error with the plan needed', async () => {
    fetchMock.mockResolvedValueOnce(
      reply(403, {
        success: false,
        error: { code: 'PLAN_REQUIRED', message: 'This endpoint requires a hobby plan or higher.', required_plan: 'hobby', current_plan: 'free' },
      })
    );
    const err = await companyChart('DANGCEM').catch((e) => e);
    expect(err).toBeInstanceOf(NgnMarketError);
    expect(err.planRequired).toBe(true);
    expect(err.requiredPlan).toBe('hobby');
  });

  it('backs off until the reset after QUOTA_EXCEEDED, without calling again', async () => {
    fetchMock.mockResolvedValueOnce(
      reply(429, { success: false, error: { code: 'QUOTA_EXCEEDED', message: 'Monthly quota used.' }, meta: { ...meta, calls_remaining: 0 } })
    );
    await expect(marketSnapshot()).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
    await expect(marketSnapshot()).rejects.toMatchObject({ code: 'BACKING_OFF' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(quotaLow()).toBe(true);
  });

  it('pages through every company', async () => {
    const co = (symbol: string) => ({ id: 1, symbol, name: symbol, price: 10 });
    fetchMock
      .mockResolvedValueOnce(reply(200, { success: true, data: { data: [co('A'), co('B')], pagination: { page: 1, limit: 200, total: 3, total_pages: 2 } }, meta }))
      .mockResolvedValueOnce(reply(200, { success: true, data: { data: [co('C')], pagination: { page: 2, limit: 200, total: 3, total_pages: 2 } }, meta }));
    const list = await allCompanies();
    expect(list.map((c) => c.symbol)).toEqual(['A', 'B', 'C']);
    expect(String(fetchMock.mock.calls[1][0])).toContain('page=2');
  });

  it('reports a non-JSON reply clearly', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }));
    await expect(marketSnapshot()).rejects.toMatchObject({ code: 'BAD_RESPONSE', status: 502 });
  });
});

describe('NGX chart rows', () => {
  it('normalises detailed rows and skips rows without a price', () => {
    expect(
      toBar({ timestamp: 1744243200000, date: '2026-04-10', price: 295, open: 293, high: 297.5, low: 292, close: 295, volume: 3821000, value_traded: 1128270500, vwap: 295.28, trade_count: 289 })
    ).toEqual({ date: '2026-04-10', open: 293, high: 297.5, low: 292, close: 295, volume: 3821000, valueTraded: 1128270500, vwap: 295.28, trades: 289 });
    // Index rows carry `value`, and may only have a timestamp.
    expect(toBar({ timestamp: Date.parse('2026-04-13T00:00:00Z'), value: 105000 })?.date).toBe('2026-04-13');
    expect(toBar({ date: '2026-04-14' })).toBeNull();
  });
});

describe('NGX collector rules', () => {
  it('uses Lagos time (UTC+1) for the trading date and the capture window', () => {
    // 23:30 UTC Thursday = 00:30 Friday in Lagos.
    expect(lagosDate(new Date('2026-12-10T23:30:00Z'))).toBe('2026-12-11');
    // 15:59 UTC = 16:59 WAT: too early. 16:00 UTC = 17:00 WAT: due.
    expect(isEodWindow(new Date('2026-12-10T15:59:00Z'))).toBe(false);
    expect(isEodWindow(new Date('2026-12-10T16:00:00Z'))).toBe(true);
    // Saturday in Lagos: never.
    expect(isEodWindow(new Date('2026-12-12T18:00:00Z'))).toBe(false);
  });

  it('builds a daily row from the free company list', () => {
    const c: NgnCompany = { id: 1, symbol: ' dangcem ', name: 'Dangote Cement', price: 480, prev_close: 470, day_high: 485, day_low: 468, volume: 1200000, market_cap: 8.1e12, price_change_percent: 2.13 };
    expect(priceRowFromCompany(c, '2026-12-10')).toMatchObject({
      symbol: 'DANGCEM', date: '2026-12-10', close: 480, prevClose: 470, high: 485, low: 468, changePercent: 2.13, source: 'snapshot',
    });
    expect(priceRowFromCompany({ ...c, price: 0 }, '2026-12-10')).toBeNull();
  });

  it('keeps filings with a document link and a valid date', () => {
    const d = { title: 'Q3 results', company_name: 'GTCO', company_symbol: 'gtco', category: 'financial_statements', submission_type: 'Financial Statements', document_url: 'https://doclib.ngxgroup.com/x.pdf', disclosed_at: '2026-12-09T14:00:00Z' };
    expect(disclosureRow(d)).toMatchObject({ symbol: 'GTCO', documentUrl: d.document_url });
    expect(disclosureRow({ ...d, disclosed_at: 'not a date' })).toBeNull();
    expect(disclosureRow({ ...d, document_url: '' })).toBeNull();
  });
});
