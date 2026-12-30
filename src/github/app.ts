import { DependencyFailure } from "../failures.ts";
import type { Registration } from "../registrations.ts";
import type {
  AbandonDispatchInputs,
  PromoteDispatchInputs,
  TemplateUpdateDispatchInputs,
} from "../types.ts";
import type { CheckRunPayload } from "./release-check.ts";
import { positiveInteger } from "./responses.ts";
import { readSecret, type Secret } from "./secrets.ts";

const githubApi = "https://api.github.com";
const githubApiVersion = "2026-03-10";
const signingAlgorithm = "RSASSA-PKCS1-v1_5";

export interface GitHubAppEnv {
  GITHUB_APP_ID: Secret;
  GITHUB_APP_PRIVATE_KEY: Secret;
}

export interface RepositoryMetadata {
  fullName: string;
  defaultBranch: string;
}

export interface PreparedDispatch {
  token: string;
  fullName: string;
  defaultBranch: string;
}

export type DispatchOutcome =
  | { outcome: "dispatched"; runId: number; runUrl: string }
  | { outcome: "failed"; error: string; status?: number }
  | { outcome: "unconfirmed"; error: string };

export interface WorkflowRunStatus {
  status: string;
  conclusion: string | null;
  htmlUrl: string | null;
}

export type CheckRunOutcome =
  | { outcome: "created"; checkRunId: number; fullName: string }
  | { outcome: "unregistered" }
  | { outcome: "refused"; error: string };

export class GitHubRateLimit extends DependencyFailure {
  readonly retryAfterSeconds: number;
  readonly retryAfterPresent: boolean;

  constructor(retryAfterSeconds: number, retryAfterPresent: boolean) {
    super("GitHub rate limited the request");
    this.retryAfterSeconds = retryAfterSeconds;
    this.retryAfterPresent = retryAfterPresent;
  }
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function der(tag: number, value: Uint8Array): Uint8Array<ArrayBuffer> {
  const length = [];
  for (let n = value.length; n > 0; n >>>= 8) length.unshift(n & 0xff);
  const lengthBytes =
    value.length < 128 ? [value.length] : [0x80 | length.length, ...length];
  return new Uint8Array([tag, ...lengthBytes, ...value]);
}

function privateKeyBytes(pem: string): Uint8Array<ArrayBuffer> {
  const match = pem
    .trim()
    .match(
      /^-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----\s+([A-Za-z0-9+/=\s]+)-----END \1-----$/,
    );
  if (!match) throw new DependencyFailure("Invalid GitHub App private key");
  const key = Uint8Array.from(atob(match[2]), (character) =>
    character.charCodeAt(0),
  );
  if (match[1] === "PRIVATE KEY") return key;

  // GitHub issues PKCS#1 keys. Web Crypto imports PKCS#8 PrivateKeyInfo.
  const rsaEncryption = [
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01,
    0x01, 0x05, 0x00,
  ];
  return der(
    0x30,
    new Uint8Array([0x02, 0x01, 0x00, ...rsaEncryption, ...der(0x04, key)]),
  );
}

async function signAppJwt(env: GitHubAppEnv): Promise<string> {
  const [appId, pem] = await Promise.all([
    readSecret(env.GITHUB_APP_ID),
    readSecret(env.GITHUB_APP_PRIVATE_KEY),
  ]);
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    privateKeyBytes(pem),
    { name: signingAlgorithm, hash: "SHA-256" },
    false,
    ["sign"],
  );

  const encoder = new TextEncoder();
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(
    encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })),
  );
  const claims = base64Url(
    encoder.encode(
      JSON.stringify({ iss: appId, iat: now - 60, exp: now + 540 }),
    ),
  );
  const jwt = `${header}.${claims}`;
  const signature = await crypto.subtle.sign(
    signingAlgorithm,
    privateKey,
    encoder.encode(jwt),
  );
  return `${jwt}.${base64Url(new Uint8Array(signature))}`;
}

async function checkRateLimit(response: Response): Promise<void> {
  if (response.status !== 429 && response.status !== 403) return;
  const retryAfter = response.headers.get("retry-after");
  const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
  if (response.status === 403 && retryAfter === null && !exhausted) {
    const body = await response
      .clone()
      .json<{ message?: unknown }>()
      .catch(() => null);
    if (typeof body?.message !== "string" || !/rate limit/i.test(body.message))
      return;
  }

  const now = Date.now() / 1000;
  if (retryAfter !== null) {
    const seconds = /^\d+$/.test(retryAfter)
      ? Number(retryAfter)
      : Date.parse(retryAfter) / 1000 - now;
    if (Number.isFinite(seconds)) {
      throw new GitHubRateLimit(Math.max(1, Math.ceil(seconds)), true);
    }
  }
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  throw new GitHubRateLimit(
    exhausted && reset > 0 ? Math.max(1, Math.ceil(reset - now)) : 60,
    false,
  );
}

