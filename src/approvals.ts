import { DurableObject } from "cloudflare:workers";
import { isAccountAllowed } from "./allowlist.ts";
import { DependencyFailure, logDependencyFailure } from "./failures.ts";
import { createGitHubApp, GitHubRateLimit } from "./github/app.ts";
import { buildCheckRunPayload } from "./github/release-check.ts";
import { readOptionalSecret } from "./github/secrets.ts";
import {
  buildApprovalWaitingNotification,
  sendApprovalNotification,
} from "./notifications.ts";
import {
  exportSpan,
  parseTraceparent,
  releaseTraceId,
  SPAN_CLIENT,
  type Span,
  startSpan,
  type TraceContext,
  traced,
} from "./telemetry.ts";
import type {
  AbandonDispatchInputs,
  Actor,
  ApprovalRecord,
  ApprovalServiceEnv,
  ApprovalState,
  ButtonAction,
  DispatchState,
  NotificationState,
  PromoteDispatchInputs,
} from "./types.ts";

const DISPATCH_TIMEOUT_MS = 10_000;
const CHECK_RUN_TIMEOUT_MS = 10_000;
const NOTIFICATION_TIMEOUT_MS = 10_000;
const MAX_DISPATCH_ATTEMPTS = 5;
const MAX_NOTIFICATION_ATTEMPTS = 3;
const INITIAL_BACKOFF_MS = 15_000;
const MAX_DISPATCH_BACKOFF_MS = 5 * 60_000;
const MAX_CHECK_RUN_BACKOFF_MS = 15 * 60_000;
const MAX_NOTIFICATION_BACKOFF_MS = 5 * 60_000;

interface ApprovalRow extends Record<string, SqlStorageValue> {
  release: string;
  repository_id: number;
  repository_owner_id: number;
  repository_full_name: string | null;
  sha: string;
  commit_sha: string;
  plan_json: string;
  staged_json: string;
  build_run_id: number;
  draft_release_url: string | null;
  release_notes: string | null;
  traceparent: string | null;
  state: ApprovalState;
  dispatch_state: DispatchState;
  dispatch_attempts: number;
  next_attempt_at: number | null;
  dispatch_error: string | null;
  dispatch_run_id: number | null;
  dispatch_run_url: string | null;
  requested_at: string;
  decided_by_login: string | null;
  decided_by_id: number | null;
  decided_at: string | null;
  check_run_id: number | null;
  check_run_dirty: number;
  check_run_attempts: number;
  check_run_next_attempt_at: number | null;
  notification_state: NotificationState;
  notification_attempts: number;
  notification_next_attempt_at: number | null;
  notified_at: string | null;
}

export interface RequestApprovalInput {
  release: string;
  repositoryId: number;
  repositoryOwnerId: number;
  repositoryFullName?: string;
  sha: string;
  commitSha: string;
  planJson: string;
  stagedJson: string;
  buildRunId: number;
  draftReleaseUrl?: string;
  releaseNotes?: string;
  traceparent?: string;
}

export interface AbandonWorkflowInput {
  release: string;
  commit: string;
  actor: string;
}

export interface ButtonActionInput {
  deliveryId: string;
  checkRunId: number;
  action: ButtonAction;
  actor: Actor;
}

export type CheckRunInspection =
  | { status: "duplicate" }
  | { status: "unknown" }
  | {
      status: "current";
      release: string;
      state: ApprovalState;
      dispatchState: DispatchState;
      traceparent?: string;
    };

function toRecord(row: ApprovalRow): ApprovalRecord {
  return {
    release: row.release,
    repositoryId: row.repository_id,
    repositoryOwnerId: row.repository_owner_id,
    sha: row.sha,
    commitSha: row.commit_sha,
    planJson: row.plan_json,
    stagedJson: row.staged_json,
    buildRunId: row.build_run_id,
    draftReleaseUrl: row.draft_release_url,
    releaseNotes: row.release_notes,
    state: row.state,
    dispatchState: row.dispatch_state,
    dispatchAttempts: row.dispatch_attempts,
    nextAttemptAt: row.next_attempt_at,
    dispatchError: row.dispatch_error,
    dispatchRunId: row.dispatch_run_id,
    dispatchRunUrl: row.dispatch_run_url,
    requestedAt: row.requested_at,
    decidedByLogin: row.decided_by_login,
    decidedById: row.decided_by_id,
    decidedAt: row.decided_at,
    checkRunId: row.check_run_id,
    checkRunDirty: row.check_run_dirty === 1,
    notificationState: row.notification_state,
    notifiedAt: row.notified_at,
  };
}

