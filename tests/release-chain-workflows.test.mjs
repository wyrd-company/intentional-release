import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, posix } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { RELEASE_JOB_NAMES } from "../src/github/run.ts";
import { stage } from "../templates/release-chain/template/.github/actions/intentional-release/stage/index.mjs";
import {
  applied,
  filesIn,
  fixturePath,
  intentionalAnswers,
  intentionalModel,
  planProblems,
  scratch,
  setupList,
  template,
  validator,
} from "./fixtures/release-chain/render.mjs";
import { World } from "./support/saga-world.ts";

// Renders the version, release and abandon workflows and the actions they
// use, checks them with actionlint, and runs the cut and the release's
// description they run against Git repositories with Intentional.

const validateEvent = validator("event");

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

const readYaml = (path, expression) =>
  JSON.parse(ok("yq", ["-o=json", expression, path]));
const intentionalPin = () =>
  readYaml(join(template, "template.yml"), ".data.intentional");
const installActionPath =
  ".github/actions/intentional-release/install/action.yml";
const installSteps = (rendered) =>
  readYaml(join(rendered.target, installActionPath), ".runs.steps");

// Git as a fresh runner has it: no user or system configuration.
const gitHome = mkdtempSync(join(scratch, "git-home-"));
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

describe("the tools the workflows are checked with", () => {
  test("are on PATH", () => {
    assert.equal(
      ok("intentional", ["--version"]),
      `intentional ${intentionalPin().version}`,
    );
    assert.match(ok("actionlint", ["--version"]), /^\d+\.\d+\.\d+/);
    // actionlint checks run: scripts with shellcheck only when it finds it.
    assert.match(ok("shellcheck", ["--version"]), /^version: 0\.11\.0$/m);
    // The recipe action tests read rendered workflows back with yq.
    assert.match(ok("yq", ["--version"]), /version v4\./);
    ok("jq", ["--version"]);
  });
});

// Renders Intentional's answers, with Intentional's own build and formula
// actions beside them, as adopting the template in wyrd-company/intentional
// would, and the stand-in workflow its release hooks call.
const renderIntentional = (answers = intentionalAnswers, options) => {
  const rendered = applied(
    { release_model: intentionalModel, ...answers },
    options,
  );
  // The files the template wrote, apart from the repository's own beside
  // them.
  rendered.templateFiles = new Set(filesIn(rendered.target));
  if (answers.hooks?.length) {
    cpSync(
      fixturePath("hook-workflows/publish-docs.yml"),
      join(rendered.target, ".github/workflows/publish-docs.yml"),
    );
  }
  for (const action of [
    "announce-release",
    "build-release",
    "homebrew-formula",
    "smoke-release",
  ]) {
    cpSync(
      fixturePath(`intentional-actions/${action}`),
      join(rendered.target, ".github", "actions", action),
      { recursive: true },
    );
  }
  return rendered;
};

// The run script of the step a workflow names, as bash runs it.
const stepScript = (workflow, name) => {
  const lines = workflow.split("\n");
  const start = lines.findIndex(
    (line) => line.trim().replace(/^- /, "") === `name: ${name}`,
  );
  assert.notEqual(start, -1, `the workflow has the step ${name}`);
  const run = lines.findIndex(
    (line, index) => index > start && line.trim() === "run: |",
  );
  const indent = lines[run].indexOf("run:") + 2;
  const script = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== "" && line.search(/\S/) < indent) break;
    script.push(line.slice(indent));
  }
  return script.join("\n");
};

const actionlint = (directory) => {
  const result = run("actionlint", ["-no-color"], { cwd: directory });
  assert.equal(
    result.status,
    0,
    `actionlint: ${result.stdout}${result.stderr}`,
  );
};

const assertSagaJobNames = (rendered) => {
  const plan = rendered.read(".github/intentional/plan.json");
  const workflows = new Set([
    "version.yml",
    "abandon.yml",
    "smoke.yml",
    ...Object.values(plan.workflows),
  ]);
  for (const workflow of workflows) {
    const file = join(rendered.target, ".github/workflows", workflow);
    assert.ok(existsSync(file), `${workflow}: required workflow is missing`);
    const jobs = Object.values(
      JSON.parse(ok("yq", ["-o=json", ".jobs", file])),
    );
    const namedJobUsing = (action, expected) => {
      const matching = jobs.filter((job) =>
        job.steps?.some(
          (step) =>
            step.uses === `./.github/actions/intentional-release/${action}`,
        ),
      );
      assert.deepEqual(
        matching.map((job) => job.name),
        [expected],
        `${workflow}: the job that runs ${action} has the name the saga reads`,
      );
    };
    namedJobUsing("report", RELEASE_JOB_NAMES.report);
    if (workflow === plan.workflows.built)
      namedJobUsing("stage", RELEASE_JOB_NAMES.stage);
    if (/^run-.+\.yml$/.test(workflow)) {
      // GitHub lists a hook's own jobs as "hook / <job>", which the saga
      // reads, so the calling job keeps the id hook and no name.
      const all = JSON.parse(ok("yq", ["-o=json", ".jobs", file]));
      assert.ok(all.hook, `${workflow}: the calling job's id is hook`);
      assert.equal(all.hook.name, undefined, `${workflow}: hook has no name`);
      assert.match(all.hook.uses, /^\.\/\.github\/workflows\/[^/]+\.ya?ml$/);
    }
  }
};

describe("the rendered workflows", () => {
  test("pass actionlint for Intentional's answers", () => {
    actionlint(renderIntentional().target);
  });

  test("pass actionlint on the release pull request route and its stricter path", () => {
    const rendered = renderIntentional({
      ...intentionalAnswers,
      requires_pull_requests: true,
      release_contents_check: true,
    });
    assert.ok(
      existsSync(
        join(rendered.target, ".github/workflows/release-contents.yml"),
      ),
    );
    actionlint(rendered.target);
  });

  test("use the saga's job names for the release pull request route", () => {
    assertSagaJobNames(
      renderIntentional({
        ...intentionalAnswers,
        requires_pull_requests: true,
        release_contents_check: true,
      }),
    );
  });

  test("pass actionlint and use the saga's job names for every set of the offered targets", () => {
    const offered = [
      "github-release",
      "crates-io",
      "npm",
      "homebrew",
      "github-action-major-tag",
    ];
    for (let mask = 1; mask < 2 ** offered.length; mask += 1) {
      const targets = offered.filter((_, index) => mask & (2 ** index));
      const rendered = renderIntentional({
        ...intentionalAnswers,
        targets,
        github_action_from_release: targets.includes("github-release"),
      });
      actionlint(rendered.target);
      assertSagaJobNames(rendered);
    }
  });

  test("pin every action they and Intentional's own actions use to a full commit", () => {
    const rendered = renderIntentional({
      ...intentionalAnswers,
      requires_pull_requests: true,
      release_contents_check: true,
    });
    const files = filesIn(rendered.target).filter((path) =>
      /\.ya?ml$/.test(path),
    );
    assert.ok(files.includes(".github/actions/build-release/action.yml"));
    for (const path of files) {
      for (const [, written] of rendered
        .text(path)
        .matchAll(/^\s*(?:- )?uses: (\S+)/gm)) {
        // The recipe answers render quoted, as JSON strings.
        const reference = written.startsWith('"')
          ? JSON.parse(written)
          : written;
        assert.match(
          reference,
          /^(\.\/\S*|[\w.-]+\/[\w./-]+@[0-9a-f]{40})$/,
          `${path}: ${reference}`,
        );
      }
    }
  });

  test("pass ShellCheck for every rendered release action shell script", () => {
    const { target } = renderIntentional();
    const scripts = filesIn(target).filter(
      (path) =>
        path.startsWith(".github/actions/intentional-release/") &&
        path.endsWith(".sh"),
    );
    assert.ok(scripts.length > 0);
    ok("shellcheck", scripts, { cwd: target });
  });

  test("copy the actions' scripts unchanged", () => {
    const rendered = renderIntentional();
    for (const path of [
      "service.mjs",
      "release-targets.jq",
      "verify/index.mjs",
      "report/index.mjs",
      "stage/index.mjs",
      "cut/cut.sh",
      "cut/hooks.sh",
      "describe/describe.sh",
    ]) {
      const source = join(
        template,
        "template/.github/actions/intentional-release",
        path,
      );
      assert.equal(
        rendered.text(`.github/actions/intentional-release/${path}`),
        readFileSync(source, "utf8"),
        path,
      );
    }
  });

  test("cut releases after CI, by the route the answers choose", () => {
    const direct = renderIntentional().text(".github/workflows/version.yml");
    assert.match(direct, /workflows: \["CI"\]/);
    assert.match(direct, /route: direct\n/);
    assert.match(direct, /after-apply: "cargo update --workspace"\n/);
    assert.doesNotMatch(direct, /pull-requests: write/);
    assert.doesNotMatch(direct, /gh pr create/);
    const route = renderIntentional({
      ...intentionalAnswers,
      ci_workflow: "Build and test",
      after_apply: "",
      requires_pull_requests: true,
    }).text(".github/workflows/version.yml");
    assert.match(route, /workflows: \["Build and test"\]/);
    assert.match(route, /route: pull-request\n/);
    assert.doesNotMatch(route, /after-apply/);
    assert.match(route, /pull-requests: write/);
    assert.match(route, /gh pr create --head intentional-release\/next/);
  });

  test("version.yml deletes the cut record only after reporting succeeds", () => {
    const rendered = renderIntentional();
    const jobs = JSON.parse(
      ok("yq", ["-o=json", ".jobs", ".github/workflows/version.yml"], {
        cwd: rendered.target,
      }),
    );
    const { cut, report } = jobs;
    assert.match(
      cut.outputs["cut-record"],
      /^\$\{\{ steps\.cut\.outputs\.cut-record \}\}$/,
    );
    assert.equal(report.permissions.contents, "write");
    const send = report.steps.findIndex(
      ({ uses }) => uses === "./.github/actions/intentional-release/report",
    );
    assert.notEqual(send, -1);
    const cleanup = report.steps[send + 1];
    assert.equal(cleanup.name, "Delete the reported cut record");
    assert.equal(cleanup.if, "success() && needs.cut.outputs.cut-record != ''");
    assert.match(
      cleanup.env.CUT_RECORD,
      /^\$\{\{ needs\.cut\.outputs\.cut-record \}\}$/,
    );
  });

  test("version.yml opens or updates the release pull request only on an unmoved base", () => {
    const script = stepScript(
      renderIntentional({
        ...intentionalAnswers,
        requires_pull_requests: true,
      }).text(".github/workflows/version.yml"),
      "Open or update the release pull request",
    );
    // gh answers the default branch's tip and records the pull request
    // commands it gets.
    const bin = mkdtempSync(join(scratch, "gh-"));
    writeFileSync(
      join(bin, "gh"),
      `#!/usr/bin/env bash
case "$1 $2" in
  "api repos/o/r/git/ref/heads/main") echo "$FAKE_TIP" ;;
  "pr list") echo "$FAKE_PR" ;;
  *) echo "$*" >>"$FAKE_LOG" ;;
esac
`,
      { mode: 0o755 },
    );
    const attempt = (tip, pr = "") => {
      const log = join(bin, `log-${tip}-${pr}`);
      writeFileSync(log, "");
      const result = run("bash", ["-e", "-c", script], {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_REPOSITORY: "o/r",
          BASE: "main",
          BASE_SHA: "base",
          TITLE: "chore(release): app 1.0.1",
          BODY_FILE: "body.md",
          FAKE_TIP: tip,
          FAKE_PR: pr,
          FAKE_LOG: log,
        },
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return { ...result, calls: readFileSync(log, "utf8") };
    };
    const moved = attempt("newer");
    assert.equal(moved.calls, "");
    assert.match(moved.stdout, /main has moved on from base to newer/);
    assert.match(
      attempt("base").calls,
      /^pr create --head intentional-release\/next --base main --title chore\(release\): app 1\.0\.1 --body-file body\.md$/m,
    );
    assert.match(
      attempt("base", "7").calls,
      /^pr edit 7 --title chore\(release\): app 1\.0\.1 --body-file body\.md$/m,
    );
  });

  test("release.yml builds and stages every file Intentional ships", () => {
    const release = renderIntentional().text(".github/workflows/release.yml");
    for (const [name, runner] of [
      ["x86_64-unknown-linux-gnu", "ubuntu-latest"],
      ["aarch64-unknown-linux-gnu", "ubuntu-latest"],
      ["aarch64-apple-darwin", "macos-latest"],
      ["x86_64-pc-windows-msvc", "windows-latest"],
    ]) {
      assert.ok(
        release.includes(`- name: "${name}"\n            runner: "${runner}"`),
        name,
      );
    }
    assert.match(release, /uses: "\.\/\.github\/actions\/build-release"\n/);
    assert.match(release, /sha256sum -- "\$\{files\[@\]\}" >SHA256SUMS/);
    assert.match(release, /uses: "\.\/\.github\/actions\/homebrew-formula"\n/);
    assert.match(
      release,
      /output: \$\{\{ env\.STAGED \}\}\/homebrew\/intentional\.rb/,
    );
    assert.match(
      release,
      /version: \$\{\{ fromJSON\(steps\.describe\.outputs\.versions\)\['intentional'\] \}\}/,
    );
    assert.match(release, /CRATES: "intentional-core intentional-cli"/);
    assert.match(release, /CARGO_VERSION: "1\.90\.0"/);
    assert.match(release, /toolchain: "1\.90\.0"/);
    assert.match(
      release,
      /cargo "\+\$CARGO_VERSION" package --locked --no-verify/,
    );
    assert.match(release, /PACKAGES: "\[\\"@wyrd-company\/intentional\\"\]"/);
    assert.match(release, /npm pack "\.\/\$folder" --pack-destination/);
    assert.match(
      release,
      /uses: \.\/\.github\/actions\/intentional-release\/stage/,
    );
  });

  for (const builds of [["linux"], ["linux", "macos", "windows"]]) {
    const description = builds.length === 1 ? "one build" : "several builds";
    test(`release.yml collects and checksums the files from ${description}`, () => {
      const rendered = renderIntentional({
        ...intentionalAnswers,
        github_release_builds: builds.map((build) => `${build} ubuntu-latest`),
      });
      const { build, prepare } = JSON.parse(
        ok("yq", ["-o=json", ".jobs", ".github/workflows/release.yml"], {
          cwd: rendered.target,
        }),
      );
      const upload = build.steps.find((step) =>
        step.uses?.startsWith("actions/upload-artifact@"),
      );
      const artifacts = new Map(
        build.strategy.matrix.include.map(({ name }) => [
          upload.with.name.replace(/\$\{\{ matrix\.name \}\}/, name),
          name,
        ]),
      );
      assert.deepEqual([...artifacts.values()], builds);
      const collectIndex = prepare.steps.findIndex(
        ({ name }) =>
          name === "Collect the GitHub Release's files and write SHA256SUMS",
      );
      assert.notEqual(collectIndex, -1);
      const collect = prepare.steps[collectIndex];
      const temp = mkdtempSync(join(scratch, "collect-"));
      const staged = join(temp, "staged");
      for (const [index, step] of prepare.steps.entries()) {
        if (!step.uses?.startsWith("actions/download-artifact@")) continue;
        assert.ok(index < collectIndex, "downloads run before collection");
        assert.equal(step.if, collect.if);
        const inputs = step.with;
        const destination = inputs.path.replace(
          /^\$\{\{ runner\.temp \}\}/,
          temp,
        );
        if (inputs.pattern) assert.equal(inputs.pattern, "release-files-*");
        const matches = inputs.pattern
          ? [...artifacts.keys()].filter((name) =>
              name.startsWith("release-files-"),
            )
          : [inputs.name];
        for (const artifact of matches) {
          const build = artifacts.get(artifact);
          assert.ok(build, `artifact ${artifact} exists`);
          if (inputs.name)
            assert.equal(destination, join(temp, "builds", build));
          // The pinned action extracts a lone match directly into path.
          // A pattern matching several artifacts adds a directory per name.
          const folder =
            matches.length === 1 ? destination : join(destination, artifact);
          mkdirSync(folder, { recursive: true });
          writeFileSync(join(folder, `app-${build}.tar.gz`), build);
        }
      }
      ok(
        "bash",
        ["--noprofile", "--norc", "-eo", "pipefail", "-c", collect.run],
        {
          env: { ...collect.env, RUNNER_TEMP: temp, STAGED: staged },
        },
      );
      const assets = join(staged, "github-release");
      const files = builds.map((build) => `app-${build}.tar.gz`);
      assert.deepEqual(filesIn(assets), ["SHA256SUMS", ...files]);
      for (const build of builds) {
        assert.equal(
          readFileSync(join(assets, `app-${build}.tar.gz`), "utf8"),
          build,
        );
      }
      const expected = ok("sha256sum", files, { cwd: assets });
      assert.equal(
        readFileSync(join(assets, "SHA256SUMS"), "utf8"),
        `${expected}\n`,
      );
    });
  }

  test("gives the formula recipe a read token and uploads its output to the stage job", () => {
    const rendered = renderIntentional();
    const jobs = JSON.parse(
      ok("yq", ["-o=json", ".jobs", ".github/workflows/release.yml"], {
        cwd: rendered.target,
      }),
    );
    assert.equal(jobs.prepare.permissions.contents, "read");
    assert.ok(
      jobs.prepare.steps.some(
        (step) => step.uses === intentionalAnswers.homebrew_formula_recipe,
      ),
    );
    assert.equal(jobs.stage.permissions.contents, "write");
    assert.ok(
      jobs.stage.steps.every(
        (step) => step.uses !== intentionalAnswers.homebrew_formula_recipe,
      ),
    );
    assert.equal(
      jobs.prepare.steps.find((step) =>
        step.uses?.startsWith("actions/upload-artifact@"),
      ).with.name,
      jobs.stage.steps.find((step) =>
        step.uses?.startsWith("actions/download-artifact@"),
      ).with.name,
    );
  });

  test("release.yml stages nothing unless every build wrote its files", () => {
    const script = stepScript(
      renderIntentional().text(".github/workflows/release.yml"),
      "Collect the GitHub Release's files and write SHA256SUMS",
    );
    const attempt = (builds) => {
      const temp = mkdtempSync(join(scratch, "collect-"));
      for (const [build, files] of Object.entries(builds)) {
        mkdirSync(join(temp, "builds", build), {
          recursive: true,
        });
        for (const name of files) {
          writeFileSync(join(temp, "builds", build, name), name);
        }
      }
      const result = run("bash", ["-e", "-c", script], {
        env: {
          RUNNER_TEMP: temp,
          STAGED: join(temp, "staged"),
          BUILDS: "linux macos",
        },
        input: "",
      });
      return {
        ...result,
        sums: existsSync(join(temp, "staged/github-release/SHA256SUMS")),
      };
    };
    const none = attempt({});
    assert.notEqual(none.status, 0);
    assert.match(none.stdout, /::error::The build linux wrote no files/);
    assert.equal(none.sums, false);
    const missing = attempt({ linux: ["app-linux.tar.gz"] });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stdout, /::error::The build macos wrote no files/);
    assert.equal(missing.sums, false);
    const empty = attempt({ linux: ["app-linux.tar.gz"], macos: [] });
    assert.notEqual(empty.status, 0);
    assert.match(empty.stdout, /::error::The build macos wrote no files/);
    const unknown = attempt({
      linux: ["app-linux.tar.gz"],
      macos: ["app-macos.tar.gz"],
      freebsd: ["app-freebsd.tar.gz"],
    });
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stdout, /::error::freebsd is from no build/);
    const duplicate = attempt({ linux: ["app.tar.gz"], macos: ["app.tar.gz"] });
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stdout, /::error::Two builds wrote app\.tar\.gz/);
    assert.equal(duplicate.sums, false);
    assert.equal(
      attempt({ linux: ["a.tar.gz"], macos: ["b.tar.gz"] }).status,
      0,
    );
  });

  test("release.yml keeps the builds for as long as a failed run can be re-run", () => {
    const release = renderIntentional().text(".github/workflows/release.yml");
    assert.match(release, /retention-days: 30\n/);
    assert.match(
      release,
      /BUILDS: "x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu aarch64-apple-darwin x86_64-pc-windows-msvc"/,
    );
  });

  test("release.yml reports the stage's result, or the first failure", () => {
    const script = stepScript(
      renderIntentional().text(".github/workflows/release.yml"),
      "Choose the event",
    );
    const event = (env) => {
      const temp = mkdtempSync(join(scratch, "event-"));
      const output = join(temp, "output");
      writeFileSync(output, "");
      ok("bash", ["-e", "-c", script], {
        env: { GITHUB_OUTPUT: output, ...env },
      });
      const outputs = Object.fromEntries(
        readFileSync(output, "utf8")
          .trim()
          .split("\n")
          .map((line) => [
            line.slice(0, line.indexOf("=")),
            line.slice(line.indexOf("=") + 1),
          ]),
      );
      const message = {
        type: outputs.type,
        release: "1.0.0",
        step: "built",
        body: JSON.parse(outputs.body),
      };
      validateEvent(message);
      return message;
    };
    const result = {
      targets: {
        npm: { files: [{ name: "app-1.0.0.tgz", sha256: "a".repeat(64) }] },
      },
    };
    const commit = "a".repeat(40);
    assert.deepEqual(
      event({
        RESULTS: JSON.stringify(["success", "success", "success"]),
        STAGE: "success",
        COMMIT: commit,
        RESULT: JSON.stringify(result),
      }).body,
      { result: { ...result, commit } },
    );
    const missingCommit = run("bash", ["-e", "-c", script], {
      env: {
        STAGE: "success",
        COMMIT: "",
        RESULT: JSON.stringify(result),
      },
    });
    assert.equal(missingCommit.status, 1);
    assert.match(missingCommit.stdout, /The build did not identify its commit/);
    for (const [results, jobResult] of [
      [["success", "failure", "skipped"], "failure"],
      [["success", "cancelled", "skipped"], "cancelled"],
      [["failure", "skipped", "skipped"], "failure"],
      [["success", "success", "skipped"], "skipped"],
    ]) {
      const failed = event({
        RESULTS: JSON.stringify(results),
        STAGE: results[2],
        RESULT: "",
      });
      assert.equal(failed.type, "StepFailed");
      assert.deepEqual(failed.body, { result: { job_result: jobResult } });
    }
  });

  test("render only the steps of the targets the answers name", () => {
    const release = renderIntentional({
      ...intentionalAnswers,
      targets: ["npm"],
    }).text(".github/workflows/release.yml");
    assert.doesNotMatch(release, /^ {2}build:/m);
    assert.doesNotMatch(release, /cargo/);
    assert.doesNotMatch(release, /homebrew/);
    assert.doesNotMatch(release, /SHA256SUMS/);
    assert.match(release, /npm pack/);
    assert.match(release, /needs: \[describe, prepare, stage\]/);
  });

  test("pin a SHA-256 digest for each Intentional runner architecture", () => {
    const { sha256 } = intentionalPin();
    for (const platform of ["linux-x86_64", "linux-arm64"]) {
      assert.match(sha256[platform], /^[a-f0-9]{64}$/i, platform);
    }
  });

  test("verify each architecture's bootstrap archive before installing it", () => {
    const directory = mkdtempSync(join(scratch, "bootstrap-"));
    const bin = join(directory, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "uname"),
      '#!/usr/bin/env bash\ncase "$1" in -s) echo Linux ;; -m) echo "$FIXTURE_ARCH" ;; *) exit 1 ;; esac\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "curl"),
      `#!/usr/bin/env bash
set -euo pipefail
[[ "\${@: -1}" == "$FIXTURE_URL" ]]
cp "$FIXTURE_ARCHIVE" "\${@: -2:1}"
`,
      { mode: 0o755 },
    );
    const archives = [
      ["linux-x86_64", "x86_64"],
      ["linux-arm64", "aarch64"],
    ].map(([platform, arch]) => {
      const asset = `intentional-${platform}`;
      const archive = join(directory, `${asset}.tar.gz`);
      mkdirSync(join(directory, asset));
      const pack = (message) => {
        writeFileSync(
          join(directory, asset, "intentional"),
          `#!/usr/bin/env bash\necho "${message}"\n`,
          { mode: 0o755 },
        );
        ok("tar", ["-czf", archive, "-C", directory, asset]);
      };
      const versionOutput = `fixture Intentional for ${platform}`;
      pack(versionOutput);
      const digest = createHash("sha256")
        .update(readFileSync(archive))
        .digest("hex");
      return { platform, arch, asset, archive, versionOutput, digest, pack };
    });
    const original = {
      bootstrap_repository: "fixture-org/intentional-bootstrap",
      version: "0.6.0",
      sha256: Object.fromEntries(
        archives.map(({ platform, digest }) => [platform, digest]),
      ),
    };
    const [install] = installSteps(
      renderWithIntentionalPin({
        ...intentionalPin(),
        ...original,
      }),
    );
    assert.deepEqual(install.env, {
      INTENTIONAL_REPOSITORY: original.bootstrap_repository,
      INTENTIONAL_VERSION: original.version,
      INTENTIONAL_SHA256_X86_64: original.sha256["linux-x86_64"],
      INTENTIONAL_SHA256_ARM64: original.sha256["linux-arm64"],
    });
    for (const { arch, asset, archive, versionOutput, pack } of archives) {
      const runInstaller = () => {
        const runner = mkdtempSync(join(directory, "runner-"));
        const installed = join(runner, `intentional-${original.version}`);
        const pathFile = join(runner, "github-path");
        writeFileSync(pathFile, "");
        const result = run("bash", ["-c", install.run], {
          env: {
            ...install.env,
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: runner,
            GITHUB_PATH: pathFile,
            FIXTURE_ARCH: arch,
            FIXTURE_ARCHIVE: archive,
            FIXTURE_URL: `https://github.com/${original.bootstrap_repository}/releases/download/${original.version}/${asset}.tar.gz`,
          },
        });
        return {
          ...result,
          addedPath: readFileSync(pathFile, "utf8").trim(),
          installed,
        };
      };

      const verified = runInstaller();
      assert.equal(verified.status, 0, verified.stdout + verified.stderr);
      assert.ok(verified.stdout.includes(versionOutput));
      assert.equal(verified.addedPath, verified.installed);

      pack("Tampered fixture");
      const mismatch = runInstaller();
      assert.equal(mismatch.status, 1, mismatch.stdout + mismatch.stderr);
      assert.match(mismatch.stderr, /computed checksum did NOT match/);
      assert.equal(mismatch.addedPath, "");
      assert.ok(!existsSync(join(mismatch.installed, "intentional")));
    }
  });

  // The bootstrap renders only while the CLI has no release of its own;
  // releasing the CLI removes bootstrap_repository from the checked-in pin,
  // so bootstrap tests render this fixture rather than the real pin.
  const bootstrapPin = () => ({
    ...intentionalPin(),
    bootstrap_repository: "fixture-org/intentional-bootstrap",
  });

  test("bound every download in the bootstrap installer", () => {
    const rendered = renderWithIntentionalPin(bootstrapPin());
    const scripts = installSteps(rendered)
      .filter((step) => step.run)
      .map((step) => step.run.replace(/\\\n\s*/g, " "));
    const downloads = scripts.flatMap(
      (script) => script.match(/^\s*curl .*$/gm) ?? [],
    );
    assert.equal(
      downloads.length,
      2,
      "the bootstrap installer downloads Intentional and yq",
    );
    // Each bound appears once with its value, so a later option cannot
    // override it: the connection, each attempt, and when retries stop.
    const bounds = {
      "--connect-timeout": "20",
      "--max-time": "300",
      "--retry-max-time": "120",
      "--retry": "5",
    };
    for (const download of downloads) {
      const args = download.trim().split(/\s+/);
      for (const [option, value] of Object.entries(bounds)) {
        const at = args.flatMap((arg, index) =>
          arg === option ? [index] : [],
        );
        assert.equal(at.length, 1, `${option} once in: ${download}`);
        assert.equal(
          args[at[0] + 1],
          value,
          `${option} ${value} in: ${download}`,
        );
      }
      assert.ok(
        !args.some(
          (arg) =>
            /^-[^-]*m/.test(arg) ||
            arg.startsWith("--max-time=") ||
            arg.startsWith("--retry-max-time="),
        ),
        `no other form sets a bound in: ${download}`,
      );
    }
  });

  test("switch to the pinned install-only Action after the CLI publishes a release", () => {
    const { repository, action_sha } = intentionalPin();
    const next = {
      repository,
      action_sha,
      version: "0.7.0",
      sha256: {
        "linux-x86_64": "a".repeat(64),
        "linux-arm64": "b".repeat(64),
      },
    };
    const rendered = renderWithIntentionalPin(next);
    const [install, yq] = installSteps(rendered);
    assert.equal(repository, "wyrd-company/intentional-cli");
    assert.match(action_sha, /^[a-f0-9]{40}$/);
    assert.deepEqual(install, {
      uses: `${repository}@${action_sha}`,
      with: {
        command: "none",
        "intentional-version": next.version,
        "archive-sha256": `\${{ runner.arch == 'ARM64' && '${next.sha256["linux-arm64"]}' || '${next.sha256["linux-x86_64"]}' }}`,
      },
    });
    assert.deepEqual(yq, installSteps(renderIntentional())[1]);
    const allow = `- If your organization or repository allows only selected actions, allow ${repository}@${action_sha}, which installs Intentional in every workflow of this chain.`;
    assert.ok(
      setupList(rendered.result).includes(allow),
      "the setup list asks to allow the pinned Action",
    );
    assert.ok(
      !setupList(renderWithIntentionalPin(bootstrapPin()).result).some((line) =>
        line.includes("allows only selected actions"),
      ),
      "the bootstrap installs no third-party Action",
    );
    actionlint(rendered.target);
    ok(
      "task",
      [
        "lint:yaml-format",
        `YAML_PATH=${join(rendered.target, installActionPath)}`,
      ],
      { cwd: fileURLToPath(new URL("../", import.meta.url)) },
    );
  });

  const renderWithIntentionalPin = (pin) => {
    const copy = mkdtempSync(join(scratch, "cli-pin-"));
    cpSync(template, copy, { recursive: true });
    ok(
      "yq",
      ["-i", ".data.intentional = env(PIN)", join(copy, "template.yml")],
      {
        env: { PIN: JSON.stringify(pin) },
      },
    );
    return renderIntentional(intentionalAnswers, { templateCopy: copy });
  };

  test("install the pinned yq for the cut's hook check, checked against its digests", () => {
    const rendered = renderIntentional();
    const step = installSteps(rendered).find(
      ({ name }) => name === "Install yq 4.54.3",
    );
    assert.ok(step, "the install action has a step that installs yq");
    assert.equal(step.if, "inputs.yq == 'true'");
    assert.deepEqual(step.env, {
      YQ_VERSION: "4.54.3",
      YQ_SHA256_X86_64:
        "129534601871538efe0ba4c5e62a34fb1d5f469bcb975c4fddeb467d82974973",
      YQ_SHA256_ARM64:
        "89f69310b61b68d1245065a1241d1fc843f7a36cd6103ffd77ad987613bd1b67",
    });
    assert.match(step.run, /sha256sum --check --strict/);
    const cut = JSON.parse(
      ok("yq", [
        "-o=json",
        ".runs.steps",
        join(
          rendered.target,
          ".github/actions/intentional-release/cut/action.yml",
        ),
      ]),
    );
    assert.deepEqual(cut[0], {
      uses: "./.github/actions/intentional-release/install",
      with: { yq: "true" },
    });
  });

  test("fail version.yml on the release pull request route, after the pull request is updated, while a release hook is refused", () => {
    const stepsOf = (answers) =>
      JSON.parse(
        ok("yq", [
          "-o=json",
          ".jobs.cut.steps",
          join(
            renderIntentional(answers).target,
            ".github/workflows/version.yml",
          ),
        ]),
      );
    const steps = stepsOf({
      ...intentionalAnswers,
      requires_pull_requests: true,
    });
    const names = steps.map(({ name, id }) => name ?? id);
    const fail = names.indexOf("Fail while a release hook is refused");
    assert.ok(fail > names.indexOf("Open or update the release pull request"));
    assert.equal(fail, names.length - 1);
    assert.equal(steps[fail].if, "steps.cut.outputs.hooks-refused == 'true'");
    assert.equal(run("bash", ["-c", steps[fail].run]).status, 1);
    // The default branch route refuses before it lands anything instead.
    assert.ok(
      !stepsOf(intentionalAnswers).some(
        ({ name }) => name === "Fail while a release hook is refused",
      ),
    );
  });

  test("call Intentional Release at release.intentional.foo", () => {
    const rendered = renderIntentional();
    for (const action of ["verify", "report"]) {
      assert.match(
        rendered.text(
          `.github/actions/intentional-release/${action}/action.yml`,
        ),
        /default: "https:\/\/release\.intentional\.foo"/,
      );
    }
  });

  test("abandon.yml takes the release alone and reports ReleaseAbandoned", () => {
    const abandon = renderIntentional().text(".github/workflows/abandon.yml");
    assert.match(abandon, /inputs:\n {6}release:\n/);
    assert.doesNotMatch(abandon, /step:/);
    assert.doesNotMatch(abandon, /verify/);
    assert.match(abandon, /type: ReleaseAbandoned/);
  });

  test("render the Release contents check only on the stricter path", () => {
    for (const answers of [
      intentionalAnswers,
      { ...intentionalAnswers, requires_pull_requests: true },
    ]) {
      const rendered = renderIntentional(answers);
      assert.ok(
        !existsSync(
          join(rendered.target, ".github/workflows/release-contents.yml"),
        ),
      );
    }
  });
});

