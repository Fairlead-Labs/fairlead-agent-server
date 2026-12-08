import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inTeam } from "../../src/db/sql-database.js";
import { createApiApp } from "../../src/server/api.js";
import { createDirectoryApp } from "../../src/server/directory-api.js";
import { createOidcVerifier } from "../../src/server/oidc.js";
import { hostTokenSender } from "../../src/server/senders.js";
import { DEFAULT_SESSION_SETTINGS } from "../../src/session-settings.js";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../src/testing/index.js";
import { HAND_OVER } from "../../src/index.js";
import { call, HOST_TOKEN, startWorld, type World } from "../support/world.js";

/**
 * The coordinator through the API (requirement 0005, CO1, CO4, LP2): a
 * space's admins switch it on with one of the space's profiles, set its
 * run cap and switch it off; every member reads its setting; records are
 * read, never edited, by the admins in full and by a member only where
 * every session of the origin is theirs to read. A real loopback OIDC
 * issuer and PGlite.
 */

const AUDIENCE = "https://agents.example.test";
let w: World;
let issuer: FakeOidcIssuer;
let app: Hono;

beforeAll(async () => {
  w = await startWorld();
  issuer = await startFakeOidcIssuer();
  const verify = createOidcVerifier({ issuer: issuer.url, audience: AUDIENCE, rolesClaim: "groups", adminRole: "agent-server-admin" });
  app = new Hono();
  app.route(
    "/",
    createApiApp({
      directory: w.directory,
      verify,
      store: w.store,
      agents: w.agents,
      connections: w.connections,
      sealer: w.sealer,
      work: w.work,
      coordination: w.coordination,
      sessionSettings: w.sessionSettings,
      senders: hostTokenSender(HOST_TOKEN),
      publicUrl: "http://127.0.0.1:9",
      now: () => w.at,
    }),
  );
  app.route("/", createDirectoryApp({ directory: w.directory, verify, teamCreation: "users" }));
});
afterAll(async () => {
  await issuer.close();
  await w.close();
});

interface Person {
  token: string;
  id: string;
}
async function request(who: Person | string | undefined, method: string, path: string, body?: unknown) {
  const token = typeof who === "string" ? who : who?.token;
  const response = await app.request(path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text || undefined };
}
async function person(): Promise<Person> {
  const token = issuer.token({ sub: randomUUID(), aud: AUDIENCE, email: `${randomUUID()}@example.test`, email_verified: true, groups: [] });
  return { token, id: (await request(token, "GET", "/me")).body.user.id };
}
async function team() {
  const [admin, member, outsider] = [await person(), await person(), await person()];
  const teamId = (await request(admin, "POST", "/teams", { name: "Finance" })).body.id as string;
  expect((await request(admin, "POST", `/teams/${teamId}/members`, { userId: member.id, role: "member" })).status).toBe(204);
  const profileId = (await request(admin, "POST", `/teams/${teamId}/profiles`, { name: "Claude", provider: "claude-api", model: "claude-sonnet-5-5", apiKey: w.anthropic.apiKey })).body.id as string;
  const agentId = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk", profileId })).body.id as string;
  return { teamId, admin, member, outsider, profileId, agentId };
}

