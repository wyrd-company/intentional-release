import assert from "node:assert/strict";
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomUUID,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createTestHarness } from "wrangler";
import {
  abandonPressed,
  approvePressed,
  installed,
  repositoriesAdded,
  repositoriesRemoved,
  retryPressed,
  uninstalled,
} from "./fixtures/github-webhooks.mjs";

const schema = JSON.parse(
  readFileSync(
    new URL(
      "../docs/specifications/release-approval.schema.v3.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const wranglerConfig = JSON.parse(
  readFileSync(new URL("../src/wrangler.json", import.meta.url), "utf8"),
);

const origin = "https://release.intentional.foo";
const issuer = "https://token.actions.githubusercontent.com";
const kid = "miniflare-test-kid";
const webhookSecret = "miniflare-webhook-secret";

const oidcKeys = await generateKeyPair("RS256");
const publicJwk = await exportJWK(oidcKeys.publicKey);
const jwks = { keys: [{ ...publicJwk, kid, alg: "RS256", use: "sig" }] };
const appKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
}).privateKey.export({ format: "pem", type: "pkcs8" });

const repositoryId = installed.repositories[0].id;
const ownerId = installed.installation.account.id;
const installationId = installed.installation.id;
const fullName = installed.repositories[0].full_name;

const approvalBase = structuredClone(
  schema.$defs["approval-request"].examples[0],
);

function signOidc(claims = {}) {
  return new SignJWT({
    iss: issuer,
    aud: origin,
    exp: Math.floor(Date.now() / 1000) + 300,
    repository_id: String(repositoryId),
    repository_owner_id: String(ownerId),
    workflow_ref: `${fullName}/.github/workflows/release.yml@refs/tags/${approvalBase.release}`,
    ref: `refs/tags/${approvalBase.release}`,
    sha: approvalBase.commit,
    run_id: "19876549876",
    run_attempt: "1",
    actor: "github-actions[bot]",
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid })
    .sign(oidcKeys.privateKey);
}

function webhookInit(event, payload, deliveryId = randomUUID()) {
  const body = JSON.stringify(payload);
  const sig = createHmac("sha256", webhookSecret).update(body).digest("hex");
  return {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": `sha256=${sig}`,
    },
  };
}

async function until(check, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await setTimeout(50);
  }
}

