import assert from "node:assert/strict";
import { test } from "node:test";
import { RERUN_CONFIRM_SECONDS } from "../src/saga/saga.ts";
import { AttemptGitHub } from "./support/attempt-github.ts";
import { World } from "./support/saga-world.ts";

// A property test of how the saga follows a step's workflow runs and their
// attempts: the build, whose event carries its staged files, on odd seeds,
// and a publish step on even ones. Each seed plays a random interleaving of
// what GitHub, the people and the queue can do: attempts verifying and
// finishing, the working job and the report job ending apart (a report job
// cancelled or failed after it sent its event, or before), reports arriving
// late, out of order and twice, people re-running a run in GitHub, stale and
// lagging reads, timers firing, Retry, re-runs GitHub refuses, rate-limits,
// never receives or never confirms, commands held on the queue, and the
// release being abandoned at any point. After every action it checks the
// invariants below; then it plays the release to its end and checks it got
// there.
//
// A failure names its seed and the actions that led to it. Replay one seed
// with SAGA_PROPERTY_SEED=<seed>; run more with SAGA_PROPERTY_RUNS=<count>.

const plan = { targets: { npm: { kind: "npm" } } };
const runs = Number(process.env.SAGA_PROPERTY_RUNS ?? 300);
const only = process.env.SAGA_PROPERTY_SEED;
const ACTIONS = 40;

