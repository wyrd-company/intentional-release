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
import {
  actionlint,
  actionsRenderedFor,
  applied,
  filesIn,
  fixturePath,
  intentionalAnswers,
  intentionalModel,
  planProblems,
  render,
  scratch,
  template,
  templateActions,
} from "./fixtures/release-chain/render.mjs";

// Renders the version, release and abandon workflows and the actions they
// use, checks them with actionlint, and runs the cut and the release's
// description they run against Git repositories with Intentional.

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
  "pypi",
  "nuget",
  "homebrew",
  "scoop",
  "winget",
  "chocolatey",
  "github-action-major-tag",
  "ghcr",
  "devcontainer-feature",
  "linux-packages",
];

const pypiNugetAnswers = {
  pypi_unit: "intentional",
  pypi_packages: ["sample-sdk"],
  pypi_registry: "pypi",
  nuget_unit: "intentional",
  nuget_packages: ["Community.NServiceBus.Transport.Nats"],
  scoop_bucket: "wyrd-company/scoop-tools",
  scoop_manifest: "bucket/intentional.json",
  scoop_manifest_recipe: "./.github/actions/scoop-manifest",
  scoop_smoke_command: "intentional --version",
  winget_repository: "microsoft/winget-pkgs",
  winget_package_identifier: "WyrdCompany.Intentional",
  winget_manifest_recipe: "./.github/actions/winget-manifest",
  winget_smoke_command: "intentional --version",
  chocolatey_packages: ["intentional intentional --version"],
  chocolatey_build_recipe: "./.github/actions/chocolatey-package",
};

// The answers of the targets on GHCR, both of which follow npm, so that
// build.yml packs the npm packages in a job of their own.
const ghcrAnswers = {
  ghcr_unit: "intentional",
  ghcr_image: "wyrd-company/intentional",
  ghcr_from_npm: true,
  devcontainer_feature_unit: "intentional",
  devcontainer_feature_namespace: "wyrd-company/intentional-features",
  devcontainer_feature_id: "intentional",
  devcontainer_feature_from_npm: true,
};

