import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PGlite, protocol } from "@electric-sql/pglite";
import { describe, expect, it, vi } from "vitest";
import { startFakeHttp } from "../../src/testing/index.js";
import { startPgliteServer, type PgliteServer } from "../support/pglite-server.js";

/**
 * The entry point (requirement 0002, HK2, HK3, HK6): its environment is
 * read only in `src/server/index.ts`, a missing or malformed value stops the
 * start naming the variable and never its value, and the database is
 * migrated before it listens. Run as a real child process against PGlite
 * over TCP, a fresh database for each start.
 */

const APP_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CANARY = `CANARY${randomUUID().replaceAll("-", "")}`;

const VALID: Record<string, string> = {
  DATABASE_URL: "",
  DATABASE_POOL_SIZE: "1",
  KMS_KEY: "projects/example-project/locations/europe-west3/keyRings/agents/cryptoKeys/teams",
  PUBLIC_URL: "https://agents.example.test",
  OIDC_ISSUER: "https://id.example.test",
  OIDC_AUDIENCE: "https://agents.example.test",
  HOST_MCP_URL: "https://host.example.test/mcp",
  HOST_MCP_AUDIENCE: "https://host.example.test",
  HOST_ISSUER: "https://accounts.example.test",
  HOST_AUDIENCE: "https://agents.example.test",
  HOST_SUBJECT: "host@example.test",
  HOST_WEBHOOK_URL: "https://host.example.test/hooks/agents",
  HOST_WEBHOOK_AUDIENCE: "https://host.example.test",
  HOST_SOURCE_CHECK_URL: "https://host.example.test/agent-server/source-check",
  HOST_SOURCE_CHECK_AUDIENCE: "https://host.example.test",
  HOST_SUBJECTS_URL: "https://host.example.test/agent-server/subjects",
  HOST_SUBJECTS_AUDIENCE: "https://host.example.test",
  MEMORY_URL: "https://memory.example.test/mcp",
  MEMORY_AUDIENCE: "https://memory.example.test",
  PORT: "0",
};

type Probe = (baseUrl: string, db: PGlite, server: PgliteServer, output: () => string) => Promise<void>;

async function start(env: Record<string, string | undefined>, probe?: Probe, end?: NodeJS.Signals): Promise<{ code: number | null; output: string; tables: string[] }> {
  const db = new PGlite();
  await db.waitReady;
  const server = await startPgliteServer(db);
  try {
    const result = await run({ DATABASE_URL: server.url({ user: "agents", password: `pw-${CANARY}` }), ...env }, probe && ((url, output) => probe(url, db, server, output)), end);
    const { rows } = await db.query<{ name: string }>("SELECT table_schema || '.' || table_name AS name FROM information_schema.tables WHERE table_schema IN ('public', 'directory', 'agent_server') ORDER BY 1");
    return { ...result, tables: rows.map((row) => row.name) };
  } finally {
    await server.close();
    await db.close();
  }
}

function run(env: Record<string, string | undefined>, probe?: (baseUrl: string, output: () => string) => Promise<void>, end: NodeJS.Signals = "SIGKILL"): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const merged = Object.fromEntries(Object.entries({ ...VALID, ...env }).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const child = spawn(process.execPath, ["--import", "tsx", "src/server/index.ts"], {
      cwd: APP_ROOT,
      env: { PATH: process.env["PATH"] ?? "", ...merged },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let probing = false;
    const collect = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const port = /listening on port (\d+)/.exec(output)?.[1];
      if (port && !probing) {
        probing = true;
        void (probe ? probe(`http://127.0.0.1:${port}`, () => output) : Promise.resolve()).then(
          () => child.kill(end),
          (error: unknown) => { child.kill("SIGKILL"); reject(error); },
        );
      }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`entry point did not exit; output so far:\n${output}`));
    }, 20_000);
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

