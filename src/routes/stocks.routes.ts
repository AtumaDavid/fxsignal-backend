import { Router } from 'express';
import { prisma } from '../lib/prisma.js';
import { isAdminEmail } from '../lib/admin.js';
import { HORIZONS, userPicks, type Horizon } from '../lib/ngx/picks.js';

// Nigerian stocks for signed-in users: the AI picks, Pro only. Free accounts
// get a locked preview (counts, no symbols) so the page can show what Pro adds.

const router = Router();

router.get('/picks', async (req, res) => {
  const raw = String(req.query.horizon ?? 'WEEK').toUpperCase();
  if (!(HORIZONS as readonly string[]).includes(raw)) {
    return res.status(400).json({ error: 'horizon must be WEEK, MONTH, QUARTER or LONG.' });
  }
  try {
    const userId = Number(req.user?.sub);
    const user = Number.isFinite(userId)
      ? await prisma.user.findUnique({ where: { id: userId }, select: { plan: true, email: true } })
      : null;
    const unlocked = user?.plan === 'PRO' || isAdminEmail(user?.email);
    res.json(await userPicks(raw as Horizon, unlocked));
  } catch (error) {
    console.warn('Stock picks failed:', error instanceof Error ? error.message : error);
    res.status(503).json({ error: 'Stock picks are unavailable right now.' });
  }
});

export default router;
