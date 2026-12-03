import { beforeEach, describe, expect, it, vi } from 'vitest';

// In-memory stand-ins for the three tables the heads-up touches.
const db = vi.hoisted(() => ({
  events: [] as { currency: string; title: string; eventDate: Date; impact: string }[],
  notifications: [] as { userId: number; kind: string; title: string; body: string }[],
  users: [] as { id: number; email: string; alertPrefs: unknown; alertTargets: null; riskPrefs: null }[],
}));

vi.mock('../src/lib/prisma.js', () => ({
  prisma: {
    marketEvent: {
      findMany: async ({ where }: { where: { eventDate: { gte: Date; lte: Date } } }) =>
        db.events.filter(
          (e) => e.impact === 'HIGH' && e.eventDate >= where.eventDate.gte && e.eventDate <= where.eventDate.lte
        ),
    },
    notification: {
      findFirst: async ({ where }: { where: { kind: string; title: string } }) =>
        db.notifications.find((n) => n.kind === where.kind && n.title === where.title) ?? null,
      create: async ({ data }: { data: (typeof db.notifications)[number] }) => {
        db.notifications.push(data);
        return data;
      },
    },
    user: { findMany: async () => db.users },
    mt5Link: { findMany: async () => [] },
  },
}));

// A fresh module per test: the "already announced" memory is per process.
let announceUpcomingNews: (now?: Date) => Promise<void>;

const NOW = new Date('2026-12-04T13:00:00Z');
const at = (iso: string) => new Date(iso);

describe('big-news heads-up', () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ announceUpcomingNews } = await import('../src/lib/alerts.js'));
    db.events = [
      { currency: 'USD', title: 'Non-Farm Employment Change', eventDate: at('2026-12-04T13:30:00Z'), impact: 'HIGH' },
      { currency: 'USD', title: 'Unemployment Rate', eventDate: at('2026-12-04T13:30:00Z'), impact: 'HIGH' },
      { currency: 'GBP', title: 'BOE Gov Bailey Speaks', eventDate: at('2026-12-04T13:20:00Z'), impact: 'HIGH' },
      { currency: 'EUR', title: 'ECB President Lagarde Speaks', eventDate: at('2026-12-04T15:00:00Z'), impact: 'HIGH' },
    ];
    db.notifications = [];
    db.users = [
      { id: 1, email: 'in@example.com', alertPrefs: { events: { news: true } }, alertTargets: null, riskPrefs: null },
      { id: 2, email: 'off@example.com', alertPrefs: null, alertTargets: null, riskPrefs: null },
    ];
  });

  it('sends one grouped alert 30 minutes ahead, to opted-in users only', async () => {
    await announceUpcomingNews(NOW);
    expect(db.notifications).toHaveLength(1);
    const n = db.notifications[0];
    expect(n.userId).toBe(1);
    expect(n.kind).toBe('NEWS_SOON');
    expect(n.title).toBe('Big news at 13:30 UTC: USD Non-Farm Employment Change and USD Unemployment Rate');
    expect(n.body).toBe(
      'In 30 minutes. No new EUR/USD or USD/JPY signal entries 13:00–14:00 UTC. Expect fast moves and wider spreads.'
    );
  });

  it('does not repeat itself, even after a restart', async () => {
    await announceUpcomingNews(NOW);
    await announceUpcomingNews(new Date(NOW.getTime() + 60_000));
    expect(db.notifications).toHaveLength(1);
    // A fresh process has an empty memory; the stored notification still dedupes.
    vi.resetModules();
    const fresh = await import('../src/lib/alerts.js');
    await fresh.announceUpcomingNews(new Date(NOW.getTime() + 120_000));
    expect(db.notifications).toHaveLength(1);
  });

  it('skips releases less than 5 minutes away', async () => {
    db.events = [{ currency: 'USD', title: 'CPI m/m', eventDate: at('2026-12-04T13:03:00Z'), impact: 'HIGH' }];
    await announceUpcomingNews(NOW);
    expect(db.notifications).toHaveLength(0);
  });
});
