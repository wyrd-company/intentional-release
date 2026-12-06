import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { FIRST_REMINDER_SECONDS } from "../src/saga/saga.ts";
import { World } from "./support/saga-world.ts";

// Drives the release saga with messages, a fake GitHub, fake publish targets,
// a fake release index and a queue on a fake clock, against the rules in
// docs/technical-designs/release-orchestration.yml. Every message the tests
// send and the saga sends is checked against the message specification's
// envelope.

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

const DAY = 24 * 60 * 60;

const world = (shape) => {
  const w = new World(shape);
  w.check = (message) =>
    assert.ok(
      validEnvelope(message),
      `${message.id}: ${ajv.errorsText(validEnvelope.errors)}`,
    );
  const send = w.send.bind(w);
  w.send = (envelope) => {
    w.check(envelope);
    return send(envelope);
  };
  return w;
};

const chain = {
  environments: [
    { name: "staging", kind: "staging" },
    { name: "production", kind: "production" },
  ],
  targets: {
    "github-release": { kind: "github-release" },
    npm: { kind: "npm" },
    homebrew: { kind: "homebrew", follows: ["github-release"] },
  },
  announced: true,
};

const start = async (w) => {
  assert.deepEqual(await w.send(w.releaseStarted()), { outcome: "applied" });
  await w.deliver();
  return w;
};

const smokeTests = [
  "smoked:staging",
  "smoked:github-release",
  "smoked:npm",
  "smoked:homebrew",
];

/** Plays a release of `chain` up to its production and publish steps. */
const throughSmokeTests = async (w) => {
  await start(w);
  await w.completeAll("built", "staged:staging", ...smokeTests);
  return w;
};

const states = async (w, ...steps) => {
  const state = await w.state();
  return Object.fromEntries(steps.map((s) => [s, state.steps[s].state]));
};

const gateState = async (w, gate) => (await w.state()).gates[gate]?.state;

/** The steps and gates the saga holds a next reminder for. */
const scheduled = async (w) => {
  const state = await w.state();
  return [
    ...Object.values(state.steps)
      .filter((step) => step.reminder)
      .map((step) => step.name),
    ...Object.entries(state.gates)
      .filter(([, gate]) => gate.reminder)
      .map(([name]) => name),
  ];
};

describe("saga-state", () => {
  test("ReleaseStarted opens the saga with the plan, a record for each step and gate, and the check run", async () => {
    const w = await start(world(chain));
    const state = await w.state();
    assert.equal(state.state, "open");
    assert.equal(state.releaseId, "812345678/0.6.0");
    assert.equal(state.tag, "0.6.0");
    assert.deepEqual(state.plan, w.plan);
    assert.deepEqual(Object.keys(state.steps), Object.keys(w.plan.workflows));
    assert.deepEqual(
      Object.keys(state.gates),
      [
        "all-smoked",
        "release-order",
        "publish-verification:github-release",
        "publish-verification:npm",
        "publish-verification:homebrew",
        "release-complete",
      ],
      "one gate record per gate, one publish verification per target",
    );
    for (const [name, step] of Object.entries(state.steps)) {
      if (name === "built") continue;
      assert.equal(step.state, "expected", name);
    }
    const built = state.steps.built;
    assert.equal(built.state, "dispatched");
    assert.equal(built.attempts, 1);
    assert.deepEqual(
      built.runs.map((run) => run.id),
      [built.dispatch.runId],
    );
    assert.ok(built.reminder.at, "the time of the step's next reminder");
    assert.ok(w.store.applied.has("4001:1:ReleaseStarted"));
    assert.equal(state.check.id, 9001, "the release's current check run");
    assert.deepEqual(w.index.checkRuns, [9001]);
    assert.equal(w.index.summaries.at(-1).state, "open");
  });

  test("the saga answers a release's status from its storage", async () => {
    const w = await start(world(chain));
    const status = await w.status();
    assert.equal(status.conclusion, "in_progress");
    assert.deepEqual(status.actions, []);
    assert.equal(
      status.steps.find((s) => s.step === "built").state,
      "dispatched",
    );
    assert.deepEqual(w.github.lastCheck().status, status);
  });

  test("a message for a release that has not started changes nothing", async () => {
    const w = world(chain);
    const receipt = await w.send(w.failed("built", 5001));
    assert.equal(receipt.outcome, "ignored");
    assert.equal(await w.store.load(), undefined);
  });
});

describe("next-step-rule", () => {
  test("built is dispatched first, at the release's tag with its inputs", async () => {
    const w = await start(world(chain));
    assert.deepEqual(w.github.dispatches, [
      { workflow: "release.yml", ref: "0.6.0", step: "built" },
    ]);
  });

  test("steps follow their predecessors, and environments their chain order", async () => {
    const w = await start(
      world({
        environments: [
          { name: "qa", kind: "staging" },
          { name: "preview", kind: "staging" },
          { name: "eu", kind: "production" },
          { name: "us", kind: "production" },
        ],
        targets: { npm: { kind: "npm" } },
      }),
    );
    await w.complete("built");
    assert.deepEqual(w.github.stepsDispatched(), [
      "built",
      "staged:qa",
      "smoked:npm",
    ]);
    await w.completeAll("staged:qa", "smoked:qa");
    assert.equal((await w.step("staged:preview")).state, "dispatched");
    await w.completeAll("smoked:npm", "staged:preview");
    assert.equal(await gateState(w, "all-smoked"), "waiting");
    await w.complete("smoked:preview");
    assert.equal(await gateState(w, "all-smoked"), "open");
    assert.deepEqual(w.github.stepsDispatched().slice(-2).sort(), [
      "deployed:eu",
      "published:npm",
    ]);
    await w.completeAll("deployed:eu");
    assert.equal((await w.step("deployed:us")).state, "expected");
    await w.complete("smoked:eu");
    assert.equal((await w.step("deployed:us")).state, "dispatched");
  });

  test("two smoke steps that become ready together both have undelayed commands", async () => {
    const w = await start(
      world({
        targets: {
          "github-release": { kind: "github-release" },
          npm: { kind: "npm" },
        },
      }),
    );
    const runId = await w.dispatchedRun("built");
    assert.deepEqual(
      await w.saga.verify({ step: "built", runId, attempt: 1 }),
      {
        answer: "run",
      },
    );
    await w.send(w.succeeded("built", runId));

    const timing = (type) =>
      w.queue
        .filter(
          ({ body }) => body.type === type && body.step?.startsWith("smoked:"),
        )
        .map(({ body, dueAt }) => [body.step, (dueAt - w.clock) / 1000]);
    assert.deepEqual(timing("DispatchStep"), [
      ["smoked:github-release", 0],
      ["smoked:npm", 0],
    ]);
    assert.deepEqual(timing("Reminder"), [
      ["smoked:github-release", FIRST_REMINDER_SECONDS],
      ["smoked:npm", FIRST_REMINDER_SECONDS],
    ]);
  });

  test("a target that follows another is dispatched once the one it follows is verified", async () => {
    const w = await throughSmokeTests(world(chain));
    assert.deepEqual(
      await states(
        w,
        "deployed:production",
        "published:github-release",
        "published:npm",
        "published:homebrew",
      ),
      {
        "deployed:production": "dispatched",
        "published:github-release": "dispatched",
        "published:npm": "dispatched",
        "published:homebrew": "expected",
      },
    );
    await w.complete("published:github-release");
    await w.wait(60);
    assert.equal((await w.step("published:homebrew")).state, "expected");
    w.targets.answers.set("github-release", { state: "serving" });
    await w.wait(120);
    assert.equal(
      await gateState(w, "publish-verification:github-release"),
      "open",
    );
    assert.equal((await w.step("published:homebrew")).state, "dispatched");
  });

  test("applying the same state again dispatches nothing new", async () => {
    const w = await start(world(chain));
    await w.complete("built");
    const dispatched = w.github.stepsDispatched();
    const runId = await w.dispatchedRun("built");
    // The same event again, and another event that changes nothing.
    assert.deepEqual(await w.send(w.succeeded("built", runId)), {
      outcome: "duplicate",
    });
    assert.equal(
      (await w.send(w.succeeded("built", runId, 2))).outcome,
      "ignored",
    );
    await w.deliver();
    assert.deepEqual(w.github.stepsDispatched(), dispatched);
  });
});

