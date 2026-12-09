import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { createGitHubApp } from "../src/github/app.ts";
import { createSagaGitHub } from "../src/github/saga.ts";
import { FIRST_REMINDER_SECONDS } from "../src/saga/saga.ts";
import { World } from "./support/saga-world.ts";

const identity = { repositoryId: 74, repositoryOwnerId: 77 };
const registration = { ...identity, installationId: 51 };
const tokenPath = "/app/installations/51/access_tokens";
const repositoryPath = "/repositories/74";
const repo = "/repos/example/renamed";
const dispatchPath = `${repo}/actions/workflows/release.yml/dispatches`;
const runPath = `${repo}/actions/runs/6001`;
const rerunPath = `${runPath}/rerun-failed-jobs`;
const jobsPath = `${runPath}/jobs?filter=all&per_page=100&page=`;
const dispatchInput = {
  ...identity,
  workflow: "release.yml",
  ref: "v0.7.0",
  inputs: { release: "v0.7.0", step: "built" },
};
const createdAt = "2026-12-05T12:30:00Z";
const commit = "a".repeat(40);
const privateKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
}).privateKey.export({ format: "pem", type: "pkcs1" });

const json = (body, options) => Response.json(body, options);
const empty = (status, headers) => new Response(null, { status, headers });
const next = { link: '<https://api.github.com/next>; rel="next"' };

function fixture(replies = {}, options = {}) {
  const calls = [];
  const app = createGitHubApp(
    {
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY: { get: async () => privateKey },
    },
    async (url, init) => {
      const { pathname, search, origin } = new URL(url);
      const path = pathname + search;
      const body = init.body && JSON.parse(init.body);
      calls.push({ path, method: init.method, body });
      assert.equal(origin, "https://api.github.com");
      assert.equal(init.redirect, "manual");
      assert.ok(init.signal instanceof AbortSignal);
      assert.equal(init.headers["x-github-api-version"], "2026-03-10");
      options.beforeResponse?.(path, init.signal);
      const reply =
        typeof replies[path] === "function"
          ? replies[path](body)
          : replies[path];
      if (path === tokenPath) {
        assert.match(
          init.headers.authorization,
          /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/,
        );
        return reply ?? json({ token: "fixture" }, { status: 201 });
      }
      assert.equal(init.headers.authorization, "Bearer fixture");
      if (path === repositoryPath)
        return (
          reply ??
          json({
            id: identity.repositoryId,
            owner: { id: options.actualOwnerId ?? identity.repositoryOwnerId },
            full_name: "example/renamed",
            default_branch: "main",
          })
        );
      assert.ok(reply, `No recorded response for ${path}`);
      if (reply instanceof Error) throw reply;
      return reply;
    },
  );
  return {
    calls,
    github: createSagaGitHub(
      app,
      async (id) => {
        assert.equal(id, identity.repositoryId);
        return options.unregistered ? undefined : registration;
      },
      options.appActorId,
      async (ms) => options.waits?.push(ms),
    ),
  };
}

test("correlates Retry with exactly one attempt triggered by the configured App", async () => {
  for (const [actors, expected] of [
    [[{}, { id: 365347438 }], { outcome: "started", attempt: 4 }],
    [[{ id: 999 }, {}], { outcome: "attempt-unconfirmed" }],
    [
      [{ id: 365347438 }, { id: 365347438 }],
      { outcome: "attempt-unconfirmed" },
    ],
  ]) {
    let reads = 0;
    const waits = [];
    const { github, calls } = fixture(
      {
        [runPath]: () => json({ id: 6001, run_attempt: ++reads > 2 ? 4 : 2 }),
        [fullRerunPath]: empty(201),
        ...Object.fromEntries(
          actors.map((triggering_actor, offset) => [
            `${runPath}/attempts/${offset + 3}`,
            json({ id: 6001, run_attempt: offset + 3, triggering_actor }),
          ]),
        ),
      },
      { appActorId: 365347438, waits },
    );
    assert.deepEqual(
      await github.rerunAllJobs({ ...identity, runId: 6001, correlate: true }),
      expected,
    );
    assert.deepEqual(
      calls.slice(2, 5).map(({ method, path }) => [method, path]),
      [
        ["GET", runPath],
        ["POST", fullRerunPath],
        ["GET", runPath],
      ],
    );
    assert.equal(waits[0], 250);
    assert.ok(waits.length <= 4);
  }
});

