import { DurableObject } from "cloudflare:workers";
import { isAccountAllowed } from "./allowlist.ts";
import { readSecret } from "./github/secrets.ts";
import { exportSpan, SPAN_INTERNAL, startSpan } from "./telemetry.ts";
import type { ApprovalServiceEnv } from "./types.ts";

export type Registration = {
  installationId: number;
  repositoryId: number;
  repositoryOwnerId: number;
  templateUpdatesSubscribed?: boolean;
  templateUpdatesSubscribedAt?: number | null;
  subscriptionToken?: string | null;
};

export type SessionLookupResult = {
  sessionId: string;
  repositoryId: number;
  installationId: number;
  repositoryOwnerId: number;
  lookupExpiresAt: number;
};

export type RegistrationChange =
  | {
      action: "register";
      installationId: number;
      repositoryOwnerId: number;
      repositoryIds: number[];
    }
  | {
      action: "remove-repositories";
      installationId: number;
      repositoryIds: number[];
    }
  | { action: "uninstall"; installationId: number };

const FANOUT_BATCH_SIZE = 25;
const FANOUT_CONTINUATION_DELAY_MS = 5_000;
const FANOUT_RETRY_BACKOFF_MS = [30_000, 60_000, 300_000, 900_000];
const MAX_RECIPIENT_ENQUEUE_ATTEMPTS = 5;

