import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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

const workflow = (name) =>
  JSON.parse(
    passed(run("yq", ["-o=json", ".", `.github/workflows/${name}.yml`])),
  );

const script = (workflowName, job, name) => {
  const step = workflow(workflowName).jobs[job].steps.find(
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

test("refuses a Cargo config in the checkout before crates.io signs in", () => {
  const steps = workflow("publish-crates-io").jobs.publish.steps;
  const index = (name) => steps.findIndex((step) => step.name === name);
  const guard = index("Refuse a Cargo config in the checkout");
  assert.notEqual(guard, -1);
  assert.equal(
    steps[guard].run,
    "bash .github/actions/intentional-release/publish/cargo-config.sh",
  );
  assert.equal(steps[guard].if, "steps.verify.outputs.answer == 'run'");
  // Before the job can hold the crates.io token, and before any Cargo runs.
  const auth = steps.findIndex((step) => step.id === "crates-auth");
  assert.notEqual(auth, -1);
  assert.ok(guard < auth, "the guard precedes the sign-in");
  assert.ok(guard < index("Set up Cargo 1.90.0"), "and the toolchain");
  assert.ok(
    steps.slice(0, guard).every((step) => !/\bcargo\b/.test(step.run ?? "")),
    "no step before the guard runs Cargo",
  );
  // Only the sign-in's steps after it hold the token, and only the publish
  // step reads it.
  assert.ok(index("Publish crates in dependency order") > auth);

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

test("passes Cargo the pinned toolchain and dependencies first, and skips an already published dependency", () => {
  const work = temp("cargo");
  const log = join(work, "uploads");
  const publish = script(
    "publish-crates-io",
    "publish",
    "Publish crates in dependency order",
  );
  const mock = [
    "cargo() {",
    '  if [[ $2 == metadata ]]; then printf \'%s\' "$WORKSPACE"; else printf \'%s\\n\' "$*" >>"$LOG"; fi',
    "}",
    "curl() {",
    "  local output=",
    "  while [[ $1 != --output ]]; do shift; done",
    "  output=$2",
    "  if [[ $5 == https://index.crates.io/in/te/intentional-core && $PUBLISHED == yes ]]; then",
    '    printf \'%s\\n\' \'{"name":"intentional-core","vers":"1.2.3","cksum":"different","yanked":false}\' >"$output"',
    "    printf 200",
    "  else printf 404; fi",
    "}",
  ].join("\n");
  const env = {
    CARGO_VERSION: "1.90.0",
    VERSIONS: '{"intentional":"1.2.3"}',
    WORKSPACE: JSON.stringify({
      packages: ["intentional-core", "intentional-cli"].map((name) => ({
        name,
        version: "1.2.3",
      })),
    }),
    LOG: log,
  };
  const command =
    "+1.90.0 publish --registry crates-io --locked --no-verify --package ";
  passed(bash(`${mock}\n${publish}`, { env: { ...env, PUBLISHED: "no" } }));
  assert.equal(
    readFileSync(log, "utf8"),
    `${command}intentional-core\n${command}intentional-cli\n`,
  );
  writeFileSync(log, "");
  const retried = passed(
    bash(`${mock}\n${publish}`, { env: { ...env, PUBLISHED: "yes" } }),
  );
  assert.equal(readFileSync(log, "utf8"), `${command}intentional-cli\n`);
  assert.match(retried, /Intentional Release verifies its checksum/);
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

// The npm publish step with the registry and the npm client replaced by
// shell functions: nothing here reaches the real registry. The registry holds
// `metadata` for the version and `tags` for the package's dist-tags; the
// client logs each publish and each dist-tag add.
const npmPublish = ({ version = "1.2.3-beta.1" } = {}) => {
  const work = temp("npm");
  const archive = join(
    work,
    "npm-tarballs",
    `wyrd-company-intentional-${version}.tgz`,
  );
  mkdirSync(join(work, "npm-tarballs"));
  const bytes = "the staged tarball\n";
  writeFileSync(archive, bytes);
  const publishLog = join(work, "npm-publish");
  const tagLog = join(work, "npm-dist-tag");
  writeFileSync(publishLog, "");
  writeFileSync(tagLog, "");
  const reads = join(work, "tag-reads");
  writeFileSync(reads, "0");
  const publish = script(
    "publish-npm",
    "publish",
    "Publish the staged tarballs with trusted publishing",
  );
  const mock = [
    "curl() {",
    "  local url output",
    "  for url; do :; done",
    '  while [[ $1 != --output ]]; do shift; done; output="$2"',
    '  case "$url" in',
    "    https://registry.npmjs.org/%40wyrd-company%2Fintentional/*)",
    `      [[ $url == */${version} ]] || exit 7`,
    '      printf \'%s\' "$METADATA" >"$output"; printf \'%s\' "$STATUS" ;;',
    "    https://registry.npmjs.org/-/package/%40wyrd-company%2Fintentional/dist-tags)",
    '      n=$(($(cat "$READS") + 1)); echo $n >"$READS"',
    "      status=$(printf '%s\\n' $TAGS_STATUS | sed -n \"$n\"p)",
    "      [[ -n $status ]] || status=$(printf '%s\\n' $TAGS_STATUS | tail -n 1)",
    '      printf \'%s\' "$TAGS" >"$output"; printf \'%s\' "$status" ;;',
    "    *) exit 7 ;;",
    "  esac",
    "}",
    "npm() {",
    '  case "$1" in',
    '    publish) printf \'%s\\n\' "$@" >"$PUBLISH_LOG"; for arg; do :; done; cat -- "$arg" >>"$PUBLISH_LOG" ;;',
    '    dist-tag) printf \'%s\\n\' "$@" >>"$TAG_LOG"; [[ -z $TAG_FAILS ]] ;;',
    "    *) exit 7 ;;",
    "  esac",
    "}",
  ].join("\n");
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const env = {
    RUNNER_TEMP: work,
    GITHUB_WORKSPACE: rendered.target,
    VERSION: version,
    PACKAGES: '["@wyrd-company/intentional"]',
    PUBLISH_LOG: publishLog,
    TAG_LOG: tagLog,
    READS: reads,
    TAG_READ_SECONDS: "0",
    METADATA: JSON.stringify({ dist: { integrity } }),
    TAGS: "{}",
    TAGS_STATUS: "200",
    TAG_FAILS: "",
  };
  return {
    archive,
    bytes,
    publishes: () => readFileSync(publishLog, "utf8"),
    tagAdds: () => readFileSync(tagLog, "utf8"),
    tagReads: () => Number(readFileSync(reads, "utf8")),
    // `registry` is what the registry holds; the step runs against it.
    run: (registry) =>
      bash(`${mock}\n${publish}`, { env: { ...env, ...registry } }),
  };
};

test("uploads the npm tarball as staged, skips a matching version, and refuses a mismatch", () => {
  const { archive, bytes, publishes, run: attempt } = npmPublish();
  passed(attempt({ STATUS: "404", TAGS: '{"next":"1.2.3-beta.1"}' }));
  assert.equal(
    publishes(),
    [
      "publish",
      "--ignore-scripts",
      "--access",
      "public",
      "--registry=https://registry.npmjs.org",
      "--tag=next",
      "--",
      archive,
      bytes,
    ].join("\n"),
  );

  const published = npmPublish();
  passed(published.run({ STATUS: "200", TAGS: '{"next":"1.2.3-beta.1"}' }));
  assert.equal(published.publishes(), "");

  const different = npmPublish();
  const result = different.run({
    STATUS: "200",
    METADATA: '{"dist":{"integrity":"sha512-other"}}',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /different integrity/);
  assert.equal(different.publishes(), "");
  assert.equal(different.tagAdds(), "");
});

test("sets the release's dist-tag when the version is already published and the tag is missing or elsewhere", () => {
  const added = (version, tag) =>
    `${[
      "dist-tag",
      "add",
      "--registry=https://registry.npmjs.org",
      "--",
      `@wyrd-company/intentional@${version}`,
      tag,
    ].join("\n")}\n`;
  // A first attempt published the version and failed before setting the tag.
  const missing = npmPublish();
  const output = passed(
    missing.run({ STATUS: "200", TAGS: '{"latest":"1.0.0"}' }),
  );
  assert.match(
    output,
    /The next tag of @wyrd-company\/intentional points at nothing/,
  );
  assert.equal(missing.publishes(), "");
  assert.equal(missing.tagAdds(), added("1.2.3-beta.1", "next"));

  // The tag was moved by hand to an older version, and another tag exists.
  const older = npmPublish();
  passed(
    older.run({
      STATUS: "200",
      TAGS: '{"next":"1.2.3-beta.0","latest":"1.0.0"}',
    }),
  );
  assert.equal(older.tagAdds(), added("1.2.3-beta.1", "next"));

  // A stable release uses latest.
  const stable = npmPublish({ version: "1.2.3" });
  passed(
    stable.run({
      STATUS: "200",
      TAGS: '{"latest":"1.2.2","next":"1.2.3-beta.1"}',
    }),
  );
  assert.equal(stable.tagAdds(), added("1.2.3", "latest"));

  // A fresh publish also leaves the tag correct, and is checked.
  const fresh = npmPublish();
  passed(fresh.run({ STATUS: "404", TAGS: '{"latest":"1.0.0"}' }));
  assert.match(fresh.publishes(), /--tag=next/);
  assert.equal(fresh.tagAdds(), added("1.2.3-beta.1", "next"));
});

test("leaves a dist-tag alone when it is right or a newer release holds it", () => {
  const right = npmPublish();
  const output = passed(
    right.run({ STATUS: "200", TAGS: '{"next":"1.2.3-beta.1"}' }),
  );
  assert.match(output, /already points at 1\.2\.3-beta\.1/);
  assert.equal(right.tagAdds(), "");

  for (const [version, holder, tags] of [
    ["1.2.3-beta.1", "1.2.3-beta.2", '{"next":"1.2.3-beta.2"}'],
    ["1.2.3-beta.1", "1.2.3", '{"next":"1.2.3"}'],
    ["1.2.3", "1.10.0", '{"latest":"1.10.0"}'],
  ]) {
    const newer = npmPublish({ version });
    const result = passed(newer.run({ STATUS: "200", TAGS: tags }));
    assert.match(
      result,
      new RegExp(`points at ${holder.replaceAll(".", "\\.")}, which is newer`),
    );
    assert.equal(newer.tagAdds(), "", `${version} under ${holder}`);
  }
});

test("fails plainly when the dist-tag cannot be read or set", () => {
  const unreadable = npmPublish();
  const read = unreadable.run({ STATUS: "200", TAGS_STATUS: "503" });
  assert.notEqual(read.status, 0);
  assert.match(
    read.stdout,
    /::error::npm returned HTTP 503 for the dist-tags of @wyrd-company\/intentional/,
  );
  assert.equal(unreadable.tagAdds(), "");

  const refused = npmPublish();
  const set = refused.run({
    STATUS: "200",
    TAGS: '{"latest":"1.0.0"}',
    TAG_FAILS: "1",
  });
  assert.notEqual(set.status, 0);
  assert.match(
    set.stdout,
    /::error::npm did not set the next tag of @wyrd-company\/intentional to 1\.2\.3-beta\.1\. Trusted publishing needs the Allow npm dist-tag option/,
  );
});

test("reads the dist-tags again when a version just published is not served yet, and stops after five reads", () => {
  const added = (version, tag) =>
    `${["dist-tag", "add", "--registry=https://registry.npmjs.org", "--", `@wyrd-company/intentional@${version}`, tag].join("\n")}\n`;
  // The first read after a publish answers 404, then the registry serves it.
  const lagging = npmPublish();
  passed(
    lagging.run({
      STATUS: "404",
      TAGS_STATUS: "404 404 200",
      TAGS: '{"next":"1.2.3-beta.1"}',
    }),
  );
  assert.equal(lagging.tagReads(), 3);
  assert.equal(lagging.tagAdds(), "");

  const stale = npmPublish();
  passed(
    stale.run({
      STATUS: "404",
      TAGS_STATUS: "404 200",
      TAGS: '{"next":"1.2.3-beta.0"}',
    }),
  );
  assert.equal(stale.tagAdds(), added("1.2.3-beta.1", "next"));

  const absent = npmPublish();
  const result = absent.run({ STATUS: "200", TAGS_STATUS: "404" });
  assert.notEqual(result.status, 0);
  assert.equal(absent.tagReads(), 5);
  assert.match(
    result.stdout,
    /::error::npm returned HTTP 404 for the dist-tags/,
  );
});

test("fails plainly when the package has no dist-tag at all, which npm dist-tag add cannot repair", () => {
  const bare = npmPublish();
  const result = bare.run({ STATUS: "200", TAGS: "{}" });
  assert.notEqual(result.status, 0);
  assert.match(
    result.stdout,
    /::error::@wyrd-company\/intentional has no dist-tags on npm, and npm dist-tag add cannot set one when the package has none\. Neither this step nor npm's dist-tag command can set a tag on a package that has none, so a maintainer has to set the next tag to 1\.2\.3-beta\.1 through the registry's API or with npm support/,
  );
  assert.equal(bare.tagAdds(), "");
});

test("compares SemVer versions by precedence", () => {
  const compare = (left, right) =>
    passed(
      run("node", [
        join(
          rendered.target,
          ".github/actions/intentional-release/publish/semver-compare.mjs",
        ),
        left,
        right,
      ]),
    ).trim();
  // The order the SemVer specification lists, each below the next.
  const ascending = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
    "1.0.1",
    "1.2.0",
    "1.10.0",
    "2.0.0",
    "10.0.0",
  ];
  for (const [at, left] of ascending.slice(0, -1).entries()) {
    const right = ascending[at + 1];
    assert.equal(compare(left, right), "-1", `${left} ${right}`);
    assert.equal(compare(right, left), "1", `${right} ${left}`);
  }
  assert.equal(compare("1.0.0+a", "1.0.0+b"), "0");
  const invalid = run("node", [
    join(
      rendered.target,
      ".github/actions/intentional-release/publish/semver-compare.mjs",
    ),
    "latest",
    "1.0.0",
  ]);
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /latest is not a SemVer version/);
});

test("commits the staged formula to the tap and can rerun without a new commit", () => {
  const work = temp("homebrew");
  const tap = join(work, "tap");
  const origin = join(work, "origin.git");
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

  const publish = script(
    "publish-homebrew",
    "publish",
    "Commit and push the staged formula",
  );
  const env = {
    ...gitEnv,
    FORMULA: "Formula/intentional.rb",
    GITHUB_REPOSITORY: sourceRepo,
    RELEASE: releaseTag,
    RUNNER_TEMP: work,
  };
  passed(bash(publish, { cwd: tap, env }));
  assert.equal(
    git(["show", "main:Formula/intentional.rb"], origin),
    bytes.trim(),
  );
  const published = git(["rev-parse", "main"], origin);
  assert.match(passed(bash(publish, { cwd: tap, env })), /already matches/);
  assert.equal(git(["rev-parse", "main"], origin), published);
});

test("isolates draft downloads from npm publishing and the tap deploy key", () => {
  const secret = "HOMEBREW_TAP_DEPLOY_KEY";
  for (const file of ["publish-npm", "publish-homebrew"]) {
    const { download, publish, report } = workflow(file).jobs;
    assert.equal(download.permissions.contents, "write");
    assert.equal(publish.permissions.contents, "read");
    assert.equal(report.permissions.contents, "read");
    assert.ok(!JSON.stringify(download).includes(secret));
    assert.ok(!JSON.stringify(report).includes(secret));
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
      file === "publish-homebrew" ? ["Checkout the tap's default branch"] : [],
    );
  }
});

test("passes the tag, public release link and notes to the announcement recipe with its own secret", () => {
  const parsed = workflow("announce");
  const { announce, report } = parsed.jobs;
  assert.equal(announce.permissions.contents, "read");
  assert.equal(report.permissions.contents, "read");
  const recipe = announce.steps.find(
    (step) => step.name === "Send the announcement",
  );
  assert.equal(recipe.uses, intentionalAnswers.announce_recipe);
  assert.equal(recipe.if, "steps.verify.outputs.answer == 'run'");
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
  delete recipe.env;
  assert.ok(!JSON.stringify(parsed).includes(secret));
});

test("prepares multiline notes and omits the GitHub Release link on a target-free release", () => {
  const work = temp("announce");
  const notesPath = join(work, "notes.md");
  const output = join(work, "output");
  const summary = join(work, "summary");
  const notes = "### Features\n\n- Make releases easier to follow.\n";
  writeFileSync(notesPath, notes);
  const prepare = script("announce", "announce", "Prepare announcement inputs");
  const releaseOutput = (targets) => {
    writeFileSync(output, "");
    passed(
      bash(prepare, {
        env: {
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: sourceRepo,
          GITHUB_SERVER_URL: "https://github.example",
          NOTES: notesPath,
          STAGING_TAG: "docs@1.2.3",
          TARGETS: JSON.stringify(targets),
        },
      }),
    );
    const [url, delimiter, ...rest] = readFileSync(output, "utf8").split("\n");
    assert.match(delimiter, /^notes<<[0-9a-f]{32}$/);
    assert.equal(rest.at(-2), delimiter.slice("notes<<".length));
    assert.equal(rest.slice(0, -2).join("\n"), notes);
    return url.slice("url=".length);
  };
  const url = releaseOutput(["github-release", "npm"]);
  assert.equal(
    url,
    "https://github.example/example/project/releases/tag/docs%401.2.3",
  );
  assert.equal(releaseOutput([]), "");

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
