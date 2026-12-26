import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { SqlDatabase, TransactionalSqlDatabase } from "../db/sql-database.js";

/**
 * The directory (requirement 0003): users, teams, members,
 * invitations, join codes and agents, in the Postgres schema `directory`,
 * which another product on the same database may share. Nothing
 * product-specific lives here, and this repository alone changes these
 * tables (an agent's row is written by this server's agent store, in the
 * transaction that writes its own; ADR 0009).
 *
 * Unlike every other store it is not reached through `forTeam`: it is what
 * says who is in which team. Every call names its team or its user.
 */



export type TeamRole = "admin" | "member";
export interface DirectoryUser {
  id: string;
  issuer: string;
  subject: string;
  /** The verified email its last token carried, lower case; null when it carried none or the account was deleted. */
  email: string | null;
  /** The sign-in service deleted the account (`POST /users/deleted`): never signed in again. */
  deleted: boolean;
}
export interface DirectoryTeam {
  id: string;
  name: string;
  createdAt: string;
  /** The department the team sits in, and that department's organization (directory migration `0005-organizations`). */
  departmentId: string;
  organizationId: string;
}
export interface DirectoryMember {
  userId: string;
  email: string | null;
  role: TeamRole;
  joinedAt: string;
}
export interface Invitation {
  id: string;
  teamId: string;
  email: string;
  role: TeamRole;
  expiresAt: string;
}
export interface JoinCode {
  id: string;
  teamId: string;
  role: TeamRole;
  expiresAt: string;
  usesLeft: number;
}

/** An agent as every product knows it (ADR 0009): its id, team, name, description, owner (a personal agent's, fixed) and removal. */
export interface DirectoryAgent {
  id: string;
  teamId: string;
  name: string;
  description: string;
  /** The person a personal agent belongs to; null for a team's agent. */
  ownerUserId: string | null;
  createdAt: string;
  updatedAt: string;
  removedAt: string | null;
}

/** An agent's name as every product holds it: trimmed, 1 to 100 code points (the table checks the same). */
export const isAgentName = (value: unknown): value is string => typeof value === "string" && value.trim().length >= 1 && [...value.trim()].length <= 100;
/** An agent's description: at most 1,000 code points. */
export const isAgentDescription = (value: unknown): value is string => typeof value === "string" && [...value].length <= 1000;

/** `invalid`: the input; `not-found`: no such thing for this caller, never saying which part; `last-admin`: a team keeps one. */
export class DirectoryError extends Error {
  constructor(readonly code: "invalid" | "not-found" | "last-admin") {
    super(`Directory: ${code}`);
    this.name = "DirectoryError";
  }
}

