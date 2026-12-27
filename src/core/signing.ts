import { createHash, createHmac } from 'node:crypto';
import type { CiPingPayload, CiReceiptPayload } from './types.js';

export function signPayload(
  rawBody: string,
  secret: string,
  timestampUnixSeconds: number,
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestampUnixSeconds}.${rawBody}`, 'utf8')
    .digest('hex');
  return `v1=${digest}`;
}

export function hashAuthorEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const normalized = email.trim().toLowerCase();
  if (normalized.length === 0) return null;
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function toIsoUtc(input: string | Date | number | null | undefined, fallback: Date): string {
  if (input instanceof Date && !Number.isNaN(input.getTime())) {
    return input.toISOString();
  }
  if (typeof input === 'number' && Number.isFinite(input)) {
    return new Date(input).toISOString();
  }
  if (typeof input === 'string' && input.trim().length > 0) {
    const parsed = new Date(input.trim());
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return fallback.toISOString();
}

export interface SendSignedOptions {
  webhookUrl: string;
  hmacSecret: string;
  payload: CiReceiptPayload | CiPingPayload;
  dryRun?: boolean;
  fetchFn?: typeof fetch;
  nowFn?: () => Date;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface SendSignedResult {
  accepted: boolean;
  statusCode: number;
  dryRun: boolean;
}

export async function postSignedPayload(options: SendSignedOptions): Promise<SendSignedResult> {
  const now = options.nowFn ? options.nowFn() : new Date();
  const timestampSec = Math.floor(now.getTime() / 1000);
  const rawBody = JSON.stringify(options.payload);
  const signature = signPayload(rawBody, options.hmacSecret, timestampSec);

  if (options.dryRun) {
    return { accepted: true, statusCode: 202, dryRun: true };
  }

  const fetchImpl = options.fetchFn ?? fetch;
  const sleepImpl = options.sleepFn ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  let lastError: Error | null = null;
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let retryDelayMs = 1000 * attempt;
    try {
      const res = await fetchImpl(options.webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Audit-Timestamp': String(timestampSec),
          'X-Audit-Signature': signature,
          'User-Agent': 'seldra-receipt/1',
        },
        body: rawBody,
      });

      if (res.ok) {
        return { accepted: true, statusCode: res.status, dryRun: false };
      }

      // Retry HTTP 429 (Forge webtrigger rate limit) using Retry-After / X-Ratelimit-Reset
      if (res.status === 429) {
        const retryAfterRaw = res.headers?.get?.('retry-after') ?? '';
        const retryAfterSec = Number.parseFloat(retryAfterRaw);
        if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
          retryDelayMs = Math.min(15_000, Math.ceil(retryAfterSec * 1000));
        } else {
          const resetRaw = res.headers?.get?.('x-ratelimit-reset') ?? '';
          const resetEpochSec = Number.parseFloat(resetRaw);
          if (Number.isFinite(resetEpochSec) && resetEpochSec > timestampSec) {
            retryDelayMs = Math.min(15_000, Math.max(1000, Math.ceil((resetEpochSec - timestampSec) * 1000)));
          }
        }
        lastError = new Error('Seldra webhook rate limited (HTTP 429)');
      } else if (res.status >= 400 && res.status < 500) {
        // Do not retry non-429 4xx (invalid payload, unauthorized HMAC, or inactive license)
        const errText = await res.text().catch(() => '');
        throw new Error(
          `Seldra webhook rejected payload with HTTP ${res.status}${errText ? `: ${errText.slice(0, 120)}` : ''}`,
        );
      } else {
        lastError = new Error(`Seldra webhook returned HTTP ${res.status}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Seldra webhook rejected payload')) {
        throw err;
      }
      lastError = err instanceof Error ? err : new Error(String(err));
    }

    if (attempt < maxAttempts) {
      await sleepImpl(retryDelayMs);
    }
  }

  throw lastError ?? new Error('Failed to post signed payload to Seldra webhook');
}