describe("step-states", () => {
  test("at the Tracked level only the run that claimed the step counts", async () => {
    const w = await start(world(chain));
    const dispatched = await w.dispatchedRun("built");
    const byHand = 7001;
    assert.deepEqual(
      await w.saga.verify({ step: "built", runId: byHand, attempt: 1 }),
      {
        answer: "run",
      },
    );
    assert.deepEqual(
      await w.saga.verify({ step: "built", runId: dispatched, attempt: 1 }),
      {
        answer: "stop",
        reason: "another run of this release has claimed built",
      },
    );
    assert.equal(
      (await w.send(w.succeeded("built", dispatched))).outcome,
      "ignored",
    );
    const built = await w.step("built");
    assert.equal(built.state, "dispatched");
    assert.deepEqual(
      built.ignored.map((e) => e.runId),
      [dispatched],
    );
    assert.equal(built.run, byHand);
    await w.send(w.succeeded("built", byHand));
    assert.equal((await w.step("built")).state, "succeeded");
  });

  test("a run told to stop does not count when GitHub reports its working job as succeeded", async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    w.github.runs.set(runId, {
      status: "pending",
      attempt: 1,
      working: "success",
      report: "pending",
    });
    await w.wait(60);
    assert.equal((await w.step("built")).state, "dispatched");
    w.github.runs.get(runId).status = "completed";
    w.github.runs.get(runId).report = "skipped";
    await w.wait(120);
    const built = await w.step("built");
    assert.equal(built.state, "failed");
    assert.deepEqual(built.cause, { kind: "not-claimed", runId });
  });

  test("a step whose report was lost succeeds on GitHub's report of its working job", async () => {
    const w = await throughSmokeTests(world(chain));
    const runId = await w.dispatchedRun("published:npm");
    await w.saga.verify({ step: "published:npm", runId, attempt: 1 });
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "success",
      report: "failure",
    });
    const before = w.github.dispatches.length;
    await w.wait(60);
    const step = await w.step("published:npm");
    assert.equal(step.state, "succeeded");
    assert.equal(step.attempts, 1, "the step is not run again");
    assert.equal(w.github.dispatches.length, before);
    assert.ok(w.reminders().some((r) => r.subject === "npm"));
  });

  test("built succeeds only on its event, and fails when its report job ends without succeeding", async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    await w.saga.verify({ step: "built", runId, attempt: 1 });
    const run = {
      status: "pending",
      attempt: 1,
      working: "success",
      report: "pending",
    };
    w.github.runs.set(runId, run);
    await w.wait(60);
    run.report = "success";
    run.status = "completed";
    await w.wait(120);
    assert.equal(
      (await w.step("built")).state,
      "dispatched",
      "its event is on its way",
    );
    run.report = "failure";
    await w.wait(240);
    const built = await w.step("built");
    assert.equal(built.state, "failed");
    assert.deepEqual(built.cause, { kind: "report-lost" });
  });

  test("a run GitHub never started fails the step", async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    w.github.runs.set(runId, {
      status: "never-started",
      attempt: 1,
      working: "missing",
      report: "missing",
    });
    await w.wait(60);
    assert.deepEqual((await w.step("built")).cause, { kind: "never-started" });
  });

  test("the working job's failure fails the step, from its event or from GitHub", async () => {
    const w = await start(world(chain));
    await w.complete("built");
    const fromEvent = await w.dispatchedRun("staged:staging");
    await w.saga.verify({
      step: "staged:staging",
      runId: fromEvent,
      attempt: 1,
    });
    await w.send(w.failed("staged:staging", fromEvent, "cancelled"));
    assert.deepEqual((await w.step("staged:staging")).cause, {
      kind: "job",
      jobResult: "cancelled",
    });
    const fromGitHub = await w.dispatchedRun("smoked:npm");
    await w.saga.verify({ step: "smoked:npm", runId: fromGitHub, attempt: 1 });
    w.github.runs.set(fromGitHub, {
      status: "pending",
      attempt: 1,
      working: "failure",
      report: "pending",
    });
    await w.wait(60);
    assert.deepEqual((await w.step("smoked:npm")).cause, {
      kind: "job",
      jobResult: "failure",
    });
  });

  test("a succeeded step stays succeeded", async () => {
    const w = await start(world(chain));
    await w.complete("built");
    const runId = await w.dispatchedRun("built");
    assert.equal(
      (await w.send(w.failed("built", runId, "failure", 2))).outcome,
      "ignored",
    );
    assert.equal((await w.step("built")).state, "succeeded");
  });

  test("the first run to ask for a failed step claims it as a retry and moves it back to dispatched", async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    await w.saga.verify({ step: "built", runId, attempt: 1 });
    await w.send(w.failed("built", runId));
    const byHand = 7002;
    assert.deepEqual(
      await w.saga.verify({ step: "built", runId: byHand, attempt: 1 }),
      {
        answer: "run",
      },
    );
    const built = await w.step("built");
    assert.equal(built.state, "dispatched");
    assert.equal(built.claim, byHand);
    await w.send(w.succeeded("built", byHand));
    assert.equal((await w.step("built")).state, "succeeded");
  });

  test("a gate holds a run started by hand as it holds a dispatch", async () => {
    const w = await start(world(chain));
    assert.deepEqual(
      await w.saga.verify({
        step: "deployed:production",
        runId: 7003,
        attempt: 1,
      }),
      {
        answer: "stop",
        reason: "deployed:production waits at the gate all-smoked",
      },
    );
    assert.deepEqual(
      await w.saga.verify({ step: "smoked:staging", runId: 7004, attempt: 1 }),
      {
        answer: "stop",
        reason: "smoked:staging has not been dispatched",
      },
    );
  });

  test("at the Versioned level the step's run is the one its dispatch's response named", async () => {
    const w = await start(world({ ...chain, level: "versioned" }));
    const runId = await w.dispatchedRun("built");
    assert.equal((await w.step("built")).run, runId);
    assert.equal((await w.send(w.succeeded("built", 7005))).outcome, "ignored");
    await w.send(w.succeeded("built", runId));
    assert.equal((await w.step("built")).state, "succeeded");
  });

  test("at the Versioned level, with no run recorded, the first run to report counts", async () => {
    const w = world({ ...chain, level: "versioned" });
    w.github.dispatchAnswers.push({ outcome: "unknown", message: "timed out" });
    await start(w);
    assert.equal((await w.step("built")).cause.kind, "dispatch-unconfirmed");
    await w.send(w.succeeded("built", 7006));
    const built = await w.step("built");
    assert.equal(built.state, "succeeded");
    assert.equal(built.run, 7006);
  });
});

