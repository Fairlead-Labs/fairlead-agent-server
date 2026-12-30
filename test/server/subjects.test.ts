import { randomBytes, randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { inTeam } from "../../src/db/sql-database.js";
import { createModelClient, localKeyWrapper, PostgresRunStore, RECALL, REMEMBER, type HostSource, type Subject, type WorkEvent } from "../../src/index.js";
import { createServer, hostTokenSender, type AgentServer, type ServerOptions } from "../../src/server/server.js";
import { startFakeAnthropic, startFakeMcp, startFakeOidcIssuer, startFakeSourceCheck, startFakeSubjects, type FakeAnthropic, type FakeMcp, type FakeOidcIssuer, type FakeSubjects, type FakeTool } from "../../src/testing/index.js";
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
let at = new Date("2026-11-21T09:00:00.000Z");
const teams: string[] = [];
const FOUND = { facts: [], documents: [], unassigned: [] };
const DEFAULTS: Record<string, (args: any) => object> = {
  recall: () => FOUND,
  check_statement: () => ({ question: { system: "Is it known?", text: "{}" }, candidates: [] }),
  remember: ({ id }) => ({ outcome: "saved", fact: id }),
  list_facts: () => ({ facts: [] }),
  list_documents: () => ({ documents: [] }),
  reassign_fact: () => ({ outcome: "done" }),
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
  elsewhere = await startFakeMcp({ tools: [{ name: "find", readOnly: true, answer: () => ({ text: "Found", subjects: [VOGT] }) }] });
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
const trigger = (t: Team, more: { subjects?: Subject[]; sources?: HostSource[]; sessionId?: string; ownerUserIds?: string[] } = {}, agentId = t.clerk) =>
  server.work.receive({ teamId: t.teamId, agentId, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "Book the invoices", sources: [], ...more });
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
    expect(rows.rows).toHaveLength(2);
    expect(JSON.stringify(rows.rows)).not.toMatch(new RegExp(`${CANARY}|${VOGT.id}|${ACME.id}|company`));
    // Named again it is kept once.
    anthropic.script(call("read_mail"), ...END);
    await trigger(t, { sessionId });
    await tick();
    expect(await store.forTeam(t.teamId).listSettledNames(sessionId)).toHaveLength(2);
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
      expect(await store.forTeam(t.teamId).listSettledNames(sessionId), tool).toEqual([]);
    }
    expect(asked("remember")).toEqual([]);
  });

  it("negative (SU5): a trigger's `subjects` that are none are 400, and beside a person's first message; nothing starts", async () => {
    const t = await team();
    const send = (more: object) => request(HOST_TOKEN, "POST", "/triggers", { teamId: t.teamId, agentId: t.clerk, event: "task.assigned", reference: randomUUID(), body: "x", ...more });
    for (const given of [[{ ...VOGT, id: "a b" }], "x", { ...VOGT }, Array.from({ length: 501 }, (_, i) => ({ ...VOGT, id: `n${i}` }))]) expect((await send({ subjects: given })).status).toBe(400);
    const managing = createServer({ ...options, hostManages: ["sessions"] });
    const message = { teamId: t.teamId, agentId: t.clerk, event: "session.started", reference: randomUUID(), message: { userId: t.member.id, text: "Hello" } };
    expect((await request(HOST_TOKEN, "POST", "/triggers", { ...message, subjects: [VOGT] }, managing)).status).toBe(400);
    expect(await store.forTeam(t.teamId).listSessions({})).toEqual([]);
    const { status, body } = await send({ subjects: [VOGT] });
    expect(status).toBe(202);
    expect(await store.forTeam(t.teamId).listSettledNames(body.sessionId)).toMatchObject([{ triggerId: body.triggerId, settledBy: null }]);
  });
});

