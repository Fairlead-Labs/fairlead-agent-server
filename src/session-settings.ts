import { inTeam, type TransactionalSqlDatabase } from "./db/sql-database.js";

/**
 * Session settings (requirement 0004, *Session settings*, ADR 0008): the
 * installation holds each setting's default and whether teams may override
 * it; a team's admins override it while that is allowed, and an override
 * stored while it is not is kept but not applied. A further setting is one
 * more entry below. The installation's rows are outside team scope like its
 * instance models; a team's overrides are under row-level security.
 */
export const SESSION_SETTINGS = {
  /** Who reads a tool call's input and answer in a session's history: nobody (names only), every reader, or the agent's owner: a personal agent's owner alone, the whole team for a team agent. */
  toolDetails: { values: ["names", "team", "owners"], default: "names" },
  /** Who reads a personal agent's sessions: every member, or the agent's owner alone. */
  personalSessions: { values: ["team", "owner"], default: "team" },
} as const satisfies Record<string, { values: readonly string[]; default: string }>;

export type SessionSettingName = keyof typeof SESSION_SETTINGS;
export type SessionSettingValue<K extends SessionSettingName> = (typeof SESSION_SETTINGS)[K]["values"][number];
export const SESSION_SETTING_NAMES = Object.keys(SESSION_SETTINGS) as SessionSettingName[];

export type InstallationSessionSettings = { [K in SessionSettingName]: { default: SessionSettingValue<K>; teamOverride: boolean } };
/** A team's view: the value in force, its own override (kept even while not applied), and whether it may override. */
export type TeamSessionSettings = { [K in SessionSettingName]: { value: SessionSettingValue<K>; override: SessionSettingValue<K> | null; overridable: boolean } };
export type EffectiveSessionSettings = { [K in SessionSettingName]: SessionSettingValue<K> };
/** A team's changes: a value overrides, null clears. */
export type TeamSessionSettingChanges = { [K in SessionSettingName]?: SessionSettingValue<K> | null };

export const isSessionSettingValue = (name: string, value: unknown): boolean =>
  Object.hasOwn(SESSION_SETTINGS, name) && (SESSION_SETTINGS[name as SessionSettingName].values as readonly unknown[]).includes(value);

export const DEFAULT_SESSION_SETTINGS = Object.fromEntries(SESSION_SETTING_NAMES.map((name) => [name, { default: SESSION_SETTINGS[name].default, teamOverride: true }])) as InstallationSessionSettings;

export class PostgresSessionSettingsStore {
  constructor(private readonly db: TransactionalSqlDatabase) {}

  /** Each setting as stored, else its default (allowed to override). */
  async installation(): Promise<InstallationSessionSettings> {
    const { rows } = await this.db.query<{ setting: string; default_value: string; team_override: boolean }>("SELECT setting, default_value, team_override FROM session_settings");
    const settings = structuredClone(DEFAULT_SESSION_SETTINGS) as Record<string, { default: string; teamOverride: boolean }>;
    for (const row of rows) if (isSessionSettingValue(row.setting, row.default_value)) settings[row.setting] = { default: row.default_value, teamOverride: row.team_override };
    return settings as InstallationSessionSettings;
  }

  async setInstallation(settings: InstallationSessionSettings): Promise<void> {
    await this.db.transaction(async (tx) => {
      for (const name of SESSION_SETTING_NAMES)
        await tx.query(
          `INSERT INTO session_settings (setting, default_value, team_override) VALUES ($1, $2, $3)
           ON CONFLICT (setting) DO UPDATE SET default_value = EXCLUDED.default_value, team_override = EXCLUDED.team_override`,
          [name, settings[name].default, settings[name].teamOverride],
        );
    });
  }

  forTeam(teamId: string) {
    if (teamId === "") throw new Error("A team id is required");
    const overrides = async () => {
      const { rows } = await inTeam(this.db, teamId, (tx) => tx.query<{ setting: string; value: string }>("SELECT setting, value FROM team_session_settings WHERE team_id = $1", [teamId]));
      return new Map(rows.filter((row) => isSessionSettingValue(row.setting, row.value)).map((row) => [row.setting, row.value]));
    };
    const read = async (): Promise<TeamSessionSettings> => {
      const [installation, own] = await Promise.all([this.installation(), overrides()]);
      const view: Record<string, { value: string; override: string | null; overridable: boolean }> = {};
      for (const name of SESSION_SETTING_NAMES) {
        const { default: value, teamOverride } = installation[name];
        const override = own.get(name) ?? null;
        view[name] = { value: teamOverride && override !== null ? override : value, override, overridable: teamOverride };
      }
      return view as TeamSessionSettings;
    };
    return {
      read,
      async effective(): Promise<EffectiveSessionSettings> {
        const view = await read();
        return Object.fromEntries(SESSION_SETTING_NAMES.map((name) => [name, view[name].value])) as EffectiveSessionSettings;
      },
      /** Writes the overrides given (null clears); whether each may be written is the caller's to judge. */
      set: async (changes: TeamSessionSettingChanges, at: Date): Promise<void> => {
        await inTeam(this.db, teamId, async (tx) => {
          for (const [name, value] of Object.entries(changes)) {
            if (value === undefined) continue;
            if (value === null) await tx.query("DELETE FROM team_session_settings WHERE team_id = $1 AND setting = $2", [teamId, name]);
            else
              await tx.query(
                `INSERT INTO team_session_settings (team_id, setting, value, updated_at) VALUES ($1, $2, $3, $4)
                 ON CONFLICT (team_id, setting) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
                [teamId, name, value, at.toISOString()],
              );
          }
        });
      },
    };
  }
}

export type TeamSessionSettingsStore = ReturnType<PostgresSessionSettingsStore["forTeam"]>;
