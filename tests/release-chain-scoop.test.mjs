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
import {
  applied,
  assertValidPlan,
  filesIn,
  intentionalAnswers,
  intentionalModel,
  render,
  scratch,
  setupList,
} from "./fixtures/release-chain/render.mjs";

const gitHome = mkdtempSync(join(scratch, "scoop-git-home-"));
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
const workflowOf = (rendered, file) =>
  JSON.parse(
    ok("yq", [
      "-o=json",
      ".",
      join(rendered.target, ".github/workflows", file),
    ]),
  );
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

const scoopBaseAnswers = {
  release_model: intentionalModel,
  ...intentionalAnswers,
  targets: ["github-release", "scoop"],
  scoop_bucket: "wyrd-company/scoop-tools",
  scoop_manifest: "bucket/intentional.json",
  scoop_manifest_recipe: "./.github/actions/scoop-manifest",
  scoop_smoke_command: "intentional --version",
};

describe("scoop interview guards and rendering", () => {
  test("stops when github-release is not selected or no Windows smoke runner exists", () => {
    const noRelease = render({
      ...scoopBaseAnswers,
      targets: ["scoop"],
    });
    assert.equal(noRelease.result.status, "ended");
    assert.equal(noRelease.result.kind, "stop");
    assert.match(noRelease.result.label, /GitHub Release target/);

    const noWindows = render({
      ...scoopBaseAnswers,
      github_release_builds: ["linux-x86_64 ubuntu-latest"],
      github_release_archives: [],
    });
    assert.equal(noWindows.result.status, "ended");
    assert.equal(noWindows.result.kind, "stop");
    assert.match(noWindows.result.label, /Windows smoke runner/);
  });

  test("renders direct-push and pull-request Scoop workflows, valid v4 plan, rehearsal, and prerelease omission", () => {
    const direct = applied({ ...scoopBaseAnswers, scoop_pull_request: false });
    const plan = direct.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(intentionalModel.release_units));
    assert.deepEqual(plan.targets.scoop, {
      kind: "scoop",
      release_unit: "intentional",
      follows: ["github-release"],
      consumer_path: {
        repository: "wyrd-company/scoop-tools",
        path: "bucket/intentional.json",
      },
    });
    assert.equal(plan.workflows["published:scoop"], "publish-scoop.yml");
    assert.equal(plan.workflows["smoked:scoop"], "smoke.yml");

    const directFiles = filesIn(direct.target);
    assert.ok(directFiles.includes(".github/workflows/publish-scoop.yml"));
    assert.ok(
      directFiles.includes(
        ".github/actions/intentional-release/builds/scoop.py",
      ),
    );
    assert.ok(
      directFiles.includes(
        ".github/actions/intentional-release/download/smoke-scoop.ps1",
      ),
    );
    assert.equal(
      directFiles.includes(
        ".github/actions/intentional-release/publish/scoop-pull-request.sh",
      ),
      false,
    );

    const publishDirect = workflowOf(direct, "publish-scoop.yml");
    assert.deepEqual(publishDirect.jobs.download.permissions, {
      contents: "read",
    });
    assert.ok("SCOOP_PUBLISH_KEY" in publishDirect.on.workflow_call.secrets);
    assert.equal(publishDirect.jobs.publish.environment, undefined);

    const releaseWf = workflowOf(direct, "release.yml");
    assert.deepEqual(releaseWf.jobs["publish-scoop"].permissions, {
      contents: "read",
    });
    assert.deepEqual(releaseWf.jobs["publish-scoop"].secrets, {
      SCOOP_PUBLISH_KEY: "${{ secrets.SCOOP_PUBLISH_KEY }}",
    });

    const rehearse = workflowOf(direct, "rehearse.yml");
    assert.ok(rehearse.jobs["scoop-manifest"]);
    assert.ok(rehearse.jobs.scoop);

    const setupDirect = setupList(direct.result).join("\n");
    assert.match(setupDirect, /SCOOP_PUBLISH_KEY/);

    // Verify release-targets.jq omits scoop on prereleases and keeps it on stable releases.
    const jqFilter = join(direct.target, ".github/actions/intentional-release");
    const stableTargets = JSON.parse(
      ok("jq", [
        "-L",
        jqFilter,
        "--argjson",
        "units",
        JSON.stringify([{ id: "intentional", version: "0.8.0", tag: "0.8.0" }]),
        'include "release-targets"; release_targets($units) | keys',
        join(direct.target, ".github/intentional/plan.json"),
      ]),
    );
    assert.ok(stableTargets.includes("scoop"));
    const preTargets = JSON.parse(
      ok("jq", [
        "-L",
        jqFilter,
        "--argjson",
        "units",
        JSON.stringify([
          { id: "intentional", version: "0.8.0-beta.1", tag: "0.8.0-beta.1" },
        ]),
        'include "release-targets"; release_targets($units) | keys',
        join(direct.target, ".github/intentional/plan.json"),
      ]),
    );
    assert.equal(preTargets.includes("scoop"), false);

    // Pull-request mode renders scoop-pull-request.sh and uses SCOOP_PUBLISH_TOKEN.
    const pr = applied({ ...scoopBaseAnswers, scoop_pull_request: true });
    assert.ok(
      filesIn(pr.target).includes(
        ".github/actions/intentional-release/publish/scoop-pull-request.sh",
      ),
    );
    const publishPr = workflowOf(pr, "publish-scoop.yml");
    assert.ok("SCOOP_PUBLISH_TOKEN" in publishPr.on.workflow_call.secrets);
    assert.match(setupList(pr.result).join("\n"), /SCOOP_PUBLISH_TOKEN/);

    // Verify smoke-scoop.ps1 checks removal of verified shims after scoop uninstall.
    const smokePs1 = readFileSync(
      join(
        direct.target,
        ".github/actions/intentional-release/download/smoke-scoop.ps1",
      ),
      "utf8",
    );
    assert.match(smokePs1, /\$verifiedShims/);
    assert.match(
      smokePs1,
      /Scoop shim \$shimPath still exists after uninstall/,
    );
  });
});

