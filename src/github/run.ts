import { DependencyFailure } from "../failures.ts";
import type { HookRunReport, JobState, RunReport } from "../saga/ports.ts";
import type { GitHubSagaRepository } from "./app.ts";
import { hasNextPage, positiveInteger, requireOk } from "./responses.ts";

// The release-chain workflows expose these names to the saga's run follow-up.
// See the report job and builds in docs/technical-designs/release-workflow-templates.yml.
export const RELEASE_JOB_NAMES = { report: "Report", stage: "Stage" } as const;

// A release hook's `run-<hook>.yml` calls the hook's workflow from its job
// `hook`, so GitHub lists that workflow's jobs as `hook / <name>`, and a
// skipped call as one job named `hook`. See `hook-jobs` in
// docs/technical-designs/release-workflow-templates.yml.
export const HOOK_JOB_PREFIX = "hook / ";

interface Job {
  name: string;
  attempt: number;
  state: JobState;
}

const statePriority: Record<JobState, number> = {
  missing: 0,
  success: 1,
  skipped: 2,
  cancelled: 3,
  failure: 4,
  pending: 5,
};

const pendingStates = new Set([
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
]);

function jobState(status: string, conclusion: string | null): JobState {
  if (pendingStates.has(status)) return "pending";
  if (status === "completed") {
    switch (conclusion) {
      case "success":
      case "cancelled":
      case "skipped":
        return conclusion;
      case "neutral":
        return "skipped";
      case "failure":
      case "action_required":
      case "timed_out":
        return "failure";
    }
  }
  throw new DependencyFailure("GitHub returned an unknown job state");
}

async function readJobs(
  repository: GitHubSagaRepository,
  path: string,
  attempt: number,
  exactAttempt: boolean,
): Promise<Map<string, Job>> {
  const jobs = new Map<string, Job>();
  // GitHub lists carried jobs again under the new attempt. For Tracked runs,
  // read that attempt's jobs directly. Versioned reads keep the latest job
  // visible to their selected attempt.
  const jobsPath = exactAttempt
    ? `${path}/attempts/${attempt}/jobs?`
    : `${path}/jobs?filter=all&`;
  for (let page = 1; ; page++) {
    const response = await repository.request(
      `${jobsPath}per_page=100&page=${page}`,
    );
    requireOk(response, "workflow jobs");
    const body = await response.json<{
      jobs: {
        name: string;
        run_attempt?: number;
        status: string;
        conclusion: string | null;
      }[];
    }>();
    for (const job of body.jobs) {
      const jobAttempt =
        job.run_attempt ??
        (exactAttempt || attempt === 1 ? attempt : undefined);
      if (
        !positiveInteger(jobAttempt) ||
        (exactAttempt && jobAttempt !== attempt) ||
        typeof job.name !== "string"
      )
        throw new DependencyFailure("GitHub returned incomplete job data");
      const previous = jobs.get(job.name);
      if (jobAttempt > attempt || (previous && jobAttempt < previous.attempt))
        continue;
      const state = jobState(job.status, job.conclusion);
      // Display names can collide in one attempt, including across pages.
      if (
        previous?.attempt === jobAttempt &&
        statePriority[previous.state] >= statePriority[state]
      )
        continue;
      jobs.set(job.name, {
        name: job.name,
        attempt: jobAttempt,
        state,
      });
    }
    if (!hasNextPage(response)) return jobs;
  }
}

function workingState(jobs: Map<string, Job>, step: string): JobState {
  const work = [...jobs.values()].filter(
    (job) => job.name !== RELEASE_JOB_NAMES.report,
  );
  if (work.some(({ state }) => state === "pending")) return "pending";
  if (work.some(({ state }) => state === "failure")) return "failure";
  if (work.some(({ state }) => state === "cancelled")) return "cancelled";

  // The build's Stage job completes the work. Its optional build matrix
  // can be skipped when there are no GitHub Release binaries to stage.
  if (step === "built")
    return jobs.get(RELEASE_JOB_NAMES.stage)?.state ?? "missing";

  if (work.length === 0) return "missing";
  if (work.some(({ state }) => state === "skipped")) return "skipped";
  return "success";
}

interface RunFacts {
  attempt: number;
  createdAt: string;
  status: string;
  conclusion?: string;
}

async function readRunFacts(
  repository: GitHubSagaRepository,
  path: string,
  runId: number,
): Promise<RunFacts> {
  const response = await repository.request(path);
  requireOk(response, "workflow run");
  const run = await response.json<{
    id?: number;
    run_attempt?: number;
    status: string;
    conclusion?: string;
    created_at: string;
  }>();
  const attempt = run?.run_attempt;
  if (
    run?.id !== runId ||
    !positiveInteger(attempt) ||
    !Number.isFinite(Date.parse(run.created_at)) ||
    !(run.status === "completed" || pendingStates.has(run.status))
  )
    throw new DependencyFailure("GitHub returned incomplete run data");
  return {
    attempt,
    createdAt: run.created_at,
    status: run.status,
    conclusion: run.conclusion,
  };
}

