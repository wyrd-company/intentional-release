// Automated release-chain template updater for update-template.yml.
//
// Runs inside the adopter repository's GitHub Actions workflow with zero
// release, publish, or deploy secrets and zero repository build code.
// Splits preparation (probe/apply with read-only + issues:write GITHUB_TOKEN)
// from publication (push/PR with workflow-write credential) so the write
// credential is never minted or exposed unless a clean update is staged and
// verified.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TEMPLATE_SOURCE =
  "gh:wyrd-company/intentional-release#templates/release-chain";
export const SOURCE_REPOSITORY = "wyrd-company/intentional-release";
export const TAG_PREFIX = "release-chain@";
export const UPDATE_BRANCH = "intentional-release/template-update";
export const TRACKING_LABEL = "template-update";
export const SERVICE_ORIGIN = "https://release.intentional.foo";
export const DEFAULT_COOLDOWN_SECONDS = 86_400;

const STABLE_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PR_MARKER_RE =
  /<!--\s*intentional-release:template-update\s+version=([^\s]+)\s+commit=([0-9a-f]{40})\s+base_record_sha256=([0-9a-f]{64})(?:\s+head_sha=([0-9a-f]{40}))?\s*-->/;
const COMMIT_TRAILER_RE =
  /^Intentional-Release-Template-Update:\s+version=([^\s]+)\s+commit=([0-9a-f]{40})\s+base_record_sha256=([0-9a-f]{64})\s*$/m;
const UPDATER_AUTHOR_EMAIL =
  "intentional-release[bot]@users.noreply.github.com";
const ISSUE_MARKER = "<!-- intentional-release:template-update-tracking -->";
const ALLOWED_MERGE_ACTIONS = new Set([
  "added",
  "updated",
  "merged",
  "deleted",
]);

