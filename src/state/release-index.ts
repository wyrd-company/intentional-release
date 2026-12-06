import { DurableObject } from "cloudflare:workers";
import {
  type IndexedRelease,
  type ReleaseIndexStore,
  RepositoryReleases,
} from "../release-index/releases.ts";
import type { ReleaseOrder, ReleaseSummary } from "../saga/ports.ts";
import type { Outbound } from "../saga/saga.ts";
import { Outbox, RESEND_AFTER_MS } from "./outbox.ts";

interface Env {
  RELEASE_MESSAGES: Queue<unknown>;
}

/**
 * Keeps a repository's releases in the Durable Object's SQLite storage, in
 * the order the index learned of them, with each release's current check
 * run, and the messages the index has still to send. A save writes the
 * release and its messages in one transaction.
 */
class DurableIndexStore implements ReleaseIndexStore {
  #storage: DurableObjectStorage;
  #outbox: Outbox;

  constructor(storage: DurableObjectStorage, outbox: Outbox) {
    this.#storage = storage;
    this.#outbox = outbox;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS release_checks (
        release_id TEXT PRIMARY KEY,
        check_run_id INTEGER NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS releases (
        position INTEGER PRIMARY KEY AUTOINCREMENT,
        release_id TEXT NOT NULL UNIQUE,
        summary TEXT NOT NULL,
        waiting INTEGER NOT NULL
      );
    `);
  }

  async releases(): Promise<IndexedRelease[]> {
    return this.#storage.sql
      .exec<{ summary: string; waiting: number; check_run_id: number | null }>(
        `SELECT releases.summary, releases.waiting, release_checks.check_run_id
         FROM releases LEFT JOIN release_checks USING (release_id)
         ORDER BY releases.position`,
      )
      .toArray()
      .map((row) => ({
        summary: {
          ...JSON.parse(row.summary),
          ...(row.check_run_id === null
            ? {}
            : { checkRunId: row.check_run_id }),
        },
        waiting: row.waiting === 1,
      }));
  }

  async save(release: IndexedRelease, outbox: Outbound[] = []): Promise<void> {
    // The check run is kept once, where the webhook Worker looks it up.
    const { checkRunId, ...summary } = release.summary;
    this.#storage.transactionSync(() => {
      this.#storage.sql.exec(
        `INSERT INTO releases (release_id, summary, waiting) VALUES (?, ?, ?)
         ON CONFLICT (release_id) DO UPDATE SET summary = excluded.summary, waiting = excluded.waiting`,
        summary.releaseId,
        JSON.stringify(summary),
        release.waiting ? 1 : 0,
      );
      if (checkRunId !== undefined)
        this.recordCheck(summary.releaseId, checkRunId);
      this.#outbox.add(outbox);
    });
  }

  recordCheck(releaseId: string, checkRunId: number): void {
    this.#storage.sql.exec(
      `INSERT INTO release_checks (release_id, check_run_id) VALUES (?, ?)
       ON CONFLICT (release_id) DO UPDATE SET check_run_id = excluded.check_run_id`,
      releaseId,
      checkRunId,
    );
  }

  findRelease(checkRunId: number): string | undefined {
    return this.#storage.sql
      .exec<{ release_id: string }>(
        "SELECT release_id FROM release_checks WHERE check_run_id = ?",
        checkRunId,
      )
      .toArray()[0]?.release_id;
  }
}

/**
 * A repository's release index, named by the repository's numeric ID, as
 * `release-index` in docs/technical-designs/release-orchestration.yml
 * describes. Its rules are in src/release-index/. It applies one call at a
 * time, and sends what a call produced before the next call starts.
 */
export class ReleaseIndex extends DurableObject<Env> {
  #outbox = new Outbox(this.ctx.storage, this.env.RELEASE_MESSAGES);
  #store = new DurableIndexStore(this.ctx.storage, this.#outbox);
  #releases = new RepositoryReleases(this.#store, () => new Date());
  #turns: Promise<unknown> = Promise.resolve();

  #serially<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.#turns.then(work, work);
    this.#turns = turn.catch(() => undefined);
    return turn;
  }

  /** Sends the outbox; tries again later if some could not be sent. */
  async #send() {
    if (!(await this.#outbox.flush()))
      await this.ctx.storage.setAlarm(Date.now() + RESEND_AFTER_MS);
  }

  /** A saga tells the index that its release's summary changed. */
  releaseChanged(summary: ReleaseSummary): Promise<void> {
    return this.#serially(async () => {
      await this.#releases.releaseChanged(summary);
      await this.#send();
    });
  }

  /** Answers the `release-order` gate for a release of the repository. */
  releaseOrder(releaseId: string): Promise<ReleaseOrder> {
    return this.#serially(() => this.#releases.releaseOrder(releaseId));
  }

  /** The repository's releases, in order, for whatever shows their status. */
  releases(): Promise<ReleaseSummary[]> {
    return this.#serially(() => this.#releases.list());
  }

  /** Records the release's current check run. */
  recordReleaseCheck(releaseId: string, checkRunId: number): void {
    this.#store.recordCheck(releaseId, checkRunId);
  }

  /** The release a check run belongs to, while it is the release's current one. */
  findReleaseForCheckRun(checkRunId: number): string | undefined {
    return this.#store.findRelease(checkRunId);
  }

  async alarm() {
    await this.#serially(() => this.#send());
  }
}
