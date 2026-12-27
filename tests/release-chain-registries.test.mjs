import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { startRegistry } from "./fixtures/release-chain/registry.mjs";
import {
  actionlint,
  applied,
  fixturePath,
  intentionalAnswers,
  intentionalModel,
  scratch,
  setupList,
  template,
} from "./fixtures/release-chain/render.mjs";

// Renders the standalone chain for Intentional's answers, which publish to
// npm and crates.io, checks its registry publish workflows, and runs their
// scripts with npm and the Cargo the template pins against a fixture
// registry that lists a version some seconds after it accepts it, refuses
// duplicate uploads as npmjs and crates.io do, and can lose a reply, serve a
// tarball late, serve other bytes or answer slowly.

const yaml = (file) => {
  const result = spawnSync("yq", ["-o=json", ".", file], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
const { cargo_version: cargoVersion } = yaml(
  join(template, "template.yml"),
).data;

const rendered = applied({
  release_model: intentionalModel,
  ...intentionalAnswers,
  hooks: [
    "install install.yml intentional follows=npm,crates-io",
    "notes install.yml intentional follows=github-release",
  ],
});
cpSync(
  fixturePath("hook-workflows/publish-docs.yml"),
  join(rendered.target, ".github/workflows/install.yml"),
);
const workflow = (name) =>
  yaml(join(rendered.target, ".github/workflows", name));
const scripts = join(rendered.target, ".github/actions/intentional-release");

// Runs a command without blocking the fixture registry, which answers from
// this process.
const exec = (command, args, { cwd, env = {} } = {}) =>
  new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (data) => {
      output += data;
    });
    child.stderr.on("data", (data) => {
      output += data;
    });
    child.on("error", reject);
    child.on("close", (status) =>
      resolve({ status, output, seconds: (Date.now() - started) / 1000 }),
    );
  });
const succeeded = (result) => {
  assert.equal(result.status, 0, result.output);
  return result;
};
const failed = (result) => {
  assert.equal(result.status, 1, result.output);
  return result;
};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const staged = (target, folder) => ({
  targets: {
    [target]: {
      files: readdirSync(folder)
        .sort()
        .map((name) => ({
          name,
          sha256: sha256(readFileSync(join(folder, name))),
        })),
    },
  },
});

// A checkout of the tagged commit, as each publish job has it: the rendered
// actions, the plan, with the fixture as the registry, and for crates.io the
// fixture's Cargo workspace at its root.
const checkout = (targets) => {
  const folder = mkdtempSync(join(scratch, "registry-checkout-"));
  if (targets["crates-io"])
    cpSync(fixturePath("registry/crates"), folder, { recursive: true });
  cpSync(scripts, join(folder, ".github/actions/intentional-release"), {
    recursive: true,
  });
  mkdirSync(join(folder, ".github/intentional"));
  writeFileSync(
    join(folder, ".github/intentional/plan.json"),
    JSON.stringify({ targets }),
  );
  return folder;
};

