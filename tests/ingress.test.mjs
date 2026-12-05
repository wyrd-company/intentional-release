import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import Ajv2020 from "ajv/dist/2020.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createTestHarness } from "wrangler";
import { createIngress } from "../src/ingress/index.ts";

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
} = {}) {
  const messages = [];
  const lookups = [];
  const outbound = [];
  const handler = createIngress(async (url) => {
    outbound.push(String(url));
    switch (String(url)) {
      case `${issuer}/.well-known/jwks`:
        return failJwks
          ? new Response(null, { status: 503 })
          : Response.json(signingKeys());
      case `https://api.github.com/repositories/${registration.repositoryId}`:
        return Response.json(github, { status: metadataStatus });
      default:
        assert.fail(`Unexpected GitHub request: ${url}`);
    }
  });
  const env = {
    RELEASE_MESSAGES: {
      async send(message) {
        messages.push(message);
        await send?.();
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
  };
  return {
    env,
    handler,
    lookups,
    messages,
    outbound,
    send: (token, event, contentType) =>
      handler.fetch(
        new Request(`${origin}/v1/events`, post(token, event, contentType)),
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
  const unavailable = capture({ metadataStatus: 429 });
  assert.equal((await unavailable.send(token, started)).status, 503);
  assert.deepEqual(unavailable.messages, []);
  assert.match(JSON.stringify(logs.mock.calls[0]?.arguments ?? []), /HTTP 429/);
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

test("a signed event travels through ingress and the Cloudflare queue", {
  timeout: 20_000,
}, async () => {
  const queue = "ingress-test-events";
  const worker = createTestHarness({
    workers: [
      {
        config: {
          name: "ingress-queue-test",
          main: "tests/fixtures/ingress-queue.mjs",
          compatibility_date: "2026-11-29",
          send_metrics: false,
          vars: {
            GITHUB_JWKS: jwks,
            REGISTRATION: registration,
          },
          queues: {
            producers: [{ queue, binding: "RELEASE_MESSAGES" }],
            consumers: [{ queue, max_batch_size: 1 }],
          },
        },
      },
    ],
  });
  try {
    await worker.listen();
    const token = await sign();
    assert.equal(
      (await worker.fetch("/v1/events", post(token, succeeded))).status,
      202,
    );

    const prefix = "received release event ";
    const eventLog = () =>
      worker.getLogs().find(({ message }) => message.startsWith(prefix));
    const deadline = Date.now() + 5000;
    while (!eventLog() && Date.now() < deadline) {
      await setTimeout(50);
    }
    const entry = eventLog();
    assert.ok(entry, "queue consumer received the event");
    assertEnvelope(JSON.parse(entry.message.slice(prefix.length)), {
      id: "734561295:1:StepSucceeded",
      kind: "event",
      type: "StepSucceeded",
      repository_id: 1234,
      repository_owner_id: 5678,
      release_id: "1234/0.6.0",
      step: "published:npm",
      provenance,
      body: succeeded.body,
    });
  } catch (error) {
    worker.debug();
    throw error;
  } finally {
    await worker.close();
  }
});