export function parseSemver(version) {
  const match = STABLE_SEMVER_RE.exec(String(version ?? "").trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new Error(`Invalid semver comparison: ${a} vs ${b}`);
  }
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export function sha256Hex(bufferOrString) {
  return createHash("sha256").update(bufferOrString).digest("hex");
}

export function buildFormalTemplate(targetCommit) {
  if (!/^[0-9a-f]{40}$/.test(targetCommit)) {
    throw new Error(`Invalid 40-hex target commit SHA: ${targetCommit}`);
  }
  return `gh:${SOURCE_REPOSITORY}@${targetCommit}#templates/release-chain`;
}

export function buildPrMarker({
  version,
  commit,
  baseRecordSha256,
  headSha = null,
}) {
  const headPart =
    headSha && /^[0-9a-f]{40}$/.test(headSha) ? ` head_sha=${headSha}` : "";
  return `<!-- intentional-release:template-update version=${version} commit=${commit} base_record_sha256=${baseRecordSha256}${headPart} -->`;
}

export function parsePrMarker(body) {
  const match = PR_MARKER_RE.exec(String(body ?? ""));
  if (!match) return null;
  return {
    version: match[1],
    commit: match[2],
    baseRecordSha256: match[3],
    headSha: match[4] ?? null,
  };
}

export function buildCommitTrailer({ version, commit, baseRecordSha256 }) {
  return `Intentional-Release-Template-Update: version=${version} commit=${commit} base_record_sha256=${baseRecordSha256}`;
}

export function parseCommitTrailer(message) {
  const match = COMMIT_TRAILER_RE.exec(String(message ?? ""));
  if (!match) return null;
  return {
    version: match[1],
    commit: match[2],
    baseRecordSha256: match[3],
  };
}

/**
 * Extracts the release-chain application entry from `.toha.json`.
 */
export function readTohaRecord(rawText) {
  const parsed = JSON.parse(rawText);
  const apps = Array.isArray(parsed?.applications) ? parsed.applications : [];
  const app = apps.find(
    (entry) => entry?.source === TEMPLATE_SOURCE && entry?.target === ".",
  );
  if (!app) {
    throw new Error(
      `No ${TEMPLATE_SOURCE} application targeting "." found in .toha.json`,
    );
  }
  const version =
    typeof app.template_version === "string"
      ? app.template_version
      : typeof app.version === "string"
        ? app.version
        : null;
  if (!version || !parseSemver(version)) {
    throw new Error(
      `Invalid or missing template_version in .toha.json: ${version}`,
    );
  }
  const commit =
    typeof app.resolved_revision === "string"
      ? app.resolved_revision
      : typeof app.commit === "string"
        ? app.commit
        : "";
  const answers =
    app.answers &&
    typeof app.answers === "object" &&
    !Array.isArray(app.answers)
      ? { ...app.answers }
      : {};
  return {
    installedVersion: version,
    commit,
    answers,
    recordSha256: sha256Hex(rawText),
  };
}

/**
 * Extracts ONLY candidate answers for keys newly added on the PR branch that
 * are absent from the current default branch's `.toha.json`, never overwriting
 * any key already present in default branch's `.toha.json`.
 */
export function extractAbsentKeySeeds(defaultAnswers, prAnswers) {
  const seeds = {};
  if (!prAnswers || typeof prAnswers !== "object") return seeds;
  const defaultKeys = new Set(Object.keys(defaultAnswers ?? {}));
  for (const [key, value] of Object.entries(prAnswers)) {
    if (!defaultKeys.has(key)) {
      seeds[key] = value;
    }
  }
  return seeds;
}

/**
 * Reconciles any existing branch/PR on `intentional-release/template-update`.
 *
 * Returns one of:
 * - { action: "proceed", candidateSeeds: Record<string, unknown>, existingPr, recoveredFrom? }
 * - { action: "skip", reason: "newer-pr" | "equal-pr-current", existingPr }
 * - { action: "refuse", reason: "non-updater-branch" | "uncorroborated-branch" | "human-commits-on-pr", existingPr? }
 */
export function reconcileRollingPr({
  branchExists,
  branchTipSha = null,
  branchTipCommit = null,
  openPr,
  latestClosedPr = null,
  prBranchTohaRecord,
  targetVersion,
  defaultRecordSha256,
  defaultAnswers,
}) {
  if (!branchExists && !openPr) {
    return { action: "proceed", candidateSeeds: {}, existingPr: null };
  }
  if (!openPr) {
    // Case 1: Leftover updater branch after its rolling PR was merged/closed
    // on a repository that keeps merged branches (GitHub's default).
    if (latestClosedPr && branchTipSha) {
      const closedMarker = parsePrMarker(latestClosedPr.body);
      if (
        closedMarker &&
        parseSemver(closedMarker.version) &&
        latestClosedPr.head?.sha === branchTipSha &&
        prBranchTohaRecord &&
        prBranchTohaRecord.installedVersion === closedMarker.version &&
        prBranchTohaRecord.commit === closedMarker.commit
      ) {
        return {
          action: "proceed",
          candidateSeeds: {},
          existingPr: null,
          recoveredFrom: "closed-updater-pr",
        };
      }
    }

    // Case 2: Prior updater push succeeded, then POST /pulls failed before a PR
    // was created. Recognize the updater's own commit trailer + bot author and
    // committer + corroborated .toha.json so retries recover automatically
    // without mistaking a maintainer's `git commit --amend` for a bot commit.
    if (branchTipCommit && prBranchTohaRecord) {
      const trailer = parseCommitTrailer(branchTipCommit.message);
      const authorEmail = branchTipCommit.author?.email ?? "";
      const committerEmail = branchTipCommit.committer?.email ?? "";
      if (
        trailer &&
        parseSemver(trailer.version) &&
        authorEmail === UPDATER_AUTHOR_EMAIL &&
        committerEmail === UPDATER_AUTHOR_EMAIL &&
        prBranchTohaRecord.installedVersion === trailer.version &&
        prBranchTohaRecord.commit === trailer.commit
      ) {
        return {
          action: "proceed",
          candidateSeeds: {},
          existingPr: null,
          recoveredFrom: "orphaned-updater-push",
        };
      }
    }

    return { action: "refuse", reason: "non-updater-branch" };
  }
  const marker = parsePrMarker(openPr.body);
  if (!marker || !parseSemver(marker.version)) {
    return { action: "refuse", reason: "non-updater-branch" };
  }

  // Check whether the branch tip itself is a corroborated updater commit
  // (for example, when a prior push succeeded and PATCH /pulls/<number> failed
  // before updating the PR title/body/marker). Require BOTH author and
  // committer to be the bot so `git commit --amend` by a maintainer is never
  // treated as an updater commit.
  const tipTrailer = branchTipCommit
    ? parseCommitTrailer(branchTipCommit.message)
    : null;
  const tipIsCorroboratedUpdaterCommit = Boolean(
    tipTrailer &&
      parseSemver(tipTrailer.version) &&
      (branchTipCommit?.author?.email ?? "") === UPDATER_AUTHOR_EMAIL &&
      (branchTipCommit?.committer?.email ?? "") === UPDATER_AUTHOR_EMAIL &&
      prBranchTohaRecord &&
      prBranchTohaRecord.installedVersion === tipTrailer.version &&
      prBranchTohaRecord.commit === tipTrailer.commit,
  );

  const effectiveVersion = tipIsCorroboratedUpdaterCommit
    ? tipTrailer.version
    : marker.version;
  const cmp = compareSemver(effectiveVersion, targetVersion);
  if (cmp > 0) {
    // Strictly newer open updater PR is protected unconditionally,
    // regardless of base_record_sha256 or branch record readability.
    return { action: "skip", reason: "newer-pr", existingPr: openPr };
  }

  const markerMatchesBranch = Boolean(
    prBranchTohaRecord &&
      prBranchTohaRecord.installedVersion === marker.version &&
      prBranchTohaRecord.commit === marker.commit,
  );
  const headMatchesMarker =
    !branchTipSha || !marker.headSha || branchTipSha === marker.headSha;

  // Recover cleanly when a prior updater push succeeded and PATCH /pulls/<n>
  // failed before updating the PR marker/title: the branch tip carries the
  // updater's corroborated trailer + bot author even though marker disagrees.
  if (
    tipIsCorroboratedUpdaterCommit &&
    (!markerMatchesBranch || !headMatchesMarker)
  ) {
    const candidateSeeds = extractAbsentKeySeeds(
      defaultAnswers,
      prBranchTohaRecord.answers,
    );
    return {
      action: "proceed",
      candidateSeeds,
      existingPr: openPr,
      recoveredFrom: "failed-pr-patch",
    };
  }

  // Positive corroboration is required before replacing or reading seeds from
  // an existing marked branch: `.toha.json` must be readable and match both
  // version and commit in the PR marker.
  if (!markerMatchesBranch) {
    return { action: "refuse", reason: "uncorroborated-branch" };
  }

  if (cmp === 0 && marker.baseRecordSha256 === defaultRecordSha256) {
    return { action: "skip", reason: "equal-pr-current", existingPr: openPr };
  }

  // Protect maintainer commits pushed on top of the open update PR: refuse to
  // force-push when the branch tip is no longer the updater's own commit.
  if (branchTipSha) {
    if (marker.headSha && branchTipSha !== marker.headSha) {
      return {
        action: "refuse",
        reason: "human-commits-on-pr",
        existingPr: openPr,
      };
    }
    if (!marker.headSha && branchTipCommit && !tipIsCorroboratedUpdaterCommit) {
      return {
        action: "refuse",
        reason: "human-commits-on-pr",
        existingPr: openPr,
      };
    }
  }

  const candidateSeeds = extractAbsentKeySeeds(
    defaultAnswers,
    prBranchTohaRecord.answers,
  );
  return { action: "proceed", candidateSeeds, existingPr: openPr };
}

/**
 * Peels an annotated tag (object.type === "tag") through Git Tags API until
 * object.type === "commit" (up to 4 hops, matching install/check-pin.sh).
 */
export async function peelReleaseTag(tagName, githubApiGet) {
  const ref = await githubApiGet(
    `/repos/${SOURCE_REPOSITORY}/git/ref/tags/${encodeURIComponent(tagName)}`,
  );
  let sha = ref?.object?.sha;
  let type = ref?.object?.type;
  for (let hop = 0; hop < 4 && type === "tag"; hop++) {
    const tagObj = await githubApiGet(
      `/repos/${SOURCE_REPOSITORY}/git/tags/${encodeURIComponent(sha)}`,
    );
    sha = tagObj?.object?.sha;
    type = tagObj?.object?.type;
  }
  if (type !== "commit" || !/^[0-9a-f]{40}$/.test(String(sha ?? ""))) {
    throw new Error(
      `Tag ${tagName} in ${SOURCE_REPOSITORY} did not peel to a commit SHA (got type=${type}, sha=${sha})`,
    );
  }
  return sha;
}

/**
 * Selects the latest eligible stable `release-chain@<semver>` release whose
 * published_at is older than the cooldown window (unless targetVersion is set).
 */
export function selectLatestRelease(
  releases,
  { nowMs = Date.now(), cooldownSeconds = DEFAULT_COOLDOWN_SECONDS } = {},
) {
  let best = null;
  for (const rel of releases) {
    if (!rel || rel.draft || rel.prerelease) continue;
    const tag = String(rel.tag_name ?? "");
    if (!tag.startsWith(TAG_PREFIX)) continue;
    const version = tag.slice(TAG_PREFIX.length);
    if (!parseSemver(version)) continue;
    const publishedMs = Date.parse(rel.published_at ?? "");
    if (!Number.isFinite(publishedMs)) continue;
    if (nowMs - publishedMs < cooldownSeconds * 1000) continue;
    if (!best || compareSemver(version, best.version) > 0) {
      best = { version, tagName: tag, htmlUrl: rel.html_url ?? "" };
    }
  }
  return best;
}

/**
 * Runs `toha apply <formalTemplate> . --update [--dry-run] --unanswered-only --answers <file>`.
 */
export function runToha({
  formalTemplate,
  answers = {},
  dryRun = true,
  cwd = process.cwd(),
  tohaBin = "toha",
}) {
  const dir = mkdtempSync(join(tmpdir(), "toha-update-"));
  const answersPath = join(dir, "answers.json");
  try {
    writeFileSync(
      answersPath,
      JSON.stringify({ template: formalTemplate, answers }),
      "utf8",
    );
    const args = [
      "apply",
      formalTemplate,
      ".",
      "--update",
      ...(dryRun ? ["--dry-run"] : []),
      "--unanswered-only",
      "--answers",
      answersPath,
    ];
    const result = spawnSync(tohaBin, args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) {
      throw new Error(`Failed to execute ${tohaBin}: ${result.error.message}`);
    }
    let json = null;
    const stdout = (result.stdout ?? "").trim();
    if (stdout) {
      try {
        json = JSON.parse(stdout);
      } catch {
        // Non-JSON output on unexpected error
      }
    }
    return {
      status: result.status ?? 1,
      stdout,
      stderr: (result.stderr ?? "").trim(),
      json,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Joins `merge.conflicted` path strings (or objects) against `merge.changes`
 * so each conflicted entry preserves its `{ path, conflict }` kind from the
 * Toha interview protocol.
 */
export function extractConflictedDetails(merge) {
  const rawConflicted = Array.isArray(merge?.conflicted)
    ? merge.conflicted
    : [];
  const changesByPath = new Map();
  if (Array.isArray(merge?.changes)) {
    for (const item of merge.changes) {
      if (item && typeof item.path === "string" && item.path) {
        changesByPath.set(item.path, item);
      }
    }
  }
  const seen = new Set();
  const details = [];
  for (const entry of rawConflicted) {
    const path = typeof entry === "string" ? entry : entry?.path;
    if (typeof path !== "string" || !path || seen.has(path)) continue;
    seen.add(path);
    const matched = changesByPath.get(path);
    const conflict =
      (typeof entry === "object" && entry?.conflict) ||
      matched?.conflict ||
      "content";
    details.push({ path, conflict });
  }
  if (Array.isArray(merge?.changes)) {
    for (const item of merge.changes) {
      if (
        item &&
        typeof item.path === "string" &&
        (item.action === "conflicted" || item.conflict) &&
        !seen.has(item.path)
      ) {
        seen.add(item.path);
        details.push({ path: item.path, conflict: item.conflict ?? "content" });
      }
    }
  }
  return details;
}

/**
 * Collects every allowed file path reported in Toha's `merge.changes`
 * (`added`, `updated`, `merged`, `deleted`) plus `.toha.json`.
 */
export function collectChangedPaths(mergeChanges) {
  const paths = new Set([".toha.json"]);
  if (Array.isArray(mergeChanges)) {
    for (const item of mergeChanges) {
      if (typeof item === "string" && item) {
        paths.add(item);
      } else if (item && typeof item.path === "string" && item.path) {
        const action = item.action ?? item.kind;
        if (!action || ALLOWED_MERGE_ACTIONS.has(action)) {
          paths.add(item.path);
        }
      }
    }
  } else if (mergeChanges && typeof mergeChanges === "object") {
    for (const key of ALLOWED_MERGE_ACTIONS) {
      const list = mergeChanges[key];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        const p = typeof entry === "string" ? entry : entry?.path;
        if (typeof p === "string" && p) paths.add(p);
      }
    }
  }
  return [...paths].sort();
}

export function formatChangesSummary(mergeChanges) {
  const lines = [];
  if (Array.isArray(mergeChanges)) {
    for (const item of mergeChanges) {
      const action = item?.action ?? item?.kind ?? "changed";
      const path = typeof item === "string" ? item : item?.path;
      if (path) lines.push(`- \`${path}\` (${action})`);
    }
  } else if (mergeChanges && typeof mergeChanges === "object") {
    for (const key of ALLOWED_MERGE_ACTIONS) {
      const list = mergeChanges[key];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        const p = typeof entry === "string" ? entry : entry?.path;
        if (p) lines.push(`- \`${p}\` (${key})`);
      }
    }
  }
  return lines.length > 0 ? lines.join("\n") : "- `.toha.json`";
}

export function formatPrBody({
  installedVersion,
  targetVersion,
  targetCommit,
  baseRecordSha256,
  headSha = null,
  mergeChanges,
  messages = [],
  answeredByLogin = null,
}) {
  const marker = buildPrMarker({
    version: targetVersion,
    commit: targetCommit,
    baseRecordSha256,
    headSha,
  });
  const releaseUrl = `https://github.com/${SOURCE_REPOSITORY}/releases/tag/${encodeURIComponent(`${TAG_PREFIX}${targetVersion}`)}`;
  const sections = [
    marker,
    "",
    `Updates the \`release-chain\` template from \`${installedVersion}\` to [\`${targetVersion}\`](${releaseUrl}) (\`${targetCommit}\`).`,
  ];
  if (answeredByLogin) {
    sections.push(
      "",
      `New interview questions answered by @${answeredByLogin} via the Intentional Release Interview UI.`,
    );
  }
  sections.push("", "### Changes", "", formatChangesSummary(mergeChanges));
  const renderedMessages = (Array.isArray(messages) ? messages : [])
    .map((msg) => (typeof msg === "string" ? msg : msg?.text))
    .filter(Boolean);
  if (renderedMessages.length > 0) {
    sections.push(
      "",
      "<details>",
      "<summary>Template setup and migration notes</summary>",
      "",
    );
    for (const text of renderedMessages) {
      sections.push(`- ${text}`);
    }
    sections.push("", "</details>");
  }
  return sections.join("\n");
}

export function buildLocalUpdateCommand(formalTemplate) {
  return `toha apply ${formalTemplate} . --update`;
}

export function writeStepSummary(
  markdown,
  summaryPath = process.env.GITHUB_STEP_SUMMARY,
) {
  if (!summaryPath) return;
  appendFileSync(summaryPath, `${markdown}\n\n`, "utf8");
}

function writeStepOutput(name, value, outputPath = process.env.GITHUB_OUTPUT) {
  if (!outputPath) return;
  appendFileSync(outputPath, `${name}=${value}\n`, "utf8");
}

async function requestOidcToken(audience = SERVICE_ORIGIN, fetchImpl = fetch) {
  const reqUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const reqToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!reqUrl || !reqToken) {
    throw new Error(
      "GitHub Actions OIDC environment variables are not available",
    );
  }
  const url = new URL(reqUrl);
  url.searchParams.set("audience", audience);
  const res = await fetchImpl(url.toString(), {
    headers: { authorization: `Bearer ${reqToken}` },
  });
  if (!res.ok) {
    throw new Error(`Failed to obtain GitHub OIDC token: HTTP ${res.status}`);
  }
  const data = await res.json();
  if (typeof data?.value !== "string" || !data.value) {
    throw new Error("GitHub OIDC endpoint returned no token value");
  }
  return data.value;
}

function createGitHubClient(token, fetchImpl = fetch) {
  const base = "https://api.github.com";
  const headers = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2026-03-10",
    "user-agent": "intentional-release-template-updater",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };

  async function request(path, { method = "GET", body } = {}) {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        ...headers,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        // leave null
      }
    }
    return { status: res.status, ok: res.ok, json, text };
  }

  return {
    request,
    async getJson(path) {
      const res = await request(path);
      if (!res.ok) {
        throw new Error(`GitHub API GET ${path} failed: HTTP ${res.status}`);
      }
      return res.json;
    },
  };
}

