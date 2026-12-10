import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import Ajv2020 from "ajv/dist/2020.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createTestHarness } from "wrangler";
import { readEvent } from "../src/ingress/events.ts";
import { createIngress } from "../src/ingress/index.ts";
import {
  installed,
  retryPressed,
  uninstalled,
} from "./fixtures/github-webhooks.mjs";
import { World } from "./support/saga-world.ts";

const schema = JSON.parse(
  readFileSync(
    new URL(
      "../docs/specifications/release-messages.schema.v1.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const ajv = new Ajv2020({ strictTypes: false });
ajv.addSchema(schema);
const validateEnvelope = ajv.getSchema(`${schema.$id}#/$defs/envelope`);
const validateAnswer = ajv.getSchema(
  `${schema.$id}#/$defs/verification-answer`,
);

const origin = "https://release.intentional.foo";
const issuer = "https://token.actions.githubusercontent.com";
const kid = "github-actions-test";
const provenance = {
  workflow_ref:
    "example/release/.github/workflows/version.yml@refs/heads/trunk",
  ref: "refs/heads/trunk",
  sha: "a".repeat(40),
  run_id: "734561295",
  run_attempt: "1",
  actor: "release-starter",
};
const registration = {
  repositoryId: 1234,
  repositoryOwnerId: 5678,
  installationId: 9876,
};
const metadata = {
  id: registration.repositoryId,
  owner: { id: registration.repositoryOwnerId },
  full_name: "example/release",
  default_branch: "trunk",
};
const example = (type, step) =>
  structuredClone(
    schema.$defs.event.examples.find(
      (event) => event.type === type && (!step || event.step === step),
    ),
  );
const started = example("ReleaseStarted");
const succeeded = example("StepSucceeded", "published:npm");
const keys = await generateKeyPair("RS256");
const publicJwk = await exportJWK(keys.publicKey);
const appKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
}).privateKey.export({
  type: "pkcs8",
  format: "pem",
});
const jwks = { keys: [{ ...publicJwk, kid, alg: "RS256", use: "sig" }] };

function sign(claims = {}, key = keys.privateKey, header = {}) {
  return new SignJWT({
    iss: issuer,
    aud: origin,
    exp: Math.floor(Date.now() / 1000) + 60,
    repository_id: String(registration.repositoryId),
    repository_owner_id: String(registration.repositoryOwnerId),
    ...provenance,
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid, ...header })
    .sign(key);
}

function post(token, event, contentType = "application/json") {
  const headers = { "Content-Type": contentType };
  if (token !== undefined) {
    headers.Authorization = `Bearer ${token}`;
  }
  return {
    method: "POST",
    headers,
    body: typeof event === "string" ? event : JSON.stringify(event),
  };
}

function capture({
  send,
  github = metadata,
  metadataStatus = 200,
  signingKeys = () => jwks,
  failJwks = false,
  verify = async () => ({ answer: "run" }),
} = {}) {
  const messages = [];
  const lookups = [];
  const outbound = [];
  const verifications = [];
  const handler = createIngress(async (url, init) => {
    outbound.push(String(url));
    switch (String(url)) {
      case `${issuer}/.well-known/jwks`:
        return failJwks
          ? new Response(null, { status: 503 })
          : Response.json(signingKeys());
      case `https://api.github.com/app/installations/${registration.installationId}/access_tokens`:
        assert.equal(init.method, "POST");
        assert.match(
          init.headers.authorization,
          /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/,
        );
        assert.deepEqual(JSON.parse(init.body), {
          repository_ids: [registration.repositoryId],
          permissions: { metadata: "read" },
        });
        return Response.json(
          { token: "scoped-metadata-token" },
          { status: 201 },
        );
      case `https://api.github.com/repositories/${registration.repositoryId}`:
        assert.equal(init.method, "GET");
        assert.equal(
          init.headers.authorization,
          "Bearer scoped-metadata-token",
        );
        return Response.json(github, { status: metadataStatus });
      default:
        assert.fail(`Unexpected GitHub request: ${url}`);
    }
  });
  const env = {
    GITHUB_APP_ID: "12345",
    GITHUB_APP_PRIVATE_KEY: appKey,
    RELEASE_EVENTS: {
      getByName(name) {
        assert.equal(name, String(registration.repositoryId));
        return {
          async enqueue(message) {
            await send?.();
            messages.push(message);
          },
        };
      },
    },
    REPOSITORY_REGISTRATIONS: {
      getByName(name) {
        assert.equal(name, "github");
        return {
          async getRegistration(id) {
            lookups.push(id);
            return id === registration.repositoryId ? registration : undefined;
          },
        };
      },
    },
    RELEASE_SAGAS: {
      getByName(name) {
        return {
          async verify(request) {
            verifications.push({ saga: name, ...request });
            return verify(request);
          },
        };
      },
    },
  };
  return {
    env,
    handler,
    lookups,
    messages,
    outbound,
    verifications,
    send: (token, event, contentType) =>
      handler.fetch(
        new Request(`${origin}/v1/events`, post(token, event, contentType)),
        env,
      ),
    check: (request, contentType) =>
      handler.fetch(
        new Request(
          `${origin}/v2/dispatch-verification`,
          post(undefined, request, contentType),
        ),
        env,
      ),
    ask: (token, request, contentType) =>
      handler.fetch(
        new Request(
          `${origin}/v1/dispatch-verification`,
          post(token, request, contentType),
        ),
        env,
      ),
  };
}

async function assertRefused(response, status, error, messages) {
  assert.equal(response.status, status);
  const refusal = await response.json();
  assert.equal(refusal.error, error);
  assert.ok(refusal.detail);
  assert.deepEqual(messages, []);
}

function assertEnvelope(message, expected) {
  assert.ok(validateEnvelope(message), ajv.errorsText(validateEnvelope.errors));
  const { occurred_at, ...event } = message;
  assert.deepEqual(event, expected);
  assert.ok(Math.abs(Date.now() - Date.parse(occurred_at)) < 10_000);
}

test("authenticates a registered workflow and queues the event using token identity", async () => {
  const worker = capture();
  const token = await sign();
  const request = {
    ...started,
    id: "spoofed",
    repository_id: 9999,
    repository_owner_id: 9999,
    release_id: "9999/0.6.0",
    provenance: { actor: "spoofed" },
  };
  assert.equal((await worker.send(token, request)).status, 202);
  assert.equal((await worker.send(token, request)).status, 202);
  assert.equal(
    (await worker.send(await sign({ run_attempt: "2" }), request)).status,
    202,
  );
  assert.deepEqual(worker.lookups, [1234, 1234, 1234]);
  assert.equal(worker.messages.length, 3);
  for (const [index, message] of worker.messages.entries()) {
    const attempt = index === 2 ? "2" : "1";
    assertEnvelope(message, {
      id: `734561295:${attempt}:ReleaseStarted`,
      kind: "event",
      type: "ReleaseStarted",
      repository_id: 1234,
      repository_owner_id: 5678,
      release_id: "1234/0.6.0",
      provenance: { ...provenance, run_attempt: attempt },
      body: started.body,
    });
  }
});

test("refuses missing or invalid tokens before registration or queue access", async (t) => {
  const other = await generateKeyPair("RS256");
  const cases = {
    missing: undefined,
    malformed: "invalid-token",
    "invalid signature": await sign({}, other.privateKey),
    "missing key ID": await sign({}, keys.privateKey, { kid: undefined }),
    "wrong signature algorithm": await sign({}, new Uint8Array(32), {
      alg: "HS256",
    }),
    "unrecognized signing key": await sign({}, keys.privateKey, {
      kid: "unknown",
    }),
    "wrong issuer": await sign({ iss: "https://example.test" }),
    "wrong audience": await sign({ aud: "https://example.test" }),
    expired: await sign({ exp: Math.floor(Date.now() / 1000) - 60 }),
    "missing expiry": await sign({ exp: undefined }),
    "missing numeric ID": await sign({ repository_owner_id: undefined }),
    "invalid numeric ID": await sign({ repository_id: "1e3" }),
    "unsafe numeric ID": await sign({ repository_id: "9007199254740993" }),
    "missing provenance": await sign({ workflow_ref: undefined }),
  };
  for (const [name, token] of Object.entries(cases)) {
    await t.test(name, async () => {
      const worker = capture();
      await assertRefused(
        await worker.send(token, started),
        401,
        "unauthenticated",
        worker.messages,
      );
      assert.deepEqual(worker.lookups, []);
    });
  }
});

test("refuses valid credentials when the repository or owner does not match registration", async () => {
  for (const claims of [
    { repository_id: "42" },
    { repository_owner_id: "42" },
  ]) {
    const worker = capture();
    const token = await sign(claims);
    await assertRefused(
      await worker.send(token, {
        ...succeeded,
        repository_id: 1234,
        repository_owner_id: 5678,
      }),
      403,
      "unregistered-repository",
      worker.messages,
    );
  }
});

test("accepts a prefixed major tag and a pruned prerelease plan", async () => {
  const prefixed = structuredClone(started);
  prefixed.release = "action@0.6.0";
  prefixed.body.plan.units[0].tag = prefixed.release;
  prefixed.body.plan.targets.action.consumer_path.tag = "action@0";
  const prerelease = structuredClone(started);
  prerelease.body.plan = structuredClone(
    schema.$defs.plan.examples.find(
      (plan) => plan.units[0].version === "0.7.0-beta.1",
    ),
  );
  prerelease.release = "0.7.0-beta.1";
  for (const event of [prefixed, prerelease]) {
    assert.ok(
      await readEvent(
        new Request(`${origin}/v1/events`, post(undefined, event)),
      ),
    );
  }
});

test("prerelease pruning removes Action dependencies from remaining targets", async () => {
  const event = structuredClone(started);
  event.release = "0.6.0-beta.1";
  event.body.plan.units[0].version = event.release;
  event.body.plan.units[0].tag = event.release;
  event.body.plan.targets.homebrew.follows.push("action");
  delete event.body.plan.targets.action;
  delete event.body.plan.workflows["smoked:action"];
  delete event.body.plan.workflows["published:action"];
  const read = () =>
    readEvent(new Request(`${origin}/v1/events`, post(undefined, event)));
  assert.equal(
    await read(),
    undefined,
    "a dangling Action dependency is refused",
  );
  event.body.plan.targets.homebrew.follows =
    event.body.plan.targets.homebrew.follows.filter(
      (name) => name !== "action",
    );
  assert.ok(await read(), "the pruned plan is accepted");
});

test("refuses invalid payloads before resolving repository metadata", async (t) => {
  const token = await sign();
  const cases = [
    ["bad JSON", "{"],
    ["wrong media type", succeeded, "text/plain"],
    ["schema violation", { ...succeeded, step: "published:" }],
    ["inconsistent release tag", { ...started, release: "99.0.0" }],
  ];
  function withPlan(update) {
    const event = structuredClone(started);
    update(event.body.plan);
    return event;
  }
  cases.push(
    ["duplicate units", withPlan(({ units }) => units.push(units[0]))],
    [
      "missing release unit",
      withPlan(({ targets }) => {
        targets.npm.release_unit = "missing";
      }),
    ],
    [
      "prerelease Action major tag",
      (() => {
        const event = structuredClone(started);
        event.release = "0.6.0-beta.1";
        event.body.plan.units[0].version = event.release;
        event.body.plan.units[0].tag = event.release;
        return event;
      })(),
    ],
    [
      "incorrect Action major tag",
      withPlan(({ targets }) => {
        targets.action.consumer_path.tag = "1";
      }),
    ],
    [
      "unknown predecessor",
      withPlan(({ targets }) => {
        targets.npm.follows = ["missing"];
      }),
    ],
    [
      "cyclic predecessors",
      withPlan(({ targets }) => {
        targets["github-release"].follows = ["npm"];
      }),
    ],
    [
      "missing publish gate",
      withPlan((plan) => {
        plan.gates = plan.gates.filter(
          (gate) => gate !== "publish-verification",
        );
      }),
    ],
    [
      "name collision",
      withPlan(({ environments }) => {
        environments.push({ name: "npm", kind: "staging" });
      }),
    ],
    [
      "missing workflow",
      withPlan(({ workflows }) => {
        delete workflows["smoked:npm"];
      }),
    ],
    [
      "extra workflow",
      withPlan(({ workflows }) => {
        workflows["staged:preview"] = "stage.yml";
      }),
    ],
  );
  for (const [name, event, contentType] of cases) {
    await t.test(name, async () => {
      const worker = capture();
      await assertRefused(
        await worker.send(token, event, contentType),
        400,
        "invalid-message",
        worker.messages,
      );
      assert.deepEqual(worker.outbound, [`${issuer}/.well-known/jwks`]);
    });
  }
});

test("only the repository's version.yml on its current default branch can start a release", async (t) => {
  const cases = {
    "wrong workflow": {
      workflow_ref: provenance.workflow_ref.replace("version.yml", "other.yml"),
    },
    "wrong repository path": {
      workflow_ref: provenance.workflow_ref.replace(
        "example/release",
        "example/other",
      ),
    },
    "wrong branch": {
      workflow_ref: provenance.workflow_ref.replace("/trunk", "/main"),
      ref: "refs/heads/main",
    },
    "wrong ref with the correct workflow ref": { ref: "refs/heads/main" },
  };
  for (const [name, claims] of Object.entries(cases)) {
    await t.test(name, async () => {
      const worker = capture();
      await assertRefused(
        await worker.send(await sign(claims), started),
        403,
        "workflow-not-allowed",
        worker.messages,
      );
    });
  }
  const worker = capture();
  await assertRefused(
    await worker.send(
      await sign({
        workflow_ref:
          "example/release/.github/workflows/approve.yml@refs/tags/v4.2.0",
        ref: "refs/tags/v4.2.0",
      }),
      example("ReleaseApproved"),
    ),
    403,
    "workflow-not-allowed",
    worker.messages,
  );
});

test("ReleaseStarted requires matching repository metadata and retries a failed read", async (t) => {
  const token = await sign();
  for (const [name, github] of [
    ["repository ID", { ...metadata, id: 42 }],
    ["owner ID", { ...metadata, owner: { id: 42 } }],
  ]) {
    await t.test(`mismatched ${name}`, async () => {
      const worker = capture({ github });
      await assertRefused(
        await worker.send(token, started),
        403,
        "unregistered-repository",
        worker.messages,
      );
    });
  }

  const logs = t.mock.method(console, "error", () => {});
  for (const [index, status] of [429, 404, 302].entries()) {
    const unavailable = capture({ metadataStatus: status });
    assert.equal((await unavailable.send(token, started)).status, 503);
    assert.deepEqual(unavailable.messages, []);
    assert.deepEqual(logs.mock.calls[index]?.arguments, [
      "Workflow ingress failed",
      {
        step: "repository metadata",
        cause: `GitHub repository metadata returned HTTP ${status}`,
      },
    ]);
  }
});

test("dependency failures log the failed step without raw error text", async (t) => {
  const secret = "test-raw-error-marker";
  const bodyMarker = "test-request-body-marker";
  const event = {
    ...succeeded,
    body: { ...succeeded.body, marker: bodyMarker },
  };
  const logs = t.mock.method(console, "error", () => {});
  const token = await sign();
  const missingRegistration = capture();
  delete missingRegistration.env.REPOSITORY_REGISTRATIONS;
  const cases = [
    ["signing keys", capture({ failJwks: true })],
    ["registration", missingRegistration],
    [
      "queue",
      capture({
        send() {
          const error = new Error(secret);
          error.name = secret;
          throw error;
        },
      }),
    ],
  ];
  for (const [index, [step, worker]] of cases.entries()) {
    assert.equal((await worker.send(token, event)).status, 503);
    const output = JSON.stringify(logs.mock.calls[index]?.arguments ?? []);
    assert.ok(output.includes(step), output);
    assert.ok(!output.includes(secret), output);
    assert.ok(!output.includes(token), output);
    assert.ok(!output.includes(bodyMarker), output);
  }
  assert.equal(logs.mock.callCount(), cases.length);
});

test("OIDC reloads the signing keys after a short cooldown", async (t) => {
  const next = await generateKeyPair("RS256");
  const rotated = await exportJWK(next.publicKey);
  const nextKid = "github-actions-next-key";
  const token = await sign({}, next.privateKey, { kid: nextKid });
  let keySet = jwks;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const worker = capture({ signingKeys: () => keySet });
  assert.equal((await worker.send(await sign(), succeeded)).status, 202);

  keySet = {
    keys: [
      ...jwks.keys,
      { ...rotated, kid: nextKid, alg: "RS256", use: "sig" },
    ],
  };
  assert.equal((await worker.send(token, succeeded)).status, 401);
  assert.equal(worker.outbound.length, 1);

  now += 5000;
  assert.equal((await worker.send(token, succeeded)).status, 202);
  assert.equal(worker.outbound.length, 2);
});

test("temporary failures are retryable and 202 waits for queue acceptance", async () => {
  const token = await sign();
  const badJwks = capture({ failJwks: true });
  assert.equal((await badJwks.send(token, succeeded)).status, 503);
  assert.deepEqual(badJwks.messages, []);
  const disabled = capture();
  delete disabled.env.REPOSITORY_REGISTRATIONS;
  assert.equal((await disabled.send(token, succeeded)).status, 503);
  assert.deepEqual(disabled.messages, []);

  const startedSend = Promise.withResolvers();
  const accepted = Promise.withResolvers();
  const worker = capture({
    send() {
      startedSend.resolve();
      return accepted.promise;
    },
  });
  let answered = false;
  const response = worker.send(token, succeeded).then((result) => {
    answered = true;
    return result;
  });
  await Promise.race([startedSend.promise, response]);
  assert.equal(answered, false);
  accepted.resolve();
  assert.equal((await response).status, 202);

  const failed = capture({
    send: () => Promise.reject(new Error("queue unavailable")),
  });
  assert.equal((await failed.send(token, succeeded)).status, 503);
});

// Dispatch verification: POST /v1/dispatch-verification.

/** A run of the step's workflow, dispatched at the release's tag. */
const atTag = (workflow, tag = "0.6.0", claims = {}) =>
  sign({
    workflow_ref: `example/release/.github/workflows/${workflow}@refs/tags/${tag}`,
    ref: `refs/tags/${tag}`,
    ...claims,
  });
const asking = { release: "0.6.0", step: "published:npm" };

async function assertAnswer(response, expected) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type"), /^application\/json/);
  const answer = await response.json();
  assert.ok(validateAnswer(answer), ajv.errorsText(validateAnswer.errors));
  assert.deepEqual(answer, expected);
}

