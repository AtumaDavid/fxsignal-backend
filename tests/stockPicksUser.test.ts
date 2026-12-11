import { describe, expect, it, vi } from 'vitest';

const day = (s: string) => new Date(`${s}T00:00:00Z`);
const pick = (id: number, runId: number, symbol: string, action: string, conviction: number, entry: number) => ({
  id, runId, symbol, action, conviction, entryPrice: entry, target: entry * 1.2, stop: entry * 0.9,
  rationale: `${symbol} reason`, catalysts: ['c'], risks: ['r'], indicators: { rsi14: 50 }, createdAt: day('2026-12-01'),
});
const runs = [
  { id: 2, horizon: 'WEEK', period: '2026-W50', status: 'DONE', priceDate: day('2026-12-10'), asiAtRun: 100, marketView: 'Banks lead.', model: 'secret-model', error: null, newsCount: 5, createdAt: new Date(), finishedAt: new Date(),
    picks: [pick(1, 2, 'GTCO', 'BUY', 80, 100), pick(2, 2, 'MTNN', 'BUY', 90, 200), pick(3, 2, 'UACN', 'AVOID', 60, 50),
      ...['A', 'B', 'C', 'D', 'E'].map((s, i) => pick(10 + i, 2, s, 'BUY', 10 + i, 10))] },
  { id: 1, horizon: 'WEEK', period: '2026-W49', status: 'DONE', priceDate: day('2026-12-03'), asiAtRun: 100, marketView: 'x', model: 'm', error: null, newsCount: 1, createdAt: new Date(Date.now() - 7 * 86_400_000), finishedAt: new Date(),
    picks: [pick(20, 1, 'GTCO', 'BUY', 70, 100)] },
];

vi.mock('../src/lib/prisma.js', () => ({
  prisma: {
    ngxPickRun: {
      findMany: async () => runs.map((r) => ({ id: r.id })),
      findUnique: async ({ where }: { where: { id: number } }) => runs.find((r) => r.id === where.id) ?? null,
    },
    ngxDailyPrice: {
      findMany: async () => [{ symbol: 'GTCO', date: day('2026-12-11'), close: 110, high: 111, low: 105 }],
    },
    ngxMarketDay: { findFirst: async () => ({ date: day('2026-12-11'), asi: 102 }) },
    ngxCompany: { findMany: async () => [{ symbol: 'GTCO', name: 'Guaranty Trust Holding', sector: 'FINANCIAL SERVICES' }] },
  },
}));

const { userPicks } = await import('../src/lib/ngx/picks.js');

describe('userPicks', () => {
  it('locks free users out of symbols and reasoning', async () => {
    const out = await userPicks('WEEK', false);
    expect(out.locked).toBe(true);
    expect(out.run).toEqual(expect.objectContaining({ period: '2026-W50', buyCount: 5 }));
    const text = JSON.stringify(out);
    expect(text).not.toContain('GTCO');
    expect(text).not.toContain('reason');
    expect(text).not.toContain('Banks lead');
  });

  it('gives Pro users the top five buys by conviction, the rest compact, and no internals', async () => {
    const out = await userPicks('WEEK', true);
    expect(out.locked).toBe(false);
    if (out.locked || !out.run || !('buys' in out.run)) throw new Error('expected unlocked run');
    expect(out.run.buys.map((p) => p.symbol)).toEqual(['MTNN', 'GTCO', 'E', 'D', 'C']);
    expect(out.run.others.map((p) => p.symbol)).toEqual(['UACN']);
    expect(out.run.buys[1].name).toBe('Guaranty Trust Holding');
    const text = JSON.stringify(out);
    expect(text).not.toContain('secret-model');
    expect(text).not.toContain('rsi14');
    expect(out.previous).toEqual(expect.objectContaining({ period: '2026-W49' }));
    expect(out.previous?.buyAvgReturn).toBeCloseTo(10, 5);
  });
});
