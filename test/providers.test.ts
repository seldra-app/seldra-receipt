import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runSendReceipt } from '../src/core/runner.js';
import { countCommitPinnedApprovals } from '../src/providers/github.js';
import type { CiReceiptPayload } from '../src/core/types.js';

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('GitHub provider (single, batch/tag, monorepo, polling)', () => {
  it('counts only commit-pinned human approvals (ignoring stale commits, author, and bots)', () => {
    const count = countCommitPinnedApprovals(
      [
        { state: 'APPROVED', commit_id: 'old-sha', user: { login: 'alice', type: 'User' } },
        { state: 'APPROVED', commit_id: 'head-sha', user: { login: 'bob', type: 'User' } },
        { state: 'APPROVED', commit_id: 'head-sha', user: { login: 'author', type: 'User' } },
        { state: 'APPROVED', commit_id: 'head-sha', user: { login: 'copilot[bot]', type: 'Bot' } },
        { state: 'APPROVED', commit_id: 'head-sha', user: { login: 'carol', type: 'User' } },
        { state: 'CHANGES_REQUESTED', commit_id: 'head-sha', user: { login: 'carol', type: 'User' } },
      ],
      'author',
      'head-sha',
    );
    expect(count).toBe(1); // only bob
  });

  it('handles batch/tag releases (release-range: auto), isolates direct-push bypasses, and filters monorepo paths', async () => {
    const sentPayloads: CiReceiptPayload[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === 'http://localhost:9999/webhook') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as CiReceiptPayload);
        return jsonRes({ status: 'accepted' }, 202);
      }
      if (url.includes('/tags?')) {
        return jsonRes([
          { name: 'v2.0.0', commit: { sha: 'sha-direct' } },
          { name: 'v1.9.0', commit: { sha: 'sha-old' } },
        ]);
      }
      if (url.includes('/compare/v1.9.0...sha-direct')) {
        return jsonRes({
          commits: [
            {
              sha: 'sha-pay',
              commit: { message: 'PAY-101 add idempotency', author: { email: 'dev1@acme.com' } },
            },
            {
              sha: 'sha-bill',
              commit: { message: 'BILL-55 invoice footer', author: { email: 'dev2@acme.com' } },
            },
            {
              sha: 'sha-direct',
              commit: { message: 'PAY-102 emergency direct push', author: { email: 'admin@acme.com' } },
            },
          ],
        });
      }
      if (url.includes('/commits/sha-pay/pulls')) {
        return jsonRes([
          {
            number: 10,
            title: 'PAY-101 add idempotency',
            html_url: 'https://example.test/pr/10',
            merged_at: '2026-12-24T10:00:00Z',
            user: { login: 'dev1', type: 'User' },
            head: { ref: 'feat/PAY-101', sha: 'pr10-head' },
          },
        ]);
      }
      if (url.includes('/commits/sha-bill/pulls')) {
        return jsonRes([
          {
            number: 11,
            title: 'BILL-55 invoice footer',
            html_url: 'https://example.test/pr/11',
            merged_at: '2026-12-24T10:30:00Z',
            user: { login: 'dev2', type: 'User' },
            head: { ref: 'feat/BILL-55', sha: 'pr11-head' },
          },
        ]);
      }
      if (url.includes('/commits/sha-direct/pulls')) {
        return jsonRes([]); // direct push to main without a PR!
      }
      if (url.includes('/commits/sha-direct') && !url.includes('check-runs') && !url.includes('status')) {
        return jsonRes({
          sha: 'sha-direct',
          commit: { message: 'PAY-102 emergency direct push', author: { email: 'admin@acme.com' } },
          files: [{ filename: 'services/payments/hotfix.ts' }],
        });
      }
      if (url.includes('/pulls/10/reviews')) {
        return jsonRes([
          { state: 'APPROVED', commit_id: 'pr10-head', user: { login: 'rev1', type: 'User' } },
          { state: 'APPROVED', commit_id: 'pr10-head', user: { login: 'rev2', type: 'User' } },
        ]);
      }
      if (url.includes('/pulls/11/reviews')) {
        return jsonRes([{ state: 'APPROVED', commit_id: 'pr11-head', user: { login: 'rev1', type: 'User' } }]);
      }
      if (url.includes('/pulls/10/files')) {
        return jsonRes([{ filename: 'services/payments/charge.ts' }]);
      }
      if (url.includes('/pulls/11/files')) {
        return jsonRes([{ filename: 'services/billing/footer.ts' }]);
      }
      if (url.includes('/commits/pr10-head/check-runs')) {
        return jsonRes({ check_runs: [{ name: 'unit-tests', status: 'completed', conclusion: 'success' }] });
      }
      if (url.includes('/commits/sha-direct/check-runs')) {
        return jsonRes({ check_runs: [{ name: 'unit-tests', status: 'completed', conclusion: 'success' }] });
      }
      if (url.includes('/check-runs')) {
        return jsonRes({ check_runs: [] });
      }
      if (url.includes('/status')) {
        return jsonRes({ state: 'pending', total_count: 0 });
      }
      return jsonRes({}, 404);
    }) as unknown as typeof fetch;

    const summary = await runSendReceipt({
      provider: 'github',
      webhookUrl: 'http://localhost:9999/webhook',
      hmacSecret: 'secret-value-at-least-32-chars-long',
      eventType: 'DEPLOY',
      environment: 'production',
      releaseRange: 'auto',
      projectKeys: [],
      paths: ['services/payments/**'],
      ciTestsPassed: 'auto',
      pollChecksSeconds: 0,
      dryRun: false,
      env: {
        GITHUB_REPOSITORY: 'acme/monorepo',
        GITHUB_SHA: 'sha-direct',
        GITHUB_REF: 'refs/tags/v2.0.0',
        GITHUB_TOKEN: 'ghs_test',
      },
      fetchFn: mockFetch,
      sleepFn: async () => {},
      nowFn: () => new Date('2026-12-24T12:00:00.000Z'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    // BILL-55 was filtered out by monorepo path filter; PAY-101 is clean; PAY-102 flags direct-push bypass
    expect(summary.issueKeys).toEqual(['PAY-101', 'PAY-102']);
    expect(sentPayloads).toHaveLength(2);

    const pay101 = sentPayloads.find((p) => p.issue_key === 'PAY-101')!;
    expect(pay101.pr_approver_count).toBe(2);
    expect(pay101.ci_tests_passed).toBe(true);
    expect(pay101.admin_bypass_used).toBe(false);
    expect(pay101.pr_author_email_hash).toMatch(/^[0-9a-f]{64}$/);

    const pay102 = sentPayloads.find((p) => p.issue_key === 'PAY-102')!;
    expect(pay102.pr_approver_count).toBe(0);
    expect(pay102.admin_bypass_used).toBe(true);
  });

  it('warns on GitLab 403 CI_JOB_TOKEN error instead of silently fabricating admin_bypass_used: true', async () => {
    const warnings: string[] = [];
    const sentPayloads: CiReceiptPayload[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === 'http://localhost:9999/webhook') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as CiReceiptPayload);
        return jsonRes({ status: 'accepted' }, 202);
      }
      return jsonRes({ message: '403 Forbidden' }, 403);
    }) as unknown as typeof fetch;

    const summary = await runSendReceipt({
      provider: 'gitlab',
      webhookUrl: 'http://localhost:9999/webhook',
      hmacSecret: 'secret-value-at-least-32-chars-long',
      eventType: 'DEPLOY',
      environment: 'production',
      releaseRange: 'single',
      projectKeys: [],
      paths: [],
      ciTestsPassed: 'true',
      pollChecksSeconds: 0,
      dryRun: false,
      env: {
        CI_API_V4_URL: 'http://gitlab.local/api/v4',
        CI_PROJECT_ID: '42',
        CI_PROJECT_PATH: 'acme/service',
        CI_COMMIT_SHA: 'abc123',
        CI_COMMIT_MESSAGE: 'CAB-77 deploy payment retry',
        CI_JOB_TOKEN: 'job-tok',
      },
      fetchFn: mockFetch,
      logger: { info: () => {}, warn: (m) => warnings.push(m), error: () => {} },
    });

    expect(summary.issueKeys).toEqual(['CAB-77']);
    expect(warnings.some((w) => w.includes('GITLAB_READ_TOKEN'))).toBe(true);
    expect(sentPayloads[0]!.admin_bypass_used).toBe(false);
  });

  it('resolves Vercel/PaaS deployment_status events using deployment.sha and previous deployment range', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'seldra-dep-'));
    const eventPath = join(tmpDir, 'event.json');
    writeFileSync(
      eventPath,
      JSON.stringify({
        deployment: { sha: 'sha-paas-new', environment: 'production' },
        deployment_status: { state: 'success', environment: 'production' },
      }),
      'utf8',
    );

    try {
      const sentPayloads: CiReceiptPayload[] = [];
      const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === 'http://localhost:9999/webhook') {
          sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as CiReceiptPayload);
          return jsonRes({ status: 'accepted' }, 202);
        }
        if (url.includes('/deployments?environment=production')) {
          return jsonRes([{ sha: 'sha-paas-new' }, { sha: 'sha-paas-prev' }]);
        }
        if (url.includes('/compare/sha-paas-prev...sha-paas-new')) {
          return jsonRes({
            commits: [
              {
                sha: 'sha-paas-new',
                commit: { message: 'WEB-42 ship checkout fix', author: { email: 'eng@acme.com' } },
              },
            ],
          });
        }
        if (url.includes('/commits/sha-paas-new/pulls')) {
          return jsonRes([
            {
              number: 42,
              title: 'WEB-42 ship checkout fix',
              html_url: 'https://example.test/pr/42',
              merged_at: '2026-12-24T11:00:00Z',
              user: { login: 'eng', type: 'User' },
              head: { ref: 'fix/WEB-42', sha: 'pr42-head' },
            },
          ]);
        }
        if (url.includes('/pulls/42/reviews')) {
          return jsonRes([
            { state: 'APPROVED', commit_id: 'pr42-head', user: { login: 'lead', type: 'User' } },
          ]);
        }
        if (url.includes('/commits/sha-paas-new/check-runs')) {
          return jsonRes({ check_runs: [] });
        }
        if (url.includes('/commits/sha-paas-new/status')) {
          return jsonRes({ state: 'pending', total_count: 0 });
        }
        if (url.includes('/commits/pr42-head/check-runs')) {
          return jsonRes({
            check_runs: [{ name: 'ci-tests', status: 'completed', conclusion: 'success' }],
          });
        }
        return jsonRes({}, 404);
      }) as unknown as typeof fetch;

      const summary = await runSendReceipt({
        provider: 'github',
        webhookUrl: 'http://localhost:9999/webhook',
        hmacSecret: 'secret-value-at-least-32-chars-long',
        eventType: 'DEPLOY',
        environment: 'production',
        releaseRange: 'auto',
        projectKeys: [],
        paths: [],
        ciTestsPassed: 'auto',
        pollChecksSeconds: 0,
        dryRun: false,
        env: {
          GITHUB_REPOSITORY: 'acme/web',
          GITHUB_SHA: 'sha-stale-default-branch',
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_TOKEN: 'ghs_test',
        },
        fetchFn: mockFetch,
        sleepFn: async () => {},
        nowFn: () => new Date('2026-12-24T12:00:00.000Z'),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });

      expect(summary.issueKeys).toEqual(['WEB-42']);
      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0]!.commit_sha).toBe('sha-paas-new');
      expect(sentPayloads[0]!.pr_approver_count).toBe(1);
      expect(sentPayloads[0]!.ci_tests_passed).toBe(true);
      expect(sentPayloads[0]!.admin_bypass_used).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves Bitbucket PR approvals, commit statuses, and commit range cleanly', async () => {
    const sentPayloads: CiReceiptPayload[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === 'http://localhost:9999/webhook') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as CiReceiptPayload);
        return jsonRes({ status: 'accepted' }, 202);
      }
      if (url.includes('/commits?include=bb-head&exclude=v1.0.0')) {
        return jsonRes({
          values: [
            {
              hash: 'bb-head',
              message: 'OPS-88 rotate cache keys',
              date: '2026-12-24T09:00:00Z',
              author: { raw: 'Dev User <dev@acme.com>' },
            },
          ],
        });
      }
      if (url.includes('/commit/bb-head/pullrequests')) {
        return jsonRes({ values: [{ id: 7, state: 'MERGED' }] });
      }
      if (url.includes('/pullrequests/7')) {
        return jsonRes({
          id: 7,
          title: 'OPS-88 rotate cache keys',
          state: 'MERGED',
          source: { branch: { name: 'feat/OPS-88' } },
          author: { uuid: '{author-1}' },
          links: { html: { href: 'https://example.test/bb/pr/7' } },
          participants: [
            { approved: true, user: { uuid: '{author-1}' } },
            { approved: true, user: { uuid: '{reviewer-1}' } },
            { approved: true, user: { uuid: '{reviewer-2}' } },
            { approved: false, user: { uuid: '{observer-1}' } },
          ],
        });
      }
      if (url.includes('/commit/bb-head/statuses')) {
        return jsonRes({
          values: [
            { name: 'seldra-receipt', state: 'INPROGRESS' },
            { name: 'pytest', state: 'SUCCESSFUL' },
          ],
        });
      }
      return jsonRes({}, 404);
    }) as unknown as typeof fetch;

    const summary = await runSendReceipt({
      provider: 'bitbucket',
      webhookUrl: 'http://localhost:9999/webhook',
      hmacSecret: 'secret-value-at-least-32-chars-long',
      eventType: 'DEPLOY',
      environment: 'production',
      releaseRange: 'auto',
      fromRef: 'v1.0.0',
      projectKeys: [],
      paths: [],
      ciTestsPassed: 'auto',
      pollChecksSeconds: 0,
      dryRun: false,
      env: {
        BITBUCKET_WORKSPACE: 'acme',
        BITBUCKET_REPO_SLUG: 'api',
        BITBUCKET_COMMIT: 'bb-head',
        BITBUCKET_READ_TOKEN: 'bb_tok',
      },
      fetchFn: mockFetch,
      nowFn: () => new Date('2026-12-24T12:00:00.000Z'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    expect(summary.issueKeys).toEqual(['OPS-88']);
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]!.pr_approver_count).toBe(2);
    expect(sentPayloads[0]!.ci_tests_passed).toBe(true);
    expect(sentPayloads[0]!.admin_bypass_used).toBe(false);
    expect(sentPayloads[0]!.pr_url).toBe('https://example.test/bb/pr/7');
    expect(sentPayloads[0]!.pr_author_email_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('warns on Bitbucket 403 token error instead of fabricating admin_bypass_used: true', async () => {
    const warnings: string[] = [];
    const sentPayloads: CiReceiptPayload[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === 'http://localhost:9999/webhook') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as CiReceiptPayload);
        return jsonRes({ status: 'accepted' }, 202);
      }
      return jsonRes({ error: { message: 'Forbidden' } }, 403);
    }) as unknown as typeof fetch;

    const summary = await runSendReceipt({
      provider: 'bitbucket',
      webhookUrl: 'http://localhost:9999/webhook',
      hmacSecret: 'secret-value-at-least-32-chars-long',
      eventType: 'DEPLOY',
      environment: 'production',
      releaseRange: 'single',
      projectKeys: [],
      paths: [],
      ciTestsPassed: 'true',
      pollChecksSeconds: 0,
      dryRun: false,
      env: {
        BITBUCKET_WORKSPACE: 'acme',
        BITBUCKET_REPO_SLUG: 'api',
        BITBUCKET_COMMIT: 'bb-403',
        BITBUCKET_BRANCH: 'feat/CAB-99-retry',
        BITBUCKET_READ_TOKEN: 'bb_limited',
      },
      fetchFn: mockFetch,
      nowFn: () => new Date('2026-12-24T12:00:00.000Z'),
      logger: { info: () => {}, warn: (m) => warnings.push(m), error: () => {} },
    });

    expect(summary.issueKeys).toEqual(['CAB-99']);
    expect(warnings.some((w) => w.includes('BITBUCKET_READ_TOKEN'))).toBe(true);
    expect(sentPayloads[0]!.admin_bypass_used).toBe(false);
  });

  it('authenticates GitHub API calls via INPUT_GITHUB-TOKEN (GitHub Actions hyphenated input env) and options.githubToken', async () => {
    const seenAuthHeaders: Array<string | null> = [];
    const sentPayloads: CiReceiptPayload[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === 'http://localhost:9999/webhook') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as CiReceiptPayload);
        return jsonRes({ status: 'accepted' }, 202);
      }
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push(headers.get('Authorization'));
      if (url.includes('/commits/sha-priv/pulls')) {
        return jsonRes([
          {
            number: 1,
            title: 'E2E-6: Test private repo auth',
            html_url: 'https://example.test/pr/1',
            merged_at: '2026-12-26T10:00:00Z',
            user: { login: 'dev', type: 'User' },
            head: { ref: 'feat/E2E-6-test', sha: 'pr1-head' },
          },
        ]);
      }
      if (url.includes('/commits/sha-priv') && !url.includes('check-runs') && !url.includes('status')) {
        return jsonRes({
          sha: 'sha-priv',
          commit: { message: 'E2E-6: Test private repo auth', author: { email: 'dev@acme.com' } },
        });
      }
      if (url.includes('/pulls/1/reviews')) {
        return jsonRes([
          { state: 'APPROVED', commit_id: 'pr1-head', user: { login: 'reviewer', type: 'User' } },
        ]);
      }
      if (url.includes('/check-runs')) {
        return jsonRes({ check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] });
      }
      return jsonRes({}, 404);
    }) as unknown as typeof fetch;

    const summary = await runSendReceipt({
      provider: 'github',
      webhookUrl: 'http://localhost:9999/webhook',
      hmacSecret: 'secret-value-at-least-32-chars-long',
      eventType: 'DEPLOY',
      environment: 'production',
      releaseRange: 'single',
      projectKeys: [],
      paths: [],
      ciTestsPassed: 'auto',
      pollChecksSeconds: 0,
      dryRun: false,
      env: {
        GITHUB_REPOSITORY: 'acme/private-sandbox',
        GITHUB_SHA: 'sha-priv',
        'INPUT_GITHUB-TOKEN': 'ghs_hyphenated_action_input',
      },
      fetchFn: mockFetch,
      sleepFn: async () => {},
      nowFn: () => new Date('2026-12-26T12:00:00.000Z'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    expect(summary.issueKeys).toEqual(['E2E-6']);
    expect(seenAuthHeaders.length).toBeGreaterThan(0);
    expect(seenAuthHeaders.every((h) => h === 'Bearer ghs_hyphenated_action_input')).toBe(true);
    expect(sentPayloads[0]!.pr_approver_count).toBe(1);
    expect(sentPayloads[0]!.ci_tests_passed).toBe(true);
  });

  it('warns clearly on GitHub HTTP 404 (private repo missing token/permissions) instead of fabricating bypasses', async () => {
    const warnings: string[] = [];
    const sentPayloads: CiReceiptPayload[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === 'http://localhost:9999/webhook') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as CiReceiptPayload);
        return jsonRes({ status: 'accepted' }, 202);
      }
      return jsonRes({ message: 'Not Found' }, 404);
    }) as unknown as typeof fetch;

    const summary = await runSendReceipt({
      provider: 'github',
      webhookUrl: 'http://localhost:9999/webhook',
      hmacSecret: 'secret-value-at-least-32-chars-long',
      eventType: 'DEPLOY',
      environment: 'production',
      releaseRange: 'single',
      issueKey: 'E2E-6',
      projectKeys: [],
      paths: [],
      ciTestsPassed: 'true',
      pollChecksSeconds: 0,
      dryRun: false,
      env: {
        GITHUB_REPOSITORY: 'acme/private-sandbox',
        GITHUB_SHA: 'sha-404',
      },
      fetchFn: mockFetch,
      sleepFn: async () => {},
      nowFn: () => new Date('2026-12-26T12:00:00.000Z'),
      logger: { info: () => {}, warn: (m) => warnings.push(m), error: () => {} },
    });

    expect(summary.issueKeys).toEqual(['E2E-6']);
    expect(warnings.some((w) => w.includes('HTTP 404') && w.includes('contents: read'))).toBe(true);
    expect(warnings.some((w) => w.includes('HTTP 404') && w.includes('pull-requests: read'))).toBe(true);
    expect(sentPayloads[0]!.admin_bypass_used).toBe(false);
  });

  it('does not flag admin_bypass_used on orphan COMMIT events before a PR exists', async () => {
    const sentPayloads: CiReceiptPayload[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === 'http://localhost:9999/webhook') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as CiReceiptPayload);
        return jsonRes({ status: 'accepted' }, 202);
      }
      if (url.includes('/commits/sha-wip/pulls')) {
        return jsonRes([]);
      }
      if (url.includes('/commits/sha-wip') && !url.includes('check-runs') && !url.includes('status')) {
        return jsonRes({
          sha: 'sha-wip',
          commit: { message: 'E2E-7: Follow-up commit after approval', author: { email: 'dev@acme.com' } },
        });
      }
      if (url.includes('/check-runs')) return jsonRes({ check_runs: [] });
      if (url.includes('/status')) return jsonRes({ state: 'pending', total_count: 0 });
      return jsonRes({}, 404);
    }) as unknown as typeof fetch;

    const summary = await runSendReceipt({
      provider: 'github',
      webhookUrl: 'http://localhost:9999/webhook',
      hmacSecret: 'secret-value-at-least-32-chars-long',
      eventType: 'COMMIT',
      environment: 'staging',
      releaseRange: 'single',
      projectKeys: [],
      paths: [],
      ciTestsPassed: 'auto',
      pollChecksSeconds: 0,
      dryRun: false,
      env: {
        GITHUB_REPOSITORY: 'acme/app',
        GITHUB_SHA: 'sha-wip',
        GITHUB_TOKEN: 'ghs_test',
      },
      fetchFn: mockFetch,
      sleepFn: async () => {},
      nowFn: () => new Date('2026-12-26T12:00:00.000Z'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    expect(summary.issueKeys).toEqual(['E2E-7']);
    expect(sentPayloads[0]!.event_type).toBe('COMMIT');
    expect(sentPayloads[0]!.admin_bypass_used).toBe(false);
  });

  it('recognizes broader GitLab CI test stage names such as unit-test and lint', async () => {
    const sentPayloads: CiReceiptPayload[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === 'http://localhost:9999/webhook') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as CiReceiptPayload);
        return jsonRes({ status: 'accepted' }, 202);
      }
      if (url.includes('/pipelines/99/jobs')) {
        return jsonRes([
          { name: 'jest', stage: 'unit-test', status: 'success' },
          { name: 'eslint', stage: 'lint', status: 'success' },
          { name: 'send_seldra_receipt', stage: 'deploy', status: 'running' },
        ]);
      }
      if (url.includes('/approvals')) {
        return jsonRes({ approved_by: [{ user: { id: 2, bot: false } }] });
      }
      if (url.includes('/repository/commits/') && url.includes('/merge_requests')) {
        return jsonRes([
          {
            iid: 5,
            title: 'E2E-8: GitLab CI test',
            source_branch: 'feat/E2E-8',
            web_url: 'https://example.test/gl/mr/5',
            state: 'merged',
            merged_at: '2026-12-26T11:00:00Z',
            author: { id: 1, bot: false },
          },
        ]);
      }
      if (url.includes('/approvals')) {
        return jsonRes({ approved_by: [{ user: { id: 2, bot: false } }] });
      }
      return jsonRes({}, 404);
    }) as unknown as typeof fetch;

    const summary = await runSendReceipt({
      provider: 'gitlab',
      webhookUrl: 'http://localhost:9999/webhook',
      hmacSecret: 'secret-value-at-least-32-chars-long',
      eventType: 'DEPLOY',
      environment: 'production',
      releaseRange: 'single',
      projectKeys: [],
      paths: [],
      ciTestsPassed: 'auto',
      pollChecksSeconds: 0,
      dryRun: false,
      env: {
        CI_API_V4_URL: 'http://gitlab.local/api/v4',
        CI_PROJECT_ID: '42',
        CI_PROJECT_PATH: 'acme/service',
        CI_PIPELINE_ID: '99',
        CI_COMMIT_SHA: 'gl-sha-1',
        CI_COMMIT_MESSAGE: 'E2E-8: GitLab CI test',
        GITLAB_READ_TOKEN: 'glpat-read',
      },
      fetchFn: mockFetch,
      nowFn: () => new Date('2026-12-26T12:00:00.000Z'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    expect(summary.issueKeys).toEqual(['E2E-8']);
    expect(sentPayloads[0]!.ci_tests_passed).toBe(true);
    expect(sentPayloads[0]!.pr_approver_count).toBe(1);
    expect(sentPayloads[0]!.admin_bypass_used).toBe(false);
  });

  it('distinguishes rejected GITLAB_READ_TOKEN (Reporter role / read_api hint) from unset token on HTTP 403', async () => {
    const warnings: string[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === 'http://localhost:9999/webhook') {
        return jsonRes({ status: 'accepted' }, 202);
      }
      return jsonRes({ message: '403 Forbidden' }, 403);
    }) as unknown as typeof fetch;

    await runSendReceipt({
      provider: 'gitlab',
      webhookUrl: 'http://localhost:9999/webhook',
      hmacSecret: 'secret-value-at-least-32-chars-long',
      eventType: 'DEPLOY',
      environment: 'production',
      releaseRange: 'single',
      projectKeys: [],
      paths: [],
      ciTestsPassed: 'true',
      pollChecksSeconds: 0,
      dryRun: false,
      env: {
        CI_API_V4_URL: 'http://gitlab.local/api/v4',
        CI_PROJECT_ID: '42',
        CI_PROJECT_PATH: 'acme/service',
        CI_COMMIT_SHA: 'abc123',
        CI_COMMIT_MESSAGE: 'CAB-77 deploy',
        GITLAB_READ_TOKEN: 'glpat-guest-role',
      },
      fetchFn: mockFetch,
      logger: { info: () => {}, warn: (m) => warnings.push(m), error: () => {} },
    });

    expect(warnings.some((w) => w.includes('Role = Reporter') && w.includes('Guest'))).toBe(true);
  });

  it('extracts Jira keys from GitHub branch ref on direct pushes and normalizes explicit --issue-key casing', async () => {
    const sentPayloads: CiReceiptPayload[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === 'http://localhost:9999/webhook') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as CiReceiptPayload);
        return jsonRes({ status: 'accepted' }, 202);
      }
      if (url.includes('/commits/sha-br/pulls')) return jsonRes([]);
      if (url.includes('/commits/sha-br') && !url.includes('check-runs') && !url.includes('status')) {
        return jsonRes({
          sha: 'sha-br',
          commit: { message: 'minor cleanup without key in subject', author: { email: 'dev@acme.com' } },
        });
      }
      if (url.includes('/check-runs')) return jsonRes({ check_runs: [] });
      if (url.includes('/status')) return jsonRes({ state: 'pending', total_count: 0 });
      return jsonRes({}, 404);
    }) as unknown as typeof fetch;

    const summary = await runSendReceipt({
      provider: 'github',
      webhookUrl: 'http://localhost:9999/webhook',
      hmacSecret: 'secret-value-at-least-32-chars-long',
      eventType: 'COMMIT',
      environment: 'staging',
      releaseRange: 'single',
      issueKey: 'pay-99',
      projectKeys: [],
      paths: [],
      ciTestsPassed: 'true',
      pollChecksSeconds: 0,
      dryRun: false,
      env: {
        GITHUB_REPOSITORY: 'acme/app',
        GITHUB_SHA: 'sha-br',
        GITHUB_REF_NAME: 'feat/PAY-42-branch-match',
        GITHUB_TOKEN: 'ghs_test',
      },
      fetchFn: mockFetch,
      sleepFn: async () => {},
      nowFn: () => new Date('2026-12-28T12:00:00.000Z'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    expect(summary.issueKeys).toEqual(['PAY-99', 'PAY-42']);
    expect(sentPayloads).toHaveLength(2);
  });
});
