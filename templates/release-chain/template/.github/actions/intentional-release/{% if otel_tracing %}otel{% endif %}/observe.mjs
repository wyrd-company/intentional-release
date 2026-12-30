// Traces a completed run of release.yml, promote.yml or abandon.yml, for
// otel-trace.yml. It fails no job: a problem is a warning, and nothing is
// exported.
//
//   observe.mjs collect CONTEXT_FOLDER SPANS_FOLDER PAYLOAD
//     Checks what the run says it released against the run itself, reads its
//     jobs from GitHub, adds the spans its recipes uploaded, and writes one
//     OTLP/HTTP JSON payload. Sets the step output payload when it did.
//   observe.mjs export PAYLOAD
//     Sends the payload to OTEL_EXPORTER_OTLP_ENDPOINT, with the headers in
//     OTEL_EXPORTER_OTLP_HEADERS. Only this command reads the headers.

import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

// What a run's recipes may add. Their code writes the uploaded files, so they
// are read as data that can hold anything.
export const LIMITS = {
  files: 100,
  fileBytes: 1024 * 1024,
  spans: 2000,
  attributes: 64,
  key: 256,
  name: 256,
  value: 1024,
};
const TIMEOUT_MS = 10_000;

const ROOT_SPANS = {
  Release: "release.run",
  "Promote release": "promote.run",
  "Abandon release": "abandon.run",
};

const warn = (message) =>
  console.log(
    `::warning::${String(message).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`,
  );

// The IDs context.sh works out in the run, and the approval service too.
const hashId = (length, text) => {
  const id = createHash("sha256").update(text).digest("hex").slice(0, length);
  return /[1-9a-f]/.test(id) ? id : `${id.slice(0, -1)}1`;
};
export const traceIdOf = ({ repository_id, commit, release }) =>
  hashId(
    32,
    `intentional-release:trace:v1:${repository_id}:${commit}:${release}`,
  );
const spanIds = (repositoryId, run) => {
  const of = (kind, ...rest) =>
    hashId(
      16,
      [
        `intentional-release:span:${kind}:v1`,
        repositoryId,
        run.id,
        run.run_attempt,
        ...rest,
      ].join(":"),
    );
  return {
    root: of("run"),
    job: (name) => of("job", name),
    step: (job, number) => of("step", job, number),
  };
};

const attribute = (key, value) => ({
  key,
  value: Number.isSafeInteger(value)
    ? { intValue: String(value) }
    : { stringValue: String(value) },
});
const attributes = (values) =>
  Object.entries(values)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => attribute(key, value));
const failed = new Set(["failure", "timed_out", "startup_failure"]);
const status = (conclusion) => ({
  code: conclusion === "success" ? 1 : failed.has(conclusion) ? 2 : 0,
});
const nanos = (time) => String(BigInt(Date.parse(time)) * 1_000_000n);

// GitHub gives whole seconds, and can end a skipped job before it starts.
const span = (traceId, id, parent, name, start, end, conclusion, values) => ({
  traceId,
  spanId: id,
  ...(parent && { parentSpanId: parent }),
  name,
  kind: 1,
  startTimeUnixNano: nanos(start),
  endTimeUnixNano: nanos(Date.parse(end) < Date.parse(start) ? start : end),
  attributes: attributes({
    ...values,
    "github.conclusion": conclusion,
    "error.type": failed.has(conclusion) ? conclusion : undefined,
  }),
  status: status(conclusion),
});

