import { accountNotAllowedDetail, isAccountAllowed } from "./allowlist.ts";
import { logDependencyFailure } from "./failures.ts";
import { createGitHubApp } from "./github/app.ts";
import { readSecret } from "./github/secrets.ts";
import type { RegistrationChange } from "./registrations.ts";
import { readLimitedBody } from "./request-body.ts";
import { SPAN_CLIENT, type Span, traced } from "./telemetry.ts";
import type { ApprovalServiceEnv, ButtonAction } from "./types.ts";

// GitHub caps its webhook deliveries at 25 MiB.
export const MAX_WEBHOOK_BYTES = 25 * 1024 * 1024;

function reply(status: number): Response {
  return new Response(null, { status });
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  return value as Record<string, unknown>;
}

function githubId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function repositoryIds(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return;
  const ids = value.map((item) => record(item)?.id);
  if (ids.every(githubId)) return ids;
}

function registrationChange(
  event: "installation" | "installation_repositories",
  payload: Record<string, unknown>,
): RegistrationChange | null | undefined {
  const installation = record(payload.installation);
  const installationId = installation?.id;
  const action = payload.action;
  if (event === "installation" && action === "deleted") {
    if (githubId(installationId))
      return { action: "uninstall", installationId };
    return;
  }
  if (event === "installation_repositories" && action === "removed") {
    const ids = repositoryIds(payload.repositories_removed);
    if (githubId(installationId) && ids) {
      return {
        action: "remove-repositories",
        installationId,
        repositoryIds: ids,
      };
    }
    return;
  }

  const created = event === "installation" && action === "created";
  if (
    !created &&
    !(event === "installation_repositories" && action === "added")
  ) {
    return null;
  }

  const ids = repositoryIds(
    created ? (payload.repositories ?? []) : payload.repositories_added,
  );
  const repositoryOwnerId = record(installation?.account)?.id;
  if (githubId(installationId) && githubId(repositoryOwnerId) && ids) {
    return {
      action: "register",
      installationId,
      repositoryOwnerId,
      repositoryIds: ids,
    };
  }
}

async function verified(
  signature: string,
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
  for (let index = 0; index < digest.length; index++) {
    digest[index] = Number.parseInt(
      signature.slice(index * 2, index * 2 + 2),
      16,
    );
  }
  return crypto.subtle.verify("HMAC", key, digest, body);
}

function buttonAction(identifier: unknown): ButtonAction | undefined {
  if (
    identifier === "approve" ||
    identifier === "abandon" ||
    identifier === "retry"
  ) {
    return identifier;
  }
  return undefined;
}

