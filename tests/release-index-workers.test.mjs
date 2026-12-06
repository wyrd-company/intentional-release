import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createTestHarness } from "wrangler";
import { releaseIndexOf } from "../src/state/ports.ts";
import { unit } from "./support/repository-world.ts";
import { World } from "./support/saga-world.ts";

// Runs the Workers locally: each release's saga tells its repository's
// release index Durable Object what changed, and the messages the index sends
// reach the sagas through the release-messages queue and the consumer Worker.

/** An RPC result as plain data. */
const plain = (value) => JSON.parse(JSON.stringify(value));

const until = async (check, what, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await setTimeout(100);
  }
};

const FIRST_REPOSITORY = 812345678;
const SECOND_REPOSITORY = 912345678;
const THIRD_REPOSITORY = 712345678;

test("each repository's release index supersedes, orders and reminds its releases through the queue and their sagas", {
  timeout: 120_000,
}, async () => {
  const server = createTestHarness({
    workers: ["ingress", "webhook", "consumer", "state"].map((role) => ({
      configPath: `src/${role}/wrangler.json`,
    })),
  });
  try {
    await server.listen();
    const state = server.getWorker("intentional-release-state");
    const consumer = server.getWorker("intentional-release-consumer");
    const { RELEASE_MESSAGES, RELEASE_INDEX } = await state.getEnv();
    const { RELEASE_SAGAS } = await consumer.getEnv();
    const indexOf = (repositoryId) =>
      RELEASE_INDEX.getByName(String(repositoryId));
    const listed = async (repositoryId) =>
      plain(await indexOf(repositoryId).releases());
    const sagaStatus = async (w) =>
      plain(await RELEASE_SAGAS.getByName(w.releaseId).status());
    const applied = async (w) => {
      const storage = await consumer.getDurableObjectStorage("RELEASE_SAGAS", {
        name: w.releaseId,
      });
      return (await storage.exec("SELECT id FROM applied")).map(({ id }) => id);
    };
    const release = (repositoryId, units) => {
      const w = new World({ tag: units[0].tag }, { repositoryId });
      w.plan.units = units;
      return w;
    };
    /** Starts the release, once the index knows every release before it. */
    const start = async (w, run) => {
      await RELEASE_MESSAGES.send(w.releaseStarted(run));
      await until(
        async () =>
          (await listed(w.repositoryId)).some(
            (summary) => summary.releaseId === w.releaseId,
          ),
        `the index to learn of ${w.releaseId}`,
      );
    };

    // In the first repository a newer release supersedes the open one before
    // it: the index sends ReleaseSuperseded, which the queue and the consumer
    // bring to the older release's saga.
    const older = release(FIRST_REPOSITORY, [unit("intentional", "0.6.0")]);
    const newer = release(FIRST_REPOSITORY, [unit("intentional", "0.7.0")]);
    await start(older, 4001);
    await start(newer, 4002);
    const superseded = await until(async () => {
      const status = await sagaStatus(older);
      return status?.state === "superseded" ? status : undefined;
    }, "the older release to be superseded");
    assert.equal(superseded.supersededBy, newer.releaseId);
    assert.ok(
      (await applied(older)).includes(
        `${older.releaseId}:ReleaseSuperseded:${newer.releaseId}`,
      ),
    );
    const first = await until(async () => {
      const summaries = await listed(FIRST_REPOSITORY);
      return summaries[0]?.state === "superseded" ? summaries : undefined;
    }, "the older saga to tell the index it was superseded");
    assert.deepEqual(
      first.map((summary) => [summary.releaseId, summary.state]),
      [
        [older.releaseId, "superseded"],
        [newer.releaseId, "open"],
      ],
    );

    // The second repository has its own index: its release of intentional
    // 0.6.0 is not refused for the first repository's 0.7.0. It waits for the
    // release before it that carries the same unit, and the index reminds it
    // when that release is abandoned.
    const waitedFor = release(SECOND_REPOSITORY, [
      unit("intentional", "0.5.0"),
      unit("action", "1.4.0", "action@1.4.0"),
    ]);
    const waiting = release(SECOND_REPOSITORY, [unit("intentional", "0.6.0")]);
    await start(waitedFor, 4003);
    await start(waiting, 4004);
    assert.equal((await sagaStatus(waitedFor)).state, "open");
    const index = indexOf(SECOND_REPOSITORY);
    assert.deepEqual(plain(await index.releaseOrder(waiting.releaseId)), {
      state: "waiting",
      waitsFor: waitedFor.releaseId,
    });
    await RELEASE_MESSAGES.send(
      waitedFor.press("ReleaseAbandoned", "delivery-abandon"),
    );
    const reminder = `${waiting.releaseId}:Reminder:release-order:${waitedFor.releaseId}`;
    await until(
      async () => (await applied(waiting)).includes(reminder),
      "the waiting release's saga to receive the index's reminder",
    );
    assert.equal((await sagaStatus(waitedFor)).state, "abandoned");
    assert.deepEqual(plain(await index.releaseOrder(waiting.releaseId)), {
      state: "open",
    });

    // What each index keeps: its own repository's releases, in order, and no
    // message left to send.
    assert.deepEqual(
      (await listed(SECOND_REPOSITORY)).map((summary) => [
        summary.releaseId,
        summary.state,
      ]),
      [
        [waitedFor.releaseId, "abandoned"],
        [waiting.releaseId, "open"],
      ],
    );
    assert.equal((await listed(FIRST_REPOSITORY)).length, 2);
    for (const repositoryId of [FIRST_REPOSITORY, SECOND_REPOSITORY]) {
      const storage = await state.getDurableObjectStorage("RELEASE_INDEX", {
        name: String(repositoryId),
      });
      assert.deepEqual(await storage.exec("SELECT seq FROM outbox"), []);
    }
  } catch (error) {
    server.debug();
    throw error;
  } finally {
    await server.close();
  }
});