test("dispatch verification asks the release's saga for the token's run ID", async () => {
  for (const expected of [
    { answer: "run" },
    { answer: "stop", reason: "the run does not match the recorded attempt" },
  ]) {
    const worker = capture({ verify: async () => expected });
    const token = await atTag("publish.yml", "0.6.0", {
      run_id: "734561295",
      run_attempt: "2",
    });
    // The body names only the release and the step; anything else it
    // claims about the run or the repository is ignored.
    const response = await worker.ask(token, {
      ...asking,
      run_id: "1",
      run_attempt: "9",
      repository_id: 9999,
    });
    if (expected.answer === "run") await assertAnswer(response, expected);
    else {
      assert.equal(response.status, 403);
      const refusal = await response.json();
      assert.equal(refusal.error, "workflow-not-allowed");
      assert.ok(refusal.detail.startsWith(expected.reason));
      assert.match(refusal.detail, /use Retry there/);
    }
    assert.deepEqual(worker.lookups, [registration.repositoryId]);
    assert.deepEqual(worker.verifications, [
      {
        saga: `${registration.repositoryId}/0.6.0`,
        step: "published:npm",
        runId: 734561295,
        attempt: 2,
        workflow: "publish.yml",
        tag: "0.6.0",
      },
    ]);
    assert.deepEqual(worker.messages, []);
  }
});

