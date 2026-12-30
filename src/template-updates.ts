import { DurableObject } from "cloudflare:workers";
import { isAccountAllowed } from "./allowlist.ts";
import { createGitHubApp, GitHubRateLimit } from "./github/app.ts";
import { readSecret } from "./github/secrets.ts";
import { randomToken } from "./template-updates-auth.ts";
import type {
  Actor,
  ApprovalServiceEnv,
  DispatchState,
  FanoutDispatchState,
  FanoutDispatchView,
  TemplateUpdateBatch,
  TemplateUpdateSessionState,
  TemplateUpdateSessionView,
} from "./types.ts";

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const LOOKUP_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const DISPATCH_TIMEOUT_MS = 10_000;
const MAX_DISPATCH_ATTEMPTS = 5;
const RUN_POLL_INITIAL_DELAY_MS = 5 * 60 * 1000;
const RUN_POLL_BACKOFF_MS = 60 * 1000;
const COMPLETED_GRACE_MS = 30 * 1000;

type SessionRow = {
  session_id: string;
  repository_id: number;
  repository_full_name: string;
  repository_owner_id: number;
  target_version: string;
  target_commit: string;
  installed_version: string;
  formal_template: string;
  base_sha: string;
  toha_record_sha256: string;
  round: number;
  state: TemplateUpdateSessionState;
  dispatch_state: DispatchState;
  dispatch_nonce: string | null;
  dispatch_attempts: number;
  next_attempt_at: number | null;
  dispatch_run_id: number | null;
  dispatch_run_url: string | null;
  dispatch_error: string | null;
  dispatched_at: number | null;
  dispatch_completed_observed_at: number | null;
  lookup_registered: number;
  current_batch_json: string;
  accumulated_answers_json: string;
  last_submitted_answers_json: string;
  answered_by_login: string | null;
  answered_by_id: number | null;
  pr_url: string | null;
  pr_number: number | null;
  issue_url: string | null;
  changes_json: string | null;
  conflicted_files_json: string | null;
  detail: string | null;
  notification_state: string;
  created_at: number;
  updated_at: number;
  expires_at: number;
};

