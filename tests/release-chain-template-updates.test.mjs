// Tests for release-chain automated template updates (update-template.yml and
// template-update/update.mjs) in both standalone and service-driven modes.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const updaterModuleUrl = pathToFileURL(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "../templates/release-chain/template/.github/actions/intentional-release/{% if template_updates %}template-update{% endif %}/update.mjs",
  ),
).href;
const {
  buildCommitTrailer,
  buildFormalTemplate,
  buildPrMarker,
  collectChangedPaths,
  compareSemver,
  extractAbsentKeySeeds,
  extractConflictedDetails,
  fetchRollingPrState,
  formatPrBody,
  parseCommitTrailer,
  parsePrMarker,
  peelReleaseTag,
  prepareUpdater,
  publishUpdater,
  readTohaRecord,
  reconcileRollingPr,
  runUpdater,
  selectLatestRelease,
  sha256Hex,
  stageAndVerifyChanges,
  TEMPLATE_SOURCE,
  upsertTrackingIssue,
} = await import(updaterModuleUrl);

import {
  addRepositoryActions,
  everyTargetAnswers,
  renderedWorkflows,
} from "./fixtures/release-chain/platform.mjs";
import {
  actionlint,
  intentionalAnswers,
  intentionalModel,
  render,
  setupList,
} from "./fixtures/release-chain/render.mjs";

const hasActionlint =
  spawnSync("actionlint", ["-version"], { encoding: "utf8" }).status === 0;

function runActionlintIfAvailable(target) {
  if (process.env.CI || hasActionlint) {
    actionlint(target);
  }
}

const baseAnswers = {
  release_model: intentionalModel,
  ...intentionalAnswers,
};

function readAllFiles(dir, prefix = "") {
  const result = {};
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      Object.assign(result, readAllFiles(full, rel));
    } else if (entry.name !== ".toha.json") {
      result[rel] = readFileSync(full, "utf8");
    }
  }
  return result;
}

describe("release-chain template_updates rendering", () => {
  test("default template_updates=false produces byte-identical files and omits update-template.yml", () => {
    const omitted = renderedWorkflows(baseAnswers);
    const explicitFalse = renderedWorkflows({
      ...baseAnswers,
      template_updates: false,
    });

    assert.equal(omitted.workflows["update-template.yml"], undefined);
    assert.equal(explicitFalse.workflows["update-template.yml"], undefined);
    assert.ok(
      !existsSync(
        join(
          omitted.target,
          ".github/actions/intentional-release/template-update",
        ),
      ),
    );
    assert.deepEqual(
      readAllFiles(omitted.target),
      readAllFiles(explicitFalse.target),
    );
    assert.deepEqual(
      setupList(omitted.result),
      setupList(explicitFalse.result),
    );
  });

  test("standalone mode (template_update_ui=false) renders schedule + workflow_dispatch with zero service dependency and passes actionlint", () => {
    const run = renderedWorkflows({
      ...baseAnswers,
      template_updates: true,
      template_update_ui: false,
    });
    const wf = run.workflows["update-template.yml"];
    assert.ok(wf, "update-template.yml should be rendered");
    assert.ok(Array.isArray(wf.on.schedule), "standalone mode has schedule");
    assert.ok(wf.on.workflow_dispatch, "standalone mode has workflow_dispatch");
    assert.equal(wf.on.push, undefined, "standalone mode has no push trigger");
    assert.equal(wf.jobs["register-subscription"], undefined);
    assert.equal(wf.jobs.unsubscribe, undefined);
    assert.ok(wf.jobs.update);
    assert.equal(wf.jobs.update.permissions["id-token"], undefined);
    assert.equal(wf.jobs.update.permissions.issues, "write");
    assert.equal(wf.jobs.update.permissions.contents, "read");
    assert.equal(wf.jobs.update.permissions["pull-requests"], "read");

    // Checkout pins default branch and write token is delayed until ready-to-publish
    const checkoutStep = wf.jobs.update.steps.find((s) =>
      String(s.uses ?? "").includes("actions/checkout"),
    );
    assert.equal(
      checkoutStep.with.ref,
      "${{ github.event.repository.default_branch }}",
    );
    const prepareStep = wf.jobs.update.steps.find((s) => s.id === "prepare");
    assert.equal(prepareStep.env.WORKFLOW_WRITE_TOKEN, undefined);
    const appTokenStep = wf.jobs.update.steps.find((s) => s.id === "app-token");
    assert.match(
      appTokenStep.if,
      /steps\.prepare\.outputs\.ready-to-publish == 'true'/,
    );

    const raw = readFileSync(
      join(run.target, ".github/workflows/update-template.yml"),
      "utf8",
    );
    assert.doesNotMatch(raw, /release\.intentional\.foo/);
    assert.ok(
      existsSync(
        join(
          run.target,
          ".github/actions/intentional-release/template-update/update.mjs",
        ),
      ),
    );

    addRepositoryActions(run);
    runActionlintIfAvailable(run.target);
  });

  test("service-driven mode (template_update_ui=true) omits schedule, adds push register-subscription + exclusive unsubscribe, and passes actionlint", () => {
    const run = renderedWorkflows({
      ...baseAnswers,
      template_updates: true,
      template_update_ui: true,
    });
    const wf = run.workflows["update-template.yml"];
    assert.ok(wf, "update-template.yml should be rendered");
    assert.equal(wf.on.schedule, undefined, "service mode omits schedule");
    assert.ok(wf.on.push, "service mode has push trigger");
    assert.deepEqual(wf.on.push.paths, [
      ".github/workflows/update-template.yml",
      ".toha.json",
    ]);
    assert.ok(wf.on.workflow_dispatch.inputs.action);
    assert.ok(wf.on.workflow_dispatch.inputs.session_id);
    assert.ok(wf.on.workflow_dispatch.inputs.dispatch_nonce);

    // Zero-checkout, id-token-only register-subscription job
    assert.deepEqual(wf.jobs["register-subscription"].permissions, {
      "id-token": "write",
    });
    assert.equal(
      wf.jobs["register-subscription"].steps.some((s) =>
        String(s.uses ?? "").includes("checkout"),
      ),
      false,
    );

    // Exclusive unsubscribe job
    assert.deepEqual(wf.jobs.unsubscribe.permissions, {
      "id-token": "write",
    });
    assert.match(wf.jobs.unsubscribe.if, /inputs\.action == 'unsubscribe'/);
    assert.match(wf.jobs.update.if, /inputs\.action != 'unsubscribe'/);

    addRepositoryActions(run);
    runActionlintIfAvailable(run.target);
  });

  test("reserves update-template.yml in hooks and infra_workflow checks only when enabled", () => {
    const hookCollision = render({
      ...baseAnswers,
      template_updates: true,
      hooks: ["bad update-template.yml intentional"],
    });
    assert.equal(hookCollision.result.status, "ended");
    assert.match(
      JSON.stringify(hookCollision.result),
      /workflow the template writes/i,
    );

    const hookAllowedWhenDisabled = render({
      ...baseAnswers,
      template_updates: false,
      hooks: ["custom update-template.yml intentional"],
    });
    assert.equal(hookAllowedWhenDisabled.exit, 0);
    assert.equal(hookAllowedWhenDisabled.result.status, "applied");

    const infraCollision = render({
      ...everyTargetAnswers,
      deploy_target: "github-pages",
      github_pages_unit: "intentional",
      github_pages_build: "./.github/actions/build-pages",
      infra_gate: true,
      infra_path: "infra",
      infra_workflow: "update-template.yml",
      template_updates: true,
    });
    assert.equal(infraCollision.result.status, "ended");
    assert.match(
      JSON.stringify(infraCollision.result),
      /infrastructure workflow collides/i,
    );
  });
});