test("dispatch verification refuses a run whose workflow is not at the release's tag", async (t) => {
  const cases = {
    "a branch": { workflow_ref: "release.yml@refs/heads/trunk" },
    "another release's tag": { workflow_ref: "release.yml@refs/tags/0.6.1" },
    "a tag the release's tag begins": {
      workflow_ref: "release.yml@refs/tags/0.6.0.1",
    },
    "a pull request": { workflow_ref: "release.yml@refs/pull/7/merge" },
    "a branch named like the tag": {
      workflow_ref: "release.yml@refs/heads/0.6.0",
    },
  };
  for (const [name, { workflow_ref }] of Object.entries(cases)) {
    await t.test(name, async () => {
      const worker = capture();
      const token = await sign({
        workflow_ref: `example/release/.github/workflows/${workflow_ref}`,
        ref: workflow_ref.slice(workflow_ref.indexOf("@") + 1),
      });
      const response = await worker.ask(token, { ...asking, step: "built" });
      await assertRefused(response, 403, "workflow-not-allowed", []);
      assert.deepEqual(worker.verifications, [], "the saga is not asked");
    });
  }
});

test("dispatch verification reads a workflow at a tag that holds @", async () => {
  const worker = capture();
  await assertAnswer(
    await worker.ask(await atTag("publish-action.yml", "action@2.3.1"), {
      release: "action@2.3.1",
      step: "published:action",
    }),
    { answer: "run" },
  );
  assert.deepEqual(
    worker.verifications.map(({ saga, workflow }) => ({ saga, workflow })),
    [
      {
        saga: `${registration.repositoryId}/action@2.3.1`,
        workflow: "publish-action.yml",
      },
    ],
  );
});

