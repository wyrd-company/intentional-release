import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import {
  applied as appliedTemplate,
  fixturePath,
  intentionalAnswers,
  intentionalModel,
  render as renderTemplate,
  scratch,
  serviceChainTemplate,
  setupList,
  template,
  validator,
} from "./fixtures/release-chain/render.mjs";

// These tests cover the service chain's smoke.yml, which the template keeps
// until it is removed, so they render the copy of the template that still
// renders it.
const applied = (answers, options) =>
  appliedTemplate(answers, { templateCopy: serviceChainTemplate, ...options });
const render = (answers, options) =>
  renderTemplate(answers, { templateCopy: serviceChainTemplate, ...options });

const answers = { release_model: intentionalModel, ...intentionalAnswers };
const readWorkflow = (rendered, workflow) => {
  const parsed = spawnSync(
    "yq",
    [
      "--output-format=json",
      ".",
      join(rendered.target, `.github/workflows/${workflow}.yml`),
    ],
    { encoding: "utf8" },
  );
  assert.equal(parsed.status, 0, parsed.stderr);
  return JSON.parse(parsed.stdout);
};

test("only the verified draft downloader holds a write token", () => {
  const { jobs } = readWorkflow(applied(answers), "smoke");
  assert.equal(jobs.download.permissions.contents, "write");
  const isVerify = ({ uses }) => uses?.endsWith("/intentional-release/verify");
  for (const [name, job] of Object.entries(jobs)) {
    assert.equal(job.steps.findIndex(isVerify), 1, name);
    assert.equal(
      job.permissions["id-token"],
      name === "report" ? "write" : undefined,
      name,
    );
    assert.equal(job.steps[0].with["persist-credentials"], false, name);
    if (name !== "download") {
      assert.equal(job.permissions.contents, "read", name);
    }
  }
  assert.equal(
    jobs.download.steps.find(
      ({ name }) => name === "Download files from the draft",
    ).env.TAG,
    `\${{ steps.describe.outputs.staging-tag }}`,
  );
  const upload = jobs.download.steps.find(({ uses }) =>
    uses?.startsWith("actions/upload-artifact@"),
  );
  for (const name of ["binaries", "crates", "npm", "homebrew", "action"]) {
    const download = jobs[name].steps.find(({ uses }) =>
      uses?.startsWith("actions/download-artifact@"),
    );
    assert.equal(download.with.name, upload.with.name, name);
    assert.equal(download.if, "steps.verify.outputs.answer == 'run'", name);
  }
});

test("the build and smoke runner answer round-trips through both workflows", () => {
  // Generate labels using letters, digits, shell-safe punctuation and YAML
  // scalars that would have other types if rendered without quotes.
  const labels = [
    "on",
    "true",
    "null",
    "007",
    "0.5",
    "macos-15",
    "ubuntu-24.04-arm",
    "windows_1",
    "A".repeat(48),
  ];
  const builds = labels.map((label, index) => {
    const smoke = labels[(index + 1) % labels.length];
    return index % 2 === 0
      ? `build.${index} ${label}`
      : `build.${index} ${label} ${smoke}`;
  });
  const binaryAnswers = { ...answers, targets: ["github-release", "npm"] };
  const rendered = applied({
    ...binaryAnswers,
    github_release_archives: [],
    github_release_builds: builds,
  });
  const release = readWorkflow(rendered, "release").jobs.build.strategy.matrix
    .include;
  const smoke = readWorkflow(rendered, "smoke").jobs.binaries.strategy.matrix
    .include;
  assert.deepEqual(
    release.map(({ name, runner }) => `${name} ${runner}`),
    builds.map((entry) => entry.split(" ").slice(0, 2).join(" ")),
  );
  assert.deepEqual(
    smoke.map(({ target, runner }) => `${target} ${runner}`),
    builds.map((entry) => {
      const fields = entry.split(" ");
      return `${fields[0]} ${fields.at(-1)}`;
    }),
  );
  const invalid = render({
    ...binaryAnswers,
    github_release_archives: [],
    github_release_builds: ["build ubuntu-latest ubuntu-24.04-arm extra"],
  });
  assert.equal(invalid.exit, 4);
  assert.ok(invalid.result.errors.github_release_builds);
});

test("npm downloaders receive the staged file convention only when selected", () => {
  const guidance = /Have each npm installer honour INTENTIONAL_RELEASE_FILES/;
  const token = `\${{ runner.temp }}/staged/github-release`;
  for (const fromRelease of [true, false]) {
    const rendered = applied({
      ...answers,
      npm_from_release: fromRelease,
      npm_stand_in: true,
    });
    const { npm } = readWorkflow(rendered, "smoke").jobs;
    const install = npm.steps.find(
      ({ name }) => name === "Install and test the staged npm tarballs",
    );
    assert.equal(
      install.env.INTENTIONAL_RELEASE_FILES,
      fromRelease ? token : undefined,
    );
    assert.match(install.env.VERDACCIO_VERSION, /^\d+\.\d+\.\d+$/);
    assert.equal(
      setupList(rendered.result).some((line) => guidance.test(line)),
      fromRelease,
    );
  }
});