test("an unreadable or absent post-POST attempt fails closed", async () => {
  for (const unreadable of [false, true]) {
    let reads = 0;
    const waits = [];
    const { github } = fixture(
      {
        [runPath]: () =>
          json({ id: 6001, run_attempt: unreadable && ++reads > 1 ? 2 : 1 }),
        [rerunPath]: empty(201),
        [`${runPath}/attempts/2`]: empty(404),
      },
      { appActorId: 365347438, waits },
    );
    assert.deepEqual(
      await github.rerunFailedJobs({
        ...identity,
        runId: 6001,
        correlate: true,
      }),
      { outcome: "attempt-unconfirmed" },
    );
    if (!unreadable) assert.deepEqual(waits, [250, 750, 1500, 3000]);
  }
});

test("dispatch records the returned run ID and sends the full tag ref through a scoped token", async () => {
  const { github, calls } = fixture({
    [dispatchPath]: json({ workflow_run_id: 6001 }),
  });
  assert.deepEqual(await github.dispatchWorkflow(dispatchInput), {
    outcome: "started",
    runId: 6001,
  });
  assert.deepEqual(calls, [
    {
      path: tokenPath,
      method: "POST",
      body: {
        repository_ids: [74],
        permissions: { metadata: "read", actions: "write" },
      },
    },
    { path: repositoryPath, method: "GET", body: undefined },
    {
      path: dispatchPath,
      method: "POST",
      body: { ref: "refs/tags/v0.7.0", inputs: dispatchInput.inputs },
    },
  ]);
});

function delayedResponses(t, delays) {
  let now = 0;
  const deadlines = [];
  t.mock.method(AbortSignal, "timeout", (duration) => {
    const controller = new AbortController();
    deadlines.push({ controller, at: now + duration });
    return controller.signal;
  });
  return {
    deadlines,
    beforeResponse(path, signal) {
      now += delays[path] ?? 0;
      for (const { controller, at } of deadlines) {
        if (now >= at) controller.abort();
      }
      signal.throwIfAborted();
    },
  };
}

test("dispatch gets its own deadline after a slow installation-token exchange", async (t) => {
  const clock = delayedResponses(t, {
    [tokenPath]: 9_700,
    [dispatchPath]: 600,
  });
  const { github } = fixture(
    { [dispatchPath]: json({ workflow_run_id: 6001 }) },
    clock,
  );
  assert.deepEqual(await github.dispatchWorkflow(dispatchInput), {
    outcome: "started",
    runId: 6001,
  });
  assert.deepEqual(
    clock.deadlines.map(({ at }) => at),
    [10_000, 19_700],
  );
});

test("rerun gets its own deadline after a slow installation-token exchange", async (t) => {
  const clock = delayedResponses(t, { [tokenPath]: 9_700, [rerunPath]: 600 });
  const { github, calls } = fixture({ [rerunPath]: empty(201) }, clock);
  assert.deepEqual(await github.rerunFailedJobs({ ...identity, runId: 6001 }), {
    outcome: "started",
  });
  assert.deepEqual(
    calls.map(({ path }) => path),
    [tokenPath, repositoryPath, rerunPath],
  );
});

test("a token exchange that times out leaves the rerun not sent", async (t) => {
  const clock = delayedResponses(t, { [tokenPath]: 10_100 });
  const { github, calls } = fixture({}, clock);
  assert.deepEqual(await github.rerunFailedJobs({ ...identity, runId: 6001 }), {
    outcome: "not-sent",
  });
  assert.deepEqual(
    calls.map(({ path }) => path),
    [tokenPath],
  );
});

test("a missing registration or changed owner cannot dispatch a run", async () => {
  for (const [options, input, count] of [
    [{ unregistered: true }, dispatchInput, 0],
    [{}, { ...dispatchInput, repositoryOwnerId: 78 }, 0],
    [{ actualOwnerId: 78 }, dispatchInput, 2],
  ]) {
    const { github, calls } = fixture({}, options);
    assert.equal((await github.dispatchWorkflow(input)).outcome, "refused");
    assert.equal(calls.length, count);
    calls.length = 0;
    assert.deepEqual(await github.rerunFailedJobs({ ...input, runId: 6001 }), {
      outcome: "refused",
      message: "No matching GitHub App registration for the release repository",
    });
    assert.equal(calls.length, count);
  }
});

