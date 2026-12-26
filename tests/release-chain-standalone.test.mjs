import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  actionlint,
  actionsRenderedFor,
  applied,
  intentionalAnswers,
  intentionalModel,
  render,
  scratch,
  templateActions,
} from "./fixtures/release-chain/render.mjs";

// Renders the standalone chain, checks the job graph and permissions of the
// release's run, and runs its claim and end jobs and its checks of the staged
// files against Git repositories and a stand-in gh.

const offered = ["github-release", "homebrew", "github-action-major-tag"];

// Intentional's answers on the standalone chain, with the targets given.
const standaloneAnswers = (targets, overrides = {}) => ({
  ...intentionalAnswers,
  targets,
  github_action_from_release: targets.includes("github-release"),
  ...overrides,
});
const renderStandalone = (targets, overrides) =>
  applied({
    release_model: intentionalModel,
    ...standaloneAnswers(targets, overrides),
  });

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

// Git as a fresh runner has it: no user or system configuration.
const gitHome = mkdtempSync(join(scratch, "standalone-git-home-"));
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

const workflowOf = (rendered, file) =>
  JSON.parse(
    ok("yq", [
      "-o=json",
      ".",
      join(rendered.target, ".github/workflows", file),
    ]),
  );
const triggers = (workflow) =>
  typeof workflow.on === "string"
    ? [workflow.on]
    : Array.isArray(workflow.on)
      ? workflow.on
      : Object.keys(workflow.on ?? {});

// The permissions a called workflow's jobs ask for together: each scope at
// the highest level any job asks for it.
const levels = { none: 0, read: 1, write: 2 };
const permissionsAskedFor = (workflow) => {
  const asked = {};
  for (const job of Object.values(workflow.jobs)) {
    assert.equal(typeof job.permissions, "object", "each job sets its own");
    for (const [scope, level] of Object.entries(job.permissions)) {
      if ((levels[level] ?? 0) > (levels[asked[scope]] ?? 0))
        asked[scope] = level;
    }
  }
  return asked;
};

const targetSets = [];
for (let mask = 0; mask < 2 ** offered.length; mask += 1)
  targetSets.push(offered.filter((_, index) => mask & (2 ** index)));

