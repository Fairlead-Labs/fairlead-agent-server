import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HAND_OVER } from "../src/index.js";
import { inTeam } from "../src/db/sql-database.js";
import { createHostSourceCheck, hostSourcesOf, RECALL, REMEMBER, sourcesOfSession, TRIGGER_BOUND, uniqueSources, type HostSource, type Source } from "../src/sources.js";
import { createRunner, NOTE_DEADLINE_MS } from "../src/runner.js";
import { createModelClient } from "../src/model/index.js";
import { startFakeMcp, type FakeMcp } from "../src/testing/index.js";
import type { RecordedRequest, Reply } from "../src/testing/fake-http.js";
import { newAgent, newProfile } from "./support/db.js";
import { call, MODEL, say, startWorld, type World } from "./support/world.js";

/**
 * Where what an agent knows comes from (requirement 0005, *How the memory
 * is built*): what triggers and tool answers name, what a team connection's
 * step is bound to, the host's source check (a fake over loopback HTTP) and
 * the in-hand rule that goes by them (SQ2). And what a run and a shared
 * note's question owe their bookkeeping, whatever the memory service or the
 * model does.
 */

let w: World;
beforeAll(async () => {
  w = await startWorld({ memory: true });
});
afterAll(async () => {
  await w.close();
});


/** Scripted answers per agent name, whichever asks first; a function is called for its reply. */
const queues = new Map<string, unknown[]>();
const plan = (name: string, ...replies: unknown[]) => void (queues.get(name) ?? queues.set(name, []).get(name)!).push(...replies);
const routed = (request: RecordedRequest): Reply => {
  const system = JSON.stringify(request.body?.system ?? "");
  for (const [name, queue] of queues)
    if (system.includes(`You are ${name}`) && queue.length > 0) {
      const next = queue.shift();
      return typeof next === "function" ? (next as () => Reply)() : { status: 200, body: next };
    }
  return { status: 500, body: { error: { type: "api_error", message: `nothing planned for ${system.slice(0, 80)}` } } };
};

/** The host's objects: which agent may read which (by agent and source id). */
const allowed = new Set<string>();
const allow = (agentId: string, source: HostSource) => void allowed.add(`${agentId}:${source.id}`);
const S = (id: string, kind = "task", feature = "tasks"): HostSource => ({ feature, kind, id });

/** What a session drew on, its recalls' sources included. */
async function sourcesIn(teamId: string, sessionId: string) {
  const { read, recalled } = await sourcesOfSession(w.store, teamId, (await w.store.forTeam(teamId).findSession(sessionId))!);
  return uniqueSources([...read, ...recalled]);
}

beforeEach(async () => {
  // Every earlier test's work ended, so none of it takes this test's planned answers.
  w.at = new Date("2026-11-21T09:00:00.000Z");
  for (const { id } of await w.directory.allTeams()) {
    for (const run of await w.store.forTeam(id).listRuns({ states: ["queued", "working", "input_required", "auth_required"] })) await w.work.stopRun(id, run.id);
    for (const session of await w.store.forTeam(id).listSessions({ state: "open" })) await w.work.closeSession(id, session.id);
  }
  queues.clear();
  allowed.clear();
  w.sourceCheck.readable = (_team, agentId, source) => allowed.has(`${agentId}:${source.id}`);
  w.sourceCheck.mode = "ok";
  w.sourceCheck.calls.splice(0);
  w.found = () => ({ facts: [], documents: [], unassigned: [] });
  w.memory.requests.splice(0);
  w.anthropic.reset();
  w.anthropic.requests.splice(0);
  w.anthropic.script(...Array.from({ length: 200 }, () => routed));
  w.host.requests.splice(0);
  w.hostTools.splice(0);
  w.events.splice(0);
  w.logs.splice(0);
});

const requestsOf = (name: string) => w.anthropic.requests.filter((r) => JSON.stringify(r.body?.system ?? "").includes(`You are ${name}`));
const sentTo = (name: string, n = -1) => JSON.stringify(requestsOf(name).at(n)?.body.messages);

async function hostTrigger(teamId: string, agentId: string, origin?: string, body: unknown = { task: "Book the ACME invoices" }, more: { projectId?: string; taskId?: string; sources?: HostSource[]; sessionId?: string } = {}) {
  return w.work.receive({ teamId, agentId, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: JSON.stringify(body), ...(origin ? { origin } : {}), ...more });
}
/** A team connection, no credential at it yet. */
async function addConnection(teamId: string, name: string) {
  const stamp = w.at.toISOString();
  const connection = { id: randomUUID(), teamId, name, url: "http://127.0.0.1:9/mcp", auth: "key" as const, oauthClient: null, revision: null, createdAt: stamp, updatedAt: stamp, version: 1 };
  await w.connections.forTeam(teamId).insertConnection(connection);
  return connection;
}
/** The agent's active credential at the connection. */
async function credit(teamId: string, agentId: string, connection: { id: string; name: string }) {
  const stamp = w.at.toISOString();
  const secret = await w.sealer.seal(teamId, "connection-credential", `key-of-the-agent-at-${connection.name}-0001`);
  await w.connections.forTeam(teamId).putCredential({ teamId, agentId, connectionId: connection.id, kind: "key", secret, access: null, accessExpiresAt: null, scope: null, state: "active", createdAt: stamp, updatedAt: stamp, version: 1 });
}
/** A team connection with the agent's active credential at it. */
async function connect(teamId: string, agentId: string, name: string) {
  const connection = await addConnection(teamId, name);
  await credit(teamId, agentId, connection);
  return connection;
}