for (const level of ["tracked", "versioned"]) {
  test(`${level} retries an unsent dispatch after repository access recovers`, async () => {
    for (const [path, status, firstCalls] of [
      [tokenPath, 502, [tokenPath]],
      [repositoryPath, 503, [tokenPath, repositoryPath]],
    ]) {
      const replies = {
        [path]: empty(status),
        [dispatchPath]: json({ workflow_run_id: 6001 }),
      };
      const { github, calls } = fixture(replies);
      const world = new World({ level, tag: dispatchInput.ref }, identity);
      world.github.dispatchWorkflow = github.dispatchWorkflow;
      await world.send(world.releaseStarted());
      await world.deliver();

      assert.deepEqual(
        calls.map(({ path }) => path),
        firstCalls,
      );
      const build = await world.step("built");
      assert.equal(build.dispatch.outcome, "deferred");
      assert.equal(build.dispatch.runId, undefined);
      assert.equal(build.run, undefined);
      assert.equal(build.claim, undefined);
      assert.deepEqual(build.runs, []);
      assert.equal((await world.status()).conclusion, "in_progress");
      assert.equal(build.reminder.delaySeconds, FIRST_REMINDER_SECONDS);
      assert.ok(world.queue.some(({ body }) => body.id === build.reminder.id));

      delete replies[path];
      await world.wait(FIRST_REMINDER_SECONDS - 1);
      assert.equal(calls.length, firstCalls.length);
      await world.wait(1);
      assert.deepEqual(
        calls.slice(firstCalls.length).map(({ path }) => path),
        [tokenPath, repositoryPath, dispatchPath],
      );
      assert.equal((await world.step("built")).dispatch.runId, 6001);
    }
  });
}

test("dispatch distinguishes an absent workflow, rate limit, refusal and unconfirmed run", async () => {
  for (const [reply, outcome, retryAfterSeconds] of [
    [empty(404), "workflow-not-found"],
    [empty(422), "refused"],
    [
      json(
        { message: "Resource not accessible by integration" },
        { status: 403 },
      ),
      "refused",
    ],
    [empty(429, { "retry-after": "33" }), "rate-limited", 33],
    [
      empty(403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 75),
      }),
      "rate-limited",
      75,
    ],
    [
      json(
        { message: "You have exceeded a secondary rate limit." },
        { status: 403 },
      ),
      "rate-limited",
      60,
    ],
    [empty(408), "unknown"],
    [empty(503), "unknown"],
    [empty(204), "unknown"],
    [json({ workflow_run_id: "6001" }), "unknown"],
    [new Response("broken json"), "unknown"],
    [new TypeError("connection lost"), "unknown"],
  ]) {
    const { github } = fixture({ [dispatchPath]: reply });
    const answer = await github.dispatchWorkflow(dispatchInput);
    assert.equal(answer.outcome, outcome);
    if (retryAfterSeconds !== undefined) {
      assert.ok(
        answer.retryAfterSeconds <= retryAfterSeconds &&
          answer.retryAfterSeconds > retryAfterSeconds - 5,
        JSON.stringify(answer),
      );
    }
  }
  const { github, calls } = fixture({
    [tokenPath]: empty(429, { "retry-after": "17" }),
  });
  assert.deepEqual(await github.dispatchWorkflow(dispatchInput), {
    outcome: "rate-limited",
    retryAfterSeconds: 17,
    diagnostic: {
      status: 429,
      retryAfterPresent: true,
      retryAfterSeconds: 17,
      request: "token",
    },
  });
  assert.equal(calls.length, 1);
});

