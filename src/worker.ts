import { accountNotAllowedDetail, isAccountAllowed } from "./allowlist.ts";
import { DependencyFailure, logDependencyFailure } from "./failures.ts";
import { createGitHubApp } from "./github/app.ts";
import { createOidcVerifier, type WorkflowIdentity } from "./oidc.ts";
import type { Registration } from "./registrations.ts";
import { readLimitedBody } from "./request-body.ts";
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

interface AuthenticatedWorkflowCall {
  request: Request;
  rawBody: ArrayBuffer;
  env: ApprovalServiceEnv;
  identity: WorkflowIdentity;
  registration: Registration;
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

  async function receiveApproval(
    call: AuthenticatedWorkflowCall,
  ): Promise<Response> {
    const { request, rawBody, env, identity, registration, waitingOn } = call;
    const { repositoryId, repositoryOwnerId, buildRunId, provenance } =
      identity;

    waitingOn("approval payload validation");
    const parsed = parseJsonBody(request, rawBody);
    const validated = validateApprovalRequest(parsed, provenance.sha);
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

    waitingOn("repository metadata");
    const repository = await createGitHubApp(env, fetchGitHub).getRepository(
      registration,
    );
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
    const result = await env.REPOSITORY_APPROVALS.getByName(
      String(repositoryId),
    ).requestApproval({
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
    });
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
    const { request, rawBody, env, identity, registration, waitingOn } = call;
    const { repositoryId, provenance } = identity;

    waitingOn("abandon payload validation");
    const parsed = parseJsonBody(request, rawBody);
    const validated = validateAbandonRequest(parsed);
    if (!validated.ok) {
      return refuse("invalid-message", validated.detail);
    }
    const { release, commit } = validated.value;

    waitingOn("repository metadata");
    const repository = await createGitHubApp(env, fetchGitHub).getRepository(
      registration,
    );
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
    await env.REPOSITORY_APPROVALS.getByName(
      String(repositoryId),
    ).abandonFromWorkflow({
      release,
      commit,
      actor: provenance.actor,
    });
    return new Response(null, { status: 202 });
  }

  async function handleWorkflowRoute(
    request: Request,
    env: ApprovalServiceEnv,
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
      const identity = await verifyOidc(request.headers.get("Authorization"));
      if (!identity) {
        return refuse(
          "unauthenticated",
          "A valid GitHub Actions OIDC bearer token is required.",
        );
      }

      // 4. Enforce fail-closed account allowlist and registration.
      const { repositoryId, repositoryOwnerId } = identity;
      if (
        !isAccountAllowed(env.ALLOWED_GITHUB_ACCOUNT_IDS, repositoryOwnerId)
      ) {
        return refuse(
          "account-not-allowed",
          accountNotAllowedDetail(repositoryOwnerId),
        );
      }

      step = "registration";
      const registration = await lookupRegistration(env, repositoryId);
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
        waitingOn,
      });
    } catch (error) {
      logDependencyFailure("Approval service request failed", step, error);
      return new Response(null, { status: 503 });
    }
  }

  return {
    async fetch(request: Request, env: ApprovalServiceEnv): Promise<Response> {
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

      if (path === WEBHOOK_PATH) {
        return handleWebhook(request, env, fetchGitHub);
      }
      if (path === APPROVALS_PATH) {
        return handleWorkflowRoute(
          request,
          env,
          MAX_APPROVAL_REQUEST_BYTES,
          receiveApproval,
        );
      }
      return handleWorkflowRoute(
        request,
        env,
        MAX_ABANDON_REQUEST_BYTES,
        receiveAbandon,
      );
    },
  } satisfies ExportedHandler<ApprovalServiceEnv>;
}
