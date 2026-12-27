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
import { fakeDockerEnv } from "./fixtures/release-chain/docker.mjs";
import {
  actionlint,
  applied,
  assertValidPlan,
  filesIn,
  intentionalModel,
  render,
  scratch,
  setupList,
} from "./fixtures/release-chain/render.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

const workflowOf = (run, file) => {
  const res = spawnSync(
    "yq",
    ["-o=json", ".", join(run.target, ".github/workflows", file)],
    { encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
};

const ghcrAnswers = (overrides = {}) => ({
  release_model: intentionalModel,
  targets: ["ghcr"],
  ghcr_unit: "intentional",
  ghcr_image: "wyrd-company/menagerie",
  ghcr_build_recipe: "./.github/actions/build-image",
  ghcr_smoke_recipe: "./.github/actions/smoke-image",
  ghcr_floating_tags: true,
  announce: false,
  ci_workflow: "CI",
  requires_pull_requests: false,
  ...overrides,
});

describe("GHCR container image publish target", () => {
  test("renders plan, workflows, scripts, and setup for ghcr", () => {
    const run = applied(ghcrAnswers());
    const plan = run.read(".github/intentional/plan.json");
    assertValidPlan(plan, Object.keys(intentionalModel.release_units));
    assert.deepEqual(plan, {
      targets: {
        ghcr: {
          kind: "ghcr",
          release_unit: "intentional",
          follows: [],
          consumer_path: {
            registry: "ghcr.io",
            image: "wyrd-company/menagerie",
          },
        },
      },
      environments: [],
      workflows: {
        built: "build.yml",
        "smoked:ghcr": "smoke.yml",
        "published:ghcr": "publish-ghcr.yml",
      },
    });
    const rendered = filesIn(run.target);
    assert.ok(rendered.includes(".github/workflows/publish-ghcr.yml"));
    assert.ok(rendered.includes(".github/workflows/smoke.yml"));
    assert.ok(
      rendered.includes(
        ".github/actions/intentional-release/builds/stage-image.sh",
      ),
    );
    assert.ok(
      rendered.includes(".github/actions/intentional-release/publish/ghcr.sh"),
    );

    const setup = setupList(run.result);
    assert.ok(
      setup.some(
        (line) =>
          line.includes("./.github/actions/build-image") &&
          line.includes("ghcr.io/wyrd-company/menagerie") &&
          line.includes("digest-file"),
      ),
    );
    assert.ok(
      setup.some(
        (line) =>
          line.includes("./.github/actions/smoke-image") &&
          line.includes("image-ref"),
      ),
    );
    assert.ok(
      setup.some(
        (line) =>
          line.includes("packages: write") &&
          line.includes("ghcr.io/wyrd-company/menagerie"),
      ),
    );

    // Build and smoke actions exist locally when running actionlint.
    mkdirSync(join(run.target, ".github/actions/build-image"), {
      recursive: true,
    });
    writeFileSync(
      join(run.target, ".github/actions/build-image/action.yml"),
      [
        "name: Build image",
        "description: Build and push candidate image",
        "inputs:",
        "  image:",
        "    description: Image reference",
        "    required: true",
        "  tag:",
        "    description: Candidate tag",
        "    required: true",
        "  version:",
        "    description: Release unit version",
        "    required: true",
        "  digest-file:",
        "    description: Output path for digest",
        "    required: true",
        "runs:",
        "  using: composite",
        "  steps:",
        "    - shell: bash",
        "      run: echo ok",
        "",
      ].join("\n"),
    );
    mkdirSync(join(run.target, ".github/actions/smoke-image"), {
      recursive: true,
    });
    writeFileSync(
      join(run.target, ".github/actions/smoke-image/action.yml"),
      [
        "name: Smoke image",
        "description: Smoke test candidate image by digest",
        "inputs:",
        "  image:",
        "    description: Image reference",
        "    required: true",
        "  digest:",
        "    description: Image digest",
        "    required: true",
        "  image-ref:",
        "    description: Digest-pinned image reference",
        "    required: true",
        "  version:",
        "    description: Release unit version",
        "    required: true",
        "runs:",
        "  using: composite",
        "  steps:",
        "    - shell: bash",
        "      run: echo ok",
        "",
      ].join("\n"),
    );
    actionlint(run.target);
  });

  test("rejects ghcr.io prefix and uppercase image names", () => {
    const prefixed = render(
      ghcrAnswers({ ghcr_image: "ghcr.io/wyrd-company/menagerie" }),
    );
    assert.equal(prefixed.result.status, "ended");
    assert.equal(prefixed.result.kind, "stop");
    assert.match(prefixed.result.label, /without the ghcr\.io\/ prefix/);

    const uppercase = render(
      ghcrAnswers({ ghcr_image: "Wyrd-Company/Menagerie" }),
    );
    assert.equal(uppercase.exit, 4);
    assert.deepEqual(Object.keys(uppercase.result.errors), ["ghcr_image"]);
  });

  test("supports ghcr following github-release and both approval paths", () => {
    for (const approval_path of ["github-environment", "service"]) {
      const run = applied(
        ghcrAnswers({
          targets: ["github-release", "ghcr"],
          github_release_unit: "intentional",
          github_release_builds: ["linux-x86_64 ubuntu-latest"],
          github_release_recipe: "./.github/actions/build-release",
          github_release_smoke_recipe: "./.github/actions/smoke-release",
          github_release_rehearse: false,
          ghcr_from_release: true,
          approval: true,
          approval_path,
        }),
      );
      const plan = run.read(".github/intentional/plan.json");
      assertValidPlan(plan, Object.keys(intentionalModel.release_units));
      assert.deepEqual(plan.targets.ghcr.follows, ["github-release"]);
      const caller =
        approval_path === "service"
          ? run.text(".github/workflows/promote.yml")
          : run.text(".github/workflows/release.yml");
      assert.match(caller, /publish-ghcr:/);
      assert.match(caller, /packages: write/);
    }
  });

  test("stage-image.sh verifies the pushed candidate digest and refuses mismatches", () => {
    const run = applied(ghcrAnswers());
    const script = join(
      run.target,
      ".github/actions/intentional-release/builds/stage-image.sh",
    );
    const work = mkdtempSync(join(scratch, "ghcr-stage-"));
    const manifestBody = JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [],
    });
    const digest = `sha256:${sha256(manifestBody)}`;
    const image = "ghcr.io/wyrd-company/menagerie";
    const candidateTag = `candidate-${"a".repeat(40)}`;
    const docker = fakeDockerEnv(work, {
      [`${image}:${candidateTag}`]: manifestBody,
    });

    const digestFile = join(work, "digest.txt");
    writeFileSync(digestFile, `${digest}\n`);
    const outDir = join(work, "staged");
    const okResult = spawnSync(
      "bash",
      [script, image, candidateTag, digestFile, outDir],
      { env: docker.env, encoding: "utf8" },
    );
    assert.equal(okResult.status, 0, okResult.stdout + okResult.stderr);
    assert.deepEqual(
      JSON.parse(
        readFileSync(
          join(outDir, "intentional-release-ghcr-image.json"),
          "utf8",
        ),
      ),
      { image, candidate_tag: candidateTag, digest },
    );

    // Digest mismatch between digest-file and registry manifest is refused.
    writeFileSync(digestFile, `sha256:${"0".repeat(64)}\n`);
    const mismatch = spawnSync(
      "bash",
      [script, image, candidateTag, digestFile, join(work, "bad-out")],
      { env: docker.env, encoding: "utf8" },
    );
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stdout + mismatch.stderr, /resolved to/);
  });

  test("build.yml logs in to ghcr.io in stage under the same condition as the registry attestation", () => {
    const run = applied(ghcrAnswers());
    const build = workflowOf(run, "build.yml");
    const steps = build.jobs.stage.steps;
    const loginIndex = steps.findIndex(
      (step) => step.name === "Log in to ghcr.io",
    );
    const attestIndex = steps.findIndex(
      (step) => step.name === "Attest the container image's build provenance",
    );
    assert.ok(loginIndex >= 0, "stage job includes GHCR login step");
    assert.equal(
      loginIndex + 1,
      attestIndex,
      "stage logs in to GHCR immediately before pushing the attestation",
    );
    assert.equal(steps[loginIndex].if, steps[attestIndex].if);
    assert.equal(steps[loginIndex].env.GH_TOKEN, "${{ github.token }}");
    assert.match(steps[loginIndex].run, /docker login ghcr\.io/);
    assert.equal(
      steps[attestIndex].with["create-storage-record"],
      false,
      "opts out of org artifact-metadata storage records to avoid warnings",
    );
  });

  test("smoke.yml downloads, verifies, and reads the staged GHCR descriptor end to end", () => {
    const run = applied(ghcrAnswers());
    const work = mkdtempSync(join(scratch, "ghcr-smoke-handoff-"));
    const runnerTemp = join(work, "runner-temp");
    const stagedDir = join(runnerTemp, "staged");
    const githubOutput = join(work, "github-output");
    const bin = join(work, "bin");
    const ghFolder = join(work, "gh-fixture");
    mkdirSync(runnerTemp, { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(ghFolder, "assets"), { recursive: true });
    writeFileSync(githubOutput, "");

    const image = "ghcr.io/wyrd-company/menagerie";
    const digest = `sha256:${"a".repeat(64)}`;
    const descriptorBody = JSON.stringify({
      image,
      candidate_tag: `candidate-${"b".repeat(40)}`,
      digest,
    });
    const descriptorSha = sha256(descriptorBody);
    writeFileSync(join(ghFolder, "assets/101"), descriptorBody);
    writeFileSync(
      join(ghFolder, "releases.json"),
      JSON.stringify([{ id: 7, tag_name: "v0.6.0", draft: true }]),
    );
    writeFileSync(
      join(ghFolder, "assets.json"),
      JSON.stringify([
        {
          id: 101,
          name: "intentional-release-ghcr-image.json",
          state: "uploaded",
          digest: `sha256:${descriptorSha}`,
        },
      ]),
    );

    const ghBin = join(bin, "gh");
    writeFileSync(
      ghBin,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'last="${*: -1}"',
        'case "$last" in',
        '  */releases\\?per_page=100) cat "$GH_FOLDER/releases.json" ;;',
        '  */assets\\?per_page=100) cat "$GH_FOLDER/assets.json" ;;',
        '  */releases/assets/*) cat "$GH_FOLDER/assets/${last##*/}" ;;',
        '  *) echo "unexpected gh $*" >&2; exit 1 ;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(ghBin, 0o755);

    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GH_FOLDER: ghFolder,
      GITHUB_REPOSITORY: "wyrd-company/menagerie",
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: githubOutput,
      STAGED: JSON.stringify({
        targets: {
          ghcr: {
            files: [
              {
                name: "intentional-release-ghcr-image.json",
                sha256: descriptorSha,
              },
            ],
          },
        },
      }),
    };

    const downloadScript = join(
      run.target,
      ".github/actions/intentional-release/publish/download.sh",
    );
    const dl = spawnSync(
      "bash",
      [
        downloadScript,
        "--draft",
        "v0.6.0",
        stagedDir,
        "intentional-release-ghcr-image.json",
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(dl.status, 0, dl.stdout + dl.stderr);

    const checkScript = join(
      run.target,
      ".github/actions/intentional-release/staged/check-files.sh",
    );
    const check = spawnSync("bash", [checkScript, stagedDir], {
      env,
      encoding: "utf8",
    });
    assert.equal(check.status, 0, check.stdout + check.stderr);

    const smoke = workflowOf(run, "smoke.yml");
    const imageStep = smoke.jobs.ghcr.steps.find((step) => step.id === "image");
    assert.ok(imageStep?.run, "smoke.yml ghcr job defines the image step");
    const stepRun = spawnSync(
      "bash",
      ["-euo", "pipefail", "-c", imageStep.run],
      {
        env,
        encoding: "utf8",
      },
    );
    assert.equal(stepRun.status, 0, stepRun.stdout + stepRun.stderr);
    assert.equal(
      readFileSync(githubOutput, "utf8"),
      `image=${image}\ndigest=${digest}\nimage-ref=${image}@${digest}\n`,
    );
  });

  test("ghcr.sh promotes single-manifest, index, 0.x, prerelease, non-floating, retried, and transient-error releases safely", () => {
    const run = applied(ghcrAnswers());
    const script = join(
      run.target,
      ".github/actions/intentional-release/publish/ghcr.sh",
    );
    const image = "ghcr.io/wyrd-company/menagerie";
    const indexManifestA = JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [{ digest: `sha256:${"1".repeat(64)}`, size: 123 }],
    });
    const singleManifestA = JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: { digest: `sha256:${"2".repeat(64)}`, size: 456 },
      layers: [],
    });
    const manifestB = JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [{ digest: `sha256:${"9".repeat(64)}`, size: 999 }],
    });
    const indexDigestA = `sha256:${sha256(indexManifestA)}`;
    const singleDigestA = `sha256:${sha256(singleManifestA)}`;
    const digestB = `sha256:${sha256(manifestB)}`;

    const runPublish = ({
      version,
      floating,
      initialTags,
      remoteTags = [],
      badRemote = false,
      descriptor,
      digest = indexDigestA,
      transientFailures = {},
      waitSeconds = "5",
      pollSeconds = "1",
    }) => {
      const work = mkdtempSync(join(scratch, "ghcr-publish-"));
      const docker = fakeDockerEnv(work, initialTags, { transientFailures });
      const descriptorPath = join(work, "intentional-release-ghcr-image.json");
      writeFileSync(
        descriptorPath,
        JSON.stringify(
          descriptor ?? {
            image,
            candidate_tag: `candidate-${"b".repeat(40)}`,
            digest,
          },
        ),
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
      if (badRemote) {
        git(["remote", "set-url", "origin", join(work, "missing.git")], repo);
      }
      const res = spawnSync("bash", [script, descriptorPath], {
        cwd: repo,
        env: {
          ...gitEnv,
          VERSION: version,
          FLOATING_TAGS: floating ? "true" : "false",
          WAIT_SECONDS: waitSeconds,
          POLL_SECONDS: pollSeconds,
        },
        encoding: "utf8",
      });
      return { res, docker };
    };

    // Multi-arch OCI image index: stable >= 1.0.0 with floating tags moves
    // version, major.minor, major, and latest without changing the digest.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: true,
        initialTags: { [`${image}:candidate`]: indexManifestA },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      for (const tag of ["1.2.3", "1.2", "1", "latest"]) {
        assert.equal(state.tags[`${image}:${tag}`], indexDigestA, tag);
      }
      for (const call of docker
        .readCalls()
        .filter((entry) => entry[2] === "create")) {
        assert.ok(
          call.includes("--prefer-index=false"),
          `imagetools create passes --prefer-index=false: ${call.join(" ")}`,
        );
      }
    }

    // Single OCI image manifest: preserves its exact digest instead of
    // wrapping it in an OCI image index.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: true,
        digest: singleDigestA,
        initialTags: { [`${image}:candidate`]: singleManifestA },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      for (const tag of ["1.2.3", "1.2", "1", "latest"]) {
        assert.equal(state.tags[`${image}:${tag}`], singleDigestA, tag);
      }
    }

    // Stable 0.x with floating tags moves version, 0.x, and latest (not 0).
    {
      const { res, docker } = runPublish({
        version: "0.6.0",
        floating: true,
        initialTags: { [`${image}:candidate`]: indexManifestA },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      for (const tag of ["0.6.0", "0.6", "latest"]) {
        assert.equal(state.tags[`${image}:${tag}`], indexDigestA, tag);
      }
      assert.equal(state.tags[`${image}:0`], undefined);
    }

    // Prerelease publishes only the exact version tag even when floating is enabled.
    {
      const { res, docker } = runPublish({
        version: "1.2.3-beta.1",
        floating: true,
        initialTags: { [`${image}:candidate`]: indexManifestA },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      assert.equal(state.tags[`${image}:1.2.3-beta.1`], indexDigestA);
      assert.equal(state.tags[`${image}:1.2`], undefined);
      assert.equal(state.tags[`${image}:1`], undefined);
      assert.equal(state.tags[`${image}:latest`], undefined);
    }

    // Floating disabled publishes only the exact version tag.
    {
      const { res, docker } = runPublish({
        version: "2.1.0",
        floating: false,
        initialTags: { [`${image}:candidate`]: indexManifestA },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      assert.equal(state.tags[`${image}:2.1.0`], indexDigestA);
      assert.equal(state.tags[`${image}:latest`], undefined);
    }

    // Idempotent retry when version tag already points at the same digest.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: true,
        initialTags: { [`${image}:1.2.3`]: indexManifestA },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      for (const tag of ["1.2.3", "1.2", "1", "latest"]) {
        assert.equal(state.tags[`${image}:${tag}`], indexDigestA, tag);
      }
      // 1.2.3 was not re-created; only the missing floating tags were created.
      const created = docker
        .readCalls()
        .filter((call) => call[2] === "create")
        .map((call) => call[call.indexOf("--tag") + 1]);
      assert.deepEqual(created, [
        `${image}:1.2`,
        `${image}:1`,
        `${image}:latest`,
      ]);
    }

    // Refuses to overwrite an existing version tag pointing at a different digest.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: true,
        initialTags: {
          [`${image}:candidate`]: indexManifestA,
          [`${image}:1.2.3`]: manifestB,
        },
      });
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /already published at/);
      assert.equal(
        docker.readCalls().filter((call) => call[2] === "create").length,
        0,
      );
      assert.equal(docker.readState().tags[`${image}:1.2.3`], digestB);
    }

    // Transient registry lookup failure before discovering a different published
    // digest must NOT overwrite the existing exact version tag.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: true,
        initialTags: {
          [`${image}:candidate`]: indexManifestA,
          [`${image}:1.2.3`]: manifestB,
        },
        transientFailures: {
          [`${image}:1.2.3`]: {
            remaining: 1,
            stderr: "ERROR: unexpected status code 503 Service Unavailable",
          },
        },
      });
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /already published at/);
      assert.equal(
        docker.readCalls().filter((call) => call[2] === "create").length,
        0,
      );
      assert.equal(docker.readState().tags[`${image}:1.2.3`], digestB);
    }

    // Persistent transient lookup errors fail closed without calling create.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: false,
        initialTags: { [`${image}:candidate`]: indexManifestA },
        transientFailures: {
          [`${image}:1.2.3`]: {
            remaining: 10,
            stderr: "ERROR: unexpected status code 503 Service Unavailable",
          },
        },
        waitSeconds: "1",
        pollSeconds: "1",
      });
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /Could not inspect/);
      assert.equal(
        docker.readCalls().filter((call) => call[2] === "create").length,
        0,
      );
    }

    // Transient lookup failure followed by confirmed absence proceeds and tags.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: false,
        initialTags: { [`${image}:candidate`]: indexManifestA },
        transientFailures: {
          [`${image}:1.2.3`]: {
            remaining: 1,
            stderr: "ERROR: unexpected status code 503 Service Unavailable",
          },
        },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.equal(docker.readState().tags[`${image}:1.2.3`], indexDigestA);
    }

    // Refuses a descriptor whose image does not match plan.json.
    {
      const { res } = runPublish({
        version: "1.2.3",
        floating: false,
        initialTags: { [`${image}:candidate`]: indexManifestA },
        descriptor: {
          image: "ghcr.io/other-org/other-app",
          candidate_tag: "candidate",
          digest: indexDigestA,
        },
      });
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /does not match plan image/);
    }

    // Rollback guard: re-running 1.2.3 when 1.3.0 is published on GHCR leaves 1
    // and latest untouched, while still verifying 1.2.3 and updating 1.2.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: true,
        remoteTags: ["1.2.3", "1.3.0"],
        initialTags: {
          [`${image}:1.2.3`]: indexManifestA,
          [`${image}:1.2`]: indexManifestA,
          [`${image}:1.3.0`]: manifestB,
          [`${image}:1`]: manifestB,
          [`${image}:latest`]: manifestB,
        },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.match(
        res.stdout,
        /Skipping floating tag .*1 for 1\.2\.3: newer published release 1\.3\.0/,
      );
      assert.match(
        res.stdout,
        /Skipping floating tag .*latest for 1\.2\.3: newer published release 1\.3\.0/,
      );
      const state = docker.readState();
      assert.equal(state.tags[`${image}:1`], digestB);
      assert.equal(state.tags[`${image}:latest`], digestB);
    }

    // Rollback guard: when a newer tag 1.3.0 was cut and abandoned before
    // publishing to GHCR (1.3.0 absent on GHCR), re-running 1.2.3 still
    // recovers and updates 1.2, 1, and latest.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: true,
        remoteTags: ["1.2.3", "1.3.0"],
        initialTags: {
          [`${image}:candidate`]: indexManifestA,
          [`${image}:1.1.0`]: manifestB,
          [`${image}:1`]: manifestB,
          [`${image}:latest`]: manifestB,
        },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      assert.equal(state.tags[`${image}:1.2.3`], indexDigestA);
      assert.equal(state.tags[`${image}:1.2`], indexDigestA);
      assert.equal(state.tags[`${image}:1`], indexDigestA);
      assert.equal(state.tags[`${image}:latest`], indexDigestA);
    }

    // Rollback guard: when 1.4.0 was abandoned (absent on GHCR) while 1.3.0 was
    // published on GHCR, re-running 1.2.3 still leaves 1 and latest at 1.3.0
    // while updating 1.2.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: true,
        remoteTags: ["1.2.3", "1.3.0", "1.4.0"],
        initialTags: {
          [`${image}:candidate`]: indexManifestA,
          [`${image}:1.3.0`]: manifestB,
          [`${image}:1`]: manifestB,
          [`${image}:latest`]: manifestB,
        },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      assert.equal(state.tags[`${image}:1.2.3`], indexDigestA);
      assert.equal(state.tags[`${image}:1.2`], indexDigestA);
      assert.equal(state.tags[`${image}:1`], digestB);
      assert.equal(state.tags[`${image}:latest`], digestB);
    }

    // Rollback guard: re-running 1.2.3 when 1.2.4 is published on GHCR skips 1.2, 1, and latest.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: true,
        remoteTags: ["1.2.3", "1.2.4"],
        initialTags: {
          [`${image}:1.2.3`]: indexManifestA,
          [`${image}:1.2.4`]: manifestB,
          [`${image}:1.2`]: manifestB,
          [`${image}:1`]: manifestB,
          [`${image}:latest`]: manifestB,
        },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      assert.equal(state.tags[`${image}:1.2`], digestB);
      assert.equal(state.tags[`${image}:1`], digestB);
      assert.equal(state.tags[`${image}:latest`], digestB);
    }

    // Rollback guard: published 2.0.0 blocks latest only; 1.2.3 still updates 1.2 and 1.
    // A prerelease (1.3.0-beta.1) does not block any floating tag.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: true,
        remoteTags: ["1.2.3", "1.3.0-beta.1", "2.0.0"],
        initialTags: {
          [`${image}:candidate`]: indexManifestA,
          [`${image}:2.0.0`]: manifestB,
          [`${image}:latest`]: manifestB,
        },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      assert.equal(state.tags[`${image}:1.2.3`], indexDigestA);
      assert.equal(state.tags[`${image}:1.2`], indexDigestA);
      assert.equal(state.tags[`${image}:1`], indexDigestA);
      assert.equal(state.tags[`${image}:latest`], digestB);
    }

    // Rollback guard fails closed when remote tag lookup fails.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: true,
        badRemote: true,
        initialTags: { [`${image}:candidate`]: indexManifestA },
      });
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /Could not read remote tags/);
      assert.equal(
        docker.readCalls().filter((call) => call[2] === "create").length,
        0,
      );
    }
  });

  test("publish-ghcr.yml resolves the candidate descriptor from GHCR and checks it against STAGED", () => {
    const run = applied(ghcrAnswers());
    const image = "ghcr.io/wyrd-company/menagerie";
    const indexManifestA = JSON.stringify({
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [{ digest: "sha256:aaa" }],
    });
    const indexManifestB = JSON.stringify({
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [{ digest: "sha256:bbb" }],
    });
    const indexDigestA = `sha256:${sha256(indexManifestA)}`;
    const publishWorkflow = workflowOf(run, "publish-ghcr.yml");
    assert.deepEqual(publishWorkflow.jobs.download.permissions, {
      contents: "read",
      packages: "read",
    });
    const filesStep = publishWorkflow.jobs.download.steps.find(
      (step) => step.id === "files",
    );
    assert.match(filesStep.run, /stage-image\.sh --resolve/);

    const stageScript = join(
      run.target,
      ".github/actions/intentional-release/builds/stage-image.sh",
    );
    const checkScript = join(
      run.target,
      ".github/actions/intentional-release/staged/check-files.sh",
    );
    const work = mkdtempSync(join(scratch, "ghcr-resolve-"));
    const stagedDir = join(work, "staged");
    const resolvedDir = join(work, "resolved");
    const digestFile = join(work, "digest.txt");
    writeFileSync(digestFile, `${indexDigestA}\n`);

    const docker = fakeDockerEnv(work, {
      [`${image}:candidate-abc123`]: indexManifestA,
    });
    const staged = spawnSync(
      "bash",
      [stageScript, image, "candidate-abc123", digestFile, stagedDir],
      { env: docker.env, encoding: "utf8" },
    );
    assert.equal(staged.status, 0, staged.stdout + staged.stderr);

    const resolved = spawnSync(
      "bash",
      [stageScript, "--resolve", image, "candidate-abc123", resolvedDir],
      { env: docker.env, encoding: "utf8" },
    );
    assert.equal(resolved.status, 0, resolved.stdout + resolved.stderr);

    const stagedBytes = readFileSync(
      join(stagedDir, "intentional-release-ghcr-image.json"),
      "utf8",
    );
    const resolvedBytes = readFileSync(
      join(resolvedDir, "intentional-release-ghcr-image.json"),
      "utf8",
    );
    assert.equal(resolvedBytes, stagedBytes);

    const stagedJson = JSON.stringify({
      targets: {
        ghcr: {
          files: [
            {
              name: "intentional-release-ghcr-image.json",
              sha256: sha256(stagedBytes),
            },
          ],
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
      [`${image}:candidate-abc123`]: indexManifestB,
    });
    const tamperedResolve = spawnSync(
      "bash",
      [stageScript, "--resolve", image, "candidate-abc123", tamperedDir],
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
