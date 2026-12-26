import { hashAuthorEmail, toIsoUtc } from '../core/signing.js';
import type { ResolvedCommitEvidence, RunOptions } from '../core/types.js';

interface BbPullRequest {
  id: number;
  title?: string;
  description?: string;
  state?: string;
  source?: { branch?: { name?: string } };
  author?: { uuid?: string };
  links?: { html?: { href?: string } };
  participants?: Array<{ approved?: boolean; user?: { uuid?: string } }>;
}

interface BbCommit {
  hash: string;
  message?: string;
  date?: string;
  author?: { raw?: string };
}

function extractEmailFromGitAuthor(raw: string | undefined): string | null {
  if (!raw) return null;
  const match = raw.match(/<([^>]+)>/);
  return match?.[1] ?? null;
}

export async function resolveBitbucketEvidence(options: RunOptions): Promise<ResolvedCommitEvidence[]> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchFn ?? fetch;
  const now = options.nowFn ? options.nowFn() : new Date();
  const log = options.logger ?? console;

  const workspace = env.BITBUCKET_WORKSPACE || '';
  const slug = env.BITBUCKET_REPO_SLUG || '';
  const repoName = options.repo || env.BITBUCKET_REPO_FULL_NAME || `${workspace}/${slug}`;
  const headSha = options.commitSha || env.BITBUCKET_COMMIT || '';
  const token = env.BITBUCKET_READ_TOKEN || '';

  if (!workspace || !slug || !headSha) {
    throw new Error(
      'Bitbucket provider requires BITBUCKET_WORKSPACE, BITBUCKET_REPO_SLUG, and BITBUCKET_COMMIT.',
    );
  }

  if (!token) {
    log.warn(
      'BITBUCKET_READ_TOKEN is not set. Add a read-only Repository Access Token so Seldra can verify PR approvals, commit statuses, and bypasses.',
    );
  }

  const apiBase = 'https://' + 'api.bitbucket.org/2.0';
  const repoPath = `/repositories/${workspace}/${slug}`;
  let warnedAuth = !token;

  const bb = async <T>(path: string): Promise<{ ok: boolean; status: number; data: T | null }> => {
    if (!token) return { ok: false, status: 401, data: null };
    const res = await fetchImpl(`${apiBase}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      if ((res.status === 401 || res.status === 403) && !warnedAuth) {
        warnedAuth = true;
        log.warn(
          `Bitbucket API returned HTTP ${res.status} on ${path}. Verify BITBUCKET_READ_TOKEN has pullrequest and repository read scopes.`,
        );
      }
      return { ok: false, status: res.status, data: null };
    }
    return { ok: true, status: res.status, data: (await res.json()) as T };
  };

  let commits: BbCommit[] = [];
  if ((options.releaseRange === 'auto' || Boolean(options.fromRef)) && token) {
    const baseRef = options.fromRef?.trim() || '';
    if (baseRef) {
      const cmp = await bb<{ values?: BbCommit[] }>(
        `${repoPath}/commits?include=${encodeURIComponent(headSha)}&exclude=${encodeURIComponent(baseRef)}&pagelen=50`,
      );
      if (cmp.ok && cmp.data?.values && cmp.data.values.length > 0) {
        commits = cmp.data.values;
      }
    }
  }

  if (commits.length === 0) {
    const single = await bb<BbCommit>(`${repoPath}/commit/${headSha}`);
    commits = [
      single.data ?? {
        hash: headSha,
        message: env.COMMIT_MSG ?? '',
      },
    ];
  }

  const results: ResolvedCommitEvidence[] = [];

  for (const c of commits) {
    const prsRes = await bb<{ values?: BbPullRequest[] }>(`${repoPath}/commit/${c.hash}/pullrequests`);
    const prSummary =
      (prsRes.data?.values ?? []).find((p) => p.state === 'MERGED') ??
      prsRes.data?.values?.[0] ??
      null;
    const pr = prSummary
      ? (await bb<BbPullRequest>(`${repoPath}/pullrequests/${prSummary.id}`)).data
      : null;

    const authorUuid = pr?.author?.uuid;
    const approvers = (pr?.participants ?? []).filter(
      (p) => p.approved && p.user?.uuid && p.user.uuid !== authorUuid,
    );
    const prApproverCount = new Set(approvers.map((p) => p.user?.uuid)).size;

    let ciTestsPassed = options.ciTestsPassed === 'true';
    if (options.ciTestsPassed === 'auto') {
      const statusesRes = await bb<{ values?: Array<{ name?: string; state?: string }> }>(
        `${repoPath}/commit/${c.hash}/statuses`,
      );
      const statuses = (statusesRes.data?.values ?? []).filter((s) => !/seldra/i.test(s.name ?? ''));
      ciTestsPassed =
        statuses.length > 0 &&
        !statuses.some((s) => s.state === 'FAILED' || s.state === 'STOPPED') &&
        statuses.some((s) => s.state === 'SUCCESSFUL');
    }

    results.push({
      commitSha: c.hash,
      repoName,
      prUrl: pr?.links?.html?.href ?? null,
      prAuthorEmailHash: hashAuthorEmail(extractEmailFromGitAuthor(c.author?.raw)),
      prApproverCount,
      ciTestsPassed,
      adminBypassUsed:
        !warnedAuth && !pr && (options.eventType === 'DEPLOY' || options.eventType === 'PR_MERGED'),
      eventTsUtc: options.eventType === 'COMMIT' ? toIsoUtc(c.date, now) : now.toISOString(),
      textSources: [
        options.issueKey ?? '',
        pr?.title ?? '',
        pr?.source?.branch?.name ?? '',
        pr?.description ?? '',
        env.BITBUCKET_BRANCH ?? '',
        c.message ?? '',
      ],
    });
  }

  return results;
}
