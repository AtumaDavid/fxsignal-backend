import { Router } from 'express';
import { captureEndOfDay, syncDisclosures } from '../lib/ngx/collect.js';
import { NgnMarketError, ngnMarketEnabled } from '../lib/ngx/ngnMarket.js';
import { syncNews } from '../lib/ngx/news.js';
import { HORIZONS, isRunning, picksOverview, runPicks, runWithResults, type Horizon } from '../lib/ngx/picks.js';
import { deepSeekEnabled } from '../lib/ai.js';
import { prisma } from '../lib/prisma.js';
import {
  ngxDisclosures,
  ngxMarket,
  ngxStatus,
  ngxStock,
  ngxStocks,
  type NgxSort,
} from '../lib/ngx/query.js';

// Nigerian Exchange research data. Mounted admin-only in index.ts until the
// product (and its regulatory position) is ready for users. Reads come from
// our own tables; only POST /collect calls the provider.

const router = Router();

const int = (v: unknown, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

function fail(res: import('express').Response, label: string, error: unknown) {
  console.warn(`NGX ${label} failed:`, error instanceof Error ? error.message : error);
  if (error instanceof NgnMarketError) {
    const status = error.status === 403 || error.status === 429 ? error.status : 502;
    return res.status(status).json({ error: error.message, code: error.code });
  }
  return res.status(503).json({ error: 'NGX data is unavailable right now.' });
}

router.get('/status', async (_req, res) => {
  try {
    res.json(await ngxStatus());
  } catch (error) {
    fail(res, 'status', error);
  }
});

router.get('/market', async (req, res) => {
  try {
    res.json(await ngxMarket(int(req.query.days, 120)));
  } catch (error) {
    fail(res, 'market', error);
  }
});

router.get('/stocks', async (req, res) => {
  try {
    const sort = String(req.query.sort ?? 'marketCap') as NgxSort;
    const sector = typeof req.query.sector === 'string' ? req.query.sector : undefined;
    res.json(await ngxStocks(sort, sector));
  } catch (error) {
    fail(res, 'stocks', error);
  }
});

router.get('/stocks/:symbol', async (req, res) => {
  if (!/^[A-Za-z0-9.]{1,20}$/.test(req.params.symbol)) {
    return res.status(400).json({ error: 'Invalid symbol.' });
  }
  try {
    const stock = await ngxStock(req.params.symbol, int(req.query.days, 365));
    if (!stock) return res.status(404).json({ error: 'No data for this symbol yet.' });
    res.json(stock);
  } catch (error) {
    fail(res, 'stock', error);
  }
});

router.get('/disclosures', async (req, res) => {
  try {
    res.json(
      await ngxDisclosures({
        symbol: typeof req.query.symbol === 'string' ? req.query.symbol : undefined,
        page: int(req.query.page, 1),
        limit: int(req.query.limit, 25),
      })
    );
  } catch (error) {
    fail(res, 'disclosures', error);
  }
});

/** Runs the collector now (end of day + disclosures), ignoring its schedule. */
router.post('/collect', async (_req, res) => {
  if (!ngnMarketEnabled()) {
    return res.status(503).json({ error: 'NGN_MARKET_API_KEY is not configured.' });
  }
  try {
    const date = await captureEndOfDay(new Date(), true);
    const added = await syncDisclosures(true);
    res.json({ captured: date, disclosuresAdded: added, status: await ngxStatus() });
  } catch (error) {
    fail(res, 'collect', error);
  }
});

// ---- AI picks ---------------------------------------------------------------

const horizonOf = (v: unknown): Horizon | null =>
  typeof v === 'string' && (HORIZONS as readonly string[]).includes(v.toUpperCase())
    ? (v.toUpperCase() as Horizon)
    : null;

router.get('/picks', async (req, res) => {
  const horizon = horizonOf(req.query.horizon ?? 'WEEK');
  if (!horizon) return res.status(400).json({ error: 'horizon must be WEEK, MONTH, QUARTER or LONG.' });
  try {
    res.json(await picksOverview(horizon));
  } catch (error) {
    fail(res, 'picks', error);
  }
});

router.get('/picks/runs/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid run id.' });
  try {
    const run = await runWithResults(id);
    if (!run) return res.status(404).json({ error: 'Run not found.' });
    res.json(run);
  } catch (error) {
    fail(res, 'pick run', error);
  }
});

/** Starts a run now; the client polls GET /picks until it finishes. */
router.post('/picks/run', async (req, res) => {
  const horizon = horizonOf(req.body?.horizon);
  if (!horizon) return res.status(400).json({ error: 'horizon must be WEEK, MONTH, QUARTER or LONG.' });
  if (!deepSeekEnabled()) {
    return res.status(503).json({ error: 'AI analysis is off (AI_ANALYSIS_ENABLED and DEEPSEEK_API_KEY).' });
  }
  if (isRunning(horizon)) return res.status(409).json({ error: 'A run for this horizon is already in progress.' });
  // Fresh news first (cheap), then the model in the background.
  await syncNews(true).catch(() => 0);
  void runPicks(horizon).catch((error) =>
    console.warn(`NGX ${horizon} picks failed:`, error instanceof Error ? error.message : error)
  );
  res.status(202).json({ started: true, horizon });
});

router.get('/news', async (req, res) => {
  const symbol = typeof req.query.symbol === 'string' ? req.query.symbol.trim().toUpperCase() : '';
  if (symbol && !/^[A-Z0-9.]{1,20}$/.test(symbol)) return res.status(400).json({ error: 'Invalid symbol.' });
  try {
    const items = await prisma.ngxNews.findMany({
      where: symbol ? { symbols: { contains: symbol } } : {},
      orderBy: { publishedAt: 'desc' },
      take: Math.min(int(req.query.limit, 30), 100),
    });
    // "contains" also matches longer symbols (NB in NBC): keep exact tags only.
    res.json({ items: symbol ? items.filter((n) => n.symbols.split(',').includes(symbol)) : items });
  } catch (error) {
    fail(res, 'news', error);
  }
});

export default router;