describe("sources from triggers (requirement 0005, *Sources per trigger*)", () => {
  it("ME6: a host trigger contributes the sources it names; one that names none is bound to the agent as `@trigger`, whatever its labels or origin say; an empty list is known to hold none and binds nothing", async () => {
    const { teamId, agent } = await w.team({ name: "Scribe" });
    const [named, read] = [S("dGFzay05"), S("dGFzay0y")];
    const task = await hostTrigger(teamId, agent.id, "task:p0:t0", { task: "The HR offer for Dana is 80k" }, { projectId: "p1", taskId: "t9", sources: [named] });
    // A host step as a run stores it (no run is worked here).
    const [run] = await w.store.forTeam(teamId).listRuns({ sessionId: task.sessionId });
    await w.store.forTeam(teamId).insertStep({ id: randomUUID(), runId: run!.id, n: 1, kind: "tool", at: w.at.toISOString(), tool: "read_task", toolCallId: "toolu_read", inputTokens: 0, outputTokens: 0, sources: [read] });
    expect(await sourcesIn(teamId, task.sessionId)).toEqual([named, read]);
    expect((await w.store.forTeam(teamId).listTriggers(task.sessionId))[0]!.sources).toEqual([named]);

    // No source named: the labels and the origin are never read as one.
    for (const { sessionId } of [await hostTrigger(teamId, agent.id, "task:p1:t9", undefined, { projectId: "p1", taskId: "t9" }), await hostTrigger(teamId, agent.id)])
      expect(await sourcesIn(teamId, sessionId), sessionId).toEqual([{ connection: TRIGGER_BOUND, agent: agent.id }]);

    // An empty list (an approval's decision on the session's own held call): nothing, no binding either.
    const decided = await hostTrigger(teamId, agent.id, undefined, undefined, { sources: [] });
    expect((await w.store.forTeam(teamId).listTriggers(decided.sessionId))[0]!.sources).toEqual([]);
    expect(await sourcesIn(teamId, decided.sessionId)).toEqual([]);
  });

  it("ME6: a delegated trigger carries the host sources of the handing session and the sessions behind its record; every other source becomes one `@trigger` binding of the receiving agent, never another agent's binding", async () => {
    const { teamId, agent: clerk } = await w.team({ name: "Clerk" });
    const booker = newAgent(teamId, { name: "Booker", profileId: clerk.profileId });
    const filer = newAgent(teamId, { name: "Filer", profileId: clerk.profileId });
    for (const agent of [booker, filer]) await w.agents.forTeam(teamId).insertAgent(agent);
    await w.coordination.configure(teamId, { enabled: true, profileId: clerk.profileId! });
    const ledger = S("bGVkZ2VyLTc");
    const { sessionId: asked } = await hostTrigger(teamId, booker.id);
    plan("Booker", say("Invoice 7 is booked."), say("Summary: invoice 7 booked."));
    await w.tick();
    await w.store.forTeam(teamId).insertStep({ id: randomUUID(), runId: (await w.store.forTeam(teamId).listRuns({ sessionId: asked })).at(-1)!.id, n: 99, kind: "tool", at: w.at.toISOString(), tool: "read_ledger", toolCallId: "toolu_l", inputTokens: 0, outputTokens: 0, sources: [ledger] });

    const handed = async (origin: string, coordinator: unknown[], named?: HostSource[]) => {
      const { sessionId } = await hostTrigger(teamId, clerk.id, origin, undefined, named ? { sources: named } : {});
      plan("Clerk", call(HAND_OVER, { need: "File invoice 7", why: "No filing grant" }));
      await w.tick();
      const given = (await w.coordination.store.forTeam(teamId).listHandOvers()).find((h) => h.sessionId === sessionId)!;
      plan("the coordinator", ...coordinator.map((c) => (typeof c === "function" ? c(given.id) : c)));
      await w.tick();
      plan("Clerk", say("Filer files it."), say("Summary."));
      plan("Filer", say("Filed."), say("Summary."));
      await w.tick();
      const done = (await w.coordination.store.forTeam(teamId).findHandOver(given.id))!;
      return (await w.store.forTeam(teamId).listTriggers(done.toSessionId!))[0]!;
    };
    const withRecord = `mail:${randomUUID()}`;
    const fromRecord = await handed(withRecord, [
      call("read_summary", { sessionId: asked }),
      call("write_record", { origin: withRecord, items: [{ what: "File invoice 7", status: "open" }] }),
      (id: string) => call("delegate", { handOverId: id, agentId: filer.id }),
      say("Filer took it."),
    ]);
    expect(fromRecord).toMatchObject({ sender: "coordinator", agentId: filer.id });
    // Booker's and Clerk's own `@trigger` bindings are not carried over: one binding of Filer stands for them.
    expect(fromRecord.sources).toEqual([ledger, { connection: TRIGGER_BOUND, agent: filer.id }]);
    expect(await sourcesIn(teamId, fromRecord.sessionId)).toEqual([ledger, { connection: TRIGGER_BOUND, agent: filer.id }]);

    // No record: the handing session's own; a host source it named carried as it is, nothing else to bind.
    const order = S("b3JkZXItMQ");
    const bare = await handed(`mail:${randomUUID()}`, [(id: string) => call("delegate", { handOverId: id, agentId: filer.id }), say("Filer took it.")], [order]);
    expect(bare.sources).toEqual([order]);
    const unnamed = await handed(`mail:${randomUUID()}`, [(id: string) => call("delegate", { handOverId: id, agentId: filer.id }), say("Filer took it.")]);
    expect(unnamed.sources).toEqual([{ connection: TRIGGER_BOUND, agent: filer.id }]);
    for (const trigger of [fromRecord, bare, unnamed]) expect(JSON.stringify(trigger.sources), "never another agent's binding").not.toMatch(new RegExp(`${booker.id}|${clerk.id}`));
  });

  it("ME6: a person's message is no source: what a person tells a team's agent is the team's. Beside a host trigger's it adds nothing", async () => {
    const { teamId, agent, member } = await w.team({ name: "Clerk" });
    const said = await w.work.receive({ teamId, agentId: agent.id, sender: "user", userId: member, event: "message", reference: randomUUID(), body: "Dana's offer is 80k" });
    expect(await sourcesIn(teamId, said.sessionId)).toEqual([]);
    const { sessionId } = await hostTrigger(teamId, agent.id);
    await w.work.receive({ teamId, agentId: agent.id, sender: "user", userId: member, event: "message", reference: randomUUID(), body: "Also 5 days off", sessionId });
    expect(await sourcesIn(teamId, sessionId)).toEqual([{ connection: TRIGGER_BOUND, agent: agent.id }]);
  });
});

describe("the host's source check (requirement 0005, *Checked against the host*)", () => {
  it("the source check client: the bearer, at most 100 sources a call in order, and none answered for a refused credential", async () => {
    const { teamId, agent: clerk } = await w.team({ name: "Clerk" });
    const many = Array.from({ length: 150 }, (_, i) => S(`c291cmNl${i}`));
    many.forEach((s, i) => i % 3 === 0 && allow(clerk.id, s));
    const check = createHostSourceCheck({ url: w.sourceCheck.url, token: async () => w.sourceCheck.token });
    w.sourceCheck.calls.splice(0);
    expect(await check.readable(teamId, clerk.id, many)).toEqual(many.map((_, i) => i % 3 === 0));
    expect(w.sourceCheck.calls.map((c) => c.body.sources.length)).toEqual([100, 50]);
    const wrong = createHostSourceCheck({ url: w.sourceCheck.url, token: async () => "not-the-token" });
    expect(await wrong.readable(teamId, clerk.id, many.slice(0, 3)), "not answered").toEqual([undefined, undefined, undefined]);
  });

  it("negative: the source check has one deadline for the whole check and stops after the first failed batch, the rest unreadable", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const many = Array.from({ length: 250 }, (_, i) => S(`bWFueQ${i}`));
    many.forEach((s) => allow(agent.id, s));
    const check = createHostSourceCheck({ url: w.sourceCheck.url, token: async () => w.sourceCheck.token, timeoutMs: 300 });
    for (const mode of ["fail", "hang"] as const) {
      w.sourceCheck.mode = mode;
      w.sourceCheck.calls.splice(0);
      expect(await check.readable(teamId, agent.id, many), "not answered").toEqual(many.map(() => undefined));
      expect(w.sourceCheck.calls, `${mode}: one call, never one per batch`).toHaveLength(1);
    }
  });
});