async function startUpstreamMock() {
  const state = {
    dispatches: [],
    checkRuns: [],
    notifications: [],
    exports: [],
    exportResponder: null,
    nextCheckRunId: 5001,
    nextDispatchRunId: 9001,
    dispatchResponder: null,
    checkRunResponder: null,
    notificationResponder: null,
    permission: "write",
  };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const jsonBody = rawBody ? JSON.parse(rawBody) : undefined;
    const path = req.url ?? "/";

    const sendJson = (status, body, extraHeaders = {}) => {
      res.writeHead(status, {
        "content-type": "application/json",
        ...extraHeaders,
      });
      res.end(JSON.stringify(body));
    };

    if (path === "/.well-known/jwks") {
      sendJson(200, jwks);
      return;
    }

    if (
      req.method === "POST" &&
      path === `/app/installations/${installationId}/access_tokens`
    ) {
      sendJson(201, { token: "scoped-installation-token" });
      return;
    }

    if (req.method === "GET" && path === `/repositories/${repositoryId}`) {
      sendJson(200, {
        id: repositoryId,
        owner: { id: ownerId },
        full_name: fullName,
        default_branch: "main",
      });
      return;
    }

    if (
      req.method === "GET" &&
      path.startsWith(`/repos/${fullName}/collaborators/`) &&
      path.endsWith("/permission")
    ) {
      sendJson(200, {
        permission: state.permission,
        user: { id: approvePressed.sender.id },
      });
      return;
    }

    if (req.method === "POST" && path === `/repos/${fullName}/check-runs`) {
      state.checkRuns.push(jsonBody);
      if (state.checkRunResponder) {
        const custom = await state.checkRunResponder(jsonBody);
        if (custom) {
          sendJson(custom.status, custom.body, custom.headers);
          return;
        }
      }
      sendJson(201, { id: state.nextCheckRunId++ });
      return;
    }

    if (
      req.method === "POST" &&
      path.startsWith(`/repos/${fullName}/actions/workflows/`) &&
      path.endsWith("/dispatches")
    ) {
      const workflow = path.split("/").at(-2);
      const entry = {
        workflow,
        apiVersion: req.headers["x-github-api-version"],
        body: jsonBody,
      };
      state.dispatches.push(entry);
      if (state.dispatchResponder) {
        const custom = await state.dispatchResponder(entry);
        if (custom) {
          sendJson(custom.status, custom.body, custom.headers);
          return;
        }
      }
      const runId = state.nextDispatchRunId++;
      sendJson(200, {
        workflow_run_id: runId,
        html_url: `https://github.com/${fullName}/actions/runs/${runId}`,
      });
      return;
    }

    if (req.method === "POST" && path === "/notify") {
      state.notifications.push(jsonBody);
      if (state.notificationResponder) {
        const custom = await state.notificationResponder(jsonBody);
        if (custom) {
          sendJson(custom.status, custom.body, custom.headers);
          return;
        }
      }
      sendJson(204, {});
      return;
    }

    if (req.method === "POST" && path === "/v1/traces") {
      state.exports.push({ headers: req.headers, body: jsonBody, rawBody });
      const custom = await state.exportResponder?.();
      sendJson(custom?.status ?? 200, custom?.body ?? {});
      return;
    }

    sendJson(404, { message: `Unhandled mock route: ${req.method} ${path}` });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startWorker(
  upstreamBaseUrl,
  allowedAccounts = String(ownerId),
  extraSecrets = {},
) {
  const { env, ...shared } = structuredClone(wranglerConfig);
  const config = { ...shared, ...env.production };
  delete config.secrets_store_secrets;
  delete config.routes;
  config.main = "tests/fixtures/approval-github-worker.mjs";
  config.vars = {
    ...config.vars,
    ALLOWED_GITHUB_ACCOUNT_IDS: allowedAccounts,
    TEST_UPSTREAM_BASE: upstreamBaseUrl,
  };
  config.durable_objects.bindings = [
    { name: "REPOSITORY_REGISTRATIONS", class_name: "RepositoryRegistrations" },
    { name: "REPOSITORY_APPROVALS", class_name: "TestRepositoryApprovals" },
  ];
  config.migrations = [
    {
      tag: "v1",
      new_sqlite_classes: [
        "RepositoryRegistrations",
        "TestRepositoryApprovals",
      ],
    },
  ];

  const harness = createTestHarness({
    workers: [
      {
        config,
        secrets: {
          GITHUB_APP_PRIVATE_KEY: appKey,
          GITHUB_WEBHOOK_SECRET: webhookSecret,
          ...extraSecrets,
        },
      },
    ],
  });
  await harness.listen();
  return harness;
}

test("the Worker exposes its version metadata over GET /health", async (t) => {
  const harness = await startWorker("");
  t.after(() => harness.close());
  const worker = harness.getWorker("intentional-release");
  const response = await worker.fetch("/health");
  assert.equal(response.status, 200);
  const health = await response.json();
  assert.equal(health.status, "ok");
  assert.match(health.version, /^[0-9a-f-]{36}$/);
  assert.equal(health.tag, "");
});

test("end-to-end approval lifecycle: register, request approval, idempotent replay vs 409 conflict, approve button, promote dispatch, and superseded check ignore", {
  timeout: 60_000,
}, async () => {
  const upstream = await startUpstreamMock();
  const harness = await startWorker(upstream.baseUrl);
  try {
    const worker = harness.getWorker("intentional-release");
    const env = await worker.getEnv();
    const approvalsDo = env.REPOSITORY_APPROVALS.getByName(
      String(repositoryId),
    );
    const storage = await worker.getDurableObjectStorage(
      "REPOSITORY_APPROVALS",
      { name: String(repositoryId) },
    );

    // 1. Register repository via signed installation webhook.
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("installation", installed),
        )
      ).status,
      204,
    );

    // 2. Send POST /v1/approvals from release.yml.
    const token = await signOidc();
    const reqRes = await worker.fetch("/v1/approvals", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(approvalBase),
    });
    assert.equal(reqRes.status, 202);

    // Wait for alarm to publish the waiting `action_required` check run.
    const waiting = await until(async () => {
      const row = (
        await storage.exec(
          "SELECT state, dispatch_state, check_run_id, check_run_dirty FROM approvals WHERE release = ?",
          approvalBase.release,
        )
      )[0];
      return row?.check_run_id && row.check_run_dirty === 0 ? row : undefined;
    }, "waiting check run to be published");
    assert.equal(waiting.state, "waiting");
    assert.equal(waiting.dispatch_state, "none");
    assert.equal(waiting.check_run_id, 5001);
    assert.equal(upstream.state.checkRuns[0].conclusion, "action_required");
    assert.equal(upstream.state.checkRuns[0].head_sha, approvalBase.commit);

    // 3. Identical replay (including with unrecognized nested members) returns 202
    // without resetting state; conflicting replay returns 409.
    const replayWithExtra = structuredClone(approvalBase);
    replayWithExtra.plan.environments = [];
    replayWithExtra.staged.targets.npm.files[0].media_type = "application/gzip";
    replayWithExtra.plan.targets.npm.consumer_path.extra_field = "ignored";
    const replayRes = await worker.fetch("/v1/approvals", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(replayWithExtra),
    });
    assert.equal(replayRes.status, 202);

    const conflicting = structuredClone(approvalBase);
    conflicting.staged.targets.npm.files[0].sha256 = "f".repeat(64);
    const conflictRes = await worker.fetch("/v1/approvals", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(conflicting),
    });
    assert.equal(conflictRes.status, 409);
    assert.equal((await conflictRes.json()).error, "approval-conflict");

    // 4. Pause outbound promote.yml dispatch to prove write-ahead `dispatch_state = sending`
    // is durably persisted in SQLite BEFORE the HTTP POST finishes.
    const dispatchEntered = Promise.withResolvers();
    const releaseDispatch = Promise.withResolvers();
    upstream.state.dispatchResponder = async () => {
      dispatchEntered.resolve();
      await releaseDispatch.promise;
      return null;
    };

    const approveDeliveryId = randomUUID();
    const approveRes = await worker.fetch(
      "/webhooks/github",
      webhookInit(
        "check_run",
        {
          ...approvePressed,
          check_run: { ...approvePressed.check_run, id: waiting.check_run_id },
        },
        approveDeliveryId,
      ),
    );
    assert.equal(approveRes.status, 202);

    await dispatchEntered.promise;
    const inFlight = (
      await storage.exec(
        "SELECT state, dispatch_state FROM approvals WHERE release = ?",
        approvalBase.release,
      )
    )[0];
    assert.equal(inFlight.state, "approved");
    assert.equal(
      inFlight.dispatch_state,
      "sending",
      "dispatch_state = sending must be persisted in SQLite before POST completes",
    );
    releaseDispatch.resolve();

    // Wait for promotion dispatch confirmation and `success` check run.
    const approved = await until(async () => {
      const row = (
        await storage.exec(
          "SELECT * FROM approvals WHERE release = ?",
          approvalBase.release,
        )
      )[0];
      return row?.dispatch_state === "dispatched" && row.check_run_dirty === 0
        ? row
        : undefined;
    }, "approved dispatch and success check run");
    assert.equal(approved.state, "approved");
    assert.equal(approved.dispatch_run_id, 9001);
    assert.equal(approved.decided_by_login, approvePressed.sender.login);
    assert.equal(approved.decided_by_id, approvePressed.sender.id);
    assert.equal(approved.check_run_id, 5002);

    assert.equal(upstream.state.dispatches.length, 1);
    assert.equal(upstream.state.dispatches[0].workflow, "promote.yml");
    assert.equal(upstream.state.dispatches[0].apiVersion, "2026-03-10");
    assert.equal(
      upstream.state.dispatches[0].body.ref,
      `refs/tags/${approvalBase.release}`,
    );
    assert.equal(upstream.state.dispatches[0].body.return_run_details, true);
    assert.equal(
      upstream.state.dispatches[0].body.inputs.commit,
      approvalBase.commit,
    );
    assert.equal(upstream.state.checkRuns[1].conclusion, "success");
    assert.deepEqual(upstream.state.checkRuns[1].actions, []);

    // 5. Duplicate delivery ID returns 202 with no new dispatch; superseded check_run.id is ignored (204).
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit(
            "check_run",
            {
              ...approvePressed,
              check_run: {
                ...approvePressed.check_run,
                id: waiting.check_run_id,
              },
            },
            approveDeliveryId,
          ),
        )
      ).status,
      202,
    );
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("check_run", {
            ...abandonPressed,
            check_run: {
              ...abandonPressed.check_run,
              id: waiting.check_run_id,
            },
          }),
        )
      ).status,
      204,
    );
    assert.equal(upstream.state.dispatches.length, 1);

    // Confirm getApproval RPC reflects final state cleanly.
    const record = await approvalsDo.getApproval(approvalBase.release);
    assert.equal(record.state, "approved");
    assert.equal(record.dispatchState, "dispatched");
  } catch (error) {
    harness.debug();
    throw error;
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("Worker approval preserves deployment inputs across persistence, replay and promotion", {
  timeout: 60_000,
}, async () => {
  const request = structuredClone(
    schema.$defs["approval-request"].examples.find(({ plan }) => plan.deploy),
  );
  const { plan, staged } = request;
  plan.environments.unshift("preview-east");
  plan.workflows["deployed:preview-east"] = "deploy-cloudflare-worker.yml";
  const archives = staged.targets["cloudflare-worker"].files;
  archives.splice(1, 0, {
    name: "cloudflare-worker-preview-east.tar.gz",
    sha256: "c".repeat(64),
  });

  const upstream = await startUpstreamMock();
  const harness = await startWorker(upstream.baseUrl);
  try {
    const worker = harness.getWorker("intentional-release");
    const env = await worker.getEnv();
    const approvals = env.REPOSITORY_APPROVALS.getByName(String(repositoryId));
    const installation = await worker.fetch(
      "/webhooks/github",
      webhookInit("installation", installed),
    );
    assert.equal(installation.status, 204);

    const ref = `refs/tags/${request.release}`;
    const token = await signOidc({
      ref,
      workflow_ref: `${fullName}/.github/workflows/release.yml@${ref}`,
      sha: request.commit,
    });
    const post = (body) =>
      worker.fetch("/v1/approvals", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

    const invalid = structuredClone(request);
    invalid.staged.targets["cloudflare-worker"].files.pop();
    const refusal = await post(invalid);
    assert.equal(refusal.status, 400);
    assert.equal((await refusal.json()).error, "invalid-message");
    assert.equal(await approvals.getApproval(request.release), undefined);
    assert.deepEqual(upstream.state.checkRuns, []);

    assert.equal((await post(request)).status, 202);
    const waiting = await until(async () => {
      const row = await approvals.getApproval(request.release);
      return row?.checkRunId && !row.checkRunDirty ? row : undefined;
    }, "deployment waiting check");
    assert.equal(waiting.state, "waiting");
    assert.deepEqual(JSON.parse(waiting.planJson), plan);
    assert.deepEqual(JSON.parse(waiting.stagedJson), staged);
    const [check] = upstream.state.checkRuns;
    assert.equal(check.conclusion, "action_required");
    assert.match(
      check.output.summary,
      /pre-production deployment verification/,
    );
    assert.match(check.output.summary, /actions\/runs\/19876549876/);
    assert.match(
      check.output.text,
      /Worker unit: service · Tag: service&#64;0&#46;3&#46;0/,
    );
    assert.match(
      check.output.text,
      /Verified environments: preview&#45;east, staging\n/,
    );
    assert.match(check.output.text, /Pending environment: production\n/);
    assert.match(
      check.output.text,
      /cloudflare&#45;worker&#45;production&#46;tar&#46;gz/,
    );
    assert.ok(check.output.text.includes(archives[0].sha256));

    const conflictCases = [
      (body) => body.plan.environments.splice(0, 2, "staging", "preview-east"),
      (body) => {
        body.plan.deploy.release_unit = "release-chain";
      },
      (body) => {
        body.staged.targets["cloudflare-worker"].files[0].sha256 = "f".repeat(
          64,
        );
      },
    ];
    for (const change of conflictCases) {
      const conflicting = structuredClone(request);
      change(conflicting);
      const response = await post(conflicting);
      assert.equal(response.status, 409);
      assert.equal((await response.json()).error, "approval-conflict");
    }

    const approval = await worker.fetch(
      "/webhooks/github",
      webhookInit("check_run", {
        ...approvePressed,
        check_run: { ...approvePressed.check_run, id: waiting.checkRunId },
      }),
    );
    assert.equal(approval.status, 202);
    await until(async () => {
      const row = await approvals.getApproval(request.release);
      return row?.dispatchState === "dispatched" && !row.checkRunDirty;
    }, "Worker promotion dispatch");
    assert.equal(upstream.state.dispatches.length, 1);
    const [dispatch] = upstream.state.dispatches;
    assert.equal(dispatch.workflow, "promote.yml");
    assert.equal(dispatch.body.ref, ref);
    assert.deepEqual(dispatch.body.inputs, {
      release: request.release,
      plan: waiting.planJson,
      commit: request.commit,
      staged: waiting.stagedJson,
    });

    const replay = structuredClone(request);
    replay.plan.deploy.config = "ignored";
    assert.equal((await post(replay)).status, 202);
    const approved = await approvals.getApproval(request.release);
    assert.equal(approved.state, "approved");
    assert.equal(approved.dispatchState, "dispatched");
    assert.equal(upstream.state.dispatches.length, 1);
  } catch (error) {
    harness.debug();
    throw error;
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("interrupted sending recovery transitions to unconfirmed without auto-retry, and human Retry dispatch succeeds", {
  timeout: 60_000,
}, async () => {
  const upstream = await startUpstreamMock();
  const harness = await startWorker(upstream.baseUrl);
  try {
    const worker = harness.getWorker("intentional-release");
    const env = await worker.getEnv();
    const approvalsDo = env.REPOSITORY_APPROVALS.getByName(
      String(repositoryId),
    );
    const storage = await worker.getDurableObjectStorage(
      "REPOSITORY_APPROVALS",
      { name: String(repositoryId) },
    );

    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("installation", installed),
        )
      ).status,
      204,
    );
    assert.equal(
      (
        await worker.fetch("/v1/approvals", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${await signOidc()}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(approvalBase),
        })
      ).status,
      202,
    );
    await until(async () => {
      const row = (
        await storage.exec(
          "SELECT check_run_id, check_run_dirty FROM approvals WHERE release = ?",
          approvalBase.release,
        )
      )[0];
      return row?.check_run_id && row.check_run_dirty === 0 ? row : undefined;
    }, "initial waiting check run");

    // Simulate an isolate evicted immediately after persisting `dispatch_state = 'sending'`.
    await storage.exec(
      `UPDATE approvals
       SET state = 'approved',
           dispatch_state = 'sending',
           decided_by_login = 'octo-maintainer',
           decided_by_id = 2036040,
           decided_at = '2026-12-20T18:10:00Z',
           check_run_dirty = 0
       WHERE release = ?`,
      approvalBase.release,
    );

    await approvalsDo.triggerAlarmNow();

    const recovered = (
      await storage.exec(
        "SELECT * FROM approvals WHERE release = ?",
        approvalBase.release,
      )
    )[0];
    assert.equal(recovered.dispatch_state, "unconfirmed");
    assert.equal(recovered.check_run_dirty, 0);
    assert.equal(
      upstream.state.dispatches.length,
      0,
      "must NOT auto-retry an interrupted sending dispatch",
    );
    const failureCheck = upstream.state.checkRuns.at(-1);
    assert.equal(failureCheck.conclusion, "failure");
    assert.deepEqual(
      failureCheck.actions.map((a) => a.identifier),
      ["retry", "abandon"],
    );

    // Human presses Retry dispatch on the new failure check run -> dispatches promote.yml once.
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("check_run", {
            ...retryPressed,
            check_run: {
              ...retryPressed.check_run,
              id: recovered.check_run_id,
            },
          }),
        )
      ).status,
      202,
    );

    const retried = await until(async () => {
      const row = (
        await storage.exec(
          "SELECT * FROM approvals WHERE release = ?",
          approvalBase.release,
        )
      )[0];
      return row?.dispatch_state === "dispatched" && row.check_run_dirty === 0
        ? row
        : undefined;
    }, "retry dispatch to succeed");
    assert.equal(retried.dispatch_run_id, 9001);
    assert.equal(upstream.state.dispatches.length, 1);
    assert.equal(upstream.state.checkRuns.at(-1).conclusion, "success");
  } catch (error) {
    harness.debug();
    throw error;
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("dispatch 5xx/timeout transitions to unconfirmed without retry, 4xx transitions to failed, and 429 retries with Retry-After", {
  timeout: 60_000,
}, async () => {
  const upstream = await startUpstreamMock();
  const harness = await startWorker(upstream.baseUrl);
  try {
    const worker = harness.getWorker("intentional-release");
    const storage = await worker.getDurableObjectStorage(
      "REPOSITORY_APPROVALS",
      { name: String(repositoryId) },
    );
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("installation", installed),
        )
      ).status,
      204,
    );

    const requestRelease = async (tag, sha) => {
      const body = structuredClone(approvalBase);
      body.release = tag;
      body.commit = sha;
      body.plan.units[0].tag = tag;
      const token = await signOidc({
        workflow_ref: `${fullName}/.github/workflows/release.yml@refs/tags/${tag}`,
        ref: `refs/tags/${tag}`,
        sha,
      });
      assert.equal(
        (
          await worker.fetch("/v1/approvals", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          })
        ).status,
        202,
      );
      return until(async () => {
        const row = (
          await storage.exec("SELECT * FROM approvals WHERE release = ?", tag)
        )[0];
        return row?.check_run_id && row.check_run_dirty === 0 ? row : undefined;
      }, `waiting check run for ${tag}`);
    };

    // Case A: HTTP 502 -> unconfirmed (no auto-retry).
    const row502 = await requestRelease("0.6.1", "1".repeat(40));
    upstream.state.dispatchResponder = async () => ({
      status: 502,
      body: { message: "Bad Gateway" },
    });
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("check_run", {
            ...approvePressed,
            check_run: { ...approvePressed.check_run, id: row502.check_run_id },
          }),
        )
      ).status,
      202,
    );
    const after502 = await until(async () => {
      const row = (
        await storage.exec("SELECT * FROM approvals WHERE release = ?", "0.6.1")
      )[0];
      return row?.dispatch_state === "unconfirmed" && row.check_run_dirty === 0
        ? row
        : undefined;
    }, "0.6.1 unconfirmed after 502");
    assert.equal(after502.dispatch_attempts, 1);

    // Case B: HTTP 404 -> failed immediately (no retry), then Abandon button dispatches abandon.yml on default branch.
    const row404 = await requestRelease("0.6.2", "2".repeat(40));
    upstream.state.dispatchResponder = async () => ({
      status: 404,
      body: { message: "Workflow promote.yml not found" },
    });
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("check_run", {
            ...approvePressed,
            check_run: { ...approvePressed.check_run, id: row404.check_run_id },
          }),
        )
      ).status,
      202,
    );
    const after404 = await until(async () => {
      const row = (
        await storage.exec("SELECT * FROM approvals WHERE release = ?", "0.6.2")
      )[0];
      return row?.dispatch_state === "failed" && row.check_run_dirty === 0
        ? row
        : undefined;
    }, "0.6.2 failed after 404");
    assert.match(after404.dispatch_error, /404/);

    upstream.state.dispatchResponder = null;
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("check_run", {
            ...abandonPressed,
            check_run: {
              ...abandonPressed.check_run,
              id: after404.check_run_id,
            },
          }),
        )
      ).status,
      202,
    );
    const afterAbandon = await until(async () => {
      const row = (
        await storage.exec("SELECT * FROM approvals WHERE release = ?", "0.6.2")
      )[0];
      return row?.state === "abandoned" &&
        row.dispatch_state === "dispatched" &&
        row.check_run_dirty === 0
        ? row
        : undefined;
    }, "0.6.2 abandoned via button");
    assert.equal(afterAbandon.state, "abandoned");
    const lastDispatch = upstream.state.dispatches.at(-1);
    assert.equal(lastDispatch.workflow, "abandon.yml");
    assert.equal(lastDispatch.body.ref, "refs/heads/main");
    assert.deepEqual(lastDispatch.body.inputs, { release: "0.6.2" });
    assert.equal(upstream.state.checkRuns.at(-1).conclusion, "neutral");

    // Case C: HTTP 429 with Retry-After: 1 replaces the obsolete action_required check
    // with a neutral scheduled-retry check (no buttons), then retries and publishes success.
    const row429 = await requestRelease("0.6.3", "3".repeat(40));
    const checksBefore429 = upstream.state.checkRuns.length;
    let rateLimitedOnce = false;
    upstream.state.dispatchResponder = async () => {
      if (!rateLimitedOnce) {
        rateLimitedOnce = true;
        return {
          status: 429,
          body: { message: "API rate limit exceeded" },
          headers: { "retry-after": "1" },
        };
      }
      return null;
    };
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("check_run", {
            ...approvePressed,
            check_run: { ...approvePressed.check_run, id: row429.check_run_id },
          }),
        )
      ).status,
      202,
    );
    const deferredCheck = await until(async () => {
      const created = upstream.state.checkRuns.slice(checksBefore429);
      return created.find(
        (check) =>
          check.conclusion === "neutral" &&
          check.output.title === "Promotion dispatch scheduled",
      );
    }, "0.6.3 neutral scheduled-retry check run after 429");
    assert.deepEqual(
      deferredCheck.actions,
      [],
      "deferred dispatch check must not offer approve/abandon buttons",
    );

    const after429 = await until(async () => {
      const row = (
        await storage.exec("SELECT * FROM approvals WHERE release = ?", "0.6.3")
      )[0];
      return row?.dispatch_state === "dispatched" && row.check_run_dirty === 0
        ? row
        : undefined;
    }, "0.6.3 dispatched after 429 backoff");
    assert.equal(after429.dispatch_attempts, 2);
    assert.equal(upstream.state.checkRuns.at(-1).conclusion, "success");

    // Case C2: HTTP 429 with Retry-After: 1800 schedules next_attempt_at at least 1,800s out
    // (never clamped to 900s) and replaces the action_required check run immediately.
    const rowRetryAfter1800 = await requestRelease("0.6.9", "9".repeat(40));
    const before1800 = Date.now();
    upstream.state.dispatchResponder = async () => ({
      status: 429,
      body: { message: "API rate limit exceeded" },
      headers: { "retry-after": "1800" },
    });
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("check_run", {
            ...approvePressed,
            check_run: {
              ...approvePressed.check_run,
              id: rowRetryAfter1800.check_run_id,
            },
          }),
        )
      ).status,
      202,
    );
    const deferred1800 = await until(async () => {
      const row = (
        await storage.exec("SELECT * FROM approvals WHERE release = ?", "0.6.9")
      )[0];
      return row?.dispatch_state === "pending" &&
        row.dispatch_attempts === 1 &&
        row.check_run_dirty === 0
        ? row
        : undefined;
    }, "0.6.9 deferred with Retry-After: 1800 and updated check run");
    assert.ok(
      deferred1800.next_attempt_at >= before1800 + 1_799_000,
      `expected next_attempt_at >= ${before1800 + 1_799_000}, got ${deferred1800.next_attempt_at}`,
    );
    assert.notEqual(deferred1800.check_run_id, rowRetryAfter1800.check_run_id);
    assert.equal(upstream.state.checkRuns.at(-1).conclusion, "neutral");
    assert.deepEqual(upstream.state.checkRuns.at(-1).actions, []);

    // Case C3: Explicit HTTP 408 from GitHub is classified as a 4xx refusal (failed),
    // not unconfirmed.
    const row408 = await requestRelease("0.6.10", "a".repeat(40));
    upstream.state.dispatchResponder = async () => ({
      status: 408,
      body: { message: "Request Timeout" },
    });
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("check_run", {
            ...approvePressed,
            check_run: { ...approvePressed.check_run, id: row408.check_run_id },
          }),
        )
      ).status,
      202,
    );
    const after408 = await until(async () => {
      const row = (
        await storage.exec(
          "SELECT * FROM approvals WHERE release = ?",
          "0.6.10",
        )
      )[0];
      return row?.dispatch_state === "failed" && row.check_run_dirty === 0
        ? row
        : undefined;
    }, "0.6.10 failed after explicit HTTP 408");
    assert.equal(after408.dispatch_attempts, 1);
    assert.match(after408.dispatch_error, /408/);

    // Case D: network error and timeout both transition to unconfirmed without auto-retry.
    const rowTimeout = await requestRelease("0.6.4", "4".repeat(40));
    upstream.state.dispatchResponder = async () => ({
      status: 200,
      body: {},
      headers: { "x-test-timeout-error": "1" },
    });
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("check_run", {
            ...approvePressed,
            check_run: {
              ...approvePressed.check_run,
              id: rowTimeout.check_run_id,
            },
          }),
        )
      ).status,
      202,
    );
    const afterTimeout = await until(async () => {
      const row = (
        await storage.exec("SELECT * FROM approvals WHERE release = ?", "0.6.4")
      )[0];
      return row?.dispatch_state === "unconfirmed" && row.check_run_dirty === 0
        ? row
        : undefined;
    }, "0.6.4 unconfirmed after timeout");
    assert.equal(afterTimeout.dispatch_attempts, 1);

    const rowNetwork = await requestRelease("0.6.5", "5".repeat(40));
    upstream.state.dispatchResponder = async () => ({
      status: 200,
      body: {},
      headers: { "x-test-network-error": "1" },
    });
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("check_run", {
            ...approvePressed,
            check_run: {
              ...approvePressed.check_run,
              id: rowNetwork.check_run_id,
            },
          }),
        )
      ).status,
      202,
    );
    const afterNetwork = await until(async () => {
      const row = (
        await storage.exec("SELECT * FROM approvals WHERE release = ?", "0.6.5")
      )[0];
      return row?.dispatch_state === "unconfirmed" && row.check_run_dirty === 0
        ? row
        : undefined;
    }, "0.6.5 unconfirmed after network error");
    assert.equal(afterNetwork.dispatch_attempts, 1);

    // Case E: failed abandon.yml dispatch recovers via manual POST /v1/approvals/abandon.
    const rowAbandonFail = await requestRelease("0.6.6", "6".repeat(40));
    upstream.state.dispatchResponder = async () => ({
      status: 404,
      body: { message: "abandon.yml not found" },
    });
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("check_run", {
            ...abandonPressed,
            check_run: {
              ...abandonPressed.check_run,
              id: rowAbandonFail.check_run_id,
            },
          }),
        )
      ).status,
      202,
    );
    const failedAbandon = await until(async () => {
      const row = (
        await storage.exec("SELECT * FROM approvals WHERE release = ?", "0.6.6")
      )[0];
      return row?.state === "abandoned" &&
        row.dispatch_state === "failed" &&
        row.check_run_dirty === 0
        ? row
        : undefined;
    }, "0.6.6 abandon dispatch failed");
    assert.equal(failedAbandon.state, "abandoned");
    assert.deepEqual(
      upstream.state.checkRuns.at(-1).actions.map((a) => a.identifier),
      ["retry"],
    );

    const abandonToken = await signOidc({
      workflow_ref: `${fullName}/.github/workflows/abandon.yml@refs/heads/main`,
      ref: "refs/heads/main",
      sha: "8".repeat(40),
      actor: "manual-maintainer",
    });
    assert.equal(
      (
        await worker.fetch("/v1/approvals/abandon", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${abandonToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            release: "0.6.6",
            commit: "6".repeat(40),
          }),
        })
      ).status,
      202,
    );
    const settledAbandon = await until(async () => {
      const row = (
        await storage.exec("SELECT * FROM approvals WHERE release = ?", "0.6.6")
      )[0];
      return row?.dispatch_state === "dispatched" && row.check_run_dirty === 0
        ? row
        : undefined;
    }, "0.6.6 settled by manual abandon");
    assert.equal(settledAbandon.state, "abandoned");
    assert.equal(upstream.state.checkRuns.at(-1).conclusion, "neutral");

    // Case F: check run creation transient 429 retries and eventually publishes.
    let checkRunRateLimitedOnce = false;
    upstream.state.checkRunResponder = async () => {
      if (!checkRunRateLimitedOnce) {
        checkRunRateLimitedOnce = true;
        return {
          status: 429,
          body: { message: "secondary rate limit" },
          headers: { "retry-after": "1" },
        };
      }
      return null;
    };
    const rowCheckRetry = await requestRelease("0.6.7", "7".repeat(40));
    assert.equal(rowCheckRetry.check_run_dirty, 0);
    assert.ok(rowCheckRetry.check_run_id > 0);
    upstream.state.checkRunResponder = null;

    // Case G: dispatch 429 exhausting 5 attempts transitions to failed.
    const rowExhaust = await requestRelease("0.6.8", "8".repeat(40));
    upstream.state.dispatchResponder = async () => ({
      status: 429,
      body: { message: "rate limit" },
      headers: { "retry-after": "1" },
    });
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("check_run", {
            ...approvePressed,
            check_run: {
              ...approvePressed.check_run,
              id: rowExhaust.check_run_id,
            },
          }),
        )
      ).status,
      202,
    );
    const exhausted = await until(async () => {
      const row = (
        await storage.exec("SELECT * FROM approvals WHERE release = ?", "0.6.8")
      )[0];
      return row?.dispatch_state === "failed" && row.check_run_dirty === 0
        ? row
        : undefined;
    }, "0.6.8 failed after 5 rate-limited attempts");
    assert.equal(exhausted.dispatch_attempts, 5);
  } catch (error) {
    harness.debug();
    throw error;
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("multi-unit secondary-tag abandonment via POST /v1/approvals/abandon matches by sha = commit and replaces waiting check run with neutral", {
  timeout: 60_000,
}, async () => {
  const upstream = await startUpstreamMock();
  const harness = await startWorker(upstream.baseUrl);
  try {
    const worker = harness.getWorker("intentional-release");
    const storage = await worker.getDurableObjectStorage(
      "REPOSITORY_APPROVALS",
      { name: String(repositoryId) },
    );
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("installation", installed),
        )
      ).status,
      204,
    );

    const multiUnit = structuredClone(approvalBase);
    multiUnit.release = "app@0.6.0";
    multiUnit.plan.units = [
      { id: "truename", version: "0.6.0", tag: "app@0.6.0" },
      { id: "docs", version: "0.2.0", tag: "docs@0.2.0" },
    ];
    const token = await signOidc({
      workflow_ref: `${fullName}/.github/workflows/release.yml@refs/tags/app@0.6.0`,
      ref: "refs/tags/app@0.6.0",
    });
    assert.equal(
      (
        await worker.fetch("/v1/approvals", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(multiUnit),
        })
      ).status,
      202,
    );
    await until(async () => {
      const row = (
        await storage.exec(
          "SELECT check_run_id, check_run_dirty FROM approvals WHERE release = ?",
          "app@0.6.0",
        )
      )[0];
      return row?.check_run_id && row.check_run_dirty === 0 ? row : undefined;
    }, "multi-unit waiting check run");

    // Manual abandon.yml runs on default branch with the SECONDARY tag `docs@0.2.0`
    // and the shared commit SHA.
    const abandonToken = await signOidc({
      workflow_ref: `${fullName}/.github/workflows/abandon.yml@refs/heads/main`,
      ref: "refs/heads/main",
      sha: "9".repeat(40),
      actor: "manual-maintainer",
    });
    const abandonRes = await worker.fetch("/v1/approvals/abandon", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${abandonToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        release: "docs@0.2.0",
        commit: multiUnit.commit,
      }),
    });
    assert.equal(abandonRes.status, 202);

    const abandoned = await until(async () => {
      const row = (
        await storage.exec(
          "SELECT * FROM approvals WHERE release = ?",
          "app@0.6.0",
        )
      )[0];
      return row?.state === "abandoned" && row.check_run_dirty === 0
        ? row
        : undefined;
    }, "multi-unit approval abandoned by secondary tag");
    assert.equal(abandoned.dispatch_state, "dispatched");
    assert.equal(abandoned.decided_by_login, "manual-maintainer");
    assert.equal(upstream.state.dispatches.length, 0);
    const neutralCheck = upstream.state.checkRuns.at(-1);
    assert.equal(neutralCheck.conclusion, "neutral");
    assert.deepEqual(neutralCheck.actions, []);

    // Abandoning an unknown release/commit still returns 202 cleanly.
    const unknownAbandon = await worker.fetch("/v1/approvals/abandon", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${abandonToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        release: "unknown@0.1.0",
        commit: "0".repeat(40),
      }),
    });
    assert.equal(unknownAbandon.status, 202);
  } catch (error) {
    harness.debug();
    throw error;
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("installation registration, allowlist enforcement, repository removals, and uninstall tombstones persist in SQLite", {
  timeout: 60_000,
}, async () => {
  const upstream = await startUpstreamMock();
  const harness = await startWorker(upstream.baseUrl, String(ownerId));
  try {
    const worker = harness.getWorker("intentional-release");
    const env = await worker.getEnv();
    const registrations = env.REPOSITORY_REGISTRATIONS.getByName("github");
    const firstId = repositoryId;
    const secondId = repositoriesAdded.repositories_added[0].id;

    const readReg = async (id) => {
      const row = await registrations.getRegistration(id);
      if (!row) return undefined;
      return {
        installationId: await row.installationId,
        repositoryId: await row.repositoryId,
        repositoryOwnerId: await row.repositoryOwnerId,
      };
    };

    // Unallowed owner installation is refused and writes nothing.
    const unallowedInstall = {
      ...installed,
      installation: { id: 777777, account: { id: 999999 } },
      repositories: [{ id: 888888, full_name: "Other/Repo" }],
    };
    const deniedRes = await worker.fetch(
      "/webhooks/github",
      webhookInit("installation", unallowedInstall),
    );
    assert.equal(deniedRes.status, 403);
    assert.equal((await deniedRes.json()).error, "account-not-allowed");
    assert.equal(await readReg(888888), undefined);

    // Allowed owner installation + add + remove + duplicate delivery.
    const createdInit = webhookInit("installation", installed);
    const addedInit = webhookInit(
      "installation_repositories",
      repositoriesAdded,
    );
    assert.equal(
      (await worker.fetch("/webhooks/github", createdInit)).status,
      204,
    );
    assert.deepEqual(await readReg(firstId), {
      installationId,
      repositoryId: firstId,
      repositoryOwnerId: ownerId,
    });
    assert.equal(
      (await worker.fetch("/webhooks/github", addedInit)).status,
      204,
    );
    assert.equal((await readReg(secondId)).repositoryId, secondId);
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("installation_repositories", repositoriesRemoved),
        )
      ).status,
      204,
    );
    assert.equal(await readReg(secondId), undefined);

    // Replaying the earlier `added` delivery ID is a no-op.
    assert.equal(
      (await worker.fetch("/webhooks/github", addedInit)).status,
      204,
    );
    assert.equal(await readReg(secondId), undefined);

    // Uninstall records tombstone so late deliveries for that installation ID cannot restore it.
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("installation", uninstalled),
        )
      ).status,
      204,
    );
    assert.equal(await readReg(firstId), undefined);
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("installation", installed),
        )
      ).status,
      204,
    );
    assert.equal(await readReg(firstId), undefined);

    // Reinstalling with a new installation ID succeeds, and an old uninstall cannot remove it.
    const reinstalled = {
      ...installed,
      installation: { ...installed.installation, id: 42 },
    };
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("installation", reinstalled),
        )
      ).status,
      204,
    );
    assert.equal((await readReg(firstId)).installationId, 42);
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("installation", uninstalled),
        )
      ).status,
      204,
    );
    assert.equal((await readReg(firstId)).installationId, 42);
  } catch (error) {
    harness.debug();
    throw error;
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("waiting approval exposes release notes in check run and sends one webhook notification without duplicating on replay", async () => {
  const upstream = await startUpstreamMock();
  const harness = await startWorker(upstream.baseUrl, String(ownerId), {
    APPROVAL_NOTIFICATION_WEBHOOK_URL: "https://notify.example.test/notify",
  });

  try {
    const worker = harness.getWorker("intentional-release");
    const env = await worker.getEnv();
    const approvals = env.REPOSITORY_APPROVALS.getByName(String(repositoryId));
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("installation", installed),
        )
      ).status,
      204,
    );

    const draftReleaseUrl = `https://github.com/${fullName}/releases/tag/untagged-feedface`;
    const releaseNotes = "### Added\n\n- Approver notifications on pause.";
    const requestPayload = {
      ...approvalBase,
      draft_release_url: draftReleaseUrl,
      release_notes: releaseNotes,
    };
    const token = await signOidc();
    const res = await worker.fetch("/v1/approvals", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(requestPayload),
    });
    assert.equal(res.status, 202);

    await until(
      () =>
        upstream.state.checkRuns.length === 1 &&
        upstream.state.notifications.length === 1,
      "waiting check run and approval notification",
    );

    const checkRun = upstream.state.checkRuns[0];
    assert.equal(checkRun.conclusion, "action_required");
    assert.match(checkRun.output.summary, /draft release/);
    assert.match(checkRun.output.text, /### Release notes/);
    assert.match(checkRun.output.text, /Approver notifications on pause\./);
    assert.ok(checkRun.output.text.includes(draftReleaseUrl));

    const notification = upstream.state.notifications[0];
    assert.equal(notification.event, "approval.waiting");
    assert.equal(notification.repository, fullName);
    assert.equal(notification.release, approvalBase.release);
    assert.equal(
      notification.check_run_url,
      `https://github.com/${fullName}/runs/5001`,
    );
    assert.equal(notification.draft_release_url, draftReleaseUrl);
    assert.match(notification.release_notes_summary, /Approver notifications/);
    assert.equal(notification.content, notification.text);

    // Replaying POST /v1/approvals does not send a second notification.
    const replay = await worker.fetch("/v1/approvals", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(requestPayload),
    });
    assert.equal(replay.status, 202);
    await approvals.triggerAlarmNow();
    assert.equal(upstream.state.notifications.length, 1);
    const record = await approvals.getApproval(approvalBase.release);
    assert.equal(record.notificationState, "sent");
    assert.ok(record.notifiedAt);
  } catch (error) {
    harness.debug();
    throw error;
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("transient webhook failure retries without blocking approval and cancels if approved before retry", async () => {
  const upstream = await startUpstreamMock();
  upstream.state.notificationResponder = () => ({
    status: 503,
    body: { message: "unavailable" },
    headers: { "retry-after": "60" },
  });
  const harness = await startWorker(upstream.baseUrl, String(ownerId), {
    APPROVAL_NOTIFICATION_WEBHOOK_URL: "https://notify.example.test/notify",
  });

  try {
    const worker = harness.getWorker("intentional-release");
    const env = await worker.getEnv();
    const approvals = env.REPOSITORY_APPROVALS.getByName(String(repositoryId));
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("installation", installed),
        )
      ).status,
      204,
    );

    const token = await signOidc();
    const res = await worker.fetch("/v1/approvals", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(approvalBase),
    });
    assert.equal(res.status, 202);

    await until(
      () =>
        upstream.state.checkRuns.length === 1 &&
        upstream.state.notifications.length === 1,
      "check run creation and first failed notification attempt",
    );

    const waitingRecord = await approvals.getApproval(approvalBase.release);
    assert.equal(waitingRecord.notificationState, "pending");
    assert.equal(waitingRecord.notifiedAt, null);

    // Approving cancels the pending notification and dispatches promotion normally.
    const approvePayload = {
      ...approvePressed,
      check_run: { ...approvePressed.check_run, id: 5001 },
    };
    const pressRes = await worker.fetch(
      "/webhooks/github",
      webhookInit("check_run", approvePayload),
    );
    assert.equal(pressRes.status, 202);

    await until(
      () =>
        upstream.state.dispatches.length === 1 &&
        upstream.state.checkRuns.length === 2,
      "promotion dispatch and success check run",
    );
    const approvedRecord = await approvals.getApproval(approvalBase.release);
    assert.equal(approvedRecord.state, "approved");
    assert.equal(approvedRecord.notificationState, "none");
    assert.equal(upstream.state.notifications.length, 1);
  } catch (error) {
    harness.debug();
    throw error;
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("stalled notification POST does not block approval webhook or promotion dispatch", async () => {
  const upstream = await startUpstreamMock();
  let releaseNotify;
  const notifyGate = new Promise((resolve) => {
    releaseNotify = resolve;
  });
  upstream.state.notificationResponder = async () => {
    await notifyGate;
    return { status: 204, body: {} };
  };
  const harness = await startWorker(upstream.baseUrl, String(ownerId), {
    APPROVAL_NOTIFICATION_WEBHOOK_URL: "https://notify.example.test/notify",
  });

  try {
    const worker = harness.getWorker("intentional-release");
    const env = await worker.getEnv();
    const approvals = env.REPOSITORY_APPROVALS.getByName(String(repositoryId));
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("installation", installed),
        )
      ).status,
      204,
    );

    const token = await signOidc();
    const res = await worker.fetch("/v1/approvals", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(approvalBase),
    });
    assert.equal(res.status, 202);

    // Wait until the waiting check run is live and the notification POST is actively in flight.
    await until(
      () =>
        upstream.state.checkRuns.length === 1 &&
        upstream.state.notifications.length === 1,
      "check run creation and in-flight notification POST",
    );

    // Approve while /notify is still stalled open; webhook must reply fast and promotion must dispatch.
    const started = Date.now();
    const approvePayload = {
      ...approvePressed,
      check_run: { ...approvePressed.check_run, id: 5001 },
    };
    const pressRes = await worker.fetch(
      "/webhooks/github",
      webhookInit("check_run", approvePayload),
    );
    const elapsedMs = Date.now() - started;
    assert.equal(pressRes.status, 202);
    assert.ok(
      elapsedMs < 2_000,
      `expected approval webhook to reply immediately while notification is stalled, took ${elapsedMs}ms`,
    );

    await until(
      () =>
        upstream.state.dispatches.length === 1 &&
        upstream.state.checkRuns.length === 2,
      "promotion dispatch and success check run while notification is still in flight",
      3_000,
    );
    const dispatchElapsedMs = Date.now() - started;
    assert.ok(
      dispatchElapsedMs < 3_000,
      `expected promotion and success check run while /notify is still stalled, took ${dispatchElapsedMs}ms`,
    );

    // Release the stalled notification response and verify it does not overwrite approved state.
    releaseNotify();
    await setTimeout(100);
    const approvedRecord = await approvals.getApproval(approvalBase.release);
    assert.equal(approvedRecord.state, "approved");
    assert.equal(approvedRecord.dispatchState, "dispatched");
    assert.equal(approvedRecord.notificationState, "none");
  } catch (error) {
    releaseNotify?.();
    harness.debug();
    throw error;
  } finally {
    releaseNotify?.();
    await harness.close();
    await upstream.close();
  }
});

