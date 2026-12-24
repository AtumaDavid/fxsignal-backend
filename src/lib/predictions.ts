import {
  Prisma,
  type Direction as PrismaDirection,
  type OutcomeSource as PrismaOutcomeSource,
  type OutcomeStatus as PrismaOutcomeStatus,
  type PredictionEngine as PrismaPredictionEngine,
  type WeeklyBias as PrismaWeeklyBias,
} from '@prisma/client';
import { prisma } from './prisma.js';
import {
  createEmptyDashboard,
  type DashboardData,
  type Direction,
  type EntryTrigger,
  type ReasonCode,
  type LifecycleStage,
  type LiveProgress,
  type NewsRisk,
  type OutcomeStatus,
  type MarketEvent,
  type PairCode,
  type Prediction,
  type TickerPrice,
  type TimeframeVote,
  type WeeklyBias,
  type WeeklyOutlook,
} from './model.js';
import {
  isForexOpen,
  nextMarketClose,
  nextMarketOpen,
  PAIRS,
  pipSize,
  roundToPip,
  sessionInfo,
  toPips,
  tradingWeekAnchor,
  tradingWindowAt,
  nextWindowStart,
  type TradingWindow,
  weekBounds,
  weekKeyFor,
} from './market.js';
import {
  analyzeTimeframe,
  buildDayTradeLevels,
  confluence,
  enforceMinRewardRisk,
  intradayConfluence,
  MAX_RISK_PIPS,
  MIN_REWARD_RISK,
  type Candle,
  type Confluence,
  type Timeframe,
  type TimeframeView,
} from './technical.js';
import {
  normalizeLevels,
  requestIntradayAnalysis,
  requestWeeklyAnalysis,
  type IntradayAiResult,
  type MtfPairContext,
  type WeeklyAiOutlook,
} from './ai.js';
import {
  aiAnalysisEnabled,
  candleTime,
  fetchLiveEvents,
  fetchMultiTimeframe,
  fetchTimeframeCandles,
  fetchWeekEvents,
  liveDataEnabled,
  type LiveMarketEvent,
  type MultiTimeframe,
} from './liveData.js';
import { peekStale } from './rateCache.js';
import { signalFeatures, type SignalFeatures } from './regime.js';
import { liveSpread, MAX_SPREAD_PIPS, pruneSpreadSamples } from './execution.js';
import { strategySnapshot, type StrategySnapshot } from './strategy.js';
import { creditUsage } from './rateCache.js';
import { paperModel, recordPaperSignal, settlePaperSignals } from './paper.js';
import {
  blackoutsFromJson,
  newsBlackouts,
  portfolioBlock,
  EXECUTION_COST_PIPS,
  type Blackout,
  type Exposure,
} from './risk.js';
import {
  buildZoneMap,
  planZoneTrade,
  roomCheck,
  zoneRange,
  type ZoneSourceSet,
} from './zones.js';
import { announceMyTradeClosed, announceSignalEvent } from './alerts.js';
import { emitToAll, emitToUser } from './realtime.js';
import { maintainCarry } from './carry.js';
import { maintainNgx } from './ngx/collect.js';
import { remindResearchReviews } from './researchReview.js';

const pairs: PairCode[] = [...PAIRS];

// Free-tier friendly: provider calls are rate-limited, so back off between AI
// generation attempts even when they fail (a failed attempt is retried by the
// background scheduler, not by every web refresh).
const AI_GENERATION_COOLDOWN_MS = 15 * 60_000;
let lastAiGenerationAttempt = 0;
const OUTLOOK_GENERATION_COOLDOWN_MS = 60 * 60_000;
let lastOutlookGenerationAttempt = 0;

const predictionWithOutcome = Prisma.validator<Prisma.PredictionDefaultArgs>()({
  include: { outcome: true },
});
type DbPrediction = Prisma.PredictionGetPayload<typeof predictionWithOutcome>;

function outcomeFromRow(row: DbPrediction['outcome']): Prediction['outcome'] {
  if (!row) return null;
  return {
    status: row.status as OutcomeStatus,
    resolvedPrice:
      row.resolvedPrice === null ? null : Number(row.resolvedPrice),
    movementPips: row.movementPips === null ? null : Number(row.movementPips),
    evaluatedAt: row.evaluatedAt?.toISOString() ?? null,
    source: row.source as 'LIVE' | 'DEMO',
    note: row.note,
    reasonCode: (row.reasonCode as ReasonCode | null) ?? null,
    fillPrice: row.fillPrice === null ? null : Number(row.fillPrice),
    filledAt: row.filledAt?.toISOString() ?? null,
  };
}

function strategyFromJson(value: unknown): Prediction['strategy'] {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as { version?: unknown; fingerprint?: unknown };
  return typeof v.version === 'string' && typeof v.fingerprint === 'string'
    ? { version: v.version, fingerprint: v.fingerprint }
    : null;
}

/** A call about to be stored: the full rule snapshot and features ride along. */
type PublishedPrediction = Prediction & {
  meta?: { strategy: StrategySnapshot; features: SignalFeatures };
};

function votesFromJson(value: unknown): TimeframeVote[] | null {
  if (!Array.isArray(value)) return null;
  const votes = value.filter(
    (v): v is TimeframeVote =>
      typeof v === 'object' &&
      v !== null &&
      typeof (v as TimeframeVote).timeframe === 'string'
  );
  return votes.length > 0 ? votes : null;
}

export function fromRow(row: DbPrediction): Prediction {
  return {
    id: String(row.id),
    pairCode: row.pairCode as PairCode,
    windowKey: row.windowKey,
    direction: row.direction as Direction,
    engine: row.engine as Prediction['engine'],
    modelName: row.modelName,
    confidence: row.confidence,
    entryLow: Number(row.entryLow),
    entryHigh: Number(row.entryHigh),
    targetPrice: Number(row.targetPrice),
    target1Price:
      row.target3Price === null
        ? null
        : roundToPip(
            row.pairCode as PairCode,
            firstTarget({
              entryLow: Number(row.entryLow),
              entryHigh: Number(row.entryHigh),
              invalidationPrice: Number(row.invalidationPrice),
            })
          ),
    target3Price: row.target3Price === null ? null : Number(row.target3Price),
    invalidationPrice: Number(row.invalidationPrice),
    rationale: row.rationale,
    factors: Array.isArray(row.factors)
      ? row.factors.filter(
          (factor): factor is string => typeof factor === 'string'
        )
      : [],
    session: row.session,
    playbook: row.playbook ?? null,
    timeframeBias: votesFromJson(row.timeframeBias),
    entryTrigger: row.entryTrigger === 'M15_CLOSE' ? 'M15_CLOSE' : 'TOUCH',
    blackouts: blackoutsFromJson(row.noEntryWindows),
    reasonCode: (row.reasonCode as ReasonCode | null) ?? null,
    strategy: strategyFromJson(row.strategy),
    stopPips: row.stopPips === null ? null : Number(row.stopPips),
    targetPips: row.targetPips === null ? null : Number(row.targetPips),
    riskReward: row.riskReward === null ? null : Number(row.riskReward),
    atrPips: row.atrPips === null ? null : Number(row.atrPips),
    continuesId: row.continuesId === null ? null : String(row.continuesId),
    validFrom: row.validFrom.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    outcome: outcomeFromRow(row.outcome),
  };
}

function eventFromRow(row: {
  id: number;
  currency: string;
  title: string;
  eventDate: Date;
  impact: MarketEvent['impact'];
  forecast: string | null;
  previousValue: string | null;
}): MarketEvent {
  return {
    id: String(row.id),
    currency: row.currency,
    title: row.title,
    eventDate: row.eventDate.toISOString(),
    impact: row.impact,
    forecast: row.forecast,
    previousValue: row.previousValue,
  };
}

