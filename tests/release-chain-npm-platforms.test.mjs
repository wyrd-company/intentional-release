import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { startRegistry } from "./fixtures/release-chain/registry.mjs";
import {
  actionlint,
  applied,
  fixturePath,
  intentionalAnswers,
  intentionalModel,
  scratch,
} from "./fixtures/release-chain/render.mjs";

const scope = "@fixture-platform";
const version = "1.2.3";
const systems = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"];
const platforms = systems.map((system) => `${scope}/${system}`);
const launcher = `${scope}/launcher`;
const names = [launcher, ...platforms];
const fileOf = (name) => `fixture-platform-${name}-${version}.tgz`;
const stage = mkdtempSync(join(scratch, "platform-release-"));
const runner = join(stage, "runner");
const prepared = join(stage, "prepared");
const versions = JSON.stringify({ intentional: version });
const releaseTargets = JSON.stringify(["github-release", "npm"]);
const env = {
  ...process.env,
  RUNNER_TEMP: runner,
  STAGED: prepared,
  TARGETS: releaseTargets,
  VERSIONS: versions,
  VERSION: version,
  npm_config_userconfig: join(stage, "npmrc"),
  npm_config_globalconfig: join(stage, "npm-globalrc"),
  npm_config_cache: join(stage, "npm-cache"),
};

let repository;
let jobs;
let packCheck;
let stagedFiles;
const success = ({ status, stdout, stderr }) => {
  assert.equal(status, 0, stdout + stderr);
  return stdout;
};
const run = (command, args, more = {}, cwd = repository) =>
  spawnSync(command, args, { cwd, env: { ...env, ...more }, encoding: "utf8" });
const bash = (script, more) =>
  run("bash", ["-euo", "pipefail", "-c", script], more);
const yaml = (file) => JSON.parse(success(run("yq", ["-o=json", ".", file])));
const named = (job, name) => {
  const step = job.steps.find((step) => step.name === name);
  assert.ok(step, name);
  return step;
};

function writeAction(path, inputs, args, bindings) {
  mkdirSync(join(repository, path), { recursive: true });
  writeFileSync(
    join(repository, path, "action.yml"),
    JSON.stringify({
      name: path.split("/").at(-1),
      description: "Release fixture",
      inputs: Object.fromEntries(
        inputs.map((input) => [input, { description: input }]),
      ),
      runs: {
        using: "composite",
        steps: [
          {
            shell: "bash",
            env: Object.fromEntries(
              Object.entries(bindings).map(([variable, input]) => [
                variable,
                `\${{ inputs.${input} }}`,
              ]),
            ),
            run: args,
          },
        ],
      },
    }),
  );
}

before(async () => {
  ({ target: repository } = applied({
    ...intentionalAnswers,
    release_model: intentionalModel,
    targets: ["github-release", "npm"],
    github_release_builds: systems.map((name) => `${name} ubuntu-latest`),
    github_release_archives: [],
    github_release_rehearse: false,
    npm_packages: names,
    npm_build_recipe: "./.github/actions/build-npm",
    npm_from_builds: true,
    npm_from_release: false,
  }));
  copyFileSync(
    fixturePath("npm-platforms.mjs"),
    join(repository, ".github/npm-platforms.mjs"),
  );
  writeAction(
    "./.github/actions/build-release",
    ["target", "output-directory"],
    "node .github/npm-platforms.mjs build",
    { BUILD: "target", OUTPUT_DIRECTORY: "output-directory" },
  );
  writeAction(
    "./.github/actions/build-npm",
    ["output-directory", "files-directory", "version"],
    "node .github/npm-platforms.mjs pack",
    {
      OUTPUT_DIRECTORY: "output-directory",
      FILES_DIRECTORY: "files-directory",
      VERSION: "version",
    },
  );
  writeAction(
    "./.github/actions/smoke-release",
    ["target", "files-directory", "archive-directory", "version"],
    "true",
    {},
  );
  jobs = Object.fromEntries(
    ["build", "smoke", "publish-npm"].map((name) => [
      name,
      yaml(`.github/workflows/${name}.yml`).jobs,
    ]),
  );
  actionlint(repository);
  mkdirSync(runner);
  mkdirSync(prepared);
  for (const { name, runner: label } of jobs.build.build.strategy.matrix
    .include) {
    assert.equal(label, "ubuntu-latest");
    const build = named(jobs.build.build, "Build");
    const [{ run }] = yaml(join(build.uses, "action.yml")).runs.steps;
    success(
      bash(run, {
        BUILD: name,
        OUTPUT_DIRECTORY: join(runner, "builds", name),
      }),
    );
  }
  const { prepare } = jobs.build;
  const collect = named(
    prepare,
    "Collect the GitHub Release's files and write SHA256SUMS",
  );
  success(bash(collect.run, collect.env));
  success(bash(named(prepare, "Create the npm recipe output directory").run));
  const pack = named(prepare, "Build and pack the npm packages");
  const [{ run }] = yaml(join(pack.uses, "action.yml")).runs.steps;
  assert.match(
    pack.with["files-directory"],
    /format\('\{0\}\/github-release', env.STAGED\)/,
  );
  success(
    bash(run, {
      OUTPUT_DIRECTORY: pack.with["output-directory"].replace(
        `\${{ runner.temp }}`,
        runner,
      ),
      FILES_DIRECTORY: join(prepared, "github-release"),
    }),
  );
  const collectTarballs = named(prepare, "Collect the npm recipe tarballs");
  success(
    bash(collectTarballs.run, { ...collectTarballs.env, VERSION: version }),
  );
  packCheck = named(prepare, "Check the packed npm packages");
  success(
    bash(packCheck.run, { NPM_BUILDS_TARGET: packCheck.env.NPM_BUILDS_TARGET }),
  );
  ({ stagedFiles } = await import(
    pathToFileURL(
      join(repository, ".github/actions/intentional-release/stage/index.mjs"),
    )
  ));
});

