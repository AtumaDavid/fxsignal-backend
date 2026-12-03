import { adminEmails } from './admin.js';
import { sendPlainEmail } from './alerts.js';
import { prisma } from './prisma.js';
import { emitToUser } from './realtime.js';

// ---- Research reviews the admin must not forget ---------------------------------
//
// The research (docs/technical-guide.md 5.7–5.12) left decisions that can only
// be made once enough live evidence exists. Each milestone below fixes, in
// advance, how much evidence is needed and what decision it informs, so the
// review is not tempted to move the goalposts. When one is due, every admin gets
// an in-app notification and an email, repeated monthly until an admin marks it
// reviewed on the Admin page.

const DAY = 86_400_000;
const REMIND_EVERY_MS = 30 * DAY;
const ADMIN_PATH = '/admin#research';

export interface Milestone {
  key: string;
  title: string;
  /** waiting: not enough evidence yet · due: review now · reviewed: done. */
  status: 'waiting' | 'due' | 'reviewed';
  have: number;
  need: number;
  unit: string;
  /** Rough date it becomes due at the current pace, if waiting. */
  eta: string | null;
  /** Current numbers, in words. */
  summary: string;
  /** The decision, fixed in advance. */
  decision: string;
  /** Commands or steps for the review. */
  howTo: string[];
  reviewedAt: string | null;
  note: string | null;
}

function meanT(xs: number[]) {
  const n = xs.length;
  if (n < 2) return { n, mean: n ? xs[0] : null, t: null };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
  return { n, mean, t: sd > 0 ? mean / (sd / Math.sqrt(n)) : null };
}

const f = (x: number | null, d = 2) => (x === null ? '—' : `${x > 0 ? '+' : ''}${x.toFixed(d)}`);

/** Linear projection of when `have` reaches `need`, from the pace since `since`. */
function eta(have: number, need: number, since: Date | null, now: Date) {
  if (have >= need || !since || have <= 0) return null;
  const perMs = have / Math.max(DAY, now.getTime() - since.getTime());
  return new Date(now.getTime() + (need - have) / perMs).toISOString().slice(0, 10);
}

type Draft = Omit<Milestone, 'status' | 'reviewedAt' | 'note'> & { ready: boolean };

async function carryMilestone(now: Date): Promise<Draft> {
  const rows = await prisma.carryBias.findMany({
    where: { closedAt: { not: null }, resultUnits: { not: null } },
    select: { weekKey: true, weekStart: true, resultUnits: true },
    orderBy: { weekStart: 'asc' },
  });
  const byWeek = new Map<string, number[]>();
  for (const r of rows) byWeek.set(r.weekKey, [...(byWeek.get(r.weekKey) ?? []), r.resultUnits!]);
  const weekly = [...byWeek.values()].map((v) => v.reduce((a, b) => a + b, 0) / v.length);
  const s = meanT(weekly);
  const need = 52;
  return {
    key: 'carry-year',
    title: 'Carry tracker: one year live',
    have: weekly.length,
    need,
    unit: 'settled weeks',
    eta: eta(weekly.length, need, rows[0]?.weekStart ?? null, now),
    ready: weekly.length >= need,
    summary: weekly.length
      ? `${weekly.length} weeks settled · ${f(s.mean, 3)} per week (portfolio, weekly-move units) · t ${f(s.t, 1)}. Backtest: +0.042 per week, t +1.5.`
      : 'No settled weeks yet. Needs FRED_API_KEY on the server; the first week is recorded on a Monday.',
    decision:
      'Positive live average after 52 weeks: publish carry as a weekly bias (still labelled low-confidence). Zero or negative: keep it as research or remove it. Do not change the rule and restart the clock.',
    howTo: ['Outlook page → Carry bias shows the same record.', 'Compare with docs/technical-guide.md 5.11.'],
  };
}

async function liveMilestone(now: Date): Promise<Draft> {
  const rows = await prisma.predictionOutcome.findMany({
    where: {
      status: { in: ['HIT', 'MISSED', 'BREAKEVEN', 'CLOSED_EARLY'] },
      movementPips: { not: null },
      prediction: { direction: { not: 'NEUTRAL' }, stopPips: { not: null } },
    },
    select: { movementPips: true, evaluatedAt: true, prediction: { select: { stopPips: true } } },
    orderBy: { evaluatedAt: 'asc' },
  });
  const rs = rows
    .map((r) => Number(r.movementPips) / Number(r.prediction.stopPips))
    .filter((r) => Number.isFinite(r));
  const s = meanT(rs);
  const need = 200;
  return {
    key: 'live-200',
    title: 'Intraday signals: 200 scored trades',
    have: rs.length,
    need,
    unit: 'scored trades',
    eta: eta(rs.length, need, rows[0]?.evaluatedAt ?? null, now),
    ready: rs.length >= need,
    summary: rs.length
      ? `${rs.length} scored · ${f(s.mean)}R per trade before costs (about −0.05R of costs per trade) · t ${f(s.t, 1)}. Backtest: −0.02R.`
      : 'No scored trades yet.',
    decision:
      'Average above +0.05R before costs: the live engine is beating its backtest; keep publishing and look for why. Otherwise: present the intraday calls as education and research only, not a strategy, and put the effort into carry.',
    howTo: ['Admin → Backtest, source "live" for the full breakdown.', 'Performance page for the same numbers by pair and session.'],
  };
}

