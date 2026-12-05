import assert from "node:assert/strict";
import {
  createHmac,
  generateKeyPairSync,
  randomUUID,
  verify,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { createTestHarness } from "wrangler";
import { createGitHubApp } from "../src/github/app.ts";
import { createWebhookHandler } from "../src/webhook/index.ts";
import {
  installed,
  repositoriesAdded,
  repositoriesRemoved,
  retryPressed,
  uninstalled,
} from "./fixtures/github-webhooks.mjs";

const webhookPath = "/webhooks/github";
const secret = "local webhook fixture secret";
const registration = {
  installationId: installed.installation.id,
  repositoryId: retryPressed.repository.id,
  repositoryOwnerId: retryPressed.repository.owner.id,
};
const releaseId = `${registration.repositoryId}/v0.6.0`;
const deliveryId = "6a0e4b2c-b3a5-11f1-9d3f-2a7e3f5b9d10";
const checkRunId = retryPressed.check_run.id;
const sender = { login: retryPressed.sender.login, id: retryPressed.sender.id };

const schema = JSON.parse(
  readFileSync(
    new URL(
      "../docs/specifications/release-messages.schema.v1.json",
      import.meta.url,
    ),
  ),
);
const validator = new Ajv2020({ strictTypes: false }).addSchema(schema);
const validateEnvelope = validator.getSchema(`${schema.$id}#/$defs/envelope`);

function sign(body) {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function delivery(event, payload, options = {}) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": options.deliveryId ?? randomUUID(),
      ...(!options.unsigned && {
        "x-hub-signature-256": options.signature ?? sign(body),
      }),
    },
  };
}

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  GITHUB_APP_ID: "12345",
  GITHUB_APP_PRIVATE_KEY: keys.privateKey.export({
    format: "pem",
    type: "pkcs1",
  }),
  GITHUB_WEBHOOK_SECRET: { get: async () => secret },
};

function githubFixture({
  permission = "write",
  permissionStatus = 200,
  userId = sender.id,
  permissionError,
} = {}) {
  const requests = [];
  async function request(url, init) {
    requests.push([url, init.method]);
    const authorization = init.headers.authorization;
    assert.equal(init.redirect, "manual");
    if (url.endsWith("/access_tokens")) {
      assert.equal(
        url,
        `https://api.github.com/app/installations/${registration.installationId}/access_tokens`,
      );
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(init.body), {
        repository_ids: [registration.repositoryId],
        permissions: { metadata: "read" },
      });
      const [header, claims, signature] = authorization
        .slice("Bearer ".length)
        .split(".");
      assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), {
        alg: "RS256",
        typ: "JWT",
      });
      const { iss, iat, exp } = JSON.parse(Buffer.from(claims, "base64url"));
      const now = Math.floor(Date.now() / 1000);
      assert.equal(iss, env.GITHUB_APP_ID);
      assert.ok(iat < now && now < exp && exp - iat <= 600);
      assert.ok(
        verify(
          "sha256",
          Buffer.from(`${header}.${claims}`),
          keys.publicKey,
          Buffer.from(signature, "base64url"),
        ),
      );
      return Response.json(
        { token: "repository-installation-token" },
        { status: 201 },
      );
    }

    assert.equal(authorization, "Bearer repository-installation-token");
    assert.equal(init.method, "GET");
    if (
      url === `https://api.github.com/repositories/${registration.repositoryId}`
    ) {
      return Response.json({
        id: registration.repositoryId,
        owner: { id: registration.repositoryOwnerId },
        full_name: "Codertocat/Renamed",
        default_branch: "trunk",
      });
    }

    assert.equal(
      url,
      `https://api.github.com/repos/Codertocat/Renamed/collaborators/${sender.login}/permission`,
    );
    if (permissionError) throw permissionError;
    return Response.json(
      { permission, user: { id: userId } },
      { status: permissionStatus },
    );
  }
  return { request, requests };
}