// Renders Intentional's answers, with Intentional's own build and formula
// actions beside them, as adopting the template in wyrd-company/intentional
// would, and the stand-in workflow its release hooks call.
const renderIntentional = (answers = intentionalAnswers, options) => {
  const rendered = applied(
    {
      release_model: intentionalModel,
      ...(answers.targets?.includes("linux-packages") && {
        linux_packages: ["intentional intentional --version"],
        linux_packages_apt_source: "https://repo.example.com/apt stable main",
        linux_packages_apt_key: "https://repo.example.com/pubkey.asc",
        linux_packages_rpm_repository: "https://repo.example.com/packages.repo",
        linux_packages_aur: ["intentional-bin intentional --version"],
        linux_packages_submit_recipe: "./.github/actions/submit-packages",
        linux_packages_secrets: "LINUX_PUBLISHER_KEY",
      }),
      ...answers,
    },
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
    const { target } = renderedEveryWorkflow();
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
      "cut/cut.sh",
      "cut/hooks.sh",
      "stage/index.mjs",
      "describe/describe.sh",
    ]) {
      assert.equal(
        rendered.text(`.github/actions/intentional-release/${path}`),
        readFileSync(join(templateActions, path), "utf8"),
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

  test("build.yml builds and stages every file Intentional ships", () => {
    const release = renderIntentional().text(".github/workflows/build.yml");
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
    assert.match(
      release,
      /CARGO_VERSION: \$\{\{ steps\.rust-toolchain\.outputs\.name \}\}/,
    );
    assert.match(release, /toolchain: "1\.101\.0"/);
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
    test(`build.yml collects and checksums the files from ${description}`, () => {
      const rendered = renderIntentional({
        ...intentionalAnswers,
        github_release_archives: [],
        github_release_builds: builds.map((build) => `${build} ubuntu-latest`),
      });
      const { build, prepare } = JSON.parse(
        ok("yq", ["-o=json", ".jobs", ".github/workflows/build.yml"], {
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
      ok("yq", ["-o=json", ".jobs", ".github/workflows/build.yml"], {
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

  test("build.yml stages nothing unless every build wrote its files", () => {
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

  test("build.yml keeps the builds for as long as a failed run can be re-run", () => {
    const release = renderIntentional().text(".github/workflows/build.yml");
    assert.match(release, /retention-days: 30\n/);
    assert.match(
      release,
      /BUILDS: "x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu aarch64-apple-darwin x86_64-pc-windows-msvc"/,
    );
  });

  test("render only the steps of the targets the answers name", () => {
    const release = renderIntentional({
      ...intentionalAnswers,
      targets: ["npm"],
    }).text(".github/workflows/build.yml");
    assert.doesNotMatch(release, /^ {2}build:/m);
    assert.doesNotMatch(release, /cargo/);
    assert.doesNotMatch(release, /homebrew/);
    assert.doesNotMatch(release, /SHA256SUMS/);
    assert.match(release, /npm pack/);
    assert.deepEqual(
      [...release.matchAll(/^ {2}([a-z-]+):$/gm)].map(([, job]) => job),
      ["describe", "prepare", "stage"],
    );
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
    const upgradedCommit = "f".repeat(40);
    ok("yq", [
      "-i",
      `.data.intentional.action_sha = "${upgradedCommit}" | .data.intentional.version = "0.6.999" | .data.intentional.minimum = "0.6.5"`,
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

  test("hold the Cargo version once per crates.io job, detect mismatches, and keep user bumps across updates", () => {
    const checkCargoSync = (workflowDoc) => {
      for (const [jobName, job] of Object.entries(workflowDoc.jobs ?? {})) {
        const steps = job.steps ?? [];
        const toolchainStep = steps.find((step) =>
          step.uses?.startsWith("dtolnay/rust-toolchain@"),
        );
        if (!toolchainStep) continue;
        assert.ok(
          toolchainStep.id,
          `${jobName}: rust-toolchain step must declare an id`,
        );
        const expectedExpr = `\${{ steps.${toolchainStep.id}.outputs.name }}`;
        const cargoSteps = steps.filter(
          (step) => step.env && "CARGO_VERSION" in step.env,
        );
        assert.ok(
          cargoSteps.length > 0,
          `${jobName}: installs rust-toolchain but no step sets CARGO_VERSION`,
        );
        for (const step of cargoSteps) {
          if (step.env.CARGO_VERSION === expectedExpr) continue;
          assert.equal(
            step.env.CARGO_VERSION,
            toolchainStep.with?.toolchain,
            `${jobName}/${step.name}: CARGO_VERSION (${step.env.CARGO_VERSION}) differs from installed toolchain (${toolchainStep.with?.toolchain})`,
          );
        }
      }
    };

    const rendered = renderIntentional();
    const cratesWorkflows = [
      ".github/workflows/build.yml",
      ".github/workflows/smoke.yml",
      ".github/workflows/publish-crates-io.yml",
    ];
    for (const file of cratesWorkflows) {
      const parsed = readYaml(join(rendered.target, file), ".");
      checkCargoSync(parsed);
      const raw = readFileSync(join(rendered.target, file), "utf8");
      const matches = [...raw.matchAll(/1\.101\.0/g)];
      assert.equal(
        matches.length,
        1,
        `${file} should mention the Cargo version exactly once`,
      );
      // Mutating a step's CARGO_VERSION to disagree with toolchain: must fail.
      const broken = structuredClone(parsed);
      const job = Object.values(broken.jobs).find((j) =>
        j.steps?.some((s) => s.env && "CARGO_VERSION" in s.env),
      );
      job.steps.find(
        (s) => s.env && "CARGO_VERSION" in s.env,
      ).env.CARGO_VERSION = "1.90.0";
      assert.throws(
        () => checkCargoSync(broken),
        /differs from installed toolchain/,
      );
    }

    // 1. An unmodified adopter advances cleanly when the template bumps data.cargo_version.
    {
      const copy = templateWithData(".");
      ok("git", ["init", "--quiet", copy]);
      ok("git", ["-C", copy, "add", "-A"]);
      ok("git", ["-C", copy, "commit", "-qm", "template"]);
      const source = `file://${copy}`;
      const adopted = renderIntentional(intentionalAnswers, {
        templateCopy: source,
      });
      ok("git", ["-C", adopted.target, "add", "-A"]);
      ok("git", ["-C", adopted.target, "commit", "-qm", "adopt"]);
      ok("yq", [
        "-i",
        '.data.cargo_version = "1.102.0"',
        join(copy, "template.yml"),
      ]);
      ok("git", ["-C", copy, "commit", "-qam", "bump template cargo pin"]);
      const updated = render(
        { release_model: intentionalModel, ...intentionalAnswers },
        {
          target: adopted.target,
          templateCopy: source,
          root: adopted.root,
          update: true,
        },
      );
      assert.equal(updated.exit, 0, JSON.stringify(updated.result));
      assert.deepEqual(updated.result.merge?.conflicted ?? [], []);
      for (const file of cratesWorkflows) {
        const content = readFileSync(join(adopted.target, file), "utf8");
        assert.doesNotMatch(content, /<<<<<<<|=======|>>>>>>>/);
        assert.match(
          content,
          /toolchain: "1\.102\.0"/,
          `${file} advanced to template pin`,
        );
        checkCargoSync(readYaml(join(adopted.target, file), "."));
      }
    }

    // 2. An adopter that sets crates_io_cargo_version keeps its pin when the template bumps data.cargo_version.
    {
      const copy = templateWithData(".");
      ok("git", ["init", "--quiet", copy]);
      ok("git", ["-C", copy, "add", "-A"]);
      ok("git", ["-C", copy, "commit", "-qm", "template"]);
      const source = `file://${copy}`;
      const customAnswers = {
        ...intentionalAnswers,
        crates_io_cargo_version: "1.100.0",
      };
      const adopted = renderIntentional(customAnswers, {
        templateCopy: source,
      });
      ok("git", ["-C", adopted.target, "add", "-A"]);
      ok("git", ["-C", adopted.target, "commit", "-qm", "adopt"]);
      ok("yq", [
        "-i",
        '.data.cargo_version = "1.102.0"',
        join(copy, "template.yml"),
      ]);
      ok("git", ["-C", copy, "commit", "-qam", "bump template cargo pin"]);
      const updated = render(
        { release_model: intentionalModel, ...customAnswers },
        {
          target: adopted.target,
          templateCopy: source,
          root: adopted.root,
          update: true,
        },
      );
      assert.equal(updated.exit, 0, JSON.stringify(updated.result));
      assert.deepEqual(updated.result.merge?.conflicted ?? [], []);
      for (const file of cratesWorkflows) {
        const content = readFileSync(join(adopted.target, file), "utf8");
        assert.doesNotMatch(content, /<<<<<<<|=======|>>>>>>>/);
        assert.match(
          content,
          /toolchain: "1\.100\.0"/,
          `${file} kept crates_io_cargo_version override`,
        );
        checkCargoSync(readYaml(join(adopted.target, file), "."));
      }
    }

    // 3. A direct Renovate bump to toolchain: survives an unrelated `toha apply --update` with no conflicts.
    {
      const copy = templateWithData(".");
      ok("git", ["init", "--quiet", copy]);
      ok("git", ["-C", copy, "add", "-A"]);
      ok("git", ["-C", copy, "commit", "-qm", "template"]);
      const source = `file://${copy}`;
      const adopted = renderIntentional(intentionalAnswers, {
        templateCopy: source,
      });
      ok("git", ["-C", adopted.target, "add", "-A"]);
      ok("git", ["-C", adopted.target, "commit", "-qm", "adopt"]);
      for (const file of cratesWorkflows) {
        const full = join(adopted.target, file);
        const bumped = readFileSync(full, "utf8").replace(
          /toolchain: "[^"]+"/,
          'toolchain: "1.102.0"',
        );
        assert.match(bumped, /toolchain: "1\.102\.0"/);
        writeFileSync(full, bumped);
      }
      ok("git", ["-C", adopted.target, "commit", "-qam", "renovate bump"]);
      const buildTemplate = join(copy, "template/.github/workflows/build.yml");
      writeFileSync(
        buildTemplate,
        `# template maintenance note\n${readFileSync(buildTemplate, "utf8")}`,
      );
      ok("git", ["-C", copy, "commit", "-qam", "unrelated template update"]);
      const updated = render(
        { release_model: intentionalModel, ...intentionalAnswers },
        {
          target: adopted.target,
          templateCopy: source,
          root: adopted.root,
          update: true,
        },
      );
      assert.equal(updated.exit, 0, JSON.stringify(updated.result));
      assert.deepEqual(updated.result.merge?.conflicted ?? [], []);
      for (const file of cratesWorkflows) {
        const content = readFileSync(join(adopted.target, file), "utf8");
        assert.doesNotMatch(content, /<<<<<<<|=======|>>>>>>>/);
        assert.match(
          content,
          /toolchain: "1\.102\.0"/,
          `${file} preserved Renovate toolchain bump`,
        );
        checkCargoSync(readYaml(join(adopted.target, file), "."));
      }
    }

    // 4. Upgrading from the previous unmarked dual-pin template (398c939 shape): unmodified adopters
    //    advance cleanly, and legacy hand-edited overrides migrate non-destructively without --force
    //    by restoring only the previous generated Cargo pin lines before `toha apply --update` with
    //    `crates_io_cargo_version`, preserving unrelated committed workflow edits and future updates.
    {
      const copy = templateWithData('.data.cargo_version = "1.90.0"');
      for (const [rel, oldBlock, newBlock] of [
        [
          "template/.github/workflows/build.yml",
          `      - id: rust-toolchain\n        name: Set up Cargo\n        if: contains(fromJSON(env.TARGETS), 'crates-io')\n        uses: dtolnay/rust-toolchain@{{ actions["rust-toolchain"] }}\n        with:\n          toolchain: {{ (crates_io_cargo_version if crates_io_cargo_version else cargo_version) | tojson }}\n      - name: Package the crates\n        # The pinned Cargo packages them, as publish-crates-io.yml does, so\n        # the crate crates.io records can match the staged one.\n        if: contains(fromJSON(env.TARGETS), 'crates-io')\n        env:{% raw %}\n          CARGO_VERSION: \${{ steps.rust-toolchain.outputs.name }}{% endraw %}`,
          `      - name: Set up Cargo {{ cargo_version }}\n        if: contains(fromJSON(env.TARGETS), 'crates-io')\n        uses: dtolnay/rust-toolchain@{{ actions["rust-toolchain"] }}\n        with:\n          toolchain: {{ cargo_version | tojson }}\n      - name: Package the crates\n        # The pinned Cargo packages them, as publish-crates-io.yml does, so\n        # the crate crates.io records can match the staged one.\n        if: contains(fromJSON(env.TARGETS), 'crates-io')\n        env:\n          CARGO_VERSION: {{ cargo_version | tojson }}`,
        ],
        [
          "template/.github/workflows/{% if has_smoke %}smoke.yml{% endif %}",
          `      - id: rust-toolchain\n        name: Set up Cargo\n        uses: dtolnay/rust-toolchain@{{ actions["rust-toolchain"] }}\n        with:\n          toolchain: {{ (crates_io_cargo_version if crates_io_cargo_version else cargo_version) | tojson }}\n      - name: Build and test the packages from their extracted crates\n        env:{% raw %}\n          CARGO_VERSION: \${{ steps.rust-toolchain.outputs.name }}`,
          `      - uses: dtolnay/rust-toolchain@{{ actions["rust-toolchain"] }}\n        with:\n          toolchain: {{ cargo_version | tojson }}\n      - name: Build and test the packages from their extracted crates\n        env:\n          CARGO_VERSION: {{ cargo_version | tojson }}{% raw %}`,
        ],
        [
          "template/.github/workflows/{% if 'crates-io' in targets %}publish-crates-io.yml{% endif %}",
          `      - id: rust-toolchain\n        name: Set up Cargo\n        uses: dtolnay/rust-toolchain@{{ actions["rust-toolchain"] }}\n        with:\n          toolchain: {{ (crates_io_cargo_version if crates_io_cargo_version else cargo_version) | tojson }}\n      - id: check\n        name: Check the crates against crates.io and the staged crates\n        env:{% raw %}\n          STAGED: \${{ inputs.staged }}\n          VERSIONS: \${{ steps.describe.outputs.versions }}\n          CARGO_VERSION: \${{ steps.rust-toolchain.outputs.name }}{% endraw %}`,
          `      - name: Set up Cargo {{ cargo_version }}\n        uses: dtolnay/rust-toolchain@{{ actions["rust-toolchain"] }}\n        with:\n          toolchain: {{ cargo_version | tojson }}\n      - id: check\n        name: Check the crates against crates.io and the staged crates\n        env:{% raw %}\n          STAGED: \${{ inputs.staged }}\n          VERSIONS: \${{ steps.describe.outputs.versions }}{% endraw %}\n          CARGO_VERSION: {{ cargo_version | tojson }}`,
        ],
      ]) {
        const full = join(copy, rel);
        const before = readFileSync(full, "utf8");
        assert.ok(before.includes(oldBlock), `matched block in ${rel}`);
        writeFileSync(full, before.replace(oldBlock, newBlock));
      }
      const pubFull = join(
        copy,
        "template/.github/workflows/{% if 'crates-io' in targets %}publish-crates-io.yml{% endif %}",
      );
      writeFileSync(
        pubFull,
        readFileSync(pubFull, "utf8").replace(
          "CARGO_VERSION: ${{ steps.rust-toolchain.outputs.name }}{% endraw %}",
          "{% endraw %}CARGO_VERSION: {{ cargo_version | tojson }}",
        ),
      );
      ok("git", ["init", "--quiet", copy]);
      ok("git", ["-C", copy, "add", "-A"]);
      ok("git", ["-C", copy, "commit", "-qm", "legacy unmarked 1.90.0"]);
      const source = `file://${copy}`;

      const cleanAdopter = renderIntentional(intentionalAnswers, {
        templateCopy: source,
      });
      ok("git", ["-C", cleanAdopter.target, "add", "-A"]);
      ok("git", ["-C", cleanAdopter.target, "commit", "-qm", "adopt legacy"]);

      const overrideAdopter = renderIntentional(intentionalAnswers, {
        templateCopy: source,
      });
      ok("git", ["-C", overrideAdopter.target, "add", "-A"]);
      ok("git", [
        "-C",
        overrideAdopter.target,
        "commit",
        "-qm",
        "adopt legacy",
      ]);
      const unrelatedEdit = "# repository-specific build workflow note\n";
      for (const file of cratesWorkflows) {
        const full = join(overrideAdopter.target, file);
        let edited = readFileSync(full, "utf8").replaceAll("1.90.0", "1.100.0");
        if (file === ".github/workflows/build.yml") {
          edited = `${unrelatedEdit}${edited}`;
        }
        writeFileSync(full, edited);
      }
      ok("git", [
        "-C",
        overrideAdopter.target,
        "commit",
        "-qam",
        "legacy manual 1.100.0 override and unrelated build.yml edit",
      ]);

      // Advance template to current HEAD.
      for (const entry of readdirSync(copy)) {
        if (entry === ".git") continue;
        ok("rm", ["-rf", join(copy, entry)]);
      }
      cpSync(template, copy, { recursive: true });
      ok("git", ["-C", copy, "add", "-A"]);
      ok("git", ["-C", copy, "commit", "-qm", "upgrade to current template"]);

      // Unmodified legacy adopter upgrades cleanly to 1.101.0 with zero conflicts.
      const cleanUpgraded = render(
        { release_model: intentionalModel, ...intentionalAnswers },
        {
          target: cleanAdopter.target,
          templateCopy: source,
          root: cleanAdopter.root,
          update: true,
        },
      );
      assert.equal(cleanUpgraded.exit, 0, JSON.stringify(cleanUpgraded.result));
      assert.deepEqual(cleanUpgraded.result.merge?.conflicted ?? [], []);
      for (const file of cratesWorkflows) {
        const content = readFileSync(join(cleanAdopter.target, file), "utf8");
        assert.doesNotMatch(content, /<<<<<<<|=======|>>>>>>>/);
        assert.match(content, /toolchain: "1\.101\.0"/);
        checkCargoSync(readYaml(join(cleanAdopter.target, file), "."));
      }

      // Legacy manual override adopter migrates non-destructively: restore only the previously
      // generated Cargo pin lines, commit, then run `toha apply --update` with
      // `crates_io_cargo_version: "1.100.0"` (without --force).
      for (const file of cratesWorkflows) {
        const full = join(overrideAdopter.target, file);
        const restored = readFileSync(full, "utf8")
          .replaceAll('toolchain: "1.100.0"', 'toolchain: "1.90.0"')
          .replaceAll('CARGO_VERSION: "1.100.0"', 'CARGO_VERSION: "1.90.0"')
          .replaceAll("Set up Cargo 1.100.0", "Set up Cargo 1.90.0");
        writeFileSync(full, restored);
      }
      ok("git", [
        "-C",
        overrideAdopter.target,
        "commit",
        "-qam",
        "restore generated Cargo pin lines before template update",
      ]);
      const migrated = render(
        {
          release_model: intentionalModel,
          ...intentionalAnswers,
          crates_io_cargo_version: "1.100.0",
        },
        {
          target: overrideAdopter.target,
          templateCopy: source,
          root: overrideAdopter.root,
          update: true,
        },
      );
      assert.equal(migrated.exit, 0, JSON.stringify(migrated.result));
      assert.deepEqual(migrated.result.merge?.conflicted ?? [], []);
      for (const file of cratesWorkflows) {
        const content = readFileSync(
          join(overrideAdopter.target, file),
          "utf8",
        );
        assert.doesNotMatch(content, /<<<<<<<|=======|>>>>>>>/);
        assert.match(content, /toolchain: "1\.100\.0"/);
        if (file === ".github/workflows/build.yml") {
          assert.ok(
            content.startsWith(unrelatedEdit),
            "unrelated committed build.yml edit must survive non-destructive migration",
          );
        }
        checkCargoSync(readYaml(join(overrideAdopter.target, file), "."));
      }
      // Once migrated to crates_io_cargo_version, subsequent template pin bumps apply with zero conflicts
      // while preserving both the custom Cargo pin and the unrelated workflow edit.
      ok("git", ["-C", overrideAdopter.target, "add", "-A"]);
      ok("git", [
        "-C",
        overrideAdopter.target,
        "commit",
        "-qm",
        "migrated override",
      ]);
      ok("yq", [
        "-i",
        '.data.cargo_version = "1.102.0"',
        join(copy, "template.yml"),
      ]);
      ok("git", ["-C", copy, "commit", "-qam", "bump template to 1.102.0"]);
      const subsequent = render(
        {
          release_model: intentionalModel,
          ...intentionalAnswers,
          crates_io_cargo_version: "1.100.0",
        },
        {
          target: overrideAdopter.target,
          templateCopy: source,
          root: overrideAdopter.root,
          update: true,
        },
      );
      assert.equal(subsequent.exit, 0, JSON.stringify(subsequent.result));
      assert.deepEqual(subsequent.result.merge?.conflicted ?? [], []);
      for (const file of cratesWorkflows) {
        const content = readFileSync(
          join(overrideAdopter.target, file),
          "utf8",
        );
        assert.doesNotMatch(content, /<<<<<<<|=======|>>>>>>>/);
        assert.match(content, /toolchain: "1\.100\.0"/);
        if (file === ".github/workflows/build.yml") {
          assert.ok(
            content.startsWith(unrelatedEdit),
            "unrelated committed build.yml edit must survive later template pin bumps",
          );
        }
        checkCargoSync(readYaml(join(overrideAdopter.target, file), "."));
      }
    }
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

// Intentional's answers with every publish target, the announcement, two
// hooks and the release pull request route's stricter path: every workflow
// and job the template renders.
const everyWorkflowAnswers = {
  ...intentionalAnswers,
  targets: everyStandaloneTarget,
  ...pypiNugetAnswers,
  ...ghcrAnswers,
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
  semver:
    /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(\.(0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*)?(\+[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?$/,
};
const pinsIn = (data) =>
  [
    [["intentional", "action_sha"], "commit"],
    [["intentional", "version"], "version"],
    [["yq", "version"], "version"],
    [["toha", "version"], "version"],
    [["cargo_version"], "version"],
    [["node_version"], "version"],
    [["npm_version"], "version"],
    [["pnpm_version"], "version"],
    [["verdaccio_version"], "version"],
    [["python_version"], "version"],
    [["dotnet_version"], "version"],
    [["scoop", "commit"], "commit"],
    ...Object.keys(data.yq.sha256).map((platform) => [
      ["yq", "sha256", platform],
      "digest",
    ]),
    ...Object.keys(data.toha.sha256).map((platform) => [
      ["toha", "sha256", platform],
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
  "github_hosted_linux_runners[]",
  "intentional.line",
  "intentional.minimum",
  "intentional.repository",
  "linux_arm64_smoke_runners[]",
  "linux_x64_smoke_runners[]",
  "toha.repository",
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
    "build.yml",
    "publish-crates-io.yml",
    "publish-devcontainer-feature.yml",
    "publish-ghcr.yml",
    "publish-github-action-major-tag.yml",
    "publish-github-release.yml",
    "publish-homebrew.yml",
    "publish-linux-packages.yml",
    "publish-npm.yml",
    "publish-nuget.yml",
    "publish-pypi.yml",
    "rehearse.yml",
    "release-contents.yml",
    "release.yml",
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
      named: {
        "release.yml publish-homebrew": ["FORMULAE_PUBLISH_KEY"],
        "release.yml publish-scoop": ["SCOOP_PUBLISH_KEY"],
        "release.yml publish-winget": ["WINGET_PUBLISH_TOKEN"],
        "release.yml publish-chocolatey": ["CHOCOLATEY_API_KEY"],
        "release.yml publish-linux-packages": ["LINUX_PUBLISHER_KEY"],
        "release.yml hook-product-page": ["DOCS_PUBLISHER_KEY"],
        "release.yml announce": ["INTENTIONAL_ANNOUNCEMENT_SECRET"],
      },
    });
  });

  test("move destination secrets out of release.yml and into promote.yml on the service approval path", () => {
    const rendered = renderIntentional({
      ...everyWorkflowAnswers,
      approval: true,
      approval_path: "service",
    });
    assert.deepEqual(secretsPassed(rendered), {
      inherit: [],
      named: {
        "promote.yml publish-homebrew": ["FORMULAE_PUBLISH_KEY"],
        "promote.yml publish-scoop": ["SCOOP_PUBLISH_KEY"],
        "promote.yml publish-winget": ["WINGET_PUBLISH_TOKEN"],
        "promote.yml publish-chocolatey": ["CHOCOLATEY_API_KEY"],
        "promote.yml publish-linux-packages": ["LINUX_PUBLISHER_KEY"],
        "promote.yml hook-product-page": ["DOCS_PUBLISHER_KEY"],
        "promote.yml announce": ["INTENTIONAL_ANNOUNCEMENT_SECRET"],
      },
    });
  });

  for (const path of [null, "github-environment", "service"]) {
    test(`pass only the environment token to each Worker deployment with ${path ?? "no"} approval`, () => {
      const rendered = renderIntentional({
        targets: [],
        announce: false,
        deploy_target: "cloudflare-worker",
        cloudflare_worker_verify: "./verify",
        approval: path !== null,
        ...(path && { approval_path: path }),
      });
      const production = path === "service" ? "promote.yml" : "release.yml";
      assert.deepEqual(secretsPassed(rendered), {
        inherit: [],
        named: {
          "release.yml deploy-staging": ["CLOUDFLARE_API_TOKEN"],
          [`${production} deploy-production`]: ["CLOUDFLARE_API_TOKEN"],
        },
      });
      actionlint(rendered.target);
      editYaml(
        rendered,
        `.github/workflows/${production}`,
        "del(.jobs.deploy-production.secrets)",
      );
      assert.throws(
        () => actionlint(rendered.target),
        /secret "CLOUDFLARE_API_TOKEN" is required/,
      );
    });
  }

  test("are passed by name to Homebrew, Scoop, WinGet, Chocolatey, Linux packages and the announcement", () => {
    assert.deepEqual(
      secretsPassed(
        renderIntentional({
          ...intentionalAnswers,
          targets: everyStandaloneTarget,
          ...pypiNugetAnswers,
          ...ghcrAnswers,
        }),
      ),
      {
        inherit: [],
        named: {
          "release.yml publish-homebrew": ["FORMULAE_PUBLISH_KEY"],
          "release.yml publish-scoop": ["SCOOP_PUBLISH_KEY"],
          "release.yml publish-winget": ["WINGET_PUBLISH_TOKEN"],
          "release.yml publish-chocolatey": ["CHOCOLATEY_API_KEY"],
          "release.yml publish-linux-packages": ["LINUX_PUBLISHER_KEY"],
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

// The SHA-256 of each file of the template, by its path in the template's
// folder, over its path and content: what the jobs above can run, since
// every action, script and workflow they use is one of these files. A
// change to any of them fails the test below until the new content is read
// and its digest updated here. template.yml's is taken without its declared
// version and pins, so a release bump or new first value for the recorded
// CLI changes none of them.
const reviewedTemplate = {
  "schemas/release-model.schema.yml":
    "5ef49342928b00d330300aa556e4eb23203df1b4c431dbfa8e1844ddcee057a0",
  "template.yml":
    "6b859dfe170170c67b0fd1be7b4be4d7a79ba4ec3c8b300225441ed4a4347919",
  "template/.github/actions/intentional-release/branch-refs.sh":
    "e70099ef6aa845719cf3107ec1011179c41e1241ea0a46afa46072bfad53070b",
  "template/.github/actions/intentional-release/builds/collect.sh":
    "a77f67e2316261a1b0c1f1f54f427661a50715ac36f4280e057b09fc60b87c83",
  "template/.github/actions/intentional-release/builds/extract.sh":
    "4cf43607319fc3c41011772b570b587a8db97df8572e0c136beb86f34ec1238c",
  "template/.github/actions/intentional-release/builds/version.sh":
    "017a1e06305cf60eed54331d68894650daab0db661b6d4b302804ee79f5f567c",
  "template/.github/actions/intentional-release/builds/{% if 'chocolatey' in targets %}chocolatey.py{% endif %}":
    "23bd47b5f4366d6b7c90c47427db3391c6eef0fa4b16cb19ad35bb1a76c390cd",
  "template/.github/actions/intentional-release/builds/{% if 'devcontainer-feature' in targets %}stage-devcontainer-feature.sh{% endif %}":
    "5fd0360f0455650c6089557acbb28d625a387dd16aef261283c4ce844a426fb2",
  "template/.github/actions/intentional-release/builds/{% if 'ghcr' in targets %}stage-image.sh{% endif %}":
    "ed79c084e24d1c9c2d926570c23beda3ce71a48ddbe8ffbcd8316d1a3073bb0a",
  "template/.github/actions/intentional-release/builds/{% if 'npm' in targets %}check-npm.mjs{% endif %}":
    "fd803bfa0670eba9f15b6be1178096eaef27269cde88f5ef224e3aa285fe79a9",
  "template/.github/actions/intentional-release/builds/{% if 'nuget' in targets %}nuget.py{% endif %}":
    "fc8ae496492dac043bd5040e816b3f4c0249096d1b147c4696f3ae3b7c25b6ba",
  "template/.github/actions/intentional-release/builds/{% if 'pypi' in targets %}pypi.py{% endif %}":
    "5eba264e9931fd970b5a17059fd57a499e38bbb1d8f74b392ea8e486c7c7863e",
  "template/.github/actions/intentional-release/builds/{% if 'scoop' in targets %}scoop.py{% endif %}":
    "ee16f99273ffca07a900103d85e340484b36135fb5f34b29eb47e6516664a4cb",
  "template/.github/actions/intentional-release/builds/{% if 'winget' in targets %}winget.py{% endif %}":
    "4ff4f8964ad68d7d53e5bf2c3448e1464be469ef72503e23632c99a4de680e36",
  "template/.github/actions/intentional-release/builds/{% if is_github_pages_deploy %}github-pages.sh{% endif %}":
    "f261d7e6bfa90cee4ee5bc54ed051b2dde0f3140d4e48399f161ecfbfea87af4",
  "template/.github/actions/intentional-release/builds/{% if npm_handoff %}npm-directory.sh{% endif %}":
    "f752e9f86dbceec00af515694a1bfa41d0189d0d525abd61ac2118b7b0598a1f",
  "template/.github/actions/intentional-release/builds/{% if npm_package_listing %}npm-packages.jq{% endif %}":
    "f62083bc020795e205bdf47c1a5174ebc7738e33aa5c2992f0b4773d97348c56",
  "template/.github/actions/intentional-release/cut/action.yml":
    "d571ce9582a26381334eb834568e23b769b7ce1ce20cf2f0d7c91f176f9a614c",
  "template/.github/actions/intentional-release/cut/cut.sh":
    "feeecbbb242632e15b392547b16a2dee63b1c9f828b02ebd683ab361e786d41c",
  "template/.github/actions/intentional-release/cut/hooks.sh":
    "c5d6a6daabb2c71faf20be640158ebec17970641d7f0b7639b69d7e310ad9e15",
  "template/.github/actions/intentional-release/cut/release-contents.sh":
    "4502c6e043452765ba2f92a091d106bf38e1154109d817efe63e5be4d94932eb",
  "template/.github/actions/intentional-release/describe/action.yml":
    "650b707b6df58849b1db3b6854da703a2da1b1feca4a6a2e4edb22b4fa3074ff",
  "template/.github/actions/intentional-release/describe/describe.sh":
    "779e77bcccbd2b3b162cfc71266b93320e1f0d181d95409e4343ce0d270c541e",
  "template/.github/actions/intentional-release/download/smoke-homebrew.sh":
    "cb513b4a035cb4bc0242276b96f3ecca87038c3f3a72c4cf4592990c5f6c1470",
  "template/.github/actions/intentional-release/download/{% if 'chocolatey' in targets %}smoke-chocolatey.ps1{% endif %}":
    "c6b5ccc1c1e9b82c4ebba4785fa8ab94cf1b0e60042f1d1b1798bdc690f3fa00",
  "template/.github/actions/intentional-release/download/{% if 'crates-io' in targets %}smoke-crates.sh{% endif %}":
    "2a62dcce3e97b30677309676fec8314c9b6843f030af856273eca1fbd91eab17",
  "template/.github/actions/intentional-release/download/{% if 'npm' in targets %}smoke-npm.mjs{% endif %}":
    "efbba198d7a18fc545030cee905c0bb557bcd4b4bd001a8e98f68bb42d9e1dbe",
  "template/.github/actions/intentional-release/download/{% if 'npm' in targets %}smoke-npm.sh{% endif %}":
    "1d54d920612d9d709853eaf9d117636ad39f62e5e7d2ffdacd52287ceffb77d7",
  "template/.github/actions/intentional-release/download/{% if 'nuget' in targets %}smoke-nuget.py{% endif %}":
    "bd99aaa3d1defb83244a6adc75f5b6743a0619082011dd5c8460170962a1a5d8",
  "template/.github/actions/intentional-release/download/{% if 'pypi' in targets %}smoke-pypi.py{% endif %}":
    "ab96dbaff531099fdc6b2e14fbebb1943fe896106a2d2d6cc6eb46914611598c",
  "template/.github/actions/intentional-release/download/{% if 'scoop' in targets %}smoke-scoop.ps1{% endif %}":
    "2a6d10f8936164e897425bca0dff0412884c7657a6167955d979a479b7aef481",
  "template/.github/actions/intentional-release/download/{% if 'winget' in targets %}smoke-winget.ps1{% endif %}":
    "11980a78986c8b2db71174df27cb62aac204aaa1330a3f2d34d0503c187f3e83",
  "template/.github/actions/intentional-release/download/{% if 'winget' in targets %}smoke-winget.py{% endif %}":
    "530c13ea5c4e1a28c6faea2398acc47e76394c0bf174fd2526611a3799bd3c5d",
  "template/.github/actions/intentional-release/install/action.yml":
    "51d1c7dd13caf1c385d344f14148835ba7107190e7fe2e4d3ad04cfcbf0c5ec2",
  "template/.github/actions/intentional-release/install/check-pin.sh":
    "2001317c5e1cb3cccb1e248028e87dd668249fef0e0c2567756bc76cca29296f",
  "template/.github/actions/intentional-release/linux-packages/{% if 'linux-packages' in targets %}arch.Dockerfile{% endif %}":
    "1c7bbe60f97f11e77115a73c3f8f3c3d500b77e2c510d9300aa8469ad29ab770",
  "template/.github/actions/intentional-release/linux-packages/{% if 'linux-packages' in targets %}aur.sh{% endif %}":
    "d6729142cb2da05763b5b80801a6f4defe8a743752b5de72bdd0f5e3a05b1310",
  "template/.github/actions/intentional-release/linux-packages/{% if 'linux-packages' in targets %}debian.Dockerfile{% endif %}":
    "262291853902404720413834b73d06b56b4377bcabdf3fe1cacf99bce735f16e",
  "template/.github/actions/intentional-release/linux-packages/{% if 'linux-packages' in targets %}download-in-system.sh{% endif %}":
    "6187df127cadbe7841632f58043590a12d9a2869f2dcdb7650bfdc1a6d602628",
  "template/.github/actions/intentional-release/linux-packages/{% if 'linux-packages' in targets %}fedora.Dockerfile{% endif %}":
    "5bbca0cea9b0d5fab078a15f363e0653f77311e97f06cd095d1b45bd3dd1c370",
  "template/.github/actions/intentional-release/linux-packages/{% if 'linux-packages' in targets %}install-in-system.sh{% endif %}":
    "8f9e1299c1fca942e962fbc41d8ad58d39b5bbe952af32ba87b16272665df9e0",
  "template/.github/actions/intentional-release/linux-packages/{% if 'linux-packages' in targets %}install.sh{% endif %}":
    "0fcb7a09b680af0d71a02dc95632ed9d2514a7d4d407a1a844ce7dfe77509cf6",
  "template/.github/actions/intentional-release/linux-packages/{% if 'linux-packages' in targets %}package.sh{% endif %}":
    "0456f74049522495151fd48297e0a05433e7859b32b169eceedd2f26bc61aeb9",
  "template/.github/actions/intentional-release/linux-packages/{% if 'linux-packages' in targets %}plan.sh{% endif %}":
    "4fa89e801ccd5be4db9f0aaf08d9f5607655884c2df3542f81475b83a58f4898",
  "template/.github/actions/intentional-release/linux-packages/{% if 'linux-packages' in targets %}repository.sh{% endif %}":
    "886e2337a6f422132e32a7723826447166e23c31168c7992b26344ec17f50889",
  "template/.github/actions/intentional-release/linux-packages/{% if 'linux-packages' in targets %}served-aur.sh{% endif %}":
    "7e02828b81d8e3db935829d876c3638e851567b26bdb173aff5425d0e0a327d5",
  "template/.github/actions/intentional-release/linux-packages/{% if 'linux-packages' in targets %}system.sh{% endif %}":
    "dbd94e4e2374264201f1973d38cd9fabd60912aa6f88db2be94cc6661e2216ae",
  "template/.github/actions/intentional-release/linux-packages/{% if 'linux-packages' in targets %}wait.sh{% endif %}":
    "572bb04da5175cf4e72f72071fb10cdd77b5695d1e689218eb2a862dfecc8994",
  "template/.github/actions/intentional-release/publish/download.sh":
    "d1997e4e0e5d45c66bb3f7168af73eeb4b2323008287b4af2025fbbfc3663501",
  "template/.github/actions/intentional-release/publish/{% if 'chocolatey' in targets %}chocolatey.ps1{% endif %}":
    "8400da791d0f93f5294d1aabc732ca3bcbeef1edf5659282ce6ea337c55a4eba",
  "template/.github/actions/intentional-release/publish/{% if 'chocolatey' in targets %}chocolatey.py{% endif %}":
    "5a333d92a518515e5493fac22236b97dc70ce2547c9b3c8df78346fce9338b62",
  "template/.github/actions/intentional-release/publish/{% if 'crates-io' in targets %}cargo-config.sh{% endif %}":
    "8324bcbc667fcda654ae2975437e8eb1bee75d05e11926f4cef86056985dbfc6",
  "template/.github/actions/intentional-release/publish/{% if 'crates-io' in targets %}crates.sh{% endif %}":
    "04c61626171ebc26d6cc3e803d19eeee283c1e6230dd8601cd09f5f9b18c65cb",
  "template/.github/actions/intentional-release/publish/{% if 'devcontainer-feature' in targets %}devcontainer-feature.sh{% endif %}":
    "cfff7c43d00009b24e63c54a06932e27dbf9603c6949c3e2c7e3fa9b8c097d5f",
  "template/.github/actions/intentional-release/publish/{% if 'ghcr' in targets %}ghcr.sh{% endif %}":
    "d794fe0bbe90a564f4aabe142b8e3206f4cfa2b28376a87b8c78fcb2d31f1f14",
  "template/.github/actions/intentional-release/publish/{% if 'homebrew' in targets or 'scoop' in targets or 'github-action-major-tag' in targets or 'ghcr' in targets or 'devcontainer-feature' in targets %}newer-release.sh{% endif %}":
    "b78231d4b2f9bfe9417f4c061e8b68850aa51f8c8a3f9e654dd89cfeb10fb56c",
  "template/.github/actions/intentional-release/publish/{% if 'npm' in targets %}npm.sh{% endif %}":
    "17222a7f116d40fb5fe4fc4fafe5c88a67280cfe818e53402c3a5d66348c7d77",
  "template/.github/actions/intentional-release/publish/{% if 'npm' in targets or 'crates-io' in targets or 'pypi' in targets or 'nuget' in targets %}registry-wait.sh{% endif %}":
    "c72cc33eb914a32a2de238d950f9e9666d2a4be2ac3a60ec4b95dc5c57bca45c",
  "template/.github/actions/intentional-release/publish/{% if 'nuget' in targets %}nuget.sh{% endif %}":
    "679406f9698443fd7c83f6469b174fed5d3d7b4f07518d9c73391e365a3fa35b",
  "template/.github/actions/intentional-release/publish/{% if 'pypi' in targets %}pypi.sh{% endif %}":
    "f1a2ee6a8d548302293005f7c11a04499de235f96193b139919f6a71874eae0b",
  "template/.github/actions/intentional-release/publish/{% if 'scoop' in targets and scoop_pull_request %}scoop-pull-request.sh{% endif %}":
    "3387aebc5c54b935acf6fd22757cc5c6d9594fddc0d13de5f6e43394544c1b8a",
  "template/.github/actions/intentional-release/publish/{% if 'winget' in targets %}winget.sh{% endif %}":
    "2406a67bb7e0262ae44ea6c2d95aea332b78e8385616d4f180b9a20259b911bc",
  "template/.github/actions/intentional-release/publish/{% if homebrew_pull_request %}homebrew-pull-request.sh{% endif %}":
    "f078cea87fe8f1f1c026de9fa8d849c7bc1c0a132ae6498cf2d9ab4236feecb9",
  "template/.github/actions/intentional-release/release-targets.jq":
    "4cc7d17517e940f6aa8ce79acf8c4341ccb05e483abb951fa54a6891c8999f58",
  "template/.github/actions/intentional-release/release/claim.sh":
    "d07e1ba4a99e0fbb47bc31319ab3e90837777815d72df4f1e110fd20cef3bc4d",
  "template/.github/actions/intentional-release/release/end.sh":
    "56c41324ee7440cc863399ca84be47c0b0cdb3a8bf36518743029b7f58963b2d",
  "template/.github/actions/intentional-release/release/refs.sh":
    "c1725bf932e5b95136738faa2beecbba49f1430afd8f1d8303edee11cc02429e",
  "template/.github/actions/intentional-release/release/{% if approval and approval_path == 'github-environment' %}check-environment.sh{% endif %}":
    "473dd81096d75d844ef6a300fd46ba1d378a7a8c63691bdf0505f5fc88846b50",
  "template/.github/actions/intentional-release/service.mjs":
    "69039f3b534a59d10c079f6a07bed70a90a0a499ce60ab2dc34fba6ff7bdd37e",
  "template/.github/actions/intentional-release/stage/action.yml":
    "9d0f052489b52ec79953b047dcef1328651d2a2ff1a2c3492dd4016b10c8e955",
  "template/.github/actions/intentional-release/stage/index.mjs":
    "336a2e4cdec0efda6424f6147fc07439a66b9a967d25d92a71d0da36fc913c35",
  "template/.github/actions/intentional-release/staged/check-draft.sh":
    "cf9ed3555c5fd1c242c9064badd231a73b0bb3ede89c19c99cf7e988dd256904",
  "template/.github/actions/intentional-release/staged/check-files.sh":
    "7456e379febc0b3f9c540880c454b4db3c7e73a79d9360233c45114b647bf9d1",
  "template/.github/actions/intentional-release/staged/publish-notes.sh":
    "c45272276648fef149c434ceb7545cc1e17ff2c5d818dc56efa151fae79b95ce",
  "template/.github/actions/intentional-release/standalone-refs.sh":
    "489b59184bacc63e4cc1884a72853d8494b13b42f5216479ac72bddf4244b5c6",
  "template/.github/actions/intentional-release/start/start.sh":
    "8b51183e505c8393a8e8f9183380cd0dab67b7610b51a63c32ce63d8e9858ed9",
  "template/.github/actions/intentional-release/{% if ('github-release' in targets and github_release_archives) or 'chocolatey' in targets %}windows-imports{% endif %}/action.yml":
    "4d9e8e7b11c41575207f25e72a959300bf92d305c0166bb743656fb32230b0a2",
  "template/.github/actions/intentional-release/{% if ('github-release' in targets and github_release_archives) or 'chocolatey' in targets %}windows-imports{% endif %}/index.mjs":
    "40d51a81ce87168ca15a4c88adc4a32bb32da92fdfcc3cc935b0192aefe7d444",
  "template/.github/actions/intentional-release/{% if 'npm' in targets %}npm-packages.mjs{% endif %}":
    "230ea5ef3bf42b88ad76c663a5103b73a055f767c52ac3b827b83eecf2dd8048",
  "template/.github/actions/intentional-release/{% if has_deploy and infra_gate %}infra{% endif %}/begin-apply.sh":
    "6416fae55c50ea86a61c876bb4c7f044fdb5c93a50ea44efe4fe6944853bc648",
  "template/.github/actions/intentional-release/{% if has_deploy and infra_gate %}infra{% endif %}/check-applied.sh":
    "8fb9d01b792c4c673ee1ba9b694c813066958682e954ff95c80377e0e0ba59d0",
  "template/.github/actions/intentional-release/{% if has_deploy and infra_gate %}infra{% endif %}/check-in-flight.sh":
    "873e910420b441f26f8e7554d0f19bf67157eba7fc1ebe012fbd1b41340fab16",
  "template/.github/actions/intentional-release/{% if has_deploy and infra_gate %}infra{% endif %}/common.sh":
    "7ba492a4e33f1f2f43494c3a5711785d5a4ac6f7f7bd46469af9a15216c248c3",
  "template/.github/actions/intentional-release/{% if has_deploy and infra_gate %}infra{% endif %}/record-applied.sh":
    "318104b4ac1b78d14205dea833892b08c100a9f3ec95528fc99c8879c0e5bc75",
  "template/.github/actions/intentional-release/{% if has_deploy and infra_gate %}infra{% endif %}/resume-stalled.sh":
    "8049c52d50d27f034b998f09b50fbfd7763643d23c5af74fd661024c04b3c869",
  "template/.github/actions/intentional/action.yml":
    "32a32a0623c677cad0be981af7fa760dd0610b9de74c226879ee62a3f3a59368",
  "template/.github/intentional/plan.json":
    "2ec3ece26768943511e291aae0415cad33c91a4a0180384e8b3d566baa756b5e",
  "template/.github/intentional/renovate.json":
    "e936af671b53e62abd87d74606d1d0ecdf559df9f3a17101e48882ee101b5a69",
  "template/.github/intentional/{% if is_cloudflare_deploy %}wrangler{% endif %}/build.mjs":
    "b8f35ccba87162ef0eb160956d04a9fe8901ac07b5350718cd8b9075fab5b228",
  "template/.github/intentional/{% if is_cloudflare_deploy %}wrangler{% endif %}/check.mjs":
    "f9c6afbb6efb4d659b9a5ec7e26d5e596e3da34bac271b723ff47fc08de442ce",
  "template/.github/intentional/{% if is_cloudflare_deploy %}wrangler{% endif %}/deploy.mjs":
    "6f38e8521b373be8c594b3ff6b0c482b1d170e6c87bfc8f9bc62f606c24911ec",
  "template/.github/intentional/{% if is_cloudflare_deploy %}wrangler{% endif %}/install.sh":
    "af897613a439db1716be947bfbd83eaa1979942c5de17c2733b1dc60dbc543c5",
  "template/.github/intentional/{% if is_cloudflare_deploy %}wrangler{% endif %}/package-lock.json":
    "fe4b36a0a86c7bf1e4bbf1761cd5242a540e62e9ce6ade2571b949850450a59e",
  "template/.github/intentional/{% if is_cloudflare_deploy %}wrangler{% endif %}/package.json":
    "2b65a209d9db6a141632b80dbe82a51ac2be63bf64fd86cc24a13f246a5f8f33",
  "template/.github/workflows/abandon.yml":
    "0cb6abc6e5953d4b2926b1ad4fcccf08a153e0557c084de81bafd20fa0fc9e92",
  "template/.github/workflows/build.yml":
    "bc7a4289835e9404dc803b4aaaf85f94796c9369895939b3221f2b39e4e8507c",
  "template/.github/workflows/release.yml":
    "b1ca50869d493815ef06d1331857552c992a5f0a061606170e968f0e384b3b1c",
  "template/.github/workflows/version.yml":
    "00b14e0357de95356655bca9d9ca810e30ab539cbeeef31ac67313dd5fd64d24",
  "template/.github/workflows/{% if 'chocolatey' in targets %}publish-chocolatey.yml{% endif %}":
    "a756616ee65fe524a836c7bba36449401ac16f210056a8a0a0e771d6c908bf80",
  "template/.github/workflows/{% if 'crates-io' in targets %}cargo-config.yml{% endif %}":
    "db58a3cbd285bad5fb592c44f4dd4c7fc13d1158ad62f06abe4f95b8403bce6d",
  "template/.github/workflows/{% if 'crates-io' in targets %}publish-crates-io.yml{% endif %}":
    "a5e98223be870a36651b16035ac4014f2904f130a3d348ac5f18a2ff8664e080",
  "template/.github/workflows/{% if 'devcontainer-feature' in targets %}publish-devcontainer-feature.yml{% endif %}":
    "c0f5f3633856688c162feb97b2bda63ef4bb97978ba1af65d80f43b8e57c157e",
  "template/.github/workflows/{% if 'ghcr' in targets %}publish-ghcr.yml{% endif %}":
    "9bd7fa5e8a79108c73cc767ce11f488096b0eb7cc4d047731fcac5f3264d2228",
  "template/.github/workflows/{% if 'github-action-major-tag' in targets %}publish-github-action-major-tag.yml{% endif %}":
    "7cea6ad24a530d44477874839373ccebd890d340e17cc000de7fc66e222164be",
  "template/.github/workflows/{% if 'github-release' in targets %}publish-github-release.yml{% endif %}":
    "daf848bf695fdb2bd76eb9bab7bf6c8c3a555c330a38d5a9cc03095c858be319",
  "template/.github/workflows/{% if 'github-release' in targets and github_release_rehearse %}rehearse.yml{% endif %}":
    "edd5f09f4cb6276e910463fe79282cf921481eca385782833685e561a5ace410",
  "template/.github/workflows/{% if 'homebrew' in targets %}publish-homebrew.yml{% endif %}":
    "80b669e11ed55d03bd8a7db45509c0ff70a08f50de5aadfa90160b0bb9944aa8",
  "template/.github/workflows/{% if 'linux-packages' in targets %}publish-linux-packages.yml{% endif %}":
    "f7f50f39b93ebf903ca90f31d6edfbd497b1e9c617a9f410970b1e20f1777b52",
  "template/.github/workflows/{% if 'npm' in targets %}publish-npm.yml{% endif %}":
    "7cca89ec0dced081b6045cb1ca6ee70b3823730476c5a9031f59f61ef75c849e",
  "template/.github/workflows/{% if 'nuget' in targets %}publish-nuget.yml{% endif %}":
    "8a698f4184365357a73ecac66ae38178a3b52f81abfb250bc83ee5687de55b2a",
  "template/.github/workflows/{% if 'pypi' in targets %}publish-pypi.yml{% endif %}":
    "c8aa8daa9500c4be4d93046f9548711cfe0f5fadc73763caa2a439f5898c026a",
  "template/.github/workflows/{% if 'scoop' in targets %}publish-scoop.yml{% endif %}":
    "ead04a1cf6646d9fee892d6d76d3853729c0a2f51e3a7829888f7308937a2829",
  "template/.github/workflows/{% if 'winget' in targets %}publish-winget.yml{% endif %}":
    "a8045699c4bc498eb9175388cf7d99606832bccd6893c9ced4a67392f22c2908",
  "template/.github/workflows/{% if announce %}announce.yml{% endif %}":
    "dba3a71ffd048f897d9ae232734c241ba07d5d3f7b0c4e63c7dc1bed2141638c",
  "template/.github/workflows/{% if approval and approval_path == 'service' %}promote.yml{% endif %}":
    "123d62bcc2e929253b4d5b638b91a271a7dfb6a8a224ca69b6d62458c40e41f0",
  "template/.github/workflows/{% if has_smoke %}smoke.yml{% endif %}":
    "537ebcae4ba0bec94554e58859182fab66ab802b24f01e1a0b0630ba129e4dfa",
  "template/.github/workflows/{% if is_cloudflare_deploy %}deploy-cloudflare-worker.yml{% endif %}":
    "8e46919dc314cd1762667a399b665ae3f8da1d4e29c3072d8fb750756e2b5d8a",
  "template/.github/workflows/{% if is_github_pages_deploy %}deploy-github-pages.yml{% endif %}":
    "f2703607885a45672cab4c7f06155e5843c4116037aab7e63e67c8298c009d99",
  "template/.github/workflows/{% if release_contents_check %}release-contents.yml{% endif %}":
    "39276ad84f2711fe99022bf9b1b95930707f49aebc533ee65e9ba39456b666cc",
  "template/.github/actions/intentional-release/builds/{% if signs_windows %}check-signatures.ps1{% endif %}":
    "1455fd5160d0a024730030c19dfed545fd0537422519da7de0f802eb63c6825b",
  "template/.github/actions/intentional-release/builds/{% if signs_windows %}windows-signing.py{% endif %}":
    "5c96796b1de9ac48c3354224b384c8eebbe1ab6a2689da51f6105597fae1ee6a",
  "template/.github/actions/intentional-release/{% if otel_tracing %}otel{% endif %}/action.yml":
    "3af610218cdd6aac0c9c421950f8c9ae6682f94fb662032c639aa84df2a17030",
  "template/.github/actions/intentional-release/{% if otel_tracing %}otel{% endif %}/context.sh":
    "1c05b1906bd4737af2b961d7530a6251f80f068594687c6e0cf5033c96f6e019",
  "template/.github/actions/intentional-release/{% if otel_tracing %}otel{% endif %}/observe.mjs":
    "4cb512c5c0fb6985eba9db84eb646e73b85e4263ab24f7c76aa5ec8728b66698",
  "template/.github/workflows/{% if otel_tracing %}otel-trace.yml{% endif %}":
    "16613b2266c9fdc9709ed749a0209c815d0df552485149cceabd4afcc3d8a983",
  "template/.github/actions/intentional-release/{% if template_updates %}template-update{% endif %}/update.mjs":
    "24c3f0e64e5428d6de4459263abb3dcaf0c10d9779557a017a58a6d1b492de9a",
  "template/.github/workflows/{% if template_updates %}update-template.yml{% endif %}":
    "1302b4cbe74b5240d8a1e0c8d3b65c1d2aad6c76e179523e9eeb599ec03a4fef",
};

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// template.yml as the template reads it, without the values automation
// changes, at the places they are declared: its declared SemVer version
// (written by Intentional on release) and each pin, each checked against
// its shape. Everything else in it decides what the template renders: the
// repository of the Intentional Action and
// the compatibility line and minimum its pin is checked against, the files
// copied without Jinja, the hook workflows and the interview.
const templateConfiguration = (copy) => {
  const configuration = readYaml(join(copy, "template.yml"), ".");
  assert.equal(
    typeof configuration.version,
    "string",
    "template.yml declares version as a string",
  );
  assert.match(
    configuration.version,
    pinShapes.semver,
    "template.yml declares version",
  );
  delete configuration.version;
  const { data } = configuration;
  for (const { path } of pinsIn(data))
    delete path.slice(0, -1).reduce((at, key) => at[key], data)[path.at(-1)];
  return JSON.stringify(configuration);
};

// The fingerprint of each file of the template, or of the copy given, by
// its path in the template's folder: template.yml without its declared
// version and pins, and every other file as it is.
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
// The build's Stage job mints a token, which it sends only to GitHub's
// attestation service for build provenance, and each registry's publish job
// mints one, which it sends only to its registry for trusted publishing:
// Cargo in the checkout builds nothing with --no-verify, the job refuses a
// committed Cargo config, which could choose a credential provider, before it
// signs in, and npm publishes the staged archive with --ignore-scripts. The
// jobs of the release's run that call them grant it. The fingerprints signal
// changes to what these jobs can run for review.
const standaloneTokenJobs = [
  "build.yml stage",
  "publish-crates-io.yml publish",
  "publish-npm.yml publish",
  "publish-nuget.yml publish",
  "publish-pypi.yml publish",
  "release.yml build",
  "release.yml publish-crates-io",
  "release.yml publish-npm",
  "release.yml publish-nuget",
  "release.yml publish-pypi",
];
const listedInventory = { jobs: standaloneTokenJobs, outside: {} };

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

test("template paths use characters permitted in Windows file names", () => {
  for (const path of Object.keys(reviewedTemplate)) {
    assert.doesNotMatch(path, /[<>:"|?*\\]/);
  }
});

describe("the OIDC tokens the rendered workflows can mint", () => {
  test("are held only by the jobs listed, and the reviewed ones run nothing from outside the template", () => {
    assert.deepEqual(tokenInventory(renderedEveryWorkflow()), listedInventory);
  });

  test("keep the npm build recipe out of the jobs that can mint OIDC tokens", () => {
    const rendered = renderIntentional({
      ...everyWorkflowAnswers,
      npm_build_recipe: "./.github/actions/build-npm",
      npm_node_version: "26.14.0",
    });
    assert.deepEqual(tokenInventory(rendered), listedInventory);
  });

  test("add only the signing job when the release signs its Windows programs", () => {
    assert.deepEqual(
      tokenInventory(
        renderIntentional({
          ...everyWorkflowAnswers,
          windows_signing: "azure-trusted-signing",
          windows_signing_endpoint: "https://eus.codesigning.azure.net/",
          windows_signing_account: "wyrd-signing",
          windows_signing_certificate_profile: "wyrd-public",
        }),
      ),
      {
        jobs: [...standaloneTokenJobs, "build.yml sign-windows"].sort(),
        outside: {},
      },
    );
  });

  test("isolate OIDC grants to template-owned code on both approval paths", () => {
    assert.deepEqual(
      tokenInventory(
        renderIntentional({
          ...everyWorkflowAnswers,
          approval: true,
          approval_path: "github-environment",
        }),
      ),
      listedInventory,
    );
    assert.deepEqual(
      tokenInventory(
        renderIntentional({
          ...everyWorkflowAnswers,
          approval: true,
          approval_path: "service",
        }),
      ),
      {
        jobs: [
          "abandon.yml abandon",
          "build.yml stage",
          "promote.yml publish-crates-io",
          "promote.yml publish-npm",
          "promote.yml publish-nuget",
          "promote.yml publish-pypi",
          "publish-crates-io.yml publish",
          "publish-npm.yml publish",
          "publish-nuget.yml publish",
          "publish-pypi.yml publish",
          "release.yml build",
          "release.yml request-approval",
        ],
        outside: {},
      },
    );
  });

  test("are held without hooks or the release pull request route only by the build provenance and registry publish jobs", () => {
    assert.deepEqual(
      tokenInventory(
        renderIntentional({
          ...intentionalAnswers,
          targets: everyStandaloneTarget,
          ...pypiNugetAnswers,
          ...ghcrAnswers,
        }),
      ),
      listedInventory,
    );
    assert.deepEqual(
      tokenInventory(
        renderIntentional({
          ...intentionalAnswers,
          targets: [],
          announce: false,
        }),
      ),
      {
        jobs: ["build.yml stage", "release.yml build"],
        outside: {},
      },
    );
    assert.deepEqual(
      tokenInventory(
        renderIntentional({
          ...intentionalAnswers,
          targets: [],
          announce: false,
          approval: true,
          approval_path: "service",
        }),
      ),
      {
        jobs: [
          "abandon.yml abandon",
          "build.yml stage",
          "release.yml build",
          "release.yml request-approval",
        ],
        outside: {},
      },
    );
  });

  test("come only from files of the template whose fingerprints are reviewed", () => {
    const unreviewed = unreviewedTemplate();
    assert.deepEqual(
      unreviewed,
      [],
      `Files of the template changed:\n${unreviewed.join("\n")}\nRead each change. Check that each OIDC grant is still limited to registry publishing or build provenance, then update the file's digest in reviewedTemplate.`,
    );
  });

  test("keep the same jobs and fingerprints when the template's pins change", () => {
    for (const change of [
      // A release version bump written by Intentional, including prereleases.
      '.version = "9.8.7"',
      '.version = "1.0.0-beta.1+build.42"',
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
        `.data.yq.sha256["windows-x86_64"] = "${"8".repeat(64)}"`,
        '.data.toha.version = "0.7.0"',
        `.data.toha.sha256["linux-x86_64"] = "${"9".repeat(64)}"`,
        `.data.toha.sha256["linux-arm64"] = "${"a".repeat(64)}"`,
        '.data.npm_version = "12.0.1"',
        '.data.pnpm_version = "12.30.2"',
        '.data.node_version = "26"',
        '.data.cargo_version = "1.95.0"',
        '.data.verdaccio_version = "7.0.1"',
        `.data.scoop.commit = "${"7".repeat(40)}"`,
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

  // The source of release-contents.yml, whose job takes the workflow's
  // permissions.
  const contents =
    "template/.github/workflows/{% if release_contents_check %}release-contents.yml{% endif %}";
  const pathsOf = (unreviewed) => unreviewed.map((what) => what.split(" (")[0]);

  test("would be found where a file of the template changes, wherever a job reaches it", () => {
    // The workflow that calls the token-holding jobs, a script a run step
    // names, a composite action's script, a module an action imports, the
    // jq module describe.sh loads from a folder it works out, and the npm
    // publisher's script and the script it sources.
    for (const path of [
      "template/.github/workflows/release.yml",
      `template/${actions}/publish/download.sh`,
      `template/${actions}/describe/describe.sh`,
      `template/${actions}/service.mjs`,
      `template/${actions}/release-targets.jq`,
      `template/${actions}/publish/{% if 'npm' in targets %}npm.sh{% endif %}`,
      `template/${actions}/publish/{% if 'npm' in targets or 'crates-io' in targets or 'pypi' in targets or 'nuget' in targets %}registry-wait.sh{% endif %}`,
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
    // A grant to release-contents.yml's job, which sets no permissions.
    const grant = (text) =>
      text.replace(
        "permissions:\n  contents: read\n",
        'permissions:\n  contents: read\n{% if node_version == "21" %}  id-token: write\n{% endif %}',
      );
    const granted = templateWithFile(contents, grant, pinned);
    assert.deepEqual(pathsOf(unreviewedTemplate(granted)), [contents]);
    assert.deepEqual(
      tokenInventory(renderedEveryWorkflow(granted)).jobs,
      [...listedInventory.jobs, "release-contents.yml release-contents"].sort(),
    );
    // The same grant, reviewed while the pin takes the other branch, is
    // taken by a re-pin, which changes the jobs that hold the token.
    const latent = templateWithFile(
      contents,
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
      [...listedInventory.jobs, "release-contents.yml release-contents"].sort(),
    );
  });

  test("would be found where template.yml changes but for its pins", () => {
    for (const change of [
      // The workflows no release hook may name.
      '.data.chain_workflows += ["publish-docs.yml"]',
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
    // The declared template version is also stripped only when it is a
    // full SemVer 2.0.0 string.
    for (const change of [
      "del(.version)",
      ".version = 1",
      '.version = "v0.2.0"',
      '.version = "0.2.0 ${{ env.X }}"',
    ])
      assert.throws(
        () => templateFingerprints(templateWithData(change)),
        /template\.yml declares version/,
        change,
      );
  });

  test("would be found in a job that gets id-token: write from its workflow", () => {
    assert.deepEqual(
      inventoryAfter((rendered) => {
        // Its job sets no permissions of its own.
        editYaml(
          rendered,
          ".github/workflows/release-contents.yml",
          '.permissions = "write-all"',
        );
        // The jobs of abandon.yml and version.yml do, and theirs replace the
        // workflow's.
        editYaml(
          rendered,
          ".github/workflows/abandon.yml",
          '.permissions["id-token"] = "write"',
        );
        editYaml(
          rendered,
          ".github/workflows/version.yml",
          '.permissions = "write-all"',
        );
      }).jobs,
      [...listedInventory.jobs, "release-contents.yml release-contents"].sort(),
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
    assert.deepEqual(
      inventoryAfter((rendered) => {
        editYaml(
          rendered,
          ".github/workflows/build.yml",
          [
            '.jobs.stage.steps += [{"uses": "./.github/actions/build-release"}]',
            '.jobs.stage.container = "ghcr.io/example/build:1"',
            '.jobs.stage.services.cache.image = "ghcr.io/example/cache:1"',
            '.jobs.stage.steps += [{"uses": "docker://ghcr.io/example/stage:1"}]',
          ].join(" | "),
        );
        editYaml(
          rendered,
          ".github/workflows/release.yml",
          '.jobs["hook-docs"].permissions["id-token"] = "write"',
        );
      }),
      {
        jobs: [...listedInventory.jobs, "release.yml hook-docs"].sort(),
        outside: {
          "build.yml stage": [
            "runs in a container",
            "starts services",
            "uses ./.github/actions/build-release",
            "uses docker://ghcr.io/example/stage:1",
          ],
          "release.yml hook-docs": [
            "calls ./.github/workflows/publish-docs.yml",
          ],
        },
      },
    );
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
  workerUnit,
  githubReleaseUnit = "app",
  githubActionUnit,
  secondNpmPackage = false,
  npmDependency = false,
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
  let config = appModelConfig;
  if (secondNpmPackage) {
    writeFileSync(
      join(seed, "docs/package.json"),
      JSON.stringify({
        name: "@example/docs",
        version: "0.1.0",
        ...(npmDependency && { dependencies: { "@example/app": "^1.0.0" } }),
      }),
    );
    if (!npmDependency)
      config = config.replace("    depends-on:\n      - app\n", "");
    config = config.replace(
      "      - adapter: yaml",
      "      - adapter: npm\n        file: package.json\n        mode: committed\n      - adapter: yaml",
    );
  }
  writeFileSync(join(seed, ".intentional/config.yml"), config);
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
      ...(workerUnit && {
        deploy_target: "cloudflare-worker",
        cloudflare_worker_unit: workerUnit,
        cloudflare_worker_verify: "./verify",
      }),
      npm_from_release: true,
      ...(secondNpmPackage && {
        npm_packages: ["@example/app", "@example/docs"],
      }),
      ci_workflow: "CI",
      requires_pull_requests: requiresPullRequests,
      release_contents_check: releaseContentsCheck,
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

// The plan a cut passes the release's run, checked against the plan rules of
// the message specification.
const releasePlan = (outputs) => {
  const plan = JSON.parse(outputs.plan);
  assert.equal(plan.units[0].tag, outputs.release);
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
// The crate belongs to the other unit.
const actionTargets = [actionTarget, "crates-io"];
const markerRef = "refs/heads/intentional-release/candidate";
const nextRef = "refs/heads/intentional-release/next";

const hasRef = (repo, ref) =>
  run("git", ["show-ref", "--verify", "--quiet", ref], { cwd: repo.origin })
    .status === 0;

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

test("the landed tag cut removes the marker after pushing tags", () => {
  const repo = repository({
    targets: actionTargets,
    requiresPullRequests: true,
  });
  repo.change("app", "patch", "Fix the app.");
  assert.equal(repo.cut("pull-request").status, 0);
  const landed = landCandidate(repo);
  const cut = repo.cut("pull-request");
  assert.equal(cut.status, 0, cut.stdout + cut.stderr);
  assert.equal(repo.at("1.0.1^{commit}"), landed);
  assert.equal(hasRef(repo, markerRef), false);
});

test("the landed tag cut keeps a marker that changed since it was read", () => {
  const repo = repository({
    targets: actionTargets,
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

test("omits the floating tag and its steps from a prerelease", () => {
  const repo = repository({
    targets: actionTargets,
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
# The subcommand, after any --directory and its folder.
for arg in "$@"; do
  case "$arg" in
    plan|apply|tag) exec "$INTENTIONAL_BIN" "$@" --channel beta ;;
    status) break ;;
  esac
done
exec "$INTENTIONAL_BIN" "$@"
`,
    { mode: 0o755 },
  );
  const cut = repo.cut("direct", {
    env: { PATH: `${bin}:${process.env.PATH}`, INTENTIONAL_BIN: intentional },
  });
  assert.equal(cut.status, 0, cut.stdout + cut.stderr);
  assert.match(cut.outputs.release, /^1\.1\.0-beta\./);
  const plan = releasePlan(cut.outputs);
  assert.deepEqual(plan.targets, {});
  assert.deepEqual(Object.keys(plan.workflows), [
    "built",
    "ran:page",
    "announced",
  ]);
  assert.deepEqual(plan.hooks, { page: { release_unit: "app", follows: [] } });
  const description = repo.describeRelease(cut.outputs.release);
  assert.equal(description.status, 0, description.stderr);
  assert.deepEqual(JSON.parse(description.outputs.targets), []);
});

test("omits the floating major tag on 0.y.z releases and includes it from 1.0.0 onward", () => {
  const repo = repository({
    targets: [actionTarget],
    githubActionUnit: "app-docs",
    hooks: [`page publish-docs.yml app-docs follows=${actionTarget}`],
    workflows: { "publish-docs.yml": callable },
  });

  // 0.1.0 -> 0.1.1 carries no major stability guarantee, so no floating major tag.
  repo.change("app-docs", "patch", "Update docs before 1.0.");
  const preOne = repo.cut("direct");
  assert.equal(preOne.status, 0, preOne.stdout + preOne.stderr);
  assert.equal(preOne.outputs.release, "app-docs@0.1.1");
  const preOnePlan = releasePlan(preOne.outputs);
  assert.deepEqual(preOnePlan.targets, {});
  assert.deepEqual(Object.keys(preOnePlan.workflows), [
    "built",
    "ran:page",
    "announced",
  ]);
  assert.deepEqual(preOnePlan.hooks, {
    page: { release_unit: "app-docs", follows: [] },
  });
  const preOneDescription = repo.describeRelease(preOne.outputs.release);
  assert.equal(preOneDescription.status, 0, preOneDescription.stderr);
  assert.deepEqual(JSON.parse(preOneDescription.outputs.targets), []);

  // A >=1.0.0 release establishes a major stability guarantee and moves the floating major tag.
  const stableRepo = repository({
    targets: [actionTarget],
    githubActionUnit: "app",
    hooks: [`page publish-docs.yml app follows=${actionTarget}`],
    workflows: { "publish-docs.yml": callable },
  });
  stableRepo.change("app", "patch", "Release stable action.");
  const oneX = stableRepo.cut("direct");
  assert.equal(oneX.status, 0, oneX.stdout + oneX.stderr);
  assert.equal(oneX.outputs.release, "1.0.1");
  const oneXPlan = releasePlan(oneX.outputs);
  assert.deepEqual(oneXPlan.targets, {
    [actionTarget]: {
      kind: actionTarget,
      release_unit: "app",
      follows: [],
      consumer_path: { tag: "1" },
    },
  });
  assert.equal(oneXPlan.workflows[`smoked:${actionTarget}`], "smoke.yml");
  assert.equal(
    oneXPlan.workflows[`published:${actionTarget}`],
    "publish-github-action-major-tag.yml",
  );
  assert.deepEqual(oneXPlan.hooks, {
    page: { release_unit: "app", follows: [actionTarget] },
  });
  const oneXDescription = stableRepo.describeRelease(oneX.outputs.release);
  assert.equal(oneXDescription.status, 0, oneXDescription.stderr);
  assert.deepEqual(JSON.parse(oneXDescription.outputs.targets), [actionTarget]);

  // Verify release-targets.jq directly across 0.y.z, prerelease, and >=1.0.0 boundaries.
  const checkout = repo.checkout();
  const selectMajorTag = (version, tag) => {
    const result = run(
      "jq",
      [
        "-L",
        join(checkout, ".github/actions/intentional-release"),
        "--arg",
        "version",
        version,
        "--arg",
        "tag",
        tag,
        'include "release-targets"; release_targets([{id: "app-docs", version: $version, tag: $tag}])["github-action-major-tag"].consumer_path.tag // null',
        join(checkout, ".github/intentional/plan.json"),
      ],
      { cwd: checkout },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(selectMajorTag("0.0.1", "0.0.1"), null);
  assert.equal(selectMajorTag("0.5.2", "v0.5.2"), null);
  assert.equal(selectMajorTag("0.5.2+build.1", "app-docs@0.5.2+build.1"), null);
  assert.equal(selectMajorTag("1.0.0-beta.1", "v1.0.0-beta.1"), null);
  assert.equal(selectMajorTag("1.0.0", "1.0.0"), "1");
  assert.equal(selectMajorTag("1.0.0", "v1.0.0"), "v1");
  assert.equal(
    selectMajorTag("1.0.0+build.1", "app-docs@1.0.0+build.1"),
    "app-docs@1",
  );
  assert.equal(selectMajorTag("2.3.1", "v2.3.1"), "v2");
});

test("a GitHub workflow permission refusal identifies the after-apply edit on both cut routes", () => {
  for (const route of ["direct", "pull-request"]) {
    const repo = repository({ targets: actionTargets });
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
  for (const [ref, named] of [
    ["refs/heads/main", "refs/heads/main"],
    ["refs/tags/1.0.1", "refs/tags/1.0.1"],
    [inFlightRef, "intentional-release/in-flight"],
  ]) {
    const repo = repository({ targets: actionTargets });
    repo.change("app", "patch", "Fix the app.");
    rejectCutPush(
      repo,
      `error: GH013: Repository rule violations found for ${ref}.`,
    );
    const refused = repo.cut("direct");
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.ok(
      refused.stdout.includes(`GitHub rules refused ${named}.`),
      refused.stdout,
    );
    assert.equal(
      refused.stdout.includes(
        "allow GitHub Actions to create, force-push and delete intentional-release/in-flight",
      ),
      ref === inFlightRef,
      refused.stdout,
    );
  }
});

test("a landed workflow permission refusal gives recovery for the selected cut route", () => {
  for (const route of ["direct", "pull-request"]) {
    const repo = repository({
      targets: actionTargets,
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
  test("a pre-existing record for another release cannot be recovered", () => {
    const repo = repository();
    repo.change("app", "patch", "Fix the app.");
    const previous = repo.cut("direct", { env: { GITHUB_RUN_ID: "4001" } });
    assert.equal(previous.status, 0, previous.stdout + previous.stderr);
    assert.equal(previous.outputs.release, "1.0.1");
    // The release ends, and a record of 1.0.1's cut stands under the next
    // run's ID.
    ok("git", ["update-ref", "-d", inFlightRef], { cwd: repo.origin });
    ok("git", ["update-ref", cutRecordRef("4002"), cutRecordRef("4001")], {
      cwd: repo.origin,
    });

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
    assert.equal(hasRef(repo, cutRecordRef("4001")), true);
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
    const plan = releasePlan(cut.outputs);
    assert.deepEqual(plan.targets, {});
    assert.deepEqual(plan.workflows, {
      built: "build.yml",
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
    const plan = releasePlan(cut.outputs);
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
        targets: actionTargets,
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
      // While the release is in flight no cut rebuilds the release pull
      // request, so a person moves the marker.
      if (markerMoved) {
        ok("git", ["update-ref", markerRef, repo.at("main")], {
          cwd: repo.origin,
        });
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
        releasePlan(again.outputs).targets[actionTarget].kind,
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
    // The release ends, and a record of 1.0.1's cut stands under the next
    // run's ID.
    ok("git", ["update-ref", "-d", inFlightRef], { cwd: repo.origin });
    ok("git", ["update-ref", cutRecordRef("4002"), cutRecordRef("4001")], {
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
    releasePlan(cut.outputs);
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
    releasePlan(cut.outputs);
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
    releasePlan(cut.outputs);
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
    const plan = releasePlan(cut.outputs);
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
          readFileSync(join(templateActions, path), "utf8"),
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

// Runs hooks.sh on a directory holding the plan data, which names each
// hook's workflow file in files under its ran: step, a release.yml that calls
// each hook's workflow, and the workflows given, and returns its exit status,
// errors, warnings and the job summary.
const hooksScript = join(templateActions, "cut/hooks.sh");
let checks = 0;
const checkHooks = (
  { hooks = {}, files = {}, workflows = {} },
  phase = "landed",
) => {
  checks += 1;
  const directory = mkdtempSync(join(scratch, `hooks-${checks}-`));
  mkdirSync(join(directory, ".github/intentional"), { recursive: true });
  mkdirSync(join(directory, ".github/workflows"));
  writeFileSync(
    join(directory, ".github/intentional/plan.json"),
    JSON.stringify({
      hooks,
      workflows: Object.fromEntries(
        Object.entries(files).map(([name, file]) => [`ran:${name}`, file]),
      ),
    }),
  );
  const calls = Object.entries(files).map(
    ([name, file]) =>
      `  hook-${name}:\n    uses: ./.github/workflows/${file}\n`,
  );
  writeFileSync(
    join(directory, ".github/workflows/release.yml"),
    `name: Release\non: workflow_dispatch\njobs:\n  claim:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n${calls.join("")}`,
  );
  for (const [file, content] of Object.entries(workflows)) {
    writeFileSync(join(directory, ".github/workflows", file), content);
  }
  const summary = join(directory, "summary.md");
  const refusals = join(directory, "refusals.md");
  const result = run("bash", [hooksScript, directory, phase], {
    env: { GITHUB_STEP_SUMMARY: summary, HOOKS_REFUSALS: refusals },
  });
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
  ['{"hooks":{}}\n{"hooks":{}}\n', "two values"],
];
const unreadablePlans = [
  ...plansFromCommits,
  ["null\n", "null"],
  ["[]\n", "an array"],
  ["{ not json", "not JSON"],
];
const docsHookAt = (on) => ({
  hooks: { docs: { release_unit: "app-docs", follows: [] } },
  files: { docs: "publish-docs.yml" },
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
    workflows["on-release.yml"] = docsWorkflow(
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
    assert.deepEqual(warned(/starts on a GitHub Release/), ["on-release.yml"]);
    for (const line of check.warnings) {
      assert.match(
        line,
        /A workflow meant to run for each release is a release hook/,
      );
    }
    assert.match(
      check.warnings.find((line) => line.includes("tags.yml")),
      /The chain's tags start no workflow, because version\.yml pushes them with its GITHUB_TOKEN/,
    );
    assert.match(
      check.warnings.find((line) => line.includes("on-release.yml")),
      /The chain's GitHub Releases start no workflow, because the publish workflow publishes them with its GITHUB_TOKEN/,
    );
    assert.equal(
      check.summary.split("\n").filter((line) => line.startsWith("- ")).length,
      check.warnings.length,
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

  test("refuses a hook whose workflow is missing or is not one of this repository's", () => {
    const unnamed = checkHooks({
      hooks: { docs: { release_unit: "app-docs", follows: [] } },
    });
    assert.equal(unnamed.status, 1);
    assert.match(
      unnamed.errors[0],
      /The release hook docs does not name a workflow of this repository/,
    );
    const noWorkflow = checkHooks({
      hooks: { docs: { release_unit: "app-docs", follows: [] } },
      files: { docs: "publish-docs.yml" },
    });
    assert.equal(noWorkflow.status, 1);
    assert.match(
      noWorkflow.errors[0],
      /runs \.github\/workflows\/publish-docs\.yml, which does not exist/,
    );
    const elsewhere = checkHooks({
      hooks: { docs: { release_unit: "app-docs", follows: [] } },
      files: { docs: "example/docs/.github/workflows/publish.yml@main" },
    });
    assert.equal(elsewhere.status, 1);
    assert.match(
      elsewhere.errors[0],
      /The release hook docs does not name a workflow of this repository/,
    );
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

  test("refuses, by name, a hook's workflow or the plan data that cannot be read", () => {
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

    const plan = checkHooks({ workflows: { "publish-docs.yml": callable } });
    assert.equal(plan.status, 0);
    const directory = mkdtempSync(join(scratch, "hooks-plan-"));
    mkdirSync(join(directory, ".github/intentional"), { recursive: true });
    mkdirSync(join(directory, ".github/workflows"));
    writeFileSync(
      join(directory, ".github/intentional/plan.json"),
      "{ not json",
    );
    const unreadablePlan = run("bash", [hooksScript, directory, "direct"]);
    assert.equal(unreadablePlan.status, 1);
    assert.match(
      unreadablePlan.stdout,
      /cannot read the standalone plan as one JSON object/,
    );
  });

  test("refuses plan data that is not exactly one JSON object", () => {
    for (const [content, shape] of unreadablePlans) {
      const directory = mkdtempSync(join(scratch, "hooks-plan-shape-"));
      mkdirSync(join(directory, ".github/intentional"), { recursive: true });
      mkdirSync(join(directory, ".github/workflows"));
      writeFileSync(join(directory, ".github/intentional/plan.json"), content);
      for (const phase of ["direct", "candidate", "landed"]) {
        const check = run("bash", [hooksScript, directory, phase]);
        assert.equal(check.status, 1, `${shape}, ${phase}`);
        assert.match(
          check.stdout,
          /::error file=\.github\/intentional\/plan\.json::version\.yml cannot read the standalone plan as one JSON object/,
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

test("the cut keeps deployment steps only when it carries the Worker unit", () => {
  const repo = repository({ workerUnit: "app-docs" });
  repo.change("app", "patch", "Ship app.");
  const app = repo.cut("direct");
  assert.equal(app.status, 0, app.stdout + app.stderr);
  const skipped = releasePlan(app.outputs);
  assert.equal(skipped.deploy, undefined);
  assert.deepEqual(skipped.environments, []);
  ok("git", ["update-ref", "-d", inFlightRef], { cwd: repo.origin });
  repo.change("app-docs", "patch", "Ship docs.");
  const docs = repo.cut("direct");
  assert.equal(docs.status, 0, docs.stdout + docs.stderr);
  const carried = releasePlan(docs.outputs);
  assert.equal(carried.deploy.release_unit, "app-docs");
  assert.deepEqual(carried.targets, {});
  assert.deepEqual(carried.environments, ["staging", "production"]);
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
    const plan = releasePlan(docsOnly.outputs);
    // The GitHub Release publishes app, so a docs-only release has none, and
    // docs follows no target.
    assert.deepEqual(plan.hooks, {
      docs: { release_unit: "app-docs", follows: [] },
    });
    assert.equal(plan.workflows["ran:docs"], "publish-docs.yml");
    assert.equal(plan.workflows["ran:product-page"], undefined);
    // Each release ends before the next is cut.
    const end = () =>
      ok("git", ["update-ref", "-d", inFlightRef], { cwd: repo.origin });
    end();

    repo.change("app", "minor", "Add a feature.");
    const appOnly = repo.cut("direct");
    assert.equal(appOnly.status, 0, appOnly.stdout + appOnly.stderr);
    assert.deepEqual(releasePlan(appOnly.outputs).hooks, {
      "product-page": { release_unit: "app", follows: ["github-release"] },
    });
    end();

    // A release of both units keeps docs behind the GitHub Release.
    repo.change("app", "patch", "Fix the app.");
    repo.change("app-docs", "patch", "Fix the docs again.");
    const both = repo.cut("direct");
    assert.equal(both.status, 0, both.stdout + both.stderr);
    const bothPlan = releasePlan(both.outputs);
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

    repo.change(null, null, "ci: let release.yml call the docs workflow", {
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
        /cannot read the standalone plan as one JSON object/,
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
        /> - `\.github\/intentional\/plan\.json`: version\.yml cannot read the standalone plan as one JSON object/,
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
        /cannot read the standalone plan as one JSON object/,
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

    repo.change(null, null, "ci: let release.yml call the docs workflow", {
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

describe("build.yml's packages", () => {
  for (const [label, units, names, secondNpmPackage] of [
    ["only the first npm unit", ["app"], ["npm-app"], true],
    ["only the second npm unit", ["app-docs"], ["npm-app-docs"], true],
    ["both npm units", ["app", "app-docs"], ["npm-app", "npm-app-docs"], true],
    ["the original single npm target", ["app"], ["npm"], false],
  ]) {
    test(`cuts, packs and selects tarballs for ${label}`, () => {
      const repo = repository({ targets: ["npm"], secondNpmPackage });
      const examples = {
        app: { version: "1.0.1", tag: "1.0.1", package: "@example/app" },
        "app-docs": {
          version: "0.1.1",
          tag: "app-docs@0.1.1",
          package: "@example/docs",
        },
      };
      for (const unit of units) repo.change(unit, "patch", `Fix ${unit}.`);
      const cut = repo.cut("direct");
      assert.equal(cut.status, 0, cut.stdout + cut.stderr);
      const plan = releasePlan(cut.outputs);
      assert.deepEqual(Object.keys(plan.targets), names);
      assert.deepEqual(
        plan.units,
        units.map((id) => ({
          id,
          version: examples[id].version,
          tag: examples[id].tag,
        })),
      );
      const directory = repo.checkout();
      const described = repo.describeRelease(cut.outputs.release);
      assert.equal(described.status, 0, described.stdout + described.stderr);
      const { targets, versions } = described.outputs;
      assert.deepEqual(JSON.parse(targets), names);
      assert.deepEqual(
        JSON.parse(versions),
        Object.fromEntries(units.map((id) => [id, examples[id].version])),
      );
      const build = readYamlFile(
        join(directory, ".github/workflows/build.yml"),
      );
      const smoke = readYamlFile(
        join(directory, ".github/workflows/smoke.yml"),
      );
      const release = readYamlFile(
        join(directory, ".github/workflows/release.yml"),
      );
      if (units.length > 1) actionlint(directory);
      const staged = join(repo.root, "staged");
      const configuredNpm = secondNpmPackage
        ? ["npm-app", "npm-app-docs"]
        : ["npm"];
      const packSteps = build.jobs.prepare.steps.filter(({ name }) =>
        name?.startsWith("Pack the npm packages"),
      );
      assert.deepEqual(
        packSteps.map((step) => step.if),
        configuredNpm.map(
          (name) => `contains(fromJSON(env.TARGETS), '${name}')`,
        ),
      );
      const publish = readYamlFile(
        join(directory, ".github/workflows/publish-npm.yml"),
      );
      for (const [job, name] of [
        ["publish", "Publish the staged tarballs with trusted publishing"],
        ["served", "Check that npm serves the staged tarballs"],
      ]) {
        const step = publish.jobs[job].steps.find((step) => step.name === name);
        assert.equal(step.env.TARGET, `\${{ inputs.target }}`);
      }
      // Record the filenames the workflow passes to the draft downloader.
      writeFileSync(
        join(
          directory,
          ".github/actions/intentional-release/publish/download.sh",
        ),
        'printf "%s\n" "${@:3}"\n',
      );
      for (const [index, name] of names.entries()) {
        const id = units[index];
        const { package: packageName, version } = examples[id];
        assert.equal(plan.targets[name].release_unit, id);
        assert.deepEqual(plan.targets[name].consumer_path.packages, [
          packageName,
        ]);
        assert.equal(plan.workflows[`published:${name}`], "publish-npm.yml");
        assert.equal(release.jobs[`publish-${name}`].with.target, name);
        const pack = build.jobs.prepare.steps.find(
          (step) =>
            step.name?.startsWith("Pack the npm packages") &&
            step.if === `contains(fromJSON(env.TARGETS), '${name}')`,
        );
        assert.ok(pack, `pack step for ${name}`);
        ok("bash", ["-euo", "pipefail", "-c", pack.run], {
          cwd: directory,
          env: { STAGED: staged, ...pack.env },
        });
        const file = `${packageName.slice(1).replace("/", "-")}-${version}.tgz`;
        assert.deepEqual(readdirSync(join(staged, name)), [file]);

        const output = join(repo.root, `smoke-${name}`);
        ok(
          "bash",
          [
            "-euo",
            "pipefail",
            "-c",
            smoke.jobs.download.steps.find(({ id }) => id === "select").run,
          ],
          {
            cwd: directory,
            env: {
              GITHUB_OUTPUT: output,
              STEP: `smoked:${name}`,
              TARGETS: targets,
              VERSIONS: versions,
            },
          },
        );
        const files = readFileSync(output, "utf8").match(/^files=(.*)$/m)?.[1];
        assert.deepEqual(JSON.parse(files), [file]);
        const publishFiles = publish.jobs.download.steps.find(
          ({ id }) => id === "files",
        );
        assert.equal(
          ok("bash", ["-euo", "pipefail", "-c", publishFiles.run], {
            cwd: directory,
            env: {
              GITHUB_OUTPUT: output,
              RUNNER_TEMP: repo.root,
              TAG: cut.outputs.release,
              TARGET: release.jobs[`publish-${name}`].with.target,
              TARGETS: targets,
              VERSIONS: versions,
            },
          }),
          file,
        );
      }
      assert.deepEqual(readdirSync(staged).sort(), [...names].sort());
    });
  }

  test("smoke tests a dependent npm unit with the dependency's staged version", () => {
    const repo = repository({
      targets: ["npm"],
      secondNpmPackage: true,
      npmDependency: true,
    });
    repo.change("app", "patch", "Fix the app.");
    const cut = repo.cut("direct");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    const plan = releasePlan(cut.outputs);
    assert.deepEqual(plan.targets["npm-app-docs"].follows, ["npm-app"]);
    const description = repo.describeRelease(cut.outputs.release);
    assert.equal(
      description.status,
      0,
      description.stdout + description.stderr,
    );
    const { targets, versions } = description.outputs;
    const cwd = repo.checkout();
    const build = readYamlFile(join(cwd, ".github/workflows/build.yml"));
    const release = readYamlFile(join(cwd, ".github/workflows/release.yml"));
    assert.ok(
      release.jobs["publish-npm-app-docs"].needs.includes("publish-npm-app"),
    );
    assert.ok(
      !release.jobs["publish-npm-app"].needs.includes("publish-npm-app-docs"),
    );

    const packed = join(repo.root, "packed");
    for (const step of build.jobs.prepare.steps.filter(({ name }) =>
      name?.startsWith("Pack the npm packages"),
    )) {
      ok("bash", ["-euo", "pipefail", "-c", step.run], {
        cwd,
        env: { STAGED: packed, ...step.env },
      });
    }
    const smoke = readYamlFile(join(cwd, ".github/workflows/smoke.yml"));
    const output = join(repo.root, "selected-files");
    const select = smoke.jobs.download.steps.find(({ id }) => id === "select");
    ok("bash", ["-euo", "pipefail", "-c", select.run], {
      cwd,
      env: {
        GITHUB_OUTPUT: output,
        STEP: "smoked:npm-app-docs",
        TARGETS: targets,
        VERSIONS: versions,
      },
    });
    const selected = readFileSync(output, "utf8");
    const dependencies = selected.match(/^npm-dependencies=(.*)$/m)?.[1];
    assert.deepEqual(
      JSON.parse(dependencies).map(({ file }) => file),
      ["example-app-1.0.1.tgz"],
    );
    const staged = join(repo.root, "staged");
    mkdirSync(staged);
    const files = JSON.parse(selected.match(/^files=(.*)$/m)?.[1]);
    const packedFiles = Object.fromEntries(
      Object.keys(plan.targets).flatMap((name) =>
        readdirSync(join(packed, name)).map((file) => [
          file,
          join(packed, name, file),
        ]),
      ),
    );
    for (const file of files) cpSync(packedFiles[file], join(staged, file));
    const toolsStep = smoke.jobs.npm.steps.find(
      ({ name }) => name === "Install Verdaccio and the npm clients",
    );
    ok("bash", ["-euo", "pipefail", "-c", toolsStep.run], {
      cwd,
      env: { RUNNER_TEMP: repo.root, ...toolsStep.env },
    });
    const smokeStep = smoke.jobs.npm.steps.find(
      ({ name }) => name === "Install and test the staged npm tarballs",
    );
    assert.equal(
      smoke.jobs.download.outputs.target,
      `\${{ steps.select.outputs.target }}`,
    );
    assert.equal(
      smoke.jobs.download.outputs.kind,
      `\${{ steps.select.outputs.kind }}`,
    );
    assert.equal(
      smoke.jobs.download.outputs["npm-dependencies"],
      `\${{ steps.select.outputs.npm-dependencies }}`,
    );
    assert.equal(
      smokeStep.env.NPM_DEPENDENCIES,
      `\${{ needs.download.outputs.npm-dependencies }}`,
    );
    assert.equal(smokeStep.env.TARGET, `\${{ needs.download.outputs.target }}`);
    const publishNpm = readYamlFile(
      join(cwd, ".github/workflows/publish-npm.yml"),
    );
    const publishDownloadFiles = publishNpm.jobs.download.steps.find(
      ({ id }) => id === "files",
    );
    assert.equal(publishDownloadFiles.env.TARGET, `\${{ inputs.target }}`);
    assert.equal(
      publishNpm.jobs.download.steps.find(({ uses }) =>
        uses?.startsWith("actions/upload-artifact@"),
      ).with.name,
      `staged-\${{ inputs.target }}-tarballs`,
    );
    assert.equal(
      publishNpm.jobs.publish.steps.find(({ uses }) =>
        uses?.startsWith("actions/download-artifact@"),
      ).with.name,
      `staged-\${{ inputs.target }}-tarballs`,
    );
    const installed = ok("bash", ["-euo", "pipefail", "-c", smokeStep.run], {
      cwd,
      env: {
        RUNNER_TEMP: repo.root,
        TARGET: "npm-app-docs",
        VERSION: "0.1.1",
        NPM_DEPENDENCIES: dependencies,
      },
    });
    assert.match(installed, /@example\/app@1\.0\.1/);
    assert.match(installed, /@example\/docs@0\.1\.1/);
  });

  test("passes each npm unit's version and orders consumers after both npm publishers", () => {
    const releaseModel = structuredClone(intentionalModel);
    const projection = releaseModel.release_units.intentional.projections.find(
      ({ adapter }) => adapter === "npm",
    );
    releaseModel.release_units["intentional-docs"].projections.push({
      ...projection,
      native_identity: "@example/docs",
      file: "package.json",
      workspace_file: "docs/user/package.json",
    });
    for (const caller of ["release", "promote"]) {
      const run = applied({
        release_model: releaseModel,
        targets: ["github-release", "npm", "ghcr", "devcontainer-feature"],
        github_release_builds: ["linux ubuntu-latest"],
        ...ghcrAnswers,
        announce: false,
        npm_from_release: true,
        npm_packages: ["@wyrd-company/intentional", "@example/docs"],
        npm_build_recipe: "example-org/builds/npm@v1",
        hooks: ["docs publish-docs.yml intentional-docs follows=npm"],
        ...(caller === "promote" && {
          approval: true,
          approval_path: "service",
        }),
      });
      const build = readYamlFile(
        join(run.target, ".github/workflows/build.yml"),
      );
      const pack = build.jobs["build-npm"];
      const units = ["intentional", "intentional-docs"];
      const npmTargets = units.map((unit) => `npm-${unit}`);
      const publishers = npmTargets.map((target) => `publish-${target}`);
      assert.equal(
        pack.if,
        npmTargets
          .map(
            (target) =>
              `contains(fromJSON(needs.describe.outputs.targets), '${target}')`,
          )
          .join(" || "),
      );
      const create = pack.steps.filter(({ name }) =>
        name?.startsWith("Create the npm recipe output directory"),
      );
      const recipe = pack.steps.filter(
        ({ uses }) => uses === "example-org/builds/npm@v1",
      );
      const collect = pack.steps.filter(({ name }) =>
        name?.startsWith("Collect the npm recipe tarballs"),
      );
      for (const [index, unit] of units.entries()) {
        const version = `\${{ fromJSON(needs.describe.outputs.versions)['${unit}'] }}`;
        const condition = `contains(fromJSON(needs.describe.outputs.targets), '${npmTargets[index]}')`;
        assert.equal(create[index].if, condition);
        assert.equal(recipe[index].if, condition);
        assert.equal(collect[index].if, condition);
        assert.equal(recipe[index].with["release-unit"], unit);
        assert.equal(recipe[index].with.version, version);
        assert.equal(collect[index].env.VERSION, version);
      }
      const plan = run.read(".github/intentional/plan.json");
      assert.deepEqual(plan.hooks.docs.follows, [
        "npm-intentional",
        "npm-intentional-docs",
      ]);
      const { jobs } = readYamlFile(
        join(run.target, `.github/workflows/${caller}.yml`),
      );
      for (const name of [
        "hook-docs",
        "publish-ghcr",
        "publish-devcontainer-feature",
      ]) {
        assert.deepEqual(
          jobs[name].needs.filter((need) => publishers.includes(need)),
          publishers,
        );
      }
      for (const [index, publisher] of publishers.entries()) {
        assert.equal(jobs[publisher].with.target, npmTargets[index]);
        assert.ok(jobs[publisher].needs.includes("publish-github-release"));
      }
      assert.ok(jobs[publishers[1]].needs.includes(publishers[0]));

      if (caller === "release") {
        const listing = pack.steps.find(
          ({ name }) => name === "List the packed packages with their digests",
        );
        assert.equal(
          listing.env.TARGETS,
          `\${{ needs.describe.outputs.targets }}`,
        );
        assert.equal(
          listing.env.VERSIONS,
          `\${{ needs.describe.outputs.versions }}`,
        );
        const versions = { intentional: "1.2.3", "intentional-docs": "2.3.4" };
        const files = [
          "wyrd-company-intentional-1.2.3.tgz",
          "example-docs-2.3.4.tgz",
        ];
        for (const indexes of [[0, 1], [1]]) {
          const runner = mkdtempSync(join(scratch, "npm-listing-"));
          const staged = join(runner, "packed");
          for (const index of indexes) {
            const folder = join(staged, npmTargets[index]);
            mkdirSync(folder, { recursive: true });
            writeFileSync(join(folder, files[index]), files[index]);
          }
          ok("bash", ["-euo", "pipefail", "-c", listing.run], {
            cwd: run.target,
            env: {
              STAGED: staged,
              RUNNER_TEMP: runner,
              VERSIONS: JSON.stringify(versions),
              TARGETS: JSON.stringify(
                indexes.map((index) => npmTargets[index]),
              ),
            },
          });
          const manifest = JSON.parse(
            readFileSync(
              join(runner, "npm-directory/intentional-release-npm.json"),
              "utf8",
            ),
          );
          assert.deepEqual(
            manifest.packages.map(({ file, version }) => [file, version]),
            indexes.map((index) => [files[index], versions[units[index]]]),
          );
        }
      }
    }
  });

  test("packs each npm package from the folder the release model names", () => {
    const repo = repository();
    const directory = repo.checkout();
    const script = stepScript(
      readFileSync(join(directory, ".github/workflows/build.yml"), "utf8"),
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

  test("refuses missing, wrong-version and unexpected npm recipe tarballs before staging", () => {
    const rendered = renderIntentional({
      ...intentionalAnswers,
      npm_build_recipe: "./.github/actions/build-npm",
      npm_packages: ["@example/app", "helper"],
    });
    const script = stepScript(
      rendered.text(".github/workflows/build.yml"),
      "Collect the npm recipe tarballs",
    );
    const app = "example-app-1.2.3.tgz";
    const helper = "helper-1.2.3.tgz";
    for (const { files, message } of [
      { files: [app], message: `must write the tarball ${helper}` },
      {
        files: [app, "helper-1.2.2.tgz"],
        message: `must write the tarball ${helper}`,
      },
      {
        files: [app, helper, "extra-1.2.3.tgz"],
        message: "unexpected tarball: extra-1.2.3.tgz",
      },
      {
        files: [app, helper, "nested/extra-1.2.3.tgz"],
        message: "unexpected tarball: nested/extra-1.2.3.tgz",
      },
    ]) {
      const runner = mkdtempSync(join(scratch, "npm-recipe-"));
      const output = join(runner, "npm-build");
      mkdirSync(join(output, "nested"), { recursive: true });
      const staged = join(runner, "staged");
      mkdirSync(staged);
      for (const file of files) writeFileSync(join(output, file), "tarball");
      const result = run("bash", ["-eo", "pipefail", "-c", script], {
        cwd: rendered.target,
        env: {
          RUNNER_TEMP: runner,
          STAGED: staged,
          PACKAGES: JSON.stringify(["@example/app", "helper"]),
          VERSION: "1.2.3",
        },
      });
      assert.equal(result.status, 1, files.join(", "));
      assert.ok(result.stdout.includes(message), result.stdout + result.stderr);
      assert.equal(existsSync(join(staged, "npm")), false);
    }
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

  test("uses the GitHub Release target's tag and includes all carried units' notes when dispatch uses another tag", async (t) => {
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
      ok("yq", ["-o=json", ".", ".github/workflows/build.yml"], {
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
    assert.match(draft.body, /^## app 1\.0\.1$/m);
    assert.match(draft.body, /^- Fix the app\.$/m);
    assert.match(draft.body, /^## app-docs 0\.1\.1$/m);
    assert.match(draft.body, /^- Document the fix\.$/m);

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
      },
    });
    const url = readFileSync(output, "utf8").match(/^url=(.+)$/m)?.[1];
    assert.equal(url, `${api}/test/app/releases/tag/app-docs%400.1.1`);
    assert.equal(outputsOf(output).notes, draft.body);
  });

  test("gives each unit's notes under its own heading when the release carries several without the GitHub Release target", () => {
    const repo = repository({ targets: ["npm"] });
    repo.change("app", "patch", "Fix the app.");
    repo.change("app-docs", "minor", "Document the fix.");
    assert.equal(repo.cut("direct").status, 0);
    const described = repo.describeRelease("1.0.1");
    assert.equal(described.status, 0, described.stdout + described.stderr);
    assert.equal(described.outputs["staging-tag"], "1.0.1");
    assert.equal(
      readFileSync(described.outputs.notes, "utf8"),
      "## app 1.0.1\n\n### Fixes\n\n- Fix the app.\n\n## app-docs 0.1.1\n\n### Features\n\n- Document the fix.\n\n",
    );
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
