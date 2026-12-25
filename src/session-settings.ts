import { inTeam, type TransactionalSqlDatabase } from "./db/sql-database.js";

/**
 * Session settings (requirement 0004, *Session settings*, ADR 0008): the
 * installation holds each setting's default and whether teams may override
 * it; a team's admins override it while that is allowed, and an override
 * stored while it is not is kept but not applied, except a number below the
 * installation's. A further setting is one
 * more entry below. The installation's rows are outside team scope like its
 * instance models; a team's overrides are under row-level security.
 */
export const SESSION_SETTINGS = {
  /** Who reads a tool call's input and answer in a session's history: nobody (names only), every reader, or the agent's owner: a personal agent's owner alone, the whole team for a team agent. */
  toolDetails: { values: ["names", "team", "owners"], default: "names" },
  /** Who reads a personal agent's sessions: every member, or the agent's owner alone. */
  personalSessions: { values: ["team", "owner"], default: "owner" },
  /** Sessions an agent may work on at once, unless the agent names its own number (requirement 0004, *Active sessions*). */
  maxActiveSessions: { range: [1, 100], default: 3 },
} as const satisfies Record<string, { values: readonly string[]; default: string } | { range: readonly [number, number]; default: number }>;

export type SessionSettingName = keyof typeof SESSION_SETTINGS;
export type SessionSettingValue<K extends SessionSettingName> = (typeof SESSION_SETTINGS)[K] extends { values: readonly (infer V)[] } ? V : number;
export const SESSION_SETTING_NAMES = Object.keys(SESSION_SETTINGS) as SessionSettingName[];

export type InstallationSessionSettings = { [K in SessionSettingName]: { default: SessionSettingValue<K>; teamOverride: boolean } };
/**
 * A team's view: the value in force, the installation's default, its own
 * override (kept even while not applied), and whether it may override. While
 * it may not, a setting with a range still takes the team's number up to the
 * installation's (`teamValue`).
 */
export type TeamSessionSettings = { [K in SessionSettingName]: { value: SessionSettingValue<K>; default: SessionSettingValue<K>; override: SessionSettingValue<K> | null; overridable: boolean } };
export type EffectiveSessionSettings = { [K in SessionSettingName]: SessionSettingValue<K> };
/** A team's changes: a value overrides, null clears. */
export type TeamSessionSettingChanges = { [K in SessionSettingName]?: SessionSettingValue<K> | null };

export const isSessionSettingValue = (name: string, value: unknown): boolean => {
  if (!Object.hasOwn(SESSION_SETTINGS, name)) return false;
  const setting: { values?: readonly unknown[]; range?: readonly [number, number] } = SESSION_SETTINGS[name as SessionSettingName];
  return setting.values ? setting.values.includes(value) : Number.isInteger(value) && (value as number) >= setting.range![0] && (value as number) <= setting.range![1];
};

/** What a team's override gives: itself where teams may override; where not, the installation's value, or a lower number of the team's. */
const teamValue = (fixed: string | number, override: string | number | null, overridable: boolean): string | number =>
  override === null ? fixed : overridable ? override : typeof fixed === "number" && typeof override === "number" ? Math.min(fixed, override) : fixed;
/** Whether a team may store the value now: any while it may override, else only a number up to the installation's. */
export const teamMayStore = (setting: { default: string | number; overridable: boolean }, value: string | number): boolean =>
  setting.overridable || (typeof value === "number" && typeof setting.default === "number" && value <= setting.default);

/** A stored text as its setting's value: a number for a setting with a range. */
const stored = (name: string, text: string): string | number => (Object.hasOwn(SESSION_SETTINGS, name) && "range" in SESSION_SETTINGS[name as SessionSettingName] ? Number(text) : text);

export const DEFAULT_SESSION_SETTINGS = Object.fromEntries(SESSION_SETTING_NAMES.map((name) => [name, { default: SESSION_SETTINGS[name].default, teamOverride: true }])) as InstallationSessionSettings;

export class PostgresSessionSettingsStore {
  constructor(private readonly db: TransactionalSqlDatabase) {}

  /** Each setting as stored, else its default (allowed to override). */
  async installation(): Promise<InstallationSessionSettings> {
    const { rows } = await this.db.query<{ setting: string; default_value: string; team_override: boolean }>("SELECT setting, default_value, team_override FROM session_settings");
    const settings = structuredClone(DEFAULT_SESSION_SETTINGS) as Record<string, { default: string | number; teamOverride: boolean }>;
    for (const row of rows) if (isSessionSettingValue(row.setting, stored(row.setting, row.default_value))) settings[row.setting] = { default: stored(row.setting, row.default_value), teamOverride: row.team_override };
    return settings as InstallationSessionSettings;
  }

  /** Writes the settings given; one left out keeps what is stored. */
  async setInstallation(settings: Partial<InstallationSessionSettings>): Promise<void> {
    await this.db.transaction(async (tx) => {
      for (const name of SESSION_SETTING_NAMES.filter((name) => settings[name] !== undefined))
        await tx.query(
          `INSERT INTO session_settings (setting, default_value, team_override) VALUES ($1, $2, $3)
           ON CONFLICT (setting) DO UPDATE SET default_value = EXCLUDED.default_value, team_override = EXCLUDED.team_override`,
          [name, String(settings[name]!.default), settings[name]!.teamOverride],
        );
    });
  }

  forTeam(teamId: string) {
    if (teamId === "") throw new Error("A team id is required");
    const overrides = async () => {
      const { rows } = await inTeam(this.db, teamId, (tx) => tx.query<{ setting: string; value: string }>("SELECT setting, value FROM team_session_settings WHERE team_id = $1", [teamId]));
      return new Map(rows.filter((row) => isSessionSettingValue(row.setting, stored(row.setting, row.value))).map((row) => [row.setting, stored(row.setting, row.value)]));
    };
    const read = async (): Promise<TeamSessionSettings> => {
      const [installation, own] = await Promise.all([this.installation(), overrides()]);
      const view: Record<string, { value: string | number; default: string | number; override: string | number | null; overridable: boolean }> = {};
      for (const name of SESSION_SETTING_NAMES) {
        const { default: value, teamOverride } = installation[name];
        const override = own.get(name) ?? null;
        view[name] = { value: teamValue(value, override, teamOverride), default: value, override, overridable: teamOverride };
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
                [teamId, name, String(value), at.toISOString()],
              );
          }
        });
      },
    };
  }
}

export type TeamSessionSettingsStore = ReturnType<PostgresSessionSettingsStore["forTeam"]>;