test("the tokenless check caps the body and masks registration and saga refusals", async () => {
  const worker = capture({
    verify: async () => ({ answer: "stop", reason: "private" }),
  });
  const check = {
    ...asking,
    repository_id: 1234,
    run_id: 734561295,
    run_attempt: 2,
    workflow: "publish.yml",
  };
  const opaque = { answer: "stop" };
  for (const response of [
    await worker.check(check),
    await worker.check({ ...check, repository_id: 999 }),
    await worker.check({ ...check, run_attempt: 0 }),
    await worker.check({ ...check, run_id: 9007199254740992 }),
    await worker.check(" ".repeat(4096) + JSON.stringify(check)),
  ]) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), opaque);
  }
  assert.deepEqual(worker.lookups, [1234, 999]);
  assert.deepEqual(worker.outbound, []);
  assert.deepEqual(worker.messages, []);
  assert.deepEqual(worker.verifications, [
    {
      saga: "1234/0.6.0",
      step: "published:npm",
      runId: 734561295,
      attempt: 2,
      workflow: "publish.yml",
    },
  ]);
});

test("dispatch verification makes the same token checks as an event before asking the saga", async () => {
  const other = await generateKeyPair("RS256");
  const unauthenticated = {
    missing: undefined,
    "invalid signature": await sign(
      {
        workflow_ref:
          "example/release/.github/workflows/publish.yml@refs/tags/0.6.0",
        ref: "refs/tags/0.6.0",
      },
      other.privateKey,
    ),
    "wrong audience": await atTag("publish.yml", "0.6.0", {
      aud: "https://example.test",
    }),
    expired: await atTag("publish.yml", "0.6.0", {
      exp: Math.floor(Date.now() / 1000) - 60,
    }),
    "unsafe run id": await atTag("publish.yml", "0.6.0", {
      run_id: "9007199254740993",
    }),
  };
  for (const [name, token] of Object.entries(unauthenticated)) {
    const worker = capture();
    const response = await worker.ask(token, asking);
    await assertRefused(response, 401, "unauthenticated", []);
    assert.deepEqual(worker.verifications, [], name);
  }
  for (const claims of [
    { repository_id: "42" },
    { repository_owner_id: "42" },
  ]) {
    const worker = capture();
    const response = await worker.ask(
      await atTag("publish.yml", "0.6.0", claims),
      asking,
    );
    await assertRefused(response, 403, "unregistered-repository", []);
    assert.deepEqual(worker.verifications, []);
  }
});

