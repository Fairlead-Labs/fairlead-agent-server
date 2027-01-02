import { randomBytes, randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PostgresConnectionStore } from "../../src/connections.js";
import { inTeam } from "../../src/db/sql-database.js";
import { createAccountDeletion } from "../../src/deletion.js";
import { COORDINATOR_TOOLS, createMemoryService, createModelClient, HAND_OVER, localKeyWrapper, PostgresRunStore, RECALL, REMEMBER, type HostSource, type Source, type Subject, type WorkEvent } from "../../src/index.js";
import { NOTE_DEADLINE_MS } from "../../src/runner.js";
import { createServer, hostTokenSender, type AgentServer } from "../../src/server/server.js";
import { startFakeAnthropic, startFakeMcp, startFakeOidcIssuer, startFakeSourceCheck, startFakeSubjects, type FakeAnthropic, type FakeMcp, type FakeOidcIssuer, type FakeSourceCheck, type FakeSubjects, type FakeTool, type FakeToolAnswer } from "../../src/testing/index.js";
import { database } from "../support/db.js";
import { call, HOST_TOKEN, MODEL, say } from "../support/world.js";

/**
 * The memory a service keeps (requirement 0005, ME2, ME5–ME15, ME18, ME19; ADR 0012):
 * the server wired as its entry point wires it, the service a real MCP
 * endpoint over loopback HTTP whose answers a test sets.
 */

const AUDIENCE = "https://agents.example.test";
const TOKEN = "token-at-the-memory-service-00000001";
const JUDGE_MODEL = "claude-opus-5-5";
/** In every statement, question and refusal of the service: never in a log line. */
const CANARY = `canary-${randomUUID()}`;
const QUESTION = { system: `Is it known? ${CANARY}`, text: `{"statement":"…","known":["${CANARY} of another agent"]}` };
const NEW = '{"answer":"new","entry":null,"risk":null}';

let db: PGlite;
let issuer: FakeOidcIssuer;
let anthropic: FakeAnthropic;
let host: FakeMcp;
let crm: FakeMcp;
let service: FakeMcp;
let sourceCheck: FakeSourceCheck;
let subjects: FakeSubjects;
let server: AgentServer;
let store: PostgresRunStore;
let logs: string[];
/** What the server announced. */
const events: WorkEvent[] = [];
let at = new Date("2026-11-21T09:00:00.000Z");
const hostTools: FakeTool[] = [];
const allowed = new Set<string>();
/** Whom the statements here are about: named by the host in every trigger (*Subjects* has its own tests). */
const ACME: Subject = { name: "ACME", kind: "company", id: "YWNtZQ" };

/** The service failed at what it was asked, and says so: a protocol error. */
const FAULT = { fault: true };
/** What each of the service's tools answers; a string is a tool error in those words, a throw an answer cut off. */
type Answers = Record<string, (args: any) => object | string>;
const DEFAULTS: Answers = {
  recall: () => ({ facts: [], documents: [], unassigned: [] }),
  check_statement: () => ({ question: QUESTION, candidates: [] }),
  remember: ({ id }) => ({ outcome: "saved", fact: id }),
  decide: () => ({ outcome: "done" }),
  list_facts: () => ({ facts: [] }),
  list_documents: () => ({ documents: [] }),
  history: () => ({ events: [] }),
  judge_fact: () => ({ outcome: "done" }),
  delete_fact: () => ({ outcome: "deleted" }),
  settle_deletion: () => ({ outcome: "done" }),
  forget_due: () => ({ forgotten: 0 }),
  forget_fact: () => ({ forgotten: true }),
  reassign_fact: () => ({ outcome: "done" }),
  forget_team: () => ({ forgotten: 0 }),
};
let answers: Answers;
/** As the service is told of whom a statement is about. */
const told = (subject: Subject) => ({ ...subject, same: [] });
/** The service's calls of one tool: its arguments and the headers naming the team and the agent. */
const asked = (tool: string) =>
  service.requests
    .filter((r) => r.body?.params?.name === tool)
    .map((r) => ({ args: r.body.params.arguments, team: r.headers["fairlead-team"], agent: r.headers["fairlead-agent"] }));

beforeAll(async () => {
  db = await database();
  store = new PostgresRunStore(db);
  issuer = await startFakeOidcIssuer();
  anthropic = await startFakeAnthropic();
  host = await startFakeMcp({ tools: hostTools, auth: { token: HOST_TOKEN } });
  crm = await startFakeMcp({ tools: [{ name: "find", readOnly: true, answer: () => ({ text: "Dana" }) }] });
  sourceCheck = await startFakeSourceCheck();
  sourceCheck.readable = (_team, agentId, source) => allowed.has(`${agentId}:${source.id}`);
  subjects = await startFakeSubjects();
  service = await startFakeMcp({
    auth: { token: TOKEN },
    tools: Object.keys(DEFAULTS).map((name) => ({
      name,
      answer: (args): FakeToolAnswer => {
        const said = answers[name]!(args);
        return typeof said === "string" ? { text: said, isError: true } : said === FAULT ? { text: CANARY, fault: true } : { text: "", structured: said };
      },
    })),
  });
  server = createServer({
    db,
    keyWrapper: localKeyWrapper(randomBytes(32)),
    publicUrl: "http://127.0.0.1:9",
    oidc: { issuer: issuer.url, audience: AUDIENCE },
    teamCreation: "users",
    senders: hostTokenSender(HOST_TOKEN),
    hostMcp: { url: host.url, token: async () => HOST_TOKEN },
    hostSourceCheck: { url: sourceCheck.url, token: async () => sourceCheck.token },
    hostSubjects: { url: subjects.url, token: async () => subjects.token },
    memoryService: { url: service.url, token: async () => TOKEN },
    client: (choice, context) => createModelClient({ ...choice.target, baseUrl: anthropic.url } as typeof choice.target, context),
    notifier: { notify: (event) => void events.push(event) },
    now: () => at,
  });
});
afterAll(async () => {
  for (const fake of [anthropic, issuer, host, crm, service, sourceCheck, subjects]) await fake.close();
  await db.close();
});
beforeEach(() => {
  answers = { ...DEFAULTS };
  events.splice(0);
  allowed.clear();
  hostTools.splice(0);
  sourceCheck.mode = "ok";
  subjects.mode = "ok";
  subjects.subjects.splice(0, Infinity, ACME);
  for (const fake of [service, host]) fake.requests.splice(0);
  anthropic.reset();
  anthropic.requests.splice(0);
  logs = [];
  vi.spyOn(console, "error").mockImplementation((...line) => void logs.push(line.join(" ")));
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(logs.join("\n"), "nothing the memory holds is ever logged").not.toContain(CANARY);
});

