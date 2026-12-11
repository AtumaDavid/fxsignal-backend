/**
 * Checks the NGN Market key and what this plan can reach. Spends ~8 calls.
 *
 *   npm run ngx:check
 *
 * Prints counts and samples only (never the key).
 */
import 'dotenv/config';
import {
  allCompanies,
  companyChart,
  companyNews,
  disclosures,
  indices,
  marketSnapshot,
  marketStatus,
  NgnMarketError,
  ngnMarketEnabled,
  ngnUsage,
} from '../src/lib/ngx/ngnMarket.js';

async function step<T>(label: string, run: () => Promise<T>, show: (v: T) => string) {
  try {
    const v = await run();
    console.log(`✔ ${label}: ${show(v)}`);
    return v;
  } catch (error) {
    if (error instanceof NgnMarketError && error.planRequired) {
      console.log(`– ${label}: needs the ${error.requiredPlan ?? 'a higher'} plan (${error.code})`);
    } else {
      console.log(`✘ ${label}: ${error instanceof Error ? error.message : error}`);
    }
    return null;
  }
}

async function main() {
  if (!ngnMarketEnabled()) {
    console.error('NGN_MARKET_API_KEY is not set in backend/.env.');
    process.exit(1);
  }
  await step('market status', marketStatus, (s) =>
    `${s.status} (${s.reason})${s.next_open ? `, next open ${s.next_open.label}` : ''}`
  );
  await step('market snapshot', () => marketSnapshot(), (s) =>
    `${s.date} ASI ${s.asi} (${s.asi_change_percent}%), ${s.deals} deals, ${s.breadth?.advancers ?? '?'} up / ${s.breadth?.decliners ?? '?'} down`
  );
  const companies = await step('companies', () => allCompanies(), (list) => {
    const top = [...list]
      .sort((a, b) => (b.market_cap ?? 0) - (a.market_cap ?? 0))
      .slice(0, 5)
      .map((c) => `${c.symbol} ₦${c.price}`)
      .join(', ');
    const stale = list.filter((c) => !c.last_updated).length;
    return `${list.length} listed; largest: ${top}${stale ? `; ${stale} without last_updated` : ''}`;
  });
  await step('indices', indices, (list) =>
    list.slice(0, 6).map((i) => `${i.symbol} ${i.value}`).join(', ')
  );
  await step('disclosures (last 7 days)', () =>
    disclosures({ from: new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10), limit: 5 }),
    (r) => `${r.pagination?.total ?? r.data.length} filings; latest: ${r.data[0] ? `${r.data[0].company_symbol} — ${r.data[0].title}` : 'none'}`
  );
  const sample = companies?.find((c) => c.symbol === 'DANGCEM')?.symbol ?? companies?.[0]?.symbol ?? 'DANGCEM';
  await step(`price history (${sample}, 30d)`, () => companyChart(sample, { period: '30d' }), (bars) =>
    `${bars.length} daily bars, ${bars[0]?.date ?? '—'} → ${bars.at(-1)?.date ?? '—'}`
  );
  await step(`company news (${sample})`, () => companyNews(sample, 3), (items) =>
    `${items.length} articles${items[0] ? `; latest: ${items[0].title}` : ''}`
  );
  const u = ngnUsage();
  console.log(
    `\nPlan: ${u?.plan ?? '?'} · used ${u?.calls_used ?? '?'} · remaining ${u?.calls_remaining ?? '?'} · resets ${u?.reset_at ?? '?'}`
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