/**
 * Opens or updates the single tracking issue (using GITHUB_TOKEN issues: write),
 * degrading visibly to $GITHUB_STEP_SUMMARY when Issues are disabled (HTTP 410).
 */
export async function upsertTrackingIssue({
  repo,
  title,
  body,
  ghClient,
  summaryPath = process.env.GITHUB_STEP_SUMMARY,
}) {
  const markedBody = `${ISSUE_MARKER}\n\n${body}`;
  const listRes = await ghClient.request(
    `/repos/${repo}/issues?state=open&labels=${encodeURIComponent(TRACKING_LABEL)}&per_page=20`,
  );
  if (listRes.status === 410 || listRes.status === 404) {
    writeStepSummary(`## ${title}\n\n${body}`, summaryPath);
    return { issueUrl: null, fallback: "step-summary" };
  }
  const openIssues = Array.isArray(listRes.json) ? listRes.json : [];
  const existing = openIssues.find(
    (issue) =>
      !issue.pull_request &&
      typeof issue.body === "string" &&
      issue.body.includes(ISSUE_MARKER),
  );

  if (existing) {
    const patchRes = await ghClient.request(
      `/repos/${repo}/issues/${existing.number}`,
      {
        method: "PATCH",
        body: { title, body: markedBody },
      },
    );
    if (patchRes.ok) {
      return {
        issueUrl: patchRes.json?.html_url ?? existing.html_url,
        fallback: null,
      };
    }
    writeStepSummary(`## ${title}\n\n${body}`, summaryPath);
    return { issueUrl: null, fallback: "step-summary" };
  }

  await ghClient.request(`/repos/${repo}/labels`, {
    method: "POST",
    body: {
      name: TRACKING_LABEL,
      color: "0e8a16",
      description: "Automated release-chain template update notices",
    },
  });

  const createRes = await ghClient.request(`/repos/${repo}/issues`, {
    method: "POST",
    body: { title, body: markedBody, labels: [TRACKING_LABEL] },
  });
  if (createRes.ok) {
    return { issueUrl: createRes.json?.html_url ?? null, fallback: null };
  }
  writeStepSummary(`## ${title}\n\n${body}`, summaryPath);
  return { issueUrl: null, fallback: "step-summary" };
}