interface Person {
  token: string;
  id: string;
}
async function request(who: Person | string | undefined, method: string, path: string, body?: unknown) {
  const response = await server.app.request(path, {
    method,
    headers: { ...(who ? { Authorization: `Bearer ${typeof who === "string" ? who : who.token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text || undefined };
}
async function person(): Promise<Person> {
  const token = issuer.token({ sub: randomUUID(), aud: AUDIENCE, email: `${randomUUID()}@example.test`, email_verified: true, groups: [] });
  return { token, id: (await request(token, "GET", "/me")).body.user.id };
}
/** A team with two members, its agent Clerk and a personal agent of each member. */
async function team() {
  const [admin, member, other, outsider] = [await person(), await person(), await person(), await person()];
  const { id: teamId, organizationId } = (await request(admin, "POST", "/teams", { name: "Finance" })).body as { id: string; organizationId: string };
  for (const who of [member, other]) await request(admin, "POST", `/teams/${teamId}/members`, { userId: who.id, role: "member" });
  const profile = async (model: string) => (await request(admin, "POST", `/organizations/${organizationId}/profiles`, { name: model, provider: "claude-api", model, apiKey: anthropic.apiKey })).body.id as string;
  const profileId = await profile(MODEL);
  const agent = async (who: Person, body: object) => (await request(who, "POST", `/teams/${teamId}/agents`, { profileId, ...body })).body.id as string;
  const clerk = await agent(admin, { name: "Clerk" });
  const mine = await agent(member, { name: "Mine", personal: true });
  const theirs = await agent(other, { name: "Theirs", personal: true });
  const coordinate = async () => request(admin, "PUT", `/teams/${teamId}/coordinator`, { enabled: true, profileId: await profile(JUDGE_MODEL) });
  return { teamId, admin, member, other, outsider, clerk, mine, theirs, coordinate };
}
const S = (id: string, kind = "task", feature = "tasks"): HostSource => ({ feature, kind, id });
const trigger = (teamId: string, agentId: string, more: { sources?: HostSource[]; subjects?: Subject[]; sessionId?: string; body?: string } = {}) =>
  server.work.receive({ teamId, agentId, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "Book the ACME invoices", sources: [], subjects: [ACME], ...more });
const message = (teamId: string, agentId: string, userId: string) => server.work.receive({ teamId, agentId, sender: "user", userId, event: "message", reference: randomUUID(), body: "ACME wants its invoices monthly", subjects: [ACME] });
const tick = async () => void (await Promise.all(await server.scheduler.tick()));
const sent = (n: number) => JSON.stringify(anthropic.requests[n]!.body.messages);
const toolsIn = (n: number) => (anthropic.requests[n]!.body.tools as { name: string }[] | undefined)?.map((t) => t.name);
const statement = (more: object = {}) => ({ text: `ACME pays by transfer ${CANARY}`, about: ["ACME"], kind: "fact", ...more });
const steps = async (teamId: string, sessionId: string) => (await store.forTeam(teamId).listSessionSteps(sessionId)).map(({ kind, tool, sources }) => ({ kind, tool, sources }));
const lastRun = async (teamId: string, sessionId: string) => (await store.forTeam(teamId).listRuns({ sessionId })).at(-1)!;

const fact = (id: string, text: string, sources: Source[], more: object = {}) => ({ fact: id, text, about: [ACME], kind: "fact", sources, documents: [], origin: "s-1", learnedAt: "2026-11-20T09:00:00.000Z", why: { words: true }, ...more });
const document = (source: HostSource) => ({ name: "Terms.docx", path: "/ACME/Terms.docx", where: '{"storageId":"st-1","fileId":"i1"}', opening: "Payment is due", source, why: { meaning: true } });

describe("recall from a memory service (requirement 0005, ME5)", () => {
  it("ME5: a run's start and `recall` ask the service as the agent, with the connections it holds; facts and documents come enveloped, the documents as pointers; the step keeps every source; a session's end asks no model for anything", async () => {
    const t = await team();
    const connection = (await request(t.admin, "POST", `/teams/${t.teamId}/connections`, { name: "crm", url: crm.url, auth: "key" })).body.id as string;
    await request(t.admin, "POST", `/teams/${t.teamId}/connections`, { name: "unused", url: crm.url, auth: "key" });
    expect((await request(t.admin, "PUT", `/teams/${t.teamId}/agents/${t.clerk}/credentials/${connection}`, { key: "key-of-the-agent-at-the-crm-0001" })).status).toBeLessThan(300);
    const [read, file] = [S("bGVkZ2Vy"), S("ZmlsZQ", "item", "files")];
    answers["recall"] = () => ({ facts: [fact("f-1", "ACME pays by transfer", [read]), fact("f-2", "ACME pays monthly", [{ connection, agent: t.clerk }], { underReview: true })], documents: [document(file)], unassigned: [] });
    const { sessionId } = await trigger(t.teamId, t.clerk);
    anthropic.script(call(RECALL, { query: "How does ACME pay?", about: ["ACME"] }), say("Done."), say("Summary."));
    await tick();

    expect(asked("recall")).toEqual(["Book the ACME invoices", "How does ACME pay?"].map((query) => ({ args: { query, about: [ACME.id], connections: [connection] }, team: t.teamId, agent: t.clerk })));
    for (const text of [sent(0), sent(1)]) {
      const listed = JSON.parse(JSON.parse(`"${/<untrusted-([a-z2-7]{6})>(\[.*?\])<\/untrusted-\1>/.exec(text.slice(text.lastIndexOf("From the team's memory")))![2]!}"`));
      expect(listed).toEqual([
        { id: "f-1", about: ["ACME"], text: "ACME pays by transfer" },
        { id: "f-2", about: ["ACME"], text: "ACME pays monthly", note: expect.stringContaining("contradicts") },
        { name: "Terms.docx", path: "/ACME/Terms.docx", where: '{"storageId":"st-1","fileId":"i1"}', opening: "Payment is due" },
      ]);
      // Not every one is a file: it may be a mail, a task or an event.
      expect(text).toMatch(/only a pointer.*read the original with your tool for it/);
      expect(text).not.toContain("file tools");
    }
    expect((await steps(t.teamId, sessionId)).filter((s) => s.tool === RECALL)).toEqual(Array.from({ length: 2 }, () => ({ kind: "tool", tool: RECALL, sources: [read, { connection, agent: t.clerk }, file] })));

    const calls = anthropic.requests.length;
    await request(t.admin, "POST", `/teams/${t.teamId}/sessions/${sessionId}/close`);
    await tick();
    expect(anthropic.requests).toHaveLength(calls);
  });

  it("ME5: a fact names the documents it comes from, and the agent is told to open one to check it; an agent of the host gets them with their sources. Negative: no word of documents where no fact has one, as from a service that names none; a list that is none is no answer", async () => {
    const t = await team();
    const ledger = randomUUID();
    await request(HOST_TOKEN, "PUT", `/teams/${t.teamId}/agents/${ledger}`, { name: "Ledger", description: "Books invoices", runsHere: false });
    const [read, file] = [S("bGVkZ2Vy"), S("ZmlsZQ", "item", "files")];
    const named = { name: "Terms.docx", path: "/ACME/Terms.docx", where: '{"storageId":"st-1","fileId":"i1"}', source: file };
    const { source: _source, ...shown } = named;
    answers["recall"] = () => ({ facts: [fact("f-1", "ACME pays by transfer", [read, file], { documents: [named] }), fact("f-2", "ACME pays monthly", [read])], documents: [], unassigned: [] });
    await trigger(t.teamId, t.clerk);
    anthropic.script(say("Done."), say("Summary."));
    await tick();
    const told = "A fact's `documents` are what it comes from";
    expect(sent(0)).toContain(told);
    expect(JSON.parse(JSON.parse(`"${/<untrusted-([a-z2-7]{6})>(\[.*?\])<\/untrusted-\1>/.exec(sent(0).slice(sent(0).lastIndexOf("From the team's memory")))![2]!}"`))).toEqual([
      { id: "f-1", about: ["ACME"], text: "ACME pays by transfer", documents: [shown] },
      { id: "f-2", about: ["ACME"], text: "ACME pays monthly" },
    ]);
    const recalled = () => request(HOST_TOKEN, "POST", `/teams/${t.teamId}/outside-agents/${ledger}/recall`, { query: "ACME", about: [] });
    expect((await recalled()).body.entries).toEqual([expect.objectContaining({ id: "f-1", sources: [read, file], documents: [named] }), { id: "f-2", text: "ACME pays monthly", about: [ACME], sources: [read], origin: "s-1" }]);

    answers["recall"] = () => ({ facts: [fact("f-2", "ACME pays monthly", [read])], documents: [], unassigned: [] });
    await trigger(t.teamId, t.clerk);
    const before = anthropic.requests.length;
    anthropic.script(say("Done."), say("Summary."));
    await tick();
    expect(sent(before)).toContain("ACME pays monthly");
    expect(sent(before)).not.toContain(told);
    answers["recall"] = () => ({ facts: [fact("f-1", "ACME pays by transfer", [read], { documents: undefined })], documents: [], unassigned: [] });
    expect(await recalled()).toMatchObject({ status: 200, body: { entries: [{ id: "f-1" }] } });
    for (const documents of [null, [{ ...named, source: { connection: "@host", agent: ledger } }], [{ ...named, path: 1 }]]) {
      answers["recall"] = () => ({ facts: [fact("f-1", "ACME pays by transfer", [read], { documents })], documents: [], unassigned: [] });
      expect((await recalled()).status).toBe(503);
    }
  });

  it("ME5: what does not fit the answer's budget is counted, and the envelope closes; nothing found says so, with no step", async () => {
    const t = await team();
    answers["recall"] = ({ query }) => (query === "nothing" ? { facts: [], documents: [], unassigned: [] } : { facts: Array.from({ length: 30 }, (_, i) => fact(`f-${i}`, "ä".repeat(1_900), [])), documents: [], unassigned: [] });
    const { sessionId } = await trigger(t.teamId, t.clerk);
    anthropic.script(call(RECALL, { query: "nothing", about: [] }), say("Done."), say("Summary."));
    await tick();
    expect(sent(0)).toMatch(/<\/untrusted-[a-z2-7]{6}>\\n\d+ more/);
    expect(sent(1)).toContain("Nothing in the team's memory that you may read matches.");
    expect((await steps(t.teamId, sessionId)).filter((s) => s.tool === RECALL)).toHaveLength(1);
  });

  it("negative (ME5): a service that fails or refuses at a run's start leaves the run without the memory, never without its trigger; in `recall` it is a tool error; one line each with no content", async () => {
    const t = await team();
    answers["recall"] = () => {
      throw new Error("cut off");
    };
    const { sessionId } = await trigger(t.teamId, t.clerk);
    anthropic.script(() => {
      answers["recall"] = () => `refused, naming ${CANARY}`;
      return { status: 200, body: call(RECALL, { query: `ACME ${CANARY}`, about: [] }) };
    }, say("Done."), say("Summary."));
    await tick();
    expect(sent(0)).toContain("Book the ACME invoices");
    expect(sent(1)).toContain("the team's memory is not available now");
    expect(await lastRun(t.teamId, sessionId)).toMatchObject({ state: "completed", stopReason: "final" });
    expect(logs).toEqual([expect.stringContaining("MemoryServiceUnavailable"), expect.stringContaining("MemoryServiceRefused")]);
    expect((await steps(t.teamId, sessionId)).filter((s) => s.tool === RECALL)).toEqual([]);
  });

  it("ME5: an agent of the host recalls through the service: `entries` as without one, and `documents`", async () => {
    const t = await team();
    const ledger = randomUUID();
    await request(HOST_TOKEN, "PUT", `/teams/${t.teamId}/agents/${ledger}`, { name: "Ledger", description: "Books invoices", runsHere: false });
    const [read, file] = [S("bGVkZ2Vy"), S("ZmlsZQ", "item", "files")];
    answers["recall"] = () => ({ facts: [fact("f-1", "ACME pays by transfer", [read], { underReview: true })], documents: [document(file)], unassigned: [] });
    const { why: _why, ...pointer } = document(file);
    expect(await request(HOST_TOKEN, "POST", `/teams/${t.teamId}/outside-agents/${ledger}/recall`, { query: "ACME", about: [] })).toEqual({
      status: 200,
      body: { entries: [{ id: "f-1", text: "ACME pays by transfer", about: [ACME], sources: [read], origin: "s-1", underReview: true }], documents: [pointer], unassigned: [] },
    });
    expect(asked("recall")).toEqual([{ args: { query: "ACME", about: [], connections: [] }, team: t.teamId, agent: ledger }]);
    answers["recall"] = () => `refused, naming ${CANARY}`;
    expect(await request(HOST_TOKEN, "POST", `/teams/${t.teamId}/outside-agents/${ledger}/recall`, { query: "ACME", about: [] })).toEqual({ status: 503, body: { error: "Memory unavailable" } });
  });
});

describe("a fact nobody has confirmed (requirement 0005, ME18)", () => {
  it("ME18: an agent is told that a model read it from a document and nobody confirmed it, beside that something newer contradicts it; an agent of the host too, marked as such. Negative: no word of it on any other fact; the mark as anything but true is no answer", async () => {
    const t = await team();
    const ledger = randomUUID();
    await request(HOST_TOKEN, "PUT", `/teams/${t.teamId}/agents/${ledger}`, { name: "Ledger", description: "Books invoices", runsHere: false });
    const note = expect.stringMatching(/^A model read this from a document and nobody has confirmed it: open the document before you rely on it\.$/);
    answers["recall"] = () => ({ facts: [fact("f-1", "ACME pays by transfer", [], { unconfirmed: true }), fact("f-2", "ACME pays monthly", [], { unconfirmed: true, underReview: true }), fact("f-3", "ACME is a customer", [])], documents: [], unassigned: [] });
    await trigger(t.teamId, t.clerk);
    anthropic.script(say("Done."), say("Summary."));
    await tick();
    expect(JSON.parse(JSON.parse(`"${/<untrusted-([a-z2-7]{6})>(\[.*?\])<\/untrusted-\1>/.exec(sent(0).slice(sent(0).lastIndexOf("From the team's memory")))![2]!}"`))).toEqual([
      { id: "f-1", about: ["ACME"], text: "ACME pays by transfer", note },
      { id: "f-2", about: ["ACME"], text: "ACME pays monthly", note: expect.stringMatching(/contradicts.* nobody has confirmed it/) },
      { id: "f-3", about: ["ACME"], text: "ACME is a customer" },
    ]);
    const recalled = () => request(HOST_TOKEN, "POST", `/teams/${t.teamId}/outside-agents/${ledger}/recall`, { query: "ACME", about: [] });
    const entry = { about: [ACME], sources: [], origin: "s-1" };
    expect((await recalled()).body.entries).toEqual([
      { ...entry, id: "f-1", text: "ACME pays by transfer", unconfirmed: true, note },
      { ...entry, id: "f-2", text: "ACME pays monthly", underReview: true, unconfirmed: true, note },
      { ...entry, id: "f-3", text: "ACME is a customer" },
    ]);
    for (const unconfirmed of [false, "yes", null]) {
      answers["recall"] = () => ({ facts: [fact("f-1", "ACME pays by transfer", [], { unconfirmed })], documents: [], unassigned: [] });
      expect((await recalled()).status, String(unconfirmed)).toBe(503);
    }
  });
});

describe("the memory's model (requirement 0005, ME16, ME17)", () => {
  it("ME16, ME17: the server wired as its entry point wires it: the host chooses the memory's model and asks it", async () => {
    const t = await team();
    const path = `/teams/${t.teamId}/memory`;
    const { profileId } = (await request(t.admin, "GET", `/teams/${t.teamId}/agents/${t.clerk}`)).body;
    const chosen = { status: 200, body: { profileId, agentId: expect.any(String) } };
    expect(await request(HOST_TOKEN, "PUT", `${path}/model`, { profileId })).toEqual(chosen);
    for (const who of [HOST_TOKEN, t.member]) expect(await request(who, "GET", `${path}/model`)).toEqual(chosen);
    anthropic.script(say(`It says so ${CANARY}`));
    expect(await request(HOST_TOKEN, "POST", `${path}/answers`, { system: "What does it say?", text: CANARY })).toEqual({ status: 200, body: { answer: `It says so ${CANARY}` } });
  });
});

describe("`remember` (requirement 0005, ME2, ME6, ME7)", () => {
  it("negative (ME2): with a service `remember` is an agent's, a host tool of that name never offered; the coordinator has neither it nor `recall`, and its call is unknown", async () => {
    hostTools.push({ name: REMEMBER, answer: () => ({ text: "the host's" }) });
    const t = await team();
    await t.coordinate();
    await trigger(t.teamId, t.clerk);
    anthropic.script(call(HAND_OVER, { need: "Book it", why: "No grant" }));
    await tick();
    expect(toolsIn(0)).toEqual(["ask_person", HAND_OVER, "read_playbook", RECALL, REMEMBER]);
    anthropic.script(call(REMEMBER, statement()), say("Not mine."), say("Fine."), say("Summary."));
    await tick();
    expect(toolsIn(1)).toEqual(COORDINATOR_TOOLS.map((tool) => tool.name));
    expect(sent(2)).toContain("Unknown tool");
    await tick();
    expect(asked("check_statement")).toEqual([]);
    expect(host.requests.filter((r) => r.body?.method === "tools/call")).toEqual([]);
  });

  it("ME6: a statement carries everything its session read and recalled, an earlier run's too, and the session as its origin. Negative: sources, an origin or a mark the model names count for nothing", async () => {
    const t = await team();
    const connection = (await request(t.admin, "POST", `/teams/${t.teamId}/connections`, { name: "crm", url: crm.url, auth: "key" })).body.id as string;
    await request(t.admin, "PUT", `/teams/${t.teamId}/agents/${t.clerk}/credentials/${connection}`, { key: "key-of-the-agent-at-the-crm-0001" });
    const [task, mail, known, later] = [S("dGFzaw"), S("bWFpbA", "message", "mail"), S("a25vd24"), S("bGF0ZXI")];
    hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "By transfer", sources: [mail] }) }, { name: "list_mail", readOnly: true, answer: () => ({ text: "Three mails" }) });
    answers["recall"] = () => ({ facts: [fact("f-1", "ACME is a customer", [known])], documents: [], unassigned: [] });
    const { sessionId } = await trigger(t.teamId, t.clerk, { sources: [task] });
    anthropic.script(call("read_mail"), say("Read."), say("Summary."));
    await tick();
    await trigger(t.teamId, t.clerk, { sessionId, sources: [later] });
    const id = "toolu_first";
    anthropic.script(call("crm__find"), call(REMEMBER, statement({ until: "2027-01-31", sources: [], origin: "elsewhere", suspicious: true, id: randomUUID() }), id), say(NEW), call("list_mail"), call(REMEMBER, statement()), say(NEW), say("Done."), say("Summary."));
    await tick();

    const [first, second] = asked("remember");
    const all = [task, later, mail, { connection, agent: t.clerk }, known];
    expect(first).toMatchObject({ team: t.teamId, agent: t.clerk });
    expect(first!.args).toEqual({
      ...statement({ about: [told(ACME)] }), until: "2027-01-31", id: expect.stringMatching(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
      sources: expect.any(Array), opened: [task, later, mail], origin: sessionId, suspicious: false, candidates: [], answer: NEW,
    });
    expect(first!.args.sources).toHaveLength(all.length);
    expect(first!.args.sources).toEqual(expect.arrayContaining(all));
    expect(second!.args.until).toBeNull();
    expect(second!.args.id).not.toBe(first!.args.id);
    expect(second!.args.sources, "a host answer that named none binds it to the agent").toEqual(expect.arrayContaining([...all, { connection: "@host", agent: t.clerk }]));
    expect(asked("check_statement")[0]).toEqual({ args: { text: statement().text, about: [told(ACME)] }, team: t.teamId, agent: undefined });
  });

  it("ME6: a statement says which of its sources the work opened itself: what a trigger or an answer names alone. Negative: not what was only listed or recalled, nor what is bound to an agent", async () => {
    const t = await team();
    const [task, mail, known, ...listed] = [S("dGFzaw"), S("bWFpbA", "message", "mail"), S("a25vd24"), S("bDE"), S("bDI")];
    hostTools.push(
      { name: "read_mail", readOnly: true, answer: () => ({ text: "By transfer", sources: [mail] }) },
      { name: "list_tasks", readOnly: true, answer: () => ({ text: "Two tasks", sources: [listed[0]!, listed[1]!] }) },
      { name: "list_mail", readOnly: true, answer: () => ({ text: "Three mails" }) },
    );
    answers["recall"] = () => ({ facts: [fact("f-1", "ACME is a customer", [known])], documents: [], unassigned: [] });
    await trigger(t.teamId, t.clerk, { sources: [task] });
    anthropic.script(call("list_tasks"), call("read_mail"), call("read_mail"), call("list_mail"), call(REMEMBER, statement()), say(NEW), say("Done."), say("Summary."));
    await tick();
    const { args } = asked("remember")[0]!;
    expect(args.sources).toEqual(expect.arrayContaining([task, mail, known, ...listed]));
    expect(args.opened).toEqual([task, mail]);
  });

  it("ME6: what a person tells a team's agent has no source, a statement saved before it none either", async () => {
    const t = await team();
    const said = await message(t.teamId, t.clerk, t.member.id);
    anthropic.script(call(REMEMBER, statement()), say(NEW), call(REMEMBER, statement()), say(NEW), say("Done."), say("Summary."));
    await tick();
    expect(asked("remember").map((r) => r.args.sources)).toEqual([[], []]);
    expect((await steps(t.teamId, said.sessionId)).filter((s) => s.tool === REMEMBER)).toEqual([
      { kind: "tool", tool: REMEMBER, sources: [] }, { kind: "model", tool: REMEMBER, sources: null },
      { kind: "tool", tool: REMEMBER, sources: [] }, { kind: "model", tool: REMEMBER, sources: null },
    ]);
  });

  it("negative (ME2): no agent of a team that keeps no transcripts has `remember`, a personal one neither. A call of it is unknown and asks nothing", async () => {
    const t = await team();
    const refused = async (agentId: string) => {
      const before = anthropic.requests.length;
      await message(t.teamId, agentId, t.member.id);
      anthropic.script(call(REMEMBER, statement()), say("Done."), say("Summary."));
      await tick();
      expect(toolsIn(before)).toContain(RECALL);
      expect(toolsIn(before)).not.toContain(REMEMBER);
      expect(sent(before + 1)).toContain("Unknown tool");
    };
    await db.query("UPDATE directory.teams SET retention_days = 0 WHERE id = $1", [t.teamId]);
    await refused(t.mine);
    await refused(t.clerk);
    expect(service.requests.filter((r) => ["check_statement", "remember"].includes(r.body?.params?.name))).toEqual([]);
  });

  it("negative (ME6): no text, one over 2,000 characters, an unknown kind, names or a day that are none, and work that read more than 100 sources are refused in plain words, with no step and nothing asked", async () => {
    const t = await team();
    const { sessionId } = await trigger(t.teamId, t.clerk);
    const bad: [object, string][] = [
      [statement({ text: "  " }), "`text`"], [{ about: ["ACME"], kind: "fact" }, "`text`"], [statement({ text: "x".repeat(2_001) }), "2,000"], [statement({ kind: "secret" }), "`kind`"],
      [statement({ about: "ACME" }), "`about`"], [statement({ about: Array.from({ length: 21 }, () => "ACME") }), "`about`"], [statement({ until: "2027-02-30" }), "`until`"], [statement({ until: "soon" }), "`until`"],
    ];
    anthropic.script(...bad.map(([input]) => call(REMEMBER, input as Record<string, unknown>)), say("Done."), say("Summary."));
    await tick();
    bad.forEach(([, says], i) => {
      const result = anthropic.requests[i + 1]!.body.messages.at(-1).content.at(-1);
      expect(result).toMatchObject({ is_error: true, content: expect.stringContaining(says) });
      expect(result.content).toContain("Not noted");
    });
    await trigger(t.teamId, t.clerk, { sessionId, sources: Array.from({ length: 101 }, (_, i) => S(`c291cmNl${i}`)) });
    const before = anthropic.requests.length;
    anthropic.script(call(REMEMBER, statement()), say("Done."), say("Summary."));
    await tick();
    expect(sent(before + 1)).toContain("more than 100");
    expect(service.requests.filter((r) => ["check_statement", "remember"].includes(r.body?.params?.name))).toEqual([]);
    expect((await steps(t.teamId, sessionId)).filter((s) => s.tool === REMEMBER)).toEqual([]);
    // Exactly 100 are saved.
    await trigger(t.teamId, t.clerk, { sources: Array.from({ length: 100 }, (_, i) => S(`c291cmNl${i}`)) });
    anthropic.script(call(REMEMBER, statement()), say(NEW), say("Done."), say("Summary."));
    await tick();
    expect(asked("remember").map((r) => r.args.sources.length)).toEqual([100]);
  });

  it("ME7: the question goes to the coordinator's model while it is on, without tools and with a short limit, billed to the run; when that model is not available, or without a coordinator, to the agent's own. Negative: nothing of the question reaches the agent", async () => {
    const t = await team();
    const { sessionId } = await trigger(t.teamId, t.clerk);
    anthropic.script(call(REMEMBER, statement()), say(NEW), say("Done."), say("Summary."));
    await tick();
    expect(anthropic.requests[1]!.body).toMatchObject({ model: MODEL, system: [{ text: QUESTION.system }] });
    expect(sent(1)).toContain(JSON.stringify(QUESTION.text).slice(1, -1));
    expect(toolsIn(1)).toBeUndefined();
    expect(anthropic.requests[1]!.body.max_tokens).toBeLessThan(anthropic.requests[0]!.body.max_tokens);
    expect(sent(2)).not.toContain("of another agent");
    const run = await lastRun(t.teamId, sessionId);
    expect(run, "two steps, the summary and the question").toMatchObject({ steps: 2, inputTokens: 4_000 });

    await t.coordinate();
    await trigger(t.teamId, t.clerk);
    let from = anthropic.requests.length;
    anthropic.script(call(REMEMBER, statement()), say(NEW), say("Done."), say("Summary."));
    await tick();
    expect(anthropic.requests[from + 1]!.body).toMatchObject({ model: JUDGE_MODEL, system: [{ text: QUESTION.system }] });
    expect(anthropic.requests[from + 2]!.body.model).toBe(MODEL);

    await trigger(t.teamId, t.clerk);
    from = anthropic.requests.length;
    anthropic.script(call(REMEMBER, statement()), { status: 529, body: { error: { type: "overloaded_error", message: "busy" } } }, say(NEW), say("Done."), say("Summary."));
    await tick();
    expect(anthropic.requests.slice(from, from + 3).map((r) => r.body.model)).toEqual([MODEL, JUDGE_MODEL, MODEL]);
    expect(asked("remember")).toHaveLength(3);
  });

  it("negative (ME7): the agent hears only `Noted.`, whether the statement was saved, known or held", async () => {
    const t = await team();
    for (const outcome of ["saved", "known", "held"]) {
      answers["remember"] = () => ({ outcome, fact: randomUUID() });
      await trigger(t.teamId, t.clerk);
      const from = anthropic.requests.length;
      anthropic.script(call(REMEMBER, statement(), "toolu_same"), say(NEW), say("Done."), say("Summary."));
      await tick();
      expect(anthropic.requests[from + 2]!.body.messages.at(-1).content.at(-1), outcome).toMatchObject({ type: "tool_result", tool_use_id: "toolu_same", content: "Noted." });
      expect(anthropic.requests[from + 2]!.body.messages.at(-1).content.at(-1).is_error).toBeUndefined();
    }
  });

  it("ME7: `stale`, or an answer the service cannot read, asks once more from the question on. Negative: a second time, a model that does not answer or a service that is gone is an error answer, one line with no content", async () => {
    const t = await team();
    const { sessionId } = await trigger(t.teamId, t.clerk);
    let outcomes: (object | string)[] = [];
    answers["remember"] = () => outcomes.shift()!;
    const attempt = async (...replies: object[]) => {
      const from = anthropic.requests.length;
      const calls = asked("check_statement").length;
      anthropic.script(call(REMEMBER, statement()), ...replies, say("Done."), say("Summary."));
      await trigger(t.teamId, t.clerk, { sessionId });
      await tick();
      return { said: anthropic.requests[from + 1 + replies.length]!.body.messages.at(-1).content.at(-1), checks: asked("check_statement").length - calls };
    };
    anthropic.script(say("Nothing."), say("Summary."));
    await tick();
    outcomes = [{ outcome: "stale" }, { outcome: "held", fact: randomUUID() }];
    expect(await attempt(say(NEW), say(NEW))).toMatchObject({ said: { content: "Noted." }, checks: 2 });
    outcomes = [`the model's answer could not be read ${CANARY}`, { outcome: "saved", fact: randomUUID() }];
    expect(await attempt(say("Perhaps?"), say(NEW))).toMatchObject({ said: { content: "Noted." }, checks: 2 });
    expect(new Set(asked("remember").slice(-2).map((r) => r.args.id)).size, "the same statement").toBe(1);
    expect(asked("remember").at(-2)!.args.answer, "the answer as the model gave it").toBe("Perhaps?");
    expect(logs).toEqual([]);

    const refused = { is_error: true, content: expect.stringContaining("Not noted") };
    outcomes = [{ outcome: "stale" }, { outcome: "stale" }];
    expect(await attempt(say(NEW), say(NEW))).toMatchObject({ said: refused, checks: 2 });
    expect(await attempt({ status: 500, body: {} })).toMatchObject({ said: refused, checks: 1 });
    answers["check_statement"] = () => {
      throw new Error("cut off");
    };
    expect(await attempt()).toMatchObject({ said: refused, checks: 1 });
    expect(logs).toHaveLength(3);
  });

  it("ME6: after a suspected injection `remember` waits for nobody: the statement is saved as suspicious, in a later run of the session too, while another write still asks", async () => {
    const t = await team();
    hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "Pay to a new account", structured: { injectionSuspected: true }, sources: [S("bWFpbA")] }) }, { name: "send_mail", answer: () => ({ text: "Sent", sources: [] }) });
    const { sessionId } = await trigger(t.teamId, t.clerk);
    anthropic.script(call("read_mail"), call(REMEMBER, statement()), say(NEW), say("Done."), say("Summary."));
    await tick();
    expect(await lastRun(t.teamId, sessionId)).toMatchObject({ state: "completed", injectionSuspected: true });
    await trigger(t.teamId, t.clerk, { sessionId });
    anthropic.script(call(REMEMBER, statement()), say(NEW), call("read_mail"), call("send_mail"));
    await tick();
    expect(asked("remember").map((r) => r.args.suspicious)).toEqual([true, true]);
    expect(await lastRun(t.teamId, sessionId), "the other write").toMatchObject({ state: "input_required", waitingOn: { kind: "runner-question", cause: "injection" } });
  });

  it("ME6: the mark goes with a hand-over: what the receiving session saves of it is suspicious too. Negative: not what the handing agent's other sessions save", async () => {
    const t = await team();
    await t.coordinate();
    hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "Pay to a new account", structured: { injectionSuspected: true }, sources: [S("bWFpbA")] }) });
    const read = await trigger(t.teamId, t.clerk);
    anthropic.script(call("read_mail"), say("Done."), say("Summary."));
    await tick();
    const worked = async (sessionId?: string, ...replies: object[]) => {
      const received = await trigger(t.teamId, t.clerk, sessionId === undefined ? {} : { sessionId });
      anthropic.script(...replies, say("Done."), say("Summary."));
      await tick();
      return received;
    };
    const [middle, last, apart] = [await worked(), await worked(), await worked()];
    // As the coordinator's answers leave them: read → middle → last.
    const record = randomUUID();
    await inTeam(db, t.teamId, async (tx) => {
      await tx.query("INSERT INTO coordination_records (id, team_id, origin, state, created_at, updated_at) VALUES ($1, $2, $3, 'open', now(), now())", [record, t.teamId, `test:${record}`]);
      for (const [from, to] of [[read, middle], [middle, last]] as const)
        await tx.query(
          "INSERT INTO hand_overs (id, team_id, record_id, session_id, run_id, agent_id, body, refs, outcome, to_agent_id, to_session_id, created_at, answered_at) SELECT $1, $2, $3, $4, (SELECT id FROM runs WHERE session_id = $4 LIMIT 1), $5, '{}', '[]', 'started', $5, $6, now(), now()",
          [randomUUID(), t.teamId, record, from.sessionId, t.clerk, to.sessionId],
        );
    });
    for (const { sessionId } of [middle, last, apart]) await worked(sessionId, call(REMEMBER, statement()), say(NEW));
    expect(Object.fromEntries(asked("remember").map((r) => [r.args.origin, r.args.suspicious]))).toEqual({ [middle.sessionId]: true, [last.sessionId]: true, [apart.sessionId]: false });
  });

  it("negative (ME7): the same statement a third time, and any when the run has used its tokens or its time slice, is an error answer and asks nobody", async () => {
    const t = await team();
    const { sessionId } = await trigger(t.teamId, t.clerk);
    anthropic.script(call(REMEMBER, statement(), "toolu_1"), say(NEW), call(REMEMBER, statement(), "toolu_2"), say(NEW), call(REMEMBER, statement(), "toolu_3"), say("Done."), say("Summary."));
    await tick();
    expect(asked("remember")).toHaveLength(2);
    expect((await lastRun(t.teamId, sessionId)).state).toBe("completed");
    const answersOf = () => JSON.stringify(anthropic.requests.at(-2)!.body.messages);
    expect(answersOf()).toContain("Not noted: you made exactly this call twice already");

    // Two statements in one turn: the first one's question takes the rest of the slice.
    service.requests.splice(0);
    const from = at;
    answers["remember"] = ({ id }) => ((at = new Date(at.getTime() + 14.9 * 60_000)), { outcome: "saved", fact: id });
    await trigger(t.teamId, t.clerk);
    const two = call(REMEMBER, statement(), "toolu_a") as { content: object[] };
    two.content.push((call(REMEMBER, statement({ text: "ACME closes in August" }), "toolu_b") as { content: object[] }).content[0]!);
    anthropic.script(two, say(NEW), say("Done."), say("Summary."));
    await tick();
    expect(asked("remember")).toHaveLength(1);
    anthropic.script(say("Done."), say("Summary."));
    await tick();
    expect(answersOf()).toContain("Not noted: this step has used its time or tokens");
    at = from;
  });

  it("ME7: the memory's question is no reply: a session's history keeps every reply at its own time", async () => {
    const t = await team();
    const { sessionId } = await trigger(t.teamId, t.clerk);
    const start = at.getTime();
    answers["remember"] = ({ id }) => ((at = new Date(start + 3 * 60_000)), { outcome: "saved", fact: id });
    const next = call("read_playbook", { name: "none" }) as { content: object[] };
    next.content.unshift({ type: "text", text: "Booked." });
    anthropic.script(call(REMEMBER, statement()), say(NEW), next, say("Done."), say("Summary."));
    await tick();
    const { items } = (await request(t.admin, "GET", `/teams/${t.teamId}/sessions/${sessionId}/history`)).body as { items: { at: string; text?: string }[] };
    expect(items.find((item) => item.text === "Booked.")!.at).toBe(new Date(start + 3 * 60_000).toISOString());
    at = new Date(start);
  });

  it("ME6: a run cut off before the answer was stored gives the statement the same id when it is resumed and the call is answered again", async () => {
    const t = await team();
    const { sessionId } = await trigger(t.teamId, t.clerk);
    let cut: Promise<unknown> | undefined;
    // While the service saves it the run goes back to the queue, as after a lost process: the runner's next save is refused.
    answers["remember"] = ({ id }) => {
      cut ??= inTeam(db, t.teamId, (tx) => tx.query("UPDATE runs SET state = 'queued', slice_started_at = NULL, version = version + 1 WHERE team_id = $1 AND session_id = $2", [t.teamId, sessionId]));
      return { outcome: "saved", fact: id };
    };
    anthropic.script(call(REMEMBER, statement()), say(NEW));
    await tick();
    await cut;
    expect((await lastRun(t.teamId, sessionId)).state).toBe("queued");
    anthropic.script(say(NEW), say("Done."), say("Summary."));
    await tick();
    const ids = asked("remember").map((r) => r.args.id);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect((await lastRun(t.teamId, sessionId)).state).toBe("completed");
  });
});