describe("the standalone release's run", () => {
  test("passes the recorded retention choice to the fallback publisher", () => {
    const rendered = renderStandalone(["npm", "github-release"], {
      keep_staged_files: true,
    });
    const [application] = rendered.read(".toha.json").applications;
    assert.equal(application.answers.keep_staged_files, true);
    const release = workflowOf(rendered, "release.yml");
    const notes = release.jobs["publish-notes"];
    assert.match(
      notes.if,
      /!fromJSON\(inputs.plan\).targets\['github-release'\]/,
    );
    assert.equal(notes.steps[1].env.KEEP_STAGED_FILES, "true");
    actionlint(rendered.target);
  });

  test("has the jobs, conditions, permissions and secrets standalone-run gives, for every set of targets", () => {
    for (const targets of targetSets) {
      for (const follows of [true, false]) {
        const rendered = renderStandalone(targets, {
          announce: false,
          homebrew_from_release: follows,
          github_action_from_release:
            follows && targets.includes("github-release"),
        });
        actionlint(rendered.target);
        const plan = rendered.read(".github/intentional/plan.json");
        const release = workflowOf(rendered, "release.yml");
        const label = `${targets} follows=${follows}`;

        assert.deepEqual(triggers(release), ["workflow_dispatch"], label);
        assert.deepEqual(release.on.workflow_dispatch.inputs, {
          release: {
            description:
              "The release's version tag, of the release unit named first in its plan. Run the workflow at that tag.",
            required: true,
            type: "string",
          },
          plan: {
            description:
              "The release's plan, as JSON on one line, as version.yml passes it.",
            required: true,
            type: "string",
          },
        });
        assert.deepEqual(release.concurrency, {
          group: "intentional-release",
          "cancel-in-progress": false,
          queue: "max",
        });
        assert.deepEqual(release.permissions, {});

        const smokes = targets.map((target) => `smoke-${target}`);
        const publishes = targets.map((target) => `publish-${target}`);
        assert.deepEqual(
          Object.keys(release.jobs),
          ["claim", "build", ...smokes, ...publishes, "publish-notes", "end"],
          label,
        );
        const { claim, build, end } = release.jobs;
        assert.deepEqual(claim.permissions, { contents: "write" });
        assert.equal(claim.needs, undefined);
        assert.equal(build.needs, "claim");
        assert.equal(build.if, "needs.claim.outputs.claimed == 'true'");
        assert.deepEqual(build.with, { release: `\${{ inputs.release }}` });

        // Each job after build runs once claim claimed the release, the
        // build succeeded and no job it needs failed, and, for a target,
        // when the plan carries that target.
        const after = `!failure() && !cancelled() && needs.claim.outputs.claimed == 'true' && needs.build.result == 'success'`;
        for (const target of targets) {
          for (const id of [`smoke-${target}`, `publish-${target}`]) {
            assert.equal(
              release.jobs[id].if.replace(/\s+/g, " "),
              `${after} && fromJSON(inputs.plan).targets['${target}'].kind == '${target}'`,
              `${label} ${id}`,
            );
          }
          const smoke = release.jobs[`smoke-${target}`];
          assert.deepEqual(smoke.needs, ["claim", "build"]);
          assert.equal(smoke.uses, "./.github/workflows/smoke.yml");
          assert.deepEqual(smoke.with, {
            release: `\${{ inputs.release }}`,
            step: `smoked:${target}`,
            staged: `\${{ needs.build.outputs.staged }}`,
          });
          const publish = release.jobs[`publish-${target}`];
          assert.deepEqual(
            publish.needs,
            [
              "claim",
              "build",
              ...smokes,
              ...plan.targets[target].follows.map((name) => `publish-${name}`),
            ],
            `${label} ${target}`,
          );
          assert.equal(
            publish.uses,
            `./.github/workflows/publish-${target}.yml`,
          );
          assert.deepEqual(
            publish.with,
            target === "github-action-major-tag"
              ? {
                  release: `\${{ inputs.release }}`,
                  commit: `\${{ needs.build.outputs.commit }}`,
                }
              : {
                  release: `\${{ inputs.release }}`,
                  staged: `\${{ needs.build.outputs.staged }}`,
                },
          );
          assert.deepEqual(
            publish.secrets,
            target === "homebrew"
              ? { FORMULAE_PUBLISH_KEY: `\${{ secrets.FORMULAE_PUBLISH_KEY }}` }
              : undefined,
          );
        }
        // The GitHub Release goes public with its notes once everything else
        // is published, unless the plan's own target publishes it.
        const notes = release.jobs["publish-notes"];
        const publishers = ["claim", "build", ...smokes, ...publishes];
        const offersFiles = targets.includes("github-release");
        assert.deepEqual(notes.needs, publishers);
        assert.equal(
          notes.if.replace(/\s+/g, " "),
          offersFiles
            ? `${after} && !fromJSON(inputs.plan).targets['github-release']`
            : after,
        );
        assert.deepEqual(notes.permissions, { contents: "write" });
        assert.deepEqual(notes.steps[1], {
          env: {
            GH_TOKEN: `\${{ github.token }}`,
            RELEASE: `\${{ inputs.release }}`,
            PLAN: `\${{ inputs.plan }}`,
            STAGED: `\${{ needs.build.outputs.staged }}`,
          },
          run: `bash .github/actions/intentional-release/staged/publish-notes.sh "$RELEASE"`,
        });
        assert.deepEqual(end.needs, [...publishers, "publish-notes"]);
        assert.equal(end.if, after);
        assert.deepEqual(end.permissions, {
          contents: "write",
          actions: "write",
        });

        // Each calling job grants what its called workflow's jobs ask for,
        // and no more, and passes only inputs and secrets it declares.
        for (const [id, job] of Object.entries(release.jobs)) {
          if (job.uses === undefined) continue;
          const called = workflowOf(
            rendered,
            job.uses.replace("./.github/workflows/", ""),
          );
          assert.deepEqual(triggers(called), ["workflow_call"], id);
          assert.deepEqual(called.permissions, {}, id);
          assert.deepEqual(job.permissions, permissionsAskedFor(called), id);
          const declared = called.on.workflow_call.inputs;
          assert.deepEqual(
            Object.keys(job.with).sort(),
            Object.keys(declared).sort(),
            id,
          );
          assert.deepEqual(
            Object.keys(job.secrets ?? {}),
            Object.keys(called.on.workflow_call.secrets ?? {}),
            id,
          );
        }
        assert.deepEqual(build.permissions, {
          contents: "write",
          "id-token": "write",
          attestations: "write",
        });
      }
    }
  });

  test("calls each hook with its target dependencies, declared permissions, secrets and optional unit tag", () => {
    const rendered = renderStandalone(offered, {
      hooks: [
        "docs.site docs.yml intentional-docs follows=github-release,homebrew tag-input=ref permissions=contents:read,packages:write secrets=DOCS_KEY",
        "docs_dsite page.yaml intentional",
      ],
    });
    const workflows = join(rendered.target, ".github/workflows");
    writeFileSync(
      join(workflows, "docs.yml"),
      `on:
  workflow_call:
    inputs:
      ref:
        type: string
    secrets:
      DOCS_KEY:
        required: true
jobs:
  docs:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    steps:
      - run: echo "docs"
`,
    );
    writeFileSync(
      join(workflows, "page.yaml"),
      `on: workflow_call
jobs:
  page:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - run: echo "page"
`,
    );
    actionlint(rendered.target);
    const { jobs } = workflowOf(rendered, "release.yml");
    const docs = jobs["hook-docs_dsite"];
    const page = jobs["hook-docs__dsite"];
    const buildAndSmoke = [
      "claim",
      "build",
      ...offered.map((name) => `smoke-${name}`),
    ];
    assert.deepEqual(docs.needs, [
      ...buildAndSmoke,
      "publish-github-release",
      "publish-homebrew",
    ]);
    assert.deepEqual(page.needs, buildAndSmoke);
    assert.match(
      docs.if,
      /fromJSON\(inputs.plan\).hooks\['docs\.site'\].release_unit == 'intentional-docs'/,
    );
    assert.match(
      page.if,
      /fromJSON\(inputs.plan\).hooks\['docs_dsite'\].release_unit == 'intentional'/,
    );
    assert.equal(docs.uses, "./.github/workflows/docs.yml");
    assert.deepEqual(docs.with, {
      ref: `\${{ fromJSON(needs.claim.outputs.tags)['intentional-docs'] }}`,
    });
    assert.deepEqual(docs.secrets, { DOCS_KEY: `\${{ secrets.DOCS_KEY }}` });
    assert.deepEqual(docs.permissions, { contents: "read", packages: "write" });
    assert.equal(page.uses, "./.github/workflows/page.yaml");
    assert.equal(page.with, undefined);
    assert.equal(page.secrets, undefined);
    assert.deepEqual(page.permissions, { contents: "read" });

    const announcement = workflowOf(rendered, "announce.yml");
    assert.deepEqual(triggers(announcement), ["workflow_call"]);
    assert.deepEqual(
      jobs.announce.permissions,
      permissionsAskedFor(announcement),
    );
    assert.deepEqual(jobs.announce.with, { release: `\${{ inputs.release }}` });
    assert.deepEqual(jobs.announce.secrets, {
      INTENTIONAL_ANNOUNCEMENT_SECRET: `\${{ secrets.INTENTIONAL_ANNOUNCEMENT_SECRET }}`,
    });
    assert.deepEqual(jobs.announce.needs, [
      ...buildAndSmoke,
      ...offered.map((name) => `publish-${name}`),
      "hook-docs_dsite",
      "hook-docs__dsite",
      "publish-notes",
    ]);
    assert.deepEqual(jobs["publish-notes"].needs, [
      ...jobs.announce.needs.slice(0, -1),
    ]);
    assert.deepEqual(jobs.end.needs, [...jobs.announce.needs, "announce"]);
    const steps = announcement.jobs.announce.steps;
    const send = steps.at(-1);
    assert.deepEqual(send.env, jobs.announce.secrets);
    assert.ok(
      steps
        .slice(0, -1)
        .every((step) => !step.env?.INTENTIONAL_ANNOUNCEMENT_SECRET),
    );
  });

  test("prepares the public release URL and Markdown notes", () => {
    const rendered = renderStandalone(offered);
    const { steps } = workflowOf(rendered, "announce.yml").jobs.announce;
    const prepare = steps.find((step) => step.id === "announcement");
    const folder = temp("announcement");
    const notes = join(folder, "notes.md");
    const output = join(folder, "output");
    writeFileSync(notes, "## Changes\n\n- A release note.\n");
    writeFileSync(output, "");
    ok("bash", ["-c", prepare.run], {
      env: {
        NOTES: notes,
        STAGING_TAG: "app@1.0.0",
        GITHUB_OUTPUT: output,
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "example/app",
      },
    });
    const [urlLine, notesLine, ...body] = readFileSync(output, "utf8").split(
      "\n",
    );
    assert.equal(
      urlLine,
      "url=https://github.com/example/app/releases/tag/app%401.0.0",
    );
    assert.deepEqual(body, [
      "## Changes",
      "",
      "- A release note.",
      "",
      notesLine.slice(7),
      "",
    ]);
  });

  test("renders abandonment with only the permissions to delete refs and start version.yml", () => {
    const rendered = renderStandalone(offered, { announce: false });
    const abandon = workflowOf(rendered, "abandon.yml");
    const release = workflowOf(rendered, "release.yml");
    assert.deepEqual(triggers(abandon), ["workflow_dispatch"]);
    assert.deepEqual(Object.keys(abandon.on.workflow_dispatch.inputs), [
      "release",
    ]);
    assert.equal(abandon.on.workflow_dispatch.inputs.release.required, true);
    assert.deepEqual(abandon.concurrency, release.concurrency);
    assert.match(
      rendered.text(".github/workflows/abandon.yml"),
      /up to 100 runs waiting/,
    );
    assert.deepEqual(abandon.permissions, {});
    assert.deepEqual(Object.keys(abandon.jobs), ["abandon"]);
    assert.deepEqual(abandon.jobs.abandon.permissions, {
      contents: "write",
      actions: "write",
    });
    assert.equal(
      abandon.jobs.abandon.steps[0].with["persist-credentials"],
      false,
    );
    assert.equal(
      abandon.jobs.abandon.steps[1].run,
      'bash .github/actions/intentional-release/release/end.sh "$RELEASE" "$DEFAULT_BRANCH" abandon',
    );
  });

  test("claims the release first and ends it last, from the template's own scripts", () => {
    const release = workflowOf(renderStandalone(offered), "release.yml");
    for (const [id, script] of [
      ["claim", "claim.sh"],
      ["end", "end.sh"],
    ]) {
      const steps = release.jobs[id].steps;
      assert.match(steps[0].uses, /^actions\/checkout@[0-9a-f]{40}$/);
      assert.equal(steps[0].with["persist-credentials"], false);
      assert.equal(steps.length, 2);
      assert.match(
        steps[1].run,
        new RegExp(
          `^bash \\.github/actions/intentional-release/release/${script} `,
        ),
      );
      assert.equal(steps[1].env.GH_TOKEN, `\${{ github.token }}`);
    }
    assert.equal(
      release.jobs.end.steps[1].env.DEFAULT_BRANCH,
      `\${{ github.event.repository.default_branch }}`,
    );
  });

  test("checks the files it tests and publishes against the build's, and moves the major tag to the built commit", () => {
    const rendered = renderStandalone(offered);
    const build = workflowOf(rendered, "build.yml");
    assert.deepEqual(Object.keys(build.on.workflow_call.outputs), [
      "commit",
      "staged",
    ]);
    assert.equal(
      build.on.workflow_call.outputs.staged.value,
      `\${{ jobs.stage.outputs.staged }}`,
    );
    const stepNamed = (job, name) => {
      const index = job.steps.findIndex((step) => step.name === name);
      assert.ok(index >= 0, name);
      return index;
    };

    const smoke = workflowOf(rendered, "smoke.yml").jobs.download;
    const checked = stepNamed(smoke, "Check the files against the build's");
    assert.equal(
      checked,
      stepNamed(smoke, "Download files from the draft") + 1,
    );
    assert.match(smoke.steps[checked + 1].uses, /^actions\/upload-artifact@/);
    assert.equal(smoke.steps[checked].env.STAGED, `\${{ inputs.staged }}`);

    const release = workflowOf(rendered, "publish-github-release.yml").jobs
      .publish;
    assert.equal(
      stepNamed(release, "Check the draft against the build's files") + 1,
      stepNamed(release, "Publish the staged draft"),
    );

    const homebrew = workflowOf(rendered, "publish-homebrew.yml").jobs.download;
    assert.equal(
      stepNamed(homebrew, "Check the formula against the build's"),
      stepNamed(homebrew, "Download the staged formula") + 1,
    );

    const action = workflowOf(rendered, "publish-github-action-major-tag.yml")
      .jobs.publish;
    const point =
      action.steps[
        stepNamed(action, "Point the major tag at the release commit")
      ];
    assert.equal(point.env.COMMIT, `\${{ inputs.commit }}`);
    assert.match(point.run, /intentional-release\/in-flight/);
    assert.match(point.run, /re-run the failed jobs/);
    assert.doesNotMatch(point.run, /anchor|Retry/);
  });

  test("attests the staged files of a public repository, with the pinned action", () => {
    const stage = workflowOf(renderStandalone(offered), "build.yml").jobs.stage;
    const attest = stage.steps.at(-1);
    assert.match(
      attest.uses,
      /^actions\/attest-build-provenance@[0-9a-f]{40}$/,
    );
    assert.match(attest.if, /github\.event\.repository\.private == false/);
    assert.equal(
      attest.with["subject-path"],
      `\${{ runner.temp }}/prepared-release/files/*/*`,
    );
    assert.deepEqual(stage.permissions, {
      contents: "write",
      "id-token": "write",
      attestations: "write",
    });
  });

  // The publish tests run this script against a tap.
  test("publishes the formula, checking the blob it pushes and telling the person to re-run failed jobs", () => {
    const standalone = workflowOf(
      renderStandalone(offered),
      "publish-homebrew.yml",
    ).jobs.publish.steps.find(
      (step) => step.name === "Commit and push the staged formula",
    );
    assert.equal(standalone.if, "steps.current.outputs.proceed == 'true'");
    assert.doesNotMatch(standalone.run, /Retry on the release check/);
    assert.match(standalone.run, /re-run the failed jobs/i);
    assert.match(standalone.run, /holds_checked ""\n/);
  });

  test("selects the smoke files from the targets of the release being tested", () => {
    // The GitHub Release and the formula carry different release units, and
    // the formula downloads from the GitHub Release.
    const rendered = renderStandalone(["github-release", "homebrew"], {
      homebrew_unit: "intentional-docs",
      homebrew_from_release: true,
    });
    const smoke = workflowOf(rendered, "smoke.yml");
    const select = smoke.jobs.download.steps.find(
      (step) => step.id === "select",
    ).run;
    const selected = (targets) => {
      const output = join(temp("select"), "output");
      writeFileSync(output, "");
      const result = run("bash", ["-euo", "pipefail", "-c", select], {
        cwd: rendered.target,
        env: {
          GITHUB_OUTPUT: output,
          STEP: "smoked:homebrew",
          TARGETS: JSON.stringify(targets),
          VERSIONS: JSON.stringify({
            intentional: "1.2.0",
            "intentional-docs": "0.4.0",
          }),
        },
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return Object.fromEntries(
        readFileSync(output, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      );
    };
    // A release of the formula's unit alone stages the formula, and the
    // formula installs archives an earlier release published.
    assert.deepEqual(selected(["homebrew"]), {
      target: "homebrew",
      kind: "homebrew",
      version: "0.4.0",
      files: '["intentional.rb"]',
      archives: "false",
    });
    assert.equal(
      selected(["github-release", "homebrew"]).archives,
      "true",
      "a release of both units stages the archives the formula installs",
    );
    const install = smoke.jobs.homebrew.steps.at(-1);
    assert.equal(
      install.env.INTENTIONAL_RELEASE_FILES,
      `\${{ needs.download.outputs.archives == 'true' && format('{0}/staged/github-release', runner.temp) || '' }}`,
    );
    assert.equal(
      smoke.jobs.download.outputs.archives,
      `\${{ steps.select.outputs.archives }}`,
    );
  });

  test("reads no draft in a render whose only target is the Action's major tag", () => {
    const rendered = renderStandalone(["github-action-major-tag"]);
    const smoke = workflowOf(rendered, "smoke.yml");
    const release = workflowOf(rendered, "release.yml");
    assert.deepEqual(smoke.jobs.download.permissions, { contents: "read" });
    assert.deepEqual(
      release.jobs["smoke-github-action-major-tag"].permissions,
      {
        contents: "read",
      },
    );
    for (const targets of [["github-release"], ["homebrew"]]) {
      assert.deepEqual(
        workflowOf(renderStandalone(targets), "smoke.yml").jobs.download
          .permissions,
        { contents: "write" },
        `${targets}`,
      );
    }
  });
});

describe("the standalone Homebrew publisher", () => {
  // A tap, as a bare repository, its checkout and the checked formula, as
  // the publish job has them.
  const publisher = (formula) => {
    const work = temp("tap");
    const origin = join(work, "origin.git");
    const tap = join(work, "tap");
    ok("git", ["init", "--quiet", "--bare", origin]);
    ok("git", ["clone", "--quiet", origin, tap]);
    writeFileSync(join(tap, ".gitattributes"), "*.rb text eol=lf\n");
    ok("git", ["add", ".gitattributes"], { cwd: tap });
    ok("git", ["commit", "--quiet", "-m", "Bootstrap tap"], { cwd: tap });
    ok("git", ["push", "--quiet", "origin", "HEAD:main"], { cwd: tap });
    mkdirSync(join(work, "homebrew-formula"));
    writeFileSync(join(work, "homebrew-formula", "app.rb"), formula);
    const rendered = renderStandalone(offered);
    const script = workflowOf(
      rendered,
      "publish-homebrew.yml",
    ).jobs.publish.steps.find(
      (step) => step.name === "Commit and push the staged formula",
    ).run;
    const push = () =>
      run("bash", ["-euo", "pipefail", "-c", script], {
        cwd: tap,
        env: {
          FORMULA: "Formula/app.rb",
          GITHUB_REPOSITORY: "example/app",
          GITHUB_WORKSPACE: rendered.target,
          RELEASE: "app@1.0.0",
          RUNNER_TEMP: work,
          TAP_RETRY_SECONDS: "0",
        },
      });
    const published = () =>
      run("git", ["rev-parse", "--verify", "--quiet", "main:Formula/app.rb"], {
        cwd: origin,
      }).stdout.trim();
    return { push, published, origin };
  };

  test("pushes the formula as the blob of the checked bytes, and finds it current on a re-run", () => {
    const formula = "class App < Formula\nend\n";
    const { push, published } = publisher(formula);
    const first = push();
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(
      published(),
      ok("git", ["hash-object", "--stdin"], { input: formula }),
    );
    const again = push();
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /already matches/);
  });

  test("refuses a tap whose attributes would store other bytes than the checked formula", () => {
    const { push, published } = publisher("class App < Formula\r\nend\r\n");
    const result = push();
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /::error::The tap's Git attributes change Formula\/app\.rb as Git stores it/,
    );
    assert.equal(published(), "");
  });
});

describe("the standalone stage action's helpers", () => {
  test("call no service", () => {
    const helpers = readFileSync(join(templateActions, "service.mjs"), "utf8");
    assert.doesNotMatch(helpers, /fetch|oidc|OIDC|https?:/);
  });

  test("give the rendered stage action what it imports", async () => {
    const { stagedFiles } = await import(
      pathToFileURL(
        join(actionsRenderedFor(standaloneAnswers(offered)), "stage/index.mjs"),
      )
    );
    const directory = mkdtempSync(join(scratch, "standalone-staged-"));
    mkdirSync(join(directory, "homebrew"));
    writeFileSync(join(directory, "homebrew", "app.rb"), "formula");
    assert.deepEqual(stagedFiles(directory), {
      homebrew: [
        {
          name: "app.rb",
          path: join(directory, "homebrew", "app.rb"),
          sha256: createHash("sha256").update("formula").digest("hex"),
        },
      ],
    });
  });
});

// The scripts the release's run uses, from a rendered repository.
const scripts = actionsRenderedFor(standaloneAnswers(offered));
const script = (path) => join(scripts, path);

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const temp = (label) => mkdtempSync(join(scratch, `standalone-${label}-`));

describe("the standalone cut's hook check", () => {
  const answers = (hooks) => ({
    release_model: intentionalModel,
    ...standaloneAnswers(offered, { hooks }),
  });

  test("the interview accepts 39 hooks and refuses 40", () => {
    const hooks = Array.from(
      { length: 40 },
      (_, index) => `hook-${index} hook.yml intentional`,
    );
    const accepted = render(answers(hooks.slice(1)));
    assert.equal(accepted.result.status, "applied");
    const refused = render(answers(hooks));
    assert.notEqual(refused.result.status, "applied");
    assert.match(JSON.stringify(refused.result), /at most 39 release hooks/);
  });

  test("refuses undeclared or omitted required hook secrets before tagging", () => {
    const rendered = applied(
      answers([
        "docs.site docs.yml intentional secrets=Docs_Key",
        "docs_dsite docs.yml intentional secrets=PAGE_KEY",
      ]),
    );
    const docs = join(rendered.target, ".github/workflows/docs.yml");
    const check = (secrets) => {
      writeFileSync(
        docs,
        `on:
  workflow_call:
    secrets:
${secrets}
jobs:
  docs: {runs-on: ubuntu-latest, steps: [{run: echo docs}]}
`,
      );
      return run("bash", [script("cut/hooks.sh"), rendered.target, "direct"]);
    };
    const valid = check(
      "      docs_key: {}\n      PAGE_KEY: {}\n      UNUSED: {}",
    );
    assert.equal(valid.status, 0, valid.stdout + valid.stderr);

    const undeclared = check("      DOCS_KEY: {}");
    assert.equal(undeclared.status, 1);
    assert.match(
      undeclared.stdout,
      /hook docs_dsite passes undeclared secrets: PAGE_KEY/,
    );
    assert.doesNotMatch(
      undeclared.stdout,
      /hook docs\.site passes undeclared secrets/,
    );

    const required = check(
      "      DOCS_KEY: {required: true}\n      PAGE_KEY: {}",
    );
    assert.equal(required.status, 1);
    assert.match(
      required.stdout,
      /hook docs_dsite omits required secrets: DOCS_KEY/,
    );
    assert.doesNotMatch(
      required.stdout,
      /hook docs\.site omits required secrets/,
    );
  });

  test("checks the declared tag input and names the hook that exceeds a reusable-workflow limit", () => {
    const rendered = applied(
      answers(["docs docs.yml intentional tag-input=ref"]),
    );
    const workflows = join(rendered.target, ".github/workflows");
    const check = () =>
      run("bash", [script("cut/hooks.sh"), rendered.target, "direct"]);
    const docs = join(workflows, "docs.yml");
    const callable = `on:
  workflow_call:
    inputs:
      ref:
        type: string
jobs:
`;
    const job = "  docs: {runs-on: ubuntu-latest, steps: [{run: echo docs}]}\n";
    writeFileSync(docs, callable + job);
    const accepted = check();
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);

    writeFileSync(
      docs,
      callable.replace("type: string", "type: boolean") + job,
    );
    const badInput = check();
    assert.equal(badInput.status, 1);
    assert.match(badInput.stdout, /hook docs passes its tag to ref/);

    writeFileSync(
      docs,
      callable +
        Array.from(
          { length: 45 },
          (_, index) =>
            `  job-${index}: {uses: example/reusable/.github/workflows/job-${index}.yml@v1}\n`,
        ).join(""),
    );
    const count = check();
    assert.equal(count.status, 1);
    assert.match(
      count.stdout,
      /hook docs reaches .* past GitHub's limit of 50/,
    );

    for (let index = 3; index <= 11; index += 1) {
      writeFileSync(
        join(workflows, `nested-${index}.yml`),
        "on: workflow_call\njobs:\n" +
          (index === 11
            ? job
            : `  docs: {uses: ./.github/workflows/nested-${index + 1}.yml}\n`),
      );
    }
    writeFileSync(
      docs,
      `${callable}  docs: {uses: ./.github/workflows/nested-3.yml}\n`,
    );
    const depth = check();
    assert.equal(depth.status, 1);
    assert.match(
      depth.stdout,
      /hook docs reaches .*nested-11.yml at reusable-workflow level 11/,
    );
  });
});