export async function closeTrackingIssue({ repo, ghClient }) {
  const listRes = await ghClient.request(
    `/repos/${repo}/issues?state=open&labels=${encodeURIComponent(TRACKING_LABEL)}&per_page=20`,
  );
  if (!listRes.ok || !Array.isArray(listRes.json)) return;
  for (const issue of listRes.json) {
    if (
      !issue.pull_request &&
      typeof issue.body === "string" &&
      issue.body.includes(ISSUE_MARKER)
    ) {
      await ghClient.request(`/repos/${repo}/issues/${issue.number}`, {
        method: "PATCH",
        body: { state: "closed" },
      });
    }
  }
}

export async function postServiceWithRetry(
  url,
  body,
  {
    getOidcToken,
    fetchImpl = fetch,
    maxAttempts = 3,
    baseDelayMs = 1500,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  },
) {
  let lastRes = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const token = await getOidcToken();
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => null);
      lastRes = { status: res.status, ok: res.ok, json };
      if (res.status !== 503 || attempt === maxAttempts) {
        return lastRes;
      }
    } catch (error) {
      lastRes = { status: 0, ok: false, error: error.message };
      if (attempt === maxAttempts) return lastRes;
    }
    await sleep(baseDelayMs * attempt);
  }
  return lastRes;
}

async function reportCompletionOrThrow({
  serviceOrigin,
  sessionId,
  payload,
  getOidcToken,
  fetchImpl,
  summaryPath,
  summaryContext,
}) {
  const res = await postServiceWithRetry(
    `${serviceOrigin}/v1/template-updates/sessions/${encodeURIComponent(sessionId)}/complete`,
    payload,
    { getOidcToken, fetchImpl },
  );
  if (!res?.ok) {
    const detail = `HTTP ${res?.status ?? 0}${res?.json?.error ? ` ${res.json.error}` : res?.error ? ` ${res.error}` : ""}`;
    writeStepSummary(
      [
        "## Failed to acknowledge template update completion with release.intentional.foo",
        "",
        `Status: \`${payload.status}\` (${detail}).`,
        ...(summaryContext ? ["", summaryContext] : []),
      ].join("\n"),
      summaryPath,
    );
    throw new Error(
      `Failed to report session ${sessionId} completion (${payload.status}): ${detail}`,
    );
  }
  return res;
}

export function formatQuestionsIssueBody({
  installedVersion,
  targetVersion,
  formalTemplate,
  schema,
  interviewUrl = null,
  fallbackReason = null,
}) {
  const lines = [
    `A new \`release-chain\` template version (\`${targetVersion}\`, currently on \`${installedVersion}\`) requires answers to new or changed interview questions.`,
    "",
  ];
  if (interviewUrl) {
    lines.push(
      `Answer the new questions in the Interview UI: ${interviewUrl}`,
      "",
    );
  } else if (fallbackReason) {
    lines.push(`> Note: ${fallbackReason}`, "");
  }
  const props = schema?.properties ?? {};
  const entries = Object.entries(props);
  if (entries.length > 0) {
    lines.push("### Pending questions", "");
    for (const [id, prop] of entries) {
      const title = typeof prop?.title === "string" ? prop.title : id;
      lines.push(`- \`${id}\`: ${title}`);
    }
    lines.push("");
  }
  lines.push(
    "### Local CLI fallback",
    "",
    "```bash",
    buildLocalUpdateCommand(formalTemplate),
    "```",
  );
  return lines.join("\n");
}

export function formatConflictIssueBody({
  installedVersion,
  targetVersion,
  formalTemplate,
  conflictedFiles = [],
}) {
  const lines = [
    `Automated update of \`release-chain\` from \`${installedVersion}\` to \`${targetVersion}\` encountered merge conflicts. No conflict markers were committed or pushed.`,
    "",
    "### Conflicted files",
    "",
  ];
  for (const item of conflictedFiles) {
    const path = typeof item === "string" ? item : item?.path;
    const kind =
      typeof item === "object" && item?.conflict ? ` (${item.conflict})` : "";
    if (path) lines.push(`- \`${path}\`${kind}`);
  }
  lines.push(
    "",
    "### Resolve locally",
    "",
    "```bash",
    buildLocalUpdateCommand(formalTemplate),
    "```",
  );
  return lines.join("\n");
}