function outlookFromRow(row: {
  id: number;
  weekKey: string;
  pairCode: string;
  bias: PrismaWeeklyBias;
  confidence: number;
  headline: string;
  narrative: string;
  supports: unknown;
  resistances: unknown;
  scenarios: unknown;
  catalysts: unknown;
  tradingPlan: string;
  engine: PrismaPredictionEngine;
  modelName: string | null;
  weekStart: Date;
  weekEnd: Date;
  createdAt: Date;
}): WeeklyOutlook {
  const numArray = (v: unknown): number[] =>
    Array.isArray(v) ? v.filter((n): n is number => typeof n === 'number') : [];
  const strArray = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
  const s = row.scenarios as {
    bull?: { trigger?: string; target?: number };
    base?: { trigger?: string; target?: number };
    bear?: { trigger?: string; target?: number };
  };
  return {
    id: String(row.id),
    weekKey: row.weekKey,
    pairCode: row.pairCode as PairCode,
    bias: row.bias as WeeklyBias,
    confidence: row.confidence,
    headline: row.headline,
    narrative: row.narrative,
    supports: numArray(row.supports),
    resistances: numArray(row.resistances),
    scenarios: {
      bull: { trigger: s?.bull?.trigger ?? '', target: s?.bull?.target ?? 0 },
      base: { trigger: s?.base?.trigger ?? '', target: s?.base?.target ?? 0 },
      bear: { trigger: s?.bear?.trigger ?? '', target: s?.bear?.target ?? 0 },
    },
    catalysts: strArray(row.catalysts),
    tradingPlan: row.tradingPlan,
    engine: row.engine as WeeklyOutlook['engine'],
    modelName: row.modelName,
    weekStart: row.weekStart.toISOString(),
    weekEnd: row.weekEnd.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

async function activePrediction(pairCode: PairCode, now: Date) {
  return prisma.prediction.findFirst({
    where: {
      pairCode,
      // Legacy "hold" rows are not signals of their own.
      continuesId: null,
      validFrom: { lte: now },
      expiresAt: { gt: now },
    },
    include: { outcome: true },
    orderBy: { createdAt: 'desc' },
  });
}

// ---- Deterministic (rule-based) day-trader core ------------------------------
// Always runs on real indicators. The AI refines this when available; when the
// AI is disabled or fails, these signals still publish with RULE_BASED.

export interface DeterministicSignal {
  pairCode: PairCode;
  direction: Direction;
  confidence: number;
  entryLow: number;
  entryHigh: number;
  targetPrice: number;
  invalidationPrice: number;
  rationale: string;
  factors: string[];
  playbook: string;
  votes: TimeframeVote[];
  stopPips: number;
  targetPips: number;
  riskReward: number;
  atrPips: number | null;
  price: number;
  confluence: Confluence;
  /** Which level model built it (names the engine version). */
  levelModel: 'zones' | 'atr';
  /** How the entry fills: M15_CLOSE for zone trades. */
  entryTrigger: EntryTrigger;
  /** High-impact news windows in which no entry may fill. */
  blackouts: Blackout[];
  /** Why it stands aside, on a Neutral call. */
  reasonCode: ReasonCode | null;
  /** Market conditions at publish, for analytics only. */
  features: SignalFeatures;
  /** The zone the trade is located at (zone model), e.g. "Daily support + H4 demand". */
  zone: { label: string; low: number; high: number; orderBlock: boolean } | null;
  /** Inputs to rebuild engine levels if the model review moves them badly. */
  levelInputs: {
    atr: number | null;
    swingHigh: number | null;
    swingLow: number | null;
  };
}

/** Asia window: minimum confidence for a published trade. */
const STRICT_MIN_CONFIDENCE = 70;
/** Most trades per pair per window (the first call plus one re-check). */
export const MAX_SIGNALS_PER_WINDOW = 2;

/** Engine version recorded on rule-built signals. */
const ENGINE_MODEL = {
  atr: 'ctx-h1-exec-v4',
  zones: 'ctx-zone-v4',
} as const;

/** Intraday model: Daily + H4 context, H1 execution, M15 confirmation. */
export const INTRADAY_TIMEFRAMES: Timeframe[] = ['DAILY', 'H4', 'H1', 'M15'];
/** H1 bars that define the execution structure (stop placement, atr model). */
const H1_STRUCTURE_BARS = 10;
/** Zone model: how far from price a zone may sit and still be traded this window. */
const ZONE_REACH_ATR = 1.5;
const ZONE_REACH_MIN_PIPS = 15;
/**
 * Direction and regime filters (spec: direction first). Each was tested on
 * its own in the backtest before being switched on; see
 * docs/technical-guide.md 5.6 for the results and which are live.
 */
export interface DirectionFilters {
  /** Daily and H4 must both point the trade's way (not just the weighted score). */
  contextAgreement?: boolean;
  /** H1 must agree with the context (not just "not oppose" it). */
  h1Aligned?: boolean;
  /** Minimum |weighted Daily+H4 score| to trade (the engine's own threshold is 15). */
  minContextScore?: number;
  /** Stand aside when H1 is choppy (efficiency ratio below 0.2 over 20 bars). */
  choppy?: boolean;
  /** Stand aside when H1 ATR is at least this multiple of its usual level (null = off). */
  maxAtrRatio?: number | null;
  /** Stand aside when H1 ATR is below this fraction of its median (compressed market). null = off. */
  minAtrRatio?: number | null;
  /** Stand aside when H1 efficiency ratio is below this (no directional momentum). null = off. */
  minEfficiency?: number | null;
  /** Stand aside when the H1 EMA20/50 crossover is older than this many bars (stale trend). null = off. */
  maxTrendAge?: number | null;
}

/**
 * Live defaults, each chosen by the development-period backtest (guide 5.6):
 * Daily+H4 agreement cut the loss from −22.5R to −6.6R over 290 trades and
 * improved 4 of 6 quarters; the 2× volatility guard is a small risk control
 * that did not hurt. H1 agreement, a stronger context score and the choppy
 * filter did not help and stay off.
 */
export const DEFAULT_FILTERS: Required<DirectionFilters> = {
  contextAgreement: true,
  h1Aligned: false,
  minContextScore: 15,
  choppy: false,
  maxAtrRatio: 2,
  minAtrRatio: null,
  minEfficiency: null,
  maxTrendAge: null,
};

/** Score each of Daily and H4 needs, in the trade's direction, to "agree". */
const CONTEXT_AGREE_SCORE = 15;

/** Setups within this many pips of structure are the same setup. */
const SETUP_BUCKET_PIPS = 5;

export function setupKey(
  pair: PairCode,
  direction: Direction,
  levelModel: 'atr' | 'zones',
  structure: number | null
): string {
  const bucket =
    structure === null
      ? 'x'
      : String(Math.round(structure / (SETUP_BUCKET_PIPS * pipSize(pair))));
  return `${pair}:${direction}:${levelModel}:${bucket}`;
}

/** Zone model: the stop is at least this many H1 ATRs from the entry midpoint. */
const ZONE_STOP_ATR = 0.6;

function catalystPenalty(
  events: LiveMarketEvent[],
  now: Date,
  until: Date = new Date(now.getTime() + 5 * 3_600_000)
): number {
  const windowEnd = until.getTime();
  let penalty = 0;
  for (const event of events) {
    const t = event.eventDate.getTime();
    if (t < now.getTime() - 30 * 60 * 1000 || t > windowEnd) continue;
    if (event.impact === 'HIGH') penalty += 10;
    else if (event.impact === 'MEDIUM') penalty += 3;
  }
  return Math.min(20, penalty);
}

export function buildDeterministicSignal(
  pair: PairCode,
  mtf: MultiTimeframe,
  events: LiveMarketEvent[],
  session: string,
  killzoneHint: string,
  now: Date,
  options: {
    /** Window end, for the catalyst look-ahead. */
    windowEnd?: Date;
    /** Lighter window (Asia): publish only fully aligned, high-confidence setups. */
    strict?: boolean;
    /** Re-check after a stop: H1 must positively agree with the context. */
    requireH1Aligned?: boolean;
    /**
     * atr (default): an ATR-sized zone around the current price, stop beyond
     * the recent H1 structure. zones: trade only from a higher-timeframe zone
     * (see zones.ts) — it backtested worse (docs/technical-guide.md 5.1), so
     * it is opt-in.
     */
    levelModel?: 'zones' | 'atr';
    /** Entry rule for the atr model (default M15_CLOSE; zones always use it). */
    entryTrigger?: EntryTrigger;
    /**
     * Stand aside when a higher-timeframe zone sits before the target
     * (zones: on unless false; atr: off unless true).
     */
    requireRoom?: boolean;
    /** Which zone sources to build (all by default). */
    zoneSources?: ZoneSourceSet;
    /** Direction and regime filters; see DirectionFilters. */
    filters?: DirectionFilters;
    /**
     * Research only (backtest): trade against the Daily/H4 call, with levels
     * built for that side. Every filter still applies to the original call.
     * The direction research found price moves against the call over 6–24 h.
     */
    fade?: boolean;
  } = {}
): DeterministicSignal | null {
  const levelModel = options.levelModel ?? 'atr';
  const views: TimeframeView[] = [];
  for (const tf of INTRADAY_TIMEFRAMES) {
    const candles = mtf[tf];
    if (!candles || candles.length < 5) continue;
    const view = analyzeTimeframe(pair, tf, candles);
    if (view) views.push(view);
  }
  const h1 = views.find((v) => v.timeframe === 'H1');
  const hasContext = views.some(
    (v) => v.timeframe === 'DAILY' || v.timeframe === 'H4'
  );
  if (!h1 || !hasContext) return null;

  const penalty = catalystPenalty(events, now, options.windowEnd);
  const conf = intradayConfluence(views, penalty);
  if (!conf) return null;
  // Why the call stands aside, when it does (first reason wins).
  let reasonCode: ReasonCode | null =
    conf.direction !== 'NEUTRAL'
      ? null
      : Math.abs(conf.score) >= 15
        ? 'H1_AGAINST'
        : 'CONTEXT_NEUTRAL';
  // Market conditions (labels, and the regime filters below).
  const byTf = (tf: Timeframe) => views.find((v) => v.timeframe === tf);
  const features = signalFeatures({
    contextScore: conf.score,
    daily: byTf('DAILY'),
    h4: byTf('H4'),
    h1Candles: mtf.H1 ?? [],
    newsInWindow:
      newsBlackouts(events, pair, now.getTime(), (options.windowEnd ?? now).getTime()).length > 0,
    direction: conf.direction,
  });
  const filters = { ...DEFAULT_FILTERS, ...(options.filters ?? {}) };
  if (conf.direction !== 'NEUTRAL') {
    const sign = conf.direction === 'LONG' ? 1 : -1;
    const agrees = (v?: TimeframeView) =>
      Boolean(v) && sign * v!.biasScore >= CONTEXT_AGREE_SCORE;
    if (Math.abs(conf.score) < filters.minContextScore) {
      reasonCode = 'CONTEXT_NEUTRAL';
      conf.notes.unshift(
        `Daily/H4 context (${conf.score}) is not strong enough (needs ${filters.minContextScore}).`
      );
      conf.direction = 'NEUTRAL';
    } else if (filters.contextAgreement && !(agrees(byTf('DAILY')) && agrees(byTf('H4')))) {
      reasonCode = 'CONTEXT_SPLIT';
      conf.notes.unshift(
        'Daily and H4 do not both point the same way — no trade until they agree.'
      );
      conf.direction = 'NEUTRAL';
    } else if (filters.h1Aligned && !conf.h1Aligned) {
      reasonCode = 'H1_NOT_ALIGNED';
      conf.notes.unshift(
        'H1 does not yet agree with the daily/H4 direction — wait for it.'
      );
      conf.direction = 'NEUTRAL';
    } else if (filters.choppy && features.choppy) {
      reasonCode = 'CHOPPY';
      conf.notes.unshift(
        `H1 is choppy (efficiency ${features.efficiency}) — price is going nowhere; stand aside.`
      );
      conf.direction = 'NEUTRAL';
    } else if (
      filters.maxAtrRatio !== null &&
      features.atrRatio !== null &&
      features.atrRatio >= filters.maxAtrRatio
    ) {
      reasonCode = 'EXTREME_VOLATILITY';
      conf.notes.unshift(
        `H1 volatility is ${features.atrRatio}× its usual level — stand aside until it settles.`
      );
      conf.direction = 'NEUTRAL';
    } else if (
      filters.minAtrRatio !== null &&
      features.atrRatio !== null &&
      features.atrRatio <= filters.minAtrRatio
    ) {
      reasonCode = 'LOW_VOLATILITY';
      conf.notes.unshift(
        `H1 volatility is only ${features.atrRatio}× its usual level — market is too compressed to reach targets.`
      );
      conf.direction = 'NEUTRAL';
    } else if (
      filters.minEfficiency !== null &&
      features.efficiency !== null &&
      features.efficiency < filters.minEfficiency
    ) {
      reasonCode = 'NO_MOMENTUM';
      conf.notes.unshift(
        `H1 efficiency is ${features.efficiency} — price is moving but not going anywhere; stand aside.`
      );
      conf.direction = 'NEUTRAL';
    } else if (
      filters.maxTrendAge !== null &&
      features.trendAge !== null &&
      features.trendAge > filters.maxTrendAge
    ) {
      reasonCode = 'STALE_TREND';
      conf.notes.unshift(
        `The H1 EMA crossover is ${features.trendAge} bars old — the trend may be exhausted; stand aside.`
      );
      conf.direction = 'NEUTRAL';
    }
  }
  if (conf.direction !== 'NEUTRAL') {
    if (
      options.strict &&
      (conf.confidence < STRICT_MIN_CONFIDENCE || !conf.h1Aligned)
    ) {
      reasonCode = 'STRICT_WINDOW';
      conf.notes.unshift(
        `${session} is a lighter window: only fully aligned setups (${STRICT_MIN_CONFIDENCE}%+ confidence, H1 aligned) are published.`
      );
      conf.direction = 'NEUTRAL';
    } else if (options.requireH1Aligned && !conf.h1Aligned) {
      reasonCode = 'H1_NOT_REALIGNED';
      conf.notes.unshift(
        'After a stop, H1 must clearly agree with the context again before a new entry.'
      );
      conf.direction = 'NEUTRAL';
    }
  }

  // Price from the confirmation timeframe (freshest), levels from H1.
  const price = views.find((v) => v.timeframe === 'M15')?.price ?? h1.price;
  const recentH1 = (mtf.H1 ?? []).slice(0, H1_STRUCTURE_BARS); // newest-first
  const swingHigh = recentH1.length
    ? Math.max(...recentH1.map((c) => c.high))
    : h1.swingHigh;
  const swingLow = recentH1.length
    ? Math.min(...recentH1.map((c) => c.low))
    : h1.swingLow;

  let direction: Direction = options.fade
    ? conf.direction === 'LONG'
      ? 'SHORT'
      : conf.direction === 'SHORT'
        ? 'LONG'
        : 'NEUTRAL'
    : conf.direction;
  const costPips = EXECUTION_COST_PIPS[pair];
  let levels = buildDayTradeLevels(
    pair,
    direction,
    price,
    h1.atr,
    swingHigh,
    swingLow,
    costPips
  );
  const notes = [...conf.notes];
  let zone: DeterministicSignal['zone'] = null;
  if (levelModel === 'zones' && direction !== 'NEUTRAL') {
    // Location: a higher-timeframe zone within reach of price, with room for
    // 2R before the next opposing zone; otherwise stand aside.
    const map = buildZoneMap(pair, mtf, price, now.getTime(), options.zoneSources);
    const result = planZoneTrade(pair, direction, map, {
      reach: Math.max(ZONE_REACH_MIN_PIPS * pipSize(pair), ZONE_REACH_ATR * (h1.atr ?? 0)),
      minR: MIN_REWARD_RISK,
      maxRiskPips: MAX_RISK_PIPS,
      // Same volatility floor as the ATR model's stop.
      minRisk: ZONE_STOP_ATR * (h1.atr ?? 0),
      requireRoom: options.requireRoom,
      costPips,
    });
    if (result.ok) {
      const { plan } = result;
      levels = {
        ...levels,
        entryLow: plan.entryLow,
        entryHigh: plan.entryHigh,
        invalidationPrice: plan.invalidationPrice,
        targetPrice: plan.targetPrice,
        tradeable: true,
        reason: null,
      };
      zone = {
        label: plan.orderBlock
          ? `H1 order block inside ${plan.zone.label.replace(/ \+ H1 bullish order block| \+ H1 bearish order block/g, '')}`
          : plan.zone.label,
        low: roundToPip(pair, plan.zone.low),
        high: roundToPip(pair, plan.zone.high),
        orderBlock: Boolean(plan.orderBlock),
      };
      notes.unshift(
        `Location: ${zone.label} (${zoneRange(pair, plan.zone)}).` +
          (plan.opposing
            ? ` Next opposing zone: ${plan.opposing.label} at ${zoneRange(pair, plan.opposing)}.`
            : '')
      );
    } else {
      notes.unshift(result.reason);
      reasonCode = result.code;
      direction = 'NEUTRAL';
      levels = buildDayTradeLevels(pair, direction, price, h1.atr, swingHigh, swingLow);
    }
  }
  if (levelModel === 'atr' && options.requireRoom && direction !== 'NEUTRAL' && levels.tradeable) {
    const map = buildZoneMap(pair, mtf, price, now.getTime(), options.zoneSources);
    const room = roomCheck(pair, direction, map, levels);
    if (!room.ok) {
      notes.unshift(room.reason);
      reasonCode = 'NO_ROOM';
      direction = 'NEUTRAL';
      levels = buildDayTradeLevels(pair, direction, price, h1.atr, swingHigh, swingLow);
    }
  }
  const entryTrigger: EntryTrigger =
    levelModel === 'zones' ? 'M15_CLOSE' : (options.entryTrigger ?? 'M15_CLOSE');
  // High-impact releases in the window: no entry may fill inside them.
  const blackouts =
    direction === 'NEUTRAL'
      ? []
      : newsBlackouts(
          events,
          pair,
          now.getTime(),
          (options.windowEnd ?? new Date(now.getTime() + 5 * 3_600_000)).getTime()
        );
  if (blackouts.length > 0)
    notes.push(
      `No entry ${blackouts
        .map(
          (b) =>
            `${new Date(b.from).toISOString().slice(11, 16)}–${new Date(b.to).toISOString().slice(11, 16)} UTC (${b.title})`
        )
        .join(', ')}.`
    );
  if (!levels.tradeable) {
    // Structure too wide for 1:2 — say so and stand aside instead of
    // publishing a worse ratio.
    reasonCode = 'STOP_TOO_WIDE';
    notes.unshift(
      levels.reason ?? 'Setup does not offer 1:2 — standing aside.'
    );
    direction = 'NEUTRAL';
    levels = buildDayTradeLevels(
      pair,
      direction,
      price,
      h1.atr,
      swingHigh,
      swingLow
    );
  }
  const guarded = normalizeLevels({
    pairCode: pair,
    direction,
    entryLow: levels.entryLow,
    entryHigh: levels.entryHigh,
    targetPrice: levels.targetPrice,
    invalidationPrice: levels.invalidationPrice,
  });

  const contextWord =
    conf.score >= 15 ? 'bullish' : conf.score <= -15 ? 'bearish' : 'mixed';
  const voteWords = conf.votes
    .map(
      (v) =>
        `${v.timeframe === 'DAILY' ? 'daily' : v.timeframe} ${v.bias.toLowerCase()} (${v.score})`
    )
    .join(', ');
  const risk = riskFor(guarded);
  const rationale =
    direction === 'NEUTRAL'
      ? `No execution this window. Context (daily + H4) is ${contextWord}; ${notes[0] ?? ''} Votes: ${voteWords}.`
      : zone
        ? `Daily + H4 context is ${contextWord}; the trade is located at ${zone.label} (${zone.low}–${zone.high}) and triggers on an M15 close. ` +
          `Votes: ${voteWords}. Stop beyond the zone (${risk.stopPips} pips) for a ${risk.targetPips}-pip target (${risk.riskReward}R) ` +
          `with room before the next opposing zone. ${session} session — ${killzoneHint}`
        : `Daily + H4 context is ${contextWord}; H1 is the execution timeframe and M15 the confirmation. ` +
          `Votes: ${voteWords}. Stop beyond the last ${H1_STRUCTURE_BARS} H1 bars' structure ` +
          `(${risk.stopPips} pips) for a ${risk.targetPips}-pip target (${risk.riskReward}R). ${session} session — ${killzoneHint}`;

  const factors = [
    ...notes.slice(0, 4),
    ...(direction === 'NEUTRAL'
      ? []
      : [
          `Risk ${risk.stopPips}p / reward ${risk.targetPips}p (${risk.riskReward}R)`,
        ]),
  ].slice(0, 5);

  const side = direction === 'LONG' ? 'long' : 'short';
  const playbook =
    direction === 'NEUTRAL'
      ? `${session}: stand aside. Re-check when H1 realigns with the daily/H4 context, or at the next window.`
      : `${session} plan: ${side} only, from ${zone ? zone.label : 'the H1 entry zone'} at ${guarded.entryLow}–${guarded.entryHigh}. ` +
        `${zone ? 'Wait for price to reach the zone, then' : 'Before entering,'} wait for an M15 candle to close in the ${side} direction inside the zone. ` +
        `Invalidate ${direction === 'LONG' ? 'below' : 'above'} ${guarded.invalidationPrice} (${risk.stopPips}p); ` +
        `target ${guarded.targetPrice} (${risk.targetPips}p, ${risk.riskReward}R). ` +
        (blackouts.length > 0
          ? `No entry ${blackouts.map((b) => `${new Date(b.from).toISOString().slice(11, 16)}–${new Date(b.to).toISOString().slice(11, 16)} UTC`).join(', ')} (high-impact news).`
          : 'Skip it if a high-impact release lands before the trigger.');

  return {
    pairCode: pair,
    direction,
    confidence:
      direction === 'NEUTRAL' ? Math.min(conf.confidence, 45) : conf.confidence,
    entryLow: guarded.entryLow,
    entryHigh: guarded.entryHigh,
    targetPrice: guarded.targetPrice,
    invalidationPrice: guarded.invalidationPrice,
    rationale: rationale.slice(0, 600),
    factors,
    playbook: playbook.slice(0, 600),
    votes: conf.votes,
    stopPips: risk.stopPips,
    targetPips: risk.targetPips,
    riskReward: risk.riskReward,
    atrPips: levels.atrPips,
    price,
    confluence: { ...conf, direction, notes },
    levelModel,
    entryTrigger,
    zone,
    blackouts,
    reasonCode: direction === 'NEUTRAL' ? (reasonCode ?? 'CONTEXT_NEUTRAL') : null,
    features: {
      ...features,
      // Same direction + same structure (bucketed) = the same setup.
      setupKey:
        direction === 'NEUTRAL'
          ? null
          : setupKey(
              pair,
              direction,
              levelModel,
              zone
                ? direction === 'LONG'
                  ? zone.low
                  : zone.high
                : direction === 'LONG'
                  ? swingLow
                  : swingHigh
            ),
    },
    levelInputs: { atr: h1.atr, swingHigh, swingLow },
  };
}

/**
 * A signal covers the rest of its session window (Asia 00–07, London 07–12,
 * New York 12–17 UTC). Outside the windows nothing new is published.
 */
export function signalWindowEnd(now: Date): Date {
  return tradingWindowAt(now)?.end ?? now;
}

/**
 * Stop / target distances and reward:risk measured from the middle of the
 * entry zone for the levels that are actually published. The AI may move the
 * levels, so these must be derived from the final numbers, not the
 * deterministic draft.
 */
export function riskFor(levels: {
  pairCode: PairCode;
  entryLow: number;
  entryHigh: number;
  targetPrice: number;
  invalidationPrice: number;
}) {
  const mid = (levels.entryLow + levels.entryHigh) / 2;
  const stopPips = Number(
    toPips(levels.pairCode, mid - levels.invalidationPrice).toFixed(1)
  );
  const targetPips = Number(
    toPips(levels.pairCode, levels.targetPrice - mid).toFixed(1)
  );
  return {
    stopPips,
    targetPips,
    riskReward: stopPips > 0 ? Number((targetPips / stopPips).toFixed(2)) : 0,
  };
}

/** TP3 sits one more R beyond TP2 (3R when TP2 is the 2R minimum). */
const TP3_EXTRA_R = 1;

/**
 * The last target of a trade: TP2 (the published 2R target) + 1R, rounded
 * outward to the pip. TP1 is +1R and is derived. Stand-asides have none.
 */
export function finalTarget(levels: {
  pairCode: PairCode;
  direction: Direction;
  entryLow: number;
  entryHigh: number;
  targetPrice: number;
  invalidationPrice: number;
}): number | null {
  if (levels.direction === 'NEUTRAL') return null;
  const pip = pipSize(levels.pairCode);
  const long = levels.direction === 'LONG';
  const mid = (levels.entryLow + levels.entryHigh) / 2;
  const risk = Math.abs(mid - levels.invalidationPrice);
  if (risk <= 0) return null;
  const raw = levels.targetPrice + (long ? 1 : -1) * risk * TP3_EXTRA_R;
  return roundToPip(
    levels.pairCode,
    long
      ? Math.ceil(raw / pip - 1e-9) * pip
      : Math.floor(raw / pip + 1e-9) * pip
  );
}

function toPrediction(
  signal: DeterministicSignal,
  now: Date,
  engine: 'RULE_BASED' | 'DEEPSEEK',
  modelName: string | null,
  ai?: IntradayAiResult
): PublishedPrediction {
  const expiresAt = signalWindowEnd(now);

  // The model review may keep the engine's direction or downgrade it to
  // NEUTRAL. It may not flip it, and it may not trade a window the engine
  // stood aside on (H1 against the context, or no room for 1:2).
  const aiUsable =
    ai &&
    signal.direction !== 'NEUTRAL' &&
    (ai.direction === signal.direction || ai.direction === 'NEUTRAL')
      ? ai
      : undefined;
  const direction = aiUsable?.direction ?? signal.direction;

  // Levels: the model's, if they still give at least 1:2 after the
  // guard-rails; otherwise the engine's (built for 2R by construction).
  // A zone trade keeps the engine's levels: the location is the point of it.
  const engineLevels = {
    pairCode: signal.pairCode,
    direction,
    entryLow: signal.entryLow,
    entryHigh: signal.entryHigh,
    targetPrice: signal.targetPrice,
    invalidationPrice: signal.invalidationPrice,
  };
  const modelLevels =
    aiUsable && direction !== 'NEUTRAL' && !signal.zone
      ? enforceMinRewardRisk(
          normalizeLevels({
            pairCode: signal.pairCode,
            direction,
            entryLow: aiUsable.entryLow,
            entryHigh: aiUsable.entryHigh,
            targetPrice: aiUsable.targetPrice,
            invalidationPrice: aiUsable.invalidationPrice,
          }),
          EXECUTION_COST_PIPS[signal.pairCode]
        )
      : null;
  const { entryLow, entryHigh, targetPrice, invalidationPrice } =
    modelLevels ?? engineLevels;
  const risk = riskFor({
    pairCode: signal.pairCode,
    entryLow,
    entryHigh,
    targetPrice,
    invalidationPrice,
  });
  ai = aiUsable;
  const strategy = strategySnapshot({
    levelModel: signal.levelModel,
    entryTrigger: signal.entryTrigger,
    confirmWindowBars: CONFIRM_WINDOW_BARS,
    filters: liveFilters(),
    scans: liveScanMode(),
    setupCooldownHours: SETUP_COOLDOWN_MS / 3_600_000,
  });
  return {
    id: '',
    continuesId: null,
    pairCode: signal.pairCode,
    windowKey: tradingWindowAt(now)?.key ?? now.toISOString().slice(0, 13),
    direction,
    // Labelled by what actually shaped the published call.
    engine: aiUsable ? engine : 'RULE_BASED',
    modelName: aiUsable ? modelName : ENGINE_MODEL[signal.levelModel],
    confidence: ai
      ? Math.max(15, Math.min(92, ai.confidence))
      : signal.confidence,
    entryLow,
    entryHigh,
    targetPrice,
    target1Price:
      direction === 'NEUTRAL'
        ? null
        : roundToPip(
            signal.pairCode,
            firstTarget({ entryLow, entryHigh, invalidationPrice })
          ),
    target3Price: finalTarget({
      pairCode: signal.pairCode,
      direction,
      entryLow,
      entryHigh,
      targetPrice,
      invalidationPrice,
    }),
    invalidationPrice,
    rationale: (ai?.rationale ?? signal.rationale).slice(0, 600),
    factors: (ai?.factors?.length ? ai.factors : signal.factors).slice(0, 5),
    session: tradingWindowAt(now)?.label ?? 'Off hours',
    playbook: (ai?.playbook ?? signal.playbook).slice(0, 600),
    timeframeBias: signal.votes,
    entryTrigger: signal.entryTrigger,
    blackouts: direction === 'NEUTRAL' ? [] : signal.blackouts,
    reasonCode:
      direction !== 'NEUTRAL'
        ? null
        : signal.direction !== 'NEUTRAL'
          ? 'MODEL_DOWNGRADE'
          : signal.reasonCode,
    strategy: { version: strategy.version, fingerprint: strategy.fingerprint },
    meta: { strategy, features: signal.features },
    stopPips: risk.stopPips,
    targetPips: risk.targetPips,
    riskReward: risk.riskReward,
    atrPips: signal.atrPips,
    validFrom: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    createdAt: now.toISOString(),
    outcome: {
      status: 'PENDING',
      resolvedPrice: null,
      movementPips: null,
      evaluatedAt: null,
      source: 'LIVE',
      note: 'Waiting for a live price evaluation.',
      reasonCode: null,
      fillPrice: null,
      filledAt: null,
    },
  };
}

async function insertPrediction(prediction: PublishedPrediction) {
  return prisma.prediction.create({
    data: {
      pairCode: prediction.pairCode,
      windowKey: prediction.windowKey,
      direction: prediction.direction as PrismaDirection,
      engine: prediction.engine as PrismaPredictionEngine,
      modelName: prediction.modelName,
      confidence: prediction.confidence,
      entryLow: prediction.entryLow,
      entryHigh: prediction.entryHigh,
      targetPrice: prediction.targetPrice,
      target3Price: prediction.target3Price,
      invalidationPrice: prediction.invalidationPrice,
      entryTrigger: prediction.entryTrigger,
      noEntryWindows:
        prediction.blackouts.length > 0
          ? (prediction.blackouts as unknown as Prisma.InputJsonValue)
          : Prisma.JsonNull,
      reasonCode: prediction.reasonCode,
      strategy: prediction.meta
        ? (prediction.meta.strategy as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull,
      features: prediction.meta
        ? (prediction.meta.features as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull,
      rationale: prediction.rationale,
      factors: prediction.factors,
      session: prediction.session,
      playbook: prediction.playbook,
      timeframeBias:
        (prediction.timeframeBias as unknown as Prisma.InputJsonValue) ??
        Prisma.JsonNull,
      stopPips: prediction.stopPips,
      targetPips: prediction.targetPips,
      riskReward: prediction.riskReward,
      atrPips: prediction.atrPips,
      continuesId: prediction.continuesId
        ? Number(prediction.continuesId)
        : null,
      validFrom: prediction.validFrom,
      expiresAt: prediction.expiresAt,
      outcome: {
        create: {
          source: 'LIVE' as PrismaOutcomeSource,
          status: 'PENDING' as PrismaOutcomeStatus,
          note: 'Waiting for a live price evaluation.',
        },
      },
    },
    include: { outcome: true },
  });
}

/**
 * Builds the current-window signals from multi-timeframe market data.
 * Deterministic indicators always run; DeepSeek refines when configured.
 */
interface GenerationTarget {
  pair: PairCode;
  /** Set when this is an early re-check after the pair's trade closed. */
  rearmAfter?: 'target' | 'stopped';
  /** Hourly re-read after a stand-aside (SIGNAL_SCANS=hourly). */
  scan?: boolean;
}

/**
 * When pairs are re-read inside London and New York (see PortfolioRules in
 * backtest.ts): rearm = after the pair's trade finished (default); hourly =
 * also at every H1 close after a stand-aside (SIGNAL_SCANS=hourly).
 */
export function liveScanMode(): 'rearm' | 'hourly' {
  return process.env.SIGNAL_SCANS === 'hourly' ? 'hourly' : 'rearm';
}

/** The direction/regime filters live signals use (DEFAULT_FILTERS). */
export function liveFilters(): Required<DirectionFilters> {
  return { ...DEFAULT_FILTERS };
}

/** The live rule snapshot (versioning), for signals and backtest runs. */
export function liveStrategy(): StrategySnapshot {
  return strategySnapshot({
    ...liveLevelModel(),
    confirmWindowBars: CONFIRM_WINDOW_BARS,
    filters: liveFilters(),
    scans: liveScanMode(),
    setupCooldownHours: SETUP_COOLDOWN_MS / 3_600_000,
  });
}

/** Share of the daily provider allowance after which scans stop / new reads stop. */
const SCAN_BUDGET_SHARE = 0.85;
const HARD_BUDGET_SHARE = 0.95;

/** How much of today's provider allowance is left for new reads. */
async function creditBudget(): Promise<'ok' | 'no-scans' | 'exhausted'> {
  const usage = await creditUsage().catch(() => null);
  if (!usage) return 'ok';
  const share = usage.usedToday / usage.dailyLimit;
  return share >= HARD_BUDGET_SHARE
    ? 'exhausted'
    : share >= SCAN_BUDGET_SHARE
      ? 'no-scans'
      : 'ok';
}

/**
 * The engine the live signals (and the admin backtest) use: the ATR entry
 * zone filled on an M15 close. SIGNAL_LEVEL_MODEL=zones switches to the zone
 * model.
 */
export function liveLevelModel(): {
  levelModel: 'zones' | 'atr';
  entryTrigger: EntryTrigger;
} {
  return process.env.SIGNAL_LEVEL_MODEL === 'zones'
    ? { levelModel: 'zones', entryTrigger: 'M15_CLOSE' }
    : { levelModel: 'atr', entryTrigger: 'M15_CLOSE' };
}

/**
 * The candles one read needs, cheaply: H1 must include the last closed H1
 * candle (one credit when it does not); Daily and H4 come from the cache and
 * refresh only past their TTL; M15 is whatever is cached (no credit).
 */
async function readForScan(pair: PairCode, now: Date): Promise<MultiTimeframe> {
  const lastH1 = Math.floor(now.getTime() / 3_600_000) * 3_600_000 - 3_600_000;
  const [daily, h4, h1, m15] = await Promise.all([
    fetchTimeframeCandles(pair, 'DAILY').catch(() => [] as Candle[]),
    fetchTimeframeCandles(pair, 'H4').catch(() => [] as Candle[]),
    fetchTimeframeCandles(pair, 'H1', lastH1),
    // Nothing cached yet (first run): fetch it once.
    peekStale<Candle[]>(`twelvedata:tf:${pair}:M15`)
      .then((c) => (c?.length ? c : fetchTimeframeCandles(pair, 'M15')))
      .catch(() => [] as Candle[]),
  ]);
  return {
    MONTHLY: [],
    WEEKLY: [],
    DAILY: daily,
    H4: h4,
    H1: h1,
    M15: m15,
  };
}

/** Builds and records the paper model's call for this window (trades only). */
async function paperTrade(
  pair: PairCode,
  mtf: MultiTimeframe,
  m15Fresh: boolean,
  model: 'atr' | 'zones',
  events: LiveMarketEvent[],
  window: TradingWindow,
  hint: string,
  now: Date
) {
  const build = (candles: MultiTimeframe) =>
    buildDeterministicSignal(pair, candles, events, window.label, hint, now, {
      windowEnd: window.end,
      strict: window.strict,
      filters: liveFilters(),
      levelModel: model,
      entryTrigger: 'M15_CLOSE',
    });
  let signal = build(mtf);
  if (!signal || signal.direction === 'NEUTRAL') return;
  if (!m15Fresh) {
    const lastM15 = Math.floor(now.getTime() / M15_MS) * M15_MS - M15_MS;
    mtf.M15 = await fetchTimeframeCandles(pair, 'M15', lastM15).catch(() => mtf.M15);
    signal = build(mtf);
    if (!signal || signal.direction === 'NEUTRAL') return;
  }
  await recordPaperSignal({
    model,
    pair,
    windowKey: window.key,
    session: window.label,
    validFrom: now,
    expiresAt: window.end,
    signal,
    strategy: strategySnapshot({
      levelModel: model,
      entryTrigger: 'M15_CLOSE',
      confirmWindowBars: CONFIRM_WINDOW_BARS,
      filters: liveFilters(),
      scans: 'none',
    }),
  });
}

async function liveIntradayPredictions(
  now: Date,
  window: TradingWindow,
  targets: GenerationTarget[]
): Promise<Prediction[]> {
  const info = sessionInfo(now);
  const events = await fetchLiveEvents(now).catch((error) => {
    console.warn(
      'Economic calendar unavailable for signal context.',
      error instanceof Error ? error.message : error
    );
    return [] as LiveMarketEvent[];
  });

  // One MTF pull per pair; a pair that fails entirely is skipped honestly.
  const contexts: {
    pair: PairCode;
    signal: DeterministicSignal;
    mtfContext: MtfPairContext;
  }[] = [];
  for (const { pair, rearmAfter, scan } of targets) {
    try {
      // Free-plan friendly read: H1 refreshed to its last close, Daily and H4
      // from the cache (refetched only past their TTL), M15 from the cache as
      // it is. Only a trade candidate pays for fresh M15 (below).
      const mtf = await readForScan(pair, now);
      const build = (candles: MultiTimeframe) =>
        buildDeterministicSignal(
          pair,
          candles,
          events,
          window.label,
          info.playbookHint,
          now,
          {
            windowEnd: window.end,
            strict: window.strict,
            requireH1Aligned: rearmAfter === 'stopped',
            filters: liveFilters(),
            ...liveLevelModel(),
          }
        );
      let signal = build(mtf);
      let m15Fresh = false;
      // Fresh M15 only for a trade candidate — or for an Asia call that the
      // strict filter rejected on stale M15 (its confidence counts M15).
      if (
        signal &&
        (signal.direction !== 'NEUTRAL' || signal.reasonCode === 'STRICT_WINDOW')
      ) {
        const lastM15 = Math.floor(now.getTime() / M15_MS) * M15_MS - M15_MS;
        const m15 = await fetchTimeframeCandles(pair, 'M15', lastM15).catch(
          () => mtf.M15
        );
        mtf.M15 = m15;
        m15Fresh = true;
        signal = build(mtf) ?? signal;
      }
      // Forward paper trading of the candidate model, at window starts only.
      const paper = paperModel(liveLevelModel().levelModel);
      if (paper && !rearmAfter && !scan) {
        await paperTrade(pair, mtf, m15Fresh, paper, events, window, info.playbookHint, now).catch(
          (error) =>
            console.warn(
              `Paper trade for ${pair} failed.`,
              error instanceof Error ? error.message : error
            )
        );
      }
      if (!signal) {
        console.warn(`Insufficient MTF context for ${pair}; skipping.`);
        continue;
      }
      contexts.push({
        pair,
        signal,
        mtfContext: {
          pairCode: pair,
          price: signal.price,
          zone: signal.zone,
          confluence: signal.confluence,
          session: window.label,
          killzoneHint: info.playbookHint,
        },
      });
    } catch (error) {
      console.warn(
        `MTF fetch failed for ${pair}.`,
        error instanceof Error ? error.message : error
      );
    }
  }
  if (contexts.length === 0)
    throw new Error('No multi-timeframe data available.');

  // The model reviews trade candidates only: stand-asides never reach it.
  const candidates = contexts.filter((c) => c.signal.direction !== 'NEUTRAL');
  let aiResults: IntradayAiResult[] = [];
  if (aiAnalysisEnabled() && candidates.length > 0) {
    try {
      aiResults = await requestIntradayAnalysis(
        candidates.map((c) => c.mtfContext),
        events
      );
    } catch (error) {
      console.warn(
        'AI refinement unavailable; publishing deterministic signals.',
        error instanceof Error ? error.message : error
      );
    }
  }

  const modelName = process.env.DEEPSEEK_MODEL ?? 'deepseek-v4-flash';
  return contexts.map(({ pair, signal }) => {
    const ai = aiResults.find((r) => r.pairCode === pair);
    return toPrediction(
      signal,
      now,
      ai ? 'DEEPSEEK' : 'RULE_BASED',
      ai ? modelName : ENGINE_MODEL[signal.levelModel],
      ai
    );
  });
}

interface Settlement {
  status: PrismaOutcomeStatus;
  resolvedPrice: number | null;
  movementPips: number | null;
  note: string;
  /** Set when it ended without a position (or was cancelled). */
  reasonCode?: ReasonCode | null;
  /** The engine's entry, when it filled. */
  fillPrice?: number | null;
  filledAt?: Date | null;
}

/** Settlement notes for a signal that never became a position. */
const NO_POSITION_NOTE: Partial<Record<ReasonCode, string>> = {
  NO_TOUCH: 'Price never traded into the entry zone — no position was taken.',
  NO_CONFIRMATION:
    'No confirmed entry — price reached the zone but no M15 candle closed in the trade direction, so no position was taken.',
  CONFIRMATION_EXPIRED:
    'No confirmed entry — each touch of the zone went stale before an M15 candle confirmed, so no position was taken.',
  NEWS_BLACKOUT:
    'No entry — the confirmation came inside a high-impact news window, so no position was taken.',
  STOP_BEFORE_ENTRY:
    'No entry — the invalidation level traded before any confirmation, so the setup failed.',
  MOVED_AWAY:
    'No entry — price reached TP1 before a confirmation; the move is not chased.',
};

const CANDLE_MS: Partial<Record<Timeframe, number>> = {
  M15: 15 * 60_000,
  H1: 60 * 60_000,
};

interface LevelRow {
  pairCode: string;
  direction: string;
  entryLow: number;
  entryHigh: number;
  /** TP2 on managed trades (the 2R target); the single target otherwise. */
  targetPrice: number;
  invalidationPrice: number;
  /** TP3. Set on managed trades (three targets); absent on older signals. */
  target3Price?: number | null;
  /** How the entry fills; absent (older signals, users' own trades) = TOUCH. */
  entryTrigger?: EntryTrigger | null;
  /** M15_CLOSE: no entry may fill inside these (high-impact news). */
  blackouts?: Blackout[] | null;
}

/** M15_CLOSE: a confirmation must come within this many candles of a candle in the zone. */
export const CONFIRM_WINDOW_BARS = 4;


export interface PathReplay {
  /**
   * neutral: not a trade · waiting: entry not reached · running: filled, open ·
   * target: closed in profit (TP3, or a trailed stop after TP1/TP2) ·
   * stopped: the original stop.
   */
  state: 'neutral' | 'waiting' | 'running' | 'target' | 'stopped';
  /**
   * Start of the candle that filled the entry (ms): the first candle in the
   * zone (TOUCH) or the confirming candle (M15_CLOSE).
   */
  filledAt: number | null;
  /** Fill price: the zone midpoint (TOUCH) or the confirming close (M15_CLOSE). */
  fillPrice: number | null;
  /** Start of the candle where the trade closed (ms). */
  closedAt: number | null;
  lastClose: number | null;
  /**
   * Signed pips for the whole position from the fill price: at the exit
   * when decided, at the last close while running. A managed trade books a
   * third at each target, so its pips blend the thirds.
   */
  pips: number | null;
  /** Targets reached so far (0–3). */
  tpHits: number;
  /** Start of the candles where TP1 / TP2 traded (ms). */
  tp1At: number | null;
  tp2At: number | null;
  /** Where the stop is now: original → entry after TP1 → TP1 after TP2. */
  stopNow: number | null;
  /** Start of the first candle that traded into the entry zone (ms). */
  touchedAt: number | null;
  /** M15_CLOSE: the setup died before an entry (no later fill is possible). */
  voidReason: 'STOP_BEFORE_ENTRY' | 'MOVED_AWAY' | null;
  /** M15_CLOSE: start of the first candle that confirmed inside a news window (ms). */
  newsBlockedAt: number | null;
  /** M15_CLOSE: touches that went stale without a confirmation. */
  expiredTouches: number;
  /** Waiting, with price recently in the zone: an M15 close would fill now. */
  awaitingConfirmation: boolean;
}

/** The lifecycle stage a replayed path is at. */
export function lifecycleStage(path: PathReplay): LifecycleStage {
  switch (path.state) {
    case 'neutral':
      return 'STAND_ASIDE';
    case 'waiting':
      return path.voidReason
        ? 'VOID'
        : path.awaitingConfirmation
          ? 'IN_ZONE'
          : 'WAITING_FOR_ZONE';
    case 'running':
      return path.tpHits >= 2 ? 'TP2' : path.tpHits === 1 ? 'TP1' : 'ENTERED';
    default:
      return 'CLOSED';
  }
}

/** Why a path that never filled produced no position. */
export function noPositionReason(path: PathReplay): ReasonCode {
  if (path.voidReason) return path.voidReason;
  if (path.newsBlockedAt !== null) return 'NEWS_BLACKOUT';
  if (path.touchedAt === null) return 'NO_TOUCH';
  return path.expiredTouches > 0 ? 'CONFIRMATION_EXPIRED' : 'NO_CONFIRMATION';
}

/** "Approaching the zone" alert distance. */
const APPROACH_PIPS = 5;

/** Pips from a price to the nearest edge of the entry zone (0 inside it). */
export function distanceToZonePips(
  p: { pairCode: string; entryLow: number; entryHigh: number },
  price: number
): number {
  const gap =
    price > p.entryHigh
      ? price - p.entryHigh
      : price < p.entryLow
        ? p.entryLow - price
        : 0;
  return gap / pipSize(p.pairCode as PairCode);
}

/** TP1 of a managed trade: +1R from the zone midpoint. */
export function firstTarget(row: {
  entryLow: number;
  entryHigh: number;
  invalidationPrice: number;
}): number {
  const mid = (row.entryLow + row.entryHigh) / 2;
  return mid + (mid - row.invalidationPrice);
}

/**
 * Replays a signal's levels against candles (oldest first), the way a trader
 * would have experienced them:
 * - the position only exists once price trades into the entry zone: filled at
 *   the zone midpoint (TOUCH), or at the close of the first candle that then
 *   confirms in the trade direction (M15_CLOSE — see EntryTrigger);
 * - after the fill, whichever of stop or target is touched first decides the
 *   result; when both fall inside one candle the stop is assumed first;
 * - NEUTRAL calls are a stand-aside, not a trade.
 * Managed trades (with a TP3) take a third off at each target and trail the
 * stop: to the entry after TP1, to TP1 after TP2. A new stop applies from the
 * next candle (inside one candle the order of high and low is unknown).
 * Result for the whole position (TOUCH fills): −1R at the stop, +⅓R after
 * TP1, +1⅓R after TP2, +2R at TP3 (with TP1/TP2/TP3 at 1R/2R/3R). A confirmed
 * fill is rarely the midpoint, so its pips are measured from the real fill.
 * Used both to settle expired signals and to show live progress, so the two
 * can never disagree.
 */
export function replayPath(row: LevelRow, candles: Candle[]): PathReplay {
  const pair = row.pairCode as PairCode;
  const lastClose =
    candles.length > 0 ? candles[candles.length - 1].close : null;
  const base = {
    filledAt: null,
    fillPrice: null,
    touchedAt: null,
    voidReason: null,
    newsBlockedAt: null,
    expiredTouches: 0,
    awaitingConfirmation: false,
    closedAt: null,
    lastClose,
    pips: null,
    tpHits: 0,
    tp1At: null,
    tp2At: null,
    stopNow: null,
  };
  if (row.direction === 'NEUTRAL') return { ...base, state: 'neutral' };

  const isLong = row.direction === 'LONG';
  const confirm = row.entryTrigger === 'M15_CLOSE';
  let fill = (row.entryLow + row.entryHigh) / 2;
  const signed = (price: number) =>
    (isLong ? price - fill : fill - price) / pipSize(pair);
  const round = (pips: number) => Number(pips.toFixed(1));
  const above = (candle: Candle, level: number) =>
    isLong ? candle.high >= level : candle.low <= level;
  const below = (candle: Candle, level: number) =>
    isLong ? candle.low <= level : candle.high >= level;

  const tp3 = row.target3Price ?? null;
  const managed = tp3 !== null && Number.isFinite(tp3);
  const targets = managed
    ? [firstTarget(row), row.targetPrice, tp3!]
    : [row.targetPrice];
  // Share of the position closed at each target.
  const share = 1 / targets.length;

  let filledAt: number | null = null;
  let tpHits = 0;
  const hitAt: (number | null)[] = [null, null];
  let booked = 0;
  let stop = row.invalidationPrice;
  let nextStop: number | null = null;
  const result = (
    state: PathReplay['state'],
    at: number | null,
    pips: number | null,
    stopNow: number | null
  ): PathReplay => ({
    state,
    filledAt,
    fillPrice: filledAt === null ? null : fill,
    touchedAt,
    voidReason: null,
    newsBlockedAt,
    expiredTouches,
    awaitingConfirmation: false,
    closedAt: at,
    lastClose,
    pips: pips === null ? null : round(pips),
    tpHits,
    tp1At: hitAt[0],
    tp2At: hitAt[1],
    stopNow,
  });

  // M15_CLOSE: a confirming close may sit a little past the zone, not beyond
  // half its width (a close that ran further is a chase, not an entry).
  const halfZone = (row.entryHigh - row.entryLow) / 2;
  const tp1 = firstTarget(row);
  const blackouts = confirm ? (row.blackouts ?? []) : [];
  let touched = false;
  let sinceTouch = 0;
  let touchedAt: number | null = null;
  let newsBlockedAt: number | null = null;
  let expiredTouches = 0;
  let voidReason: PathReplay['voidReason'] = null;
  for (const candle of candles) {
    const t = candleTime(candle);
    if (filledAt === null) {
      const inZone = candle.low <= row.entryHigh && candle.high >= row.entryLow;
      if (inZone) {
        touched = true;
        sinceTouch = 0;
        touchedAt ??= t;
      } else if (touched && confirm) {
        // A confirmation long after price left the zone is stale: price
        // must come back to the zone first.
        sinceTouch += 1;
        if (sinceTouch > CONFIRM_WINDOW_BARS) {
          touched = false;
          expiredTouches += 1;
        }
      }
      if (!touched) continue;
      if (!confirm) {
        filledAt = t;
      } else {
        // The stop traded before any confirmation: the setup failed, no entry.
        if (below(candle, stop)) {
          voidReason = 'STOP_BEFORE_ENTRY';
          break;
        }
        // The move left without us (TP1 traded before an entry): no chase.
        if (above(candle, tp1)) {
          voidReason = 'MOVED_AWAY';
          break;
        }
        const blocked = blackouts.some(
          (b) => t < b.to && t + 15 * 60_000 > b.from
        );
        const confirms = isLong
          ? candle.close > candle.open &&
            candle.close >= row.entryLow &&
            candle.close <= row.entryHigh + halfZone
          : candle.close < candle.open &&
            candle.close <= row.entryHigh &&
            candle.close >= row.entryLow - halfZone;
        // Filled at the close: stop and targets apply from the next candle.
        // No entry into a high-impact release.
        if (confirms && blocked) newsBlockedAt ??= t;
        else if (confirms) {
          filledAt = t;
          fill = candle.close;
        }
        continue;
      }
    }
    // A stop trailed on an earlier candle protects this one.
    if (nextStop !== null) {
      stop = nextStop;
      nextStop = null;
    }
    if (below(candle, stop)) {
      const remaining = 1 - tpHits * share;
      return result(
        tpHits === 0 ? 'stopped' : 'target',
        t,
        booked + remaining * signed(stop),
        null
      );
    }
    // Targets in order; a fast candle can take several.
    while (tpHits < targets.length && above(candle, targets[tpHits])) {
      booked += share * signed(targets[tpHits]);
      if (tpHits < 2) hitAt[tpHits] = t;
      tpHits += 1;
      // Trail: entry after TP1, TP1 after TP2.
      if (managed && tpHits < targets.length)
        nextStop = tpHits === 1 ? fill : targets[0];
    }
    if (tpHits === targets.length) return result('target', t, booked, null);
  }
  if (filledAt === null)
    return {
      ...base,
      state: 'waiting',
      touchedAt,
      voidReason,
      newsBlockedAt,
      expiredTouches,
      awaitingConfirmation: touched && voidReason === null,
    };
  const remaining = 1 - tpHits * share;
  return result(
    'running',
    null,
    lastClose === null ? null : booked + remaining * signed(lastClose),
    nextStop ?? stop
  );
}

/**
 * Live state of an active signal from the cached M15 candles since it was
 * published. Read-only: never calls the provider (maintenance keeps the M15
 * series fresh while a signal is open).
 */
async function liveProgress(
  p: Prediction,
  until: Date = new Date(p.expiresAt)
): Promise<LiveProgress | null> {
  const cached = await peekStale<Candle[]>(
    `twelvedata:tf:${p.pairCode}:M15`
  ).catch(() => null);
  if (!cached || cached.length === 0) return null;
  const span = 15 * 60_000;
  const from = new Date(p.validFrom).getTime();
  const to = until.getTime();
  const candles = [...cached]
    .sort((a, b) => candleTime(a) - candleTime(b))
    .filter((c) => candleTime(c) + span > from && candleTime(c) < to);
  if (candles.length === 0) return null;
  const path = replayPath(p, candles);
  // Progress follows the price (not the blended pips): toward the final
  // target on the way up, toward the stop on the way down.
  const mid = path.fillPrice ?? (p.entryLow + p.entryHigh) / 2;
  const priceMove =
    path.state === 'running' && path.lastClose !== null
      ? (p.direction === 'LONG' ? path.lastClose - mid : mid - path.lastClose) /
        pipSize(p.pairCode)
      : path.pips;
  const finalPips = p.target3Price
    ? toPips(p.pairCode, p.target3Price - mid)
    : p.targetPips;
  const targetCount = p.target3Price ? 3 : 1;
  const progress =
    path.state === 'target'
      ? (path.tpHits / targetCount) * 100
      : path.state === 'stopped'
        ? -100
        : priceMove === null
          ? null
          : priceMove >= 0
            ? finalPips
              ? Math.min(100, (priceMove / finalPips) * 100)
              : null
            : p.stopPips
              ? Math.max(-100, (priceMove / p.stopPips) * 100)
              : null;
  const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);
  return {
    stage: lifecycleStage(path),
    touchedAt: iso(path.touchedAt),
    fillPrice: path.fillPrice,
    voidReason: path.voidReason,
    newsBlockedAt: iso(path.newsBlockedAt),
    expiredTouches: path.expiredTouches,
    state: path.state,
    filledAt: iso(path.filledAt),
    closedAt: iso(path.closedAt),
    pips: path.pips,
    progress: progress === null ? null : Math.round(progress),
    lastPrice: path.lastClose,
    asOf: new Date(
      candleTime(candles[candles.length - 1]) + span
    ).toISOString(),
    tpHits: path.tpHits,
    tp1At: iso(path.tp1At),
    tp2At: iso(path.tp2At),
    stopNow: path.stopNow,
  };
}

function targetNote(path: PathReplay, managed: boolean, after = false) {
  const when = after ? ' after the window closed' : '';
  if (!managed) return `Target reached before the invalidation level${when}.`;
  if (path.tpHits >= 3)
    return `TP1, TP2 and TP3 reached${when} — a third booked at each.`;
  if (path.tpHits === 2)
    return `TP1 and TP2 reached${when} (two thirds booked); the last third closed at TP1.`;
  return `TP1 reached${when} (a third booked); the rest closed at entry.`;
}

/** Final outcome for an expired signal from its window's candles. */
export function settleFromCandles(
  row: LevelRow,
  candles: Candle[]
): Settlement {
  return settleFromPath(row, replayPath(row, candles));
}

/** Outcome for a replayed path; `after`: decided after the signal's window. */
export function settleFromPath(
  row: LevelRow,
  path: PathReplay,
  after = false
): Settlement {
  const fill = {
    fillPrice: path.fillPrice,
    filledAt: path.filledAt === null ? null : new Date(path.filledAt),
  };
  const settled = settleState(row, path, after);
  return path.filledAt === null ? settled : { ...settled, ...fill };
}

function settleState(
  row: LevelRow,
  path: PathReplay,
  after: boolean
): Settlement {
  const followed = after
    ? ' after the window closed (the trade was followed until target or stop)'
    : '';
  switch (path.state) {
    case 'neutral':
      return {
        status: 'EXPIRED',
        resolvedPrice: path.lastClose,
        movementPips: null,
        note: 'Neutral stance — a stand-aside window, not scored.',
      };
    case 'stopped':
      return {
        status: 'MISSED',
        resolvedPrice: row.invalidationPrice,
        movementPips: path.pips,
        note: `Invalidation level traded before the target${followed}.`,
      };
    case 'target': {
      const managed = Boolean(row.target3Price);
      // The price the last part of the position closed at.
      const lastExit = !managed
        ? row.targetPrice
        : path.tpHits >= 3
          ? row.target3Price!
          : path.tpHits === 2
            ? firstTarget(row)
            : (path.fillPrice ?? (row.entryLow + row.entryHigh) / 2);
      return {
        status: 'HIT',
        resolvedPrice: lastExit,
        movementPips: path.pips,
        note: targetNote(path, managed, after),
      };
    }
    case 'waiting': {
      const reasonCode =
        row.entryTrigger === 'M15_CLOSE' ? noPositionReason(path) : 'NO_TOUCH';
      return {
        status: 'EXPIRED',
        resolvedPrice: path.lastClose,
        movementPips: null,
        note: NO_POSITION_NOTE[reasonCode] ?? NO_POSITION_NOTE.NO_TOUCH!,
        reasonCode,
      };
    }
    default:
      return {
        status: 'EXPIRED',
        resolvedPrice: path.lastClose,
        movementPips: path.pips,
        note: 'Neither target nor invalidation reached before expiry; marked to the last close.',
      };
  }
}

/** Candles (oldest first) that fall inside [from, to), or null if the series does not cover the window. */
function windowCandles(
  candles: Candle[],
  timeframe: Timeframe,
  from: Date,
  to: Date
): Candle[] | null {
  const span = CANDLE_MS[timeframe] ?? 60 * 60_000;
  const ordered = [...candles].sort((a, b) => candleTime(a) - candleTime(b));
  if (ordered.length === 0) return null;
  const first = candleTime(ordered[0]);
  const last = candleTime(ordered[ordered.length - 1]);
  // The series must start before the window and reach its final candle.
  if (first > from.getTime() || last + span < to.getTime()) return null;
  // Include the candle the signal was published in; it may have filled there.
  return ordered.filter((candle) => {
    const t = candleTime(candle);
    return t + span > from.getTime() && t < to.getTime();
  });
}

/** How long to wait for candles covering an expired window before giving up. */
const SETTLEMENT_GRACE_MS = 3 * 60 * 60_000;

/**
 * A triggered trade is followed past its window until it reaches its target
 * or stop. Day trades are not carried over the weekend gap, so anything still
 * open at the Friday close of its week is closed there at the last price.
 */
export function tradeHoldUntil(validFrom: Date): Date {
  return nextMarketClose(validFrom);
}

const OPEN_TRADE_NOTE =
  'Triggered in its window and still open — tracked until target, stop or the Friday close.';

/**
 * Settles expired signals from their price path, in two phases:
 * 1. The window: no fill in the entry zone means no trade (EXPIRED, not
 *    scored); a target or stop inside the window settles it.
 * 2. After the window: a trade that filled and is still running stays open
 *    (PENDING, with its running pips) until target or stop trades, or the
 *    Friday close, where it is marked to the last price.
 * Windows the candle history can no longer cover are closed as unscored
 * instead of being judged against a later price.
 *
 * Returns the pairs that still have open trades, so maintenance can keep
 * their candles fresh.
 */
export async function evaluateExpiredPredictions(
  now = new Date()
): Promise<Set<PairCode>> {
  const openPairs = new Set<PairCode>();
  if (!liveDataEnabled()) return openPairs;

  const pending = await prisma.prediction.findMany({
    where: {
      expiresAt: { lte: now },
      outcome: { is: { status: 'PENDING' } },
    },
    include: { outcome: true },
  });
  if (pending.length === 0) return openPairs;

  // One series per pair and timeframe for the whole batch. The cached copy is
  // used when it already covers what is needed; the provider is only asked
  // (through the cache + credit budget) when it does not. Open trades past
  // their window ride on the throttled live refresh instead.
  const series = new Map<string, Candle[]>();
  async function candlesFor(
    pair: PairCode,
    timeframe: Timeframe,
    needUntil: Date
  ) {
    const key = `${pair}:${timeframe}`;
    const known = series.get(key);
    const span = CANDLE_MS[timeframe] ?? 60 * 60_000;
    const covers = (candles: Candle[] | null | undefined) =>
      Boolean(candles?.length) &&
      Math.max(...candles!.map(candleTime)) + span >= needUntil.getTime();
    if (covers(known)) return known!;
    const cached = await peekStale<Candle[]>(
      `twelvedata:tf:${pair}:${timeframe}`
    ).catch(() => null);
    if (covers(cached)) {
      series.set(key, cached!);
      return cached!;
    }
    try {
      const fresh = await fetchTimeframeCandles(pair, timeframe);
      series.set(key, fresh);
      return fresh;
    } catch (error) {
      console.warn(
        `No ${timeframe} candles to settle ${pair}; its signals stay pending.`,
        error instanceof Error ? error.message : error
      );
      const fallback = cached ?? known ?? [];
      series.set(key, fallback);
      return fallback;
    }
  }

  const store = async (
    row: DbPrediction,
    data: Settlement & { status: PrismaOutcomeStatus }
  ) => {
    const rowId = row.id;
    try {
      await prisma.predictionOutcome.update({
        where: { predictionId: rowId },
        data: {
          ...data,
          evaluatedAt: now,
          source: 'LIVE' as PrismaOutcomeSource,
        },
      });
    } catch (error) {
      console.warn(
        `Unable to store the outcome for prediction ${rowId}.`,
        error instanceof Error ? error.message : error
      );
      return;
    }
    // Usually already announced live by the M15 tracker; this is the backstop.
    const kind =
      data.status === 'HIT'
        ? 'TARGET_HIT'
        : data.status === 'MISSED'
          ? 'STOP_HIT'
          : null;
    if (kind) {
      await announceSignalEvent(
        kind,
        fromRow(row),
        { pips: data.movementPips, note: data.note },
        // Settled long after the fact (e.g. after downtime): log only.
        { silent: now.getTime() - row.expiresAt.getTime() > STALE_ALERT_MS }
      ).catch(() => undefined);
    }
  };

  for (const row of pending) {
    const pair = row.pairCode as PairCode;
    const levels: LevelRow = {
      pairCode: row.pairCode,
      direction: row.direction,
      entryLow: Number(row.entryLow),
      entryHigh: Number(row.entryHigh),
      targetPrice: Number(row.targetPrice),
      target3Price: row.target3Price === null ? null : Number(row.target3Price),
      invalidationPrice: Number(row.invalidationPrice),
      entryTrigger: row.entryTrigger === 'M15_CLOSE' ? 'M15_CLOSE' : 'TOUCH',
      blackouts: blackoutsFromJson(row.noEntryWindows),
    };

    // A hold call manages an earlier open trade; it is never a trade itself.
    if (row.continuesId !== null) {
      await store(row, {
        status: 'EXPIRED',
        resolvedPrice: null,
        movementPips: null,
        note: 'Hold — managed an earlier open trade; not scored separately.',
      });
      continue;
    }

    // Phase 1: the signal's own window.
    let windowPath: Candle[] | null = null;
    let windowTf: Timeframe = 'M15';
    for (const timeframe of ['M15', 'H1'] as const) {
      windowPath = windowCandles(
        await candlesFor(pair, timeframe, row.expiresAt),
        timeframe,
        row.validFrom,
        row.expiresAt
      );
      if (windowPath) {
        windowTf = timeframe;
        break;
      }
    }
    if (!windowPath) {
      if (now.getTime() - row.expiresAt.getTime() > SETTLEMENT_GRACE_MS) {
        await store(row, {
          status: 'EXPIRED',
          resolvedPrice: null,
          movementPips: null,
          note: 'Not scored — no price data covering this window was available.',
        });
      }
      continue; // Otherwise the newest candles are not published yet.
    }
    const inWindow = replayPath(levels, windowPath);
    if (inWindow.state !== 'running') {
      await store(row, settleFromCandles(levels, windowPath));
      continue;
    }

    // Phase 2: filled in its window and still open — follow it.
    const holdUntil = tradeHoldUntil(row.validFrom);
    const until = now < holdUntil ? now : holdUntil;
    const span = CANDLE_MS[windowTf] ?? 60 * 60_000;
    const all = (series.get(`${pair}:${windowTf}`) ?? [])
      .slice()
      .sort((x, y) => candleTime(x) - candleTime(y))
      .filter(
        (c) =>
          candleTime(c) + span > row.validFrom.getTime() &&
          candleTime(c) < until.getTime()
      );
    const path = replayPath(levels, all);
    if (path.state === 'target' || path.state === 'stopped') {
      await store(row, settleFromPath(levels, path, true));
      continue;
    }
    const lastEnd = all.length ? candleTime(all[all.length - 1]) + span : 0;
    if (now >= holdUntil && lastEnd >= holdUntil.getTime()) {
      await store(row, {
        status: 'EXPIRED',
        resolvedPrice: path.lastClose,
        movementPips: path.pips,
        note: 'Still open at the Friday close — closed there and marked to the last price.',
        fillPrice: path.fillPrice,
        filledAt: path.filledAt === null ? null : new Date(path.filledAt),
      });
      continue;
    }
    // Still running: keep it open and record where it stands.
    openPairs.add(pair);
    await store(row, {
      status: 'PENDING',
      resolvedPrice: null,
      movementPips: path.pips,
      note: OPEN_TRADE_NOTE,
      fillPrice: path.fillPrice,
      filledAt: path.filledAt === null ? null : new Date(path.filledAt),
    });
  }
  return openPairs;
}

function utcClock(iso: string) {
  return `${new Date(iso).toISOString().slice(11, 16)} UTC`;
}

export type OpenTradeDecision =
  | { action: 'publish'; signal: Prediction }
  | { action: 'carry'; prior: Prediction; reconfirmed: boolean };

/**
 * How a new window's read relates to a trade on the same pair that is still
 * running from an earlier window:
 * - same direction → carry: the original trade stays the pair's signal
 *   ("still valid"), nothing new is published or counted;
 * - neutral → carry as well, marked not re-confirmed (manage it on its own
 *   levels) — a stand-aside next to an open trade only confuses;
 * - opposite direction → a new signal is published, with a warning to close
 *   or reduce the open trade first.
 */
export function openTradeDecision(
  signal: Prediction,
  open: Prediction[]
): OpenTradeDecision {
  const prior = open.find((t) => t.pairCode === signal.pairCode);
  if (!prior) return { action: 'publish', signal };
  if (signal.direction === prior.direction)
    return { action: 'carry', prior, reconfirmed: true };
  if (signal.direction === 'NEUTRAL')
    return { action: 'carry', prior, reconfirmed: false };
  const side = prior.direction === 'LONG' ? 'long' : 'short';
  const opened = utcClock(prior.validFrom);
  return {
    action: 'publish',
    signal: {
      ...signal,
      factors: [
        `Conflicts with the open ${opened} ${side} — close or reduce it before taking this one`,
        ...signal.factors,
      ].slice(0, 5),
      playbook:
        `The ${opened} ${side} is still open and points the other way: close or reduce it first. ${signal.playbook ?? ''}`.slice(
          0,
          600
        ),
    },
  };
}

/** Event kind recording that a window's analysis carried an open trade. */
function carryKind(windowKey: string, reconfirmed: boolean) {
  return `CARRY:${windowKey}:${reconfirmed ? 'SAME' : 'NEUTRAL'}`;
}

async function carriedThisWindow(predictionId: string, windowKey: string) {
  const found = await prisma.signalEvent.findFirst({
    where: {
      predictionId: Number(predictionId),
      kind: { startsWith: `CARRY:${windowKey}:` },
    },
  });
  return Boolean(found);
}

// ---- Trade management on H1 closes ------------------------------------------
//
// H1 is the execution timeframe, so each closed H1 candle is a checkpoint:
// - before entry, a setup that breaks is cancelled (not scored), and the pair
//   waits for a clearer sign (re-read at a later H1 close with H1 required to
//   agree again);
// - after entry, a trade is closed early only on two pieces of evidence on the
//   same H1 close: price back through the far side of the entry zone AND H1 or
//   H4 now pointing against the trade. One wobble is what the stop is for.

export interface ManageDecision {
  action: 'none' | 'cancel' | 'exit';
  reason: string;
  /** Cancellations only. */
  code?: 'H1_INVALIDATION' | 'CONTEXT_FLIP' | 'H1_TURNED';
}

const AGAINST = 15;

export function decideOnH1Close(input: {
  direction: 'LONG' | 'SHORT';
  state: 'waiting' | 'running';
  entryLow: number;
  entryHigh: number;
  invalidationPrice: number;
  h1Close: number;
  h1Score: number;
  h4Score: number | null;
  contextScore: number;
}): ManageDecision {
  const long = input.direction === 'LONG';
  const sign = long ? 1 : -1;
  const side = long ? 'long' : 'short';
  const against = long ? 'bearish' : 'bullish';
  const h1Against = sign * input.h1Score <= -AGAINST;
  const h4Against = input.h4Score !== null && sign * input.h4Score <= -AGAINST;
  const contextAgainst = sign * input.contextScore <= -AGAINST;

  if (input.state === 'waiting') {
    const beyondStop = long
      ? input.h1Close < input.invalidationPrice
      : input.h1Close > input.invalidationPrice;
    if (beyondStop)
      return {
        action: 'cancel',
        code: 'H1_INVALIDATION',
        reason: `Cancelled before entry: H1 closed ${long ? 'below' : 'above'} the invalidation level without the zone filling.`,
      };
    if (contextAgainst)
      return {
        action: 'cancel',
        code: 'CONTEXT_FLIP',
        reason: `Cancelled before entry: the daily/H4 context turned ${against}.`,
      };
    if (h1Against)
      return {
        action: 'cancel',
        code: 'H1_TURNED',
        reason: `Cancelled before entry: H1 turned ${against} against the context. Waiting for a clearer sign.`,
      };
    return { action: 'none', reason: '' };
  }

  const backThrough = long
    ? input.h1Close < input.entryLow
    : input.h1Close > input.entryHigh;
  if (backThrough && (h1Against || h4Against)) {
    const which =
      h1Against && h4Against ? 'H1 and H4' : h1Against ? 'H1' : 'H4';
    return {
      action: 'exit',
      reason: `Exit suggested: H1 closed back ${long ? 'below' : 'above'} the entry zone and ${which} turned ${against} against the ${side}.`,
    };
  }
  return { action: 'none', reason: '' };
}

/** Closed M15 candles from the cache, oldest first (no provider calls). */
async function closedM15(pair: PairCode, now: Date): Promise<Candle[] | null> {
  const cached = await peekStale<Candle[]>(`twelvedata:tf:${pair}:M15`).catch(
    () => null
  );
  if (!cached?.length) return null;
  return [...cached]
    .filter((c) => candleTime(c) + 15 * 60_000 <= now.getTime())
    .sort((a, b) => candleTime(a) - candleTime(b));
}

/** Last H1 close fully processed for every pair (gates the per-minute loop). */
let lastH1Pass = 0;
/** Last closed H1 candle processed per pair, so each candle is checked once. */
const lastManagedH1 = new Map<PairCode, number>();
const H1_MS = 60 * 60_000;
/** Give the provider a moment to publish the candle that just closed. */
const H1_PUBLISH_DELAY_MS = 2 * 60_000;

/**
 * Runs the H1-close checkpoint for every pending trade (current-window
 * signals and earlier trades still running). About one H1 request per pair
 * per hour, only while there is something to manage; no model calls.
 */
export async function manageOnH1Close(now = new Date()) {
  if (!liveDataEnabled() || !isForexOpen(now)) return;
  // Cheap timing gate first: nothing to do until a new H1 candle has closed
  // (and had a moment to publish), so the per-minute loop costs no queries.
  const hourStart = Math.floor(now.getTime() / H1_MS) * H1_MS;
  const lastClosedStart = hourStart - H1_MS;
  if (now.getTime() - hourStart < H1_PUBLISH_DELAY_MS) return;
  if (lastClosedStart <= lastH1Pass) return;

  const rows = await prisma.prediction.findMany({
    where: {
      direction: { not: 'NEUTRAL' },
      continuesId: null,
      validFrom: { lte: now, gte: new Date(now.getTime() - 7 * 24 * H1_MS) },
      outcome: { is: { status: 'PENDING' } },
    },
    include: { outcome: true },
  });
  if (rows.length === 0) {
    lastH1Pass = lastClosedStart;
    return;
  }

  // A pair whose candle isn't published yet is retried next minute.
  let deferred = false;
  for (const pair of new Set(rows.map((r) => r.pairCode as PairCode))) {
    if ((lastManagedH1.get(pair) ?? 0) >= lastClosedStart) continue;
    let h1: Candle[];
    let h4: Candle[] = [];
    let daily: Candle[] = [];
    try {
      h1 = await fetchTimeframeCandles(pair, 'H1', lastClosedStart);
      h4 = await fetchTimeframeCandles(pair, 'H4').catch(() => []);
      daily = await fetchTimeframeCandles(pair, 'DAILY').catch(() => []);
    } catch (error) {
      console.warn(
        `H1 checkpoint skipped for ${pair}.`,
        error instanceof Error ? error.message : error
      );
      deferred = true;
      continue;
    }
    // Only fully closed H1 candles (the provider also returns the live one).
    const closed = h1
      .filter((c) => candleTime(c) + H1_MS <= now.getTime())
      .sort((a, b) => candleTime(a) - candleTime(b));
    const last = closed[closed.length - 1];
    if (!last || candleTime(last) < lastClosedStart) {
      deferred = true; // not published yet
      continue;
    }
    lastManagedH1.set(pair, lastClosedStart);

    // Same indicators the engine uses; analyzeTimeframe expects newest-first.
    const h1View = analyzeTimeframe(pair, 'H1', [...closed].reverse());
    const h4View = h4.length >= 5 ? analyzeTimeframe(pair, 'H4', h4) : null;
    const dailyView =
      daily.length >= 5 ? analyzeTimeframe(pair, 'DAILY', daily) : null;
    if (!h1View) continue;
    const context = intradayConfluence(
      [dailyView, h4View, h1View].filter((v): v is TimeframeView => Boolean(v))
    );
    if (!context) continue;

    // Entries fill on an M15 close, which an H1-only replay cannot see: replay
    // on the cached M15 series when it covers the signal (same source as the
    // entry alerts), and trust a recorded fill or ENTRY_FILLED alert over any
    // replay, so a trade that is already open is never "cancelled before entry".
    const pairRows = rows.filter((r) => r.pairCode === pair);
    const m15 = await closedM15(pair, now);
    const filledIds = new Set(
      (
        await prisma.signalEvent.findMany({
          where: { predictionId: { in: pairRows.map((r) => r.id) }, kind: 'ENTRY_FILLED' },
          select: { predictionId: true },
        })
      ).map((e) => e.predictionId)
    );

    for (const row of pairRows) {
      const p = fromRow(row);
      const fromM15 =
        m15 && m15.length > 0 && candleTime(m15[0]) <= row.validFrom.getTime()
          ? m15.filter((c) => candleTime(c) + M15_MS > row.validFrom.getTime())
          : null;
      const path = replayPath(
        p,
        fromM15 ??
          closed.filter((c) => candleTime(c) + H1_MS > row.validFrom.getTime())
      );
      const knownFill =
        row.outcome?.filledAt != null || filledIds.has(row.id);
      if (path.state === 'waiting' && knownFill) {
        path.state = 'running';
        if (path.fillPrice === null && row.outcome?.fillPrice != null)
          path.fillPrice = Number(row.outcome.fillPrice);
      }
      // Target/stop already traded: settlement records it, nothing to manage.
      if (path.state !== 'waiting' && path.state !== 'running') continue;
      // An unfilled signal whose window is over is just "no position".
      if (path.state === 'waiting' && row.expiresAt <= now) continue;
      // Stop already at entry (TP1 taken): it can no longer lose, let it run.
      if (path.tpHits > 0) continue;

      const decision = decideOnH1Close({
        direction: p.direction as 'LONG' | 'SHORT',
        state: path.state,
        entryLow: p.entryLow,
        entryHigh: p.entryHigh,
        invalidationPrice: p.invalidationPrice,
        h1Close: last.close,
        h1Score: h1View.biasScore,
        h4Score: h4View?.biasScore ?? null,
        contextScore: context.score,
      });
      if (decision.action === 'none') continue;

      const mid = path.fillPrice ?? (p.entryLow + p.entryHigh) / 2;
      const pips = Number(
        (
          (p.direction === 'LONG' ? last.close - mid : mid - last.close) /
          pipSize(pair)
        ).toFixed(1)
      );
      try {
        await prisma.predictionOutcome.update({
          where: { predictionId: row.id },
          data: {
            status: decision.action === 'cancel' ? 'CANCELLED' : 'CLOSED_EARLY',
            resolvedPrice: last.close,
            movementPips: decision.action === 'cancel' ? null : pips,
            evaluatedAt: now,
            source: 'LIVE' as PrismaOutcomeSource,
            note: decision.reason,
            reasonCode: decision.code ?? null,
          },
        });
        console.info(`${pair} #${row.id}: ${decision.reason}`);
        await announceSignalEvent(
          decision.action === 'cancel' ? 'CANCELLED' : 'CLOSED_EARLY',
          p,
          {
            price: last.close,
            pips: decision.action === 'cancel' ? null : pips,
            note: decision.reason,
          }
        ).catch(() => undefined);
      } catch (error) {
        console.warn(
          `Unable to record the H1 checkpoint for prediction ${row.id}.`,
          error instanceof Error ? error.message : error
        );
      }
    }
  }
  if (!deferred) lastH1Pass = lastClosedStart;
}

/**
 * Earlier signals that triggered in their window and are still running,
 * with live progress from the cached M15 candles. Read-only.
 */
export async function getOpenTrades(now = new Date()): Promise<Prediction[]> {
  const rows = await prisma.prediction.findMany({
    where: {
      expiresAt: { lte: now },
      direction: { not: 'NEUTRAL' },
      continuesId: null,
      outcome: { is: { status: 'PENDING' } },
    },
    include: { outcome: true },
    orderBy: { validFrom: 'desc' },
    take: 10,
  });
  const trades: Prediction[] = [];
  for (const row of rows) {
    const p = fromRow(row);
    const holdUntil = tradeHoldUntil(row.validFrom);
    const live = await liveProgress(p, now < holdUntil ? now : holdUntil);
    // Only trades that actually filled; unfilled windows are just awaiting
    // settlement. The cached M15 series covers about two days, so an older
    // trade may not replay from the cache: settlement's stored fill (it
    // records one while the trade runs past its window) still marks it open.
    const filled =
      (live && live.state !== 'waiting' && live.state !== 'neutral') ||
      row.outcome?.filledAt != null;
    if (filled) trades.push({ ...p, live: live ?? null });
  }
  return trades;
}

/**
 * Returns the current signals for the tracked pairs, reading only from the
 * database. Never calls the live providers — generation is owned by the
 * background scheduler (`maintainMarketData`), so web refreshes are free.
 */
export async function getCurrentPredictions(
  now = new Date()
): Promise<Prediction[]> {
  const rows = await Promise.all(
    pairs.map((pair) => activePrediction(pair, now))
  );
  return (
    rows
      .filter((row): row is NonNullable<typeof row> => row !== null)
      // Guard against degenerate levels that may have been stored by an older
      // generation (tiny entry zones, targets inside the zone). Idempotent — once
      // stored signals are sane, this is a no-op.
      .map((row) => normalizeLevels(fromRow(row)))
  );
}

/** Announces a newly published trade (holds and stand-asides are not alerted). */
async function announceNew(row: DbPrediction) {
  const p = fromRow(row);
  if (p.reasonCode === 'DAILY_LOSS_LIMIT') {
    await announceSignalEvent('TRADING_PAUSED', p, {
      note: p.factors[0] ?? null,
    }).catch(() => undefined);
    return;
  }
  if (p.direction === 'NEUTRAL' || p.continuesId) return;
  await announceSignalEvent('SIGNAL_NEW', p).catch((error) =>
    console.warn(
      'New-signal alert failed.',
      error instanceof Error ? error.message : error
    )
  );
}

/** Hard cap on calls per pair per window, cancelled ones included. */
const MAX_CALLS_PER_WINDOW = 4;

/**
 * Room for another trade in this window: at most MAX_SIGNALS_PER_WINDOW
 * trades (cancelled-before-entry calls don't count, they were never trades)
 * and MAX_CALLS_PER_WINDOW calls overall.
 */
async function windowHasRoom(pair: PairCode, window: TradingWindow) {
  const inWindow = { pairCode: pair, windowKey: { startsWith: window.key } };
  const [calls, cancelled] = await Promise.all([
    prisma.prediction.count({ where: inWindow }),
    prisma.prediction.count({
      where: { ...inWindow, outcome: { is: { status: 'CANCELLED' } } },
    }),
  ]);
  return (
    calls - cancelled < MAX_SIGNALS_PER_WINDOW && calls < MAX_CALLS_PER_WINDOW
  );
}

/** Re-checks are attempted at most once per pair per H1 candle. */
const lastRearmCheck = new Map<PairCode, string>();
/** Leave at least this long in the window for a re-check trade to work. */
export const REARM_MIN_LEFT_MS = 45 * 60_000;
const REARM_MIN_TIME_LEFT_MS = REARM_MIN_LEFT_MS;
/** A setup (pair + direction + structure) is not republished within this. */
export const SETUP_COOLDOWN_MS = 6 * 3_600_000;

/** The first H1 close after a trade closed inside the M15 candle at `closedAt`. */
function nextH1Close(closedAt: string): Date {
  const t = new Date(new Date(closedAt).getTime() + 15 * 60_000);
  const close = new Date(t);
  close.setUTCMinutes(0, 0, 0);
  if (close < t) close.setUTCHours(close.getUTCHours() + 1);
  return close;
}

/**
 * Creates the signals for the current session window and, during London
 * and New York, re-checks a pair early when its trade has already reached
 * target or stop:
 * - at the first H1 close after it closed (H1 is the execution timeframe);
 * - after a stop, H1 must clearly agree with the context again;
 * - at most MAX_SIGNALS_PER_WINDOW trades per pair per window, at most one
 *   re-check per H1 candle, and not in the last 45 minutes of the window.
 * Nothing is generated outside the windows (17:00–24:00 UTC, weekends).
 *
 * Free-tier friendly: stored signals are reused until they expire; failed
 * first-generation attempts back off for 15 minutes (`force` bypasses it).
 */
/** A published call turned into a stand-aside, with the reason first. */
function standAside(
  signal: PublishedPrediction,
  reason: string,
  reasonCode: ReasonCode
): PublishedPrediction {
  return {
    ...signal,
    direction: 'NEUTRAL',
    reasonCode,
    confidence: Math.min(signal.confidence, 45),
    target1Price: null,
    target3Price: null,
    blackouts: [],
    rationale: `${reason} ${signal.rationale}`.slice(0, 600),
    factors: [reason, ...signal.factors].slice(0, 5),
    playbook: `${signal.session}: stand aside. ${reason}`.slice(0, 600),
  };
}

/** Closed R so far today (UTC) across both pairs, from stored and live results. */
async function realizedRToday(now: Date): Promise<number> {
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const rows = await prisma.prediction.findMany({
    where: {
      validFrom: { gte: dayStart, lte: now },
      direction: { not: 'NEUTRAL' },
      continuesId: null,
    },
    include: { outcome: true },
  });
  let total = 0;
  for (const row of rows) {
    const p = fromRow(row);
    if (!p.stopPips) continue;
    const status = row.outcome?.status;
    let pips: number | null = null;
    if (status && status !== 'PENDING' && status !== 'CANCELLED')
      pips = row.outcome?.movementPips == null ? null : Number(row.outcome.movementPips);
    else {
      const live = await liveProgress(p).catch(() => null);
      if (live && (live.state === 'stopped' || live.state === 'target')) pips = live.pips;
    }
    if (pips !== null) total += pips / p.stopPips;
  }
  return total;
}

/**
 * Portfolio rules (risk.ts) on the calls about to be published: no second
 * trade on the same USD side as one already open or waiting for entry, and
 * nothing new after the daily loss limit. The higher-confidence call of a
 * clashing pair in the same batch goes first.
 */
async function applyPortfolioRules(
  signals: PublishedPrediction[],
  now: Date
): Promise<PublishedPrediction[]> {
  if (!signals.some((s) => s.direction !== 'NEUTRAL')) return signals;
  const exposures: Exposure[] = [];
  const candidates = await prisma.prediction.findMany({
    where: {
      direction: { not: 'NEUTRAL' },
      continuesId: null,
      validFrom: { lte: now },
      outcome: { status: 'PENDING' },
    },
    include: { outcome: true },
  });
  for (const row of candidates) {
    const live = await liveProgress(fromRow(row), now).catch(() => null);
    const waiting = row.expiresAt > now && (!live || live.state === 'waiting');
    if (waiting || live?.state === 'running')
      exposures.push({ pairCode: row.pairCode as PairCode, direction: row.direction as Direction });
  }
  const lost = await realizedRToday(now).catch(() => 0);
  const ordered = [...signals].sort((a, b) => b.confidence - a.confidence);
  const out = new Map<string, PublishedPrediction>();
  for (const signal of ordered) {
    // The same setup (pair + direction + structure) is not published twice
    // within SETUP_COOLDOWN_MS, whatever triggered the read.
    const key = signal.meta?.features.setupKey;
    if (signal.direction !== 'NEUTRAL' && key) {
      const seen = await prisma.prediction
        .findFirst({
          where: {
            features: { path: ['setupKey'], equals: key },
            validFrom: { gte: new Date(now.getTime() - SETUP_COOLDOWN_MS) },
          },
          select: { id: true, validFrom: true },
        })
        .catch(() => null);
      if (seen) {
        const reason = `Same setup as the signal published at ${utcClock(seen.validFrom.toISOString())} — not republished within ${SETUP_COOLDOWN_MS / 3_600_000} hours.`;
        console.info(`${signal.pairCode}: ${reason}`);
        out.set(signal.pairCode, standAside(signal, reason, 'DUPLICATE_SETUP'));
        continue;
      }
    }
    // Execution: an abnormally wide live spread (when a terminal reports one).
    const spread = await liveSpread(signal.pairCode, now).catch(() => null);
    if (signal.meta) signal.meta.features.spreadPips = spread?.spreadPips ?? null;
    if (signal.direction !== 'NEUTRAL' && spread?.wide) {
      const reason = `Live spread ${spread.spreadPips} pips is above the ${MAX_SPREAD_PIPS[signal.pairCode]}-pip limit — no entry at this cost.`;
      console.info(`${signal.pairCode}: ${reason}`);
      out.set(signal.pairCode, standAside(signal, reason, 'WIDE_SPREAD'));
      continue;
    }
    const block = portfolioBlock(signal, exposures, lost);
    if (block) {
      console.info(`${signal.pairCode}: ${block.reason}`);
      out.set(signal.pairCode, standAside(signal, block.reason, block.code));
      continue;
    }
    if (signal.direction !== 'NEUTRAL')
      exposures.push({ pairCode: signal.pairCode, direction: signal.direction });
    out.set(signal.pairCode, signal);
  }
  return signals.map((s) => out.get(s.pairCode) ?? s);
}

export async function getOrCreatePredictions(
  now = new Date(),
  options?: { force?: boolean }
): Promise<Prediction[]> {
  if (!liveDataEnabled()) return [];
  const window = tradingWindowAt(now);
  if (!window) return getCurrentPredictions(now);

  // Free-plan guard: near the daily allowance, scans stop first, then
  // everything new; stored signals keep being served.
  const budget = await creditBudget();
  if (budget === 'exhausted') {
    console.warn('Provider credits nearly used up for today: no new reads.');
    return getCurrentPredictions(now);
  }
  const activeRows = await Promise.all(
    pairs.map((pair) => activePrediction(pair, now))
  );
  // Earlier trades still running: a window's analysis may carry them forward.
  const open = await getOpenTrades(now).catch(() => [] as Prediction[]);
  const targets: GenerationTarget[] = [];
  const closedRows = new Map<PairCode, DbPrediction>();

  for (const [index, pair] of pairs.entries()) {
    const active = activeRows[index];
    if (!active) {
      // Already analysed this window and carried the open trade: nothing to do.
      const prior = open.find((t) => t.pairCode === pair);
      if (prior && (await carriedThisWindow(prior.id, window.key))) continue;
      targets.push({ pair });
      continue;
    }
    if (budget !== 'ok' || !window.rearm || active.continuesId !== null)
      continue;
    // Hourly scan (SIGNAL_SCANS=hourly): after a stand-aside, the pair is
    // read again at each H1 close. It publishes only a real setup; another
    // stand-aside leaves the window's call as it is.
    if (active.direction === 'NEUTRAL') {
      if (liveScanMode() !== 'hourly') continue;
      if (
        now < nextH1Close(active.validFrom.toISOString()) ||
        window.end.getTime() - now.getTime() < REARM_MIN_TIME_LEFT_MS
      )
        continue;
      const hourKey = now.toISOString().slice(0, 13);
      if (lastRearmCheck.get(pair) === hourKey) continue;
      if (!(await windowHasRoom(pair, window))) continue;
      lastRearmCheck.set(pair, hourKey);
      targets.push({ pair, scan: true });
      closedRows.set(pair, active);
      continue;
    }
    // Early re-check: only for a real trade that is already finished — by
    // target or stop, or by the H1 checkpoint (cancelled / closed early).
    const status = active.outcome?.status;
    let checkAt: Date;
    let after: GenerationTarget['rearmAfter'];
    if (
      (status === 'CANCELLED' || status === 'CLOSED_EARLY') &&
      active.outcome?.evaluatedAt
    ) {
      // Wait for a clearer sign: at least the next H1 close, H1 aligned again.
      checkAt = nextH1Close(active.outcome.evaluatedAt.toISOString());
      after = 'stopped';
    } else {
      const live = await liveProgress(fromRow(active));
      if (
        !live ||
        (live.state !== 'target' && live.state !== 'stopped') ||
        !live.closedAt
      )
        continue;
      checkAt = nextH1Close(live.closedAt);
      // Closed at a trailed stop means price came back: H1 must agree again.
      const allTargets = active.target3Price === null ? 1 : 3;
      after =
        live.state === 'target' && live.tpHits >= allTargets
          ? 'target'
          : 'stopped';
    }
    if (
      now < checkAt ||
      window.end.getTime() - now.getTime() < REARM_MIN_TIME_LEFT_MS
    )
      continue;
    const hourKey = now.toISOString().slice(0, 13);
    if (lastRearmCheck.get(pair) === hourKey) continue;
    if (!(await windowHasRoom(pair, window))) continue;
    lastRearmCheck.set(pair, hourKey);
    targets.push({ pair, rearmAfter: after });
    closedRows.set(pair, active);
  }

  if (targets.length === 0) return getCurrentPredictions(now);

  // First-generation attempts share the failure cooldown; re-checks are
  // already limited to one per H1 candle.
  const firstGen = targets.filter((t) => !t.rearmAfter && !t.scan);
  if (firstGen.length > 0 && !options?.force) {
    if (now.getTime() - lastAiGenerationAttempt < AI_GENERATION_COOLDOWN_MS) {
      const rearms = targets.filter((t) => t.rearmAfter || t.scan);
      targets.splice(0, targets.length, ...rearms);
    } else {
      lastAiGenerationAttempt = now.getTime();
    }
  }
  if (targets.length === 0) return getCurrentPredictions(now);

  let signals: Prediction[] = [];
  try {
    signals = await liveIntradayPredictions(now, window, targets);
    // Same direction (or neutral) as a trade still running: carry that trade
    // instead of publishing — one trade, counted once.
    const published: Prediction[] = [];
    for (const signal of signals) {
      const decision = openTradeDecision(signal, open);
      if (decision.action === 'publish') {
        published.push(decision.signal);
        continue;
      }
      await prisma.signalEvent
        .create({
          data: {
            predictionId: Number(decision.prior.id),
            kind: carryKind(window.key, decision.reconfirmed),
          },
        })
        .catch(() => undefined); // already recorded this window
      console.info(
        `${signal.pairCode}: ${window.label} analysis ${decision.reconfirmed ? 're-confirmed' : 'is neutral on'} the open trade #${decision.prior.id}; carried, nothing new published.`
      );
    }
    signals = await applyPortfolioRules(signals, now);
  } catch (error) {
    console.warn(
      'Intraday generation unavailable; keeping the stored signals.',
      error instanceof Error ? error.message : error
    );
    return getCurrentPredictions(now);
  }

  for (const target of targets) {
    const signal = signals.find((s) => s.pairCode === target.pair);
    if (!signal) continue;
    try {
      if (target.rearmAfter || target.scan) {
        // A re-check only publishes a new trade; a stand-aside keeps the
        // window's existing call on screen until the window ends.
        if (signal.direction === 'NEUTRAL') {
          console.info(
            `${target.scan ? 'Hourly scan' : 'Re-check'} for ${target.pair}: no new setup this candle${signal.reasonCode ? ` (${signal.reasonCode})` : ''}.`
          );
          continue;
        }
        if (!(await windowHasRoom(target.pair, window))) continue;
        // Keys count every call in the window (cancelled ones included).
        const used = await prisma.prediction.count({
          where: {
            pairCode: target.pair,
            windowKey: { startsWith: window.key },
          },
        });
        const closed = closedRows.get(target.pair);
        // The closed trade is finished: end it now so it settles and moves
        // to history, and the new call becomes the active one.
        if (closed) {
          await prisma.prediction.update({
            where: { id: closed.id },
            data: { expiresAt: now },
          });
        }
        const created = await insertPrediction({
          ...signal,
          windowKey: `${window.key}-${used + 1}`,
        });
        await announceNew(created);
      } else {
        await announceNew(await insertPrediction(signal));
      }
    } catch (error) {
      // Window race (unique pairCode + windowKey): keep what is stored.
      console.warn(
        `Unable to store signal for ${target.pair}.`,
        error instanceof Error ? error.message : error
      );
    }
  }
  return getCurrentPredictions(now);
}

export async function getHistory(
  limit = 50,
  now = new Date(),
  options?: {
    days?: number;
    session?: string;
    pair?: PairCode;
    /** Internal reads (performance) may exceed the 200-row page size. */
    maxRows?: number;
    /**
     * Neutral stand-asides are kept (analytics, the stand-aside count) but
     * are not outcomes, so lists leave them out unless asked.
     */
    includeStandAsides?: boolean;
  }
) {
  // Read-only: expired-signal evaluation is owned by maintainMarketData().
  const days = options?.days ?? 30;
  const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const rows = await prisma.prediction.findMany({
    where: {
      // Legacy "hold" rows managed another trade; they are not results.
      continuesId: null,
      expiresAt: { lte: now, gte: since },
      ...(options?.includeStandAsides ? {} : { direction: { not: 'NEUTRAL' } }),
      ...(options?.session ? { session: options.session } : {}),
      ...(options?.pair ? { pairCode: options.pair } : {}),
    },
    include: { outcome: true },
    orderBy: { validFrom: 'desc' },
    take: Math.min(Math.max(limit, 1), options?.maxRows ?? 200),
  });
  return rows.map(fromRow);
}

/** One published signal by id, with live progress while it is still open (trade plan page). */
export async function getPredictionById(id: number, now = new Date()) {
  const row = await prisma.prediction.findUnique({ where: { id }, include: { outcome: true } });
  if (!row) return null;
  const p = fromRow(row);
  const pending = (row.outcome?.status ?? 'PENDING') === 'PENDING';
  const live = pending && p.direction !== 'NEUTRAL' ? await liveProgress(p, now).catch(() => null) : null;
  return { ...p, live: live ?? null };
}

export async function getPairPrediction(pairCode: PairCode, now = new Date()) {
  const active = await activePrediction(pairCode, now);
  return active ? fromRow(active) : null;
}

// ---- Weekend weekly outlook (monthly → down) --------------------------------

const HTF_ORDER: Timeframe[] = ['MONTHLY', 'WEEKLY', 'DAILY', 'H4', 'H1'];

/** The week the outlook should cover: current week, or next week on weekends. */
export function targetWeek(now = new Date()): {
  weekKey: string;
  weekStart: Date;
  weekEnd: Date;
} {
  const anchor = tradingWeekAnchor(
    isForexOpen(now) ? now : nextMarketOpen(now)
  );
  const weekKey = weekKeyFor(anchor);
  const { weekStart, weekEnd } = weekBounds(anchor);
  return { weekKey, weekStart, weekEnd };
}

interface DeterministicOutlook {
  pairCode: PairCode;
  bias: WeeklyBias;
  confidence: number;
  headline: string;
  narrative: string;
  supports: number[];
  resistances: number[];
  scenarios: WeeklyOutlook['scenarios'];
  catalysts: string[];
  tradingPlan: string;
  price: number;
  confluence: Confluence;
}

function buildDeterministicOutlook(
  pair: PairCode,
  mtf: MultiTimeframe,
  weekEvents: LiveMarketEvent[],
  weekLabel: string
): DeterministicOutlook | null {
  const views: TimeframeView[] = [];
  for (const tf of HTF_ORDER) {
    const candles = mtf[tf];
    if (!candles || candles.length < 5) continue;
    const view = analyzeTimeframe(pair, tf, candles);
    if (view) views.push(view);
  }
  if (views.length < 3) return null;
  const conf = confluence(views, 0);
  if (!conf) return null;

  const bias: WeeklyBias =
    conf.direction === 'LONG'
      ? 'BULLISH'
      : conf.direction === 'SHORT'
        ? 'BEARISH'
        : 'NEUTRAL';
  const h1 = views.find((v) => v.timeframe === 'H1');
  const daily = views.find((v) => v.timeframe === 'DAILY');
  const price = h1?.price ?? daily?.price ?? views[views.length - 1].price;
  const atrValue = daily?.atr ?? h1?.atr ?? null;
  const atrP = atrValue !== null ? toPips(pair, atrValue) : 30;

  const byTf = (tf: Timeframe) => views.find((v) => v.timeframe === tf);
  const monthly = byTf('MONTHLY');
  const weekly = byTf('WEEKLY');

  const line = (v?: TimeframeView) =>
    v
      ? `${v.timeframe.toLowerCase()} ${v.bias.toLowerCase()} (${v.biasScore})`
      : null;
  const narrative = [
    monthly || weekly
      ? `Higher timeframes ${monthly && weekly && monthly.bias === weekly.bias ? `agree ${monthly.bias.toLowerCase()}` : `are mixed (${[line(monthly), line(weekly)].filter(Boolean).join(' vs ')})`} heading into ${weekLabel}.`
      : null,
    daily
      ? `The daily ${daily.bias.toLowerCase()} read (${daily.biasScore}) with H1 ATR near ${atrP.toFixed(0)} pips sets the day-trading range for the week.`
      : null,
    conf.direction === 'NEUTRAL'
      ? 'With no clear alignment, the edge is at the range edges — mid-range entries are the losing trade this week.'
      : `Intraday pullbacks ${conf.direction === 'LONG' ? 'into support' : 'into resistance'} in line with the ${bias.toLowerCase()} bias are the A-trade; counter-trend entries need a killzone rejection.`,
  ]
    .filter(Boolean)
    .join(' ');

  const swingLows = views
    .map((v) => v.swingLow)
    .filter((n): n is number => n !== null);
  const swingHighs = views
    .map((v) => v.swingHigh)
    .filter((n): n is number => n !== null);
  // Levels: the nearest higher-timeframe zones (previous day/week, Daily/H4
  // pivots and demand/supply) — the same map the intraday engine trades
  // from; the timeframe range extremes only fill in when there are none.
  const zones = buildZoneMap(pair, mtf, price, Date.now(), {
    orderBlocks: false,
  }).zones.filter((z) => z.higherTimeframe);
  const mids = (list: typeof zones) =>
    list.map((z) => roundToPip(pair, (z.low + z.high) / 2));
  const zoneSupports = mids(
    zones.filter((z) => z.high < price).sort((a, b) => b.high - a.high)
  ).slice(0, 3);
  const zoneResistances = mids(
    zones.filter((z) => z.low > price).sort((a, b) => a.low - b.low)
  ).slice(0, 3);
  const supports =
    zoneSupports.length > 0
      ? zoneSupports
      : [...new Set(swingLows.map((n) => roundToPip(pair, n)))]
          .filter((n) => n < price)
          .sort((a, b) => b - a)
          .slice(0, 3);
  const resistances =
    zoneResistances.length > 0
      ? zoneResistances
      : [...new Set(swingHighs.map((n) => roundToPip(pair, n)))]
          .filter((n) => n > price)
          .sort((a, b) => a - b)
          .slice(0, 3);

  const res1 = resistances[0] ?? price + atrP * pipSize(pair) * 2;
  const sup1 = supports[0] ?? price - atrP * pipSize(pair) * 2;
  const scenarios: WeeklyOutlook['scenarios'] = {
    bull: {
      trigger: `Daily close above ${res1} with H1 holding higher lows`,
      target: roundToPip(pair, res1 + atrP * pipSize(pair)),
    },
    base: {
      trigger: `Range between ${sup1} and ${res1} — trade edges, skip the middle`,
      target: roundToPip(pair, price),
    },
    bear: {
      trigger: `Daily close below ${sup1} with H1 holding lower highs`,
      target: roundToPip(pair, sup1 - atrP * pipSize(pair)),
    },
  };

  const dayName = (d: Date) =>
    d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  const catalysts = weekEvents
    .filter((e) => e.impact !== 'LOW')
    .sort((a, b) => a.eventDate.getTime() - b.eventDate.getTime())
    .slice(0, 6)
    .map(
      (e) =>
        `${dayName(e.eventDate)} ${e.currency} ${e.impact.toLowerCase()} impact: ${e.title}`
    );
  if (catalysts.length === 0)
    catalysts.push(
      'No high-impact catalysts scheduled — a technical week; levels rule.'
    );

  const sessionFocus =
    pair === 'EUR/USD'
      ? 'London killzone (07–10 UTC) and the New York open (12–15 UTC)'
      : 'Tokyo/London handoff and the New York open (12–15 UTC)';
  const tradingPlan =
    `Focus on ${sessionFocus}; take only ${bias.toLowerCase()}-aligned entries at the listed ` +
    `levels with 12–30 pip stops sized to H1 ATR. ` +
    `If ${bias === 'BULLISH' ? sup1 : bias === 'BEARISH' ? res1 : 'the range edges'} breaks and holds into a session close, flip the intraday bias. ` +
    `Stand aside through red headline prints.`;

  return {
    pairCode: pair,
    bias,
    confidence: conf.confidence,
    headline: `${pair} leans ${bias.toLowerCase()} into ${weekLabel} (${conf.confidence}% conviction)`,
    narrative: narrative.slice(0, 2000),
    supports,
    resistances,
    scenarios,
    catalysts,
    tradingPlan: tradingPlan.slice(0, 1200),
    price,
    confluence: conf,
  };
}

function mergeOutlookAi(
  det: DeterministicOutlook,
  ai?: WeeklyAiOutlook
): Omit<DeterministicOutlook, 'price' | 'confluence'> & {
  engine: 'RULE_BASED' | 'DEEPSEEK';
} {
  if (!ai) return { ...det, engine: 'RULE_BASED' as const };
  return {
    pairCode: det.pairCode,
    bias: ai.bias,
    confidence: Math.max(15, Math.min(92, ai.confidence)),
    headline: ai.headline,
    narrative: ai.narrative,
    supports: ai.supports.length > 0 ? ai.supports : det.supports,
    resistances: ai.resistances.length > 0 ? ai.resistances : det.resistances,
    scenarios: {
      bull: { trigger: ai.bullTrigger, target: ai.bullTarget },
      base: { trigger: ai.baseTrigger, target: ai.baseTarget },
      bear: { trigger: ai.bearTrigger, target: ai.bearTarget },
    },
    catalysts: ai.catalysts.length > 0 ? ai.catalysts : det.catalysts,
    tradingPlan: ai.tradingPlan,
    engine: 'DEEPSEEK' as const,
  };
}

export async function getWeeklyOutlook(
  weekKey?: string
): Promise<WeeklyOutlook[]> {
  const key = weekKey ?? targetWeek(new Date()).weekKey;
  const rows = await prisma.weeklyOutlook.findMany({
    where: { weekKey: key },
    orderBy: { pairCode: 'asc' },
  });
  return rows.map(outlookFromRow);
}

/**
 * Creates the week's outlook if missing. Runs in maintenance (never on web
 * refresh). Deterministic core always; AI refinement when configured.
 */
export async function getOrCreateWeeklyOutlook(
  now = new Date(),
  options?: { force?: boolean }
): Promise<WeeklyOutlook[]> {
  const { weekKey, weekStart, weekEnd } = targetWeek(now);
  const existing = await prisma.weeklyOutlook.findMany({ where: { weekKey } });
  if (existing.length >= pairs.length && !options?.force) {
    return existing.map(outlookFromRow);
  }

  if (!liveDataEnabled()) return existing.map(outlookFromRow);

  const nowMs = now.getTime();
  if (
    !options?.force &&
    nowMs - lastOutlookGenerationAttempt < OUTLOOK_GENERATION_COOLDOWN_MS
  ) {
    return existing.map(outlookFromRow);
  }
  lastOutlookGenerationAttempt = nowMs;

  const weekLabel = `week of ${weekStart.toISOString().slice(0, 10)}`;
  let weekEvents: LiveMarketEvent[] = [];
  try {
    weekEvents = await fetchWeekEvents(weekStart);
  } catch (error) {
    console.warn(
      'Week-ahead calendar unavailable for the outlook.',
      error instanceof Error ? error.message : error
    );
  }

  const dets: DeterministicOutlook[] = [];
  for (const pair of pairs) {
    try {
      const mtf = await fetchMultiTimeframe(pair);
      const det = buildDeterministicOutlook(pair, mtf, weekEvents, weekLabel);
      if (det) dets.push(det);
      else console.warn(`Insufficient HTF context for the ${pair} outlook.`);
    } catch (error) {
      console.warn(
        `HTF fetch failed for the ${pair} outlook.`,
        error instanceof Error ? error.message : error
      );
    }
  }
  if (dets.length === 0) return existing.map(outlookFromRow);

  let aiOuts: WeeklyAiOutlook[] = [];
  if (aiAnalysisEnabled()) {
    try {
      aiOuts = await requestWeeklyAnalysis(
        dets.map((d) => ({
          pairCode: d.pairCode,
          price: d.price,
          confluence: d.confluence,
          session: 'Weekend preparation',
          killzoneHint: 'Plan London/NY killzones for the week ahead.',
        })),
        weekEvents,
        weekLabel
      );
    } catch (error) {
      console.warn(
        'AI weekly refinement unavailable; publishing deterministic outlook.',
        error instanceof Error ? error.message : error
      );
    }
  }

  const modelName = process.env.DEEPSEEK_MODEL ?? 'deepseek-v4-flash';
  const result: WeeklyOutlook[] = [];
  for (const det of dets) {
    const merged = mergeOutlookAi(
      det,
      aiOuts.find((o) => o.pairCode === det.pairCode)
    );
    try {
      const row = await prisma.weeklyOutlook.upsert({
        where: { weekKey_pairCode: { weekKey, pairCode: det.pairCode } },
        update: {
          bias: merged.bias as PrismaWeeklyBias,
          confidence: merged.confidence,
          headline: merged.headline,
          narrative: merged.narrative,
          supports: merged.supports as unknown as Prisma.InputJsonValue,
          resistances: merged.resistances as unknown as Prisma.InputJsonValue,
          scenarios: merged.scenarios as unknown as Prisma.InputJsonValue,
          catalysts: merged.catalysts as unknown as Prisma.InputJsonValue,
          tradingPlan: merged.tradingPlan,
          engine: merged.engine as PrismaPredictionEngine,
          modelName:
            merged.engine === 'DEEPSEEK' ? modelName : 'mtf-confluence-v2',
          weekStart,
          weekEnd,
        },
        create: {
          weekKey,
          pairCode: det.pairCode,
          bias: merged.bias as PrismaWeeklyBias,
          confidence: merged.confidence,
          headline: merged.headline,
          narrative: merged.narrative,
          supports: merged.supports as unknown as Prisma.InputJsonValue,
          resistances: merged.resistances as unknown as Prisma.InputJsonValue,
          scenarios: merged.scenarios as unknown as Prisma.InputJsonValue,
          catalysts: merged.catalysts as unknown as Prisma.InputJsonValue,
          tradingPlan: merged.tradingPlan,
          engine: merged.engine as PrismaPredictionEngine,
          modelName:
            merged.engine === 'DEEPSEEK' ? modelName : 'mtf-confluence-v2',
          weekStart,
          weekEnd,
        },
      });
      result.push(outlookFromRow(row));
    } catch (error) {
      console.warn(
        `Unable to store the ${det.pairCode} weekly outlook.`,
        error instanceof Error ? error.message : error
      );
    }
  }
  return result.length > 0 ? result : existing.map(outlookFromRow);
}

async function syncEventsSafely(now: Date) {
  const events = await fetchLiveEvents(now);
  for (const event of events) {
    await prisma.marketEvent.upsert({
      where: { externalId: event.externalId },
      update: {
        currency: event.currency,
        title: event.title,
        eventDate: event.eventDate,
        impact: event.impact,
        forecast: event.forecast,
        previousValue: event.previousValue,
      },
      create: event,
    });
  }
}

/**
 * Background maintenance, run periodically by the server. This is the only
 * place that calls the live providers for normal operation — web refreshes
 * read the database instead. It synchronizes the calendar, settles expired
 * signals against the live feed, generates the current window's signals while
 * the market is open, and keeps the weekly outlook fresh.
 * `force: true` bypasses the generation cooldowns (used by explicit retries).
 */
export async function maintainMarketData(
  now = new Date(),
  options?: { force?: boolean }
) {
  // Single-flight: the scheduler tick and a user's "Retry" (or several users
  // retrying at once) used to run overlapping passes, each one missing the
  // still-empty cache and firing its own round of provider calls.
  if (maintenanceRun) return maintenanceRun;
  // A forced pass bypasses the provider cooldowns, and any signed-in user can
  // ask for one; cap how often that may happen across the whole server.
  let force = options?.force ?? false;
  if (force) {
    if (Date.now() - lastForcedRun < FORCED_RUN_COOLDOWN_MS) force = false;
    else lastForcedRun = Date.now();
  }
  const started = Date.now();
  maintenanceRun = runMaintenance(now, { force })
    .then(() => {
      // Signals may have been created or settled: open dashboards refetch.
      broadcastDashboardChanged();
      ops.maintenance = {
        at: new Date().toISOString(),
        ms: Date.now() - started,
        ok: true,
        error: null,
      };
    })
    .catch((error: unknown) => {
      ops.maintenance = {
        at: new Date().toISOString(),
        ms: Date.now() - started,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
      throw error;
    })
    .finally(() => {
      maintenanceRun = null;
    });
  return maintenanceRun;
}

let maintenanceRun: Promise<void> | null = null;

/** Background job health, for the admin page. */
const ops = {
  startedAt: new Date().toISOString(),
  maintenance: null as null | {
    at: string;
    ms: number;
    ok: boolean;
    error: string | null;
  },
  candleLoopAt: null as string | null,
};

export function getOpsStatus() {
  return ops;
}

// ---- Candle-close loop ---------------------------------------------------------
//
// Runs every minute but only acts once per closed M15 candle, and only when
// something is open:
// - refreshes M15 for pairs with open signals / trades / journal trades
//   (1 credit per pair per refresh; at most every LIVE_PROGRESS_REFRESH_MINUTES,
//   default 15 → ~4 credits per pair per hour while something is open);
// - announces entry fills, targets and stops as soon as they show up;
// - closes users' journal trades at their own stop or target;
// - runs the H1 checkpoint (it throttles itself to one pass per H1 close).

const M15_MS = 15 * 60_000;
/** Events older than this are recorded but not alerted. */
const STALE_ALERT_MS = 2 * 60 * 60_000;
const LIVE_REFRESH_MS =
  Math.max(0, Number(process.env.LIVE_PROGRESS_REFRESH_MINUTES ?? 15)) * 60_000;
let lastTrackedM15 = 0;
const lastM15Refresh = new Map<PairCode, number>();
let candleLoopRun: Promise<void> | null = null;

export function onCandleClose(now = new Date()) {
  if (candleLoopRun) return candleLoopRun;
  ops.candleLoopAt = now.toISOString();
  candleLoopRun = (async () => {
    // Most ticks are no-ops; only tell clients when an H1 or M15 pass ran.
    const before = `${lastH1Pass}:${lastTrackedM15}`;
    await manageOnH1Close(now).catch((error) =>
      console.warn(
        'H1 checkpoint failed.',
        error instanceof Error ? error.message : error
      )
    );
    await trackOnM15Close(now).catch((error) =>
      console.warn(
        'M15 tracking failed.',
        error instanceof Error ? error.message : error
      )
    );
    if (`${lastH1Pass}:${lastTrackedM15}` !== before)
      broadcastDashboardChanged();
  })().finally(() => {
    candleLoopRun = null;
  });
  return candleLoopRun;
}

async function trackOnM15Close(now: Date) {
  if (!liveDataEnabled() || !isForexOpen(now)) return;
  const lastClosedStart = Math.floor(now.getTime() / M15_MS) * M15_MS - M15_MS;
  // Once per M15 close, a minute after it (the provider needs to publish it).
  if (lastClosedStart <= lastTrackedM15) return;
  if (now.getTime() - (lastClosedStart + M15_MS) < 60_000) return;
  lastTrackedM15 = lastClosedStart;

  const since = new Date(now.getTime() - 7 * 24 * 3_600_000);
  const [trades, userTrades] = await Promise.all([
    prisma.prediction.findMany({
      where: {
        direction: { not: 'NEUTRAL' },
        continuesId: null,
        validFrom: { lte: now, gte: since },
        outcome: { is: { status: 'PENDING' } },
      },
      include: { outcome: true },
    }),
    prisma.userTrade.findMany({
      where: {
        exitPrice: null,
        OR: [{ stopPrice: { not: null } }, { targetPrice: { not: null } }],
        // MT5-synced trades close from the broker's own fills.
        AND: [{ OR: [{ source: null }, { source: { not: 'mt5' } }] }],
        prediction: { validFrom: { gte: since } },
      },
      include: { prediction: { include: { outcome: true } } },
    }),
  ]);
  if (trades.length === 0 && userTrades.length === 0) return;

  // Fresh M15 for the pairs that need it (respecting the refresh interval).
  const pairsNeeded = new Set<PairCode>([
    ...trades.map((t) => t.pairCode as PairCode),
    ...userTrades.map((t) => t.prediction.pairCode as PairCode),
  ]);
  for (const pair of pairsNeeded) {
    if (LIVE_REFRESH_MS === 0) break;
    if (
      now.getTime() - (lastM15Refresh.get(pair) ?? 0) <
      LIVE_REFRESH_MS - 30_000
    )
      continue;
    lastM15Refresh.set(pair, now.getTime());
    await fetchTimeframeCandles(pair, 'M15', lastClosedStart).catch((error) =>
      console.warn(
        `M15 refresh failed for ${pair}.`,
        error instanceof Error ? error.message : error
      )
    );
  }

  // Closed candles only, oldest first, from the cache (no extra requests).
  const closedSeries = async (pair: PairCode, from: Date) => {
    for (const tf of ['M15', 'H1'] as const) {
      const span = CANDLE_MS[tf] ?? 3_600_000;
      const cached = await peekStale<Candle[]>(
        `twelvedata:tf:${pair}:${tf}`
      ).catch(() => null);
      if (!cached?.length) continue;
      const ordered = [...cached]
        .filter((c) => candleTime(c) + span <= now.getTime())
        .sort((x, y) => candleTime(x) - candleTime(y));
      if (!ordered.length || candleTime(ordered[0]) > from.getTime()) continue;
      const since = ordered.filter((c) => candleTime(c) + span > from.getTime());
      // Published less than a candle ago: nothing has closed since, so there
      // is nothing to replay yet (an empty list used to crash the loop).
      return since.length > 0 ? since : null;
    }
    return null;
  };

  // Engine trades: entry fills, targets and stops, announced as they happen.
  for (const row of trades) {
    const p = fromRow(row);
    const candles = await closedSeries(p.pairCode, row.validFrom);
    if (!candles) continue;
    const path = replayPath(p, candles);
    if (path.state === 'neutral') continue;
    // Old news (e.g. the first run after a deploy) is logged, not alerted.
    const stale = (at: number | null) =>
      at !== null && now.getTime() - at > STALE_ALERT_MS;
    const announce = (
      kind: Parameters<typeof announceSignalEvent>[0],
      at: number | null,
      extra: Parameters<typeof announceSignalEvent>[2] = {}
    ) =>
      announceSignalEvent(kind, p, extra, { silent: stale(at) }).catch(
        () => undefined
      );
    if (path.state === 'waiting') {
      // Before entry: approach, touch, and the ways a setup can die.
      const lastAt = candleTime(candles[candles.length - 1]);
      if (path.voidReason) {
        await announce('SETUP_VOID', lastAt, { note: path.voidReason });
        continue;
      }
      if (row.expiresAt <= now) continue;
      if (path.newsBlockedAt !== null)
        await announce('ENTRY_BLOCKED_NEWS', path.newsBlockedAt);
      if (path.expiredTouches > 0)
        await announce('CONFIRMATION_EXPIRED', lastAt);
      if (path.awaitingConfirmation && path.touchedAt !== null)
        await announce('ZONE_TOUCHED', path.touchedAt);
      else if (
        path.touchedAt === null &&
        path.lastClose !== null &&
        distanceToZonePips(p, path.lastClose) <= APPROACH_PIPS
      )
        await announce('APPROACHING_ZONE', lastAt, { price: path.lastClose });
      continue;
    }
    // Every step, in order, so a fast move still reads as a story.
    const managed = p.target3Price !== null;
    await announce('ENTRY_FILLED', path.filledAt, { price: path.fillPrice });
    if (managed && path.tpHits >= 1) await announce('TP1_HIT', path.tp1At);
    if (managed && path.tpHits >= 2) await announce('TP2_HIT', path.tp2At);
    if (path.state === 'stopped')
      await announce('STOP_HIT', path.closedAt, { pips: path.pips });
    else if (path.state === 'target') {
      const done = !managed || path.tpHits >= 3;
      await announce(
        !managed ? 'TARGET_HIT' : done ? 'TP3_HIT' : 'TRAIL_STOP_HIT',
        path.closedAt,
        { pips: path.pips, note: targetNote(path, managed) }
      );
    }
  }

  // Users' own trades: exit detected at their stop or target.
  for (const trade of userTrades) {
    const p = fromRow(trade.prediction);
    const candles = await closedSeries(p.pairCode, trade.prediction.validFrom);
    if (!candles) continue;
    const long = trade.side === 'LONG';
    const entry =
      trade.entryPrice !== null
        ? Number(trade.entryPrice)
        : (p.entryLow + p.entryHigh) / 2;
    const stop =
      trade.stopPrice !== null
        ? Number(trade.stopPrice)
        : long
          ? -Infinity
          : Infinity;
    const target =
      trade.targetPrice !== null
        ? Number(trade.targetPrice)
        : long
          ? Infinity
          : -Infinity;
    const path = replayPath(
      {
        pairCode: p.pairCode,
        direction: trade.side,
        entryLow: entry,
        entryHigh: entry,
        targetPrice: target,
        invalidationPrice: stop,
      },
      candles
    );
    if (path.state !== 'target' && path.state !== 'stopped') continue;
    let reason: 'target' | 'stop' | 'breakeven' =
      path.state === 'target' ? 'target' : 'stop';
    // A stop sitting exactly at the entry is a breakeven scratch, not a loss:
    // trace it as breakeven so the journal tells the real story.
    if (
      reason === 'stop' &&
      Number.isFinite(stop) &&
      Math.abs(stop - entry) < entry * 1e-9
    ) {
      reason = 'breakeven';
    }
    const exitPrice = reason === 'target' ? target : stop;
    await prisma.userTrade.update({
      where: { id: trade.id },
      data: {
        exitPrice,
        exitedAt: path.closedAt ? new Date(path.closedAt) : now,
        exitReason: reason,
      },
    });
    emitToUser(trade.userId, 'journal:changed');
    await announceMyTradeClosed(
      trade.userId,
      p,
      reason,
      exitPrice,
      path.pips
    ).catch(() => undefined);
  }
}
const FORCED_RUN_COOLDOWN_MS = 5 * 60_000;
let lastForcedRun = 0;

async function runMaintenance(now: Date, options?: { force?: boolean }) {
  if (liveDataEnabled()) {
    try {
      await syncEventsSafely(now);
    } catch (error) {
      console.warn(
        'Live economic calendar unavailable.',
        error instanceof Error ? error.message : error
      );
    }
  }
  // The H1 checkpoint and the M15 tracker run on candle closes from the
  // per-minute loop (onCandleClose), not here.
  await evaluateExpiredPredictions(now);
  // Intraday signals only make sense while the market is tradeable.
  if (isForexOpen(now)) {
    await getOrCreatePredictions(now, options);
  }
  // The weekend outlook is maintained at all times so it is ready before the close.
  try {
    await getOrCreateWeeklyOutlook(now, options);
  } catch (error) {
    console.warn(
      'Weekly outlook maintenance failed.',
      error instanceof Error ? error.message : error
    );
  }
  // Housekeeping: drop notifications older than the retention window so the
  // bell never grows without bound (users can also delete manually).
  try {
    const cutoff = new Date(now.getTime() - 30 * 86_400_000);
    await prisma.notification.deleteMany({
      where: { createdAt: { lt: cutoff } },
    });
  } catch (error) {
    console.warn(
      'Notification prune failed.',
      error instanceof Error ? error.message : error
    );
  }
  await pruneSpreadSamples(now).catch(() => undefined);
  // Weekly carry bias: recorded Monday, settled the next Monday (carry.ts).
  await maintainCarry(now).catch((error) =>
    console.warn(
      'Carry tracker failed.',
      error instanceof Error ? error.message : error
    )
  );
  // Nigerian Exchange data (no-op unless NGN_MARKET_API_KEY is set): end-of-day
  // prices after the Lagos close, new company filings every 6 hours.
  await maintainNgx(now).catch((error) =>
    console.warn(
      'NGX collector failed.',
      error instanceof Error ? error.message : error
    )
  );
  // Research milestones that are due: remind the admins (monthly until reviewed).
  await remindResearchReviews(now).catch((error) =>
    console.warn(
      'Research review reminder failed.',
      error instanceof Error ? error.message : error
    )
  );
  await settlePaperSignals(now).catch((error) =>
    console.warn(
      'Paper settlement failed.',
      error instanceof Error ? error.message : error
    )
  );
}

/**
 * Last known prices, read-only from the candle cache the engine already keeps
 * (never triggers provider calls). The newest M15 close is the price; the
 * change is measured against the previous daily close. Stale entries are still
 * shown — with their own timestamp — because the last real price is more
 * useful than a blank, especially over the weekend.
 */
async function peekPrices(): Promise<TickerPrice[]> {
  const out: TickerPrice[] = [];
  for (const pair of pairs) {
    const [m15, h1, daily] = await Promise.all([
      peekStale<Candle[]>(`twelvedata:tf:${pair}:M15`).catch(() => null),
      peekStale<Candle[]>(`twelvedata:tf:${pair}:H1`).catch(() => null),
      peekStale<Candle[]>(`twelvedata:tf:${pair}:DAILY`).catch(() => null),
    ]);
    // Series come back newest-first from the provider.
    const latest = [m15?.[0], h1?.[0]]
      .filter((candle): candle is Candle => Boolean(candle))
      .sort((a, b) => candleTime(b) - candleTime(a))[0];
    if (!latest) {
      out.push({
        pairCode: pair,
        price: null,
        changePercent: null,
        asOf: null,
      });
      continue;
    }
    const latestDay = latest.datetime.slice(0, 10);
    const previousClose = daily?.find(
      (candle) => candle.datetime < latestDay
    )?.close;
    out.push({
      pairCode: pair,
      price: latest.close,
      changePercent: previousClose
        ? Number(
            (((latest.close - previousClose) / previousClose) * 100).toFixed(3)
          )
        : null,
      asOf: new Date(candleTime(latest)).toISOString(),
    });
  }
  return out;
}

/** News this close to now (before or after) still matters for a signal. */
const NEWS_LOOKBACK_MS = 30 * 60_000;

/**
 * High-impact releases for the pair's two currencies from 30 minutes ago to
 * the end of the signal's window (at least the next 4 hours for a trade that
 * is already running past its window).
 */
export function newsForSignal(
  p: Prediction,
  events: {
    title: string;
    currency: string;
    eventDate: Date;
    impact: string;
  }[],
  now: Date
): NewsRisk[] {
  if (p.direction === 'NEUTRAL') return [];
  const [base, quote] = p.pairCode.split('/');
  const from = now.getTime() - NEWS_LOOKBACK_MS;
  const until = Math.max(
    new Date(p.expiresAt).getTime(),
    now.getTime() + 4 * 3_600_000
  );
  return events
    .filter(
      (e) =>
        e.impact === 'HIGH' &&
        (e.currency === base || e.currency === quote) &&
        e.eventDate.getTime() >= from &&
        e.eventDate.getTime() <= until
    )
    .sort((a, b) => a.eventDate.getTime() - b.eventDate.getTime())
    .slice(0, 3)
    .map((e) => ({
      title: e.title,
      currency: e.currency,
      at: e.eventDate.toISOString(),
      impact: e.impact as NewsRisk['impact'],
    }));
}

// ---- Dashboard read cache ------------------------------------------------------
//
// The dashboard is the same for every user, and every open tab refetches it
// when the server broadcasts 'dashboard:changed'. Without a cache each of those
// refetches re-ran ~15 queries (including full-table counts), so N open tabs
// meant N identical passes. One shared, short-lived result (single-flight while
// it builds) turns that into one pass; it is dropped whenever signals change.
const DASHBOARD_TTL_MS = 15_000;
let dashboardCache: { at: number; data: DashboardData } | null = null;
let dashboardBuild: Promise<DashboardData> | null = null;
let dashboardGeneration = 0;

/** Drops the cached dashboard, so the next read sees what just changed. */
export function invalidateDashboard() {
  dashboardCache = null;
  // Readers arriving from now on start a fresh build instead of joining one
  // that began before the change.
  dashboardBuild = null;
  dashboardGeneration += 1;
}

/** Announces changed signals: drop the cache first, then tell the tabs. */
function broadcastDashboardChanged() {
  invalidateDashboard();
  emitToAll('dashboard:changed');
}

export async function getDashboardFromDatabase(
  now?: Date
): Promise<DashboardData> {
  // An explicit time (tests, replays) always reads fresh.
  if (now) return buildDashboard(now);
  if (dashboardCache && Date.now() - dashboardCache.at < DASHBOARD_TTL_MS)
    return dashboardCache.data;
  if (!dashboardBuild) {
    const generation = dashboardGeneration;
    dashboardBuild = buildDashboard(new Date())
      .then((data) => {
        // A change landed while this was building: don't cache the stale copy.
        if (generation === dashboardGeneration)
          dashboardCache = { at: Date.now(), data };
        return data;
      })
      .finally(() => {
        dashboardBuild = null;
      });
  }
  return dashboardBuild;
}

async function buildDashboard(now: Date): Promise<DashboardData> {
  const liveEnabled = liveDataEnabled();
  const open = isForexOpen(now);
  const info = sessionInfo(now);
  const { weekKey } = targetWeek(now);

  // Read-only dashboard: no provider calls happen on web refreshes.
  const [predictions, eventRows, history, outlookRows, prices] =
    await Promise.all([
      open ? getCurrentPredictions(now) : Promise.resolve([]),
      prisma.marketEvent.findMany({
        where: { eventDate: { gte: now } },
        orderBy: { eventDate: 'asc' },
        take: 6,
      }),
      getHistory(20, now),
      prisma.weeklyOutlook.findMany({
        where: { weekKey },
        orderBy: { pairCode: 'asc' },
      }),
      peekPrices(),
    ]);

  const [totalSignals, average, hits, misses] = await Promise.all([
    prisma.prediction.count({ where: { continuesId: null } }),
    prisma.prediction.aggregate({
      where: { continuesId: null },
      _avg: { confidence: true },
    }),
    prisma.predictionOutcome.count({ where: { status: 'HIT' } }),
    prisma.predictionOutcome.count({ where: { status: 'MISSED' } }),
  ]);

  const resolved = hits + misses;
  const empty = createEmptyDashboard(now);
  const weeklyOutlook = outlookRows.map(outlookFromRow);
  const dataAvailable =
    predictions.length > 0 ||
    history.length > 0 ||
    eventRows.length > 0 ||
    weeklyOutlook.length > 0;

  let openTrades = await getOpenTrades(now).catch(() => [] as Prediction[]);
  // A pair with no new signal but a trade carried by the latest analysis
  // shows that trade as its current signal (one trade, one card).
  const carried: Prediction[] = [];
  if (open) {
    for (const pair of pairs) {
      if (predictions.some((p) => p.pairCode === pair)) continue;
      const trade = openTrades.find((t) => t.pairCode === pair);
      if (!trade) continue;
      const event = await prisma.signalEvent.findFirst({
        where: {
          predictionId: Number(trade.id),
          kind: { startsWith: 'CARRY:' },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (!event) continue;
      const [, key, verdict] = event.kind.split(':');
      const windowLabel = key?.endsWith('LONDON')
        ? 'London'
        : key?.endsWith('NEW_YORK')
          ? 'New York'
          : 'Asia';
      carried.push({
        ...trade,
        carried: {
          reconfirmed: verdict === 'SAME',
          window: windowLabel,
          at: event.createdAt.toISOString(),
        },
      });
    }
    openTrades = openTrades.filter((t) => !carried.some((c) => c.id === t.id));
  }
  const withLive = await Promise.all(
    predictions.map(async (p) => {
      // A hold shows the progress of the trade it is managing.
      if (p.continuesId) {
        const managed = openTrades.find((t) => t.id === p.continuesId);
        return { ...p, live: managed?.live ?? null };
      }
      if (
        p.outcome?.status === 'CANCELLED' ||
        p.outcome?.status === 'CLOSED_EARLY'
      )
        return { ...p, live: null };
      return { ...p, live: await liveProgress(p) };
    })
  );

  // News risk for every signal still in play (cheap: one indexed query).
  const newsRows = await prisma.marketEvent.findMany({
    where: {
      impact: 'HIGH',
      eventDate: {
        gte: new Date(now.getTime() - NEWS_LOOKBACK_MS),
        lte: new Date(now.getTime() + 24 * 3_600_000),
      },
    },
    orderBy: { eventDate: 'asc' },
  });
  const decided = (p: Prediction) =>
    ['target', 'stopped'].includes(p.live?.state ?? '') ||
    (p.outcome?.status !== undefined && p.outcome.status !== 'PENDING');
  const withNews = (p: Prediction): Prediction => ({
    ...p,
    news: decided(p) ? [] : newsForSignal(p, newsRows, now),
  });

  return {
    ...empty,
    marketStatus: open ? 'OPEN' : 'CLOSED',
    predictions: [...withLive, ...carried]
      .map(withNews)
      .sort((a, b) => a.pairCode.localeCompare(b.pairCode)),
    openTrades: openTrades.map(withNews),
    // Settled trades only: a trade still running past its window is shown as
    // the pair's current signal ("Still valid"), not listed again here.
    history: history.filter((p) => p.outcome?.status !== 'PENDING'),
    events: eventRows.map(eventFromRow),
    prices,
    weeklyOutlook,
    currentSession: open ? info.session : 'Market closed',
    killzoneLabel: open ? info.killzoneLabel : null,
    playbookHint: open ? info.playbookHint : null,
    stats: {
      totalSignals,
      avgConfidence:
        average._avg.confidence === null
          ? 0
          : Math.round(average._avg.confidence),
      hitRate: resolved > 0 ? Number(((hits / resolved) * 100).toFixed(1)) : 0,
      nextRefresh: open
        ? nextWindowStart(now).toISOString()
        : nextMarketOpen(now).toISOString(),
    },
    liveDataEnabled: liveEnabled,
    dataAvailable,
  };
}
