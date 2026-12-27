import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { hashAuthorEmail, postSignedPayload, signPayload } from '../src/core/signing.js';
import { runSendReceipt } from '../src/core/runner.js';

describe('signing & PING', () => {
  it('computes v1=<hex> HMAC-SHA256 matching Seldra Forge verification and hashes author emails', () => {
    const body = '{"event_type":"PING"}';
    const secret = 'test-hmac-secret-12345678901234567890';
    const ts = 1798112200;
    const expected = `v1=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;
    expect(signPayload(body, secret, ts)).toBe(expected);

    expect(hashAuthorEmail('  Alice@Example.COM ')).toBe(hashAuthorEmail('alice@example.com'));
    expect(hashAuthorEmail('')).toBeNull();
  });

  it('sends signed PING without calling provider APIs or requiring a Jira issue key', async () => {
    const posted: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      posted.push({
        url: String(input),
        headers: (init?.headers as Record<string, string>) ?? {},
        body: String(init?.body ?? ''),
      });
      return new Response('{"status":"accepted"}', { status: 202 });
    }) as unknown as typeof fetch;

    const summary = await runSendReceipt({
      provider: 'github',
      webhookUrl: 'http://localhost:9999/webhook',
      hmacSecret: 'secret-value-at-least-32-chars-long',
      eventType: 'PING',
      environment: 'production',
      repo: 'acme/payments-api',
      releaseRange: 'single',
      projectKeys: [],
      paths: [],
      ciTestsPassed: 'auto',
      pollChecksSeconds: 0,
      dryRun: false,
      fetchFn: mockFetch,
      nowFn: () => new Date('2026-12-24T12:00:00.000Z'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    expect(summary.receiptsSent).toBe(1);
    expect(summary.issueKeys).toEqual([]);
    expect(posted).toHaveLength(1);
    expect(JSON.parse(posted[0]!.body)).toEqual({
      event_type: 'PING',
      repo_name: 'acme/payments-api',
      environment_name: 'production',
      event_ts_utc: '2026-12-24T12:00:00.000Z',
    });
    expect(posted[0]!.headers['X-Audit-Signature']).toMatch(/^v1=[0-9a-f]{64}$/);
  });

  it('retries once on HTTP 500 and fails immediately on HTTP 401', async () => {
    let calls = 0;
    const flakyFetch = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? new Response('server error', { status: 500 })
        : new Response('{"status":"accepted"}', { status: 202 });
    }) as unknown as typeof fetch;

    const res = await postSignedPayload({
      webhookUrl: 'http://localhost:9999/webhook',
      hmacSecret: 'secret-value',
      payload: {
        event_type: 'PING',
        repo_name: 'acme/api',
        environment_name: 'production',
        event_ts_utc: '2026-12-24T12:00:00.000Z',
      },
      fetchFn: flakyFetch,
      sleepFn: async () => {},
    });
    expect(res.accepted).toBe(true);
    expect(calls).toBe(2);

    const authFailFetch = vi.fn(async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch;
    await expect(
      postSignedPayload({
        webhookUrl: 'http://localhost:9999/webhook',
        hmacSecret: 'wrong',
        payload: {
          event_type: 'PING',
          repo_name: 'acme/api',
          environment_name: 'production',
          event_ts_utc: '2026-12-24T12:00:00.000Z',
        },
        fetchFn: authFailFetch,
        sleepFn: async () => {},
      }),
    ).rejects.toThrow(/HTTP 401/);
    expect(authFailFetch).toHaveBeenCalledTimes(1);
  });

  it('retries HTTP 429 rate-limited responses honoring Retry-After and fails fast on 403', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const mockFetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('rate limited', { status: 429, headers: { 'Retry-After': '2' } });
      }
      return new Response(JSON.stringify({ status: 'accepted' }), { status: 202 });
    }) as unknown as typeof fetch;

    const summary = await runSendReceipt({
      provider: 'generic',
      webhookUrl: 'http://localhost:9999/webhook',
      hmacSecret: 'secret-value-at-least-32-chars-long',
      eventType: 'PING',
      environment: 'production',
      releaseRange: 'single',
      projectKeys: [],
      paths: [],
      ciTestsPassed: 'auto',
      pollChecksSeconds: 0,
      dryRun: false,
      fetchFn: mockFetch,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    expect(calls).toBe(2);
    expect(sleeps).toEqual([2000]);
    expect(summary.receiptsSent).toBe(1);

    let forbiddenCalls = 0;
    const forbiddenFetch = (async () => {
      forbiddenCalls += 1;
      return new Response('{"error":"license_inactive"}', { status: 403 });
    }) as unknown as typeof fetch;

    await expect(
      runSendReceipt({
        provider: 'generic',
        webhookUrl: 'http://localhost:9999/webhook',
        hmacSecret: 'secret-value-at-least-32-chars-long',
        eventType: 'PING',
        environment: 'production',
        releaseRange: 'single',
        projectKeys: [],
        paths: [],
        ciTestsPassed: 'auto',
        pollChecksSeconds: 0,
        dryRun: false,
        fetchFn: forbiddenFetch,
        sleepFn: async () => {},
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      }),
    ).rejects.toThrow(/HTTP 403/);
    expect(forbiddenCalls).toBe(1);
  });
});
