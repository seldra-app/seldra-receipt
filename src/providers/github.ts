import { readFileSync } from 'node:fs';
import { hashAuthorEmail, toIsoUtc } from '../core/signing.js';
import type { ResolvedCommitEvidence, RunOptions } from '../core/types.js';

const ZERO_SHA = '0000000000000000000000000000000000000000';
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required']);

interface GhUser {
  login?: string;
  type?: string;
}

interface GhPullRequest {
  number: number;
  title?: string;
  body?: string | null;
  html_url?: string;
  merged_at?: string | null;
  user?: GhUser | null;
  head?: { ref?: string; sha?: string } | null;
}

interface GhReview {
  state?: string;
  commit_id?: string | null;
  user?: GhUser | null;
}

interface GhCommit {
  sha: string;
  commit?: {
    message?: string;
    author?: { email?: string; date?: string } | null;
    committer?: { date?: string } | null;
  };
  files?: Array<{ filename: string }>;
}

interface GhCheckRun {
  name?: string;
  status?: string;
  conclusion?: string | null;
}

interface GhEventPayload {
  before?: string;
  after?: string;
  deployment?: { sha?: string; environment?: string };
  deployment_status?: { state?: string; environment?: string };
}

interface ApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
}

function readGithubEvent(eventPath: string | undefined): GhEventPayload {
  if (!eventPath) return {};
  try {
    const raw = readFileSync(eventPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as GhEventPayload) : {};
  } catch {
    return {};
  }
}

export function countCommitPinnedApprovals(
  reviews: readonly GhReview[],
  prAuthorLogin: string | undefined,
  prHeadSha: string | undefined,
): number {
  const latestByUser = new Map<string, string>();
  for (const r of reviews) {
    const login = r.user?.login;
    if (!login || login === prAuthorLogin || r.user?.type === 'Bot') continue;
    const state = r.state ?? '';
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(state)) continue;
    // Ignore stale APPROVED reviews from older commits when head SHA is known
    if (state === 'APPROVED' && prHeadSha && r.commit_id && r.commit_id !== prHeadSha) {
      continue;
    }
    latestByUser.set(login, state);
  }
  let count = 0;
  for (const state of latestByUser.values()) {
    if (state === 'APPROVED') count += 1;
  }
  return count;
}

async function evaluateGithubChecksForSha(
  gh: <T>(path: string) => Promise<ApiResult<T>>,
  repo: string,
  sha: string,
  pollSeconds: number,
  sleepFn: (ms: number) => Promise<void>,
): Promise<{ determined: boolean; passed: boolean }> {
  const maxAttempts = pollSeconds > 0 ? Math.min(6, Math.max(1, Math.ceil(pollSeconds / 5))) : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const checksRes = await gh<{ check_runs?: GhCheckRun[] }>(
      `/repos/${repo}/commits/${sha}/check-runs?per_page=100`,
    );
    const runs = (checksRes.data?.check_runs ?? []).filter(
      (c) => !/seldra/i.test(c.name ?? ''),
    );

    if (runs.length > 0) {
      const hasFailed = runs.some((c) => FAILED_CONCLUSIONS.has(c.conclusion ?? ''));
      if (hasFailed) return { determined: true, passed: false };

      const stillRunning = runs.some(
        (c) => c.status === 'queued' || c.status === 'in_progress',
      );
      if (stillRunning && attempt < maxAttempts) {
        await sleepFn(5000);
        continue;
      }

      const hasPassed = runs.some((c) => c.conclusion === 'success');
      return { determined: true, passed: !stillRunning && hasPassed };
    }

    const statusRes = await gh<{ state?: string; total_count?: number }>(
      `/repos/${repo}/commits/${sha}/status`,
    );
    if (statusRes.ok && statusRes.data && (statusRes.data.total_count ?? 0) > 0) {
      if (statusRes.data.state === 'pending' && attempt < maxAttempts) {
        await sleepFn(5000);
        continue;
      }
      return { determined: true, passed: statusRes.data.state === 'success' };
    }

    return { determined: false, passed: false };
  }

  return { determined: false, passed: false };
}

