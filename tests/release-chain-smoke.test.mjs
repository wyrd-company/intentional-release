import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  applied,
  fixturePath,
  intentionalAnswers,
  intentionalModel,
  render,
  scratch,
  setupList,
  template,
} from "./fixtures/release-chain/render.mjs";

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

test("only the draft downloader holds a write token", () => {
  const { jobs } = readWorkflow(applied(answers), "smoke");
  assert.equal(jobs.download.permissions.contents, "write");
  for (const [name, job] of Object.entries(jobs)) {
    assert.equal(job.permissions["id-token"], undefined, name);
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
  assert.equal(
    upload.with.name,
    `smoke-files-\${{ steps.select.outputs.target }}`,
  );
  for (const [name, target] of [
    ["binaries", "github-release"],
    ["crates", "crates-io"],
    ["npm", `\${{ needs.download.outputs.target }}`],
    ["homebrew", "homebrew"],
    ["action", "github-action-major-tag"],
  ]) {
    const download = jobs[name].steps.find(({ uses }) =>
      uses?.startsWith("actions/download-artifact@"),
    );
    assert.equal(download.with.name, `smoke-files-${target}`, name);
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
  const release = readWorkflow(rendered, "build").jobs.build.strategy.matrix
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
  const token = `\${{ needs.download.outputs.archives == 'true' && format('{0}/staged/github-release', runner.temp) || '' }}`;
  for (const fromRelease of [true, false]) {
    const rendered = applied({
      ...answers,
      npm_from_release: fromRelease,
    });
    const { npm } = readWorkflow(rendered, "smoke").jobs;
    const install = npm.steps.find(
      ({ name }) => name === "Install and test the staged npm tarballs",
    );
    assert.equal(
      install.env.INTENTIONAL_RELEASE_FILES,
      fromRelease ? token : undefined,
    );
    const tools = npm.steps.find(
      ({ name }) => name === "Install Verdaccio and the npm clients",
    );
    for (const pin of ["NPM_VERSION", "PNPM_VERSION", "VERDACCIO_VERSION"]) {
      assert.match(tools.env[pin], /^\d+\.\d+\.\d+$/);
    }
    assert.equal(
      setupList(rendered.result).some((line) => guidance.test(line)),
      fromRelease,
    );
  }
});

const fromBuilds = {
  ...answers,
  targets: ["github-release", "npm"],
  npm_from_release: false,
  npm_build_recipe: "./.github/actions/build-npm",
  npm_from_builds: true,
};

test("npm recipes receive the collected archives and the target uses the native runners", () => {
  for (const handoff of [false, true]) {
    const run = applied(
      handoff
        ? {
            ...fromBuilds,
            targets: [...fromBuilds.targets, "ghcr"],
            ghcr_unit: "intentional",
            ghcr_image: "example/cli",
            ghcr_from_npm: true,
          }
        : fromBuilds,
    );
    const { jobs } = readWorkflow(run, "build");
    const packing = handoff ? jobs["build-npm"] : jobs.prepare;
    assert.ok(packing.needs.includes("build"));
    if (handoff) {
      assert.deepEqual(packing.needs, ["describe", "build"]);
      assert.match(packing.if, /needs.build.result == 'success'/);
      assert.deepEqual(jobs["build-image"].needs, ["describe", "build-npm"]);
    }
    const collected = packing.steps.findIndex(({ run }) =>
      run?.includes("builds/collect.sh"),
    );
    const pack = packing.steps.findIndex(
      ({ uses }) => uses === fromBuilds.npm_build_recipe,
    );
    assert.ok(collected >= 0 && collected < pack);
    assert.match(
      packing.steps[pack].with["files-directory"],
      /contains.*github-release.*github-release.*env.STAGED/,
    );
    const { npm } = readWorkflow(run, "smoke").jobs;
    assert.deepEqual(npm.strategy.matrix.runner, [
      "ubuntu-latest",
      "ubuntu-24.04-arm",
      "macos-latest",
      "windows-latest",
    ]);
    assert.doesNotMatch(JSON.stringify(npm.steps), /INTENTIONAL_RELEASE_FILES/);
  }
});

test("only the npm target of the GitHub Release's unit gets the archives and its runners", () => {
  const run = applied({
    ...fromBuilds,
    npm_unit: "intentional-docs",
    npm_packages: ["@wyrd-company/intentional", "@fixture/one"],
  });
  const { jobs } = readWorkflow(run, "build");
  const packs = jobs.prepare.steps.filter(
    ({ uses }) => uses === fromBuilds.npm_build_recipe,
  );
  assert.equal(
    packs.find(
      ({ with: input }) => input["release-unit"] === "intentional-docs",
    ).with["files-directory"],
    "",
  );
  assert.match(
    packs.find(({ with: input }) => input["release-unit"] === "intentional")
      .with["files-directory"],
    /env.STAGED/,
  );
  const { npm } = readWorkflow(run, "smoke").jobs;
  assert.match(
    npm.strategy.matrix.runner,
    /target == 'npm-intentional'.*macos-latest.*\|\| '\["ubuntu-latest"\]'/,
  );
});

test("the interview refuses archive-backed npm without a matching unit or with a Homebrew formula that installs npm", () => {
  for (const [additional, message] of [
    [
      { npm_unit: "intentional-docs", npm_packages: ["@fixture/one"] },
      /No npm target uses the GitHub Release's release unit/,
    ],
    [
      {
        targets: [...fromBuilds.targets, "homebrew"],
        homebrew_from_release: false,
        homebrew_from_npm: true,
      },
      /Have the formula download the program from the GitHub Release/,
    ],
  ]) {
    const run = render({ ...fromBuilds, ...additional });
    assert.equal(run.result.status, "ended");
    assert.equal(run.result.kind, "stop");
    assert.match(run.result.label, message);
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
  const { action } = readWorkflow(rendered, "smoke").jobs;
  assert.match(action.steps[0].uses, /^actions\/checkout@/);
  assert.equal(action.steps[0].with["fetch-depth"], 0);
  assert.equal(action["runs-on"], "ubuntu-24.04-arm");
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
    kind: target,
    version: "1.2.3",
    files: "[]",
    archives: "false",
  });
  assert.equal(action.steps.at(-1).uses, "./");
  assert.equal(action.steps.at(-1).with, undefined);
  assert.equal(action.steps.length, 2);
  for (const entry of download.steps.slice(-2)) {
    assert.equal(
      entry.if,
      "steps.select.outputs.archives == 'true' || steps.select.outputs.files != '[]'",
    );
  }
});

test("npm publishes to loopback and both Windows clients use native config paths", () => {
  const { target } = applied(answers);
  const fixtures = mkdtempSync(join(scratch, "npm-smoke-"));
  const runner = join(fixtures, "runner");
  const log = join(fixtures, "calls.jsonl");
  const tools = join(runner, "npm-smoke-tools");
  const bin = join(tools, "node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(tools, "node-path"), "D:/a/template/node.exe\r\n");
  const record = `
jq -nc --args \
  --arg user "$npm_config_userconfig" --arg global "$npm_config_globalconfig" --arg cache "$npm_config_cache" \
  '{args: $ARGS.positional, user: $user, global: $global, cache: $cache}' -- "$@" >>"$NPM_LOG"
`;
  const commands = {
    cygpath: `
case "$1:$2" in
  -u:"$RUNNER_TEMP") printf '%s\n' "$POSIX_RUNNER" ;;
  -u:D:/a/template/node.exe) printf '%s\n' "$FAKE_NODE" ;;
  -m:"$POSIX_RUNNER"/*) printf 'D:/a/_temp/%s\n' "\${2#"$POSIX_RUNNER"/}" ;;
  -m:*) printf '%s\n' "$2" ;;
  *) exit 1 ;;
esac`,
    curl: `
case "\${!#}" in
  http://127.0.0.1:4873/-/user/org.couchdb.user:smoke) printf '%s\n' '{"token":"fixture-token"}' ;;
  *) exit 1 ;;
esac`,
    node: `
case "$1" in
  */npm-cli.js) shift; ${record} ;;
  */smoke-npm.mjs)
    case "$2" in
      list) printf '%s\n' "$PACKAGES" ;;
      bins) ;;
      find) printf '[]\n' ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac`,
    "template-node": `
[[ "$1" == "-" && "$2" == D:/a/_temp/npm-smoke-tools && "$3" == D:/a/_temp/npm.*/registry ]]
printf '%s' 4873 >"$POSIX_RUNNER/\${3#D:/a/_temp/}/port"
`,
    "runner/npm-smoke-tools/node_modules/.bin/pnpm": record,
  };
  for (const [name, script] of Object.entries(commands)) {
    writeFileSync(
      join(fixtures, name),
      `#!/bin/bash\nset -euo pipefail\n${script}\n`,
      { mode: 0o755 },
    );
  }

  const version = "1.2.3-beta.1";
  const file = `wyrd-company-intentional-${version}.tgz`;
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
        FAKE_NODE: join(fixtures, "template-node"),
        NPM_LOG: log,
        PACKAGES: JSON.stringify([
          {
            name: "@example/dependency",
            file: "example-dependency-2.0.0.tgz",
            target: "npm-dep",
          },
          {
            name: "@wyrd-company/intentional",
            file,
            target: "npm",
            platforms: [],
          },
        ]),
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
  assert.deepEqual(
    calls.map(({ args }) => args[0]),
    ["publish", "publish", "install", "add"],
  );
  assert.equal(
    calls[0].args.at(-1),
    "D:/a/_temp/staged/example-dependency-2.0.0.tgz",
  );
  assert.deepEqual(calls[1].args, [
    "publish",
    "--registry",
    registry,
    "--tag",
    "smoke",
    "--ignore-scripts",
    "--provenance=false",
    `D:/a/_temp/staged/${file}`,
  ]);
  for (const { args, user, global, cache } of calls) {
    assert.equal(args[args.indexOf("--registry") + 1], registry);
    assert.match(user, /^D:\/a\/_temp\/npm\.[^/]+.*\/npmrc$/);
    assert.equal(global, user.replace(/npmrc$/, "npm-globalrc"));
    assert.equal(cache, user.replace(/npmrc$/, "cache"));
  }
  assert.match(calls[2].user, /\/npm-1\/npmrc$/);
  assert.match(calls[3].user, /\/pnpm-1\/npmrc$/);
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
      kind: target,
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