describe("the check of downloaded files against the build's", () => {
  const staged = (files) =>
    JSON.stringify({
      targets: {
        "github-release": {
          files: Object.entries(files).map(([name, text]) => ({
            name,
            sha256: sha256(text),
          })),
        },
      },
    });
  const folderWith = (files) => {
    const folder = temp("downloaded");
    mkdirSync(join(folder, "github-release"));
    for (const [name, text] of Object.entries(files))
      writeFileSync(join(folder, "github-release", name), text);
    return folder;
  };
  const check = (folder, STAGED) =>
    run("bash", [script("staged/check-files.sh"), folder], {
      env: { STAGED },
    });

  test("passes files with the digests the build staged", () => {
    const files = { "app.tar.gz": "app", SHA256SUMS: "sums" };
    const result = check(folderWith(files), staged(files));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Each of the 2 downloaded files/);
  });

  test("refuses a changed file, naming it and both digests", () => {
    const result = check(
      folderWith({ "app.tar.gz": "changed" }),
      staged({ "app.tar.gz": "app" }),
    );
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      new RegExp(
        `::error::app\\.tar\\.gz on the draft has the digest ${sha256("changed")}, not ${sha256("app")}`,
      ),
    );
  });

  test("refuses a file the build did not stage, and an empty or unreadable list", () => {
    const extra = check(
      folderWith({ "app.tar.gz": "app", "extra.zip": "x" }),
      staged({ "app.tar.gz": "app" }),
    );
    assert.equal(extra.status, 1);
    assert.match(extra.stdout, /extra\.zip, with the digest [0-9a-f]{64}/);
    const empty = check(temp("empty"), staged({ "app.tar.gz": "app" }));
    assert.equal(empty.status, 1);
    assert.match(empty.stdout, /No file was downloaded/);
    const unreadable = check(folderWith({ "app.tar.gz": "app" }), "[]");
    assert.equal(unreadable.status, 1);
    assert.match(unreadable.stdout, /list of staged files/);
  });
});