// The run, its jobs and their steps, as GitHub reports them.
export const runSpans = ({ context, repository, run, jobs }) => {
  const traceId = traceIdOf(context);
  const ids = spanIds(context.repository_id, run);
  const started = run.run_started_at ?? run.created_at;
  const ended = run.updated_at ?? started;
  const spans = [
    span(
      traceId,
      ids.root,
      undefined,
      ROOT_SPANS[run.name],
      started,
      ended,
      run.conclusion,
      {
        "repository.id": String(context.repository_id),
        "repository.full_name": repository.full_name,
        "release.tag": context.release,
        "release.commit": context.commit,
        "github.workflow": run.name,
        "github.run_id": String(run.id),
        "github.run_attempt": run.run_attempt,
        "github.run_url": run.html_url,
      },
    ),
  ];
  const seen = new Set();
  for (const job of jobs) {
    if (!job.started_at) continue;
    // Two jobs of a hook's workflow can share a name.
    const name = seen.has(job.name) ? `${job.name}:${job.id}` : job.name;
    seen.add(job.name);
    const id = ids.job(name);
    spans.push(
      span(
        traceId,
        id,
        ids.root,
        job.name,
        job.started_at,
        job.completed_at ?? ended,
        job.conclusion,
        {
          "github.job_id": String(job.id),
          "github.job_url": job.html_url,
          "github.runner_labels": job.labels?.join(","),
        },
      ),
    );
    for (const step of job.steps ?? []) {
      if (!step.started_at || step.conclusion === "skipped") continue;
      spans.push(
        span(
          traceId,
          ids.step(name, step.number),
          id,
          step.name,
          step.started_at,
          step.completed_at ?? job.completed_at ?? ended,
          step.conclusion,
          {
            "github.step_number": step.number,
          },
        ),
      );
    }
  }
  return { traceId, root: ids.root, spans };
};

const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);
const id = (value) =>
  typeof value === "string" &&
  /^[0-9a-f]{16}$/i.test(value) &&
  /[1-9a-f]/i.test(value)
    ? value.toLowerCase()
    : undefined;
const time = (value) =>
  (typeof value === "string" && /^\d{1,20}$/.test(value)) ||
  (Number.isSafeInteger(value) && value >= 0)
    ? BigInt(value)
    : undefined;
const text = (value, limit) =>
  typeof value === "string" ? value.slice(0, limit) : undefined;

// An attribute with a plain value. Lists and maps are left out.
const cleanAttribute = (item) => {
  const key = object(item) ? text(item.key, LIMITS.key) : undefined;
  if (!key || !object(item.value)) return [];
  const { stringValue, boolValue, intValue, doubleValue } = item.value;
  if (typeof stringValue === "string")
    return [{ key, value: { stringValue: text(stringValue, LIMITS.value) } }];
  if (typeof boolValue === "boolean") return [{ key, value: { boolValue } }];
  if (/^-?\d{1,19}$/.test(String(intValue ?? "")))
    return [{ key, value: { intValue: String(intValue) } }];
  if (Number.isFinite(doubleValue)) return [{ key, value: { doubleValue } }];
  return [];
};

// An uploaded span with only the fields below, each checked, or nothing when
// it is no span. The trace is always the run's.
const cleanSpan = (value, traceId) => {
  if (!object(value)) return undefined;
  const spanId = id(value.spanId);
  const name = text(value.name, LIMITS.name);
  const start = time(value.startTimeUnixNano);
  const end = time(value.endTimeUnixNano);
  if (
    !spanId ||
    !name ||
    start === undefined ||
    end === undefined ||
    end < start
  )
    return undefined;
  const code = object(value.status) ? value.status.code : undefined;
  return {
    traceId,
    spanId,
    parentSpanId: id(value.parentSpanId),
    name,
    kind: [1, 2, 3, 4, 5].includes(value.kind) ? value.kind : 1,
    startTimeUnixNano: String(start),
    endTimeUnixNano: String(end),
    attributes: list(value.attributes)
      .slice(0, LIMITS.attributes)
      .flatMap(cleanAttribute),
    status: { code: [1, 2].includes(code) ? code : 0 },
  };
};

// The spans in the files a run's recipes uploaded, as [source, document],
// placed in the run's tree. A parent the tree does not hold, such as the
// run's span in an earlier attempt, becomes the run's span in this one.
export const uploadedSpans = (documents, { traceId, root, spans }) => {
  const taken = new Set(spans.map(({ spanId }) => spanId));
  const kept = new Map();
  let dropped = 0;
  for (const [source, document] of documents) {
    for (const value of list(object(document) && document.resourceSpans)
      .flatMap((item) => list(object(item) && item.scopeSpans))
      .flatMap((item) => list(object(item) && item.spans))) {
      const clean = cleanSpan(value, traceId);
      if (
        !clean ||
        taken.has(clean.spanId) ||
        kept.has(clean.spanId) ||
        kept.size >= LIMITS.spans
      ) {
        dropped += 1;
        continue;
      }
      kept.set(clean.spanId, { source, span: clean });
    }
  }
  // First the spans whose parent is in no upload, so that the spans under them
  // keep their place whatever order they came in.
  for (const { span: item } of kept.values()) {
    if (!taken.has(item.parentSpanId) && !kept.has(item.parentSpanId))
      item.parentSpanId = root;
  }
  // What still reaches no run hangs from spans that name each other in a ring.
  // One span of the ring, the same in any order, moves under the run.
  const placed = new Set(taken);
  for (const start of kept.keys()) {
    const walked = new Set();
    let at = start;
    while (!placed.has(at) && !walked.has(at)) {
      walked.add(at);
      at = kept.get(at).span.parentSpanId;
    }
    if (!placed.has(at)) {
      const path = [...walked];
      const [first] = path.slice(path.indexOf(at)).sort();
      kept.get(first).span.parentSpanId = root;
    }
    for (const id of walked) placed.add(id);
  }
  return { kept: [...kept.values()], dropped };
};