describe("the registry publish workflows release.yml calls", () => {
  test("pass actionlint", () => {
    actionlint(rendered.target);
  });

  test("download, publish and wait for npm, with the permissions release.yml grants their call", () => {
    const { jobs } = workflow("publish-npm.yml");
    assert.deepEqual(Object.keys(jobs), ["download", "publish", "served"]);
    assert.deepEqual(jobs.download.permissions, { contents: "write" });
    assert.deepEqual(jobs.publish.permissions, {
      contents: "read",
      "id-token": "write",
    });
    assert.deepEqual(jobs.served.permissions, { contents: "read" });
    assert.equal(jobs.publish.needs, "download");
    assert.deepEqual(jobs.served.needs, ["download", "publish"]);
    const named = (job, name) =>
      jobs[job].steps.find((step) => step.name === name);
    assert.equal(
      named("download", "Check the tarballs against the build's").run,
      'bash .github/actions/intentional-release/staged/check-files.sh "$RUNNER_TEMP/npm-tarballs"',
    );
    const installNpm = named(
      "publish",
      "Install the npm client for trusted publishing",
    );
    assert.equal(
      installNpm.env.NPM_CONFIG_USERCONFIG,
      "${{ runner.temp }}/intentional-release-npm-userconfig",
    );
    assert.equal(
      installNpm.env.NPM_CONFIG_GLOBALCONFIG,
      "${{ runner.temp }}/intentional-release-npm-globalconfig",
    );
    const publishNpm = named(
      "publish",
      "Publish the staged tarballs with trusted publishing",
    );
    assert.equal(
      publishNpm.run,
      'bash .github/actions/intentional-release/publish/npm.sh publish "$RUNNER_TEMP/npm-tarballs"',
    );
    assert.equal(
      publishNpm.env.NPM_CONFIG_USERCONFIG,
      "${{ runner.temp }}/intentional-release-npm-userconfig",
    );
    assert.equal(
      publishNpm.env.NPM_CONFIG_GLOBALCONFIG,
      "${{ runner.temp }}/intentional-release-npm-globalconfig",
    );
    assert.notEqual(
      publishNpm.env.NPM_CONFIG_USERCONFIG,
      publishNpm.env.NPM_CONFIG_GLOBALCONFIG,
    );
    const served = named("served", "Check that npm serves the staged tarballs");
    assert.equal(
      served.run,
      "bash .github/actions/intentional-release/publish/npm.sh served",
    );
    assert.equal(served.env.WAIT_SECONDS, 600);
    assert.equal(served.env.POLL_SECONDS, 5);
    assert.equal(served.env.STAGED, `\${{ inputs.staged }}`);
    // Only the publish job holds the OIDC token npm exchanges.
    assert.equal(JSON.stringify(jobs.download).includes("id-token"), false);
    assert.equal(JSON.stringify(jobs.served).includes("id-token"), false);
  });

  test("checks every pull request with the crates.io publisher's guard", async () => {
    const check = workflow("cargo-config.yml");
    assert.deepEqual(check.on, { pull_request: null });
    assert.deepEqual(check.permissions, { contents: "read" });
    const job = check.jobs["cargo-config"];
    assert.equal(job.name, "Cargo config");
    const [checkoutStep, guard] = job.steps;
    assert.match(checkoutStep.uses, /^actions\/checkout@/);
    assert.deepEqual(checkoutStep.with, { "persist-credentials": false });
    const publishGuard = workflow(
      "publish-crates-io.yml",
    ).jobs.publish.steps.find(({ name }) => name === guard.name);
    assert.equal(
      guard.run,
      "bash .github/actions/intentional-release/publish/cargo-config.sh",
    );
    assert.equal(guard.run, publishGuard.run);

    const cwd = checkout({});
    const checkConfig = () =>
      exec("bash", ["-c", guard.run], {
        cwd,
        env: { GITHUB_WORKSPACE: cwd, CARGO_HOME: "" },
      });
    succeeded(await checkConfig());
    mkdirSync(join(cwd, ".cargo"));
    for (const config of ["config", "config.toml"]) {
      writeFileSync(join(cwd, ".cargo", config), "[build]\njobs = 2\n");
      const result = failed(await checkConfig());
      assert.ok(
        result.output.includes(
          `::error::The checkout holds .cargo/${config}, which Cargo reads`,
        ),
        result.output,
      );
    }
  });

  test("publish and wait for crates.io, checking before the job signs in", () => {
    const { jobs } = workflow("publish-crates-io.yml");
    assert.deepEqual(Object.keys(jobs), ["publish", "served"]);
    assert.deepEqual(jobs.publish.permissions, {
      contents: "read",
      "id-token": "write",
    });
    assert.deepEqual(jobs.served.permissions, { contents: "read" });
    assert.equal(jobs.served.needs, "publish");
    const steps = jobs.publish.steps;
    const index = (match) => steps.findIndex(match);
    const guard = index(
      (step) => step.name === "Refuse a Cargo config in the checkout",
    );
    const check = index((step) => step.id === "check");
    const signIn = index((step) => step.id === "crates-auth");
    const publish = index(
      (step) => step.name === "Publish the crates in dependency order",
    );
    assert.ok(guard > 0 && guard < check && check < signIn && signIn < publish);
    assert.ok(
      steps.slice(0, guard).every((step) => !/\bcargo\b/.test(step.run ?? "")),
      "no step before the guard runs Cargo",
    );
    assert.equal(
      steps[check].run,
      "bash .github/actions/intentional-release/publish/crates.sh check",
    );
    // Nothing to publish, nothing to sign in for.
    for (const step of [steps[signIn], steps[publish]])
      assert.equal(step.if, "steps.check.outputs.unlisted != ''");
    assert.deepEqual(
      steps
        .filter((step) => JSON.stringify(step).includes("crates-auth.outputs"))
        .map((step) => step.name),
      ["Publish the crates in dependency order"],
    );
    assert.equal(steps[publish].env.WAIT_SECONDS, 600);
    assert.equal(steps[publish].env.POLL_SECONDS, 5);
    const served = jobs.served.steps.at(-1);
    assert.equal(
      served.run,
      "bash .github/actions/intentional-release/publish/crates.sh served",
    );
    assert.equal(served.env.VERSION, `\${{ needs.publish.outputs.version }}`);
    assert.equal(served.env.WAIT_SECONDS, 600);
    assert.equal(served.env.POLL_SECONDS, 5);
  });

  test("are called from release.yml before the hooks that follow them, the announcement and the end", () => {
    const { jobs } = workflow("release.yml");
    assert.deepEqual(jobs["publish-npm"].permissions, {
      contents: "write",
      "id-token": "write",
    });
    assert.deepEqual(jobs["publish-crates-io"].permissions, {
      contents: "read",
      "id-token": "write",
    });
    assert.equal(jobs["publish-npm"].with.target, "npm");
    assert.deepEqual(Object.keys(jobs["publish-npm"].with), [
      "release",
      "target",
      "staged",
    ]);
    assert.deepEqual(Object.keys(jobs["publish-crates-io"].with), [
      "release",
      "staged",
    ]);
    for (const id of ["publish-npm", "publish-crates-io"]) {
      assert.equal(jobs[id].secrets, undefined, id);
    }
    // npm follows the GitHub Release in Intentional's answers.
    assert.ok(jobs["publish-npm"].needs.includes("publish-github-release"));
    assert.ok(jobs["hook-install"].needs.includes("publish-npm"));
    assert.ok(jobs["hook-install"].needs.includes("publish-crates-io"));
    assert.equal(jobs["hook-notes"].needs.includes("publish-npm"), false);
    for (const id of ["announce", "end"]) {
      assert.ok(jobs[id].needs.includes("publish-npm"), id);
      assert.ok(jobs[id].needs.includes("publish-crates-io"), id);
    }
  });

  test("stage the npm tarballs and crates, and smoke test them", () => {
    const prepare = workflow("build.yml").jobs.prepare.steps.map(
      (step) => step.name,
    );
    assert.ok(prepare.includes("Package the crates"));
    assert.ok(prepare.includes("Pack the npm packages"));
    const smoke = workflow("smoke.yml").jobs;
    assert.equal(smoke.download.permissions.contents, "write");
    assert.equal(
      smoke.crates.if,
      "needs.download.outputs.target == 'crates-io'",
    );
    assert.equal(smoke.npm.if, "needs.download.outputs.kind == 'npm'");
    assert.equal(
      smoke.npm.steps.find(
        ({ name }) => name === "Install and test the staged npm tarballs",
      ).env.INTENTIONAL_RELEASE_FILES,
      `\${{ needs.download.outputs.archives == 'true' && format('{0}/staged/github-release', runner.temp) || '' }}`,
    );
  });

  test("name release.yml as each registry's trusted publisher in the setup", () => {
    const lines = setupList(rendered.result);
    assert.ok(
      lines.includes(
        "- On crates.io, add a trusted publisher for this repository and the workflow release.yml to each crate: intentional-core, intentional-cli. crates.io trusts the workflow that calls publish-crates-io.yml.",
      ),
    );
    const npm = lines.find((line) => line.startsWith("- On npmjs.com"));
    assert.match(
      npm,
      /the workflow release\.yml to each package, and let it publish with npm publish: @wyrd-company\/intentional\./,
    );
    assert.match(npm, /within two days/);
    assert.equal(
      lines.some((line) => /publish-(npm|crates-io)\.yml to each/.test(line)),
      false,
    );
  });
});

// npm reads its registry's token from this configuration, and nothing of the
// runner's.
const npmEnvironment = (registry) => {
  const folder = mkdtempSync(join(scratch, "npm-config-"));
  const host = registry.npm.replace(/^http:/, "");
  writeFileSync(join(folder, "npmrc"), `${host}/:_authToken=fixture\n`);
  return {
    NPM_CONFIG_USERCONFIG: join(folder, "npmrc"),
    npm_config_cache: join(folder, "cache"),
    npm_config_update_notifier: "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
    // npm sends a request again after a failed one, here without waiting
    // seconds first.
    npm_config_fetch_retry_mintimeout: "100",
    npm_config_fetch_retry_maxtimeout: "500",
  };
};

