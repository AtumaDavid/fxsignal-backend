/**
 * Imports daily price history for every stored NGX company, and the ASI/NGX30
 * indices, from the chart endpoints. Needs the Hobby plan (2 years) or higher;
 * on the free plan it stops at the first PLAN_REQUIRED.
 *
 *   npm run ngx:backfill              # all companies, the plan's full depth
 *   npm run ngx:backfill -- DANGCEM MTNN
 *
 * One call per company (~155) plus one per index. Run `npm run ngx:check` or
 * let the collector capture a day first so the company list exists.
 */
import 'dotenv/config';
import { prisma } from '../src/lib/prisma.js';
import { companyChart, indexChart, NgnMarketError, ngnUsage, type NgnBar } from '../src/lib/ngx/ngnMarket.js';

const INDICES = ['ASI', 'NGX30'];

/** Upserts in batches of 200 per transaction (thousands of bars per stock). */
async function saveStock(symbol: string, bars: NgnBar[]) {
  const ops = bars.map((b, i) => {
    const prev = bars[i - 1];
    const data = {
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      prevClose: prev?.close ?? null,
      volume: b.volume,
      valueTraded: b.valueTraded,
      changePercent: prev?.close ? ((b.close - prev.close) / prev.close) * 100 : null,
      source: 'chart',
    };
    return prisma.ngxDailyPrice.upsert({
      where: { symbol_date: { symbol, date: b.date } },
      create: { symbol, date: b.date, ...data },
      update: data,
    });
  });
  for (let i = 0; i < ops.length; i += 200) {
    await prisma.$transaction(ops.slice(i, i + 200));
  }
}

async function main() {
  const args = process.argv.slice(2).map((s) => s.toUpperCase());
  const symbols = args.length
    ? args
    : (await prisma.ngxCompany.findMany({ select: { symbol: true }, orderBy: { symbol: 'asc' } })).map((c) => c.symbol);
  if (!symbols.length) {
    console.error('No companies stored yet. Run the collector (POST /api/ngx/collect) first, or pass symbols.');
    process.exit(1);
  }

  let done = 0;
  for (const symbol of symbols) {
    try {
      const bars = await companyChart(symbol, { period: 'all' });
      await saveStock(symbol, bars);
      done += 1;
      console.log(`${symbol}: ${bars.length} bars (${bars[0]?.date ?? '—'} → ${bars.at(-1)?.date ?? '—'})`);
    } catch (error) {
      if (error instanceof NgnMarketError && (error.planRequired || error.status === 429)) {
        console.error(`Stopped: ${error.message}`);
        break;
      }
      console.warn(`${symbol}: ${error instanceof Error ? error.message : error}`);
    }
  }

  for (const symbol of INDICES) {
    try {
      const bars = await indexChart(symbol, { period: 'all' });
      const ops = bars.map((b) =>
        prisma.ngxIndexDay.upsert({
          where: { symbol_date: { symbol, date: b.date } },
          create: { symbol, date: b.date, value: b.close },
          update: { value: b.close },
        })
      );
      for (let i = 0; i < ops.length; i += 200) {
        await prisma.$transaction(ops.slice(i, i + 200));
      }
      console.log(`${symbol}: ${bars.length} index days`);
    } catch (error) {
      console.warn(`${symbol}: ${error instanceof Error ? error.message : error}`);
    }
  }
  const u = ngnUsage();
  console.log(`\n${done}/${symbols.length} companies imported. Calls remaining this month: ${u?.calls_remaining ?? '?'}.`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
