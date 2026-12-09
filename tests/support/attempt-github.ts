// A GitHub fake that keeps the truth of each workflow run, attempt by
// attempt, for the saga's property test: what GitHub really did, which the
// saga learns only through its answers, reports and events.

import type {
  DispatchOutcome,
  JobState,
  RerunOutcome,
  RunReport,
} from "../../src/saga/ports.ts";
import { FakeGitHub } from "./saga-world.ts";

export interface Attempt {
  n: number;
  status: "running" | "completed";
  /** The working job's result; a re-run of failed jobs carries a success. */
  working: JobState;
  /** Whether the working job ran in this attempt, not carried from an earlier one. */
  workingRan: boolean;
  /** The report job's result as GitHub shows it, whether or not it sent its event. */
  report: JobState;
}

/**
 * What GitHub does with the next re-run request: `started` re-runs and says
 * so; `unconfirmed` re-runs but its answer is lost; `slow` reaches GitHub,
 * its answer is lost, and the new attempt appears only after `slowSeconds`;
 * `lost` never reaches GitHub; `rate-limited` and `refused` do nothing.
 */
export type RerunScript =
  | "started"
  | "unconfirmed"
  | "slow"
  | "lost"
  | "rate-limited"
  | "refused";

export class AttemptGitHub extends FakeGitHub {
  /** Every run's attempts, oldest first. */
  truth = new Map<number, Attempt[]>();
  /** The runs dispatched for each step, oldest first. */
  runsOf = new Map<string, number[]>();
  rerunScript: RerunScript[] = [];
  /** When set, the next read of a run reports this older attempt. */
  staleRead?: number;
  /** The attempt the last read reported, cleared by whoever reads it. */
  lastServed?: { runId: number; attempt: number };
  /** What GitHub did with each re-run request, for a test's trace. */
  log: string[] = [];
  /** The clock, in milliseconds, for re-runs whose attempt appears later. */
  now: () => number = () => 0;
  /** How long a `slow` re-run's attempt takes to appear. */
  slowSeconds = 240;
  /** Re-runs GitHub has accepted whose attempt has not appeared yet. */
  appearing = new Map<number, number>();
  /** The latest attempt GitHub started for each run at the saga's request. */
  requested = new Map<number, number>();
  /** When set, the next read reports the latest attempt as still running. */
  lagRead = false;
  /** Runs GitHub refused to re-run because their latest attempt had no failed job, with that attempt. */
  refusedNoFailed = new Map<number, number>();

  /** Starts the attempts whose re-runs have come due. */
  tick() {
    for (const [runId, at] of this.appearing) {
      if (at > this.now()) continue;
      this.appearing.delete(runId);
      this.startAttempt(runId);
    }
  }

  async dispatchWorkflow(request: {
    workflow: string;
    ref: string;
    inputs: { release: string; step: string };
  }): Promise<DispatchOutcome> {
    const answer = await super.dispatchWorkflow(request);
    if (answer.outcome === "started") {
      this.truth.set(answer.runId, [
        {
          n: 1,
          status: "running",
          working: "pending",
          workingRan: true,
          report: "pending",
        },
      ]);
      const runs = this.runsOf.get(request.inputs.step) ?? [];
      runs.push(answer.runId);
      this.runsOf.set(request.inputs.step, runs);
    }
    return answer;
  }

  /** Whether the attempt has a job GitHub's re-run of failed jobs would re-run. */
  hasFailedJob(attempt: Attempt): boolean {
    const failed = (job: JobState) => job === "failure" || job === "cancelled";
    return failed(attempt.working) || failed(attempt.report);
  }

  /** Whether GitHub would re-run the run's failed jobs now. */
  canRerun(runId: number): boolean {
    const latest = this.truth.get(runId)?.at(-1);
    return (
      latest?.status === "completed" &&
      this.hasFailedJob(latest) &&
      !this.appearing.has(runId)
    );
  }

