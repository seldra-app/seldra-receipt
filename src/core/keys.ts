const JIRA_KEY_REGEX = /\b([A-Za-z][A-Za-z0-9]{1,15}-\d+)\b/g;

/**
 * Common technical prefixes that look like Jira keys (e.g. SHA-256, UTF-8, ISO-27001, SOC-2)
 * and should be ignored unless explicitly listed in projectKeys allowlist.
 */
export const DEFAULT_KEY_DENYLIST: ReadonlySet<string> = new Set([
  'AES',
  'ANSI',
  'BASE',
  'CVE',
  'CWE',
  'DORA',
  'EC',
  'GDPR',
  'HIPAA',
  'HTTP',
  'HTTPS',
  'IEEE',
  'ISO',
  'MD',
  'NIST',
  'OWASP',
  'PCI',
  'RFC',
  'RSA',
  'SHA',
  'SOC',
  'SSL',
  'TLS',
  'UTF',
  'UUID',
  'WCAG',
]);

export const DEFAULT_MAX_KEYS_PER_RUN = 20;

export interface ExtractKeysOptions {
  projectKeys?: readonly string[];
  maxKeys?: number;
}

export function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Extracts all unique Jira issue keys across multiple text sources (manual override,
 * PR title, branch name, PR body, commit messages), filtering non-Jira standards/hashes
 * and enforcing an optional project-key allowlist.
 */
export function extractJiraKeys(
  sources: ReadonlyArray<string | null | undefined>,
  options: ExtractKeysOptions = {},
): string[] {
  const allowlist = new Set(
    (options.projectKeys ?? [])
      .map((k) => k.trim().toUpperCase())
      .filter((k) => k.length > 0),
  );
  const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS_PER_RUN;
  const found: string[] = [];
  const seen = new Set<string>();

  for (const src of sources) {
    if (!src) continue;
    JIRA_KEY_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = JIRA_KEY_REGEX.exec(src)) !== null) {
      const rawKey = match[1];
      if (!rawKey) continue;
      // Only match uppercase project prefixes to avoid lowercase kebab-case tokens like "node-22" or "v1-0"
      const dashIdx = rawKey.indexOf('-');
      const prefix = rawKey.slice(0, dashIdx);
      if (prefix !== prefix.toUpperCase()) {
        continue;
      }
      if (allowlist.size > 0) {
        if (!allowlist.has(prefix)) continue;
      } else if (DEFAULT_KEY_DENYLIST.has(prefix)) {
        continue;
      }
      if (!seen.has(rawKey)) {
        seen.add(rawKey);
        found.push(rawKey);
        if (found.length >= maxKeys) {
          return found;
        }
      }
    }
  }

  return found;
}
