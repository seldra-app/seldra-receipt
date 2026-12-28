#!/usr/bin/env node
"use strict";

// src/core/keys.ts
var JIRA_KEY_REGEX = /\b([A-Za-z][A-Za-z0-9]{1,15}-\d+)\b/g;
var DEFAULT_KEY_DENYLIST = /* @__PURE__ */ new Set([
  "AES",
  "ANSI",
  "BASE",
  "CVE",
  "CWE",
  "DORA",
  "EC",
  "GDPR",
  "HIPAA",
  "HTTP",
  "HTTPS",
  "IEEE",
  "ISO",
  "MD",
  "NIST",
  "OWASP",
  "PCI",
  "RFC",
  "RSA",
  "SHA",
  "SOC",
  "SSL",
  "TLS",
  "UTF",
  "UUID",
  "WCAG"
]);
var DEFAULT_MAX_KEYS_PER_RUN = 20;
function parseCsvList(raw) {
  if (!raw) return [];
  return raw.split(/[\s,]+/).map((s) => s.trim()).filter((s) => s.length > 0);
}
function extractJiraKeys(sources, options = {}) {
  const allowlist = new Set(
    (options.projectKeys ?? []).map((k) => k.trim().toUpperCase()).filter((k) => k.length > 0)
  );
  const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS_PER_RUN;
  const found = [];
  const seen = /* @__PURE__ */ new Set();
  for (const src of sources) {
    if (!src) continue;
    JIRA_KEY_REGEX.lastIndex = 0;
    let match;
    while ((match = JIRA_KEY_REGEX.exec(src)) !== null) {
      const rawKey = match[1];
      if (!rawKey) continue;
      const dashIdx = rawKey.indexOf("-");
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

// src/core/glob.ts
function globToRegExp(pattern) {
  const cleaned = pattern.trim().replace(/^\/+/, "").replace(/\\/g, "/");
  let regexStr = "^";
  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i];
    if (ch === "*") {
      if (cleaned[i + 1] === "*") {
        if (cleaned[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 3;
        } else {
          regexStr += ".*";
          i += 2;
        }
      } else {
        regexStr += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
      i += 1;
    } else {
      regexStr += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  regexStr += "$";
  return new RegExp(regexStr);
}
function matchesAnyPath(changedFiles, patterns) {
  const activePatterns = patterns.map((p) => p.trim()).filter((p) => p.length > 0);
  if (activePatterns.length === 0) return true;
  if (!changedFiles || changedFiles.length === 0) return true;
  const regexes = activePatterns.map(globToRegExp);
  return changedFiles.some((file) => {
    const normalized = file.replace(/^\/+/, "").replace(/\\/g, "/");
    return regexes.some((re) => re.test(normalized));
  });
}

// src/core/signing.ts
var import_node_crypto = require("node:crypto");
function signPayload(rawBody, secret, timestampUnixSeconds) {
  const digest = (0, import_node_crypto.createHmac)("sha256", secret).update(`${timestampUnixSeconds}.${rawBody}`, "utf8").digest("hex");
  return `v1=${digest}`;
}
function hashAuthorEmail(email) {
  if (!email) return null;
  const normalized = email.trim().toLowerCase();
  if (normalized.length === 0) return null;
  return (0, import_node_crypto.createHash)("sha256").update(normalized, "utf8").digest("hex");
}
function toIsoUtc(input, fallback) {
  if (input instanceof Date && !Number.isNaN(input.getTime())) {
    return input.toISOString();
  }
  if (typeof input === "number" && Number.isFinite(input)) {
    return new Date(input).toISOString();
  }
  if (typeof input === "string" && input.trim().length > 0) {
    const parsed = new Date(input.trim());
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return fallback.toISOString();
}
async function postSignedPayload(options) {
  const now = options.nowFn ? options.nowFn() : /* @__PURE__ */ new Date();
  const timestampSec = Math.floor(now.getTime() / 1e3);
  const rawBody = JSON.stringify(options.payload);
  const signature = signPayload(rawBody, options.hmacSecret, timestampSec);
  if (options.dryRun) {
    return { accepted: true, statusCode: 202, dryRun: true };
  }
  const fetchImpl = options.fetchFn ?? fetch;
  const sleepImpl = options.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let lastError = null;
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let retryDelayMs = 1e3 * attempt;
    try {
      const res = await fetchImpl(options.webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Audit-Timestamp": String(timestampSec),
          "X-Audit-Signature": signature,
          "User-Agent": "seldra-receipt/1"
        },
        body: rawBody
      });
      if (res.ok) {
        return { accepted: true, statusCode: res.status, dryRun: false };
      }
      if (res.status === 429) {
        const retryAfterRaw = res.headers?.get?.("retry-after") ?? "";
        const retryAfterSec = Number.parseFloat(retryAfterRaw);
        if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
          retryDelayMs = Math.min(15e3, Math.ceil(retryAfterSec * 1e3));
        } else {
          const resetRaw = res.headers?.get?.("x-ratelimit-reset") ?? "";
          const resetEpochSec = Number.parseFloat(resetRaw);
          if (Number.isFinite(resetEpochSec) && resetEpochSec > timestampSec) {
            retryDelayMs = Math.min(15e3, Math.max(1e3, Math.ceil((resetEpochSec - timestampSec) * 1e3)));
          }
        }
        lastError = new Error("Seldra webhook rate limited (HTTP 429)");
      } else if (res.status >= 400 && res.status < 500) {
        const errText = await res.text().catch(() => "");
        throw new Error(
          `Seldra webhook rejected payload with HTTP ${res.status}${errText ? `: ${errText.slice(0, 120)}` : ""}`
        );
      } else {
        lastError = new Error(`Seldra webhook returned HTTP ${res.status}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Seldra webhook rejected payload")) {
        throw err;
      }
      lastError = err instanceof Error ? err : new Error(String(err));
    }
    if (attempt < maxAttempts) {
      await sleepImpl(retryDelayMs);
    }
  }
  throw lastError ?? new Error("Failed to post signed payload to Seldra webhook");
}

// src/providers/bitbucket.ts
function extractEmailFromGitAuthor(raw) {
  if (!raw) return null;
  const match = raw.match(/<([^>]+)>/);
  return match?.[1] ?? null;
}
async function resolveBitbucketEvidence(options) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchFn ?? fetch;
  const now = options.nowFn ? options.nowFn() : /* @__PURE__ */ new Date();
  const log = options.logger ?? console;
  const workspace = env.BITBUCKET_WORKSPACE || "";
  const slug = env.BITBUCKET_REPO_SLUG || "";
  const repoName = options.repo || env.BITBUCKET_REPO_FULL_NAME || `${workspace}/${slug}`;
  const headSha = options.commitSha || env.BITBUCKET_COMMIT || "";
  const token = env.BITBUCKET_READ_TOKEN || "";
  if (!workspace || !slug || !headSha) {
    throw new Error(
      "Bitbucket provider requires BITBUCKET_WORKSPACE, BITBUCKET_REPO_SLUG, and BITBUCKET_COMMIT."
    );
  }
  if (!token) {
    log.warn(
      "BITBUCKET_READ_TOKEN is not set. Add a read-only Repository Access Token so Seldra can verify PR approvals, commit statuses, and bypasses."
    );
  }
  const apiBase = "https://api.bitbucket.org/2.0";
  const repoPath = `/repositories/${workspace}/${slug}`;
  let warnedAuth = !token;
  const bb = async (path) => {
    if (!token) return { ok: false, status: 401, data: null };
    const res = await fetchImpl(`${apiBase}${path}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) {
      if ((res.status === 401 || res.status === 403) && !warnedAuth) {
        warnedAuth = true;
        log.warn(
          `Bitbucket API returned HTTP ${res.status} on ${path}. Verify BITBUCKET_READ_TOKEN has pullrequest and repository read scopes.`
        );
      }
      return { ok: false, status: res.status, data: null };
    }
    return { ok: true, status: res.status, data: await res.json() };
  };
  let commits = [];
  if ((options.releaseRange === "auto" || Boolean(options.fromRef)) && token) {
    const baseRef = options.fromRef?.trim() || "";
    if (baseRef) {
      const cmp = await bb(
        `${repoPath}/commits?include=${encodeURIComponent(headSha)}&exclude=${encodeURIComponent(baseRef)}&pagelen=50`
      );
      if (cmp.ok && cmp.data?.values && cmp.data.values.length > 0) {
        commits = cmp.data.values;
      }
    }
  }
  if (commits.length === 0) {
    const single = await bb(`${repoPath}/commit/${headSha}`);
    commits = [
      single.data ?? {
        hash: headSha,
        message: env.COMMIT_MSG ?? ""
      }
    ];
  }
  const results = [];
  for (const c of commits) {
    const prsRes = await bb(`${repoPath}/commit/${c.hash}/pullrequests`);
    const prSummary = (prsRes.data?.values ?? []).find((p) => p.state === "MERGED") ?? prsRes.data?.values?.[0] ?? null;
    const pr = prSummary ? (await bb(`${repoPath}/pullrequests/${prSummary.id}`)).data : null;
    const authorUuid = pr?.author?.uuid;
    const approvers = (pr?.participants ?? []).filter(
      (p) => p.approved && p.user?.uuid && p.user.uuid !== authorUuid
    );
    const prApproverCount = new Set(approvers.map((p) => p.user?.uuid)).size;
    let ciTestsPassed = options.ciTestsPassed === "true";
    if (options.ciTestsPassed === "auto") {
      const statusesRes = await bb(
        `${repoPath}/commit/${c.hash}/statuses`
      );
      const statuses = (statusesRes.data?.values ?? []).filter((s) => !/seldra/i.test(s.name ?? ""));
      ciTestsPassed = statuses.length > 0 && !statuses.some((s) => s.state === "FAILED" || s.state === "STOPPED") && statuses.some((s) => s.state === "SUCCESSFUL");
    }
    results.push({
      commitSha: c.hash,
      repoName,
      prUrl: pr?.links?.html?.href ?? null,
      prAuthorEmailHash: hashAuthorEmail(extractEmailFromGitAuthor(c.author?.raw)),
      prApproverCount,
      ciTestsPassed,
      adminBypassUsed: !warnedAuth && !pr && (options.eventType === "DEPLOY" || options.eventType === "PR_MERGED"),
      eventTsUtc: options.eventType === "COMMIT" ? toIsoUtc(c.date, now) : now.toISOString(),
      textSources: [
        options.issueKey ?? "",
        pr?.title ?? "",
        pr?.source?.branch?.name ?? "",
        pr?.description ?? "",
        env.BITBUCKET_BRANCH ?? "",
        c.message ?? ""
      ]
    });
  }
  return results;
}

// src/providers/generic.ts
var import_node_child_process = require("node:child_process");
function runGit(args) {
  try {
    return (0, import_node_child_process.execFileSync)("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}
async function resolveGenericEvidence(options) {
  const env = options.env ?? process.env;
  const now = options.nowFn ? options.nowFn() : /* @__PURE__ */ new Date();
  const log = options.logger ?? console;
  const repoName = options.repo || env.SELDRA_REPO || env.GITHUB_REPOSITORY || env.CI_PROJECT_PATH || "unknown/repo";
  const headSha = options.commitSha || env.COMMIT_SHA || runGit(["rev-parse", "HEAD"]) || "";
  if (!headSha) {
    throw new Error("Generic provider requires --commit-sha (or a local git checkout).");
  }
  const parsedApprovers = Number.parseInt(env.SELDRA_PR_APPROVER_COUNT ?? "", 10);
  const prApproverCount = Number.isInteger(parsedApprovers) && parsedApprovers >= 0 ? parsedApprovers : 0;
  const prUrl = env.SELDRA_PR_URL?.trim() || null;
  const adminBypassUsed = env.SELDRA_ADMIN_BYPASS_USED === "true";
  if (options.ciTestsPassed === "auto") {
    log.warn(
      "Generic provider has no CI API; pass --ci-tests-passed true (after tests pass) to satisfy R4_TEST_PROOF."
    );
  }
  const ciTestsPassed = options.ciTestsPassed === "true";
  const useRange = options.releaseRange === "auto" || Boolean(options.fromRef);
  let logArgs = ["log", "-n", "1", headSha, "--pretty=format:%H%x1f%ae%x1f%cI%x1f%B%x1e"];
  if (useRange) {
    const baseRef = options.fromRef?.trim() || runGit(["describe", "--tags", "--abbrev=0", `${headSha}^`]) || "";
    if (baseRef) {
      logArgs = ["log", `${baseRef}..${headSha}`, "--pretty=format:%H%x1f%ae%x1f%cI%x1f%B%x1e"];
    }
  }
  const rawLog = runGit(logArgs);
  if (rawLog) {
    const entries = rawLog.split("").map((block) => block.trim()).filter((block) => block.length > 0);
    if (entries.length > 0) {
      return entries.map((entry) => {
        const [sha = headSha, email = "", dateIso = "", message = ""] = entry.split("");
        const filesRaw = options.paths.length > 0 ? runGit(["diff-tree", "--no-commit-id", "--name-only", "-r", sha]) : null;
        return {
          commitSha: sha,
          repoName,
          prUrl,
          prAuthorEmailHash: hashAuthorEmail(email),
          prApproverCount,
          ciTestsPassed,
          adminBypassUsed,
          eventTsUtc: options.eventType === "COMMIT" ? toIsoUtc(dateIso, now) : now.toISOString(),
          textSources: [options.issueKey ?? "", message],
          changedFiles: filesRaw ? filesRaw.split("\n").filter(Boolean) : void 0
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
      textSources: [options.issueKey ?? ""]
    }
  ];
}

// src/providers/github.ts
var import_node_fs = require("node:fs");
var ZERO_SHA = "0000000000000000000000000000000000000000";
var FAILED_CONCLUSIONS = /* @__PURE__ */ new Set(["failure", "timed_out", "cancelled", "action_required"]);
function readGithubEvent(eventPath) {
  if (!eventPath) return {};
  try {
    const raw = (0, import_node_fs.readFileSync)(eventPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}
function countCommitPinnedApprovals(reviews, prAuthorLogin, prHeadSha) {
  const latestByUser = /* @__PURE__ */ new Map();
  for (const r of reviews) {
    const login = r.user?.login;
    if (!login || login === prAuthorLogin || r.user?.type === "Bot") continue;
    const state = r.state ?? "";
    if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(state)) continue;
    if (state === "APPROVED" && prHeadSha && r.commit_id && r.commit_id !== prHeadSha) {
      continue;
    }
    latestByUser.set(login, state);
  }
  let count = 0;
  for (const state of latestByUser.values()) {
    if (state === "APPROVED") count += 1;
  }
  return count;
}
async function evaluateGithubChecksForSha(gh, repo, sha, pollSeconds, sleepFn) {
  const maxAttempts = pollSeconds > 0 ? Math.min(6, Math.max(1, Math.ceil(pollSeconds / 5))) : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const checksRes = await gh(
      `/repos/${repo}/commits/${sha}/check-runs?per_page=100`
    );
    const runs = (checksRes.data?.check_runs ?? []).filter(
      (c) => !/seldra/i.test(c.name ?? "")
    );
    if (runs.length > 0) {
      const hasFailed = runs.some((c) => FAILED_CONCLUSIONS.has(c.conclusion ?? ""));
      if (hasFailed) return { determined: true, passed: false };
      const stillRunning = runs.some(
        (c) => c.status === "queued" || c.status === "in_progress"
      );
      if (stillRunning && attempt < maxAttempts) {
        await sleepFn(5e3);
        continue;
      }
      const hasPassed = runs.some((c) => c.conclusion === "success");
      return { determined: true, passed: !stillRunning && hasPassed };
    }
    const statusRes = await gh(
      `/repos/${repo}/commits/${sha}/status`
    );
    if (statusRes.ok && statusRes.data && (statusRes.data.total_count ?? 0) > 0) {
      if (statusRes.data.state === "pending" && attempt < maxAttempts) {
        await sleepFn(5e3);
        continue;
      }
      return { determined: true, passed: statusRes.data.state === "success" };
    }
    return { determined: false, passed: false };
  }
  return { determined: false, passed: false };
}
async function resolveGithubEvidence(options) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchFn ?? fetch;
  const sleepImpl = options.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = options.nowFn ? options.nowFn() : /* @__PURE__ */ new Date();
  const log = options.logger ?? console;
  const repo = options.repo || env.GITHUB_REPOSITORY || "";
  if (!repo) {
    throw new Error("GitHub repository name is required (GITHUB_REPOSITORY or --repo).");
  }
  const event = readGithubEvent(env.GITHUB_EVENT_PATH);
  const headSha = options.commitSha || event.deployment?.sha || env.GITHUB_SHA || "";
  if (!headSha) {
    throw new Error("Commit SHA is required (GITHUB_SHA, deployment.sha, or --commit-sha).");
  }
  const token = options.githubToken || env.GITHUB_TOKEN || env["INPUT_GITHUB-TOKEN"] || env.INPUT_GITHUB_TOKEN || "";
  const apiBase = (env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  const gh = async (path) => {
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "seldra-receipt/1"
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetchImpl(`${apiBase}${path}`, { headers });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    const data = await res.json();
    return { ok: true, status: res.status, data };
  };
  const useRange = options.releaseRange === "auto" || Boolean(options.fromRef);
  let commits = [];
  if (useRange) {
    let baseRef = options.fromRef?.trim() || "";
    if (!baseRef && event.before && event.before !== ZERO_SHA && event.before !== headSha) {
      baseRef = event.before;
    }
    if (!baseRef && env.GITHUB_REF?.startsWith("refs/tags/")) {
      const currentTag = env.GITHUB_REF.slice("refs/tags/".length);
      const tagsRes = await gh(
        `/repos/${repo}/tags?per_page=30`
      );
      const tags = tagsRes.data ?? [];
      const currentIdx = tags.findIndex(
        (t) => t.name === currentTag || t.commit?.sha === headSha
      );
      const prevTag = currentIdx >= 0 ? tags[currentIdx + 1] : tags.find((t) => t.commit?.sha !== headSha);
      if (prevTag?.name) {
        baseRef = prevTag.name;
      }
    }
    if (!baseRef && event.deployment) {
      const envName = options.environment || event.deployment.environment || "production";
      const depsRes = await gh(
        `/repos/${repo}/deployments?environment=${encodeURIComponent(envName)}&per_page=10`
      );
      const prevDep = (depsRes.data ?? []).find((d) => d.sha && d.sha !== headSha);
      if (prevDep?.sha) {
        baseRef = prevDep.sha;
      }
    }
    if (baseRef) {
      const cmp = await gh(
        `/repos/${repo}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(headSha)}`
      );
      if (cmp.ok && cmp.data?.commits && cmp.data.commits.length > 0) {
        commits = cmp.data.commits;
      } else {
        log.warn(`Unable to compare ${baseRef}...${headSha} (HTTP ${cmp.status}); falling back to single commit ${headSha}.`);
      }
    }
  }
  if (commits.length === 0) {
    const single = await gh(`/repos/${repo}/commits/${headSha}`);
    if (!single.ok) {
      log.warn(
        `GitHub API returned HTTP ${single.status} reading commit ${headSha} in ${repo}. Ensure github-token is set and workflow permissions include "contents: read".`
      );
    }
    commits = [single.data ?? { sha: headSha }];
  }
  const prGroups = /* @__PURE__ */ new Map();
  const orphanCommits = [];
  let warnedPullsAuth = false;
  for (const c of commits) {
    const pullsRes = await gh(`/repos/${repo}/commits/${c.sha}/pulls`);
    if (!pullsRes.ok) {
      if ((pullsRes.status === 401 || pullsRes.status === 403 || pullsRes.status === 404) && !warnedPullsAuth) {
        warnedPullsAuth = true;
        log.warn(
          `GitHub API returned HTTP ${pullsRes.status} reading pull requests in ${repo}. Ensure workflow permissions include "contents: read" and "pull-requests: read".`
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
  let releaseHeadChecks = null;
  const resolveCiStatus = async (targetSha, prHeadSha) => {
    if (options.ciTestsPassed === "true") return true;
    if (options.ciTestsPassed === "false") return false;
    const direct = await evaluateGithubChecksForSha(
      gh,
      repo,
      targetSha,
      targetSha === headSha ? options.pollChecksSeconds : 0,
      sleepImpl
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
          sleepImpl
        );
      }
      if (releaseHeadChecks.determined) return releaseHeadChecks.passed;
    }
    return false;
  };
  const results = [];
  for (const { pr, commits: groupCommits } of prGroups.values()) {
    const latestCommit = groupCommits[groupCommits.length - 1];
    const reviewsRes = await gh(`/repos/${repo}/pulls/${pr.number}/reviews?per_page=100`);
    const prApproverCount = countCommitPinnedApprovals(
      reviewsRes.data ?? [],
      pr.user?.login,
      pr.head?.sha
    );
    let changedFiles;
    if (options.paths.length > 0) {
      const filesRes = await gh(
        `/repos/${repo}/pulls/${pr.number}/files?per_page=100`
      );
      if (filesRes.ok && filesRes.data) {
        changedFiles = filesRes.data.map((f) => f.filename);
      }
    }
    const ciTestsPassed = await resolveCiStatus(latestCommit.sha, pr.head?.sha);
    const adminBypassUsed = pr.user?.type === "Bot" && prApproverCount === 0;
    const authorEmail = groupCommits.find((c) => c.commit?.author?.email)?.commit?.author?.email;
    const eventTsUtc = options.eventType === "PR_MERGED" ? toIsoUtc(pr.merged_at ?? latestCommit.commit?.committer?.date, now) : options.eventType === "COMMIT" ? toIsoUtc(latestCommit.commit?.committer?.date ?? latestCommit.commit?.author?.date, now) : now.toISOString();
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
        options.issueKey ?? "",
        pr.title ?? "",
        pr.head?.ref ?? "",
        pr.body ?? "",
        ...groupCommits.map((c) => c.commit?.message ?? "")
      ],
      changedFiles
    });
  }
  for (const c of orphanCommits) {
    let commitDetail = c;
    if (options.paths.length > 0 && !c.files) {
      const detailRes = await gh(`/repos/${repo}/commits/${c.sha}`);
      if (detailRes.ok && detailRes.data) {
        commitDetail = detailRes.data;
      }
    }
    const ciTestsPassed = await resolveCiStatus(c.sha);
    const eventTsUtc = options.eventType === "COMMIT" ? toIsoUtc(commitDetail.commit?.committer?.date ?? commitDetail.commit?.author?.date, now) : now.toISOString();
    results.push({
      commitSha: c.sha,
      repoName: repo,
      prUrl: null,
      prAuthorEmailHash: hashAuthorEmail(commitDetail.commit?.author?.email),
      prApproverCount: 0,
      ciTestsPassed,
      // Only flag direct-push admin bypass on DEPLOY or PR_MERGED (never on feature-branch COMMIT / TEST_RUN or auth failure)
      adminBypassUsed: !warnedPullsAuth && (options.eventType === "DEPLOY" || options.eventType === "PR_MERGED"),
      eventTsUtc,
      textSources: [
        options.issueKey ?? "",
        env.GITHUB_REF_NAME ?? "",
        commitDetail.commit?.message ?? ""
      ],
      changedFiles: commitDetail.files?.map((f) => f.filename)
    });
  }
  return results;
}

// src/providers/gitlab.ts
var ZERO_SHA2 = "0000000000000000000000000000000000000000";
async function resolveGitlabEvidence(options) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchFn ?? fetch;
  const now = options.nowFn ? options.nowFn() : /* @__PURE__ */ new Date();
  const log = options.logger ?? console;
  const apiBase = (env.CI_API_V4_URL || "").replace(/\/+$/, "");
  const projectId = env.CI_PROJECT_ID || "";
  const repoName = options.repo || env.CI_PROJECT_PATH || projectId;
  const headSha = options.commitSha || env.CI_COMMIT_SHA || "";
  if (!apiBase || !projectId || !headSha) {
    throw new Error(
      "GitLab provider requires CI_API_V4_URL, CI_PROJECT_ID, and CI_COMMIT_SHA (or --commit-sha)."
    );
  }
  const readToken = env.GITLAB_READ_TOKEN || "";
  const jobToken = env.CI_JOB_TOKEN || "";
  const headers = readToken ? { "PRIVATE-TOKEN": readToken } : jobToken ? { "JOB-TOKEN": jobToken } : {};
  let warnedAuth = false;
  const gl = async (path) => {
    const res = await fetchImpl(`${apiBase}${path}`, { headers });
    if (!res.ok) {
      if ((res.status === 401 || res.status === 403) && !warnedAuth) {
        warnedAuth = true;
        if (!readToken) {
          log.warn(
            `GitLab API returned HTTP ${res.status} on ${path} using CI_JOB_TOKEN (GITLAB_READ_TOKEN is not set in this job). Add GITLAB_READ_TOKEN with read_api scope (and uncheck Protect variable if running on a non-protected branch).`
          );
        } else {
          log.warn(
            `GitLab API returned HTTP ${res.status} on ${path} with GITLAB_READ_TOKEN. Verify the token has read_api scope, Role = Reporter (not default Guest) for Project Access Tokens, and variable Type = Variable (not File).`
          );
        }
      }
      return { ok: false, status: res.status, data: null };
    }
    return { ok: true, status: res.status, data: await res.json() };
  };
  let ciTestsPassed = options.ciTestsPassed === "true";
  if (options.ciTestsPassed === "auto" && env.CI_PIPELINE_ID) {
    const jobsRes = await gl(`/projects/${projectId}/pipelines/${env.CI_PIPELINE_ID}/jobs?per_page=100`);
    const testJobs = (jobsRes.data ?? []).filter(
      (j) => !/seldra/i.test(j.name ?? "") && /(test|build|verify|check|lint|qa|ci)/i.test(j.stage ?? "")
    );
    ciTestsPassed = testJobs.length > 0 && testJobs.every((j) => j.status === "success");
  }
  const useRange = options.releaseRange === "auto" || Boolean(options.fromRef);
  let commits = [];
  if (useRange) {
    let baseRef = options.fromRef?.trim() || "";
    if (!baseRef && env.CI_COMMIT_BEFORE_SHA && env.CI_COMMIT_BEFORE_SHA !== ZERO_SHA2 && env.CI_COMMIT_BEFORE_SHA !== headSha) {
      baseRef = env.CI_COMMIT_BEFORE_SHA;
    }
    if (!baseRef && env.CI_COMMIT_TAG) {
      const tagsRes = await gl(
        `/projects/${projectId}/repository/tags?per_page=30`
      );
      const tags = tagsRes.data ?? [];
      const idx = tags.findIndex((t) => t.name === env.CI_COMMIT_TAG || t.commit?.id === headSha);
      const prev = idx >= 0 ? tags[idx + 1] : tags.find((t) => t.commit?.id !== headSha);
      if (prev?.name) baseRef = prev.name;
    }
    if (baseRef) {
      const cmp = await gl(
        `/projects/${projectId}/repository/compare?from=${encodeURIComponent(baseRef)}&to=${encodeURIComponent(headSha)}`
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
        message: env.CI_COMMIT_MESSAGE ?? "",
        author_email: env.GITLAB_USER_EMAIL,
        committed_date: env.CI_COMMIT_TIMESTAMP
      }
    ];
  }
  const mrGroups = /* @__PURE__ */ new Map();
  const orphanCommits = [];
  for (const c of commits) {
    const mrsRes = await gl(
      `/projects/${projectId}/repository/commits/${c.id}/merge_requests`
    );
    const mrs = mrsRes.data ?? [];
    const mr = mrs.find((m) => m.state === "merged") ?? mrs[0] ?? null;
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
  const results = [];
  for (const { mr, commits: groupCommits } of mrGroups.values()) {
    const latestCommit = groupCommits[groupCommits.length - 1];
    const apprRes = await gl(
      `/projects/${projectId}/merge_requests/${mr.iid}/approvals`
    );
    const approvers = (apprRes.data?.approved_by ?? []).map((a) => a.user).filter((u) => u && u.id !== mr.author?.id && !u.bot);
    const prApproverCount = new Set(approvers.map((u) => u?.id)).size;
    const eventTsUtc = options.eventType === "PR_MERGED" ? toIsoUtc(mr.merged_at ?? latestCommit.committed_date, now) : options.eventType === "COMMIT" ? toIsoUtc(latestCommit.committed_date, now) : now.toISOString();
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
        options.issueKey ?? "",
        mr.title ?? "",
        mr.source_branch ?? "",
        mr.description ?? "",
        env.CI_COMMIT_REF_NAME ?? "",
        ...groupCommits.map((c) => c.message ?? "")
      ]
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
      adminBypassUsed: !warnedAuth && (options.eventType === "DEPLOY" || options.eventType === "PR_MERGED"),
      eventTsUtc: options.eventType === "COMMIT" ? toIsoUtc(c.committed_date, now) : now.toISOString(),
      textSources: [
        options.issueKey ?? "",
        env.CI_COMMIT_REF_NAME ?? "",
        c.message ?? ""
      ]
    });
  }
  return results;
}

// src/core/runner.ts
function detectProvider(requested, env) {
  if (requested !== "auto") return requested;
  if (env.GITHUB_ACTIONS === "true" || env.GITHUB_REPOSITORY) return "github";
  if (env.GITLAB_CI === "true" || env.CI_PROJECT_ID) return "gitlab";
  if (env.BITBUCKET_BUILD_NUMBER || env.BITBUCKET_REPO_SLUG) return "bitbucket";
  return "generic";
}
function resolveRepoNameForPing(provider, options, env) {
  if (options.repo) return options.repo;
  if (provider === "github" && env.GITHUB_REPOSITORY) return env.GITHUB_REPOSITORY;
  if (provider === "gitlab" && (env.CI_PROJECT_PATH || env.CI_PROJECT_ID)) {
    return env.CI_PROJECT_PATH || env.CI_PROJECT_ID;
  }
  if (provider === "bitbucket") {
    if (env.BITBUCKET_REPO_FULL_NAME) return env.BITBUCKET_REPO_FULL_NAME;
    if (env.BITBUCKET_WORKSPACE && env.BITBUCKET_REPO_SLUG) {
      return `${env.BITBUCKET_WORKSPACE}/${env.BITBUCKET_REPO_SLUG}`;
    }
  }
  return env.SELDRA_REPO || "seldra-ping-check";
}
async function runSendReceipt(options) {
  const env = options.env ?? process.env;
  const log = options.logger ?? console;
  const now = options.nowFn ? options.nowFn() : /* @__PURE__ */ new Date();
  const provider = detectProvider(options.provider, env);
  if (!options.dryRun) {
    if (!options.webhookUrl) {
      log.warn("SELDRA_WEBHOOK_URL is not set; skipping Seldra receipt.");
      return {
        eventType: options.eventType,
        provider,
        receiptsSent: 0,
        issueKeys: [],
        skippedReason: "MISSING_WEBHOOK_URL",
        payloads: []
      };
    }
    if (!options.hmacSecret) {
      log.warn("SELDRA_HMAC_SECRET is not set; skipping Seldra receipt.");
      return {
        eventType: options.eventType,
        provider,
        receiptsSent: 0,
        issueKeys: [],
        skippedReason: "MISSING_HMAC_SECRET",
        payloads: []
      };
    }
  }
  if (options.eventType === "PING") {
    const pingPayload = {
      event_type: "PING",
      repo_name: resolveRepoNameForPing(provider, options, env),
      environment_name: options.environment || "production",
      event_ts_utc: now.toISOString()
    };
    await postSignedPayload({
      webhookUrl: options.webhookUrl,
      hmacSecret: options.hmacSecret || "dry-run-secret",
      payload: pingPayload,
      dryRun: options.dryRun,
      fetchFn: options.fetchFn,
      nowFn: options.nowFn,
      sleepFn: options.sleepFn
    });
    log.info(
      `Seldra PING verified for ${pingPayload.repo_name} (${pingPayload.environment_name})${options.dryRun ? " [dry-run]" : ""}.`
    );
    return {
      eventType: "PING",
      provider,
      receiptsSent: 1,
      issueKeys: [],
      payloads: [pingPayload]
    };
  }
  let evidenceList;
  switch (provider) {
    case "github":
      evidenceList = await resolveGithubEvidence(options);
      break;
    case "gitlab":
      evidenceList = await resolveGitlabEvidence(options);
      break;
    case "bitbucket":
      evidenceList = await resolveBitbucketEvidence(options);
      break;
    case "generic":
      evidenceList = await resolveGenericEvidence(options);
      break;
  }
  const maxKeys = options.maxKeysPerRun ?? DEFAULT_MAX_KEYS_PER_RUN;
  const receiptByKey = /* @__PURE__ */ new Map();
  for (const ev of evidenceList) {
    if (!matchesAnyPath(ev.changedFiles, options.paths)) {
      continue;
    }
    const explicitKeySource = options.issueKey ? options.issueKey.trim().toUpperCase() : "";
    const keys = extractJiraKeys(
      explicitKeySource ? [explicitKeySource, ...ev.textSources] : ev.textSources,
      {
        projectKeys: options.projectKeys,
        maxKeys: maxKeys - receiptByKey.size
      }
    );
    for (const issueKey of keys) {
      if (receiptByKey.size >= maxKeys) break;
      const candidate = {
        issue_key: issueKey,
        event_type: options.eventType,
        repo_name: ev.repoName,
        pr_url: ev.prUrl,
        commit_sha: ev.commitSha,
        pr_author_email_hash: ev.prAuthorEmailHash,
        pr_approver_count: ev.prApproverCount,
        ci_tests_passed: ev.ciTestsPassed,
        admin_bypass_used: ev.adminBypassUsed,
        environment_name: options.environment || "production",
        event_ts_utc: ev.eventTsUtc
      };
      const existing = receiptByKey.get(issueKey);
      if (!existing) {
        receiptByKey.set(issueKey, candidate);
      } else {
        receiptByKey.set(issueKey, {
          ...candidate,
          pr_url: candidate.pr_url ?? existing.pr_url,
          pr_approver_count: Math.max(existing.pr_approver_count, candidate.pr_approver_count),
          ci_tests_passed: existing.ci_tests_passed && candidate.ci_tests_passed,
          admin_bypass_used: existing.admin_bypass_used || candidate.admin_bypass_used
        });
      }
    }
  }
  if (receiptByKey.size === 0) {
    log.info(
      "No matching Jira issue keys found for this change; skipping Seldra receipt. Include an uppercase Jira key (e.g. PAY-42) in your PR/MR title, branch name, description, or commit message, or pass --issue-key."
    );
    return {
      eventType: options.eventType,
      provider,
      receiptsSent: 0,
      issueKeys: [],
      skippedReason: "NO_JIRA_KEYS_FOUND",
      payloads: []
    };
  }
  const payloads = Array.from(receiptByKey.values());
  const sentKeys = [];
  for (const payload of payloads) {
    await postSignedPayload({
      webhookUrl: options.webhookUrl,
      hmacSecret: options.hmacSecret || "dry-run-secret",
      payload,
      dryRun: options.dryRun,
      fetchFn: options.fetchFn,
      nowFn: options.nowFn,
      sleepFn: options.sleepFn
    });
    sentKeys.push(payload.issue_key);
    log.info(
      `Seldra receipt accepted for ${payload.issue_key} (${payload.event_type}, ${payload.environment_name}, approvals=${payload.pr_approver_count}, ci=${payload.ci_tests_passed}, bypass=${payload.admin_bypass_used})${options.dryRun ? " [dry-run]" : ""}.`
    );
  }
  return {
    eventType: options.eventType,
    provider,
    receiptsSent: sentKeys.length,
    issueKeys: sentKeys,
    payloads
  };
}

// src/cli.ts
function printHelp() {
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
function parseArgs(argv) {
  const opts = {
    provider: "auto",
    eventType: "DEPLOY",
    environment: process.env.ENVIRONMENT_NAME || "production",
    repo: void 0,
    commitSha: void 0,
    releaseRange: "single",
    fromRef: void 0,
    projectKeys: [],
    paths: [],
    ciTestsPassed: "auto",
    issueKey: void 0,
    pollChecksSeconds: 30,
    webhookUrl: process.env.SELDRA_WEBHOOK_URL || process.env.SELDRA_WEBTRIGGER_URL || process.env.AUDIT_WEBTRIGGER_URL || "",
    hmacSecret: process.env.SELDRA_HMAC_SECRET || process.env.AUDIT_HMAC_SECRET || "",
    dryRun: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    }
    if (arg === "--dry-run") {
      opts.dryRun = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === void 0) {
      throw new Error(`Missing value for flag ${arg}`);
    }
    i += 1;
    switch (arg) {
      case "--provider":
        opts.provider = next.toLowerCase();
        break;
      case "--event-type":
        opts.eventType = next.toUpperCase();
        break;
      case "--environment":
        opts.environment = next;
        break;
      case "--repo":
        opts.repo = next;
        break;
      case "--commit-sha":
        opts.commitSha = next;
        break;
      case "--release-range":
        opts.releaseRange = next.toLowerCase() === "auto" ? "auto" : "single";
        break;
      case "--from-ref":
        opts.fromRef = next;
        opts.releaseRange = "auto";
        break;
      case "--project-keys":
        opts.projectKeys = parseCsvList(next);
        break;
      case "--paths":
        opts.paths = parseCsvList(next);
        break;
      case "--ci-tests-passed":
        opts.ciTestsPassed = next.toLowerCase();
        break;
      case "--issue-key":
        opts.issueKey = next;
        break;
      case "--poll-checks-seconds":
        opts.pollChecksSeconds = Math.max(0, Number.parseInt(next, 10) || 0);
        break;
      case "--webhook-url":
        opts.webhookUrl = next;
        break;
      case "--hmac-secret":
        opts.hmacSecret = next;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}
async function main() {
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
