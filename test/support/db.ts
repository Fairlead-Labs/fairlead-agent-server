import { PGlite } from "@electric-sql/pglite";
import { randomBytes, randomUUID } from "node:crypto";
import { DEFAULT_LIMITS, type Agent } from "../../src/agents.js";
import { createTeamSealer, localKeyWrapper, PostgresTeamKeyStore } from "../../src/keys.js";
import { migrateDatabase, SERVER_SCHEMA } from "../../src/migrations.js";
import type { Profile } from "../../src/profiles.js";
import { SESSION_SETTINGS } from "../../src/session-settings.js";

/**
 * A migrated database (PGlite: real Postgres semantics, in process), used as
 * a role that is neither superuser nor owner, so row-level security applies
 * as it does to the server in production.
 */
export async function database(): Promise<PGlite> {
  const db = new PGlite();
  await migrateDatabase(db);
  await db.exec(`
    CREATE ROLE app NOSUPERUSER;
    GRANT USAGE ON SCHEMA ${SERVER_SCHEMA}, directory TO app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${SERVER_SCHEMA}, directory TO app;
    SET search_path TO ${SERVER_SCHEMA};
    SET ROLE app;`);
  return db;
}

/** A team in the directory (an agent's row needs one), its id. */
export async function directoryTeam(db: PGlite, name = "Team"): Promise<string> {
  const id = randomUUID();
  await db.query("INSERT INTO directory.teams (id, name, created_at) VALUES ($1, $2, now())", [id, name]);
  return id;
}

/** A user in the directory (a personal agent's owner), its id. */
export async function directoryUser(db: PGlite): Promise<string> {
  const id = randomUUID();
  await db.query("INSERT INTO directory.users (id, issuer, subject, created_at) VALUES ($1, 'https://id.example.test', $2, now())", [id, `subject-${id}`]);
  return id;
}

export const sealerFor = (db: PGlite) => createTeamSealer({ store: new PostgresTeamKeyStore(db), wrapper: localKeyWrapper(randomBytes(32)) });

export const T0 = "2026-11-21T12:00:00.000Z";

export function newAgent(teamId: string, overrides: Partial<Agent> = {}): Agent {
  const agent: Omit<Agent, "effective"> = {
    id: randomUUID(),
    teamId,
    kind: "agent",
    name: "Clerk",
    description: "",
    ownerUserId: null,
    profileId: null,
    limits: {},
    playbook: null,
    defaultOwnerUserIds: [],
    timeZone: "UTC",
    language: "en",
    paused: false,
    maxActiveSessions: null,
    createdAt: T0,
    updatedAt: T0,
    removedAt: null,
    version: 1,
    ...overrides,
  };
  // As the store reads it with no profile limits or session settings of its own.
  return { effective: { limits: { ...DEFAULT_LIMITS, ...agent.limits }, maxActiveSessions: agent.maxActiveSessions ?? SESSION_SETTINGS.maxActiveSessions.default }, ...agent };
}

/** The organization a directory team sits in. */
export async function organizationOf(db: PGlite, teamId: string): Promise<string> {
  return (await db.query<{ id: string }>("SELECT d.organization_id::text AS id FROM directory.teams t JOIN directory.departments d ON d.id = t.department_id WHERE t.id = $1", [teamId])).rows[0]!.id;
}

export function newProfile(organizationId: string, overrides: Partial<Profile> = {}): Profile {
  return {
    id: randomUUID(),
    organizationId,
    name: "Claude",
    provider: "claude-api",
    model: "claude-sonnet-5-5",
    effort: null,
    cacheWindow: null,
    region: null,
    project: null,
    roleArn: null,
    endpoint: null,
    tenantId: null,
    clientId: null,
    instanceModelId: null,
    recommended: false,
    limits: { ...DEFAULT_LIMITS },
    apiKey: null,
    createdAt: T0,
    updatedAt: T0,
    version: 1,
    ...overrides,
  };
}
