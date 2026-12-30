import { accountNotAllowedDetail, isAccountAllowed } from "./allowlist.ts";
import { DependencyFailure, logDependencyFailure } from "./failures.ts";
import { createGitHubApp } from "./github/app.ts";
import { createOidcVerifier, type WorkflowIdentity } from "./oidc.ts";
import type { Registration } from "./registrations.ts";
import { readLimitedBody } from "./request-body.ts";
import {
  exportSpan,
  parseTraceparent,
  releaseTraceId,
  SPAN_CLIENT,
  SPAN_SERVER,
  type Span,
  startSpan,
  traced,
} from "./telemetry.ts";
import {
  handleTemplateReleaseWebhook,
  handleTemplateUpdateApi,
  handleTemplateUpdateBrowser,
} from "./template-updates-routes.ts";
import type { ApprovalServiceEnv, RefusalError } from "./types.ts";
import {
  isRepositoryReleaseUrl,
  MAX_ABANDON_REQUEST_BYTES,
  MAX_APPROVAL_REQUEST_BYTES,
  parseJsonBody,
  validateAbandonRequest,
  validateApprovalRequest,
} from "./validation.ts";
import { handleWebhook } from "./webhook.ts";

const APPROVALS_PATH = "/v1/approvals";
const ABANDON_PATH = "/v1/approvals/abandon";
const WEBHOOK_PATH = "/webhooks/github";
const TEMPLATE_RELEASE_WEBHOOK_PATH = "/webhooks/template-releases";

const refusalStatus: Record<RefusalError, number> = {
  "invalid-message": 400,
  "payload-too-large": 413,
  unauthenticated: 401,
  "account-not-allowed": 403,
  "unregistered-repository": 403,
  "workflow-not-allowed": 403,
  "approval-conflict": 409,
};

function refuse(error: RefusalError, detail: string): Response {
  return Response.json({ error, detail }, { status: refusalStatus[error] });
}

// Anyone can call the service, so only a caller it knows makes it export
// anything. Most webhooks concern no approval.
function isWorthTracing(path: string, status: number, span: Span): boolean {
  if (status >= 500) return true;
  if (status === 401 || status === 413) return false;
  return path !== WEBHOOK_PATH || span.concernsApproval;
}

interface AuthenticatedWorkflowCall {
  request: Request;
  rawBody: ArrayBuffer;
  env: ApprovalServiceEnv;
  identity: WorkflowIdentity;
  registration: Registration;
  // The request's span, when the service traces its requests.
  span: Span | undefined;
  waitingOn(step: string): void;
}

