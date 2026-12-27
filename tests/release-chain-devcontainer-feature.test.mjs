import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { fakeDockerEnv } from "./fixtures/release-chain/docker.mjs";
import {
  actionlint,
  applied,
  assertValidPlan,
  filesIn,
  fixturePath,
  intentionalModel,
  render,
  scratch,
  setupList,
} from "./fixtures/release-chain/render.mjs";

const hash = (algorithm, bytes, encoding = "hex") =>
  createHash(algorithm).update(bytes).digest(encoding);
const sha256 = (bytes) => hash("sha256", bytes);
const digestOf = (bytes) => `sha256:${sha256(bytes)}`;

const descriptorName = "intentional-release-devcontainer-feature.json";
const collection = "ghcr.io/wyrd-company/kiroshi-features";
const feature = `${collection}/kiroshi`;
const image = "ghcr.io/wyrd-company/kiroshi";
const commit = "a".repeat(40);
const candidate = `candidate-${commit}`;

const featureAnswers = (overrides = {}) => ({
  release_model: intentionalModel,
  targets: ["devcontainer-feature"],
  devcontainer_feature_unit: "intentional",
  devcontainer_feature_namespace: "wyrd-company/kiroshi-features",
  devcontainer_feature_id: "kiroshi",
  announce: false,
  ...overrides,
});

// The shape of Kiroshi's release: an npm package assembled by its own action
// on its own Node.js, and a container image and a Dev Container Feature that
// both install that package.
const kiroshiAnswers = (overrides = {}) =>
  featureAnswers({
    targets: ["npm", "ghcr", "devcontainer-feature"],
    npm_unit: "intentional",
    npm_packages: ["@fixture/one", "@fixture/two"],
    npm_build_recipe: "./.github/actions/build-npm",
    npm_node_version: "26.14.0",
    ghcr_unit: "intentional",
    ghcr_image: "wyrd-company/kiroshi",
    ghcr_from_npm: true,
    devcontainer_feature_from_npm: true,
    ...overrides,
  });

// An OCI manifest as the Dev Container CLI pushes it. title tells manifests
// apart, and config is the size of the config blob.
const manifest = (title, config = 2) =>
  JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: {
      mediaType: "application/vnd.devcontainers",
      digest: digestOf("{}"),
      size: config,
    },
    layers: [],
    annotations: { title },
  });

const yaml = (run, path) => {
  const result = spawnSync("yq", ["-o=json", ".", join(run.target, path)], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
const jobsOf = (run, file) => yaml(run, `.github/workflows/${file}`).jobs;
const script = (run, path) =>
  join(run.target, ".github/actions/intentional-release", path);
const stepNamed = (job, name) => {
  const step = job.steps.find((candidate) => candidate.name === name);
  assert.ok(step, `the job has the step ${name}`);
  return step;
};

// Writes a composite action that takes the inputs a step passes, so that
// actionlint checks that step against it.
const writeRecipe = (run, step) => {
  const folder = join(run.target, step.uses);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "action.yml"),
    JSON.stringify({
      name: step.name,
      description: step.name,
      inputs: Object.fromEntries(
        Object.keys(step.with).map((name) => [name, { description: name }]),
      ),
      runs: {
        using: "composite",
        steps: [{ shell: "bash", run: "true" }],
      },
    }),
  );
};
const lint = (run) => {
  for (const file of ["build.yml", "smoke.yml"])
    for (const job of Object.values(jobsOf(run, file)))
      for (const step of job.steps)
        if (
          step.uses?.startsWith("./") &&
          !existsSync(join(run.target, step.uses, "action.yml"))
        )
          writeRecipe(run, step);
  actionlint(run.target);
  const scripts = filesIn(run.target).filter((path) => path.endsWith(".sh"));
  const shellcheck = spawnSync("shellcheck", scripts, {
    cwd: run.target,
    encoding: "utf8",
  });
  assert.equal(shellcheck.status, 0, shellcheck.stdout + shellcheck.stderr);
};