test("transient 503 notification arms its retry alarm and delivers automatically on retry", async () => {
  const upstream = await startUpstreamMock();
  let attempts = 0;
  upstream.state.notificationResponder = () => {
    attempts += 1;
    if (attempts === 1) {
      return {
        status: 503,
        body: { message: "temporarily unavailable" },
        headers: { "retry-after": "1" },
      };
    }
    return { status: 204, body: {} };
  };
  const harness = await startWorker(upstream.baseUrl, String(ownerId), {
    APPROVAL_NOTIFICATION_WEBHOOK_URL: "https://notify.example.test/notify",
  });

  try {
    const worker = harness.getWorker("intentional-release");
    const env = await worker.getEnv();
    const approvals = env.REPOSITORY_APPROVALS.getByName(String(repositoryId));
    assert.equal(
      (
        await worker.fetch(
          "/webhooks/github",
          webhookInit("installation", installed),
        )
      ).status,
      204,
    );

    const token = await signOidc();
    const res = await worker.fetch("/v1/approvals", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(approvalBase),
    });
    assert.equal(res.status, 202);

    // Without any external wake-up, the retry alarm must fire after Retry-After: 1s
    // and deliver the second notification POST.
    await until(
      () => upstream.state.notifications.length === 2,
      "automatic retry alarm to deliver second notification POST",
      6_000,
    );
    await until(async () => {
      const record = await approvals.getApproval(approvalBase.release);
      return record?.notificationState === "sent" && record.notifiedAt;
    }, "notification state to transition to sent after retry");
  } catch (error) {
    harness.debug();
    throw error;
  } finally {
    await harness.close();
    await upstream.close();
  }
});

