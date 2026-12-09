import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Agent } from "../../src/agents.js";
import { inTeam } from "../../src/db/sql-database.js";
import type { HostSource, Source } from "../../src/memory.js";
import { createApiApp } from "../../src/server/api.js";
import { createOidcVerifier } from "../../src/server/oidc.js";
import { hostTokenSender } from "../../src/server/senders.js";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../src/testing/index.js";
import { HOST_TOKEN, startWorld, type World } from "../support/world.js";

/**
 * Agents a host names (requirement 0004, *Agents a host names*; ADR 0009)
 * and agents of the host through the host's routes (requirement 0005, OA1,
 * OA3–OA6): the host names every agent of a team in the shared directory,
 * those this server runs and those it does not; the latter, live, with no
 * owner, are agents of the host, derived (OA1). The host lists and takes or
 * declines what the coordinator parked with them, and recalls as them; the
 * delivered need passes the in-hand rule against that agent, and recall
 * leaves out what it may not read, both judged by the host's source check
 * (a fake over loopback HTTP). Only the host's credential names agents.
 */

const AUDIENCE = "https://agents.example.test";
const NEED = "Book invoice 7 in the ledger";
let w: World;
let issuer: FakeOidcIssuer;
let app: Hono;

beforeAll(async () => {
  w = await startWorld({ memory: true });
  issuer = await startFakeOidcIssuer();
  app = new Hono();
  app.route(
    "/",
    createApiApp({
      directory: w.directory,
      verify: createOidcVerifier({ issuer: issuer.url, audience: AUDIENCE, rolesClaim: "groups", adminRole: "agent-server-admin" }),
      store: w.store,
      agents: w.agents,
      connections: w.connections,
      sealer: w.sealer,
      work: w.work,
      coordination: w.coordination,
      memory: w.memory,
      sessionSettings: w.sessionSettings,
      senders: hostTokenSender(HOST_TOKEN),
      agentCallers: hostTokenSender(AGENT_CALLER_TOKEN),
      publicUrl: "http://127.0.0.1:9",
      now: () => w.at,
    }),
  );
});
afterAll(async () => {
  await issuer.close();
  await w.close();
});

const allowed = new Set<string>();
beforeEach(() => {
  allowed.clear();
  w.sourceCheck.mode = "ok";
  w.sourceCheck.readable = (_team, agentId, source) => allowed.has(`${agentId}:${source.id}`);
  w.at = new Date("2026-11-21T09:00:00.000Z");
});