test("diagnoses the second ready dispatch when it waits for a reminder", async (t) => {
  const secret = "private-response-data";
  const headers = {
    "x-github-request-id": "FE35:4A4:9A1:B2C:67",
    "x-ratelimit-remaining": "4999",
    "x-ratelimit-resource": "core",
    authorization: `Bearer ${secret}`,
    "set-cookie": `session=${secret}`,
  };
  const responseMetadata = {
    githubRequestId: headers["x-github-request-id"],
    rateLimitRemaining: "4999",
    rateLimitResource: "core",
  };
  const cases = [
    {
      name: "secondary rate limit without retry-after",
      response: () =>
        json(
          { message: `You have exceeded a secondary rate limit. ${secret}` },
          {
            status: 403,
            headers,
          },
        ),
      outcome: "deferred",
      diagnostic: [
        "GitHub dispatch deferred",
        {
          cause: "GitHub rate limited the request",
          status: 403,
          retryAfterPresent: false,
          request: "dispatch",
          delaySeconds: 60,
          rateLimit: "secondary",
          ...responseMetadata,
        },
      ],
    },
    {
      name: "primary rate limit without retry-after",
      response: () => empty(429, { ...headers, "x-ratelimit-remaining": "0" }),
      outcome: "deferred",
      diagnostic: [
        "GitHub dispatch deferred",
        {
          cause: "GitHub rate limited the request",
          status: 429,
          retryAfterPresent: false,
          request: "dispatch",
          delaySeconds: 60,
          rateLimit: "primary",
          ...responseMetadata,
          rateLimitRemaining: "0",
        },
      ],
    },
    {
      name: "unconfirmed HTTP response",
      response: () =>
        json(
          { message: secret },
          { status: 503, headers: { ...headers, "retry-after": "15" } },
        ),
      outcome: "unknown",
      diagnostic: [
        "GitHub dispatch unconfirmed",
        {
          cause: "No confirmed GitHub response",
          status: 503,
          retryAfterPresent: true,
          ...responseMetadata,
        },
      ],
    },
    {
      name: "malformed run details",
      response: () => new Response(secret, { headers }),
      outcome: "unknown",
      diagnostic: [
        "GitHub dispatch unconfirmed",
        {
          cause: "No confirmed GitHub response",
          status: 200,
          retryAfterPresent: false,
          ...responseMetadata,
        },
      ],
    },
    {
      name: "no HTTP response",
      response: () => {
        throw new TypeError(secret);
      },
      outcome: "unknown",
      diagnostic: [
        "GitHub dispatch unconfirmed",
        {
          cause: "No confirmed GitHub response",
          status: null,
          retryAfterPresent: false,
        },
      ],
    },
    {
      name: "rate limit with retry-after",
      response: () => empty(429, { ...headers, "retry-after": "30" }),
      outcome: "deferred",
      delay: 30,
      diagnostic: [
        "GitHub dispatch deferred",
        {
          cause: "GitHub rate limited the request",
          status: 429,
          retryAfterPresent: true,
          retryAfterSeconds: 30,
          rateLimit: "secondary",
          request: "dispatch",
          delaySeconds: 30,
          ...responseMetadata,
        },
      ],
    },
    {
      name: "rate limit while minting the installation token",
      response: () => json({ message: secret }, { status: 429, headers }),
      responsePath: tokenPath,
      outcome: "deferred",
      diagnostic: [
        "GitHub dispatch deferred",
        {
          cause: "GitHub rate limited the request",
          status: 429,
          retryAfterPresent: false,
          rateLimit: "secondary",
          request: "token",
          delaySeconds: 60,
          ...responseMetadata,
        },
      ],
    },
    {
      name: "rate limit while reading repository metadata with a zero retry-after",
      response: () => empty(429, { ...headers, "retry-after": "0" }),
      responsePath: repositoryPath,
      outcome: "deferred",
      delay: 1,
      diagnostic: [
        "GitHub dispatch deferred",
        {
          cause: "GitHub rate limited the request",
          status: 429,
          retryAfterPresent: true,
          retryAfterSeconds: 0,
          rateLimit: "secondary",
          request: "repository",
          delaySeconds: 1,
          ...responseMetadata,
        },
      ],
    },
    {
      name: "unconfirmed response on a Versioned release",
      response: () => empty(503, headers),
      outcome: "unknown",
      level: "versioned",
    },
  ];
  const smokePath = `${repo}/actions/workflows/smoke.yml/dispatches`;
  for (const {
    name,
    response,
    responsePath = smokePath,
    outcome,
    diagnostic,
    delay = FIRST_REMINDER_SECONDS,
    level = "tracked",
  } of cases) {
    await t.test(name, async (t) => {
      const logs = t.mock.method(console, "error", () => {});
      const world = new World(
        {
          level,
          tag: dispatchInput.ref,
          targets: {
            "github-release": { kind: "github-release" },
            npm: { kind: "npm" },
          },
        },
        identity,
      );
      let smokePosts = 0;
      let requestsAtResponsePath = 0;
      const limitDuringPreparation = responsePath !== smokePath;
      const responseOnSecondSmoke = () => {
        requestsAtResponsePath += 1;
        // Token and metadata requests also happen for the build.
        if (requestsAtResponsePath === (limitDuringPreparation ? 3 : 2))
          return response();
      };
      const replies = {
        [dispatchPath]: json({ workflow_run_id: 6001 }),
        [smokePath]: () => {
          smokePosts += 1;
          if (!limitDuringPreparation) {
            const reply = responseOnSecondSmoke();
            if (reply) return reply;
          }
          return json({ workflow_run_id: 6001 + smokePosts });
        },
      };
      if (limitDuringPreparation) replies[responsePath] = responseOnSecondSmoke;
      const { github } = fixture(replies);
      world.github.dispatchWorkflow = github.dispatchWorkflow;
      await world.send(world.releaseStarted());
      await world.deliver();
      await world.complete("built");

      const postsBeforeReminder = limitDuringPreparation ? 1 : 2;
      assert.equal(smokePosts, postsBeforeReminder);
      assert.equal(await world.dispatchedRun("smoked:github-release"), 6002);
      assert.equal((await world.step("smoked:npm")).dispatch.outcome, outcome);
      assert.deepEqual(
        logs.mock.calls.map(({ arguments: args }) => args),
        diagnostic
          ? [
              [
                diagnostic[0],
                {
                  releaseId: world.releaseId,
                  step: "smoked:npm",
                  ...diagnostic[1],
                },
              ],
            ]
          : [],
      );

      if (level === "versioned") {
        assert.equal((await world.step("smoked:npm")).state, "failed");
        await world.wait(delay);
        assert.equal(smokePosts, 2);
        return;
      }
      await world.wait(delay - 1);
      assert.equal(smokePosts, postsBeforeReminder);
      await world.wait(1);
      assert.equal(smokePosts, postsBeforeReminder + 1);
      assert.equal(await world.dispatchedRun("smoked:npm"), 6001 + smokePosts);
      assert.equal(logs.mock.callCount(), Number(Boolean(diagnostic)));
    });
  }
});

