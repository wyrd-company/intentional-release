import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createTestHarness } from "wrangler";
import { releaseIndexOf } from "../src/state/ports.ts";
import { createWebhookHandler } from "../src/webhook/index.ts";
import { installed, retryPressed } from "./fixtures/github-webhooks.mjs";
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
    // The saga dispatches `built` through its command on the queue. This
    // repository has no App registration, so the dispatch is refused. The
    // second ReleaseStarted, a duplicate, dispatches nothing more.
    const status = await until(async () => {
      const current = await ask((saga) => saga.status());
      return current?.steps[0].state === "failed" ? current : undefined;
    }, "built to be dispatched and refused");
    assert.equal(status.releaseId, release.releaseId);
    assert.deepEqual(status.steps[0], {
      step: "built",
      state: "failed",
      attempts: 1,
      cause:
        "GitHub refused the dispatch: No matching GitHub App registration for the release repository",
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
        await ask((saga) =>
          saga.verify({
            step: "smoked:npm",
            runId: 7001,
            attempt: 1,
            workflow: "smoke.yml",
          }),
        ),
      ),
      { answer: "stop", reason: "smoked:npm has not been dispatched" },
    );

    // Dispatch verification holds a run to the workflow the plan gives its
    // step: a run of another workflow is refused and claims nothing, even
    // for the failed build, which the first run of release.yml to ask claims.
    const claimOf = async () => {
      const [row] = await storage.exec("SELECT state FROM saga");
      return JSON.parse(row.state).steps.built.claim;
    };
    const build = (workflow) =>
      ask((saga) =>
        saga.verify({ step: "built", runId: 7002, attempt: 1, workflow }),
      );
    assert.deepEqual(plain(await build("publish.yml")), {
      refused: "workflow-not-allowed",
      detail: "built runs only from .github/workflows/release.yml",
    });
    assert.equal(await claimOf(), undefined);
    assert.deepEqual(plain(await build("release.yml")), { answer: "run" });
    assert.equal(await claimOf(), 7002);
  } catch (error) {
    server.debug();
    throw error;
  } finally {
    await server.close();
  }
});

