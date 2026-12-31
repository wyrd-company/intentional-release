// HTTP route handlers for template updates:
// - POST /webhooks/template-releases
// - POST|DELETE /v1/template-updates/subscriptions
// - POST /v1/template-updates/sessions
// - GET  /v1/template-updates/sessions/<session_id>
// - POST /v1/template-updates/sessions/<session_id>/next-batch
// - POST /v1/template-updates/sessions/<session_id>/complete
// - GET  /auth/github/login, GET /auth/github/callback, POST /auth/logout
// - GET  /updates/assets/ui.css, GET /updates/assets/ui.js
// - GET  /updates/subscriptions/<repository_id>, POST /updates/subscriptions/<repository_id>/unsubscribe
// - GET  /updates/<session_id>, GET /updates/<session_id>/status, POST /updates/<session_id>/answers, POST /updates/<session_id>/retry

import { accountNotAllowedDetail, isAccountAllowed } from "./allowlist.ts";
import { DependencyFailure, logDependencyFailure } from "./failures.ts";
import { createGitHubApp } from "./github/app.ts";
import { readSecret } from "./github/secrets.ts";
import type { WorkflowIdentity } from "./oidc.ts";
import type { Registration } from "./registrations.ts";
import { readLimitedBody } from "./request-body.ts";
import { SPAN_CLIENT, type Span, traced } from "./telemetry.ts";
import {
  createCsrfToken,
  handleOAuthCallback,
  handleOAuthLogin,
  handleOAuthLogout,
  readBrowserSession,
  verifyCsrfToken,
} from "./template-updates-auth.ts";
import {
  type BatchSchema,
  parseBatchFormData,
  validateBatchSubmission,
} from "./template-updates-schema.ts";
import {
  renderGenericErrorPage,
  renderSessionPage,
  renderSubscriptionPage,
  UI_CSS,
  UI_JS,
} from "./template-updates-ui.ts";
import {
  type ApprovalServiceEnv,
  hydrateSessionView,
  LOOKUP_GRACE_MS,
} from "./types.ts";
import { MAX_WEBHOOK_BYTES } from "./webhook.ts";

const MAX_SESSION_BODY_BYTES = 64 * 1024;
const MAX_SMALL_OIDC_BODY_BYTES = 16 * 1024;
const MAX_FORM_BODY_BYTES = 64 * 1024;
const DEFAULT_COOLDOWN_SECONDS = 86_400;
const RELEASE_TAG_RE =
  /^release-chain@((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const SESSION_ID_RE = /^tu_[A-Za-z0-9_-]{8,64}$/;

// Bounded per-isolate guards on /updates/subscriptions/<repository_id> and
// /updates/<session_id>* so an arbitrary signed-in GitHub user cannot exhaust
// an installation's API quota by repeatedly probing public repository IDs or
// tracking-issue interview links.
const PERMISSION_REFUSAL_TTL_MS = 60_000;
const PERMISSION_RATE_WINDOW_MS = 60_000;
const SUBSCRIPTION_RATE_MAX_CHECKS = 15;
// Interview routes include the 4-second status poller (15 polls/minute), so
// allow 45 checks/minute per signed-in user while still bounding quota spend.
const INTERVIEW_RATE_MAX_CHECKS = 45;
const GUARD_MAX_ENTRIES = 1_000;

const permissionRefusalCache = new Map<string, number>();
const permissionUserRate = new Map<
  string,
  { count: number; resetAt: number }
>();

export function resetSubscriptionAuthGuards(): void {
  permissionRefusalCache.clear();
  permissionUserRate.clear();
}

function isPermissionRefusalCached(
  userId: number,
  repositoryId: number,
  now: number,
): boolean {
  const key = `${userId}:${repositoryId}`;
  const expiresAt = permissionRefusalCache.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    permissionRefusalCache.delete(key);
    return false;
  }
  return true;
}

function cachePermissionRefusal(
  userId: number,
  repositoryId: number,
  now: number,
): void {
  if (permissionRefusalCache.size >= GUARD_MAX_ENTRIES) {
    for (const [k, exp] of permissionRefusalCache) {
      if (exp <= now) permissionRefusalCache.delete(k);
    }
    if (permissionRefusalCache.size >= GUARD_MAX_ENTRIES) {
      const oldest = permissionRefusalCache.keys().next().value;
      if (oldest !== undefined) permissionRefusalCache.delete(oldest);
    }
  }
  permissionRefusalCache.set(
    `${userId}:${repositoryId}`,
    now + PERMISSION_REFUSAL_TTL_MS,
  );
}

function consumePermissionRateLimit(
  bucket: "subscription" | "interview",
  userId: number,
  maxChecks: number,
  now: number,
): boolean {
  const key = `${bucket}:${userId}`;
  const existing = permissionUserRate.get(key);
  if (existing && existing.resetAt > now) {
    if (existing.count >= maxChecks) {
      return false;
    }
    existing.count += 1;
    return true;
  }
  if (permissionUserRate.size >= GUARD_MAX_ENTRIES) {
    for (const [k, entry] of permissionUserRate) {
      if (entry.resetAt <= now) permissionUserRate.delete(k);
    }
    if (permissionUserRate.size >= GUARD_MAX_ENTRIES) {
      const oldest = permissionUserRate.keys().next().value;
      if (oldest !== undefined) permissionUserRate.delete(oldest);
    }
  }
  permissionUserRate.set(key, {
    count: 1,
    resetAt: now + PERMISSION_RATE_WINDOW_MS,
  });
  return true;
}

function jsonError(status: number, error: string, detail: string): Response {
  return Response.json({ error, detail }, { status });
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  return value as Record<string, unknown>;
}

function parseUtf8Json(body: ArrayBuffer): Record<string, unknown> | undefined {
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: false,
    }).decode(body);
    return asObject(JSON.parse(text));
  } catch {
    return undefined;
  }
}

