import { matchesAnyPath } from './glob.js';
import { DEFAULT_MAX_KEYS_PER_RUN, extractJiraKeys } from './keys.js';
import { postSignedPayload } from './signing.js';
import type {
  CiPingPayload,
  CiReceiptPayload,
  ProviderName,
  ResolvedCommitEvidence,
  RunOptions,
  RunSummary,
} from './types.js';
import { resolveBitbucketEvidence } from '../providers/bitbucket.js';
import { resolveGenericEvidence } from '../providers/generic.js';
import { resolveGithubEvidence } from '../providers/github.js';
import { resolveGitlabEvidence } from '../providers/gitlab.js';

export function detectProvider(
  requested: ProviderName,
  env: Record<string, string | undefined>,
): Exclude<ProviderName, 'auto'> {
  if (requested !== 'auto') return requested;
  if (env.GITHUB_ACTIONS === 'true' || env.GITHUB_REPOSITORY) return 'github';
  if (env.GITLAB_CI === 'true' || env.CI_PROJECT_ID) return 'gitlab';
  if (env.BITBUCKET_BUILD_NUMBER || env.BITBUCKET_REPO_SLUG) return 'bitbucket';
  return 'generic';
}

function resolveRepoNameForPing(
  provider: Exclude<ProviderName, 'auto'>,
  options: RunOptions,
  env: Record<string, string | undefined>,
): string {
  if (options.repo) return options.repo;
  if (provider === 'github' && env.GITHUB_REPOSITORY) return env.GITHUB_REPOSITORY;
  if (provider === 'gitlab' && (env.CI_PROJECT_PATH || env.CI_PROJECT_ID)) {
    return env.CI_PROJECT_PATH || env.CI_PROJECT_ID!;
  }
  if (provider === 'bitbucket') {
    if (env.BITBUCKET_REPO_FULL_NAME) return env.BITBUCKET_REPO_FULL_NAME;
    if (env.BITBUCKET_WORKSPACE && env.BITBUCKET_REPO_SLUG) {
      return `${env.BITBUCKET_WORKSPACE}/${env.BITBUCKET_REPO_SLUG}`;
    }
  }
  return env.SELDRA_REPO || 'seldra-ping-check';
}