test("dispatch verification refuses a request that fails its definition", async (t) => {
  const token = await atTag("publish.yml");
  const cases = {
    "not JSON": ["{", "application/json"],
    "another media type": [asking, "text/plain"],
    "no step": [{ release: "0.6.0" }],
    "no release": [{ step: "built" }],
    "an unknown step": [{ ...asking, step: "deployed" }],
    "a release that is not a tag": [{ ...asking, release: "0.6.0:built" }],
    "an array": [[asking]],
  };
  for (const [name, [request, contentType]] of Object.entries(cases)) {
    await t.test(name, async () => {
      const worker = capture();
      const response = await worker.ask(token, request, contentType);
      await assertRefused(response, 400, "invalid-message", []);
      assert.deepEqual(worker.verifications, []);
    });
  }
});

test("dispatch verification gives no answer when the saga cannot be asked", async (t) => {
  const logs = t.mock.method(console, "error", () => {});
  const token = await atTag("publish.yml");
  const secret = "test-raw-error-marker";
  const failing = capture({
    verify: async () => {
      throw new Error(secret);
    },
  });
  assert.equal((await failing.ask(token, asking)).status, 503);
  const unbound = capture();
  delete unbound.env.RELEASE_SAGAS;
  assert.equal((await unbound.ask(token, asking)).status, 503);
  assert.equal(logs.mock.callCount(), 2);
  for (const { arguments: logged } of logs.mock.calls) {
    const output = JSON.stringify(logged);
    assert.ok(output.includes("release saga"), output);
    assert.ok(!output.includes(secret), output);
    assert.ok(!output.includes(token), output);
  }

  const { handler, env } = capture();
  const get = await handler.fetch(
    new Request(`${origin}/v1/dispatch-verification`),
    env,
  );
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("Allow"), "POST");
});

