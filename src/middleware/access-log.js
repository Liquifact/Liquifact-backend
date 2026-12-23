'use strict';

const defaultLogger = require('../logger');
const { resolveRoutePattern } = require('./metrics');

/**
 * Creates an access logging middleware that emits a structured log entry on response finish.
 *
 * @param {object} [options]
 * @param {object} [options.logger] - Structured logger instance with .info()
 * @param {boolean} [options.enabled] - Explicit override to enable/disable logging
 * @returns {import('express').RequestHandler}
 */
function createAccessLogMiddleware(options = {}) {
  const logger = options.logger || defaultLogger;
  const isTest = process.env.NODE_ENV === 'test';
  const accessLogEnv = process.env.ACCESS_LOG === 'true' || process.env.ACCESS_LOG === '1';

  // Disabled in test environment by default unless explicitly enabled via ACCESS_LOG=true or options.enabled
  const isEnabled = options.enabled !== undefined
    ? Boolean(options.enabled)
    : (!isTest || accessLogEnv);

  return function accessLog(req, res, next) {
    if (!isEnabled) {
      return next();
    }

    const startHrTime = process.hrtime.bigint();

    res.on('finish', () => {
      const endHrTime = process.hrtime.bigint();
      const durationMs = Number((endHrTime - startHrTime) / 1000000n);

      // Route pattern only (baseUrl + route path), never raw URL params or query strings
      const route = resolveRoutePattern(req);

      const entry = {
        method: req.method,
        route,
        status: res.statusCode,
        durationMs,
      };

      // req.id is validated by request-id middleware; never trust the raw header here
      if (req.id) {
        entry.requestId = req.id;
      }

      const keyId = req.principal && req.principal.keyId;
      if (keyId) {
        entry.keyId = keyId;
      }

      logger.info('HTTP request completed', entry);
    });

    next();
  };
}

const accessLogMiddleware = createAccessLogMiddleware();

module.exports = {
  accessLogMiddleware,
  createAccessLogMiddleware,
};
