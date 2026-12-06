// A repository's release index, as `release-index` in
// docs/technical-designs/release-orchestration.yml describes it, apart from
// the Durable Object that keeps it. It applies the supersession and
// `release-order` rules of `gates` and `release-end`.
//
// The index lists the repository's releases in the order it learned of them.
// Each saga registers its release with the index first thing when it applies
// its `ReleaseStarted`, before it calls GitHub or sends anything, so that is
// the order their `ReleaseStarted` arrived. A release the index learns of
// late, because its report was delayed or its saga could not reach the index,
// is placed after every release it already knows, so a release it has
// already let through can never find an older one placed before it.
//
// For each release it keeps what the release's saga last told it, which the
// saga owns, and its own last `release-order` answer, which says whether the
// release waits at that gate. From these it finds the open releases a new
// release supersedes, when the new release can proceed, answers
// `release-order`, and reminds a release that waits at that gate when a
// release before it stops holding it.

import type {
  ReleaseSuperseded,
  ReleaseUnit,
  Reminder,
} from "../saga/messages.ts";
import type { ReleaseOrder, ReleaseSummary } from "../saga/ports.ts";
import type { Outbound } from "../saga/saga.ts";
import { isNewer } from "./versions.ts";

/** What the index keeps about one release. */
export interface IndexedRelease {
  /** What the release's saga last told the index. */
  summary: ReleaseSummary;
  /** Whether the index's last `release-order` answer for it was `waiting`. */
  waiting: boolean;
}

export interface ReleaseIndexStore {
  /** The releases the index knows, in the order it learned of them. */
  releases(): Promise<IndexedRelease[]>;
  /**
   * Saves the release, after every other when it is new, together with the
   * messages to send. The messages are sent only once they are saved.
   */
  save(release: IndexedRelease, outbox?: Outbound[]): Promise<void>;
}

/**
 * How far a release has gone towards no longer holding the releases after
 * it: open; ended with a release run still in progress; ended with none.
 * A saga's summary only moves forward through these.
 */
const progress = (summary: ReleaseSummary): number =>
  summary.state === "open" ? 0 : summary.releaseRunInProgress ? 1 : 2;

/**
 * Whether the release holds a release after it that carries one of its
 * units: it is open, or a release run of it is still in progress.
 */
export const holds = (summary: ReleaseSummary): boolean =>
  progress(summary) < 2;

/**
 * The summary the index keeps when a saga tells it one. A summary that would
 * move the release back, one the saga sent before a later one and that
 * arrived after it, changes nothing.
 */
const forward = (
  known: ReleaseSummary,
  told: ReleaseSummary,
): ReleaseSummary => (progress(told) < progress(known) ? known : told);

const unitOf = (summary: ReleaseSummary, id: string): ReleaseUnit | undefined =>
  summary.units.find((unit) => unit.id === id);

/**
 * Whether the new release supersedes the older one: the older one is open,
 * and the new one carries every one of its units at a newer version.
 */
export const supersedes = (
  newer: ReleaseSummary,
  older: ReleaseSummary,
): boolean =>
  older.state === "open" &&
  older.units.every((unit) => {
    const carried = unitOf(newer, unit.id);
    return carried !== undefined && isNewer(carried.version, unit.version);
  });

/**
 * The `release-order` answer for a release, from the releases the index
 * learned of before it. The release is next for a unit when every earlier
 * release that carries the unit has ended with no release run in progress,
 * and none carries it at a newer version. It is never next when one does:
 * the gate is refused, naming that release. Otherwise it waits while an
 * earlier release holds it, naming the latest such release.
 */
export const releaseOrder = (
  release: ReleaseSummary,
  earlier: ReleaseSummary[],
): ReleaseOrder => {
  let refused: Extract<ReleaseOrder, { state: "refused" }> | undefined;
  let waitsFor: string | undefined;
  for (const before of earlier) {
    for (const unit of release.units) {
      const carried = unitOf(before, unit.id);
      if (!carried) continue;
      if (isNewer(carried.version, unit.version)) {
        refused = {
          state: "refused",
          newer: before.releaseId,
          cause: `${before.releaseId} started first and carries ${unit.id} ${carried.version}, newer than ${unit.version}`,
        };
      } else if (holds(before)) {
        waitsFor = before.releaseId;
      }
    }
  }
  if (refused) return refused;
  if (waitsFor !== undefined) return { state: "waiting", waitsFor };
  return { state: "open" };
};

