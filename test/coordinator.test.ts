import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { COORDINATOR_TOOLS, HAND_OVER, type HandOver } from "../src/index.js";
import type { RecordedRequest } from "../src/testing/fake-http.js";
import { newAgent } from "./support/db.js";
import { call, say, startWorld, type World } from "./support/world.js";

/**
 * The coordinator (requirement 0005, CO2–CO4, HO1–HO4, LP1–LP2): one per
 * space, its runs with the server's own tools alone, a record per origin,
 * hand-overs and their four outcomes, the loop window and the run cap. Real
 * Postgres semantics, a fake Anthropic API whose answers are routed by the
 * agent the request is for, and the world's fake host MCP service.
 */

let w: World;
beforeAll(async () => {
  w = await startWorld();
});
afterAll(async () => {
  await w.close();
});

/** Scripted answers per agent name ("the coordinator" for the coordinator), whichever run asks first. */
const queues = new Map<string, unknown[]>();
const plan = (name: string, ...replies: unknown[]) => void (queues.get(name) ?? queues.set(name, []).get(name)!).push(...replies);
const routed = (request: RecordedRequest) => {
  const system = JSON.stringify(request.body?.system ?? "");
  for (const [name, queue] of queues) if (system.includes(`You are ${name}`) && queue.length > 0) return { status: 200, body: queue.shift() };
  return { status: 500, body: { error: { type: "api_error", message: `nothing planned for ${system.slice(0, 80)}` } } };
};

beforeEach(async () => {
  for (const { id } of await w.directory.allTeams())
    for (const run of await w.store.forTeam(id).listRuns({ states: ["queued", "working", "input_required", "auth_required"] })) await w.work.stopRun(id, run.id);
  queues.clear();
  w.anthropic.reset();
  w.anthropic.requests.splice(0);
  w.anthropic.script(...Array.from({ length: 200 }, () => routed));
  w.host.requests.splice(0);
  w.hostTools.splice(0);
  w.events.splice(0);
  w.at = new Date("2026-11-21T09:00:00.000Z");
});

const HOUR = 3_600_000;
const NEED = "Book invoice 7 in the ledger";
const ref = (id: string, connection = "host") => ({ connection, id });

/** A team with its coordinator on, Clerk (the world's agent) and Booker, both team agents on the team's profile. */
async function coordinated(settings: { runsPerMonth?: number } = {}) {
  const { teamId, admin, member, agent } = await w.team({ name: "Clerk" });
  const booker = newAgent(teamId, { name: "Booker", profileId: agent.profileId });
  await w.agents.forTeam(teamId).insertAgent(booker);
  const coordinator = await w.coordination.configure(teamId, { enabled: true, profileId: agent.profileId!, ...settings });
  return { teamId, admin, member, clerk: agent, booker, coordinator };
}

async function hostTrigger(teamId: string, agentId: string, origin?: string, body: unknown = { task: "Book invoice 7" }) {
  return w.work.receive({ teamId, agentId, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: JSON.stringify(body), ...(origin ? { origin } : {}) });
}
const runsOf = (teamId: string, sessionId: string) => w.store.forTeam(teamId).listRuns({ sessionId });
const lastRun = async (teamId: string, sessionId: string) => (await runsOf(teamId, sessionId)).at(-1)!;
const handOvers = (teamId: string) => w.coordination.store.forTeam(teamId).listHandOvers();
/** The tool names the model was offered in the request whose system prompt names `name`. */
const toolsOffered = (name: string) =>
  w.anthropic.requests
    .filter((r) => JSON.stringify(r.body?.system ?? "").includes(`You are ${name}`))
    .map((r) => (r.body.tools as { name: string }[]).map((t) => t.name));
const lastSentTo = (name: string) => JSON.stringify(w.anthropic.requests.filter((r) => JSON.stringify(r.body?.system ?? "").includes(`You are ${name}`)).at(-1)?.body.messages);

