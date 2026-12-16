import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  actionsRenderedFor,
  intentionalAnswers,
  scratch,
  serviceActions,
  validator,
} from "./fixtures/release-chain/render.mjs";

// Runs the actions the release chain template renders into
// .github/actions/intentional-release against a fake Intentional Release and
// a fake GitHub API, as a workflow run would.

// The stage action imports its shape's service.mjs, so it runs from a
// rendered repository.
const { stage } = await import(
  pathToFileURL(join(actionsRenderedFor(intentionalAnswers), "stage/index.mjs"))
);
const validateEvent = validator("event");
const validateVerificationRequest = validator("dispatch-check");
const validateBuildResult = validator("build-result");

// A server whose handler a test replaces, listening on a loopback port.
const serve = async () => {
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () =>
      server.handle(request, Buffer.concat(chunks), response),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.url = `http://127.0.0.1:${server.address().port}`;
  return server;
};

const json = (response, status, body, headers = {}) => {
  response.writeHead(status, {
    "Content-Type": "application/json",
    ...headers,
  });
  response.end(body === undefined ? "" : JSON.stringify(body));
};

// Intentional Release, and GitHub's OIDC token endpoint. Each call to the
// service takes the next of the answers a test gives.
const service = await serve();
after(() => service.close());
let answers = [];
let calls = [];
// GitHub's check runs for the release's commit, which the actions read to
// link the current Intentional Release check. The release's tag names sha;
// the run itself is on branchSha, as a dispatch from a branch is.
const sha = "0123456789abcdef0123456789abcdef01234567";
const branchSha = "fedcba9876543210fedcba9876543210fedcba98";
let releaseTags = ["0.6.0", "1.0.0"];
const checkRun = (id) => ({
  id,
  name: "Intentional Release",
  html_url: `https://github.com/example/release/runs/${id}`,
});
let checkRunsAnswer = [200, { total_count: 1, check_runs: [checkRun(41)] }];
let githubCalls = [];
service.handle = (request, body, response) => {
  const url = new URL(request.url, service.url);
  if (url.pathname.startsWith("/github/")) {
    const path = url.pathname.slice("/github".length);
    githubCalls.push({
      path,
      query: Object.fromEntries(url.searchParams),
      authorization: request.headers.authorization,
    });
    const commit = path.match(/^\/repos\/example\/release\/commits\/([^/]+)$/);
    if (commit) {
      const ref = decodeURIComponent(commit[1]);
      if (releaseTags.includes(ref)) json(response, 200, { sha });
      else json(response, 404, { message: "No commit found" });
      return;
    }
    if (path === `/repos/example/release/commits/${sha}/check-runs`)
      json(response, ...checkRunsAnswer);
    else json(response, 200, { total_count: 0, check_runs: [] });
    return;
  }
  if (url.pathname === "/token") {
    assert.equal(request.headers.authorization, "bearer request-token");
    json(response, 200, {
      value: `oidc-token-for ${url.searchParams.get("audience")}`,
    });
    return;
  }
  calls.push({
    method: request.method,
    path: url.pathname,
    authorization: request.headers.authorization,
    type: request.headers["content-type"],
    body: JSON.parse(body.toString("utf8")),
  });
  const [status, answer, headers] = answers.shift() ?? [500, {}];
  json(response, status, answer, headers);
};

const outputsOf = (file) => {
  const outputs = {};
  const lines = readFileSync(file, "utf8").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^([^<]+)<<(.+)$/);
    if (!match) continue;
    const end = lines.indexOf(match[2], index + 1);
    outputs[match[1]] = lines.slice(index + 1, end).join("\n");
    index = end;
  }
  return outputs;
};

