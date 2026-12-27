import type { ApprovalRecord, Plan, StagedFiles } from "../types.ts";
import { isRepositoryReleaseUrl } from "../validation.ts";

export const RELEASE_CHECK_NAME = "Intentional Release";
const MAX_CHECK_TEXT_CHARS = 65_000;
const MAX_RELEASE_NOTES_CHARS = 12_000;

export interface CheckRunAction {
  identifier: "approve" | "abandon" | "retry";
  label: string;
  description: string;
}

export interface CheckRunPayload {
  name: string;
  head_sha: string;
  status: "completed";
  conclusion: "action_required" | "success" | "failure" | "neutral";
  output: {
    title: string;
    summary: string;
    text: string;
  };
  actions: CheckRunAction[];
}

const ACTIONS = {
  approve: {
    identifier: "approve",
    label: "Approve production",
    description: "Approve and dispatch promote.yml",
  },
  abandon: {
    identifier: "abandon",
    label: "Abandon",
    description: "Abandon this release",
  },
  retryDispatch: {
    identifier: "retry",
    label: "Retry dispatch",
    description: "Retry dispatching promote.yml",
  },
  retryAbandon: {
    identifier: "retry",
    label: "Retry abandon",
    description: "Retry dispatching abandon.yml",
  },
} as const satisfies Record<string, CheckRunAction>;

// Repository and user strings appear inside Markdown text, where punctuation
// could otherwise be interpreted as links, formatting, or mentions.
const markdown = (text: string) =>
  text
    .replace(/[\r\n]+/g, " ")
    .replace(/[\p{P}<>=]/gu, (character) => `&#${character.codePointAt(0)};`);

function parseStagedFiles(stagedJson: string): StagedFiles {
  try {
    const parsed = JSON.parse(stagedJson) as Partial<StagedFiles>;
    if (parsed && typeof parsed.targets === "object" && parsed.targets) {
      return { targets: parsed.targets };
    }
  } catch {
    // Fall through to empty list.
  }
  return { targets: {} };
}

function formatStagedFilesSection(stagedJson: string): string[] {
  const staged = parseStagedFiles(stagedJson);
  const lines = ["### Staged files"];
  let count = 0;
  for (const [target, entry] of Object.entries(staged.targets)) {
    for (const file of entry.files ?? []) {
      count += 1;
      lines.push(
        `- ${markdown(target)} · ${markdown(file.name)} · \`${file.sha256}\``,
      );
    }
  }
  if (count === 0) {
    lines.push("- No staged files.");
  }
  return lines;
}

