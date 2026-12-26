import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApiApp } from "../../src/server/api.js";
import { createDirectoryApp } from "../../src/server/directory-api.js";
import { createOidcVerifier } from "../../src/server/oidc.js";
import { hostTokenSender } from "../../src/server/senders.js";
import { DEFAULT_SESSION_SETTINGS } from "../../src/session-settings.js";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../src/testing/index.js";
import { call, HOST_TOKEN, say, startWorld, type World } from "../support/world.js";

/**
 * A team's sessions as one page (requirement 0004, AS17–AS23): the session
 * settings, a personal agent's sessions and owners, the history read,
 * who acted, the list's filters and paging, and a session's labels. A real
 * loopback OIDC issuer, PGlite, the runner over a fake Anthropic API and the
 * world's fake host MCP service.
 */

const AUDIENCE = "https://agents.example.test";
const ROOT_ROLE = "agent-server-admin";
const CANARY = `canary-${randomUUID()}`;
let w: World;
let issuer: FakeOidcIssuer;
let app: Hono;

beforeAll(async () => {
  w = await startWorld();
  issuer = await startFakeOidcIssuer();
  const verify = createOidcVerifier({ issuer: issuer.url, audience: AUDIENCE, rolesClaim: "groups", adminRole: ROOT_ROLE });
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
  for (const { id } of await w.directory.allTeams())
    for (const run of await w.store.forTeam(id).listRuns({ states: ["queued", "working", "input_required", "auth_required"] })) await w.work.stopRun(id, run.id);
  await w.sessionSettings.setInstallation(DEFAULT_SESSION_SETTINGS);
  w.anthropic.reset();
  w.anthropic.requests.splice(0);
  w.hostTools.splice(0);
});

interface Person {
  token: string;
  id: string;
}
const answers: string[] = [];
async function request(who: Person | string | undefined, method: string, path: string, body?: unknown) {
  const token = typeof who === "string" ? who : who?.token;
  const response = await app.request(path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  answers.push(text);
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}
async function person(groups: string[] = []): Promise<Person> {
  const token = issuer.token({ sub: randomUUID(), aud: AUDIENCE, email: `${randomUUID()}@example.test`, email_verified: true, groups });
  return { token, id: (await request(token, "GET", "/me")).body.user.id };
}
/** A team with an admin, two members, an outsider, a profile on the fake model and a team agent. */
async function team() {
  const [admin, member, other, outsider] = [await person(), await person(), await person(), await person()];
  const teamId = (await request(admin, "POST", "/teams", { name: "Finance" })).body.id as string;
  for (const who of [member, other]) expect((await request(admin, "POST", `/teams/${teamId}/members`, { userId: who.id, role: "member" })).status).toBe(204);
  const profile = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { name: "Claude", provider: "claude-api", model: "claude-sonnet-5-5", apiKey: w.anthropic.apiKey });
  const agentId = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk", profileId: profile.body.id })).body.id as string;
  return { teamId, admin, member, other, outsider, agentId, profileId: profile.body.id as string };
}
const start = async (who: Person, teamId: string, agentId: string, message = "Book invoice 7.") =>
  (await request(who, "POST", `/teams/${teamId}/agents/${agentId}/sessions`, { message })).body.sessionId as string;
const trigger = (teamId: string, agentId: string, extra: Record<string, unknown> = {}) => request(HOST_TOKEN, "POST", "/triggers", { teamId, agentId, event: "task.assigned", reference: randomUUID(), ...extra });
const history = (who: Person, teamId: string, sessionId: string, query = "") => request(who, "GET", `/teams/${teamId}/sessions/${sessionId}/history${query}`);
const list = (who: Person, teamId: string, query = "") => request(who, "GET", `/teams/${teamId}/sessions${query}`);
const ids = (body: { sessions: { id: string }[] }) => body.sessions.map((s) => s.id);
/** An answer whose text comes before its one tool call. */
const textAndCall = (text: string, name: string, input: Record<string, unknown>) => {
  const message = call(name, input);
  return { ...message, content: [{ type: "text", text }, ...message.content] };
};

