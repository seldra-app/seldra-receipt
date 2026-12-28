import { hashAuthorEmail, toIsoUtc } from '../core/signing.js';
import type { ResolvedCommitEvidence, RunOptions } from '../core/types.js';

const ZERO_SHA = '0000000000000000000000000000000000000000';

interface GlMergeRequest {
  iid: number;
  title?: string;
  description?: string | null;
  source_branch?: string;
  web_url?: string;
  state?: string;
  merged_at?: string | null;
  author?: { id?: number; bot?: boolean; email?: string } | null;
}

interface GlCommit {
  id: string;
  message?: string;
  author_email?: string;
  committed_date?: string;
}

interface GlApprovalResponse {
  approved_by?: Array<{ user?: { id?: number; bot?: boolean } }>;
}

interface GlJob {
  name?: string;
  stage?: string;
  status?: string;
}

export async function resolveGitlabEvidence(options: RunOptions): Promise<ResolvedCommitEvidence[]> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchFn ?? fetch;
  const now = options.nowFn ? options.nowFn() : new Date();
  const log = options.logger ?? console;

  const apiBase = (env.CI_API_V4_URL || '').replace(/\/+$/, '');
  const projectId = env.CI_PROJECT_ID || '';
  const repoName = options.repo || env.CI_PROJECT_PATH || projectId;
  const headSha = options.commitSha || env.CI_COMMIT_SHA || '';

  if (!apiBase || !projectId || !headSha) {
    throw new Error(
      'GitLab provider requires CI_API_V4_URL, CI_PROJECT_ID, and CI_COMMIT_SHA (or --commit-sha).',
    );
  }

  const readToken = env.GITLAB_READ_TOKEN || '';
  const jobToken = env.CI_JOB_TOKEN || '';
  const headers: Record<string, string> = readToken
    ? { 'PRIVATE-TOKEN': readToken }
    : jobToken
      ? { 'JOB-TOKEN': jobToken }
      : {};

  let warnedAuth = false;
  const gl = async <T>(path: string): Promise<{ ok: boolean; status: number; data: T | null }> => {
    const res = await fetchImpl(`${apiBase}${path}`, { headers });
    if (!res.ok) {
      if ((res.status === 401 || res.status === 403) && !warnedAuth) {
        warnedAuth = true;
        if (!readToken) {
          log.warn(
            `GitLab API returned HTTP ${res.status} on ${path} using CI_JOB_TOKEN (GITLAB_READ_TOKEN is not set in this job). Add GITLAB_READ_TOKEN with read_api scope (and uncheck Protect variable if running on a non-protected branch).`,
          );
        } else {
          log.warn(
            `GitLab API returned HTTP ${res.status} on ${path} with GITLAB_READ_TOKEN. Verify the token has read_api scope, Role = Reporter (not default Guest) for Project Access Tokens, and variable Type = Variable (not File).`,
          );
        }
      }
      return { ok: false, status: res.status, data: null };
    }
    return { ok: true, status: res.status, data: (await res.json()) as T };
  };

  // Determine pipeline test status once
  let ciTestsPassed = options.ciTestsPassed === 'true';
  if (options.ciTestsPassed === 'auto' && env.CI_PIPELINE_ID) {
    const jobsRes = await gl<GlJob[]>(`/projects/${projectId}/pipelines/${env.CI_PIPELINE_ID}/jobs?per_page=100`);
    const testJobs = (jobsRes.data ?? []).filter(
      (j) => !/seldra/i.test(j.name ?? '') && /(test|build|verify|check|lint|qa|ci)/i.test(j.stage ?? ''),
    );
    ciTestsPassed = testJobs.length > 0 && testJobs.every((j) => j.status === 'success');
  }

  const useRange = options.releaseRange === 'auto' || Boolean(options.fromRef);
  let commits: GlCommit[] = [];

  if (useRange) {
    let baseRef = options.fromRef?.trim() || '';
    if (!baseRef && env.CI_COMMIT_BEFORE_SHA && env.CI_COMMIT_BEFORE_SHA !== ZERO_SHA && env.CI_COMMIT_BEFORE_SHA !== headSha) {
      baseRef = env.CI_COMMIT_BEFORE_SHA;
    }
    if (!baseRef && env.CI_COMMIT_TAG) {
      const tagsRes = await gl<Array<{ name: string; commit?: { id?: string } }>>(
        `/projects/${projectId}/repository/tags?per_page=30`,
      );
      const tags = tagsRes.data ?? [];
      const idx = tags.findIndex((t) => t.name === env.CI_COMMIT_TAG || t.commit?.id === headSha);
      const prev = idx >= 0 ? tags[idx + 1] : tags.find((t) => t.commit?.id !== headSha);
      if (prev?.name) baseRef = prev.name;
    }

    if (baseRef) {
      const cmp = await gl<{ commits?: GlCommit[] }>(
        `/projects/${projectId}/repository/compare?from=${encodeURIComponent(baseRef)}&to=${encodeURIComponent(headSha)}`,
      );
      if (cmp.ok && cmp.data?.commits && cmp.data.commits.length > 0) {
        commits = cmp.data.commits;
      }
    }
  }

  if (commits.length === 0) {
    commits = [
      {
        id: headSha,
        message: env.CI_COMMIT_MESSAGE ?? '',
        author_email: env.GITLAB_USER_EMAIL,
        committed_date: env.CI_COMMIT_TIMESTAMP,
      },
    ];
  }

  const mrGroups = new Map<number, { mr: GlMergeRequest; commits: GlCommit[] }>();
  const orphanCommits: GlCommit[] = [];

  for (const c of commits) {
    const mrsRes = await gl<GlMergeRequest[]>(
      `/projects/${projectId}/repository/commits/${c.id}/merge_requests`,
    );
    const mrs = mrsRes.data ?? [];
    const mr = mrs.find((m) => m.state === 'merged') ?? mrs[0] ?? null;
    if (!mr) {
      orphanCommits.push(c);
      continue;
    }
    const existing = mrGroups.get(mr.iid);
    if (existing) {
      existing.commits.push(c);
    } else {
      mrGroups.set(mr.iid, { mr, commits: [c] });
    }
  }

  const results: ResolvedCommitEvidence[] = [];

  for (const { mr, commits: groupCommits } of mrGroups.values()) {
    const latestCommit = groupCommits[groupCommits.length - 1]!;
    const apprRes = await gl<GlApprovalResponse>(
      `/projects/${projectId}/merge_requests/${mr.iid}/approvals`,
    );
    const approvers = (apprRes.data?.approved_by ?? [])
      .map((a) => a.user)
      .filter((u) => u && u.id !== mr.author?.id && !u.bot);
    const prApproverCount = new Set(approvers.map((u) => u?.id)).size;

    const eventTsUtc =
      options.eventType === 'PR_MERGED'
        ? toIsoUtc(mr.merged_at ?? latestCommit.committed_date, now)
        : options.eventType === 'COMMIT'
          ? toIsoUtc(latestCommit.committed_date, now)
          : now.toISOString();

    results.push({
      commitSha: latestCommit.id,
      repoName,
      prUrl: mr.web_url ?? null,
      prAuthorEmailHash: hashAuthorEmail(latestCommit.author_email ?? mr.author?.email),
      prApproverCount,
      ciTestsPassed,
      adminBypassUsed: Boolean(mr.author?.bot) && prApproverCount === 0,
      eventTsUtc,
      textSources: [
        options.issueKey ?? '',
        mr.title ?? '',
        mr.source_branch ?? '',
        mr.description ?? '',
        env.CI_COMMIT_REF_NAME ?? '',
        ...groupCommits.map((c) => c.message ?? ''),
      ],
    });
  }

  for (const c of orphanCommits) {
    results.push({
      commitSha: c.id,
      repoName,
      prUrl: null,
      prAuthorEmailHash: hashAuthorEmail(c.author_email),
      prApproverCount: 0,
      ciTestsPassed,
      adminBypassUsed:
        !warnedAuth && (options.eventType === 'DEPLOY' || options.eventType === 'PR_MERGED'),
      eventTsUtc: options.eventType === 'COMMIT' ? toIsoUtc(c.committed_date, now) : now.toISOString(),
      textSources: [
        options.issueKey ?? '',
        env.CI_COMMIT_REF_NAME ?? '',
        c.message ?? '',
      ],
    });
  }

  return results;
}
