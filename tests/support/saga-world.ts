// A world to drive a release saga in tests: an in-memory store, a queue with
// delays on a fake clock, and fakes of GitHub, the publish targets and the
// release index. Messages the saga sends go onto the queue, and `deliver`
// brings each one back to the saga when it is due, as the consumer Worker
// does.

import type {
  Envelope,
  JobResult,
  Level,
  Plan,
  PlanEnvironment,
  PlanHook,
  PlanTarget,
  ReleaseUnit,
} from "../../src/saga/messages.ts";
import type {
  DispatchOutcome,
  GitHub,
  HookRunReport,
  PublishCheck,
  PublishTargets,
  ReleaseIndex,
  ReleaseOrder,
  ReleaseSummary,
  RerunOutcome,
  RunReport,
} from "../../src/saga/ports.ts";
import {
  type Outbound,
  type Receipt,
  Saga,
  type SagaStore,
} from "../../src/saga/saga.ts";
import type { SagaState, StepRecord } from "../../src/saga/state.ts";
import type { ReleaseStatus } from "../../src/saga/status.ts";

export const REPOSITORY_ID = 812345678;
/** The most messages one `deliver` call brings to the saga. */
const MAX_DELIVERIES = 1000;
export const OWNER_ID = 190123456;

interface Queued {
  body: Envelope;
  dueAt: number;
}

export class MemoryStore implements SagaStore {
  saved?: string;
  applied = new Set<string>();
  /** Messages saved and not yet sent. */
  outbox: Outbound[] = [];
  #send: (message: Outbound) => void;

  constructor(send: (message: Outbound) => void) {
    this.#send = send;
  }

  async load(): Promise<SagaState | undefined> {
    return this.saved === undefined ? undefined : JSON.parse(this.saved);
  }

  async isApplied(id: string): Promise<boolean> {
    return this.applied.has(id);
  }

  async save(
    state: SagaState,
    effects: { applied?: string; outbox?: Outbound[] } = {},
  ): Promise<void> {
    this.saved = JSON.stringify(state);
    if (effects.applied !== undefined) this.applied.add(effects.applied);
    this.outbox.push(...structuredClone(effects.outbox ?? []));
  }

  async flush(): Promise<boolean> {
    for (const message of this.outbox.splice(0)) this.#send(message);
    return true;
  }
}

export class FakeGitHub implements GitHub {
  dispatches: { workflow: string; ref: string; step: string }[] = [];
  reruns: number[] = [];
  /** Runs whose every job GitHub was asked to re-run. */
  fullReruns: number[] = [];
  reads: number[] = [];
  /** The steps each read of a run by its working job was for. */
  readSteps: string[] = [];
  /** Release hooks' runs, as their latest attempts' jobs show them. */
  hookRuns = new Map<number, HookRunReport>();
  hookReads: number[] = [];
  checks: { checkRunId?: number; status: ReleaseStatus }[] = [];
  runs = new Map<number, RunReport>();
  nextRunId = 5001;
  nextCheckRunId = 9001;
  /** Answers the next dispatches in order; then each starts a new run. */
  dispatchAnswers: DispatchOutcome[] = [];
  rerunAnswers: RerunOutcome[] = [];
  failChecks = false;

  async dispatchWorkflow(request: {
    workflow: string;
    ref: string;
    inputs: { release: string; step: string };
  }): Promise<DispatchOutcome> {
    this.dispatches.push({
      workflow: request.workflow,
      ref: request.ref,
      step: request.inputs.step,
    });
    const answer = this.dispatchAnswers.shift();
    if (answer) return answer;
    const runId = this.nextRunId++;
    this.runs.set(runId, {
      status: "pending",
      attempt: 1,
      working: "pending",
      report: "pending",
    });
    if (request.inputs.step.startsWith("ran:"))
      this.hookRuns.set(runId, {
        status: "pending",
        attempt: 1,
        hook: "pending",
      });
    return { outcome: "started", runId };
  }

  async rerunFailedJobs(request: { runId: number }): Promise<RerunOutcome> {
    this.reruns.push(request.runId);
    return (
      this.rerunAnswers.shift() ?? {
        outcome: "started",
        attempt:
          (this.hookRuns.get(request.runId)?.attempt ??
            this.runs.get(request.runId)?.attempt ??
            1) + 1,
      }
    );
  }