// Packs the fixture's npm packages at the version given, as build.yml stages
// them.
const packNpm = async (packages, version) => {
  const folder = mkdtempSync(join(scratch, "npm-staged-"));
  for (const name of packages) {
    const source = mkdtempSync(join(scratch, "npm-package-"));
    cpSync(fixturePath(`registry/npm/${name.split("/")[1]}`), source, {
      recursive: true,
    });
    const manifest = JSON.parse(readFileSync(join(source, "package.json")));
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({ ...manifest, version }),
    );
    succeeded(
      await exec("npm", ["pack", source, "--pack-destination", folder], {
        cwd: source,
        env: { npm_config_update_notifier: "false" },
      }),
    );
  }
  return folder;
};

const npmPackages = ["@fixture/one", "@fixture/two"];
const npmRelease = async (registry, { version = "0.1.0", tarballs } = {}) => {
  tarballs ??= await packNpm(npmPackages, version);
  const cwd = checkout({
    npm: {
      kind: "npm",
      release_unit: "fixture",
      follows: [],
      consumer_path: { registry: registry.npm, packages: npmPackages },
    },
  });
  const env = {
    ...npmEnvironment(registry),
    VERSION: version,
    STAGED: JSON.stringify(staged("npm", tarballs)),
    WAIT_SECONDS: "30",
    POLL_SECONDS: "1",
  };
  const npmScript = ".github/actions/intentional-release/publish/npm.sh";
  return {
    tarballs,
    publish: (more = {}) =>
      exec("bash", [npmScript, "publish", tarballs], {
        cwd,
        env: { ...env, ...more },
      }),
    served: (more = {}) =>
      exec("bash", [npmScript, "served"], { cwd, env: { ...env, ...more } }),
  };
};
const accepted = (registry) =>
  registry.log.filter((line) => line.startsWith("npm accepted"));

test("stages, smoke tests and publishes the tarballs from a custom npm recipe", async () => {
  const recipe = "./.github/actions/build-npm";
  const nodeVersion = "26.14.0";
  const { target: cwd } = applied({
    release_model: intentionalModel,
    targets: ["npm"],
    npm_unit: "intentional-docs",
    npm_packages: npmPackages,
    npm_build_recipe: recipe,
    npm_node_version: nodeVersion,
  });
  cpSync(fixturePath("registry/npm-build"), join(cwd, recipe), {
    recursive: true,
  });
  cpSync(fixturePath("registry/npm"), join(cwd, "packages"), {
    recursive: true,
  });
  actionlint(cwd);
  const jobs = (name) => yaml(join(cwd, ".github/workflows", name)).jobs;
  const prepare = jobs("build.yml").prepare;
  const smoke = jobs("smoke.yml").npm;
  const publish = jobs("publish-npm.yml").publish;
  for (const job of [prepare, smoke, publish]) {
    const setup = job.steps.findLast((step) =>
      step.uses?.startsWith("actions/setup-node@"),
    );
    assert.equal(setup.with["node-version"], nodeVersion);
  }
  assert.deepEqual(prepare.permissions, { contents: "read" });
  assert.equal(publish.permissions["id-token"], "write");
  const step = prepare.steps.find((step) => step.uses === recipe);
  const version = "0.2.0-beta.1";
  const versionInput = `\${{ fromJSON(steps.describe.outputs.versions)['intentional-docs'] }}`;
  assert.deepEqual(step.with, {
    version: versionInput,
    "output-directory": `\${{ runner.temp }}/npm-build`,
  });
  const collect = prepare.steps.find(
    (step) => step.name === "Collect the npm recipe tarballs",
  );
  assert.equal(collect.env.VERSION, versionInput);
  assert.equal(collect.if, step.if);
  assert.ok(prepare.steps.indexOf(step) < prepare.steps.indexOf(collect));

  const runner = mkdtempSync(join(scratch, "npm-recipe-"));
  const output = step.with["output-directory"].replace(
    `\${{ runner.temp }}`,
    runner,
  );
  const directory = join(runner, "prepared-release/files");
  mkdirSync(directory, { recursive: true });
  const bash = (script, more = {}) =>
    exec("bash", ["-eo", "pipefail", "-c", script], {
      cwd,
      env: { RUNNER_TEMP: runner, VERSION: version, ...more },
    });
  const create = prepare.steps.find(
    (step) => step.name === "Create the npm recipe output directory",
  );
  succeeded(await bash(create.run));
  const [{ run }] = yaml(join(cwd, recipe, "action.yml")).runs.steps;
  succeeded(await bash(run, { OUTPUT_DIRECTORY: output }));
  succeeded(
    await bash(collect.run, {
      ...collect.env,
      STAGED: directory,
      VERSION: version,
    }),
  );

  const tarballs = join(directory, "npm");
  const staged = join(runner, "staged");
  cpSync(tarballs, staged, { recursive: true });
  const { stagedFiles } = await import(
    pathToFileURL(
      join(cwd, ".github/actions/intentional-release/stage/index.mjs"),
    )
  );
  const manifest = stagedFiles(directory).npm.map(({ name, sha256 }) => ({
    name,
    sha256,
  }));
  const check = jobs("smoke.yml").download.steps.find((step) =>
    step.run?.includes("/staged/check-files.sh"),
  );
  succeeded(
    await bash(check.run, {
      STAGED: JSON.stringify({ targets: { npm: { files: manifest } } }),
    }),
  );
  const tools = smoke.steps.find(
    ({ name }) => name === "Install Verdaccio and the npm clients",
  );
  assert.equal(
    smoke.steps[smoke.steps.indexOf(tools) - 1].with["node-version"],
    "24",
  );
  succeeded(await bash(tools.run, tools.env));
  const smokeStep = smoke.steps.find(
    ({ name }) => name === "Install and test the staged npm tarballs",
  );
  succeeded(await bash(smokeStep.run));

  const registry = await startRegistry({ delay: 0 });
  try {
    const release = await npmRelease(registry, { version, tarballs });
    succeeded(await release.publish());
    succeeded(await release.served());
    assert.deepEqual(accepted(registry), [
      "npm accepted @fixture/one@0.2.0-beta.1",
      "npm accepted @fixture/two@0.2.0-beta.1",
    ]);
  } finally {
    await registry.close();
  }
});