const PORTABLE: Record<string, string | undefined> = {
  KMS_KEY: undefined,
  HOST_MCP_AUDIENCE: undefined,
  HOST_ISSUER: undefined,
  HOST_AUDIENCE: undefined,
  HOST_SUBJECT: undefined,
  HOST_WEBHOOK_AUDIENCE: undefined,
  HOST_SOURCE_CHECK_AUDIENCE: undefined,
  HOST_SUBJECTS_AUDIENCE: undefined,
  LOCAL_KEY: randomBytes(32).toString("base64"),
  HOST_MCP_TOKEN: `mcp-${CANARY}`,
  HOST_TOKEN: `host-${CANARY}`,
  HOST_WEBHOOK_SECRET: `whsec_${randomBytes(32).toString("base64")}`,
  HOST_SOURCE_CHECK_TOKEN: `check-${CANARY}`,
  HOST_SUBJECTS_TOKEN: `subjects-${CANARY}`,
  MEMORY_AUDIENCE: undefined,
  MEMORY_TOKEN: `memory-${CANARY}`,
};
const NO_HOST: Record<string, undefined> = Object.fromEntries([...Object.keys(VALID), ...Object.keys(PORTABLE)].filter((name) => name.startsWith("HOST_")).map((name) => [name, undefined]));
/** Windows has no SIGTERM: `kill` ends the process at once. */
const noSignals = process.platform === "win32";
const NO_MEMORY = { MEMORY_URL: undefined, MEMORY_AUDIENCE: undefined, MEMORY_TOKEN: undefined };

