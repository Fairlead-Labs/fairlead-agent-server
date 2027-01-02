import { randomUUID } from "node:crypto";
import { inTeam, TEAM_SETTING, withSettings, type SqlDatabase, type TransactionalSqlDatabase } from "./db/sql-database.js";
import type { TeamScoped } from "./db/team-scoped.js";
import type { Effort, ModelTarget } from "./model/index.js";
import type { Profile, ProfileSettings } from "./profiles.js";
import { SESSION_SETTINGS } from "./session-settings.js";

/**
 * A space's agents and model profiles (requirements 0001 and 0004): each
 * agent lives in exactly one team and works only there. A team agent has no owner, a personal agent has its user as
 * owner; both use the profiles of their team's organization. A team reads its organization's profiles, which only
 * the organization's scope writes (`forOrganization`), so an agent never names another organization's. Per team
 * (profiles per organization), under row-level security.
 *
 * An agent's name, description, owner and removal are its row in
 * `directory.agents` (ADR 0009), read with a join and written in the same
 * transaction as this server's own row, which exists for the agents it
 * runs, a space's coordinator and its memory's model. An agent a host names without running it
 * here has the directory's row alone (`nameAgent`).
 */

/** Each limit `null` for *None* (requirement 0001, *Limits*). The 15-minute slice is the server's own and not here. */
export interface RunLimits {
  steps: number | null;
  inputTokens: number | null;
  /** Runs one piece of work may take before the owners are asked to allow more. */
  runsPerTrigger: number | null;
}

/** A new model profile's limits: 30 steps and 300,000 input tokens per run, 10 runs per piece of work. */
export const DEFAULT_LIMITS: RunLimits = { steps: 30, inputTokens: 300_000, runsPerTrigger: 10 };
/** The range an agent's own cap of active sessions may be set in (the session setting `maxActiveSessions` has the same). */
export const MAX_ACTIVE_SESSIONS_RANGE: [number, number] = [1, 100];
export const LIMIT_RANGES: Record<keyof RunLimits, [number, number]> = { steps: [1, 500], inputTokens: [1_000, 10_000_000], runsPerTrigger: [1, 100] };

export interface Agent {
  id: string;
  teamId: string;
  /**
   * `coordinator`: the space's coordinator (requirement 0005), at most one, never listed, granted or given work as an
   * agent. `memory`: what the memory's model is charged to (ME16), at most one, no agent at all.
   */
  kind: "agent" | "coordinator" | "memory";
  name: string;
  description: string;
  /** The user a personal agent belongs to; null for a team agent. */
  ownerUserId: string | null;
  profileId: string | null;
  /** Its own limits, each applied where it is lower than its model profile's; one left out is the profile's. */
  limits: Partial<RunLimits>;
  /** Its owner's free-text instructions, up to 10,000 characters. */
  playbook: string | null;
  /** Owners of sessions nobody else names, by user id (empty = the whole team). */
  defaultOwnerUserIds: string[];
  timeZone: string;
  language: "en" | "de";
  paused: boolean;
  /** Its own cap of sessions worked on at once (1–100) in place of the team's; null for the team's. While the installation fixes the number, applied only up to it. */
  maxActiveSessions: number | null;
  /** What is in force, read with the agent: its limits (`limitsInForce`) and its cap of active sessions (`ACTIVE_SESSIONS_SQL`). */
  effective: { limits: RunLimits; maxActiveSessions: number };
  createdAt: string;
  updatedAt: string;
  removedAt: string | null;
  version: number;
}

export type AgentChanges = Partial<Pick<Agent, "name" | "description" | "profileId" | "limits" | "playbook" | "defaultOwnerUserIds" | "timeZone" | "language" | "paused" | "maxActiveSessions" | "removedAt" | "updatedAt">>;
export type ProfileChanges = Partial<Pick<Profile, keyof ProfileSettings | "apiKey" | "updatedAt">>;

/** The agent's model, opened (an API key unsealed). */
export interface ModelChoice {
  target: ModelTarget;
  /** An instance model's run (requirement 0006): its calls are priced, and reach a cloud route as the installation. */
  instanceModelId?: string;
  effort?: Effort;
  cacheTtl?: "5m" | "1h";
}

