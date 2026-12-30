// Runner selection: which jobs linux_runner and control_plane_runner place,
// and which labels count as x86-64 or ARM64 Linux.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  addRepositoryActions,
  everyTargetAnswers,
  jobsWithSteps,
  renderedWorkflows,
} from "./fixtures/release-chain/platform.mjs";
import {
  actionlint,
  intentionalAnswers,
  intentionalModel,
  render,
  setupList,
} from "./fixtures/release-chain/render.mjs";

const blacksmith = "blacksmith-4vcpu-ubuntu-2404";
const control = "blacksmith-2vcpu-ubuntu-2404";

// Deployments and approval paths render jobs of their own.
const variants = {
  "every target": {
    requires_pull_requests: true,
    release_contents_check: true,
  },
  "the approval service and a Worker": {
    approval: true,
    approval_path: "service",
    deploy_target: "cloudflare-worker",
    cloudflare_worker_unit: "intentional",
    cloudflare_worker_verify: "./.github/actions/verify",
    infra_gate: true,
  },
  "an approval environment": {
    approval: true,
    approval_path: "github-environment",
  },
  "GitHub Pages": {
    deploy_target: "github-pages",
    github_pages_unit: "intentional",
    github_pages_smoke: "./.github/actions/smoke-site",
  },
};
const renders = new Map();
const variant = (name) => {
  if (!renders.has(name)) {
    renders.set(
      name,
      renderedWorkflows({
        ...everyTargetAnswers,
        ...variants[name],
        linux_runner: blacksmith,
        control_plane_runner: control,
      }),
    );
  }
  return renders.get(name);
};

const smokeRunners = (rendered, job, file = "smoke.yml") =>
  rendered.workflows[file].jobs[job].strategy.matrix.runner;

const refusal = (answers) => {
  const { result } = render({
    release_model: intentionalModel,
    ...intentionalAnswers,
    ...answers,
  });
  assert.notEqual(result.status, "applied");
  return JSON.stringify(result);
};