describe("Dev Container Feature publish target", () => {
  test("renders its plan, workflows, scripts and setup", () => {
    const run = applied(featureAnswers());
    const plan = run.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(intentionalModel.release_units));
    assert.deepEqual(plan, {
      targets: {
        "devcontainer-feature": {
          kind: "devcontainer-feature",
          release_unit: "intentional",
          follows: [],
          consumer_path: {
            registry: "ghcr.io",
            namespace: "wyrd-company/kiroshi-features",
            feature_id: "kiroshi",
          },
        },
      },
      environments: [],
      workflows: {
        built: "build.yml",
        "smoked:devcontainer-feature": "smoke.yml",
        "published:devcontainer-feature": "publish-devcontainer-feature.yml",
      },
    });
    lint(run);

    const build = jobsOf(run, "build.yml");
    assert.deepEqual(Object.keys(build), [
      "describe",
      "build-devcontainer-feature",
      "prepare",
      "stage",
    ]);
    const candidateJob = build["build-devcontainer-feature"];
    assert.equal(candidateJob.needs, "describe");
    assert.deepEqual(candidateJob.permissions, {
      contents: "read",
      packages: "write",
    });
    assert.deepEqual(
      candidateJob.steps.find(
        ({ uses }) => uses === "./.github/actions/build-devcontainer-feature",
      ).with,
      {
        feature,
        collection,
        tag: `candidate-\${{ needs.describe.outputs.commit }}`,
        version: `\${{ fromJSON(needs.describe.outputs.versions)['intentional'] }}`,
        "digest-file": `\${{ runner.temp }}/devcontainer-feature-digest.txt`,
        "collection-digest-file": `\${{ runner.temp }}/devcontainer-collection-digest.txt`,
      },
    );
    const smoke = jobsOf(run, "smoke.yml")["devcontainer-feature"];
    assert.deepEqual(smoke.permissions, { contents: "read", packages: "read" });
    assert.deepEqual(Object.keys(smoke.steps.at(-1).with), [
      "feature",
      "digest",
      "feature-ref",
      "collection-ref",
      "version",
    ]);
    const release = jobsOf(run, "release.yml");
    assert.equal(release.build.permissions.packages, "write");
    assert.equal(
      release["smoke-devcontainer-feature"].permissions.packages,
      "read",
    );
    assert.deepEqual(release["publish-devcontainer-feature"].permissions, {
      contents: "write",
      packages: "write",
    });

    const setup = setupList(run.result);
    for (const parts of [
      [
        "./.github/actions/build-devcontainer-feature",
        "collection-digest-file",
      ],
      ["./.github/actions/smoke-devcontainer-feature", "feature-ref"],
      ["packages: write", `${collection} and ${feature}`],
    ])
      assert.ok(
        setup.some((line) => parts.every((part) => line.includes(part))),
        parts.join(", "),
      );
  });

  test("attests the Feature and its collection metadata by digest in the stage job", () => {
    const { stage } = jobsOf(applied(featureAnswers()), "build.yml");
    assert.equal(stage.permissions.packages, "write");
    const attested = stage.steps.filter((step) => step.with?.["subject-name"]);
    assert.deepEqual(
      attested.map((step) => step.with),
      [
        ["feature", "digest"],
        ["collection", "collection-digest"],
      ].map(([name, digest]) => ({
        "subject-name": `\${{ steps.devcontainer-feature-subject.outputs.${name} }}`,
        "subject-digest": `\${{ steps.devcontainer-feature-subject.outputs.${digest} }}`,
        "push-to-registry": true,
        "create-storage-record": false,
      })),
    );
    const login = stepNamed(
      stage,
      "Log in to ghcr.io for the Dev Container Feature",
    );
    for (const step of attested) assert.equal(step.if, login.if);
    assert.match(
      stage.steps.find(({ id }) => id === "devcontainer-feature-subject").if,
      /^github\.event\.repository\.private == false &&/,
    );
  });

  test("refuses a namespace or ID that is not lowercase or carries the registry, and a package it shares with the image", () => {
    for (const [overrides, id] of [
      [
        { devcontainer_feature_namespace: "Wyrd-Company/Features" },
        "devcontainer_feature_namespace",
      ],
      [
        { devcontainer_feature_namespace: "features" },
        "devcontainer_feature_namespace",
      ],
      [{ devcontainer_feature_id: "Kiroshi" }, "devcontainer_feature_id"],
      [{ devcontainer_feature_id: "a/b" }, "devcontainer_feature_id"],
    ]) {
      const refused = render(featureAnswers(overrides));
      assert.equal(refused.exit, 4, JSON.stringify(overrides));
      assert.deepEqual(Object.keys(refused.result.errors), [id]);
    }
    const shared = (ghcr_image) =>
      featureAnswers({ targets: ["ghcr", "devcontainer-feature"], ghcr_image });
    for (const [answers, label] of [
      [
        featureAnswers({ devcontainer_feature_namespace: collection }),
        /without the ghcr\.io\/ prefix/,
      ],
      [
        shared("wyrd-company/kiroshi-features"),
        /collection metadata would overwrite the image's latest tag/,
      ],
      [
        shared("wyrd-company/kiroshi-features/kiroshi"),
        /publish to the same package/,
      ],
    ]) {
      const stopped = render(answers);
      assert.equal(stopped.result.status, "ended");
      assert.equal(stopped.result.kind, "stop");
      assert.match(stopped.result.label, label);
      assert.deepEqual(filesIn(stopped.target), []);
    }
    // The namespace collides only with an image this release publishes.
    applied(shared("wyrd-company/kiroshi"));
    applied(featureAnswers({ ghcr_image: "wyrd-company/kiroshi-features" }));
  });
});

// The result of each job of build.yml in a release that carries the targets
// given, by GitHub's rule: a job whose condition calls no status function runs
// only when every job before it, through the whole chain of needs, succeeded.
// So a skipped job also skips the jobs after the ones that allow for it.
const scheduled = (jobs, targets, failing) => {
  const results = {};
  const before = (name) =>
    [jobs[name].needs ?? []].flat().flatMap((job) => [job, ...before(job)]);
  for (const [name, { if: condition = "true" }] of Object.entries(jobs)) {
    const earlier = before(name).map((job) => {
      assert.ok(results[job], `${job} comes before ${name}`);
      return results[job];
    });
    const met = new Function(
      `return ${condition
        .replaceAll(/needs\.([\w-]+)\.result/g, (_, job) => `"${results[job]}"`)
        .replaceAll(
          /contains\(fromJSON\(needs\.describe\.outputs\.targets\), '([\w-]+)'\)/g,
          (_, target) => targets.includes(target),
        )
        .replaceAll("cancelled()", "false")}`,
    )();
    const runs =
      met &&
      (/\b(success|failure|cancelled|always)\(\)/.test(condition) ||
        earlier.every((result) => result === "success"));
    results[name] = !runs
      ? "skipped"
      : name === failing
        ? "failure"
        : "success";
  }
  return results;
};