async function paperMilestone(now: Date): Promise<Draft> {
  const rows = await prisma.paperSignal.findMany({
    where: { r: { not: null }, settledAt: { not: null } },
    select: { model: true, r: true, settledAt: true },
    orderBy: { settledAt: 'asc' },
  });
  const byModel = new Map<string, number[]>();
  for (const r of rows) byModel.set(r.model, [...(byModel.get(r.model) ?? []), Number(r.r)]);
  const need = 200;
  const parts = [...byModel.entries()].map(([m, rs]) => {
    const s = meanT(rs);
    return `${m}: ${rs.length} trades, ${f(s.mean)}R, t ${f(s.t, 1)}`;
  });
  return {
    key: 'paper-200',
    title: 'Paper trading: 200 settled trades',
    have: rows.length,
    need,
    unit: 'settled paper trades',
    eta: eta(rows.length, need, rows[0]?.settledAt ?? null, now),
    ready: rows.length >= need,
    summary: parts.length ? `${parts.join(' · ')} (after costs).` : 'No settled paper trades yet.',
    decision:
      'A paper model only replaces the live levels if it beats them by a clear margin (t above 2) over the same weeks. Otherwise keep the live levels.',
    howTo: ['Admin → Backtest, source "paper".'],
  };
}

function holdoutMilestone(carry: Draft): Draft {
  return {
    key: 'holdout-open',
    title: 'Open the locked holdout (once)',
    have: carry.have,
    need: carry.need,
    unit: 'settled carry weeks first',
    eta: carry.eta,
    ready: carry.ready,
    summary:
      '2024-10-17 → 2025-04-17 has never been looked at. It is a final, one-time check, to be run only after the carry review.',
    decision:
      'Run it once, write the numbers into docs/technical-guide.md, and accept them. If carry fails here as well as live, drop it. Never re-run with changed rules.',
    howTo: ['cd backend && npm run swing:import', 'HOLDOUT_ONLY=1 npm run backtest:carry'],
  };
}

function refreshMilestone(now: Date): Draft {
  // Each January: refresh the free data and re-run the research, in the open.
  const year = now.getUTCFullYear();
  const start = Date.UTC(year, 0, 15);
  const inWindow = now.getTime() >= start && now.getTime() < Date.UTC(year, 1, 28);
  const next = now.getTime() < start ? year : year + 1;
  return {
    key: `refresh-${inWindow ? year : next}`,
    title: `Yearly research refresh (${inWindow ? year : next})`,
    have: inWindow ? 1 : 0,
    need: 1,
    unit: 'January check',
    eta: inWindow ? null : `${next}-01-15`,
    ready: inWindow,
    summary: 'Another year of prices, rates and positioning to add to the research.',
    decision:
      'Update the result tables with the new year. Adding a year is not a reason to change a rule; it is a test of the ones already fixed.',
    howTo: ['cd backend && npm run swing:import', 'npm run backtest:carry', 'RESEARCH_PAIRS=1 npm run backtest:swing'],
  };
}

export async function researchReviews(now = new Date()): Promise<Milestone[]> {
  const carry = await carryMilestone(now);
  const drafts = [carry, holdoutMilestone(carry), await liveMilestone(now), await paperMilestone(now), refreshMilestone(now)];
  const saved = new Map(
    (await prisma.researchReview.findMany({ where: { key: { in: drafts.map((d) => d.key) } } })).map((r) => [r.key, r])
  );
  return drafts.map(({ ready, ...d }) => {
    const s = saved.get(d.key);
    return {
      ...d,
      status: s?.reviewedAt ? 'reviewed' : ready ? 'due' : 'waiting',
      reviewedAt: s?.reviewedAt?.toISOString() ?? null,
      note: s?.note ?? null,
    };
  });
}

export async function markReviewed(key: string, note: string | null, reviewed: boolean) {
  await prisma.researchReview.upsert({
    where: { key },
    create: { key, reviewedAt: reviewed ? new Date() : null, note },
    update: { reviewedAt: reviewed ? new Date() : null, note },
  });
}

/**
 * Reminds every admin of each due, unreviewed milestone: in the app and by
 * email, at most once a month per milestone. Runs with the maintenance loop.
 */
export async function remindResearchReviews(now = new Date()) {
  const due = (await researchReviews(now)).filter((m) => m.status === 'due');
  if (!due.length) return;
  const emails = [...adminEmails()];
  if (!emails.length) return;
  const admins = await prisma.user.findMany({
    where: { email: { in: emails, mode: 'insensitive' } },
    select: { id: true, email: true },
  });
  for (const m of due) {
    const row = await prisma.researchReview.findUnique({ where: { key: m.key } });
    if (row?.notifiedAt && now.getTime() - row.notifiedAt.getTime() < REMIND_EVERY_MS) continue;
    const title = `Research review due: ${m.title}`;
    const body = `${m.summary}\n\nDecision (fixed in advance): ${m.decision}`;
    for (const admin of admins) {
      await prisma.notification.create({ data: { userId: admin.id, kind: 'RESEARCH_REVIEW', title, body } });
      emitToUser(admin.id, 'notifications:changed');
      await sendPlainEmail(admin.email, title, body, ADMIN_PATH).catch((error: unknown) =>
        console.warn('Research reminder email failed.', error instanceof Error ? error.message : error)
      );
    }
    await prisma.researchReview.upsert({
      where: { key: m.key },
      create: { key: m.key, notifiedAt: now },
      update: { notifiedAt: now },
    });
  }
}
