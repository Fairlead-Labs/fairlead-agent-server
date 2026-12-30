import { inTeam, type TransactionalSqlDatabase } from "./db/sql-database.js";
import type { Directory } from "./directory/index.js";
import type { MemoryService } from "./memory-service.js";
import type { Work } from "./work.js";

/**
 * A deleted account (requirement 0003, *Deleted accounts*), told by the
 * sign-in service at `POST /users/deleted`: the user's directory row is
 * marked (`deleted_at`, kept from the first time; the email cleared), then
 * their personal agents in teams are removed (their open sessions closed,
 * their credentials and unshared notes deleted), and they leave every session's and agent's
 * owners. A team's own records stay, a team they were
 * alone in too: a team is removed as a team, never by an account deletion.
 *
 * Every step is safe to repeat, so a failure part-way is finished by the
 * sign-in service's next call. The directory's rows (the user and their
 * memberships) stay for a product sharing the directory.
 *
 * A team the directory no longer has (ADR 0009, rule 9) is emptied by the
 * scheduler's hourly pass: every row of the server's in it, and its agents'
 * directory rows if any are left, after its memory at the memory service
 * where there is one (ADR 0012).
 */

/** A team's tables, children first (foreign keys), its key last. */
const TEAM_TABLES = ["memory_notes", "memory_proposals", "memory_entries", "questions", "session_subjects", "steps", "triggers", "hand_overs", "coordination_records", "runs", "agent_credentials", "oauth_pending", "session_activity", "sessions", "team_session_settings", "coordinators", "agents", "connections", "instance_usage", "usage", "credit_reserves", "credit_months", "credit_caps", "credit_grants", "credit", "team_holds", "team_keys"];

/** Every row of the server's in a team, and its agents' directory rows: one transaction, safe to repeat. */
function emptyTeam(db: TransactionalSqlDatabase, teamId: string): Promise<void> {
  return inTeam(db, teamId, async (tx) => {
    for (const table of TEAM_TABLES) await tx.query(`DELETE FROM ${table} WHERE team_id = $1`, [teamId]);
    await tx.query("DELETE FROM directory.agents WHERE team_id::text = $1", [teamId]);
  });
}

/** The teams the server holds rows of that the directory no longer has (`gone_teams()`, across row-level security, ids only), each emptied (rule 9), its memory at the service first: a failure there leaves the rows, by which the next pass finds the team again, and the others are emptied before it is thrown. An organization's id may be among them (its key is kept like a team's): the service holds nothing under it. */
export async function emptyGoneTeams(db: TransactionalSqlDatabase, memoryService?: Pick<MemoryService, "forgetTeam">): Promise<string[]> {
  const { rows } = await db.query<{ team_id: string }>("SELECT team_id FROM gone_teams() AS team_id");
  const failed: unknown[] = [];
  for (const { team_id: teamId } of rows) {
    try {
      await memoryService?.forgetTeam(teamId);
      await emptyTeam(db, teamId);
    } catch (error) {
      failed.push(error);
    }
  }
  if (failed.length > 0) throw failed[0];
  return rows.map((row) => row.team_id);
}

export type DeleteUser = (identity: { issuer: string; subject: string }) => Promise<void>;

export function createAccountDeletion({
  db,
  directory,
  work,
  now = () => new Date(),
}: {
  db: TransactionalSqlDatabase;
  directory: Pick<Directory, "markDeleted" | "allTeams">;
  work: Pick<Work, "closeSession">;
  now?: () => Date;
}): DeleteUser {
  return async (identity) => {
    const { userId } = await directory.markDeleted(identity);
    // ponytail: every team is visited, as the scheduler's hourly pass does; a per-user index of teams if deletions become frequent at scale.
    for (const { id: teamId } of await directory.allTeams()) {
      const stamp = now().toISOString();
      const open = await inTeam(db, teamId, async (tx) => {
        const owned = "SELECT id FROM directory.agents WHERE team_id = $1::text::uuid AND owner_user_id = $2::text::uuid";
        await tx.query(
          `WITH removed AS (UPDATE directory.agents SET removed_at = $3, updated_at = $3 WHERE team_id = $1::text::uuid AND owner_user_id = $2::text::uuid AND removed_at IS NULL RETURNING id)
           UPDATE agents SET profile_id = NULL, updated_at = $3, version = version + 1 WHERE team_id = $1 AND id IN (SELECT id FROM removed)`,
          [teamId, userId, stamp],
        );
        await tx.query(`UPDATE agents SET profile_id = NULL WHERE team_id = $1 AND id IN (${owned}) AND profile_id IS NOT NULL`, [teamId, userId]);
        await tx.query(`DELETE FROM agent_credentials WHERE team_id = $1 AND agent_id IN (${owned})`, [teamId, userId]);
        // What their agents noted and the memory does not hold yet, shared or not: no agent is left whose model is asked. What it holds is the team's.
        await tx.query(`DELETE FROM memory_notes WHERE team_id = $1 AND session_id IN (SELECT id FROM sessions WHERE team_id = $1 AND agent_id IN (${owned}))`, [teamId, userId]);
        await tx.query(`DELETE FROM oauth_pending WHERE team_id = $1 AND (user_id = $2 OR agent_id IN (${owned}))`, [teamId, userId]);
        await tx.query(
          `UPDATE sessions SET owner_user_ids = array_remove(owner_user_ids, $2), updated_at = $3, version = version + 1 WHERE team_id = $1 AND $2 = ANY (owner_user_ids)`,
          [teamId, userId, stamp],
        );
        // An earlier version's, read by nothing any more.
        await tx.query(`UPDATE memory_proposals SET owner_user_ids = array_remove(owner_user_ids, $2) WHERE team_id = $1 AND $2 = ANY (owner_user_ids)`, [teamId, userId]);
        await tx.query(
          `UPDATE agents SET default_owner_user_ids = array_remove(default_owner_user_ids, $2), updated_at = $3, version = version + 1 WHERE team_id = $1 AND $2 = ANY (default_owner_user_ids)`,
          [teamId, userId, stamp],
        );
        const { rows } = await tx.query<{ id: string }>(`SELECT id FROM sessions WHERE team_id = $1 AND state = 'open' AND agent_id IN (${owned})`, [teamId, userId]);
        return rows.map((row) => row.id);
      });
      for (const sessionId of open) await work.closeSession(teamId, sessionId, "agent-removed");
    }
  };
}
