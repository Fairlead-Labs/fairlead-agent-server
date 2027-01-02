import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { inTeam } from "../../src/db/sql-database.js";
import { emptyGoneTeams } from "../../src/deletion.js";
import { NOTE_DEADLINE_MS } from "../../src/runner.js";
import { createApiApp } from "../../src/server/api.js";
import { createDirectoryApp } from "../../src/server/directory-api.js";
import { createOidcVerifier } from "../../src/server/oidc.js";
import { hostTokenSender } from "../../src/server/senders.js";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../src/testing/index.js";
import { HOST_TOKEN, MODEL, say, startWorld, type World } from "../support/world.js";

/**
 * The model that answers the memory's questions (requirement 0005, ME16,
 * ME17; ADR 0012): chosen and asked by the host alone, its row no agent of
 * the space. A real loopback OIDC issuer, a fake provider and PGlite.
 */

const AUDIENCE = "https://agents.example.test";
const ADMIN_ROLE = "agent-server-admin";
const AGENT_CALLER = "token-of-the-hosts-agent-caller-0001";
/** In every question and answer: never in a log line. */
const CANARY = `canary-${randomUUID()}`;
const ASK = { system: `What does it say? ${CANARY}`, text: `The document: ${CANARY}` };
/** Micro-euros per million tokens: at 16,000 tokens out a call reserves 240,000 micro-euros and a little for its text. */
const PRICE = { input: 3_000_000, cacheRead: 300_000, cacheWrite: 3_750_000, output: 15_000_000 };
const TEXT_MAX = 50_000;

let w: World;
let issuer: FakeOidcIssuer;
let app: Hono;
let lines: string[];

