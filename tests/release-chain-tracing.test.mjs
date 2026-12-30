// Tracing: the trace context release jobs work out and pass on, who can read
// the collector's credential, and what otel-trace.yml makes of a run.

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  addRepositoryActions,
  everyTargetAnswers,
  jobsWithSteps,
  renderedWorkflows,
} from "./fixtures/release-chain/platform.mjs";
import {
  actionlint,
  render,
  scratch,
  setupList,
} from "./fixtures/release-chain/render.mjs";

const hooks = [
  "traced publish-docs.yml intentional-docs follows=github-release tag-input=tag traceparent-input=trace permissions=contents:read secrets=DOCS_KEY",
  "plain publish-docs.yml intentional-docs",
];
const answers = { ...everyTargetAnswers, hooks, otel_tracing: true };
const paths = {
  standalone: {},
  "github-environment": {
    approval: true,
    approval_path: "github-environment",
  },
  service: { approval: true, approval_path: "service" },
};
const renders = new Map();
const rendered = (path = "service") => {
  if (!renders.has(path))
    renders.set(path, renderedWorkflows({ ...answers, ...paths[path] }));
  return renders.get(path);
};
const otel = join(
  rendered().target,
  ".github/actions/intentional-release/otel",
);
const step = (job, name) => job.steps.find((item) => item.name === name);

const digest = (length, text) =>
  createHash("sha256").update(text).digest("hex").slice(0, length);
const repositoryId = "186853002";
const commit = "c".repeat(40);
const release = "@scope/app@1.2.3";
const traceId = digest(
  32,
  `intentional-release:trace:v1:${repositoryId}:${commit}:${release}`,
);
const runSpan = (run, attempt) =>
  digest(
    16,
    `intentional-release:span:run:v1:${repositoryId}:${run}:${attempt}`,
  );
const jobSpan = (run, attempt, name) =>
  digest(
    16,
    `intentional-release:span:job:v1:${repositoryId}:${run}:${attempt}:${name}`,
  );