/** An agent as a host names it (ADR 0009): `runsHere` and the owner fixed when it is made. */
export interface NamedAgent {
  id: string;
  name: string;
  description: string;
  ownerUserId: string | null;
  runsHere: boolean;
}

/** Why a host's naming is refused: the id is another team's, the space's coordinator, its memory's or a removed agent's; the owner or where it runs would change. */
export type NameRefusal = "taken" | "coordinator" | "memory" | "removed" | "owner" | "runs-here";

export interface TeamAgentStore {
  /** Live agents this server runs (not removed), oldest first; the coordinator only when asked, then first; never the memory's. */
  listAgents(query?: { coordinator?: boolean }): Promise<Agent[]>;
  /** Removed ones too. */
  findAgent(id: string): Promise<Agent | undefined>;
  /** Its directory row and this server's, in one transaction. */
  insertAgent(agent: Omit<Agent, "effective">): Promise<void>;
  /** Compare-and-set on `version`; name, description and removal written to the directory in the same transaction. */
  updateAgent(id: string, version: number, changes: AgentChanges): Promise<Agent | undefined>;
  /**
   * A host's naming (ADR 0009, rule 5): made with the given id (with this
   * server's row and its defaults when it runs here), or renamed; a repeat
   * changes nothing.
   */
  nameAgent(given: NamedAgent, at: string): Promise<{ agent: NamedAgent; created: boolean } | NameRefusal>;
  /** Removed once (a run-here agent left without a profile); `none` for an unknown or another team's id. */
  removeAgent(id: string, at: string): Promise<"removed" | "none" | "coordinator" | "memory">;
  /** The memory's row (requirement 0005, ME16); undefined until its model is first set. */
  findMemory(): Promise<Agent | undefined>;
  /** Sets the memory's model (null for none), its row made the first time. */
  setMemoryProfile(profileId: string | null, at: string): Promise<Agent>;

  /** The team's organization's profiles, oldest first. */
  listProfiles(): Promise<Profile[]>;
  findProfile(id: string): Promise<Profile | undefined>;
}

/** An organization's profiles (requirement 0004, *Model profiles*): kept here, read by its teams. */
export interface OrganizationProfileStore {
  listProfiles(): Promise<Profile[]>;
  findProfile(id: string): Promise<Profile | undefined>;
  insertProfile(profile: Profile): Promise<void>;
  updateProfile(id: string, version: number, changes: ProfileChanges): Promise<Profile | undefined>;
  /**
   * `in-use` while an agent of any of its teams names it; `coordinator` while a team's coordinator is on with it, `memory`
   * while it is the model of a team's memory. A coordinator that is off is left without it (requirement 0005).
   */
  deleteProfile(id: string): Promise<"deleted" | "in-use" | "coordinator" | "memory" | "not-found">;
}

export type AgentStore = TeamScoped<TeamAgentStore> & { forOrganization(organizationId: string): OrganizationProfileStore };

type Row = Record<string, unknown>;
const iso = (value: unknown) => (value === null || value === undefined ? null : new Date(value as string).toISOString());
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const code = (error: unknown) => (typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined);
const json = (value: unknown) => (value === null || value === undefined ? null : JSON.stringify(value));

/** This server's own columns of an agent; the rest are its directory row's (`d`). */
const AGENT_COLUMNS = "id, team_id, kind, profile_id, limits, playbook, default_owner_user_ids, time_zone, language, paused, max_active_sessions, created_at, updated_at, version";
/** An agent's cap in force (requirement 0004, *Active sessions*): the agent's own, else the team's, else the installation's; while teams may not change it, at most the installation's. */
export const ACTIVE_SESSIONS_SQL = `(SELECT CASE WHEN COALESCE(s.team_override, true) THEN COALESCE(agents.max_active_sessions, t.value::int, s.default_value::int, ${SESSION_SETTINGS.maxActiveSessions.default}) ELSE LEAST(COALESCE(agents.max_active_sessions, t.value::int, s.default_value::int), s.default_value::int) END
    FROM (SELECT 1) one
    LEFT JOIN session_settings s ON s.setting = 'maxActiveSessions'
    LEFT JOIN team_session_settings t ON t.team_id = agents.team_id AND t.setting = 'maxActiveSessions')`;
