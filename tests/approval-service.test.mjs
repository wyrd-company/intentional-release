import assert from "node:assert/strict";
import {
  createHmac,
  generateKeyPairSync,
  randomUUID,
  verify,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { isAccountAllowed, parseAllowedAccountIds } from "../src/allowlist.ts";
import { createGitHubApp } from "../src/github/app.ts";
import { buildCheckRunPayload } from "../src/github/release-check.ts";
import {
  buildApprovalWaitingNotification,
  sendApprovalNotification,
} from "../src/notifications.ts";
import {
  canonicalJson,
  MAX_ABANDON_REQUEST_BYTES,
  MAX_APPROVAL_REQUEST_BYTES,
  MAX_WORKFLOW_DISPATCH_INPUTS_CHARS,
  validateApprovalRequest,
} from "../src/validation.ts";
import { createWorker } from "../src/worker.ts";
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
      "../docs/specifications/release-approval.schema.v4.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const ajv = new Ajv2020({ strictTypes: false });
ajv.addSchema(schema);
const validateRefusal = ajv.getSchema(`${schema.$id}#/$defs/refusal`);

const origin = "https://release.intentional.foo";
const issuer = "https://token.actions.githubusercontent.com";
const kid = "github-actions-test";
const webhookSecret = "local webhook fixture secret";

const registration = {
  repositoryId: 186853002,
  repositoryOwnerId: 21031067,
  installationId: 957387,
};
const metadata = {
  id: registration.repositoryId,
  owner: { id: registration.repositoryOwnerId },
  full_name: "Codertocat/Hello-World",
  default_branch: "main",
};
const approvalExample = structuredClone(
  schema.$defs["approval-request"].examples[0],
);
const workerApprovalExample = schema.$defs["approval-request"].examples.find(
  ({ plan }) => plan.deploy,
);
const abandonExample = structuredClone(
  schema.$defs["abandon-request"].examples[0],
);
const releaseProvenance = {
  workflow_ref: `${metadata.full_name}/.github/workflows/release.yml@refs/tags/${approvalExample.release}`,
  ref: `refs/tags/${approvalExample.release}`,
  sha: approvalExample.commit,
  run_id: "19876549876",
  run_attempt: "1",
  actor: "github-actions[bot]",
};
const abandonProvenance = {
  workflow_ref: `${metadata.full_name}/.github/workflows/abandon.yml@refs/heads/${metadata.default_branch}`,
  ref: `refs/heads/${metadata.default_branch}`,
  sha: "1".repeat(40),
  run_id: "19876549999",
  run_attempt: "1",
  actor: "octo-maintainer",
};

const oidcKeys = await generateKeyPair("RS256");
const publicJwk = await exportJWK(oidcKeys.publicKey);
const jwks = { keys: [{ ...publicJwk, kid, alg: "RS256", use: "sig" }] };
const appRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const appKeyPkcs1 = appRsa.privateKey.export({ format: "pem", type: "pkcs1" });
const appKeyPkcs8 = appRsa.privateKey.export({ format: "pem", type: "pkcs8" });

function signOidc(claims = {}, key = oidcKeys.privateKey, header = {}) {
  return new SignJWT({
    iss: issuer,
    aud: origin,
    exp: Math.floor(Date.now() / 1000) + 60,
    repository_id: String(registration.repositoryId),
    repository_owner_id: String(registration.repositoryOwnerId),
    ...releaseProvenance,
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid, ...header })
    .sign(key);
}

function signWebhook(body, secret = webhookSecret) {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function webhookRequest(event, payload, options = {}) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return new Request(`${origin}/webhooks/github`, {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": options.deliveryId ?? randomUUID(),
      ...(!options.unsigned && {
        "x-hub-signature-256": options.signature ?? signWebhook(body),
      }),
    },
  });
}

function createHarness(options = {}) {
  const {
    registered = true,
    githubMetadata = metadata,
    metadataStatus = 200,
    permission = "write",
    permissionStatus = 200,
    permissionUserId = approvePressed.sender.id,
    permissionError,
    signingKeys = () => jwks,
    failJwks = false,
    requestApprovalResult = { outcome: "accepted" },
    checkRunInspection = {
      status: "current",
      release: approvalExample.release,
      state: "waiting",
      dispatchState: "none",
    },
    applyButtonResult = { outcome: "applied" },
  } = options;
  const allowedAccounts =
    "allowedAccounts" in options
      ? options.allowedAccounts
      : String(registration.repositoryOwnerId);
  const outbound = [];
  const approvalRequests = [];
  const abandonRequests = [];
  const buttonActions = [];
  const registrationChanges = [];
  const registrationLookups = [];

  const fetchGitHub = async (url, init) => {
    const target = String(url);
    outbound.push([target, init?.method ?? "GET"]);
    if (target === `${issuer}/.well-known/jwks`) {
      return failJwks
        ? new Response(null, { status: 503 })
        : Response.json(signingKeys());
    }
    if (
      target ===
      `https://api.github.com/app/installations/${registration.installationId}/access_tokens`
    ) {
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "manual");
      return Response.json({ token: "scoped-token" }, { status: 201 });
    }
    if (
      target ===
      `https://api.github.com/repositories/${registration.repositoryId}`
    ) {
      assert.equal(init.method, "GET");
      return Response.json(githubMetadata, { status: metadataStatus });
    }
    if (target.includes("/collaborators/") && target.endsWith("/permission")) {
      if (permissionError) throw permissionError;
      return Response.json(
        { permission, user: { id: permissionUserId } },
        { status: permissionStatus },
      );
    }
    assert.fail(`Unexpected outbound request: ${target}`);
  };

  const env = {
    GITHUB_APP_ID: "6078318",
    GITHUB_APP_PRIVATE_KEY: appKeyPkcs1,
    GITHUB_WEBHOOK_SECRET: { get: async () => webhookSecret },
    ALLOWED_GITHUB_ACCOUNT_IDS: allowedAccounts,
    REPOSITORY_REGISTRATIONS: {
      getByName(name) {
        assert.equal(name, "github");
        return {
          async getRegistration(id) {
            registrationLookups.push(id);
            return registered && id === registration.repositoryId
              ? registration
              : undefined;
          },
          async apply(deliveryId, change) {
            registrationChanges.push({ deliveryId, change });
          },
        };
      },
    },
    REPOSITORY_APPROVALS: {
      getByName(name) {
        assert.equal(name, String(registration.repositoryId));
        return {
          async requestApproval(input) {
            approvalRequests.push(input);
            return requestApprovalResult;
          },
          async abandonFromWorkflow(input) {
            abandonRequests.push(input);
            return { matched: true };
          },
          async inspectCheckRun() {
            return checkRunInspection;
          },
          async applyButtonAction(input) {
            buttonActions.push(input);
            return applyButtonResult;
          },
        };
      },
    },
  };

  const worker = createWorker(fetchGitHub);
  const postJson = (path, token, body, contentType = "application/json") => {
    const headers = { "Content-Type": contentType };
    if (token !== undefined) headers.Authorization = `Bearer ${token}`;
    return worker.fetch(
      new Request(`${origin}${path}`, {
        method: "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      env,
    );
  };

  return {
    env,
    worker,
    outbound,
    approvalRequests,
    abandonRequests,
    buttonActions,
    registrationChanges,
    registrationLookups,
    postApproval: (token, body, contentType) =>
      postJson("/v1/approvals", token, body, contentType),
    postAbandon: (token, body, contentType) =>
      postJson("/v1/approvals/abandon", token, body, contentType),
    postWebhook: (event, payload, options) =>
      worker.fetch(webhookRequest(event, payload, options), env),
  };
}

async function assertRefusal(response, expectedStatus, expectedError) {
  assert.equal(response.status, expectedStatus);
  const body = await response.json();
  assert.equal(
    validateRefusal(body),
    true,
    ajv.errorsText(validateRefusal.errors),
  );
  assert.equal(body.error, expectedError);
  return body;
}

describe("account allowlist", () => {
  test("fails closed when unset, empty, or malformed", () => {
    for (const raw of [
      undefined,
      "",
      "   ",
      "123,",
      ",123",
      "123,,456",
      "123,123,456",
      "123, 123",
      "123,abc",
      "0",
      "-5",
      "0123",
      "9007199254740993",
      123,
    ]) {
      assert.equal(parseAllowedAccountIds(raw).size, 0, String(raw));
      assert.equal(isAccountAllowed(raw, 123), false, String(raw));
    }
  });

  test("parses comma-separated positive numeric GitHub account IDs", () => {
    assert.deepEqual(
      [...parseAllowedAccountIds("21031067, 42")],
      [21031067, 42],
    );
    assert.equal(isAccountAllowed("21031067, 42", 21031067), true);
    assert.equal(isAccountAllowed("21031067, 42", 42), true);
    assert.equal(isAccountAllowed("21031067, 42", 99), false);
  });
});

describe("routing and method enforcement", () => {
  test("GET /health reports the serving version without credentials or storage", async () => {
    const worker = createWorker(assert.fail);
    const url = `${origin}/health`;
    const response = await worker.fetch(new Request(url), {
      VERSION: { id: "deployed-version", tag: "service@0.3.0" },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), {
      status: "ok",
      version: "deployed-version",
      tag: "service@0.3.0",
    });

    const post = await worker.fetch(new Request(url, { method: "POST" }), {});
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET");
  });

  test("returns 404 for unknown paths and 405 for non-POST methods", async () => {
    const h = createHarness();
    for (const path of [
      "/",
      "/v1/events",
      "/v1/dispatch-verification",
      "/v2/dispatch-verification",
    ]) {
      assert.equal(
        (await h.worker.fetch(new Request(`${origin}${path}`), h.env)).status,
        404,
      );
    }
    for (const path of [
      "/v1/approvals",
      "/v1/approvals/abandon",
      "/webhooks/github",
    ]) {
      const response = await h.worker.fetch(
        new Request(`${origin}${path}`, { method: "GET" }),
        h.env,
      );
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("allow"), "POST");
    }
  });
});