const editPackage = (folder, name, edit) => {
  const archive = join(folder, fileOf(name));
  const unpack = mkdtempSync(join(scratch, "edit-package-"));
  success(run("tar", ["-xzf", archive, "-C", unpack]));
  const source = join(unpack, "package");
  const path = join(source, "package.json");
  const manifest = JSON.parse(readFileSync(path));
  edit(manifest, source);
  writeFileSync(path, JSON.stringify(manifest));
  success(run("tar", ["-czf", archive, "-C", unpack, "package"]));
};

const changedPackage = (name, edit, message) => {
  const directory = mkdtempSync(join(scratch, "changed-npm-"));
  cpSync(prepared, directory, { recursive: true });
  editPackage(join(directory, "npm"), name, edit);
  const check = bash(packCheck.run, {
    STAGED: directory,
    NPM_BUILDS_TARGET: packCheck.env.NPM_BUILDS_TARGET,
  });
  assert.equal(check.status, 1, check.stdout + check.stderr);
  assert.match(check.stderr, message);
};

const arm = "@fixture-platform/darwin-arm64";
test("pack check refuses a launcher's old optional dependency version", () => {
  changedPackage(
    "launcher",
    (manifest) => {
      manifest.optionalDependencies[arm] = "1.2.2";
    },
    /launcher: optionalDependencies\.@fixture-platform\/darwin-arm64 must be exactly 1\.2\.3/,
  );
});

test("pack check refuses a platform dependency also declared as required", () => {
  changedPackage(
    "launcher",
    (manifest) => {
      manifest.dependencies = { [arm]: version };
    },
    /launcher: dependencies names @fixture-platform\/darwin-arm64/,
  );
});

test("pack check refuses a declared bundled platform package", () => {
  changedPackage(
    "launcher",
    (manifest) => {
      manifest.bundleDependencies = [arm];
    },
    /launcher: bundleDependencies bundles @fixture-platform\/darwin-arm64/,
  );
});

test("pack check refuses a platform package bundled in the tarball", () => {
  changedPackage(
    "launcher",
    (_, folder) => {
      const bundled = join(folder, "node_modules", arm);
      mkdirSync(bundled, { recursive: true });
      writeFileSync(join(bundled, "package.json"), "{}");
    },
    /launcher: tarball bundles a copy of @fixture-platform\/darwin-arm64/,
  );
});