// A repository with two release units, app and app-docs, as Intentional's
// are shaped: app is published to the GitHub Release and npm, and app-docs
// is released on its own tag and published nowhere. Its origin is a bare
// repository beside it.
const intentionalHooks = [
  "docs publish-docs.yml intentional-docs follows=github-release",
  "product-page publish-docs.yml intentional follows=github-release permissions=contents:read,pages:write secrets=DOCS_PUBLISHER_KEY",
];

const jobsOf = (rendered, workflow) =>
  JSON.parse(
    ok("yq", [
      "-o=json",
      ".jobs",
      join(rendered.target, ".github/workflows", workflow),
    ]),
  );

// A copy of the template that also offers the Versioned level, which this
// version of the template does not, so the Versioned job graph of
// run-<hook>.yml can be rendered.
const versionedTemplate = () => {
  const copy = mkdtempSync(join(scratch, "template-versioned-"));
  cpSync(template, copy, { recursive: true });
  const file = join(copy, "template.yml");
  const text = readFileSync(file, "utf8");
  assert.match(text, /rendered_levels: \[tracked\]/);
  writeFileSync(
    file,
    text.replace(
      "rendered_levels: [tracked]",
      "rendered_levels: [versioned, tracked]",
    ),
  );
  return copy;
};

// Intentional's answers with every publish target, the announcement, two
// hooks and the release pull request route's stricter path: every workflow
// and job the template renders.
const everyWorkflowAnswers = {
  ...intentionalAnswers,
  requires_pull_requests: true,
  release_contents_check: true,
  hooks: intentionalHooks,
};
const everyWorkflowRenders = new Map();

// A copy of that render, from the template or the copy of it given, which
// the caller may change. Each template is rendered once.
const renderedEveryWorkflow = (templateCopy = template) => {
  if (!everyWorkflowRenders.has(templateCopy))
    everyWorkflowRenders.set(
      templateCopy,
      renderIntentional(everyWorkflowAnswers, { templateCopy }),
    );
  const rendered = everyWorkflowRenders.get(templateCopy);
  const target = mkdtempSync(join(scratch, "every-workflow-"));
  cpSync(rendered.target, target, { recursive: true });
  return { target, templateFiles: rendered.templateFiles };
};

// A copy of the template, or of the copy given, with template.yml's data
// changed by a yq expression.
const templateWithData = (expression, base = template) => {
  const copy = mkdtempSync(join(scratch, "template-data-"));
  cpSync(base, copy, { recursive: true });
  ok("yq", ["-i", expression, join(copy, "template.yml")]);
  return copy;
};

// The template, or the copy given, in the install mode it does not render
// now: downloading Intentional from the bootstrap repository if it installs
// it with the Intentional Action, and with the Action if it bootstraps.
const otherInstallModes = new Map();
const otherInstallMode = (base = template) => {
  if (!otherInstallModes.has(base))
    otherInstallModes.set(base, otherInstallModeOf(base));
  return otherInstallModes.get(base);
};
const otherInstallModeOf = (base) =>
  templateWithData(
    readYaml(
      join(base, "template.yml"),
      ".data.intentional.bootstrap_repository",
    ) === null
      ? '.data.intentional.bootstrap_repository = "wyrd-company/intentional"'
      : "del(.data.intentional.bootstrap_repository)",
    base,
  );

// The pins template.yml declares, which automation changes as new versions
// are released: the commit of each Action, and each tool's version and
// digests. Each must have its kind's shape, so that a pin carries no code.
const pinShapes = {
  commit: /^[0-9a-f]{40}$/,
  digest: /^[0-9a-f]{64}$/,
  version: /^\d+(\.\d+){0,2}$/,
};
const pinsIn = (data) =>
  [
    [["intentional", "action_sha"], "commit"],
    [["intentional", "version"], "version"],
    [["yq", "version"], "version"],
    [["cargo_version"], "version"],
    [["node_version"], "version"],
    [["npm_version"], "version"],
    [["verdaccio_version"], "version"],
    ...["intentional", "yq"].flatMap((tool) =>
      Object.keys(data[tool].sha256).map((platform) => [
        [tool, "sha256", platform],
        "digest",
      ]),
    ),
    ...Object.keys(data.actions).map((action) => [
      ["actions", action],
      "commit",
    ]),
  ].map(([path, kind]) => {
    const name = path.join(".");
    // An Action's commit comes before the comment naming its version.
    const value = String(path.reduce((at, key) => at?.[key], data)).replace(
      /\s+#.*$/,
      "",
    );
    assert.match(value, pinShapes[kind], `template.yml pins ${name}`);
    return { name, path, kind, value };
  });

// A stand-in for a pin: a value of its kind's shape made from its name, so
// that each pin has its own.
const standIn = ({ name, kind }) => {
  const bytes = createHash("sha256").update(`pin ${name}`).digest();
  if (kind === "commit") return bytes.toString("hex").slice(0, 40);
  if (kind === "digest") return bytes.toString("hex");
  return `${bytes[0]}.${bytes[1]}.${bytes[2]}`;
};

// The template, or the copy given, with each pin template.yml declares set
// to its stand-in. The template prints a pin wherever it uses one and tests
// none in a condition, so its render differs from the real one only where
// the pins are printed, and changing a pin changes nothing in it.
const standInTemplates = new Map();
const withStandInPins = (base = template) => {
  if (!standInTemplates.has(base)) {
    const pins = pinsIn(readYaml(join(base, "template.yml"), ".data"));
    const values = pins.map(standIn);
    assert.equal(new Set(values).size, values.length, "a stand-in per pin");
    standInTemplates.set(
      base,
      templateWithData(
        pins
          .map(
            ({ path }, index) =>
              `.data${path.map((key) => `[${JSON.stringify(key)}]`).join("")} = ${JSON.stringify(values[index])}`,
          )
          .join(" | "),
        base,
      ),
    );
  }
  return standInTemplates.get(base);
};

// The values template.yml declares that are not pins. The render with
// stand-in pins keeps each as it is, so a change to one is a change to what
// renders it.
const notPins = new Set([
  "chain_workflows[]",
  "intentional.bootstrap_repository",
  "intentional.repository",
  "linux_x64_smoke_runners[]",
  "rendered_levels[]",
  "service_url",
]);

// The values template.yml declares that are neither pins nor named as not
// pins, by their path.
const unclassifiedData = (data) => {
  const paths = (value, path) =>
    Array.isArray(value)
      ? value.flatMap((item) => paths(item, `${path}[]`))
      : value !== null && typeof value === "object"
        ? Object.entries(value).flatMap(([key, item]) =>
            paths(item, path === "" ? key : `${path}.${key}`),
          )
        : [path];
  const pins = new Set(pinsIn(data).map(({ name }) => name));
  return [...new Set(paths(data, ""))]
    .filter((path) => !pins.has(path) && !notPins.has(path))
    .sort();
};

const readYamlFile = (file) => JSON.parse(ok("yq", ["-o=json", ".", file]));
const editYaml = (rendered, path, expression) =>
  ok("yq", ["-i", expression, join(rendered.target, path)]);

// Every workflow in the repository: every file under .github/workflows,
// whatever its extension, since GitHub runs .yaml files as it does .yml.
const workflowsIn = (rendered) =>
  filesIn(rendered.target)
    .filter((path) => path.startsWith(".github/workflows/"))
    .map((path) => {
      const workflow = readYamlFile(join(rendered.target, path));
      assert.equal(typeof workflow?.jobs, "object", `${path} has jobs`);
      return { file: path.slice(".github/workflows/".length), workflow };
    });

// Every job of every workflow, as workflow file and job.
const jobsIn = (rendered) =>
  workflowsIn(rendered).flatMap(({ file, workflow }) =>
    Object.entries(workflow.jobs).map(([id, job]) => ({
      name: `${file} ${id}`,
      workflow,
      job,
    })),
  );

test("every workflow the template renders is read", () => {
  const files = workflowsIn(renderedEveryWorkflow()).map(({ file }) => file);
  for (const workflow of [
    "abandon.yml",
    "announce.yml",
    "publish-crates-io.yml",
    "publish-github-action-major-tag.yml",
    "publish-github-release.yml",
    "publish-homebrew.yml",
    "publish-npm.yml",
    "release-contents.yml",
    "release.yml",
    "run-docs.yml",
    "run-product-page.yml",
    "smoke.yml",
    "version.yml",
  ])
    assert.ok(files.includes(workflow), workflow);
});

// The jobs that pass a called workflow secrets: inherit, and the secrets
// every other call passes, by job.
const secretsPassed = (rendered) => {
  const inherit = [];
  const named = {};
  for (const { name, job } of jobsIn(rendered)) {
    if (job.secrets === "inherit") inherit.push(name);
    else if (job.secrets !== undefined) named[name] = Object.keys(job.secrets);
  }
  return { inherit, named };
};

describe("the secrets the rendered workflows pass", () => {
  test("are never secrets: inherit, and for a hook only the secrets it names", () => {
    assert.deepEqual(secretsPassed(renderedEveryWorkflow()), {
      inherit: [],
      named: { "run-product-page.yml hook": ["DOCS_PUBLISHER_KEY"] },
    });
  });

  test("would be found inherited in a workflow of either extension", () => {
    const rendered = renderedEveryWorkflow();
    for (const file of ["docs-again.yaml", "docs-again"])
      writeFileSync(
        join(rendered.target, ".github/workflows", file),
        [
          "on: workflow_dispatch",
          "jobs:",
          "  docs:",
          "    uses: ./.github/workflows/publish-docs.yml",
          "    secrets: inherit",
          "",
        ].join("\n"),
      );
    assert.deepEqual(secretsPassed(rendered).inherit, [
      "docs-again docs",
      "docs-again.yaml docs",
    ]);
  });
});

// Whether a job's GITHUB_TOKEN can mint an OIDC token: id-token: write, or
// write-all, in the job's own permissions if it sets any, or else in its
// workflow's. With neither, GitHub's default grants no id-token to a
// workflow an event starts, but a workflow that another calls gets its
// caller's, so it is taken to hold one.
const triggers = (workflow) =>
  typeof workflow.on === "string"
    ? [workflow.on]
    : Array.isArray(workflow.on)
      ? workflow.on
      : Object.keys(workflow.on ?? {});