test("a refusal includes GitHub's reason when its response supplies one", async () => {
  for (const [status, message] of [
    [403, "Resource not accessible by integration"],
    [422, "Workflow does not have 'workflow_dispatch' trigger"],
  ]) {
    const { github } = fixture({
      [dispatchPath]: json({ message }, { status }),
    });
    assert.deepEqual(await github.dispatchWorkflow(dispatchInput), {
      outcome: "refused",
      message: `HTTP ${status}: ${message}`,
    });
  }
});

test("retry sends only the failed-jobs endpoint for the same run", async () => {
  for (const [reply, expected] of [
    [empty(201), { outcome: "started" }],
    [empty(403), { outcome: "refused", message: "HTTP 403" }],
    [
      empty(429, { "retry-after": "41" }),
      { outcome: "rate-limited", retryAfterSeconds: 41 },
    ],
    [empty(502), { outcome: "unknown", message: "HTTP 502" }],
  ]) {
    const { github, calls } = fixture({ [rerunPath]: reply });
    assert.deepEqual(
      await github.rerunFailedJobs({ ...identity, runId: 6001 }),
      expected,
    );
    assert.deepEqual(calls.at(-1), {
      path: rerunPath,
      method: "POST",
      body: undefined,
    });
  }

  const { github, calls } = fixture({ [repositoryPath]: empty(503) });
  assert.deepEqual(await github.rerunFailedJobs({ ...identity, runId: 6001 }), {
    outcome: "not-sent",
  });
  assert.deepEqual(
    calls.map(({ path }) => path),
    [tokenPath, repositoryPath],
  );
});

const job = (name, conclusion, run_attempt = 1) => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  run_attempt,
});

test("follow-up uses the latest attempt and carries a working job that succeeded before a report-only rerun", async () => {
  const { github } = fixture({
    [runPath]: json({
      id: 6001,
      run_attempt: 2,
      status: "completed",
      conclusion: "failure",
      created_at: createdAt,
    }),
    [`${jobsPath}1`]: json(
      {
        jobs: [
          job("Verify the release", "success"),
          job("Stage", "success"),
          job("Build Linux", "skipped"),
          job("Report", "cancelled"),
        ],
      },
      { headers: next },
    ),
    [`${jobsPath}2`]: json({
      jobs: [job("Report", "failure", 2), job("Report", null, 3)],
    }),
  });
  assert.deepEqual(
    await github.readRun({ ...identity, runId: 6001, step: "built" }),
    {
      status: "completed",
      attempt: 2,
      createdAt,
      working: "success",
      report: "failure",
    },
  );
});

test("reads the authorized attempt with a carried job listed again under its new ID", async () => {
  const facts = { id: 6001, status: "completed", created_at: createdAt };
  // Shape observed in devcontainers run 47471331713: GitHub lists the
  // carried job again with the new run_attempt and its original start time.
  const { github } = fixture({
    [runPath]: json({ ...facts, run_attempt: 3 }),
    [`${runPath}/attempts/2`]: json({
      ...facts,
      run_attempt: 2,
      run_started_at: "2026-12-05T03:17:16Z",
    }),
    [`${runPath}/attempts/2/jobs?per_page=100&page=1`]: json({
      jobs: [
        {
          ...job("Download", "success", 2),
          id: 145523831180,
          started_at: "2026-12-05T03:06:20Z",
        },
        job("Publish", "success", 2),
        job("Report", "success", 2),
      ],
    }),
  });
  assert.deepEqual(
    await github.readRun({
      ...identity,
      runId: 6001,
      step: "published:npm",
      attempt: 2,
    }),
    {
      attempt: 2,
      createdAt,
      status: "completed",
      working: "success",
      report: "success",
    },
  );
});