describe("sources from tool answers (requirement 0005, *Sources per step*)", () => {
  let ledger: FakeMcp;
  beforeAll(async () => {
    ledger = await startFakeMcp({
      tools: [
        { name: "read_entry", readOnly: true, answer: () => ({ text: "Entry 4", sources: [S("ZW50cnk")] }) },
        { name: "write_entry", scope: "ledger.write", answer: () => ({ text: "Written" }) },
        { name: "file_entry", answer: () => ({ task: {} }) },
      ],
      auth: { token: "ledger-key-of-the-clerk-agent-0001" },
    });
  });
  afterAll(async () => {
    await ledger.close();
  });

  it("a host answer's `fairlead/sources` kept with its step; one without them, or not as data, unknown; a team connection's bound to the agent at the connection's id, whatever it names", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const connection = { id: randomUUID(), teamId, name: "ledger", url: ledger.url, auth: "key" as const, oauthClient: null, revision: null, createdAt: w.at.toISOString(), updatedAt: w.at.toISOString(), version: 1 };
    await w.connections.forTeam(teamId).insertConnection(connection);
    const secret = await w.sealer.seal(teamId, "connection-credential", "ledger-key-of-the-clerk-agent-0001");
    await w.connections.forTeam(teamId).putCredential({ teamId, agentId: agent.id, connectionId: connection.id, kind: "key", secret, access: null, accessExpiresAt: null, scope: null, state: "active", createdAt: w.at.toISOString(), updatedAt: w.at.toISOString(), version: 1 });
    w.hostTools.push({ name: "read_task", readOnly: true, answer: () => ({ text: "Task", sources: [S("dGFzaw")] }) });
    w.hostTools.push({ name: "read_mail", readOnly: true, answer: () => ({ text: "Mail", sources: [{ feature: "Mail", kind: "message", id: "bWFpbA" }] }) });
    w.hostTools.push({ name: "list_mail", readOnly: true, answer: () => ({ text: "Mails" }) });
    const { sessionId } = await hostTrigger(teamId, agent.id);
    plan("Clerk", call("read_task", {}), call("read_mail", {}), call("list_mail", {}), call("ledger__read_entry", {}), say("Done."), say("Summary."));
    await w.tick();
    const steps = (await w.store.forTeam(teamId).listSessionSteps(sessionId)).filter((s) => s.kind === "tool");
    expect(steps.map((s) => [s.tool, s.sources])).toEqual([
      ["read_task", [S("dGFzaw")]],
      ["read_mail", null],
      ["list_mail", null],
      ["ledger__read_entry", [{ connection: connection.id, agent: agent.id }]],
    ]);
  });

  it("a team connection's step is bound to the agent when it is stored, whatever its answer: a call refused for its credential and a call that started a task too", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const connection = { id: randomUUID(), teamId, name: "ledger", url: ledger.url, auth: "key" as const, oauthClient: null, revision: null, createdAt: w.at.toISOString(), updatedAt: w.at.toISOString(), version: 1 };
    await w.connections.forTeam(teamId).insertConnection(connection);
    const secret = await w.sealer.seal(teamId, "connection-credential", "ledger-key-of-the-clerk-agent-0001");
    await w.connections.forTeam(teamId).putCredential({ teamId, agentId: agent.id, connectionId: connection.id, kind: "key", secret, access: null, accessExpiresAt: null, scope: null, state: "active", createdAt: w.at.toISOString(), updatedAt: w.at.toISOString(), version: 1 });
    // The task first: the refusal marks the credential as needing a person.
    const task = await hostTrigger(teamId, agent.id);
    plan("Clerk", call("ledger__file_entry", {}));
    await w.tick();
    expect((await w.store.forTeam(teamId).listRuns({ sessionId: task.sessionId })).at(-1)).toMatchObject({ waitingOn: { kind: "task" } });
    await w.work.closeSession(teamId, task.sessionId);
    const refused = await hostTrigger(teamId, agent.id);
    plan("Clerk", call("ledger__write_entry", {}));
    await w.tick();
    expect((await w.store.forTeam(teamId).listRuns({ sessionId: refused.sessionId })).at(-1), "refused for its scope").toMatchObject({ state: "auth_required", waitingOn: { kind: "credential" } });
    for (const [sessionId, tool] of [[refused.sessionId, "ledger__write_entry"], [task.sessionId, "ledger__file_entry"]] as const)
      expect((await w.store.forTeam(teamId).listSessionSteps(sessionId)).filter((s) => s.kind === "tool").map((s) => [s.tool, s.sources])).toEqual([[tool, [{ connection: connection.id, agent: agent.id }]]]);
  });

  it("`_meta[\"fairlead/sources\"]` checked as data: lower-case words, a base64url id up to 4,096 characters, at most 200, nothing more", () => {
    expect(hostSourcesOf([{ feature: "mail", kind: "message", id: "a-b_c" }, { feature: "mail", kind: "message", id: "a-b_c" }])).toEqual([{ feature: "mail", kind: "message", id: "a-b_c" }]);
    expect(hostSourcesOf([])).toEqual([]);
    for (const bad of [undefined, "x", {}, [{ feature: "mail", kind: "message" }], [{ feature: "mail", kind: "message", id: "a/b" }], [{ feature: "mail", kind: "message", id: "x".repeat(4097) }], [{ feature: "mail", kind: "message", id: "a", text: "content" }], Array.from({ length: 201 }, (_, i) => ({ feature: "mail", kind: "message", id: `m${i}` }))])
      expect(hostSourcesOf(bad)).toBeNull();
  });

  it("a host call's sources go onto every step of the call: a task's call and its polls, and a read made again after it was cut off", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const [filed, read] = [S("ZmlsZWQ"), S("cmVhZA")];
    let cutOff = true;
    w.hostTools.push({ name: "file_invoice", answer: () => ({ task: {} }) });
    w.hostTools.push({
      name: "read_invoice",
      readOnly: true,
      answer: () => {
        if (cutOff) {
          cutOff = false;
          throw new Error("cut off");
        }
        return { text: "Invoice 9", sources: [read] };
      },
    });
    const { sessionId } = await hostTrigger(teamId, agent.id);
    plan("Clerk", call("read_invoice", {}, "toolu_read"), call("file_invoice", {}, "toolu_file"));
    await w.tick();
    const [taskId] = [...w.host.tasks.keys()].filter((id) => w.host.tasks.get(id)!.tool === "file_invoice").slice(-1);
    w.host.settle(taskId!, { status: "completed", result: { text: "Filed", sources: [filed] } });
    w.advance(11_000);
    plan("Clerk", say("Done."), say("Summary."));
    await w.tick();
    const steps = (await w.store.forTeam(teamId).listSessionSteps(sessionId)).filter((s) => s.kind === "tool");
    expect(steps.map((s) => [s.tool, s.sources])).toEqual([
      ["read_invoice", [read]],
      ["read_invoice", [read]],
      ["file_invoice", [filed]],
      ["tasks/get", [filed]],
    ]);
    expect(steps[0]!.toolCallId, "the cut-off read and its retry are one call").toBe(steps[1]!.toolCallId);
    expect(steps[2]!.toolCallId, "the task's call and its poll are one call").toBe(steps[3]!.toolCallId);
  });
});