describe("gates", () => {
  test("all-smoked waits for every staging deployment and smoke test", async () => {
    const w = await start(world(chain));
    await w.completeAll(
      "built",
      "staged:staging",
      "smoked:staging",
      "smoked:npm",
    );
    assert.equal(await gateState(w, "all-smoked"), "waiting");
    assert.equal((await w.step("deployed:production")).state, "expected");
    assert.equal((await w.step("published:npm")).state, "expected");
    const status = await w.status();
    assert.deepEqual(
      status.steps
        .filter((s) => s.step.startsWith("smoked:"))
        .map((s) => [s.step, s.state]),
      [
        ["smoked:staging", "succeeded"],
        ["smoked:production", "expected"],
        ["smoked:github-release", "dispatched"],
        ["smoked:npm", "succeeded"],
        ["smoked:homebrew", "dispatched"],
      ],
    );
    await w.completeAll("smoked:github-release", "smoked:homebrew");
    assert.equal(await gateState(w, "all-smoked"), "open");
  });

  test("a publish target's verification opens once the target serves the version", async () => {
    const w = await throughSmokeTests(world(chain));
    await w.complete("published:npm");
    assert.equal(await gateState(w, "publish-verification:npm"), "waiting");
    w.targets.answers.set("npm", { state: "serving" });
    await w.wait(60);
    assert.equal(await gateState(w, "publish-verification:npm"), "open");
    assert.deepEqual(w.targets.staged.npm, {
      files: [{ name: "npm.tgz", sha256: "a".repeat(64) }],
    });
  });

  test("a checksum that differs refuses the target's verification and holds what follows", async () => {
    const w = await throughSmokeTests(world(chain));
    await w.completeAll(
      "deployed:production",
      "smoked:production",
      "published:github-release",
    );
    w.targets.answers.set("github-release", {
      state: "mismatch",
      cause: "the served checksum differs from the staged file's",
    });
    await w.wait(60);
    const state = await w.state();
    assert.equal(
      state.gates["publish-verification:github-release"].state,
      "refused",
    );
    assert.equal(state.steps["published:github-release"].state, "succeeded");
    assert.equal(state.steps["published:homebrew"].state, "expected");
    assert.equal(state.steps.announced.state, "expected");
    const status = w.github.lastCheck().status;
    assert.equal(status.conclusion, "failure");
    assert.deepEqual(status.actions, ["abandon"], "Abandon, not Retry");
    assert.equal(
      status.gates.find((g) => g.target === "github-release").cause,
      "the served checksum differs from the staged file's",
    );
  });

  test("release-complete opens once production and every publish verification succeeded, and the announcement follows", async () => {
    const w = await throughSmokeTests(world(chain));
    for (const target of ["github-release", "npm", "homebrew"])
      w.targets.answers.set(target, { state: "serving" });
    await w.completeAll(
      "deployed:production",
      "published:github-release",
      "published:npm",
    );
    await w.wait(60);
    await w.complete("published:homebrew");
    await w.wait(60);
    assert.equal(await gateState(w, "release-complete"), "waiting");
    assert.equal((await w.step("announced")).state, "expected");
    await w.complete("smoked:production");
    assert.equal(await gateState(w, "release-complete"), "open");
    assert.equal((await w.step("announced")).state, "dispatched");
  });

  test("production and publish steps wait at release-order until the index says the release is next", async () => {
    const w = world(chain);
    w.index.order = { state: "waiting", waitsFor: "812345678/0.5.2" };
    await throughSmokeTests(w);
    assert.equal((await w.step("deployed:production")).state, "expected");
    const gate = (await w.status()).gates.find(
      (g) => g.gate === "release-order",
    );
    assert.deepEqual(gate, {
      gate: "release-order",
      state: "waiting",
      waitsFor: "812345678/0.5.2",
    });
    w.index.order = { state: "open" };
    await w.send(
      w.envelope({
        id: "812345678/0.6.0:Reminder:release-order:index-1",
        kind: "event",
        type: "Reminder",
        body: { gate: "release-order" },
      }),
    );
    assert.equal((await w.step("deployed:production")).state, "dispatched");
  });

  test("ReleaseStarted registers the release with its index before the saga calls GitHub or sends anything", async () => {
    const w = world(chain);
    const calls = [];
    const changed = w.index.releaseChanged.bind(w.index);
    w.index.releaseChanged = async (summary) => {
      calls.push("index");
      return changed(summary);
    };
    const publish = w.github.publishReleaseCheck.bind(w.github);
    w.github.publishReleaseCheck = async (request) => {
      calls.push("github");
      return publish(request);
    };
    const check = w.check;
    w.check = (message) => {
      // The world checks the message it delivers, too.
      if (message.type !== "ReleaseStarted")
        calls.push(`queue:${message.type}`);
      check(message);
    };
    await w.send(w.releaseStarted());
    assert.deepEqual(calls, [
      "index",
      "queue:DispatchStep",
      "queue:Reminder",
      "github",
      "index",
    ]);
  });

  test("a start whose save failed resumes when ReleaseStarted comes again, registering before it dispatches", async () => {
    const w = world(chain);
    const calls = [];
    const changed = w.index.releaseChanged.bind(w.index);
    let reachable = false;
    w.index.releaseChanged = async (summary) => {
      calls.push("index");
      if (!reachable) throw new Error("the release index is unreachable");
      return changed(summary);
    };
    const check = w.check;
    w.check = (message) => {
      if (message.type !== "ReleaseStarted")
        calls.push(`queue:${message.type}`);
      check(message);
    };
    // The start's save of its first dispatch fails, and the index could not
    // be reached either.
    const save = w.store.save.bind(w.store);
    let failures = 1;
    w.store.save = async (state, effects) => {
      if (effects?.outbox?.length && failures > 0) {
        failures -= 1;
        throw new Error("storage is unavailable");
      }
      return save(state, effects);
    };
    const started = w.releaseStarted();
    await assert.rejects(w.send(started), /storage is unavailable/);
    assert.deepEqual(w.queue, []);

    reachable = true;
    calls.length = 0;
    assert.deepEqual(await w.send(started), {
      outcome: "ignored",
      reason: "the release has already started",
    });
    assert.deepEqual(calls.slice(0, 2), ["index", "queue:DispatchStep"]);
    await w.deliver();
    assert.deepEqual(w.github.stepsDispatched(), ["built"]);
    assert.equal(w.index.summaries[0].releaseId, w.releaseId);
    assert.deepEqual(await w.send(started), { outcome: "duplicate" });
  });

  test("verification answers no run, and accepts no claim, until the index has the release; then the release dispatches once", async () => {
    const w = world({
      environments: [
        { name: "staging", kind: "staging" },
        { name: "production", kind: "production" },
      ],
    });
    // The index cannot be reached to register the release.
    const changed = w.index.releaseChanged.bind(w.index);
    w.index.releaseChanged = async () => {
      throw new Error("the release index is unreachable");
    };
    await w.send(w.releaseStarted());
    await w.deliver();
    assert.equal((await w.step("built")).state, "dispatched");

    // A maintainer runs the build by hand. Its verification gets no answer,
    // so its working job does nothing yet and asks again; its report changes
    // nothing. So the staging deployment is not dispatched, and a run of it
    // by hand is told to stop.
    await assert.rejects(
      w.saga.verify({ step: "built", runId: 7001, attempt: 1 }),
      /has not registered/,
    );
    await w.send(w.succeeded("built", 7001));
    assert.deepEqual(
      await w.saga.verify({ step: "staged:staging", runId: 7002, attempt: 1 }),
      { answer: "stop", reason: "staged:staging has not been dispatched" },
    );
    const built = await w.step("built");
    assert.equal(built.state, "dispatched");
    assert.equal(built.claim, undefined);
    assert.equal(built.run, undefined);
    assert.equal((await w.step("staged:staging")).claim, undefined);
    assert.equal((await w.step("staged:staging")).state, "expected");
    assert.deepEqual(w.queue, []);
    assert.deepEqual(w.github.dispatches, []);
    assert.deepEqual(w.github.checks, []);

    // The index is reachable again, and the saga's host settles it: the
    // release registers and its held dispatch goes out, once.
    w.index.releaseChanged = changed;
    assert.equal(await w.saga.project(), true);
    await w.deliver();
    assert.deepEqual(w.github.stepsDispatched(), ["built"]);
    // The dispatch's run claims the step and does the build. The run by hand
    // reported its attempt finished, so asking again it is told to stop.
    const dispatched = await w.dispatchedRun("built");
    assert.deepEqual(
      await w.saga.verify({ step: "built", runId: dispatched, attempt: 1 }),
      { answer: "run" },
    );
    assert.deepEqual(
      await w.saga.verify({ step: "built", runId: 7001, attempt: 1 }),
      { answer: "stop", reason: "attempt 1 of run 7001 has finished" },
    );
    await w.send(w.succeeded("built", dispatched));
    await w.deliver();
    assert.equal((await w.step("built")).state, "succeeded");
    assert.deepEqual(w.github.stepsDispatched(), ["built", "staged:staging"]);
  });

  test("release-order is not asked until the index has the release, even when a Versioned run reports by hand", async () => {
    const w = world({
      level: "versioned",
      environments: [{ name: "production", kind: "production" }],
    });
    // The index cannot be reached to register the release, though it would
    // answer release-order.
    const changed = w.index.releaseChanged.bind(w.index);
    w.index.releaseChanged = async () => {
      throw new Error("the release index is unreachable");
    };
    await w.send(w.releaseStarted());
    await w.deliver();
    // At the Versioned level a run does its work without asking, and the
    // first to report for a step counts: a build run by hand succeeds.
    await w.send(w.succeeded("built", 7001));
    assert.equal((await w.step("built")).state, "succeeded");
    assert.equal(await gateState(w, "all-smoked"), "open");
    assert.equal(w.index.asked, 0);
    assert.equal(await gateState(w, "release-order"), "waiting");
    assert.deepEqual(w.queue, []);
    assert.deepEqual(w.github.dispatches, []);

    w.index.releaseChanged = changed;
    assert.equal(await w.saga.project(), true);
    await w.deliver();
    assert.equal(w.index.asked, 1);
    assert.equal(await gateState(w, "release-order"), "open");
    assert.deepEqual(w.github.stepsDispatched(), ["deployed:production"]);
  });

  test("a release with nothing to promote completes and announces only once release-order opens", async () => {
    const w = await start(world({ announced: true }));
    w.index.order = { state: "waiting", waitsFor: "812345678/0.5.2" };
    await w.complete("built");
    assert.equal(await gateState(w, "all-smoked"), "open");
    assert.equal(await gateState(w, "release-complete"), "waiting");
    assert.equal((await w.step("announced")).state, "expected");
    w.index.order = { state: "open" };
    await w.send(
      w.envelope({
        id: "812345678/0.6.0:Reminder:release-order:index-1",
        kind: "event",
        type: "Reminder",
        body: { gate: "release-order" },
      }),
    );
    assert.equal(await gateState(w, "release-complete"), "open");
    assert.equal((await w.step("announced")).state, "dispatched");
  });
});

