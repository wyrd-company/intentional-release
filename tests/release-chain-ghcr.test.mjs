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

// Builds a fake `docker` executable backed by an on-disk tag->manifest store
// so stage-image.sh and ghcr.sh can be exercised end to end without a live
// registry. Matches Buildx's default --prefer-index=true behavior (wrapping a
// single OCI manifest into an image index unless --prefer-index=false is set)
// and supports injecting transient inspect failures.
const fakeDockerEnv = (
  dir,
  initialTags = {},
  { transientFailures = {} } = {},
) => {
  const store = join(dir, "registry");
  const bin = join(dir, "bin");
  mkdirSync(store, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const stateFile = join(store, "state.json");
  const logFile = join(store, "calls.log");
  const digests = {};
  const tags = {};
  for (const [ref, body] of Object.entries(initialTags)) {
    const digest = `sha256:${sha256(body)}`;
    digests[digest] = body;
    tags[ref] = digest;
  }
  writeFileSync(
    stateFile,
    JSON.stringify({ tags, digests, transientFailures }, null, 2),
  );
  writeFileSync(logFile, "");

  const dockerBin = join(bin, "docker");
  writeFileSync(
    dockerBin,
    `#!/usr/bin/env node
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const stateFile = process.env.FAKE_DOCKER_STATE;
const logFile = process.env.FAKE_DOCKER_LOG;
const args = process.argv.slice(2);
appendFileSync(logFile, JSON.stringify(args) + "\\n");
const state = JSON.parse(readFileSync(stateFile, "utf8"));
if (args[0] === "buildx" && args[1] === "imagetools" && args[2] === "inspect" && args[3] === "--raw") {
  const ref = args[4];
  const failure = state.transientFailures?.[ref];
  if (failure && failure.remaining > 0) {
    failure.remaining -= 1;
    writeFileSync(stateFile, JSON.stringify(state, null, 2));
    process.stderr.write((failure.stderr ?? "ERROR: unexpected status code 503 Service Unavailable") + "\\n");
    process.exit(1);
  }
  const at = ref.indexOf("@");
  let digest;
  if (at >= 0) {
    digest = ref.slice(at + 1);
  } else {
    digest = state.tags[ref];
  }
  if (!digest || !(digest in state.digests)) {
    process.stderr.write("ERROR: " + ref + ": not found\\n");
    process.exit(1);
  }
  process.stdout.write(state.digests[digest]);
  process.exit(0);
}
if (args[0] === "buildx" && args[1] === "imagetools" && args[2] === "create") {
  const tagsToCreate = [];
  let preferIndex = true;
  let source = null;
  for (let i = 3; i < args.length; i += 1) {
    if (args[i] === "--tag") {
      tagsToCreate.push(args[++i]);
    } else if (args[i] === "--prefer-index=false") {
      preferIndex = false;
    } else if (args[i] === "--prefer-index=true") {
      preferIndex = true;
    } else if (args[i] === "--prefer-index") {
      preferIndex = args[++i] !== "false";
    } else {
      source = args[i];
    }
  }
  const at = source?.indexOf("@") ?? -1;
  const sourceDigest = at >= 0 ? source.slice(at + 1) : state.tags[source];
  if (!sourceDigest || !(sourceDigest in state.digests)) {
    process.stderr.write("ERROR: missing source: " + source + "\\n");
    process.exit(1);
  }
  let targetDigest = sourceDigest;
  const sourceBody = state.digests[sourceDigest];
  let parsed = null;
  try {
    parsed = JSON.parse(sourceBody);
  } catch {}
  const isIndex =
    parsed?.mediaType === "application/vnd.oci.image.index.v1+json" ||
    parsed?.mediaType === "application/vnd.docker.distribution.manifest.list.v2+json";
  if (preferIndex && !isIndex) {
    const wrapped = JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [{ mediaType: parsed?.mediaType ?? "application/vnd.oci.image.manifest.v1+json", digest: sourceDigest, size: Buffer.byteLength(sourceBody) }],
    });
    targetDigest = "sha256:" + createHash("sha256").update(wrapped).digest("hex");
    state.digests[targetDigest] = wrapped;
  }
  for (const targetTag of tagsToCreate) {
    state.tags[targetTag] = targetDigest;
  }
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
  process.exit(0);
}
process.stderr.write("unexpected docker args: " + args.join(" ") + "\\n");
process.exit(2);
`,
  );
  chmodSync(dockerBin, 0o755);
  return {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_DOCKER_STATE: stateFile,
      FAKE_DOCKER_LOG: logFile,
    },
    readState: () => JSON.parse(readFileSync(stateFile, "utf8")),
    readCalls: () =>
      readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  };
};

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
      const res = spawnSync("bash", [script, descriptorPath], {
        cwd: run.target,
        env: {
          ...docker.env,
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
  });
});
