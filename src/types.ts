import type { RepositoryApprovals } from "./approvals.ts";
import type { Secret } from "./github/secrets.ts";
import type { RepositoryRegistrations } from "./registrations.ts";
import type { RepositoryTemplateUpdates } from "./template-updates.ts";

export interface ReleaseUnit {
  id: string;
  version: string;
  tag: string;
}

export interface PlanTarget {
  kind:
    | "github-release"
    | "npm"
    | "crates-io"
    | "pypi"
    | "nuget"
    | "homebrew"
    | "scoop"
    | "winget"
    | "chocolatey"
    | "github-action-major-tag"
    | "ghcr"
    | "devcontainer-feature"
    | "linux-packages";
  release_unit: string;
  follows: string[];
  consumer_path: Record<string, unknown>;
}

export interface LinuxPackagesPath {
  packages: string[];
  architectures: string[];
  apt?: { url: string; suite: string; component: string; key: string };
  rpm?: { repository_file: string };
  aur?: { packages: string[] };
}

export interface PlanHook {
  release_unit: string;
  follows: string[];
  tag_input?: string;
}

export interface PlanDeployTarget {
  kind: "cloudflare-worker" | "github-pages";
  release_unit: string;
}

export type Plan = {
  units: ReleaseUnit[];
  targets: Record<string, PlanTarget>;
  hooks?: Record<string, PlanHook>;
  workflows: Record<string, string>;
} & (
  | { deploy: PlanDeployTarget; environments: string[] }
  | { deploy?: never; environments?: [] }
);

export interface StagedFile {
  name: string;
  sha256: string;
}

export interface StagedFiles {
  targets: Record<string, { files: StagedFile[] }>;
}

export interface ApprovalRequest {
  release: string;
  plan: Plan;
  commit: string;
  staged: StagedFiles;
  draft_release_url?: string;
  release_notes?: string;
}

export interface AbandonRequest {
  release: string;
  commit: string;
}

export interface PromoteDispatchInputs {
  release: string;
  plan: string;
  commit: string;
  staged: string;
}

export interface AbandonDispatchInputs {
  release: string;
}

export type TemplateUpdateDispatchInputs =
  | { target_version: string; source?: "fanout" }
  | { session_id: string; dispatch_nonce: string };

export type TemplateUpdateSessionState =
  | "waiting_for_answers"
  | "dispatching"
  | "dispatched"
  | "dispatch_failed"
  | "pr_opened"
  | "conflicted"
  | "stale"
  | "superseded"
  | "failed"
  | "expired";

export type FanoutDispatchState =
  | "pending"
  | "sending"
  | "dispatched"
  | "failed"
  | "unconfirmed"
  | "unsubscribed"
  | "superseded";

export interface TemplateUpdateBatch {
  context?: Record<string, unknown>;
  schema: Record<string, unknown>;
  messages?: Array<string | { text?: string }>;
  errors?: Record<string, string>;
}

