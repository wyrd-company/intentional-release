import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createTestHarness } from "wrangler";

test("starts the Workers and exercises the queue and release state bindings", {
  timeout: 30_000,
}, async () => {
  const server = createTestHarness({
    workers: ["ingress", "webhook", "consumer", "state"].map((role) => ({
      configPath: `src/${role}/wrangler.json`,
    })),
  });

  try {
    await server.listen();
    const ingress = server.getWorker("intentional-release-ingress");
    const webhook = server.getWorker("intentional-release-webhook");
    assert.equal((await ingress.fetch("/")).status, 404);
    assert.equal((await webhook.fetch("/")).status, 404);

    const consumer = server.getWorker("intentional-release-consumer");
    const saga = await consumer.getDurableObjectStorage("RELEASE_SAGAS", {
      name: "1/v0.0.1",
    });
    const releaseIndex = await webhook.getDurableObjectStorage(
      "RELEASE_INDEX",
      {
        name: "1",
      },
    );
    for (const object of [saga, releaseIndex]) {
      assert.deepEqual(await object.exec("SELECT 1 AS ready"), [{ ready: 1 }]);
    }

    const state = server.getWorker("intentional-release-state");
    const { RELEASE_MESSAGES } = await state.getEnv();
    await RELEASE_MESSAGES.send({ smoke: true });

    const handled = () =>
      server
        .getLogs()
        .some(({ message }) =>
          message.includes("Release message handling is pending"),
        );
    const deadline = Date.now() + 10_000;
    while (!handled() && Date.now() < deadline) {
      await setTimeout(50);
    }
    assert.ok(handled(), "release-messages must invoke the consumer");
  } catch (error) {
    server.debug();
    throw error;
  } finally {
    await server.close();
  }
});
