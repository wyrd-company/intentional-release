import { isRepositoryReleaseUrl } from "./validation.ts";

const MAX_NOTIFICATION_SUMMARY_CHARS = 600;

export interface ApprovalWaitingNotificationInput {
  fullName: string;
  release: string;
  commitSha: string;
  checkRunId: number;
  buildRunId: number;
  draftReleaseUrl?: string | null;
  releaseNotes?: string | null;
}

export interface ApprovalWaitingNotification {
  event: "approval.waiting";
  repository: string;
  release: string;
  commit: string;
  check_run_url: string;
  build_run_url: string;
  draft_release_url?: string;
  release_notes_summary?: string;
  content: string;
  text: string;
}

export type NotificationOutcome =
  | { outcome: "sent" }
  | { outcome: "refused"; error: string }
  | { outcome: "retry"; error: string; retryAfterSeconds?: number };

function summarizeReleaseNotes(notes: string | null | undefined): string {
  const trimmed = notes?.trim() ?? "";
  if (!trimmed) return "";
  if (trimmed.length <= MAX_NOTIFICATION_SUMMARY_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_NOTIFICATION_SUMMARY_CHARS).trimEnd()}...`;
}

export function buildApprovalWaitingNotification(
  input: ApprovalWaitingNotificationInput,
): ApprovalWaitingNotification {
  const repoUrl = `https://github.com/${input.fullName.split("/").map(encodeURIComponent).join("/")}`;
  const checkRunUrl = `${repoUrl}/runs/${input.checkRunId}`;
  const buildRunUrl = `${repoUrl}/actions/runs/${input.buildRunId}`;
  const safeDraftUrl =
    input.draftReleaseUrl &&
    isRepositoryReleaseUrl(input.fullName, input.draftReleaseUrl)
      ? input.draftReleaseUrl
      : undefined;
  const summary = summarizeReleaseNotes(input.releaseNotes);

  const lines = [
    `${input.fullName} release ${input.release} is waiting for production approval.`,
    `Approve or abandon: ${checkRunUrl}`,
    `Build run: ${buildRunUrl}`,
    ...(safeDraftUrl ? [`Draft release: ${safeDraftUrl}`] : []),
    ...(summary ? ["", summary] : []),
  ];
  const message = lines.join("\n");

  return {
    event: "approval.waiting",
    repository: input.fullName,
    release: input.release,
    commit: input.commitSha,
    check_run_url: checkRunUrl,
    build_run_url: buildRunUrl,
    ...(safeDraftUrl ? { draft_release_url: safeDraftUrl } : {}),
    ...(summary ? { release_notes_summary: summary } : {}),
    content: message,
    text: message,
  };
}

function parseRetryAfterSeconds(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (!header) return undefined;
  const seconds = /^\d+$/.test(header.trim())
    ? Number(header.trim())
    : Date.parse(header) / 1000 - Date.now() / 1000;
  return Number.isFinite(seconds) ? Math.max(1, Math.ceil(seconds)) : undefined;
}

export async function sendApprovalNotification(
  webhookUrl: string,
  payload: ApprovalWaitingNotification,
  signal: AbortSignal,
  request: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<NotificationOutcome> {
  let parsed: URL;
  try {
    parsed = new URL(webhookUrl);
  } catch {
    return {
      outcome: "refused",
      error: "Configured notification webhook URL is invalid",
    };
  }
  if (parsed.protocol !== "https:") {
    return {
      outcome: "refused",
      error: "Configured notification webhook URL must use HTTPS",
    };
  }

  let response: Response;
  try {
    response = await request(parsed.toString(), {
      method: "POST",
      signal,
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        "user-agent": "intentional-release",
      },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    const timedOut =
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      outcome: "retry",
      error: timedOut
        ? "Timed out waiting for notification webhook response"
        : "Network error while sending approval notification",
    };
  }

  if (response.ok) {
    return { outcome: "sent" };
  }
  if (
    response.status === 408 ||
    response.status === 429 ||
    response.status >= 500
  ) {
    return {
      outcome: "retry",
      error: `Notification webhook returned HTTP ${response.status}`,
      retryAfterSeconds: parseRetryAfterSeconds(response),
    };
  }
  return {
    outcome: "refused",
    error: `Notification webhook returned HTTP ${response.status}`,
  };
}
