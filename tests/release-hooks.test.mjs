import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { planRules } from "../src/saga/plan.ts";
import { FIRST_REMINDER_SECONDS } from "../src/saga/saga.ts";
import { World } from "./support/saga-world.ts";

// Drives the release saga through its release hooks, the steps `ran:<hook>`,
// against the rules of the release hooks design: `step-states`,
// `hook-settlement`, `next-step-rule`, `gates`, `dispatching`,
// `failure-and-retry` and `release-end` in
// docs/technical-designs/release-orchestration.yml, and `release-hooks` in
// docs/technical-designs/release-workflow-templates.yml. GitHub is a fake: a
// hook's run is what its latest attempt's jobs show, as the GitHub adapter
// reads it (tests/github-saga.test.mjs). Every message is checked against the
// message specification's envelope.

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

/**
 * Intentional's release of `intentional` 0.5.2 with `intentional-docs` 0.1.6:
 * the hook `docs` runs at the docs tag after the GitHub Release, and
 * `product-page` at the CLI's tag after it too.
 */
const intentional = {
  tag: "0.5.2",
  units: [
    {
      id: "intentional-docs",
      version: "0.1.6",
      tag: "intentional-docs@0.1.6",
    },
  ],
  targets: {
    "github-release": { kind: "github-release" },
    npm: { kind: "npm" },
  },
  hooks: {
    docs: { release_unit: "intentional-docs", follows: ["github-release"] },
    "product-page": { follows: ["github-release"] },
  },
  announced: true,
};

/** One hook that follows nothing, so it runs as soon as production opens. */
const lone = {
  targets: { npm: { kind: "npm" } },
  hooks: { docs: {} },
};

const start = async (w) => {
  assert.deepEqual(await w.send(w.releaseStarted()), { outcome: "applied" });
  await w.deliver();
  return w;
};

/** Plays the release up to production: built and every smoke test. */
const toProduction = async (w) => {
  await start(w);
  await w.complete("built");
  for (const target of Object.keys(w.plan.targets))
    await w.complete(`smoked:${target}`);
  return w;
};

/** Publishes a target and lets its verification see it served. */
const verify = async (w, target) => {
  await w.complete(`published:${target}`);
  w.targets.answers.set(target, { state: "serving" });
  await w.wait(FIRST_REMINDER_SECONDS);
};

/** The run claims the hook's step at dispatch verification. */
const claim = async (w, step, runId, attempt = 1) => {
  assert.deepEqual(await w.saga.verify({ step, runId, attempt }), {
    answer: "run",
  });
};

/** GitHub's report of a hook's run, from its latest attempt's jobs. */
const report = (w, runId, hook, attempt = 1) =>
  w.github.hookRuns.set(runId, {
    status: hook === "pending" ? "pending" : "completed",
    attempt,
    hook,
  });

/**
 * An event of the hook's report job, sent from its run of the hook's
 * workflow at the unit's tag, or from another `workflow` or `ref`.
 */
const hookEvent = (w, type, step, runId, attempt = 1, from = {}) => {
  const hook = w.plan.hooks[step.slice("ran:".length)];
  const tag = w.plan.units.find((unit) => unit.id === hook.release_unit).tag;
  const ref = from.ref ?? `refs/tags/${tag}`;
  const workflow = from.workflow ?? w.plan.workflows[step];
  return w.envelope({
    id: `${runId}:${attempt}:${type}`,
    kind: "event",
    type,
    step,
    provenance: {
      workflow_ref: `wyrd-company/intentional/.github/workflows/${workflow}@${ref}`,
      ref,
      sha: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
      run_id: String(runId),
      run_attempt: String(attempt),
      actor: "boblangley",
    },
    body:
      type === "StepSucceeded"
        ? { result: {} }
        : { result: { job_result: "failure" } },
  });
};

/**
 * Plays the hook's dispatched run to the end GitHub shows: it claims the step
 * (Tracked and above), its attempt completes with `hook`, and its report
 * prompts the follow-up that reads it.
 */
const finish = async (w, step, hook) => {
  const runId = await w.dispatchedRun(step);
  if (w.level !== "versioned") await claim(w, step, runId);
  report(w, runId, hook);
  await w.send(
    hookEvent(
      w,
      hook === "success" ? "StepSucceeded" : "StepFailed",
      step,
      runId,
    ),
  );
  await w.deliver();
  return runId;
};

