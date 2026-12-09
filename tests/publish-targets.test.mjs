import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createTestHarness } from "wrangler";
import { World } from "./support/saga-world.ts";

const version = "2.3.1";
const tag = `v${version}`;
const repositoryId = 101;
const repository = "org/tool";
const api = "https://api.github.com";
const commit = "c".repeat(40);
const sha256 = "a".repeat(64);
const otherSha256 = "b".repeat(64);
const MiB = 1024 * 1024;
const waiting = { state: "not-serving" };
const serving = { state: "serving" };
const digest = (text, algorithm = "sha256", encoding = "hex") =>
  createHash(algorithm).update(text).digest(encoding);

const tokenUrl = `${api}/app/installations/51/access_tokens`;
const repoMetadata = {
  [tokenUrl]: { json: { token: "fixture-installation-token" } },
  [`${api}/repositories/${repositoryId}`]: {
    json: {
      id: repositoryId,
      full_name: repository,
      owner: { id: 77 },
      default_branch: "main",
    },
  },
};
const target = (kind, consumer_path, files = []) => ({
  repositoryId,
  releaseId: `${repositoryId}/${tag}`,
  target: kind,
  plan: { kind, consumer_path, release_unit: "tool", follows: [] },
  unit: { id: "tool", version, tag },
  staged: { files },
  built: { commit },
});

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const server = createTestHarness({
  workers: [
    {
      config: {
        name: "publish-target-probe",
        main: "tests/fixtures/publish-target-worker.mjs",
        vars: { GITHUB_APP_ID: "1234", GITHUB_APP_PRIVATE_KEY: privateKey },
        compatibility_date: "2026-11-29",
      },
    },
  ],
});

before(async () => server.listen());
after(async () => server.close());