/** An agent with its directory row. */
const AGENT_FROM = "agents JOIN directory.agents d ON d.id = agents.id";
const AGENT_READ = `agents.id, agents.team_id, agents.kind, d.name, d.description, d.owner_user_id::text AS owner_user_id, agents.profile_id, agents.limits, agents.playbook,
  agents.default_owner_user_ids, agents.time_zone, agents.language, agents.paused, agents.max_active_sessions, agents.created_at,
  GREATEST(agents.updated_at, d.updated_at) AS updated_at, d.removed_at, agents.version,
  (SELECT '${JSON.stringify(DEFAULT_LIMITS)}'::jsonb || COALESCE(p.doc->'limits', '{}'::jsonb) FROM profiles p WHERE p.id = agents.profile_id) AS profile_limits,
  ${ACTIVE_SESSIONS_SQL} AS effective_max_active_sessions`;
/**
 * The limits in force (requirement 0001, *Limits*): each the profile's, or the
 * agent's own where that is lower; *None* is above every number. Without a
 * profile, its own over the defaults.
 */
export function limitsInForce(own: Partial<RunLimits>, profile: RunLimits | null): RunLimits {
  if (!profile) return { ...DEFAULT_LIMITS, ...own };
  const lower = (key: keyof RunLimits) => {
    const mine = own[key] ?? null;
    return mine === null ? profile[key] : profile[key] === null ? mine : Math.min(mine, profile[key]);
  };
  return { steps: lower("steps"), inputTokens: lower("inputTokens"), runsPerTrigger: lower("runsPerTrigger") };
}
const PROFILE_COLUMNS = "id, organization_id, doc, api_key, created_at, updated_at, version";
/** The organization of the team bound as `$1`. */
const ORGANIZATION_OF_TEAM = "(SELECT d.organization_id FROM directory.teams t JOIN directory.departments d ON d.id = t.department_id WHERE t.id::text = $1)";
/** The setting the profiles' policy compares `organization_id` with in an organization's scope. */
const ORGANIZATION_SETTING = "app.organization_id";

const agentOf = (row: Row): Agent => ({
  id: row["id"] as string,
  teamId: row["team_id"] as string,
  kind: row["kind"] as Agent["kind"],
  name: row["name"] as string,
  description: row["description"] as string,
  ownerUserId: (row["owner_user_id"] as string | null) ?? null,
  profileId: (row["profile_id"] as string | null) ?? null,
  limits: row["limits"] as Partial<RunLimits>,
  playbook: (row["playbook"] as string | null) ?? null,
  defaultOwnerUserIds: [...(row["default_owner_user_ids"] as string[])],
  timeZone: row["time_zone"] as string,
  language: row["language"] as Agent["language"],
  paused: row["paused"] as boolean,
  maxActiveSessions: row["max_active_sessions"] === null ? null : Number(row["max_active_sessions"]),
  effective: { limits: limitsInForce(row["limits"] as Partial<RunLimits>, (row["profile_limits"] as RunLimits | null) ?? null), maxActiveSessions: Number(row["effective_max_active_sessions"]) },
  createdAt: iso(row["created_at"])!,
  updatedAt: iso(row["updated_at"])!,
  removedAt: iso(row["removed_at"]),
  version: Number(row["version"]),
});

const settingsOf = (profile: ProfileSettings): ProfileSettings => {
  const { name, provider, model, effort, cacheWindow, region, project, roleArn, endpoint, tenantId, clientId, instanceModelId, recommended, limits } = profile;
  return { name, provider, model, effort, cacheWindow, region, project, roleArn, endpoint, tenantId, clientId, instanceModelId: instanceModelId ?? null, recommended: recommended === true, limits: { ...DEFAULT_LIMITS, ...limits } };
};
const profileOf = (row: Row): Profile => ({
  ...settingsOf(row["doc"] as ProfileSettings),
  id: row["id"] as string,
  organizationId: row["organization_id"] as string,
  apiKey: (row["api_key"] as Profile["apiKey"]) ?? null,
  createdAt: iso(row["created_at"])!,
  updatedAt: iso(row["updated_at"])!,
  version: Number(row["version"]),
});