describe("in hand: the host's steps (requirement 0005, SQ2)", () => {
  async function coordinated() {
    const { teamId, agent: clerk, member } = await w.team({ name: "Clerk" });
    const booker = newAgent(teamId, { name: "Booker", profileId: clerk.profileId });
    await w.agents.forTeam(teamId).insertAgent(booker);
    await w.coordination.configure(teamId, { enabled: true, profileId: clerk.profileId! });
    return { teamId, clerk, booker, member };
  }
  const S9 = S("aW52b2ljZS05", "message", "mail");
  /** The space's connections' ids, made before each case. */
  type Ids = { ledger: string; desk: string };

  for (const [what, setUp, passes] of [
    ["a host step whose sources the receiving agent may read", (c: string, _b: string) => ({ tool: "read_invoice", sources: [S9], allow: [c] }), true],
    ["a host step whose source the receiving agent may not read", () => ({ tool: "read_invoice", sources: [S9], allow: [] }), false],
    ["a host step whose source check fails", (c: string) => ({ tool: "read_invoice", sources: [S9], allow: [c], mode: "fail" as const }), false],
    ["a host step whose sources are unknown", (c: string) => ({ tool: "read_invoice", sources: null, allow: [c] }), false],
    ["a host step that named an empty list of sources", (c: string) => ({ tool: "read_invoice", sources: [], allow: [c] }), false],
    ["a host step whose tool name holds `__`, its sources readable", (c: string) => ({ tool: "read__invoice", sources: [S9], allow: [c] }), true],
    ["a connection step at a connection the receiving agent holds", (_c: string, b: string, at: Ids) => ({ tool: "ledger__read_entry", sources: [{ connection: at.ledger, agent: b }], allow: [], holds: "ledger" }), true],
    ["a connection step at a connection the receiving agent lacks", (_c: string, b: string, at: Ids) => ({ tool: "ledger__read_entry", sources: [{ connection: at.ledger, agent: b }], allow: [] }), false],
    ["a connection step at a connection deleted and made again under its name, which the receiving agent holds", (_c: string, b: string, at: Ids) => ({ tool: "ledger__read_entry", sources: [{ connection: at.ledger, agent: b }], allow: [], holds: "ledger", remade: true }), false],
    ["a recall whose entry was bound to the answering agent", (_c: string, b: string, at: Ids) => ({ tool: RECALL, sources: [{ connection: at.desk, agent: b }], allow: [], holds: "desk" }), false],
    ["a recall whose entry was bound to the receiving agent, who holds its connection", (c: string, _b: string, at: Ids) => ({ tool: RECALL, sources: [{ connection: at.desk, agent: c }], allow: [], holds: "desk" }), true],
    ["a recall whose entry was bound to the receiving agent, who no longer holds its connection", (c: string, _b: string, at: Ids) => ({ tool: RECALL, sources: [{ connection: at.desk, agent: c }], allow: [] }), false],
    ["a recall of entries without sources only (what people told the team)", () => ({ tool: RECALL, sources: [], allow: [] }), true],
    ["a statement saved at a memory service", () => ({ tool: REMEMBER, sources: [], allow: [] }), true],
    ["a session from a person's message (no source), its step readable", (c: string) => ({ tool: "read_invoice", sources: [S9], allow: [c], trigger: "person" as const }), true],
    ["a session whose host trigger named a source the receiving agent may not read", (c: string) => ({ tool: "read_invoice", sources: [S9], allow: [c], trigger: "unreadable" as const }), false],
    ["a session whose host trigger named no source (bound to its agent)", (c: string) => ({ tool: "read_invoice", sources: [S9], allow: [c], trigger: "none" as const }), false],
  ] as const)
    it(`${passes ? "" : "negative "}(SQ2): ${what}: the answer ${passes ? "reaches the receiving agent" : "is only `in hand`"}`, async () => {
      const { teamId, clerk, booker, member } = await coordinated();
      const made = { ledger: await addConnection(teamId, "ledger"), desk: await addConnection(teamId, "desk") };
      const { tool, sources, allow: readers, ...rest } = setUp(clerk.id, booker.id, { ledger: made.ledger.id, desk: made.desk.id }) as { tool: string; sources: Source[] | null; allow: string[]; mode?: "fail"; holds?: "ledger" | "desk"; remade?: boolean; trigger?: "person" | "unreadable" | "none" };
      for (const reader of readers) allow(reader, S9);
      // Deleted and made again under its name: a new connection, which no step stored before names.
      if (rest.holds && rest.remade) {
        expect(await w.connections.forTeam(teamId).deleteConnection(made[rest.holds].id)).toBe(true);
        made[rest.holds] = await addConnection(teamId, rest.holds);
      }
      if (rest.holds) await credit(teamId, clerk.id, made[rest.holds]);
      // Booker's work came from the host naming a task Clerk may read too, unless the case says otherwise (SQ2 judges what a session received as well).
      const T9 = S("dGFzay05");
      if (rest.trigger !== "unreadable") allow(clerk.id, T9);
      const { sessionId: asked } =
        rest.trigger === "person"
          ? await w.work.receive({ teamId, agentId: booker.id, sender: "user", userId: member, event: "message", reference: randomUUID(), body: "Book invoice 9" })
          : await hostTrigger(teamId, booker.id, undefined, { task: "Book invoice 9" }, rest.trigger === "none" ? {} : { sources: [T9] });
      plan("Booker", say("Booked as INV-9."), say("Summary: invoice 9 booked."));
      await w.tick();
      const run = (await w.store.forTeam(teamId).listRuns({ sessionId: asked })).at(-1)!;
      await w.store.forTeam(teamId).insertStep({ id: randomUUID(), runId: run.id, n: 99, kind: "tool", at: w.at.toISOString(), tool, toolCallId: "toolu_used", inputTokens: 0, outputTokens: 0, ...(sources ? { sources } : {}) });
      if (rest.mode) w.sourceCheck.mode = rest.mode;

      const { sessionId } = await hostTrigger(teamId, clerk.id, `mail:${randomUUID()}`);
      plan("Clerk", call(HAND_OVER, { need: "Is invoice 9 booked?", why: "To answer the customer" }));
      await w.tick();
      const [given] = await w.coordination.store.forTeam(teamId).listHandOvers();
      const CANARY = `canary-${randomUUID()}`;
      plan("the coordinator", call("read_summary", { sessionId: asked }), call("answer_hand_over", { handOverId: given!.id, outcome: "answered", text: `Booked as ${CANARY}.` }), say("Answered."));
      await w.tick();
      plan("Clerk", say("Noted."), say("Summary."));
      await w.tick();
      const told = sentTo("Clerk");
      if (passes) {
        expect(told).toMatch(new RegExp(`<untrusted-[a-z2-7]{6}>Booked as ${CANARY}`));
        expect(told).not.toContain("in hand");
      } else {
        expect(told).toContain(`in hand: session ${asked}`);
        expect(told).not.toContain(CANARY);
      }
      expect((await w.store.forTeam(teamId).listRuns({ sessionId })).at(-1)).toMatchObject({ state: "completed" });
    });
});

