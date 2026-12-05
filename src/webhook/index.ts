import { logDependencyFailure } from "../failures.ts";
import { createGitHubApp, type GitHubAppEnv } from "../github/app.ts";
import { readSecret, type Secret } from "../github/secrets.ts";
import { type EventQueue, enqueueEvent } from "../messages/envelope.ts";
import type { ReleaseIndex } from "../state/release-index.ts";
import type {
  RegistrationChange,
  RepositoryRegistrations,
} from "../state/repository-registrations.ts";

interface WebhookEnv extends GitHubAppEnv {
  GITHUB_WEBHOOK_SECRET: Secret;
  RELEASE_EVENTS: EventQueue;
  REPOSITORY_REGISTRATIONS: DurableObjectNamespace<RepositoryRegistrations>;
  RELEASE_INDEX: DurableObjectNamespace<ReleaseIndex>;
}

const webhookPath = "/webhooks/github";
// GitHub caps its webhook deliveries at 25 MB.
const maxWebhookBytes = 25 * 1024 * 1024;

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

async function readWebhookBody(
  request: Request,
): Promise<ArrayBuffer | undefined> {
  if (Number(request.headers.get("content-length")) > maxWebhookBytes) return;
  if (!request.body) return new ArrayBuffer(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxWebhookBytes) {
        await reader.cancel();
        return;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body.buffer;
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

function buttonEvent(identifier: unknown) {
  if (identifier === "retry") return "RetryRequested";
  if (identifier === "abandon") return "ReleaseAbandoned";
}

async function acceptButton(
  payload: Record<string, unknown>,
  deliveryId: string,
  env: WebhookEnv,
  githubFetch?: typeof fetch,
): Promise<Response> {
  const type = buttonEvent(record(payload.requested_action)?.identifier);
  if (!type) return reply(204);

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
  if (sender.type !== "User" || actor.login.toLowerCase() === "ghost")
    return reply(403);

  let step = "registration";
  try {
    const registration =
      await env.REPOSITORY_REGISTRATIONS.getByName("github").getRegistration(
        repositoryId,
      );
    if (
      registration?.installationId !== installationId ||
      registration.repositoryOwnerId !== repositoryOwnerId
    )
      return reply(403);

    step = "check run";
    const releaseId = await env.RELEASE_INDEX.getByName(
      String(repositoryId),
    ).findReleaseForCheckRun(checkRunId);
    const prefix = `${repositoryId}/`;
    if (!releaseId?.startsWith(prefix) || releaseId.length === prefix.length)
      return reply(403);

    step = "collaborator permission";
    const github = createGitHubApp(env, githubFetch);
    if (!(await github.hasWriteAccess(registration, actor))) return reply(403);

    step = "queue";
    await enqueueEvent(env.RELEASE_EVENTS, {
      id: deliveryId,
      type,
      repository_id: registration.repositoryId,
      repository_owner_id: registration.repositoryOwnerId,
      release_id: releaseId,
      provenance: { sender: actor },
      body: {},
    });
    return reply(202);
  } catch (error) {
    logDependencyFailure("GitHub webhook failed", step, error);
    return reply(step === "collaborator permission" ? 502 : 503);
  }
}

export function createWebhookHandler(githubFetch?: typeof fetch) {
  return {
    async fetch(request, env) {
      if (new URL(request.url).pathname !== webhookPath) return reply(404);
      if (request.method !== "POST") {
        return new Response(null, { status: 405, headers: { allow: "POST" } });
      }

      const signature = request.headers.get("x-hub-signature-256");
      const digest = signature?.match(/^sha256=([0-9a-f]{64})$/i)?.[1];
      if (!digest) return reply(401);

      let step = "signature";
      try {
        const body = await readWebhookBody(request);
        if (body === undefined) return reply(413);
        const secret = await readSecret(env.GITHUB_WEBHOOK_SECRET);
        if (!(await verified(digest, secret, body))) return reply(401);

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
          return acceptButton(payload, deliveryId, env, githubFetch);
        }

        step = "registration";
        const change = registrationChange(event, payload);
        if (change === undefined) return reply(400);
        if (change) {
          await env.REPOSITORY_REGISTRATIONS.getByName("github").apply(
            deliveryId,
            change,
          );
        }
        return reply(204);
      } catch (error) {
        logDependencyFailure("GitHub webhook failed", step, error);
        return reply(503);
      }
    },
  } satisfies ExportedHandler<WebhookEnv>;
}

export default createWebhookHandler();
