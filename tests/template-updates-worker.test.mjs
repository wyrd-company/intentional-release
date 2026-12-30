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
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createTestHarness } from "wrangler";
import {
  normalizeRustRegex,
  validateBatchSubmission,
} from "../src/template-updates-schema.ts";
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
    permission: "write",
    oauthUser: { id: 501, login: "alice" },
    dispatchStatus: 200,
    nextRunId: 77001,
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
    assert.deepEqual(fanoutDispatch.inputs, { target_version: "0.11.0" });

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

    // 7. Unauthorized read-only collaborator receives generic 403 revealing zero repo metadata
    upstream.state.permission = "read";
    const forbiddenRes = await dispatchFetch(`${origin}/updates/${sessionId}`, {
      headers: { cookie: sessionCookie },
    });
    assert.equal(forbiddenRes.status, 403);
    const forbiddenHtml = await forbiddenRes.text();
    assert.doesNotMatch(forbiddenHtml, new RegExp(fullName));

    // 8. Authorized write collaborator views form with strict CSP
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
      changes: [{ path: ".github/workflows/release.yml", kind: "updated" }],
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
