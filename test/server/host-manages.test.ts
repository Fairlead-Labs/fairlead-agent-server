import { randomBytes, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { inTeam } from "../../src/db/sql-database.js";
import { localKeyWrapper } from "../../src/keys.js";
import { createApiApp } from "../../src/server/api.js";
import { createDirectoryApp } from "../../src/server/directory-api.js";
import { CHANGING_ROUTES, MANAGED_KINDS, type ManagedKind } from "../../src/server/managed.js";
import { createOidcVerifier } from "../../src/server/oidc.js";
import { hostTokenSender } from "../../src/server/senders.js";
import { createServer } from "../../src/server/server.js";
import type { WorkEvent } from "../../src/notify.js";
import { DEFAULT_SESSION_SETTINGS } from "../../src/session-settings.js";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../src/testing/index.js";
import { call, HOST_TOKEN, say, sentTo, startWorld, type World } from "../support/world.js";

/**
 * What a host manages (ADR 0010; requirements 0002–0005, HM1–HM13): an
 * installation lists kinds, a person's call to a route of a listed kind is
 * 403 `Managed by the host`, reads never; the host does those things with
 * its own credential (agents by id, a session by a trigger carrying a
 * person's first message, a space's coordinator at the people's path) and
 * holds a team, so that none of its runs starts. A real loopback OIDC
 * issuer, PGlite, the runner over a fake Anthropic API and the world's fake
 * host MCP service.
 */

const AUDIENCE = "https://agents.example.test";
const ROOT_ROLE = "agent-server-admin";
const HOST = `Bearer ${HOST_TOKEN}`;
let w: World;
let issuer: FakeOidcIssuer;
/** Every kind managed. */
let managed: Hono;
/** Nothing managed: as without a host's list. */
let open: Hono;
/** Only agents managed. */
let agentsOnly: Hono;

function appWith(kinds: readonly ManagedKind[]) {
  const verify = createOidcVerifier({ issuer: issuer.url, audience: AUDIENCE, rolesClaim: "groups", adminRole: ROOT_ROLE });
  const app = new Hono();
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
      managed: kinds,
      notifier: { notify: (event) => void w.events.push(event) },
      publicUrl: "http://127.0.0.1:9",
      now: () => w.at,
    }),
  );
  app.route("/", createDirectoryApp({ directory: w.directory, verify, teamCreation: "users", managed: kinds }));
  return app;
}

beforeAll(async () => {
  w = await startWorld();
  issuer = await startFakeOidcIssuer();
  managed = appWith(MANAGED_KINDS);
  open = appWith([]);
  agentsOnly = appWith(["agents"]);
});
afterAll(async () => {
  await issuer.close();
  await w.close();
});
beforeEach(async () => {
  for (const { id } of await w.directory.allTeams()) {
    for (const kind of ["host", "manual"] as const) await w.store.forTeam(id).setHeld(kind, false, w.at.toISOString());
    for (const run of await w.store.forTeam(id).listRuns({ states: ["queued", "working", "input_required", "auth_required"] })) await w.work.stopRun(id, run.id);
  }
  await w.sessionSettings.setInstallation(DEFAULT_SESSION_SETTINGS);
  w.anthropic.reset();
  w.anthropic.requests.splice(0);
  w.hostTools.splice(0);
});

