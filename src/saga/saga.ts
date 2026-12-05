// The release saga: the one owner of a release's state. It applies each
// message to the state its store holds, and sends the commands, reminders and
// status its rules produce, as docs/technical-designs/release-orchestration.yml
// describes in `saga-state`, `step-states`, `gates`, `next-step-rule`,
// `reminders`, `dispatching`, `failure-and-retry` and `release-end`.
//
// The saga processes one message at a time; the Durable Object that hosts it
// makes sure of that. It reaches GitHub, publish targets and the release
// index only through its ports.

import {
  type BuildResult,
  type DispatchStep,
  type Envelope,
  type ReleaseStarted,
  type Reminder,
  type RerunStep,
  readEnvelope,
  type StepFailed,
  type StepSucceeded,
  sender,
  workflowRun,
} from "./messages.ts";
import {
  type GateKey,
  isReleaseRunStep,
  type PlanRules,
  planRules,
  publishedTarget,
  publishVerification,
} from "./plan.ts";
import type {
  DispatchOutcome,
  ReleaseSummary,
  RerunOutcome,
  RunReport,
  SagaPorts,
} from "./ports.ts";
import { rerunEndsAt, retryAction } from "./retry.ts";
import type {
  FailureCause,
  GateRecord,
  ReleaseState,
  ReminderRecord,
  SagaState,
  StepRecord,
} from "./state.ts";
import { type ReleaseStatus, releaseStatus } from "./status.ts";

/** The first reminder's delay; each later one doubles it. */
export const FIRST_REMINDER_SECONDS = 60;
/** The longest wait between follow-ups of a step's run. */
export const MAX_FOLLOW_UP_SECONDS = 60 * 60;
/** The longest delay the queue holds a message for: 24 hours. */
export const MAX_REMINDER_SECONDS = 24 * 60 * 60;
/**
 * How long a re-run GitHub did not confirm may go without a new attempt
 * showing before the saga concludes it never reached GitHub.
 */
export const RERUN_CONFIRM_SECONDS = 10 * 60;

/** A message for the `release-messages` queue. */
export interface Outbound {
  body: Envelope;
  delaySeconds?: number;
}

export interface SagaStore {
  load(): Promise<SagaState | undefined>;
  isApplied(id: string): Promise<boolean>;
  /**
   * Saves the state, the key of the message applied and the messages to
   * send, together. The store sends the messages once they are saved.
   */
  save(
    state: SagaState,
    effects?: { applied?: string; outbox?: Outbound[] },
  ): Promise<void>;
}

export type Receipt =
  | { outcome: "applied" }
  | { outcome: "duplicate" }
  /** Recorded without changing the release, with the reason. */
  | { outcome: "ignored"; reason: string }
  /** Not a message the saga can read; nothing was recorded. */
  | { outcome: "refused"; reason: string };

export type VerificationAnswer =
  | { answer: "run" }
  | { answer: "stop"; reason: string };

/** The work of applying one message. */
interface Turn {
  state: SagaState;
  rules: PlanRules;
  now: Date;
  outbox: Outbound[];
  askedReleaseOrder?: boolean;
}

const stop = (reason: string): VerificationAnswer => ({
  answer: "stop",
  reason,
});

const later = (now: Date, seconds: number): string =>
  new Date(now.getTime() + seconds * 1000).toISOString();

const nextDelay = (previous: number | undefined, limit: number): number =>
  previous === undefined
    ? FIRST_REMINDER_SECONDS
    : Math.min(previous * 2, limit);

type Verdict = "pending" | "succeeded" | { failed: FailureCause };

/**
 * Judges a step's run from GitHub's report, as `reminders` and `step-states`
 * describe. `claimed` is whether the run's result counts: always at the
 * Versioned level, and at the Tracked level and above only for the run that
 * claimed the step.
 */
const judgeRun = (
  step: string,
  runId: number,
  report: RunReport,
  claimed: boolean,
): Verdict => {
  if (report.status === "never-started")
    return { failed: { kind: "never-started" } };
  if (!claimed)
    return report.status === "completed"
      ? { failed: { kind: "not-claimed", runId } }
      : "pending";
  const working = report.working;
  if (working === "failure" || working === "cancelled")
    return { failed: { kind: "job", jobResult: working } };
  if (working === "success") {
    if (step !== "built") return "succeeded";
    // The build's event carries its staged files, so only the event makes
    // `built` succeed; a report job that ended without succeeding fails it.
    const reportJob = report.report;
    if (
      reportJob === "failure" ||
      reportJob === "cancelled" ||
      reportJob === "skipped" ||
      (reportJob === "missing" && report.status === "completed")
    )
      return { failed: { kind: "report-lost" } };
    return "pending";
  }
  return report.status === "completed"
    ? { failed: { kind: "job", jobResult: "skipped" } }
    : "pending";
};