type FanoutRow = {
  version: string;
  tag_name: string;
  repository_id: number;
  dispatch_state: FanoutDispatchState;
  dispatch_attempts: number;
  next_attempt_at: number | null;
  dispatch_error: string | null;
  updated_at: number;
};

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

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toSessionRpcRecord(row: SessionRow): TemplateUpdateSessionRpcRecord {
  return {
    sessionId: row.session_id,
    repositoryId: row.repository_id,
    repositoryFullName: row.repository_full_name,
    repositoryOwnerId: row.repository_owner_id,
    targetVersion: row.target_version,
    targetCommit: row.target_commit,
    installedVersion: row.installed_version,
    formalTemplate: row.formal_template,
    baseSha: row.base_sha,
    tohaRecordSha256: row.toha_record_sha256,
    round: row.round,
    state: row.state,
    dispatchState: row.dispatch_state,
    dispatchRunId: row.dispatch_run_id,
    dispatchRunUrl: row.dispatch_run_url,
    dispatchError: row.dispatch_error,
    currentBatchJson: row.current_batch_json,
    accumulatedAnswersJson: row.accumulated_answers_json,
    lastSubmittedAnswersJson: row.last_submitted_answers_json,
    answeredByLogin: row.answered_by_login,
    answeredById: row.answered_by_id,
    prUrl: row.pr_url,
    prNumber: row.pr_number,
    issueUrl: row.issue_url,
    changesJson: row.changes_json,
    conflictedFilesJson: row.conflicted_files_json,
    detail: row.detail,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

export function hydrateSessionView(
  rec: TemplateUpdateSessionRpcRecord,
): TemplateUpdateSessionView {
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
    currentBatch: parseJson<TemplateUpdateBatch>(rec.currentBatchJson, {
      schema: { type: "object", properties: {} },
    }),
    accumulatedAnswers: parseJson<Record<string, unknown>>(
      rec.accumulatedAnswersJson,
      {},
    ),
    lastSubmittedAnswers: parseJson<Record<string, unknown>>(
      rec.lastSubmittedAnswersJson,
      {},
    ),
    answeredByLogin: rec.answeredByLogin,
    answeredById: rec.answeredById,
    prUrl: rec.prUrl,
    prNumber: rec.prNumber,
    issueUrl: rec.issueUrl,
    changes: parseJson<unknown>(rec.changesJson, []),
    conflictedFiles: parseJson<unknown[]>(rec.conflictedFilesJson, []),
    detail: rec.detail,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    expiresAt: rec.expiresAt,
  };
}

function backoffMs(attempt: number): number {
  return Math.min(15_000 * 2 ** Math.max(0, attempt - 1), 300_000);
}

export class RepositoryTemplateUpdates extends DurableObject<ApprovalServiceEnv> {
  private readonly sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: ApprovalServiceEnv) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        repository_id INTEGER NOT NULL,
        repository_full_name TEXT NOT NULL,
        repository_owner_id INTEGER NOT NULL,
        target_version TEXT NOT NULL,
        target_commit TEXT NOT NULL,
        installed_version TEXT NOT NULL,
        formal_template TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        toha_record_sha256 TEXT NOT NULL,
        round INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL,
        dispatch_state TEXT NOT NULL DEFAULT 'none',
        dispatch_nonce TEXT,
        dispatch_attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER,
        dispatch_run_id INTEGER,
        dispatch_run_url TEXT,
        dispatch_error TEXT,
        dispatched_at INTEGER,
        dispatch_completed_observed_at INTEGER,
        lookup_registered INTEGER NOT NULL DEFAULT 0,
        current_batch_json TEXT NOT NULL,
        accumulated_answers_json TEXT NOT NULL DEFAULT '{}',
        last_submitted_answers_json TEXT NOT NULL DEFAULT '{}',
        answered_by_login TEXT,
        answered_by_id INTEGER,
        pr_url TEXT,
        pr_number INTEGER,
        issue_url TEXT,
        changes_json TEXT,
        conflicted_files_json TEXT,
        detail TEXT,
        notification_state TEXT NOT NULL DEFAULT 'none',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS sessions_active_target_unique
        ON sessions(target_version, target_commit, toha_record_sha256)
        WHERE state IN ('waiting_for_answers', 'dispatching', 'dispatched', 'dispatch_failed', 'failed');
      CREATE TABLE IF NOT EXISTS fanout_dispatches (
        version TEXT PRIMARY KEY,
        tag_name TEXT NOT NULL,
        repository_id INTEGER NOT NULL,
        dispatch_state TEXT NOT NULL,
        dispatch_attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER,
        dispatch_error TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS applied_callbacks (
        session_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        dispatch_nonce TEXT NOT NULL,
        run_id INTEGER NOT NULL,
        outcome_json TEXT NOT NULL,
        applied_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, round, dispatch_nonce)
      );
    `);
  }

  createOrReuseSession(input: {
    repositoryId: number;
    repositoryFullName: string;
    repositoryOwnerId: number;
    targetVersion: string;
    targetCommit: string;
    installedVersion: string;
    formalTemplate: string;
    baseSha: string;
    tohaRecordSha256: string;
    seedAnswersJson: string;
    batchJson: string;
  }): {
    sessionId: string;
    state: TemplateUpdateSessionState;
    expiresAt: number;
    reused: boolean;
  } {
    const now = Date.now();
    let result!: {
      sessionId: string;
      state: TemplateUpdateSessionState;
      expiresAt: number;
      reused: boolean;
    };

    this.ctx.storage.transactionSync(() => {
      // Mark any already-expired active sessions as expired first.
      this.sql.exec(
        `UPDATE sessions
         SET state = 'expired', updated_at = ?
         WHERE expires_at <= ?
           AND state IN ('waiting_for_answers', 'dispatching', 'dispatched', 'dispatch_failed', 'failed')`,
        now,
        now,
      );

      const existing = this.sql
        .exec<SessionRow>(
          `SELECT * FROM sessions
           WHERE target_version = ? AND target_commit = ? AND toha_record_sha256 = ?
             AND state IN ('waiting_for_answers', 'dispatching', 'dispatched', 'dispatch_failed', 'failed')
           LIMIT 1`,
          input.targetVersion,
          input.targetCommit,
          input.tohaRecordSha256,
        )
        .toArray()[0];

      if (existing) {
        if (
          existing.state === "waiting_for_answers" &&
          existing.base_sha !== input.baseSha
        ) {
          this.sql.exec(
            "UPDATE sessions SET base_sha = ?, updated_at = ? WHERE session_id = ?",
            input.baseSha,
            now,
            existing.session_id,
          );
        }
        result = {
          sessionId: existing.session_id,
          state: existing.state,
          expiresAt: existing.expires_at,
          reused: true,
        };
        return;
      }

      // Supersede any older active sessions for this repository.
      this.sql.exec(
        `UPDATE sessions
         SET state = 'superseded', updated_at = ?
         WHERE state IN ('waiting_for_answers', 'dispatching', 'dispatched', 'dispatch_failed', 'failed')`,
        now,
      );

      const sessionId = `tu_${randomToken(16)}`;
      const expiresAt = now + SESSION_TTL_MS;
      this.sql.exec(
        `INSERT INTO sessions (
          session_id, repository_id, repository_full_name, repository_owner_id,
          target_version, target_commit, installed_version, formal_template,
          base_sha, toha_record_sha256, round, state, dispatch_state,
          lookup_registered, current_batch_json, accumulated_answers_json,
          last_submitted_answers_json, notification_state, created_at, updated_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'waiting_for_answers', 'none', 0, ?, ?, '{}', 'none', ?, ?, ?)`,
        sessionId,
        input.repositoryId,
        input.repositoryFullName,
        input.repositoryOwnerId,
        input.targetVersion,
        input.targetCommit,
        input.installedVersion,
        input.formalTemplate,
        input.baseSha,
        input.tohaRecordSha256,
        input.batchJson,
        input.seedAnswersJson,
        now,
        now,
        expiresAt,
      );
      result = {
        sessionId,
        state: "waiting_for_answers",
        expiresAt,
        reused: false,
      };
    });

    return result;
  }

  async markLookupRegistered(sessionId: string): Promise<void> {
    const now = Date.now();
    const shouldNotify = Boolean(this.env.APPROVAL_NOTIFICATION_WEBHOOK_URL);
    this.sql.exec(
      `UPDATE sessions
       SET lookup_registered = 1,
           notification_state = CASE
             WHEN ? = 1 AND notification_state = 'none' THEN 'pending'
             ELSE notification_state
           END,
           updated_at = ?
       WHERE session_id = ?`,
      shouldNotify ? 1 : 0,
      now,
      sessionId,
    );
    await this.armNextAlarm(shouldNotify ? now : undefined);
  }

  getSessionForUi(
    sessionId: string,
  ): TemplateUpdateSessionRpcRecord | undefined {
    const now = Date.now();
    const row = this.sql
      .exec<SessionRow>(
        "SELECT * FROM sessions WHERE session_id = ? LIMIT 1",
        sessionId,
      )
      .toArray()[0];
    if (!row) return undefined;

    if (
      row.expires_at <= now &&
      (row.state === "waiting_for_answers" ||
        row.state === "dispatching" ||
        row.state === "dispatched" ||
        row.state === "dispatch_failed" ||
        row.state === "failed")
    ) {
      this.sql.exec(
        "UPDATE sessions SET state = 'expired', updated_at = ? WHERE session_id = ?",
        now,
        sessionId,
      );
      row.state = "expired";
    }
    return toSessionRpcRecord(row);
  }

  async submitRoundAnswers({
    sessionId,
    expectedRound,
    answersJson,
    actor,
  }: {
    sessionId: string;
    expectedRound: number;
    answersJson: string;
    actor: Actor;
  }): Promise<
    | { outcome: "dispatched"; session: TemplateUpdateSessionRpcRecord }
    | { outcome: "not-found" }
    | {
        outcome: "conflict";
        answeredByLogin: string | null;
        state: TemplateUpdateSessionState;
      }
  > {
    const now = Date.now();
    let result!:
      | { outcome: "dispatched"; session: TemplateUpdateSessionRpcRecord }
      | { outcome: "not-found" }
      | {
          outcome: "conflict";
          answeredByLogin: string | null;
          state: TemplateUpdateSessionState;
        };

    this.ctx.storage.transactionSync(() => {
      const row = this.sql
        .exec<SessionRow>(
          "SELECT * FROM sessions WHERE session_id = ? LIMIT 1",
          sessionId,
        )
        .toArray()[0];
      if (!row) {
        result = { outcome: "not-found" };
        return;
      }
      if (row.expires_at <= now) {
        this.sql.exec(
          "UPDATE sessions SET state = 'expired', updated_at = ? WHERE session_id = ?",
          now,
          sessionId,
        );
        result = {
          outcome: "conflict",
          answeredByLogin: row.answered_by_login,
          state: "expired",
        };
        return;
      }
      if (row.state !== "waiting_for_answers" || row.round !== expectedRound) {
        result = {
          outcome: "conflict",
          answeredByLogin: row.answered_by_login,
          state: row.state,
        };
        return;
      }

      const answers = parseJson<Record<string, unknown>>(answersJson, {});
      const accumulated = {
        ...parseJson<Record<string, unknown>>(row.accumulated_answers_json, {}),
        ...answers,
      };
      const dispatchNonce = randomToken(16);

      this.sql.exec(
        `UPDATE sessions
         SET accumulated_answers_json = ?,
             last_submitted_answers_json = ?,
             answered_by_login = ?,
             answered_by_id = ?,
             state = 'dispatching',
             dispatch_state = 'pending',
             dispatch_nonce = ?,
             dispatch_attempts = 0,
             next_attempt_at = ?,
             dispatch_run_id = NULL,
             dispatch_run_url = NULL,
             dispatch_error = NULL,
             dispatched_at = NULL,
             dispatch_completed_observed_at = NULL,
             updated_at = ?
         WHERE session_id = ? AND state = 'waiting_for_answers' AND round = ?`,
        JSON.stringify(accumulated),
        answersJson,
        actor.login,
        actor.id,
        dispatchNonce,
        now,
        now,
        sessionId,
        expectedRound,
      );

      const updated = this.sql
        .exec<SessionRow>(
          "SELECT * FROM sessions WHERE session_id = ? LIMIT 1",
          sessionId,
        )
        .toArray()[0];
      result = { outcome: "dispatched", session: toSessionRpcRecord(updated) };
    });

    if (result.outcome === "dispatched") {
      await this.armNextAlarm(now);
    }
    return result;
  }

  async retryDispatch({
    sessionId,
    actor,
  }: {
    sessionId: string;
    actor: Actor;
  }): Promise<
    | { outcome: "retried"; session: TemplateUpdateSessionRpcRecord }
    | { outcome: "not-found" }
    | { outcome: "not-eligible"; state: TemplateUpdateSessionState }
  > {
    const now = Date.now();
    let result!:
      | { outcome: "retried"; session: TemplateUpdateSessionRpcRecord }
      | { outcome: "not-found" }
      | { outcome: "not-eligible"; state: TemplateUpdateSessionState };

    this.ctx.storage.transactionSync(() => {
      const row = this.sql
        .exec<SessionRow>(
          "SELECT * FROM sessions WHERE session_id = ? LIMIT 1",
          sessionId,
        )
        .toArray()[0];
      if (!row) {
        result = { outcome: "not-found" };
        return;
      }
      if (row.expires_at <= now) {
        this.sql.exec(
          "UPDATE sessions SET state = 'expired', updated_at = ? WHERE session_id = ?",
          now,
          sessionId,
        );
        result = { outcome: "not-eligible", state: "expired" };
        return;
      }
      const eligible =
        row.state === "dispatch_failed" ||
        row.state === "failed" ||
        row.dispatch_state === "failed" ||
        row.dispatch_state === "unconfirmed";
      if (!eligible) {
        result = { outcome: "not-eligible", state: row.state };
        return;
      }

      const dispatchNonce = randomToken(16);
      this.sql.exec(
        `UPDATE sessions
         SET state = 'dispatching',
             dispatch_state = 'pending',
             dispatch_nonce = ?,
             dispatch_attempts = 0,
             next_attempt_at = ?,
             dispatch_run_id = NULL,
             dispatch_run_url = NULL,
             dispatch_error = NULL,
             dispatched_at = NULL,
             dispatch_completed_observed_at = NULL,
             answered_by_login = COALESCE(answered_by_login, ?),
             answered_by_id = COALESCE(answered_by_id, ?),
             updated_at = ?
         WHERE session_id = ?`,
        dispatchNonce,
        now,
        actor.login,
        actor.id,
        now,
        sessionId,
      );
      const updated = this.sql
        .exec<SessionRow>(
          "SELECT * FROM sessions WHERE session_id = ? LIMIT 1",
          sessionId,
        )
        .toArray()[0];
      result = { outcome: "retried", session: toSessionRpcRecord(updated) };
    });

    if (result.outcome === "retried") {
      await this.armNextAlarm(now);
    }
    return result;
  }

  fetchSessionForWorkflow({
    sessionId,
    dispatchNonce,
    runId,
  }: {
    sessionId: string;
    dispatchNonce: string;
    runId: number;
  }):
    | { ok: true; payloadJson: string }
    | { ok: false; error: "not-found" | "stale-dispatch" | "wrong-run" } {
    const now = Date.now();
    let result!:
      | { ok: true; payloadJson: string }
      | { ok: false; error: "not-found" | "stale-dispatch" | "wrong-run" };

    this.ctx.storage.transactionSync(() => {
      const row = this.sql
        .exec<SessionRow>(
          "SELECT * FROM sessions WHERE session_id = ? LIMIT 1",
          sessionId,
        )
        .toArray()[0];
      if (!row) {
        result = { ok: false, error: "not-found" };
        return;
      }
      const activeDispatchState =
        (row.state === "dispatching" || row.state === "dispatched") &&
        (row.dispatch_state === "sending" ||
          row.dispatch_state === "dispatched" ||
          row.dispatch_state === "unconfirmed");
      if (!activeDispatchState || row.dispatch_nonce !== dispatchNonce) {
        result = { ok: false, error: "stale-dispatch" };
        return;
      }
      if (row.dispatch_run_id !== null && row.dispatch_run_id !== runId) {
        result = { ok: false, error: "wrong-run" };
        return;
      }
      if (row.dispatch_run_id === null) {
        this.sql.exec(
          `UPDATE sessions
           SET dispatch_run_id = ?,
               dispatch_state = 'dispatched',
               state = 'dispatched',
               dispatched_at = COALESCE(dispatched_at, ?),
               updated_at = ?
           WHERE session_id = ?`,
          runId,
          now,
          now,
          sessionId,
        );
      }

      result = {
        ok: true,
        payloadJson: JSON.stringify({
          formal_template: row.formal_template,
          target_version: row.target_version,
          target_commit: row.target_commit,
          base_sha: row.base_sha,
          toha_record_sha256: row.toha_record_sha256,
          round: row.round,
          dispatch_nonce: dispatchNonce,
          answers: parseJson<Record<string, unknown>>(
            row.accumulated_answers_json,
            {},
          ),
          answered_by_login: row.answered_by_login,
        }),
      };
    });

    return result;
  }

  applyNextBatch({
    sessionId,
    round,
    dispatchNonce,
    runId,
    batchJson,
  }: {
    sessionId: string;
    round: number;
    dispatchNonce: string;
    runId: number;
    batchJson: string;
  }):
    | { ok: true; outcomeJson: string }
    | { ok: false; error: "not-found" | "stale-dispatch" | "wrong-run" } {
    const now = Date.now();
    let result!:
      | { ok: true; outcomeJson: string }
      | { ok: false; error: "not-found" | "stale-dispatch" | "wrong-run" };

    this.ctx.storage.transactionSync(() => {
      const receipt = this.sql
        .exec<{ run_id: number; outcome_json: string }>(
          `SELECT run_id, outcome_json FROM applied_callbacks
           WHERE session_id = ? AND round = ? AND dispatch_nonce = ?`,
          sessionId,
          round,
          dispatchNonce,
        )
        .toArray()[0];
      if (receipt) {
        if (receipt.run_id !== runId) {
          result = { ok: false, error: "wrong-run" };
        } else {
          result = {
            ok: true,
            outcomeJson: receipt.outcome_json,
          };
        }
        return;
      }

      const row = this.sql
        .exec<SessionRow>(
          "SELECT * FROM sessions WHERE session_id = ? LIMIT 1",
          sessionId,
        )
        .toArray()[0];
      if (!row) {
        result = { ok: false, error: "not-found" };
        return;
      }
      if (
        row.round !== round ||
        row.dispatch_nonce !== dispatchNonce ||
        (row.state !== "dispatching" && row.state !== "dispatched")
      ) {
        result = { ok: false, error: "stale-dispatch" };
        return;
      }
      if (row.dispatch_run_id !== runId) {
        result = { ok: false, error: "wrong-run" };
        return;
      }

      const parsedBatch = parseJson<TemplateUpdateBatch>(batchJson, {
        schema: { type: "object", properties: {} },
      });
      const nextRound = round + 1;
      const hasErrors = Boolean(
        parsedBatch.errors && Object.keys(parsedBatch.errors).length > 0,
      );
      const outcomeJson = JSON.stringify({
        status: "waiting_for_answers",
        round: nextRound,
      });

      this.sql.exec(
        `INSERT INTO applied_callbacks (session_id, round, dispatch_nonce, run_id, outcome_json, applied_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        sessionId,
        round,
        dispatchNonce,
        runId,
        outcomeJson,
        now,
      );
      this.sql.exec(
        `UPDATE sessions
         SET round = ?,
             state = 'waiting_for_answers',
             dispatch_state = 'none',
             dispatch_nonce = NULL,
             dispatch_run_id = NULL,
             dispatch_run_url = NULL,
             dispatch_error = NULL,
             dispatched_at = NULL,
             dispatch_completed_observed_at = NULL,
             current_batch_json = ?,
             last_submitted_answers_json = CASE WHEN ? = 1 THEN last_submitted_answers_json ELSE '{}' END,
             updated_at = ?
         WHERE session_id = ?`,
        nextRound,
        batchJson,
        hasErrors ? 1 : 0,
        now,
        sessionId,
      );
      result = { ok: true, outcomeJson };
    });

    return result;
  }

  completeSession({
    sessionId,
    round,
    dispatchNonce,
    runId,
    status,
    prUrl,
    prNumber,
    changesJson,
    conflictedFilesJson,
    issueUrl,
    detail,
  }: {
    sessionId: string;
    round: number;
    dispatchNonce: string;
    runId: number;
    status: "pr_opened" | "conflicted" | "stale" | "superseded" | "failed";
    prUrl?: string | null;
    prNumber?: number | null;
    changesJson?: string | null;
    conflictedFilesJson?: string | null;
    issueUrl?: string | null;
    detail?: string | null;
  }):
    | { ok: true; outcomeJson: string }
    | { ok: false; error: "not-found" | "stale-dispatch" | "wrong-run" } {
    const now = Date.now();
    let result!:
      | { ok: true; outcomeJson: string }
      | { ok: false; error: "not-found" | "stale-dispatch" | "wrong-run" };

    this.ctx.storage.transactionSync(() => {
      const receipt = this.sql
        .exec<{ run_id: number; outcome_json: string }>(
          `SELECT run_id, outcome_json FROM applied_callbacks
           WHERE session_id = ? AND round = ? AND dispatch_nonce = ?`,
          sessionId,
          round,
          dispatchNonce,
        )
        .toArray()[0];
      if (receipt) {
        if (receipt.run_id !== runId) {
          result = { ok: false, error: "wrong-run" };
        } else {
          result = {
            ok: true,
            outcomeJson: receipt.outcome_json,
          };
        }
        return;
      }

      const row = this.sql
        .exec<SessionRow>(
          "SELECT * FROM sessions WHERE session_id = ? LIMIT 1",
          sessionId,
        )
        .toArray()[0];
      if (!row) {
        result = { ok: false, error: "not-found" };
        return;
      }
      if (
        row.round !== round ||
        row.dispatch_nonce !== dispatchNonce ||
        (row.state !== "dispatching" && row.state !== "dispatched")
      ) {
        result = { ok: false, error: "stale-dispatch" };
        return;
      }
      if (row.dispatch_run_id !== runId) {
        result = { ok: false, error: "wrong-run" };
        return;
      }

      const outcomeJson = JSON.stringify({
        status,
        pr_url: prUrl ?? null,
        pr_number: prNumber ?? null,
      });
      this.sql.exec(
        `INSERT INTO applied_callbacks (session_id, round, dispatch_nonce, run_id, outcome_json, applied_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        sessionId,
        round,
        dispatchNonce,
        runId,
        outcomeJson,
        now,
      );
      this.sql.exec(
        `UPDATE sessions
         SET state = ?,
             dispatch_state = 'none',
             dispatch_completed_observed_at = NULL,
             pr_url = COALESCE(?, pr_url),
             pr_number = COALESCE(?, pr_number),
             issue_url = COALESCE(?, issue_url),
             changes_json = COALESCE(?, changes_json),
             conflicted_files_json = COALESCE(?, conflicted_files_json),
             detail = COALESCE(?, detail),
             updated_at = ?
         WHERE session_id = ?`,
        status,
        prUrl ?? null,
        prNumber ?? null,
        issueUrl ?? null,
        changesJson ?? null,
        conflictedFilesJson ?? null,
        detail ?? null,
        now,
        sessionId,
      );

      if (status === "pr_opened") {
        this.sql.exec(
          `UPDATE sessions
           SET state = 'superseded', updated_at = ?
           WHERE session_id != ?
             AND state IN ('waiting_for_answers', 'dispatching', 'dispatched', 'dispatch_failed', 'failed')`,
          now,
          sessionId,
        );
      }

      result = { ok: true, outcomeJson };
    });

    return result;
  }

  async enqueueFanout({
    repositoryId,
    version,
    tagName,
  }: {
    repositoryId: number;
    version: string;
    tagName: string;
  }): Promise<void> {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `UPDATE fanout_dispatches
         SET dispatch_state = 'superseded', updated_at = ?
         WHERE version != ? AND dispatch_state = 'pending'`,
        now,
        version,
      );
      this.sql.exec(
        `INSERT OR IGNORE INTO fanout_dispatches
          (version, tag_name, repository_id, dispatch_state, dispatch_attempts, next_attempt_at, updated_at)
         VALUES (?, ?, ?, 'pending', 0, ?, ?)`,
        version,
        tagName,
        repositoryId,
        now,
        now,
      );
    });
    await this.armNextAlarm(now);
  }

  markFanoutsUnsubscribed(): void {
    const now = Date.now();
    this.sql.exec(
      `UPDATE fanout_dispatches
       SET dispatch_state = 'unsubscribed', updated_at = ?
       WHERE dispatch_state IN ('pending', 'sending')`,
      now,
    );
  }

  getSubscriptionOverview(): FanoutDispatchView[] {
    return this.sql
      .exec<{
        version: string;
        tagName: string;
        dispatchState: FanoutDispatchState;
        dispatchAttempts: number;
        dispatchError: string | null;
        updatedAt: number;
      }>(
        `SELECT version, tag_name AS tagName, dispatch_state AS dispatchState,
                dispatch_attempts AS dispatchAttempts, dispatch_error AS dispatchError,
                updated_at AS updatedAt
         FROM fanout_dispatches
         ORDER BY updated_at DESC
         LIMIT 20`,
      )
      .toArray();
  }

  private async armNextAlarm(targetAt?: number): Promise<void> {
    const candidates: number[] = [];
    if (typeof targetAt === "number") candidates.push(targetAt);

    const sessionNext = this.sql
      .exec<{ nextAt: number }>(
        `SELECT MIN(next_attempt_at) AS nextAt FROM sessions
         WHERE (dispatch_state = 'pending' OR state = 'dispatched')
           AND next_attempt_at IS NOT NULL`,
      )
      .toArray()[0]?.nextAt;
    if (typeof sessionNext === "number") candidates.push(sessionNext);

    const fanoutNext = this.sql
      .exec<{ nextAt: number }>(
        `SELECT MIN(next_attempt_at) AS nextAt FROM fanout_dispatches
         WHERE dispatch_state = 'pending' AND next_attempt_at IS NOT NULL`,
      )
      .toArray()[0]?.nextAt;
    if (typeof fanoutNext === "number") candidates.push(fanoutNext);

    const pendingNotify = this.sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM sessions
         WHERE lookup_registered = 1 AND notification_state = 'pending'`,
      )
      .toArray()[0]?.count;
    if (pendingNotify && pendingNotify > 0) candidates.push(Date.now());

    if (candidates.length > 0) {
      await this.ctx.storage.setAlarm(Math.min(...candidates));
    }
  }

  private async sendOptionalWebhookAlert(
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.env.APPROVAL_NOTIFICATION_WEBHOOK_URL) return;
    try {
      const url = await readSecret(this.env.APPROVAL_NOTIFICATION_WEBHOOK_URL);
      const parsed = new URL(url);
      if (parsed.protocol !== "https:") return;
      await fetch(parsed.toString(), {
        method: "POST",
        signal: AbortSignal.timeout(5000),
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "user-agent": "intentional-release",
        },
        body: JSON.stringify(payload),
      });
    } catch {
      // Optional alert failures never block core Durable Object progress.
    }
  }

  async alarm(): Promise<void> {
    const now = Date.now();

    // 1. Recover any rows left in `sending` after an isolate interruption.
    this.sql.exec(
      `UPDATE sessions
       SET dispatch_state = 'unconfirmed',
           dispatch_error = 'Worker isolate was interrupted during workflow dispatch; check Actions before retrying.',
           updated_at = ?
       WHERE dispatch_state = 'sending'`,
      now,
    );
    const interruptedFanouts = this.sql
      .exec<FanoutRow>(
        "SELECT * FROM fanout_dispatches WHERE dispatch_state = 'sending'",
      )
      .toArray();
    for (const row of interruptedFanouts) {
      const error =
        "Worker isolate was interrupted during fan-out dispatch; check Actions before triggering manually.";
      this.sql.exec(
        `UPDATE fanout_dispatches
         SET dispatch_state = 'unconfirmed', dispatch_error = ?, updated_at = ?
         WHERE version = ?`,
        error,
        now,
        row.version,
      );
      console.error(
        JSON.stringify({
          event: "template-update.fanout-unconfirmed",
          repository_id: row.repository_id,
          version: row.version,
          state: "unconfirmed",
          error,
        }),
      );
    }

    // 2. Expire and prune old sessions.
    this.sql.exec(
      `UPDATE sessions
       SET state = 'expired', updated_at = ?
       WHERE expires_at <= ?
         AND state IN ('waiting_for_answers', 'dispatching', 'dispatched', 'dispatch_failed', 'failed')`,
      now,
      now,
    );
    const pruneCutoff = now - LOOKUP_GRACE_MS;
    const toPrune = this.sql
      .exec<{ session_id: string }>(
        "SELECT session_id FROM sessions WHERE expires_at <= ?",
        pruneCutoff,
      )
      .toArray();
    for (const item of toPrune) {
      this.sql.exec(
        "DELETE FROM sessions WHERE session_id = ?",
        item.session_id,
      );
      this.sql.exec(
        "DELETE FROM applied_callbacks WHERE session_id = ?",
        item.session_id,
      );
      await this.env.REPOSITORY_REGISTRATIONS.getByName(
        "github",
      ).deleteSessionLookup(item.session_id);
    }

    const github = createGitHubApp(this.env);
    const regs = this.env.REPOSITORY_REGISTRATIONS.getByName("github");

    // 3. Process due interview session dispatches.
    const dueSessions = this.sql
      .exec<SessionRow>(
        `SELECT * FROM sessions
         WHERE state = 'dispatching' AND dispatch_state = 'pending'
           AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`,
        now,
      )
      .toArray();

    for (const session of dueSessions) {
      const registration = await regs.getRegistration(session.repository_id);
      if (
        !registration ||
        !isAccountAllowed(
          this.env.ALLOWED_GITHUB_ACCOUNT_IDS,
          registration.repositoryOwnerId,
        )
      ) {
        this.sql.exec(
          `UPDATE sessions
           SET state = 'dispatch_failed', dispatch_state = 'failed',
               dispatch_error = 'Repository registration or allowlist is no longer active.',
               updated_at = ?
           WHERE session_id = ?`,
          Date.now(),
          session.session_id,
        );
        continue;
      }

      try {
        const prepared = await github.prepareDispatch(
          registration,
          AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
        );
        if (!prepared) {
          this.sql.exec(
            `UPDATE sessions
             SET state = 'dispatch_failed', dispatch_state = 'failed',
                 dispatch_error = 'Repository metadata no longer matches registration.',
                 updated_at = ?
             WHERE session_id = ?`,
            Date.now(),
            session.session_id,
          );
          continue;
        }

        // Persist `sending` immediately before issuing the POST.
        this.sql.exec(
          "UPDATE sessions SET dispatch_state = 'sending', updated_at = ? WHERE session_id = ?",
          Date.now(),
          session.session_id,
        );

        const outcome = await github.sendWorkflowDispatch({
          token: prepared.token,
          fullName: prepared.fullName,
          workflow: "update-template.yml",
          ref: prepared.defaultBranch,
          inputs: {
            session_id: session.session_id,
            dispatch_nonce: session.dispatch_nonce ?? "",
          },
          signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
        });

        const doneAt = Date.now();
        if (outcome.outcome === "dispatched") {
          this.sql.exec(
            `UPDATE sessions
             SET state = 'dispatched',
                 dispatch_state = 'dispatched',
                 dispatch_run_id = ?,
                 dispatch_run_url = ?,
                 dispatched_at = ?,
                 next_attempt_at = ?,
                 updated_at = ?
             WHERE session_id = ?`,
            outcome.runId,
            outcome.runUrl,
            doneAt,
            doneAt + RUN_POLL_INITIAL_DELAY_MS,
            doneAt,
            session.session_id,
          );
        } else if (outcome.outcome === "failed") {
          this.sql.exec(
            `UPDATE sessions
             SET state = 'dispatch_failed',
                 dispatch_state = 'failed',
                 dispatch_error = ?,
                 next_attempt_at = NULL,
                 updated_at = ?
             WHERE session_id = ?`,
            outcome.error,
            doneAt,
            session.session_id,
          );
        } else {
          this.sql.exec(
            `UPDATE sessions
             SET dispatch_state = 'unconfirmed',
                 dispatch_error = ?,
                 next_attempt_at = NULL,
                 updated_at = ?
             WHERE session_id = ?`,
            outcome.error,
            doneAt,
            session.session_id,
          );
        }
      } catch (error) {
        const attempts = session.dispatch_attempts + 1;
        const doneAt = Date.now();
        if (attempts >= MAX_DISPATCH_ATTEMPTS) {
          this.sql.exec(
            `UPDATE sessions
             SET state = 'dispatch_failed',
                 dispatch_state = 'failed',
                 dispatch_attempts = ?,
                 dispatch_error = ?,
                 next_attempt_at = NULL,
                 updated_at = ?
             WHERE session_id = ?`,
            attempts,
            error instanceof Error ? error.message : String(error),
            doneAt,
            session.session_id,
          );
        } else {
          const delayMs =
            error instanceof GitHubRateLimit
              ? error.retryAfterSeconds * 1000
              : backoffMs(attempts);
          this.sql.exec(
            `UPDATE sessions
             SET dispatch_state = 'pending',
                 dispatch_attempts = ?,
                 dispatch_error = ?,
                 next_attempt_at = ?,
                 updated_at = ?
             WHERE session_id = ?`,
            attempts,
            error instanceof Error ? error.message : String(error),
            doneAt + delayMs,
            doneAt,
            session.session_id,
          );
        }
      }
    }

    // 4. Poll dispatched sessions for completed/stalled workflow runs.
    const pollSessions = this.sql
      .exec<SessionRow>(
        `SELECT * FROM sessions
         WHERE state = 'dispatched' AND dispatch_run_id IS NOT NULL
           AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?`,
        Date.now(),
      )
      .toArray();

    for (const session of pollSessions) {
      const registration = await regs.getRegistration(session.repository_id);
      if (!registration || !session.dispatch_run_id) continue;

      if (session.dispatch_completed_observed_at !== null) {
        if (
          Date.now() - session.dispatch_completed_observed_at >=
          COMPLETED_GRACE_MS
        ) {
          this.sql.exec(
            `UPDATE sessions
             SET state = 'dispatch_failed',
                 dispatch_error = COALESCE(dispatch_error, 'Workflow run completed without reporting a callback.'),
                 next_attempt_at = NULL,
                 updated_at = ?
             WHERE session_id = ? AND state = 'dispatched' AND round = ? AND dispatch_nonce = ?`,
            Date.now(),
            session.session_id,
            session.round,
            session.dispatch_nonce,
          );
        }
        continue;
      }

      try {
        const run = await github.getWorkflowRun(
          registration,
          session.dispatch_run_id,
          AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
        );
        const checkedAt = Date.now();
        if (run && run.status === "completed") {
          this.sql.exec(
            `UPDATE sessions
             SET dispatch_completed_observed_at = ?,
                 dispatch_error = ?,
                 dispatch_run_url = COALESCE(?, dispatch_run_url),
                 next_attempt_at = ?,
                 updated_at = ?
             WHERE session_id = ? AND state = 'dispatched'`,
            checkedAt,
            `Workflow run completed (${run.conclusion ?? "unknown"}) without reporting a callback.`,
            run.htmlUrl,
            checkedAt + COMPLETED_GRACE_MS,
            checkedAt,
            session.session_id,
          );
        } else {
          this.sql.exec(
            "UPDATE sessions SET next_attempt_at = ?, updated_at = ? WHERE session_id = ?",
            checkedAt + RUN_POLL_BACKOFF_MS,
            checkedAt,
            session.session_id,
          );
        }
      } catch {
        this.sql.exec(
          "UPDATE sessions SET next_attempt_at = ?, updated_at = ? WHERE session_id = ?",
          Date.now() + RUN_POLL_BACKOFF_MS,
          Date.now(),
          session.session_id,
        );
      }
    }

    // 5. Process due fan-out dispatches.
    const dueFanouts = this.sql
      .exec<FanoutRow>(
        `SELECT * FROM fanout_dispatches
         WHERE dispatch_state = 'pending'
           AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`,
        Date.now(),
      )
      .toArray();

    for (const fanout of dueFanouts) {
      // Re-verify subscription and allowlist before every send or retry.
      const registration = await regs.getRegistration(fanout.repository_id);
      if (
        !registration ||
        !registration.templateUpdatesSubscribed ||
        !isAccountAllowed(
          this.env.ALLOWED_GITHUB_ACCOUNT_IDS,
          registration.repositoryOwnerId,
        )
      ) {
        this.sql.exec(
          `UPDATE fanout_dispatches
           SET dispatch_state = 'unsubscribed', next_attempt_at = NULL, updated_at = ?
           WHERE version = ?`,
          Date.now(),
          fanout.version,
        );
        continue;
      }

      try {
        const prepared = await github.prepareDispatch(
          registration,
          AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
        );
        if (!prepared) {
          this.sql.exec(
            `UPDATE fanout_dispatches
             SET dispatch_state = 'unsubscribed', next_attempt_at = NULL, updated_at = ?
             WHERE version = ?`,
            Date.now(),
            fanout.version,
          );
          continue;
        }

        this.sql.exec(
          "UPDATE fanout_dispatches SET dispatch_state = 'sending', updated_at = ? WHERE version = ?",
          Date.now(),
          fanout.version,
        );

        const outcome = await github.sendWorkflowDispatch({
          token: prepared.token,
          fullName: prepared.fullName,
          workflow: "update-template.yml",
          ref: prepared.defaultBranch,
          inputs: { target_version: fanout.version },
          signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
        });

        const doneAt = Date.now();
        if (outcome.outcome === "dispatched") {
          this.sql.exec(
            `UPDATE fanout_dispatches
             SET dispatch_state = 'dispatched', next_attempt_at = NULL, dispatch_error = NULL, updated_at = ?
             WHERE version = ?`,
            doneAt,
            fanout.version,
          );
        } else if (outcome.outcome === "failed" && outcome.status === 404) {
          this.sql.exec(
            `UPDATE fanout_dispatches
             SET dispatch_state = 'unsubscribed', dispatch_error = ?, next_attempt_at = NULL, updated_at = ?
             WHERE version = ?`,
            outcome.error,
            doneAt,
            fanout.version,
          );
          await regs.setTemplateUpdatesSubscribed(fanout.repository_id, false);
        } else if (outcome.outcome === "failed") {
          this.sql.exec(
            `UPDATE fanout_dispatches
             SET dispatch_state = 'failed', dispatch_error = ?, next_attempt_at = NULL, updated_at = ?
             WHERE version = ?`,
            outcome.error,
            doneAt,
            fanout.version,
          );
          console.error(
            JSON.stringify({
              event: "template-update.fanout-failed",
              repository_id: fanout.repository_id,
              version: fanout.version,
              state: "failed",
              error: outcome.error,
            }),
          );
          await this.sendOptionalWebhookAlert({
            event: "template-update.fanout-failed",
            repository_id: fanout.repository_id,
            version: fanout.version,
            state: "failed",
            error: outcome.error,
            content: `Template update fan-out for ${prepared.fullName} (${fanout.version}) failed: ${outcome.error}`,
            text: `Template update fan-out for ${prepared.fullName} (${fanout.version}) failed: ${outcome.error}`,
          });
        } else {
          this.sql.exec(
            `UPDATE fanout_dispatches
             SET dispatch_state = 'unconfirmed', dispatch_error = ?, next_attempt_at = NULL, updated_at = ?
             WHERE version = ?`,
            outcome.error,
            doneAt,
            fanout.version,
          );
          console.error(
            JSON.stringify({
              event: "template-update.fanout-unconfirmed",
              repository_id: fanout.repository_id,
              version: fanout.version,
              state: "unconfirmed",
              error: outcome.error,
            }),
          );
          await this.sendOptionalWebhookAlert({
            event: "template-update.fanout-unconfirmed",
            repository_id: fanout.repository_id,
            version: fanout.version,
            state: "unconfirmed",
            error: outcome.error,
            content: `Template update fan-out for ${prepared.fullName} (${fanout.version}) was unconfirmed: ${outcome.error}`,
            text: `Template update fan-out for ${prepared.fullName} (${fanout.version}) was unconfirmed: ${outcome.error}`,
          });
        }
      } catch (error) {
        const attempts = fanout.dispatch_attempts + 1;
        const doneAt = Date.now();
        const message = error instanceof Error ? error.message : String(error);
        if (attempts >= MAX_DISPATCH_ATTEMPTS) {
          this.sql.exec(
            `UPDATE fanout_dispatches
             SET dispatch_state = 'failed', dispatch_attempts = ?, dispatch_error = ?, next_attempt_at = NULL, updated_at = ?
             WHERE version = ?`,
            attempts,
            message,
            doneAt,
            fanout.version,
          );
          console.error(
            JSON.stringify({
              event: "template-update.fanout-failed",
              repository_id: fanout.repository_id,
              version: fanout.version,
              state: "failed",
              error: message,
            }),
          );
        } else {
          const delayMs =
            error instanceof GitHubRateLimit
              ? error.retryAfterSeconds * 1000
              : backoffMs(attempts);
          this.sql.exec(
            `UPDATE fanout_dispatches
             SET dispatch_state = 'pending', dispatch_attempts = ?, dispatch_error = ?, next_attempt_at = ?, updated_at = ?
             WHERE version = ?`,
            attempts,
            message,
            doneAt + delayMs,
            doneAt,
            fanout.version,
          );
        }
      }
    }

    // 6. Send optional interview-required webhook notification once per session.
    const notifySessions = this.sql
      .exec<SessionRow>(
        `SELECT * FROM sessions
         WHERE lookup_registered = 1 AND notification_state = 'pending'`,
      )
      .toArray();
    for (const session of notifySessions) {
      this.sql.exec(
        "UPDATE sessions SET notification_state = 'sent', updated_at = ? WHERE session_id = ?",
        Date.now(),
        session.session_id,
      );
      const interviewUrl = `https://release.intentional.foo/updates/${session.session_id}`;
      const text = `${session.repository_full_name} needs answers to new release-chain ${session.target_version} interview questions: ${interviewUrl}`;
      await this.sendOptionalWebhookAlert({
        event: "template-update.interview-required",
        repository: session.repository_full_name,
        target_version: session.target_version,
        interview_url: interviewUrl,
        content: text,
        text,
      });
    }

    await this.armNextAlarm();
  }
}
