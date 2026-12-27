import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
  filesIn,
  intentionalModel,
  render,
  scratch,
  setupList,
} from "./fixtures/release-chain/render.mjs";

const temp = (prefix = "infra-") => mkdtempSync(join(scratch, prefix));
const run = (command, args, cwd, env) =>
  spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
const pass = (result) =>
  assert.equal(result.status, 0, result.stdout + result.stderr);
const fail = (result, pattern) => {
  assert.notEqual(result.status, 0, `expected failure: ${result.stdout}`);
  if (pattern) assert.match(result.stdout + result.stderr, pattern);
};
const workflowOf = (rendered, file) =>
  JSON.parse(
    execFileSync("yq", [
      "-o=json",
      ".",
      join(rendered.target, ".github/workflows", file),
    ]),
  );

function setupBareAndClone() {
  const dir = temp("infra-git-");
  const bare = join(dir, "origin.git");
  const work = join(dir, "work");
  pass(run("git", ["init", "--bare", "-b", "main", bare], dir));
  pass(run("git", ["clone", bare, work], dir));
  pass(run("git", ["config", "user.name", "Test"], work));
  pass(run("git", ["config", "user.email", "test@example.com"], work));
  mkdirSync(join(work, "infra"), { recursive: true });
  writeFileSync(
    join(work, "infra/main.tf"),
    'resource "null_resource" "a" {}\n',
  );
  writeFileSync(join(work, "app.txt"), "v1\n");
  pass(run("git", ["add", "."], work));
  pass(run("git", ["commit", "-m", "initial infra A"], work));
  pass(run("git", ["push", "-u", "origin", "main"], work));
  const commitA = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: work,
    encoding: "utf8",
  }).trim();
  const treeA = execFileSync("git", ["rev-parse", "HEAD:infra"], {
    cwd: work,
    encoding: "utf8",
  }).trim();
  return { dir, bare, work, commitA, treeA };
}

function parseOutputs(file) {
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const eq = line.indexOf("=");
        return [line.slice(0, eq), line.slice(eq + 1)];
      }),
  );
}

