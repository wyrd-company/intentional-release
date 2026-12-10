import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import {
  RepositoryReleases,
  releaseOrder,
  supersedes,
} from "../src/release-index/releases.ts";
import { compareVersions } from "../src/release-index/versions.ts";
import {
  MemoryIndexStore,
  Repository,
  unit,
} from "./support/repository-world.ts";

// Drives several releases of one repository, each through its own saga, with
// the release index's rules as their release index, against `release-index`,
// `gates` and `release-end` in
// docs/technical-designs/release-orchestration.yml and the rule `Newer release
// supersedes` in docs/features/release-through-the-chain.yml. Every message a
// test, a saga or the index sends is checked against the message
// specification's envelope.

const schema = JSON.parse(
  readFileSync(
    new URL(
      "../docs/specifications/release-messages.schema.v1.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const ajv = new Ajv2020({ allErrors: true, strictTypes: false });
ajv.addSchema(schema);
const validEnvelope = ajv.getSchema(`${schema.$id}#/$defs/envelope`);
const checkEnvelope = (message) =>
  assert.ok(
    validEnvelope(message),
    `${message.id}: ${ajv.errorsText(validEnvelope.errors)}`,
  );

/** A release deployed to one production environment, and smoke tested there. */
const production = {
  environments: [{ name: "production", kind: "production" }],
};

const repository = () => {
  const repo = new Repository();
  repo.check = checkEnvelope;
  return repo;
};

/** A release of the repository whose messages are checked as they are sent. */
const release = (repo, units, shape = production) => {
  const w = repo.release(units, shape);
  const send = w.send.bind(w);
  w.send = (envelope) => {
    checkEnvelope(envelope);
    return send(envelope);
  };
  return w;
};

/** Delivers the release's `ReleaseStarted` from its own `version.yml` run. */
const start = async (repo, w) => {
  const run = 4001 + repo.releases.indexOf(w);
  assert.deepEqual(await w.send(w.releaseStarted(run)), { outcome: "applied" });
  await repo.deliver();
  return w;
};

const orderGate = async (w) =>
  (await w.status()).gates.find((gate) => gate.gate === "release-order");

const stepState = async (w, step) => (await w.step(step)).state;

/** The `release-order` reminders the release has received. */
const orderReminders = (w) =>
  w.received
    .filter(({ envelope }) => envelope.type === "Reminder")
    .filter(({ envelope }) => envelope.body.gate === "release-order")
    .map(({ envelope }) => envelope.id);

/**
 * Interrupts the release's start right after its first save commits, as a
 * reset of its Durable Object would: the saga has state, and nothing has
 * registered it or gone out for it. Returns the ReleaseStarted, which the
 * consumer will deliver again.
 */
const interruptStart = async (repo, w) => {
  const save = w.store.save.bind(w.store);
  let interrupted = false;
  w.store.save = async (...args) => {
    await save(...args);
    if (interrupted) return;
    interrupted = true;
    throw new Error("the Durable Object was reset");
  };
  const started = w.releaseStarted(4001 + repo.releases.indexOf(w));
  await assert.rejects(w.send(started), /was reset/);
  w.store.save = save;
  assert.ok(await w.store.load(), "the saga has state");
  return started;
};

/** Pauses the release's calls to create or update its check until resumed. */
const pauseChecks = (w) => {
  let resume;
  const paused = new Promise((resolve) => {
    resume = resolve;
  });
  const publish = w.github.publishReleaseCheck.bind(w.github);
  w.github.publishReleaseCheck = async (request) => {
    await paused;
    return publish(request);
  };
  return resume;
};

/** Plays the release's production deployment and its smoke test. */
const promote = async (repo, w) => {
  await w.completeAll("deployed:production", "smoked:production");
  await repo.deliver();
};

describe("release-order", () => {
  test("a newer release of one of an older release's units waits for it, names it, and continues when it completes", async () => {
    const repo = repository();
    const older = release(repo, [
      unit("intentional", "0.6.0"),
      unit("action", "1.4.0", "action@1.4.0"),
    ]);
    const newer = release(repo, [unit("intentional", "0.7.0")]);
    await start(repo, older);
    await start(repo, newer);
    assert.equal(
      (await older.state()).state,
      "open",
      "a release that carries only some of an older release's units does not supersede it",
    );

    await newer.complete("built");
    await repo.deliver();
    assert.deepEqual(await orderGate(newer), {
      gate: "release-order",
      state: "waiting",
      waitsFor: older.releaseId,
    });
    assert.equal(await stepState(newer, "deployed:production"), "expected");
    const shown = newer.github.lastCheck().status;
    assert.equal(shown.conclusion, "in_progress");
    assert.equal(
      shown.gates.find((gate) => gate.gate === "release-order").waitsFor,
      older.releaseId,
      "the release check names the release it waits for",
    );

    // The older release is first: nothing holds it.
    await older.complete("built");
    await repo.deliver();
    assert.equal((await orderGate(older)).state, "open");
    await promote(repo, older);
    assert.equal((await older.state()).state, "completed");
    assert.equal(await stepState(newer, "deployed:production"), "dispatched");
    assert.equal((await orderGate(newer)).state, "open");
    assert.deepEqual(orderReminders(newer), [
      `${newer.releaseId}:Reminder:release-order:${older.releaseId}`,
    ]);
  });

  test("a waiting release continues when the older release is abandoned", async () => {
    const repo = repository();
    const older = release(repo, [
      unit("intentional", "0.6.0"),
      unit("action", "1.4.0", "action@1.4.0"),
    ]);
    const newer = release(repo, [unit("intentional", "0.7.0")]);
    await start(repo, older);
    await start(repo, newer);
    await newer.complete("built");
    await repo.deliver();
    assert.equal((await orderGate(newer)).state, "waiting");

    await older.send(older.press("ReleaseAbandoned", "delivery-abandon"));
    await repo.deliver();
    assert.equal((await older.state()).state, "abandoned");
    assert.equal(await stepState(newer, "deployed:production"), "dispatched");
  });

  test("an older release's run in progress when it ended holds a newer release until the run finishes", async () => {
    const repo = repository();
    const older = release(repo, [
      unit("intentional", "0.6.0"),
      unit("action", "1.4.0", "action@1.4.0"),
    ]);
    const newer = release(repo, [unit("intentional", "0.7.0")]);
    await start(repo, older);
    await start(repo, newer);
    await older.complete("built");
    await repo.deliver();
    const deploy = await older.dispatchedRun("deployed:production");
    assert.deepEqual(
      await older.verify({
        step: "deployed:production",
        runId: deploy,
      }),
      { answer: "run" },
    );
    await older.send(older.press("ReleaseAbandoned", "delivery-abandon"));
    await repo.deliver();
    assert.equal((await older.state()).state, "abandoned");

    await newer.complete("built");
    await repo.deliver();
    assert.deepEqual(await orderGate(newer), {
      gate: "release-order",
      state: "waiting",
      waitsFor: older.releaseId,
    });
    assert.deepEqual(
      orderReminders(newer),
      [],
      "ending with a release run in progress reminds no one",
    );

    // GitHub reports the deployment finished; the ended saga's follow-up
    // records it, and the index lets the newer release through.
    older.github.runs.set(deploy, {
      status: "completed",
      attempt: 1,
      working: "success",
      report: "success",
    });
    await repo.wait(60);
    assert.equal(
      (await older.step("deployed:production")).releaseRun,
      "finished",
    );
    assert.equal(await stepState(newer, "deployed:production"), "dispatched");
    assert.deepEqual(orderReminders(newer), [
      `${newer.releaseId}:Reminder:release-order:${older.releaseId}`,
    ]);
  });

  test("each release waits for the latest earlier release that holds it, and the chain moves on as each completes", async () => {
    const repo = repository();
    const first = release(repo, [
      unit("intentional", "0.6.0"),
      unit("docs", "1.0.0", "docs@1.0.0"),
    ]);
    const second = release(repo, [
      unit("intentional", "0.7.0"),
      unit("action", "1.4.0", "action@1.4.0"),
    ]);
    const third = release(repo, [unit("intentional", "0.8.0")]);
    for (const w of [first, second, third]) await start(repo, w);
    for (const w of [first, second, third])
      assert.equal((await w.state()).state, "open");

    await third.complete("built");
    await second.complete("built");
    await repo.deliver();
    assert.equal((await orderGate(second)).waitsFor, first.releaseId);
    assert.equal((await orderGate(third)).waitsFor, second.releaseId);

    await first.complete("built");
    await repo.deliver();
    await promote(repo, first);
    assert.equal((await orderGate(second)).state, "open");
    assert.deepEqual(await orderGate(third), {
      gate: "release-order",
      state: "waiting",
      waitsFor: second.releaseId,
    });
    assert.equal(await stepState(third, "deployed:production"), "expected");

    await promote(repo, second);
    assert.equal((await second.state()).state, "completed");
    assert.equal(await stepState(third, "deployed:production"), "dispatched");
  });

  test("a release the index has not heard of holds everything it would send until the index has it", async () => {
    const repo = repository();
    const w = release(repo, [unit("intentional", "0.6.0")]);
    // Every summary the saga sends is lost until the index is restored.
    const told = repo.index.releaseChanged.bind(repo.index);
    repo.index.releaseChanged = async () => {
      throw new Error("the summary was lost");
    };
    await start(repo, w);
    assert.equal(await stepState(w, "built"), "dispatched");
    assert.deepEqual(w.queue, [], "the build's dispatch is held");
    assert.deepEqual(w.github.dispatches, []);
    assert.deepEqual(w.github.checks, []);
    assert.equal(await w.saga.project(), false);
    await assert.rejects(
      repo.index.releaseOrder(w.releaseId),
      /has not heard of/,
    );

    // The index is restored; the saga's host settles it again.
    repo.index.releaseChanged = told;
    assert.equal(await w.saga.project(), true);
    await repo.deliver();
    assert.deepEqual(
      (await repo.index.list()).map((summary) => summary.releaseId),
      [w.releaseId],
    );
    assert.deepEqual(w.github.stepsDispatched(), ["built"]);
    assert.equal(w.github.checks[0].checkRunId, undefined, "check created");
    await w.complete("built");
    assert.equal((await orderGate(w)).state, "open");
    assert.equal(await stepState(w, "deployed:production"), "dispatched");
  });
});

describe("supersession", () => {
  test("a newer release of every unit of an open older release supersedes it, and proceeds", async () => {
    const repo = repository();
    const older = release(repo, [unit("intentional", "0.6.0")]);
    const newer = release(repo, [unit("intentional", "0.7.0")]);
    await start(repo, older);
    await older.complete("built");
    await repo.deliver();
    const deploy = await older.dispatchedRun("deployed:production");

    await start(repo, newer);
    const status = await older.status();
    assert.equal(status.state, "superseded");
    assert.equal(status.supersededBy, newer.releaseId);
    assert.equal(status.conclusion, "neutral");
    assert.equal(older.github.lastCheck().status.conclusion, "neutral");
    assert.deepEqual(
      repo.store.sent.map((message) => [message.type, message.release_id]),
      [["ReleaseSuperseded", older.releaseId]],
    );
    // A confirmed dispatch still holds release order until GitHub shows it ended.
    assert.deepEqual(
      await older.verify({
        step: "deployed:production",
        runId: deploy,
      }),
      { answer: "stop", reason: "the release step is unavailable" },
    );

    await newer.complete("built");
    await repo.deliver();
    assert.equal((await orderGate(newer)).state, "waiting");
    older.github.runs.set(deploy, {
      status: "completed",
      attempt: 1,
      working: "cancelled",
      report: "skipped",
    });
    await older.wait(60);
    await repo.deliver();
    assert.equal((await orderGate(newer)).state, "open");
    await promote(repo, newer);
    assert.equal((await newer.state()).state, "completed");
  });

  test("a release of several units is superseded only by a release that carries each of them at a newer version", async () => {
    const repo = repository();
    const units = (intentional, action) => [
      unit("intentional", intentional),
      unit("action", action, `action@${action}`),
    ];
    const first = release(repo, units("0.6.0", "1.4.0"));
    const sameAction = release(repo, units("0.7.0", "1.4.0"));
    const both = release(repo, units("0.8.0", "1.5.0"));
    await start(repo, first);
    await start(repo, sameAction);
    assert.equal(
      (await first.state()).state,
      "open",
      "a release that carries a unit at the same version does not supersede",
    );
    await start(repo, both);
    for (const w of [first, sameAction]) {
      const status = await w.status();
      assert.equal(status.state, "superseded");
      assert.equal(status.supersededBy, both.releaseId);
    }
  });

  test("a release that can never be next supersedes nothing", async () => {
    const repo = repository();
    const b1 = release(repo, [unit("b", "1.0.0", "b@1.0.0")]);
    const a2 = release(repo, [unit("a", "2.0.0", "a@2.0.0")]);
    // Its report was delayed past A 2.0.0's, so it can never be next for A.
    const delayed = release(repo, [
      unit("a", "1.0.0", "a@1.0.0"),
      unit("b", "2.0.0", "b@2.0.0"),
    ]);
    for (const w of [b1, a2, delayed]) await start(repo, w);
    assert.equal(
      (await b1.state()).state,
      "open",
      "B 1.0.0 is not superseded by a release that cannot proceed",
    );
    assert.deepEqual(repo.store.sent, []);

    await delayed.complete("built");
    await repo.deliver();
    assert.deepEqual(await orderGate(delayed), {
      gate: "release-order",
      state: "refused",
      cause: `${a2.releaseId} started first and carries a 2.0.0, newer than 1.0.0`,
      waitsFor: a2.releaseId,
    });

    // B 1.0.0 can still ship.
    await b1.complete("built");
    await repo.deliver();
    assert.equal((await orderGate(b1)).state, "open");
    await promote(repo, b1);
    assert.equal((await b1.state()).state, "completed");
  });

  test("a supersession delivered while an older release's start waits to be retried still ends it", async () => {
    const repo = repository();
    const older = release(repo, [unit("intentional", "1.0.0")]);
    const newer = release(repo, [unit("intentional", "2.0.0")]);
    // The first save the older saga makes once the index has registered its
    // release fails, so the consumer will deliver its ReleaseStarted again.
    const save = older.store.save.bind(older.store);
    let failed = false;
    older.store.save = async (...args) => {
      const registered = (await repo.index.list()).some(
        (summary) => summary.releaseId === older.releaseId,
      );
      if (registered && !failed) {
        failed = true;
        throw new Error("storage is unavailable");
      }
      return save(...args);
    };
    const started = older.releaseStarted(4001);
    await assert.rejects(older.send(started), /storage is unavailable/);
    assert.ok(failed);

    // Before the retry, the newer release starts and supersedes it.
    await start(repo, newer);
    assert.deepEqual(
      repo.store.sent.map((message) => [message.type, message.release_id]),
      [["ReleaseSuperseded", older.releaseId]],
    );
    await older.send(started);
    await repo.deliver();
    const status = await older.status();
    assert.equal(status.state, "superseded");
    assert.equal(status.supersededBy, newer.releaseId);
    assert.deepEqual(older.github.stepsDispatched(), []);

    await newer.complete("built");
    await repo.deliver();
    assert.equal((await orderGate(newer)).state, "open");
    assert.equal(await stepState(newer, "deployed:production"), "dispatched");
  });

  test("a release started twice supersedes once", async () => {
    const repo = repository();
    const older = release(repo, [unit("intentional", "0.6.0")]);
    const newer = release(repo, [unit("intentional", "0.7.0")]);
    await start(repo, older);
    await start(repo, newer);
    assert.deepEqual(await newer.send(newer.releaseStarted(4002)), {
      outcome: "duplicate",
    });
    await repo.index.releaseChanged((await repo.index.list())[1]);
    await repo.deliver();
    assert.equal(
      repo.store.sent.filter((m) => m.type === "ReleaseSuperseded").length,
      1,
    );
    assert.equal((await older.state()).state, "superseded");
  });
});

describe("a late older release", () => {
  test("an older release whose ReleaseStarted arrives after a newer one is refused at release-order, names the newer release, and offers Abandon", async () => {
    const repo = repository();
    const newer = release(repo, [unit("intentional", "0.7.0")]);
    const older = release(repo, [unit("intentional", "0.6.0")]);
    await start(repo, newer);
    await start(repo, older);
    assert.equal((await newer.state()).state, "open");
    assert.equal((await older.state()).state, "open");
    assert.deepEqual(repo.store.sent, [], "neither supersedes the other");

    await older.complete("built");
    await repo.deliver();
    assert.deepEqual(await orderGate(older), {
      gate: "release-order",
      state: "refused",
      cause: `${newer.releaseId} started first and carries intentional 0.7.0, newer than 0.6.0`,
      waitsFor: newer.releaseId,
    });
    assert.equal(await stepState(older, "deployed:production"), "expected");
    const shown = older.github.lastCheck().status;
    assert.equal(shown.conclusion, "failure");
    assert.deepEqual(shown.actions, ["abandon"]);

    // The newer release is not held by the older one behind it.
    await newer.complete("built");
    await repo.deliver();
    assert.equal(await stepState(newer, "deployed:production"), "dispatched");

    await older.send(older.press("ReleaseAbandoned", "delivery-abandon"));
    await repo.deliver();
    assert.equal((await older.state()).state, "abandoned");
    assert.equal(await stepState(older, "deployed:production"), "expected");
  });

  test("a late prerelease with nothing to promote is refused, does not complete or announce, and keeps Abandon", async () => {
    const repo = repository();
    // A prerelease's Action major-tag target is left out of its plan, so this
    // one has nothing to deploy or publish: only its build and announcement.
    const stable = release(repo, [unit("action", "1.0.0", "v1.0.0")], {
      announced: true,
    });
    const candidate = release(
      repo,
      [unit("action", "1.0.0-rc.1", "v1.0.0-rc.1")],
      { announced: true },
    );
    await start(repo, stable);
    await start(repo, candidate);
    await candidate.complete("built");
    await repo.deliver();
    assert.equal((await orderGate(candidate)).state, "refused");
    const state = await candidate.state();
    assert.equal(state.gates["release-complete"].state, "waiting");
    assert.equal(state.steps.announced.state, "expected");
    assert.equal(state.state, "open");
    const shown = candidate.github.lastCheck().status;
    assert.equal(shown.conclusion, "failure");
    assert.deepEqual(shown.actions, ["abandon"]);

    await candidate.send(
      candidate.press("ReleaseAbandoned", "delivery-abandon"),
    );
    assert.equal((await candidate.state()).state, "abandoned");
    assert.equal(await stepState(candidate, "announced"), "expected");
  });

  test("a release keeps its place when its saga's first call to GitHub is slow", async () => {
    const repo = repository();
    const older = release(repo, [
      unit("intentional", "0.6.0"),
      unit("action", "1.4.0", "action@1.4.0"),
    ]);
    const newer = release(repo, [unit("intentional", "0.7.0")]);
    // The older saga's first call to GitHub, to create its release check,
    // does not answer until the newer release has been built.
    let resume;
    const paused = new Promise((resolve) => {
      resume = resolve;
    });
    const publish = older.github.publishReleaseCheck.bind(older.github);
    older.github.publishReleaseCheck = async (request) => {
      await paused;
      return publish(request);
    };
    const olderStarted = older.send(older.releaseStarted(4001));
    await new Promise((resolve) => setImmediate(resolve));

    await newer.send(newer.releaseStarted(4002));
    await newer.deliver();
    await newer.complete("built");
    assert.deepEqual(await orderGate(newer), {
      gate: "release-order",
      state: "waiting",
      waitsFor: older.releaseId,
    });
    assert.equal(await stepState(newer, "deployed:production"), "expected");

    resume();
    await olderStarted;
    await repo.deliver();
    assert.deepEqual(
      (await repo.index.list()).map((summary) => summary.releaseId),
      [older.releaseId, newer.releaseId],
    );
    await older.complete("built");
    await repo.deliver();
    assert.equal((await orderGate(older)).state, "open");
  });

  test("a release whose start was interrupted keeps its place when a run's verification reaches it first", async () => {
    const repo = repository();
    const older = release(repo, [
      unit("intentional", "0.6.0"),
      unit("action", "1.4.0", "action@1.4.0"),
    ]);
    const newer = release(repo, [unit("intentional", "0.7.0")]);
    await interruptStart(repo, older);
    // Before the consumer delivers the start again, a maintainer runs the
    // build by hand, and its run asks to verify its dispatch. The older
    // saga's first call to GitHub does not answer until the newer release
    // has registered.
    const resume = pauseChecks(older);
    const verifying = older.verify({ step: "built", runId: 7001 });
    const projecting = older.saga.project();
    await new Promise((resolve) => setImmediate(resolve));
    await newer.send(newer.releaseStarted(4002));
    await newer.deliver();
    resume();
    await projecting;
    assert.deepEqual(await verifying, {
      answer: "stop",
      reason: "the run does not match the release step's dispatch",
    });
    assert.deepEqual(
      (await repo.index.list()).map((summary) => summary.releaseId),
      [older.releaseId, newer.releaseId],
    );
    await newer.complete("built");
    assert.deepEqual(await orderGate(newer), {
      gate: "release-order",
      state: "waiting",
      waitsFor: older.releaseId,
    });
  });

  describe("after an interrupted start, nothing goes out until the index has the release", () => {
    // Everything that can reach a saga between a start interrupted after its
    // first save and the consumer's next delivery of it. Each is followed by
    // the saga's host settling it, as its Durable Object does after every
    // call and on its alarm.
    const entries = {
      "the consumer delivers the start again": (w, started) => w.send(started),
      "a run started by hand verifies its dispatch": (w) =>
        w.verify({ step: "built", runId: 7001 }),
      "a run started by hand reports its step": (w) =>
        w.send(w.failed("built", 7001)),
      "abandon.yml run by hand reports the release abandoned": (w) =>
        w.send(
          w.fromWorkflow("ReleaseAbandoned", 7002, 1, "abandon.yml", {
            body: {},
          }),
        ),
      "a webhook reports a press on the release check": (w) =>
        w.send(w.press("RetryRequested", "delivery-retry")),
      "a reminder arrives": (w) =>
        w.send(
          w.envelope({
            id: `${w.releaseId}:Reminder:release-order:index-1`,
            kind: "event",
            type: "Reminder",
            body: { gate: "release-order" },
          }),
        ),
      "a command arrives": (w) =>
        w.send(
          w.envelope({
            id: `${w.releaseId}:built:DispatchStep:1`,
            kind: "command",
            type: "DispatchStep",
            step: "built",
            body: {
              workflow: "release.yml",
              ref: "0.6.0",
              inputs: { release: "0.6.0", step: "built" },
            },
          }),
        ),
      "a supersession arrives": (w) => w.send(w.superseded("812345678/0.7.0")),
      "the host's alarm settles the saga": () => undefined,
    };

    const waitsForTheIndex = new Set([
      "a reminder arrives",
      "a command arrives",
    ]);

    /** The release's calls out, in order: the index, GitHub and the queue. */
    const watch = (repo, w) => {
      const calls = [];
      const changed = repo.index.releaseChanged.bind(repo.index);
      repo.index.releaseChanged = async (summary) => {
        if (summary.releaseId === w.releaseId) calls.push("index");
        return changed(summary);
      };
      for (const method of [
        "dispatchWorkflow",
        "rerunFailedJobs",
        "readRun",
        "publishReleaseCheck",
      ]) {
        const call = w.github[method].bind(w.github);
        w.github[method] = async (request) => {
          calls.push(`github:${method}`);
          return call(request);
        };
      }
      const flush = w.store.flush.bind(w.store);
      w.store.flush = async () => {
        if (w.store.outbox.length > 0) calls.push("queue");
        return flush();
      };
      return calls;
    };

    const interrupted = async () => {
      const repo = repository();
      const w = release(repo, [unit("intentional", "0.6.0")]);
      const started = await interruptStart(repo, w);
      return { repo, w, started };
    };

    for (const [name, enter] of Object.entries(entries)) {
      test(`${name}: the release registers before any call to GitHub or the queue`, async () => {
        const { repo, w, started } = await interrupted();
        const calls = watch(repo, w);
        await enter(w, started);
        assert.equal(await w.saga.project(), true);
        assert.equal(calls[0], "index", calls.join(", "));
        assert.ok(
          calls.some((call) => call === "github:publishReleaseCheck"),
          "its effects then go out",
        );
        assert.deepEqual(
          (await repo.index.list()).map((summary) => summary.releaseId),
          [w.releaseId],
        );
      });

      test(`${name}: with the index unreachable, nothing goes out until it can register`, async () => {
        const { repo, w, started } = await interrupted();
        const calls = watch(repo, w);
        repo.unreachable = true;
        if (waitsForTheIndex.has(name))
          // It would call out while handled, so it is not applied: the queue
          // delivers it again.
          await assert.rejects(enter(w, started), /has not registered/);
        else await enter(w, started);
        assert.equal(await w.saga.project(), false);
        assert.deepEqual(calls, []);
        assert.deepEqual(w.queue, []);
        assert.deepEqual(w.github.checks, []);
        assert.deepEqual(await repo.index.list(), []);

        repo.unreachable = false;
        assert.equal(await w.saga.project(), true);
        assert.equal(calls[0], "index", calls.join(", "));
        assert.deepEqual(
          (await repo.index.list()).map((summary) => summary.releaseId),
          [w.releaseId],
        );
      });
    }
  });

  test("a release whose saga cannot reach the index to register it is placed when the index first hears of it", async () => {
    const repo = repository();
    const older = release(repo, [unit("intentional", "0.6.0")]);
    const newer = release(repo, [unit("intentional", "0.7.0")]);
    // The older release starts first, but its saga cannot reach the index to
    // register it until the newer one has registered.
    repo.unreachable = true;
    await start(repo, older);
    assert.deepEqual(older.github.dispatches, [], "nothing goes out yet");
    repo.unreachable = false;
    await start(repo, newer);
    // The older saga's host settles it again: it registers, then sends what
    // it held.
    assert.equal(await older.saga.project(), true);
    await repo.deliver();
    await older.complete("built");
    await repo.deliver();
    assert.deepEqual(
      (await repo.index.list()).map((summary) => summary.releaseId),
      [newer.releaseId, older.releaseId],
    );
    assert.equal((await orderGate(older)).state, "refused");
    assert.equal(await stepState(older, "deployed:production"), "expected");
  });

  test("a newer release supersedes both a late older release and the release before it", async () => {
    const repo = repository();
    const second = release(repo, [unit("intentional", "0.7.0")]);
    const late = release(repo, [unit("intentional", "0.6.0")]);
    const third = release(repo, [unit("intentional", "0.8.0")]);
    await start(repo, second);
    await start(repo, late);
    await late.complete("built");
    await repo.deliver();
    assert.equal((await orderGate(late)).state, "refused");

    await start(repo, third);
    for (const w of [second, late]) {
      const status = await w.status();
      assert.equal(status.state, "superseded");
      assert.equal(status.supersededBy, third.releaseId);
    }
    await third.complete("built");
    await repo.deliver();
    assert.equal(await stepState(third, "deployed:production"), "dispatched");
  });
});

describe("what the index keeps", () => {
  // Each release also carries a unit of its own, so none supersedes another.
  const summary = (releaseId, version, fields = {}) => ({
    releaseId: `812345678/${releaseId}`,
    repositoryId: 812345678,
    repositoryOwnerId: 190123456,
    state: "open",
    units: [
      unit("intentional", version),
      unit(`docs-${releaseId}`, "1.0.0", `docs-${releaseId}@1.0.0`),
    ],
    startedAt: "2026-12-05T12:00:00.000Z",
    releaseRunInProgress: false,
    ...fields,
  });
  const index = () => {
    const store = new MemoryIndexStore(() => {});
    const releases = new RepositoryReleases(
      store,
      () => new Date("2026-12-05T12:00:00Z"),
    );
    return { store, releases };
  };

  test("a summary the saga sent before a later one changes nothing when it arrives after it", async () => {
    const { store, releases } = index();
    await releases.releaseChanged(summary("0.6.0", "0.6.0"));
    await releases.releaseChanged(
      summary("0.6.0", "0.6.0", { releaseRunInProgress: true }),
    );
    await releases.releaseChanged(summary("0.6.1", "0.6.1"));
    assert.equal(
      (await releases.releaseOrder("812345678/0.6.1")).state,
      "waiting",
    );

    const ended = summary("0.6.0", "0.6.0", {
      state: "abandoned",
      releaseRunInProgress: true,
    });
    const finished = { ...ended, releaseRunInProgress: false };
    await releases.releaseChanged(ended);
    await releases.releaseChanged(finished);
    assert.equal(
      store.sent.length,
      1,
      "the run's end reminds the waiting release",
    );
    // Late copies of earlier summaries.
    await releases.releaseChanged(ended);
    await releases.releaseChanged(
      summary("0.6.0", "0.6.0", { releaseRunInProgress: true }),
    );
    await releases.releaseChanged(finished);
    assert.deepEqual((await releases.list())[0], finished);
    assert.equal(store.sent.length, 1, "nothing reminds twice");
    assert.deepEqual(await releases.releaseOrder("812345678/0.6.1"), {
      state: "open",
    });
  });

  test("only releases that wait at release-order and share a unit are reminded", async () => {
    const { store, releases } = index();
    await releases.releaseChanged(summary("0.6.0", "0.6.0"));
    await releases.releaseChanged({
      ...summary("action@1.0.0", "1.0.0"),
      units: [unit("action", "1.0.0", "action@1.0.0")],
    });
    await releases.releaseChanged(summary("0.6.1", "0.6.1"));
    await releases.releaseChanged(summary("0.6.2", "0.6.2"));
    assert.equal(
      (await releases.releaseOrder("812345678/action@1.0.0")).state,
      "open",
    );
    assert.equal(
      (await releases.releaseOrder("812345678/0.6.2")).state,
      "waiting",
    );
    await releases.releaseChanged({
      ...summary("action@1.0.0", "1.0.0", { state: "completed" }),
      units: [unit("action", "1.0.0", "action@1.0.0")],
    });
    assert.deepEqual(store.sent, [], "0.6.2 carries no unit of action@1.0.0");
    await releases.releaseChanged(
      summary("0.6.0", "0.6.0", { state: "completed" }),
    );
    assert.deepEqual(
      store.sent.map((message) => message.id),
      ["812345678/0.6.2:Reminder:release-order:812345678/0.6.0"],
      "0.6.1 has not asked, so it does not wait at the gate",
    );
  });

  test("lists the repository's releases in the order it learned of them, with their check runs", async () => {
    const { releases } = index();
    await releases.releaseChanged(
      summary("0.7.0", "0.7.0", { checkRunId: 9001 }),
    );
    await releases.releaseChanged(summary("0.6.0", "0.6.0"));
    await releases.releaseChanged(
      summary("0.7.0", "0.7.0", { checkRunId: 9002 }),
    );
    const listed = await releases.list();
    assert.deepEqual(
      listed.map((s) => [s.releaseId, s.checkRunId]),
      [
        ["812345678/0.7.0", 9002],
        ["812345678/0.6.0", undefined],
      ],
    );
  });
});

describe("the rules", () => {
  const at = (
    releaseId,
    units,
    state = "open",
    releaseRunInProgress = false,
  ) => ({
    releaseId: `812345678/${releaseId}`,
    repositoryId: 812345678,
    repositoryOwnerId: 190123456,
    state,
    units,
    startedAt: "2026-12-05T12:00:00.000Z",
    releaseRunInProgress,
  });

  test("versions follow Semantic Versioning 2.0.0 precedence", () => {
    const ordered = [
      "0.9.0",
      "0.10.0",
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
      "1.0.1",
      "1.1.0",
      "2.0.0",
      "18446744073709551616.0.0",
    ];
    for (let i = 0; i < ordered.length; i += 1)
      for (let j = 0; j < ordered.length; j += 1)
        assert.equal(
          Math.sign(compareVersions(ordered[i], ordered[j])),
          Math.sign(i - j),
          `${ordered[i]} against ${ordered[j]}`,
        );
    assert.equal(compareVersions("1.0.0+build.1", "1.0.0+build.2"), 0);
    assert.equal(compareVersions("1.0.0-rc.1+build", "1.0.0-rc.1"), 0);
    assert.throws(() => compareVersions("v1.0.0", "1.0.0"), /not a Semantic/);
  });

  test("a newer version of a unit before the release refuses it, whatever else waits", () => {
    const release = at("a@1.0.0", [unit("a", "1.0.0"), unit("b", "2.0.0")]);
    const answer = releaseOrder(release, [
      at("b@3.0.0", [unit("b", "3.0.0")], "abandoned"),
      at("a@0.9.0", [unit("a", "0.9.0")]),
    ]);
    assert.equal(answer.state, "refused");
    assert.equal(answer.newer, "812345678/b@3.0.0");
  });

  test("the same version of a unit before the release holds it like an older one", () => {
    const release = at("a@1.0.0", [unit("a", "1.0.0")]);
    assert.deepEqual(
      releaseOrder(release, [at("a@1.0.0-x", [unit("a", "1.0.0")])]),
      {
        state: "waiting",
        waitsFor: "812345678/a@1.0.0-x",
      },
    );
    assert.deepEqual(
      releaseOrder(release, [
        at("a@1.0.0-x", [unit("a", "1.0.0")], "completed"),
      ]),
      { state: "open" },
    );
  });

  test("a release of units no earlier release carries is next", () => {
    const release = at("b@1.0.0", [unit("b", "1.0.0")]);
    assert.deepEqual(
      releaseOrder(release, [at("a@2.0.0", [unit("a", "2.0.0")])]),
      {
        state: "open",
      },
    );
  });

  test("supersession needs every unit of an open release at a newer version", () => {
    const older = at("a@1.0.0", [unit("a", "1.0.0"), unit("b", "1.0.0")]);
    const newer = (a, b) => at(`a@${a}`, [unit("a", a), unit("b", b)]);
    assert.equal(supersedes(newer("1.1.0", "1.0.1"), older), true);
    assert.equal(supersedes(newer("1.1.0", "1.0.0"), older), false);
    assert.equal(supersedes(at("a@1.1.0", [unit("a", "1.1.0")]), older), false);
    assert.equal(
      supersedes(newer("1.1.0", "1.0.1"), { ...older, state: "abandoned" }),
      false,
    );
  });
});