function formatReleaseNotesSection(notes: string): string[] {
  const trimmed = notes.trim();
  if (!trimmed) return [];
  const bounded =
    trimmed.length <= MAX_RELEASE_NOTES_CHARS
      ? trimmed
      : `${trimmed.slice(0, MAX_RELEASE_NOTES_CHARS).trimEnd()}\n\n... (truncated; open the draft release for the full notes)`;
  const longestBackticks = Math.max(
    2,
    ...(bounded.match(/`+/g) ?? []).map((run) => run.length),
  );
  const fence = "`".repeat(longestBackticks + 1);
  return ["### Release notes", `${fence}markdown`, bounded, fence];
}

function truncateText(text: string): string {
  if (text.length <= MAX_CHECK_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_CHECK_TEXT_CHARS)}\n\n(Output truncated to fit GitHub's check run size limit.)`;
}

export function buildCheckRunPayload(
  fullName: string,
  approval: ApprovalRecord,
): CheckRunPayload {
  const repoUrl = `https://github.com/${fullName.split("/").map(encodeURIComponent).join("/")}`;
  const buildRunUrl = `${repoUrl}/actions/runs/${approval.buildRunId}`;
  const release = markdown(approval.release);
  const actor = approval.decidedByLogin
    ? markdown(approval.decidedByLogin)
    : "unknown";
  const decidedAt = approval.decidedAt ?? "";
  const errorText = approval.dispatchError
    ? markdown(approval.dispatchError)
    : "Unknown error";

  const safeDraftUrl =
    approval.draftReleaseUrl &&
    isRepositoryReleaseUrl(fullName, approval.draftReleaseUrl)
      ? approval.draftReleaseUrl
      : undefined;

  const baseDetails = [
    "### Build",
    `- Commit: \`${approval.commitSha}\``,
    `- Phase 1 build run: [Workflow run ${approval.buildRunId}](${buildRunUrl})`,
    safeDraftUrl
      ? `- Release notes: [Draft GitHub Release](${safeDraftUrl})`
      : `- Releases: [GitHub Releases](${repoUrl}/releases)`,
  ];

  if (approval.state === "waiting") {
    const plan = JSON.parse(approval.planJson) as Plan;
    let readiness = "passed smoke testing";
    let deploymentDetails: string[] = [];
    const { deploy } = plan;
    if (deploy) {
      const workerUnit = plan.units.find(
        ({ id }) => id === deploy.release_unit,
      );
      const verified = plan.environments.slice(0, -1).map(markdown).join(", ");
      const production = markdown(
        plan.environments[plan.environments.length - 1],
      );
      readiness = Object.keys(plan.targets).length
        ? "passed smoke testing and pre-production deployment verification"
        : "passed pre-production deployment verification";
      deploymentDetails = [
        "",
        "### Cloudflare Worker deployment",
        `- Worker unit: ${markdown(deploy.release_unit)} · Tag: ${markdown(workerUnit?.tag ?? "")}`,
        `- Verified environments: ${verified}`,
        `- Pending environment: ${production}`,
      ];
    }
    const releaseNotesSection = approval.releaseNotes
      ? formatReleaseNotesSection(approval.releaseNotes)
      : [];
    const reviewItems = safeDraftUrl
      ? releaseNotesSection.length > 0
        ? `[build run ${approval.buildRunId}](${buildRunUrl}), the [draft release](${safeDraftUrl}), and the release notes and staged files below`
        : `[build run ${approval.buildRunId}](${buildRunUrl}), the [draft release](${safeDraftUrl}), and the staged files below`
      : releaseNotesSection.length > 0
        ? `[build run ${approval.buildRunId}](${buildRunUrl}), the release notes, and the staged files below`
        : `[build run ${approval.buildRunId}](${buildRunUrl}), [GitHub Releases](${repoUrl}/releases), and the staged files below`;
    return {
      name: RELEASE_CHECK_NAME,
      head_sha: approval.sha,
      status: "completed",
      conclusion: "action_required",
      output: {
        title: "Waiting for production approval",
        summary: `Release ${release} ${readiness} and is waiting for approval before production. Review ${reviewItems}, then press **Approve production** or **Abandon**.`,
        text: truncateText(
          [
            ...baseDetails,
            ...deploymentDetails,
            ...(releaseNotesSection.length > 0
              ? ["", ...releaseNotesSection]
              : []),
            "",
            ...formatStagedFilesSection(approval.stagedJson),
          ].join("\n"),
        ),
      },
      actions: [ACTIONS.approve, ACTIONS.abandon],
    };
  }

  if (approval.state === "approved") {
    if (approval.dispatchState === "dispatched") {
      const runLink = approval.dispatchRunUrl
        ? `[Workflow run ${approval.dispatchRunId}](${approval.dispatchRunUrl})`
        : `workflow run ${approval.dispatchRunId ?? ""}`.trim();
      return {
        name: RELEASE_CHECK_NAME,
        head_sha: approval.sha,
        status: "completed",
        conclusion: "success",
        output: {
          title: "Approved for production",
          summary: `Release ${release} was approved by ${actor} at ${decidedAt}. Promotion dispatched in ${runLink}.`,
          text: truncateText(
            [
              ...baseDetails,
              `- Promotion run: ${runLink}`,
              "",
              ...formatStagedFilesSection(approval.stagedJson),
            ].join("\n"),
          ),
        },
        actions: [],
      };
    }

    if (approval.dispatchState === "pending") {
      const retryAt =
        approval.nextAttemptAt !== null
          ? ` Next retry at ${new Date(approval.nextAttemptAt).toISOString()}.`
          : "";
      const detail = approval.dispatchError ? ` (${errorText})` : "";
      return {
        name: RELEASE_CHECK_NAME,
        head_sha: approval.sha,
        status: "completed",
        conclusion: "neutral",
        output: {
          title: "Promotion dispatch scheduled",
          summary: `Release ${release} was approved by ${actor} at ${decidedAt}. Dispatching promote.yml is scheduled for retry${detail}.${retryAt}`,
          text: truncateText(
            [
              ...baseDetails,
              "- Dispatch state: pending",
              ...(approval.dispatchError ? [`- Cause: ${errorText}`] : []),
              ...(approval.nextAttemptAt !== null
                ? [
                    `- Next attempt: ${new Date(approval.nextAttemptAt).toISOString()}`,
                  ]
                : []),
              "",
              ...formatStagedFilesSection(approval.stagedJson),
            ].join("\n"),
          ),
        },
        actions: [],
      };
    }

    const unconfirmed = approval.dispatchState === "unconfirmed";
    return {
      name: RELEASE_CHECK_NAME,
      head_sha: approval.sha,
      status: "completed",
      conclusion: "failure",
      output: {
        title: unconfirmed
          ? "Promotion dispatch unconfirmed"
          : "Promotion dispatch failed",
        summary: unconfirmed
          ? `Release ${release} was approved by ${actor} at ${decidedAt}, but GitHub did not confirm the promote.yml dispatch (${errorText}). Check GitHub Actions before pressing **Retry dispatch**.`
          : `Release ${release} was approved by ${actor} at ${decidedAt}, but dispatching promote.yml failed (${errorText}). Check GitHub Actions before pressing **Retry dispatch**.`,
        text: truncateText(
          [
            ...baseDetails,
            `- Dispatch state: ${approval.dispatchState}`,
            `- Cause: ${errorText}`,
            "",
            ...formatStagedFilesSection(approval.stagedJson),
          ].join("\n"),
        ),
      },
      actions: [ACTIONS.retryDispatch, ACTIONS.abandon],
    };
  }

  // state === "abandoned"
  if (approval.dispatchState === "dispatched") {
    const runLink =
      approval.dispatchRunId && approval.dispatchRunUrl
        ? ` Cleanup dispatched in [Workflow run ${approval.dispatchRunId}](${approval.dispatchRunUrl}).`
        : "";
    const detailLines = [
      ...baseDetails,
      ...(approval.dispatchRunId && approval.dispatchRunUrl
        ? [
            `- Abandon run: [Workflow run ${approval.dispatchRunId}](${approval.dispatchRunUrl})`,
          ]
        : []),
    ];
    return {
      name: RELEASE_CHECK_NAME,
      head_sha: approval.sha,
      status: "completed",
      conclusion: "neutral",
      output: {
        title: "Release abandoned",
        summary: `Release ${release} was abandoned by ${actor} at ${decidedAt}.${runLink}`,
        text: truncateText(detailLines.join("\n")),
      },
      actions: [],
    };
  }

  if (approval.dispatchState === "pending") {
    const retryAt =
      approval.nextAttemptAt !== null
        ? ` Next retry at ${new Date(approval.nextAttemptAt).toISOString()}.`
        : "";
    const detail = approval.dispatchError ? ` (${errorText})` : "";
    return {
      name: RELEASE_CHECK_NAME,
      head_sha: approval.sha,
      status: "completed",
      conclusion: "neutral",
      output: {
        title: "Abandon dispatch scheduled",
        summary: `Abandonment of release ${release} was requested by ${actor} at ${decidedAt}. Dispatching abandon.yml is scheduled for retry${detail}.${retryAt}`,
        text: truncateText(
          [
            ...baseDetails,
            "- Dispatch state: pending",
            ...(approval.dispatchError ? [`- Cause: ${errorText}`] : []),
            ...(approval.nextAttemptAt !== null
              ? [
                  `- Next attempt: ${new Date(approval.nextAttemptAt).toISOString()}`,
                ]
              : []),
          ].join("\n"),
        ),
      },
      actions: [],
    };
  }

  const unconfirmed = approval.dispatchState === "unconfirmed";
  return {
    name: RELEASE_CHECK_NAME,
    head_sha: approval.sha,
    status: "completed",
    conclusion: "failure",
    output: {
      title: unconfirmed
        ? "Abandon dispatch unconfirmed"
        : "Abandon dispatch failed",
      summary: unconfirmed
        ? `Abandonment of release ${release} was requested by ${actor} at ${decidedAt}, but GitHub did not confirm the abandon.yml dispatch (${errorText}). Run abandon.yml by hand or press **Retry abandon**.`
        : `Abandonment of release ${release} was requested by ${actor} at ${decidedAt}, but dispatching abandon.yml failed (${errorText}). Run abandon.yml by hand or press **Retry abandon**.`,
      text: truncateText(
        [
          ...baseDetails,
          `- Dispatch state: ${approval.dispatchState}`,
          `- Cause: ${errorText}`,
        ].join("\n"),
      ),
    },
    actions: [ACTIONS.retryAbandon],
  };
}