let runs = 0;
// Runs an action's main script with its inputs, as the runner does.
const runAction = (
  name,
  inputs,
  { oidc = true, serviceUrl, runId = "734561295" } = {},
) => {
  runs += 1;
  const output = join(scratch, `action-output-${runs}`);
  writeFileSync(output, "");
  const summary = join(scratch, `action-summary-${runs}`);
  writeFileSync(summary, "");
  const env = {
    PATH: process.env.PATH,
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_API_URL: `${service.url}/github`,
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_REPOSITORY: "example/release",
    GITHUB_SHA: branchSha,
    INPUT_TOKEN: "job-token",
    GITHUB_REPOSITORY_ID: "812345678",
    GITHUB_RUN_ID: runId,
    GITHUB_RUN_ATTEMPT: "2",
    GITHUB_WORKFLOW_REF:
      "example/release/.github/workflows/release.yml@refs/tags/0.6.0",

    INPUT_SERVICE: serviceUrl ?? service.url,
    ...Object.fromEntries(
      Object.entries(inputs).map(([key, value]) => [
        `INPUT_${key.toUpperCase()}`,
        value,
      ]),
    ),
    ...(oidc
      ? {
          ACTIONS_ID_TOKEN_REQUEST_URL: `${service.url}/token?api-version=2.0`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
        }
      : {}),
  };
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [join(serviceActions, name, "index.mjs")],
      { env },
    );
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stdout += chunk;
    });
    child.on("close", (code) =>
      resolve({
        code,
        stdout,
        outputs: outputsOf(output),
        summary: readFileSync(summary, "utf8"),
      }),
    );
  });
};

const reset = (
  next,
  checkRuns = [200, { total_count: 1, check_runs: [checkRun(41)] }],
) => {
  answers = next;
  calls = [];
  checkRunsAnswer = checkRuns;
  githubCalls = [];
  releaseTags = ["0.6.0", "1.0.0"];
};

// The link to the current release check, and the sentence that goes with it,
// in a job's log and its summary.
const assertRetryHint = (run, url) => {
  const escaped = url.replace(/[.?*+^$[\]\\(){}|-]/g, "\\$&");
  assert.match(
    run.stdout,
    new RegExp(
      `::error title=Retry on the Intentional Release check::.* To run this step again, press Retry at the top right of the Intentional Release check, which needs write access to the repository: ${escaped}\\n`,
    ),
  );
  assert.match(
    run.summary,
    new RegExp(
      `press \\*\\*Retry\\*\\* at the top right of the \\[Intentional Release check\\]\\(${escaped}\\)\\. Retry needs write access to the repository\\.`,
    ),
  );
};