test("a press on a release check the saga created reaches the saga through the webhook Worker", {
  timeout: 90_000,
}, async () => {
  const secret = "local webhook fixture secret";
  const server = createTestHarness({
    workers: [
      {
        configPath: "src/webhook/wrangler.json",
        secrets: { GITHUB_WEBHOOK_SECRET: secret },
      },
      { configPath: "src/state/wrangler.json" },
    ],
  });
  const repositoryId = retryPressed.repository.id;
  const repositoryOwnerId = retryPressed.repository.owner.id;
  const checkRunId = retryPressed.check_run.id;
  const webhookPath = "/webhooks/github";
  const delivery = (event, payload, deliveryId) => {
    const body = JSON.stringify(payload);
    const digest = createHmac("sha256", secret).update(body).digest("hex");
    return {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": deliveryId,
        "x-hub-signature-256": `sha256=${digest}`,
      },
    };
  };
  // GitHub's answers to the webhook Worker's permission check: the presser
  // has write access.
  const githubFetch = async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/access_tokens"))
      return Response.json({ token: "installation-token" }, { status: 201 });
    if (path === `/repositories/${repositoryId}`)
      return Response.json({
        id: repositoryId,
        owner: { id: repositoryOwnerId },
        full_name: retryPressed.repository.full_name,
        default_branch: "main",
      });
    if (path.endsWith(`/collaborators/${retryPressed.sender.login}/permission`))
      return Response.json({
        permission: "write",
        user: { id: retryPressed.sender.id },
      });
    return new Response(null, { status: 404 });
  };
  const appKey = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  }).privateKey.export({ format: "pem", type: "pkcs1" });

  try {
    await server.listen();
    const webhook = server.getWorker("intentional-release-webhook");
    const bindings = await webhook.getEnv();
    const index = bindings.RELEASE_INDEX.getByName(String(repositoryId));
    // The repository registers through the webhook Worker's own route.
    assert.equal(
      (
        await webhook.fetch(
          webhookPath,
          delivery("installation", installed, "i-1"),
        )
      ).status,
      204,
    );

    // A release whose build failed, so Retry has something to do. Its saga
    // runs here with a fake GitHub that creates the release check, and the
    // release index port given.
    const startRelease = async (releaseIndex) => {
      const release = new World(
        { targets: { npm: { kind: "npm" } } },
        { repositoryId, repositoryOwnerId, releaseIndex },
      );
      release.github.nextCheckRunId = checkRunId;
      release.github.dispatchAnswers.push({
        outcome: "refused",
        message: "not yet",
      });
      await release.send(release.releaseStarted());
      await release.deliver();
      assert.equal((await release.step("built")).state, "failed");
      assert.equal((await release.state()).check.id, checkRunId);
      return release;
    };
    // The webhook Worker's handling of a press, as merged, with its event
    // handed to the release's saga.
    const press = async (release, deliveryId) => {
      const events = [];
      const response = await createWebhookHandler(githubFetch).fetch(
        new Request(
          `https://release.intentional.foo${webhookPath}`,
          delivery("check_run", retryPressed, deliveryId),
        ),
        {
          GITHUB_APP_ID: "12345",
          GITHUB_APP_PRIVATE_KEY: appKey,
          GITHUB_WEBHOOK_SECRET: { get: async () => secret },
          REPOSITORY_REGISTRATIONS: bindings.REPOSITORY_REGISTRATIONS,
          RELEASE_INDEX: bindings.RELEASE_INDEX,
          RELEASE_EVENTS: {
            getByName: () => ({ enqueue: async (event) => events.push(event) }),
          },
        },
      );
      for (const event of events) await release.send(event);
      await release.deliver();
      return { status: response.status, events };
    };

    // Without the wiring, the index never learns the check, so the webhook
    // Worker refuses the press.
    const unwired = await startRelease({
      async releaseChanged() {},
      async recordReleaseCheck() {},
      async releaseOrder() {
        return { state: "waiting" };
      },
    });
    const refused = await press(unwired, "p-1");
    assert.equal(refused.status, 403);
    assert.deepEqual(refused.events, []);
    assert.deepEqual(unwired.github.stepsDispatched(), ["built"]);

    // With it, the saga's check is in the index, and the press reaches the
    // saga, which retries the build under a new check run the index records.
    const wired = await startRelease(releaseIndexOf(bindings.RELEASE_INDEX));
    assert.equal(
      await index.findReleaseForCheckRun(checkRunId),
      wired.releaseId,
    );
    const accepted = await press(wired, "p-2");
    assert.equal(accepted.status, 202);
    assert.equal(accepted.events.length, 1);
    assert.equal(accepted.events[0].type, "RetryRequested");
    assert.equal(accepted.events[0].release_id, wired.releaseId);
    assert.deepEqual(wired.github.stepsDispatched(), ["built", "built"]);
    const current = (await wired.state()).check.id;
    assert.notEqual(current, checkRunId);
    assert.equal(await index.findReleaseForCheckRun(current), wired.releaseId);
  } catch (error) {
    server.debug();
    throw error;
  } finally {
    await server.close();
  }
});

