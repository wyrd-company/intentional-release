// Server-rendered HTML Interview UI and subscription management pages for
// `release.intentional.foo`. Zero third-party CDNs, zero inline scripts/styles,
// strict HTML escaping, and CSP `default-src 'self'; script-src 'self'; frame-ancestors 'none'`.

import {
  type BatchSchema,
  effectiveProperty,
  isNullableProperty,
  type SchemaProperty,
} from "./template-updates-schema.ts";
import type { FanoutDispatchView, TemplateUpdateSessionView } from "./types.ts";

export const UI_CSP_HEADER =
  "default-src 'self'; script-src 'self'; frame-ancestors 'none'";

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function htmlResponse(
  html: string,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": UI_CSP_HEADER,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

export const UI_CSS = `:root {
  color-scheme: light dark;
  --bg: #f8fafc;
  --card: #ffffff;
  --text: #0f172a;
  --muted: #475569;
  --border: #cbd5e1;
  --accent: #0b57d0;
  --accent-text: #ffffff;
  --danger-bg: #fef2f2;
  --danger-border: #dc2626;
  --danger-text: #991b1b;
  --ok-bg: #f0fdf4;
  --ok-border: #16a34a;
  --ok-text: #166534;
  --code-bg: #f1f5f9;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f172a;
    --card: #1e293b;
    --text: #f8fafc;
    --muted: #cbd5e1;
    --border: #475569;
    --accent: #60a5fa;
    --accent-text: #0f172a;
    --danger-bg: #450a0a;
    --danger-border: #f87171;
    --danger-text: #fecaca;
    --ok-bg: #052e16;
    --ok-border: #4ade80;
    --ok-text: #bbf7d0;
    --code-bg: #0f172a;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 2rem 1rem;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  line-height: 1.5;
  background: var(--bg);
  color: var(--text);
}
main.card {
  max-width: 44rem;
  margin: 0 auto;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  padding: 1.75rem;
}
header.meta {
  border-bottom: 1px solid var(--border);
  padding-bottom: 1rem;
  margin-bottom: 1.5rem;
}
header.meta h1 { margin: 0 0 0.25rem; font-size: 1.35rem; }
.sub { color: var(--muted); font-size: 0.92rem; margin: 0; }
code, pre {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.9em;
}
pre {
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  padding: 0.75rem 1rem;
  overflow-x: auto;
}
.banner {
  border-radius: 0.5rem;
  padding: 0.85rem 1rem;
  margin-bottom: 1.25rem;
  border: 1px solid var(--border);
}
.banner.error {
  background: var(--danger-bg);
  border-color: var(--danger-border);
  color: var(--danger-text);
}
.banner.ok {
  background: var(--ok-bg);
  border-color: var(--ok-border);
  color: var(--ok-text);
}
.field {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin-bottom: 1.35rem;
}
.field label { font-weight: 600; }
.hint { color: var(--muted); font-size: 0.88rem; }
.field-error { color: var(--danger-text); font-size: 0.9rem; font-weight: 600; }
input[type="text"], textarea, select {
  width: 100%;
  padding: 0.55rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: 0.4rem;
  background: var(--card);
  color: var(--text);
  font: inherit;
}
input[aria-invalid="true"], textarea[aria-invalid="true"], select[aria-invalid="true"] {
  border-color: var(--danger-border);
}
fieldset {
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  padding: 0.75rem 1rem;
  margin: 0 0 1.35rem;
}
legend { font-weight: 600; padding: 0 0.25rem; }
.choice {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin: 0.35rem 0;
}
.choice label { font-weight: 400; }
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  align-items: center;
  margin-top: 1.25rem;
}
button, a.btn {
  display: inline-block;
  padding: 0.55rem 1.05rem;
  border-radius: 0.45rem;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  text-decoration: none;
  border: 1px solid transparent;
}
button[type="submit"].primary, a.btn.primary {
  background: var(--accent);
  color: var(--accent-text);
}
button.secondary, a.btn.secondary {
  background: transparent;
  color: var(--text);
  border-color: var(--border);
}
button.danger {
  background: var(--danger-border);
  color: #ffffff;
}
:focus-visible {
  outline: 3px solid var(--accent);
  outline-offset: 2px;
}
table {
  width: 100%;
  border-collapse: collapse;
  margin: 1rem 0;
  font-size: 0.92rem;
}
th, td {
  text-align: left;
  padding: 0.5rem 0.6rem;
  border-bottom: 1px solid var(--border);
}
.list-row {
  display: flex;
  gap: 0.5rem;
  margin-bottom: 0.5rem;
}
.footer-bar {
  margin-top: 1.5rem;
  padding-top: 1rem;
  border-top: 1px solid var(--border);
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 0.88rem;
  color: var(--muted);
}
`;

export const UI_JS = `(() => {
  // Progressive enhancement: status poller for dispatching/dispatched sessions.
  const pollEl = document.querySelector("[data-poll-url]");
  if (pollEl) {
    const url = pollEl.getAttribute("data-poll-url");
    const initialState = pollEl.getAttribute("data-session-state");
    const initialRound = pollEl.getAttribute("data-session-round");
    const poll = async () => {
      try {
        const res = await fetch(url, { credentials: "same-origin" });
        if (!res.ok) return;
        const data = await res.json();
        if (data.state !== initialState || String(data.round) !== initialRound) {
          window.location.reload();
        }
      } catch {
        // Fallback meta-refresh will reload the page.
      }
    };
    window.setInterval(poll, 4000);
  }

  // Progressive enhancement: replace multiline no-JS textarea with add/remove rows for looped text inputs.
  for (const container of document.querySelectorAll("[data-loop-field]")) {
    const fieldName = container.getAttribute("data-loop-field");
    const textarea = container.querySelector("textarea[data-loop-fallback]");
    if (!textarea || !fieldName) continue;

    const existing = textarea.value
      .split(/\\r?\\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const list = document.createElement("div");
    list.setAttribute("data-loop-list", "");

    const addRow = (val) => {
      const row = document.createElement("div");
      row.className = "list-row";
      const input = document.createElement("input");
      input.type = "text";
      input.name = fieldName + "[]";
      input.value = val || "";
      if (textarea.getAttribute("aria-invalid") === "true") {
        input.setAttribute("aria-invalid", "true");
      }
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "secondary";
      rm.textContent = "Remove";
      rm.addEventListener("click", () => row.remove());
      row.append(input, rm);
      list.append(row);
    };

    for (const item of existing.length > 0 ? existing : [""]) {
      addRow(item);
    }

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "secondary";
    addBtn.textContent = "Add item";
    addBtn.addEventListener("click", () => addRow(""));

    textarea.disabled = true;
    textarea.hidden = true;
    textarea.after(list, addBtn);
  }
})();
`;

function layout({
  title,
  body,
  metaRefreshSeconds,
  signedInLogin,
}: {
  title: string;
  body: string;
  metaRefreshSeconds?: number;
  signedInLogin?: string;
}): string {
  const refresh = metaRefreshSeconds
    ? `<meta http-equiv="refresh" content="${metaRefreshSeconds}">`
    : "";
  const footer = signedInLogin
    ? `<footer class="footer-bar"><span>Signed in as <strong>${escapeHtml(signedInLogin)}</strong></span><form method="POST" action="/auth/logout"><button type="submit" class="secondary">Sign out</button></form></footer>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  ${refresh}
  <title>${escapeHtml(title)} — Intentional Release</title>
  <link rel="stylesheet" href="/updates/assets/ui.css">
  <script defer src="/updates/assets/ui.js"></script>
</head>
<body>
  <main class="card">
    ${body}
    ${footer}
  </main>
</body>
</html>`;
}

export function renderGenericErrorPage({
  status,
  signedInLogin,
}: {
  status: 403 | 404 | 429;
  signedInLogin?: string;
}): Response {
  const heading =
    status === 429
      ? "Too many requests"
      : status === 403
        ? "Access denied"
        : "Interview session not found";
  const detail =
    status === 429
      ? "Too many requests in a short period. This page will reload automatically in 60 seconds, or you can retry once the limit resets."
      : status === 403
        ? "Your GitHub account does not have write or admin permission for this repository, or the repository is not enabled on this service."
        : "This template update session does not exist or has expired and been pruned. Open your repository's Actions tab to run Update release-chain template again if an update is still needed.";
  const body = `
    <header class="meta">
      <h1>${escapeHtml(heading)}</h1>
    </header>
    <p>${escapeHtml(detail)}</p>
    <div class="actions">
      <form method="POST" action="/auth/logout">
        <button type="submit" class="secondary">Sign out / switch GitHub account</button>
      </form>
    </div>
  `;
  return htmlResponse(
    layout({
      title: heading,
      body,
      metaRefreshSeconds: status === 429 ? 60 : undefined,
      signedInLogin,
    }),
    status,
  );
}

function renderControl(
  key: string,
  rawProp: SchemaProperty,
  value: unknown,
  required: boolean,
  error?: string,
): string {
  const eff = effectiveProperty(rawProp);
  const nullable = isNullableProperty(rawProp);
  const title = eff.title || key;
  const description = eff.description || "";
  const id = `field-${key.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  const helpId = description ? `${id}-help` : "";
  const errId = error ? `${id}-error` : "";
  const describedBy = [helpId, errId].filter(Boolean).join(" ");
  const invalidAttr = error ? ' aria-invalid="true"' : "";
  const descAttr = describedBy
    ? ` aria-describedby="${escapeHtml(describedBy)}"`
    : "";
  const reqMark =
    required && !nullable ? ' <span aria-hidden="true">*</span>' : "";
  const reqAttr = required && !nullable ? " required" : "";

  const helpHtml = description
    ? `<span id="${escapeHtml(helpId)}" class="hint">${escapeHtml(description)}</span>`
    : "";
  const errHtml = error
    ? `<span id="${escapeHtml(errId)}" class="field-error" role="alert">${escapeHtml(error)}</span>`
    : "";

  const tohaType = eff["x-toha-type"];
  const type =
    typeof eff.type === "string"
      ? eff.type
      : Array.isArray(eff.type)
        ? (eff.type.find((t) => t !== "null") ?? "string")
        : "string";

  if (type === "boolean" || tohaType === "confirm") {
    const current = value !== undefined ? value : eff.default;
    const yesChecked = current === true ? " checked" : "";
    const noChecked = current === false ? " checked" : "";
    return `<fieldset${invalidAttr}${descAttr}>
      <legend>${escapeHtml(title)}${reqMark}</legend>
      ${helpHtml}
      <div class="choice">
        <input type="radio" id="${escapeHtml(id)}-yes" name="${escapeHtml(key)}" value="true"${yesChecked}${reqAttr}>
        <label for="${escapeHtml(id)}-yes">Yes</label>
      </div>
      <div class="choice">
        <input type="radio" id="${escapeHtml(id)}-no" name="${escapeHtml(key)}" value="false"${noChecked}>
        <label for="${escapeHtml(id)}-no">No</label>
      </div>
      ${errHtml}
    </fieldset>`;
  }

  if (type === "array") {
    const items = Array.isArray(value)
      ? value.map(String)
      : Array.isArray(eff.default)
        ? eff.default.map(String)
        : [];
    const options = Array.isArray(eff.items?.enum) ? eff.items.enum : null;
    if (options && (tohaType === "multiselect" || options.length > 0)) {
      const selected = new Set(items);
      const boxes = options
        .map((opt, idx) => {
          const val = String(opt);
          const optId = `${id}-opt-${idx}`;
          const checked = selected.has(val) ? " checked" : "";
          return `<div class="choice">
            <input type="checkbox" id="${escapeHtml(optId)}" name="${escapeHtml(key)}[]" value="${escapeHtml(val)}"${checked}>
            <label for="${escapeHtml(optId)}">${escapeHtml(val)}</label>
          </div>`;
        })
        .join("");
      return `<fieldset${invalidAttr}${descAttr}>
        <legend>${escapeHtml(title)}${reqMark}</legend>
        ${helpHtml}
        ${boxes}
        ${errHtml}
      </fieldset>`;
    }

    const multilineValue = items.join("\n");
    return `<fieldset data-loop-field="${escapeHtml(key)}">
      <legend>${escapeHtml(title)}${reqMark}</legend>
      ${helpHtml}
      <label for="${escapeHtml(id)}" class="hint">Enter one item per line.</label>
      <textarea id="${escapeHtml(id)}" name="${escapeHtml(key)}" rows="4" data-loop-fallback${reqAttr}${invalidAttr}${descAttr}>${escapeHtml(multilineValue)}</textarea>
      ${errHtml}
    </fieldset>`;
  }

  if (Array.isArray(eff.enum) && eff.enum.length > 0) {
    const current =
      value !== undefined && value !== null
        ? String(value)
        : String(eff.default ?? "");
    if (eff.enum.length <= 5 && !nullable) {
      const radios = eff.enum
        .map((opt, idx) => {
          const val = String(opt);
          const optId = `${id}-opt-${idx}`;
          const checked = current === val ? " checked" : "";
          return `<div class="choice">
            <input type="radio" id="${escapeHtml(optId)}" name="${escapeHtml(key)}" value="${escapeHtml(val)}"${checked}${idx === 0 ? reqAttr : ""}>
            <label for="${escapeHtml(optId)}">${escapeHtml(val)}</label>
          </div>`;
        })
        .join("");
      return `<fieldset${invalidAttr}${descAttr}>
        <legend>${escapeHtml(title)}${reqMark}</legend>
        ${helpHtml}
        ${radios}
        ${errHtml}
      </fieldset>`;
    }

    const blankOption =
      nullable || !required
        ? `<option value=""${current === "" ? " selected" : ""}>(none)</option>`
        : "";
    const opts = eff.enum
      .map((opt) => {
        const val = String(opt);
        const sel = current === val ? " selected" : "";
        return `<option value="${escapeHtml(val)}"${sel}>${escapeHtml(val)}</option>`;
      })
      .join("");
    return `<div class="field">
      <label for="${escapeHtml(id)}">${escapeHtml(title)}${reqMark}</label>
      <select id="${escapeHtml(id)}" name="${escapeHtml(key)}"${reqAttr}${invalidAttr}${descAttr}>
        ${blankOption}${opts}
      </select>
      ${helpHtml}
      ${errHtml}
    </div>`;
  }

  const currentStr =
    value !== undefined && value !== null
      ? String(value)
      : eff.default !== undefined && eff.default !== null
        ? String(eff.default)
        : "";
  const placeholder =
    Array.isArray(eff.examples) && typeof eff.examples[0] === "string"
      ? ` placeholder="${escapeHtml(eff.examples[0])}"`
      : "";
  const minLen =
    typeof eff.minLength === "number" ? ` minlength="${eff.minLength}"` : "";
  const maxLen =
    typeof eff.maxLength === "number" ? ` maxlength="${eff.maxLength}"` : "";

  if (tohaType === "multiline" || eff["x-toha-multiline"]) {
    return `<div class="field">
      <label for="${escapeHtml(id)}">${escapeHtml(title)}${reqMark}</label>
      <textarea id="${escapeHtml(id)}" name="${escapeHtml(key)}" rows="4"${placeholder}${minLen}${maxLen}${reqAttr}${invalidAttr}${descAttr}>${escapeHtml(currentStr)}</textarea>
      ${helpHtml}
      ${errHtml}
    </div>`;
  }

  return `<div class="field">
    <label for="${escapeHtml(id)}">${escapeHtml(title)}${reqMark}</label>
    <input type="text" id="${escapeHtml(id)}" name="${escapeHtml(key)}" value="${escapeHtml(currentStr)}" autocapitalize="none" spellcheck="false"${placeholder}${minLen}${maxLen}${reqAttr}${invalidAttr}${descAttr}>
    ${helpHtml}
    ${errHtml}
  </div>`;
}

export function renderSessionPage({
  session,
  csrfToken,
  retryCsrfToken,
  signedInLogin,
  validationErrors,
  submittedValues,
  conflictMessage,
  status = 200,
}: {
  session: TemplateUpdateSessionView;
  csrfToken: string;
  retryCsrfToken: string;
  signedInLogin: string;
  validationErrors?: Record<string, string>;
  submittedValues?: Record<string, unknown>;
  conflictMessage?: string;
  status?: number;
}): Response {
  const repoUrl = `https://github.com/${session.repositoryFullName.split("/").map(encodeURIComponent).join("/")}`;
  const actionsUrl = `${repoUrl}/actions`;
  const localCmd = `toha apply ${session.formalTemplate} . --update`;

  const header = `
    <header class="meta">
      <h1>Update <code>release-chain</code> for ${escapeHtml(session.repositoryFullName)}</h1>
      <p class="sub"><code>${escapeHtml(session.installedVersion)}</code> &rarr; <code>${escapeHtml(session.targetVersion)}</code> &middot; Round ${session.round}</p>
    </header>
  `;

  if (session.state === "waiting_for_answers") {
    const schema = (session.currentBatch?.schema ?? {}) as BatchSchema;
    const properties = schema.properties ?? {};
    const requiredSet = new Set(schema.required ?? []);
    const mergedErrors: Record<string, string> = {
      ...(session.currentBatch?.errors ?? {}),
      ...(validationErrors ?? {}),
    };
    const valuesSource =
      submittedValues ??
      (Object.keys(mergedErrors).length > 0
        ? session.lastSubmittedAnswers
        : {});

    const messages = (session.currentBatch?.messages ?? [])
      .map((m) => (typeof m === "string" ? m : (m?.text ?? "")))
      .filter(Boolean);
    const messagesHtml =
      messages.length > 0
        ? `<div class="banner">${messages.map((m) => `<p>${escapeHtml(m)}</p>`).join("")}</div>`
        : "";

    const errorKeys = Object.keys(mergedErrors);
    const errorBanner =
      errorKeys.length > 0
        ? `<div class="banner error" role="alert"><strong>Please fix the following errors:</strong><ul>${errorKeys.map((k) => `<li>${k === "_form" ? "" : `<code>${escapeHtml(k)}</code>: `}${escapeHtml(mergedErrors[k])}</li>`).join("")}</ul></div>`
        : "";
    const conflictBanner = conflictMessage
      ? `<div class="banner error" role="alert">${escapeHtml(conflictMessage)}</div>`
      : "";

    const controls = Object.entries(properties)
      .map(([key, prop]) =>
        renderControl(
          key,
          prop,
          valuesSource[key],
          requiredSet.has(key),
          mergedErrors[key],
        ),
      )
      .join("");

    const body = `
      ${header}
      ${conflictBanner}
      ${errorBanner}
      ${messagesHtml}
      <form method="POST" action="/updates/${encodeURIComponent(session.sessionId)}/answers" novalidate>
        <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
        <input type="hidden" name="_round" value="${session.round}">
        ${controls}
        <div class="actions">
          <button type="submit" class="primary">Submit answers</button>
        </div>
      </form>
    `;
    return htmlResponse(
      layout({
        title: `Template update ${session.targetVersion}`,
        body,
        signedInLogin,
      }),
      status,
    );
  }

  const isActiveDispatchFailure =
    session.state === "dispatch_failed" ||
    session.state === "failed" ||
    ((session.state === "dispatching" || session.state === "dispatched") &&
      (session.dispatchState === "failed" ||
        session.dispatchState === "unconfirmed"));

  if (isActiveDispatchFailure) {
    const isUnconfirmed = session.dispatchState === "unconfirmed";
    const notice = isUnconfirmed
      ? "Dispatch confirmation was not received from GitHub. Check your repository's Actions tab first to confirm whether a run already started before retrying."
      : session.dispatchError ||
        session.detail ||
        "The workflow dispatch did not complete.";
    const runLink = session.dispatchRunUrl
      ? `<a class="btn secondary" href="${escapeHtml(session.dispatchRunUrl)}" target="_blank" rel="noopener">View workflow run</a>`
      : `<a class="btn secondary" href="${escapeHtml(actionsUrl)}" target="_blank" rel="noopener">Open Actions tab</a>`;
    const body = `
      ${header}
      <div class="banner error" role="alert">
        <strong>${isUnconfirmed ? "Unconfirmed dispatch" : "Dispatch failed"}</strong>
        <p>${escapeHtml(notice)}</p>
      </div>
      <div class="actions">
        <form method="POST" action="/updates/${encodeURIComponent(session.sessionId)}/retry">
          <input type="hidden" name="_csrf" value="${escapeHtml(retryCsrfToken)}">
          <button type="submit" class="primary">Retry dispatch</button>
        </form>
        ${runLink}
      </div>
      <h2>Local CLI fallback</h2>
      <pre><code>${escapeHtml(localCmd)}</code></pre>
    `;
    return htmlResponse(
      layout({
        title: isUnconfirmed ? "Unconfirmed dispatch" : "Dispatch failed",
        body,
        signedInLogin,
      }),
      status,
    );
  }

  if (session.state === "dispatching" || session.state === "dispatched") {
    const runLink = session.dispatchRunUrl
      ? `<p><a class="btn secondary" href="${escapeHtml(session.dispatchRunUrl)}" target="_blank" rel="noopener">View workflow run on GitHub</a></p>`
      : "";
    const body = `
      ${header}
      <div class="banner" data-poll-url="/updates/${encodeURIComponent(session.sessionId)}/status" data-session-state="${escapeHtml(session.state)}" data-session-round="${session.round}">
        <p><strong>Applying answers from @${escapeHtml(session.answeredByLogin || "maintainer")} (round ${session.round})...</strong></p>
        <p>GitHub Actions is running <code>update-template.yml</code> to check for follow-up questions or open the update pull request. This page refreshes automatically.</p>
      </div>
      ${runLink}
      <div class="actions">
        <a class="btn secondary" href="/updates/${encodeURIComponent(session.sessionId)}">Refresh status</a>
      </div>
    `;
    return htmlResponse(
      layout({
        title: `Applying round ${session.round}`,
        body,
        metaRefreshSeconds: 10,
        signedInLogin,
      }),
      status,
    );
  }

  if (session.state === "pr_opened") {
    const changesRows = Array.isArray(session.changes)
      ? session.changes
          .map((c) => {
            const p =
              typeof c === "string" ? c : (c as { path?: string })?.path;
            const action =
              typeof c === "object" && c
                ? String(
                    (c as { action?: unknown; kind?: unknown }).action ??
                      (c as { kind?: unknown }).kind ??
                      "changed",
                  )
                : "changed";
            return p
              ? `<tr><td><code>${escapeHtml(p)}</code></td><td>${escapeHtml(action)}</td></tr>`
              : "";
          })
          .join("")
      : "";
    const changesTable = changesRows
      ? `<h2>Changed files</h2><table><thead><tr><th>Path</th><th>Change</th></tr></thead><tbody>${changesRows}</tbody></table>`
      : "";
    const body = `
      ${header}
      <div class="banner ok">
        <strong>Pull request opened</strong>
        <p>Answered by @${escapeHtml(session.answeredByLogin || "maintainer")}.</p>
      </div>
      ${session.prUrl ? `<p><a class="btn primary" href="${escapeHtml(session.prUrl)}" target="_blank" rel="noopener">Open Pull Request #${escapeHtml(session.prNumber ?? "")}</a></p>` : ""}
      ${changesTable}
    `;
    return htmlResponse(
      layout({
        title: `Pull request opened (${session.targetVersion})`,
        body,
        signedInLogin,
      }),
      status,
    );
  }

  if (session.state === "conflicted") {
    const list = session.conflictedFiles
      .map((item) => {
        const p =
          typeof item === "string"
            ? item
            : ((item as { path?: string })?.path ?? "");
        const k =
          typeof item === "object" && item && "conflict" in item
            ? ` (${String((item as { conflict?: unknown }).conflict)})`
            : "";
        return `<li><code>${escapeHtml(p)}</code>${escapeHtml(k)}</li>`;
      })
      .join("");
    const issueLink = session.issueUrl
      ? `<p><a class="btn secondary" href="${escapeHtml(session.issueUrl)}" target="_blank" rel="noopener">View tracking issue</a></p>`
      : "";
    const body = `
      ${header}
      <div class="banner error" role="alert">
        <strong>Merge conflicts detected</strong>
        <p>No conflict markers were committed. Resolve the conflicts locally with Toha:</p>
      </div>
      ${list ? `<ul>${list}</ul>` : ""}
      ${issueLink}
      <h2>Resolve locally</h2>
      <pre><code>${escapeHtml(localCmd)}</code></pre>
    `;
    return htmlResponse(
      layout({ title: "Merge conflicts detected", body, signedInLogin }),
      status,
    );
  }

  // stale / superseded / expired
  const reasonText =
    session.state === "stale"
      ? "The repository's .toha.json changed on the default branch after this session started."
      : session.state === "superseded"
        ? "A newer template update pull request or interview session superseded this session."
        : "This interview session expired after 30 days.";
  const body = `
    ${header}
    <div class="banner">
      <strong>Session ${escapeHtml(session.state)}</strong>
      <p>${escapeHtml(reasonText)}</p>
    </div>
    <div class="actions">
      <a class="btn secondary" href="${escapeHtml(actionsUrl)}" target="_blank" rel="noopener">Open Actions tab</a>
    </div>
    <h2>Local CLI fallback</h2>
    <pre><code>${escapeHtml(localCmd)}</code></pre>
  `;
  return htmlResponse(
    layout({ title: `Session ${session.state}`, body, signedInLogin }),
    status,
  );
}

export function renderSubscriptionPage({
  repositoryId,
  repositoryFullName,
  subscribed,
  fanouts,
  csrfToken,
  signedInLogin,
  notice,
}: {
  repositoryId: number;
  repositoryFullName: string;
  subscribed: boolean;
  fanouts: FanoutDispatchView[];
  csrfToken: string;
  signedInLogin: string;
  notice?: string;
}): Response {
  const repoUrl = `https://github.com/${repositoryFullName.split("/").map(encodeURIComponent).join("/")}`;
  const actionsUrl = `${repoUrl}/actions/workflows/update-template.yml`;

  const noticeBanner = notice
    ? `<div class="banner ok">${escapeHtml(notice)}</div>`
    : "";

  const rows = fanouts
    .map((f) => {
      const recovery =
        f.dispatchState === "failed" || f.dispatchState === "unconfirmed"
          ? `<br><span class="hint">${f.dispatchState === "unconfirmed" ? "Check Actions first, then " : ""}trigger <code>update-template.yml</code> manually with <code>target_version=${escapeHtml(f.version)}</code>.</span>`
          : "";
      return `<tr>
        <td><code>${escapeHtml(f.version)}</code></td>
        <td><code>${escapeHtml(f.dispatchState)}</code>${recovery}</td>
        <td>${escapeHtml(f.dispatchError ?? "")}</td>
      </tr>`;
    })
    .join("");

  const fanoutsSection =
    fanouts.length > 0
      ? `<h2>Recent release fan-out dispatches</h2>
         <table><thead><tr><th>Version</th><th>State</th><th>Detail</th></tr></thead><tbody>${rows}</tbody></table>`
      : `<p class="hint">No release fan-out dispatches have been recorded for this repository yet.</p>`;

  const unsubscribeForm = subscribed
    ? `<form method="POST" action="/updates/subscriptions/${repositoryId}/unsubscribe">
         <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
         <button type="submit" class="danger">Unsubscribe from release fan-out</button>
       </form>`
    : `<p class="hint">This repository is not subscribed to push-based release fan-out. Run <code>update-template.yml</code> manually via <code>workflow_dispatch</code> (when <code>template_update_ui: true</code>) to subscribe.</p>`;

  const body = `
    <header class="meta">
      <h1>Template update subscription</h1>
      <p class="sub">${escapeHtml(repositoryFullName)} &middot; Status: <strong>${subscribed ? "Subscribed" : "Unsubscribed"}</strong></p>
    </header>
    ${noticeBanner}
    <div class="actions">
      ${unsubscribeForm}
      <a class="btn secondary" href="${escapeHtml(actionsUrl)}" target="_blank" rel="noopener">Open update-template.yml in Actions</a>
    </div>
    ${fanoutsSection}
  `;

  return htmlResponse(
    layout({
      title: `Template update subscription — ${repositoryFullName}`,
      body,
      signedInLogin,
    }),
  );
}