async function refusalMessage(response: Response): Promise<string> {
  const body = await response.json<{ message?: unknown }>().catch(() => null);
  const detail =
    typeof body?.message === "string"
      ? body.message.replace(/\s+/g, " ").trim().slice(0, 300)
      : "";
  return detail
    ? `HTTP ${response.status}: ${detail}`
    : `HTTP ${response.status}`;
}

const repositoryPath = (name: string) =>
  `/repos/${name.split("/").map(encodeURIComponent).join("/")}`;

const repositoryUrl = (name: string) =>
  `https://github.com/${name.split("/").map(encodeURIComponent).join("/")}`;

interface CallOptions {
  method?: "GET" | "POST";
  body?: object;
  signal?: AbortSignal;
  checkRateLimits?: boolean;
}

export function createGitHubApp(
  env: GitHubAppEnv,
  request: typeof fetch = (...args) => globalThis.fetch(...args),
) {
  async function call(
    path: string,
    token: string,
    { method = "GET", body, signal, checkRateLimits = false }: CallOptions = {},
  ): Promise<Response> {
    const response = await request(`${githubApi}${path}`, {
      method,
      signal,
      redirect: "manual",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "intentional-release",
        "x-github-api-version": githubApiVersion,
      },
      body: body && JSON.stringify(body),
    });
    if (checkRateLimits) await checkRateLimit(response);
    return response;
  }

  async function getInstallationToken(
    registration: Registration,
    permissions: { metadata: "read"; actions?: "write"; checks?: "write" } = {
      metadata: "read",
    },
    options: Pick<CallOptions, "signal" | "checkRateLimits"> = {},
  ): Promise<string> {
    const jwt = await signAppJwt(env);
    const response = await call(
      `/app/installations/${registration.installationId}/access_tokens`,
      jwt,
      {
        ...options,
        method: "POST",
        body: {
          repository_ids: [registration.repositoryId],
          permissions,
        },
      },
    );
    if (!response.ok) {
      throw new DependencyFailure(
        `GitHub installation token returned HTTP ${response.status}`,
      );
    }
    const { token } = await response.json<{ token?: unknown }>();
    if (typeof token !== "string" || !token) {
      throw new DependencyFailure("GitHub returned no installation token");
    }
    return token;
  }

  async function getRepositoryMetadata(
    registration: Registration,
    token: string,
    options: Pick<CallOptions, "signal" | "checkRateLimits"> = {},
  ): Promise<RepositoryMetadata | undefined> {
    const response = await call(
      `/repositories/${registration.repositoryId}`,
      token,
      options,
    );
    if (!response.ok) {
      throw new DependencyFailure(
        `GitHub repository metadata returned HTTP ${response.status}`,
      );
    }
    const repository = await response.json<{
      id?: number;
      owner?: { id?: number };
      full_name?: string;
      default_branch?: string;
    }>();
    if (
      !repository ||
      typeof repository.full_name !== "string" ||
      !repository.full_name ||
      typeof repository.default_branch !== "string" ||
      !repository.default_branch
    ) {
      throw new DependencyFailure("GitHub repository metadata is incomplete");
    }
    if (
      repository.id !== registration.repositoryId ||
      repository.owner?.id !== registration.repositoryOwnerId
    ) {
      return undefined;
    }
    return {
      fullName: repository.full_name,
      defaultBranch: repository.default_branch,
    };
  }

  return {
    async getRepository(
      registration: Registration,
      signal?: AbortSignal,
    ): Promise<RepositoryMetadata | undefined> {
      const token = await getInstallationToken(
        registration,
        { metadata: "read" },
        { signal },
      );
      return getRepositoryMetadata(registration, token, { signal });
    },

    async hasWriteAccess(
      registration: Registration,
      sender: { login: string; id: number },
    ): Promise<boolean> {
      const token = await getInstallationToken(registration, {
        metadata: "read",
      });
      const repository = await getRepositoryMetadata(registration, token);
      if (!repository) return false;

      const response = await call(
        `${repositoryPath(repository.fullName)}/collaborators/${encodeURIComponent(sender.login)}/permission`,
        token,
      );
      if (response.status === 404) return false;
      if (!response.ok) {
        throw new DependencyFailure(
          `GitHub collaborator permission returned HTTP ${response.status}`,
        );
      }
      const { permission, user } = await response.json<{
        permission?: string;
        user?: { id?: number };
      }>();
      return (
        user?.id === sender.id &&
        (permission === "write" || permission === "admin")
      );
    },

    async prepareDispatch(
      registration: Registration,
      signal: AbortSignal,
    ): Promise<PreparedDispatch | undefined> {
      const options = { signal, checkRateLimits: true } as const;
      const token = await getInstallationToken(
        registration,
        { metadata: "read", actions: "write" },
        options,
      );
      const repository = await getRepositoryMetadata(
        registration,
        token,
        options,
      );
      if (!repository) return undefined;
      signal.throwIfAborted();
      return { token, ...repository };
    },

    async sendWorkflowDispatch({
      token,
      fullName,
      workflow,
      ref,
      inputs,
      signal,
    }: {
      token: string;
      fullName: string;
      workflow: "promote.yml" | "abandon.yml" | "update-template.yml";
      ref: string;
      inputs:
        | PromoteDispatchInputs
        | AbandonDispatchInputs
        | TemplateUpdateDispatchInputs;
      signal: AbortSignal;
    }): Promise<DispatchOutcome> {
      let response: Response;
      try {
        response = await call(
          `${repositoryPath(fullName)}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
          token,
          {
            method: "POST",
            signal,
            checkRateLimits: true,
            body: { ref, inputs, return_run_details: true },
          },
        );
      } catch (error) {
        if (error instanceof GitHubRateLimit) throw error;
        const timedOut =
          error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError");
        return {
          outcome: "unconfirmed",
          error: timedOut
            ? "Timed out waiting for GitHub to confirm the workflow dispatch"
            : "Network error while sending workflow dispatch",
        };
      }

      if (response.ok) {
        const result = await response
          .json<{ workflow_run_id?: unknown; html_url?: unknown }>()
          .catch(() => undefined);
        if (positiveInteger(result?.workflow_run_id)) {
          const runUrl =
            typeof result.html_url === "string" &&
            result.html_url.startsWith("https://")
              ? result.html_url
              : `${repositoryUrl(fullName)}/actions/runs/${result.workflow_run_id}`;
          return {
            outcome: "dispatched",
            runId: result.workflow_run_id,
            runUrl,
          };
        }
        return {
          outcome: "unconfirmed",
          error:
            result === undefined
              ? "GitHub returned an unreadable dispatch confirmation"
              : "GitHub did not return a workflow run ID",
        };
      }

      if (response.status >= 400 && response.status < 500) {
        return {
          outcome: "failed",
          error: await refusalMessage(response),
          status: response.status,
        };
      }

      return {
        outcome: "unconfirmed",
        error: `GitHub returned HTTP ${response.status}`,
      };
    },

    async getWorkflowRun(
      registration: Registration,
      runId: number,
      signal: AbortSignal,
    ): Promise<WorkflowRunStatus | undefined> {
      const options = { signal, checkRateLimits: true } as const;
      const token = await getInstallationToken(
        registration,
        { metadata: "read", actions: "write" },
        options,
      );
      const repository = await getRepositoryMetadata(
        registration,
        token,
        options,
      );
      if (!repository) return undefined;
      const response = await call(
        `${repositoryPath(repository.fullName)}/actions/runs/${runId}`,
        token,
        options,
      );
      if (response.status === 404) return undefined;
      if (!response.ok) {
        throw new DependencyFailure(
          `GitHub workflow run lookup returned HTTP ${response.status}`,
        );
      }
      const data = await response.json<{
        status?: unknown;
        conclusion?: unknown;
        html_url?: unknown;
      }>();
      if (typeof data?.status !== "string") {
        throw new DependencyFailure("GitHub workflow run status is missing");
      }
      return {
        status: data.status,
        conclusion:
          typeof data.conclusion === "string" ? data.conclusion : null,
        htmlUrl: typeof data.html_url === "string" ? data.html_url : null,
      };
    },

    async createCheckRun(
      registration: Registration,
      buildPayload: (fullName: string) => CheckRunPayload,
      signal: AbortSignal,
    ): Promise<CheckRunOutcome> {
      const options = { signal, checkRateLimits: true } as const;
      const token = await getInstallationToken(
        registration,
        { metadata: "read", checks: "write" },
        options,
      );
      const repository = await getRepositoryMetadata(
        registration,
        token,
        options,
      );
      if (!repository) return { outcome: "unregistered" };
      signal.throwIfAborted();

      const response = await call(
        `${repositoryPath(repository.fullName)}/check-runs`,
        token,
        {
          method: "POST",
          signal,
          checkRateLimits: true,
          body: buildPayload(repository.fullName),
        },
      );
      if (response.ok) {
        const check = await response.json<{ id?: unknown }>().catch(() => null);
        if (!positiveInteger(check?.id)) {
          throw new DependencyFailure("GitHub returned no release check ID");
        }
        return {
          outcome: "created",
          checkRunId: check.id,
          fullName: repository.fullName,
        };
      }
      if (
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408
      ) {
        return {
          outcome: "refused",
          error: await refusalMessage(response),
        };
      }
      throw new DependencyFailure(
        `GitHub check run creation returned HTTP ${response.status}`,
      );
    },
  };
}