test("pack check refuses a platform package from another npm target", () => {
  const directory = mkdtempSync(join(scratch, "cross-target-"));
  cpSync(prepared, directory, { recursive: true });
  mkdirSync(join(directory, "npm-other"));
  copyFileSync(
    join(directory, "npm", fileOf("darwin-arm64")),
    join(directory, "npm-other", fileOf("darwin-arm64")),
  );
  const planFile = join(repository, ".github/intentional/plan.json");
  const original = readFileSync(planFile);
  const plan = JSON.parse(original);
  plan.targets.npm.consumer_path.packages = names.filter(
    (name) => name !== arm,
  );
  plan.targets["npm-other"] = structuredClone(plan.targets.npm);
  plan.targets["npm-other"].consumer_path.packages = [arm];
  writeFileSync(planFile, JSON.stringify(plan));
  try {
    const check = bash(packCheck.run, {
      STAGED: directory,
      TARGETS: JSON.stringify(["github-release", "npm", "npm-other"]),
      NPM_BUILDS_TARGET: "npm",
    });
    assert.equal(check.status, 1, check.stdout + check.stderr);
    assert.match(
      check.stderr,
      /launcher: dependency @fixture-platform\/darwin-arm64 must be in the same npm target/,
    );
  } finally {
    writeFileSync(planFile, original);
  }
});

test("pack check refuses a platform package without exactly one supported os", () => {
  changedPackage(
    "darwin-arm64",
    (manifest) => {
      manifest.os.push("linux");
    },
    /darwin-arm64: os must name one system/,
  );
});

test("pack check refuses a platform package without exactly one supported cpu", () => {
  changedPackage(
    "darwin-arm64",
    (manifest) => {
      manifest.cpu.push("x64");
    },
    /darwin-arm64: cpu must name one processor/,
  );
});

test("pack check refuses a platform package with no program", () => {
  changedPackage(
    "darwin-arm64",
    (_, folder) => {
      rmSync(join(folder, "program"));
    },
    /darwin-arm64: tarball holds no ELF, Mach-O or PE program/,
  );
});

test("pack check refuses a program for another operating system", () => {
  changedPackage(
    "darwin-arm64",
    (manifest) => {
      manifest.os = ["linux"];
    },
    /darwin-arm64: package\/program is built for darwin, but os names linux/,
  );
});

test("pack check refuses a program for another processor", () => {
  changedPackage(
    "darwin-arm64",
    (_, folder) => {
      const file = join(folder, "program");
      const bytes = readFileSync(file);
      bytes.writeUInt32LE(0x01000007, 4);
      writeFileSync(file, bytes);
    },
    /darwin-arm64: package\/program is built for x64, but cpu names arm64/,
  );
});

test("pack check says that a universal macOS program is for more than one processor", () => {
  changedPackage(
    "darwin-arm64",
    (_, folder) => {
      const universal = Buffer.alloc(64);
      universal.writeUInt32BE(0xcafebabe);
      universal.writeUInt32BE(2, 4);
      writeFileSync(join(folder, "program"), universal);
    },
    /darwin-arm64: package\/program is built for more than one processor, but cpu names arm64/,
  );
});

test("pack check refuses a program without an executable bit", () => {
  changedPackage(
    "darwin-arm64",
    (_, folder) => {
      chmodSync(join(folder, "program"), 0o644);
    },
    /darwin-arm64: package\/program has no executable bit/,
  );
});

test("pack check refuses a program with no staged digest match", () => {
  changedPackage(
    "darwin-arm64",
    (_, folder) => {
      const file = join(folder, "program");
      writeFileSync(
        file,
        Buffer.concat([readFileSync(file), Buffer.from("other bytes")]),
      );
    },
    /darwin-arm64: package\/program has no matching SHA-256 digest/,
  );
});

let toolsReady = false;
function installTools() {
  if (toolsReady) return;
  const tools = named(jobs.smoke.npm, "Install Verdaccio and the npm clients");
  success(bash(tools.run, tools.env));
  toolsReady = true;
}

function runSmoke(change, planChange, more) {
  installTools();
  const caseRunner = mkdtempSync(join(scratch, "platform-smoke-"));
  symlinkSync(
    join(runner, "npm-smoke-tools"),
    join(caseRunner, "npm-smoke-tools"),
    "dir",
  );
  const tarballs = join(caseRunner, "staged");
  cpSync(join(prepared, "npm"), tarballs, { recursive: true });
  change(tarballs);
  const planPath = join(repository, ".github/intentional/plan.json");
  const original = readFileSync(planPath);
  if (planChange) {
    const plan = JSON.parse(original);
    planChange(plan.targets.npm);
    writeFileSync(planPath, JSON.stringify(plan));
  }
  try {
    const smoke = named(
      jobs.smoke.npm,
      "Install and test the staged npm tarballs",
    );
    return bash(smoke.run, {
      RUNNER_TEMP: caseRunner,
      INTENTIONAL_RELEASE_FILES: join(prepared, "github-release"),
      ...more,
    });
  } finally {
    if (planChange) writeFileSync(planPath, original);
  }
}

