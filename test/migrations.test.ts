import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { migrate, MigrationError } from "../src/index.js";
import { migrateDatabase, MIGRATIONS, SERVER_SCHEMA } from "../src/migrations.js";
import { DIRECTORY_MIGRATIONS, migrateDirectory } from "../src/directory/migrations.js";

/** Requirement 0002 (HK11, HK12, HK14): the migrations the server applies at every start, and the host views they add (requirement 0004, HM13; requirement 0006, CR12). */

/** The migrations before agents moved to the directory (ADR 0009): the older ones' tests read their own effect on these tables. */
const BEFORE_DIRECTORY_AGENTS = MIGRATIONS.filter((m) => m.name < "0018");

describe("migrations (requirement 0002)", () => {
  it("HK11: applied once, in order, each recorded in its schema's ledger; a second start applies nothing", async () => {
    const db = new PGlite();
    expect(await migrateDatabase(db)).toEqual([...DIRECTORY_MIGRATIONS, ...MIGRATIONS].map((m) => m.name));
    expect(await migrateDatabase(db)).toEqual([]);
    const ledger = async (schema: string) => (await db.query<{ name: string }>(`SELECT name FROM ${schema}.schema_migrations ORDER BY name`)).rows.map((r) => r.name);
    expect(await ledger("directory")).toEqual(DIRECTORY_MIGRATIONS.map((m) => m.name));
    expect(await ledger(SERVER_SCHEMA)).toEqual(MIGRATIONS.map((m) => m.name));
    await db.close();
  });

  it("HK12: on a database another product shares, the server's tables are in its own schema and the directory in `directory`; nothing in `public` is created or touched", async () => {
    const db = new PGlite();
    await db.exec("CREATE TABLE public.agents (id text PRIMARY KEY); CREATE TABLE public.schema_migrations (version int); INSERT INTO public.agents VALUES ('theirs')");
    await migrateDatabase(db);
    const tables = (await db.query<{ name: string }>("SELECT table_schema || '.' || table_name AS name FROM information_schema.tables WHERE table_schema IN ('public', 'directory', 'agent_server') ORDER BY 1")).rows.map((r) => r.name);
    expect(tables.filter((t) => t.startsWith("public."))).toEqual(["public.agents", "public.schema_migrations"]);
    expect(tables).toEqual(expect.arrayContaining(["agent_server.agents", "agent_server.runs", "agent_server.schema_migrations", "directory.teams", "directory.schema_migrations"]));
    expect((await db.query("SELECT id FROM public.agents")).rows).toEqual([{ id: "theirs" }]);
    await db.close();
  });

  it("negative (HK11): a migration changed after it was applied, or one this version does not know, stops it and changes nothing", async () => {
    const db = new PGlite();
    const first = [{ name: "0001-a", statements: ["CREATE TABLE a (id int)"] }];
    await migrate(db, first, "x");
    await expect(migrate(db, [{ name: "0001-a", statements: ["CREATE TABLE a (id bigint)"] }], "x")).rejects.toBeInstanceOf(MigrationError);
    await expect(migrate(db, [], "x")).rejects.toThrow("does not know: 0001-a");
    await expect(migrate(db, [...first, { name: "0002-b", statements: ["CREATE TABLE b (id int)", "SELECT nonsense FROM nowhere"] }], "x")).rejects.toBeTruthy();
    const { rows } = await db.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'b'");
    expect(rows, "a failed migration leaves nothing behind").toEqual([]);
    await db.close();
  });

  it("HK14: the host views list exactly their admission columns, no content; read across teams by a role granted only them", async () => {
    const db = new PGlite();
    await migrateDatabase(db);
    const columns = async (view: string) =>
      (await db.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position", [SERVER_SCHEMA, view])).rows.map((r) => r.column_name);
    expect(await columns("host_runs")).toEqual(["id", "team_id", "agent_id", "state", "slice_ends_at", "step_id", "session_id", "session_origin"]);
    expect(await columns("host_agents")).toEqual(["id", "team_id", "coordinator", "memory"]);
    expect(await columns("host_credit")).toEqual(["team_id", "monthly_micros", "low_micros", "grant_max_micros", "prepaid_micros", "host_held", "manual_held"]);

    expect(await columns("host_next_work")).toEqual(["due_at"]);

    const [teamA, teamB, agentA, agentB, coordinatorB, memoryB, owner, session, run, idle, firstStep, lastStep] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const limits = JSON.stringify({ steps: 30, inputTokens: null, runsPerTrigger: 10 });
    await db.query("INSERT INTO directory.users (id, issuer, subject, created_at) VALUES ($1, 'i', 's', now())", [owner]);
    await db.query("INSERT INTO directory.teams (id, name, created_at) VALUES ($1, 'A', now()), ($2, 'B', now())", [teamA, teamB]);
    await db.query(
      `INSERT INTO directory.agents (id, team_id, name, owner_user_id, created_at, updated_at, removed_at) VALUES
         ($1, $3, 'Clerk', NULL, now(), now(), NULL), ($2, $4, 'Helper', $5, now(), now(), '2026-11-22T10:00:00Z'), ($6, $4, 'Coordinator', NULL, now(), now(), NULL), ($7, $4, 'Memory', NULL, now(), now(), NULL)`,
      [agentA, agentB, teamA, teamB, owner, coordinatorB, memoryB],
    );
    await db.query(
      `INSERT INTO ${SERVER_SCHEMA}.agents (id, team_id, kind, limits, created_at, updated_at, version) VALUES ($1, $3, 'agent', $5, now(), now(), 1), ($2, $4, 'agent', $5, now(), now(), 1), ($6, $4, 'coordinator', $5, now(), now(), 1), ($7, $4, 'memory', $5, now(), now(), 1)`,
      [agentA, agentB, teamA, teamB, limits, coordinatorB, memoryB],
    );
    await db.query(`INSERT INTO ${SERVER_SCHEMA}.sessions (id, team_id, agent_id, state, created_at, updated_at, last_activity_at, version, origin) VALUES ($1, $2, $3, 'open', now(), now(), now(), 1, $4)`, [session, teamA, agentA, "task:p1:t1"]);
    await db.query(
      `INSERT INTO ${SERVER_SCHEMA}.runs (id, team_id, session_id, agent_id, state, cause, queued_at, claimed_at, slice_started_at, ended_at, transcript, version) VALUES
         ($1, $3, $4, $5, 'working', 'trigger', now(), now(), '2026-11-23T09:00:00Z', NULL, '{"secret": true}', 1),
         ($2, $3, $4, $5, 'completed', 'trigger', now(), NULL, NULL, now(), NULL, 1)`,
      [run, idle, teamA, session, agentA],
    );
    await db.query(`INSERT INTO ${SERVER_SCHEMA}.steps (id, team_id, run_id, n, kind, at) VALUES ($1, $3, $4, 1, 'model', now()), ($2, $3, $4, 2, 'tool', now())`, [firstStep, lastStep, teamA, run]);
    const tables = (await db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY 1", [SERVER_SCHEMA])).rows.map((r) => r.table_name);
    expect(tables).toEqual(expect.arrayContaining(["agents", "runs", "steps", "sessions", "team_keys", "questions", "agent_credentials"]));

    await db.exec(`CREATE ROLE host NOSUPERUSER; GRANT USAGE ON SCHEMA ${SERVER_SCHEMA} TO host; GRANT SELECT ON ${SERVER_SCHEMA}.host_runs, ${SERVER_SCHEMA}.host_agents TO host; SET ROLE host`);
    const runs = (await db.query(`SELECT * FROM ${SERVER_SCHEMA}.host_runs ORDER BY state DESC`)).rows;
    expect(runs).toEqual([
      { id: run, team_id: teamA, agent_id: agentA, state: "working", slice_ends_at: new Date("2026-11-23T09:15:00Z"), step_id: lastStep, session_id: session, session_origin: "task:p1:t1" },
      { id: idle, team_id: teamA, agent_id: agentA, state: "completed", slice_ends_at: null, step_id: null, session_id: session, session_origin: "task:p1:t1" },
    ]);
    // Where an agent runs and which is a space's coordinator or its memory's model; whose it is and its removal are the directory's.
    expect((await db.query(`SELECT * FROM ${SERVER_SCHEMA}.host_agents`)).rows).toEqual(
      expect.arrayContaining([
        { id: agentA, team_id: teamA, coordinator: false, memory: false },
        { id: agentB, team_id: teamB, coordinator: false, memory: false },
        { id: coordinatorB, team_id: teamB, coordinator: true, memory: false },
        { id: memoryB, team_id: teamB, coordinator: false, memory: true },
      ]),
    );
    // Negative: no table of the schema, the ledger included, is readable through the views' grant.
    for (const table of tables) await expect(db.query(`SELECT 1 FROM ${SERVER_SCHEMA}.${table} LIMIT 1`), table).rejects.toThrow(/permission denied/);
    await db.close();
  });

  it("AS2: profiles become the team's alone; a member's own profile in a team is removed and its agents left without one, one in a personal space kept as the space's", async () => {
    const db = new PGlite();
    await migrateDirectory(db);
    await migrate(db, MIGRATIONS.filter((m) => m.name < "0005"), SERVER_SCHEMA);
    const [user, space, team, own, spaceOwn, shared, agent] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.query("INSERT INTO directory.users (id, issuer, subject, created_at) VALUES ($1, 'i', 's', now())", [user]);
    await db.query("INSERT INTO directory.teams (id, name, kind, personal_user_id, created_at) VALUES ($1, 'Personal', 'personal', $2, now()), ($3, 'Finance', 'team', NULL, now())", [space, user, team]);
    await db.query(
      `INSERT INTO ${SERVER_SCHEMA}.profiles (id, team_id, owner_user_id, doc, created_at, updated_at, version) VALUES
         ($1, $4, $5, '{}', now(), now(), 1), ($2, $6, $5, '{}', now(), now(), 1), ($3, $4, NULL, '{}', now(), now(), 1)`,
      [own, spaceOwn, shared, team, user, space],
    );
    await db.query(`INSERT INTO ${SERVER_SCHEMA}.agents (id, team_id, name, owner_user_id, profile_id, limits, created_at, updated_at, version) VALUES ($1, $2, 'Helper', $3, $4, '{}', now(), now(), 1)`, [agent, team, user, own]);
    expect(await migrate(db, MIGRATIONS.filter((m) => m.name < "0016"), SERVER_SCHEMA)).toEqual(MIGRATIONS.filter((m) => m.name >= "0005" && m.name < "0016").map((m) => m.name));
    expect((await db.query<{ id: string }>(`SELECT id FROM ${SERVER_SCHEMA}.profiles ORDER BY id`)).rows.map((r) => r.id)).toEqual([spaceOwn, shared].sort());
    expect((await db.query(`SELECT profile_id, version FROM ${SERVER_SCHEMA}.agents`)).rows).toEqual([{ profile_id: null, version: 2 }]);
    expect((await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'profiles' AND column_name = 'owner_user_id'", [SERVER_SCHEMA])).rows).toEqual([]);
    await db.close();
  });

  it("DS8: no personal space: every record of a space's goes with its directory team and members, then the directory's `kind` and `personal_user_id`; a team's records, a one-member team's too, stay", async () => {
    const db = new PGlite();
    await migrateDirectory(db);
    await migrate(db, MIGRATIONS.filter((m) => m.name < "0016"), SERVER_SCHEMA);
    const s = SERVER_SCHEMA;
    const [user, space, empty, team, solo] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.query("INSERT INTO directory.users (id, issuer, subject, created_at) VALUES ($1, 'i', 's', now()), ($2, 'i', 't', now())", [user, randomUUID()]);
    const other = (await db.query<{ id: string }>("SELECT id FROM directory.users WHERE subject = 't'")).rows[0]!.id;
    await db.query(
      "INSERT INTO directory.teams (id, name, kind, personal_user_id, created_at) VALUES ($1, 'Personal', 'personal', $2, now()), ($3, 'Personal', 'personal', $4, now()), ($5, 'Finance', 'team', NULL, now()), ($6, 'Ada', 'team', NULL, now())",
      [space, user, empty, other, team, solo],
    );
    await db.query("INSERT INTO directory.members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'admin', now()), ($3, $4, 'admin', now()), ($5, $2, 'admin', now()), ($6, $2, 'admin', now())", [space, user, empty, other, team, solo]);
    const seed = async (teamId: string) => {
      const [profile, agent, session, run] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await db.query(`INSERT INTO ${s}.profiles (id, team_id, doc, created_at, updated_at, version) VALUES ($1, $2, '{}', now(), now(), 1)`, [profile, teamId]);
      await db.query(`INSERT INTO ${s}.agents (id, team_id, name, owner_user_id, profile_id, limits, created_at, updated_at, version) VALUES ($1, $2, 'Mine', $3, $4, '{}', now(), now(), 1)`, [agent, teamId, user, profile]);
      await db.query(`INSERT INTO ${s}.sessions (id, team_id, agent_id, state, created_at, updated_at, last_activity_at, version, origin) VALUES ($1, $2, $3, 'open', now(), now(), now(), 1, 'own')`, [session, teamId, agent]);
      await db.query(`INSERT INTO ${s}.runs (id, team_id, session_id, agent_id, state, cause, queued_at, version) VALUES ($1, $2, $3, $4, 'queued', 'trigger', now(), 1)`, [run, teamId, session, agent]);
      await db.query(`INSERT INTO ${s}.steps (id, team_id, run_id, n, kind, at) VALUES ($1, $2, $3, 1, 'model', now())`, [randomUUID(), teamId, run]);
      await db.query(`INSERT INTO ${s}.memory_entries (id, team_id, text, sources, origin, confirmed_by, created_at, updated_at) VALUES ($1, $2, '{}', '[]', 'o', $3, now(), now())`, [randomUUID(), teamId, user]);
    };
    for (const teamId of [space, team, solo]) await seed(teamId);

    expect(await migrate(db, MIGRATIONS.filter((m) => m.name < "0017"), SERVER_SCHEMA)).toEqual(["0016-no-personal-spaces"]);
    const tables = ["profiles", "agents", "sessions", "runs", "steps", "memory_entries"];
    for (const table of tables) {
      expect((await db.query(`SELECT 1 FROM ${s}.${table} WHERE team_id = $1`, [space])).rows, table).toEqual([]);
      for (const kept of [team, solo]) expect((await db.query(`SELECT 1 FROM ${s}.${table} WHERE team_id = $1`, [kept])).rows, table).toHaveLength(1);
    }
    expect((await db.query<{ id: string }>("SELECT id FROM directory.teams ORDER BY name")).rows.map((r) => r.id)).toEqual([solo, team]);
    expect((await db.query("SELECT 1 FROM directory.members WHERE team_id IN ($1, $2)", [space, empty])).rows).toEqual([]);
    expect((await db.query("SELECT 1 FROM directory.members WHERE user_id = $1", [user])).rows, "their teams' memberships stay").toHaveLength(2);
    const { rows } = await db.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = 'directory' AND table_name = 'teams' ORDER BY column_name");
    expect(rows.map((r) => r.column_name)).toEqual(["created_at", "department_id", "gone_at", "id", "name", "retention_days"]);
    await db.close();
  });

  it("AS26, AS27: an agent's limits and cap that equalled the former defaults become inherited; those it had changed stay its own", async () => {
    const db = new PGlite();
    await migrateDirectory(db);
    await migrate(db, MIGRATIONS.filter((m) => m.name < "0012"), SERVER_SCHEMA);
    const [team, plain, changed] = [randomUUID(), randomUUID(), randomUUID()];
    const s = SERVER_SCHEMA;
    await db.query(
      `INSERT INTO ${s}.agents (id, team_id, name, limits, max_active_sessions, created_at, updated_at, version) VALUES
         ($1, $3, 'Plain', '{"steps":30,"inputTokens":300000,"runsPerTrigger":10}', 3, now(), now(), 1),
         ($2, $3, 'Changed', '{"steps":50,"inputTokens":null,"runsPerTrigger":10}', 5, now(), now(), 1)`,
      [plain, changed, team],
    );
    expect(await migrate(db, BEFORE_DIRECTORY_AGENTS, SERVER_SCHEMA)).toEqual(BEFORE_DIRECTORY_AGENTS.filter((m) => m.name >= "0012").map((m) => m.name));
    expect((await db.query(`SELECT name, limits, max_active_sessions FROM ${s}.agents ORDER BY name DESC`)).rows).toEqual([
      { name: "Plain", limits: {}, max_active_sessions: null },
      { name: "Changed", limits: { steps: 50, inputTokens: null }, max_active_sessions: 5 },
    ]);
    await db.close();
  });

  it("CO3: a session made before is its own origin; a trigger made before names none. Negative: a session without an origin refused", async () => {
    const db = new PGlite();
    await migrateDirectory(db);
    await migrate(db, MIGRATIONS.filter((m) => m.name < "0013"), SERVER_SCHEMA);
    const [team, agent, session] = [randomUUID(), randomUUID(), randomUUID()];
    const s = SERVER_SCHEMA;
    await db.query(`INSERT INTO ${s}.agents (id, team_id, name, limits, created_at, updated_at, version) VALUES ($1, $2, 'Clerk', '{}', now(), now(), 1)`, [agent, team]);
    await db.query(`INSERT INTO ${s}.sessions (id, team_id, agent_id, state, owner_user_ids, created_at, updated_at, last_activity_at, version) VALUES ($1, $2, $3, 'open', '{}', now(), now(), now(), 1)`, [session, team, agent]);
    await db.query(`INSERT INTO ${s}.triggers (id, team_id, session_id, agent_id, sender, event, reference, received_at) VALUES ($1, $2, $3, $4, 'host', 'e', 'r1', now())`, [randomUUID(), team, session, agent]);
    expect(await migrate(db, BEFORE_DIRECTORY_AGENTS, SERVER_SCHEMA)).toEqual(BEFORE_DIRECTORY_AGENTS.filter((m) => m.name >= "0013").map((m) => m.name));
    expect((await db.query(`SELECT origin FROM ${s}.sessions`)).rows).toEqual([{ origin: session }]);
    expect((await db.query(`SELECT origin FROM ${s}.triggers`)).rows).toEqual([{ origin: null }]);
    // Negative: from now on every session names its origin.
    await expect(
      db.query(`INSERT INTO ${s}.sessions (id, team_id, agent_id, state, owner_user_ids, created_at, updated_at, last_activity_at, version) VALUES ($1, $2, $3, 'open', '{}', now(), now(), now(), 1)`, [randomUUID(), team, agent]),
    ).rejects.toThrow(/not-null|null value/);
    await db.close();
  });

  it("ME1: a team connection's tool step stored before is bound to its run's agent at that connection by its id, the longest name that fits; a host's step and any other stay unknown", async () => {
    const db = new PGlite();
    await migrateDirectory(db);
    await migrate(db, MIGRATIONS.filter((m) => m.name < "0015"), SERVER_SCHEMA);
    const [team, agent, session, run] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const s = SERVER_SCHEMA;
    await db.query(`INSERT INTO ${s}.agents (id, team_id, name, limits, created_at, updated_at, version) VALUES ($1, $2, 'Clerk', '{}', now(), now(), 1)`, [agent, team]);
    await db.query(`INSERT INTO ${s}.sessions (id, team_id, agent_id, state, owner_user_ids, origin, created_at, updated_at, last_activity_at, version) VALUES ($1, $2, $3, 'open', '{}', $4, now(), now(), now(), 1)`, [session, team, agent, session]);
    await db.query(
      `INSERT INTO ${s}.runs (id, team_id, session_id, agent_id, state, cause, created_at, queued_at, claimed_at, ended_at, version) VALUES ($1, $2, $3, $4, 'completed', 'trigger', now(), now(), now(), now(), 1)`,
      [run, team, session, agent],
    );
    const ids: Record<string, string> = { crm: randomUUID(), crm__eu: randomUUID() };
    for (const name of ["crm", "crm__eu"]) {
      await db.query(`INSERT INTO ${s}.connections (id, team_id, name, url, auth, created_at, updated_at, version) VALUES ($1, $2, $3, 'https://example.test', 'key', now(), now(), 1)`, [ids[name], team, name]);
    }
    const steps: [string, string][] = [["1", "crm__find"], ["2", "crm__eu__find"], ["3", "read_invoice"], ["4", "crmx__find"]];
    for (const [n, tool] of steps) {
      await db.query(`INSERT INTO ${s}.steps (id, team_id, run_id, n, kind, tool, at) VALUES ($1, $2, $3, $4, 'tool', $5, now())`, [randomUUID(), team, run, Number(n), tool]);
    }
    await db.query(`INSERT INTO ${s}.steps (id, team_id, run_id, n, kind, at) VALUES ($1, $2, $3, 5, 'model', now())`, [randomUUID(), team, run]);
    expect(await migrate(db, BEFORE_DIRECTORY_AGENTS, SERVER_SCHEMA)).toEqual(BEFORE_DIRECTORY_AGENTS.filter((m) => m.name >= "0015").map((m) => m.name));
    expect((await db.query(`SELECT tool, sources FROM ${s}.steps ORDER BY n`)).rows).toEqual([
      { tool: "crm__find", sources: [{ connection: ids["crm"], agent }] },
      { tool: "crm__eu__find", sources: [{ connection: ids["crm__eu"], agent }] },
      { tool: "read_invoice", sources: null },
      { tool: "crmx__find", sources: null },
      { tool: null, sources: null },
    ]);
    await db.close();
  });

  it("AS18, AS20: a run made before keeps the earliest time it has as when it was made; a personal agent's sessions get its owner as their one owner, a team agent's keep theirs", async () => {
    const db = new PGlite();
    await migrateDirectory(db);
    await migrate(db, MIGRATIONS.filter((m) => m.name < "0009"), SERVER_SCHEMA);
    const [team, owner, other, personal, shared, mine, theirs, run] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const s = SERVER_SCHEMA;
    await db.query(
      `INSERT INTO ${s}.agents (id, team_id, name, owner_user_id, limits, created_at, updated_at, version) VALUES ($1, $3, 'Helper', $4, '{}', now(), now(), 1), ($2, $3, 'Clerk', NULL, '{}', now(), now(), 1)`,
      [personal, shared, team, owner],
    );
    await db.query(
      `INSERT INTO ${s}.sessions (id, team_id, agent_id, state, owner_user_ids, created_at, updated_at, last_activity_at, version) VALUES
         ($1, $3, $4, 'open', $6, now(), now(), now(), 1), ($2, $3, $5, 'open', $7, now(), now(), now(), 1)`,
      [mine, theirs, team, personal, shared, [owner, other], [other]],
    );
    await db.query(
      `INSERT INTO ${s}.runs (id, team_id, session_id, agent_id, state, cause, queued_at, claimed_at, ended_at, version)
         VALUES ($1, $2, $3, $4, 'completed', 'trigger', '2026-11-21T12:30:00Z', '2026-11-21T12:31:00Z', '2026-11-21T12:40:00Z', 1)`,
      [run, team, mine, personal],
    );
    await db.query(`INSERT INTO ${s}.steps (id, team_id, run_id, n, kind, at) VALUES ($1, $2, $3, 1, 'model', '2026-11-21T12:10:00Z')`, [randomUUID(), team, run]);
    expect(await migrate(db, BEFORE_DIRECTORY_AGENTS, SERVER_SCHEMA)).toEqual(BEFORE_DIRECTORY_AGENTS.filter((m) => m.name >= "0009").map((m) => m.name));
    expect((await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'agents' AND column_name = 'ask_owners'", [s])).rows).toEqual([]);
    expect((await db.query<{ created_at: Date }>(`SELECT created_at FROM ${s}.runs`)).rows[0]!.created_at.toISOString()).toBe("2026-11-21T12:10:00.000Z");
    expect((await db.query(`SELECT id, owner_user_ids, version FROM ${s}.sessions ORDER BY id = $1 DESC`, [mine])).rows).toEqual([
      { id: mine, owner_user_ids: [owner], version: 2 },
      { id: theirs, owner_user_ids: [other], version: 1 },
    ]);
    await db.close();
  });

  it("negative (SU22): a session open before the server kept names is marked as one of which nobody says whom its answers named; one that is closed, or made later, is not", async () => {
    const db = new PGlite();
    await migrateDirectory(db);
    await migrate(db, MIGRATIONS.filter((m) => m.name < "0026"), SERVER_SCHEMA);
    const [team, agent] = [randomUUID(), randomUUID()];
    const s = SERVER_SCHEMA;
    await db.query("INSERT INTO directory.teams (id, name, created_at) VALUES ($1, 'A', now())", [team]);
    await db.query("INSERT INTO directory.agents (id, team_id, name, created_at, updated_at) VALUES ($1, $2, 'Clerk', now(), now())", [agent, team]);
    await db.query(`INSERT INTO ${s}.agents (id, team_id, limits, created_at, updated_at, version) VALUES ($1, $2, '{}', now(), now(), 1)`, [agent, team]);
    const session = async (state: string) => {
      const id = randomUUID();
      await db.query(`INSERT INTO ${s}.sessions (id, team_id, agent_id, state, owner_user_ids, origin, created_at, updated_at, last_activity_at, closed_at, close_reason, version) VALUES ($1, $2, $3, $4, '{}', $5, now(), now(), now(), $6, $7, 1)`, [id, team, agent, state, id, ...(state === "closed" ? [new Date(), "idle"] : [null, null])]);
      return id;
    };
    const open = await session("open");
    await session("closed");
    await migrate(db, MIGRATIONS, SERVER_SCHEMA);
    await session("open");
    expect((await db.query(`SELECT team_id, session_id, trigger_id, names, settled_by FROM ${s}.session_subjects`)).rows).toEqual([{ team_id: team, session_id: open, trigger_id: null, names: "unknown", settled_by: null }]);
    await db.close();
  });

  it("DA1: agents move to the directory: both kinds copied (a long description shortened, an owner the directory does not know leaving it removed), their own columns gone, a row of a team the directory lacks deleted with its session; `host_agents` keeps its grant", async () => {
    const db = new PGlite();
    await migrateDirectory(db);
    await migrate(db, BEFORE_DIRECTORY_AGENTS, SERVER_SCHEMA);
    const s = SERVER_SCHEMA;
    const id = () => randomUUID();
    const [team, owner, clerk, helper, orphanOwned, removed, coordinator, stray, straySession, kept] = [id(), id(), id(), id(), id(), id(), id(), id(), id(), id()];
    await db.query("INSERT INTO directory.users (id, issuer, subject, created_at) VALUES ($1, 'i', 's', now())", [owner]);
    await db.query("INSERT INTO directory.teams (id, name, created_at) VALUES ($1, 'Finance', now())", [team]);
    const insert = (id: string, teamId: string, name: string, more: { owner?: string; kind?: string; description?: string; removedAt?: string } = {}) =>
      db.query(
        `INSERT INTO ${s}.agents (id, team_id, kind, name, description, owner_user_id, limits, created_at, updated_at, removed_at, version) VALUES ($1, $2, $3, $4, $5, $6, '{}', '2026-11-20T09:00:00Z', '2026-11-21T09:00:00Z', $7, 1)`,
        [id, teamId, more.kind ?? "agent", name, more.description ?? "", more.owner ?? null, more.removedAt ?? null],
      );
    await insert(clerk, team, "Clerk", { description: "é".repeat(1200) });
    await insert(helper, team, "Helper", { owner });
    await insert(orphanOwned, team, "Gone", { owner: "user-not-in-the-directory" });
    await insert(removed, team, "Old", { removedAt: "2026-11-21T10:00:00Z" });
    await insert(coordinator, team, "Coordinator", { kind: "coordinator" });
    await insert(stray, randomUUID(), "Stray");
    await insert(randomUUID(), "team-x", "Not a uuid");
    for (const [id, agent] of [[straySession, stray], [kept, clerk]] as const)
      await db.query(`INSERT INTO ${s}.sessions (id, team_id, agent_id, state, owner_user_ids, origin, created_at, updated_at, last_activity_at, version) SELECT $1, team_id, id, 'open', '{}', $3, now(), now(), now(), 1 FROM ${s}.agents WHERE id = $2`, [id, agent, `task:${id}`]);
    await db.exec(`CREATE ROLE host NOSUPERUSER; GRANT USAGE ON SCHEMA ${s} TO host; GRANT SELECT ON ${s}.host_agents TO host`);

    expect(await migrateDatabase(db)).toEqual(MIGRATIONS.filter((m) => m.name >= "0018").map((m) => m.name));
    const directory = (await db.query<{ id: string; name: string; description: string; owner_user_id: string | null; removed_at: Date | null }>("SELECT id, name, description, owner_user_id, removed_at FROM directory.agents")).rows;
    const of = (id: string) => directory.find((row) => row.id === id);
    expect(directory.map((row) => row.id).sort()).toEqual([clerk, helper, orphanOwned, removed, coordinator].sort());
    expect(of(clerk)).toEqual({ id: clerk, name: "Clerk", description: "é".repeat(1000), owner_user_id: null, removed_at: null });
    expect(of(helper)).toMatchObject({ owner_user_id: owner, removed_at: null });
    expect(of(orphanOwned)!.removed_at, "an owner the directory does not know: removed").not.toBeNull();
    expect(of(orphanOwned)!.owner_user_id).toBeNull();
    expect(of(removed)!.removed_at).toEqual(new Date("2026-11-21T10:00:00Z"));
    expect(of(coordinator)).toMatchObject({ name: "Coordinator", owner_user_id: null });
    expect((await db.query<{ id: string }>(`SELECT id FROM ${s}.agents`)).rows.map((r) => r.id).sort()).toEqual([clerk, helper, orphanOwned, removed, coordinator].sort());
    expect((await db.query<{ id: string }>(`SELECT id FROM ${s}.sessions`)).rows.map((r) => r.id), "the stray agent's session went with it").toEqual([kept]);
    const columns = (await db.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'agents'", [s])).rows.map((r) => r.column_name);
    for (const gone of ["name", "description", "owner_user_id", "removed_at"]) expect(columns, gone).not.toContain(gone);

    // Negative: this server's row names a directory agent of its own team only.
    const elsewhere = randomUUID();
    await db.query("INSERT INTO directory.teams (id, name, created_at) VALUES ($1, 'Other', now())", [elsewhere]);
    const theirs = randomUUID();
    await db.query("INSERT INTO directory.agents (id, team_id, name, created_at, updated_at) VALUES ($1, $2, 'Theirs', now(), now())", [theirs, elsewhere]);
    const own = (id: string, teamId: string) => db.query(`INSERT INTO ${s}.agents (id, team_id, kind, limits, created_at, updated_at, version) VALUES ($1, $2, 'agent', '{}', now(), now(), 1)`, [id, teamId]);
    await expect(own(theirs, team), "another team's directory agent").rejects.toMatchObject({ code: "23503" });
    await expect(own(randomUUID(), team), "none in the directory").rejects.toMatchObject({ code: "23503" });
    await expect(own(randomUUID(), "team-x"), "a team id that is no uuid").rejects.toBeTruthy();
    await expect(db.query("INSERT INTO directory.agents (id, team_id, name, created_at, updated_at) VALUES ($1, $2, $3, now(), now())", [randomUUID(), team, "x".repeat(101)]), "a name of 101 code points").rejects.toMatchObject({ code: "23514" });
    await expect(db.query("INSERT INTO directory.agents (id, team_id, name, description, created_at, updated_at) VALUES ($1, $2, 'Long', $3, now(), now())", [randomUUID(), team, "x".repeat(1001)])).rejects.toMatchObject({ code: "23514" });

    await db.exec("SET ROLE host");
    expect((await db.query(`SELECT * FROM ${s}.host_agents WHERE id = $1`, [coordinator])).rows, "the grant kept").toEqual([{ id: coordinator, team_id: team, coordinator: true, memory: false }]);
    await expect(db.query("SELECT 1 FROM directory.agents"), "the directory's grants are the installation's").rejects.toThrow(/permission denied/);
    await db.close();
  });

  it("OR4: organizations arrive: each existing team gets its own organization and department named after it, its admins the organization's admins, members not", async () => {
    const db = new PGlite();
    const before = DIRECTORY_MIGRATIONS.findIndex((m) => m.name === "0005-organizations");
    await migrate(db, DIRECTORY_MIGRATIONS.slice(0, before), "directory");
    const [admin, member, teamA, teamB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.query("INSERT INTO directory.users (id, issuer, subject, created_at) VALUES ($1, 'i', 'a', now()), ($2, 'i', 'm', now())", [admin, member]);
    await db.query("INSERT INTO directory.teams (id, name, created_at) VALUES ($1, 'Acme', now()), ($2, 'Bakery', now())", [teamA, teamB]);
    await db.query("INSERT INTO directory.members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'admin', now()), ($1, $3, 'member', now()), ($4, $3, 'admin', now())", [teamA, admin, member, teamB]);
    await migrateDirectory(db);
    const { rows } = await db.query<{ team: string; department: string; organization: string }>(
      "SELECT t.name AS team, d.name AS department, o.name AS organization FROM directory.teams t JOIN directory.departments d ON d.id = t.department_id JOIN directory.organizations o ON o.id = d.organization_id ORDER BY t.name",
    );
    expect(rows).toEqual([{ team: "Acme", department: "Acme", organization: "Acme" }, { team: "Bakery", department: "Bakery", organization: "Bakery" }]);
    const admins = await db.query<{ organization: string; user_id: string }>(
      "SELECT o.name AS organization, a.user_id FROM directory.organization_admins a JOIN directory.organizations o ON o.id = a.organization_id ORDER BY o.name",
    );
    expect(admins.rows).toEqual([{ organization: "Acme", user_id: admin }, { organization: "Bakery", user_id: member }]);
    await expect(db.query("UPDATE directory.teams SET department_id = NULL WHERE id = $1", [teamA])).rejects.toThrow();
  });

  it("HM13: an existing hold becomes the host's; a team keeps one hold of each kind under row-level security, and `gone_teams()` still reads them", async () => {
    const db = new PGlite();
    await migrateDirectory(db);
    await migrate(db, MIGRATIONS.filter((m) => m.name < "0020"), SERVER_SCHEMA);
    const s = SERVER_SCHEMA;
    const [team, gone] = [randomUUID(), randomUUID()];
    await db.query("INSERT INTO directory.teams (id, name, created_at) VALUES ($1, 'Finance', now())", [team]);
    await db.query(`INSERT INTO ${s}.team_holds (team_id, held_since) VALUES ($1, '2026-12-01T09:00:00Z'), ($2, '2026-12-02T09:00:00Z')`, [team, gone]);
    expect(await migrateDatabase(db)).toEqual(MIGRATIONS.filter((m) => m.name >= "0020").map((m) => m.name));
    expect((await db.query(`SELECT team_id, kind, held_since FROM ${s}.team_holds ORDER BY held_since`)).rows).toEqual([
      { team_id: team, kind: "host", held_since: new Date("2026-12-01T09:00:00Z") },
      { team_id: gone, kind: "host", held_since: new Date("2026-12-02T09:00:00Z") },
    ]);
    await db.query(`INSERT INTO ${s}.team_holds (team_id, kind, held_since) VALUES ($1, 'manual', now())`, [team]);
    expect((await db.query(`SELECT kind FROM ${s}.team_holds WHERE team_id = $1 ORDER BY kind`, [team])).rows).toEqual([{ kind: "host" }, { kind: "manual" }]);
    // Negative: one hold of each kind, and no other kind or none.
    await expect(db.query(`INSERT INTO ${s}.team_holds (team_id, kind, held_since) VALUES ($1, 'host', now())`, [team]), "a second host hold").rejects.toMatchObject({ code: "23505" });
    await expect(db.query(`INSERT INTO ${s}.team_holds (team_id, kind, held_since) VALUES ($1, 'manual', now())`, [team]), "a second manual hold").rejects.toMatchObject({ code: "23505" });
    await expect(db.query(`INSERT INTO ${s}.team_holds (team_id, kind, held_since) VALUES ($1, 'plan', now())`, [randomUUID()]), "another kind").rejects.toMatchObject({ code: "23514" });
    await expect(db.query(`INSERT INTO ${s}.team_holds (team_id, held_since) VALUES ($1, now())`, [randomUUID()]), "no kind").rejects.toMatchObject({ code: "23502" });
    expect((await db.query("SELECT relrowsecurity FROM pg_class WHERE oid = $1::regclass", [`${s}.team_holds`])).rows, "row-level security stays").toEqual([{ relrowsecurity: true }]);
    expect((await db.query("SELECT policyname FROM pg_policies WHERE schemaname = $1 AND tablename = 'team_holds'", [s])).rows).toEqual([{ policyname: "team_holds_team" }]);
    expect((await db.query(`SELECT team_id FROM ${s}.gone_teams() AS team_id`)).rows, "a team the directory lacks, by its hold alone").toEqual([{ team_id: gone }]);
    await db.close();
  });

  it("OP3: profiles move to their team's organization, shared by its teams: their API keys cleared, a fourth recommended unmarked, an agent's choice kept; a team the directory lacks loses its profiles", async () => {
    const db = new PGlite();
    await migrateDirectory(db);
    await migrate(db, MIGRATIONS.filter((m) => m.name < "0023"), SERVER_SCHEMA);
    const s = SERVER_SCHEMA;
    const [a, b, c, gone] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.query("INSERT INTO directory.teams (id, name, created_at) VALUES ($1, 'Finance', now()), ($2, 'Legal', now())", [a, c]);
    const place = async (team: string) => (await db.query<{ department_id: string; organization_id: string }>("SELECT t.department_id, d.organization_id FROM directory.teams t JOIN directory.departments d ON d.id = t.department_id WHERE t.id = $1", [team])).rows[0]!;
    await db.query("INSERT INTO directory.teams (id, name, created_at, department_id) VALUES ($1, 'Sales', now(), $2)", [b, (await place(a)).department_id]);
    const profile = (id: string, team: string, at: string, recommended: boolean, key: boolean) =>
      db.query(`INSERT INTO ${s}.profiles (id, team_id, doc, api_key, created_at, updated_at, version) VALUES ($1, $2, $3, $4, $5, $5, 1)`, [
        id, team, JSON.stringify({ name: "Claude", provider: "claude-api", model: "claude-sonnet-5-5", recommended }), key ? JSON.stringify({ keyId: "k", sealed: "x" }) : null, at,
      ]);
    const ids = Array.from({ length: 6 }, () => randomUUID());
    await profile(ids[0]!, a, "2026-12-01T09:00:00Z", true, true);
    for (const [i, at] of ["2026-12-02T09:00:00Z", "2026-12-03T09:00:00Z", "2026-12-04T09:00:00Z"].entries()) await profile(ids[i + 1]!, b, at, true, false);
    await profile(ids[4]!, c, "2026-12-05T09:00:00Z", true, true);
    await profile(ids[5]!, gone, "2026-12-06T09:00:00Z", false, false);
    const agent = randomUUID();
    await db.query("INSERT INTO directory.agents (id, team_id, name, created_at, updated_at) VALUES ($1, $2, 'Clerk', now(), now())", [agent, a]);
    await db.query(`INSERT INTO ${s}.agents (id, team_id, kind, profile_id, limits, created_at, updated_at, version) VALUES ($1, $2, 'agent', $3, '{}', now(), now(), 1)`, [agent, a, ids[0]]);
    expect(await migrateDatabase(db)).toEqual(MIGRATIONS.filter((m) => m.name >= "0023").map((m) => m.name));
    const rows = (await db.query<{ id: string; organization_id: string; recommended: string; api_key: unknown }>(`SELECT id, organization_id, doc->>'recommended' AS recommended, api_key FROM ${s}.profiles ORDER BY created_at`)).rows;
    const [shared, other] = [(await place(a)).organization_id, (await place(c)).organization_id];
    expect(rows).toEqual([
      { id: ids[0], organization_id: shared, recommended: "true", api_key: null },
      { id: ids[1], organization_id: shared, recommended: "true", api_key: null },
      { id: ids[2], organization_id: shared, recommended: "true", api_key: null },
      { id: ids[3], organization_id: shared, recommended: "false", api_key: null },
      { id: ids[4], organization_id: other, recommended: "true", api_key: null },
    ]);
    expect((await db.query(`SELECT profile_id FROM ${s}.agents WHERE id = $1`, [agent])).rows).toEqual([{ profile_id: ids[0] }]);
    // Negative: an unknown profile is refused by its key; a profile goes with its organization.
    await expect(db.query(`UPDATE ${s}.agents SET profile_id = $2 WHERE id = $1`, [agent, randomUUID()])).rejects.toMatchObject({ code: "23503" });
    await db.query(`INSERT INTO ${s}.team_keys (team_id, key_id, wrapped, kms_version, created_at) VALUES ($1, 'k', 'w', 'local', now())`, [other]);
    expect((await db.query(`SELECT team_id FROM ${s}.gone_teams() AS team_id`)).rows, "a live organization's key is no gone team's").toEqual([]);
    await db.query("DELETE FROM directory.teams WHERE id = $1", [c]);
    await db.query("DELETE FROM directory.organizations WHERE id = $1", [other]);
    expect((await db.query(`SELECT id FROM ${s}.profiles WHERE organization_id = $1`, [other])).rows).toEqual([]);
    expect((await db.query(`SELECT team_id FROM ${s}.gone_teams() AS team_id`)).rows, "a gone organization's key is purged").toEqual([{ team_id: other }]);
    await db.close();
  });

  it("HM14: a manual hold may name who set it, the host's never; a hold from before names no one", async () => {
    const db = new PGlite();
    await migrateDirectory(db);
    await migrate(db, MIGRATIONS.filter((m) => m.name < "0021"), SERVER_SCHEMA);
    const s = SERVER_SCHEMA;
    const [before, team] = [randomUUID(), randomUUID()];
    await db.query(`INSERT INTO ${s}.team_holds (team_id, kind, held_since) VALUES ($1, 'manual', now())`, [before]);
    expect(await migrateDatabase(db)).toEqual(MIGRATIONS.filter((m) => m.name >= "0021").map((m) => m.name));
    expect((await db.query(`SELECT held_by FROM ${s}.team_holds WHERE team_id = $1`, [before])).rows).toEqual([{ held_by: null }]);
    const admin = randomUUID();
    await db.query(`INSERT INTO ${s}.team_holds (team_id, kind, held_since, held_by) VALUES ($1, 'manual', now(), $2)`, [team, admin]);
    expect((await db.query(`SELECT held_by FROM ${s}.team_holds WHERE team_id = $1`, [team])).rows).toEqual([{ held_by: admin }]);
    // Negative: the host's hold names no one.
    await expect(db.query(`INSERT INTO ${s}.team_holds (team_id, kind, held_since, held_by) VALUES ($1, 'host', now(), $2)`, [team, admin]), "a host hold naming someone").rejects.toMatchObject({ code: "23514" });
    await db.close();
  });

  it("CR12: `host_credit` has a row per team with credit or a hold: the host's monthly budget (never the override), threshold, largest grant, prepaid balance (0 without credit) and each hold; read across teams by a role granted only it", async () => {
    const db = new PGlite();
    await migrateDatabase(db);
    const s = SERVER_SCHEMA;
    const types = (await db.query("SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'host_credit' ORDER BY ordinal_position", [s])).rows;
    expect(types).toEqual([
      { column_name: "team_id", data_type: "text" },
      { column_name: "monthly_micros", data_type: "bigint" },
      { column_name: "low_micros", data_type: "bigint" },
      { column_name: "grant_max_micros", data_type: "bigint" },
      { column_name: "prepaid_micros", data_type: "bigint" },
      { column_name: "host_held", data_type: "boolean" },
      { column_name: "manual_held", data_type: "boolean" },
    ]);
    const [credited, overridden, hostHeld, manualHeld, both, neither] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.query(
      `INSERT INTO ${s}.credit (team_id, monthly_micros, override_micros, low_micros, grant_max_micros, prepaid_micros, updated_at) VALUES
         ($1, 5000000, NULL, 1000000, 50000000, 2500000, now()),
         ($2, 1000000, 9000000, NULL, NULL, -300, now()),
         ($3, NULL, 7000000, NULL, NULL, 0, now())`,
      [credited, overridden, both],
    );
    await db.query(`INSERT INTO ${s}.team_holds (team_id, kind, held_since) VALUES ($1, 'host', now()), ($2, 'manual', now()), ($3, 'host', now()), ($3, 'manual', now())`, [hostHeld, manualHeld, both]);
    // A team with other rows but neither credit nor a hold.
    await db.query(`INSERT INTO ${s}.credit_months (team_id, month, subject, spent_micros) VALUES ($1, '2026-12', 'team', 10)`, [neither]);
    await db.query(`INSERT INTO ${s}.team_keys (team_id, key_id, wrapped, kms_version, created_at) VALUES ($1, 'k1', 'w', 'local', now())`, [neither]);

    await db.exec(`CREATE ROLE host NOSUPERUSER; GRANT USAGE ON SCHEMA ${s} TO host; GRANT SELECT ON ${s}.host_credit TO host; SET ROLE host`);
    const rows = (await db.query<{ team_id: string }>(`SELECT * FROM ${s}.host_credit`)).rows;
    const none = { monthly_micros: null, low_micros: null, grant_max_micros: null, prepaid_micros: 0 };
    expect(rows.sort((a, b) => a.team_id.localeCompare(b.team_id))).toEqual(
      [
        { team_id: credited, monthly_micros: 5_000_000, low_micros: 1_000_000, grant_max_micros: 50_000_000, prepaid_micros: 2_500_000, host_held: false, manual_held: false },
        { team_id: overridden, monthly_micros: 1_000_000, low_micros: null, grant_max_micros: null, prepaid_micros: -300, host_held: false, manual_held: false },
        { team_id: hostHeld, ...none, host_held: true, manual_held: false },
        { team_id: manualHeld, ...none, host_held: false, manual_held: true },
        { team_id: both, ...none, host_held: true, manual_held: true },
      ].sort((a, b) => a.team_id.localeCompare(b.team_id)),
    );
    expect(rows.map((row) => row.team_id), "a team with neither credit nor a hold has no row").not.toContain(neither);
    // Negative: the view's grant reads no table of the schema, nor the other views.
    const tables = ["credit", "team_holds", "credit_grants", "credit_months", "team_keys", "host_runs", "host_agents"];
    for (const table of tables) await expect(db.query(`SELECT 1 FROM ${s}.${table} LIMIT 1`), table).rejects.toThrow(/permission denied/);
    await db.close();
  });
});
