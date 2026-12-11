import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  applied,
  fixturePath,
  intentionalAnswers,
  intentionalModel,
  render,
  scratch,
  setupList,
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
      "schedule",
      "workflow_dispatch",
    ]);
    assert.equal(rehearse.on.pull_request, null, "every pull request");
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

    // Collects as release.yml does, with the same script.
    const release = workflow(rendered, "release").jobs.prepare.steps.find(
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
    const version = (status, projections = 2) => {
      const root = mkdtempSync(join(scratch, "version-"));
      mkdirSync(join(root, ".intentional"));
      writeFileSync(
        join(root, ".intentional/release-model.json"),
        JSON.stringify({
          release_units: {
            app: {
              projections: [
                ...Array.from({ length: projections }, (_, index) => ({
                  file: `file-${index}`,
                  mode: "committed",
                })),
                { file: "stamped", mode: "injected" },
              ],
            },
          },
        }),
      );
      writeFileSync(
        join(root, "intentional"),
        `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(status)}\nJSON\n`,
        { mode: 0o755 },
      );
      return run("bash", [script, "app"], {
        cwd: root,
        env: { ...process.env, PATH: `${root}:${process.env.PATH}` },
      });
    };
    const unit = { id: "app", current: "0.6.2", next: "0.6.2" };
    // A tagged commit: no drift, the latest release's version.
    const tagged = version({ release_units: [unit], drift: [] });
    assert.equal(tagged.status, 0, tagged.stdout + tagged.stderr);
    assert.equal(tagged.stdout, "0.6.2\n");
    // An untagged version commit, as intentional-cli's 0.6.3 commit with
    // 0.6.2 as its latest tag: every committed projection carries 0.6.3.
    const drift = (actual, file = "file-0") => ({
      release_unit: "app",
      file,
      expected: "0.6.2",
      actual,
    });
    const bumped = version({
      release_units: [unit],
      drift: [drift("0.6.3"), drift("0.6.3", "file-1")],
    });
    assert.equal(bumped.status, 0, bumped.stdout + bumped.stderr);
    assert.equal(bumped.stdout, "0.6.3\n");
    // Manifests that disagree, or only some of them bumped, name no version.
    for (const disagreeing of [
      [drift("0.6.3"), drift("0.7.0", "file-1")],
      [drift("0.6.3")],
    ]) {
      const refused = version({ release_units: [unit], drift: disagreeing });
      assert.equal(refused.status, 1, JSON.stringify(disagreeing));
      assert.match(
        refused.stdout,
        /::error::The committed versions of app disagree/,
      );
    }
    const missing = version({ release_units: [], drift: [] });
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /names no release unit app/);

    // intentional-cli's real status, from the pinned intentional, with an
    // injected build-metadata.json holding the placeholder 0.0.0 beside its
    // four committed projections: at 653104e, released as 0.6.2, and at
    // 79fd1a3, the untagged 0.6.3 version commit. Status lists the
    // injected placeholder as drift in both; it is not the build's version.
    for (const [state, expected] of [
      ["released", "0.6.2"],
      ["bumped", "0.6.3"],
    ]) {
      const fixtures = fixturePath(`version/${state}`);
      const status = JSON.parse(
        readFileSync(join(fixtures, "status.json"), "utf8"),
      );
      assert.ok(
        status.drift.some(({ file }) => file === "build-metadata.json"),
        state,
      );
      const root = mkdtempSync(join(scratch, "version-"));
      mkdirSync(join(root, ".intentional"));
      writeFileSync(
        join(root, ".intentional/release-model.json"),
        readFileSync(join(fixtures, "release-model.json")),
      );
      writeFileSync(
        join(root, "intentional"),
        `#!/bin/sh\ncat ${JSON.stringify(join(fixtures, "status.json"))}\n`,
        { mode: 0o755 },
      );
      const result = run("bash", [script, "intentional"], {
        cwd: root,
        env: { ...process.env, PATH: `${root}:${process.env.PATH}` },
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.stdout, `${expected}\n`, state);
    }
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
      ".github/actions/build-release/**",
      ".github/actions/smoke-release/**",
    ]);
    // GitHub's last matching pattern decides, so the chain's own files come
    // after the owner's patterns, and a negative pattern cannot leave them
    // out.
    const negative = applied({
      ...answers,
      github_release_rehearsal_paths: ["src/**", "!.github/**"],
    });
    const paths = workflow(negative, "rehearse").on.pull_request.paths;
    assert.deepEqual(paths.slice(0, 2), ["src/**", "!.github/**"]);
    for (const own of [
      ".github/workflows/rehearse.yml",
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
      ".github/actions/smoke-release/**",
    ]);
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
      assert.ok(
        existsSync(join(kept.target, ".github/workflows/run-notes.yml")),
        JSON.stringify(declined),
      );
      assert.equal(
        existsSync(join(kept.target, ".github/workflows/rehearse.yml")),
        false,
      );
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
