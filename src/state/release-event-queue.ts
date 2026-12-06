import { DurableObject } from "cloudflare:workers";
import type { EventEnvelope } from "../messages/envelope.ts";

interface Env {
  RELEASE_MESSAGES: Queue<EventEnvelope>;
}

export class ReleaseEventQueue extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS enqueued_events (id TEXT PRIMARY KEY)",
    );
  }

  async enqueue(event: EventEnvelope): Promise<void> {
    const pending = this.inFlight.get(event.id);
    if (pending) return pending;

    const enqueued = this.sql
      .exec("SELECT id FROM enqueued_events WHERE id = ?", event.id)
      .toArray();
    if (enqueued.length) return;

    const send = this.send(event);
    this.inFlight.set(event.id, send);
    try {
      await send;
    } finally {
      this.inFlight.delete(event.id);
    }
  }

  private async send(event: EventEnvelope): Promise<void> {
    await this.env.RELEASE_MESSAGES.send(event);
    // A failed send leaves the event retryable. If the object stops after the
    // queue accepts it, the saga still deduplicates by the same event ID.
    this.sql.exec("INSERT INTO enqueued_events (id) VALUES (?)", event.id);
  }
}
