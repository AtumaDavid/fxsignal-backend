import { Router } from 'express';
import { captureEndOfDay, syncDisclosures } from '../lib/ngx/collect.js';
import { NgnMarketError, ngnMarketEnabled } from '../lib/ngx/ngnMarket.js';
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

export default router;