function git(args, { cwd = process.cwd(), env = process.env } = {}) {
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function gitRaw(args, { cwd = process.cwd(), env = process.env } = {}) {
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Stages `changedPaths` literally and verifies BOTH:
 * 1. The Git index (`git diff --cached --name-only -z --no-renames`) contains
 *    no path outside `changedPaths` (catching pre-staged or unexpected paths).
 * 2. The worktree has zero unstaged or untracked files.
 */
export function stageAndVerifyChanges(
  changedPaths,
  { cwd = process.cwd() } = {},
) {
  const allowed = new Set(changedPaths);

  // Toha may already have removed deleted paths from the Git index (e.g. via
  // git rm). Collect already-staged deletions so `git add -A` does not fail on
  // missing pathspecs, then verify the full index against `allowed` below.
  const preStatusRaw = gitRaw(
    [
      "--literal-pathspecs",
      "diff",
      "--cached",
      "--name-status",
      "-z",
      "--no-renames",
    ],
    { cwd },
  );
  const preTokens = preStatusRaw.split("\0");
  const alreadyDeleted = new Set();
  for (let i = 0; i + 1 < preTokens.length; i += 2) {
    const st = preTokens[i];
    const p = preTokens[i + 1];
    if (st === "D" && p) alreadyDeleted.add(p);
  }

  const pathsToAdd = changedPaths.filter((p) => !alreadyDeleted.has(p));
  if (pathsToAdd.length > 0) {
    git(["--literal-pathspecs", "add", "-A", "--", ...pathsToAdd], { cwd });
  }

  const cachedRaw = gitRaw(
    [
      "--literal-pathspecs",
      "diff",
      "--cached",
      "--name-only",
      "-z",
      "--no-renames",
    ],
    { cwd },
  );
  const stagedPaths = cachedRaw.split("\0").filter(Boolean);
  const stagedSet = new Set(stagedPaths);
  const unexpectedStaged = stagedPaths.filter((p) => !allowed.has(p));
  if (unexpectedStaged.length > 0) {
    throw new Error(
      `Unexpected staged files outside merge.changes + .toha.json: ${unexpectedStaged.join(", ")}`,
    );
  }
  const missingStaged = [...allowed].filter((p) => !stagedSet.has(p));
  if (missingStaged.length > 0) {
    throw new Error(
      `Reported merge.changes paths missing from Git index: ${missingStaged.join(", ")}`,
    );
  }

  const statusRaw = gitRaw(
    ["status", "--porcelain", "-z", "--untracked-files=all"],
    { cwd },
  );
  const entries = statusRaw.split("\0").filter(Boolean);
  const unexpectedWorktree = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const indexStatus = entry[0];
    const worktreeStatus = entry[1];
    if (indexStatus === "R" || indexStatus === "C") i++; // skip rename source
    if (worktreeStatus !== " " || indexStatus === "?") {
      unexpectedWorktree.push(entry);
    }
  }
  if (unexpectedWorktree.length > 0) {
    throw new Error(
      `Unexpected unstaged or untracked files after staging merge.changes + .toha.json:\n${unexpectedWorktree.join("\n")}`,
    );
  }
}

export async function fetchRollingPrState({ repo, ghClient }) {
  const [owner] = repo.split("/");
  const branchRes = await ghClient.request(
    `/repos/${repo}/git/ref/heads/${encodeURIComponent(UPDATE_BRANCH)}`,
  );
  if (!branchRes.ok && branchRes.status !== 404) {
    throw new Error(
      `Failed to inspect ${UPDATE_BRANCH} ref: HTTP ${branchRes.status}`,
    );
  }
  const branchExists = branchRes.ok;
  const branchTipSha = branchExists
    ? (branchRes.json?.object?.sha ?? null)
    : null;

  const prsRes = await ghClient.request(
    `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${UPDATE_BRANCH}`)}`,
  );
  if (!prsRes.ok || !Array.isArray(prsRes.json)) {
    throw new Error(
      `Failed to list open pull requests for ${UPDATE_BRANCH}: HTTP ${prsRes.status}`,
    );
  }
  const openPr = prsRes.json.length > 0 ? prsRes.json[0] : null;

  let latestClosedPr = null;
  if (branchExists && !openPr) {
    const closedRes = await ghClient.request(
      `/repos/${repo}/pulls?state=closed&head=${encodeURIComponent(`${owner}:${UPDATE_BRANCH}`)}&sort=updated&direction=desc&per_page=1`,
    );
    if (
      closedRes.ok &&
      Array.isArray(closedRes.json) &&
      closedRes.json.length > 0
    ) {
      latestClosedPr = closedRes.json[0];
    }
  }

  let branchTipCommit = null;
  if (branchExists && branchTipSha) {
    const commitRes = await ghClient.request(
      `/repos/${repo}/git/commits/${encodeURIComponent(branchTipSha)}`,
    );
    if (commitRes.ok && commitRes.json) {
      branchTipCommit = commitRes.json;
    }
  }

  let prBranchTohaRecord = null;
  if (branchExists) {
    const fileRes = await ghClient.request(
      `/repos/${repo}/contents/.toha.json?ref=${encodeURIComponent(UPDATE_BRANCH)}`,
    );
    if (!fileRes.ok && fileRes.status !== 404) {
      throw new Error(
        `Failed to read .toha.json on ${UPDATE_BRANCH}: HTTP ${fileRes.status}`,
      );
    }
    if (fileRes.ok && typeof fileRes.json?.content === "string") {
      try {
        const decoded = Buffer.from(fileRes.json.content, "base64").toString(
          "utf8",
        );
        prBranchTohaRecord = readTohaRecord(decoded);
      } catch {
        prBranchTohaRecord = null;
      }
    }
  }

  return {
    branchExists,
    branchTipSha,
    branchTipCommit,
    openPr,
    latestClosedPr,
    prBranchTohaRecord,
  };
}

/**
 * Phase 1 (`prepare`): runs without any workflow-write credential.
 * Probes, handles questions/conflicts, and on a clean update applies,
 * verifies the Git index, commits locally, and writes the publish plan JSON.
 */
export async function prepareUpdater({
  cwd = process.cwd(),
  env = process.env,
  fetchImpl = fetch,
  tohaBin = "toha",
  publishPlanPath = env.PUBLISH_PLAN_PATH,
} = {}) {
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is required");
  const baseSha = git(["rev-parse", "HEAD"], { cwd });
  const ghToken = env.GH_TOKEN || "";
  const templateUpdateUi = env.TEMPLATE_UPDATE_UI === "true";
  const dispatchSource = (env.DISPATCH_SOURCE || "").trim();
  const sessionId = (env.SESSION_ID || "").trim();
  const dispatchNonce = (env.DISPATCH_NONCE || "").trim();
  const explicitTargetVersion = (env.TARGET_VERSION || "").trim();
  const serviceOrigin = (
    env.TEMPLATE_UPDATE_SERVICE_ORIGIN || SERVICE_ORIGIN
  ).replace(/\/$/, "");

  const ghClient = createGitHubClient(ghToken, fetchImpl);
  const getOidcToken = () => requestOidcToken(serviceOrigin, fetchImpl);

  const rawToha = readFileSync(join(cwd, ".toha.json"), "utf8");
  const record = readTohaRecord(rawToha);

  const repoMeta = await ghClient.getJson(`/repos/${repo}`);
  const defaultBranch = repoMeta.default_branch;

  // Idempotent subscription registration ONLY on manual workflow_dispatch runs
  // (never on automated fan-out dispatches, so a queued fan-out cannot reverse
  // an unsubscribe). Retries transient 503/network failures and writes a visible
  // step summary notice on any unsuccessful registration.
  if (templateUpdateUi && !sessionId && dispatchSource !== "fanout") {
    const subRes = await postServiceWithRetry(
      `${serviceOrigin}/v1/template-updates/subscriptions`,
      {},
      { getOidcToken, fetchImpl, maxAttempts: 3 },
    );
    if (!subRes?.ok) {
      const code = subRes?.status ?? 0;
      const errCode = subRes?.json?.error || subRes?.error || "request-failed";
      const guidance =
        code === 403 &&
        (errCode === "unregistered-repository" ||
          errCode === "account-not-allowed")
          ? "Install or restore the Intentional Release GitHub App on an allowlisted owner account, then re-run **Update release-chain template** via `workflow_dispatch` on the default branch to activate push-based fan-out."
          : "Re-run **Update release-chain template** via `workflow_dispatch` on the default branch once `release.intentional.foo` is healthy to activate push-based fan-out.";
      writeStepSummary(
        `## Template update subscription not active\n\n\`release.intentional.foo\` returned \`HTTP ${code} (${errCode})\`. ${guidance}`,
        env.GITHUB_STEP_SUMMARY,
      );
    }
  }

  let targetVersion;
  let targetCommit;
  let formalTemplate;
  let sessionContext = null;

  if (sessionId) {
    if (!dispatchNonce) {
      throw new Error("dispatch_nonce is required when session_id is supplied");
    }
    const oidcToken = await getOidcToken();
    const sessionRes = await fetchImpl(
      `${serviceOrigin}/v1/template-updates/sessions/${encodeURIComponent(sessionId)}?dispatch_nonce=${encodeURIComponent(dispatchNonce)}`,
      { headers: { authorization: `Bearer ${oidcToken}` } },
    );
    if (!sessionRes.ok) {
      const detail = await sessionRes.text().catch(() => "");
      throw new Error(
        `Failed to fetch interview session ${sessionId}: HTTP ${sessionRes.status} ${detail}`,
      );
    }
    sessionContext = await sessionRes.json();
    targetVersion = sessionContext.target_version;
    targetCommit = sessionContext.target_commit;
    formalTemplate = sessionContext.formal_template;

    if (sessionContext.toha_record_sha256 !== record.recordSha256) {
      await reportCompletionOrThrow({
        serviceOrigin,
        sessionId,
        payload: {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "stale",
        },
        getOidcToken,
        fetchImpl,
        summaryPath: env.GITHUB_STEP_SUMMARY,
        summaryContext:
          "Default branch `.toha.json` changed since session creation.",
      });
      writeStepOutput("ready-to-publish", "false", env.GITHUB_OUTPUT);
      return { outcome: "stale" };
    }
  } else {
    if (explicitTargetVersion) {
      if (!parseSemver(explicitTargetVersion)) {
        throw new Error(`Invalid target_version: ${explicitTargetVersion}`);
      }
      targetVersion = explicitTargetVersion;
    } else {
      const releases = await ghClient.getJson(
        `/repos/${SOURCE_REPOSITORY}/releases?per_page=30`,
      );
      const selected = selectLatestRelease(releases);
      if (!selected) {
        console.log("No eligible release-chain release past cooldown.");
        writeStepOutput("ready-to-publish", "false", env.GITHUB_OUTPUT);
        return { outcome: "already-current" };
      }
      targetVersion = selected.version;
    }

    if (compareSemver(targetVersion, record.installedVersion) <= 0) {
      console.log(
        `Installed release-chain ${record.installedVersion} is already up to date with ${targetVersion}.`,
      );
      await closeTrackingIssue({ repo, ghClient });
      writeStepOutput("ready-to-publish", "false", env.GITHUB_OUTPUT);
      return { outcome: "already-current" };
    }

    targetCommit = await peelReleaseTag(`${TAG_PREFIX}${targetVersion}`, (p) =>
      ghClient.getJson(p),
    );
    formalTemplate = buildFormalTemplate(targetCommit);
  }

  // Rolling PR reconciliation before probing
  const prState = await fetchRollingPrState({ repo, ghClient });
  const recon = reconcileRollingPr({
    ...prState,
    targetVersion,
    defaultRecordSha256: record.recordSha256,
    defaultAnswers: record.answers,
  });

  if (recon.action === "refuse") {
    const notice =
      recon.reason === "human-commits-on-pr"
        ? `Branch \`${UPDATE_BRANCH}\`${recon.existingPr?.html_url ? ` (${recon.existingPr.html_url})` : ""} has additional commits not authored by the template updater. Refusing to force-push over maintainer commits. Merge, close, or delete \`${UPDATE_BRANCH}\` before automated template updates can resume.`
        : `Branch \`${UPDATE_BRANCH}\` cannot be safely replaced (${recon.reason}). Inspect or remove that branch before automated template updates can proceed.`;
    const issueTitle =
      recon.reason === "human-commits-on-pr"
        ? `release-chain template update paused: maintainer commits on ${UPDATE_BRANCH}`
        : `release-chain template update blocked: inspect ${UPDATE_BRANCH}`;
    writeStepSummary(
      `## Manual intervention required\n\n${notice}`,
      env.GITHUB_STEP_SUMMARY,
    );
    await upsertTrackingIssue({
      repo,
      title: issueTitle,
      body: notice,
      ghClient,
      summaryPath: env.GITHUB_STEP_SUMMARY,
    });
    if (sessionContext) {
      await reportCompletionOrThrow({
        serviceOrigin,
        sessionId,
        payload: {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "superseded",
        },
        getOidcToken,
        fetchImpl,
        summaryPath: env.GITHUB_STEP_SUMMARY,
        summaryContext: notice,
      });
    }
    writeStepOutput("ready-to-publish", "false", env.GITHUB_OUTPUT);
    return { outcome: "refused", reason: recon.reason };
  }

  if (recon.action === "skip") {
    console.log(
      `Skipping update due to rolling PR reconciliation: ${recon.reason}`,
    );
    if (sessionContext) {
      await reportCompletionOrThrow({
        serviceOrigin,
        sessionId,
        payload: {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "superseded",
        },
        getOidcToken,
        fetchImpl,
        summaryPath: env.GITHUB_STEP_SUMMARY,
        summaryContext: `Skipped due to existing rolling PR (${recon.reason}).`,
      });
    }
    writeStepOutput("ready-to-publish", "false", env.GITHUB_OUTPUT);
    return { outcome: "skipped", reason: recon.reason };
  }

  // Probe with Toha (zero write credential in environment)
  let appliedAnswers = sessionContext ? (sessionContext.answers ?? {}) : {};
  let probe;

  if (!sessionContext && Object.keys(recon.candidateSeeds).length > 0) {
    const seededProbe = runToha({
      formalTemplate,
      answers: recon.candidateSeeds,
      dryRun: true,
      cwd,
      tohaBin,
    });
    if (
      seededProbe.status === 0 &&
      seededProbe.json?.status === "planned" &&
      extractConflictedDetails(seededProbe.json?.merge).length === 0
    ) {
      probe = seededProbe;
      appliedAnswers = recon.candidateSeeds;
    } else {
      probe = runToha({
        formalTemplate,
        answers: {},
        dryRun: true,
        cwd,
        tohaBin,
      });
      appliedAnswers = {};
    }
  } else {
    probe = runToha({
      formalTemplate,
      answers: appliedAnswers,
      dryRun: true,
      cwd,
      tohaBin,
    });
  }

  // Already current
  if (probe.status === 0 && probe.json?.status === "already-current") {
    await closeTrackingIssue({ repo, ghClient });
    writeStepOutput("ready-to-publish", "false", env.GITHUB_OUTPUT);
    return { outcome: "already-current" };
  }

  // Merge conflict (exit 6 OR populated merge.conflicted even on exit 0)
  const probeConflicted = extractConflictedDetails(probe.json?.merge);
  if (probe.status === 6 || probeConflicted.length > 0) {
    const issueRes = await upsertTrackingIssue({
      repo,
      title: `chore(release-chain): merge conflict updating template to ${targetVersion}`,
      body: formatConflictIssueBody({
        installedVersion: record.installedVersion,
        targetVersion,
        formalTemplate,
        conflictedFiles: probeConflicted,
      }),
      ghClient,
      summaryPath: env.GITHUB_STEP_SUMMARY,
    });
    if (sessionContext) {
      await reportCompletionOrThrow({
        serviceOrigin,
        sessionId,
        payload: {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "conflicted",
          conflicted_files: probeConflicted,
          issue_url: issueRes.issueUrl,
        },
        getOidcToken,
        fetchImpl,
        summaryPath: env.GITHUB_STEP_SUMMARY,
        summaryContext: issueRes.issueUrl
          ? `Tracking issue: ${issueRes.issueUrl}`
          : "Conflicted files written to step summary.",
      });
    }
    writeStepOutput("ready-to-publish", "false", env.GITHUB_OUTPUT);
    return { outcome: "conflicted", conflictedFiles: probeConflicted };
  }

  // Pending questions
  if (probe.status === 4 && probe.json?.status === "questions") {
    const batch = {
      context: probe.json.context ?? {},
      schema: probe.json.schema ?? { type: "object", properties: {} },
      messages: probe.json.messages ?? [],
      ...(probe.json.errors ? { errors: probe.json.errors } : {}),
    };

    if (sessionContext) {
      const nextRes = await postServiceWithRetry(
        `${serviceOrigin}/v1/template-updates/sessions/${encodeURIComponent(sessionId)}/next-batch`,
        {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          batch,
        },
        { getOidcToken, fetchImpl },
      );
      if (!nextRes?.ok) {
        throw new Error(
          `Failed to submit next question batch: HTTP ${nextRes?.status ?? 0}`,
        );
      }
      writeStepOutput("ready-to-publish", "false", env.GITHUB_OUTPUT);
      return { outcome: "next-batch" };
    }

    let interviewUrl = null;
    let fallbackReason = null;
    if (templateUpdateUi) {
      const createRes = await postServiceWithRetry(
        `${serviceOrigin}/v1/template-updates/sessions`,
        {
          target_version: targetVersion,
          target_commit: targetCommit,
          installed_version: record.installedVersion,
          formal_template: formalTemplate,
          base_sha: baseSha,
          toha_record_sha256: record.recordSha256,
          seed_answers: {},
          batch,
        },
        { getOidcToken, fetchImpl },
      );
      if (createRes?.status === 409 && createRes.json?.error === "superseded") {
        console.log(
          `Skipping older target ${targetVersion}; a newer interview session (${createRes.json.newer_version ?? "newer"}) is already active.`,
        );
        writeStepOutput("ready-to-publish", "false", env.GITHUB_OUTPUT);
        return {
          outcome: "skipped",
          reason: "newer-session",
          newerSessionId: createRes.json.newer_session_id ?? null,
          newerVersion: createRes.json.newer_version ?? null,
        };
      }
      if (createRes?.ok && createRes.json?.interview_url) {
        interviewUrl = createRes.json.interview_url;
      } else {
        fallbackReason = `Could not create Interview UI session on release.intentional.foo (HTTP ${createRes?.status ?? 0}${createRes?.json?.error ? ` ${createRes.json.error}` : ""}). Answer locally using the command below.`;
      }
    }

    await upsertTrackingIssue({
      repo,
      title: `chore(release-chain): interview required to update template to ${targetVersion}`,
      body: formatQuestionsIssueBody({
        installedVersion: record.installedVersion,
        targetVersion,
        formalTemplate,
        schema: batch.schema,
        interviewUrl,
        fallbackReason,
      }),
      ghClient,
      summaryPath: env.GITHUB_STEP_SUMMARY,
    });
    writeStepOutput("ready-to-publish", "false", env.GITHUB_OUTPUT);
    return { outcome: "questions", interviewUrl };
  }

  // Unexpected probe failure (including template-stopped interview exit 1)
  if (probe.status !== 0 || probe.json?.status !== "planned") {
    const detail =
      probe.json?.message ||
      probe.stderr ||
      `toha exited with status ${probe.status}`;
    if (sessionContext) {
      await reportCompletionOrThrow({
        serviceOrigin,
        sessionId,
        payload: {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "failed",
          detail,
        },
        getOidcToken,
        fetchImpl,
        summaryPath: env.GITHUB_STEP_SUMMARY,
        summaryContext: detail,
      });
    }
    throw new Error(`Toha update probe failed: ${detail}`);
  }

  // Apply on clean branch from exact checked-out default branch baseSha
  git(["checkout", "-B", UPDATE_BRANCH, baseSha], { cwd });
  const applied = runToha({
    formalTemplate,
    answers: appliedAnswers,
    dryRun: false,
    cwd,
    tohaBin,
  });
  const appliedConflicted = extractConflictedDetails(applied.json?.merge);
  if (applied.status === 6 || appliedConflicted.length > 0) {
    git(["reset", "--hard", baseSha], { cwd });
    git(["clean", "-fd"], { cwd });
    const issueRes = await upsertTrackingIssue({
      repo,
      title: `chore(release-chain): merge conflict updating template to ${targetVersion}`,
      body: formatConflictIssueBody({
        installedVersion: record.installedVersion,
        targetVersion,
        formalTemplate,
        conflictedFiles: appliedConflicted,
      }),
      ghClient,
      summaryPath: env.GITHUB_STEP_SUMMARY,
    });
    if (sessionContext) {
      await reportCompletionOrThrow({
        serviceOrigin,
        sessionId,
        payload: {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "conflicted",
          conflicted_files: appliedConflicted,
          issue_url: issueRes.issueUrl,
        },
        getOidcToken,
        fetchImpl,
        summaryPath: env.GITHUB_STEP_SUMMARY,
        summaryContext: issueRes.issueUrl
          ? `Tracking issue: ${issueRes.issueUrl}`
          : "Conflicted files written to step summary.",
      });
    }
    writeStepOutput("ready-to-publish", "false", env.GITHUB_OUTPUT);
    return { outcome: "conflicted", conflictedFiles: appliedConflicted };
  }

  if (applied.status !== 0) {
    git(["reset", "--hard", baseSha], { cwd });
    git(["clean", "-fd"], { cwd });
    const detail =
      applied.json?.message ||
      applied.stderr ||
      `toha apply exited ${applied.status}`;
    if (sessionContext) {
      await reportCompletionOrThrow({
        serviceOrigin,
        sessionId,
        payload: {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "failed",
          detail,
        },
        getOidcToken,
        fetchImpl,
        summaryPath: env.GITHUB_STEP_SUMMARY,
        summaryContext: detail,
      });
    }
    throw new Error(`Toha apply failed: ${detail}`);
  }

  const changedPaths = collectChangedPaths(applied.json?.merge?.changes);
  stageAndVerifyChanges(changedPaths, { cwd });

  const commitTrailer = buildCommitTrailer({
    version: targetVersion,
    commit: targetCommit,
    baseRecordSha256: record.recordSha256,
  });
  git(
    [
      "-c",
      "user.name=intentional-release[bot]",
      "-c",
      `user.email=${UPDATER_AUTHOR_EMAIL}`,
      "commit",
      "-m",
      `chore(release-chain): update template to ${targetVersion}\n\n${commitTrailer}`,
    ],
    { cwd },
  );
  const pushedSha = git(["rev-parse", "HEAD"], { cwd });

  const plan = {
    repo,
    defaultBranch,
    installedVersion: record.installedVersion,
    targetVersion,
    targetCommit,
    baseRecordSha256: record.recordSha256,
    pushedSha,
    defaultAnswers: record.answers,
    mergeChanges: applied.json?.merge?.changes ?? [],
    messages: applied.json?.messages ?? [],
    serviceOrigin,
    sessionContext: sessionContext
      ? {
          sessionId,
          dispatchNonce,
          round: sessionContext.round,
          answeredByLogin: sessionContext.answered_by_login ?? null,
        }
      : null,
  };
  if (publishPlanPath) {
    writeFileSync(publishPlanPath, JSON.stringify(plan), "utf8");
  }
  writeStepOutput("ready-to-publish", "true", env.GITHUB_OUTPUT);
  return { outcome: "prepared", plan };
}

