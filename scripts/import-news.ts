/**
 * Builds the backtest's news history (.cache/news/history.json) from free
 * official sources. See src/lib/newsHistory.ts.
 *
 *   npm run news:import
 *
 * FOMC always; NFP / CPI / GDP / retail sales when FRED_API_KEY is set (free:
 * https://fred.stlouisfed.org/docs/api/api_key.html). Each run also archives
 * this week's ForexFactory calendar, so running it weekly grows a full,
 * all-currency history from now on.
 */
import 'dotenv/config';
import {
  archiveForexFactoryWeek,
  fetchFomcDecisions,
  fetchFredReleases,
  saveNewsHistory,
} from '../src/lib/newsHistory.js';
import type { LiveMarketEvent } from '../src/lib/liveData.js';

const from = new Date(process.env.NEWS_FROM ?? '2024-01-01');
const to = new Date();

async function main() {
  const all: LiveMarketEvent[] = [];

  const fomc = (await fetchFomcDecisions(from.getUTCFullYear())).filter((e) => e.eventDate >= from && e.eventDate <= to);
  console.log(`FOMC decisions (Federal Reserve): ${fomc.length}`);
  all.push(...fomc);

  const fredKey = process.env.FRED_API_KEY;
  if (fredKey) {
    const { events, names } = await fetchFredReleases(from, to, fredKey);
    console.log(`US releases (FRED): ${events.length}`);
    for (const [id, name] of Object.entries(names)) console.log(`  release ${id}: ${name}`);
    all.push(...events);
  } else {
    console.log('US releases (FRED): skipped. Set FRED_API_KEY (free) to add NFP, CPI, GDP and retail sales.');
  }

  try {
    const ff = await archiveForexFactoryWeek();
    const high = ff.filter((e) => e.impact === 'HIGH');
    console.log(`ForexFactory archive: ${ff.length} events (${high.length} high impact), from ${ff[0]?.eventDate.toISOString().slice(0, 10) ?? '—'}`);
    all.push(...high);
  } catch (error) {
    console.warn('ForexFactory feed unavailable:', error instanceof Error ? error.message : error);
  }

  await saveNewsHistory(all);
  const kept = all.length;
  console.log(`\nSaved .cache/news/history.json (${kept} high-impact events before de-duplication).`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
