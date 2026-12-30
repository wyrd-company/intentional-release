// Merge queues: the labels and triggers that let Mergify or GitHub's merge
// queue work beside the release chain, and who merges a publisher's pull
// request.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import {
  everyTargetAnswers,
  renderedWorkflows,
} from "./fixtures/release-chain/platform.mjs";
import {
  intentionalAnswers,
  intentionalModel,
  render,
  scratch,
  setupList,
} from "./fixtures/release-chain/render.mjs";

const pullRequests = {
  ...everyTargetAnswers,
  requires_pull_requests: true,
  release_contents_check: true,
  homebrew_pull_request: true,
  scoop_pull_request: true,
};

const run = (command, args, { cwd, env, input } = {}) => {
  const result = spawnSync(command, args, {
    cwd,
    input,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
    },
  });
  assert.ifError(result.error);
  return result;
};

// A gh that logs each call, with the body --input reads, and answers with
// the lines of shell given for the calls a script makes.
const fakeGh = (folder, cases) => {
  const log = join(folder, "gh.log");
  const gh = join(folder, "gh");
  writeFileSync(
    gh,
    `#!/usr/bin/env bash
printf '%s' "$*" >>${log}
if [[ "$*" == *"--input -"* ]]; then printf ' <<< %s' "$(jq -c .)" >>${log}; fi
printf '\\n' >>${log}
case "$*" in
${cases.join("\n")}
*) echo "unexpected gh $*" >&2; exit 2 ;;
esac
`,
  );
  chmodSync(gh, 0o755);
  return {
    env: { PATH: `${folder}:${process.env.PATH}` },
    calls: () =>
      existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
  };
};

describe("the release pull request", () => {
  const step = ({ workflows }) =>
    workflows["version.yml"].jobs.cut.steps.find(
      ({ name }) => name === "Open or update the release pull request",
    );
  const openWith = (labels, { open = false, missing = false } = {}) => {
    const { run: script, env } = step(
      renderedWorkflows({
        ...pullRequests,
        release_pr_labels: labels,
      }),
    );
    const folder = mkdtempSync(join(scratch, "release-pr-"));
    const gh = fakeGh(folder, [
      '*"git/ref/heads/main"*) echo base ;;',
      `"pr list"*) echo "${open ? "12" : ""}" ;;`,
      '"pr create"*) echo https://github.com/example/project/pull/12 ;;',
      '"pr edit"*) ;;',
      `*"/labels"*) exit ${missing ? 1 : 0} ;;`,
    ]);
    const result = run("bash", ["-euo", "pipefail", "-c", script], {
      env: {
        ...gh.env,
        BASE: "main",
        BASE_SHA: "base",
        TITLE: "chore(release): app 1.2.3",
        BODY_FILE: "/dev/null",
        GITHUB_REPOSITORY: "example/project",
        ...(env.LABELS && { LABELS: env.LABELS }),
      },
    });
    return { result, calls: gh.calls() };
  };
  const labelCall =
    'api --silent --method POST repos/example/project/issues/12/labels --input - <<< {"labels":["release","do not queue"]}';

  test("gets its labels when it is opened and each time it is updated", () => {
    for (const open of [false, true]) {
      const { result, calls } = openWith("release, do not queue", { open });
      assert.equal(result.status, 0, result.stderr);
      assert.match(calls.at(-2), open ? /^pr edit 12 / : /^pr create /);
      assert.equal(calls.at(-1), labelCall);
    }
  });

  test("fails the run, after it is updated, when a label cannot be added", () => {
    const { result, calls } = openWith("release", { missing: true });
    assert.equal(result.status, 1);
    assert.match(calls.at(-2), /^pr create /);
    assert.match(result.stdout, /::error::Could not add the labels release/);
  });

  test("calls no label API when no label is named", () => {
    const { result, calls } = openWith("");
    assert.equal(result.status, 0, result.stderr);
    assert.match(calls.at(-1), /^pr create /);
  });
});

