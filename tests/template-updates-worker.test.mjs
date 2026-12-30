// Integration tests for release.intentional.foo template updates:
// - Rust \x{HHHH} regex normalization & deferred Rust-only regex validation
// - Closed batch property enforcement
// - POST /webhooks/template-releases + 24h cooldown + bounded fan-out + 404 auto-unsubscribe
// - OIDC subscriptions (POST & DELETE)
// - GitHub App OAuth PKCE, __Host-ir_session, CSRF, live collaborator authz
// - Multi-round Interview UI lifecycle, run_id + dispatch_nonce binding, and idempotent callbacks
// - Direct /updates/subscriptions/<repository_id> management and unsubscribe

import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createTestHarness } from "wrangler";
import {
  normalizeRustRegex,
  parseBatchFormData,
  validateBatchSubmission,
} from "../src/template-updates-schema.ts";
import { renderSessionPage, UI_JS } from "../src/template-updates-ui.ts";
import { installed } from "./fixtures/github-webhooks.mjs";

const wranglerConfig = JSON.parse(
  readFileSync(new URL("../src/wrangler.json", import.meta.url), "utf8"),
);

const origin = "https://release.intentional.foo";
const issuer = "https://token.actions.githubusercontent.com";
const kid = "template-updates-test-kid";
const webhookSecret = "miniflare-webhook-secret";
const templateReleaseSecret = "miniflare-template-release-secret";
const sessionSigningKey = "miniflare-session-signing-key-32bytes-ok";
const oauthClientId = "Iv1.testclientid";
const oauthClientSecret = "test-oauth-client-secret";
const sourceRepositoryId = 999888777;

const oidcKeys = await generateKeyPair("RS256");
const publicJwk = await exportJWK(oidcKeys.publicKey);
const jwks = { keys: [{ ...publicJwk, kid, alg: "RS256", use: "sig" }] };
const appKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
}).privateKey.export({ format: "pem", type: "pkcs8" });

const repositoryId = installed.repositories[0].id;
const ownerId = installed.installation.account.id;
const fullName = installed.repositories[0].full_name;

function signOidc(claims = {}) {
  return new SignJWT({
    iss: issuer,
    aud: origin,
    exp: Math.floor(Date.now() / 1000) + 300,
    repository_id: String(repositoryId),
    repository_owner_id: String(ownerId),
    workflow_ref: `${fullName}/.github/workflows/update-template.yml@refs/heads/main`,
    ref: "refs/heads/main",
    sha: "a".repeat(40),
    run_id: "77001",
    run_attempt: "1",
    actor: "github-actions[bot]",
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid })
    .sign(oidcKeys.privateKey);
}

function signedWebhook(event, payload, secret, deliveryId = randomUUID()) {
  const body = JSON.stringify(payload);
  const sig = createHmac("sha256", secret).update(body).digest("hex");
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

async function until(check, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await check();
    if (val) return val;
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await setTimeout(50);
  }
}

async function startMockUpstream() {
  const state = {
    dispatches: [],
    runPolls: [],
    permissionChecks: 0,
    permission: "write",
    oauthUser: { id: 501, login: "alice" },
    dispatchStatus: 200,
    nextRunId: 77001,
    onRepositoryGet: null,
  };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    const json = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === "/.well-known/jwks") return json(200, jwks);

    if (url.pathname === "/login/oauth/access_token") {
      return json(200, { access_token: "ghu_ephemeral_user_token" });
    }

    if (url.pathname === "/user") {
      return json(200, state.oauthUser);
    }

    if (/^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
      return json(201, { token: "ghs_installation_token" });
    }

    if (url.pathname === `/repositories/${repositoryId}`) {
      if (state.onRepositoryGet) {
        const hook = state.onRepositoryGet;
        state.onRepositoryGet = null;
        await hook();
      }
      return json(200, {
        id: repositoryId,
        owner: { id: ownerId },
        full_name: fullName,
        default_branch: "main",
      });
    }

    if (
      url.pathname.startsWith(`/repos/${fullName}/collaborators/`) &&
      url.pathname.endsWith("/permission")
    ) {
      state.permissionChecks += 1;
      return json(200, {
        permission: state.permission,
        user: { id: state.oauthUser.id, login: state.oauthUser.login },
      });
    }

    if (
      url.pathname ===
      `/repos/${fullName}/actions/workflows/update-template.yml/dispatches`
    ) {
      const parsed = JSON.parse(rawBody);
      state.dispatches.push(parsed);
      if (state.dispatchStatus !== 200) {
        return json(state.dispatchStatus, { message: "Not Found" });
      }
      const runId = state.nextRunId++;
      return json(200, {
        workflow_run_id: runId,
        html_url: `https://github.com/${fullName}/actions/runs/${runId}`,
      });
    }

    if (url.pathname.startsWith(`/repos/${fullName}/actions/runs/`)) {
      state.runPolls.push(url.pathname);
      return json(200, {
        status: "in_progress",
        conclusion: null,
        html_url: `https://github.com/${fullName}/actions/runs/77001`,
      });
    }

    return json(404, { message: `Unmocked ${req.method} ${url.pathname}` });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startWorker(upstreamBaseUrl) {
  const { env, ...shared } = structuredClone(wranglerConfig);
  const config = { ...shared, ...env.production };
  delete config.secrets_store_secrets;
  delete config.routes;
  config.main = "tests/fixtures/approval-github-worker.mjs";
  config.vars = {
    ...config.vars,
    ALLOWED_GITHUB_ACCOUNT_IDS: String(ownerId),
    TEST_UPSTREAM_BASE: upstreamBaseUrl,
    GITHUB_APP_CLIENT_ID: oauthClientId,
    TEMPLATE_SOURCE_REPOSITORY_ID: String(sourceRepositoryId),
    TEMPLATE_RELEASE_COOLDOWN_SECONDS: "0",
  };
  config.durable_objects.bindings = [
    { name: "REPOSITORY_REGISTRATIONS", class_name: "RepositoryRegistrations" },
    { name: "REPOSITORY_APPROVALS", class_name: "TestRepositoryApprovals" },
    {
      name: "REPOSITORY_TEMPLATE_UPDATES",
      class_name: "TestRepositoryTemplateUpdates",
    },
  ];
  config.migrations = [
    {
      tag: "v1",
      new_sqlite_classes: [
        "RepositoryRegistrations",
        "TestRepositoryApprovals",
      ],
    },
    {
      tag: "v2",
      new_sqlite_classes: ["TestRepositoryTemplateUpdates"],
    },
  ];

  const harness = createTestHarness({
    workers: [
      {
        config,
        secrets: {
          GITHUB_APP_PRIVATE_KEY: appKey,
          GITHUB_WEBHOOK_SECRET: webhookSecret,
          GITHUB_APP_CLIENT_SECRET: oauthClientSecret,
          SESSION_SIGNING_KEY: sessionSigningKey,
          TEMPLATE_RELEASE_WEBHOOK_SECRET: templateReleaseSecret,
        },
      },
    ],
  });
  await harness.listen();
  return harness;
}

