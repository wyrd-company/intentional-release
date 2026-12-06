import type { PublishCheck, PublishTargets } from "../saga/ports.ts";

type CheckRequest = Parameters<PublishTargets["check"]>[0];
type GitHubReader = (endpoint: string) => Promise<Response>;

const serving: PublishCheck = { state: "serving" };
const waiting: PublishCheck = { state: "not-serving" };
const userAgent = "intentional-release";
// One deadline for the whole check, including every response body.
const CHECK_TIMEOUT_MS = 10_000;
const MAX_REGISTRY_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_NPM_TARBALL_BYTES = 64 * 1024 * 1024;

const notServing = (detail: string): PublishCheck => ({
  state: "not-serving",
  detail,
});

const path = (value: string) =>
  value.split("/").map(encodeURIComponent).join("/");

const mismatch = (cause: string): PublishCheck => ({
  state: "mismatch",
  cause,
});

function stagedDigest(request: CheckRequest, name: string): string | undefined {
  return request.staged?.files?.find((file) => file.name === name)?.sha256;
}

function limitedBody(
  response: Response,
  limit: number,
  description: string,
): ReadableStream<Uint8Array> {
  const { body } = response;
  if (!body) throw new Error(`${description} returned no body`);
  const tooLarge = `${description} exceeded the ${limit}-byte response limit`;
  if (Number(response.headers.get("content-length")) > limit) {
    void body.cancel().catch(() => undefined);
    throw new Error(tooLarge);
  }

  let size = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > limit) throw new Error(tooLarge);
        controller.enqueue(chunk);
      },
    }),
  );
}

async function digestStream(
  body: ReadableStream<Uint8Array>,
  algorithm: "SHA-256" | "SHA-512",
): Promise<Uint8Array> {
  const digest = new crypto.DigestStream(algorithm);
  const [, bytes] = await Promise.all([body.pipeTo(digest), digest.digest]);
  return new Uint8Array(bytes);
}

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

async function checkGitHubRelease(
  request: CheckRequest,
  github: GitHubReader,
  repo: string,
): Promise<PublishCheck> {
  const response = await github(
    `${repo}/releases/tags/${encodeURIComponent(request.unit.tag)}`,
  );
  if (!response.ok) return waiting;
  const release = await response.json<{
    tag_name?: string;
    draft?: boolean;
    assets?: Array<{ name: string; state: string; digest: string | null }>;
  }>();
  if (release.tag_name !== request.unit.tag || release.draft !== false)
    return waiting;

  const files = request.staged?.files;
  if (!files?.length || !Array.isArray(release.assets)) return waiting;

  let result = serving;
  for (const file of files) {
    const asset = release.assets.find((each) => each.name === file.name);
    if (asset?.state !== "uploaded" || !asset.digest) {
      result = waiting;
    } else if (asset.digest !== `sha256:${file.sha256}`) {
      return mismatch(
        `GitHub Release asset ${file.name}: expected sha256:${file.sha256}, saw ${asset.digest}`,
      );
    }
  }
  return result;
}

interface GitObject {
  type: string;
  sha: string;
}

async function checkActionTag(
  request: CheckRequest,
  github: GitHubReader,
  repo: string,
): Promise<PublishCheck> {
  const { tag } = request.plan.consumer_path;
  const { commit } = request.built;
  if (typeof tag !== "string" || typeof commit !== "string") return waiting;
  const ref = await github(`${repo}/git/ref/tags/${encodeURIComponent(tag)}`);
  if (!ref.ok) return waiting;
  const found = await ref.json<{ ref?: string; object?: GitObject }>();
  if (found.ref !== `refs/tags/${tag}`) return waiting;
  let { object } = found;
  const seen = new Set<string>();
  while (object?.type === "tag" && /^[a-f0-9]{40}$/.test(object.sha)) {
    // GitHub returns the next object for an annotated tag, which can itself
    // be an annotated tag.
    if (seen.has(object.sha)) return waiting;
    seen.add(object.sha);
    const annotation = await github(`${repo}/git/tags/${object.sha}`);
    if (!annotation.ok) return waiting;
    ({ object } = await annotation.json<{ object?: GitObject }>());
  }
  return object?.type === "commit" && object.sha === commit ? serving : waiting;
}