function smokeFailure(result, message) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, message);
}

for (const [field, value] of Object.entries({
  name: "unexpected-name",
  version: "9.8.7",
})) {
  test(`smoke check refuses the installed launcher's wrong ${field}`, () => {
    smokeFailure(
      runSmoke((tarballs) =>
        editPackage(tarballs, "launcher", (manifest, folder) => {
          manifest.scripts = { postinstall: "node change-manifest.cjs" };
          writeFileSync(
            join(folder, "change-manifest.cjs"),
            `
        const fs = require("node:fs");
        const manifest = require("./package.json");
        manifest.${field} = "${value}";
        fs.writeFileSync("package.json", JSON.stringify(manifest));
      `,
          );
        }),
      ),
      /launcher@1\.2\.3: installed package.json names/,
    );
  });
}

for (const [field, values] of Object.entries({
  os: ["darwin"],
  cpu: ["arm64"],
  libc: ["musl"],
})) {
  test(`smoke check skips a platform that differs by ${field}`, () => {
    const installed = mkdtempSync(join(scratch, "unsupported-platform-"));
    const result = run("node", [
      ".github/actions/intentional-release/download/smoke-npm.mjs",
      "find",
      installed,
      launcher,
      version,
      JSON.stringify([
        {
          name: platforms[0],
          version,
          os: ["linux"],
          cpu: ["x64"],
          [field]: values,
        },
      ]),
    ]);
    assert.deepEqual(JSON.parse(success(result)), []);
  });
}

test("a platform package can give its os, cpu and libc as strings", () => {
  const directory = mkdtempSync(join(scratch, "string-fields-"));
  cpSync(prepared, directory, { recursive: true });
  editPackage(join(directory, "npm"), "linux-x64", (manifest) => {
    manifest.os = "linux";
    manifest.cpu = "x64";
  });
  success(
    bash(packCheck.run, {
      STAGED: directory,
      NPM_BUILDS_TARGET: packCheck.env.NPM_BUILDS_TARGET,
    }),
  );

  // The runner uses glibc, so npm and pnpm leave the musl package out.
  const log = success(
    runSmoke((tarballs) => {
      cpSync(join(directory, "npm"), tarballs, { recursive: true });
      editPackage(tarballs, "linux-arm64", (manifest) => {
        manifest.os = "linux";
        manifest.cpu = "x64";
        manifest.libc = "musl";
      });
    }),
  );
  assert.doesNotMatch(log, /missing platform package/);
});

test("smoke check refuses a missing platform package", () => {
  smokeFailure(
    runSmoke((tarballs) =>
      editPackage(tarballs, "linux-x64", (manifest) => {
        manifest.scripts = { postinstall: "node -e 'process.exit(1)'" };
      }),
    ),
    /launcher@1\.2\.3: missing platform package @fixture-platform\/linux-x64@1\.2\.3/,
  );
});

test("smoke check refuses a platform package whose program fails to start", () => {
  smokeFailure(
    runSmoke((tarballs) =>
      editPackage(tarballs, "linux-x64", (_, folder) => {
        rmSync(join(folder, "program"));
      }),
    ),
    /npm: @fixture-platform\/launcher@1\.2\.3 command launcher failed with --help/,
  );
});

test("smoke check refuses a launcher that still passes when the platform package is moved", () => {
  smokeFailure(
    runSmoke((tarballs) =>
      editPackage(tarballs, "launcher", (_, folder) => {
        writeFileSync(
          join(folder, "cli.cjs"),
          "#!/usr/bin/env node\nprocess.exit(0);\n",
        );
      }),
    ),
    /command launcher still succeeds without its platform package. It did not start its program/,
  );
});

test("smoke check requires a launcher to install with pnpm defaults", () => {
  smokeFailure(
    runSmoke((tarballs) =>
      editPackage(tarballs, "launcher", (manifest) => {
        manifest.scripts = { postinstall: "node -e 'process.exit(0)'" };
      }),
    ),
    /pnpm could not install @fixture-platform\/launcher@1\.2\.3 with its default settings/,
  );
});