describe("the rendered tracing", () => {
  test("is absent unless it is chosen", () => {
    const { workflows, target } = renderedWorkflows({
      ...answers,
      ...paths.service,
      otel_tracing: false,
    });
    assert.equal(workflows["otel-trace.yml"], undefined);
    assert.doesNotMatch(
      JSON.stringify(workflows),
      /otel|traceparent|trace-id|TRACE_ID/i,
    );
    assert.ok(
      !existsSync(join(target, ".github/actions/intentional-release/otel")),
    );
  });

  for (const path of Object.keys(paths)) {
    test(`gives the collector's credential to one step of otel-trace.yml alone with ${path}`, () => {
      const { workflows } = rendered(path);
      const readers = Object.entries(workflows).flatMap(([file, { jobs }]) =>
        Object.entries(jobs).flatMap(([id, job]) =>
          [
            ...(job.steps ?? []).map((item) => [item.name, item]),
            ["the job", { ...job, steps: undefined }],
          ]
            .filter(([, item]) =>
              /OTEL_EXPORTER_OTLP_HEADERS/i.test(JSON.stringify(item)),
            )
            .map(([name]) => `${file} ${id}: ${name}`),
        ),
      );
      assert.deepEqual(readers, [
        "otel-trace.yml export: Send the trace to the collector",
      ]);
    });

    test(`passes actionlint with ${path}`, () => {
      const run = rendered(path);
      addRepositoryActions(run);
      writeFileSync(
        join(run.target, ".github/workflows/publish-docs.yml"),
        `name: Docs
on:
  workflow_call:
    inputs:
      tag: { type: string }
      trace: { type: string }
    secrets:
      DOCS_KEY: { required: false }
permissions: {}
jobs:
  docs:
    runs-on: ubuntu-latest
    steps:
      - run: echo docs
`,
      );
      actionlint(run.target);
    });
  }

  test("observes runs from outside the release, with read access", () => {
    const workflow = rendered().workflows["otel-trace.yml"];
    assert.deepEqual(workflow.on, {
      workflow_run: {
        workflows: ["release.yml", "promote.yml", "abandon.yml"].map(
          (file) => rendered().workflows[file].name,
        ),
        types: ["completed"],
      },
    });
    assert.equal(workflow.concurrency, undefined);
    assert.deepEqual(workflow.permissions, {});
    const { export: job } = workflow.jobs;
    assert.deepEqual(Object.keys(workflow.jobs), ["export"]);
    assert.deepEqual(job.permissions, { actions: "read", contents: "read" });
    assert.equal(job["continue-on-error"], true);
    assert.equal(job["timeout-minutes"], 5);
    assert.match(
      job.if,
      /workflow_run\.head_repository\.full_name == github\.repository/,
    );
    assert.deepEqual(job.steps[0].with, {
      "persist-credentials": false,
      "sparse-checkout": ".github/actions/intentional-release",
    });
    // Another attempt's spans have another name.
    assert.equal(
      step(job, "Download the spans its recipes uploaded in this attempt").with
        .pattern,
      "otel-spans-${{ github.event.workflow_run.run_attempt }}-*",
    );
    // No release workflow calls it, so it takes none of GitHub's 50 slots.
    assert.doesNotMatch(
      JSON.stringify(
        Object.entries(rendered().workflows).filter(
          ([file]) => file !== "otel-trace.yml",
        ),
      ),
      /workflows\/otel-trace\.yml/,
    );
  });

  test("saves the context without being able to fail a release", () => {
    for (const [path, file, id, commitFrom] of [
      ["standalone", "release.yml", "claim", "${{ github.sha }}"],
      ["service", "release.yml", "claim", "${{ github.sha }}"],
      ["service", "promote.yml", "claim", "${{ inputs.commit }}"],
      [
        "standalone",
        "abandon.yml",
        "abandon",
        "${{ steps.abandon.outputs.commit }}",
      ],
      [
        "service",
        "abandon.yml",
        "abandon",
        "${{ steps.abandon.outputs.commit }}",
      ],
    ]) {
      const job = rendered(path).workflows[file].jobs[id];
      const save = step(job, "Save the release's trace context");
      assert.equal(save["continue-on-error"], true, `${path} ${file}`);
      assert.deepEqual(save.with, {
        release: "${{ inputs.release }}",
        commit: commitFrom,
      });
      const source = save.if.match(/steps\.([a-z]+)\./)[1];
      assert.ok(
        job.steps.findIndex(({ id: key }) => key === source) <
          job.steps.indexOf(save),
      );
    }
  });

  test("passes the trace ID to build.yml and smoke.yml, whose jobs set TRACEPARENT before the repository's own code", () => {
    const { workflows } = rendered();
    for (const [id, job] of Object.entries(workflows["release.yml"].jobs)) {
      if (!/\/(build|smoke)\.yml$/.test(job.uses ?? "")) continue;
      assert.equal(
        job.with["trace-id"],
        "${{ needs.claim.outputs.trace-id }}",
        id,
      );
      assert.ok([job.needs].flat().includes("claim"), id);
    }
    for (const file of ["build.yml", "smoke.yml"]) {
      assert.equal(
        workflows[file].on.workflow_call.inputs["trace-id"].required,
        false,
      );
      for (const [, id, job] of jobsWithSteps({
        workflows: { [file]: workflows[file] },
      })) {
        const own = job.steps.findIndex(
          ({ uses }) =>
            uses?.startsWith("./") &&
            !uses.startsWith("./.github/actions/intentional-release/"),
        );
        if (own === -1) continue;
        const set = job.steps.findIndex(
          ({ name }) => name === "Set TRACEPARENT",
        );
        assert.ok(set !== -1 && set < own, `${file} ${id}`);
        assert.equal(job.steps[set]["continue-on-error"], true);
      }
    }
  });

  test("passes a hook the trace context only when it asks, from the workflow that calls it", () => {
    for (const [path, file] of [
      ["standalone", "release.yml"],
      ["github-environment", "release.yml"],
      ["service", "promote.yml"],
    ]) {
      const { jobs } = rendered(path).workflows[file];
      assert.equal(
        jobs["hook-traced"].with.trace,
        "${{ needs.claim.outputs.traceparent }}",
      );
      assert.ok(jobs["hook-traced"].with.tag);
      assert.equal(jobs["hook-plain"].with, undefined);
    }
    // Without tracing the hook's answer stays and passes nothing.
    const off = renderedWorkflows({ ...answers, otel_tracing: false });
    assert.deepEqual(
      Object.keys(off.workflows["release.yml"].jobs["hook-traced"].with),
      ["tag"],
    );
  });

  test("lists the collector's settings and each hook's input in the setup", () => {
    const text = setupList(rendered().result).join("\n");
    assert.match(text, /Actions variable OTEL_EXPORTER_OTLP_ENDPOINT/);
    assert.match(text, /Declare trace as an optional string input/);
    assert.doesNotMatch(
      setupList(
        renderedWorkflows({ ...answers, otel_tracing: false }).result,
      ).join("\n"),
      /OTEL_|TRACEPARENT/,
    );
  });

  test("refuses the collector's credential in another workflow's secrets, in any case", () => {
    const line = "docs publish-docs.yml intentional-docs";
    for (const [change, tracing] of [
      [{ hooks: [`${line} secrets=Otel_Exporter_Otlp_Headers`] }, true],
      [{ linux_packages_secrets: "otel_exporter_otlp_headers" }, true],
      [
        { hooks: [`${line} tag-input=tag traceparent-input=TAG`] },
        "the same input",
      ],
      [
        { hooks: ["docs otel-trace.yml intentional-docs"] },
        "the template writes",
      ],
    ]) {
      const { result } = render({ ...answers, ...change });
      assert.equal(result.kind, "stop", JSON.stringify(change));
      assert.match(
        result.label,
        tracing === true ? /OTEL_EXPORTER_OTLP_HEADERS/ : new RegExp(tracing),
      );
    }
    // Another use of the name is the repository's own while it traces nothing.
    const { result } = renderedWorkflows({
      ...answers,
      otel_tracing: false,
      hooks: [`${line} secrets=OTEL_EXPORTER_OTLP_HEADERS`],
    });
    assert.equal(result.status, "applied");
  });
});