const commands = (w, type, step) =>
  w.received
    .map(({ envelope }) => envelope)
    .filter((envelope) => envelope.type === type && envelope.step === step);

/** A hook's run is never read as an ordinary step's working job. */
const assertReadAsHooks = (w) =>
  assert.deepEqual(
    w.github.readSteps.filter((step) => step.startsWith("ran:")),
    [],
  );

describe("next-step-rule and gates: where a hook runs", () => {
  test("a hook waits behind all-smoked and release-order, and behind every target it follows", async () => {
    const w = world(intentional);
    w.index.order = { state: "waiting", waitsFor: "812345678/0.5.1" };
    await toProduction(w);
    assert.equal((await w.state()).gates["all-smoked"].state, "open");
    assert.deepEqual(
      w.github.stepsDispatched().filter((step) => step.startsWith("ran:")),
      [],
      "release-order holds the hooks",
    );
    assert.deepEqual(
      await w.saga.verify({ step: "ran:docs", runId: 7001, attempt: 1 }),
      { answer: "stop", reason: "ran:docs waits at the gate release-order" },
    );

    w.index.order = { state: "open" };
    await w.send(
      w.envelope({
        id: "index:release-order:1",
        kind: "event",
        type: "Reminder",
        body: { gate: "release-order" },
      }),
    );
    await w.deliver();
    assert.equal(
      (await w.step("published:github-release")).state,
      "dispatched",
    );
    assert.equal((await w.step("ran:docs")).state, "expected");
    assert.equal((await w.step("ran:product-page")).state, "expected");

    await w.complete("published:github-release");
    await w.wait(FIRST_REMINDER_SECONDS);
    assert.equal(
      (await w.step("ran:docs")).state,
      "expected",
      "the hook waits until the target it follows is verified",
    );
    w.targets.answers.set("github-release", { state: "serving" });
    await w.wait(2 * FIRST_REMINDER_SECONDS);
    assert.equal((await w.step("ran:docs")).state, "dispatched");
    assert.equal((await w.step("ran:product-page")).state, "dispatched");
  });

  test("a hook that follows no target is dispatched alongside the publish steps", async () => {
    const w = await toProduction(world(lone));
    assert.deepEqual(w.github.stepsDispatched().slice(-2).sort(), [
      "published:npm",
      "ran:docs",
    ]);
  });

  test("a hook's gates are all-smoked, approval at the Gated level, release-order, and the verification of each followed target in the plan", () => {
    const plan = (level, follows) =>
      new World({ ...lone, level, hooks: { docs: { follows } } }).plan;
    assert.deepEqual(
      planRules(plan("tracked", ["npm"])).rules.get("ran:docs"),
      {
        after: [],
        gates: ["all-smoked", "release-order", "publish-verification:npm"],
      },
    );
    assert.deepEqual(planRules(plan("gated", [])).rules.get("ran:docs").gates, [
      "all-smoked",
      "approval",
      "release-order",
    ]);
    // A target the release leaves out of its plan drops out of `follows`.
    assert.deepEqual(
      planRules(plan("tracked", ["npm", "action"])).rules.get("ran:docs").gates,
      ["all-smoked", "release-order", "publish-verification:npm"],
    );
  });

  test("at the Gated level a hook waits at approval", async () => {
    const w = world({ ...lone, level: "gated" });
    w.plan.approval = "release-check";
    w.plan.gates.push("approval");
    await toProduction(w);
    assert.equal((await w.state()).gates["all-smoked"].state, "open");
    assert.equal((await w.step("ran:docs")).state, "expected");
    assert.deepEqual(w.github.stepsDispatched(), ["built", "smoked:npm"]);
  });

  test("release-complete, and so the announcement, waits for every hook", async () => {
    const w = await toProduction(world(intentional));
    await verify(w, "github-release");
    await verify(w, "npm");
    await finish(w, "ran:product-page", "success");
    assert.equal((await w.state()).gates["release-complete"].state, "waiting");
    assert.equal((await w.step("announced")).state, "expected");
    await finish(w, "ran:docs", "success");
    assert.equal((await w.state()).gates["release-complete"].state, "open");
    await w.complete("announced");
    assert.equal((await w.state()).state, "completed");
    assertReadAsHooks(w);
  });
});