test("the state Worker follows a dispatched run, retries its lost report and records the current GitHub check", {
  timeout: 90_000,
}, async () => {
  const stateConfig = JSON.parse(
    await readFile("src/state/wrangler.json", "utf8"),
  );
  delete stateConfig.secrets_store_secrets;
  const appKey = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  }).privateKey.export({ format: "pem", type: "pkcs1" });
  const server = createTestHarness({
    workers: [
      {
        config: {
          ...stateConfig,
          main: "tests/fixtures/saga-github-worker.mjs",
        },
        secrets: { GITHUB_APP_PRIVATE_KEY: appKey },
      },
      { configPath: "src/consumer/wrangler.json" },
    ],
  });
  try {
    await server.listen();
    const state = server.getWorker(stateConfig.name);
    const consumer = server.getWorker("intentional-release-consumer");
    const { RELEASE_INDEX, RELEASE_MESSAGES, REPOSITORY_REGISTRATIONS } =
      await state.getEnv();
    const { RELEASE_SAGAS } = await consumer.getEnv();
    const release = new World({ tag: "v0.7.0" });
    await REPOSITORY_REGISTRATIONS.getByName("github").apply(
      "test-registration",
      {
        action: "register",
        installationId: 51,
        repositoryOwnerId: release.repositoryOwnerId,
        repositoryIds: [release.repositoryId],
      },
    );

    const saga = RELEASE_SAGAS.getByName(release.releaseId);
    const index = RELEASE_INDEX.getByName(String(release.repositoryId));
    const status = () => saga.status();
    const currentCheck = async () =>
      (await index.releases()).find(
        ({ releaseId }) => releaseId === release.releaseId,
      )?.checkRunId;
    await RELEASE_MESSAGES.send(release.releaseStarted());
    await until(
      async () => (await status())?.steps[0].runId === 6001,
      "GitHub's run ID",
    );
    assert.equal(await currentCheck(), 8001);
    assert.deepEqual(
      plain(
        await saga.verify({
          step: "built",
          runId: 6001,
          attempt: 1,
          workflow: "release.yml",
        }),
      ),
      { answer: "run" },
    );

    const storage = await consumer.getDurableObjectStorage("RELEASE_SAGAS", {
      name: release.releaseId,
    });
    const saved = async () =>
      JSON.parse((await storage.exec("SELECT state FROM saga"))[0].state);
    const reminder = (await saved()).steps.built.reminder;
    await RELEASE_MESSAGES.send(
      release.envelope({
        id: reminder.id,
        type: "Reminder",
        kind: "event",
        step: "built",
        body: {},
      }),
    );
    await until(
      async () => (await status()).conclusion === "failure",
      "the cancelled report to hold the release",
    );
    assert.equal(
      (await status()).steps[0].cause,
      "the build's report did not arrive",
    );
    assert.deepEqual((await status()).actions, ["retry", "abandon"]);
    assert.equal((await saved()).check.completed, true);

    await RELEASE_MESSAGES.send(release.press("RetryRequested", "test-retry"));
    await until(async () => {
      const build = (await saved()).steps.built;
      return (
        build.dispatch?.type === "RerunStep" &&
        build.dispatch.outcome === "started" &&
        (await currentCheck()) === 8002
      );
    }, "the failed-jobs rerun and a fresh check");
    assert.equal(await index.findReleaseForCheckRun(8001), undefined);
    assert.equal(await index.findReleaseForCheckRun(8002), release.releaseId);
    assert.deepEqual(
      plain(
        await saga.verify({
          step: "built",
          runId: 6001,
          attempt: 2,
          workflow: "release.yml",
        }),
      ),
      {
        answer: "stop",
        reason: "built has staged its files; only its report can be sent again",
      },
    );
    await RELEASE_MESSAGES.send(release.succeeded("built", 6001, 2));
    await until(async () => {
      const current = await saved();
      return current.state === "completed" && current.check.completed;
    }, "the check to conclude successfully");
    assert.equal((await status()).conclusion, "success");
    assert.equal(await currentCheck(), 8002);
  } catch (error) {
    server.debug();
    throw error;
  } finally {
    await server.close();
  }
});

test("the saga's Durable Object holds a release hook's run to its release unit's tag", {
  timeout: 90_000,
}, async () => {
  const server = createTestHarness({
    workers: ["consumer", "state"].map((role) => ({
      configPath: `src/${role}/wrangler.json`,
    })),
  });
  try {
    await server.listen();
    const state = server.getWorker("intentional-release-state");
    const consumer = server.getWorker("intentional-release-consumer");
    const { RELEASE_MESSAGES } = await state.getEnv();
    const { RELEASE_SAGAS } = await consumer.getEnv();

    const release = new World({
      tag: "0.5.2",
      units: [
        {
          id: "intentional-docs",
          version: "0.1.6",
          tag: "intentional-docs@0.1.6",
        },
      ],
      targets: { npm: { kind: "npm" } },
      hooks: { docs: { release_unit: "intentional-docs" } },
    });
    await RELEASE_MESSAGES.send(release.releaseStarted());
    const saga = RELEASE_SAGAS.get(RELEASE_SAGAS.idFromName(release.releaseId));
    await until(
      async () => (await saga.status())?.steps[0].state === "failed",
      "the release to start",
    );
    const verify = async (tag) =>
      plain(
        await saga.verify({
          step: "ran:docs",
          runId: 7001,
          attempt: 1,
          workflow: "run-docs.yml",
          ...(tag ? { tag } : {}),
        }),
      );
    // At its unit's tag the run is not refused: the saga answers it, here
    // with `stop`, because the hook waits behind its gates.
    assert.deepEqual(await verify("intentional-docs@0.1.6"), {
      answer: "stop",
      reason: "ran:docs waits at the gate all-smoked",
    });
    for (const tag of ["0.5.2", undefined])
      assert.deepEqual(await verify(tag), {
        refused: "workflow-not-allowed",
        detail: "ran:docs runs only at refs/tags/intentional-docs@0.1.6",
      });
  } finally {
    await server.close();
  }
});