describe("the targets that follow npm or the GitHub Release", () => {
  const releaseAnswers = {
    github_release_unit: "intentional",
    github_release_builds: ["linux-x86_64 ubuntu-latest"],
    github_release_rehearse: false,
  };

  test("publish after each target they follow, on every approval path", () => {
    for (const from of [[], ["release"], ["npm"], ["release", "npm"]])
      for (const approval of [
        {},
        { approval: true, approval_path: "github-environment" },
        { approval: true, approval_path: "service" },
      ]) {
        const run = applied(
          kiroshiAnswers({
            ...releaseAnswers,
            ...approval,
            targets: ["github-release", "npm", "ghcr", "devcontainer-feature"],
            ghcr_from_release: from.includes("release"),
            ghcr_from_npm: from.includes("npm"),
            devcontainer_feature_from_release: from.includes("release"),
            devcontainer_feature_from_npm: from.includes("npm"),
          }),
        );
        const plan = run.read(".github/intentional/plan.json");
        assertValidPlan(plan, Object.keys(intentionalModel.release_units));
        const follows = from.map((name) =>
          name === "release" ? "github-release" : name,
        );
        const caller = jobsOf(
          run,
          approval.approval_path === "service" ? "promote.yml" : "release.yml",
        );
        for (const name of ["ghcr", "devcontainer-feature"]) {
          assert.deepEqual(plan.targets[name].follows, follows);
          assert.deepEqual(
            [caller[`publish-${name}`].needs]
              .flat()
              .filter((job) => job.startsWith("publish-")),
            follows.map((followed) => `publish-${followed}`),
          );
          assert.equal(caller[`publish-${name}`].permissions.packages, "write");
        }
        assert.equal(
          "build-npm" in jobsOf(run, "build.yml"),
          from.includes("npm"),
        );
      }
  });

  test("stage a release that leaves out any of the configured targets", () => {
    // npm versions with one release unit, and the targets on GHCR with
    // another, so a release can carry either without the other.
    const builds = {
      "github-release": "build",
      npm: "build-npm",
      ghcr: "build-image",
      "devcontainer-feature": "build-devcontainer-feature",
    };
    for (const [targets, overrides] of [
      [["github-release", "npm"], {}],
      [["npm", "ghcr"], { ghcr_from_npm: false }],
      [["npm", "ghcr"], {}],
      [["npm", "devcontainer-feature"], {}],
      [
        ["npm", "devcontainer-feature"],
        { devcontainer_feature_from_npm: false },
      ],
      [["github-release", "npm", "ghcr", "devcontainer-feature"], {}],
    ]) {
      const run = applied(
        kiroshiAnswers({
          ...releaseAnswers,
          github_release_unit: "intentional-docs",
          ghcr_unit: "intentional-docs",
          devcontainer_feature_unit: "intentional-docs",
          targets,
          ...overrides,
        }),
      );
      const jobs = jobsOf(run, "build.yml");
      const built = targets.filter((target) => builds[target] in jobs);
      for (let mask = 0; mask < 2 ** targets.length; mask += 1) {
        const carried = targets.filter((_, index) => mask & (2 ** index));
        const label = `${targets} carrying ${carried}`;
        assert.deepEqual(
          scheduled(jobs, carried),
          {
            describe: "success",
            ...Object.fromEntries(
              built.map((target) => [
                builds[target],
                carried.includes(target) ? "success" : "skipped",
              ]),
            ),
            prepare: "success",
            stage: "success",
          },
          label,
        );
        // A build that fails still stages nothing.
        for (const target of built.filter((name) => carried.includes(name))) {
          const failed = scheduled(jobs, carried, builds[target]);
          assert.equal(failed.prepare, "skipped", label);
          assert.equal(failed.stage, "skipped", label);
        }
      }
      assert.equal(scheduled(jobs, targets, "prepare").stage, "skipped");
    }
  });

  test("build beside npm unless a target follows it, and answers from 0.3.0 keep their follows", () => {
    const run = applied(
      kiroshiAnswers({
        ...releaseAnswers,
        targets: ["github-release", "npm", "ghcr"],
        ghcr_from_npm: undefined,
        ghcr_from_release: true,
      }),
    );
    assert.deepEqual(
      run.read(".github/intentional/plan.json").targets.ghcr.follows,
      ["github-release"],
    );
    const build = jobsOf(run, "build.yml");
    assert.deepEqual(Object.keys(build), [
      "describe",
      "build",
      "build-image",
      "prepare",
      "stage",
    ]);
    assert.equal(build["build-image"].needs, "describe");
    assert.equal(
      build.stage.if,
      "!cancelled() && needs.prepare.result == 'success'",
    );
    stepNamed(build.prepare, "Build and pack the npm packages");
    assert.doesNotMatch(run.text(".github/workflows/build.yml"), /npm-dir/);
  });

  test("ask nothing of a target the repository does not release to", () => {
    // A stale answer for a target that is no longer chosen follows nothing.
    const run = applied(
      kiroshiAnswers({
        targets: ["ghcr", "devcontainer-feature"],
        ghcr_from_release: true,
        devcontainer_feature_from_release: true,
      }),
    );
    const { targets } = run.read(".github/intentional/plan.json");
    assert.deepEqual(targets.ghcr.follows, []);
    assert.deepEqual(targets["devcontainer-feature"].follows, []);
    assert.equal("build-npm" in jobsOf(run, "build.yml"), false);
  });

  test("give a Feature that follows the GitHub Release its staged files in the smoke test", () => {
    const run = applied(
      featureAnswers({
        ...releaseAnswers,
        targets: ["github-release", "devcontainer-feature"],
        devcontainer_feature_from_release: true,
      }),
    );
    lint(run);
    assert.equal(
      jobsOf(run, "smoke.yml")["devcontainer-feature"].steps.at(-1).with[
        "files-directory"
      ],
      `\${{ needs.download.outputs.archives == 'true' && format('{0}/staged/github-release', runner.temp) || '' }}`,
    );
    for (const [targets, archives] of [
      [["github-release", "devcontainer-feature"], "true"],
      [["devcontainer-feature"], "false"],
    ])
      assert.equal(
        selectSmokeFiles(run, targets, { intentional: "1.2.3" }).archives,
        archives,
      );
  });
});