describe("dispatching: a hook runs at its release unit's tag", () => {
  test("DispatchStep names the hook unit's tag as its ref and the release's tag as its release input", async () => {
    const w = await toProduction(world(intentional));
    await verify(w, "github-release");
    assert.deepEqual(
      w.github.dispatches.filter(({ step }) => step.startsWith("ran:")),
      [
        {
          workflow: "run-docs.yml",
          ref: "intentional-docs@0.1.6",
          step: "ran:docs",
        },
        {
          workflow: "run-product-page.yml",
          ref: "0.5.2",
          step: "ran:product-page",
        },
      ],
    );
    assert.deepEqual(
      commands(w, "DispatchStep", "ran:docs").map(({ body }) => body),
      [
        {
          workflow: "run-docs.yml",
          ref: "intentional-docs@0.1.6",
          inputs: { release: "0.5.2", step: "ran:docs" },
        },
      ],
    );
  });
});

describe("hook-settlement", () => {
  test("the announcement dispatches at once when a follow-up finds the docs hook finished", async () => {
    const w = await toProduction(
      world({ hooks: { docs: {} }, announced: true }),
    );
    const runId = await w.dispatchedRun("ran:docs");
    await claim(w, "ran:docs", runId);
    await w.send(hookEvent(w, "StepSucceeded", "ran:docs", runId));
    // The report's immediate follow-up still sees the hook run in progress.
    await w.deliver();
    assert.equal((await w.step("announced")).state, "expected");

    report(w, runId, "success");
    await w.wait(FIRST_REMINDER_SECONDS - 1);
    assert.equal((await w.step("announced")).state, "expected");
    await w.wait(1);

    const announcement = await w.step("announced");
    assert.equal(announcement.dispatch.outcome, "started");
    assert.equal(
      announcement.dispatch.calledAt,
      new Date(w.clock).toISOString(),
    );
    assert.equal(announcement.reminder.delaySeconds, FIRST_REMINDER_SECONDS);
  });

  test("the hook's report settles nothing: it is recorded, and GitHub is read at once", async () => {
    const w = await toProduction(world(lone));
    const runId = await w.dispatchedRun("ran:docs");
    await claim(w, "ran:docs", runId);
    for (const type of ["StepSucceeded", "StepFailed"]) {
      const reads = w.github.hookReads.length;
      await w.send(hookEvent(w, type, "ran:docs", runId));
      const prompted = await w.step("ran:docs");
      assert.equal(prompted.state, "dispatched");
      assert.equal(prompted.reminder.delaySeconds, 0, "a follow-up at once");
      // Delivers what is due now, and not what that sends, so a follow-up
      // that kept coming at once fails here instead of never ending.
      const due = w.queue.filter(({ dueAt }) => dueAt <= w.clock);
      w.queue = w.queue.filter((message) => !due.includes(message));
      for (const { body } of due) await w.send(body);
      assert.equal(w.github.hookReads.length, reads + 1);
      const followed = await w.step("ran:docs");
      assert.equal(followed.state, "dispatched");
      assert.equal(
        followed.reminder.delaySeconds,
        FIRST_REMINDER_SECONDS,
        "the next follow-up starts the growing delay again",
      );
    }
    assert.deepEqual(
      (await w.step("ran:docs")).reports.map(({ type }) => type),
      ["StepSucceeded", "StepFailed"],
    );
    assertReadAsHooks(w);
  });

  test("while its latest attempt runs, a hook stays dispatched and holds release order, even after one of its jobs failed", async () => {
    const w = await toProduction(world(lone));
    const runId = await w.dispatchedRun("ran:docs");
    await claim(w, "ran:docs", runId);
    // The adapter reports a running attempt as pending whatever its jobs
    // show (tests/github-saga.test.mjs); the report job has not started.
    report(w, runId, "pending");
    await w.complete("published:npm");
    for (const seconds of [60, 120, 240, 480]) await w.wait(seconds);
    const step = await w.step("ran:docs");
    assert.equal(step.state, "dispatched");
    assert.equal(w.index.summaries.at(-1).releaseRunInProgress, true);
    const status = await w.status();
    assert.equal(status.conclusion, "in_progress");
    assert.deepEqual(status.actions, []);
    assert.ok(w.github.hookReads.filter((id) => id === runId).length >= 4);
  });

  test("a completed attempt whose hook jobs succeeded or were skipped succeeds the step", async () => {
    const w = await toProduction(world(lone));
    await finish(w, "ran:docs", "success");
    const step = await w.step("ran:docs");
    assert.equal(step.state, "succeeded");
    assert.deepEqual(step.result, {});
    assert.equal(w.index.summaries.at(-1).releaseRunInProgress, false);
  });

  test("a failed or cancelled hook job fails the step once the attempt completed; Retry is offered and release order is no longer held", async () => {
    for (const hook of ["failure", "cancelled"]) {
      const w = await toProduction(world(lone));
      await w.complete("published:npm");
      await finish(w, "ran:docs", hook);
      const step = await w.step("ran:docs");
      assert.equal(step.state, "failed");
      assert.deepEqual(step.cause, { kind: "job", jobResult: hook });
      assert.equal(w.index.summaries.at(-1).releaseRunInProgress, false);
      const status = await w.status();
      assert.equal(status.conclusion, "failure");
      assert.deepEqual(status.actions, ["retry", "abandon"]);
    }
  });

  test("an attempt with no job of the hook's workflow fails the step with no work done, whatever GitHub concluded", async () => {
    const w = await toProduction(world(lone));
    await finish(w, "ran:docs", "missing");
    const step = await w.step("ran:docs");
    assert.equal(step.state, "failed");
    assert.deepEqual(step.cause, { kind: "no-work" });
    const status = await w.status();
    assert.equal(
      status.steps.find(({ step }) => step === "ran:docs").cause,
      "no job of the hook's workflow ran in the run's latest attempt",
    );
    assert.deepEqual(status.actions, ["retry", "abandon"]);
  });

  test("a completed attempt with no jobs fails the step as never started, and Retry dispatches the hook again", async () => {
    const w = await toProduction(world(lone));
    const runId = await w.dispatchedRun("ran:docs");
    // The hook asked for more permission than its answer grants: GitHub
    // ended the run with no jobs, before any job could claim the step.
    report(w, runId, "never-started");
    await w.wait(FIRST_REMINDER_SECONDS);
    const step = await w.step("ran:docs");
    assert.equal(step.state, "failed");
    assert.deepEqual(step.cause, { kind: "never-started" });
    assert.deepEqual((await w.status()).actions, ["retry", "abandon"]);

    await w.send(w.press("RetryRequested", "delivery-1"));
    await w.deliver();
    assert.equal(commands(w, "DispatchStep", "ran:docs").length, 2);
    assert.deepEqual(w.github.fullReruns, []);
    assert.equal((await w.step("ran:docs")).state, "dispatched");
  });

  test("at the Tracked level a run that completed without claiming the step fails it, and Retry dispatches the hook again", async () => {
    const w = await toProduction(world(lone));
    const runId = await w.dispatchedRun("ran:docs");
    // Its `verify` failed before it asked: nothing of the hook ran.
    report(w, runId, "missing");
    await w.wait(FIRST_REMINDER_SECONDS);
    const step = await w.step("ran:docs");
    assert.equal(step.state, "failed");
    assert.deepEqual(step.cause, { kind: "not-claimed", runId });

    await w.send(w.press("RetryRequested", "delivery-1"));
    await w.deliver();
    assert.equal(commands(w, "DispatchStep", "ran:docs").length, 2);
    assert.deepEqual(w.github.fullReruns, []);
  });

  test("once a newer dispatch exists, the earlier dispatch's run settles nothing", async () => {
    const w = await toProduction(world(lone));
    const first = await w.dispatchedRun("ran:docs");
    report(w, first, "never-started");
    await w.wait(FIRST_REMINDER_SECONDS);
    await w.send(w.press("RetryRequested", "delivery-1"));
    await w.deliver();
    const second = await w.dispatchedRun("ran:docs");
    assert.notEqual(second, first);

    // The earlier run's report and GitHub's report of it change nothing.
    report(w, first, "success");
    const receipt = await w.send(
      hookEvent(w, "StepSucceeded", "ran:docs", first),
    );
    assert.equal(receipt.outcome, "ignored");
    const reads = w.github.hookReads.length;
    await w.wait(FIRST_REMINDER_SECONDS);
    assert.deepEqual(w.github.hookReads.slice(reads), [second]);
    assert.equal((await w.step("ran:docs")).state, "dispatched");
  });
});