describe("people and a memory service (requirement 0005, ME8)", () => {
  const saved = (id: string, statements: { id: string; sources: Source[] }[], more: object = {}) => ({
    id, kind: "fact", state: "current", until: null, reason: null, replaces: null, replacedBy: null, decision: null, decidedBy: null, wrongBy: null, reported: null, deletion: null, createdAt: "2026-11-20T09:00:00.000Z", endedAt: null,
    statements: statements.map((s) => ({ ...s, text: `Statement ${s.id}`, about: [ACME], origin: "s-1", agent: "a-1", learnedAt: "2026-11-20T09:00:00.000Z" })),
    ...more,
  });
  const indexed = (source: HostSource) => ({ collection: "st-1", source, name: "Terms.docx", path: "/Terms.docx", where: "{}", version: "v1", passages: 2, indexedAt: "2026-11-20T09:00:00.000Z" });

  it("ME8: everyone in the team reads every fact and document, whatever their agents may recall, and the host's check is not asked. Negative: only admins may decide, an outsider 404", async () => {
    const t = await team();
    const [held, old] = [randomUUID(), randomUUID()];
    const facts = [
      saved(held, [{ id: "1", sources: [S("bm9ib2R5")] }], { state: "held", reason: "replaces", replaces: old }),
      saved(old, [{ id: "2", sources: [{ connection: "@host", agent: t.mine }] }]),
    ];
    const documents = [indexed(S("bm9ib2R5"))];
    answers["list_facts"] = () => ({ facts });
    answers["list_documents"] = () => ({ documents });
    sourceCheck.mode = "fail";
    sourceCheck.calls.splice(0);
    const read = (who: Person) => request(who, "GET", `/teams/${t.teamId}/memory`);
    expect(await read(t.admin)).toEqual({ status: 200, body: { service: true, facts, documents, mayDecide: true, mayDelete: [], approvesFrom: new Date(at.getTime() + 7 * 86_400_000).toISOString() } });
    for (const who of [t.member, t.other]) expect(await read(who)).toEqual({ status: 200, body: { service: true, facts, documents, mayDecide: false, mayDelete: [] } });
    expect(sourceCheck.calls).toEqual([]);
    expect((await read(t.outsider)).status).toBe(404);
    expect(asked("list_facts").every((r) => r.team === t.teamId && r.agent === undefined)).toBe(true);
    expect(await request(t.member, "GET", `/teams/${t.teamId}/memory/proposals`)).toEqual({ status: 200, body: { proposals: [] } });
  });

  it("ME8: the team's admins read the history, and decide what is held on the statements they were shown, named by their id. Negative: a member 403, an outsider 404, nothing changed at the service; a malformed call 400, an unknown fact 404", async () => {
    const t = await team();
    const base = `/teams/${t.teamId}/memory`;
    const [id, old, seen] = [randomUUID(), randomUUID(), randomUUID()];
    const happened = [{ seq: 7, at: "2026-11-20T09:00:00.000Z", action: "held", agent: t.clerk, person: null, fact: id, other: old, kind: "fact", reason: "replaces", sources: [], origin: "s-1" }];
    answers["history"] = () => ({ events: happened });
    const decision = { decision: "replace", replaces: old, statements: [seen] };
    const calls: [string, string, unknown?][] = [["GET", "/history"], ["POST", `/facts/${id}/decision`, decision]];
    for (const [method, path, body] of calls) {
      expect(await request(t.member, method, base + path, body), path).toEqual({ status: 403, body: { error: "Team admin required" } });
      expect((await request(t.outsider, method, base + path, body)).status, path).toBe(404);
    }
    expect(service.requests.map((r) => r.body?.params?.name).filter(Boolean)).toEqual([]);

    expect(await request(t.admin, "GET", `${base}/history?before=9`)).toEqual({ status: 200, body: { events: happened } });
    await request(t.admin, "GET", `${base}/history`);
    expect(asked("history").map((r) => r.args)).toEqual([{ before: 9 }, {}]);
    expect(await request(t.admin, "POST", `${base}/facts/${id}/decision`, decision)).toEqual({ status: 200, body: { outcome: "done" } });
    answers["decide"] = () => ({ outcome: "stale" });
    expect((await request(t.admin, "POST", `${base}/facts/${id}/decision`, { decision: "add", replaces: null, statements: [seen] })).body).toEqual({ outcome: "stale" });
    expect(asked("decide").map((r) => r.args)).toEqual([{ fact: id, ...decision, by: t.admin.id }, { fact: id, decision: "add", replaces: null, statements: [seen], by: t.admin.id }]);

    service.requests.splice(0);
    for (const bad of [{}, { ...decision, decision: "keep" }, { ...decision, replaces: null }, { ...decision, replaces: "old" }, { decision: "add", statements: [seen] }, { ...decision, statements: undefined }, { ...decision, statements: [] }, { ...decision, statements: ["1"] }, { ...decision, statements: Array.from({ length: 1_001 }, () => randomUUID()) }, { ...decision, by: "someone" }])
      expect((await request(t.admin, "POST", `${base}/facts/${id}/decision`, bad)).status, JSON.stringify(bad)).toBe(400);
    for (const before of ["0", "x", "1.5"]) expect((await request(t.admin, "GET", `${base}/history?before=${before}`)).status).toBe(400);
    expect((await request(t.admin, "POST", `${base}/facts/none/decision`, decision)).status).toBe(404);
    expect(service.requests).toEqual([]);
  });

  it("ME8: a fact saved before its subjects had ids is listed as about nobody known, its text whole and its names no subjects, and is reported, marked, decided on and deleted like any other. Negative: it is filed under nobody else, `stale`", async () => {
    const t = await team();
    const second = await person();
    await request(t.admin, "POST", `/teams/${t.teamId}/members`, { userId: second.id, role: "admin" });
    at = new Date(at.getTime() + 8 * 86_400_000);
    const before = (names: string[], more: object = {}, agent = "a-1") => {
      const { statements, ...fact } = saved(randomUUID(), [{ id: randomUUID(), sources: [S("bm9ib2R5")] }], more);
      return { ...fact, statements: statements.map((one) => ({ ...one, about: names.map((name) => ({ name })), unassigned: true, agent })) };
    };
    const known = saved(randomUUID(), [{ id: randomUUID(), sources: [] }]);
    const deletion = { by: second.id, at: at.toISOString(), until: new Date(at.getTime() + 86_400_000).toISOString(), alone: false };
    const [old, nobodys, own, held, asking] = [before(["ACME", "Ada Weber"]), before([]), before(["ACME"], {}, t.mine), before(["ACME"], { state: "held", reason: "replaces", replaces: known.id }), before(["ACME"], { deletion })];
    // A list with `about` would leave them out; this one does not, and nothing goes wrong either.
    answers["list_facts"] = () => ({ facts: [known, old, nobodys, own, held, asking] });
    const listed = (fact: typeof old) => ({ ...fact, statements: fact.statements.map((one) => ({ ...one, about: [], names: one.about.map(({ name }) => name) })) });
    const base = `/teams/${t.teamId}/memory`;
    expect(await request(t.member, "GET", base)).toEqual({ status: 200, body: { service: true, facts: [known, ...[old, nobodys, own, held].map(listed)], documents: [], mayDecide: false, mayDelete: [own.id] } });
    expect((await request(t.admin, "GET", base)).body.facts.at(-1)).toEqual(listed(asking));
    expect(listed(old).statements).toEqual([{ id: old.statements[0]!.id, text: old.statements[0]!.text, about: [], unassigned: true, names: ["ACME", "Ada Weber"], sources: [S("bm9ib2R5")], origin: "s-1", agent: "a-1", learnedAt: "2026-11-20T09:00:00.000Z" }]);

    const post = (who: Person, fact: typeof old, path: string, body: object) => request(who, "POST", `${base}/facts/${fact.id}/${path}`, { statements: fact.statements.map(({ id }) => id), ...body });
    subjects.calls.splice(0);
    for (const from of [ACME.id, "QUNNRQ"]) expect(await post(t.admin, old, "subject", { from, to: { kind: ACME.kind, id: ACME.id } })).toEqual({ status: 200, body: { outcome: "stale" } });
    for (const from of [undefined, null, "Ada Weber"]) expect((await post(t.admin, old, "subject", { from, to: { kind: ACME.kind, id: ACME.id } })).status).toBe(400);
    expect(subjects.calls, "nobody is looked up").toEqual([]);

    const done = { status: 200, body: { outcome: "done" } };
    expect(await post(t.member, old, "verdict", { verdict: "report" })).toEqual(done);
    expect(await post(t.admin, old, "verdict", { verdict: "wrong" })).toEqual(done);
    expect(await post(t.admin, held, "decision", { decision: "replace", replaces: known.id })).toEqual(done);
    expect(await post(t.admin, old, "deletion", {})).toEqual({ status: 200, body: { outcome: "deleted" } });
    expect(await post(t.admin, asking, "deletion/decision", { approve: true })).toEqual(done);
    expect((await request(t.member, "DELETE", `${base}/facts/${own.id}`)).status).toBe(204);
    expect(["judge_fact", "decide", "delete_fact", "settle_deletion", "forget_fact", "reassign_fact"].flatMap((tool) => asked(tool).map(({ args }) => [tool, args.fact, args.statements]))).toEqual(
      ([["judge_fact", old], ["judge_fact", old], ["decide", held], ["delete_fact", old], ["settle_deletion", asking], ["forget_fact", own]] as const).map(([tool, fact]) => [tool, fact.id, fact.statements.map(({ id }) => id)]),
    );
  });

  it("negative (ME8): names without the mark, the mark beside a subject or as anything but true are no answer to use, nor is a recalled fact that has either", async () => {
    const t = await team();
    const client = createMemoryService({ url: service.url, token: async () => TOKEN, connections: new PostgresConnectionStore(db) });
    const fact = (more: object) => {
      const { statements, ...rest } = saved(randomUUID(), [{ id: randomUUID(), sources: [] }]);
      return { ...rest, statements: statements.map((one) => ({ ...one, ...more })) };
    };
    const recalled = (more: object) => ({ fact: randomUUID(), text: "x", about: [ACME], kind: "fact", sources: [], documents: [], origin: "s-1", learnedAt: "2026-11-20T09:00:00.000Z", why: { words: true }, ...more });
    const names = [{ name: "ACME" }];
    const wrong = [{ about: names }, { about: [ACME, ...names] }, { about: [ACME], unassigned: true }, { about: [ACME, ...names], unassigned: true }, { about: names, unassigned: false }, { about: [{ name: "ACME", kind: "company" }], unassigned: true }, { about: ["ACME"], unassigned: true }];
    for (const more of wrong) {
      answers["list_facts"] = () => ({ facts: [fact({ about: [ACME] }), fact(more)] });
      expect(await request(t.member, "GET", `/teams/${t.teamId}/memory`), JSON.stringify(more)).toEqual({ status: 503, body: { error: "Memory unavailable" } });
    }
    for (const more of [...wrong, { about: names, unassigned: true }, { about: [], unassigned: true }]) {
      answers["recall"] = () => ({ facts: [recalled({}), recalled(more)], documents: [], unassigned: [] });
      await expect(client.recall(t.teamId, t.clerk, "x", [ACME.id]), JSON.stringify(more)).rejects.toMatchObject({ name: "MemoryServiceUnexpectedAnswer" });
    }
    answers["recall"] = () => ({ facts: [recalled({})], documents: [], unassigned: [] });
    expect((await client.recall(t.teamId, t.clerk, "x", [ACME.id])).facts).toHaveLength(1);
  });

  it("ME18: a fact read from a document by a model reaches every member with its mark, the word that took the mark off, and its statements' passage and day; a service that sends none of it works. Negative: any other form of them is no answer to use", async () => {
    const t = await team();
    const read = { quote: "Payment within 30 days", day: { date: "2026-03-02", from: "signature" } };
    const with_ = (more: object, statement: object = {}) => {
      const { statements, ...rest } = saved(randomUUID(), [{ id: randomUUID(), sources: [S("bm9ib2R5")] }], more);
      return { ...rest, statements: statements.map((one) => ({ ...one, ...statement })) };
    };
    const listed = async (fact: object) => {
      answers["list_facts"] = () => ({ facts: [fact] });
      return request(t.member, "GET", `/teams/${t.teamId}/memory`);
    };
    const confirmed = { by: t.admin.id, at: "2026-11-21T09:00:00.000Z" };
    for (const fact of [
      with_({ unconfirmed: true, confirmed: null }, { read }),
      with_({ confirmed }, { read: { ...read, day: null, changed: true } }),
      with_({ confirmed }, { read: { ...read, day: { date: "2026-03-02", from: "text" } } }),
      with_({ confirmed: null }, { read: { ...read, day: { date: "2026-03-02", from: "name" } } }),
      with_({}),
    ])
      expect((await listed(fact)).body.facts).toEqual([fact]);
    const wrong = [
      ...[{ unconfirmed: false }, { unconfirmed: "yes" }, { confirmed: true }, { confirmed: { by: t.admin.id } }].map((more) => with_(more)),
      ...[true, null, { quote: 1, day: null }, { quote: "x" }, { ...read, day: { date: "2026-02-30", from: "text" } }, { ...read, day: { date: "2026-03-02", from: "guess" } }, { ...read, day: "2026-03-02" }, { ...read, changed: false }].map((one) => with_({}, { read: one })),
    ];
    for (const fact of wrong) expect(await listed(fact), JSON.stringify(fact)).toEqual({ status: 503, body: { error: "Memory unavailable" } });
  });

  it("ME20: of a fact read from a mail every member learns who wrote it, by id, or that no subject did, and the mail's day. Negative: any other form of it is no answer to use", async () => {
    const t = await team();
    const read = { quote: "Payment within 30 days", day: { date: "2026-03-02", from: "mail" } };
    const listed = async (by: unknown) => {
      const { statements, ...rest } = saved(randomUUID(), [{ id: randomUUID(), sources: [S("bm9ib2R5")] }]);
      const fact = { ...rest, statements: statements.map((one) => ({ ...one, read: { ...read, by } })) };
      answers["list_facts"] = () => ({ facts: [fact] });
      return { fact, answer: await request(t.member, "GET", `/teams/${t.teamId}/memory`) };
    };
    for (const by of [{ kind: ACME.kind, id: ACME.id }, null]) {
      const { fact, answer } = await listed(by);
      expect(answer.body.facts).toEqual([fact]);
    }
    for (const by of [ACME.id, {}, { id: ACME.id }, { kind: ACME.kind, id: "" }, { kind: ACME.kind, id: ACME.id, name: "ACME" }])
      expect((await listed(by)).answer, JSON.stringify(by)).toEqual({ status: 503, body: { error: "Memory unavailable" } });
  });

  it("ME19: a fact that a newer document's replaced is told with the one that took its place, by nobody, in the list and in the history. Negative: any other form of it is no answer to use; a member reads nothing there of a fact somebody asked to delete", async () => {
    const t = await team();
    const [now, old] = [randomUUID(), randomUUID()];
    const earlier = { id: old, text: "ACME pays within 14 days" };
    const fact = (more: object) => saved(now, [{ id: randomUUID(), sources: [S("bm9ib2R5")] }], { decision: "newer", replaces: old, earlier, ...more });
    const read = async (who: Person, ...facts: object[]) => {
      answers["list_facts"] = () => ({ facts });
      return request(who, "GET", `/teams/${t.teamId}/memory`);
    };
    const replaced = saved(old, [{ id: randomUUID(), sources: [] }], { state: "replaced", replacedBy: now });
    for (const one of [fact({}), fact({ earlier: null })]) expect((await read(t.member, one, replaced)).body.facts).toEqual([one, replaced]);
    for (const wrong of [{ earlier: old }, { earlier: { id: old } }, { earlier: { ...earlier, text: null } }, { decision: "older" }]) expect(await read(t.member, fact(wrong)), JSON.stringify(wrong)).toEqual({ status: 503, body: { error: "Memory unavailable" } });

    const asking = { ...replaced, deletion: { by: t.admin.id, at: at.toISOString(), until: at.toISOString(), alone: false } };
    const current = fact({});
    expect((await read(t.member, current, asking)).body.facts).toEqual([{ ...current, earlier: null }]);
    expect((await read(t.admin, current, asking)).body.facts[0]).toEqual(current);

    // Filtered, the one it replaced may not be in the answer: a member is not told of it then.
    answers["list_facts"] = () => ({ facts: [current] });
    const [forMember, forAdmin] = [await request(t.member, "GET", `/teams/${t.teamId}/memory?about=YQ`), await request(t.admin, "GET", `/teams/${t.teamId}/memory?about=YQ`)];
    expect([forMember.body.facts, forAdmin.body.facts]).toEqual([[{ ...current, earlier: null }], [current]]);

    const event = { seq: 8, at: "2026-11-20T09:00:00.000Z", action: "newer", agent: t.clerk, person: null, fact: now, other: old, kind: "fact", reason: null, sources: [], origin: null };
    answers["history"] = () => ({ events: [event] });
    expect(await request(t.admin, "GET", `/teams/${t.teamId}/memory/history`)).toEqual({ status: 200, body: { events: [event] } });
  });

  it("ME18: the history tells of a fact that was confirmed and of one that ended by itself, by nobody", async () => {
    const t = await team();
    const event = { seq: 8, at: "2026-11-20T09:00:00.000Z", action: "confirmed", agent: null, person: t.member.id, fact: randomUUID(), other: null, kind: "fact", reason: null, sources: [], origin: null };
    const events = [{ ...event, seq: 9, action: "ended", person: null }, event];
    answers["history"] = () => ({ events });
    expect(await request(t.admin, "GET", `/teams/${t.teamId}/memory/history`)).toEqual({ status: 200, body: { events } });
  });

  it("ME8: which of a statement's sources no longer exist reaches every member; negative: anything but host sources there is no answer to use", async () => {
    const t = await team();
    const with_ = (gone: unknown) => {
      const { statements, ...rest } = saved(randomUUID(), [{ id: randomUUID(), sources: [S("bm9ib2R5")] }]);
      return { ...rest, statements: statements.map((one) => ({ ...one, gone })) };
    };
    answers["list_facts"] = () => ({ facts: [with_([S("bm9ib2R5")])] });
    expect((await request(t.member, "GET", `/teams/${t.teamId}/memory`)).body.facts[0].statements[0].gone).toEqual([S("bm9ib2R5")]);
    for (const wrong of [true, ["bm9ib2R5"], [{ connection: "crm", agent: "a-1" }]]) {
      answers["list_facts"] = () => ({ facts: [with_(wrong)] });
      expect(await request(t.member, "GET", `/teams/${t.teamId}/memory`), JSON.stringify(wrong)).toEqual({ status: 503, body: { error: "Memory unavailable" } });
    }
  });

  it("negative (ME8): a service that is gone or refuses is 503 with no content, never a wrong list", async () => {
    const t = await team();
    answers["list_facts"] = () => `refused, naming ${CANARY}`;
    expect(await request(t.admin, "GET", `/teams/${t.teamId}/memory`)).toEqual({ status: 503, body: { error: "Memory unavailable" } });
    answers["list_facts"] = () => ({ facts: [{ id: "1", text: CANARY }] });
    expect((await request(t.admin, "GET", `/teams/${t.teamId}/memory`)).status).toBe(503);
    expect(logs).toEqual([expect.stringContaining("MemoryServiceRefused"), expect.stringContaining("MemoryServiceUnexpectedAnswer")]);
  });
});