function parseSemver(version: string): [number, number, number] | null {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export class RepositoryRegistrations extends DurableObject<ApprovalServiceEnv> {
  private readonly sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: ApprovalServiceEnv) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS registrations (
        repository_id INTEGER PRIMARY KEY,
        installation_id INTEGER NOT NULL,
        repository_owner_id INTEGER NOT NULL,
        template_updates_subscribed INTEGER NOT NULL DEFAULT 0,
        template_updates_subscribed_at INTEGER,
        subscription_token TEXT
      );
      CREATE INDEX IF NOT EXISTS registrations_by_installation
        ON registrations(installation_id);
      CREATE TABLE IF NOT EXISTS uninstalled_installations (
        id INTEGER PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS registration_deliveries (
        id TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS template_update_sessions (
        session_id TEXT PRIMARY KEY,
        repository_id INTEGER NOT NULL,
        lookup_expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS template_update_sessions_by_expiry
        ON template_update_sessions(lookup_expires_at);
      CREATE TABLE IF NOT EXISTS template_release_deliveries (
        delivery_id TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS template_release_fanouts (
        version TEXT PRIMARY KEY,
        tag_name TEXT NOT NULL,
        published_at INTEGER NOT NULL,
        fanout_after INTEGER NOT NULL,
        state TEXT NOT NULL,
        cursor_repository_id INTEGER NOT NULL DEFAULT 0,
        failed_recipient_attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS fanout_failures (
        version TEXT NOT NULL,
        repository_id INTEGER NOT NULL,
        error TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY (version, repository_id)
      );
    `);

    const columns = this.sql
      .exec<{ name: string }>("PRAGMA table_info(registrations)")
      .toArray()
      .map((c) => c.name);
    if (!columns.includes("template_updates_subscribed")) {
      this.sql.exec(
        "ALTER TABLE registrations ADD COLUMN template_updates_subscribed INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (!columns.includes("template_updates_subscribed_at")) {
      this.sql.exec(
        "ALTER TABLE registrations ADD COLUMN template_updates_subscribed_at INTEGER",
      );
    }
    if (!columns.includes("subscription_token")) {
      this.sql.exec(
        "ALTER TABLE registrations ADD COLUMN subscription_token TEXT",
      );
    }
  }

  getRegistration(repositoryId: number): Registration | undefined {
    const row = this.sql
      .exec<{
        installationId: number;
        repositoryId: number;
        repositoryOwnerId: number;
        templateUpdatesSubscribed: number;
        templateUpdatesSubscribedAt: number | null;
        subscriptionToken: string | null;
      }>(
        `SELECT installation_id AS installationId, repository_id AS repositoryId,
                repository_owner_id AS repositoryOwnerId,
                template_updates_subscribed AS templateUpdatesSubscribed,
                template_updates_subscribed_at AS templateUpdatesSubscribedAt,
                subscription_token AS subscriptionToken
         FROM registrations WHERE repository_id = ?`,
        repositoryId,
      )
      .toArray()[0];
    if (!row) return undefined;
    return {
      installationId: row.installationId,
      repositoryId: row.repositoryId,
      repositoryOwnerId: row.repositoryOwnerId,
      templateUpdatesSubscribed: row.templateUpdatesSubscribed === 1,
      templateUpdatesSubscribedAt: row.templateUpdatesSubscribedAt,
      subscriptionToken: row.subscriptionToken,
    };
  }

  setTemplateUpdatesSubscribed(
    repositoryId: number,
    subscribed: boolean,
  ): { updated: boolean } {
    const now = Date.now();
    const res = subscribed
      ? this.sql.exec(
          `UPDATE registrations
           SET template_updates_subscribed = 1,
               template_updates_subscribed_at = ?,
               subscription_token = CASE
                 WHEN template_updates_subscribed = 1 AND subscription_token IS NOT NULL
                 THEN subscription_token
                 ELSE ?
               END
           WHERE repository_id = ?`,
          now,
          crypto.randomUUID(),
          repositoryId,
        )
      : this.sql.exec(
          `UPDATE registrations
           SET template_updates_subscribed = 0,
               template_updates_subscribed_at = NULL,
               subscription_token = NULL
           WHERE repository_id = ?`,
          repositoryId,
        );
    return { updated: res.rowsWritten > 0 };
  }

  isTemplateUpdatesSubscribed(repositoryId: number): boolean {
    const row = this.sql
      .exec<{ subscribed: number }>(
        `SELECT template_updates_subscribed AS subscribed
         FROM registrations WHERE repository_id = ?`,
        repositoryId,
      )
      .toArray()[0];
    return row?.subscribed === 1;
  }

  async upsertSessionLookup(
    sessionId: string,
    repositoryId: number,
    lookupExpiresAt: number,
  ): Promise<void> {
    this.sql.exec(
      `INSERT INTO template_update_sessions (session_id, repository_id, lookup_expires_at)
       VALUES (?, ?, ?)
       ON CONFLICT (session_id) DO UPDATE
         SET repository_id = excluded.repository_id,
             lookup_expires_at = excluded.lookup_expires_at`,
      sessionId,
      repositoryId,
      lookupExpiresAt,
    );
    await this.scheduleNextAlarm(lookupExpiresAt);
  }

  lookupSession(
    sessionId: string,
    now = Date.now(),
  ): SessionLookupResult | undefined {
    const row = this.sql
      .exec<SessionLookupResult>(
        `SELECT s.session_id AS sessionId,
                s.repository_id AS repositoryId,
                r.installation_id AS installationId,
                r.repository_owner_id AS repositoryOwnerId,
                s.lookup_expires_at AS lookupExpiresAt
         FROM template_update_sessions s
         INNER JOIN registrations r ON r.repository_id = s.repository_id
         WHERE s.session_id = ? AND s.lookup_expires_at > ?`,
        sessionId,
        now,
      )
      .toArray()[0];
    return row;
  }

  deleteSessionLookup(sessionId: string): void {
    this.sql.exec(
      "DELETE FROM template_update_sessions WHERE session_id = ?",
      sessionId,
    );
  }

  async recordTemplateRelease({
    deliveryId,
    version,
    tagName,
    publishedAt,
    fanoutAfter,
  }: {
    deliveryId: string;
    version: string;
    tagName: string;
    publishedAt: number;
    fanoutAfter: number;
  }): Promise<{ outcome: "scheduled" | "duplicate" | "superseded" }> {
    const now = Date.now();
    let outcome: "scheduled" | "duplicate" | "superseded" = "scheduled";

    this.ctx.storage.transactionSync(() => {
      const delivery = this.sql.exec(
        "INSERT OR IGNORE INTO template_release_deliveries (delivery_id) VALUES (?)",
        deliveryId,
      );
      if (delivery.rowsWritten === 0) {
        outcome = "duplicate";
        return;
      }

      const existing = this.sql
        .exec<{ version: string; state: string }>(
          "SELECT version, state FROM template_release_fanouts",
        )
        .toArray();

      for (const row of existing) {
        const cmp = compareSemver(row.version, version);
        if (cmp > 0) {
          // A strictly newer release is already recorded.
          outcome = "superseded";
          return;
        }
        if (cmp === 0) {
          outcome = "duplicate";
          return;
        }
      }

      // Supersede strictly older non-completed fan-outs.
      for (const row of existing) {
        if (
          compareSemver(row.version, version) < 0 &&
          (row.state === "cooling_down" || row.state === "fanning_out")
        ) {
          this.sql.exec(
            "UPDATE template_release_fanouts SET state = 'superseded' WHERE version = ?",
            row.version,
          );
        }
      }

      this.sql.exec(
        `INSERT INTO template_release_fanouts
          (version, tag_name, published_at, fanout_after, state, cursor_repository_id, failed_recipient_attempts, created_at)
         VALUES (?, ?, ?, ?, 'cooling_down', 0, 0, ?)`,
        version,
        tagName,
        publishedAt,
        fanoutAfter,
        now,
      );
    });

    if (outcome === "scheduled") {
      await this.scheduleNextAlarm(Math.max(now, fanoutAfter));
    }
    return { outcome };
  }

  getFanoutState(version: string) {
    return this.sql
      .exec<{
        version: string;
        tagName: string;
        state: string;
        cursorRepositoryId: number;
        failedRecipientAttempts: number;
        fanoutAfter: number;
      }>(
        `SELECT version, tag_name AS tagName, state,
                cursor_repository_id AS cursorRepositoryId,
                failed_recipient_attempts AS failedRecipientAttempts,
                fanout_after AS fanoutAfter
         FROM template_release_fanouts WHERE version = ?`,
        version,
      )
      .toArray()[0];
  }

  getFanoutFailures(version: string) {
    return this.sql
      .exec<{
        version: string;
        repositoryId: number;
        error: string;
        recordedAt: number;
      }>(
        `SELECT version, repository_id AS repositoryId, error, recorded_at AS recordedAt
         FROM fanout_failures WHERE version = ? ORDER BY repository_id ASC`,
        version,
      )
      .toArray();
  }

  async apply(deliveryId: string, change: RegistrationChange): Promise<void> {
    const invalidatedRepoIds: number[] = [];

    this.ctx.storage.transactionSync(() => {
      const delivery = this.sql.exec(
        "INSERT OR IGNORE INTO registration_deliveries (id) VALUES (?)",
        deliveryId,
      );
      if (delivery.rowsWritten === 0) return;

      if (change.action === "uninstall") {
        const affected = this.sql
          .exec<{ repository_id: number }>(
            "SELECT repository_id FROM registrations WHERE installation_id = ?",
            change.installationId,
          )
          .toArray();
        for (const row of affected) invalidatedRepoIds.push(row.repository_id);
        this.sql.exec(
          "INSERT OR IGNORE INTO uninstalled_installations (id) VALUES (?)",
          change.installationId,
        );
        this.sql.exec(
          "DELETE FROM registrations WHERE installation_id = ?",
          change.installationId,
        );
        return;
      }

      // An installation keeps its ID until it is uninstalled. A later delivery
      // for that ID cannot restore its registration.
      const uninstalled = this.sql
        .exec(
          "SELECT id FROM uninstalled_installations WHERE id = ?",
          change.installationId,
        )
        .toArray();
      if (uninstalled.length > 0) return;

      for (const repositoryId of change.repositoryIds) {
        if (change.action === "register") {
          const prev = this.sql
            .exec<{ installation_id: number; repository_owner_id: number }>(
              "SELECT installation_id, repository_owner_id FROM registrations WHERE repository_id = ?",
              repositoryId,
            )
            .toArray()[0];
          if (
            prev &&
            (prev.installation_id !== change.installationId ||
              prev.repository_owner_id !== change.repositoryOwnerId)
          ) {
            invalidatedRepoIds.push(repositoryId);
          }
          this.sql.exec(
            `INSERT INTO registrations (repository_id, installation_id, repository_owner_id, template_updates_subscribed, template_updates_subscribed_at, subscription_token)
             VALUES (?, ?, ?, 0, NULL, NULL)
             ON CONFLICT (repository_id) DO UPDATE
               SET template_updates_subscribed = CASE
                     WHEN registrations.installation_id != excluded.installation_id
                       OR registrations.repository_owner_id != excluded.repository_owner_id
                     THEN 0
                     ELSE registrations.template_updates_subscribed
                   END,
                   template_updates_subscribed_at = CASE
                     WHEN registrations.installation_id != excluded.installation_id
                       OR registrations.repository_owner_id != excluded.repository_owner_id
                     THEN NULL
                     ELSE registrations.template_updates_subscribed_at
                   END,
                   subscription_token = CASE
                     WHEN registrations.installation_id != excluded.installation_id
                       OR registrations.repository_owner_id != excluded.repository_owner_id
                     THEN NULL
                     ELSE registrations.subscription_token
                   END,
                   installation_id = excluded.installation_id,
                   repository_owner_id = excluded.repository_owner_id`,
            repositoryId,
            change.installationId,
            change.repositoryOwnerId,
          );
        } else {
          const res = this.sql.exec(
            "DELETE FROM registrations WHERE repository_id = ? AND installation_id = ?",
            repositoryId,
            change.installationId,
          );
          if (res.rowsWritten > 0) invalidatedRepoIds.push(repositoryId);
        }
      }
    });

    // Cancel any pending fan-out dispatches in RepositoryTemplateUpdates for
    // removed, uninstalled, or replaced repositories so a subsequent
    // re-registration cannot revive an old pending delivery.
    if (this.env.REPOSITORY_TEMPLATE_UPDATES) {
      for (const repositoryId of invalidatedRepoIds) {
        try {
          await this.env.REPOSITORY_TEMPLATE_UPDATES.getByName(
            String(repositoryId),
          ).markFanoutsUnsubscribed();
        } catch {
          // Best-effort cancellation; alarm() also checks registration state.
        }
      }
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
      // Optional alert failures never block fan-out progress.
    }
  }

  private emitFailureSpan(
    name: string,
    repositoryId: number,
    version: string,
    detail: string,
  ): void {
    const span = startSpan(this.env, name, SPAN_INTERNAL);
    if (!span) return;
    span.set({
      "repository.id": repositoryId,
      "template.target_version": version,
      "dispatch.state": "failed",
      "error.type": name,
    });
    span.fail(detail);
    exportSpan(this.env, this.ctx, span);
  }

  private async scheduleNextAlarm(targetAt?: number): Promise<void> {
    const candidates: number[] = [];
    if (typeof targetAt === "number") candidates.push(targetAt);

    // Include both cooling_down and in-progress fanning_out deadlines so an
    // unrelated upsertSessionLookup never displaces an active fan-out alarm.
    const nextFanout = this.sql
      .exec<{ fanoutAfter: number }>(
        `SELECT MIN(fanout_after) AS fanoutAfter
         FROM template_release_fanouts
         WHERE state IN ('cooling_down', 'fanning_out')`,
      )
      .toArray()[0]?.fanoutAfter;
    if (typeof nextFanout === "number") candidates.push(nextFanout);

    const nextExpiry = this.sql
      .exec<{ expiresAt: number }>(
        "SELECT MIN(lookup_expires_at) AS expiresAt FROM template_update_sessions",
      )
      .toArray()[0]?.expiresAt;
    if (typeof nextExpiry === "number") candidates.push(nextExpiry);

    if (candidates.length > 0) {
      await this.ctx.storage.setAlarm(Math.min(...candidates));
    }
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    // Prune expired reverse-lookup entries.
    this.sql.exec(
      "DELETE FROM template_update_sessions WHERE lookup_expires_at <= ?",
      now,
    );

    const activeFanouts = this.sql
      .exec<{
        version: string;
        tagName: string;
        state: string;
        cursorRepositoryId: number;
        failedRecipientAttempts: number;
        fanoutAfter: number;
      }>(
        `SELECT version, tag_name AS tagName, state,
                cursor_repository_id AS cursorRepositoryId,
                failed_recipient_attempts AS failedRecipientAttempts,
                fanout_after AS fanoutAfter
         FROM template_release_fanouts
         WHERE state IN ('cooling_down', 'fanning_out') AND fanout_after <= ?
         ORDER BY created_at DESC`,
        now,
      )
      .toArray();

    let nextAlarmAt: number | undefined;

    if (activeFanouts.length > 0 && this.env.REPOSITORY_TEMPLATE_UPDATES) {
      const fanout = activeFanouts[0];
      if (fanout.state === "cooling_down") {
        this.sql.exec(
          "UPDATE template_release_fanouts SET state = 'fanning_out' WHERE version = ?",
          fanout.version,
        );
      }

      const batch = this.sql
        .exec<{
          repositoryId: number;
          repositoryOwnerId: number;
          subscriptionToken: string | null;
        }>(
          `SELECT repository_id AS repositoryId,
                  repository_owner_id AS repositoryOwnerId,
                  subscription_token AS subscriptionToken
           FROM registrations
           WHERE template_updates_subscribed = 1 AND repository_id > ?
           ORDER BY repository_id ASC
           LIMIT ?`,
          fanout.cursorRepositoryId,
          FANOUT_BATCH_SIZE,
        )
        .toArray();

      let cursor = fanout.cursorRepositoryId;
      let failedAttempts = fanout.failedRecipientAttempts;
      let abortedOnError = false;

      for (const recipient of batch) {
        if (
          !isAccountAllowed(
            this.env.ALLOWED_GITHUB_ACCOUNT_IDS,
            recipient.repositoryOwnerId,
          )
        ) {
          cursor = recipient.repositoryId;
          failedAttempts = 0;
          this.sql.exec(
            `UPDATE template_release_fanouts
             SET cursor_repository_id = ?, failed_recipient_attempts = 0
             WHERE version = ?`,
            cursor,
            fanout.version,
          );
          continue;
        }

        try {
          await this.env.REPOSITORY_TEMPLATE_UPDATES.getByName(
            String(recipient.repositoryId),
          ).enqueueFanout({
            repositoryId: recipient.repositoryId,
            version: fanout.version,
            tagName: fanout.tagName,
            subscriptionToken: recipient.subscriptionToken,
          });
          cursor = recipient.repositoryId;
          failedAttempts = 0;
          this.sql.exec(
            `UPDATE template_release_fanouts
             SET cursor_repository_id = ?, failed_recipient_attempts = 0
             WHERE version = ?`,
            cursor,
            fanout.version,
          );
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          failedAttempts += 1;
          if (failedAttempts >= MAX_RECIPIENT_ENQUEUE_ATTEMPTS) {
            this.sql.exec(
              `INSERT OR REPLACE INTO fanout_failures (version, repository_id, error, recorded_at)
               VALUES (?, ?, ?, ?)`,
              fanout.version,
              recipient.repositoryId,
              message.slice(0, 500),
              Date.now(),
            );
            console.error(
              JSON.stringify({
                event: "template-update.fanout-enqueue-exhausted",
                version: fanout.version,
                repository_id: recipient.repositoryId,
                error: message.slice(0, 300),
              }),
            );
            this.emitFailureSpan(
              "template-update.fanout-enqueue-exhausted",
              recipient.repositoryId,
              fanout.version,
              message.slice(0, 300),
            );
            await this.sendOptionalWebhookAlert({
              event: "template-update.fanout-enqueue-exhausted",
              repository_id: recipient.repositoryId,
              version: fanout.version,
              error: message.slice(0, 300),
              content: `Template update fan-out enqueue exhausted 5 attempts for repository ${recipient.repositoryId} (${fanout.version}): ${message.slice(0, 300)}`,
              text: `Template update fan-out enqueue exhausted 5 attempts for repository ${recipient.repositoryId} (${fanout.version}): ${message.slice(0, 300)}`,
            });
            cursor = recipient.repositoryId;
            failedAttempts = 0;
            nextAlarmAt = Date.now() + FANOUT_CONTINUATION_DELAY_MS;
            this.sql.exec(
              `UPDATE template_release_fanouts
               SET cursor_repository_id = ?, failed_recipient_attempts = 0, fanout_after = ?
               WHERE version = ?`,
              cursor,
              nextAlarmAt,
              fanout.version,
            );
          } else {
            const delayMs =
              FANOUT_RETRY_BACKOFF_MS[
                Math.min(failedAttempts - 1, FANOUT_RETRY_BACKOFF_MS.length - 1)
              ];
            nextAlarmAt = Date.now() + delayMs;
            this.sql.exec(
              `UPDATE template_release_fanouts
               SET failed_recipient_attempts = ?, fanout_after = ?
               WHERE version = ?`,
              failedAttempts,
              nextAlarmAt,
              fanout.version,
            );
          }
          abortedOnError = true;
          break;
        }
      }

      if (!abortedOnError) {
        const remaining = this.sql
          .exec<{ count: number }>(
            `SELECT COUNT(*) AS count
             FROM registrations
             WHERE template_updates_subscribed = 1 AND repository_id > ?`,
            cursor,
          )
          .toArray()[0]?.count;
        if (remaining && remaining > 0) {
          nextAlarmAt = Date.now() + FANOUT_CONTINUATION_DELAY_MS;
          this.sql.exec(
            "UPDATE template_release_fanouts SET fanout_after = ? WHERE version = ?",
            nextAlarmAt,
            fanout.version,
          );
        } else {
          this.sql.exec(
            "UPDATE template_release_fanouts SET state = 'completed' WHERE version = ?",
            fanout.version,
          );
        }
      }
    }

    await this.scheduleNextAlarm(nextAlarmAt);
  }
}
