// The release saga: the one owner of a release's state. It applies each
// message to the state its store holds, and sends the commands, reminders and
// status its rules produce, as docs/technical-designs/release-orchestration.yml
// describes in `saga-state`, `step-states`, `gates`, `next-step-rule`,
// `reminders`, `dispatching`, `failure-and-retry` and `release-end`.
//
// The saga processes one message at a time; the Durable Object that hosts it
// makes sure of that. It reaches GitHub, publish targets and the release
// index only through its ports.

import { workflowAt } from "../messages/workflow-ref.ts";
import * as attempts from "./attempts.ts";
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
  dispatchTag,
  type GateKey,
  isHookStep,
  isReleaseRunStep,
  type PlanRules,
  planRules,
  publishedTarget,
  publishVerification,
} from "./plan.ts";
import type {
  DispatchOutcome,
  HookRunReport,
  ReleaseSummary,
  RerunOutcome,
  RunReport,
  SagaPorts,
} from "./ports.ts";
import { rerunEndsAt, retryAction } from "./retry.ts";
import type {
  AttemptKnown,
  FailureCause,
  GateRecord,
  ReleaseState,
  ReminderRecord,
  RunRecord,
  SagaState,
  StepRecord,
} from "./state.ts";
import { type ReleaseStatus, releaseStatus } from "./status.ts";

/** The first reminder's delay; each later one doubles it. */
export const FIRST_REMINDER_SECONDS = 60;
/** Initial dispatch plus two automatic retries after an unconfirmed reply. */
const MAX_UNCONFIRMED_DISPATCHES = 3;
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
   * send, together. It sends nothing: the saga sends the messages with
   * `flush` once it may.
   */
  save(
    state: SagaState,
    effects?: { applied?: string; outbox?: Outbound[] },
  ): Promise<void>;
  /** Sends the saved messages not yet sent; false if some could not be. */
  flush(): Promise<boolean>;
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

/**
 * The release index has not registered the release yet, so the saga gives
 * no answer and lets nothing happen for it now. The queue delivers the
 * message again.
 */
export class ReleaseNotRegistered extends Error {
  constructor(releaseId: string) {
    super(`the release index has not registered ${releaseId} yet`);
  }
}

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

/** The next delay; after none, or after a follow-up sent at once, the first. */
const nextDelay = (previous: number | undefined, limit: number): number =>
  previous === undefined || previous <= 0
    ? FIRST_REMINDER_SECONDS
    : Math.min(previous * 2, limit);

const running: AttemptKnown = { state: "running" };
const failed = (cause: FailureCause): AttemptKnown => ({
  state: "failed",
  cause,
});

/** The latest dispatched run; the marker distinguishes replies from old claims. */
const recordedDispatchRun = (step: StepRecord): number | undefined => {
  const runId = step.dispatch?.runId;
  return step.runs.some((run) => run.id === runId && run.dispatched)
    ? runId
    : undefined;
};

/** A run authorized before verification became read-only can finish its work. */
const activeRun = (step: StepRecord): number | undefined =>
  step.claim ?? recordedDispatchRun(step);

/** The service's recorded attempt, or the attempt of an in-flight legacy claim. */
const authorizedAttempt = (step: StepRecord): number | undefined => {
  const run = step.runs.find(({ id }) => id === activeRun(step));
  if (!run) return undefined;
  return (
    run.authorizedAttempt ??
    (step.claim === run.id ? attempts.floor(run) || 1 : 1)
  );
};

/** What GitHub reports of an attempt of the step's run. */
const judgeRun = (step: string, report: RunReport): AttemptKnown => {
  if (report.status === "never-started")
    return failed({ kind: "never-started" });
  const working = report.working;
  if (working === "failure" || working === "cancelled")
    return failed({ kind: "job", jobResult: working });
  if (working === "success") {
    if (step !== "built") return { state: "succeeded", result: {} };
    // The build's event carries its staged files, so only the event makes
    // `built` succeed; a report job that ended without succeeding fails it.
    // GitHub re-runs a failed or cancelled job, but not a skipped or missing
    // one, such as the report job of a run told to stop.
    const reportJob = report.report;
    if (reportJob === "failure" || reportJob === "cancelled")
      return failed({ kind: "report-lost" });
    if (
      reportJob === "skipped" ||
      (reportJob === "missing" && report.status === "completed")
    )
      return failed({ kind: "report-lost", rerunnable: false });
    return running;
  }
  return report.status === "completed"
    ? failed({ kind: "job", jobResult: "skipped" })
    : running;
};