describe("the npm publisher, against a registry that lists a version after it accepts it", () => {
  test("publishes and verifies each npm target at its own version", async () => {
    const registry = await startRegistry({ delay: 0 });
    try {
      const releases = [
        { target: "npm-one", name: "@fixture/one", version: "1.2.3" },
        { target: "npm-two", name: "@fixture/two", version: "2.3.4" },
      ];
      const targets = Object.fromEntries(
        releases.map(({ target, name }) => [
          target,
          {
            kind: "npm",
            release_unit: target,
            follows: [],
            consumer_path: { registry: registry.npm, packages: [name] },
          },
        ]),
      );
      const cwd = checkout(targets);
      const artifacts = await Promise.all(
        releases.map(async (release) => {
          const tarballs = await packNpm([release.name], release.version);
          return { ...release, tarballs };
        }),
      );
      const STAGED = JSON.stringify({
        targets: Object.assign(
          {},
          ...artifacts.map(
            ({ target, tarballs }) => staged(target, tarballs).targets,
          ),
        ),
      });
      const script = ".github/actions/intentional-release/publish/npm.sh";
      const expected = [];
      const registryEnv = npmEnvironment(registry);
      for (const { target, name, version, tarballs } of artifacts) {
        const env = {
          ...registryEnv,
          TARGET: target,
          VERSION: version,
          STAGED,
          WAIT_SECONDS: "30",
          POLL_SECONDS: "1",
        };
        succeeded(
          await exec("bash", [script, "publish", tarballs], { cwd, env }),
        );
        succeeded(await exec("bash", [script, "served"], { cwd, env }));
        expected.push(`npm accepted ${name}@${version}`);
        assert.deepEqual(accepted(registry), expected);
        assert.equal(registry.npmVersion(name, version).tag, "latest");
      }
    } finally {
      await registry.close();
    }
  });

  test("publishes each package in order with its tag, and served waits until npm lists and serves it", async () => {
    const registry = await startRegistry({ delay: 2 });
    try {
      const release = await npmRelease(registry, { version: "0.2.0-beta.1" });
      const published = succeeded(await release.publish());
      assert.deepEqual(accepted(registry), [
        "npm accepted @fixture/one@0.2.0-beta.1",
        "npm accepted @fixture/two@0.2.0-beta.1",
      ]);
      // A prerelease is tagged next, and named so: npm refuses to apply
      // latest by itself to a version lower than one it has.
      assert.equal(
        registry.npmVersion("@fixture/one", "0.2.0-beta.1").tag,
        "next",
      );
      assert.match(
        published.output,
        /Published @fixture\/two@0\.2\.0-beta\.1 with the tag next\./,
      );
      const served = succeeded(await release.served());
      assert.match(
        served.output,
        /npm does not list @fixture\/one@0\.2\.0-beta\.1 yet/,
      );
      assert.match(
        served.output,
        /npm serves @fixture\/one@0\.2\.0-beta\.1 with the staged tarball/,
      );
      assert.match(
        served.output,
        /npm serves @fixture\/two@0\.2\.0-beta\.1 with the staged tarball/,
      );
      // A stable version leaves the tag implicit so npm refuses moving latest backward.
      const stable = await npmRelease(registry, { version: "0.2.0" });
      const stablePublished = succeeded(await stable.publish());
      assert.match(stablePublished.output, /Published @fixture\/two@0\.2\.0\./);
      assert.equal(registry.npmVersion("@fixture/two", "0.2.0").tag, "latest");
    } finally {
      await registry.close();
    }
  });

  test("isolates npm config, leaves stable tag implicit, and refuses unexpected publishConfig settings", async () => {
    const registry = await startRegistry({ delay: 0 });
    try {
      // 1. Unexpected publishConfig.registry, scoped :registry, and publishConfig.tag are refused before upload.
      for (const [badConfig, expectedError] of [
        [
          { registry: "https://evil.example/npm" },
          /publishConfig\.registry .* does not match/,
        ],
        [
          { "@fixture:registry": "https://evil.example/npm" },
          /publishConfig\[.*@fixture:registry.*\] .* does not match/,
        ],
        [{ tag: "latest" }, /publishConfig\.tag .* is not allowed/],
        [{ tag: "beta" }, /publishConfig\.tag .* is not allowed/],
      ]) {
        const folder = mkdtempSync(join(scratch, "npm-bad-pc-"));
        for (const name of npmPackages) {
          const source = mkdtempSync(join(scratch, "npm-pkg-pc-"));
          cpSync(fixturePath(`registry/npm/${name.split("/")[1]}`), source, {
            recursive: true,
          });
          const manifest = JSON.parse(
            readFileSync(join(source, "package.json")),
          );
          if (name === "@fixture/one") manifest.publishConfig = badConfig;
          writeFileSync(
            join(source, "package.json"),
            JSON.stringify({ ...manifest, version: "0.3.0" }),
          );
          succeeded(
            await exec("npm", ["pack", source, "--pack-destination", folder], {
              cwd: source,
              env: { npm_config_update_notifier: "false" },
            }),
          );
        }
        const release = await npmRelease(registry, {
          version: "0.3.0",
          tarballs: folder,
        });
        const refused = failed(await release.publish());
        assert.match(refused.output, expectedError);
        assert.deepEqual(registry.log, []);
      }

      // 2. Exercise the rendered workflow env with the real npm binary and a poisoned HOME/.npmrc.
      const { jobs } = workflow("publish-npm.yml");
      const runnerTemp = mkdtempSync(join(scratch, "npm-runner-temp-"));
      const poisonedHome = mkdtempSync(join(scratch, "npm-poisoned-home-"));
      writeFileSync(
        join(poisonedHome, ".npmrc"),
        "registry=https://hostile.example/\n",
      );
      for (const stepName of [
        "Install the npm client for trusted publishing",
        "Publish the staged tarballs with trusted publishing",
      ]) {
        const step = jobs.publish.steps.find((s) => s.name === stepName);
        const stepEnv = {
          HOME: poisonedHome,
          NPM_CONFIG_USERCONFIG: step.env.NPM_CONFIG_USERCONFIG.replaceAll(
            "${{ runner.temp }}",
            runnerTemp,
          ),
          NPM_CONFIG_GLOBALCONFIG: step.env.NPM_CONFIG_GLOBALCONFIG.replaceAll(
            "${{ runner.temp }}",
            runnerTemp,
          ),
          npm_config_update_notifier: "false",
        };
        const realRegistry = succeeded(
          await exec("npm", ["config", "get", "registry"], {
            cwd: runnerTemp,
            env: stepEnv,
          }),
        );
        assert.equal(realRegistry.output.trim(), "https://registry.npmjs.org/");
      }

      // 3. Verify npm.sh fallback sets two distinct isolated config files and omits --tag on stable releases.
      const bin = mkdtempSync(join(scratch, "npm-shim-"));
      const argsLog = join(bin, "args.log");
      writeFileSync(
        join(bin, "npm"),
        `#!/usr/bin/env bash
printf 'ARGS:%s\\nUSERCONFIG:%s\\nGLOBALCONFIG:%s\\nREGISTRY:%s\\n' "$*" "\${NPM_CONFIG_USERCONFIG:-}" "\${NPM_CONFIG_GLOBALCONFIG:-}" "\${NPM_CONFIG_REGISTRY:-}" >>"${argsLog}"
`,
        { mode: 0o755 },
      );
      const runShim = async (version) => {
        writeFileSync(argsLog, "");
        const tarballs = await packNpm(["@fixture/one"], version);
        const cwd = checkout({
          npm: {
            kind: "npm",
            release_unit: "fixture",
            follows: [],
            consumer_path: {
              registry: registry.npm,
              packages: ["@fixture/one"],
            },
          },
        });
        succeeded(
          await exec(
            "bash",
            [
              ".github/actions/intentional-release/publish/npm.sh",
              "publish",
              tarballs,
            ],
            {
              cwd,
              env: {
                PATH: `${bin}:${process.env.PATH}`,
                HOME: poisonedHome,
                NPM_CONFIG_REGISTRY: "https://hostile.example/",
                VERSION: version,
                WAIT_SECONDS: "5",
                POLL_SECONDS: "1",
              },
            },
          ),
        );
        return readFileSync(argsLog, "utf8");
      };
      const stableLog = await runShim("1.2.3");
      assert.doesNotMatch(stableLog, /--tag/);
      const userCfg = stableLog.match(/^USERCONFIG:(.+)$/m)?.[1];
      const globalCfg = stableLog.match(/^GLOBALCONFIG:(.+)$/m)?.[1];
      assert.ok(userCfg && globalCfg, stableLog);
      assert.notEqual(userCfg, globalCfg);
      assert.match(stableLog, /^REGISTRY:$/m);
      const fallbackCheck = succeeded(
        await exec("npm", ["config", "get", "registry"], {
          cwd: runnerTemp,
          env: {
            HOME: poisonedHome,
            NPM_CONFIG_USERCONFIG: userCfg,
            NPM_CONFIG_GLOBALCONFIG: globalCfg,
            npm_config_update_notifier: "false",
          },
        }),
      );
      assert.equal(fallbackCheck.output.trim(), "https://registry.npmjs.org/");

      const preLog = await runShim("1.2.3-rc.1");
      assert.match(preLog, /--tag next/);

      // 4. With real npm, publishing 1.2.3 leaves the stable tag implicit (latest) and refuses rolling back to 1.2.2.
      const newer = await npmRelease(registry, { version: "1.2.3" });
      succeeded(await newer.publish());
      assert.equal(registry.npmVersion("@fixture/one", "1.2.3")?.tag, "latest");
      const older = await npmRelease(registry, { version: "1.2.2" });
      const rollback = failed(await older.publish());
      assert.match(
        rollback.output,
        /You must specify a tag using --tag|cannot publish/i,
      );
      assert.equal(registry.npmVersion("@fixture/one", "1.2.2"), undefined);
    } finally {
      await registry.close();
    }
  });

  test("takes the registry's refusal of a version it holds and does not list yet as published, and served checks its bytes", async () => {
    // Long enough that a busy machine starts the second run, and reaches its
    // last package, before the registry lists the first run's uploads.
    const registry = await startRegistry({ delay: 10 });
    try {
      const release = await npmRelease(registry);
      succeeded(await release.publish());
      // Re-run failed jobs after the upload, before npm lists the version.
      const retried = succeeded(await release.publish());
      assert.match(
        retried.output,
        /You cannot publish over the previously published versions: 0\.1\.0\./,
      );
      assert.match(
        retried.output,
        /npm already holds @fixture\/one@0\.1\.0, which the job's read did not list, so it is not published again\./,
      );
      assert.deepEqual(
        registry.log.filter((line) => line.startsWith("npm duplicate")),
        [
          "npm duplicate @fixture/one@0.1.0",
          "npm duplicate @fixture/two@0.1.0",
        ],
      );
      assert.equal(accepted(registry).length, 2);
      succeeded(await release.served());
    } finally {
      await registry.close();
    }
  });

  test("takes npm's own refusal before it uploads as published", async () => {
    // The job's read does not list the version, and npm's own read does.
    const registry = await startRegistry({ hideFromCurl: 2 });
    try {
      const release = await npmRelease(registry);
      registry.seedNpm(
        "@fixture/one",
        "0.1.0",
        readFileSync(join(release.tarballs, "fixture-one-0.1.0.tgz")),
      );
      registry.seedNpm(
        "@fixture/two",
        "0.1.0",
        readFileSync(join(release.tarballs, "fixture-two-0.1.0.tgz")),
      );
      const retried = succeeded(await release.publish());
      assert.match(
        retried.output,
        /You cannot publish over the previously published versions: 0\.1\.0\./,
      );
      assert.match(retried.output, /npm already holds @fixture\/two@0\.1\.0/);
      // npm refused without uploading.
      assert.deepEqual(registry.log, []);
      succeeded(await release.served());
    } finally {
      await registry.close();
    }
  });

  test("goes on when npm sends an upload whose reply was lost again itself", async () => {
    const registry = await startRegistry({ loseFirstReply: ["@fixture/one"] });
    try {
      const release = await npmRelease(registry);
      const published = succeeded(await release.publish());
      assert.deepEqual(registry.log, [
        "npm accepted @fixture/one@0.1.0",
        "npm duplicate @fixture/one@0.1.0",
        "npm accepted @fixture/two@0.1.0",
      ]);
      assert.match(published.output, /npm already holds @fixture\/one@0\.1\.0/);
      succeeded(await release.served());
    } finally {
      await registry.close();
    }
  });

  test("leaves a version listed with the staged integrity, and refuses one listed with another before it publishes", async () => {
    const registry = await startRegistry();
    try {
      const release = await npmRelease(registry);
      const one = readFileSync(join(release.tarballs, "fixture-one-0.1.0.tgz"));
      registry.seedNpm("@fixture/one", "0.1.0", one);
      const published = succeeded(await release.publish());
      assert.match(
        published.output,
        /@fixture\/one@0\.1\.0 is already on npm with the staged tarball's integrity, so it is not published again\./,
      );
      assert.deepEqual(accepted(registry), ["npm accepted @fixture/two@0.1.0"]);

      const other = await startRegistry();
      try {
        const mismatched = await npmRelease(other);
        other.seedNpm("@fixture/one", "0.1.0", Buffer.from("other bytes"));
        const refused = failed(await mismatched.publish());
        const staged = `sha512-${createHash("sha512").update(one).digest("base64")}`;
        assert.match(
          refused.output,
          new RegExp(
            `::error::npm already has @fixture/one@0\\.1\\.0 with the integrity sha512-\\S+, not the staged tarball's ${staged.replace(/[+/]/g, "\\$&")}, so nothing was published\\.`,
          ),
        );
        assert.deepEqual(other.log, []);
      } finally {
        await other.close();
      }
    } finally {
      await registry.close();
    }
  });

  test("stops when npm answers the package document with an error", async () => {
    const release = await npmRelease({
      npm: "http://127.0.0.1:9/npm",
      log: [],
    });
    const refused = failed(await release.publish());
    assert.match(
      refused.output,
      /::error::npm's package document for @fixture\/one gave no answer \(curl exit 7\), so the job cannot tell whether @fixture\/one@0\.1\.0 is published\./,
    );
  });

  test("stops before any upload when npm answers the package document with a redirect", async () => {
    // The redirect leads to a path that is not found, which a check that
    // followed it would take for a version npm does not list.
    const registry = await startRegistry();
    try {
      const release = await npmRelease(registry);
      registry.faults.redirectDocument = true;
      const refused = failed(await release.publish());
      assert.match(
        refused.output,
        /::error::npm's package document for @fixture\/one answered HTTP 302, so the job cannot tell whether @fixture\/one@0\.1\.0 is published\./,
      );
      assert.deepEqual(registry.log, []);
    } finally {
      await registry.close();
    }
  });

  test("served waits for a tarball npm lists and does not serve yet", async () => {
    const registry = await startRegistry({ tarballDelay: 3 });
    try {
      const release = await npmRelease(registry);
      succeeded(await release.publish());
      const served = succeeded(await release.served());
      assert.match(
        served.output,
        /npm lists @fixture\/one@0\.1\.0, and http:\/\/\S+\/npm\/@fixture\/one\/-\/one-0\.1\.0\.tgz answered HTTP 404\./,
      );
      assert.ok(served.seconds >= 2, `${served.seconds}`);
    } finally {
      await registry.close();
    }
  });

  test("served fails at once when npm serves other bytes, naming both digests", async () => {
    const registry = await startRegistry({ tamperDownload: ["@fixture/two"] });
    try {
      const release = await npmRelease(registry);
      succeeded(await release.publish());
      const staged = sha256(
        readFileSync(join(release.tarballs, "fixture-two-0.1.0.tgz")),
      );
      const refused = failed(await release.served());
      assert.match(
        refused.output,
        new RegExp(
          `::error::npm serves @fixture/two@0\\.1\\.0 from \\S+ with the SHA-256 [0-9a-f]{64}, not the staged ${staged}\\.`,
        ),
      );
      assert.ok(refused.seconds < 5, `${refused.seconds}`);
    } finally {
      await registry.close();
    }
  });

  test("served reads a tarball again when its transfer is cut short, and does not take it for other bytes", async () => {
    const registry = await startRegistry({ truncateFirst: ["@fixture/one"] });
    try {
      const release = await npmRelease(registry);
      succeeded(await release.publish());
      const served = succeeded(await release.served());
      assert.match(
        served.output,
        /npm lists @fixture\/one@0\.1\.0, and http:\/\/\S+\/npm\/@fixture\/one\/-\/one-0\.1\.0\.tgz answered HTTP 200, and the transfer failed \(curl exit 18\)\./,
      );
      assert.match(
        served.output,
        /npm serves @fixture\/one@0\.1\.0 with the staged tarball/,
      );
      assert.equal(served.output.includes("::error::"), false, served.output);
      assert.equal(
        registry.log.filter((line) => line.startsWith("cut short")).length,
        1,
      );
    } finally {
      await registry.close();
    }
  });

  test("served fails at once when npm lists an integrity other than its tarball's, though the tarball is the staged one", async () => {
    const registry = await startRegistry();
    try {
      const release = await npmRelease(registry);
      const one = readFileSync(join(release.tarballs, "fixture-one-0.1.0.tgz"));
      const other = `sha512-${createHash("sha512").update("other bytes").digest("base64")}`;
      registry.seedNpm("@fixture/one", "0.1.0", one, { integrity: other });
      const refused = failed(await release.served());
      const actual = `sha512-${createHash("sha512").update(one).digest("base64")}`;
      const pattern = (text) => text.replace(/[+/.]/g, "\\$&");
      assert.match(
        refused.output,
        new RegExp(
          `::error::npm lists @fixture/one@0\\.1\\.0 with the integrity ${pattern(other)}, not its tarball's ${pattern(actual)}\\.`,
        ),
      );
      assert.ok(refused.seconds < 5, `${refused.seconds}`);
    } finally {
      await registry.close();
    }
  });

  test("served waits within one bound for all the packages and all their requests", async () => {
    // The first package is listed after four seconds; every read of the
    // second hangs. One bound of five seconds covers both, where a bound
    // for each package would take nine.
    const registry = await startRegistry({ delay: 4 });
    try {
      const release = await npmRelease(registry);
      succeeded(await release.publish());
      registry.slow["@fixture/two"] = 60;
      const late = failed(await release.served({ WAIT_SECONDS: "5" }));
      assert.match(
        late.output,
        /npm serves @fixture\/one@0\.1\.0 with the staged tarball/,
      );
      assert.match(
        late.output,
        /::error::npm did not serve @fixture\/two@0\.1\.0 within 5 seconds of the first read: http:\/\/\S+\/npm\/%40fixture%2Ftwo gave no answer \(curl exit 28\)\. Re-run the failed jobs of the release's run to wait again\./,
      );
      // The second package had what the first left of the bound, and its
      // hanging request was cut off at the bound.
      assert.ok(late.seconds >= 5 && late.seconds < 7.5, `${late.seconds}`);
    } finally {
      await registry.close();
    }
  });
});

