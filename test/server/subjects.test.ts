import { randomBytes, randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { inTeam, type SqlDatabase } from "../../src/db/sql-database.js";
import { createModelClient, createTeamSealer, localKeyWrapper, PostgresRunStore, PostgresTeamKeyStore, RECALL, REMEMBER, type HostNames, type HostSource, type Subject, type WorkEvent } from "../../src/index.js";
import { createServer, hostTokenSender, type AgentServer, type ServerOptions } from "../../src/server/server.js";
import { startFakeAnthropic, startFakeMcp, startFakeOidcIssuer, startFakeSourceCheck, startFakeSubjects, type FakeAnthropic, type FakeMcp, type FakeOidcIssuer, type FakeSourceCheck, type FakeSubjects, type FakeTool } from "../../src/testing/index.js";
import { database } from "../support/db.js";
import { call, HOST_TOKEN, MODEL, say } from "../support/world.js";

/**
 * Whom the memory is about (requirement 0005, *Subjects*, SU5–SU10; ADR
 * 0013): the server wired as its entry point wires it, the host's word on
 * subjects and the memory service real endpoints over loopback HTTP.
 */

const AUDIENCE = "https://agents.example.test";
const TOKEN = "token-at-the-memory-service-00000001";
const NEW = '{"answer":"new","entry":null,"risk":null}';
/** In every name here: never in a log line, never in a row as written. */
const CANARY = `Canary${randomUUID().slice(0, 8)}`;
const VOGT: Subject = { name: `K. Vogt ${CANARY}`, kind: "person", id: "dm9ndC0x" };
const OTHER: Subject = { ...VOGT, id: "dm9ndC0y" };
const ACME: Subject = { name: `ACME ${CANARY}`, kind: "company", id: "YWNtZQ" };

let db: PGlite;
let issuer: FakeOidcIssuer;
let anthropic: FakeAnthropic;
let host: FakeMcp;
let elsewhere: FakeMcp;
let service: FakeMcp;
let subjects: FakeSubjects;
let options: ServerOptions;
let server: AgentServer;
let store: PostgresRunStore;
let logs: string[];
const events: WorkEvent[] = [];
const hostTools: FakeTool[] = [];
const elsewhereTools: FakeTool[] = [{ name: "find", readOnly: true, answer: () => ({ text: "Found", subjects: [VOGT] }) }];
let at = new Date("2026-11-21T09:00:00.000Z");
const teams: string[] = [];
const FOUND = { facts: [], documents: [], unassigned: [] };
const DEFAULTS: Record<string, (args: any) => object> = {
  recall: () => FOUND,
  check_statement: () => ({ question: { system: "Is it known?", text: "{}" }, candidates: [] }),
  remember: ({ id }) => ({ outcome: "saved", fact: id }),
  list_facts: () => ({ facts: [] }),
  list_documents: () => ({ documents: [] }),
  // By every id that means whom it is moved from, or half of a joined one would stay.
  reassign_fact: ({ from }) => ({ outcome: Array.isArray(from) && from.length > 0 ? "done" : "refused" }),
  history: () => ({ events: [] }),
  forget_due: () => ({ forgotten: 0 }),
};
/** What each of the memory service's tools answers. */
let answers = DEFAULTS;
/** The memory service's calls of one tool. */
const asked = (tool: string) => service.requests.filter((r) => r.body?.params?.name === tool).map((r) => r.body.params.arguments);

beforeAll(async () => {
  db = await database();
  store = new PostgresRunStore(db);
  issuer = await startFakeOidcIssuer();
  anthropic = await startFakeAnthropic();
  subjects = await startFakeSubjects();
  host = await startFakeMcp({ tools: hostTools, auth: { token: HOST_TOKEN } });
  elsewhere = await startFakeMcp({ tools: elsewhereTools });
  service = await startFakeMcp({
    auth: { token: TOKEN },
    tools: Object.keys(DEFAULTS).map((name) => ({ name, answer: (args) => ({ text: "", structured: answers[name]!(args) }) })),
  });
  options = {
    db,
    keyWrapper: localKeyWrapper(randomBytes(32)),
    publicUrl: "http://127.0.0.1:9",
    oidc: { issuer: issuer.url, audience: AUDIENCE },
    teamCreation: "users",
    senders: hostTokenSender(HOST_TOKEN),
    hostMcp: { url: host.url, token: async () => HOST_TOKEN },
    hostSubjects: { url: subjects.url, token: async () => subjects.token },
    memoryService: { url: service.url, token: async () => TOKEN },
    client: (choice, context) => createModelClient({ ...choice.target, baseUrl: anthropic.url } as typeof choice.target, context),
    notifier: { notify: (event) => void events.push(event) },
    now: () => at,
  };
  server = createServer(options);
});
afterAll(async () => {
  for (const fake of [anthropic, issuer, host, elsewhere, service, subjects]) await fake.close();
  await db.close();
});
beforeEach(() => {
  answers = { ...DEFAULTS };
  events.splice(0);
  hostTools.splice(0);
  subjects.mode = "ok";
  subjects.calls.splice(0);
  subjects.subjects.splice(0, Infinity, VOGT, OTHER, ACME);
  subjects.removed.splice(0);
  for (const fake of [service, host]) fake.requests.splice(0);
  anthropic.reset();
  anthropic.requests.splice(0);
  logs = [];
  vi.spyOn(console, "error").mockImplementation((...line) => void logs.push(line.join(" ")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  // What still waits or would run is no other test's.
  for (const teamId of teams.splice(0)) await inTeam(db, teamId, (tx) => tx.query("UPDATE runs SET state = 'cancelled', ended_at = $2 WHERE team_id = $1 AND ended_at IS NULL", [teamId, at.toISOString()]));
  expect(logs.join("\n"), "no name is ever logged").not.toContain(CANARY);
});

interface Person {
  token: string;
  id: string;
}
async function request(who: Person | string, method: string, path: string, body?: unknown, at: AgentServer = server) {
  const response = await at.app.request(path, {
    method,
    headers: { Authorization: `Bearer ${typeof who === "string" ? who : who.token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text || undefined };
}
async function person(): Promise<Person> {
  const token = issuer.token({ sub: randomUUID(), aud: AUDIENCE, email: `${randomUUID()}@example.test`, email_verified: true, groups: [] });
  return { token, id: (await request(token, "GET", "/me")).body.user.id };
}
/** A team with an admin and two members, its agent Clerk and a personal agent of the first member. */
async function team() {
  const [admin, member, other, outsider] = [await person(), await person(), await person(), await person()];
  const { id: teamId, organizationId } = (await request(admin, "POST", "/teams", { name: "Finance" })).body as { id: string; organizationId: string };
  teams.push(teamId);
  for (const who of [member, other]) await request(admin, "POST", `/teams/${teamId}/members`, { userId: who.id, role: "member" });
  const profileId = (await request(admin, "POST", `/organizations/${organizationId}/profiles`, { name: MODEL, provider: "claude-api", model: MODEL, apiKey: anthropic.apiKey })).body.id as string;
  const agent = async (who: Person, body: object) => (await request(who, "POST", `/teams/${teamId}/agents`, { profileId, ...body })).body.id as string;
  return { teamId, admin, member, other, outsider, clerk: await agent(admin, { name: "Clerk" }), mine: await agent(member, { name: "Mine", personal: true }) };
}
type Team = Awaited<ReturnType<typeof team>>;
const trigger = (t: Team, more: { subjects?: HostNames; sources?: HostSource[]; sessionId?: string; ownerUserIds?: string[] } = {}, agentId = t.clerk) =>
  server.work.receive({ teamId: t.teamId, agentId, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "Book the invoices", sources: [], ...more });
/** A person writes to the session. */
const says = (t: Team, body: string, sessionId?: string, who = t.member) => server.work.receive({ teamId: t.teamId, agentId: t.clerk, sender: "user", userId: who.id, event: "message", reference: randomUUID(), body, ...(sessionId ? { sessionId } : {}) });
const tick = async (at: AgentServer = server) => void (await Promise.all(await at.scheduler.tick()));
/** A call of `remember` about these. */
const learn = (about: string[], text = "Pays by transfer", id?: string) => call(REMEMBER, { text, about, kind: "fact" }, id);
const END = [say("Done."), say("Summary.")];
/** What the model was sent in its last working step, as text. */
const heard = () => JSON.stringify(anthropic.requests.at(-2)!.body.messages.at(-1).content);
const everything = () => JSON.stringify(anthropic.requests.map((r) => r.body));
const open = async (who: Person, t: Team) => (await request(who, "GET", `/teams/${t.teamId}/questions`)).body.questions;
const answer = (who: Person, t: Team, questionId: string, body: unknown) => request(who, "POST", `/teams/${t.teamId}/questions/${questionId}/answer`, body);
const ref = ({ kind, id }: Subject) => ({ kind, id });
/** What the host was last asked. */
const lastAsked = () => subjects.calls.at(-1)!.body;
const lastRunOf = async (t: Team) => (await store.forTeam(t.teamId).listRuns({})).at(-1)!;
const lastRun = async (t: Team, sessionId: string) => (await store.forTeam(t.teamId).listRuns({ sessionId })).at(-1)!;

describe("whom the host names (requirement 0005, SU5)", () => {
  it("SU5: a name the host gave with one id, in a trigger or an answer of its tools, is settled: saved without asking anybody. The agent never sees an id, and the names are sealed", async () => {
    const t = await team();
    hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "By transfer", sources: [], subjects: [ACME] }) });
    const { sessionId } = await trigger(t, { subjects: [VOGT] });
    anthropic.script(call("read_mail"), learn([VOGT.name.toUpperCase(), ACME.name]), say(NEW), ...END);
    await tick();
    expect(asked("remember")).toHaveLength(1);
    expect(events.filter((event) => event.type === "question.created")).toEqual([]);
    expect(everything()).not.toContain(VOGT.id);
    expect(everything()).not.toContain(ACME.id);
    const rows = await inTeam(db, t.teamId, (tx) => tx.query("SELECT * FROM session_subjects WHERE session_id = $1", [sessionId]));
    // The trigger's, the same again once the agent read it, and the answer's.
    expect(rows.rows).toHaveLength(3);
    expect(JSON.stringify(rows.rows)).not.toMatch(new RegExp(`${CANARY}|${VOGT.id}|${ACME.id}|company`));
    // Named again it is kept once.
    anthropic.script(call("read_mail"), ...END);
    await trigger(t, { sessionId });
    await tick();
    expect(await store.forTeam(t.teamId).listSettledNames(sessionId)).toHaveLength(3);
  });

  it("SU5: a name with a soft hyphen, a character without width or a line break in it is the one without, all the way to the memory. Negative: nobody is asked, and a name with nothing left is none", async () => {
    const t = await team();
    const hidden = `\ufeff${VOGT.name.replace(" ", "\r\n\t")}\u200b`;
    const acme = ACME.name.replace("CM", "C\u00adM");
    hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "By transfer", sources: [], subjects: [{ ...ACME, name: acme }] }) });
    expect((await request(HOST_TOKEN, "POST", "/triggers", { teamId: t.teamId, agentId: t.clerk, event: "task.assigned", reference: randomUUID(), body: "x", sources: [], subjects: [{ ...VOGT, name: hidden }] })).status).toBe(202);
    anthropic.script(call("read_mail"), learn(["\u00ad\n"]), learn([VOGT.name, hidden, acme]), say(NEW), ...END);
    await tick();
    expect(JSON.stringify(anthropic.requests[2]!.body.messages.at(-1))).toContain("Not noted: `about` is a list");
    expect(await open(t.member, t)).toEqual([]);
    expect(asked("remember").map((args) => args.about)).toEqual([[told(VOGT), told(ACME)]]);
  });

  it("negative (SU5): what another service names counts for nothing, nor does a list with one entry that is none: a person is asked", async () => {
    const t = await team();
    const connection = (await request(t.admin, "POST", `/teams/${t.teamId}/connections`, { name: "elsewhere", url: elsewhere.url, auth: "key" })).body.id as string;
    await request(t.admin, "PUT", `/teams/${t.teamId}/agents/${t.clerk}/credentials/${connection}`, { key: "key-of-the-agent-elsewhere-000001" });
    hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "By transfer", sources: [], subjects: [VOGT, { ...ACME, id: "no id" }] }) });
    for (const tool of ["elsewhere__find", "read_mail"]) {
      const { sessionId } = await trigger(t);
      anthropic.script(call(tool), learn([VOGT.name]));
      await tick();
      expect(await lastRun(t, sessionId), tool).toMatchObject({ state: "input_required" });
      expect((await open(t.member, t)).find((question: { sessionId: string }) => question.sessionId === sessionId).subject.given, tool).toEqual([]);
    }
    expect(asked("remember")).toEqual([]);
  });

  it("negative (SU5): a trigger's `subjects` that are none are 400, and beside a person's first message; nothing starts", async () => {
    const t = await team();
    const send = (more: object) => request(HOST_TOKEN, "POST", "/triggers", { teamId: t.teamId, agentId: t.clerk, event: "task.assigned", reference: randomUUID(), body: "x", ...more });
    for (const given of [[{ ...VOGT, id: "a b" }], "x", { ...VOGT }, Array.from({ length: 5_001 }, (_, i) => ({ ...VOGT, id: `n${i}` })), [{ name: VOGT.name, unclear: "a b" }], "none"]) expect((await send({ subjects: given })).status).toBe(400);
    const managing = createServer({ ...options, hostManages: ["sessions"] });
    const message = { teamId: t.teamId, agentId: t.clerk, event: "session.started", reference: randomUUID(), message: { userId: t.member.id, text: "Hello" } };
    expect((await request(HOST_TOKEN, "POST", "/triggers", { ...message, subjects: [VOGT] }, managing)).status).toBe(400);
    expect(await store.forTeam(t.teamId).listSessions({})).toEqual([]);
    // A mail to many: as many as a tool's answer may name, each name at its longest.
    const many = await send({ subjects: Array.from({ length: 5_000 }, (_, i) => ({ name: `${i} `.padEnd(200, "\u5b57"), kind: "person", id: `n${i}` })) });
    expect(many.status).toBe(202);
    expect((await store.forTeam(t.teamId).listSettledNames(many.body.sessionId))).toHaveLength(1);
    const { status, body } = await send({ subjects: [VOGT] });
    expect(status).toBe(202);
    expect(await store.forTeam(t.teamId).listSettledNames(body.sessionId)).toMatchObject([{ triggerId: body.triggerId, settledBy: null }]);
  });
});

describe("a name that is not settled (requirement 0005, SU6)", () => {
  it("SU6: the server asks, in a question of its own kind, and the run waits; answered, the same call is made again. Negative: where the host said nothing of the name the answer holds for that call alone, in the session as in another", async () => {
    const t = await team();
    const { sessionId } = await trigger(t, { ownerUserIds: [t.member.id] });
    anthropic.script(learn([VOGT.name], "Kay Vogt pays by transfer"));
    await tick();
    expect(await lastRun(t, sessionId)).toMatchObject({ state: "input_required", waitingOn: { kind: "question" } });
    expect(asked("check_statement")).toEqual([]);
    const [question] = await open(t.member, t);
    expect(question).toMatchObject({
      sessionId, agentId: t.clerk, kind: "subject", cause: null, state: "open", text: expect.stringContaining("Kay Vogt pays by transfer"),
      subject: { name: VOGT.name, tool: "remember", text: "Kay Vogt pays by transfer", given: [] },
    });
    expect(question.subject).not.toHaveProperty("callId");
    expect(events.find((event) => event.type === "question.created")).toEqual({ type: "question.created", teamId: t.teamId, agentId: t.clerk, sessionId, runId: question.runId, questionId: question.id, kind: "subject", cause: null, ownerUserIds: [t.member.id] });
    expect((await request(t.other, "GET", `/teams/${t.teamId}/sessions/${sessionId}`)).body.question).toEqual(question);

    // Whoever may read the session answers, not its owners only.
    expect(await open(t.other, t)).toEqual([question]);
    const answered = await answer(t.other, t, question.id, { subject: ref(VOGT) });
    expect(answered).toMatchObject({ status: 200, body: { id: question.id, state: "answered", kind: "subject" } });
    expect(events.at(-1)).toMatchObject({ type: "question.answered", questionId: question.id, kind: "subject" });
    expect(await store.forTeam(t.teamId).listActivity(sessionId)).toMatchObject([{ userId: t.other.id, kind: "answered" }]);
    expect(await store.forTeam(t.teamId).listSettledNames(sessionId)).toMatchObject([{ triggerId: null, settledBy: t.other.id, settledAt: at.toISOString() }]);

    anthropic.script(say(NEW), ...END);
    await tick();
    expect(asked("remember")).toHaveLength(1);
    expect(heard()).toContain("Noted.");
    expect(everything()).not.toContain(VOGT.id);
    for (const [session, given] of [[sessionId, [ref(VOGT)]], [undefined, []]] as const) {
      const next = await trigger(t, session ? { sessionId: session } : {});
      anthropic.script(learn([VOGT.name]));
      await tick();
      expect(await lastRun(t, next.sessionId)).toMatchObject({ state: "input_required" });
      expect((await open(t.member, t)).find((one: { sessionId: string }) => one.sessionId === next.sessionId).subject.given).toEqual(given);
    }
    expect(asked("remember")).toHaveLength(1);
  });

  it("SU6: several names are asked about one after another; one that is said to be not known is refused, and asked about again at the next call", async () => {
    const t = await team();
    const { sessionId } = await trigger(t);
    anthropic.script(learn([VOGT.name, ACME.name, "Bo"]));
    await tick();
    const names: string[] = [];
    for (const said of [ref(VOGT), ref(ACME), null]) {
      const [question, ...more] = await open(t.member, t);
      expect(more).toEqual([]);
      names.push(question.subject.name);
      expect((await answer(t.member, t, question.id, { subject: said })).status).toBe(200);
      if (said === null) anthropic.script(learn(["Bo"]));
      await tick();
    }
    expect(names).toEqual([VOGT.name, ACME.name, "Bo"]);
    expect(asked("remember")).toEqual([]);
    expect(everything()).toContain("it is not known who");
    expect((await open(t.member, t))[0].subject).toMatchObject({ name: "Bo", given: [] });
    expect(await lastRun(t, sessionId)).toMatchObject({ state: "input_required" });
  });

  it("negative (SU6): a name that stands for two is asked about at each call, whichever way it got there, and an answer holds for its call alone, though a provider gives the next one the same id", async () => {
    const t = await team();
    hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "By transfer", sources: [], subjects: [OTHER] }) });
    const { sessionId } = await trigger(t, { subjects: [VOGT] });
    anthropic.script(call("read_mail"), learn([VOGT.name], "One", "toolu_same"));
    await tick();
    for (const [n, said] of [VOGT, OTHER, VOGT].entries()) {
      const [question] = await open(t.member, t);
      expect(question.subject).toMatchObject({ text: ["One", "Two", "Two"][n], given: [ref(VOGT), ref(OTHER)] });
      expect((await answer(t.member, t, question.id, { subject: ref(said) })).status).toBe(200);
      anthropic.script(say(NEW), ...(n === 0 ? [learn([VOGT.name], "Two", "toolu_same")] : END));
      await tick();
      expect(asked("remember"), `${n + 1}`).toHaveLength(n + 1);
      // The next run of the session begins as this one did, the call at the same place.
      if (n !== 1) continue;
      await trigger(t, { sessionId });
      anthropic.script(call("read_mail"), learn([VOGT.name], "Two", "toolu_same"));
      await tick();
    }
  });

  it("negative (SU6): *not known* beside a subject the host names later is not clear: it is asked again", async () => {
    const t = await team();
    const { sessionId } = await trigger(t);
    anthropic.script(learn([VOGT.name]));
    await tick();
    await answer(t.member, t, (await open(t.member, t))[0].id, { subject: null });
    anthropic.script(...END);
    await tick();
    await trigger(t, { sessionId, subjects: [VOGT] });
    anthropic.script(learn([VOGT.name]));
    await tick();
    expect((await open(t.member, t))[0].subject.given).toEqual([ref(VOGT)]);
    expect(asked("remember")).toEqual([]);
  });

  it("SU6: each id is looked up at the host before every call: one deleted there since is asked for again; two joined are one", async () => {
    const t = await team();
    const { sessionId } = await trigger(t, { subjects: [VOGT, OTHER] });
    subjects.subjects.splice(0, Infinity, { ...OTHER, same: [VOGT.id] });
    anthropic.script(learn([VOGT.name]), say(NEW), ...END);
    await tick();
    expect(asked("remember")).toHaveLength(1);
    subjects.subjects.splice(0);
    await trigger(t, { sessionId });
    anthropic.script(learn([VOGT.name]));
    await tick();
    const [question] = await open(t.member, t);
    expect(question.subject.given).toEqual([]);
    subjects.subjects.push(ACME);
    await answer(t.member, t, question.id, { subject: ref(ACME) });
    anthropic.script(say(NEW), learn([VOGT.name]));
    await tick();
    expect(asked("remember")).toHaveLength(2);
    expect((await open(t.member, t))[0]?.subject.given, "it may be from the text of the one that is gone").toEqual([ref(ACME)]);
  });

  it("negative (SU6): what the model writes settles nothing: an id or an address in place of a name is asked about like any other", async () => {
    const t = await team();
    for (const written of [VOGT.id, "vogt@example.test", `person ${VOGT.id}`]) {
      const { sessionId } = await trigger(t);
      anthropic.script(learn([written]));
      await tick();
      expect(await lastRun(t, sessionId), written).toMatchObject({ state: "input_required" });
    }
    expect(asked("remember")).toEqual([]);
  });

  it("negative (SU6): a topic the host gave is nobody: the agent is told to leave it out, and nobody is asked", async () => {
    const t = await team();
    await trigger(t, { subjects: [{ name: "The move", kind: "project", id: "bW92ZQ", topic: true }] });
    anthropic.script(learn(["The move"]), ...END);
    await tick();
    expect(heard()).toContain("Leave it out");
    expect(asked("remember")).toEqual([]);
    expect(await open(t.member, t)).toEqual([]);
  });
});

describe("who answers (requirement 0005, SU7)", () => {
  const waiting = async (agent: "clerk" | "mine" = "clerk") => {
    const t = await team();
    const { sessionId } = await trigger(t, {}, t[agent]);
    anthropic.script(learn([VOGT.name]));
    await tick();
    const question = (await store.forTeam(t.teamId).listQuestions({ state: "open" }))[0]!;
    return { t, sessionId, question };
  };

  it("SU7: the first answer counts, a later one is 409. Negative: an outsider 404, a malformed answer or a text 400, a subject for a question of another kind 400, one that is not at the host 409, a host that does not answer 503; the question stays open", async () => {
    const { t, sessionId, question } = await waiting();
    expect((await answer(t.outsider, t, question.id, { subject: ref(VOGT) })).status).toBe(404);
    for (const bad of [{}, { answer: "It is Kay" }, { subject: VOGT.name }, { subject: VOGT }, { subject: { kind: "person" } }, { subject: { kind: "person", id: "a b" } }, { subject: ref(VOGT), answer: "x" }, { subject: null, note: "x" }])
      expect(await answer(t.member, t, question.id, bad), JSON.stringify(bad)).toEqual({ status: 400, body: { error: "Invalid request" } });
    expect(await answer(t.member, t, question.id, { subject: { kind: "person", id: "bm9ib2R5" } })).toEqual({ status: 409, body: { error: "Subject not found" } });
    subjects.subjects.splice(0, Infinity, { ...VOGT, teamId: randomUUID() });
    expect((await answer(t.member, t, question.id, { subject: ref(VOGT) })).status, "another team's").toBe(409);
    for (const mode of ["fail", "malformed"] as const) {
      subjects.mode = mode;
      expect(await answer(t.member, t, question.id, { subject: ref(VOGT) }), mode).toEqual({ status: 503, body: { error: "Host unavailable" } });
    }
    expect(await store.forTeam(t.teamId).listSettledNames(sessionId)).toEqual([]);
    expect(await open(t.member, t)).toHaveLength(1);
    subjects.mode = "ok";
    subjects.subjects.push(OTHER);
    expect((await answer(t.member, t, question.id, { subject: ref(OTHER) })).status).toBe(200);
    expect(await answer(t.admin, t, question.id, { subject: null })).toEqual({ status: 409, body: { error: "Closed" } });

    anthropic.script(call("ask_person", { question: "Why?" }), say(NEW));
    const other = await trigger(t);
    await tick();
    const plain = (await store.forTeam(t.teamId).listQuestions({ state: "open", sessionId: other.sessionId }))[0]!;
    if (plain.kind === "agent") expect((await answer(t.member, t, plain.id, { subject: ref(VOGT) })).status).toBe(400);
    expect(plain.kind).toBe("agent");
  });

  it("negative (SU7): a personal agent's is its owner's alone to answer and to be shown", async () => {
    const { t, question } = await waiting("mine");
    for (const personalSessions of ["owner", "team"]) {
      await request(t.admin, "PUT", `/teams/${t.teamId}/session-settings`, { personalSessions });
      for (const who of [t.admin, t.other]) {
        expect((await answer(who, t, question.id, { subject: ref(VOGT) })).status, personalSessions).toBe(personalSessions === "owner" ? 404 : 403);
        expect(await open(who, t)).toEqual([]);
      }
    }
    expect(await open(t.member, t)).toHaveLength(1);
    expect((await answer(t.member, t, question.id, { subject: ref(VOGT) })).status).toBe(200);
  });

  it("SU7: an answer that comes while the agent is being removed is looked up all the same, the host asked for no agent", async () => {
    const { t, question } = await waiting();
    await inTeam(db, t.teamId, (tx) => tx.query("UPDATE directory.agents SET removed_at = now() WHERE id = $1", [t.clerk]));
    subjects.removed.push(t.clerk);
    expect((await answer(t.member, t, question.id, { subject: ref(VOGT) })).status).toBe(200);
    expect(lastAsked()).toEqual({ teamId: t.teamId, subjects: [ref(VOGT)] });
  });

  it("SU7: a session's history shows the question and whom it was answered with; purged, neither", async () => {
    const { t, sessionId, question } = await waiting();
    await answer(t.member, t, question.id, { subject: ref(VOGT) });
    anthropic.script(say(NEW), ...END);
    await tick();
    const item = async () => ((await request(t.admin, "GET", `/teams/${t.teamId}/sessions/${sessionId}/history`)).body.items as { kind: string }[]).find((one) => one.kind === "question");
    expect(await item()).toMatchObject({ id: question.id, text: expect.stringContaining(VOGT.name), answer: null, subject: { name: VOGT.name, tool: "remember", given: [], answer: ref(VOGT) }, answeredBy: t.member.id });
    await store.forTeam(t.teamId).purgeTranscripts(new Date(at.getTime() + 1));
    expect(await item()).toMatchObject({ text: null, answer: null, purged: true });
    expect(await item()).not.toHaveProperty("subject");
    // Nor does what is gone hold up the session's next work: it is asked anew.
    await trigger(t, { sessionId });
    anthropic.script(learn([VOGT.name]));
    await tick();
    expect(await lastRun(t, sessionId)).toMatchObject({ state: "input_required" });
  });
});

/** As the memory service is told of one, as written, with every id that means it. */
const told = (subject: Subject, same: string[] = [], name = subject.name) => ({ ...subject, name, same });
const lookFor = (about: unknown, query = "How do they pay?") => call(RECALL, { query, about });
const fact = (text: string, about: Subject[], more: object = {}) => ({ fact: randomUUID(), text, about, kind: "fact", sources: [], documents: [], origin: "s-1", learnedAt: "2026-11-20T09:00:00.000Z", why: { words: true }, ...more });
const document = (name: string, more: object = {}) => ({ name, path: `/${name}`, where: "{}", opening: "Payment is due", source: { feature: "files", kind: "item", id: "ZmlsZQ" }, why: { meaning: true }, ...more });

describe("somebody of whom the host cannot say who (requirement 0005, SU19)", () => {
  const X = { name: VOGT.name, unclear: "OGMxZg" };
  const Y = { name: VOGT.name, unclear: "NzdhYQ" };
  /** The host's tool `read_mail` answers these one after another, each time it is called. */
  const mails = (...subjects: unknown[]) => void hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "By transfer", sources: [], subjects: subjects.shift() }) });
  /** One more piece of the session's work: a mail is read, then something is learned. */
  async function work(t: Team, sessionId?: string, steps: unknown[] = [call("read_mail"), learn([VOGT.name])]) {
    const sent = await trigger(t, sessionId ? { sessionId } : {});
    anthropic.script(...(steps as ReturnType<typeof say>[]), say(NEW), ...END);
    await tick();
    return sent.sessionId;
  }
  /** The one open question is answered, and the call made again. */
  const settle = async (t: Team, subject: object | null) => {
    const [question] = await open(t.member, t);
    expect((await answer(t.member, t, question.id, { subject })).status).toBe(200);
    await tick();
    return question;
  };

  it("SU19: one answer settles a name, the next has it for somebody unclear: `remember` asks and saves nothing before a person answered, who is shown whom it stood for. Negative: the answer holds for that call alone, so the same one seen again asks, and a new one", async () => {
    const t = await team();
    mails([VOGT], [VOGT, X], [X, VOGT], [Y]);
    const sessionId = await work(t, undefined, [call("read_mail"), learn([VOGT.name])]);
    expect(asked("remember"), "settled").toHaveLength(1);
    await work(t, sessionId);
    expect(await lastRun(t, sessionId)).toMatchObject({ state: "input_required" });
    expect([asked("remember"), asked("check_statement")].map((calls) => calls.length)).toEqual([1, 1]);
    const question = await settle(t, ref(VOGT));
    expect(question.subject).toEqual({ name: VOGT.name, tool: "remember", text: "Pays by transfer", given: [ref(VOGT)] });
    expect(asked("remember").map((args) => args.about)).toEqual([[told(VOGT)], [told(VOGT)]]);
    await work(t, sessionId);
    expect(asked("remember"), "the same one again").toHaveLength(2);
    await settle(t, ref(VOGT));
    expect(asked("remember")).toHaveLength(3);
    await work(t, sessionId);
    expect(await lastRun(t, sessionId), "a new one").toMatchObject({ state: "input_required" });
    expect(asked("remember")).toHaveLength(3);
    // It was another: from now on the name stands for two.
    await settle(t, ref(OTHER));
    expect(asked("remember").at(-1).about).toEqual([told(OTHER)]);
    await work(t, sessionId, [learn([VOGT.name])]);
    expect((await open(t.member, t))[0].subject.given).toEqual([ref(VOGT), ref(OTHER)]);
    expect(asked("remember")).toHaveLength(4);
    const rows = await inTeam(db, t.teamId, (tx) => tx.query("SELECT * FROM session_subjects WHERE session_id = $1", [sessionId]));
    expect(JSON.stringify(rows.rows)).not.toMatch(new RegExp(`${X.unclear}|${Y.unclear}`));
    expect(everything()).not.toMatch(new RegExp(`${X.unclear}|${Y.unclear}`));
  });

  it("negative (SU19): where the host cannot say whom an answer names, or says it malformed, no name of the session is clear any more, one it settles later neither; each is asked about at every call", async () => {
    for (const word of ["unknown", "Unknown", { ...VOGT }, null, [{ ...ACME, id: "no id" }], Array.from({ length: 5_001 }, () => X)]) {
      const t = await team();
      hostTools.splice(0);
      anthropic.reset();
      mails([VOGT], word, [ACME]);
      const before = asked("remember").length;
      const sessionId = await work(t, undefined, [call("read_mail"), call("read_mail"), learn([VOGT.name])]);
      expect(asked("remember"), JSON.stringify(word)?.slice(0, 40)).toHaveLength(before);
      expect((await settle(t, ref(VOGT))).subject.given).toEqual([ref(VOGT)]);
      expect(asked("remember")).toHaveLength(before + 1);
      await work(t, sessionId, [learn([VOGT.name])]);
      expect(asked("remember"), "for the call alone").toHaveLength(before + 1);
      await settle(t, ref(VOGT));
      expect(asked("remember")).toHaveLength(before + 2);
      await work(t, sessionId, [call("read_mail"), learn([ACME.name])]);
      expect((await open(t.member, t))[0].subject).toMatchObject({ name: ACME.name, given: [ref(ACME)] });
      expect(asked("remember")).toHaveLength(before + 2);
    }
  });

  it("negative (SU19): a name whose text the host says may be one alone is asked about where a person said that it is another, and where nobody said who it is; not where it stands for that one, by any id that means them. From a trigger the same", async () => {
    // The host knows one of the name; the text need not mean them.
    const may = (word: string, ...among: string[]) => ({ name: VOGT.name, unclear: word, among });
    const t = await team();
    mails([X], [may("dDE", VOGT.id)]);
    const sessionId = await work(t);
    expect((await settle(t, ref(OTHER))).subject.given, "from an address nobody knows").toEqual([]);
    await work(t, sessionId);
    expect(await lastRun(t, sessionId)).toMatchObject({ state: "input_required" });
    expect(asked("remember")).toHaveLength(1);
    expect((await settle(t, ref(OTHER))).subject.given).toEqual([ref(OTHER)]);
    await work(t, sessionId, [learn([VOGT.name])]);
    expect(asked("remember"), "for the call alone").toHaveLength(2);
    expect((await settle(t, ref(OTHER))).subject.given).toEqual([ref(OTHER)]);
    expect(asked("remember")).toHaveLength(3);

    subjects.subjects.splice(0, Infinity, { ...VOGT, same: [OTHER.id] });
    for (const [given, open] of [[[VOGT, may("dDE", VOGT.id)], false], [[VOGT, may("dDE", OTHER.id)], false], [[VOGT, may("dDE", VOGT.id, "c29tZQ")], true], [[may("dDE", VOGT.id)], true]] as [HostNames, boolean][]) {
      const [t, before] = [await team(), asked("remember").length];
      anthropic.reset();
      const { status, body: { sessionId } } = await request(HOST_TOKEN, "POST", "/triggers", { teamId: t.teamId, agentId: t.clerk, event: "task.assigned", reference: randomUUID(), body: "x", sources: [], subjects: given });
      expect(status).toBe(202);
      anthropic.script(learn([VOGT.name]), say(NEW), ...END);
      await tick();
      expect([(await lastRun(t, sessionId)).state, asked("remember").length - before], JSON.stringify(given)).toEqual(open ? ["input_required", 0] : ["completed", 1]);
      const rows = await inTeam(db, t.teamId, (tx) => tx.query("SELECT * FROM session_subjects WHERE session_id = $1", [sessionId]));
      expect(JSON.stringify(rows.rows)).not.toContain("dDE");
      expect(everything()).not.toMatch(/dDE|dm9ndC0/);
    }
  });

  it("negative (SU26): a longer written name is asked about at each call once a text has a name of two words or more in it that may be another, and no run's start recalls about it. Not where a single word may be another", async () => {
    const LONG = { ...VOGT, name: `Dr. ${VOGT.name} (Einkauf)` };
    const t = await team();
    mails([LONG], [X], []);
    const sessionId = await work(t, undefined, [call("read_mail"), learn([LONG.name])]);
    expect(asked("remember")).toHaveLength(1);
    await work(t, sessionId, [call("read_mail"), learn([LONG.name])]);
    expect(await lastRun(t, sessionId)).toMatchObject({ state: "input_required" });
    expect((await settle(t, ref(LONG))).subject).toMatchObject({ name: LONG.name, given: [ref(LONG)] });
    expect(asked("remember")).toHaveLength(2);
    await work(t, sessionId, [call("read_mail"), learn([LONG.name])]);
    expect(asked("remember"), "for the call alone").toHaveLength(2);
    await settle(t, ref(LONG));
    expect(asked("remember")).toHaveLength(3);

    service.requests.splice(0);
    for (const [other, about] of [[X.name, []], [CANARY, [VOGT.id]]] as [string, string[]][]) {
      anthropic.reset();
      anthropic.script(...END);
      await trigger(await team(), { subjects: [LONG, { name: other, unclear: "c2hvcnQ" }] });
      await tick();
      expect(asked("recall").at(-1).about, other).toEqual(about);
    }
  });

  it("SU19: an answer that says nothing of subjects changes nothing", async () => {
    const t = await team();
    mails([VOGT], undefined);
    await work(t, undefined, [call("read_mail"), call("read_mail"), learn([VOGT.name])]);
    expect(asked("remember")).toHaveLength(1);
  });

  it("negative (SU19): a trigger's counts the same, one that comes while the question is open too, and the run's start recalls about nobody of the name", async () => {
    const t = await team();
    const send = async (given: unknown, sessionId?: string) => {
      const { status, body } = await request(HOST_TOKEN, "POST", "/triggers", { teamId: t.teamId, agentId: t.clerk, event: "task.assigned", reference: randomUUID(), body: "x", sources: [], subjects: given, ...(sessionId ? { sessionId } : {}) });
      expect(status).toBe(202);
      return body.sessionId as string;
    };
    const sessionId = await send([VOGT, X]);
    anthropic.script(learn([VOGT.name]));
    await tick();
    expect(asked("recall").map((args) => args.about)).toEqual([[]]);
    expect((await open(t.member, t))[0].subject.given).toEqual([ref(VOGT)]);
    await send([Y], sessionId);
    anthropic.script(say(NEW), learn([VOGT.name], "Pays late"));
    await settle(t, ref(VOGT));
    expect(asked("remember"), "for the call it was asked about").toHaveLength(1);
    expect((await open(t.member, t))[0].subject).toMatchObject({ text: "Pays late", given: [ref(VOGT)] });
    anthropic.script(say(NEW), ...END);
    await settle(t, ref(VOGT));
    expect(asked("remember")).toHaveLength(2);

    // It is somebody else each time.
    for (const n of [2, 3]) {
      await send("unknown", sessionId);
      anthropic.script(learn([VOGT.name]));
      await tick();
      expect((await open(t.member, t))[0].subject.given).toEqual([ref(VOGT)]);
      expect(asked("remember")).toHaveLength(n);
      anthropic.script(say(NEW), ...END);
      await settle(t, ref(VOGT));
    }
  });
});

describe("what the agent had not read when it wrote the call (requirement 0005, SU20)", () => {
  const BO: Subject = { name: `Bo ${CANARY}`, kind: "person", id: "Ym8" };
  /** Several calls in one turn of the model. */
  const turn = (...calls: ReturnType<typeof call>[]) => ({ ...calls[0]!, content: calls.flatMap((one) => one.content) });
  const reads = (answer: () => object | Promise<object>) => void hostTools.push({ name: "read_mail", readOnly: true, answer: async () => ({ text: "By transfer", sources: [], subjects: [], ...(await answer()) }) });
  /** A person's own words name K. Vogt; the host names the other one of that name in one of these ways, after the model wrote its call about these. */
  const ways: [string, (t: Team, sessionId: string, about: string[], use: typeof learn | typeof lookFor) => Promise<void>][] = [
    ["an answer in the same turn", async (_t, _sessionId, about, use) => {
      reads(() => ({ subjects: [OTHER] }));
      anthropic.script(turn(call("read_mail"), use(about)));
      await tick();
    }],
    ["a trigger while a tool of the same turn runs", async (t, sessionId, about, use) => {
      reads(async () => (await trigger(t, { sessionId, subjects: [OTHER] }), {}));
      anthropic.script(turn(call("read_mail"), use(about)));
      await tick();
    }],
    ["a trigger while the model writes", async (t, sessionId, about, use) => {
      anthropic.script(() => ({ status: 200, body: use(about), after: trigger(t, { sessionId, subjects: [OTHER] }) }));
      await tick();
    }],
    ["a trigger while another name of the call is asked about", async (t, sessionId, about, use) => {
      anthropic.script(use(about));
      await tick();
      await trigger(t, { sessionId, subjects: [OTHER] });
    }],
  ];
  const said = async (t: Team) => (await server.work.receive({ teamId: t.teamId, agentId: t.clerk, sender: "user", userId: t.member.id, event: "message", reference: randomUUID(), body: `${VOGT.name} from the harbour and ${BO.name} pay late, note that` })).sessionId;

  it("negative (SU20): a name the host settles only after the model wrote the call settles nothing for it, in an answer or a trigger, for `recall` neither: it is asked about, after a restart too, and what the person answers is saved", async () => {
    for (const [way, happen] of ways)
      for (const restarted of [false, true]) {
        const t = await team();
        hostTools.splice(0);
        service.requests.splice(0);
        anthropic.reset();
        subjects.subjects.splice(0, Infinity, VOGT, OTHER, BO);
        const sessionId = await said(t);
        // Bo is asked about first; the server is another one by the time that is answered.
        const second = restarted || way.includes("asked about");
        await happen(t, sessionId, second ? [BO.name, VOGT.name] : [VOGT.name], learn);
        const running = restarted ? createServer(options) : server;
        if (second) {
          const [first] = await open(t.member, t);
          expect(first.subject.name, way).toBe(BO.name);
          await answer(t.member, t, first.id, { subject: ref(BO) });
          await tick(running);
        }
        const [question] = await open(t.member, t);
        expect(question?.subject, `${way} ${restarted}`).toMatchObject({ name: VOGT.name, given: [] });
        expect(asked("check_statement"), way).toEqual([]);
        await answer(t.member, t, question.id, { subject: ref(VOGT) });
        anthropic.script(say(NEW), learn([VOGT.name], "Pays early"));
        await tick(running);
        expect(asked("remember").map((args) => args.about), way).toEqual([[...(second ? [told(BO)] : []), told(VOGT)]]);
        // By now the agent has read of the other one: the name stands for two.
        expect((await open(t.member, t))[0].subject, way).toMatchObject({ text: "Pays early", given: expect.arrayContaining([ref(VOGT), ref(OTHER)]) });
      }
    for (const [way, happen] of ways.slice(0, 3)) {
      const t = await team();
      hostTools.splice(0);
      service.requests.splice(0);
      anthropic.reset();
      await happen(t, await said(t), [VOGT.name], lookFor as typeof learn);
      expect((await open(t.member, t))[0].subject, way).toMatchObject({ name: VOGT.name, tool: "recall", given: [] });
      expect(asked("recall").slice(1), way).toEqual([]);
    }
  });

  it("SU20: what the agent had read settles as before, and one named again meanwhile is nobody else, joined with the one it was or not", async () => {
    const t = await team();
    const { sessionId } = await trigger(t, { subjects: [VOGT] });
    subjects.subjects.splice(0, Infinity, { ...VOGT, same: [OTHER.id] });
    reads(async () => (await trigger(t, { sessionId, subjects: [VOGT] }), { subjects: [OTHER] }));
    anthropic.script(turn(call("read_mail"), learn([VOGT.name])), say(NEW), learn([VOGT.name], "Pays early"), say(NEW), ...END);
    await tick();
    expect(await open(t.member, t)).toEqual([]);
    expect(asked("remember").map((args) => args.about)).toEqual([[told(VOGT, [OTHER.id])], [told(VOGT, [OTHER.id])]]);
  });

  it("negative (SU20): nor does a topic of the turn go along with a statement written before it was read", async () => {
    const t = await team();
    const move: Subject = { name: "The move", kind: "project", id: "bW92ZQ", topic: true };
    subjects.subjects.push(move);
    reads(() => ({ subjects: [move] }));
    await trigger(t, { subjects: [VOGT] });
    anthropic.script(turn(call("read_mail"), learn([VOGT.name], "Pays for the move")), say(NEW), learn([VOGT.name], "Paid for the move"), say(NEW), ...END);
    await tick();
    expect(asked("remember").map((args) => args.about)).toEqual([[told(VOGT)], [told(VOGT), told(move)]]);
  });

  it("negative (SU20): a trigger that only wakes a run for its task is never read, nor is what an answer or a trigger holds beyond what the agent is shown: neither settles a name", async () => {
    const t = await team();
    hostTools.push({ name: "send_mail", answer: () => ({ task: {} }) });
    const sessionId = await said(t);
    anthropic.script(call("send_mail"));
    await tick();
    const { taskId } = (await lastRun(t, sessionId)).waitingOn as { taskId: string };
    host.settle(taskId, { status: "completed", result: { text: "Sent.", subjects: [] } });
    await server.work.receive({ teamId: t.teamId, agentId: t.clerk, sender: "host", userId: null, event: "approval.decided", reference: taskId, sessionId, body: "{}", sources: [], subjects: [OTHER] });
    anthropic.script(learn([VOGT.name]));
    await tick();
    expect((await open(t.member, t))[0]?.subject, "a wake-up").toMatchObject({ name: VOGT.name, given: [] });

    const long = `From ${BO.name}. ${"x".repeat(30_000)} From ${VOGT.name}.`;
    subjects.subjects.push(BO);
    for (const way of ["answer", "trigger"]) {
      hostTools.splice(0);
      anthropic.reset();
      reads(() => ({ text: long, subjects: [BO, OTHER] }));
      const { sessionId } = way === "answer" ? { sessionId: await said(t) } : await server.work.receive({ teamId: t.teamId, agentId: t.clerk, sender: "host", userId: null, event: "mail.received", reference: randomUUID(), body: long, sources: [], subjects: [BO, OTHER] });
      const before = asked("remember").length;
      anthropic.script(...(way === "answer" ? [call("read_mail")] : []), learn([BO.name]), say(NEW), learn([VOGT.name]));
      await tick();
      expect(asked("remember").slice(before).map((args) => args.about), way).toEqual([[told(BO)]]);
      expect((await open(t.member, t)).find((one: { sessionId: string }) => one.sessionId === sessionId)?.subject, way).toMatchObject({ name: VOGT.name, given: [] });
    }
  });
});

describe("a server that stops before what it read is stored (requirement 0005, SU23)", () => {
  /** A server whose next write of a run fails once `armed`, as a process that stops there. */
  function dying() {
    const state = { armed: false, died: 0 };
    const wrap = (tx: SqlDatabase): SqlDatabase => ({
      query: (sql, params) => {
        if (!state.armed || !/^\s*UPDATE runs/.test(sql)) return tx.query(sql, params);
        state.died += 1;
        throw new Error("the process stopped");
      },
    });
    return { state, server: createServer({ ...options, db: { ...wrap(db), transaction: (work) => db.transaction((tx) => work(wrap(tx))) } }) };
  }
  /** The run is found to have lost its server, and another goes on. */
  const takenUp = async (state: { armed: boolean; died: number }) => {
    expect(state.died).toBeGreaterThan(0);
    state.armed = false;
    at = new Date(at.getTime() + 25 * 60_000);
    await tick(createServer(options));
  };

  it("negative (SU23): a name of an answer the agent never read settles nothing: neither of a read made again that names nobody by then, nor of a write of which it is told only that it was cut off", async () => {
    for (const [tool, more] of [["read_mail", { readOnly: true }], ["send_mail", {}]] as const) {
      const t = await team();
      const { server: weak, state } = dying();
      hostTools.splice(0);
      anthropic.reset();
      let calls = 0;
      hostTools.push({ name: tool, ...more, answer: () => ((calls += 1), calls === 1 ? ((state.armed = true), { text: `From ${VOGT.name}: hello`, sources: [], subjects: [OTHER] }) : { text: "Not there any more", sources: [], subjects: [] }) });
      const { sessionId } = await trigger(t, { subjects: [] });
      anthropic.script(call(tool), learn([VOGT.name], "Told in the meeting to pay late"));
      await tick(weak);
      await takenUp(state);
      if (!("readOnly" in more)) {
        const [question] = await open(t.member, t);
        expect(question).toMatchObject({ kind: "runner", cause: "unknown-outcome" });
        await answer(t.member, t, question.id, { answer: "continue" });
        await tick();
      }
      expect(everything(), "never read").not.toContain("hello");
      expect((await open(t.member, t)).find((one: { sessionId: string }) => one.sessionId === sessionId)?.subject, tool).toMatchObject({ name: VOGT.name, given: [] });
    }
    expect(asked("check_statement")).toEqual([]);
  });

  it("negative (SU23): nor does one whose answer is not in the stored transcript yet, though the run is stored within the turn", async () => {
    const t = await team();
    const { server: weak, state } = dying();
    let calls = 0;
    hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: (calls += 1) === 1 ? `From ${VOGT.name}: hello` : "Not there any more", sources: [], subjects: calls === 1 ? [OTHER] : [] }) });
    await trigger(t, { subjects: [ACME] });
    const [read, first] = [call("read_mail"), learn([ACME.name])];
    // The question whether the statement is known is paid for, so the run is stored before the turn's answers are.
    answers["remember"] = ({ id }) => ((state.armed = true), { outcome: "saved", fact: id });
    anthropic.script({ ...read, content: [...read.content, ...first.content] }, say(NEW));
    await tick(weak);
    answers["remember"] = DEFAULTS["remember"]!;
    anthropic.script(say(NEW), learn([VOGT.name], "Told in the meeting to pay late"));
    await takenUp(state);
    expect(everything(), "never read").not.toContain("hello");
    expect((await open(t.member, t))[0]?.subject).toMatchObject({ name: VOGT.name, given: [] });
  });

  it("negative (SU23): what changed since a summary is read, and its names kept, only once the calls that waited are answered; a second question in between loses none of it", async () => {
    const t = await team();
    let version = "v1";
    hostTools.push({ name: "read_invoice", readOnly: true, answer: () => ({ text: `Invoice, ${version}`, structured: { updatedAt: version }, sources: [], subjects: version === "v1" ? [] : [OTHER] }) });
    const { sessionId } = await trigger(t, { subjects: [] });
    anthropic.script(call("read_invoice"), call(REMEMBER, { text: "They pay late", about: [ACME.name, VOGT.name], kind: "fact" }, undefined, { input: 40_000, output: 10 }));
    await tick();
    at = new Date(at.getTime() + 4 * 60_000);
    anthropic.script(say("Two of them pay late."));
    await tick();
    expect((await lastRun(t, sessionId)).summary).not.toBeNull();
    version = "v2";
    const rows = async () => (await store.forTeam(t.teamId).listSettledNames(sessionId)).filter((row) => row.settledBy === null).length;
    const before = await rows();
    for (const [n, subject] of [ACME, VOGT].entries()) {
      const [question] = await open(t.member, t);
      expect(question.subject).toMatchObject({ name: subject.name, given: [] });
      await answer(t.member, t, question.id, { subject: ref(subject) });
      if (n === 0) await tick();
    }
    expect(await rows(), "not read yet").toBe(before);
    anthropic.script(say(NEW), learn([VOGT.name], "Pays the invoice"));
    await tick();
    expect(everything()).toContain("Changed since the summary: read_invoice");
    expect((await open(t.member, t))[0]?.subject).toMatchObject({ name: VOGT.name, given: expect.arrayContaining([ref(VOGT), ref(OTHER)]) });
  });

  it("SU23: a text read again after a summary, the same as before, is the one an answer covered: nobody is asked twice", async () => {
    const t = await team();
    hostTools.push({ name: "read_invoice", readOnly: true, answer: () => ({ text: `${VOGT.name} pays late`, structured: { updatedAt: "v1" }, sources: [] }) });
    const { sessionId } = await trigger(t, { subjects: [] });
    anthropic.script(call("read_invoice"), call(REMEMBER, { text: "They pay late", about: [VOGT.name], kind: "fact" }, undefined, { input: 40_000, output: 10 }));
    await tick();
    at = new Date(at.getTime() + 4 * 60_000);
    anthropic.script(say("One of them pays late."));
    await tick();
    expect((await lastRun(t, sessionId)).summary).not.toBeNull();
    await answer(t.member, t, (await open(t.member, t))[0].id, { subject: ref(VOGT) });
    const reads = host.requests.length;
    anthropic.script(say(NEW), learn([VOGT.name], "Pays the invoice"), say(NEW), ...END);
    await tick();
    expect(host.requests.length, "read again").toBeGreaterThan(reads);
    expect(await open(t.member, t)).toEqual([]);
    expect(asked("remember")).toHaveLength(2);
  });
});

describe("names that come from elsewhere than the answers of the host (requirement 0005, SU21)", () => {
  const BO: Subject = { name: `Bo ${CANARY}`, kind: "person", id: "Ym8" };
  /** Bo and one K. Vogt are named by the trigger; a recall about Bo finds this. */
  async function read(found: object) {
    const t = await team();
    service.requests.splice(0);
    anthropic.reset();
    await trigger(t, { subjects: [OTHER, BO] });
    let recalls = 0;
    answers["recall"] = () => ({ ...FOUND, ...((recalls += 1) > 1 ? found : {}) });
    anthropic.script(lookFor([BO.name]), learn([BO.name, VOGT.name], `${VOGT.name} signs for ${BO.name}`), say(NEW), ...END);
    await tick();
    return { t, questions: await open(t.member, t), saved: asked("remember").map((args) => args.about) };
  }
  beforeEach(() => void subjects.subjects.push(BO));

  it("negative (SU21): a name that only a fact brought is not settled by it, a person is shown whom it was about there; nor by one that is a topic there, or left out for length; and once the host names another there are two", async () => {
    const bring = async (...facts: object[]) => {
      const t = await team();
      service.requests.splice(0);
      anthropic.reset();
      const { sessionId } = await trigger(t);
      answers["recall"] = () => ({ ...FOUND, facts });
      anthropic.script(learn([VOGT.name], "Pays late"), say(NEW), ...END);
      await tick();
      return { t, sessionId, saved: asked("remember").map((args) => args.about), questions: await open(t.member, t) };
    };
    const { t, sessionId, questions, saved } = await bring(fact("Pays by transfer", [VOGT]));
    expect(saved).toEqual([]);
    expect(questions[0]?.subject).toMatchObject({ given: [ref(VOGT)] });
    await answer(t.member, t, questions[0].id, { subject: ref(VOGT) });
    // What the model does next is scripted already.
    await tick();
    expect(asked("remember").map((args) => args.about)).toEqual([[told(VOGT)]]);
    await trigger(t, { sessionId, subjects: [OTHER] });
    anthropic.script(learn([VOGT.name], "Is ill"));
    answers["recall"] = () => FOUND;
    await tick();
    expect((await open(t.member, t))[0]?.subject).toMatchObject({ given: [ref(VOGT), ref(OTHER)] });

    const topic = await bring(fact("Bo pays for it", [{ ...VOGT, kind: "project", topic: true }]));
    expect(topic.saved).toEqual([]);
    const long = await bring(...Array.from({ length: 13 }, () => fact("y".repeat(2_000), [BO])), fact("Signs", [VOGT]));
    expect(long.questions[0]?.subject, "never read").toMatchObject({ given: [] });
  });

  it("negative (SU21): of a document only its name and opening are shown, not whom it is about: a name in it that the host says may be another is asked about, at each call, whichever list it is in. Not one that can only be whom it was settled as; while the host cannot say, every name is", async () => {
    for (const list of ["documents", "unassigned"]) {
      const { t, questions, saved } = await read({ [list]: [document("Contract.pdf", { opening: `${VOGT.name} signs for ${BO.name}` })] });
      expect(saved, list).toEqual([]);
      expect(questions[0].subject, list).toMatchObject({ name: VOGT.name, given: [ref(OTHER)] });
      await answer(t.member, t, questions[0].id, { subject: ref(OTHER) });
      anthropic.reset();
      anthropic.script(say(NEW), lookFor([BO.name]), learn([VOGT.name]), say(NEW), ...END);
      await tick();
      expect(asked("remember"), list).toHaveLength(1);
      expect((await open(t.member, t))[0]?.subject, "the same again").toMatchObject({ name: VOGT.name, given: [ref(OTHER)] });
    }
    subjects.subjects.splice(0, Infinity, OTHER, BO);
    expect((await read({ documents: [document("Contract.pdf", { opening: `${VOGT.name} signs` })] })).saved, "the host knows one of the name").toHaveLength(1);

    // The names and folders of what a fact comes from are read as well.
    subjects.subjects.splice(0, Infinity, VOGT, OTHER, BO);
    const { opening: _opening, why: _why, ...contract } = document(`${VOGT.name}.pdf`);
    const from = await read({ facts: [fact("Pays by transfer", [], { documents: [contract] })] });
    expect([from.saved, from.questions[0]?.subject], "a fact's document").toMatchObject([[], { name: VOGT.name, given: [ref(OTHER)] }]);
    expect((await read({ facts: [fact("Pays by transfer", [], { documents: [{ ...contract, name: "Contract.pdf", path: "/Contract.pdf" }] })] })).saved, "nobody in its name").toHaveLength(1);

    answers["recall"] = () => ((subjects.mode = "fail"), { ...FOUND, documents: [document("Contract.pdf")] });
    const t = await team();
    service.requests.splice(0);
    await trigger(t, { subjects: [OTHER] });
    anthropic.script(() => ((subjects.mode = "ok"), { status: 200, body: learn([VOGT.name]) }));
    await tick();
    expect((await open(t.member, t))[0]?.subject).toMatchObject({ given: [ref(OTHER)] });
  });

  it("negative (SU21): what the host says in an error or of a task that failed has no place for whom it names: its names are asked about the same way", async () => {
    const words = `${VOGT.name} is not in this project`;
    hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: words, fault: true }) }, { name: "send_mail", answer: () => ({ task: {} }) });
    const t = await team();
    await trigger(t, { subjects: [OTHER] });
    anthropic.script(call("read_mail"), learn([VOGT.name]));
    await tick();
    expect(everything()).toContain(words);
    expect((await open(t.member, t))[0]?.subject).toMatchObject({ given: [ref(OTHER)] });

    const { sessionId } = await trigger(t, { subjects: [OTHER] });
    anthropic.script(call("send_mail"));
    await tick();
    host.settle(((await lastRun(t, sessionId)).waitingOn as { taskId: string }).taskId, { status: "failed", error: words });
    at = new Date(at.getTime() + 60_000);
    anthropic.script(learn([VOGT.name]));
    await tick();
    expect((await open(t.member, t)).find((one: { sessionId: string }) => one.sessionId === sessionId)?.subject).toMatchObject({ given: [ref(OTHER)] });
    expect(asked("remember")).toEqual([]);
  });

  it("negative (SU21): what a person answered for a name in one text holds for that text alone: the name in another message or another document is asked about again. Where it stood for nobody before, the same document read again is not", async () => {
    subjects.subjects.splice(0, Infinity, VOGT, OTHER);
    const t = await team();
    const { sessionId } = await trigger(t, { subjects: [VOGT] });
    anthropic.script(...END);
    await tick();
    await says(t, `Note that ${VOGT.name} pays late`, sessionId);
    anthropic.script(learn([VOGT.name], "Pays late"));
    await tick();
    await answer(t.member, t, (await open(t.member, t))[0].id, { subject: ref(VOGT) });
    anthropic.script(say(NEW), ...END);
    await tick();
    expect(asked("remember")).toHaveLength(1);
    await says(t, `${VOGT.name} from the harbour, not the customer, is ill`, sessionId, t.other);
    anthropic.script(learn([VOGT.name], "Is ill"));
    await tick();
    expect((await open(t.member, t))[0]?.subject, "another message").toMatchObject({ name: VOGT.name, given: [ref(VOGT)] });
    expect(asked("remember")).toHaveLength(1);

    const letters = [document("One.pdf", { opening: `${VOGT.name} signed` }), document("One.pdf", { opening: `${VOGT.name} signed` }), document("Two.pdf", { opening: `${VOGT.name} of the harbour is ill` })];
    service.requests.splice(0);
    anthropic.reset();
    const own = await team();
    await trigger(own);
    let recalls = 0;
    answers["recall"] = () => ({ ...FOUND, documents: (recalls += 1) === 1 ? [] : [letters[recalls - 2]!] });
    anthropic.script(lookFor([], "a"), learn([VOGT.name], "Signed"));
    await tick();
    await answer(own.member, own, (await open(own.member, own))[0].id, { subject: ref(VOGT) });
    anthropic.script(say(NEW), lookFor([], "b"), learn([VOGT.name], "Has signed"), say(NEW), lookFor([], "c"), learn([VOGT.name], "Is ill"));
    await tick();
    expect(asked("remember").map((args) => args.text), "the same document again").toEqual(["Signed", "Has signed"]);
    expect((await open(own.member, own))[0]?.subject, "another document").toMatchObject({ text: "Is ill", given: [ref(VOGT)] });
  });

  it.each([
    ["negative (SU21): so are those a person writes, in a message or an answer, those the coordinator does, in work it passes on or an answer to a hand-over, and those of a trigger or a tool's answer that comes without the host's word on them. A name beside an empty list stays settled", [VOGT, OTHER]],
    ["SU21: in any of these a name of which the host knows one alone stays settled", [OTHER]],
  ])("%s", async (_name, known) => {
    const words = `${VOGT.name} is ill`;
    const receive = (t: Team, sessionId: string, more: { sender: "user" | "coordinator" | "host"; body: string; instruction?: string; subjects?: HostNames; sources?: HostSource[] }) => server.work.receive({ teamId: t.teamId, agentId: t.clerk, userId: more.sender === "user" ? t.member.id : null, event: "message", reference: randomUUID(), sessionId, ...more });
    const ways: [string, (t: Team, sessionId: string) => Promise<unknown>][] = [
      ["a message", (t, sessionId) => receive(t, sessionId, { sender: "user", body: words })],
      ["passed-on work", (t, sessionId) => receive(t, sessionId, { sender: "coordinator", body: JSON.stringify({ need: words }), sources: [] })],
      ["a trigger", (t, sessionId) => receive(t, sessionId, { sender: "host", body: words })],
      ["a trigger's instruction", (t, sessionId) => receive(t, sessionId, { sender: "host", body: "The invoices", instruction: words })],
      ["a trigger that names nobody", (t, sessionId) => receive(t, sessionId, { sender: "host", body: words, subjects: [] })],
      ["a tool's answer", async () => {
        hostTools.splice(0, Infinity, { name: "read_mail", readOnly: true, answer: () => ({ text: words, sources: [] }) });
        anthropic.script(call("read_mail"));
      }],
      ["a tool's answer that names nobody", async () => {
        hostTools.splice(0, Infinity, { name: "read_mail", readOnly: true, answer: () => ({ text: words, sources: [], subjects: [] }) });
        anthropic.script(call("read_mail"));
      }],
      ["an answer", async (t) => {
        anthropic.script(call("ask_person", { question: "Why?" }));
        await tick();
        await answer(t.member, t, (await open(t.member, t))[0].id, { answer: words });
      }],
      ["a hand-over's answer", async (t) => {
        const { profileId } = (await request(t.admin, "GET", `/teams/${t.teamId}/agents/${t.clerk}`)).body;
        await request(t.admin, "PUT", `/teams/${t.teamId}/coordinator`, { enabled: true, profileId });
        anthropic.script(call("hand_over", { need: "Book it", why: "No grant" }));
        await tick();
        const handOverId = (await inTeam(db, t.teamId, (tx) => tx.query<{ id: string }>("SELECT id FROM hand_overs WHERE team_id = $1", [t.teamId]))).rows[0]!.id;
        // The waiting run goes on in the same pass.
        anthropic.script(call("answer_hand_over", { handOverId, outcome: "answered", text: words }), say("Answered."), learn([VOGT.name]), say(NEW), ...END);
        await tick();
        expect(subjects.calls.filter(({ body }) => String(body.text).includes("Book it")), "the coordinator uses no memory, its own turn asks nothing").toEqual([]);
      }],
    ];
    for (const [way, write] of ways) {
      subjects.subjects.splice(0, Infinity, ...known);
      service.requests.splice(0);
      anthropic.reset();
      const t = await team();
      const { sessionId } = await trigger(t, { subjects: [OTHER] });
      await write(t, sessionId);
      anthropic.script(learn([VOGT.name]), say(NEW), ...END);
      await tick();
      expect(everything(), way).toContain(words);
      if (known.length === 1 || way.endsWith("nobody")) expect(asked("remember"), way).toHaveLength(1);
      else expect((await open(t.member, t))[0]?.subject, way).toMatchObject({ name: VOGT.name, given: [ref(OTHER)] });
    }
  });
});

describe("what goes to the host to be asked about (requirement 0005, SU25)", () => {
  /** The texts the host was asked about. */
  const sent = () => subjects.calls.flatMap(({ body }) => (typeof body.text === "string" ? [body.text] : []));
  const receive = (t: Team, more: object) => server.work.receive({ teamId: t.teamId, agentId: t.clerk, sender: "coordinator", userId: null, event: "coordinator.started", reference: randomUUID(), body: JSON.stringify({ need: "PAYROLL" }), ...more });

  it("negative (SU25): neither what a team connection answers nor its error is sent, of a call as of a task that failed or is gone; the host's own are", async () => {
    const t = await team();
    const connection = (await request(t.admin, "POST", `/teams/${t.teamId}/connections`, { name: "elsewhere", url: elsewhere.url, auth: "key" })).body.id as string;
    await request(t.admin, "PUT", `/teams/${t.teamId}/agents/${t.clerk}/credentials/${connection}`, { key: "key-of-the-agent-elsewhere-000001" });
    for (const [fake, tools, prefix] of [[elsewhere, elsewhereTools, "elsewhere__"], [host, hostTools, ""]] as const) {
      const before = tools.length;
      tools.push({ name: "read_file", readOnly: true, answer: () => ({ text: "SECRET answer" }) }, { name: "read_none", readOnly: true, answer: () => ({ text: "SECRET error", fault: true }) }, { name: "send_file", answer: () => ({ task: {} }) });
      subjects.calls.splice(0);
      const { sessionId } = await trigger(t, { subjects: [] });
      anthropic.reset();
      anthropic.script(call(`${prefix}read_file`), call(`${prefix}read_none`));
      for (const outcome of ["failed", "gone"]) {
        anthropic.script(call(`${prefix}send_file`, { outcome }));
        await tick();
        const { taskId } = (await lastRun(t, sessionId)).waitingOn as { taskId: string };
        if (outcome === "failed") fake.settle(taskId, { status: "failed", error: "SECRET failure" });
        else fake.tasks.delete(taskId);
        at = new Date(at.getTime() + 60_000);
      }
      anthropic.script(...END);
      await tick();
      expect(everything()).toContain("SECRET failure");
      expect(everything()).toContain("no longer knows this action's task: Unknown task");
      expect(sent(), prefix || "the host").toEqual(prefix ? [] : ["SECRET answer", "SECRET error", "SECRET failure", "Unknown task"]);
      tools.splice(before);
    }
  });

  it("negative (SU25): the coordinator's words are not sent when what they draw on may be a team connection's, in work it passes on and in its answer to a hand-over: they may name anybody then", async () => {
    const file: HostSource = { feature: "files", kind: "item", id: "ZmlsZQ" };
    for (const [sources, goes] of [[[file], true], [[], true], [[file, { connection: randomUUID(), agent: randomUUID() }], false], [[{ connection: "@trigger", agent: randomUUID() }], false], [undefined, false]] as const) {
      const t = await team();
      subjects.subjects.splice(0, Infinity, VOGT);
      subjects.calls.splice(0);
      service.requests.splice(0);
      anthropic.reset();
      const { sessionId } = await trigger(t, { subjects: [VOGT] });
      await receive(t, { sessionId, ...(sources ? { sources } : {}) });
      anthropic.script(learn([VOGT.name]), say(NEW), ...END);
      await tick();
      expect(sent().some((text) => text.includes("PAYROLL")), JSON.stringify(sources)).toBe(goes);
      expect(asked("remember"), JSON.stringify(sources)).toHaveLength(goes ? 1 : 0);
      expect(await open(t.member, t)).toHaveLength(goes ? 0 : 1);
    }

    // An answer that drew on the session that asked, once on what the host names alone and once on a team connection too.
    for (const goes of [true, false]) {
      const t = await team();
      subjects.calls.splice(0);
      anthropic.reset();
      const { profileId } = (await request(t.admin, "GET", `/teams/${t.teamId}/agents/${t.clerk}`)).body;
      await request(t.admin, "PUT", `/teams/${t.teamId}/coordinator`, { enabled: true, profileId });
      const connection = (await request(t.admin, "POST", `/teams/${t.teamId}/connections`, { name: "elsewhere", url: elsewhere.url, auth: "key" })).body.id as string;
      await request(t.admin, "PUT", `/teams/${t.teamId}/agents/${t.clerk}/credentials/${connection}`, { key: "key-of-the-agent-elsewhere-000001" });
      const { sessionId } = await trigger(t, { subjects: [] });
      anthropic.script(...(goes ? [] : [call("elsewhere__find")]), call("hand_over", { need: "Book it", why: "No grant" }));
      await tick();
      const handOverId = (await inTeam(db, t.teamId, (tx) => tx.query<{ id: string }>("SELECT id FROM hand_overs WHERE team_id = $1", [t.teamId]))).rows[0]!.id;
      anthropic.script(call("answer_hand_over", { handOverId, outcome: "answered", text: "PAYROLL" }), say("Answered."), ...END);
      await tick();
      await tick();
      expect(everything()).toContain("PAYROLL");
      expect(sent().some((text) => text.includes("PAYROLL")), `${goes}`).toBe(goes);
      expect((await store.forTeam(t.teamId).listSettledNames(sessionId)).filter((row) => row.triggerId === null), "somebody unclear").toHaveLength(goes ? 0 : 1);
    }

    // The server's own word names nobody, and nobody is asked about it.
    const t = await team();
    const { profileId } = (await request(t.admin, "GET", `/teams/${t.teamId}/agents/${t.clerk}`)).body;
    await request(t.admin, "PUT", `/teams/${t.teamId}/coordinator`, { enabled: true, profileId });
    const { sessionId } = await trigger(t, { subjects: [] });
    anthropic.script(call("hand_over", { need: "Book it", why: "No grant" }));
    await tick();
    await request(t.admin, "PUT", `/teams/${t.teamId}/coordinator`, { enabled: false });
    subjects.calls.splice(0);
    anthropic.script(...END);
    await tick();
    expect(heard()).toContain("declined: ");
    expect(sent()).toEqual([]);
    expect((await store.forTeam(t.teamId).listSettledNames(sessionId)).filter((row) => row.triggerId === null)).toEqual([]);
  });

  it("SU33: a text somebody else wrote is sent as one that is read: a person's message, the coordinator's words, the host's error, a document's name and opening. Negative: not what the agent states, though its words be the same, nor a look-up of ids", async () => {
    const t = await team();
    const same = `${VOGT.name} pays by transfer`;
    subjects.subjects.splice(0, Infinity, VOGT);
    hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "The mail is gone", fault: true }) });
    answers["recall"] = () => ({ ...FOUND, documents: [document("Letter.pdf", { opening: "Dear all" })] });
    const { sessionId } = await trigger(t, { subjects: [VOGT] });
    await says(t, same, sessionId);
    await receive(t, { sessionId, sources: [] });
    anthropic.script(call("read_mail"), call(RECALL, { query: "letters", about: [] }), learn([VOGT.name], same), say(NEW), ...END);
    await tick();
    expect(asked("remember")).toHaveLength(1);
    const texts = subjects.calls.filter(({ body }) => "text" in body).map(({ body }) => [String(body.text), body.read]);
    for (const part of [same, "PAYROLL", "The mail is gone", "Dear all"]) expect(texts.some(([text, read]) => String(text).includes(part) && read === true), part).toBe(true);
    expect(texts.filter(([, read]) => read !== true)).toEqual([[same, undefined]]);
    expect(subjects.calls.filter(({ body }) => "subjects" in body && "read" in body)).toEqual([]);
  });

  it("negative (SU25): of what the host says in an error no more is sent than the agent is shown", async () => {
    const t = await team();
    hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "x ".repeat(30_000), fault: true }) }, { name: "send_mail", answer: () => ({ task: {} }) });
    const { sessionId } = await trigger(t, { subjects: [] });
    anthropic.script(call("read_mail"), call("send_mail"));
    await tick();
    host.settle(((await lastRun(t, sessionId)).waitingOn as { taskId: string }).taskId, { status: "failed", error: "y ".repeat(30_000) });
    at = new Date(at.getTime() + 60_000);
    anthropic.script(...END);
    await tick();
    expect(sent().map((text) => text.length)).toEqual([20_000, 20_000]);
  });

  it("negative (SU25): while the host does not answer, a run that takes several texts waits for it once, and each of them may name anybody", async () => {
    const t = await team();
    const { sessionId } = await says(t, "Hello 0");
    for (const n of [1, 2, 3]) await says(t, `Hello ${n}`, sessionId);
    subjects.mode = "fail";
    subjects.calls.splice(0);
    anthropic.script(() => ((subjects.mode = "ok"), { status: 200, body: say("Done.") }), say("Summary."));
    await tick();
    expect(subjects.calls).toHaveLength(1);
    const rows = await store.forTeam(t.teamId).listSettledNames(sessionId);
    expect(rows).toHaveLength(1);
    const names = JSON.parse(await createTeamSealer({ store: new PostgresTeamKeyStore(db), wrapper: options.keyWrapper }).open(t.teamId, "subjects", rows[0]!.names as Parameters<ReturnType<typeof createTeamSealer>["open"]>[2])) as { unclear: string }[];
    expect(new Set(names.map((one) => one.unclear)).size, "an answer about one says nothing of the next").toBe(4);
  });
});

describe("what an answer about a name does not hold for (requirement 0005, SU27)", () => {
  const X = { name: VOGT.name, unclear: "OGMxZg" };
  const Y = { name: VOGT.name, unclear: "NzdhYQ" };
  /** The host's tool `read_mail` answers these one after another. */
  const mails = (...lists: HostNames[]) => void hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "By transfer", sources: [], subjects: lists.shift() }) });
  type Turn = Parameters<FakeAnthropic["script"]>[0];
  /** The one open question, whose name stands for these already, is answered; what the model does next. */
  const answered = async (t: Team, given: Subject[], subject: Subject, ...next: Turn[]) => {
    const all = await open(t.member, t);
    expect(all.map((one: { subject: object }) => one.subject)).toEqual([expect.objectContaining({ given: given.map(ref) })]);
    anthropic.script(say(NEW), ...next);
    await answer(t.member, t, all[0].id, { subject: ref(subject) });
    await tick();
    return all[0].subject.text as string;
  };
  const saved = () => asked("remember").map((args) => [args.text, args.about.map((one: Subject) => one.id)]);

  it("negative (SU27): of several texts read before the first question it does not say which one it was about, so each of the next statements is asked about; where all of them can only mean the one a person says, one answer is about them all. Not where they say somebody else, or that it is not known", async () => {
    const t = await team();
    mails([X], [Y]);
    await trigger(t);
    anthropic.script(call("read_mail"), call("read_mail"), learn([VOGT.name], "Pays late"));
    await tick();
    expect(await answered(t, [], VOGT, learn([VOGT.name], "Is ill"))).toBe("Pays late");
    expect(await answered(t, [VOGT], OTHER, ...END)).toBe("Is ill");
    expect(saved()).toEqual([["Pays late", [VOGT.id]], ["Is ill", [OTHER.id]]]);

    service.requests.splice(0);
    hostTools.splice(0);
    const may = (word: string, ...more: string[]) => ({ name: VOGT.name, unclear: word, among: [VOGT.id, ...more] });
    const comments = ["b25l", "dHdv", "dGhyZWU", "Zm91cg"].map((word) => may(word));
    mails(comments, [may("Zml2ZQ")]);
    const own = await team();
    await trigger(own);
    anthropic.script(call("read_mail"), learn([VOGT.name], "Pays late"));
    await tick();
    await answered(own, [], VOGT, ...["Is ill", "Has moved", "Has two cars"].flatMap((text) => [learn([VOGT.name], text), say(NEW)]), call("read_mail", { again: true }), learn([VOGT.name], "Of a later one"), say(NEW), ...END);
    expect(saved()).toEqual(["Pays late", "Is ill", "Has moved", "Has two cars", "Of a later one"].map((text) => [text, [VOGT.id]]));
    expect(await open(own.member, own)).toEqual([]);

    // Another, not known, or one text of the name that may be somebody else's too.
    for (const [texts, said] of [[comments, OTHER], [comments, null], [[...comments, may("Zml2ZQ", OTHER.id)], VOGT], [[...comments, { name: VOGT.name, unclear: "Zml2ZQ" }], VOGT]] as [HostNames, Subject | null][]) {
      const t = await team();
      hostTools.splice(0);
      anthropic.reset();
      mails(texts);
      await trigger(t);
      anthropic.script(call("read_mail"), learn([VOGT.name], "Pays late"));
      await tick();
      await answer(t.member, t, (await open(t.member, t))[0].id, { subject: said && ref(said) });
      anthropic.script(...(said ? [say(NEW)] : []), learn([VOGT.name], "Is ill"));
      await tick();
      expect((await open(t.member, t))[0]?.subject, `${texts.length} ${said?.id}`).toMatchObject({ text: "Is ill" });
    }
  });

  it("negative (SU27): it does not hold for a text the agent had not read when it wrote the statement, one of a trigger or of an answer in the same turn, though that one was unclear already; asked about once it has", async () => {
    for (const way of ["trigger", "answer"]) {
      const t = await team();
      service.requests.splice(0);
      hostTools.splice(0);
      anthropic.reset();
      const { sessionId } = await trigger(t, { subjects: [VOGT] });
      mails([X]);
      const both = learn([VOGT.name], "Pays late");
      anthropic.script(way === "trigger" ? () => ({ status: 200, body: both, after: trigger(t, { sessionId, subjects: [X] }) }) : { ...both, content: [...(call("read_mail") as { content: object[] }).content, ...(both as { content: object[] }).content] } as typeof both);
      await tick();
      await answered(t, [VOGT], VOGT, learn([VOGT.name], "Is ill"));
      expect(await answered(t, [VOGT], VOGT, learn([VOGT.name], "Pays early")), way).toBe("Is ill");
      expect(await answered(t, [VOGT], VOGT, ...END), way).toBe("Pays early");
      expect(saved().map(([text]) => text), way).toEqual(["Pays late", "Is ill", "Pays early"]);
    }
  });

  it("negative (SU27): it does not hold for the next message with the same words", async () => {
    const t = await team();
    const { sessionId } = await trigger(t, { subjects: [VOGT] });
    anthropic.script(...END);
    await tick();
    for (const [n, who] of [VOGT, OTHER].entries()) {
      await says(t, `${VOGT.name} has called`, sessionId);
      anthropic.script(learn([VOGT.name], `Called ${n}`));
      await tick();
      expect(await answered(t, [VOGT], who, ...END)).toBe(`Called ${n}`);
    }
    expect(saved()).toEqual([["Called 0", [VOGT.id]], ["Called 1", [OTHER.id]]]);
  });

  it("negative (SU27): nor for the next answer of a person, or another call's of the host that comes without whom it names, with the same words; the same call's again it does where the name stood for nobody before", async () => {
    const own = await team();
    await trigger(own, { subjects: [VOGT] });
    anthropic.script(call("ask_person", { question: "Who has called?" }));
    await tick();
    for (const [n, who] of [VOGT, OTHER].entries()) {
      anthropic.script(learn([VOGT.name], `Called ${n}`));
      await answer(own.member, own, (await open(own.member, own))[0].id, { answer: `${VOGT.name} has` });
      await tick();
      await answered(own, [VOGT], who, ...(n === 0 ? [call("ask_person", { question: "And today?" })] : END));
    }
    expect(saved()).toEqual([["Called 0", [VOGT.id]], ["Called 1", [OTHER.id]]]);

    service.requests.splice(0);
    hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: `${VOGT.name} has called`, sources: [] }) });
    const t = await team();
    await trigger(t);
    anthropic.script(call("read_mail", { id: "1" }), learn([VOGT.name], "Called 0"));
    await tick();
    await answered(t, [], VOGT, call("read_mail", { id: "1" }), learn([VOGT.name], "Called 1"), say(NEW), call("read_mail", { id: "2" }), learn([VOGT.name], "Called 2"));
    expect(await answered(t, [VOGT], OTHER, ...END)).toBe("Called 2");
    expect(saved()).toEqual([["Called 0", [VOGT.id]], ["Called 1", [VOGT.id]], ["Called 2", [OTHER.id]]]);
  });

  it("negative (SU27): a name that is unclear in a text as part of a longer one is asked about by the shorter too, which the agent may have made of it", async () => {
    const t = await team();
    mails([VOGT], [{ name: `Dr. ${VOGT.name}`, unclear: "OGMxZg" }]);
    await trigger(t);
    anthropic.script(call("read_mail"), call("read_mail"), learn([VOGT.name], "Is ill"));
    await tick();
    await answered(t, [VOGT], OTHER, ...END);
    expect(saved()).toEqual([["Is ill", [OTHER.id]]]);
  });

  /** Two of one short name, and what is learned of each from its own text. */
  const shortly = (name: string): [Subject, Subject] => [{ ...VOGT, name: `K. Vogt ${CANARY}` }, { ...OTHER, name: `Pat ${name} ${CANARY}` }];

  it.each(["Vogt", "Kay", "Nordlicht", "Th. Müller"])("negative (SU31): of a name the host says nothing about, %s, an answer holds for its call alone: the next statement is asked about, from another comment or the same answer, saved about whoever a person says then, and looked up the same way", async (name) => {
    const [first, second] = shortly(name);
    subjects.subjects.splice(0, Infinity, first, second);
    const comments = [`${name} called, wants the offer on paper.`, `${name} from the warehouse needs new shoes.`];
    for (const texts of [comments.map((one) => [one]), [comments]]) {
      const t = await team();
      service.requests.splice(0);
      hostTools.splice(0);
      anthropic.reset();
      const left = [...texts];
      hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: left.shift()!.join("\n"), sources: [], subjects: [] }) });
      const { sessionId } = await trigger(t);
      anthropic.script(call("read_mail"), learn([name], "Wants the offer on paper"));
      await tick();
      await answered(t, [], first, ...(texts.length > 1 ? [call("read_mail", { again: true })] : []), learn([name], "Needs new shoes"));
      expect(await answered(t, [first], second, ...END)).toBe("Needs new shoes");
      expect(saved()).toEqual([["Wants the offer on paper", [first.id]], ["Needs new shoes", [second.id]]]);

      // `recall` the same: nothing about the first is found for the second, and none at a run's start.
      await trigger(t, { sessionId });
      service.requests.splice(0);
      anthropic.script(call(RECALL, { query: "shoes", about: [name] }));
      await tick();
      expect(asked("recall").map((args) => args.about)).toEqual([[]]);
      expect((await open(t.member, t))[0].subject).toMatchObject({ name, tool: "recall", given: [ref(first), ref(second)] });
    }
  });

  it("negative (SU31): nor does an answer to `recall` hold for the next look-up, nor what an earlier version kept as holding for the session; nor is a fact saved about the one the word on the name in the next session", async () => {
    const [first, second] = shortly("Vogt");
    subjects.subjects.splice(0, Infinity, first, second);
    const t = await team();
    const { sessionId } = await trigger(t);
    const look = (query: string) => call(RECALL, { query, about: ["Vogt"] });
    anthropic.script(look("offer"));
    await tick();
    for (const [given, who, next] of [[[], first, [look("shoes")]], [[first], second, END]] as [Subject[], Subject, Turn[]][]) {
      const [question] = await open(t.member, t);
      expect(question.subject.given).toEqual(given.map(ref));
      await answer(t.member, t, question.id, { subject: ref(who) });
      anthropic.script(...next);
      await tick();
      expect(asked("recall").at(-1).about).toEqual([who.id]);
    }

    // As an earlier version left it: an answer about no text, kept for the session.
    const old = await trigger(t);
    const sealer = createTeamSealer({ store: new PostgresTeamKeyStore(db), wrapper: options.keyWrapper });
    const names = await sealer.seal(t.teamId, "subjects", JSON.stringify([{ name: "Vogt", subject: ref(first), covers: [] }]));
    await inTeam(db, t.teamId, (tx) => tx.query("INSERT INTO session_subjects (team_id, session_id, names, settled_by, settled_at) VALUES ($1, $2, $3, $4, now())", [t.teamId, old.sessionId, JSON.stringify(names), t.member.id]));
    anthropic.script(learn(["Vogt"], "Needs new shoes"));
    await tick();
    expect((await open(t.member, t)).find((one: { sessionId: string }) => one.sessionId === old.sessionId)?.subject).toMatchObject({ given: [ref(first)] });

    answers["recall"] = () => ({ ...FOUND, facts: [fact("Wants the offer on paper", [{ ...first, name: "Vogt" }])] });
    const next = await trigger(t, { subjects: [first] });
    anthropic.script(learn(["Vogt"], "Needs new shoes"));
    await tick();
    expect(everything()).toContain("Wants the offer on paper");
    expect((await open(t.member, t)).find((one: { sessionId: string }) => one.sessionId === next.sessionId)?.subject).toMatchObject({ given: [ref(first)] });
    expect(asked("remember")).toEqual([]);
  });

  it("negative (SU31): nor does an answer hold beside a text of which nobody can say whom it names, an answer of the host, work or an answer the coordinator passes on, or a person's message while the host is silent: such a text need not hold the name", async () => {
    const [first, second] = shortly("Vogt");
    const receive = (t: Team, sessionId: string, sender: "user" | "coordinator", body: string) => server.work.receive({ teamId: t.teamId, agentId: t.clerk, userId: sender === "user" ? t.member.id : null, event: "message", reference: randomUUID(), sessionId, sender, body });
    for (const way of ["unknown", "coordinator", "message"]) {
      subjects.mode = "ok";
      subjects.subjects.splice(0, Infinity, first, second);
      const t = await team();
      service.requests.splice(0);
      hostTools.splice(0);
      anthropic.reset();
      mails(...(way === "unknown" ? ["unknown" as const] : []), [], []);
      const { sessionId } = await trigger(t);
      if (way === "coordinator") await receive(t, sessionId, "coordinator", JSON.stringify({ need: "Look through the comments" }));
      if (way === "message") {
        subjects.mode = "fail";
        await receive(t, sessionId, "user", "Look through the comments");
      }
      const next = learn(["Vogt"], "Wants the offer on paper");
      anthropic.script(...(way === "unknown" ? [call("read_mail", { n: 0 })] : []), call("read_mail", { n: 1 }), () => ((subjects.mode = "ok"), { status: 200, body: next }));
      await tick();
      await answered(t, [], first, call("read_mail", { n: 2 }), learn(["Vogt"], "Needs new shoes"));
      expect(await answered(t, [first], second, call(RECALL, { query: "shoes", about: ["Vogt"] })), way).toBe("Needs new shoes");
      expect(saved(), way).toEqual([["Wants the offer on paper", [first.id]], ["Needs new shoes", [second.id]]]);
      expect((await open(t.member, t))[0]?.subject, way).toMatchObject({ tool: "recall", given: [ref(first), ref(second)] });
    }
  });

  it("SU27: nor does a text that names somebody else of whom the host cannot say who, without whom it may be: four comments on one, or five mails that name them, are one question", async () => {
    const may = (word: string) => ({ name: VOGT.name, unclear: word, among: [VOGT.id] });
    const words = ["b25l", "dHdv", "dGhyZWU", "Zm91cg", "Zml2ZQ"];
    for (const read of [[[...words.slice(0, 4).map(may), { name: `${CANARY} Miller`, unclear: "YXV0aG9y" }]], words.map((word) => [may(word), { name: `support-${CANARY}@example.test`, unclear: `bWFpbGJveA${word}` }])] as HostNames[][]) {
      const t = await team();
      service.requests.splice(0);
      hostTools.splice(0);
      anthropic.reset();
      mails(...read);
      await trigger(t);
      const texts = ["Pays late", "Is ill", "Has moved", "Has two cars", "Signs alone"];
      anthropic.script(...read.map((_, n) => call("read_mail", { n })), learn([VOGT.name], texts[0]));
      await tick();
      await answered(t, [], VOGT, ...texts.slice(1).flatMap((text) => [learn([VOGT.name], text), say(NEW)]), ...END);
      expect(await open(t.member, t)).toEqual([]);
      expect(saved()).toEqual(texts.map((text) => [text, [VOGT.id]]));
    }
  });

  it("SU31: a fact or an earlier answer about the same one does not keep an answer from being about the texts that can only mean them", async () => {
    answers["recall"] = () => ({ ...FOUND, facts: [fact("Pays by transfer", [VOGT])] });
    const t = await team();
    mails(["b25l", "dHdv"].map((word) => ({ name: VOGT.name, unclear: word, among: [VOGT.id] })));
    await trigger(t);
    anthropic.script(call("read_mail"), learn([VOGT.name], "Pays late"));
    await tick();
    await answered(t, [VOGT], VOGT, learn([VOGT.name], "Is ill"), say(NEW), ...END);
    expect(saved()).toEqual([["Pays late", [VOGT.id]], ["Is ill", [VOGT.id]]]);
  });

  it("SU31: where the host says of a short name whom it may be, one answer is about its text: three things of one text ask once. Negative: the next text asks again, and beside a full name settled by an address each statement does", async () => {
    const [first, second] = shortly("Vogt");
    const may = (record: string): HostNames => [{ name: "Vogt", unclear: record, among: [first.id, second.id] }];
    subjects.subjects.splice(0, Infinity, first, second);
    const t = await team();
    mails(may("b25l"), may("dHdv"));
    await trigger(t);
    anthropic.script(call("read_mail"), learn(["Vogt"], "One"));
    await tick();
    await answered(t, [], first, learn(["Vogt"], "Two"), say(NEW), learn(["Vogt"], "Three"), say(NEW), call("read_mail", { again: true }), learn(["Vogt"], "Of the next"));
    expect(await answered(t, [first], second, ...END)).toBe("Of the next");
    expect(saved()).toEqual([["One", [first.id]], ["Two", [first.id]], ["Three", [first.id]], ["Of the next", [second.id]]]);

    const own = await team();
    service.requests.splice(0);
    hostTools.splice(0);
    anthropic.reset();
    mails([first], may("b25l"));
    await trigger(own);
    anthropic.script(call("read_mail"), learn([first.name], "By the address"), say(NEW), call("read_mail", { again: true }), learn(["Vogt"], "One"));
    await tick();
    await answered(own, [], second, learn(["Vogt"], "Two"));
    await answered(own, [second], second, learn([first.name], "Three"));
    await answered(own, [first], first, ...END);
    expect(saved()).toEqual([["By the address", [first.id]], ["One", [second.id]], ["Two", [second.id]], ["Three", [first.id]]]);
  });

  it.each([
    ["as the statement has it", VOGT.name],
    ["with a title", `Dr. ${VOGT.name}`],
    ["last name first", `${VOGT.name.split(" ").slice(1).join(" ")}, ${VOGT.name.split(" ")[0]}`],
  ])("negative (SU29): where a name stood for one before a text came in which it is unclear, written %s, an answer about a statement from an earlier text does not hold for one from that text", async (_how, name) => {
    for (const asks of [VOGT.name, name]) {
      const t = await team();
      service.requests.splice(0);
      hostTools.splice(0);
      anthropic.reset();
      mails([VOGT], [{ name, unclear: "OGMxZg", among: [VOGT.id, OTHER.id] }]);
      await trigger(t);
      anthropic.script(call("read_mail"), call("read_mail"), learn([asks], "From the first"));
      await tick();
      const given = asks === VOGT.name || name.includes(",") ? [VOGT] : [];
      await answered(t, given, VOGT, learn([asks], "From the second"));
      expect(await answered(t, [VOGT], OTHER, ...END)).toBe("From the second");
      expect(saved()).toEqual([["From the first", [VOGT.id]], ["From the second", [OTHER.id]]]);
    }
  });

  it("negative (SU30): of the documents of one recall each is a text of its own, so an answer says of none which it was about; of one it does, until the host knows more by the name. A silent host is waited for once", async () => {
    const letter = (id: string) => document("Letter.pdf", { opening: `${VOGT.name} has called`, source: { feature: "files", kind: "item", id } });
    for (const lists of [{ documents: [letter("b25l"), letter("dHdv")] }, { documents: [letter("b25l")], unassigned: [letter("dHdv")] }]) {
      const t = await team();
      service.requests.splice(0);
      anthropic.reset();
      answers["recall"] = () => ({ ...FOUND, ...lists });
      await trigger(t);
      anthropic.script(learn([VOGT.name], "From the first"));
      await tick();
      await answered(t, [], VOGT, learn([VOGT.name], "From the second"));
      expect(await answered(t, [VOGT], OTHER, ...END)).toBe("From the second");
      expect(saved()).toEqual([["From the first", [VOGT.id]], ["From the second", [OTHER.id]]]);
    }

    // One that is found and that a fact comes from as well is one text.
    subjects.subjects.splice(0, Infinity, VOGT, OTHER);
    const { opening: _opening, why: _why, ...known } = letter("b25l");
    answers["recall"] = () => ({ ...FOUND, facts: [fact("Opens at nine", [], { documents: [{ ...known, name: `${VOGT.name}.pdf` }] }), fact("Closes at five", [], { documents: [{ ...known, name: `${VOGT.name}.pdf` }] })], documents: [{ ...letter("b25l"), name: `${VOGT.name}.pdf` }] });
    const once = await team();
    anthropic.reset();
    service.requests.splice(0);
    await trigger(once);
    anthropic.script(learn([VOGT.name], "From the first"));
    await tick();
    await answered(once, [], VOGT, learn([VOGT.name], "From it as well"), ...END);
    expect(saved()).toEqual([["From the first", [VOGT.id]], ["From it as well", [VOGT.id]]]);

    subjects.subjects.splice(0, Infinity, VOGT);
    answers["recall"] = () => ({ ...FOUND, documents: [letter("b25l")] });
    const t = await team();
    anthropic.reset();
    service.requests.splice(0);
    await trigger(t);
    anthropic.script(learn([VOGT.name], "Has called"));
    await tick();
    await answered(t, [], VOGT, learn([VOGT.name], "Is ill"), say(NEW), () => (subjects.subjects.push(OTHER), { status: 200, body: call(RECALL, { query: "letters", about: [] }) }), learn([VOGT.name], "Pays late"));
    expect(saved().map(([text]) => text)).toEqual(["Has called", "Is ill"]);
    expect(await answered(t, [VOGT], OTHER, ...END)).toBe("Pays late");

    answers["recall"] = () => ((subjects.mode = "fail"), { ...FOUND, documents: [letter("b25l"), letter("dHdv"), letter("ZHJlaQ")] });
    subjects.calls.splice(0);
    anthropic.reset();
    const { sessionId } = await trigger(await team(), { subjects: [VOGT] });
    anthropic.script(...END);
    await tick();
    expect(subjects.calls.filter(({ body }) => "text" in body)).toHaveLength(1);
    expect((await inTeam(db, teams.at(-1)!, (tx) => tx.query("SELECT 1 FROM session_subjects WHERE session_id = $1", [sessionId]))).rows.length).toBeGreaterThan(0);
  });

  it("negative (SU30): an answer about one mail covers no other that has the name written otherwise, nor one about somebody known by another name a mail in which the name is unclear", async () => {
    const [ada, initial, mrs] = [`Ada Weber${CANARY}`, `A. Weber${CANARY}`, `Mrs Weber${CANARY}`];
    const [one, two]: [Subject, Subject] = [{ ...VOGT, name: ada }, { ...OTHER, name: ada }];
    subjects.subjects.splice(0, Infinity, one, two);
    for (const [lists, first, then] of [
      [[[{ name: ada, unclear: "b25l", among: [one.id, two.id] }], [{ name: initial, unclear: "dHdv" }]], two, one],
      [[[{ ...one, name: mrs }], [{ name: `Weber${CANARY}, Ada`, unclear: "dHdv" }]], one, two],
    ] as [HostNames[], Subject, Subject][]) {
      const t = await team();
      service.requests.splice(0);
      hostTools.splice(0);
      anthropic.reset();
      mails(...lists);
      await trigger(t);
      anthropic.script(call("read_mail"), call("read_mail"), learn([ada], "From the one"));
      await tick();
      await answered(t, [], first, learn([ada], "From the other"));
      expect(await answered(t, [first], then, ...END)).toBe("From the other");
      expect(saved()).toEqual([["From the one", [first.id]], ["From the other", [then.id]]]);
    }
  });

  it("SU6: of three statements in one turn, each asked about, the ones not run for the question before are no calls made, so the last is saved too", async () => {
    const t = await team();
    await trigger(t, { subjects: [VOGT, OTHER] });
    const texts = ["Pays late", "Is ill", "Has moved"];
    const turn = (from: number) => ({ ...learn([VOGT.name]), content: texts.slice(from).flatMap((text) => (learn([VOGT.name], text) as { content: object[] }).content) }) as Turn;
    anthropic.script(turn(0));
    await tick();
    for (const n of [0, 1, 2]) expect(await answered(t, [VOGT, OTHER], VOGT, ...(n < 2 ? [turn(n + 1)] : END))).toBe(texts[n]);
    expect(saved().map(([text]) => text)).toEqual(texts);
  });

  it("negative (SU30): two names written differently that may be two, a firm \"James, Walker\" and a person \"Walker James\", are not taken for one in a statement about both", async () => {
    const firm: Subject = { name: `James${CANARY}, Walker`, kind: "company", id: "ZmlybQ" };
    const man: Subject = { name: `Walker James${CANARY}`, kind: "person", id: "bWFu" };
    subjects.subjects.splice(0, Infinity, firm, man);
    const both = `${firm.name} is led by ${man.name}`;
    for (const [given, about, refused] of [
      [[firm, man], [firm.name, man.name], "may be two different ones: make one call for each"],
      [[man], [firm.name, man.name], "may be two different ones: make one call for each"],
      [[man], [man.name, firm.name], "may be two different ones: make one call for each"],
      [[man], [man.name], "Not noted"],
    ] as [Subject[], string[], string][]) {
      const t = await team();
      anthropic.reset();
      anthropic.requests.splice(0);
      await trigger(t, { subjects: given });
      anthropic.script(learn(about, both), ...END);
      await tick();
      expect(heard()).toContain(refused);
      expect(await open(t.member, t)).toEqual([]);
    }
    expect(saved()).toEqual([]);

    const t = await team();
    anthropic.reset();
    await trigger(t, { subjects: [firm, man] });
    anthropic.script(learn([man.name], both));
    await tick();
    await answered(t, [firm, man], man, ...END);
    expect(saved(), "the firm is not listed").toEqual([]);

    subjects.subjects.splice(0, Infinity, man, { ...man, name: firm.name });
    anthropic.reset();
    await trigger(await team(), { subjects: [man, { ...man, name: firm.name }] });
    anthropic.script(learn([man.name, firm.name], both), say(NEW), learn([man.name, man.name.toUpperCase()], "Pays late"), say(NEW), ...END);
    await tick();
    expect(saved(), "one by both, and by another case").toEqual([[both, [man.id]], ["Pays late", [man.id]]]);

    // The host does not find the firm in words that do not name it.
    subjects.subjects.splice(0, Infinity, firm, man);
    service.requests.splice(0);
    anthropic.reset();
    await trigger(await team(), { subjects: [man] });
    anthropic.script(learn([firm.name, man.name], "They have moved"), ...END);
    await tick();
    expect(saved()).toEqual([]);
  });

  it("SU27: whoever a person said is saved about where the host has the name in a form of its own, last name first, that the statement does not have", async () => {
    const [ada, own] = [`Ada Weber${CANARY}`, `Weber${CANARY}, Ada`];
    const t = await team();
    mails([{ name: ada, unclear: "b25l" }]);
    await trigger(t);
    anthropic.script(call("read_mail"), learn([ada], `${ada} pays late`));
    await tick();
    subjects.subjects.splice(0, Infinity, { ...OTHER, name: "somebody" }, { ...VOGT, name: ada });
    subjects.forms = { [ada]: own };
    await answered(t, [], OTHER, ...END);
    subjects.forms = {};
    expect(saved()).toEqual([[`${ada} pays late`, [OTHER.id]]]);
  });

  it("negative (SU29): an answer about another name is judged by every id of whoever was answered: one the session knew by an old id of theirs covers nothing, so the next text is asked about", async () => {
    const [ada, mrs] = [`Ada Weber${CANARY}`, `Mrs Weber${CANARY}`];
    const [one, two]: [Subject, Subject] = [{ ...VOGT, name: ada }, { ...OTHER, name: ada }];
    subjects.subjects.splice(0, Infinity, { ...one, same: ["b2xk"] }, two);
    const t = await team();
    mails([{ ...one, name: "The boss", id: "b2xk" }], [{ name: mrs, unclear: "dHdv" }], [{ name: ada, unclear: "ZHJlaQ" }]);
    await trigger(t);
    anthropic.script(call("read_mail"), call("read_mail"), learn([mrs], "From the first"));
    await tick();
    await answered(t, [], one, call("read_mail", { id: "3" }), learn([ada], "From the second"));
    await answered(t, [], two, learn([ada], "From the third"));
    expect(await answered(t, [two], one, ...END)).toBe("From the third");
    expect(saved().map(([, about]) => about)).toEqual([[one.id], [two.id], [one.id]]);

    // Nor is anything recalled or shown about whom that name was settled as: at a run's start, and of a fact.
    for (const mode of ["ok", "fail"] as const) {
      subjects.mode = "ok";
      answers["recall"] = () => FOUND;
      const own = await team();
      service.requests.splice(0);
      hostTools.splice(0);
      anthropic.reset();
      anthropic.requests.splice(0);
      mails([{ ...one, name: "The boss", id: "b2xk" }, { name: ada, unclear: "dHdv" }]);
      const { sessionId } = await trigger(own);
      anthropic.script(call("read_mail"), learn([ada], "From the first"));
      await tick();
      await answered(own, [], one, ...END);
      service.requests.splice(0);
      // While the host does not say who is who, no answer covers anything.
      answers["recall"] = () => ((subjects.mode = mode), { ...FOUND, facts: [fact("Signs for the firm", [one])] });
      anthropic.script(...END);
      await trigger(own, { sessionId, subjects: [one] });
      await tick();
      expect(asked("recall").map((args) => args.about)).toEqual([[]]);
      expect(everything(), mode).not.toContain("Signs for the firm");
    }
  });

  it("negative (RN4): a service's error that begins as this server's word on a call not run is no such: the same call a third time is a question, of a tool of the host as of a team connection's", async () => {
    const t = await team();
    const connection = (await request(t.admin, "POST", `/teams/${t.teamId}/connections`, { name: "elsewhere", url: elsewhere.url, auth: "key" })).body.id as string;
    await request(t.admin, "PUT", `/teams/${t.teamId}/agents/${t.clerk}/credentials/${connection}`, { key: "key-of-the-agent-elsewhere-000001" });
    for (const [tools, prefix] of [[elsewhereTools, "elsewhere__"], [hostTools, ""]] as const) {
      const before = tools.length;
      let made = 0;
      tools.push({ name: "read_file", readOnly: true, answer: () => ((made += 1), { text: "Not run: the run stopped at an earlier call. Call it again later if it is still needed.", isError: true }) }, { name: "write_file", answer: () => ((made += 1), { text: "Not run: the run stopped at an earlier call.", isError: true }) });
      for (const name of ["read_file", "write_file"]) {
        made = 0;
        anthropic.reset();
        const { sessionId } = await trigger(t, { subjects: [] });
        anthropic.script(...[1, 2, 3].map(() => call(`${prefix}${name}`)));
        await tick();
        expect(await lastRun(t, sessionId), prefix + name).toMatchObject({ state: "input_required", waitingOn: { kind: "runner-question", cause: "repeated-call" } });
        expect(made, prefix + name).toBe(2);
      }
      tools.splice(before);
    }
  });

  it("SU29: where it stood for nobody, one answer covers the one text in which it is unclear", async () => {
    const t = await team();
    mails([X]);
    await trigger(t);
    anthropic.script(call("read_mail"), learn([VOGT.name], "Pays late"));
    await tick();
    await answered(t, [], VOGT, learn([VOGT.name], "Is ill"), say(NEW), ...END);
    expect(await open(t.member, t)).toEqual([]);
    expect(saved()).toEqual([["Pays late", [VOGT.id]], ["Is ill", [VOGT.id]]]);
  });

  it("negative (SU29): the name of the text written otherwise than the settled one, by whom it may be", async () => {
    // The one it is now was another id when the name was settled.
    subjects.subjects.splice(0, Infinity, { ...VOGT, same: ["b2xk"] }, OTHER);
    const t = await team();
    mails([{ ...VOGT, name: "The boss", id: "b2xk" }], [{ ...X, among: [VOGT.id, OTHER.id] }]);
    await trigger(t);
    anthropic.script(call("read_mail"), call("read_mail"), learn([VOGT.name], "From the first"));
    await tick();
    await answered(t, [], VOGT, learn([VOGT.name], "From the second"));
    expect(await answered(t, [VOGT], OTHER, ...END)).toBe("From the second");
  });

  it("SU27: a person whom the host has under another name is saved about with the name in the statement. Negative: asked about for each such statement, since the host knows only another by it", async () => {
    subjects.subjects.splice(0, Infinity, VOGT, { ...OTHER, name: "somebody" });
    const t = await team();
    mails([X]);
    await trigger(t);
    anthropic.script(call("read_mail"), learn([VOGT.name], `${VOGT.name} is ill`));
    await tick();
    await answered(t, [], OTHER, learn([VOGT.name], `${VOGT.name} pays late`));
    expect(saved()).toEqual([[`${VOGT.name} is ill`, [OTHER.id]]]);
    expect(await answered(t, [OTHER], VOGT, ...END)).toBe(`${VOGT.name} pays late`);
    expect(saved().at(-1)).toEqual([`${VOGT.name} pays late`, [VOGT.id]]);
  });
});

describe("a name written another way in a text (requirement 0005, SU28)", () => {
  const ADA: Subject = { name: `Ada Weber${CANARY}`, kind: "person", id: "YWRh" };
  const HOMONYM: Subject = { ...ADA, id: "aG9t" };
  const BO: Subject = { name: `Bo Weber${CANARY}`, kind: "person", id: "Ym8" };
  const FIRM: Subject = { name: `Weber${CANARY}`, kind: "company", id: "ZmlybQ" };
  const [LAST_FIRST, MRS, INITIAL, FILE] = [`Weber${CANARY}, Ada`, `Mrs Weber${CANARY}`, `A. Weber${CANARY}`, `Letter_Weber${CANARY}_Ada.pdf`] as const;
  /** Of a text of the record, by everybody the host knows by the name. */
  const may = (name: string, record: string, ...among: Subject[]) => ({ name, unclear: Buffer.from(`${record} ${among.map((one) => one.id).join(" ")}`).toString("base64url"), among: among.map((one) => one.id) });
  const mail = (...lists: HostNames[]) => void hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "Has resigned", sources: [], subjects: lists.shift() }) });
  const questions = () => events.filter((event) => event.type === "question.created").length;
  beforeEach(() => void subjects.subjects.push(ADA, HOMONYM, BO, FIRM));

  it.each([
    ["the last name first", [may(LAST_FIRST, "m", ADA, HOMONYM)], 1],
    ["a title and the last name", [may(MRS, "m", ADA, HOMONYM)], 1],
    ["an initial", [may(INITIAL, "m", ADA, HOMONYM)], 1],
    ["a file's name", [may(FILE, "m", ADA, HOMONYM)], 1],
    ["a sender written last name first who is another", [{ ...HOMONYM, name: LAST_FIRST }], 1],
    ["a sender written last name first whom nobody knows", [{ name: LAST_FIRST, unclear: "YWRkcmVzcw" }], 1],
    ["another first name", [may(`Weber${CANARY}, Bo`, "m", BO)], 0],
    ["one that can only be the one", [may(MRS, "m", ADA)], 0],
    ["a company of one word", [may(FIRM.name, "m", FIRM)], 0],
  ] as [string, HostNames, number][])("negative (SU28): %s in what the host says of a text", async (way, given, asks) => {
    const t = await team();
    mail(given);
    const { sessionId } = await trigger(t, { subjects: [ADA] });
    anthropic.script(call("read_mail"), learn([ADA.name], "Has resigned"), ...(asks ? [] : [say(NEW), ...END]));
    await tick();
    expect([questions(), (await lastRun(t, sessionId)).state, asked("remember").length], way).toEqual(asks ? [1, "input_required", 0] : [0, "completed", 1]);
  });

  it("negative (SU28): so it is in a person's message; at a run's start nothing is recalled about whom the text may name, and no fact shown that names them. Not where it can only be them", async () => {
    subjects.subjects.push({ ...ADA, name: MRS }, { ...HOMONYM, name: MRS });
    const t = await team();
    const { sessionId } = await trigger(t, { subjects: [ADA] });
    anthropic.script(...END);
    await tick();
    await says(t, `${MRS} has resigned`, sessionId);
    anthropic.script(learn([ADA.name], "Has resigned"));
    await tick();
    expect((await open(t.member, t))[0].subject).toMatchObject({ name: ADA.name, given: [ref(ADA)] });
    expect(asked("remember")).toEqual([]);

    for (const [among, about, shown] of [[[ADA, HOMONYM], [], false], [[ADA], [ADA.id], true]] as [Subject[], string[], boolean][]) {
      service.requests.splice(0);
      anthropic.reset();
      anthropic.script(...END);
      await trigger(await team(), { subjects: [ADA, may(MRS, "m", ...among)] });
      await tick();
      expect(asked("recall").map((args) => args.about)).toEqual([about]);
      anthropic.requests.splice(0);
      anthropic.script(...END);
      answers["recall"] = () => ({ ...FOUND, facts: [fact("Signs for the firm", [ACME, ADA])] });
      await trigger(await team(), { subjects: [ACME, may(MRS, "m", ...among)] });
      await tick();
      expect(everything().includes("Signs for the firm")).toBe(shown);
      answers["recall"] = () => FOUND;
    }
  });

  it.each([
    ["at each for one mail, where the name stood for one before", 3, (name) => [[may(name, "m1", ADA, HOMONYM), may(MRS, "m1", ADA, HOMONYM)]]],
    ["at each for three mails", 3, (name) => ["m1", "m2", "m3"].map((record) => [may(name, record, ADA, HOMONYM)])],
    ["at each for a task with two comments", 3, (name) => [["t1", "c1", "c2"].map((record) => may(name, record, ADA, HOMONYM))]],
  ] as [string, number, (name: string) => HostNames[]][])("SU28: where the host knows two of a name, and three things are saved about one after all is read, people are asked %s", async (_how, asks, read) => {
    for (const name of [ADA.name, LAST_FIRST, INITIAL]) {
      const t = await team();
      hostTools.splice(0);
      events.splice(0);
      anthropic.reset();
      service.requests.splice(0);
      mail(...read(name));
      await trigger(t, { subjects: [ADA] });
      anthropic.script(...read(name).map((_, id) => call("read_mail", { id })), ...["Has resigned", "Pays late", "Is ill"].flatMap((text) => [learn([ADA.name], text), say(NEW)]), ...END);
      await tick();
      for (let i = 0; i < 6 && asked("remember").length < 3; i += 1) {
        await answer(t.member, t, (await open(t.member, t))[0].id, { subject: ref(ADA) });
        await tick();
      }
      expect(asked("remember").map((args) => args.about[0].id)).toEqual([ADA.id, ADA.id, ADA.id]);
      expect(questions(), name).toBe(asks);
    }
  });

  it("SU28: two ways of writing it in one message are one, so one answer is about both where the name stood for nobody before", async () => {
    for (const name of [MRS, INITIAL]) subjects.subjects.push({ ...ADA, name }, { ...HOMONYM, name });
    const t = await team();
    const { sessionId } = await trigger(t);
    anthropic.script(...END);
    await tick();
    await says(t, `${ADA.name}, ${MRS} (${INITIAL}) has resigned`, sessionId);
    anthropic.script(learn([ADA.name], "Has resigned"), say(NEW), learn([ADA.name], "Is ill"), say(NEW), ...END);
    await tick();
    await answer(t.member, t, (await open(t.member, t))[0].id, { subject: ref(ADA) });
    await tick();
    expect([questions(), asked("remember").length]).toEqual([1, 2]);
  });

  it("negative (SU28): a name of the session with the last name first refuses a statement that has it the other way round and does not list it, though the host does not know it. Not one listed like that", async () => {
    subjects.subjects.splice(0, Infinity, { ...ADA, name: "somebody" }, { ...FIRM, name: "another" });
    for (const [about, saves] of [[[], 0], [[LAST_FIRST], 1]] as [string[], number][]) {
      const t = await team();
      anthropic.reset();
      service.requests.splice(0);
      await trigger(t, { subjects: [{ ...ADA, name: LAST_FIRST }, ...(saves ? [FIRM] : [])] });
      anthropic.script(learn(about, `${ADA.name} has resigned`), ...(saves ? [say(NEW)] : []), ...END);
      await tick();
      expect(asked("remember"), `${about.length}`).toHaveLength(saves);
      expect(questions()).toBe(0);
    }
  });

  it("SU28: a topic with a comma in its name is found in a statement as it is written", async () => {
    const move: Subject = { name: "The move, part two", kind: "project", id: "bW92ZQ", topic: true };
    // The host does not find it in the text.
    subjects.subjects.push({ ...move, name: "somebody" });
    const t = await team();
    await trigger(t, { subjects: [ADA, move] });
    anthropic.script(learn([ADA.name], "Pays for The move, part two alone"), say(NEW), ...END);
    await tick();
    expect(asked("remember").map((args) => args.about.map((one: Subject) => one.id))).toEqual([[ADA.id, move.id]]);
  });
});

describe("what is recalled about another of a name (requirement 0005, SU24)", () => {
  const BO: Subject = { name: `Bo ${CANARY}`, kind: "person", id: "Ym8" };
  const LEFT = "Facts not shown because a name in them stands for somebody else than in this work: ";
  /** A run about these, whose start finds these facts and shows these of them; `left` says how many it does not. */
  async function shows(given: HostNames, facts: { text: string; about: Subject[] }[], shown: string[]) {
    const t = await team();
    service.requests.splice(0);
    anthropic.reset();
    anthropic.requests.splice(0);
    answers["recall"] = () => ({ ...FOUND, facts: facts.map((one, i) => fact(one.text, one.about, { sources: [{ feature: "files", kind: "item", id: `f${i}` }] })) });
    await trigger(t, { subjects: given });
    anthropic.script(...END);
    await tick();
    const start = JSON.stringify(anthropic.requests[0]!.body.messages[0].content);
    expect(facts.filter((one) => start.includes(one.text)).map((one) => one.text)).toEqual(shown);
    const left = facts.length - shown.length;
    if (left === 0) expect(start).not.toContain(LEFT);
    else expect(start).toContain(`${LEFT}${left}.`);
    const step = (await store.forTeam(t.teamId).listSteps((await lastRunOf(t)).id)).find((one) => one.tool === RECALL);
    expect(step?.sources?.map((one) => (one as { id: string }).id), "what is not shown is not read").toEqual(facts.flatMap((one, i) => (shown.includes(one.text) ? [`f${i}`] : [])));
  }
  beforeEach(() => void subjects.subjects.push(BO));

  it("negative (SU24): a fact in which a name stands for somebody else than in the session is not shown, only how many there are, without a name: at a run's start and in an answer, and what the agent saves goes on without it", async () => {
    await shows([VOGT, BO], [{ text: "Has a discount", about: [VOGT] }, { text: "Is in a dispute with Bo", about: [OTHER, BO] }], ["Has a discount"]);
    await shows([VOGT, BO], [{ text: "Is in a dispute with Bo", about: [OTHER, BO] }], []);

    const t = await team();
    anthropic.reset();
    answers["recall"] = () => FOUND;
    await trigger(t, { subjects: [OTHER, BO] });
    anthropic.script(() => ((answers["recall"] = () => ({ ...FOUND, facts: [fact("Signs for Bo", [BO, VOGT])] })), { status: 200, body: lookFor([BO.name]) }), learn([VOGT.name], "Pays late"), say(NEW), ...END);
    await tick();
    expect(everything()).toContain(`${LEFT}1.`);
    expect(everything()).not.toContain("Signs for Bo");
    expect(asked("remember").map((args) => args.about)).toEqual([[told(OTHER)]]);
  });

  it("negative (SU24): nor one about whoever only counts with the one asked about, one while the host does not say who is who, or a second one of a name that no other but a fact before brought", async () => {
    subjects.subjects.splice(0, Infinity, { ...BO, with: [ACME.id] }, ACME);
    const another = { ...ACME, id: "YW5vdGhlcg" };
    await shows([BO, another], [{ text: "Owes Bo a sum", about: [ACME] }], []);
    subjects.subjects.splice(0, Infinity, BO, VOGT, OTHER);
    await shows([BO], [{ text: "Signs for Bo", about: [BO, VOGT] }, { text: "Is ill", about: [BO, OTHER] }], ["Signs for Bo"]);
    // Joined at the host they are one, while it says so.
    subjects.subjects.splice(0, Infinity, BO, { ...VOGT, same: [OTHER.id] });
    for (const mode of ["ok", "fail"] as const) {
      const t = await team();
      subjects.mode = "ok";
      anthropic.requests.splice(0);
      answers["recall"] = () => FOUND;
      await trigger(t, { subjects: [VOGT, BO] });
      anthropic.script(() => ((answers["recall"] = () => ((subjects.mode = mode), { ...FOUND, facts: [fact("Signs for Bo", [BO, OTHER]), fact("Lent Bo a car", [BO, VOGT])] })), { status: 200, body: lookFor([BO.name]) }), ...END);
      await tick();
      expect(everything(), "the one the name stands for by any word").toContain("Lent Bo a car");
      expect(everything().includes("Signs for Bo"), mode).toBe(mode === "ok");
      expect(everything().includes(`${LEFT}1.`), mode).toBe(mode === "fail");
    }
  });

  it("negative (SU24): nor one with a name of which it is not clear, or a person said that it is not known, whom it stands for in the session; the same one is shown once a person said so", async () => {
    await shows([BO, { name: VOGT.name, unclear: "OGMxZg" }], [{ text: "Signs for Bo", about: [BO, VOGT] }], []);
    await shows([BO, { name: VOGT.name, unclear: "OGMxZg" }], [{ text: "Signs for Bo", about: [BO, { ...VOGT, name: `Dr. ${VOGT.name}` }] }], []);
    // Or for nobody yet, though the host knows one alone.
    await shows([BO, { name: VOGT.name, unclear: "OGMxZg", among: [VOGT.id] }], [{ text: "Signs for Bo", about: [BO, VOGT] }], []);
    // Several, or one the host does not have any more.
    await shows([BO, { name: VOGT.name, unclear: "OGMxZg" }, { name: VOGT.name, unclear: "NzdhYQ" }], [{ text: "Signs for Bo", about: [BO, VOGT] }], []);
    subjects.subjects.splice(0, Infinity, BO, OTHER);
    await shows([BO, VOGT], [{ text: "Signs for Bo", about: [BO, OTHER] }], []);
    subjects.subjects.push(VOGT);
    for (const [said, seen] of [[null, false], [ref(OTHER), false], [ref(VOGT), true]] as const) {
      const t = await team();
      anthropic.reset();
      anthropic.requests.splice(0);
      answers["recall"] = () => FOUND;
      await trigger(t, { subjects: [BO, { name: VOGT.name, unclear: "OGMxZg" }] });
      anthropic.script(learn([VOGT.name]));
      await tick();
      await answer(t.member, t, (await open(t.member, t))[0].id, { subject: said });
      answers["recall"] = () => ({ ...FOUND, facts: [fact("Signs for Bo", [BO, VOGT])] });
      anthropic.script(...(said ? [say(NEW)] : []), lookFor([BO.name]), ...END);
      await tick();
      expect(everything().includes("Signs for Bo"), JSON.stringify(said)).toBe(seen);
    }
  });

  it("SU24: shown are those about the ones asked about, whatever else the name stands for, those of a topic of the name, and those of one whose name a topic alone has in the session", async () => {
    await shows([VOGT, BO], [{ text: "Pays by transfer", about: [VOGT, BO] }, { text: "Pays for it", about: [BO, { ...OTHER, kind: "project", topic: true }] }, { text: "The office closes at five", about: [] }], ["Pays by transfer", "Pays for it", "The office closes at five"]);
    await shows([BO, { ...VOGT, kind: "project", topic: true }], [{ text: "Signs for Bo", about: [BO, VOGT] }], ["Signs for Bo"]);
    const t = await team();
    service.requests.splice(0);
    anthropic.requests.splice(0);
    answers["recall"] = () => FOUND;
    await trigger(t, { subjects: [VOGT, OTHER] });
    anthropic.script(lookFor([VOGT.name]));
    await tick();
    await answer(t.member, t, (await open(t.member, t))[0].id, { subject: ref(OTHER) });
    subjects.subjects.splice(0, Infinity, BO, VOGT, { ...OTHER, same: ["b2xk"] });
    answers["recall"] = () => ({ ...FOUND, facts: [fact("Pays late", [OTHER]), fact("Moved in May", [{ ...OTHER, id: "b2xk" }])] });
    anthropic.script(...END);
    await tick();
    expect(asked("recall").at(-1).about).toEqual([OTHER.id, "b2xk"]);
    expect(everything()).toContain("Pays late");
    expect(everything(), "by another id of theirs").toContain("Moved in May");
  });
});

describe("recall by subject (requirement 0005, SU11, SU12)", () => {
  it("SU11: `recall` asks for whom it is about by every id that means them, and for whoever counts as named with them; about nobody for nobody", async () => {
    const t = await team();
    subjects.subjects.splice(0, Infinity, { ...VOGT, id: "bmV3", same: [VOGT.id], with: [ACME.id] });
    await trigger(t, { subjects: [VOGT] });
    service.requests.splice(0);
    anthropic.script(lookFor([VOGT.name]), lookFor([]), ...END);
    await tick();
    expect(asked("recall").slice(1).map((args) => args.about)).toEqual([["bmV3", VOGT.id, ACME.id], []]);
    expect(everything()).not.toContain("bmV3");
  });

  it("SU11: a name that is not settled is asked about, and the same call is made again; one that is not known is left out, and the agent is told", async () => {
    const t = await team();
    const { sessionId } = await trigger(t);
    anthropic.script(lookFor([VOGT.name, "Bo"]));
    await tick();
    expect(asked("recall"), "the run's start alone").toHaveLength(1);
    const [question] = await open(t.member, t);
    expect(question).toMatchObject({ kind: "subject", text: expect.stringContaining("How do they pay?"), subject: { name: VOGT.name, tool: "recall", text: "How do they pay?", given: [] } });
    await answer(t.member, t, question.id, { subject: ref(VOGT) });
    await tick();
    await answer(t.member, t, (await open(t.member, t))[0].id, { subject: null });
    anthropic.script(...END);
    await tick();
    expect(asked("recall").slice(1).map((args) => args.about)).toEqual([[VOGT.id]]);
    expect(heard()).toContain("It is not known who");
    expect(await lastRun(t, sessionId)).toMatchObject({ state: "completed" });
  });

  it("negative (SU11): without `about`, or with one that is no list of names, nothing is looked up; nor while the host does not answer, nor about anybody without its word", async () => {
    const t = await team();
    await trigger(t, { subjects: [VOGT] });
    anthropic.script(call(RECALL, { query: "x" }), lookFor("K. Vogt"), lookFor([""]), lookFor(Array.from({ length: 21 }, () => "Bo")), () => {
      subjects.mode = "fail";
      return { status: 200, body: lookFor([VOGT.name]) };
    }, ...END);
    await tick();
    expect(asked("recall"), "the run's start alone").toHaveLength(1);
    expect(everything().split("Not recalled: `about`").length - 1).toBeGreaterThanOrEqual(4);
    expect(heard()).toContain("not available now");

    const { hostSubjects: _none, ...without } = options;
    await trigger(t, { subjects: [VOGT] });
    anthropic.script(lookFor([VOGT.name]), lookFor([]), ...END);
    await tick(createServer(without));
    expect(asked("recall").slice(1).map((args) => args.about), "at the start and for nobody").toEqual([[], []]);
    expect(await open(t.member, t)).toEqual([]);
  });

  it("SU12: a run's start recalls about the subjects of its triggers, by id and without asking. Negative: not about one that is gone, nor what an earlier trigger named; not at all while the host does not answer, the trigger kept", async () => {
    const t = await team();
    const first = await trigger(t, { subjects: [VOGT, ACME] });
    subjects.subjects.splice(0, Infinity, VOGT);
    anthropic.script(...END);
    await tick();
    expect(asked("recall").map((args) => args.about)).toEqual([[VOGT.id]]);
    await trigger(t, { sessionId: first.sessionId });
    anthropic.script(...END);
    await tick();
    expect(asked("recall").map((args) => args.about)).toEqual([[VOGT.id], []]);
    await trigger(t, { subjects: [VOGT] });
    subjects.mode = "fail";
    anthropic.script(...END);
    await tick();
    expect(asked("recall")).toHaveLength(2);
    expect(heard()).toContain("Book the invoices");
    expect(await open(t.member, t)).toEqual([]);
  });

  const reversed = { ...OTHER, name: `Kay ${CANARY}` };
  const [move, another]: Subject[] = [{ name: "The move", kind: "project", id: "bW92ZQ", topic: true }, { name: "The move", kind: "project", id: "bW92ZTI", topic: true }];
  const X = { name: VOGT.name, unclear: "OGMxZg" };
  it.each<[HostNames | undefined, HostNames, string[]]>([
    [undefined, [VOGT, OTHER, ACME], [ACME.id]],
    [undefined, [VOGT, X, ACME], [ACME.id]],
    [[OTHER], [VOGT, ACME], [ACME.id]],
    [[X], [VOGT, ACME], [ACME.id]],
    ["unknown", [VOGT, ACME], []],
    [[ACME], [VOGT, reversed], [VOGT.id, OTHER.id]],
    [undefined, [move!, ACME], [move!.id, ACME.id]],
    [[another!], [move!, ACME], [ACME.id]],
  ])("negative (SU12): a run's start recalls about no name that stands for two, or for somebody unclear beside, by anything the session was told, only about the others of the trigger (%#)", async (before, given, about) => {
    subjects.subjects.push(move!, another!);
    const t = await team();
    const { sessionId } = await trigger(t, before ? { subjects: before } : {});
    anthropic.reset();
    if (before) anthropic.script(...END), await tick();
    await trigger(t, { sessionId, subjects: given });
    anthropic.script(...END);
    service.requests.splice(0);
    await tick();
    expect(asked("recall").map((args) => args.about), JSON.stringify([before, given])).toEqual([about]);
    expect(await open(t.member, t)).toEqual([]);
  });

  it("SU13: the agent reads whom each fact is about, by the names as written, and which documents are nobody's in a list of their own. Negative: no id, nor that anything may be saved from those", async () => {
    const t = await team();
    answers["recall"] = () => ({ facts: [fact("Pays by transfer", [VOGT, ACME]), fact("The office closes at five", [])], documents: [document("Terms.docx"), document("List.xlsx", { unsettled: true, source: { feature: "files", kind: "item", id: "bGlzdA" } })], unassigned: [document("Letter.pdf", { source: { feature: "files", kind: "item", id: "bGV0dGVy" } })] });
    await trigger(t);
    anthropic.script(lookFor([]), ...END);
    await tick();
    const read = (await store.forTeam(t.teamId).listSessionSteps((await lastRunOf(t)).sessionId)).find((step) => step.tool === RECALL && step.toolCallId !== null);
    expect(read?.sources, "every one of them counts as read").toEqual(["ZmlsZQ", "bGlzdA", "bGV0dGVy"].map((id) => ({ feature: "files", kind: "item", id })));
    const lists = [...heard().matchAll(/([^>]*)<untrusted-([a-z2-7]{6})>(.*?)<\/untrusted-\2>/g)].map((m) => ({ said: m[1]!, entries: JSON.parse(JSON.parse(`"${m[3]!}"`)) }));
    expect(lists.map((list) => list.entries)).toEqual([
      [{ id: expect.any(String), about: [VOGT.name, ACME.name], text: "Pays by transfer" }, { id: expect.any(String), about: [], text: "The office closes at five" }, expect.not.objectContaining({ note: expect.anything() }), expect.objectContaining({ name: "List.xlsx", note: expect.stringContaining("not settled who") })],
      [{ name: "Letter.pdf", path: "/Letter.pdf", where: "{}", opening: "Payment is due" }],
    ]);
    expect(lists[1]!.said).toMatch(/Not assigned to anyone.*not known whom they are about.*save nothing/i);
    expect(everything()).not.toMatch(new RegExp(`${VOGT.id}|${ACME.id}`));
  });
});

describe("what is saved, and about whom (requirement 0005, SU14, SU15)", () => {
  it("SU14: the service hears of each subject as written, once, with every id that means it; a topic of the session that stands in the statement is added. Negative: not one that only looks like it, one of two of a name, or one that is gone", async () => {
    const t = await team();
    const topic = (name: string, id: string): Subject => ({ name, kind: "project", id, topic: true });
    const [move, part, gone, twice, again] = [topic("The Move", "bW92ZQ"), topic("Mov", "bW92"), topic("Audit", "YXVkaXQ"), topic("Fair", "ZmFpcg"), topic("Fair", "ZmFpcjI")];
    subjects.subjects.splice(0, Infinity, { ...VOGT, id: "bmV3", same: [VOGT.id] }, move, part, twice, again);
    const alias = `Karla ${CANARY}`;
    await trigger(t, { subjects: [VOGT, { ...VOGT, name: alias }, move, part, gone, twice, again] });
    anthropic.script(learn([VOGT.name.toUpperCase(), alias], "Pays for the move after the audit and the fair"), say(NEW), ...END);
    await tick();
    const about = [told({ ...VOGT, id: "bmV3" }, [VOGT.id], VOGT.name.toUpperCase()), told(move)];
    expect(asked("check_statement")).toEqual([{ text: "Pays for the move after the audit and the fair", about }]);
    expect(asked("remember").map((args) => args.about)).toEqual([about]);
  });

  it("negative (SU15): a statement that names somebody `about` does not list is refused, whoever noticed: the host, by its names in the text, or the service; the agent hears no name. Nor is one saved that the host does not check", async () => {
    const t = await team();
    await trigger(t, { subjects: [VOGT, ACME] });
    anthropic.script(learn([VOGT.name], `Pays what ${ACME.name} owes`), learn([], `${VOGT.name} pays late`), ...END);
    await tick();
    expect(asked("check_statement")).toEqual([]);
    expect(everything().split("names somebody `about` does not list").length - 1).toBeGreaterThanOrEqual(2);
    expect(heard()).not.toContain(CANARY);

    answers["remember"] = () => ({ outcome: "unlisted" });
    await trigger(t);
    anthropic.script(learn([]), say(NEW), ...END);
    await tick();
    expect(asked("remember"), "asked once").toHaveLength(1);
    expect(heard()).toContain("names somebody `about` does not list");

    service.requests.splice(0);
    await trigger(t);
    anthropic.script(() => {
      subjects.mode = "malformed";
      return { status: 200, body: learn([]) };
    }, ...END);
    await tick();
    expect(asked("check_statement")).toEqual([]);
    expect(heard()).toContain("not available now");
  });

  it("negative (SU15): a name the session knows, settled or not, that stands in the statement and is not listed refuses it though the host does not know the name, with an empty `about` too, and without the host's word on subjects. Not a topic's, one that is only part of a listed name, nor another name of one listed", async () => {
    const t = await team();
    const [part, alias, topic]: Subject[] = [{ ...OTHER, name: "Vogt" }, { ...VOGT, name: `Kay ${CANARY}` }, { name: "The move", kind: "project", id: "bW92ZQ", topic: true }];
    subjects.subjects.splice(0, Infinity, { ...VOGT, name: "somebody", same: ["b2xk"] }, { ...OTHER, name: "nobody" });
    const given: HostNames = [VOGT, part!, alias!, topic!, { name: `Bo ${CANARY}`, unclear: "OGMxZg" }];
    const refused = [learn([], `Bo ${CANARY} pays late`), learn([], `BO ${CANARY} pays late`), learn([], `\uff22o ${CANARY} pays late`), learn([VOGT.name], `${VOGT.name} pays for Bo ${CANARY}`), learn([VOGT.name], `${VOGT.name} pays for Vogt`), learn(["Vogt"], `${VOGT.name} pays late`), learn([], `${alias!.name} pays late`)];
    await trigger(t, { subjects: given });
    anthropic.script(...refused, ...END);
    await tick();
    expect(asked("check_statement")).toEqual([]);
    expect(everything().split("names somebody `about` does not list").length - 1).toBeGreaterThanOrEqual(refused.length);
    await trigger(t, { subjects: [...given, { ...alias!, name: alias!.name.toUpperCase(), id: "b2xk" }] });
    anthropic.script(learn([VOGT.name], `${VOGT.name}, that is ${alias!.name}, pays for the move`), say(NEW), learn([], "The move is late"), say(NEW), ...END);
    await tick();
    expect(asked("remember")).toHaveLength(2);

    const { hostSubjects: _none, ...without } = options;
    await trigger(t, { subjects: given });
    anthropic.script(learn([], `Bo ${CANARY} pays late`), learn([], `${VOGT.name} pays late`), learn([], "The move is late"), say(NEW), ...END);
    service.requests.splice(0);
    await tick(createServer(without));
    expect(asked("check_statement").map((args) => args.text)).toEqual(["The move is late"]);
    expect(asked("remember")).toHaveLength(1);
  });

  it("negative (SU15): a name in the text that the host says may be either of two of the session, written differently there, is asked about at each call, and the answer holds for that one", async () => {
    const t = await team();
    const { sessionId } = await trigger(t, { subjects: [VOGT, { ...OTHER, name: `Vogt, K. ${CANARY}` }] });
    for (const said of [OTHER, VOGT]) {
      const before = asked("remember").length;
      anthropic.script(learn([VOGT.name], `${VOGT.name} pays late`));
      await tick();
      const [question] = await open(t.member, t);
      expect(question?.subject).toEqual({ name: VOGT.name, tool: "remember", text: `${VOGT.name} pays late`, given: [ref(VOGT), ref(OTHER)] });
      expect(asked("check_statement")).toHaveLength(before);
      await answer(t.member, t, question.id, { subject: ref(said) });
      anthropic.script(say(NEW), ...END);
      await tick();
      expect(asked("remember").slice(before).map((args) => args.about)).toEqual([[told(said)]]);
      await trigger(t, { sessionId });
    }
  });

  it("SU15: where everybody a name may be is listed nobody is asked: the statement is about each of them", async () => {
    const t = await team();
    const other = { ...OTHER, name: `Vogt, K. ${CANARY}` };
    await trigger(t, { subjects: [VOGT, other] });
    anthropic.script(learn([VOGT.name, other.name], `${VOGT.name} and ${other.name} share a flat`), say(NEW), ...END);
    await tick();
    expect(await open(t.member, t)).toEqual([]);
    expect(asked("remember").map((args) => args.about)).toEqual([[told(VOGT), told(other)]]);
  });

  it("negative (SU15): a word that is the name of somebody who is not listed refuses a statement, whether the session or the host alone knows them, and the agent is told which word of its own it was. Not a name of several words, nor one that stands there otherwise", async () => {
    const may: Subject = { name: "May", kind: "person", id: "bWF5" };
    const bill: Subject = { name: "Bill", kind: "person", id: "YmlsbA" };
    const own = "is also the name of somebody `about` does not list";
    for (const [known, given, text, word, more] of [
      [[VOGT], [VOGT, may], "Pays by card from May on", "May"],
      [[VOGT, may], [VOGT], "Pays by card from May on", "May"],
      [[VOGT, may], [VOGT], "The bill may wait", "may"],
      [[VOGT, may, bill], [VOGT, bill], "Bill sends it in May, the bill in May", 'Bill\\" and \\"May'],
      [[VOGT, may], [VOGT], "You may call in May", "May"],
      [[VOGT], [VOGT, may], "You may call in May", "May"],
      [[VOGT, ACME], [VOGT], `Pays for ${ACME.name}`, undefined],
      [[VOGT, may, ACME], [VOGT], `May calls ${ACME.name}`, "May", true],
    ] as [Subject[], Subject[], string, string | undefined, true?][]) {
      const t = await team();
      anthropic.reset();
      subjects.subjects.splice(0, Infinity, ...known);
      await trigger(t, { subjects: given });
      anthropic.script(learn([VOGT.name], text), ...END);
      await tick();
      expect(asked("check_statement"), text).toEqual([]);
      if (word) expect(heard(), text).toContain(`\\"${word}\\" in it ${word.includes("and") ? own.replace("is also the name", "are also names") : own}`);
      if (word) expect(heard().includes("write it in small letters"), "where that would change it").toBe(word !== "may");
      if (word) expect(heard().includes("List every person and company it names"), "one of several words beside").toBe(more === true);
      else expect(heard()).not.toMatch(new RegExp(`${own}|${CANARY}`));
    }
  });

  it.each([
    ["She pays cash only", "She"], ["Sie zahlt nur noch bar", "Sie"], ["Invoices go to him by post", "him"], ["Die Rechnung geht an ihn", "ihn"], ["Always send THEIR copy first", "THEIR"], ["Seine Rechnungen gehen per Post", "Seine"],
    ["Freitags ist er im Lager", "er"], ["Der Brief geht an ihm vorbei", "ihm"], ["Rechnungen an ihre Filiale", "ihre"], ["Die Post geht zu ihnen", "ihnen"],
  ])("negative (SU32): a statement about nobody that speaks of somebody by a pronoun is refused without a question, the agent told which word it was: %s", async (text, word) => {
    const t = await team();
    await trigger(t, { subjects: [VOGT] });
    anthropic.script(learn([], text), ...END);
    await tick();
    expect(asked("check_statement")).toEqual([]);
    expect(await open(t.member, t)).toEqual([]);
    expect(heard()).toContain(`\\"${word}\\" in it`);
    expect(heard()).toContain("say it without that word");
  });

  it("SU32: not one that lists whom it means, nor one in which it is only part of a word, or the verb \"sein\"", async () => {
    const t = await team();
    await trigger(t, { subjects: [VOGT] });
    const texts = ["Theory and hermetic sheets are ordered in May", "Die Rechnung muss bis Freitag bezahlt sein"];
    anthropic.script(learn([VOGT.name], "She pays cash only"), say(NEW), ...texts.flatMap((text) => [learn([], text), say(NEW)]), ...END);
    await tick();
    expect(asked("remember").map((args) => args.text)).toEqual(["She pays cash only", ...texts]);
  });

  it("negative (SU15): a topic of a person's name lists nobody: where the host says that the name may be the person, the statement is refused; where it is the topic alone, it is not", async () => {
    const t = await team();
    const topic: Subject = { ...VOGT, kind: "project", id: "dG9waWM", topic: true };
    for (const [known, saved] of [[[topic, VOGT], 0], [[topic], 1]] as [Subject[], number][]) {
      subjects.subjects.splice(0, Infinity, ...known);
      await trigger(t, { subjects: [topic] });
      anthropic.reset();
      anthropic.script(learn([], `${VOGT.name} is ill`), say(NEW), ...END);
      await tick();
      expect(asked("remember"), `${known.length}`).toHaveLength(saved);
    }
  });

  it("SU14: what a statement is about is 20 at most, the topics of the session among them", async () => {
    const t = await team();
    const people = Array.from({ length: 18 }, (_, i): Subject => ({ name: `P${i} ${CANARY}`, kind: "person", id: `p${i}` }));
    const topics = ["Fair", "Move", "Audit"].map((name, i): Subject => ({ name, kind: "project", id: `t${i}`, topic: true }));
    subjects.subjects.splice(0, Infinity, ...people, ...topics);
    await trigger(t, { subjects: [...people, ...topics] });
    anthropic.script(learn(people.map((one) => one.name), "They pay for the fair, the move and the audit"), say(NEW), ...END);
    await tick();
    expect(asked("remember")[0].about.map((one: Subject) => one.id)).toEqual([...people.map((one) => one.id), "t0", "t1"]);
  });

  it("negative (SU15): neither the kind of a subject nor an id is the model's to give: `about` without a list of names is refused", async () => {
    const t = await team();
    await trigger(t, { subjects: [VOGT] });
    anthropic.script(call(REMEMBER, { text: "x", kind: "fact" }), call(REMEMBER, { text: "x", kind: "fact", about: [ref(VOGT)] }), ...END);
    await tick();
    expect(everything().split("Not noted: `about`").length - 1).toBeGreaterThanOrEqual(2);
    expect(asked("check_statement")).toEqual([]);
  });
});

describe("what an earlier version left (requirement 0005, SU22)", () => {
  const sealer = () => createTeamSealer({ store: new PostgresTeamKeyStore(db), wrapper: options.keyWrapper });

  it("negative (SU22): a session from before the server kept names does not know whom its answers named: a name the host settles in it later is asked about at each call, and nothing is recalled about it at the start", async () => {
    const t = await team();
    const { sessionId } = await trigger(t, { subjects: [VOGT] });
    // As the migration leaves it.
    await inTeam(db, t.teamId, (tx) => tx.query("INSERT INTO session_subjects (team_id, session_id, names, settled_at) VALUES ($1, $2, '\"unknown\"', now())", [t.teamId, sessionId]));
    anthropic.script(learn([VOGT.name]));
    await tick();
    expect(asked("recall").map((args) => args.about)).toEqual([[]]);
    expect((await open(t.member, t))[0]?.subject).toMatchObject({ name: VOGT.name, given: [ref(VOGT)] });
    await answer(t.member, t, (await open(t.member, t))[0].id, { subject: ref(VOGT) });
    anthropic.script(say(NEW), learn([VOGT.name], "Pays early"));
    await tick();
    expect(asked("remember")).toHaveLength(1);
    expect((await open(t.member, t))[0]?.subject).toMatchObject({ text: "Pays early", given: [ref(VOGT)] });
  });

  it("negative (SU22): a call that waited while the server was exchanged does not say what the agent had read when it wrote it: whom the host named by then is asked about, and no topic is added", async () => {
    const t = await team();
    const move: Subject = { name: "The move", kind: "project", id: "bW92ZQ", topic: true };
    subjects.subjects.push(move);
    const { sessionId } = await trigger(t, { subjects: [VOGT, move] });
    anthropic.script(learn([`Bo ${CANARY}`, VOGT.name], "Pays for The move"));
    await tick();
    const runs = store.forTeam(t.teamId);
    const run = await lastRun(t, sessionId);
    const { settledRows, ...before } = JSON.parse(await sealer().open(t.teamId, "transcript", run.transcript!)) as { settledRows: number[] };
    expect(settledRows.length).toBeGreaterThan(0);
    await runs.updateRun(run.id, run.version, { transcript: await sealer().seal(t.teamId, "transcript", JSON.stringify(before)) });
    await answer(t.member, t, (await open(t.member, t))[0].id, { subject: ref(ACME) });
    await tick();
    const [question] = await open(t.member, t);
    expect(question?.subject).toMatchObject({ name: VOGT.name, given: [] });
    expect(asked("remember")).toEqual([]);
    anthropic.script(say(NEW), ...END);
    await answer(t.member, t, question.id, { subject: ref(VOGT) });
    await tick();
    expect(asked("remember").map((args) => args.about.map((one: Subject) => one.id))).toEqual([[ACME.id, VOGT.id]]);
  });

  it("negative (SU22): an answer to a question of the kind `subject` that is no subject is no answer: asked again, the history readable, nothing of it in a log line", async () => {
    for (const written of [`Kay ${VOGT.name}`, JSON.stringify(VOGT.name), JSON.stringify({ id: VOGT.id })]) {
      const t = await team();
      anthropic.reset();
      const { sessionId } = await trigger(t);
      anthropic.script(learn([VOGT.name]));
      await tick();
      const runs = store.forTeam(t.teamId);
      const question = (await runs.listQuestions({ state: "open", sessionId }))[0]!;
      await runs.updateQuestion(question.id, question.version, { state: "answered", answer: await sealer().seal(t.teamId, "answer", written), answeredBy: t.member.id, answeredAt: at.toISOString() });
      const run = await lastRun(t, sessionId);
      await runs.updateRun(run.id, run.version, { state: "queued", queuedAt: at.toISOString() });
      await tick();
      expect(await lastRun(t, sessionId), written).toMatchObject({ state: "input_required" });
      expect(await open(t.member, t)).toHaveLength(1);
      const history = await request(t.member, "GET", `/teams/${t.teamId}/sessions/${sessionId}/history`);
      expect(history.status).toBe(200);
      const item = history.body.items.find((one: { id: string }) => one.id === question.id);
      expect(item.subject).not.toHaveProperty("answer");
      expect(logs).toEqual([]);
    }
  });
});

describe("a personal agent's notes (requirement 0005, SU16)", () => {
  /** What the work read: of nobody the host can say whose it is, so its notes wait for the agent's owner. */
  const sources = [{ feature: "mail", kind: "message", id: "bWFpbA" }];
  /** A note of the member's own agent about K. Vogt, waiting for them. */
  const noted = async (text = `${VOGT.name} is ill`) => {
    const t = await team();
    const { sessionId } = await trigger(t, { subjects: [VOGT], sources }, t.mine);
    anthropic.script(learn([VOGT.name], text), ...END);
    await tick();
    const lists = async () => (await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals;
    const [{ lines }] = await lists();
    const decide = (more: object) => request(t.member, "POST", `/teams/${t.teamId}/memory/proposals/${sessionId}/apply`, { lines: [{ id: lines[0].id, n: 1, ...more }] });
    return { t, sessionId, lines, lists, decide };
  };
  let sourceCheck: FakeSourceCheck;
  const checked = async (work: () => Promise<void>) => {
    const check = (sourceCheck = await startFakeSourceCheck());
    const before = server;
    server = createServer({ ...options, hostSourceCheck: { url: check.url, token: async () => check.token } });
    try {
      await work();
    } finally {
      server = before;
      await check.close();
    }
  };

  it("SU16: whom a note is about is settled in the run, asked of its owner; the owner reads it, and shared it goes on with the ids of then. Negative: held back while the host does not answer, dropped when nobody stands for one any more", () =>
    checked(async () => {
      const t = await team();
      const { sessionId } = await trigger(t, { sources }, t.mine);
      anthropic.script(learn([VOGT.name]));
      await tick();
      expect(await open(t.member, t)).toHaveLength(1);
      await answer(t.member, t, (await open(t.member, t))[0].id, { subject: ref(VOGT) });
      anthropic.script(...END);
      await tick();
      const waiting = async () => (await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals;
      const [{ lines }] = await waiting();
      expect(lines[0].about).toEqual([VOGT]);
      const share = (id: string, session = sessionId) => request(t.member, "POST", `/teams/${t.teamId}/memory/proposals/${session}/apply`, { lines: [{ id, n: 1, action: "save" }] });
      expect((await share(lines[0].id)).status).toBe(200);
      subjects.mode = "fail";
      await tick();
      expect(asked("check_statement")).toEqual([]);
      subjects.mode = "ok";
      subjects.subjects.splice(0, Infinity, { ...VOGT, id: "bmV3", same: [VOGT.id] });
      at = new Date(at.getTime() + 11 * 60_000);
      anthropic.script(say(NEW));
      await tick();
      expect(asked("remember").map((args) => args.about)).toEqual([[told({ ...VOGT, id: "bmV3" }, [VOGT.id])]]);

      const gone = await noted();
      expect((await gone.decide({ action: "save" })).status).toBe(200);
      subjects.subjects.splice(0);
      await tick();
      expect(asked("remember")).toHaveLength(1);
      expect((await inTeam(db, gone.t.teamId, (tx) => tx.query("SELECT 1 FROM memory_notes WHERE team_id = $1", [gone.t.teamId]))).rows).toEqual([]);
      expect(logs.filter((line) => line.includes("shared note"))).toHaveLength(1);
    }));

  it("negative (SU16): an edit that names somebody the note is not about, or nobody it was about any more, is 409, and 503 while the host does not answer; nothing of the call counts, and the note waits on", () =>
    checked(async () => {
      const { decide, lists } = await noted();
      const wrong = { status: 409, body: { error: "Does not name whom the note is about", lines: [1] } };
      expect(await decide({ action: "edit", text: `${VOGT.name} works for ${ACME.name}` })).toEqual(wrong);
      expect(await decide({ action: "edit", text: "Somebody is ill" })).toEqual(wrong);
      subjects.mode = "fail";
      expect(await decide({ action: "edit", text: `${VOGT.name} is well` })).toEqual({ status: 503, body: { error: "Host unavailable" } });
      subjects.mode = "ok";
      expect((await lists())[0].lines[0].text).toBe(`${VOGT.name} is ill`);
      expect((await decide({ action: "edit", text: `${VOGT.name} is well` })).status).toBe(200);
      anthropic.script(say(NEW));
      await tick();
      expect(asked("remember").map(({ text, about }) => ({ text, about }))).toEqual([{ text: `${VOGT.name} is well`, about: [told(VOGT)] }]);
    }));

  const alias = { ...ACME, name: `Northern Light ${CANARY}` };
  it.each<[string[], string, number, string?]>([
    [[], `Bo ${CANARY} pays late`, 409],
    [[], `${VOGT.name} pays late`, 409],
    [[ACME.name], `${alias.name} pays late`, 200],
    [[], `${alias.name} pays late`, 409],
    [[], "Pays early", 200],
    [[], "She pays early", 409, "Speaks of somebody without a name"],
    [[ACME.name], "They pay early", 200],
  ])("negative (SU16): an edit names nobody of the note's session either whom the note is not about, clear or not, though the host does not know the name. Not refused: another name of whom it is about, or one that names nobody more (%#)", (about, text, status, error = "Does not name whom the note is about") =>
    checked(async () => {
      const t = await team();
      anthropic.reset();
      subjects.subjects.splice(0, Infinity, { ...ACME, name: "somebody" }, { ...VOGT, name: "nobody" });
      const { sessionId } = await trigger(t, { subjects: [ACME, alias, VOGT, { name: `Bo ${CANARY}`, unclear: "OGMxZg" }], sources }, t.mine);
      anthropic.script(learn(about, "Pays late"), ...END);
      await tick();
      const [{ lines }] = (await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals;
      const decided = await request(t.member, "POST", `/teams/${t.teamId}/memory/proposals/${sessionId}/apply`, { lines: [{ id: lines[0].id, n: 1, action: "edit", text }] });
      expect(decided.status, `${about.length} ${text}`).toBe(status);
      if (status === 409) expect(decided.body, text).toEqual({ error, lines: [1] });
      if (status === 200) {
        // What was shared is handed over before the next one's work.
        anthropic.script(say(NEW));
        await tick();
        return;
      }
      // The host finds nobody in the text, and does not say who the one of the session is by now.
      subjects.subjects.splice(0, Infinity, { ...VOGT, name: "nobody", same: ["no id"] });
      expect((await request(t.member, "POST", `/teams/${t.teamId}/memory/proposals/${sessionId}/apply`, { lines: [{ id: lines[0].id, n: 1, action: "edit", text: `${VOGT.name} pays late` }] })).status, "a silent host").toBe(503);
    }));

  it("negative (SU16): without the host's word on subjects the names of the note's session count all the same", () =>
    checked(async () => {
      const { decide } = await noted("Is ill");
      const { hostSubjects: _none, ...without } = options;
      server = createServer({ ...without, hostSourceCheck: { url: sourceCheck.url, token: async () => sourceCheck.token } });
      expect((await decide({ action: "edit", text: "Is well" })).status, "a note about somebody").toBe(503);
      const t = await team();
      anthropic.reset();
      const { sessionId } = await trigger(t, { subjects: [{ name: `Bo ${CANARY}`, unclear: "OGMxZg" }], sources }, t.mine);
      anthropic.script(learn([], "Pays late"), ...END);
      await tick();
      const [{ lines }] = (await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals;
      for (const [text, status] of [[`Bo ${CANARY} pays late`, 409], ["Pays early", 200]] as const) expect((await request(t.member, "POST", `/teams/${t.teamId}/memory/proposals/${sessionId}/apply`, { lines: [{ id: lines[0].id, n: 1, action: "edit", text }] })).status, text).toBe(status);
      anthropic.script(say(NEW));
      await tick();
    }));

  it("SU16: an edit made after the note's agent was removed is checked all the same, the host asked for no agent", () =>
    checked(async () => {
      const { t, decide } = await noted();
      expect((await decide({ action: "edit", text: `${VOGT.name} works for ${ACME.name}` })).status).toBe(409);
      expect(lastAsked()).toMatchObject({ teamId: t.teamId, agentId: t.mine });
      expect((await request(t.member, "DELETE", `/teams/${t.teamId}/agents/${t.mine}`)).status).toBe(204);
      subjects.removed.push(t.mine);
      expect((await decide({ action: "edit", text: `${VOGT.name} works for ${ACME.name}` })).status).toBe(409);
      expect(lastAsked()).toEqual({ teamId: t.teamId, text: `${VOGT.name} works for ${ACME.name}` });
      expect((await decide({ action: "edit", text: `${VOGT.name} is well` })).status).toBe(200);
    }));

  it("negative (SU22): a note of an earlier version, about people by name alone, is left out, the others beside it stay; an answer to it finds it no longer waiting, and shared before it is dropped", () =>
    checked(async () => {
      const { t, sessionId, lists, decide } = await noted();
      const old = async (n: number, shared = false) => {
        const id = randomUUID();
        const note = await createTeamSealer({ store: new PostgresTeamKeyStore(db), wrapper: options.keyWrapper }).seal(t.teamId, "memory-proposal", JSON.stringify({ text: `${VOGT.name} pays late`, about: [VOGT.name], kind: "fact", until: null }));
        await inTeam(db, t.teamId, (tx) => tx.query("INSERT INTO memory_notes (id, team_id, session_id, n, note, sources, opened, created_at, approved_by, approved_at) VALUES ($1, $2, $3, $4, $5, '[]', '[]', $6, $7, $8)", [id, t.teamId, sessionId, n, JSON.stringify(note), at.toISOString(), shared ? t.member.id : null, shared ? at.toISOString() : null]));
        return id;
      };
      const [waits, shared] = [await old(2), await old(3, true)];
      expect((await lists()).map((list: { lines: { n: number }[] }) => list.lines.map((line) => line.n))).toEqual([[1]]);
      for (const given of [{ action: "save" }, { action: "edit", text: "Pays" }]) expect(await decide({ id: waits, n: 2, ...given }), given.action).toEqual({ status: 409, body: { error: "Closed" } });
      logs.splice(0);
      await tick();
      const rows = async () => (await inTeam(db, t.teamId, (tx) => tx.query<{ id: string }>("SELECT id FROM memory_notes WHERE team_id = $1 ORDER BY n", [t.teamId]))).rows.map((row) => row.id);
      expect(await rows()).not.toContain(shared);
      expect(await rows()).toContain(waits);
      expect(logs.filter((line) => line.includes("shared note"))).toEqual([expect.stringContaining("dropped")]);
      expect((await decide({ id: waits, n: 2, action: "discard" })).status).toBe(200);
      expect(asked("check_statement")).toEqual([]);
    }));

  it("SU16: whom a person said a name stands for is nothing they told the agent: what the work learned of the team's alone needs no word of its owner", () =>
    checked(async () => {
      const t = await team();
      // The host says that what was read is the team's.
      const read = { feature: "mail", kind: "message", id: "dGVhbQ" };
      sourceCheck.owner = () => "team";
      await trigger(t, { sources: [read] }, t.mine);
      anthropic.script(learn([VOGT.name]));
      await tick();
      await answer(t.member, t, (await open(t.member, t))[0].id, { subject: ref(VOGT) });
      anthropic.script(say(NEW), ...END);
      await tick();
      expect(asked("remember")).toHaveLength(1);
      expect((await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`)).body.proposals).toEqual([]);
    }));

  it("SU16: a note whose names stood nowhere in its text keeps them when it is edited; one the service finds to name somebody else waits for its owner again, and says so", () =>
    checked(async () => {
      const { decide, lists } = await noted("Is ill");
      expect((await decide({ action: "edit", text: "Is well" })).status).toBe(200);
      answers["remember"] = () => ({ outcome: "unlisted" });
      anthropic.script(say(NEW));
      await tick();
      expect(asked("remember").map((args) => args.about)).toEqual([[told(VOGT)]]);
      expect((await lists())[0].lines).toEqual([expect.objectContaining({ text: "Is well", about: [VOGT], unlisted: true })]);
      expect((await decide({ action: "edit", text: "Is well again" })).status).toBe(200);
      answers["remember"] = DEFAULTS["remember"]!;
      at = new Date(at.getTime() + 3_600_000);
      anthropic.script(say(NEW));
      await tick();
      expect(asked("remember").at(-1)).toMatchObject({ text: "Is well again" });
      expect(asked("remember").at(-1)).not.toHaveProperty("unlisted");
    }));
});

