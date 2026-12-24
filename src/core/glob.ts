/**
 * Converts a simple monorepo path glob (supporting **, *, and ?) into a RegExp
 * without catastrophic backtracking.
 */
function globToRegExp(pattern: string): RegExp {
  const cleaned = pattern.trim().replace(/^\/+/, '').replace(/\\/g, '/');
  let regexStr = '^';
  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i]!;
    if (ch === '*') {
      if (cleaned[i + 1] === '*') {
        // Handle "**/"" or "**"
        if (cleaned[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
    } else {
      regexStr += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr);
}

export function matchesAnyPath(
  changedFiles: readonly string[] | undefined,
  patterns: readonly string[],
): boolean {
  const activePatterns = patterns.map((p) => p.trim()).filter((p) => p.length > 0);
  if (activePatterns.length === 0) return true;
  if (!changedFiles || changedFiles.length === 0) return true;

  const regexes = activePatterns.map(globToRegExp);
  return changedFiles.some((file) => {
    const normalized = file.replace(/^\/+/, '').replace(/\\/g, '/');
    return regexes.some((re) => re.test(normalized));
  });
}