export function createWorker(
  fetchGitHub: typeof fetch = (...args) => globalThis.fetch(...args),
) {
  const verifyOidc = createOidcVerifier(fetchGitHub);

  async function lookupRegistration(
    env: ApprovalServiceEnv,
    repositoryId: number,
  ) {
    if (!env.REPOSITORY_REGISTRATIONS) {
      throw new DependencyFailure("Repository registration binding is missing");
    }
    return env.REPOSITORY_REGISTRATIONS.getByName("github").getRegistration(
      repositoryId,
    );
  }

  // Puts a request that carries no trace of its own in the release's trace.
  async function joinReleaseTrace(
    span: Span | undefined,
    repositoryId: number,
    release: string,
    commit: string,
  ): Promise<void> {
    if (!span) return;
    span.set({ "release.tag": release, "release.commit": commit });
    span.context ??= {
      traceId: await releaseTraceId(repositoryId, commit, release),
    };
  }

  async function receiveApproval(
    call: AuthenticatedWorkflowCall,
  ): Promise<Response> {
    const { request, rawBody, env, identity, registration, span, waitingOn } =
      call;
    const { repositoryId, repositoryOwnerId, buildRunId, provenance } =
      identity;

    waitingOn("approval payload validation");
    const validated = await traced(span, "payload.validate", () =>
      validateApprovalRequest(parseJsonBody(request, rawBody), provenance.sha),
    );
    if (!validated.ok) {
      return refuse("invalid-message", validated.detail);
    }
    const {
      release,
      commit,
      planJson,
      stagedJson,
      draftReleaseUrl,
      releaseNotes,
    } = validated.value;
    await joinReleaseTrace(span, repositoryId, release, commit);

    waitingOn("repository metadata");
    const repository = await traced(
      span,
      "github.get_repository",
      () => createGitHubApp(env, fetchGitHub).getRepository(registration),
      SPAN_CLIENT,
    );
    if (repository) span?.set({ "repository.full_name": repository.fullName });
    if (!repository) {
      return refuse(
        "unregistered-repository",
        "The repository registration no longer matches GitHub.",
      );
    }
    if (
      draftReleaseUrl !== undefined &&
      !isRepositoryReleaseUrl(repository.fullName, draftReleaseUrl)
    ) {
      return refuse(
        "invalid-message",
        "Draft release URL must point to a GitHub release in this repository.",
      );
    }
    const expectedRef = `refs/tags/${release}`;
    const expectedWorkflowRef = `${repository.fullName}/.github/workflows/release.yml@${expectedRef}`;
    if (
      provenance.ref !== expectedRef ||
      provenance.workflow_ref !== expectedWorkflowRef
    ) {
      return refuse(
        "workflow-not-allowed",
        `POST /v1/approvals requires release.yml at ${expectedRef}.`,
      );
    }

    waitingOn("approval persistence");
    if (!env.REPOSITORY_APPROVALS) {
      throw new DependencyFailure("Repository approvals binding is missing");
    }
    const approvals = env.REPOSITORY_APPROVALS.getByName(String(repositoryId));
    // What the wait, the alarms and the decision hang from: the job that asked
    // or, when it sent no trace, this request.
    const inbound = request.headers.get("traceparent");
    const traceparent = parseTraceparent(inbound)
      ? inbound
      : span?.context && `00-${span.context.traceId}-${span.spanId}-01`;
    const result = await traced(
      span,
      "do.request_approval",
      () =>
        approvals.requestApproval({
          release,
          repositoryId,
          repositoryOwnerId,
          repositoryFullName: repository.fullName,
          sha: provenance.sha,
          commitSha: commit,
          planJson,
          stagedJson,
          buildRunId,
          ...(draftReleaseUrl !== undefined ? { draftReleaseUrl } : {}),
          ...(releaseNotes !== undefined ? { releaseNotes } : {}),
          ...(traceparent ? { traceparent } : {}),
        }),
      SPAN_CLIENT,
    );
    if (result.outcome === "conflict") {
      return refuse(
        "approval-conflict",
        `Release ${release} is already recorded with different build outputs.`,
      );
    }
    return new Response(null, { status: 202 });
  }

  async function receiveAbandon(
    call: AuthenticatedWorkflowCall,
  ): Promise<Response> {
    const { request, rawBody, env, identity, registration, span, waitingOn } =
      call;
    const { repositoryId, provenance } = identity;

    waitingOn("abandon payload validation");
    const validated = await traced(span, "payload.validate", () =>
      validateAbandonRequest(parseJsonBody(request, rawBody)),
    );
    if (!validated.ok) {
      return refuse("invalid-message", validated.detail);
    }
    const { release, commit } = validated.value;
    await joinReleaseTrace(span, repositoryId, release, commit);

    waitingOn("repository metadata");
    const repository = await traced(
      span,
      "github.get_repository",
      () => createGitHubApp(env, fetchGitHub).getRepository(registration),
      SPAN_CLIENT,
    );
    if (repository) span?.set({ "repository.full_name": repository.fullName });
    if (!repository) {
      return refuse(
        "unregistered-repository",
        "The repository registration no longer matches GitHub.",
      );
    }
    const expectedRef = `refs/heads/${repository.defaultBranch}`;
    const expectedWorkflowRef = `${repository.fullName}/.github/workflows/abandon.yml@${expectedRef}`;
    if (
      provenance.ref !== expectedRef ||
      provenance.workflow_ref !== expectedWorkflowRef
    ) {
      return refuse(
        "workflow-not-allowed",
        `POST /v1/approvals/abandon requires abandon.yml on ${expectedRef}.`,
      );
    }

    waitingOn("approval abandonment");
    if (!env.REPOSITORY_APPROVALS) {
      throw new DependencyFailure("Repository approvals binding is missing");
    }
    const approvals = env.REPOSITORY_APPROVALS.getByName(String(repositoryId));
    await traced(
      span,
      "do.abandon_from_workflow",
      async (abandonment) => {
        const { trace } = await approvals.abandonFromWorkflow({
          release,
          commit,
          actor: provenance.actor,
        });
        // Another tag of the release gives another trace. The abandonment
        // belongs to the trace of the approval it ends, with a link to this one.
        const own = span?.context;
        if (abandonment && trace && own && trace.traceId !== own.traceId) {
          abandonment.context = trace;
          abandonment.link({
            traceId: own.traceId,
            spanId: own.spanId ?? span.spanId,
          });
        }
      },
      SPAN_CLIENT,
    );
    return new Response(null, { status: 202 });
  }

  async function handleWorkflowRoute(
    request: Request,
    env: ApprovalServiceEnv,
    span: Span | undefined,
    maxBytes: number,
    handler: (call: AuthenticatedWorkflowCall) => Promise<Response>,
  ): Promise<Response> {
    // 2. Enforce body size cap before JSON parsing or OIDC verification.
    const rawBody = await readLimitedBody(request, maxBytes);
    if (rawBody === undefined) {
      return refuse(
        "payload-too-large",
        `Request body exceeds the ${maxBytes}-byte limit.`,
      );
    }

    let step = "signing keys or token verification";
    const waitingOn = (next: string) => {
      step = next;
    };
    try {
      // 3. Verify GitHub Actions OIDC token.
      const identity = await traced(span, "oidc.verify", () =>
        verifyOidc(request.headers.get("Authorization")),
      );
      if (!identity) {
        return refuse(
          "unauthenticated",
          "A valid GitHub Actions OIDC bearer token is required.",
        );
      }

      // 4. Enforce fail-closed account allowlist and registration.
      const { repositoryId, repositoryOwnerId } = identity;
      if (span) {
        // Only GitHub's own token lets a caller name the trace it belongs to.
        span.context = parseTraceparent(request.headers.get("traceparent"));
        span.set({ "repository.id": repositoryId });
      }
      const allowed = await traced(span, "allowlist.check", () =>
        isAccountAllowed(env.ALLOWED_GITHUB_ACCOUNT_IDS, repositoryOwnerId),
      );
      if (!allowed) {
        return refuse(
          "account-not-allowed",
          accountNotAllowedDetail(repositoryOwnerId),
        );
      }

      step = "registration";
      const registration = await traced(
        span,
        "registration.lookup",
        () => lookupRegistration(env, repositoryId),
        SPAN_CLIENT,
      );
      if (
        !registration ||
        registration.repositoryId !== repositoryId ||
        registration.repositoryOwnerId !== repositoryOwnerId
      ) {
        return refuse(
          "unregistered-repository",
          "Repository and owner IDs must match an active GitHub App registration.",
        );
      }

      // 5 & 6. Validate payload, bind workflow_ref/ref, and persist.
      return await handler({
        request,
        rawBody,
        env,
        identity,
        registration,
        span,
        waitingOn,
      });
    } catch (error) {
      logDependencyFailure("Approval service request failed", step, error);
      return new Response(null, { status: 503 });
    }
  }

  return {
    async fetch(
      request: Request,
      env: ApprovalServiceEnv,
      ctx?: Pick<ExecutionContext, "waitUntil">,
    ): Promise<Response> {
      const path = new URL(request.url).pathname;
      if (path === "/health") {
        if (request.method !== "GET") {
          return new Response(null, { status: 405, headers: { Allow: "GET" } });
        }
        return Response.json(
          { status: "ok", version: env.VERSION.id, tag: env.VERSION.tag },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      if (path === TEMPLATE_RELEASE_WEBHOOK_PATH) {
        const span =
          ctx &&
          startSpan(env, `http.server ${request.method} ${path}`, SPAN_SERVER);
        const response = await handleTemplateReleaseWebhook(request, env, span);
        if (span && ctx && response.status !== 401 && response.status !== 413) {
          span.set({ "http.response.status_code": response.status });
          if (response.status >= 500) span.fail(String(response.status));
          exportSpan(env, ctx, span, fetchGitHub);
        }
        return response;
      }
      if (path.startsWith("/v1/template-updates/")) {
        const span =
          ctx &&
          startSpan(env, `http.server ${request.method} ${path}`, SPAN_SERVER);
        const response = await handleTemplateUpdateApi(
          request,
          env,
          verifyOidc,
          fetchGitHub,
          span,
        );
        if (span && ctx && response.status !== 401 && response.status !== 413) {
          span.set({ "http.response.status_code": response.status });
          if (response.status >= 500) span.fail(String(response.status));
          exportSpan(env, ctx, span, fetchGitHub);
        }
        return response;
      }
      if (path.startsWith("/updates/") || path.startsWith("/auth/")) {
        const span =
          ctx &&
          startSpan(env, `http.server ${request.method} ${path}`, SPAN_SERVER);
        const response = await handleTemplateUpdateBrowser(
          request,
          env,
          fetchGitHub,
          span,
        );
        if (span && ctx && response.status !== 401 && response.status !== 413) {
          span.set({ "http.response.status_code": response.status });
          if (response.status >= 500) span.fail(String(response.status));
          exportSpan(env, ctx, span, fetchGitHub);
        }
        return response;
      }
      if (
        path !== APPROVALS_PATH &&
        path !== ABANDON_PATH &&
        path !== WEBHOOK_PATH
      ) {
        return new Response(null, { status: 404 });
      }
      if (request.method !== "POST") {
        return new Response(null, { status: 405, headers: { Allow: "POST" } });
      }

      const span =
        ctx && startSpan(env, `http.server POST ${path}`, SPAN_SERVER);
      const response =
        path === WEBHOOK_PATH
          ? await handleWebhook(request, env, fetchGitHub, span)
          : path === APPROVALS_PATH
            ? await handleWorkflowRoute(
                request,
                env,
                span,
                MAX_APPROVAL_REQUEST_BYTES,
                receiveApproval,
              )
            : await handleWorkflowRoute(
                request,
                env,
                span,
                MAX_ABANDON_REQUEST_BYTES,
                receiveAbandon,
              );
      if (span && ctx && isWorthTracing(path, response.status, span)) {
        span.set({ "http.response.status_code": response.status });
        if (response.status >= 500) span.fail(String(response.status));
        exportSpan(env, ctx, span, fetchGitHub);
      }
      return response;
    },
  } satisfies ExportedHandler<ApprovalServiceEnv>;
}
