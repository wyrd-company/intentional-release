import type { ReleaseEventQueue } from "../state/release-event-queue.ts";

export interface WorkflowProvenance {
  workflow_ref: string;
  ref: string;
  sha: string;
  run_id: string;
  run_attempt: string;
  actor: string;
}

export interface WebhookProvenance {
  sender: { login: string; id: number };
}

interface EventFields {
  id: string;
  type: string;
  repository_id: number;
  repository_owner_id: number;
  release_id: string;
  step?: string;
  provenance: WorkflowProvenance | WebhookProvenance;
  body: Record<string, unknown>;
}

export interface EventEnvelope extends EventFields {
  kind: "event";
  occurred_at: string;
}

export type EventQueue = DurableObjectNamespace<ReleaseEventQueue>;

export async function enqueueEvent(
  queue: EventQueue,
  event: EventFields,
): Promise<void> {
  await queue.getByName(String(event.repository_id)).enqueue({
    ...event,
    kind: "event",
    occurred_at: new Date().toISOString(),
  });
}