function buttonFixture(options = {}) {
  const github = githubFixture(options);
  const worker = createWebhookHandler(github.request);
  const messages = [];
  const calls = [];
  const workerEnv = {
    ...env,
    REPOSITORY_REGISTRATIONS: {
      getByName(name) {
        assert.equal(name, "github");
        return {
          async getRegistration(id) {
            calls.push("registration");
            return id === registration.repositoryId && !options.unregistered
              ? registration
              : undefined;
          },
        };
      },
    },
    RELEASE_INDEX: {
      getByName(name) {
        assert.equal(name, String(registration.repositoryId));
        return {
          async findReleaseForCheckRun(id) {
            calls.push("check");
            return id === checkRunId
              ? (options.releaseId ?? releaseId)
              : undefined;
          },
        };
      },
    },
    RELEASE_EVENTS: {
      getByName(name) {
        assert.equal(name, String(registration.repositoryId));
        return {
          async enqueue(message) {
            messages.push(message);
          },
        };
      },
    },
  };
  return {
    async send(payload, options = {}) {
      const request = new Request(
        `https://release.intentional.foo${webhookPath}`,
        delivery("check_run", payload, { deliveryId, ...options }),
      );
      return worker.fetch(request, workerEnv);
    },
    messages,
    calls,
    githubRequests: github.requests,
  };
}

test("the webhook Worker verifies the original delivery before reading registration or enqueueing", async () => {
  const current = buttonFixture();
  const original = JSON.stringify(retryPressed);
  const tampered = `${original} `;
  assert.equal((await current.send(original, { unsigned: true })).status, 401);
  assert.equal(
    (await current.send(tampered, { signature: sign(original) })).status,
    401,
  );
  assert.equal(
    (await current.send(original, { signature: "sha256=invalid" })).status,
    401,
  );
  assert.deepEqual(current.calls, []);
  assert.deepEqual(current.githubRequests, []);
  assert.deepEqual(current.messages, []);
  assert.equal((await current.send(`\n ${original} \n`)).status, 202);
  assert.equal(current.messages.length, 1);
});

test("signed Retry and Abandon presses produce schema-valid envelopes for the recorded release", async () => {
  const retry = buttonFixture({ permission: "write" });
  const abandon = buttonFixture({ permission: "admin" });
  const before = Date.now();
  assert.equal((await retry.send(retryPressed)).status, 202);
  assert.equal(
    (
      await abandon.send({
        ...retryPressed,
        requested_action: { identifier: "abandon" },
      })
    ).status,
    202,
  );
  const after = Date.now();
  for (const [current, type] of [
    [retry, "RetryRequested"],
    [abandon, "ReleaseAbandoned"],
  ]) {
    assert.equal(current.githubRequests.length, 3);
    assert.equal(current.messages.length, 1);
    const [message] = current.messages;
    assert.equal(
      validateEnvelope(message),
      true,
      JSON.stringify(validateEnvelope.errors),
    );
    const { occurred_at, ...envelope } = message;
    assert.ok(
      before <= Date.parse(occurred_at) && Date.parse(occurred_at) <= after,
    );
    assert.deepEqual(envelope, {
      id: deliveryId,
      kind: "event",
      type,
      repository_id: registration.repositoryId,
      repository_owner_id: registration.repositoryOwnerId,
      release_id: releaseId,
      provenance: { sender },
      body: {},
    });
  }
  assert.equal((await retry.send(retryPressed)).status, 202);
  assert.equal(retry.githubRequests.length, 6);
  assert.equal(retry.messages[1].id, retry.messages[0].id);
});

test("a reader, a different user ID and a deleted sender cannot act on a release", async () => {
  const reader = buttonFixture({ permission: "read" });
  const differentUser = buttonFixture({ userId: sender.id + 1 });
  const deleted = buttonFixture();
  assert.equal((await reader.send(retryPressed)).status, 403);
  assert.equal((await differentUser.send(retryPressed)).status, 403);
  assert.equal(
    (
      await deleted.send({
        ...retryPressed,
        sender: { ...retryPressed.sender, login: "ghost" },
      })
    ).status,
    403,
  );
  assert.equal(reader.githubRequests.length, 3);
  assert.equal(differentUser.githubRequests.length, 3);
  assert.deepEqual(deleted.githubRequests, []);
  for (const current of [reader, differentUser, deleted]) {
    assert.deepEqual(current.messages, []);
  }
});

