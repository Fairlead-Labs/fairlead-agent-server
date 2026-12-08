import { inTeam, type SqlDatabase, type TransactionalSqlDatabase } from "./db/sql-database.js";
import type { TeamScoped } from "./db/team-scoped.js";
import type { Effort, ModelTarget } from "./model/index.js";
import type { Profile, ProfileSettings } from "./profiles.js";
import { SESSION_SETTINGS } from "./session-settings.js";

/**
 * A space's agents and model profiles (requirements 0001 and 0004): each
 * agent lives in exactly one space (a team, or a user's personal space)
 * and works only there. A team agent has no owner and uses the team's
 * profiles; a personal agent has its user as owner and uses the team's
 * profiles too. A profile is only ever found in its own team, so an agent
 * never names another team's. Per team, under row-level security.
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
  /** `coordinator`: the space's coordinator (requirement 0005), at most one, never listed, granted or given work as an agent. */
  kind: "agent" | "coordinator";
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

export interface TeamAgentStore {
  /** Live agents (not removed), oldest first; the coordinator only when asked, then first. */
  listAgents(query?: { coordinator?: boolean }): Promise<Agent[]>;
  /** Removed ones too. */
  findAgent(id: string): Promise<Agent | undefined>;
  insertAgent(agent: Omit<Agent, "effective">): Promise<void>;
  /** Compare-and-set on `version`. */
  updateAgent(id: string, version: number, changes: AgentChanges): Promise<Agent | undefined>;

  listProfiles(): Promise<Profile[]>;
  findProfile(id: string): Promise<Profile | undefined>;
  insertProfile(profile: Profile): Promise<void>;
  updateProfile(id: string, version: number, changes: ProfileChanges): Promise<Profile | undefined>;
  /**
   * `in-use` while an agent names it; `coordinator` while the space's coordinator is on with it. The coordinator off, it is
   * left without a profile (requirement 0005).
   */
  deleteProfile(id: string): Promise<"deleted" | "in-use" | "coordinator" | "not-found">;
}

export type AgentStore = TeamScoped<TeamAgentStore>;

type Row = Record<string, unknown>;
const iso = (value: unknown) => (value === null || value === undefined ? null : new Date(value as string).toISOString());
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const code = (error: unknown) => (typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined);
const json = (value: unknown) => (value === null || value === undefined ? null : JSON.stringify(value));

const AGENT_COLUMNS =
  "id, team_id, kind, name, description, owner_user_id, profile_id, limits, playbook, default_owner_user_ids, time_zone, language, paused, max_active_sessions, created_at, updated_at, removed_at, version";
/** An agent's cap in force (requirement 0004, *Active sessions*): the agent's own, else the team's, else the installation's; while teams may not change it, at most the installation's. */
export const ACTIVE_SESSIONS_SQL = `(SELECT CASE WHEN COALESCE(s.team_override, true) THEN COALESCE(agents.max_active_sessions, t.value::int, s.default_value::int, ${SESSION_SETTINGS.maxActiveSessions.default}) ELSE LEAST(COALESCE(agents.max_active_sessions, t.value::int, s.default_value::int), s.default_value::int) END
    FROM (SELECT 1) one
    LEFT JOIN session_settings s ON s.setting = 'maxActiveSessions'
    LEFT JOIN team_session_settings t ON t.team_id = agents.team_id AND t.setting = 'maxActiveSessions')`;