test("report-only Retry offers Abandon when Report sent a working-job failure", async (t) => {
  const cases = [
    // A single stopped matrix leg in the tokenless workflow has no stopped
    // output. Report still runs after the failed leg.
    ["single build job rerun in the tokenless workflow", "success", "failure"],
    // Re-run all jobs in a 0.6.2-tagged workflow. The signed client's 403
    // fails Describe before it sets stopped, so Report still runs.
    ["all jobs rerun in the 0.6.2 workflow", "failure", "skipped"],
  ];
  for (const [name, describeResult, buildResult] of cases) {
    await t.test(name, async () => {
      const runId = 6001;
      let attempt = 1;
      const { github } = fixture({
        [runPath]: () =>
          json({
            id: runId,
            run_attempt: attempt,
            status: "completed",
            created_at: createdAt,
          }),
        [`${attemptJobsPath(1)}1`]: json({
          jobs: [
            job("Verify the release", "success"),
            job("Build Linux", "success"),
            job("Stage", "success"),
            job("Report", "failure"),
          ],
        }),
        [`${attemptJobsPath(3)}1`]: json({
          jobs: [
            job("Verify the release", describeResult, 3),
            job("Build Linux", buildResult, 3),
            job("Stage", "skipped", 3),
            job("Report", "success", 3),
          ],
        }),
      });
      const w = new World(
        {
          level: "tracked",
          targets: { "github-release": { kind: "github-release" } },
        },
        identity,
      );
      w.github.nextRunId = runId;
      w.github.readRun = github.readRun;
      await w.send(w.releaseStarted());
      await w.deliver();
      assert.equal(
        (await w.verify({ step: "built", runId, attempt: 1 })).answer,
        "run",
      );
      await w.wait(FIRST_REMINDER_SECONDS);
      assert.deepEqual((await w.step("built")).cause, { kind: "report-lost" });

      attempt = 2;
      assert.equal(
        (await w.verify({ step: "built", runId, attempt })).answer,
        "stop",
      );
      assert.equal(
        (await w.send(w.failed("built", runId, "failure", attempt))).outcome,
        "ignored",
      );
      w.github.rerunAnswers.push({ outcome: "started", attempt: 3 });
      await w.send(w.press("RetryRequested", "report-only-retry"));
      await w.deliver();
      assert.deepEqual(w.github.reruns, [runId]);

      attempt = 3;
      const verification = await w.verify({ step: "built", runId, attempt });
      assert.match(verification.reason, /has staged its files/);
      assert.equal(
        (await w.send(w.failed("built", runId, "failure", attempt))).outcome,
        "ignored",
      );
      await w.wait(FIRST_REMINDER_SECONDS);
      assert.deepEqual((await w.step("built")).cause, {
        kind: "report-lost",
        rerunnable: false,
      });
      const { status } = w.github.lastCheck();
      assert.equal(status.conclusion, "failure");
      assert.deepEqual(status.actions, ["abandon"]);
      assert.deepEqual(w.github.stepsDispatched(), ["built"]);
    });
  }
});

test("a same-named failure or cancellation wins over success across job pages", async () => {
  for (const conclusion of ["failure", "cancelled"]) {
    const { github } = fixture({
      [runPath]: json({
        id: 6001,
        run_attempt: 1,
        status: "completed",
        conclusion,
        created_at: createdAt,
      }),
      [`${jobsPath}1`]: json(
        { jobs: [job("Smoke", "success"), job("Report", conclusion)] },
        { headers: next },
      ),
      [`${jobsPath}2`]: json({
        jobs: [job("Smoke", conclusion), job("Report", "success")],
      }),
    });
    const report = await github.readRun({
      ...identity,
      runId: 6001,
      step: "smoked:staging",
    });
    assert.equal(report.working, conclusion);
    assert.equal(report.report, conclusion);
  }
});

test("follow-up distinguishes waiting, failed work, cancelled work and a run that never started", async () => {
  for (const [step, status, jobs, expected] of [
    [
      "published:npm",
      "waiting",
      [],
      { status: "pending", working: "missing", report: "missing" },
    ],
    [
      "built",
      "in_progress",
      [job("Stage", null, 2), job("Report", "failure")],
      { status: "pending", working: "pending", report: "pending" },
    ],
    [
      "built",
      "completed",
      [
        job("Build Linux", "failure"),
        job("Stage", "skipped"),
        job("Report", "success", 2),
      ],
      { status: "completed", working: "failure", report: "success" },
    ],
    [
      "published:npm",
      "completed",
      [job("Publish", "cancelled", 2)],
      { status: "completed", working: "cancelled", report: "missing" },
    ],
    [
      "built",
      "completed",
      [],
      { status: "never-started", working: "missing", report: "missing" },
    ],
  ]) {
    const { github } = fixture({
      [runPath]: json({
        id: 6001,
        run_attempt: 2,
        status,
        created_at: createdAt,
      }),
      [`${jobsPath}1`]: json({ jobs }),
    });
    assert.deepEqual(await github.readRun({ ...identity, runId: 6001, step }), {
      ...expected,
      attempt: 2,
      createdAt,
    });
  }
});

const releaseStatus = {
  releaseId: "74/v0.7.0",
  repositoryId: 74,
  tag: "v0.7.0",
  level: "tracked",
  state: "open",
  conclusion: "in_progress",
  actions: [],
  steps: [
    {
      step: "built",
      state: "dispatched",
      attempts: 1,
      runId: 6001,
      changedAt: createdAt,
    },
  ],
  gates: [{ gate: "release-order", state: "waiting", waitsFor: "74/v0.6.0" }],
};