beforeAll(async () => {
  w = await startWorld({ memory: true });
  issuer = await startFakeOidcIssuer();
  const verify = createOidcVerifier({ issuer: issuer.url, audience: AUDIENCE, rolesClaim: "groups", adminRole: ADMIN_ROLE });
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
      memoryService: w.memoryService,
      answerMemory: w.runner.answerMemory,
      sessionSettings: w.sessionSettings,
      senders: hostTokenSender(HOST_TOKEN),
      agentCallers: hostTokenSender(AGENT_CALLER),
      instance: { models: w.instanceModels, credit: w.credit, keyNames: ["anthropic"], identity: false },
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
beforeEach(() => {
  w.anthropic.reset();
  w.anthropic.requests.splice(0);
  w.logs.splice(0);
  lines = [];
  vi.spyOn(console, "error").mockImplementation((...line) => void lines.push(line.join(" ")));
});
afterEach(() => {
  vi.restoreAllMocks();
  expect([...lines, ...w.logs].join("\n"), "no question and no answer is ever logged").not.toContain(CANARY);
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
async function person(groups: string[] = []): Promise<Person> {
  const token = issuer.token({ sub: randomUUID(), aud: AUDIENCE, email: `${randomUUID()}@example.test`, email_verified: true, groups });
  return { token, id: (await request(token, "GET", "/me")).body.user.id };
}
async function team() {
  const [admin, member, outsider] = [await person(), await person(), await person()];
  const teamId = (await request(admin, "POST", "/teams", { name: "Finance" })).body.id as string;
  await request(admin, "POST", `/teams/${teamId}/members`, { userId: member.id, role: "member" });
  const profiles = `/organizations/${await w.organizationOf(teamId)}/profiles`;
  const profileId = (await request(admin, "POST", profiles, { name: "Claude", provider: "claude-api", model: MODEL, apiKey: w.anthropic.apiKey })).body.id as string;
  const agentId = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk", profileId })).body.id as string;
  const path = `/teams/${teamId}/memory/model`;
  const choose = async (profile: string | null) => (await request(HOST_TOKEN, "PUT", path, { profileId: profile })).body as { profileId: string | null; agentId: string };
  return { teamId, admin, member, outsider, profiles, profileId, agentId, path, choose };
}
type Team = Awaited<ReturnType<typeof team>>;
const ask = (t: Team, who: Person | string | undefined = HOST_TOKEN, body: unknown = ASK) => request(who, "POST", `/teams/${t.teamId}/memory/answers`, body);
/** The team's memory on a model of the installation, the team's credit `micros`. */
async function onInstance(t: Team, micros: number, keyName = "anthropic") {
  const model = await w.instanceModels.create({ name: "Claude Sonnet", provider: "claude-api", model: MODEL, keyName, region: null, project: null, effort: null, cacheWindow: "5m" }, PRICE, w.at.toISOString());
  await w.credit.forTeam(t.teamId).setOverride(micros, w.at);
  const profileId = (await request(t.admin, "POST", t.profiles, { name: "Ours", provider: "instance", instanceModelId: model.id })).body.id as string;
  expect((await t.choose(profileId)).profileId).toBe(profileId);
  return model;
}
const usage = async (t: Team) => {
  const day = w.at.toISOString().slice(0, 10);
  return (await request(t.admin, "GET", `/teams/${t.teamId}/usage?from=${day}&to=${day}`)).body;
};
const credit = async (t: Team) => w.credit.forTeam(t.teamId).get(w.at);

describe("the memory's model (requirement 0005, ME16)", () => {
  it("ME16: the host chooses it among the organization's profiles and takes it back; its row is made by the first choice, none too, and stays; every member reads it", async () => {
    const t = await team();
    const read = (who: Person | string) => request(who, "GET", t.path);
    for (const who of [HOST_TOKEN, t.member, t.admin]) expect(await read(who)).toEqual({ status: 200, body: { profileId: null, agentId: null } });
    const first = await request(HOST_TOKEN, "PUT", t.path, { profileId: null });
    expect(first).toEqual({ status: 200, body: { profileId: null, agentId: expect.stringMatching(/^[0-9a-f-]{36}$/) } });
    const { agentId } = first.body;
    expect(await request(HOST_TOKEN, "PUT", t.path, { profileId: t.profileId })).toEqual({ status: 200, body: { profileId: t.profileId, agentId } });
    for (const who of [HOST_TOKEN, t.member, t.admin]) expect(await read(who)).toEqual({ status: 200, body: { profileId: t.profileId, agentId } });
    expect(await t.choose(null)).toEqual({ profileId: null, agentId });
  });

  it("ME16: two first choices at once are both answered and make one; a second is impossible. Negative: another team has its own", async () => {
    const [t, other] = [await team(), await team()];
    const both = await Promise.all([t.choose(t.profileId), t.choose(null)]);
    expect(both[0].agentId).toBe(both[1].agentId);
    const ids = async (sql: string) => (await inTeam(w.db, t.teamId, (tx) => tx.query<{ id: string }>(sql, [t.teamId]))).rows.map((row) => row.id);
    expect(await ids("SELECT id FROM agents WHERE team_id = $1 AND kind = 'memory'")).toEqual([both[0].agentId]);
    expect(await ids("SELECT id FROM directory.agents WHERE team_id = $1::text::uuid AND name = 'Memory'"), "no row of the directory is left over").toEqual([both[0].agentId]);
    const second = randomUUID();
    await w.db.query("INSERT INTO directory.agents (id, team_id, name, created_at, updated_at) VALUES ($1, $2, 'Second', now(), now())", [second, t.teamId]);
    await expect(inTeam(w.db, t.teamId, (tx) => tx.query("INSERT INTO agents (id, team_id, kind, limits, created_at, updated_at, version) VALUES ($1, $2, 'memory', '{}', now(), now(), 1)", [second, t.teamId]))).rejects.toMatchObject({ code: "23505" });
    expect((await request(other.member, "GET", other.path)).body).toEqual({ profileId: null, agentId: null });
    expect((await other.choose(other.profileId)).agentId).not.toBe(both[0].agentId);
  });

  it("negative (ME16): only the host chooses it; an outsider reads nothing; a profile not the organization's 400 `Unknown profile`, any other body 400, a team the directory lacks 404; nothing is made", async () => {
    const [t, other] = [await team(), await team()];
    for (const who of [t.admin, t.member, t.outsider, AGENT_CALLER, undefined]) expect(await request(who, "PUT", t.path, { profileId: t.profileId })).toEqual({ status: 401, body: { error: "Invalid credential" } });
    expect(await request(t.outsider, "GET", t.path)).toEqual({ status: 404, body: { error: "Team not found" } });
    for (const who of [AGENT_CALLER, undefined]) expect((await request(who, "GET", t.path)).status).toBe(401);
    for (const unknown of [randomUUID(), other.profileId, "Claude"]) expect(await request(HOST_TOKEN, "PUT", t.path, { profileId: unknown }), unknown).toEqual({ status: 400, body: { error: "Unknown profile" } });
    for (const bad of [undefined, null, [], {}, { profileId: 1 }, { profileId: t.profileId, enabled: true }]) expect(await request(HOST_TOKEN, "PUT", t.path, bad), JSON.stringify(bad)).toEqual({ status: 400, body: { error: "Invalid request" } });
    const nowhere = `/teams/${randomUUID()}/memory/model`;
    for (const method of ["GET", "PUT"]) expect((await request(HOST_TOKEN, method, nowhere, method === "PUT" ? { profileId: null } : undefined)).status).toBe(404);
    expect((await request(t.admin, "GET", t.path)).body).toEqual({ profileId: null, agentId: null });
  });

  it("negative (ME16): its row is no agent: in no list, asked for the coordinator or not, neither read, changed, paused, granted, capped, removed, named nor given work as one, nor one of the host's", async () => {
    const t = await team();
    const { agentId } = await t.choose(t.profileId);
    const coordinatorId = (await request(t.admin, "PUT", `/teams/${t.teamId}/coordinator`, { enabled: true, profileId: t.profileId })).body.agentId as string;
    const listed = async (query = "") => (await request(t.admin, "GET", `/teams/${t.teamId}/agents${query}`)).body.agents.map((a: { id: string }) => a.id);
    expect(await listed()).toEqual([t.agentId]);
    expect(await listed("?include=coordinator")).toEqual([coordinatorId, t.agentId]);
    expect((await request(t.admin, "GET", `/teams/${t.teamId}/agents?include=memory`)).status).toBe(400);
    expect((await w.coordination.roster(t.teamId)).map((a) => a.id)).toEqual([t.agentId]);

    const path = `/teams/${t.teamId}/agents/${agentId}`;
    const connectionId = (await request(t.admin, "POST", `/teams/${t.teamId}/connections`, { name: "ledger", url: "https://ledger.example.test/mcp", auth: "key" })).body.id as string;
    const none = { status: 404, body: { error: "Agent not found" } };
    for (const [method, route, body] of [
      ["GET", ""],
      ["PATCH", "", { version: 1, profileId: null }],
      ["POST", "/pause"],
      ["POST", "/resume"],
      ["DELETE", ""],
      ["POST", "/sessions", { message: "Do this" }],
      ["GET", "/credentials"],
      ["PUT", `/credentials/${connectionId}`, { key: "secret-key" }],
    ] as [string, string, unknown?][])
      expect(await request(t.admin, method, path + route, body), `${method} ${route}`).toEqual(none);
    await w.credit.forTeam(t.teamId).setOverride(1_000_000, w.at);
    expect(await request(t.admin, "PUT", `/teams/${t.teamId}/credit/caps/agent/${agentId}`, { monthlyMicros: 1 })).toEqual(none);

    const isMemory = { status: 409, body: { error: "Agent is the memory" } };
    expect(await request(HOST_TOKEN, "PUT", path, { name: "Mine", runsHere: true })).toEqual(isMemory);
    expect(await request(HOST_TOKEN, "DELETE", path)).toEqual(isMemory);
    expect((await request(HOST_TOKEN, "POST", "/triggers", { teamId: t.teamId, agentId, event: "task.assigned", reference: "r1" })).status).toBe(404);
    await expect(w.work.receive({ teamId: t.teamId, agentId, sender: "coordinator", userId: null, event: "coordinator.started", reference: randomUUID(), body: "x" }), "nor from the coordinator").rejects.toMatchObject({ code: "not-found" });
    for (const route of ["hand-overs", "recall"]) expect((await request(HOST_TOKEN, route === "recall" ? "POST" : "GET", `/teams/${t.teamId}/outside-agents/${agentId}/${route}`, route === "recall" ? { query: "x", about: [] } : undefined)).status, route).toBe(404);
    expect(await w.store.forTeam(t.teamId).listSessions({ agentId })).toEqual([]);
    expect(await w.connections.forTeam(t.teamId).listCredentials(agentId)).toEqual([]);
    expect((await request(HOST_TOKEN, "GET", t.path)).body, "unchanged by all of it").toEqual({ profileId: t.profileId, agentId });
    expect((await w.directory.agents(t.teamId, { id: agentId }))[0]).toMatchObject({ name: "Memory", ownerUserId: null, removedAt: null });
  });

  it("ME16: its profile is not deleted while it is the memory's, another team's memory of the organization too; a team moved away keeps none of it; its rows go with the team", async () => {
    const t = await team();
    const own = (await request(t.admin, "POST", t.profiles, { name: "For the memory", provider: "claude-api", model: MODEL, apiKey: w.anthropic.apiKey })).body.id as string;
    const { agentId } = await t.choose(own);
    expect(await request(t.admin, "DELETE", `${t.profiles}/${own}`)).toEqual({ status: 409, body: { error: "The memory uses this profile: choose another one first" } });
    expect((await t.choose(t.profileId)).agentId).toBe(agentId);
    expect((await request(t.admin, "DELETE", `${t.profiles}/${own}`)).status).toBe(204);

    const elsewhere = await team();
    await w.db.query("UPDATE directory.teams SET department_id = (SELECT department_id FROM directory.teams WHERE id = $2) WHERE id = $1", [t.teamId, elsewhere.teamId]);
    expect((await request(HOST_TOKEN, "GET", t.path)).body).toEqual({ profileId: null, agentId });
    expect(await ask(t)).toEqual({ status: 409, body: { error: "No model" } });

    await w.db.query("DELETE FROM directory.teams WHERE id = $1", [t.teamId]);
    await emptyGoneTeams(w.db);
    const left = await Promise.all(["agents", "directory.agents"].map((table) => inTeam(w.db, t.teamId, (tx) => tx.query(`SELECT 1 FROM ${table} WHERE id = $1`, [agentId]))));
    expect(left.map(({ rows }) => rows.length)).toEqual([0, 0]);
  });
});

describe("the memory's questions (requirement 0005, ME17)", () => {
  it("ME17: one call to the memory's model with what the host gives and no tools, with room for a long answer after thinking, charged to the memory's row and no user, in no session; the usage marks it", async () => {
    const t = await team();
    const { agentId } = await t.choose(t.profileId);
    w.anthropic.script(say(`It says so. ${CANARY}`, { input: 3_000, output: 400 }));
    expect(await ask(t)).toEqual({ status: 200, body: { answer: `It says so. ${CANARY}` } });
    expect(w.anthropic.requests).toHaveLength(1);
    const { body } = w.anthropic.requests[0]!;
    expect(JSON.stringify(body.system)).toContain(ASK.system);
    expect(body.messages).toHaveLength(1);
    expect(JSON.stringify(body.messages)).toContain(ASK.text);
    expect(body.tools).toBeUndefined();
    expect(body.max_tokens).toBe(16_000);
    expect((await usage(t)).usage).toEqual([
      { day: "2026-11-21", agentId, userId: "", sessions: 0, runs: 0, inputTokens: 3_000, outputTokens: 400, cachedReadTokens: 0, cacheWriteTokens: 2_990, costMicros: 0, coordinator: false, memory: true },
    ]);
    expect(await w.store.forTeam(t.teamId).listSessions({})).toEqual([]);
  });

  it("ME17: on a model of the installation it is paid from the team's credit, its reserve given back; no agent's cap counts it", async () => {
    const t = await team();
    const model = await onInstance(t, 1_000_000);
    await w.credit.forTeam(t.teamId).setCap("agent", t.agentId, 1);
    w.anthropic.script(say("Yes.", { input: 3_000, output: 400 }));
    expect((await ask(t)).body).toEqual({ answer: "Yes." });
    const cost = Math.ceil((10 * PRICE.input + 2_990 * PRICE.cacheWrite + 400 * PRICE.output) / 1_000_000);
    expect(await credit(t)).toMatchObject({ spentMicros: cost, reservedMicros: 0, caps: [{ subjectId: t.agentId, spentMicros: 0 }] });
    expect((await usage(t)).instanceUsage).toEqual([expect.objectContaining({ instanceModelId: model.id, userId: "", costMicros: cost, coordinator: false, memory: true })]);
  });

  it("negative (ME17): only the host asks; a malformed body 400, a text of 50,001 characters too, one of 50,000 asked; a team the directory lacks 404; no call is made", async () => {
    const t = await team();
    await t.choose(t.profileId);
    for (const who of [t.admin, t.member, AGENT_CALLER, ""]) expect(await ask(t, who)).toEqual({ status: 401, body: { error: "Invalid credential" } });
    for (const bad of [null, [], {}, { system: "x" }, { text: "x" }, { ...ASK, text: 1 }, { ...ASK, system: " " }, { ...ASK, text: "" }, { ...ASK, tools: [] }, { ...ASK, system: "x".repeat(TEXT_MAX + 1) }, { ...ASK, text: "x".repeat(TEXT_MAX + 1) }])
      expect(await ask(t, HOST_TOKEN, bad), JSON.stringify(bad)?.slice(0, 80)).toEqual({ status: 400, body: { error: "Invalid request" } });
    expect((await request(HOST_TOKEN, "POST", `/teams/${randomUUID()}/memory/answers`, ASK)).status).toBe(404);
    expect(w.anthropic.requests).toEqual([]);
    w.anthropic.script(say("Long."));
    expect((await ask(t, HOST_TOKEN, { system: "x".repeat(TEXT_MAX), text: "ä".repeat(TEXT_MAX) })).body).toEqual({ answer: "Long." });
  });

  it("negative (ME17): without a model, or with one that cannot be used now, 409 `No model`; a held team 409 `Team on hold`, by either hold; no call is made", async () => {
    const t = await team();
    const noModel = { status: 409, body: { error: "No model" } };
    expect(await ask(t)).toEqual(noModel);
    await t.choose(null);
    expect(await ask(t)).toEqual(noModel);
    const model = await onInstance(t, 1_000_000);
    expect(await w.instanceModels.retire(model.id, w.at.toISOString())).toBeTruthy();
    expect(await ask(t), "a retired one").toEqual(noModel);
    await onInstance(t, 1_000_000, "a-key-not-configured");
    expect(await ask(t), "one without its key").toEqual(noModel);

    await t.choose(t.profileId);
    for (const kind of ["host", "manual"] as const) {
      await w.store.forTeam(t.teamId).setHeld(kind, true, w.at.toISOString());
      expect(await ask(t), kind).toEqual({ status: 409, body: { error: "Team on hold" } });
      await w.store.forTeam(t.teamId).setHeld(kind, false, w.at.toISOString());
    }
    expect(w.anthropic.requests).toEqual([]);
  });

  it("negative (ME17): a call the team's credit does not cover is not made, 409 `No credit`; of two at once that it covers once, one is", async () => {
    const t = await team();
    await onInstance(t, 200_000);
    expect(await ask(t)).toEqual({ status: 409, body: { error: "No credit" } });
    expect(w.anthropic.requests).toEqual([]);

    await w.credit.forTeam(t.teamId).setOverride(300_000, w.at);
    let arrives = () => {};
    w.anthropic.script({ status: 200, body: say("Yes."), after: new Promise<void>((resolve) => (arrives = resolve)) }, say("And yes."));
    const both = [ask(t), ask(t)];
    expect(await Promise.race(both), "the other still waits for its model").toEqual({ status: 409, body: { error: "No credit" } });
    arrives();
    expect((await Promise.all(both)).map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(w.anthropic.requests).toHaveLength(1);
    expect((await credit(t)).reservedMicros).toBe(0);
  });

  it("negative (ME17): an answer refused, cut off or empty is none, 422 `No answer`, and charged; so is one the server cannot read and a request the provider refuses as such, one line naming the team and the status alone", async () => {
    const t = await team();
    await onInstance(t, 10_000_000);
    const noAnswer = { status: 422, body: { error: "No answer" } };
    for (const answer of [{ ...say(CANARY), stop_reason: "refusal" }, { ...say(CANARY), stop_reason: "max_tokens" }, say(" \n")]) {
      const before = (await credit(t)).spentMicros;
      w.anthropic.script(answer);
      expect(await ask(t)).toEqual(noAnswer);
      expect((await credit(t)).spentMicros, "charged").toBeGreaterThan(before);
    }
    const { spentMicros } = await credit(t);
    expect([...lines, ...w.logs]).toEqual([]);
    w.anthropic.script({ ...say(CANARY), stop_reason: "a_new_reason" }, { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: `too long ${CANARY}` } } });
    for (let i = 0; i < 2; i += 1) expect(await ask(t)).toEqual(noAnswer);
    expect([...lines, ...w.logs]).toEqual([`fairlead-agent-server: a question of the memory of team ${t.teamId} was refused by the model provider (400)`]);
    expect(await credit(t)).toMatchObject({ spentMicros, reservedMicros: 0 });
  });

  it("negative (ME17): a provider that refuses the profile's key, has no funds for it or knows no such model is no bad question: 409 `No model`, the reserve given back, one line naming the team and the status alone", async () => {
    const t = await team();
    await onInstance(t, 10_000_000);
    for (const status of [401, 402, 403, 404]) {
      w.logs.splice(0);
      w.anthropic.script({ status, body: { type: "error", error: { type: "an_error", message: CANARY } } });
      expect(await ask(t), String(status)).toEqual({ status: 409, body: { error: "No model" } });
      expect([...lines, ...w.logs]).toEqual([`fairlead-agent-server: a question of the memory of team ${t.teamId} was refused by the model provider (${status})`]);
    }
    expect(await credit(t)).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
  });

  it("negative (ME17): a fault of this server, its key service's or its credit's after the answer, is 503 `Model unavailable` with one line of no content, no reserve left; asked again it is answered", async () => {
    const t = await team();
    const unavailable = { status: 503, body: { error: "Model unavailable" } };
    const line = [`fairlead-agent-server: a question of the memory of team ${t.teamId} failed here (Error); to be asked again`];
    await t.choose(t.profileId);
    vi.spyOn(w.sealer, "open").mockRejectedValueOnce(new Error(CANARY));
    expect(await ask(t), "its key not opened").toEqual(unavailable);
    expect(w.logs.splice(0)).toEqual(line);
    expect(w.anthropic.requests).toEqual([]);

    await onInstance(t, 10_000_000);
    const forTeam = w.credit.forTeam.bind(w.credit);
    const charging = vi.spyOn(w.credit, "forTeam").mockImplementation((id) => Object.assign(forTeam(id), { charge: () => Promise.reject(new Error(CANARY)) }));
    w.anthropic.script(say(CANARY), say("Yes."));
    expect(await ask(t), "not charged").toEqual(unavailable);
    expect(w.logs.splice(0)).toEqual(line);
    charging.mockRestore();
    expect(await credit(t)).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
    expect(await ask(t)).toEqual({ status: 200, body: { answer: "Yes." } });
    expect([...lines, ...w.logs]).toEqual([]);
  });

  it("negative (ME17): a provider that fails, has no quota or is too slow is 503 `Model unavailable`, the reserve given back and nothing charged", async () => {
    const t = await team();
    await onInstance(t, 10_000_000);
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === NOTE_DEADLINE_MS ? 200 : ms));
    let arrives = () => {};
    w.anthropic.script(
      { status: 500, body: { type: "error", error: { type: "api_error", message: CANARY } } },
      { status: 429, body: { type: "error", error: { type: "rate_limit_error", message: CANARY } } },
      { status: 200, body: say(CANARY), after: new Promise<void>((resolve) => (arrives = resolve)) },
    );
    for (let i = 0; i < 3; i += 1) expect(await ask(t)).toEqual({ status: 503, body: { error: "Model unavailable" } });
    arrives();
    expect(await credit(t)).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
  });

  it("ME17: a host that goes away while the model answers leaves no reserve: the call is charged all the same", async () => {
    const t = await team();
    await onInstance(t, 1_000_000);
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      let arrives = () => {};
      w.anthropic.script({ status: 200, body: say(CANARY), after: new Promise<void>((resolve) => (arrives = resolve)) });
      const gone = new AbortController();
      const call = fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/teams/${t.teamId}/memory/answers`, { method: "POST", headers: { Authorization: `Bearer ${HOST_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(ASK), signal: gone.signal });
      await vi.waitFor(() => expect(w.anthropic.requests).toHaveLength(1), { timeout: 5_000 });
      expect((await credit(t)).reservedMicros).toBeGreaterThan(0);
      gone.abort();
      await expect(call).rejects.toThrow();
      arrives();
      await vi.waitFor(async () => expect((await credit(t)).reservedMicros).toBe(0), { timeout: 5_000 });
      expect((await credit(t)).spentMicros).toBeGreaterThan(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