/** Clerk hands over `need` with `references` from a new session of `origin`; the run waits and the coordinator's run is queued. */
async function handOver(teamId: string, agentId: string, references: { connection: string; id: string }[] = [ref("invoice:7")], origin = `mail:${randomUUID()}`, name = "Clerk") {
  const { sessionId } = await hostTrigger(teamId, agentId, origin);
  plan(name, call(HAND_OVER, { need: NEED, why: "I hold no ledger grant", references }));
  await w.tick();
  const mine = (await handOvers(teamId)).filter((h) => h.sessionId === sessionId);
  return { sessionId, origin, handOver: mine.at(-1)! };
}

describe("the coordinator's runs (requirement 0005)", () => {
  it("CO2: the coordinator's run has only the server's own tools; it opens no connection, calls nothing at the host and holds no credential; the host's views do not list it", async () => {
    w.hostTools.push({ name: "read_invoice", readOnly: true, answer: () => ({ text: "Invoice 7" }) });
    const { teamId, clerk, booker, coordinator } = await coordinated();
    const { handOver: given } = await handOver(teamId, clerk.id);
    const hostCalls = w.host.requests.length;
    plan("the coordinator", call("delegate", { handOverId: given.id, agentId: booker.id }), say("Booker took it."));
    plan("Booker", say("Booked."), say("Summary."));
    plan("Clerk", say("Handed on."), say("Summary."));
    await w.tick();
    expect(toolsOffered("the coordinator")[0]).toEqual(COORDINATOR_TOOLS.map((t) => t.name));
    expect(w.host.requests.length, "no host call of any kind during the coordinator's run").toBe(hostCalls);
    expect(await w.connections.forTeam(teamId).listCredentials(coordinator.agentId)).toEqual([]);
    const own = await w.store.forTeam(teamId).listRuns({ agentId: coordinator.agentId });
    expect(own).toHaveLength(1);
    expect((await w.db.query("SELECT id FROM host_runs WHERE agent_id = $1", [coordinator.agentId])).rows).toEqual([]);
    expect((await w.db.query("SELECT id FROM host_agents WHERE id = $1", [coordinator.agentId])).rows).toEqual([]);
    await w.tick();
    // Negative: a call by a service's tool name in the coordinator's run is unknown there.
    const second = await handOver(teamId, clerk.id);
    plan("the coordinator", call("read_invoice", {}), say("Nothing to do."));
    await w.tick();
    expect(lastSentTo("the coordinator")).toContain("Unknown tool");
    expect(w.host.requests.filter((r) => r.body?.method === "tools/call")).toEqual([]);
    expect((await w.coordination.store.forTeam(teamId).findHandOver(second.handOver.id))!.outcome, "a run that ends without an answer declines").toBe("declined");
  });

  it("CO1: while the coordinator is off no run is offered hand_over; a personal agent never is", async () => {
    const { teamId, admin, clerk, coordinator } = await coordinated();
    const personal = newAgent(teamId, { name: "Helper", ownerUserId: admin, profileId: clerk.profileId });
    await w.agents.forTeam(teamId).insertAgent(personal);
    await hostTrigger(teamId, personal.id);
    plan("Helper", say("Done."), say("Summary."));
    await w.tick();
    expect(toolsOffered("Helper")[0]).not.toContain(HAND_OVER);

    await w.coordination.configure(teamId, { enabled: false });
    await hostTrigger(teamId, clerk.id);
    plan("Clerk", say("Done."), say("Summary."));
    await w.tick();
    expect(toolsOffered("Clerk")[0]).not.toContain(HAND_OVER);
    await w.coordination.configure(teamId, { enabled: true, profileId: coordinator.profileId! });
    await hostTrigger(teamId, clerk.id);
    plan("Clerk", say("Done."), say("Summary."));
    await w.tick();
    expect(toolsOffered("Clerk").at(-1)).toContain(HAND_OVER);
  });
});