export async function resolveGithubEvidence(options: RunOptions): Promise<ResolvedCommitEvidence[]> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchFn ?? fetch;
  const sleepImpl = options.sleepFn ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = options.nowFn ? options.nowFn() : new Date();
  const log = options.logger ?? console;

  const repo = options.repo || env.GITHUB_REPOSITORY || '';
  if (!repo) {
    throw new Error('GitHub repository name is required (GITHUB_REPOSITORY or --repo).');
  }

  const event = readGithubEvent(env.GITHUB_EVENT_PATH);
  const headSha = options.commitSha || event.deployment?.sha || env.GITHUB_SHA || '';
  if (!headSha) {
    throw new Error('Commit SHA is required (GITHUB_SHA, deployment.sha, or --commit-sha).');
  }

  const token =
    options.githubToken ||
    env.GITHUB_TOKEN ||
    env['INPUT_GITHUB-TOKEN'] ||
    env.INPUT_GITHUB_TOKEN ||
    '';
  const apiBase = (env.GITHUB_API_URL || 'https://' + 'api.github.com').replace(/\/+$/, '');

  const gh = async <T>(path: string): Promise<ApiResult<T>> => {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'seldra-receipt/1',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetchImpl(`${apiBase}${path}`, { headers });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    const data = (await res.json()) as T;
    return { ok: true, status: res.status, data };
  };

  // Determine commits to inspect (single vs batch/tag/promotion/PaaS range)
  const useRange = options.releaseRange === 'auto' || Boolean(options.fromRef);
  let commits: GhCommit[] = [];

  if (useRange) {
    let baseRef = options.fromRef?.trim() || '';

    if (!baseRef && event.before && event.before !== ZERO_SHA && event.before !== headSha) {
      baseRef = event.before;
    }

    if (!baseRef && env.GITHUB_REF?.startsWith('refs/tags/')) {
      const currentTag = env.GITHUB_REF.slice('refs/tags/'.length);
      const tagsRes = await gh<Array<{ name: string; commit?: { sha?: string } }>>(
        `/repos/${repo}/tags?per_page=30`,
      );
      const tags = tagsRes.data ?? [];
      const currentIdx = tags.findIndex(
        (t) => t.name === currentTag || t.commit?.sha === headSha,
      );
      const prevTag = currentIdx >= 0 ? tags[currentIdx + 1] : tags.find((t) => t.commit?.sha !== headSha);
      if (prevTag?.name) {
        baseRef = prevTag.name;
      }
    }

    if (!baseRef && event.deployment) {
      const envName = options.environment || event.deployment.environment || 'production';
      const depsRes = await gh<Array<{ sha?: string }>>(
        `/repos/${repo}/deployments?environment=${encodeURIComponent(envName)}&per_page=10`,
      );
      const prevDep = (depsRes.data ?? []).find((d) => d.sha && d.sha !== headSha);
      if (prevDep?.sha) {
        baseRef = prevDep.sha;
      }
    }

    if (baseRef) {
      const cmp = await gh<{ commits?: GhCommit[] }>(
        `/repos/${repo}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(headSha)}`,
      );
      if (cmp.ok && cmp.data?.commits && cmp.data.commits.length > 0) {
        commits = cmp.data.commits;
      } else {
        log.warn(`Unable to compare ${baseRef}...${headSha} (HTTP ${cmp.status}); falling back to single commit ${headSha}.`);
      }
    }
  }

  if (commits.length === 0) {
    const single = await gh<GhCommit>(`/repos/${repo}/commits/${headSha}`);
    if (!single.ok) {
      log.warn(
        `GitHub API returned HTTP ${single.status} reading commit ${headSha} in ${repo}. Ensure github-token is set and workflow permissions include "contents: read".`,
      );
    }
    commits = [single.data ?? { sha: headSha }];
  }

  // Group commits by originating PR so multi-commit PRs are inspected once
  const prGroups = new Map<number, { pr: GhPullRequest; commits: GhCommit[] }>();
  const orphanCommits: GhCommit[] = [];
  let warnedPullsAuth = false;

  for (const c of commits) {
    const pullsRes = await gh<GhPullRequest[]>(`/repos/${repo}/commits/${c.sha}/pulls`);
    if (!pullsRes.ok) {
      if (
        (pullsRes.status === 401 || pullsRes.status === 403 || pullsRes.status === 404) &&
        !warnedPullsAuth
      ) {
        warnedPullsAuth = true;
        log.warn(
          `GitHub API returned HTTP ${pullsRes.status} reading pull requests in ${repo}. Ensure workflow permissions include "contents: read" and "pull-requests: read".`,
        );
      }
      orphanCommits.push(c);
      continue;
    }

    const pulls = pullsRes.data ?? [];
    const pr = pulls.find((p) => p.merged_at) ?? pulls[0] ?? null;
    if (!pr) {
      orphanCommits.push(c);
      continue;
    }

    const existing = prGroups.get(pr.number);
    if (existing) {
      existing.commits.push(c);
    } else {
      prGroups.set(pr.number, { pr, commits: [c] });
    }
  }

  // Pre-compute CI check status on the release head SHA once if needed
  let releaseHeadChecks: { determined: boolean; passed: boolean } | null = null;
  const resolveCiStatus = async (targetSha: string, prHeadSha?: string): Promise<boolean> => {
    if (options.ciTestsPassed === 'true') return true;
    if (options.ciTestsPassed === 'false') return false;

    const direct = await evaluateGithubChecksForSha(
      gh,
      repo,
      targetSha,
      targetSha === headSha ? options.pollChecksSeconds : 0,
      sleepImpl,
    );
    if (direct.determined) return direct.passed;

    if (prHeadSha && prHeadSha !== targetSha) {
      const prChecks = await evaluateGithubChecksForSha(gh, repo, prHeadSha, 0, sleepImpl);
      if (prChecks.determined) return prChecks.passed;
    }

    if (targetSha !== headSha) {
      if (!releaseHeadChecks) {
        releaseHeadChecks = await evaluateGithubChecksForSha(
          gh,
          repo,
          headSha,
          options.pollChecksSeconds,
          sleepImpl,
        );
      }
      if (releaseHeadChecks.determined) return releaseHeadChecks.passed;
    }

    return false;
  };

  const results: ResolvedCommitEvidence[] = [];

  for (const { pr, commits: groupCommits } of prGroups.values()) {
    const latestCommit = groupCommits[groupCommits.length - 1]!;
    const reviewsRes = await gh<GhReview[]>(`/repos/${repo}/pulls/${pr.number}/reviews?per_page=100`);
    const prApproverCount = countCommitPinnedApprovals(
      reviewsRes.data ?? [],
      pr.user?.login,
      pr.head?.sha,
    );

    let changedFiles: string[] | undefined;
    if (options.paths.length > 0) {
      const filesRes = await gh<Array<{ filename: string }>>(
        `/repos/${repo}/pulls/${pr.number}/files?per_page=100`,
      );
      if (filesRes.ok && filesRes.data) {
        changedFiles = filesRes.data.map((f) => f.filename);
      }
    }

    const ciTestsPassed = await resolveCiStatus(latestCommit.sha, pr.head?.sha);
    const adminBypassUsed = pr.user?.type === 'Bot' && prApproverCount === 0;
    const authorEmail = groupCommits.find((c) => c.commit?.author?.email)?.commit?.author?.email;

    const eventTsUtc =
      options.eventType === 'PR_MERGED'
        ? toIsoUtc(pr.merged_at ?? latestCommit.commit?.committer?.date, now)
        : options.eventType === 'COMMIT'
          ? toIsoUtc(latestCommit.commit?.committer?.date ?? latestCommit.commit?.author?.date, now)
          : now.toISOString();

    results.push({
      commitSha: latestCommit.sha,
      repoName: repo,
      prUrl: pr.html_url ?? null,
      prAuthorEmailHash: hashAuthorEmail(authorEmail),
      prApproverCount,
      ciTestsPassed,
      adminBypassUsed,
      eventTsUtc,
      textSources: [
        options.issueKey ?? '',
        pr.title ?? '',
        pr.head?.ref ?? '',
        pr.body ?? '',
        ...groupCommits.map((c) => c.commit?.message ?? ''),
      ],
      changedFiles,
    });
  }

  for (const c of orphanCommits) {
    let commitDetail = c;
    if (options.paths.length > 0 && !c.files) {
      const detailRes = await gh<GhCommit>(`/repos/${repo}/commits/${c.sha}`);
      if (detailRes.ok && detailRes.data) {
        commitDetail = detailRes.data;
      }
    }

    const ciTestsPassed = await resolveCiStatus(c.sha);
    const eventTsUtc =
      options.eventType === 'COMMIT'
        ? toIsoUtc(commitDetail.commit?.committer?.date ?? commitDetail.commit?.author?.date, now)
        : now.toISOString();

    results.push({
      commitSha: c.sha,
      repoName: repo,
      prUrl: null,
      prAuthorEmailHash: hashAuthorEmail(commitDetail.commit?.author?.email),
      prApproverCount: 0,
      ciTestsPassed,
      // Only flag direct-push admin bypass on DEPLOY or PR_MERGED (never on feature-branch COMMIT / TEST_RUN or auth failure)
      adminBypassUsed:
        !warnedPullsAuth && (options.eventType === 'DEPLOY' || options.eventType === 'PR_MERGED'),
      eventTsUtc,
      textSources: [
        options.issueKey ?? '',
        env.GITHUB_REF_NAME ?? '',
        commitDetail.commit?.message ?? '',
      ],
      changedFiles: commitDetail.files?.map((f) => f.filename),
    });
  }

  return results;
}