export async function runSendReceipt(options: RunOptions): Promise<RunSummary> {
  const env = options.env ?? process.env;
  const log = options.logger ?? console;
  const now = options.nowFn ? options.nowFn() : new Date();
  const provider = detectProvider(options.provider, env);

  if (!options.dryRun) {
    if (!options.webhookUrl) {
      log.warn('SELDRA_WEBHOOK_URL is not set; skipping Seldra receipt.');
      return {
        eventType: options.eventType,
        provider,
        receiptsSent: 0,
        issueKeys: [],
        skippedReason: 'MISSING_WEBHOOK_URL',
        payloads: [],
      };
    }
    if (!options.hmacSecret) {
      log.warn('SELDRA_HMAC_SECRET is not set; skipping Seldra receipt.');
      return {
        eventType: options.eventType,
        provider,
        receiptsSent: 0,
        issueKeys: [],
        skippedReason: 'MISSING_HMAC_SECRET',
        payloads: [],
      };
    }
  }

  // Zero-ledger connection verification PING
  if (options.eventType === 'PING') {
    const pingPayload: CiPingPayload = {
      event_type: 'PING',
      repo_name: resolveRepoNameForPing(provider, options, env),
      environment_name: options.environment || 'production',
      event_ts_utc: now.toISOString(),
    };
    await postSignedPayload({
      webhookUrl: options.webhookUrl,
      hmacSecret: options.hmacSecret || 'dry-run-secret',
      payload: pingPayload,
      dryRun: options.dryRun,
      fetchFn: options.fetchFn,
      nowFn: options.nowFn,
      sleepFn: options.sleepFn,
    });
    log.info(
      `Seldra PING verified for ${pingPayload.repo_name} (${pingPayload.environment_name})${options.dryRun ? ' [dry-run]' : ''}.`,
    );
    return {
      eventType: 'PING',
      provider,
      receiptsSent: 1,
      issueKeys: [],
      payloads: [pingPayload],
    };
  }

  let evidenceList: ResolvedCommitEvidence[];
  switch (provider) {
    case 'github':
      evidenceList = await resolveGithubEvidence(options);
      break;
    case 'gitlab':
      evidenceList = await resolveGitlabEvidence(options);
      break;
    case 'bitbucket':
      evidenceList = await resolveBitbucketEvidence(options);
      break;
    case 'generic':
      evidenceList = await resolveGenericEvidence(options);
      break;
  }

  const maxKeys = options.maxKeysPerRun ?? DEFAULT_MAX_KEYS_PER_RUN;
  const receiptByKey = new Map<string, CiReceiptPayload>();

  for (const ev of evidenceList) {
    if (!matchesAnyPath(ev.changedFiles, options.paths)) {
      continue;
    }

    const explicitKeySource = options.issueKey ? options.issueKey.trim().toUpperCase() : '';
    const keys = extractJiraKeys(
      explicitKeySource ? [explicitKeySource, ...ev.textSources] : ev.textSources,
      {
        projectKeys: options.projectKeys,
        maxKeys: maxKeys - receiptByKey.size,
      },
    );

    for (const issueKey of keys) {
      if (receiptByKey.size >= maxKeys) break;
      const candidate: CiReceiptPayload = {
        issue_key: issueKey,
        event_type: options.eventType,
        repo_name: ev.repoName,
        pr_url: ev.prUrl,
        commit_sha: ev.commitSha,
        pr_author_email_hash: ev.prAuthorEmailHash,
        pr_approver_count: ev.prApproverCount,
        ci_tests_passed: ev.ciTestsPassed,
        admin_bypass_used: ev.adminBypassUsed,
        environment_name: options.environment || 'production',
        event_ts_utc: ev.eventTsUtc,
      };

      const existing = receiptByKey.get(issueKey);
      if (!existing) {
        receiptByKey.set(issueKey, candidate);
      } else {
        // Merge multiple commits referencing the same ticket: preserve bypass flag and worst-case test result
        receiptByKey.set(issueKey, {
          ...candidate,
          pr_url: candidate.pr_url ?? existing.pr_url,
          pr_approver_count: Math.max(existing.pr_approver_count, candidate.pr_approver_count),
          ci_tests_passed: existing.ci_tests_passed && candidate.ci_tests_passed,
          admin_bypass_used: existing.admin_bypass_used || candidate.admin_bypass_used,
        });
      }
    }
  }

  if (receiptByKey.size === 0) {
    log.info(
      'No matching Jira issue keys found for this change; skipping Seldra receipt. Include an uppercase Jira key (e.g. PAY-42) in your PR/MR title, branch name, description, or commit message, or pass --issue-key.',
    );
    return {
      eventType: options.eventType,
      provider,
      receiptsSent: 0,
      issueKeys: [],
      skippedReason: 'NO_JIRA_KEYS_FOUND',
      payloads: [],
    };
  }

  const payloads = Array.from(receiptByKey.values());
  const sentKeys: string[] = [];

  for (const payload of payloads) {
    await postSignedPayload({
      webhookUrl: options.webhookUrl,
      hmacSecret: options.hmacSecret || 'dry-run-secret',
      payload,
      dryRun: options.dryRun,
      fetchFn: options.fetchFn,
      nowFn: options.nowFn,
      sleepFn: options.sleepFn,
    });
    sentKeys.push(payload.issue_key);
    log.info(
      `Seldra receipt accepted for ${payload.issue_key} (${payload.event_type}, ${payload.environment_name}, approvals=${payload.pr_approver_count}, ci=${payload.ci_tests_passed}, bypass=${payload.admin_bypass_used})${options.dryRun ? ' [dry-run]' : ''}.`,
    );
  }

  return {
    eventType: options.eventType,
    provider,
    receiptsSent: sentKeys.length,
    issueKeys: sentKeys,
    payloads,
  };
}
