// The messages the release saga reads and sends, as the release messages
// specification defines them (docs/specifications/release-messages.yml and
// its schema). The ingress and webhook Workers validate what they accept
// against the schema; the saga reads envelopes from its own queue and checks
// only the members it relies on.
//
// The envelope's common members and its provenance come from the Workers'
// envelope (src/messages/envelope.ts); this module adds each message type's
// body. The import is type-only, so the saga loads no Worker code.

import type {
  EventEnvelope,
  WebhookProvenance,
  WorkflowProvenance,
} from "../messages/envelope.ts";

export type { WebhookProvenance, WorkflowProvenance };

export type Level = "versioned" | "tracked" | "proven" | "gated";

export type GateName =
  | "all-smoked"
  | "approval"
  | "release-order"
  | "publish-verification"
  | "release-complete";

export interface ReleaseUnit {
  id: string;
  version: string;
  tag: string;
}

export interface PlanTarget {
  kind: string;
  release_unit: string;
  follows: string[];
  consumer_path: Record<string, unknown>;
}

/**
 * A release hook: a workflow of the repository's own that runs as the step
 * `ran:<hook>` in each release that carries its release unit, at that unit's
 * version tag, behind the publish targets it follows.
 */
export interface PlanHook {
  release_unit: string;
  follows: string[];
}

export interface PlanEnvironment {
  name: string;
  kind: "staging" | "production";
}

export interface Plan {
  level: Level;
  units: ReleaseUnit[];
  targets: Record<string, PlanTarget>;
  environments: PlanEnvironment[];
  /** The release hooks, keyed by name; a plan from an earlier template has none. */
  hooks?: Record<string, PlanHook>;
  gates: GateName[];
  approval?: "release-check" | "environment-reviewers";
  workflows: Record<string, string>;
}

export interface StagedFile {
  name: string;
  sha256: string;
}

export interface CandidateImage {
  reference: string;
  digest: string;
}

export interface StagedTarget {
  files?: StagedFile[];
  images?: CandidateImage[];
}

/** The result of `built`: what the build staged for each publish target. */
export interface BuildResult {
  targets: Record<string, StagedTarget>;
  [member: string]: unknown;
}

export type JobResult = "failure" | "cancelled" | "skipped";

/**
 * An envelope of one message type: the members every envelope carries, with
 * the type's kind, body and provenance. Messages the service makes itself
 * carry no provenance.
 */
type Message<
  Kind extends "event" | "command",
  Type extends string,
  Body,
> = Omit<EventEnvelope, "kind" | "type" | "provenance" | "body"> & {
  kind: Kind;
  type: Type;
  provenance?: WorkflowProvenance | WebhookProvenance;
  body: Body;
};

export type ReleaseStarted = Message<"event", "ReleaseStarted", { plan: Plan }>;

export type StepSucceeded = Message<
  "event",
  "StepSucceeded",
  { result: Record<string, unknown> }
> & { step: string; provenance: WorkflowProvenance };

export type StepFailed = Message<
  "event",
  "StepFailed",
  { result: { job_result: JobResult } }
> & { step: string; provenance: WorkflowProvenance };

export type ReleaseApproved = Message<"event", "ReleaseApproved", object>;

export type ReleaseAbandoned = Message<"event", "ReleaseAbandoned", object>;

export type RetryRequested = Message<"event", "RetryRequested", object>;

export type Reminder = Message<
  "event",
  "Reminder",
  { target?: string; gate?: "release-order" }
>;

export type ReleaseSuperseded = Message<
  "event",
  "ReleaseSuperseded",
  { superseded_by: string }
>;

export interface DispatchInputs {
  release: string;
  step: string;
}

export type DispatchStep = Message<
  "command",
  "DispatchStep",
  { workflow: string; ref: string; inputs: DispatchInputs }
> & { step: string };

export type RerunStep = Message<"command", "RerunStep", { run_id: number }> & {
  step: string;
};

export type Envelope =
  | ReleaseStarted
  | StepSucceeded
  | StepFailed
  | ReleaseApproved
  | ReleaseAbandoned
  | RetryRequested
  | Reminder
  | ReleaseSuperseded
  | DispatchStep
  | RerunStep;

export type MessageType = Envelope["type"];

const messageTypes: ReadonlySet<string> = new Set<MessageType>([
  "ReleaseStarted",
  "StepSucceeded",
  "StepFailed",
  "ReleaseApproved",
  "ReleaseAbandoned",
  "RetryRequested",
  "Reminder",
  "ReleaseSuperseded",
  "DispatchStep",
  "RerunStep",
]);

const releaseIdPattern = /^[1-9][0-9]*\/[^:]+$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Returns the value as an envelope when it has the members every envelope
 * carries, and a reason otherwise. It does not validate a message's body
 * against the schema; the Worker that verified the message did.
 */
export const readEnvelope = (
  value: unknown,
): { envelope: Envelope } | { refused: string } => {
  if (!isObject(value)) return { refused: "the message is not an object" };
  const { id, kind, type, repository_id, release_id, occurred_at, body } =
    value;
  if (typeof id !== "string" || id.length === 0)
    return { refused: "the message has no id" };
  if (kind !== "event" && kind !== "command")
    return { refused: `message ${id} has no kind` };
  if (typeof type !== "string" || !messageTypes.has(type))
    return { refused: `message ${id} has an unknown type` };
  if (typeof repository_id !== "number" || repository_id < 1)
    return { refused: `message ${id} has no repository_id` };
  if (typeof release_id !== "string" || !releaseIdPattern.test(release_id))
    return { refused: `message ${id} has no release_id` };
  if (!release_id.startsWith(`${repository_id}/`))
    return {
      refused: `message ${id} names a release of another repository`,
    };
  if (typeof occurred_at !== "string")
    return { refused: `message ${id} has no occurred_at` };
  if (!isObject(body)) return { refused: `message ${id} has no body` };
  return { envelope: value as unknown as Envelope };
};

/** The run that sent an event from a workflow, from its provenance. */
export const workflowRun = (
  envelope: Envelope,
): { runId: number; attempt: number } | undefined => {
  const provenance = envelope.provenance;
  if (!provenance || !("run_id" in provenance)) return undefined;
  const runId = Number(provenance.run_id);
  const attempt = Number(provenance.run_attempt);
  if (!Number.isSafeInteger(runId) || !Number.isSafeInteger(attempt))
    return undefined;
  return { runId, attempt };
};

/** Who sent an event: the user who pressed a button, or the run's actor. */
export const sender = (envelope: Envelope): string | undefined => {
  const provenance = envelope.provenance;
  if (!provenance) return undefined;
  return "sender" in provenance ? provenance.sender.login : provenance.actor;
};