describe("session settings (requirement 0004)", () => {
  it("AS17: the installation holds a default and whether teams may override each setting; a team's admins override it while allowed; a stored override is kept but not applied while not", async () => {
    const { teamId, admin, member } = await team();
    const root = await person([ROOT_ROLE]);
    expect(await request(root, "GET", "/session-settings")).toMatchObject({ status: 200, body: { toolDetails: { default: "names", teamOverride: true }, personalSessions: { default: "owner", teamOverride: true } } });
    expect((await request(member, "GET", `/teams/${teamId}/session-settings`)).body).toEqual({
      toolDetails: { value: "names", default: "names", override: null, overridable: true },
      personalSessions: { value: "owner", default: "owner", override: null, overridable: true },
      maxActiveSessions: { value: 3, default: 3, override: null, overridable: true },
    });
    expect(await request(admin, "PUT", `/teams/${teamId}/session-settings`, { toolDetails: "owners" })).toMatchObject({ status: 200, body: { toolDetails: { value: "owners", override: "owners", overridable: true } } });
    expect((await request(member, "GET", `/teams/${teamId}/session-settings`)).body.toolDetails.value).toBe("owners");

    const installation = { toolDetails: { default: "team", teamOverride: false }, personalSessions: { default: "team", teamOverride: true } };
    // A setting left out keeps what is stored.
    expect(await request(root, "PUT", "/session-settings", installation)).toEqual({ status: 200, body: { ...installation, maxActiveSessions: { default: 3, teamOverride: true } } });
    expect((await request(member, "GET", `/teams/${teamId}/session-settings`)).body).toEqual({
      toolDetails: { value: "team", default: "team", override: "owners", overridable: false },
      personalSessions: { value: "team", default: "team", override: null, overridable: true },
      maxActiveSessions: { value: 3, default: 3, override: null, overridable: true },
    });
    expect(await request(admin, "PUT", `/teams/${teamId}/session-settings`, { toolDetails: "names" })).toEqual({ status: 409, body: { error: "Not overridable" } });
    expect(await request(admin, "PUT", `/teams/${teamId}/session-settings`, { toolDetails: "names", personalSessions: "owner" }), "nothing of a refused write is kept").toMatchObject({ status: 409 });
    expect((await request(member, "GET", `/teams/${teamId}/session-settings`)).body.personalSessions.value).toBe("team");
    expect((await request(admin, "PUT", `/teams/${teamId}/session-settings`, { personalSessions: "owner" })).body.personalSessions).toEqual({ value: "owner", default: "team", override: "owner", overridable: true });
    // Clearing an override is always allowed, an ignored one included.
    expect((await request(admin, "PUT", `/teams/${teamId}/session-settings`, { toolDetails: null, personalSessions: null })).body).toEqual({
      toolDetails: { value: "team", default: "team", override: null, overridable: false },
      personalSessions: { value: "team", default: "team", override: null, overridable: true },
      maxActiveSessions: { value: 3, default: 3, override: null, overridable: true },
    });

  });

  it("AS27: an agent works at most the session settings' active sessions, the team's number over the installation's, its own over both; while the installation fixes the number it is the most anyone gets, a lower number of the team's or the agent's still applying", async () => {
    const { teamId, admin, member } = await team();
    const other = await team();
    const root = await person([ROOT_ROLE]);
    const agent = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk" })).body;
    const second = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Second" })).body;
    const theirs = (await request(other.admin, "POST", `/teams/${other.teamId}/agents`, { name: "Clerk" })).body;
    const capOf = async (who: Person, team: string, id: string) => (await request(who, "GET", `/teams/${team}/agents/${id}`)).body.effective.maxActiveSessions;
    expect((await request(root, "PUT", "/session-settings", { maxActiveSessions: { default: 2, teamOverride: true } })).body.maxActiveSessions).toEqual({ default: 2, teamOverride: true });
    expect(await capOf(member, teamId, agent.id)).toBe(2);
    expect((await request(admin, "PUT", `/teams/${teamId}/session-settings`, { maxActiveSessions: 4 })).body.maxActiveSessions).toEqual({ value: 4, default: 2, override: 4, overridable: true });
    expect(await capOf(member, teamId, agent.id)).toBe(4);
    expect(await capOf(other.admin, other.teamId, theirs.id), "one team's number is not another's").toBe(2);
    expect((await request(admin, "PATCH", `/teams/${teamId}/agents/${agent.id}`, { version: 1, maxActiveSessions: 1 })).body.effective.maxActiveSessions).toBe(1);

    // Fixed by the installation at 3: the team's 4 is kept and 3 applies; the agent's lower 1 still applies.
    await request(root, "PUT", "/session-settings", { maxActiveSessions: { default: 3, teamOverride: false } });
    expect((await request(member, "GET", `/teams/${teamId}/session-settings`)).body.maxActiveSessions).toEqual({ value: 3, default: 3, override: 4, overridable: false });
    expect((await request(member, "GET", `/teams/${teamId}/agents/${agent.id}`)).body).toMatchObject({ maxActiveSessions: 1, effective: { maxActiveSessions: 1 } });
    expect(await capOf(member, teamId, second.id)).toBe(3);
    // An agent's own number above it is kept, 3 applies.
    expect((await request(admin, "PATCH", `/teams/${teamId}/agents/${second.id}`, { version: 1, maxActiveSessions: 9 })).body).toMatchObject({ maxActiveSessions: 9, effective: { maxActiveSessions: 3 } });
    expect((await request(admin, "PATCH", `/teams/${teamId}/agents/${second.id}`, { version: 2, maxActiveSessions: null })).status).toBe(200);
    // The team may still name a number up to it, which its agents follow.
    expect((await request(admin, "PUT", `/teams/${teamId}/session-settings`, { maxActiveSessions: 2 })).body.maxActiveSessions).toEqual({ value: 2, default: 3, override: 2, overridable: false });
    expect(await capOf(member, teamId, second.id)).toBe(2);
    // An agent's own number above the fixed one is applied up to it, not replaced by the team's lower 2.
    expect((await request(admin, "PATCH", `/teams/${teamId}/agents/${second.id}`, { version: 3, maxActiveSessions: 9 })).body).toMatchObject({ maxActiveSessions: 9, effective: { maxActiveSessions: 3 } });
    expect((await request(admin, "PUT", `/teams/${teamId}/session-settings`, { maxActiveSessions: 3 })).status, "the installation's number itself").toBe(200);
  });

  it("negative (AS27): while the installation fixes the number, a team's number above it is 409 and nothing is written", async () => {
    const { teamId, admin, member } = await team();
    const root = await person([ROOT_ROLE]);
    await request(root, "PUT", "/session-settings", { maxActiveSessions: { default: 3, teamOverride: false } });
    expect(await request(admin, "PUT", `/teams/${teamId}/session-settings`, { maxActiveSessions: 4 })).toEqual({ status: 409, body: { error: "Not overridable" } });
    expect((await request(member, "GET", `/teams/${teamId}/session-settings`)).body.maxActiveSessions).toEqual({ value: 3, default: 3, override: null, overridable: false });
  });

  it("negative (AS27): a team's number below 1, above 100 or not an integer is 400 and nothing is written; a member sets none (403)", async () => {
    const { teamId, admin, member } = await team();
    for (const value of [0, 101, 2.5, "3", true]) expect((await request(admin, "PUT", `/teams/${teamId}/session-settings`, { maxActiveSessions: value })).status, JSON.stringify(value)).toBe(400);
    expect((await request(member, "PUT", `/teams/${teamId}/session-settings`, { maxActiveSessions: 2 })).status).toBe(403);
    expect((await request(member, "GET", `/teams/${teamId}/session-settings`)).body.maxActiveSessions).toEqual({ value: 3, default: 3, override: null, overridable: true });
  });

  it("negative (AS17): only installation admins read and set the installation's settings; only a team's admins its overrides; unknown settings and values are 400; a non-member sees nothing; one team's override is not another's", async () => {
    const { teamId, admin, member, outsider } = await team();
    const other = await team();
    const root = await person([ROOT_ROLE]);
    for (const who of [admin, member]) {
      expect(await request(who, "GET", "/session-settings")).toEqual({ status: 403, body: { error: "Installation admin required" } });
      expect((await request(who, "PUT", "/session-settings", DEFAULT_SESSION_SETTINGS)).status).toBe(403);
    }
    const whole = { toolDetails: { default: "team", teamOverride: true }, personalSessions: { default: "owner", teamOverride: false } };
    for (const body of [
      { ...whole, colour: { default: "red", teamOverride: true } },
      { ...whole, toolDetails: { default: "everything", teamOverride: true } },
      { ...whole, maxActiveSessions: { default: 0, teamOverride: true } },
      { ...whole, maxActiveSessions: { default: 101, teamOverride: true } },
      { ...whole, maxActiveSessions: { default: 2.5, teamOverride: true } },
      { ...whole, maxActiveSessions: { default: "3", teamOverride: true } },
      { ...whole, personalSessions: { default: "owner", teamOverride: "no" } },
      { ...whole, personalSessions: { default: "owner", teamOverride: false, extra: 1 } },
      { ...whole, personalSessions: "owner" },
      [],
    ])
      expect((await request(root, "PUT", "/session-settings", body)).status, JSON.stringify(body)).toBe(400);
    expect((await request(root, "GET", "/session-settings")).body).toEqual(DEFAULT_SESSION_SETTINGS);

    expect(await request(member, "PUT", `/teams/${teamId}/session-settings`, { toolDetails: "team" })).toEqual({ status: 403, body: { error: "Team admin required" } });
    for (const who of [outsider, root]) {
      expect(await request(who, "GET", `/teams/${teamId}/session-settings`)).toEqual({ status: 404, body: { error: "Team not found" } });
      expect((await request(who, "PUT", `/teams/${teamId}/session-settings`, { toolDetails: "team" })).status).toBe(404);
    }
    for (const body of [{ colour: "red" }, { toolDetails: "everything" }, { personalSessions: "owners" }, { toolDetails: 1 }, []])
      expect((await request(admin, "PUT", `/teams/${teamId}/session-settings`, body)).status, JSON.stringify(body)).toBe(400);
    expect(await request(other.admin, "PUT", `/teams/${other.teamId}/session-settings`, { toolDetails: "team" })).toMatchObject({ status: 200 });
    expect((await request(member, "GET", `/teams/${teamId}/session-settings`)).body.toolDetails).toEqual({ value: "names", default: "names", override: null, overridable: true });
  });
});