// Cargo reads its registries from the environment and a home of its own.
const cargoEnvironment = (registry) => ({
  CARGO_HOME: mkdtempSync(join(scratch, "cargo-home-")),
  CARGO_REGISTRIES_FIXTURE_INDEX: `sparse+${registry.index}/`,
  CARGO_REGISTRIES_FIXTURE_TOKEN: "fixture",
  CARGO_TERM_COLOR: "never",
  CARGO_VERSION: cargoVersion,
});

const crateNames = ["fixture-core", "fixture-cli"];
const cratesRelease = async (registry) => {
  const env = cargoEnvironment(registry);
  const cwd = checkout({
    "crates-io": {
      kind: "crates-io",
      release_unit: "fixture",
      follows: [],
      consumer_path: { registry: registry.index, packages: crateNames },
    },
  });
  // The crates build.yml stages, packaged from a checkout of the same commit.
  const build = checkout({ "crates-io": {} });
  succeeded(
    await exec(
      "cargo",
      [
        `+${cargoVersion}`,
        "package",
        "--locked",
        "--no-verify",
        ...crateNames.flatMap((name) => ["--package", name]),
      ],
      { cwd: build, env },
    ),
  );
  const folder = join(build, "target/package");
  const crates = mkdtempSync(join(scratch, "crates-staged-"));
  for (const name of crateNames)
    cpSync(
      join(folder, `${name}-0.1.0.crate`),
      join(crates, `${name}-0.1.0.crate`),
    );
  const stagedCrates = staged("crates-io", crates);
  const script = ".github/actions/intentional-release/publish/crates.sh";
  const step = (command, more = {}) =>
    exec("bash", [script, command], {
      cwd,
      env: {
        ...env,
        STAGED: JSON.stringify(stagedCrates),
        VERSIONS: JSON.stringify({ fixture: "0.1.0" }),
        VERSION: "0.1.0",
        WAIT_SECONDS: "30",
        POLL_SECONDS: "1",
        ...more,
      },
    });
  return {
    cwd,
    crates,
    staged: (name) =>
      stagedCrates.targets["crates-io"].files.find(
        (file) => file.name === `${name}-0.1.0.crate`,
      ).sha256,
    // The publish job: check, then, when a crate is unlisted, publish.
    publish: async (more = {}) => {
      const outputs = join(
        mkdtempSync(join(scratch, "crates-outputs-")),
        "out",
      );
      writeFileSync(outputs, "");
      const checked = await step("check", { GITHUB_OUTPUT: outputs, ...more });
      const values = Object.fromEntries(
        readFileSync(outputs, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split(/=(.*)/s).slice(0, 2)),
      );
      if (checked.status !== 0 || !values.unlisted)
        return { ...checked, check: checked, values };
      const published = await step("publish", {
        UNLISTED: values.unlisted,
        ...more,
      });
      return {
        ...published,
        output: checked.output + published.output,
        check: checked,
        values,
      };
    },
    served: (more = {}) => step("served", more),
    step,
  };
};
const cratesAccepted = (registry) =>
  registry.log.filter((line) => line.startsWith("crates accepted"));

