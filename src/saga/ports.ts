// The saga's ports: what it asks of GitHub, of a publish target and of the
// repository's release index. The saga is tested against fakes of these;
// the GitHub interface is implemented over the Intentional Release GitHub App
// (task 10), publish checks per target kind (task 12), and the release index
// as its own Durable Object (task 9).

import type {
  DispatchInputs,
  PlanTarget,
  ReleaseUnit,
  StagedTarget,
} from "./messages.ts";
import type { ReleaseStatus } from "./status.ts";

/** The only GitHub response data a dispatch diagnostic may log. */
export interface DispatchDiagnostic {
  status: number | null;
  retryAfterPresent: boolean;
  retryAfterSeconds?: number;
  request?: "token" | "repository" | "dispatch";
  rateLimit?: "primary" | "secondary";
  rateLimitRemaining?: string;
  rateLimitResource?: string;
  githubRequestId?: string;
}

/** What GitHub answered to a `workflow_dispatch`. */
export type DispatchOutcome =
  /** GitHub started a run and named it in its response. */
  | { outcome: "started"; runId: number }
  /** GitHub found no workflow of that path on the default branch. */
  | { outcome: "workflow-not-found"; message: string }
  /** GitHub answered with a rate limit; nothing was dispatched. */
  | {
      outcome: "rate-limited";
      retryAfterSeconds: number;
      diagnostic?: DispatchDiagnostic;
    }
  /** Repository access failed before the dispatch could be sent. */
  | { outcome: "not-sent" }
  /** GitHub refused the dispatch; no run started. */
  | { outcome: "refused"; message: string }
  /** No response, or one that does not say whether a run started. */
  | { outcome: "unknown"; message: string; diagnostic?: DispatchDiagnostic };

/** What GitHub answered to a request to re-run a run's failed jobs. */
export type RerunOutcome =
  | { outcome: "started"; attempt?: number }
  | { outcome: "attempt-unconfirmed" }
  /** GitHub will not re-run this run, such as one older than 30 days. */
  | { outcome: "refused"; message: string }
  | { outcome: "rate-limited"; retryAfterSeconds: number }
  | { outcome: "not-sent" }
  | { outcome: "unknown"; message: string };

/**
 * A job's state as GitHub reports it: still to finish, or its conclusion.
 * `missing` is a job the run does not have.
 */
export type JobState =
  | "pending"
  | "success"
  | "failure"
  | "cancelled"
  | "skipped"
  | "missing";

/** The state of a step's workflow run, job by job. */
export interface RunReport {
  /**
   * `pending` while the run is queued, in progress or waiting for an
   * environment's reviewers; `never-started` when GitHub did not start it.
   */
  status: "pending" | "completed" | "never-started";
  /** The run attempt GitHub reports on: the run's latest. */
  attempt: number;
  /** When GitHub created the run, an RFC 3339 time. */
  createdAt?: string;
  /** The job that does the step's work. */
  working: JobState;
  /** The job that reports the step's result to the service. */
  report: JobState;
}

/**
 * The state of a release hook's run, read from its latest attempt's own jobs,
 * as `hook-settlement` in docs/technical-designs/release-orchestration.yml
 * describes. GitHub's conclusion of the attempt plays no part: it marks an
 * attempt whose `hook` job was skipped `success`.
 */
export interface HookRunReport {
  /**
   * `completed` once GitHub reports the latest attempt completed with every
   * job of that attempt completed; `pending` until then.
   */
  status: "pending" | "completed";
  /** The run attempt GitHub reports on: the run's latest. */
  attempt: number;
  /** When GitHub created the run, an RFC 3339 time. */
  createdAt?: string;
  /**
   * What the completed attempt's jobs show. `never-started`: it lists no job
   * at all. Otherwise the result of its `hook / …` jobs, the jobs of the
   * hook's workflow: `success` when each succeeded or was skipped, `failure`
   * or `cancelled` when any failed or was cancelled, and `missing` when it
   * lists none, so the hook did no work. `pending` while it has not completed.
   */
  hook:
    | "pending"
    | "success"
    | "failure"
    | "cancelled"
    | "missing"
    | "never-started";
}

