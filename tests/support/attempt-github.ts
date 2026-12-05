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
  working: JobState;
  report: JobState;
}

/**
 * What GitHub does with the next re-run request: `started` re-runs and says
 * so; `unconfirmed` re-runs but its answer is lost; `lost` never reaches
 * GitHub; `rate-limited` and `refused` do nothing.
 */
export type RerunScript =
  | "started"
  | "unconfirmed"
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

  async dispatchWorkflow(request: {
    workflow: string;
    ref: string;
    inputs: { release: string; step: string };
  }): Promise<DispatchOutcome> {
    const answer = await super.dispatchWorkflow(request);
    if (answer.outcome === "started") {
      this.truth.set(answer.runId, [
        { n: 1, status: "running", working: "pending", report: "pending" },
      ]);
      const runs = this.runsOf.get(request.inputs.step) ?? [];
      runs.push(answer.runId);
      this.runsOf.set(request.inputs.step, runs);
    }
    return answer;
  }

  /** Starts the run's next attempt, as a re-run does; false if GitHub would not. */
  startAttempt(runId: number): boolean {
    const attempts = this.truth.get(runId);
    const latest = attempts?.at(-1);
    if (!attempts || !latest || latest.status !== "completed") return false;
    attempts.push({
      n: latest.n + 1,
      status: "running",
      working: "pending",
      report: "pending",
    });
    return true;
  }

  latest(runId: number): Attempt | undefined {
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
    if (!this.startAttempt(request.runId)) {
      did("refused: the run is not completed");
      return { outcome: "refused", message: "the run is not completed" };
    }
    const attempt = this.latest(request.runId)?.n;
    did(
      script === "started"
        ? `started attempt ${attempt}`
        : `started attempt ${attempt}, answer lost`,
    );
    return script === "started"
      ? { outcome: "started" }
      : { outcome: "unknown", message: "no answer" };
  }

  async readRun(request: { runId: number }): Promise<RunReport> {
    this.reads.push(request.runId);
    const attempts = this.truth.get(request.runId);
    if (!attempts) throw new Error(`GitHub has no run ${request.runId}`);
    const latest = attempts[attempts.length - 1];
    const served =
      (this.staleRead !== undefined &&
        attempts.find((attempt) => attempt.n === this.staleRead)) ||
      latest;
    this.staleRead = undefined;
    this.lastServed = { runId: request.runId, attempt: served.n };
    return {
      status: served.status === "running" ? "pending" : "completed",
      attempt: served.n,
      working: served.working,
      report: served.report,
    };
  }
}
