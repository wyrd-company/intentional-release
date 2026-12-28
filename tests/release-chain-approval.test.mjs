import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import {
  actionlint,
  applied,
  filesIn,
  intentionalAnswers,
  intentionalModel,
  render,
  scratch,
  setupList,
} from "./fixtures/release-chain/render.mjs";

// Tests both opt-in approval paths (`github-environment` and `service`) in the
// release-chain template: rendered workflow graphs and permissions, pre-flight
// environment protection checks, promote-mode claim and cleanup, OIDC service
// requests with retry/refusal and best-effort abandon handling, and partial
// multi-unit releases skipping smoke jobs.

const approvalSchema = JSON.parse(
  readFileSync(
    new URL(
      "../docs/specifications/release-approval.schema.v4.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const ajv = new Ajv2020({ allErrors: true, strictTypes: false });
ajv.addSchema(approvalSchema);
const assertSchema = (definition, value) => {
  const validate = ajv.getSchema(`${approvalSchema.$id}#/$defs/${definition}`);
  assert.ok(validate, `schema defines ${definition}`);
  assert.ok(validate(value), ajv.errorsText(validate.errors));
};

const gitHome = mkdtempSync(join(scratch, "approval-git-home-"));
const gitEnv = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: join(gitHome, "gitconfig"),
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
writeFileSync(
  gitEnv.GIT_CONFIG_GLOBAL,
  "[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n",
);

const run = (command, args, { cwd, env, input } = {}) => {
  const result = spawnSync(command, args, {
    cwd,
    input,
    encoding: "utf8",
    env: { ...process.env, ...gitEnv, ...env },
  });
  assert.ifError(result.error);
  return result;
};
const ok = (command, args, options) => {
  const result = run(command, args, options);
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")}: ${result.stdout}${result.stderr}`,
  );
  return result.stdout.trim();
};

const runAsync = (command, args, { cwd, env } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...gitEnv, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });

const temp = (label) => mkdtempSync(join(scratch, `approval-${label}-`));
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

const workflowOf = (rendered, file) =>
  JSON.parse(
    ok("yq", [
      "-o=json",
      ".",
      join(rendered.target, ".github/workflows", file),
    ]),
  );

const renderApproval = (overrides = {}) =>
  applied({
    release_model: intentionalModel,
    ...intentionalAnswers,
    ...overrides,
  });

const afterGuard =
  "!failure() && !cancelled() && needs.claim.outputs.claimed == 'true' && needs.build.result == 'success'";

describe("github-environment approval path rendering", () => {
  const hooks = [
    "docs publish-docs.yml intentional-docs follows=github-release tag-input=ref secrets=DOCS_KEY",
  ];
  const rendered = renderApproval({
    approval: true,
    approval_path: "github-environment",
    approval_environment: "production",
    hooks,
  });

  test("wires pre-flight environment checks in version.yml and release.yml and applies #262 Option A direct first-wave gating", () => {
    assert.equal(
      filesIn(rendered.target).includes(".github/workflows/promote.yml"),
      false,
    );
    assert.equal(
      filesIn(rendered.target).includes(
        ".github/actions/intentional-release/release/check-environment.sh",
      ),
      true,
    );

    const version = workflowOf(rendered, "version.yml");
    const cutStep = version.jobs.cut.steps.find((step) => step.id === "cut");
    assert.equal(cutStep.with["approval-environment"], "production");
    assert.equal(cutStep.with["hooks-caller"], undefined);
    assert.equal(version.jobs.cut.permissions.actions, "read");

    const release = workflowOf(rendered, "release.yml");
    assert.deepEqual(release.jobs.claim.permissions, {
      contents: "write",
      actions: "read",
    });
    const envStep = release.jobs.claim.steps.find(
      (step) => step.name === "Check the approval environment",
    );
    assert.ok(envStep);
    assert.equal(envStep.if, "steps.claim.outputs.claimed == 'true'");
    assert.equal(envStep.env.APPROVAL_ENVIRONMENT, "production");
    assert.equal(
      envStep.run,
      'bash .github/actions/intentional-release/release/check-environment.sh "$APPROVAL_ENVIRONMENT"',
    );

    const smokes = intentionalAnswers.targets.map(
      (target) => `smoke-${target}`,
    );
    // Pre-approval download-publish runs before the approval gate for npm.
    const downloadPublish = release.jobs["download-publish"];
    assert.ok(downloadPublish);
    assert.deepEqual(downloadPublish.needs, ["claim", "build", ...smokes]);
    assert.deepEqual(downloadPublish.permissions, { contents: "write" });
    assert.equal(downloadPublish.environment, undefined);

    // Fallback approve runs only when no first-wave target is carried or a
    // hook's prerequisite is absent (multi-unit release with docs hook).
    const approve = release.jobs.approve;
    assert.ok(approve);
    assert.deepEqual(approve.needs, [
      "claim",
      "build",
      ...smokes,
      "download-publish",
    ]);
    assert.match(
      approve.if.replace(/\s+/g, " "),
      new RegExp(`^${afterGuard.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    );
    assert.equal(approve.environment, "production");
    assert.equal(approve["runs-on"], "ubuntu-latest");
    assert.deepEqual(approve.permissions, {});
    assert.equal(approve.uses, undefined);

    // Self-gated publishers (github-release, crates-io, npm) do NOT depend on
    // approve so first-wave jobs enter waiting simultaneously for 1-click approval.
    for (const id of [
      "publish-github-release",
      "publish-crates-io",
      "publish-npm",
    ]) {
      assert.equal(
        release.jobs[id].needs.includes("approve"),
        false,
        `${id} gates directly on environment instead of waiting on approve`,
      );
      assert.ok(
        release.jobs[id].needs.includes("download-publish"),
        `${id} waits for download-publish`,
      );
    }
    // publish-npm drops contents: write on github-environment (download moved to download-publish).
    assert.deepEqual(release.jobs["publish-npm"].permissions, {
      contents: "read",
      "id-token": "write",
    });

    // Non-self-gated second-wave targets, hooks, notes, announce, and end keep approve in needs.
    for (const id of [
      "publish-homebrew",
      "publish-github-action-major-tag",
      "hook-docs",
      "publish-notes",
      "announce",
      "end",
    ]) {
      assert.ok(
        release.jobs[id].needs.includes("approve"),
        `${id} needs approve`,
      );
    }

    // First-wave github-release publish job carries environment directly;
    // second-wave homebrew does not.
    assert.equal(
      workflowOf(rendered, "publish-github-release.yml").jobs.publish
        .environment,
      "production",
    );
    assert.equal(
      workflowOf(rendered, "publish-homebrew.yml").jobs.publish.environment,
      undefined,
    );

    const abandon = workflowOf(rendered, "abandon.yml");
    assert.deepEqual(abandon.jobs.abandon.permissions, {
      contents: "write",
      actions: "write",
    });
    assert.equal(abandon.jobs.abandon.steps.length, 2);
  });

  test("omits standalone approve job completely on single-unit first-wave publish-only repo (#262 Option A)", () => {
    const singleUnitModel = structuredClone(intentionalModel);
    delete singleUnitModel.release_units["intentional-docs"];
    const singleRun = applied({
      release_model: singleUnitModel,
      targets: ["npm"],
      npm_unit: "intentional",
      npm_packages: ["@wyrd-company/intentional"],
      announce: false,
      approval: true,
      approval_path: "github-environment",
      approval_environment: "production",
    });
    const release = workflowOf(singleRun, "release.yml");
    assert.equal(release.jobs.approve, undefined);
    assert.ok(release.jobs["download-publish"]);
    assert.deepEqual(release.jobs["download-publish"].permissions, {
      contents: "write",
    });
    assert.deepEqual(release.jobs["publish-npm"].permissions, {
      contents: "read",
      "id-token": "write",
    });
    assert.deepEqual(release.jobs["publish-npm"].needs, [
      "claim",
      "build",
      "smoke-npm",
      "download-publish",
    ]);
    const publishNpm = workflowOf(singleRun, "publish-npm.yml");
    assert.equal(publishNpm.jobs.download, undefined);
    assert.equal(publishNpm.jobs.publish.environment, "production");
    assert.equal(publishNpm.jobs.publish.needs, undefined);
    assert.equal(publishNpm.jobs.served.needs, "publish");
  });

  test("binds publish-npm.yml and publish-crates-io.yml OIDC jobs to the approval environment and moves download pre-gate (#262 Option A)", () => {
    const checkRegistryEnvironments = (overrides, expectedEnv) => {
      const run = renderApproval({
        targets: ["github-release", "npm", "crates-io"],
        crates_io_unit: "intentional",
        crates_io_packages: ["intentional-core", "intentional-cli"],
        npm_unit: "intentional",
        npm_packages: ["@wyrd-company/intentional"],
        ...overrides,
      });
      const npm = workflowOf(run, "publish-npm.yml");
      const crates = workflowOf(run, "publish-crates-io.yml");
      assert.equal(npm.jobs.publish.environment, expectedEnv);
      if (expectedEnv) {
        assert.equal(npm.jobs.download, undefined);
        assert.equal(npm.jobs.publish.needs, undefined);
        assert.equal(npm.jobs.served.needs, "publish");
        const rel = workflowOf(run, "release.yml");
        assert.ok(rel.jobs["download-publish"]);
        assert.equal(rel.jobs["download-publish"].environment, undefined);
        assert.deepEqual(rel.jobs["publish-npm"].permissions, {
          contents: "read",
          "id-token": "write",
        });
      } else {
        assert.ok(npm.jobs.download);
        assert.equal(npm.jobs.download.environment, undefined);
      }
      assert.equal(npm.jobs.served.environment, undefined);
      assert.equal(crates.jobs.publish.environment, expectedEnv);
      assert.equal(crates.jobs.served.environment, undefined);

      const setup = setupList(run.result);
      const envLine = setup.find((line) =>
        line.startsWith("- Before merging or enabling release workflows,"),
      );
      const cratesLine = setup.find((line) =>
        line.startsWith("- On crates.io,"),
      );
      const npmLine = setup.find((line) => line.startsWith("- On npmjs.com,"));
      assert.ok(cratesLine);
      assert.ok(npmLine);
      if (expectedEnv) {
        assert.ok(envLine);
        assert.match(
          envLine,
          new RegExp(
            `First-wave publish jobs enter ${expectedEnv} simultaneously after pre-approval staging so one review approves them together`,
          ),
        );
        assert.match(
          cratesLine,
          new RegExp(
            `the workflow release\\.yml with the environment ${expectedEnv} to each crate:`,
          ),
        );
        assert.match(
          cratesLine,
          /If a trusted publisher for this repository and release\.yml already exists without that environment, delete or replace it so unscoped runs cannot publish\./,
        );
        assert.match(
          npmLine,
          new RegExp(
            `the workflow release\\.yml with the environment ${expectedEnv} to each package,`,
          ),
        );
        assert.match(
          npmLine,
          /If a trusted publisher for this repository and release\.yml already exists without that environment, delete it and create the scoped one in its place so unscoped runs cannot publish\./,
        );
      } else {
        assert.equal(cratesLine.includes("with the environment"), false);
        assert.equal(cratesLine.includes("already exists without"), false);
        assert.equal(npmLine.includes("with the environment"), false);
        assert.equal(npmLine.includes("already exists without"), false);
      }
      actionlint(run.target);
    };

    checkRegistryEnvironments(
      {
        approval: true,
        approval_path: "github-environment",
        approval_environment: "production",
      },
      "production",
    );
    checkRegistryEnvironments(
      {
        approval: true,
        approval_path: "github-environment",
        approval_environment: "release-prod",
      },
      "release-prod",
    );
    checkRegistryEnvironments(
      {
        approval: true,
        approval_path: "github-environment",
        deploy_target: "cloudflare-worker",
        cloudflare_worker_unit: "intentional",
        cloudflare_worker_config: "wrangler.jsonc",
        environments: "staging production",
        cloudflare_worker_verify: "./.github/actions/verify-worker",
      },
      "production",
    );
    checkRegistryEnvironments(
      {
        approval: true,
        approval_path: "service",
      },
      undefined,
    );
    checkRegistryEnvironments({ approval: false }, undefined);
  });

  test("rejects approval environment names with crates.io forbidden characters when crates-io is selected", () => {
    const refused = render({
      release_model: intentionalModel,
      ...intentionalAnswers,
      targets: ["github-release", "crates-io"],
      crates_io_unit: "intentional",
      crates_io_packages: ["intentional-core"],
      approval: true,
      approval_path: "github-environment",
      approval_environment: "Release, production",
    });
    assert.equal(refused.result.status, "ended");
    assert.equal(refused.result.kind, "stop");
    assert.match(
      refused.result.label,
      /crates\.io trusted publishing refuses environment names/,
    );

    const allowedWithoutCrates = applied({
      release_model: intentionalModel,
      ...intentionalAnswers,
      targets: ["github-release", "npm"],
      npm_unit: "intentional",
      npm_packages: ["@wyrd-company/intentional"],
      approval: true,
      approval_path: "github-environment",
      approval_environment: "Release, production",
    });
    assert.equal(
      workflowOf(allowedWithoutCrates, "publish-npm.yml").jobs.publish
        .environment,
      "Release, production",
    );
  });
});

describe("service approval path rendering", () => {
  const hooks = [
    "docs publish-docs.yml intentional-docs follows=github-release tag-input=ref permissions=contents:read,pages:write secrets=DOCS_KEY",
  ];
  const rendered = renderApproval({
    approval: true,
    approval_path: "service",
    keep_staged_files: true,
    hooks,
  });

  test("omits the staged file retention flag by default", () => {
    const defaultAnswers = renderApproval({
      approval: true,
      approval_path: "service",
    });
    const notes = workflowOf(defaultAnswers, "promote.yml").jobs[
      "publish-notes"
    ];
    assert.equal(notes.steps[1].env.KEEP_STAGED_FILES, undefined);
  });

  test("splits release.yml at request-approval and renders promote.yml with all publish, hook, announce and end jobs", () => {
    const paths = filesIn(rendered.target);
    assert.ok(paths.includes(".github/workflows/promote.yml"));
    assert.equal(
      paths.includes(
        ".github/actions/intentional-release/release/check-environment.sh",
      ),
      false,
    );

    const version = workflowOf(rendered, "version.yml");
    const cutStep = version.jobs.cut.steps.find((step) => step.id === "cut");
    assert.equal(cutStep.with["approval-environment"], undefined);
    assert.equal(cutStep.with["hooks-caller"], "promote.yml");

    const smokes = intentionalAnswers.targets.map(
      (target) => `smoke-${target}`,
    );
    const release = workflowOf(rendered, "release.yml");
    assert.deepEqual(Object.keys(release.jobs), [
      "claim",
      "build",
      ...smokes,
      "request-approval",
    ]);
    assert.deepEqual(release.jobs.claim.permissions, { contents: "write" });

    const req = release.jobs["request-approval"];
    assert.deepEqual(req.needs, ["claim", "build", ...smokes]);
    assert.equal(req.if.replace(/\s+/g, " "), afterGuard);
    assert.equal(req["runs-on"], "ubuntu-latest");
    assert.deepEqual(req.permissions, { "id-token": "write" });
    assert.equal(req.uses, undefined);
    // Template-owned inline script with no repository checkout so id-token: write
    // alone works in private repositories.
    assert.equal(req.steps.length, 1);
    assert.equal(req.steps[0].uses, undefined);
    assert.deepEqual(req.steps[0].env, {
      RELEASE: `\${{ inputs.release }}`,
      PLAN: `\${{ inputs.plan }}`,
      COMMIT: `\${{ needs.build.outputs.commit }}`,
      STAGED: `\${{ needs.build.outputs.staged }}`,
      DRAFT_RELEASE_URL: `\${{ needs.build.outputs.draft-url }}`,
      RELEASE_NOTES: `\${{ needs.build.outputs.release-notes }}`,
    });

    // No publish secrets or destination workflows live in release.yml.
    const releaseText = rendered.text(".github/workflows/release.yml");
    assert.doesNotMatch(
      releaseText,
      /FORMULAE_PUBLISH_KEY|INTENTIONAL_ANNOUNCEMENT_SECRET|DOCS_KEY|publish-|hook-/,
    );

    const promote = workflowOf(rendered, "promote.yml");
    assert.deepEqual(Object.keys(promote.on), ["workflow_dispatch"]);
    assert.deepEqual(Object.keys(promote.on.workflow_dispatch.inputs).sort(), [
      "commit",
      "plan",
      "release",
      "staged",
    ]);
    for (const input of Object.values(promote.on.workflow_dispatch.inputs)) {
      assert.equal(input.required, true);
      assert.equal(input.type, "string");
    }
    assert.deepEqual(promote.concurrency, release.concurrency);
    assert.deepEqual(promote.permissions, {});

    assert.deepEqual(Object.keys(promote.jobs), [
      "claim",
      ...intentionalAnswers.targets.map((target) => `publish-${target}`),
      "hook-docs",
      "publish-notes",
      "announce",
      "end",
    ]);
    const notes = promote.jobs["publish-notes"];
    assert.deepEqual(notes.needs, [
      "claim",
      ...intentionalAnswers.targets.map((target) => `publish-${target}`),
      "hook-docs",
    ]);
    assert.equal(
      notes.if.replace(/\s+/g, " "),
      "!failure() && !cancelled() && needs.claim.outputs.claimed == 'true' && !fromJSON(inputs.plan).targets['github-release']",
    );
    assert.equal(notes.steps[1].env.STAGED, `\${{ inputs.staged }}`);
    assert.equal(notes.steps[1].env.KEEP_STAGED_FILES, "true");
    for (const id of ["announce", "end"])
      assert.ok(promote.jobs[id].needs.includes("publish-notes"), id);
    assert.deepEqual(promote.jobs.claim.permissions, { contents: "write" });
    assert.equal(
      promote.jobs.claim.steps[1].run,
      'bash .github/actions/intentional-release/release/claim.sh "$RELEASE" "$PLAN" promote',
    );
    assert.equal(
      promote.jobs.claim.steps[1].env.COMMIT,
      `\${{ inputs.commit }}`,
    );

    assert.deepEqual(promote.jobs["publish-github-release"].with, {
      release: `\${{ inputs.release }}`,
      staged: `\${{ inputs.staged }}`,
    });
    assert.deepEqual(promote.jobs["publish-github-action-major-tag"].with, {
      release: `\${{ inputs.release }}`,
      commit: `\${{ inputs.commit }}`,
    });
    assert.deepEqual(promote.jobs["publish-npm"].permissions, {
      contents: "write",
      "id-token": "write",
    });
    assert.deepEqual(promote.jobs["publish-crates-io"].permissions, {
      contents: "read",
      "id-token": "write",
    });
    assert.deepEqual(promote.jobs["publish-homebrew"].secrets, {
      FORMULAE_PUBLISH_KEY: `\${{ secrets.FORMULAE_PUBLISH_KEY }}`,
    });
    assert.deepEqual(promote.jobs["hook-docs"].needs, [
      "claim",
      "publish-github-release",
    ]);
    assert.deepEqual(promote.jobs["hook-docs"].with, {
      ref: `\${{ fromJSON(needs.claim.outputs.tags)['intentional-docs'] }}`,
    });
    assert.deepEqual(promote.jobs["hook-docs"].secrets, {
      DOCS_KEY: `\${{ secrets.DOCS_KEY }}`,
    });
    assert.deepEqual(promote.jobs["hook-docs"].permissions, {
      contents: "read",
      pages: "write",
    });
    assert.deepEqual(promote.jobs.announce.secrets, {
      INTENTIONAL_ANNOUNCEMENT_SECRET: `\${{ secrets.INTENTIONAL_ANNOUNCEMENT_SECRET }}`,
    });
    assert.deepEqual(promote.jobs.end.permissions, {
      contents: "write",
      actions: "write",
    });

    const abandon = workflowOf(rendered, "abandon.yml");
    assert.deepEqual(abandon.concurrency, release.concurrency);
    assert.deepEqual(abandon.jobs.abandon.permissions, {
      contents: "write",
      actions: "write",
      "id-token": "write",
    });
    assert.equal(abandon.jobs.abandon.steps[1].id, "abandon");
    assert.equal(
      abandon.jobs.abandon.steps[2].name,
      "Notify approval service of abandonment",
    );
    assert.deepEqual(abandon.jobs.abandon.steps[2].env, {
      RELEASE: `\${{ inputs.release }}`,
      COMMIT: `\${{ steps.abandon.outputs.commit }}`,
    });
  });

  test("hooks.sh checks hook secrets and limits against promote.yml on the service path and ignores unrelated promote.yml on non-service paths", () => {
    const workflows = join(rendered.target, ".github/workflows");
    const docs = join(workflows, "publish-docs.yml");
    const hooksScript = join(
      rendered.target,
      ".github/actions/intentional-release/cut/hooks.sh",
    );
    writeFileSync(
      docs,
      [
        "on:",
        "  workflow_call:",
        "    inputs:",
        "      ref:",
        "        type: string",
        "    secrets:",
        "      DOCS_KEY:",
        "        required: true",
        "jobs:",
        "  docs:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: echo docs",
        "",
      ].join("\n"),
    );
    const valid = run("bash", [
      hooksScript,
      rendered.target,
      "direct",
      "promote.yml",
    ]);
    assert.equal(valid.status, 0, valid.stdout + valid.stderr);

    writeFileSync(
      docs,
      [
        "on:",
        "  workflow_call:",
        "    inputs:",
        "      ref:",
        "        type: string",
        "    secrets:",
        "      DOCS_KEY:",
        "        required: true",
        "      EXTRA_REQUIRED:",
        "        required: true",
        "jobs:",
        "  docs:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: echo docs",
        "",
      ].join("\n"),
    );
    const missing = run("bash", [
      hooksScript,
      rendered.target,
      "direct",
      "promote.yml",
    ]);
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /omits required secrets: EXTRA_REQUIRED/);

    // On approval: false and github-environment, an unrelated or retained
    // promote.yml on disk must NOT cause hooks.sh to check promote.yml instead
    // of release.yml.
    for (const overrides of [
      { approval: false },
      { approval: true, approval_path: "github-environment" },
    ]) {
      const nonService = renderApproval({ ...overrides, hooks });
      const nonServiceWorkflows = join(nonService.target, ".github/workflows");
      const nonServiceHooks = join(
        nonService.target,
        ".github/actions/intentional-release/cut/hooks.sh",
      );
      writeFileSync(
        join(nonServiceWorkflows, "publish-docs.yml"),
        [
          "on:",
          "  workflow_call:",
          "    inputs:",
          "      ref:",
          "        type: string",
          "    secrets:",
          "      DOCS_KEY:",
          "        required: true",
          "jobs:",
          "  docs:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: echo docs",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(nonServiceWorkflows, "promote.yml"),
        [
          "on: workflow_dispatch",
          "jobs:",
          "  unrelated:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: echo unrelated",
          "",
        ].join("\n"),
      );
      const checked = run("bash", [
        nonServiceHooks,
        nonService.target,
        "direct",
      ]);
      assert.equal(
        checked.status,
        0,
        `${JSON.stringify(overrides)}: ${checked.stdout}${checked.stderr}`,
      );
    }
  });
});

describe("pre-flight GitHub environment check", () => {
  const rendered = renderApproval({
    approval: true,
    approval_path: "github-environment",
    approval_environment: "production",
  });
  const checkScript = join(
    rendered.target,
    ".github/actions/intentional-release/release/check-environment.sh",
  );

  const runCheck = (envName, { status = 0, body = "" } = {}) => {
    const dir = temp("env-check");
    const bin = join(dir, "bin");
    const log = join(dir, "gh.log");
    const summary = join(dir, "summary");
    mkdirSync(bin);
    writeFileSync(log, "");
    writeFileSync(summary, "");
    writeFileSync(join(dir, "response.txt"), body);
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/usr/bin/env bash",
        'printf \'%s\\n\' "$*" >>"$GH_LOG"',
        'cat "$GH_RESPONSE"',
        `exit ${status}`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const result = run("bash", [checkScript, envName], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "wyrd-company/example",
        GITHUB_STEP_SUMMARY: summary,
        GH_LOG: log,
        GH_RESPONSE: join(dir, "response.txt"),
      },
    });
    return {
      ...result,
      gh: readFileSync(log, "utf8").trim(),
      summary: readFileSync(summary, "utf8"),
    };
  };

  test("accepts an environment with required_reviewers and URL-encodes the environment name", () => {
    const res = runCheck("prod/us east", {
      status: 0,
      body: JSON.stringify({
        name: "prod/us east",
        can_admins_bypass: false,
        protection_rules: [
          { type: "wait_timer", wait_timer: 5 },
          {
            type: "required_reviewers",
            reviewers: [{ type: "User", reviewer: { id: 1, login: "alice" } }],
          },
        ],
      }),
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(
      res.gh,
      "api --method GET repos/wyrd-company/example/environments/prod%2Fus%20east",
    );
    assert.match(res.stdout, /Verified GitHub environment 'prod\/us east'/);
  });

  test("refuses a missing environment, an unprotected environment, or an API error", () => {
    const missing = runCheck("production", {
      status: 1,
      body: '{"message":"Not Found"}\ngh: Not Found (HTTP 404)\n',
    });
    assert.equal(missing.status, 1);
    assert.match(
      missing.stdout,
      /::error::GitHub environment 'production' does not exist/,
    );
    assert.match(missing.summary, /production/);

    for (const [label, body] of [
      ["empty protection_rules", { name: "production", protection_rules: [] }],
      ["missing protection_rules", { name: "production" }],
      [
        "wait_timer only",
        {
          name: "production",
          protection_rules: [{ type: "wait_timer", wait_timer: 10 }],
        },
      ],
      [
        "required_reviewers with empty reviewers",
        {
          name: "production",
          protection_rules: [{ type: "required_reviewers", reviewers: [] }],
        },
      ],
    ]) {
      const unprotected = runCheck("production", {
        status: 0,
        body: JSON.stringify(body),
      });
      assert.equal(unprotected.status, 1, label);
      assert.match(
        unprotected.stdout,
        /::error::GitHub environment 'production' .* has no required_reviewers protection rule/,
        label,
      );
    }

    const forbidden = runCheck("production", {
      status: 1,
      body: "gh: Resource not accessible by integration (HTTP 403)\n",
    });
    assert.equal(forbidden.status, 1);
    assert.match(
      forbidden.stdout,
      /::error::Could not verify GitHub environment 'production'/,
    );
  });

  test("cut.sh runs the pre-flight environment check before tagging or pushing anything", () => {
    const root = temp("cut-env-preflight");
    const origin = join(root, "origin.git");
    const work = join(root, "work");
    const bin = join(root, "bin");
    const workDir = join(root, "cut-work");
    const output = join(root, "output");
    mkdirSync(bin);
    writeFileSync(output, "");
    ok("git", ["init", "--quiet", "--bare", origin]);
    ok("git", ["init", "--quiet", work]);
    mkdirSync(join(work, ".github/intentional"), { recursive: true });
    mkdirSync(join(work, ".github/workflows"), { recursive: true });
    mkdirSync(join(work, ".intentional"), { recursive: true });
    writeFileSync(
      join(work, ".github/intentional/plan.json"),
      JSON.stringify({ targets: {}, workflows: { built: "build.yml" } }),
    );
    writeFileSync(
      join(work, ".intentional/release-model.json"),
      JSON.stringify(intentionalModel),
    );
    writeFileSync(
      join(work, ".github/workflows/release.yml"),
      "on: workflow_dispatch\njobs:\n  build: {uses: ./.github/workflows/build.yml}\n",
    );
    writeFileSync(
      join(work, ".github/workflows/build.yml"),
      "on: workflow_call\njobs:\n  b: {runs-on: ubuntu-latest, steps: [{run: echo b}]}\n",
    );
    ok("git", ["add", "-A"], { cwd: work });
    ok("git", ["commit", "--quiet", "-m", "initial"], { cwd: work });
    ok("git", ["remote", "add", "origin", origin], { cwd: work });
    ok("git", ["push", "--quiet", "origin", "main"], { cwd: work });
    const baseHead = ok("git", ["rev-parse", "main"], { cwd: origin });

    // Fake intentional CLI with 1 pending intent that applies cleanly.
    writeFileSync(
      join(bin, "intentional"),
      [
        "#!/usr/bin/env bash",
        'args=("$@")',
        `while [[ "\${args[0]:-}" == --directory ]]; do args=("\${args[@]:2}"); done`,
        `case "\${args[0]}" in`,
        '  status) echo \'{"intents":[{"id":"1"}]}\' ;;',
        '  plan) echo \'{"release_units":[{"id":"intentional","new_version":"0.7.0","release_notes":"## 0.7.0\\n\\n- Change"}],"tags":[{"release_unit":"intentional","role":"primary","name":"0.7.0"}]}\' ;;',
        '  apply) echo "0.7.0" > VERSION ;;',
        '  tag) echo "SHOULD NOT TAG" >&2; exit 99 ;;',
        '  *) echo "unexpected intentional $*" >&2; exit 2 ;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    // Fake gh returning 404 for the missing environment.
    writeFileSync(
      join(bin, "gh"),
      '#!/usr/bin/env bash\necho "gh: Not Found (HTTP 404)" >&2\nexit 1\n',
      { mode: 0o755 },
    );

    const cutScript = join(
      rendered.target,
      ".github/actions/intentional-release/cut/cut.sh",
    );
    const result = run("bash", [cutScript, "direct", "main", workDir], {
      cwd: work,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "wyrd-company/example",
        GITHUB_RUN_ID: "42",
        GITHUB_OUTPUT: output,
        APPROVAL_ENVIRONMENT: "production",
      },
    });
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /::error::GitHub environment 'production' does not exist/,
    );
    assert.doesNotMatch(result.stderr, /SHOULD NOT TAG/);
    // Origin was never mutated: no version commit, no tag, no in-flight mark.
    assert.equal(ok("git", ["rev-parse", "main"], { cwd: origin }), baseHead);
    assert.equal(ok("git", ["tag", "-l"], { cwd: origin }), "");
    assert.equal(
      run(
        "git",
        [
          "rev-parse",
          "--verify",
          "--quiet",
          "refs/heads/intentional-release/in-flight",
        ],
        { cwd: origin },
      ).status,
      1,
    );
  });
});

// Helper bare repository + worktree for claim.sh (promote mode) and end.sh tests.
const releaseRepository = () => {
  const root = temp("repo");
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  ok("git", ["init", "--quiet", "--bare", origin]);
  ok("git", ["init", "--quiet", work]);
  ok("git", ["commit", "--quiet", "--allow-empty", "-m", "Earlier"], {
    cwd: work,
  });
  const earlier = ok("git", ["rev-parse", "HEAD"], { cwd: work });
  ok("git", ["commit", "--quiet", "--allow-empty", "-m", "Release"], {
    cwd: work,
  });
  const commit = ok("git", ["rev-parse", "HEAD"], { cwd: work });
  ok("git", ["tag", "app@1.0.0"], { cwd: work });
  ok("git", ["tag", "-a", "docs@2.0.0", "-m", "Docs", commit], { cwd: work });
  ok("git", ["remote", "add", "origin", origin], { cwd: work });
  ok("git", ["push", "--quiet", "origin", "main", "app@1.0.0", "docs@2.0.0"], {
    cwd: work,
  });
  const output = join(root, "output");
  const summary = join(root, "summary");
  writeFileSync(output, "");
  writeFileSync(summary, "");
  const remote = (args) => ok("git", args, { cwd: origin });
  const ref = (name) => {
    const found = run("git", ["rev-parse", "--verify", "--quiet", name], {
      cwd: origin,
    });
    return found.status === 0 ? found.stdout.trim() : "";
  };
  const hook = (name, body) => {
    const path = join(origin, "hooks", name);
    writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path, 0o755);
  };
  const env = (overrides = {}) => ({
    GITHUB_SHA: commit,
    GITHUB_RUN_ID: "501",
    GITHUB_REF: "refs/tags/app@1.0.0",
    GITHUB_REPOSITORY: "example/app",
    GITHUB_SERVER_URL: "https://github.com",
    GH_TOKEN: "token",
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
    ...overrides,
  });
  const read = () => ({
    output: readFileSync(output, "utf8"),
    summary: readFileSync(summary, "utf8"),
  });
  const clear = () => {
    writeFileSync(output, "");
    writeFileSync(summary, "");
  };
  return {
    root,
    origin,
    work,
    commit,
    earlier,
    mark: "refs/heads/intentional-release/in-flight",
    claim: `refs/intentional-release/claim/${commit}`,
    promote: `refs/intentional-release/promote/${commit}`,
    remote,
    ref,
    hook,
    env,
    read,
    clear,
  };
};

describe("claim.sh promote mode and end.sh promote ref cleanup", () => {
  const rendered = renderApproval({
    approval: true,
    approval_path: "service",
  });
  const claimScript = join(
    rendered.target,
    ".github/actions/intentional-release/release/claim.sh",
  );
  const endScript = join(
    rendered.target,
    ".github/actions/intentional-release/release/end.sh",
  );
  const plan = JSON.stringify({
    units: [
      { id: "app", version: "1.0.0", tag: "app@1.0.0" },
      { id: "docs", version: "2.0.0", tag: "docs@2.0.0" },
    ],
    targets: {},
  });

  const runClaimPromote = (repository, overrides = {}) =>
    run("bash", [claimScript, "app@1.0.0", plan, "promote"], {
      cwd: repository.work,
      env: repository.env({ COMMIT: repository.commit, ...overrides }),
    });

  const runEnd = (repository, overrides = {}, args = ["app@1.0.0", "main"]) => {
    const bin = temp("end-gh");
    const log = join(bin, "log");
    writeFileSync(log, "");
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/usr/bin/env bash",
        'printf \'%s\\n\' "$*" >>"$GH_LOG"',
        'echo \'{"workflow_run_id":999,"html_url":"https://github.com/example/app/actions/runs/999"}\'',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const result = run("bash", [endScript, ...args], {
      cwd: repository.work,
      env: repository.env({
        PATH: `${bin}:${process.env.PATH}`,
        GH_LOG: log,
        ...overrides,
      }),
    });
    return { ...result, gh: readFileSync(log, "utf8") };
  };

  test("claim.sh promote creates refs/intentional-release/promote/<sha> alongside claim/<sha>, deduplicates retries, and refuses races", () => {
    const repository = releaseRepository();
    repository.remote(["update-ref", repository.mark, repository.commit]);
    // Phase 1 already created refs/intentional-release/claim/<sha>.
    const phase1 = run("bash", [claimScript, "app@1.0.0", plan], {
      cwd: repository.work,
      env: repository.env({ GITHUB_RUN_ID: "400" }),
    });
    assert.equal(phase1.status, 0, phase1.stdout + phase1.stderr);
    assert.match(repository.ref(repository.claim), /^[0-9a-f]{40}$/);

    // Phase 2 promotion claim succeeds while Phase 1 claim still exists.
    repository.clear();
    const first = runClaimPromote(repository, { GITHUB_RUN_ID: "501" });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(
      repository.read().output,
      'tags={"app":"app@1.0.0","docs":"docs@2.0.0"}\nclaimed=true\n',
    );
    const record = repository.ref(repository.promote);
    assert.match(record, /^[0-9a-f]{40}$/);
    assert.equal(
      repository.remote(["log", "-1", "--format=%P|%T|%s", record]),
      `|${repository.remote(["mktree"])}|Claim promotion of release app@1.0.0 at ${repository.commit} for workflow run 501`,
    );

    // Same run re-attempt retains the promotion claim.
    repository.clear();
    const retry = runClaimPromote(repository, {
      GITHUB_RUN_ID: "501",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    });
    assert.equal(retry.status, 0, retry.stdout + retry.stderr);
    assert.match(retry.stdout, /An earlier attempt of this run created/);
    assert.equal(repository.ref(repository.promote), record);

    // Duplicate promotion run from another run ID claims nothing.
    repository.clear();
    const second = runClaimPromote(repository, { GITHUB_RUN_ID: "502" });
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.equal(repository.read().output, "claimed=false\n");
    assert.match(
      repository.read().summary,
      /Run https:\/\/github\.com\/example\/app\/actions\/runs\/501 holds the promotion of release app@1\.0\.0/,
    );
    assert.equal(repository.ref(repository.promote), record);
  });

  test("claim.sh promote refuses mismatched COMMIT input and skips an abandoned release", () => {
    const repository = releaseRepository();
    repository.remote(["update-ref", repository.mark, repository.commit]);
    const mismatch = runClaimPromote(repository, {
      COMMIT: repository.earlier,
    });
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stdout, /does not match the checked-out tag commit/);
    assert.equal(repository.ref(repository.promote), "");

    // Abandoned release (no in-flight mark) claims nothing.
    repository.remote(["update-ref", "-d", repository.mark]);
    repository.clear();
    const abandoned = runClaimPromote(repository);
    assert.equal(abandoned.status, 0, abandoned.stdout + abandoned.stderr);
    assert.equal(repository.read().output, "claimed=false\n");
    assert.equal(repository.ref(repository.promote), "");
  });

  test("end.sh deletes in-flight, claim and promote refs and outputs commit in both end and abandon modes", () => {
    for (const mode of ["end", "abandon"]) {
      const repository = releaseRepository();
      const emptyTree = repository.remote(["mktree"]);
      const rec = ok("git", ["commit-tree", emptyTree, "-m", "Record"], {
        cwd: repository.origin,
        input: "",
      });
      repository.remote(["update-ref", repository.mark, repository.commit]);
      repository.remote(["update-ref", repository.claim, rec]);
      repository.remote(["update-ref", repository.promote, rec]);

      const result =
        mode === "end"
          ? runEnd(repository)
          : runEnd(
              repository,
              { GITHUB_REF: "refs/heads/main", GITHUB_SHA: repository.earlier },
              ["docs@2.0.0", "main", "abandon"],
            );
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(repository.ref(repository.mark), "");
      assert.equal(repository.ref(repository.claim), "");
      assert.equal(repository.ref(repository.promote), "");
      assert.equal(
        repository.read().output.trim(),
        `commit=${repository.commit}`,
      );
      assert.match(result.gh, /version\.yml\/dispatches/);
    }
  });

  test("end.sh fails naming refs/intentional-release/promote/<sha> if promote ref deletion is refused", () => {
    const repository = releaseRepository();
    const emptyTree = repository.remote(["mktree"]);
    const rec = ok("git", ["commit-tree", emptyTree, "-m", "Record"], {
      cwd: repository.origin,
      input: "",
    });
    repository.remote(["update-ref", repository.mark, repository.commit]);
    repository.remote(["update-ref", repository.promote, rec]);
    repository.hook(
      "pre-receive",
      'while read -r old new ref; do [[ "$ref" == refs/intentional-release/promote/* ]] && exit 1; done; exit 0',
    );
    const result = runEnd(repository, { GITHUB_REF: "refs/heads/main" }, [
      "app@1.0.0",
      "main",
      "abandon",
    ]);
    assert.equal(result.status, 1);
    assert.equal(repository.ref(repository.mark), "");
    assert.notEqual(repository.ref(repository.promote), "");
    assert.match(
      repository.read().summary,
      new RegExp(`git push origin :${repository.promote}`),
    );
  });
});

// Starts a local HTTP server simulating both GitHub's OIDC endpoint and the
// approval service, plus a Node preload hook that redirects
// https://release.intentional.foo to the loopback server and shortens backoff
// delays so the exact rendered inline step scripts run unchanged.
const createMockApprovalHarness = async () => {
  const requests = [];
  let oidcHandler = () => [200, { value: "oidc-jwt-token" }];
  let serviceHandler = () => [202, { status: "waiting" }];

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url, `http://127.0.0.1:${server.address().port}`);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: req.method,
        pathname: url.pathname,
        searchParams: Object.fromEntries(url.searchParams.entries()),
        headers: req.headers,
        body: rawBody ? JSON.parse(rawBody) : null,
      });
      const handler = url.pathname === "/oidc" ? oidcHandler : serviceHandler;
      const outcome = handler(req, url, rawBody);
      if (outcome === "drop") {
        req.socket.destroy();
        return;
      }
      if (
        outcome &&
        typeof outcome === "object" &&
        !Array.isArray(outcome) &&
        outcome.truncate
      ) {
        const headers = Object.entries(outcome.headers ?? {})
          .map(([k, v]) => `${k}: ${v}\r\n`)
          .join("");
        req.socket.write(
          `HTTP/1.1 ${outcome.status} Error\r\nContent-Type: application/json\r\nContent-Length: 200\r\n${headers}\r\n{"error":"part`,
          () => req.socket.destroy(),
        );
        return;
      }
      const [status, body, headers = {}] = outcome;
      res.writeHead(status, {
        "Content-Type": "application/json",
        ...headers,
      });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const preloadDir = temp("preload");
  const preloadFile = join(preloadDir, "redirect.mjs");
  writeFileSync(
    preloadFile,
    `import { appendFileSync } from "node:fs";
const target = ${JSON.stringify(baseUrl)};
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (raw.startsWith("https://release.intentional.foo/")) {
    const rewritten = target + raw.slice("https://release.intentional.foo".length);
    return realFetch(rewritten, init);
  }
  return realFetch(input, init);
};
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const caller = new Error().stack?.split("\\n")[2] ?? "";
  if (caller.includes("node:internal/")) {
    return realSetTimeout(fn, ms, ...args);
  }
  if (process.env.TIMER_LOG) {
    appendFileSync(process.env.TIMER_LOG, \`\${Number(ms)}\\n\`);
  }
  return realSetTimeout(fn, Math.min(Number(ms) || 0, 5), ...args);
};
`,
  );

  return {
    baseUrl,
    preloadFile,
    requests,
    reset() {
      requests.length = 0;
      oidcHandler = () => [200, { value: "oidc-jwt-token" }];
      serviceHandler = () => [202, { status: "waiting" }];
    },
    setOidcHandler(fn) {
      oidcHandler = fn;
    },
    setServiceHandler(fn) {
      serviceHandler = fn;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

describe("service approval request and best-effort abandon scripts", async () => {
  const harness = await createMockApprovalHarness();
  after(() => harness.close());

  const rendered = renderApproval({
    approval: true,
    approval_path: "service",
    hooks: ["docs publish-docs.yml intentional-docs follows=github-release"],
  });
  const requestScript = workflowOf(rendered, "release.yml").jobs[
    "request-approval"
  ].steps[0].run;
  const abandonNotifyScript = workflowOf(rendered, "abandon.yml").jobs.abandon
    .steps[2].run;

  const sampleCommit = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  const samplePlan = {
    units: [{ id: "intentional", version: "0.7.0", tag: "0.7.0" }],
    targets: {
      "github-release": {
        kind: "github-release",
        release_unit: "intentional",
        follows: [],
        consumer_path: {},
      },
    },
    workflows: {
      built: "build.yml",
      "smoked:github-release": "smoke.yml",
      "published:github-release": "publish-github-release.yml",
    },
  };
  const sampleStaged = {
    targets: {
      "github-release": {
        files: [{ name: "SHA256SUMS", sha256: sha256("sums") }],
      },
    },
  };

  const parseDelays = (file) =>
    readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(Number);

  const runRequest = async (envOverrides = {}) => {
    const dir = temp("req-summary");
    const summary = join(dir, "summary");
    const timerLog = join(dir, "timers");
    writeFileSync(summary, "");
    writeFileSync(timerLog, "");
    const res = await runAsync(
      "bash",
      ["-euo", "pipefail", "-c", requestScript],
      {
        env: {
          NODE_OPTIONS: `--import=${harness.preloadFile}`,
          TIMER_LOG: timerLog,
          ACTIONS_ID_TOKEN_REQUEST_URL: `${harness.baseUrl}/oidc?api-version=2.0`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-actions-oidc-bearer",
          RELEASE: "0.7.0",
          PLAN: JSON.stringify(samplePlan),
          COMMIT: sampleCommit,
          STAGED: JSON.stringify(sampleStaged),
          GITHUB_STEP_SUMMARY: summary,
          ...envOverrides,
        },
      },
    );
    return {
      ...res,
      summary: readFileSync(summary, "utf8"),
      delays: parseDelays(timerLog),
    };
  };

  const runAbandonNotify = async (envOverrides = {}) => {
    const dir = temp("abandon-summary");
    const summary = join(dir, "summary");
    const timerLog = join(dir, "timers");
    writeFileSync(summary, "");
    writeFileSync(timerLog, "");
    const res = await runAsync(
      "bash",
      ["-euo", "pipefail", "-c", abandonNotifyScript],
      {
        env: {
          NODE_OPTIONS: `--import=${harness.preloadFile}`,
          TIMER_LOG: timerLog,
          ACTIONS_ID_TOKEN_REQUEST_URL: `${harness.baseUrl}/oidc?api-version=2.0`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-actions-oidc-bearer",
          RELEASE: "docs@0.2.0",
          COMMIT: sampleCommit,
          GITHUB_STEP_SUMMARY: summary,
          ...envOverrides,
        },
      },
    );
    return {
      ...res,
      summary: readFileSync(summary, "utf8"),
      delays: parseDelays(timerLog),
    };
  };

  test("request-approval sends an OIDC-authenticated schema-valid POST /v1/approvals and succeeds on 202", async () => {
    harness.reset();
    const res = await runRequest();
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(harness.requests.length, 2);

    const [oidcReq, approvalReq] = harness.requests;
    assert.equal(oidcReq.method, "GET");
    assert.equal(oidcReq.pathname, "/oidc");
    assert.equal(
      oidcReq.searchParams.audience,
      "https://release.intentional.foo",
    );
    assert.equal(
      oidcReq.headers.authorization,
      "Bearer gh-actions-oidc-bearer",
    );

    assert.equal(approvalReq.method, "POST");
    assert.equal(approvalReq.pathname, "/v1/approvals");
    assert.equal(approvalReq.headers.authorization, "Bearer oidc-jwt-token");
    assert.equal(approvalReq.headers["content-type"], "application/json");
    assertSchema("approval-request", approvalReq.body);
    assert.deepEqual(approvalReq.body, {
      release: "0.7.0",
      plan: samplePlan,
      commit: sampleCommit,
      staged: sampleStaged,
    });
    assert.match(res.summary, /Requested production approval for 0\.7\.0/);
  });

  test("request-approval forwards draft_release_url and bounded release_notes when provided", async () => {
    harness.reset();
    const draftUrl =
      "https://github.com/wyrd-company/intentional/releases/tag/untagged-abc123";
    const res = await runRequest({
      DRAFT_RELEASE_URL: draftUrl,
      RELEASE_NOTES: "### Added\n\n- Release notes in approval check.\n",
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const [, approvalReq] = harness.requests;
    assertSchema("approval-request", approvalReq.body);
    assert.equal(approvalReq.body.draft_release_url, draftUrl);
    assert.equal(
      approvalReq.body.release_notes,
      "### Added\n\n- Release notes in approval check.",
    );

    // Oversized release notes are truncated to keep POST /v1/approvals under 64 KiB.
    harness.reset();
    const huge = await runRequest({
      DRAFT_RELEASE_URL: draftUrl,
      RELEASE_NOTES: "x".repeat(80_000),
    });
    assert.equal(huge.status, 0, huge.stdout + huge.stderr);
    const [, hugeReq] = harness.requests;
    assertSchema("approval-request", hugeReq.body);
    assert.ok(
      Buffer.byteLength(JSON.stringify(hugeReq.body), "utf8") <= 65_536,
    );
    assert.ok(hugeReq.body.release_notes.length <= 16_384);

    // When the legacy { release, plan, commit, staged } body is already near
    // 65,536 bytes, draft_release_url and release_notes are omitted rather than
    // pushing the request over the service's 64 KiB cap.
    harness.reset();
    const nearCapFiles = [];
    for (let index = 0; index < 600; index += 1) {
      const next = {
        name: `pkg-${String(index).padStart(4, "0")}-${"a".repeat(22)}.tar.gz`,
        sha256: "b".repeat(64),
      };
      const candidate = JSON.stringify({
        release: "0.7.0",
        plan: samplePlan,
        commit: sampleCommit,
        staged: {
          targets: { "github-release": { files: [...nearCapFiles, next] } },
        },
      });
      if (Buffer.byteLength(candidate, "utf8") > 65_526) break;
      nearCapFiles.push(next);
    }
    const currentLen = Buffer.byteLength(
      JSON.stringify({
        release: "0.7.0",
        plan: samplePlan,
        commit: sampleCommit,
        staged: { targets: { "github-release": { files: nearCapFiles } } },
      }),
      "utf8",
    );
    const pad = 65_526 - currentLen;
    if (pad > 0) {
      nearCapFiles[nearCapFiles.length - 1].name =
        `${"p".repeat(pad)}-${nearCapFiles[nearCapFiles.length - 1].name.slice(1)}`;
    }
    const nearCapStaged = {
      targets: { "github-release": { files: nearCapFiles } },
    };
    const baseLen = Buffer.byteLength(
      JSON.stringify({
        release: "0.7.0",
        plan: samplePlan,
        commit: sampleCommit,
        staged: nearCapStaged,
      }),
      "utf8",
    );
    assert.equal(baseLen, 65_526);
    const nearCap = await runRequest({
      STAGED: JSON.stringify(nearCapStaged),
      DRAFT_RELEASE_URL: draftUrl,
      RELEASE_NOTES: "### Added\n\n- Notes that do not fit.",
    });
    assert.equal(nearCap.status, 0, nearCap.stdout + nearCap.stderr);
    const [, nearCapReq] = harness.requests;
    assertSchema("approval-request", nearCapReq.body);
    assert.ok(
      Buffer.byteLength(JSON.stringify(nearCapReq.body), "utf8") <= 65_536,
    );
    assert.equal(nearCapReq.body.draft_release_url, undefined);
    assert.equal(nearCapReq.body.release_notes, undefined);
    assert.deepEqual(nearCapReq.body.staged, nearCapStaged);
  });

  test("request-approval retries transient 429, 5xx and network errors and succeeds once accepted", async () => {
    harness.reset();
    let calls = 0;
    harness.setServiceHandler(() => {
      calls += 1;
      if (calls === 1)
        return [
          429,
          { error: "rate-limited", detail: "slow down" },
          { "Retry-After": "1" },
        ];
      if (calls === 2) return [503, "Service Unavailable"];
      if (calls === 3) return "drop";
      return [202, { status: "waiting" }];
    });
    const res = await runRequest();
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(calls, 4);
    assert.match(res.stdout, /retrying/);
  });

  test("request-approval and abandon.yml retry truncated 429 and 503 responses honoring Retry-After for both service POST and OIDC requests", async () => {
    for (const [label, invoke] of [
      ["request-approval", () => runRequest()],
      ["abandon.yml", () => runAbandonNotify()],
    ]) {
      for (const status of [429, 503]) {
        // Truncated service POST with Retry-After: 7 -> 7000ms delay, then 202.
        harness.reset();
        let serviceCalls = 0;
        harness.setServiceHandler(() => {
          serviceCalls += 1;
          if (serviceCalls === 1) {
            return {
              truncate: true,
              status,
              headers: { "Retry-After": "7" },
            };
          }
          return [202, { status: "ok" }];
        });
        const serviceRes = await invoke();
        assert.equal(
          serviceRes.status,
          0,
          `${label} service ${status}: ${serviceRes.stdout}${serviceRes.stderr}`,
        );
        assert.equal(serviceCalls, 2, `${label} retried service ${status}`);
        assert.deepEqual(
          serviceRes.delays,
          [7000],
          `${label} service ${status} honored Retry-After: 7`,
        );
        assert.match(
          serviceRes.stdout,
          new RegExp(
            `HTTP ${status} \\(response body unreadable:.*retrying in 7000ms`,
          ),
        );

        // Truncated OIDC token response with Retry-After: 7 -> 7000ms delay, then 200 + 202.
        harness.reset();
        let oidcCalls = 0;
        harness.setOidcHandler(() => {
          oidcCalls += 1;
          if (oidcCalls === 1) {
            return {
              truncate: true,
              status,
              headers: { "Retry-After": "7" },
            };
          }
          return [200, { value: "oidc-jwt-token" }];
        });
        const oidcRes = await invoke();
        assert.equal(
          oidcRes.status,
          0,
          `${label} oidc ${status}: ${oidcRes.stdout}${oidcRes.stderr}`,
        );
        assert.equal(oidcCalls, 2, `${label} retried oidc ${status}`);
        assert.deepEqual(
          oidcRes.delays,
          [7000],
          `${label} oidc ${status} honored Retry-After: 7`,
        );
        assert.match(
          oidcRes.stdout,
          new RegExp(
            `HTTP ${status}: response body unreadable:.*retrying in 7000ms`,
          ),
        );
      }
    }
  });

  test("request-approval fails after exhausting retries on persistent 5xx", async () => {
    harness.reset();
    let calls = 0;
    harness.setServiceHandler(() => {
      calls += 1;
      return [502, "Bad Gateway"];
    });
    const res = await runRequest();
    assert.equal(res.status, 1);
    assert.equal(calls, 5);
    assert.match(
      res.stdout,
      /::error::Approval service did not accept the request after 5 attempts.*Re-run failed jobs/,
    );
  });

  test("request-approval fails immediately without retrying on non-retryable refusals", async () => {
    for (const [status, error, detail] of [
      [400, "invalid-message", "Bad plan"],
      [401, "unauthenticated", "Invalid OIDC token"],
      [403, "account-not-allowed", "Account 123456 is not allowed."],
      [409, "approval-conflict", "Different staged digests"],
      [413, "payload-too-large", "Body exceeds 64 KiB"],
    ]) {
      harness.reset();
      let calls = 0;
      harness.setServiceHandler(() => {
        calls += 1;
        return [status, { error, detail }];
      });
      const res = await runRequest();
      assert.equal(res.status, 1, `${status} ${error}`);
      assert.equal(calls, 1, `no retry on ${status}`);
      assert.match(
        res.stdout,
        new RegExp(
          `::error::Approval service refused POST /v1/approvals with HTTP ${status} \\(${error}: ${detail}\\)`,
        ),
      );
    }
  });

  test("request-approval fails immediately when OIDC credentials are unavailable", async () => {
    harness.reset();
    const res = await runRequest({
      ACTIONS_ID_TOKEN_REQUEST_URL: "",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "",
    });
    assert.equal(res.status, 1);
    assert.equal(harness.requests.length, 0);
    assert.match(res.stdout, /id-token: write/);
  });

  test("abandon.yml sends best-effort POST /v1/approvals/abandon with tag and resolved commit and never fails on service errors", async () => {
    harness.reset();
    const okRes = await runAbandonNotify();
    assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
    const [oidcReq, abandonReq] = harness.requests;
    assert.equal(
      oidcReq.searchParams.audience,
      "https://release.intentional.foo",
    );
    assert.equal(abandonReq.method, "POST");
    assert.equal(abandonReq.pathname, "/v1/approvals/abandon");
    assert.equal(abandonReq.headers.authorization, "Bearer oidc-jwt-token");
    assertSchema("abandon-request", abandonReq.body);
    assert.deepEqual(abandonReq.body, {
      release: "docs@0.2.0",
      commit: sampleCommit,
    });

    // Transient 503 retries and recovers.
    harness.reset();
    let calls = 0;
    harness.setServiceHandler(() => {
      calls += 1;
      return calls === 1
        ? [503, "Unavailable"]
        : [202, { status: "abandoned" }];
    });
    const recovered = await runAbandonNotify();
    assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
    assert.equal(calls, 2);

    // Persistent 500, 403 refusal, dropped connection, and missing OIDC all warn and exit 0.
    for (const [label, setup, envOverrides] of [
      [
        "persistent 500",
        () => harness.setServiceHandler(() => [500, "boom"]),
        {},
      ],
      [
        "403 refusal",
        () =>
          harness.setServiceHandler(() => [
            403,
            { error: "account-not-allowed", detail: "nope" },
          ]),
        {},
      ],
      ["network drop", () => harness.setServiceHandler(() => "drop"), {}],
      [
        "missing OIDC",
        () => {},
        {
          ACTIONS_ID_TOKEN_REQUEST_URL: "",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "",
        },
      ],
    ]) {
      harness.reset();
      setup();
      const res = await runAbandonNotify(envOverrides);
      assert.equal(res.status, 0, `${label}: ${res.stdout}${res.stderr}`);
      assert.match(res.stdout, /::warning::/, label);
      assert.match(res.summary, /in-flight mark is already deleted/, label);
    }
  });
});

describe("partial multi-unit release skipping smoke jobs", () => {
  const partialAnswers = {
    targets: ["github-release"],
    github_release_unit: "intentional",
    github_release_builds: ["linux ubuntu-latest"],
    github_release_archives: [],
    github_release_rehearse: false,
    announce: false,
    hooks: ["docs publish-docs.yml intentional-docs"],
  };

  test("keeps explicit non-failure guard on approve and request-approval so skipped smoke jobs do not skip approval", async () => {
    const envRendered = renderApproval({
      ...partialAnswers,
      approval: true,
      approval_path: "github-environment",
    });
    const envRelease = workflowOf(envRendered, "release.yml");
    assert.equal(
      envRelease.jobs["smoke-github-release"].if.replace(/\s+/g, " "),
      `${afterGuard} && fromJSON(inputs.plan).targets['github-release'].kind == 'github-release'`,
    );
    assert.deepEqual(envRelease.jobs.approve.needs, [
      "claim",
      "build",
      "smoke-github-release",
    ]);
    assert.equal(
      envRelease.jobs.approve.if.replace(/\s+/g, " "),
      `${afterGuard} && (!(fromJSON(inputs.plan).targets['github-release']) || fromJSON(inputs.plan).hooks['docs'])`,
    );
    assert.deepEqual(envRelease.jobs["hook-docs"].needs, [
      "claim",
      "build",
      "smoke-github-release",
      "approve",
    ]);

    const svcRendered = renderApproval({
      ...partialAnswers,
      approval: true,
      approval_path: "service",
    });
    const svcRelease = workflowOf(svcRendered, "release.yml");
    assert.deepEqual(svcRelease.jobs["request-approval"].needs, [
      "claim",
      "build",
      "smoke-github-release",
    ]);
    assert.equal(
      svcRelease.jobs["request-approval"].if.replace(/\s+/g, " "),
      afterGuard,
    );

    // Run request-approval with a docs-only plan when build's Stage job was
    // skipped (so GitHub Actions supplies STAGED="") and verify the wire
    // payload defaults staged to { targets: {} } and validates against
    // release-approval.schema.v2.json, while a plan with a staging target
    // still fails if STAGED is empty.
    const harness = await createMockApprovalHarness();
    try {
      const docsOnlyPlan = {
        units: [
          {
            id: "intentional-docs",
            version: "0.2.0",
            tag: "intentional-docs@0.2.0",
          },
        ],
        targets: {},
        hooks: {
          docs: { release_unit: "intentional-docs", follows: [] },
        },
        workflows: {
          built: "build.yml",
          "ran:docs": "publish-docs.yml",
        },
      };
      const res = await runAsync(
        "bash",
        [
          "-euo",
          "pipefail",
          "-c",
          svcRelease.jobs["request-approval"].steps[0].run,
        ],
        {
          env: {
            NODE_OPTIONS: `--import=${harness.preloadFile}`,
            ACTIONS_ID_TOKEN_REQUEST_URL: `${harness.baseUrl}/oidc`,
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-actions-oidc-bearer",
            RELEASE: "intentional-docs@0.2.0",
            PLAN: JSON.stringify(docsOnlyPlan),
            COMMIT: "9c1185a5c5e9fc54612808977ee8f548b2258d31",
            STAGED: "",
          },
        },
      );
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const approvalReq = harness.requests.find(
        (req) => req.pathname === "/v1/approvals",
      );
      assert.ok(approvalReq);
      assertSchema("approval-request", approvalReq.body);
      assert.deepEqual(approvalReq.body.plan.targets, {});
      assert.deepEqual(approvalReq.body.staged, { targets: {} });

      const stagedTargetPlan = {
        units: [{ id: "intentional", version: "0.6.0", tag: "0.6.0" }],
        targets: {
          "github-release": {
            kind: "github-release",
            release_unit: "intentional",
            follows: [],
            consumer_path: {},
          },
        },
        workflows: {
          built: "build.yml",
          "smoked:github-release": "smoke.yml",
          "published:github-release": "publish-github-release.yml",
        },
      };
      const missingStaged = await runAsync(
        "bash",
        [
          "-euo",
          "pipefail",
          "-c",
          svcRelease.jobs["request-approval"].steps[0].run,
        ],
        {
          env: {
            NODE_OPTIONS: `--import=${harness.preloadFile}`,
            ACTIONS_ID_TOKEN_REQUEST_URL: `${harness.baseUrl}/oidc`,
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-actions-oidc-bearer",
            RELEASE: "0.6.0",
            PLAN: JSON.stringify(stagedTargetPlan),
            COMMIT: "9c1185a5c5e9fc54612808977ee8f548b2258d31",
            STAGED: "",
          },
        },
      );
      assert.equal(missingStaged.status, 1);
      assert.match(
        missingStaged.stdout,
        /Missing required staged output from build/,
      );
    } finally {
      await harness.close();
    }
  });
});

describe("actionlint validation of approval paths", () => {
  test("rendered github-environment and service workflows pass actionlint", () => {
    for (const approval_path of ["github-environment", "service"]) {
      for (const variant of [
        {
          hooks: [
            "docs publish-docs.yml intentional-docs follows=github-release tag-input=ref secrets=DOCS_KEY",
          ],
        },
        {
          targets: [],
          announce: false,
          hooks: [
            "docs publish-docs.yml intentional-docs tag-input=ref secrets=DOCS_KEY",
          ],
        },
      ]) {
        const rendered = renderApproval({
          approval: true,
          approval_path,
          requires_pull_requests: true,
          release_contents_check: true,
          ...variant,
        });
        writeFileSync(
          join(rendered.target, ".github/workflows/publish-docs.yml"),
          [
            "on:",
            "  workflow_call:",
            "    inputs:",
            "      ref:",
            "        type: string",
            "    secrets:",
            "      DOCS_KEY:",
            "        required: true",
            "jobs:",
            "  docs:",
            "    runs-on: ubuntu-latest",
            "    permissions:",
            "      contents: read",
            "    steps:",
            "      - run: echo docs",
            "",
          ].join("\n"),
        );
        actionlint(rendered.target);
      }
    }
  });
});

describe("ordered Worker deployment", () => {
  for (const path of [false, "github-environment", "service"]) {
    test(`orders verified environments and gates all production work with approval ${path}`, () => {
      const rendered = renderApproval({
        approval: !!path,
        ...(path ? { approval_path: path } : {}),
        deploy_target: "cloudflare-worker",
        cloudflare_worker_unit: "intentional-docs",
        cloudflare_worker_verify: "./verify",
        environments: "qa staging production",
        hooks: ["docs docs.yml intentional-docs"],
      });
      writeFileSync(
        join(rendered.target, ".github/workflows/docs.yml"),
        "on: workflow_call\njobs:\n  docs:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo docs\n",
      );
      actionlint(rendered.target);
      const release = workflowOf(rendered, "release.yml").jobs;
      const service = path === "service";
      const finish = service
        ? workflowOf(rendered, "promote.yml").jobs
        : release;
      const production = finish["deploy-production"];
      assert.deepEqual(release["deploy-qa"].needs, [
        "claim",
        "build",
        ...intentionalAnswers.targets.map((target) => `smoke-${target}`),
      ]);
      assert.deepEqual(release["deploy-staging"].needs, [
        "claim",
        "build",
        "deploy-qa",
      ]);
      assert.match(
        release["deploy-staging"].if,
        /needs.deploy-qa.result == 'success'/,
      );
      for (const name of ["qa", "staging", "production"]) {
        const job = (name === "production" ? finish : release)[
          `deploy-${name}`
        ];
        assert.equal(
          job.uses,
          "./.github/workflows/deploy-cloudflare-worker.yml",
        );
        assert.deepEqual(job.permissions, { contents: "write" });
        assert.deepEqual(job.secrets, {
          CLOUDFLARE_API_TOKEN: `\${{ secrets.CLOUDFLARE_API_TOKEN }}`,
        });
        assert.match(job.if, /needs.claim.outputs.claimed == 'true'/);
        assert.match(
          job.if,
          /fromJSON\(inputs.plan\).deploy.kind == 'cloudflare-worker'/,
        );
        assert.equal(job.with.environment, name);
        assert.equal(
          job.with.tag,
          `\${{ fromJSON(needs.claim.outputs.tags)[fromJSON(inputs.plan).deploy.release_unit] }}`,
        );
        assert.equal(
          job.with["draft-tag"],
          `\${{ fromJSON(inputs.plan).targets['github-release'] && fromJSON(needs.claim.outputs.tags)[fromJSON(inputs.plan).targets['github-release'].release_unit] || inputs.release }}`,
        );
        assert.equal(
          job.with.staged,
          service && name === "production"
            ? `\${{ inputs.staged }}`
            : `\${{ needs.build.outputs.staged }}`,
        );
      }
      if (service) {
        assert.equal(release["deploy-production"], undefined);
        assert.equal(finish["deploy-staging"], undefined);
        assert.equal(production.needs, "claim");
        const request = release["request-approval"];
        assert.ok(request.needs.includes("deploy-staging"));
        assert.match(
          request.if,
          /!fromJSON\(inputs.plan\).deploy \|\| needs.deploy-staging.result == 'success'/,
        );
      } else {
        assert.deepEqual(production.needs, [
          "claim",
          "build",
          "deploy-staging",
        ]);
        assert.match(production.if, /needs.deploy-staging.result == 'success'/);
        assert.equal(release["request-approval"], undefined);
      }
      if (path === "github-environment") {
        assert.equal(release.approve.environment, "production");
        assert.match(release.approve.if, /&& !fromJSON\(inputs.plan\).deploy$/);
        assert.equal(
          release.claim.steps.at(-1).env.APPROVAL_ENVIRONMENT,
          "production",
        );
        assert.match(
          rendered.text(".github/workflows/version.yml"),
          /approval-environment: "production"/,
        );
      } else assert.equal(release.approve, undefined);
      const envBoundTargets = new Set([
        "publish-crates-io",
        "publish-npm",
        "publish-pypi",
        "publish-nuget",
        "publish-chocolatey",
      ]);
      for (const id of [
        ...intentionalAnswers.targets.map((t) => `publish-${t}`),
        "hook-docs",
        "publish-notes",
        "announce",
        "end",
      ]) {
        const job = finish[id];
        assert.ok(job.needs.includes("deploy-production"), id);
        assert.match(job.if, /needs.deploy-production.result == 'success'/);
        if (path === "github-environment" && !envBoundTargets.has(id)) {
          assert.ok(job.needs.includes("approve"), id);
          assert.match(
            job.if,
            /!fromJSON\(inputs.plan\).deploy && needs.approve.result == 'success'/,
          );
        } else {
          if (path === "github-environment") {
            assert.equal(job.needs.includes("approve"), false, id);
          }
          assert.match(
            job.if,
            /!fromJSON\(inputs.plan\).deploy \|\| needs.deploy-production/,
          );
        }
      }
    });
  }
  test("multi-unit deploy-configured repo lets unsequenced OIDC publisher enter production alongside fallback approve when deploy unit is omitted", () => {
    const rendered = renderApproval({
      targets: ["crates-io"],
      crates_io_from_release: false,
      announce: false,
      approval: true,
      approval_path: "github-environment",
      deploy_target: "cloudflare-worker",
      cloudflare_worker_unit: "intentional-docs",
      cloudflare_worker_config: "src/wrangler.json",
      environments: "staging production",
      cloudflare_worker_verify: "./.github/actions/verify-worker",
    });
    const release = workflowOf(rendered, "release.yml").jobs;
    assert.equal(release.approve.environment, "production");
    assert.match(release.approve.if, /&& !fromJSON\(inputs.plan\).deploy$/);
    const publishCrates = release["publish-crates-io"];
    assert.ok(publishCrates.needs.includes("deploy-production"));
    assert.equal(publishCrates.needs.includes("approve"), false);
    assert.match(
      publishCrates.if,
      /!fromJSON\(inputs.plan\).deploy \|\| needs.deploy-production.result == 'success'/,
    );
    const publishWorkflow = workflowOf(rendered, "publish-crates-io.yml").jobs;
    assert.equal(publishWorkflow.publish.environment, "production");
    actionlint(rendered.target);
  });
  test("the service receives both archives for a deploy-only release and refuses a missing staged output", async () => {
    const rendered = renderApproval({
      targets: [],
      announce: false,
      approval: true,
      approval_path: "service",
      deploy_target: "cloudflare-worker",
      cloudflare_worker_unit: "intentional-docs",
      cloudflare_worker_verify: "./verify",
    });
    const request = workflowOf(rendered, "release.yml").jobs[
      "request-approval"
    ];
    const plan = {
      ...rendered.read(".github/intentional/plan.json"),
      units: [
        { id: "intentional", version: "1.0.0", tag: "1.0.0" },
        {
          id: "intentional-docs",
          version: "1.2.0",
          tag: "intentional-docs@1.2.0",
        },
      ],
    };
    const staged = {
      targets: {
        "cloudflare-worker": {
          files: plan.environments.map((e) => ({
            name: `cloudflare-worker-${e}.tar.gz`,
            sha256: sha256(e),
          })),
        },
      },
    };
    const harness = await createMockApprovalHarness();
    try {
      const submit = (STAGED) =>
        runAsync("bash", ["-ec", request.steps[0].run], {
          env: {
            NODE_OPTIONS: `--import=${harness.preloadFile}`,
            ACTIONS_ID_TOKEN_REQUEST_URL: `${harness.baseUrl}/oidc`,
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-actions-oidc-bearer",
            RELEASE: "1.0.0",
            PLAN: JSON.stringify(plan),
            COMMIT: "a".repeat(40),
            STAGED,
          },
        });
      const missing = await submit("");
      assert.equal(missing.status, 1);
      assert.match(missing.stdout, /Missing required staged output/);
      const sent = await submit(JSON.stringify(staged));
      assert.equal(sent.status, 0, sent.stdout + sent.stderr);
      const { body } = harness.requests.find(
        (r) => r.pathname === "/v1/approvals",
      );
      assertSchema("approval-request", body);
      assert.deepEqual(body.plan, plan);
      assert.deepEqual(body.staged, staged);
    } finally {
      await harness.close();
    }
  });
});
