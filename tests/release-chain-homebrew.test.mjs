// The Homebrew target's ways of publishing beyond a formula of the GitHub
// Release's files pushed straight to the tap: a formula that installs an npm
// package of the same release, and a tap that takes pull requests only.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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

  test("refuses homebrew_from_release with a different unit and passes files-directory conditionally", () => {
    const mismatch = rendering(
      {
        targets: ["github-release", "homebrew"],
        github_release_unit: "intentional",
        homebrew_unit: "intentional-docs",
        homebrew_from_release: true,
      },
      render,
    );
    assert.equal(mismatch.result.kind, "stop");
    assert.match(
      mismatch.result.label,
      /GitHub Release of another release unit/,
    );
    assert.equal(existsSync(join(mismatch.target, ".github")), false);

    // With homebrew_from_release: true, build.yml passes files-directory conditionally.
    const withRelease = rendering({
      targets: ["github-release", "homebrew"],
      github_release_unit: "intentional",
      homebrew_unit: "intentional",
      homebrew_from_release: true,
    });
    const writeWithRelease = workflow(
      withRelease,
      "build",
    ).jobs.prepare.steps.find(
      ({ name }) => name === "Write the Homebrew formula",
    );
    assert.equal(
      writeWithRelease.with["files-directory"],
      `\${{ contains(fromJSON(env.TARGETS), 'github-release') && format('{0}/github-release', env.STAGED) || '' }}`,
    );
    assert.equal(
      workflow(withRelease, "rehearse").jobs.formula.steps.find(
        ({ name }) => name === "Write the Homebrew formula",
      ).with["files-directory"],
      `\${{ runner.temp }}/staged/github-release`,
    );

    // Without github-release or with homebrew_from_release: false, files-directory is omitted.
    for (const overrides of [
      { targets: ["homebrew"] },
      {
        targets: ["github-release", "homebrew"],
        homebrew_from_release: false,
      },
      fromNpm,
    ]) {
      const withoutFiles = rendering(overrides);
      const step = workflow(withoutFiles, "build").jobs.prepare.steps.find(
        ({ name }) => name === "Write the Homebrew formula",
      );
      assert.equal(
        step.with["files-directory"],
        undefined,
        JSON.stringify(overrides),
      );
      if (
        overrides.targets?.includes("github-release") &&
        !overrides.homebrew_from_npm
      ) {
        const rehearseStep = workflow(
          withoutFiles,
          "rehearse",
        ).jobs.formula.steps.find(
          ({ name }) => name === "Write the Homebrew formula",
        );
        assert.equal(rehearseStep.with["files-directory"], undefined);
      }
    }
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

test("checks out the default branch of a repository that is its own tap, not the release's tag", () => {
  for (const homebrew_pull_request of [false, true]) {
    const tap = workflow(
      rendering({ homebrew_pull_request }),
      "publish-homebrew",
    ).jobs.publish.steps.find(
      ({ name }) => name === "Checkout the tap's default branch",
    );
    assert.equal(
      tap.with.ref,
      `\${{ needs.download.outputs.tap == github.repository && github.event.repository.default_branch || '' }}`,
    );
  }
});

describe("a tap that takes changes only through pull requests", () => {
  const rendered = rendering({ homebrew_pull_request: true });
  const secret = "FORMULAE_PUBLISH_TOKEN";

  test("gives the tap's token, and no SSH key, to the publishing job alone", () => {
    actionlint(rendered.target);
    for (const [approval, caller] of [
      [{}, "release"],
      [{ approval: true, approval_path: "service" }, "promote"],
    ]) {
      const run_ = rendering({ homebrew_pull_request: true, ...approval });
      assert.deepEqual(
        workflow(run_, caller).jobs["publish-homebrew"].secrets,
        {
          [secret]: `\${{ secrets.${secret} }}`,
        },
      );
    }
    const { download, publish } = workflow(rendered, "publish-homebrew").jobs;
    assert.ok(!JSON.stringify(download).includes(secret));
    assert.ok(!JSON.stringify(publish).includes("FORMULAE_PUBLISH_KEY"));
    assert.deepEqual(
      publish.steps
        .filter((step) => JSON.stringify(step).includes(secret))
        .map(({ name }) => name),
      [
        "Check for the tap's token",
        "Checkout the tap's default branch",
        "Open a pull request with the staged formula",
      ],
    );
    assert.deepEqual(publish.permissions, { contents: "read" });
    const setup = setupList(rendered);
    assert.ok(setup.some((line) => line.includes(secret)));
    assert.ok(!setup.some((line) => line.includes("FORMULAE_PUBLISH_KEY")));
  });

  // A tap with one commit whose default branch refuses direct pushes, the
  // job's checkout of it, and a stand-in for gh that keeps the tap's pull
  // requests in a file. Nothing here reaches GitHub.
  const branch = "intentional-release/Formula/intentional";
  const tap = ({ settings = {}, pulls = [], refuseAutoMerge = 0 } = {}) => {
    const work = temp("homebrew-pull-request");
    const origin = join(work, "origin.git");
    const env = {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const git = (args, cwd = origin) =>
      passed(run("git", args, { cwd, env })).trim();
    git(["init", "--quiet", "--bare", "--initial-branch=main", origin], work);
    const seed = join(work, "seed");
    git(["clone", "--quiet", origin, seed], work);
    git(["commit", "--quiet", "--allow-empty", "-m", "Bootstrap tap"], seed);
    git(["push", "--quiet", "origin", "main"], seed);
    writeFileSync(
      join(origin, "hooks/update"),
      '#!/bin/sh\n[ "$1" != refs/heads/main ] || { echo "changes must be made through a pull request" >&2; exit 1; }\n',
      { mode: 0o755 },
    );
    const state = join(work, "pulls.json");
    const log = join(work, "gh.log");
    writeFileSync(state, JSON.stringify(pulls));
    writeFileSync(log, "");
    writeFileSync(join(work, "refusals"), String(refuseAutoMerge));
    writeFileSync(
      join(work, "settings.json"),
      JSON.stringify({
        allow_auto_merge: true,
        allow_squash_merge: true,
        ...settings,
      }),
    );
    executable(join(work, "gh"), [
      "set -euo pipefail",
      `printf '%s\\n' "$*" >>${log}`,
      'option() { local name="$1"; shift; while (($#)); do if [[ "$1" == "$name" ]]; then echo "$2"; return; fi; shift; done; }',
      'case "$1 $2" in',
      `  "pr list") jq -r "$(option --jq "$@")" ${state} ;;`,
      '  "pr create")',
      `    jq --arg title "$(option --title "$@")" '. + [{number: 7, url: "https://github.com/example/homebrew-tap/pull/7", isCrossRepository: false, title: $title}]' ${state} >${state}.new`,
      `    mv ${state}.new ${state}`,
      "    echo https://github.com/example/homebrew-tap/pull/7 ;;",
      `  "pr merge") n=$(cat ${work}/refusals); if ((n > 0)); then echo $((n - 1)) >${work}/refusals; echo "Pull request is in clean status" >&2; exit 1; fi ;;`,
      `  "api --silent") ;;`,
      `  "api repos/"*) cat ${work}/settings.json ;;`,
      '  *) echo "unexpected gh $*" >&2; exit 2 ;;',
      "esac",
    ]);
    const publish = (content, release = "app@1.2.3") => {
      const runner = mkdtempSync(join(work, "runner-"));
      mkdirSync(join(runner, "homebrew-formula"));
      writeFileSync(join(runner, "homebrew-formula/intentional.rb"), content);
      const checkout = join(runner, "tap");
      git(["clone", "--quiet", "--depth", "1", `file://${origin}`, checkout]);
      const step = workflow(rendered, "publish-homebrew").jobs.publish.steps.at(
        -1,
      );
      return run("bash", ["-euo", "pipefail", "-c", step.run], {
        cwd: checkout,
        env: {
          ...env,
          PATH: `${work}:${process.env.PATH}`,
          FORMULA: "Formula/intentional.rb",
          GITHUB_REPOSITORY: "example/project",
          GITHUB_WORKSPACE: rendered.target,
          RELEASE: release,
          RUNNER_TEMP: runner,
          TAP: "example/homebrew-tap",
          TAP_RETRY_SECONDS: "0",
        },
      });
    };
    return {
      git,
      publish,
      seed,
      calls: () => readFileSync(log, "utf8").trim().split("\n"),
      called: (prefix) =>
        readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line.startsWith(prefix)),
      held: (ref = branch) => git(["show", `${ref}:Formula/intentional.rb`]),
      tip: () => git(["rev-parse", branch]),
    };
  };

  test("opens a pull request with the tested bytes and asks for auto-merge", () => {
    const { git, publish, held, tip, called } = tap();
    const formula = "class Intentional < Formula\nend\n";
    passed(publish(formula));
    assert.equal(
      git(["rev-parse", `${branch}:Formula/intentional.rb`]),
      createHash("sha1")
        .update(`blob ${formula.length}\0${formula}`)
        .digest("hex"),
    );
    assert.equal(held(), formula.trim());
    assert.deepEqual(git(["log", "--format=%s", branch]).split("\n"), [
      "Publish example/project app@1.2.3",
      "Bootstrap tap",
    ]);
    assert.equal(git(["log", "--format=%s", "main"]), "Bootstrap tap");
    assert.equal(called("pr create").length, 1);
    assert.match(
      called("pr create")[0],
      new RegExp(`--repo example/homebrew-tap --base main --head ${branch} `),
    );
    assert.deepEqual(called("pr merge"), [
      `pr merge 7 --repo example/homebrew-tap --auto --squash --match-head-commit ${tip()}`,
    ]);
  });

  test("keeps the pull request and its commit when the job runs again", () => {
    const { publish, tip, called } = tap();
    passed(publish("one\n"));
    const first = tip();
    assert.match(passed(publish("one\n")), /already holds the staged formula/);
    assert.equal(tip(), first);
    assert.equal(called("pr create").length, 1);
  });

  test("moves an unmerged pull request to the next release", () => {
    const { git, publish, held, called } = tap();
    passed(publish("one\n"));
    passed(publish("two\n", "app@1.3.0"));
    assert.equal(held(), "two");
    // One formula commit on the tap's tip, not one per release.
    assert.equal(git(["rev-list", "--count", branch]), "2");
    assert.equal(called("pr create").length, 1);
    assert.ok(
      called("api --silent").at(-1).includes("example/project app@1.3.0"),
    );
  });

  test("leaves a newer pull request formula in place when an older release re-runs, and advances older tap PRs", () => {
    const { publish, held, tip, called } = tap();
    const earliest = 'class Intentional < Formula\n  version "1.1.0"\nend\n';
    const current = 'class Intentional < Formula\n  version "1.2.3"\nend\n';
    const newer = 'class Intentional < Formula\n  version "1.3.0"\nend\n';
    // Tap PR branch holds 1.1.0 (e.g. 1.3.0 was tagged and abandoned before publishing):
    // 1.2.3 still updates the tap PR to 1.2.3.
    passed(publish(earliest, "app@1.1.0"));
    passed(publish(current, "app@1.2.3"));
    assert.equal(held(), current.trim());

    // Once 1.3.0 reaches the tap PR branch, re-running 1.2.3 leaves 1.3.0 in place.
    passed(publish(newer, "app@1.3.0"));
    const newerTip = tip();
    const callsBefore = called("api --silent").length;
    const rerun = publish(current, "app@1.2.3");
    passed(rerun);
    assert.match(
      rerun.stdout,
      /::notice::Leaving tap branch .* at version 1\.3\.0/,
    );
    assert.equal(held(), newer.trim());
    assert.equal(tip(), newerTip);
    assert.equal(called("pr create").length, 1);
    assert.equal(called("api --silent").length, callsBefore);
  });

  test("leaves a newer URL-versioned pull request formula in place when an older release re-runs", () => {
    const urlFormula = (ver) => `class Intentional < Formula
  url "https://github.com/wyrd-company/intentional-cli/releases/download/${ver}/intentional-macos-arm64.tar.gz"
  on_linux do
    on_arm do
      url "https://github.com/wyrd-company/intentional-cli/releases/download/${ver}/intentional-linux-arm64.tar.gz"
    end
    on_intel do
      url "https://github.com/wyrd-company/intentional-cli/releases/download/${ver}/intentional-linux-x86_64.tar.gz"
    end
  end
end
`;
    const { publish, held, tip, called } = tap();
    passed(publish(urlFormula("0.6.5"), "0.6.5"));
    passed(publish(urlFormula("0.6.7"), "0.6.7"));
    assert.equal(held(), urlFormula("0.6.7").trim());
    const newerTip = tip();
    const callsBefore = called("api --silent").length;
    const rerun = publish(urlFormula("0.6.6"), "0.6.6");
    passed(rerun);
    assert.match(
      rerun.stdout,
      /::notice::Leaving tap branch .* at version 0\.6\.7/,
    );
    assert.equal(held(), urlFormula("0.6.7").trim());
    assert.equal(tip(), newerTip);
    assert.equal(called("api --silent").length, callsBefore);

    // Slash-containing GitHub Release tags (both cli/v0.6.7 and v0.6.7/cli) with versioned
    // platform asset names: re-running 0.6.6 must leave the open PR branch at 0.6.7.
    for (const tagFor of [(ver) => `cli/v${ver}`, (ver) => `v${ver}/cli`]) {
      const slashTagFormula = (ver) => `class Intentional < Formula
  url "https://github.com/wyrd-company/intentional-cli/releases/download/${tagFor(ver)}/intentional-${ver}-macos-arm64.tar.gz"
  sha256 "a6cf63de4c72be297411fbbd2a05f8dd6e8572902b4ba4f207cce3eb66f71d3c"

  on_linux do
    on_arm do
      url "https://github.com/wyrd-company/intentional-cli/releases/download/${tagFor(ver)}/intentional-${ver}-linux-arm64.tar.gz"
      sha256 "0be17d73731907874c0174ab058e3fb631f9540732643e375b0b2d6cb31c5370"
    end
    on_intel do
      url "https://github.com/wyrd-company/intentional-cli/releases/download/${tagFor(ver)}/intentional-${ver}-linux-x86_64.tar.gz"
      sha256 "54883c65d0ba1f951712b2650f38767a0637b388d04dd064527dfaf97af99b43"
    end
  end
end
`;
      const slashTap = tap();
      passed(slashTap.publish(slashTagFormula("0.6.7"), tagFor("0.6.7")));
      const slashTip = slashTap.git(["rev-parse", branch]);
      const slashCallsBefore = slashTap.called("api --silent").length;
      const slashRerun = slashTap.publish(
        slashTagFormula("0.6.6"),
        tagFor("0.6.6"),
      );
      passed(slashRerun);
      assert.match(
        slashRerun.stdout,
        /::notice::Leaving tap branch .* at version 0\.6\.7/,
      );
      assert.equal(
        slashTap.git(["show", `${branch}:Formula/intentional.rb`]),
        slashTagFormula("0.6.7").trim(),
      );
      assert.equal(slashTap.git(["rev-parse", branch]), slashTip);
      assert.equal(slashTap.called("api --silent").length, slashCallsBefore);
    }
  });

  test("leaves a fork's pull request from a branch of the same name alone", () => {
    const { publish, called } = tap({
      pulls: [
        {
          number: 3,
          url: "https://github.com/example/homebrew-tap/pull/3",
          isCrossRepository: true,
        },
      ],
    });
    passed(publish("one\n"));
    assert.equal(called("pr create").length, 1);
    assert.match(called("pr merge")[0], /^pr merge 7 /);
  });

  test("leaves the merge to a person when the tap has no auto-merge", () => {
    const { publish, called } = tap({ settings: { allow_auto_merge: false } });
    assert.match(
      passed(publish("one\n")),
      /::notice::.*someone has to merge https:\/\/github\.com\/example\/homebrew-tap\/pull\/7/,
    );
    assert.deepEqual(called("pr merge"), []);
  });

  test("asks again while GitHub works out the pull request's state, then warns", () => {
    const settled = tap({ refuseAutoMerge: 2 });
    passed(settled.publish("one\n"));
    assert.equal(settled.called("pr merge").length, 3);
    const refused = tap({ refuseAutoMerge: 9 });
    assert.match(passed(refused.publish("one\n")), /::warning::/);
    assert.equal(refused.called("pr merge").length, 5);
  });

  test("merges with a method the tap allows", () => {
    const { publish, called } = tap({
      settings: { allow_squash_merge: false, allow_merge_commit: true },
    });
    passed(publish("one\n"));
    assert.match(called("pr merge")[0], / --auto --merge /);
  });

  test("fails plainly when the tap refuses the branch", () => {
    const { git, publish, calls } = tap();
    writeFileSync(
      join(git(["rev-parse", "--absolute-git-dir"]), "hooks/update"),
      "#!/bin/sh\nexit 1\n",
      { mode: 0o755 },
    );
    const result = publish("one\n");
    assert.equal(result.status, 1);
    assert.match(result.stdout, /::error::example\/homebrew-tap refused/);
    assert.ok(!calls().some((call) => call.startsWith("pr create")));
  });

  test("does nothing when the tap already serves the formula", () => {
    const { git, publish, seed, calls } = tap();
    mkdirSync(join(seed, "Formula"));
    writeFileSync(join(seed, "Formula/intentional.rb"), "one\n");
    git(["add", "--", "Formula"], seed);
    git(["commit", "--quiet", "-m", "Merge the formula"], seed);
    const hook = join(git(["rev-parse", "--absolute-git-dir"]), "hooks/update");
    writeFileSync(hook, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    git(["push", "--quiet", "origin", "main"], seed);
    assert.match(passed(publish("one\n")), /already matches/);
    assert.deepEqual(calls(), [""]);
  });
});
