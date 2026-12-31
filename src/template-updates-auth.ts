// GitHub App OAuth (PKCE S256), HMAC-SHA256 `__Host-ir_session` cookies,
// and scope-bound CSRF tokens for the Interview UI & subscription management.
// Uses pure Web Crypto (`no_nodejs_compat`).

import { readSecret } from "./github/secrets.ts";
import type { ApprovalServiceEnv } from "./types.ts";

export const SESSION_COOKIE_NAME = "__Host-ir_session";
export const OAUTH_COOKIE_NAME = "__Host-ir_oauth";
export const SESSION_MAX_AGE_SECONDS = 3600;
const OAUTH_MAX_AGE_SECONDS = 600;

export interface BrowserSession {
  userId: number;
  login: string;
  exp: number;
}

export interface OAuthStateCookie {
  state: string;
  codeVerifier: string;
  returnTo: string;
  exp: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function base64UrlDecode(str: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const padded = str
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(str.length / 4) * 4, "=");
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function randomToken(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return base64UrlEncode(new Uint8Array(digest));
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function signPayload(
  payload: unknown,
  secret: string,
): Promise<string> {
  const encoded = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(encoded));
  return `${encoded}.${base64UrlEncode(new Uint8Array(sig))}`;
}

export async function verifyPayload<T>(
  token: string,
  secret: string,
): Promise<T | null> {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sigB64] = parts;
  const sigBytes = base64UrlDecode(sigB64);
  if (!sigBytes) return null;
  const key = await importHmacKey(secret);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes as BufferSource,
    encoder.encode(encoded),
  );
  if (!valid) return null;
  const raw = base64UrlDecode(encoded);
  if (!raw) return null;
  try {
    return JSON.parse(decoder.decode(raw)) as T;
  } catch {
    return null;
  }
}

export function parseCookies(header: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name) cookies[name] = value;
  }
  return cookies;
}