describe("a name that is not settled (requirement 0005, SU6)", () => {
  it("SU6: the server asks, in a question of its own kind, and the run waits; answered, the same call is made again, and the answer holds for the session. Negative: not for another one", async () => {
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
    await trigger(t, { sessionId });
    anthropic.script(learn([VOGT.name]), say(NEW), ...END);
    await tick();
    expect(asked("remember"), "no second question in the session").toHaveLength(2);

    const elsewhere = await trigger(t);
    anthropic.script(learn([VOGT.name]));
    await tick();
    expect(await lastRun(t, elsewhere.sessionId)).toMatchObject({ state: "input_required" });
    expect(asked("remember")).toHaveLength(2);
  });

  it("SU6: several names are asked about one after another; one that is said to be not known is refused, for the session too", async () => {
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
      if (said === null) anthropic.script(learn(["Bo", VOGT.name]), ...END);
      await tick();
    }
    expect(names).toEqual([VOGT.name, ACME.name, "Bo"]);
    expect(asked("remember")).toEqual([]);
    expect(everything().split("it is not known who").length - 1, "at this call and the next").toBeGreaterThanOrEqual(2);
    expect(heard()).toContain("it is not known who");
    expect(await lastRun(t, sessionId)).toMatchObject({ state: "completed" });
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
    expect((await store.forTeam(t.teamId).listSettledNames(sessionId)).every((row) => row.settledBy === null), "neither answer is kept for the session").toBe(true);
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
    anthropic.script(say(NEW), learn([VOGT.name]), say(NEW), ...END);
    await tick();
    expect(asked("remember"), "the person's word after it was gone holds").toHaveLength(3);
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
const fact = (text: string, about: Subject[], more: object = {}) => ({ fact: randomUUID(), text, about, kind: "fact", sources: [], origin: "s-1", learnedAt: "2026-11-20T09:00:00.000Z", why: { words: true }, ...more });
const document = (name: string, more: object = {}) => ({ name, path: `/${name}`, where: "{}", opening: "Payment is due", source: { feature: "files", kind: "item", id: "ZmlsZQ" }, why: { meaning: true }, ...more });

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

  it("SU13: the agent reads whom each fact is about, by the names as written, and which documents are nobody's in a list of their own. Negative: no id, nor that anything may be saved from those", async () => {
    const t = await team();
    answers["recall"] = () => ({ facts: [fact("Pays by transfer", [VOGT, ACME]), fact("The office closes at five", [])], documents: [document("Terms.docx"), document("List.xlsx", { unsettled: true })], unassigned: [document("Letter.pdf")] });
    await trigger(t);
    anthropic.script(lookFor([]), ...END);
    await tick();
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

  it("negative (SU15): neither the kind of a subject nor an id is the model's to give: `about` without a list of names is refused", async () => {
    const t = await team();
    await trigger(t, { subjects: [VOGT] });
    anthropic.script(call(REMEMBER, { text: "x", kind: "fact" }), call(REMEMBER, { text: "x", kind: "fact", about: [ref(VOGT)] }), ...END);
    await tick();
    expect(everything().split("Not noted: `about`").length - 1).toBeGreaterThanOrEqual(2);
    expect(asked("check_statement")).toEqual([]);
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
  const checked = async (work: () => Promise<void>) => {
    const check = await startFakeSourceCheck();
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

  it("SU18: people read whom each fact is about, and the facts about some alone; an admin files one under another subject, looked up at the host. Negative: a member 403, an outsider 404, a malformed call 400, one that is not there 409, no answer 503, a fact not shown like that any more `stale`", async () => {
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
    expect(asked("reassign_fact")).toEqual([]);

    subjects.subjects.splice(0, Infinity, { ...OTHER, id: "bmV3", same: [OTHER.id] });
    expect(await request(t.admin, "POST", path, right)).toEqual({ status: 200, body: { outcome: "done" } });
    expect(asked("reassign_fact")).toEqual([{ fact: one.id, statements: [SEEN], from: VOGT.id, to: { kind: "person", id: "bmV3" }, by: t.admin.id }]);
    answers["list_facts"] = () => ({ facts: [] });
    expect(await request(t.admin, "POST", path, right)).toEqual({ status: 200, body: { outcome: "stale" } });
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
  const settle = (t: Team, sessionId: string, settledAt = at) => store.forTeam(t.teamId).insertSettledNames({ sessionId, triggerId: null, names: { keyId: "k", sealed: "x" }, settledBy: null, settledAt: settledAt.toISOString() });
  const kept = async (t: Team, sessionId: string) => (await store.forTeam(t.teamId).listSettledNames(sessionId)).length;

  it("SU9: two who settle at once lose no name. Negative: another team reads and writes none of them, through the store or the table", async () => {
    const [t, other] = [await team(), await team()];
    const { sessionId } = await trigger(t);
    await Promise.all(Array.from({ length: 5 }, () => settle(t, sessionId)));
    expect(await kept(t, sessionId)).toBe(5);
    expect(await kept(other, sessionId)).toBe(0);
    await expect(settle(other, sessionId)).rejects.toThrow();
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
    expect(await kept(t, sessionId), "one of them is newer").toBe(2);
    await runs.purgeTranscripts(later(21));
    expect(await kept(t, sessionId)).toBe(0);
  });
});