describe("dispatch verification action", () => {
  test("lets the run do the step when the service answers run", async () => {
    reset([[200, { answer: "run" }]]);
    const run = await runAction(
      "verify",
      { release: "0.6.0", step: "built" },
      { oidc: false },
    );
    assert.equal(run.code, 0, run.stdout);
    assert.deepEqual(run.outputs, { answer: "run" });
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.method, "POST");
    assert.equal(call.path, "/v2/dispatch-verification");
    assert.equal(call.type, "application/json");
    assert.equal(call.authorization, undefined);
    assert.deepEqual(call.body, {
      repository_id: 812345678,
      run_id: 734561295,
      run_attempt: 2,
      workflow: "release.yml",
      release: "0.6.0",
      step: "built",
    });
    validateVerificationRequest(call.body);
  });

  test("fails a denied job and points to the release check", async () => {
    reset([[200, { answer: "stop" }]]);
    const run = await runAction("verify", {
      release: "0.6.0",
      step: "built",
    });
    assert.equal(run.code, 1, run.stdout);
    assert.deepEqual(run.outputs, { answer: "stop" });
    assert.match(run.stdout, /::error::Stopped before built for 0\.6\.0\./);
    assertRetryHint(run, "https://github.com/example/release/runs/41");
    // The check is on the commit the release's tag names, not on the
    // commit this run was dispatched from.
    assert.deepEqual(githubCalls, [
      {
        path: "/repos/example/release/commits/0.6.0",
        query: {},
        authorization: "Bearer job-token",
      },
      {
        path: `/repos/example/release/commits/${sha}/check-runs`,
        query: {
          check_name: "Intentional Release",
          filter: "latest",
          per_page: "100",
        },
        authorization: "Bearer job-token",
      },
    ]);
  });

  test("links the newest Intentional Release check run, which each Retry replaces", async () => {
    reset(
      [[200, { answer: "stop" }]],
      [
        200,
        {
          total_count: 4,
          check_runs: [
            checkRun(41),
            checkRun(57),
            { ...checkRun(99), name: "Another check" },
            { ...checkRun(98), html_url: "https://example.com/runs/98" },
          ],
        },
      ],
    );
    const run = await runAction("verify", { release: "0.6.0", step: "built" });
    assert.equal(run.code, 1);
    assertRetryHint(run, "https://github.com/example/release/runs/57");
  });

  test("links the run's own commit's checks when the release's tag cannot be read", async () => {
    reset([[200, { answer: "stop" }]]);
    releaseTags = [];
    const run = await runAction("verify", { release: "0.6.0", step: "built" });
    assert.equal(run.code, 1);
    assertRetryHint(
      run,
      `https://github.com/example/release/commit/${branchSha}/checks`,
    );
  });

  test("links the commit's checks when it cannot read the check runs", async () => {
    for (const checkRuns of [
      [403, { message: "Resource not accessible by integration" }],
      [200, { total_count: 0, check_runs: [] }],
    ]) {
      reset([[200, { answer: "stop" }]], checkRuns);
      const run = await runAction("verify", {
        release: "0.6.0",
        step: "built",
      });
      assert.equal(run.code, 1);
      assertRetryHint(
        run,
        `https://github.com/example/release/commit/${sha}/checks`,
      );
    }
  });

  test("fails the job on a refusal, which is final", async () => {
    reset([
      [
        403,
        {
          error: "workflow-not-allowed",
          detail: "release.yml is not the workflow of published:npm",
        },
      ],
    ]);
    const run = await runAction("verify", {
      release: "0.6.0",
      step: "published:npm",
    });
    assert.equal(run.code, 1);
    assert.deepEqual(run.outputs, {});
    assert.match(
      run.stdout,
      /::error::Intentional Release refused dispatch verification for published:npm of 0\.6\.0: HTTP 403 workflow-not-allowed: release\.yml is not the workflow of published:npm/,
    );
    assertRetryHint(run, "https://github.com/example/release/runs/41");
    assert.equal(calls.length, 1);
  });

  test("asks again after a 5xx, which is no answer", async () => {
    reset([
      [503, { error: "unavailable" }],
      [200, { answer: "run" }],
    ]);
    const run = await runAction("verify", {
      release: "0.6.0",
      step: "built",
    });
    assert.equal(run.code, 0, run.stdout);
    assert.deepEqual(run.outputs, { answer: "run" });
    assert.equal(calls.length, 2);
    assert.match(
      run.stdout,
      /did not answer \/v2\/dispatch-verification \(HTTP 503\)/,
    );
  });

  test("fails an answer the action does not know", async () => {
    reset([[200, { answer: "unknown" }]]);
    const run = await runAction("verify", {
      release: "0.6.0",
      step: "built",
    });
    assert.equal(run.code, 1);
    assert.deepEqual(run.outputs, {});
  });

  test("fails before contacting the service if the run ID is missing", async () => {
    reset([]);
    const run = await runAction(
      "verify",
      { release: "0.6.0", step: "built" },
      { oidc: false, runId: "" },
    );
    assert.equal(run.code, 1);
    assert.match(
      run.stdout,
      /did not supply the repository, workflow, run and attempt identifiers/,
    );
    assert.equal(calls.length, 0);
  });

  test("calls the service only over HTTPS", async () => {
    reset([]);
    const run = await runAction(
      "verify",
      { release: "0.6.0", step: "built" },
      { serviceUrl: "http://release.example.com" },
    );
    assert.equal(run.code, 1);
    assert.match(run.stdout, /must use HTTPS/);
    assert.equal(calls.length, 0);
  });
});