const mintsToken = (workflow, job) => {
  const permissions =
    job.permissions !== undefined
      ? job.permissions
      : workflow.permissions !== undefined
        ? workflow.permissions
        : triggers(workflow).includes("workflow_call")
          ? "write-all"
          : {};
  return permissions === "write-all" || permissions?.["id-token"] === "write";
};

// The code a job holding id-token: write may run, by the SHA-256 of its
// fingerprint, taken from the render with stand-in pins: each such job as a
// whole, with every field of every step and its workflow's fields, and each
// of the template's files it reaches, by its path and content. Each was
// read and runs none of the repository's code. A change to a job or to a
// file it reaches changes its digest, so the job fails the test below until
// the new code is read and its digest added here. A pin's new value changes
// none of them: what a newly pinned version does is reviewed where the pin
// changes.
const tokenSafeCode = new Map([
  [
    "702b90175e1fca6f9cde7889d1ad48d8c431a741b13c9d5f731eef600b5b0b07",
    "abandon.yml report: checkout of the template's actions, and the report action",
  ],
  [
    "3fb8e3d341381cd83615aa8d0f483dde220384ffe2bbf4bbfc219b4c58c65be5",
    "announce.yml report: checkout of the template's actions, and the report action with the announce job's result",
  ],
  [
    "4ad150f4bcecc9fae371d20f64439086b360408c7ab540e571815239070f25b9",
    "publish-crates-io.yml report: checkout of the template's actions, and the report action with the publish job's result",
  ],
  [
    "3bd8c004f9fd22559b87335f96f48964dcf5573e0ca4981e14ad65044bb8a7f8",
    "publish-github-action-major-tag.yml publish: checkout with history, verify, describe, and Point the major tag: branch-refs.sh, jq, git, and older-anchors.mjs",
  ],
  [
    "704053bcd561fdceb22a1525dea56d6ab838994ab780d74a37138b35d5c2d1b8",
    "publish-github-action-major-tag.yml report: checkout of the template's actions, and the report action with the publish job's result",
  ],
  [
    "eb04fd704ff3e78bb5d40b18e1f2f53fed7702cea185bde9f511767cd20af033",
    "publish-github-release.yml publish: checkout, verify, describe, and Publish the staged draft: jq and gh release",
  ],
  [
    "ff3bf43484216fcd352713dd9135d2eb709376c9c2236121e5af3514de4a9e64",
    "publish-github-release.yml report: checkout of the template's actions, and the report action with the publish job's result",
  ],
  [
    "b6c53c5a21cd455fd3fd21c9b5c62492a04aa1a4e59a4ee7504794b340c14a05",
    "publish-homebrew.yml download: checkout, verify, describe, Download the staged formula: jq and download.sh, and upload-artifact",
  ],
  [
    "430c03038a47c90d690bd87327f7040fac1f8782779080b9c4155103b9e1ce52",
    "publish-homebrew.yml publish: checkout, verify, download-artifact, checkout of the tap with its deploy key, and Commit and push the staged formula: realpath, install and git in the tap's checkout",
  ],
  [
    "dde58a8e2d23ab68b80bd1ee25863e83314490a06cb9db0b257d7dd95a246fdb",
    "publish-homebrew.yml report: checkout of the template's actions, and the report action with the publish job's result",
  ],
  [
    "6f9e9f298afb1581d4f29a0e4b42f5e0fdd733d1d29ce6f67e6176ff5f5f18e0",
    "publish-npm.yml download: checkout, verify, describe, Download the npm tarballs: jq and download.sh, and upload-artifact",
  ],
  [
    "230716bce7a9c16f1e0282dc6eeb3635c0e0ffb420aea3e8d7d4300c8ec7a365",
    "publish-npm.yml publish: checkout, verify, setup-node at the pinned Node.js with no package manager cache, npm install --global --ignore-scripts of the pinned npm, download-artifact, and npm publish --ignore-scripts of each staged tarball, with openssl, curl and jq",
  ],
  [
    "ea4d83c37ebbd8c5f1661aeed35675bfc51b3e75b4d3b1827ae8dda1d6497ff8",
    "publish-npm.yml report: checkout of the template's actions, and the report action with the publish job's result",
  ],
  [
    "e12fc86772ba1d19980db3b6c81173519817c46a3d3caf84f2118e3be9f49c8f",
    "release.yml describe: checkout, Check the step, verify, and describe",
  ],
  [
    "ca646f781b48cb3ceda3125253e89b3d317080de7c77be078d4e26d3c8e38f9e",
    "release.yml report: checkout, Choose the event: jq and echo, and the report action",
  ],
  [
    "872a7e92854ef41a6c53adef2b16be9baa7bfb7961c66a35eb8c1b3f082e3ec4",
    "release.yml stage: checkout, verify, download-artifact of the prepared files, mkdir, and the stage action",
  ],
  [
    "10a96a83a6251da4259680ccd5c808102a178168fed2a9526b6d960e812648e4",
    "run-docs.yml report: checkout, Choose the event: echo, and the report action",
  ],
  [
    "a16e3c3a55ad9e6ec89a1e849036ebe6587176882413ee7fecf6475303e21f32",
    "run-docs.yml verify: checkout, Check the step, verify, and Record the attempt that asked: echo",
  ],
  [
    "47f08de5db9e8c97f7eb327406875abb79aff2ecdda1a088e5ba9f02f5f30f57",
    "run-product-page.yml report: checkout, Choose the event: echo, and the report action",
  ],
  [
    "434231960728fd2458f476ebebe9b181f4535003eda524f2e074502826b343d0",
    "run-product-page.yml verify: checkout, Check the step, verify, and Record the attempt that asked: echo",
  ],
  [
    "e6b73480f7e61b11426a84e324e7bad57316f9471d8b7730f8ea0837e39a29d3",
    "smoke.yml download: checkout, verify, describe, Select the files: jq, Download files from the draft: jq and download.sh, and upload-artifact",
  ],
  [
    "1304fba3432e155ccc1e3e78a53b1b0c526da59ca4891b0c4b949e35d184f533",
    "smoke.yml report: checkout, verify, Choose the event: jq and echo, and the report action",
  ],
  [
    "164e98a5500dd4835c255075cfbd09941d15b32445666c2be406d3c07a63274d",
    "version.yml report: checkout, the report action, and Delete the reported cut record: branch-refs.sh and git push",
  ],
  [
    "71ccae3d1b4319033820366490e2da5b26e6c6ef48292aac55d9b61faac1b4e2",
    "branch-refs.sh: branch-refs.sh: shell functions over git, jq and awk",
  ],
  [
    "b805fe1984c944ab2d536050a7f147e11db497772952bfd8b929c272fa58d9c4",
    "describe/action.yml: the describe action: the install action, then describe.sh",
  ],
  [
    "707ba998be61fa79583ea4209ca9f0d58be0399d573e05dadc1532f5633ea29b",
    "describe/describe.sh: describe.sh: git, intentional verify, jq, sed, and awk over the changelog",
  ],
  [
    "8b64fa88a6103244010d49253ccf1f4337596d33fcbb49a5a3f45037f266714f",
    "install/action.yml: the install action, downloading Intentional from the bootstrap repository: curl under connect, per-attempt and retry-window limits for Intentional, and yq, each checked against its pinned SHA-256 digest",
  ],
  [
    "18d19f7d94318fe1d0eecefb3f3a87abdff0ffccb0d2c1ca67c1db5cf77f405c",
    "install/action.yml: the install action, installing Intentional with the Intentional Action at its pinned commit with command: none, the pinned version and each architecture's pinned digest, and yq as above",
  ],
  [
    "29b191981b5fcd581bda304afc0fee7b962d8fe31371ee5cea0859bf5005cb3e",
    "publish/download.sh: download.sh: gh api, jq and sha256sum over the draft's assets",
  ],
  [
    "7a928b4a68989b6df1a40712d905074f2cc90cc9b86e3fb85fd576dc4062c4ad",
    "publish/older-anchors.mjs: older-anchors.mjs: reads the anchor branches and runs intentional verify",
  ],
  [
    "2809a629311a1b1bf3b57f377a9bc588b7ebe08ef3b5655b2fbc6b214238a53b",
    "report/action.yml: the report action's definition: a node action whose service input defaults to the template's service URL",
  ],
  [
    "07feed88406293a49f8e79f67d2990501c39237618919c9cbfdb2ee24fcae13b",
    "report/index.mjs: the report action: posts the step's event to Intentional Release with the run's OIDC token",
  ],
  [
    "03df9c8cd5cfb9a905089a2dfd04923508d2295e508e0085cbd02a2087b23dbe",
    "service.mjs: the actions' shared module: reads inputs, writes outputs, and calls the service with fetch; imports only Node's crypto, fs and timers",
  ],
  [
    "d2e146d60168ad88a004d9aa7dc32fbe12e3b220e854cd149164cb0d80a92cb2",
    "stage/action.yml: the stage action's definition: a node action",
  ],
  [
    "1a3cbaeaed05bfd8475f7d13c72219867104752f54e840a467f8957c05f6390a",
    "stage/index.mjs: the stage action: reads the prepared files and uploads them to the draft with fetch",
  ],
  [
    "95cfbabd14c7aaf2ac0dfd326396b357d3146c53119f5b475167b05a9c2d3d45",
    "verify/action.yml: the verify action's definition: a node action whose service input defaults to the template's service URL",
  ],
  [
    "07337b9aeb91ca214f7d5bb0f29ec8a4799d2172878a6d88d342a595cf20179c",
    "verify/index.mjs: the verify action: asks Intentional Release whether to run, with the run's OIDC token for the service's audience",
  ],
]);

// The jobs holding id-token: write that run code beyond those: each runs
// the repository's code, its build, formula, smoke or announce action, its
// npm lifecycle scripts, its staged files, or Cargo in its checkout, which
// runs any credential provider the checkout's Cargo configuration names,
// even with --no-verify. Moving their dispatch
// verification out waits on the decision wyrd-company/intentional-release#45
// asks for; until then this list fails the test when a job joins it, and
// when one leaves it without the list being updated.
const pendingTokenJobs = [
  "announce.yml announce",
  "publish-crates-io.yml publish",
  "release.yml build",
  "release.yml prepare",
  "smoke.yml action",
  "smoke.yml binaries",
  "smoke.yml crates",
  "smoke.yml homebrew",
  "smoke.yml npm",
];

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// The template's files that the seeds name, and those they name in turn: a
// path under the template's actions, a file of a composite action named
// from $GITHUB_ACTION_PATH, and a module's relative import. A seed is a
// script's text, or one of the template's files, which is included itself.
const templateClosure = (rendered, seeds, actionFolder) => {
  const files = new Set();
  const include = (path) => {
    if (!rendered.templateFiles.has(path) || files.has(path)) return;
    files.add(path);
    visit(
      readFileSync(join(rendered.target, path), "utf8"),
      /\.m?js$/.test(path) ? posix.dirname(path) : undefined,
    );
  };
  const visit = (text, moduleFolder) => {
    const named = [
      ...text.matchAll(/\.github\/actions\/intentional-release\/[\w./-]+/g),
    ].map(([path]) => path.replace(/\.+$/, ""));
    if (actionFolder !== undefined)
      for (const [, path] of text.matchAll(
        /(?:\$\{?GITHUB_ACTION_PATH\}?|\$\{\{\s*github\.action_path\s*\}\})\/([\w./-]+)/g,
      ))
        named.push(posix.join(actionFolder, path.replace(/\.+$/, "")));
    if (moduleFolder !== undefined)
      for (const [, path] of text.matchAll(
        /\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g,
      ))
        named.push(posix.join(moduleFolder, path));
    for (const path of named) include(posix.normalize(path));
  };
  for (const seed of seeds)
    if (seed.path !== undefined) include(seed.path);
    else visit(seed.text);
  return [...files].sort();
};

// What steps reach: the files of each of the template's actions they use,
// with what those actions use in turn, the template's files their scripts
// name, and the files those name or import. And what they run from outside
// the template: an action the template did not write, or a container
// image. A third-party action is in the job's fingerprint, at its commit.
const reach = (rendered, steps, reached) => {
  for (const step of steps) {
    if (step.run !== undefined) {
      for (const path of templateClosure(rendered, [{ text: step.run }]))
        reached.files.add(path);
      continue;
    }
    const uses = step.uses ?? "";
    if (uses.startsWith("docker://")) reached.outside.push(`uses ${uses}`);
    if (!uses.startsWith("./")) continue;
    const folder = posix.normalize(uses.slice(2)).replace(/\/$/, "");
    const file = ["action.yml", "action.yaml"]
      .map((name) => posix.join(folder, name))
      .find((path) => rendered.templateFiles.has(path));
    if (file === undefined) {
      reached.outside.push(`uses ${uses}`);
      continue;
    }
    const own = [...rendered.templateFiles]
      .filter((path) => path.startsWith(`${folder}/`))
      .map((path) => ({ path }));
    for (const path of templateClosure(rendered, own, folder))
      reached.files.add(path);
    const action = readYamlFile(join(rendered.target, file));
    reach(
      rendered,
      (action.runs?.steps ?? []).filter((inner) => inner.uses !== undefined),
      reached,
    );
  }
};

// What a job holding id-token: write runs that no one has reviewed: the job
// itself, unless its fingerprint is reviewed, each of the template's files
// it reaches, unless its fingerprint is, and anything it runs from outside
// the template: a workflow, action, container or services the template did
// not write.
const unreviewedInJob = (rendered, workflow, job, seen) => {
  const reached = { files: new Set(), outside: [] };
  if (
    job.uses !== undefined &&
    !rendered.templateFiles.has(posix.normalize(job.uses))
  )
    reached.outside.push(`calls ${job.uses}`);
  if (job.container !== undefined) reached.outside.push("runs in a container");
  if (job.services !== undefined) reached.outside.push("starts services");
  reach(rendered, job.steps ?? [], reached);
  const { jobs, ...around } = workflow;
  const fingerprints = [
    ["the job", sha256(JSON.stringify({ workflow: around, job }))],
    ...[...reached.files].sort().map((path) => [
      path,
      sha256(
        JSON.stringify({
          path,
          content: readFileSync(join(rendered.target, path), "utf8"),
        }),
      ),
    ]),
  ];
  for (const [, digest] of fingerprints) seen.add(digest);
  return [
    ...reached.outside,
    ...fingerprints
      .filter(([, digest]) => !tokenSafeCode.has(digest))
      .map(([what, digest]) => `${what} (${digest})`),
  ];
};

// The jobs holding id-token: write that run code no one has reviewed, what
// each runs that is not, and the digest of everything those jobs run.
const tokenJobsRunningCode = (rendered) => {
  const seen = new Set();
  const found = {};
  for (const { name, workflow, job } of jobsIn(rendered))
    if (mintsToken(workflow, job)) {
      const unreviewed = unreviewedInJob(rendered, workflow, job, seen);
      if (unreviewed.length > 0) found[name] = unreviewed;
    }
  return { jobs: Object.keys(found).sort(), found, seen };
};

// What the render with stand-in pins must share with the real one: the
// files, and each job's permissions and the actions its steps use.
const structureOf = (rendered) => ({
  files: [...rendered.templateFiles].sort(),
  jobs: jobsIn(rendered).map(({ name, job }) => ({
    name,
    permissions: job.permissions ?? null,
    steps: (job.steps ?? []).map((step) =>
      (step.uses ?? "run").replace(/@.*/, ""),
    ),
  })),
});

// The jobs tokenJobsRunningCode finds in a copy of the render with stand-in
// pins, from the template or the copy of it given, after change.
const tokenJobsAfter = (change, templateCopy = template) => {
  const rendered = renderedEveryWorkflow(withStandInPins(templateCopy));
  change(rendered);
  return tokenJobsRunningCode(rendered).jobs;
};

// A copy of the template, or of the copy given, with one of its files
// changed.
const templateWithFile = (path, change, base = template) => {
  const copy = mkdtempSync(join(scratch, "template-file-"));
  cpSync(base, copy, { recursive: true });
  const file = join(copy, path);
  const before = readFileSync(file, "utf8");
  const after = change(before);
  assert.notEqual(after, before, `${path} changed`);
  writeFileSync(file, after);
  return copy;
};

// The jobs that hold id-token: write, run the template's describe action,
// and are not pending.
const describingJobs = [
  "publish-github-action-major-tag.yml publish",
  "publish-github-release.yml publish",
  "publish-homebrew.yml download",
  "publish-npm.yml download",
  "release.yml describe",
  "smoke.yml download",
];
const appendTo = (rendered, path, text) =>
  writeFileSync(
    join(rendered.target, path),
    readFileSync(join(rendered.target, path), "utf8") + text,
  );
const actions = ".github/actions/intentional-release";