const collector = {
  OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example.test/v1/traces",
  OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20collector%2Dtoken",
};

// A Worker with a registered repository, a mock of what it calls, and the
// spans it exported so far, each with its attributes as an object.
async function startTraced(t, extraSecrets = collector) {
  const upstream = await startUpstreamMock();
  const harness = await startWorker(
    upstream.baseUrl,
    String(ownerId),
    extraSecrets,
  );
  t.after(async () => {
    await harness.close();
    await upstream.close();
  });
  const worker = harness.getWorker("intentional-release");
  const storage = await worker.getDurableObjectStorage("REPOSITORY_APPROVALS", {
    name: String(repositoryId),
  });
  const post = async (path, body, { claims, traceparent, token } = {}) =>
    worker.fetch(path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token ?? (await signOidc(claims))}`,
        "Content-Type": "application/json",
        ...(traceparent && { traceparent }),
      },
      body: JSON.stringify(body),
    });
  const installation = await worker.fetch(
    "/webhooks/github",
    webhookInit("installation", installed),
  );
  assert.equal(installation.status, 204);
  return {
    worker,
    post,
    upstream,
    spans: () =>
      upstream.state.exports.flatMap(({ body }) =>
        body.resourceSpans[0].scopeSpans[0].spans.map((span) => ({
          ...span,
          attributes: Object.fromEntries(
            span.attributes.map(({ key, value }) => [
              key,
              Object.values(value)[0],
            ]),
          ),
        })),
      ),
    // Makes a row what the service stored before it traced.
    forgetTrace: (release = approvalBase.release) =>
      storage.exec(
        "UPDATE approvals SET traceparent = NULL WHERE release = ?",
        release,
      ),
    row: async (release = approvalBase.release) =>
      (
        await storage.exec("SELECT * FROM approvals WHERE release = ?", release)
      )[0],
  };
}
const named = (spans, name) => spans.filter((span) => span.name === name);
const canonicalTrace = (release, commit = approvalBase.commit) =>
  createHash("sha256")
    .update(`intentional-release:trace:v1:${repositoryId}:${commit}:${release}`)
    .digest("hex")
    .slice(0, 32);

test("traces an approval from the job that asked to the promotion, without a secret in any span", {
  timeout: 60_000,
}, async (t) => {
  const { worker, post, upstream, spans, row } = await startTraced(t);
  const trace = canonicalTrace(approvalBase.release);
  const job = "a1".repeat(8);
  const notes = "Release notes that stay out of the trace.";
  const response = await post(
    "/v1/approvals",
    { ...approvalBase, release_notes: notes },
    { traceparent: `00-${trace}-${job}-01` },
  );
  assert.equal(response.status, 202);
  const waiting = await until(async () => {
    const found = await row();
    return found?.check_run_id && found.check_run_dirty === 0 && found;
  }, "waiting check run");
  assert.equal(waiting.traceparent, `00-${trace}-${job}-01`);

  const [request] = await until(() => {
    const found = named(spans(), "http.server POST /v1/approvals");
    return found.length > 0 && found;
  }, "the request's span");
  assert.equal(request.traceId, trace);
  assert.equal(request.parentSpanId, job);
  assert.equal(request.kind, 2);
  assert.deepEqual(request.attributes, {
    "repository.id": String(repositoryId),
    "repository.full_name": fullName,
    "release.tag": approvalBase.release,
    "release.commit": approvalBase.commit,
    "http.response.status_code": "202",
  });
  assert.deepEqual(
    spans()
      .filter(({ parentSpanId }) => parentSpanId === request.spanId)
      .map(({ name }) => name),
    [
      "oidc.verify",
      "allowlist.check",
      "registration.lookup",
      "payload.validate",
      "github.get_repository",
      "do.request_approval",
    ],
  );

  const approved = await worker.fetch(
    "/webhooks/github",
    webhookInit("check_run", {
      ...approvePressed,
      check_run: { ...approvePressed.check_run, id: waiting.check_run_id },
    }),
  );
  assert.equal(approved.status, 202);
  const all = await until(() => {
    const found = spans();
    return (
      named(found, "github.workflow_dispatch").length > 0 &&
      named(found, "http.server POST /webhooks/github").length > 0 &&
      named(found, "approval.wait").length > 0 &&
      found
    );
  }, "the promotion's spans");

  const [wait] = named(all, "approval.wait");
  const decided = await row();
  assert.equal(wait.traceId, trace);
  assert.equal(wait.parentSpanId, job);
  assert.equal(
    wait.startTimeUnixNano,
    `${Date.parse(waiting.requested_at)}000000`,
  );
  assert.equal(wait.endTimeUnixNano, `${Date.parse(decided.decided_at)}000000`);
  assert.equal(wait.attributes["approval.state"], "approved");

  // GitHub's delivery has a trace of its own, which links to the release's.
  const [webhook] = named(all, "http.server POST /webhooks/github");
  assert.notEqual(webhook.traceId, trace);
  assert.deepEqual(webhook.links, [{ traceId: trace, spanId: job }]);
  assert.deepEqual(
    all
      .filter(({ parentSpanId }) => parentSpanId === webhook.spanId)
      .map(({ name }) => name),
    ["webhook.verify_hmac", "webhook.check_permission", "do.handle_action"],
  );

  const [dispatch] = named(all, "github.workflow_dispatch");
  const alarm = all.find(({ spanId }) => spanId === dispatch.parentSpanId);
  assert.equal(alarm.name, "do.alarm");
  assert.equal(alarm.parentSpanId, job);
  assert.equal(dispatch.traceId, trace);
  assert.equal(dispatch.attributes["dispatch.state"], "dispatched");
  assert.equal(dispatch.status.code, 0);
  assert.ok(
    named(all, "github.create_check_run").every(
      (span) => span.traceId === trace && span.status.code === 0,
    ),
  );
  assert.equal(new Set(all.map(({ spanId }) => spanId)).size, all.length);

  // The dispatch's inputs are the contract's, with nothing of the trace.
  assert.deepEqual(Object.keys(upstream.state.dispatches[0].body.inputs), [
    "release",
    "plan",
    "commit",
    "staged",
  ]);
  const known = new Set([
    "repository.id",
    "repository.full_name",
    "release.tag",
    "release.commit",
    "approval.state",
    "dispatch.state",
    "http.response.status_code",
    "error.type",
  ]);
  for (const { headers, body, rawBody } of upstream.state.exports) {
    assert.equal(headers.authorization, "Bearer collector-token");
    assert.equal(headers["content-type"], "application/json");
    const { attributes } = body.resourceSpans[0].resource;
    assert.deepEqual(attributes[0], {
      key: "service.name",
      value: { stringValue: "intentional-release" },
    });
    assert.equal(attributes[1].key, "service.version");
    for (const secret of [
      notes,
      webhookSecret,
      "collector-token",
      "scoped-installation-token",
      "eyJ",
    ])
      assert.ok(!rawBody.includes(secret), secret);
    for (const span of body.resourceSpans[0].scopeSpans[0].spans)
      for (const { key } of span.attributes) assert.ok(known.has(key), key);
  }
});

test("works out the release's trace when a request sends none, and links an abandonment by another tag", {
  timeout: 60_000,
}, async (t) => {
  const { post, spans, row } = await startTraced(t);
  const multiUnit = structuredClone(approvalBase);
  multiUnit.release = "app@0.6.0";
  multiUnit.plan.units = [
    { id: "truename", version: "0.6.0", tag: "app@0.6.0" },
    { id: "docs", version: "0.2.0", tag: "docs@0.2.0" },
  ];
  const claims = {
    workflow_ref: `${fullName}/.github/workflows/release.yml@refs/tags/app@0.6.0`,
    ref: "refs/tags/app@0.6.0",
  };
  const trace = canonicalTrace("app@0.6.0");
  // A header W3C Trace Context refuses counts as none.
  const sent = await post("/v1/approvals", multiUnit, {
    claims,
    traceparent: `00-${"0".repeat(32)}-${"b".repeat(16)}-01`,
  });
  assert.equal(sent.status, 202);
  const [request] = await until(() => {
    const found = named(spans(), "http.server POST /v1/approvals");
    return found.length > 0 && found;
  }, "the request's span");
  assert.equal(request.traceId, trace);
  assert.equal(request.parentSpanId, undefined);
  assert.equal(
    (await row("app@0.6.0")).traceparent,
    `00-${trace}-${request.spanId}-01`,
  );

  const other = canonicalTrace("docs@0.2.0");
  const abandonJob = "c".repeat(16);
  const abandoned = await post(
    "/v1/approvals/abandon",
    { release: "docs@0.2.0", commit: multiUnit.commit },
    {
      claims: {
        workflow_ref: `${fullName}/.github/workflows/abandon.yml@refs/heads/main`,
        ref: "refs/heads/main",
        sha: "9".repeat(40),
      },
      traceparent: `00-${other}-${abandonJob}-01`,
    },
  );
  assert.equal(abandoned.status, 202);
  const all = await until(() => {
    const found = spans();
    return (
      named(found, "do.abandon_from_workflow").length > 0 &&
      named(found, "approval.wait").length > 0 &&
      found
    );
  }, "the abandonment's spans");
  const [call] = named(all, "http.server POST /v1/approvals/abandon");
  assert.equal(call.traceId, other);
  assert.equal(call.parentSpanId, abandonJob);
  const [abandonment] = named(all, "do.abandon_from_workflow");
  assert.equal(abandonment.traceId, trace);
  assert.equal(abandonment.parentSpanId, request.spanId);
  assert.deepEqual(abandonment.links, [{ traceId: other, spanId: abandonJob }]);
  const [wait] = named(all, "approval.wait");
  assert.equal(wait.traceId, trace);
  assert.equal(wait.attributes["approval.state"], "abandoned");
});

// Asks for an approval, waits for its check run, and leaves its row as the
// service stored it before it traced.
async function storedBeforeTracing({ post, row, forgetTrace }, body, claims) {
  assert.equal((await post("/v1/approvals", body, { claims })).status, 202);
  const waiting = await until(async () => {
    const found = await row(body.release);
    return found?.check_run_id && found.check_run_dirty === 0 && found;
  }, "waiting check run");
  await forgetTrace(body.release);
  return waiting;
}

test("traces the webhook that decides an approval stored before tracing", {
  timeout: 60_000,
}, async (t) => {
  const service = await startTraced(t);
  const { worker, spans, row } = service;
  const trace = canonicalTrace(approvalBase.release);
  const waiting = await storedBeforeTracing(service, approvalBase);
  const approved = await worker.fetch(
    "/webhooks/github",
    webhookInit("check_run", {
      ...approvePressed,
      check_run: { ...approvePressed.check_run, id: waiting.check_run_id },
    }),
  );
  assert.equal(approved.status, 202);
  assert.equal((await row()).state, "approved");
  const [webhook] = await until(
    () => {
      const found = named(spans(), "http.server POST /webhooks/github");
      return found.length > 0 && found;
    },
    "the webhook's span",
    5_000,
  );
  // There is no span to link to, so the delivery joins the release's trace.
  assert.equal(webhook.traceId, trace);
  assert.equal(webhook.parentSpanId, undefined);
  assert.equal(webhook.links, undefined);
  assert.equal(webhook.attributes["release.tag"], approvalBase.release);
  assert.deepEqual(
    spans()
      .filter(({ parentSpanId }) => parentSpanId === webhook.spanId)
      .map(({ traceId, name }) => [traceId, name]),
    ["webhook.verify_hmac", "webhook.check_permission", "do.handle_action"].map(
      (name) => [trace, name],
    ),
  );
  const [wait] = await until(() => {
    const found = named(spans(), "approval.wait");
    return found.length > 0 && found;
  }, "the wait's span");
  assert.equal(wait.traceId, trace);
});

test("keeps the abandonment of an approval stored before tracing in the release's trace", {
  timeout: 60_000,
}, async (t) => {
  const service = await startTraced(t);
  const { post, spans } = service;
  const multiUnit = structuredClone(approvalBase);
  multiUnit.release = "app@0.6.0";
  multiUnit.plan.units = [
    { id: "truename", version: "0.6.0", tag: "app@0.6.0" },
    { id: "docs", version: "0.2.0", tag: "docs@0.2.0" },
  ];
  await storedBeforeTracing(service, multiUnit, {
    workflow_ref: `${fullName}/.github/workflows/release.yml@refs/tags/app@0.6.0`,
    ref: "refs/tags/app@0.6.0",
  });
  const primary = canonicalTrace("app@0.6.0");
  const secondary = canonicalTrace("docs@0.2.0");
  const job = "c".repeat(16);
  const abandoned = await post(
    "/v1/approvals/abandon",
    { release: "docs@0.2.0", commit: multiUnit.commit },
    {
      claims: {
        workflow_ref: `${fullName}/.github/workflows/abandon.yml@refs/heads/main`,
        ref: "refs/heads/main",
        sha: "9".repeat(40),
      },
      traceparent: `00-${secondary}-${job}-01`,
    },
  );
  assert.equal(abandoned.status, 202);
  const all = await until(() => {
    const found = spans();
    return (
      named(found, "do.abandon_from_workflow").length > 0 &&
      named(found, "approval.wait").length > 0 &&
      found
    );
  }, "the abandonment's spans");
  const [abandonment] = named(all, "do.abandon_from_workflow");
  assert.equal(abandonment.traceId, primary);
  assert.equal(abandonment.parentSpanId, undefined);
  assert.deepEqual(abandonment.links, [{ traceId: secondary, spanId: job }]);
  assert.equal(named(all, "approval.wait")[0].traceId, primary);
});

test("an unreachable or slow collector changes no answer and no approval", {
  timeout: 60_000,
}, async (t) => {
  const { post, upstream, row, worker } = await startTraced(t);
  // Longer than the export waits.
  upstream.state.exportResponder = async () => {
    await setTimeout(5_000);
    return { status: 503 };
  };
  const started = Date.now();
  const response = await post("/v1/approvals", approvalBase);
  assert.equal(response.status, 202);
  const waiting = await until(async () => {
    const found = await row();
    return found?.check_run_id && found.check_run_dirty === 0 && found;
  }, "waiting check run");
  const approved = await worker.fetch(
    "/webhooks/github",
    webhookInit("check_run", {
      ...approvePressed,
      check_run: { ...approvePressed.check_run, id: waiting.check_run_id },
    }),
  );
  assert.equal(approved.status, 202);
  await until(() => upstream.state.dispatches.length > 0, "the dispatch");
  assert.ok(Date.now() - started < 5_000, "nothing waited for the collector");
  assert.ok(upstream.state.exports.length > 0);
});

test("traces nothing without a collector, and nothing for a caller it does not know", {
  timeout: 60_000,
}, async (t) => {
  const off = await startTraced(t, {});
  const traceparent = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;
  assert.equal(
    (await off.post("/v1/approvals", approvalBase, { traceparent })).status,
    202,
  );
  await until(async () => (await off.row())?.check_run_id, "the check run");
  assert.deepEqual(off.upstream.state.exports, []);
  // Kept for a release that waits while tracing is turned on.
  assert.equal((await off.row()).traceparent, traceparent);

  const on = await startTraced(t);
  const stranger = await on.post("/v1/approvals", approvalBase, {
    token: "not-a-token",
    traceparent,
  });
  assert.equal(stranger.status, 401);
  const unsigned = await on.worker.fetch("/webhooks/github", {
    method: "POST",
    body: "{}",
    headers: { "x-hub-signature-256": `sha256=${"0".repeat(64)}` },
  });
  assert.equal(unsigned.status, 401);
  // A later, known caller is exported, so an earlier export would show.
  assert.equal((await on.post("/v1/approvals", {})).status, 400);
  const spans = await until(
    () => on.spans().length > 0 && on.spans(),
    "the known caller's span",
  );
  assert.equal(on.upstream.state.exports.length, 1);
  assert.equal(spans[0].attributes["http.response.status_code"], "400");
  assert.equal(spans[0].status.code, 0);
});