const AGENT_READ = `${AGENT_COLUMNS},
  (SELECT '${JSON.stringify(DEFAULT_LIMITS)}'::jsonb || COALESCE(p.doc->'limits', '{}'::jsonb) FROM profiles p WHERE p.team_id = agents.team_id AND p.id = agents.profile_id) AS profile_limits,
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
const PROFILE_COLUMNS = "id, team_id, doc, api_key, created_at, updated_at, version";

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
  teamId: row["team_id"] as string,
  apiKey: (row["api_key"] as Profile["apiKey"]) ?? null,
  createdAt: iso(row["created_at"])!,
  updatedAt: iso(row["updated_at"])!,
  version: Number(row["version"]),
});

const AGENT_FIELDS: Record<keyof AgentChanges, [string, (value: unknown) => unknown]> = {
  name: ["name", (v) => v],
  description: ["description", (v) => v],
  profileId: ["profile_id", (v) => v],
  limits: ["limits", json],
  playbook: ["playbook", (v) => v],
  defaultOwnerUserIds: ["default_owner_user_ids", (v) => v],
  timeZone: ["time_zone", (v) => v],
  language: ["language", (v) => v],
  paused: ["paused", (v) => v],
  maxActiveSessions: ["max_active_sessions", (v) => v],
  removedAt: ["removed_at", (v) => v],
  updatedAt: ["updated_at", (v) => v],
};

/** A profile named by an agent that is not the space's (another team's, or not there). */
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
    const kinds = query.coordinator ? "" : "AND kind = 'agent'";
    const { rows } = await this.tx((tx) => tx.query<Row>(`SELECT ${AGENT_READ} FROM agents WHERE team_id = $1 AND removed_at IS NULL ${kinds} ORDER BY kind = 'agent', created_at, id`, [this.teamId]));
    return rows.map(agentOf);
  }

  async findAgent(id: string) {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.tx((tx) => tx.query<Row>(`SELECT ${AGENT_READ} FROM agents WHERE team_id = $1 AND id = $2`, [this.teamId, id]));
    return rows[0] && agentOf(rows[0]);
  }

  async insertAgent(a: Omit<Agent, "effective">) {
    try {
      await this.tx((tx) =>
        tx.query(`INSERT INTO agents (${AGENT_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`, [
          a.id,
          this.teamId,
          a.kind,
          a.name,
          a.description,
          a.ownerUserId,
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
          a.removedAt,
          a.version,
        ]),
      );
    } catch (error) {
      if (code(error) === "23503") throw new UnknownProfileError();
      throw error;
    }
  }

  async updateAgent(id: string, version: number, changes: AgentChanges) {
    if (!UUID.test(id)) return undefined;
    const sets = ["version = version + 1"];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) continue;
      const [column, convert] = AGENT_FIELDS[key as keyof AgentChanges];
      values.push(convert(value));
      sets.push(`${column} = $${3 + values.length}`);
    }
    try {
      const { rows } = await this.tx((tx) => tx.query<Row>(`UPDATE agents SET ${sets.join(", ")} WHERE team_id = $1 AND id = $2 AND version = $3 RETURNING ${AGENT_READ}`, [this.teamId, id, version, ...values]));
      return rows[0] && agentOf(rows[0]);
    } catch (error) {
      if (code(error) === "23503") throw new UnknownProfileError();
      throw error;
    }
  }

  async listProfiles() {
    const { rows } = await this.tx((tx) => tx.query<Row>(`SELECT ${PROFILE_COLUMNS} FROM profiles WHERE team_id = $1 ORDER BY created_at, id`, [this.teamId]));
    return rows.map(profileOf);
  }

  async findProfile(id: string) {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.tx((tx) => tx.query<Row>(`SELECT ${PROFILE_COLUMNS} FROM profiles WHERE team_id = $1 AND id = $2`, [this.teamId, id]));
    return rows[0] && profileOf(rows[0]);
  }

  async insertProfile(p: Profile) {
    await this.tx((tx) =>
      tx.query(`INSERT INTO profiles (${PROFILE_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
        p.id,
        this.teamId,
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
      const current = (await tx.query<Row>(`SELECT ${PROFILE_COLUMNS} FROM profiles WHERE team_id = $1 AND id = $2 AND version = $3 FOR UPDATE`, [this.teamId, id, version])).rows[0];
      if (!current) return undefined;
      const next = { ...profileOf(current), ...changes };
      const { rows } = await tx.query<Row>(
        `UPDATE profiles SET doc = $3, api_key = $4, updated_at = $5, version = version + 1 WHERE team_id = $1 AND id = $2 RETURNING ${PROFILE_COLUMNS}`,
        [this.teamId, id, JSON.stringify(settingsOf(next)), json(next.apiKey), next.updatedAt],
      );
      return profileOf(rows[0]!);
    });
  }

  async deleteProfile(id: string) {
    if (!UUID.test(id)) return "not-found" as const;
    try {
      const { rows } = await this.tx(async (tx) => {
        await tx.query(
          `UPDATE agents SET profile_id = NULL, updated_at = now(), version = version + 1
            WHERE team_id = $1 AND profile_id = $2 AND kind = 'coordinator' AND NOT EXISTS (SELECT 1 FROM coordinators c WHERE c.team_id = $1 AND c.enabled)`,
          [this.teamId, id],
        );
        return tx.query("DELETE FROM profiles WHERE team_id = $1 AND id = $2 RETURNING id", [this.teamId, id]);
      });
      return rows.length === 1 ? ("deleted" as const) : ("not-found" as const);
    } catch (error) {
      if (code(error) !== "23503") throw error;
      const { rows } = await this.tx((tx) =>
        tx.query("SELECT 1 FROM agents a JOIN coordinators c ON c.team_id = a.team_id AND c.agent_id = a.id WHERE a.team_id = $1 AND a.profile_id = $2 AND c.enabled", [this.teamId, id]),
      );
      return rows.length > 0 ? ("coordinator" as const) : ("in-use" as const);
    }
  }
}

export class PostgresAgentStore implements AgentStore {
  constructor(private readonly db: TransactionalSqlDatabase) {}
  forTeam(teamId: string): TeamAgentStore {
    if (teamId === "") throw new Error("A team id is required");
    return new PostgresTeamAgents(this.db, teamId);
  }
}