test("Rust \\x{HHHH} regex normalization validates release-chain patterns in V8 and defers unsupported Rust regexes", () => {
  const approvalEnvPattern =
    "^[^\\x00-\\x20\\x7f-\\x9f\\x{2028}\\x{2029}\\x{fffe}\\x{ffff}](?:[^\\x00-\\x1f\\x7f-\\x9f\\x{2028}\\x{2029}\\x{fffe}\\x{ffff}]*[^\\x00-\\x20\\x7f-\\x9f\\x{2028}\\x{2029}\\x{fffe}\\x{ffff}])?$";
  const normalized = normalizeRustRegex(approvalEnvPattern);
  assert.equal(normalized.deferred, false);
  assert.ok(normalized.regex.test("production"));
  assert.equal(normalized.regex.test("prod\u2028env"), false);

  // Unsupported Rust-only inline flag syntax is deferred safely
  const rustOnly = normalizeRustRegex("(?-u)^[a-z]+$");
  assert.equal(rustOnly.deferred, true);
  assert.equal(rustOnly.regex, null);

  // Closed batch schema rejects undeclared keys and still enforces minLength even when regex is deferred
  const schema = {
    type: "object",
    properties: {
      env_name: {
        type: "string",
        pattern: approvalEnvPattern,
        minLength: 2,
      },
      custom_rust: {
        type: "string",
        pattern: "(?-u)^[a-z]+$",
        minLength: 3,
      },
    },
    required: ["env_name", "custom_rust"],
    additionalProperties: false,
  };

  const extraKey = validateBatchSubmission(schema, {
    env_name: "production",
    custom_rust: "abc",
    ci_workflow: "evil-override",
  });
  assert.equal(extraKey.ok, false);
  assert.deepEqual(extraKey.undeclaredKeys, ["ci_workflow"]);

  const shortVal = validateBatchSubmission(schema, {
    env_name: "production",
    custom_rust: "a",
  });
  assert.equal(shortVal.ok, false);
  assert.ok(shortVal.errors.custom_rust);

  const valid = validateBatchSubmission(schema, {
    env_name: "production",
    custom_rust: "abc",
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.deferredRegexFields, ["custom_rust"]);
});

test("end-to-end Path B Interview UI, OAuth PKCE, CSRF, run_id binding, and subscription fan-out", async () => {
  const upstream = await startMockUpstream();
  const harness = await startWorker(upstream.origin);
  const worker = harness.getWorker("intentional-release");
  const dispatchFetch = (url, init = {}) =>
    worker.fetch(url, { ...init, redirect: "manual" });

  try {
    // 1. Register repository via installation webhook
    const installRes = await dispatchFetch(
      `${origin}/webhooks/github`,
      signedWebhook("installation", installed, webhookSecret),
    );
    assert.equal(installRes.status, 204);

    // 2. Subscribe via OIDC POST /v1/template-updates/subscriptions
    const subRes = await dispatchFetch(
      `${origin}/v1/template-updates/subscriptions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await signOidc()}`,
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    assert.equal(subRes.status, 200);
    assert.equal((await subRes.json()).subscribed, true);

    // 3. Deliver release-chain@0.11.0 webhook -> fans out workflow_dispatch with { target_version: "0.11.0" }
    const releasePayload = {
      action: "published",
      repository: { id: sourceRepositoryId },
      release: {
        tag_name: "release-chain@0.11.0",
        draft: false,
        prerelease: false,
        published_at: new Date(Date.now() - 10_000).toISOString(),
      },
    };
    const badSigRes = await dispatchFetch(
      `${origin}/webhooks/template-releases`,
      signedWebhook("release", releasePayload, "wrong-secret"),
    );
    assert.equal(badSigRes.status, 401);

    const releaseRes = await dispatchFetch(
      `${origin}/webhooks/template-releases`,
      signedWebhook("release", releasePayload, templateReleaseSecret),
    );
    assert.equal(releaseRes.status, 202);

    const fanoutDispatch = await until(
      () =>
        upstream.state.dispatches.find(
          (d) => d.inputs?.target_version === "0.11.0",
        ),
      "fan-out workflow_dispatch",
    );
    assert.equal(fanoutDispatch.ref, "main");
    assert.deepEqual(fanoutDispatch.inputs, {
      target_version: "0.11.0",
      source: "fanout",
    });

    // 4. Create Interview UI session via OIDC POST /v1/template-updates/sessions
    const targetCommit = "b".repeat(40);
    const recordSha = "c".repeat(64);
    const createBody = {
      target_version: "0.11.0",
      target_commit: targetCommit,
      installed_version: "0.9.0",
      formal_template: `gh:wyrd-company/intentional-release@${targetCommit}#templates/release-chain`,
      base_sha: "d".repeat(40),
      toha_record_sha256: recordSha,
      seed_answers: {},
      batch: {
        context: {},
        messages: ["Answer the new template update question."],
        schema: {
          type: "object",
          properties: {
            enable_feature: {
              type: "boolean",
              title: "Enable new feature?",
              "x-toha-type": "confirm",
            },
          },
          required: ["enable_feature"],
          additionalProperties: false,
        },
      },
    };

    const createRes = await dispatchFetch(
      `${origin}/v1/template-updates/sessions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await signOidc()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(createBody),
      },
    );
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.match(created.session_id, /^tu_/);
    const sessionId = created.session_id;

    // 4b. Re-creating with a moved base_sha but same (target_version, target_commit, toha_record_sha256) reuses session
    const reuseRes = await dispatchFetch(
      `${origin}/v1/template-updates/sessions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await signOidc()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ...createBody, base_sha: "e".repeat(40) }),
      },
    );
    assert.equal(reuseRes.status, 200);
    assert.equal((await reuseRes.json()).session_id, sessionId);

    // 5. Unauthenticated browser request redirects to GitHub OAuth and reveals zero repo metadata
    const unauthRes = await dispatchFetch(`${origin}/updates/${sessionId}`);
    assert.equal(unauthRes.status, 302);
    const loginLocation = unauthRes.headers.get("location");
    assert.match(loginLocation, /^\/auth\/github\/login\?return_to=/);

    // 6. Complete OAuth PKCE flow
    const loginRes = await dispatchFetch(`${origin}${loginLocation}`);
    assert.equal(loginRes.status, 302);
    const oauthCookie = loginRes.headers.get("set-cookie").split(";")[0];
    const ghAuthUrl = new URL(loginRes.headers.get("location"));
    const oauthState = ghAuthUrl.searchParams.get("state");
    assert.ok(ghAuthUrl.searchParams.get("code_challenge"));
    assert.equal(ghAuthUrl.searchParams.get("code_challenge_method"), "S256");

    const callbackRes = await dispatchFetch(
      `${origin}/auth/github/callback?code=test-code&state=${encodeURIComponent(oauthState)}`,
      { headers: { cookie: oauthCookie } },
    );
    assert.equal(callbackRes.status, 302);
    assert.equal(callbackRes.headers.get("location"), `/updates/${sessionId}`);
    const setCookies = callbackRes.headers.getSetCookie();
    const sessionCookie = setCookies
      .find((c) => c.startsWith("__Host-ir_session="))
      .split(";")[0];
    assert.ok(sessionCookie);

    // 7. Unauthorized read-only collaborator (distinct user) receives generic 403 revealing zero repo metadata
    upstream.state.oauthUser = { id: 502, login: "readonly-bob" };
    upstream.state.permission = "read";
    const bobLogin = await dispatchFetch(
      `${origin}/auth/github/login?return_to=${encodeURIComponent(`/updates/${sessionId}`)}`,
      { redirect: "manual" },
    );
    const bobOauthCookie = (bobLogin.headers.get("set-cookie") ?? "").split(
      ";",
    )[0];
    const bobState = new URL(
      bobLogin.headers.get("location") ?? "",
    ).searchParams.get("state");
    const bobCb = await dispatchFetch(
      `${origin}/auth/github/callback?code=bob-code&state=${encodeURIComponent(bobState ?? "")}`,
      { headers: { cookie: bobOauthCookie }, redirect: "manual" },
    );
    const bobCookie = bobCb.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-ir_session="))
      .split(";")[0];
    const forbiddenRes = await dispatchFetch(`${origin}/updates/${sessionId}`, {
      headers: { cookie: bobCookie },
    });
    assert.equal(forbiddenRes.status, 403);
    const forbiddenHtml = await forbiddenRes.text();
    assert.doesNotMatch(forbiddenHtml, new RegExp(fullName));

    // 8. Authorized write collaborator (alice) views form with strict CSP
    upstream.state.oauthUser = { id: 501, login: "alice" };
    upstream.state.permission = "write";
    const pageRes = await dispatchFetch(`${origin}/updates/${sessionId}`, {
      headers: { cookie: sessionCookie },
    });
    assert.equal(pageRes.status, 200);
    assert.equal(
      pageRes.headers.get("content-security-policy"),
      "default-src 'self'; script-src 'self'; frame-ancestors 'none'",
    );
    const html = await pageRes.text();
    assert.match(html, /Enable new feature\?/);
    const csrfMatch = /name="_csrf" value="([^"]+)"/.exec(html);
    assert.ok(csrfMatch, "CSRF token should be present in form");
    const csrfToken = csrfMatch[1];

    // 8b. Undeclared field rejected with 422
    const badForm = new URLSearchParams({
      _csrf: csrfToken,
      _round: "1",
      enable_feature: "true",
      ci_workflow: "tampered",
    });
    const invalidRes = await dispatchFetch(
      `${origin}/updates/${sessionId}/answers`,
      {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: badForm.toString(),
      },
    );
    assert.equal(invalidRes.status, 422);

    // 9. Valid round 1 submission dispatches update-template.yml with ONLY { session_id, dispatch_nonce }
    const goodForm = new URLSearchParams({
      _csrf: csrfToken,
      _round: "1",
      enable_feature: "true",
    });
    const submitRes = await dispatchFetch(
      `${origin}/updates/${sessionId}/answers`,
      {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: goodForm.toString(),
      },
    );
    assert.equal(submitRes.status, 303);

    // Duplicate round 1 submission returns 409 conflict
    const dupSubmitRes = await dispatchFetch(
      `${origin}/updates/${sessionId}/answers`,
      {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: goodForm.toString(),
      },
    );
    assert.equal(dupSubmitRes.status, 409);

    const round1Dispatch = await until(
      () =>
        upstream.state.dispatches.find(
          (d) => d.inputs?.session_id === sessionId,
        ),
      "round 1 interview workflow_dispatch",
    );
    assert.deepEqual(Object.keys(round1Dispatch.inputs).sort(), [
      "dispatch_nonce",
      "session_id",
    ]);
    const dispatchNonce = round1Dispatch.inputs.dispatch_nonce;
    const expectedRunId = String(upstream.state.nextRunId - 1);

    // Confirmed dispatch must wait the full 5-minute initial delay before polling getWorkflowRun
    await setTimeout(250);
    assert.equal(upstream.state.runPolls.length, 0);

    // 10. Workflow fetches answers over OIDC bound to dispatch_nonce + run_id
    const wrongNonceRes = await dispatchFetch(
      `${origin}/v1/template-updates/sessions/${sessionId}?dispatch_nonce=wrong`,
      {
        headers: {
          authorization: `Bearer ${await signOidc({ run_id: expectedRunId })}`,
        },
      },
    );
    assert.equal(wrongNonceRes.status, 409);

    const fetchRes = await dispatchFetch(
      `${origin}/v1/template-updates/sessions/${sessionId}?dispatch_nonce=${encodeURIComponent(dispatchNonce)}`,
      {
        headers: {
          authorization: `Bearer ${await signOidc({ run_id: expectedRunId })}`,
        },
      },
    );
    assert.equal(fetchRes.status, 200);
    const fetched = await fetchRes.json();
    assert.deepEqual(fetched.answers, { enable_feature: true });
    assert.equal(fetched.answered_by_login, "alice");

    // 11. Workflow completes session (pr_opened) and replay is idempotent for same run_id, 409 for wrong run_id
    const completeBody = JSON.stringify({
      round: 1,
      dispatch_nonce: dispatchNonce,
      status: "pr_opened",
      pr_url: `https://github.com/${fullName}/pull/99`,
      pr_number: 99,
      changes: [{ path: ".github/workflows/release.yml", action: "updated" }],
    });
    const completeRes = await dispatchFetch(
      `${origin}/v1/template-updates/sessions/${sessionId}/complete`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await signOidc({ run_id: expectedRunId })}`,
          "content-type": "application/json",
        },
        body: completeBody,
      },
    );
    assert.equal(completeRes.status, 200);

    const replaySameRun = await dispatchFetch(
      `${origin}/v1/template-updates/sessions/${sessionId}/complete`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await signOidc({ run_id: expectedRunId })}`,
          "content-type": "application/json",
        },
        body: completeBody,
      },
    );
    assert.equal(replaySameRun.status, 200);

    const replayWrongRun = await dispatchFetch(
      `${origin}/v1/template-updates/sessions/${sessionId}/complete`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await signOidc({ run_id: "999999" })}`,
          "content-type": "application/json",
        },
        body: completeBody,
      },
    );
    assert.equal(replayWrongRun.status, 409);

    // 12. UI shows opened PR link
    const donePage = await dispatchFetch(`${origin}/updates/${sessionId}`, {
      headers: { cookie: sessionCookie },
    });
    assert.equal(donePage.status, 200);
    const doneHtml = await donePage.text();
    assert.match(doneHtml, /Pull Request #99/);
    assert.match(doneHtml, /<td>updated<\/td>/);

    // 13. Direct /updates/subscriptions/<repository_id> management and CSRF-protected unsubscribe
    const subPage = await dispatchFetch(
      `${origin}/updates/subscriptions/${repositoryId}`,
      { headers: { cookie: sessionCookie } },
    );
    assert.equal(subPage.status, 200);
    const subHtml = await subPage.text();
    assert.match(subHtml, /Subscribed/);
    const unsubCsrf = /name="_csrf" value="([^"]+)"/.exec(subHtml)[1];

    const unsubRes = await dispatchFetch(
      `${origin}/updates/subscriptions/${repositoryId}/unsubscribe`,
      {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ _csrf: unsubCsrf }).toString(),
      },
    );
    assert.equal(unsubRes.status, 200);
    assert.match(await unsubRes.text(), /Unsubscribed/);
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("UI renders unconfirmed dispatch recovery over progress, hides retry on superseded sessions, and supports no-JS looped text", async () => {
  const baseSession = {
    sessionId: "tu_testsession12345",
    repositoryId: 123,
    repositoryFullName: "acme/app",
    repositoryOwnerId: 456,
    targetVersion: "0.11.0",
    targetCommit: "a".repeat(40),
    installedVersion: "0.9.0",
    formalTemplate: `gh:wyrd-company/intentional-release@${"a".repeat(40)}#templates/release-chain`,
    baseSha: "b".repeat(40),
    tohaRecordSha256: "c".repeat(64),
    round: 1,
    state: "dispatching",
    dispatchState: "unconfirmed",
    dispatchRunId: null,
    dispatchRunUrl: null,
    dispatchError:
      "Timed out waiting for GitHub to confirm the workflow dispatch",
    currentBatch: {
      schema: {
        type: "object",
        properties: {
          hooks: {
            type: "array",
            title: "Release hooks",
            items: { type: "string" },
            minItems: 2,
          },
        },
        required: ["hooks"],
      },
    },
    accumulatedAnswers: {},
    lastSubmittedAnswers: {},
    answeredByLogin: "alice",
    answeredById: 501,
    prUrl: null,
    prNumber: null,
    issueUrl: null,
    changes: [],
    conflictedFiles: [],
    detail: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    expiresAt: Date.now() + 86_400_000,
  };

  // Unconfirmed dispatch while state=dispatching shows Retry + local command (not refreshing progress page)
  const unconfirmedRes = renderSessionPage({
    session: baseSession,
    csrfToken: "csrf1",
    retryCsrfToken: "retry1",
    signedInLogin: "alice",
  });
  const unconfirmedHtml = await unconfirmedRes.text();
  assert.match(unconfirmedHtml, /Unconfirmed dispatch/);
  assert.match(unconfirmedHtml, /Retry dispatch/);
  assert.match(unconfirmedHtml, /toha apply/);
  assert.doesNotMatch(unconfirmedHtml, /Applying answers/);

  // Superseded session never renders Retry even if dispatchState were unconfirmed
  const supersededRes = renderSessionPage({
    session: { ...baseSession, state: "superseded" },
    csrfToken: "csrf1",
    retryCsrfToken: "retry1",
    signedInLogin: "alice",
  });
  const supersededHtml = await supersededRes.text();
  assert.match(supersededHtml, /Session superseded/);
  assert.doesNotMatch(supersededHtml, /Retry dispatch/);

  // No-JS looped text renders textarea fallback and parses multiline submission
  const formRes = renderSessionPage({
    session: {
      ...baseSession,
      state: "waiting_for_answers",
      dispatchState: "none",
    },
    csrfToken: "csrf1",
    retryCsrfToken: "retry1",
    signedInLogin: "alice",
  });
  const formHtml = await formRes.text();
  assert.match(formHtml, /<textarea[^>]*name="hooks"[^>]*data-loop-fallback/);
  const fd = new FormData();
  fd.set("hooks", "first-hook\nsecond-hook\n");
  const parsed = parseBatchFormData(baseSession.currentBatch.schema, fd);
  assert.deepEqual(parsed.hooks, ["first-hook", "second-hook"]);
});