export function backoffDelay(
  attempt: number,
  maxDelayMs: number,
  rateLimit?: GitHubRateLimit,
): number {
  const exponential = Math.min(
    INITIAL_BACKOFF_MS * 2 ** Math.max(0, attempt - 1),
    maxDelayMs,
  );
  if (!rateLimit) return exponential;
  const retryAfterMs = Math.max(1_000, rateLimit.retryAfterSeconds * 1_000);
  return rateLimit.retryAfterPresent
    ? retryAfterMs
    : Math.max(retryAfterMs, exponential);
}

function sanitizedCause(error: unknown, fallback: string): string {
  return error instanceof DependencyFailure ? error.message : fallback;
}

function isTerminal(row: Pick<ApprovalRow, "state" | "dispatch_state">) {
  return (
    (row.state === "approved" || row.state === "abandoned") &&
    row.dispatch_state === "dispatched"
  );
}

function canApplyButton(
  row: Pick<ApprovalRow, "state" | "dispatch_state">,
  action: ButtonAction,
): boolean {
  if (action === "approve") {
    return row.state === "waiting";
  }
  if (action === "abandon") {
    return (
      row.state === "waiting" ||
      (row.state === "approved" &&
        (row.dispatch_state === "failed" ||
          row.dispatch_state === "unconfirmed"))
    );
  }
  // action === "retry"
  return (
    (row.state === "approved" || row.state === "abandoned") &&
    (row.dispatch_state === "failed" || row.dispatch_state === "unconfirmed")
  );
}

export class RepositoryApprovals extends DurableObject<ApprovalServiceEnv> {
  private readonly sql = this.ctx.storage.sql;
  #turns: Promise<unknown> = Promise.resolve();
  #inFlightNotifications = new Set<string>();