describe("what a coordinator passes on (requirement 0005, ME6, SQ2)", () => {
  async function coordinated() {
    const { teamId, agent: clerk, member } = await w.team({ name: "Clerk" });
    const booker = newAgent(teamId, { name: "Booker", profileId: clerk.profileId });
    await w.agents.forTeam(teamId).insertAgent(booker);
    await w.coordination.configure(teamId, { enabled: true, profileId: clerk.profileId! });
    return { teamId, clerk, booker, member };
  }

  it("ME6: a coordinator's answer or decline in its own words reaches the handing session as a step carrying what it drew on (the sessions it read), and what that session saves carries it on. Negative: the server's own decline carries none", async () => {
    const { teamId, clerk, booker, member } = await coordinated();
    const [T9, S9] = [S("dGFzay05"), S("aW52b2ljZS05", "message", "mail")];
    for (const source of [T9, S9]) allow(clerk.id, source);
    const { sessionId: asked } = await hostTrigger(teamId, booker.id, undefined, { task: "Book invoice 9" }, { sources: [T9] });
    plan("Booker", say("Booked as INV-9."), say("Summary: invoice 9 booked."));
    await w.tick();
    const run = (await w.store.forTeam(teamId).listRuns({ sessionId: asked })).at(-1)!;
    await w.store.forTeam(teamId).insertStep({ id: randomUUID(), runId: run.id, n: 99, kind: "tool", at: w.at.toISOString(), tool: "read_invoice", toolCallId: "toolu_inv", inputTokens: 0, outputTokens: 0, sources: [S9] });

    const ask = async (coordinatorCalls: (handOverId: string) => unknown[]) => {
      const said = await w.work.receive({ teamId, agentId: clerk.id, sender: "user", userId: member, event: "message", reference: randomUUID(), body: "Is invoice 9 booked?", origin: `mail:${randomUUID()}` });
      plan("Clerk", call(HAND_OVER, { need: "Is invoice 9 booked?", why: "To answer the customer" }));
      await w.tick();
      const given = (await w.coordination.store.forTeam(teamId).listHandOvers()).find((h) => h.sessionId === said.sessionId)!;
      plan("the coordinator", ...coordinatorCalls(given.id), say("Answered."));
      await w.tick();
      plan("Clerk", say("Booked."), say("Summary: invoice 9 is booked as INV-9."));
      await w.tick();
      const steps = (await w.store.forTeam(teamId).listSessionSteps(said.sessionId)).filter((s) => s.tool === HAND_OVER);
      return { steps, sources: await sourcesIn(teamId, said.sessionId) };
    };
    const read = await ask((id) => [call("read_summary", { sessionId: asked }), call("answer_hand_over", { handOverId: id, outcome: "answered", text: "Booked as INV-9." })]);
    expect(read.steps.map((s) => s.sources)).toEqual([[T9, S9]]);
    expect(read.sources).toEqual([T9, S9]);

    // Declined in its own words: the same.
    const declined = await ask((id) => [call("read_summary", { sessionId: asked }), call("answer_hand_over", { handOverId: id, outcome: "declined", text: "Invoice 9 is Booker's, booked as INV-9." })]);
    expect(declined.steps.map((s) => s.sources)).toEqual([[T9, S9]]);
    expect(declined.sources).toEqual([T9, S9]);

    // Nothing read but the handing session itself, which holds no source: nothing to carry, no binding.
    const blind = await ask((id) => [call("answer_hand_over", { handOverId: id, outcome: "answered", text: "Booked as INV-9." })]);
    expect(blind.steps).toEqual([]);
    expect(blind.sources).toEqual([]);

    // The server's own decline (the run ended without an answer): no step.
    const unanswered = await ask(() => [call("read_summary", { sessionId: asked })]);
    expect(unanswered.steps).toEqual([]);
  }, 20_000);

  it("negative (ME6, SQ2): a hand-over answered from sessions that read only people's messages carries nothing (known to hold no source), never a binding of the handing agent; a delegated trigger from them carries none either", async () => {
    const { teamId, clerk, booker, member } = await coordinated();
    const person = (agentId: string, body: string, origin = `mail:${randomUUID()}`) => w.work.receive({ teamId, agentId, sender: "user", userId: member, event: "message", reference: randomUUID(), body, origin });
    const { sessionId: told } = await person(booker.id, "Invoice 9 is booked as INV-9");
    plan("Booker", say("Noted."), say("Summary: invoice 9 is booked as INV-9."));
    await w.tick();

    const asked = await person(clerk.id, "Is invoice 9 booked?");
    plan("Clerk", call(HAND_OVER, { need: "Is invoice 9 booked?", why: "To answer the customer" }));
    await w.tick();
    const given = (await w.coordination.store.forTeam(teamId).listHandOvers()).find((h) => h.sessionId === asked.sessionId)!;
    plan("the coordinator", call("read_summary", { sessionId: told }), call("answer_hand_over", { handOverId: given.id, outcome: "answered", text: "Booked as INV-9." }), say("Answered."));
    await w.tick();
    plan("Clerk", say("Booked."), say("Summary: invoice 9 is booked as INV-9."));
    await w.tick();
    expect((await w.store.forTeam(teamId).listSessionSteps(asked.sessionId)).filter((s) => s.tool === HAND_OVER), "no step: nothing to carry").toEqual([]);
    expect(await sourcesIn(teamId, asked.sessionId), "no binding").toEqual([]);

    // Delegated from a person's message: the trigger carries an empty list, the receiving session no binding.
    const filing = await person(clerk.id, "File invoice 9");
    plan("Clerk", call(HAND_OVER, { need: "File invoice 9", why: "No filing grant" }));
    await w.tick();
    const handed = (await w.coordination.store.forTeam(teamId).listHandOvers()).find((h) => h.sessionId === filing.sessionId)!;
    plan("the coordinator", call("delegate", { handOverId: handed.id, agentId: booker.id }), say("Booker took it."));
    plan("Booker", say("Filed."), say("Summary."));
    await w.tick();
    const started = (await w.coordination.store.forTeam(teamId).findHandOver(handed.id))!;
    const [trigger] = await w.store.forTeam(teamId).listTriggers(started.toSessionId!);
    expect(trigger!.sources).toEqual([]);
    expect(await sourcesIn(teamId, started.toSessionId!)).toEqual([]);
  }, 20_000);

  it("negative (SQ2): two hand-overs from two agents delivered to one coordinator run: the other handing session counts, so an answer after it is only `in hand` when that session used what the receiving agent may not", async () => {
    const { teamId, clerk, booker } = await coordinated();
    const ledger = await connect(teamId, booker.id, "ledger");
    const clerkSide = await hostTrigger(teamId, clerk.id, `mail:${randomUUID()}`);
    const bookerSide = await hostTrigger(teamId, booker.id, `mail:${randomUUID()}`, undefined, { sources: [S("dGFzay0x")] });
    allow(clerk.id, S("dGFzay0x"));
    plan("Clerk", call(HAND_OVER, { need: "Is invoice 9 booked?", why: "To answer the customer" }));
    plan("Booker", call(HAND_OVER, { need: "Who files invoice 9?", why: "No filing grant" }));
    await w.tick();
    const handOvers = await w.coordination.store.forTeam(teamId).listHandOvers();
    const [fromClerk, fromBooker] = [handOvers.find((h) => h.sessionId === clerkSide.sessionId)!, handOvers.find((h) => h.sessionId === bookerSide.sessionId)!];
    expect(fromClerk && fromBooker).toBeTruthy();
    // Booker's session read its ledger, which Clerk holds no credential at.
    const bookerRun = (await w.store.forTeam(teamId).listRuns({ sessionId: bookerSide.sessionId })).at(-1)!;
    await w.store.forTeam(teamId).insertStep({ id: randomUUID(), runId: bookerRun.id, n: 99, kind: "tool", at: w.at.toISOString(), tool: "ledger__read_entry", toolCallId: "toolu_ledger", inputTokens: 0, outputTokens: 0, sources: [{ connection: ledger.id, agent: booker.id }] });
    const CANARY = `canary-${randomUUID()}`;
    plan(
      "the coordinator",
      call("answer_hand_over", { handOverId: fromClerk.id, outcome: "answered", text: `Booked as ${CANARY}.` }),
      call("answer_hand_over", { handOverId: fromBooker.id, outcome: "declined", text: "Nobody files it yet." }),
      say("Done."),
    );
    await w.tick();
    const coordinatorAsked = requestsOf("the coordinator");
    expect(coordinatorAsked, "one run took both").toHaveLength(3);
    expect(JSON.stringify(coordinatorAsked[0]!.body.messages)).toContain(fromBooker.id);
    plan("Clerk", say("Noted."), say("Summary."));
    plan("Booker", say("Noted."), say("Summary."));
    await w.tick();
    expect(sentTo("Clerk")).toContain(`in hand: session ${bookerSide.sessionId}`);
    expect(sentTo("Clerk")).not.toContain(CANARY);
  });
});

