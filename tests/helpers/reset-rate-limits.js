'use strict';

/**
 * Jest setup (setupFilesAfterEnv): clears the in-memory rate-limiter stores
 * between tests so request counts from one test never leak into the next.
 */
afterEach(() => {
  require('../../src/middleware/rate-limit').resetAllLimiters();
});