const HOST = `Bearer ${HOST_TOKEN}`;
const AGENT_CALLER_TOKEN = "the-hosts-agent-calls-token-0123456789";
const AGENT_CALLER = `Bearer ${AGENT_CALLER_TOKEN}`;
async function request(authorization: string | undefined, method: string, path: string, body?: unknown) {
  const response = await app.request(path, {
    method,
    headers: { ...(authorization ? { Authorization: authorization } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text || undefined };
}
const S = (id: string): HostSource => ({ feature: "tasks", kind: "task", id });

/** A team with its coordinator on, its agent Clerk, and Ledger, an agent of the host the host named. */
async function team() {
  const { teamId, admin, member, agent: clerk } = await w.team({ name: "Clerk" });
  await w.coordination.configure(teamId, { enabled: true, profileId: clerk.profileId! });
  const ledger = randomUUID();
  expect(await request(HOST, "PUT", `/teams/${teamId}/agents/${ledger}`, { name: "Ledger", description: "Books invoices", runsHere: false })).toEqual({
    status: 201,
    body: { id: ledger, name: "Ledger", description: "Books invoices", ownerUserId: null, runsHere: false },
  });
  return { teamId, admin, member, clerk, ledger, named: `/teams/${teamId}/agents/${ledger}`, base: `/teams/${teamId}/outside-agents/${ledger}` };
}
/** The host names an agent of the host in `teamId`. */
const nameOutside = (teamId: string, id: string, name: string) => request(HOST, "PUT", `/teams/${teamId}/agents/${id}`, { name, runsHere: false });

/** A person signed in at the issuer, a member of `teamId` with `role` (none: in no team). */
async function person(teamId?: string, role: "admin" | "member" = "member") {
  const subject = randomUUID();
  const email = `${subject}@example.test`;
  const token = `Bearer ${issuer.token({ sub: subject, aud: AUDIENCE, email, email_verified: true, groups: [] })}`;
  const { id } = await w.directory.signIn({ issuer: issuer.url, subject, email });
  if (teamId) await w.directory.addMember(teamId, id, role);
  return { token, id };
}

/** Clerk's session (its trigger naming `sources`, or none; its owners `owners`, or the team) hands over; the coordinator parks it with `outsideId`; the handing run waits. */
async function parked(teamId: string, clerk: Agent, outsideId: string, sources?: Source[], reference = "invoice-7", owners?: string[]) {
  const { sessionId } = await w.work.receive({ teamId, agentId: clerk.id, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "{}", ...(sources ? { sources } : {}), ...(owners ? { ownerUserIds: owners } : {}) });
  const runs = w.store.forTeam(teamId);
  const run = (await runs.listRuns({ sessionId }))[0]!;
  const handed = (await w.coordination.handOver(teamId, { run, session: (await runs.findSession(sessionId))!, agent: clerk }, { need: NEED, why: "No ledger grant", references: [{ connection: "host", id: reference }] })) as { wait: string };
  await runs.updateRun(run.id, run.version, { state: "input_required", waitingOn: { kind: "coordinator", callId: "toolu_1", handOverId: handed.wait } });
  expect((await w.coordination.call(teamId, "delegate", { handOverId: handed.wait, agentId: outsideId })).text).toContain("parked");
  return { sessionId, runId: run.id, handOverId: handed.wait };
}

describe("the host names its agents (requirement 0004, *Agents a host names*; requirement 0005, OA1)", () => {
  it("HN1, OA1: the host names, renames and removes an agent of the host; the coordinator's roster lists it with `host` alone while it is live; a removed one is never named again", async () => {
    const t = await team();
    expect(await w.coordination.roster(t.teamId)).toContainEqual({ id: t.ledger, name: "Ledger", description: "Books invoices", connections: ["host"], outside: true });
    expect(await request(HOST, "PUT", t.named, { name: "Ledger", description: "Books invoices", runsHere: false }), "the same again").toEqual({
      status: 200,
      body: { id: t.ledger, name: "Ledger", description: "Books invoices", ownerUserId: null, runsHere: false },
    });
    expect((await request(HOST, "PUT", t.named, { name: "Books", runsHere: false })).body).toEqual({ id: t.ledger, name: "Books", description: "", ownerUserId: null, runsHere: false });
    expect((await w.coordination.roster(t.teamId)).filter((a) => a.id === t.ledger).map((a) => a.name)).toEqual(["Books"]);
    expect(await w.agents.forTeam(t.teamId).findAgent(t.ledger), "no agent here").toBeUndefined();
    expect((await request(HOST, "DELETE", t.named)).status).toBe(204);
    expect((await request(HOST, "DELETE", t.named)).status, "again").toBe(204);
    expect((await request(HOST, "DELETE", `/teams/${t.teamId}/agents/${randomUUID()}`)).status, "an unknown id").toBe(204);
    expect((await w.coordination.roster(t.teamId)).map((a) => a.id)).not.toContain(t.ledger);
    expect((await request(HOST, "GET", `${t.base}/hand-overs`)).status).toBe(404);
    expect(await w.directory.agents(t.teamId, { id: t.ledger }), "listed no more").toEqual([]);
    expect(await w.directory.agents(t.teamId, { id: t.ledger, removed: true })).toEqual([expect.objectContaining({ name: "Books", removedAt: "2026-11-21T09:00:00.000Z" })]);
    expect(await request(HOST, "PUT", t.named, { name: "Ledger", runsHere: false }), "removed is final").toEqual({ status: 409, body: { error: "Agent removed" } });
  });

  it("HN2: an agent this server runs, named by the host, gets its agent here in the same write (a team agent, or a personal one of a member); people see it; its owner and where it runs are fixed; removed, its sessions close", async () => {
    const t = await team();
    const admin = await person(t.teamId, "admin");
    const owner = await person(t.teamId);
    const [clerk2, helper] = [randomUUID(), randomUUID()];
    expect(await request(HOST, "PUT", `/teams/${t.teamId}/agents/${clerk2}`, { name: "Booker", description: "Books", runsHere: true })).toEqual({
      status: 201,
      body: { id: clerk2, name: "Booker", description: "Books", ownerUserId: null, runsHere: true },
    });
    expect(await request(HOST, "PUT", `/teams/${t.teamId}/agents/${helper}`, { name: "Helper", ownerUserId: owner.id, runsHere: true })).toMatchObject({ status: 201, body: { ownerUserId: owner.id, runsHere: true } });
    expect(await w.agents.forTeam(t.teamId).findAgent(clerk2)).toMatchObject({ id: clerk2, name: "Booker", description: "Books", ownerUserId: null, profileId: null, removedAt: null });
    expect(await w.agents.forTeam(t.teamId).findAgent(helper)).toMatchObject({ name: "Helper", ownerUserId: owner.id });
    const listed = (await request(admin.token, "GET", `/teams/${t.teamId}/agents`)).body.agents as { id: string; name: string }[];
    expect(listed.map((a) => a.id)).toEqual(expect.arrayContaining([clerk2, helper]));
    expect(await w.coordination.outsideAgent(t.teamId, clerk2), "an agent here is no agent of the host").toBeUndefined();
    expect(await w.coordination.outsideAgent(t.teamId, helper)).toBeUndefined();
    expect((await request(HOST, "PUT", `/teams/${t.teamId}/agents/${clerk2}`, { name: "Booker 2", description: "Books", runsHere: true })).status).toBe(200);
    expect(await w.agents.forTeam(t.teamId).findAgent(clerk2)).toMatchObject({ name: "Booker 2" });

    // Negative: the owner and where it runs are fixed once made.
    expect(await request(HOST, "PUT", `/teams/${t.teamId}/agents/${helper}`, { name: "Helper", ownerUserId: admin.id, runsHere: true })).toEqual({ status: 409, body: { error: "Owner fixed" } });
    expect(await request(HOST, "PUT", `/teams/${t.teamId}/agents/${helper}`, { name: "Helper", runsHere: true })).toEqual({ status: 409, body: { error: "Owner fixed" } });
    expect(await request(HOST, "PUT", `/teams/${t.teamId}/agents/${clerk2}`, { name: "Booker", ownerUserId: owner.id, runsHere: true })).toEqual({ status: 409, body: { error: "Owner fixed" } });
    expect(await request(HOST, "PUT", `/teams/${t.teamId}/agents/${clerk2}`, { name: "Booker", runsHere: false })).toEqual({ status: 409, body: { error: "Where it runs is fixed" } });
    expect(await request(HOST, "PUT", t.named, { name: "Ledger", runsHere: true })).toEqual({ status: 409, body: { error: "Where it runs is fixed" } });
    expect(await request(HOST, "PUT", `/teams/${t.teamId}/agents/${t.clerk.id}`, { name: "Clerk", runsHere: false }), "an agent people made here").toEqual({ status: 409, body: { error: "Where it runs is fixed" } });
    expect(await w.agents.forTeam(t.teamId).findAgent(helper)).toMatchObject({ ownerUserId: owner.id });
    expect(await w.agents.forTeam(t.teamId).findAgent(t.ledger)).toBeUndefined();

    const { sessionId } = await w.work.receive({ teamId: t.teamId, agentId: t.clerk.id, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "{}" });
    expect((await request(HOST, "DELETE", `/teams/${t.teamId}/agents/${t.clerk.id}`)).status).toBe(204);
    expect(await w.store.forTeam(t.teamId).findSession(sessionId)).toMatchObject({ state: "closed", closeReason: "agent-removed" });
    expect(await w.agents.forTeam(t.teamId).findAgent(t.clerk.id)).toMatchObject({ removedAt: "2026-11-21T09:00:00.000Z", profileId: null });
    expect((await request(admin.token, "GET", `/teams/${t.teamId}/agents`)).body.agents.map((a: { id: string }) => a.id)).not.toContain(t.clerk.id);
  });

  it("HN3: people's create, rename and remove write the directory too: the host sees their agents there, named and removed", async () => {
    const t = await team();
    const admin = await person(t.teamId, "admin");
    const made = await request(admin.token, "POST", `/teams/${t.teamId}/agents`, { name: "Made", description: "By a person" });
    expect(made.status).toBe(201);
    const id = made.body.id as string;
    expect(await w.directory.agents(t.teamId, { id })).toEqual([expect.objectContaining({ name: "Made", description: "By a person", ownerUserId: null, removedAt: null })]);
    expect((await request(admin.token, "PATCH", `/teams/${t.teamId}/agents/${id}`, { version: made.body.version, name: "Renamed" })).status).toBe(200);
    expect(await w.directory.agents(t.teamId, { id })).toEqual([expect.objectContaining({ name: "Renamed" })]);
    expect((await request(admin.token, "DELETE", `/teams/${t.teamId}/agents/${id}`)).status).toBe(204);
    expect(await w.directory.agents(t.teamId, { id, removed: true })).toEqual([expect.objectContaining({ removedAt: "2026-11-21T09:00:00.000Z" })]);
    expect(await w.directory.agents(t.teamId, { id })).toEqual([]);
    expect(await request(HOST, "PUT", `/teams/${t.teamId}/agents/${id}`, { name: "Renamed", runsHere: true })).toEqual({ status: 409, body: { error: "Agent removed" } });
  });

  it("negative (HN4): no credential, a wrong one, a person's token or the agent caller 401 at PUT (a non-host DELETE is a person's, refused there); a malformed body or id 400; an owner who is not a member 400; another team's id, the coordinator's or a removed one 409; an unknown team 404", async () => {
    const t = await team();
    const id = randomUUID();
    const admin = await person(t.teamId, "admin");
    const person1 = issuer.token({ sub: randomUUID(), aud: AUDIENCE, email: `${randomUUID()}@example.test`, email_verified: true, groups: ["agent-server-admin"] });
    for (const authorization of [undefined, "Bearer wrong-token-of-the-agent-server", `Bearer ${person1}`, admin.token, AGENT_CALLER]) {
      expect(await request(authorization, "PUT", `/teams/${t.teamId}/agents/${id}`, { name: "Ledger", runsHere: false }), authorization).toEqual({ status: 401, body: { error: "Invalid credential" } });
      expect((await request(authorization, "PUT", t.named, { name: "Renamed", runsHere: false })).status).toBe(401);
    }
    for (const authorization of [undefined, "Bearer wrong-token-of-the-agent-server", AGENT_CALLER]) expect((await request(authorization, "DELETE", t.named)).status, authorization).toBe(401);
    expect(await request(admin.token, "DELETE", t.named), "a person removes no agent of the host").toEqual({ status: 404, body: { error: "Agent not found" } });
    expect(await w.directory.agents(t.teamId, { id: t.ledger })).toEqual([expect.objectContaining({ name: "Ledger", removedAt: null })]);
    expect(await w.directory.agents(t.teamId, { id })).toEqual([]);

    const longest = "𝄞".repeat(100);
    for (const bad of [
      {},
      { runsHere: false },
      { name: "", runsHere: false },
      { name: "   ", runsHere: false },
      { name: "𝄞".repeat(101), runsHere: false },
      { name: "Ledger", description: "x".repeat(1001), runsHere: false },
      { name: "Ledger", runsHere: false, extra: 1 },
      { name: 7, runsHere: false },
      { name: "Ledger" },
      { name: "Ledger", runsHere: "yes" },
      { name: "Ledger", runsHere: false, ownerUserId: 7 },
      { name: "Ledger", runsHere: false, description: null },
    ])
      expect((await request(HOST, "PUT", `/teams/${t.teamId}/agents/${id}`, bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await request(HOST, "PUT", `/teams/${t.teamId}/agents/not-a-uuid`, { name: "Ledger", runsHere: false })).status).toBe(400);
    expect(await w.directory.agents(t.teamId, { id })).toEqual([]);
    expect((await request(HOST, "PUT", `/teams/${t.teamId}/agents/${id}`, { name: longest, runsHere: false })).status, "100 code points").toBe(201);

    const outsider = await person();
    const elsewhere = await person((await team()).teamId);
    for (const owner of [randomUUID(), outsider.id, elsewhere.id, "not-a-uuid"])
      expect(await request(HOST, "PUT", `/teams/${t.teamId}/agents/${randomUUID()}`, { name: "Helper", ownerUserId: owner, runsHere: true }), owner).toEqual({ status: 400, body: { error: "Owner not a member" } });

    const other = await team();
    expect(await request(HOST, "PUT", `/teams/${other.teamId}/agents/${t.ledger}`, { name: "Theirs", runsHere: false }), "another team's id").toEqual({ status: 409, body: { error: "Id taken" } });
    expect(await request(HOST, "PUT", `/teams/${other.teamId}/agents/${t.clerk.id}`, { name: "Theirs", runsHere: true })).toEqual({ status: 409, body: { error: "Id taken" } });
    expect((await request(HOST, "DELETE", `/teams/${other.teamId}/agents/${t.ledger}`)).status, "another team's id: nothing to remove there").toBe(204);
    expect(await w.directory.agents(t.teamId, { id: t.ledger })).toEqual([expect.objectContaining({ name: "Ledger", removedAt: null })]);
    const coordinator = (await w.coordination.view(t.teamId)).agentId!;
    expect(await request(HOST, "PUT", `/teams/${t.teamId}/agents/${coordinator}`, { name: "Mine", runsHere: true })).toEqual({ status: 409, body: { error: "Agent is the coordinator" } });
    expect(await request(HOST, "DELETE", `/teams/${t.teamId}/agents/${coordinator}`)).toEqual({ status: 409, body: { error: "Agent is the coordinator" } });
    expect(await w.coordination.view(t.teamId)).toMatchObject({ enabled: true, agentId: coordinator });

    expect((await request(HOST, "PUT", `/teams/${randomUUID()}/agents/${randomUUID()}`, { name: "Ledger", runsHere: false })).status).toBe(404);
    expect((await request(HOST, "DELETE", `/teams/${randomUUID()}/agents/${randomUUID()}`)).status).toBe(404);
  });

  it("OA1: another team's agent of the host is unknown, and so is a hosted agent", async () => {
    const t = await team();
    expect((await request(HOST, "GET", `/teams/${t.teamId}/outside-agents/${t.clerk.id}/hand-overs`)).status, "a hosted agent has no such routes").toBe(404);
    const other = await team();
    expect((await request(HOST, "GET", `/teams/${other.teamId}/outside-agents/${t.ledger}/hand-overs`)).status).toBe(404);
    expect((await request(HOST, "POST", `/teams/${other.teamId}/outside-agents/${t.ledger}/recall`, { query: "invoices" })).status).toBe(404);
    expect((await w.coordination.roster(other.teamId)).map((a) => a.id)).not.toContain(t.ledger);
    for (const authorization of [undefined, "Bearer wrong-token-of-the-agent-server", `Bearer ${issuer.token({ sub: randomUUID(), aud: AUDIENCE, email: "x@example.test", email_verified: true, groups: [] })}`]) {
      expect((await request(authorization, "GET", `${t.base}/hand-overs`)).status).toBe(401);
      expect((await request(authorization, "POST", `${t.base}/hand-overs/${randomUUID()}/take`)).status).toBe(401);
      expect((await request(authorization, "POST", `${t.base}/hand-overs/${randomUUID()}/decline`)).status).toBe(401);
      expect((await request(authorization, "POST", `${t.base}/recall`, { query: "invoices" })).status).toBe(401);
    }
  });
});

describe("the host's agent caller (requirement 0005, OA10)", () => {
  it("OA10: the agent caller lists, takes and declines an agent's parked hand-overs and recalls as it", async () => {
    const t = await team();
    const first = await parked(t.teamId, t.clerk, t.ledger, undefined, "invoice-1");
    const second = await parked(t.teamId, t.clerk, t.ledger, undefined, "invoice-2");
    expect((await request(AGENT_CALLER, "GET", `${t.base}/hand-overs`)).body.handOvers.map((h: { id: string }) => h.id).sort()).toEqual([first.handOverId, second.handOverId].sort());
    expect((await request(AGENT_CALLER, "POST", `${t.base}/hand-overs/${first.handOverId}/take`)).status).toBe(200);
    expect((await request(AGENT_CALLER, "POST", `${t.base}/hand-overs/${second.handOverId}/decline`)).status).toBe(204);
    expect(await request(AGENT_CALLER, "POST", `${t.base}/recall`, { query: "invoices" })).toEqual({ status: 200, body: { entries: [] } });
  });

  it("negative (OA10): the agent caller names, renames or removes no agent and sends no trigger", async () => {
    const t = await team();
    expect((await request(AGENT_CALLER, "PUT", `/teams/${t.teamId}/agents/${randomUUID()}`, { name: "Ledger", runsHere: false })).status).toBe(401);
    expect((await request(AGENT_CALLER, "PUT", t.named, { name: "Books", runsHere: false })).status).toBe(401);
    expect((await request(AGENT_CALLER, "DELETE", t.named)).status).toBe(401);
    expect((await request(AGENT_CALLER, "DELETE", `/teams/${t.teamId}/agents/${t.clerk.id}`)).status).toBe(401);
    expect(await w.agents.forTeam(t.teamId).findAgent(t.clerk.id)).toMatchObject({ removedAt: null });
    expect((await w.coordination.roster(t.teamId)).filter((a) => a.id === t.ledger).map((a) => a.name)).toEqual(["Ledger"]);
    expect((await request(AGENT_CALLER, "POST", "/triggers", { teamId: t.teamId, agentId: t.clerk.id, event: "task.assigned", reference: randomUUID(), body: "{}" })).status).toBe(401);
  });
});

describe("parked hand-overs through the host (requirement 0005, OA3–OA5)", () => {
  it("OA3: the host lists the agent's waiting hand-overs and takes one once: `started` by it, the handing run resumed. Negative: another agent's, a taken or unknown one, another team's, past its wait: 404", async () => {
    const t = await team();
    const p = await parked(t.teamId, t.clerk, t.ledger, [S("dGFzaw")]);
    allowed.add(`${t.ledger}:dGFzaw`);
    const listed = await request(HOST, "GET", `${t.base}/hand-overs`);
    const delivery = { id: p.handOverId, need: NEED, inHand: false, references: [{ connection: "host", id: "invoice-7" }], origin: p.sessionId, createdAt: "2026-11-21T09:00:00.000Z", until: "2026-11-24T09:00:00.000Z" };
    expect(listed).toEqual({ status: 200, body: { handOvers: [delivery] } });
    const other = await team();
    const otherAgent = randomUUID();
    expect((await nameOutside(t.teamId, otherAgent, "Other")).status).toBe(201);
    expect((await request(HOST, "GET", `/teams/${t.teamId}/outside-agents/${otherAgent}/hand-overs`)).body).toEqual({ handOvers: [] });
    expect((await request(HOST, "POST", `/teams/${t.teamId}/outside-agents/${otherAgent}/hand-overs/${p.handOverId}/take`)).status).toBe(404);
    expect((await request(HOST, "POST", `/teams/${other.teamId}/outside-agents/${other.ledger}/hand-overs/${p.handOverId}/take`)).status).toBe(404);
    expect((await request(HOST, "POST", `${t.base}/hand-overs/${randomUUID()}/take`)).status).toBe(404);
    expect((await request(HOST, "POST", `${t.base}/hand-overs/not-an-id/take`)).status).toBe(404);

    expect(await request(HOST, "POST", `${t.base}/hand-overs/${p.handOverId}/take`)).toEqual({ status: 200, body: delivery });
    expect((await request(HOST, "POST", `${t.base}/hand-overs/${p.handOverId}/take`)).status, "taken once").toBe(404);
    expect((await request(HOST, "POST", `${t.base}/hand-overs/${p.handOverId}/decline`)).status).toBe(404);
    expect((await request(HOST, "GET", `${t.base}/hand-overs`)).body).toEqual({ handOvers: [] });
    expect(await w.coordination.store.forTeam(t.teamId).findHandOver(p.handOverId)).toMatchObject({ outcome: "started", toAgentId: t.ledger, toSessionId: null });
    expect(await w.store.forTeam(t.teamId).findRun(p.runId)).toMatchObject({ state: "queued" });

    const late = await parked(t.teamId, t.clerk, t.ledger, [S("dGFzaw")], "invoice-8");
    w.advance(72 * 3_600_000);
    expect((await request(HOST, "GET", `${t.base}/hand-overs`)).body).toEqual({ handOvers: [] });
    expect((await request(HOST, "POST", `${t.base}/hand-overs/${late.handOverId}/take`)).status, "past its wait").toBe(404);
  });

  it("OA5: the host declines one for its agent: it goes back to the coordinator, woken with why, and is listed no more. Negative: declined twice, or by another agent: 404", async () => {
    const t = await team();
    const p = await parked(t.teamId, t.clerk, t.ledger, []);
    const stranger = randomUUID();
    expect((await nameOutside(t.teamId, stranger, "Stranger")).status).toBe(201);
    expect((await request(HOST, "POST", `/teams/${t.teamId}/outside-agents/${stranger}/hand-overs/${p.handOverId}/decline`)).status).toBe(404);
    expect(await request(HOST, "POST", `${t.base}/hand-overs/${p.handOverId}/decline`)).toEqual({ status: 204, body: undefined });
    expect((await request(HOST, "POST", `${t.base}/hand-overs/${p.handOverId}/decline`)).status).toBe(404);
    expect((await request(HOST, "GET", `${t.base}/hand-overs`)).body).toEqual({ handOvers: [] });
    expect(await w.coordination.store.forTeam(t.teamId).findHandOver(p.handOverId)).toMatchObject({ outcome: null, parkedAgentId: null, notTakenBy: [t.ledger] });
    const coordinator = (await w.coordination.view(t.teamId)).agentId!;
    const [session] = await w.store.forTeam(t.teamId).listSessions({ agentId: coordinator, state: "open" });
    const back = (await w.store.forTeam(t.teamId).listTriggers(session!.id)).at(-1)!;
    expect(back.reference).toMatch(new RegExp(`^hand-over:${p.handOverId}:back:`));
    expect(await w.sealer.open(t.teamId, "trigger", back.body!)).toContain("came back: Ledger declined it");
  });

  it("OA4: the delivered need passes the in-hand rule against the agent of the host: passed when the check confirms every host source the handing session read, or it read none", async () => {
    const t = await team();
    allowed.add(`${t.ledger}:cmVhZA`);
    const read = await parked(t.teamId, t.clerk, t.ledger, [S("cmVhZA")]);
    const nothing = await parked(t.teamId, t.clerk, t.ledger, []);
    const listed = (await request(HOST, "GET", `${t.base}/hand-overs`)).body.handOvers as { id: string; need: string; inHand: boolean }[];
    expect(Object.fromEntries(listed.map((d) => [d.id, [d.need, d.inHand]]))).toEqual({
      [read.handOverId]: [NEED, false],
      [nothing.handOverId]: [NEED, false],
    });
    expect(w.sourceCheck.calls.some((c) => c.body.agentId === t.ledger && c.body.teamId === t.teamId), "asked as that agent").toBe(true);
  });

  it("negative (OA4): a host source the check does not confirm for the agent (a failed check included), a trigger that named none, a team connection's step or another agent's binding: the need is withheld, `in hand` with the session's id, the references kept", async () => {
    const t = await team();
    allowed.add(`${t.clerk.id}:aGlkZGVu`);
    const denied = await parked(t.teamId, t.clerk, t.ledger, [S("aGlkZGVu")]);
    const unnamed = await parked(t.teamId, t.clerk, t.ledger);
    const connection = await parked(t.teamId, t.clerk, t.ledger, []);
    await w.store.forTeam(t.teamId).insertStep({ id: randomUUID(), runId: connection.runId, n: 1, kind: "tool", at: w.at.toISOString(), tool: "github__read_issue", toolCallId: "toolu_9", inputTokens: 0, outputTokens: 0, sources: [{ connection: randomUUID(), agent: t.clerk.id }] });
    const inHand = (sessionId: string) => `in hand: session ${sessionId} has this; its content is not passed on, since your agent does not hold every connection that session used`;
    const listed = (await request(HOST, "GET", `${t.base}/hand-overs`)).body.handOvers as { id: string; need: string; inHand: boolean; references: unknown }[];
    expect(Object.fromEntries(listed.map((d) => [d.id, [d.need, d.inHand]]))).toEqual({
      [denied.handOverId]: [inHand(denied.sessionId), true],
      [unnamed.handOverId]: [inHand(unnamed.sessionId), true],
      [connection.handOverId]: [inHand(connection.sessionId), true],
    });
    for (const d of listed) expect(d.references).toEqual([{ connection: "host", id: "invoice-7" }]);
    expect(JSON.stringify(listed)).not.toContain(NEED);

    allowed.add(`${t.ledger}:aGlkZGVu`);
    w.sourceCheck.mode = "fail";
    const taken = await request(HOST, "POST", `${t.base}/hand-overs/${denied.handOverId}/take`);
    expect(taken).toMatchObject({ status: 200, body: { need: inHand(denied.sessionId), inHand: true } });
  });
});

describe("recall as an agent of the host (requirement 0005, OA6)", () => {
  async function remember(teamId: string, text: string, sources: Source[]) {
    const id = randomUUID();
    const sealed = await w.sealer.seal(teamId, "memory", text);
    await inTeam(w.db, teamId, (tx) =>
      tx.query("INSERT INTO memory_entries (id, team_id, text, sources, origin, confirmed_by, created_at, updated_at) VALUES ($1, $2, $3, $4, 'task:p1:t1', 'someone', $5, $5)", [id, teamId, JSON.stringify(sealed), JSON.stringify(sources), w.at.toISOString()]),
    );
    return id;
  }

  it("OA6: recall answers the entries whose every source the agent may read, with their sources and origin: host sources the check confirms for it, and entries with none", async () => {
    const t = await team();
    allowed.add(`${t.ledger}:b2s`);
    const confirmed = await remember(t.teamId, "Invoices from ACME go to ledger 4", [S("b2s")]);
    const told = await remember(t.teamId, "Invoices are booked on Fridays", []);
    const recalled = await request(HOST, "POST", `${t.base}/recall`, { query: "where do invoices go" });
    expect(recalled.status).toBe(200);
    expect(recalled.body.entries).toEqual(
      expect.arrayContaining([
        { id: confirmed, text: "Invoices from ACME go to ledger 4", sources: [S("b2s")], origin: "task:p1:t1" },
        { id: told, text: "Invoices are booked on Fridays", sources: [], origin: "task:p1:t1" },
      ]),
    );
    expect(recalled.body.entries).toHaveLength(2);
  });

  it("negative (OA6): an entry with a host source the check denies (or a failed check), one bound to another agent, another team's: never; an empty, long or missing query 400; an unknown or removed agent 404", async () => {
    const t = await team();
    const CANARY = `canary-${randomUUID()}`;
    allowed.add(`${t.clerk.id}:ZGVuaWVk`);
    await remember(t.teamId, `Invoices ${CANARY} denied`, [S("ZGVuaWVk")]);
    await remember(t.teamId, `Invoices ${CANARY} bound`, [{ connection: "@host", agent: t.clerk.id }]);
    const other = await team();
    await remember(other.teamId, `Invoices ${CANARY} elsewhere`, []);
    expect(await request(HOST, "POST", `${t.base}/recall`, { query: "invoices" })).toEqual({ status: 200, body: { entries: [] } });
    allowed.add(`${t.ledger}:ZGVuaWVk`);
    w.sourceCheck.mode = "fail";
    expect((await request(HOST, "POST", `${t.base}/recall`, { query: "invoices" })).body).toEqual({ entries: [] });
    for (const bad of [{}, { query: "" }, { query: "x".repeat(2001) }, { query: 7 }, { query: "invoices", extra: 1 }])
      expect((await request(HOST, "POST", `${t.base}/recall`, bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await request(HOST, "POST", `/teams/${t.teamId}/outside-agents/${randomUUID()}/recall`, { query: "invoices" })).status).toBe(404);
    expect((await request(HOST, "POST", `/teams/${t.teamId}/outside-agents/${t.clerk.id}/recall`, { query: "invoices" })).status, "a hosted agent recalls in its runs").toBe(404);
    await request(HOST, "DELETE", t.named);
    expect((await request(HOST, "POST", `${t.base}/recall`, { query: "invoices" })).status).toBe(404);
  });
});

describe("the session's people and its parked hand-overs (requirement 0005, OA8, OA9)", () => {
  const withdraw = (who: string | undefined, teamId: string, sessionId: string, handOverId: string) => request(who, "POST", `/teams/${teamId}/sessions/${sessionId}/hand-overs/${handOverId}/withdraw`);
  const session = (who: string, teamId: string, sessionId: string) => request(who, "GET", `/teams/${teamId}/sessions/${sessionId}`);

  it("OA9: the session's read lists its parked hand-overs, the agent of the host by id and name, the need as stored, created and until; none once taken", async () => {
    const t = await team();
    const reader = await person(t.teamId);
    const p = await parked(t.teamId, t.clerk, t.ledger, []);
    const other = await parked(t.teamId, t.clerk, t.ledger, [], "invoice-8");
    expect((await session(reader.token, t.teamId, p.sessionId)).body.parkedHandOvers).toEqual([
      { id: p.handOverId, agentId: t.ledger, agentName: "Ledger", need: NEED, createdAt: "2026-11-21T09:00:00.000Z", until: "2026-11-24T09:00:00.000Z" },
    ]);
    expect((await request(HOST, "POST", `${t.base}/hand-overs/${other.handOverId}/take`)).status).toBe(200);
    expect((await session(reader.token, t.teamId, other.sessionId)).body.parkedHandOvers, "taken").toEqual([]);
    w.advance(72 * 3_600_000);
    expect((await session(reader.token, t.teamId, p.sessionId)).body.parkedHandOvers, "past its wait").toEqual([]);
  });

  it("OA8: one who may close the session (an owner, or an admin) withdraws a parked hand-over: 204, `withdrawn`, the handing run resumed with the server's text, gone from the session's read and the host's list, never taken, nothing back to the coordinator", async () => {
    const t = await team();
    const owner = await person(t.teamId);
    const admin = await person(t.teamId, "admin");
    const p = await parked(t.teamId, t.clerk, t.ledger, [], "invoice-7", [owner.id]);
    const q = await parked(t.teamId, t.clerk, t.ledger, [], "invoice-8", [owner.id]);
    const coordinator = (await w.coordination.view(t.teamId)).agentId!;
    const [woken] = await w.store.forTeam(t.teamId).listSessions({ agentId: coordinator, state: "open" });
    const triggers = (await w.store.forTeam(t.teamId).listTriggers(woken!.id)).length;
    expect(await withdraw(owner.token, t.teamId, p.sessionId, p.handOverId)).toEqual({ status: 204, body: undefined });
    expect(await withdraw(admin.token, t.teamId, q.sessionId, q.handOverId)).toEqual({ status: 204, body: undefined });
    expect(await w.coordination.store.forTeam(t.teamId).findHandOver(p.handOverId)).toMatchObject({ outcome: "withdrawn", parkedAgentId: null });
    expect(await w.store.forTeam(t.teamId).findRun(p.runId)).toMatchObject({ state: "queued" });
    expect((await w.coordination.outcomeText(t.teamId, p.handOverId)).text).toBe("withdrawn: a person withdrew this hand-over; go on without it.");
    expect((await session(owner.token, t.teamId, p.sessionId)).body.parkedHandOvers).toEqual([]);
    expect((await request(HOST, "GET", `${t.base}/hand-overs`)).body).toEqual({ handOvers: [] });
    expect((await request(HOST, "POST", `${t.base}/hand-overs/${p.handOverId}/take`)).status).toBe(404);
    expect((await request(HOST, "POST", `${t.base}/hand-overs/${p.handOverId}/decline`)).status).toBe(404);
    const items = (await request(owner.token, "GET", `/teams/${t.teamId}/sessions/${p.sessionId}/history`)).body.items as { kind: string; action?: string; userId?: string }[];
    expect(items.filter((i) => i.kind === "activity")).toContainEqual(expect.objectContaining({ action: "withdrawn", userId: owner.id }));
    expect((await w.store.forTeam(t.teamId).listTriggers(woken!.id)).length, "nothing back to the coordinator").toBe(triggers);
  });

  it("negative (OA8): a member who may not close the session 403; the host's credential or none 401; a person of another team, another team's session, another session's hand-over, an unknown one, a taken, declined, withdrawn or past-its-wait one 404", async () => {
    const t = await team();
    const owner = await person(t.teamId);
    const member = await person(t.teamId);
    const outsider = await person();
    const p = await parked(t.teamId, t.clerk, t.ledger, [], "invoice-7", [owner.id]);
    const sibling = await parked(t.teamId, t.clerk, t.ledger, [], "invoice-8", [owner.id]);
    expect(await withdraw(member.token, t.teamId, p.sessionId, p.handOverId)).toEqual({ status: 403, body: { error: "Not an owner" } });
    expect((await withdraw(HOST, t.teamId, p.sessionId, p.handOverId)).status).toBe(401);
    expect((await withdraw(undefined, t.teamId, p.sessionId, p.handOverId)).status).toBe(401);
    expect((await withdraw(outsider.token, t.teamId, p.sessionId, p.handOverId)).status).toBe(404);
    const other = await team();
    const theirs = await person(other.teamId, "admin");
    const elsewhere = await parked(other.teamId, other.clerk, other.ledger, []);
    expect((await withdraw(theirs.token, other.teamId, elsewhere.sessionId, p.handOverId)).status, "another team's hand-over in its session").toBe(404);
    expect((await withdraw(owner.token, t.teamId, elsewhere.sessionId, elsewhere.handOverId)).status, "another team's session").toBe(404);
    expect((await withdraw(owner.token, t.teamId, p.sessionId, sibling.handOverId)).status, "another session's").toBe(404);
    expect((await withdraw(owner.token, t.teamId, p.sessionId, randomUUID())).status).toBe(404);
    expect((await withdraw(owner.token, t.teamId, p.sessionId, "not-an-id")).status).toBe(404);
    expect((await request(HOST, "POST", `${t.base}/hand-overs/${sibling.handOverId}/take`)).status).toBe(200);
    expect((await withdraw(owner.token, t.teamId, sibling.sessionId, sibling.handOverId)).status, "taken").toBe(404);
    const declined = await parked(t.teamId, t.clerk, t.ledger, [], "invoice-9", [owner.id]);
    expect((await request(HOST, "POST", `${t.base}/hand-overs/${declined.handOverId}/decline`)).status).toBe(204);
    expect((await withdraw(owner.token, t.teamId, declined.sessionId, declined.handOverId)).status, "declined, back with the coordinator").toBe(404);
    expect((await withdraw(owner.token, t.teamId, p.sessionId, p.handOverId)).status).toBe(204);
    expect((await withdraw(owner.token, t.teamId, p.sessionId, p.handOverId)).status, "withdrawn").toBe(404);
    const late = await parked(t.teamId, t.clerk, t.ledger, [], "invoice-10", [owner.id]);
    w.advance(72 * 3_600_000);
    expect((await withdraw(owner.token, t.teamId, late.sessionId, late.handOverId)).status, "past its wait").toBe(404);
    expect(await w.coordination.store.forTeam(other.teamId).findHandOver(elsewhere.handOverId)).toMatchObject({ outcome: null, parkedAgentId: other.ledger });
    expect(await w.coordination.store.forTeam(t.teamId).findHandOver(declined.handOverId)).toMatchObject({ outcome: null });
  });

  it("OA7: closing the session through the API withdraws what its run parked: the host lists and takes it no more", async () => {
    const t = await team();
    const owner = await person(t.teamId);
    const p = await parked(t.teamId, t.clerk, t.ledger, [], "invoice-7", [owner.id]);
    expect((await request(owner.token, "POST", `/teams/${t.teamId}/sessions/${p.sessionId}/close`)).status).toBe(200);
    expect((await request(HOST, "GET", `${t.base}/hand-overs`)).body).toEqual({ handOvers: [] });
    expect((await request(HOST, "POST", `${t.base}/hand-overs/${p.handOverId}/take`)).status).toBe(404);
    expect(await w.coordination.store.forTeam(t.teamId).findHandOver(p.handOverId)).toMatchObject({ outcome: "withdrawn" });
  });
});