  constructor(ctx: DurableObjectState, env: ApprovalServiceEnv) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS approvals (
        release TEXT PRIMARY KEY,
        repository_id INTEGER NOT NULL,
        repository_owner_id INTEGER NOT NULL,
        repository_full_name TEXT,
        sha TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        plan_json TEXT NOT NULL,
        staged_json TEXT NOT NULL,
        build_run_id INTEGER NOT NULL,
        draft_release_url TEXT,
        release_notes TEXT,
        traceparent TEXT,
        state TEXT NOT NULL,
        dispatch_state TEXT NOT NULL,
        dispatch_attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER,
        dispatch_error TEXT,
        dispatch_run_id INTEGER,
        dispatch_run_url TEXT,
        requested_at TEXT NOT NULL,
        decided_by_login TEXT,
        decided_by_id INTEGER,
        decided_at TEXT,
        check_run_id INTEGER,
        check_run_dirty INTEGER NOT NULL DEFAULT 1,
        check_run_attempts INTEGER NOT NULL DEFAULT 0,
        check_run_next_attempt_at INTEGER,
        notification_state TEXT NOT NULL DEFAULT 'none',
        notification_attempts INTEGER NOT NULL DEFAULT 0,
        notification_next_attempt_at INTEGER,
        notified_at TEXT
      );
      CREATE INDEX IF NOT EXISTS approvals_by_sha ON approvals(sha);
      CREATE TABLE IF NOT EXISTS check_runs (
        check_run_id INTEGER PRIMARY KEY,
        release TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS applied_deliveries (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL
      );
    `);

    const existingColumns = new Set(
      this.sql
        .exec<{ name: string }>("PRAGMA table_info(approvals)")
        .toArray()
        .map((column) => column.name),
    );
    const migrations: [string, string][] = [
      ["repository_full_name", "TEXT"],
      ["draft_release_url", "TEXT"],
      ["release_notes", "TEXT"],
      ["traceparent", "TEXT"],
      ["notification_state", "TEXT NOT NULL DEFAULT 'none'"],
      ["notification_attempts", "INTEGER NOT NULL DEFAULT 0"],
      ["notification_next_attempt_at", "INTEGER"],
      ["notified_at", "TEXT"],
    ];
    for (const [column, definition] of migrations) {
      if (!existingColumns.has(column)) {
        this.sql.exec(
          `ALTER TABLE approvals ADD COLUMN ${column} ${definition}`,
        );
      }
    }
  }

  #serially<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.#turns.then(work, work);
    this.#turns = turn.catch(() => undefined);
    return turn;
  }

  // The trace of the request that asked for the approval or, for one recorded
  // before the service traced, the release's own.
  async #traceOf(row: ApprovalRow): Promise<TraceContext> {
    return (
      parseTraceparent(row.traceparent) ?? {
        traceId: await releaseTraceId(
          row.repository_id,
          row.commit_sha,
          row.release,
        ),
      }
    );
  }

  async #startSpan(
    row: ApprovalRow,
    name: string,
    start?: number,
  ): Promise<Span | undefined> {
    const span = startSpan(this.env, name, undefined, start);
    if (!span) return;
    span.context = await this.#traceOf(row);
    span.set({
      "repository.id": row.repository_id,
      ...(row.repository_full_name && {
        "repository.full_name": row.repository_full_name,
      }),
      "release.tag": row.release,
      "release.commit": row.commit_sha,
    });
    return span;
  }

  // The time a release waited for a person, once someone decides.
  async #traceWait(
    row: ApprovalRow,
    state: ApprovalState,
    decidedAt: number,
  ): Promise<void> {
    if (row.state !== "waiting") return;
    const span = await this.#startSpan(
      row,
      "approval.wait",
      Date.parse(row.requested_at),
    );
    span?.set({ "approval.state": state });
    span?.end(decidedAt);
    exportSpan(this.env, this.ctx, span);
  }

  async #scheduleNextAlarm(now: number): Promise<void> {
    const candidates: number[] = [];
    const [dispatchAndCheck] = this.sql
      .exec<{ next_at: number | null }>(
        `SELECT MIN(next_at) AS next_at FROM (
           SELECT COALESCE(next_attempt_at, ?) AS next_at
             FROM approvals
             WHERE dispatch_state = 'pending'
           UNION ALL
           SELECT COALESCE(check_run_next_attempt_at, ?) AS next_at
             FROM approvals
             WHERE check_run_dirty = 1 AND dispatch_state != 'sending'
         )`,
        now,
        now,
      )
      .toArray();
    if (typeof dispatchAndCheck?.next_at === "number") {
      candidates.push(dispatchAndCheck.next_at);
    }
    const pendingNotifications = this.sql
      .exec<{ release: string; next_at: number | null }>(
        `SELECT release, COALESCE(notification_next_attempt_at, ?) AS next_at
           FROM approvals
           WHERE state = 'waiting'
             AND check_run_id IS NOT NULL
             AND notification_state = 'pending'`,
        now,
      )
      .toArray();
    for (const row of pendingNotifications) {
      if (
        !this.#inFlightNotifications.has(row.release) &&
        typeof row.next_at === "number"
      ) {
        candidates.push(row.next_at);
      }
    }
    if (candidates.length > 0) {
      await this.ctx.storage.setAlarm(Math.min(...candidates));
    }
  }

  requestApproval(
    input: RequestApprovalInput,
  ): Promise<{ outcome: "accepted" | "conflict" }> {
    return this.#serially(async () => {
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      let shouldSchedule = false;

      const outcome = this.ctx.storage.transactionSync(
        (): "accepted" | "conflict" => {
          const existing = this.sql
            .exec<ApprovalRow>(
              "SELECT * FROM approvals WHERE release = ?",
              input.release,
            )
            .toArray()[0];

          if (existing) {
            const identical =
              existing.sha === input.sha &&
              existing.commit_sha === input.commitSha &&
              existing.plan_json === input.planJson &&
              existing.staged_json === input.stagedJson;
            if (!identical) return "conflict";
            if (existing.check_run_dirty === 1) shouldSchedule = true;
            return "accepted";
          }

          this.sql.exec(
            `INSERT INTO approvals (
               release, repository_id, repository_owner_id, repository_full_name,
               sha, commit_sha, plan_json, staged_json, build_run_id,
               draft_release_url, release_notes, traceparent,
               state, dispatch_state,
               dispatch_attempts, next_attempt_at, dispatch_error,
               dispatch_run_id, dispatch_run_url, requested_at,
               decided_by_login, decided_by_id, decided_at,
               check_run_id, check_run_dirty, check_run_attempts,
               check_run_next_attempt_at,
               notification_state, notification_attempts,
               notification_next_attempt_at, notified_at
             ) VALUES (
               ?, ?, ?, ?,
               ?, ?, ?, ?, ?,
               ?, ?, ?,
               'waiting', 'none',
               0, NULL, NULL,
               NULL, NULL, ?,
               NULL, NULL, NULL,
               NULL, 1, 0,
               NULL,
               'none', 0,
               NULL, NULL
             )`,
            input.release,
            input.repositoryId,
            input.repositoryOwnerId,
            input.repositoryFullName ?? null,
            input.sha,
            input.commitSha,
            input.planJson,
            input.stagedJson,
            input.buildRunId,
            input.draftReleaseUrl ?? null,
            input.releaseNotes ?? null,
            input.traceparent ?? null,
            nowIso,
          );
          shouldSchedule = true;
          return "accepted";
        },
      );

      if (shouldSchedule) {
        await this.#scheduleNextAlarm(now);
      }
      return { outcome };
    });
  }

  abandonFromWorkflow(
    input: AbandonWorkflowInput,
  ): Promise<{ matched: boolean; traceparent?: string }> {
    return this.#serially(async () => {
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      let shouldSchedule = false;

      const row = this.ctx.storage.transactionSync(() => {
        const existing =
          this.sql
            .exec<ApprovalRow>(
              "SELECT * FROM approvals WHERE release = ?",
              input.release,
            )
            .toArray()[0] ??
          this.sql
            .exec<ApprovalRow>(
              "SELECT * FROM approvals WHERE sha = ? ORDER BY requested_at DESC LIMIT 1",
              input.commit,
            )
            .toArray()[0];

        if (!existing || isTerminal(existing)) return existing;

        this.sql.exec(
          `UPDATE approvals
           SET state = 'abandoned',
               dispatch_state = 'dispatched',
               dispatch_error = NULL,
               dispatch_run_id = NULL,
               dispatch_run_url = NULL,
               next_attempt_at = NULL,
               decided_by_login = ?,
               decided_by_id = NULL,
               decided_at = ?,
               check_run_dirty = 1,
               check_run_attempts = 0,
               check_run_next_attempt_at = NULL,
               notification_state = CASE
                 WHEN notification_state = 'pending' THEN 'none'
                 ELSE notification_state
               END,
               notification_next_attempt_at = NULL
           WHERE release = ?`,
          input.actor,
          nowIso,
          existing.release,
        );
        shouldSchedule = true;
        return existing;
      });

      if (row && shouldSchedule) {
        await this.#scheduleNextAlarm(now);
        await this.#traceWait(row, "abandoned", now);
      }
      return {
        matched: row !== undefined,
        ...(row?.traceparent ? { traceparent: row.traceparent } : {}),
      };
    });
  }

  inspectCheckRun(
    checkRunId: number,
    deliveryId: string,
  ): Promise<CheckRunInspection> {
    return this.#serially(async () => {
      const duplicate = this.sql
        .exec("SELECT id FROM applied_deliveries WHERE id = ?", deliveryId)
        .toArray();
      if (duplicate.length > 0) {
        return { status: "duplicate" };
      }

      const [match] = this.sql
        .exec<{
          release: string;
          state: ApprovalState;
          dispatch_state: DispatchState;
          traceparent: string | null;
        }>(
          `SELECT a.release, a.state, a.dispatch_state, a.traceparent
           FROM check_runs c
           JOIN approvals a ON a.release = c.release AND a.check_run_id = c.check_run_id
           WHERE c.check_run_id = ?`,
          checkRunId,
        )
        .toArray();
      if (!match) return { status: "unknown" };
      return {
        status: "current",
        release: match.release,
        state: match.state,
        dispatchState: match.dispatch_state,
        ...(match.traceparent ? { traceparent: match.traceparent } : {}),
      };
    });
  }

  applyButtonAction(
    input: ButtonActionInput,
  ): Promise<{ outcome: "applied" | "duplicate" | "ignored" }> {
    return this.#serially(async () => {
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      let decided: ApprovalRow | undefined;

      const outcome = this.ctx.storage.transactionSync(
        (): "applied" | "duplicate" | "ignored" => {
          const duplicate = this.sql
            .exec(
              "SELECT id FROM applied_deliveries WHERE id = ?",
              input.deliveryId,
            )
            .toArray();
          if (duplicate.length > 0) return "duplicate";

          const [row] = this.sql
            .exec<ApprovalRow>(
              `SELECT a.*
               FROM check_runs c
               JOIN approvals a ON a.release = c.release AND a.check_run_id = c.check_run_id
               WHERE c.check_run_id = ?`,
              input.checkRunId,
            )
            .toArray();
          if (!row || !canApplyButton(row, input.action)) {
            return "ignored";
          }
          decided = row;

          if (input.action === "approve") {
            this.sql.exec(
              `UPDATE approvals
               SET state = 'approved',
                   dispatch_state = 'pending',
                   dispatch_attempts = 0,
                   next_attempt_at = ?,
                   dispatch_error = NULL,
                   dispatch_run_id = NULL,
                   dispatch_run_url = NULL,
                   decided_by_login = ?,
                   decided_by_id = ?,
                   decided_at = ?,
                   check_run_dirty = 1,
                   check_run_attempts = 0,
                   check_run_next_attempt_at = NULL,
                   notification_state = CASE
                     WHEN notification_state = 'pending' THEN 'none'
                     ELSE notification_state
                   END,
                   notification_next_attempt_at = NULL
               WHERE release = ?`,
              now,
              input.actor.login,
              input.actor.id,
              nowIso,
              row.release,
            );
          } else if (input.action === "abandon") {
            this.sql.exec(
              `UPDATE approvals
               SET state = 'abandoned',
                   dispatch_state = 'pending',
                   dispatch_attempts = 0,
                   next_attempt_at = ?,
                   dispatch_error = NULL,
                   dispatch_run_id = NULL,
                   dispatch_run_url = NULL,
                   decided_by_login = ?,
                   decided_by_id = ?,
                   decided_at = ?,
                   check_run_dirty = 1,
                   check_run_attempts = 0,
                   check_run_next_attempt_at = NULL,
                   notification_state = CASE
                     WHEN notification_state = 'pending' THEN 'none'
                     ELSE notification_state
                   END,
                   notification_next_attempt_at = NULL
               WHERE release = ?`,
              now,
              input.actor.login,
              input.actor.id,
              nowIso,
              row.release,
            );
          } else {
            this.sql.exec(
              `UPDATE approvals
               SET dispatch_state = 'pending',
                   dispatch_attempts = 0,
                   next_attempt_at = ?,
                   dispatch_error = NULL,
                   dispatch_run_id = NULL,
                   dispatch_run_url = NULL,
                   check_run_dirty = 1,
                   check_run_attempts = 0,
                   check_run_next_attempt_at = NULL
               WHERE release = ?`,
              now,
              row.release,
            );
          }

          this.sql.exec(
            "INSERT INTO applied_deliveries (id, at) VALUES (?, ?)",
            input.deliveryId,
            nowIso,
          );
          return "applied";
        },
      );

      if (outcome === "applied") {
        await this.#scheduleNextAlarm(now);
        if (decided) {
          await this.#traceWait(
            decided,
            input.action === "abandon" ? "abandoned" : "approved",
            now,
          );
        }
      }
      return { outcome };
    });
  }

  getApproval(release: string): Promise<ApprovalRecord | undefined> {
    return this.#serially(async () => {
      const [row] = this.sql
        .exec<ApprovalRow>("SELECT * FROM approvals WHERE release = ?", release)
        .toArray();
      return row ? toRecord(row) : undefined;
    });
  }

  async #processDispatch(row: ApprovalRow): Promise<void> {
    const app = createGitHubApp(this.env);
    const markFailed = (error: string, attempts = row.dispatch_attempts) => {
      this.sql.exec(
        `UPDATE approvals
         SET dispatch_state = 'failed',
             dispatch_attempts = ?,
             next_attempt_at = NULL,
             dispatch_error = ?,
             check_run_dirty = 1,
             check_run_attempts = 0,
             check_run_next_attempt_at = NULL
         WHERE release = ?`,
        attempts,
        error,
        row.release,
      );
    };
    const markUnconfirmed = (error: string, attempts: number) => {
      this.sql.exec(
        `UPDATE approvals
         SET dispatch_state = 'unconfirmed',
             dispatch_attempts = ?,
             next_attempt_at = NULL,
             dispatch_error = ?,
             check_run_dirty = 1,
             check_run_attempts = 0,
             check_run_next_attempt_at = NULL
         WHERE release = ?`,
        attempts,
        error,
        row.release,
      );
    };
    const scheduleRetry = (error: string, rateLimit?: GitHubRateLimit) => {
      const attempts = row.dispatch_attempts + 1;
      if (attempts >= MAX_DISPATCH_ATTEMPTS) {
        markFailed(error, attempts);
        return;
      }
      const delay = backoffDelay(attempts, MAX_DISPATCH_BACKOFF_MS, rateLimit);
      this.sql.exec(
        `UPDATE approvals
         SET dispatch_state = 'pending',
             dispatch_attempts = ?,
             next_attempt_at = ?,
             dispatch_error = ?
         WHERE release = ?`,
        attempts,
        Date.now() + delay,
        error,
        row.release,
      );
    };

    if (
      !isAccountAllowed(
        this.env.ALLOWED_GITHUB_ACCOUNT_IDS,
        row.repository_owner_id,
      )
    ) {
      markFailed(
        `This Intentional Release service does not serve GitHub account ${row.repository_owner_id}.`,
      );
      return;
    }

    const registration = await this.env.REPOSITORY_REGISTRATIONS.getByName(
      "github",
    ).getRegistration(row.repository_id);
    if (
      !registration ||
      registration.repositoryId !== row.repository_id ||
      registration.repositoryOwnerId !== row.repository_owner_id
    ) {
      markFailed("No matching GitHub App registration for the repository.");
      return;
    }

    // Read-only preparation runs BEFORE persisting `dispatch_state = 'sending'`.
    let prepared: Awaited<ReturnType<typeof app.prepareDispatch>>;
    try {
      prepared = await app.prepareDispatch(
        registration,
        AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
      );
    } catch (error) {
      logDependencyFailure(
        "Approval dispatch preparation failed",
        "prepare dispatch",
        error,
      );
      if (error instanceof GitHubRateLimit) {
        scheduleRetry("GitHub rate limited dispatch preparation.", error);
      } else {
        scheduleRetry(
          sanitizedCause(error, "Could not prepare GitHub workflow dispatch."),
        );
      }
      return;
    }
    if (!prepared) {
      markFailed("The repository registration no longer matches GitHub.");
      return;
    }

    const isApprove = row.state === "approved";
    const workflow = isApprove ? "promote.yml" : "abandon.yml";
    const ref = isApprove
      ? `refs/tags/${row.release}`
      : `refs/heads/${prepared.defaultBranch}`;
    const inputs: PromoteDispatchInputs | AbandonDispatchInputs = isApprove
      ? {
          release: row.release,
          plan: row.plan_json,
          commit: row.commit_sha,
          staged: row.staged_json,
        }
      : { release: row.release };

    // Write-ahead persistence: commit `sending` to SQLite before the outbound
    // POST so an interrupted alarm transitions to `unconfirmed` without retry.
    const claimed = this.sql.exec(
      `UPDATE approvals
       SET dispatch_state = 'sending',
           next_attempt_at = NULL
       WHERE release = ? AND dispatch_state = 'pending'`,
      row.release,
    );
    if (claimed.rowsWritten === 0) return;

    try {
      const result = await app.sendWorkflowDispatch({
        token: prepared.token,
        fullName: prepared.fullName,
        workflow,
        ref,
        inputs,
        signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
      });

      if (result.outcome === "dispatched") {
        this.sql.exec(
          `UPDATE approvals
           SET dispatch_state = 'dispatched',
               dispatch_attempts = ?,
               dispatch_run_id = ?,
               dispatch_run_url = ?,
               dispatch_error = NULL,
               next_attempt_at = NULL,
               check_run_dirty = 1,
               check_run_attempts = 0,
               check_run_next_attempt_at = NULL
           WHERE release = ? AND dispatch_state = 'sending'`,
          row.dispatch_attempts + 1,
          result.runId,
          result.runUrl,
          row.release,
        );
        return;
      }

      if (result.outcome === "failed") {
        markFailed(result.error, row.dispatch_attempts + 1);
        return;
      }

      markUnconfirmed(result.error, row.dispatch_attempts + 1);
    } catch (error) {
      if (error instanceof GitHubRateLimit) {
        scheduleRetry("GitHub rate limited the workflow dispatch.", error);
        return;
      }
      logDependencyFailure(
        "Approval workflow dispatch failed",
        "workflow dispatch",
        error,
      );
      markUnconfirmed(
        sanitizedCause(error, "No confirmed GitHub response."),
        row.dispatch_attempts + 1,
      );
    }
  }

  async #syncCheckRun(row: ApprovalRow): Promise<void> {
    const clearDirty = () => {
      this.sql.exec(
        `UPDATE approvals
         SET check_run_dirty = 0,
             check_run_next_attempt_at = NULL
         WHERE release = ?`,
        row.release,
      );
    };

    if (
      !isAccountAllowed(
        this.env.ALLOWED_GITHUB_ACCOUNT_IDS,
        row.repository_owner_id,
      )
    ) {
      clearDirty();
      return;
    }

    const registration = await this.env.REPOSITORY_REGISTRATIONS.getByName(
      "github",
    ).getRegistration(row.repository_id);
    if (
      !registration ||
      registration.repositoryId !== row.repository_id ||
      registration.repositoryOwnerId !== row.repository_owner_id
    ) {
      clearDirty();
      return;
    }

    const app = createGitHubApp(this.env);
    const approval = toRecord(row);
    try {
      const result = await app.createCheckRun(
        registration,
        (fullName) => buildCheckRunPayload(fullName, approval),
        AbortSignal.timeout(CHECK_RUN_TIMEOUT_MS),
      );

      if (result.outcome === "created") {
        this.ctx.storage.transactionSync(() => {
          this.sql.exec(
            "DELETE FROM check_runs WHERE release = ?",
            row.release,
          );
          this.sql.exec(
            "INSERT INTO check_runs (check_run_id, release) VALUES (?, ?)",
            result.checkRunId,
            row.release,
          );
          this.sql.exec(
            `UPDATE approvals
             SET check_run_id = ?,
                 check_run_dirty = 0,
                 check_run_attempts = 0,
                 check_run_next_attempt_at = NULL,
                 repository_full_name = ?,
                 notification_state = CASE
                   WHEN state = 'waiting' AND notification_state = 'none' AND notified_at IS NULL
                   THEN 'pending'
                   ELSE notification_state
                 END
             WHERE release = ?`,
            result.checkRunId,
            result.fullName,
            row.release,
          );
        });
        return;
      }

      logDependencyFailure(
        "Release check creation stopped",
        "check run",
        new DependencyFailure(
          result.outcome === "refused"
            ? result.error
            : "Repository registration no longer matches GitHub",
        ),
      );
      clearDirty();
    } catch (error) {
      logDependencyFailure("Release check creation failed", "check run", error);
      const attempts = row.check_run_attempts + 1;
      const delay = backoffDelay(
        attempts,
        MAX_CHECK_RUN_BACKOFF_MS,
        error instanceof GitHubRateLimit ? error : undefined,
      );
      this.sql.exec(
        `UPDATE approvals
         SET check_run_attempts = ?,
             check_run_next_attempt_at = ?
         WHERE release = ?`,
        attempts,
        Date.now() + delay,
        row.release,
      );
    }
  }

  // Runs one piece of an alarm's work for a release in a span, and says in the
  // span where the release then stands.
  async #tracedWork(
    parent: Span | undefined,
    name: string,
    row: ApprovalRow,
    work: () => Promise<void>,
  ): Promise<void> {
    await traced(
      parent,
      name,
      async (span) => {
        await work();
        if (!span) return;
        const [after] = this.sql
          .exec<
            Pick<ApprovalRow, "state" | "dispatch_state" | "check_run_dirty">
          >(
            "SELECT state, dispatch_state, check_run_dirty FROM approvals WHERE release = ?",
            row.release,
          )
          .toArray();
        if (!after) return;
        span.set({
          "approval.state": after.state,
          "dispatch.state": after.dispatch_state,
        });
        const problem =
          name === "github.workflow_dispatch"
            ? after.dispatch_state !== "dispatched" && after.dispatch_state
            : after.check_run_dirty === 1 && "not_created";
        if (problem) span.fail(problem);
      },
      SPAN_CLIENT,
    );
  }

  async #deliverNotificationOutsideLock(
    row: ApprovalRow,
    span: Span | undefined,
  ): Promise<void> {
    try {
      let webhookUrl: string | undefined;
      try {
        webhookUrl = await readOptionalSecret(
          this.env.APPROVAL_NOTIFICATION_WEBHOOK_URL,
        );
      } catch (error) {
        logDependencyFailure(
          "Approval notification configuration failed",
          "notification secret",
          error,
        );
        await this.#serially(async () => {
          this.sql.exec(
            `UPDATE approvals
             SET notification_state = 'failed',
                 notification_next_attempt_at = NULL
             WHERE release = ? AND state = 'waiting' AND notification_state = 'pending'`,
            row.release,
          );
        });
        return;
      }

      if (!webhookUrl) {
        await this.#serially(async () => {
          this.sql.exec(
            `UPDATE approvals
             SET notification_state = 'none',
                 notification_next_attempt_at = NULL
             WHERE release = ? AND state = 'waiting' AND notification_state = 'pending'`,
            row.release,
          );
        });
        return;
      }

      if (!row.check_run_id || !row.repository_full_name) {
        await this.#serially(async () => {
          this.sql.exec(
            `UPDATE approvals
             SET notification_state = 'failed',
                 notification_next_attempt_at = NULL
             WHERE release = ? AND state = 'waiting' AND notification_state = 'pending'`,
            row.release,
          );
        });
        return;
      }

      const payload = buildApprovalWaitingNotification({
        fullName: row.repository_full_name,
        release: row.release,
        commitSha: row.commit_sha,
        checkRunId: row.check_run_id,
        buildRunId: row.build_run_id,
        draftReleaseUrl: row.draft_release_url,
        releaseNotes: row.release_notes,
      });
      const url = webhookUrl;
      const result = await traced(
        span,
        "notification.send",
        async (sending) => {
          const sent = await sendApprovalNotification(
            url,
            payload,
            AbortSignal.timeout(NOTIFICATION_TIMEOUT_MS),
          );
          if (sent.outcome !== "sent") sending?.fail(sent.outcome);
          return sent;
        },
        SPAN_CLIENT,
      );
      const attempts = row.notification_attempts + 1;

      await this.#serially(async () => {
        if (result.outcome === "sent") {
          this.sql.exec(
            `UPDATE approvals
             SET notification_state = 'sent',
                 notification_attempts = ?,
                 notification_next_attempt_at = NULL,
                 notified_at = ?
             WHERE release = ? AND state = 'waiting' AND notification_state = 'pending'`,
            attempts,
            new Date().toISOString(),
            row.release,
          );
          return;
        }

        logDependencyFailure(
          "Approval notification delivery failed",
          "approval notification",
          new DependencyFailure(result.error),
        );

        if (
          result.outcome === "refused" ||
          attempts >= MAX_NOTIFICATION_ATTEMPTS
        ) {
          this.sql.exec(
            `UPDATE approvals
             SET notification_state = 'failed',
                 notification_attempts = ?,
                 notification_next_attempt_at = NULL
             WHERE release = ? AND state = 'waiting' AND notification_state = 'pending'`,
            attempts,
            row.release,
          );
          return;
        }

        const delay = backoffDelay(
          attempts,
          MAX_NOTIFICATION_BACKOFF_MS,
          result.retryAfterSeconds !== undefined
            ? new GitHubRateLimit(result.retryAfterSeconds, true)
            : undefined,
        );
        this.sql.exec(
          `UPDATE approvals
           SET notification_state = 'pending',
               notification_attempts = ?,
               notification_next_attempt_at = ?
           WHERE release = ? AND state = 'waiting' AND notification_state = 'pending'`,
          attempts,
          Date.now() + delay,
          row.release,
        );
        this.#inFlightNotifications.delete(row.release);
        await this.#scheduleNextAlarm(Date.now());
      });
    } finally {
      this.#inFlightNotifications.delete(row.release);
    }
  }

  async alarm(): Promise<void> {
    // One span for each release this alarm works on, in the release's trace.
    const spans = new Map<string, Span>();
    const spanOf = async (row: ApprovalRow): Promise<Span | undefined> => {
      const span =
        spans.get(row.release) ?? (await this.#startSpan(row, "do.alarm"));
      if (span) spans.set(row.release, span);
      return span;
    };

    const dueNotifications = await this.#serially(async () => {
      // 1. Recover any row interrupted while `dispatch_state = 'sending'`
      // without auto-retrying the dispatch.
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          `UPDATE approvals
           SET dispatch_state = 'unconfirmed',
               dispatch_error = 'The workflow dispatch was interrupted before GitHub confirmed it. Check Actions before retrying.',
               next_attempt_at = NULL,
               check_run_dirty = 1,
               check_run_attempts = 0,
               check_run_next_attempt_at = NULL
           WHERE dispatch_state = 'sending'`,
        );
      });

      // 2. Execute all due pending dispatches.
      const dueDispatches = this.sql
        .exec<ApprovalRow>(
          `SELECT * FROM approvals
           WHERE dispatch_state = 'pending'
             AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
           ORDER BY requested_at ASC`,
          Date.now(),
        )
        .toArray();
      for (const row of dueDispatches) {
        await this.#tracedWork(
          await spanOf(row),
          "github.workflow_dispatch",
          row,
          () => this.#processDispatch(row),
        );
      }

      // 3. Publish completed check runs for all dirty rows (including deferred
      // `pending` retries so an obsolete `action_required` check is replaced).
      const dirtyChecks = this.sql
        .exec<ApprovalRow>(
          `SELECT * FROM approvals
           WHERE check_run_dirty = 1
             AND dispatch_state != 'sending'
             AND (check_run_next_attempt_at IS NULL OR check_run_next_attempt_at <= ?)
           ORDER BY requested_at ASC`,
          Date.now(),
        )
        .toArray();
      for (const row of dirtyChecks) {
        await this.#tracedWork(
          await spanOf(row),
          "github.create_check_run",
          row,
          () => this.#syncCheckRun(row),
        );
      }

      // 4. Claim due approval-wait notifications so their outbound HTTP POST
      // runs outside `#serially` without blocking approval/abandon webhooks.
      const notifications = this.sql
        .exec<ApprovalRow>(
          `SELECT * FROM approvals
           WHERE state = 'waiting'
             AND check_run_id IS NOT NULL
             AND notification_state = 'pending'
             AND (notification_next_attempt_at IS NULL OR notification_next_attempt_at <= ?)
           ORDER BY requested_at ASC`,
          Date.now(),
        )
        .toArray()
        .filter((row) => !this.#inFlightNotifications.has(row.release));
      for (const row of notifications) {
        this.#inFlightNotifications.add(row.release);
      }

      // 5. Arm the next alarm for any remaining non-in-flight work.
      await this.#scheduleNextAlarm(Date.now());
      return notifications;
    });

    for (const row of dueNotifications) {
      const span = await spanOf(row);
      // Exported once the notification is sent.
      spans.delete(row.release);
      this.ctx.waitUntil(
        this.#deliverNotificationOutsideLock(row, span).finally(() =>
          exportSpan(this.env, this.ctx, span),
        ),
      );
    }
    for (const span of spans.values()) exportSpan(this.env, this.ctx, span);
  }
}
