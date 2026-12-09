// What a release saga keeps in its Durable Object's storage, as `saga-state`
// in docs/technical-designs/release-orchestration.yml lists it.

import type { JobResult, Plan } from "./messages.ts";
import type { GateKey } from "./plan.ts";

export type ReleaseState = "open" | "completed" | "abandoned" | "superseded";

export type StepState = "expected" | "dispatched" | "succeeded" | "failed";

export type GateState = "waiting" | "open" | "refused";

/** Why a step failed: the evidence the saga recorded the failure on. */
export type FailureCause =
  /** The working job ended with this result. */
  | { kind: "job"; jobResult: JobResult }
  /** GitHub reports the run as never started. */
  | { kind: "never-started" }
  /** The run completed without claiming the step (Tracked and above). */
  | { kind: "not-claimed"; runId: number }
  /**
   * `ran:<hook>` only: the run's latest attempt completed with no job of the
   * hook's workflow, so the hook did no work, whatever GitHub concluded.
   */
  | { kind: "no-work" }
  /** `built` only: the build's report job completed without succeeding. */
  /**
   * `built` only: the build's report job completed without succeeding.
   * `rerunnable: false` when GitHub shows it skipped or missing, so a re-run
   * of failed jobs has nothing to re-run.
   */
  | { kind: "report-lost"; rerunnable?: false }
  /** GitHub found no workflow of that path on the default branch. */
  | { kind: "workflow-not-found"; message: string }
  /** GitHub refused the dispatch. */
  | { kind: "dispatch-refused"; message: string }
  /** GitHub returned no run ID. Tracked steps can retry safely. */
  | { kind: "dispatch-unconfirmed"; message: string; retryable?: true };

/** What the saga knows of one attempt of a run. */
export type AttemptKnown =
  | { state: "running" }
  | { state: "succeeded"; result: Record<string, unknown> }
  | { state: "failed"; cause: FailureCause };

/** A run the saga knows of for a step. */
export interface RunRecord {
  id: number;
  /** When the saga first learned of the run, or GitHub's creation time. */
  since: string;
  /** Named by the response to one of the step's dispatches. */
  dispatched?: true;
  /**
   * `ran:<hook>` only: known before the step's latest fresh dispatch, so it
   * is an earlier dispatch's run, which settles nothing (`hook-settlement`)
   * and which a report does not make the step's run (`dispatching`).
   */
  superseded?: true;
  /** Attempts authorized by the service, in order. */
  authorizedAttempts?: number[];
  /**
   * What the saga knows of each attempt of the run it has seen, by attempt
   * number. The latest is the run's floor. Written only by attempts.ts.
   */
  attempts: Record<string, AttemptKnown>;
  /** The attempt a re-run the saga asked for will be, while it is awaited. */
  reserved?: number;
}

/** The latest `DispatchStep` or `RerunStep` the saga sent for a step. */
export interface DispatchRecord {
  commandId: string;
  type: "DispatchStep" | "RerunStep";
  /**
   * `queued`: the command is on its way to the saga. `calling`: the saga
   * recorded the call and has not recorded GitHub's answer. `started`:
   * GitHub confirmed it. `deferred`: a rate limit or pre-send failure
   * delayed the command until a reminder arrives.
   * `unknown`: whether a run started is unknown.
   */
  outcome: "queued" | "calling" | "started" | "deferred" | "unknown";
  /** Unconfirmed dispatches before this command in the current retry series. */
  unconfirmed?: number;
  /** When the saga recorded the dispatch. */
  at: string;
  /** When the saga started its call to GitHub. */
  calledAt?: string;
  /** The run the dispatch started, or the run a re-run re-runs. */
  runId?: number;
}

/** A reminder the saga has sent and not yet received. */
export interface ReminderRecord {
  id: string;
  at: string;
  delaySeconds: number;
}

export interface StepRecord {
  name: string;
  workflow: string;
  state: StepState;
  changedAt: string;
  /** Dispatches and re-runs sent, the count in each command's id. */
  attempts: number;
  dispatch?: DispatchRecord;
  /** Every run the saga knows of for the step. */
  runs: RunRecord[];
  /** A run that was authorized by the legacy verification before upgrade. */
  claim?: number;
  /** The run whose result counts. */
  run?: number;
  result?: Record<string, unknown>;
  cause?: FailureCause;
  /** The cause a re-run was sent to fix. */
  retrying?: FailureCause["kind"];
  /** The service could not establish which attempt Retry started. */
  rerunUnconfirmed?: true;
  /** Events from runs other than the step's run, recorded without effect. */
  ignored: { runId: number; type: string; at: string }[];
  /**
   * `ran:<hook>` only: the events of the step's run, recorded with the step.
   * They settle nothing; each prompts a follow-up (`hook-settlement`).
   */
  reports?: { runId: number; attempt: number; type: string; at: string }[];
  /** A release run in progress when the release ended, and whether it has finished. */
  releaseRun?: "in-progress" | "finished";
  /** The next follow-up of the step's run. */
  reminder?: ReminderRecord;
}

export interface GateRecord {
  state: GateState;
  changedAt: string;
  cause?: string;
  /** For `release-order`, the release it waits for. */
  waitsFor?: string;
  /** For a publish target's verification, its next check. */
  reminder?: ReminderRecord;
}

export interface SagaState {
  releaseId: string;
  repositoryId: number;
  repositoryOwnerId: number;
  tag: string;
  startedAt: string;
  plan: Plan;
  state: ReleaseState;
  changedAt: string;
  /** Who ended the release, or the release that superseded it. */
  ended?: { by?: string; supersededBy?: string };
  /** Who approved production and when (Gated level, not in this slice). */
  approval?: { by: string; at: string };
  steps: Record<string, StepRecord>;
  gates: Partial<Record<GateKey, GateRecord>>;
  /** The release's current check run, and the status it last showed. */
  check: { id?: number; shown?: string; completed?: boolean };
  /** The summary the release index last acknowledged. */
  indexed?: string;
  /** Reminders sent, the count in each reminder's id. */
  reminders: number;
}