/**
 * Checks a Versioned hook report's workflow file and release unit tag
 * before the saga adopts the run.
 */
const notTheStep = (
  state: SagaState,
  step: StepRecord,
  workflow: string,
  tag: string,
): string | undefined => {
  if (workflow !== step.workflow)
    return `${step.name} runs only from .github/workflows/${step.workflow}`;
  const planned = dispatchTag(state.plan, step.name);
  if (tag !== planned) return `${step.name} runs only at refs/tags/${planned}`;
  return undefined;
};

/** GitHub's report of a step's run, and what it says of its latest attempt. */
interface RunRead {
  report: Pick<RunReport, "status" | "attempt" | "createdAt">;
  known: AttemptKnown;
}

/** A hook settles from the completed jobs of its latest attempt. */
const judgeHookRun = (report: HookRunReport): AttemptKnown => {
  if (report.status !== "completed") return running;
  switch (report.hook) {
    case "never-started":
      return failed({ kind: "never-started" });
    case "pending":
      return running;
  }
  switch (report.hook) {
    case "success":
      return { state: "succeeded", result: {} };
    case "failure":
    case "cancelled":
      return failed({ kind: "job", jobResult: report.hook });
    case "missing":
      return failed({ kind: "no-work" });
  }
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
    const starting = !state;
    if (!state) {
      if (envelope.type !== "ReleaseStarted")
        return { outcome: "ignored", reason: "the release has not started" };
      state = this.#start(envelope);
      // The saga keeps its state before the index can know of the release,
      // so that a message the index sends it, such as ReleaseSuperseded,
      // finds the release started even if the rest of this turn fails and
      // the consumer delivers ReleaseStarted again. That delivery resumes the
      // start.
      await this.#store.save(state);
    } else if (state.releaseId !== envelope.release_id) {
      return {
        outcome: "refused",
        reason: `the message is for ${envelope.release_id}, not ${state.releaseId}`,
      };
    }
    // The release index orders a repository's releases by when it learns of
    // them, so the release is registered before anything else goes out: on
    // its start, and on a later turn if no earlier one could. A command or
    // reminder calls out while it is handled, so it waits for the index.
    if (
      !(await this.#register(state)) &&
      (envelope.kind === "command" || envelope.type === "Reminder")
    )
      throw new ReleaseNotRegistered(state.releaseId);

    const turn: Turn = {
      state,
      rules: planRules(state.plan),
      now: this.#ports.now(),
      outbox: [],
    };
    const ignored = starting ? undefined : await this.#apply(turn, envelope);
    await this.#advance(turn);
    await this.#store.save(state, {
      applied: envelope.id,
      outbox: turn.outbox,
    });
    await this.#effects(state);
    return ignored === undefined
      ? { outcome: "applied" }
      : { outcome: "ignored", reason: ignored };
  }

  /** Checks the dispatch from storage without recording caller evidence. */
  async verify(request: {
    step: string;
    runId: number;
    attempt: number;
    workflow: string;
    tag?: string;
  }): Promise<VerificationAnswer> {
    const state = await this.#store.load();
    if (state?.state !== "open" || !Object.hasOwn(state.steps, request.step))
      return stop("the release step is unavailable");
    const step = state.steps[request.step];
    if (
      activeRun(step) !== request.runId ||
      step.workflow !== request.workflow ||
      (request.tag !== undefined &&
        request.tag !== dispatchTag(state.plan, step.name))
    )
      return stop("the run does not match the release step's dispatch");

    const rule = planRules(state.plan).rules.get(step.name);
    if (step.state === "failed")
      return stop(
        "this step failed; use Retry on the Intentional Release check",
      );
    if (authorizedAttempt(step) !== request.attempt)
      return stop(
        "this attempt was not authorized; use Retry on the Intentional Release check",
      );
    if (step.retrying === "report-lost")
      return stop(
        `${step.name} has staged its files; only its report can be sent again`,
      );
    if (
      step.state !== "dispatched" ||
      step.dispatch?.outcome === "queued" ||
      step.dispatch?.outcome === "deferred" ||
      rule?.gates.some((gate) => state.gates[gate]?.state !== "open")
    )
      return stop("the release step is unavailable");
    return { answer: "run" };
  }

  /** The release's status, from the saga's storage. */
  async status(): Promise<ReleaseStatus | undefined> {
    const state = await this.#store.load();
    return state && releaseStatus(state, this.#ports.now());
  }

  /**
   * Sends what the saga has saved and not yet sent: its messages, its release
   * check and its summary to the release index, once the index has
   * registered the release. Returns false when some is still to do, for
   * the saga's host to call again later.
   */
  async project(): Promise<boolean> {
    const state = await this.#store.load();
    return state ? this.#effects(state) : true;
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
        // It changes nothing. When it is the start delivered again after its
        // turn failed, this turn dispatches what the start left undispatched.
        return "the release has already started";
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

    if (
      state.plan.level !== "versioned" &&
      (run.runId !== activeRun(step) || run.attempt !== authorizedAttempt(step))
    )
      return record(
        `run ${run.runId} attempt ${run.attempt} was not authorized for ${step.name}`,
      );

    if (
      state.plan.level !== "versioned" &&
      step.retrying === "report-lost" &&
      envelope.type === "StepFailed"
    )
      return record("only the build's staged-files report can complete Retry");

    const hook = isHookStep(step.name);
    if (state.state !== "open") {
      if (state.plan.level !== "versioned" && envelope.type === "StepFailed")
        return record(`the release is ${state.state}`);
      // An ended saga records only the result of a release run that was in
      // progress when the release ended.
      if (
        step.releaseRun !== "in-progress" ||
        (step.run ?? activeRun(step)) !== run.runId
      )
        return record(`the release is ${state.state}`);
      step.run = run.runId;
    } else if (state.plan.level !== "versioned") {
      if (run.runId !== activeRun(step))
        return record(
          `run ${run.runId} is not the dispatched run of ${step.name}`,
        );
      step.run = run.runId;
    } else {
      // The step's run is the run the latest dispatch's response named, or,
      // with no run recorded or once the step failed, the first to report.
      if (
        step.state !== "expected" &&
        (step.run === undefined || step.state === "failed")
      ) {
        if (!hook) step.run = run.runId;
        else if (this.#adopts(state, step, envelope, run.runId)) {
          step.run = run.runId;
          // A run does its work without asking at this level, so a dispatch
          // still to reach GitHub would start a second one (`dispatching`).
          const dispatch = step.dispatch;
          if (
            dispatch?.type === "DispatchStep" &&
            (dispatch.outcome === "queued" || dispatch.outcome === "deferred")
          )
            this.#supersede(step, run.runId);
        }
      }
    }

    const succeededBefore = step.state === "succeeded";
    // A release hook's report job sends its event while it is still running,
    // so the event settles nothing: it shows only that its attempt runs, and
    // the saga reads GitHub's jobs at once (`hook-settlement`).
    const known: AttemptKnown = hook
      ? running
      : envelope.type === "StepSucceeded"
        ? { state: "succeeded", result: envelope.body.result }
        : failed({ kind: "job", jobResult: envelope.body.result.job_result });
    const outcome = this.#evidence(turn, step, run.runId, run.attempt, known);
    if (hook && outcome === "applied") {
      step.reports = [
        ...(step.reports ?? []),
        { ...run, type: envelope.type, at: turn.now.toISOString() },
      ];
      if (step.state === "dispatched") this.#followUpNow(turn, step);
    }
    switch (outcome) {
      case "stale":
        return record(
          `attempt ${run.attempt} of run ${run.runId} is older than one the saga has seen`,
        );
      case "other-run":
        return record(`run ${run.runId} is not the run of ${step.name}`);
      case "held":
        return `a re-run of run ${run.runId} is awaited`;
      case "applied":
        return succeededBefore
          ? `${step.name} has already succeeded`
          : undefined;
    }
  }

  /**
   * Whether a release hook's report makes its run the step's run at the
   * Versioned level (`dispatching`): a run of the hook's own workflow at its
   * release unit's tag, excluding runs from earlier dispatches
   * (`hook-settlement`).
   * That leaves the run the unconfirmed dispatch started and a run by hand.
   */
  #adopts(
    state: SagaState,
    step: StepRecord,
    envelope: StepSucceeded | StepFailed,
    runId: number,
  ): boolean {
    const at = workflowAt(envelope.provenance.workflow_ref);
    if (!at || notTheStep(state, step, at.workflow, at.tag) !== undefined)
      return false;
    return !step.runs.some((known) => known.id === runId && known.superseded);
  }

  #succeed(turn: Turn, step: StepRecord, result: Record<string, unknown>) {
    step.state = "succeeded";
    step.changedAt = turn.now.toISOString();
    step.result = result;
    step.cause = undefined;
    step.retrying = undefined;
    step.rerunUnconfirmed = undefined;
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
    step.rerunUnconfirmed = undefined;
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
    if (
      turn.state.state !== "open" ||
      step.cause?.kind !== "report-lost" ||
      step.cause.rerunnable === false
    )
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

  /** Records evidence from a signed event or a GitHub run read. */
  #evidence(
    turn: Turn,
    step: StepRecord,
    runId: number,
    attempt: number,
    evidence: AttemptKnown,
  ): "stale" | "other-run" | "held" | "applied" {
    const run = this.#run(turn, step, runId);
    if (attempts.observe(run, attempt, evidence) === "stale") return "stale";
    if (runId !== step.run) return "other-run";
    if (attempts.awaiting(run)) {
      // A re-run is asked only of an attempt that failed. Once the latest
      // attempt seen has succeeded after all (the build's event arriving after
      // GitHub showed its report job failed), the re-run is not needed.
      if (attempts.latest(run)?.known.state !== "succeeded") return "held";
      attempts.withdraw(run);
    }
    this.#settle(turn, step, run);
    return "applied";
  }

  /**
   * The step takes what the saga knows of its run's latest attempt: its
   * result, or, while it runs, a failed step goes back to dispatched. A
   * succeeded step stays succeeded.
   */
  #settle(turn: Turn, step: StepRecord, run: RunRecord) {
    const latest = attempts.latest(run);
    if (!latest || step.state === "succeeded") return;
    const { known } = latest;
    if (known.state === "succeeded") {
      this.#succeed(turn, step, known.result);
    } else if (known.state === "failed") {
      if (
        step.state !== "failed" ||
        JSON.stringify(step.cause) !== JSON.stringify(known.cause)
      )
        this.#fail(turn, step, known.cause);
    } else if (step.state === "failed") {
      step.state = "dispatched";
      step.changedAt = turn.now.toISOString();
      step.cause = undefined;
      step.retrying = undefined;
      this.#followUp(turn, step);
    }
  }

  /** The record of a run of the step, made when the saga first learns of it. */
  #run(
    turn: Turn,
    step: StepRecord,
    runId: number,
    facts: { createdAt?: string; dispatched?: true } = {},
  ): RunRecord {
    let run = step.runs.find((known) => known.id === runId);
    if (!run) {
      run = {
        id: runId,
        since: facts.createdAt ?? turn.now.toISOString(),
        attempts: {},
      };
      step.runs.push(run);
    } else if (
      facts.createdAt &&
      Date.parse(facts.createdAt) < Date.parse(run.since)
    ) {
      run.since = facts.createdAt;
    }
    if (facts.dispatched) run.dispatched = true;
    return run;
  }

  // Dispatching.

  /**
   * Records a dispatch or re-run of the step and queues its command. The
   * command reaches this saga through the queue, which then calls GitHub.
   */
  #dispatch(
    turn: Turn,
    step: StepRecord,
    type: "DispatchStep" | "RerunStep",
    unconfirmed = 0,
  ) {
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
      // A fresh dispatch replaces the authorized run. Keep the old hooks'
      // records so Versioned hook reports can distinguish them.
      if (isHookStep(step.name))
        for (const known of step.runs) known.superseded = true;
      step.claim = undefined;
      step.run = undefined;
      step.retrying = undefined;
      step.dispatch = {
        commandId: id,
        type,
        outcome: "queued",
        at: now.toISOString(),
        ...(unconfirmed > 0 && { unconfirmed }),
      };
      const command: DispatchStep = {
        ...base,
        type,
        body: {
          workflow: step.workflow,
          // A release hook runs at its release unit's tag (`dispatching`).
          ref: dispatchTag(state.plan, step.name),
          inputs: { release: state.tag, step: step.name },
        },
      };
      turn.outbox.push({ body: command });
    } else {
      // A re-run keeps the step's run.
      const runId = step.run ?? step.dispatch?.runId;
      if (runId === undefined) throw new Error(`${step.name} has no run`);
      if (retry) {
        step.retrying = step.cause?.kind;
        attempts.reserve(this.#run(turn, step, runId));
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
    step.rerunUnconfirmed = undefined;
    this.#followUp(
      turn,
      step,
      unconfirmed > 0
        ? FIRST_REMINDER_SECONDS * 2 ** (unconfirmed - 1)
        : undefined,
    );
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

    if (command.type === "DispatchStep" && step.claim !== undefined) {
      this.#supersede(step, step.claim);
      return "a run had already been authorized for the step";
    }

    if (
      command.type === "RerunStep" &&
      !attempts.awaiting(this.#run(turn, step, command.body.run_id))
    ) {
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

    const { repositoryId, repositoryOwnerId } = state;
    if (command.type === "DispatchStep") {
      let outcome: DispatchOutcome;
      try {
        outcome = await this.#ports.github.dispatchWorkflow({
          repositoryId,
          repositoryOwnerId,
          ...command.body,
        });
      } catch (error) {
        outcome = { outcome: "unknown", message: String(error) };
      }
      this.#dispatched(turn, step, outcome);
    } else {
      let outcome: RerunOutcome;
      const request = {
        repositoryId,
        repositoryOwnerId,
        runId: command.body.run_id,
        ...(state.plan.level !== "versioned" && { correlate: true as const }),
      };
      try {
        // A release hook's run is re-run whole, so its `verify` job asks
        // again (`dispatching`); any other step's failed jobs alone.
        outcome = await (isHookStep(step.name)
          ? this.#ports.github.rerunAllJobs(request)
          : this.#ports.github.rerunFailedJobs(request));
      } catch (error) {
        outcome = { outcome: "unknown", message: String(error) };
      }
      await this.#rerun(turn, step, command.body.run_id, outcome);
    }
    return undefined;
  }

  #dispatched(turn: Turn, step: StepRecord, outcome: DispatchOutcome) {
    const dispatch = step.dispatch;
    if (!dispatch) return;
    switch (outcome.outcome) {
      case "started": {
        dispatch.outcome = "started";
        dispatch.runId = outcome.runId;
        const run = this.#run(turn, step, outcome.runId, { dispatched: true });
        if (turn.state.plan.level !== "versioned") run.authorizedAttempt = 1;
        step.run ??= outcome.runId;
        return;
      }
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
      case "rate-limited": {
        const delaySeconds = this.#defer(turn, step, outcome.retryAfterSeconds);
        if (outcome.diagnostic)
          console.error("GitHub dispatch deferred", {
            step: step.name,
            cause: "GitHub rate limited the request",
            releaseId: turn.state.releaseId,
            ...outcome.diagnostic,
            delaySeconds,
          });
        return;
      }
      case "not-sent":
        this.#defer(turn, step, FIRST_REMINDER_SECONDS);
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
        else if (outcome.diagnostic)
          console.error("GitHub dispatch unconfirmed", {
            step: step.name,
            cause: "No confirmed GitHub response",
            releaseId: turn.state.releaseId,
            ...outcome.diagnostic,
          });
        return;
    }
  }

  async #rerun(
    turn: Turn,
    step: StepRecord,
    runId: number,
    outcome: RerunOutcome,
  ) {
    const dispatch = step.dispatch;
    if (!dispatch) return;
    switch (outcome.outcome) {
      case "started": {
        if (turn.state.plan.level !== "versioned") {
          const previous = authorizedAttempt(step);
          if (
            previous === undefined ||
            outcome.attempt === undefined ||
            outcome.attempt <= previous
          ) {
            this.#failUnconfirmedRerun(turn, step, runId);
            return;
          }
          this.#run(turn, step, runId).authorizedAttempt = outcome.attempt;
        }
        dispatch.outcome = "started";
        return;
      }
      case "attempt-unconfirmed":
        this.#failUnconfirmedRerun(turn, step, runId);
        return;
      case "refused": {
        const run = this.#run(turn, step, runId);
        if (step.retrying !== "report-lost") {
          // A later attempt can still be running without the service's
          // authorization. Wait for a fresh Retry rather than replacing it.
          if (turn.state.plan.level !== "versioned") {
            try {
              const { report } = await this.#readRun(
                turn.state,
                step,
                runId,
                true,
              );
              if (report.status === "pending") {
                this.#failUnconfirmedRerun(turn, step, runId);
                return;
              }
            } catch {
              this.#failUnconfirmedRerun(turn, step, runId);
              return;
            }
          }
          attempts.withdraw(run);
          this.#dispatch(turn, step, "DispatchStep");
          return;
        }
        attempts.withdraw(run);
        // A new dispatch would build again, so the lost report stays the
        // step's failure. GitHub may refuse only for the moment, or because
        // its latest attempt has nothing to re-run: what GitHub reports of
        // the run decides, as evidence like any other. A newer attempt still
        // running is followed; one with no failed job leaves only Abandon;
        // otherwise, or with no answer, Retry stays.
        this.#settle(turn, step, run);
        try {
          const { report, known } = await this.#readRun(
            turn.state,
            step,
            runId,
          );
          if (
            turn.state.plan.level === "versioned" ||
            report.attempt === authorizedAttempt(step)
          )
            this.#evidence(turn, step, runId, report.attempt, known);
        } catch {
          // No answer: the refusal may be temporary, and Retry stays.
        }
        return;
      }
      case "rate-limited":
        this.#defer(turn, step, outcome.retryAfterSeconds);
        return;
      case "not-sent":
        this.#defer(turn, step, FIRST_REMINDER_SECONDS);
        return;
      case "unknown":
        if (turn.state.plan.level !== "versioned")
          this.#failUnconfirmedRerun(turn, step, runId);
        else dispatch.outcome = "unknown";
        return;
    }
  }

  #failUnconfirmedRerun(turn: Turn, step: StepRecord, runId: number) {
    const run = this.#run(turn, step, runId);
    attempts.withdraw(run);
    const known = attempts.latest(run)?.known;
    const cause =
      step.retrying === "report-lost"
        ? { kind: "report-lost" as const }
        : known?.state === "failed"
          ? known.cause
          : { kind: "job" as const, jobResult: "failure" as const };
    this.#fail(turn, step, cause);
    step.rerunUnconfirmed = true;
  }

  /** Follows a Versioned hook or legacy authorized run already doing the work. */
  #supersede(step: StepRecord, runId: number) {
    if (!step.dispatch) return;
    step.dispatch.outcome = "started";
    step.dispatch.runId = runId;
  }

  /** Delays a command after a rate limit or a failure before sending. */
  #defer(turn: Turn, step: StepRecord, retryAfterSeconds: number) {
    if (step.dispatch) step.dispatch.outcome = "deferred";
    const delay = Math.min(
      Math.max(Math.ceil(retryAfterSeconds), 1),
      MAX_REMINDER_SECONDS,
    );
    step.reminder = this.#remind(turn, { step: step.name }, delay);
    return delay;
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

  /**
   * Sends a follow-up of the step's run at once: a release hook's event
   * prompts a read of GitHub's jobs (`hook-settlement`). The follow-up after
   * it starts the growing delay again.
   */
  #followUpNow(turn: Turn, step: StepRecord) {
    step.reminder = this.#remind(turn, { step: step.name }, 0);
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
      if (
        state.plan.level !== "versioned" &&
        outcome === "calling" &&
        step.dispatch?.type === "RerunStep" &&
        step.dispatch.runId !== undefined
      ) {
        this.#failUnconfirmedRerun(turn, step, step.dispatch.runId);
        return undefined;
      }
      if (outcome === "deferred" && step.dispatch) {
        if (step.dispatch.type === "DispatchStep" && step.claim !== undefined) {
          this.#supersede(step, step.claim);
        } else {
          this.#dispatch(
            turn,
            step,
            step.dispatch.type,
            step.dispatch.unconfirmed,
          );
          return undefined;
        }
      }
    }

    const runId =
      state.plan.level === "versioned"
        ? (step.run ?? step.dispatch?.runId)
        : activeRun(step);
    if (runId === undefined) {
      const unconfirmed = (step.dispatch?.unconfirmed ?? 0) + 1;
      const guarded = state.plan.level !== "versioned";
      if (guarded && unconfirmed < MAX_UNCONFIRMED_DISPATCHES) {
        this.#dispatch(turn, step, "DispatchStep", unconfirmed);
      } else {
        this.#fail(turn, step, {
          kind: "dispatch-unconfirmed",
          message: guarded
            ? `GitHub returned no run ID after ${unconfirmed} dispatch attempts`
            : "the saga recorded no answer from GitHub",
          ...(guarded && { retryable: true }),
        });
      }
      return undefined;
    }

    step.run = runId;
    let read: RunRead;
    try {
      read = await this.#readRun(state, step, runId);
    } catch {
      this.#followUp(turn, step, previous);
      return undefined;
    }
    if (
      state.plan.level !== "versioned" &&
      read.report.attempt !== authorizedAttempt(step)
    ) {
      this.#followUp(turn, step, previous);
      return undefined;
    }
    if (
      state.state !== "open" &&
      state.plan.level !== "versioned" &&
      read.known.state === "failed"
    ) {
      if (read.report.status === "pending")
        this.#followUp(turn, step, previous);
      else step.releaseRun = "finished";
      return undefined;
    }
    const { report } = read;
    const run = this.#run(turn, step, runId, { createdAt: report.createdAt });
    const outcome = this.#evidence(
      turn,
      step,
      runId,
      report.attempt,
      read.known,
    );
    if (
      outcome === "held" &&
      this.#rerunNeverArrived(turn, step, run, report)
    ) {
      attempts.withdraw(run);
      this.#settle(turn, step, run);
    }
    if (step.state === "dispatched") this.#followUp(turn, step, previous);
    return undefined;
  }

  /**
   * Reads the step's run from GitHub: a release hook's from its latest
   * attempt's own jobs, as `hook-settlement` describes, and any other step's
   * by its working and report jobs, as `reminders` describes.
   */
  async #readRun(
    state: SagaState,
    step: StepRecord,
    runId: number,
    latest = false,
  ): Promise<RunRead> {
    const attempt =
      latest || state.plan.level === "versioned"
        ? undefined
        : authorizedAttempt(step);
    const request = {
      repositoryId: state.repositoryId,
      repositoryOwnerId: state.repositoryOwnerId,
      runId,
    };
    if (isHookStep(step.name)) {
      const report = await this.#ports.github.readHookRun({
        ...request,
        attempt,
      });
      return {
        report,
        known: judgeHookRun(report),
      };
    }
    const report = await this.#ports.github.readRun({
      ...request,
      step: step.name,
      attempt,
    });
    if (state.plan.level !== "versioned" && step.retrying === "report-lost") {
      // GitHub can select working jobs from a stopped manual attempt. Wait
      // for the report job and preserve the staged build in every outcome.
      // A successful Report job with failed work sent StepFailed.
      if (
        report.status === "completed" &&
        (report.report === "skipped" ||
          report.report === "missing" ||
          (report.report === "success" && report.working !== "success"))
      )
        return {
          report,
          known: failed({ kind: "report-lost", rerunnable: false }),
        };
      if (
        report.status === "never-started" ||
        report.report === "failure" ||
        report.report === "cancelled"
      )
        return { report, known: failed({ kind: "report-lost" }) };
      return { report, known: running };
    }
    return {
      report,
      known: judgeRun(step.name, report),
    };
  }

  /**
   * Whether a re-run GitHub did not confirm has evidently not happened: no
   * attempt of it has been seen, and some time after the saga called GitHub,
   * GitHub reports the run's latest attempt the saga has seen, completed. The
   * saga then gives up the re-run and the step takes that attempt's result.
   * A report of an older attempt never counts.
   */
  #rerunNeverArrived(
    turn: Turn,
    step: StepRecord,
    run: RunRecord,
    report: Pick<RunReport, "status" | "attempt">,
  ): boolean {
    const dispatch = step.dispatch;
    return (
      dispatch?.type === "RerunStep" &&
      dispatch.outcome !== "started" &&
      dispatch.calledAt !== undefined &&
      attempts.awaiting(run) &&
      report.status === "completed" &&
      report.attempt === attempts.floor(run) &&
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
    } else if (check.state === "mismatch" || check.state === "refused") {
      this.#setGate(turn, gate, "refused", { cause: check.cause });
    } else {
      gate.cause = check.detail;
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
      if (turn.state.plan.level !== "versioned" && step.state === "failed")
        step.run = activeRun(step);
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
        // Promotion follows the smoke tests and release-order, so a release
        // with nothing to promote completes, and announces, only once its
        // build and staging work succeeded and it is next.
        allSmoked.state === "open" &&
        order.state === "open" &&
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
      // Nothing behind release-order goes out until the index has the
      // release in its order.
      if (!(await this.#register(turn.state)))
        throw new Error("the release index does not have the release yet");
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

  /**
   * The one way out for what the saga does, and the guard on it. Its
   * messages carry every command and reminder, so every GitHub dispatch,
   * re-run and run read follows from them; its release check is its first
   * call to GitHub. The release index orders a repository's releases by when
   * it learns of them, so none of this goes out until the index has
   * registered the release. Until then it is held, saved, and the next call
   * to the saga, or its host's retry, tries again. Returns false when
   * something is still to do.
   */
  async #effects(state: SagaState): Promise<boolean> {
    if (state.indexed === undefined) {
      if (!(await this.#register(state))) return false;
      await this.#store.save(state);
    }
    const sent = await this.#store.flush();
    const shown = await this.#project(state);
    return sent && shown;
  }

  /**
   * Tells the repository's release index of the release, unless it has
   * already acknowledged a summary of it. Returns whether it has the release.
   *
   * This is the guard of D3: the index orders a repository's releases by
   * when it learns of them, so the saga lets nothing happen outside itself
   * for a release until the index has it. Every such path asks here first:
   * - what the saga sends (`#effects`): its queued commands and reminders,
   *   and so every GitHub dispatch, re-run, run read and publish check they
   *   lead to; its release check; its later summaries to the index;
   * - a command or reminder it receives (`receive`), which calls out while
   *   it is handled;
   * - the release-order question to the index (`#askReleaseOrder`).
   * Until the index has the release, these are held or unanswered, and the
   * next call, delivery or alarm tries again.
   */
  async #register(state: SagaState): Promise<boolean> {
    if (state.indexed !== undefined) return true;
    const { releaseIndex } = this.#ports;
    const summary = releaseSummary(state);
    try {
      if (summary.checkRunId !== undefined)
        await releaseIndex.recordReleaseCheck(
          state.releaseId,
          summary.checkRunId,
        );
      await releaseIndex.releaseChanged(summary);
    } catch (error) {
      console.error(`release index for ${state.releaseId}: ${error}`);
      return false;
    }
    state.indexed = JSON.stringify(summary);
    return true;
  }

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
          repositoryOwnerId: state.repositoryOwnerId,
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

/** Whether a re-run of the step's run is awaited. */
const rerunAwaited = (step: StepRecord): boolean => {
  const run = step.runs.find((known) => known.id === step.run);
  return run !== undefined && attempts.awaiting(run);
};

/**
 * Whether the step is a release run that may be putting a version out: a
 * production deployment, publish step or release hook with a run whose
 * result counts, unless its latest dispatch is a re-run still to reach
 * GitHub (queued or deferred) and no newer attempt of the run has been seen,
 * so the run's last attempt has completed. A release hook's step stays
 * dispatched until `hook-settlement` settles it.
 */
const isReleaseRun = (step: StepRecord): boolean =>
  isReleaseRunStep(step.name) &&
  step.state === "dispatched" &&
  (step.run ?? activeRun(step)) !== undefined &&
  !(
    step.dispatch?.type === "RerunStep" &&
    rerunAwaited(step) &&
    (step.dispatch?.outcome === "queued" ||
      step.dispatch?.outcome === "deferred")
  );

/** What the release index keeps about the release. */
export const releaseSummary = (state: SagaState): ReleaseSummary => ({
  releaseId: state.releaseId,
  repositoryId: state.repositoryId,
  repositoryOwnerId: state.repositoryOwnerId,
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