describe("a run and the memory service (requirement 0005, ME5)", () => {
  const fact = (text: string, sources: Source[]) => ({ fact: randomUUID(), text, about: [], kind: "fact", sources, documents: [], origin: "task:p1:t1", learnedAt: w.at.toISOString(), why: {} });
  /** The queries the service was asked. */
  const asked = () => w.memory.requests.map((r) => r.body.params.arguments.query as string);

  it("RN10 with a memory service: the summary while waiting declares the tools the run's calls declared, `recall` included, so it reads their cache", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    await hostTrigger(teamId, agent.id);
    plan("Clerk", call("ask_person", { question: "Which?" }, undefined, { input: 40_000, output: 10 }));
    await w.tick();
    w.advance(4 * 60_000);
    plan("Clerk", say("Waiting for which invoice."));
    await w.tick();
    const [first, summary] = requestsOf("Clerk");
    expect(summary).toBeDefined();
    expect(summary!.body.tools).toEqual(first!.body.tools);
    expect((summary!.body.tools as { name: string }[]).map((t) => t.name)).toContain(RECALL);
  });

  it("negative (RN9): a resumed run numbers its steps after the highest one stored, and a step whose insert failed keeps its number (a gap): never a collision", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const { sessionId } = await hostTrigger(teamId, agent.id);
    plan("Clerk", call("ask_person", { question: "Which ledger?" }));
    await w.tick();
    const run = (await w.store.forTeam(teamId).listRuns({ sessionId })).at(-1)!;
    expect(run.state).toBe("input_required");
    // A gap below the stored step, as a failed insert before this change left one.
    await inTeam(w.db, teamId, (tx) => tx.query("UPDATE steps SET n = n + 1 WHERE team_id = $1 AND run_id = $2", [teamId, run.id]));
    const [question] = await w.store.forTeam(teamId).listQuestions({ state: "open", sessionId });
    plan("Clerk", say("Ledger 4 then."), say("Summary."));
    await w.work.answer(teamId, question!.id, "someone", "Ledger 4");
    await w.tick();
    expect((await w.store.forTeam(teamId).findRun(run.id))!.state).toBe("completed");
    expect((await w.store.forTeam(teamId).listSteps(run.id)).map((s) => s.n)).toEqual([2, 3, 4]);

    // The recall step's insert fails at a run's start: the run goes on, its steps from 1.
    const fresh = await w.team({ name: "Clerk" });
    w.found = () => ({ facts: [fact("ACME invoices go to ledger 4", [])], documents: [], unassigned: [] });
    // A real failing statement: the database refuses this space's recall steps.
    await w.db.exec(`RESET ROLE; CREATE FUNCTION agent_server.refuse_recall_step() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.tool = 'recall' AND NEW.team_id = '${fresh.teamId}' THEN RAISE EXCEPTION 'recall steps refused in this test'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER refuse_recall_step BEFORE INSERT ON agent_server.steps FOR EACH ROW EXECUTE FUNCTION agent_server.refuse_recall_step(); SET ROLE app;`);
    try {
      const started = await hostTrigger(fresh.teamId, fresh.agent.id);
      plan("Clerk", say("Done."), say("Summary."));
      await w.tick();
      const [only] = await w.store.forTeam(fresh.teamId).listRuns({ sessionId: started.sessionId });
      expect(only!.state).toBe("completed");
      expect((await w.store.forTeam(fresh.teamId).listSteps(only!.id)).map((s) => s.n), "the failed insert's number left as a gap").toEqual([2, 3]);
      expect(w.logs.some((l) => l.includes("recall at a run's start failed")), "it did fail").toBe(true);
    } finally {
      await w.db.exec("RESET ROLE; DROP TRIGGER refuse_recall_step ON agent_server.steps; DROP FUNCTION agent_server.refuse_recall_step(); SET ROLE app;");
    }
  });

  it("negative (RN10): the summary while waiting numbers its step after the highest stored, never colliding with a gap", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const { sessionId } = await hostTrigger(teamId, agent.id);
    plan("Clerk", call("ask_person", { question: "Which?" }, undefined, { input: 40_000, output: 10 }));
    await w.tick();
    const run = (await w.store.forTeam(teamId).listRuns({ sessionId })).at(-1)!;
    await inTeam(w.db, teamId, (tx) => tx.query("UPDATE steps SET n = n + 1 WHERE team_id = $1 AND run_id = $2", [teamId, run.id]));
    w.advance(4 * 60_000);
    plan("Clerk", say("Waiting for which invoice."));
    await w.tick();
    expect((await w.store.forTeam(teamId).findRun(run.id))!.summary).not.toBeNull();
    expect((await w.store.forTeam(teamId).listSteps(run.id)).map((s) => [s.n, s.kind])).toEqual([
      [2, "model"],
      [3, "summary"],
    ]);
  });

  it("negative (ME5): a run's triggers are marked delivered only with the save of the transcript that holds them: a run stopped while its start's recall waits loses none, and the run claimed again reads the trigger", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    w.found = async () => (await held, { facts: [], documents: [], unassigned: [] });
    const CANARY = `canary-${randomUUID()}`;
    const { sessionId } = await hostTrigger(teamId, agent.id, undefined, { task: `Book the ACME invoices ${CANARY}` });
    const started = await w.scheduler.tick();
    for (let i = 0; i < 200 && w.memory.requests.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(w.memory.requests, "the start's recall asks the service").toHaveLength(1);
    const [run] = await w.store.forTeam(teamId).listRuns({ sessionId });
    expect(run).toMatchObject({ state: "working", transcript: null });
    expect(await w.store.forTeam(teamId).listTriggers(sessionId, { undelivered: true }), "not delivered while the recall waits").toHaveLength(1);
    // The process stops here: its run is given up (as the scheduler does for a run whose runner is gone).
    expect(await w.store.forTeam(teamId).updateRun(run!.id, run!.version, { state: "queued", queuedAt: w.at.toISOString(), sliceStartedAt: null })).toBeDefined();
    answer();
    await Promise.all(started);
    expect(await w.store.forTeam(teamId).listTriggers(sessionId, { undelivered: true }), "the stopped work delivered nothing").toHaveLength(1);

    plan("Clerk", say("Booked."), say("Summary."));
    await w.tick();
    expect(sentTo("Clerk", 0)).toContain(CANARY);
    expect((await w.store.forTeam(teamId).findRun(run!.id))!.state).toBe("completed");
    expect((await w.store.forTeam(teamId).listTriggers(sessionId))[0]!.runId).toBe(run!.id);
  });

  it("negative (ME5): `recall` with an empty query or one over 2,000 characters is a tool error and stores no recall step", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const { sessionId } = await hostTrigger(teamId, agent.id, undefined, { task: "Nothing related" });
    plan("Clerk", call(RECALL, { query: "  ", about: [] }), call(RECALL, { query: `ACME ${"x".repeat(2_000)}`, about: [] }), say("Done."), say("Summary."));
    await w.tick();
    expect(sentTo("Clerk", 1)).toContain("Not recalled: `query` is 1 to 2,000 characters.");
    expect(sentTo("Clerk", 2)).toContain("Not recalled: `query` is 1 to 2,000 characters.");
    expect(asked(), "the run's start alone").toHaveLength(1);
    expect((await w.store.forTeam(teamId).listSessionSteps(sessionId)).filter((s) => s.tool === RECALL)).toEqual([]);
  });

  it("negative (ME5): the run-start query is the trigger body's own text, sliced without a marker of ours, and for work the coordinator passes on its need alone, never the body's JSON keys", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const long = "y".repeat(30_000);
    await hostTrigger(teamId, agent.id, undefined, long);
    plan("Clerk", say("Done."), say("Summary."));
    await w.tick();
    expect(asked()).toHaveLength(1);
    expect(JSON.stringify(long).startsWith(asked()[0]!), "nothing of ours in it").toBe(true);

    await w.work.receive({ teamId, agentId: agent.id, sender: "coordinator", userId: null, event: "coordinator.started", reference: `hand-over:${randomUUID()}`, body: JSON.stringify({ need: "File invoice 7", references: [{ connection: "host", id: "bill:7" }] }), origin: `mail:${randomUUID()}` });
    plan("Clerk", say("Filed."), say("Summary."));
    await w.tick();
    expect(asked()[1]).toBe("File invoice 7");
  });
});