describe("reminders", () => {
  test("a publish target is checked again with a doubling delay, up to 24 hours", async () => {
    const w = await throughSmokeTests(world(chain));
    await w.complete("published:npm");
    const delays = [];
    for (let i = 0; i < 14; i += 1) {
      const reminder = w.reminders().find((r) => r.subject === "npm");
      delays.push(reminder.delaySeconds);
      await w.wait(reminder.delaySeconds);
    }
    assert.deepEqual(delays, [
      60,
      120,
      240,
      480,
      960,
      1920,
      3840,
      7680,
      15360,
      30720,
      61440,
      DAY,
      DAY,
      DAY,
    ]);
    assert.equal(w.targets.checks.filter((t) => t === "npm").length, 14);
    assert.equal(
      await gateState(w, "publish-verification:npm"),
      "waiting",
      "waiting is not failing",
    );
  });

  test("follow-ups of a running step continue with a growing delay, up to an hour", async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    await w.saga.verify({ step: "built", runId, attempt: 1 });
    const delays = [];
    for (let i = 0; i < 8; i += 1) {
      const reminder = w.reminders().find((r) => r.subject === "built");
      delays.push(reminder.delaySeconds);
      await w.wait(reminder.delaySeconds);
    }
    assert.deepEqual(delays, [60, 120, 240, 480, 960, 1920, 3600, 3600]);
    assert.ok(w.github.reads.every((id) => id === runId));
    assert.equal((await w.step("built")).state, "dispatched");
  });

  test("a reminder whose step changed state since it was sent is dropped", async () => {
    const w = await start(world(chain));
    const [reminder] = w.queue.filter((m) => m.body.type === "Reminder");
    await w.complete("built");
    const reads = w.github.reads.length;
    assert.deepEqual(await w.send(reminder.body), {
      outcome: "ignored",
      reason: "the reminder is stale",
    });
    assert.equal(w.github.reads.length, reads);
  });

  test("a rate-limited dispatch is delayed with a reminder instead of failing the step", async () => {
    const w = world(chain);
    w.github.dispatchAnswers.push({
      outcome: "rate-limited",
      retryAfterSeconds: 600,
    });
    await start(w);
    const built = await w.step("built");
    assert.equal(built.state, "dispatched");
    assert.equal(built.dispatch.outcome, "deferred");
    assert.equal(built.reminder.delaySeconds, 600);
    await w.wait(60);
    assert.deepEqual(w.github.stepsDispatched(), ["built"]);
    await w.wait(540);
    assert.deepEqual(w.github.stepsDispatched(), ["built", "built"]);
    assert.equal((await w.step("built")).dispatch.outcome, "started");
  });

  test("at the Tracked level a dispatch whose answer was lost is dispatched again", async () => {
    const w = world(chain);
    w.github.dispatchAnswers.push({
      outcome: "unknown",
      message: "no response",
    });
    await start(w);
    assert.equal((await w.step("built")).state, "dispatched");
    await w.wait(60);
    const built = await w.step("built");
    assert.equal(built.attempts, 2);
    assert.equal(
      built.dispatch.commandId,
      "812345678/0.6.0:built:DispatchStep:2",
    );
    assert.deepEqual(w.github.stepsDispatched(), ["built", "built"]);
  });

  test("at the Versioned level a dispatch GitHub did not confirm fails the step, and Retry leaves it", async () => {
    const w = world({ ...chain, level: "versioned" });
    w.github.dispatchAnswers.push({
      outcome: "unknown",
      message: "no response",
    });
    await start(w);
    const status = w.github.lastCheck().status;
    assert.equal(status.conclusion, "failure");
    assert.deepEqual(status.actions, ["abandon"]);
    assert.match(status.steps[0].cause, /look for the step's run in GitHub/);
    assert.equal(
      (await w.send(w.press("RetryRequested", "d-1"))).outcome,
      "ignored",
    );
    assert.deepEqual(w.github.stepsDispatched(), ["built"]);
  });

  test("a workflow missing from the default branch fails the step with that cause", async () => {
    const w = world(chain);
    w.github.dispatchAnswers.push({
      outcome: "workflow-not-found",
      message: "release.yml",
    });
    await start(w);
    assert.deepEqual((await w.step("built")).cause, {
      kind: "workflow-not-found",
      message: "release.yml",
    });
  });
});

describe("failure-and-retry", () => {
  test("a failed step holds the release; the check offers Retry and Abandon", async () => {
    const w = await start(world(chain));
    await w.complete("built");
    const runId = await w.dispatchedRun("staged:staging");
    await w.saga.verify({ step: "staged:staging", runId, attempt: 1 });
    await w.send(w.failed("staged:staging", runId));
    await w.completeAll(...smokeTests.slice(1));
    assert.equal((await w.step("smoked:staging")).state, "expected");
    assert.equal(await gateState(w, "all-smoked"), "waiting");
    assert.equal((await w.step("deployed:production")).state, "expected");
    const { status } = w.github.lastCheck();
    assert.equal(status.conclusion, "failure");
    assert.deepEqual(status.actions, ["retry", "abandon"]);
    const staged = status.steps.find((s) => s.step === "staged:staging");
    assert.equal(staged.cause, "the working job ended failure");
    assert.equal(staged.runId, runId);
  });

  test("Retry re-runs the failed jobs of the step's run, keeps its claim, and the release continues", async () => {
    const w = await start(world(chain));
    await w.complete("built");
    const runId = await w.dispatchedRun("staged:staging");
    await w.saga.verify({ step: "staged:staging", runId, attempt: 1 });
    await w.send(w.failed("staged:staging", runId));
    const failedCheck = w.github.lastCheck().checkRunId ?? 9001;
    await w.send(w.press("RetryRequested", "delivery-1"));
    await w.deliver();
    assert.deepEqual(w.github.reruns, [runId]);
    const step = await w.step("staged:staging");
    assert.equal(step.state, "dispatched");
    assert.equal(step.claim, runId, "the re-run keeps the claim");
    assert.equal(
      step.dispatch.commandId,
      "812345678/0.6.0:staged:staging:RerunStep:2",
    );
    assert.deepEqual(
      await w.saga.verify({ step: "staged:staging", runId, attempt: 2 }),
      {
        answer: "run",
      },
    );
    await w.send(w.succeeded("staged:staging", runId, 2));
    await w.deliver();
    assert.equal((await w.step("smoked:staging")).state, "dispatched");
    assert.deepEqual(
      w.github.stepsDispatched().filter((s) => s === "built"),
      ["built"],
    );
    const newCheck = (await w.state()).check.id;
    assert.notEqual(
      newCheck,
      failedCheck,
      "the release moved on under a new check run",
    );
    assert.ok(w.index.checkRuns.includes(newCheck));
  });

  test("a late event from before the re-run does not fail the step again", async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    await w.saga.verify({ step: "built", runId, attempt: 1 });
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "failure",
      report: "success",
    });
    await w.wait(60);
    assert.equal((await w.step("built")).state, "failed");
    await w.send(w.press("RetryRequested", "delivery-2"));
    await w.deliver();
    assert.equal(
      (await w.send(w.failed("built", runId, "failure", 1))).outcome,
      "ignored",
    );
    assert.equal((await w.step("built")).state, "dispatched");
  });

  test("Retry dispatches again a step whose run is older than 30 days, and clears its claim", async () => {
    const w = await start(world(chain));
    await w.complete("built");
    const runId = await w.dispatchedRun("staged:staging");
    await w.saga.verify({ step: "staged:staging", runId, attempt: 1 });
    await w.send(w.failed("staged:staging", runId));
    w.clock += 31 * DAY * 1000;
    await w.send(w.press("RetryRequested", "delivery-3"));
    await w.deliver();
    assert.deepEqual(w.github.reruns, []);
    const step = await w.step("staged:staging");
    assert.equal(step.claim, undefined);
    assert.notEqual(step.dispatch.runId, runId);
    assert.equal(
      (await w.saga.verify({ step: "staged:staging", runId, attempt: 1 }))
        .answer,
      "stop",
      "the old run's failed attempt has finished",
    );
    assert.deepEqual(
      await w.saga.verify({
        step: "staged:staging",
        runId: step.dispatch.runId,
        attempt: 1,
      }),
      { answer: "run" },
      "the first run of the new dispatch to ask claims the step",
    );
  });

  test("Retry dispatches again a step whose run completed without claiming it", async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "success",
      report: "skipped",
    });
    await w.wait(60);
    await w.send(w.press("RetryRequested", "delivery-4"));
    await w.deliver();
    assert.deepEqual(w.github.reruns, []);
    assert.deepEqual(w.github.stepsDispatched(), ["built", "built"]);
  });

  test("a lost build report is re-run without building again; after 30 days the release holds for Abandon", async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    await w.saga.verify({ step: "built", runId, attempt: 1 });
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "success",
      report: "failure",
    });
    await w.wait(60);
    assert.deepEqual(w.github.lastCheck().status.actions, ["retry", "abandon"]);
    await w.send(w.press("RetryRequested", "delivery-5"));
    await w.deliver();
    assert.deepEqual(w.github.reruns, [runId]);
    assert.deepEqual(w.github.stepsDispatched(), ["built"]);
    await w.send(w.succeeded("built", runId, 2));
    assert.equal((await w.step("built")).state, "succeeded");

    const old = await start(world(chain));
    const oldRun = await old.dispatchedRun("built");
    await old.saga.verify({ step: "built", runId: oldRun, attempt: 1 });
    old.github.runs.set(oldRun, {
      status: "completed",
      attempt: 1,
      working: "success",
      report: "failure",
    });
    await old.wait(60);
    old.clock += 31 * DAY * 1000;
    assert.deepEqual((await old.status()).actions, ["abandon"]);
    assert.equal(
      (await old.send(old.press("RetryRequested", "delivery-6"))).outcome,
      "ignored",
    );
    assert.deepEqual(old.github.stepsDispatched(), ["built"]);
  });

  test("a re-run GitHub refuses becomes a new dispatch of the step", async () => {
    const w = await start(world(chain));
    await w.complete("built");
    const runId = await w.dispatchedRun("staged:staging");
    await w.saga.verify({ step: "staged:staging", runId, attempt: 1 });
    await w.send(w.failed("staged:staging", runId));
    w.github.rerunAnswers.push({ outcome: "refused", message: "too old" });
    await w.send(w.press("RetryRequested", "delivery-7"));
    await w.deliver();
    assert.deepEqual(w.github.reruns, [runId]);
    const step = await w.step("staged:staging");
    assert.equal(step.dispatch.type, "DispatchStep");
    assert.equal(step.dispatch.outcome, "started");
    assert.equal(step.claim, undefined);
  });

  test("Retry retries every failed step that it can fix", async () => {
    const w = await start(world(chain));
    await w.complete("built");
    for (const step of ["staged:staging", "smoked:npm"]) {
      const runId = await w.dispatchedRun(step);
      await w.saga.verify({ step, runId, attempt: 1 });
      await w.send(w.failed(step, runId));
    }
    await w.send(w.press("RetryRequested", "delivery-8"));
    await w.deliver();
    assert.equal(w.github.reruns.length, 2);
  });
});