describe("failure-and-retry: Retry re-runs a hook's whole run", () => {
  test("Retry re-runs every job of the hook's run, never its failed jobs, and the run keeps its claim", async () => {
    const w = await toProduction(world(lone));
    await w.complete("published:npm");
    const runId = await finish(w, "ran:docs", "failure");
    await w.send(w.press("RetryRequested", "delivery-1"));
    await w.deliver();
    assert.deepEqual(
      commands(w, "RerunStep", "ran:docs").map(({ body }) => body),
      [{ run_id: runId }],
    );
    assert.deepEqual(w.github.fullReruns, [runId]);
    assert.deepEqual(w.github.reruns, []);
    const step = await w.step("ran:docs");
    assert.equal(step.state, "dispatched");
    assert.equal(step.claim, runId);

    // The re-run's `verify` asks in attempt 2, and the hook works there.
    await claim(w, "ran:docs", runId, 2);
    report(w, runId, "success", 2);
    await w.send(hookEvent(w, "StepSucceeded", "ran:docs", runId, 2));
    await w.deliver();
    assert.equal((await w.step("ran:docs")).state, "succeeded");
  });

  test("Retry re-runs the whole run after an attempt GitHub concluded success with the hook skipped", async () => {
    const w = await toProduction(world(lone));
    const runId = await finish(w, "ran:docs", "missing");
    await w.send(w.press("RetryRequested", "delivery-1"));
    await w.deliver();
    assert.deepEqual(w.github.fullReruns, [runId]);
    assert.deepEqual(w.github.reruns, []);
  });

  test("a hook's run older than 30 days, or one GitHub will not re-run, is dispatched again", async () => {
    const old = await toProduction(world(lone));
    await finish(old, "ran:docs", "failure");
    old.clock += 31 * DAY * 1000;
    await old.send(old.press("RetryRequested", "delivery-1"));
    await old.deliver();
    assert.deepEqual(old.github.fullReruns, []);
    assert.equal(commands(old, "DispatchStep", "ran:docs").length, 2);
    assert.equal((await old.step("ran:docs")).claim, undefined);

    const refused = await toProduction(world(lone));
    const runId = await finish(refused, "ran:docs", "failure");
    refused.github.rerunAnswers.push({
      outcome: "refused",
      message: "HTTP 403",
    });
    await refused.send(refused.press("RetryRequested", "delivery-1"));
    await refused.deliver();
    assert.deepEqual(refused.github.fullReruns, [runId]);
    assert.equal(commands(refused, "DispatchStep", "ran:docs").length, 2);
  });
});

