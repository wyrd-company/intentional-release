import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const workflow = fileURLToPath(
  new URL("../.github/workflows/deploy.yml", import.meta.url),
);

test("the deploy workflow requires the current remote branch head", (t) => {
  const guard = execFileSync(
    "yq",
    [
      "--exit-status",
      '.jobs.deploy.steps[] | select(.name == "Require the current branch head") | .run',
      workflow,
    ],
    { encoding: "utf8" },
  );
  const root = mkdtempSync(join(tmpdir(), "deploy-branch-head-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  const checkout = join(root, "checkout");
  const git = (args, options = {}) =>
    execFileSync("git", args, { encoding: "utf8", ...options }).trim();

  git(["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  const tree = git(["-C", origin, "mktree"], { input: "" });
  const identity = [
    "-C",
    origin,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgSign=false",
  ];
  const stale = git([...identity, "commit-tree", tree, "-m", "Previous head"]);
  const head = git([
    ...identity,
    "commit-tree",
    tree,
    "-p",
    stale,
    "-m",
    "Current head",
  ]);
  git(["-C", origin, "update-ref", "refs/heads/main", head]);
  git(["clone", "--quiet", "--no-checkout", origin, checkout]);

  const runGuard = (sha, ref = "refs/heads/main") => {
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", guard],
      {
        cwd: checkout,
        encoding: "utf8",
        env: { ...process.env, GITHUB_SHA: sha, GITHUB_REF: ref },
      },
    );
    assert.ifError(result.error);
    return result;
  };

  const current = runGuard(head);
  assert.equal(current.status, 0, current.stdout + current.stderr);
  const previous = runGuard(stale);
  assert.equal(previous.status, 1, previous.stdout + previous.stderr);
  assert.match(previous.stdout, /is no longer the head of refs\/heads\/main/);
  const missing = runGuard(head, "refs/heads/missing");
  assert.equal(missing.status, 2, missing.stdout + missing.stderr);
});