export function serializeCookie(
  name: string,
  value: string,
  maxAgeSeconds: number,
): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export function clearCookie(name: string): string {
  return `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/**
 * Only allows same-origin relative Interview UI and subscription paths.
 */
export function isSafeReturnTo(value: string | null): value is string {
  if (!value) return false;
  return /^\/updates\/(?:tu_[A-Za-z0-9_-]{8,64}|subscriptions\/[1-9][0-9]*)$/.test(
    value,
  );
}

export async function createCsrfToken(
  sessionCookieValue: string,
  scope: string,
  secret: string,
): Promise<string> {
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`csrf:${scope}:${sessionCookieValue}`),
  );
  return base64UrlEncode(new Uint8Array(sig));
}

export async function verifyCsrfToken(
  token: string,
  sessionCookieValue: string,
  scope: string,
  secret: string,
): Promise<boolean> {
  const sigBytes = base64UrlDecode(token);
  if (!sigBytes) return false;
  const key = await importHmacKey(secret);
  return crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes as BufferSource,
    encoder.encode(`csrf:${scope}:${sessionCookieValue}`),
  );
}

export async function readBrowserSession(
  request: Request,
  env: ApprovalServiceEnv,
): Promise<{ session: BrowserSession; rawCookie: string } | null> {
  if (!env.SESSION_SIGNING_KEY) return null;
  const cookies = parseCookies(request.headers.get("cookie"));
  const rawCookie = cookies[SESSION_COOKIE_NAME];
  if (!rawCookie) return null;
  const secret = await readSecret(env.SESSION_SIGNING_KEY);
  const payload = await verifyPayload<BrowserSession>(rawCookie, secret);
  if (
    !payload ||
    typeof payload.userId !== "number" ||
    !Number.isSafeInteger(payload.userId) ||
    payload.userId <= 0 ||
    typeof payload.login !== "string" ||
    !payload.login ||
    typeof payload.exp !== "number" ||
    payload.exp <= Math.floor(Date.now() / 1000)
  ) {
    return null;
  }
  return { session: payload, rawCookie };
}

export async function handleOAuthLogin(
  request: Request,
  env: ApprovalServiceEnv,
): Promise<Response> {
  if (!env.GITHUB_APP_CLIENT_ID || !env.SESSION_SIGNING_KEY) {
    return new Response("OAuth is not configured on this deployment.", {
      status: 503,
    });
  }
  const url = new URL(request.url);
  const returnToParam = url.searchParams.get("return_to");
  if (!isSafeReturnTo(returnToParam)) {
    return new Response("Invalid return_to destination.", { status: 400 });
  }

  const state = randomToken(24);
  const codeVerifier = randomToken(32);
  const codeChallenge = await sha256Base64Url(codeVerifier);
  const secret = await readSecret(env.SESSION_SIGNING_KEY);
  const oauthCookieValue = await signPayload(
    {
      state,
      codeVerifier,
      returnTo: returnToParam,
      exp: Math.floor(Date.now() / 1000) + OAUTH_MAX_AGE_SECONDS,
    } satisfies OAuthStateCookie,
    secret,
  );

  const callbackUrl = `${url.origin}/auth/github/callback`;
  const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
  authorizeUrl.searchParams.set("client_id", env.GITHUB_APP_CLIENT_ID);
  authorizeUrl.searchParams.set("redirect_uri", callbackUrl);
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", codeChallenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");

  return new Response(null, {
    status: 302,
    headers: {
      location: authorizeUrl.toString(),
      "set-cookie": serializeCookie(
        OAUTH_COOKIE_NAME,
        oauthCookieValue,
        OAUTH_MAX_AGE_SECONDS,
      ),
      "cache-control": "no-store",
    },
  });
}

export async function handleOAuthCallback(
  request: Request,
  env: ApprovalServiceEnv,
  fetchGitHub: typeof fetch,
): Promise<Response> {
  if (
    !env.GITHUB_APP_CLIENT_ID ||
    !env.GITHUB_APP_CLIENT_SECRET ||
    !env.SESSION_SIGNING_KEY
  ) {
    return new Response("OAuth is not configured on this deployment.", {
      status: 503,
    });
  }

  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) {
    return new Response("Missing OAuth code or state.", { status: 400 });
  }

  const cookies = parseCookies(request.headers.get("cookie"));
  const oauthRaw = cookies[OAUTH_COOKIE_NAME];
  if (!oauthRaw) {
    return new Response("Missing OAuth state cookie.", { status: 400 });
  }

  const secret = await readSecret(env.SESSION_SIGNING_KEY);
  const oauthState = await verifyPayload<OAuthStateCookie>(oauthRaw, secret);
  if (
    !oauthState ||
    oauthState.state !== state ||
    oauthState.exp <= Math.floor(Date.now() / 1000) ||
    !isSafeReturnTo(oauthState.returnTo)
  ) {
    return new Response("Invalid or expired OAuth state.", { status: 400 });
  }

  const clientSecret = await readSecret(env.GITHUB_APP_CLIENT_SECRET);
  const callbackUrl = `${url.origin}/auth/github/callback`;
  const tokenRes = await fetchGitHub(
    "https://github.com/login/oauth/access_token",
    {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": "intentional-release",
      },
      body: JSON.stringify({
        client_id: env.GITHUB_APP_CLIENT_ID,
        client_secret: clientSecret,
        code,
        redirect_uri: callbackUrl,
        code_verifier: oauthState.codeVerifier,
      }),
    },
  );
  if (!tokenRes.ok) {
    return new Response("GitHub OAuth token exchange failed.", { status: 502 });
  }
  const tokenData = await tokenRes.json<{ access_token?: unknown }>();
  if (typeof tokenData.access_token !== "string" || !tokenData.access_token) {
    return new Response("GitHub OAuth returned no access token.", {
      status: 502,
    });
  }

  // Read { id, login } and discard the GitHub user token immediately.
  const userRes = await fetchGitHub("https://api.github.com/user", {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${tokenData.access_token}`,
      "user-agent": "intentional-release",
      "x-github-api-version": "2026-03-10",
    },
  });
  if (!userRes.ok) {
    return new Response("GitHub user lookup failed.", { status: 502 });
  }
  const user = await userRes.json<{ id?: unknown; login?: unknown }>();
  if (
    typeof user.id !== "number" ||
    !Number.isSafeInteger(user.id) ||
    user.id <= 0 ||
    typeof user.login !== "string" ||
    !user.login
  ) {
    return new Response("GitHub user profile is incomplete.", { status: 502 });
  }

  const sessionCookieValue = await signPayload(
    {
      userId: user.id,
      login: user.login,
      exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS,
    } satisfies BrowserSession,
    secret,
  );

  const headers = new Headers({
    location: oauthState.returnTo,
    "cache-control": "no-store",
  });
  headers.append("set-cookie", clearCookie(OAUTH_COOKIE_NAME));
  headers.append(
    "set-cookie",
    serializeCookie(
      SESSION_COOKIE_NAME,
      sessionCookieValue,
      SESSION_MAX_AGE_SECONDS,
    ),
  );

  return new Response(null, { status: 302, headers });
}

export function handleOAuthLogout(): Response {
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  headers.append("set-cookie", clearCookie(SESSION_COOKIE_NAME));
  headers.append("set-cookie", clearCookie(OAUTH_COOKIE_NAME));
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Signed out — Intentional Release</title><link rel="stylesheet" href="/updates/assets/ui.css"></head><body><main class="card"><h1>Signed out</h1><p>Your Intentional Release browser session has been cleared. You can close this tab or reopen your interview link to sign in with another GitHub account.</p></main></body></html>`,
    { status: 200, headers },
  );
}
