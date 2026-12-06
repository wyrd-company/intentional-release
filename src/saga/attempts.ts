// What the saga knows of a workflow run's attempts. A run's attempts only
// move forward: the saga keeps what it learns of each attempt, the latest
// attempt it has seen is the run's floor, and evidence about an attempt
// below the floor changes nothing. Only this module writes that state; the
// saga reads it through the functions below.

import type { AttemptKnown, RunRecord } from "./state.ts";

/** The latest attempt of the run the saga has seen, or 0 for none. */
export const floor = (run: RunRecord): number => {
  let latest = 0;
  for (const attempt of Object.keys(run.attempts)) {
    latest = Math.max(latest, Number(attempt));
  }
  return latest;
};

/** What the saga knows of the run's latest attempt. */
export const latest = (
  run: RunRecord,
): { attempt: number; known: AttemptKnown } | undefined => {
  const attempt = floor(run);
  const known = run.attempts[String(attempt)];
  return known && { attempt, known };
};

/** What the saga knows of one attempt of the run. */
export const known = (
  run: RunRecord,
  attempt: number,
): AttemptKnown | undefined => run.attempts[String(attempt)];

/**
 * Whether a re-run the saga asked for is still awaited: no attempt at or
 * above the one it reserved has been seen.
 */
export const awaiting = (run: RunRecord): boolean =>
  run.reserved !== undefined && run.reserved > floor(run);

/**
 * Whether a result is only GitHub's suggestion: a build whose report job
 * GitHub shows ended without succeeding may still have sent its event, which
 * carries the staged files and may yet arrive.
 */
const provisional = (known: AttemptKnown): boolean =>
  known.state === "failed" && known.cause.kind === "report-lost";

/**
 * Records evidence about one attempt of the run: a verification, an event or
 * GitHub's report. Evidence about an attempt below the floor is stale and
 * records nothing. An attempt's result, once known, is final: a later
 * report of it as running changes nothing. The exception is a provisional
 * lost report, which the attempt's own success replaces.
 */
export const observe = (
  run: RunRecord,
  attempt: number,
  evidence: AttemptKnown,
): "stale" | "current" => {
  if (!Number.isSafeInteger(attempt) || attempt < 1) return "stale";
  if (attempt < floor(run)) return "stale";
  const key = String(attempt);
  const before = run.attempts[key];
  if (
    !before ||
    (before.state === "running" && evidence.state !== "running") ||
    (provisional(before) && evidence.state === "succeeded")
  )
    run.attempts[key] = evidence;
  return "current";
};

/** Asks for the run's next attempt: a re-run, awaited until it is seen. */
export const reserve = (run: RunRecord) => {
  run.reserved = Math.max(run.reserved ?? 0, floor(run) + 1);
};

/**
 * Gives up an awaited re-run: GitHub refused it, or it never reached GitHub.
 * The floor does not move; the latest attempt seen counts again.
 */
export const withdraw = (run: RunRecord) => {
  run.reserved = undefined;
};
