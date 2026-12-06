// What Retry does for a failed step, as `failure-and-retry` in
// docs/technical-designs/release-orchestration.yml describes.

import type { StepRecord } from "./state.ts";

/** GitHub re-runs a run's jobs for 30 days after the run. */
export const RERUN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * `rerun`: re-run the step's run, keeping its claim: its failed jobs, or
 * for `ran:<hook>` all its jobs (`failure-and-retry`).
 * `dispatch`: dispatch the step again, clearing its claim.
 * `leave`: Retry cannot fix the step.
 */
export type RetryAction = "rerun" | "dispatch" | "leave";

/**
 * When GitHub stops re-running the step's run, as a time in milliseconds, or
 * undefined when the step has no run GitHub would re-run.
 */
export const rerunEndsAt = (step: StepRecord): number | undefined => {
  if (step.run === undefined) return undefined;
  const run = step.runs.find((known) => known.id === step.run);
  if (!run) return undefined;
  return Date.parse(run.since) + RERUN_WINDOW_MS;
};

const canRerun = (step: StepRecord, now: Date): boolean => {
  const ends = rerunEndsAt(step);
  return ends !== undefined && now.getTime() < ends;
};

export const retryAction = (step: StepRecord, now: Date): RetryAction => {
  if (step.state !== "failed" || !step.cause) return "leave";
  switch (step.cause.kind) {
    case "dispatch-unconfirmed":
      // Versioned: a run may have started; a person looks in GitHub.
      return "leave";
    case "report-lost":
      // A new dispatch would build again, and a report job GitHub shows
      // skipped or missing has nothing to re-run.
      return step.cause.rerunnable !== false && canRerun(step, now)
        ? "rerun"
        : "leave";
    case "job":
    // A hook's attempt that did no work has no failed job, but a re-run of
    // all its jobs asks again.
    case "no-work":
      // `approved` fails only when a reviewer rejected it or its wait ended.
      return step.name !== "approved" && canRerun(step, now)
        ? "rerun"
        : "dispatch";
    default:
      // No run, a run that never started, or one that did not claim the
      // step: there is no failed job to re-run.
      return "dispatch";
  }
};