async function verifyHmacSha256(
  signatureHex: string,
  secret: string,
  body: ArrayBuffer,
): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const digest = new Uint8Array(32);
  for (let i = 0; i < digest.length; i++) {
    digest[i] = Number.parseInt(signatureHex.slice(i * 2, i * 2 + 2), 16);
  }
  return crypto.subtle.verify("HMAC", key, digest, body);
}

export async function handleTemplateReleaseWebhook(
  request: Request,
  env: ApprovalServiceEnv,
  span?: Span,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  if (
    !env.TEMPLATE_RELEASE_WEBHOOK_SECRET ||
    !env.TEMPLATE_SOURCE_REPOSITORY_ID
  ) {
    return new Response(null, { status: 503 });
  }
  const sourceRepoId = Number(env.TEMPLATE_SOURCE_REPOSITORY_ID);
  if (!Number.isSafeInteger(sourceRepoId) || sourceRepoId <= 0) {
    return new Response(null, { status: 503 });
  }

  const body = await readLimitedBody(request, MAX_WEBHOOK_BYTES);
  if (body === undefined) return new Response(null, { status: 413 });

  const sigHeader = request.headers.get("x-hub-signature-256");
  const digest = sigHeader?.match(/^sha256=([0-9a-f]{64})$/i)?.[1];
  if (!digest) return new Response(null, { status: 401 });

  const secret = await readSecret(env.TEMPLATE_RELEASE_WEBHOOK_SECRET);
  const ok = await traced(span, "webhook.verify_hmac", () =>
    verifyHmacSha256(digest, secret, body),
  );
  if (!ok) return new Response(null, { status: 401 });

  const event = request.headers.get("x-github-event");
  const deliveryId = request.headers.get("x-github-delivery");
  if (!event || !deliveryId) return new Response(null, { status: 400 });
  if (event !== "release") return new Response(null, { status: 204 });

  const payload = parseUtf8Json(body);
  if (!payload) return new Response(null, { status: 400 });

  const repoId = asObject(payload.repository)?.id;
  if (repoId !== sourceRepoId) {
    return new Response(null, { status: 403 });
  }

  if (payload.action !== "published") {
    return new Response(null, { status: 204 });
  }
  const release = asObject(payload.release);
  if (
    !release ||
    release.draft === true ||
    release.prerelease === true ||
    typeof release.tag_name !== "string"
  ) {
    return new Response(null, { status: 204 });
  }

  const tagMatch = RELEASE_TAG_RE.exec(release.tag_name);
  if (!tagMatch) return new Response(null, { status: 204 });

  const version = tagMatch[1];
  const publishedAt =
    typeof release.published_at === "string" &&
    Number.isFinite(Date.parse(release.published_at))
      ? Date.parse(release.published_at)
      : Date.now();
  const cooldownSeconds = Number(
    env.TEMPLATE_RELEASE_COOLDOWN_SECONDS ?? DEFAULT_COOLDOWN_SECONDS,
  );
  const safeCooldown =
    Number.isFinite(cooldownSeconds) && cooldownSeconds >= 0
      ? cooldownSeconds
      : DEFAULT_COOLDOWN_SECONDS;
  const fanoutAfter = publishedAt + safeCooldown * 1000;

  span?.set({ "template.target_version": version });
  await env.REPOSITORY_REGISTRATIONS.getByName("github").recordTemplateRelease({
    deliveryId,
    version,
    tagName: release.tag_name,
    publishedAt,
    fanoutAfter,
  });

  return new Response(null, { status: 202 });
}

