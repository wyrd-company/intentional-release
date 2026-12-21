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
// registry.
const fakeDockerEnv = (dir, initialTags = {}) => {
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
  writeFileSync(stateFile, JSON.stringify({ tags, digests }, null, 2));
  writeFileSync(logFile, "");

  const dockerBin = join(bin, "docker");
  writeFileSync(
    dockerBin,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const stateFile = process.env.FAKE_DOCKER_STATE;
const logFile = process.env.FAKE_DOCKER_LOG;
const args = process.argv.slice(2);
appendFileSync(logFile, JSON.stringify(args) + "\\n");
const state = JSON.parse(readFileSync(stateFile, "utf8"));
if (args[0] === "buildx" && args[1] === "imagetools" && args[2] === "inspect" && args[3] === "--raw") {
  const ref = args[4];
  const at = ref.indexOf("@");
  let digest;
  if (at >= 0) {
    digest = ref.slice(at + 1);
  } else {
    digest = state.tags[ref];
  }
  if (!digest || !(digest in state.digests)) {
    process.stderr.write("not found: " + ref + "\\n");
    process.exit(1);
  }
  process.stdout.write(state.digests[digest]);
  process.exit(0);
}
if (args[0] === "buildx" && args[1] === "imagetools" && args[2] === "create") {
  const tagsToCreate = [];
  let source = null;
  for (let i = 3; i < args.length; i += 1) {
    if (args[i] === "--tag") {
      tagsToCreate.push(args[++i]);
    } else {
      source = args[i];
    }
  }
  const at = source?.indexOf("@") ?? -1;
  const digest = at >= 0 ? source.slice(at + 1) : state.tags[source];
  if (!digest || !(digest in state.digests)) {
    process.stderr.write("missing source: " + source + "\\n");
    process.exit(1);
  }
  for (const targetTag of tagsToCreate) {
    state.tags[targetTag] = digest;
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

  test("ghcr.sh promotes stable, 0.x, prerelease, non-floating, and retried releases safely", () => {
    const run = applied(ghcrAnswers());
    const script = join(
      run.target,
      ".github/actions/intentional-release/publish/ghcr.sh",
    );
    const image = "ghcr.io/wyrd-company/menagerie";
    const manifestA = JSON.stringify({ manifest: "A" });
    const manifestB = JSON.stringify({ manifest: "B" });
    const digestA = `sha256:${sha256(manifestA)}`;

    const runPublish = ({ version, floating, initialTags, descriptor }) => {
      const work = mkdtempSync(join(scratch, "ghcr-publish-"));
      const docker = fakeDockerEnv(work, initialTags);
      const descriptorPath = join(work, "intentional-release-ghcr-image.json");
      writeFileSync(
        descriptorPath,
        JSON.stringify(
          descriptor ?? {
            image,
            candidate_tag: `candidate-${"b".repeat(40)}`,
            digest: digestA,
          },
        ),
      );
      const res = spawnSync("bash", [script, descriptorPath], {
        cwd: run.target,
        env: {
          ...docker.env,
          VERSION: version,
          FLOATING_TAGS: floating ? "true" : "false",
          WAIT_SECONDS: "5",
          POLL_SECONDS: "1",
        },
        encoding: "utf8",
      });
      return { res, docker };
    };

    // Stable >= 1.0.0 with floating tags moves version, major.minor, major, and latest.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: true,
        initialTags: { [`${image}:candidate`]: manifestA },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      for (const tag of ["1.2.3", "1.2", "1", "latest"]) {
        assert.equal(state.tags[`${image}:${tag}`], digestA, tag);
      }
    }

    // Stable 0.x with floating tags moves version, 0.x, and latest (not 0).
    {
      const { res, docker } = runPublish({
        version: "0.6.0",
        floating: true,
        initialTags: { [`${image}:candidate`]: manifestA },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      for (const tag of ["0.6.0", "0.6", "latest"]) {
        assert.equal(state.tags[`${image}:${tag}`], digestA, tag);
      }
      assert.equal(state.tags[`${image}:0`], undefined);
    }

    // Prerelease publishes only the exact version tag even when floating is enabled.
    {
      const { res, docker } = runPublish({
        version: "1.2.3-beta.1",
        floating: true,
        initialTags: { [`${image}:candidate`]: manifestA },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      assert.equal(state.tags[`${image}:1.2.3-beta.1`], digestA);
      assert.equal(state.tags[`${image}:1.2`], undefined);
      assert.equal(state.tags[`${image}:1`], undefined);
      assert.equal(state.tags[`${image}:latest`], undefined);
    }

    // Floating disabled publishes only the exact version tag.
    {
      const { res, docker } = runPublish({
        version: "2.1.0",
        floating: false,
        initialTags: { [`${image}:candidate`]: manifestA },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      assert.equal(state.tags[`${image}:2.1.0`], digestA);
      assert.equal(state.tags[`${image}:latest`], undefined);
    }

    // Idempotent retry when version tag already points at the same digest.
    {
      const { res, docker } = runPublish({
        version: "1.2.3",
        floating: true,
        initialTags: { [`${image}:1.2.3`]: manifestA },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const state = docker.readState();
      for (const tag of ["1.2.3", "1.2", "1", "latest"]) {
        assert.equal(state.tags[`${image}:${tag}`], digestA, tag);
      }
      // 1.2.3 was not re-created; only the missing floating tags were created.
      const created = docker
        .readCalls()
        .filter((call) => call[2] === "create")
        .map((call) => call[4]);
      assert.deepEqual(created, [
        `${image}:1.2`,
        `${image}:1`,
        `${image}:latest`,
      ]);
    }

    // Refuses to overwrite an existing version tag pointing at a different digest.
    {
      const { res } = runPublish({
        version: "1.2.3",
        floating: true,
        initialTags: {
          [`${image}:candidate`]: manifestA,
          [`${image}:1.2.3`]: manifestB,
        },
      });
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /already published at/);
    }

    // Refuses a descriptor whose image does not match plan.json.
    {
      const { res } = runPublish({
        version: "1.2.3",
        floating: false,
        initialTags: { [`${image}:candidate`]: manifestA },
        descriptor: {
          image: "ghcr.io/other-org/other-app",
          candidate_tag: "candidate",
          digest: digestA,
        },
      });
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /does not match plan image/);
    }
  });
});