describe("the required checks on a merge queue", () => {
  const { workflows } = renderedWorkflows(pullRequests);

  test("report on GitHub's merge groups", () => {
    for (const file of ["release-contents.yml", "cargo-config.yml"]) {
      assert.deepEqual(Object.keys(workflows[file].on), [
        "pull_request",
        "merge_group",
      ]);
    }
    // A repository that pushes to its default branch requires no such check.
    assert.deepEqual(
      Object.keys(
        renderedWorkflows(everyTargetAnswers).workflows["cargo-config.yml"].on,
      ),
      ["pull_request"],
    );
  });

  test("Release contents passes a merge group without checking it out", () => {
    // A merge group's event has no pull request and no head_ref.
    const steps = workflows["release-contents.yml"].jobs[
      "release-contents"
    ].steps.map(({ name, uses, if: condition }) => {
      const js = condition
        .replaceAll("github.head_ref", '""')
        .replaceAll("github.event.pull_request.head.repo.full_name", '""')
        .replaceAll("github.repository", '"example/project"');
      return [name ?? uses, new Function(`return ${js}`)()];
    });
    assert.deepEqual(
      steps.filter(([, runs]) => runs).map(([name]) => name),
      ["Pass a pull request that is not the release pull request"],
    );
    assert.doesNotMatch(
      JSON.stringify(workflows["release-contents.yml"]),
      /mergify|merge-queue\//i,
    );
  });
});