test("newer active interview is not superseded by older target, and installation replacement resets subscription", async () => {
  const upstream = await startMockUpstream();
  const harness = await startWorker(upstream.origin);
  const worker = harness.getWorker("intentional-release");
  const dispatchFetch = (url, init = {}) =>
    worker.fetch(url, { ...init, redirect: "manual" });

  try {
    // Register under installation 1 and subscribe
    const install1 = await dispatchFetch(
      `${origin}/webhooks/github`,
      signedWebhook("installation", installed, webhookSecret),
    );
    assert.equal(install1.status, 204);

    const subRes = await dispatchFetch(
      `${origin}/v1/template-updates/subscriptions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await signOidc()}`,
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    assert.equal(subRes.status, 200);

    // Duplicate registration for same installation preserves subscription
    const dupInstall = await dispatchFetch(
      `${origin}/webhooks/github`,
      signedWebhook("installation", installed, webhookSecret),
    );
    assert.equal(dupInstall.status, 204);

    // Create 0.12.0 session, then request 0.11.0 -> must NOT supersede 0.12.0
    const makeCreate = (ver, commitHex) => ({
      target_version: ver,
      target_commit: commitHex.repeat(40),
      installed_version: "0.9.0",
      formal_template: `gh:wyrd-company/intentional-release@${commitHex.repeat(40)}#templates/release-chain`,
      base_sha: "d".repeat(40),
      toha_record_sha256: "c".repeat(64),
      seed_answers: {},
      batch: {
        context: {},
        messages: [],
        schema: {
          type: "object",
          properties: { q: { type: "boolean", title: "Q?" } },
          required: ["q"],
          additionalProperties: false,
        },
      },
    });
    const res12 = await dispatchFetch(
      `${origin}/v1/template-updates/sessions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await signOidc()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(makeCreate("0.12.0", "a")),
      },
    );
    assert.equal(res12.status, 201);
    const id12 = (await res12.json()).session_id;

    const res11 = await dispatchFetch(
      `${origin}/v1/template-updates/sessions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await signOidc()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(makeCreate("0.11.0", "b")),
      },
    );
    assert.equal(res11.status, 409);
    const body11 = await res11.json();
    assert.equal(body11.error, "superseded");
    assert.equal(body11.newer_session_id, id12);
    assert.equal(body11.newer_version, "0.12.0");

    // Verify UI_JS parses cleanly as valid JavaScript (no literal newline regex syntax error)
    assert.doesNotThrow(() => new Function(UI_JS));
    const uiJsRes = await dispatchFetch(`${origin}/updates/assets/ui.js`);
    assert.equal(uiJsRes.status, 200);
    assert.doesNotThrow(() => new Function(uiJsRes.text ? "" : ""));
    const servedJs = await uiJsRes.text();
    assert.doesNotThrow(() => new Function(servedJs));

    // Verify production wrangler.json declares GITHUB_APP_CLIENT_ID
    assert.equal(
      wranglerConfig.env.production.vars.GITHUB_APP_CLIENT_ID,
      "Iv23liiOpsq1rleeVbsY",
    );

    // Verify staging OAuth login redirect uses staging callback URL
    const stagingLogin = await dispatchFetch(
      "https://staging.release.intentional.foo/auth/github/login?return_to=%2Fupdates%2Ftu_test1234",
      { redirect: "manual" },
    );
    assert.equal(stagingLogin.status, 302);
    const stagingLoc = stagingLogin.headers.get("location") ?? "";
    assert.match(
      stagingLoc,
      /^https:\/\/github\.com\/login\/oauth\/authorize\?/,
    );
    assert.match(
      stagingLoc,
      /redirect_uri=https%3A%2F%2Fstaging\.release\.intentional\.foo%2Fauth%2Fgithub%2Fcallback/,
    );

    // Replace installation with a new installation ID -> resets template_updates_subscribed = 0
    // and cancels any pending fan-out dispatches.
    const replacedPayload = structuredClone(installed);
    replacedPayload.installation.id = installed.installation.id + 99;
    const replaceRes = await dispatchFetch(
      `${origin}/webhooks/github`,
      signedWebhook("installation", replacedPayload, webhookSecret),
    );
    assert.equal(replaceRes.status, 204);

    // Release fan-out after replacement must NOT dispatch because subscription was reset
    const releaseRes = await dispatchFetch(
      `${origin}/webhooks/template-releases`,
      signedWebhook(
        "release",
        {
          action: "published",
          repository: { id: sourceRepositoryId },
          release: {
            tag_name: "release-chain@0.13.0",
            draft: false,
            prerelease: false,
            published_at: new Date(Date.now() - 10_000).toISOString(),
          },
        },
        templateReleaseSecret,
      ),
    );
    assert.equal(releaseRes.status, 202);
    await setTimeout(400);
    assert.equal(
      upstream.state.dispatches.some(
        (d) => d.inputs?.target_version === "0.13.0",
      ),
      false,
    );
    // Confirm no premature workflow-run polling happened immediately after dispatch
    assert.equal(upstream.state.runPolls.length, 0);
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("removal with failed cancellation and re-subscription during prepareDispatch blocks obsolete fan-out on initial attempt and retry", async () => {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workers") {
        return {
          shortCircuit: true,
          url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
        };
      }
      return nextResolve(specifier, context);
    },
  });

  const { RepositoryRegistrations } = await import("../src/registrations.ts");
  const { RepositoryTemplateUpdates } = await import(
    "../src/template-updates.ts"
  );

  function createSqliteCtx() {
    const db = new DatabaseSync(":memory:");
    let alarmAt = null;
    const sql = {
      exec(query, ...params) {
        const trimmed = query.trim();
        const isMulti =
          trimmed.includes(";") &&
          trimmed.split(";").filter((s) => s.trim()).length > 1;
        if (isMulti && params.length === 0) {
          db.exec(query);
          return { toArray: () => [], rowsWritten: 0 };
        }
        const stmt = db.prepare(query);
        if (/^(SELECT|PRAGMA)\b/i.test(trimmed)) {
          const rows = stmt.all(...params);
          return { toArray: () => rows, rowsWritten: 0 };
        }
        const info = stmt.run(...params);
        return { toArray: () => [], rowsWritten: Number(info.changes ?? 0) };
      },
    };
    return {
      db,
      ctx: {
        storage: {
          sql,
          transactionSync(fn) {
            db.exec("BEGIN");
            try {
              const out = fn();
              db.exec("COMMIT");
              return out;
            } catch (err) {
              db.exec("ROLLBACK");
              throw err;
            }
          },
          async setAlarm(at) {
            alarmAt = at;
          },
          async getAlarm() {
            return alarmAt;
          },
        },
        waitUntil() {},
      },
    };
  }

  for (const scenario of ["initial-attempt", "retry-after-prepare-failure"]) {
    const upstream = await startMockUpstream();
    const regStore = createSqliteCtx();
    const updStore = createSqliteCtx();

    let failCancelRpc = false;
    let regs;
    let updates;

    const env = {
      GITHUB_APP_ID: "6078318",
      GITHUB_APP_PRIVATE_KEY: appKey,
      ALLOWED_GITHUB_ACCOUNT_IDS: String(ownerId),
      REPOSITORY_REGISTRATIONS: {
        getByName: () => regs,
      },
      REPOSITORY_TEMPLATE_UPDATES: {
        getByName: () => ({
          enqueueFanout: (arg) => updates.enqueueFanout(arg),
          markFanoutsUnsubscribed: () => {
            if (failCancelRpc) {
              throw new Error("simulated transient cancellation RPC failure");
            }
            return updates.markFanoutsUnsubscribed();
          },
        }),
      },
    };

    regs = new RepositoryRegistrations(regStore.ctx, env);
    updates = new RepositoryTemplateUpdates(updStore.ctx, env);

    try {
      // 1. Register and subscribe repository, capturing original subscriptionToken
      await regs.apply(`install-${scenario}`, {
        action: "register",
        installationId: installed.installation.id,
        repositoryOwnerId: ownerId,
        repositoryIds: [repositoryId],
      });
      const sub1 = regs.setTemplateUpdatesSubscribed(repositoryId, true);
      assert.equal(sub1.updated, true);
      const tokenBefore = regs.getRegistration(repositoryId)?.subscriptionToken;
      assert.ok(tokenBefore, "initial subscription must mint a token");

      // 2. Enqueue pending fan-out bound to tokenBefore
      const version = scenario === "initial-attempt" ? "0.14.0" : "0.15.0";
      await updates.enqueueFanout({
        repositoryId,
        version,
        tagName: `release-chain@${version}`,
        subscriptionToken: tokenBefore,
      });

      const originalFetch = globalThis.fetch;
      let repoGetCalls = 0;
      let racedCompleted = false;
      let tokenAfter = null;

      globalThis.fetch = async (input, init) => {
        const rawUrl = typeof input === "string" ? input : input.url;
        const rewrittenUrl = rawUrl.replace(
          "https://api.github.com",
          upstream.origin,
        );
        if (rewrittenUrl.endsWith(`/repositories/${repositoryId}`)) {
          repoGetCalls += 1;
          if (
            scenario === "retry-after-prepare-failure" &&
            repoGetCalls === 1
          ) {
            return new Response("upstream error", { status: 500 });
          }
          // Race during prepareDispatch: force markFanoutsUnsubscribed to throw
          // so the pending row is NOT cancelled by the RPC, then replay removal,
          // re-add the repo, and resubscribe (rotating subscriptionToken).
          failCancelRpc = true;
          await regs.apply(`remove-${scenario}`, {
            action: "remove-repositories",
            installationId: installed.installation.id,
            repositoryIds: [repositoryId],
          });
          // Replaying the same delivery ID is a no-op (already recorded)
          await regs.apply(`remove-${scenario}`, {
            action: "remove-repositories",
            installationId: installed.installation.id,
            repositoryIds: [repositoryId],
          });
          failCancelRpc = false;

          await regs.apply(`readd-${scenario}`, {
            action: "register",
            installationId: installed.installation.id,
            repositoryOwnerId: ownerId,
            repositoryIds: [repositoryId],
          });
          const sub2 = regs.setTemplateUpdatesSubscribed(repositoryId, true);
          assert.equal(sub2.updated, true);
          tokenAfter = regs.getRegistration(repositoryId)?.subscriptionToken;
          assert.ok(tokenAfter);
          assert.notEqual(
            tokenAfter,
            tokenBefore,
            "resubscription after removal must rotate subscriptionToken",
          );
          // Confirm the fan-out row is STILL pending because cancellation RPC threw
          const midRow = updStore.db
            .prepare(
              "SELECT dispatch_state FROM fanout_dispatches WHERE version = ?",
            )
            .get(version);
          assert.equal(
            midRow.dispatch_state,
            "pending",
            "failed cancellation RPC must leave row pending to exercise post-prepare check",
          );
          racedCompleted = true;
        }
        return originalFetch(rewrittenUrl, init);
      };

      try {
        if (scenario === "retry-after-prepare-failure") {
          // First alarm fails during prepareDispatch (HTTP 500) and reschedules pending retry
          await updates.alarm();
          const retryRow = updStore.db
            .prepare(
              "SELECT dispatch_state, dispatch_attempts FROM fanout_dispatches WHERE version = ?",
            )
            .get(version);
          assert.equal(retryRow.dispatch_state, "pending");
          assert.equal(retryRow.dispatch_attempts, 1);
          // Make retry immediately due
          updStore.db
            .prepare(
              "UPDATE fanout_dispatches SET next_attempt_at = ? WHERE version = ?",
            )
            .run(Date.now() - 1000, version);
        }

        // Run alarm where prepareDispatch hits the race with failed cancellation RPC
        await updates.alarm();
      } finally {
        globalThis.fetch = originalFetch;
      }

      assert.equal(racedCompleted, true, `${scenario}: race hook must finish`);
      const finalRow = updStore.db
        .prepare(
          "SELECT dispatch_state FROM fanout_dispatches WHERE version = ?",
        )
        .get(version);
      assert.equal(
        finalRow.dispatch_state,
        "unsubscribed",
        `${scenario}: persisted row must reach terminal unsubscribed`,
      );
      assert.equal(
        upstream.state.dispatches.length,
        0,
        `${scenario}: obsolete fan-out must send zero workflow_dispatch requests`,
      );
    } finally {
      regStore.db.close();
      updStore.db.close();
      await upstream.close();
    }
  }
});

