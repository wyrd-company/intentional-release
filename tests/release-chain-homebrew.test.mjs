// The Homebrew target when the formula installs an npm package of the same
// release instead of the GitHub Release's files.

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
  actionlint,
  applied,
  intentionalAnswers,
  intentionalModel,
  render,
  scratch,
} from "./fixtures/release-chain/render.mjs";

const rendering = (answers, apply = applied) =>
  apply({ release_model: intentionalModel, ...intentionalAnswers, ...answers });
const fromNpm = { homebrew_from_release: false, homebrew_from_npm: true };

const run = (command, args, { cwd, env } = {}) => {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.ifError(result.error);
  return result;
};
const passed = (result) => {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
};
const temp = (label) => mkdtempSync(join(scratch, `${label}-`));
const workflow = (rendered, name) =>
  JSON.parse(
    passed(
      run("yq", ["-o=json", ".", `.github/workflows/${name}.yml`], {
        cwd: rendered.target,
      }),
    ),
  );
const setupList = ({ result }) =>
  JSON.stringify(result.messages ?? result).split("\\n");
const executable = (path, lines) =>
  writeFileSync(path, `${["#!/usr/bin/env bash", ...lines].join("\n")}\n`, {
    mode: 0o755,
  });

describe("a formula that installs an npm package of its release", () => {
  const rendered = rendering(fromNpm);

  test("follows npm, and its action receives the packed tarballs", () => {
    const plan = rendered.read(".github/intentional/plan.json");
    assert.deepEqual(plan.targets.homebrew.follows, ["npm"]);
    for (const [approval, caller] of [
      [{}, "release"],
      [{ approval: true, approval_path: "service" }, "promote"],
    ]) {
      const { needs } = workflow(rendering({ ...fromNpm, ...approval }), caller)
        .jobs["publish-homebrew"];
      assert.deepEqual(
        needs.filter((job) => job.startsWith("publish-")),
        ["publish-npm"],
        caller,
      );
    }

    const { jobs } = workflow(rendered, "build");
    assert.ok(jobs["build-npm"]);
    // build-npm names the tarballs by the version describe reports.
    assert.equal(
      jobs.describe.outputs.versions,
      `\${{ steps.describe.outputs.versions }}`,
    );
    const steps = jobs.prepare.steps;
    const download = steps.findIndex(
      ({ name }) => name === "Download the packed npm packages",
    );
    const write = steps.findIndex(
      ({ name }) => name === "Write the Homebrew formula",
    );
    assert.ok(download >= 0 && download < write, "packages come first");
    assert.equal(steps[write].with["npm-directory"], steps[download].with.path);
    actionlint(rendered.target);
  });

  test("reaches the smoke test with the staged tarball", () => {
    const { jobs } = workflow(rendered, "smoke");
    const output = join(temp("select"), "output");
    writeFileSync(output, "");
    passed(
      run(
        "bash",
        [
          "-euo",
          "pipefail",
          "-c",
          jobs.download.steps.find(({ id }) => id === "select").run,
        ],
        {
          cwd: rendered.target,
          env: {
            GITHUB_OUTPUT: output,
            STEP: "smoked:homebrew",
            TARGETS: '["npm","homebrew"]',
            VERSIONS: '{"intentional":"1.2.3"}',
          },
        },
      ),
    );
    const selected = readFileSync(output, "utf8");
    assert.match(
      selected,
      /^files=\["intentional\.rb","wyrd-company-intentional-1\.2\.3\.tgz"\]$/m,
    );
    assert.match(selected, /^archives=false$/m);
    assert.deepEqual(jobs.homebrew.strategy.matrix.runner, [
      "ubuntu-latest",
      "macos-latest",
    ]);
    const { env } = jobs.homebrew.steps.at(-1);
    assert.equal(env.NPM_VERSION, `\${{ needs.download.outputs.version }}`);
    assert.equal(env.INTENTIONAL_RELEASE_FILES, undefined);
  });

  test("is not rehearsed, because only a release packs its tarballs", () => {
    const { jobs } = workflow(rendered, "rehearse");
    assert.ok(jobs.smoke);
    assert.equal(jobs.formula, undefined);
    assert.equal(jobs.homebrew, undefined);
  });

  test("tells the maintainer what the formula action receives", () => {
    const line = /take the input npm-directory.*Write the formula's url/;
    assert.ok(setupList(rendered).some((item) => line.test(item)));
    assert.ok(!setupList(rendering({})).some((item) => line.test(item)));
  });

  test("shares its release unit with the npm packages", () => {
    const { result, target } = rendering(
      { ...fromNpm, homebrew_unit: "intentional-docs" },
      render,
    );
    assert.equal(result.kind, "stop");
    assert.match(result.label, /npm package of another release unit/);
    assert.equal(existsSync(join(target, ".github")), false);
  });

  // The smoke script with a stand-in for brew, which reports the formula's
  // URL, names a cache file and refuses to install without it, as an npm
  // without the version would make it.
  const smoke = (url) => {
    const work = temp("smoke-homebrew");
    const staged = join(work, "staged");
    mkdirSync(staged);
    mkdirSync(join(work, "tap/Formula"), { recursive: true });
    writeFileSync(join(staged, "intentional.rb"), "formula");
    const tarball = "wyrd-company-intentional-1.2.3.tgz";
    writeFileSync(join(staged, tarball), "the staged tarball");
    const cached = join(work, "cache/download.tgz");
    executable(join(work, "brew"), [
      'case "$1" in',
      "  command) exit 1 ;;",
      `  --repository) echo ${work}/tap ;;`,
      `  info) echo '{"formulae":[{"urls":{"stable":{"url":"${url}"}}}]}' ;;`,
      `  --cache) echo ${cached} ;;`,
      `  install) test -f ${cached} && touch ${work}/installed ;;`,
      "esac",
    ]);
    const result = run(
      "bash",
      [
        join(
          rendered.target,
          ".github/actions/intentional-release/download/smoke-homebrew.sh",
        ),
      ],
      {
        cwd: rendered.target,
        env: {
          PATH: `${work}:${process.env.PATH}`,
          NPM_VERSION: "1.2.3",
          RUNNER_OS: "macOS",
          RUNNER_TEMP: work,
        },
      },
    );
    return { result, cached, installed: join(work, "installed") };
  };

  test("installs from the staged tarball at the URL npm will serve", () => {
    const { result, cached, installed } = smoke(
      "https://registry.npmjs.org/@wyrd-company/intentional/-/intentional-1.2.3.tgz",
    );
    passed(result);
    assert.equal(readFileSync(cached, "utf8"), "the staged tarball");
    assert.ok(existsSync(installed));
  });

  test("refuses a formula that names another version or place", () => {
    for (const url of [
      "https://registry.npmjs.org/@wyrd-company/intentional/-/intentional-1.2.2.tgz",
      "https://example.com/intentional-1.2.3.tgz",
    ]) {
      const { result, installed } = smoke(url);
      assert.equal(result.status, 1, url);
      assert.match(result.stdout, /is not the npm tarball URL of a package/);
      assert.equal(existsSync(installed), false);
    }
  });
});