describe("the hook check with tracing", () => {
  const check = (on, change = (text) => text) => {
    const run = renderedWorkflows(answers);
    const workflows = join(run.target, ".github/workflows");
    writeFileSync(
      join(workflows, "publish-docs.yml"),
      `on:\n${on}\njobs: { docs: { runs-on: ubuntu-latest, steps: [{ run: echo }] } }\n`,
    );
    const file = join(workflows, "release.yml");
    writeFileSync(file, change(readFileSync(file, "utf8")));
    return spawnSync(
      "bash",
      [
        join(run.target, ".github/actions/intentional-release/cut/hooks.sh"),
        run.target,
        "direct",
      ],
      { encoding: "utf8" },
    );
  };
  const callable = (inputs) =>
    `  workflow_call:\n    inputs: { ${inputs} }\n    secrets: { DOCS_KEY: { required: false } }`;

  test("wants the trace input declared as a string", () => {
    const good = check(
      callable("tag: { type: string }, trace: { type: string }"),
    );
    assert.equal(good.status, 0, good.stdout);
    for (const inputs of [
      "tag: { type: string }",
      "tag: { type: string }, trace: { type: number }",
    ]) {
      const bad = check(callable(inputs));
      assert.equal(bad.status, 1);
      assert.match(bad.stdout, /passes its trace context to trace\. Declare/);
    }
  });

  test("refuses a release job that passes the collector's credential", () => {
    const bad = check(
      callable("tag: { type: string }, trace: { type: string }"),
      (text) =>
        text.replace(
          "INTENTIONAL_ANNOUNCEMENT_SECRET: ${{ secrets.INTENTIONAL_ANNOUNCEMENT_SECRET }}",
          "INTENTIONAL_ANNOUNCEMENT_SECRET: ${{ secrets.Otel_Exporter_Otlp_Headers }}",
        ),
    );
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /The release job announce passes the secret/);
  });
});