describe("release-end", () => {
  test("a release completes when release-complete opens and its announcement succeeded", async () => {
    const w = await throughSmokeTests(world(chain));
    for (const target of ["github-release", "npm", "homebrew"])
      w.targets.answers.set(target, { state: "serving" });
    await w.completeAll(
      "deployed:production",
      "smoked:production",
      "published:github-release",
      "published:npm",
    );
    await w.wait(60);
    await w.complete("published:homebrew");
    await w.wait(60);
    assert.equal((await w.state()).state, "open");
    await w.complete("announced");
    assert.equal((await w.state()).state, "completed");
    assert.equal(w.github.lastCheck().status.conclusion, "success");
    assert.equal(w.index.summaries.at(-1).state, "completed");
    assert.deepEqual(await scheduled(w), []);
    const calls = [w.github.dispatches.length, w.github.reads.length];
    await w.wait(DAY);
    assert.deepEqual(
      [w.github.dispatches.length, w.github.reads.length],
      calls,
    );
  });

  test("a release without an announcement completes when release-complete opens", async () => {
    const w = await start(world({ targets: { npm: { kind: "npm" } } }));
    w.targets.answers.set("npm", { state: "serving" });
    await w.completeAll("built", "smoked:npm", "published:npm");
    await w.wait(60);
    assert.equal((await w.state()).state, "completed");
  });

  test("Abandon ends the release; nothing more is dispatched and the check concludes neutral", async () => {
    const w = await start(world(chain));
    await w.complete("built");
    const runId = await w.dispatchedRun("staged:staging");
    await w.saga.verify({ step: "staged:staging", runId, attempt: 1 });
    await w.send(w.failed("staged:staging", runId));
    await w.send(w.press("ReleaseAbandoned", "delivery-9"));
    const state = await w.state();
    assert.equal(state.state, "abandoned");
    assert.equal(state.ended.by, "boblangley");
    const dispatched = w.github.dispatches.length;
    for (const step of smokeTests.slice(1)) {
      const smoke = await w.dispatchedRun(step);
      assert.equal((await w.send(w.succeeded(step, smoke))).outcome, "ignored");
    }
    await w.wait(DAY);
    assert.equal(w.github.dispatches.length, dispatched);
    assert.equal(w.github.lastCheck().status.conclusion, "neutral");
    assert.equal(
      (await w.send(w.press("RetryRequested", "delivery-10"))).outcome,
      "ignored",
    );
    assert.deepEqual(
      await w.saga.verify({ step: "smoked:npm", runId: 7010, attempt: 1 }),
      {
        answer: "stop",
        reason: "the release is abandoned",
      },
    );
  });

  test("a command queued before the release ended is not sent to GitHub", async () => {
    const w = world(chain);
    await w.send(w.releaseStarted());
    await w.send(w.press("ReleaseAbandoned", "delivery-11"));
    await w.deliver();
    assert.deepEqual(w.github.dispatches, []);
  });

  test("abandon.yml run by hand ends the release", async () => {
    const w = await start(world(chain));
    await w.send(
      w.envelope({
        id: "7020:1:ReleaseAbandoned",
        kind: "event",
        type: "ReleaseAbandoned",
        provenance: {
          workflow_ref:
            "wyrd-company/intentional/.github/workflows/abandon.yml@refs/heads/main",
          ref: "refs/heads/main",
          sha: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
          run_id: "7020",
          run_attempt: "1",
          actor: "maintainer",
        },
        body: {},
      }),
    );
    const state = await w.state();
    assert.equal(state.state, "abandoned");
    assert.equal(state.ended.by, "maintainer");
  });

  test("ReleaseSuperseded ends the release as superseded", async () => {
    const w = await start(world(chain));
    await w.send(w.superseded("812345678/0.7.0"));
    const status = await w.status();
    assert.equal(status.state, "superseded");
    assert.equal(status.supersededBy, "812345678/0.7.0");
    assert.equal(status.conclusion, "neutral");
  });

  test("a release run in progress when the release ended keeps its follow-ups until it finishes", async () => {
    const w = await throughSmokeTests(world(chain));
    const deploy = await w.dispatchedRun("deployed:production");
    await w.saga.verify({
      step: "deployed:production",
      runId: deploy,
      attempt: 1,
    });
    const unclaimed = await w.dispatchedRun("published:npm");
    await w.send(w.superseded("812345678/0.7.0"));
    assert.equal(w.index.summaries.at(-1).releaseRunInProgress, true);
    assert.deepEqual(
      await scheduled(w),
      ["deployed:production"],
      "only the release run keeps its follow-ups",
    );
    await w.send(w.succeeded("published:npm", unclaimed));
    assert.equal((await w.step("published:npm")).state, "dispatched");
    w.github.runs.set(deploy, {
      status: "completed",
      attempt: 1,
      working: "cancelled",
      report: "success",
    });
    await w.wait(60);
    const step = await w.step("deployed:production");
    assert.equal(step.releaseRun, "finished");
    assert.equal(w.index.summaries.at(-1).releaseRunInProgress, false);
    assert.deepEqual(await scheduled(w), []);
    assert.equal((await w.step("smoked:production")).state, "expected");
  });
});

describe("idempotency", () => {
  test("applying every message twice changes nothing and dispatches nothing new", async () => {
    const play = async (twice) => {
      const w = world(chain);
      if (twice) {
        const send = w.send.bind(w);
        w.send = async (envelope) => {
          const receipt = await send(envelope);
          assert.deepEqual(await send(envelope), { outcome: "duplicate" });
          return receipt;
        };
      }
      for (const target of ["github-release", "npm", "homebrew"])
        w.targets.answers.set(target, { state: "serving" });
      await throughSmokeTests(w);
      await w.completeAll(
        "deployed:production",
        "smoked:production",
        "published:github-release",
        "published:npm",
      );
      await w.wait(60);
      await w.complete("published:homebrew");
      await w.wait(60);
      await w.complete("announced");
      return w;
    };
    const once = await play(false);
    const twice = await play(true);
    assert.equal((await twice.state()).state, "completed");
    assert.deepEqual(twice.github.dispatches, once.github.dispatches);
    assert.deepEqual(twice.github.reruns, once.github.reruns);
    assert.deepEqual(twice.targets.checks, once.targets.checks);
    assert.deepEqual(await twice.state(), await once.state());
  });

  test("a command delivered twice calls GitHub once", async () => {
    const w = world(chain);
    await w.send(w.releaseStarted());
    const [command] = w.queue.filter((m) => m.body.kind === "command");
    await w.send(command.body);
    assert.deepEqual(await w.send(command.body), { outcome: "duplicate" });
    assert.equal(w.github.dispatches.length, 1);
  });
});