describe("report action", () => {
  test("sends the event and succeeds once the service accepts it", async () => {
    reset([[202, {}]]);
    const result = {
      targets: {
        npm: { files: [{ name: "app-1.0.0.tgz", sha256: "a".repeat(64) }] },
      },
    };
    const run = await runAction("report", {
      type: "StepSucceeded",
      release: "1.0.0",
      step: "built",
      body: JSON.stringify({ result }),
    });
    assert.equal(run.code, 0, run.stdout);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, "/v1/events");
    assert.equal(
      calls[0].authorization,
      `Bearer oidc-token-for ${service.url}`,
    );
    assert.deepEqual(calls[0].body, {
      type: "StepSucceeded",
      release: "1.0.0",
      step: "built",
      body: { result },
    });
    validateEvent(calls[0].body);
    // A step that succeeded needs no Retry, and reads no checks.
    assert.deepEqual(githubCalls, []);
    assert.equal(run.summary, "");
    assert.doesNotMatch(run.stdout, /Retry/);
  });

  test("sends no step for an event that names none", async () => {
    reset([[202, {}]]);
    const run = await runAction("report", {
      type: "ReleaseAbandoned",
      release: "1.0.0",
    });
    assert.equal(run.code, 0, run.stdout);
    assert.deepEqual(calls[0].body, {
      type: "ReleaseAbandoned",
      release: "1.0.0",
      body: {},
    });
    validateEvent(calls[0].body);
  });

  test("sends the event again after a 429 until the service accepts it", async () => {
    reset([
      [429, {}, { "Retry-After": "1" }],
      [202, {}],
    ]);
    const run = await runAction("report", {
      type: "StepFailed",
      release: "1.0.0",
      step: "built",
      body: JSON.stringify({ result: { job_result: "failure" } }),
    });
    assert.equal(run.code, 0, run.stdout);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].body, calls[1].body);
    validateEvent(calls[1].body);
    // A failed step's report links the release check, where Retry is.
    assert.match(
      run.stdout,
      /title=Retry on the Intentional Release check::built failed for 1\.0\.0\./,
    );
    assertRetryHint(run, "https://github.com/example/release/runs/41");
  });

  test("fails the job when the service refuses the event", async () => {
    reset([
      [400, { error: "invalid-message", detail: "/body: must have plan" }],
    ]);
    const run = await runAction("report", {
      type: "ReleaseStarted",
      release: "1.0.0",
      body: "{}",
    });
    assert.equal(run.code, 1);
    assert.match(
      run.stdout,
      /::error::Intentional Release refused ReleaseStarted for 1\.0\.0: HTTP 400 invalid-message: \/body: must have plan/,
    );
    assert.equal(calls.length, 1);
  });

  test("links the release check for a failed step even when the service refuses its report", async () => {
    reset([[403, { error: "forbidden", detail: "no such release" }]]);
    const run = await runAction("report", {
      type: "StepFailed",
      release: "1.0.0",
      step: "built",
      body: JSON.stringify({ result: { job_result: "failure" } }),
    });
    assert.equal(run.code, 1);
    assert.match(
      run.stdout,
      /::error::Intentional Release refused StepFailed for 1\.0\.0: HTTP 403 forbidden: no such release/,
    );
    assertRetryHint(run, "https://github.com/example/release/runs/41");
  });

  test("fails a body that is not JSON, before sending", async () => {
    reset([]);
    const run = await runAction("report", {
      type: "StepSucceeded",
      release: "1.0.0",
      step: "built",
      body: "{result:",
    });
    assert.equal(run.code, 1);
    assert.match(run.stdout, /The event body is not JSON/);
    assert.equal(calls.length, 0);
  });
});