test("signed ingress and webhook requests reach the queue through workerd's GitHub client", {
  timeout: 20_000,
}, async () => {
  const webhookSecret = "local registration test secret";
  const checkRunId = retryPressed.check_run.id;
  const releaseId = `${registration.repositoryId}/${started.release}`;
  const { login, id } = retryPressed.sender;
  const sender = { login, id };
  const retryDeliveryId = randomUUID();

  function config(role) {
    const production = JSON.parse(
      readFileSync(
        new URL(`../src/${role}/wrangler.json`, import.meta.url),
        "utf8",
      ),
    );
    return {
      name: `${role}-github-test`,
      main: "tests/fixtures/ingress-queue.mjs",
      compatibility_date: production.compatibility_date,
      compatibility_flags: production.compatibility_flags,
      durable_objects: production.durable_objects,
      send_metrics: false,
      vars: {
        GITHUB_JWKS: jwks,
        GITHUB_REGISTRATION: registration,
        GITHUB_SENDER: sender,
        GITHUB_WEBHOOK_SECRET: webhookSecret,
        GITHUB_APP_ID: "12345",
        GITHUB_APP_PRIVATE_KEY: appKey,
      },
    };
  }

  const server = createTestHarness({
    workers: [
      {
        config: {
          ...config("ingress"),
          queues: {
            consumers: [
              {
                queue: "release-messages",
                max_batch_size: 10,
                max_batch_timeout: 1,
              },
            ],
          },
        },
      },
      { config: config("webhook") },
      { configPath: "src/state/wrangler.json" },
    ],
  });

  function signedDelivery(event, payload, deliveryId = randomUUID()) {
    const body = JSON.stringify(payload);
    const signature = createHmac("sha256", webhookSecret)
      .update(body)
      .digest("hex");
    return {
      method: "POST",
      headers: {
        "x-github-event": event,
        "x-github-delivery": deliveryId,
        "x-hub-signature-256": `sha256=${signature}`,
        "content-type": "application/json",
      },
      body,
    };
  }

  const installation = {
    id: registration.installationId,
    account: { id: registration.repositoryOwnerId },
  };
  try {
    await server.listen();
    const ingress = server.getWorker("ingress-github-test");
    const webhook = server.getWorker("webhook-github-test");
    const token = await sign();
    const send = (jwt = token, event = succeeded) =>
      ingress.fetch("/v1/events", post(jwt, event));
    const deliver = (event, payload, deliveryId) =>
      webhook.fetch(
        "/webhooks/github",
        signedDelivery(event, payload, deliveryId),
      );

    await assertRefused(await send(), 403, "unregistered-repository", []);
    assert.equal(
      (
        await deliver("installation", {
          ...installed,
          installation,
          repositories: [
            { ...installed.repositories[0], id: registration.repositoryId },
          ],
        })
      ).status,
      204,
    );

    const { RELEASE_INDEX } = await webhook.getEnv();
    await RELEASE_INDEX.getByName(
      String(registration.repositoryId),
    ).recordReleaseCheck(releaseId, checkRunId);
    const [releaseStarted, retry] = await Promise.all([
      send(token, started),
      deliver(
        "check_run",
        {
          ...retryPressed,
          installation,
          repository: {
            id: registration.repositoryId,
            owner: { id: registration.repositoryOwnerId },
          },
        },
        retryDeliveryId,
      ),
    ]);
    assert.deepEqual(
      [releaseStarted.status, retry.status],
      [202, 202],
      "ReleaseStarted and Retry both pass the GitHub API checks in workerd",
    );

    const attempts = await Promise.all([send(), send()]);
    assert.deepEqual(
      attempts.map((result) => result.status),
      [202, 202],
    );
    await ingress.evictDurableObject("RELEASE_EVENTS", {
      name: String(registration.repositoryId),
    });
    assert.equal((await send()).status, 202);

    const secondAttempt = await sign({ run_attempt: "2" });
    const oversize = {
      ...succeeded,
      body: { ...succeeded.body, padding: "x".repeat(140_000) },
    };
    assert.equal((await send(secondAttempt, oversize)).status, 503);
    assert.equal((await send(secondAttempt)).status, 202);

    assert.equal(
      (await deliver("installation", { ...uninstalled, installation })).status,
      204,
    );
    await assertRefused(await send(), 403, "unregistered-repository", []);

    const prefix = "received release event ";
    const eventLogs = () =>
      server.getLogs().filter(({ message }) => message.startsWith(prefix));
    const deadline = Date.now() + 5000;
    while (eventLogs().length < 4 && Date.now() < deadline) {
      await setTimeout(50);
    }
    const messages = eventLogs().map(({ message }) =>
      JSON.parse(message.slice(prefix.length)),
    );
    assert.equal(
      messages.length,
      4,
      "consumer receives one event for each distinct event ID",
    );

    const identity = {
      kind: "event",
      repository_id: registration.repositoryId,
      repository_owner_id: registration.repositoryOwnerId,
      release_id: releaseId,
    };
    for (const attempt of ["1", "2"]) {
      const id = `734561295:${attempt}:StepSucceeded`;
      assertEnvelope(
        messages.find((event) => event.id === id),
        {
          ...identity,
          id,
          type: "StepSucceeded",
          step: "published:npm",
          provenance: { ...provenance, run_attempt: attempt },
          body: succeeded.body,
        },
      );
    }
    const startedId = "734561295:1:ReleaseStarted";
    assertEnvelope(
      messages.find((event) => event.id === startedId),
      {
        ...identity,
        id: startedId,
        type: "ReleaseStarted",
        provenance,
        body: started.body,
      },
    );
    assertEnvelope(
      messages.find((event) => event.id === retryDeliveryId),
      {
        ...identity,
        id: retryDeliveryId,
        type: "RetryRequested",
        provenance: { sender },
        body: {},
      },
    );
  } catch (error) {
    server.debug();
    throw error;
  } finally {
    await server.close();
  }
});