describe("dispatching at the Versioned level: a hook's run is adopted from its report", () => {
  for (const [name, runId] of [
    ["the run the unconfirmed dispatch started", 7101],
    ["a run a person started by hand", 7102],
  ]) {
    test(`${name} becomes the step's run, and settles from its completed attempt`, async () => {
      const w = world({ ...lone, level: "versioned" });
      await start(w);
      await w.complete("built");
      w.github.dispatchAnswers.push(
        { outcome: "started", runId: 6101 },
        { outcome: "unknown", message: "no answer" },
      );
      await w.complete("smoked:npm");
      const step = await w.step("ran:docs");
      assert.equal(step.state, "failed");
      assert.equal(step.cause.kind, "dispatch-unconfirmed");
      assert.deepEqual((await w.status()).actions, ["abandon"]);

      // The report names its run and attempt; it does not settle the step.
      report(w, runId, "pending");
      await w.send(hookEvent(w, "StepSucceeded", "ran:docs", runId));
      let adopted = await w.step("ran:docs");
      assert.equal(adopted.run, runId);
      assert.equal(adopted.state, "dispatched");
      await w.deliver();
      assert.equal((await w.step("ran:docs")).state, "dispatched");

      report(w, runId, "success");
      await w.wait(FIRST_REMINDER_SECONDS);
      adopted = await w.step("ran:docs");
      assert.equal(adopted.state, "succeeded");
      assertReadAsHooks(w);
    });
  }

  test("an adopted run whose hook failed offers Retry, which re-runs the whole run", async () => {
    const w = world({ ...lone, level: "versioned" });
    await start(w);
    await w.complete("built");
    w.github.dispatchAnswers.push(
      { outcome: "started", runId: 6101 },
      { outcome: "unknown", message: "no answer" },
    );
    await w.complete("smoked:npm");
    report(w, 7101, "failure");
    await w.send(hookEvent(w, "StepFailed", "ran:docs", 7101));
    await w.deliver();
    const step = await w.step("ran:docs");
    assert.equal(step.state, "failed");
    assert.deepEqual(step.cause, { kind: "job", jobResult: "failure" });
    await w.send(w.press("RetryRequested", "delivery-1"));
    await w.deliver();
    assert.deepEqual(w.github.fullReruns, [7101]);
  });
});

