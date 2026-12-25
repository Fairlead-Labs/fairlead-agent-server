import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { inTeam } from "../../src/db/sql-database.js";
import { TRIGGER_BOUND, type HostSource, type ProposalLine, type Source } from "../../src/memory.js";
import { createApiApp } from "../../src/server/api.js";
import { createDirectoryApp } from "../../src/server/directory-api.js";
import { createOidcVerifier } from "../../src/server/oidc.js";
import { hostTokenSender } from "../../src/server/senders.js";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../src/testing/index.js";
import { HOST_TOKEN, startWorld, type World } from "../support/world.js";

/**
 * The memory through the API (requirement 0005, ME1, ME4): a session's
 * owners read its proposal and apply it line by line, nobody else; the
 * space's admins list every entry, a member only what an agent they may use
 * would recall (the host's source check a fake over loopback HTTP); a
 * deleted entry is never recalled again. A real loopback OIDC issuer and
 * PGlite.
 */

const AUDIENCE = "https://agents.example.test";
let w: World;
let issuer: FakeOidcIssuer;
let app: Hono;

beforeAll(async () => {
  w = await startWorld({ memory: true });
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
      memory: w.memory,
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

const allowed = new Set<string>();
beforeEach(() => {
  allowed.clear();
  w.sourceCheck.mode = "ok";
  w.sourceCheck.readable = (_team, agentId, source) => allowed.has(`${agentId}:${source.id}`);
  w.at = new Date("2026-11-21T09:00:00.000Z");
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
async function remember(teamId: string, text: string, sources: Source[], confirmedBy = "someone") {
  const id = randomUUID();
  const sealed = await w.sealer.seal(teamId, "memory", text);
  await inTeam(w.db, teamId, (tx) =>
    tx.query("INSERT INTO memory_entries (id, team_id, text, sources, origin, confirmed_by, created_at, updated_at) VALUES ($1, $2, $3, $4, 'task:p1:t1', $5, $6, $6)", [id, teamId, JSON.stringify(sealed), JSON.stringify(sources), confirmedBy, w.at.toISOString()]),
  );
  return id;
}
/** A closed session of Clerk owned by `owners`, with its proposal's lines as a session's end would leave them. */
async function proposal(teamId: string, agentId: string, owners: string[], lines: ProposalLine[]) {
  const { sessionId } = await w.work.receive({ teamId, agentId, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "{}", ownerUserIds: owners, origin: "task:p1:t9" });
  await w.work.closeSession(teamId, sessionId);
  const made = (await w.memory.store.forTeam(teamId).claimProposal(sessionId, owners, w.at.toISOString()))!;
  await w.memory.store.forTeam(teamId).setLines(made.id, await w.sealer.seal(teamId, "memory-proposal", JSON.stringify(lines)), made.claimedAt);
  return { sessionId, id: made.id };
}
const texts = async (who: Person, teamId: string) => ((await request(who, "GET", `/teams/${teamId}/memory`)).body.entries as { text: string }[]).map((e) => e.text).sort();

describe("proposals through the API (requirement 0005, ME1)", () => {
  it("ME1: the session's owners read the proposal and apply it line by line (save, edit, discard); the entries are written then, confirmed by them", async () => {
    const t = await team();
    // Clerk, a team agent the member may use, reads the entries' source: the member sees them.
    allowed.add(`${t.clerk}:b2xk`);
    const old = await remember(t.teamId, "ACME invoices go to ledger 3", [S("b2xk")]);
    const gone = await remember(t.teamId, "ACME pays by cheque", [S("b2xk")]);
    const sources: Source[] = [S("dGFzaw"), { connection: "@host", agent: t.clerk }];
    const p = await proposal(t.teamId, t.clerk, [t.member.id], [
      { op: "add", text: "ACME pays by transfer", sources, origin: "task:p1:t9" },
      { op: "change", entryId: old, old: "ACME invoices go to ledger 3", text: "ACME invoices go to ledger 4", sources, origin: "task:p1:t9" },
      { op: "drop", entryId: gone, old: "ACME pays by cheque", sources: [S("b2xk")], origin: "task:p1:t1" },
      { op: "add", text: "ACME's office is in Berlin", sources, origin: "task:p1:t9" },
    ]);
    const listed = await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`);
    expect(listed.status).toBe(200);
    expect(listed.body.proposals).toEqual([
      expect.objectContaining({ id: p.id, sessionId: p.sessionId, agentId: t.clerk, origin: "task:p1:t9", mayApply: true, expiresAt: "2026-11-28T09:00:00.000Z", lines: [expect.objectContaining({ n: 1, op: "add", sources }), expect.objectContaining({ n: 2, op: "change", entryId: old }), expect.objectContaining({ n: 3, op: "drop" }), expect.objectContaining({ n: 4 })] }),
    ]);
    expect(await texts(t.admin, t.teamId), "nothing written before it is applied").toEqual(["ACME invoices go to ledger 3", "ACME pays by cheque"]);

    const applied = await request(t.member, "POST", `/teams/${t.teamId}/memory/proposals/${p.id}/apply`, {
      lines: [{ n: 1, action: "save" }, { n: 2, action: "edit", text: "ACME invoices go to ledger 5" }, { n: 3, action: "save" }, { n: 4, action: "discard" }],
    });
    expect(applied).toEqual({ status: 200, body: { applied: true, stale: [] } });
    expect(await texts(t.admin, t.teamId)).toEqual(["ACME invoices go to ledger 5", "ACME pays by transfer"]);
    const added = (await request(t.admin, "GET", `/teams/${t.teamId}/memory`)).body.entries.find((e: { text: string }) => e.text === "ACME pays by transfer");
    expect(added).toMatchObject({ confirmedBy: t.member.id, origin: "task:p1:t9", sources });
    expect((await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals).toEqual([]);
    expect((await request(t.member, "POST", `/teams/${t.teamId}/memory/proposals/${p.id}/apply`, { lines: [] })).status, "applied once").toBe(409);
  });

  it("negative (ME1): a member who owns none of the session reads it but cannot apply, an admin included; malformed answers 400 writing nothing; another space or an outsider 404; past 7 days 409", async () => {
    const t = await team();
    const line: ProposalLine = { op: "add", text: "ACME pays by transfer", sources: [S("dGFzaw")], origin: "task:p1:t9" };
    const p = await proposal(t.teamId, t.clerk, [t.member.id], [line]);
    const path = `/teams/${t.teamId}/memory/proposals/${p.id}/apply`;
    const save = { lines: [{ n: 1, action: "save" }] };
    expect((await request(t.other, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals).toEqual([expect.objectContaining({ id: p.id, mayApply: false })]);
    expect(await request(t.other, "POST", path, save)).toMatchObject({ status: 403, body: { error: "Not an owner" } });
    expect((await request(t.admin, "POST", path, save)).status).toBe(403);
    expect((await request(t.outsider, "POST", path, save)).status).toBe(404);
    expect((await request(t.outsider, "GET", `/teams/${t.teamId}/memory/proposals`)).status).toBe(404);
    for (const bad of [{}, { lines: [] }, { lines: [{ n: 2, action: "save" }] }, { lines: [{ n: 1, action: "keep" }] }, { lines: [{ n: 1, action: "edit" }] }, { lines: [{ n: 1, action: "edit", text: "x".repeat(2001) }] }, { lines: [{ n: 1, action: "save" }, { n: 1, action: "save" }] }, { lines: [{ n: 1, action: "save", extra: 1 }] }])
      expect((await request(t.member, "POST", path, bad)).status, JSON.stringify(bad)).toBe(400);
    expect(await texts(t.admin, t.teamId)).toEqual([]);

    const b = await team();
    expect((await request(b.admin, "POST", `/teams/${b.teamId}/memory/proposals/${p.id}/apply`, save)).status, "another space's proposal").toBe(404);
    expect((await request(b.admin, "GET", `/teams/${b.teamId}/memory/proposals`)).body.proposals).toEqual([]);

    w.at = new Date("2026-11-28T09:00:01.000Z");
    expect((await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals).toEqual([]);
    expect((await request(t.member, "POST", path, save)).status).toBe(409);
    expect(await texts(t.admin, t.teamId)).toEqual([]);
  });

  it("ME1: a proposal's `expiresAt` is the earlier of its 7 days and the team's retention, whose purge takes it; past it, neither listed nor applied (409), before the purge too", async () => {
    const t = await team();
    await w.db.query("UPDATE directory.teams SET retention_days = 3 WHERE id = $1", [t.teamId]);
    const p = await proposal(t.teamId, t.clerk, [t.member.id], [{ op: "add", text: "ACME pays by transfer", sources: [S("dGFzaw")], origin: "task:p1:t9" }]);
    expect((await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals).toEqual([expect.objectContaining({ id: p.id, expiresAt: "2026-11-24T09:00:00.000Z" })]);
    await w.db.query("UPDATE directory.teams SET retention_days = 30 WHERE id = $1", [t.teamId]);
    expect((await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals).toEqual([expect.objectContaining({ id: p.id, expiresAt: "2026-11-28T09:00:00.000Z" })]);

    await w.db.query("UPDATE directory.teams SET retention_days = 3 WHERE id = $1", [t.teamId]);
    w.at = new Date("2026-11-24T09:00:01.000Z");
    expect((await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals, "past its expiresAt").toEqual([]);
    expect((await request(t.member, "POST", `/teams/${t.teamId}/memory/proposals/${p.id}/apply`, { lines: [{ n: 1, action: "save" }] })).status, "the list and the apply agree").toBe(409);
    expect(await texts(t.admin, t.teamId)).toEqual([]);
  });

  it("negative (ME1, ME4): a change or drop of an entry the reader may not see lists no `entryId`, `old` or the entry's sources (nor a drop's origin, the entry's); an admin sees them; an `edit` of a drop line is 400", async () => {
    const t = await team();
    const CANARY = `canary-${randomUUID()}`;
    const hidden = S("aGlkZGVu");
    const [changed, dropped] = [await remember(t.teamId, `ACME's ${CANARY} ledger`, [hidden]), await remember(t.teamId, `ACME's ${CANARY} cheque`, [hidden])];
    const sources: Source[] = [S("dGFzaw")];
    const p = await proposal(t.teamId, t.clerk, [t.member.id], [
      { op: "change", entryId: changed, old: `ACME's ${CANARY} ledger`, text: "ACME invoices go to ledger 4", sources: [hidden, ...sources], origin: "task:p1:t9" },
      { op: "drop", entryId: dropped, old: `ACME's ${CANARY} cheque`, sources: [hidden], origin: `origin-${CANARY}` },
    ]);
    expect(await texts(t.member, t.teamId), "the member lists neither entry").toEqual([]);
    const seen = (await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals;
    expect(seen).toEqual([expect.objectContaining({ id: p.id, mayApply: true })]);
    expect(seen[0].lines).toEqual([
      { n: 1, op: "change", text: "ACME invoices go to ledger 4", origin: "task:p1:t9", entryShown: false },
      { n: 2, op: "drop", entryShown: false },
    ]);
    expect(JSON.stringify(seen)).not.toMatch(new RegExp(`${CANARY}|${changed}|${dropped}|${hidden.id}`));
    const admin = (await request(t.admin, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals[0];
    expect(admin.lines).toEqual([expect.objectContaining({ n: 1, entryId: changed, old: `ACME's ${CANARY} ledger` }), expect.objectContaining({ n: 2, entryId: dropped, sources: [hidden], origin: `origin-${CANARY}` })]);

    const path = `/teams/${t.teamId}/memory/proposals/${p.id}/apply`;
    expect((await request(t.member, "POST", path, { lines: [{ n: 1, action: "discard" }, { n: 2, action: "edit", text: "ACME pays by transfer" }] })).status, "a drop has no text to edit").toBe(400);
    expect((await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals, "nothing applied").toHaveLength(1);
  });

  it("negative (ME1): under `personalSessions: owner` a proposal of another's personal agent's session is hidden from a member", async () => {
    const t = await team();
    expect((await request(t.admin, "PUT", `/teams/${t.teamId}/session-settings`, { personalSessions: "owner" })).status).toBe(200);
    const p = await proposal(t.teamId, t.theirs, [], [{ op: "add", text: "Theirs alone", sources: [], origin: "o" }]);
    expect((await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals).toEqual([]);
    expect((await request(t.member, "POST", `/teams/${t.teamId}/memory/proposals/${p.id}/apply`, { lines: [{ n: 1, action: "save" }] })).status).toBe(404);
    expect((await request(t.other, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals).toEqual([expect.objectContaining({ id: p.id, mayApply: true })]);
  });
});

describe("proposals that do not open (requirement 0005, ME1)", () => {
  it("negative (ME1): a proposal whose lines do not open (sealed under a key not at hand) is left out of the list with one line of no content; the others are listed", async () => {
    const t = await team();
    const other = await team();
    const line: ProposalLine = { op: "add", text: "ACME pays by transfer", sources: [S("dGFzaw")], origin: "task:p1:t9" };
    const listed = await proposal(t.teamId, t.clerk, [t.member.id], [line]);
    const { sessionId } = await w.work.receive({ teamId: t.teamId, agentId: t.clerk, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "{}", ownerUserIds: [t.member.id], origin: "task:p1:t9" });
    await w.work.closeSession(t.teamId, sessionId);
    const made = (await w.memory.store.forTeam(t.teamId).claimProposal(sessionId, [t.member.id], w.at.toISOString()))!;
    const CANARY = `canary-${randomUUID()}`;
    await w.memory.store.forTeam(t.teamId).setLines(made.id, await w.sealer.seal(other.teamId, "memory-proposal", JSON.stringify([{ ...line, text: CANARY }])), made.claimedAt);
    w.logs.splice(0);
    const answer = await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`);
    expect(answer.status).toBe(200);
    expect((answer.body.proposals as { id: string }[]).map((p) => p.id)).toEqual([listed.id]);
    expect(w.logs).toEqual(["fairlead-agent-server: a memory proposal's lines did not open; left out"]);
    expect(JSON.stringify(answer.body) + w.logs.join("\n")).not.toContain(CANARY);
  });
});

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
    expect(await w.memory.sessionSources(t.teamId, (await w.store.forTeam(t.teamId).findSession(sent.body.sessionId))!)).toEqual(named);
  });

  it("an empty list is known to hold no source: 202, kept as `[]`, the session has none and no `@trigger` binding; leaving `sources` out binds it", async () => {
    const t = await team();
    const empty = await request(host, "POST", "/triggers", trigger(t.teamId, t.clerk, []));
    expect(empty.status).toBe(202);
    expect((await w.store.forTeam(t.teamId).listTriggers(empty.body.sessionId))[0]!.sources).toEqual([]);
    expect(await w.memory.sessionSources(t.teamId, (await w.store.forTeam(t.teamId).findSession(empty.body.sessionId))!)).toEqual([]);
    const none = await request(host, "POST", "/triggers", trigger(t.teamId, t.clerk, undefined));
    expect(none.status).toBe(202);
    expect(await w.memory.sessionSources(t.teamId, (await w.store.forTeam(t.teamId).findSession(none.body.sessionId))!)).toEqual([{ connection: TRIGGER_BOUND, agent: t.clerk }]);
  });

  it("negative: sources not of that shape are 400 and start nothing", async () => {
    const t = await team();
    const before = await w.store.forTeam(t.teamId).listSessions();
    for (const bad of ["x", {}, null, [{ feature: "tasks", kind: "task" }], [{ feature: "Tasks", kind: "task", id: "a" }], [{ feature: "tasks", kind: "task", id: "a/b" }], [{ feature: "tasks", kind: "task", id: "a", text: "content" }], Array.from({ length: 201 }, (_, i) => S(`dA${i}`))])
      expect((await request(host, "POST", "/triggers", trigger(t.teamId, t.clerk, bad))).status, JSON.stringify(bad).slice(0, 80)).toBe(400);
    expect(await w.store.forTeam(t.teamId).listSessions()).toEqual(before);
  });
});

describe("entries through the API (requirement 0005, ME4)", () => {
  it("ME4: the space's admins list every entry; a member those an agent they may use would recall (a team agent's, their own personal agent's), never another's personal agent's or one no agent may read; the agents' checks run at once, each under its deadline", async () => {
    const t = await team();
    const s = { clerk: S("Y2xlcms"), nobody: S("bm9ib2R5"), mine: S("bWluZQ") };
    allowed.add(`${t.clerk}:${s.clerk.id}`);
    allowed.add(`${t.mine}:${s.mine.id}`);
    await remember(t.teamId, "Clerk reads it", [s.clerk]);
    await remember(t.teamId, "Nobody reads it", [s.nobody]);
    await remember(t.teamId, "Bound to another's agent", [{ connection: "@host", agent: t.theirs }]);
    await remember(t.teamId, "Bound to my agent", [{ connection: "@host", agent: t.mine }]);
    await remember(t.teamId, "My agent reads it", [s.mine]);
    await remember(t.teamId, "Half readable", [s.clerk, s.nobody]);
    const all = ["Bound to another's agent", "Bound to my agent", "Clerk reads it", "Half readable", "My agent reads it", "Nobody reads it"];
    expect(await texts(t.admin, t.teamId)).toEqual(all);
    expect(await texts(t.member, t.teamId)).toEqual(["Bound to my agent", "Clerk reads it", "My agent reads it"]);
    expect(await texts(t.other, t.teamId)).toEqual(["Bound to another's agent", "Clerk reads it"]);
    expect((await request(t.outsider, "GET", `/teams/${t.teamId}/memory`)).status).toBe(404);
    const b = await team();
    expect(await texts(b.admin, b.teamId), "another space's entries never").toEqual([]);

    w.sourceCheck.mode = "fail";
    expect(await texts(t.member, t.teamId), "a failing check hides every host source").toEqual(["Bound to my agent"]);
    w.sourceCheck.mode = "hang";
    w.sourceCheck.calls.splice(0);
    const started = Date.now();
    expect(await texts(t.member, t.teamId), "a check that does not answer is waited on once").toEqual(["Bound to my agent"]);
    expect(w.sourceCheck.calls, "the agents' checks at once, one each").toHaveLength(2);
    expect(Date.now() - started, "under one deadline (500 ms here), not one after another").toBeLessThan(950);
  });

  it("ME4: an admin deletes any entry and its confirmer theirs; a deleted entry is never recalled again. Negative: a member 403 on another's entry they see, 404 on one they cannot see; another space's 404", async () => {
    const t = await team();
    const s = S("bGVkZ2Vy");
    allowed.add(`${t.clerk}:${s.id}`);
    const seen = await remember(t.teamId, "ACME invoices go to ledger 4", [s]);
    const hidden = await remember(t.teamId, "ACME invoices are secret", [S("c2VjcmV0")]);
    const own = await remember(t.teamId, "ACME invoices come monthly", [s], t.member.id);
    expect((await w.memory.recall(t.teamId, t.clerk, "ACME invoices")).map((e) => e.id).sort()).toEqual([seen, own].sort());

    expect(await request(t.member, "DELETE", `/teams/${t.teamId}/memory/${seen}`)).toMatchObject({ status: 403, body: { error: "Team admin required" } });
    expect((await request(t.member, "DELETE", `/teams/${t.teamId}/memory/${hidden}`)).status).toBe(404);
    expect((await request(t.outsider, "DELETE", `/teams/${t.teamId}/memory/${seen}`)).status).toBe(404);
    const b = await team();
    expect((await request(b.admin, "DELETE", `/teams/${b.teamId}/memory/${seen}`)).status).toBe(404);
    expect((await request(t.admin, "DELETE", `/teams/${t.teamId}/memory/not-an-id`)).status).toBe(404);

    expect((await request(t.member, "DELETE", `/teams/${t.teamId}/memory/${own}`)).status).toBe(204);
    expect((await request(t.admin, "DELETE", `/teams/${t.teamId}/memory/${seen}`)).status).toBe(204);
    expect((await request(t.admin, "DELETE", `/teams/${t.teamId}/memory/${seen}`)).status).toBe(404);
    expect(await w.memory.recall(t.teamId, t.clerk, "ACME invoices"), "gone from recall at once").toEqual([]);
    expect(await texts(t.admin, t.teamId)).toEqual(["ACME invoices are secret"]);
  });

  it("negative (ME8): without a memory service there is no history and no fact to decide or delete, an admin's call included", async () => {
    const t = await team();
    const id = randomUUID();
    expect((await request(t.admin, "GET", `/teams/${t.teamId}/memory/history`)).status).toBe(404);
    expect((await request(t.admin, "POST", `/teams/${t.teamId}/memory/facts/${id}/decision`, { decision: "add", replaces: null, statements: [id] })).status).toBe(404);
    expect((await request(t.admin, "DELETE", `/teams/${t.teamId}/memory/facts/${id}`)).status).toBe(404);
  });
});