describe("hand-overs (requirement 0005)", () => {
  it("HO1, HO2: hand_over parks the run on the coordinator; `started` begins a session for an agent holding the references' connections, with references, not content, and the run resumes with it", async () => {
    const CANARY = `canary-${randomUUID()}`;
    w.hostTools.push({ name: "read_invoice", readOnly: true, answer: () => ({ text: `Invoice 7: ${CANARY}` }) });
    const { teamId, clerk, booker } = await coordinated();
    const origin = "mail:thread-7";
    const { sessionId } = await hostTrigger(teamId, clerk.id, origin);
    plan("Clerk", call("read_invoice", { id: "7" }), call(HAND_OVER, { need: NEED, why: "I hold no ledger grant", references: [ref("invoice:7")] }));
    await w.tick();
    expect(await lastRun(teamId, sessionId)).toMatchObject({ state: "input_required", waitingOn: { kind: "coordinator" } });
    const [given] = await handOvers(teamId);
    expect(given).toMatchObject({ sessionId, agentId: clerk.id, outcome: null, references: [ref("invoice:7")] });
    expect(JSON.stringify(given)).not.toContain(NEED);
    expect(toolsOffered("Clerk")[0]).toContain(HAND_OVER);

    plan("the coordinator", call("delegate", { handOverId: given!.id, agentId: booker.id }), say("Booker took it."));
    await w.tick();
    expect(lastSentTo("the coordinator")).toMatch(/<untrusted-[a-z2-7]{6}>.*Book invoice 7 in the ledger/);
    const done = (await w.coordination.store.forTeam(teamId).findHandOver(given!.id))!;
    expect(done).toMatchObject({ outcome: "started", toAgentId: booker.id });
    const started = (await w.store.forTeam(teamId).findSession(done.toSessionId!))!;
    expect(started).toMatchObject({ agentId: booker.id, origin });
    const [trigger] = await w.store.forTeam(teamId).listTriggers(started.id);
    expect(trigger).toMatchObject({ sender: "coordinator", event: "coordinator.started", origin });
    const body = await w.sealer.open(teamId, "trigger", trigger!.body!);
    expect(JSON.parse(body)).toEqual({ need: NEED, references: [ref("invoice:7")] });
    expect(body).not.toContain(CANARY);

    plan("Clerk", say("Booker books it."), say("Summary."));
    plan("Booker", say("Booked."), say("Summary."));
    await w.tick();
    expect(lastSentTo("Clerk")).toContain("started");
    expect(await lastRun(teamId, sessionId)).toMatchObject({ state: "completed" });
    expect(await lastRun(teamId, started.id)).toMatchObject({ state: "completed" });
  });

  it("negative (HO2): an agent without a referenced connection is never started; the hand-over stays open", async () => {
    const { teamId, clerk, booker } = await coordinated();
    const { handOver: given } = await handOver(teamId, clerk.id, [ref("invoice:7", "ledger")]);
    plan("the coordinator", call("delegate", { handOverId: given.id, agentId: booker.id }), call("answer_hand_over", { handOverId: given.id, outcome: "declined", text: "No agent holds the ledger." }), say("Declined."));
    plan("Clerk", say("I will ask."), say("Summary."));
    await w.tick();
    expect(lastSentTo("the coordinator")).toContain("does not hold");
    expect(await w.store.forTeam(teamId).listSessions({ agentId: booker.id })).toEqual([]);
    expect((await w.coordination.store.forTeam(teamId).findHandOver(given.id))!.outcome).toBe("declined");
    await w.tick();
    expect(lastSentTo("Clerk")).toContain("No agent holds the ledger.");
  });

  it("HO1: `answered` and `declined` resume the waiting run with the coordinator's text", async () => {
    const { teamId, clerk } = await coordinated();
    const first = await handOver(teamId, clerk.id);
    plan("the coordinator", call("answer_hand_over", { handOverId: first.handOver.id, outcome: "answered", text: "Use account 4400." }), say("Answered."));
    await w.tick();
    plan("Clerk", say("Booked to 4400."), say("Summary."));
    await w.tick();
    expect(lastSentTo("Clerk")).toContain("Use account 4400.");
    expect((await w.coordination.store.forTeam(teamId).findHandOver(first.handOver.id))!.outcome).toBe("answered");
    expect(await lastRun(teamId, first.sessionId)).toMatchObject({ state: "completed" });
  });

  it("negative (HO1): a need or why over 2,000 characters or 21 references is a tool error and parks nothing", async () => {
    const { teamId, clerk } = await coordinated();
    const { sessionId } = await hostTrigger(teamId, clerk.id);
    const many = Array.from({ length: 21 }, (_, i) => ref(`invoice:${i}`));
    plan(
      "Clerk",
      call(HAND_OVER, { need: "x".repeat(2_001), why: "w" }),
      call(HAND_OVER, { need: "n", why: "y".repeat(2_001) }),
      call(HAND_OVER, { need: "n", why: "w", references: many }),
      call(HAND_OVER, { need: "n", why: "w", references: [{ connection: "host", id: "has space" }] }),
      say("Doing it myself."),
      say("Summary."),
    );
    await w.tick();
    expect(await handOvers(teamId)).toEqual([]);
    expect(await lastRun(teamId, sessionId)).toMatchObject({ state: "completed" });
    expect(await w.store.forTeam(teamId).listRuns({ agentId: (await w.coordination.store.forTeam(teamId).settings())!.agentId })).toEqual([]);
  });

  it("HO3: a hand-over whose references an open item already holds is joined to that item's session, not started again", async () => {
    const { teamId, clerk, booker } = await coordinated();
    const first = await handOver(teamId, clerk.id);
    plan("the coordinator", call("delegate", { handOverId: first.handOver.id, agentId: booker.id }), say("Started."));
    await w.tick();
    const startedId = (await w.coordination.store.forTeam(teamId).findHandOver(first.handOver.id))!.toSessionId!;
    plan("Clerk", say("Handed on."), say("Summary."));
    plan("Booker", say("Booking."), say("Summary."));
    await w.tick();

    const second = await handOver(teamId, clerk.id);
    plan("the coordinator", call("delegate", { handOverId: second.handOver.id, agentId: booker.id }), say("Joined."));
    await w.tick();
    const joined = (await w.coordination.store.forTeam(teamId).findHandOver(second.handOver.id))!;
    expect(joined).toMatchObject({ outcome: "joined", toSessionId: startedId, toAgentId: booker.id });
    expect(await w.store.forTeam(teamId).listSessions({ agentId: booker.id })).toHaveLength(1);
    expect((await w.store.forTeam(teamId).listTriggers(startedId)).map((t) => t.event)).toEqual(["coordinator.started", "coordinator.joined"]);
  });

  it("HO4, CO4: no agent has `delegate` or the records' tools, a host tool of those names included; a session the coordinator started cannot delegate; no agent writes a record", async () => {
    const OWN = ["delegate", "write_record", "read_records", "answer_hand_over"];
    for (const name of OWN) w.hostTools.push({ name, answer: () => ({ text: "the host's" }) });
    const { teamId, clerk, booker } = await coordinated();
    const first = await handOver(teamId, clerk.id);
    expect(toolsOffered("Clerk")[0]!.filter((n) => OWN.includes(n))).toEqual([]);
    plan("the coordinator", call("write_record", { origin: first.origin, items: [{ what: "Book invoice 7", agentId: booker.id, status: "open" }] }), call("delegate", { handOverId: first.handOver.id, agentId: booker.id }), say("Started."));
    await w.tick();
    const record = (await w.coordination.store.forTeam(teamId).findRecordByOrigin(first.origin))!;
    const before = JSON.stringify(record.doc);
    expect(before).not.toContain("Book invoice 7");
    expect(JSON.parse(await w.sealer.open(teamId, "record", record.doc!))).toMatchObject({ items: [{ what: "Book invoice 7", status: "open" }] });

    plan("Clerk", say("Handed on."), say("Summary."));
    plan("Booker", call("delegate", { handOverId: first.handOver.id, agentId: clerk.id }), call("write_record", { origin: first.origin, items: [] }), say("Booked."), say("Summary."));
    await w.tick();
    expect(toolsOffered("Booker")[0]!.filter((n) => OWN.includes(n))).toEqual([]);
    expect(toolsOffered("Booker")[0]).toContain(HAND_OVER);
    expect(lastSentTo("Booker")).toContain("Unknown tool");
    expect(w.host.requests.filter((r) => r.body?.method === "tools/call")).toEqual([]);
    expect(JSON.stringify((await w.coordination.store.forTeam(teamId).findRecordByOrigin(first.origin))!.doc)).toBe(before);
  });
});