test("smoke test retries and warns when an ordinary package needs its postinstall script", () => {
  const log = success(
    runSmoke(
      (tarballs) =>
        editPackage(tarballs, "launcher", (manifest, folder) => {
          delete manifest.optionalDependencies;
          manifest.scripts = { postinstall: "node install.cjs" };
          writeFileSync(
            join(folder, "install.cjs"),
            `
      require("node:fs").writeFileSync("installed", process.env.INTENTIONAL_RELEASE_FILES);
    `,
          );
          writeFileSync(
            join(folder, "cli.cjs"),
            `#!/usr/bin/env node
const actual = require("node:fs").readFileSync(require("node:path").join(__dirname, "installed"), "utf8");
if (actual !== process.env.INTENTIONAL_RELEASE_FILES) process.exit(1);
console.log("Installer used the staged GitHub Release files");
`,
          );
        }),
      (target) => {
        target.consumer_path.packages = [launcher];
      },
    ),
  );
  assert.match(log, /ERR_PNPM_IGNORED_BUILDS/);
  assert.match(
    log,
    /::warning::@fixture-platform\/launcher@1\.2\.3 requires pnpm users to approve/,
  );
  assert.equal(
    log.match(/Installer used the staged GitHub Release files/g).length,
    2,
  );
});

test("smoke test takes a package that asks for provenance, which only the publish job can give", () => {
  success(
    runSmoke(
      (tarballs) =>
        editPackage(tarballs, "launcher", (manifest) => {
          delete manifest.optionalDependencies;
          delete manifest.bin;
          manifest.publishConfig = { provenance: true };
        }),
      (target) => {
        target.consumer_path.packages = [launcher];
      },
      // npm looks for the job's OIDC token only in GitHub Actions.
      {
        GITHUB_ACTIONS: "true",
        ACTIONS_ID_TOKEN_REQUEST_URL: undefined,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined,
      },
    ),
  );
});

test("check-npm.mjs refuses a packed tarball with an unexpected publishConfig.registry", () => {
  const badStage = mkdtempSync(join(scratch, "bad-publish-config-"));
  cpSync(prepared, badStage, { recursive: true });
  editPackage(join(badStage, "npm"), "launcher", (manifest) => {
    manifest.publishConfig = { registry: "https://evil.example/npm" };
  });
  const result = run("bash", ["-euo", "pipefail", "-c", packCheck.run], {
    STAGED: badStage,
    NPM_BUILDS_TARGET: packCheck.env.NPM_BUILDS_TARGET,
  });
  assert.equal(result.status, 1);
  assert.match(
    result.stdout + result.stderr,
    /publishConfig\.registry .* does not match https:\/\/registry\.npmjs\.org/,
  );
});

test("check-npm.mjs refuses a packed tarball with publishConfig.tag", () => {
  for (const tag of ["latest", "beta"]) {
    const badStage = mkdtempSync(join(scratch, "bad-publish-tag-"));
    cpSync(prepared, badStage, { recursive: true });
    editPackage(join(badStage, "npm"), "launcher", (manifest) => {
      manifest.publishConfig = { tag };
    });
    const result = run("bash", ["-euo", "pipefail", "-c", packCheck.run], {
      STAGED: badStage,
      NPM_BUILDS_TARGET: packCheck.env.NPM_BUILDS_TARGET,
    });
    assert.equal(result.status, 1);
    assert.match(
      result.stdout + result.stderr,
      /publishConfig\.tag .* is not allowed/,
    );
  }
});

const stagedManifest = () =>
  JSON.stringify({
    targets: Object.fromEntries(
      Object.entries(stagedFiles(prepared)).map(([target, files]) => [
        target,
        { files },
      ]),
    ),
  });
const npmFixtureCall = (step, registry, more) =>
  new Promise((resolve) => {
    const npmConfig = join(stage, "publish-npmrc");
    // The fixture accepts any token. npm's own publish command expects one for
    // the registry it writes to.
    writeFileSync(
      npmConfig,
      `${registry.npm.replace(/^http:/, "")}/:_authToken=fixture\n`,
    );
    const resolvedStepEnv = Object.fromEntries(
      Object.entries(step.env ?? {}).map(([k, v]) => [
        k,
        typeof v === "string" ? v.replaceAll("${{ runner.temp }}", runner) : v,
      ]),
    );
    execFile(
      "bash",
      ["-euo", "pipefail", "-c", step.run],
      {
        cwd: repository,
        env: {
          ...env,
          ...resolvedStepEnv,
          TARGET: "npm",
          VERSION: version,
          STAGED: stagedManifest(),
          NPM_CONFIG_USERCONFIG: npmConfig,
          npm_config_userconfig: npmConfig,
          WAIT_SECONDS: "12",
          POLL_SECONDS: "1",
          ...more,
        },
      },
      (error, stdout, stderr) =>
        resolve({ status: error ? error.code : 0, stdout, stderr }),
    );
  });