describe("a personal agent's sessions (requirement 0004)", () => {
  it("AS18: a personal agent's session has exactly its agent's owner as owner, whoever started it; its owners are not changed (409)", async () => {
    const { teamId, admin, member, profileId } = await team();
    await request(admin, "PUT", `/teams/${teamId}/session-settings`, { personalSessions: "team" });
    const helper = (await request(member, "POST", `/teams/${teamId}/agents`, { name: "Helper", personal: true, profileId })).body.id as string;
    const asked = (await request(admin, "POST", `/teams/${teamId}/agents/${helper}/sessions`, { message: "Find the minutes.", ownerUserIds: [admin.id] })).body.sessionId as string;
    const pushed = (await trigger(teamId, helper, { ownerUserIds: [admin.id] })).body.sessionId as string;
    for (const sessionId of [asked, pushed]) {
      const path = `/teams/${teamId}/sessions/${sessionId}`;
      const session = (await request(member, "GET", path)).body;
      expect(session.ownerUserIds).toEqual([member.id]);
      for (const who of [member, admin]) expect(await request(who, "PATCH", path, { version: session.version, ownerUserIds: [member.id, admin.id] })).toEqual({ status: 409, body: { error: "Owners fixed" } });
      expect((await request(member, "GET", path)).body).toMatchObject({ ownerUserIds: [member.id], version: session.version });
    }
  });

  it("AS19: by default (personalSessions `owner`) a personal agent's sessions, runs, history, questions and messages are its owner's alone: everyone else, team admins too, gets 404 and the list leaves them out; host triggers are unaffected", async () => {
    const { teamId, admin, member, other, agentId, profileId } = await team();
    const helper = (await request(member, "POST", `/teams/${teamId}/agents`, { name: "Helper", personal: true, profileId })).body.id as string;
    const mine = await start(member, teamId, helper, "Sort my notes.");
    const shared = await start(other, teamId, agentId);
    w.anthropic.script(call("ask_person", { question: "Which notes?" }));
    await w.tick();
    const path = `/teams/${teamId}/sessions/${mine}`;
    const read = (await request(member, "GET", path)).body;
    expect(read.question).toMatchObject({ text: "Which notes?" });
    expect((await history(member, teamId, mine)).status).toBe(200);
    expect(ids((await list(member, teamId)).body)).toEqual(expect.arrayContaining([mine, shared]));
    expect((await request(member, "GET", `/teams/${teamId}/questions`)).body.questions.map((q: { sessionId: string }) => q.sessionId)).toEqual([mine]);

    for (const who of [admin, other]) {
      expect(await request(who, "GET", path)).toEqual({ status: 404, body: { error: "Session not found" } });
      expect((await history(who, teamId, mine)).status).toBe(404);
      expect((await request(who, "POST", `${path}/messages`, { message: "Peek." })).status).toBe(404);
      expect((await request(who, "PATCH", path, { version: read.version, ownerUserIds: [] })).status).toBe(404);
      expect((await request(who, "POST", `${path}/close`)).status).toBe(404);
      expect(await request(who, "POST", `/teams/${teamId}/runs/${read.runs[0].id}/stop`)).toEqual({ status: 404, body: { error: "Run not found" } });
      expect((await request(who, "POST", `/teams/${teamId}/questions/${read.question.id}/answer`, { answer: "These." })).status).toBe(404);
      expect((await request(who, "GET", `/teams/${teamId}/questions`)).body.questions).toEqual([]);
      const listed = (await list(who, teamId, "?state=all&limit=100")).body;
      expect(ids(listed)).toEqual([shared]);
      expect(listed).toMatchObject({ total: 1, counts: { open: 1, waiting: 0 } });
    }
    expect((await request(member, "GET", path)).body).toMatchObject({ state: "open", runs: [{ state: "input_required" }], question: { state: "open" } });
    // The host's triggers are unaffected.
    expect((await trigger(teamId, helper, { sessionId: mine })).status).toBe(202);
    // Under `team` every member reads it again.
    await request(admin, "PUT", `/teams/${teamId}/session-settings`, { personalSessions: "team" });
    expect((await request(admin, "GET", path)).status).toBe(200);
    expect(ids((await list(other, teamId)).body)).toEqual(expect.arrayContaining([mine, shared]));
  });
});

