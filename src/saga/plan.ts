// What the release plan says about each step: the steps it follows and the
// gates that hold it, as `next-step-rule` and `gates` in
// docs/technical-designs/release-orchestration.yml describe.

import type { Plan, PlanEnvironment } from "./messages.ts";

/**
 * A gate of one release. `publish-verification` is one gate per publish
 * target, written `publish-verification:<target>`.
 */
export type GateKey =
  | "all-smoked"
  | "approval"
  | "release-order"
  | "release-complete"
  | `publish-verification:${string}`;

export const publishVerification = (
  target: string,
): `publish-verification:${string}` => `publish-verification:${target}`;

export interface StepRule {
  /** The steps that must have succeeded before this step is dispatched. */
  after: string[];
  /** The gates that must be open before this step is dispatched. */
  gates: GateKey[];
}

export interface PlanRules {
  /** The expected steps, in the order the plan names them. */
  steps: string[];
  rules: Map<string, StepRule>;
  gates: GateKey[];
  /** The steps `all-smoked` waits for: the build, staging and smoke tests. */
  allSmoked: string[];
  /**
   * The steps `release-complete` waits for, besides publish verification:
   * each production deployment and its smoke test, and each release hook.
   */
  production: string[];
  /** The publish targets, each verified through its consumer path. */
  targets: string[];
}

const environmentsOf = (plan: Plan, kind: PlanEnvironment["kind"]): string[] =>
  plan.environments
    .filter((environment) => environment.kind === kind)
    .map((environment) => environment.name);

/** The step before `index` in a chain of environments, if there is one. */
const previousSmokeTest = (chain: string[], index: number): string[] =>
  index > 0 ? [`smoked:${chain[index - 1]}`] : [];

/**
 * Derives each expected step's predecessors and gates from the plan. The
 * plan's `workflows` names every step the release has. Environments of each
 * kind follow their chain order: an environment is deployed once the one
 * before it has passed its smoke test.
 */
export const planRules = (plan: Plan): PlanRules => {
  const staging = environmentsOf(plan, "staging");
  const production = environmentsOf(plan, "production");
  const targets = Object.keys(plan.targets);
  const gated = plan.level === "gated";
  const promotionGates: GateKey[] = gated
    ? ["all-smoked", "approval", "release-order"]
    : ["all-smoked", "release-order"];

  const rules = new Map<string, StepRule>();
  const rule = (step: string, after: string[], gates: GateKey[] = []) => {
    rules.set(step, { after, gates });
  };

  rule("built", []);
  staging.forEach((environment, index) => {
    rule(`staged:${environment}`, [
      "built",
      ...previousSmokeTest(staging, index),
    ]);
    rule(`smoked:${environment}`, [`staged:${environment}`]);
  });
  for (const target of targets) {
    rule(`smoked:${target}`, ["built"]);
    rule(
      `published:${target}`,
      [],
      [
        ...promotionGates,
        ...plan.targets[target].follows.map((followed) =>
          publishVerification(followed),
        ),
      ],
    );
  }
  production.forEach((environment, index) => {
    rule(
      `deployed:${environment}`,
      previousSmokeTest(production, index),
      promotionGates,
    );
    rule(`smoked:${environment}`, [`deployed:${environment}`]);
  });
  // A release hook is a production step behind the same gates as a publish
  // step, and the verification of each target it follows that the plan has
  // (`release-hooks` in release-workflow-templates.yml). A hook whose release
  // unit the plan does not have gets no step; the ingress refuses such a plan.
  const hooks = Object.entries(plan.hooks ?? {}).filter(([, hook]) =>
    plan.units.some((unit) => unit.id === hook.release_unit),
  );
  for (const [hook, { follows }] of hooks) {
    rule(
      `ran:${hook}`,
      [],
      [
        ...promotionGates,
        ...follows
          .filter((followed) => Object.hasOwn(plan.targets, followed))
          .map((followed) => publishVerification(followed)),
      ],
    );
  }
  // `approved` (Gated level) is not in this slice: a Gated release waits at
  // its `approval` gate, and approve.yml is not dispatched.
  rule("announced", [], ["release-complete"]);

  const steps = Object.keys(plan.workflows).filter((step) => rules.has(step));
  for (const step of [...rules.keys()]) {
    if (!steps.includes(step)) rules.delete(step);
  }
  for (const stepRule of rules.values()) {
    stepRule.after = stepRule.after.filter((step) => rules.has(step));
  }

  // The build is what every smoke test tests, so `all-smoked` waits for it
  // even when the plan has no staging environment or publish target.
  const allSmoked = [
    "built",
    ...staging.flatMap((environment) => [
      `staged:${environment}`,
      `smoked:${environment}`,
    ]),
    ...targets.map((target) => `smoked:${target}`),
  ].filter((step) => rules.has(step));
  const productionSteps = [
    ...production.flatMap((environment) => [
      `deployed:${environment}`,
      `smoked:${environment}`,
    ]),
    ...hooks.map(([hook]) => `ran:${hook}`),
  ].filter((step) => rules.has(step));

  const gates: GateKey[] = [
    "all-smoked",
    ...(gated ? (["approval"] as const) : []),
    "release-order",
    ...targets.map((target) => publishVerification(target)),
    "release-complete",
  ];

  return {
    steps,
    rules,
    gates,
    allSmoked,
    production: productionSteps,
    targets,
  };
};

/**
 * A release run is the run of a production deployment, a publish step or a
 * release hook, the steps that can put a version out.
 */
export const isReleaseRunStep = (step: string): boolean =>
  step.startsWith("deployed:") ||
  step.startsWith("published:") ||
  isHookStep(step);

/**
 * Whether the step runs a release hook, `ran:<hook>`, which settles only as
 * `hook-settlement` in release-orchestration.yml describes.
 */
export const isHookStep = (step: string): boolean => step.startsWith("ran:");

/**
 * The tag the saga dispatches the step at: for `ran:<hook>` the version tag
 * of the hook's release unit, and for any other step the release's version
 * tag, the tag of the plan's first release unit (`dispatching`).
 */
export const dispatchTag = (plan: Plan, step: string): string => {
  const hook = isHookStep(step)
    ? plan.hooks?.[step.slice("ran:".length)]
    : undefined;
  const unit = hook
    ? plan.units.find((each) => each.id === hook.release_unit)
    : undefined;
  return (unit ?? plan.units[0]).tag;
};

/** The publish target a `published:<target>` step publishes to. */
export const publishedTarget = (step: string): string | undefined =>
  step.startsWith("published:") ? step.slice("published:".length) : undefined;
