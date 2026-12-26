export type CiEventType = 'COMMIT' | 'PR_MERGED' | 'TEST_RUN' | 'DEPLOY';
export type AllEventType = CiEventType | 'PING';
export type ProviderName = 'auto' | 'github' | 'gitlab' | 'bitbucket' | 'generic';
export type ReleaseRangeMode = 'single' | 'auto';
export type CiTestOverride = 'auto' | 'true' | 'false';

export interface CiReceiptPayload {
  issue_key: string;
  event_type: CiEventType;
  repo_name: string;
  pr_url: string | null;
  commit_sha: string;
  pr_author_email_hash: string | null;
  pr_approver_count: number;
  ci_tests_passed: boolean;
  admin_bypass_used: boolean;
  environment_name: string;
  event_ts_utc: string;
}

export interface CiPingPayload {
  event_type: 'PING';
  repo_name: string;
  environment_name: string;
  event_ts_utc: string;
}

export interface ResolvedCommitEvidence {
  commitSha: string;
  repoName: string;
  prUrl: string | null;
  prAuthorEmailHash: string | null;
  prApproverCount: number;
  ciTestsPassed: boolean;
  adminBypassUsed: boolean;
  eventTsUtc: string;
  textSources: string[];
  changedFiles?: string[];
}

export interface RunOptions {
  provider: ProviderName;
  webhookUrl: string;
  hmacSecret: string;
  eventType: AllEventType;
  environment: string;
  repo?: string;
  commitSha?: string;
  releaseRange: ReleaseRangeMode;
  fromRef?: string;
  projectKeys: string[];
  paths: string[];
  ciTestsPassed: CiTestOverride;
  issueKey?: string;
  githubToken?: string;
  pollChecksSeconds: number;
  dryRun: boolean;
  maxKeysPerRun?: number;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => Date;
  logger?: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
}

export interface RunSummary {
  eventType: AllEventType;
  provider: Exclude<ProviderName, 'auto'>;
  receiptsSent: number;
  issueKeys: string[];
  skippedReason?: string;
  payloads: Array<CiReceiptPayload | CiPingPayload>;
}
