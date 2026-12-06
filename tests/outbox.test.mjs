import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Outbox } from "../src/state/outbox.ts";

function fixture(t, send = () => {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const calls = [];
  const outbox = new Outbox(
    {
      sql: {
        exec(query, ...bindings) {
          const rows = db.prepare(query).all(...bindings);
          return { toArray: () => rows };
        },
      },
    },
    {
      async sendBatch(batch) {
        calls.push(batch);
        send(calls.length);
      },
    },
  );
  const pending = () =>
    db
      .prepare("SELECT message FROM outbox ORDER BY seq")
      .all()
      .map(({ message }) => JSON.parse(message));
  return { outbox, calls, pending };
}

const command = (id) => ({ body: { id } });
const reminder = (id, delaySeconds) => ({ body: { id }, delaySeconds });

const first = command("first dispatch");
const second = command("second dispatch");
const firstReminder = reminder("first follow-up", 60);
const secondReminder = reminder("second follow-up", 120);

test("the outbox sends undelayed messages first, preserving order in each group", async (t) => {
  const { outbox, calls, pending } = fixture(t);
  const immediateReminder = reminder("read the hook now", 0);
  outbox.add([first, firstReminder, second, secondReminder, immediateReminder]);

  assert.equal(await outbox.flush(), true);
  assert.deepEqual(calls, [
    [first, second, { body: immediateReminder.body }],
    [firstReminder, secondReminder],
  ]);
  assert.deepEqual(pending(), []);
});

test("the outbox retries only delayed rows after their batch fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const { outbox, calls, pending } = fixture(t, (call) => {
    if (call === 2) throw new Error("queue unavailable");
  });
  outbox.add([first, firstReminder, second, secondReminder]);

  assert.equal(await outbox.flush(), false);
  assert.deepEqual(calls, [
    [first, second],
    [firstReminder, secondReminder],
  ]);
  assert.deepEqual(pending(), [firstReminder, secondReminder]);

  // A new dispatch still goes first when a previous reminder is in storage.
  const announce = command("announce");
  outbox.add([announce]);
  assert.equal(await outbox.flush(), true);
  assert.deepEqual(calls.slice(2), [
    [announce],
    [firstReminder, secondReminder],
  ]);
  assert.deepEqual(pending(), []);
});

test("the outbox keeps every row and stops sending if an immediate batch fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const { outbox, calls, pending } = fixture(t, () => {
    throw new Error("queue unavailable");
  });
  const messages = [first, firstReminder, second, secondReminder];
  outbox.add(messages);

  assert.equal(await outbox.flush(), false);
  assert.deepEqual(calls, [[first, second]]);
  assert.deepEqual(pending(), messages);
});

test("the outbox stays within the batch limit when both groups need multiple sends", async (t) => {
  const { outbox, calls, pending } = fixture(t);
  const immediate = Array.from({ length: 101 }, (_, i) =>
    command(`command ${i}`),
  );
  const delayed = Array.from({ length: 101 }, (_, i) =>
    reminder(`reminder ${i}`, 60),
  );
  outbox.add(immediate.flatMap((message, i) => [message, delayed[i]]));

  assert.equal(await outbox.flush(), true);
  assert.deepEqual(calls, [
    immediate.slice(0, 100),
    immediate.slice(100),
    delayed.slice(0, 100),
    delayed.slice(100),
  ]);
  assert.deepEqual(pending(), []);
});