describe("body size caps before JSON parse or auth", () => {
  test("rejects oversized POST /v1/approvals (64 KiB) and POST /v1/approvals/abandon (4 KiB) with 413 payload-too-large", async () => {
    const h = createHarness();

    // Declared Content-Length over cap
    const declaredApproval = await h.worker.fetch(
      new Request(`${origin}/v1/approvals`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(MAX_APPROVAL_REQUEST_BYTES + 1),
        },
      }),
      h.env,
    );
    await assertRefusal(declaredApproval, 413, "payload-too-large");

    // Streamed body over 64 KiB without Content-Length
    let approvalChunks = 0;
    let approvalCancelled = false;
    const approvalStream = new ReadableStream({
      pull(controller) {
        if (++approvalChunks <= 5) {
          controller.enqueue(new Uint8Array(20 * 1024));
        } else {
          controller.close();
        }
      },
      cancel() {
        approvalCancelled = true;
      },
    });
    const streamedApproval = await h.worker.fetch(
      new Request(`${origin}/v1/approvals`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: approvalStream,
        duplex: "half",
      }),
      h.env,
    );
    await assertRefusal(streamedApproval, 413, "payload-too-large");
    assert.equal(approvalCancelled, true);

    // Abandon over 4 KiB
    const oversizedAbandon = await h.postAbandon(
      undefined,
      "x".repeat(MAX_ABANDON_REQUEST_BYTES + 1),
    );
    await assertRefusal(oversizedAbandon, 413, "payload-too-large");

    assert.deepEqual(h.outbound, [], "no JWKS or GitHub calls on 413");
    assert.deepEqual(h.registrationLookups, []);
  });

  test("rejects oversized POST /webhooks/github (25 MiB) before reading webhook secret", async () => {
    const h = createHarness();
    h.env.GITHUB_WEBHOOK_SECRET = {
      get() {
        assert.fail("must not read secret for oversized webhook");
      },
    };
    const megabyte = 1024 * 1024;
    const declared = await h.worker.fetch(
      new Request(`${origin}/webhooks/github`, {
        method: "POST",
        headers: {
          "x-hub-signature-256": `sha256=${"a".repeat(64)}`,
          "content-length": String(25 * megabyte + 1),
        },
      }),
      h.env,
    );
    assert.equal(declared.status, 413);

    const chunk = new Uint8Array(megabyte);
    let sent = 0;
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) {
        if (++sent <= 27) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const streamed = await h.worker.fetch(
      new Request(`${origin}/webhooks/github`, {
        method: "POST",
        headers: { "x-hub-signature-256": `sha256=${"a".repeat(64)}` },
        body: stream,
        duplex: "half",
      }),
      h.env,
    );
    assert.equal(streamed.status, 413);
    assert.equal(cancelled, true);
  });
});