describe("a session's history (requirement 0004)", () => {
  it("AS20: the session's story as items, newest page first and oldest first within a page; tool calls by name only under `names`, a host trigger by its event alone (never its instruction, AS28)", async () => {
    const { teamId, admin, member, agentId } = await team();
    w.hostTools.push({ name: "read_invoice", readOnly: true, answer: (args) => ({ text: `Invoice ${String(args["id"])}: OUT-${CANARY} ${"x".repeat(5_000)}` }) });
    const sessionId = await start(member, teamId, agentId);
    w.advance(1_000);
    w.anthropic.script(textAndCall("Looking it up.", "read_invoice", { id: `IN-${CANARY}` }), say("Booked."), say("Summary one."));
    await w.tick();
    w.advance(1_000);
    expect((await trigger(teamId, agentId, { event: "task.updated", sessionId, body: { note: `BODY-${CANARY}` }, instruction: `INSTRUCTION-${CANARY}`, actorUserId: admin.id })).status).toBe(202);
    w.advance(1_000);
    w.anthropic.script(call("ask_person", { question: "Which ledger?" }));
    await w.tick();
    w.advance(1_000);
    const { question, runs } = (await request(member, "GET", `/teams/${teamId}/sessions/${sessionId}`)).body;
    expect((await request(member, "POST", `/teams/${teamId}/questions/${question.id}/answer`, { answer: "Ledger A" })).status).toBe(200);
    w.advance(1_000);
    w.anthropic.script(say("Done."), say("Summary two."));
    await w.tick();

    const all = await history(member, teamId, sessionId);
    expect(all.status).toBe(200);
    expect(all.body.nextCursor).toBeNull();
    const items = all.body.items;
    expect(items.map((i: { kind: string }) => i.kind)).toEqual(["activity", "message", "run", "text", "tool", "result", "activity", "event", "run", "question", "activity", "result"]);
    const [started, message, run1, text, tool, result1, acted, event, run2, asked, answered, result2] = items;
    expect(started).toEqual({ kind: "activity", at: expect.any(String), userId: member.id, action: "started" });
    expect(message).toMatchObject({ kind: "message", userId: member.id, text: "Book invoice 7.", truncated: false });
    expect(run1).toMatchObject({ kind: "run", id: runs[0].id, n: 1, cause: "trigger", state: "completed", stopReason: "final" });
    expect(text).toMatchObject({ kind: "text", runId: runs[0].id, text: "Looking it up." });
    expect(tool).toEqual({ kind: "tool", at: text.at, runId: runs[0].id, name: "read_invoice", details: "hidden" });
    expect(result1).toMatchObject({ kind: "result", runId: runs[0].id, text: "Booked." });
    expect(acted).toEqual({ kind: "activity", at: event.at, userId: admin.id, action: "host-action", event: "task.updated" });
    expect(event).toEqual({ kind: "event", at: expect.any(String), event: "task.updated" });
    expect(run2).toMatchObject({ kind: "run", n: 2, cause: "trigger", state: "completed" });
    expect(asked).toMatchObject({ kind: "question", id: question.id, runId: run2.id, text: "Which ledger?", state: "answered", answer: "Ledger A", answeredBy: member.id });
    expect(answered).toMatchObject({ kind: "activity", userId: member.id, action: "answered" });
    expect(result2).toMatchObject({ kind: "result", runId: run2.id, text: "Done." });
    const times = items.map((i: { at: string }) => i.at);
    expect([...times].sort()).toEqual(times);
    // Negative: neither the tool's input or answer nor the host trigger's body or instruction is in it (AS28), nor in the session.
    expect(JSON.stringify(all.body)).not.toContain(CANARY);
    expect(JSON.stringify((await request(member, "GET", `/teams/${teamId}/sessions/${sessionId}`)).body)).not.toContain(CANARY);

    // Paging: the newest page first, each page oldest first, until no cursor.
    const pages: unknown[][] = [];
    let cursor: string | null = "";
    while (cursor !== null) {
      const page: { status: number; body: { items: unknown[]; nextCursor: string | null } } = await history(member, teamId, sessionId, `?limit=5${cursor ? `&cursor=${cursor}` : ""}`);
      expect(page.status).toBe(200);
      pages.push(page.body.items);
      cursor = page.body.nextCursor;
    }
    expect(pages.map((p) => p.length)).toEqual([5, 5, 2]);
    expect(pages.reverse().flat()).toEqual(items);
  });

  it("AS20: tool inputs and answers, bounded, to every reader under `team`; under `owners` a team agent's to the whole team, a personal agent's to its owner alone, names only to others", async () => {
    const { teamId, admin, member, other, agentId, profileId } = await team();
    w.hostTools.push({ name: "read_invoice", readOnly: true, answer: () => ({ text: `OUT-${CANARY} ${"x".repeat(5_000)}` }) });
    const sessionId = await start(member, teamId, agentId);
    w.anthropic.script(call("read_invoice", { id: `IN-${CANARY}`, note: "y".repeat(3_000) }), say("Booked."), say("Summary."));
    await w.tick();
    const toolOf = async (who: Person) => (await history(who, teamId, sessionId)).body.items.find((i: { kind: string }) => i.kind === "tool");

    await request(admin, "PUT", `/teams/${teamId}/session-settings`, { toolDetails: "team" });
    const shown = await toolOf(other);
    expect(shown).toMatchObject({ kind: "tool", name: "read_invoice", isError: false, truncated: true });
    expect(shown.input).toContain(`IN-${CANARY}`);
    expect(shown.input.length).toBeLessThanOrEqual(2_000);
    expect(shown.output).toContain(`OUT-${CANARY}`);
    expect(shown.output.length).toBeLessThanOrEqual(4_000);

    await request(admin, "PUT", `/teams/${teamId}/session-settings`, { toolDetails: "owners" });
    // A team agent's owner is the whole team, whoever the session's owners are.
    for (const who of [member, admin, other]) expect((await toolOf(who)).output, "every member").toContain(`OUT-${CANARY}`);

    // A personal agent's owner is its owner alone: not the team's admins, not whoever started the session, where they may read it at all.
    await request(admin, "PUT", `/teams/${teamId}/session-settings`, { personalSessions: "team" });
    const helper = (await request(member, "POST", `/teams/${teamId}/agents`, { name: "Helper", personal: true, profileId })).body.id as string;
    const personal = await start(admin, teamId, helper);
    w.anthropic.script(call("read_invoice", { id: `IN-${CANARY}` }), say("Booked."), say("Summary."));
    await w.tick();
    const personalTool = async (who: Person) => (await history(who, teamId, personal)).body.items.find((i: { kind: string }) => i.kind === "tool");
    expect((await personalTool(member)).output, "its owner").toContain(`OUT-${CANARY}`);
    for (const who of [admin, other]) {
      expect(await personalTool(who)).toEqual({ kind: "tool", at: expect.any(String), runId: expect.any(String), name: "read_invoice", details: "hidden" });
      expect(JSON.stringify((await history(who, teamId, personal)).body)).not.toContain(CANARY);
    }
  });

  it("AS20: a purged run yields its facts without text, marked `purged`", async () => {
    const { teamId, admin, member, agentId } = await team();
    w.hostTools.push({ name: "read_invoice", readOnly: true, answer: () => ({ text: `OUT-${CANARY}` }) });
    await request(admin, "PUT", `/teams/${teamId}/session-settings`, { toolDetails: "team" });
    const sessionId = await start(member, teamId, agentId, `Book ${CANARY}.`);
    w.anthropic.script(call("read_invoice", { id: 7 }), call("ask_person", { question: `Which ${CANARY}?` }));
    await w.tick();
    const { question } = (await request(member, "GET", `/teams/${teamId}/sessions/${sessionId}`)).body;
    await request(member, "POST", `/teams/${teamId}/questions/${question.id}/answer`, { answer: `This ${CANARY}` });
    w.anthropic.script(say(`Booked ${CANARY}.`), say("Summary."));
    await w.tick();
    // A hand-over's step, stored at its answer for some hand-overs only: no fact of the call.
    const [run] = await w.store.forTeam(teamId).listRuns({ sessionId });
    await w.store.forTeam(teamId).insertStep({ id: randomUUID(), runId: run!.id, n: 90, kind: "tool", at: w.at.toISOString(), tool: "hand_over", toolCallId: "toolu_hand_over", inputTokens: 0, outputTokens: 0, sources: [] });
    w.advance(60_000);
    expect(await w.store.forTeam(teamId).purgeTranscripts(w.at)).toBe(1);
    const items = (await history(member, teamId, sessionId)).body.items;
    expect(items.map((i: { kind: string }) => i.kind)).toEqual(["activity", "message", "run", "tool", "question", "activity", "result"]);
    expect(items[1]).toMatchObject({ kind: "message", text: null, purged: true });
    expect(items[3]).toEqual({ kind: "tool", at: expect.any(String), runId: expect.any(String), name: "read_invoice", purged: true });
    expect(items[4]).toMatchObject({ kind: "question", text: null, state: "answered", answer: null, answeredBy: member.id, purged: true });
    expect(items[6]).toMatchObject({ kind: "result", text: null, purged: true });
    expect(JSON.stringify(items)).not.toContain(CANARY);
  });

  it("negative (AS20): a malformed limit or cursor is 400; a non-member, another team and an unknown session are 404", async () => {
    const { teamId, member, outsider, agentId } = await team();
    const elsewhere = await team();
    const sessionId = await start(member, teamId, agentId);
    for (const query of ["?limit=0", "?limit=201", "?limit=ten", "?limit=1.5", "?cursor=nonsense", `?cursor=${Buffer.from(JSON.stringify(["x", 1])).toString("base64url")}`])
      expect((await history(member, teamId, sessionId, query)).status, query).toBe(400);
    expect((await history(member, teamId, sessionId, "?limit=200")).status).toBe(200);
    expect(await history(outsider, teamId, sessionId)).toEqual({ status: 404, body: { error: "Team not found" } });
    expect(await history(elsewhere.admin, elsewhere.teamId, sessionId)).toEqual({ status: 404, body: { error: "Session not found" } });
    expect((await history(member, teamId, randomUUID())).status).toBe(404);
  });
});