// Runs a step's script as the runner does, with the environment given over
// the step's own, and returns what it added to its output and environment.
const runStep = (run, step, env = {}, { fails } = {}) => {
  const work = mkdtempSync(join(scratch, "feature-step-"));
  const files = {
    GITHUB_OUTPUT: join(work, "output"),
    GITHUB_ENV: join(work, "env"),
  };
  for (const file of Object.values(files)) writeFileSync(file, "");
  const result = spawnSync("bash", ["-eo", "pipefail", "-c", step.run], {
    cwd: run.target,
    env: { ...process.env, ...step.env, ...env, ...files },
    encoding: "utf8",
  });
  if (fails) {
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, fails);
    return {};
  }
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return Object.fromEntries(
    Object.values(files)
      .flatMap((file) => readFileSync(file, "utf8").split("\n"))
      .filter(Boolean)
      .map((line) => [
        line.slice(0, line.indexOf("=")),
        line.slice(line.indexOf("=") + 1),
      ]),
  );
};
const selectSmokeFiles = (run, targets, versions) =>
  runStep(
    run,
    jobsOf(run, "smoke.yml").download.steps.find(({ id }) => id === "select"),
    {
      STEP: "smoked:devcontainer-feature",
      TARGETS: JSON.stringify(targets),
      VERSIONS: JSON.stringify(versions),
    },
  );