describe("runner selection", () => {
  for (const name of Object.keys(variants)) {
    test(`sends no write token, OIDC token or secret to linux_runner with ${name}`, () => {
      const rendered = variant(name);
      let compute = 0;
      for (const [file, id, job] of jobsWithSteps(rendered)) {
        const permissions = {
          ...rendered.workflows[file].permissions,
          ...job.permissions,
        };
        const effective = job.permissions ?? permissions;
        const holds = [
          ...Object.entries(effective)
            .filter(([, level]) => level === "write")
            .map(([scope]) => `${scope}: write`),
          ...(JSON.stringify(job).includes("secrets.") ? ["a secret"] : []),
          ...(job.environment ? ["an environment"] : []),
        ];
        if (JSON.stringify(job["runs-on"]).includes(blacksmith)) {
          compute += 1;
          assert.deepEqual(holds, [], `${file} ${id} runs on linux_runner`);
        } else if (holds.length > 0) {
          assert.ok(
            [control, "windows-latest"].includes(job["runs-on"]) ||
              (file === "publish-npm.yml" && id === "publish"),
            `${file} ${id} holds ${holds} and runs on ${job["runs-on"]}`,
          );
        }
      }
      assert.ok(compute > 0, "linux_runner runs jobs");
    });
  }

  test("places each Linux job by what it holds", () => {
    const placed = (name, runner) =>
      jobsWithSteps(variant(name))
        .filter(([, , job]) => job["runs-on"] === runner)
        .map(([file, id]) => `${file} ${id}`);
    assert.deepEqual(placed("every target", blacksmith), [
      "build.yml collect-archives",
      "build.yml build-npm",
      "build.yml prepare",
      "rehearse.yml version",
      "rehearse.yml collect",
      "rehearse.yml formula",
      "rehearse.yml scoop-manifest",
      "rehearse.yml winget-manifest",
      "smoke.yml linux-dry-run",
      "smoke.yml crates",
      "smoke.yml npm-coverage",
      "smoke.yml pypi-sdist",
      "smoke.yml pypi-coverage",
      "smoke.yml nuget",
      "smoke.yml ghcr",
      "smoke.yml devcontainer-feature",
    ]);
    // npm's publish job stays on GitHub's runner, and the Action is tested on
    // the runner its archive's build names.
    for (const name of Object.keys(variants)) {
      assert.deepEqual(
        placed(name, "ubuntu-latest"),
        ["publish-npm.yml publish", "smoke.yml action"],
        name,
      );
    }
    assert.ok(
      placed("the approval service and a Worker", blacksmith).includes(
        "build.yml build-worker",
      ),
    );
    assert.ok(
      placed("GitHub Pages", blacksmith).includes(
        "build.yml build-github-pages",
      ),
    );
  });

  test("keeps the runners declared for each build", () => {
    const { workflows } = variant("every target");
    const runners = (file, job) =>
      workflows[file].jobs[job].strategy.matrix.include.map(
        ({ runner }) => runner,
      );
    for (const [file, build, smoke] of [
      ["build.yml", "build", undefined],
      ["smoke.yml", undefined, "binaries"],
      ["rehearse.yml", "build", "smoke"],
    ]) {
      if (build)
        assert.deepEqual(runners(file, build), [
          "ubuntu-latest",
          "ubuntu-latest",
          "macos-latest",
          "windows-latest",
        ]);
      if (smoke)
        assert.deepEqual(runners(file, smoke), [
          "ubuntu-latest",
          "ubuntu-24.04-arm",
          "macos-latest",
          "windows-latest",
        ]);
    }
    assert.deepEqual(runners("smoke.yml", "pypi-wheel"), ["ubuntu-latest"]);
    // The npm tests on the builds' runners keep them, and only the entry the
    // template adds follows linux_runner.
    assert.ok(
      smokeRunners(variant("every target"), "npm").includes("ubuntu-24.04-arm"),
    );
    const alone = renderedWorkflows({
      ...everyTargetAnswers,
      npm_from_release: false,
      linux_runner: blacksmith,
    });
    assert.deepEqual(smokeRunners(alone, "npm"), [blacksmith]);
  });

  test("tests Homebrew on linux_runner only where Homebrew and x86-64 archives run", () => {
    for (const [runner, expected] of [
      [blacksmith, blacksmith],
      ["ubuntu-24.04", "ubuntu-24.04"],
      ["linux-x64", "linux-x64"],
      ["blacksmith-4vcpu-ubuntu-2404-arm", "ubuntu-latest"],
      ["ubuntu-24.04-arm", "ubuntu-latest"],
      ["our-own-runner", "ubuntu-latest"],
      // It has no Homebrew.
      ["ubuntu-slim", "ubuntu-latest"],
    ]) {
      const rendered = renderedWorkflows({
        ...everyTargetAnswers,
        linux_runner: runner,
      });
      for (const file of ["smoke.yml", "rehearse.yml"]) {
        assert.deepEqual(
          smokeRunners(rendered, "homebrew", file),
          [expected, "macos-latest"],
          `${file} with ${runner}`,
        );
      }
    }
    const fromNpm = renderedWorkflows({
      ...everyTargetAnswers,
      homebrew_from_release: false,
      homebrew_from_npm: true,
      linux_runner: blacksmith,
    });
    assert.deepEqual(smokeRunners(fromNpm, "homebrew"), [
      blacksmith,
      "macos-latest",
    ]);
  });

  test("reads Blacksmith's Ubuntu labels as x86-64 or ARM64 in any case", () => {
    const answers = (runner) => ({
      github_release_builds: [`linux ${runner}`],
      github_release_archives: [],
      targets: ["github-release", "homebrew", "github-action-major-tag"],
      npm_from_release: false,
    });
    const x64 = renderedWorkflows({
      ...everyTargetAnswers,
      ...answers("Blacksmith-8vCPU-Ubuntu-2204"),
    });
    assert.deepEqual(smokeRunners(x64, "homebrew"), ["ubuntu-latest"]);
    assert.equal(
      x64.workflows["smoke.yml"].jobs.action["runs-on"],
      "blacksmith-8vcpu-ubuntu-2204",
    );
    assert.match(
      refusal(answers("blacksmith-8vcpu-ubuntu-2204-arm")),
      /Homebrew needs an x86-64 Linux or macOS archive/,
    );
    const arm = renderedWorkflows({
      ...everyTargetAnswers,
      ...answers("blacksmith-8vcpu-ubuntu-2204-arm"),
      targets: ["github-release", "github-action-major-tag"],
    });
    assert.equal(
      arm.workflows["smoke.yml"].jobs.action["runs-on"],
      "blacksmith-8vcpu-ubuntu-2204-arm",
    );
  });

  test("writes every label it takes as the same string", () => {
    // To YAML these are a number, a null, a boolean, a number and a date.
    for (const label of ["0012", "null", "true", "1e3", "2026-12-30"]) {
      const rendered = renderedWorkflows({
        ...everyTargetAnswers,
        ...variants["the approval service and a Worker"],
        npm_from_release: false,
        requires_pull_requests: true,
        release_contents_check: true,
        otel_tracing: true,
        linux_runner: label,
        control_plane_runner: label,
      });
      const placed = jobsWithSteps(rendered).flatMap(([file, id, job]) => [
        [`${file} ${id}`, job["runs-on"]],
        ...[job.strategy?.matrix.runner ?? []]
          .flat()
          .map((runner) => [`${file} ${id} matrix`, runner]),
      ]);
      for (const [where, value] of placed)
        assert.ok(
          value === label ||
            /^(ubuntu|windows|macos)-|^\$\{\{ matrix\.runner \}\}$/.test(value),
          `${where} runs on ${typeof value} ${value}`,
        );
      const at = Object.fromEntries(placed);
      for (const where of [
        "build.yml prepare",
        "build.yml describe",
        "otel-trace.yml export",
        "rehearse.yml collect",
        "smoke.yml npm matrix",
      ])
        assert.equal(at[where], label, where);
      // The setup gives the label as actionlint's configuration must hold it.
      const setup = setupList(rendered.result).find((line) =>
        line.includes("actionlint"),
      );
      // actionlint is not run on these: it reads a quoted "0012" in a matrix as
      // a number, which YAML and GitHub do not.
      assert.ok(setup.includes(`list "${label}" under`), setup);
    }
  });

  test("refuses labels a workflow cannot hold", () => {
    for (const question of ["linux_runner", "control_plane_runner"]) {
      for (const label of [
        "",
        "-leading",
        "two words",
        "[self-hosted, linux]",
        "${{ vars.RUNNER }}",
        "a".repeat(65),
      ]) {
        assert.match(refusal({ [question]: label }), new RegExp(question));
      }
    }
  });

  test("asks for the labels actionlint needs, which then passes", () => {
    const setup = (answers) =>
      setupList(
        renderedWorkflows({ ...everyTargetAnswers, ...answers }).result,
      ).filter((line) => line.includes("actionlint"));
    assert.deepEqual(setup({}), []);
    assert.deepEqual(setup({ linux_runner: "ubuntu-24.04-arm" }), []);
    const [compute] = setup({ linux_runner: blacksmith });
    assert.match(
      compute,
      new RegExp(`runner ${blacksmith}\\. .*list "${blacksmith}" under`),
    );
    assert.doesNotMatch(compute, /OIDC/);
    const [both] = setup({
      linux_runner: blacksmith,
      control_plane_runner: control,
    });
    assert.match(
      both,
      new RegExp(
        `runners ${blacksmith}, ${control}\\. .*"${blacksmith}" and "${control}" under`,
      ),
    );
    assert.match(both, /npm does not/);

    const rendered = variant("every target");
    addRepositoryActions(rendered);
    const unlisted = spawnSync("actionlint", ["-no-color"], {
      cwd: rendered.target,
      encoding: "utf8",
    });
    assert.match(
      unlisted.stdout,
      new RegExp(`label "${blacksmith}" is unknown`),
    );
    writeFileSync(
      join(rendered.target, ".github/actionlint.yml"),
      `self-hosted-runner:\n  labels: [${blacksmith}, ${control}]\n`,
    );
    actionlint(rendered.target);
  });
});