describe("who acted in a session (requirement 0004)", () => {
  it("AS21: starting, a message, an answer, owners changed, an approval and another action at the host, a stopped run and closing are recorded; the session shows the latest per user, newest first", async () => {
    const { teamId, admin, member, other, agentId } = await team();
    w.hostTools.push({ name: "send_mail", answer: () => ({ task: { pollIntervalMs: 60_000 } }) });
    const sessionId = await start(member, teamId, agentId);
    const path = `/teams/${teamId}/sessions/${sessionId}`;
    w.advance(1_000);
    await request(admin, "POST", `${path}/messages`, { message: "And invoice 8." });
    w.advance(1_000);
    w.anthropic.script(call("ask_person", { question: "Which ledger?" }));
    await w.tick();
    w.advance(1_000);
    const { question } = (await request(member, "GET", path)).body;
    await request(member, "POST", `/teams/${teamId}/questions/${question.id}/answer`, { answer: "Ledger A" });
    w.advance(1_000);
    const session = (await request(member, "GET", path)).body;
    expect((await request(admin, "PATCH", path, { version: session.version, ownerUserIds: [member.id, admin.id] })).status).toBe(200);
    w.advance(1_000);
    w.anthropic.script(call("send_mail", {}));
    await w.tick();
    const waiting = (await request(member, "GET", path)).body.runs.at(-1);
    expect(waiting).toMatchObject({ state: "queued", waitingOn: "task" });
    const taskId = (await w.store.forTeam(teamId).findRun(waiting.id))!.waitingOn as { taskId: string };
    w.advance(1_000);
    const approval = { event: "approval.decided", reference: taskId.taskId, sessionId, actorUserId: other.id };
    expect((await trigger(teamId, agentId, approval)).status).toBe(202);
    expect((await trigger(teamId, agentId, approval)).status, "a reference sent again records nothing").toBe(200);
    w.advance(1_000);
    expect((await trigger(teamId, agentId, { event: "task.commented", sessionId, actorUserId: admin.id })).status).toBe(202);
    w.advance(1_000);
    await request(admin, "POST", `/teams/${teamId}/runs/${waiting.id}/stop`);
    w.advance(1_000);
    await request(member, "POST", `${path}/close`);

    const actions = (await history(member, teamId, sessionId)).body.items.filter((i: { kind: string }) => i.kind === "activity");
    expect(actions.map((a: { userId: string; action: string }) => [a.action, a.userId])).toEqual([
      ["started", member.id],
      ["message", admin.id],
      ["answered", member.id],
      ["owners", admin.id],
      ["approval", other.id],
      ["host-action", admin.id],
      ["stopped", admin.id],
      ["closed", member.id],
    ]);
    expect(actions[5]).toMatchObject({ event: "task.commented" });
    const read = (await request(member, "GET", path)).body;
    expect(read.active).toEqual([
      { userId: member.id, kind: "closed", at: w.at.toISOString() },
      { userId: admin.id, kind: "stopped", at: new Date(w.at.getTime() - 1_000).toISOString() },
      { userId: other.id, kind: "approval", at: expect.any(String) },
    ]);
  });

  it("AS21: at most 10 people in a session's `active`, at most 4 in a list item with `activeCount`", async () => {
    const { teamId, admin, agentId } = await team();
    const sessionId = (await trigger(teamId, agentId)).body.sessionId as string;
    const people: Person[] = [];
    for (let i = 0; i < 11; i += 1) {
      const who = await person();
      await request(admin, "POST", `/teams/${teamId}/members`, { userId: who.id, role: "member" });
      w.advance(1_000);
      await request(who, "POST", `/teams/${teamId}/sessions/${sessionId}/messages`, { message: `Note ${i}.` });
      people.push(who);
    }
    const newest = people.map((p) => p.id).reverse();
    expect((await request(admin, "GET", `/teams/${teamId}/sessions/${sessionId}`)).body.active.map((a: { userId: string }) => a.userId)).toEqual(newest.slice(0, 10));
    const item = (await list(admin, teamId)).body.sessions.find((s: { id: string }) => s.id === sessionId);
    expect(item.active.map((a: { userId: string }) => a.userId)).toEqual(newest.slice(0, 4));
    expect(item.activeCount).toBe(11);
  });

  it("negative (AS21): an `actorUserId` who is not a member of the team, or not a string, is 400 and starts nothing", async () => {
    const { teamId, agentId, outsider } = await team();
    for (const actorUserId of [outsider.id, randomUUID(), "nobody", 7, null])
      expect((await trigger(teamId, agentId, { actorUserId })).status, JSON.stringify(actorUserId)).toBe(400);
    expect(await w.store.forTeam(teamId).listSessions()).toEqual([]);
  });
});