describe("POST /v1/approvals and POST /v1/approvals/abandon", () => {
  test("authenticates, verifies allowlist, registration, plan and workflow binding, and persists", async () => {
    const h = createHarness();
    const token = await signOidc();
    const response = await h.postApproval(token, approvalExample);
    assert.equal(response.status, 202);
    assert.equal(h.approvalRequests.length, 1);
    assert.deepEqual(h.approvalRequests[0], {
      release: approvalExample.release,
      repositoryId: registration.repositoryId,
      repositoryOwnerId: registration.repositoryOwnerId,
      repositoryFullName: metadata.full_name,
      sha: approvalExample.commit,
      commitSha: approvalExample.commit,
      planJson: canonicalJson(approvalExample.plan),
      stagedJson: canonicalJson(approvalExample.staged),
      buildRunId: Number(releaseProvenance.run_id),
    });

    const abandonToken = await signOidc(abandonProvenance);
    const abandonResponse = await h.postAbandon(abandonToken, abandonExample);
    assert.equal(abandonResponse.status, 202);
    assert.deepEqual(h.abandonRequests, [
      {
        release: abandonExample.release,
        commit: abandonExample.commit,
        actor: abandonProvenance.actor,
      },
    ]);
  });

  test("persists optional draft_release_url and release_notes and refuses foreign release URLs", async () => {
    const h = createHarness();
    const token = await signOidc();
    const draftReleaseUrl = `https://github.com/${metadata.full_name}/releases/tag/untagged-abc123`;
    const releaseNotes = "### Added\n\n- Approval notifications.";

    const okRes = await h.postApproval(token, {
      ...approvalExample,
      draft_release_url: draftReleaseUrl,
      release_notes: releaseNotes,
    });
    assert.equal(okRes.status, 202);
    assert.equal(h.approvalRequests[0].draftReleaseUrl, draftReleaseUrl);
    assert.equal(h.approvalRequests[0].releaseNotes, releaseNotes);

    for (const badUrl of [
      "https://github.com/Other/Repo/releases/tag/untagged-abc123",
      `https://github.com/${metadata.full_name}/issues/1`,
      "https://evil.example/Codertocat/Hello-World/releases/tag/1",
    ]) {
      const badRes = await h.postApproval(token, {
        ...approvalExample,
        draft_release_url: badUrl,
      });
      assert.equal(badRes.status, 400);
      const body = await badRes.json();
      assert.equal(validateRefusal(body), true);
      assert.equal(body.error, "invalid-message");
    }
  });

  test("returns 409 approval-conflict when Durable Object reports conflicting build outputs", async () => {
    const h = createHarness({
      requestApprovalResult: { outcome: "conflict" },
    });
    const response = await h.postApproval(await signOidc(), approvalExample);
    const refusal = await assertRefusal(response, 409, "approval-conflict");
    assert.match(refusal.detail, /0\.6\.0/);
  });

  test("normalizes standalone and combined Worker approval plans before persistence", async () => {
    const standalone = structuredClone(workerApprovalExample);
    const combined = structuredClone(standalone);
    combined.plan.units.push(...approvalExample.plan.units);
    combined.plan.targets = approvalExample.plan.targets;
    combined.plan.hooks = approvalExample.plan.hooks;
    Object.assign(combined.plan.workflows, approvalExample.plan.workflows);
    Object.assign(combined.staged.targets, approvalExample.staged.targets);

    for (const expected of [standalone, combined]) {
      const h = createHarness();
      const payload = structuredClone(expected);
      payload.plan.deploy.config = "wrangler.json";
      payload.plan.extra = "ignored";
      payload.staged.targets["cloudflare-worker"].files[0].extra = "ignored";
      const ref = `refs/tags/${payload.release}`;
      const token = await signOidc({
        ref,
        workflow_ref: `${metadata.full_name}/.github/workflows/release.yml@${ref}`,
        sha: payload.commit,
      });
      assert.equal((await h.postApproval(token, payload)).status, 202);
      assert.equal(h.approvalRequests.length, 1);
      assert.equal(
        h.approvalRequests[0].planJson,
        canonicalJson(expected.plan),
      );
      assert.equal(
        h.approvalRequests[0].stagedJson,
        canonicalJson(expected.staged),
      );
    }
  });

  test("normalizes absent and empty publish-only environments to the stored v1 plan", () => {
    for (const plan of [
      approvalExample.plan,
      { ...approvalExample.plan, environments: [] },
    ]) {
      const result = validateApprovalRequest(
        { ...approvalExample, plan },
        approvalExample.commit,
      );
      assert.equal(result.ok, true);
      assert.equal(result.value.planJson, canonicalJson(approvalExample.plan));
    }
  });

  test("refuses inconsistent deployment plans before persistence", async (t) => {
    const ref = `refs/tags/${workerApprovalExample.release}`;
    const token = await signOidc({
      ref,
      workflow_ref: `${metadata.full_name}/.github/workflows/release.yml@${ref}`,
      sha: workerApprovalExample.commit,
    });
    const cases = [
      [
        "unknown deploy unit",
        /unknown release unit/,
        ({ plan }) => {
          plan.deploy.release_unit = "missing";
        },
      ],
      [
        "production before staging",
        /last deployment environment/,
        ({ plan }) => {
          plan.environments.reverse();
        },
      ],
      [
        "missing deployment workflow",
        /deployed:staging must use/,
        ({ plan }) => {
          delete plan.workflows["deployed:staging"];
        },
      ],
      [
        "incorrect deployment workflow",
        /deployed:production must use/,
        ({ plan }) => {
          plan.workflows["deployed:production"] = "custom.yml";
        },
      ],
      [
        "unplanned deployment workflow",
        /workflows do not match/,
        ({ plan }) => {
          plan.workflows["deployed:preview"] = "deploy-cloudflare-worker.yml";
        },
      ],
      [
        "deployment workflows without a deploy target",
        /workflows do not match/,
        ({ plan }) => {
          delete plan.deploy;
          plan.environments = [];
        },
      ],
      [
        "publish target using the deploy key",
        /shares the deploy target key/,
        ({ plan }) => {
          plan.targets["cloudflare-worker"] = {
            ...approvalExample.plan.targets["github-release"],
            release_unit: plan.deploy.release_unit,
          };
          plan.workflows["smoked:cloudflare-worker"] = "smoke.yml";
          plan.workflows["published:cloudflare-worker"] =
            "publish-github-release.yml";
        },
      ],
      [
        "missing deploy staging key",
        /Missing staged deploy archives/,
        ({ staged }) => {
          delete staged.targets["cloudflare-worker"];
        },
      ],
      [
        "missing environment archive",
        /cloudflare-worker-staging.tar.gz/,
        ({ staged }) => {
          staged.targets["cloudflare-worker"].files.pop();
        },
      ],
      [
        "duplicate environment archive",
        /duplicate staged deploy archive/,
        ({ staged }) => {
          const { files } = staged.targets["cloudflare-worker"];
          files[1] = { ...files[0], sha256: "a".repeat(64) };
        },
      ],
      [
        "extra environment archive",
        /cloudflare-worker-preview.tar.gz/,
        ({ staged }) => {
          const { files } = staged.targets["cloudflare-worker"];
          files.push({ ...files[0], name: "cloudflare-worker-preview.tar.gz" });
        },
      ],
      [
        "unplanned staged target",
        /unknown target npm/,
        ({ staged }) => {
          staged.targets.npm = approvalExample.staged.targets.npm;
        },
      ],
    ];

    for (const [name, detail, mutate] of cases) {
      await t.test(name, async () => {
        const body = structuredClone(workerApprovalExample);
        mutate(body);
        const h = createHarness();
        const response = await h.postApproval(token, body);
        const refusal = await assertRefusal(response, 400, "invalid-message");
        assert.match(refusal.detail, detail);
        assert.deepEqual(h.approvalRequests, []);
      });
    }
  });

  test("accepts github-pages approval plans with or without smoke and refuses mismatches", async (t) => {
    const pagesExample = schema.$defs["approval-request"].examples.find(
      ({ plan }) => plan.deploy?.kind === "github-pages",
    );
    assert.ok(pagesExample);
    const ref = `refs/tags/${pagesExample.release}`;
    const token = await signOidc({
      ref,
      workflow_ref: `${metadata.full_name}/.github/workflows/release.yml@${ref}`,
      sha: pagesExample.commit,
    });

    for (const includeSmoke of [true, false]) {
      const body = structuredClone(pagesExample);
      if (!includeSmoke) {
        delete body.plan.workflows["smoked:github-pages"];
      }
      const h = createHarness();
      const response = await h.postApproval(token, body);
      assert.equal(response.status, 202);
      assert.equal(h.approvalRequests.length, 1);
      const savedPlan = JSON.parse(h.approvalRequests[0].planJson);
      assert.deepEqual(savedPlan.deploy, {
        kind: "github-pages",
        release_unit: "docs-site",
      });
      assert.deepEqual(savedPlan.environments, ["github-pages"]);
      assert.equal("smoked:github-pages" in savedPlan.workflows, includeSmoke);
      const check = buildCheckRunPayload(metadata.full_name, {
        release: body.release,
        repositoryId: metadata.id,
        repositoryOwnerId: metadata.owner.id,
        sha: body.commit,
        commitSha: body.commit,
        planJson: h.approvalRequests[0].planJson,
        stagedJson: h.approvalRequests[0].stagedJson,
        buildRunId: 42,
        state: "waiting",
        dispatchState: "none",
        dispatchAttempts: 0,
        nextAttemptAt: null,
        dispatchError: null,
        dispatchRunId: null,
        dispatchRunUrl: null,
        requestedAt: "2026-12-27T00:00:00Z",
        decidedByLogin: null,
        decidedById: null,
        decidedAt: null,
        checkRunId: null,
        checkRunDirty: true,
      });
      assert.match(check.output.text, /### GitHub Pages deployment/);
      assert.match(check.output.text, /github&#45;pages/);
      assert.match(
        check.output.summary,
        includeSmoke ? /passed smoke testing/ : /completed build and staging/,
      );
    }

    const badCases = [
      [
        "wrong deploy workflow",
        /deployed:github-pages must use deploy-github-pages.yml/,
        ({ plan }) => {
          plan.workflows["deployed:github-pages"] =
            "deploy-cloudflare-worker.yml";
        },
      ],
      [
        "wrong smoke workflow",
        /smoked:github-pages must use smoke.yml/,
        ({ plan }) => {
          plan.workflows["smoked:github-pages"] = "custom-smoke.yml";
        },
      ],
      [
        "missing github-pages archive",
        /Missing staged deploy archives: github-pages\.tar\.gz/,
        ({ staged }) => {
          staged.targets["github-pages"].files = [];
        },
      ],
      [
        "unexpected deploy archive name",
        /Unexpected or duplicate staged deploy archive/,
        ({ staged }) => {
          staged.targets["github-pages"].files[0].name =
            "cloudflare-worker-production.tar.gz";
        },
      ],
    ];
    for (const [name, detail, mutate] of badCases) {
      await t.test(name, async () => {
        const body = structuredClone(pagesExample);
        mutate(body);
        const h = createHarness();
        const response = await h.postApproval(token, body);
        const refusal = await assertRefusal(response, 400, "invalid-message");
        assert.match(refusal.detail, detail);
      });
    }
  });

  test("refuses invalid OIDC tokens with 401 unauthenticated before registration lookup", async (t) => {
    const other = await generateKeyPair("RS256");
    const cases = {
      missing: undefined,
      malformed: "not-a-jwt",
      "wrong signature": await signOidc({}, other.privateKey),
      "missing kid": await signOidc({}, oidcKeys.privateKey, {
        kid: undefined,
      }),
      "wrong alg": await signOidc({}, new Uint8Array(32), { alg: "HS256" }),
      "unknown kid": await signOidc({}, oidcKeys.privateKey, { kid: "nope" }),
      "wrong iss": await signOidc({ iss: "https://example.test" }),
      "wrong aud": await signOidc({ aud: "https://example.test" }),
      expired: await signOidc({ exp: Math.floor(Date.now() / 1000) - 60 }),
      "missing exp": await signOidc({ exp: undefined }),
      "missing owner id": await signOidc({ repository_owner_id: undefined }),
      "unsafe repo id": await signOidc({ repository_id: "9007199254740993" }),
      "unsafe run id": await signOidc({ run_id: "9007199254740993" }),
      "missing workflow_ref": await signOidc({ workflow_ref: undefined }),
    };
    for (const [name, token] of Object.entries(cases)) {
      await t.test(name, async () => {
        const h = createHarness();
        await assertRefusal(
          await h.postApproval(token, approvalExample),
          401,
          "unauthenticated",
        );
        assert.deepEqual(h.registrationLookups, []);
      });
    }
  });

  test("refuses unallowed accounts with 403 account-not-allowed naming the owner ID", async () => {
    for (const allowedAccounts of [undefined, "", "123,bad", "99999"]) {
      const h = createHarness({ allowedAccounts });
      const approvalRes = await h.postApproval(
        await signOidc(),
        approvalExample,
      );
      const approvalBody = await assertRefusal(
        approvalRes,
        403,
        "account-not-allowed",
      );
      assert.ok(
        approvalBody.detail.includes(String(registration.repositoryOwnerId)),
      );
      assert.deepEqual(h.registrationLookups, []);

      const abandonRes = await h.postAbandon(
        await signOidc(abandonProvenance),
        abandonExample,
      );
      const abandonBody = await assertRefusal(
        abandonRes,
        403,
        "account-not-allowed",
      );
      assert.ok(
        abandonBody.detail.includes(String(registration.repositoryOwnerId)),
      );
    }
  });

  test("refuses unregistered repositories and mismatched GitHub metadata with 403 unregistered-repository", async () => {
    const unregistered = createHarness({ registered: false });
    await assertRefusal(
      await unregistered.postApproval(await signOidc(), approvalExample),
      403,
      "unregistered-repository",
    );

    const wrongOwnerMetadata = createHarness({
      githubMetadata: { ...metadata, owner: { id: 999 } },
    });
    await assertRefusal(
      await wrongOwnerMetadata.postApproval(await signOidc(), approvalExample),
      403,
      "unregistered-repository",
    );
  });

  test("refuses malformed payloads, cross-field plan errors, and oversized promote.yml inputs with 400 invalid-message", async (t) => {
    const withPlan = (mutate) => {
      const copy = structuredClone(approvalExample);
      mutate(copy);
      return copy;
    };
    const linuxPath = {
      packages: ["truename"],
      architectures: ["amd64", "arm64"],
      apt: {
        url: "https://packages.example.com/apt",
        suite: "stable",
        component: "main",
        key: "https://packages.example.com/key.asc",
      },
      rpm: { repository_file: "https://packages.example.com/truename.repo" },
      aur: { packages: ["truename-bin"] },
    };

    const cases = [
      ["bad JSON", "{", "application/json"],
      ["wrong Content-Type", approvalExample, "text/plain"],
      [
        "schema violation",
        withPlan((body) => {
          delete body.staged;
        }),
      ],
      [
        "commit mismatch with OIDC sha",
        withPlan((body) => {
          body.commit = "b".repeat(40);
        }),
      ],
      [
        "release tag mismatch with first unit",
        withPlan((body) => {
          body.release = "9.9.9";
        }),
      ],
      [
        "duplicate unit IDs",
        withPlan((body) => {
          body.plan.units.push({ ...body.plan.units[0] });
        }),
      ],
      [
        "target referencing unknown release unit",
        withPlan((body) => {
          body.plan.targets.npm.release_unit = "missing";
        }),
      ],
      [
        "target following unknown target",
        withPlan((body) => {
          body.plan.targets.npm.follows = ["missing"];
        }),
      ],
      [
        "cyclic target follows",
        withPlan((body) => {
          body.plan.targets["github-release"].follows = ["npm"];
        }),
      ],
      [
        "hook referencing unknown release unit",
        withPlan((body) => {
          body.plan.hooks.docs.release_unit = "missing";
        }),
      ],
      [
        "hook following unknown target",
        withPlan((body) => {
          body.plan.hooks.docs.follows = ["missing"];
        }),
      ],
      [
        "missing required workflow step",
        withPlan((body) => {
          delete body.plan.workflows["smoked:npm"];
        }),
      ],
      [
        "unexpected extra workflow step",
        withPlan((body) => {
          body.plan.workflows["ran:extra"] = "extra.yml";
        }),
      ],
      [
        "staged target absent from plan targets",
        withPlan((body) => {
          body.staged.targets.homebrew = { files: [] };
        }),
      ],
      [
        "invalid github-action-major-tag on prerelease",
        withPlan((body) => {
          body.release = "0.6.0-beta.1";
          body.plan.units[0].version = "0.6.0-beta.1";
          body.plan.units[0].tag = "0.6.0-beta.1";
          body.plan.targets.action = {
            kind: "github-action-major-tag",
            release_unit: "truename",
            follows: [],
            consumer_path: { tag: "0" },
          };
          body.plan.workflows["smoked:action"] = "smoke.yml";
          body.plan.workflows["published:action"] = "publish-action.yml";
        }),
      ],
      [
        "invalid github-action-major-tag on 0.y.z release",
        withPlan((body) => {
          body.release = "0.6.0";
          body.plan.units[0].version = "0.6.0";
          body.plan.units[0].tag = "0.6.0";
          body.plan.targets.action = {
            kind: "github-action-major-tag",
            release_unit: "truename",
            follows: [],
            consumer_path: { tag: "0" },
          };
          body.plan.workflows["smoked:action"] = "smoke.yml";
          body.plan.workflows["published:action"] = "publish-action.yml";
        }),
      ],
      [
        "mismatched github-action-major-tag value",
        withPlan((body) => {
          body.release = "1.6.0";
          body.plan.units[0].version = "1.6.0";
          body.plan.units[0].tag = "1.6.0";
          body.plan.targets.action = {
            kind: "github-action-major-tag",
            release_unit: "truename",
            follows: [],
            consumer_path: { tag: "2" },
          };
          body.plan.workflows["smoked:action"] = "smoke.yml";
          body.plan.workflows["published:action"] = "publish-action.yml";
        }),
      ],
      [
        "devcontainer-feature namespace carrying the registry",
        withPlan((body) => {
          body.plan.targets["devcontainer-feature"] = {
            kind: "devcontainer-feature",
            release_unit: "truename",
            follows: ["npm"],
            consumer_path: {
              registry: "ghcr.io",
              namespace: "ghcr.io/wyrd-company/truename-features",
              feature_id: "truename",
            },
          };
          body.plan.workflows["smoked:devcontainer-feature"] = "smoke.yml";
          body.plan.workflows["published:devcontainer-feature"] =
            "publish-devcontainer-feature.yml";
        }),
      ],
      [
        "linux-packages target that does not follow the GitHub Release",
        withPlan((body) => {
          body.plan.targets["linux-packages"] = {
            kind: "linux-packages",
            release_unit: "truename",
            follows: ["npm"],
            consumer_path: linuxPath,
          };
          body.plan.workflows["smoked:linux-packages"] = "smoke.yml";
          body.plan.workflows["published:linux-packages"] =
            "publish-linux-packages.yml";
        }),
      ],
    ];

    // Construct a request under 64 KiB raw JSON whose JSON-escaped promote.yml
    // dispatch inputs exceed 65,535 characters.
    const bigStaged = withPlan((body) => {
      const files = [];
      for (let i = 0; i < 575; i += 1) {
        files.push({
          name: `artifact-${String(i).padStart(4, "0")}.tar.gz`,
          sha256: "a".repeat(64),
        });
      }
      body.staged.targets["github-release"].files = files;
    });
    const rawSize = new TextEncoder().encode(JSON.stringify(bigStaged)).length;
    assert.ok(
      rawSize <= MAX_APPROVAL_REQUEST_BYTES,
      `fixture raw size ${rawSize} must fit under 64 KiB`,
    );
    const escapedInputsLength = JSON.stringify({
      release: bigStaged.release,
      plan: canonicalJson(bigStaged.plan),
      commit: bigStaged.commit,
      staged: canonicalJson(bigStaged.staged),
    }).length;
    assert.ok(
      escapedInputsLength > MAX_WORKFLOW_DISPATCH_INPUTS_CHARS,
      `fixture inputs length ${escapedInputsLength} must exceed 65,535`,
    );
    cases.push(["promote.yml inputs exceeding 65,535 chars", bigStaged]);

    for (const [name, payload, contentType] of cases) {
      await t.test(name, async () => {
        const h = createHarness();
        const response = await h.postApproval(
          await signOidc(),
          payload,
          contentType,
        );
        await assertRefusal(response, 400, "invalid-message");
        assert.deepEqual(h.approvalRequests, []);
        assert.deepEqual(
          h.outbound,
          [[`${issuer}/.well-known/jwks`, "GET"]],
          "does not call GitHub metadata on invalid payload",
        );
      });
    }

    // Valid prefixed github-action-major-tag passes validation from 1.0.0 onward.
    const prefixedAction = withPlan((body) => {
      body.release = "action@1.6.0";
      body.plan.units[0].version = "1.6.0";
      body.plan.units[0].tag = "action@1.6.0";
      body.plan.targets.action = {
        kind: "github-action-major-tag",
        release_unit: "truename",
        follows: [],
        consumer_path: { tag: "action@1" },
      };
      body.plan.workflows["smoked:action"] = "smoke.yml";
      body.plan.workflows["published:action"] = "publish-action.yml";
    });
    assert.equal(
      validateApprovalRequest(prefixedAction, prefixedAction.commit).ok,
      true,
    );

    // A Dev Container Feature that follows npm keeps its consumer path, less
    // the members promote.yml does not read.
    const featurePath = {
      registry: "ghcr.io",
      namespace: "wyrd-company/truename-features",
      feature_id: "truename",
    };
    const feature = {
      kind: "devcontainer-feature",
      release_unit: "truename",
      follows: ["npm"],
    };
    const withFeature = withPlan((body) => {
      body.plan.targets["devcontainer-feature"] = {
        ...feature,
        consumer_path: { ...featurePath, extra_cp: "ignored" },
      };
      body.plan.workflows["smoked:devcontainer-feature"] = "smoke.yml";
      body.plan.workflows["published:devcontainer-feature"] =
        "publish-devcontainer-feature.yml";
      body.staged.targets["devcontainer-feature"] = {
        files: [
          {
            name: "intentional-release-devcontainer-feature.json",
            sha256: "a".repeat(64),
          },
        ],
      };
    });
    const accepted = validateApprovalRequest(withFeature, withFeature.commit);
    assert.equal(accepted.ok, true);
    assert.deepEqual(
      JSON.parse(accepted.value.planJson).targets["devcontainer-feature"],
      { ...feature, consumer_path: featurePath },
    );

    // A Linux packages target keeps everything the promotion checks: which
    // packages, for which architectures, from which repositories.
    const linux = {
      kind: "linux-packages",
      release_unit: "truename",
      follows: ["github-release"],
    };
    const withLinux = (consumer_path) =>
      withPlan((body) => {
        body.plan.targets["linux-packages"] = { ...linux, consumer_path };
        body.plan.workflows["smoked:linux-packages"] = "smoke.yml";
        body.plan.workflows["published:linux-packages"] =
          "publish-linux-packages.yml";
      });
    const { rpm, aur, ...aptOnly } = linuxPath;
    for (const [sent, kept] of [
      [
        {
          ...linuxPath,
          extra_cp: "ignored",
          apt: { ...linuxPath.apt, extra: 1 },
          rpm: { ...rpm, extra: 1 },
          aur: { ...aur, extra: 1 },
        },
        linuxPath,
      ],
      [aptOnly, aptOnly],
    ]) {
      const body = withLinux(sent);
      const result = validateApprovalRequest(body, body.commit);
      assert.equal(result.ok, true);
      assert.deepEqual(
        JSON.parse(result.value.planJson).targets["linux-packages"],
        { ...linux, consumer_path: kept },
      );
    }

    // Unrecognized nested members are stripped so normalized planJson and stagedJson match.
    const withUnrecognized = withPlan((body) => {
      body.extra_top = true;
      body.plan.extra_plan = "ignored";
      body.plan.units[0].extra_unit = 1;
      body.plan.targets.npm.extra_target = "ignored";
      body.plan.targets.npm.consumer_path.extra_cp = "ignored";
      body.plan.hooks.docs.extra_hook = "ignored";
      body.staged.extra_staged = "ignored";
      body.staged.targets.npm.extra_target = "ignored";
      body.staged.targets.npm.files[0].media_type = "application/gzip";
    });
    const baseline = validateApprovalRequest(
      approvalExample,
      approvalExample.commit,
    );
    const stripped = validateApprovalRequest(
      withUnrecognized,
      withUnrecognized.commit,
    );
    assert.equal(baseline.ok, true);
    assert.equal(stripped.ok, true);
    assert.deepEqual(stripped.value, baseline.value);
  });

  test("enforces exact workflow_ref and ref binding on both workflow routes", async (t) => {
    const approvalWrong = {
      "wrong workflow file": {
        workflow_ref: `${metadata.full_name}/.github/workflows/promote.yml@refs/tags/${approvalExample.release}`,
      },
      "wrong repository": {
        workflow_ref: `Other/Repo/.github/workflows/release.yml@refs/tags/${approvalExample.release}`,
      },
      "wrong tag": {
        workflow_ref: `${metadata.full_name}/.github/workflows/release.yml@refs/tags/9.9.9`,
        ref: "refs/tags/9.9.9",
      },
      "branch ref instead of tag": {
        workflow_ref: `${metadata.full_name}/.github/workflows/release.yml@refs/heads/main`,
        ref: "refs/heads/main",
      },
    };
    for (const [name, claims] of Object.entries(approvalWrong)) {
      await t.test(`POST /v1/approvals rejects ${name}`, async () => {
        const h = createHarness();
        await assertRefusal(
          await h.postApproval(await signOidc(claims), approvalExample),
          403,
          "workflow-not-allowed",
        );
      });
    }

    const abandonWrong = {
      "wrong workflow file": {
        ...abandonProvenance,
        workflow_ref: `${metadata.full_name}/.github/workflows/release.yml@refs/heads/main`,
      },
      "non-default branch": {
        ...abandonProvenance,
        workflow_ref: `${metadata.full_name}/.github/workflows/abandon.yml@refs/heads/other`,
        ref: "refs/heads/other",
      },
      "tag ref instead of default branch": {
        ...abandonProvenance,
        workflow_ref: `${metadata.full_name}/.github/workflows/abandon.yml@refs/tags/0.6.0`,
        ref: "refs/tags/0.6.0",
      },
    };
    for (const [name, claims] of Object.entries(abandonWrong)) {
      await t.test(`POST /v1/approvals/abandon rejects ${name}`, async () => {
        const h = createHarness();
        await assertRefusal(
          await h.postAbandon(await signOidc(claims), abandonExample),
          403,
          "workflow-not-allowed",
        );
      });
    }
  });

  test("sanitizes dependency failure logs without leaking tokens or secrets", async (t) => {
    const logs = t.mock.method(console, "error", () => {});
    const h = createHarness({ failJwks: true });
    const token = await signOidc();
    const response = await h.postApproval(token, approvalExample);
    assert.equal(response.status, 503);
    const logged = JSON.stringify(logs.mock.calls[0]?.arguments ?? []);
    assert.ok(logged.includes("GitHub signing keys returned HTTP 503"));
    assert.ok(!logged.includes(token));
  });
});

describe("POST /webhooks/github", () => {
  test("verifies HMAC-SHA256 signature and required headers", async () => {
    const h = createHarness();
    const raw = JSON.stringify(installed);
    assert.equal(
      (await h.postWebhook("installation", raw, { unsigned: true })).status,
      401,
    );
    assert.equal(
      (
        await h.postWebhook("installation", `${raw} `, {
          signature: signWebhook(raw),
        })
      ).status,
      401,
    );
    assert.equal(
      (await h.postWebhook("installation", "{bad-json")).status,
      400,
    );
    assert.equal((await h.postWebhook("ping", { zen: "hi" })).status, 204);
    assert.deepEqual(h.registrationChanges, []);
  });

  test("enforces fail-closed allowlist on registrations while always processing uninstalls and removals", async () => {
    const disallowed = createHarness({ allowedAccounts: "99999" });
    const createRes = await disallowed.postWebhook("installation", installed);
    const body = await assertRefusal(createRes, 403, "account-not-allowed");
    assert.ok(body.detail.includes(String(registration.repositoryOwnerId)));
    const addRes = await disallowed.postWebhook(
      "installation_repositories",
      repositoriesAdded,
    );
    await assertRefusal(addRes, 403, "account-not-allowed");
    assert.deepEqual(disallowed.registrationChanges, []);

    // Uninstall and repository removal ALWAYS proceed even when allowlist is unset!
    const emptyAllowlist = createHarness({ allowedAccounts: "" });
    assert.equal(
      (
        await emptyAllowlist.postWebhook(
          "installation_repositories",
          repositoriesRemoved,
        )
      ).status,
      204,
    );
    assert.equal(
      (await emptyAllowlist.postWebhook("installation", uninstalled)).status,
      204,
    );
    assert.deepEqual(
      emptyAllowlist.registrationChanges.map((entry) => entry.change.action),
      ["remove-repositories", "uninstall"],
    );
  });

  test("validates button actions, sender type/ghost, allowlist, registration, superseded checks, and collaborator permission", async () => {
    // Unknown button identifier -> 204
    const h = createHarness();
    assert.equal(
      (
        await h.postWebhook("check_run", {
          ...approvePressed,
          requested_action: { identifier: "unknown" },
        })
      ).status,
      204,
    );

    // Non-User and ghost -> 403 before DO or GitHub
    for (const sender of [
      { ...approvePressed.sender, type: "Bot" },
      { ...approvePressed.sender, login: "ghost" },
      { ...approvePressed.sender, login: "GHOST" },
    ]) {
      const res = await h.postWebhook("check_run", {
        ...approvePressed,
        sender,
      });
      assert.equal(res.status, 403);
    }
    assert.deepEqual(h.outbound, []);
    assert.deepEqual(h.buttonActions, []);

    // Disallowed account -> 403 account-not-allowed
    const unallowed = createHarness({ allowedAccounts: "111" });
    await assertRefusal(
      await unallowed.postWebhook("check_run", approvePressed),
      403,
      "account-not-allowed",
    );
    assert.deepEqual(unallowed.outbound, []);

    // Unregistered repo -> 403
    const unregistered = createHarness({ registered: false });
    assert.equal(
      (await unregistered.postWebhook("check_run", approvePressed)).status,
      403,
    );

    // Superseded check run ID -> 204 ignored without calling GitHub
    const superseded = createHarness({
      checkRunInspection: { status: "unknown" },
    });
    assert.equal(
      (await superseded.postWebhook("check_run", approvePressed)).status,
      204,
    );
    assert.deepEqual(superseded.outbound, []);

    // Duplicate delivery -> 202 without calling GitHub
    const duplicate = createHarness({
      checkRunInspection: { status: "duplicate" },
    });
    assert.equal(
      (await duplicate.postWebhook("check_run", approvePressed)).status,
      202,
    );
    assert.deepEqual(duplicate.outbound, []);

    // Read-only collaborator, 404, mismatched user.id -> 403
    for (const opts of [
      { permission: "read" },
      { permissionStatus: 404 },
      { permissionUserId: approvePressed.sender.id + 1 },
    ]) {
      const denied = createHarness(opts);
      assert.equal(
        (await denied.postWebhook("check_run", approvePressed)).status,
        403,
      );
      assert.deepEqual(denied.buttonActions, []);
    }

    // Write and admin collaborators -> 202 for approve, abandon, retry
    for (const [permission, payload, expectedAction] of [
      ["write", approvePressed, "approve"],
      ["admin", abandonPressed, "abandon"],
      ["write", retryPressed, "retry"],
    ]) {
      const allowed = createHarness({ permission });
      assert.equal(
        (await allowed.postWebhook("check_run", payload)).status,
        202,
      );
      assert.equal(allowed.buttonActions.length, 1);
      assert.equal(allowed.buttonActions[0].action, expectedAction);
      assert.deepEqual(allowed.buttonActions[0].actor, {
        login: payload.sender.login,
        id: payload.sender.id,
      });
    }
  });

  test("returns 502 on collaborator permission upstream failure and logs sanitized cause", async (t) => {
    const logs = t.mock.method(console, "error", () => {});
    const failing = createHarness({ permissionStatus: 503 });
    assert.equal(
      (await failing.postWebhook("check_run", approvePressed)).status,
      502,
    );
    assert.deepEqual(failing.buttonActions, []);
    assert.deepEqual(logs.mock.calls[0]?.arguments, [
      "GitHub webhook failed",
      {
        step: "collaborator permission",
        cause: "GitHub collaborator permission returned HTTP 503",
      },
    ]);
  });
});

describe("check run payloads and GitHub App JWT signing", () => {
  test("renders completed check runs for every approval state with valid GitHub action limits", () => {
    const base = {
      release: "0.6.0",
      repositoryId: registration.repositoryId,
      repositoryOwnerId: registration.repositoryOwnerId,
      sha: approvalExample.commit,
      commitSha: approvalExample.commit,
      planJson: canonicalJson(approvalExample.plan),
      stagedJson: canonicalJson(approvalExample.staged),
      buildRunId: 12345,
      state: "waiting",
      dispatchState: "none",
      dispatchAttempts: 0,
      nextAttemptAt: null,
      dispatchError: null,
      dispatchRunId: null,
      dispatchRunUrl: null,
      requestedAt: "2026-12-20T18:00:00Z",
      decidedByLogin: null,
      decidedById: null,
      decidedAt: null,
      checkRunId: null,
      checkRunDirty: true,
    };

    const waiting = buildCheckRunPayload(metadata.full_name, base);
    assert.equal(waiting.name, "Intentional Release");
    assert.equal(waiting.head_sha, base.sha);
    assert.equal(waiting.status, "completed");
    assert.equal(waiting.conclusion, "action_required");
    assert.deepEqual(
      waiting.actions.map((a) => a.identifier),
      ["approve", "abandon"],
    );
    assert.match(
      waiting.output.text,
      /truename&#45;linux&#45;x86&#95;64&#46;tar&#46;gz/,
    );
    assert.match(
      waiting.output.text,
      /3f2a9c4e1b7d8a6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a21/,
    );

    const approvedDispatched = buildCheckRunPayload(metadata.full_name, {
      ...base,
      state: "approved",
      dispatchState: "dispatched",
      decidedByLogin: "alice",
      decidedById: 7,
      decidedAt: "2026-12-20T18:05:00Z",
      dispatchRunId: 88888,
      dispatchRunUrl:
        "https://github.com/Codertocat/Hello-World/actions/runs/88888",
    });
    assert.equal(approvedDispatched.conclusion, "success");
    assert.deepEqual(approvedDispatched.actions, []);
    assert.match(approvedDispatched.output.summary, /alice/);
    assert.match(approvedDispatched.output.summary, /actions\/runs\/88888/);

    const approvedUnconfirmed = buildCheckRunPayload(metadata.full_name, {
      ...base,
      state: "approved",
      dispatchState: "unconfirmed",
      decidedByLogin: "alice",
      decidedById: 7,
      decidedAt: "2026-12-20T18:05:00Z",
      dispatchError: "Timed out waiting for GitHub",
    });
    assert.equal(approvedUnconfirmed.conclusion, "failure");
    assert.deepEqual(
      approvedUnconfirmed.actions.map((a) => a.identifier),
      ["retry", "abandon"],
    );

    const abandonedDispatched = buildCheckRunPayload(metadata.full_name, {
      ...base,
      state: "abandoned",
      dispatchState: "dispatched",
      decidedByLogin: "alice",
      decidedById: 7,
      decidedAt: "2026-12-20T18:05:00Z",
    });
    assert.equal(abandonedDispatched.conclusion, "neutral");
    assert.deepEqual(abandonedDispatched.actions, []);

    const abandonedFailed = buildCheckRunPayload(metadata.full_name, {
      ...base,
      state: "abandoned",
      dispatchState: "failed",
      decidedByLogin: "alice",
      decidedById: 7,
      decidedAt: "2026-12-20T18:05:00Z",
      dispatchError: "HTTP 404: Not Found",
    });
    assert.equal(abandonedFailed.conclusion, "failure");
    assert.deepEqual(
      abandonedFailed.actions.map((a) => a.identifier),
      ["retry"],
    );

    const approvedPending = buildCheckRunPayload(metadata.full_name, {
      ...base,
      state: "approved",
      dispatchState: "pending",
      decidedByLogin: "alice",
      decidedById: 7,
      decidedAt: "2026-12-20T18:05:00Z",
      nextAttemptAt: Date.parse("2026-12-20T18:35:00Z"),
      dispatchError: "GitHub rate limited the workflow dispatch.",
    });
    assert.equal(approvedPending.conclusion, "neutral");
    assert.deepEqual(approvedPending.actions, []);
    assert.match(approvedPending.output.summary, /alice/);
    assert.match(approvedPending.output.summary, /scheduled for retry/);

    const abandonedPending = buildCheckRunPayload(metadata.full_name, {
      ...base,
      state: "abandoned",
      dispatchState: "pending",
      decidedByLogin: "alice",
      decidedById: 7,
      decidedAt: "2026-12-20T18:05:00Z",
      nextAttemptAt: Date.parse("2026-12-20T18:35:00Z"),
      dispatchError: "GitHub rate limited the workflow dispatch.",
    });
    assert.equal(abandonedPending.conclusion, "neutral");
    assert.deepEqual(abandonedPending.actions, []);
    assert.match(abandonedPending.output.summary, /scheduled for retry/);

    for (const payload of [
      waiting,
      approvedPending,
      approvedDispatched,
      approvedUnconfirmed,
      abandonedPending,
      abandonedDispatched,
      abandonedFailed,
    ]) {
      assert.ok(payload.actions.length <= 3);
      for (const action of payload.actions) {
        assert.ok(action.label.length <= 20, action.label);
        assert.ok(action.description.length <= 40, action.description);
        assert.ok(action.identifier.length <= 20, action.identifier);
      }
    }

    // Without draftReleaseUrl or releaseNotes, waiting falls back to Releases link.
    assert.match(
      waiting.output.summary,
      /\[GitHub Releases\]\(https:\/\/github\.com\/Codertocat\/Hello-World\/releases\)/,
    );
    assert.doesNotMatch(waiting.output.text, /### Release notes/);

    // With draftReleaseUrl and releaseNotes (including fenced backticks),
    // waiting links the draft release and wraps notes in a wider fence.
    const draftUrl =
      "https://github.com/Codertocat/Hello-World/releases/tag/untagged-999";
    const waitingWithNotes = buildCheckRunPayload(metadata.full_name, {
      ...base,
      draftReleaseUrl: draftUrl,
      releaseNotes: "### Changed\n\n```sh\necho @everyone\n```",
    });
    assert.match(
      waitingWithNotes.output.summary,
      new RegExp(
        `\\[draft release\\]\\(${draftUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`,
      ),
    );
    assert.match(
      waitingWithNotes.output.text,
      /### Release notes\n````markdown/,
    );
    assert.match(waitingWithNotes.output.text, /echo @everyone/);
    assert.match(
      waitingWithNotes.output.text,
      new RegExp(
        `\\[Draft GitHub Release\\]\\(${draftUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`,
      ),
    );

    // Foreign draft URLs are ignored defensively during rendering.
    const foreignDraft = buildCheckRunPayload(metadata.full_name, {
      ...base,
      draftReleaseUrl: "https://evil.example/phish",
    });
    assert.doesNotMatch(foreignDraft.output.summary, /evil\.example/);
    assert.doesNotMatch(foreignDraft.output.text, /evil\.example/);

    // Release notes are budgeted against remaining space so a large staged-file
    // list (e.g. 371 files) is never truncated by inline release notes.
    const manyFiles = Array.from({ length: 371 }, (_, index) => ({
      name: `artifact-${String(index).padStart(3, "0")}.tar.gz`,
      sha256: "a".repeat(64),
    }));
    const manyFilesCheck = buildCheckRunPayload(metadata.full_name, {
      ...base,
      stagedJson: canonicalJson({
        targets: { "github-release": { files: manyFiles } },
      }),
      draftReleaseUrl: draftUrl,
      releaseNotes: "### Changes\n\n- Detailed release notes.\n".repeat(300),
    });
    assert.ok(manyFilesCheck.output.text.length <= 65_000);
    assert.doesNotMatch(
      manyFilesCheck.output.text,
      /Output truncated to fit GitHub's check run size limit/,
    );
    assert.match(manyFilesCheck.output.text, /artifact&#45;000&#46;tar&#46;gz/);
    assert.match(manyFilesCheck.output.text, /artifact&#45;370&#46;tar&#46;gz/);
    assert.match(
      manyFilesCheck.output.summary,
      new RegExp(
        `\\[draft release\\]\\(${draftUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`,
      ),
    );
  });

  test("builds concise approval-wait notifications and classifies webhook responses", async () => {
    const draftUrl =
      "https://github.com/Codertocat/Hello-World/releases/tag/untagged-999";
    const payload = buildApprovalWaitingNotification({
      fullName: metadata.full_name,
      release: "0.6.0",
      commitSha: approvalExample.commit,
      checkRunId: 5001,
      buildRunId: 12345,
      draftReleaseUrl: draftUrl,
      releaseNotes: "### Added\n\n- Support for approval alerts.\n".repeat(40),
    });
    assert.equal(payload.event, "approval.waiting");
    assert.equal(payload.repository, metadata.full_name);
    assert.equal(payload.release, "0.6.0");
    assert.equal(
      payload.check_run_url,
      "https://github.com/Codertocat/Hello-World/runs/5001",
    );
    assert.equal(
      payload.build_run_url,
      "https://github.com/Codertocat/Hello-World/actions/runs/12345",
    );
    assert.equal(payload.draft_release_url, draftUrl);
    assert.ok(payload.release_notes_summary.endsWith("..."));
    assert.ok(payload.content.length < 2000);
    assert.equal(payload.text, payload.content);

    const badScheme = await sendApprovalNotification(
      "http://notify.example.test/hook",
      payload,
      AbortSignal.timeout(5_000),
    );
    assert.equal(badScheme.outcome, "refused");

    const sent = await sendApprovalNotification(
      "https://notify.example.test/hook",
      payload,
      AbortSignal.timeout(5_000),
      async () => new Response(null, { status: 204 }),
    );
    assert.deepEqual(sent, { outcome: "sent" });

    const refused = await sendApprovalNotification(
      "https://notify.example.test/hook",
      payload,
      AbortSignal.timeout(5_000),
      async () => new Response("bad payload", { status: 400 }),
    );
    assert.equal(refused.outcome, "refused");

    const rateLimited = await sendApprovalNotification(
      "https://notify.example.test/hook",
      payload,
      AbortSignal.timeout(5_000),
      async () =>
        new Response("slow down", {
          status: 429,
          headers: { "retry-after": "12" },
        }),
    );
    assert.equal(rateLimited.outcome, "retry");
    assert.equal(rateLimited.retryAfterSeconds, 12);

    const networkErr = await sendApprovalNotification(
      "https://notify.example.test/hook",
      payload,
      AbortSignal.timeout(5_000),
      async () => {
        throw new TypeError("connection reset");
      },
    );
    assert.equal(networkErr.outcome, "retry");
  });

  test("validates release-approval/3 PyPI and NuGet targets, preserves consumer_path, and rejects normalized duplicates and wrong publish workflows", () => {
    const pypiExample = schema.$defs["approval-request"].examples.find(
      ({ plan }) => plan.targets?.pypi?.kind === "pypi",
    );
    const nugetExample = schema.$defs["approval-request"].examples.find(
      ({ plan }) => plan.targets?.nuget?.kind === "nuget",
    );
    assert.ok(pypiExample, "v3 schema carries a PyPI approval example");
    assert.ok(nugetExample, "v3 schema carries a NuGet approval example");

    const pypiOk = validateApprovalRequest(pypiExample, pypiExample.commit);
    assert.equal(pypiOk.ok, true);
    assert.deepEqual(
      JSON.parse(pypiOk.value.planJson).targets.pypi.consumer_path,
      {
        packages: ["sample-sdk"],
        registry: "https://pypi.org",
      },
    );

    const testPypi = structuredClone(pypiExample);
    testPypi.plan.targets.pypi.consumer_path.registry = "https://test.pypi.org";
    assert.equal(validateApprovalRequest(testPypi, testPypi.commit).ok, true);

    const nugetOk = validateApprovalRequest(nugetExample, nugetExample.commit);
    assert.equal(nugetOk.ok, true);
    assert.deepEqual(
      JSON.parse(nugetOk.value.planJson).targets.nuget.consumer_path,
      {
        packages: ["Community.NServiceBus.Transport.Nats"],
        registry: "https://api.nuget.org/v3/index.json",
      },
    );

    const pypiDup = structuredClone(pypiExample);
    pypiDup.plan.targets.pypi.consumer_path.packages = [
      "Sample-SDK",
      "sample_sdk",
    ];
    const pypiDupResult = validateApprovalRequest(pypiDup, pypiDup.commit);
    assert.equal(pypiDupResult.ok, false);
    assert.match(pypiDupResult.detail, /PEP 503/);

    const pypiWrongWorkflow = structuredClone(pypiExample);
    pypiWrongWorkflow.plan.workflows["published:pypi"] = "publish-npm.yml";
    const pypiWrongWfResult = validateApprovalRequest(
      pypiWrongWorkflow,
      pypiWrongWorkflow.commit,
    );
    assert.equal(pypiWrongWfResult.ok, false);
    assert.match(pypiWrongWfResult.detail, /publish-pypi\.yml/);

    const nugetDup = structuredClone(nugetExample);
    nugetDup.plan.targets.nuget.consumer_path.packages = ["Foo.Bar", "foo.bar"];
    const nugetDupResult = validateApprovalRequest(nugetDup, nugetDup.commit);
    assert.equal(nugetDupResult.ok, false);
    assert.match(nugetDupResult.detail, /duplicate NuGet/);

    const nugetWrongWorkflow = structuredClone(nugetExample);
    nugetWrongWorkflow.plan.workflows["published:nuget"] = "publish-npm.yml";
    const nugetWrongWfResult = validateApprovalRequest(
      nugetWrongWorkflow,
      nugetWrongWorkflow.commit,
    );
    assert.equal(nugetWrongWfResult.ok, false);
    assert.match(nugetWrongWfResult.detail, /publish-nuget\.yml/);

    const pypiBadRegistry = structuredClone(pypiExample);
    pypiBadRegistry.plan.targets.pypi.consumer_path.registry =
      "https://example.com";
    assert.equal(
      validateApprovalRequest(pypiBadRegistry, pypiBadRegistry.commit).ok,
      false,
    );

    const nugetBadRegistry = structuredClone(nugetExample);
    nugetBadRegistry.plan.targets.nuget.consumer_path.registry =
      "https://example.com/v3/index.json";
    assert.equal(
      validateApprovalRequest(nugetBadRegistry, nugetBadRegistry.commit).ok,
      false,
    );
  });

  test("validates release-approval/4 Scoop, WinGet, and Chocolatey targets and rejects prereleases, missing github-release follows, duplicates, and wrong publish workflows", () => {
    const scoopExample = schema.$defs["approval-request"].examples.find(
      ({ plan }) => plan.targets?.scoop?.kind === "scoop",
    );
    const wingetExample = schema.$defs["approval-request"].examples.find(
      ({ plan }) => plan.targets?.winget?.kind === "winget",
    );
    const chocoExample = schema.$defs["approval-request"].examples.find(
      ({ plan }) => plan.targets?.chocolatey?.kind === "chocolatey",
    );
    assert.ok(scoopExample, "v4 schema carries a Scoop approval example");
    assert.ok(wingetExample, "v4 schema carries a WinGet approval example");
    assert.ok(chocoExample, "v4 schema carries a Chocolatey approval example");

    const scoopOk = validateApprovalRequest(scoopExample, scoopExample.commit);
    assert.equal(scoopOk.ok, true);
    assert.deepEqual(
      JSON.parse(scoopOk.value.planJson).targets.scoop.consumer_path,
      {
        path: "bucket/intentional.json",
        repository: "wyrd-company/scoop-tools",
      },
    );

    const wingetOk = validateApprovalRequest(
      wingetExample,
      wingetExample.commit,
    );
    assert.equal(wingetOk.ok, true);
    assert.deepEqual(
      JSON.parse(wingetOk.value.planJson).targets.winget.consumer_path,
      {
        package_identifier: "WyrdCompany.Intentional",
        repository: "microsoft/winget-pkgs",
      },
    );

    const chocoOk = validateApprovalRequest(chocoExample, chocoExample.commit);
    assert.equal(chocoOk.ok, true);
    assert.deepEqual(
      JSON.parse(chocoOk.value.planJson).targets.chocolatey.consumer_path,
      {
        packages: ["intentional"],
        registry: "https://community.chocolatey.org/api/v2/",
      },
    );

    for (const [kind, example] of [
      ["scoop", scoopExample],
      ["winget", wingetExample],
      ["chocolatey", chocoExample],
    ]) {
      const noFollow = structuredClone(example);
      noFollow.plan.targets[kind].follows = [];
      const noFollowRes = validateApprovalRequest(noFollow, noFollow.commit);
      assert.equal(noFollowRes.ok, false);
      assert.match(noFollowRes.detail, /follow the GitHub Release/);

      const prerelease = structuredClone(example);
      prerelease.release = "0.8.0-beta.1";
      prerelease.plan.units[0].version = "0.8.0-beta.1";
      prerelease.plan.units[0].tag = "0.8.0-beta.1";
      const preRes = validateApprovalRequest(prerelease, prerelease.commit);
      assert.equal(preRes.ok, false);
      assert.match(preRes.detail, /cannot publish prerelease/);

      const wrongWf = structuredClone(example);
      wrongWf.plan.workflows[`published:${kind}`] = "publish-npm.yml";
      const wfRes = validateApprovalRequest(wrongWf, wrongWf.commit);
      assert.equal(wfRes.ok, false);
      assert.match(wfRes.detail, new RegExp(`publish-${kind}\\.yml`));
    }

    const chocoDup = structuredClone(chocoExample);
    chocoDup.plan.targets.chocolatey.consumer_path.packages = [
      "Intentional",
      "intentional",
    ];
    const chocoDupRes = validateApprovalRequest(chocoDup, chocoDup.commit);
    assert.equal(chocoDupRes.ok, false);
    assert.match(chocoDupRes.detail, /duplicate Chocolatey/);

    const chocoBadReg = structuredClone(chocoExample);
    chocoBadReg.plan.targets.chocolatey.consumer_path.registry =
      "https://example.com/api/v2/";
    assert.equal(
      validateApprovalRequest(chocoBadReg, chocoBadReg.commit).ok,
      false,
    );
  });

  test("signs valid RS256 App JWTs for both PKCS#1 and PKCS#8 keys", async () => {
    for (const keyPem of [appKeyPkcs1, appKeyPkcs8]) {
      const app = createGitHubApp(
        {
          GITHUB_APP_ID: "6078318",
          GITHUB_APP_PRIVATE_KEY: { get: async () => keyPem },
        },
        async (url, init) => {
          if (String(url).endsWith("/access_tokens")) {
            const [header, claims, sig] = init.headers.authorization
              .slice("Bearer ".length)
              .split(".");
            assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), {
              alg: "RS256",
              typ: "JWT",
            });
            const decoded = JSON.parse(Buffer.from(claims, "base64url"));
            assert.equal(decoded.iss, "6078318");
            assert.ok(
              verify(
                "sha256",
                Buffer.from(`${header}.${claims}`),
                appRsa.publicKey,
                Buffer.from(sig, "base64url"),
              ),
            );
            return Response.json({ token: "ok-token" }, { status: 201 });
          }
          return Response.json(metadata);
        },
      );
      assert.deepEqual(await app.getRepository(registration), {
        fullName: metadata.full_name,
        defaultBranch: metadata.default_branch,
      });
    }
  });
});