describe("the crates.io publisher, against a registry that lists a version after it accepts it", () => {
  test("publishes in dependency order, waiting until the index lists each crate, and served checks the index and the download", async () => {
    const registry = await startRegistry({ delay: 3, cargoDelay: 0 });
    try {
      const release = await cratesRelease(registry);
      const published = succeeded(await release.publish());
      assert.equal(published.values.unlisted, "fixture-core fixture-cli");
      assert.match(
        published.output,
        /Cargo packages fixture-core fixture-cli as the staged crates\./,
      );
      assert.deepEqual(cratesAccepted(registry), [
        "crates accepted fixture-core 0.1.0",
        "crates accepted fixture-cli 0.1.0",
      ]);
      // Cargo's own wait ended before the index listed the crate to the
      // publisher, which went on waiting before it published the next.
      assert.match(
        published.output,
        /The index does not list fixture-core 0\.1\.0 yet/,
      );
      assert.ok(
        published.output.indexOf(
          "The index lists fixture-core 0.1.0 with the staged checksum",
        ) < published.output.indexOf("Uploading fixture-cli"),
        published.output,
      );
      const served = succeeded(await release.served());
      for (const name of crateNames)
        assert.match(
          served.output,
          new RegExp(
            `crates\\.io serves ${name} 0\\.1\\.0 with the staged bytes from http://\\S+/crates/dl/${name}/0\\.1\\.0/download\\.`,
          ),
        );

      // Rehearse the smoke workflow script against the extracted dependent crates
      // on the pinned Cargo version.
      const smokeTemp = mkdtempSync(join(scratch, "crates-smoke-"));
      mkdirSync(join(smokeTemp, "staged"));
      for (const name of crateNames) {
        cpSync(
          join(release.crates, `${name}-0.1.0.crate`),
          join(smokeTemp, "staged", `${name}-0.1.0.crate`),
        );
      }
      succeeded(
        await exec(
          "bash",
          [".github/actions/intentional-release/download/smoke-crates.sh"],
          {
            cwd: release.cwd,
            env: {
              ...cargoEnvironment(registry),
              RUNNER_TEMP: smokeTemp,
              VERSION: "0.1.0",
            },
          },
        ),
      );
    } finally {
      await registry.close();
    }
  });

  test("takes crates.io's refusal of a crate it holds and does not list yet as published, after a lost reply", async () => {
    const registry = await startRegistry({
      delay: 3,
      loseFirstReply: ["fixture-core"],
    });
    try {
      const release = await cratesRelease(registry);
      failed(await release.publish());
      assert.deepEqual(cratesAccepted(registry), [
        "crates accepted fixture-core 0.1.0",
      ]);
      // Re-run failed jobs while the index does not list fixture-core.
      const retried = succeeded(await release.publish());
      assert.equal(
        retried.check.output.includes("is already in the index"),
        false,
      );
      assert.match(
        retried.output,
        /crate version `0\.1\.0` is already uploaded/,
      );
      assert.match(
        retried.output,
        /crates\.io already holds fixture-core 0\.1\.0, so it is not published again\./,
      );
      assert.deepEqual(cratesAccepted(registry), [
        "crates accepted fixture-core 0.1.0",
        "crates accepted fixture-cli 0.1.0",
      ]);
      succeeded(await release.served());
    } finally {
      await registry.close();
    }
  });

  test("publishes only the crates the index does not list, after a later crate failed", async () => {
    const registry = await startRegistry({ refuseFirst: ["fixture-cli"] });
    try {
      const release = await cratesRelease(registry);
      failed(await release.publish());
      const retried = succeeded(await release.publish());
      assert.match(
        retried.output,
        /fixture-core 0\.1\.0 is already in the index with the staged checksum, so it is not published again\./,
      );
      assert.equal(retried.output.includes("Uploading fixture-core"), false);
      assert.deepEqual(cratesAccepted(registry), [
        "crates accepted fixture-core 0.1.0",
        "crates accepted fixture-cli 0.1.0",
      ]);
      succeeded(await release.served());
    } finally {
      await registry.close();
    }
  });

  test("takes Cargo's own refusal of a crate the index lists as published", async () => {
    const registry = await startRegistry();
    try {
      const release = await cratesRelease(registry);
      registry.seedCrate(
        "fixture-core",
        "0.1.0",
        readFileSync(join(release.crates, "fixture-core-0.1.0.crate")),
      );
      // The index listed fixture-core after the check read it.
      const published = succeeded(
        await release.step("publish", { UNLISTED: "fixture-core fixture-cli" }),
      );
      assert.match(
        published.output,
        /crate fixture-core@0\.1\.0 already exists on `fixture` index/,
      );
      assert.deepEqual(cratesAccepted(registry), [
        "crates accepted fixture-cli 0.1.0",
      ]);
    } finally {
      await registry.close();
    }
  });

  test("refuses before it signs in when Cargo packages other bytes than the staged crate", async () => {
    const registry = await startRegistry();
    try {
      const release = await cratesRelease(registry);
      writeFileSync(
        join(release.cwd, "cli/src/main.rs"),
        'fn main() {\n    println!("changed");\n}\n',
      );
      const refused = failed(await release.publish());
      assert.match(
        refused.output,
        new RegExp(
          `::error::Cargo packages fixture-cli 0\\.1\\.0 with the SHA-256 [0-9a-f]{64}, not the staged ${release.staged("fixture-cli")}, so nothing was published\\.`,
        ),
      );
      assert.equal(refused.values.unlisted, undefined);
      assert.deepEqual(registry.log, []);
    } finally {
      await registry.close();
    }
  });

  test("refuses a crate the index lists with another checksum, or yanked", async () => {
    for (const seed of [{ cksum: "0".repeat(64) }, { yanked: true }]) {
      const registry = await startRegistry();
      try {
        const release = await cratesRelease(registry);
        registry.seedCrate(
          "fixture-cli",
          "0.1.0",
          readFileSync(join(release.crates, "fixture-cli-0.1.0.crate")),
          seed,
        );
        const refused = failed(await release.publish());
        assert.match(
          refused.output,
          new RegExp(
            `::error::crates\\.io lists fixture-cli 0\\.1\\.0 as ${seed.yanked ? "yanked" : "listed"} with the checksum [0-9a-f]{64}, not the staged ${release.staged("fixture-cli")}\\.`,
          ),
        );
        assert.deepEqual(registry.log, []);
      } finally {
        await registry.close();
      }
    }
  });

  test("served fails at once when the download is other bytes than the index lists, naming both digests", async () => {
    const registry = await startRegistry({ tamperDownload: ["fixture-core"] });
    try {
      const release = await cratesRelease(registry);
      succeeded(await release.publish());
      const refused = failed(await release.served());
      assert.match(
        refused.output,
        new RegExp(
          `::error::http://\\S+/crates/dl/fixture-core/0\\.1\\.0/download serves fixture-core 0\\.1\\.0 with the SHA-256 [0-9a-f]{64}, not the staged ${release.staged("fixture-core")}\\.`,
        ),
      );
    } finally {
      await registry.close();
    }
  });

  test("served downloads a crate again when its transfer is cut short, and does not take it for other bytes", async () => {
    const registry = await startRegistry({ truncateFirst: ["fixture-cli"] });
    try {
      const release = await cratesRelease(registry);
      for (const name of crateNames)
        registry.seedCrate(
          name,
          "0.1.0",
          readFileSync(join(release.crates, `${name}-0.1.0.crate`)),
        );
      const served = succeeded(await release.served());
      assert.match(
        served.output,
        /http:\/\/\S+\/crates\/dl\/fixture-cli\/0\.1\.0\/download does not serve fixture-cli 0\.1\.0 yet: it answered HTTP 200, and the transfer failed \(curl exit 18\)\./,
      );
      assert.match(
        served.output,
        /crates\.io serves fixture-cli 0\.1\.0 with the staged bytes/,
      );
      assert.equal(served.output.includes("::error::"), false, served.output);
    } finally {
      await registry.close();
    }
  });

  test("served fails at once when the index lists a checksum other than the staged crate's, though the download is the staged one", async () => {
    const registry = await startRegistry();
    try {
      const release = await cratesRelease(registry);
      registry.seedCrate(
        "fixture-core",
        "0.1.0",
        readFileSync(join(release.crates, "fixture-core-0.1.0.crate")),
        { cksum: "0".repeat(64) },
      );
      const refused = failed(await release.served());
      assert.match(
        refused.output,
        new RegExp(
          `::error::crates\\.io lists fixture-core 0\\.1\\.0 as listed with the checksum ${"0".repeat(64)}, not the staged ${release.staged("fixture-core")}\\.`,
        ),
      );
      assert.equal(refused.output.includes("/crates/dl/"), false);
      assert.ok(refused.seconds < 5, `${refused.seconds}`);
    } finally {
      await registry.close();
    }
  });

  test("served names the crate and the re-run when the index's config.json is not served within the bound", async () => {
    const registry = await startRegistry();
    try {
      const release = await cratesRelease(registry);
      registry.faults.configFails = true;
      registry.seedCrate(
        "fixture-core",
        "0.1.0",
        readFileSync(join(release.crates, "fixture-core-0.1.0.crate")),
      );
      const late = failed(await release.served({ WAIT_SECONDS: "3" }));
      assert.match(
        late.output,
        /::error::crates\.io did not serve fixture-core 0\.1\.0 within 3 seconds of the first read: the index's http:\/\/\S+\/crates\/index\/config\.json, which names where Cargo downloads it, answered HTTP 503\. Re-run the failed jobs of the release's run to wait again\./,
      );
    } finally {
      await registry.close();
    }
  });

  test("served waits within one bound for all the crates and all their requests", async () => {
    const registry = await startRegistry();
    try {
      const release = await cratesRelease(registry);
      registry.slow["fixture-cli"] = 60;
      // Both crates held already, and fixture-core listed after four seconds.
      // One bound of five seconds covers both, where a bound for each crate
      // would take nine.
      registry.seedCrate(
        "fixture-core",
        "0.1.0",
        readFileSync(join(release.crates, "fixture-core-0.1.0.crate")),
        { at: Date.now() / 1000 + 4 },
      );
      registry.seedCrate(
        "fixture-cli",
        "0.1.0",
        readFileSync(join(release.crates, "fixture-cli-0.1.0.crate")),
      );
      const late = failed(await release.served({ WAIT_SECONDS: "5" }));
      assert.match(
        late.output,
        /The index does not list fixture-core 0\.1\.0 yet/,
      );
      assert.match(
        late.output,
        /crates\.io serves fixture-core 0\.1\.0 with the staged bytes/,
      );
      assert.match(
        late.output,
        /::error::The index did not list fixture-cli 0\.1\.0 within 5 seconds of the first read: http:\/\/\S+\/crates\/index\/fi\/xt\/fixture-cli gave no answer \(curl exit 28\)\. Re-run the failed jobs of the release's run to wait again\./,
      );
      assert.ok(late.seconds >= 5 && late.seconds < 7.5, `${late.seconds}`);
    } finally {
      await registry.close();
    }
  });
});
