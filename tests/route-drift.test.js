'use strict';

const app = require('../src/app');
const request = require('supertest');
const { buildSpec } = require('../src/openapi');

const METHODS = new Set(['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'trace']);
const ROUTE_ALLOWLIST = new Set([
  'GET /',
  'GET /healthz',
  'GET /docs',
  'GET /docs/init.js',
  'GET /openapi.json',
  'GET /metrics',
  'GET /docs/assets/docs.css',
  'GET /docs/assets/:file',
].map((route) => {
  const [method, path] = route.split(' ');
  return `${method} ${normalizePath(path)}`;
}));

function normalizePath(path) {
  return path.replace(/:[A-Za-z0-9_]+|\{[^}]+\}/g, ':param');
}

function joinPaths(prefix, path) {
  const joined = `${prefix.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
  return joined === '' ? '/' : joined.replace(/\/+$/, '') || '/';
}

function collectRoutes(stack, prefix = '') {
  const routes = [];
  const untrackedMounts = [];

  for (const layer of stack) {
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods)) {
        if (method === '_all' && layer.route.methods[method]) {
          routes.push(`ALL ${normalizePath(joinPaths(prefix, layer.route.path))}`);
        } else if (METHODS.has(method) && layer.route.methods[method]) {
          routes.push(`${method.toUpperCase()} ${normalizePath(joinPaths(prefix, layer.route.path))}`);
        }
      }
    } else if (layer.handle && Array.isArray(layer.handle.stack)) {
      if (typeof layer.mountPath !== 'string') {
        untrackedMounts.push(layer.name);
        continue;
      }
      const nested = collectRoutes(layer.handle.stack, joinPaths(prefix, layer.mountPath));
      routes.push(...nested.routes);
      untrackedMounts.push(...nested.untrackedMounts);
    }
  }

  return { routes, untrackedMounts };
}

describe('Express route documentation drift', () => {
  test('every mounted route is in the endpoint index and OpenAPI spec', async () => {
    const { routes, untrackedMounts } = collectRoutes(app.router.stack);
    const spec = buildSpec('https://api.test');
    const { body } = await request(app).get('/');

    expect(untrackedMounts).toEqual([]);
    expect(routes.length).toBeGreaterThan(0);

    const endpointIndex = new Set(body.endpoints.map((endpoint) => (
      `${endpoint.method.toUpperCase()} ${normalizePath(endpoint.path)}`
    )));
    const documented = new Set();
    for (const [path, operations] of Object.entries(spec.paths)) {
      for (const method of Object.keys(operations)) {
        if (METHODS.has(method)) {
          documented.add(`${method.toUpperCase()} ${normalizePath(path)}`);
        }
      }
    }

    const undocumented = routes.filter((route) => (
      !ROUTE_ALLOWLIST.has(route) && (!endpointIndex.has(route) || !documented.has(route))
    ));
    expect(undocumented).toEqual([]);
  });
});