async function probe(target, replies) {
  const response = await server.fetch("/", {
    method: "POST",
    body: JSON.stringify({ target, replies }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

describe("GitHub Release", () => {
  const file = { name: "tool-linux.tar.gz", sha256 };
  const release = {
    tag_name: tag,
    draft: false,
    assets: [
      { name: file.name, state: "uploaded", digest: `sha256:${sha256}` },
    ],
  };
  const lookup = `${api}/repos/${repository}/releases/tags/${tag}`;
  const run = (json) =>
    probe(target("github-release", {}, [file]), {
      ...repoMetadata,
      [lookup]: { json },
    });

  test("serves when the scoped installation token reads the tagged release and staged asset", async () => {
    const { result, calls } = await run(release);
    assert.deepEqual(result, serving);
    assert.deepEqual(calls, [
      {
        url: tokenUrl,
        redirect: "manual",
        authorization: "app",
        timed: true,
        body: {
          repository_ids: [repositoryId],
          permissions: { metadata: "read" },
        },
      },
      {
        url: `${api}/repositories/${repositoryId}`,
        redirect: "manual",
        authorization: "installation",
        timed: true,
      },
      {
        url: lookup,
        redirect: "manual",
        authorization: "installation",
        timed: true,
      },
    ]);
  });

  test("shows GitHub's HTTP status while a release lookup waits", async () => {
    const { result } = await probe(target("github-release", {}, [file]), {
      ...repoMetadata,
      [lookup]: { status: 403 },
    });
    assert.deepEqual(result, {
      state: "not-serving",
      detail: "GitHub Release returned HTTP 403",
    });
  });

  test("waits for the draft to go public and every staged asset to appear", async () => {
    assert.deepEqual((await run({ ...release, draft: true })).result, waiting);
    assert.deepEqual((await run({ ...release, assets: [] })).result, waiting);
  });

  test("refuses a published asset with a different digest", async () => {
    const assets = [{ ...release.assets[0], digest: `sha256:${otherSha256}` }];
    const { result } = await run({ ...release, assets });
    assert.equal(result.state, "mismatch");
    assert.match(result.cause, /tool-linux\.tar\.gz/);
  });
});

describe("crates.io", () => {
  const registry = "https://index.crates.io";
  const packages = ["aa", "tool-cli"];
  const input = target(
    "crates-io",
    { registry, packages },
    packages.map((name) => ({ name: `${name}-${version}.crate`, sha256 })),
  );
  const entry = (name, overrides) =>
    JSON.stringify({
      name,
      vers: version,
      cksum: sha256,
      yanked: false,
      ...overrides,
    });
  const run = (cli = {}) =>
    probe(input, {
      [`${registry}/2/aa`]: { text: entry("aa") },
      [`${registry}/to/ol/tool-cli`]: {
        text: [
          entry("tool-cli", { vers: "2.3.0", cksum: otherSha256 }),
          entry("tool-cli", cli),
        ].join("\n"),
      },
    });

  test("opens only when every sparse index entry matches its staged crate", async () => {
    assert.deepEqual((await run()).result, serving);
  });

  test("waits for a missing, yanked or unchecked crate version", async () => {
    for (const cli of [{ vers: "2.3.2" }, { yanked: true }, { cksum: null }]) {
      assert.deepEqual((await run(cli)).result, waiting);
    }
  });

  test("waits when the sparse index streams more than its size limit", async () => {
    const { result } = await probe(input, {
      [`${registry}/2/aa`]: { text: entry("aa") },
      [`${registry}/to/ol/tool-cli`]: { chunks: { bytes: MiB, count: 17 } },
    });
    assert.deepEqual(result, {
      state: "not-serving",
      detail: `crates.io sparse index exceeded the ${16 * MiB}-byte response limit`,
    });
  });

  test("refuses a checksum mismatch in the exact release version", async () => {
    const { result } = await run({ cksum: otherSha256 });
    assert.deepEqual(result, {
      state: "mismatch",
      cause: `crates.io tool-cli@${version}: expected ${sha256}, saw ${otherSha256}`,
    });
  });
});

describe("npm", () => {
  const registry = "https://registry.npmjs.org";
  const name = "@org/tool";
  const packument = `${registry}/${encodeURIComponent(name)}`;
  const tarball = `${registry}/@org/tool/-/tool-${version}.tgz`;
  const contents = "tarball fixture bytes";
  const integrity = `sha512-${digest(contents, "sha512", "base64")}`;
  const run = ({
    dist = { tarball, integrity },
    expected = digest(contents),
    versions = { [version]: { version, dist } },
    download = { text: contents },
    metadata = { json: { name, versions } },
  } = {}) =>
    probe(
      target("npm", { registry, packages: [name] }, [
        { name: `org-tool-${version}.tgz`, sha256: expected },
      ]),
      {
        [packument]: metadata,
        [dist.tarball]: download,
      },
    );

  test("serves when the tarball matches registry SHA-512 and staged SHA-256", async () => {
    const { result, calls } = await run();
    assert.deepEqual(result, serving);
    assert.deepEqual(calls, [
      { url: packument, redirect: "manual" },
      { url: tarball, redirect: "manual" },
    ]);
  });

  test("refuses bytes that match the staging digest but fail registry integrity", async () => {
    const wrong = `sha512-${digest("other bytes", "sha512", "base64")}`;
    const { result } = await run({ dist: { tarball, integrity: wrong } });
    assert.equal(result.state, "mismatch");
    assert.match(result.cause, /differs from registry integrity/);
  });

  test("refuses bytes that match registry integrity but differ from staging", async () => {
    const { result } = await run({ expected: otherSha256 });
    assert.equal(result.state, "mismatch");
    assert.match(result.cause, /expected staged SHA-256/);
  });

  test("refuses an off-origin tarball without fetching it", async () => {
    const { result, calls } = await run({
      dist: { tarball: "https://other.example/tool.tgz", integrity },
    });
    assert.equal(result.state, "refused");
    assert.match(result.cause, /outside the configured registry origin/);
    assert.deepEqual(calls, [{ url: packument, redirect: "manual" }]);
  });

  test("refuses tarball redirects", async () => {
    const { result, calls } = await run({
      download: { status: 302, headers: { location: `${tarball}.new` } },
    });
    assert.equal(result.state, "refused");
    assert.match(result.cause, /tarball returned a redirect \(HTTP 302\)/);
    assert.deepEqual(calls.at(-1), { url: tarball, redirect: "manual" });
  });

  test("bounds streamed packuments even with a small Content-Length", async () => {
    const { result, calls } = await run({
      metadata: {
        chunks: { bytes: MiB, count: 17 },
        headers: { "content-length": "20" },
      },
    });
    assert.deepEqual(result, {
      state: "not-serving",
      detail: `npm packument exceeded the ${16 * MiB}-byte response limit`,
    });
    assert.deepEqual(calls, [{ url: packument, redirect: "manual" }]);
  });

  test("bounds streamed tarballs without a Content-Length", async () => {
    const { result } = await run({
      download: { chunks: { bytes: MiB, count: 65 } },
    });
    assert.deepEqual(result, {
      state: "not-serving",
      detail: `npm tarball exceeded the ${64 * MiB}-byte response limit`,
    });
  });

  test("honors an oversized Content-Length before reading", async () => {
    const { result } = await run({
      metadata: {
        text: "small",
        headers: { "content-length": String(17 * MiB) },
      },
    });
    assert.deepEqual(result, {
      state: "not-serving",
      detail: `npm packument exceeded the ${16 * MiB}-byte response limit`,
    });
  });

  test("waits while the exact version is absent from the packument", async () => {
    const { result, calls } = await run({
      versions: { "2.3.0": { version: "2.3.0", dist: { integrity, tarball } } },
    });
    assert.deepEqual(result, waiting);
    assert.deepEqual(calls, [{ url: packument, redirect: "manual" }]);
  });
});

describe("Homebrew tap", () => {
  const path = "Formula/tool.rb";
  const formula = `url "https://github.com/org/tool/releases/download/${tag}/tool-linux.tar.gz"\nsha256 "${sha256}"\n`;
  const run = (text) =>
    probe(
      target("homebrew", { repository, path }, [
        { name: "tool.rb", sha256: digest(formula) },
      ]),
      {
        [`https://raw.githubusercontent.com/${repository}/HEAD/${path}`]: {
          text,
        },
      },
    );

  test("serves when the tap's formula matches the staged formula", async () => {
    assert.deepEqual((await run(formula)).result, serving);
  });

  test("waits while the formula still points to a previous release", async () => {
    assert.deepEqual(
      (await run(formula.replace(tag, "v2.3.0"))).result,
      waiting,
    );
  });
});

describe("GitHub Action's floating tag", () => {
  const floating = "v2";
  const ref = `refs/tags/${floating}`;
  const lookup = `${api}/repos/${repository}/git/ref/tags/${floating}`;
  const annotation = `${api}/repos/${repository}/git/tags`;
  const run = (object, more) =>
    probe(target("github-action-major-tag", { tag: floating }), {
      ...repoMetadata,
      [lookup]: { json: { ref, object } },
      ...more,
    });

  test("serves when the floating tag points to the built commit", async () => {
    assert.deepEqual(
      (await run({ type: "commit", sha: commit })).result,
      serving,
    );
  });

  test("peels nested annotated tags to the built commit", async () => {
    const first = "a".repeat(40);
    const second = "b".repeat(40);
    const { result, calls } = await run(
      { type: "tag", sha: first },
      {
        [`${annotation}/${first}`]: {
          json: { object: { type: "tag", sha: second } },
        },
        [`${annotation}/${second}`]: {
          json: { object: { type: "commit", sha: commit } },
        },
      },
    );
    assert.deepEqual(result, serving);
    assert.deepEqual(
      calls
        .slice(1)
        .map(({ url, authorization, timed }) => [url, authorization, timed]),
      [
        [`${api}/repositories/${repositoryId}`, "installation", true],
        [lookup, "installation", true],
        [`${annotation}/${first}`, "installation", true],
        [`${annotation}/${second}`, "installation", true],
      ],
    );
  });

  test("shows GitHub's HTTP status while a floating tag lookup waits", async () => {
    const { result } = await probe(
      target("github-action-major-tag", { tag: floating }),
      {
        ...repoMetadata,
        [lookup]: { status: 429 },
      },
    );
    assert.deepEqual(result, {
      state: "not-serving",
      detail: "GitHub floating tag returned HTTP 429",
    });
  });

  test("waits while the floating tag points to another commit", async () => {
    const { result } = await run({ type: "commit", sha: "d".repeat(40) });
    assert.deepEqual(result, waiting);
  });
});

test("a crate's publish reminder waits, then refuses a mismatched checksum", async () => {
  const registry = "https://index.crates.io";
  const name = "tool-cli";
  const w = new World({
    tag,
    targets: {
      crates: {
        kind: "crates-io",
        consumer_path: { registry, packages: [name] },
      },
    },
    announced: true,
  });
  let reply = { status: 404 };
  w.targets.check = async (request) => {
    const { result } = await probe(request, {
      [`${registry}/to/ol/${name}`]: reply,
    });
    return result;
  };

  await w.send(w.releaseStarted());
  await w.deliver();
  await w.complete("built", {
    commit,
    targets: {
      crates: { files: [{ name: `${name}-${version}.crate`, sha256 }] },
    },
  });
  await w.completeAll("smoked:crates", "published:crates");

  const gate = async () =>
    (await w.status()).gates.find((each) => each.target === "crates");
  await w.wait(60);
  assert.equal((await gate()).state, "waiting");
  assert.equal(
    w.reminders().find(({ subject }) => subject === "crates").delaySeconds,
    120,
  );

  reply = {
    text: JSON.stringify({
      name,
      vers: version,
      yanked: false,
      cksum: otherSha256,
    }),
  };
  await w.wait(120);
  const refused = await gate();
  assert.equal(refused.state, "refused");
  assert.match(refused.cause, /crates\.io tool-cli@2\.3\.1/);
  assert.equal((await w.step("published:crates")).state, "succeeded");
  assert.equal((await w.step("announced")).state, "expected");
  assert.equal(
    w.reminders().some(({ subject }) => subject === "crates"),
    false,
  );
});

test("a stalled registry body lets the saga finish its turn and answer its next request", {
  timeout: 20_000,
}, async () => {
  const registry = "https://stalled.example";
  const name = "tool-cli";
  const w = new World({
    tag,
    targets: {
      crates: {
        kind: "crates-io",
        consumer_path: { registry, packages: [name] },
      },
    },
  });
  await w.send(w.releaseStarted());
  await w.deliver();
  await w.complete("built", {
    commit,
    targets: {
      crates: { files: [{ name: `${name}-${version}.crate`, sha256 }] },
    },
  });
  await w.completeAll("smoked:crates", "published:crates");
  const reminder = w.queue.find(
    ({ body }) => body.type === "Reminder" && body.body.target === "crates",
  ).body;
  const seeded = await w.state();

  const local = createTestHarness({
    workers: [
      {
        config: {
          name: "stalled-publish-probe",
          main: "tests/fixtures/stalled-publish-worker.mjs",
          compatibility_date: "2026-11-29",
          durable_objects: {
            bindings: [{ name: "RELEASE_SAGAS", class_name: "ReleaseSaga" }],
          },
          migrations: [{ tag: "v1", new_sqlite_classes: ["ReleaseSaga"] }],
          queues: {
            producers: [
              { binding: "RELEASE_MESSAGES", queue: "stalled-test-messages" },
            ],
          },
        },
      },
    ],
  });
  try {
    await local.listen();
    const worker = local.getWorker("stalled-publish-probe");
    const { RELEASE_SAGAS } = await worker.getEnv();
    const saga = RELEASE_SAGAS.getByName(w.releaseId);
    const storage = await worker.getDurableObjectStorage("RELEASE_SAGAS", {
      name: w.releaseId,
    });
    await storage.exec(
      "CREATE TABLE saga (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL)",
    );
    await storage.exec(
      "INSERT INTO saga (id, state) VALUES (1, ?)",
      JSON.stringify(seeded),
    );
    await saga.receive(reminder);
    const status = await saga.status();
    const gate = status.gates.find(({ target }) => target === "crates");
    assert.equal(gate.state, "waiting");
    assert.match(gate.cause, /crates-io publish check timed out/);
    const [saved] = await storage.exec("SELECT state FROM saga");
    assert.equal(
      JSON.parse(saved.state).gates["publish-verification:crates"].reminder
        .delaySeconds,
      120,
    );
  } finally {
    await local.close();
  }
});