const homebrewMatrix = (github_release_builds) =>
  readWorkflow(
    applied({
      ...answers,
      targets: ["github-release", "homebrew", "npm"],
      github_release_archives: [],
      github_release_builds,
    }),
    "smoke",
  ).jobs.homebrew.strategy.matrix.runner;

test("Homebrew follows the release smoke runners for its supported platforms", () => {
  assert.deepEqual(
    homebrewMatrix(["aarch64-apple-darwin macos-latest macos-15"]),
    ["macos-15"],
  );
  assert.deepEqual(homebrewMatrix(intentionalAnswers.github_release_builds), [
    "ubuntu-latest",
    "macos-latest",
  ]);
  const unsupported = render({
    ...answers,
    github_release_archives: [],
    github_release_builds: ["x86_64-pc-windows-msvc windows-latest"],
  });
  assert.equal(unsupported.result.kind, "stop");
  assert.match(
    unsupported.result.label,
    /Homebrew needs an x86-64 Linux or macOS archive/,
  );
});

const armLinuxBuild = "linux-arm64 ubuntu-latest ubuntu-24.04-arm";

test("Homebrew uses ubuntu-latest for x86-64 Linux even when the ARM build is listed first", () => {
  const builds = [
    armLinuxBuild,
    "linux-x86_64 ubuntu-24.04",
    "mac-arm macos-15",
  ];
  assert.deepEqual(homebrewMatrix(builds), ["ubuntu-latest", "macos-15"]);
  assert.deepEqual(homebrewMatrix(builds.toReversed()), [
    "ubuntu-latest",
    "macos-15",
  ]);
  assert.deepEqual(homebrewMatrix([armLinuxBuild, "mac-arm macos-15"]), [
    "macos-15",
  ]);
});

test("the interview refuses Homebrew when the only build is ARM Linux", () => {
  const unsupported = render({
    ...answers,
    github_release_archives: [],
    github_release_builds: [armLinuxBuild],
  });
  assert.equal(unsupported.result.kind, "stop");
  assert.match(
    unsupported.result.label,
    /Homebrew needs an x86-64 Linux or macOS archive/,
  );
});

test("the tagged Action runs after the staged build has been installed on its native runner", () => {
  const rendered = applied({
    ...answers,
    targets: ["github-release", "github-action-major-tag", "npm"],
    github_release_archives: [],
    github_release_builds: [
      "mac-arm macos-latest",
      "aarch64-unknown-linux-gnu ubuntu-latest Ubuntu-24.04-ARM",
      "x86_64-unknown-linux-gnu ubuntu-latest",
    ],
    github_action_smoke_inputs: [
      "command=check",
      'working-directory=./a=b "c"',
      "true=",
    ],
  });
  const { action, report } = readWorkflow(rendered, "smoke").jobs;
  assert.match(action.steps[0].uses, /^actions\/checkout@/);
  assert.equal(action.steps[0].with["fetch-depth"], 0);
  assert.equal(action["runs-on"], "ubuntu-24.04-arm");
  assert.ok(report.needs.includes("action"));
  assert.equal(action.steps.at(-3).with.path, `\${{ runner.temp }}/staged`);
  assert.equal(action.steps.at(-2).uses, answers.github_release_smoke_recipe);
  assert.deepEqual(action.steps.at(-2).with, {
    target: "aarch64-unknown-linux-gnu",
    version: `\${{ needs.download.outputs.version }}`,
    "files-directory": `\${{ runner.temp }}/staged/github-release`,
  });
  assert.equal(action.steps.at(-1).uses, "./");
  assert.deepEqual(action.steps.at(-1).with, {
    command: "check",
    "working-directory": './a=b "c"',
    true: "",
  });
  for (const entry of action.steps.slice(-3)) {
    assert.equal(entry.if, "steps.verify.outputs.answer == 'run'");
  }
});