describe("the OIDC tokens the rendered workflows can mint", () => {
  test("stay out of every job that runs code no one has reviewed, but those pending, in either install mode", () => {
    const seen = new Set();
    for (const templateCopy of [template, otherInstallMode()]) {
      const real = renderedEveryWorkflow(templateCopy);
      const standing = renderedEveryWorkflow(withStandInPins(templateCopy));
      // The stand-in pins change nothing but the pins.
      assert.deepEqual(structureOf(standing), structureOf(real));
      const scan = tokenJobsRunningCode(standing);
      const unexpected = Object.fromEntries(
        Object.entries(scan.found).filter(
          ([job]) => !pendingTokenJobs.includes(job),
        ),
      );
      assert.deepEqual(
        scan.jobs,
        pendingTokenJobs,
        `jobs holding id-token: write that run unreviewed code: ${JSON.stringify(unexpected, null, 2)}`,
      );
      for (const digest of scan.seen) seen.add(digest);
    }
    // Each reviewed digest is still run by some job in one mode or the
    // other.
    assert.deepEqual(
      [...tokenSafeCode.keys()].filter((digest) => !seen.has(digest)),
      [],
    );
  });

  test("stay out of the same jobs after the template's pins change, in either install mode", () => {
    for (const repin of [
      [
        `.data.intentional.action_sha = "${"1".repeat(40)}"`,
        '.data.intentional.version = "9.8.7"',
        `.data.intentional.sha256["linux-x86_64"] = "${"2".repeat(64)}"`,
        `.data.intentional.sha256["linux-arm64"] = "${"3".repeat(64)}"`,
        '.data.yq.version = "5.0.1"',
        `.data.yq.sha256["linux-x86_64"] = "${"4".repeat(64)}"`,
        `.data.yq.sha256["linux-arm64"] = "${"5".repeat(64)}"`,
        '.data.npm_version = "12.0.1"',
        '.data.node_version = "26"',
        '.data.cargo_version = "1.95.0"',
        '.data.verdaccio_version = "7.0.1"',
        `.data.actions |= map_values("${"6".repeat(40)} # v99.0.0")`,
      ].join(" | "),
      // A pin equal to a number the install action uses for itself, in
      // --connect-timeout 20.
      '.data.node_version = "20"',
      // Two pins with the same value.
      '.data.npm_version = "4.54.3" | .data.yq.version = "4.54.3"',
    ]) {
      const repinned = templateWithData(repin);
      for (const templateCopy of [repinned, otherInstallMode(repinned)]) {
        assert.deepEqual(
          structureOf(renderedEveryWorkflow(withStandInPins(templateCopy))),
          structureOf(renderedEveryWorkflow(templateCopy)),
          repin,
        );
        assert.deepEqual(
          tokenJobsAfter(() => {}, templateCopy),
          pendingTokenJobs,
          repin,
        );
      }
    }
    // The repository the Intentional Action comes from is not a pin.
    assert.deepEqual(
      tokenJobsAfter(
        () => {},
        templateWithData(
          '.data.intentional.repository = "someone-else/intentional-cli" | del(.data.intentional.bootstrap_repository)',
        ),
      ),
      [...pendingTokenJobs, ...describingJobs].sort(),
    );
  });

  test("would be found where the template uses a pin elsewhere, or changes a value that equals one", () => {
    const install = `template/${actions}/install/action.yml`;
    // Another pin printed where the Intentional version was.
    const swapped = templateWithFile(install, (text) =>
      text.replace(
        "INTENTIONAL_VERSION: {{ intentional.version | tojson }}",
        "INTENTIONAL_VERSION: {{ yq.version | tojson }}",
      ),
    );
    assert.deepEqual(
      tokenJobsAfter(() => {}, swapped),
      [...pendingTokenJobs, ...describingJobs].sort(),
    );
    // A literal the install action uses, while a pin has the same value.
    const retimed = templateWithFile(
      install,
      (text) => text.replaceAll("--connect-timeout 20", "--connect-timeout 21"),
      templateWithData('.data.node_version = "20"'),
    );
    assert.deepEqual(
      tokenJobsAfter(() => {}, retimed),
      [...pendingTokenJobs, ...describingJobs].sort(),
    );
  });

  test("would be refused where the template tests a pin in a condition", () => {
    // A job the template renders only for one value of a pin is missing
    // from the render with stand-in pins, so that render is not the real
    // one with other pins, and the structure check says so.
    const conditional = templateWithFile(
      "template/.github/workflows/release.yml",
      (text) =>
        `${text.trimEnd()}\n{% if node_version == "24" %}\n  extra:\n    runs-on: ubuntu-latest\n    permissions:\n      id-token: write\n    steps:\n      - run: npm test\n{% endif %}\n`,
    );
    assert.notDeepEqual(
      structureOf(renderedEveryWorkflow(withStandInPins(conditional))),
      structureOf(renderedEveryWorkflow(conditional)),
    );
  });

  test("would be found running code from outside the template, even with a reviewed fingerprint", () => {
    const rendered = renderedEveryWorkflow(withStandInPins());
    editYaml(
      rendered,
      ".github/workflows/release.yml",
      [
        '.jobs.report.steps += [{"uses": "./.github/actions/build-release"}]',
        '.jobs.report.container = "ghcr.io/example/build:1"',
        '.jobs.report.services.cache.image = "ghcr.io/example/cache:1"',
      ].join(" | "),
    );
    const job = tokenJobsRunningCode(rendered).found["release.yml report"];
    const digest = job
      .map((what) => what.match(/^the job \(([0-9a-f]{64})\)$/)?.[1])
      .find(Boolean);
    assert.ok(digest, JSON.stringify(job));
    tokenSafeCode.set(digest, "release.yml report with outside code");
    try {
      assert.deepEqual(
        tokenJobsRunningCode(rendered).found["release.yml report"],
        [
          "runs in a container",
          "starts services",
          "uses ./.github/actions/build-release",
        ],
      );
    } finally {
      tokenSafeCode.delete(digest);
    }
  });

  test("leave no value template.yml declares that is neither a pin nor named as not one", () => {
    const data = readYaml(join(template, "template.yml"), ".data");
    assert.deepEqual(unclassifiedData(data), []);
    // A new pin is not one until pinsIn names it, so its first re-pin
    // cannot change a reviewed digest unnoticed.
    assert.deepEqual(
      unclassifiedData({
        ...data,
        git_version: "2.50.0",
        intentional: { ...data.intentional, minisign_key: "RWQ" },
      }),
      ["git_version", "intentional.minisign_key"],
    );
    // A pin that is not a full commit SHA is refused.
    assert.throws(
      () =>
        pinsIn({ ...data, actions: { ...data.actions, checkout: "v7.0.1" } }),
      /template\.yml pins actions\.checkout/,
    );
  });

  test("would be found where any field of a reviewed job, a step of it or its workflow changes", () => {
    const release = ".github/workflows/release.yml";
    for (const [expression, jobs] of [
      // The verify action's service: the audience of the OIDC token, and
      // where it is sent.
      [
        '(.jobs.describe.steps[] | select(.id == "verify")).with.service = "https://release.example.com"',
        ["release.yml describe"],
      ],
      // Another input to the template's report action.
      [
        '(.jobs.report.steps[] | select(.uses == "./.github/actions/intentional-release/report")).with.type = "StepSucceeded"',
        ["release.yml report"],
      ],
      // A reviewed run step's environment value.
      [
        '(.jobs.describe.steps[] | select(.name == "Check the step")).env.STEP = "built"',
        ["release.yml describe"],
      ],
      // A third-party action's input, reference and environment.
      [
        '(.jobs.report.steps[] | select(.uses == "actions/checkout@*")).with.fetch-depth = 1',
        ["release.yml report"],
      ],
      [
        '(.jobs.report.steps[] | select(.uses == "actions/checkout@*")).uses = "actions/checkout@v7"',
        ["release.yml report"],
      ],
      [
        '(.jobs.report.steps[] | select(.uses == "actions/checkout@*")).env.NODE_OPTIONS = "--require ./x.js"',
        ["release.yml report"],
      ],
      // The job's runner.
      ['.jobs.stage.runs-on = "self-hosted"', ["release.yml stage"]],
      // The workflow's environment, which every job gets.
      [
        '.env.NODE_OPTIONS = "--require ./x.js"',
        ["release.yml describe", "release.yml report", "release.yml stage"],
      ],
    ])
      assert.deepEqual(
        tokenJobsAfter((rendered) => editYaml(rendered, release, expression)),
        [...pendingTokenJobs, ...jobs].sort(),
        expression,
      );
    const setupNode =
      '(.jobs.publish.steps[] | select(.uses == "actions/setup-node@*"))';
    for (const change of [
      '.with.cache = "npm"',
      ".with.package-manager-cache = true",
    ])
      assert.deepEqual(
        tokenJobsAfter((rendered) =>
          editYaml(
            rendered,
            ".github/workflows/publish-npm.yml",
            `${setupNode}${change}`,
          ),
        ),
        [...pendingTokenJobs, "publish-npm.yml publish"].sort(),
        change,
      );
  });

  test("would be found where the install action calls the Intentional Action otherwise", () => {
    const actionMode = readYaml(
      join(template, "template.yml"),
      ".data.intentional.bootstrap_repository",
    )
      ? otherInstallMode()
      : template;
    const call = `(.runs.steps[] | select(.uses == "wyrd-company/intentional-cli@*"))`;
    for (const change of [
      '.with.command = "check"',
      '.with.working-directory = "."',
      "del(.with.archive-sha256)",
      '.uses = "wyrd-company/intentional-cli@main"',
    ])
      assert.deepEqual(
        tokenJobsAfter(
          (rendered) =>
            editYaml(
              rendered,
              `${actions}/install/action.yml`,
              `${call}${change.startsWith(".") ? change : ` |= ${change}`}`,
            ),
          actionMode,
        ),
        [...pendingTokenJobs, ...describingJobs].sort(),
        change,
      );
  });

  test("would be found in a job that gets id-token: write from its workflow", () => {
    assert.deepEqual(
      tokenJobsAfter((rendered) => {
        // Neither job sets permissions of its own.
        editYaml(
          rendered,
          ".github/workflows/abandon.yml",
          '.permissions["id-token"] = "write"',
        );
        editYaml(
          rendered,
          ".github/workflows/release-contents.yml",
          '.permissions = "write-all"',
        );
        // Both of version.yml's jobs do, and theirs replace the workflow's.
        editYaml(
          rendered,
          ".github/workflows/version.yml",
          '.permissions = "write-all"',
        );
      }),
      [
        ...pendingTokenJobs,
        "abandon.yml abandon",
        "release-contents.yml release-contents",
        // Their fingerprints take their workflow's fields.
        "abandon.yml report",
        "version.yml report",
      ].sort(),
    );
  });

  test("would be found in a called workflow that sets no permissions, whatever its extension", () => {
    assert.deepEqual(
      tokenJobsAfter((rendered) =>
        writeFileSync(
          join(rendered.target, ".github/workflows/checks.yaml"),
          [
            "on: workflow_call",
            "jobs:",
            "  test:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - run: npm test",
            "",
          ].join("\n"),
        ),
      ),
      [...pendingTokenJobs, "checks.yaml test"].sort(),
    );
  });

  test("would be found where a reviewed step runs another command under its name", () => {
    assert.deepEqual(
      tokenJobsAfter((rendered) =>
        editYaml(
          rendered,
          ".github/workflows/release.yml",
          '(.jobs.stage.steps[] | select(.name == "Ensure the staging folder exists for target-free releases")).run = "npm run build"',
        ),
      ),
      [...pendingTokenJobs, "release.yml stage"].sort(),
    );
  });

  test("would be found where a file of the template that a reviewed job runs changes", () => {
    const after = (path, text) =>
      tokenJobsAfter((rendered) =>
        appendTo(rendered, `${actions}/${path}`, text),
      );
    // A script a run step names by its path.
    assert.deepEqual(
      after("publish/download.sh", "npm ci\n"),
      [
        ...pendingTokenJobs,
        "publish-homebrew.yml download",
        "publish-npm.yml download",
        "smoke.yml download",
      ].sort(),
    );
    // A script in the folder of a composite action.
    assert.deepEqual(
      after("describe/describe.sh", "npm ci\n"),
      [...pendingTokenJobs, ...describingJobs].sort(),
    );
    // The module of a node action.
    assert.deepEqual(
      after("stage/index.mjs", 'import "node:child_process";\n'),
      [...pendingTokenJobs, "release.yml stage"].sort(),
    );
    // A module the actions import.
    const imported = after("service.mjs", 'import "node:child_process";\n');
    for (const job of [
      "release.yml report",
      "release.yml stage",
      "run-docs.yml verify",
    ])
      assert.ok(imported.includes(job), job);
    // A file a composite action's script names from $GITHUB_ACTION_PATH.
    assert.deepEqual(
      templateClosure(
        renderedEveryWorkflow(),
        [{ text: 'source "$GITHUB_ACTION_PATH/../branch-refs.sh"' }],
        `${actions}/describe`,
      ),
      [`${actions}/branch-refs.sh`],
    );
  });

  test("would be found where a step's shell or environment changes what it runs", () => {
    assert.deepEqual(
      tokenJobsAfter((rendered) => {
        editYaml(
          rendered,
          ".github/workflows/release.yml",
          '.jobs.stage.env.BASH_ENV = "./ci/environment.sh"',
        );
        editYaml(
          rendered,
          ".github/workflows/release.yml",
          '(.jobs.report.steps[] | select(.name == "Choose the event")).shell = "node {0}"',
        );
      }),
      [...pendingTokenJobs, "release.yml report", "release.yml stage"].sort(),
    );
  });

  test("would be found in a job that gains a step, a grant, a container or services running the repository's code", () => {
    assert.deepEqual(
      tokenJobsAfter((rendered) => {
        const release = ".github/workflows/release.yml";
        editYaml(
          rendered,
          release,
          '.jobs.report.steps += [{"uses": "./.github/actions/build-release"}]',
        );
        editYaml(
          rendered,
          release,
          '.jobs.stage.steps += [{"name": "Install", "run": "npm install"}]',
        );
        editYaml(
          rendered,
          release,
          '.jobs.describe.container = "ghcr.io/example/build:1"',
        );
        editYaml(
          rendered,
          ".github/workflows/version.yml",
          '.jobs.report.services.cache.image = "ghcr.io/example/cache:1"',
        );
        editYaml(
          rendered,
          ".github/workflows/run-docs.yml",
          '.jobs.hook.permissions["id-token"] = "write"',
        );
      }),
      [
        ...pendingTokenJobs,
        "release.yml describe",
        "release.yml report",
        "release.yml stage",
        "run-docs.yml hook",
        "version.yml report",
      ].sort(),
    );
  });
});

describe("a release hook's workflow", () => {
  test("passes actionlint and uses the saga's job names", () => {
    const rendered = renderIntentional({
      ...intentionalAnswers,
      hooks: intentionalHooks,
    });
    actionlint(rendered.target);
    assertSagaJobNames(rendered);
  });

  test("at the Tracked level, runs the hook only in the attempt whose own verification asked", () => {
    const rendered = renderIntentional({
      ...intentionalAnswers,
      hooks: intentionalHooks,
    });
    const jobs = jobsOf(rendered, "run-product-page.yml");
    assert.deepEqual(Object.keys(jobs), ["verify", "hook", "report"]);
    // GitHub Actions expressions, which the job's outputs are.
    const expression = (text) => `$\{{ ${text} }}`;
    assert.deepEqual(jobs.verify.outputs, {
      decision: expression("steps.verify.outputs.answer"),
      attempt: expression("steps.attempt.outputs.attempt"),
    });
    assert.ok(
      jobs.verify.steps.some(
        (step) => step.uses === "./.github/actions/intentional-release/verify",
      ),
    );
    assert.equal(
      jobs.verify.steps.find((step) => step.id === "attempt").run,
      'echo "attempt=$GITHUB_RUN_ATTEMPT" >>"$GITHUB_OUTPUT"',
    );
    assert.equal(jobs.hook.needs, "verify");
    assert.equal(
      jobs.hook.if,
      "needs.verify.outputs.decision == 'run' && needs.verify.outputs.attempt == github.run_attempt",
    );
    assert.equal(jobs.hook.uses, "./.github/workflows/publish-docs.yml");
    assert.deepEqual(jobs.hook.secrets, {
      DOCS_PUBLISHER_KEY: expression("secrets.DOCS_PUBLISHER_KEY"),
    });
    assert.deepEqual(jobs.hook.permissions, {
      contents: "read",
      pages: "write",
    });
    assert.deepEqual(jobs.report.needs, ["verify", "hook"]);
    assert.equal(
      jobs.report.if,
      "always() && needs.verify.result == 'success' && needs.verify.outputs.decision == 'run'",
    );
    // A hook that names no permissions gets contents: read, and one that
    // names no secrets gets none.
    assert.deepEqual(jobsOf(rendered, "run-docs.yml").hook.permissions, {
      contents: "read",
    });
    assert.equal(jobsOf(rendered, "run-docs.yml").hook.secrets, undefined);
  });

  test("passes only the secrets each hook names, by the same name", () => {
    const rendered = renderIntentional({
      ...intentionalAnswers,
      hooks: [
        "docs publish-docs.yml intentional-docs",
        "product-page publish-docs.yml intentional secrets=DOCS_PUBLISHER_KEY,Release_Token_2,_X",
      ],
    });
    const expression = (text) => `$\{{ ${text} }}`;
    assert.equal(jobsOf(rendered, "run-docs.yml").hook.secrets, undefined);
    assert.deepEqual(jobsOf(rendered, "run-product-page.yml").hook.secrets, {
      DOCS_PUBLISHER_KEY: expression("secrets.DOCS_PUBLISHER_KEY"),
      Release_Token_2: expression("secrets.Release_Token_2"),
      _X: expression("secrets._X"),
    });
    for (const workflow of ["run-docs.yml", "run-product-page.yml"]) {
      assert.doesNotMatch(
        rendered.text(`.github/workflows/${workflow}`),
        /inherit/,
        workflow,
      );
    }
    // GitHub refuses a call that passes a secret the called workflow does
    // not declare, and actionlint finds it: the fixture declares only
    // DOCS_PUBLISHER_KEY.
    const result = run("actionlint", ["-no-color"], { cwd: rendered.target });
    assert.equal(result.status, 1);
    assert.deepEqual(
      [
        ...result.stdout.matchAll(
          /^(\S+?):\d+:\d+: secret "(\w+)" is not defined/gm,
        ),
      ].map(([, file, secret]) => [file, secret]),
      [
        [".github/workflows/run-product-page.yml", "Release_Token_2"],
        [".github/workflows/run-product-page.yml", "_X"],
      ],
    );
  });

  test("at the Versioned level, calls the hook without verification and reports its result", () => {
    const rendered = renderIntentional(
      { ...intentionalAnswers, hooks: intentionalHooks, level: "versioned" },
      { templateCopy: versionedTemplate() },
    );
    const jobs = jobsOf(rendered, "run-docs.yml");
    assert.deepEqual(Object.keys(jobs), ["hook", "report"]);
    assert.equal(jobs.hook.needs, undefined);
    assert.equal(jobs.hook.if, undefined);
    assert.equal(jobs.hook.uses, "./.github/workflows/publish-docs.yml");
    assert.equal(jobs.report.needs, "hook");
    assert.equal(jobs.report.if, "always()");
    actionlint(rendered.target);
    // Its header says a re-run runs the hook again, which it does here.
    const header = rendered.text(".github/workflows/run-docs.yml");
    assert.match(
      header,
      /# that includes the hook job runs the hook's workflow again/,
    );
    assert.doesNotMatch(header, /does no work of the hook's/);
  });

  test("at the Tracked level, says a re-run of failed jobs does no work of the hook's", () => {
    const header = renderIntentional({
      ...intentionalAnswers,
      hooks: intentionalHooks,
    }).text(".github/workflows/run-docs.yml");
    assert.match(
      header,
      /# hook's jobs, does no work of the hook's, because the hook job runs only in/,
    );
    assert.doesNotMatch(header, /runs the hook's workflow again/);
  });

  test("grants every GitHub token scope the interview takes, and passes actionlint", () => {
    const rendered = renderIntentional({
      ...intentionalAnswers,
      hooks: [
        "docs publish-docs.yml intentional-docs permissions=actions:read,artifact-metadata:write,attestations:write,checks:write,contents:read,deployments:write,discussions:read,id-token:write,issues:none,models:read,packages:read,pages:write,pull-requests:read,repository-projects:none,security-events:read,statuses:write",
      ],
    });
    assert.equal(
      Object.keys(jobsOf(rendered, "run-docs.yml").hook.permissions).length,
      16,
    );
    actionlint(rendered.target);
  });

  test("reports StepSucceeded for a successful hook and StepFailed with any other result", () => {
    const rendered = renderIntentional({
      ...intentionalAnswers,
      hooks: intentionalHooks,
    });
    const script = stepScript(
      rendered.text(".github/workflows/run-docs.yml"),
      "Choose the event",
    );
    for (const [hook, type, result] of [
      ["success", "StepSucceeded", {}],
      ["failure", "StepFailed", { job_result: "failure" }],
      ["cancelled", "StepFailed", { job_result: "cancelled" }],
      ["skipped", "StepFailed", { job_result: "skipped" }],
    ]) {
      const output = join(rendered.target, `event-${hook}`);
      writeFileSync(output, "");
      ok("bash", ["-c", script], {
        env: { HOOK: hook, GITHUB_OUTPUT: output },
      });
      const lines = Object.fromEntries(
        readFileSync(output, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split(/=(.*)/s).slice(0, 2)),
      );
      assert.equal(lines.type, type, hook);
      const body = JSON.parse(lines.body);
      assert.deepEqual(body, { result }, hook);
      validateEvent({ type, release: "0.6.0", step: "ran:docs", body });
    }
  });

  test("refuses a dispatch for another step", () => {
    const rendered = renderIntentional({
      ...intentionalAnswers,
      hooks: intentionalHooks,
    });
    const script = stepScript(
      rendered.text(".github/workflows/run-docs.yml"),
      "Check the step",
    );
    const env = { EXPECTED: "ran:docs" };
    assert.equal(
      run("bash", ["-c", script], { env: { ...env, STEP: "ran:docs" } }).status,
      0,
    );
    const other = run("bash", ["-c", script], {
      env: { ...env, STEP: "ran:product-page" },
    });
    assert.equal(other.status, 1);
    assert.match(other.stdout, /runs the step ran:docs, not ran:product-page/);
  });
});

const appModelConfig = `$schema: https://intentional.foo/schemas/config.yml
contract: contract-2
release-units:
  app:
    path: .
    projections:
      - adapter: npm
        file: package.json
        mode: committed
    tags:
      primary:
        role: primary
        template: "{version}"
  app-docs:
    path: docs
    depends-on:
      - app
    projections:
      - adapter: yaml
        file: /docs/docs.yml
        pointer: /version
        mode: committed
    tags:
      primary:
        role: primary
        template: "{id}@{version}"
`;

let repositories = 0;
const repository = ({
  githubReleaseUnit = "app",
  githubActionUnit,
  targets = ["github-release", "npm"],
  requiresPullRequests = false,
  hooks = [],
  workflows = {},
} = {}) => {
  repositories += 1;
  const root = mkdtempSync(join(scratch, `repository-${repositories}-`));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  ok("git", ["init", "--quiet", "--bare", origin]);
  ok("git", ["clone", "--quiet", origin, seed]);
  writeFileSync(
    join(seed, "package.json"),
    `${JSON.stringify({ name: "@example/app", version: "1.0.0" }, null, 2)}\n`,
  );
  mkdirSync(join(seed, "docs"));
  writeFileSync(join(seed, "docs/docs.yml"), "version: 0.1.0\n");
  writeFileSync(join(seed, "CHANGELOG.md"), "# Changelog\n");
  writeFileSync(join(seed, "docs/CHANGELOG.md"), "# Changelog\n");
  mkdirSync(join(seed, ".intentional"));
  writeFileSync(join(seed, ".intentional/config.yml"), appModelConfig);
  ok("intentional", ["model"], { cwd: seed });
  applied(
    {
      targets,
      github_action_unit: githubActionUnit,
      github_release_builds: ["linux ubuntu-latest"],
      github_release_unit: githubReleaseUnit,
      npm_from_release: true,
      ci_workflow: "CI",
      requires_pull_requests: requiresPullRequests,
      reaches_users: true,
      hooks,
    },
    { target: seed },
  );
  for (const [file, content] of Object.entries(workflows)) {
    writeFileSync(join(seed, ".github/workflows", file), content);
  }
  ok("git", ["add", "--all"], { cwd: seed });
  ok(
    "git",
    ["commit", "--quiet", "--message", "chore: adopt the release chain"],
    {
      cwd: seed,
    },
  );
  ok("intentional", ["tag", "--baseline"], { cwd: seed });
  ok("git", ["push", "--quiet", "origin", "main", "--tags"], { cwd: seed });

  const change = (unit, bump, message, files = {}) => {
    ok("git", ["pull", "--quiet", "--rebase", "origin", "main"], { cwd: seed });
    for (const [path, content] of Object.entries(files)) {
      writeFileSync(join(seed, path), content);
    }
    if (unit) {
      ok(
        "intentional",
        ["add", "--release-unit", `${unit}:${bump}`, "--message", message],
        { cwd: seed },
      );
    }
    ok("git", ["add", "--all"], { cwd: seed });
    ok("git", ["commit", "--quiet", "--message", message], { cwd: seed });
    ok("git", ["push", "--quiet", "origin", "main"], { cwd: seed });
  };

  let checkouts = 0;
  // A checkout of the default branch's tip, as version.yml makes.
  const checkout = (ref = "main") => {
    checkouts += 1;
    const directory = join(root, `checkout-${checkouts}`);
    ok("git", ["clone", "--quiet", origin, directory]);
    ok("git", ["checkout", "--quiet", "--detach", ref], { cwd: directory });
    return directory;
  };

  const cut = (route, { directory = checkout(), env = {} } = {}) => {
    checkouts += 1;
    const output = join(root, `output-${checkouts}`);
    writeFileSync(output, "");
    const result = run(
      "bash",
      [
        ".github/actions/intentional-release/cut/cut.sh",
        route,
        "main",
        join(root, `work-${checkouts}`),
      ],
      {
        cwd: directory,
        env: {
          GITHUB_OUTPUT: output,
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_RUN_ID: "",
          GIT_AUTHOR_NAME: "github-actions[bot]",
          GIT_COMMITTER_NAME: "github-actions[bot]",
          ...env,
        },
      },
    );
    return { ...result, outputs: outputsOf(output), directory };
  };

  const describeRelease = (release, directory = checkout(release)) => {
    const output = join(root, `describe-${release.replace(/\W/g, "-")}`);
    writeFileSync(output, "");
    const result = run(
      "bash",
      [
        ".github/actions/intentional-release/describe/describe.sh",
        release,
        join(root, `describe-work-${checkouts}`),
      ],
      { cwd: directory, env: { GITHUB_OUTPUT: output } },
    );
    return { ...result, outputs: outputsOf(output) };
  };

  const at = (ref) => ok("git", ["rev-parse", ref], { cwd: origin });
  const tagsAt = (ref) =>
    ok("git", ["tag", "--points-at", ref], { cwd: origin })
      .split("\n")
      .filter(Boolean)
      .sort();
  const subject = (ref) =>
    ok("git", ["log", "-1", "--format=%s", ref], { cwd: origin });

  return {
    root,
    origin,
    seed,
    change,
    checkout,
    cut,
    describeRelease,
    at,
    tagsAt,
    subject,
  };
};

const outputsOf = (file) => {
  const outputs = {};
  const lines = readFileSync(file, "utf8").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^([^<]+)<<(.+)$/);
    if (!match) continue;
    const end = lines.indexOf(match[2], index + 1);
    outputs[match[1]] = lines.slice(index + 1, end).join("\n");
    index = end;
  }
  return outputs;
};