describe("the question about a shared note (requirement 0005, ME10)", () => {
  const SYSTEM = "Is it known?";
  const ask = (teamId: string, sessionId: string) => w.runner.noteCall(teamId, sessionId, SYSTEM, "x");
  const asked = () => w.anthropic.requests.filter((r) => JSON.stringify(r.body?.system ?? "").includes(SYSTEM));
  /** A session that has ended, its model the installation's own with `credit` for the team (none: no credit) when given. */
  async function ended(credit?: number | "none") {
    const { teamId, agent, member } = await w.team({ name: "Clerk" });
    const { sessionId } = await hostTrigger(teamId, agent.id);
    plan("Clerk", say("Done."), say("Summary."));
    await w.tick();
    await w.work.closeSession(teamId, sessionId);
    if (credit !== undefined) {
      const model = await w.instanceModels.create({ name: "Claude Sonnet", provider: "claude-api", model: MODEL, keyName: "anthropic", region: null, project: null, effort: null, cacheWindow: "5m" }, { input: 2_760_000, cacheRead: 276_000, cacheWrite: 3_450_000, output: 13_800_000 }, w.at.toISOString());
      const profile = newProfile(teamId, { name: "Fairlead", provider: "instance", model: MODEL, instanceModelId: model.id });
      const team = w.agents.forTeam(teamId);
      await (await w.profiles(teamId)).insertProfile(profile);
      await team.updateAgent(agent.id, (await team.findAgent(agent.id))!.version, { profileId: profile.id });
      if (credit !== "none") await w.credit.forTeam(teamId).setOverride(credit, w.at);
    }
    w.anthropic.reset();
    w.anthropic.requests.splice(0);
    return { teamId, agent, member, sessionId };
  }

  it("ME10: it is charged to the session's agent, with no tools and no step of the session's runs, its output limit its runs', and is cut off well before the note is tried again", async () => {
    const { teamId, sessionId } = await ended();
    const steps = (await w.store.forTeam(teamId).listSessionSteps(sessionId)).map((s) => s.id);
    const day = w.at.toISOString().slice(0, 10);
    const tokens = async () => (await w.store.forTeam(teamId).listUsage(day, day)).reduce((sum, row) => sum + row.inputTokens, 0);
    const before = await tokens();
    w.anthropic.script(say("new", { input: 3_000, output: 20 }), say("new"));
    expect(await ask(teamId, sessionId)).toBe("new");
    expect(await tokens()).toBe(before + 3_000);
    expect((await w.store.forTeam(teamId).listSessionSteps(sessionId)).map((s) => s.id)).toEqual(steps);
    expect(asked()[0]!.body.tools).toBeUndefined();
    expect(asked()[0]!.body.max_tokens, "the runner's default, as its runs'").toBe(8_192);
    const runner = createRunner({
      store: w.store,
      agents: w.agents,
      directory: w.directory,
      sealer: w.sealer,
      tools: { open: () => Promise.reject(new Error("no tools for a note")) },
      identity: { googleAccessToken: () => Promise.reject(new Error("none")), awsCredentials: () => Promise.reject(new Error("none")), azureAccessToken: () => Promise.reject(new Error("none")) },
      maxOutputTokens: 2_000,
      now: () => w.at,
      client: (choice, context) => createModelClient({ ...choice.target, baseUrl: w.anthropic.url } as typeof choice.target, context),
    });
    expect(await runner.noteCall(teamId, sessionId, SYSTEM, "x")).toBe("new");
    expect(asked()[1]!.body.max_tokens).toBe(2_000);
    expect(NOTE_DEADLINE_MS).toBeLessThan(10 * 60_000);
  });

  it("negative (ME10): an answer refused or cut off is none, though paid for; a request the provider refuses as such (a 4xx but 429) is final, one line naming the session and the status only; an outage and a 429 are tried again", async () => {
    const { teamId, sessionId } = await ended();
    const CANARY = `canary-${randomUUID()}`;
    w.anthropic.script(
      { ...say("new"), stop_reason: "max_tokens" },
      { ...say("new"), stop_reason: "refusal" },
      () => ({ status: 400, body: { type: "error", error: { type: "invalid_request_error", message: `too long ${CANARY}` } } }),
      () => ({ status: 429, body: { type: "error", error: { type: "rate_limit_error", message: "slow down" } } }),
      () => ({ status: 500, body: { type: "error", error: { type: "api_error", message: "down" } } }),
    );
    const answers = [];
    for (let i = 0; i < 5; i += 1) answers.push(await ask(teamId, sessionId));
    expect(answers).toEqual(["", "", null, undefined, undefined]);
    expect(w.logs.filter((l) => l.includes(sessionId))).toEqual([`fairlead-agent-server: the question about a shared note of session ${sessionId} was refused by the model provider (400)`]);
    expect(w.logs.join("\n")).not.toContain(CANARY);
  });

  it("negative (ME10): no call is made without credit, by a paused agent or one that is removed: the first two may ask later, the last never", async () => {
    const poor = await ended("none");
    expect(await ask(poor.teamId, poor.sessionId)).toBe(false);
    const { teamId, agent, sessionId } = await ended();
    const team = w.agents.forTeam(teamId);
    const paused = (await team.updateAgent(agent.id, (await team.findAgent(agent.id))!.version, { paused: true }))!;
    expect(await ask(teamId, sessionId)).toBe(false);
    await team.updateAgent(agent.id, paused.version, { paused: false });
    await team.removeAgent(agent.id, w.at.toISOString());
    expect(await ask(teamId, sessionId)).toBeNull();
    expect(asked()).toEqual([]);
  });

  it("negative (ME10): a call whose charge fails gives its reserve back", async () => {
    const { teamId, sessionId } = await ended(100_000_000);
    // A real failing statement: the database refuses this space's charges.
    await w.db.exec(`RESET ROLE; CREATE FUNCTION agent_server.refuse_charge() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.team_id = '${teamId}' AND NEW.spent_micros > OLD.spent_micros THEN RAISE EXCEPTION 'charges refused in this test'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER refuse_charge BEFORE UPDATE ON agent_server.credit_months FOR EACH ROW EXECUTE FUNCTION agent_server.refuse_charge(); SET ROLE app;`);
    try {
      w.anthropic.script(say("new"));
      await expect(ask(teamId, sessionId)).rejects.toThrow("charges refused in this test");
      expect(asked()).toHaveLength(1);
      expect((await inTeam(w.db, teamId, (tx) => tx.query("SELECT id FROM credit_reserves"))).rows).toEqual([]);
    } finally {
      await w.db.exec("RESET ROLE; DROP TRIGGER refuse_charge ON agent_server.credit_months; DROP FUNCTION agent_server.refuse_charge(); SET ROLE app;");
    }
  });
});