describe("context.sh", () => {
  const context = (args, env = {}) => {
    const temp = mkdtempSync(join(scratch, "context-"));
    const file = (name) => join(temp, name);
    for (const name of ["output", "env"]) writeFileSync(file(name), "");
    const result = spawnSync("bash", [join(otel, "context.sh"), ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_REPOSITORY_ID: repositoryId,
        GITHUB_RUN_ID: "77",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_OUTPUT: file("output"),
        GITHUB_ENV: file("env"),
        RUNNER_TEMP: temp,
        ...env,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return {
      output: readFileSync(file("output"), "utf8"),
      env: readFileSync(file("env"), "utf8"),
      saved: () =>
        JSON.parse(
          readFileSync(file("otel-trace-context/otel-trace-context.json")),
        ),
    };
  };

  test("gives one trace to every run of a release, and saves nothing of the attempt", () => {
    const first = context(["release", release, commit]);
    assert.equal(
      first.output,
      `trace-id=${traceId}\ntraceparent=00-${traceId}-${runSpan("77", "1")}-01\n`,
    );
    const again = context(["release", release, commit], {
      GITHUB_RUN_ATTEMPT: "2",
    });
    assert.deepEqual(again.saved(), first.saved());
    assert.deepEqual(first.saved(), {
      repository_id: repositoryId,
      run_id: "77",
      release,
      commit,
    });
    const promotion = context(["release", release, commit], {
      GITHUB_RUN_ID: "78",
    });
    assert.ok(promotion.output.startsWith(`trace-id=${traceId}\n`));
  });

  test("gives a retried job this attempt's run as parent", () => {
    assert.equal(
      context(["job", traceId], { GITHUB_RUN_ATTEMPT: "3" }).env,
      `TRACEPARENT=00-${traceId}-${runSpan("77", "3")}-01\n`,
    );
    for (const id of ["", "not a trace", `${traceId}0`])
      assert.equal(context(["job", id]).env, "");
  });

  test("works out the same digest with macOS's shasum", () => {
    const bin = mkdtempSync(join(scratch, "shasum-"));
    for (const tool of ["bash", "jq", "mkdir", "shasum"]) {
      const at = spawnSync("bash", ["-c", `command -v ${tool}`], {
        encoding: "utf8",
      }).stdout.trim();
      if (!at) return;
      symlinkSync(at, join(bin, tool));
    }
    assert.equal(
      context(["job", traceId], { PATH: bin }).env,
      `TRACEPARENT=00-${traceId}-${runSpan("77", "1")}-01\n`,
    );
  });
});

describe("the calls to the approval service", () => {
  // Runs a rendered step's script with the service and GitHub's OIDC endpoint
  // stubbed, and returns the headers the service would receive.
  const headers = (file, job, name, env) => {
    const folder = mkdtempSync(join(scratch, "service-"));
    const log = join(folder, "requests");
    writeFileSync(
      join(folder, "preload.mjs"),
      `import { appendFileSync } from "node:fs";
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://oidc.example")) return Response.json({ value: "token" });
  appendFileSync(${JSON.stringify(log)}, JSON.stringify(init.headers) + "\\n");
  return new Response(null, { status: 202 });
};`,
    );
    const { run } = step(rendered().workflows[file].jobs[job], name);
    const result = spawnSync("bash", ["-euo", "pipefail", "-c", run], {
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_OPTIONS: `--import=${pathToFileURL(join(folder, "preload.mjs"))}`,
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/?x=1",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t",
        GITHUB_REPOSITORY_ID: repositoryId,
        GITHUB_RUN_ID: "77",
        GITHUB_RUN_ATTEMPT: "2",
        RELEASE: release,
        COMMIT: commit,
        ...env,
      },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(readFileSync(log, "utf8"));
  };
  const request = (env) =>
    headers("release.yml", "request-approval", "Request production approval", {
      PLAN: '{"targets":{}}',
      ...env,
    });

  test("carry the span of the job that asks, by the name GitHub reports", () => {
    const job = rendered().workflows["release.yml"].jobs["request-approval"];
    assert.equal(job.name, "Request production approval");
    assert.equal(
      step(job, "Request production approval").env.TRACE_ID,
      "${{ needs.claim.outputs.trace-id }}",
    );
    assert.equal(
      request({ TRACE_ID: traceId }).traceparent,
      `00-${traceId}-${jobSpan("77", "2", job.name)}-01`,
    );
    assert.equal(
      headers(
        "abandon.yml",
        "abandon",
        "Notify approval service of abandonment",
        {
          TRACEPARENT: "00-a-b-01",
        },
      ).traceparent,
      "00-a-b-01",
    );
  });

  test("go out without a trace when there is none", () => {
    assert.equal(request({ TRACE_ID: "" }).traceparent, undefined);
    assert.equal(
      headers(
        "abandon.yml",
        "abandon",
        "Notify approval service of abandonment",
        { TRACEPARENT: "" },
      ).traceparent,
      undefined,
    );
  });
});

describe("observe.mjs", () => {
  const run = {
    id: 77,
    name: "Release",
    run_attempt: 2,
    head_branch: release,
    head_sha: commit,
    conclusion: "failure",
    created_at: "2026-12-29T10:00:00Z",
    run_started_at: "2026-12-29T12:00:00Z",
    updated_at: "2026-12-29T12:10:00Z",
    html_url: "https://github.com/example/app/actions/runs/77",
  };
  const event = {
    repository: {
      id: Number(repositoryId),
      full_name: "example/app",
      default_branch: "main",
    },
    workflow_run: run,
  };
  const context = {
    repository_id: repositoryId,
    run_id: "77",
    release,
    commit,
  };
  const job = (index, values = {}) => ({
    id: 1000 + index,
    name: `Job ${index}`,
    conclusion: "success",
    started_at: "2026-12-29T12:01:00Z",
    completed_at: "2026-12-29T12:02:00Z",
    html_url: `https://github.com/example/app/actions/runs/77/job/${1000 + index}`,
    labels: ["ubuntu-latest"],
    steps: [],
    ...values,
  });
  const jobs = [
    job(0, {
      name: "Request production approval",
      conclusion: "failure",
      steps: [
        {
          name: "Set up job",
          number: 1,
          conclusion: "success",
          started_at: "2026-12-29T12:01:00Z",
          completed_at: "2026-12-29T12:01:10Z",
        },
        {
          name: "Skipped",
          number: 2,
          conclusion: "skipped",
          started_at: "2026-12-29T12:01:10Z",
          completed_at: "2026-12-29T12:01:10Z",
        },
      ],
    }),
    // GitHub can report a skipped job's end before its start.
    job(1, { conclusion: "skipped", completed_at: "2026-12-29T12:00:59Z" }),
    job(2, { started_at: null, completed_at: null }),
    ...Array.from({ length: 230 }, (_, index) => job(index + 3)),
  ];

  const servers = [];
  after(() => {
    for (const server of servers) server.close();
  });
  const listen = async (server) => {
    servers.push(server);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return server.address().port;
  };
  const requests = [];
  const tags = {
    [release]: { type: "tag", sha: "annotated" },
    "docs@1.0.0": { type: "commit", sha: commit },
  };
  const api = listen(
    createServer((request, response) => {
      requests.push([request.url, request.headers.authorization]);
      const url = new URL(request.url, "http://localhost");
      const reply = (value, code = 200) => {
        response.writeHead(code, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      const tag = url.pathname.match(/\/git\/ref\/tags\/(.+)$/)?.[1];
      if (tag) {
        const object = tags[tag.split("/").map(decodeURIComponent).join("/")];
        return object ? reply({ object }) : reply({}, 404);
      }
      if (url.pathname.endsWith("/git/tags/annotated"))
        return reply({ object: { type: "commit", sha: commit } });
      if (/\/actions\/runs\/77\/attempts\/2\/jobs$/.test(url.pathname)) {
        const page = Number(url.searchParams.get("page"));
        assert.equal(url.searchParams.get("per_page"), "100");
        return reply({
          total_count: jobs.length,
          jobs: jobs.slice((page - 1) * 100, page * 100),
        });
      }
      return reply({}, 404);
    }),
  );

  // spawnSync would stop the servers above from answering.
  const observe = (args, env) =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [join(otel, "observe.mjs"), ...args],
        { env: { ...process.env, ...env } },
      );
      let output = "";
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (data) => {
          output += data;
        });
      child.on("close", (status) => resolve({ status, output }));
    });
  // Where otel-trace.yml's download step puts a run's artifacts, given as
  // "<artifact>/<path>": those its pattern matches, each in a folder of its
  // name, or straight in the destination when only one matches, as the pinned
  // actions/download-artifact does.
  const downloaded = (artifacts) => {
    const { pattern } = step(
      rendered().workflows["otel-trace.yml"].jobs.export,
      "Download the spans its recipes uploaded in this attempt",
    ).with;
    const prefix = pattern
      .replace(
        "${{ github.event.workflow_run.run_attempt }}",
        String(run.run_attempt),
      )
      .replace(/\*$/, "");
    const matching = Object.entries(artifacts).filter(([path]) =>
      path.startsWith(prefix),
    );
    const lone =
      new Set(matching.map(([path]) => path.split("/")[0])).size === 1;
    return matching.map(([path, content]) => [
      lone ? path.slice(path.indexOf("/") + 1) : path,
      content,
    ]);
  };
  const collect = async ({
    saved = context,
    changes = {},
    spans = {},
    files = downloaded(spans),
    token = "gh-token",
  } = {}) => {
    const folder = mkdtempSync(join(scratch, "observe-"));
    const at = (...path) => join(folder, ...path);
    mkdirSync(at("context"));
    if (saved)
      writeFileSync(
        at("context/otel-trace-context.json"),
        typeof saved === "string" ? saved : JSON.stringify(saved),
      );
    for (const [path, content] of files) {
      mkdirSync(dirname(at("spans", path)), { recursive: true });
      writeFileSync(
        at("spans", path),
        typeof content === "string"
          ? content
          : JSON.stringify({
              resourceSpans: [
                {
                  resource: { attributes: [] },
                  scopeSpans: [{ scope: { name: "mine" }, spans: content }],
                },
              ],
            }),
      );
    }
    writeFileSync(
      at("event.json"),
      JSON.stringify({ ...event, workflow_run: { ...run, ...changes } }),
    );
    writeFileSync(at("output"), "");
    const result = await observe(
      ["collect", at("context"), at("spans"), at("payload.json")],
      {
        GITHUB_EVENT_PATH: at("event.json"),
        GITHUB_OUTPUT: at("output"),
        GITHUB_API_URL: `http://127.0.0.1:${await api}`,
        GITHUB_REPOSITORY: "example/app",
        GH_TOKEN: token,
      },
    );
    // A trace never fails a job.
    assert.equal(result.status, 0, result.output);
    const written = readFileSync(at("output"), "utf8");
    const payload = existsSync(at("payload.json"))
      ? JSON.parse(readFileSync(at("payload.json"), "utf8"))
      : undefined;
    assert.equal(written, payload ? `payload=${at("payload.json")}\n` : "");
    const scopes = payload?.resourceSpans[0].scopeSpans ?? [];
    return {
      ...result,
      payload,
      file: at("payload.json"),
      own: scopes.find(({ scope }) => scope.name === "release-chain")?.spans,
      uploaded: scopes
        .filter(({ scope }) => scope.name !== "release-chain")
        .flatMap((scope) => scope.spans),
      scopes: scopes.map(({ scope }) => scope.name),
    };
  };
  const values = (span) =>
    Object.fromEntries(
      span.attributes.map(({ key, value }) => [key, Object.values(value)[0]]),
    );
  const root = runSpan(77, 2);

  test("traces the run, every page of its jobs and their steps", async () => {
    const { own } = await collect();
    const [first, approval, setUp, skipped] = own;
    assert.equal(first.name, "release.run");
    assert.equal(first.traceId, traceId);
    assert.equal(first.spanId, root);
    assert.equal(first.parentSpanId, undefined);
    assert.equal(
      first.startTimeUnixNano,
      `${Date.parse(run.run_started_at)}000000`,
    );
    assert.deepEqual(first.status, { code: 2 });
    assert.deepEqual(values(first), {
      "repository.id": repositoryId,
      "repository.full_name": "example/app",
      "release.tag": release,
      "release.commit": commit,
      "github.workflow": "Release",
      "github.run_id": "77",
      "github.run_attempt": "2",
      "github.run_url": run.html_url,
      "github.conclusion": "failure",
      "error.type": "failure",
    });
    // The span the approval service's spans hang from.
    assert.equal(
      approval.spanId,
      jobSpan(77, 2, "Request production approval"),
    );
    assert.equal(approval.parentSpanId, root);
    assert.equal(setUp.name, "Set up job");
    assert.equal(setUp.parentSpanId, approval.spanId);
    assert.equal(skipped.name, "Job 1");
    assert.equal(skipped.endTimeUnixNano, skipped.startTimeUnixNano);
    // The run, 232 started jobs on three pages, and one step.
    assert.equal(own.length, 234);
    assert.equal(new Set(own.map(({ spanId }) => spanId)).size, own.length);
    assert.ok(own.every((span) => span.traceId === traceId));
  });

  test("traces only the release the run itself carries", async () => {
    const other = "d".repeat(40);
    for (const [saved, changes, message] of [
      [undefined, {}, /saved no trace context/],
      ["not json", {}, /this run has no trace/],
      [{ ...context, commit: 7 }, {}, /is incomplete/],
      [{ ...context, repository_id: "1" }, {}, /names another repository/],
      [{ ...context, run_id: "76" }, {}, /names another run/],
      // Another unit's tag is at the same commit, and gives another trace.
      [
        { ...context, release: "docs@1.0.0" },
        {},
        /names another tag or commit/,
      ],
      [{ ...context, commit: other }, {}, /names another tag or commit/],
      [
        { ...context, release: "docs@1.0.0" },
        { name: "Promote release" },
        /names another tag or commit/,
      ],
      [
        context,
        { name: "Abandon release", head_branch: "feature", head_sha: other },
        /not the default branch/,
      ],
      [
        { ...context, commit: other },
        { name: "Abandon release", head_branch: "main", head_sha: other },
        /names a tag that is not at its commit/,
      ],
      [
        { ...context, release: "gone@1.0.0" },
        { name: "Abandon release", head_branch: "main", head_sha: other },
        /HTTP 404/,
      ],
      [context, { name: "Something else" }, /nothing to trace/],
    ]) {
      const { payload, output } = await collect({
        saved: saved ?? null,
        changes,
      });
      assert.equal(payload, undefined, String(message));
      assert.match(output, message);
    }
  });

  test("traces an abandonment by any tag of the release", async () => {
    const changes = {
      name: "Abandon release",
      head_branch: "main",
      head_sha: "e".repeat(40),
    };
    const primary = await collect({ changes });
    assert.equal(primary.own[0].name, "abandon.run");
    assert.equal(primary.own[0].traceId, traceId);
    const secondary = await collect({
      saved: { ...context, release: "docs@1.0.0" },
      changes,
    });
    assert.equal(
      secondary.own[0].traceId,
      digest(
        32,
        `intentional-release:trace:v1:${repositoryId}:${commit}:docs@1.0.0`,
      ),
    );
    const promotion = await collect({ changes: { name: "Promote release" } });
    assert.equal(promotion.own[0].name, "promote.run");
    assert.equal(promotion.own[0].traceId, traceId);
  });

  const mine = (spanId, values_ = {}) => ({
    traceId,
    spanId: spanId.repeat(16),
    parentSpanId: root,
    name: `span ${spanId}`,
    kind: 3,
    startTimeUnixNano: "1767009660000000000",
    endTimeUnixNano: "1767009661000000000",
    attributes: [{ key: "crate", value: { stringValue: "core" } }],
    status: { code: 1 },
    ...values_,
  });

  test("keeps the spans of a lone artifact and of several", async () => {
    const hook = {
      "otel-spans-2-hook/spans.json": [mine("a")],
      "otel-spans-2-hook/more/spans.json": [
        mine("b", { parentSpanId: "a".repeat(16) }),
      ],
    };
    const earlier = { "otel-spans-1-hook/spans.json": [mine("1")] };
    const lone = downloaded({ ...hook, ...earlier });
    assert.deepEqual(
      lone.map(([path]) => path),
      ["spans.json", "more/spans.json"],
    );
    for (const spans of [
      { ...hook, ...earlier },
      { ...hook, ...earlier, "otel-spans-2-build/spans.json": [mine("c")] },
    ]) {
      const { uploaded, output } = await collect({ spans });
      const parents = Object.fromEntries(
        uploaded.map((span) => [span.name.at(-1), span.parentSpanId]),
      );
      assert.equal(parents.a, root);
      assert.equal(parents.b, "a".repeat(16));
      assert.equal(parents[1], undefined);
      assert.equal(
        uploaded.length,
        "otel-spans-2-build/spans.json" in spans ? 3 : 2,
      );
      assert.doesNotMatch(output, /::warning::/);
    }
  });

  test("keeps a lone artifact's files, whatever the recipe names them", async () => {
    for (const paths of [
      ["otel-spans-compile.json"],
      ["otel-spans-1-compile.json"],
      ["otel-spans-compile/spans.json"],
      ["otel-spans-1-compile/spans.json"],
      ["otel-spans-1-compile/spans.json", "otel-spans-compile.json"],
      ["otel-spans-1-compile/spans.json", "test/spans.json"],
    ]) {
      const { uploaded, scopes, output } = await collect({
        spans: Object.fromEntries(
          paths.map((path, index) => [
            `otel-spans-2-linux/${path}`,
            [mine("ab"[index])],
          ]),
        ),
      });
      assert.equal(uploaded.length, paths.length, `${paths}: ${output}`);
      assert.deepEqual(scopes, ["release-chain", "otel-spans"]);
      assert.doesNotMatch(output, /::warning::/);
    }
    // Beside another artifact each has its folder, so the names are inside it.
    const { uploaded, scopes, output } = await collect({
      spans: {
        "otel-spans-2-linux/otel-spans-compile.json": [mine("a")],
        "otel-spans-2-linux/otel-spans-1-compile/spans.json": [mine("b")],
        "otel-spans-2-macos/otel-spans-compile.json": [mine("c")],
      },
    });
    assert.equal(uploaded.length, 3);
    assert.deepEqual(scopes, [
      "release-chain",
      "otel-spans-2-linux",
      "otel-spans-2-macos",
    ]);
    assert.doesNotMatch(output, /::warning::/);
  });

  test("leaves out another attempt's artifact, should one be downloaded", async () => {
    const { uploaded, output } = await collect({
      files: [
        ["otel-spans-1-hook/spans.json", [mine("1")]],
        ["otel-spans-2-hook/spans.json", [mine("a")]],
      ],
    });
    assert.deepEqual(
      uploaded.map(({ name }) => name),
      ["span a"],
    );
    assert.match(output, /::warning::Left out .*otel-spans-1-hook.*attempt/);
  });

  test("places uploaded spans in this attempt's tree", async () => {
    const { uploaded, scopes, output } = await collect({
      spans: {
        "otel-spans-2-build/spans.json": [
          mine("a"),
          mine("b", { parentSpanId: "a".repeat(16) }),
          // The run's span in the attempt before this one.
          mine("c", { parentSpanId: runSpan(77, 1) }),
          mine("d", { parentSpanId: undefined, traceId: "f".repeat(32) }),
          // Two spans that name each other reach no run.
          mine("e", { parentSpanId: "f".repeat(16) }),
          mine("f", { parentSpanId: "e".repeat(16) }),
        ],
        // An earlier attempt's artifact, and one that only starts like it.
        "otel-spans-1-build/spans.json": [mine("1")],
        "otel-spans-21-build/spans.json": [mine("2")],
        "otel-spans-2-docs/deep/more.json": [mine("3")],
      },
    });
    assert.doesNotMatch(output, /::warning::/);
    assert.deepEqual(scopes, [
      "release-chain",
      "otel-spans-2-build",
      "otel-spans-2-docs",
    ]);
    const parents = Object.fromEntries(
      uploaded.map((span) => [span.name.at(-1), span.parentSpanId]),
    );
    assert.deepEqual(
      Object.keys(parents),
      ["3", "a", "b", "c", "d", "e", "f"].sort(),
    );
    for (const name of ["3", "a", "c", "d"]) assert.equal(parents[name], root);
    assert.equal(parents.b, "a".repeat(16));
    // One of the pair now hangs from the run, and the other from it.
    assert.deepEqual(
      [parents.e, parents.f].sort(),
      [root, "e".repeat(16)].sort(),
    );
    assert.ok(uploaded.every((span) => span.traceId === traceId));
  });

  test("keeps a retried hook's spans together, whatever order they arrive in", async () => {
    const stale = runSpan(77, 1);
    const tree = [
      mine("a", { parentSpanId: stale }),
      mine("b", { parentSpanId: "a".repeat(16) }),
      mine("c", { parentSpanId: "b".repeat(16) }),
      // A ring of two, and a span that hangs from it.
      mine("d", { parentSpanId: "e".repeat(16) }),
      mine("e", { parentSpanId: "d".repeat(16) }),
      mine("f", { parentSpanId: "d".repeat(16) }),
      // A span that names itself.
      mine("9", { parentSpanId: "9".repeat(16) }),
    ];
    const orders = [
      tree,
      tree.toReversed(),
      [...tree.slice(3), ...tree.slice(0, 3)],
    ];
    for (const spans of orders) {
      const { uploaded } = await collect({
        spans: { "otel-spans-2-hook/spans.json": spans },
      });
      assert.deepEqual(
        Object.fromEntries(
          uploaded
            .map((span) => [span.name.at(-1), span.parentSpanId])
            .sort(([one], [two]) => one.localeCompare(two)),
        ),
        {
          9: root,
          a: root,
          b: "a".repeat(16),
          c: "b".repeat(16),
          d: root,
          e: "d".repeat(16),
          f: "d".repeat(16),
        },
        spans.map(({ name }) => name.at(-1)).join(" "),
      );
    }
  });

  test("reads uploaded spans as data that can hold anything", async () => {
    const long = "x".repeat(5000);
    const { uploaded, own, output } = await collect({
      spans: {
        "otel-spans-2-a/broken.json": "{",
        "otel-spans-2-a/list.json": "[1, null]",
        "otel-spans-2-a/null.json": "null",
        "otel-spans-2-a/shapes.json": JSON.stringify({
          resourceSpans: [null, { scopeSpans: [7, { spans: "no" }] }, {}],
        }),
        "otel-spans-2-a/large.json": `"${"y".repeat(1024 * 1024)}"`,
        "otel-spans-2-a/readme.txt": "not read",
        "otel-spans-2-a/spans.json": [
          null,
          "text",
          mine("a", { name: long }),
          // The run's own span, a repeat, zeros and wrong times are left out.
          mine("b", { spanId: root }),
          mine("a"),
          mine("0"),
          mine("c", { endTimeUnixNano: "1" }),
          mine("d", { startTimeUnixNano: "soon" }),
          mine("e", { name: "" }),
          mine("f", {
            kind: 99,
            status: { code: 9, message: long },
            events: [{ name: "secret" }],
            links: [{ traceId, spanId: root }],
            traceState: "x=y",
            extra: long,
            attributes: [
              { key: "s", value: { stringValue: long } },
              { key: "b", value: { boolValue: true } },
              { key: "i", value: { intValue: 5 } },
              { key: "d", value: { doubleValue: 0.5 } },
              { key: "list", value: { arrayValue: { values: [] } } },
              { key: 7, value: { stringValue: "x" } },
              null,
              ...Array.from({ length: 100 }, (_, index) => ({
                key: `k${index}`,
                value: { stringValue: "v" },
              })),
            ],
          }),
        ],
      },
    });
    assert.equal(own.length, 234);
    assert.deepEqual(
      uploaded.map(({ spanId }) => spanId[0]),
      ["a", "f"],
    );
    const [named, last] = uploaded;
    assert.equal(named.name.length, 256);
    assert.deepEqual(Object.keys(last).sort(), [
      "attributes",
      "endTimeUnixNano",
      "kind",
      "name",
      "parentSpanId",
      "spanId",
      "startTimeUnixNano",
      "status",
      "traceId",
    ]);
    assert.equal(last.kind, 1);
    assert.deepEqual(last.status, { code: 0 });
    assert.equal(last.attributes.length, 61);
    assert.deepEqual(last.attributes.slice(0, 4), [
      { key: "s", value: { stringValue: "x".repeat(1024) } },
      { key: "b", value: { boolValue: true } },
      { key: "i", value: { intValue: "5" } },
      { key: "d", value: { doubleValue: 0.5 } },
    ]);
    assert.match(output, /Left out a span file of otel-spans: not JSON/);
    assert.match(output, /Left out a span file of otel-spans: too large/);
    assert.match(output, /Left out 8 uploaded spans/);
  });

  test("caps the uploaded spans of a run", async () => {
    const { uploaded, output } = await collect({
      spans: {
        "otel-spans-2-a/spans.json": Array.from({ length: 2100 }, (_, index) =>
          mine("a", {
            spanId: (index + 1).toString(16).padStart(16, "0"),
            // One chain, as deep as the limit.
            parentSpanId: index ? index.toString(16).padStart(16, "0") : root,
            attributes: [],
          }),
        ),
      },
    });
    assert.equal(uploaded.length, 2000);
    assert.equal(
      uploaded.at(-1).parentSpanId,
      (1999).toString(16).padStart(16, "0"),
    );
    assert.match(output, /Left out 100 uploaded spans/);
  });

  test("exports to an https collector alone, and never prints its credential", async () => {
    const { file } = await collect();
    const folder = mkdtempSync(join(scratch, "collector-"));
    execFileSync(
      "openssl",
      [
        ..."req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj /CN=localhost -addext subjectAltName=DNS:localhost".split(
          " ",
        ),
        "-keyout",
        join(folder, "key.pem"),
        "-out",
        join(folder, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    const received = [];
    let answer = [200, "{}", {}];
    const port = await listen(
      createSecureServer(
        {
          key: readFileSync(join(folder, "key.pem")),
          cert: readFileSync(join(folder, "cert.pem")),
        },
        (request, response) => {
          let body = "";
          request.on("data", (data) => {
            body += data;
          });
          request.on("end", () => {
            received.push({ url: request.url, headers: request.headers, body });
            const [code, text, headers] = answer;
            response.writeHead(code, headers);
            response.end(text);
          });
        },
      ),
    );
    const send = async (env) => {
      const result = await observe(["export", file], {
        NODE_EXTRA_CA_CERTS: join(folder, "cert.pem"),
        OTEL_EXPORTER_OTLP_ENDPOINT: `https://localhost:${port}/v1/traces`,
        OTEL_EXPORTER_OTLP_HEADERS: "",
        ...env,
      });
      assert.equal(result.status, 0, result.output);
      assert.doesNotMatch(result.output, /hunter2/);
      return result.output;
    };
    const headers =
      "authorization=Bearer%20hunter2%2C%3D , X-Scope = team ,content-type=text/plain";
    assert.match(
      await send({ OTEL_EXPORTER_OTLP_HEADERS: headers }),
      /Exported the trace/,
    );
    assert.equal(received.length, 1);
    assert.equal(received[0].url, "/v1/traces");
    assert.equal(received[0].headers.authorization, "Bearer hunter2,=");
    assert.equal(received[0].headers["x-scope"], "team");
    assert.equal(received[0].headers["content-type"], "application/json");
    assert.deepEqual(
      JSON.parse(received[0].body),
      JSON.parse(readFileSync(file, "utf8")),
    );

    answer = [200, '{"partialSuccess":{"rejectedSpans":"3"}}', {}];
    assert.match(await send({}), /::warning::The collector refused 3 spans/);
    answer = [404, "", {}];
    assert.match(await send({}), /::warning::.*HTTP 404.*full traces URL/);
    // A redirect would take the credential elsewhere.
    answer = [307, "", { location: `https://localhost:${port}/elsewhere` }];
    const before = received.length;
    assert.match(
      await send({ OTEL_EXPORTER_OTLP_HEADERS: headers }),
      /::warning::.*The collector did not answer/,
    );
    assert.equal(received.length, before + 1);

    const down = createServer();
    const closed = await listen(down);
    await new Promise((resolve) => down.close(resolve));
    for (const [env, message] of [
      [
        {
          OTEL_EXPORTER_OTLP_ENDPOINT: `https://localhost:${closed}/v1/traces`,
        },
        /did not answer: ECONNREFUSED/,
      ],
      [
        { OTEL_EXPORTER_OTLP_ENDPOINT: `http://localhost:${port}/` },
        /is not an https:\/\/ URL/,
      ],
      [
        { OTEL_EXPORTER_OTLP_ENDPOINT: "collector" },
        /is not an https:\/\/ URL/,
      ],
      [{ OTEL_EXPORTER_OTLP_ENDPOINT: "" }, /nothing is exported/],
      [{ OTEL_EXPORTER_OTLP_HEADERS: "Bearer hunter2" }, /is not a list of/],
      [{ OTEL_EXPORTER_OTLP_HEADERS: "a=hunter2%0D%0Ab" }, /is not a list of/],
      [{ OTEL_EXPORTER_OTLP_HEADERS: "a=hunter2%zz" }, /is not a list of/],
    ]) {
      const count = received.length;
      assert.match(await send(env), message);
      assert.equal(received.length, count);
    }
    assert.ok(
      requests.every(
        ([, authorization]) => authorization === "Bearer gh-token",
      ),
    );
  });
});
