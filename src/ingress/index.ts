import { DependencyFailure, logDependencyFailure } from "../failures.ts";
import { createGitHubApp, type GitHubAppEnv } from "../github/app.ts";
import { type EventQueue, enqueueEvent } from "../messages/envelope.ts";
import type { RepositoryRegistrations } from "../state/repository-registrations.ts";
import { readEvent } from "./events.ts";
import { createOidcVerifier } from "./oidc.ts";

interface Env extends GitHubAppEnv {
  RELEASE_EVENTS: EventQueue;
  REPOSITORY_REGISTRATIONS?: DurableObjectNamespace<RepositoryRegistrations>;
}

const refusalStatus = {
  "invalid-message": 400,
  unauthenticated: 401,
  "unregistered-repository": 403,
  "workflow-not-allowed": 403,
};

function refuse(error: keyof typeof refusalStatus, detail: string): Response {
  return Response.json({ error, detail }, { status: refusalStatus[error] });
}

export function createIngress(
  fetchGitHub: typeof fetch = (...args) => fetch(...args),
) {
  const verifyOidc = createOidcVerifier(fetchGitHub);

  return {
    async fetch(request, env) {
      if (new URL(request.url).pathname !== "/v1/events") {
        return new Response(null, { status: 404 });
      }
      if (request.method !== "POST") {
        return new Response(null, { status: 405, headers: { Allow: "POST" } });
      }

      let step = "signing keys or token verification";
      try {
        const identity = await verifyOidc(request.headers.get("Authorization"));
        if (!identity) {
          return refuse(
            "unauthenticated",
            "A valid GitHub Actions bearer token is required",
          );
        }

        const { repositoryId, repositoryOwnerId, provenance } = identity;
        step = "registration";
        if (!env.REPOSITORY_REGISTRATIONS) {
          throw new DependencyFailure(
            "Repository registration binding is missing",
          );
        }
        const registration =
          await env.REPOSITORY_REGISTRATIONS.getByName(
            "github",
          ).getRegistration(repositoryId);
        if (
          !registration ||
          registration.repositoryId !== repositoryId ||
          registration.repositoryOwnerId !== repositoryOwnerId
        ) {
          return refuse(
            "unregistered-repository",
            "Repository and owner IDs must match a registration",
          );
        }

        step = "event validation";
        const event = await readEvent(request);
        if (!event) {
          return refuse(
            "invalid-message",
            "Expected a JSON release event conforming to the v1 specification",
          );
        }

        // The environment-reviewers approval path belongs to the Gated level.
        if (event.type === "ReleaseApproved") {
          return refuse(
            "workflow-not-allowed",
            "Workflow approval requires the Gated release service",
          );
        }
        if (event.type === "ReleaseStarted") {
          step = "repository metadata";
          const repository = await createGitHubApp(
            env,
            fetchGitHub,
          ).getRepository(registration);
          if (!repository) {
            return refuse(
              "unregistered-repository",
              "The registration no longer matches GitHub",
            );
          }
          const ref = `refs/heads/${repository.defaultBranch}`;
          if (
            provenance.ref !== ref ||
            provenance.workflow_ref !==
              `${repository.fullName}/.github/workflows/version.yml@${ref}`
          ) {
            return refuse(
              "workflow-not-allowed",
              "ReleaseStarted requires version.yml on the repository's default branch",
            );
          }
        }

        const { type, release, body } = event;
        const eventStep = "step" in event ? event.step : undefined;
        step = "queue";
        await enqueueEvent(env.RELEASE_EVENTS, {
          id: `${provenance.run_id}:${provenance.run_attempt}:${type}`,
          type,
          repository_id: repositoryId,
          repository_owner_id: repositoryOwnerId,
          release_id: `${repositoryId}/${release}`,
          ...(eventStep === undefined ? {} : { step: eventStep }),
          provenance,
          body,
        });

        return new Response(null, { status: 202 });
      } catch (error) {
        logDependencyFailure("Workflow ingress failed", step, error);
        return new Response(null, { status: 503 });
      }
    },
  } satisfies ExportedHandler<Env>;
}

export default createIngress();