test("the rendered jobs stage, install with both clients and publish a launcher with four platform packages", async () => {
  const download = jobs.smoke.download;
  const output = join(runner, "smoke-output");
  const select = download.steps.find(({ id }) => id === "select");
  success(bash(select.run, { STEP: "smoked:npm", GITHUB_OUTPUT: output }));
  const selection = readFileSync(output, "utf8");
  assert.deepEqual(
    JSON.parse(selection.match(/^files=(.*)$/m)[1]),
    names.map((name) => fileOf(name.split("/")[1])),
  );
  cpSync(join(prepared, "npm"), join(runner, "staged"), { recursive: true });
  const checked = named(download, "Check the files against the build's");
  success(bash(checked.run, { STAGED: stagedManifest() }));
  installTools();
  const smoke = named(
    jobs.smoke.npm,
    "Install and test the staged npm tarballs",
  );
  const tested = success(bash(smoke.run));
  assert.match(tested, /Done .* using pnpm v12\.30\.1/);
  assert.deepEqual(
    readFileSync(join(runner, "npm-tested/npm-0.txt"), "utf8")
      .trim()
      .split("\n"),
    [platforms[0]],
  );
  // The report of another target whose name starts with this one's, which the
  // pattern the job gathers artifacts by also matches.
  writeFileSync(join(runner, "npm-tested/npm-docs-0.txt"), "");
  const coverage = success(
    bash(
      named(
        jobs.smoke["npm-coverage"],
        "Warn about platform packages no runner tested",
      ).run,
      { TARGET: "npm" },
    ),
  );
  for (const name of platforms.slice(1))
    assert.ok(
      coverage.includes(`No smoke runner tested ${name}@${version}`),
      coverage,
    );
  assert.ok(!coverage.includes(platforms[0]), coverage);

  const registry = await startRegistry({ tarballDelay: { [arm]: 8 } });
  try {
    const path = join(repository, ".github/intentional/plan.json");
    const plan = JSON.parse(readFileSync(path));
    plan.targets.npm.consumer_path.registry = registry.npm;
    writeFileSync(path, JSON.stringify(plan));
    cpSync(join(prepared, "npm"), join(runner, "npm-tarballs"), {
      recursive: true,
    });
    const publish = named(
      jobs["publish-npm"].publish,
      "Publish the staged tarballs with trusted publishing",
    );
    const served = named(
      jobs["publish-npm"].served,
      "Check that npm serves the staged tarballs",
    );
    assert.equal(publish.env.WAIT_SECONDS, 600);
    assert.equal(publish.env.POLL_SECONDS, 5);
    const delayed = await npmFixtureCall(publish, registry, {
      WAIT_SECONDS: "1",
    });
    assert.equal(delayed.status, 1, delayed.stdout + delayed.stderr);
    assert.match(
      delayed.stdout,
      /npm did not serve @fixture-platform\/darwin-arm64@1\.2\.3 within 1 seconds/,
    );
    assert.deepEqual(
      registry.log.filter((line) => line.startsWith("npm accepted")),
      platforms.map((name) => `npm accepted ${name}@${version}`),
    );
    assert.equal(registry.npmVersion(launcher, version), undefined);
    const retry = success(
      await npmFixtureCall(publish, registry, { WAIT_SECONDS: "25" }),
    );
    for (const platform of platforms) {
      const verified = retry.indexOf(`npm serves ${platform}@${version}`);
      assert.ok(
        verified >= 0 &&
          verified < retry.indexOf(`Published ${launcher}@${version}`),
        retry,
      );
    }
    assert.deepEqual(
      registry.log.filter((line) => line.startsWith("npm accepted")),
      [...platforms, launcher].map((name) => `npm accepted ${name}@${version}`),
    );
    success(await npmFixtureCall(served, registry, { WAIT_SECONDS: "25" }));
    for (const name of names) {
      assert.deepEqual(
        registry.npmVersion(name, version).tarball,
        readFileSync(join(prepared, "npm", fileOf(name.split("/")[1]))),
      );
    }
  } finally {
    await registry.close();
  }
});