describe("Gated level (not in this slice)", () => {
  test("a Gated release waits at approval and dispatches no approve.yml", async () => {
    const w = world({ ...chain, level: "gated" });
    w.plan.approval = "environment-reviewers";
    w.plan.gates.push("approval");
    w.plan.workflows.approved = "approve.yml";
    await throughSmokeTests(w);
    assert.equal(await gateState(w, "approval"), "waiting");
    assert.equal((await w.state()).steps.approved, undefined);
    assert.ok(!w.github.stepsDispatched().includes("approved"));
    assert.equal((await w.step("deployed:production")).state, "expected");
    assert.equal(
      (await w.send(w.press("ReleaseAbandoned", "delivery-12"))).outcome,
      "applied",
    );
  });
});

describe("review round 1 regressions", () => {
  test("a plan with production and no publish target dispatches production only after the build", async () => {
    const w = await start(
      world({ environments: [{ name: "prod", kind: "production" }] }),
    );
    assert.deepEqual(w.github.stepsDispatched(), ["built"]);
    assert.equal(await gateState(w, "all-smoked"), "waiting");
    await w.complete("built");
    assert.deepEqual(w.github.stepsDispatched(), ["built", "deployed:prod"]);
  });

  test("a plan with staging and no publish target completes and announces only after its staging work", async () => {
    const w = await start(
      world({
        environments: [{ name: "staging", kind: "staging" }],
        announced: true,
      }),
    );
    assert.equal((await w.state()).state, "open");
    assert.deepEqual(w.github.stepsDispatched(), ["built"]);
    assert.equal(await gateState(w, "release-complete"), "waiting");
    await w.completeAll("built", "staged:staging");
    assert.equal((await w.step("announced")).state, "expected");
    await w.complete("smoked:staging");
    assert.equal(await gateState(w, "release-complete"), "open");
    assert.equal((await w.step("announced")).state, "dispatched");
    await w.complete("announced");
    assert.equal((await w.state()).state, "completed");
  });
});

describe("review round 1: a re-run in GitHub", () => {
  test("a delayed report from an earlier attempt does not overwrite the attempt that verified since", async () => {
    const w = await throughSmokeTests(world(chain));
    const runId = await w.dispatchedRun("published:npm");
    await w.saga.verify({ step: "published:npm", runId, attempt: 1 });
    // A person re-runs the run in GitHub before attempt 1's failure arrives.
    assert.deepEqual(
      await w.saga.verify({ step: "published:npm", runId, attempt: 2 }),
      { answer: "run" },
    );
    assert.equal(
      (await w.send(w.failed("published:npm", runId, "failure", 1))).outcome,
      "ignored",
    );
    assert.equal((await w.step("published:npm")).state, "dispatched");
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 2,
      working: "success",
      report: "failure",
    });
    await w.wait(60);
    assert.equal((await w.step("published:npm")).state, "succeeded");
  });
});

/** A release whose claimed publish run's attempt 1 failed. */
const failedPublish = async () => {
  const w = await throughSmokeTests(world(chain));
  const runId = await w.dispatchedRun("published:npm");
  await w.saga.verify({ step: "published:npm", runId, attempt: 1 });
  w.github.runs.set(runId, {
    status: "completed",
    attempt: 1,
    working: "failure",
    report: "success",
  });
  await w.send(w.failed("published:npm", runId, "failure", 1));
  return { w, runId };
};

describe("review round 1: a re-run GitHub never confirmed", () => {
  test("the step fails again, and can be retried, when GitHub still shows the earlier attempt", async () => {
    const { w, runId } = await failedPublish();
    w.github.rerunAnswers.push({ outcome: "unknown", message: "no response" });
    await w.send(w.press("RetryRequested", "delivery-r1"));
    await w.deliver();
    assert.deepEqual(w.github.reruns, [runId]);
    assert.equal((await w.step("published:npm")).state, "dispatched");
    for (const seconds of [60, 120, 240, 480]) await w.wait(seconds);
    const step = await w.step("published:npm");
    assert.equal(step.state, "failed");
    assert.deepEqual(step.cause, { kind: "job", jobResult: "failure" });
    assert.deepEqual(w.github.lastCheck().status.actions, ["retry", "abandon"]);
  });

  test("a lost build report stays recoverable by its report alone", async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    await w.saga.verify({ step: "built", runId, attempt: 1 });
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "success",
      report: "failure",
    });
    await w.wait(60);
    w.github.rerunAnswers.push({ outcome: "unknown", message: "no response" });
    await w.send(w.press("RetryRequested", "delivery-r2"));
    await w.deliver();
    for (const seconds of [60, 120, 240, 480]) await w.wait(seconds);
    assert.deepEqual((await w.step("built")).cause, { kind: "report-lost" });
    await w.send(w.press("RetryRequested", "delivery-r3"));
    await w.deliver();
    assert.deepEqual(w.github.reruns, [runId, runId]);
    assert.deepEqual(w.github.stepsDispatched(), ["built"]);
  });

  test("a confirmed re-run waits for GitHub to show its attempt", async () => {
    const { w } = await failedPublish();
    await w.send(w.press("RetryRequested", "delivery-r4"));
    await w.deliver();
    for (const seconds of [60, 120, 240, 480]) await w.wait(seconds);
    assert.equal((await w.step("published:npm")).state, "dispatched");
  });
});

describe("review round 1: ending with a re-run still queued", () => {
  test("a re-run that never reached GitHub is not a release run in progress", async () => {
    const w = await throughSmokeTests(world(chain));
    const runId = await w.dispatchedRun("published:npm");
    await w.saga.verify({ step: "published:npm", runId, attempt: 1 });
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "failure",
      report: "success",
    });
    await w.send(w.failed("published:npm", runId, "failure", 1));
    // Retry queues a RerunStep; the release is abandoned before it arrives.
    await w.send(w.press("RetryRequested", "delivery-q1"));
    await w.send(w.press("ReleaseAbandoned", "delivery-q2"));
    await w.deliver();
    assert.deepEqual(w.github.reruns, []);
    assert.equal(w.index.summaries.at(-1).releaseRunInProgress, false);
    assert.ok(!(await scheduled(w)).includes("published:npm"));
  });

  test("a re-run that may have reached GitHub keeps its follow-ups until GitHub shows it finished", async () => {
    const w = await throughSmokeTests(world(chain));
    const runId = await w.dispatchedRun("published:npm");
    await w.saga.verify({ step: "published:npm", runId, attempt: 1 });
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "failure",
      report: "success",
    });
    await w.send(w.failed("published:npm", runId, "failure", 1));
    w.github.rerunAnswers.push({ outcome: "unknown", message: "no response" });
    await w.send(w.press("RetryRequested", "delivery-q3"));
    await w.deliver();
    await w.send(w.press("ReleaseAbandoned", "delivery-q4"));
    assert.equal(w.index.summaries.at(-1).releaseRunInProgress, true);
    for (const seconds of [60, 120, 240, 480]) await w.wait(seconds);
    assert.equal((await w.step("published:npm")).releaseRun, "finished");
    assert.equal(w.index.summaries.at(-1).releaseRunInProgress, false);
    assert.deepEqual(await scheduled(w), []);
  });
});

describe("review round 1: a lost build report", () => {
  const lostReport = async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    await w.saga.verify({ step: "built", runId, attempt: 1 });
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "success",
      report: "failure",
    });
    await w.wait(60);
    assert.deepEqual((await w.step("built")).cause, { kind: "report-lost" });
    return { w, runId };
  };

  test("no run started by hand may build the release again", async () => {
    const { w, runId } = await lostReport();
    w.clock += 31 * DAY * 1000;
    for (const [run, attempt] of [
      [7101, 1],
      [runId, 2],
    ]) {
      const answer = await w.saga.verify({
        step: "built",
        runId: run,
        attempt,
      });
      assert.equal(answer.answer, "stop", `run ${run}`);
    }
    assert.equal((await w.step("built")).state, "failed");
  });

  test("no run may build again while Retry re-sends the report", async () => {
    const { w, runId } = await lostReport();
    await w.send(w.press("RetryRequested", "delivery-b1"));
    await w.deliver();
    assert.equal((await w.step("built")).state, "dispatched");
    const answer = await w.saga.verify({ step: "built", runId, attempt: 3 });
    assert.equal(answer.answer, "stop");
    await w.send(w.succeeded("built", runId, 2));
    assert.equal((await w.step("built")).state, "succeeded");
  });

  test("an unsent re-run waits and retries the same run without another Retry press", async () => {
    const { w, runId } = await lostReport();
    const previousReads = w.github.reads.length;
    w.github.rerunAnswers.push({ outcome: "not-sent" });
    await w.send(w.press("RetryRequested", "delivery-unsent-rerun"));
    await w.deliver();

    const deferred = await w.step("built");
    assert.equal(deferred.dispatch.outcome, "deferred");
    assert.equal(deferred.reminder.delaySeconds, 60);
    assert.equal(deferred.claim, runId);
    assert.deepEqual(w.github.reruns, [runId]);
    await w.wait(59);
    assert.deepEqual(w.github.reruns, [runId]);

    await w.wait(1);
    assert.deepEqual(w.github.reruns, [runId, runId]);
    assert.equal(w.github.reads.length, previousReads);
    assert.deepEqual(w.github.stepsDispatched(), ["built"]);
    assert.equal((await w.step("built")).dispatch.outcome, "started");
    await w.send(w.succeeded("built", runId, 2));
    assert.equal((await w.step("built")).state, "succeeded");
  });

  test("the release check drops Retry once the report can no longer be re-run", async () => {
    const { w } = await lostReport();
    assert.deepEqual(w.github.lastCheck().status.actions, ["retry", "abandon"]);
    await w.wait(31 * DAY);
    assert.deepEqual(w.github.lastCheck().status.actions, ["abandon"]);
  });
});