describe("release-end: a hook's run holds release order until it settles", () => {
  test("a hook's run in progress when the release ended keeps its follow-ups until hook-settlement settles it", async () => {
    const w = await toProduction(world(lone));
    const runId = await w.dispatchedRun("ran:docs");
    await claim(w, "ran:docs", runId);
    await w.send(w.superseded("812345678/0.7.0"));
    assert.equal(w.index.summaries.at(-1).releaseRunInProgress, true);

    // Its report still settles nothing, and prompts a read at once.
    await w.send(hookEvent(w, "StepFailed", "ran:docs", runId));
    await w.deliver();
    assert.equal((await w.step("ran:docs")).releaseRun, "in-progress");
    assert.equal(w.index.summaries.at(-1).releaseRunInProgress, true);

    report(w, runId, "failure");
    await w.wait(FIRST_REMINDER_SECONDS);
    assert.equal((await w.step("ran:docs")).releaseRun, "finished");
    assert.equal(w.index.summaries.at(-1).releaseRunInProgress, false);
    assert.deepEqual(w.reminders(), []);
  });
});

describe("dispatch-verification: a hook's run is held to its release unit's tag", () => {
  test("a hook's run is refused unless it runs the hook's workflow at its unit's tag; any other step's at the release's tag", async () => {
    const w = await start(world(intentional));
    const refusal = (step, workflow, tag) =>
      w.saga.refusal({ step, workflow, ...(tag ? { tag } : {}) });
    assert.equal(
      await refusal("ran:docs", "run-docs.yml", "intentional-docs@0.1.6"),
      undefined,
    );
    assert.equal(
      await refusal("ran:product-page", "run-product-page.yml", "0.5.2"),
      undefined,
    );
    assert.equal(
      await refusal("ran:docs", "run-docs.yml", "0.5.2"),
      "ran:docs runs only at refs/tags/intentional-docs@0.1.6",
    );
    assert.equal(
      await refusal("ran:docs", "run-docs.yml"),
      "ran:docs runs only at refs/tags/intentional-docs@0.1.6",
      "a run whose tag is not named is at the release's tag",
    );
    assert.equal(
      await refusal(
        "ran:docs",
        "run-product-page.yml",
        "intentional-docs@0.1.6",
      ),
      "ran:docs runs only from .github/workflows/run-docs.yml",
    );
    assert.equal(
      await refusal("published:npm", "publish.yml", "intentional-docs@0.1.6"),
      "published:npm runs only at refs/tags/0.5.2",
    );
    assert.equal(await refusal("published:npm", "publish.yml"), undefined);
  });

  test("before the release starts no hook's run is refused: the saga tells it to stop", async () => {
    const w = world(intentional);
    assert.equal(
      await w.saga.refusal({
        step: "ran:docs",
        workflow: "run-docs.yml",
        tag: "0.5.2",
      }),
      undefined,
    );
    assert.deepEqual(
      await w.saga.verify({ step: "ran:docs", runId: 7001, attempt: 1 }),
      { answer: "stop", reason: "the release has not started" },
    );
  });
});

