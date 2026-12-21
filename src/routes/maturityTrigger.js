'use strict';

/**
 * @fileoverview Internal maturity sweep trigger route.
 *
 * POST /api/internal/maturity/run
 * Protected by `Authorization: Bearer <CRON_SECRET>` via the shared cron guard.
 * Returns 404 when CRON_SECRET is unset and 409 while a sweep is in progress.
 * GET runs the same guarded handler because Vercel Cron only issues GET.
 *
 * @module routes/maturityTrigger
 */

const { Router } = require('express');
const logger = require('../logger');
const { sendProblem } = require('../errors');
const { requireCronSecret } = require('../middleware/cron-secret');
const { runMaturitySweep } = require('../services/maturity');

const router = Router();

/**
 * @param {import('express').Request} req request
 * @param {import('express').Response} res response
 * @returns {Promise<void>}
 */
async function handleRun(req, res) {
  res.set('Cache-Control', 'no-store');
  try {
    res.json(await runMaturitySweep());
  } catch (err) {
    if (err?.code === 'MATURITY_BUSY') {
      res.set('Retry-After', '1');
      sendProblem(req, res, 'MATURITY_BUSY', { detail: 'A maturity sweep is already in progress.' });
      return;
    }
    logger.error('Scheduled maturity sweep failed', { err: err?.message ?? String(err) });
    sendProblem(req, res, 'INTERNAL', { detail: 'The maturity sweep failed.' });
  }
}

router.post('/run', requireCronSecret, handleRun);
router.get('/run', requireCronSecret, handleRun);

module.exports = router;
