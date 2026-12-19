import 'dotenv/config';
import { prisma } from './prisma.js';

const pairs = [
  {
    code: 'EUR/USD',
    displayName: 'Euro / US Dollar',
    baseCurrency: 'EUR',
    quoteCurrency: 'USD',
    pipSize: 0.0001,
  },
  {
    code: 'USD/JPY',
    displayName: 'US Dollar / Japanese Yen',
    baseCurrency: 'USD',
    quoteCurrency: 'JPY',
    pipSize: 0.01,
  },
] as const;

export async function bootstrapDatabase() {
  await prisma.$connect();

  // Additive, idempotent column migrations, so a deploy that runs before
  // `prisma db push` cannot take the API down with "column does not exist".
  // Each statement is independent and tolerant: on a brand-new database the
  // tables do not exist yet (db:init creates them), which is fine.
  for (const sql of [
    'ALTER TABLE "Prediction" ADD COLUMN IF NOT EXISTS "continuesId" INTEGER',
    `ALTER TYPE "OutcomeStatus" ADD VALUE IF NOT EXISTS 'CANCELLED'`,
    `ALTER TYPE "OutcomeStatus" ADD VALUE IF NOT EXISTS 'CLOSED_EARLY'`,
    // TP1 / TP2 + breakeven management.
    `ALTER TYPE "OutcomeStatus" ADD VALUE IF NOT EXISTS 'BREAKEVEN'`,
    'ALTER TABLE "Prediction" ADD COLUMN IF NOT EXISTS "target2Price" DECIMAL(16,6)',
    // Alerts + automatic journal exits. Same DDL `prisma db push` generates.
    'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "alertPrefs" JSONB',
    // Risk guardrails (off by default).
    'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "riskPrefs" JSONB',
    'ALTER TABLE "UserTrade" ADD COLUMN IF NOT EXISTS "stopPrice" DECIMAL(16,6)',
    'ALTER TABLE "UserTrade" ADD COLUMN IF NOT EXISTS "targetPrice" DECIMAL(16,6)',
    'ALTER TABLE "UserTrade" ADD COLUMN IF NOT EXISTS "exitedAt" TIMESTAMP(3)',
    'ALTER TABLE "UserTrade" ADD COLUMN IF NOT EXISTS "exitReason" TEXT',
    `CREATE TABLE IF NOT EXISTS "Notification" (
      "id" SERIAL NOT NULL,
      "userId" INTEGER NOT NULL,
      "kind" TEXT NOT NULL,
      "title" TEXT NOT NULL,
      "body" TEXT NOT NULL,
      "predictionId" INTEGER,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "readAt" TIMESTAMP(3),
      CONSTRAINT "Notification_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "Notification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
    )`,
    'CREATE INDEX IF NOT EXISTS "Notification_userId_createdAt_idx" ON "Notification"("userId", "createdAt")',
    `CREATE TABLE IF NOT EXISTS "PushSubscription" (
      "id" SERIAL NOT NULL,
      "userId" INTEGER NOT NULL,
      "endpoint" TEXT NOT NULL,
      "p256dh" TEXT NOT NULL,
      "auth" TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "PushSubscription_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "PushSubscription_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
    )`,
    'CREATE UNIQUE INDEX IF NOT EXISTS "PushSubscription_endpoint_key" ON "PushSubscription"("endpoint")',
    'CREATE INDEX IF NOT EXISTS "PushSubscription_userId_idx" ON "PushSubscription"("userId")',
    `CREATE TABLE IF NOT EXISTS "SignalEvent" (
      "id" SERIAL NOT NULL,
      "predictionId" INTEGER NOT NULL,
      "kind" TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "SignalEvent_pkey" PRIMARY KEY ("id")
    )`,
    'CREATE UNIQUE INDEX IF NOT EXISTS "SignalEvent_predictionId_kind_key" ON "SignalEvent"("predictionId", "kind")',
    // Admin page: failed alert deliveries and last activity per user.
    // Carry tracker (carry.ts). Same DDL as `prisma db push`, so either works.
    `CREATE TABLE IF NOT EXISTS "CarryBias" (
      "id" SERIAL NOT NULL,
      "weekKey" TEXT NOT NULL,
      "weekStart" TIMESTAMP(3) NOT NULL,
      "pairCode" TEXT NOT NULL,
      "direction" "Direction" NOT NULL,
      "foreignRate" DOUBLE PRECISION,
      "usdRate" DOUBLE PRECISION,
      "entryPrice" DOUBLE PRECISION,
      "unitPips" DOUBLE PRECISION,
      "costPips" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "exitPrice" DOUBLE PRECISION,
      "pricePips" DOUBLE PRECISION,
      "swapPips" DOUBLE PRECISION,
      "resultUnits" DOUBLE PRECISION,
      "closedAt" TIMESTAMP(3),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "CarryBias_pkey" PRIMARY KEY ("id")
    )`,
    'CREATE UNIQUE INDEX IF NOT EXISTS "CarryBias_weekKey_pairCode_key" ON "CarryBias"("weekKey", "pairCode")',
    'CREATE INDEX IF NOT EXISTS "CarryBias_weekStart_idx" ON "CarryBias"("weekStart")',
    // Nigerian Exchange research data (src/lib/ngx). Same DDL as `prisma db push`.
    `CREATE TABLE IF NOT EXISTS "NgxCompany" (
      "symbol" TEXT NOT NULL,
      "name" TEXT NOT NULL,
      "sector" TEXT,
      "subSector" TEXT,
      "classification" TEXT,
      "sharesOutstanding" DOUBLE PRECISION,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "NgxCompany_pkey" PRIMARY KEY ("symbol")
    )`,
    `CREATE TABLE IF NOT EXISTS "NgxDailyPrice" (
      "id" SERIAL NOT NULL,
      "symbol" TEXT NOT NULL,
      "date" TEXT NOT NULL,
      "open" DOUBLE PRECISION,
      "high" DOUBLE PRECISION,
      "low" DOUBLE PRECISION,
      "close" DOUBLE PRECISION NOT NULL,
      "prevClose" DOUBLE PRECISION,
      "volume" DOUBLE PRECISION,
      "valueTraded" DOUBLE PRECISION,
      "marketCap" DOUBLE PRECISION,
      "changePercent" DOUBLE PRECISION,
      "source" TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "NgxDailyPrice_pkey" PRIMARY KEY ("id")
    )`,
    'CREATE INDEX IF NOT EXISTS "NgxDailyPrice_date_idx" ON "NgxDailyPrice"("date")',
    'CREATE UNIQUE INDEX IF NOT EXISTS "NgxDailyPrice_symbol_date_key" ON "NgxDailyPrice"("symbol", "date")',
    `CREATE TABLE IF NOT EXISTS "NgxMarketDay" (
      "date" TEXT NOT NULL,
      "asi" DOUBLE PRECISION NOT NULL,
      "asiChange" DOUBLE PRECISION,
      "asiChangePercent" DOUBLE PRECISION,
      "deals" INTEGER,
      "volume" DOUBLE PRECISION,
      "valueTraded" DOUBLE PRECISION,
      "marketCapEquity" DOUBLE PRECISION,
      "advancers" INTEGER,
      "decliners" INTEGER,
      "unchanged" INTEGER,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "NgxMarketDay_pkey" PRIMARY KEY ("date")
    )`,
    `CREATE TABLE IF NOT EXISTS "NgxIndexDay" (
      "id" SERIAL NOT NULL,
      "symbol" TEXT NOT NULL,
      "date" TEXT NOT NULL,
      "name" TEXT,
      "value" DOUBLE PRECISION NOT NULL,
      "changePercent" DOUBLE PRECISION,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "NgxIndexDay_pkey" PRIMARY KEY ("id")
    )`,
    'CREATE UNIQUE INDEX IF NOT EXISTS "NgxIndexDay_symbol_date_key" ON "NgxIndexDay"("symbol", "date")',
    `CREATE TABLE IF NOT EXISTS "NgxDisclosure" (
      "id" SERIAL NOT NULL,
      "documentUrl" TEXT NOT NULL,
      "symbol" TEXT,
      "companyName" TEXT NOT NULL,
      "title" TEXT NOT NULL,
      "category" TEXT,
      "submissionType" TEXT,
      "disclosedAt" TIMESTAMP(3) NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "NgxDisclosure_pkey" PRIMARY KEY ("id")
    )`,
    'CREATE UNIQUE INDEX IF NOT EXISTS "NgxDisclosure_documentUrl_key" ON "NgxDisclosure"("documentUrl")',
    'CREATE INDEX IF NOT EXISTS "NgxDisclosure_symbol_disclosedAt_idx" ON "NgxDisclosure"("symbol", "disclosedAt")',
    'CREATE INDEX IF NOT EXISTS "NgxDisclosure_disclosedAt_idx" ON "NgxDisclosure"("disclosedAt")',
    // Rolling figures captured from the free company list (picks use them).
    'ALTER TABLE "NgxDailyPrice" ADD COLUMN IF NOT EXISTS "change7dPercent" DOUBLE PRECISION',
    'ALTER TABLE "NgxDailyPrice" ADD COLUMN IF NOT EXISTS "change52wPercent" DOUBLE PRECISION',
    'ALTER TABLE "NgxDailyPrice" ADD COLUMN IF NOT EXISTS "high52w" DOUBLE PRECISION',
    'ALTER TABLE "NgxDailyPrice" ADD COLUMN IF NOT EXISTS "low52w" DOUBLE PRECISION',
    // NGX news and AI picks (src/lib/ngx/news.ts, picks.ts).
    `CREATE TABLE IF NOT EXISTS "NgxNews" (
      "id" SERIAL NOT NULL,
      "link" TEXT NOT NULL,
      "source" TEXT NOT NULL,
      "title" TEXT NOT NULL,
      "summary" TEXT,
      "symbols" TEXT NOT NULL DEFAULT '',
      "publishedAt" TIMESTAMP(3) NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "NgxNews_pkey" PRIMARY KEY ("id")
    )`,
    'CREATE UNIQUE INDEX IF NOT EXISTS "NgxNews_link_key" ON "NgxNews"("link")',
    'CREATE INDEX IF NOT EXISTS "NgxNews_publishedAt_idx" ON "NgxNews"("publishedAt")',
    `CREATE TABLE IF NOT EXISTS "NgxPickRun" (
      "id" SERIAL NOT NULL,
      "horizon" TEXT NOT NULL,
      "period" TEXT NOT NULL,
      "status" TEXT NOT NULL,
      "priceDate" TEXT,
      "asiAtRun" DOUBLE PRECISION,
      "marketView" TEXT,
      "model" TEXT,
      "error" TEXT,
      "newsCount" INTEGER NOT NULL DEFAULT 0,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "finishedAt" TIMESTAMP(3),
      CONSTRAINT "NgxPickRun_pkey" PRIMARY KEY ("id")
    )`,
    'CREATE INDEX IF NOT EXISTS "NgxPickRun_horizon_createdAt_idx" ON "NgxPickRun"("horizon", "createdAt")',
    `CREATE TABLE IF NOT EXISTS "NgxPick" (
      "id" SERIAL NOT NULL,
      "runId" INTEGER NOT NULL,
      "symbol" TEXT NOT NULL,
      "action" TEXT NOT NULL,
      "conviction" INTEGER NOT NULL,
      "entryPrice" DOUBLE PRECISION NOT NULL,
      "target" DOUBLE PRECISION,
      "stop" DOUBLE PRECISION,
      "rationale" TEXT NOT NULL,
      "catalysts" JSONB NOT NULL,
      "risks" JSONB NOT NULL,
      "indicators" JSONB,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "NgxPick_pkey" PRIMARY KEY ("id")
    )`,
    'CREATE INDEX IF NOT EXISTS "NgxPick_runId_idx" ON "NgxPick"("runId")',
    'CREATE INDEX IF NOT EXISTS "NgxPick_symbol_idx" ON "NgxPick"("symbol")',
    `DO $$ BEGIN
      ALTER TABLE "NgxPick" ADD CONSTRAINT "NgxPick_runId_fkey" FOREIGN KEY ("runId")
        REFERENCES "NgxPickRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
    // Research review reminders (researchReview.ts).
    `CREATE TABLE IF NOT EXISTS "ResearchReview" (
      "key" TEXT NOT NULL,
      "notifiedAt" TIMESTAMP(3),
      "reviewedAt" TIMESTAMP(3),
      "note" TEXT,
      CONSTRAINT "ResearchReview_pkey" PRIMARY KEY ("key")
    )`,
    `CREATE TABLE IF NOT EXISTS "AlertFailure" (
      "id" SERIAL NOT NULL,
      "userId" INTEGER,
      "channel" TEXT NOT NULL,
      "kind" TEXT NOT NULL,
      "error" TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "AlertFailure_pkey" PRIMARY KEY ("id")
    )`,
    'CREATE INDEX IF NOT EXISTS "AlertFailure_createdAt_idx" ON "AlertFailure"("createdAt")',
    'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "lastSeenAt" TIMESTAMP(3)',
    `CREATE TABLE IF NOT EXISTS "BacktestRun" (
      "id" SERIAL NOT NULL,
      "status" TEXT NOT NULL,
      "months" INTEGER NOT NULL,
      "from" TIMESTAMP(3) NOT NULL,
      "to" TIMESTAMP(3) NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "finishedAt" TIMESTAMP(3),
      "summary" JSONB,
      "trades" JSONB,
      "error" TEXT,
      CONSTRAINT "BacktestRun_pkey" PRIMARY KEY ("id")
    )`,
    'CREATE INDEX IF NOT EXISTS "BacktestRun_createdAt_idx" ON "BacktestRun"("createdAt")',
    // MT5 read-only sync.
    'ALTER TABLE "UserTrade" ADD COLUMN IF NOT EXISTS "source" TEXT',
    'ALTER TABLE "UserTrade" ADD COLUMN IF NOT EXISTS "externalRef" TEXT',
    `CREATE TABLE IF NOT EXISTS "Mt5Link" (
      "id" SERIAL NOT NULL,
      "userId" INTEGER NOT NULL,
      "tokenHash" TEXT NOT NULL,
      "tokenHint" TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "lastSyncAt" TIMESTAMP(3),
      "lastAccount" TEXT,
      "lastBroker" TEXT,
      "lastPositions" INTEGER,
      "lastMatched" INTEGER,
      CONSTRAINT "Mt5Link_pkey" PRIMARY KEY ("id")
    )`,
    'CREATE UNIQUE INDEX IF NOT EXISTS "Mt5Link_userId_key" ON "Mt5Link"("userId")',
    'CREATE UNIQUE INDEX IF NOT EXISTS "Mt5Link_tokenHash_key" ON "Mt5Link"("tokenHash")',
    // "Clear journal": MT5 sync skips positions opened before this.
    'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "journalResetAt" TIMESTAMP(3)',
    // Read-path indexes: win/loss counts and open-trade lookups filter on
    // outcome status; history filters on expiry.
    'CREATE INDEX IF NOT EXISTS "PredictionOutcome_status_idx" ON "PredictionOutcome"("status")',
    'CREATE INDEX IF NOT EXISTS "Prediction_expiresAt_idx" ON "Prediction"("expiresAt")',
  ]) {
    await prisma
      .$executeRawUnsafe(sql)
      .catch((error: unknown) =>
        console.warn(
          `Schema patch skipped (${sql.split(' ').slice(0, 3).join(' ')}…):`,
          error instanceof Error ? error.message.split('\n')[0] : error
        )
      );
  }

  // Static reference data only — no market content is seeded. Predictions,
  // outcomes and calendar events are produced exclusively by the live
  // providers (Twelve Data, Trading Economics, DeepSeek) when configured.
  for (const pair of pairs) {
    await prisma.currencyPair.upsert({
      where: { code: pair.code },
      update: { displayName: pair.displayName, isActive: true },
      create: pair,
    });
  }
}

if (process.argv[1]?.endsWith('/bootstrap.ts')) {
  bootstrapDatabase()
    .then(async () => {
      console.log('FXSignal database is ready.');
      await prisma.$disconnect();
    })
    .catch(async (error) => {
      console.error('Database initialization failed:', error);
      await prisma.$disconnect();
      process.exitCode = 1;
    });
}
