'use strict';

/**
 * Tests for src/webhooks/signature.js
 */

const { sign, signForAttempt, verifySignature } = require('../src/webhooks/signature');
const deliver = require('../src/webhooks/deliver');
const crypto = require('crypto');

function makeSecret() {
  return crypto.randomBytes(32).toString('base64url');
}

describe('signature', () => {
  test('sign + verifySignature round-trips', () => {
    const secret = makeSecret();
    const body = JSON.stringify({ id: 'evt_test', type: 'invoice.created' });
    const header = sign(secret, body);
    const result = verifySignature(secret, header, body);
    expect(result.ok).toBe(true);
  });

  test('tampered body fails verification', () => {
    const secret = makeSecret();
    const body = JSON.stringify({ id: 'evt_test', type: 'invoice.created' });
    const header = sign(secret, body);
    const tampered = body + ' ';
    const result = verifySignature(secret, header, tampered);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('signature mismatch');
  });

  test('wrong secret fails verification', () => {
    const secret = makeSecret();
    const wrongSecret = makeSecret();
    const body = JSON.stringify({ type: 'invoice.funded' });
    const header = sign(secret, body);
    const result = verifySignature(wrongSecret, header, body);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('signature mismatch');
  });

  test('stale timestamp fails verification', () => {
    const secret = makeSecret();
    const body = '{"type":"invoice.created"}';
    // timestamp 10 minutes in the past
    const staleTs = Math.floor(Date.now() / 1000) - 601;
    const header = sign(secret, body, staleTs);
    const result = verifySignature(secret, header, body, 300);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('stale timestamp');
  });

  test('malformed header (missing t=) fails', () => {
    const secret = makeSecret();
    const result = verifySignature(secret, 'v1=abcdef', '{}');
    expect(result.ok).toBe(false);
    expect(result.error).toBe('malformed header');
  });

  test('missing header fails', () => {
    const secret = makeSecret();
    const result = verifySignature(secret, '', '{}');
    expect(result.ok).toBe(false);
    expect(result.error).toBe('missing header');
  });

  test('null header fails', () => {
    const secret = makeSecret();
    const result = verifySignature(secret, null, '{}');
    expect(result.ok).toBe(false);
  });

  test('header with non-numeric t= fails', () => {
    const secret = makeSecret();
    const result = verifySignature(secret, 't=abc,v1=deadbeef', '{}');
    expect(result.ok).toBe(false);
  });
});


describe('per-attempt signing (issue #1770)', () => {
  test('signForAttempt returns header and timestamp used', () => {
    const secret = makeSecret();
    const body = JSON.stringify({ id: 'evt_1', type: 'invoice.created' });
    const out = signForAttempt(secret, body, 1700000000);
    expect(out).toEqual({ header: sign(secret, body, 1700000000), timestamp: 1700000000 });
    expect(verifySignature(secret, out.header, body, 10 ** 12).ok).toBe(true);
  });

  test('retry uses a fresh timestamp per attempt while keeping event id/body stable', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const secret = makeSecret();
    const wh = { id: 'wh_test', url: 'https://example.com/hook', secret, status: 'active' };
    const rawBody = JSON.stringify({ id: 'evt_fixed', type: 'invoice.created', data: { invoice: { id: 'inv_1' } } });
    const deliveryRecord = {
      deliveryId: 'dlv_test',
      eventId: 'evt_fixed',
      eventType: 'invoice.created',
      webhookId: wh.id,
      url: wh.url,
      attempts: [],
      status: 'pending',
      createdAt: new Date().toISOString(),
    };

    const seen = [];
    const spy = jest.spyOn(deliver, 'attempt').mockImplementation(async (_wh, body, eventId, signatureHeader) => {
      seen.push({ body, eventId, signatureHeader });
      if (seen.length < 3) {
        return { status: 500, durationMs: 1 };
      }
      return { status: 200, durationMs: 1 };
    });

    const p = deliver.executeDelivery(wh, deliveryRecord, rawBody);
    await Promise.resolve();
    await Promise.resolve();
    expect(seen).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(1000);
    expect(seen).toHaveLength(2);

    await jest.advanceTimersByTimeAsync(4000);
    await p;

    expect(seen).toHaveLength(3);
    expect(seen.map((s) => s.eventId)).toEqual(['evt_fixed', 'evt_fixed', 'evt_fixed']);
    expect(seen.map((s) => s.body)).toEqual([rawBody, rawBody, rawBody]);

    const timestamps = seen.map((s) => Number(s.signatureHeader.match(/^t=(\d+),v1=/)[1]));
    expect(timestamps).toEqual([1767225600, 1767225601, 1767225605]);
    expect(new Set(timestamps).size).toBe(3);

    // A receiver checking freshness against "now" accepts the final retry attempt.
    for (const s of seen) {
      expect(verifySignature(secret, s.signatureHeader, s.body, 300).ok).toBe(true);
    }

    expect(deliveryRecord.attempts.map((a) => a.signedAt)).toEqual(timestamps);
    expect(deliveryRecord.status).toBe('delivered');

    spy.mockRestore();
    jest.useRealTimers();
  });
});