export class Saga {
  #store: SagaStore;
  #ports: SagaPorts;

  constructor(store: SagaStore, ports: SagaPorts) {
    this.#store = store;
    this.#ports = ports;
  }

  /** Applies one message from the queue. */
  async receive(message: unknown): Promise<Receipt> {
    const read = readEnvelope(message);
    if ("refused" in read) return { outcome: "refused", reason: read.refused };
    const envelope = read.envelope;
    if (await this.#store.isApplied(envelope.id))
      return { outcome: "duplicate" };

    let state = await this.#store.load();
    if (!state) {
      if (envelope.type !== "ReleaseStarted")
        return { outcome: "ignored", reason: "the release has not started" };
      state = this.#start(envelope);
    } else if (state.releaseId !== envelope.release_id) {
      return {
        outcome: "refused",
        reason: `the message is for ${envelope.release_id}, not ${state.releaseId}`,
      };
    } else if (envelope.type === "ReleaseStarted") {
      await this.#store.save(state, { applied: envelope.id });
      return { outcome: "ignored", reason: "the release has already started" };
    }

    const turn: Turn = {
      state,
      rules: planRules(state.plan),
      now: this.#ports.now(),
      outbox: [],
    };
    const ignored =
      envelope.type === "ReleaseStarted"
        ? undefined
        : await this.#apply(turn, envelope);
    await this.#advance(turn);
    await this.#store.save(state, {
      applied: envelope.id,
      outbox: turn.outbox,
    });
    await this.#project(state);
    return ignored === undefined
      ? { outcome: "applied" }
      : { outcome: "ignored", reason: ignored };
  }

  /**
   * Answers a run that asks whether it may do a step's work, and records its
   * claim, as `dispatch-verification` in repository-trust.yml describes.
   */
  async verify(request: {
    step: string;
    runId: number;
    attempt?: number;
  }): Promise<VerificationAnswer> {
    const state = await this.#store.load();
    if (!state) return stop("the release has not started");
    if (state.state !== "open") return stop(`the release is ${state.state}`);
    const step = state.steps[request.step];
    if (!step) return stop(`the release has no step ${request.step}`);
    const turn: Turn = {
      state,
      rules: planRules(state.plan),
      now: this.#ports.now(),
      outbox: [],
    };
    const rule = turn.rules.rules.get(step.name);
    const closed = rule?.gates.find(
      (gate) => state.gates[gate]?.state !== "open",
    );
    if (closed) return stop(`${step.name} waits at the gate ${closed}`);
    // A build whose report was lost has staged its files; only its report
    // job may run again, and that asks no verification. A run that verifies
    // would build again.
    if (step.cause?.kind === "report-lost" || step.retrying === "report-lost")
      return stop(
        `${step.name} has staged its files; only its report can be sent again`,
      );

    const seen = seenAttempt(step);
    if (
      request.runId === step.run &&
      request.attempt !== undefined &&
      seen !== undefined &&
      request.attempt < seen
    )
      return stop(`a newer attempt of run ${request.runId} exists`);

    switch (step.state) {
      case "expected":
        return stop(`${step.name} has not been dispatched`);
      case "succeeded":
        return stop(`${step.name} has already succeeded`);
      case "dispatched":
        if (step.claim === request.runId) {
          // A re-run of the claiming run: its new attempt is the one that
          // counts from now on.
          if (!this.#observeAttempt(turn, step, request.runId, request.attempt))
            return { answer: "run" };
          break;
        }
        if (step.claim !== undefined)
          return stop(`another run of this release has claimed ${step.name}`);
        this.#claim(turn, step, request.runId, request.attempt);
        break;
      case "failed":
        // The first run to ask for a failed step claims it as a retry.
        this.#claim(turn, step, request.runId, request.attempt);
        step.state = "dispatched";
        step.changedAt = turn.now.toISOString();
        step.cause = undefined;
        step.retrying = undefined;
        this.#followUp(turn, step);
        break;
    }
    await this.#store.save(state, { outbox: turn.outbox });
    await this.#project(state);
    return { answer: "run" };
  }

  /** The release's status, from the saga's storage. */
  async status(): Promise<ReleaseStatus | undefined> {
    const state = await this.#store.load();
    return state && releaseStatus(state, this.#ports.now());
  }

  /**
   * Shows the release's status on its release check and tells the release
   * index what changed. Returns false when either is still to do.
   */
  async project(): Promise<boolean> {
    const state = await this.#store.load();
    return state ? this.#project(state) : true;
  }

  #start(envelope: ReleaseStarted): SagaState {
    const now = this.#ports.now().toISOString();
    const plan = envelope.body.plan;
    const rules = planRules(plan);
    const steps: Record<string, StepRecord> = {};
    for (const name of rules.steps) {
      steps[name] = {
        name,
        workflow: plan.workflows[name],
        state: "expected",
        changedAt: now,
        attempts: 0,
        runs: [],
        ignored: [],
      };
    }
    const gates: SagaState["gates"] = {};
    for (const gate of rules.gates) {
      gates[gate] = { state: "waiting", changedAt: now };
    }
    return {
      releaseId: envelope.release_id,
      repositoryId: envelope.repository_id,
      repositoryOwnerId: envelope.repository_owner_id,
      tag: envelope.release_id.slice(envelope.release_id.indexOf("/") + 1),
      startedAt: now,
      plan,
      state: "open",
      changedAt: now,
      steps,
      gates,
      check: {},
      reminders: 0,
    };
  }

  /** Applies a message; returns why it changed nothing, if it did not. */
  async #apply(turn: Turn, envelope: Envelope): Promise<string | undefined> {
    switch (envelope.type) {
      case "ReleaseStarted":
        return undefined;
      case "StepSucceeded":
      case "StepFailed":
        return this.#stepEvent(turn, envelope);
      case "RetryRequested":
        return this.#retry(turn);
      case "ReleaseAbandoned":
        return this.#end(turn, "abandoned", { by: sender(envelope) });
      case "ReleaseSuperseded":
        return this.#end(turn, "superseded", {
          supersededBy: envelope.body.superseded_by,
        });
      case "ReleaseApproved":
        return "production approval is not handled at this level";
      case "Reminder":
        return this.#reminder(turn, envelope);
      case "DispatchStep":
      case "RerunStep":
        return this.#execute(turn, envelope);
    }
  }

  // Step events.

  #stepEvent(
    turn: Turn,
    envelope: StepSucceeded | StepFailed,
  ): string | undefined {
    const { state } = turn;
    const step = state.steps[envelope.step];
    if (!step) return `the release has no step ${envelope.step}`;
    const run = workflowRun(envelope);
    if (!run) return "the event names no workflow run";
    const record = (reason: string) => {
      step.ignored.push({
        runId: run.runId,
        type: envelope.type,
        at: turn.now.toISOString(),
      });
      return reason;
    };

    if (state.state !== "open") {
      // An ended saga records only the result of a release run that was in
      // progress when the release ended.
      if (step.releaseRun !== "in-progress" || step.run !== run.runId)
        return record(`the release is ${state.state}`);
    } else if (state.plan.level === "versioned") {
      // The step's run is the run the latest dispatch's response named, or,
      // with no run recorded or once the step failed, the first to report.
      if (
        step.state !== "expected" &&
        (step.run === undefined || step.state === "failed") &&
        step.run !== run.runId
      ) {
        step.run = run.runId;
        step.attemptFloor = undefined;
      }
    }
    if (step.run !== run.runId)
      return record(`run ${run.runId} is not the run of ${step.name}`);
    if (step.attemptFloor !== undefined && run.attempt < step.attemptFloor)
      return record(`attempt ${run.attempt} is from before the step's re-run`);
    this.#observeAttempt(turn, step, run.runId, run.attempt);
    if (step.state === "succeeded") return `${step.name} has already succeeded`;

    if (envelope.type === "StepSucceeded")
      this.#succeed(turn, step, envelope.body.result);
    else
      this.#fail(turn, step, {
        kind: "job",
        jobResult: envelope.body.result.job_result,
      });
    return undefined;
  }

  #succeed(turn: Turn, step: StepRecord, result: Record<string, unknown>) {
    step.state = "succeeded";
    step.changedAt = turn.now.toISOString();
    step.result = result;
    step.cause = undefined;
    step.retrying = undefined;
    step.reminder = undefined;
    if (step.releaseRun === "in-progress") step.releaseRun = "finished";
    const target = publishedTarget(step.name);
    if (target !== undefined && turn.state.state === "open") {
      const gate = turn.state.gates[publishVerification(target)];
      if (gate?.state === "waiting")
        gate.reminder = this.#remind(turn, { target }, FIRST_REMINDER_SECONDS);
    }
  }

  #fail(turn: Turn, step: StepRecord, cause: FailureCause) {
    step.state = "failed";
    step.changedAt = turn.now.toISOString();
    step.cause = cause;
    step.retrying = undefined;
    step.reminder = undefined;
    if (step.releaseRun === "in-progress") step.releaseRun = "finished";
    this.#remindWhenRetryEnds(turn, step);
  }

  /**
   * A lost build report can be re-sent only while GitHub re-runs its run.
   * The saga reminds itself when that ends, so the release check drops its
   * Retry button then.
   */
  #remindWhenRetryEnds(turn: Turn, step: StepRecord) {
    if (turn.state.state !== "open" || step.cause?.kind !== "report-lost")
      return;
    const ends = rerunEndsAt(step);
    if (ends === undefined) return;
    const seconds = Math.ceil((ends - turn.now.getTime()) / 1000);
    if (seconds <= 0) return;
    step.reminder = this.#remind(
      turn,
      { step: step.name },
      Math.min(seconds, MAX_REMINDER_SECONDS),
    );
  }

  #claim(turn: Turn, step: StepRecord, runId: number, attempt?: number) {
    if (step.run !== runId) step.attemptFloor = undefined;
    step.claim = runId;
    step.run = runId;
    this.#observeAttempt(turn, step, runId, attempt);
  }

  /**
   * Records evidence of an attempt of a run: a verification, an event or
   * GitHub's report. A run's attempts only move forward, so once an attempt
   * of the step's run is seen, its earlier attempts' events and reports no
   * longer count. Returns whether the saga learned a newer attempt.
   */
  #observeAttempt(
    turn: Turn,
    step: StepRecord,
    runId: number,
    attempt?: number,
    createdAt?: string,
  ): boolean {
    const before = step.runs.find((run) => run.id === runId)?.attempt;
    this.#knowRun(turn, step, runId, { attempt, createdAt });
    if (attempt === undefined || (before !== undefined && attempt <= before))
      return false;
    if (runId === step.run && attempt > (step.attemptFloor ?? 0))
      step.attemptFloor = attempt;
    return true;
  }

  /** Records a run of the step, or what the saga learned about one. */
  #knowRun(
    turn: Turn,
    step: StepRecord,
    runId: number,
    facts: { attempt?: number; createdAt?: string; dispatched?: true },
  ) {
    let run = step.runs.find((known) => known.id === runId);
    if (!run) {
      run = { id: runId, since: facts.createdAt ?? turn.now.toISOString() };
      step.runs.push(run);
    } else if (
      facts.createdAt &&
      Date.parse(facts.createdAt) < Date.parse(run.since)
    ) {
      run.since = facts.createdAt;
    }
    if (facts.attempt !== undefined && facts.attempt > (run.attempt ?? 0))
      run.attempt = facts.attempt;
    if (facts.dispatched) run.dispatched = true;
  }

  // Dispatching.

  /**
   * Records a dispatch or re-run of the step and queues its command. The
   * command reaches this saga through the queue, which then calls GitHub.
   */
  #dispatch(turn: Turn, step: StepRecord, type: "DispatchStep" | "RerunStep") {
    const { state, now } = turn;
    const retry = step.state === "failed";
    step.attempts += 1;
    const id = `${state.releaseId}:${step.name}:${type}:${step.attempts}`;
    const base = {
      id,
      kind: "command",
      repository_id: state.repositoryId,
      repository_owner_id: state.repositoryOwnerId,
      release_id: state.releaseId,
      step: step.name,
      occurred_at: now.toISOString(),
    } as const;
    if (type === "DispatchStep") {
      // A fresh dispatch clears the claim: the first run of the new dispatch
      // to ask claims the step.
      step.claim = undefined;
      step.run = undefined;
      step.attemptFloor = undefined;
      step.retrying = undefined;
      step.dispatch = {
        commandId: id,
        type,
        outcome: "queued",
        at: now.toISOString(),
      };
      const command: DispatchStep = {
        ...base,
        type,
        body: {
          workflow: step.workflow,
          ref: state.tag,
          inputs: { release: state.tag, step: step.name },
        },
      };
      turn.outbox.push({ body: command });
    } else {
      // A re-run keeps the step's run and its claim.
      const runId = step.run ?? step.dispatch?.runId;
      if (runId === undefined) throw new Error(`${step.name} has no run`);
      if (retry) {
        step.retrying = step.cause?.kind;
        const known = step.runs.find((run) => run.id === runId);
        step.attemptFloor = (known?.attempt ?? 1) + 1;
      }
      step.dispatch = {
        commandId: id,
        type,
        outcome: "queued",
        at: now.toISOString(),
        runId,
      };
      const command: RerunStep = { ...base, type, body: { run_id: runId } };
      turn.outbox.push({ body: command });
    }
    step.state = "dispatched";
    step.changedAt = now.toISOString();
    step.cause = undefined;
    this.#followUp(turn, step);
  }

  /** Calls GitHub for a command the saga sent itself. */
  async #execute(
    turn: Turn,
    command: DispatchStep | RerunStep,
  ): Promise<string | undefined> {
    const { state } = turn;
    const step = state.steps[command.step];
    const dispatch = step?.dispatch;
    if (
      state.state !== "open" ||
      step?.state !== "dispatched" ||
      dispatch?.commandId !== command.id ||
      dispatch.outcome !== "queued"
    )
      return "the command is no longer current";

    if (command.type === "RerunStep" && !rerunUnseen(step)) {
      // A newer attempt of the run has already been seen: the re-run has
      // happened, by a person in GitHub, and asking again could start another.
      dispatch.outcome = "started";
      return "the run has already been re-run";
    }

    // Record the call before making it: if its answer is lost, the step's
    // follow-up finds the dispatch's outcome unknown.
    dispatch.outcome = "calling";
    dispatch.calledAt = turn.now.toISOString();
    await this.#store.save(state, { applied: command.id });

    const repositoryId = state.repositoryId;
    if (command.type === "DispatchStep") {
      let outcome: DispatchOutcome;
      try {
        outcome = await this.#ports.github.dispatchWorkflow({
          repositoryId,
          ...command.body,
        });
      } catch (error) {
        outcome = { outcome: "unknown", message: String(error) };
      }
      this.#dispatched(turn, step, outcome);
    } else {
      let outcome: RerunOutcome;
      try {
        outcome = await this.#ports.github.rerunFailedJobs({
          repositoryId,
          runId: command.body.run_id,
        });
      } catch (error) {
        outcome = { outcome: "unknown", message: String(error) };
      }
      this.#rerun(turn, step, command.body.run_id, outcome);
    }
    return undefined;
  }

  #dispatched(turn: Turn, step: StepRecord, outcome: DispatchOutcome) {
    const dispatch = step.dispatch;
    if (!dispatch) return;
    switch (outcome.outcome) {
      case "started":
        dispatch.outcome = "started";
        dispatch.runId = outcome.runId;
        this.#knowRun(turn, step, outcome.runId, { dispatched: true });
        // At the Versioned level the step's run is the run the response to
        // its latest dispatch named.
        if (turn.state.plan.level === "versioned" && step.run === undefined)
          step.run = outcome.runId;
        return;
      case "workflow-not-found":
        this.#fail(turn, step, {
          kind: "workflow-not-found",
          message: outcome.message,
        });
        return;
      case "refused":
        this.#fail(turn, step, {
          kind: "dispatch-refused",
          message: outcome.message,
        });
        return;
      case "rate-limited":
        this.#defer(turn, step, outcome.retryAfterSeconds);
        return;
      case "unknown":
        dispatch.outcome = "unknown";
        // At the Versioned level a run does its work without asking, so the
        // saga does not dispatch again.
        if (turn.state.plan.level === "versioned")
          this.#fail(turn, step, {
            kind: "dispatch-unconfirmed",
            message: outcome.message,
          });
        return;
    }
  }

  #rerun(turn: Turn, step: StepRecord, runId: number, outcome: RerunOutcome) {
    const dispatch = step.dispatch;
    if (!dispatch) return;
    switch (outcome.outcome) {
      case "started":
        dispatch.outcome = "started";
        return;
      case "refused": {
        const run = step.runs.find((known) => known.id === runId);
        if (run) run.rerunRefused = true;
        if (step.retrying === "report-lost") {
          // A new dispatch would build again.
          this.#fail(turn, step, { kind: "report-lost" });
        } else {
          this.#dispatch(turn, step, "DispatchStep");
        }
        return;
      }
      case "rate-limited":
        this.#defer(turn, step, outcome.retryAfterSeconds);
        return;
      case "unknown":
        // The step's follow-up asks GitHub for the run's state.
        dispatch.outcome = "unknown";
        return;
    }
  }

  /** Delays a rate-limited dispatch with a reminder. */
  #defer(turn: Turn, step: StepRecord, retryAfterSeconds: number) {
    if (step.dispatch) step.dispatch.outcome = "deferred";
    const delay = Math.min(
      Math.max(Math.ceil(retryAfterSeconds), 1),
      MAX_REMINDER_SECONDS,
    );
    step.reminder = this.#remind(turn, { step: step.name }, delay);
  }

  // Reminders.

  #remind(
    turn: Turn,
    subject: { step: string } | { target: string } | { gate: "release-order" },
    delaySeconds: number,
  ): ReminderRecord {
    const { state, now } = turn;
    state.reminders += 1;
    const name =
      "step" in subject
        ? subject.step
        : "target" in subject
          ? subject.target
          : subject.gate;
    const id = `${state.releaseId}:Reminder:${name}:${state.reminders}`;
    const reminder: Reminder = {
      id,
      kind: "event",
      type: "Reminder",
      repository_id: state.repositoryId,
      repository_owner_id: state.repositoryOwnerId,
      release_id: state.releaseId,
      ...("step" in subject ? { step: subject.step } : {}),
      occurred_at: now.toISOString(),
      body:
        "target" in subject
          ? { target: subject.target }
          : "gate" in subject
            ? { gate: subject.gate }
            : {},
    };
    turn.outbox.push({ body: reminder, delaySeconds });
    return { id, at: later(now, delaySeconds), delaySeconds };
  }

  /** Sends the next follow-up of a step's run, with a growing delay. */
  #followUp(turn: Turn, step: StepRecord, previous?: number) {
    step.reminder = this.#remind(
      turn,
      { step: step.name },
      nextDelay(previous, MAX_FOLLOW_UP_SECONDS),
    );
  }

  async #reminder(turn: Turn, reminder: Reminder): Promise<string | undefined> {
    if (reminder.step !== undefined)
      return this.#stepReminder(turn, reminder.step, reminder.id);
    if (reminder.body.target !== undefined)
      return this.#targetReminder(turn, reminder.body.target, reminder.id);
    // `release-order`: the index says the gate may have changed. The saga
    // asks again as it advances.
    const gate = turn.state.gates["release-order"];
    if (gate?.reminder?.id === reminder.id) gate.reminder = undefined;
    if (turn.state.state !== "open")
      return `the release is ${turn.state.state}`;
    return gate?.state === "waiting"
      ? undefined
      : "release-order is not waiting";
  }

  async #stepReminder(
    turn: Turn,
    name: string,
    id: string,
  ): Promise<string | undefined> {
    const { state } = turn;
    const step = state.steps[name];
    if (!step) return `the release has no step ${name}`;
    // A reminder whose step changed state since it was sent is stale.
    if (step.reminder?.id !== id) return "the reminder is stale";
    const previous = step.reminder.delaySeconds;
    step.reminder = undefined;

    if (state.state !== "open") {
      if (step.releaseRun !== "in-progress")
        return `the release is ${state.state}`;
    } else {
      if (step.state === "failed") {
        // The end of a lost report's re-run window: the turn shows the
        // release check without Retry, or waits for the window to end.
        this.#remindWhenRetryEnds(turn, step);
        return undefined;
      }
      const outcome = step.dispatch?.outcome;
      if (outcome === "queued") {
        this.#followUp(turn, step, previous);
        return undefined;
      }
      if (outcome === "deferred" && step.dispatch) {
        // A re-run whose newer attempt has been seen meanwhile is not sent
        // to GitHub when its command arrives.
        this.#dispatch(turn, step, step.dispatch.type);
        return undefined;
      }
    }

    const runId = step.run ?? step.dispatch?.runId;
    if (runId === undefined) {
      // Whether the dispatch started a run is unknown.
      if (state.plan.level === "versioned") {
        this.#fail(turn, step, {
          kind: "dispatch-unconfirmed",
          message: "the saga recorded no answer from GitHub",
        });
      } else {
        // Dispatch verification lets only one run do the work.
        this.#dispatch(turn, step, "DispatchStep");
      }
      return undefined;
    }

    let report: RunReport;
    try {
      report = await this.#ports.github.readRun({
        repositoryId: state.repositoryId,
        runId,
      });
    } catch {
      this.#followUp(turn, step, previous);
      return undefined;
    }
    this.#observeAttempt(turn, step, runId, report.attempt, report.createdAt);
    const current =
      report.attempt >= (step.attemptFloor ?? 0) ||
      this.#rerunNeverArrived(turn, step, report);
    const claimed = state.plan.level === "versioned" || step.claim === runId;
    const verdict = current
      ? judgeRun(step.name, runId, report, claimed)
      : "pending";
    if (verdict === "pending") {
      this.#followUp(turn, step, previous);
    } else if (verdict === "succeeded") {
      if (step.run === undefined) step.run = runId;
      this.#succeed(turn, step, {});
    } else {
      this.#fail(turn, step, verdict.failed);
    }
    return undefined;
  }

  /**
   * Whether a re-run GitHub did not confirm has evidently not happened: the
   * saga has seen no attempt of it, and some time after calling GitHub,
   * GitHub still shows the earlier attempt, completed. The saga then judges
   * that attempt again, which restores the step's failure. Any evidence of
   * the newer attempt rules this out.
   */
  #rerunNeverArrived(turn: Turn, step: StepRecord, report: RunReport): boolean {
    const dispatch = step.dispatch;
    return (
      dispatch?.type === "RerunStep" &&
      dispatch.outcome !== "started" &&
      dispatch.calledAt !== undefined &&
      rerunUnseen(step) &&
      report.status === "completed" &&
      turn.now.getTime() - Date.parse(dispatch.calledAt) >=
        RERUN_CONFIRM_SECONDS * 1000
    );
  }

  async #targetReminder(
    turn: Turn,
    target: string,
    id: string,
  ): Promise<string | undefined> {
    const { state } = turn;
    const gate = state.gates[publishVerification(target)];
    if (!gate) return `the release has no publish target ${target}`;
    if (gate.reminder?.id !== id) return "the reminder is stale";
    const previous = gate.reminder.delaySeconds;
    gate.reminder = undefined;
    if (state.state !== "open") return `the release is ${state.state}`;
    if (gate.state !== "waiting") return "the target's verification has ended";

    const plan = state.plan.targets[target];
    const unit = state.plan.units.find((each) => each.id === plan.release_unit);
    const built: Partial<BuildResult> = state.steps.built?.result ?? {};
    const staged = built.targets?.[target];
    let check: Awaited<ReturnType<SagaPorts["publishTargets"]["check"]>>;
    try {
      check = unit
        ? await this.#ports.publishTargets.check({
            repositoryId: state.repositoryId,
            releaseId: state.releaseId,
            target,
            plan,
            unit,
            ...(staged ? { staged } : {}),
            built,
          })
        : { state: "mismatch", cause: `the plan has no ${plan.release_unit}` };
    } catch (error) {
      check = { state: "not-serving", detail: String(error) };
    }
    if (check.state === "serving") {
      this.#setGate(turn, gate, "open");
    } else if (check.state === "mismatch") {
      this.#setGate(turn, gate, "refused", { cause: check.cause });
    } else {
      gate.reminder = this.#remind(
        turn,
        { target },
        nextDelay(previous, MAX_REMINDER_SECONDS),
      );
    }
    return undefined;
  }

  #setGate(
    turn: Turn,
    gate: GateRecord,
    state: GateRecord["state"],
    facts: { cause?: string; waitsFor?: string } = {},
  ) {
    gate.state = state;
    gate.changedAt = turn.now.toISOString();
    gate.cause = facts.cause;
    gate.waitsFor = facts.waitsFor;
    if (state !== "waiting") gate.reminder = undefined;
  }

  // Retry and the release's end.

  #retry(turn: Turn): string | undefined {
    if (turn.state.state !== "open")
      return `the release is ${turn.state.state}`;
    let retried = 0;
    for (const name of turn.rules.steps) {
      const step = turn.state.steps[name];
      const action = retryAction(step, turn.now);
      if (action === "leave") continue;
      this.#dispatch(
        turn,
        step,
        action === "rerun" ? "RerunStep" : "DispatchStep",
      );
      retried += 1;
    }
    return retried > 0 ? undefined : "no failed step that Retry can retry";
  }

  #end(
    turn: Turn,
    state: Exclude<ReleaseState, "open" | "completed">,
    ended: { by?: string; supersededBy?: string },
  ): string | undefined {
    if (turn.state.state !== "open")
      return `the release is ${turn.state.state}`;
    this.#finish(turn, state);
    turn.state.ended = ended;
    return undefined;
  }

  #finish(turn: Turn, state: Exclude<ReleaseState, "open">) {
    turn.state.state = state;
    turn.state.changedAt = turn.now.toISOString();
    for (const step of Object.values(turn.state.steps)) {
      // A release run in progress keeps its follow-ups until it finishes.
      if (isReleaseRun(step)) {
        step.releaseRun = "in-progress";
        if (!step.reminder) this.#followUp(turn, step);
      } else {
        step.reminder = undefined;
      }
    }
    for (const gate of Object.values(turn.state.gates)) {
      if (gate) gate.reminder = undefined;
    }
  }

  // The next-step rule.

  /**
   * Opens the gates whose conditions hold and dispatches every expected step
   * whose predecessors have succeeded and whose gates are open. It reads only
   * the stored state, so applying the same state twice dispatches nothing.
   */
  async #advance(turn: Turn) {
    const { state, rules } = turn;
    const succeeded = (name: string) =>
      state.steps[name]?.state === "succeeded";
    const gate = (key: GateKey) => {
      let record = state.gates[key];
      if (!record) {
        record = { state: "waiting", changedAt: turn.now.toISOString() };
        state.gates[key] = record;
      }
      return record;
    };

    for (let moved = true; moved && state.state === "open"; ) {
      moved = false;
      const allSmoked = gate("all-smoked");
      if (allSmoked.state === "waiting" && rules.allSmoked.every(succeeded)) {
        this.#setGate(turn, allSmoked, "open");
        moved = true;
      }
      const order = gate("release-order");
      if (
        order.state === "waiting" &&
        allSmoked.state === "open" &&
        !turn.askedReleaseOrder
      ) {
        turn.askedReleaseOrder = true;
        moved = (await this.#askReleaseOrder(turn, order)) || moved;
      }
      const complete = gate("release-complete");
      if (
        complete.state === "waiting" &&
        // Promotion follows the smoke tests, so a release with nothing to
        // promote completes only once its build and staging work succeeded.
        allSmoked.state === "open" &&
        rules.production.every(succeeded) &&
        rules.targets.every(
          (target) => gate(publishVerification(target)).state === "open",
        )
      ) {
        this.#setGate(turn, complete, "open");
        moved = true;
      }
      for (const name of rules.steps) {
        const step = state.steps[name];
        const rule = rules.rules.get(name);
        if (step.state !== "expected" || !rule) continue;
        if (!rule.after.every(succeeded)) continue;
        if (!rule.gates.every((key) => gate(key).state === "open")) continue;
        this.#dispatch(turn, step, "DispatchStep");
        moved = true;
      }
      const announced = state.steps.announced;
      if (
        complete.state === "open" &&
        (!announced || announced.state === "succeeded")
      ) {
        this.#finish(turn, "completed");
      }
    }
  }

  /** Asks the release index whether the release is next; true if it opened. */
  async #askReleaseOrder(turn: Turn, gate: GateRecord): Promise<boolean> {
    let order: Awaited<ReturnType<SagaPorts["releaseIndex"]["releaseOrder"]>>;
    try {
      order = await this.#ports.releaseIndex.releaseOrder(turn.state.releaseId);
    } catch {
      if (!gate.reminder)
        gate.reminder = this.#remind(
          turn,
          { gate: "release-order" },
          FIRST_REMINDER_SECONDS,
        );
      return false;
    }
    if (order.state === "open") {
      this.#setGate(turn, gate, "open");
      return true;
    }
    if (order.state === "refused")
      this.#setGate(turn, gate, "refused", {
        cause: order.cause,
        waitsFor: order.newer,
      });
    else if (order.waitsFor !== gate.waitsFor) {
      gate.waitsFor = order.waitsFor;
      gate.changedAt = turn.now.toISOString();
    }
    return false;
  }

  // What others see.

  async #project(state: SagaState): Promise<boolean> {
    const { github, releaseIndex } = this.#ports;
    let settled = true;
    const status = releaseStatus(state, this.#ports.now());
    const shown = JSON.stringify(status);
    if (shown !== state.check.shown) {
      // GitHub shows a check run's buttons only once it has completed, so
      // when the release moves on after one, it gets a new check run.
      const fresh =
        state.check.id === undefined ||
        (state.check.completed === true && status.conclusion === "in_progress");
      try {
        const { checkRunId } = await github.publishReleaseCheck({
          repositoryId: state.repositoryId,
          ...(fresh ? {} : { checkRunId: state.check.id }),
          status,
        });
        state.check = {
          ...state.check,
          id: checkRunId,
          shown,
          completed: status.conclusion !== "in_progress",
        };
        await this.#store.save(state);
      } catch (error) {
        console.error(`release check for ${state.releaseId}: ${error}`);
        settled = false;
      }
    }

    const summary = releaseSummary(state);
    const indexed = JSON.stringify(summary);
    if (indexed !== state.indexed) {
      try {
        if (
          summary.checkRunId !== undefined &&
          summary.checkRunId !== indexedCheckRun(state.indexed)
        )
          await releaseIndex.recordReleaseCheck(
            state.releaseId,
            summary.checkRunId,
          );
        await releaseIndex.releaseChanged(summary);
        state.indexed = indexed;
        await this.#store.save(state);
      } catch (error) {
        console.error(`release index for ${state.releaseId}: ${error}`);
        settled = false;
      }
    }
    return settled;
  }
}

