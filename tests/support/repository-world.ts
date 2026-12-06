// A world to drive several releases of one repository: a saga world
// (tests/support/saga-world.ts) for each release, on one clock, whose release
// index is the index's own rules (src/release-index/releases.ts) over an
// in-memory store. A message the index sends goes onto the queue of the
// release it names, as the consumer Worker would deliver it.

import {
  type IndexedRelease,
  type ReleaseIndexStore,
  RepositoryReleases,
} from "../../src/release-index/releases.ts";
import type { Envelope, ReleaseUnit } from "../../src/saga/messages.ts";
import type { ReleaseIndex, ReleaseSummary } from "../../src/saga/ports.ts";
import type { Outbound } from "../../src/saga/saga.ts";
import { FakeGitHub, type PlanShape, World } from "./saga-world.ts";

export class MemoryIndexStore implements ReleaseIndexStore {
  saved: IndexedRelease[] = [];
  sent: Envelope[] = [];
  #send: (message: Outbound) => void;

  constructor(send: (message: Outbound) => void) {
    this.#send = send;
  }

  async releases(): Promise<IndexedRelease[]> {
    return structuredClone(this.saved);
  }

  async save(release: IndexedRelease, outbox: Outbound[] = []): Promise<void> {
    const position = this.saved.findIndex(
      (known) => known.summary.releaseId === release.summary.releaseId,
    );
    if (position < 0) this.saved.push(structuredClone(release));
    else this.saved[position] = structuredClone(release);
    for (const message of outbox) {
      this.sent.push(message.body);
      this.#send(message);
    }
  }
}

export const unit = (id: string, version: string, tag = version) => ({
  id,
  version,
  tag,
});

export class Repository {
  clock = Date.parse("2026-12-05T12:00:00Z");
  releases: World[] = [];
  store: MemoryIndexStore;
  index: RepositoryReleases;
  /** The release index port each release's saga uses. */
  port: ReleaseIndex;
  /** Called with every message a saga or the index sends, to check it. */
  check?: (message: Envelope) => void;
  /** Makes the index unreachable for the sagas while it is true. */
  unreachable = false;

  constructor() {
    this.store = new MemoryIndexStore((message) => this.#route(message));
    this.index = new RepositoryReleases(this.store, () => new Date(this.clock));
    const reach = () => {
      if (this.unreachable) throw new Error("the release index is unreachable");
    };
    this.port = {
      releaseChanged: async (summary: ReleaseSummary) => {
        reach();
        await this.index.releaseChanged(structuredClone(summary));
      },
      recordReleaseCheck: async () => reach(),
      releaseOrder: async (releaseId: string) => {
        reach();
        return this.index.releaseOrder(releaseId);
      },
    };
  }

  /** A release of the units given, named by the first unit's tag. */
  release(units: ReleaseUnit[], shape: PlanShape = {}): World {
    const github = new FakeGitHub();
    const n = this.releases.length;
    github.nextRunId = 5001 + n * 1000;
    github.nextCheckRunId = 9001 + n * 100;
    const world = new World(
      { ...shape, tag: units[0].tag },
      { releaseIndex: this.port, github },
    );
    world.plan.units = units;
    world.clock = this.clock;
    world.check = (message) => this.check?.(message);
    this.releases.push(world);
    return world;
  }

  #route(message: Outbound) {
    const world = this.releases.find(
      (release) => release.releaseId === message.body.release_id,
    );
    if (!world) throw new Error(`no release ${message.body.release_id}`);
    world.check?.(message.body);
    world.queue.push({
      body: message.body,
      dueAt: world.clock + (message.delaySeconds ?? 0) * 1000,
    });
  }

  /** Delivers every due message of every release, until none is due. */
  async deliver() {
    for (;;) {
      const due = this.releases.filter((release) =>
        release.queue.some((message) => message.dueAt <= release.clock),
      );
      if (due.length === 0) return;
      for (const release of due) await release.deliver();
    }
  }

  /** Moves every release's clock on and delivers what became due. */
  async wait(seconds: number) {
    this.clock += seconds * 1000;
    for (const release of this.releases) release.clock = this.clock;
    await this.deliver();
  }
}