  /**
   * Starts the run's next attempt: a re-run of all its jobs, or of its failed
   * jobs, which carries a working job that succeeded. False if GitHub would
   * not start it.
   */
  startAttempt(runId: number, all = false): boolean {
    const attempts = this.truth.get(runId);
    const latest = attempts?.at(-1);
    if (!attempts || !latest || latest.status !== "completed") return false;
    const due = this.appearing.get(runId);
    if (due !== undefined && due > this.now()) return false;
    if (!all && !this.hasFailedJob(latest)) return false;
    const carried = !all && latest.working === "success";
    attempts.push({
      n: latest.n + 1,
      status: "running",
      working: carried ? "success" : "pending",
      workingRan: !carried,
      report: "pending",
    });
    return true;
  }

  latest(runId: number): Attempt | undefined {
    this.tick();
    return this.truth.get(runId)?.at(-1);
  }

  async rerunFailedJobs(request: { runId: number }): Promise<RerunOutcome> {
    this.reruns.push(request.runId);
    const script = this.rerunScript.shift() ?? "started";
    const did = (what: string) =>
      this.log.push(`re-run of run ${request.runId}: ${what}`);
    if (script === "rate-limited") {
      did("rate-limited");
      return { outcome: "rate-limited", retryAfterSeconds: 300 };
    }
    if (script === "refused") {
      did("refused");
      return { outcome: "refused", message: "GitHub refused the re-run" };
    }
    if (script === "lost") {
      did("lost before reaching GitHub");
      return { outcome: "unknown", message: "no answer" };
    }
    this.tick();
    if (!this.canRerun(request.runId)) {
      const latest = this.truth.get(request.runId)?.at(-1);
      if (
        latest?.status === "completed" &&
        !this.appearing.has(request.runId)
      ) {
        this.refusedNoFailed.set(request.runId, latest.n);
        did("refused: no failed jobs");
        return { outcome: "refused", message: "no failed jobs to re-run" };
      }
      did("refused: the run is not completed");
      return { outcome: "refused", message: "the run is not completed" };
    }
    const next = (this.truth.get(request.runId)?.at(-1)?.n ?? 0) + 1;
    this.requested.set(request.runId, next);
    if (script === "slow") {
      this.appearing.set(request.runId, this.now() + this.slowSeconds * 1000);
      did(`attempt ${next} appears in ${this.slowSeconds}s, answer lost`);
      return { outcome: "unknown", message: "no answer" };
    }
    this.startAttempt(request.runId);
    const attempt = this.latest(request.runId)?.n;
    did(
      script === "started"
        ? `started attempt ${attempt}`
        : `started attempt ${attempt}, answer lost`,
    );
    return script === "started"
      ? { outcome: "started", attempt }
      : { outcome: "unknown", message: "no answer" };
  }

  async readRun(request: {
    runId: number;
    attempts?: number[];
  }): Promise<RunReport> {
    this.reads.push(request.runId);
    this.tick();
    const attempts = this.truth.get(request.runId);
    if (!attempts) throw new Error(`GitHub has no run ${request.runId}`);
    const latest = attempts[attempts.length - 1];
    const served =
      (this.staleRead !== undefined &&
        attempts.find((attempt) => attempt.n === this.staleRead)) ||
      (request.attempts &&
        attempts.find(({ n }) => n === request.attempts?.at(-1))) ||
      latest;
    this.staleRead = undefined;
    this.lastServed = { runId: request.runId, attempt: served.n };
    if (this.lagRead && served === latest) {
      // GitHub has not caught up: the attempt still shows as running.
      this.lagRead = false;
      return {
        status: "pending",
        attempt: served.n,
        working: "pending",
        report: "pending",
      };
    }
    return {
      status: served.status === "running" ? "pending" : "completed",
      attempt: served.n,
      working: served.working,
      report: served.report,
    };
  }
}
