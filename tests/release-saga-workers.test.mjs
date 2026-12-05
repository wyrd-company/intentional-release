import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createTestHarness } from "wrangler";
import { World } from "./support/saga-world.ts";

// Runs the Workers locally: a release's messages go through the
// release-messages queue and the consumer Worker to the release's saga
// Durable Object, and the saga's own commands come back the same way.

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

test("the consumer delivers each release message to the release's saga once", {
  timeout: 90_000,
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
    const { RELEASE_MESSAGES } = await state.getEnv();
    const { RELEASE_SAGAS } = await consumer.getEnv();

    const release = new World({ targets: { npm: { kind: "npm" } } });
    const started = release.releaseStarted();
    await RELEASE_MESSAGES.send(started);
    await RELEASE_MESSAGES.send(started);

    const saga = RELEASE_SAGAS.get(RELEASE_SAGAS.idFromName(release.releaseId));
    const ask = (call) => call(saga);
    // The saga dispatches `built` through its command on the queue; GitHub is
    // not wired yet (task 10), so the dispatch is refused and the release
    // holds at `built` with that cause. The second ReleaseStarted, a
    // duplicate, dispatches nothing more.
    const status = await until(async () => {
      const current = await ask((saga) => saga.status());
      return current?.steps[0].state === "failed" ? current : undefined;
    }, "built to be dispatched and refused");
    assert.equal(status.releaseId, release.releaseId);
    assert.deepEqual(status.steps[0], {
      step: "built",
      state: "failed",
      attempts: 1,
      cause: "GitHub refused the dispatch: the service cannot call GitHub yet",
      changedAt: status.steps[0].changedAt,
    });
    assert.equal(status.conclusion, "failure");
    assert.deepEqual(status.actions, ["retry", "abandon"]);

    // What the saga keeps: its state and the key of each message it applied,
    // once each, with nothing left in its outbox.
    const storage = await consumer.getDurableObjectStorage("RELEASE_SAGAS", {
      name: release.releaseId,
    });
    const applied = await storage.exec("SELECT id FROM applied ORDER BY id");
    assert.deepEqual(
      applied.map(({ id }) => id),
      ["4001:1:ReleaseStarted", `${release.releaseId}:built:DispatchStep:1`],
    );
    const [saved] = await storage.exec("SELECT state FROM saga");
    assert.equal(JSON.parse(saved.state).steps.built.state, "failed");
    assert.deepEqual(await storage.exec("SELECT seq FROM outbox"), []);
    assert.deepEqual(
      plain(
        await ask((saga) => saga.verify({ step: "smoked:npm", runId: 7001 })),
      ),
      { answer: "stop", reason: "smoked:npm has not been dispatched" },
    );
  } catch (error) {
    server.debug();
    throw error;
  } finally {
    await server.close();
  }
});