describe("the entry point", () => {
  it("starts without any cloud provider (requirement 0002, HK2): a local key and shared tokens, none echoed; the database migrated first", { timeout: 20_000 }, async () => {
    const { output, tables } = await start(PORTABLE);
    expect(output).toContain("fairlead-agent-server listening on port");
    for (const secret of [CANARY, PORTABLE["LOCAL_KEY"]!, PORTABLE["HOST_WEBHOOK_SECRET"]!]) expect(output).not.toContain(secret);
    expect(output).toContain("host source check https://host.example.test/agent-server/source-check");
    expect(output).toContain("host subjects https://host.example.test/agent-server/subjects");
    expect(output).toContain("memory at https://memory.example.test/mcp");
    expect(tables).toEqual(expect.arrayContaining(["directory.teams", "agent_server.runs", "agent_server.schema_migrations"]));
  });

  it("finds its own tables in the schema agent_server through its connections (requirement 0002, HK12): a trigger for an unknown agent is a 404, not a missing table", async () => {
    let status = 0;
    await start(PORTABLE, async (baseUrl, db) => {
      const teamId = randomUUID();
      await db.query("INSERT INTO directory.teams (id, name, created_at) VALUES ($1, 'Ops', now())", [teamId]);
      const answer = await fetch(`${baseUrl}/triggers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${PORTABLE["HOST_TOKEN"]}`, "Content-Type": "application/json" },
        body: JSON.stringify({ teamId, agentId: randomUUID(), event: "task.assigned", reference: "t-1" }),
      });
      status = answer.status;
    });
    expect(status).toBe(404);
  });

  it("starts with a complete configuration, naming no secret", async () => {
    const { output } = await start({});
    expect(output).toContain("fairlead-agent-server listening on port");
    expect(output).toContain("host triggers by tokens of https://accounts.example.test");
    expect(output).not.toContain(CANARY);
  });

  it.skipIf(noSignals)("RN21: SIGTERM ends it by itself, exit 0, within a platform's 10 seconds", async () => {
    const { code, output } = await start({}, async (url) => {
      expect((await fetch(`${url}/health`)).status).toBe(200);
    }, "SIGTERM");
    expect(output).toContain("fairlead-agent-server: stopped");
    expect(code).toBe(0);
  });

  it.skipIf(noSignals)("RN21: SIGTERM waits for the events under way: one whose first delivery failed still arrives", async () => {
    const receiver = await startFakeHttp(() => "webhook", (_request, next) => next());
    try {
      receiver.script({ status: 500, body: {} }, { status: 200, body: {} });
      const { code } = await start({ ...PORTABLE, HOST_WEBHOOK_URL: `${receiver.url}/hooks` }, async (baseUrl, db) => {
        const [teamId, agentId] = [randomUUID(), randomUUID()];
        await db.query("INSERT INTO directory.teams (id, name, created_at) VALUES ($1, 'Ops', now())", [teamId]);
        // No model profile: its run ends at once, which is announced.
        await db.query("INSERT INTO directory.agents (id, team_id, name, created_at, updated_at) VALUES ($1, $2, 'Clerk', now(), now())", [agentId, teamId]);
        await db.query("INSERT INTO agent_server.agents (id, team_id, kind, limits, created_at, updated_at, version) VALUES ($1, $2, 'agent', '{}', now(), now(), 1)", [agentId, teamId]);
        const answer = await fetch(`${baseUrl}/triggers`, {
          method: "POST",
          headers: { Authorization: `Bearer ${PORTABLE["HOST_TOKEN"]}`, "Content-Type": "application/json" },
          body: JSON.stringify({ teamId, agentId, event: "task.assigned", reference: "t-1" }),
        });
        expect(answer.status).toBeLessThan(300);
        await vi.waitFor(() => expect(receiver.requests).toHaveLength(1), { timeout: 10_000 });
      }, "SIGTERM");
      expect(code).toBe(0);
      expect(receiver.requests.map((r) => r.body.type)).toEqual(["run.ended", "run.ended"]);
    } finally {
      await receiver.close();
    }
  });

  it("starts with no host at all (requirement 0004: a host is optional)", async () => {
    const { output } = await start({ ...PORTABLE, ...NO_HOST, ...NO_MEMORY });
    expect(output).toContain("fairlead-agent-server listening on port");
    expect(output).toContain("host tools none; host triggers none; host agent caller none; host webhook none");
    expect(output).toContain("host source check none");
    expect(output, "ME1: without a memory service").toContain("memory none");
  });

  it.each([
    ["KMS_KEY", "LOCAL_KEY"],
    ["HOST_MCP_AUDIENCE", "HOST_MCP_TOKEN"],
    ["HOST_WEBHOOK_AUDIENCE", "HOST_WEBHOOK_SECRET"],
    ["HOST_ISSUER", "HOST_TOKEN"],
    ["HOST_SOURCE_CHECK_AUDIENCE", "HOST_SOURCE_CHECK_TOKEN"],
    ["HOST_SUBJECTS_AUDIENCE", "HOST_SUBJECTS_TOKEN"],
    ["MEMORY_AUDIENCE", "MEMORY_TOKEN"],
  ])("negative (HK6): %s and %s both set stops the start (one way, never a silent pick)", async (google, portable) => {
    const { code, output } = await start({ [portable]: PORTABLE[portable] });
    expect(code).toBe(1);
    expect(output).toContain(`either ${google} or ${portable}`);
    expect(output).not.toContain(CANARY);
    expect(output).not.toContain(PORTABLE["LOCAL_KEY"]);
  });

  it.each([
    ["HOST_MCP_TOKEN", "HOST_MCP_URL"],
    ["HOST_WEBHOOK_SECRET", "HOST_WEBHOOK_URL"],
    ["HOST_SUBJECT", "HOST_ISSUER"],
    ["HOST_AGENT_CALLER_SUBJECT", "HOST_ISSUER"],
    ["HOST_AGENT_CALLER_TOKEN", "HOST_TOKEN"],
    ["HOST_SOURCE_CHECK_TOKEN", "HOST_SOURCE_CHECK_URL"],
    ["HOST_SUBJECTS_TOKEN", "HOST_SUBJECTS_URL"],
    ["MEMORY_TOKEN", "MEMORY_URL"],
  ])("negative (HK6): %s without %s stops the start", async (given, needed) => {
    const { code, output } = await start({ ...PORTABLE, ...NO_HOST, ...NO_MEMORY, [given]: PORTABLE[given] ?? "host@example.test" });
    expect(code).toBe(1);
    expect(output).toContain(needed);
    expect(output).not.toContain(CANARY);
  });

  it("IM3: INSTANCE_MODEL_KEYS names the installation's keys, read at the start and never echoed", async () => {
    const keys = { INSTANCE_MODEL_KEYS: JSON.stringify([{ name: "anthropic-eu", env: "INSTANCE_KEY_ANTHROPIC" }]), INSTANCE_KEY_ANTHROPIC: `sk-${CANARY}` };
    const { output } = await start({ ...PORTABLE, ...keys });
    expect(output).toContain("fairlead-agent-server listening on port");
    expect(output).toContain("instance model keys: anthropic-eu");
    expect(output).not.toContain(CANARY);
    expect((await start(PORTABLE)).output).toContain("instance model keys: none");
  }, 20_000);

  it.each([
    ["not JSON", { INSTANCE_MODEL_KEYS: `{${CANARY}` }, "INSTANCE_MODEL_KEYS must be"],
    ["a bad name", { INSTANCE_MODEL_KEYS: JSON.stringify([{ name: "Has Space", env: "INSTANCE_KEY_A" }]), INSTANCE_KEY_A: `sk-${CANARY}` }, "INSTANCE_MODEL_KEYS must be"],
    ["a name twice", { INSTANCE_MODEL_KEYS: JSON.stringify([{ name: "a", env: "INSTANCE_KEY_A" }, { name: "a", env: "INSTANCE_KEY_A" }]), INSTANCE_KEY_A: `sk-${CANARY}` }, "INSTANCE_MODEL_KEYS must be"],
    ["an unset variable", { INSTANCE_MODEL_KEYS: JSON.stringify([{ name: "a", env: "INSTANCE_KEY_MISSING" }]) }, "INSTANCE_KEY_MISSING is required"],
    ["a bad identity", { INSTANCE_IDENTITY: "aws" }, "INSTANCE_IDENTITY must be google"],
  ])("negative (IM3): %s stops the start, naming the variable and never a value", async (_case, env, message) => {
    const { code, output } = await start({ ...PORTABLE, ...env });
    expect(code).toBe(1);
    expect(output).toContain(message);
    expect(output).not.toContain(CANARY);
  });

  it("LP1: COORDINATOR_LOOP_HOURS sets the coordinator's loop window, 24 hours unless set (requirement 0005)", async () => {
    expect((await start(PORTABLE)).output).toContain("coordinator loop window 24 hours");
    expect((await start({ ...PORTABLE, COORDINATOR_LOOP_HOURS: "6" })).output).toContain("coordinator loop window 6 hours");
  }, 20_000);

  it("OA10: HOST_AGENT_CALLER_TOKEN (with HOST_TOKEN) names who may act for the host's agents; never echoed (requirement 0005)", async () => {
    const token = `caller-${CANARY}-0123456789abcdef`;
    const { output } = await start({ ...PORTABLE, HOST_AGENT_CALLER_TOKEN: token });
    expect(output).toContain("host agent caller by a bearer token");
    expect(output).not.toContain(CANARY);
    expect((await start(PORTABLE)).output).toContain("host agent caller none");
  }, 20_000);

  it("HM1: HOST_MANAGES lists what the host manages (ADR 0010); unset, nothing (requirement 0002)", async () => {
    expect((await start({ ...PORTABLE, HOST_MANAGES: "agents, sessions,coordinator,directory,connections" })).output).toContain("the host manages agents, sessions, coordinator, directory, connections");
    expect((await start(PORTABLE)).output).toContain("the host manages nothing");
  }, 20_000);

  it.each([
    ["an unknown kind", { ...PORTABLE, HOST_MANAGES: `agents,${CANARY}` }, "HOST_MANAGES must list kinds of agents, sessions, coordinator, directory, connections"],
    ["an empty entry", { ...PORTABLE, HOST_MANAGES: "agents,,sessions" }, "HOST_MANAGES must list kinds of"],
    ["no host credential", { ...PORTABLE, ...NO_HOST, HOST_MANAGES: "agents" }, "HOST_MANAGES needs the host's credential (HOST_TOKEN or HOST_ISSUER)"],
  ])("negative (HM1): HOST_MANAGES with %s stops the start, its value never echoed", async (_case, env, message) => {
    const { code, output } = await start(env);
    expect(code).toBe(1);
    expect(output).toContain(message);
    expect(output).not.toContain(CANARY);
    expect(output).not.toContain("listening");
  });

  it("OA5: COORDINATOR_PARKED_HOURS sets how long a hand-over parked with an agent of the host waits, 72 hours unless set (requirement 0005)", async () => {
    expect((await start(PORTABLE)).output).toContain("a hand-over parked with an agent of the host waits 72 hours");
    expect((await start({ ...PORTABLE, COORDINATOR_PARKED_HOURS: "48" })).output).toContain("a hand-over parked with an agent of the host waits 48 hours");
  }, 20_000);

  it.each([["0"], ["721"], ["1.5"], ["a day"]])("negative (OA5): COORDINATOR_PARKED_HOURS %s stops the start", async (value) => {
    const { code, output } = await start({ ...PORTABLE, COORDINATOR_PARKED_HOURS: value });
    expect(code).toBe(1);
    expect(output).toContain("COORDINATOR_PARKED_HOURS must be a whole number of hours from 1 to 720");
    expect(output).not.toContain("listening");
  });

  it.each([["0"], ["721"], ["1.5"], ["a day"]])("negative (LP1): COORDINATOR_LOOP_HOURS %s stops the start", async (value) => {
    const { code, output } = await start({ ...PORTABLE, COORDINATOR_LOOP_HOURS: value });
    expect(code).toBe(1);
    expect(output).toContain("COORDINATOR_LOOP_HOURS must be a whole number of hours from 1 to 720");
    expect(output).not.toContain("listening");
  });

  it("DL4: ACCOUNT_DELETION_* name the sign-in service's identity at POST /users/deleted; one of the three alone stops the start", async () => {
    const deletion = { ACCOUNT_DELETION_ISSUER: "https://accounts.example.test", ACCOUNT_DELETION_AUDIENCE: "https://agents.example.test/users/deleted", ACCOUNT_DELETION_SUBJECT: "sign-in@example.test" };
    expect((await start({ ...PORTABLE, ...deletion })).output).toContain("deleted accounts told by tokens of https://accounts.example.test");
    expect((await start({ ...PORTABLE })).output).toContain("deleted accounts not taken");
    const { code, output } = await start({ ...PORTABLE, ACCOUNT_DELETION_SUBJECT: deletion.ACCOUNT_DELETION_SUBJECT });
    expect(code).toBe(1);
    expect(output).toContain("ACCOUNT_DELETION_ISSUER, ACCOUNT_DELETION_AUDIENCE and ACCOUNT_DELETION_SUBJECT");
    expect((await start({ ...PORTABLE, ...deletion, ACCOUNT_DELETION_ISSUER: `http://accounts.example.test/${CANARY}` })).output).not.toContain(CANARY);
  }, 30_000);

  it.each([
    ["LOCAL_KEY", randomBytes(16).toString("base64")],
    ["LOCAL_KEY", `not base64 ${CANARY}`],
    ["HOST_MCP_TOKEN", "short"],
    ["HOST_MCP_TOKEN", `with space ${CANARY}`],
    ["HOST_TOKEN", "short"],
    ["HOST_SOURCE_CHECK_TOKEN", "short"],
    ["HOST_SUBJECTS_TOKEN", "short"],
    ["MEMORY_TOKEN", "short"],
    ["HOST_WEBHOOK_SECRET", `whsec_short${CANARY.slice(0, 4)}`],
    ["HOST_WEBHOOK_SECRET", randomBytes(32).toString("base64")],
  ])("negative (HK3): a malformed %s stops the start, its value never echoed", async (name, value) => {
    const { code, output } = await start({ ...PORTABLE, [name]: value });
    expect(code).toBe(1);
    expect(output).toContain(name);
    expect(output).not.toContain(value);
    expect(output).not.toContain("listening");
  });

  const missing = ["OIDC_ISSUER", "OIDC_AUDIENCE", "DATABASE_URL", "KMS_KEY", "PUBLIC_URL", "HOST_MCP_AUDIENCE", "HOST_AUDIENCE", "HOST_SUBJECT"];
  it.each(missing)("negative (HK3): %s missing stops the start", async (name) => {
    const { code, output } = await start({ [name]: undefined });
    expect(code).toBe(1);
    expect(output).toContain(name);
    expect(output).not.toContain("listening");
  });

  it.each([
    ["DATABASE_URL", `mysql://u:pw-${CANARY}@h/db`],
    ["KMS_KEY", `teams-${CANARY}`],
    ["KMS_ENDPOINT", `http://kms.example.test/${CANARY}`],
    ["PUBLIC_URL", `http://agents.example.test/${CANARY}`],
    ["HOST_MCP_URL", `http://host.example.test/mcp?${CANARY}`],
    ["HOST_MCP_AUDIENCE", `not a url ${CANARY}`],
    ["HOST_ISSUER", `http://accounts.example.test/${CANARY}`],
    ["HOST_WEBHOOK_URL", `http://host.example.test/${CANARY}`],
    ["HOST_SOURCE_CHECK_URL", `http://host.example.test/${CANARY}`],
    ["HOST_SOURCE_CHECK_AUDIENCE", `not a url ${CANARY}`],
    ["HOST_SUBJECTS_URL", `http://host.example.test/${CANARY}`],
    ["HOST_SUBJECTS_AUDIENCE", `not a url ${CANARY}`],
    ["MEMORY_URL", `http://memory.example.test/${CANARY}`],
    ["MEMORY_AUDIENCE", `not a url ${CANARY}`],
    ["OIDC_ISSUER", `http://id.example.test/${CANARY}`],
    ["OIDC_AUDIENCE", `two words ${CANARY}`],
    ["OIDC_ROLES_CLAIM", `no spaces ${CANARY}`],
    ["OIDC_ADMIN_ROLE", `no spaces ${CANARY}`],
    ["TEAM_CREATION", `everyone-${CANARY}`],
    ["PORT", "70000"],
  ])("negative (HK3): a malformed %s stops the start, its value never echoed", async (name, value) => {
    const { code, output } = await start({ [name]: value });
    expect(code).toBe(1);
    expect(output).toContain(name);
    expect(output).not.toContain(CANARY);
    expect(output).not.toContain("listening");
  });

  it("HK13: CORS_ORIGINS names the origins whose browsers may call; another origin gets no CORS header", async () => {
    const answers: Record<string, string | null> = {};
    const { output } = await start({ ...PORTABLE, CORS_ORIGINS: "https://ui.example.test, http://localhost:5173" }, async (baseUrl) => {
      for (const origin of ["https://ui.example.test", "http://localhost:5173", "https://evil.example.test"]) {
        const answer = await fetch(`${baseUrl}/me`, { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "GET" } });
        answers[origin] = answer.headers.get("access-control-allow-origin");
      }
    });
    expect(output).toContain("browsers from 2 origins");
    expect(answers).toEqual({ "https://ui.example.test": "https://ui.example.test", "http://localhost:5173": "http://localhost:5173", "https://evil.example.test": null });
  });

  it.each([
    `http://ui.example.test/${CANARY}`,
    `http://ui-${CANARY}.example.test`,
    `https://ui.example.test/${CANARY}`,
    `https://ui.example.test/`,
    `https://ui.example.test?${CANARY}`,
    `https://ui.example.test,,https://${CANARY}.example.test`,
    `garbage-${CANARY}`,
    `*`,
  ])("negative (HK13): a malformed CORS_ORIGINS (%s) stops the start, its value never echoed", async (value) => {
    const { code, output } = await start({ ...PORTABLE, CORS_ORIGINS: value });
    expect(code).toBe(1);
    expect(output).toContain("CORS_ORIGINS");
    expect(output).not.toContain(CANARY);
    expect(output).not.toContain("listening");
  });

  it("negative (HK3): a database that cannot be reached stops the start, its URL never echoed", async () => {
    const { code, output } = await run({ ...PORTABLE, DATABASE_URL: `postgres://agents:pw-${CANARY}@127.0.0.1:1/agents` });
    expect(code).toBe(1);
    expect(output).toContain("could not be migrated");
    expect(output).not.toContain(CANARY);
  });

  describe("a lost database connection (HK16)", () => {
    /** A trigger for an agent nobody knows: 404, once the database was asked in a transaction. */
    const trigger = async (baseUrl: string, teamId: string, agentId: string = randomUUID()) =>
      (await fetch(`${baseUrl}/triggers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${PORTABLE["HOST_TOKEN"]}`, "Content-Type": "application/json" },
        body: JSON.stringify({ teamId, agentId, event: "task.assigned", reference: "t-1" }),
      })).status;
    const team = async (db: PGlite) => {
      const teamId = randomUUID();
      await db.query("INSERT INTO directory.teams (id, name, created_at) VALUES ($1, 'Ops', now())", [teamId]);
      return teamId;
    };
    /** Waits until nothing was asked for a moment: the scheduler uses the connection, too. */
    const idle = async (db: PGlite) => {
      const asked = vi.spyOn(db, "execProtocolRaw");
      for (let before = -1; before !== asked.mock.calls.length; ) {
        before = asked.mock.calls.length;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      asked.mockRestore();
    };

    it.each([
      ["closed without a word", undefined, "fairlead-agent-server: idle database connection lost"],
      ["ended with an error, as at a shutdown", "57P01", "fairlead-agent-server: idle database connection lost (57P01)"],
    ])("negative: an idle connection %s → one line, of the error its code alone; the server stays up and the next call gets a new connection", { timeout: 20_000 }, async (_how, code, line) => {
      const { output } = await start(PORTABLE, async (baseUrl, db, server, output) => {
        const teamId = await team(db);
        expect(await trigger(baseUrl, teamId)).toBe(404);
        await idle(db);
        // The database's own error message, as PostgreSQL ends a connection.
        server.dropConnections(code === undefined ? undefined : (await db.execProtocolRaw(protocol.serialize.query(`DO $$ BEGIN RAISE EXCEPTION 'terminating ${CANARY}' USING ERRCODE = '${code}', DETAIL = '${CANARY}'; END $$`))));
        await vi.waitFor(() => expect(output()).toContain("database connection lost"), 5_000);
        expect(await trigger(baseUrl, teamId)).toBe(404);
      });
      expect(output.split("\n").filter((one) => /connection lost|error/i.test(one))).toEqual([line]);
      expect(output).not.toContain(CANARY);
    });

    it("negative: a connection lost inside a transaction → that call alone fails, the next one gets a new connection", { timeout: 20_000 }, async () => {
      const { output } = await start(PORTABLE, async (baseUrl, db, server) => {
        const [teamId, agentId] = [await team(db), randomUUID()];
        const ask = db.execProtocolRaw.bind(db);
        let lost = false;
        vi.spyOn(db, "execProtocolRaw").mockImplementation(async (message, options) => {
          if (lost || !Buffer.from(message).includes(agentId)) return ask(message, options);
          // The call's statement on the agent, inside its transaction, which ends with its session.
          lost = true;
          server.dropConnections();
          return ask(protocol.serialize.query("ROLLBACK"));
        });
        expect(await trigger(baseUrl, teamId, agentId)).toBe(500);
        expect(await trigger(baseUrl, teamId, agentId)).toBe(404);
        expect(lost).toBe(true);
      });
      expect(output).not.toContain(CANARY);
    });
  });
});