export const payloadOf = (spans, uploaded) => {
  const scopes = new Map([["release-chain", spans]]);
  for (const { source, span: item } of uploaded) {
    if (!scopes.has(source)) scopes.set(source, []);
    scopes.get(source).push(item);
  }
  return {
    resourceSpans: [
      {
        resource: {
          attributes: attributes({ "service.name": "release-chain" }),
        },
        scopeSpans: [...scopes].map(([name, items]) => ({
          scope: { name },
          spans: items,
        })),
      },
    ],
  };
};

const github = async (path) => {
  const response = await fetch(
    `${process.env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${process.env.GITHUB_REPOSITORY}/${path}`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${process.env.GH_TOKEN}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  if (!response.ok)
    throw new Error(`GitHub answered HTTP ${response.status} for ${path}.`);
  return response.json();
};

// The commit a version tag names, through its annotated tag.
const tagCommit = async (tag) => {
  const path = tag.split("/").map(encodeURIComponent).join("/");
  let { object: target } = await github(`git/ref/tags/${path}`);
  for (let depth = 0; target.type === "tag" && depth < 5; depth += 1)
    ({ object: target } = await github(`git/tags/${target.sha}`));
  return target.type === "commit" ? target.sha : undefined;
};

// Why the context is not that of the run that uploaded it, if it is not. The
// run's own tag and commit come from GitHub, so a context cannot put a run's
// spans in another release's trace.
const contextProblem = async (context, { repository, workflow_run: run }) => {
  if (
    !object(context) ||
    !["repository_id", "run_id", "release", "commit"].every(
      (key) => typeof context[key] === "string" && context[key] !== "",
    )
  )
    return "is incomplete";
  if (context.repository_id !== String(repository.id))
    return "names another repository";
  if (context.run_id !== String(run.id)) return "names another run";
  if (run.name === "Abandon release") {
    // This run is on the default branch, whatever release it abandons.
    if (run.head_branch !== repository.default_branch)
      return `is from ${run.head_branch}, not the default branch`;
    if ((await tagCommit(context.release)) !== context.commit)
      return "names a tag that is not at its commit";
    return undefined;
  }
  if (context.release !== run.head_branch || context.commit !== run.head_sha)
    return "names another tag or commit than the run's";
  return undefined;
};

const allJobs = async (run) => {
  const jobs = [];
  for (let page = 1; ; page += 1) {
    const { total_count: total, jobs: found } = await github(
      `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`,
    );
    jobs.push(...found);
    if (found.length === 0 || jobs.length >= total) return jobs;
  }
};

const ARTIFACT_FOLDER = /^otel-spans-(\d+)-/;

const uploadedDocuments = (folder, attempt) => {
  if (!existsSync(folder)) return [];
  // The downloader gives each of several artifacts a folder of its name. It
  // puts the files of a lone one straight here, under names the recipe chose,
  // which say nothing about the attempt.
  const entries = readdirSync(folder, { withFileTypes: true });
  const several =
    entries.length > 1 &&
    entries.every(
      (entry) => entry.isDirectory() && ARTIFACT_FOLDER.test(entry.name),
    );
  const files = readdirSync(folder, { recursive: true, withFileTypes: true })
    // Neither links nor other special files.
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  if (files.length > LIMITS.files)
    warn(
      `Only the first ${LIMITS.files} of ${files.length} uploaded span files are read.`,
    );
  return files.slice(0, LIMITS.files).flatMap((file) => {
    const source = several
      ? relative(folder, file).split(sep)[0]
      : "otel-spans";
    // The download asks for this attempt's artifacts only.
    if (several && ARTIFACT_FOLDER.exec(source)[1] !== String(attempt)) {
      warn(`Left out a span file of ${source}, which is from another attempt.`);
      return [];
    }
    try {
      if (statSync(file).size > LIMITS.fileBytes) throw new Error("too large");
      return [
        [source.slice(0, LIMITS.name), JSON.parse(readFileSync(file, "utf8"))],
      ];
    } catch (error) {
      warn(
        `Left out a span file of ${source}: ${error instanceof SyntaxError ? "not JSON" : error.message}.`,
      );
      return [];
    }
  });
};

const collect = async (contextFolder, spansFolder, output) => {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const run = event.workflow_run;
  const file = join(contextFolder, "otel-trace-context.json");
  if (!ROOT_SPANS[run.name] || !existsSync(file)) {
    console.log(
      `The run ${run.html_url} saved no trace context, so there is nothing to trace. A run that claims no release saves none.`,
    );
    return;
  }
  const context = JSON.parse(readFileSync(file, "utf8"));
  const problem = await contextProblem(context, event);
  if (problem) {
    warn(
      `The trace context of ${run.html_url} ${problem}, so it is not traced.`,
    );
    return;
  }
  const tree = runSpans({
    context,
    repository: event.repository,
    run,
    jobs: await allJobs(run),
  });
  const { kept, dropped } = uploadedSpans(
    uploadedDocuments(spansFolder, run.run_attempt),
    tree,
  );
  if (dropped > 0)
    warn(
      `Left out ${dropped} uploaded spans that are malformed, repeated or past the limit of ${LIMITS.spans}.`,
    );
  writeFileSync(output, JSON.stringify(payloadOf(tree.spans, kept)));
  appendFileSync(process.env.GITHUB_OUTPUT, `payload=${output}\n`);
  console.log(
    `Trace ${tree.traceId}: ${tree.spans.length} spans of the run and ${kept.length} of its recipes.`,
  );
};

// name=value pairs separated by commas, each value percent-encoded, as
// OpenTelemetry defines the variable. An error never repeats the value.
export const parseHeaders = (value) => {
  const headers = {};
  for (const pair of (value ?? "").split(",")) {
    if (pair.trim() === "") continue;
    const at = pair.indexOf("=");
    const name = pair.slice(0, at).trim();
    let decoded;
    try {
      decoded = decodeURIComponent(pair.slice(at + 1).trim());
    } catch {}
    if (
      at < 1 ||
      !/^[\w!#$%&'*+.^`|~-]+$/.test(name) ||
      decoded === undefined ||
      /[^\t\x20-\x7e]/.test(decoded)
    )
      throw new Error(
        "OTEL_EXPORTER_OTLP_HEADERS is not a list of name=value pairs separated by commas, with each value percent-encoded.",
      );
    headers[name.toLowerCase()] = decoded;
  }
  return headers;
};

const send = async (payload) => {
  const endpoint = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "").trim();
  if (!endpoint) {
    console.log(
      "OTEL_EXPORTER_OTLP_ENDPOINT is not set, so nothing is exported.",
    );
    return;
  }
  if (!URL.canParse(endpoint) || new URL(endpoint).protocol !== "https:")
    throw new Error("OTEL_EXPORTER_OTLP_ENDPOINT is not an https:// URL.");
  const headers = parseHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS);
  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: readFileSync(payload),
      // The headers can hold a credential, which goes to this address alone.
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(
      `The collector did not answer: ${error.cause?.code ?? error.name}.`,
    );
  }
  if (!response.ok)
    throw new Error(
      `The collector answered HTTP ${response.status}. OTEL_EXPORTER_OTLP_ENDPOINT must be its full traces URL, which often ends in /v1/traces.`,
    );
  const body = await response.json().catch(() => undefined);
  const rejected = Number(body?.partialSuccess?.rejectedSpans ?? 0);
  if (rejected > 0) warn(`The collector refused ${rejected} spans.`);
  console.log("Exported the trace.");
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [command, ...paths] = process.argv.slice(2);
  try {
    if (command === "collect") await collect(...paths);
    else if (command === "export") await send(...paths);
    else
      throw new Error(
        "Usage: observe.mjs collect CONTEXT SPANS PAYLOAD | observe.mjs export PAYLOAD",
      );
  } catch (error) {
    warn(
      `The release is not affected, but this run has no trace. ${error.message}`,
    );
  }
}