test("a release shaped like Kiroshi's pins the image and Feature to the npm tarballs it stages, smoke tests and publishes", async () => {
  const run = applied(kiroshiAnswers());
  lint(run);
  cpSync(
    fixturePath("registry/npm-build"),
    join(run.target, ".github/actions/build-npm"),
    { recursive: true },
  );
  cpSync(fixturePath("registry/npm"), join(run.target, "packages"), {
    recursive: true,
  });
  const version = "1.2.3";
  const build = jobsOf(run, "build.yml");
  const runner = () => mkdtempSync(join(scratch, "kiroshi-runner-"));

  // build-npm packs the packages, with the repository's action and Node.js.
  assert.deepEqual(build["build-npm"].permissions, { contents: "read" });
  assert.equal(
    build["build-npm"].steps.find(({ uses }) =>
      uses?.startsWith("actions/setup-node@"),
    ).with["node-version"],
    "26.14.0",
  );
  const packer = runner();
  const { STAGED } = runStep(
    run,
    stepNamed(build["build-npm"], "Create the staging folder"),
    { RUNNER_TEMP: packer },
  );
  const npmRelease = {
    TARGETS: '["npm"]',
    VERSIONS: JSON.stringify({ intentional: version }),
  };
  const packing = {
    RUNNER_TEMP: packer,
    STAGED,
    VERSION: version,
    ...npmRelease,
  };
  runStep(
    run,
    stepNamed(build["build-npm"], "Create the npm recipe output directory"),
    packing,
  );
  runStep(
    run,
    yaml(run, ".github/actions/build-npm/action.yml").runs.steps[0],
    { ...packing, OUTPUT_DIRECTORY: join(packer, "npm-build") },
  );
  for (const name of [
    "Collect the npm recipe tarballs",
    "List the packed packages with their digests",
  ])
    runStep(run, stepNamed(build["build-npm"], name), packing);
  const packed = join(packer, "npm-directory");
  const listed = JSON.parse(
    readFileSync(join(packed, "intentional-release-npm.json"), "utf8"),
  );
  assert.deepEqual(listed, {
    packages: ["one", "two"].map((name) => {
      const file = `fixture-${name}-${version}.tgz`;
      const bytes = readFileSync(join(packed, file));
      return {
        name: `@fixture/${name}`,
        version,
        file,
        sha256: sha256(bytes),
        integrity: `sha512-${hash("sha512", bytes, "base64")}`,
      };
    }),
  });

  // Both builds wait for it, also when a release does not carry npm, and
  // receive the folder it uploaded.
  for (const [name, target] of [
    ["build-image", "ghcr"],
    ["build-devcontainer-feature", "devcontainer-feature"],
  ]) {
    const job = build[name];
    assert.deepEqual(job.needs, ["describe", "build-npm"]);
    assert.equal(
      job.if,
      `!cancelled() && needs.describe.result == 'success' && (needs.build-npm.result == 'success' || needs.build-npm.result == 'skipped') && contains(fromJSON(needs.describe.outputs.targets), '${target}')`,
    );
    const download = stepNamed(job, "Download the packed npm packages");
    assert.equal(download.if, "needs.build-npm.result == 'success'");
    assert.deepEqual(download.with, {
      name: "npm-packages",
      path: `\${{ runner.temp }}/npm-directory`,
    });
    const recipe = job.steps.find(({ uses }) => uses?.startsWith("./"));
    assert.equal(
      recipe.with["npm-directory"],
      `\${{ needs.build-npm.result == 'success' && format('{0}/npm-directory', runner.temp) || '' }}`,
    );
  }
  assert.deepEqual(build.prepare.needs, [
    "describe",
    "build-npm",
    "build-image",
    "build-devcontainer-feature",
  ]);

  // The repository's Feature action pins the listed integrity, and pushes the
  // candidates.
  const { integrity } = listed.packages[0];
  const featureManifest = manifest(integrity);
  const collectionManifest = manifest(`collection ${integrity}`);
  const work = runner();
  const docker = fakeDockerEnv(work, {
    [`${feature}:${candidate}`]: featureManifest,
    [`${collection}:${candidate}`]: collectionManifest,
  });
  writeFileSync(
    join(work, "devcontainer-feature-digest.txt"),
    `${digestOf(featureManifest)}\n`,
  );
  writeFileSync(
    join(work, "devcontainer-collection-digest.txt"),
    digestOf(collectionManifest),
  );
  runStep(
    run,
    stepNamed(
      build["build-devcontainer-feature"],
      "Verify candidate digests and write staged Feature descriptor",
    ),
    { ...docker.env, RUNNER_TEMP: work, CANDIDATE_TAG: candidate },
  );

  // prepare stages the tarballs the builds received, and not their listing.
  const prepared = runner();
  const files = join(prepared, "files");
  mkdirSync(files);
  cpSync(packed, join(prepared, "npm-directory"), { recursive: true });
  runStep(
    run,
    stepNamed(
      build.prepare,
      "Stage the npm tarballs the other builds received",
    ),
    { RUNNER_TEMP: prepared, STAGED: files, ...npmRelease },
  );
  cpSync(
    join(work, "devcontainer-feature-staged"),
    join(files, "devcontainer-feature"),
    { recursive: true },
  );
  const { stagedFiles } = await import(
    pathToFileURL(script(run, "stage/index.mjs"))
  );
  const staged = stagedFiles(files);
  assert.deepEqual(
    staged.npm.map(({ name, sha256: digest }) => [name, digest]),
    listed.packages.map(({ file, sha256: digest }) => [file, digest]),
  );
  assert.deepEqual(
    staged["devcontainer-feature"].map(({ name }) => name),
    [descriptorName],
  );

  // The smoke test gets the Feature at its verified digest, and the staged
  // tarballs with the same listing, because npm does not have them yet.
  const selected = selectSmokeFiles(
    run,
    ["npm", "ghcr", "devcontainer-feature"],
    { intentional: version },
  );
  assert.deepEqual(JSON.parse(selected.files), [
    descriptorName,
    ...listed.packages.map(({ file }) => file),
  ]);
  const tester = runner();
  mkdirSync(join(tester, "staged"));
  for (const { name, path } of Object.values(staged).flat())
    cpSync(path, join(tester, "staged", name));
  const smoke = jobsOf(run, "smoke.yml")["devcontainer-feature"];
  assert.deepEqual(
    runStep(
      run,
      stepNamed(smoke, "Read the staged Dev Container Feature references"),
      {
        RUNNER_TEMP: tester,
      },
    ),
    {
      feature,
      digest: digestOf(featureManifest),
      "feature-ref": `${feature}@${digestOf(featureManifest)}`,
      "collection-ref": `${collection}@${digestOf(collectionManifest)}`,
    },
  );
  runStep(run, stepNamed(smoke, "Gather the staged npm packages"), {
    RUNNER_TEMP: tester,
    ...npmRelease,
  });
  assert.deepEqual(
    readdirSync(join(tester, "npm-directory")).sort(),
    readdirSync(packed).sort(),
  );
  assert.deepEqual(
    JSON.parse(
      readFileSync(
        join(tester, "npm-directory/intentional-release-npm.json"),
        "utf8",
      ),
    ),
    listed,
  );

  // A release that does not carry npm smoke tests the Feature without them.
  const alone = selectSmokeFiles(run, ["devcontainer-feature"], {
    intentional: version,
  });
  assert.deepEqual(JSON.parse(alone.files), [descriptorName]);
  assert.equal(alone["npm-files"], "[]");

  // The publisher tags what was staged.
  const originRepo = mkdtempSync(join(scratch, "kiroshi-origin-"));
  const gitEnv = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  mkdirSync(join(run.target, ".intentional"), { recursive: true });
  writeFileSync(
    join(run.target, ".intentional/release-model.json"),
    JSON.stringify(intentionalModel),
  );
  assert.equal(
    spawnSync("git", ["init", "--quiet", "--bare", originRepo], {
      env: { ...process.env, ...gitEnv },
    }).status,
    0,
  );
  assert.equal(
    spawnSync("git", ["remote", "add", "origin", originRepo], {
      cwd: run.target,
      env: { ...process.env, ...gitEnv },
    }).status,
    0,
  );
  cpSync(
    join(files, "devcontainer-feature"),
    join(work, "devcontainer-feature"),
    { recursive: true },
  );
  runStep(
    run,
    stepNamed(
      jobsOf(run, "publish-devcontainer-feature.yml").publish,
      "Promote the verified digests to release tags",
    ),
    {
      ...docker.env,
      RUNNER_TEMP: work,
      VERSION: version,
    },
  );
  const { tags } = docker.readState();
  for (const tag of ["1.2.3", "1.2", "1", "latest"])
    assert.equal(tags[`${feature}:${tag}`], digestOf(featureManifest), tag);
  assert.equal(tags[`${collection}:latest`], digestOf(collectionManifest));
  assert.equal(image in tags, false);
});