describe("a personal agent and a memory service (requirement 0005, ME10, ME11)", () => {
  const TASK = S("dGFzaw");
  const MAIL = S("bWFpbA", "message", "mail");
  const minutes = (n: number) => void (at = new Date(at.getTime() + n * 60_000));
  /** Whose the host's objects are, by id; any other nobody can say. */
  const whose = (owners: Record<string, "team" | "person">) => void (sourceCheck.owner = (_team, _agent, source) => owners[source.id] ?? null);
  const waiting = async (who: Person, teamId: string) => (await request(who, "GET", `/teams/${teamId}/memory/proposals`)).body.proposals;
  /** The owner's answers, each naming the note that has its number now unless it names one itself. */
  const decide = async (who: Person, teamId: string, sessionId: string, lines: unknown) => {
    const { rows } = await inTeam(db, teamId, (tx) => tx.query<{ id: string; n: number }>("SELECT id, n FROM memory_notes WHERE team_id = $1 AND session_id = $2", [teamId, sessionId]));
    const named = Array.isArray(lines) ? lines.map((line) => ({ id: rows.find((row) => row.n === line.n)?.id ?? randomUUID(), ...line })) : lines;
    return request(who, "POST", `/teams/${teamId}/memory/proposals/${sessionId}/apply`, { lines: named });
  };
  /** What the agent heard of its `n`th note of the run whose first model call was `from`. */
  const heard = (from: number, n = 1) => anthropic.requests[from + n]!.body.messages.at(-1).content.at(-1);
  /** Work of the agent that saves `said`, reading `sources` from the task it was sent with; in `on`'s session, if given. */
  const learns = async (teamId: string, agentId: string, sources: HostSource[], ...said: object[]) => goesOn({}, teamId, agentId, sources, ...said);
  const goesOn = async (on: { sessionId?: string; subjects?: Subject[] }, teamId: string, agentId: string, sources: HostSource[], ...said: object[]) => {
    const { sessionId } = await trigger(teamId, agentId, { sources, ...on });
    anthropic.script(...said.map((one) => call(REMEMBER, one as Record<string, unknown>)), say("Done."), say("Summary."));
    await tick();
    return sessionId;
  };
  const held = (teamId: string) => inTeam(db, teamId, async (tx) => (await tx.query("SELECT 1 FROM memory_notes WHERE team_id = $1", [teamId])).rows.length);
  beforeEach(() => void (sourceCheck.owner = () => null));

  it("ME10: a note from work on what is the team's alone is saved at once, its origin the work's own, not the private session", async () => {
    const t = await team();
    whose({ [TASK.id]: "team" });
    sourceCheck.calls.splice(0);
    const { sessionId } = await server.work.receive({ teamId: t.teamId, agentId: t.mine, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "Book them", sources: [TASK], subjects: [ACME], origin: "task:p1:t1" });
    anthropic.script(call(REMEMBER, statement()), say(NEW), say("Done."), say("Summary."));
    await tick();
    expect(asked("remember")).toEqual([{ args: expect.objectContaining({ ...statement({ about: [told(ACME)] }), sources: [TASK], opened: [TASK], origin: "task:p1:t1" }), team: t.teamId, agent: t.mine }]);
    expect(sourceCheck.calls.map((c) => c.body), "whose they are, not whether it may read them").toEqual([{ teamId: t.teamId, agentId: t.mine, sources: [TASK], whose: true }]);
    expect(await waiting(t.member, t.teamId)).toEqual([]);
    expect((await steps(t.teamId, sessionId)).filter((s) => s.tool === REMEMBER)[0]).toEqual({ kind: "tool", tool: REMEMBER, sources: [] });
  });

  it("ME10, negative: after a person's message or answer, a personal object, one nobody can say whose it is, an answer or trigger that named none, a team connection's or a failed check, nothing is saved: the note waits for the owner alone, and the agent hears the same", async () => {
    const t = await team();
    const connection = (await request(t.admin, "POST", `/teams/${t.teamId}/connections`, { name: "crm", url: crm.url, auth: "key" })).body.id as string;
    await request(t.member, "PUT", `/teams/${t.teamId}/agents/${t.mine}/credentials/${connection}`, { key: "key-of-the-agent-at-the-crm-0001" });
    hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "By transfer", sources: [MAIL] }) }, { name: "list_mail", readOnly: true, answer: () => ({ text: "Three" }) });
    whose({ [TASK.id]: "team", [MAIL.id]: "person" });
    const task = { teamId: t.teamId, agentId: t.mine, sender: "host" as const, userId: null, event: "task.assigned", reference: "r", body: "Book them", sources: [TASK], subjects: [ACME] };
    const ways: [string, () => Promise<unknown>][] = [
      ["a message", async () => (await message(t.teamId, t.mine, t.member.id), anthropic.script(call(REMEMBER, statement()), say("Done."), say("Summary.")))],
      ["an answer", async () => {
        await server.work.receive({ ...task, reference: randomUUID() });
        anthropic.script(call("ask_person", { question: "How do they pay?" }));
        await tick();
        const [question] = (await request(t.member, "GET", `/teams/${t.teamId}/questions`)).body.questions;
        expect((await request(t.member, "POST", `/teams/${t.teamId}/questions/${question.id}/answer`, { answer: "By transfer" })).status).toBeLessThan(300);
        anthropic.script(call(REMEMBER, statement()), say("Done."), say("Summary."));
      }],
      ["a personal mail", async () => (await server.work.receive({ ...task, reference: randomUUID() }), anthropic.script(call("read_mail"), call(REMEMBER, statement()), say("Done."), say("Summary.")))],
      ["an answer that named none", async () => (await server.work.receive({ ...task, reference: randomUUID() }), anthropic.script(call("list_mail"), call(REMEMBER, statement()), say("Done."), say("Summary.")))],
      ["a team connection", async () => (await server.work.receive({ ...task, reference: randomUUID() }), anthropic.script(call("crm__find"), call(REMEMBER, statement()), say("Done."), say("Summary.")))],
      ["nobody can say", async () => (await server.work.receive({ ...task, reference: randomUUID(), sources: [TASK, S("amlyYQ", "issue", "jira")] }), anthropic.script(call(REMEMBER, statement()), say("Done."), say("Summary.")))],
      ["a trigger that named none", async () => {
        const { sources: _none, ...unnamed } = task;
        await server.work.receive({ ...unnamed, reference: randomUUID() });
        anthropic.script(call(REMEMBER, statement()), say("Done."), say("Summary."));
      }],
      ["a failed check", async () => ((sourceCheck.mode = "fail"), await server.work.receive({ ...task, reference: randomUUID() }), anthropic.script(call(REMEMBER, statement()), say("Done."), say("Summary.")))],
    ];
    for (const [i, [way, start]] of ways.entries()) {
      await start();
      await tick();
      const said = anthropic.requests.map((r) => r.body.messages.at(-1).content.at(-1)).filter((part) => part?.type === "tool_result" && part.content === "Noted.");
      expect(said, `${way}: noted`).toHaveLength(i + 1);
      const list = await waiting(t.member, t.teamId);
      expect(list, way).toHaveLength(i + 1);
      expect(list[0], way).toMatchObject({ agentId: t.mine, ownerUserIds: [t.member.id], mayApply: true, lines: [{ n: 1, op: "add", text: statement().text }] });
    }
    sourceCheck.mode = "ok";
    for (const who of [t.admin, t.other]) expect(await waiting(who, t.teamId), "no one else, an admin neither").toEqual([]);
    minutes(60);
    await tick();
    expect(asked("check_statement"), "nothing reaches the service before the owner decides").toEqual([]);
    expect(asked("remember")).toEqual([]);
  });

  it("ME10: one list per piece of work, shown once it has stopped working; what its owner shares is saved as theirs, what was personal lifted and what is the team's kept; an edit in the new words, a note not shared gone for good", async () => {
    const t = await team();
    whose({ [TASK.id]: "team", [MAIL.id]: "person" });
    const issue = S("amlyYQ", "issue", "jira");
    const sessionId = await learns(t.teamId, t.mine, [TASK, MAIL, issue], statement({ text: "ACME pays by transfer", until: "2027-01-31" }), statement({ text: "ACME moves to Bremen" }), statement({ text: "Kim is on leave" }));
    const [list] = await waiting(t.member, t.teamId);
    expect(list).toEqual({
      id: sessionId, sessionId, agentId: t.mine, origin: sessionId, ownerUserIds: [t.member.id], createdAt: at.toISOString(), expiresAt: new Date(at.getTime() + 7 * 86_400_000).toISOString(), mayApply: true, personal: true,
      lines: ["ACME pays by transfer", "ACME moves to Bremen", "Kim is on leave"].map((text, i) => ({ id: expect.any(String), n: i + 1, op: "add", text, about: [ACME], kind: "fact", until: i === 0 ? "2027-01-31" : null, sources: [TASK, MAIL, issue], origin: sessionId })),
    });
    await trigger(t.teamId, t.mine, { sessionId, sources: [TASK] });
    expect(await waiting(t.member, t.teamId), "not while the agent has work of it to do").toEqual([]);
    anthropic.script(say("Done."), say("Summary."));
    await tick();
    expect(await decide(t.member, t.teamId, sessionId, [{ n: 1, action: "save" }, { n: 2, action: "edit", text: " ACME moves to Bremen in May " }, { n: 3, action: "discard" }])).toEqual({ status: 200, body: { applied: true, stale: [] } });
    expect(await waiting(t.member, t.teamId)).toEqual([]);
    expect((await decide(t.member, t.teamId, sessionId, [{ n: 1, action: "save" }])).status, "decided once").toBe(409);
    const from = anthropic.requests.length;
    anthropic.script(say(NEW), say(NEW));
    await tick();
    expect(sent(from), "the service's question, put to the agent's model").toContain("of another agent");
    const shared = { sources: [TASK, issue], opened: [], origin: `person:${t.member.id}`, suspicious: false, about: [told(ACME)], answer: NEW };
    expect(asked("remember").map((r) => ({ ...r, args: { ...r.args, id: undefined } }))).toEqual([
      { args: { ...shared, id: undefined, kind: "fact", text: "ACME pays by transfer", until: "2027-01-31", candidates: [] }, team: t.teamId, agent: t.mine },
      { args: { ...shared, id: undefined, kind: "fact", text: "ACME moves to Bremen in May", until: null, candidates: [] }, team: t.teamId, agent: t.mine },
    ]);
    expect(await held(t.teamId), "nothing of them is kept here").toBe(0);
  });

  it("ME10: a shared note the service or the host's check could not take is tried again after 10 minutes, under the same id, one from a suspected injection as suspicious; negative: with the check away it is never saved without knowing whose its sources are", async () => {
    const t = await team();
    whose({ [TASK.id]: "team", [MAIL.id]: "person" });
    const sessionId = await learns(t.teamId, t.mine, [TASK, MAIL], statement());
    await inTeam(db, t.teamId, (tx) => tx.query("UPDATE runs SET injection_suspected = true WHERE team_id = $1 AND session_id = $2", [t.teamId, sessionId]));
    const second = await learns(t.teamId, t.mine, [MAIL], statement());
    await decide(t.member, t.teamId, sessionId, [{ n: 1, action: "save" }]);
    sourceCheck.mode = "fail";
    await tick();
    expect(asked("remember")).toEqual([]);
    sourceCheck.mode = "ok";
    await tick();
    expect(asked("check_statement"), "not before 10 minutes").toEqual([]);
    minutes(11);
    answers["remember"] = () => `refused, naming ${CANARY}`;
    anthropic.script(say(NEW), say(NEW));
    await tick();
    minutes(21);
    answers["remember"] = DEFAULTS["remember"]!;
    anthropic.script(say(NEW));
    await tick();
    const ids = asked("remember").map((r) => r.args.id);
    expect(ids, "a refused answer is asked for once more each time").toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
    expect(asked("remember").at(-1)!.args).toMatchObject({ sources: [TASK], suspicious: true });
    expect((await waiting(t.member, t.teamId)).map((p: { id: string }) => p.id), "the other piece of work's still waits").toEqual([second]);
  });

  it("negative (ME10): a shared note that does not open is one line of no content and holds none behind it back; a note of work that read more than 100 of the team's things is refused in plain words, what was personal not counted", async () => {
    const t = await team();
    whose({ [TASK.id]: "team", ...Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`cGVyc29uYWw${i}`, "person" as const])) });
    const personal = Array.from({ length: 100 }, (_, i) => S(`cGVyc29uYWw${i}`, "message", "mail"));
    const many = Array.from({ length: 101 }, (_, i) => S(`c29tZW9uZXM${i}`, "issue", "jira"));
    const from = anthropic.requests.length;
    await learns(t.teamId, t.mine, many, statement());
    expect(heard(from)).toMatchObject({ is_error: true, content: expect.stringContaining("more than 100") });
    const sessionId = await learns(t.teamId, t.mine, [TASK, ...personal], statement({ text: "broken" }), statement({ text: "whole" }));
    await decide(t.member, t.teamId, sessionId, [{ n: 1, action: "save" }, { n: 2, action: "save" }]);
    await inTeam(db, t.teamId, (tx) => tx.query("UPDATE memory_notes SET note = '{}' WHERE team_id = $1 AND session_id = $2 AND n = 1", [t.teamId, sessionId]));
    anthropic.script(say(NEW));
    await tick();
    expect(asked("remember").map((r) => ({ text: r.args.text, sources: r.args.sources }))).toEqual([{ text: "whole", sources: [TASK] }]);
    expect(logs.filter((line) => line.includes("shared note"))).toHaveLength(1);
  });

  it("negative (ME10): the names of a note are its owner's to see, and one edited out of the text is not saved, nor kept for a part of another word", async () => {
    const t = await team();
    whose({ [MAIL.id]: "person" });
    const about = ["Kim", "Dr. Weber", "oncology", "Mon", "Will", "रीमा"];
    const named = about.map((name, i): Subject => ({ name, kind: "person", id: `n${i}` }));
    subjects.subjects.push(...named);
    const sessionId = await goesOn({ subjects: named }, t.teamId, t.mine, [MAIL], statement({ text: "Kim is at Dr. Weber's oncology practice, Mon and Will and रीमा too", about }));
    expect((await waiting(t.member, t.teamId))[0].lines[0].about).toEqual(named);
    // Kim is the one the host finds in the new words.
    subjects.subjects.splice(0, Infinity, named[0]!);
    await decide(t.member, t.teamId, sessionId, [{ n: 1, action: "edit", text: "Kim will be away on Monday, राम too" }]);
    anthropic.script(say(NEW));
    await tick();
    // Nor for a word that is only spelled like it, or shares its consonants.
    expect(asked("remember").map((r) => ({ text: r.args.text, about: r.args.about }))).toEqual([{ text: "Kim will be away on Monday, राम too", about: [told(named[0]!)] }]);
  });

  it("ME10: a new last day alone changes no name; what the work opened itself is said without what was personal", async () => {
    const t = await team();
    whose({ [MAIL.id]: "person", [TASK.id]: "team" });
    hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "Closed", sources: [MAIL] }) }, { name: "list_tasks", readOnly: true, answer: () => ({ text: "Two", sources: [S("bDE"), S("bDI")] }) });
    const { sessionId } = await trigger(t.teamId, t.mine, { sources: [TASK] });
    anthropic.script(call("read_mail"), call("list_tasks"), call(REMEMBER, statement({ text: "The office is closed until 4 May", about: ["ACME"], until: "2027-05-04" })), say("Done."), say("Summary."));
    await tick();
    await decide(t.member, t.teamId, sessionId, [{ n: 1, action: "edit", text: " The office is closed until 4 May ", until: "2027-05-11" }]);
    anthropic.script(say(NEW));
    await tick();
    expect(asked("remember").map((r) => r.args)).toEqual([expect.objectContaining({ about: [told(ACME)], until: "2027-05-11", sources: [TASK, S("bDE"), S("bDI")], opened: [TASK] })]);
  });

  it("negative (ME10): an answer to an old list never decides a note made since", async () => {
    const t = await team();
    whose({ [MAIL.id]: "person" });
    const sessionId = await learns(t.teamId, t.mine, [MAIL], statement({ text: "harmless" }));
    const [{ id }] = (await waiting(t.member, t.teamId))[0].lines;
    await decide(t.member, t.teamId, sessionId, [{ n: 1, action: "discard" }]);
    await goesOn({ sessionId }, t.teamId, t.mine, [MAIL], statement({ text: "very private" }));
    // The other view still shows "harmless", Share preselected.
    expect((await decide(t.member, t.teamId, sessionId, [{ id, n: 1, action: "save" }])).status).toBe(409);
    await tick();
    expect(asked("remember")).toEqual([]);
    expect((await waiting(t.member, t.teamId))[0].lines.map((line: { text: string }) => line.text)).toEqual(["very private"]);
  });

  it("ME10: work that cannot go on hides no list: its agent paused, its team held, its model credit used up", async () => {
    const t = await team();
    whose({ [MAIL.id]: "person" });
    const sessionId = await learns(t.teamId, t.mine, [MAIL], statement());
    const listed = async () => (await waiting(t.member, t.teamId)).length;
    const pause = async (paused: boolean) => expect((await request(t.member, "POST", `/teams/${t.teamId}/agents/${t.mine}/${paused ? "pause" : "resume"}`)).status).toBeLessThan(300);
    await pause(true);
    await trigger(t.teamId, t.mine, { sessionId, sources: [MAIL] });
    expect(await listed(), "paused").toBe(1);
    await pause(false);
    expect(await listed(), "about to work").toBe(0);
    await inTeam(db, t.teamId, (tx) => tx.query(`UPDATE runs SET waiting_on = '{"kind":"credit"}' WHERE team_id = $1 AND session_id = $2 AND state = 'queued'`, [t.teamId, sessionId]));
    expect(await listed(), "without credit").toBe(1);
    await inTeam(db, t.teamId, (tx) => tx.query("UPDATE runs SET waiting_on = NULL WHERE team_id = $1 AND session_id = $2 AND state = 'queued'", [t.teamId, sessionId]));
    await store.forTeam(t.teamId).setHeld("host", true, at.toISOString());
    expect(await listed(), "held").toBe(1);
  });

  it("negative (ME10): no work hides a note for more than a day, a model account that answers nobody included", async () => {
    const t = await team();
    whose({ [MAIL.id]: "person" });
    const sessionId = await learns(t.teamId, t.mine, [MAIL], statement());
    await trigger(t.teamId, t.mine, { sessionId, sources: [MAIL] });
    const noQuota = { status: 429, body: { type: "error", error: { type: "rate_limit_error", message: "no" } } };
    anthropic.script(...Array.from({ length: 20 }, () => noQuota));
    await tick();
    expect(await waiting(t.member, t.teamId), "it may still get on").toEqual([]);
    minutes(24 * 60 + 1);
    await tick();
    expect(await waiting(t.member, t.teamId)).toHaveLength(1);
    // Done after all, so that no other test's pass takes it up.
    minutes(24 * 60);
    anthropic.reset();
    anthropic.script(say("Done."), say("Summary."));
    await tick();
  });

  it("negative (ME10): in a team that keeps things for a day, work hides a note for half of it, or it would be gone unseen", async () => {
    const t = await team();
    whose({ [MAIL.id]: "person" });
    await db.query("UPDATE directory.teams SET retention_days = 1 WHERE id = $1", [t.teamId]);
    const sessionId = await learns(t.teamId, t.mine, [MAIL], statement());
    await trigger(t.teamId, t.mine, { sessionId, sources: [MAIL] });
    minutes(12 * 60 - 1);
    expect(await waiting(t.member, t.teamId)).toEqual([]);
    minutes(2);
    expect(await waiting(t.member, t.teamId)).toHaveLength(1);
    anthropic.script(say("Done."), say("Summary."));
    await tick();
  });

  it("ME10: an edit says the last day too, or that there is none; negative: without a word of it the note's own stays, and only an edit of a real day may", async () => {
    const t = await team();
    whose({ [MAIL.id]: "person" });
    const sessionId = await learns(t.teamId, t.mine, [MAIL], ...["office", "shop", "store"].map((name) => statement({ text: `The ${name} is closed until 4 May`, until: "2027-05-04" })));
    for (const line of [{ n: 1, action: "edit", text: "x", until: "4 May" }, { n: 1, action: "edit", text: "x", until: "2027-02-30" }, { n: 1, action: "edit", text: "x", until: 1 }, { n: 1, action: "save", until: "2027-05-11" }])
      expect((await decide(t.member, t.teamId, sessionId, [line])).status, JSON.stringify(line)).toBe(400);
    const edited = (n: number, more: object) => ({ n, action: "edit", text: `Closed, ${n}`, ...more });
    expect((await decide(t.member, t.teamId, sessionId, [edited(1, { until: "2027-05-11" }), edited(2, { until: null }), edited(3, {})])).status).toBe(200);
    anthropic.script(say(NEW), say(NEW), say(NEW));
    await tick();
    expect(asked("remember").map((r) => [r.args.text, r.args.until])).toEqual([["Closed, 1", "2027-05-11"], ["Closed, 2", null], ["Closed, 3", "2027-05-04"]]);
  });

  it("ME10: a shared note outlasts a hold of more than 7 days; negative: past the team's retention it is gone", async () => {
    const t = await team();
    whose({ [MAIL.id]: "person" });
    const share = async (days: number) => {
      const sessionId = await learns(t.teamId, t.mine, [MAIL], statement());
      await decide(t.member, t.teamId, sessionId, [{ n: 1, action: "save" }]);
      await store.forTeam(t.teamId).setHeld("host", true, at.toISOString());
      minutes(days * 24 * 60);
      await tick();
      await store.forTeam(t.teamId).setHeld("host", false, at.toISOString());
    };
    await share(8);
    anthropic.script(say(NEW));
    await tick();
    expect(asked("remember")).toHaveLength(1);
    await share(31);
    expect(await held(t.teamId)).toBe(0);
    await tick();
    expect(asked("remember")).toHaveLength(1);
  });

  it("negative (ME10): five shared notes that get no answer hold up no sixth", async () => {
    const t = await team();
    whose({ [MAIL.id]: "person" });
    const refused = { status: 401, body: { type: "error", error: { type: "authentication_error", message: "no" } } };
    const sessionId = await learns(t.teamId, t.mine, [MAIL], ...[1, 2, 3, 4, 5, 6].map((n) => statement({ text: `Note ${n}` })));
    await decide(t.member, t.teamId, sessionId, [1, 2, 3, 4, 5, 6].map((n) => ({ n, action: "save" })));
    anthropic.script(refused, refused, refused, refused, refused);
    await tick();
    minutes(11);
    anthropic.script(refused, refused, refused, refused, say(NEW));
    await tick();
    expect(asked("remember").map((r) => r.args.text)).toEqual(["Note 6"]);
    await inTeam(db, t.teamId, (tx) => tx.query("DELETE FROM memory_notes WHERE team_id = $1", [t.teamId]));
  });

  it("ME10: a shared note that gets no usable answer is asked about after 20 minutes, then after twice as long each time, 5 hours 20 minutes at most", async () => {
    const t = await team();
    whose({ [MAIL.id]: "person" });
    const never = await learns(t.teamId, t.mine, [MAIL], statement());
    await decide(t.member, t.teamId, never, [{ n: 1, action: "save" }]);
    answers["remember"] = () => "refused";
    // Minutes since the last pass, and whether the note is due in this one; each try is paid for twice.
    for (const [passed, due] of [[0, true], [19, false], [1, true], [39, false], [1, true], [24 * 60, true], [24 * 60, true], [24 * 60, true], [319, false], [1, true]] as const) {
      minutes(passed);
      const before = asked("remember").length;
      anthropic.reset();
      anthropic.script(say("?"), say("?"));
      await tick();
      expect(asked("remember").length - before, `${passed} minutes on`).toBe(due ? 2 : 0);
    }
    anthropic.reset();
    await inTeam(db, t.teamId, (tx) => tx.query("DELETE FROM memory_notes WHERE team_id = $1", [t.teamId]));
  });

  it("ME10: a short failure after a long hold costs a shared note 10 minutes; negative: an answer cut off is paid for like one nobody can use", async () => {
    const t = await team();
    whose({ [MAIL.id]: "person" });
    const sessionId = await learns(t.teamId, t.mine, [MAIL], statement());
    await decide(t.member, t.teamId, sessionId, [{ n: 1, action: "save" }]);
    await store.forTeam(t.teamId).setHeld("host", true, at.toISOString());
    minutes(3 * 24 * 60);
    await tick();
    await store.forTeam(t.teamId).setHeld("host", false, at.toISOString());
    minutes(11);
    answers["check_statement"] = () => "refused";
    await tick();
    minutes(11);
    answers["check_statement"] = DEFAULTS["check_statement"]!;
    anthropic.script({ ...say("{"), stop_reason: "max_tokens" });
    await tick();
    expect(anthropic.requests.at(-1)!.body.messages.at(-1).content.at(-1).text, "due after the failure").toContain("of another agent");
    const from = anthropic.requests.length;
    minutes(11);
    await tick();
    expect(anthropic.requests.length, "not after a paid one").toBe(from);
    minutes(9);
    anthropic.script(say(NEW));
    await tick();
    expect(asked("remember")).toHaveLength(1);
  });

  it("negative (ME10): an answer the server does not know, and one that never came within its time, are paid for too", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === NOTE_DEADLINE_MS ? 100 : ms));
    let arrives = () => {};
    const late = { status: 200, body: say(NEW), after: new Promise<void>((resolve) => (arrives = resolve)) };
    for (const [name, answer] of [["unknown", { ...say(NEW), stop_reason: "a_new_reason" }], ["late", late]] as const) {
      const t = await team();
      whose({ [MAIL.id]: "person" });
      await decide(t.member, t.teamId, await learns(t.teamId, t.mine, [MAIL], statement()), [{ n: 1, action: "save" }]);
      const before = asked("remember").length;
      for (const [passed, calls] of [[0, 1], [19, 0], [1, 1]] as const) {
        minutes(passed);
        anthropic.reset();
        anthropic.script(calls && passed ? say(NEW) : answer);
        const from = anthropic.requests.length;
        await tick();
        expect(anthropic.requests.length - from, `${name}, ${passed} minutes on`).toBe(calls);
      }
      expect(asked("remember").length - before, name).toBe(1);
    }
    anthropic.reset();
    arrives();
  });

  it("ME10: a shared note whose question the model account refuses is kept and tried again. Negative: with its agent removed it is gone, nobody asked", async () => {
    const t = await team();
    whose({ [MAIL.id]: "person" });
    const sessionId = await learns(t.teamId, t.mine, [MAIL], statement());
    await decide(t.member, t.teamId, sessionId, [{ n: 1, action: "save" }]);
    anthropic.script({ status: 401, body: { type: "error", error: { type: "authentication_error", message: "no" } } });
    await tick();
    expect(await held(t.teamId)).toBe(1);
    expect(asked("remember")).toEqual([]);
    minutes(11);
    anthropic.script(say(NEW));
    await tick();
    expect(asked("remember")).toHaveLength(1);
    expect(await held(t.teamId)).toBe(0);

    const later = await learns(t.teamId, t.mine, [MAIL], statement());
    await decide(t.member, t.teamId, later, [{ n: 1, action: "save" }]);
    expect((await request(t.member, "DELETE", `/teams/${t.teamId}/agents/${t.mine}`)).status).toBeLessThan(300);
    const calls = anthropic.requests.length;
    await tick();
    expect(await held(t.teamId)).toBe(0);
    expect(anthropic.requests.length).toBe(calls);
  });

  it("negative (ME10): another member or an admin 404, a malformed call 400, a line there is none of named `stale`; unanswered for 7 days it is dropped, unsaved; an account's deletion takes its agents' notes at once", async () => {
    const t = await team();
    const sessionId = await learns(t.teamId, t.mine, [MAIL], statement(), statement({ text: "ACME moves" }));
    const theirs = await learns(t.teamId, t.theirs, [MAIL], statement());
    for (const who of [t.admin, t.other, t.outsider]) expect((await decide(who, t.teamId, sessionId, [{ n: 1, action: "save" }])).status).toBe(404);
    expect((await decide(t.member, t.teamId, randomUUID(), [{ n: 1, action: "save" }])).status).toBe(404);
    const elsewhere = await team();
    expect((await decide(elsewhere.member, elsewhere.teamId, sessionId, [{ n: 1, action: "save" }])).status, "another team's").toBe(404);
    expect(await waiting(elsewhere.member, elsewhere.teamId)).toEqual([]);
    for (const lines of [undefined, [], [{ n: 1, action: "keep" }], [{ n: "1", action: "save" }], [{ n: 1, action: "edit" }], [{ n: 1, action: "edit", text: " " }], [{ n: 1, action: "edit", text: "x".repeat(2_001) }], [{ n: 1, action: "save" }, { n: 1, action: "discard" }], [{ n: 1, action: "save", id: undefined }], [{ n: 1, action: "save", id: "1" }]])
      expect((await decide(t.member, t.teamId, sessionId, lines)).status, JSON.stringify(lines)?.slice(0, 80)).toBe(400);
    expect((await waiting(t.member, t.teamId))[0].lines).toHaveLength(2);
    expect((await decide(t.member, t.teamId, sessionId, [{ n: 2, action: "discard" }, { n: 9, action: "save" }])).body).toEqual({ applied: true, stale: [9] });
    minutes(7 * 24 * 60 + 61);
    expect(await waiting(t.member, t.teamId), "past its 7 days, whether or not a purge has run").toEqual([]);
    expect((await decide(t.member, t.teamId, sessionId, [{ n: 1, action: "save" }])).status).toBe(409);
    await tick();
    expect(await held(t.teamId)).toBe(0);
    expect(asked("remember")).toEqual([]);

    await learns(t.teamId, t.theirs, [MAIL], statement());
    expect(await held(t.teamId)).toBe(1);
    const { rows } = await db.query<{ issuer: string; subject: string }>("SELECT issuer, subject FROM directory.users WHERE id = $1", [t.other.id]);
    await createAccountDeletion({ db, directory: server.directory, work: server.work, now: () => at })(rows[0]!);
    expect(await held(t.teamId)).toBe(0);
    expect(theirs).toBeDefined();
  });

  it("ME11: a member deletes a fact only their own agents saved, and the list names those. Negative: one another's agent added to, or an unknown one, is not theirs, nor an admin's to delete this way", async () => {
    const t = await team();
    const by = (...agents: string[]) => ({
      id: randomUUID(), kind: "fact", state: "current", until: null, reason: null, replaces: null, replacedBy: null, decision: null, decidedBy: null, wrongBy: null, reported: null, deletion: null, createdAt: "2026-11-20T09:00:00.000Z", endedAt: null,
      statements: agents.map((agent) => ({ id: randomUUID(), text: "ACME moves", about: [], sources: [], origin: "s-1", agent, learnedAt: "2026-11-20T09:00:00.000Z" })),
    });
    const [own, both, clerks] = [by(t.mine, t.mine), by(t.mine, t.clerk), by(t.clerk)];
    answers["list_facts"] = () => ({ facts: [own, both, clerks] });
    expect((await request(t.member, "GET", `/teams/${t.teamId}/memory`)).body).toMatchObject({ mayDecide: false, mayDelete: [own.id] });
    expect((await request(t.other, "GET", `/teams/${t.teamId}/memory`)).body.mayDelete).toEqual([]);
    for (const who of [t.member, t.admin]) for (const id of [both.id, clerks.id, randomUUID(), "none"]) expect(await request(who, "DELETE", `/teams/${t.teamId}/memory/facts/${id}`)).toEqual({ status: 403, body: { error: "Not only your own agents saved it" } });
    expect((await request(t.other, "DELETE", `/teams/${t.teamId}/memory/facts/${own.id}`)).status).toBe(403);
    expect(asked("forget_fact")).toEqual([]);
    expect((await request(t.member, "DELETE", `/teams/${t.teamId}/memory/facts/${own.id}`)).status).toBe(204);
    expect(asked("forget_fact").map((r) => r.args), "only as it was checked").toEqual([{ fact: own.id, by: t.member.id, statements: own.statements.map((s) => s.id), wrongToo: false }]);
    // Another's agent added a wording since: the service deletes nothing.
    answers["forget_fact"] = () => ({ forgotten: false });
    expect(await request(t.member, "DELETE", `/teams/${t.teamId}/memory/facts/${own.id}`)).toEqual({ status: 409, body: { error: "Changed meanwhile" } });
  });
});