test("both verification routes read the same recorded run through the ingress and saga", {
  timeout: 90_000,
}, async () => {
  const registration = {
    repositoryId: 812345678,
    repositoryOwnerId: 190123456,
    installationId: 51,
  };
  const releaseTag = "v0.7.0";
  const production = JSON.parse(
    readFileSync(new URL("../src/ingress/wrangler.json", import.meta.url)),
  );
  const stateConfig = JSON.parse(
    readFileSync(new URL("../src/state/wrangler.json", import.meta.url)),
  );
  delete stateConfig.secrets_store_secrets;
  const server = createTestHarness({
    workers: [
      {
        config: {
          name: "ingress-verification-test",
          main: "tests/fixtures/ingress-queue.mjs",
          compatibility_date: production.compatibility_date,
          compatibility_flags: production.compatibility_flags,
          durable_objects: production.durable_objects,
          send_metrics: false,
          vars: { GITHUB_JWKS: jwks, GITHUB_REGISTRATION: registration },
        },
      },
      { configPath: "src/consumer/wrangler.json" },
      {
        config: {
          ...stateConfig,
          main: "tests/fixtures/saga-github-worker.mjs",
        },
        secrets: { GITHUB_APP_PRIVATE_KEY: appKey },
      },
    ],
  });
  const until = async (check, what) => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const value = await check();
      if (value) return value;
      assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
      await setTimeout(100);
    }
  };

  try {
    await server.listen();
    const ingress = server.getWorker("ingress-verification-test");
    const state = server.getWorker("intentional-release-state");
    const { REPOSITORY_REGISTRATIONS, RELEASE_SAGAS } = await ingress.getEnv();
    const { RELEASE_MESSAGES } = await state.getEnv();
    await REPOSITORY_REGISTRATIONS.getByName("github").apply("install-1", {
      action: "register",
      installationId: registration.installationId,
      repositoryOwnerId: registration.repositoryOwnerId,
      repositoryIds: [registration.repositoryId],
    });

    const release = new World(
      {
        environments: [
          { name: "staging", kind: "staging" },
          { name: "production", kind: "production" },
        ],
        targets: { npm: { kind: "npm" } },
        tag: releaseTag,
      },
      {
        repositoryId: registration.repositoryId,
        repositoryOwnerId: registration.repositoryOwnerId,
      },
    );
    await RELEASE_MESSAGES.send(release.releaseStarted());
    const storage = await ingress.getDurableObjectStorage("RELEASE_SAGAS", {
      name: release.releaseId,
    });
    const saved = async () => {
      const [row] = await storage.exec("SELECT state FROM saga");
      return row && JSON.parse(row.state);
    };
    const saga = RELEASE_SAGAS.getByName(release.releaseId);
    await until(
      async () =>
        (await saga.status())?.steps.find(({ step }) => step === "built")
          ?.runId === 6001,
      "GitHub's recorded dispatch reply",
    );
    const before = (await saved()).steps.built;
    const claimant = 6001;
    const run = (workflow, runId, attempt) =>
      atTag(workflow, releaseTag, {
        run_id: String(runId),
        run_attempt: String(attempt),
        repository_id: String(registration.repositoryId),
        repository_owner_id: String(registration.repositoryOwnerId),
      });
    const check = async (path, token, body, status = 200) => {
      const response = await ingress.fetch(path, post(token, body));
      assert.equal(response.status, status);
      return response.json();
    };
    const unknownRelease = "9.9.9";
    const stopped = await check("/v2/dispatch-verification", undefined, {
      repository_id: registration.repositoryId,
      workflow: "release.yml",
      run_id: claimant,
      run_attempt: 1,
      release: unknownRelease,
      step: "built",
    });
    assert.equal(stopped.answer, "stop");
    const unusedStorage = await ingress.getDurableObjectStorage(
      "RELEASE_SAGAS",
      {
        name: `${registration.repositoryId}/${unknownRelease}`,
      },
    );
    assert.deepEqual(
      await unusedStorage.exec(
        "SELECT name FROM sqlite_schema WHERE name IN ('saga','applied','outbox')",
      ),
      [],
    );
    for (const [runId, attempt] of [
      [7002, 1],
      [claimant, 2],
      [claimant, 1],
    ]) {
      const answer = runId === claimant && attempt === 1 ? "run" : "stop";
      const v1 = await check(
        "/v1/dispatch-verification",
        await run("release.yml", runId, attempt),
        {
          release: releaseTag,
          step: "built",
        },
        answer === "run" ? 200 : 403,
      );
      const v2 = await check("/v2/dispatch-verification", undefined, {
        repository_id: registration.repositoryId,
        workflow: "release.yml",
        run_id: runId,
        run_attempt: attempt,
        release: releaseTag,
        step: "built",
      });
      if (answer === "run") assert.deepEqual(v1, { answer });
      else assert.equal(v1.error, "workflow-not-allowed");
      assert.deepEqual(v2, { answer });
    }
    assert.deepEqual((await saved()).steps.built, before);

    // Only the recorded run's result counts.
    const report = async (runId, attempt) => {
      const succeeded = release.succeeded("built", runId, attempt);
      const response = await ingress.fetch(
        "/v1/events",
        post(await run("release.yml", runId, attempt), {
          type: succeeded.type,
          release: releaseTag,
          step: "built",
          body: succeeded.body,
        }),
      );
      assert.equal(response.status, 202);
    };
    await report(7002, 1);
    let built = await until(async () => {
      const step = (await saved()).steps.built;
      return step.ignored.length > 0 ? step : undefined;
    }, "the stopped run's report to reach the saga");
    assert.equal(built.state, "dispatched");
    assert.deepEqual(
      built.ignored.map(({ runId }) => runId),
      [7002],
    );
    await report(claimant, 1);
    built = await until(async () => {
      const step = (await saved()).steps.built;
      return step.state === "succeeded" ? step : undefined;
    }, "the claiming run's report to reach the saga");
    assert.equal(built.run, claimant);
  } catch (error) {
    server.debug();
    throw error;
  } finally {
    await server.close();
  }
});

