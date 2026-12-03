import { Router } from 'express';
import { z } from 'zod';
import { getPairPrediction, getPredictionById } from '../lib/predictions.js';

const router = Router();
const pairSchema = z.enum(['EUR/USD', 'USD/JPY']);

router.get('/', async (req, res) => {
  const parsed = pairSchema.safeParse(req.query.pair ?? 'EUR/USD');
  if (!parsed.success)
    return res.status(400).json({ error: 'Pair must be EUR/USD or USD/JPY.' });

  try {
    const prediction = await getPairPrediction(parsed.data);
    if (!prediction) {
      return res
        .status(404)
        .json({ error: 'No active signal available for this pair.' });
    }
    res.json(prediction);
  } catch (error) {
    console.error(
      'Signal feed failed:',
      error instanceof Error ? error.message : error
    );
    res
      .status(503)
      .json({ error: 'The signal feed is unavailable right now.' });
  }
});

/** One signal by id (the full-page trade plan). */
router.get('/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid signal id.' });
  try {
    const prediction = await getPredictionById(id);
    if (!prediction) return res.status(404).json({ error: 'Signal not found.' });
    res.json(prediction);
  } catch (error) {
    console.error('Signal lookup failed:', error instanceof Error ? error.message : error);
    res.status(503).json({ error: 'The signal is unavailable right now.' });
  }
});

export default router;