test("the check is created in progress on the exact tag's commit, including tags beyond the first page", async () => {
  const { github, calls } = fixture({
    [`${repo}/tags?per_page=100&page=1`]: json(
      [{ name: "v0.7.01", commit: { sha: "b".repeat(40) } }],
      { headers: next },
    ),
    [`${repo}/tags?per_page=100&page=2`]: json([
      { name: "v0.7.0", commit: { sha: commit } },
    ]),
    [`${repo}/check-runs`]: json({ id: 7001 }, { status: 201 }),
  });
  assert.deepEqual(
    await github.publishReleaseCheck({ ...identity, status: releaseStatus }),
    { checkRunId: 7001 },
  );
  assert.deepEqual(calls[0].body, {
    repository_ids: [74],
    permissions: { metadata: "read", checks: "write" },
  });
  const { path, method, body } = calls.at(-1);
  assert.equal(path, `${repo}/check-runs`);
  assert.equal(method, "POST");
  assert.equal(body.name, "Intentional Release");
  assert.equal(body.head_sha, commit);
  assert.equal(body.status, "in_progress");
  assert.equal(body.conclusion, undefined);
  assert.deepEqual(body.actions, []);
  assert.match(body.output.text, /built · dispatched/);
  assert.match(
    body.output.text,
    /https:\/\/github\.com\/example\/renamed\/actions\/runs\/6001/,
  );
  assert.match(body.output.text, /waiting · Waiting for 74/);
});

test("the check projects a failure, Retry and Abandon, and clears actions for terminal releases", async () => {
  const path = `${repo}/check-runs/7001`;
  for (const [state, conclusion, actions] of [
    ["open", "failure", ["retry", "abandon"]],
    ["open", "failure", ["abandon"]],
    ["completed", "success", []],
    ["abandoned", "neutral", []],
    ["superseded", "neutral", []],
  ]) {
    const { github, calls } = fixture({ [path]: json({ id: 7001 }) });
    const status = {
      ...releaseStatus,
      state,
      conclusion,
      actions,
      steps: [
        {
          ...releaseStatus.steps[0],
          state: "failed",
          cause: "the report did not arrive",
        },
      ],
      gates: [
        ...releaseStatus.gates,
        {
          gate: "publish-verification",
          target: "npm",
          state: "refused",
          cause: "checksum mismatch",
        },
      ],
    };
    assert.deepEqual(
      await github.publishReleaseCheck({
        ...identity,
        status,
        checkRunId: 7001,
      }),
      { checkRunId: 7001 },
    );
    assert.equal(calls.length, 3);
    assert.equal(calls.at(-1).method, "PATCH");
    const { body } = calls.at(-1);
    assert.equal(body.status, "completed");
    assert.equal(body.conclusion, conclusion);
    assert.equal(body.head_sha, undefined);
    assert.deepEqual(
      body.actions.map(({ identifier }) => identifier),
      actions,
    );
    assert.match(body.output.text, /failed · the report did not arrive/);
    assert.match(body.output.text, /npm.*refused · checksum mismatch/);
  }
});

// A release hook's run, as `hook-settlement` in
// docs/technical-designs/release-orchestration.yml reads it: from the latest
// attempt's own jobs, once GitHub reports that attempt completed.

const fullRerunPath = `${runPath}/rerun`;
const attemptJobsPath = (attempt) =>
  `${runPath}/attempts/${attempt}/jobs?per_page=100&page=`;

test("a hook's follow-up waits while its latest attempt runs, even when one of its jobs has failed", async () => {
  for (const status of ["queued", "in_progress", "waiting"]) {
    const { github, calls } = fixture({
      [runPath]: json({
        id: 6001,
        run_attempt: 1,
        status,
        conclusion: null,
        created_at: createdAt,
      }),
    });
    assert.deepEqual(await github.readHookRun({ ...identity, runId: 6001 }), {
      status: "pending",
      attempt: 1,
      createdAt,
      hook: "pending",
    });
    assert.ok(
      calls.every(({ path }) => !path.includes("/jobs")),
      "no job of a running attempt is read",
    );
  }
});

