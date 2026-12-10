// A release's status, as the saga answers it to whatever shows it, and as
// the release check shows it (`release-status` in
// docs/technical-designs/release-orchestration.yml).

import type { GateName, Level } from "./messages.ts";
import { type PlanRules, planRules } from "./plan.ts";
import { retryAction } from "./retry.ts";
import type {
  FailureCause,
  GateState,
  ReleaseState,
  SagaState,
  StepState,
} from "./state.ts";

export interface StepStatus {
  step: string;
  state: StepState;
  attempts: number;
  /** The step's run, or the run its latest dispatch started. */
  runId?: number;
  cause?: string;
  changedAt: string;
}

export interface GateStatus {
  gate: GateName;
  /** For `publish-verification`, the target it verifies. */
  target?: string;
  state: GateState;
  cause?: string;
  waitsFor?: string;
}

/**
 * `in_progress` while the release moves; `failure` while it holds at a
 * failed step or a refused gate; `success` once it completed; `neutral`
 * once it was abandoned or superseded.
 */
export type Conclusion = "in_progress" | "failure" | "success" | "neutral";

export interface ReleaseStatus {
  releaseId: string;
  repositoryId: number;
  tag: string;
  level: Level;
  state: ReleaseState;
  conclusion: Conclusion;
  /** The buttons the release check offers. */
  actions: ("retry" | "abandon")[];
  steps: StepStatus[];
  gates: GateStatus[];
  endedBy?: string;
  supersededBy?: string;
}

export const describeCause = (cause: FailureCause): string => {
  switch (cause.kind) {
    case "job":
      return `the working job ended ${cause.jobResult}`;
    case "never-started":
      return "GitHub did not start the run";
    case "no-work":
      return "no job of the hook's workflow ran in the run's latest attempt";
    case "report-lost":
      return cause.rerunnable === false
        ? "the build's report did not arrive, and GitHub has no failed report job to re-run"
        : "the build's report did not arrive";
    case "workflow-not-found":
      return `GitHub found no such workflow on the default branch: ${cause.message}`;
    case "dispatch-refused":
      return `GitHub refused the dispatch: ${cause.message}`;
    case "dispatch-unconfirmed":
      return cause.retryable
        ? cause.message
        : `GitHub did not confirm the dispatch (${cause.message}); look for the step's run in GitHub, or run the step's workflow by hand for the release`;
  }
  // Older stored failures can outlive the code that produced them.
  return "the step failed";
};

/** Whether the release holds for a person: a failed step or a refused gate. */
export const isHeld = (state: SagaState): boolean =>
  Object.values(state.steps).some((step) => step.state === "failed") ||
  Object.values(state.gates).some((gate) => gate?.state === "refused");

/** Whether Retry would retry at least one failed step. */
export const isRetryable = (state: SagaState, now: Date): boolean =>
  Object.values(state.steps).some((step) => retryAction(step, now) !== "leave");

export const releaseStatus = (
  state: SagaState,
  now: Date,
  rules: PlanRules = planRules(state.plan),
): ReleaseStatus => {
  let conclusion: Conclusion;
  let actions: ReleaseStatus["actions"] = [];
  if (state.state === "completed") conclusion = "success";
  else if (state.state !== "open") conclusion = "neutral";
  else if (isHeld(state)) {
    conclusion = "failure";
    actions = isRetryable(state, now) ? ["retry", "abandon"] : ["abandon"];
  } else conclusion = "in_progress";

  const steps = rules.steps.map((name): StepStatus => {
    const step = state.steps[name];
    const runId = step.run ?? step.dispatch?.runId;
    return {
      step: name,
      state: step.state,
      attempts: step.attempts,
      ...(runId === undefined ? {} : { runId }),
      ...(step.rerunUnconfirmed
        ? {
            cause:
              "GitHub did not confirm which attempt Retry started. You can press Retry again.",
          }
        : step.cause && { cause: describeCause(step.cause) }),
      changedAt: step.changedAt,
    };
  });

  const gates = rules.gates.map((key): GateStatus => {
    const gate = state.gates[key];
    const [name, target] = key.startsWith("publish-verification:")
      ? ([
          "publish-verification",
          key.slice("publish-verification:".length),
        ] as const)
      : ([key as GateName, undefined] as const);
    return {
      gate: name,
      ...(target === undefined ? {} : { target }),
      state: gate?.state ?? "waiting",
      ...(gate?.cause ? { cause: gate.cause } : {}),
      ...(gate?.waitsFor ? { waitsFor: gate.waitsFor } : {}),
    };
  });

  return {
    releaseId: state.releaseId,
    repositoryId: state.repositoryId,
    tag: state.tag,
    level: state.plan.level,
    state: state.state,
    conclusion,
    actions,
    steps,
    gates,
    ...(state.ended?.by ? { endedBy: state.ended.by } : {}),
    ...(state.ended?.supersededBy
      ? { supersededBy: state.ended.supersededBy }
      : {}),
  };
};