/**
 * Phase 2 (`publish`): runs ONLY after `prepare` commits a clean verified
 * update, receiving `WORKFLOW_WRITE_TOKEN` exclusively for push + PR update.
 */
export async function publishUpdater({
  plan,
  cwd = process.cwd(),
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const publishPlan =
    plan ??
    JSON.parse(
      readFileSync(
        env.PUBLISH_PLAN_PATH ||
          (() => {
            throw new Error("PUBLISH_PLAN_PATH is required");
          })(),
        "utf8",
      ),
    );
  const {
    repo,
    defaultBranch,
    installedVersion,
    targetVersion,
    targetCommit,
    baseRecordSha256,
    pushedSha = null,
    defaultAnswers,
    mergeChanges,
    messages,
    serviceOrigin,
    sessionContext,
  } = publishPlan;

  const ghToken = env.GH_TOKEN || "";
  const writeToken = env.WORKFLOW_WRITE_TOKEN || "";
  const ghClient = createGitHubClient(ghToken, fetchImpl);
  const getOidcToken = () => requestOidcToken(serviceOrigin, fetchImpl);

  if (!writeToken) {
    const detail =
      "No workflow-write credential configured. Set TEMPLATE_UPDATE_APP_ID + TEMPLATE_UPDATE_APP_PRIVATE_KEY or TEMPLATE_UPDATE_TOKEN.";
    if (sessionContext) {
      await reportCompletionOrThrow({
        serviceOrigin,
        sessionId: sessionContext.sessionId,
        payload: {
          round: sessionContext.round,
          dispatch_nonce: sessionContext.dispatchNonce,
          status: "failed",
          detail,
        },
        getOidcToken,
        fetchImpl,
        summaryPath: env.GITHUB_STEP_SUMMARY,
        summaryContext: detail,
      });
    }
    throw new Error(detail);
  }

  const writeClient = createGitHubClient(writeToken, fetchImpl);

  // Re-verify rolling PR reconciliation immediately before pushing
  const prePushPrState = await fetchRollingPrState({ repo, ghClient });
  const prePushRecon = reconcileRollingPr({
    ...prePushPrState,
    targetVersion,
    defaultRecordSha256: baseRecordSha256,
    defaultAnswers,
  });
  if (prePushRecon.action !== "proceed") {
    if (prePushRecon.action === "refuse") {
      const notice =
        prePushRecon.reason === "human-commits-on-pr"
          ? `Branch \`${UPDATE_BRANCH}\`${prePushRecon.existingPr?.html_url ? ` (${prePushRecon.existingPr.html_url})` : ""} has additional commits not authored by the template updater. Refusing to force-push over maintainer commits. Merge, close, or delete \`${UPDATE_BRANCH}\` before automated template updates can resume.`
          : `Branch \`${UPDATE_BRANCH}\` cannot be safely replaced (${prePushRecon.reason}). Inspect or remove that branch before automated template updates can proceed.`;
      writeStepSummary(
        `## Manual intervention required\n\n${notice}`,
        env.GITHUB_STEP_SUMMARY,
      );
      await upsertTrackingIssue({
        repo,
        title:
          prePushRecon.reason === "human-commits-on-pr"
            ? `release-chain template update paused: maintainer commits on ${UPDATE_BRANCH}`
            : `release-chain template update blocked: inspect ${UPDATE_BRANCH}`,
        body: notice,
        ghClient,
        summaryPath: env.GITHUB_STEP_SUMMARY,
      });
    }
    if (sessionContext) {
      await reportCompletionOrThrow({
        serviceOrigin,
        sessionId: sessionContext.sessionId,
        payload: {
          round: sessionContext.round,
          dispatch_nonce: sessionContext.dispatchNonce,
          status: "superseded",
        },
        getOidcToken,
        fetchImpl,
        summaryPath: env.GITHUB_STEP_SUMMARY,
        summaryContext: `Rolling PR reconciliation stopped push (${prePushRecon.reason}).`,
      });
    }
    return {
      outcome: prePushRecon.action === "refuse" ? "refused" : "skipped",
      reason: prePushRecon.reason,
    };
  }

  const headSha = pushedSha || git(["rev-parse", "HEAD"], { cwd });
  const leaseArg = prePushPrState.branchTipSha
    ? `--force-with-lease=refs/heads/${UPDATE_BRANCH}:${prePushPrState.branchTipSha}`
    : "--force-with-lease";
  const authHeader = Buffer.from(
    `x-access-token:${writeToken}`,
    "utf8",
  ).toString("base64");
  git(
    [
      "-c",
      `http.https://github.com/.extraheader=AUTHORIZATION: basic ${authHeader}`,
      "push",
      leaseArg,
      "origin",
      `HEAD:refs/heads/${UPDATE_BRANCH}`,
    ],
    { cwd },
  );

  const prTitle = `chore(release-chain): update template to ${targetVersion}`;
  const prBody = formatPrBody({
    installedVersion,
    targetVersion,
    targetCommit,
    baseRecordSha256,
    headSha,
    mergeChanges,
    messages,
    answeredByLogin: sessionContext?.answeredByLogin ?? null,
  });

  let prUrl;
  let prNumber;
  if (prePushRecon.existingPr) {
    const updated = await writeClient.request(
      `/repos/${repo}/pulls/${prePushRecon.existingPr.number}`,
      {
        method: "PATCH",
        body: { title: prTitle, body: prBody },
      },
    );
    if (!updated.ok) {
      throw new Error(`Failed to update pull request: HTTP ${updated.status}`);
    }
    prUrl = updated.json.html_url;
    prNumber = updated.json.number;
  } else {
    const created = await writeClient.request(`/repos/${repo}/pulls`, {
      method: "POST",
      body: {
        title: prTitle,
        body: prBody,
        head: UPDATE_BRANCH,
        base: defaultBranch,
      },
    });
    if (!created.ok) {
      throw new Error(`Failed to create pull request: HTTP ${created.status}`);
    }
    prUrl = created.json.html_url;
    prNumber = created.json.number;
  }

  await closeTrackingIssue({ repo, ghClient });

  if (sessionContext) {
    await reportCompletionOrThrow({
      serviceOrigin,
      sessionId: sessionContext.sessionId,
      payload: {
        round: sessionContext.round,
        dispatch_nonce: sessionContext.dispatchNonce,
        status: "pr_opened",
        pr_url: prUrl,
        pr_number: prNumber,
        changes: mergeChanges,
      },
      getOidcToken,
      fetchImpl,
      summaryPath: env.GITHUB_STEP_SUMMARY,
      summaryContext: `Pull request was opened at ${prUrl}, but release.intentional.foo did not acknowledge completion.`,
    });
  }

  console.log(`Opened/updated template update PR: ${prUrl}`);
  return { outcome: "pr_opened", prUrl, prNumber };
}

/**
 * Convenience wrapper used by unit tests to run prepare (and publish when
 * prepared).
 */
export async function runUpdater(options = {}) {
  const prep = await prepareUpdater(options);
  if (prep.outcome !== "prepared") return prep;
  return publishUpdater({ ...options, plan: prep.plan });
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  const command = process.argv[2] || "prepare";
  const action =
    command === "publish"
      ? publishUpdater()
      : command === "prepare"
        ? prepareUpdater()
        : runUpdater();
  action.catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