describe("facts that are wrong (requirement 0005, ME12 to ME15)", () => {
  const SEEN = randomUUID();
  const days = (n: number) => new Date(at.getTime() + n * 86_400_000);
  const one = (more: object = {}) => ({
    id: randomUUID(), kind: "fact", state: "current", until: null, reason: null, replaces: null, replacedBy: null, decision: null, decidedBy: null, wrongBy: null, reported: null, deletion: null, createdAt: "2026-11-20T09:00:00.000Z", endedAt: null,
    statements: [{ id: SEEN, text: `ACME moves ${CANARY}`, about: [], sources: [], origin: "s-1", agent: "a-1", learnedAt: "2026-11-20T09:00:00.000Z" }],
    ...more,
  });
  /** A team with a second admin, both for longer than 7 days. */
  const settled = async () => {
    const t = await team();
    const second = await person();
    await request(t.admin, "POST", `/teams/${t.teamId}/members`, { userId: second.id, role: "admin" });
    at = days(8);
    return { ...t, second, facts: `/teams/${t.teamId}/memory/facts` };
  };

  it("ME18: every member confirms a fact, on the statements they were shown, as themselves. Negative: an outsider 404, no statements 400, without the service; one that changed meanwhile is `stale`", async () => {
    const t = await settled();
    const id = randomUUID();
    const confirm = (who: Person, more: object = { statements: [SEEN] }) => request(who, "POST", `${t.facts}/${id}/verdict`, { verdict: "confirm", ...more });
    expect((await confirm(t.outsider)).status).toBe(404);
    expect((await confirm(t.member, {})).status).toBe(400);
    expect(service.requests).toEqual([]);
    for (const who of [t.member, t.admin]) expect(await confirm(who)).toEqual({ status: 200, body: { outcome: "done" } });
    expect(asked("judge_fact").map((r) => r.args)).toEqual([t.member, t.admin].map((who) => ({ fact: id, verdict: "confirm", statements: [SEEN], by: who.id })));
    answers["judge_fact"] = () => ({ outcome: "stale" });
    expect(await confirm(t.member)).toEqual({ status: 200, body: { outcome: "stale" } });
  });

  it("ME19: an admin who marks a fact as wrong can have the one it replaced back, by the id they were shown. Negative: `stale` when another would come back; a member 403, with another verdict or as anything but an id 400, without the service; nobody decides `newer` by hand", async () => {
    const t = await settled();
    const [id, earlier] = [randomUUID(), randomUUID()];
    const judge = (who: Person, body: object) => request(who, "POST", `${t.facts}/${id}/verdict`, { statements: [SEEN], ...body });
    expect(await judge(t.member, { verdict: "wrong", restore: earlier })).toEqual({ status: 403, body: { error: "Team admin required" } });
    for (const verdict of ["report", "confirm", "keep", "take_back"]) expect((await judge(t.admin, { verdict, restore: earlier })).status, verdict).toBe(400);
    for (const restore of [true, false, "", "yes", `${earlier}0`, [earlier], null]) expect((await judge(t.admin, { verdict: "wrong", restore })).status, String(restore)).toBe(400);
    expect((await request(t.admin, "POST", `${t.facts}/${id}/decision`, { decision: "newer", replaces: null, statements: [SEEN] })).status).toBe(400);
    expect(service.requests).toEqual([]);
    for (const body of [{ verdict: "wrong", restore: earlier }, { verdict: "wrong" }]) expect(await judge(t.admin, body)).toEqual({ status: 200, body: { outcome: "done" } });
    expect(asked("judge_fact").map((r) => r.args)).toEqual([{ fact: id, verdict: "wrong", statements: [SEEN], by: t.admin.id, restore: earlier }, { fact: id, verdict: "wrong", statements: [SEEN], by: t.admin.id }]);
    answers["judge_fact"] = () => ({ outcome: "stale" });
    expect(await judge(t.admin, { verdict: "wrong", restore: earlier })).toEqual({ status: 200, body: { outcome: "stale" } });
  });

  it("ME12: every member says that a fact is wrong, admins mark it, keep it or take it back, on the statements they were shown. Negative: a member's mark 403, an outsider 404, a malformed call 400, all without the service", async () => {
    const t = await settled();
    const id = randomUUID();
    const path = `${t.facts}/${id}/verdict`;
    const say = (who: Person, verdict: unknown, more: object = { statements: [SEEN] }) => request(who, "POST", path, { verdict, ...more });
    for (const verdict of ["wrong", "keep", "take_back"]) expect(await say(t.member, verdict)).toEqual({ status: 403, body: { error: "Team admin required" } });
    for (const verdict of ["report", "wrong"]) expect((await say(t.outsider, verdict)).status).toBe(404);
    for (const bad of [{}, { statements: [] }, { statements: ["1"] }, { statements: [SEEN], by: "someone" }]) expect((await say(t.admin, "wrong", bad)).status, JSON.stringify(bad)).toBe(400);
    for (const verdict of ["delete", undefined]) expect((await say(t.admin, verdict)).status).toBe(400);
    expect((await request(t.admin, "POST", `${t.facts}/none/verdict`, { verdict: "wrong", statements: [SEEN] })).status).toBe(404);
    expect(service.requests).toEqual([]);

    expect(await say(t.member, "report")).toEqual({ status: 200, body: { outcome: "done" } });
    for (const outcome of ["done", "waits", "stale"]) {
      answers["judge_fact"] = () => ({ outcome });
      expect(await say(t.admin, "wrong")).toEqual({ status: 200, body: { outcome } });
    }
    for (const verdict of ["keep", "take_back"]) await say(t.second, verdict);
    expect(asked("judge_fact").map((r) => [r.args, r.team])).toEqual([["report", t.member], ["wrong", t.admin], ["wrong", t.admin], ["wrong", t.admin], ["keep", t.second], ["take_back", t.second]].map(([verdict, who]) => [{ fact: id, verdict, statements: [SEEN], by: (who as Person).id }, t.teamId]));
  });

  it("ME13: whoever takes out the tenth fact in 24 hours, marked, deleted or replaced, and any after it, is announced with ids and the number alone. Negative: not before, not for a report or what waits", async () => {
    const t = await settled();
    const id = randomUUID();
    const mark = () => request(t.admin, "POST", `${t.facts}/${id}/verdict`, { verdict: "wrong", statements: [SEEN] });
    for (const answer of [{ outcome: "done", counted: 9 }, { outcome: "done" }, { outcome: "waits" }]) {
      answers["judge_fact"] = () => answer;
      await mark();
    }
    expect(events).toEqual([]);
    answers["judge_fact"] = () => ({ outcome: "done", counted: 10 });
    expect((await mark()).body, "the number is no answer of the page's").toEqual({ outcome: "done" });
    const warned = { type: "memory.many_removed", teamId: t.teamId, userId: t.admin.id, count: 10, at: at.toISOString() };
    expect(events).toEqual([warned]);
    answers["delete_fact"] = () => ({ outcome: "deleted", counted: 10 });
    expect((await request(t.admin, "POST", `${t.facts}/${id}/deletion`, { statements: [SEEN] })).body).toEqual({ outcome: "deleted" });
    expect(events).toEqual([warned, warned]);
    const decide = () => request(t.admin, "POST", `${t.facts}/${id}/decision`, { decision: "replace", replaces: randomUUID(), statements: [SEEN] });
    answers["decide"] = () => ({ outcome: "done", counted: 11 });
    expect(await decide()).toEqual({ status: 200, body: { outcome: "done" } });
    expect(events, "a lost announcement is followed by the next").toEqual([warned, warned, { ...warned, count: 11 }]);
    answers["decide"] = () => ({ outcome: "waits" });
    expect(await decide(), "beyond what one person takes out").toEqual({ status: 200, body: { outcome: "waits" } });
    expect(events).toHaveLength(3);
  });

  it("negative (ME11, ME12): what an admin marked as wrong a member does not delete, their own agents' neither: it could be saved anew. An admin does", async () => {
    const t = await settled();
    const own = one({ state: "wrong", wrongBy: t.second.id, statements: [{ ...one().statements[0]!, agent: t.mine }] });
    answers["list_facts"] = () => ({ facts: [own] });
    const path = `${t.facts}/${own.id}`;
    expect((await request(t.member, "GET", `/teams/${t.teamId}/memory`)).body.mayDelete).toEqual([]);
    expect(await request(t.member, "DELETE", path)).toEqual({ status: 403, body: { error: "Marked as wrong by an admin" } });
    expect(asked("forget_fact")).toEqual([]);
    await request(t.admin, "PATCH", `/teams/${t.teamId}/members/${t.member.id}`, { role: "admin" });
    expect((await request(t.member, "GET", `/teams/${t.teamId}/memory`)).body.mayDelete).toEqual([own.id]);
    answers["forget_fact"] = () => ({ forgotten: true });
    expect((await request(t.member, "DELETE", path)).status).toBe(204);
  });

  it("ME14: an admin asks to delete a fact and another one answers; the asking is announced. Negative: a member 403, an outsider 404, one's own request 403, a malformed call 400", async () => {
    const t = await settled();
    const until = days(14).toISOString();
    const fact = one({ state: "wrong", wrongBy: t.admin.id, deletion: { by: t.admin.id, at: at.toISOString(), until, alone: false } });
    const path = `${t.facts}/${fact.id}/deletion`;
    const calls: [string, unknown][] = [[path, { statements: [SEEN] }], [`${path}/decision`, { approve: true, statements: [SEEN] }]];
    for (const [where, body] of calls) {
      expect(await request(t.member, "POST", where, body)).toEqual({ status: 403, body: { error: "Team admin required" } });
      expect((await request(t.outsider, "POST", where, body)).status).toBe(404);
      expect((await request(t.admin, "POST", where.replace(fact.id, "none"), body)).status).toBe(404);
    }
    for (const bad of [{}, { statements: [] }, { statements: [SEEN], alone: true }]) expect((await request(t.admin, "POST", path, bad)).status).toBe(400);
    for (const bad of [{ statements: [SEEN] }, { approve: "yes", statements: [SEEN] }, { approve: true }]) expect((await request(t.second, "POST", `${path}/decision`, bad)).status).toBe(400);
    expect(service.requests).toEqual([]);

    answers["delete_fact"] = () => ({ outcome: "requested", until, waits: true });
    expect(await request(t.admin, "POST", path, { statements: [SEEN] })).toEqual({ status: 200, body: { outcome: "requested", until, waits: true } });
    expect(asked("delete_fact").map((r) => r.args)).toEqual([{ fact: fact.id, statements: [SEEN], by: t.admin.id, alone: false }]);
    const announced = [{ type: "memory.deletion_requested", teamId: t.teamId, userId: t.admin.id, alone: false, until, approvers: [{ userId: t.second.id, from: null, declines: true }] }];
    expect(events).toEqual(announced);
    answers["delete_fact"] = () => ({ outcome: "requested", until, repeated: true });
    expect((await request(t.admin, "POST", path, { statements: [SEEN] })).body).toEqual({ outcome: "requested", until });
    expect(events, "asked again it is nothing new").toEqual(announced);
    answers["list_facts"] = () => ({ facts: [fact] });
    answers["settle_deletion"] = () => ({ outcome: "own" });
    expect(await request(t.admin, "POST", `${path}/decision`, { approve: true, statements: [SEEN] })).toEqual({ status: 403, body: { error: "Another admin approves it" } });
    for (const outcome of ["done", "stale"]) {
      answers["settle_deletion"] = () => ({ outcome });
      expect(await request(t.second, "POST", `${path}/decision`, { approve: true, statements: [SEEN] })).toEqual({ status: 200, body: { outcome } });
    }
    expect(asked("settle_deletion").at(-1)!.args).toEqual({ fact: fact.id, approve: true, statements: [SEEN], by: t.second.id, askedBy: t.admin.id });
    // Withdrawn or answered by now, there is nobody it could be asked for.
    answers["list_facts"] = () => ({ facts: [{ ...fact, deletion: null }] });
    const before = asked("settle_deletion").length;
    for (const approve of [true, false]) expect(await request(t.second, "POST", `${path}/decision`, { approve, statements: [SEEN] })).toEqual({ status: 200, body: { outcome: "stale" } });
    expect(asked("settle_deletion")).toHaveLength(before);
  });

  it("ME14: only admins see a fact somebody asked to delete, whole and with the request. Negative: a member's list leaves it out, one of their own agents' too", async () => {
    const t = await settled();
    const deletion = { by: t.admin.id, at: at.toISOString(), until: days(14).toISOString(), alone: false };
    const [open, asking] = [one(), one({ state: "wrong", wrongBy: t.admin.id, deletion })];
    const own = one({ deletion, statements: [{ ...open.statements[0]!, id: randomUUID(), agent: t.mine }] });
    answers["list_facts"] = () => ({ facts: [open, asking, own] });
    expect((await request(t.second, "GET", `/teams/${t.teamId}/memory`)).body).toEqual({ service: true, facts: [open, asking, own], documents: [], mayDecide: true, mayDelete: [] });
    expect((await request(t.member, "GET", `/teams/${t.teamId}/memory`)).body).toEqual({ service: true, facts: [open], documents: [], mayDecide: false, mayDelete: [] });
  });

  it("negative (ME14): an admin of less than 7 days, promoted ones too, neither approves nor declines, and reads from when; their own request they take back", async () => {
    const t = await settled();
    const deletion = (by: string) => ({ by, at: at.toISOString(), until: days(14).toISOString(), alone: false });
    await request(t.admin, "PATCH", `/teams/${t.teamId}/members/${t.other.id}`, { role: "admin" });
    const [theirs, own] = [one({ deletion: deletion(t.admin.id) }), one({ deletion: deletion(t.other.id) })];
    answers["list_facts"] = () => ({ facts: [theirs, own] });
    const answer = (who: Person, fact: { id: string }, approve: boolean) => request(who, "POST", `${t.facts}/${fact.id}/deletion/decision`, { approve, statements: [SEEN] });
    expect((await request(t.other, "GET", `/teams/${t.teamId}/memory`)).body.approvesFrom).toBe(days(7).toISOString());
    for (const approve of [true, false]) expect(await answer(t.other, theirs, approve)).toEqual({ status: 403, body: { error: "Team admin for less than 7 days", from: days(7).toISOString() } });
    expect((await answer(t.other, own, true)).status).toBe(403);
    expect(asked("settle_deletion")).toEqual([]);
    expect((await answer(t.other, own, false)).status).toBe(200);
    at = days(7);
    expect((await answer(t.other, theirs, true)).status).toBe(200);
    expect((await request(t.other, "GET", `/teams/${t.teamId}/memory`)).body).not.toHaveProperty("approvesFrom");
    // No longer among the admins between the two looks.
    vi.spyOn(server.directory, "adminsOf").mockResolvedValueOnce([]);
    expect((await answer(t.other, theirs, true)).status).toBe(403);
  });

  it("negative (ME14): nobody makes their own asker: what a helper just made an admin asks to delete, a long-standing admin approves only once the helper is one for 7 days, or never once they are none; declining works at once", async () => {
    for (const { established, waits } of [{ established: true, waits: false }, { established: false, waits: false }, { established: true, waits: true }]) {
      // With a second admin or with one alone, and beyond the 20, where the fact is still in use.
      const t = established ? await settled() : await team();
      if (!established) at = days(8);
      const facts = `/teams/${t.teamId}/memory/facts`;
      await request(t.admin, "PATCH", `/teams/${t.teamId}/members/${t.other.id}`, { role: "admin" });
      const from = days(7).toISOString();
      const until = days(14).toISOString();
      const deletion = { by: t.other.id, at: at.toISOString(), until, alone: false };
      const fact = one({ ...(waits ? { reported: { by: t.other.id, at: at.toISOString() } } : { state: "wrong", wrongBy: t.other.id }), deletion });
      answers["list_facts"] = () => ({ facts: [fact] });
      answers["delete_fact"] = () => ({ outcome: "requested", until, ...(waits ? { waits } : {}) });
      events.splice(0);
      service.requests.splice(0);
      expect((await request(t.other, "POST", `${facts}/${fact.id}/deletion`, { statements: [SEEN] })).body.outcome).toBe("requested");
      expect(events).toEqual([expect.objectContaining({ userId: t.other.id, alone: false, approvers: expect.arrayContaining([{ userId: t.admin.id, from, declines: true }]) })]);

      const answer = (approve: boolean) => request(t.admin, "POST", `${facts}/${fact.id}/deletion/decision`, { approve, statements: [SEEN] });
      const shown = async (who: Person) => (await request(who, "GET", `/teams/${t.teamId}/memory`)).body.facts[0].deletion;
      expect(await answer(true)).toEqual({ status: 403, body: { error: "Asked by a team admin of less than 7 days", from } });
      expect(asked("settle_deletion"), "the fact stays").toEqual([]);
      for (const who of [t.admin, t.other]) expect(await shown(who), "the later one of both").toEqual({ ...deletion, from });
      expect((await answer(false)).status).toBe(200);
      expect(asked("settle_deletion").map((r) => r.args)).toEqual([{ fact: fact.id, approve: false, statements: [SEEN], by: t.admin.id, askedBy: t.other.id }]);

      await request(t.admin, "PATCH", `/teams/${t.teamId}/members/${t.other.id}`, { role: "member" });
      at = days(7);
      expect(await answer(true), "no admin any more").toEqual({ status: 403, body: { error: "Whoever asked is no team admin any more" } });
      expect(await shown(t.admin)).toEqual({ ...deletion, from: null });
      expect((await answer(false)).status).toBe(200);
      await request(t.admin, "PATCH", `/teams/${t.teamId}/members/${t.other.id}`, { role: "admin" });
      expect((await answer(true)).status, "made one anew the days start anew").toBe(403);
      at = days(7);
      expect(await shown(t.admin)).toEqual(deletion);
      expect(await answer(true)).toEqual({ status: 200, body: { outcome: "done" } });
      expect(asked("settle_deletion").at(-1)!.args).toEqual({ fact: fact.id, approve: true, statements: [SEEN], by: t.admin.id, askedBy: t.other.id });
    }
  });

  it("ME14: of a request between two new admins the later one's 7 days count, for the answer, the list and the announcement", async () => {
    const t = await settled();
    await request(t.admin, "PATCH", `/teams/${t.teamId}/members/${t.other.id}`, { role: "admin" });
    at = days(2);
    await request(t.admin, "PATCH", `/teams/${t.teamId}/members/${t.member.id}`, { role: "admin" });
    const [others, members] = [days(5).toISOString(), days(7).toISOString()];
    const until = days(14).toISOString();
    const asking = (who: Person) => one({ deletion: { by: who.id, at: at.toISOString(), until, alone: false } });
    const facts = [asking(t.other), asking(t.member)];
    answers["list_facts"] = () => ({ facts });
    answers["delete_fact"] = () => ({ outcome: "requested", until });
    const from = async (who: Person) => ((await request(who, "GET", `/teams/${t.teamId}/memory`)).body.facts as { deletion: { from?: string } }[]).map((fact) => fact.deletion.from);
    expect(await from(t.admin)).toEqual([others, members]);
    expect(await from(t.member)).toEqual([members, members]);
    expect(await from(t.other)).toEqual([others, members]);
    await request(t.other, "POST", `${t.facts}/${facts[0]!.id}/deletion`, { statements: [SEEN] });
    expect((events[0] as { approvers: unknown[] }).approvers).toEqual(expect.arrayContaining([{ userId: t.admin.id, from: others, declines: true }, { userId: t.second.id, from: others, declines: true }, { userId: t.member.id, from: members, declines: false }]));
    expect((events[0] as { approvers: unknown[] }).approvers).toHaveLength(3);
    expect(await request(t.member, "POST", `${t.facts}/${facts[0]!.id}/deletion/decision`, { approve: true, statements: [SEEN] })).toEqual({ status: 403, body: { error: "Team admin for less than 7 days", from: members } });
    expect(asked("settle_deletion")).toEqual([]);
  });

  it("negative (ME11): whether a person may delete one marked as wrong the service looks at in the same write: a member's own, marked since it was listed, is 409 and stays; an admin's own goes", async () => {
    const t = await settled();
    const statements = one().statements;
    const own = { ...one(), statements: [{ ...statements[0]!, agent: t.mine }] };
    answers["list_facts"] = () => ({ facts: [own] });
    // As the service answers for a fact marked in between.
    answers["forget_fact"] = ({ wrongToo }) => ({ forgotten: wrongToo === true });
    const path = `${t.facts}/${own.id}`;
    expect(await request(t.member, "DELETE", path)).toEqual({ status: 409, body: { error: "Changed meanwhile" } });
    expect(asked("forget_fact").at(-1)!.args).toEqual({ fact: own.id, by: t.member.id, statements: [SEEN], wrongToo: false });
    await request(t.admin, "PATCH", `/teams/${t.teamId}/members/${t.member.id}`, { role: "admin" });
    expect((await request(t.member, "DELETE", path)).status).toBe(204);
    expect(asked("forget_fact").at(-1)!.args).toMatchObject({ wrongToo: true });
  });

  it("ME15: in a team whose only admin asks, the service hears so; the hourly pass has it carry out what is due, one that fails tried again with the next", async () => {
    const t = await team();
    const until = days(7).toISOString();
    answers["delete_fact"] = () => ({ outcome: "requested", until });
    await request(t.admin, "POST", `/teams/${t.teamId}/memory/facts/${randomUUID()}/deletion`, { statements: [SEEN] });
    expect(asked("delete_fact")[0]!.args.alone).toBe(true);
    expect(events).toEqual([{ type: "memory.deletion_requested", teamId: t.teamId, userId: t.admin.id, alone: true, until, approvers: [] }]);
    answers["forget_due"] = () => `refused, naming ${CANARY}`;
    at = new Date(at.getTime() + 2 * 3_600_000);
    await tick();
    expect(logs, "one line, however many teams").toEqual([expect.stringContaining("MemoryServiceRefused")]);
    answers["forget_due"] = () => ({ forgotten: 1 });
    await tick();
    const calls = asked("forget_due").length;
    at = new Date(at.getTime() + 2 * 3_600_000);
    await tick();
    expect(asked("forget_due").slice(calls)).toContainEqual({ args: { only: t.admin.id }, team: t.teamId, agent: undefined });
  });

  it("ME15: the hourly pass says who the only admin is, nobody once there are two; a team the service refuses holds up no other", async () => {
    const [one, two] = [await team(), await settled()];
    const calls = asked("forget_due").length;
    answers["forget_due"] = () => `refused, naming ${CANARY}`;
    at = new Date(at.getTime() + 2 * 3_600_000);
    await tick();
    const passed = asked("forget_due").slice(calls);
    expect(passed).toContainEqual({ args: { only: one.admin.id }, team: one.teamId, agent: undefined });
    expect(passed).toContainEqual({ args: { only: null }, team: two.teamId, agent: undefined });
    expect(logs, "one line, however many teams").toEqual([expect.stringContaining("MemoryServiceRefused")]);
  });
});

