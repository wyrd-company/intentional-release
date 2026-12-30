// Traces requests and alarms to an OpenTelemetry collector over OTLP/HTTP
// JSON, with Web APIs alone. Without OTEL_EXPORTER_OTLP_ENDPOINT there is no
// trace, and every call below does only the work it is given. An export runs
// after the response, for three seconds at most, and a collector that is down
// changes nothing but the log.

import { DependencyFailure, logDependencyFailure } from "./failures.ts";
import { readOptionalSecret } from "./github/secrets.ts";
import type { ApprovalServiceEnv } from "./types.ts";

const EXPORT_TIMEOUT_MS = 3_000;

export const SPAN_INTERNAL = 1;
export const SPAN_SERVER = 2;
export const SPAN_CLIENT = 3;
type SpanKind = typeof SPAN_INTERNAL | typeof SPAN_SERVER | typeof SPAN_CLIENT;

// The trace a span belongs to and the span it hangs from, if any.
export interface TraceContext {
  traceId: string;
  spanId?: string;
}

// The only attributes a span may carry: none can hold a token, a secret or
// release notes.
export type SpanAttributes = Partial<{
  "repository.id": number;
  "repository.full_name": string;
  "release.tag": string;
  "release.commit": string;
  "approval.state": string;
  "dispatch.state": string;
  "template.target_version": string;
  "template.session_state": string;
  "template.dispatch_state": string;
  "template.round": number;
  "http.response.status_code": number;
  "error.type": string;
}>;

type Env = Pick<
  ApprovalServiceEnv,
  "VERSION" | "OTEL_EXPORTER_OTLP_ENDPOINT" | "OTEL_EXPORTER_OTLP_HEADERS"
>;

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const randomId = (bytes: number) =>
  hex(crypto.getRandomValues(new Uint8Array(bytes)));

export function parseTraceparent(
  header: string | null | undefined,
): Required<TraceContext> | undefined {
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(
    header ?? "",
  );
  if (!match || /^0+$/.test(match[1]) || /^0+$/.test(match[2])) return;
  return { traceId: match[1], spanId: match[2] };
}

// The ID every workflow of the release works out too.
export async function releaseTraceId(
  repositoryId: number,
  commit: string,
  release: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      `intentional-release:trace:v1:${repositoryId}:${commit}:${release}`,
    ),
  );
  const id = hex(new Uint8Array(digest, 0, 16));
  return /^0+$/.test(id) ? `${id.slice(0, -1)}1` : id;
}

function errorType(error: unknown): string {
  if (error instanceof DependencyFailure) return "DependencyFailure";
  return error instanceof Error ? error.name : "unknown";
}

export class Span {
  readonly name: string;
  readonly kind: SpanKind;
  readonly start: number;
  readonly spanId = randomId(8);
  // Set when the span belongs to another trace, or hangs from another span,
  // than the one that started it.
  context?: TraceContext;
  // Set on a webhook's span once the delivery is one for an approval.
  concernsApproval = false;
  readonly #children: Span[] = [];
  readonly #links: Required<TraceContext>[] = [];
  readonly #attributes: SpanAttributes = {};
  #end?: number;
  #failed = false;

  constructor(name: string, kind: SpanKind, start = Date.now()) {
    this.name = name;
    this.kind = kind;
    this.start = start;
  }

  child(name: string, kind: SpanKind = SPAN_INTERNAL): Span {
    const span = new Span(name, kind);
    this.#children.push(span);
    return span;
  }