describe("the sessions list (requirement 0004)", () => {
  it("AS22: filters by state, agent, project, status, assignee, activity, `mine` and title; newest activity first, paged; `total` counts the matches, `counts` every readable open session", async () => {
    const { teamId, admin, member, other, agentId, profileId } = await team();
    const second = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Filer", profileId })).body.id as string;
    const runs = w.store.forTeam(teamId);
    const make = async (agent: string, extra: Record<string, unknown> = {}) => {
      w.advance(1_000);
      return (await trigger(teamId, agent, extra)).body.sessionId as string;
    };
    const queued = await make(agentId, { title: "Invoice 7 from ACME", projectId: "p-1", projectName: "Books" });
    const working = await make(agentId, { title: "Payroll", ownerUserIds: [member.id] });
    const answer = await make(agentId, { projectId: "p-2" });
    const approval = await make(second);
    const signin = await make(second, { ownerUserIds: [other.id] });
    const idle = await make(second);
    const closed = await make(agentId);
    const set = async (sessionId: string, changes: Parameters<typeof runs.updateRun>[2]) => {
      const run = (await runs.listRuns({ sessionId }))[0]!;
      await runs.updateRun(run.id, run.version, changes);
    };
    await runs.claim((await runs.listRuns({ sessionId: working }))[0]!.id, w.at);
    await set(answer, { state: "input_required", waitingOn: { kind: "question", callId: "c1", questionId: randomUUID() } });
    await set(approval, { state: "queued", waitingOn: { kind: "task", callId: "c1", tool: "send_mail", connection: null, taskId: "t1", status: "working", floorMs: 0, intervalMs: 10_000, nextPollAt: w.at.toISOString() } });
    await set(signin, { state: "auth_required", waitingOn: { kind: "credential", callId: "c1", connection: "crm" } });
    await set(idle, { state: "completed", endedAt: w.at.toISOString() });
    await w.work.closeSession(teamId, closed);
    w.advance(1_000);
    await request(member, "POST", `/teams/${teamId}/sessions/${approval}/messages`, { message: "Any news?" });

    const all = (await list(admin, teamId, "?limit=100")).body;
    expect(ids(all)).toEqual([approval, idle, signin, answer, working, queued]);
    expect(all).toMatchObject({ total: 6, nextCursor: null, counts: { open: 6, waiting: 3 } });
    const statusOf = (id: string) => all.sessions.find((s: { id: string }) => s.id === id).status;
    expect([queued, working, answer, approval, signin, idle].map(statusOf)).toEqual(["queued", "working", "answer", "approval", "signin", "idle"]);
    expect(all.sessions.find((s: { id: string }) => s.id === working).run).toMatchObject({ state: "working" });
    expect(all.sessions.find((s: { id: string }) => s.id === queued)).toMatchObject({ title: "Invoice 7 from ACME", projectId: "p-1", projectName: "Books", taskId: null, active: [], activeCount: 0 });

    const filtered = async (query: string) => ids((await list(admin, teamId, `?limit=100&${query}`)).body);
    expect(await filtered("state=closed")).toEqual([closed]);
    expect(await filtered("state=all")).toEqual([approval, closed, idle, signin, answer, working, queued]);
    expect(await filtered(`agentId=${second}`)).toEqual([approval, idle, signin]);
    expect(await filtered("projectId=p-1")).toEqual([queued]);
    expect(await filtered("projectId=none")).toEqual([approval, idle, signin, working]);
    for (const status of ["working", "queued", "answer", "approval", "signin", "idle"] as const)
      expect(await filtered(`status=${status}`), status).toEqual([{ working, queued, answer, approval, signin, idle }[status]]);
    expect(await filtered("status=closed&state=all")).toEqual([closed]);
    expect(await filtered(`assignee=${member.id}`)).toEqual([working]);
    expect(await filtered("assignee=none")).toEqual([approval, idle, answer, queued]);
    expect(await filtered(`active=${member.id}`)).toEqual([approval]);
    expect((await list(member, teamId, "?mine=true")).body.sessions.map((s: { id: string }) => s.id)).toEqual([approval, working]);
    expect((await list(other, teamId, "?mine=true")).body.sessions.map((s: { id: string }) => s.id)).toEqual([signin]);
    expect(await filtered("q=acme")).toEqual([queued]);
    expect(await filtered("q=ROLL")).toEqual([working]);

    // Paging: 10 by default, newest first; the cursor goes on where the page ended; `total` is all matches.
    const first = (await list(admin, teamId, "?limit=4")).body;
    expect(first).toMatchObject({ total: 6, counts: { open: 6, waiting: 3 } });
    expect(ids(first)).toEqual([approval, idle, signin, answer]);
    const rest = (await list(admin, teamId, `?limit=4&cursor=${first.nextCursor}`)).body;
    expect(rest).toMatchObject({ total: 6, nextCursor: null });
    expect(ids(rest)).toEqual([working, queued]);
    expect(ids((await list(admin, teamId)).body)).toHaveLength(6);
  });

  it("negative (AS22): a malformed parameter is 400; a non-member gets 404; another team's sessions are never listed", async () => {
    const { teamId, admin, outsider, agentId } = await team();
    const elsewhere = await team();
    await trigger(elsewhere.teamId, elsewhere.agentId);
    for (const query of [
      "state=done",
      "agentId=clerk",
      "projectId=",
      "projectId=two%20words",
      "status=busy",
      "assignee=someone",
      "active=someone",
      "mine=yes",
      "q=",
      `q=${"x".repeat(201)}`,
      "limit=0",
      "limit=101",
      "limit=x",
      "cursor=nonsense",
    ])
      expect((await list(admin, teamId, `?${query}`)).status, query).toBe(400);
    expect((await list(outsider, teamId)).status).toBe(404);
    await trigger(teamId, agentId);
    const listed = (await list(admin, teamId, "?state=all")).body;
    expect(listed).toMatchObject({ total: 1, counts: { open: 1, waiting: 0 } });
  });
});

