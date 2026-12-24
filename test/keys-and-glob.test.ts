import { describe, expect, it } from 'vitest';
import { matchesAnyPath } from '../src/core/glob.js';
import { extractJiraKeys, parseCsvList } from '../src/core/keys.js';

describe('extractJiraKeys', () => {
  it('extracts multiple unique Jira keys while filtering SHA-256, ISO-27001, UTF-8, SOC-2, and lowercase tokens', () => {
    const keys = extractJiraKeys([
      'Fix SHA-256 hash and ISO-27001 check for CAB-42',
      'feat/PAY-108-utf-8-and-node-22-upgrade',
      'Also resolves CAB-42, SOC-2 notes, CVE-2026 and SEC-9',
    ]);
    expect(keys).toEqual(['CAB-42', 'PAY-108', 'SEC-9']);
  });

  it('enforces projectKeys allowlist when provided (and allows listed prefixes)', () => {
    const keys = extractJiraKeys(['CAB-1 PAY-2 SOC-3'], {
      projectKeys: ['pay', 'soc'],
    });
    expect(keys).toEqual(['PAY-2', 'SOC-3']);
  });

  it('caps unique extracted keys to maxKeys', () => {
    const keys = extractJiraKeys(['CAB-1 CAB-2 CAB-3 CAB-4'], { maxKeys: 2 });
    expect(keys).toEqual(['CAB-1', 'CAB-2']);
  });

  it('parses comma and whitespace separated CSV lists', () => {
    expect(parseCsvList('CAB, PAY , infra')).toEqual(['CAB', 'PAY', 'infra']);
  });
});

describe('matchesAnyPath', () => {
  it('matches nested monorepo glob patterns accurately', () => {
    expect(matchesAnyPath(['services/payments/src/charge.ts'], ['services/payments/**'])).toBe(true);
    expect(matchesAnyPath(['services/billing/src/invoice.ts'], ['services/payments/**'])).toBe(false);
    expect(matchesAnyPath(['packages/core/index.ts'], ['packages/*/index.ts'])).toBe(true);
    expect(matchesAnyPath(['any/file.ts'], [])).toBe(true);
  });
});