/** A small seeded generator (mulberry32), so a failing seed replays exactly. */
const generator = (seed) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const play = async (seed) => {
  const STEP = seed % 2 === 0 ? "published:npm" : "built";
  const random = generator(seed);
  const pick = (items) => items[Math.floor(random() * items.length)];
  const github = new AttemptGitHub();
  const w = new World(plan, { github });
  github.now = () => w.clock;
  const trace = [];
  const fail = (message) => {
    throw new Error(
      `seed ${seed}: ${message}\n  ${trace.join("\n  ")}\n  (replay with SAGA_PROPERTY_SEED=${seed})`,
    );
  };

  await w.send(w.releaseStarted());
  await w.deliver();
  for (const step of STEP === "built" ? [] : ["built", "smoked:npm"]) {
    const runId = await w.dispatchedRun(step);
    await w.complete(step);
    Object.assign(github.latest(runId), {
      status: "completed",
      working: "success",
      report: "success",
    });
  }
  assert.equal((await w.step(STEP)).state, "dispatched");

  // The driver tracks permitted attempts separately from the saga's trusted observations.
  const verified = new Map();
  const seen = new Map();
  const isVerified = (runId, n) => verified.get(runId)?.has(n) ?? false;
  const raise = (runId, n) =>
    seen.set(runId, Math.max(seen.get(runId) ?? 0, n));
  const pending = [];
  const held = [];
  let holding = false;
  let abandoned = false;
  let deliveries = 0;
  const floors = new Map();
  /** The latest attempt the saga had seen of a run when Retry re-ran it. */
  const retriedFrom = new Map();
  /** What the saga knows of the cause of a run's latest attempt it has seen. */
  const latestCause = (step, runId) => {
    const run = step.runs.find((known) => known.id === runId);
    if (!run) return undefined;
    const floor = Math.max(0, ...Object.keys(run.attempts).map(Number));
    return run.attempts[String(floor)]?.cause;
  };
  const sagaFloor = (step, runId) => {
    const run = step.runs.find((known) => known.id === runId);
    return run ? Math.max(0, ...Object.keys(run.attempts).map(Number)) : 0;
  };
  const violations = [];

  // Invariant 5: GitHub is never asked to start another run of the step
  // while an attempt that claimed it is running.
  const dispatchWorkflow = github.dispatchWorkflow.bind(github);
  github.dispatchWorkflow = async (request) => {
    if (request.inputs.step === STEP)
      for (const runId of runsOfStep()) {
        const latest = github.latest(runId);
        if (latest?.status === "running" && isVerified(runId, latest.n))
          violations.push(
            `${STEP} was dispatched again while attempt ${latest.n} of run ${runId}, which claimed it, was running`,
          );
      }
    return dispatchWorkflow(request);
  };
  /** The step's runs in GitHub, oldest first. */
  const runsOfStep = () => github.runsOf.get(STEP) ?? [];
  /** A run of the step: usually the one the saga counts, or any other. */
  const someRun = async () => {
    const counted = (await w.step(STEP)).run;
    const runs = runsOfStep();
    return random() < 0.7 && counted !== undefined
      ? counted
      : pick([runs.at(-1), ...runs]);
  };

  // Every message reaches the saga through here. Invariant 2: evidence from
  // an attempt older than one the saga has accepted never changes the step.
  const send = w.send.bind(w);
  w.send = async (envelope) => {
    if (holding && envelope.kind === "command") {
      held.push(envelope);
      trace.push(`  hold ${envelope.type} ${envelope.id}`);
      return { outcome: "held" };
    }
    const before = await w.step(STEP);
    const openBefore = (await w.state()).state === "open";
    const floorBefore = new Map(seen);
    github.lastServed = undefined;
    /** GitHub would answer a read of a run truthfully during this delivery. */
    const truthfulReads = github.staleRead === undefined && !github.lagRead;
    const receipt = await send(envelope);
    const githubDid = github.log.splice(0);
    for (const line of githubDid) trace.push(`  GitHub: ${line}`);
    /** GitHub refused the saga's re-run in this delivery: none is coming. */
    const refusedNow = githubDid.some((line) => line.includes(": refused"));
    const after = await w.step(STEP);
    let evidence;
    if (envelope.type === "StepSucceeded" || envelope.type === "StepFailed")
      evidence = {
        runId: Number(envelope.provenance.run_id),
        attempt: Number(envelope.provenance.run_attempt),
      };
    else if (envelope.step === STEP && github.lastServed)
      evidence = github.lastServed;
    if (
      envelope.type === "RetryRequested" &&
      before.state === "failed" &&
      after.state === "dispatched" &&
      after.dispatch?.type === "RerunStep"
    )
      retriedFrom.set(after.run, sagaFloor(after, after.run));
    // Invariant 7: once Retry has asked for a re-run, no report about the
    // attempt it re-runs, or an older one, fails the step again before the
    // re-run has had ten minutes from the saga's call to show, unless GitHub
    // refused the re-run.
    const calledAt = before.dispatch?.calledAt;
    if (
      evidence &&
      !refusedNow &&
      envelope.step === STEP &&
      before.state === "dispatched" &&
      after.state === "failed" &&
      retriedFrom.has(evidence.runId) &&
      evidence.attempt <= retriedFrom.get(evidence.runId) &&
      (calledAt === undefined ||
        w.clock - Date.parse(calledAt) < RERUN_CONFIRM_SECONDS * 1000)
    )
      fail(
        `attempt ${evidence.attempt} of run ${evidence.runId}, which Retry re-ran, failed ${STEP} again before the re-run could show`,
      );
    if (after.state !== "dispatched" || after.dispatch?.type !== "RerunStep")
      retriedFrom.clear();
    // Invariant 9: once GitHub has refused the saga's re-run because the
    // run's latest attempt has no failed job, and GitHub would have shown the
    // saga that attempt truthfully, the release check no longer offers Retry.
    if (
      refusedNow &&
      truthfulReads &&
      openBefore &&
      after.state === "failed" &&
      after.run !== undefined &&
      github.refusedNoFailed.get(after.run) ===
        after.runs.find(({ id }) => id === after.run)?.authorizedAttempt &&
      (await w.status()).actions.includes("retry")
    )
      fail(
        `GitHub refused to re-run run ${after.run}: its attempt ${github.latest(after.run).n} has no failed job, but ${STEP} still offers Retry`,
      );
    // Invariant 6: only Retry, or an attempt that verifies, brings a failed
    // step back; no report does.
    if (
      before.state === "failed" &&
      after.state === "dispatched" &&
      envelope.type !== "RetryRequested"
    )
      fail(`a ${envelope.type} brought ${STEP} back from failed`);
    // Invariant 8: a success event from the step's run about the latest
    // attempt the saga has seen is never lost: the step succeeds, with the
    // event's staged files for the build.
    if (
      envelope.type === "StepSucceeded" &&
      envelope.step === STEP &&
      openBefore &&
      receipt.outcome !== "duplicate" &&
      before.run === evidence.runId &&
      evidence.attempt ===
        before.runs.find(({ id }) => id === before.run)?.authorizedAttempt &&
      (after.state !== "succeeded" ||
        (STEP === "built" &&
          JSON.stringify(after.result) !==
            JSON.stringify(envelope.body.result)))
    )
      fail(
        `the success event of attempt ${evidence.attempt} of run ${evidence.runId}, the latest the saga had seen, was lost: ${STEP} is ${after.state}`,
      );
    if (evidence && envelope.step === STEP) {
      trace.push(
        `  ${envelope.type} about run ${evidence.runId} attempt ${evidence.attempt}: ${receipt.outcome}; step ${before.state} -> ${after.state}`,
      );
      const floor = floorBefore.get(evidence.runId) ?? 0;
      // A refusal restores the failure of the latest attempt the saga has
      // seen; the read made with it does not cause that.
      const restoredByRefusal =
        refusedNow &&
        after.state === "failed" &&
        JSON.stringify(after.cause) ===
          JSON.stringify(latestCause(after, evidence.runId));
      if (
        evidence.attempt < floor &&
        !restoredByRefusal &&
        (before.state !== after.state ||
          JSON.stringify(before.cause) !== JSON.stringify(after.cause))
      )
        fail(
          `attempt ${evidence.attempt} of run ${evidence.runId}, older than attempt ${floor}, changed ${STEP} from ${before.state} to ${after.state}`,
        );
      // Evidence the saga applied, an event or GitHub's report of the run,
      // shows the attempt exists.
      if (receipt.outcome === "applied")
        raise(evidence.runId, evidence.attempt);
    }
    return receipt;
  };

  const check = async (label) => {
    if (violations.length > 0) fail(`${label}: ${violations[0]}`);
    const state = await w.state();
    const step = state.steps[STEP];
    const open = state.state === "open";
    // Invariant 1: a run's floor, the latest attempt the saga has seen, never
    // falls.
    for (const run of step.runs) {
      if (!run.attempts) continue;
      const floor = Math.max(0, ...Object.keys(run.attempts).map(Number));
      if (floor < (floors.get(run.id) ?? 0))
        fail(`${label}: the floor of run ${run.id} fell to ${floor}`);
      floors.set(run.id, floor);
    }
    // Invariant 3: once an attempt has been observed, the step shows failed only
    // if that attempt or a newer one failed.
    if (step.state === "failed" && step.run !== undefined) {
      const newest = sagaFloor(step, step.run);
      const failedSince = (github.truth.get(step.run) ?? []).some(
        (attempt) =>
          attempt.n >= newest &&
          attempt.status === "completed" &&
          (attempt.working !== "success" ||
            (STEP === "built" && attempt.report !== "success")),
      );
      if (newest > 0 && !failedSince)
        fail(
          `${label}: ${STEP} shows failed, but attempt ${newest} of run ${step.run} was observed and no attempt since has failed`,
        );
    }
    // Invariant 4: a follow-up that could see the step succeed is never
    // cleared while it may.
    if (open && step.state === "dispatched" && !step.reminder)
      fail(`${label}: ${STEP} is dispatched with no follow-up`);
    if (step.run !== undefined) {
      // An attempt may still succeed while its working job has not finished.
      // After the release ends, only a release run (a production deployment
      // or a publish) keeps its follow-ups.
      const latest = github.latest(step.run);
      if (
        latest?.status === "running" &&
        latest.working === "pending" &&
        isVerified(step.run, latest.n) &&
        sagaFloor(step, step.run) >= latest.n &&
        (open || STEP.startsWith("published:")) &&
        (step.state !== "dispatched" ||
          !step.reminder ||
          (!open && step.releaseRun !== "in-progress"))
      )
        fail(
          `${label}: attempt ${latest.n} of run ${step.run} verified and is running, but ${STEP} is ${step.state}${step.reminder ? "" : " with no follow-up"}${open ? "" : `, release run ${step.releaseRun}`}`,
        );
      // An open build also still needs its report: while the report job of
      // the latest attempt the saga has seen still runs, the build stays
      // dispatched with a follow-up. A report-only re-run carries a working
      // job that succeeded and does not verify again.
      if (
        STEP === "built" &&
        open &&
        latest?.status === "running" &&
        latest.working === "success" &&
        latest.report === "pending" &&
        sagaFloor(step, step.run) >= latest.n &&
        step.state !== "succeeded" &&
        (step.state !== "dispatched" || !step.reminder)
      )
        fail(
          `${label}: the report job of attempt ${latest.n} of run ${step.run}, which the saga has seen, is still running, but built is ${step.state}${step.reminder ? "" : " with no follow-up"}`,
        );
    }
  };

  const verify = async (runId, n) => {
    const answer = await w.verify({ step: STEP, runId, attempt: n });
    trace.push(`  verify run ${runId} attempt ${n}: ${answer.answer}`);
    if (answer.answer === "run") {
      verified.set(runId, (verified.get(runId) ?? new Set()).add(n));
    }
    return answer;
  };

  /** The attempt's report job's event. */
  const report = (runId, attempt) =>
    attempt.working === "success"
      ? w.succeeded(STEP, runId, attempt.n)
      : w.failed(STEP, runId, attempt.working, attempt.n);
  /** Whether any attempt of the run claimed the step. */
  const claimed = (runId) => (verified.get(runId)?.size ?? 0) > 0;

  /**
   * Ends an attempt. A working job that runs asks dispatch verification as
   * it starts, unless the service is unreachable; one told to stop does no
   * work. A re-run of failed jobs carries a working job that succeeded. The
   * report job sends the result of work done for the claiming run, and can
   * then end cancelled or failed after sending, or fail before.
   */
  const finish = async (runId, attempt, outcome = {}) => {
    let working = "success";
    let reports = false;
    if (!attempt.workingRan) {
      reports = claimed(runId);
    } else if (!outcome.working && random() < 0.1) {
      working = "failure";
      trace.push(
        `  run ${runId} attempt ${attempt.n} cannot reach the service`,
      );
    } else {
      if (!isVerified(runId, attempt.n)) await verify(runId, attempt.n);
      if (isVerified(runId, attempt.n)) {
        working =
          outcome.working ??
          pick(["success", "success", "failure", "cancelled"]);
        reports = true;
      } else {
        working = "failure";
      }
    }
    const reportJob = !reports
      ? "nothing to send"
      : (outcome.report ??
        pick([
          "sent",
          "sent",
          "sent",
          "cancelled after sending",
          "failed after sending",
          "failed before sending",
        ]));
    Object.assign(attempt, {
      status: "completed",
      working,
      report:
        reportJob === "sent"
          ? "success"
          : reportJob === "nothing to send"
            ? "skipped"
            : reportJob === "cancelled after sending"
              ? "cancelled"
              : "failure",
    });
    if (reports && reportJob !== "failed before sending")
      pending.push(report(runId, attempt));
    trace.push(
      `  run ${runId} attempt ${attempt.n} ends: working ${working}${attempt.workingRan ? "" : " (carried)"}, report ${reportJob}`,
    );
  };

  const actions = [
    [
      6,
      "verify the latest attempt",
      async () => {
        const runId = await someRun();
        const latest = github.latest(runId);
        // A carried working job does not run, so it does not ask.
        if (latest?.status === "running" && latest.workingRan)
          await verify(runId, latest.n);
      },
    ],
    [
      1,
      "verify an older attempt late",
      async () => {
        const runId = await someRun();
        const latest = github.latest(runId);
        if (!latest || latest.n < 2) return;
        const n = 1 + Math.floor(random() * (latest.n - 1));
        const before = await w.state();
        await verify(runId, n);
        assert.deepEqual(await w.state(), before);
      },
    ],
    [
      4,
      "finish the latest attempt",
      async () => {
        const runId = await someRun();
        const latest = github.latest(runId);
        if (latest?.status === "running") await finish(runId, latest);
      },
    ],
    [
      5,
      "deliver a report",
      async () => {
        if (pending.length === 0) return;
        const index = Math.floor(random() * pending.length);
        const event = pending[index];
        if (random() < 0.7) pending.splice(index, 1);
        await w.send(event);
        await w.deliver();
      },
    ],
    [
      2,
      "re-run the run in GitHub",
      async () => {
        const runId = await someRun();
        // A person re-runs the run's failed jobs, or all of them; a full
        // re-run of a build whose report was lost is told to stop.
        const all = random() < 0.5;
        if (github.startAttempt(runId, all))
          trace.push(
            `  a person re-runs ${all ? "all" : "the failed"} jobs of run ${runId}: attempt ${github.latest(runId).n}`,
          );
      },
    ],
    [
      2,
      "let the next read of the run be stale",
      async () => {
        const latest = github.latest(await someRun());
        if (latest && latest.n > 1) {
          github.staleRead = 1 + Math.floor(random() * (latest.n - 1));
          trace.push(`  the next read reports attempt ${github.staleRead}`);
        }
      },
    ],
    [
      1,
      "let the next read lag behind",
      async () => {
        github.lagRead = true;
        trace.push("  the next read reports the latest attempt as running");
      },
    ],
    [
      6,
      "let time pass",
      async () => {
        const seconds = pick([30, 60, 120, 300, 600, 900, 1800, 3600]);
        trace.push(`  wait ${seconds}s`);
        await w.wait(seconds);
      },
    ],
    [
      3,
      "press Retry",
      async () => {
        await w.send(
          w.press("RetryRequested", `retry-${seed}-${++deliveries}`),
        );
        await w.deliver();
      },
    ],
    [
      2,
      "script the next re-run",
      async () => {
        const script = pick([
          "lost",
          "unconfirmed",
          "slow",
          "rate-limited",
          "refused",
        ]);
        github.rerunScript.push(script);
        if (script === "slow") github.slowSeconds = pick([60, 120, 240, 300]);
        trace.push(`  the next re-run is ${script}`);
      },
    ],
    [
      2,
      "hold or release commands",
      async () => {
        holding = !holding;
        if (!holding)
          for (const command of held.splice(0)) await w.send(command);
        await w.deliver();
      },
    ],
    [
      1,
      "abandon the release",
      async () => {
        if (abandoned || random() < 0.5) return;
        abandoned = true;
        await w.send(w.press("ReleaseAbandoned", `abandon-${seed}`));
        await w.deliver();
      },
    ],
  ];
  const total = actions.reduce((sum, [weight]) => sum + weight, 0);

  /** An action drawn at random, in proportion to its weight. */
  const draw = () => {
    let roll = random() * total;
    for (const action of actions) {
      roll -= action[0];
      if (roll < 0) return action;
    }
    return actions[actions.length - 1];
  };

  for (let i = 0; i < ACTIONS; i += 1) {
    const [, name, act] = draw();
    trace.push(name);
    await act();
    await check(name);
  }

  // Play the release to its end: nothing is held or scripted any more, each
  // running attempt verifies and succeeds, and every report on its way
  // arrives, before the drain judges where the release stands.
  trace.push("drain");
  holding = false;
  github.rerunScript = [];
  /**
   * Whether GitHub, as modeled, could still recover the build's report: an
   * attempt running or about to start, a report on its way, or a failed
   * report job it would re-run. A working job that failed verification
   * can still be re-run by GitHub, but cannot recover a staged build.
   */
  const recoveryLeft = (step) =>
    pending.length > 0 ||
    held.length > 0 ||
    runsOfStep().some(
      (runId) =>
        github.latest(runId)?.status === "running" ||
        github.appearing.has(runId),
    ) ||
    (step.run !== undefined &&
      ["failure", "cancelled"].includes(github.latest(step.run)?.report) &&
      github.canRerun(step.run));
  /**
   * The one hold the design leaves for a person: a build whose report was
   * lost, once GitHub can no longer recover it, waits to be abandoned, as a
   * new dispatch would build again.
   */
  const holdsForAbandon = (step) =>
    step.state === "failed" &&
    step.cause?.kind === "report-lost" &&
    !recoveryLeft(step);
  for (let i = 0; i < 30; i += 1) {
    for (const command of held.splice(0)) await w.send(command);
    for (const runId of runsOfStep()) {
      const latest = github.latest(runId);
      if (latest?.status !== "running") continue;
      await finish(runId, latest, { working: "success", report: "sent" });
    }
    for (const event of pending.splice(0)) await w.send(event);
    await w.deliver();
    await w.wait(3600);
    await check("drain");
    const state = await w.state();
    const step = state.steps[STEP];
    if (
      state.state === "open"
        ? step.state === "succeeded" || holdsForAbandon(step)
        : step.releaseRun !== "in-progress"
    )
      break;
    if (state.state === "open" && step.state === "failed") {
      await w.send(w.press("RetryRequested", `retry-${seed}-${++deliveries}`));
      await w.deliver();
    }
  }
  const state = await w.state();
  const step = state.steps[STEP];
  if (
    state.state === "open" &&
    step.state !== "succeeded" &&
    !holdsForAbandon(step)
  )
    fail(`the release never got past ${STEP}: it is ${step.state}`);
  if (state.state !== "open") {
    if (step.releaseRun === "in-progress")
      fail(
        `${STEP} is still a release run in progress after the release ended`,
      );
    if (w.index.summaries.at(-1)?.releaseRunInProgress)
      fail("the index still sees a release run in progress");
  }
};

test(`a step's attempts only move forward, over ${only ? `seed ${only}` : `${runs} random interleavings`}`, {
  timeout: 300_000,
}, async () => {
  const seeds = only
    ? [Number(only)]
    : Array.from({ length: runs }, (_, i) => i + 1);
  const failures = [];
  for (const seed of seeds) {
    try {
      await play(seed);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0)
    assert.fail(
      `${failures.length} of ${seeds.length} seeds broke an invariant:\n${failures
        .map((error) => `  ${error.message.split("\n")[0]}`)
        .join("\n")}\n\nThe first, step by step:\n${failures[0].message}`,
    );
});