  async rerunAllJobs(request: { runId: number }): Promise<RerunOutcome> {
    this.fullReruns.push(request.runId);
    return (
      this.rerunAnswers.shift() ?? {
        outcome: "started",
        attempt:
          (this.hookRuns.get(request.runId)?.attempt ??
            this.runs.get(request.runId)?.attempt ??
            1) + 1,
      }
    );
  }

  async readHookRun(request: { runId: number }): Promise<HookRunReport> {
    this.hookReads.push(request.runId);
    const report = this.hookRuns.get(request.runId);
    if (!report) throw new Error(`GitHub has no hook run ${request.runId}`);
    return report;
  }

  async readRun(request: { runId: number; step?: string }): Promise<RunReport> {
    this.reads.push(request.runId);
    if (request.step !== undefined) this.readSteps.push(request.step);
    const report = this.runs.get(request.runId);
    if (!report) throw new Error(`GitHub has no run ${request.runId}`);
    return report;
  }

  async publishReleaseCheck(request: {
    checkRunId?: number;
    status: ReleaseStatus;
  }): Promise<{ checkRunId: number }> {
    if (this.failChecks) throw new Error("GitHub is unavailable");
    this.checks.push({
      checkRunId: request.checkRunId,
      status: request.status,
    });
    return { checkRunId: request.checkRunId ?? this.nextCheckRunId++ };
  }

  stepsDispatched(): string[] {
    return this.dispatches.map((dispatch) => dispatch.step);
  }

  lastCheck(): { checkRunId?: number; status: ReleaseStatus } {
    const check = this.checks.at(-1);
    if (!check) throw new Error("no release check was published");
    return check;
  }
}

export class FakePublishTargets implements PublishTargets {
  answers = new Map<string, PublishCheck>();
  checks: string[] = [];
  staged: Record<string, unknown> = {};

  async check(request: {
    target: string;
    staged?: unknown;
  }): Promise<PublishCheck> {
    this.checks.push(request.target);
    this.staged[request.target] = request.staged;
    return this.answers.get(request.target) ?? { state: "not-serving" };
  }
}

export class FakeReleaseIndex implements ReleaseIndex {
  order: ReleaseOrder = { state: "open" };
  asked = 0;
  summaries: ReleaseSummary[] = [];
  checkRuns: number[] = [];

  async releaseChanged(summary: ReleaseSummary): Promise<void> {
    this.summaries.push(summary);
  }

  async recordReleaseCheck(_release: string, checkRunId: number) {
    this.checkRuns.push(checkRunId);
  }

  async releaseOrder(): Promise<ReleaseOrder> {
    this.asked += 1;
    return this.order;
  }
}

export interface PlanShape {
  level?: Level;
  environments?: PlanEnvironment[];
  targets?: Record<string, Partial<PlanTarget> & { kind: string }>;
  announced?: boolean;
  tag?: string;
  /** Release units after the first, `intentional`, whose tag is `tag`. */
  units?: ReleaseUnit[];
  hooks?: Record<string, Partial<PlanHook>>;
}

const consumerPath = (kind: string): Record<string, unknown> => {
  if (kind === "github-release") return {};
  if (kind === "homebrew" || kind === "scoop" || kind === "winget")
    return { repository: "wyrd-company/homebrew-tap", path: "Formula/x.rb" };
  return { registry: "https://registry.npmjs.org", packages: ["intentional"] };
};

/** A release plan with the workflows and gates its shape calls for. */
export const planFor = (shape: PlanShape = {}): Plan => {
  const level = shape.level ?? "tracked";
  const environments = shape.environments ?? [];
  const targets: Record<string, PlanTarget> = {};
  for (const [name, target] of Object.entries(shape.targets ?? {})) {
    targets[name] = {
      release_unit: "intentional",
      follows: [],
      consumer_path: consumerPath(target.kind),
      ...target,
    };
  }
  const workflows: Record<string, string> = { built: "release.yml" };
  for (const environment of environments) {
    if (environment.kind === "staging") {
      workflows[`staged:${environment.name}`] = "stage.yml";
    } else {
      workflows[`deployed:${environment.name}`] = "deploy.yml";
    }
    workflows[`smoked:${environment.name}`] = "smoke.yml";
  }
  for (const name of Object.keys(targets)) {
    workflows[`smoked:${name}`] = "smoke.yml";
    workflows[`published:${name}`] = "publish.yml";
  }
  const hooks: Record<string, PlanHook> = {};
  for (const [name, hook] of Object.entries(shape.hooks ?? {})) {
    hooks[name] = { release_unit: "intentional", follows: [], ...hook };
    workflows[`ran:${name}`] = `run-${name}.yml`;
  }
  if (shape.announced) workflows.announced = "announce.yml";
  const tag = shape.tag ?? "0.6.0";
  return {
    level,
    units: [
      { id: "intentional", version: tag.replace(/^v/, ""), tag },
      ...(shape.units ?? []),
    ],
    targets,
    environments,
    ...(shape.hooks ? { hooks } : {}),
    gates: [
      "all-smoked",
      "release-order",
      ...(Object.keys(targets).length > 0
        ? (["publish-verification"] as const)
        : []),
      "release-complete",
    ],
    workflows,
  };
};

