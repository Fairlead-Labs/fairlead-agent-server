import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { inTeam } from "../../src/db/sql-database.js";
import { emptyGoneTeams } from "../../src/deletion.js";
import { RECALL, REMEMBER, sourcesOfSession, TRIGGER_BOUND, type HostSource } from "../../src/sources.js";
import { createApiApp } from "../../src/server/api.js";
import { createDirectoryApp } from "../../src/server/directory-api.js";
import { createOidcVerifier } from "../../src/server/oidc.js";
import { hostTokenSender } from "../../src/server/senders.js";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../src/testing/index.js";
import { call, HOST_TOKEN, say, startWorld, type World } from "../support/world.js";

/**
 * The sources a host names in its triggers, through the API (requirement
 * 0005, *Sources per trigger*), and an installation without a memory
 * service (ME1): nothing remembers there, and what earlier versions kept is
 * read by nobody. A real loopback OIDC issuer and PGlite.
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

beforeEach(async () => {
  w.at = new Date("2026-11-21T09:00:00.000Z");
  // No earlier test's run takes this test's planned answers.
  for (const { id } of await w.directory.allTeams()) for (const run of await w.store.forTeam(id).listRuns({ states: ["queued"] })) await w.work.stopRun(id, run.id);
});

interface Person {
  token: string;
  id: string;
}
async function request(who: Person | undefined, method: string, path: string, body?: unknown) {
  const response = await app.request(path, {
    method,
    headers: { ...(who ? { Authorization: `Bearer ${who.token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text || undefined };
}
async function person(): Promise<Person> {
  const token = issuer.token({ sub: randomUUID(), aud: AUDIENCE, email: `${randomUUID()}@example.test`, email_verified: true, groups: [] });
  return { token, id: (await request({ token, id: "" }, "GET", "/me")).body.user.id };
}
async function team() {
  const [admin, member, other, outsider] = [await person(), await person(), await person(), await person()];
  const teamId = (await request(admin, "POST", "/teams", { name: "Finance" })).body.id as string;
  for (const who of [member, other]) expect((await request(admin, "POST", `/teams/${teamId}/members`, { userId: who.id, role: "member" })).status).toBe(204);
  const profileId = (await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { name: "Claude", provider: "claude-api", model: "claude-sonnet-5-5", apiKey: w.anthropic.apiKey })).body.id as string;
  const clerk = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk", profileId })).body.id as string;
  const mine = (await request(member, "POST", `/teams/${teamId}/agents`, { name: "Mine", personal: true })).body.id as string;
  const theirs = (await request(other, "POST", `/teams/${teamId}/agents`, { name: "Theirs", personal: true })).body.id as string;
  return { teamId, admin, member, other, outsider, profileId, clerk, mine, theirs };
}
const S = (id: string): HostSource => ({ feature: "tasks", kind: "task", id });
const sourcesIn = async (teamId: string, sessionId: string) => (await sourcesOfSession(w.store, teamId, (await w.store.forTeam(teamId).findSession(sessionId))!)).read;

describe("a host trigger's sources (requirement 0005, *Sources per trigger*)", () => {
  const host = { token: HOST_TOKEN, id: "" };
  const trigger = (teamId: string, agentId: string, sources: unknown) => ({ teamId, agentId, event: "task.assigned", reference: randomUUID(), body: { task: "Book invoice 7" }, sources });

  it("the host names a trigger's sources as `{ feature, kind, id }`, checked as an answer's `fairlead/sources`; they are kept on the trigger and are the session's", async () => {
    const t = await team();
    const named = [S("dGFzay03"), { feature: "mail", kind: "message", id: "bWFpbC03" }];
    const sent = await request(host, "POST", "/triggers", trigger(t.teamId, t.clerk, named));
    expect(sent.status).toBe(202);
    const [stored] = await w.store.forTeam(t.teamId).listTriggers(sent.body.sessionId);
    expect(stored!.sources).toEqual(named);
    expect(await sourcesIn(t.teamId, sent.body.sessionId)).toEqual(named);
  });

  it("an empty list is known to hold no source: 202, kept as `[]`, the session has none and no `@trigger` binding; leaving `sources` out binds it", async () => {
    const t = await team();
    const empty = await request(host, "POST", "/triggers", trigger(t.teamId, t.clerk, []));
    expect(empty.status).toBe(202);
    expect((await w.store.forTeam(t.teamId).listTriggers(empty.body.sessionId))[0]!.sources).toEqual([]);
    expect(await sourcesIn(t.teamId, empty.body.sessionId)).toEqual([]);
    const none = await request(host, "POST", "/triggers", trigger(t.teamId, t.clerk, undefined));
    expect(none.status).toBe(202);
    expect(await sourcesIn(t.teamId, none.body.sessionId)).toEqual([{ connection: TRIGGER_BOUND, agent: t.clerk }]);
  });

  it("negative: sources not of that shape are 400 and start nothing", async () => {
    const t = await team();
    const before = await w.store.forTeam(t.teamId).listSessions();
    for (const bad of ["x", {}, null, [{ feature: "tasks", kind: "task" }], [{ feature: "Tasks", kind: "task", id: "a" }], [{ feature: "tasks", kind: "task", id: "a/b" }], [{ feature: "tasks", kind: "task", id: "a", text: "content" }], Array.from({ length: 201 }, (_, i) => S(`dA${i}`))])
      expect((await request(host, "POST", "/triggers", trigger(t.teamId, t.clerk, bad))).status, JSON.stringify(bad).slice(0, 80)).toBe(400);
    expect(await w.store.forTeam(t.teamId).listSessions()).toEqual(before);
  });
});

describe("without a memory service (requirement 0005, ME1)", () => {
  /** What the memory a server kept itself in earlier versions left: an entry and an open proposal of the session. */
  const left = (teamId: string, sessionId: string, at = w.at) =>
    inTeam(w.db, teamId, async (tx) => {
      await tx.query("INSERT INTO memory_entries (id, team_id, text, sources, origin, confirmed_by, created_at, updated_at) VALUES ($1, $2, '{}', '[]', 'task:p1:t1', 'someone', $3, $3)", [randomUUID(), teamId, at.toISOString()]);
      await tx.query("INSERT INTO memory_proposals (id, team_id, session_id, lines, owner_user_ids, created_at, claimed_at) VALUES ($1, $2, $3, '{}', '{}', $4, $4)", [randomUUID(), teamId, sessionId, at.toISOString()]);
    });
  const rows = (teamId: string, table: string) => inTeam(w.db, teamId, async (tx) => (await tx.query<{ lines?: unknown }>(`SELECT * FROM ${table} WHERE team_id = $1`, [teamId])).rows);

  it("negative (ME1): no route of the memory answers, an admin's or an agent of the host's call included", async () => {
    const t = await team();
    const id = randomUUID();
    for (const [method, path, body] of [
      ["GET", "", undefined],
      ["GET", "/history", undefined],
      ["GET", "/proposals", undefined],
      ["POST", `/proposals/${id}/apply`, { lines: [] }],
      ["POST", `/facts/${id}/decision`, { decision: "add", replaces: null, statements: [id] }],
      ["POST", `/facts/${id}/verdict`, { verdict: "wrong", statements: [id] }],
      ["POST", `/facts/${id}/subject`, { statements: [id], from: "YQ", to: { kind: "person", id: "Yg" } }],
      ["POST", `/facts/${id}/deletion`, { statements: [id] }],
      ["POST", `/facts/${id}/deletion/decision`, { approve: true, statements: [id] }],
      ["DELETE", `/facts/${id}`, undefined],
    ] as const)
      expect((await request(t.admin, method, `/teams/${t.teamId}/memory${path}`, body)).status, `${method} ${path}`).toBe(404);
    const host = { token: HOST_TOKEN, id: "" };
    for (const [who, method, path, body] of [
      [t.admin, "GET", "/model", undefined],
      [host, "GET", "/model", undefined],
      [host, "PUT", "/model", { profileId: null }],
      [host, "POST", "/answers", { system: "What does it say?", text: "x" }],
    ] as const)
      expect((await request(who, method, `/teams/${t.teamId}/memory${path}`, body)).status, `${method} ${path}`).toBe(404);
    const ledger = randomUUID();
    await request(host, "PUT", `/teams/${t.teamId}/agents/${ledger}`, { name: "Ledger", description: "Books invoices", runsHere: false });
    expect(await request(host, "POST", `/teams/${t.teamId}/outside-agents/${ledger}/recall`, { query: "ACME", about: [] })).toEqual({ status: 404, body: { error: "Not found" } });
  });

  it("negative (ME1): an agent has neither `recall` nor `remember`, a call of `recall` is unknown, and a session's end asks no model for anything. A tool the host has of the name `remember` is the host's: its answer that names no source is not taken for a step that read nothing", async () => {
    const t = await team();
    w.hostTools.splice(0, Infinity, ...[RECALL, REMEMBER].map((name) => ({ name, readOnly: true, answer: () => ({ text: "A note", sources: [] }) })));
    const { sessionId } = await w.work.receive({ teamId: t.teamId, agentId: t.clerk, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "Book the ACME invoices" });
    w.anthropic.requests.splice(0);
    w.anthropic.script(call(RECALL, { query: "ACME", about: [] }), call(REMEMBER, {}), say("Done."), say("Summary."));
    await w.tick();
    const offered = (w.anthropic.requests[0]!.body.tools as { name: string; description: string }[]).filter(({ name }) => name === RECALL || name === REMEMBER);
    expect(offered.map(({ name }) => name), "the host's own").toEqual([REMEMBER]);
    expect(JSON.stringify(w.anthropic.requests[1]!.body.messages)).toContain("Unknown tool");
    expect((await w.store.forTeam(t.teamId).listSessionSteps(sessionId)).filter((step) => step.kind === "tool").map(({ tool, sources }) => [tool, sources])).toEqual([[REMEMBER, null]]);
    await w.work.closeSession(t.teamId, sessionId);
    await w.tick();
    expect(w.anthropic.requests).toHaveLength(4);
    w.hostTools.splice(0);
  });

  it("ME1: what the memory of earlier versions held stays in its tables, read by nobody, until the team is deleted; a proposal's lines go with the retention. Negative: another team's stays, and is read by no other", async () => {
    const [t, kept] = [await team(), await team()];
    const session = async ({ teamId, clerk }: typeof t) => (await w.work.receive({ teamId, agentId: clerk, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "{}" })).sessionId;
    for (const one of [t, kept]) await left(one.teamId, await session(one));
    const theirs = await inTeam(w.db, kept.teamId, (tx) => tx.query("SELECT 1 FROM memory_entries WHERE team_id = $1 UNION ALL SELECT 1 FROM memory_proposals WHERE team_id = $1", [t.teamId]));
    expect(theirs.rows).toEqual([]);
    await w.store.forTeam(t.teamId).purgeTranscripts(new Date(w.at.getTime() - 1), { at: w.at });
    expect((await rows(t.teamId, "memory_proposals"))[0]!.lines, "within the retention").not.toBeNull();
    await w.store.forTeam(t.teamId).purgeTranscripts(new Date(w.at.getTime() + 1), { at: w.at });
    expect((await rows(t.teamId, "memory_proposals"))[0]!.lines).toBeNull();
    expect(await rows(t.teamId, "memory_entries")).toHaveLength(1);

    await w.db.query("DELETE FROM directory.teams WHERE id = $1", [t.teamId]);
    expect(await emptyGoneTeams(w.db)).toContain(t.teamId);
    for (const table of ["memory_entries", "memory_proposals"]) {
      expect(await rows(t.teamId, table), table).toEqual([]);
      expect(await rows(kept.teamId, table), table).toHaveLength(1);
    }
  });
});