describe("review round 1: what a Versioned hook's report may adopt", () => {
  test("a late report from an earlier dispatch's run neither adopts it nor brings Retry back", async () => {
    const w = world({ ...lone, level: "versioned" });
    await start(w);
    await w.complete("built");
    await w.complete("smoked:npm");
    const first = await w.dispatchedRun("ran:docs");
    report(w, first, "failure");
    await w.wait(FIRST_REMINDER_SECONDS);
    assert.equal((await w.step("ran:docs")).cause.kind, "job");

    // Retry: GitHub refuses the whole re-run, and the new dispatch's answer
    // is lost.
    w.github.rerunAnswers.push({ outcome: "refused", message: "HTTP 403" });
    w.github.dispatchAnswers.push({ outcome: "unknown", message: "no answer" });
    await w.send(w.press("RetryRequested", "delivery-1"));
    await w.deliver();
    assert.equal(commands(w, "DispatchStep", "ran:docs").length, 2);
    assert.equal((await w.step("ran:docs")).cause.kind, "dispatch-unconfirmed");

    // The first run's report, delayed until now.
    const receipt = await w.send(hookEvent(w, "StepFailed", "ran:docs", first));
    assert.equal(receipt.outcome, "ignored");
    await w.deliver();
    const step = await w.step("ran:docs");
    assert.equal(step.state, "failed");
    assert.equal(step.cause.kind, "dispatch-unconfirmed");
    assert.equal(step.run, undefined);
    assert.deepEqual(
      step.ignored.map(({ runId }) => runId),
      [first],
    );
    assert.deepEqual((await w.status()).actions, ["abandon"]);
  });

  test("a report from another workflow, or from the hook's workflow at another ref, adopts no run", async () => {
    for (const [name, from] of [
      ["another hook's workflow", { workflow: "run-product-page.yml" }],
      ["the release's tag", { ref: "refs/tags/0.5.2" }],
      ["a branch", { ref: "refs/heads/main" }],
    ]) {
      const w = world({ ...intentional, level: "versioned" });
      await toProduction(w);
      await w.complete("published:github-release");
      w.github.dispatchAnswers.push({
        outcome: "unknown",
        message: "no answer",
      });
      w.targets.answers.set("github-release", { state: "serving" });
      await w.wait(FIRST_REMINDER_SECONDS);
      assert.equal(
        (await w.step("ran:docs")).cause?.kind,
        "dispatch-unconfirmed",
        name,
      );

      // A run that is not the docs hook's reports ran:docs; its jobs show
      // success.
      report(w, 7201, "success");
      await w.send(hookEvent(w, "StepSucceeded", "ran:docs", 7201, 1, from));
      await w.wait(FIRST_REMINDER_SECONDS);
      const step = await w.step("ran:docs");
      assert.equal(step.state, "failed", name);
      assert.equal(step.run, undefined, name);
      assert.ok(!w.github.hookReads.includes(7201), name);

      // The hook's own workflow at its unit's tag is adopted.
      report(w, 7202, "success");
      await w.send(hookEvent(w, "StepSucceeded", "ran:docs", 7202));
      await w.deliver();
      assert.equal((await w.step("ran:docs")).state, "succeeded", name);
      assert.equal((await w.step("ran:docs")).run, 7202, name);
    }
  });

  for (const held of ["queued", "rate-limited"]) {
    test(`a run adopted while the hook's dispatch is ${held} keeps the dispatch from starting a second run`, async () => {
      const w = world({ ...lone, level: "versioned" });
      await start(w);
      await w.complete("built");
      // published:npm starts; the hook's dispatch is rate-limited, or is
      // still on the queue when the hook's report arrives.
      w.github.dispatchAnswers.push(
        { outcome: "started", runId: 6101 },
        { outcome: "rate-limited", retryAfterSeconds: 600 },
      );
      const smoke = await w.dispatchedRun("smoked:npm");
      w.github.runs.set(smoke, {
        status: "completed",
        attempt: 1,
        working: "success",
        report: "success",
      });
      await w.send(w.succeeded("smoked:npm", smoke));
      let command;
      if (held === "queued") {
        command = w.queue.find(
          (m) => m.body.type === "DispatchStep" && m.body.step === "ran:docs",
        );
        w.queue.splice(w.queue.indexOf(command), 1);
      }
      await w.deliver();
      const calls = () =>
        w.github.dispatches.filter(({ step }) => step === "ran:docs").length;
      const before = calls();
      assert.equal(before, held === "queued" ? 0 : 1);

      // A person starts the hook by hand; its report names its run.
      report(w, 7301, "pending");
      await w.send(hookEvent(w, "StepSucceeded", "ran:docs", 7301));
      if (command) await w.send(command.body);
      await w.wait(600);
      await w.wait(1200);
      assert.equal(calls(), before, "no second run of the hook");
      assert.equal(commands(w, "DispatchStep", "ran:docs").length, 1);
      const step = await w.step("ran:docs");
      assert.equal(step.run, 7301);
      assert.equal(step.state, "dispatched");

      report(w, 7301, "success");
      await w.wait(3600);
      assert.equal((await w.step("ran:docs")).state, "succeeded");
      assert.equal(calls(), before);
    });
  }
});