test("button presses require a matching registration and a known repository check", async () => {
  const noRegistration = buttonFixture({ unregistered: true });
  const otherRelease = buttonFixture({ releaseId: "99999/v0.6.0" });
  const current = buttonFixture();
  assert.equal((await noRegistration.send(retryPressed)).status, 403);
  assert.equal((await otherRelease.send(retryPressed)).status, 403);
  assert.equal(
    (
      await current.send({
        ...retryPressed,
        check_run: { ...retryPressed.check_run, id: checkRunId + 1 },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await current.send({
        ...retryPressed,
        installation: { id: registration.installationId + 1 },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await current.send({
        ...retryPressed,
        repository: { ...retryPressed.repository, owner: { id: 1 } },
      })
    ).status,
    403,
  );
  for (const fixture of [noRegistration, otherRelease, current]) {
    assert.deepEqual(fixture.githubRequests, []);
    assert.deepEqual(fixture.messages, []);
  }
});

test("an approval click is ignored in Tracked and a GitHub failure cannot authorize a press", async () => {
  const current = buttonFixture({ permissionStatus: 503 });
  assert.equal(
    (
      await current.send({
        ...retryPressed,
        requested_action: { identifier: "approve-production" },
      })
    ).status,
    204,
  );
  assert.deepEqual(current.calls, []);
  assert.deepEqual(current.githubRequests, []);
  assert.equal((await current.send(retryPressed)).status, 502);
  assert.deepEqual(current.messages, []);
});

test("a GitHub permission 404 refuses the press and a redirect fails closed", async (t) => {
  const logs = t.mock.method(console, "error", () => {});
  const missing = buttonFixture({ permissionStatus: 404 });
  assert.equal((await missing.send(retryPressed)).status, 403);
  assert.equal(missing.githubRequests.length, 3);
  assert.deepEqual(missing.messages, []);
  assert.equal(logs.mock.callCount(), 0);

  const redirected = buttonFixture({ permissionStatus: 302 });
  assert.equal((await redirected.send(retryPressed)).status, 502);
  assert.equal(redirected.githubRequests.length, 3);
  assert.deepEqual(redirected.messages, []);
  assert.deepEqual(logs.mock.calls[0]?.arguments, [
    "GitHub webhook failed",
    {
      step: "collaborator permission",
      cause: "GitHub collaborator permission returned HTTP 302",
    },
  ]);
});

test("oversized webhook deliveries are refused before reading the secret", async () => {
  const workerEnv = {
    GITHUB_WEBHOOK_SECRET: {
      get() {
        assert.fail("unexpected secret read");
      },
    },
  };
  const worker = createWebhookHandler();
  const url = `https://release.intentional.foo${webhookPath}`;
  const headers = { "x-hub-signature-256": `sha256=${"a".repeat(64)}` };
  const megabyte = 1024 * 1024;

  const declared = new Request(url, {
    method: "POST",
    headers: { ...headers, "content-length": String(25 * megabyte + 1) },
  });
  assert.equal((await worker.fetch(declared, workerEnv)).status, 413);

  const chunk = new Uint8Array(megabyte);
  let chunksRead = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      if (++chunksRead <= 27) controller.enqueue(chunk);
      else controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const streamed = new Request(url, {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  });
  assert.equal((await worker.fetch(streamed, workerEnv)).status, 413);
  assert.equal(cancelled, true);
});

test("webhook dependency logs omit raw GitHub errors", async (t) => {
  const marker = "test-raw-error-marker";
  const logs = t.mock.method(console, "error", () => {});
  const current = buttonFixture({ permissionError: new TypeError(marker) });
  assert.equal((await current.send(retryPressed)).status, 502);
  assert.deepEqual(current.messages, []);
  assert.deepEqual(
    logs.mock.calls.map((call) => call.arguments),
    [
      [
        "GitHub webhook failed",
        { step: "collaborator permission", cause: "Unexpected TypeError" },
      ],
    ],
  );
});

test("reads private repository metadata with a PKCS#8 key from an async binding", async () => {
  const github = githubFixture();
  const app = createGitHubApp(
    {
      ...env,
      GITHUB_APP_PRIVATE_KEY: {
        get: async () =>
          keys.privateKey.export({ format: "pem", type: "pkcs8" }),
      },
    },
    github.request,
  );
  assert.deepEqual(await app.getRepository(registration), {
    fullName: "Codertocat/Renamed",
    defaultBranch: "trunk",
  });
  assert.equal(github.requests.length, 2);
});

test("the production route persists installation changes and can resolve the current check across Workers", {
  timeout: 30_000,
}, async () => {
  const server = createTestHarness({
    workers: [
      {
        configPath: "src/webhook/wrangler.json",
        secrets: { GITHUB_WEBHOOK_SECRET: secret },
      },
      { configPath: "src/state/wrangler.json" },
    ],
  });

  try {
    await server.listen();
    const webhook = server.getWorker("intentional-release-webhook");
    const { REPOSITORY_REGISTRATIONS, RELEASE_INDEX } = await webhook.getEnv();
    const registrations = REPOSITORY_REGISTRATIONS.getByName("github");
    const index = RELEASE_INDEX.getByName(String(registration.repositoryId));
    const firstId = registration.repositoryId;
    const secondId = repositoriesAdded.repositories_added[0].id;
    const created = delivery("installation", installed);
    const added = delivery("installation_repositories", repositoriesAdded);

    async function status(event, payload, options) {
      return (
        await webhook.fetch(webhookPath, delivery(event, payload, options))
      ).status;
    }

    async function readRegistration(id) {
      const row = await registrations.getRegistration(id);
      if (!row) return;
      const [installationId, repositoryId, repositoryOwnerId] =
        await Promise.all([
          row.installationId,
          row.repositoryId,
          row.repositoryOwnerId,
        ]);
      return { installationId, repositoryId, repositoryOwnerId };
    }

    assert.equal((await webhook.fetch("/")).status, 404);
    assert.equal((await webhook.fetch(webhookPath)).status, 405);
    assert.equal(
      await status("installation", installed, { unsigned: true }),
      401,
    );
    assert.equal(await readRegistration(firstId), undefined);

    assert.equal((await webhook.fetch(webhookPath, created)).status, 204);
    assert.deepEqual(await readRegistration(firstId), registration);

    assert.equal((await webhook.fetch(webhookPath, added)).status, 204);
    assert.deepEqual(await readRegistration(secondId), {
      ...registration,
      repositoryId: secondId,
    });
    assert.equal(
      await status("installation_repositories", repositoriesRemoved),
      204,
    );
    assert.equal(await readRegistration(secondId), undefined);
    assert.deepEqual(await readRegistration(firstId), registration);

    assert.equal((await webhook.fetch(webhookPath, added)).status, 204);
    assert.equal(await readRegistration(secondId), undefined);

    await index.recordReleaseCheck(releaseId, checkRunId);
    assert.equal(await index.findReleaseForCheckRun(checkRunId), releaseId);
    await index.recordReleaseCheck(releaseId, checkRunId + 1);
    assert.equal(await index.findReleaseForCheckRun(checkRunId), undefined);
    assert.equal(await index.findReleaseForCheckRun(checkRunId + 1), releaseId);
    assert.equal(await status("check_run", retryPressed), 403);

    assert.equal(
      await status("installation_repositories", repositoriesAdded),
      204,
    );
    assert.equal(await status("installation", uninstalled), 204);
    assert.equal((await webhook.fetch(webhookPath, created)).status, 204);
    assert.equal(
      await status("installation_repositories", repositoriesAdded),
      204,
    );
    assert.equal(await readRegistration(firstId), undefined);
    assert.equal(await readRegistration(secondId), undefined);

    const reinstalled = {
      ...installed,
      installation: { ...installed.installation, id: 42 },
    };
    assert.equal(await status("installation", reinstalled), 204);
    assert.equal((await readRegistration(firstId)).installationId, 42);
    assert.equal(await status("installation", uninstalled), 204);
    assert.equal((await readRegistration(firstId)).installationId, 42);
  } catch (error) {
    server.debug();
    throw error;
  } finally {
    await server.close();
  }
});