describe("Infrastructure stall gate (#221)", () => {
  const renderedCF = applied({
    release_model: intentionalModel,
    targets: [],
    announce: false,
    deploy_target: "cloudflare-worker",
    cloudflare_worker_unit: "intentional-docs",
    cloudflare_worker_verify: "./verify",
    infra_gate: true,
    infra_path: "infra",
    infra_workflow: "terraform.yml",
    approval: true,
    approval_path: "service",
  });
  const infraDir = join(
    renderedCF.target,
    ".github/actions/intentional-release/infra",
  );
  const endScript = join(
    renderedCF.target,
    ".github/actions/intentional-release/release/end.sh",
  );

  test("renders valid infra-gate jobs and pre-mutate re-checks for Cloudflare and GitHub Pages", () => {
    for (const deploy of ["cloudflare-worker", "github-pages"]) {
      for (const path of [false, "github-environment", "service"]) {
        const rendered = applied({
          release_model: intentionalModel,
          targets: [],
          announce: false,
          deploy_target: deploy,
          ...(deploy === "cloudflare-worker"
            ? {
                cloudflare_worker_unit: "intentional-docs",
                cloudflare_worker_verify: "./verify",
              }
            : {
                github_pages_unit: "intentional-docs",
                github_pages_build: "./.github/actions/build-site",
                github_pages_smoke: "./.github/actions/smoke-site",
              }),
          infra_gate: true,
          infra_path: "infra",
          infra_workflow: "terraform.yml",
          approval: !!path,
          ...(path ? { approval_path: path } : {}),
        });
        actionlint(rendered.target);
        const scripts = [
          "common.sh",
          "begin-apply.sh",
          "check-in-flight.sh",
          "record-applied.sh",
          "check-applied.sh",
          "resume-stalled.sh",
        ].map((name) =>
          join(
            rendered.target,
            ".github/actions/intentional-release/infra",
            name,
          ),
        );
        execFileSync("shellcheck", scripts);

        const release = workflowOf(rendered, "release.yml").jobs;
        const service = path === "service";
        const finish = service
          ? workflowOf(rendered, "promote.yml").jobs
          : release;

        if (deploy === "cloudflare-worker") {
          assert.ok(release["infra-gate-staging"]);
          assert.deepEqual(release["infra-gate-staging"].permissions, {
            contents: "read",
          });
          assert.equal(release["infra-gate-staging"].environment, undefined);
          assert.ok(
            release["deploy-staging"].needs.includes("infra-gate-staging"),
          );
          assert.ok(finish["infra-gate-production"]);
          assert.ok(
            finish["deploy-production"].needs.includes("infra-gate-production"),
          );
          const deployWf = workflowOf(
            rendered,
            "deploy-cloudflare-worker.yml",
          ).jobs;
          assert.ok(
            deployWf.deploy.steps.some((s) =>
              s.run?.includes("infra/check-applied.sh"),
            ),
          );
        } else {
          assert.ok(finish["infra-gate-github-pages"]);
          assert.deepEqual(finish["infra-gate-github-pages"].permissions, {
            contents: "read",
          });
          assert.ok(
            finish["deploy-github-pages"].needs.includes(
              "infra-gate-github-pages",
            ),
          );
          const deployWf = workflowOf(rendered, "deploy-github-pages.yml").jobs;
          assert.equal(deployWf.deploy.permissions.contents, "read");
          assert.ok(
            deployWf.deploy.steps.some((s) =>
              s.run?.includes("infra/check-applied.sh"),
            ),
          );
        }

        const abandon = workflowOf(rendered, "abandon.yml").jobs.abandon;
        const endEnv = abandon.steps.find((s) => s.run?.includes("end.sh")).env;
        assert.equal(endEnv.INFRA_PATH, "infra");
        assert.equal(endEnv.INFRA_WORKFLOW, "terraform.yml");
        assert.match(setupList(rendered.result).join("\n"), /begin-apply\.sh/);
      }
    }
  });

  test("validates infra_path and refuses infra_workflow colliding with chain workflows", () => {
    const base = {
      release_model: intentionalModel,
      targets: [],
      announce: false,
      deploy_target: "cloudflare-worker",
      cloudflare_worker_unit: "intentional-docs",
      cloudflare_worker_verify: "./verify",
      infra_gate: true,
    };
    for (const badPath of [
      "/infra",
      "infra/",
      "../infra",
      "a/./infra",
      "a//b",
      "C:/infra",
      "a\\b",
    ]) {
      assert.notEqual(
        render({ ...base, infra_path: badPath }).result.status,
        "applied",
        badPath,
      );
    }
    for (const colliding of ["release.yml", "deploy-cloudflare-worker.yml"]) {
      assert.notEqual(
        render({ ...base, infra_workflow: colliding }).result.status,
        "applied",
        colliding,
      );
    }
    // When infra_gate is false, infra scripts are not rendered.
    const disabled = applied({ ...base, infra_gate: false });
    assert.ok(
      !filesIn(disabled.target).some((f) =>
        f.startsWith(".github/actions/intentional-release/infra/"),
      ),
    );
  });

  test("interleaving 1: rollback and apply-to-record window (defer before write vs block while applying)", () => {
    const { dir, work, commitA } = setupBareAndClone();
    const out = join(dir, "out");
    writeFileSync(out, "");

    // Record initial infra/staging = A via zero-diff.
    pass(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitA,
          "--mode=zero-diff",
          "--expected-infra-oid=",
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    pass(
      run(
        "bash",
        [join(infraDir, "check-applied.sh"), "staging", "infra"],
        work,
      ),
    );

    // Commit B modifies infra/.
    writeFileSync(
      join(work, "infra/main.tf"),
      'resource "null_resource" "b" {}\n',
    );
    pass(run("git", ["commit", "-am", "infra B"], work));
    pass(run("git", ["push", "origin", "main"], work));
    const commitB = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: work,
      encoding: "utf8",
    }).trim();

    // B acquires lease before rollback A cuts in-flight.
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [join(infraDir, "begin-apply.sh"), "staging", "infra", commitB, "--ci"],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    const { proceed, "lease-oid": leaseB } = parseOutputs(out);
    assert.equal(proceed, "true");
    assert.match(leaseB, /^[0-9a-f]{40}$/);

    // Rollback release A cuts in-flight at commitA.
    pass(
      run(
        "git",
        [
          "push",
          "origin",
          `${commitA}:refs/heads/intentional-release/in-flight`,
        ],
        work,
      ),
    );

    // Path (a): check-in-flight.sh detects A != B before cloud write -> conflict=true (exit 0).
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [
          join(infraDir, "check-in-flight.sh"),
          "infra",
          commitB,
          "--environment",
          "staging",
          "--lease-oid",
          leaseB,
          "--ci",
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    assert.equal(parseOutputs(out).conflict, "true");

    // While lease is still held, A's check-applied.sh MUST fail.
    pass(run("git", ["checkout", "--quiet", commitA], work));
    fail(
      run(
        "bash",
        [join(infraDir, "check-applied.sh"), "staging", "infra"],
        work,
      ),
      /apply lease.*is active/,
    );

    // If B had already applied, atomic --mode=applied writes B and deletes lease; A stays stalled on B != A.
    pass(run("git", ["checkout", "--quiet", "main"], work));
    pass(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitB,
          "--mode=applied",
          "--lease-oid",
          leaseB,
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    pass(run("git", ["checkout", "--quiet", commitA], work));
    fail(
      run(
        "bash",
        [join(infraDir, "check-applied.sh"), "staging", "infra"],
        work,
      ),
      /differs from/,
    );
    pass(run("git", ["checkout", "--quiet", commitB], work));
    pass(
      run(
        "bash",
        [join(infraDir, "check-applied.sh"), "staging", "infra"],
        work,
      ),
    );
  });

  test("interleaving 2: stale recorder retry fencing never overwrites a newer apply marker", () => {
    const { dir, work, commitA } = setupBareAndClone();
    const out = join(dir, "out");
    writeFileSync(out, "");

    // Apply 1 acquires lease1 for commitA and publishes A.
    pass(
      run(
        "bash",
        [join(infraDir, "begin-apply.sh"), "staging", "infra", commitA, "--ci"],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    const lease1 = parseOutputs(out)["lease-oid"];
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitA,
          "--mode=applied",
          "--lease-oid",
          lease1,
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    assert.equal(parseOutputs(out).recorded, "true");

    // Apply 2 publishes commitB.
    writeFileSync(
      join(work, "infra/main.tf"),
      'resource "null_resource" "b" {}\n',
    );
    pass(run("git", ["commit", "-am", "infra B"], work));
    pass(run("git", ["push", "origin", "main"], work));
    const commitB = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: work,
      encoding: "utf8",
    }).trim();
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [join(infraDir, "begin-apply.sh"), "staging", "infra", commitB, "--ci"],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    const lease2 = parseOutputs(out)["lease-oid"];
    pass(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitB,
          "--mode=applied",
          "--lease-oid",
          lease2,
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );

    // Stale recorder 1 retries with lease1 -> refused cleanly without touching infra/staging (stays B).
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitA,
          "--mode=applied",
          "--lease-oid",
          lease1,
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    assert.equal(parseOutputs(out).recorded, "false");
    pass(
      run(
        "bash",
        [join(infraDir, "check-applied.sh"), "staging", "infra"],
        work,
      ),
    );
  });

  test("interleaving 3: release-PR merge-to-tag interval defers newer infra push and end.sh wakes infra_workflow", () => {
    const { dir, work, commitA } = setupBareAndClone();
    const out = join(dir, "out");
    // Seed release-model.json, changelog, and a pending intent, then land a release PR commit (deletes intent, edits changelog, no tag yet).
    mkdirSync(join(work, ".intentional/intents"), { recursive: true });
    writeFileSync(
      join(work, ".intentional/release-model.json"),
      JSON.stringify(intentionalModel),
    );
    writeFileSync(join(work, "CHANGELOG.md"), "# Changelog\n");
    writeFileSync(
      join(work, ".intentional/intents/change.yml"),
      "bump: minor\n",
    );
    pass(run("git", ["add", "."], work));
    pass(run("git", ["commit", "-m", "add intent"], work));
    // Land release commit A_rel (deletes intent, modifies CHANGELOG.md, keeps infra A) without tagging it yet.
    pass(run("git", ["rm", ".intentional/intents/change.yml"], work));
    writeFileSync(join(work, "CHANGELOG.md"), "# Changelog\n## 1.0.0\n");
    pass(run("git", ["add", "CHANGELOG.md"], work));
    pass(run("git", ["commit", "-m", "chore(release): 1.0.0"], work));
    pass(run("git", ["push", "origin", "main"], work));
    const landedRel = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: work,
      encoding: "utf8",
    }).trim();

    // Newer infra-only commit B lands on main before landedRel is tagged!
    writeFileSync(
      join(work, "infra/main.tf"),
      'resource "null_resource" "b" {}\n',
    );
    pass(run("git", ["commit", "-am", "infra B"], work));
    pass(run("git", ["push", "origin", "main"], work));
    const commitB = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: work,
      encoding: "utf8",
    }).trim();

    // begin-apply.sh for B detects untagged landed release landedRel (infra A != B), releases lease, defers!
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [join(infraDir, "begin-apply.sh"), "staging", "infra", commitB, "--ci"],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    const res = parseOutputs(out);
    assert.equal(res.proceed, "false");
    assert.equal(res["lease-oid"], "");
    // Confirm transient lease was deleted.
    const lsLease = execFileSync(
      "git",
      [
        "ls-remote",
        "origin",
        "refs/intentional-release/infra-applying/staging",
      ],
      { cwd: work, encoding: "utf8" },
    ).trim();
    assert.equal(lsLease, "");

    // Now simulate release A ending via end.sh -> dispatches terraform.yml because main:infra != infra/staging.
    pass(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitA,
          "--mode=zero-diff",
          "--expected-infra-oid=",
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    pass(
      run(
        "git",
        [
          "push",
          "origin",
          `${landedRel}:refs/heads/intentional-release/in-flight`,
        ],
        work,
      ),
    );
    const mockBin = join(dir, "bin");
    mkdirSync(mockBin);
    const ghLog = join(dir, "gh.log");
    writeFileSync(
      join(mockBin, "gh"),
      `#!/usr/bin/env bash
set -eu
echo "$*" >>${JSON.stringify(ghLog)}
echo '{"html_url":"https://github.com/owner/repo/actions/runs/99"}'
`,
      { mode: 0o755 },
    );
    pass(
      run("bash", [endScript, "1.0.0", "main"], work, {
        PATH: `${mockBin}:${process.env.PATH}`,
        GH_TOKEN: "test-token",
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_SHA: landedRel,
        GITHUB_OUTPUT: out,
        INFRA_PATH: "infra",
        INFRA_WORKFLOW: "terraform.yml",
        INFRA_ENVIRONMENTS: "staging",
      }),
    );
    const calls = readFileSync(ghLog, "utf8");
    assert.match(calls, /workflows\/version\.yml\/dispatches/);
    assert.match(calls, /workflows\/terraform\.yml\/dispatches/);
    assert.match(calls, /inputs\[environment\]=all/);
    assert.match(calls, /inputs\[action\]=apply/);
  });

  test("interleaving 4 & 5: mark-failed blocks until --allow-supersede repair, and release-lease recovers idempotently", () => {
    const { dir, work, commitA } = setupBareAndClone();
    const out = join(dir, "out");
    writeFileSync(out, "");

    // Acquire lease and mark failed (simulating lost runner / mid-apply failure).
    pass(
      run(
        "bash",
        [join(infraDir, "begin-apply.sh"), "staging", "infra", commitA, "--ci"],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    const lease1 = parseOutputs(out)["lease-oid"];
    fail(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitA,
          "--mode=mark-failed",
          "--lease-oid",
          lease1,
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
      /marked state: failed/,
    );
    // Gate rejects failed lease, and normal begin-apply defers.
    fail(
      run(
        "bash",
        [join(infraDir, "check-applied.sh"), "staging", "infra"],
        work,
      ),
      /state: failed/,
    );
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [join(infraDir, "begin-apply.sh"), "staging", "infra", commitA, "--ci"],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    assert.equal(parseOutputs(out).proceed, "false");

    // Repair via --allow-supersede and then release-lease + idempotent retry.
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [
          join(infraDir, "begin-apply.sh"),
          "staging",
          "infra",
          commitA,
          "--ci",
          "--allow-supersede",
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    const lease2 = parseOutputs(out)["lease-oid"];
    assert.equal(parseOutputs(out).proceed, "true");

    // Contending push C2 sees lease2 held -> defers with empty lease-oid.
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [join(infraDir, "begin-apply.sh"), "staging", "infra", commitA, "--ci"],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    assert.equal(parseOutputs(out).proceed, "false");
    assert.equal(parseOutputs(out)["lease-oid"], "");

    // Release lease2 cleanly.
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitA,
          "--mode=release-lease",
          "--lease-oid",
          lease2,
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    assert.equal(parseOutputs(out)["lease-cleared"], "true");

    // Retrying release-lease when already absent recovers idempotently.
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitA,
          "--mode=release-lease",
          "--lease-oid",
          lease2,
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    assert.equal(parseOutputs(out)["lease-cleared"], "true");
    assert.equal(parseOutputs(out).recovered, "true");

    // Fixed-timestamp test: two leases acquired for the same commit with identical
    // Git commit timestamps still receive distinct OIDs thanks to the random nonce.
    const fixedTime = "2026-12-27T12:00:00Z";
    const fixedEnv = {
      GITHUB_OUTPUT: out,
      GIT_AUTHOR_DATE: fixedTime,
      GIT_COMMITTER_DATE: fixedTime,
    };
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [join(infraDir, "begin-apply.sh"), "staging", "infra", commitA, "--ci"],
        work,
        fixedEnv,
      ),
    );
    const fixedLeaseA = parseOutputs(out)["lease-oid"];
    pass(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitA,
          "--mode=release-lease",
          "--lease-oid",
          fixedLeaseA,
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [join(infraDir, "begin-apply.sh"), "staging", "infra", commitA, "--ci"],
        work,
        fixedEnv,
      ),
    );
    const lease3 = parseOutputs(out)["lease-oid"];
    assert.notEqual(lease3, fixedLeaseA);
    assert.notEqual(lease3, lease2);
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitA,
          "--mode=release-lease",
          "--lease-oid",
          lease2,
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    assert.equal(parseOutputs(out)["lease-cleared"], "false");
    const stillHeld = execFileSync(
      "git",
      [
        "ls-remote",
        "origin",
        "refs/intentional-release/infra-applying/staging",
      ],
      { cwd: work, encoding: "utf8" },
    ).trim();
    assert.ok(stillHeld.startsWith(lease3));
  });

  test("interleaving 6: claim-anchored resume-stalled.sh polls through finalization race and targets exact owning run", () => {
    const { dir, work, commitA } = setupBareAndClone();
    // Push in-flight mark and promote claim (taking precedence over release claim).
    pass(
      run(
        "git",
        [
          "push",
          "origin",
          `${commitA}:refs/heads/intentional-release/in-flight`,
        ],
        work,
      ),
    );
    const emptyTree = execFileSync("git", ["mktree"], {
      cwd: work,
      input: "",
      encoding: "utf8",
    }).trim();
    const claimCommit = execFileSync(
      "git",
      [
        "commit-tree",
        emptyTree,
        "-m",
        `Claim release 1.0.0 at ${commitA} for workflow run 1111`,
      ],
      { cwd: work, encoding: "utf8" },
    ).trim();
    const promoteCommit = execFileSync(
      "git",
      [
        "commit-tree",
        emptyTree,
        "-m",
        `Claim promotion of release 1.0.0 at ${commitA} for workflow run 2222`,
      ],
      { cwd: work, encoding: "utf8" },
    ).trim();
    pass(
      run(
        "git",
        [
          "push",
          "origin",
          `${claimCommit}:refs/intentional-release/claim/${commitA}`,
          `${promoteCommit}:refs/intentional-release/promote/${commitA}`,
        ],
        work,
      ),
    );

    const mockBin = join(dir, "bin");
    mkdirSync(mockBin);
    const stateFile = join(dir, "poll-count");
    const rerunFile = join(dir, "rerun-calls");
    writeFileSync(stateFile, "0");
    writeFileSync(
      join(mockBin, "gh"),
      `#!/usr/bin/env bash
set -eu
count="$(cat ${JSON.stringify(stateFile)})"
case "$*" in
  *"actions/runs/2222/rerun-failed-jobs"*)
    echo "$*" >>${JSON.stringify(rerunFile)}
    echo '{}'
    ;;
  *"actions/runs/2222/jobs"*)
    if ((count < 2)); then
      echo '{"jobs":[{"name":"Check production infrastructure","status":"in_progress","conclusion":null}]}'
    else
      echo '{"jobs":[{"name":"Check production infrastructure","status":"completed","conclusion":"failure"}]}'
    fi
    ;;
  *"actions/runs/2222"*)
    count=$((count + 1))
    echo "$count" >${JSON.stringify(stateFile)}
    if ((count < 2)); then
      echo '{"id":2222,"status":"in_progress","conclusion":null}'
    else
      echo '{"id":2222,"status":"completed","conclusion":"failure"}'
    fi
    ;;
  *)
    echo "unexpected gh call: $*" >&2
    exit 1
    ;;
esac
`,
      { mode: 0o755 },
    );

    pass(
      run("bash", [join(infraDir, "resume-stalled.sh"), "production"], work, {
        PATH: `${mockBin}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "owner/repo",
        INFRA_RESUME_POLL_SECONDS: "0",
        INFRA_RESUME_TIMEOUT_SECONDS: "5",
      }),
    );
    assert.match(
      readFileSync(rerunFile, "utf8"),
      /actions\/runs\/2222\/rerun-failed-jobs/,
    );
  });

  test("resume-stalled.sh retries only an infrastructure failure for the requested environment", () => {
    const scenarios = [
      {
        name: "retries deploy job when Re-check applied infrastructure step failed for target env",
        env: "production",
        jobs: [
          {
            name: "deploy-production / deploy",
            status: "completed",
            conclusion: "failure",
            steps: [
              {
                name: "Re-check applied infrastructure before deploying",
                conclusion: "failure",
              },
            ],
          },
        ],
        expectRerun: true,
      },
      {
        name: "does NOT retry an ordinary deploy failure in the target environment",
        env: "production",
        jobs: [
          {
            name: "deploy-production / deploy",
            status: "completed",
            conclusion: "failure",
            steps: [
              {
                name: "Re-check applied infrastructure before deploying",
                conclusion: "success",
              },
              {
                name: "Deploy and check the active Worker version",
                conclusion: "failure",
              },
            ],
          },
        ],
        expectRerun: false,
      },
      {
        name: "does NOT retry a staging infrastructure failure when production records",
        env: "production",
        jobs: [
          {
            name: "Check staging infrastructure",
            status: "completed",
            conclusion: "failure",
            steps: [],
          },
        ],
        expectRerun: false,
      },
      {
        name: "does NOT retry an ordinary GitHub Pages deploy failure",
        env: "github-pages",
        jobs: [
          {
            name: "deploy-github-pages / Deploy to GitHub Pages",
            status: "completed",
            conclusion: "failure",
            steps: [
              {
                name: "Re-check applied infrastructure before deploying",
                conclusion: "success",
              },
              {
                name: "Deploy GitHub Pages artifact",
                conclusion: "failure",
              },
            ],
          },
        ],
        expectRerun: false,
      },
    ];

    for (const scenario of scenarios) {
      const { dir, work, commitA } = setupBareAndClone();
      pass(
        run(
          "git",
          [
            "push",
            "origin",
            `${commitA}:refs/heads/intentional-release/in-flight`,
          ],
          work,
        ),
      );
      const emptyTree = execFileSync("git", ["mktree"], {
        cwd: work,
        input: "",
        encoding: "utf8",
      }).trim();
      const claimCommit = execFileSync(
        "git",
        [
          "commit-tree",
          emptyTree,
          "-m",
          `Claim release 1.0.0 at ${commitA} for workflow run 3333`,
        ],
        { cwd: work, encoding: "utf8" },
      ).trim();
      pass(
        run(
          "git",
          [
            "push",
            "origin",
            `${claimCommit}:refs/intentional-release/claim/${commitA}`,
          ],
          work,
        ),
      );

      const mockBin = join(dir, "bin");
      mkdirSync(mockBin);
      const rerunFile = join(dir, "rerun-calls");
      const jobsPayload = JSON.stringify({ jobs: scenario.jobs });
      writeFileSync(
        join(mockBin, "gh"),
        `#!/usr/bin/env bash
set -eu
case "$*" in
  *"actions/runs/3333/rerun-failed-jobs"*)
    echo "$*" >>${JSON.stringify(rerunFile)}
    echo '{}'
    ;;
  *"actions/runs/3333/jobs"*)
    cat <<'JSON'
${jobsPayload}
JSON
    ;;
  *"actions/runs/3333"*)
    echo '{"id":3333,"status":"completed","conclusion":"failure"}'
    ;;
  *)
    echo "unexpected gh call: $*" >&2
    exit 1
    ;;
esac
`,
        { mode: 0o755 },
      );

      pass(
        run("bash", [join(infraDir, "resume-stalled.sh"), scenario.env], work, {
          PATH: `${mockBin}:${process.env.PATH}`,
          GITHUB_REPOSITORY: "owner/repo",
          INFRA_RESUME_POLL_SECONDS: "0",
          INFRA_RESUME_TIMEOUT_SECONDS: "5",
        }),
      );
      const triggered =
        existsSync(rerunFile) &&
        readFileSync(rerunFile, "utf8").includes("rerun-failed-jobs");
      assert.equal(triggered, scenario.expectRerun, scenario.name);
    }
  });

  test("issue #244: zero-diff recording requires --expected-infra-oid and refuses to overwrite a newer apply", () => {
    const { dir, work, commitA } = setupBareAndClone();
    const out = join(dir, "out");
    writeFileSync(out, "");

    // Omitting --expected-infra-oid on --mode=zero-diff fails closed (exit 2).
    const omitted = run(
      "bash",
      [
        join(infraDir, "record-applied.sh"),
        "staging",
        "infra",
        commitA,
        "--mode=zero-diff",
      ],
      work,
      { GITHUB_OUTPUT: out },
    );
    assert.equal(omitted.status, 2);
    assert.match(
      omitted.stdout + omitted.stderr,
      /requires --expected-infra-oid/,
    );

    // Initial state: no infra/staging ref (expected_oid="").
    // Commit B advances infra/staging to B.
    writeFileSync(
      join(work, "infra/main.tf"),
      'resource "null_resource" "b" {}\n',
    );
    pass(run("git", ["commit", "-am", "infra B"], work));
    pass(run("git", ["push", "origin", "main"], work));
    const commitB = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: work,
      encoding: "utf8",
    }).trim();
    pass(
      run(
        "bash",
        [join(infraDir, "begin-apply.sh"), "staging", "infra", commitB, "--ci"],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    const leaseB = parseOutputs(out)["lease-oid"];
    pass(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitB,
          "--mode=applied",
          "--lease-oid",
          leaseB,
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );

    // Delayed zero-diff recorder for A expecting "" (pre-B state) refuses to overwrite B.
    fail(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitA,
          "--mode=zero-diff",
          "--expected-infra-oid=",
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
      /Refusing stale zero-diff recording/,
    );
    // infra/staging still matches B.
    pass(
      run(
        "bash",
        [join(infraDir, "check-applied.sh"), "staging", "infra"],
        work,
      ),
    );
  });

  test("CI environment with GH_TOKEN masks auth once at source time without polluting infra_detect_release or outputs", () => {
    const { dir, work, commitA } = setupBareAndClone();
    const out = join(dir, "out");
    const ciEnv = {
      GITHUB_OUTPUT: out,
      GH_TOKEN: "ghs_dummy_ci_token_for_mask_test",
      GITHUB_SERVER_URL: "https://github.com",
    };

    // Zero-diff with GH_TOKEN and no active release succeeds and masks auth once.
    writeFileSync(out, "");
    const zd = run(
      "bash",
      [
        join(infraDir, "record-applied.sh"),
        "staging",
        "infra",
        commitA,
        "--mode=zero-diff",
        "--expected-infra-oid=",
      ],
      work,
      ciEnv,
    );
    pass(zd);
    assert.match(zd.stdout, /::add-mask::/);
    assert.equal(parseOutputs(out).recorded, "true");
    assert.equal(parseOutputs(out)["lease-cleared"], "true");

    // begin-apply.sh --ci with GH_TOKEN and no active release acquires the lease cleanly.
    writeFileSync(out, "");
    const begin = run(
      "bash",
      [join(infraDir, "begin-apply.sh"), "staging", "infra", commitA, "--ci"],
      work,
      ciEnv,
    );
    pass(begin);
    assert.match(begin.stdout, /::add-mask::/);
    const beginOut = parseOutputs(out);
    assert.equal(beginOut.proceed, "true");
    assert.match(beginOut["lease-oid"], /^[0-9a-f]{40}$/);

    // Direct infra_detect_release call with GH_TOKEN emits empty output when no release is active.
    const detect = run(
      "bash",
      [
        "-c",
        `source ${JSON.stringify(join(infraDir, "common.sh"))} >/dev/null && infra_detect_release main`,
      ],
      work,
      ciEnv,
    );
    pass(detect);
    assert.equal(detect.stdout.trim(), "");
  });

  test("record-applied.sh fails closed (exit 1) when a push is rejected while its own lease is still held", () => {
    const { dir, bare, work, commitA } = setupBareAndClone();
    const out = join(dir, "out");
    writeFileSync(out, "");

    pass(
      run(
        "bash",
        [join(infraDir, "begin-apply.sh"), "staging", "infra", commitA, "--ci"],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    const leaseOid = parseOutputs(out)["lease-oid"];
    assert.match(leaseOid, /^[0-9a-f]{40}$/);

    // Force remote bare repo to reject all pushes (simulating transient/rejected push).
    const hookPath = join(bare, "hooks", "pre-receive");
    writeFileSync(
      hookPath,
      "#!/usr/bin/env bash\necho 'rejected for test' >&2\nexit 1\n",
      {
        mode: 0o755,
      },
    );

    // 1) --mode=applied must fail closed (exit 1) with lease-cleared=false while lease remains held.
    writeFileSync(out, "");
    const appliedFail = run(
      "bash",
      [
        join(infraDir, "record-applied.sh"),
        "staging",
        "infra",
        commitA,
        "--mode=applied",
        "--lease-oid",
        leaseOid,
      ],
      work,
      { GITHUB_OUTPUT: out },
    );
    assert.equal(appliedFail.status, 1);
    assert.equal(parseOutputs(out).recorded, "false");
    assert.equal(parseOutputs(out)["lease-cleared"], "false");

    // 2) --mode=release-lease must ALSO fail closed (exit 1) with lease-cleared=false while lease remains held.
    writeFileSync(out, "");
    const releaseFail = run(
      "bash",
      [
        join(infraDir, "record-applied.sh"),
        "staging",
        "infra",
        commitA,
        "--mode=release-lease",
        "--lease-oid",
        leaseOid,
      ],
      work,
      { GITHUB_OUTPUT: out },
    );
    assert.equal(releaseFail.status, 1);
    assert.equal(parseOutputs(out)["lease-cleared"], "false");

    // Remove the rejecting hook -> retry succeeds and clears the lease cleanly, then idempotent recovery still exits 0.
    writeFileSync(hookPath, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitA,
          "--mode=applied",
          "--lease-oid",
          leaseOid,
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    assert.equal(parseOutputs(out).recorded, "true");
    assert.equal(parseOutputs(out)["lease-cleared"], "true");

    // Idempotent recovery after lease already cleared still exits 0.
    writeFileSync(out, "");
    pass(
      run(
        "bash",
        [
          join(infraDir, "record-applied.sh"),
          "staging",
          "infra",
          commitA,
          "--mode=applied",
          "--lease-oid",
          leaseOid,
        ],
        work,
        { GITHUB_OUTPUT: out },
      ),
    );
    assert.equal(parseOutputs(out).recorded, "true");
    assert.equal(parseOutputs(out).recovered, "true");
  });
});