interface VerifiedOidcContext {
  identity: WorkflowIdentity;
  registration: Registration;
  repository: { fullName: string; defaultBranch: string };
}

async function verifyTemplateUpdateOidc(
  request: Request,
  env: ApprovalServiceEnv,
  verifyOidc: (auth: string | null) => Promise<WorkflowIdentity | undefined>,
  fetchGitHub: typeof fetch,
  span?: Span,
): Promise<
  { ok: true; ctx: VerifiedOidcContext } | { ok: false; response: Response }
> {
  const identity = await traced(span, "oidc.verify", () =>
    verifyOidc(request.headers.get("Authorization")),
  );
  if (!identity) {
    return {
      ok: false,
      response: jsonError(
        401,
        "unauthenticated",
        "A valid GitHub Actions OIDC bearer token is required.",
      ),
    };
  }
  const { repositoryId, repositoryOwnerId, provenance } = identity;
  span?.set({ "repository.id": repositoryId });

  if (!isAccountAllowed(env.ALLOWED_GITHUB_ACCOUNT_IDS, repositoryOwnerId)) {
    return {
      ok: false,
      response: jsonError(
        403,
        "account-not-allowed",
        accountNotAllowedDetail(repositoryOwnerId),
      ),
    };
  }

  const registration = await traced(
    span,
    "registration.lookup",
    () =>
      env.REPOSITORY_REGISTRATIONS.getByName("github").getRegistration(
        repositoryId,
      ),
    SPAN_CLIENT,
  );
  if (
    !registration ||
    registration.repositoryId !== repositoryId ||
    registration.repositoryOwnerId !== repositoryOwnerId
  ) {
    return {
      ok: false,
      response: jsonError(
        403,
        "unregistered-repository",
        "Repository and owner IDs must match an active GitHub App registration.",
      ),
    };
  }

  const repository = await traced(
    span,
    "github.get_repository",
    () => createGitHubApp(env, fetchGitHub).getRepository(registration),
    SPAN_CLIENT,
  );
  if (!repository) {
    return {
      ok: false,
      response: jsonError(
        403,
        "unregistered-repository",
        "The repository registration no longer matches GitHub.",
      ),
    };
  }

  const expectedRef = `refs/heads/${repository.defaultBranch}`;
  const expectedWorkflowRef = `${repository.fullName}/.github/workflows/update-template.yml@${expectedRef}`;
  if (
    provenance.ref !== expectedRef ||
    provenance.workflow_ref !== expectedWorkflowRef
  ) {
    return {
      ok: false,
      response: jsonError(
        403,
        "workflow-not-allowed",
        `Template update endpoints require update-template.yml on ${expectedRef}.`,
      ),
    };
  }

  return { ok: true, ctx: { identity, registration, repository } };
}