// The ReleaseStarted a cut's report job sends, checked against the message
// specification.
const releaseStarted = (outputs) => {
  const event = {
    type: "ReleaseStarted",
    release: outputs.release,
    body: JSON.parse(outputs["event-body"]),
  };
  validateEvent(event);
  const { plan } = event.body;
  assert.equal(plan.units[0].tag, event.release);
  assert.deepEqual(
    planProblems(
      plan,
      plan.units.map(({ id }) => id),
    ),
    [],
  );
  return plan;
};

const actionTarget = "github-action-major-tag";
const anchorPrefix = "refs/heads/intentional-release/anchor/";
const markerRef = "refs/heads/intentional-release/candidate";
const cutRef = (runId) => `refs/heads/intentional-release/cut/${runId}`;
const nextRef = "refs/heads/intentional-release/next";

const hasRef = (repo, ref) =>
  run("git", ["show-ref", "--verify", "--quiet", ref], { cwd: repo.origin })
    .status === 0;

const deleteReportedCut = (repo, runId, cut, env) => {
  const directory = repo.checkout();
  const script = stepScript(
    readFileSync(join(directory, ".github/workflows/version.yml"), "utf8"),
    "Delete the reported cut record",
  );
  return run("bash", ["-e", "-c", script], {
    cwd: directory,
    env: {
      GITHUB_RUN_ID: runId,
      CUT_RECORD: cut.outputs["cut-record"],
      ...env,
    },
  });
};

const landCandidate = (repo) => {
  const directory = repo.checkout();
  ok(
    "git",
    [
      "merge",
      "--no-ff",
      "-m",
      "Land the release.",
      "origin/intentional-release/next",
    ],
    { cwd: directory },
  );
  ok("git", ["push", "origin", "HEAD:main"], { cwd: directory });
  return repo.at("main");
};

const raceCutPush = (repo, pushRef, changedRef, sha) => {
  const bin = mkdtempSync(join(repo.root, "cut-race-"));
  writeFileSync(
    join(bin, "git"),
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == push && " $* " == *"$PUSH_REF "* ]]; then
  "$REAL_GIT" -C "$ORIGIN" update-ref "$CHANGED_REF" "$RACED_SHA"
fi
exec "$REAL_GIT" "$@"
`,
    { mode: 0o755 },
  );
  return {
    PATH: `${bin}:${process.env.PATH}`,
    REAL_GIT: ok("bash", ["-c", "command -v git"]),
    ORIGIN: repo.origin,
    PUSH_REF: pushRef,
    CHANGED_REF: changedRef,
    RACED_SHA: sha,
  };
};

test("the landed tag cut keeps a matching anchor and removes the marker after pushing tags", () => {
  const repo = repository({
    targets: [actionTarget],
    requiresPullRequests: true,
  });
  repo.change("app", "patch", "Fix the app.");
  assert.equal(repo.cut("pull-request").status, 0);
  const landed = landCandidate(repo);
  const anchor = `${anchorPrefix}1.0.1`;
  ok("git", ["update-ref", anchor, landed], { cwd: repo.origin });
  const cut = repo.cut("pull-request");
  assert.equal(cut.status, 0, cut.stdout + cut.stderr);
  assert.equal(repo.at("1.0.1^{commit}"), landed);
  assert.equal(repo.at(anchor), landed);
  assert.equal(hasRef(repo, markerRef), false);
});

test("the landed tag cut keeps a marker that changed since it was read", () => {
  const repo = repository({
    targets: [actionTarget],
    requiresPullRequests: true,
  });
  repo.change("app", "patch", "Fix the app.");
  assert.equal(repo.cut("pull-request").status, 0);
  const landed = landCandidate(repo);
  const changed = repo.at("main^1");
  const cut = repo.cut("pull-request", {
    env: raceCutPush(repo, "refs/tags/1.0.1", markerRef, changed),
  });
  assert.equal(cut.status, 0, cut.stdout + cut.stderr);
  assert.equal(repo.at("1.0.1^{commit}"), landed);
  assert.equal(repo.at(markerRef), changed);
  assert.match(
    cut.stdout,
    /::warning::Could not delete intentional-release\/candidate/,
  );
});

test("the candidate rebuild moves the marker with the branch and refuses a stale marker lease", () => {
  const repo = repository({ requiresPullRequests: true });
  repo.change("app", "patch", "Fix the app.");
  assert.equal(repo.cut("pull-request").status, 0);
  const first = repo.at(markerRef);
  repo.change(null, null, "Change a workflow.", {
    ".github/workflows/one.yml": "name: One\n",
  });
  const rebuild = repo.cut("pull-request");
  assert.equal(rebuild.status, 0, rebuild.stdout + rebuild.stderr);
  const second = repo.at(nextRef);
  assert.notEqual(second, first);
  assert.equal(repo.at(markerRef), second);
  repo.change(null, null, "Change another workflow.", {
    ".github/workflows/two.yml": "name: Two\n",
  });
  const changed = repo.at("main");
  const stale = repo.cut("pull-request", {
    env: raceCutPush(repo, nextRef, markerRef, changed),
  });
  assert.equal(stale.status, 1, stale.stdout + stale.stderr);
  assert.match(stale.stderr, /stale info/);
  assert.equal(repo.at(markerRef), changed);
  assert.equal(repo.at(nextRef), second);
});

test("an anchor created just before the atomic tag push prevents all release writes", () => {
  const repo = repository({ targets: [actionTarget] });
  repo.change("app", "patch", "Fix the app.");
  const main = repo.at("main");
  const anchor = `${anchorPrefix}1.0.1`;
  const stale = repo.cut("direct", {
    env: {
      ...raceCutPush(repo, "refs/tags/1.0.1", anchor, main),
      GITHUB_RUN_ID: "4001",
    },
  });
  assert.equal(stale.status, 1, stale.stdout + stale.stderr);
  assert.match(stale.stderr, /stale info/);
  assert.equal(repo.at(anchor), main);
  assert.equal(repo.at("main"), main);
  assert.equal(hasRef(repo, "refs/tags/1.0.1"), false);
  assert.equal(hasRef(repo, cutRef("4001")), false);
});

test("publishes the Action unit's floating tag at the release commit and refuses a different unit commit", async (t) => {
  const repo = repository({
    githubActionUnit: "app-docs",
    targets: [actionTarget],
  });
  repo.change("app", "patch", "Fix the app.");
  repo.change("app-docs", "patch", "Fix the docs.");
  const cut = repo.cut("direct");
  assert.equal(cut.status, 0, cut.stderr);
  assert.equal(cut.outputs.release, "1.0.1");
  const plan = releaseStarted(cut.outputs);
  assert.deepEqual(plan.targets[actionTarget], {
    kind: actionTarget,
    release_unit: "app-docs",
    follows: [],
    consumer_path: { tag: "app-docs@0" },
  });
  assert.equal(plan.workflows[`smoked:${actionTarget}`], "smoke.yml");
  const publishWorkflow = plan.workflows[`published:${actionTarget}`];
  assert.equal(publishWorkflow, "publish-github-action-major-tag.yml");

  const directory = repo.checkout(cut.outputs.release);
  const description = repo.describeRelease(cut.outputs.release, directory);
  assert.equal(description.status, 0, description.stderr);
  const commit = description.outputs.commit;
  assert.equal(commit, repo.at("1.0.1^{commit}"));
  repo.change(null, null, "Land a later default branch commit.", {
    "README.md": "A later commit.\n",
  });
  const later = repo.at("main");
  assert.notEqual(later, commit);
  const workflowFile = join(directory, ".github/workflows", publishWorkflow);
  const script = stepScript(
    readFileSync(workflowFile, "utf8"),
    "Point the major tag at the release commit",
  );
  const publish = (env = {}) =>
    run("bash", ["-e", "-c", script], {
      cwd: directory,
      env: {
        UNITS: description.outputs.units,
        COMMIT: commit,
        RELEASE: cut.outputs.release,
        GH_TOKEN: "test-token",
        GITHUB_SERVER_URL: "https://github.example",
        ...env,
      },
    });
  const ref = "refs/tags/app-docs@0";
  const create = publish();
  assert.equal(create.status, 0, create.stderr);
  assert.match(create.stderr, /\[new tag\]/);
  assert.equal(repo.at(ref), commit);

  // A tag on the right commit already counts, including an annotated tag.
  ok(
    "git",
    [
      "tag",
      "--annotate",
      "--force",
      "app-docs@0",
      "-m",
      "Existing tag",
      commit,
    ],
    { cwd: repo.origin },
  );
  const annotation = repo.at(ref);
  const retry = publish();
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /already points to/);
  assert.equal(repo.at(ref), annotation);

  ok("git", ["update-ref", ref, later], { cwd: repo.origin });
  ok("git", ["tag", "--force", "app-docs@0.1.1", "HEAD^"], { cwd: directory });
  const mismatch = publish();
  assert.equal(mismatch.status, 1, mismatch.stderr);
  assert.match(
    mismatch.stdout,
    /Action unit tag app-docs@0\.1\.1 does not point to the release commit/,
  );
  assert.equal(repo.at(ref), later);

  ok(
    "git",
    ["fetch", "origin", "+refs/tags/app-docs@0.1.1:refs/tags/app-docs@0.1.1"],
    { cwd: directory },
  );
  const move = publish();
  assert.equal(move.status, 0, move.stderr);
  assert.match(move.stderr, /\(forced update\)/);
  assert.equal(repo.at(ref), commit);

  const git = ok("bash", ["-c", "command -v git"]);
  const bin = mkdtempSync(join(scratch, "tag-publisher-"));
  writeFileSync(
    join(bin, "git"),
    `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  ls-remote|push)
    test "$GIT_CONFIG_COUNT" = 1
    test "$GIT_CONFIG_KEY_0" = "http.https://github.example/.extraheader"
    test "$GIT_CONFIG_VALUE_0" = "AUTHORIZATION: basic $(printf x-access-token:test-token | base64 -w0)"
    ;;
esac
if [[ "$1" == ls-remote && "$3" == 'refs/heads/intentional-release/anchor/*' && -n "\${RACED_ANCHOR:-}" ]]; then
  "$REAL_GIT" "$@"
  "$REAL_GIT" -C "$ORIGIN" update-ref "$ANCHOR" "$RACED_ANCHOR"
elif [[ "$1" == ls-remote && -n "\${RACED_COMMIT:-}" ]]; then
  "$REAL_GIT" "$@"
  "$REAL_GIT" -C "$ORIGIN" update-ref "$REF" "$RACED_COMMIT"
elif [[ "$1" == push && "\${REFUSE_WORKFLOWS:-}" == true ]]; then
  echo 'refusing to allow a GitHub App to create or update workflow .github/workflows/version.yml without workflows permission' >&2
  exit 1
else
  exec "$REAL_GIT" "$@"
fi
`,
    { mode: 0o755 },
  );
  const useWrapper = {
    PATH: `${bin}:${process.env.PATH}`,
    REAL_GIT: git,
    ORIGIN: repo.origin,
    REF: ref,
  };

  await t.test("the push lease preserves a concurrent tag move", () => {
    const raced = repo.at("1.0.1^");
    ok("git", ["update-ref", ref, later], { cwd: repo.origin });
    const rejected = publish({ ...useWrapper, RACED_COMMIT: raced });
    assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
    assert.match(rejected.stderr, /stale info/);
    assert.equal(repo.at(ref), raced);
  });

  await t.test(
    "only the tag step receives the credential and workflow permission refusals explain how to investigate",
    () => {
      const job = JSON.parse(
        ok("yq", ["-o=json", ".jobs.publish", workflowFile]),
      );
      assert.equal(job.steps[0].with["persist-credentials"], false);
      assert.deepEqual(
        job.steps.flatMap((step) => step.env?.GH_TOKEN ?? []),
        [`\${{ github.token }}`],
      );
      ok("git", ["update-ref", ref, later], { cwd: repo.origin });
      const rejected = publish({ ...useWrapper, REFUSE_WORKFLOWS: "true" });
      assert.equal(rejected.status, 1);
      assert.match(rejected.stderr, /refusing to allow a GitHub App/);
      assert.match(
        rejected.stdout,
        /workflow files differ from every branch tip and GITHUB_TOKEN cannot carry the workflows permission/,
      );
      assert.equal(repo.at(ref), later);
    },
  );

  await t.test(
    "an anchor moved after the read keeps its branch and produces a warning",
    () => {
      const anchor = `${anchorPrefix}${cut.outputs.release}`;
      ok("git", ["update-ref", anchor, commit], { cwd: repo.origin });
      const summary = join(repo.root, "anchor-cleanup.md");
      const published = publish({
        ...useWrapper,
        ANCHOR: anchor,
        RACED_ANCHOR: later,
        GITHUB_STEP_SUMMARY: summary,
      });
      assert.equal(published.status, 0, published.stderr);
      assert.equal(repo.at(ref), commit);
      assert.equal(repo.at(anchor), later);
      assert.match(
        readFileSync(summary, "utf8"),
        /Could not delete intentional-release\/anchor\/1\.0\.1/,
      );
    },
  );

  await t.test(
    "the publisher attempts its own anchor even if older-anchor evaluation fails",
    () => {
      const anchor = `${anchorPrefix}${cut.outputs.release}`;
      ok("git", ["update-ref", anchor, commit], { cwd: repo.origin });
      writeFileSync(
        join(bin, "node"),
        "#!/usr/bin/env bash\necho 'selector failed' >&2\nexit 1\n",
        { mode: 0o755 },
      );
      const published = publish(useWrapper);
      assert.equal(published.status, 0, published.stdout + published.stderr);
      assert.equal(hasRef(repo, anchor), false);
      assert.match(published.stderr, /selector failed/);
      assert.match(
        published.stdout,
        /::warning::Could not evaluate older release anchors/,
      );
    },
  );
});

const olderAnchors = (cwd, version, lines) =>
  ok(
    "node",
    [
      ".github/actions/intentional-release/publish/older-anchors.mjs",
      "app-docs",
      version,
      anchorPrefix,
      `${anchorPrefix}current`,
    ],
    { cwd, input: lines.join("\n") },
  );

test("selects a verified older anchor by the Action unit even when a different unit names the release", () => {
  const repo = repository({
    targets: [actionTarget],
    githubActionUnit: "app-docs",
  });
  repo.change("app", "patch", "Fix the app with the docs.");
  repo.change("app-docs", "patch", "Fix the docs.");
  const together = repo.cut("direct");
  assert.equal(together.status, 0, together.stderr);
  assert.equal(together.outputs.release, "1.0.1");
  const both = `${repo.at("main")}\t${anchorPrefix}1.0.1`;
  assert.equal(repo.at(`${anchorPrefix}1.0.1`), repo.at("main"));

  repo.change("app", "patch", "Fix only the app.");
  const app = repo.cut("direct");
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.outputs.release, "1.0.2");
  const wrongUnit = `${repo.at("main")}\t${anchorPrefix}1.0.2`;
  const wrongCommit = `${repo.at("main")}\t${anchorPrefix}1.0.1`;
  const missing = `${repo.at("main")}\t${anchorPrefix}invalid`;
  const directory = repo.checkout();
  ok(
    "git",
    [
      "tag",
      "-a",
      "invalid",
      "-m",
      "intentional release record\n\ntag-id: release-unit/app-docs/primary\nversion: 0.1.fake",
    ],
    { cwd: directory },
  );
  assert.equal(
    olderAnchors(directory, "0.1.2", [both, wrongUnit, wrongCommit, missing]),
    both,
  );
  assert.equal(olderAnchors(directory, "0.1.1+current", [both]), "");
  assert.equal(olderAnchors(directory, "9.0.0", [both, wrongUnit]), both);

  const bin = mkdtempSync(join(repo.root, "bad-verification-"));
  writeFileSync(
    join(bin, "intentional"),
    `#!/usr/bin/env bash
if [[ "$*" == *" bad-json" ]]; then echo '{'; exit 0; fi
exec "$REAL_INTENTIONAL" "$@"
`,
    { mode: 0o755 },
  );
  const malformed = `${repo.at("main")}\t${anchorPrefix}bad-json`;
  const swept = run(
    "node",
    [
      ".github/actions/intentional-release/publish/older-anchors.mjs",
      "app-docs",
      "9.0.0",
      anchorPrefix,
      `${anchorPrefix}current`,
    ],
    {
      cwd: directory,
      input: [missing, malformed, both, wrongUnit].join("\n"),
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        REAL_INTENTIONAL: ok("bash", ["-c", "command -v intentional"]),
      },
    },
  );
  assert.equal(swept.status, 0, swept.stdout + swept.stderr);
  assert.equal(swept.stdout.trim(), both);
  assert.match(
    swept.stderr,
    /::notice::Kept anchor intentional-release\/anchor\/invalid\. intentional verify refused invalid: tag-record-invalid/,
  );
  assert.match(
    swept.stderr,
    /::notice::Kept anchor intentional-release\/anchor\/bad-json\. intentional verify returned invalid JSON/,
  );
});

test("omits the floating tag, its steps, and the unused publish gate from a prerelease", () => {
  const repo = repository({
    targets: [actionTarget],
    hooks: [`page publish-docs.yml app follows=${actionTarget}`],
    workflows: { "publish-docs.yml": callable },
  });
  repo.change("app", "minor", "Add a beta feature.");
  const bin = mkdtempSync(join(scratch, "channel-"));
  const intentional = ok("bash", ["-c", "command -v intentional"]);
  // The version workflow cuts stable releases. Exercise the same cut with
  // Intentional's actual channel option, without adding a workflow input.
  writeFileSync(
    join(bin, "intentional"),
    `#!/usr/bin/env bash
case "$1" in
  plan|apply|--directory) exec "$INTENTIONAL_BIN" "$@" --channel beta ;;
  *) exec "$INTENTIONAL_BIN" "$@" ;;
esac
`,
    { mode: 0o755 },
  );
  const cut = repo.cut("direct", {
    env: { PATH: `${bin}:${process.env.PATH}`, INTENTIONAL_BIN: intentional },
  });
  assert.equal(cut.status, 0, cut.stdout + cut.stderr);
  assert.match(cut.outputs.release, /^1\.1\.0-beta\./);
  const plan = releaseStarted(cut.outputs);
  assert.deepEqual(plan.targets, {});
  assert.equal(plan.gates.includes("publish-verification"), false);
  assert.deepEqual(Object.keys(plan.workflows), [
    "built",
    "ran:page",
    "announced",
  ]);
  assert.deepEqual(plan.hooks, { page: { release_unit: "app", follows: [] } });
  const description = repo.describeRelease(cut.outputs.release);
  assert.equal(description.status, 0, description.stderr);
  assert.deepEqual(JSON.parse(description.outputs.targets), []);
  assert.equal(
    run(
      "git",
      [
        "show-ref",
        "--verify",
        "--quiet",
        `${anchorPrefix}${cut.outputs.release}`,
      ],
      { cwd: repo.origin },
    ).status,
    1,
  );
});

test("a conflicting anchor leaves both the release tags and the default branch untouched", () => {
  const repo = repository({ targets: [actionTarget] });
  repo.change("app", "patch", "Fix the app.");
  const main = repo.at("main");
  const conflict = `${anchorPrefix}1.0.1`;
  ok("git", ["update-ref", conflict, main], { cwd: repo.origin });
  const refused = repo.cut("direct");
  assert.equal(refused.status, 1);
  assert.match(
    refused.stdout,
    /intentional-release\/anchor\/1\.0\.1 already points/,
  );
  assert.deepEqual(refused.outputs, {});
  assert.equal(repo.at("main"), main);
  assert.equal(repo.at(conflict), main);
  assert.deepEqual(repo.tagsAt(main), []);
});

test("a Proven cut writes no workflow-token anchor or candidate marker", () => {
  for (const route of ["direct", "pull-request"]) {
    const repo = repository({
      targets: [actionTarget],
      requiresPullRequests: route === "pull-request",
    });
    const path = ".github/intentional/plan.json";
    const plan = JSON.parse(readFileSync(join(repo.seed, path), "utf8"));
    plan.level = "proven";
    repo.change("app", "patch", "Fix the app.", {
      [path]: JSON.stringify(plan),
    });
    const cut = repo.cut(route);
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.equal(hasRef(repo, markerRef), false);
    if (route === "pull-request") {
      assert.equal(cut.outputs["pull-request"], "true");
      landCandidate(repo);
      const landed = repo.cut(route);
      assert.equal(landed.status, 0, landed.stdout + landed.stderr);
      assert.equal(landed.outputs.release, "1.0.1");
    } else {
      assert.equal(cut.outputs.release, "1.0.1");
    }
    assert.equal(hasRef(repo, `${anchorPrefix}1.0.1`), false);
    assert.equal(hasRef(repo, markerRef), false);
  }
});

test("a GitHub workflow permission refusal identifies the after-apply edit on both cut routes", () => {
  for (const route of ["direct", "pull-request"]) {
    const repo = repository({ targets: [actionTarget] });
    repo.change("app", "patch", "Fix the app.");
    const main = repo.at("main");
    writeFileSync(
      join(repo.origin, "hooks/pre-receive"),
      "#!/usr/bin/env bash\necho 'refusing to allow a GitHub App to create or update workflow .github/workflows/changed.yml without workflows permission' >&2\nexit 1\n",
      { mode: 0o755 },
    );
    const afterApply = "echo 'name: Changed' > .github/workflows/changed.yml";
    const summary = join(repo.root, "refusal.md");
    const refused = repo.cut(route, {
      env: { AFTER_APPLY: afterApply, GITHUB_STEP_SUMMARY: summary },
    });
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /without workflows permission/);
    const explanation = readFileSync(summary, "utf8");
    assert.ok(explanation.includes(afterApply));
    assert.match(
      explanation,
      /version commit must keep the default branch's workflow files/,
    );
    assert.deepEqual(refused.outputs, {});
    assert.equal(repo.at("main"), main);
    assert.deepEqual(repo.tagsAt(main), []);
  }
});

const workflowRefusal =
  "refusing to allow a GitHub App to create or update workflow .github/workflows/changed.yml without workflows permission";

const rejectCutPush = (repo, message) => {
  writeFileSync(
    join(repo.origin, "hooks/pre-receive"),
    `#!/usr/bin/env bash
