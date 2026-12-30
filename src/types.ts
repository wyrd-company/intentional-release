import type { RepositoryApprovals } from "./approvals.ts";
import type { Secret } from "./github/secrets.ts";
import type { RepositoryRegistrations } from "./registrations.ts";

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
  REPOSITORY_REGISTRATIONS: DurableObjectNamespace<RepositoryRegistrations>;
  REPOSITORY_APPROVALS: DurableObjectNamespace<RepositoryApprovals>;
}