describe("review round 2: a run's attempts only move forward", () => {
  const takeCommand = (w, type) => {
    const command = w.queue.find((m) => m.body.type === type);
    assert.ok(command, `a ${type} is queued`);
    w.queue.splice(w.queue.indexOf(command), 1);
    return command.body;
  };

  test("a stale poll of the earlier attempt does not undo an attempt that verified, after the confirmation window", async () => {
    const { w, runId } = await failedPublish();
    w.github.rerunAnswers.push({ outcome: "unknown", message: "no response" });
    await w.send(w.press("RetryRequested", "delivery-s1"));
    await w.deliver();
    for (const seconds of [60, 120, 240]) await w.wait(seconds);
    // Attempt 2 verifies one second before the first follow-up past the
    // window; GitHub's read still shows attempt 1, completed.
    w.clock += 479 * 1000;
    assert.deepEqual(
      await w.saga.verify({ step: "published:npm", runId, attempt: 2 }),
      { answer: "run" },
    );
    await w.wait(1);
    const step = await w.step("published:npm");
    assert.equal(step.state, "dispatched");
    assert.ok(step.reminder, "the step's follow-ups go on");
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 2,
      working: "success",
      report: "failure",
    });
    await w.wait(960);
    assert.equal((await w.step("published:npm")).state, "succeeded");
  });

  test("the confirmation window starts when GitHub is called, not when the re-run was queued", async () => {
    const { w } = await failedPublish();
    w.github.rerunAnswers.push({ outcome: "unknown", message: "no response" });
    await w.send(w.press("RetryRequested", "delivery-s2"));
    const command = takeCommand(w, "RerunStep");
    for (const seconds of [60, 120, 240]) await w.wait(seconds);
    w.clock += 181 * 1000;
    await w.send(command);
    await w.wait(299);
    assert.equal((await w.step("published:npm")).state, "dispatched");
    assert.deepEqual(w.github.lastCheck().status.actions, []);
    await w.wait(960);
    const step = await w.step("published:npm");
    assert.equal(
      step.state,
      "failed",
      "still bounded once the window has passed",
    );
    assert.deepEqual(step.cause, { kind: "job", jobResult: "failure" });
  });

  for (const held of ["queued", "rate-limited"]) {
    test(`ending the release keeps a newer attempt that verified as a release run, with the re-run ${held}`, async () => {
      const { w, runId } = await failedPublish();
      if (held === "rate-limited")
        w.github.rerunAnswers.push({
          outcome: "rate-limited",
          retryAfterSeconds: 600,
        });
      await w.send(w.press("RetryRequested", `delivery-s3-${held}`));
      if (held === "rate-limited") await w.deliver();
      assert.equal(
        (await w.step("published:npm")).dispatch.outcome,
        held === "queued" ? "queued" : "deferred",
      );
      // A person re-runs the run in GitHub; attempt 2 verifies.
      await w.saga.verify({ step: "published:npm", runId, attempt: 2 });
      w.github.runs.set(runId, {
        status: "pending",
        attempt: 2,
        working: "pending",
        report: "pending",
      });
      await w.send(w.press("ReleaseAbandoned", `delivery-s4-${held}`));
      assert.equal(w.index.summaries.at(-1).releaseRunInProgress, true);
      assert.ok((await scheduled(w)).includes("published:npm"));
      await w.wait(600);
      assert.deepEqual(w.github.reruns.length, held === "queued" ? 0 : 1);
      w.github.runs.get(runId).status = "completed";
      w.github.runs.get(runId).working = "success";
      await w.wait(DAY);
      assert.equal((await w.step("published:npm")).releaseRun, "finished");
      assert.equal(w.index.summaries.at(-1).releaseRunInProgress, false);
    });
  }

  test("the saga does not ask GitHub to re-run a run whose newer attempt it has already seen", async () => {
    const { w, runId } = await failedPublish();
    await w.send(w.press("RetryRequested", "delivery-s5"));
    const command = takeCommand(w, "RerunStep");
    await w.saga.verify({ step: "published:npm", runId, attempt: 2 });
    await w.send(command);
    assert.deepEqual(w.github.reruns, []);
    assert.equal((await w.step("published:npm")).dispatch.outcome, "started");
  });

  test("a rate-limited re-run is not sent again once its newer attempt has been seen", async () => {
    const { w, runId } = await failedPublish();
    w.github.rerunAnswers.push({
      outcome: "rate-limited",
      retryAfterSeconds: 600,
    });
    await w.send(w.press("RetryRequested", "delivery-s6"));
    await w.deliver();
    await w.saga.verify({ step: "published:npm", runId, attempt: 2 });
    w.github.runs.set(runId, {
      status: "pending",
      attempt: 2,
      working: "pending",
      report: "pending",
    });
    await w.wait(600);
    assert.deepEqual(
      w.github.reruns,
      [runId],
      "one call, the rate-limited one",
    );
    const step = await w.step("published:npm");
    assert.equal(step.dispatch.outcome, "started");
    assert.ok(step.reminder, "the step's run is followed up");
  });

  test("an older attempt is told to stop once a newer one has verified", async () => {
    const { w, runId } = await failedPublish();
    await w.saga.verify({ step: "published:npm", runId, attempt: 2 });
    const answer = await w.saga.verify({
      step: "published:npm",
      runId,
      attempt: 1,
    });
    assert.equal(answer.answer, "stop");
  });
});

describe("review round 3: GitHub's reports of attempts", () => {
  test("an attempt GitHub reported before the run claimed the step still sets its floor", async () => {
    const w = await throughSmokeTests(world(chain));
    const runId = await w.dispatchedRun("published:npm");
    // GitHub reports attempt 2 before any attempt of the run has claimed.
    w.github.runs.set(runId, {
      status: "pending",
      attempt: 2,
      working: "pending",
      report: "pending",
    });
    await w.wait(60);
    assert.deepEqual(
      await w.saga.verify({ step: "published:npm", runId, attempt: 2 }),
      { answer: "run" },
    );
    // A stale read reports attempt 1, completed and failed.
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "failure",
      report: "success",
    });
    await w.wait(120);
    const step = await w.step("published:npm");
    assert.equal(step.state, "dispatched");
    assert.ok(step.reminder, "the follow-up that will see attempt 2 goes on");
    // Attempt 2 succeeds and its report is lost.
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 2,
      working: "success",
      report: "failure",
    });
    await w.wait(240);
    assert.equal((await w.step("published:npm")).state, "succeeded");
  });

  test("a re-run GitHub never confirmed is reconciled only against the latest attempt seen", async () => {
    const { w, runId } = await failedPublish();
    // Attempt 2 runs and is cancelled.
    await w.saga.verify({ step: "published:npm", runId, attempt: 2 });
    await w.send(w.failed("published:npm", runId, "cancelled", 2));
    assert.deepEqual((await w.step("published:npm")).cause, {
      kind: "job",
      jobResult: "cancelled",
    });
    // Retry's re-run for attempt 3 never reaches GitHub, and GitHub's reads
    // go on reporting attempt 1.
    w.github.rerunAnswers.push({ outcome: "unknown", message: "no response" });
    await w.send(w.press("RetryRequested", "delivery-t1"));
    await w.deliver();
    for (const seconds of [60, 120, 240, 480, 960]) await w.wait(seconds);
    let step = await w.step("published:npm");
    assert.equal(
      step.state,
      "dispatched",
      "an older attempt does not reconcile",
    );
    assert.ok(step.reminder);
    // GitHub reports attempt 2 again: the re-run never happened.
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 2,
      working: "cancelled",
      report: "success",
    });
    await w.wait(1920);
    step = await w.step("published:npm");
    assert.equal(step.state, "failed");
    assert.deepEqual(step.cause, { kind: "job", jobResult: "cancelled" });
  });
});