// GitHub's REST API for one repository's releases and their assets.
const github = await serve();
after(() => github.close());
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
let state;
const resetGitHub = (releases = []) => {
  state = { releases, assets: [], next: 100, uploads: 0, deletes: 0 };
};
const assetJson = ({ bytes, ...asset }) => asset;
const newId = () => {
  state.next += 1;
  return state.next;
};
const routes = [
  [
    "GET",
    /^\/repos\/o\/r\/releases$/,
    ({ paged }) => [200, paged(state.releases)],
  ],
  [
    "POST",
    /^\/repos\/o\/r\/releases$/,
    ({ body }) => {
      const id = newId();
      const release = {
        id,
        ...JSON.parse(body.toString("utf8")),
        html_url: `https://github.com/o/r/releases/${id}`,
        upload_url: `${github.url}/uploads/repos/o/r/releases/${id}/assets{?name,label}`,
      };
      state.releases.push(release);
      return [201, release];
    },
  ],
  [
    "GET",
    /^\/repos\/o\/r\/releases\/(\d+)\/assets$/,
    ({ paged, id }) => [
      200,
      paged(
        state.assets.filter((asset) => asset.release === id).map(assetJson),
      ),
    ],
  ],
  [
    "DELETE",
    /^\/repos\/o\/r\/releases\/assets\/(\d+)$/,
    ({ id }) => {
      state.deletes += 1;
      state.assets = state.assets.filter((asset) => asset.id !== id);
      return [204];
    },
  ],
  [
    "GET",
    /^\/repos\/o\/r\/releases\/assets\/(\d+)$/,
    ({ id }) => [200, state.assets.find((asset) => asset.id === id).bytes],
  ],
  [
    "POST",
    /^\/uploads\/repos\/o\/r\/releases\/(\d+)\/assets$/,
    ({ id: release, url, body }) => {
      state.uploads += 1;
      const id = newId();
      const name = url.searchParams.get("name");
      state.assets.push({
        id,
        release,
        name,
        state: "uploaded",
        digest: state.noDigest ? null : `sha256:${sha256(body)}`,
        url: `${github.url}/repos/o/r/releases/assets/${id}`,
        bytes: body,
      });
      return [201, { id, name }];
    },
  ],
];
github.handle = (request, body, response) => {
  const url = new URL(request.url, github.url);
  const page = Number(url.searchParams.get("page") ?? "1");
  const perPage = Number(url.searchParams.get("per_page") ?? "30");
  const paged = (items) => items.slice((page - 1) * perPage, page * perPage);
  for (const [method, pattern, handle] of routes) {
    const match = url.pathname.match(pattern);
    if (request.method !== method || !match) continue;
    const [status, answer] = handle({
      url,
      body,
      paged,
      id: Number(match[1]),
    });
    if (Buffer.isBuffer(answer)) {
      response.writeHead(status, {
        "Content-Type": "application/octet-stream",
      });
      response.end(answer);
    } else if (status === 204) {
      response.writeHead(204);
      response.end();
    } else {
      json(response, status, answer);
    }
    return;
  }
  json(response, 404, {
    message: `no route for ${request.method} ${url.pathname}`,
  });
};