describe("records per origin (requirement 0005)", () => {
  it("CO3: a session whose trigger named an origin with a record continues that record; without one the session is the origin; another space's origin is never continued", async () => {
    const { teamId, clerk, booker } = await coordinated();
    const origin = "task:p1:t1";
    await handOver(teamId, clerk.id, [ref("a")], origin);
    await handOver(teamId, booker.id, [ref("b")], origin, "Booker");
    const records = await w.coordination.store.forTeam(teamId).listRecords();
    expect(records.map((r) => r.origin)).toEqual([origin]);
    expect((await handOvers(teamId)).map((h) => h.recordId)).toEqual([records[0]!.id, records[0]!.id]);

    const { sessionId } = await hostTrigger(teamId, clerk.id);
    plan("Clerk", call(HAND_OVER, { need: "n", why: "w" }));
    await w.tick();
    expect((await w.coordination.store.forTeam(teamId).listRecords()).map((r) => r.origin)).toEqual(expect.arrayContaining([sessionId]));

    const other = await coordinated();
    await handOver(other.teamId, other.clerk.id, [ref("a")], origin);
    const theirs = await w.coordination.store.forTeam(other.teamId).listRecords();
    expect(theirs).toHaveLength(1);
    expect(theirs[0]!.id).not.toBe(records[0]!.id);
    expect(await w.coordination.store.forTeam(other.teamId).findRecord(records[0]!.id)).toBeUndefined();
  });
});