describe("review round 3: a fresh dispatch a run has overtaken", () => {
  for (const held of ["queued", "rate-limited"]) {
    test(`a dispatch ${held} while a run claims the step is not sent to GitHub`, async () => {
      const w = await throughSmokeTests(world(chain));
      const runId = await w.dispatchedRun("published:npm");
      // Attempt 1 completes without claiming the step, which fails it.
      w.github.runs.set(runId, {
        status: "completed",
        attempt: 1,
        working: "failure",
        report: "skipped",
      });
      await w.wait(60);
      assert.equal((await w.step("published:npm")).cause.kind, "not-claimed");
      if (held === "rate-limited")
        w.github.dispatchAnswers.push({
          outcome: "rate-limited",
          retryAfterSeconds: 600,
        });
      // Retry dispatches the step again; before the dispatch is sent, a
      // person re-runs the old run and attempt 2 claims the step.
      await w.send(w.press("RetryRequested", `delivery-u-${held}`));
      const command = w.queue.find((m) => m.body.type === "DispatchStep");
      if (held === "queued") w.queue.splice(w.queue.indexOf(command), 1);
      else await w.deliver();
      const dispatched = w.github.dispatches.length;
      assert.deepEqual(
        await w.saga.verify({ step: "published:npm", runId, attempt: 2 }),
        { answer: "run" },
      );
      if (held === "queued") await w.send(command.body);
      await w.wait(600);
      assert.equal(w.github.dispatches.length, dispatched, "no second run");
      const step = await w.step("published:npm");
      assert.equal(step.claim, runId);
      assert.equal(step.dispatch.outcome, "started");
      assert.ok(step.reminder);
    });
  }
});

describe("review round 4: a build's report job ends badly after its event left", () => {
  const reportCancelled = async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    await w.saga.verify({ step: "built", runId, attempt: 1 });
    // The report job sent the build's event, which waits on the queue, and
    // then GitHub cancelled the job.
    const event = w.succeeded("built", runId, 1);
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "success",
      report: "cancelled",
    });
    await w.wait(60);
    assert.deepEqual((await w.step("built")).cause, { kind: "report-lost" });
    return { w, runId, event };
  };

  test("the event delivered after the poll still completes the build with its staged files", async () => {
    const { w, event } = await reportCancelled();
    assert.deepEqual(await w.send(event), { outcome: "applied" });
    await w.deliver();
    const built = await w.step("built");
    assert.equal(built.state, "succeeded");
    assert.deepEqual(built.result, w.buildResult());
    assert.equal((await w.step("staged:staging")).state, "dispatched");
  });

  test("the event delivered after Retry asked to re-send the report completes the build, and the re-run is not sent", async () => {
    const { w, event } = await reportCancelled();
    await w.send(w.press("RetryRequested", "delivery-v1"));
    const command = w.queue.find((m) => m.body.type === "RerunStep");
    w.queue.splice(w.queue.indexOf(command), 1);
    await w.send(event);
    await w.send(command.body);
    await w.deliver();
    assert.equal((await w.step("built")).state, "succeeded");
    assert.deepEqual(w.github.reruns, []);
    assert.equal((await w.step("staged:staging")).state, "dispatched");
  });

  test("a report job GitHub shows cancelled after the event was applied leaves the build succeeded", async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    await w.saga.verify({ step: "built", runId, attempt: 1 });
    await w.send(w.succeeded("built", runId, 1));
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "success",
      report: "cancelled",
    });
    await w.wait(60);
    assert.equal((await w.step("built")).state, "succeeded");
  });
});

describe("review round 5: a report-only re-run of the build", () => {
  test("keeps the build dispatched while its report job runs, and the report completes it", async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    await w.saga.verify({ step: "built", runId, attempt: 1 });
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "success",
      report: "failure",
    });
    await w.wait(60);
    assert.deepEqual((await w.step("built")).cause, { kind: "report-lost" });
    await w.send(w.press("RetryRequested", "delivery-w1"));
    await w.deliver();
    // GitHub re-runs only the report job: attempt 2 carries the working
    // job's success, and its report job runs.
    w.github.runs.set(runId, {
      status: "pending",
      attempt: 2,
      working: "success",
      report: "pending",
    });
    for (const seconds of [60, 120, 240, 480]) await w.wait(seconds);
    const built = await w.step("built");
    assert.equal(built.state, "dispatched");
    assert.ok(built.reminder);
    await w.send(w.succeeded("built", runId, 2));
    assert.equal((await w.step("built")).state, "succeeded");
  });
});

describe("review round 5: a refused re-run of a lost build report", () => {
  test("leaves Retry available while GitHub can still re-run the report", async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    await w.saga.verify({ step: "built", runId, attempt: 1 });
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "success",
      report: "failure",
    });
    await w.wait(60);
    // GitHub refuses the first re-run, as it does while another attempt of
    // the run is still running.
    w.github.rerunAnswers.push({ outcome: "refused", message: "busy" });
    await w.send(w.press("RetryRequested", "delivery-x1"));
    await w.deliver();
    const built = await w.step("built");
    assert.deepEqual(built.cause, { kind: "report-lost" });
    assert.deepEqual(w.github.lastCheck().status.actions, ["retry", "abandon"]);
    // A later Retry re-runs the report job, and its report completes the build.
    await w.send(w.press("RetryRequested", "delivery-x2"));
    await w.deliver();
    assert.deepEqual(w.github.reruns, [runId, runId]);
    assert.deepEqual(w.github.stepsDispatched(), ["built"]);
    await w.send(w.succeeded("built", runId, 2));
    assert.equal((await w.step("built")).state, "succeeded");
  });
});

describe("review round 6: a re-run GitHub refuses because nothing failed", () => {
  /** A build whose report job failed, so its report was lost. */
  const lostReport = async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    await w.saga.verify({ step: "built", runId, attempt: 1 });
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "success",
      report: "failure",
    });
    await w.wait(60);
    assert.deepEqual((await w.step("built")).cause, { kind: "report-lost" });
    return { w, runId };
  };

  test("after a stopped full re-run, the build offers Abandon only and Retry starts nothing", async () => {
    const { w, runId } = await lostReport();
    // A maintainer re-runs all jobs: attempt 2's working job is told to
    // stop, and its report job is skipped.
    assert.equal(
      (await w.saga.verify({ step: "built", runId, attempt: 2 })).answer,
      "stop",
    );
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 2,
      working: "success",
      report: "skipped",
    });
    // GitHub refuses to re-run failed jobs: attempt 2 has none.
    w.github.rerunAnswers.push({
      outcome: "refused",
      message: "no failed jobs",
    });
    await w.send(w.press("RetryRequested", "delivery-y1"));
    await w.deliver();
    const built = await w.step("built");
    assert.equal(built.state, "failed");
    assert.deepEqual(built.cause, { kind: "report-lost", rerunnable: false });
    assert.deepEqual(w.github.lastCheck().status.actions, ["abandon"]);
    // A second press starts nothing and makes no new check run.
    const checks = w.github.checks.length;
    assert.equal(
      (await w.send(w.press("RetryRequested", "delivery-y2"))).outcome,
      "ignored",
    );
    await w.deliver();
    assert.deepEqual(w.github.reruns, [runId]);
    assert.equal(w.github.checks.length, checks);
    // Abandon still ends the release, and nothing was built again.
    await w.send(w.press("ReleaseAbandoned", "delivery-y3"));
    assert.equal((await w.state()).state, "abandoned");
    assert.deepEqual(w.github.stepsDispatched(), ["built"]);
  });

  test("a refusal GitHub's read of the run cannot explain keeps Retry", async () => {
    const { w, runId } = await lostReport();
    w.github.runs.delete(runId);
    w.github.rerunAnswers.push({ outcome: "refused", message: "unavailable" });
    await w.send(w.press("RetryRequested", "delivery-y4"));
    await w.deliver();
    assert.deepEqual((await w.step("built")).cause, { kind: "report-lost" });
    assert.deepEqual(w.github.lastCheck().status.actions, ["retry", "abandon"]);
  });

  test("a report job GitHub shows skipped leaves no job to re-run", async () => {
    const w = await start(world(chain));
    const runId = await w.dispatchedRun("built");
    await w.saga.verify({ step: "built", runId, attempt: 1 });
    w.github.runs.set(runId, {
      status: "completed",
      attempt: 1,
      working: "success",
      report: "skipped",
    });
    await w.wait(60);
    assert.deepEqual((await w.step("built")).cause, {
      kind: "report-lost",
      rerunnable: false,
    });
    assert.deepEqual(w.github.lastCheck().status.actions, ["abandon"]);
  });
});