describe("the Dev Container Feature scripts", () => {
  const run = applied(featureAnswers());

  test("npm-directory.sh refuses a package with no tarball at the release's version", () => {
    const kiroshi = applied(kiroshiAnswers());
    const folder = mkdtempSync(join(scratch, "npm-directory-"));
    writeFileSync(join(folder, "fixture-one-1.2.3.tgz"), "one");
    writeFileSync(join(folder, "fixture-two-1.2.2.tgz"), "two");
    const result = spawnSync(
      "bash",
      [script(kiroshi, "builds/npm-directory.sh"), folder],
      {
        cwd: kiroshi.target,
        encoding: "utf8",
        env: {
          ...process.env,
          TARGETS: '["npm"]',
          VERSIONS: '{"intentional":"1.2.3"}',
        },
      },
    );
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /@fixture\/two has no tarball fixture-two-1\.2\.3\.tgz/,
    );
    assert.equal(
      existsSync(join(folder, "intentional-release-npm.json")),
      false,
    );
  });

  test("stage-devcontainer-feature.sh verifies both candidates, and refuses a mismatch, a missing digest and an empty config", () => {
    const stage = ({
      digests = [
        digestOf(manifest("feature")),
        digestOf(manifest("collection")),
      ],
      pushed = [manifest("feature"), manifest("collection")],
    } = {}) => {
      const work = mkdtempSync(join(scratch, "feature-stage-"));
      const docker = fakeDockerEnv(
        work,
        Object.fromEntries(
          [feature, collection]
            .map((ref, index) => [`${ref}:${candidate}`, pushed[index]])
            .filter(([, body]) => body !== undefined),
        ),
      );
      const paths = ["feature.txt", "collection.txt"].map((name) =>
        join(work, name),
      );
      for (const [index, path] of paths.entries())
        if (digests[index] !== undefined)
          writeFileSync(path, `${digests[index]}\n`);
      const output = join(work, "staged");
      const result = spawnSync(
        "bash",
        [
          script(run, "builds/stage-devcontainer-feature.sh"),
          feature,
          collection,
          candidate,
          ...paths,
          output,
        ],
        { env: docker.env, encoding: "utf8" },
      );
      return {
        status: result.status,
        log: result.stdout + result.stderr,
        descriptor: join(output, descriptorName),
      };
    };
    const verified = stage();
    assert.equal(verified.status, 0, verified.log);
    assert.deepEqual(JSON.parse(readFileSync(verified.descriptor, "utf8")), {
      feature,
      collection,
      candidate_tag: candidate,
      digest: digestOf(manifest("feature")),
      collection_digest: digestOf(manifest("collection")),
    });
    const good = [
      digestOf(manifest("feature")),
      digestOf(manifest("collection")),
    ];
    const other = `sha256:${"0".repeat(64)}`;
    for (const [options, message] of [
      [{ digests: [other, good[1]] }, `${feature}:${candidate} resolved to`],
      [{ digests: [good[0], other] }, `${collection}:${candidate} resolved to`],
      [{ digests: [good[0]] }, "did not write the digest file"],
      [{ digests: [good[0], "latest"] }, "Expected a sha256:<64-hex> digest"],
      [
        { pushed: [manifest("feature")] },
        `Could not inspect ${collection}:${candidate}`,
      ],
      [
        {
          digests: [good[0], digestOf(manifest("collection", 0))],
          pushed: [manifest("feature"), manifest("collection", 0)],
        },
        `${collection}:${candidate} has an empty config`,
      ],
    ]) {
      const refused = stage(options);
      assert.notEqual(refused.status, 0, message);
      assert.ok(refused.log.includes(message), refused.log);
      assert.equal(existsSync(refused.descriptor), false);
    }
  });

  const current = manifest("feature");
  const metadata = manifest("collection");
  const older = manifest("older");
  const publish = ({
    version = "1.2.3",
    floating = true,
    tags = {},
    remoteTags = [],
    transientFailures = {},
    descriptor = {},
    wait = "5",
  } = {}) => {
    const work = mkdtempSync(join(scratch, "feature-publish-"));
    const docker = fakeDockerEnv(
      work,
      {
        [`${feature}:${candidate}`]: current,
        [`${collection}:${candidate}`]: metadata,
        ...tags,
      },
      { transientFailures },
    );
    const path = join(work, descriptorName);
    writeFileSync(
      path,
      JSON.stringify({
        feature,
        collection,
        candidate_tag: candidate,
        digest: digestOf(current),
        collection_digest: digestOf(metadata),
        ...descriptor,
      }),
    );
    const repo = join(work, "repo");
    const bare = join(work, "origin.git");
    const gitEnv = {
      ...docker.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const git = (args, cwd) => {
      const out = spawnSync("git", args, {
        cwd,
        env: gitEnv,
        encoding: "utf8",
      });
      assert.equal(out.status, 0, out.stdout + out.stderr);
    };
    git(["init", "--quiet", "--bare", "--initial-branch=main", bare], work);
    git(["clone", "--quiet", bare, repo], work);
    mkdirSync(join(repo, ".intentional"), { recursive: true });
    writeFileSync(
      join(repo, ".intentional/release-model.json"),
      JSON.stringify(intentionalModel),
    );
    mkdirSync(join(repo, ".github/intentional"), { recursive: true });
    writeFileSync(
      join(repo, ".github/intentional/plan.json"),
      readFileSync(join(run.target, ".github/intentional/plan.json"), "utf8"),
    );
    git(["add", "-A"], repo);
    git(["commit", "--quiet", "-m", "seed"], repo);
    for (const tag of remoteTags) {
      git(["tag", "-a", tag, "-m", tag], repo);
    }
    git(["push", "--quiet", "origin", "main", "--tags"], repo);
    const result = spawnSync(
      "bash",
      [script(run, "publish/devcontainer-feature.sh"), path],
      {
        cwd: repo,
        env: {
          ...gitEnv,
          VERSION: version,
          FLOATING_TAGS: String(floating),
          WAIT_SECONDS: wait,
          POLL_SECONDS: "1",
        },
        encoding: "utf8",
      },
    );
    return {
      status: result.status,
      log: result.stdout + result.stderr,
      created: docker
        .readCalls()
        .filter((call) => call[2] === "create")
        .map((call) => call[call.indexOf("--tag") + 1]),
      // The tags other than the candidates, by what they resolve to.
      tags: Object.fromEntries(
        Object.entries(docker.readState().tags)
          .filter(([ref]) => !ref.endsWith(candidate))
          .map(([ref, digest]) => [
            ref,
            {
              [digestOf(current)]: "feature",
              [digestOf(metadata)]: "collection",
            }[digest] ?? "other",
          ]),
      ),
    };
  };

  test("devcontainer-feature.sh tags the staged digests for each kind of version", () => {
    for (const [options, expected] of [
      [{}, ["1.2.3", "1.2", "1", "latest"]],
      [{ version: "0.6.0" }, ["0.6.0", "0.6", "latest"]],
      [{ version: "1.2.3-beta.1" }, ["1.2.3-beta.1"]],
      [{ version: "2.1.0", floating: false }, ["2.1.0"]],
    ]) {
      const released = publish(options);
      assert.equal(released.status, 0, released.log);
      assert.deepEqual(released.tags, {
        ...Object.fromEntries(
          expected.map((tag) => [`${feature}:${tag}`, "feature"]),
        ),
        ...(expected.includes("latest")
          ? { [`${collection}:latest`]: "collection" }
          : {}),
      });
    }
  });

  test("devcontainer-feature.sh writes only what a retry finds missing or stale", () => {
    const retried = publish({
      tags: {
        [`${feature}:1.2.3`]: current,
        [`${feature}:1.2`]: current,
        [`${feature}:latest`]: older,
        [`${collection}:latest`]: older,
      },
    });
    assert.equal(retried.status, 0, retried.log);
    assert.deepEqual(retried.created, [
      `${feature}:1`,
      `${feature}:latest`,
      `${collection}:latest`,
    ]);
    assert.equal(retried.tags[`${feature}:latest`], "feature");
    assert.equal(retried.tags[`${collection}:latest`], "collection");

    const done = publish({
      tags: {
        ...Object.fromEntries(
          ["1.2.3", "1.2", "1", "latest"].map((tag) => [
            `${feature}:${tag}`,
            current,
          ]),
        ),
        [`${collection}:latest`]: metadata,
      },
    });
    assert.equal(done.status, 0, done.log);
    assert.deepEqual(done.created, []);
  });

  test("devcontainer-feature.sh writes nothing when the version is published at another digest, or cannot be looked up", () => {
    const unavailable = (remaining) => ({
      [`${feature}:1.2.3`]: { remaining },
    });
    for (const [options, message] of [
      [{ tags: { [`${feature}:1.2.3`]: older } }, /already published at/],
      // A lookup that fails once and then finds other bytes.
      [
        {
          tags: { [`${feature}:1.2.3`]: older },
          transientFailures: unavailable(1),
        },
        /already published at/,
      ],
      [
        { transientFailures: unavailable(100), wait: "1" },
        /Could not inspect .*503/,
      ],
      [
        { descriptor: { collection: "ghcr.io/other-org/features" } },
        /does not match plan Feature/,
      ],
      [{ descriptor: { collection_digest: "latest" } }, /is not a sha256/],
      [{ version: "1.2" }, /is not a valid SemVer tag/],
    ]) {
      const refused = publish(options);
      assert.notEqual(refused.status, 0, String(message));
      assert.match(refused.log, message);
      assert.deepEqual(refused.created, []);
    }
    const recovered = publish({ transientFailures: unavailable(1) });
    assert.equal(recovered.status, 0, recovered.log);
  });

  test("devcontainer-feature.sh skips floating tags when a newer release is published on GHCR and recovers after abandoned tags", () => {
    const guarded = publish({
      version: "1.2.3",
      floating: true,
      remoteTags: ["1.2.3", "1.3.0"],
      tags: {
        [`${feature}:1.2.3`]: current,
        [`${feature}:1.3.0`]: older,
        [`${feature}:1`]: older,
        [`${feature}:latest`]: older,
        [`${collection}:latest`]: older,
      },
    });
    assert.equal(guarded.status, 0, guarded.log);
    assert.deepEqual(guarded.created, [`${feature}:1.2`]);
    assert.equal(guarded.tags[`${feature}:1`], "other");
    assert.equal(guarded.tags[`${feature}:latest`], "other");
    assert.equal(guarded.tags[`${collection}:latest`], "other");

    // When 1.3.0 was tagged and abandoned before publishing to GHCR (absent in
    // GHCR tags), re-running 1.2.3 recovers all floating tags including collection:latest.
    const recovered = publish({
      version: "1.2.3",
      floating: true,
      remoteTags: ["1.2.3", "1.3.0"],
      tags: {
        [`${feature}:1.1.0`]: older,
        [`${feature}:1`]: older,
        [`${feature}:latest`]: older,
        [`${collection}:latest`]: older,
      },
    });
    assert.equal(recovered.status, 0, recovered.log);
    assert.deepEqual(recovered.created, [
      `${feature}:1.2.3`,
      `${feature}:1.2`,
      `${feature}:1`,
      `${feature}:latest`,
      `${collection}:latest`,
    ]);
    assert.equal(recovered.tags[`${feature}:1`], "feature");
    assert.equal(recovered.tags[`${feature}:latest`], "feature");
    assert.equal(recovered.tags[`${collection}:latest`], "collection");
  });

  test("publish-devcontainer-feature.yml resolves the candidate descriptor from GHCR and checks it against STAGED", () => {
    const publishJobs = jobsOf(run, "publish-devcontainer-feature.yml");
    assert.deepEqual(publishJobs.download.permissions, {
      contents: "read",
      packages: "read",
    });
    const filesStep = publishJobs.download.steps.find(
      (step) => step.id === "files",
    );
    assert.match(filesStep.run, /stage-devcontainer-feature\.sh --resolve/);

    const stageScript = script(run, "builds/stage-devcontainer-feature.sh");
    const checkScript = script(run, "staged/check-files.sh");
    const work = mkdtempSync(join(scratch, "feature-resolve-"));
    const stagedDir = join(work, "staged");
    const resolvedDir = join(work, "resolved");
    const digestFile = join(work, "feature.digest");
    const collectionDigestFile = join(work, "collection.digest");
    writeFileSync(digestFile, `${digestOf(current)}\n`);
    writeFileSync(collectionDigestFile, `${digestOf(metadata)}\n`);

    const docker = fakeDockerEnv(work, {
      [`${feature}:candidate-abc123`]: current,
      [`${collection}:candidate-abc123`]: metadata,
    });
    const staged = spawnSync(
      "bash",
      [
        stageScript,
        feature,
        collection,
        "candidate-abc123",
        digestFile,
        collectionDigestFile,
        stagedDir,
      ],
      { env: docker.env, encoding: "utf8" },
    );
    assert.equal(staged.status, 0, staged.stdout + staged.stderr);

    const resolved = spawnSync(
      "bash",
      [
        stageScript,
        "--resolve",
        feature,
        collection,
        "candidate-abc123",
        resolvedDir,
      ],
      { env: docker.env, encoding: "utf8" },
    );
    assert.equal(resolved.status, 0, resolved.stdout + resolved.stderr);

    const stagedBytes = readFileSync(join(stagedDir, descriptorName), "utf8");
    const resolvedBytes = readFileSync(
      join(resolvedDir, descriptorName),
      "utf8",
    );
    assert.equal(resolvedBytes, stagedBytes);

    const stagedJson = JSON.stringify({
      targets: {
        "devcontainer-feature": {
          files: [{ name: descriptorName, sha256: sha256(stagedBytes) }],
        },
      },
    });
    const check = spawnSync("bash", [checkScript, resolvedDir], {
      env: { ...process.env, STAGED: stagedJson },
      encoding: "utf8",
    });
    assert.equal(check.status, 0, check.stdout + check.stderr);

    // If the candidate tag on GHCR changed after staging, check-files.sh refuses it.
    const tamperedDir = join(work, "tampered");
    const tamperedDocker = fakeDockerEnv(join(work, "tampered-docker"), {
      [`${feature}:candidate-abc123`]: older,
      [`${collection}:candidate-abc123`]: metadata,
    });
    const tamperedResolve = spawnSync(
      "bash",
      [
        stageScript,
        "--resolve",
        feature,
        collection,
        "candidate-abc123",
        tamperedDir,
      ],
      { env: tamperedDocker.env, encoding: "utf8" },
    );
    assert.equal(
      tamperedResolve.status,
      0,
      tamperedResolve.stdout + tamperedResolve.stderr,
    );
    const tamperedCheck = spawnSync("bash", [checkScript, tamperedDir], {
      env: { ...process.env, STAGED: stagedJson },
      encoding: "utf8",
    });
    assert.equal(tamperedCheck.status, 1);
    assert.match(tamperedCheck.stdout, /has the digest .* not /);
  });
});
