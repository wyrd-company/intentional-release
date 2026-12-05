import { DurableObject } from "cloudflare:workers";

export class ReleaseIndex extends DurableObject {
  private readonly sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS release_checks (
        release_id TEXT PRIMARY KEY,
        check_run_id INTEGER NOT NULL UNIQUE
      );
    `);
  }

  recordReleaseCheck(releaseId: string, checkRunId: number): void {
    this.sql.exec(
      `INSERT INTO release_checks (release_id, check_run_id) VALUES (?, ?)
       ON CONFLICT (release_id) DO UPDATE SET check_run_id = excluded.check_run_id`,
      releaseId,
      checkRunId,
    );
  }

  findReleaseForCheckRun(checkRunId: number): string | undefined {
    return this.sql
      .exec<{ release_id: string }>(
        "SELECT release_id FROM release_checks WHERE check_run_id = ?",
        checkRunId,
      )
      .toArray()[0]?.release_id;
  }
}