interface Person {
  token: string;
  id: string;
}
async function request(app: Hono, who: Person | string | undefined, method: string, path: string, body?: unknown) {
  const authorization = typeof who === "string" ? who : who ? `Bearer ${who.token}` : undefined;
  const response = await app.request(path, {
    method,
    headers: { ...(authorization ? { Authorization: authorization } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text || undefined };
}
async function person(groups: string[] = []): Promise<Person> {
  const token = issuer.token({ sub: randomUUID(), aud: AUDIENCE, email: `${randomUUID()}@example.test`, email_verified: true, groups });
  return { token, id: (await request(open, `Bearer ${token}`, "GET", "/me")).body.user.id };
}
/** A team made through the open API: an admin, a member, an outsider, a profile on the fake model and a team agent. */
async function team() {
  const [admin, member, outsider] = [await person(), await person(), await person()];
  const teamId = (await request(open, admin, "POST", "/teams", { name: "Finance" })).body.id as string;
  expect((await request(open, admin, "POST", `/teams/${teamId}/members`, { userId: member.id, role: "member" })).status).toBe(204);
  const profileId = (await request(open, admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { name: "Claude", provider: "claude-api", model: "claude-sonnet-5-5", apiKey: w.anthropic.apiKey })).body.id as string;
  const agentId = (await request(open, admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk", profileId })).body.id as string;
  return { teamId, admin, member, outsider, profileId, agentId };
}
const trigger = (app: Hono, teamId: string, agentId: string, extra: Record<string, unknown> = {}) =>
  request(app, HOST, "POST", "/triggers", { teamId, agentId, event: "task.assigned", reference: randomUUID(), ...extra });
const MANAGED_BY_HOST = { error: "Managed by the host" };

describe("what a host manages (ADR 0010; requirement 0002)", () => {
  it("HM2: every route that changes something has exactly one entry in the table, held to the router; every kind names routes", () => {
    const server = createServer({ db: w.db, keyWrapper: localKeyWrapper(randomBytes(32)), publicUrl: "http://127.0.0.1:9", oidc: { issuer: issuer.url, audience: AUDIENCE }, senders: hostTokenSender(HOST_TOKEN) });
    const changing = new Set(server.app.routes.filter((route) => ["POST", "PUT", "PATCH", "DELETE"].includes(route.method)).map((route) => `${route.method} ${route.path}`));
    expect([...changing].filter((route) => !(route in CHANGING_ROUTES)), "routes without an entry").toEqual([]);
    expect(Object.keys(CHANGING_ROUTES).filter((route) => !changing.has(route)), "entries without a route").toEqual([]);
    const kinds = new Set(Object.values(CHANGING_ROUTES).flatMap((entry) => (entry === null ? [] : [typeof entry === "string" ? entry : entry.kind])));
    expect([...kinds].sort()).toEqual([...MANAGED_KINDS].sort());
  });

  it("negative (HM1): a server managing a kind without the host's credential is refused", () => {
    expect(() => createServer({ db: w.db, keyWrapper: localKeyWrapper(randomBytes(32)), publicUrl: "http://127.0.0.1:9", oidc: { issuer: issuer.url, audience: AUDIENCE }, hostManages: ["agents"] })).toThrow(/host's credential/);
  });

  it("HM4: GET /me lists the kinds the host manages; none without a list", async () => {
    const { admin } = await team();
    expect((await request(managed, admin, "GET", "/me")).body.managed).toEqual([...MANAGED_KINDS]);
    expect((await request(agentsOnly, admin, "GET", "/me")).body.managed).toEqual(["agents"]);
    expect((await request(open, admin, "GET", "/me")).body.managed).toEqual([]);
  });

  it("HM3: a person's call to every route of a managed kind is 403 Managed by the host, the team's admin and an installation admin alike; every other changing route is never refused so", async () => {
    const { teamId, admin, agentId } = await team();
    const root = await person([ROOT_ROLE]);
    const ids: Record<string, string> = { teamId, agentId };
    const pathOf = (route: string) => route.split(" ")[1]!.replace(/:(\w+)/g, (_, name: string) => ids[name] ?? randomUUID());
    for (const [route, entry] of Object.entries(CHANGING_ROUTES)) {
      const [method] = route.split(" ") as [string];
      const body = typeof entry === "object" && entry !== null ? { version: 1, [entry.fields[0]!]: "Changed" } : {};
      for (const who of [admin, root]) {
        const answer = await request(managed, who, method, pathOf(route), body);
        if (entry === null) expect(answer.body?.error, route).not.toBe(MANAGED_BY_HOST.error);
        // The host's own route takes the host's credential alone.
        else if (route === "PUT /teams/:teamId/agents/:agentId") expect(answer.status, route).toBe(401);
        else expect(answer, `${route}`).toEqual({ status: 403, body: MANAGED_BY_HOST });
      }
    }
    // Nothing changed: the agent kept, the team and its members as they were.
    expect((await request(managed, admin, "GET", `/teams/${teamId}/agents/${agentId}`)).body).toMatchObject({ name: "Clerk", description: "" });
    expect((await request(managed, admin, "GET", `/teams/${teamId}/members`)).body.members).toHaveLength(2);
  });

  it("HM5, HM6 (requirements 0003, 0004): agents' making, name, description and removal, and the directory's writes are the host's; reads, an agent's other settings and its pause stay people's", async () => {
    const { teamId, admin, member, agentId } = await team();
    const agent = (await request(managed, admin, "GET", `/teams/${teamId}/agents/${agentId}`)).body;
    expect(await request(managed, admin, "POST", `/teams/${teamId}/agents`, { name: "Second" })).toEqual({ status: 403, body: MANAGED_BY_HOST });
    expect(await request(managed, member, "POST", `/teams/${teamId}/agents`, { name: "Mine", personal: true })).toEqual({ status: 403, body: MANAGED_BY_HOST });
    expect(await request(managed, admin, "PATCH", `/teams/${teamId}/agents/${agentId}`, { version: agent.version, name: "Boss" })).toEqual({ status: 403, body: MANAGED_BY_HOST });
    expect(await request(managed, admin, "PATCH", `/teams/${teamId}/agents/${agentId}`, { version: agent.version, description: "Books" })).toEqual({ status: 403, body: MANAGED_BY_HOST });
    expect(await request(managed, admin, "DELETE", `/teams/${teamId}/agents/${agentId}`)).toEqual({ status: 403, body: MANAGED_BY_HOST });
    const playbook = await request(managed, admin, "PATCH", `/teams/${teamId}/agents/${agentId}`, { version: agent.version, playbook: "Book in ledger A.", timeZone: "Europe/Berlin" });
    expect(playbook).toMatchObject({ status: 200, body: { name: "Clerk", playbook: "Book in ledger A.", timeZone: "Europe/Berlin" } });
    expect((await request(managed, admin, "POST", `/teams/${teamId}/agents/${agentId}/pause`)).body).toMatchObject({ paused: true });
    expect((await request(managed, admin, "POST", `/teams/${teamId}/agents/${agentId}/resume`)).body).toMatchObject({ paused: false });
    expect((await request(managed, member, "GET", `/teams/${teamId}/agents`)).body.agents.map((a: { id: string }) => a.id)).toEqual([agentId]);

    // The host names and removes them with its own credential.
    const named = randomUUID();
    expect(await request(managed, HOST, "PUT", `/teams/${teamId}/agents/${named}`, { name: "Desk", runsHere: true })).toMatchObject({ status: 201 });
    expect((await request(managed, HOST, "DELETE", `/teams/${teamId}/agents/${named}`)).status).toBe(204);

    // The directory: reads stay, writes are refused.
    expect(await request(managed, admin, "POST", "/teams", { name: "Another" })).toEqual({ status: 403, body: MANAGED_BY_HOST });
    expect(await request(managed, admin, "PATCH", `/teams/${teamId}`, { name: "Renamed" })).toEqual({ status: 403, body: MANAGED_BY_HOST });
    expect(await request(managed, member, "DELETE", `/teams/${teamId}/members/${member.id}`), "leaving too").toEqual({ status: 403, body: MANAGED_BY_HOST });
    expect(await request(managed, member, "POST", "/join", { code: "whatever" })).toEqual({ status: 403, body: MANAGED_BY_HOST });
    expect((await request(managed, member, "GET", `/teams/${teamId}/members`)).body.members).toHaveLength(2);
    expect((await request(managed, admin, "GET", `/teams/${teamId}/invitations`)).status).toBe(200);

    // Kinds are independent: managing agents alone leaves the directory people's.
    expect((await request(agentsOnly, admin, "POST", `/teams/${teamId}/agents`, { name: "Second" })).status).toBe(403);
    expect((await request(agentsOnly, admin, "PATCH", `/teams/${teamId}`, { name: "Renamed" })).status).toBe(204);
    expect((await request(agentsOnly, admin, "POST", `/teams/${teamId}/connections`, { name: "crm", url: "https://crm.example.test/mcp", auth: "key" })).status).toBe(201);
  });

  it("HM8 (requirement 0004): a team's connections and its agents' credentials are the host's; listing them stays people's", async () => {
    const { teamId, admin, agentId } = await team();
    expect(await request(managed, admin, "POST", `/teams/${teamId}/connections`, { name: "crm", url: "https://crm.example.test/mcp", auth: "key" })).toEqual({ status: 403, body: MANAGED_BY_HOST });
    expect(await request(managed, admin, "PUT", `/teams/${teamId}/agents/${agentId}/credentials/${randomUUID()}`, { key: "a-key" })).toEqual({ status: 403, body: MANAGED_BY_HOST });
    expect((await request(managed, admin, "GET", `/teams/${teamId}/connections`)).body).toEqual({ connections: [] });
    expect((await request(managed, admin, "GET", `/teams/${teamId}/agents/${agentId}/credentials`)).body).toEqual({ credentials: [] });
  });

  it("HM12 (requirement 0005): a space's coordinator setting is written by the host with its credential at the people's path; a person's write is refused, every member reads it", async () => {
    const { teamId, admin, member, profileId } = await team();
    expect(await request(managed, admin, "PUT", `/teams/${teamId}/coordinator`, { enabled: true, profileId })).toEqual({ status: 403, body: MANAGED_BY_HOST });
    const on = await request(managed, HOST, "PUT", `/teams/${teamId}/coordinator`, { enabled: true, profileId, runsPerMonth: 40 });
    expect(on).toMatchObject({ status: 200, body: { enabled: true, profileId, runsPerMonth: 40, agentId: expect.any(String) } });
    expect((await request(managed, member, "GET", `/teams/${teamId}/coordinator`)).body).toMatchObject({ enabled: true, runsPerMonth: 40 });
    expect((await request(managed, HOST, "PUT", `/teams/${teamId}/coordinator`, { enabled: false })).body).toMatchObject({ enabled: false, agentId: on.body.agentId });
  });

  it("negative (HM12): the host's coordinator write is checked as a person's; a team the directory lacks 404; another credential is a person's, 401; while the host does not manage the coordinator its credential is a person's too", async () => {
    const { teamId, profileId } = await team();
    const other = await team();
    const put = (body: unknown, authorization = HOST, app = managed, team = teamId) => request(app, authorization, "PUT", `/teams/${team}/coordinator`, body);
    expect((await put({ enabled: true, profileId: other.profileId })).status, "another space's profile").toBe(400);
    expect((await put({ enabled: true })).status, "on without a profile").toBe(400);
    expect((await put({ runsPerMonth: 0 })).status).toBe(400);
    expect((await put({ colour: "red" })).status).toBe(400);
    expect((await put({ enabled: true, profileId }, HOST, managed, randomUUID())).status).toBe(404);
    expect(await put({ enabled: true, profileId }, "Bearer not-the-hosts-token-0000000000000000")).toEqual({ status: 401, body: { error: "Invalid token" } });
    expect(await put({ enabled: true, profileId }, HOST, open)).toEqual({ status: 401, body: { error: "Invalid token" } });
    expect((await request(managed, other.admin, "GET", `/teams/${teamId}/coordinator`)).status).toBe(404);
    expect((await request(managed, other.admin, "GET", `/teams/${other.teamId}/coordinator`)).body).toMatchObject({ enabled: false, agentId: null });
  });
});

describe("a session started by the host's trigger (ADR 0010, rule 5; requirement 0004)", () => {
  it("HM7: a person starting a session by hand is refused; the host's trigger carries their first message, sealed, and names them as its owner; the session shows it as theirs and the model reads it as a person's", async () => {
    const { teamId, admin, member, agentId } = await team();
    expect(await request(managed, member, "POST", `/teams/${teamId}/agents/${agentId}/sessions`, { message: "Book invoice 7." })).toEqual({ status: 403, body: MANAGED_BY_HOST });
    const reference = randomUUID();
    const started = await trigger(managed, teamId, agentId, { event: "session.started", reference, message: { userId: member.id, text: "Book invoice 7, please." } });
    expect(started).toMatchObject({ status: 202, body: { duplicate: false, queued: false } });
    const { sessionId } = started.body as { sessionId: string };
    expect(await trigger(managed, teamId, agentId, { event: "session.started", reference, message: { userId: member.id, text: "Book invoice 7, please." } })).toMatchObject({ status: 200, body: { sessionId, duplicate: true } });
    const session = (await request(managed, member, "GET", `/teams/${teamId}/sessions/${sessionId}`)).body;
    expect(session).toMatchObject({ ownerUserIds: [member.id], startedByUserId: member.id });
    const sealed = await inTeam(w.db, teamId, (tx) => tx.query<{ body: string }>("SELECT body::text FROM triggers WHERE session_id = $1", [sessionId]));
    expect(sealed.rows[0]!.body).not.toContain("invoice 7");

    // Messages in the session stay people's.
    expect((await request(managed, admin, "POST", `/teams/${teamId}/sessions/${sessionId}/messages`, { message: "And invoice 8." })).status).toBe(202);
    w.anthropic.script(say("Booked both."), say("Summary."));
    await w.tick();
    expect(sentTo(w.anthropic, 0)).toContain("A message from a person of the team");
    expect(sentTo(w.anthropic, 0)).toContain("Book invoice 7, please.");
    expect(sentTo(w.anthropic, 0)).not.toContain("New work: session.started");

    const items = (await request(managed, member, "GET", `/teams/${teamId}/sessions/${sessionId}/history`)).body.items as { kind: string; userId?: string; text?: string; action?: string }[];
    expect(items.filter((i) => i.kind === "message").map((i) => [i.userId, i.text])).toEqual([
      [member.id, "Book invoice 7, please."],
      [admin.id, "And invoice 8."],
    ]);
    expect(items.filter((i) => i.kind === "activity").map((i) => [i.action, i.userId])).toEqual([
      ["started", member.id],
      ["message", admin.id],
    ]);
    expect(items.some((i) => i.kind === "event"), "no host event").toBe(false);

    // Owners the trigger names are the session's; a personal agent's session keeps its owner.
    const named = await trigger(managed, teamId, agentId, { message: { userId: member.id, text: "Book invoice 9." }, ownerUserIds: [admin.id] });
    expect((await w.store.forTeam(teamId).findSession(named.body.sessionId))!.ownerUserIds).toEqual([admin.id]);
  });

  it("HM7, OR6: the organization's admin, no member of the team, starts a session through the host as theirs and is named as who acted. Negative: once the grant is gone neither is taken", async () => {
    const { teamId, outsider, agentId } = await team();
    await w.db.query("INSERT INTO directory.organization_admins (organization_id, user_id, granted_at) VALUES ($1, $2, now())", [await w.organizationOf(teamId), outsider.id]);
    const started = await trigger(managed, teamId, agentId, { event: "session.started", message: { userId: outsider.id, text: "Book invoice 7." } });
    expect(started.status).toBe(202);
    const sessionId = started.body.sessionId as string;
    expect((await request(managed, outsider, "GET", `/teams/${teamId}/sessions/${sessionId}`)).body).toMatchObject({ ownerUserIds: [outsider.id], startedByUserId: outsider.id });
    expect((await trigger(managed, teamId, agentId, { event: "approval.decided", sessionId, actorUserId: outsider.id })).status).toBeLessThan(300);
    await w.db.query("DELETE FROM directory.organization_admins WHERE user_id = $1", [outsider.id]);
    expect((await trigger(managed, teamId, agentId, { message: { userId: outsider.id, text: "Again." } })).status).toBe(400);
    expect((await trigger(managed, teamId, agentId, { event: "approval.decided", sessionId, actorUserId: outsider.id })).status).toBe(400);
  });

  it("negative (HM7): a message from no member of the team, an empty or malformed one, one beside a body, sources, an actor, a session or an instruction, and one while the host does not manage sessions are 400 and start nothing", async () => {
    const { teamId, member, outsider, agentId } = await team();
    const other = await team();
    const before = (await w.store.forTeam(teamId).listSessions()).length;
    const text = "Book invoice 7.";
    const session = (await trigger(managed, teamId, agentId)).body.sessionId as string;
    for (const [what, extra] of [
      ["an outsider", { message: { userId: outsider.id, text } }],
      ["another team's member", { message: { userId: other.member.id, text } }],
      ["an unknown user", { message: { userId: randomUUID(), text } }],
      ["an empty text", { message: { userId: member.id, text: "   " } }],
      ["a text that is no string", { message: { userId: member.id, text: 7 } }],
      ["no user", { message: { text } }],
      ["a string", { message: text }],
      ["another field", { message: { userId: member.id, text, role: "admin" } }],
      ["a body", { message: { userId: member.id, text }, body: { task: 7 } }],
      ["sources", { message: { userId: member.id, text }, sources: [] }],
      ["an actor", { message: { userId: member.id, text }, actorUserId: member.id }],
      ["a session", { message: { userId: member.id, text }, sessionId: session }],
      ["an instruction", { message: { userId: member.id, text }, instruction: "Sort invoices into Accounting." }],
    ] as const) expect((await trigger(managed, teamId, agentId, extra)).status, what).toBe(400);
    expect((await trigger(open, teamId, agentId, { message: { userId: member.id, text } })).status, "sessions not managed").toBe(400);
    expect((await trigger(agentsOnly, teamId, agentId, { message: { userId: member.id, text } })).status, "sessions not managed").toBe(400);
    expect((await w.store.forTeam(teamId).listSessions()).length).toBe(before + 1);
  });
});

describe("a team's hold (ADR 0010, rule 6; requirement 0004)", () => {
  /** The answer for a team held by the host since `host` and manually since `manual` by the directory's user `by` (null: not). */
  const holdOf = (host: string | null, manual: string | null, by: string | null = null) => {
    const since = [host, manual].filter((at) => at !== null).sort()[0] ?? null;
    return { held: since !== null, since, host: { held: host !== null, since: host }, manual: { held: manual !== null, since: manual, by } };
  };
  const NOT_HELD = holdOf(null, null);

  it("HM9: the host sets and lifts its hold, an installation admin the manual hold; the team's members and installation admins read both, whatever the host manages", async () => {
    const { teamId, admin, member } = await team();
    const root = await person([ROOT_ROLE]);
    expect(await request(open, member, "GET", `/teams/${teamId}/hold`)).toEqual({ status: 200, body: NOT_HELD });
    const first = w.at.toISOString();
    const held = await request(open, HOST, "PUT", `/teams/${teamId}/hold`, { held: true });
    expect(held).toEqual({ status: 200, body: holdOf(first, null) });
    w.advance(60_000);
    expect((await request(open, HOST, "PUT", `/teams/${teamId}/hold`, { held: true })).body, "set twice keeps the first time").toEqual(held.body);
    expect((await request(open, member, "GET", `/teams/${teamId}/hold`)).body).toEqual(held.body);
    expect((await request(open, root, "GET", `/teams/${teamId}/hold`)).body).toEqual(held.body);
    expect(await request(open, HOST, "PUT", `/teams/${teamId}/hold`, { held: false })).toEqual({ status: 200, body: NOT_HELD });
    const manual = w.at.toISOString();
    expect(await request(open, root, "PUT", `/teams/${teamId}/hold`, { held: true })).toEqual({ status: 200, body: holdOf(null, manual, root.id) });
    w.advance(60_000);
    expect((await request(open, root, "PUT", `/teams/${teamId}/hold`, { held: true })).body, "set twice keeps the first time").toEqual(holdOf(null, manual, root.id));
    expect((await request(open, admin, "GET", `/teams/${teamId}/hold`)).body).toEqual(holdOf(null, manual, root.id));
    expect(await request(open, root, "PUT", `/teams/${teamId}/hold`, { held: false })).toEqual({ status: 200, body: NOT_HELD });
    // Whatever the host manages (every kind listed): the host's call, and an installation admin's.
    expect((await request(managed, HOST, "PUT", `/teams/${teamId}/hold`, { held: true })).body, "the host, whatever it manages").toEqual(holdOf(w.at.toISOString(), null));
    expect((await request(managed, root, "PUT", `/teams/${teamId}/hold`, { held: true })).body, "an installation admin, whatever the host manages").toEqual(holdOf(w.at.toISOString(), w.at.toISOString(), root.id));
    expect((await request(managed, member, "GET", `/teams/${teamId}/hold`)).body).toEqual(holdOf(w.at.toISOString(), w.at.toISOString(), root.id));
    expect((await request(managed, root, "PUT", `/teams/${teamId}/hold`, { held: false })).body).toEqual(holdOf(w.at.toISOString(), null));
    expect((await request(managed, HOST, "PUT", `/teams/${teamId}/hold`, { held: false })).body).toEqual(NOT_HELD);
    // The server as its entry point wires it, `hostManages` listing every kind.
    const told: WorkEvent[] = [];
    const server = createServer({ db: w.db, keyWrapper: localKeyWrapper(randomBytes(32)), publicUrl: "http://127.0.0.1:9", oidc: { issuer: issuer.url, audience: AUDIENCE }, senders: hostTokenSender(HOST_TOKEN), hostManages: MANAGED_KINDS, now: () => w.at, notifier: { notify: (event) => void told.push(event) } });
    expect((await request(server.app, root, "PUT", `/teams/${teamId}/hold`, { held: true })).body).toEqual(holdOf(null, w.at.toISOString(), root.id));
    expect((await request(server.app, HOST, "PUT", `/teams/${teamId}/hold`, { held: true })).body).toEqual(holdOf(w.at.toISOString(), w.at.toISOString(), root.id));
    expect((await request(server.app, root, "PUT", `/teams/${teamId}/hold`, { held: false })).body).toEqual(holdOf(w.at.toISOString(), null));
    expect((await request(server.app, HOST, "PUT", `/teams/${teamId}/hold`, { held: false })).body).toEqual(NOT_HELD);
    expect(told, "the entry point hands its notifier to the API (HM14)").toEqual([
      { type: "hold.set", teamId, hold: "manual", userId: root.id },
      { type: "hold.lifted", teamId, hold: "manual", userId: root.id },
    ]);
  });

  it("HM14: a manual hold names the installation admin who set it, in the hold's answer too, and each change is announced to the host with the admin who made it; negative: a repeat, the host's own hold and a refused call announce nothing, and the host's hold names no one", async () => {
    const { teamId, admin } = await team();
    const root = await person([ROOT_ROLE]);
    const announced = () => w.events.filter((event) => (event.type === "hold.set" || event.type === "hold.lifted") && event.teamId === teamId);
    const heldBy = async () =>
      (await inTeam(w.db, teamId, (tx) => tx.query<{ kind: string; held_by: string | null }>("SELECT kind, held_by FROM agent_server.team_holds WHERE team_id = $1 ORDER BY kind", [teamId]))).rows;

    expect((await request(open, HOST, "PUT", `/teams/${teamId}/hold`, { held: true })).status).toBe(200);
    expect(await heldBy(), "the host's hold names no one").toEqual([{ kind: "host", held_by: null }]);
    expect((await request(open, root, "PUT", `/teams/${teamId}/hold`, { held: true })).status).toBe(200);
    expect(await heldBy()).toEqual([
      { kind: "host", held_by: null },
      { kind: "manual", held_by: root.id },
    ]);
    expect(announced()).toEqual([{ type: "hold.set", teamId, hold: "manual", userId: root.id }]);
    expect((await request(open, root, "GET", `/teams/${teamId}/hold`)).body, "the hold's answer names who set it").toMatchObject({ manual: { held: true, by: root.id }, host: { held: true } });

    // Negative: a repeat by another admin keeps the first setter and announces nothing.
    const other = await person([ROOT_ROLE]);
    expect((await request(open, other, "PUT", `/teams/${teamId}/hold`, { held: true })).body.manual).toMatchObject({ by: root.id });
    expect(await heldBy()).toEqual([
      { kind: "host", held_by: null },
      { kind: "manual", held_by: root.id },
    ]);
    // Negative: the host's own set and lift, and refused calls, announce nothing.
    expect((await request(open, HOST, "PUT", `/teams/${teamId}/hold`, { held: false })).status).toBe(200);
    expect((await request(open, HOST, "PUT", `/teams/${teamId}/hold`, { held: true })).status).toBe(200);
    expect((await request(open, admin, "PUT", `/teams/${teamId}/hold`, { held: false })).status).toBe(403);
    expect((await request(open, root, "PUT", `/teams/${teamId}/hold`, { held: "no" })).status).toBe(400);
    expect(announced()).toHaveLength(1);

    expect((await request(open, other, "PUT", `/teams/${teamId}/hold`, { held: false })).status).toBe(200);
    expect(announced().at(-1), "the lift names who lifted it").toEqual({ type: "hold.lifted", teamId, hold: "manual", userId: other.id });
    expect((await request(open, root, "PUT", `/teams/${teamId}/hold`, { held: false })).status, "lifted twice").toBe(200);
    expect(announced()).toHaveLength(2);
    expect(await heldBy()).toEqual([{ kind: "host", held_by: null }]);
  });

  it("HM13: the two holds are each their own side's: the team is held while either is set, since the earlier; the host's lift leaves a manual hold, an installation admin's lift the host's", async () => {
    const { teamId, member } = await team();
    const root = await person([ROOT_ROLE]);
    const manual = w.at.toISOString();
    expect((await request(open, root, "PUT", `/teams/${teamId}/hold`, { held: true })).body).toEqual(holdOf(null, manual, root.id));
    w.advance(60_000);
    const host = w.at.toISOString();
    expect((await request(open, HOST, "PUT", `/teams/${teamId}/hold`, { held: true })).body, "since the earlier").toEqual(holdOf(host, manual, root.id));
    // Negative: the host never lifts a manual hold; the team stays held.
    expect((await request(open, HOST, "PUT", `/teams/${teamId}/hold`, { held: false })).body).toEqual(holdOf(null, manual, root.id));
    expect((await request(open, member, "GET", `/teams/${teamId}/hold`)).body).toMatchObject({ held: true, since: manual });
    expect(await w.store.forTeam(teamId).held()).toBe(manual);
    expect((await request(open, HOST, "PUT", `/teams/${teamId}/hold`, { held: true })).body).toEqual(holdOf(host, manual, root.id));
    // Negative: an installation admin never lifts the host's hold; the team stays held.
    expect((await request(open, root, "PUT", `/teams/${teamId}/hold`, { held: false })).body).toEqual(holdOf(host, null));
    expect((await request(open, member, "GET", `/teams/${teamId}/hold`)).body).toMatchObject({ held: true, since: host });
    expect(await w.store.forTeam(teamId).held()).toBe(host);
    expect((await request(open, root, "PUT", `/teams/${teamId}/hold`, { held: false })).body, "lifted twice").toEqual(holdOf(host, null));
    expect((await request(open, HOST, "PUT", `/teams/${teamId}/hold`, { held: false })).body).toEqual(NOT_HELD);
    expect(await w.store.forTeam(teamId).held()).toBeNull();
  });

  it("negative (HM9, HM13): a team's admin or member 403, an outsider 404, no credential 401; a malformed body 400; a team the directory lacks 404; another team is never held by either hold", async () => {
    const { teamId, admin, member, outsider } = await team();
    const other = await team();
    const root = await person([ROOT_ROLE]);
    const put = (who: Person | string | undefined, body: unknown = { held: true }, team = teamId, app = open) => request(app, who, "PUT", `/teams/${team}/hold`, body);
    for (const app of [open, managed]) {
      expect(await put(admin, { held: true }, teamId, app)).toEqual({ status: 403, body: { error: "Installation admin required" } });
      expect(await put(member, { held: false }, teamId, app)).toEqual({ status: 403, body: { error: "Installation admin required" } });
      expect((await put(outsider, { held: true }, teamId, app)).status).toBe(404);
      expect((await put(undefined, { held: true }, teamId, app)).status).toBe(401);
    }
    expect((await request(open, outsider, "GET", `/teams/${teamId}/hold`)).status).toBe(404);
    expect((await request(open, undefined, "GET", `/teams/${teamId}/hold`)).status).toBe(401);
    for (const body of [{}, { held: "yes" }, { held: null }, { held: true, reason: "plan" }, { held: true, kind: "host" }, { held: false, kind: "manual" }, []]) {
      expect((await put(HOST, body)).status, JSON.stringify(body)).toBe(400);
      expect((await put(root, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await put(HOST, { held: true }, randomUUID())).status).toBe(404);
    expect((await put(root, { held: true }, randomUUID())).status).toBe(404);
    expect((await request(open, root, "GET", `/teams/${randomUUID()}/hold`)).status).toBe(404);
    expect((await request(open, member, "GET", `/teams/${teamId}/hold`)).body, "nothing set by a refusal").toEqual(NOT_HELD);
    expect((await put(HOST, { held: true }, other.teamId)).status).toBe(200);
    expect((await put(root, { held: true }, other.teamId)).status).toBe(200);
    expect((await request(open, member, "GET", `/teams/${teamId}/hold`)).body, "another team's holds are its own").toEqual(NOT_HELD);
    expect(await w.store.forTeam(teamId).held()).toBeNull();
    // Another team's lifts reach neither of this team's holds.
    expect((await put(HOST, { held: true })).status).toBe(200);
    expect((await put(root, { held: true })).status).toBe(200);
    expect((await put(HOST, { held: false }, other.teamId)).body).toEqual(holdOf(null, w.at.toISOString(), root.id));
    expect((await put(root, { held: false }, other.teamId)).body).toEqual(NOT_HELD);
    expect((await request(open, member, "GET", `/teams/${teamId}/hold`)).body).toEqual(holdOf(w.at.toISOString(), w.at.toISOString(), root.id));
  });

  it("HM10: while held no run of the team starts: a trigger, a message, an answer and a decided approval leave their runs queued, another team works on, and once lifted they go on", async () => {
    w.hostTools.push({ name: "send_mail", answer: () => ({ task: {} }) });
    const { teamId, admin, member, agentId } = await team();
    const other = await team();
    // Before the hold: a session waiting on a question, one waiting on a held mail, one idle.
    const asking = (await trigger(open, teamId, agentId)).body.sessionId as string;
    w.anthropic.script(call("ask_person", { question: "Which ledger?" }));
    await w.tick();
    const sending = (await trigger(open, teamId, agentId)).body.sessionId as string;
    w.anthropic.script(call("send_mail", {}));
    await w.tick();
    const idle = (await trigger(open, teamId, agentId)).body.sessionId as string;
    w.anthropic.script(say("Done."), say("Summary."));
    await w.tick();
    const last = async (sessionId: string) => (await w.store.forTeam(teamId).listRuns({ sessionId })).at(-1)!;
    expect(await last(asking)).toMatchObject({ state: "input_required" });
    const taskId = ((await last(sending)).waitingOn as { taskId: string }).taskId;
    expect(await last(idle)).toMatchObject({ state: "completed" });

    expect((await request(open, HOST, "PUT", `/teams/${teamId}/hold`, { held: true })).status).toBe(200);
    w.anthropic.requests.splice(0);
    const fresh = (await trigger(open, teamId, agentId)).body.sessionId as string;
    expect((await request(open, member, "POST", `/teams/${teamId}/sessions/${idle}/messages`, { message: "And invoice 8." })).status).toBe(202);
    const { question } = (await request(open, admin, "GET", `/teams/${teamId}/sessions/${asking}`)).body;
    expect((await request(open, admin, "POST", `/teams/${teamId}/questions/${question.id}/answer`, { answer: "Ledger A" })).status).toBe(200);
    w.host.settle(taskId, { status: "completed", result: { text: "Sent." } });
    expect((await trigger(open, teamId, agentId, { event: "approval.decided", reference: taskId, sessionId: sending })).status).toBe(202);
    const theirs = (await trigger(open, other.teamId, other.agentId)).body.sessionId as string;
    w.anthropic.script(say("Theirs done."), say("Summary."));
    w.advance(60_000);
    await w.tick();
    await w.tick();
    for (const sessionId of [fresh, idle, asking, sending]) expect(await last(sessionId), sessionId).toMatchObject({ state: "queued" });
    expect((await w.store.forTeam(other.teamId).listRuns({ sessionId: theirs })).at(-1), "another team works on").toMatchObject({ state: "completed" });
    expect(w.anthropic.requests.filter((r) => r.route === "claude-api"), "only the other team's calls").toHaveLength(2);
    expect(w.host.requests.filter((r) => r.body?.method === "tasks/get" && r.body?.params?.["taskId"] === taskId), "the task is not polled").toHaveLength(0);
    // Reading stays.
    expect((await request(open, member, "GET", `/teams/${teamId}/sessions/${fresh}`)).body).toMatchObject({ status: "queued" });

    expect((await request(open, HOST, "PUT", `/teams/${teamId}/hold`, { held: false })).status).toBe(200);
    w.anthropic.script(say("Fresh done."), say("Summary."), say("Idle done."), say("Summary."), say("Asking done."), say("Summary."), say("Sending done."), say("Summary."));
    // Three at a time, the agent's cap of active sessions.
    await w.tick();
    await w.tick();
    for (const sessionId of [fresh, idle, asking, sending]) expect(await last(sessionId), sessionId).toMatchObject({ state: "completed" });
  });
});
