import { DependencyFailure } from "../failures.ts";
import type { DispatchDiagnostic } from "../saga/ports.ts";
import type { Registration } from "../state/repository-registrations.ts";
import { readSecret, type Secret } from "./secrets.ts";

const githubApi = "https://api.github.com";
const signingAlgorithm = "RSASSA-PKCS1-v1_5";

export interface GitHubAppEnv {
  GITHUB_APP_ID: Secret;
  GITHUB_APP_PRIVATE_KEY: Secret;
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

interface RepositoryMetadata {
  fullName: string;
  defaultBranch: string;
}

interface CallOptions {
  method?: "GET" | "POST" | "PATCH";
  body?: object;
  signal?: AbortSignal;
  apiVersion?: "2026-03-10";
  rateLimitRequest?: DispatchDiagnostic["request"];
}

export interface GitHubSagaRepository {
  fullName: string;
  request(
    path: string,
    options?: Pick<
      CallOptions,
      "method" | "body" | "signal" | "rateLimitRequest"
    >,
  ): Promise<Response>;
}

export class GitHubRateLimit extends DependencyFailure {
  readonly retryAfterSeconds: number;
  readonly diagnostic: DispatchDiagnostic;

  constructor(retryAfterSeconds: number, diagnostic: DispatchDiagnostic) {
    super("GitHub rate limited the request");
    this.retryAfterSeconds = retryAfterSeconds;
    this.diagnostic = diagnostic;
  }
}

export function dispatchDiagnostic(response?: Response): DispatchDiagnostic {
  const headers = response?.headers;
  const remaining = headers?.get("x-ratelimit-remaining");
  const resource = headers?.get("x-ratelimit-resource");
  const requestId = headers?.get("x-github-request-id");
  return {
    status: response?.status ?? null,
    retryAfterPresent: headers?.has("retry-after") ?? false,
    ...(remaining != null && { rateLimitRemaining: remaining }),
    ...(resource != null && { rateLimitResource: resource }),
    ...(requestId != null && { githubRequestId: requestId }),
  };
}

async function checkRateLimit(
  response: Response,
  request?: DispatchDiagnostic["request"],
): Promise<void> {
  if (response.status !== 429 && response.status !== 403) return;
  const retryAfter = response.headers.get("retry-after");
  const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
  const diagnostic = dispatchDiagnostic(response);
  if (request !== undefined) diagnostic.request = request;
  if (exhausted) diagnostic.rateLimit = "primary";
  else if (Number(diagnostic.rateLimitRemaining) > 0)
    diagnostic.rateLimit = "secondary";
  if (response.status === 403 && retryAfter === null && !exhausted) {
    // Secondary limits can use 403 without either rate-limit header.
    const body = await response
      .clone()
      .json<{ message?: unknown }>()
      .catch(() => null);
    if (typeof body?.message !== "string" || !/rate limit/i.test(body.message))
      return;
    if (/secondary rate limit/i.test(body.message))
      diagnostic.rateLimit = "secondary";
  }

  const now = Date.now() / 1000;
  if (retryAfter !== null) {
    const seconds = /^\d+$/.test(retryAfter)
      ? Number(retryAfter)
      : Date.parse(retryAfter) / 1000 - now;
    if (Number.isFinite(seconds)) {
      const roundedSeconds = Math.ceil(seconds);
      diagnostic.retryAfterSeconds = Math.max(0, roundedSeconds);
      throw new GitHubRateLimit(Math.max(1, roundedSeconds), diagnostic);
    }
  }
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  throw new GitHubRateLimit(
    exhausted && reset > 0 ? Math.max(1, Math.ceil(reset - now)) : 60,
    diagnostic,
  );
}

/** Reads the publish targets in one repository through its scoped App token. */
export interface GitHubPublishRepository {
  readRelease(tag: string): Promise<Response>;
  readTagRef(tag: string): Promise<Response>;
  readAnnotatedTag(sha: string): Promise<Response>;
}

const repositoryPath = (name: string) =>
  `/repos/${name.split("/").map(encodeURIComponent).join("/")}`;

export function createGitHubApp(
  env: GitHubAppEnv,
  request: typeof fetch = fetch,
) {
  async function call(
    path: string,
    token: string,
    {
      method = "GET",
      body,
      signal,
      apiVersion,
      rateLimitRequest,
    }: CallOptions = {},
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
        "x-github-api-version": apiVersion ?? "2022-11-28",
      },
      body: body && JSON.stringify(body),
    });
    if (apiVersion === "2026-03-10")
      await checkRateLimit(response, rateLimitRequest);
    return response;
  }

  async function getInstallationToken(
    registration: Registration,
    options: Pick<CallOptions, "signal" | "apiVersion"> = {},
    permissions: { metadata: "read"; actions?: "write"; checks?: "write" } = {
      metadata: "read",
    },
  ): Promise<string> {
    const jwt = await signAppJwt(env);
    const response = await call(
      `/app/installations/${registration.installationId}/access_tokens`,
      jwt,
      {
        ...options,
        method: "POST",
        rateLimitRequest: "token",
        body: {
          repository_ids: [registration.repositoryId],
          permissions,
        },
      },
    );
    if (!response.ok)
      throw new DependencyFailure(
        `GitHub installation token returned HTTP ${response.status}`,
      );
    const { token } = await response.json<{ token?: unknown }>();
    if (typeof token !== "string" || !token)
      throw new DependencyFailure("GitHub returned no installation token");
    return token;
  }

  async function getRepositoryMetadata(
    registration: Registration,
    token: string,
    options: Pick<CallOptions, "signal" | "apiVersion"> = {},
  ): Promise<RepositoryMetadata | undefined> {
    const response = await call(
      `/repositories/${registration.repositoryId}`,
      token,
      { ...options, rateLimitRequest: "repository" },
    );
    if (!response.ok)
      throw new DependencyFailure(
        `GitHub repository metadata returned HTTP ${response.status}`,
      );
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
    )
      return;
    return {
      fullName: repository.full_name,
      defaultBranch: repository.default_branch,
    };
  }

  return {
    async getSagaRepository(
      registration: Registration,
      permission: "actions" | "checks",
      signal: AbortSignal,
    ): Promise<GitHubSagaRepository | undefined> {
      const options = { signal, apiVersion: "2026-03-10" } as const;
      const token = await getInstallationToken(registration, options, {
        metadata: "read",
        [permission]: "write",
      });
      const repository = await getRepositoryMetadata(
        registration,
        token,
        options,
      );
      if (!repository) return;
      signal.throwIfAborted();
      const repo = repositoryPath(repository.fullName);
      return {
        fullName: repository.fullName,
        request: (path, callOptions) =>
          call(`${repo}${path}`, token, { ...options, ...callOptions }),
      };
    },
    async getRepository(
      registration: Registration,
    ): Promise<RepositoryMetadata | undefined> {
      return getRepositoryMetadata(
        registration,
        await getInstallationToken(registration),
      );
    },
    async getPublishRepository(
      registration: Registration,
      signal: AbortSignal,
    ): Promise<GitHubPublishRepository | undefined> {
      const token = await getInstallationToken(registration, { signal });
      const repository = await getRepositoryMetadata(registration, token, {
        signal,
      });
      if (!repository) return;

      const repo = repositoryPath(repository.fullName);
      return {
        readRelease: (tag) =>
          call(`${repo}/releases/tags/${encodeURIComponent(tag)}`, token, {
            signal,
          }),
        readTagRef: (tag) =>
          call(`${repo}/git/ref/tags/${encodeURIComponent(tag)}`, token, {
            signal,
          }),
        readAnnotatedTag: (sha) =>
          call(`${repo}/git/tags/${encodeURIComponent(sha)}`, token, {
            signal,
          }),
      };
    },
    async hasWriteAccess(
      registration: Registration,
      sender: { login: string; id: number },
    ): Promise<boolean> {
      const token = await getInstallationToken(registration);
      const repository = await getRepositoryMetadata(registration, token);
      if (!repository) return false;

      const repo = repositoryPath(repository.fullName);
      const response = await call(
        `${repo}/collaborators/${encodeURIComponent(sender.login)}/permission`,
        token,
      );
      if (response.status === 404) return false;
      if (!response.ok)
        throw new DependencyFailure(
          `GitHub collaborator permission returned HTTP ${response.status}`,
        );
      const { permission, user } = await response.json<{
        permission?: string;
        user?: { id?: number };
      }>();
      return (
        user?.id === sender.id &&
        (permission === "write" || permission === "admin")
      );
    },
  };
}
