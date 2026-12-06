import { DependencyFailure, logDependencyFailure } from "../failures.ts";
import type { GitHub } from "../saga/ports.ts";
import type { Registration } from "../state/repository-registrations.ts";
import {
  type createGitHubApp,
  dispatchDiagnostic,
  GitHubRateLimit,
  type GitHubSagaRepository,
} from "./app.ts";
import { publishReleaseCheck } from "./release-check.ts";
import { positiveInteger } from "./responses.ts";
import { readHookRun, readWorkflowRun } from "./run.ts";

const REQUEST_TIMEOUT_MS = 10_000;
const noRegistration =
  "No matching GitHub App registration for the release repository";
class UnregisteredRepository extends DependencyFailure {}

const rateLimited = (error: GitHubRateLimit, forDispatch: boolean) => ({
  outcome: "rate-limited" as const,
  retryAfterSeconds: error.retryAfterSeconds,
  ...(forDispatch && { diagnostic: error.diagnostic }),
});

async function refusalMessage(response: Response): Promise<string> {
  const body = await response.json<{ message?: unknown }>().catch(() => null);
  const detail =
    typeof body?.message === "string"
      ? body.message.replace(/\s+/g, " ").trim().slice(0, 300)
      : "";
  return detail
    ? `HTTP ${response.status}: ${detail}`
    : `HTTP ${response.status}`;
}

async function mutationRefusal(response: Response) {
  const message = `HTTP ${response.status}`;
  // A server or transport failure does not establish that no run started.
  if (
    response.status >= 400 &&
    response.status < 500 &&
    response.status !== 408
  )
    return {
      outcome: "refused",
      message: await refusalMessage(response),
    } as const;
  return { outcome: "unknown", message } as const;
}

export function createSagaGitHub(
  app: ReturnType<typeof createGitHubApp>,
  getRegistration: (repositoryId: number) => Promise<Registration | undefined>,
): GitHub {
  async function repository(
    {
      repositoryId,
      repositoryOwnerId,
    }: { repositoryId: number; repositoryOwnerId: number },
    permission: "actions" | "checks",
  ) {
    const registration = await getRegistration(repositoryId);
    if (registration?.repositoryOwnerId !== repositoryOwnerId)
      throw new UnregisteredRepository(noRegistration);
    const scoped = await app.getSagaRepository(
      registration,
      permission,
      AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    );
    if (!scoped) throw new UnregisteredRepository(noRegistration);
    return scoped;
  }

  async function mutate<T>(
    identity: Parameters<typeof repository>[0],
    send: (github: GitHubSagaRepository, signal: AbortSignal) => Promise<T>,
    { forDispatch = false }: { forDispatch?: boolean } = {},
  ) {
    let github: GitHubSagaRepository;
    try {
      github = await repository(identity, "actions");
    } catch (error) {
      if (error instanceof UnregisteredRepository)
        return { outcome: "refused", message: error.message } as const;
      if (error instanceof GitHubRateLimit)
        return rateLimited(error, forDispatch);
      logDependencyFailure(
        "GitHub mutation was not sent",
        "repository access",
        error,
      );
      return { outcome: "not-sent" } as const;
    }
    try {
      // Start the POST's deadline after authentication and repository lookup.
      return await send(github, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    } catch (error) {
      if (error instanceof GitHubRateLimit)
        return rateLimited(error, forDispatch);
      return {
        outcome: "unknown",
        message: "No confirmed GitHub response",
        ...(forDispatch && { diagnostic: dispatchDiagnostic() }),
      } as const;
    }
  }

  return {
    dispatchWorkflow({ workflow, ref, inputs, ...identity }) {
      return mutate(
        identity,
        async (github, signal) => {
          const response = await github.request(
            `/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
            {
              method: "POST",
              signal,
              rateLimitRequest: "dispatch",
              body: { ref: `refs/tags/${ref}`, inputs },
            },
          );
          if (response.status === 404)
            return {
              outcome: "workflow-not-found",
              message: `${workflow} (${await refusalMessage(response)})`,
            } as const;
          if (response.status !== 200) {
            const outcome = await mutationRefusal(response);
            return outcome.outcome === "unknown"
              ? { ...outcome, diagnostic: dispatchDiagnostic(response) }
              : outcome;
          }

          const result = await response
            .json<{ workflow_run_id?: unknown }>()
            .catch(() => undefined);
          return positiveInteger(result?.workflow_run_id)
            ? { outcome: "started" as const, runId: result.workflow_run_id }
            : {
                outcome: "unknown" as const,
                message:
                  result === undefined
                    ? "No confirmed GitHub response"
                    : "GitHub returned no workflow run ID",
                diagnostic: dispatchDiagnostic(response),
              };
        },
        { forDispatch: true },
      );
    },

    rerunFailedJobs({ runId, ...identity }) {
      return mutate(identity, async (github, signal) => {
        const response = await github.request(
          `/actions/runs/${runId}/rerun-failed-jobs`,
          { method: "POST", signal },
        );
        if (response.status === 201) return { outcome: "started" } as const;
        return mutationRefusal(response);
      });
    },

    rerunAllJobs({ runId, ...identity }) {
      return mutate(identity, async (github, signal) => {
        const response = await github.request(`/actions/runs/${runId}/rerun`, {
          method: "POST",
          signal,
        });
        if (response.status === 201) return { outcome: "started" } as const;
        return mutationRefusal(response);
      });
    },

    async readHookRun({ runId, ...identity }) {
      return readHookRun(await repository(identity, "actions"), runId);
    },

    async readRun({ runId, step, ...identity }) {
      return readWorkflowRun(
        await repository(identity, "actions"),
        runId,
        step,
      );
    },

    async publishReleaseCheck({ checkRunId, status, ...identity }) {
      return publishReleaseCheck(
        await repository(identity, "checks"),
        status,
        checkRunId,
      );
    },
  };
}
