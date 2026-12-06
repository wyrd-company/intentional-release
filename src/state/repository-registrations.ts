import { DurableObject } from "cloudflare:workers";

export type Registration = {
  installationId: number;
  repositoryId: number;
  repositoryOwnerId: number;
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

export class RepositoryRegistrations extends DurableObject {
  private readonly sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS registrations (
        repository_id INTEGER PRIMARY KEY,
        installation_id INTEGER NOT NULL,
        repository_owner_id INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS registrations_by_installation
        ON registrations(installation_id);
      CREATE TABLE IF NOT EXISTS uninstalled_installations (
        id INTEGER PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS registration_deliveries (
        id TEXT PRIMARY KEY
      );
    `);
  }

  getRegistration(repositoryId: number): Registration | undefined {
    return this.sql
      .exec<Registration>(
        `SELECT installation_id AS installationId, repository_id AS repositoryId,
                repository_owner_id AS repositoryOwnerId
         FROM registrations WHERE repository_id = ?`,
        repositoryId,
      )
      .toArray()[0];
  }

  apply(deliveryId: string, change: RegistrationChange): void {
    this.ctx.storage.transactionSync(() => {
      const delivery = this.sql.exec(
        "INSERT OR IGNORE INTO registration_deliveries (id) VALUES (?)",
        deliveryId,
      );
      if (delivery.rowsWritten === 0) return;

      if (change.action === "uninstall") {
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
          this.sql.exec(
            `INSERT INTO registrations (repository_id, installation_id, repository_owner_id)
             VALUES (?, ?, ?)
             ON CONFLICT (repository_id) DO UPDATE
               SET installation_id = excluded.installation_id,
                   repository_owner_id = excluded.repository_owner_id`,
            repositoryId,
            change.installationId,
            change.repositoryOwnerId,
          );
        } else {
          this.sql.exec(
            "DELETE FROM registrations WHERE repository_id = ? AND installation_id = ?",
            repositoryId,
            change.installationId,
          );
        }
      }
    });
  }
}