export interface RepositoryRef {
  repositoryId: number;
}

interface GitHubRepositoryRef extends RepositoryRef {
  repositoryOwnerId: number;
}

export interface GitHub {
  /** Dispatches the workflow at the release's tag with the step's inputs. */
  dispatchWorkflow(
    request: GitHubRepositoryRef & {
      workflow: string;
      ref: string;
      inputs: DispatchInputs;
    },
  ): Promise<DispatchOutcome>;
  /** Re-runs the failed jobs of a run, which re-runs cancelled jobs too. */
  rerunFailedJobs(
    request: GitHubRepositoryRef & { runId: number; correlate?: true },
  ): Promise<RerunOutcome>;
  /**
   * Re-runs every job of a run, with `POST …/runs/{run_id}/rerun`: a release
   * hook's Retry, so its `verify` job asks again.
   */
  rerunAllJobs(
    request: GitHubRepositoryRef & { runId: number; correlate?: true },
  ): Promise<RerunOutcome>;
  /** Reads a run's state, job by job. */
  readRun(
    request: GitHubRepositoryRef & {
      runId: number;
      step: string;
      attempts?: number[];
    },
  ): Promise<RunReport>;
  /** Reads a release hook's run from its latest attempt's own jobs. */
  readHookRun(
    request: GitHubRepositoryRef & { runId: number; attempt?: number },
  ): Promise<HookRunReport>;
  /**
   * Creates the release check on the tagged commit when `checkRunId` is not
   * given, or updates that check run, to show the status. Returns the check
   * run's id.
   */
  publishReleaseCheck(
    request: GitHubRepositoryRef & {
      checkRunId?: number;
      status: ReleaseStatus;
    },
  ): Promise<{ checkRunId: number }>;
}

/** Whether a publish target serves the released version. */
export type PublishCheck =
  | { state: "serving" }
  | { state: "not-serving"; detail?: string }
  /** The target serves the version with a checksum other than the staged file's. */
  | { state: "mismatch"; cause: string }
  /** The consumer path cannot be followed under the target's registry rules. */
  | { state: "refused"; cause: string };

export interface PublishTargets {
  /** Checks the target through its consumer path. */
  check(
    request: RepositoryRef & {
      releaseId: string;
      target: string;
      plan: PlanTarget;
      unit: ReleaseUnit;
      staged?: StagedTarget;
      built: Record<string, unknown>;
    },
  ): Promise<PublishCheck>;
}

/** The `release-order` gate's answer from the release index. */
export type ReleaseOrder =
  | { state: "open" }
  | { state: "waiting"; waitsFor?: string }
  | { state: "refused"; cause: string; newer: string };

/** What the release index keeps about one release. */
export interface ReleaseSummary {
  releaseId: string;
  repositoryId: number;
  /** The repository owner's numeric ID, which every message carries. */
  repositoryOwnerId: number;
  state: ReleaseStatus["state"];
  units: ReleaseUnit[];
  startedAt: string;
  /** Whether a production deployment, publish or release hook run is in progress. */
  releaseRunInProgress: boolean;
  checkRunId?: number;
}

export interface ReleaseIndex {
  /** Tells the index that the release's summary changed. */
  releaseChanged(summary: ReleaseSummary): Promise<void>;
  /** Records the release's current check run. */
  recordReleaseCheck(releaseId: string, checkRunId: number): Promise<void>;
  /** Answers the `release-order` gate for the release. */
  releaseOrder(releaseId: string): Promise<ReleaseOrder>;
}

export interface SagaPorts {
  github: GitHub;
  publishTargets: PublishTargets;
  releaseIndex: ReleaseIndex;
  now: () => Date;
}