function fetchGitHub(
  request: typeof fetch,
  endpoint: string,
): Promise<Response> {
  return request(`https://api.github.com${endpoint}`, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": userAgent,
      "x-github-api-version": "2022-11-28",
    },
  });
}

async function checkHomebrew(
  request: CheckRequest,
  fetch: typeof globalThis.fetch,
): Promise<PublishCheck> {
  const { repository, path: formula } = request.plan.consumer_path;
  if (typeof repository !== "string" || typeof formula !== "string")
    return waiting;
  const expected = stagedDigest(request, formula.split("/").at(-1) ?? "");
  if (!expected) return waiting;

  // External taps install the formula from the tap's default branch.
  const url = `https://raw.githubusercontent.com/${path(repository)}/HEAD/${path(formula)}`;
  const response = await fetch(url);
  if (!response.ok || !response.body) return waiting;
  // The formula under this path can still be for the previous release.
  // The staged formula fixes both the version and the platform-specific URLs
  // and checksums, so a byte match verifies them together.
  const observed = await digestStream(response.body, "SHA-256");
  return hex(observed) === expected ? serving : waiting;
}

function cargoIndexPath(name: string): string {
  const lower = name.toLowerCase();
  switch (name.length) {
    case 1:
    case 2:
      return `${name.length}/${lower}`;
    case 3:
      return `3/${lower[0]}/${lower}`;
    default:
      return `${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`;
  }
}

async function checkCrate(
  request: CheckRequest,
  fetch: typeof globalThis.fetch,
  registry: URL,
  name: string,
): Promise<PublishCheck> {
  const { version } = request.unit;
  const expected = stagedDigest(request, `${name}-${version}.crate`);
  if (!expected || !/^[a-z0-9_-]+$/i.test(name)) return waiting;
  const response = await fetch(new URL(cargoIndexPath(name), registry), {
    headers: { "user-agent": userAgent },
  });
  if (!response.ok) return waiting;
  const body = limitedBody(
    response,
    MAX_REGISTRY_METADATA_BYTES,
    "crates.io sparse index",
  );
  for (const line of (await new Response(body).text()).split("\n")) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    if (entry?.vers !== version || entry?.name !== name) continue;
    const { cksum, yanked } = entry;
    if (typeof cksum !== "string" || !/^[a-f0-9]{64}$/.test(cksum))
      return waiting;
    if (cksum !== expected)
      return mismatch(
        `crates.io ${name}@${version}: expected ${expected}, saw ${cksum}`,
      );
    return yanked === false ? serving : waiting;
  }
  return waiting;
}

