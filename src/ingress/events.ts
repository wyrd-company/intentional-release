import { isEvent } from "../../.wrangler/release-message-validators.cjs";
import { readJson } from "./body.ts";

interface ReleasePlan {
  units: { id: string; version: string; tag: string }[];
  targets: Record<
    string,
    {
      kind: string;
      release_unit: string;
      follows: string[];
      consumer_path: { tag?: string };
    }
  >;
  environments: { name: string; kind: "staging" | "production" }[];
  hooks?: Record<string, { release_unit: string; follows: string[] }>;
  gates: string[];
  approval?: "release-check" | "environment-reviewers";
  workflows: Record<string, string>;
}

interface ReleaseStarted {
  type: "ReleaseStarted";
  release: string;
  body: { plan: ReleasePlan };
}

type WorkflowEvent =
  | ReleaseStarted
  | {
      type:
        | "StepSucceeded"
        | "StepFailed"
        | "ReleaseApproved"
        | "ReleaseAbandoned";
      release: string;
      step?: string;
      body: Record<string, unknown>;
    };

function validPlan(event: ReleaseStarted): boolean {
  const { units, targets, environments, hooks, gates, approval, workflows } =
    event.body.plan;
  const unitIds = new Set(units.map(({ id }) => id));
  if (unitIds.size !== units.length || units[0].tag !== event.release) {
    return false;
  }

  const targetNames = Object.keys(targets);
  const names = new Set(targetNames);
  const steps = new Set(["built"]);
  for (const { name, kind } of environments) {
    if (names.has(name)) {
      return false;
    }
    names.add(name);
    steps.add(`smoked:${name}`);
    steps.add(kind === "staging" ? `staged:${name}` : `deployed:${name}`);
  }

  if (gates.includes("publish-verification") !== targetNames.length > 0) {
    return false;
  }

  const dependants = new Map(targetNames.map((name) => [name, [] as string[]]));
  const pending = new Map<string, number>();
  const ready: string[] = [];
  for (const [name, target] of Object.entries(targets)) {
    steps.add(`published:${name}`);
    steps.add(`smoked:${name}`);
    if (!unitIds.has(target.release_unit)) {
      return false;
    }
    if (target.kind === "github-action-major-tag") {
      const unit = units.find(({ id }) => id === target.release_unit);
      if (!unit) return false;
      const [core] = unit.version.split("+");
      const position = unit.tag.lastIndexOf(unit.version);
      if (
        core.includes("-") ||
        position < 0 ||
        target.consumer_path.tag !==
          unit.tag.slice(0, position) + unit.version.split(".")[0]
      ) {
        return false;
      }
    }
    pending.set(name, target.follows.length);
    if (target.follows.length === 0) {
      ready.push(name);
    }
    for (const predecessor of target.follows) {
      const list = dependants.get(predecessor);
      if (!list) {
        return false;
      }
      list.push(name);
    }
  }

  // Every target must become ready after visiting its predecessors.
  for (let index = 0; index < ready.length; index += 1) {
    for (const name of dependants.get(ready[index]) ?? []) {
      const remaining = (pending.get(name) ?? 0) - 1;
      pending.set(name, remaining);
      if (remaining === 0) {
        ready.push(name);
      }
    }
  }
  if (ready.length !== targetNames.length) {
    return false;
  }

  // Each release hook runs as `ran:<hook>` in a release of its release unit,
  // behind publish targets of the plan.
  for (const [name, hook] of Object.entries(hooks ?? {})) {
    if (
      !unitIds.has(hook.release_unit) ||
      !hook.follows.every((followed) => dependants.has(followed))
    ) {
      return false;
    }
    steps.add(`ran:${name}`);
  }

  if (approval === "environment-reviewers") {
    steps.add("approved");
  }
  const plannedSteps = Object.keys(workflows).filter(
    (step) => step !== "announced",
  );
  return (
    plannedSteps.length === steps.size &&
    plannedSteps.every((step) => steps.has(step))
  );
}

export async function readEvent(
  request: Request,
): Promise<WorkflowEvent | undefined> {
  const body = await readJson(request);
  if (!isEvent(body)) {
    return undefined;
  }
  const event = body as WorkflowEvent;
  return event.type !== "ReleaseStarted" || validPlan(event)
    ? event
    : undefined;
}
