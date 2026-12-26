import { appendFileSync } from 'node:fs';
import { parseCsvList } from './core/keys.js';
import { runSendReceipt } from './core/runner.js';
import type { AllEventType, CiTestOverride, ReleaseRangeMode } from './core/types.js';

function getInput(name: string): string {
  const key = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  return (process.env[key] ?? '').trim();
}

function setOutput(name: string, value: string): void {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  appendFileSync(outputPath, `${name}=${value}\n`, 'utf8');
}

function parseEventType(raw: string): AllEventType {
  const upper = raw.toUpperCase();
  if (['DEPLOY', 'PR_MERGED', 'COMMIT', 'TEST_RUN', 'PING'].includes(upper)) {
    return upper as AllEventType;
  }
  throw new Error(`Invalid event-type "${raw}". Allowed: DEPLOY, PR_MERGED, COMMIT, TEST_RUN, PING.`);
}

function parseCiOverride(raw: string): CiTestOverride {
  const lower = raw.toLowerCase();
  if (lower === 'true' || lower === 'false' || lower === 'auto' || lower === '') {
    return (lower || 'auto') as CiTestOverride;
  }
  throw new Error(`Invalid ci-tests-passed "${raw}". Allowed: auto, true, false.`);
}

function parseReleaseRange(raw: string, fromRef: string): ReleaseRangeMode {
  if (fromRef) return 'auto';
  const lower = raw.toLowerCase();
  if (lower === 'auto') return 'auto';
  return 'single';
}

async function main(): Promise<void> {
  const webhookUrl =
    getInput('webhook-url') ||
    process.env.SELDRA_WEBHOOK_URL ||
    process.env.AUDIT_WEBTRIGGER_URL ||
    '';
  const hmacSecret =
    getInput('hmac-secret') ||
    process.env.SELDRA_HMAC_SECRET ||
    process.env.AUDIT_HMAC_SECRET ||
    '';

  const fromRef = getInput('from-ref');
  const pollRaw = getInput('poll-checks-seconds');
  const pollChecksSeconds = pollRaw ? Math.max(0, Number.parseInt(pollRaw, 10) || 0) : 30;

  const summary = await runSendReceipt({
    provider: 'github',
    webhookUrl,
    hmacSecret,
    eventType: parseEventType(getInput('event-type') || 'DEPLOY'),
    environment: getInput('environment') || 'production',
    commitSha: getInput('commit-sha') || undefined,
    releaseRange: parseReleaseRange(getInput('release-range'), fromRef),
    fromRef: fromRef || undefined,
    projectKeys: parseCsvList(getInput('project-keys')),
    paths: parseCsvList(getInput('paths')),
    ciTestsPassed: parseCiOverride(getInput('ci-tests-passed')),
    issueKey: getInput('issue-key') || undefined,
    githubToken: getInput('github-token') || undefined,
    pollChecksSeconds,
    dryRun: getInput('dry-run').toLowerCase() === 'true',
  });

  setOutput('receipts-sent', String(summary.receiptsSent));
  setOutput('issue-keys', summary.issueKeys.join(','));
}

main().catch((err) => {
  console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