test("the Intentional smoke recipe puts the executable the chain extracted on PATH", () => {
  const recipe = spawnSync(
    "yq",
    [
      ".runs.steps[0].run",
      fixturePath("intentional-actions/smoke-release/action.yml"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(recipe.status, 0, recipe.stderr);
  const root = mkdtempSync(join(scratch, "action-path-"));
  const artifact = "intentional-linux-x86_64";
  mkdirSync(join(root, artifact));
  writeFileSync(
    join(root, artifact, "intentional"),
    '#!/bin/bash\nif [[ "$1" == --version ]]; then echo "intentional 0.5.2"; else echo "--take-over --baseline"; fi\n',
    { mode: 0o755 },
  );
  const packed = spawnSync("tar", ["-czf", `${artifact}.tar.gz`, artifact], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(packed.status, 0, packed.stderr);
  const extracted = spawnSync(
    "bash",
    [
      join(
        template,
        "template/.github/actions/intentional-release/builds/extract.sh",
      ),
      join(root, `${artifact}.tar.gz`),
      join(root, "archive"),
    ],
    { encoding: "utf8", env: { ...process.env, RUNNER_OS: "Linux" } },
  );
  assert.equal(extracted.status, 0, extracted.stdout + extracted.stderr);
  const pathFile = join(root, "path");
  const installed = spawnSync("bash", ["-e", "-c", recipe.stdout], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      TARGET: "x86_64-unknown-linux-gnu",
      VERSION: "0.5.2",
      ARCHIVE: join(root, "archive"),
      RUNNER_OS: "Linux",
      RUNNER_TEMP: root,
      GITHUB_PATH: pathFile,
    },
  });
  assert.equal(installed.status, 0, installed.stderr);
  const path = readFileSync(pathFile, "utf8").trim();
  assert.equal(path, join(root, "archive", artifact));
  const binary = spawnSync("intentional", ["--version"], {
    env: { ...process.env, PATH: `${path}:${process.env.PATH}` },
    encoding: "utf8",
  });
  assert.equal(binary.status, 0, binary.stderr);
  assert.equal(binary.stdout.trim(), "intentional 0.5.2");
});

test("a self-contained Action needs no draft assets or smoke inputs", () => {
  const rendered = applied({
    ...answers,
    targets: ["github-action-major-tag", "npm"],
    github_action_unit: "intentional-docs",
    github_action_from_release: false,
    github_action_smoke_inputs: [],
  });
  const { action, download } = readWorkflow(rendered, "smoke").jobs;
  assert.match(action.steps[0].uses, /^actions\/checkout@/);
  assert.equal(action.steps[0].with["fetch-depth"], 0);
  const target = "github-action-major-tag";
  const result = step(
    download.steps.find(({ id }) => id === "select").run,
    rendered.target,
    {
      STEP: `smoked:${target}`,
      TARGETS: JSON.stringify([target]),
      VERSIONS: '{"intentional-docs":"1.2.3"}',
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.outputs, {
    target,
    version: "1.2.3",
    files: "[]",
    archives: "false",
  });
  assert.equal(action.steps.at(-1).uses, "./");
  assert.equal(action.steps.at(-1).with, undefined);
  assert.equal(action.steps.length, 3);
  assert.equal(action.steps[1].id, "verify");
  assert.equal(action.steps.at(-1).if, "steps.verify.outputs.answer == 'run'");
  for (const entry of download.steps.slice(-2)) {
    assert.equal(
      entry.if,
      "steps.verify.outputs.answer == 'run' && (steps.select.outputs.archives == 'true' || steps.select.outputs.files != '[]')",
    );
  }
});

test("npm publishes the staged Windows prerelease with a local tag and native config paths", () => {
  const { target } = applied(answers);
  const fixtures = mkdtempSync(join(scratch, "npm-smoke-"));
  const runner = join(fixtures, "runner");
  const log = join(fixtures, "calls.jsonl");
  mkdirSync(runner);
  const commands = {
    cygpath: `
case "$1:$2" in
  -u:"$RUNNER_TEMP") printf '%s\n' "$POSIX_RUNNER" ;;
  -m:"$POSIX_RUNNER"/npm.*) printf 'D:/a/_temp/%s\n' "\${2##*/}" ;;
  *) exit 1 ;;
esac`,
    curl: `
case "\${!#}" in
  http://127.0.0.1:4873/-/ping) ;;
  http://127.0.0.1:4873/-/user/org.couchdb.user:smoke) printf '%s\n' '{"token":"fixture-token"}' ;;
  *) exit 1 ;;
esac`,
    node: '[[ "$*" == *" --listen 127.0.0.1:4873 --config "* ]]',
    npm: `
jq -nc --args \\
  --arg user "$npm_config_userconfig" --arg global "$npm_config_globalconfig" --arg cache "$npm_config_cache" \\
  '{args: $ARGS.positional, user: $user, global: $global, cache: $cache}' -- "$@" >>"$NPM_LOG"
if [[ "$1" == install && "\${!#}" == "@wyrd-company/intentional@$VERSION" ]]; then
  package="$3/node_modules/@wyrd-company/intentional"
  mkdir -p "$package"
  jq -cn --arg version "$VERSION" '{name: "@wyrd-company/intentional", version: $version}' >"$package/package.json"
fi`,
  };
  for (const [name, script] of Object.entries(commands)) {
    writeFileSync(
      join(fixtures, name),
      `#!/bin/bash\nset -euo pipefail\n${script}\n`,
      { mode: 0o755 },
    );
  }

  const version = "1.2.3-beta.1";
  const run = spawnSync(
    "bash",
    [".github/actions/intentional-release/download/smoke-npm.sh"],
    {
      cwd: target,
      env: {
        ...process.env,
        PATH: `${fixtures}:${process.env.PATH}`,
        RUNNER_OS: "Windows",
        RUNNER_TEMP: String.raw`D:\a\_temp`,
        POSIX_RUNNER: runner,
        NPM_LOG: log,
        VERDACCIO_VERSION: "6.11.4",
        VERSION: version,
      },
      encoding: "utf8",
      timeout: 5000,
    },
  );
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const calls = readFileSync(log, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  const registry = "http://127.0.0.1:4873";
  const publish = calls.find(({ args }) => args[0] === "publish");
  assert.deepEqual(publish?.args, [
    "publish",
    "--registry",
    registry,
    "--tag",
    "smoke",
    "--ignore-scripts",
    join(runner, "staged", `wyrd-company-intentional-${version}.tgz`),
  ]);

  const registryDir = calls[0].args[2];
  const windowsWork = `D:/a/_temp/${basename(dirname(registryDir))}`;
  for (const { user, global, cache } of calls) {
    assert.deepEqual(
      [user, global, cache],
      [
        `${windowsWork}/npmrc`,
        `${windowsWork}/npm-globalrc`,
        `${windowsWork}/cache`,
      ],
    );
  }
  assert.ok(
    calls.some(
      ({ args }) =>
        args[0] === "install" &&
        args.at(-1) === `@wyrd-company/intentional@${version}`,
    ),
  );
});

const step = (script, cwd, env) => {
  const directory = mkdtempSync(join(scratch, "smoke-output-"));
  const output = join(directory, "result");
  const { status, stdout, stderr } = spawnSync("bash", ["-e", "-c", script], {
    cwd,
    env: { ...process.env, ...env, GITHUB_OUTPUT: output },
    encoding: "utf8",
  });
  return {
    status,
    stdout,
    stderr,
    outputs:
      status === 0
        ? Object.fromEntries(
            readFileSync(output, "utf8")
              .trim()
              .split("\n")
              .map((line) => {
                const delimiter = line.indexOf("=");
                return [line.slice(0, delimiter), line.slice(delimiter + 1)];
              }),
          )
        : {},
  };
};

test("file selection uses the target unit's version and requires the named step", () => {
  const rendered = applied(answers);
  const { jobs } = readWorkflow(rendered, "smoke");
  const script = jobs.download.steps.find(({ id }) => id === "select").run;
  const env = {
    VERSIONS: '{"intentional":"1.2.3","intentional-docs":"12.0.0"}',
    TARGETS:
      '["github-release","crates-io","npm","homebrew","github-action-major-tag"]',
  };
  const expected = [
    ["github-release", [], true],
    [
      "crates-io",
      ["intentional-core-1.2.3.crate", "intentional-cli-1.2.3.crate"],
      false,
    ],
    ["npm", ["wyrd-company-intentional-1.2.3.tgz"], true],
    ["homebrew", ["intentional.rb"], true],
    ["github-action-major-tag", [], true],
  ];
  for (const [target, files, archives] of expected) {
    const run = step(script, rendered.target, {
      ...env,
      STEP: `smoked:${target}`,
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(run.outputs, {
      target,
      version: "1.2.3",
      files: JSON.stringify(files),
      archives: String(archives),
    });
  }
  for (const STEP of ["smoked:other", "built", "npm"]) {
    const run = step(script, rendered.target, { ...env, STEP });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /No smoke test for/);
  }
});

test("a passing working job is required for a successful report", () => {
  const rendered = applied(answers);
  const { report } = readWorkflow(rendered, "smoke").jobs;
  const script = report.steps.find(({ id }) => id === "event").run;
  const validateEvent = validator("event");
  for (const result of ["success", "failure", "cancelled", "skipped"]) {
    const run = step(script, rendered.target, {
      DOWNLOAD: "success",
      RESULTS: JSON.stringify([
        "success",
        "skipped",
        result,
        "skipped",
        "skipped",
      ]),
    });
    assert.equal(run.status, 0, run.stderr);
    validateEvent({
      type: run.outputs.type,
      release: "1.2.3",
      step: "smoked:npm",
      body: JSON.parse(run.outputs.body),
    });
    assert.deepEqual(
      run.outputs,
      result === "success"
        ? { type: "StepSucceeded", body: JSON.stringify({ result: {} }) }
        : {
            type: "StepFailed",
            body: JSON.stringify({ result: { job_result: result } }),
          },
    );
  }
});
