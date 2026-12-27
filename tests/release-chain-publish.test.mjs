import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  applied,
  fixturePath,
  intentionalAnswers,
  intentionalModel,
  scratch,
} from "./fixtures/release-chain/render.mjs";

const rendered = applied({
  release_model: intentionalModel,
  ...intentionalAnswers,
});

const run = (command, args, { cwd = rendered.target, env } = {}) => {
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

const workflow = (name, from = rendered) =>
  JSON.parse(
    passed(
      run("yq", ["-o=json", ".", `.github/workflows/${name}.yml`], {
        cwd: from.target,
      }),
    ),
  );

const script = (workflowName, job, name, from = rendered) => {
  const step = workflow(workflowName, from).jobs[job].steps.find(
    (item) => item.name === name,
  );
  assert.ok(step?.run, name);
  return step.run;
};

const bash = (source, options) =>
  run("bash", ["-euo", "pipefail", "-c", source], options);
const temp = (label) => mkdtempSync(join(scratch, `${label}-`));
const releaseTag = "app@1.2.3-beta.1";
const sourceRepo = "example/project";

test("publishes the existing GitHub Release draft and skips a public one", () => {
  const work = temp("github");
  const log = join(work, "edits");
  const publish = script(
    "publish-github-release",
    "publish",
    "Publish the staged draft",
  );
  const mock = [
    "gh() {",
    '  if [[ $2 == view ]]; then printf \'%s\\n\' "$DRAFT"; else printf \'%s\\n\' "$@" >>"$LOG"; fi',
    "}",
  ].join("\n");
  const env = {
    GITHUB_REPOSITORY: sourceRepo,
    TAG: releaseTag,
    VERSIONS: '{"intentional":"1.2.3-beta.1"}',
    LOG: log,
  };

  passed(bash(`${mock}\n${publish}`, { env: { ...env, DRAFT: "true" } }));
  assert.deepEqual(readFileSync(log, "utf8").trimEnd().split("\n"), [
    "release",
    "edit",
    "--repo",
    sourceRepo,
    "--verify-tag",
    "--draft=false",
    "--prerelease=true",
    "--",
    releaseTag,
  ]);
  passed(bash(`${mock}\n${publish}`, { env: { ...env, DRAFT: "false" } }));
  assert.equal(readFileSync(log, "utf8").split("edit").length, 2);
});

// The registry tests check that the guard runs before the job signs in.
test("refuses a Cargo config that Cargo would read in the checkout", () => {
  const steps = workflow("publish-crates-io").jobs.publish.steps;
  const guard = steps.find(
    (step) => step.name === "Refuse a Cargo config in the checkout",
  );
  assert.equal(
    guard.run,
    "bash .github/actions/intentional-release/publish/cargo-config.sh",
  );

  const guardScript = join(
    rendered.target,
    ".github/actions/intentional-release/publish/cargo-config.sh",
  );
  // A checkout, its runner's Cargo home, and the job's working directory,
  // the checkout's root.
  const attempt = (files, { home = [] } = {}) => {
    const work = temp("cargo-config");
    const checkout = join(work, "checkout");
    const cargoHome = join(work, "cargo-home");
    mkdirSync(checkout, { recursive: true });
    mkdirSync(cargoHome);
    for (const [path, target] of Object.entries(files)) {
      mkdirSync(join(checkout, path, ".."), { recursive: true });
      if (target === undefined) writeFileSync(join(checkout, path), "");
      else symlinkSync(target, join(checkout, path));
    }
    for (const name of home) writeFileSync(join(cargoHome, name), "");
    return run("bash", [guardScript], {
      cwd: checkout,
      env: { GITHUB_WORKSPACE: checkout, CARGO_HOME: cargoHome },
    });
  };
  const clean = attempt({ "Cargo.toml": undefined });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.doesNotMatch(clean.stdout, /::(error|warning)::/);
  for (const [files, path] of [
    [{ ".cargo/config.toml": undefined }, ".cargo/config.toml"],
    [{ ".cargo/config": undefined }, ".cargo/config"],
    [{ ".cargo/config.toml": "/nonexistent" }, ".cargo/config.toml"],
  ]) {
    const refused = attempt(files);
    assert.equal(refused.status, 1, path);
    assert.match(
      refused.stdout,
      new RegExp(
        `^::error::The checkout holds ${path.replaceAll(".", "\\.")}, which Cargo reads when this job runs cargo publish with the crates\\.io token\\.`,
        "m",
      ),
      path,
    );
  }
  // A .cargo directory that is a link out of the checkout is still the
  // checkout's.
  const work = temp("cargo-config-link");
  mkdirSync(join(work, "elsewhere"));
  writeFileSync(join(work, "elsewhere", "config.toml"), "");
  const linked = attempt({ ".cargo": join(work, "elsewhere") });
  assert.equal(linked.status, 1);
  assert.match(
    linked.stdout,
    /^::error::The checkout holds \.cargo\/config\.toml,/m,
  );
  // Cargo does not read a package's own .cargo, so the guard leaves it.
  const nested = attempt({ "crates/core/.cargo/config.toml": undefined });
  assert.equal(nested.status, 0, nested.stdout);
  // The runner's own config is not the repository's: a warning, not a stop.
  const runner = attempt({}, { home: ["config.toml"] });
  assert.equal(runner.status, 0, runner.stdout);
  assert.match(
    runner.stdout,
    /^::warning::Cargo reads .*cargo-home\/config\.toml, which this runner provides/m,
  );
});

test("downloads the exact staged asset and refuses a missing asset or mismatching bytes", () => {
  const work = temp("asset");
  const bin = join(work, "bin");
  mkdirSync(bin);
  const bytes = "the staged tarball\n";
  const name = "example-thing-1.2.3.tgz";
  const digest = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(
    join(bin, "gh"),
    [
      "#!/bin/bash",
      "set -euo pipefail",
      'case "$*" in',
      "  'api --paginate repos/example/project/releases?per_page=100') printf '%s' \"$RELEASES\" ;;",
      "  'api --paginate repos/example/project/releases/2/assets?per_page=100') printf '%s' \"$ASSETS\" ;;",
      "  'api -H Accept: application/octet-stream repos/example/project/releases/assets/4') printf '%s' \"$BYTES\" ;;",
      "  'api -H Accept: application/octet-stream repos/example/project/releases/assets/5') printf '%s' \"$SUMS\" ;;",
      "  'api -H Accept: application/octet-stream repos/example/project/releases/assets/6') printf '%s' \"$ARCHIVE_BYTES\" ;;",
      "  *) exit 7 ;;",
      "esac",
    ].join("\n"),
    { mode: 0o755 },
  );
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    GITHUB_REPOSITORY: sourceRepo,
    RELEASES: JSON.stringify([
      { id: 1, tag_name: "unrelated" },
      { id: 2, tag_name: releaseTag },
    ]),
    ASSETS: JSON.stringify([
      { id: 3, name: `${name}.other`, state: "uploaded" },
      { id: 4, name, state: "uploaded", digest: `sha256:${digest}` },
    ]),
    BYTES: bytes,
  };
  const helper = ".github/actions/intentional-release/publish/download.sh";
  passed(run("bash", [helper, releaseTag, work, name], { env }));
  assert.equal(readFileSync(join(work, name), "utf8"), bytes);

  const missing = run("bash", [helper, releaseTag, work, "missing.tgz"], {
    env,
  });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /expected exactly one uploaded asset/);
  assert.ok(!existsSync(join(work, "missing.tgz")));

  const badBytes = run("bash", [helper, releaseTag, work, name], {
    env: { ...env, BYTES: "different tarball" },
  });
  assert.notEqual(badBytes.status, 0);
  assert.match(badBytes.stderr, /differs from the digest GitHub recorded/);

  const archivesDirectory = join(work, "smoke");
  const archiveBytes = "the staged binary archive";
  const archive = "app-linux.tar.gz";
  const checksum = createHash("sha256").update(archiveBytes).digest("hex");
  const smoke = (draft, archiveContent) =>
    run(
      "bash",
      [helper, "--draft", "--archives", releaseTag, archivesDirectory, name],
      {
        env: {
          ...env,
          RELEASES: JSON.stringify([
            { id: 1, tag_name: "unrelated", draft: true },
            { id: 2, tag_name: releaseTag, draft },
          ]),
          ASSETS: JSON.stringify([
            ...JSON.parse(env.ASSETS),
            { id: 5, name: "SHA256SUMS", state: "uploaded" },
            { id: 6, name: archive, state: "uploaded" },
          ]),
          SUMS: `${checksum}  ${archive}\n`,
          ARCHIVE_BYTES: archiveContent,
        },
      },
    );

  const publicRelease = smoke(false, archiveBytes);
  assert.notEqual(publicRelease.status, 0);
  assert.match(publicRelease.stderr, /expected exactly one draft release/);
  const corruptArchive = smoke(true, "different archive");
  assert.notEqual(corruptArchive.status, 0);
  assert.match(corruptArchive.stderr, /differs from SHA256SUMS/);
  assert.ok(!existsSync(join(archivesDirectory, "github-release", archive)));

  passed(smoke(true, archiveBytes));
  assert.equal(readFileSync(join(archivesDirectory, name), "utf8"), bytes);
  assert.equal(
    readFileSync(join(archivesDirectory, "github-release", archive), "utf8"),
    archiveBytes,
  );
});