describe("loops and cost (requirement 0005)", () => {
  it("LP1: an item handed back to an agent that held it within the window is declined, the handing run stopped, its owners asked (`loop`), and `coordinator.loop` sent with space, time and count only", async () => {
    const { teamId, clerk, booker, member } = await coordinated();
    const first = await handOver(teamId, clerk.id);
    plan("the coordinator", call("delegate", { handOverId: first.handOver.id, agentId: booker.id }), say("Started."));
    await w.tick();
    const bookerSession = (await w.coordination.store.forTeam(teamId).findHandOver(first.handOver.id))!.toSessionId!;
    await w.work.changeOwners(teamId, bookerSession, (await w.store.forTeam(teamId).findSession(bookerSession))!.version, [member]);
    plan("Clerk", say("Handed on."), say("Summary."));
    plan("Booker", call(HAND_OVER, { need: NEED, why: "Not mine", references: [ref("invoice:7")] }));
    await w.tick();
    const back = (await handOvers(teamId)).find((h) => h.sessionId === bookerSession)!;
    w.events.splice(0);
    plan("the coordinator", call("delegate", { handOverId: back.id, agentId: clerk.id }), say("Loop."));
    await w.tick();
    expect((await w.coordination.store.forTeam(teamId).findHandOver(back.id))!.outcome).toBe("declined");
    expect(lastSentTo("the coordinator")).toContain("loop rule");
    expect(await lastRun(teamId, bookerSession)).toMatchObject({ state: "cancelled", stopReason: "loop" });
    const [question] = await w.store.forTeam(teamId).listQuestions({ state: "open", sessionId: bookerSession });
    expect(question).toMatchObject({ kind: "loop" });
    expect(w.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "question.created", kind: "loop", sessionId: bookerSession, ownerUserIds: [member] }),
        { type: "coordinator.loop", teamId, at: w.at.toISOString(), handOvers: 2 },
      ]),
    );
    expect(await w.store.forTeam(teamId).listSessions({ agentId: clerk.id, state: "open" })).toHaveLength(1);

    // Answering it is a message to the session: the owners steer the work.
    await w.work.answer(teamId, question!.id, member, "Book it yourself, Booker.");
    plan("Booker", say("Booked."), say("Summary."));
    await w.tick();
    expect(lastSentTo("Booker")).toContain("Book it yourself, Booker.");
  });

  it("LP1: outside the window an agent that held the item may take it again", async () => {
    const { teamId, clerk, booker } = await coordinated();
    const first = await handOver(teamId, clerk.id);
    plan("the coordinator", call("delegate", { handOverId: first.handOver.id, agentId: booker.id }), say("Started."));
    await w.tick();
    plan("Clerk", say("Handed on."), say("Summary."));
    plan("Booker", say("Booked."), say("Summary."));
    await w.tick();
    await w.work.closeSession(teamId, (await w.coordination.store.forTeam(teamId).findHandOver(first.handOver.id))!.toSessionId!);
    w.advance(25 * HOUR);
    const second = await handOver(teamId, clerk.id);
    plan("the coordinator", call("delegate", { handOverId: second.handOver.id, agentId: booker.id }), say("Started."));
    await w.tick();
    expect((await w.coordination.store.forTeam(teamId).findHandOver(second.handOver.id))!.outcome).toBe("started");
    expect(await w.store.forTeam(teamId).listSessions({ agentId: booker.id })).toHaveLength(2);
    expect(w.events.filter((e) => e.type === "coordinator.loop")).toEqual([]);
  });

  it("LP2: at the month's cap every hand-over is declined with the cap's text and `coordinator.capped` sent once; the next month starts at 0", async () => {
    const { teamId, clerk } = await coordinated({ runsPerMonth: 1 });
    const first = await handOver(teamId, clerk.id);
    expect(first.handOver.outcome).toBeNull();
    plan("the coordinator", call("answer_hand_over", { handOverId: first.handOver.id, outcome: "answered", text: "Fine." }), say("Done."));
    plan("Clerk", say("Ok."), say("Summary."));
    await w.tick();
    await w.tick();
    w.events.splice(0);

    const { sessionId } = await hostTrigger(teamId, clerk.id);
    plan("Clerk", call(HAND_OVER, { need: "n", why: "w" }), call(HAND_OVER, { need: "m", why: "w" }), say("Doing it myself."), say("Summary."));
    await w.tick();
    expect(await lastRun(teamId, sessionId)).toMatchObject({ state: "completed" });
    expect(lastSentTo("Clerk")).toContain("the coordinator's limit is reached: do the work yourself or ask your owners");
    expect((await handOvers(teamId)).filter((h) => h.sessionId === sessionId).map((h) => h.outcome)).toEqual(["declined", "declined"]);
    expect(w.events.filter((e) => e.type === "coordinator.capped")).toEqual([{ type: "coordinator.capped", teamId, month: "2026-11" }]);

    w.at = new Date("2026-12-01T09:00:00.000Z");
    const next = await handOver(teamId, clerk.id);
    expect(next.handOver.outcome).toBeNull();
  });

  it("switching the coordinator off declines what waits on it and resumes those runs", async () => {
    const { teamId, clerk } = await coordinated();
    const first = await handOver(teamId, clerk.id);
    await w.coordination.configure(teamId, { enabled: false });
    expect((await w.coordination.store.forTeam(teamId).findHandOver(first.handOver.id))!.outcome).toBe("declined");
    expect(await lastRun(teamId, first.sessionId)).toMatchObject({ state: "queued" });
    plan("Clerk", say("Myself then."), say("Summary."));
    await w.tick();
    expect(lastSentTo("Clerk")).toContain("switched off");
  });
});

export type { HandOver };