echo '${message}' >&2
exit 1
`,
    { mode: 0o755 },
  );
};

const loseAtomicPushResponse = (repo) => {
  const bin = mkdtempSync(join(repo.root, "lost-push-response-"));
  writeFileSync(
    join(bin, "git"),
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == push && "$2" == --atomic ]]; then
  "$REAL_GIT" "$@"
  echo 'Connection lost after pushing the refs.' >&2
  exit 1
fi
exec "$REAL_GIT" "$@"
`,
    { mode: 0o755 },
  );
  return {
    PATH: `${bin}:${process.env.PATH}`,
    REAL_GIT: ok("bash", ["-c", "command -v git"]),
  };
};

test("tag cut ruleset diagnostics name the ref reported by GitHub", () => {
  for (const ref of [
    "refs/heads/main",
    "refs/tags/1.0.1",
    `${anchorPrefix}1.0.1`,
  ]) {
    const repo = repository({ targets: [actionTarget] });
    repo.change("app", "patch", "Fix the app.");
    rejectCutPush(
      repo,
      `error: GH013: Repository rule violations found for ${ref}.`,
    );
    const refused = repo.cut("direct");
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.ok(
      refused.stdout.includes(`GitHub rules refused ${ref}.`),
      refused.stdout,
    );
    assert.equal(
      refused.stdout.includes("branches matching intentional-release/**/*"),
      ref.startsWith(anchorPrefix),
    );
  }
});

test("a landed workflow permission refusal gives recovery for the selected cut route", () => {
  for (const route of ["direct", "pull-request"]) {
    const repo = repository({
      targets: [actionTarget],
      requiresPullRequests: true,
    });
    repo.change("app", "patch", "Fix the app.");
    assert.equal(repo.cut("pull-request").status, 0);
    const landed = landCandidate(repo);
    rejectCutPush(repo, workflowRefusal);
    const refused = repo.cut(route);
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.ok(
      refused.stdout.includes(`Could not tag landed commit ${landed}`),
      refused.stdout,
    );
    if (route === "direct") {
      assert.match(
        refused.stdout,
        /Restore a branch tip with that commit's workflow files/,
      );
      assert.doesNotMatch(
        refused.stdout,
        /candidate|merge the rebuilt pull request/,
      );
    } else {
      const marker = repo.at(markerRef);
      assert.ok(
        refused.stdout.includes(`intentional-release/candidate was ${marker}`),
      );
      assert.match(refused.stdout, /merge the rebuilt pull request/);
    }
    assert.deepEqual(refused.outputs, {});
  }
});

test("a candidate workflow permission refusal without an after-apply change points to the newer cut", () => {
  const repo = repository({ requiresPullRequests: true });
  repo.change("app", "patch", "Fix the app.");
  rejectCutPush(repo, workflowRefusal);
  const refused = repo.cut("pull-request");
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(
    refused.stdout,
    /The default branch's .github\/workflows\/ files changed during the cut/,
  );
  assert.match(
    refused.stdout,
    /newer commit rebuilds intentional-release\/next and moves intentional-release\/candidate/,
  );
});

test("Release contents compares workflow trees and chooses recovery from the default branch's intents", () => {
  const repo = repository({ requiresPullRequests: true });
  repo.change("app", "patch", "Fix the app.");
  const prepared = repo.cut("pull-request");
  assert.equal(prepared.status, 0, prepared.stderr);
  const next = repo.at("refs/heads/intentional-release/next");
  const checkDirectory = (cwd) =>
    run(
      "bash",
      [".github/actions/intentional-release/cut/release-contents.sh", "main"],
      {
        cwd,
        env: { RUNNER_TEMP: repo.root },
      },
    );
  const check = (checkout = "origin/intentional-release/next") =>
    checkDirectory(repo.checkout(checkout));
  assert.equal(check().status, 0);
  ok("git", ["update-ref", "-d", markerRef], { cwd: repo.origin });
  const missing = check();
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(
    missing.stdout,
    /Pending intents in the merge preview: none\. Pending intents on main: .+\. Branch intentional-release\/candidate is missing/,
  );
  assert.match(
    missing.stdout,
    /rebuilds intentional-release\/next.*re-run Release contents/,
  );
  // The default tip now includes the release's changes and has no intent.
  // Model an Update branch preview carrying a workflow change.
  ok("git", ["update-ref", "refs/heads/main", next], { cwd: repo.origin });
  ok("git", ["update-ref", markerRef, next], { cwd: repo.origin });
  repo.change(null, null, "Change a file outside workflows.", {
    "README.md": "A different readme.\n",
  });
  assert.notEqual(repo.at("main^{tree}"), repo.at(`${markerRef}^{tree}`));
  const sameWorkflows = check("main");
  assert.equal(
    sameWorkflows.status,
    0,
    sameWorkflows.stdout + sameWorkflows.stderr,
  );
  repo.change(null, null, "Change a workflow after the cut.", {
    ".github/workflows/probe.yml": "name: Changed workflow\n",
  });
  const different = check("main");
  assert.equal(different.status, 1, different.stderr);
  assert.match(
    different.stdout,
    /Pending intents in the merge preview: none\. Pending intents on main: none/,
  );
  assert.match(
    different.stdout,
    /tree differs from intentional-release\/candidate/,
  );
  assert.match(
    different.stdout,
    /at the release pull request's head and re-run Release contents/,
  );
  ok("git", ["update-ref", markerRef, repo.at("main")], { cwd: repo.origin });
  assert.equal(check("main").status, 0);
  const preview = repo.checkout("main");
  ok(
    "intentional",
    [
      "add",
      "--release-unit",
      "app:patch",
      "--message",
      "An intent in the preview only.",
    ],
    { cwd: preview },
  );
  const pendingInPreview = checkDirectory(preview);
  assert.equal(pendingInPreview.status, 1, pendingInPreview.stderr);
  assert.match(
    pendingInPreview.stdout,
    /Pending intents in the merge preview: .+\. Pending intents on main: none/,
  );
  assert.match(
    pendingInPreview.stdout,
    /Update the release pull request to include the pending intents listed for the merge preview/,
  );
});

describe("the cut on the default branch route", () => {
  test("lands the version commit and its tag together, and reports the release plan", () => {
    const repo = repository();
    repo.change("app", "minor", "Add a feature.");
    const cut = repo.cut("direct");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.equal(repo.subject("main"), "chore(release): app 1.1.0");
    assert.deepEqual(repo.tagsAt("main"), ["1.1.0"]);
    assert.equal(cut.outputs.release, "1.1.0");
    assert.deepEqual(JSON.parse(cut.outputs.units), [
      { id: "app", version: "1.1.0", tag: "1.1.0" },
    ]);
    const plan = releaseStarted(cut.outputs);
    assert.deepEqual(Object.keys(plan.targets), ["github-release", "npm"]);
    assert.deepEqual(plan.targets.npm.follows, ["github-release"]);
    assert.deepEqual(plan.units, [
      { id: "app", version: "1.1.0", tag: "1.1.0" },
    ]);
    const verified = JSON.parse(
      run("intentional", ["verify", "1.1.0", "--json"], {
        cwd: repo.checkout(),
      }).stdout,
    );
    assert.equal(verified.verified, true, JSON.stringify(verified));
    // The next cut finds nothing to release.
    const again = repo.cut("direct");
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(again.outputs, {});
    assert.match(again.stdout, /the last release, app 1\.1\.0, is tagged/);
  });

  test("opens a release on rerun after its direct atomic push lost the response", async () => {
    const repo = repository({ targets: [actionTarget] });
    repo.change("app", "patch", "Fix the app.");
    repo.change("app-docs", "minor", "Document the fix.");
    const ciCommit = repo.at("main");
    const first = repo.cut("direct", {
      env: { ...loseAtomicPushResponse(repo), GITHUB_RUN_ID: "4001" },
    });
    assert.equal(first.status, 1, first.stdout + first.stderr);
    assert.match(first.stderr, /Connection lost after pushing the refs/);
    assert.deepEqual(first.outputs, {});
    const landed = repo.at("main");
    assert.equal(repo.at("main^1"), ciCommit);
    assert.deepEqual(repo.tagsAt("main"), ["1.0.1", "app-docs@0.1.1"]);
    assert.equal(repo.at(`${anchorPrefix}1.0.1`), landed);
    const record = cutRef("4001");
    assert.equal(
      ok("git", ["show", "--no-patch", "--format=%b", record], {
        cwd: repo.origin,
      }),
      landed,
    );
    assert.equal(ok("git", ["ls-tree", record], { cwd: repo.origin }), "");

    repo.change(null, null, "docs: say more", { "README.md": "More.\n" });
    const tip = repo.at("main");
    const again = repo.cut("direct", {
      directory: repo.checkout(ciCommit),
      env: {
        GITHUB_RUN_ID: "4001",
        GITHUB_RUN_ATTEMPT: "2",
        AFTER_APPLY: "exit 99",
      },
    });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(again.outputs.release, "1.0.1");
    const plan = releaseStarted(again.outputs);
    assert.deepEqual(
      plan.units.map(({ tag }) => tag),
      ["1.0.1", "app-docs@0.1.1"],
    );
    assert.equal(plan.targets[actionTarget].kind, actionTarget);
    assert.equal(repo.at("main"), tip);
    assert.equal(repo.at(`${anchorPrefix}1.0.1`), landed);

    const service = new World({ tag: again.outputs.release });
    const event = service.fromWorkflow(
      "ReleaseStarted",
      4001,
      2,
      "version.yml",
      {
        body: { plan },
      },
    );
    assert.deepEqual(await service.send(event), { outcome: "applied" });
    await service.deliver();
    assert.equal((await service.state()).state, "open");
    assert.deepEqual(service.github.stepsDispatched(), ["built"]);
    assert.deepEqual(service.index.checkRuns, [9001]);

    assert.equal(again.outputs["cut-record"], repo.at(record));
    const cleanup = deleteReportedCut(repo, "4001", again);
    assert.equal(cleanup.status, 0, cleanup.stdout + cleanup.stderr);
    assert.equal(hasRef(repo, record), false);
  });

  test("a normal cut deletes its record after a successful report", () => {
    const repo = repository({ targets: ["github-release"] });
    repo.change("app", "patch", "Fix the app.");
    const head = repo.at("main");
    const cut = repo.cut("direct", { env: { GITHUB_RUN_ID: "4001" } });
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.equal(cut.outputs.release, "1.0.1");
    const record = cutRef("4001");
    assert.equal(repo.at(record), cut.outputs["cut-record"]);

    const cleanup = deleteReportedCut(repo, "4001", cut);
    assert.equal(cleanup.status, 0, cleanup.stdout + cleanup.stderr);
    assert.equal(hasRef(repo, record), false);

    const again = repo.cut("direct", {
      directory: repo.checkout(head),
      env: { GITHUB_RUN_ID: "4001", GITHUB_RUN_ATTEMPT: "2" },
    });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.deepEqual(again.outputs, {});
  });

  test("report cleanup keeps a record that changed since the cut", () => {
    const repo = repository();
    repo.change("app", "patch", "Fix the app.");
    const cut = repo.cut("direct", { env: { GITHUB_RUN_ID: "4001" } });
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    const record = cutRef("4001");
    const changed = repo.at("main");
    const cleanup = deleteReportedCut(
      repo,
      "4001",
      cut,
      raceCutPush(repo, `:${record}`, record, changed),
    );
    assert.equal(cleanup.status, 0, cleanup.stdout + cleanup.stderr);
    assert.equal(repo.at(record), changed);
    assert.match(
      cleanup.stdout,
      /::warning::Could not delete intentional-release\/cut\/4001/,
    );
  });

  test("a pre-existing record for another release cannot be recovered", () => {
    const repo = repository();
    repo.change("app", "patch", "Fix the app.");
    const previous = repo.cut("direct", { env: { GITHUB_RUN_ID: "4001" } });
    assert.equal(previous.status, 0, previous.stdout + previous.stderr);
    assert.equal(previous.outputs.release, "1.0.1");
    const record = cutRef("4002");
    ok("git", ["update-ref", record, cutRef("4001")], { cwd: repo.origin });

    repo.change("app", "patch", "Fix the app again.");
    const head = repo.at("main");
    const first = repo.cut("direct", { env: { GITHUB_RUN_ID: "4002" } });
    assert.equal(first.status, 1, first.stdout + first.stderr);
    assert.match(first.stderr, /stale info/);
    assert.deepEqual(first.outputs, {});
    assert.equal(repo.at("main"), head);
    assert.equal(hasRef(repo, "refs/tags/1.0.2"), false);

    const again = repo.cut("direct", {
      directory: repo.checkout(head),
      env: { GITHUB_RUN_ID: "4002", GITHUB_RUN_ATTEMPT: "2" },
    });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.deepEqual(again.outputs, {});
    assert.match(again.stdout, /::warning::The recorded cut .* does not match/);
    assert.equal(repo.at("main"), head);
    assert.equal(hasRef(repo, "refs/tags/1.0.2"), false);
  });

  test("a rerun declines when its recorded commit left the default branch", () => {
    const repo = repository();
    repo.change("app", "patch", "Fix the app.");
    const head = repo.at("main");
    const first = repo.cut("direct", {
      env: { ...loseAtomicPushResponse(repo), GITHUB_RUN_ID: "4001" },
    });
    assert.equal(first.status, 1, first.stdout + first.stderr);
    assert.match(first.stderr, /Connection lost after pushing the refs/);
    assert.equal(repo.at("main^1"), head);
    const landed = repo.at("1.0.1^{commit}");
    ok("git", ["update-ref", "refs/heads/main", head, landed], {
      cwd: repo.origin,
    });

    const again = repo.cut("direct", {
      directory: repo.checkout(head),
      env: { GITHUB_RUN_ID: "4001", GITHUB_RUN_ATTEMPT: "2" },
    });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.deepEqual(again.outputs, {});
    assert.match(
      again.stdout,
      /::warning::The recorded cut .* is no longer on main/,
    );
    assert.equal(repo.at("main"), head);
    assert.equal(repo.at("1.0.1^{commit}"), landed);
    assert.equal(hasRef(repo, cutRef("4001")), true);
  });

  test("a rerun that found a release already tagged reports nothing", () => {
    const repo = repository();
    repo.change("app", "patch", "Fix the app.");
    const released = repo.cut("direct", { env: { GITHUB_RUN_ID: "4001" } });
    assert.equal(released.outputs.release, "1.0.1");

    repo.change(null, null, "docs: say more", { "README.md": "More.\n" });
    const ciCommit = repo.at("main");
    const first = repo.cut("direct", { env: { GITHUB_RUN_ID: "4002" } });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.deepEqual(first.outputs, {});
    assert.match(first.stdout, /the last release, app 1\.0\.1, is tagged/);

    const again = repo.cut("direct", {
      directory: repo.checkout(ciCommit),
      env: { GITHUB_RUN_ID: "4002", GITHUB_RUN_ATTEMPT: "2" },
    });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.deepEqual(again.outputs, {});
    assert.match(again.stdout, /Run 4002 has no recorded cut/);
    assert.equal(hasRef(repo, cutRef("4002")), false);
  });

  test("a rerun requires every planned tag on origin to point to the landed commit", () => {
    const repo = repository();
    repo.change("app", "patch", "Fix the app.");
    repo.change("app-docs", "minor", "Document the fix.");
    const ciCommit = repo.at("main");
    const first = repo.cut("direct", {
      env: { ...loseAtomicPushResponse(repo), GITHUB_RUN_ID: "4001" },
    });
    assert.equal(first.status, 1, first.stdout + first.stderr);
    const landed = repo.at("main");
    const checkout = repo.checkout(ciCommit);
    ok("git", ["tag", "-fa", "app-docs@0.1.1", "-m", "Moved tag", ciCommit], {
      cwd: repo.origin,
    });
    assert.equal(repo.at("app-docs@0.1.1^{commit}"), ciCommit);

    const again = repo.cut("direct", {
      directory: checkout,
      env: { GITHUB_RUN_ID: "4001", GITHUB_RUN_ATTEMPT: "2" },
    });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.deepEqual(again.outputs, {});
    assert.equal(repo.at("main"), landed);
    assert.equal(repo.at("app-docs@0.1.1^{commit}"), ciCommit);
    assert.match(
      again.stdout,
      /::warning::Tag app-docs@0\.1\.1 on origin does not point to/,
    );
  });

  test("a release that carries no unit a target publishes has no publish target", () => {
    const repo = repository();
    repo.change("app-docs", "patch", "Fix the docs.");
    const cut = repo.cut("direct");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.equal(cut.outputs.release, "app-docs@0.1.1");
    const plan = releaseStarted(cut.outputs);
    assert.deepEqual(plan.targets, {});
    assert.deepEqual(plan.gates, [
      "all-smoked",
      "release-order",
      "release-complete",
    ]);
    assert.deepEqual(plan.workflows, {
      built: "release.yml",
      announced: "announce.yml",
    });
  });

  test("a release of both units is named by the first unit's tag", () => {
    const repo = repository();
    repo.change("app", "patch", "Fix the app.");
    repo.change("app-docs", "minor", "Document the fix.");
    const cut = repo.cut("direct");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.deepEqual(repo.tagsAt("main"), ["1.0.1", "app-docs@0.1.1"]);
    assert.equal(cut.outputs.release, "1.0.1");
    const plan = releaseStarted(cut.outputs);
    assert.deepEqual(
      plan.units.map(({ id }) => id),
      ["app", "app-docs"],
    );
    assert.deepEqual(Object.keys(plan.targets), ["github-release", "npm"]);
  });

  test("commits what the after-apply command changes with the version commit", () => {
    const repo = repository();
    repo.change("app", "patch", "Fix the app.");
    const cut = repo.cut("direct", {
      env: { AFTER_APPLY: "jq -r .version package.json > app.lock" },
    });
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.equal(
      ok("git", ["show", "main:app.lock"], { cwd: repo.origin }),
      "1.0.1",
    );
    assert.deepEqual(repo.tagsAt("main"), ["1.0.1"]);
  });

  test("cuts only at the tip of the default branch", () => {
    const repo = repository();
    repo.change("app", "patch", "Fix the app.");
    const stale = repo.checkout();
    repo.change(null, null, "docs: say more", { "README.md": "More.\n" });
    const tip = repo.at("main");
    const cut = repo.cut("direct", { directory: stale });
    assert.equal(cut.status, 0, cut.stderr);
    assert.match(cut.stdout, /main has moved on/);
    assert.deepEqual(cut.outputs, {});
    assert.equal(repo.at("main"), tip);
    assert.deepEqual(repo.tagsAt("main"), []);
  });
});