const indexedCheckRun = (indexed: string | undefined): number | undefined =>
  indexed === undefined
    ? undefined
    : (JSON.parse(indexed) as ReleaseSummary).checkRunId;

/** The latest attempt of the step's run the saga has seen. */
const seenAttempt = (step: StepRecord): number | undefined =>
  step.runs.find((run) => run.id === step.run)?.attempt;

/**
 * Whether the re-run the saga asked for is still unseen: the step's latest
 * dispatch is a re-run, and no attempt of its run at or above the one the
 * re-run reserved has been seen.
 */
const rerunUnseen = (step: StepRecord): boolean =>
  step.dispatch?.type === "RerunStep" &&
  step.attemptFloor !== undefined &&
  (seenAttempt(step) ?? 0) < step.attemptFloor;

/**
 * Whether the step is a release run that may be putting a version out: a
 * production deployment or publish step with a run whose result counts,
 * unless its latest dispatch is a re-run still to reach GitHub (queued, or
 * delayed by a rate limit) and no newer attempt of the run has been seen, so
 * the run's last attempt has completed.
 */
const isReleaseRun = (step: StepRecord): boolean =>
  isReleaseRunStep(step.name) &&
  step.state === "dispatched" &&
  step.run !== undefined &&
  !(
    rerunUnseen(step) &&
    (step.dispatch?.outcome === "queued" ||
      step.dispatch?.outcome === "deferred")
  );

/** What the release index keeps about the release. */
export const releaseSummary = (state: SagaState): ReleaseSummary => ({
  releaseId: state.releaseId,
  repositoryId: state.repositoryId,
  state: state.state,
  units: state.plan.units,
  startedAt: state.startedAt,
  releaseRunInProgress: Object.values(state.steps).some(
    (step) =>
      isReleaseRun(step) &&
      (state.state === "open" || step.releaseRun === "in-progress"),
  ),
  ...(state.check.id === undefined ? {} : { checkRunId: state.check.id }),
});