test("the release index keeps releases in the order it learned of them, with their current check runs", {
  timeout: 60_000,
}, async () => {
  const server = createTestHarness({
    workers: [{ configPath: "src/state/wrangler.json" }],
  });
  try {
    await server.listen();
    const state = server.getWorker("intentional-release-state");
    const { RELEASE_INDEX } = await state.getEnv();
    const index = RELEASE_INDEX.getByName(String(FIRST_REPOSITORY));
    const summary = (tag, startedAt, fields = {}) => ({
      releaseId: `${FIRST_REPOSITORY}/${tag}`,
      repositoryId: FIRST_REPOSITORY,
      repositoryOwnerId: 190123456,
      state: "open",
      units: [
        unit("intentional", tag),
        unit(`docs-${tag}`, "1.0.0", `docs-${tag}@1.0.0`),
      ],
      startedAt,
      releaseRunInProgress: false,
      ...fields,
    });
    // The release that started first at its saga reaches the index second,
    // so it is placed second, and refused for the newer release before it.
    const newer = summary("0.7.0", "2026-12-05T12:05:00.000Z", {
      checkRunId: 9001,
    });
    const older = summary("0.6.0", "2026-12-05T12:00:00.000Z");
    await index.releaseChanged(newer);
    await index.releaseChanged(older);
    await index.releaseChanged({ ...newer, checkRunId: 9002 });
    assert.deepEqual(plain(await index.releases()), [
      { ...newer, checkRunId: 9002 },
      older,
    ]);
    assert.equal(await index.findReleaseForCheckRun(9001), undefined);
    assert.equal(await index.findReleaseForCheckRun(9002), newer.releaseId);
    assert.equal(
      plain(await index.releaseOrder(older.releaseId)).state,
      "refused",
    );
    await assert.rejects(
      index.releaseOrder(`${FIRST_REPOSITORY}/9.9.9`),
      /has not heard of/,
    );

    // A summary from before the release ended does not reopen it.
    const ended = { ...older, state: "abandoned" };
    await index.releaseChanged(ended);
    await index.releaseChanged(older);
    assert.deepEqual(plain(await index.releases())[1], ended);
  } catch (error) {
    server.debug();
    throw error;
  } finally {
    await server.close();
  }
});

test("a saga's release-order is answered by its repository's index through the Worker's port", {
  timeout: 60_000,
}, async () => {
  const server = createTestHarness({
    workers: [{ configPath: "src/state/wrangler.json" }],
  });
  try {
    await server.listen();
    const state = server.getWorker("intentional-release-state");
    const { RELEASE_INDEX } = await state.getEnv();
    // Each saga runs here, with a fake GitHub that lets it reach its
    // production deployment, and the Worker's release index port.
    const release = (units, checkRunId) => {
      const w = new World(
        {
          tag: units[0].tag,
          environments: [{ name: "production", kind: "production" }],
        },
        {
          repositoryId: THIRD_REPOSITORY,
          releaseIndex: releaseIndexOf(RELEASE_INDEX),
        },
      );
      w.plan.units = units;
      w.github.nextCheckRunId = checkRunId;
      return w;
    };
    const older = release(
      [unit("intentional", "0.6.0"), unit("action", "1.4.0", "action@1.4.0")],
      9001,
    );
    const newer = release([unit("intentional", "0.7.0")], 9101);
    for (const [w, run] of [
      [older, 4001],
      [newer, 4002],
    ]) {
      await w.send(w.releaseStarted(run));
      await w.deliver();
    }

    await newer.complete("built");
    const gate = async () =>
      (await newer.status()).gates.find((g) => g.gate === "release-order");
    assert.deepEqual(await gate(), {
      gate: "release-order",
      state: "waiting",
      waitsFor: older.releaseId,
    });
    assert.equal((await newer.step("deployed:production")).state, "expected");

    // The older release ends. The index sends its reminder to the queue, for
    // the newer release's saga Durable Object; this saga runs here instead,
    // so it is handed the same reminder.
    await older.send(older.press("ReleaseAbandoned", "delivery-abandon"));
    await older.deliver();
    const storage = await state.getDurableObjectStorage("RELEASE_INDEX", {
      name: String(THIRD_REPOSITORY),
    });
    assert.deepEqual(await storage.exec("SELECT seq FROM outbox"), []);
    await newer.send(
      newer.envelope({
        id: `${newer.releaseId}:Reminder:release-order:${older.releaseId}`,
        kind: "event",
        type: "Reminder",
        body: { gate: "release-order" },
      }),
    );
    await newer.deliver();
    assert.equal((await gate()).state, "open");
    assert.equal((await newer.step("deployed:production")).state, "dispatched");
  } catch (error) {
    server.debug();
    throw error;
  } finally {
    await server.close();
  }
});