const stagingFolder = (files) => {
  const directory = mkdtempSync(join(scratch, "staged-"));
  for (const [path, content] of Object.entries(files)) {
    const [target] = path.split("/");
    mkdirSync(join(directory, target), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
  return directory;
};

const stageInto = (directory, options = {}) =>
  stage({
    release: "1.0.0",
    directory,
    notes: "### Features\n\n- A feature.\n",
    api: github.url,
    token: "github-token",
    repository: "o/r",
    wait: async () => {},
    ...options,
  });

describe("stage action", () => {
  let files;
  before(() => {
    files = {
      "github-release/app-linux-x86_64.tar.gz": "linux binary",
      "github-release/SHA256SUMS": "sums",
      "npm/example-app-1.0.0.tgz": "npm tarball",
      "crates-io/app-1.0.0.crate": "crate",
      "homebrew/app.rb": "formula",
    };
  });

  test("creates the draft GitHub Release and stages each target's files on it", async () => {
    resetGitHub();
    const result = await stageInto(stagingFolder(files));
    validateBuildResult(result);
    assert.deepEqual(result, {
      targets: {
        "crates-io": {
          files: [{ name: "app-1.0.0.crate", sha256: sha256("crate") }],
        },
        "github-release": {
          files: [
            { name: "SHA256SUMS", sha256: sha256("sums") },
            {
              name: "app-linux-x86_64.tar.gz",
              sha256: sha256("linux binary"),
            },
          ],
        },
        homebrew: { files: [{ name: "app.rb", sha256: sha256("formula") }] },
        npm: {
          files: [
            { name: "example-app-1.0.0.tgz", sha256: sha256("npm tarball") },
          ],
        },
      },
    });
    assert.equal(state.releases.length, 1);
    const [draft] = state.releases;
    assert.equal(draft.tag_name, "1.0.0");
    assert.equal(draft.draft, true);
    assert.equal(draft.body, "### Features\n\n- A feature.\n");
    assert.equal(state.uploads, 5);
  });

  test("a second run keeps the files the draft already holds", async () => {
    resetGitHub();
    const directory = stagingFolder(files);
    const first = await stageInto(directory);
    const second = await stageInto(directory);
    assert.deepEqual(second, first);
    assert.equal(state.releases.length, 1);
    assert.equal(state.uploads, 5);
  });

  test("replaces a file the draft holds with other bytes", async () => {
    resetGitHub();
    await stageInto(stagingFolder(files));
    const rebuilt = {
      ...files,
      "npm/example-app-1.0.0.tgz": "rebuilt tarball",
    };
    const result = await stageInto(stagingFolder(rebuilt));
    assert.deepEqual(result.targets.npm.files, [
      { name: "example-app-1.0.0.tgz", sha256: sha256("rebuilt tarball") },
    ]);
    assert.equal(state.uploads, 6);
    assert.equal(state.deletes, 1);
  });

  test("refuses to report built while the draft holds a file it does not stage", async () => {
    resetGitHub();
    await stageInto(
      stagingFolder({
        "github-release/app.tar.gz": "app",
        "github-release/old-app.tar.gz": "old app",
      }),
    );
    const uploads = state.uploads;
    await assert.rejects(
      stageInto(stagingFolder({ "github-release/app.tar.gz": "app" })),
      /The draft GitHub Release for 1\.0\.0 holds old-app\.tar\.gz, which this run does not stage/,
    );
    assert.equal(state.uploads, uploads);
    assert.equal(state.deletes, 0);
    assert.deepEqual(state.assets.map(({ name }) => name).sort(), [
      "app.tar.gz",
      "old-app.tar.gz",
    ]);
  });

  test("reads a file back when GitHub records no digest for it", async () => {
    resetGitHub();
    state.noDigest = true;
    const result = await stageInto(stagingFolder(files));
    validateBuildResult(result);
    assert.equal(result.targets.homebrew.files[0].sha256, sha256("formula"));
  });

  test("refuses to stage on a published GitHub Release", async () => {
    resetGitHub([{ id: 1, tag_name: "1.0.0", draft: false }]);
    await assert.rejects(stageInto(stagingFolder(files)), /already published/);
    assert.equal(state.uploads, 0);
  });

  test("refuses when two drafts name the release", async () => {
    resetGitHub([
      { id: 1, tag_name: "1.0.0", draft: true },
      { id: 2, tag_name: "1.0.0", draft: true },
    ]);
    await assert.rejects(
      stageInto(stagingFolder(files)),
      /2 draft GitHub Releases/,
    );
    assert.equal(state.uploads, 0);
  });

  test("refuses a file name staged for two targets, before calling GitHub", async () => {
    resetGitHub();
    await assert.rejects(
      stageInto(
        stagingFolder({ "npm/app.tgz": "a", "github-release/app.tgz": "b" }),
      ),
      /app\.tgz is staged for both github-release and npm/,
    );
    assert.equal(state.releases.length, 0);
  });

  test("refuses a target with nothing built for it", async () => {
    resetGitHub();
    const directory = stagingFolder(files);
    mkdirSync(join(directory, "pypi"));
    await assert.rejects(
      stageInto(directory),
      /Nothing was built for the publish target pypi/,
    );
    rmSync(directory, { recursive: true });
  });
});