describe("the cut on the release pull request route", () => {
  for (const markerMoved of [false, true]) {
    const cleanup = markerMoved
      ? "keeps a newer candidate marker"
      : "cleans up its candidate marker";
    test(`recovers a landed pull request after main advances and ${cleanup}`, () => {
      const repo = repository({
        requiresPullRequests: true,
        targets: [actionTarget],
      });
      repo.change("app", "patch", "Fix the app.");
      assert.equal(repo.cut("pull-request").outputs["pull-request"], "true");
      const candidate = repo.at(markerRef);
      const landed = landCandidate(repo);
      assert.notEqual(candidate, landed);

      const first = repo.cut("pull-request", {
        env: { ...loseAtomicPushResponse(repo), GITHUB_RUN_ID: "4001" },
      });
      assert.equal(first.status, 1, first.stdout + first.stderr);
      assert.match(first.stderr, /Connection lost after pushing the refs/);
      assert.deepEqual(first.outputs, {});
      assert.deepEqual(repo.tagsAt(landed), ["1.0.1"]);
      assert.equal(repo.at(markerRef), candidate);

      repo.change(null, null, "docs: say more", { "README.md": "More.\n" });
      if (markerMoved) {
        repo.change("app", "patch", "Fix the app again.");
        assert.equal(repo.cut("pull-request").outputs["pull-request"], "true");
        assert.notEqual(repo.at(markerRef), candidate);
      }
      const tip = repo.at("main");
      const marker = repo.at(markerRef);
      const again = repo.cut("pull-request", {
        directory: repo.checkout(landed),
        env: { GITHUB_RUN_ID: "4001", GITHUB_RUN_ATTEMPT: "2" },
      });
      assert.equal(again.status, 0, again.stdout + again.stderr);
      assert.equal(again.outputs.release, "1.0.1");
      assert.equal(
        releaseStarted(again.outputs).targets[actionTarget].kind,
        actionTarget,
      );
      assert.equal(repo.at("main"), tip);
      if (markerMoved) {
        assert.equal(repo.at(markerRef), marker);
      } else {
        assert.equal(hasRef(repo, markerRef), false);
      }
    });
  }

  test("a release pull request rerun declines a record for a different version commit", () => {
    const repo = repository({ requiresPullRequests: true });
    repo.change("app", "patch", "Fix the app.");
    assert.equal(repo.cut("pull-request").outputs["pull-request"], "true");
    landCandidate(repo);
    const previous = repo.cut("pull-request", {
      env: { GITHUB_RUN_ID: "4001" },
    });
    assert.equal(previous.status, 0, previous.stdout + previous.stderr);
    assert.equal(previous.outputs.release, "1.0.1");
    ok("git", ["update-ref", cutRef("4002"), cutRef("4001")], {
      cwd: repo.origin,
    });

    repo.change("app", "patch", "Fix the app again.");
    assert.equal(repo.cut("pull-request").outputs["pull-request"], "true");
    const landed = landCandidate(repo);
    const first = repo.cut("pull-request", { env: { GITHUB_RUN_ID: "4002" } });
    assert.equal(first.status, 1, first.stdout + first.stderr);
    assert.match(first.stderr, /stale info/);
    assert.deepEqual(first.outputs, {});
    assert.equal(hasRef(repo, "refs/tags/1.0.2"), false);

    const again = repo.cut("pull-request", {
      directory: repo.checkout(landed),
      env: { GITHUB_RUN_ID: "4002", GITHUB_RUN_ATTEMPT: "2" },
    });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.deepEqual(again.outputs, {});
    assert.match(again.stdout, /::warning::The recorded cut .* does not match/);
    assert.equal(hasRef(repo, "refs/tags/1.0.2"), false);
  });

  test("a rerun after report acceptance and before record cleanup opens the release only once", async () => {
    const repo = repository({ requiresPullRequests: true });
    repo.change("app", "patch", "Fix the app.");
    assert.equal(repo.cut("pull-request").status, 0);
    const landed = landCandidate(repo);
    const first = repo.cut("pull-request", { env: { GITHUB_RUN_ID: "4001" } });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(first.outputs.release, "1.0.1");

    const service = new World({ tag: first.outputs.release });
    const send = (cut, attempt) =>
      service.send(
        service.fromWorkflow("ReleaseStarted", 4001, attempt, "version.yml", {
          body: { plan: releaseStarted(cut.outputs) },
        }),
      );
    assert.deepEqual(await send(first, 1), { outcome: "applied" });
    await service.deliver();
    const opened = await service.state();
    service.clock += 1_000;

    const again = repo.cut("pull-request", {
      directory: repo.checkout(landed),
      env: { GITHUB_RUN_ID: "4001", GITHUB_RUN_ATTEMPT: "2" },
    });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.deepEqual(again.outputs, first.outputs);
    assert.deepEqual(await send(again, 2), {
      outcome: "ignored",
      reason: "the release has already started",
    });
    await service.deliver();
    assert.deepEqual(await service.state(), opened);
    assert.deepEqual(service.github.stepsDispatched(), ["built"]);
    assert.deepEqual(service.index.checkRuns, [9001]);

    const cleanup = deleteReportedCut(repo, "4001", again);
    assert.equal(cleanup.status, 0, cleanup.stdout + cleanup.stderr);
    assert.equal(hasRef(repo, cutRef("4001")), false);
  });

  test("keeps intentional-release/next one version commit ahead of the default branch", () => {
    const repo = repository({ requiresPullRequests: true });
    repo.change("app", "minor", "Add a feature.");
    const main = repo.at("main");
    const cut = repo.cut("pull-request");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.equal(repo.at("main"), main);
    assert.equal(repo.at("intentional-release/next^"), main);
    assert.equal(repo.at(markerRef), repo.at("intentional-release/next"));
    assert.equal(
      repo.subject("intentional-release/next"),
      "chore(release): app 1.1.0",
    );
    assert.deepEqual(repo.tagsAt("intentional-release/next"), []);
    assert.equal(cut.outputs["pull-request"], "true");
    assert.equal(cut.outputs.base, main);
    assert.equal(cut.outputs.title, "chore(release): app 1.1.0");
    const body = readFileSync(cut.outputs["pull-request-body"], "utf8");
    assert.match(body, /^Merge this pull request when you want to release\./);
    assert.match(body, /### app 1\.1\.0\n\n### Features\n\n- Add a feature\./);
    assert.equal(cut.outputs.release, undefined);

    // A cut with nothing new leaves the branch as it is.
    const branch = repo.at("intentional-release/next");
    ok("git", ["update-ref", "-d", markerRef], { cwd: repo.origin });
    const again = repo.cut("pull-request");
    assert.equal(again.status, 0, again.stderr);
    assert.match(
      again.stdout,
      /intentional-release\/next already holds this release/,
    );
    assert.equal(repo.at("intentional-release/next"), branch);
    assert.equal(repo.at(markerRef), branch);
  });

  test("leaves intentional-release/next alone when the default branch moves during the cut", () => {
    const repo = repository({ requiresPullRequests: true });
    repo.change("app", "patch", "Fix the app.");
    const other = repo.checkout();
    const cut = repo.cut("pull-request", {
      env: {
        AFTER_APPLY: `git -C '${other}' commit --quiet --allow-empty --message moved && git -C '${other}' push --quiet origin HEAD:main`,
      },
    });
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.match(cut.stdout, /main has moved on/);
    assert.deepEqual(cut.outputs, {});
    assert.equal(
      run(
        "git",
        ["rev-parse", "--verify", "--quiet", "intentional-release/next"],
        {
          cwd: repo.origin,
        },
      ).status,
      1,
    );
  });

  test("does not overwrite a intentional-release/next that changed during the cut", () => {
    const repo = repository({ requiresPullRequests: true });
    repo.change("app", "patch", "Fix the app.");
    assert.equal(repo.cut("pull-request").status, 0);
    repo.change("app", "minor", "Add a feature.");
    // Someone pushes intentional-release/next while the next cut runs.
    const other = repo.checkout();
    const cut = repo.cut("pull-request", {
      env: {
        AFTER_APPLY: `git -C '${other}' commit --quiet --allow-empty --message by-hand && git -C '${other}' push --quiet --force origin HEAD:intentional-release/next`,
      },
    });
    assert.notEqual(cut.status, 0);
    assert.match(
      cut.stderr,
      /intentional-release\/next changed while this cut ran/,
    );
    assert.equal(cut.outputs["pull-request"], undefined);
    assert.equal(repo.subject("intentional-release/next"), "by-hand");
  });

  test("tags the merged release pull request, though the default branch moved meanwhile", () => {
    const repo = repository({ requiresPullRequests: true });
    repo.change("app", "minor", "Add a feature.");
    assert.equal(repo.cut("pull-request").status, 0);
    repo.change(null, null, "docs: say more", { "README.md": "More.\n" });
    // A person merges the release pull request with a merge commit.
    const merge = repo.checkout();
    ok("git", ["fetch", "--quiet", "origin", "intentional-release/next"], {
      cwd: merge,
    });
    ok(
      "git",
      [
        "merge",
        "--quiet",
        "--no-ff",
        "FETCH_HEAD",
        "-m",
        "Merge intentional-release/next",
      ],
      {
        cwd: merge,
      },
    );
    ok("git", ["push", "--quiet", "origin", "HEAD:main"], { cwd: merge });

    const cut = repo.cut("pull-request");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.deepEqual(repo.tagsAt("main"), ["1.1.0"]);
    assert.equal(cut.outputs.release, "1.1.0");
    releaseStarted(cut.outputs);
    const verified = JSON.parse(
      run("intentional", ["verify", "1.1.0", "--json"], {
        cwd: repo.checkout(),
      }).stdout,
    );
    assert.equal(verified.verified, true, JSON.stringify(verified));
    const again = repo.cut("pull-request");
    assert.deepEqual(again.outputs, {});
  });

  test("tags the commit that landed the release pull request, not a later one", () => {
    const repo = repository({ requiresPullRequests: true });
    repo.change("app", "patch", "Fix the app.");
    assert.equal(repo.cut("pull-request").status, 0);
    const merge = repo.checkout();
    ok("git", ["fetch", "--quiet", "origin", "intentional-release/next"], {
      cwd: merge,
    });
    ok(
      "git",
      [
        "merge",
        "--quiet",
        "--no-ff",
        "FETCH_HEAD",
        "-m",
        "Merge intentional-release/next",
      ],
      { cwd: merge },
    );
    ok("git", ["push", "--quiet", "origin", "HEAD:main"], { cwd: merge });
    const landed = repo.at("main");
    // A change with no intent lands before version.yml runs for the merge.
    repo.change(null, null, "docs: say more", { "README.md": "More.\n" });
    const cut = repo.cut("pull-request");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.equal(repo.at("1.0.1^{commit}"), landed);
    assert.deepEqual(repo.tagsAt("main"), []);
    releaseStarted(cut.outputs);
    const verified = JSON.parse(
      run("intentional", ["verify", "1.0.1", "--json"], {
        cwd: repo.checkout(),
      }).stdout,
    );
    assert.equal(verified.verified, true, JSON.stringify(verified));
  });

  test("tags a squash-merged release pull request", () => {
    const repo = repository({ requiresPullRequests: true });
    repo.change("app", "patch", "Fix the app.");
    assert.equal(repo.cut("pull-request").status, 0);
    repo.change(null, null, "docs: say more", { "README.md": "More.\n" });
    const merge = repo.checkout();
    ok("git", ["fetch", "--quiet", "origin", "intentional-release/next"], {
      cwd: merge,
    });
    ok("git", ["merge", "--quiet", "--squash", "FETCH_HEAD"], { cwd: merge });
    ok(
      "git",
      ["commit", "--quiet", "--message", "chore(release): app 1.0.1 (#7)"],
      {
        cwd: merge,
      },
    );
    ok("git", ["push", "--quiet", "origin", "HEAD:main"], { cwd: merge });
    const cut = repo.cut("pull-request");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.deepEqual(repo.tagsAt("main"), ["1.0.1"]);
    releaseStarted(cut.outputs);
  });

  test("folds a change that merged before the release pull request into it, and tags the merged fold", () => {
    const repo = repository({ requiresPullRequests: true });
    repo.change("app", "patch", "Fix the app.");
    assert.equal(repo.cut("pull-request").status, 0);
    // A change with an intent merges, and then the release pull request
    // merges before version.yml rebuilds it.
    repo.change("app", "minor", "Add a feature.");
    const merge = repo.checkout();
    ok("git", ["fetch", "--quiet", "origin", "intentional-release/next"], {
      cwd: merge,
    });
    ok(
      "git",
      [
        "merge",
        "--quiet",
        "--no-ff",
        "FETCH_HEAD",
        "-m",
        "Merge intentional-release/next",
      ],
      {
        cwd: merge,
      },
    );
    ok("git", ["push", "--quiet", "origin", "HEAD:main"], { cwd: merge });

    const fold = repo.cut("pull-request");
    assert.equal(fold.status, 0, fold.stdout + fold.stderr);
    assert.deepEqual(repo.tagsAt("main"), []);
    assert.equal(fold.outputs.release, undefined);
    assert.equal(fold.outputs.title, "chore(release): app 1.1.0");
    const body = readFileSync(fold.outputs["pull-request-body"], "utf8");
    assert.match(body, /- Add a feature\./);
    assert.match(body, /- Fix the app\./);

    // A person merges the rebuilt release pull request, and the next cut
    // tags the commit that landed it with the folded version.
    const again = repo.checkout();
    ok("git", ["fetch", "--quiet", "origin", "intentional-release/next"], {
      cwd: again,
    });
    ok(
      "git",
      [
        "merge",
        "--quiet",
        "--no-ff",
        "FETCH_HEAD",
        "-m",
        "Merge intentional-release/next",
      ],
      { cwd: again },
    );
    ok("git", ["push", "--quiet", "origin", "HEAD:main"], { cwd: again });
    const landed = repo.at("main");
    const cut = repo.cut("pull-request");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.equal(cut.outputs.release, "1.1.0");
    assert.equal(repo.at("1.1.0^{commit}"), landed);
    assert.equal(
      run("git", ["rev-parse", "--verify", "--quiet", "refs/tags/1.0.1"], {
        cwd: repo.origin,
      }).status,
      1,
    );
    const plan = releaseStarted(cut.outputs);
    assert.deepEqual(plan.units, [
      { id: "app", version: "1.1.0", tag: "1.1.0" },
    ]);
    const verified = JSON.parse(
      run("intentional", ["verify", "1.1.0", "--json"], {
        cwd: repo.checkout(),
      }).stdout,
    );
    assert.equal(verified.verified, true, JSON.stringify(verified));
    const described = repo.describeRelease("1.1.0");
    assert.equal(described.status, 0, described.stdout + described.stderr);
    const notes = readFileSync(described.outputs.notes, "utf8");
    assert.match(notes, /- Add a feature\./);
    assert.match(notes, /- Fix the app\./);
  });
});

// A repository's own docs workflow, as a release hook's workflow and with
// each of the problems the hook check refuses.
const docsWorkflow = (on) =>
  `name: Publish docs
on:
${on}
permissions: {}
jobs:
  publish:
    name: Publish to the docs site
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - run: echo "Publishing the docs at $GITHUB_REF_NAME"
`;
const callable = docsWorkflow("  workflow_call:\n  workflow_dispatch:");
const docsHook = "docs publish-docs.yml app-docs follows=github-release";
const pageHook = "product-page publish-docs.yml app follows=github-release";

// Runs hooks.sh on a directory holding the plan data and the workflows given,
// and returns its exit status, errors, warnings and the job summary.
let checks = 0;
const checkHooks = (
  { hooks = {}, wrappers = {}, workflows = {}, level = "tracked" },
  phase = "landed",
) => {
  checks += 1;
  const directory = mkdtempSync(join(scratch, `hooks-${checks}-`));
  mkdirSync(join(directory, ".github/intentional"), { recursive: true });
  mkdirSync(join(directory, ".github/workflows"));
  writeFileSync(
    join(directory, ".github/intentional/plan.json"),
    JSON.stringify({ level, hooks }),
  );
  for (const [name, uses] of Object.entries(wrappers)) {
    writeFileSync(
      join(directory, `.github/workflows/run-${name}.yml`),
      `name: Release hook ${name}\non: workflow_dispatch\njobs:\n  hook:\n    uses: ${uses}\n    secrets: inherit\n`,
    );
  }
  for (const [file, content] of Object.entries(workflows)) {
    writeFileSync(join(directory, ".github/workflows", file), content);
  }
  const summary = join(directory, "summary.md");
  const refusals = join(directory, "refusals.md");
  const result = run(
    "bash",
    [
      join(
        template,
        "template/.github/actions/intentional-release/cut/hooks.sh",
      ),
      directory,
      phase,
    ],
    { env: { GITHUB_STEP_SUMMARY: summary, HOOKS_REFUSALS: refusals } },
  );
  const lines = (prefix) =>
    result.stdout.split("\n").filter((line) => line.startsWith(prefix));
  return {
    status: result.status,
    errors: lines("::error "),
    warnings: lines("::warning "),
    summary: existsSync(summary) ? readFileSync(summary, "utf8") : "",
    refusals: existsSync(refusals) ? readFileSync(refusals, "utf8") : "",
  };
};
// Plan data that is not exactly one JSON object: jq reads an empty or
// whitespace-only file as no value, and reads two values one after another.
const plansFromCommits = [
  ["", "an empty file"],
  [" \n\t\n", "whitespace only"],
  ['{"level":"tracked"}\n{"level":"tracked"}\n', "two values"],
];
const unreadablePlans = [
  ...plansFromCommits,
  ["null\n", "null"],
  ["[]\n", "an array"],
  ["{ not json", "not JSON"],
];
const docsHookAt = (on) => ({
  hooks: { docs: { release_unit: "app-docs", follows: [] } },
  wrappers: { docs: "./.github/workflows/publish-docs.yml" },
  workflows: { "publish-docs.yml": docsWorkflow(on) },
});

describe("the hook check before a release is tagged", () => {
  test("warns of each workflow that starts on a tag push, a tag's creation or a GitHub Release and is not a hook", () => {
    const tagStarted = {
      "bare-push.yml": "  push",
      "event-list.yml": null,
      "tags.yml": "  push:\n    tags: ['v*']",
      "tags-ignore.yml": "  push:\n    tags-ignore: ['v*']",
      "branches-and-tags-ignore.yml":
        "  push:\n    branches: [main]\n    tags-ignore: ['v*']",
      "paths-only.yml": "  push:\n    paths: ['docs/**']",
      "create.yml": "  create:",
    };
    const workflows = Object.fromEntries(
      Object.entries(tagStarted).map(([file, on]) => [
        file,
        on === null
          ? docsWorkflow("  [push, pull_request]").replace("on:\n  [", "on: [")
          : docsWorkflow(on),
      ]),
    );
    workflows["release.yml"] = docsWorkflow(
      "  release:\n    types: [published]",
    );
    workflows["branch-push.yml"] = docsWorkflow(
      "  push:\n    branches: [main]",
    );
    workflows["pull-request.yml"] = docsWorkflow("  pull_request:");
    workflows["dispatch.yml"] = docsWorkflow("  workflow_dispatch:");
    const check = checkHooks({ workflows });
    assert.equal(check.status, 0, check.errors.join("\n"));
    assert.deepEqual(check.errors, []);
    const warned = (pattern) =>
      check.warnings
        .filter((line) => pattern.test(line))
        .map((line) => line.match(/file=\.github\/workflows\/([^:]+)::/)[1])
        .sort();
    assert.deepEqual(
      warned(/starts on a tag push or a tag's creation/),
      Object.keys(tagStarted).sort(),
    );
    assert.deepEqual(warned(/starts on a GitHub Release/), ["release.yml"]);
    for (const line of check.warnings) {
      assert.match(
        line,
        /A workflow meant to run for each release is a release hook/,
      );
    }
    assert.match(
      check.warnings.find((line) => line.includes("tags.yml")),
      /At the Tracked level the chain's tags start no workflow/,
    );
    assert.match(
      check.warnings.find((line) => line.includes("release.yml")),
      /start no workflow at any level/,
    );
    assert.equal(
      check.summary.split("\n").filter((line) => line.startsWith("- ")).length,
      check.warnings.length,
    );
  });

  test("says a tag-started workflow starts outside the release at the Proven level", () => {
    const check = checkHooks({
      level: "proven",
      workflows: { "tags.yml": docsWorkflow("  push:\n    tags: ['v*']") },
    });
    assert.equal(check.status, 0);
    assert.match(
      check.warnings[0],
      /At the Proven level the release authority's push of a tag starts it when its filter matches the tag, outside the release/,
    );
  });

  test("passes a hook's workflow that is callable and starts on no tag or GitHub Release", () => {
    const check = checkHooks(
      docsHookAt(
        "  workflow_call:\n    inputs:\n      ref:\n        type: string\n  workflow_dispatch:\n  push:\n    branches: [main]",
      ),
    );
    assert.equal(check.status, 0, check.errors.join("\n"));
    assert.deepEqual(check.errors, []);
    assert.deepEqual(check.warnings, []);
  });

  test("refuses a hook's workflow that is not callable, needs an input, or starts on a tag or a GitHub Release", () => {
    for (const [on, problem] of [
      ["  workflow_dispatch:", /does not declare workflow_call/],
      [
        "  workflow_call:\n    inputs:\n      ref:\n        required: true\n        type: string",
        /declares required workflow_call inputs: ref/,
      ],
      ["  workflow_call:\n  push:\n    tags: ['v*']", /starts on a tag push/],
      ["  workflow_call:\n  push:", /starts on a tag push/],
      ["  workflow_call:\n  create:", /starts on create/],
      [
        "  workflow_call:\n  release:\n    types: [published]",
        /starts on a GitHub Release/,
      ],
    ]) {
      const check = checkHooks(docsHookAt(on));
      assert.equal(check.status, 1, on);
      assert.ok(
        check.errors.some((line) => problem.test(line)),
        `${on}: ${check.errors.join("\n")}`,
      );
      assert.match(check.refusals, problem, on);
      // A hook's own workflow is refused, not warned of.
      assert.deepEqual(check.warnings, [], on);
    }
  });

  test("refuses a hook whose run workflow or workflow is missing", () => {
    const noWrapper = checkHooks({
      hooks: { docs: { release_unit: "app-docs", follows: [] } },
    });
    assert.equal(noWrapper.status, 1);
    assert.match(
      noWrapper.errors[0],
      /has no workflow \.github\/workflows\/run-docs\.yml/,
    );
    const noWorkflow = checkHooks({
      hooks: { docs: { release_unit: "app-docs", follows: [] } },
      wrappers: { docs: "./.github/workflows/publish-docs.yml" },
    });
    assert.equal(noWorkflow.status, 1);
    assert.match(
      noWorkflow.errors[0],
      /runs \.github\/workflows\/publish-docs\.yml, which does not exist/,
    );
    const elsewhere = checkHooks({
      hooks: { docs: { release_unit: "app-docs", follows: [] } },
      wrappers: { docs: "example/docs/.github/workflows/publish.yml@main" },
    });
    assert.equal(elsewhere.status, 1);
    assert.match(elsewhere.errors[0], /not a workflow of this repository/);
  });

  test("warns of a workflow that is not a hook and cannot be read, and goes on", () => {
    const unreadable = "name: Broken\non: [push,\njobs: {\n";
    for (const configured of [{}, docsHookAt("  workflow_call:")]) {
      const check = checkHooks({
        ...configured,
        workflows: {
          ...(configured.workflows ?? {}),
          "broken.yml": unreadable,
        },
      });
      assert.equal(check.status, 0, check.errors.join("\n"));
      assert.deepEqual(check.errors, []);
      assert.equal(check.warnings.length, 1);
      assert.match(
        check.warnings[0],
        /file=\.github\/workflows\/broken\.yml::\.github\/workflows\/broken\.yml cannot be read as YAML.*so the cut goes on/,
      );
    }
  });

  test("refuses, by name, a hook's workflow, its run workflow or the plan data that cannot be read", () => {
    const unreadable = "name: Broken\non: [push,\njobs: {\n";
    const hooked = checkHooks({
      ...docsHookAt("  workflow_call:"),
      workflows: { "publish-docs.yml": unreadable },
    });
    assert.equal(hooked.status, 1);
    assert.match(
      hooked.errors[0],
      /cannot read \.github\/workflows\/publish-docs\.yml, the workflow of the release hook docs, as YAML/,
    );
    assert.match(hooked.refusals, /publish-docs\.yml/);

    const wrapper = checkHooks(docsHookAt("  workflow_call:"));
    const broken = checkHooks({
      hooks: { docs: { release_unit: "app-docs", follows: [] } },
      wrappers: { docs: "[unfinished" },
      workflows: { "publish-docs.yml": callable },
    });
    assert.equal(wrapper.status, 0);
    assert.equal(broken.status, 1);
    assert.match(
      broken.errors[0],
      /cannot read \.github\/workflows\/run-docs\.yml as YAML/,
    );

    const plan = checkHooks({ workflows: { "publish-docs.yml": callable } });
    assert.equal(plan.status, 0);
    const directory = mkdtempSync(join(scratch, "hooks-plan-"));
    mkdirSync(join(directory, ".github/intentional"), { recursive: true });
    mkdirSync(join(directory, ".github/workflows"));
    writeFileSync(
      join(directory, ".github/intentional/plan.json"),
      "{ not json",
    );
    const unreadablePlan = run("bash", [
      join(
        template,
        "template/.github/actions/intentional-release/cut/hooks.sh",
      ),
      directory,
      "direct",
    ]);
    assert.equal(unreadablePlan.status, 1);
    assert.match(
      unreadablePlan.stdout,
      /cannot read \.github\/intentional\/plan\.json as one JSON object/,
    );
  });

  test("refuses plan data that is not exactly one JSON object", () => {
    for (const [content, shape] of unreadablePlans) {
      const directory = mkdtempSync(join(scratch, "hooks-plan-shape-"));
      mkdirSync(join(directory, ".github/intentional"), { recursive: true });
      mkdirSync(join(directory, ".github/workflows"));
      writeFileSync(join(directory, ".github/intentional/plan.json"), content);
      for (const phase of ["direct", "candidate", "landed"]) {
        const check = run("bash", [
          join(
            template,
            "template/.github/actions/intentional-release/cut/hooks.sh",
          ),
          directory,
          phase,
        ]);
        assert.equal(check.status, 1, `${shape}, ${phase}`);
        assert.match(
          check.stdout,
          /::error file=\.github\/intentional\/plan\.json::version\.yml cannot read \.github\/intentional\/plan\.json as one JSON object/,
          `${shape}, ${phase}`,
        );
      }
    }
  });

  test("says how each phase's refusal is fixed", () => {
    const broken = docsHookAt("  workflow_dispatch:");
    assert.match(
      checkHooks(broken, "direct").errors[0],
      /Fix it on the default branch: the next cut applies the pending intents again/,
    );
    assert.match(
      checkHooks(broken, "candidate").errors[0],
      /Fix it before you merge the release pull request/,
    );
    assert.match(
      checkHooks(broken, "landed").errors[0],
      /land the fix with an intent for a release unit this release carries/,
    );
  });
});

describe("the cut with release hooks", () => {
  test("names in the plan only the hooks of the release units the release carries", () => {
    const repo = repository({
      hooks: [docsHook, pageHook],
      workflows: { "publish-docs.yml": callable },
    });
    repo.change("app-docs", "patch", "Fix the docs.");
    const docsOnly = repo.cut("direct");
    assert.equal(docsOnly.status, 0, docsOnly.stdout + docsOnly.stderr);
    const plan = releaseStarted(docsOnly.outputs);
    // The GitHub Release publishes app, so a docs-only release has none, and
    // docs follows no target.
    assert.deepEqual(plan.hooks, {
      docs: { release_unit: "app-docs", follows: [] },
    });
    assert.equal(plan.workflows["ran:docs"], "run-docs.yml");
    assert.equal(plan.workflows["ran:product-page"], undefined);

    repo.change("app", "minor", "Add a feature.");
    const appOnly = repo.cut("direct");
    assert.equal(appOnly.status, 0, appOnly.stdout + appOnly.stderr);
    assert.deepEqual(releaseStarted(appOnly.outputs).hooks, {
      "product-page": { release_unit: "app", follows: ["github-release"] },
    });

    // A release of both units keeps docs behind the GitHub Release.
    repo.change("app", "patch", "Fix the app.");
    repo.change("app-docs", "patch", "Fix the docs again.");
    const both = repo.cut("direct");
    assert.equal(both.status, 0, both.stdout + both.stderr);
    const bothPlan = releaseStarted(both.outputs);
    assert.deepEqual(bothPlan.hooks, {
      docs: { release_unit: "app-docs", follows: ["github-release"] },
      "product-page": { release_unit: "app", follows: ["github-release"] },
    });
  });

  test("on the default branch route, lands nothing while a hook is refused, and tags once it is fixed", () => {
    const repo = repository({
      hooks: [docsHook],
      workflows: {
        "publish-docs.yml": docsWorkflow(
          "  workflow_call:\n  push:\n    tags: ['app-docs@*']",
        ),
      },
    });
    repo.change("app", "minor", "Add a feature.");
    const main = repo.at("main");
    const refused = repo.cut("direct");
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stdout, /starts on a tag push/);
    assert.equal(repo.at("main"), main);
    assert.deepEqual(repo.tagsAt("main"), []);
    assert.equal(refused.outputs.release, undefined);

    repo.change(null, null, "ci: let run-docs.yml call the docs workflow", {
      ".github/workflows/publish-docs.yml": callable,
    });
    const fixed = repo.cut("direct");
    assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
    assert.deepEqual(repo.tagsAt("main"), ["1.1.0"]);
    assert.equal(fixed.outputs.release, "1.1.0");
  });

  test("on the default branch route, releases although a workflow that is not a hook cannot be read", () => {
    const repo = repository({
      workflows: { "broken.yml": "name: Broken\non: [push,\njobs: {\n" },
    });
    repo.change("app", "minor", "Add a feature.");
    const cut = repo.cut("direct");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.deepEqual(repo.tagsAt("main"), ["1.1.0"]);
    assert.match(cut.stdout, /broken\.yml cannot be read as YAML/);
  });

  test("on the default branch route, lands nothing while the plan data is not one JSON object", () => {
    for (const [content, shape] of plansFromCommits) {
      const repo = repository({
        hooks: [docsHook],
        workflows: { "publish-docs.yml": callable },
      });
      repo.change("app", "minor", "Add a feature.");
      repo.change(null, null, "chore: break the plan data", {
        ".github/intentional/plan.json": content,
      });
      const main = repo.at("main");
      const cut = repo.cut("direct");
      assert.equal(cut.status, 1, `${shape}: ${cut.stdout}${cut.stderr}`);
      assert.match(
        cut.stdout,
        /cannot read \.github\/intentional\/plan\.json as one JSON object/,
        shape,
      );
      assert.equal(repo.at("main"), main, shape);
      assert.deepEqual(repo.tagsAt("main"), [], shape);
    }
  });

  test("on the release pull request route, names plan data that is not one JSON object on the release pull request, and tags nothing once it lands", () => {
    for (const [content, shape] of plansFromCommits) {
      const repo = repository({
        requiresPullRequests: true,
        hooks: [docsHook],
        workflows: { "publish-docs.yml": callable },
      });
      repo.change("app", "minor", "Add a feature.");
      repo.change(null, null, "chore: break the plan data", {
        ".github/intentional/plan.json": content,
      });
      const candidate = repo.cut("pull-request");
      assert.equal(candidate.status, 0, `${shape}: ${candidate.stderr}`);
      assert.equal(candidate.outputs["hooks-refused"], "true", shape);
      assert.match(
        readFileSync(candidate.outputs["pull-request-body"], "utf8"),
        /> - `\.github\/intentional\/plan\.json`: version\.yml cannot read \.github\/intentional\/plan\.json as one JSON object/,
        shape,
      );

      const merge = repo.checkout();
      ok("git", ["fetch", "--quiet", "origin", "intentional-release/next"], {
        cwd: merge,
      });
      ok(
        "git",
        [
          "merge",
          "--quiet",
          "--no-ff",
          "FETCH_HEAD",
          "-m",
          "Merge intentional-release/next",
        ],
        { cwd: merge },
      );
      ok("git", ["push", "--quiet", "origin", "HEAD:main"], { cwd: merge });
      const landed = repo.cut("pull-request");
      assert.equal(landed.status, 1, `${shape}: ${landed.stdout}`);
      assert.match(
        landed.stdout,
        /cannot read \.github\/intentional\/plan\.json as one JSON object/,
        shape,
      );
      assert.deepEqual(repo.tagsAt("main"), [], shape);
    }
  });

  test("on the release pull request route, names an unreadable hook workflow on the release pull request, and never leaves the warning empty", () => {
    const repo = repository({
      requiresPullRequests: true,
      hooks: [docsHook],
      workflows: { "publish-docs.yml": "name: Docs\non: [workflow_call,\n" },
    });
    repo.change("app", "minor", "Add a feature.");
    const cut = repo.cut("pull-request");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.equal(cut.outputs["hooks-refused"], "true");
    assert.match(
      readFileSync(cut.outputs["pull-request-body"], "utf8"),
      /> - `\.github\/workflows\/publish-docs\.yml`: version\.yml cannot read/,
    );

    // A check that fails without naming a problem still names one.
    repo.change("app", "patch", "Fix the app.");
    const directory = repo.checkout();
    writeFileSync(
      join(directory, ".github/actions/intentional-release/cut/hooks.sh"),
      "exit 1\n",
    );
    const silent = repo.cut("pull-request", { directory });
    assert.equal(silent.status, 0, silent.stdout + silent.stderr);
    assert.equal(silent.outputs["hooks-refused"], "true");
    assert.match(
      readFileSync(silent.outputs["pull-request-body"], "utf8"),
      /> - The release hook check failed without naming a problem\./,
    );
  });

  test("on the release pull request route, flags a refused hook on the release pull request without blocking it", () => {
    const repo = repository({
      requiresPullRequests: true,
      hooks: [docsHook],
      workflows: { "publish-docs.yml": docsWorkflow("  workflow_dispatch:") },
    });
    repo.change("app", "minor", "Add a feature.");
    const cut = repo.cut("pull-request");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.equal(
      repo.subject("intentional-release/next"),
      "chore(release): app 1.1.0",
    );
    assert.equal(cut.outputs["hooks-refused"], "true");
    const body = readFileSync(cut.outputs["pull-request-body"], "utf8");
    assert.match(
      body,
      /^> \[!WARNING\]\n> version\.yml will not tag this release once it is merged/,
    );
    assert.match(body, /does not declare workflow_call/);
    assert.match(body, /Merge this pull request when you want to release\./);

    repo.change(null, null, "ci: let run-docs.yml call the docs workflow", {
      ".github/workflows/publish-docs.yml": callable,
    });
    const fixed = repo.cut("pull-request");
    assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
    assert.equal(fixed.outputs["hooks-refused"], "false");
    assert.match(
      readFileSync(fixed.outputs["pull-request-body"], "utf8"),
      /^Merge this pull request when you want to release\./,
    );
  });

  test("on the release pull request route, tags nothing while the landed commit's hook is refused, and recovers through the fold", () => {
    const repo = repository({
      requiresPullRequests: true,
      hooks: [docsHook],
      workflows: { "publish-docs.yml": callable },
    });
    repo.change("app", "minor", "Add a feature.");
    assert.equal(repo.cut("pull-request").status, 0);
    // The hook's workflow breaks after intentional-release/next was rebuilt, and the
    // release pull request merges before version.yml rebuilds it.
    repo.change(null, null, "ci: start the docs on a tag push", {
      ".github/workflows/publish-docs.yml": docsWorkflow(
        "  workflow_call:\n  push:\n    tags: ['app-docs@*']",
      ),
    });
    const merge = (message) => {
      const directory = repo.checkout();
      ok("git", ["fetch", "--quiet", "origin", "intentional-release/next"], {
        cwd: directory,
      });
      ok("git", ["merge", "--quiet", "--no-ff", "FETCH_HEAD", "-m", message], {
        cwd: directory,
      });
      ok("git", ["push", "--quiet", "origin", "HEAD:main"], { cwd: directory });
    };
    merge("Merge intentional-release/next");
    const refused = repo.cut("pull-request");
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stdout, /starts on a tag push/);
    assert.match(refused.stdout, /land the fix with an intent/);
    assert.deepEqual(repo.tagsAt("main"), []);
    // Every later run refuses the same landed commit.
    assert.equal(repo.cut("pull-request").status, 1);

    // The fix lands with an intent, the next run folds it into the release,
    // and the release pull request merges again.
    repo.change("app", "patch", "Run the docs workflow in each release.", {
      ".github/workflows/publish-docs.yml": callable,
    });
    const fold = repo.cut("pull-request");
    assert.equal(fold.status, 0, fold.stdout + fold.stderr);
    assert.equal(fold.outputs["hooks-refused"], "false");
    assert.equal(fold.outputs.title, "chore(release): app 1.1.0");
    merge("Merge intentional-release/next again");
    const landed = repo.at("main");
    const cut = repo.cut("pull-request");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.equal(cut.outputs.release, "1.1.0");
    assert.equal(repo.at("1.1.0^{commit}"), landed);
  });
});

