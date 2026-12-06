import type { Outbound } from "../saga/saga.ts";

/** How long to wait before sending again what could not be sent. */
export const RESEND_AFTER_MS = 5 * 60 * 1000;
/** The most messages the queue takes in one batch. */
const SEND_BATCH = 100;

/**
 * The messages a Durable Object has still to send to the `release-messages`
 * queue, kept in its SQLite storage. `add` writes them in the caller's
 * transaction, beside the state that made them; `flush` sends them in order,
 * and forgets each batch once the queue has taken it. What cannot be sent
 * stays for a later flush.
 */
export class Outbox {
  #storage: DurableObjectStorage;
  #queue: Queue<unknown>;

  constructor(storage: DurableObjectStorage, queue: Queue<unknown>) {
    this.#storage = storage;
    this.#queue = queue;
    storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT NOT NULL)",
    );
  }

  add(messages: Outbound[]): void {
    for (const message of messages)
      this.#storage.sql.exec(
        "INSERT INTO outbox (message) VALUES (?)",
        JSON.stringify(message),
      );
  }

  /** Sends what the outbox holds; returns false if some could not be sent. */
  async flush(): Promise<boolean> {
    const pending = this.#storage.sql
      .exec<{ seq: number; message: string }>(
        "SELECT seq, message FROM outbox ORDER BY seq",
      )
      .toArray();
    for (let start = 0; start < pending.length; start += SEND_BATCH) {
      const batch = pending.slice(start, start + SEND_BATCH);
      try {
        await this.#queue.sendBatch(
          batch.map(({ message }) => {
            const { body, delaySeconds } = JSON.parse(message) as Outbound;
            return delaySeconds ? { body, delaySeconds } : { body };
          }),
        );
      } catch (error) {
        console.error(`release-messages: could not send: ${error}`);
        return false;
      }
      this.#storage.sql.exec(
        "DELETE FROM outbox WHERE seq <= ?",
        batch[batch.length - 1].seq,
      );
    }
    return true;
  }
}