describe("a session's title, project and task (requirement 0004)", () => {
  it("AS23: the latest trigger naming a title, project or task sets it on the session; null clears it; the project drives its filter", async () => {
    const { teamId, admin, agentId } = await team();
    const first = await trigger(teamId, agentId, { title: "Invoice 7", projectId: "p-1", projectName: "Books", taskId: "t-7" });
    const sessionId = first.body.sessionId as string;
    const path = `/teams/${teamId}/sessions/${sessionId}`;
    expect((await request(admin, "GET", path)).body).toMatchObject({ title: "Invoice 7", projectId: "p-1", projectName: "Books", taskId: "t-7" });
    await trigger(teamId, agentId, { sessionId, title: "Invoice 7, paid" });
    expect((await request(admin, "GET", path)).body).toMatchObject({ title: "Invoice 7, paid", projectId: "p-1", projectName: "Books", taskId: "t-7" });
    await trigger(teamId, agentId, { sessionId, projectId: null, projectName: null });
    expect((await request(admin, "GET", path)).body).toMatchObject({ title: "Invoice 7, paid", projectId: null, projectName: null, taskId: "t-7" });
    expect(ids((await list(admin, teamId, "?projectId=none")).body)).toEqual([sessionId]);
    // Labels for listing, never sent to the model.
    w.anthropic.script(say("Done."), say("Summary."));
    await w.tick();
    expect(JSON.stringify(w.anthropic.requests.map((r) => r.body))).not.toContain("Invoice 7");
  });

  it("negative (AS23): a title or project name empty or over 200 characters, an id that is not one, or a label of another type is 400 and changes nothing", async () => {
    const { teamId, admin, agentId } = await team();
    const sessionId = (await trigger(teamId, agentId, { title: "Invoice 7" })).body.sessionId as string;
    for (const extra of [{ title: "" }, { title: "   " }, { title: "x".repeat(201) }, { title: 7 }, { projectName: "" }, { projectId: "two words" }, { projectId: "" }, { taskId: "x".repeat(201) }, { taskId: 7 }])
      expect((await trigger(teamId, agentId, { sessionId, ...extra })).status, JSON.stringify(extra)).toBe(400);
    expect((await request(admin, "GET", `/teams/${teamId}/sessions/${sessionId}`)).body).toMatchObject({ title: "Invoice 7", projectId: null, taskId: null });
    expect((await trigger(teamId, agentId, { sessionId, title: "x".repeat(200) })).status).toBe(202);
  });
});