  set(attributes: SpanAttributes): void {
    Object.assign(this.#attributes, attributes);
  }

  link(context: Required<TraceContext>): void {
    this.#links.push(context);
  }

  fail(type: string): void {
    this.#failed = true;
    this.set({ "error.type": type });
  }

  end(at = Date.now()): void {
    this.#end ??= at;
  }

  // This span and those under it, as OTLP/HTTP JSON writes them.
  *otlp(inherited: TraceContext): Generator<object> {
    const { traceId, spanId: parentSpanId } = this.context ?? inherited;
    yield {
      traceId,
      spanId: this.spanId,
      ...(parentSpanId && { parentSpanId }),
      name: this.name,
      kind: this.kind,
      startTimeUnixNano: `${this.start}000000`,
      endTimeUnixNano: `${this.#end ?? Date.now()}000000`,
      attributes: otlpAttributes(this.#attributes),
      ...(this.#links.length > 0 && { links: this.#links }),
      status: { code: this.#failed ? 2 : 0 },
    };
    for (const child of this.#children) {
      yield* child.otlp({ traceId, spanId: this.spanId });
    }
  }
}

const otlpAttributes = (attributes: object) =>
  Object.entries(attributes).map(([key, value]) => ({
    key,
    value:
      typeof value === "number"
        ? { intValue: String(value) }
        : { stringValue: value },
  }));

// Runs work inside a span under the one given, and only runs it when there is
// none.
export async function traced<T>(
  parent: Span | undefined,
  name: string,
  work: (span?: Span) => T | Promise<T>,
  kind: SpanKind = SPAN_INTERNAL,
): Promise<T> {
  const span = parent?.child(name, kind);
  try {
    return await work(span);
  } catch (error) {
    span?.fail(errorType(error));
    throw error;
  } finally {
    span?.end();
  }
}

// A trace's first span, or nothing when tracing is off.
export function startSpan(
  env: Env,
  name: string,
  kind: SpanKind = SPAN_INTERNAL,
  start?: number,
): Span | undefined {
  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT) return;
  return new Span(name, kind, start);
}

// Sends a span and those under it once the caller has answered.
export function exportSpan(
  env: Env,
  context: { waitUntil(promise: Promise<unknown>): void },
  span: Span | undefined,
  request: typeof fetch = (...args) => globalThis.fetch(...args),
): void {
  if (!span) return;
  span.end();
  const spans = [...span.otlp({ traceId: randomId(16) })];
  context.waitUntil(send(env, spans, request));
}

// name=value pairs separated by commas, each value percent-encoded, as
// OpenTelemetry defines the variable.
function parseHeaders(value: string | undefined): Headers {
  const headers = new Headers();
  try {
    for (const pair of (value ?? "").split(",")) {
      if (!pair.trim()) continue;
      const at = pair.indexOf("=");
      headers.set(
        pair.slice(0, at).trim(),
        decodeURIComponent(pair.slice(at + 1).trim()),
      );
    }
  } catch {
    // The error would repeat the value.
    throw new DependencyFailure("The collector's headers are malformed");
  }
  headers.set("content-type", "application/json");
  return headers;
}

async function send(
  env: Env,
  spans: object[],
  request: typeof fetch,
): Promise<void> {
  try {
    const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() ?? "";
    if (!URL.canParse(endpoint) || new URL(endpoint).protocol !== "https:") {
      throw new DependencyFailure(
        "The collector's address is not an HTTPS URL",
      );
    }
    const version = env.VERSION?.tag || env.VERSION?.id;
    const response = await request(endpoint, {
      method: "POST",
      headers: parseHeaders(
        await readOptionalSecret(env.OTEL_EXPORTER_OTLP_HEADERS),
      ),
      body: JSON.stringify({
        resourceSpans: [
          {
            resource: {
              attributes: otlpAttributes({
                "service.name": "intentional-release",
                ...(version && { "service.version": version }),
              }),
            },
            scopeSpans: [{ scope: { name: "intentional-release" }, spans }],
          },
        ],
      }),
      // The headers can hold a credential, which goes to this address alone.
      redirect: "manual",
      signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok) {
      throw new DependencyFailure(
        `The collector returned HTTP ${response.status}`,
      );
    }
  } catch (error) {
    logDependencyFailure("Trace export failed", "trace export", error);
  }
}