describe("builds/scoop.py manifest validation", () => {
  const rendered = applied(scoopBaseAnswers);
  const scoopPy = join(
    rendered.target,
    ".github/actions/intentional-release/builds/scoop.py",
  );

  const setupReleaseDir = () => {
    const dir = mkdtempSync(join(scratch, "scoop-val-"));
    const relDir = join(dir, "github-release");
    mkdirSync(relDir);
    const x64Bytes = Buffer.from("fake-windows-x64-zip");
    const arm64Bytes = Buffer.from("fake-windows-arm64-zip");
    const x64Hash = sha256(x64Bytes);
    const arm64Hash = sha256(arm64Bytes);
    writeFileSync(join(relDir, "intentional-windows-x86_64.zip"), x64Bytes);
    writeFileSync(join(relDir, "intentional-windows-arm64.zip"), arm64Bytes);
    writeFileSync(
      join(relDir, "SHA256SUMS"),
      `${arm64Hash}  intentional-windows-arm64.zip\n${x64Hash}  intentional-windows-x86_64.zip\n`,
    );
    return { dir, relDir, x64Hash, arm64Hash };
  };

  test("accepts valid architecture manifest with SHA256SUMS match and #/rename fragment", () => {
    const { dir, relDir, x64Hash, arm64Hash } = setupReleaseDir();
    const manifestPath = join(dir, "intentional.json");
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          version: "0.8.0",
          bin: "intentional.exe",
          architecture: {
            "64bit": {
              url: "https://github.com/wyrd-company/intentional/releases/download/0.8.0/intentional-windows-x86_64.zip#/intentional.zip",
              hash: x64Hash,
            },
            arm64: {
              url: "https://github.com/wyrd-company/intentional/releases/download/0.8.0/intentional-windows-arm64.zip",
              hash: `sha256:${arm64Hash.toUpperCase()}`,
            },
          },
        },
        null,
        2,
      ),
    );
    ok("python3", [
      scoopPy,
      "validate",
      manifestPath,
      "0.8.0",
      "0.8.0",
      "https://github.com",
      "wyrd-company/intentional",
      relDir,
    ]);
  });

  test("rejects mismatched version, weak hash, wrong URL, and hash mismatch", () => {
    const { dir, relDir, x64Hash } = setupReleaseDir();
    const cases = [
      [
        "version mismatch",
        {
          version: "0.7.0",
          url: "https://github.com/wyrd-company/intentional/releases/download/0.8.0/intentional-windows-x86_64.zip",
          hash: x64Hash,
        },
        /does not match release version/,
      ],
      [
        "weak sha1 hash",
        {
          version: "0.8.0",
          url: "https://github.com/wyrd-company/intentional/releases/download/0.8.0/intentional-windows-x86_64.zip",
          hash: `sha1:${"a".repeat(40)}`,
        },
        /64-hex SHA-256/,
      ],
      [
        "wrong host URL",
        {
          version: "0.8.0",
          url: "https://evil.example/intentional-windows-x86_64.zip",
          hash: x64Hash,
        },
        /must start with/,
      ],
      [
        "hash mismatch",
        {
          version: "0.8.0",
          url: "https://github.com/wyrd-company/intentional/releases/download/0.8.0/intentional-windows-x86_64.zip",
          hash: "0".repeat(64),
        },
        /does not match SHA256SUMS/,
      ],
    ];
    for (const [label, manifest, pattern] of cases) {
      const path = join(dir, `${label.replaceAll(" ", "-")}.json`);
      writeFileSync(path, JSON.stringify(manifest));
      const res = run("python3", [
        scoopPy,
        "validate",
        path,
        "0.8.0",
        "0.8.0",
        "https://github.com",
        "wyrd-company/intentional",
        relDir,
      ]);
      assert.notEqual(res.status, 0, `${label} should fail`);
      assert.match(res.stderr, pattern, label);
    }
  });
});

