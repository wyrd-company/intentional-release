import { DependencyFailure, logDependencyFailure } from "../failures.ts";
import type { GitHub, RerunOutcome } from "../saga/ports.ts";
import type { Registration } from "../state/repository-registrations.ts";
import {
  type createGitHubApp,
  dispatchDiagnostic,
  GitHubRateLimit,
  type GitHubSagaRepository,
} from "./app.ts";
import { publishReleaseCheck } from "./release-check.ts";
import { positiveInteger, requireOk } from "./responses.ts";
import { readHookRun, readWorkflowRun } from "./run.ts";

const REQUEST_TIMEOUT_MS = 10_000;
const ATTEMPT_LOOKUP_DELAYS_MS = [0, 250, 750, 1_500, 3_000];
const MAX_ATTEMPTS_TO_INSPECT = 6;

type RerunRequest = Parameters<GitHub["rerunFailedJobs"]>[0];

async function readAttempt(
  github: GitHubSagaRepository,
  runId: number,
  signal: AbortSignal,
  attempt?: number,
) {
  const path = `/actions/runs/${runId}`;
  const response = await github.request(
    attempt === undefined ? path : `${path}/attempts/${attempt}`,
    { signal },
  );
  requireOk(response, "workflow attempt");
  const data = await response.json<{
    id?: unknown;
    run_attempt?: unknown;
    triggering_actor?: { id?: unknown };
  }>();
  if (
    data?.id !== runId ||
    !positiveInteger(data.run_attempt) ||
    (attempt !== undefined && data.run_attempt !== attempt)
  )
    throw new DependencyFailure(
      "GitHub returned invalid workflow attempt data",
    );
  return { number: data.run_attempt, actor: data.triggering_actor?.id };
}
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
  appActorId?: number,
  wait = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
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

  async function rerun(
    { runId, correlate, ...identity }: RerunRequest,
    operation: "rerun" | "rerun-failed-jobs",
  ) {
    return mutate(
      identity,
      async (github, initialSignal): Promise<RerunOutcome> => {
        let baseline: number | undefined;
        if (correlate) {
          if (!positiveInteger(appActorId))
            return { outcome: "attempt-unconfirmed" };
          try {
            baseline = (await readAttempt(github, runId, initialSignal)).number;
          } catch {
            return { outcome: "attempt-unconfirmed" };
          }
        }
        const reply = await github.request(
          `/actions/runs/${runId}/${operation}`,
          {
            method: "POST",
            signal:
              baseline === undefined
                ? initialSignal
                : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          },
        );
        if (reply.status !== 201) return mutationRefusal(reply);
        if (baseline === undefined) return { outcome: "started" };

        // A 201 does not name the new attempt. Read the individual attempts
        // after the baseline and accept a unique match to the service's App.
        const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        let inspected = baseline;
        let matched: number | undefined;
        try {
          for (const delay of ATTEMPT_LOOKUP_DELAYS_MS) {
            if (delay > 0) await wait(delay);
            const latest = (await readAttempt(github, runId, signal)).number;
            if (latest - baseline > MAX_ATTEMPTS_TO_INSPECT)
              return { outcome: "attempt-unconfirmed" };
            for (; inspected < latest; inspected += 1) {
              const candidate = await readAttempt(
                github,
                runId,
                signal,
                inspected + 1,
              );
              if (candidate.actor !== appActorId) continue;
              if (matched !== undefined)
                return { outcome: "attempt-unconfirmed" };
              matched = candidate.number;
            }
          }
          return matched === undefined
            ? { outcome: "attempt-unconfirmed" }
            : { outcome: "started", attempt: matched };
        } catch {
          return { outcome: "attempt-unconfirmed" };
        }
      },
    );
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

    rerunFailedJobs(request) {
      return rerun(request, "rerun-failed-jobs");
    },

    rerunAllJobs(request) {
      return rerun(request, "rerun");
    },

    async readHookRun({ runId, attempt, ...identity }) {
      return readHookRun(await repository(identity, "actions"), runId, attempt);
    },

    async readRun({ runId, step, attempts, ...identity }) {
      return readWorkflowRun(
        await repository(identity, "actions"),
        runId,
        step,
        attempts,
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