/** The changes written to this server's row; name, description and removal are the directory's. */
const AGENT_FIELDS: Record<Exclude<keyof AgentChanges, "name" | "description" | "removedAt">, [string, (value: unknown) => unknown]> = {
  profileId: ["profile_id", (v) => v],
  limits: ["limits", json],
  playbook: ["playbook", (v) => v],
  defaultOwnerUserIds: ["default_owner_user_ids", (v) => v],
  timeZone: ["time_zone", (v) => v],
  language: ["language", (v) => v],
  paused: ["paused", (v) => v],
  maxActiveSessions: ["max_active_sessions", (v) => v],
  updatedAt: ["updated_at", (v) => v],
};
/** A profile foreign key's violation (an unknown profile); any other is no profile's. */
const unknownProfile = (error: unknown) => code(error) === "23503" && (error as { constraint?: unknown }).constraint === "agents_profile";

/** A profile named by an agent that is not its organization's (another organization's, or not there). */
export class UnknownProfileError extends Error {
  constructor() {
    super("Unknown profile");
    this.name = "UnknownProfileError";
  }
}

class PostgresTeamAgents implements TeamAgentStore {
  constructor(
    private readonly db: TransactionalSqlDatabase,
    private readonly teamId: string,
  ) {}

  private tx<T>(work: (tx: SqlDatabase) => Promise<T>) {
    return inTeam(this.db, this.teamId, work);
  }

  async listAgents(query: { coordinator?: boolean } = {}) {
    const kinds = query.coordinator ? "AND agents.kind <> 'memory'" : "AND agents.kind = 'agent'";
    const { rows } = await this.tx((tx) =>
      tx.query<Row>(`SELECT ${AGENT_READ} FROM ${AGENT_FROM} WHERE agents.team_id = $1 AND d.removed_at IS NULL ${kinds} ORDER BY agents.kind = 'agent', agents.created_at, agents.id`, [this.teamId]),
    );
    return rows.map(agentOf);
  }

  async findAgent(id: string) {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.tx((tx) => tx.query<Row>(`SELECT ${AGENT_READ} FROM ${AGENT_FROM} WHERE agents.team_id = $1 AND agents.id = $2`, [this.teamId, id]));
    return rows[0] && agentOf(rows[0]);
  }

  /** The directory's row of an agent (in this transaction); with `repeat`, an id it has already inserts nothing, else it is refused. */
  private insertDirectoryRow(tx: SqlDatabase, a: { id: string; name: string; description: string; ownerUserId: string | null; createdAt: string; updatedAt: string; removedAt: string | null }, repeat = false) {
    return tx.query(
      `INSERT INTO directory.agents (id, team_id, name, description, owner_user_id, created_at, updated_at, removed_at) VALUES ($1, $2::text::uuid, $3, $4, $5::text::uuid, $6, $7, $8)
       ${repeat ? "ON CONFLICT (id) DO NOTHING" : ""} RETURNING id`,
      [a.id, this.teamId, a.name, a.description, a.ownerUserId, a.createdAt, a.updatedAt, a.removedAt],
    );
  }

  /** A profile of another organization is refused here, as an unknown one is by its foreign key. */
  private async profileOfTeam(tx: SqlDatabase, profileId: string | null | undefined) {
    if (profileId === null || profileId === undefined) return;
    const { rows } = await tx.query(`SELECT 1 FROM profiles WHERE id::text = $2 AND organization_id = ${ORGANIZATION_OF_TEAM}`, [this.teamId, profileId]);
    if (rows.length === 0) throw new UnknownProfileError();
  }