describe("newer-release.sh scoop-newer and scoop-pull-request.sh ref fallback", () => {
  const rendered = applied({ ...scoopBaseAnswers, scoop_pull_request: true });
  const newerSh = join(
    rendered.target,
    ".github/actions/intentional-release/publish/newer-release.sh",
  );
  const prSh = join(
    rendered.target,
    ".github/actions/intentional-release/publish/scoop-pull-request.sh",
  );

  test("scoop-newer detects strictly newer manifest version and ignores older/equal", () => {
    const dir = mkdtempSync(join(scratch, "scoop-newer-"));
    const oldM = join(dir, "old.json");
    const curM = join(dir, "cur.json");
    const newM = join(dir, "new.json");
    writeFileSync(oldM, JSON.stringify({ version: "0.7.9" }));
    writeFileSync(curM, JSON.stringify({ version: "0.8.0" }));
    writeFileSync(newM, JSON.stringify({ version: "0.9.0" }));

    assert.equal(
      ok("bash", [newerSh, "scoop-newer", newM, curM, "0.8.0"]),
      "0.9.0",
    );
    assert.equal(ok("bash", [newerSh, "scoop-newer", curM, curM, "0.8.0"]), "");
    assert.equal(ok("bash", [newerSh, "scoop-newer", oldM, curM, "0.8.0"]), "");
  });

  test("scoop-pull-request.sh falls back to hashed branch name when stripped manifest path fails git check-ref-format", () => {
    const work = mkdtempSync(join(scratch, "scoop-pr-ref-"));
    const bare = join(work, "bucket.git");
    const checkout = join(work, "bucket");
    const bin = join(work, "bin");
    mkdirSync(bin);

    ok("git", ["init", "--bare", "--quiet", bare]);
    ok("git", ["clone", "--quiet", bare, checkout]);
    writeFileSync(join(checkout, "README.md"), "# scoop bucket\n");
    ok("git", ["add", "README.md"], { cwd: checkout });
    ok("git", ["commit", "-m", "init"], { cwd: checkout });
    ok("git", ["push", "--quiet", "origin", "HEAD:refs/heads/main"], {
      cwd: checkout,
    });

    // Manifest path `bucket/app.lock.json` strips `.json` to `bucket/app.lock`,
    // which fails `git check-ref-format --branch` because it ends in `.lock`!
    const manifest = "bucket/app.lock.json";
    const manifestBytes = JSON.stringify({ version: "0.8.0" }) + "\n";
    mkdirSync(join(checkout, "bucket"), { recursive: true });
    writeFileSync(join(checkout, manifest), manifestBytes);
    ok("git", ["add", manifest], { cwd: checkout });
    const checked = ok("git", ["hash-object", "--no-filters", manifest], {
      cwd: checkout,
    });
    ok("git", ["commit", "-m", "Publish wyrd-company/intentional 0.8.0"], {
      cwd: checkout,
    });

    const ghLog = join(work, "gh.log");
    const ghStub = join(bin, "gh");
    writeFileSync(
      ghStub,
      `#!/usr/bin/env bash
echo "$*" >> "${ghLog}"
case "$1 $2" in
  "pr list") echo "" ;;
  "pr create") echo "https://github.com/wyrd-company/scoop-tools/pull/42" ;;
  "api repos/wyrd-company/scoop-tools") echo '{"allow_auto_merge":false}' ;;
  *) exit 0 ;;
esac
`,
    );
    chmodSync(ghStub, 0o755);

    ok("bash", [prSh, checked], {
      cwd: checkout,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        BUCKET: "wyrd-company/scoop-tools",
        MANIFEST: manifest,
        RELEASE: "0.8.0",
        VERSION: "0.8.0",
        GITHUB_REPOSITORY: "wyrd-company/intentional",
        GH_TOKEN: "test-token",
      },
    });

    const expectedHash = sha256(manifest).slice(0, 16);
    const expectedBranch = `intentional-release/scoop-path-${expectedHash}`;
    const remoteBranches = ok("git", ["ls-remote", "--heads", bare]);
    assert.match(remoteBranches, new RegExp(`refs/heads/${expectedBranch}`));
    const logged = readFileSync(ghLog, "utf8");
    assert.match(logged, new RegExp(`--head ${expectedBranch}`));
  });
});