const envelope = (summary: ReleaseSummary, id: string, now: Date) =>
  ({
    id,
    kind: "event",
    repository_id: summary.repositoryId,
    repository_owner_id: summary.repositoryOwnerId,
    release_id: summary.releaseId,
    occurred_at: now.toISOString(),
  }) as const;

const supersession = (
  older: ReleaseSummary,
  newer: ReleaseSummary,
  now: Date,
): ReleaseSuperseded => ({
  ...envelope(
    older,
    `${older.releaseId}:ReleaseSuperseded:${newer.releaseId}`,
    now,
  ),
  type: "ReleaseSuperseded",
  body: { superseded_by: newer.releaseId },
});

/** Tells a release waiting at `release-order` that `ended` no longer holds it. */
const orderReminder = (
  waiting: ReleaseSummary,
  ended: ReleaseSummary,
  now: Date,
): Reminder => ({
  ...envelope(
    waiting,
    `${waiting.releaseId}:Reminder:release-order:${ended.releaseId}`,
    now,
  ),
  type: "Reminder",
  body: { gate: "release-order" },
});

/** The releases of one repository, as its release index keeps them. */
export class RepositoryReleases {
  #store: ReleaseIndexStore;
  #now: () => Date;

  constructor(store: ReleaseIndexStore, now: () => Date) {
    this.#store = store;
    this.#now = now;
  }

  /**
   * Records what a release's saga tells the index. A release the index has
   * not heard of before is added after the others. Unless its
   * `release-order` is refused already, so that it can never proceed, it
   * supersedes the open releases before it whose units it all carries at
   * newer versions. A release that stops holding the releases after it
   * reminds each of them that waits at `release-order` and carries one of
   * its units.
   */
  async releaseChanged(summary: ReleaseSummary): Promise<void> {
    const releases = await this.#store.releases();
    const position = releases.findIndex(
      (release) => release.summary.releaseId === summary.releaseId,
    );
    const now = this.#now();
    if (position < 0) {
      const earlier = releases.map((release) => release.summary);
      const proceeds = releaseOrder(summary, earlier).state !== "refused";
      await this.#store.save(
        { summary, waiting: false },
        proceeds
          ? earlier
              .filter((older) => supersedes(summary, older))
              .map((older) => ({ body: supersession(older, summary, now) }))
          : [],
      );
      return;
    }

    const known = releases[position];
    const next = forward(known.summary, summary);
    const outbox: Outbound[] =
      holds(known.summary) && !holds(next)
        ? releases
            .slice(position + 1)
            .filter(
              (later) =>
                later.waiting &&
                later.summary.state === "open" &&
                later.summary.units.some((unit) => unitOf(next, unit.id)),
            )
            .map((later) => ({ body: orderReminder(later.summary, next, now) }))
        : [];
    await this.#store.save({ ...known, summary: next }, outbox);
  }

  /**
   * Answers `release-order` for a release and records whether it now waits
   * at that gate. A release the index has not heard of cannot be answered:
   * the saga asks again later.
   */
  async releaseOrder(releaseId: string): Promise<ReleaseOrder> {
    const releases = await this.#store.releases();
    const position = releases.findIndex(
      (release) => release.summary.releaseId === releaseId,
    );
    if (position < 0)
      throw new Error(`the release index has not heard of ${releaseId}`);
    const release = releases[position];
    const answer = releaseOrder(
      release.summary,
      releases.slice(0, position).map((before) => before.summary),
    );
    const waiting = answer.state === "waiting";
    if (waiting !== release.waiting)
      await this.#store.save({ ...release, waiting });
    return answer;
  }

  /** The repository's releases, in the order the index learned of them. */
  async list(): Promise<ReleaseSummary[]> {
    return (await this.#store.releases()).map((release) => release.summary);
  }
}
