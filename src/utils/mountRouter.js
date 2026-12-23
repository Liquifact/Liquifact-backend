'use strict';

/**
 * Mount a router and retain its prefix for route-table inspection.
 *
 * @param {import('express').Express|import('express').Router} app Express application or router
 * @param {string} mountPath router mount path
 * @param {import('express').Router} router router to mount
 * @returns {void}
 */
function mountRouter(app, mountPath, router) {
  app.use(mountPath, router);
  const stack = app.stack || (app.router && app.router.stack);
  const layer = stack && stack[stack.length - 1];
  if (!layer || layer.handle !== router) {
    throw new Error(`Unable to record router mount path: ${mountPath}`);
  }
  layer.mountPath = mountPath;
}

module.exports = { mountRouter };