async function acceptButton(
  payload: Record<string, unknown>,
  deliveryId: string,
  env: ApprovalServiceEnv,
  githubFetch: typeof fetch | undefined,
  span: Span | undefined,
): Promise<Response> {
  const action = buttonAction(record(payload.requested_action)?.identifier);
  if (!action) return reply(204);

  const repository = record(payload.repository);
  const repositoryId = repository?.id;
  const repositoryOwnerId = record(repository?.owner)?.id;
  const installationId = record(payload.installation)?.id;
  const checkRunId = record(payload.check_run)?.id;
  const sender = record(payload.sender);
  if (
    !githubId(repositoryId) ||
    !githubId(repositoryOwnerId) ||
    !githubId(installationId) ||
    !githubId(checkRunId) ||
    !githubId(sender?.id) ||
    typeof sender.login !== "string" ||
    !sender.login
  ) {
    return reply(400);
  }
  const actor = { login: sender.login, id: sender.id };
  if (sender.type !== "User" || actor.login.toLowerCase() === "ghost") {
    return reply(403);
  }
  if (!isAccountAllowed(env.ALLOWED_GITHUB_ACCOUNT_IDS, repositoryOwnerId)) {
    return Response.json(
      {
        error: "account-not-allowed",
        detail: accountNotAllowedDetail(repositoryOwnerId),
      },
      { status: 403 },
    );
  }

  let step = "registration";
  try {
    const registration =
      await env.REPOSITORY_REGISTRATIONS.getByName("github").getRegistration(
        repositoryId,
      );
    if (
      registration?.installationId !== installationId ||
      registration.repositoryOwnerId !== repositoryOwnerId
    ) {
      return reply(403);
    }

    step = "approval lookup";
    const approvals = env.REPOSITORY_APPROVALS.getByName(String(repositoryId));
    const inspection = await approvals.inspectCheckRun(checkRunId, deliveryId);
    if (inspection.status === "duplicate") return reply(202);
    if (inspection.status === "unknown") return reply(204);
    if (span) {
      span.concernsApproval = true;
      // GitHub sends no trace, so the delivery has one of its own, with a link
      // to the release's. A link must name a span, so a delivery for an
      // approval stored before the service traced joins the release's trace.
      const { traceId, spanId } = inspection.trace ?? {};
      if (traceId && spanId) span.link({ traceId, spanId });
      else if (traceId) span.context = { traceId };
      span.set({
        "repository.id": repositoryId,
        "release.tag": inspection.release,
        "release.commit": inspection.commit,
        "approval.state": inspection.state,
        "dispatch.state": inspection.dispatchState,
      });
    }

    step = "collaborator permission";
    const github = createGitHubApp(env, githubFetch);
    const permitted = await traced(
      span,
      "webhook.check_permission",
      () => github.hasWriteAccess(registration, actor),
      SPAN_CLIENT,
    );
    if (!permitted) {
      return reply(403);
    }

    step = "approval transition";
    const result = await traced(
      span,
      "do.handle_action",
      () =>
        approvals.applyButtonAction({ deliveryId, checkRunId, action, actor }),
      SPAN_CLIENT,
    );
    return result.outcome === "ignored" ? reply(204) : reply(202);
  } catch (error) {
    logDependencyFailure("GitHub webhook failed", step, error);
    return reply(step === "collaborator permission" ? 502 : 503);
  }
}

export async function handleWebhook(
  request: Request,
  env: ApprovalServiceEnv,
  githubFetch?: typeof fetch,
  span?: Span,
): Promise<Response> {
  const body = await readLimitedBody(request, MAX_WEBHOOK_BYTES);
  if (body === undefined) return reply(413);

  const signature = request.headers.get("x-hub-signature-256");
  const digest = signature?.match(/^sha256=([0-9a-f]{64})$/i)?.[1];
  if (!digest) return reply(401);

  let step = "signature";
  try {
    const signed = await traced(span, "webhook.verify_hmac", async () =>
      verified(digest, await readSecret(env.GITHUB_WEBHOOK_SECRET), body),
    );
    if (!signed) return reply(401);

    const event = request.headers.get("x-github-event");
    const deliveryId = request.headers.get("x-github-delivery");
    if (!event || !deliveryId) return reply(400);
    if (
      event !== "installation" &&
      event !== "installation_repositories" &&
      event !== "check_run"
    ) {
      return reply(204);
    }

    let payload: Record<string, unknown> | undefined;
    try {
      payload = record(
        JSON.parse(
          new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: false,
          }).decode(body),
        ),
      );
    } catch {
      return reply(400);
    }
    if (!payload || typeof payload.action !== "string") return reply(400);

    if (event === "check_run") {
      if (payload.action !== "requested_action") return reply(204);
      return acceptButton(payload, deliveryId, env, githubFetch, span);
    }

    step = "registration";
    const change = registrationChange(event, payload);
    if (change === undefined) return reply(400);
    if (!change) return reply(204);

    // Uninstall and repository-removal webhooks always run so cleanup succeeds
    // even after an account leaves ALLOWED_GITHUB_ACCOUNT_IDS.
    if (
      change.action === "register" &&
      !isAccountAllowed(
        env.ALLOWED_GITHUB_ACCOUNT_IDS,
        change.repositoryOwnerId,
      )
    ) {
      return Response.json(
        {
          error: "account-not-allowed",
          detail: accountNotAllowedDetail(change.repositoryOwnerId),
        },
        { status: 403 },
      );
    }

    await env.REPOSITORY_REGISTRATIONS.getByName("github").apply(
      deliveryId,
      change,
    );
    return reply(204);
  } catch (error) {
    logDependencyFailure("GitHub webhook failed", step, error);
    return reply(503);
  }
}