export interface Directory {
  /** The user of this issuer and subject, made at first sight. `email` only when the token verified it; a deleted user's row is answered unchanged. */
  signIn(identity: { issuer: string; subject: string; email: string | null }): Promise<DirectoryUser>;
  /** Marks the account deleted (its row kept, made when unknown, its email cleared); a second time keeps the first time. Answers the user. */
  markDeleted(identity: { issuer: string; subject: string }): Promise<{ userId: string }>;
  /**
   * The teams whose only admin this live account is while another member's
   * account is live, then the organizations whose only admin it is while
   * anybody else live is in them, each oldest first: what keeps the account
   * from being deleted. A team or an organization of their own, an unknown or
   * a deleted account: none. Reads only.
   */
  onlyAdminOf(identity: { issuer: string; subject: string }): Promise<{ id: string; name: string }[]>;
  /** The team's retention in days (null: none set; the server's records then keep 30). */
  retentionDays(teamId: string): Promise<number | null>;
  /** A team, its creator its admin; in its own organization and department named after it (the creator their admin) unless `departmentId` names one. */
  createTeam(userId: string, name: string, options?: { departmentId?: string }): Promise<DirectoryTeam>;
  renameTeam(teamId: string, name: string): Promise<void>;
  /** Removes the team, and its organization once that holds no team. */
  removeTeam(teamId: string): Promise<void>;
  teamsOf(userId: string): Promise<(DirectoryTeam & { role: TeamRole })[]>;
  /** Every team, for an installation admin: names only, nothing of their members. */
  allTeams(): Promise<DirectoryTeam[]>;
  findTeam(teamId: string): Promise<DirectoryTeam | undefined>;
  members(teamId: string): Promise<DirectoryMember[]>;
  /** A member's own role; an organization's or department's admin who is no member has none (`standingIn`). */
  roleOf(teamId: string, userId: string): Promise<TeamRole | undefined>;
  /** What the user may act as in the team: an admin as the admin of its organization or department, member or not, else their own role. */
  standingIn(teamId: string, userId: string): Promise<TeamRole | undefined>;
  /** Everyone whose account is live and who stands as an admin in the team, and since when they last became one, longest first. */
  adminsOf(teamId: string): Promise<{ userId: string; since: string }[]>;
  /** What the user is in the organization: its admin, an admin of one of its departments, or a member of one of its teams (the first that holds); none, unknown ids included: undefined. */
  organizationRoleOf(organizationId: string, userId: string): Promise<"admin" | "department-admin" | "member" | undefined>;
  /** Adds a known user; one who is a member already stays as they are. */
  addMember(teamId: string, userId: string, role: TeamRole): Promise<void>;
  setRole(teamId: string, userId: string, role: TeamRole): Promise<void>;
  removeMember(teamId: string, userId: string): Promise<void>;
  invite(teamId: string, invitation: { email: string; role: TeamRole; expiresAt: Date }): Promise<Invitation>;
  invitations(teamId: string): Promise<Invitation[]>;
  /** The open invitations for a verified email, with their teams' names. */
  invitationsFor(email: string): Promise<(Invitation & { teamName: string })[]>;
  revokeInvitation(teamId: string, id: string): Promise<void>;
  acceptInvitation(id: string, userId: string): Promise<void>;
  /** `code` is shown here once; only its hash is kept. */
  createJoinCode(teamId: string, options: { role: TeamRole; expiresAt: Date; uses: number }): Promise<{ code: string; record: JoinCode }>;
  joinCodes(teamId: string): Promise<JoinCode[]>;
  revokeJoinCode(teamId: string, id: string): Promise<void>;
  join(code: string, userId: string): Promise<void>;
  /**
   * The one read of agents (ADR 0009): a team's, oldest first, live ones
   * unless `removed`; `id` one of them; `ownerUserId` a person's own (null:
   * the team's, without an owner). Another team's never, whatever is named.
   */
  agents(teamId: string, query?: { id?: string; ownerUserId?: string | null; removed?: boolean }): Promise<DirectoryAgent[]>;
  /** Deletes the team's agents removed before `before` for good, with what every product keeps under their ids by its foreign key; answers how many. */
  purgeRemovedAgents(teamId: string, before: Date): Promise<number>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const iso = (value: Date | string) => new Date(value).toISOString();
const hashOf = (code: string) => createHash("sha256").update(code).digest("hex");
const teamName = (name: string) => {
  const trimmed = name.trim();
  if (trimmed.length < 1 || [...trimmed].length > 100) throw new DirectoryError("invalid");
  return trimmed;
};
/** An id that cannot be one finds nothing, as an unknown one does (and never reaches a uuid cast). */
const known = (...ids: string[]) => {
  if (!ids.every((id) => UUID.test(id))) throw new DirectoryError("not-found");
};
type TeamRow = { id: string; name: string; created_at: Date; department_id: string; organization_id: string };
const TEAM_SELECT = "SELECT t.id, t.name, t.created_at, t.department_id, d.organization_id FROM directory.teams t JOIN directory.departments d ON d.id = t.department_id";
const teamOf = (row: TeamRow): DirectoryTeam => ({ id: row.id, name: row.name, createdAt: iso(row.created_at), departmentId: row.department_id, organizationId: row.organization_id });
const found = (rows: unknown[]) => {
  if (rows.length === 0) throw new DirectoryError("not-found");
};

export function createDirectory(db: TransactionalSqlDatabase, { now = () => new Date() }: { now?: () => Date } = {}): Directory {
  /** The team's row locked for the transaction, so two changes to its admins cannot both pass the last-admin check. */
  const lockTeam = async (tx: SqlDatabase, teamId: string) => found((await tx.query("SELECT id FROM directory.teams WHERE id = $1 FOR UPDATE", [teamId])).rows);
  const insertMember = (tx: SqlDatabase, teamId: string, userId: string, role: TeamRole) =>
    tx.query("INSERT INTO directory.members (team_id, user_id, role, joined_at) VALUES ($1, $2, $3, $4) ON CONFLICT (team_id, user_id) DO NOTHING", [teamId, userId, role, now()]);
  /** Refuses when `userId` is the team's only admin whose account is live (a deleted account is no admin, as in `onlyAdminOf`). */
  const mayLoseAdmin = async (tx: SqlDatabase, teamId: string, userId: string) => {
    await lockTeam(tx, teamId);
    const { rows } = await tx.query<{ user_id: string; role: TeamRole; live: boolean }>(
      `SELECT m.user_id, m.role, u.deleted_at IS NULL AS live FROM directory.members m JOIN directory.users u ON u.id = m.user_id
        WHERE m.team_id = $1 AND (m.user_id = $2 OR m.role = 'admin')`,
      [teamId, userId],
    );
    const self = rows.find((row) => row.user_id === userId);
    if (!self) throw new DirectoryError("not-found");
    const liveAdmins = rows.filter((row) => row.role === "admin" && row.live);
    if (self.role === "admin" && self.live && liveAdmins.length === 1) throw new DirectoryError("last-admin");
  };

  return {
    async signIn({ issuer, subject, email }) {
      if (!issuer || !subject) throw new DirectoryError("invalid");
      const { rows } = await db.query<{ id: string; email: string | null; deleted: boolean }>(
        `INSERT INTO directory.users (id, issuer, subject, email, created_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (issuer, subject) DO UPDATE SET email = CASE WHEN directory.users.deleted_at IS NULL THEN EXCLUDED.email ELSE directory.users.email END
         RETURNING id, email, deleted_at IS NOT NULL AS deleted`,
        [randomUUID(), issuer, subject, email?.toLowerCase() ?? null, now()],
      );
      return { id: rows[0]!.id, issuer, subject, email: rows[0]!.email, deleted: rows[0]!.deleted };
    },

    async markDeleted({ issuer, subject }) {
      if (!issuer || !subject) throw new DirectoryError("invalid");
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO directory.users (id, issuer, subject, email, created_at, deleted_at) VALUES ($1, $2, $3, NULL, $4, $4)
         ON CONFLICT (issuer, subject) DO UPDATE SET email = NULL, deleted_at = coalesce(directory.users.deleted_at, EXCLUDED.deleted_at)
         RETURNING id`,
        [randomUUID(), issuer, subject, now()],
      );
      return { userId: rows[0]!.id };
    },

    async onlyAdminOf({ issuer, subject }) {
      const others = (role: string) =>
        `EXISTS (SELECT 1 FROM directory.members o JOIN directory.users ou ON ou.id = o.user_id WHERE o.team_id = m.team_id AND o.user_id <> u.id AND ou.deleted_at IS NULL${role})`;
      const { rows } = await db.query<{ id: string; name: string }>(
        `SELECT t.id, t.name FROM directory.users u
         JOIN directory.members m ON m.user_id = u.id AND m.role = 'admin'
         JOIN directory.teams t ON t.id = m.team_id AND (t.gone_at IS NULL OR t.gone_at > $3)
         WHERE u.issuer = $1 AND u.subject = $2 AND u.deleted_at IS NULL AND ${others("")} AND NOT ${others(" AND o.role = 'admin'")}
         ORDER BY t.created_at, t.id`,
        [issuer, subject, now()],
      );
      // In an organization: a member of one of its live teams, or a department's admin. Without a live team it is not listed: this directory cannot tell whether the product still has it.
      const live = "(t.gone_at IS NULL OR t.gone_at > $3)";
      const teamsOf = "directory.teams t JOIN directory.departments d ON d.id = t.department_id";
      const other = (table: string, where: string) => `EXISTS (SELECT 1 FROM ${table} JOIN directory.users ou ON ou.id = x.user_id WHERE ${where} AND x.user_id <> u.id AND ou.deleted_at IS NULL)`;
      const organizations = await db.query<{ id: string; name: string }>(
        `SELECT o.id, o.name FROM directory.users u
         JOIN directory.organization_admins a ON a.user_id = u.id
         JOIN directory.organizations o ON o.id = a.organization_id
         WHERE u.issuer = $1 AND u.subject = $2 AND u.deleted_at IS NULL
           AND NOT ${other("directory.organization_admins x", "x.organization_id = o.id")}
           AND EXISTS (SELECT 1 FROM ${teamsOf} WHERE d.organization_id = o.id AND ${live})
           AND (${other(`${teamsOf} JOIN directory.members x ON x.team_id = t.id`, `d.organization_id = o.id AND ${live}`)}
             OR ${other("directory.departments d JOIN directory.department_admins x ON x.department_id = d.id", "d.organization_id = o.id")})
         ORDER BY o.created_at, o.id`,
        [issuer, subject, now()],
      );
      return [...rows, ...organizations.rows].map((row) => ({ id: row.id, name: row.name }));
    },

    async retentionDays(teamId) {
      if (!UUID.test(teamId)) return null;
      const { rows } = await db.query<{ retention_days: number | null }>("SELECT retention_days FROM directory.teams WHERE id = $1", [teamId]);
      return rows[0]?.retention_days ?? null;
    },

    async createTeam(userId, name, { departmentId } = {}) {
      known(userId, ...(departmentId === undefined ? [] : [departmentId]));
      const id = randomUUID();
      const createdAt = iso(now());
      return db.transaction(async (tx) => {
        if (departmentId !== undefined) found((await tx.query("SELECT id FROM directory.departments WHERE id = $1", [departmentId])).rows);
        await tx.query("INSERT INTO directory.teams (id, name, created_at, department_id) VALUES ($1, $2, $3, $4)", [id, teamName(name), createdAt, departmentId ?? null]);
        await insertMember(tx, id, userId, "admin");
        const team = (await tx.query<TeamRow>(`${TEAM_SELECT} WHERE t.id = $1`, [id])).rows.map(teamOf)[0]!;
        if (departmentId === undefined) {
          await tx.query("INSERT INTO directory.organization_admins (organization_id, user_id, granted_at) VALUES ($1, $2, $3)", [team.organizationId, userId, createdAt]);
        }
        return team;
      });
    },

    async renameTeam(teamId, name) {
      known(teamId);
      found((await db.query("UPDATE directory.teams SET name = $2 WHERE id = $1 RETURNING id", [teamId, teamName(name)])).rows);
    },

    async removeTeam(teamId) {
      known(teamId);
      await db.transaction(async (tx) => {
        const { rows } = await tx.query<{ organization_id: string }>(
          "DELETE FROM directory.teams t USING directory.departments d WHERE t.id = $1 AND d.id = t.department_id RETURNING d.organization_id",
          [teamId],
        );
        found(rows);
        // Its organization goes with its last team (its departments and admins with it).
        await tx.query(
          "DELETE FROM directory.organizations o WHERE o.id = $1 AND NOT EXISTS (SELECT 1 FROM directory.teams t JOIN directory.departments d ON d.id = t.department_id WHERE d.organization_id = o.id)",
          [rows[0]!.organization_id],
        );
      });
    },

    async teamsOf(userId) {
      known(userId);
      const { rows } = await db.query<TeamRow & { role: TeamRole }>(
        `${TEAM_SELECT.replace("SELECT", "SELECT m.role,")} JOIN directory.members m ON m.team_id = t.id WHERE m.user_id = $1 ORDER BY t.created_at, t.id`,
        [userId],
      );
      return rows.map((row) => ({ ...teamOf(row), role: row.role }));
    },

    async findTeam(teamId) {
      if (!UUID.test(teamId)) return undefined;
      return (await db.query<TeamRow>(`${TEAM_SELECT} WHERE t.id = $1`, [teamId])).rows.map(teamOf)[0];
    },

    async allTeams() {
      return (await db.query<TeamRow>(`${TEAM_SELECT} ORDER BY t.created_at, t.id`)).rows.map(teamOf);
    },

    async members(teamId) {
      known(teamId);
      const { rows } = await db.query<{ user_id: string; email: string | null; role: TeamRole; joined_at: Date }>(
        "SELECT m.user_id, u.email, m.role, m.joined_at FROM directory.members m JOIN directory.users u ON u.id = m.user_id WHERE m.team_id = $1 ORDER BY m.joined_at, m.user_id",
        [teamId],
      );
      return rows.map((row) => ({ userId: row.user_id, email: row.email, role: row.role, joinedAt: iso(row.joined_at) }));
    },

    async roleOf(teamId, userId) {
      if (!UUID.test(teamId) || !UUID.test(userId)) return undefined;
      return (await db.query<{ role: TeamRole }>("SELECT role FROM directory.members WHERE team_id = $1 AND user_id = $2", [teamId, userId])).rows[0]?.role;
    },

    async standingIn(teamId, userId) {
      if (!UUID.test(teamId) || !UUID.test(userId)) return undefined;
      const { rows } = await db.query<{ role: TeamRole }>(
        `SELECT role FROM (SELECT 'admin' AS role FROM directory.teams t JOIN directory.department_admins a ON a.department_id = t.department_id WHERE t.id = $1 AND a.user_id = $2
         UNION ALL SELECT 'admin' FROM directory.teams t JOIN directory.departments d ON d.id = t.department_id JOIN directory.organization_admins a ON a.organization_id = d.organization_id WHERE t.id = $1 AND a.user_id = $2
         UNION ALL SELECT role FROM directory.members WHERE team_id = $1 AND user_id = $2) r
         ORDER BY role = 'admin' DESC LIMIT 1`,
        [teamId, userId],
      );
      return rows[0]?.role;
    },

    async adminsOf(teamId) {
      if (!UUID.test(teamId)) return [];
      const { rows } = await db.query<{ user_id: string; since: Date }>(
        `SELECT a.user_id, min(a.since) AS since FROM (SELECT user_id, admin_since AS since FROM directory.members WHERE team_id = $1 AND role = 'admin'
         UNION ALL SELECT a.user_id, a.granted_at FROM directory.teams t JOIN directory.department_admins a ON a.department_id = t.department_id WHERE t.id = $1
         UNION ALL SELECT a.user_id, a.granted_at FROM directory.teams t JOIN directory.departments d ON d.id = t.department_id JOIN directory.organization_admins a ON a.organization_id = d.organization_id WHERE t.id = $1) a
         JOIN directory.users u ON u.id = a.user_id AND u.deleted_at IS NULL GROUP BY a.user_id ORDER BY 2, 1`,
        [teamId],
      );
      return rows.map((row) => ({ userId: row.user_id, since: iso(row.since) }));
    },

    async organizationRoleOf(organizationId, userId) {
      if (!UUID.test(organizationId) || !UUID.test(userId)) return undefined;
      const { rows } = await db.query<{ role: "admin" | "department-admin" | "member" }>(
        `SELECT role FROM (SELECT 'admin' AS role FROM directory.organization_admins WHERE organization_id = $1 AND user_id = $2
         UNION ALL SELECT 'department-admin' FROM directory.department_admins a JOIN directory.departments d ON d.id = a.department_id WHERE d.organization_id = $1 AND a.user_id = $2
         UNION ALL SELECT 'member' FROM directory.members m JOIN directory.teams t ON t.id = m.team_id JOIN directory.departments d ON d.id = t.department_id WHERE d.organization_id = $1 AND m.user_id = $2) r
         ORDER BY array_position(ARRAY['admin', 'department-admin', 'member'], role) LIMIT 1`,
        [organizationId, userId],
      );
      return rows[0]?.role;
    },

    async addMember(teamId, userId, role) {
      known(teamId, userId);
      return db.transaction(async (tx) => {
        await lockTeam(tx, teamId);
        found((await tx.query("SELECT id FROM directory.users WHERE id = $1", [userId])).rows);
        await insertMember(tx, teamId, userId, role);
      });
    },

    async setRole(teamId, userId, role) {
      known(teamId, userId);
      return db.transaction(async (tx) => {
        if (role === "admin") await lockTeam(tx, teamId);
        else await mayLoseAdmin(tx, teamId, userId);
        found((await tx.query("UPDATE directory.members SET role = $3, admin_since = coalesce(admin_since, $4) WHERE team_id = $1 AND user_id = $2 RETURNING user_id", [teamId, userId, role, now()])).rows);
      });
    },

    async removeMember(teamId, userId) {
      known(teamId, userId);
      return db.transaction(async (tx) => {
        await mayLoseAdmin(tx, teamId, userId);
        await tx.query("DELETE FROM directory.members WHERE team_id = $1 AND user_id = $2", [teamId, userId]);
      });
    },

    async invite(teamId, { email, role, expiresAt }) {
      known(teamId);
      const address = email.trim().toLowerCase();
      if (!EMAIL.test(address)) throw new DirectoryError("invalid");
      const invitation = { id: randomUUID(), teamId, email: address, role, expiresAt: iso(expiresAt) };
      return db.transaction(async (tx) => {
        await lockTeam(tx, teamId);
        await tx.query("INSERT INTO directory.invitations (id, team_id, email, role, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)", [invitation.id, teamId, address, role, invitation.expiresAt, now()]);
        return invitation;
      });
    },

    async invitations(teamId) {
      known(teamId);
      const { rows } = await db.query<{ id: string; email: string; role: TeamRole; expires_at: Date }>("SELECT id, email, role, expires_at FROM directory.invitations WHERE team_id = $1 AND expires_at > $2 ORDER BY created_at, id", [teamId, now()]);
      return rows.map((row) => ({ id: row.id, teamId, email: row.email, role: row.role, expiresAt: iso(row.expires_at) }));
    },

    async invitationsFor(email) {
      const { rows } = await db.query<{ id: string; team_id: string; name: string; email: string; role: TeamRole; expires_at: Date }>(
        "SELECT i.id, i.team_id, t.name, i.email, i.role, i.expires_at FROM directory.invitations i JOIN directory.teams t ON t.id = i.team_id WHERE i.email = $1 AND i.expires_at > $2 ORDER BY i.created_at, i.id",
        [email.toLowerCase(), now()],
      );
      return rows.map((row) => ({ id: row.id, teamId: row.team_id, teamName: row.name, email: row.email, role: row.role, expiresAt: iso(row.expires_at) }));
    },

    async revokeInvitation(teamId, id) {
      known(teamId, id);
      found((await db.query("DELETE FROM directory.invitations WHERE team_id = $1 AND id = $2 RETURNING id", [teamId, id])).rows);
    },

    async acceptInvitation(id, userId) {
      known(id, userId);
      return db.transaction(async (tx) => {
        // Used up by the one statement that checks it: its email is the user's, and it has not expired.
        const { rows } = await tx.query<{ team_id: string; role: TeamRole }>(
          `DELETE FROM directory.invitations i USING directory.users u
           WHERE i.id = $1 AND u.id = $2 AND u.email = i.email AND i.expires_at > $3 RETURNING i.team_id, i.role`,
          [id, userId, now()],
        );
        found(rows);
        await insertMember(tx, rows[0]!.team_id, userId, rows[0]!.role);
      });
    },

    async createJoinCode(teamId, { role, expiresAt, uses }) {
      known(teamId);
      if (!Number.isInteger(uses) || uses < 1 || uses > 10_000) throw new DirectoryError("invalid");
      const code = randomBytes(24).toString("base64url");
      const record = { id: randomUUID(), teamId, role, expiresAt: iso(expiresAt), usesLeft: uses };
      return db.transaction(async (tx) => {
        await lockTeam(tx, teamId);
        await tx.query("INSERT INTO directory.join_codes (id, team_id, code_hash, role, expires_at, uses_left, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)", [record.id, teamId, hashOf(code), role, record.expiresAt, uses, now()]);
        return { code, record };
      });
    },

    async joinCodes(teamId) {
      known(teamId);
      const { rows } = await db.query<{ id: string; role: TeamRole; expires_at: Date; uses_left: number }>("SELECT id, role, expires_at, uses_left FROM directory.join_codes WHERE team_id = $1 AND expires_at > $2 AND uses_left > 0 ORDER BY created_at, id", [teamId, now()]);
      return rows.map((row) => ({ id: row.id, teamId, role: row.role, expiresAt: iso(row.expires_at), usesLeft: row.uses_left }));
    },

    async revokeJoinCode(teamId, id) {
      known(teamId, id);
      found((await db.query("DELETE FROM directory.join_codes WHERE team_id = $1 AND id = $2 RETURNING id", [teamId, id])).rows);
    },

    async join(code, userId) {
      known(userId);
      return db.transaction(async (tx) => {
        const { rows } = await tx.query<{ id: string; team_id: string; role: TeamRole }>("SELECT id, team_id, role FROM directory.join_codes WHERE code_hash = $1 AND expires_at > $2 AND uses_left > 0 FOR UPDATE", [hashOf(code), now()]);
        found(rows);
        const { id, team_id: teamId, role } = rows[0]!;
        // A member already: nothing changes and no use is spent.
        if ((await tx.query("SELECT 1 FROM directory.members WHERE team_id = $1 AND user_id = $2", [teamId, userId])).rows.length > 0) return;
        await tx.query("UPDATE directory.join_codes SET uses_left = uses_left - 1 WHERE id = $1", [id]);
        await insertMember(tx, teamId, userId, role);
      });
    },

    async agents(teamId, query = {}) {
      if (!UUID.test(teamId) || (query.id !== undefined && !UUID.test(query.id)) || (typeof query.ownerUserId === "string" && !UUID.test(query.ownerUserId))) return [];
      const { rows } = await db.query<{ id: string; name: string; description: string; owner_user_id: string | null; created_at: Date; updated_at: Date; removed_at: Date | null }>(
        `SELECT id, name, description, owner_user_id, created_at, updated_at, removed_at FROM directory.agents
          WHERE team_id = $1 AND ($2::uuid IS NULL OR id = $2) AND ($3::boolean OR removed_at IS NULL)
            AND (NOT $4::boolean OR owner_user_id IS NOT DISTINCT FROM $5::uuid)
          ORDER BY created_at, id`,
        [teamId, query.id ?? null, query.removed === true, query.ownerUserId !== undefined, query.ownerUserId ?? null],
      );
      return rows.map((row) => ({ id: row.id, teamId, name: row.name, description: row.description, ownerUserId: row.owner_user_id, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), removedAt: row.removed_at === null ? null : iso(row.removed_at) }));
    },

    async purgeRemovedAgents(teamId, before) {
      if (!UUID.test(teamId)) return 0;
      return (await db.query("DELETE FROM directory.agents WHERE team_id = $1 AND removed_at < $2 RETURNING id", [teamId, before])).rows.length;
    },
  };
}
