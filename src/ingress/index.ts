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
import { readDispatchCheck, readVerificationRequest } from "./verification.ts";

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

async function lookupRegistration(env: Env, repositoryId: number) {
  if (!env.REPOSITORY_REGISTRATIONS)
    throw new DependencyFailure("Repository registration binding is missing");
  return env.REPOSITORY_REGISTRATIONS.getByName("github").getRegistration(
    repositoryId,
  );
}

const opaqueStop = () => Response.json({ answer: "stop" });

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

  async function dispatchAnswer(
    env: Env,
    repositoryId: number,
    release: string,
    check: {
      step: string;
      runId: number;
      attempt: number;
      workflow: string;
      tag?: string;
    },
    opaque = false,
  ): Promise<Response> {
    if (!env.RELEASE_SAGAS) {
      throw new DependencyFailure("Release saga binding is missing");
    }
    const answer = await env.RELEASE_SAGAS.getByName(
      `${repositoryId}/${release}`,
    ).verify(check);
    if (opaque) return Response.json({ answer: answer.answer });
    if (answer.answer === "stop")
      return refuse(
        "workflow-not-allowed",
        `${answer.reason}. See the Intentional Release check. If the step failed, use Retry there.`,
      );
    return Response.json(answer);
  }

  /** Signed adapter for workflows already tagged with the v1 client. */
  async function verifyDispatch(call: WorkflowCall): Promise<Response> {
    const { request, env, identity, waitingOn } = call;
    const { repositoryId, provenance } = identity;
    waitingOn("verification request validation");
    const asked = await readVerificationRequest(request);
    if (!asked) {
      return refuse(
        "invalid-message",
        "Expected a v1 dispatch verification request",
      );
    }
    const runId = numericId(provenance.run_id);
    const attempt = numericId(provenance.run_attempt);
    if (runId === undefined || attempt === undefined) {
      return refuse(
        "unauthenticated",
        "The token's run ID and attempt must be numeric",
      );
    }
    const at = workflowAt(provenance.workflow_ref);
    if (!at || (!asked.step.startsWith("ran:") && at.tag !== asked.release)) {
      return refuse(
        "workflow-not-allowed",
        "Dispatch verification requires the workflow at the expected tag",
      );
    }
    waitingOn("release saga");
    return dispatchAnswer(env, repositoryId, asked.release, {
      step: asked.step,
      runId,
      attempt,
      ...at,
    });
  }

  /** Public query. The request names a candidate and grants no authority. */
  async function checkDispatch(
    request: Request,
    env: Env,
    waitingOn: WorkflowCall["waitingOn"],
  ): Promise<Response> {
    waitingOn("verification request validation");
    const asked = await readDispatchCheck(request);
    if (!asked) return opaqueStop();
    waitingOn("registration");
    const registration = await lookupRegistration(env, asked.repository_id);
    if (registration?.repositoryId !== asked.repository_id) return opaqueStop();
    waitingOn("release saga");
    return dispatchAnswer(
      env,
      asked.repository_id,
      asked.release,
      {
        step: asked.step,
        runId: asked.run_id,
        attempt: asked.run_attempt,
        workflow: asked.workflow,
      },
      true,
    );
  }

  const routes = new Map<string, (call: WorkflowCall) => Promise<Response>>([
    ["/v1/events", receiveEvent],
    ["/v1/dispatch-verification", verifyDispatch],
  ]);

  return {
    async fetch(request, env) {
      const path = new URL(request.url).pathname;
      const route = routes.get(path);
      const tokenless = path === "/v2/dispatch-verification";
      if (!route && !tokenless) {
        return new Response(null, { status: 404 });
      }
      if (request.method !== "POST") {
        return new Response(null, { status: 405, headers: { Allow: "POST" } });
      }

      let step = "signing keys or token verification";
      const waitingOn = (next: string) => {
        step = next;
      };
      try {
        if (!route) return await checkDispatch(request, env, waitingOn);
        const identity = await verifyOidc(request.headers.get("Authorization"));
        if (!identity) {
          return refuse(
            "unauthenticated",
            "A valid GitHub Actions bearer token is required",
          );
        }

        const { repositoryId, repositoryOwnerId } = identity;
        step = "registration";
        const registration = await lookupRegistration(env, repositoryId);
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
          waitingOn,
        });
      } catch (error) {
        logDependencyFailure("Workflow ingress failed", step, error);
        return new Response(null, { status: 503 });
      }
    },
  } satisfies ExportedHandler<Env>;
}

export default createIngress();
