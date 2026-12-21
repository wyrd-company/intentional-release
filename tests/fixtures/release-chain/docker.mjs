import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// Builds a fake `docker` executable backed by an on-disk tag->manifest store
// so the scripts that stage and publish to GHCR can be exercised end to end
// without a live registry. Matches Buildx's default --prefer-index=true behavior (wrapping a
// single OCI manifest into an image index unless --prefer-index=false is set)
// and its refusal to tag an artifact whose config is empty, and supports
// injecting transient inspect failures.
export const fakeDockerEnv = (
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
  if (parsed?.config?.size === 0) {
    process.stderr.write("ERROR: unexpected end of JSON input\\n");
    process.exit(1);
  }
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