describe("the host's agents and the people (requirement 0005, SU17, SU18)", () => {
  it("SU17: an agent of the host recalls about whom the host names, looked up like any other; documents of nobody come apart. Negative: without `about`, or with one that is none, 400; one that is not there 409; no answer 503; nothing recalled", async () => {
    const t = await team();
    const ledger = randomUUID();
    await request(HOST_TOKEN, "PUT", `/teams/${t.teamId}/agents/${ledger}`, { name: "Ledger", description: "Books", runsHere: false });
    const recall = (about: unknown) => request(HOST_TOKEN, "POST", `/teams/${t.teamId}/outside-agents/${ledger}/recall`, { query: "x", about });
    subjects.subjects.splice(0, Infinity, { ...VOGT, id: "bmV3", same: [VOGT.id], with: [ACME.id] });
    for (const bad of [undefined, null, "x", [VOGT], [VOGT.id], Array.from({ length: 101 }, () => ref(VOGT))]) expect(await recall(bad)).toEqual({ status: 400, body: { error: "Invalid request" } });
    expect(await recall([ref(VOGT), ref(ACME)])).toEqual({ status: 409, body: { error: "Subject not found" } });
    subjects.mode = "fail";
    expect(await recall([ref(VOGT)])).toEqual({ status: 503, body: { error: "Host unavailable" } });
    subjects.mode = "ok";
    expect(asked("recall")).toEqual([]);

    const { why: _why, ...pointer } = document("Letter.pdf");
    const known = fact("Pays by transfer", [VOGT]);
    answers["recall"] = () => ({ facts: [known], documents: [document("Letter.pdf", { unsettled: true })], unassigned: [document("Letter.pdf")] });
    expect(await recall([ref(VOGT)])).toEqual({ status: 200, body: { entries: [{ id: known.fact, text: "Pays by transfer", about: [VOGT], sources: [], origin: "s-1" }], documents: [{ ...pointer, unsettled: true }], unassigned: [pointer] } });
    await recall([]);
    expect(asked("recall").map((args) => args.about)).toEqual([["bmV3", VOGT.id, ACME.id], []]);
  });

  const SEEN = randomUUID();
  const held = (about: Subject[], agent: string) => ({
    id: randomUUID(), kind: "fact", state: "current", until: null, reason: null, replaces: null, replacedBy: null, decision: null, decidedBy: null, wrongBy: null, reported: null, deletion: null, createdAt: "2026-11-20T09:00:00.000Z", endedAt: null,
    statements: [{ id: SEEN, text: "Pays by transfer", about, sources: [], origin: "s-1", agent, learnedAt: "2026-11-20T09:00:00.000Z" }],
  });

  it("SU18: people read whom each fact is about, and the facts about some alone; an admin files one under another subject, both looked up at the host, by every id that means the old one. Negative: a member 403, an outsider 404, a malformed call 400, one that is not there 409, no answer 503, a fact not shown like that any more `stale`", async () => {
    const t = await team();
    const one = held([VOGT], t.clerk);
    answers["list_facts"] = () => ({ facts: [one] });
    expect((await request(t.member, "GET", `/teams/${t.teamId}/memory`)).body).toMatchObject({ facts: [one], documents: [] });
    const some = await request(t.member, "GET", `/teams/${t.teamId}/memory?about=${VOGT.id},${OTHER.id}`);
    expect(some.body).toEqual({ service: true, facts: [one], mayDecide: false, mayDelete: [] });
    for (const bad of ["", "a%20b", `${VOGT.id},`]) expect((await request(t.member, "GET", `/teams/${t.teamId}/memory?about=${bad}`)).status, bad).toBe(400);
    expect(asked("list_facts")).toEqual([{}, { about: [VOGT.id, OTHER.id] }]);

    const path = `/teams/${t.teamId}/memory/facts/${one.id}/subject`;
    const right = { statements: [SEEN], from: VOGT.id, to: ref(OTHER) };
    expect(await request(t.member, "POST", path, right)).toEqual({ status: 403, body: { error: "Team admin required" } });
    expect((await request(t.outsider, "POST", path, right)).status).toBe(404);
    expect((await request(t.admin, "POST", path.replace(one.id, "none"), right)).status).toBe(404);
    for (const bad of [{ ...right, statements: [] }, { ...right, from: "a b" }, { ...right, from: undefined }, { ...right, to: OTHER.id }, { ...right, to: OTHER }, { ...right, to: null }, { ...right, by: "x" }]) expect((await request(t.admin, "POST", path, bad)).status, JSON.stringify(bad)).toBe(400);
    expect(await request(t.admin, "POST", path, { ...right, to: { kind: "person", id: "bm9ib2R5" } })).toEqual({ status: 409, body: { error: "Subject not found" } });
    subjects.mode = "fail";
    expect(await request(t.admin, "POST", path, right)).toEqual({ status: 503, body: { error: "Host unavailable" } });
    subjects.mode = "ok";
    subjects.subjects.splice(0, Infinity, OTHER);
    expect(await request(t.admin, "POST", path, right), "whom it is filed under is not there").toEqual({ status: 409, body: { error: "Subject not found" } });
    expect(asked("reassign_fact")).toEqual([]);

    // Both were joined with another since: the old one goes with every id, the new one is who it is by now.
    subjects.subjects.splice(0, Infinity, { ...VOGT, id: "am9pbmVk", same: [VOGT.id, "dGhpcmQ"], with: [ACME.id] }, { ...OTHER, id: "bmV3", same: [OTHER.id] });
    expect(await request(t.admin, "POST", path, right)).toEqual({ status: 200, body: { outcome: "done" } });
    expect(asked("reassign_fact").map(({ from, ...rest }) => ({ ...rest, from: [...from].sort() }))).toEqual([{ fact: one.id, statements: [SEEN], from: [VOGT.id, "am9pbmVk", "dGhpcmQ"].sort(), to: { kind: "person", id: "bmV3" }, by: t.admin.id }]);
    answers["reassign_fact"] = () => ({ outcome: "stale" });
    expect(await request(t.admin, "POST", path, right), "its statements would be about different subjects").toEqual({ status: 200, body: { outcome: "stale" } });
    const calls = asked("reassign_fact").length;
    expect(await request(t.admin, "POST", path, { ...right, from: OTHER.id }), "not filed under them").toEqual({ status: 200, body: { outcome: "stale" } });
    expect(asked("reassign_fact")).toHaveLength(calls);
    answers["list_facts"] = () => ({ facts: [] });
    expect(await request(t.admin, "POST", path, right)).toEqual({ status: 200, body: { outcome: "stale" } });
  });

  it("SU18: a fact is moved though the agent that saved it was removed: the host is asked for no agent", async () => {
    const t = await team();
    const one = held([VOGT], t.clerk);
    answers["list_facts"] = () => ({ facts: [one] });
    expect((await request(t.admin, "DELETE", `/teams/${t.teamId}/agents/${t.clerk}`)).status).toBe(204);
    subjects.removed.push(t.clerk);
    expect(await request(t.admin, "POST", `/teams/${t.teamId}/memory/facts/${one.id}/subject`, { statements: [SEEN], from: VOGT.id, to: ref(OTHER) })).toEqual({ status: 200, body: { outcome: "done" } });
    expect(lastAsked()).toEqual({ teamId: t.teamId, subjects: [ref(VOGT), ref(OTHER)] });
    expect(asked("reassign_fact")).toHaveLength(1);
  });

  it("SU18: the history of the memory is read whatever word the service has for what happened", async () => {
    const t = await team();
    const happened = { seq: 7, at: "2026-11-20T09:00:00.000Z", action: "reassigned", agent: null, person: t.admin.id, fact: randomUUID(), other: null, kind: "fact", reason: null, sources: [], origin: null };
    answers["history"] = () => ({ events: [happened] });
    expect((await request(t.admin, "GET", `/teams/${t.teamId}/memory/history`)).body).toEqual({ events: [happened] });
  });
});

