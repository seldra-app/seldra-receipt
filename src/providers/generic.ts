import { execFileSync } from 'node:child_process';
import { hashAuthorEmail, toIsoUtc } from '../core/signing.js';
import type { ResolvedCommitEvidence, RunOptions } from '../core/types.js';

function runGit(args: string[]): string | null {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

export async function resolveGenericEvidence(options: RunOptions): Promise<ResolvedCommitEvidence[]> {
  const env = options.env ?? process.env;
  const now = options.nowFn ? options.nowFn() : new Date();
  const log = options.logger ?? console;

  const repoName =
    options.repo ||
    env.SELDRA_REPO ||
    env.GITHUB_REPOSITORY ||
    env.CI_PROJECT_PATH ||
    'unknown/repo';

  const headSha = options.commitSha || env.COMMIT_SHA || runGit(['rev-parse', 'HEAD']) || '';
  if (!headSha) {
    throw new Error('Generic provider requires --commit-sha (or a local git checkout).');
  }

  const parsedApprovers = Number.parseInt(env.SELDRA_PR_APPROVER_COUNT ?? '', 10);
  const prApproverCount =
    Number.isInteger(parsedApprovers) && parsedApprovers >= 0 ? parsedApprovers : 0;
  const prUrl = env.SELDRA_PR_URL?.trim() || null;
  const adminBypassUsed = env.SELDRA_ADMIN_BYPASS_USED === 'true';

  if (options.ciTestsPassed === 'auto') {
    log.warn(
      'Generic provider has no CI API; pass --ci-tests-passed true (after tests pass) to satisfy R4_TEST_PROOF.',
    );
  }
  const ciTestsPassed = options.ciTestsPassed === 'true';

  const useRange = options.releaseRange === 'auto' || Boolean(options.fromRef);
  let logArgs: string[] = ['log', '-n', '1', headSha, '--pretty=format:%H%x1f%ae%x1f%cI%x1f%B%x1e'];
  if (useRange) {
    const baseRef =
      options.fromRef?.trim() ||
      runGit(['describe', '--tags', '--abbrev=0', `${headSha}^`]) ||
      '';
    if (baseRef) {
      logArgs = ['log', `${baseRef}..${headSha}`, '--pretty=format:%H%x1f%ae%x1f%cI%x1f%B%x1e'];
    }
  }

  const rawLog = runGit(logArgs);
  if (rawLog) {
    const entries = rawLog
      .split('\x1e')
      .map((block) => block.trim())
      .filter((block) => block.length > 0);

    if (entries.length > 0) {
      return entries.map((entry) => {
        const [sha = headSha, email = '', dateIso = '', message = ''] = entry.split('\x1f');
        const filesRaw =
          options.paths.length > 0
            ? runGit(['diff-tree', '--no-commit-id', '--name-only', '-r', sha])
            : null;
        return {
          commitSha: sha,
          repoName,
          prUrl,
          prAuthorEmailHash: hashAuthorEmail(email),
          prApproverCount,
          ciTestsPassed,
          adminBypassUsed,
          eventTsUtc: options.eventType === 'COMMIT' ? toIsoUtc(dateIso, now) : now.toISOString(),
          textSources: [options.issueKey ?? '', message],
          changedFiles: filesRaw ? filesRaw.split('\n').filter(Boolean) : undefined,
        };
      });
    }
  }

  return [
    {
      commitSha: headSha,
      repoName,
      prUrl,
      prAuthorEmailHash: null,
      prApproverCount,
      ciTestsPassed,
      adminBypassUsed,
      eventTsUtc: now.toISOString(),
      textSources: [options.issueKey ?? ''],
    },
  ];
}