test("a hook's completed attempt is judged by its own hook jobs, never by the run's conclusion", async () => {
  const verify = job("verify", "success", 2);
  const report = job("report", "success", 2);
  for (const [conclusion, jobs, expected] of [
    // A re-run of failed jobs carried `verify` over: `hook` is one skipped
    // job, and GitHub concludes the attempt success.
    ["success", [verify, job("hook", "skipped", 2), report], "missing"],
    [
      "success",
      [verify, job("hook / Publish", "success", 2), report],
      "success",
    ],
    [
      "failure",
      [
        verify,
        job("hook / Publish", "success", 2),
        job("hook / Feature", "skipped", 2),
        job("report", "failure", 2),
      ],
      "success",
    ],
    [
      "failure",
      [
        verify,
        job("hook / Fast fail", "failure", 2),
        job("hook / Slow publish", "success", 2),
        report,
      ],
      "failure",
    ],
    [
      "cancelled",
      [verify, job("hook / Publish", "cancelled", 2), report],
      "cancelled",
    ],
    [
      "failure",
      [
        verify,
        job("hook / Publish", "cancelled", 2),
        job("hook / Feature", "failure", 2),
        report,
      ],
      "failure",
    ],
    // `verify` failed before it asked: nothing of the hook's ran.
    [
      "failure",
      [job("verify", "failure", 2), job("hook", "skipped", 2)],
      "missing",
    ],
    // GitHub could not start the attempt: no jobs at all.
    ["startup_failure", [], "never-started"],
  ]) {
    const { github } = fixture({
      [runPath]: json({
        id: 6001,
        run_attempt: 2,
        status: "completed",
        conclusion,
        created_at: createdAt,
      }),
      // Only this attempt's jobs are served: a read of the run's jobs
      // across attempts has no recorded response and fails the test.
      [`${attemptJobsPath(2)}1`]: json({ jobs }),
    });
    assert.deepEqual(
      await github.readHookRun({ ...identity, runId: 6001 }),
      {
        status: "completed",
        attempt: 2,
        createdAt,
        hook: expected,
      },
      `${conclusion}: ${jobs.map(({ name }) => name).join(", ")}`,
    );
  }
});

test("a hook's attempt with a job still to finish has not completed, and a failure on a later page counts", async () => {
  const pending = fixture({
    [runPath]: json({
      id: 6001,
      run_attempt: 1,
      status: "completed",
      conclusion: "failure",
      created_at: createdAt,
    }),
    [`${attemptJobsPath(1)}1`]: json({
      jobs: [job("hook / Fast fail", "failure"), job("report", null)],
    }),
  });
  assert.deepEqual(
    await pending.github.readHookRun({ ...identity, runId: 6001 }),
    { status: "pending", attempt: 1, createdAt, hook: "pending" },
  );

  const paged = fixture({
    [runPath]: json({
      id: 6001,
      run_attempt: 1,
      status: "completed",
      conclusion: "failure",
      created_at: createdAt,
    }),
    [`${attemptJobsPath(1)}1`]: json(
      { jobs: [job("verify", "success"), job("hook / A", "success")] },
      { headers: next },
    ),
    [`${attemptJobsPath(1)}2`]: json({
      jobs: [job("hook / B", "failure"), job("report", "success")],
    }),
  });
  assert.equal(
    (await paged.github.readHookRun({ ...identity, runId: 6001 })).hook,
    "failure",
  );
});

test("a hook's retry re-runs every job of the run, never only its failed jobs", async () => {
  for (const [reply, expected] of [
    [empty(201), { outcome: "started" }],
    [empty(403), { outcome: "refused", message: "HTTP 403" }],
    [
      empty(429, { "retry-after": "41" }),
      { outcome: "rate-limited", retryAfterSeconds: 41 },
    ],
    [empty(502), { outcome: "unknown", message: "HTTP 502" }],
    [
      new TypeError("network"),
      { outcome: "unknown", message: "No confirmed GitHub response" },
    ],
  ]) {
    const { github, calls } = fixture({ [fullRerunPath]: reply });
    assert.deepEqual(
      await github.rerunAllJobs({ ...identity, runId: 6001 }),
      expected,
    );
    assert.deepEqual(calls.at(-1), {
      path: fullRerunPath,
      method: "POST",
      body: undefined,
    });
    assert.ok(calls.every(({ path }) => path !== rerunPath));
  }

  const { github, calls } = fixture({ [repositoryPath]: empty(503) });
  assert.deepEqual(await github.rerunAllJobs({ ...identity, runId: 6001 }), {
    outcome: "not-sent",
  });
  assert.deepEqual(
    calls.map(({ path }) => path),
    [tokenPath, repositoryPath],
  );
});

test("a hook's whole re-run gets its own deadline after a slow installation-token exchange", async (t) => {
  const clock = delayedResponses(t, {
    [tokenPath]: 9_700,
    [fullRerunPath]: 600,
  });
  const { github, calls } = fixture({ [fullRerunPath]: empty(201) }, clock);
  assert.deepEqual(await github.rerunAllJobs({ ...identity, runId: 6001 }), {
    outcome: "started",
  });
  assert.deepEqual(
    calls.map(({ path }) => path),
    [tokenPath, repositoryPath, fullRerunPath],
  );
  assert.deepEqual(
    clock.deadlines.map(({ at }) => at),
    [10_000, 19_700],
  );
});