async function checkNpm(
  request: CheckRequest,
  fetch: typeof globalThis.fetch,
  registry: URL,
  name: string,
): Promise<PublishCheck> {
  const { version } = request.unit;
  const filename = `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
  const expected = stagedDigest(request, filename);
  if (
    !expected ||
    name === "." ||
    name === ".." ||
    !/^(?:@[^\s/@]+\/)?[^\s/@]+$/.test(name)
  )
    return waiting;

  // Ask for identity encoding to keep the registry response readable in workerd.
  const metadata = await fetch(new URL(encodeURIComponent(name), registry), {
    headers: {
      accept: "application/vnd.npm.install-v1+json",
      "accept-encoding": "identity",
    },
    redirect: "manual",
  });
  if (!metadata.ok) return waiting;
  const packumentBody = limitedBody(
    metadata,
    MAX_REGISTRY_METADATA_BYTES,
    "npm packument",
  );
  const packument = await new Response(packumentBody).json<{
    name?: string;
    versions?: Record<
      string,
      { version: string; dist?: { tarball?: string; integrity?: string } }
    >;
  }>();
  const entry = packument.versions?.[version];
  if (packument.name !== name || entry?.version !== version) return waiting;
  const { integrity, tarball } = entry.dist ?? {};
  if (typeof integrity !== "string" || typeof tarball !== "string")
    return waiting;
  const checksums = integrity
    .split(/\s+/)
    .filter((hash) => hash.startsWith("sha512-"));
  if (checksums.length === 0) return waiting;

  const url = URL.parse(tarball);
  if (!url || url.origin !== registry.origin || url.username || url.password)
    return {
      state: "refused",
      cause: `npm ${name}@${version}: tarball URL is outside the configured registry origin`,
    };
  const response = await fetch(url, {
    headers: { "accept-encoding": "identity" },
    redirect: "manual",
  });
  if (response.status >= 300 && response.status < 400)
    return {
      state: "refused",
      cause: `npm ${name}@${version}: tarball returned a redirect (HTTP ${response.status})`,
    };
  if (!response.ok || !response.body) return waiting;

  const body = limitedBody(response, MAX_NPM_TARBALL_BYTES, "npm tarball");
  const [toSha512, toSha256] = body.tee();
  const [sha512, sha256] = await Promise.all([
    digestStream(toSha512, "SHA-512"),
    digestStream(toSha256, "SHA-256"),
  ]);
  const observed = `sha512-${btoa(String.fromCharCode(...sha512))}`;
  if (!checksums.includes(observed))
    return mismatch(
      `npm ${name}@${version}: tarball SHA-512 ${observed} differs from registry integrity ${checksums.join(" ")}`,
    );
  const actual = hex(sha256);
  if (actual !== expected)
    return mismatch(
      `npm ${name}@${version}: expected staged SHA-256 ${expected}, saw ${actual}`,
    );
  return serving;
}

async function checkTarget(
  target: CheckRequest,
  request: typeof fetch,
): Promise<PublishCheck> {
  const github: GitHubReader = (endpoint) => fetchGitHub(request, endpoint);
  const { kind, consumer_path: consumer } = target.plan;
  switch (kind) {
    case "github-release":
    case "github-action-major-tag": {
      // Resolve the public repository's current name by its stable ID.
      const response = await github(`/repositories/${target.repositoryId}`);
      if (!response.ok) return waiting;
      const repository = await response.json<{
        id?: number;
        full_name?: string;
      }>();
      if (
        repository.id !== target.repositoryId ||
        typeof repository.full_name !== "string"
      )
        return waiting;
      const repo = `/repos/${path(repository.full_name)}`;
      return kind === "github-release"
        ? checkGitHubRelease(target, github, repo)
        : checkActionTag(target, github, repo);
    }
    case "homebrew":
      return checkHomebrew(target, request);
    case "crates-io":
    case "npm": {
      if (
        typeof consumer.registry !== "string" ||
        !Array.isArray(consumer.packages) ||
        !consumer.packages.length
      )
        return waiting;
      const registry = new URL(consumer.registry.replace(/\/*$/, "/"));
      if (
        registry.protocol !== "https:" ||
        registry.username ||
        registry.password
      )
        return waiting;
      const check = kind === "crates-io" ? checkCrate : checkNpm;
      let result = serving;
      for (const name of consumer.packages) {
        const observed =
          typeof name === "string"
            ? await check(target, request, registry, name)
            : waiting;
        if (observed.state === "mismatch" || observed.state === "refused")
          return observed;
        if (observed.state === "not-serving") result = observed;
      }
      return result;
    }
    default:
      return {
        state: "not-serving",
        detail: `Checks for ${kind} are unavailable`,
      };
  }
}

export function createPublishTargets(
  request: typeof fetch = fetch,
): PublishTargets {
  return {
    async check(target) {
      const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
      try {
        return await checkTarget(target, (url, init) =>
          request(url, { ...init, signal }),
        );
      } catch (error) {
        return notServing(
          signal.aborted
            ? `${target.plan.kind} publish check timed out after ${CHECK_TIMEOUT_MS} ms`
            : error instanceof Error
              ? error.message
              : String(error),
        );
      }
    },
  };
}
