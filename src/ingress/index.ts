import { DependencyFailure, logDependencyFailure } from "../failures.ts";
import { createGitHubApp, type GitHubAppEnv } from "../github/app.ts";
import { type EventQueue, enqueueEvent } from "../messages/envelope.ts";
import { workflowAt } from "../messages/workflow-ref.ts";
import type { ReleaseSaga } from "../state/index.ts";
import type {
  Registration,
  RepositoryRegistrations,
} from "../state/repository-registrations.ts";
import { readEvent } from "./events.ts";
import {
  createOidcVerifier,
  numericId,
  type WorkflowIdentity,
} from "./oidc.ts";
import { readVerificationRequest } from "./verification.ts";

interface Env extends GitHubAppEnv {
  RELEASE_EVENTS: EventQueue;
  REPOSITORY_REGISTRATIONS?: DurableObjectNamespace<RepositoryRegistrations>;
  RELEASE_SAGAS?: DurableObjectNamespace<ReleaseSaga>;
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

/** A workflow's call, once its token and its repository's registration are checked. */
interface WorkflowCall {
  request: Request;
  env: Env;
  identity: WorkflowIdentity;
  registration: Registration;
  /** Names the dependency the call is waiting on, for the failure log. */
  waitingOn(step: string): void;
}

export function createIngress(
  fetchGitHub: typeof fetch = (...args) => fetch(...args),
) {
  const verifyOidc = createOidcVerifier(fetchGitHub);

  /** `POST /v1/events`: queues a release event from a workflow. */
  async function receiveEvent(call: WorkflowCall): Promise<Response> {
    const { request, env, identity, registration, waitingOn } = call;
    const { repositoryId, repositoryOwnerId, provenance } = identity;
    waitingOn("event validation");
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
      waitingOn("repository metadata");
      const repository = await createGitHubApp(env, fetchGitHub).getRepository(
        registration,
      );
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
    waitingOn("queue");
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
  }

  /**
   * `POST /v1/dispatch-verification`: answers a run that asks whether it may
   * do a step's work, as `dispatch-verification` in repository-trust.yml
   * describes. The release's saga answers for the asking attempt, the
   * token's `run_id` and `run_attempt`, and records it with the run.
   */
  async function verifyDispatch(call: WorkflowCall): Promise<Response> {
    const { request, env, identity, waitingOn } = call;
    const { repositoryId, provenance } = identity;
    waitingOn("verification request validation");
    const asked = await readVerificationRequest(request);
    if (!asked) {
      return refuse(
        "invalid-message",
        "Expected a JSON dispatch verification request conforming to the v1 specification",
      );
    }
    const runId = numericId(provenance.run_id);
    const attempt = numericId(provenance.run_attempt);
    if (runId === undefined || attempt === undefined) {
      return refuse(
        "unauthenticated",
        "The token's run_id and run_attempt must be numeric IDs",
      );
    }
    // A step runs at the release's tag, checked here, where no plan is
    // needed, so the refusal holds whether or not the release has started.
    // A release hook runs at its release unit's tag, which only the plan
    // names: the saga's Durable Object checks that tag, as it checks the
    // workflow file of every step against the plan.
    const at = workflowAt(provenance.workflow_ref);
    const hook = asked.step.startsWith("ran:");
    if (at === undefined || (!hook && at.tag !== asked.release)) {
      return refuse(
        "workflow-not-allowed",
        hook
          ? `Dispatch verification for ${asked.step} requires a workflow at a tag`
          : `Dispatch verification for ${asked.release} requires a workflow at refs/tags/${asked.release}`,
      );
    }
    const { workflow, tag } = at;

    waitingOn("release saga");
    if (!env.RELEASE_SAGAS) {
      throw new DependencyFailure("Release saga binding is missing");
    }
    const verification = await env.RELEASE_SAGAS.getByName(
      `${repositoryId}/${asked.release}`,
    ).verify({
      step: asked.step,
      runId,
      attempt,
      workflow,
      ...(hook ? { tag } : {}),
    });
    if ("refused" in verification) {
      return refuse(verification.refused, verification.detail);
    }
    return Response.json(
      verification.answer === "run"
        ? { answer: "run" }
        : { answer: "stop", reason: verification.reason },
    );
  }

  const routes = new Map<string, (call: WorkflowCall) => Promise<Response>>([
    ["/v1/events", receiveEvent],
    ["/v1/dispatch-verification", verifyDispatch],
  ]);

  return {
    async fetch(request, env) {
      const route = routes.get(new URL(request.url).pathname);
      if (!route) {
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

        const { repositoryId, repositoryOwnerId } = identity;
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

        return await route({
          request,
          env,
          identity,
          registration,
          waitingOn: (next) => {
            step = next;
          },
        });
      } catch (error) {
        logDependencyFailure("Workflow ingress failed", step, error);
        return new Response(null, { status: 503 });
      }
    },
  } satisfies ExportedHandler<Env>;
}

export default createIngress();