// A tap's bare origin with one commit, the job's checkout of it, the staged
// formula, and the job's push step with no pause between retries. Nothing here
// reaches a real tap: every remote is a bare repository in the scratch
// directory.
const homebrewTap = () => {
  const work = temp("homebrew");
  const tap = join(work, "tap");
  const origin = join(work, "origin.git");
  const other = join(work, "other");
  mkdirSync(join(work, "homebrew-formula"));
  const bytes = "class Intentional < Formula\nend\n";
  writeFileSync(join(work, "homebrew-formula", "intentional.rb"), bytes);
  const gitEnv = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (args, cwd = work) =>
    passed(run("git", args, { cwd, env: gitEnv })).trim();
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  git(["clone", "--quiet", origin, tap]);
  git(["commit", "--quiet", "--allow-empty", "-m", "Bootstrap tap"], tap);
  git(["push", "--quiet", "origin", "main"], tap);
  git(["clone", "--quiet", origin, other]);

  const publish = script(
    "publish-homebrew",
    "publish",
    "Commit and push the staged formula",
  );
  const env = {
    ...gitEnv,
    FORMULA: "Formula/intentional.rb",
    GITHUB_REPOSITORY: sourceRepo,
    GITHUB_WORKSPACE: rendered.target,
    RELEASE: releaseTag,
    RUNNER_TEMP: work,
    TAP_RETRY_SECONDS: "0",
  };
  // Another product commits `file` to the tap, from a second clone.
  const commitElsewhere = (file, content) => {
    git(["pull", "--quiet", "--ff-only", "origin", "main"], other);
    mkdirSync(join(other, file, ".."), { recursive: true });
    writeFileSync(join(other, file), content);
    git(["add", "--", file], other);
    git(["commit", "--quiet", "-m", `Update ${file}`], other);
    git(["push", "--quiet", "origin", "main"], other);
  };
  // Another product's commit lands just before each of the job's first
  // `moves` pushes reaches the tap: after the job's checkout and commit.
  const moveDuringPushes = (moves, file = (n) => `Formula/other-${n}.rb`) => {
    const hook = join(tap, ".git/hooks/pre-push");
    const count = join(work, "pushes");
    writeFileSync(count, "0");
    const lines = (n) => [
      `git -C ${other} pull --quiet --ff-only origin main`,
      `mkdir -p "$(dirname ${other}/${file(n)})"`,
      `echo ${n} >${other}/${file(n)}`,
      `git -C ${other} add -- ${file(n)}`,
      `git -C ${other} commit --quiet -m "Update ${file(n)}"`,
      `git -C ${other} push --quiet origin main`,
    ];
    writeFileSync(
      hook,
      [
        "#!/bin/sh",
        "set -e",
        "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE",
        `n=$(($(cat ${count}) + 1))`,
        `echo $n >${count}`,
        ...Array.from({ length: moves }, (_, i) => [
          `if [ $n -eq ${i + 1} ]; then`,
          ...lines(i + 1),
          "fi",
        ]).flat(),
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    return () => Number(readFileSync(count, "utf8"));
  };
  // The tap's server moves its own branch, as another product's push does,
  // while it handles each of the job's first `moves` pushes, after it told the
  // job the branch's tip. `decline` makes it refuse the push as well, as a
  // server's rule does.
  const moveOnServer = (moves, { decline = false } = {}) => {
    const hook = join(origin, "hooks/pre-receive");
    const count = join(work, "server-pushes");
    writeFileSync(count, "0");
    writeFileSync(
      hook,
      [
        "#!/bin/sh",
        "unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES",
        `n=$(($(cat ${count}) + 1))`,
        `echo $n >${count}`,
        `if [ $n -le ${moves} ]; then`,
        "  tip=$(git rev-parse refs/heads/main)",
        '  new=$(git -c user.name=Other -c user.email=other@example.com commit-tree -m "Update racing-$n" -p $tip "$tip^{tree}")',
        "  git update-ref refs/heads/main $new $tip",
        "fi",
        decline
          ? "echo 'denied by the tap (non-fast-forward) incorrect old value provided' >&2; exit 1"
          : "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    return () => Number(readFileSync(count, "utf8"));
  };
  // The job's checkout is the one the workflow makes: one commit deep.
  const checkOutShallow = () => {
    rmSync(tap, { recursive: true });
    git(["clone", "--quiet", "--depth", "1", `file://${origin}`, tap]);
  };
  return {
    origin,
    tap,
    other,
    bytes,
    git,
    checkOutShallow,
    commitElsewhere,
    moveDuringPushes,
    moveOnServer,
    push: () => bash(publish, { cwd: tap, env }),
  };
};

test("commits the staged formula to the tap and can rerun without a new commit", () => {
  const { origin, bytes, git, push } = homebrewTap();
  passed(push());
  assert.equal(
    git(["show", "main:Formula/intentional.rb"], origin),
    bytes.trim(),
  );
  const published = git(["rev-parse", "main"], origin);
  assert.match(passed(push()), /already matches/);
  assert.equal(git(["rev-parse", "main"], origin), published);
});

test("puts the formula commit on the tap's new tip when another product committed first", () => {
  const { origin, bytes, git, moveDuringPushes, push } = homebrewTap();
  // Another product's commit lands after the job's checkout, so the push is
  // rejected as non-fast-forward. A second one lands during the first retry.
  const pushes = moveDuringPushes(2);
  const result = push();
  passed(result);
  assert.equal(pushes(), 3);
  assert.match(result.stdout, /The tap moved\. Rebasing/);
  assert.equal(
    git(["show", "main:Formula/intentional.rb"], origin),
    bytes.trim(),
  );
  // The formula commit sits on both of the other products' commits, with no
  // merge, and nothing of theirs was lost.
  assert.deepEqual(git(["log", "--format=%s", "main"], origin).split("\n"), [
    `Publish ${sourceRepo} ${releaseTag}`,
    "Update Formula/other-2.rb",
    "Update Formula/other-1.rb",
    "Bootstrap tap",
  ]);
});

test("stops after a bounded number of rejected pushes", () => {
  const { origin, git, moveDuringPushes, push } = homebrewTap();
  const pushes = moveDuringPushes(99);
  const result = push();
  assert.notEqual(result.status, 0);
  assert.equal(pushes(), 5);
  assert.match(result.stdout, /::error::The tap kept moving/);
  assert.equal(
    git(["ls-tree", "-r", "--name-only", "main"], origin).includes(
      "intentional.rb",
    ),
    false,
  );
});

test("fails plainly when someone else changed this product's formula in the meantime", () => {
  const { origin, git, commitElsewhere, push } = homebrewTap();
  commitElsewhere(
    "Formula/intentional.rb",
    "class Intentional < Formula\n# by hand\nend\n",
  );
  const result = push();
  assert.notEqual(result.status, 0);
  assert.match(
    result.stdout,
    /::error::The tap changed Formula\/intentional\.rb after this release checked it out\. Someone else changed this product's formula/,
  );
  // The tap keeps the other change; nothing was pushed over it.
  assert.equal(
    git(["show", "main:Formula/intentional.rb"], origin),
    "class Intentional < Formula\n# by hand\nend",
  );
  assert.equal(
    git(["log", "--format=%s", "main"], origin).split("\n").length,
    2,
  );
});

test("leaves a newer published Homebrew formula in place and still recovers when a newer release never published", () => {
  const { origin, tap, git, commitElsewhere, push } = homebrewTap();
  const older = 'class Intentional < Formula\n  version "1.1.0"\nend\n';
  const current = 'class Intentional < Formula\n  version "1.2.3"\nend\n';
  const newer = 'class Intentional < Formula\n  version "1.3.0"\nend\n';
  // Tap holds 1.1.0 (as when 1.3.0 was tagged and abandoned before publishing):
  // re-running 1.2.3 must publish 1.2.3 without consulting source tags.
  commitElsewhere("Formula/intentional.rb", older);
  git(["pull", "--quiet", "--ff-only", "origin", "main"], tap);
  const workDir = join(tap, "..");
  writeFileSync(join(workDir, "homebrew-formula/intentional.rb"), current);
  passed(push());
  assert.equal(
    git(["show", "main:Formula/intentional.rb"], origin),
    current.trim(),
  );

  // Once 1.3.0 is actually published to the tap, re-running 1.2.3 leaves 1.3.0 in place.
  commitElsewhere("Formula/intentional.rb", newer);
  git(["pull", "--quiet", "--ff-only", "origin", "main"], tap);
  writeFileSync(join(workDir, "homebrew-formula/intentional.rb"), current);
  const res = push();
  passed(res);
  assert.match(
    res.stdout,
    /::notice::Leaving Formula\/intentional\.rb at version 1\.3\.0/,
  );
  assert.equal(
    git(["show", "main:Formula/intentional.rb"], origin),
    newer.trim(),
  );
  assert.equal(
    workflow("publish-homebrew").jobs.publish.steps.find(
      ({ id }) => id === "current",
    ),
    undefined,
    "publish-homebrew guards against the tap's published formula, not source tags",
  );
});

test("leaves a newer URL-versioned Homebrew formula in place on SSH re-runs (no explicit version stanza)", () => {
  const urlFormula = (ver) => `class Intentional < Formula
  desc "Intent-driven polyglot release and versioning tool"
  homepage "https://github.com/wyrd-company/intentional-cli"
  url "https://github.com/wyrd-company/intentional-cli/releases/download/${ver}/intentional-macos-arm64.tar.gz"
  sha256 "a6cf63de4c72be297411fbbd2a05f8dd6e8572902b4ba4f207cce3eb66f71d3c"
  license "Apache-2.0"

  resource "helper" do
    url "https://example.com/helper-9.9.9.tar.gz"
  end

  on_linux do
    on_arm do
      url "https://github.com/wyrd-company/intentional-cli/releases/download/${ver}/intentional-linux-arm64.tar.gz"
      sha256 "0be17d73731907874c0174ab058e3fb631f9540732643e375b0b2d6cb31c5370"
    end
    on_intel do
      url "https://github.com/wyrd-company/intentional-cli/releases/download/${ver}/intentional-linux-x86_64.tar.gz"
      sha256 "54883c65d0ba1f951712b2650f38767a0637b388d04dd064527dfaf97af99b43"
    end
  end
end
`;
  const { origin, tap, git, commitElsewhere, push } = homebrewTap();
  const workDir = join(tap, "..");
  // Tap holds 0.6.5 -> 0.6.7 advances it cleanly.
  commitElsewhere("Formula/intentional.rb", urlFormula("0.6.5"));
  git(["pull", "--quiet", "--ff-only", "origin", "main"], tap);
  writeFileSync(
    join(workDir, "homebrew-formula/intentional.rb"),
    urlFormula("0.6.7"),
  );
  passed(push());
  assert.equal(
    git(["show", "main:Formula/intentional.rb"], origin),
    urlFormula("0.6.7").trim(),
  );

  // Tap now holds 0.6.7 -> re-running 0.6.6 leaves 0.6.7 in place.
  git(["pull", "--quiet", "--ff-only", "origin", "main"], tap);
  writeFileSync(
    join(workDir, "homebrew-formula/intentional.rb"),
    urlFormula("0.6.6"),
  );
  const rerun = push();
  passed(rerun);
  assert.match(
    rerun.stdout,
    /::notice::Leaving Formula\/intentional\.rb at version 0\.6\.7/,
  );
  assert.equal(
    git(["show", "main:Formula/intentional.rb"], origin),
    urlFormula("0.6.7").trim(),
  );

  // Slash-containing GitHub Release tags (both prefix/v<ver> like cli/v0.6.7 and v<ver>/suffix
  // like v0.6.7/cli) with versioned platform asset names: re-running 0.6.6 must not roll back 0.6.7.
  for (const tagFor of [(ver) => `cli/v${ver}`, (ver) => `v${ver}/cli`]) {
    const slashTagFormula = (ver) => `class Intentional < Formula
  desc "Slash-tagged CLI release"
  homepage "https://github.com/wyrd-company/intentional-cli"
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
    commitElsewhere("Formula/intentional.rb", slashTagFormula("0.6.7"));
    git(["pull", "--quiet", "--ff-only", "origin", "main"], tap);
    writeFileSync(
      join(workDir, "homebrew-formula/intentional.rb"),
      slashTagFormula("0.6.6"),
    );
    const slashRerun = push();
    passed(slashRerun);
    assert.match(
      slashRerun.stdout,
      /::notice::Leaving Formula\/intentional\.rb at version 0\.6\.7/,
    );
    assert.equal(
      git(["show", "main:Formula/intentional.rb"], origin),
      slashTagFormula("0.6.7").trim(),
    );
  }

  // npm-backed URL-versioned formula (no version stanza): 1.3.0 is not rolled back by 1.2.9.
  const npmFormula = (ver) => `class Intentional < Formula
  url "https://registry.npmjs.org/@wyrd-company/intentional/-/intentional-${ver}.tgz"
  sha256 "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
end
`;
  commitElsewhere("Formula/intentional.rb", npmFormula("1.3.0"));
  git(["pull", "--quiet", "--ff-only", "origin", "main"], tap);
  writeFileSync(
    join(workDir, "homebrew-formula/intentional.rb"),
    npmFormula("1.2.9"),
  );
  const npmRerun = push();
  passed(npmRerun);
  assert.match(
    npmRerun.stdout,
    /::notice::Leaving Formula\/intentional\.rb at version 1\.3\.0/,
  );
  assert.equal(
    git(["show", "main:Formula/intentional.rb"], origin),
    npmFormula("1.3.0").trim(),
  );
});

test("publish-github-action-major-tag guards against published newer major targets while recovering after abandoned tags", () => {
  const work = temp("action-major-guard");
  const gitEnv = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const g = (args, cwd) =>
    passed(run("git", args, { cwd, env: gitEnv })).trim();
  const bare = join(work, "origin.git");
  const clone = join(work, "repo");
  g(["init", "--quiet", "--bare", "--initial-branch=main", bare], work);
  g(["clone", "--quiet", bare, clone], work);
  mkdirSync(join(clone, ".intentional"), { recursive: true });
  writeFileSync(
    join(clone, ".intentional/release-model.json"),
    JSON.stringify(intentionalModel),
  );
  mkdirSync(join(clone, ".github/intentional"), { recursive: true });
  writeFileSync(
    join(clone, ".github/intentional/plan.json"),
    readFileSync(
      join(rendered.target, ".github/intentional/plan.json"),
      "utf8",
    ),
  );
  mkdirSync(join(clone, ".github/actions/intentional-release/publish"), {
    recursive: true,
  });
  for (const rel of [
    "branch-refs.sh",
    "release-targets.jq",
    "publish/newer-release.sh",
  ]) {
    writeFileSync(
      join(clone, ".github/actions/intentional-release", rel),
      readFileSync(
        join(rendered.target, ".github/actions/intentional-release", rel),
        "utf8",
      ),
    );
  }
  g(["add", "-A"], clone);
  g(["commit", "--quiet", "-m", "v1.1.0"], clone);
  const c110 = g(["rev-parse", "HEAD"], clone);
  g(["tag", "-a", "1.1.0", "-m", "1.1.0"], clone);
  g(["commit", "--quiet", "--allow-empty", "-m", "v1.2.3"], clone);
  const c123 = g(["rev-parse", "HEAD"], clone);
  g(["tag", "-a", "1.2.3", "-m", "1.2.3"], clone);
  g(["commit", "--quiet", "--allow-empty", "-m", "v1.3.0"], clone);
  const c130 = g(["rev-parse", "HEAD"], clone);
  g(["tag", "-a", "1.3.0", "-m", "1.3.0"], clone);
  g(["tag", "1", c130], clone);
  g(["commit", "--quiet", "--allow-empty", "-m", "v2.0.0"], clone);
  g(["tag", "-a", "2.0.0", "-m", "2.0.0"], clone);
  g(["commit", "--quiet", "--allow-empty", "-m", "v1.4.0-beta.1"], clone);
  g(["tag", "-a", "1.4.0-beta.1", "-m", "1.4.0-beta.1"], clone);
  g(["push", "--quiet", "origin", "main", "--tags"], clone);

  const pointScript = script(
    "publish-github-action-major-tag",
    "publish",
    "Point the major tag at the release commit",
  );
  const runPoint = (version, commit) =>
    bash(pointScript, {
      cwd: clone,
      env: {
        ...gitEnv,
        GH_TOKEN: "unused",
        GITHUB_SERVER_URL: "",
        RELEASE: version,
        COMMIT: commit,
        UNITS: JSON.stringify([{ id: "intentional", version, tag: version }]),
      },
    });

  // Re-run of 1.2.3 must NOT roll tag `1` back from published 1.3.0 (c130) to c123.
  const rerunOld = runPoint("1.2.3", c123);
  passed(rerunOld);
  assert.match(
    rerunOld.stdout,
    /::notice::Leaving Action major tag 1 alone.*newer release 1\.3\.0/,
  );
  assert.equal(g(["rev-parse", "refs/tags/1"], bare), c130);

  // Abandoned newer tag: 1.3.0 exists on origin at c130, but tag `1` still points
  // to older published 1.1.0 (c110). Re-running 1.2.3 must recover and move tag `1` to c123.
  g(["update-ref", "refs/tags/1", c110], bare);
  passed(runPoint("1.2.3", c123));
  assert.equal(g(["rev-parse", "refs/tags/1"], bare), c123);

  // Abandoned newer tag when tag `1` does not exist yet: 1.2.3 still creates tag `1`.
  g(["update-ref", "-d", "refs/tags/1"], bare);
  passed(runPoint("1.2.3", c123));
  assert.equal(g(["rev-parse", "refs/tags/1"], bare), c123);

  // Re-run of 1.3.0 (newest in major 1; 2.0.0 is another major and 1.4.0-beta.1
  // is a prerelease) moves tag `1` forward to c130.
  passed(runPoint("1.3.0", c130));
  assert.equal(g(["rev-parse", "refs/tags/1"], bare), c130);
});

test("accepts a tap that already holds the staged formula after it moved", () => {
  const { origin, bytes, git, commitElsewhere, push } = homebrewTap();
  commitElsewhere("Formula/intentional.rb", bytes);
  assert.match(passed(push()), /already matches/);
  assert.equal(
    git(["log", "--format=%s", "main"], origin).split("\n").length,
    2,
  );
});

test("retries on a default branch whose name holds regular expression characters", () => {
  const { origin, tap, other, bytes, git, push } = homebrewTap();
  const branch = "release+homebrew";
  git(["branch", "--move", branch], tap);
  git(["push", "--quiet", "origin", branch], tap);
  git(["symbolic-ref", "HEAD", `refs/heads/${branch}`], origin);
  git(["push", "--quiet", "origin", ":main"], tap);
  git(["fetch", "--quiet", "origin"], other);
  git(["checkout", "--quiet", "-B", branch, `origin/${branch}`], other);
  writeFileSync(join(other, "other.rb"), "class Other < Formula\nend\n");
  git(["add", "--", "other.rb"], other);
  git(["commit", "--quiet", "-m", "Add other.rb"], other);
  git(["push", "--quiet", "origin", branch], other);

  const result = push();
  passed(result);
  assert.match(result.stdout, /The tap moved\. Rebasing/);
  assert.equal(
    git(["show", `${branch}:Formula/intentional.rb`], origin),
    bytes.trim(),
  );
  assert.deepEqual(git(["log", "--format=%s", branch], origin).split("\n"), [
    `Publish ${sourceRepo} ${releaseTag}`,
    "Add other.rb",
    "Bootstrap tap",
  ]);
});

test("does not retry a push that failed while the tap stayed where it was", () => {
  const { origin, tap, git, push } = homebrewTap();
  git(["remote", "set-url", "--push", "origin", join(origin, "missing")], tap);
  const result = push();
  assert.notEqual(result.status, 0);
  assert.match(
    result.stdout,
    /::error::The tap refused the push for a reason other than a newer commit/,
  );
  assert.doesNotMatch(result.stdout, /Rebasing/);
});

test("retries a push that lost the race after the tap named its tip", () => {
  const { origin, bytes, git, moveOnServer, push } = homebrewTap();
  const pushes = moveOnServer(2);
  const result = push();
  passed(result);
  assert.equal(pushes(), 3);
  assert.match(
    result.stdout,
    /incorrect old value provided|failed to update ref/,
  );
  assert.equal(
    git(["show", "main:Formula/intentional.rb"], origin),
    bytes.trim(),
  );
  assert.deepEqual(git(["log", "--format=%s", "main"], origin).split("\n"), [
    `Publish ${sourceRepo} ${releaseTag}`,
    "Update racing-2",
    "Update racing-1",
    "Bootstrap tap",
  ]);
});

test("does not retry a push the tap's rules refuse, even when the tap moved too", () => {
  const { origin, git, moveOnServer, push } = homebrewTap();
  const pushes = moveOnServer(1, { decline: true });
  const result = push();
  assert.notEqual(result.status, 0);
  assert.equal(pushes(), 1);
  assert.match(result.stdout, /denied by the tap \(non-fast-forward\)/);
  assert.match(
    result.stdout,
    /::error::The tap refused the push for a reason other than a newer commit/,
  );
  assert.doesNotMatch(result.stdout, /Rebasing/);
  assert.equal(
    git(["ls-tree", "-r", "--name-only", "main"], origin).includes(
      "intentional.rb",
    ),
    false,
  );
});

test("puts only the formula commit on the new tip when the tap's history was rewritten", () => {
  const { origin, other, git, checkOutShallow, commitElsewhere, push } =
    homebrewTap();
  // The job checked out the tap one commit deep, at a commit that adds a
  // formula. The tap's owner then removed that commit by rewriting the branch,
  // and another product committed.
  commitElsewhere("Formula/removed.rb", "class Removed < Formula\nend\n");
  checkOutShallow();
  git(["reset", "--quiet", "--hard", "HEAD~1"], other);
  writeFileSync(
    join(other, "Formula-other.rb"),
    "class Other < Formula\nend\n",
  );
  git(["add", "--", "Formula-other.rb"], other);
  git(["commit", "--quiet", "-m", "Add Formula-other.rb"], other);
  git(["push", "--quiet", "--force", "origin", "main"], other);

  passed(push());
  assert.deepEqual(git(["log", "--format=%s", "main"], origin).split("\n"), [
    `Publish ${sourceRepo} ${releaseTag}`,
    "Add Formula-other.rb",
    "Bootstrap tap",
  ]);
  const files = git(["ls-tree", "-r", "--name-only", "main"], origin);
  assert.ok(!files.includes("removed.rb"), files);
  assert.ok(files.includes("Formula/intentional.rb"), files);
});

test("isolates draft downloads from npm publishing and the tap publish key", () => {
  const secret = "FORMULAE_PUBLISH_KEY";
  for (const file of ["publish-npm", "publish-homebrew"]) {
    const { download, publish } = workflow(file).jobs;
    assert.equal(download.permissions.contents, "write");
    assert.equal(publish.permissions.contents, "read");
    assert.ok(!JSON.stringify(download).includes(secret));
    const upload = download.steps.find((step) =>
      step.uses?.startsWith("actions/upload-artifact@"),
    );
    const transfer = publish.steps.find((step) =>
      step.uses?.startsWith("actions/download-artifact@"),
    );
    assert.equal(upload.with.name, transfer.with.name);
    const withSecret = publish.steps.filter((step) =>
      JSON.stringify(step).includes(secret),
    );
    assert.deepEqual(
      withSecret.map((step) => step.name),
      file === "publish-homebrew"
        ? ["Check for the tap's key", "Checkout the tap's default branch"]
        : [],
    );
  }
});

test("passes the tag, public release link and notes to the announcement recipe with its own secret", () => {
  const parsed = workflow("announce");
  const { announce } = parsed.jobs;
  assert.equal(announce.permissions.contents, "read");
  const recipe = announce.steps.find(
    (step) => step.name === "Send the announcement",
  );
  assert.equal(recipe.uses, intentionalAnswers.announce_recipe);
  assert.deepEqual(Object.keys(recipe.with).sort(), [
    "notes",
    "release",
    "release-url",
  ]);
  const secret = "INTENTIONAL_ANNOUNCEMENT_SECRET";
  const holders = Object.values(parsed.jobs).flatMap((job) =>
    job.steps.filter((step) => JSON.stringify(step).includes(secret)),
  );
  assert.deepEqual(holders, [recipe]);
});

test("prepares multiline notes and the GitHub Release link", () => {
  const work = temp("announce");
  const notesPath = join(work, "notes.md");
  const output = join(work, "output");
  const summary = join(work, "summary");
  const notes = "### Features\n\n- Make releases easier to follow.\n";
  writeFileSync(notesPath, notes);
  const prepare = script("announce", "announce", "Prepare announcement inputs");
  passed(
    bash(prepare, {
      env: {
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: sourceRepo,
        GITHUB_SERVER_URL: "https://github.example",
        NOTES: notesPath,
        STAGING_TAG: "docs@1.2.3",
      },
    }),
  );
  const [line, delimiter, ...rest] = readFileSync(output, "utf8").split("\n");
  assert.match(delimiter, /^notes<<[0-9a-f]{32}$/);
  assert.equal(rest.at(-2), delimiter.slice("notes<<".length));
  assert.equal(rest.slice(0, -2).join("\n"), notes);
  const url = line.slice("url=".length);
  assert.equal(
    url,
    "https://github.example/example/project/releases/tag/docs%401.2.3",
  );

  const fixture = fixturePath(
    "intentional-actions/announce-release/action.yml",
  );
  const runRecipe = passed(run("yq", ["-r", ".runs.steps[0].run", fixture]));
  passed(
    bash(runRecipe, {
      env: {
        GITHUB_STEP_SUMMARY: summary,
        RELEASE: releaseTag,
        RELEASE_URL: url,
        NOTES: notes,
      },
    }),
  );
  const message = readFileSync(summary, "utf8");
  assert.ok(message.includes(releaseTag));
  assert.ok(message.includes(url));
  assert.ok(message.includes(notes));
});
