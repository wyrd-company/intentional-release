import { DurableObject } from "cloudflare:workers";
import {
  type Outbound,
  type Receipt,
  Saga,
  type SagaStore,
  type VerificationAnswer,
} from "../saga/saga.ts";
import type { SagaState } from "../saga/state.ts";
import type { ReleaseStatus } from "../saga/status.ts";
import { Outbox, RESEND_AFTER_MS } from "./outbox.ts";
import { type SagaEnv, sagaPorts } from "./ports.ts";

interface Env extends SagaEnv {
  RELEASE_MESSAGES: Queue<unknown>;
}

export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/**
 * Dispatch verification's answer to a run, or its refusal of a run whose
 * workflow may not do the step.
 */
export type Verification =
  | VerificationAnswer
  | { refused: "workflow-not-allowed"; detail: string };

/**
 * Keeps a saga's state, the keys of the messages it applied and the messages
 * it has still to send in the Durable Object's SQLite storage. A save writes
 * all three in one transaction; the saga sends the messages with `flush`
 * once it may, and they stay in the outbox until then, or until a later
 * turn or the alarm sends them when sending fails.
 */
class DurableSagaStore implements SagaStore {
  #storage: DurableObjectStorage;
  #outbox: Outbox;

  constructor(storage: DurableObjectStorage, queue: Queue<unknown>) {
    this.#storage = storage;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS saga (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS applied (id TEXT PRIMARY KEY, at TEXT NOT NULL);
    `);
    this.#outbox = new Outbox(storage, queue);
  }

  async load(): Promise<SagaState | undefined> {
    const [row] = this.#storage.sql
      .exec<{ state: string }>("SELECT state FROM saga WHERE id = 1")
      .toArray();
    return row && JSON.parse(row.state);
  }

  async isApplied(id: string): Promise<boolean> {
    return (
      this.#storage.sql.exec("SELECT 1 FROM applied WHERE id = ?", id).toArray()
        .length > 0
    );
  }

  async save(
    state: SagaState,
    effects: { applied?: string; outbox?: Outbound[] } = {},
  ): Promise<void> {
    const outbox = effects.outbox ?? [];
    const sql = this.#storage.sql;
    this.#storage.transactionSync(() => {
      sql.exec(
        "INSERT INTO saga (id, state) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET state = excluded.state",
        JSON.stringify(state),
      );
      if (effects.applied !== undefined)
        sql.exec(
          "INSERT OR IGNORE INTO applied (id, at) VALUES (?, ?)",
          effects.applied,
          new Date().toISOString(),
        );
      this.#outbox.add(outbox);
    });
  }

  /** Sends what the outbox holds; returns false if some could not be sent. */
  flush(): Promise<boolean> {
    return this.#outbox.flush();
  }
}

/**
 * One release's saga, named by its release id. It applies one message at a
 * time: a call waits until the one before it, including its calls to
 * GitHub, has finished.
 */
export class ReleaseSaga extends DurableObject<Env> {
  #store = new DurableSagaStore(this.ctx.storage, this.env.RELEASE_MESSAGES);
  #saga = new Saga(this.#store, sagaPorts(this.env));
  #turns: Promise<unknown> = Promise.resolve();

  #serially<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.#turns.then(work, work);
    this.#turns = turn.catch(() => undefined);
    return turn;
  }

  /**
   * Sends what the saga holds to send, its outbox and its status, once its
   * release is registered; retries later when some is still to do.
   */
  async #settle() {
    if (!(await this.#saga.project()))
      await this.ctx.storage.setAlarm(Date.now() + RESEND_AFTER_MS);
  }

  /** Applies a message from the `release-messages` queue. */
  receive(message: unknown): Promise<Receipt> {
    return this.#serially(async () => {
      const receipt = await this.#saga.receive(message);
      await this.#settle();
      return receipt;
    });
  }

  /**
   * Answers dispatch verification for a run's attempt (the OIDC token's
   * `run_id` and `run_attempt`), recording its claim. A run of a workflow
   * file other than the one the plan gives the step, or at a tag other than
   * the one the saga dispatches the step at, is refused before the saga is
   * asked, as `dispatch-verification` in repository-trust.yml describes; the
   * check and the saga's answer share one turn.
   */
  verify(request: {
    step: string;
    runId: number;
    attempt: number;
    /** The asking run's workflow file, from its token's `workflow_ref`. */
    workflow: string;
    /**
     * The tag the asking run is at, from its token's `workflow_ref`. The
     * ingress names it for a release hook's step, which runs at its release
     * unit's tag; for any other step it has held the run to the release's
     * tag, and omits it.
     */
    tag?: string;
  }): Promise<Verification> {
    return this.#serially(async (): Promise<Verification> => {
      const { step, runId, attempt, workflow, tag } = request;
      const detail = await this.#saga.refusal({
        step,
        workflow,
        ...(tag === undefined ? {} : { tag }),
      });
      if (detail !== undefined)
        return { refused: "workflow-not-allowed", detail };
      const answer = await this.#saga.verify({ step, runId, attempt });
      await this.#settle();
      return answer;
    });
  }

  /** The release's status, for whatever shows it. */
  status(): Promise<ReleaseStatus | undefined> {
    return this.#serially(() => this.#saga.status());
  }

  async alarm() {
    await this.#serially(() => this.#settle());
  }
}

export { ReleaseEventQueue } from "./release-event-queue.ts";
export { ReleaseIndex } from "./release-index.ts";
export { RepositoryRegistrations } from "./repository-registrations.ts";
