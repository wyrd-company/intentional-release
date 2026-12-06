import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestHarness } from "wrangler";

test("concurrent copies share a send while the first is still pending", {
  timeout: 20_000,
}, async () => {
  const server = createTestHarness({
    workers: [
      {
        config: {
          name: "latched-event-queue",
          main: "tests/fixtures/latched-event-queue.mjs",
          compatibility_date: "2026-11-29",
          send_metrics: false,
          durable_objects: {
            bindings: [
              { name: "RELEASE_EVENTS", class_name: "LatchedEventQueue" },
            ],
          },
          migrations: [
            { tag: "v1", new_sqlite_classes: ["LatchedEventQueue"] },
          ],
        },
      },
    ],
  });
  const event = {
    id: "retry-delivery",
    kind: "event",
    type: "RetryRequested",
    repository_id: 1234,
    repository_owner_id: 5678,
    release_id: "1234/0.6.0",
    occurred_at: new Date().toISOString(),
    provenance: { sender: { login: "maintainer", id: 9012 } },
    body: {},
  };

  try {
    await server.listen();
    const response = await server.fetch("/", {
      method: "POST",
      body: JSON.stringify(event),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      sent: [event.id],
      results: ["fulfilled", "fulfilled"],
    });
  } catch (error) {
    server.debug();
    throw error;
  } finally {
    await server.close();
  }
});