describe("the check of the draft against the build's files", () => {
  // A stand-in gh that serves releases, assets and asset bytes from a folder.
  const ghFolder = (releases, assets) => {
    const folder = temp("gh");
    const bin = join(folder, "bin");
    mkdirSync(bin);
    mkdirSync(join(folder, "assets"));
    writeFileSync(join(folder, "releases.json"), JSON.stringify(releases));
    writeFileSync(
      join(folder, "assets.json"),
      JSON.stringify(
        Object.keys(assets).map((name, index) => ({ id: index + 1, name })),
      ),
    );
    Object.values(assets).forEach((text, index) => {
      writeFileSync(join(folder, "assets", String(index + 1)), text);
    });
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/usr/bin/env bash",
        'last="${*: -1}"',
        'if [[ "$*" == *"--method DELETE"* && "$last" == */releases/assets/* ]]; then',
        '  id="${last##*/}"',
        '  jq --argjson id "$id" "map(select(.id != \\$id))" "$GH_FOLDER/assets.json" >"$GH_FOLDER/assets.json.new"',
        '  mv "$GH_FOLDER/assets.json.new" "$GH_FOLDER/assets.json"',
        "  exit 0",
        "fi",
        'case "$last" in',
        '  */releases\\?per_page=100) cat "$GH_FOLDER/releases.json" ;;',
        '  */assets\\?per_page=100) cat "$GH_FOLDER/assets.json" ;;',
        '  */releases/assets/*) cat "$GH_FOLDER/assets/${last##*/}" ;;',
        '  *) echo "unexpected gh $*" >&2; exit 1 ;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "gh"), 0o755);
    return folder;
  };
  const check = (folder, files) =>
    run("bash", [script("staged/check-draft.sh"), "app@1.0.0"], {
      env: {
        GH_FOLDER: folder,
        PATH: `${join(folder, "bin")}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "example/app",
        STAGED: JSON.stringify({
          targets: {
            "github-release": {
              files: Object.entries(files).map(([name, text]) => ({
                name,
                sha256: sha256(text),
              })),
            },
          },
        }),
      },
    });
  const draft = [{ id: 7, tag_name: "app@1.0.0", draft: true }];
  const built = { "app.tar.gz": "app", SHA256SUMS: "sums" };

  test("passes a draft holding exactly the staged files", () => {
    const result = check(ghFolder(draft, built), built);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /exactly the 2 files the build staged/);
  });

  test("refuses an extra, a missing or a changed asset, naming the digests", () => {
    const extra = check(
      ghFolder(draft, { ...built, "notes.txt": "untested" }),
      built,
    );
    assert.equal(extra.status, 1);
    assert.match(
      extra.stdout,
      new RegExp(`holds notes\\.txt, with the digest ${sha256("untested")}`),
    );
    const missing = check(ghFolder(draft, { "app.tar.gz": "app" }), built);
    assert.equal(missing.status, 1);
    assert.match(
      missing.stdout,
      new RegExp(`no longer holds SHA256SUMS, .* digest ${sha256("sums")}`),
    );
    const changed = check(
      ghFolder(draft, { ...built, "app.tar.gz": "swapped" }),
      built,
    );
    assert.equal(changed.status, 1);
    assert.match(
      changed.stdout,
      new RegExp(
        `app\\.tar\\.gz on the draft has the digest ${sha256("swapped")}, not ${sha256("app")}`,
      ),
    );
  });

  test("has nothing to check once the GitHub Release is public, and refuses two drafts", () => {
    const published = check(
      ghFolder([{ id: 7, tag_name: "app@1.0.0", draft: false }], {}),
      built,
    );
    assert.equal(published.status, 0, published.stdout + published.stderr);
    assert.match(published.stdout, /already public/);
    const two = check(
      ghFolder(
        [...draft, { id: 8, tag_name: "app@1.0.0", draft: true }],
        built,
      ),
      built,
    );
    assert.equal(two.status, 1);
    assert.match(two.stdout, /exactly one draft/);
  });

  test("deletes internal GHCR and Dev Container Feature descriptors before publishing and refuses unexpected ones", () => {
    const ghcrDesc =
      '{"image":"ghcr.io/example/app","candidate_tag":"candidate-abc","digest":"sha256:00"}';
    const featureDesc =
      '{"feature":"ghcr.io/example/feat","collection":"ghcr.io/example","candidate_tag":"candidate-abc","digest":"sha256:11","collection_digest":"sha256:22"}';
    const folder = ghFolder(draft, {
      ...built,
      "intentional-release-ghcr-image.json": ghcrDesc,
      "intentional-release-devcontainer-feature.json": featureDesc,
    });
    const staged = {
      targets: {
        "github-release": {
          files: Object.entries(built).map(([name, text]) => ({
            name,
            sha256: sha256(text),
          })),
        },
        ghcr: {
          files: [
            {
              name: "intentional-release-ghcr-image.json",
              sha256: sha256(ghcrDesc),
            },
          ],
        },
        "devcontainer-feature": {
          files: [
            {
              name: "intentional-release-devcontainer-feature.json",
              sha256: sha256(featureDesc),
            },
          ],
        },
      },
    };
    const runCheck = (dir, stagedData) =>
      run("bash", [script("staged/check-draft.sh"), "app@1.0.0"], {
        env: {
          GH_FOLDER: dir,
          PATH: `${join(dir, "bin")}:${process.env.PATH}`,
          GITHUB_REPOSITORY: "example/app",
          STAGED: JSON.stringify(stagedData),
        },
      });

    const first = runCheck(folder, staged);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.deepEqual(
      JSON.parse(readFileSync(join(folder, "assets.json"), "utf8")).map(
        ({ name }) => name,
      ),
      ["app.tar.gz", "SHA256SUMS"],
    );

    // A retry after internal descriptors are already deleted still passes.
    const retry = runCheck(folder, staged);
    assert.equal(retry.status, 0, retry.stdout + retry.stderr);

    // An unexpected file staged under ghcr is not deleted and fails the exact check.
    const badFolder = ghFolder(draft, {
      ...built,
      "unexpected-descriptor.json": "bad",
    });
    const bad = runCheck(badFolder, {
      targets: {
        ...staged.targets,
        ghcr: {
          files: [
            { name: "unexpected-descriptor.json", sha256: sha256("bad") },
          ],
        },
      },
    });
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /holds unexpected-descriptor\.json/);
  });
});

describe("publishing a GitHub Release without the github-release target", () => {
  // A stand-in gh that keeps the one GitHub Release in a file.
  const ghRelease = (release) => {
    const folder = temp("gh-release");
    const state = join(folder, "release.json");
    writeFileSync(state, JSON.stringify(release));
    writeFileSync(
      join(folder, "gh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'change() { jq -c "$@" <"$STATE" >"$STATE.new"; mv "$STATE.new" "$STATE"; }',
        'case "$1 $2" in',
        '  "release view")',
        '    if [[ "$*" != *" -- "* ]]; then',
        '      [[ -n "$LATEST" ]] || { echo "$MISSING" >&2; exit 1; }',
        '      printf "%s\\n" "$LATEST"',
        '    else cat "$STATE"; fi ;;',
        '  "release delete-asset")',
        `    if [[ "\${*: -1}" == "\${REFUSE:-}" ]]; then echo "HTTP 502" >&2; exit 1; fi`,
        `    change --arg name "\${*: -1}" '.assets |= map(select(.name != $name))' ;;`,
        `  "release edit") change --args '.isDraft = false | .edit = $ARGS.positional' -- "\${@:3}" ;;`,
        '  "api --paginate")',
        `    case "\${*: -1}" in`,
        `      */releases\\?per_page=100) jq '[{id: 7, tag_name: "app@1.0.0", draft: .isDraft}]' "$STATE" ;;`,
        `      */releases/7/assets\\?per_page=100) jq '.assets | to_entries | map({id: (.key + 1), name: .value.name})' "$STATE" ;;`,
        '      *) echo "unexpected gh $*" >&2; exit 1 ;;',
        "    esac ;;",
        '  "api -H")',
        `    id="\${*: -1}"; id="\${id##*/}"`,
        `    [[ "$(jq -r --argjson id "$id" '.assets[$id - 1].name' "$STATE")" == app-1.0.0.tgz ]]`,
        '    printf "%s" "$TARBALL" ;;',
        '  *) echo "unexpected gh $*" >&2; exit 1 ;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(join(folder, "gh"), 0o755);
    return {
      read: () => JSON.parse(readFileSync(state, "utf8")),
      publish: ({ version = "1.0.0", env = {} } = {}) =>
        run("bash", [script("staged/publish-notes.sh"), "app@1.0.0"], {
          env: {
            STATE: state,
            LATEST: "",
            MISSING: "release not found",
            TARBALL: "npm tarball",
            PATH: `${folder}:${process.env.PATH}`,
            GITHUB_REPOSITORY: "example/app",
            PLAN: JSON.stringify({
              units: [
                { id: "app", version, tag: "app@1.0.0" },
                { id: "docs", version: "2.0.0", tag: "docs@2.0.0" },
              ],
            }),
            STAGED: JSON.stringify({
              targets: {
                npm: {
                  files: [
                    { name: "app-1.0.0.tgz", sha256: sha256("npm tarball") },
                  ],
                },
                "cloudflare-worker": {
                  files: [
                    {
                      name: "cloudflare-worker-staging.tar.gz",
                      sha256: "b",
                    },
                  ],
                },
              },
            }),
            ...env,
          },
        }),
    };
  };
  const draft = {
    isDraft: true,
    assets: [
      { name: "app-1.0.0.tgz" },
      { name: "cloudflare-worker-staging.tar.gz" },
      { name: "from-a-hook.txt" },
    ],
  };
  const edit = (prerelease, ...flags) => [
    "--repo",
    "example/app",
    "--verify-tag",
    "--draft=false",
    `--prerelease=${prerelease}`,
    ...flags,
    "--",
    "app@1.0.0",
  ];

  test("deletes every file the build staged, keeps a hook's, and makes the draft public", () => {
    const release = ghRelease(draft);
    const result = release.publish();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(release.read(), {
      isDraft: false,
      assets: [{ name: "from-a-hook.txt" }],
      edit: edit(false),
    });
  });

  test("leaves GitHub's Latest label with the release unit that has it", () => {
    for (const [LATEST, ...flags] of [
      ["app@0.9.0"],
      ["docs@1.9.0-rc.1", "--latest=false"],
      ["2.4.0", "--latest=false"],
      ["other-app@0.9.0", "--latest=false"],
    ]) {
      const release = ghRelease(draft);
      const result = release.publish({ env: { LATEST } });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.deepEqual(release.read().edit, edit(false, ...flags), LATEST);
    }
  });

  test("only deletes the staged files from a GitHub Release a hook already made public", () => {
    const release = ghRelease({ ...draft, isDraft: false });
    const result = release.publish();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(release.read(), {
      isDraft: false,
      assets: [{ name: "from-a-hook.txt" }],
    });
  });

  for (const isDraft of [true, false]) {
    test(`keeps staged publish files, separately added files and notes on a ${isDraft ? "draft" : "hook-published release"} when requested`, () => {
      const original = { ...draft, isDraft, body: "Release notes" };
      const release = ghRelease(original);
      const result = release.publish({ env: { KEEP_STAGED_FILES: "true" } });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.deepEqual(release.read(), {
        ...original,
        isDraft: false,
        assets: [draft.assets[0], draft.assets[2]],
        ...(isDraft ? { edit: edit(false) } : {}),
      });
    });
  }

  test("leaves a draft unpublished if a staged file to be kept is missing or changed", () => {
    const missing = ghRelease({ ...draft, assets: draft.assets.slice(1) });
    const changed = ghRelease(draft);
    const env = { KEEP_STAGED_FILES: "true" };
    for (const [release, options, error] of [
      [missing, env, /no longer holds app-1\.0\.0\.tgz/],
      [
        changed,
        { ...env, TARBALL: "replaced" },
        /app-1\.0\.0\.tgz on the draft has the digest/,
      ],
    ]) {
      const result = release.publish({ env: options });
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout, error);
      assert.equal(release.read().isDraft, true);
    }
  });

  test("leaves the draft when GitHub cannot say which release is the latest", () => {
    const release = ghRelease(draft);
    const result = release.publish({ env: { MISSING: "HTTP 502" } });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /::error::.* the latest: HTTP 502/);
    assert.equal(release.read().isDraft, true);
  });

  test("publishes a draft without files, and a prerelease as one", () => {
    const release = ghRelease({ isDraft: true, assets: [] });
    const result = release.publish({
      version: "1.0.0-beta.1+build-2",
      env: { STAGED: '{"targets":{}}' },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(release.read().edit, edit(true));
  });

  test("deletes internal GHCR and Dev Container Feature descriptors even when KEEP_STAGED_FILES is true", () => {
    const release = ghRelease({
      isDraft: true,
      assets: [
        { name: "app-1.0.0.tgz" },
        { name: "intentional-release-ghcr-image.json" },
        { name: "intentional-release-devcontainer-feature.json" },
        { name: "from-a-hook.txt" },
      ],
    });
    const result = release.publish({
      env: {
        KEEP_STAGED_FILES: "true",
        STAGED: JSON.stringify({
          targets: {
            npm: {
              files: [{ name: "app-1.0.0.tgz", sha256: sha256("npm tarball") }],
            },
            ghcr: {
              files: [
                { name: "intentional-release-ghcr-image.json", sha256: "a" },
              ],
            },
            "devcontainer-feature": {
              files: [
                {
                  name: "intentional-release-devcontainer-feature.json",
                  sha256: "b",
                },
              ],
            },
          },
        }),
      },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(release.read().assets, [
      { name: "app-1.0.0.tgz" },
      { name: "from-a-hook.txt" },
    ]);
  });

  test("leaves the draft when a deletion fails, and a re-run finishes and then has nothing to do", () => {
    const release = ghRelease(draft);
    const failed = release.publish({
      env: { REFUSE: "cloudflare-worker-staging.tar.gz" },
    });
    assert.equal(failed.status, 1);
    assert.deepEqual(release.read(), {
      isDraft: true,
      assets: draft.assets.slice(1),
    });
    assert.equal(release.publish().status, 0);
    const published = release.read();
    assert.equal(published.isDraft, false);
    const again = release.publish();
    assert.equal(again.status, 0);
    assert.match(again.stdout, /already public/);
    assert.deepEqual(release.read(), published);
  });

  test("refuses to publish without the build's list of staged files", () => {
    for (const STAGED of ["", "[]"]) {
      const release = ghRelease(draft);
      assert.notEqual(release.publish({ env: { STAGED } }).status, 0);
      assert.deepEqual(release.read(), draft);
    }
  });
});

// A repository on GitHub, as a bare repository with a release commit tagged
// app@1.0.0, and the checkout of that tag a job runs in.
const releaseRepository = () => {
  const root = temp("repository");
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
  ok("git", ["remote", "add", "origin", origin], { cwd: work });
  ok("git", ["push", "--quiet", "origin", "main", "app@1.0.0"], { cwd: work });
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
  const mark = "refs/heads/intentional-release/in-flight";
  const claim = `refs/intentional-release/claim/${commit}`;
  // A server-side hook of the bare repository, such as one that refuses a
  // push the way a GitHub rule would.
  const hook = (name, body) => {
    const path = join(origin, "hooks", name);
    writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path, 0o755);
  };
  const env = (overrides = {}) => ({
    GITHUB_SHA: commit,
    GITHUB_RUN_ID: "111",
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
    mark,
    claim,
    remote,
    ref,
    hook,
    env,
    read,
    clear,
  };
};

describe("the claim job", () => {
  const plan = JSON.stringify({
    units: [
      { id: "app", version: "1.0.0", tag: "app@1.0.0" },
      { id: "docs", version: "2.0.0", tag: "docs@2.0.0" },
    ],
    targets: {},
  });
  const claim = (repository, env) =>
    run("bash", [script("release/claim.sh"), "app@1.0.0", plan], {
      cwd: repository.work,
      env: repository.env(env),
    });

  test("claims nothing for a release that is not in flight", () => {
    const repository = releaseRepository();
    const result = claim(repository);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(repository.read().output, "claimed=false\n");
    assert.match(
      repository.read().summary,
      /does not exist\. It ended or was abandoned/,
    );
    assert.equal(repository.ref(repository.claim), "");

    repository.remote(["update-ref", repository.mark, repository.earlier]);
    repository.clear();
    assert.equal(claim(repository).status, 0);
    assert.equal(repository.read().output, "claimed=false\n");
    assert.match(
      repository.read().summary,
      new RegExp(`points at ${repository.earlier}`),
    );
    assert.equal(repository.ref(repository.claim), "");
  });

  test("claims a release in flight with a parentless, empty record of its run, and holds it again on a later attempt", () => {
    const repository = releaseRepository();
    repository.remote(["update-ref", repository.mark, repository.commit]);
    const result = claim(repository);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(
      repository.read().output,
      'tags={"app":"app@1.0.0","docs":"docs@2.0.0"}\nclaimed=true\n',
    );
    const record = repository.ref(repository.claim);
    assert.match(record, /^[0-9a-f]{40}$/);
    assert.equal(
      repository.remote(["log", "-1", "--format=%P|%T|%s", record]),
      `|${repository.remote(["mktree"])}|Claim release app@1.0.0 at ${repository.commit} for workflow run 111`,
    );

    // A later attempt makes a record of its own, at another time, so its
    // push is refused and it reads the run the claim records.
    repository.clear();
    const again = claim(repository, {
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(
      repository.read().output,
      'tags={"app":"app@1.0.0","docs":"docs@2.0.0"}\nclaimed=true\n',
    );
    assert.match(again.stdout, /An earlier attempt of this run created/);
    assert.equal(repository.ref(repository.claim), record);
  });

  test("claims nothing while another run holds the release, and links that run", () => {
    const repository = releaseRepository();
    repository.remote(["update-ref", repository.mark, repository.commit]);
    assert.equal(claim(repository).status, 0);
    const record = repository.ref(repository.claim);
    repository.clear();
    const second = claim(repository, { GITHUB_RUN_ID: "222" });
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.equal(repository.read().output, "claimed=false\n");
    assert.match(
      repository.read().summary,
      /Run https:\/\/github\.com\/example\/app\/actions\/runs\/111 holds the release app@1\.0\.0/,
    );
    assert.equal(repository.ref(repository.claim), record);
  });

  test("gives up its claim when the release ends while it claims", () => {
    const repository = releaseRepository();
    repository.remote(["update-ref", repository.mark, repository.commit]);
    // The release ends, as end or abandon.yml would, once the claim lands.
    repository.hook("post-receive", `git update-ref -d ${repository.mark}`);
    const result = claim(repository);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(repository.read().output, "claimed=false\n");
    assert.match(
      repository.read().summary,
      /ended or was abandoned while this run claimed it/,
    );
    assert.equal(repository.ref(repository.claim), "");
  });

  test("refuses a run not at the release's tag, a plan for another release, and a claim that names no run", () => {
    const repository = releaseRepository();
    repository.remote(["update-ref", repository.mark, repository.commit]);
    const branch = claim(repository, { GITHUB_REF: "refs/heads/main" });
    assert.equal(branch.status, 1);
    assert.match(branch.stdout, /not at the release's version tag app@1\.0\.0/);
    const other = run(
      "bash",
      [
        script("release/claim.sh"),
        "app@1.0.0",
        JSON.stringify({ units: [{ id: "app", tag: "app@2.0.0" }] }),
      ],
      { cwd: repository.work, env: repository.env() },
    );
    assert.equal(other.status, 1);
    assert.match(other.stdout, /does not name app@1\.0\.0/);
    assert.equal(repository.read().output, "");

    const stray = ok(
      "git",
      ["commit-tree", repository.remote(["mktree"]), "-m", "Something else"],
      {
        cwd: repository.origin,
        input: "",
      },
    );
    repository.remote(["update-ref", repository.claim, stray]);
    const unnamed = claim(repository);
    assert.equal(unnamed.status, 1);
    assert.match(unnamed.stdout, /records no workflow run/);
  });
});

describe("the end job", () => {
  // A stand-in gh that logs its arguments and answers the dispatch, or fails
  // when GH_FAIL is set.
  const ghBin = () => {
    const folder = temp("end-gh");
    writeFileSync(
      join(folder, "gh"),
      [
        "#!/usr/bin/env bash",
        'printf \'%s\\n\' "$*" >>"$GH_LOG"',
        'if [[ -n "${GH_FAIL:-}" ]]; then echo "HTTP 422" >&2; exit 1; fi',
        'echo \'{"workflow_run_id":999,"html_url":"https://github.com/example/app/actions/runs/999"}\'',
        "",
      ].join("\n"),
    );
    chmodSync(join(folder, "gh"), 0o755);
    return folder;
  };
  const end = (repository, env = {}, args = ["app@1.0.0", "main"]) => {
    const bin = ghBin();
    const log = join(bin, "log");
    writeFileSync(log, "");
    const result = run("bash", [script("release/end.sh"), ...args], {
      cwd: repository.work,
      env: repository.env({
        PATH: `${bin}:${process.env.PATH}`,
        GH_LOG: log,
        ...env,
      }),
    });
    return { ...result, gh: readFileSync(log, "utf8") };
  };
  const dispatch =
    "api --method POST repos/example/app/actions/workflows/version.yml/dispatches -f ref=main -F return_run_details=true\n";
  const inFlight = () => {
    const repository = releaseRepository();
    repository.remote(["update-ref", repository.mark, repository.commit]);
    const record = ok(
      "git",
      ["commit-tree", repository.remote(["mktree"]), "-m", "Claim"],
      {
        cwd: repository.origin,
        input: "",
      },
    );
    repository.remote(["update-ref", repository.claim, record]);
    return repository;
  };

  test("deletes the mark and the claim, then starts version.yml, and does it again on a re-run", () => {
    const repository = inFlight();
    const result = end(repository);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(repository.ref(repository.mark), "");
    assert.equal(repository.ref(repository.claim), "");
    assert.equal(result.gh, dispatch);
    assert.match(
      repository.read().summary,
      /The release app@1\.0\.0 ended\. .*actions\/runs\/999/,
    );
    const again = end(repository);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /already deleted/);
    assert.equal(again.gh, dispatch);
  });

  test("abandons the commit of any version tag from main, even when main points elsewhere", () => {
    const repository = inFlight();
    ok("git", ["tag", "-a", "docs@2.0.0", "-m", "Docs", repository.commit], {
      cwd: repository.work,
    });
    ok("git", ["push", "origin", "refs/tags/docs@2.0.0"], {
      cwd: repository.work,
    });
    const env = {
      GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: repository.earlier,
    };
    const result = end(repository, env, ["docs@2.0.0", "main", "abandon"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(repository.ref(repository.mark), "");
    assert.equal(repository.ref(repository.claim), "");
    assert.equal(result.gh, dispatch);
    assert.match(repository.read().summary, /docs@2\.0\.0 was abandoned/);
  });

  test("refuses abandonment of an unknown tag or from another branch before making changes", () => {
    const repository = inFlight();
    for (const [ref, tag, message] of [
      [
        "refs/heads/main",
        "unknown",
        /Could not read the commit of the version tag unknown/,
      ],
      [
        "refs/heads/other",
        "app@1.0.0",
        /Run abandon.yml on the default branch main/,
      ],
    ]) {
      const result = end(repository, { GITHUB_REF: ref }, [
        tag,
        "main",
        "abandon",
      ]);
      assert.equal(result.status, 1);
      assert.match(result.stdout, message);
      assert.equal(repository.ref(repository.mark), repository.commit);
      assert.notEqual(repository.ref(repository.claim), "");
      assert.equal(result.gh, "");
    }
  });

  test("reports a successful abandonment no-op when the mark is absent or belongs to another release", () => {
    for (const marked of [false, true]) {
      const repository = inFlight();
      if (marked) {
        repository.remote(["update-ref", repository.mark, repository.earlier]);
      } else {
        repository.remote(["update-ref", "-d", repository.mark]);
      }
      const result = end(repository, { GITHUB_REF: "refs/heads/main" }, [
        "app@1.0.0",
        "main",
        "abandon",
      ]);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(
        repository.ref(repository.mark),
        marked ? repository.earlier : "",
      );
      assert.equal(repository.ref(repository.claim), "");
      assert.equal(result.gh, dispatch);
      const { summary } = repository.read();
      assert.match(summary, /Nothing was abandoned/);
      assert.doesNotMatch(summary, /The release app@1\.0\.0 was abandoned/);
      assert.ok(
        summary.includes(
          marked ? repository.earlier : "There was no in-flight mark",
        ),
      );
    }
  });

  test("leaves a mark that names another release's commit, with a warning", () => {
    const repository = inFlight();
    repository.remote(["update-ref", repository.mark, repository.earlier]);
    const result = end(repository);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(repository.ref(repository.mark), repository.earlier);
    assert.equal(repository.ref(repository.claim), "");
    assert.match(
      result.stdout,
      new RegExp(`::warning::.*points at ${repository.earlier}`),
    );
    assert.equal(result.gh, dispatch);
  });

  test("fails, naming the claim's full ref, when its deletion is refused", () => {
    const repository = inFlight();
    repository.hook(
      "pre-receive",
      'while read -r old new ref; do [[ "$ref" == refs/intentional-release/* ]] && exit 1; done; exit 0',
    );
    const result = end(repository, { GITHUB_REF: "refs/heads/main" }, [
      "app@1.0.0",
      "main",
      "abandon",
    ]);
    assert.equal(result.status, 1);
    assert.equal(repository.ref(repository.mark), "");
    assert.notEqual(repository.ref(repository.claim), "");
    assert.match(
      repository.read().summary,
      new RegExp(`git push origin :${repository.claim}`),
    );
    assert.equal(result.gh, "");
  });

  test("fails before the claim when the mark's deletion is refused, and when the dispatch fails", () => {
    const refused = inFlight();
    refused.hook(
      "pre-receive",
      'while read -r old new ref; do [[ "$ref" == refs/heads/* ]] && exit 1; done; exit 0',
    );
    const result = end(refused);
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /::error::Could not delete intentional-release\/in-flight/,
    );
    assert.notEqual(refused.ref(refused.mark), "");
    assert.notEqual(refused.ref(refused.claim), "");
    assert.equal(result.gh, "");

    const lost = inFlight();
    const failed = end(lost, { GH_FAIL: "1" });
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /Could not start version\.yml on main/);
    assert.equal(lost.ref(lost.mark), "");
    assert.equal(lost.ref(lost.claim), "");
  });
});