/** Read the requested attempt even when a manual rerun is GitHub's latest. */
async function readExpectedRun(
  repository: GitHubSagaRepository,
  path: string,
  runId: number,
  expected?: number,
): Promise<RunFacts> {
  const latest = await readRunFacts(repository, path, runId);
  if (expected === undefined || latest.attempt === expected) return latest;
  const selected = await readRunFacts(
    repository,
    `${path}/attempts/${expected}`,
    runId,
  );
  if (selected.attempt !== expected)
    throw new DependencyFailure(
      "GitHub returned the wrong workflow run attempt",
    );
  return selected;
}

/** Every job GitHub lists for one attempt of a run, and only that attempt. */
async function readAttemptJobs(
  repository: GitHubSagaRepository,
  path: string,
  attempt: number,
): Promise<{ name: string; state: JobState }[]> {
  const jobs: { name: string; state: JobState }[] = [];
  for (let page = 1; ; page++) {
    const response = await repository.request(
      `${path}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
    );
    requireOk(response, "workflow run attempt jobs");
    const body = await response.json<{
      jobs?: { name: string; status: string; conclusion: string | null }[];
    }>();
    if (!Array.isArray(body?.jobs))
      throw new DependencyFailure("GitHub returned incomplete job data");
    for (const job of body.jobs) {
      if (typeof job?.name !== "string")
        throw new DependencyFailure("GitHub returned incomplete job data");
      jobs.push({
        name: job.name,
        state: jobState(job.status, job.conclusion),
      });
    }
    if (!hasNextPage(response)) return jobs;
  }
}

/**
 * Reads a release hook's run as `hook-settlement` in
 * docs/technical-designs/release-orchestration.yml describes: only once
 * GitHub reports the latest attempt completed, and then from that attempt's
 * own jobs, never from the run's conclusion or an earlier attempt's jobs.
 */
export async function readHookRun(
  repository: GitHubSagaRepository,
  runId: number,
  expectedAttempt?: number,
): Promise<HookRunReport> {
  const path = `/actions/runs/${runId}`;
  const run = await readExpectedRun(repository, path, runId, expectedAttempt);
  const facts = { attempt: run.attempt, createdAt: run.createdAt };
  const pending = { ...facts, status: "pending", hook: "pending" } as const;
  if (run.status !== "completed") return pending;

  const jobs = await readAttemptJobs(repository, path, run.attempt);
  // GitHub concludes such an attempt `startup_failure`; the jobs decide.
  if (jobs.length === 0)
    return { ...facts, status: "completed", hook: "never-started" };
  if (jobs.some(({ state }) => state === "pending")) return pending;
  const hook = jobs
    .filter(({ name }) => name.startsWith(HOOK_JOB_PREFIX))
    .map(({ state }) => state);
  return {
    ...facts,
    status: "completed",
    hook:
      hook.length === 0
        ? "missing"
        : hook.includes("failure")
          ? "failure"
          : hook.includes("cancelled")
            ? "cancelled"
            : "success",
  };
}

export async function readWorkflowRun(
  repository: GitHubSagaRepository,
  runId: number,
  step: string,
  expectedAttempt?: number,
): Promise<RunReport> {
  const path = `/actions/runs/${runId}`;
  const run = await readExpectedRun(repository, path, runId, expectedAttempt);
  const { attempt } = run;
  const jobs = await readJobs(
    repository,
    path,
    attempt,
    expectedAttempt !== undefined,
  );
  const facts = { attempt, createdAt: run.createdAt };
  if (
    run.status === "completed" &&
    (run.conclusion === "startup_failure" || jobs.size === 0)
  )
    return {
      ...facts,
      status: "never-started",
      working: "missing",
      report: "missing",
    };
  // A job from an older attempt is evidence of carried work only once the
  // current attempt has ended. It may still be queued to run again.
  if (run.status !== "completed") {
    for (const job of jobs.values()) {
      if (job.attempt < attempt) job.state = "pending";
    }
  } else if ([...jobs.values()].some(({ state }) => state === "pending")) {
    throw new DependencyFailure(
      "GitHub still reports jobs pending for the completed run",
    );
  }

  return {
    ...facts,
    status: run.status === "completed" ? "completed" : "pending",
    working: workingState(jobs, step),
    report: jobs.get(RELEASE_JOB_NAMES.report)?.state ?? "missing",
  };
}
