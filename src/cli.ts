import { parseCsvList } from './core/keys.js';
import { runSendReceipt } from './core/runner.js';
import type { AllEventType, CiTestOverride, ProviderName, ReleaseRangeMode } from './core/types.js';

function printHelp(): void {
  console.log(`Usage: seldra-receipt [options]

Options:
  --provider <auto|github|gitlab|bitbucket|generic>   CI provider (default: auto)
  --event-type <DEPLOY|PR_MERGED|COMMIT|TEST_RUN|PING> Event type (default: DEPLOY)
  --environment <name>                                Environment name (default: production)
  --repo <owner/repo>                                 Repository name override
  --commit-sha <sha>                                  Commit SHA override
  --release-range <single|auto>                       Commit range mode (default: single)
  --from-ref <ref>                                    Base tag/branch/SHA (implies --release-range auto)
  --project-keys <CAB,PAY>                            Optional Jira project key allowlist
  --paths <glob1,glob2>                               Optional monorepo path glob filter
  --ci-tests-passed <auto|true|false>                 CI test status override (default: auto)
  --issue-key <KEY>                                   Optional manual Jira issue key override
  --poll-checks-seconds <num>                         Max seconds to poll pending checks (default: 30)
  --webhook-url <url>                                 Override SELDRA_WEBHOOK_URL
  --hmac-secret <secret>                              Override SELDRA_HMAC_SECRET
  --dry-run                                           Print signed summary without sending HTTP requests
  -h, --help                                          Show this help message
`);
}

function parseArgs(argv: string[]) {
  const opts = {
    provider: 'auto' as ProviderName,
    eventType: 'DEPLOY' as AllEventType,
    environment: process.env.ENVIRONMENT_NAME || 'production',
    repo: undefined as string | undefined,
    commitSha: undefined as string | undefined,
    releaseRange: 'single' as ReleaseRangeMode,
    fromRef: undefined as string | undefined,
    projectKeys: [] as string[],
    paths: [] as string[],
    ciTestsPassed: 'auto' as CiTestOverride,
    issueKey: undefined as string | undefined,
    pollChecksSeconds: 30,
    webhookUrl:
      process.env.SELDRA_WEBHOOK_URL ||
      process.env.SELDRA_WEBTRIGGER_URL ||
      process.env.AUDIT_WEBTRIGGER_URL ||
      '',
    hmacSecret: process.env.SELDRA_HMAC_SECRET || process.env.AUDIT_HMAC_SECRET || '',
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    }
    if (arg === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined) {
      throw new Error(`Missing value for flag ${arg}`);
    }
    i += 1;
    switch (arg) {
      case '--provider':
        opts.provider = next.toLowerCase() as ProviderName;
        break;
      case '--event-type':
        opts.eventType = next.toUpperCase() as AllEventType;
        break;
      case '--environment':
        opts.environment = next;
        break;
      case '--repo':
        opts.repo = next;
        break;
      case '--commit-sha':
        opts.commitSha = next;
        break;
      case '--release-range':
        opts.releaseRange = next.toLowerCase() === 'auto' ? 'auto' : 'single';
        break;
      case '--from-ref':
        opts.fromRef = next;
        opts.releaseRange = 'auto';
        break;
      case '--project-keys':
        opts.projectKeys = parseCsvList(next);
        break;
      case '--paths':
        opts.paths = parseCsvList(next);
        break;
      case '--ci-tests-passed':
        opts.ciTestsPassed = next.toLowerCase() as CiTestOverride;
        break;
      case '--issue-key':
        opts.issueKey = next;
        break;
      case '--poll-checks-seconds':
        opts.pollChecksSeconds = Math.max(0, Number.parseInt(next, 10) || 0);
        break;
      case '--webhook-url':
        opts.webhookUrl = next;
        break;
      case '--hmac-secret':
        opts.hmacSecret = next;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const summary = await runSendReceipt(opts);
  if (opts.dryRun) {
    console.log(JSON.stringify(summary, null, 2));
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
