'use strict';

/**
 * Tests for src/logger.js: Error serialization, circular-reference safety and
 * LOG_LEVEL filtering. stdout/stderr writes are captured via spies.
 */

const ORIGINAL_LOG_LEVEL = process.env.LOG_LEVEL;

function loadLogger(level) {
  if (level === undefined) {
    delete process.env.LOG_LEVEL;
  } else {
    process.env.LOG_LEVEL = level;
  }
  jest.resetModules();
  return require('../src/logger');
}

describe('logger', () => {
  let stdoutSpy;
  let stderrSpy;

  beforeEach(() => {
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    if (ORIGINAL_LOG_LEVEL === undefined) {
      delete process.env.LOG_LEVEL;
    } else {
      process.env.LOG_LEVEL = ORIGINAL_LOG_LEVEL;
    }
  });

  const parseWritten = (spy) =>
    spy.mock.calls.map(([chunk]) => JSON.parse(String(chunk).trim()));

  describe('Error serialization', () => {
    test('keeps message and name for an Error in meta', () => {
      const logger = loadLogger('info');
      const err = new TypeError('boom');
      logger.error('failed', { err });

      const [entry] = parseWritten(stderrSpy);
      expect(entry.err.name).toBe('TypeError');
      expect(entry.err.message).toBe('boom');
      expect(entry.err.stack).toBeUndefined();
    });

    test('includes code when present', () => {
      const logger = loadLogger('info');
      const err = Object.assign(new Error('nope'), { code: 'E_NOPE' });
      logger.warn('warned', { err });

      const [entry] = parseWritten(stderrSpy);
      expect(entry.err.code).toBe('E_NOPE');
    });

    test('includes stack only when LOG_LEVEL=debug', () => {
      const logger = loadLogger('debug');
      logger.error('failed', { err: new Error('deep') });

      const [entry] = parseWritten(stderrSpy);
      expect(typeof entry.err.stack).toBe('string');
      expect(entry.err.stack).toContain('deep');
    });

    test('serializes Errors nested at arbitrary depth', () => {
      const logger = loadLogger('info');
      logger.error('nested', { outer: { inner: new RangeError('far') } });

      const [entry] = parseWritten(stderrSpy);
      expect(entry.outer.inner.name).toBe('RangeError');
      expect(entry.outer.inner.message).toBe('far');
    });
  });

  describe('circular references', () => {
    test('does not throw on circular meta and emits a placeholder', () => {
      const logger = loadLogger('info');
      const meta = { name: 'loop' };
      meta.self = meta;

      expect(() => logger.info('circular', meta)).not.toThrow();

      const [entry] = parseWritten(stdoutSpy);
      expect(entry.name).toBe('loop');
      expect(entry.self).toBe('[Circular]');
    });

    test('emits a placeholder for a root self reference nested inside meta', () => {
      const logger = loadLogger('info');
      const meta = { name: 'loop', child: { label: 'child' } };
      meta.child.parent = meta;

      expect(() => logger.info('nested root cycle', meta)).not.toThrow();

      const [entry] = parseWritten(stdoutSpy);
      expect(entry.child.label).toBe('child');
      expect(entry.child.parent).toBe('[Circular]');
    });

    test('handles deeper cycles without throwing', () => {
      const logger = loadLogger('info');
      const a = { label: 'a' };
      const b = { label: 'b', a };
      a.b = b;

      expect(() => logger.info('deep cycle', { a })).not.toThrow();

      const [entry] = parseWritten(stdoutSpy);
      expect(entry.a.b.a).toBe('[Circular]');
    });

    test('does not flag shared (non-circular) references as circular', () => {
      const logger = loadLogger('info');
      const shared = { x: 1 };
      logger.info('shared', { first: shared, second: shared });

      const [entry] = parseWritten(stdoutSpy);
      expect(entry.first).toEqual({ x: 1 });
      expect(entry.second).toEqual({ x: 1 });
    });
  });

  describe('global error handler (500 path)', () => {
    function appWithThrowingRoute() {
      const express = require('express');
      const requestId = require('../src/middleware/request-id');
      const realApp = require('../src/app');
      const errorHandler = realApp.router.stack.find((layer) => layer.handle.length === 4).handle;

      const testApp = express();
      testApp.use(requestId);
      testApp.get('/boom', () => {
        throw new Error('boom');
      });
      testApp.use(errorHandler);
      return testApp;
    }

    test('logs one JSON line with request id, method, route and serialized error', async () => {
      const request = require('supertest');
      const app = appWithThrowingRoute();

      const res = await request(app).get('/boom?secret=1').set('X-Request-Id', 'req-500');

      expect(res.status).toBe(500);
      expect(res.body.requestId).toBe('req-500');
      expect(stderrSpy).toHaveBeenCalledTimes(1);

      const chunk = String(stderrSpy.mock.calls[0][0]);
      const lines = chunk.trim().split('\n');
      expect(lines).toHaveLength(1);
      const entry = JSON.parse(lines[0]);
      expect(entry).toMatchObject({
        level: 'error',
        requestId: 'req-500',
        method: 'GET',
        route: '/boom',
        err: { name: 'Error', message: 'boom' },
      });
      expect(entry.message).toEqual(expect.any(String));
      expect(entry.err.stack).toBeUndefined();
    });

    test('uses the generated request id when none is supplied', async () => {
      const request = require('supertest');
      const app = appWithThrowingRoute();

      const res = await request(app).get('/boom');

      expect(res.status).toBe(500);
      expect(stderrSpy).toHaveBeenCalledTimes(1);
      const entry = JSON.parse(String(stderrSpy.mock.calls[0][0]).trim());
      expect(entry.requestId).toBe(res.headers['x-request-id']);
    });
  });

  describe('LOG_LEVEL filtering', () => {
    test('LOG_LEVEL=warn suppresses info and debug', () => {
      const logger = loadLogger('warn');
      logger.debug('d');
      logger.info('i');
      logger.warn('w');
      logger.error('e');

      expect(parseWritten(stdoutSpy)).toHaveLength(0);
      const levels = parseWritten(stderrSpy).map((e) => e.level);
      expect(levels).toEqual(['warn', 'error']);
    });

    test('defaults to info: debug is suppressed, info is emitted', () => {
      const logger = loadLogger(undefined);
      logger.debug('hidden');
      logger.info('shown');

      const entries = parseWritten(stdoutSpy);
      expect(entries).toHaveLength(1);
      expect(entries[0].message).toBe('shown');
    });

    test('LOG_LEVEL=debug emits everything', () => {
      const logger = loadLogger('debug');
      logger.debug('d');
      logger.info('i');

      expect(parseWritten(stdoutSpy).map((e) => e.level)).toEqual(['debug', 'info']);
    });

    test('LOG_LEVEL=error emits only error', () => {
      const logger = loadLogger('error');
      logger.warn('w');
      logger.error('e');

      expect(parseWritten(stderrSpy).map((e) => e.level)).toEqual(['error']);
    });
  });

  describe('metadata redaction', () => {
    test('redacts authorization header and never prints the token value', () => {
      const logger = loadLogger('info');
      logger.info('x', { headers: { authorization: 'Bearer abc' } });

      const raw = String(stdoutSpy.mock.calls[0][0]);
      expect(raw).not.toContain('abc');

      const [entry] = parseWritten(stdoutSpy);
      expect(entry.headers.authorization).toBe('[REDACTED]');
    });

    test('redacts all credential-like keys case-insensitively at top level and nested depths', () => {
      const logger = loadLogger('info');
      logger.info('credentials', {
        Authorization: 'Bearer top-secret',
        'X-API-Key': 'k-123',
        secret: 's-1',
        token: 't-1',
        password: 'p-1',
        apiKey: 'ak-1',
        cookie: 'sid=xyz',
        nested: {
          webhookSecret: 'whsec_999',
          accessToken: 'jwt-value',
          userPassword: 'pw',
          APIKEY: 'ak-2',
          'Set-Cookie': 'a=b',
        },
      });

      const [entry] = parseWritten(stdoutSpy);
      expect(entry.Authorization).toBe('[REDACTED]');
      expect(entry['X-API-Key']).toBe('[REDACTED]');
      expect(entry.secret).toBe('[REDACTED]');
      expect(entry.token).toBe('[REDACTED]');
      expect(entry.password).toBe('[REDACTED]');
      expect(entry.apiKey).toBe('[REDACTED]');
      expect(entry.cookie).toBe('[REDACTED]');
      expect(entry.nested).toEqual({
        webhookSecret: '[REDACTED]',
        accessToken: '[REDACTED]',
        userPassword: '[REDACTED]',
        APIKEY: '[REDACTED]',
        'Set-Cookie': '[REDACTED]',
      });
    });

    test('preserves requestId and keyId', () => {
      const logger = loadLogger('info');
      logger.info('request', {
        requestId: 'req-123',
        keyId: 'key-456',
        nested: { requestId: 'req-789', keyId: 'key-012' },
      });

      const [entry] = parseWritten(stdoutSpy);
      expect(entry.requestId).toBe('req-123');
      expect(entry.keyId).toBe('key-456');
      expect(entry.nested).toEqual({ requestId: 'req-789', keyId: 'key-012' });
    });
  });
});