export async function handleTemplateUpdateApi(
  request: Request,
  env: ApprovalServiceEnv,
  verifyOidc: (auth: string | null) => Promise<WorkflowIdentity | undefined>,
  fetchGitHub: typeof fetch,
  span?: Span,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (!env.REPOSITORY_TEMPLATE_UPDATES) {
    return new Response(null, { status: 503 });
  }

  try {
    // POST / DELETE /v1/template-updates/subscriptions
    if (path === "/v1/template-updates/subscriptions") {
      if (request.method !== "POST" && request.method !== "DELETE") {
        return new Response(null, {
          status: 405,
          headers: { Allow: "POST, DELETE" },
        });
      }
      const rawBody = await readLimitedBody(request, MAX_SMALL_OIDC_BODY_BYTES);
      if (rawBody === undefined) {
        return jsonError(
          413,
          "payload-too-large",
          "Request body exceeds 16 KiB.",
        );
      }
      const auth = await verifyTemplateUpdateOidc(
        request,
        env,
        verifyOidc,
        fetchGitHub,
        span,
      );
      if (!auth.ok) return auth.response;

      const { repositoryId } = auth.ctx.identity;
      const regs = env.REPOSITORY_REGISTRATIONS.getByName("github");
      if (request.method === "POST") {
        await regs.setTemplateUpdatesSubscribed(repositoryId, true);
        return Response.json({ subscribed: true, repository_id: repositoryId });
      }
      await regs.setTemplateUpdatesSubscribed(repositoryId, false);
      await env.REPOSITORY_TEMPLATE_UPDATES.getByName(
        String(repositoryId),
      ).markFanoutsUnsubscribed();
      return Response.json({ subscribed: false, repository_id: repositoryId });
    }

    // POST /v1/template-updates/sessions
    if (path === "/v1/template-updates/sessions") {
      if (request.method !== "POST") {
        return new Response(null, { status: 405, headers: { Allow: "POST" } });
      }
      const rawBody = await readLimitedBody(request, MAX_SESSION_BODY_BYTES);
      if (rawBody === undefined) {
        return jsonError(
          413,
          "payload-too-large",
          "Request body exceeds 64 KiB.",
        );
      }
      const auth = await verifyTemplateUpdateOidc(
        request,
        env,
        verifyOidc,
        fetchGitHub,
        span,
      );
      if (!auth.ok) return auth.response;

      const payload = parseUtf8Json(rawBody);
      if (
        !payload ||
        typeof payload.target_version !== "string" ||
        typeof payload.target_commit !== "string" ||
        !/^[0-9a-f]{40}$/.test(payload.target_commit) ||
        typeof payload.installed_version !== "string" ||
        typeof payload.formal_template !== "string" ||
        typeof payload.base_sha !== "string" ||
        typeof payload.toha_record_sha256 !== "string" ||
        !asObject(payload.batch) ||
        !asObject(asObject(payload.batch)?.schema)
      ) {
        return jsonError(
          400,
          "invalid-message",
          "Missing or invalid session creation fields.",
        );
      }

      const { repositoryId, repositoryOwnerId } = auth.ctx.identity;
      const updatesDo = env.REPOSITORY_TEMPLATE_UPDATES.getByName(
        String(repositoryId),
      );
      const regs = env.REPOSITORY_REGISTRATIONS.getByName("github");

      // Ordered, idempotent two-DO write protocol:
      // 1. Create or reuse in RepositoryTemplateUpdates (lookup_registered = 0)
      const created = await updatesDo.createOrReuseSession({
        repositoryId,
        repositoryFullName: auth.ctx.repository.fullName,
        repositoryOwnerId,
        targetVersion: payload.target_version,
        targetCommit: payload.target_commit,
        installedVersion: payload.installed_version,
        formalTemplate: payload.formal_template,
        baseSha: payload.base_sha,
        tohaRecordSha256: payload.toha_record_sha256,
        seedAnswersJson: JSON.stringify(asObject(payload.seed_answers) ?? {}),
        batchJson: JSON.stringify(payload.batch),
      });

      if (created.outcome === "superseded") {
        return Response.json(
          {
            error: "superseded",
            detail: `A newer template update session (${created.newerVersion}) is already active.`,
            newer_session_id: created.newerSessionId,
            newer_version: created.newerVersion,
          },
          { status: 409 },
        );
      }

      // 2. Idempotently register reverse lookup with 7-day grace window past 30-day TTL
      await regs.upsertSessionLookup(
        created.sessionId,
        repositoryId,
        created.expiresAt + LOOKUP_GRACE_MS,
      );
      await updatesDo.markLookupRegistered(created.sessionId);

      span?.set({
        "template.target_version": payload.target_version,
        "template.session_state": created.state,
      });

      return Response.json(
        {
          session_id: created.sessionId,
          interview_url: `${url.origin}/updates/${created.sessionId}`,
          state: created.state,
        },
        { status: created.outcome === "reused" ? 200 : 201 },
      );
    }

    // /v1/template-updates/sessions/<session_id>[/next-batch|/complete]
    const sessionMatch =
      /^\/v1\/template-updates\/sessions\/([^/]+)(?:\/(next-batch|complete))?$/.exec(
        path,
      );
    if (!sessionMatch) return new Response(null, { status: 404 });

    const sessionId = sessionMatch[1];
    const subAction = sessionMatch[2];
    if (!SESSION_ID_RE.test(sessionId)) {
      return jsonError(404, "not-found", "Unknown session ID.");
    }

    if (!subAction) {
      if (request.method !== "GET") {
        return new Response(null, { status: 405, headers: { Allow: "GET" } });
      }
      const dispatchNonce = url.searchParams.get("dispatch_nonce") ?? "";
      if (!dispatchNonce) {
        return jsonError(
          400,
          "invalid-message",
          "Query parameter dispatch_nonce is required.",
        );
      }
      const auth = await verifyTemplateUpdateOidc(
        request,
        env,
        verifyOidc,
        fetchGitHub,
        span,
      );
      if (!auth.ok) return auth.response;

      const updatesDo = env.REPOSITORY_TEMPLATE_UPDATES.getByName(
        String(auth.ctx.identity.repositoryId),
      );
      const fetched = await updatesDo.fetchSessionForWorkflow({
        sessionId,
        dispatchNonce,
        runId: auth.ctx.identity.buildRunId,
      });
      if (!fetched.ok) {
        return jsonError(
          fetched.error === "not-found" ? 404 : 409,
          fetched.error,
          `Session fetch rejected: ${fetched.error}.`,
        );
      }
      return new Response(fetched.payloadJson, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    const maxBytes =
      subAction === "next-batch"
        ? MAX_SESSION_BODY_BYTES
        : MAX_SMALL_OIDC_BODY_BYTES;
    const rawBody = await readLimitedBody(request, maxBytes);
    if (rawBody === undefined) {
      return jsonError(
        413,
        "payload-too-large",
        `Request body exceeds ${maxBytes} bytes.`,
      );
    }
    const auth = await verifyTemplateUpdateOidc(
      request,
      env,
      verifyOidc,
      fetchGitHub,
      span,
    );
    if (!auth.ok) return auth.response;

    const payload = parseUtf8Json(rawBody);
    if (
      !payload ||
      typeof payload.round !== "number" ||
      !Number.isInteger(payload.round) ||
      payload.round < 1 ||
      typeof payload.dispatch_nonce !== "string" ||
      !payload.dispatch_nonce
    ) {
      return jsonError(
        400,
        "invalid-message",
        "Fields round and dispatch_nonce are required.",
      );
    }

    const updatesDo = env.REPOSITORY_TEMPLATE_UPDATES.getByName(
      String(auth.ctx.identity.repositoryId),
    );

    if (subAction === "next-batch") {
      if (
        !asObject(payload.batch) ||
        !asObject(asObject(payload.batch)?.schema)
      ) {
        return jsonError(
          400,
          "invalid-message",
          "Field batch.schema is required.",
        );
      }
      const res = await updatesDo.applyNextBatch({
        sessionId,
        round: payload.round,
        dispatchNonce: payload.dispatch_nonce,
        runId: auth.ctx.identity.buildRunId,
        batchJson: JSON.stringify(payload.batch),
      });
      if (!res.ok) {
        return jsonError(
          res.error === "not-found" ? 404 : 409,
          res.error,
          `Callback rejected: ${res.error}.`,
        );
      }
      return new Response(res.outcomeJson, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    const status = payload.status;
    if (
      status !== "pr_opened" &&
      status !== "conflicted" &&
      status !== "stale" &&
      status !== "superseded" &&
      status !== "failed"
    ) {
      return jsonError(400, "invalid-message", "Invalid completion status.");
    }
    const res = await updatesDo.completeSession({
      sessionId,
      round: payload.round,
      dispatchNonce: payload.dispatch_nonce,
      runId: auth.ctx.identity.buildRunId,
      status,
      prUrl: typeof payload.pr_url === "string" ? payload.pr_url : null,
      prNumber:
        typeof payload.pr_number === "number" ? payload.pr_number : null,
      changesJson:
        payload.changes !== undefined ? JSON.stringify(payload.changes) : null,
      conflictedFilesJson: Array.isArray(payload.conflicted_files)
        ? JSON.stringify(payload.conflicted_files)
        : null,
      issueUrl:
        typeof payload.issue_url === "string" ? payload.issue_url : null,
      detail: typeof payload.detail === "string" ? payload.detail : null,
    });
    if (!res.ok) {
      return jsonError(
        res.error === "not-found" ? 404 : 409,
        res.error,
        `Completion rejected: ${res.error}.`,
      );
    }
    return new Response(res.outcomeJson, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  } catch (error) {
    if (error instanceof DependencyFailure) {
      logDependencyFailure("Template update API failed", "dependency", error);
    } else {
      logDependencyFailure("Template update API failed", "handler", error);
    }
    return new Response(null, { status: 503 });
  }
}

export async function handleTemplateUpdateBrowser(
  request: Request,
  env: ApprovalServiceEnv,
  fetchGitHub: typeof fetch,
  span?: Span,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  // Static UI assets (zero inline scripts/styles under strict CSP).
  if (path === "/updates/assets/ui.css") {
    if (request.method !== "GET") {
      return new Response(null, { status: 405, headers: { Allow: "GET" } });
    }
    return new Response(UI_CSS, {
      status: 200,
      headers: {
        "content-type": "text/css; charset=utf-8",
        "cache-control": "public, max-age=3600",
        "x-content-type-options": "nosniff",
      },
    });
  }
  if (path === "/updates/assets/ui.js") {
    if (request.method !== "GET") {
      return new Response(null, { status: 405, headers: { Allow: "GET" } });
    }
    return new Response(UI_JS, {
      status: 200,
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "public, max-age=3600",
        "x-content-type-options": "nosniff",
      },
    });
  }

  // OAuth endpoints
  if (path === "/auth/github/login") {
    if (request.method !== "GET") {
      return new Response(null, { status: 405, headers: { Allow: "GET" } });
    }
    return handleOAuthLogin(request, env);
  }
  if (path === "/auth/github/callback") {
    if (request.method !== "GET") {
      return new Response(null, { status: 405, headers: { Allow: "GET" } });
    }
    return handleOAuthCallback(request, env, fetchGitHub);
  }
  if (path === "/auth/logout") {
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    return handleOAuthLogout();
  }

  if (!env.REPOSITORY_TEMPLATE_UPDATES || !env.SESSION_SIGNING_KEY) {
    return new Response("Interview UI is not configured on this deployment.", {
      status: 503,
    });
  }

  // Subscription management: /updates/subscriptions/<repository_id>[/unsubscribe]
  const subMatch =
    /^\/updates\/subscriptions\/([1-9][0-9]*)(?:\/(unsubscribe))?$/.exec(path);
  if (subMatch) {
    const repositoryId = Number(subMatch[1]);
    const isUnsubscribe = subMatch[2] === "unsubscribe";
    if (!isUnsubscribe && request.method !== "GET") {
      return new Response(null, { status: 405, headers: { Allow: "GET" } });
    }
    if (isUnsubscribe && request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }

    const browserAuth = await readBrowserSession(request, env);
    if (!browserAuth) {
      if (isUnsubscribe) {
        return renderGenericErrorPage({ status: 403 });
      }
      return new Response(null, {
        status: 302,
        headers: {
          location: `/auth/github/login?return_to=${encodeURIComponent(`/updates/subscriptions/${repositoryId}`)}`,
          "cache-control": "no-store",
        },
      });
    }

    const regs = env.REPOSITORY_REGISTRATIONS.getByName("github");
    const registration = await regs.getRegistration(repositoryId);
    if (
      !registration ||
      !isAccountAllowed(
        env.ALLOWED_GITHUB_ACCOUNT_IDS,
        registration.repositoryOwnerId,
      )
    ) {
      return renderGenericErrorPage({
        status: 403,
        signedInLogin: browserAuth.session.login,
      });
    }

    const now = Date.now();
    const userId = browserAuth.session.userId;
    if (isPermissionRefusalCached(userId, repositoryId, now)) {
      return renderGenericErrorPage({
        status: 403,
        signedInLogin: browserAuth.session.login,
      });
    }
    if (
      !consumePermissionRateLimit(
        "subscription",
        userId,
        SUBSCRIPTION_RATE_MAX_CHECKS,
        now,
      )
    ) {
      const res = renderGenericErrorPage({
        status: 429,
        signedInLogin: browserAuth.session.login,
      });
      res.headers.set("retry-after", "60");
      return res;
    }

    const github = createGitHubApp(env, fetchGitHub);
    const permitted = await github.hasWriteAccess(registration, {
      id: userId,
      login: browserAuth.session.login,
    });
    if (!permitted) {
      cachePermissionRefusal(userId, repositoryId, now);
      return renderGenericErrorPage({
        status: 403,
        signedInLogin: browserAuth.session.login,
      });
    }

    const repoMeta = await github.getRepository(registration);
    if (!repoMeta) {
      cachePermissionRefusal(userId, repositoryId, now);
      return renderGenericErrorPage({
        status: 403,
        signedInLogin: browserAuth.session.login,
      });
    }

    const secret = await readSecret(env.SESSION_SIGNING_KEY);
    const scope = `unsubscribe:${repositoryId}`;
    const updatesDo = env.REPOSITORY_TEMPLATE_UPDATES.getByName(
      String(repositoryId),
    );

    let notice: string | undefined;
    if (isUnsubscribe) {
      const formData = await request.formData();
      const csrf = String(formData.get("_csrf") ?? "");
      const validCsrf = await verifyCsrfToken(
        csrf,
        browserAuth.rawCookie,
        scope,
        secret,
      );
      if (!validCsrf) {
        return renderGenericErrorPage({
          status: 403,
          signedInLogin: browserAuth.session.login,
        });
      }
      await regs.setTemplateUpdatesSubscribed(repositoryId, false);
      await updatesDo.markFanoutsUnsubscribed();
      notice = "Unsubscribed from push-based release fan-out.";
    }

    const updatedReg = await regs.getRegistration(repositoryId);
    const fanouts = await updatesDo.getSubscriptionOverview();
    const csrfToken = await createCsrfToken(
      browserAuth.rawCookie,
      scope,
      secret,
    );

    return renderSubscriptionPage({
      repositoryId,
      repositoryFullName: repoMeta.fullName,
      subscribed: Boolean(updatedReg?.templateUpdatesSubscribed),
      fanouts,
      csrfToken,
      signedInLogin: browserAuth.session.login,
      notice,
    });
  }

  // Interview session pages: /updates/<session_id>[/status|/answers|/retry]
  const sessionMatch =
    /^\/updates\/(tu_[A-Za-z0-9_-]{8,64})(?:\/(status|answers|retry))?$/.exec(
      path,
    );
  if (!sessionMatch) {
    return renderGenericErrorPage({ status: 404 });
  }

  const sessionId = sessionMatch[1];
  const subRoute = sessionMatch[2];

  // Fail closed before reading or revealing any repository metadata.
  const browserAuth = await readBrowserSession(request, env);
  if (!browserAuth) {
    if (subRoute === "status") {
      return jsonError(401, "unauthenticated", "Session cookie required.");
    }
    if (subRoute === "answers" || subRoute === "retry") {
      return renderGenericErrorPage({ status: 403 });
    }
    return new Response(null, {
      status: 302,
      headers: {
        location: `/auth/github/login?return_to=${encodeURIComponent(`/updates/${sessionId}`)}`,
        "cache-control": "no-store",
      },
    });
  }

  const regs = env.REPOSITORY_REGISTRATIONS.getByName("github");
  const lookup = await regs.lookupSession(sessionId);
  if (!lookup) {
    if (subRoute === "status") {
      return jsonError(404, "not-found", "Session not found.");
    }
    return renderGenericErrorPage({
      status: 404,
      signedInLogin: browserAuth.session.login,
    });
  }

  if (
    !isAccountAllowed(env.ALLOWED_GITHUB_ACCOUNT_IDS, lookup.repositoryOwnerId)
  ) {
    if (subRoute === "status") {
      return jsonError(403, "forbidden", "Forbidden.");
    }
    return renderGenericErrorPage({
      status: 403,
      signedInLogin: browserAuth.session.login,
    });
  }

  const now = Date.now();
  const userId = browserAuth.session.userId;
  if (isPermissionRefusalCached(userId, lookup.repositoryId, now)) {
    if (subRoute === "status") {
      return jsonError(403, "forbidden", "Forbidden.");
    }
    return renderGenericErrorPage({
      status: 403,
      signedInLogin: browserAuth.session.login,
    });
  }
  if (
    !consumePermissionRateLimit(
      "interview",
      userId,
      INTERVIEW_RATE_MAX_CHECKS,
      now,
    )
  ) {
    if (subRoute === "status") {
      const res = jsonError(
        429,
        "rate-limited",
        "Too many requests. Please wait before retrying.",
      );
      res.headers.set("retry-after", "60");
      return res;
    }
    const res = renderGenericErrorPage({
      status: 429,
      signedInLogin: browserAuth.session.login,
    });
    res.headers.set("retry-after", "60");
    return res;
  }

  const github = createGitHubApp(env, fetchGitHub);
  const permitted = await github.hasWriteAccess(
    {
      repositoryId: lookup.repositoryId,
      installationId: lookup.installationId,
      repositoryOwnerId: lookup.repositoryOwnerId,
    },
    { id: userId, login: browserAuth.session.login },
  );
  if (!permitted) {
    cachePermissionRefusal(userId, lookup.repositoryId, now);
    if (subRoute === "status") {
      return jsonError(403, "forbidden", "Forbidden.");
    }
    return renderGenericErrorPage({
      status: 403,
      signedInLogin: browserAuth.session.login,
    });
  }

  const updatesDo = env.REPOSITORY_TEMPLATE_UPDATES.getByName(
    String(lookup.repositoryId),
  );
  const rpcSession = await updatesDo.getSessionForUi(sessionId);
  if (!rpcSession) {
    if (subRoute === "status") {
      return jsonError(404, "not-found", "Session not found.");
    }
    return renderGenericErrorPage({
      status: 404,
      signedInLogin: browserAuth.session.login,
    });
  }
  const session = hydrateSessionView(rpcSession);

  span?.set({
    "repository.id": lookup.repositoryId,
    "template.target_version": session.targetVersion,
    "template.session_state": session.state,
    "template.round": session.round,
  });

  if (subRoute === "status") {
    if (request.method !== "GET") {
      return new Response(null, { status: 405, headers: { Allow: "GET" } });
    }
    return Response.json(
      {
        state: session.state,
        dispatch_state: session.dispatchState,
        round: session.round,
        dispatch_run_url: session.dispatchRunUrl,
        pr_url: session.prUrl,
      },
      { headers: { "cache-control": "no-store" } },
    );
  }

  const secret = await readSecret(env.SESSION_SIGNING_KEY);
  const retryScope = `retry:${sessionId}`;

  if (subRoute === "retry") {
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    const formData = await request.formData();
    const csrf = String(formData.get("_csrf") ?? "");
    if (
      !(await verifyCsrfToken(csrf, browserAuth.rawCookie, retryScope, secret))
    ) {
      return renderGenericErrorPage({
        status: 403,
        signedInLogin: browserAuth.session.login,
      });
    }
    await updatesDo.retryDispatch({
      sessionId,
      actor: {
        id: browserAuth.session.userId,
        login: browserAuth.session.login,
      },
    });
    return new Response(null, {
      status: 303,
      headers: {
        location: `/updates/${encodeURIComponent(sessionId)}`,
        "cache-control": "no-store",
      },
    });
  }

  if (subRoute === "answers") {
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    const rawFormBody = await readLimitedBody(request, MAX_FORM_BODY_BYTES);
    if (rawFormBody === undefined) {
      return jsonError(
        413,
        "payload-too-large",
        "Form submission exceeds 64 KiB.",
      );
    }
    const formRequest = new Request(request.url, {
      method: "POST",
      headers: request.headers,
      body: rawFormBody,
    });
    const formData = await formRequest.formData();
    const expectedRound = Number(formData.get("_round") ?? "");
    const csrf = String(formData.get("_csrf") ?? "");
    const answerScope = `session:${sessionId}:${expectedRound}`;
    if (
      !Number.isInteger(expectedRound) ||
      expectedRound < 1 ||
      !(await verifyCsrfToken(csrf, browserAuth.rawCookie, answerScope, secret))
    ) {
      return renderGenericErrorPage({
        status: 403,
        signedInLogin: browserAuth.session.login,
      });
    }

    const schema = (session.currentBatch?.schema ?? {}) as BatchSchema;
    const parsedValues = parseBatchFormData(schema, formData);
    const validated = validateBatchSubmission(schema, parsedValues);
    if (!validated.ok) {
      const freshCsrf = await createCsrfToken(
        browserAuth.rawCookie,
        `session:${sessionId}:${session.round}`,
        secret,
      );
      const retryCsrf = await createCsrfToken(
        browserAuth.rawCookie,
        retryScope,
        secret,
      );
      return renderSessionPage({
        session,
        csrfToken: freshCsrf,
        retryCsrfToken: retryCsrf,
        signedInLogin: browserAuth.session.login,
        validationErrors: validated.errors,
        submittedValues: parsedValues,
        status: 422,
      });
    }

    const submitted = await updatesDo.submitRoundAnswers({
      sessionId,
      expectedRound,
      answersJson: JSON.stringify(validated.values),
      actor: {
        id: browserAuth.session.userId,
        login: browserAuth.session.login,
      },
    });
    if (submitted.outcome === "conflict") {
      const latestRpc = await updatesDo.getSessionForUi(sessionId);
      const latest = latestRpc ? hydrateSessionView(latestRpc) : session;
      const freshCsrf = await createCsrfToken(
        browserAuth.rawCookie,
        `session:${sessionId}:${latest.round}`,
        secret,
      );
      const retryCsrf = await createCsrfToken(
        browserAuth.rawCookie,
        retryScope,
        secret,
      );
      return renderSessionPage({
        session: latest,
        csrfToken: freshCsrf,
        retryCsrfToken: retryCsrf,
        signedInLogin: browserAuth.session.login,
        conflictMessage: `Round ${expectedRound} was already submitted${submitted.answeredByLogin ? ` by @${submitted.answeredByLogin}` : ""}.`,
        status: 409,
      });
    }

    return new Response(null, {
      status: 303,
      headers: {
        location: `/updates/${encodeURIComponent(sessionId)}`,
        "cache-control": "no-store",
      },
    });
  }

  // GET /updates/<session_id>
  if (request.method !== "GET") {
    return new Response(null, { status: 405, headers: { Allow: "GET" } });
  }
  const csrfToken = await createCsrfToken(
    browserAuth.rawCookie,
    `session:${sessionId}:${session.round}`,
    secret,
  );
  const retryCsrfToken = await createCsrfToken(
    browserAuth.rawCookie,
    retryScope,
    secret,
  );
  return renderSessionPage({
    session,
    csrfToken,
    retryCsrfToken,
    signedInLogin: browserAuth.session.login,
  });
}
