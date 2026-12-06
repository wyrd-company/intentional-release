import { DependencyFailure } from "../failures.ts";
import type { GitHub } from "../saga/ports.ts";
import type { Registration } from "../state/repository-registrations.ts";
import { type createGitHubApp, GitHubRateLimit } from "./app.ts";
import { publishReleaseCheck } from "./release-check.ts";
import { positiveInteger } from "./responses.ts";
import { readWorkflowRun } from "./run.ts";

const REQUEST_TIMEOUT_MS = 10_000;
const noRegistration =
  "No matching GitHub App registration for the release repository";
class UnregisteredRepository extends DependencyFailure {}

type MutationFailure =
  | { outcome: "rate-limited"; retryAfterSeconds: number }
  | { outcome: "unknown"; message: string };

function mutationFailure(error: unknown): MutationFailure {
  if (error instanceof GitHubRateLimit)
    return {
      outcome: "rate-limited",
      retryAfterSeconds: error.retryAfterSeconds,
    };
  return {
    outcome: "unknown",
    message:
      error instanceof DependencyFailure
        ? error.message
        : "No confirmed GitHub response",
  };
}

function mutationRefusal(response: Response) {
  const message = `HTTP ${response.status}`;
  // A server or transport failure does not establish that no run started.
  if (
    response.status >= 400 &&
    response.status < 500 &&
    response.status !== 408
  )
    return { outcome: "refused", message } as const;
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

  return {
    async dispatchWorkflow({ workflow, ref, inputs, ...identity }) {
      try {
        const github = await repository(identity, "actions");
        const response = await github.request(
          `/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
          { method: "POST", body: { ref: `refs/tags/${ref}`, inputs } },
        );
        if (response.status === 404)
          return {
            outcome: "workflow-not-found",
            message: `${workflow} (HTTP 404)`,
          };
        if (response.status !== 200) return mutationRefusal(response);

        const result = await response.json<{ workflow_run_id?: unknown }>();
        return positiveInteger(result?.workflow_run_id)
          ? { outcome: "started", runId: result.workflow_run_id }
          : {
              outcome: "unknown",
              message: "GitHub returned no workflow run ID",
            };
      } catch (error) {
        if (error instanceof UnregisteredRepository)
          return { outcome: "refused", message: error.message };
        return mutationFailure(error);
      }
    },

    async rerunFailedJobs({ runId, ...identity }) {
      try {
        const github = await repository(identity, "actions");
        const response = await github.request(
          `/actions/runs/${runId}/rerun-failed-jobs`,
          { method: "POST" },
        );
        if (response.status === 201) return { outcome: "started" };
        return mutationRefusal(response);
      } catch (error) {
        return mutationFailure(error);
      }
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