export interface TemplateUpdateSessionView {
  sessionId: string;
  repositoryId: number;
  repositoryFullName: string;
  repositoryOwnerId: number;
  targetVersion: string;
  targetCommit: string;
  installedVersion: string;
  formalTemplate: string;
  baseSha: string;
  tohaRecordSha256: string;
  round: number;
  state: TemplateUpdateSessionState;
  dispatchState: DispatchState;
  dispatchRunId: number | null;
  dispatchRunUrl: string | null;
  dispatchError: string | null;
  currentBatch: TemplateUpdateBatch;
  accumulatedAnswers: Record<string, unknown>;
  lastSubmittedAnswers: Record<string, unknown>;
  answeredByLogin: string | null;
  answeredById: number | null;
  prUrl: string | null;
  prNumber: number | null;
  issueUrl: string | null;
  changes: unknown;
  conflictedFiles: unknown[];
  detail: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const LOOKUP_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export interface TemplateUpdateSessionRpcRecord {
  sessionId: string;
  repositoryId: number;
  repositoryFullName: string;
  repositoryOwnerId: number;
  targetVersion: string;
  targetCommit: string;
  installedVersion: string;
  formalTemplate: string;
  baseSha: string;
  tohaRecordSha256: string;
  round: number;
  state: TemplateUpdateSessionState;
  dispatchState: DispatchState;
  dispatchRunId: number | null;
  dispatchRunUrl: string | null;
  dispatchError: string | null;
  currentBatchJson: string;
  accumulatedAnswersJson: string;
  lastSubmittedAnswersJson: string;
  answeredByLogin: string | null;
  answeredById: number | null;
  prUrl: string | null;
  prNumber: number | null;
  issueUrl: string | null;
  changesJson: string | null;
  conflictedFilesJson: string | null;
  detail: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export function hydrateSessionView(
  rec: TemplateUpdateSessionRpcRecord,
): TemplateUpdateSessionView {
  const parse = <T>(raw: string | null | undefined, fallback: T): T => {
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };
  return {
    sessionId: rec.sessionId,
    repositoryId: rec.repositoryId,
    repositoryFullName: rec.repositoryFullName,
    repositoryOwnerId: rec.repositoryOwnerId,
    targetVersion: rec.targetVersion,
    targetCommit: rec.targetCommit,
    installedVersion: rec.installedVersion,
    formalTemplate: rec.formalTemplate,
    baseSha: rec.baseSha,
    tohaRecordSha256: rec.tohaRecordSha256,
    round: rec.round,
    state: rec.state,
    dispatchState: rec.dispatchState,
    dispatchRunId: rec.dispatchRunId,
    dispatchRunUrl: rec.dispatchRunUrl,
    dispatchError: rec.dispatchError,
    currentBatch: parse<TemplateUpdateBatch>(rec.currentBatchJson, {
      schema: { type: "object", properties: {} },
    }),
    accumulatedAnswers: parse<Record<string, unknown>>(
      rec.accumulatedAnswersJson,
      {},
    ),
    lastSubmittedAnswers: parse<Record<string, unknown>>(
      rec.lastSubmittedAnswersJson,
      {},
    ),
    answeredByLogin: rec.answeredByLogin,
    answeredById: rec.answeredById,
    prUrl: rec.prUrl,
    prNumber: rec.prNumber,
    issueUrl: rec.issueUrl,
    changes: parse<unknown>(rec.changesJson, []),
    conflictedFiles: parse<unknown[]>(rec.conflictedFilesJson, []),
    detail: rec.detail,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    expiresAt: rec.expiresAt,
  };
}

export interface FanoutDispatchView {
  version: string;
  tagName: string;
  dispatchState: FanoutDispatchState;
  dispatchAttempts: number;
  dispatchError: string | null;
  updatedAt: number;
}

export interface WorkflowProvenance {
  workflow_ref: string;
  ref: string;
  sha: string;
  run_id: string;
  run_attempt: string;
  actor: string;
}

export type RefusalError =
  | "invalid-message"
  | "payload-too-large"
  | "unauthenticated"
  | "account-not-allowed"
  | "unregistered-repository"
  | "workflow-not-allowed"
  | "approval-conflict";

export type ApprovalState = "waiting" | "approved" | "abandoned";

export type DispatchState =
  "none" | "pending" | "sending" | "dispatched" | "failed" | "unconfirmed";

export type NotificationState = "none" | "pending" | "sent" | "failed";

export type ButtonAction = "approve" | "abandon" | "retry";

export interface Actor {
  login: string;
  id: number;
}

export interface ApprovalRecord {
  release: string;
  repositoryId: number;
  repositoryOwnerId: number;
  sha: string;
  commitSha: string;
  planJson: string;
  stagedJson: string;
  buildRunId: number;
  draftReleaseUrl?: string | null;
  releaseNotes?: string | null;
  state: ApprovalState;
  dispatchState: DispatchState;
  dispatchAttempts: number;
  nextAttemptAt: number | null;
  dispatchError: string | null;
  dispatchRunId: number | null;
  dispatchRunUrl: string | null;
  requestedAt: string;
  decidedByLogin: string | null;
  decidedById: number | null;
  decidedAt: string | null;
  checkRunId: number | null;
  checkRunDirty: boolean;
  notificationState?: NotificationState;
  notifiedAt?: string | null;
}

export interface ApprovalServiceEnv {
  VERSION: WorkerVersionMetadata;
  GITHUB_APP_ID: Secret;
  GITHUB_APP_PRIVATE_KEY: Secret;
  GITHUB_WEBHOOK_SECRET: Secret;
  ALLOWED_GITHUB_ACCOUNT_IDS?: string;
  APPROVAL_NOTIFICATION_WEBHOOK_URL?: Secret;
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  OTEL_EXPORTER_OTLP_HEADERS?: Secret;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: Secret;
  SESSION_SIGNING_KEY?: Secret;
  TEMPLATE_RELEASE_WEBHOOK_SECRET?: Secret;
  TEMPLATE_SOURCE_REPOSITORY_ID?: string;
  TEMPLATE_RELEASE_COOLDOWN_SECONDS?: string;
  REPOSITORY_REGISTRATIONS: DurableObjectNamespace<RepositoryRegistrations>;
  REPOSITORY_APPROVALS: DurableObjectNamespace<RepositoryApprovals>;
  REPOSITORY_TEMPLATE_UPDATES?: DurableObjectNamespace<RepositoryTemplateUpdates>;
}