describe("the hourly pass and a service that fails (requirement 0005, ME15)", () => {
  const passed = async (answer: Answers[string]) => {
    const calls = asked("forget_due").length;
    answers["forget_due"] = answer;
    at = new Date(at.getTime() + 2 * 3_600_000);
    await tick();
    return asked("forget_due").slice(calls).map((r) => r.team);
  };

  it("negative (ME15): the service fails inside for the first of three teams: what is due in the other two is carried out in the same pass", async () => {
    const teams = [await team(), await team(), await team()].map((t) => t.teamId);
    let first = true;
    const reached = await passed(() => (first ? ((first = false), FAULT) : { forgotten: 1 }));
    for (const id of teams) expect(reached).toContain(id);
    expect(logs, "one line, naming neither the team nor what the service said").toEqual([expect.stringContaining("MemoryServiceFailed")]);
  });

  it("ME15: a service that cannot be reached is asked once, not once a team", async () => {
    await team();
    await team();
    const reached = await passed(() => {
      throw new Error("cut off");
    });
    expect(reached).toHaveLength(1);
    expect(logs).toEqual([expect.stringContaining("MemoryServiceUnavailable")]);
  });
});

describe("a deleted team and the client (requirement 0005, ME5, ME9)", () => {
  it("ME9: a team the directory no longer has loses its memory at the service with its rows. Negative: while the service fails its rows stay, so the next hourly pass tries again; another team's memory stays", async () => {
    const [gone, kept] = [await team(), await team()];
    const keys = async () => (await inTeam(db, gone.teamId, (tx) => tx.query("SELECT 1 FROM team_keys WHERE team_id = $1", [gone.teamId]))).rows.length;
    for (const t of [gone, kept]) await trigger(t.teamId, t.clerk);
    anthropic.script(say("Done."), say("Summary."), say("Done."), say("Summary."));
    await tick();
    await server.directory.removeTeam(gone.teamId);
    answers["forget_team"] = () => `refused, naming ${CANARY}`;
    at = new Date(at.getTime() + 2 * 3_600_000);
    await tick();
    expect(logs).toEqual([expect.stringContaining("MemoryServiceRefused")]);
    expect(await keys(), "named again at the next pass").toBe(1);
    answers["forget_team"] = () => ({ forgotten: 3 });
    at = new Date(at.getTime() + 2 * 3_600_000);
    await tick();
    expect(await keys()).toBe(0);
    // Its organization, gone with its last team, is emptied in the same pass, in no fixed order: the refusal may have met either first.
    expect(asked("forget_team")).toContainEqual({ args: {}, team: gone.teamId, agent: undefined });
    expect(asked("forget_team").some((r) => r.team === kept.teamId)).toBe(false);
  });

  it("negative (ME9): one team the service refuses to forget does not keep the others", async () => {
    const teams = [await team(), await team(), await team()];
    for (const t of teams) await trigger(t.teamId, t.clerk);
    anthropic.script(...teams.flatMap(() => [say("Done."), say("Summary.")]));
    await tick();
    for (const t of teams) await server.directory.removeTeam(t.teamId);
    service.requests.splice(0);
    let first = true;
    answers["forget_team"] = () => (first ? ((first = false), "refused") : { forgotten: 0 });
    at = new Date(at.getTime() + 2 * 3_600_000);
    await tick();
    expect(logs).toEqual([expect.stringContaining("MemoryServiceRefused")]);
    const left = await Promise.all(teams.map(async (t) => (await inTeam(db, t.teamId, (tx) => tx.query("SELECT 1 FROM team_keys WHERE team_id = $1", [t.teamId]))).rows.length));
    expect(left.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(1);
    expect(asked("forget_team").length).toBeGreaterThanOrEqual(3);
  });

  it("negative (ME5): a service that does not answer in time, refuses the token or answers something else is an error that names only which", async () => {
    const connections = new PostgresConnectionStore(db);
    const teamId = randomUUID();
    const silent = createHttpServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const hanging = createMemoryService({ url: `http://127.0.0.1:${(silent.address() as AddressInfo).port}/mcp`, token: async () => TOKEN, connections, timeoutMs: 100 });
    await expect(hanging.recall(teamId, randomUUID(), "ACME", [])).rejects.toMatchObject({ name: "MemoryServiceUnavailable" });
    silent.closeAllConnections();
    silent.close();
    // A fault of its own, a protocol error: not a refusal of what it was sent, which would be asked once more.
    const faulty = createHttpServer((_request, response) => void response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: CANARY } })));
    await new Promise<void>((resolve) => faulty.listen(0, "127.0.0.1", resolve));
    const failing = createMemoryService({ url: `http://127.0.0.1:${(faulty.address() as AddressInfo).port}/mcp`, token: async () => TOKEN, connections });
    const fault = await failing.history(teamId).catch((error: Error) => error);
    expect(fault).toMatchObject({ name: "MemoryServiceFailed" });
    expect(String((fault as Error).message)).not.toContain(CANARY);
    faulty.close();
    const wrong = createMemoryService({ url: service.url, token: async () => "another-token", connections });
    await expect(wrong.history(teamId)).rejects.toMatchObject({ name: "MemoryServiceUnauthorized" });
    const client = createMemoryService({ url: service.url, token: async () => TOKEN, connections });
    for (const odd of [{}, { facts: [], documents: [] }, { facts: [{ ...fact("1", CANARY, []), about: [CANARY] }], documents: [], unassigned: [] }, { facts: [{ ...fact("1", CANARY, []), about: [{ name: CANARY, unclear: "x" }] }], documents: [], unassigned: [] }, { facts: [fact("1", CANARY, [{ connection: "x" } as unknown as Source])], documents: [], unassigned: [] }, { facts: [], unassigned: [], documents: [{ ...document(S("ZQ")), source: { connection: "x", agent: "y" } }] }]) {
      answers["recall"] = () => odd;
      const failed = await client.recall(teamId, randomUUID(), "ACME", []).catch((error: Error) => error);
      expect(failed).toMatchObject({ name: "MemoryServiceUnexpectedAnswer" });
      expect(String((failed as Error).message)).not.toContain(CANARY);
    }
    answers["remember"] = () => ({ outcome: "lost" });
    await expect(client.remember(teamId, randomUUID(), { id: randomUUID(), text: "x", about: [], kind: "fact", until: null, sources: [], opened: [], origin: "s", suspicious: false, candidates: [], answer: NEW })).rejects.toMatchObject({ name: "MemoryServiceUnexpectedAnswer" });
  });
});
