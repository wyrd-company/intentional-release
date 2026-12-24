import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { branchName } from "../scripts/action-reference-pattern.mjs";
import {
  applied,
  fixturePath,
  intentionalAnswers,
  intentionalModel,
  render,
  scratch,
  setupList,
  template,
} from "./fixtures/release-chain/render.mjs";

// rehearse.yml runs the GitHub Release's builds and their smoke tests, as a
// release runs them, before a release depends on them.

const answers = { release_model: intentionalModel, ...intentionalAnswers };
const workflow = (rendered, name) => {
  const parsed = spawnSync(
    "yq",
    ["--output-format=json", ".", `.github/workflows/${name}.yml`],
    { cwd: rendered.target, encoding: "utf8" },
  );
  assert.equal(parsed.status, 0, parsed.stderr);
  return JSON.parse(parsed.stdout);
};

const run = (command, args, options = {}) =>
  spawnSync(command, args, { encoding: "utf8", ...options });

describe("the rehearsal", () => {
  test("builds each build on its build runner and smoke tests it on its smoke runner, with no version tag", () => {
    const rendered = applied(answers);
    const rehearse = workflow(rendered, "rehearse");
    assert.deepEqual(Object.keys(rehearse.on).sort(), [
      "pull_request",
      "push",
      "schedule",
      "workflow_dispatch",
    ]);
    assert.equal(rehearse.on.pull_request, null, "every pull request");
    // Each push to the default branch, so a change merged from a fork's
    // pull request, which is not rehearsed, is rehearsed once it lands.
    assert.deepEqual(rehearse.on.push, { branches: ["main"] });
    // A push's run is grouped by its branch and a pull request's by its
    // number, so neither cancels the other's.
    assert.equal(
      rehearse.concurrency.group,
      `rehearse-\${{ github.event.pull_request.number || github.ref }}`,
    );
    assert.deepEqual(
      workflow(applied({ ...answers, default_branch: "trunk" }), "rehearse").on
        .push,
      { branches: ["trunk"] },
    );
    assert.deepEqual(rehearse.on.schedule, [{ cron: "17 6 * * 1" }]);
    assert.deepEqual(rehearse.permissions, { contents: "read" });
    assert.equal(rehearse.concurrency["cancel-in-progress"], true);
    const { version, build, collect, smoke } = rehearse.jobs;
    for (const job of Object.values(rehearse.jobs)) {
      assert.equal(job.permissions, undefined, "no job widens the token");
      assert.equal(job.steps[0].with["persist-credentials"], false);
    }

    assert.deepEqual(
      build.strategy.matrix.include.map(({ name, runner }) => [name, runner]),
      [
        ["x86_64-unknown-linux-gnu", "ubuntu-latest"],
        ["aarch64-unknown-linux-gnu", "ubuntu-latest"],
        ["aarch64-apple-darwin", "macos-latest"],
        ["x86_64-pc-windows-msvc", "windows-latest"],
      ],
    );
    const recipe = build.steps.find(({ name }) => name === "Build");
    assert.equal(recipe.uses, answers.github_release_recipe);
    assert.deepEqual(recipe.with, {
      target: `\${{ matrix.name }}`,
      "output-directory": `\${{ runner.temp }}/release-files`,
      rehearsal: "true",
    });

    // Collects as build.yml does, with the same script.
    const release = workflow(rendered, "build").jobs.prepare.steps.find(
      ({ name }) =>
        name === "Collect the GitHub Release's files and write SHA256SUMS",
    );
    const collected = collect.steps.find(
      ({ name }) =>
        name === "Collect the GitHub Release's files and write SHA256SUMS",
    );
    assert.equal(collected.run, release.run);
    assert.equal(collected.env.BUILDS, release.env.BUILDS);
    assert.deepEqual(
      collect.steps
        .filter(({ uses }) => uses?.startsWith("actions/download-artifact@"))
        .map((step) => [step.with.name, step.with.path]),
      build.strategy.matrix.include.map(({ name }) => [
        `rehearsal-files-${name}`,
        `\${{ runner.temp }}/builds/${name}`,
      ]),
    );

    assert.deepEqual(smoke.needs, ["version", "collect"]);
    assert.deepEqual(
      smoke.strategy.matrix.include.map(({ target, runner, archive }) => [
        target,
        runner,
        archive,
      ]),
      [
        [
          "x86_64-unknown-linux-gnu",
          "ubuntu-latest",
          "intentional-linux-x86_64.tar.gz",
        ],
        [
          "aarch64-unknown-linux-gnu",
          "ubuntu-24.04-arm",
          "intentional-linux-arm64.tar.gz",
        ],
        [
          "aarch64-apple-darwin",
          "macos-latest",
          "intentional-macos-arm64.tar.gz",
        ],
        [
          "x86_64-pc-windows-msvc",
          "windows-latest",
          "intentional-windows-x86_64.zip",
        ],
      ],
    );
    const smokeRecipe = smoke.steps.at(-1);
    assert.equal(smokeRecipe.uses, answers.github_release_smoke_recipe);
    assert.deepEqual(smokeRecipe.with, {
      target: `\${{ matrix.target }}`,
      version: `\${{ needs.version.outputs.version }}`,
      "files-directory": `\${{ runner.temp }}/staged/github-release`,
      "archive-directory": `\${{ matrix.archive != '' && format('{0}/archive', runner.temp) || '' }}`,
    });
    const smokeExtract = smoke.steps.find(
      ({ name }) => name === "Extract the build's archive",
    );
    const smokeFiles = workflow(rendered, "smoke").jobs.binaries.steps.find(
      ({ name }) => name === "Extract the build's archive",
    );
    assert.equal(smokeExtract.run, smokeFiles.run);
    assert.equal(smoke.steps.at(-3), smokeExtract);
    assert.deepEqual(
      smoke.steps.at(-2),
      workflow(rendered, "smoke").jobs.binaries.steps.at(-2),
    );
    assert.equal(
      smoke.steps.at(-2).uses,
      "./.github/actions/intentional-release/windows-imports",
    );

    // The version the build reports, read from the committed release unit.
    const bin = mkdtempSync(join(scratch, "rehearse-version-"));
    writeFileSync(
      join(bin, "intentional"),
      `#!/bin/sh\necho '{"release_units":[{"id":"other","current":"9.9.9"},{"id":"intentional","current":"0.6.2"}]}'\n`,
      { mode: 0o755 },
    );
    const output = join(bin, "output");
    writeFileSync(output, "");
    assert.equal(
      version.steps[0].with["fetch-depth"],
      0,
      "intentional status reads the tags and their commits",
    );
    const read = version.steps.find(({ id }) => id === "version");
    const result = run("bash", ["-e", "-c", read.run], {
      cwd: rendered.target,
      env: {
        ...process.env,
        ...read.env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: output,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(output, "utf8"), "version=0.6.2\n");

    // No fork's build code runs: a fork's pull request skips the version
    // job, and every other job needs it.
    assert.equal(
      version.if,
      "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository",
    );
    assert.equal(build.needs, "version");
    assert.deepEqual(collect.needs, "build");
    assert.deepEqual(smoke.needs, ["version", "collect"]);
  });

  test("reads the version the commit's manifests carry, which an untagged version commit has bumped", () => {
    const { target } = applied(answers);
    const script = join(
      target,
      ".github/actions/intentional-release/builds/version.sh",
    );
    // Runs the script where intentional status prints status and the
    // release model is model.
    const version = (status, model, unit = "app") => {
      const root = mkdtempSync(join(scratch, "version-"));
      mkdirSync(join(root, ".intentional"));
      writeFileSync(
        join(root, ".intentional/release-model.json"),
        JSON.stringify(model),
      );
      writeFileSync(join(root, "status.json"), JSON.stringify(status));
      writeFileSync(
        join(root, "intentional"),
        `#!/bin/sh\ncat ${JSON.stringify(join(root, "status.json"))}\n`,
        { mode: 0o755 },
      );
      return run("bash", [script, unit], {
        cwd: root,
        env: { ...process.env, PATH: `${root}:${process.env.PATH}` },
      });
    };
    const model = (modes) => ({
      release_units: {
        app: { projections: modes.map((mode) => ({ file: "f", mode })) },
      },
    });
    const unit = { id: "app", current: "0.6.2", next: "0.6.2" };
    const drift = (actual) => ({
      release_unit: "app",
      file: "f",
      expected: "0.6.2",
      actual,
    });
    const committed = model(["committed", "committed"]);
    // A tagged commit: no drift, the latest release's version.
    const tagged = version({ release_units: [unit], drift: [] }, committed);
    assert.equal(tagged.status, 0, tagged.stdout + tagged.stderr);
    assert.equal(tagged.stdout, "0.6.2\n");
    // An untagged version commit: every committed projection carries 0.6.3.
    const bumped = version(
      { release_units: [unit], drift: [drift("0.6.3"), drift("0.6.3")] },
      committed,
    );
    assert.equal(bumped.status, 0, bumped.stdout + bumped.stderr);
    assert.equal(bumped.stdout, "0.6.3\n");
    // Manifests that disagree, or only some of them bumped, name no version.
    for (const disagreeing of [
      [drift("0.6.3"), drift("0.7.0")],
      [drift("0.6.3")],
    ]) {
      const refused = version(
        { release_units: [unit], drift: disagreeing },
        committed,
      );
      assert.equal(refused.status, 1, JSON.stringify(disagreeing));
      assert.match(
        refused.stderr,
        /::error::The committed versions of app disagree/,
      );
    }
    const missing = version({ release_units: [], drift: [] }, committed);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /names no release unit app/);
    // An injected projection needs no refusal while nothing drifts.
    const stamped = model(["committed", "injected"]);
    const quiet = version({ release_units: [unit], drift: [] }, stamped);
    assert.equal(quiet.stdout, "0.6.2\n");

    // Real intentional status output, from the pinned intentional 0.5.1.
    // plain-bumped: intentional-cli's untagged 0.6.3 version commit, 79fd1a3
    // with its tag deleted. subdirectory-bumped: a release unit rooted at
    // packages/app whose package.json is 0.6.3 with app@0.6.2 its latest
    // tag. The injected cases add, to intentional-cli at the released
    // 653104e or the untagged 79fd1a3, an injected build-metadata.json, or
    // an injected /buildVersion in npm/package.json beside its committed
    // version, each holding the placeholder 0.0.0.
    for (const [fixture, release, expected] of [
      ["plain-bumped", "intentional", "0.6.3"],
      ["subdirectory-bumped", "app", "0.6.3"],
      ["injected-file-released", "intentional", null],
      ["injected-file-bumped", "intentional", null],
      ["injected-field-released", "intentional", null],
      ["injected-field-bumped", "intentional", null],
      // A unit at packages/app, released as 0.6.2, whose config gained an
      // injected build.json holding 0.0.0 after the model was written: the
      // stale model still says its one projection is committed.
      ["stale-model", "app", "stale"],
    ]) {
      const read = (name) =>
        JSON.parse(
          readFileSync(fixturePath(`version/${fixture}/${name}.json`), "utf8"),
        );
      const result = version(read("status"), read("release-model"), release);
      if (expected === "stale") {
        assert.equal(result.status, 1, fixture);
        assert.equal(result.stdout, "", fixture);
        assert.match(
          result.stderr,
          /::error::The release model is stale, .* Run intentional model and commit \.intentional\/release-model\.json\./,
        );
      } else if (expected) {
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.equal(result.stdout, `${expected}\n`, fixture);
      } else {
        assert.equal(result.status, 1, fixture);
        assert.equal(result.stdout, "", fixture);
        assert.match(
          result.stderr,
          /::error::The rehearsal cannot tell intentional's version: .*https:\/\/github\.com\/wyrd-company\/intentional-cli\/issues\/79/,
          fixture,
        );
      }
    }
  });

  test("shows the version script's refusal in the job's log", () => {
    const rendered = applied(answers);
    const step = workflow(rendered, "rehearse").jobs.version.steps.find(
      ({ id }) => id === "version",
    );
    const fixture = fixturePath("version/injected-field-released");
    const bin = mkdtempSync(join(scratch, "version-log-"));
    writeFileSync(
      join(bin, "intentional"),
      `#!/bin/sh\ncat ${JSON.stringify(join(fixture, "status.json"))}\n`,
      { mode: 0o755 },
    );
    mkdirSync(join(rendered.target, ".intentional"), { recursive: true });
    writeFileSync(
      join(rendered.target, ".intentional/release-model.json"),
      readFileSync(join(fixture, "release-model.json")),
    );
    const output = join(bin, "output");
    writeFileSync(output, "");
    // As the runner runs a step: bash -e, with stdout and stderr both in the
    // job's log.
    const result = run("bash", ["-e", "-c", step.run], {
      cwd: rendered.target,
      env: {
        ...process.env,
        ...step.env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: output,
      },
    });
    assert.equal(result.status, 1);
    assert.match(
      result.stdout + result.stderr,
      /::error::The rehearsal cannot tell intentional's version: .*https:\/\/github\.com\/wyrd-company\/intentional-cli\/issues\/79/,
    );
    assert.equal(readFileSync(output, "utf8"), "");
  });

  // A pull request that moves only the recorded CLI is rehearsed, and the
  // rehearsal installs that CLI through the install action, which checks the
  // pin first, so an ineligible pin fails the pull request's checks.
  test("on a pull request that moves the recorded CLI, which it installs through the pin check", () => {
    const rendered = applied({
      ...answers,
      github_release_rehearsal_paths: ["src/**", "!.github/**"],
    });
    const rehearse = workflow(rendered, "rehearse");
    assert.ok(
      rehearse.on.pull_request.paths.indexOf(".github/actions/intentional/**") >
        rehearse.on.pull_request.paths.indexOf("!.github/**"),
    );
    assert.ok(
      rehearse.jobs.version.steps.some(
        ({ uses }) => uses === "./.github/actions/intentional-release/install",
      ),
    );
  });

  test("on the paths named, and the chain's and the actions' own, when paths are named", () => {
    const rendered = applied({
      ...answers,
      github_release_rehearsal_paths: ["crates/**", "Cargo.lock"],
    });
    assert.deepEqual(workflow(rendered, "rehearse").on.pull_request.paths, [
      "crates/**",
      "Cargo.lock",
      ".github/workflows/rehearse.yml",
      ".github/actions/intentional-release/**",
      ".github/actions/intentional/**",
      ".github/actions/build-release/**",
      ".github/actions/smoke-release/**",
      ".github/actions/homebrew-formula/**",
    ]);
    // GitHub's last matching pattern decides, so the chain's own files come
    // after the owner's patterns, and a negative pattern cannot leave them
    // out.
    const negative = applied({
      ...answers,
      github_release_rehearsal_paths: ["src/**", "!.github/**"],
    });
    const paths = workflow(negative, "rehearse").on.pull_request.paths;
    // A push to the default branch takes the same filter.
    assert.deepEqual(workflow(negative, "rehearse").on.push, {
      branches: ["main"],
      paths,
    });
    assert.deepEqual(paths.slice(0, 2), ["src/**", "!.github/**"]);
    for (const own of [
      ".github/workflows/rehearse.yml",
      ".github/actions/intentional/**",
      ".github/actions/smoke-release/**",
    ]) {
      assert.ok(paths.indexOf(own) > paths.indexOf("!.github/**"), own);
    }
    const external = applied({
      ...answers,
      github_release_recipe: "octo/build@v1",
      github_release_rehearsal_paths: ["src/**"],
    });
    assert.deepEqual(workflow(external, "rehearse").on.pull_request.paths, [
      "src/**",
      ".github/workflows/rehearse.yml",
      ".github/actions/intentional-release/**",
      ".github/actions/intentional/**",
      ".github/actions/smoke-release/**",
      ".github/actions/homebrew-formula/**",
    ]);
    // A formula action in another repository is not a path here, and with no
    // Homebrew target there is no formula action at all.
    const remote = applied({
      ...answers,
      homebrew_formula_recipe: "octo/formula@v1",
      github_release_rehearsal_paths: ["src/**"],
    });
    assert.ok(
      !workflow(remote, "rehearse").on.pull_request.paths.some((path) =>
        path.includes("formula"),
      ),
    );
    const without = applied({
      ...answers,
      targets: answers.targets.filter((target) => target !== "homebrew"),
      github_release_rehearsal_paths: ["src/**"],
    });
    assert.ok(
      !workflow(without, "rehearse").on.pull_request.paths.some((path) =>
        path.includes("formula"),
      ),
    );
  });

  test("writes the Homebrew formula from the rehearsal's archives and installs and tests it with the release's smoke script", () => {
    const rendered = applied(answers);
    const rehearse = workflow(rendered, "rehearse");
    const { version, collect, formula, homebrew } = rehearse.jobs;

    // The formula action gets the inputs build.yml gives it, with the
    // files the rehearsal collected, and runs on the runner build.yml does.
    const release = workflow(rendered, "build").jobs.prepare;
    const released = release.steps.find(
      ({ name }) => name === "Write the Homebrew formula",
    );
    assert.equal(release["runs-on"], formula["runs-on"]);
    assert.deepEqual(formula.needs, ["version", "collect"]);
    const written = formula.steps.find(
      ({ name }) => name === "Write the Homebrew formula",
    );
    assert.equal(written.uses, released.uses);
    assert.deepEqual(Object.keys(written.with).sort(), [
      "files-directory",
      "output",
      "release",
      "version",
    ]);
    assert.equal(
      written.with["files-directory"],
      `\${{ runner.temp }}/staged/github-release`,
    );
    assert.equal(written.with.release, `\${{ needs.version.outputs.tag }}`);
    assert.equal(
      written.with.version,
      `\${{ needs.version.outputs.formula-version }}`,
    );
    assert.match(written.with.output, /\/intentional\.rb$/);
    const uploaded = formula.steps.find(
      ({ with: w }) => w?.name === "rehearsal-homebrew-formula",
    );
    assert.equal(uploaded.with["if-no-files-found"], "error");
    assert.equal(
      uploaded.with.path,
      written.with.output,
      "the upload is the file the action was asked to write, so another file does not pass",
    );
    assert.equal(
      formula.steps.find(({ with: w }) => w?.name === "rehearsal-staged-files")
        .with.name,
      collect.steps.find(({ with: w }) => w?.name === "rehearsal-staged-files")
        .with.name,
    );

    // The smoke script release.yml's smoke runs, on the runners smoke.yml
    // tests the formula on, with the archives the rehearsal collected.
    const smoked = workflow(rendered, "smoke").jobs.homebrew;
    assert.deepEqual(
      homebrew.strategy.matrix.runner,
      smoked.strategy.matrix.runner,
    );
    assert.deepEqual(homebrew.needs, ["version", "formula"]);
    const test = homebrew.steps.at(-1);
    assert.equal(
      test.run,
      smoked.steps.at(-1).run,
      "the same script as the release's smoke",
    );
    assert.deepEqual(test.env, {
      STAGING_TAG: `\${{ needs.version.outputs.tag }}`,
      INTENTIONAL_RELEASE_FILES: `\${{ runner.temp }}/staged/github-release`,
    });
    assert.deepEqual(
      homebrew.steps
        .filter(({ uses }) => uses?.startsWith("actions/download-artifact@"))
        .map((step) => [step.with.name, step.with.path]),
      [
        ["rehearsal-staged-files", `\${{ runner.temp }}/staged`],
        ["rehearsal-homebrew-formula", `\${{ runner.temp }}/staged`],
      ],
    );

    // No secret and no token beyond reading the repository, and no fork's code.
    assert.equal(homebrew.permissions, undefined);
    assert.equal(formula.permissions, undefined);
    assert.ok(
      !JSON.stringify(rehearse).includes("secrets."),
      "the rehearsal uses no secret",
    );
    assert.equal(version.outputs.tag, `\${{ steps.formula.outputs.tag }}`);
  });

  test("names the staging tag and the formula's version the release would", () => {
    const rendered = applied(answers);
    const named = (model, unit, formulaUnit, versions) => {
      const root = mkdtempSync(join(scratch, "rehearse-formula-"));
      mkdirSync(join(root, ".intentional"));
      writeFileSync(
        join(root, ".intentional/release-model.json"),
        JSON.stringify(model),
      );
      const bin = mkdtempSync(join(scratch, "rehearse-formula-bin-"));
      writeFileSync(
        join(bin, "intentional"),
        `#!/bin/sh\necho '${JSON.stringify({
          release_units: Object.entries(versions).map(([id, current]) => ({
            id,
            current,
          })),
        })}'\n`,
        { mode: 0o755 },
      );
      const output = join(root, "output");
      writeFileSync(output, "");
      const step = workflow(rendered, "rehearse").jobs.version.steps.find(
        ({ id }) => id === "formula",
      );
      cpSync(join(rendered.target, ".github"), join(root, ".github"), {
        recursive: true,
      });
      const result = run("bash", ["-e", "-c", step.run], {
        cwd: root,
        env: {
          ...process.env,
          UNIT: unit,
          FORMULA_UNIT: formulaUnit,
          VERSION: versions[unit],
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_OUTPUT: output,
        },
      });
      return { ...result, output: readFileSync(output, "utf8") };
    };
    // The unit's own primary tag template, with its id and version.
    const primary =
      intentionalModel.release_units["intentional-docs"].tags.primary.template;
    assert.equal(primary, "{id}@{version}");
    const docs = named(
      intentionalModel,
      "intentional-docs",
      "intentional-docs",
      {
        "intentional-docs": "1.2.3",
      },
    );
    assert.equal(docs.status, 0, docs.stderr);
    assert.equal(docs.output, "tag=intentional-docs@1.2.3\nversion=1.2.3\n");
    const bare = named(intentionalModel, "intentional", "intentional", {
      intentional: "0.6.2",
    });
    assert.equal(bare.status, 0, bare.stderr);
    assert.equal(bare.output, "tag=0.6.2\nversion=0.6.2\n");
    // A formula for another unit than the GitHub Release's installs that
    // unit's version.
    const other = named(intentionalModel, "intentional", "intentional-docs", {
      intentional: "0.6.2",
      "intentional-docs": "1.2.3",
    });
    assert.equal(other.status, 0, other.stderr);
    assert.equal(other.output, "tag=0.6.2\nversion=1.2.3\n");
  });

  test("tests the formula on the runners the release's smoke does, so a Linux-only product is tested on Linux only", () => {
    const linuxOnly = applied({
      ...answers,
      github_release_builds: ["x86_64-unknown-linux-gnu ubuntu-latest"],
      github_release_archives: [
        "x86_64-unknown-linux-gnu intentional-linux-x86_64.tar.gz",
      ],
    });
    const { homebrew } = workflow(linuxOnly, "rehearse").jobs;
    assert.deepEqual(homebrew.strategy.matrix.runner, ["ubuntu-latest"]);
    assert.deepEqual(
      homebrew.strategy.matrix.runner,
      workflow(linuxOnly, "smoke").jobs.homebrew.strategy.matrix.runner,
      "the rehearsal adds no runner the release's smoke does not use",
    );
  });

  test("only writes the formula when the formula does not download from the GitHub Release, and writes none without the Homebrew target", () => {
    const elsewhere = workflow(
      applied({ ...answers, homebrew_from_release: false }),
      "rehearse",
    );
    assert.ok(elsewhere.jobs.formula, "the formula action is still rehearsed");
    assert.equal(
      elsewhere.jobs.homebrew,
      undefined,
      "a formula that does not install the rehearsal's archives has nothing to install",
    );
    const without = workflow(
      applied({
        ...answers,
        targets: answers.targets.filter((target) => target !== "homebrew"),
      }),
      "rehearse",
    );
    assert.equal(without.jobs.formula, undefined);
    assert.equal(without.jobs.homebrew, undefined);
    assert.equal(
      without.jobs.version.steps.find(({ id }) => id === "formula"),
      undefined,
    );
    assert.equal(without.jobs.version.outputs.tag, undefined);
  });

  test("is not rendered, and asks nothing of the build action, when the owner declines it", () => {
    const rendered = applied({ ...answers, github_release_rehearse: false });
    assert.equal(
      existsSync(join(rendered.target, ".github/workflows/rehearse.yml")),
      false,
    );
    assert.equal(
      setupList(rendered.result).some((item) => item.includes("rehearsal")),
      false,
    );
  });

  test("stops on a release hook that names rehearse.yml only when the template writes it", () => {
    const hooks = ["notes rehearse.yml intentional"];
    const stopped = render({
      ...answers,
      github_release_rehearse: true,
      hooks,
    });
    assert.equal(stopped.result.kind, "stop");
    assert.match(
      stopped.result.label,
      /A release hook names a workflow the template writes/,
    );
    // Without the rehearsal, an owner's own rehearse.yml stays a hook, as it
    // was before the template wrote one.
    for (const declined of [
      { github_release_rehearse: false },
      { targets: ["crates-io"] },
    ]) {
      const kept = applied({ ...answers, ...declined, hooks });
      assert.equal(
        kept.read(".github/intentional/plan.json").workflows["ran:notes"],
        "rehearse.yml",
        JSON.stringify(declined),
      );
      assert.equal(
        existsSync(join(kept.target, ".github/workflows/rehearse.yml")),
        false,
      );
    }
  });

  test("takes any branch Git takes as the default branch, and filters pushes to it literally", () => {
    const text = readFileSync(join(template, "template.yml"), "utf8");
    assert.ok(
      text.includes(`regex: '${branchName}'\n`),
      "template.yml holds the pattern scripts/action-reference-pattern.mjs branch builds",
    );
    // Each name with the filter GitHub reads it as: + and a leading ! are
    // pattern characters, which a backslash makes literal.
    for (const [name, filter] of [
      ["main", "main"],
      ["_main", "_main"],
      ["release/1.x", "release/1.x"],
      ["feature@x", "feature@x"],
      ["a{b", "a{b"],
      ["c++", "c\\+\\+"],
      ["!main", "\\!main"],
    ]) {
      const git = run("git", ["check-ref-format", "--branch", name]);
      assert.equal(git.status, 0, `git takes ${name}`);
      const rendered = applied({ ...answers, default_branch: name });
      assert.deepEqual(
        workflow(rendered, "rehearse").on.push,
        { branches: [filter] },
        name,
      );
    }
    for (const name of [
      "-main",
      "HEAD",
      "main.lock",
      "a..b",
      "a b",
      "main/",
      "@{x",
      "a~b",
      "a:b",
    ]) {
      const git = run("git", ["check-ref-format", "--branch", name]);
      assert.notEqual(git.status, 0, `git refuses ${name}`);
      const refused = render({ ...answers, default_branch: name });
      assert.notEqual(refused.result.status, "applied", name);
    }
  });

  test("is not rendered without a GitHub Release", () => {
    const rendered = applied({
      ...answers,
      targets: ["crates-io"],
    });
    assert.equal(
      existsSync(join(rendered.target, ".github/workflows/rehearse.yml")),
      false,
    );
  });
});