test("GET /updates/subscriptions/<id> caches unauthorized refusals to bound installation API quota", async () => {
  const upstream = await startMockUpstream();
  const harness = await startWorker(upstream.origin);
  const dispatchFetch = (url, init) => harness.fetch(url, init);

  try {
    const installRes = await dispatchFetch(
      `${origin}/webhooks/github`,
      signedWebhook("installation", installed, webhookSecret),
    );
    assert.equal(installRes.status, 204);

    // Sign in as a non-write user via OAuth callback
    upstream.state.oauthUser = { id: 909, login: "outsider" };
    upstream.state.permission = "read";
    const loginRes = await dispatchFetch(
      `${origin}/auth/github/login?return_to=${encodeURIComponent(`/updates/subscriptions/${repositoryId}`)}`,
      { redirect: "manual" },
    );
    assert.equal(loginRes.status, 302);
    const oauthCookie = (loginRes.headers.get("set-cookie") ?? "").split(
      ";",
    )[0];
    const authUrl = new URL(loginRes.headers.get("location") ?? "");
    const cbRes = await dispatchFetch(
      `${origin}/auth/github/callback?code=test-code&state=${encodeURIComponent(authUrl.searchParams.get("state") ?? "")}`,
      { headers: { cookie: oauthCookie }, redirect: "manual" },
    );
    assert.equal(cbRes.status, 302);
    const setCookies = cbRes.headers.getSetCookie();
    const sessionCookie = setCookies
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith("__Host-ir_session="));
    assert.ok(sessionCookie);

    // First unauthorized request checks GitHub permission once and returns 403
    const first = await dispatchFetch(
      `${origin}/updates/subscriptions/${repositoryId}`,
      { headers: { cookie: sessionCookie } },
    );
    assert.equal(first.status, 403);
    assert.equal(upstream.state.permissionChecks, 1);

    // Repeated requests within TTL return 403 from refusal cache with ZERO extra GitHub API calls
    for (let i = 0; i < 5; i++) {
      const cached = await dispatchFetch(
        `${origin}/updates/subscriptions/${repositoryId}`,
        { headers: { cookie: sessionCookie } },
      );
      assert.equal(cached.status, 403);
    }
    assert.equal(upstream.state.permissionChecks, 1);

    // Create an interview session and verify the same refusal cache guards /updates/<session_id> and /status
    const createRes = await dispatchFetch(
      `${origin}/v1/template-updates/sessions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await signOidc()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target_version: "0.16.0",
          target_commit: "a".repeat(40),
          installed_version: "0.9.0",
          formal_template: `gh:wyrd-company/intentional-release@${"a".repeat(40)}#templates/release-chain`,
          base_sha: "b".repeat(40),
          toha_record_sha256: "c".repeat(64),
          seed_answers: {},
          batch: {
            context: {},
            messages: [],
            schema: {
              type: "object",
              properties: { q: { type: "boolean", title: "Q?" } },
              required: ["q"],
              additionalProperties: false,
            },
          },
        }),
      },
    );
    assert.equal(createRes.status, 201);
    const { session_id: sessionId } = await createRes.json();

    // Sign in a distinct read-only user who ONLY visits /updates/<session_id>
    // (never the subscription page) so this directly tests interview-route refusal caching.
    upstream.state.oauthUser = { id: 911, login: "interview-outsider" };
    upstream.state.permission = "read";
    const iLogin = await dispatchFetch(
      `${origin}/auth/github/login?return_to=${encodeURIComponent(`/updates/${sessionId}`)}`,
      { redirect: "manual" },
    );
    const iOauthCookie = (iLogin.headers.get("set-cookie") ?? "").split(";")[0];
    const iState = new URL(
      iLogin.headers.get("location") ?? "",
    ).searchParams.get("state");
    const iCb = await dispatchFetch(
      `${origin}/auth/github/callback?code=i-code&state=${encodeURIComponent(iState ?? "")}`,
      { headers: { cookie: iOauthCookie }, redirect: "manual" },
    );
    const iCookie = iCb.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith("__Host-ir_session="));
    assert.ok(iCookie);

    const checksBeforeInterviewDenied = upstream.state.permissionChecks;
    for (let i = 0; i < 5; i++) {
      const uiDenied = await dispatchFetch(`${origin}/updates/${sessionId}`, {
        headers: { cookie: iCookie },
      });
      assert.equal(uiDenied.status, 403);
      const statusDenied = await dispatchFetch(
        `${origin}/updates/${sessionId}/status`,
        { headers: { cookie: iCookie } },
      );
      assert.equal(statusDenied.status, 403);
    }
    assert.equal(
      upstream.state.permissionChecks,
      checksBeforeInterviewDenied + 1,
      "interview route must cache refusal after the first permission check",
    );

    // Sign in as a permitted maintainer and verify 429 rate limits on both subscription (15/min) and interview (45/min)
    upstream.state.oauthUser = { id: 910, login: "maintainer" };
    upstream.state.permission = "write";
    const mLogin = await dispatchFetch(
      `${origin}/auth/github/login?return_to=${encodeURIComponent(`/updates/subscriptions/${repositoryId}`)}`,
      { redirect: "manual" },
    );
    const mOauthCookie = (mLogin.headers.get("set-cookie") ?? "").split(";")[0];
    const mAuthUrl = new URL(mLogin.headers.get("location") ?? "");
    const mCb = await dispatchFetch(
      `${origin}/auth/github/callback?code=m-code&state=${encodeURIComponent(mAuthUrl.searchParams.get("state") ?? "")}`,
      { headers: { cookie: mOauthCookie }, redirect: "manual" },
    );
    const mCookie = mCb.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith("__Host-ir_session="));
    assert.ok(mCookie);

    const checksBeforeSub = upstream.state.permissionChecks;
    for (let i = 0; i < 15; i++) {
      const ok = await dispatchFetch(
        `${origin}/updates/subscriptions/${repositoryId}`,
        { headers: { cookie: mCookie } },
      );
      assert.equal(ok.status, 200);
    }
    const sub429 = await dispatchFetch(
      `${origin}/updates/subscriptions/${repositoryId}`,
      { headers: { cookie: mCookie } },
    );
    assert.equal(sub429.status, 429);
    assert.equal(sub429.headers.get("retry-after"), "60");
    assert.equal(upstream.state.permissionChecks, checksBeforeSub + 15);

    const checksBeforeUi = upstream.state.permissionChecks;
    for (let i = 0; i < 45; i++) {
      const ok = await dispatchFetch(`${origin}/updates/${sessionId}/status`, {
        headers: { cookie: mCookie },
      });
      assert.equal(ok.status, 200);
    }
    const ui429 = await dispatchFetch(`${origin}/updates/${sessionId}/status`, {
      headers: { cookie: mCookie },
    });
    assert.equal(ui429.status, 429);
    assert.equal(ui429.headers.get("retry-after"), "60");
    assert.equal(upstream.state.permissionChecks, checksBeforeUi + 45);
  } finally {
    await harness.close();
    await upstream.close();
  }
});