describe("a publisher's pull request", () => {
  const publishers = {
    homebrew: {
      script: "homebrew-pull-request.sh",
      file: "Formula/app.rb",
      variables: { TAP: "example/index", FORMULA: "Formula/app.rb" },
    },
    scoop: {
      script: "scoop-pull-request.sh",
      file: "bucket/app.json",
      variables: { BUCKET: "example/index", MANIFEST: "bucket/app.json" },
    },
  };
  const scripts = Object.fromEntries(
    ["homebrew", "scoop"].map((name) => {
      const { target } = renderedWorkflows({
        ...pullRequests,
        targets: ["github-release", name],
      });
      return [
        name,
        join(target, ".github/actions/intentional-release/publish"),
      ];
    }),
  );
  const publish = (name, env, { missing = false } = {}) => {
    const { script, file, variables } = publishers[name];
    const folder = mkdtempSync(join(scratch, `${name}-queue-`));
    const origin = join(folder, "origin.git");
    const checkout = join(folder, "checkout");
    const git = (args, cwd = checkout) => {
      const result = run("git", args, { cwd });
      assert.equal(result.status, 0, `git ${args}: ${result.stderr}`);
      return result.stdout.trim();
    };
    git(["init", "--quiet", "--bare", "-b", "main", origin], folder);
    git(["init", "--quiet", "-b", "main", checkout], folder);
    git(["commit", "--quiet", "--allow-empty", "-m", "Bootstrap"]);
    git(["remote", "add", "origin", origin]);
    git(["push", "--quiet", "origin", "main"]);
    mkdirSync(join(checkout, dirname(file)), { recursive: true });
    writeFileSync(join(checkout, file), '{"version": "1.2.3"}\n');
    git(["add", file]);
    git(["commit", "--quiet", "-m", "Publish"]);
    const gh = fakeGh(folder, [
      '"pr list"*) ;;',
      '"pr create"*) echo https://github.com/example/index/pull/7 ;;',
      `*"/labels"*) exit ${missing ? 1 : 0} ;;`,
      `"api repos/example/index") echo '{"allow_auto_merge":true,"allow_squash_merge":true}' ;;`,
      '"pr merge"*) ;;',
    ]);
    const result = run(
      "bash",
      [join(scripts[name], script), git(["rev-parse", `HEAD:${file}`])],
      {
        cwd: checkout,
        env: {
          ...gh.env,
          ...variables,
          RELEASE: "app@1.2.3",
          VERSION: "1.2.3",
          GITHUB_REPOSITORY: "example/project",
          ...env,
        },
      },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return {
      output: result.stdout,
      calls: gh.calls().map((call) => call.split(" --repo")[0]),
    };
  };
  const labelled =
    'api --silent --method POST repos/example/index/issues/7/labels --input - <<< {"labels":["release"]}';

  for (const name of Object.keys(publishers)) {
    test(`${name} asks GitHub to merge it, after its labels`, () => {
      const plain = publish(name, {});
      assert.deepEqual(plain.calls, [
        "pr list",
        "pr create",
        "api repos/example/index",
        "pr merge 7",
      ]);
      const { calls } = publish(name, { LABELS: '["release"]' });
      assert.deepEqual(calls.slice(-3), [
        labelled,
        "api repos/example/index",
        "pr merge 7",
      ]);
    });

    test(`${name} leaves the merge to a queue, without a warning`, () => {
      const { output, calls } = publish(name, {
        LABELS: '["release"]',
        MERGE_MODE: "none",
      });
      assert.deepEqual(calls, ["pr list", "pr create", labelled]);
      assert.doesNotMatch(output, /::(warning|notice|error)/);
    });

    test(`${name} warns, and still publishes, when a label is missing`, () => {
      const { output, calls } = publish(
        name,
        { LABELS: '["release"]' },
        { missing: true },
      );
      assert.match(output, /::warning::Could not add the labels release/);
      assert.equal(calls.at(-1), "pr merge 7");
    });
  }

  test("takes its labels and merge mode from its own answers", () => {
    const { workflows } = renderedWorkflows({
      ...pullRequests,
      homebrew_pull_request_labels: "queue",
      homebrew_pull_request_merge_mode: "none",
      scoop_pull_request_labels: "bucket, windows",
    });
    const env = (file) => workflows[file].jobs.publish.steps.at(-1).env;
    assert.equal(env("publish-homebrew.yml").LABELS, '["queue"]');
    assert.equal(env("publish-homebrew.yml").MERGE_MODE, "none");
    assert.equal(env("publish-scoop.yml").LABELS, '["bucket","windows"]');
    assert.equal(env("publish-scoop.yml").MERGE_MODE, undefined);
  });
});

describe("the merge queue setup", () => {
  const setup = (answers) =>
    setupList(renderedWorkflows({ ...pullRequests, ...answers }).result).join(
      "\n",
    );

  test("leaves the release pull request out of the queue", () => {
    const text = setup({ release_pr_labels: "release" });
    assert.match(text, /head != intentional-release\/next/);
    assert.match(text, /checks pull requests in place/);
    assert.match(text, /Create the label release in this repository/);
    assert.doesNotMatch(
      setup({ release_contents_check: false }),
      /checks pull requests in place/,
    );
    assert.doesNotMatch(
      setup({
        requires_pull_requests: false,
        release_contents_check: undefined,
      }),
      /merge queue/,
    );
  });

  test("excludes the release pull request by its branch, whatever labels it gets", () => {
    // version.yml opens the pull request before it can label it, so a rule that
    // reads only the label can queue it in between.
    const answers = { release_pr_labels: "release" };
    assert.match(
      setup(answers),
      /label release in this repository\. .*in addition to its branch, never in place of it/,
    );
    const { run: script } = renderedWorkflows({
      ...pullRequests,
      ...answers,
    }).workflows["version.yml"].jobs.cut.steps.find(
      ({ name }) => name === "Open or update the release pull request",
    );
    assert.ok(script.indexOf("gh pr create") < script.indexOf("/labels"));
    assert.match(script, /by its branch, intentional-release\/next/);
  });

  test("asks for auto-merge only where the release uses it", () => {
    const text = setup({
      homebrew_pull_request_merge_mode: "none",
      homebrew_pull_request_labels: "queue",
    });
    assert.doesNotMatch(text, /Allow auto-merge in the settings of/);
    // Mergify merges nothing that no protection rule of the tap covers.
    assert.match(
      text,
      /turn on Merge Protections there, add a protection rule that covers the pull request, and match the label queue in auto_merge_conditions/,
    );
    assert.match(text, /Turn on Allow auto-merge on wyrd-company\/scoop-tools/);
  });

  test("refuses labels GitHub cannot hold and unknown merge modes", () => {
    for (const [question, value] of [
      ["release_pr_labels", "one,,two"],
      ["release_pr_labels", "a".repeat(51)],
      ["homebrew_pull_request_labels", "line\nbreak"],
      ["scoop_pull_request_labels", ","],
      ["homebrew_pull_request_merge_mode", "mergify"],
      ["scoop_pull_request_merge_mode", "auto"],
    ]) {
      const { result } = render({
        release_model: intentionalModel,
        ...intentionalAnswers,
        ...pullRequests,
        [question]: value,
      });
      assert.notEqual(result.status, "applied", `${question}: ${value}`);
      assert.match(JSON.stringify(result), new RegExp(question));
    }
  });
});