describe("the coordinator's setting (requirement 0005)", () => {
  it("CO1: off by default; the space's admins switch it on with one of its profiles, set the run cap and switch it off; every member reads it", async () => {
    const { teamId, admin, member, outsider, profileId } = await team();
    expect(await request(member, "GET", `/teams/${teamId}/coordinator`)).toEqual({ status: 200, body: { enabled: false, profileId: null, runsPerMonth: 300, runsThisMonth: 0, agentId: null, version: 0 } });
    const on = await request(admin, "PUT", `/teams/${teamId}/coordinator`, { enabled: true, profileId, runsPerMonth: 50 });
    expect(on).toMatchObject({ status: 200, body: { enabled: true, profileId, runsPerMonth: 50, runsThisMonth: 0, agentId: expect.any(String), version: 1 } });
    expect((await request(admin, "PUT", `/teams/${teamId}/coordinator`, { enabled: false })).body).toMatchObject({ enabled: false, profileId, runsPerMonth: 50, agentId: on.body.agentId, version: 2 });
    expect((await request(member, "GET", `/teams/${teamId}/coordinator`)).body).toMatchObject({ enabled: false, profileId, agentId: on.body.agentId });
    expect((await request(outsider, "GET", `/teams/${teamId}/coordinator`)).status).toBe(404);

    // A personal space's user is its admin.
    const space = (await request(member, "POST", "/me/personal-space")).body.id as string;
    const own = (await request(member, "POST", `/teams/${space}/profiles`, { name: "Mine", provider: "claude-api", model: "claude-sonnet-5-5", apiKey: w.anthropic.apiKey })).body.id as string;
    expect((await request(member, "PUT", `/teams/${space}/coordinator`, { enabled: true, profileId: own })).body).toMatchObject({ enabled: true, profileId: own });
  });

  it("negative (CO1, LP2): a member 403; another space's profile 400; on without a profile 400; a cap below 1, above 10,000 or not an integer 400; a second coordinator in a space impossible", async () => {
    const a = await team();
    const b = await team();
    const put = (body: unknown, who: Person = a.admin) => request(who, "PUT", `/teams/${a.teamId}/coordinator`, body);
    expect(await put({ enabled: true, profileId: a.profileId }, a.member)).toMatchObject({ status: 403, body: { error: "Team admin required" } });
    expect((await put({ enabled: true, profileId: b.profileId })).status).toBe(400);
    expect((await put({ enabled: true })).status).toBe(400);
    for (const runsPerMonth of [0, 10_001, 1.5, "5", null]) expect((await put({ runsPerMonth })).status, String(runsPerMonth)).toBe(400);
    expect((await put({ enabled: "yes" })).status).toBe(400);
    expect((await put({ colour: "red" })).status).toBe(400);
    expect((await request(a.outsider, "PUT", `/teams/${a.teamId}/coordinator`, { enabled: false })).status).toBe(404);
    expect((await request(a.member, "GET", `/teams/${a.teamId}/coordinator`)).body).toMatchObject({ enabled: false, agentId: null });

    expect((await put({ enabled: true, profileId: a.profileId })).status).toBe(200);
    expect((await put({ runsPerMonth: 10_000 })).body).toMatchObject({ runsPerMonth: 10_000 });
    expect((await put({ runsPerMonth: 1 })).body).toMatchObject({ runsPerMonth: 1 });
    const kinds = await inTeam(w.db, a.teamId, (tx) => tx.query("SELECT count(*)::int AS n FROM agents WHERE kind = 'coordinator'"));
    expect(kinds.rows).toEqual([{ n: 1 }]);
    await expect(
      inTeam(w.db, a.teamId, (tx) =>
        tx.query(
          `INSERT INTO agents (id, team_id, name, kind, limits, created_at, updated_at, version) VALUES ($1, $2, 'Second', 'coordinator', '{}', now(), now(), 1)`,
          [randomUUID(), a.teamId],
        ),
      ),
    ).rejects.toThrow(/unique|duplicate/);
  });

  it("the coordinator is no agent: left out of the list unless asked, and neither read, changed, paused, granted, removed nor given work as one", async () => {
    const { teamId, admin, profileId, agentId } = await team();
    const coordinatorId = (await request(admin, "PUT", `/teams/${teamId}/coordinator`, { enabled: true, profileId })).body.agentId as string;
    expect((await request(admin, "GET", `/teams/${teamId}/agents`)).body.agents.map((a: { id: string }) => a.id)).toEqual([agentId]);
    const all = (await request(admin, "GET", `/teams/${teamId}/agents?include=coordinator`)).body.agents;
    expect(all.map((a: { id: string; kind: string }) => [a.id, a.kind])).toEqual([
      [coordinatorId, "coordinator"],
      [agentId, "agent"],
    ]);
    const path = `/teams/${teamId}/agents/${coordinatorId}`;
    expect((await request(admin, "GET", path)).status).toBe(404);
    expect((await request(admin, "PATCH", path, { version: 1, name: "Boss" })).status).toBe(404);
    expect((await request(admin, "POST", `${path}/pause`)).status).toBe(404);
    expect((await request(admin, "DELETE", path)).status).toBe(404);
    expect((await request(admin, "POST", `${path}/sessions`, { message: "Do this" })).status).toBe(404);
    const connectionId = (await request(admin, "POST", `/teams/${teamId}/connections`, { name: "ledger", url: "https://ledger.example.test/mcp", auth: "key" })).body.id as string;
    expect((await request(admin, "PUT", `${path}/credentials/${connectionId}`, { key: "secret-key" })).status).toBe(404);
    expect(await w.connections.forTeam(teamId).listCredentials(coordinatorId)).toEqual([]);
    const trigger = await app.request("/triggers", {
      method: "POST",
      headers: { Authorization: `Bearer ${HOST_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ teamId, agentId: coordinatorId, event: "task.assigned", reference: "r1" }),
    });
    expect(trigger.status).toBe(404);
    expect(await w.store.forTeam(teamId).listSessions({ agentId: coordinatorId })).toEqual([]);
  });

  it("CO1: the first setting makes the coordinator in one write; two first settings at once are both answered and make one", async () => {
    const { teamId, admin, profileId } = await team();
    const all = await Promise.allSettled([w.coordination.configure(teamId, { enabled: true, profileId }), w.coordination.configure(teamId, { runsPerMonth: 40 })]);
    expect(all.map((r) => (r.status === "rejected" ? String(r.reason) : r.status))).toEqual(["fulfilled", "fulfilled"]);
    const count = async (sql: string) => (await inTeam(w.db, teamId, (tx) => tx.query<{ n: number }>(sql))).rows[0]!.n;
    expect(await count("SELECT count(*)::int AS n FROM agents WHERE kind = 'coordinator'")).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM coordinators")).toBe(1);
    expect((await request(admin, "GET", `/teams/${teamId}/coordinator`)).body).toMatchObject({ enabled: true, profileId, runsPerMonth: 40 });
  });

  it("the coordinator's profile: deleted while the coordinator is off, which is left without one; refused naming the coordinator while it is on", async () => {
    const { teamId, admin, profileId } = await team();
    const own = (await request(admin, "POST", `/teams/${teamId}/profiles`, { name: "Coordination", provider: "claude-api", model: "claude-sonnet-5-5", apiKey: w.anthropic.apiKey })).body.id as string;
    expect((await request(admin, "PUT", `/teams/${teamId}/coordinator`, { enabled: true, profileId: own })).status).toBe(200);
    expect(await request(admin, "DELETE", `/teams/${teamId}/profiles/${own}`)).toEqual({ status: 409, body: { error: "The coordinator uses this profile: switch it off first" } });
    expect(await w.agents.forTeam(teamId).findProfile(own)).toBeDefined();

    // Negative: off, on a profile an agent uses too: refused for the agent, and the coordinator keeps it.
    await request(admin, "PUT", `/teams/${teamId}/coordinator`, { enabled: false, profileId });
    expect(await request(admin, "DELETE", `/teams/${teamId}/profiles/${profileId}`)).toEqual({ status: 409, body: { error: "An agent uses this profile" } });
    expect((await request(admin, "GET", `/teams/${teamId}/coordinator`)).body).toMatchObject({ enabled: false, profileId });

    await request(admin, "PUT", `/teams/${teamId}/coordinator`, { profileId: own });
    expect((await request(admin, "DELETE", `/teams/${teamId}/profiles/${own}`)).status).toBe(204);
    expect((await request(admin, "GET", `/teams/${teamId}/coordinator`)).body).toMatchObject({ enabled: false, profileId: null });
    expect((await request(admin, "PUT", `/teams/${teamId}/coordinator`, { enabled: true })).status, "on without a profile").toBe(400);
  });
});

describe("records (requirement 0005)", () => {
  it("CO4: admins read every record, a member those whose sessions they may read (`personalSessions: owner` included); a session's read names its record; nobody edits one; another space's records 404", async () => {
    const { teamId, admin, member, profileId, agentId } = await team();
    await request(admin, "PUT", `/teams/${teamId}/coordinator`, { enabled: true, profileId });
    const personalId = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Mine", personal: true, profileId })).body.id as string;
    const shared = await w.work.receive({ teamId, agentId, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "{}", origin: "mail:shared" });
    await w.work.receive({ teamId, agentId, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "{}", origin: "mail:private" });
    await w.work.receive({ teamId, agentId: personalId, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "{}", origin: "mail:private" });
    const records = w.coordination.store.forTeam(teamId);
    const open = await records.recordFor("mail:shared", w.at.toISOString());
    const hidden = await records.recordFor("mail:private", w.at.toISOString());
    await records.writeRecord(open.id, await w.sealer.seal(teamId, "record", JSON.stringify({ items: [{ what: "Book invoice 7", agentId, sessionId: shared.sessionId, status: "open" }], decisions: [], waiting: [], sent: [] })), w.at.toISOString());

    const ids = async (who: Person) => (await request(who, "GET", `/teams/${teamId}/coordinator/records`)).body.records.map((r: { id: string }) => r.id).sort();
    expect(await ids(admin)).toEqual([open.id, hidden.id].sort());
    expect(await ids(member), "while every session is the team's to read").toEqual([open.id, hidden.id].sort());
    const read = await request(member, "GET", `/teams/${teamId}/coordinator/records/${open.id}`);
    expect(read).toMatchObject({ status: 200, body: { id: open.id, origin: "mail:shared", state: "open", items: [{ what: "Book invoice 7", status: "open", sessionId: shared.sessionId, sessionStatus: "queued" }], handOvers: [] } });
    expect((await request(member, "GET", `/teams/${teamId}/sessions/${shared.sessionId}`)).body).toMatchObject({ origin: "mail:shared", recordId: open.id });

    await w.sessionSettings.setInstallation({ personalSessions: { default: "owner", teamOverride: false } });
    expect(await ids(member)).toEqual([open.id]);
    expect((await request(member, "GET", `/teams/${teamId}/coordinator/records/${hidden.id}`)).status).toBe(404);
    expect(await ids(admin)).toEqual([open.id, hidden.id].sort());
    await w.sessionSettings.setInstallation(DEFAULT_SESSION_SETTINGS);

    // Negative: no route edits a record; another space's record is not found.
    for (const method of ["PUT", "PATCH", "DELETE"]) expect((await request(admin, method, `/teams/${teamId}/coordinator/records/${open.id}`, method === "DELETE" ? undefined : { items: [] })).status, method).toBe(404);
    expect((await request(admin, "POST", `/teams/${teamId}/coordinator/records`, { origin: "x" })).status).toBe(404);
    const other = await team();
    expect((await request(other.admin, "GET", `/teams/${other.teamId}/coordinator/records/${open.id}`)).status).toBe(404);
    expect((await request(other.admin, "GET", `/teams/${other.teamId}/coordinator/records`)).body.records).toEqual([]);
    expect((await request(other.admin, "GET", `/teams/${teamId}/coordinator/records`)).status).toBe(404);
  });
});

describe("the coordinator's sessions (requirement 0005, CO5)", () => {
  it("negative (CO5): the coordinator's sessions and runs are in no session or run route, for a member or an admin: 404 as for an unknown id, never listed or counted", async () => {
    for (const { id } of await w.directory.allTeams())
      for (const run of await w.store.forTeam(id).listRuns({ states: ["queued", "working", "input_required", "auth_required"] })) await w.work.stopRun(id, run.id);
    const { teamId, admin, member, profileId, agentId } = await team();
    const coordinatorId = (await request(admin, "PUT", `/teams/${teamId}/coordinator`, { enabled: true, profileId })).body.agentId as string;
    const clerk = await w.work.receive({ teamId, agentId, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "{}" });
    w.anthropic.reset();
    w.anthropic.script(call(HAND_OVER, { need: "Book invoice 7", why: "No ledger grant" }));
    await w.tick();
    const [session] = await w.store.forTeam(teamId).listSessions({ agentId: coordinatorId });
    const [run] = await w.store.forTeam(teamId).listRuns({ agentId: coordinatorId });
    expect(session).toBeDefined();
    expect(run).toMatchObject({ state: "queued" });

    const sessionPath = `/teams/${teamId}/sessions/${session!.id}`;
    for (const who of [admin, member]) {
      const routes: [string, string, unknown?][] = [
        ["GET", sessionPath],
        ["GET", `${sessionPath}/history`],
        ["POST", `${sessionPath}/messages`, { message: "Hello" }],
        ["PATCH", sessionPath, { version: session!.version, ownerUserIds: [who.id] }],
        ["POST", `${sessionPath}/close`],
        ["POST", `/teams/${teamId}/runs/${run!.id}/stop`],
      ];
      for (const [method, path, body] of routes)
        expect(await request(who, method, path, body), `${method} ${path}`).toEqual({ status: 404, body: { error: path.includes("/runs/") ? "Run not found" : "Session not found" } });
      for (const query of ["", "?state=all", `?agentId=${coordinatorId}`, "?assignee=none", "?status=queued"]) {
        const page = (await request(who, "GET", `/teams/${teamId}/sessions${query}`)).body;
        expect(page.sessions.map((s: { agentId: string }) => s.agentId), query).not.toContain(coordinatorId);
        expect(page.counts.open, query).toBe(1);
      }
      expect((await request(who, "GET", `/teams/${teamId}/sessions?agentId=${coordinatorId}&state=all`)).body.total).toBe(0);
      expect((await request(who, "GET", `/teams/${teamId}/sessions/${clerk.sessionId}`)).status, "an agent's own session is read").toBe(200);
    }
    // Nothing changed: its session open, its run queued, the hand-over open; switching it off is the way to stop it.
    expect(await w.store.forTeam(teamId).findSession(session!.id)).toMatchObject({ state: "open" });
    expect(await w.store.forTeam(teamId).findRun(run!.id)).toMatchObject({ state: "queued" });
    expect((await w.coordination.store.forTeam(teamId).listHandOvers())[0]).toMatchObject({ outcome: null });
    await request(admin, "PUT", `/teams/${teamId}/coordinator`, { enabled: false });
    expect(await w.store.forTeam(teamId).findRun(run!.id)).toMatchObject({ state: "cancelled" });
    expect((await w.coordination.store.forTeam(teamId).listHandOvers())[0]).toMatchObject({ outcome: "declined" });
  });
});