describe("release.yml's packages", () => {
  test("packs each npm package from the folder the release model names", () => {
    const repo = repository();
    const directory = repo.checkout();
    const script = stepScript(
      readFileSync(join(directory, ".github/workflows/release.yml"), "utf8"),
      "Pack the npm packages",
    );
    const staged = join(repo.root, "staged");
    ok("bash", ["-e", "-c", script], {
      cwd: directory,
      env: { STAGED: staged, PACKAGES: JSON.stringify(["@example/app"]) },
    });
    assert.deepEqual(ok("ls", [join(staged, "npm")]).split("\n"), [
      "example-app-1.0.0.tgz",
    ]);
    const unknown = run("bash", ["-e", "-c", script], {
      cwd: directory,
      env: { STAGED: staged, PACKAGES: JSON.stringify(["@example/other"]) },
    });
    assert.notEqual(unknown.status, 0);
    assert.match(
      unknown.stderr,
      /names 0 package\.json files for @example\/other/,
    );
  });
});

describe("the release's description in release.yml", () => {
  test("names the units, targets and notes of the release at its tag", () => {
    const repo = repository();
    repo.change("app", "minor", "Add a feature.");
    assert.equal(repo.cut("direct").status, 0);
    const described = repo.describeRelease("1.1.0");
    assert.equal(described.status, 0, described.stdout + described.stderr);
    assert.deepEqual(JSON.parse(described.outputs.units), [
      { id: "app", version: "1.1.0", tag: "1.1.0" },
    ]);
    assert.deepEqual(JSON.parse(described.outputs.versions), { app: "1.1.0" });
    assert.deepEqual(JSON.parse(described.outputs.targets), [
      "github-release",
      "npm",
    ]);
    assert.equal(
      readFileSync(described.outputs.notes, "utf8"),
      "### Features\n\n- Add a feature.\n",
    );
  });

  test("uses the GitHub Release target's tag and notes when dispatch uses another tag", async (t) => {
    const repo = repository({ githubReleaseUnit: "app-docs" });
    repo.change("app", "patch", "Fix the app.");
    repo.change("app-docs", "minor", "Document the fix.");
    const cut = repo.cut("direct");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.equal(cut.outputs.release, "1.0.1");

    const directory = repo.checkout(cut.outputs.release);
    const described = repo.describeRelease(cut.outputs.release, directory);
    assert.equal(described.status, 0, described.stdout + described.stderr);
    const tag = described.outputs["staging-tag"];
    assert.equal(tag, "app-docs@0.1.1");

    const stageWorkflow = JSON.parse(
      ok("yq", ["-o=json", ".", ".github/workflows/release.yml"], {
        cwd: directory,
      }),
    );
    const prepare = stageWorkflow.jobs.prepare.steps.find(
      (step) => step.name === "Prepare the staging folder and release notes",
    );
    const stageStep = stageWorkflow.jobs.stage.steps.find(
      (step) => step.id === "stage",
    );
    assert.equal(prepare.env.NOTES, `\${{ steps.describe.outputs.notes }}`);
    assert.equal(
      stageStep.with.release,
      `\${{ needs.prepare.outputs.staging-tag }}`,
    );
    const runnerTemp = join(repo.root, "runner");
    ok("bash", ["-e", "-c", prepare.run], {
      cwd: directory,
      env: {
        GITHUB_ENV: join(repo.root, "runner-env"),
        NOTES: described.outputs.notes,
        RUNNER_TEMP: runnerTemp,
      },
    });

    // Read back the draft request without sending anything to GitHub.
    const drafts = [];
    const api = "https://github.example";
    t.mock.method(globalThis, "fetch", async (url, { method, body }) => {
      const { pathname } = new URL(url);
      if (method === "POST" && pathname === "/repos/test/app/releases") {
        drafts.push(JSON.parse(body));
        return Response.json({
          id: 1,
          html_url: `${api}/test/app/releases/1`,
          upload_url: `${api}/uploads`,
        });
      }
      if (
        method === "GET" &&
        [
          "/repos/test/app/releases",
          "/repos/test/app/releases/1/assets",
        ].includes(pathname)
      ) {
        return Response.json([]);
      }
      assert.fail(`Unexpected request ${method} ${url}`);
    });
    const runnerPath = (value) =>
      value.replace(`\${{ runner.temp }}`, runnerTemp);
    await stage({
      release: tag,
      directory: runnerPath(stageStep.with.directory),
      notes: readFileSync(runnerPath(stageStep.with.notes), "utf8"),
      api,
      token: "test-token",
      repository: "test/app",
    });
    assert.equal(drafts.length, 1);
    const [draft] = drafts;
    assert.equal(draft.tag_name, tag);
    assert.match(draft.body, /^- Document the fix\.$/m);
    assert.doesNotMatch(draft.body, /Fix the app/);

    const announceWorkflow = JSON.parse(
      ok("yq", ["-o=json", ".", ".github/workflows/announce.yml"], {
        cwd: directory,
      }),
    );
    const announcement = announceWorkflow.jobs.announce.steps.find(
      (step) => step.id === "announcement",
    );
    const recipe = announceWorkflow.jobs.announce.steps.find(
      (step) => step.name === "Send the announcement",
    );
    assert.equal(
      announcement.env.NOTES,
      `\${{ steps.describe.outputs.notes }}`,
    );
    assert.equal(
      announcement.env.STAGING_TAG,
      `\${{ steps.describe.outputs.staging-tag }}`,
    );
    assert.equal(
      recipe.with["release-url"],
      `\${{ steps.announcement.outputs.url }}`,
    );
    assert.equal(recipe.with.notes, `\${{ steps.announcement.outputs.notes }}`);
    const output = join(repo.root, "announcement-output");
    ok("bash", ["-e", "-c", announcement.run], {
      cwd: directory,
      env: {
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: "test/app",
        GITHUB_SERVER_URL: api,
        NOTES: described.outputs.notes,
        STAGING_TAG: tag,
        TARGETS: described.outputs.targets,
      },
    });
    const url = readFileSync(output, "utf8").match(/^url=(.+)$/m)?.[1];
    assert.equal(url, `${api}/test/app/releases/tag/app-docs%400.1.1`);
    assert.equal(outputsOf(output).notes, draft.body);
  });

  test("a release that carries only app-docs carries no target", () => {
    const repo = repository();
    repo.change("app-docs", "patch", "Fix the docs.");
    assert.equal(repo.cut("direct").status, 0);
    const described = repo.describeRelease("app-docs@0.1.1");
    assert.equal(described.status, 0, described.stdout + described.stderr);
    assert.deepEqual(JSON.parse(described.outputs.targets), []);
    assert.equal(described.outputs["staging-tag"], "app-docs@0.1.1");
    assert.match(
      readFileSync(described.outputs.notes, "utf8"),
      /^- Fix the docs\.$/m,
    );
  });

  test("refuses a run that is not at the release's tag", () => {
    const repo = repository();
    repo.change("app", "minor", "Add a feature.");
    assert.equal(repo.cut("direct").status, 0);
    const described = repo.describeRelease("1.1.0", repo.checkout("main^"));
    assert.equal(described.status, 1);
    assert.match(described.stderr, /Run it at the release's tag/);
  });

  test("refuses a tag that is not the release's version tag", () => {
    const repo = repository();
    repo.change("app", "patch", "Fix the app.");
    repo.change("app-docs", "minor", "Document the fix.");
    assert.equal(repo.cut("direct").status, 0);
    const described = repo.describeRelease("app-docs@0.1.1");
    assert.equal(described.status, 1);
    assert.match(
      described.stderr,
      /app-docs@0\.1\.1 is not this release's version tag: that is the tag of its first release unit, 1\.0\.1/,
    );
  });

  test("refuses a release that intentional verify refuses", () => {
    const repo = repository();
    // A tag Intentional did not make.
    ok("git", ["tag", "--annotate", "2.0.0", "--message", "by hand"], {
      cwd: repo.seed,
    });
    ok("git", ["push", "--quiet", "origin", "2.0.0"], { cwd: repo.seed });
    const described = repo.describeRelease("2.0.0");
    assert.equal(described.status, 1);
    assert.match(described.stderr, /intentional verify refuses 2\.0\.0/);
  });
});
