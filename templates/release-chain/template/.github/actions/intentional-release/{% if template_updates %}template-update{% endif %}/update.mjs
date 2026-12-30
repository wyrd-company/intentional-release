// Automated release-chain template updater for update-template.yml.
//
// Runs inside the adopter repository's GitHub Actions workflow with zero
// release, publish, or deploy secrets and zero repository build code.
// Handles both Path A (standalone non-interactive PRs) and Path B
// (service-driven Interview UI sessions on release.intentional.foo).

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
  /<!--\s*intentional-release:template-update\s+version=([^\s]+)\s+commit=([0-9a-f]{40})\s+base_record_sha256=([0-9a-f]{64})\s*-->/;
const ISSUE_MARKER = "<!-- intentional-release:template-update-tracking -->";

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

export function buildPrMarker({ version, commit, baseRecordSha256 }) {
  return `<!-- intentional-release:template-update version=${version} commit=${commit} base_record_sha256=${baseRecordSha256} -->`;
}

export function parsePrMarker(body) {
  const match = PR_MARKER_RE.exec(String(body ?? ""));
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
 * - { action: "proceed", candidateSeeds: Record<string, unknown>, existingPr }
 * - { action: "skip", reason: "newer-pr" | "equal-pr-current", existingPr }
 * - { action: "refuse", reason: "non-updater-branch" }
 */
export function reconcileRollingPr({
  branchExists,
  openPr,
  prBranchTohaRecord,
  targetVersion,
  defaultRecordSha256,
  defaultAnswers,
}) {
  if (!branchExists && !openPr) {
    return { action: "proceed", candidateSeeds: {}, existingPr: null };
  }
  if (!openPr) {
    return { action: "refuse", reason: "non-updater-branch" };
  }
  const marker = parsePrMarker(openPr.body);
  if (!marker || !parseSemver(marker.version)) {
    return { action: "refuse", reason: "non-updater-branch" };
  }
  if (
    prBranchTohaRecord &&
    prBranchTohaRecord.installedVersion !== marker.version
  ) {
    return { action: "refuse", reason: "non-updater-branch" };
  }

  const cmp = compareSemver(marker.version, targetVersion);
  if (cmp > 0) {
    // Strictly newer open updater PR is protected unconditionally,
    // regardless of base_record_sha256.
    return { action: "skip", reason: "newer-pr", existingPr: openPr };
  }
  if (cmp === 0 && marker.baseRecordSha256 === defaultRecordSha256) {
    return { action: "skip", reason: "equal-pr-current", existingPr: openPr };
  }

  const candidateSeeds = prBranchTohaRecord
    ? extractAbsentKeySeeds(defaultAnswers, prBranchTohaRecord.answers)
    : {};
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
 * Collects every file path reported in Toha's `merge.changes` plus `.toha.json`.
 */
export function collectChangedPaths(mergeChanges) {
  const paths = new Set([".toha.json"]);
  if (Array.isArray(mergeChanges)) {
    for (const item of mergeChanges) {
      if (typeof item === "string" && item) {
        paths.add(item);
      } else if (item && typeof item.path === "string" && item.path) {
        paths.add(item.path);
      }
    }
  } else if (mergeChanges && typeof mergeChanges === "object") {
    for (const key of ["added", "updated", "merged", "deleted"]) {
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
      const kind = item?.kind ?? item?.action ?? "changed";
      const path = typeof item === "string" ? item : item?.path;
      if (path) lines.push(`- \`${path}\` (${kind})`);
    }
  } else if (mergeChanges && typeof mergeChanges === "object") {
    for (const key of ["added", "updated", "merged", "deleted"]) {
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
  mergeChanges,
  messages = [],
  answeredByLogin = null,
}) {
  const marker = buildPrMarker({
    version: targetVersion,
    commit: targetCommit,
    baseRecordSha256,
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
  if (Array.isArray(messages) && messages.length > 0) {
    sections.push("", "### Migration notes", "");
    for (const msg of messages) {
      const text = typeof msg === "string" ? msg : msg?.text;
      if (text) sections.push(`- ${text}`);
    }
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

  // Best-effort ensure label exists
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

async function postServiceWithRetry(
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

function stageAndVerifyChanges(changedPaths, { cwd = process.cwd() } = {}) {
  git(["add", "-A", "--", ...changedPaths], { cwd });
  const status = git(["status", "--porcelain", "--untracked-files=all"], {
    cwd,
  });
  const unexpected = [];
  for (const line of status.split("\n")) {
    if (!line) continue;
    const worktreeStatus = line[1];
    if (worktreeStatus !== " ") {
      unexpected.push(line);
    }
  }
  if (unexpected.length > 0) {
    throw new Error(
      `Unexpected unstaged or untracked files after staging merge.changes + .toha.json:\n${unexpected.join("\n")}`,
    );
  }
}

async function fetchRollingPrState({ repo, ghClient }) {
  const [owner] = repo.split("/");
  const branchRes = await ghClient.request(
    `/repos/${repo}/git/ref/heads/${encodeURIComponent(UPDATE_BRANCH)}`,
  );
  const branchExists = branchRes.ok;
  const prsRes = await ghClient.request(
    `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${UPDATE_BRANCH}`)}`,
  );
  const openPr =
    prsRes.ok && Array.isArray(prsRes.json) && prsRes.json.length > 0
      ? prsRes.json[0]
      : null;

  let prBranchTohaRecord = null;
  if (branchExists) {
    const fileRes = await ghClient.request(
      `/repos/${repo}/contents/.toha.json?ref=${encodeURIComponent(UPDATE_BRANCH)}`,
    );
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

  return { branchExists, openPr, prBranchTohaRecord };
}

export async function runUpdater({
  cwd = process.cwd(),
  env = process.env,
  fetchImpl = fetch,
  tohaBin = "toha",
} = {}) {
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is required");
  const baseSha = env.GITHUB_SHA || git(["rev-parse", "HEAD"], { cwd });
  const ghToken = env.GH_TOKEN || "";
  const writeToken = env.WORKFLOW_WRITE_TOKEN || "";
  const templateUpdateUi = env.TEMPLATE_UPDATE_UI === "true";
  const sessionId = (env.SESSION_ID || "").trim();
  const dispatchNonce = (env.DISPATCH_NONCE || "").trim();
  const explicitTargetVersion = (env.TARGET_VERSION || "").trim();
  const serviceOrigin = (
    env.TEMPLATE_UPDATE_SERVICE_ORIGIN || SERVICE_ORIGIN
  ).replace(/\/$/, "");

  const ghClient = createGitHubClient(ghToken, fetchImpl);
  const writeClient = writeToken
    ? createGitHubClient(writeToken, fetchImpl)
    : null;
  const getOidcToken = () => requestOidcToken(serviceOrigin, fetchImpl);

  const rawToha = readFileSync(join(cwd, ".toha.json"), "utf8");
  const record = readTohaRecord(rawToha);

  const repoMeta = await ghClient.getJson(`/repos/${repo}`);
  const defaultBranch = repoMeta.default_branch;

  // Idempotent subscription registration on manual workflow_dispatch runs in Path B mode.
  if (templateUpdateUi && !sessionId) {
    const subRes = await postServiceWithRetry(
      `${serviceOrigin}/v1/template-updates/subscriptions`,
      {},
      { getOidcToken, fetchImpl, maxAttempts: 1 },
    );
    if (
      subRes.status === 403 &&
      (subRes.json?.error === "unregistered-repository" ||
        subRes.json?.error === "account-not-allowed")
    ) {
      writeStepSummary(
        `## Template update subscription not active\n\n\`release.intentional.foo\` returned \`403 ${subRes.json.error}\`. Install or restore the Intentional Release GitHub App and re-run this workflow to activate push-based fan-out.`,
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
      await postServiceWithRetry(
        `${serviceOrigin}/v1/template-updates/sessions/${encodeURIComponent(sessionId)}/complete`,
        {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "stale",
        },
        { getOidcToken, fetchImpl },
      );
      console.log(
        "Default branch .toha.json changed since session creation; marked session stale.",
      );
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
        return { outcome: "already-current" };
      }
      targetVersion = selected.version;
    }

    if (compareSemver(targetVersion, record.installedVersion) <= 0) {
      console.log(
        `Installed release-chain ${record.installedVersion} is already up to date with ${targetVersion}.`,
      );
      await closeTrackingIssue({ repo, ghClient });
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
    const notice = `Branch \`${UPDATE_BRANCH}\` already exists without the Intentional Release updater marker. Remove or rename that branch before automated template updates can proceed.`;
    writeStepSummary(
      `## Manual intervention required\n\n${notice}`,
      env.GITHUB_STEP_SUMMARY,
    );
    if (sessionContext) {
      await postServiceWithRetry(
        `${serviceOrigin}/v1/template-updates/sessions/${encodeURIComponent(sessionId)}/complete`,
        {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "superseded",
        },
        { getOidcToken, fetchImpl },
      );
    }
    return { outcome: "refused", reason: recon.reason };
  }

  if (recon.action === "skip") {
    console.log(
      `Skipping update due to rolling PR reconciliation: ${recon.reason}`,
    );
    if (sessionContext) {
      await postServiceWithRetry(
        `${serviceOrigin}/v1/template-updates/sessions/${encodeURIComponent(sessionId)}/complete`,
        {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "superseded",
        },
        { getOidcToken, fetchImpl },
      );
    }
    return { outcome: "skipped", reason: recon.reason };
  }

  // Probe with Toha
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
      (seededProbe.json?.merge?.conflicted?.length ?? 0) === 0
    ) {
      probe = seededProbe;
      appliedAnswers = recon.candidateSeeds;
    } else {
      // Discard all candidate PR seeds and run one fresh unseeded probe.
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
    return { outcome: "already-current" };
  }

  // Merge conflict
  const probeConflicted = probe.json?.merge?.conflicted ?? [];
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
      await postServiceWithRetry(
        `${serviceOrigin}/v1/template-updates/sessions/${encodeURIComponent(sessionId)}/complete`,
        {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "conflicted",
          conflicted_files: probeConflicted,
          issue_url: issueRes.issueUrl,
        },
        { getOidcToken, fetchImpl },
      );
    }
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
      if (!nextRes.ok) {
        throw new Error(
          `Failed to submit next question batch: HTTP ${nextRes.status}`,
        );
      }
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
      if (createRes.ok && createRes.json?.interview_url) {
        interviewUrl = createRes.json.interview_url;
      } else {
        fallbackReason = `Could not create Interview UI session on release.intentional.foo (HTTP ${createRes.status}${createRes.json?.error ? ` ${createRes.json.error}` : ""}). Answer locally using the command below.`;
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
    return { outcome: "questions", interviewUrl };
  }

  // Unexpected probe failure
  if (probe.status !== 0 || probe.json?.status !== "planned") {
    const detail =
      probe.json?.message ||
      probe.stderr ||
      `toha exited with status ${probe.status}`;
    if (sessionContext) {
      await postServiceWithRetry(
        `${serviceOrigin}/v1/template-updates/sessions/${encodeURIComponent(sessionId)}/complete`,
        {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "failed",
          detail,
        },
        { getOidcToken, fetchImpl },
      );
    }
    throw new Error(`Toha update probe failed: ${detail}`);
  }

  // Clean planned update — require workflow-write credential before mutating
  if (!writeToken || !writeClient) {
    const detail =
      "No workflow-write credential configured. Set TEMPLATE_UPDATE_APP_ID + TEMPLATE_UPDATE_APP_PRIVATE_KEY or TEMPLATE_UPDATE_TOKEN.";
    if (sessionContext) {
      await postServiceWithRetry(
        `${serviceOrigin}/v1/template-updates/sessions/${encodeURIComponent(sessionId)}/complete`,
        {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "failed",
          detail,
        },
        { getOidcToken, fetchImpl },
      );
    }
    throw new Error(detail);
  }

  // Apply on clean branch from baseSha
  git(["checkout", "-B", UPDATE_BRANCH, baseSha], { cwd });
  const applied = runToha({
    formalTemplate,
    answers: appliedAnswers,
    dryRun: false,
    cwd,
    tohaBin,
  });
  const appliedConflicted = applied.json?.merge?.conflicted ?? [];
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
      await postServiceWithRetry(
        `${serviceOrigin}/v1/template-updates/sessions/${encodeURIComponent(sessionId)}/complete`,
        {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "conflicted",
          conflicted_files: appliedConflicted,
          issue_url: issueRes.issueUrl,
        },
        { getOidcToken, fetchImpl },
      );
    }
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
      await postServiceWithRetry(
        `${serviceOrigin}/v1/template-updates/sessions/${encodeURIComponent(sessionId)}/complete`,
        {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "failed",
          detail,
        },
        { getOidcToken, fetchImpl },
      );
    }
    throw new Error(`Toha apply failed: ${detail}`);
  }

  const changedPaths = collectChangedPaths(applied.json?.merge?.changes);
  stageAndVerifyChanges(changedPaths, { cwd });

  git(
    [
      "-c",
      "user.name=intentional-release[bot]",
      "-c",
      "user.email=intentional-release[bot]@users.noreply.github.com",
      "commit",
      "-m",
      `chore(release-chain): update template to ${targetVersion}`,
    ],
    { cwd },
  );

  // Re-verify rolling PR reconciliation immediately before pushing
  const prePushPrState = await fetchRollingPrState({ repo, ghClient });
  const prePushRecon = reconcileRollingPr({
    ...prePushPrState,
    targetVersion,
    defaultRecordSha256: record.recordSha256,
    defaultAnswers: record.answers,
  });
  if (prePushRecon.action !== "proceed") {
    if (sessionContext) {
      await postServiceWithRetry(
        `${serviceOrigin}/v1/template-updates/sessions/${encodeURIComponent(sessionId)}/complete`,
        {
          round: sessionContext.round,
          dispatch_nonce: dispatchNonce,
          status: "superseded",
        },
        { getOidcToken, fetchImpl },
      );
    }
    return { outcome: "skipped", reason: prePushRecon.reason };
  }

  const authHeader = Buffer.from(
    `x-access-token:${writeToken}`,
    "utf8",
  ).toString("base64");
  git(
    [
      "-c",
      `http.https://github.com/.extraheader=AUTHORIZATION: basic ${authHeader}`,
      "push",
      "--force-with-lease",
      "origin",
      `HEAD:refs/heads/${UPDATE_BRANCH}`,
    ],
    { cwd },
  );

  const prTitle = `chore(release-chain): update template to ${targetVersion}`;
  const prBody = formatPrBody({
    installedVersion: record.installedVersion,
    targetVersion,
    targetCommit,
    baseRecordSha256: record.recordSha256,
    mergeChanges: applied.json?.merge?.changes,
    messages: applied.json?.messages ?? [],
    answeredByLogin: sessionContext?.answered_by_login ?? null,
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
    await postServiceWithRetry(
      `${serviceOrigin}/v1/template-updates/sessions/${encodeURIComponent(sessionId)}/complete`,
      {
        round: sessionContext.round,
        dispatch_nonce: dispatchNonce,
        status: "pr_opened",
        pr_url: prUrl,
        pr_number: prNumber,
        changes: applied.json?.merge?.changes ?? [],
      },
      { getOidcToken, fetchImpl },
    );
  }

  console.log(`Opened/updated template update PR: ${prUrl}`);
  return { outcome: "pr_opened", prUrl, prNumber };
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  runUpdater().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