const sha = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export class World {
  clock = Date.parse("2026-12-05T12:00:00Z");
  queue: Queued[] = [];
  received: { envelope: Envelope; receipt: Receipt }[] = [];
  github: FakeGitHub;
  targets = new FakePublishTargets();
  index = new FakeReleaseIndex();
  store: MemoryStore;
  saga: Saga;
  plan: Plan;
  releaseId: string;
  repositoryId: number;
  repositoryOwnerId: number;
  /** Called with every message the saga sends, to check it. */
  check?: (message: Envelope) => void;

  /**
   * `options` can name another repository, a release index port to use in
   * place of the fake one, such as the Worker's own, and another GitHub fake.
   */
  constructor(
    shape: PlanShape = {},
    options: {
      repositoryId?: number;
      repositoryOwnerId?: number;
      releaseIndex?: ReleaseIndex;
      github?: FakeGitHub;
    } = {},
  ) {
    this.github = options.github ?? new FakeGitHub();
    this.plan = planFor(shape);
    this.repositoryId = options.repositoryId ?? REPOSITORY_ID;
    this.repositoryOwnerId = options.repositoryOwnerId ?? OWNER_ID;
    this.releaseId = `${this.repositoryId}/${this.plan.units[0].tag}`;
    this.store = new MemoryStore((message) => {
      this.check?.(message.body);
      this.queue.push({
        body: message.body,
        dueAt: this.clock + (message.delaySeconds ?? 0) * 1000,
      });
    });
    this.saga = new Saga(this.store, {
      github: this.github,
      publishTargets: this.targets,
      releaseIndex: options.releaseIndex ?? this.index,
      now: () => new Date(this.clock),
    });
  }

  get level(): Level {
    return this.plan.level;
  }

  async send(envelope: Envelope): Promise<Receipt> {
    const receipt = await this.saga.receive(structuredClone(envelope));
    this.received.push({ envelope, receipt });
    return receipt;
  }

  /** Delivers every due message, and what they send, until none is due. */
  async deliver(): Promise<Receipt[]> {
    const receipts: Receipt[] = [];
    for (;;) {
      const due = this.queue
        .filter((message) => message.dueAt <= this.clock)
        .sort((a, b) => a.dueAt - b.dueAt);
      const next = due[0];
      if (!next) return receipts;
      // A saga that keeps sending messages due at once never settles: fail
      // instead of delivering them for ever.
      if (receipts.length >= MAX_DELIVERIES)
        throw new Error(
          `more than ${MAX_DELIVERIES} messages came due at once; the last was ${next.body.id}`,
        );
      this.queue.splice(this.queue.indexOf(next), 1);
      receipts.push(await this.send(next.body));
    }
  }

  /** Moves the clock on and delivers what became due. */
  async wait(seconds: number): Promise<Receipt[]> {
    this.clock += seconds * 1000;
    return this.deliver();
  }

  /** The delays of the reminders waiting on the queue, by what they name. */
  reminders(): { subject: string; delaySeconds: number }[] {
    return this.queue
      .filter((message) => message.body.type === "Reminder")
      .map((message) => {
        const body = message.body as Envelope & {
          body: { target?: string; gate?: string };
        };
        return {
          subject: body.step ?? body.body.target ?? body.body.gate ?? "",
          delaySeconds: Math.round((message.dueAt - this.clock) / 1000),
        };
      });
  }

  async state(): Promise<SagaState> {
    const state = await this.store.load();
    if (!state) throw new Error("the saga has no state");
    return state;
  }

  async step(name: string): Promise<StepRecord> {
    const step = (await this.state()).steps[name];
    if (!step) throw new Error(`the saga has no step ${name}`);
    return step;
  }

  async status(): Promise<ReleaseStatus> {
    const status = await this.saga.status();
    if (!status) throw new Error("the saga has no status");
    return status;
  }

  // Messages.

  envelope(
    fields: Pick<Envelope, "id" | "type" | "kind" | "body"> & Partial<Envelope>,
  ): Envelope {
    return {
      repository_id: this.repositoryId,
      repository_owner_id: this.repositoryOwnerId,
      release_id: this.releaseId,
      occurred_at: new Date(this.clock).toISOString(),
      ...fields,
    } as Envelope;
  }

  fromWorkflow(
    type: "ReleaseStarted" | "StepSucceeded" | "StepFailed",
    runId: number,
    attempt: number,
    workflow: string,
    fields: { step?: string; body: object },
  ): Envelope {
    const tag = this.plan.units[0].tag;
    const ref =
      type === "ReleaseStarted" ? "refs/heads/main" : `refs/tags/${tag}`;
    return this.envelope({
      id: `${runId}:${attempt}:${type}`,
      kind: "event",
      type,
      ...(fields.step ? { step: fields.step } : {}),
      provenance: {
        workflow_ref: `wyrd-company/intentional/.github/workflows/${workflow}@${ref}`,
        ref,
        sha,
        run_id: String(runId),
        run_attempt: String(attempt),
        actor: "boblangley",
      },
      body: fields.body,
    } as Envelope);
  }

  releaseStarted(runId = 4001): Envelope {
    return this.fromWorkflow("ReleaseStarted", runId, 1, "version.yml", {
      body: { plan: this.plan },
    });
  }

  /** The result `built` reports: one staged file for each publish target. */
  buildResult(): Record<string, unknown> {
    const targets: Record<string, unknown> = {};
    for (const name of Object.keys(this.plan.targets)) {
      targets[name] = {
        files: [{ name: `${name}.tgz`, sha256: "a".repeat(64) }],
      };
    }
    return { targets };
  }

  succeeded(
    step: string,
    runId: number,
    attempt = 1,
    result: Record<string, unknown> = step === "built"
      ? this.buildResult()
      : {},
  ): Envelope {
    return this.fromWorkflow(
      "StepSucceeded",
      runId,
      attempt,
      this.plan.workflows[step] ?? "release.yml",
      { step, body: { result } },
    );
  }

  failed(
    step: string,
    runId: number,
    jobResult: JobResult = "failure",
    attempt = 1,
  ): Envelope {
    return this.fromWorkflow(
      "StepFailed",
      runId,
      attempt,
      this.plan.workflows[step] ?? "release.yml",
      { step, body: { result: { job_result: jobResult } } },
    );
  }

  press(
    type: "RetryRequested" | "ReleaseAbandoned",
    delivery: string,
  ): Envelope {
    return this.envelope({
      id: delivery,
      kind: "event",
      type,
      provenance: { sender: { login: "boblangley", id: 12345 } },
      body: {},
    } as Envelope);
  }

  superseded(by: string): Envelope {
    return this.envelope({
      id: `${this.releaseId}:ReleaseSuperseded`,
      kind: "event",
      type: "ReleaseSuperseded",
      body: { superseded_by: by },
    } as Envelope);
  }

  // Runs.

  /** The run the step's latest dispatch started. */
  async dispatchedRun(step: string): Promise<number> {
    const runId = (await this.step(step)).dispatch?.runId;
    if (runId === undefined) throw new Error(`${step} has no dispatched run`);
    return runId;
  }

  async verify({
    step,
    runId,
    attempt,
  }: {
    step: string;
    runId: number;
    attempt?: number;
  }) {
    const record = (await this.state())?.steps[step]?.runs.find(
      ({ id }) => id === runId,
    );
    return this.saga.verify({
      step,
      runId,
      attempt: attempt ?? record?.authorizedAttempts?.at(-1) ?? 1,
      workflow: this.plan.workflows[step],
    });
  }

  /**
   * Plays the step's dispatched run to success: at the Tracked level and
   * above it checks its dispatch first, then it reports.
   */
  async complete(step: string, result?: Record<string, unknown>) {
    const runId = await this.dispatchedRun(step);
    if (this.level !== "versioned") {
      const answer = await this.verify({ step, runId });
      if (answer.answer !== "run")
        throw new Error(`${step}: ${JSON.stringify(answer)}`);
    }
    this.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "success",
      report: "success",
    });
    await this.send(this.succeeded(step, runId, 1, result));
    await this.deliver();
  }

  /** Completes each step in turn. */
  async completeAll(...steps: string[]) {
    for (const step of steps) await this.complete(step);
  }
}