describe("template-update/update.mjs helper logic", () => {
  test("peelReleaseTag peels annotated tags to 40-hex commit SHA", async () => {
    const tagSha = "1".repeat(40);
    const commitSha = "a".repeat(40);
    const calls = [];
    const sha = await peelReleaseTag("release-chain@0.11.0", async (path) => {
      calls.push(path);
      if (path.includes("/git/ref/tags/")) {
        return { object: { type: "tag", sha: tagSha } };
      }
      if (path.includes(`/git/tags/${tagSha}`)) {
        return { object: { type: "commit", sha: commitSha } };
      }
      throw new Error(`unexpected path: ${path}`);
    });
    assert.equal(sha, commitSha);
    assert.equal(calls.length, 2);
  });

  test("selectLatestRelease filters drafts, prereleases, non-matching tags, and respects cooldown", () => {
    const now = Date.parse("2026-12-30T12:00:00Z");
    const releases = [
      {
        tag_name: "release-chain@0.12.0",
        draft: true,
        prerelease: false,
        published_at: "2026-12-20T00:00:00Z",
      },
      {
        tag_name: "release-chain@0.11.1-rc.1",
        draft: false,
        prerelease: true,
        published_at: "2026-12-20T00:00:00Z",
      },
      {
        tag_name: "service@0.9.0",
        draft: false,
        prerelease: false,
        published_at: "2026-12-20T00:00:00Z",
      },
      {
        tag_name: "release-chain@0.11.0",
        draft: false,
        prerelease: false,
        published_at: "2026-12-30T10:00:00Z", // only 2h old (<24h)
      },
      {
        tag_name: "release-chain@0.10.0",
        draft: false,
        prerelease: false,
        published_at: "2026-12-28T00:00:00Z",
      },
    ];
    const selected = selectLatestRelease(releases, { nowMs: now });
    assert.equal(selected?.version, "0.10.0");
  });

  test("reconcileRollingPr protects strictly newer PR unconditionally, skips equal current PR, and extracts absent-key seeds only", () => {
    const defaultDigest = sha256Hex("default");
    const otherDigest = sha256Hex("other");
    const commit = "b".repeat(40);

    // Strictly newer PR protected even with mismatched base_record_sha256
    const newer = reconcileRollingPr({
      branchExists: true,
      openPr: {
        number: 10,
        body: buildPrMarker({
          version: "0.12.0",
          commit,
          baseRecordSha256: otherDigest,
        }),
      },
      prBranchTohaRecord: { installedVersion: "0.12.0", answers: {} },
      targetVersion: "0.11.0",
      defaultRecordSha256: defaultDigest,
      defaultAnswers: { ci_workflow: "CI" },
    });
    assert.deepEqual(newer.action, "skip");
    assert.equal(newer.reason, "newer-pr");

    // Equal PR with matching base_record_sha256 skipped
    const equalCurrent = reconcileRollingPr({
      branchExists: true,
      openPr: {
        number: 11,
        body: buildPrMarker({
          version: "0.11.0",
          commit,
          baseRecordSha256: defaultDigest,
        }),
      },
      prBranchTohaRecord: {
        installedVersion: "0.11.0",
        commit,
        answers: {},
      },
      targetVersion: "0.11.0",
      defaultRecordSha256: defaultDigest,
      defaultAnswers: { ci_workflow: "CI" },
    });
    assert.equal(equalCurrent.action, "skip");
    assert.equal(equalCurrent.reason, "equal-pr-current");

    // Older PR extracts only absent keys, never overwriting default keys
    const older = reconcileRollingPr({
      branchExists: true,
      openPr: {
        number: 12,
        body: buildPrMarker({
          version: "0.10.0",
          commit,
          baseRecordSha256: otherDigest,
        }),
      },
      prBranchTohaRecord: {
        installedVersion: "0.10.0",
        commit,
        answers: {
          ci_workflow: "OldCI",
          new_question: "answered-in-pr",
        },
      },
      targetVersion: "0.11.0",
      defaultRecordSha256: defaultDigest,
      defaultAnswers: { ci_workflow: "RenamedCI" },
    });
    assert.equal(older.action, "proceed");
    assert.deepEqual(older.candidateSeeds, { new_question: "answered-in-pr" });

    // Uncorroborated marked branch (null record or mismatched commit) is refused
    const uncorroboratedNull = reconcileRollingPr({
      branchExists: true,
      openPr: {
        number: 13,
        body: buildPrMarker({
          version: "0.10.0",
          commit,
          baseRecordSha256: otherDigest,
        }),
      },
      prBranchTohaRecord: null,
      targetVersion: "0.11.0",
      defaultRecordSha256: defaultDigest,
      defaultAnswers: {},
    });
    assert.equal(uncorroboratedNull.action, "refuse");
    assert.equal(uncorroboratedNull.reason, "uncorroborated-branch");

    const uncorroboratedCommit = reconcileRollingPr({
      branchExists: true,
      openPr: {
        number: 14,
        body: buildPrMarker({
          version: "0.10.0",
          commit,
          baseRecordSha256: otherDigest,
        }),
      },
      prBranchTohaRecord: {
        installedVersion: "0.10.0",
        commit: "d".repeat(40),
        answers: {},
      },
      targetVersion: "0.11.0",
      defaultRecordSha256: defaultDigest,
      defaultAnswers: {},
    });
    assert.equal(uncorroboratedCommit.action, "refuse");
    assert.equal(uncorroboratedCommit.reason, "uncorroborated-branch");

    // Non-updater branch refused
    const nonUpdater = reconcileRollingPr({
      branchExists: true,
      openPr: null,
      prBranchTohaRecord: null,
      targetVersion: "0.11.0",
      defaultRecordSha256: defaultDigest,
      defaultAnswers: {},
    });
    assert.equal(nonUpdater.action, "refuse");
    assert.equal(nonUpdater.reason, "non-updater-branch");
  });

  test("extractAbsentKeySeeds, parsePrMarker, collectChangedPaths, and compareSemver", () => {
    assert.deepEqual(extractAbsentKeySeeds({ a: 1 }, { a: 2, b: 3 }), { b: 3 });
    const marker = buildPrMarker({
      version: "0.11.0",
      commit: "c".repeat(40),
      baseRecordSha256: "d".repeat(64),
    });
    assert.deepEqual(parsePrMarker(marker), {
      version: "0.11.0",
      commit: "c".repeat(40),
      baseRecordSha256: "d".repeat(64),
      headSha: null,
    });
    assert.deepEqual(
      collectChangedPaths({
        added: [".github/workflows/new.yml"],
        updated: [".github/workflows/release.yml"],
        deleted: [".github/workflows/old.yml"],
      }),
      [
        ".github/workflows/new.yml",
        ".github/workflows/old.yml",
        ".github/workflows/release.yml",
        ".toha.json",
      ],
    );
    assert.ok(compareSemver("0.11.0", "0.9.0") > 0);
    assert.equal(
      buildFormalTemplate("a".repeat(40)),
      `gh:wyrd-company/intentional-release@${"a".repeat(40)}#templates/release-chain`,
    );
  });

  test("upsertTrackingIssue falls back to GITHUB_STEP_SUMMARY on HTTP 410", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-summary-"));
    const summaryPath = join(dir, "summary.md");
    try {
      const res = await upsertTrackingIssue({
        repo: "acme/app",
        title: "Update required",
        body: "Run toha locally.",
        summaryPath,
        ghClient: {
          async request() {
            return {
              status: 410,
              ok: false,
              json: null,
              text: "Issues disabled",
            };
          },
        },
      });
      assert.equal(res.fallback, "step-summary");
      assert.equal(res.issueUrl, null);
      const written = readFileSync(summaryPath, "utf8");
      assert.match(written, /Update required/);
      assert.match(written, /Run toha locally/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fetchRollingPrState throws on 403 PR list error instead of mistaking it for missing PR", async () => {
    await assert.rejects(
      () =>
        fetchRollingPrState({
          repo: "acme/app",
          ghClient: {
            async request(path) {
              if (path.includes("/git/ref/heads/")) {
                return { status: 200, ok: true, json: { ref: "refs/heads/x" } };
              }
              return { status: 403, ok: false, json: { message: "Forbidden" } };
            },
          },
        }),
      /Failed to list open pull requests.*HTTP 403/,
    );
  });

  test("extractConflictedDetails joins protocol string paths with merge.changes conflict kinds", () => {
    const details = extractConflictedDetails({
      conflicted: ["a.yml"],
      changes: [
        { path: "a.yml", action: "conflicted", conflict: "modify-delete" },
        { path: "b.yml", action: "updated" },
      ],
    });
    assert.deepEqual(details, [{ path: "a.yml", conflict: "modify-delete" }]);
  });

  test("stageAndVerifyChanges rejects pre-staged unreported files in git index", () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-index-"));
    try {
      spawnSync("git", ["init", "-q"], { cwd: dir });
      writeFileSync(join(dir, ".toha.json"), "{}\n", "utf8");
      writeFileSync(join(dir, "unreported"), "oops\n", "utf8");
      spawnSync("git", ["add", "unreported"], { cwd: dir });
      assert.throws(
        () => stageAndVerifyChanges([".toha.json"], { cwd: dir }),
        /Unexpected staged files outside merge\.changes \+ \.toha\.json: unreported/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runUpdater orchestration with stubbed toha", () => {
  function makeFixtureRepo(tohaScript) {
    const dir = mkdtempSync(join(tmpdir(), "updater-e2e-"));
    spawnSync("git", ["init", "-q"], { cwd: dir });
    const tohaBin = join(dir, "fake-toha");
    writeFileSync(tohaBin, `#!/usr/bin/env node\n${tohaScript}\n`, "utf8");
    chmodSync(tohaBin, 0o755);
    const tohaJson = JSON.stringify({
      version: 2,
      applications: [
        {
          source: TEMPLATE_SOURCE,
          target: ".",
          template_version: "0.9.0",
          resolved_revision: "1".repeat(40),
          answers: { ci_workflow: "CI" },
        },
      ],
    });
    writeFileSync(join(dir, ".toha.json"), tohaJson, "utf8");
    // Use git commit-tree to create an initial commit without invoking commit hooks/signing
    spawnSync("git", ["add", ".toha.json"], { cwd: dir });
    const tree = spawnSync("git", ["write-tree"], {
      cwd: dir,
      encoding: "utf8",
    }).stdout.trim();
    const commitSha = spawnSync("git", ["commit-tree", tree, "-m", "init"], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).stdout.trim();
    spawnSync("git", ["update-ref", "HEAD", commitSha], { cwd: dir });
    return { dir, tohaBin, tohaJson, record: readTohaRecord(tohaJson) };
  }

  test("Path A standalone questions (exit 4) makes zero service calls and opens tracking issue", async () => {
    const { dir, tohaBin } = makeFixtureRepo(`
      process.stdout.write(JSON.stringify({
        status: "questions",
        context: {},
        schema: { type: "object", properties: { new_opt: { type: "boolean", title: "Enable new feature?" } }, required: ["new_opt"], additionalProperties: false },
        messages: []
      }));
      process.exit(4);
    `);
    const createdIssues = [];
    const targetCommit = "f".repeat(40);
    const fetchMock = async (url, init = {}) => {
      const u = String(url);
      if (u.includes("release.intentional.foo")) {
        throw new Error(
          "Standalone mode must not call release.intentional.foo",
        );
      }
      if (u.endsWith("/repos/acme/app")) {
        return Response.json({ default_branch: "main" });
      }
      if (u.includes("/git/ref/tags/release-chain%400.11.0")) {
        return Response.json({ object: { type: "commit", sha: targetCommit } });
      }
      if (u.includes("/git/ref/heads/")) {
        return new Response(null, { status: 404 });
      }
      if (u.includes("/pulls?state=open")) {
        return Response.json([]);
      }
      if (u.includes("/issues?state=open")) {
        return Response.json([]);
      }
      if (u.endsWith("/labels") && init.method === "POST") {
        return Response.json({}, { status: 201 });
      }
      if (u.endsWith("/issues") && init.method === "POST") {
        const body = JSON.parse(init.body);
        createdIssues.push(body);
        return Response.json(
          { html_url: "https://github.com/acme/app/issues/42" },
          { status: 201 },
        );
      }
      return new Response(null, { status: 404 });
    };

    try {
      const result = await runUpdater({
        cwd: dir,
        tohaBin,
        fetchImpl: fetchMock,
        env: {
          GITHUB_REPOSITORY: "acme/app",
          GITHUB_SHA: "2".repeat(40),
          GH_TOKEN: "ghs_test",
          TARGET_VERSION: "0.11.0",
          TEMPLATE_UPDATE_UI: "false",
        },
      });
      assert.equal(result.outcome, "questions");
      assert.equal(result.interviewUrl, null);
      assert.equal(createdIssues.length, 1);
      assert.match(createdIssues[0].body, /Enable new feature\?/);
      assert.match(createdIssues[0].body, new RegExp(targetCommit));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Path A merge conflict (exit 0 protocol shape with merge.conflicted strings + merge.changes) preserves conflict kind", async () => {
    const { dir, tohaBin } = makeFixtureRepo(`
      process.stdout.write(JSON.stringify({
        status: "planned",
        merge: {
          conflicted: [".github/workflows/release.yml"],
          changes: [{ path: ".github/workflows/release.yml", action: "conflicted", conflict: "modify-delete" }]
        }
      }));
      process.exit(0);
    `);
    const createdIssues = [];
    const targetCommit = "e".repeat(40);
    const fetchMock = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith("/repos/acme/app")) {
        return Response.json({ default_branch: "main" });
      }
      if (u.includes("/git/ref/tags/release-chain%400.11.0")) {
        return Response.json({ object: { type: "commit", sha: targetCommit } });
      }
      if (u.includes("/git/ref/heads/")) {
        return new Response(null, { status: 404 });
      }
      if (u.includes("/pulls?state=open")) return Response.json([]);
      if (u.includes("/issues?state=open")) return Response.json([]);
      if (u.endsWith("/labels")) return Response.json({}, { status: 201 });
      if (u.endsWith("/issues") && init.method === "POST") {
        createdIssues.push(JSON.parse(init.body));
        return Response.json(
          { html_url: "https://github.com/acme/app/issues/43" },
          { status: 201 },
        );
      }
      return new Response(null, { status: 404 });
    };

    try {
      const result = await runUpdater({
        cwd: dir,
        tohaBin,
        fetchImpl: fetchMock,
        env: {
          GITHUB_REPOSITORY: "acme/app",
          GH_TOKEN: "ghs_test",
          TARGET_VERSION: "0.11.0",
          TEMPLATE_UPDATE_UI: "false",
        },
      });
      assert.equal(result.outcome, "conflicted");
      assert.deepEqual(result.conflictedFiles, [
        { path: ".github/workflows/release.yml", conflict: "modify-delete" },
      ]);
      assert.equal(createdIssues.length, 1);
      assert.match(
        createdIssues[0].body,
        /\.github\/workflows\/release\.yml.*modify-delete/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fanout dispatch does not re-subscribe via POST /v1/template-updates/subscriptions", async () => {
    const { dir, tohaBin } = makeFixtureRepo(`
      process.stdout.write(JSON.stringify({ status: "already-current" }));
      process.exit(0);
    `);
    let subscriptionPosts = 0;
    const targetCommit = "e".repeat(40);
    const fetchMock = async (url) => {
      const u = String(url);
      if (u.includes("/v1/template-updates/subscriptions")) {
        subscriptionPosts += 1;
        return Response.json({ subscribed: true });
      }
      if (u.endsWith("/repos/acme/app")) {
        return Response.json({ default_branch: "main" });
      }
      if (u.includes("/git/ref/tags/release-chain%400.11.0")) {
        return Response.json({ object: { type: "commit", sha: targetCommit } });
      }
      if (u.includes("/git/ref/heads/")) {
        return new Response(null, { status: 404 });
      }
      if (u.includes("/pulls?state=open")) return Response.json([]);
      if (u.includes("/issues?state=open")) return Response.json([]);
      return new Response(null, { status: 404 });
    };

    try {
      const result = await prepareUpdater({
        cwd: dir,
        tohaBin,
        fetchImpl: fetchMock,
        env: {
          GITHUB_REPOSITORY: "acme/app",
          GH_TOKEN: "ghs_test",
          TARGET_VERSION: "0.11.0",
          TEMPLATE_UPDATE_UI: "true",
          DISPATCH_SOURCE: "fanout",
        },
      });
      assert.equal(result.outcome, "already-current");
      assert.equal(subscriptionPosts, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stageAndVerifyChanges rejects missing reported paths and handles literal pathspecs", () => {
    const { dir } = makeFixtureRepo("process.exit(0);");
    try {
      // Unchanged file reported in merge.changes produces no staged diff entry -> rejected
      assert.throws(
        () => stageAndVerifyChanges([".toha.json"], { cwd: dir }),
        /Reported merge\.changes paths missing from Git index: \.toha\.json/,
      );
      // Missing pathspec is rejected by git --literal-pathspecs add
      writeFileSync(join(dir, ".toha.json"), '{"template":{"changed":true}}\n');
      assert.throws(
        () =>
          stageAndVerifyChanges([".toha.json", "missing-file.yml"], {
            cwd: dir,
          }),
        /did not match any files|Failed to stage expected template-update files|Refusing to commit/,
      );
      // Unexpected extra file staged ahead of time is rejected
      writeFileSync(join(dir, "extra.txt"), "x\n");
      spawnSync("git", ["add", "extra.txt"], { cwd: dir });
      assert.throws(
        () => stageAndVerifyChanges([".toha.json"], { cwd: dir }),
        /Unexpected staged files outside/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stageAndVerifyChanges accepts deletions already staged in Git index (git rm)", () => {
    const { dir, tohaBin } = makeFixtureRepo("process.exit(0);");
    try {
      rmSync(tohaBin);
      // Simulate a tracked file deleted in the index by Toha alongside modified .toha.json
      spawnSync("git", ["rm", "-q", ".toha.json"], { cwd: dir });
      assert.doesNotThrow(() =>
        stageAndVerifyChanges([".toha.json"], { cwd: dir }),
      );
      // An already-staged deletion NOT listed in changedPaths is still rejected
      assert.throws(
        () => stageAndVerifyChanges([], { cwd: dir }),
        /Unexpected staged files outside/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Path B session creation 409 superseded skips tracking issue overwrite", async () => {
    const { dir, tohaBin } = makeFixtureRepo(`
      process.stdout.write(JSON.stringify({
        status: "questions",
        context: {},
        schema: { type: "object", properties: { q: { type: "boolean", title: "Q?" } }, required: ["q"], additionalProperties: false },
        messages: []
      }));
      process.exit(4);
    `);
    const createdIssues = [];
    const targetCommit = "e".repeat(40);
    const fetchMock = async (url, init = {}) => {
      const u = String(url);
      if (u.includes("/oidc")) {
        return Response.json({ value: "oidc_jwt" });
      }
      if (u.includes("/v1/template-updates/sessions")) {
        return Response.json(
          {
            error: "superseded",
            detail:
              "A newer template update session (0.12.0) is already active.",
            newer_session_id: "tu_newer12345678",
            newer_version: "0.12.0",
          },
          { status: 409 },
        );
      }
      if (u.endsWith("/repos/acme/app")) {
        return Response.json({ default_branch: "main" });
      }
      if (u.includes("/git/ref/tags/release-chain%400.11.0")) {
        return Response.json({ object: { type: "commit", sha: targetCommit } });
      }
      if (u.includes("/git/ref/heads/"))
        return new Response(null, { status: 404 });
      if (u.includes("/pulls?state=open")) return Response.json([]);
      if (u.includes("/issues?state=open")) return Response.json([]);
      if (u.endsWith("/issues") && init.method === "POST") {
        createdIssues.push(JSON.parse(init.body));
        return Response.json(
          { html_url: "https://github.com/acme/app/issues/99" },
          { status: 201 },
        );
      }
      return new Response(null, { status: 404 });
    };

    const prevOidcUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    const prevOidcTok = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = "https://oidc.example/oidc";
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "req_token";
    try {
      const result = await prepareUpdater({
        cwd: dir,
        tohaBin,
        fetchImpl: fetchMock,
        env: {
          GITHUB_REPOSITORY: "acme/app",
          GH_TOKEN: "ghs_test",
          TARGET_VERSION: "0.11.0",
          TEMPLATE_UPDATE_UI: "true",
          DISPATCH_SOURCE: "fanout",
        },
      });
      assert.equal(result.outcome, "skipped");
      assert.equal(result.reason, "newer-session");
      assert.equal(createdIssues.length, 0);
    } finally {
      if (prevOidcUrl === undefined) {
        delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
      } else {
        process.env.ACTIONS_ID_TOKEN_REQUEST_URL = prevOidcUrl;
      }
      if (prevOidcTok === undefined) {
        delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
      } else {
        process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = prevOidcTok;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("manual dispatch retries subscription registration on 503 and writes step summary notice", async () => {
    const { dir, tohaBin } = makeFixtureRepo(`
      process.stdout.write(JSON.stringify({ status: "already-current" }));
      process.exit(0);
    `);
    const summaryPath = join(dir, "step-summary.md");
    let subAttempts = 0;
    const targetCommit = "e".repeat(40);
    const fetchMock = async (url) => {
      const u = String(url);
      if (u.includes("/oidc")) return Response.json({ value: "oidc_jwt" });
      if (u.includes("/v1/template-updates/subscriptions")) {
        subAttempts += 1;
        return new Response("service unavailable", { status: 503 });
      }
      if (u.endsWith("/repos/acme/app")) {
        return Response.json({ default_branch: "main" });
      }
      if (u.includes("/git/ref/tags/release-chain%400.11.0")) {
        return Response.json({ object: { type: "commit", sha: targetCommit } });
      }
      if (u.includes("/git/ref/heads/"))
        return new Response(null, { status: 404 });
      if (u.includes("/pulls?state=open")) return Response.json([]);
      if (u.includes("/issues?state=open")) return Response.json([]);
      return new Response(null, { status: 404 });
    };

    const prevOidcUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    const prevOidcTok = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = "https://oidc.example/oidc";
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "req_token";
    try {
      const result = await prepareUpdater({
        cwd: dir,
        tohaBin,
        fetchImpl: fetchMock,
        env: {
          GITHUB_REPOSITORY: "acme/app",
          GH_TOKEN: "ghs_test",
          TARGET_VERSION: "0.11.0",
          TEMPLATE_UPDATE_UI: "true",
          DISPATCH_SOURCE: "manual",
          GITHUB_STEP_SUMMARY: summaryPath,
        },
      });
      assert.equal(result.outcome, "already-current");
      assert.equal(subAttempts, 3);
      const summary = readFileSync(summaryPath, "utf8");
      assert.match(summary, /503/);
      assert.match(summary, /subscription not active/i);
    } finally {
      if (prevOidcUrl === undefined) {
        delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
      } else {
        process.env.ACTIONS_ID_TOKEN_REQUEST_URL = prevOidcUrl;
      }
      if (prevOidcTok === undefined) {
        delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
      } else {
        process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = prevOidcTok;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reconcileRollingPr recovers merged-and-kept updater branch and orphaned push, refuses human commits, and collapses setup notes", () => {
    const prevCommit = "a".repeat(40);
    const tipSha = "1".repeat(40);
    const humanTipSha = "2".repeat(40);
    const baseHash = "b".repeat(64);
    const branchRecord = {
      installedVersion: "0.9.2",
      commit: prevCommit,
      answers: {},
      recordSha256: "c".repeat(64),
    };

    // 1. Leftover updater branch after merged/closed PR (GitHub default)
    const mergedKept = reconcileRollingPr({
      branchExists: true,
      branchTipSha: tipSha,
      openPr: null,
      latestClosedPr: {
        number: 10,
        head: { sha: tipSha },
        body: buildPrMarker({
          version: "0.9.2",
          commit: prevCommit,
          baseRecordSha256: baseHash,
          headSha: tipSha,
        }),
      },
      prBranchTohaRecord: branchRecord,
      targetVersion: "0.9.3",
      defaultRecordSha256: "d".repeat(64),
      defaultAnswers: {},
    });
    assert.equal(mergedKept.action, "proceed");
    assert.equal(mergedKept.recoveredFrom, "closed-updater-pr");

    // 2. Orphaned push where POST /pulls failed before creating any PR
    const trailer = buildCommitTrailer({
      version: "0.9.2",
      commit: prevCommit,
      baseRecordSha256: baseHash,
    });
    assert.deepEqual(parseCommitTrailer(`chore: update\n\n${trailer}`), {
      version: "0.9.2",
      commit: prevCommit,
      baseRecordSha256: baseHash,
    });
    const orphanedPush = reconcileRollingPr({
      branchExists: true,
      branchTipSha: tipSha,
      branchTipCommit: {
        message: `chore(release-chain): update template to 0.9.2\n\n${trailer}`,
        author: { email: "intentional-release[bot]@users.noreply.github.com" },
        committer: {
          email: "intentional-release[bot]@users.noreply.github.com",
        },
      },
      openPr: null,
      latestClosedPr: null,
      prBranchTohaRecord: branchRecord,
      targetVersion: "0.9.3",
      defaultRecordSha256: "d".repeat(64),
      defaultAnswers: {},
    });
    assert.equal(orphanedPush.action, "proceed");
    assert.equal(orphanedPush.recoveredFrom, "orphaned-updater-push");

    // 2b. Amended commit (bot author + trailer preserved, but maintainer committer) must NOT recover
    const amendedOrphan = reconcileRollingPr({
      branchExists: true,
      branchTipSha: humanTipSha,
      branchTipCommit: {
        message: `chore(release-chain): update template to 0.9.2\n\n${trailer}`,
        author: { email: "intentional-release[bot]@users.noreply.github.com" },
        committer: { email: "maintainer@example.com" },
      },
      openPr: null,
      latestClosedPr: null,
      prBranchTohaRecord: branchRecord,
      targetVersion: "0.9.3",
      defaultRecordSha256: "d".repeat(64),
      defaultAnswers: {},
    });
    assert.equal(amendedOrphan.action, "refuse");
    assert.equal(amendedOrphan.reason, "non-updater-branch");

    // 3. Human commit pushed on top of open updater PR -> refuse (never overwrite)
    const humanCommits = reconcileRollingPr({
      branchExists: true,
      branchTipSha: humanTipSha,
      openPr: {
        number: 11,
        html_url: "https://github.com/acme/app/pull/11",
        body: buildPrMarker({
          version: "0.9.2",
          commit: prevCommit,
          baseRecordSha256: baseHash,
          headSha: tipSha,
        }),
      },
      prBranchTohaRecord: branchRecord,
      targetVersion: "0.9.3",
      defaultRecordSha256: "d".repeat(64),
      defaultAnswers: {},
    });
    assert.equal(humanCommits.action, "refuse");
    assert.equal(humanCommits.reason, "human-commits-on-pr");

    // 4. formatPrBody records head_sha in marker and collapses setup/migration notes
    const prBody = formatPrBody({
      installedVersion: "0.9.2",
      targetVersion: "0.9.3",
      targetCommit: prevCommit,
      baseRecordSha256: baseHash,
      headSha: tipSha,
      mergeChanges: [{ path: ".toha.json", action: "updated" }],
      messages: ["Commit the rendered files. Then set up, once:"],
    });
    assert.equal(parsePrMarker(prBody)?.headSha, tipSha);
    assert.match(
      prBody,
      /<details>\n<summary>Template setup and migration notes<\/summary>/,
    );
    assert.doesNotMatch(prBody, /### Migration notes/);
  });

  test("foreign branch refusal opens a visible tracking issue", async () => {
    const { dir, tohaBin } = makeFixtureRepo("process.exit(0);");
    const createdIssues = [];
    const targetCommit = "e".repeat(40);
    const foreignTip = "9".repeat(40);
    const fetchMock = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith("/repos/acme/app")) {
        return Response.json({ default_branch: "main" });
      }
      if (u.includes("/git/ref/tags/release-chain%400.11.0")) {
        return Response.json({ object: { type: "commit", sha: targetCommit } });
      }
      if (u.includes("/git/ref/heads/")) {
        return Response.json({ object: { sha: foreignTip } });
      }
      if (u.includes("/pulls?state=open")) return Response.json([]);
      if (u.includes("/pulls?state=closed")) return Response.json([]);
      if (u.includes(`/git/commits/${foreignTip}`)) {
        return Response.json({
          message: "manual human branch commit",
          author: { email: "human@example.com" },
        });
      }
      if (u.includes("/contents/.toha.json")) {
        return new Response(null, { status: 404 });
      }
      if (u.includes("/issues?state=open")) return Response.json([]);
      if (u.endsWith("/labels")) return Response.json({}, { status: 201 });
      if (u.endsWith("/issues") && init.method === "POST") {
        createdIssues.push(JSON.parse(init.body));
        return Response.json(
          { html_url: "https://github.com/acme/app/issues/55" },
          { status: 201 },
        );
      }
      return new Response(null, { status: 404 });
    };

    try {
      const result = await prepareUpdater({
        cwd: dir,
        tohaBin,
        fetchImpl: fetchMock,
        env: {
          GITHUB_REPOSITORY: "acme/app",
          GH_TOKEN: "ghs_test",
          TARGET_VERSION: "0.11.0",
          TEMPLATE_UPDATE_UI: "false",
        },
      });
      assert.equal(result.outcome, "refused");
      assert.equal(result.reason, "non-updater-branch");
      assert.equal(createdIssues.length, 1);
      assert.match(createdIssues[0].body, /cannot be safely replaced/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reconcileRollingPr recovers from failed PATCH /pulls after push while preserving newer-version protection", () => {
    const oldCommit = "a".repeat(40);
    const newCommit = "b".repeat(40);
    const oldHead = "1".repeat(40);
    const newHead = "2".repeat(40);
    const baseHash1 = "c".repeat(64);
    const baseHash2 = "d".repeat(64);

    // 1. Newer version pushed to branch (0.8.0), PR PATCH failed so PR still says 0.7.0
    const trailer08 = buildCommitTrailer({
      version: "0.8.0",
      commit: newCommit,
      baseRecordSha256: baseHash1,
    });
    const recNewer = reconcileRollingPr({
      branchExists: true,
      branchTipSha: newHead,
      branchTipCommit: {
        message: `chore(release-chain): update template to 0.8.0\n\n${trailer08}`,
        author: { email: "intentional-release[bot]@users.noreply.github.com" },
        committer: {
          email: "intentional-release[bot]@users.noreply.github.com",
        },
      },
      openPr: {
        number: 20,
        body: buildPrMarker({
          version: "0.7.0",
          commit: oldCommit,
          baseRecordSha256: baseHash1,
          headSha: oldHead,
        }),
      },
      prBranchTohaRecord: {
        installedVersion: "0.8.0",
        commit: newCommit,
        answers: {},
        recordSha256: "e".repeat(64),
      },
      targetVersion: "0.8.0",
      defaultRecordSha256: baseHash1,
      defaultAnswers: {},
    });
    assert.equal(recNewer.action, "proceed");
    assert.equal(recNewer.recoveredFrom, "failed-pr-patch");

    // 2. Same version pushed with updated base_record_sha256, PR PATCH failed (head_sha lags)
    const trailerSame = buildCommitTrailer({
      version: "0.8.0",
      commit: newCommit,
      baseRecordSha256: baseHash2,
    });
    const recSame = reconcileRollingPr({
      branchExists: true,
      branchTipSha: newHead,
      branchTipCommit: {
        message: `chore(release-chain): update template to 0.8.0\n\n${trailerSame}`,
        author: { email: "intentional-release[bot]@users.noreply.github.com" },
        committer: {
          email: "intentional-release[bot]@users.noreply.github.com",
        },
      },
      openPr: {
        number: 20,
        body: buildPrMarker({
          version: "0.8.0",
          commit: newCommit,
          baseRecordSha256: baseHash1,
          headSha: oldHead,
        }),
      },
      prBranchTohaRecord: {
        installedVersion: "0.8.0",
        commit: newCommit,
        answers: {},
        recordSha256: "e".repeat(64),
      },
      targetVersion: "0.8.0",
      defaultRecordSha256: baseHash2,
      defaultAnswers: {},
    });
    assert.equal(recSame.action, "proceed");
    assert.equal(recSame.recoveredFrom, "failed-pr-patch");

    // 2b. Maintainer ran `git commit --amend` on open PR (bot author + trailer kept, committer changed)
    //     Must be treated as human-commits-on-pr on newer target and equal-pr-current on same target.
    const amendedOnPrNewer = reconcileRollingPr({
      branchExists: true,
      branchTipSha: newHead,
      branchTipCommit: {
        message: `chore(release-chain): update template to 0.8.0\n\n${trailerSame}`,
        author: { email: "intentional-release[bot]@users.noreply.github.com" },
        committer: { email: "maintainer@example.com" },
      },
      openPr: {
        number: 20,
        body: buildPrMarker({
          version: "0.8.0",
          commit: newCommit,
          baseRecordSha256: baseHash1,
          headSha: oldHead,
        }),
      },
      prBranchTohaRecord: {
        installedVersion: "0.8.0",
        commit: newCommit,
        answers: {},
        recordSha256: "e".repeat(64),
      },
      targetVersion: "0.9.0",
      defaultRecordSha256: baseHash1,
      defaultAnswers: {},
    });
    assert.equal(amendedOnPrNewer.action, "refuse");
    assert.equal(amendedOnPrNewer.reason, "human-commits-on-pr");

    const amendedOnPrSame = reconcileRollingPr({
      branchExists: true,
      branchTipSha: newHead,
      branchTipCommit: {
        message: `chore(release-chain): update template to 0.8.0\n\n${trailerSame}`,
        author: { email: "intentional-release[bot]@users.noreply.github.com" },
        committer: { email: "maintainer@example.com" },
      },
      openPr: {
        number: 20,
        body: buildPrMarker({
          version: "0.8.0",
          commit: newCommit,
          baseRecordSha256: baseHash1,
          headSha: oldHead,
        }),
      },
      prBranchTohaRecord: {
        installedVersion: "0.8.0",
        commit: newCommit,
        answers: {},
        recordSha256: "e".repeat(64),
      },
      targetVersion: "0.8.0",
      defaultRecordSha256: baseHash1,
      defaultAnswers: {},
    });
    assert.equal(amendedOnPrSame.action, "skip");
    assert.equal(amendedOnPrSame.reason, "equal-pr-current");

    // 3. Strictly newer trailer version (0.9.0) on branch is protected against older target (0.8.0)
    const trailer09 = buildCommitTrailer({
      version: "0.9.0",
      commit: newCommit,
      baseRecordSha256: baseHash1,
    });
    const protectNewer = reconcileRollingPr({
      branchExists: true,
      branchTipSha: newHead,
      branchTipCommit: {
        message: `chore(release-chain): update template to 0.9.0\n\n${trailer09}`,
        author: { email: "intentional-release[bot]@users.noreply.github.com" },
        committer: {
          email: "intentional-release[bot]@users.noreply.github.com",
        },
      },
      openPr: {
        number: 20,
        body: buildPrMarker({
          version: "0.7.0",
          commit: oldCommit,
          baseRecordSha256: baseHash1,
          headSha: oldHead,
        }),
      },
      prBranchTohaRecord: {
        installedVersion: "0.9.0",
        commit: newCommit,
        answers: {},
        recordSha256: "e".repeat(64),
      },
      targetVersion: "0.8.0",
      defaultRecordSha256: baseHash1,
      defaultAnswers: {},
    });
    assert.equal(protectNewer.action, "skip");
    assert.equal(protectNewer.reason, "newer-pr");
  });

  test("publishUpdater against local bare repo recovers failed POST /pulls, writes head_sha, and refuses maintainer commits", async () => {
    const bareDir = mkdtempSync(join(tmpdir(), "template-update-bare-"));
    const workDir = mkdtempSync(join(tmpdir(), "template-update-work-"));
    const targetCommit = "f".repeat(40);
    const baseRecordSha256 = "a".repeat(64);

    try {
      spawnSync("git", ["init", "--bare", "-q", bareDir], { encoding: "utf8" });
      spawnSync("git", ["init", "-q", workDir], { encoding: "utf8" });
      spawnSync("git", ["remote", "add", "origin", bareDir], { cwd: workDir });

      // Create an updater commit with structured trailer + bot author using commit-tree
      const updatedToha = JSON.stringify({
        applications: [
          {
            source: TEMPLATE_SOURCE,
            target: ".",
            template_version: "0.10.0",
            resolved_revision: targetCommit,
            answers: {},
          },
        ],
      });
      writeFileSync(join(workDir, ".toha.json"), updatedToha, "utf8");
      spawnSync("git", ["add", ".toha.json"], { cwd: workDir });
      const treeSha = spawnSync("git", ["write-tree"], {
        cwd: workDir,
        encoding: "utf8",
      }).stdout.trim();
      const trailer = buildCommitTrailer({
        version: "0.10.0",
        commit: targetCommit,
        baseRecordSha256,
      });
      const commitSha = spawnSync(
        "git",
        [
          "commit-tree",
          treeSha,
          "-m",
          `chore(release-chain): update template to 0.10.0\n\n${trailer}`,
        ],
        {
          cwd: workDir,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "intentional-release[bot]",
            GIT_AUTHOR_EMAIL:
              "intentional-release[bot]@users.noreply.github.com",
            GIT_COMMITTER_NAME: "intentional-release[bot]",
            GIT_COMMITTER_EMAIL:
              "intentional-release[bot]@users.noreply.github.com",
          },
        },
      ).stdout.trim();
      spawnSync("git", ["update-ref", "HEAD", commitSha], { cwd: workDir });

      let pullPostStatus = 403;
      let createdPrBody = null;
      let openPr = null;
      let onRefRead = null;
      const createdIssues = [];

      const readBareTip = () => {
        const res = spawnSync(
          "git",
          ["rev-parse", "refs/heads/intentional-release/template-update"],
          { cwd: bareDir, encoding: "utf8" },
        );
        return res.status === 0 ? res.stdout.trim() : null;
      };

      const fetchMock = async (url, init = {}) => {
        const u = String(url);
        const tip = readBareTip();
        if (u.includes("/git/ref/heads/")) {
          if (!tip) return new Response(null, { status: 404 });
          if (onRefRead) {
            const hook = onRefRead;
            onRefRead = null;
            hook();
          }
          return Response.json({ object: { sha: tip } });
        }
        if (u.includes("/pulls?state=open")) {
          return Response.json(openPr ? [openPr] : []);
        }
        if (u.includes("/pulls?state=closed")) {
          return Response.json([]);
        }
        if (u.includes("/git/commits/") && tip) {
          const msg = spawnSync("git", ["show", "-s", "--format=%B", tip], {
            cwd: bareDir,
            encoding: "utf8",
          }).stdout.trim();
          const email =
            tip === commitSha
              ? "intentional-release[bot]@users.noreply.github.com"
              : "maintainer@example.com";
          return Response.json({
            message: msg,
            author: { email },
            committer: { email },
          });
        }
        if (u.includes("/contents/.toha.json") && tip) {
          const raw = spawnSync("git", ["show", `${tip}:.toha.json`], {
            cwd: bareDir,
            encoding: "utf8",
          }).stdout;
          return Response.json({
            content: Buffer.from(raw, "utf8").toString("base64"),
          });
        }
        if (u.endsWith("/pulls") && init.method === "POST") {
          const body = JSON.parse(init.body);
          if (pullPostStatus !== 201) {
            return new Response("forbidden", { status: pullPostStatus });
          }
          createdPrBody = body.body;
          openPr = {
            number: 77,
            html_url: "https://github.com/acme/app/pull/77",
            body: body.body,
          };
          return Response.json(openPr, { status: 201 });
        }
        if (u.includes("/issues?state=open")) return Response.json([]);
        if (u.endsWith("/labels")) return Response.json({}, { status: 201 });
        if (u.endsWith("/issues") && init.method === "POST") {
          createdIssues.push(JSON.parse(init.body));
          return Response.json(
            { html_url: "https://github.com/acme/app/issues/88" },
            { status: 201 },
          );
        }
        return new Response(null, { status: 404 });
      };

      const plan = {
        repo: "acme/app",
        defaultBranch: "main",
        installedVersion: "0.9.0",
        targetVersion: "0.10.0",
        targetCommit,
        baseRecordSha256,
        pushedSha: commitSha,
        defaultAnswers: {},
        mergeChanges: [{ path: ".toha.json", action: "updated" }],
        messages: [],
        serviceOrigin: "https://release.intentional.foo",
        sessionContext: null,
      };

      // 1. Push succeeds to bare repo, then POST /pulls fails with 403 -> throws
      await assert.rejects(
        () =>
          publishUpdater({
            plan,
            cwd: workDir,
            fetchImpl: fetchMock,
            env: { GH_TOKEN: "ghs_ro", WORKFLOW_WRITE_TOKEN: "ghs_rw" },
          }),
        /Failed to create pull request: HTTP 403/,
      );
      assert.equal(readBareTip(), commitSha);

      // 2. Retry after permission fix recovers orphaned push, pushes with lease, and writes head_sha
      pullPostStatus = 201;
      const retryRes = await publishUpdater({
        plan,
        cwd: workDir,
        fetchImpl: fetchMock,
        env: { GH_TOKEN: "ghs_ro", WORKFLOW_WRITE_TOKEN: "ghs_rw" },
      });
      assert.equal(retryRes.outcome, "pr_opened");
      assert.equal(retryRes.prNumber, 77);
      assert.equal(parsePrMarker(createdPrBody)?.headSha, commitSha);

      // 3. Concurrent maintainer commit pushed to remote AFTER ref is read ->
      //    --force-with-lease=refs/heads/intentional-release/template-update:<commitSha>
      //    MUST reject the push and preserve the concurrent commit in the bare repo.
      writeFileSync(join(workDir, "HUMAN.md"), "maintainer fix\n", "utf8");
      spawnSync("git", ["add", "HUMAN.md"], { cwd: workDir });
      const humanTree = spawnSync("git", ["write-tree"], {
        cwd: workDir,
        encoding: "utf8",
      }).stdout.trim();
      const humanCommit = spawnSync(
        "git",
        ["commit-tree", humanTree, "-p", commitSha, "-m", "fix: human tweak"],
        {
          cwd: workDir,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Maintainer",
            GIT_AUTHOR_EMAIL: "maintainer@example.com",
            GIT_COMMITTER_NAME: "Maintainer",
            GIT_COMMITTER_EMAIL: "maintainer@example.com",
          },
        },
      ).stdout.trim();

      // Advance the bare repo right after fetchRollingPrState reads commitSha,
      // while workDir HEAD stays on commitSha (so a plain --force would overwrite it).
      onRefRead = () => {
        const pushHuman = spawnSync(
          "git",
          [
            "push",
            "origin",
            `${humanCommit}:refs/heads/intentional-release/template-update`,
          ],
          { cwd: workDir, encoding: "utf8" },
        );
        assert.equal(pushHuman.status, 0, pushHuman.stderr);
      };
      await assert.rejects(
        () =>
          publishUpdater({
            plan: { ...plan, targetVersion: "0.11.0" },
            cwd: workDir,
            fetchImpl: fetchMock,
            env: { GH_TOKEN: "ghs_ro", WORKFLOW_WRITE_TOKEN: "ghs_rw" },
          }),
        /stale info|rejected|Command failed: git/,
      );
      assert.equal(
        readBareTip(),
        humanCommit,
        "explicit --force-with-lease must preserve concurrent maintainer commit",
      );

      // 4. Subsequent publishUpdater attempt sees humanCommit during pre-push check
      //    and refuses cleanly with human-commits-on-pr + tracking issue.
      const refused = await publishUpdater({
        plan: { ...plan, targetVersion: "0.11.0" },
        cwd: workDir,
        fetchImpl: fetchMock,
        env: { GH_TOKEN: "ghs_ro", WORKFLOW_WRITE_TOKEN: "ghs_rw" },
      });
      assert.equal(refused.outcome, "refused");
      assert.equal(refused.reason, "human-commits-on-pr");
      assert.equal(
        readBareTip(),
        humanCommit,
        "maintainer commit must remain intact in remote",
      );
      assert.equal(createdIssues.length, 1);
      assert.match(createdIssues[0].body, /maintainer commits/i);
    } finally {
      rmSync(bareDir, { recursive: true, force: true });
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