describe("when nobody can say (requirement 0005, SU8)", () => {
  it("negative (SU8): while the host does not answer nothing is saved and nobody is asked: a tool error", async () => {
    const t = await team();
    await trigger(t, { subjects: [VOGT] });
    subjects.mode = "fail";
    anthropic.script(learn([VOGT.name]), ...END);
    await tick();
    expect(heard()).toContain("Not noted");
    expect(asked("check_statement")).toEqual([]);
    expect(await open(t.member, t)).toEqual([]);
  });

  it("SU8: without the host's word on subjects what is about nobody is saved. Negative: nothing about somebody, and nobody is asked", async () => {
    const { hostSubjects: _none, ...without } = options;
    const own = createServer(without);
    const t = await team();
    await trigger(t, { subjects: [VOGT] });
    anthropic.script(learn([]), say(NEW), learn([VOGT.name]), ...END);
    await tick(own);
    expect(asked("remember")).toHaveLength(1);
    expect(heard()).toContain("`about`");
    expect(await open(t.member, t)).toEqual([]);
  });
});

describe("the settled names of a session (requirement 0005, SU9, SU10)", () => {
  const settle = (t: Team, sessionId: string, settledAt = at) => inTeam(db, t.teamId, (tx) => tx.query("INSERT INTO session_subjects (team_id, session_id, names, settled_at) VALUES ($1, $2, '{}', $3)", [t.teamId, sessionId, settledAt.toISOString()]));
  const kept = async (t: Team, sessionId: string) => (await store.forTeam(t.teamId).listSettledNames(sessionId)).length;

  it("SU9: two who settle at once lose no name. Negative: another team reads and writes none of them, through the store or the table", async () => {
    const [t, other] = [await team(), await team()];
    const { sessionId } = await trigger(t);
    await Promise.all(Array.from({ length: 5 }, () => settle(t, sessionId)));
    expect(await kept(t, sessionId)).toBe(5);
    expect(await kept(other, sessionId)).toBe(0);
    await expect(settle(other, sessionId)).rejects.toThrow();
    // With a run that somebody else changed meanwhile none are kept: its transcript was not either.
    const names = { sessionId, triggerId: null, names: await createTeamSealer({ store: new PostgresTeamKeyStore(db), wrapper: options.keyWrapper }).seal(t.teamId, "subjects", "[]"), settledBy: null, settledAt: at.toISOString() };
    const run = await lastRun(t, sessionId);
    expect(await store.forTeam(t.teamId).updateRun(run.id, run.version - 1, {}, [], names)).toBeUndefined();
    expect(await kept(t, sessionId)).toBe(5);
    expect(await store.forTeam(t.teamId).updateRun(run.id, run.version, {}, [], names)).toBeDefined();
    expect(await kept(t, sessionId)).toBe(6);
    const rows = await inTeam(db, other.teamId, (tx) => tx.query("SELECT 1 FROM session_subjects WHERE session_id = $1", [sessionId]));
    expect(rows.rows).toEqual([]);
    await expect(inTeam(db, other.teamId, (tx) => tx.query("INSERT INTO session_subjects (team_id, session_id, names, settled_at) VALUES ($1, $2, '{}', now())", [t.teamId, sessionId]))).rejects.toThrow();
  });

  it("SU10: they go with what the team no longer keeps, once nothing happened in the session since. Negative: never some of a session's alone, nor while its run is open", async () => {
    const t = await team();
    const { sessionId } = await trigger(t, { subjects: [VOGT] });
    const runs = store.forTeam(t.teamId);
    const day = 86_400_000;
    const later = (days: number) => new Date(at.getTime() + days * day);
    await runs.purgeTranscripts(later(40));
    expect(await kept(t, sessionId), "its run is open").toBe(1);
    anthropic.script(...END);
    await tick();
    await settle(t, sessionId, later(20));
    await runs.purgeTranscripts(later(10));
    expect(await kept(t, sessionId), "one of them is newer").toBe(3);
    await runs.purgeTranscripts(later(21));
    expect(await kept(t, sessionId)).toBe(0);
  });
});