  private async insertOwnRow(tx: SqlDatabase, a: Omit<Agent, "effective" | "name" | "description" | "ownerUserId" | "removedAt">) {
    await this.profileOfTeam(tx, a.profileId);
    return tx.query(`INSERT INTO agents (${AGENT_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`, [
      a.id,
      this.teamId,
      a.kind,
      a.profileId,
      JSON.stringify(a.limits),
      a.playbook,
      a.defaultOwnerUserIds,
      a.timeZone,
      a.language,
      a.paused,
      a.maxActiveSessions,
      a.createdAt,
      a.updatedAt,
      a.version,
    ]);
  }

  async insertAgent(a: Omit<Agent, "effective">) {
    try {
      await this.tx(async (tx) => {
        await this.insertDirectoryRow(tx, a);
        await this.insertOwnRow(tx, a);
      });
    } catch (error) {
      if (unknownProfile(error)) throw new UnknownProfileError();
      throw error;
    }
  }

  async updateAgent(id: string, version: number, changes: AgentChanges) {
    if (!UUID.test(id)) return undefined;
    const sets = ["version = version + 1"];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined || key === "name" || key === "description" || key === "removedAt") continue;
      const [column, convert] = AGENT_FIELDS[key as keyof typeof AGENT_FIELDS];
      values.push(convert(value));
      sets.push(`${column} = $${3 + values.length}`);
    }
    try {
      return await this.tx(async (tx) => {
        await this.profileOfTeam(tx, changes.profileId);
        const { rows } = await tx.query(`UPDATE agents SET ${sets.join(", ")} WHERE team_id = $1 AND id = $2 AND version = $3 RETURNING id`, [this.teamId, id, version, ...values]);
        if (rows.length === 0) return undefined;
        if (changes.name !== undefined || changes.description !== undefined || changes.removedAt !== undefined)
          await tx.query(
            `UPDATE directory.agents SET name = COALESCE($3, name), description = COALESCE($4, description), removed_at = COALESCE(removed_at, $5), updated_at = COALESCE($6, updated_at)
              WHERE team_id = $1::text::uuid AND id = $2`,
            [this.teamId, id, changes.name ?? null, changes.description ?? null, changes.removedAt ?? null, changes.updatedAt ?? null],
          );
        return agentOf((await tx.query<Row>(`SELECT ${AGENT_READ} FROM ${AGENT_FROM} WHERE agents.team_id = $1 AND agents.id = $2`, [this.teamId, id])).rows[0]!);
      });
    } catch (error) {
      if (unknownProfile(error)) throw new UnknownProfileError();
      throw error;
    }
  }

  async nameAgent(given: NamedAgent, at: string): Promise<{ agent: NamedAgent; created: boolean } | NameRefusal> {
    return this.tx(async (tx) => {
      const made = await this.insertDirectoryRow(tx, { ...given, createdAt: at, updatedAt: at, removedAt: null }, true);
      if (made.rows.length === 1) {
        if (given.runsHere)
          await this.insertOwnRow(tx, { id: given.id, teamId: this.teamId, kind: "agent", profileId: null, limits: {}, playbook: null, defaultOwnerUserIds: [], timeZone: "UTC", language: "en", paused: false, maxActiveSessions: null, createdAt: at, updatedAt: at, version: 1 });
        return { agent: given, created: true };
      }
      const { rows } = await tx.query<{ team_id: string; name: string; description: string; owner_user_id: string | null; removed_at: Date | null; kind: Agent["kind"] | null }>(
        `SELECT d.team_id::text AS team_id, d.name, d.description, d.owner_user_id::text AS owner_user_id, d.removed_at, a.kind
           FROM directory.agents d LEFT JOIN agents a ON a.team_id = $2 AND a.id = d.id WHERE d.id = $1 FOR UPDATE OF d`,
        [given.id, this.teamId],
      );
      const row = rows[0]!;
      if (row.team_id !== this.teamId) return "taken";
      if (row.kind === "coordinator" || row.kind === "memory") return row.kind;
      if (row.removed_at !== null) return "removed";
      if (row.owner_user_id !== given.ownerUserId) return "owner";
      if ((row.kind !== null) !== given.runsHere) return "runs-here";
      if (row.name !== given.name || row.description !== given.description)
        await tx.query("UPDATE directory.agents SET name = $2, description = $3, updated_at = $4 WHERE id = $1", [given.id, given.name, given.description, at]);
      return { agent: given, created: false };
    });
  }

  async removeAgent(id: string, at: string) {
    if (!UUID.test(id)) return "none" as const;
    return this.tx(async (tx) => {
      const own = (await tx.query<{ kind: Agent["kind"] }>("SELECT kind FROM agents WHERE team_id = $1 AND id = $2", [this.teamId, id])).rows[0];
      if (own && own.kind !== "agent") return own.kind;
      const { rows } = await tx.query("UPDATE directory.agents SET removed_at = $3, updated_at = $3 WHERE team_id = $1::text::uuid AND id = $2 AND removed_at IS NULL RETURNING id", [this.teamId, id, at]);
      if (rows.length === 0) return "none" as const;
      if (own) await tx.query("UPDATE agents SET profile_id = NULL, updated_at = $3, version = version + 1 WHERE team_id = $1 AND id = $2", [this.teamId, id, at]);
      return "removed" as const;
    });
  }

  async findMemory() {
    const { rows } = await this.tx((tx) => tx.query<Row>(`SELECT ${AGENT_READ} FROM ${AGENT_FROM} WHERE agents.team_id = $1 AND agents.kind = 'memory'`, [this.teamId]));
    return rows[0] && agentOf(rows[0]);
  }

  async setMemoryProfile(profileId: string | null, at: string) {
    try {
      await this.tx(async (tx) => {
        await this.profileOfTeam(tx, profileId);
        // An agent of the directory too (ADR 0009, rule 12); gone again when the space has one already.
        const id = randomUUID();
        await this.insertDirectoryRow(tx, { id, name: "Memory", description: "", ownerUserId: null, createdAt: at, updatedAt: at, removedAt: null });
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO agents (id, team_id, kind, profile_id, limits, created_at, updated_at, version) VALUES ($1, $2, 'memory', $3, '{}', $4, $4, 1)
           ON CONFLICT (team_id) WHERE kind = 'memory' DO UPDATE SET profile_id = $3, updated_at = $4, version = agents.version + 1 RETURNING id`,
          [id, this.teamId, profileId, at],
        );
        if (rows[0]!.id !== id) await tx.query("DELETE FROM directory.agents WHERE id = $1", [id]);
      });
    } catch (error) {
      if (unknownProfile(error)) throw new UnknownProfileError();
      throw error;
    }
    return (await this.findMemory())!;
  }

  async listProfiles() {
    const { rows } = await this.tx((tx) => tx.query<Row>(`SELECT ${PROFILE_COLUMNS} FROM profiles WHERE organization_id = ${ORGANIZATION_OF_TEAM} ORDER BY created_at, id`, [this.teamId]));
    return rows.map(profileOf);
  }

  async findProfile(id: string) {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.tx((tx) => tx.query<Row>(`SELECT ${PROFILE_COLUMNS} FROM profiles WHERE organization_id = ${ORGANIZATION_OF_TEAM} AND id = $2`, [this.teamId, id]));
    return rows[0] && profileOf(rows[0]);
  }
}

class PostgresOrganizationProfiles implements OrganizationProfileStore {
  constructor(
    private readonly db: TransactionalSqlDatabase,
    private readonly organizationId: string,
  ) {}

  private tx<T>(work: (tx: SqlDatabase) => Promise<T>) {
    return withSettings(this.db, { [ORGANIZATION_SETTING]: this.organizationId }, work);
  }

  /** `work` once in each team of the organization, in one transaction, the team's setting bound (its agents are under the team's row-level security). */
  private async inEachTeam(tx: SqlDatabase, work: (teamId: string) => Promise<unknown>) {
    const { rows } = await tx.query<{ id: string }>("SELECT t.id::text AS id FROM directory.teams t JOIN directory.departments d ON d.id = t.department_id WHERE d.organization_id = $1", [this.organizationId]);
    for (const { id } of rows) {
      await tx.query("SELECT set_config($1, $2, true)", [TEAM_SETTING, id]);
      await work(id);
    }
  }

  async listProfiles() {
    const { rows } = await this.tx((tx) => tx.query<Row>(`SELECT ${PROFILE_COLUMNS} FROM profiles WHERE organization_id = $1 ORDER BY created_at, id`, [this.organizationId]));
    return rows.map(profileOf);
  }

  async findProfile(id: string) {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.tx((tx) => tx.query<Row>(`SELECT ${PROFILE_COLUMNS} FROM profiles WHERE organization_id = $1 AND id = $2`, [this.organizationId, id]));
    return rows[0] && profileOf(rows[0]);
  }

  async insertProfile(p: Profile) {
    await this.tx((tx) =>
      tx.query(`INSERT INTO profiles (${PROFILE_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
        p.id,
        this.organizationId,
        JSON.stringify(settingsOf(p)),
        json(p.apiKey),
        p.createdAt,
        p.updatedAt,
        p.version,
      ]),
    );
  }

  async updateProfile(id: string, version: number, changes: ProfileChanges) {
    if (!UUID.test(id)) return undefined;
    return this.tx(async (tx) => {
      const current = (await tx.query<Row>(`SELECT ${PROFILE_COLUMNS} FROM profiles WHERE organization_id = $1 AND id = $2 AND version = $3 FOR UPDATE`, [this.organizationId, id, version])).rows[0];
      if (!current) return undefined;
      const next = { ...profileOf(current), ...changes };
      const { rows } = await tx.query<Row>(
        `UPDATE profiles SET doc = $3, api_key = $4, updated_at = $5, version = version + 1 WHERE organization_id = $1 AND id = $2 RETURNING ${PROFILE_COLUMNS}`,
        [this.organizationId, id, JSON.stringify(settingsOf(next)), json(next.apiKey), next.updatedAt],
      );
      return profileOf(rows[0]!);
    });
  }

  // ponytail: one statement per team of the organization; a set-based statement across teams if organizations grow large.
  async deleteProfile(id: string) {
    if (!UUID.test(id)) return "not-found" as const;
    try {
      const { rows } = await this.tx(async (tx) => {
        await this.inEachTeam(tx, (teamId) =>
          tx.query(
            `UPDATE agents SET profile_id = NULL, updated_at = now(), version = version + 1
              WHERE team_id = $1 AND profile_id = $2 AND kind = 'coordinator' AND NOT EXISTS (SELECT 1 FROM coordinators c WHERE c.team_id = $1 AND c.enabled)`,
            [teamId, id],
          ),
        );
        return tx.query("DELETE FROM profiles WHERE organization_id = $1 AND id = $2 RETURNING id", [this.organizationId, id]);
      });
      return rows.length === 1 ? ("deleted" as const) : ("not-found" as const);
    } catch (error) {
      if (code(error) !== "23503") throw error;
      const kinds = new Set<Agent["kind"]>();
      await this.tx((tx) =>
        this.inEachTeam(tx, async (teamId) => {
          const { rows } = await tx.query<{ kind: Agent["kind"] }>(
            "SELECT kind FROM agents WHERE team_id = $1 AND profile_id = $2 AND (kind <> 'coordinator' OR EXISTS (SELECT 1 FROM coordinators c WHERE c.team_id = $1 AND c.enabled))",
            [teamId, id],
          );
          for (const { kind } of rows) kinds.add(kind);
        }),
      );
      return kinds.has("coordinator") ? ("coordinator" as const) : kinds.has("memory") ? ("memory" as const) : ("in-use" as const);
    }
  }
}

export class PostgresAgentStore implements AgentStore {
  constructor(private readonly db: TransactionalSqlDatabase) {}
  forTeam(teamId: string): TeamAgentStore {
    if (teamId === "") throw new Error("A team id is required");
    return new PostgresTeamAgents(this.db, teamId);
  }
  forOrganization(organizationId: string): OrganizationProfileStore {
    if (organizationId === "") throw new Error("An organization id is required");
    return new PostgresOrganizationProfiles(this.db, organizationId);
  }
}