// Release hooks: a plan names each with its `ran:<hook>` workflow, and a
// hook's run asks for dispatch verification at its release unit's tag, as
// `release-hooks` in docs/technical-designs/release-workflow-templates.yml
// and `dispatch-verification` in repository-trust.yml describe.

/** `started` with Intentional's two docs hooks and its docs release unit. */
const withHooks = () => {
  const event = structuredClone(started);
  const { plan } = event.body;
  plan.units.push({
    id: "intentional-docs",
    version: "0.1.6",
    tag: "intentional-docs@0.1.6",
  });
  plan.hooks = {
    docs: { release_unit: "intentional-docs", follows: ["github-release"] },
    "product-page": { release_unit: "intentional", follows: [] },
  };
  plan.workflows["ran:docs"] = "run-docs.yml";
  plan.workflows["ran:product-page"] = "run-product-page.yml";
  return event;
};

const readStarted = (event) =>
  readEvent(new Request(`${origin}/v1/events`, post(undefined, event)));

test("a plan's release hooks are accepted, each with its ran:<hook> workflow", async () => {
  assert.ok(await readStarted(withHooks()));
});

test("a plan whose release hooks break the plan's rules is refused", async (t) => {
  const cases = {
    "a hook of a release unit the plan does not have": (plan) => {
      plan.hooks.docs.release_unit = "missing";
    },
    "a hook that follows no target of the plan": (plan) => {
      plan.hooks.docs.follows = ["github-release", "missing"];
    },
    "a hook without its workflow": (plan) => {
      delete plan.workflows["ran:docs"];
    },
    "a ran: workflow without its hook": (plan) => {
      delete plan.hooks.docs;
    },
  };
  for (const [name, update] of Object.entries(cases)) {
    await t.test(name, async () => {
      const event = withHooks();
      update(event.body.plan);
      assert.equal(await readStarted(event), undefined);
      const worker = capture();
      await assertRefused(
        await worker.send(await sign(), event),
        400,
        "invalid-message",
        worker.messages,
      );
    });
  }
});

test("dispatch verification asks the saga for a hook's run at its release unit's tag, naming that tag", async () => {
  const worker = capture();
  const token = await atTag("run-docs.yml", "intentional-docs@0.1.6", {
    run_id: "734561296",
    run_attempt: "2",
  });
  await assertAnswer(
    await worker.ask(token, { release: "0.6.0", step: "ran:docs" }),
    { answer: "run" },
  );
  assert.deepEqual(worker.verifications, [
    {
      saga: `${registration.repositoryId}/0.6.0`,
      step: "ran:docs",
      runId: 734561296,
      attempt: 2,
      workflow: "run-docs.yml",
      tag: "intentional-docs@0.1.6",
    },
  ]);
});

test("dispatch verification refuses a hook's run that is not at a tag, before asking the saga", async (t) => {
  for (const ref of ["refs/heads/0.6.0", "refs/pull/7/merge"]) {
    await t.test(ref, async () => {
      const worker = capture();
      const token = await sign({
        workflow_ref: `example/release/.github/workflows/run-docs.yml@${ref}`,
        ref,
      });
      await assertRefused(
        await worker.ask(token, { release: "0.6.0", step: "ran:docs" }),
        403,
        "workflow-not-allowed",
        [],
      );
      assert.deepEqual(worker.verifications, []);
    });
  }
});

test("dispatch verification still refuses any other step's run at a hook unit's tag", async () => {
  const worker = capture();
  const token = await atTag("publish.yml", "intentional-docs@0.1.6");
  await assertRefused(
    await worker.ask(token, asking),
    403,
    "workflow-not-allowed",
    [],
  );
  assert.deepEqual(worker.verifications, []);
});

test("the ingress accepts every plan the message specification shows", async () => {
  for (const plan of schema.$defs.plan.examples) {
    const event = structuredClone(started);
    event.release = plan.units[0].tag;
    event.body.plan = structuredClone(plan);
    assert.ok(await readStarted(event), JSON.stringify(plan.units));
  }
});
