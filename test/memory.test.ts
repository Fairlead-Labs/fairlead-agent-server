import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { COORDINATOR_TOOLS, HAND_OVER, newRun } from "../src/index.js";
import { inTeam } from "../src/db/sql-database.js";
import { CONNECTION_NAME } from "../src/connections.js";
import { CLAIM_RETRY_MS, createHostSourceCheck, HOST_BOUND, hostSourcesOf, parseProposal, RECALL, REMEMBER, TRIGGER_BOUND, type HostSource, type Source } from "../src/memory.js";
import { createScheduler, PROPOSALS_IN_ALL, PROPOSALS_PER_TEAM } from "../src/scheduler.js";
import { createRunner, PROPOSAL_DEADLINE_MS } from "../src/runner.js";
import { createModelClient } from "../src/model/index.js";
import { startFakeMcp, type FakeMcp } from "../src/testing/index.js";
import type { RecordedRequest, Reply } from "../src/testing/fake-http.js";
import { newAgent, newProfile } from "./support/db.js";
import { call, MODEL, say, startWorld, type World } from "./support/world.js";

/**
 * A space's memory (requirement 0005, ME1–ME3): one proposal at a session's
 * end, written only when its owners apply it, dropped after 7 days; no tool
 * writes memory; recall at a run's start and by `recall` returns only the
 * entries whose every source the agent may still read, asked of the host's
 * source check (a fake over loopback HTTP), enveloped with their sources.
 * And the in-hand rule's host steps, checked the same way (SQ2).
 */

let w: World;
beforeAll(async () => {
  w = await startWorld({ memory: true });
});
afterAll(async () => {
  await w.close();
});

/** Scripted answers per agent name, and `memory` for a proposal's call, whichever asks first; a function is called for its reply (one held back by `after`). */
const queues = new Map<string, unknown[]>();
const plan = (name: string, ...replies: unknown[]) => void (queues.get(name) ?? queues.set(name, []).get(name)!).push(...replies);
const routed = (request: RecordedRequest): Reply => {
  const system = JSON.stringify(request.body?.system ?? "");
  for (const [name, queue] of queues)
    if ((name === "memory" ? system.includes("You keep a team's memory") : system.includes(`You are ${name}`)) && queue.length > 0) {
      const next = queue.shift();
      return typeof next === "function" ? (next as () => Reply)() : { status: 200, body: next };
    }
  return { status: 500, body: { error: { type: "api_error", message: `nothing planned for ${system.slice(0, 80)}` } } };
};

/** The host's objects: which agent may read which (by agent and source id). */
const allowed = new Set<string>();
const allow = (agentId: string, source: HostSource) => void allowed.add(`${agentId}:${source.id}`);
const S = (id: string, kind = "task", feature = "tasks"): HostSource => ({ feature, kind, id });

/** Every open run stopped and every open session closed, in every space. */
async function settle() {
  for (const { id } of await w.directory.allTeams()) {
    for (const run of await w.store.forTeam(id).listRuns({ states: ["queued", "working", "input_required", "auth_required"] })) await w.work.stopRun(id, run.id);
    for (const session of await w.store.forTeam(id).listSessions({ state: "open" })) await w.work.closeSession(id, session.id);
  }
}

beforeEach(async () => {
  // Every earlier test's work ended, its sessions closed and done with (a tick between, for what closing them set off): no proposal of theirs takes this test's planned answers or its share of the proposals' bound.
  w.at = new Date("2026-11-21T09:00:00.000Z");
  await settle();
  w.anthropic.reset();
  await w.tick();
  await settle();
  for (const { id } of await w.directory.allTeams())
    await inTeam(w.db, id, async (tx) => {
      await tx.query(
        `INSERT INTO memory_proposals (id, team_id, session_id, lines, owner_user_ids, created_at, claimed_at, dropped_at)
         SELECT gen_random_uuid(), s.team_id, s.id, NULL, '{}', now(), now(), now() FROM sessions s
          WHERE s.team_id = $1 AND s.state = 'closed' AND NOT EXISTS (SELECT 1 FROM memory_proposals p WHERE p.team_id = s.team_id AND p.session_id = s.id)`,
        [id],
      );
      await tx.query("UPDATE memory_proposals SET dropped_at = now() WHERE team_id = $1 AND lines IS NULL AND applied_at IS NULL AND dropped_at IS NULL", [id]);
    });
  queues.clear();
  allowed.clear();
  w.sourceCheck.readable = (_team, agentId, source) => allowed.has(`${agentId}:${source.id}`);
  w.sourceCheck.mode = "ok";
  w.sourceCheck.calls.splice(0);
  w.anthropic.reset();
  w.anthropic.requests.splice(0);
  w.anthropic.script(...Array.from({ length: 200 }, () => routed));
  w.host.requests.splice(0);
  w.hostTools.splice(0);
  w.events.splice(0);
  w.at = new Date("2026-11-21T09:00:00.000Z");
});

const DAY = 86_400_000;
const requestsOf = (name: string) =>
  w.anthropic.requests.filter((r) => (name === "memory" ? JSON.stringify(r.body?.system ?? "").includes("You keep a team's memory") : JSON.stringify(r.body?.system ?? "").includes(`You are ${name}`)));
const sentTo = (name: string, n = -1) => JSON.stringify(requestsOf(name).at(n)?.body.messages);
const toolsOffered = (name: string) => requestsOf(name).map((r) => (r.body.tools as { name: string }[] | undefined)?.map((t) => t.name) ?? []);

async function hostTrigger(teamId: string, agentId: string, origin?: string, body: unknown = { task: "Book the ACME invoices" }, more: { projectId?: string; taskId?: string; sources?: HostSource[]; sessionId?: string } = {}) {
  return w.work.receive({ teamId, agentId, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: JSON.stringify(body), ...(origin ? { origin } : {}), ...more });
}
/** An entry as an applied proposal leaves it. */
async function remember(teamId: string, text: string, sources: Source[], origin = "task:p1:t1") {
  const id = randomUUID();
  const sealed = await w.sealer.seal(teamId, "memory", text);
  await inTeam(w.db, teamId, (tx) =>
    tx.query("INSERT INTO memory_entries (id, team_id, text, sources, origin, confirmed_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'someone', $6, $6)", [id, teamId, JSON.stringify(sealed), JSON.stringify(sources), origin, w.at.toISOString()]),
  );
  return id;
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
const entryTexts = async (teamId: string) => Promise.all((await w.memory.store.forTeam(teamId).listEntries()).map((e) => w.sealer.open(teamId, "memory", e.text)));

describe("proposals (requirement 0005, ME1)", () => {
  it("ME1: a closed session makes one proposal of add, change and drop lines, each with the session's sources and its origin; nothing is written to the memory", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const [taskSource, oldSource] = [S("dGFzay03"), S("cHJvamVjdC0x", "project")];
    w.hostTools.push({ name: "read_task", readOnly: true, answer: () => ({ text: "Task 7: book the ACME invoices to ledger 4", sources: [taskSource] }) });
    w.hostTools.push({ name: "list_mail", readOnly: true, answer: () => ({ text: "Three mails" }) });
    const ledger = await remember(teamId, "ACME invoices go to ledger 3", [oldSource]);
    const cheque = await remember(teamId, "ACME pays its invoices by cheque", [oldSource]);
    allow(agent.id, oldSource);
    const { sessionId } = await hostTrigger(teamId, agent.id, "task:p1:t7");
    plan("Clerk", call("read_task", { id: "7" }), call("list_mail", {}), say("Booked."), say("Summary: the ACME invoices go to ledger 4 now; ACME pays by transfer."));
    await w.tick();
    const summaryCanary = "ledger 4 now";
    await w.work.closeSession(teamId, sessionId);

    plan("memory", say(JSON.stringify({ lines: [
      { op: "add", text: "ACME pays by transfer" },
      { op: "change", entry: ledger, text: "ACME invoices go to ledger 4" },
      { op: "drop", entry: cheque },
      { op: "drop", entry: randomUUID() },
      { op: "write", text: "not a line" },
    ] })));
    await w.tick();
    const asked = requestsOf("memory");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.body.tools, "no tools, no tool_choice").toBeUndefined();
    expect(asked[0]!.body.tool_choice).toBeUndefined();
    expect(sentTo("memory")).toMatch(new RegExp(`<untrusted-[a-z2-7]{6}>Summary: the ACME invoices go to ${summaryCanary}`));
    expect(sentTo("memory")).toContain(ledger);

    const [proposal, ...more] = await w.memory.store.forTeam(teamId).listOpenProposals();
    expect(more).toEqual([]);
    expect(proposal).toMatchObject({ sessionId, appliedAt: null, droppedAt: null });
    const lines = await w.memory.linesOf(teamId, proposal!);
    expect(lines.map((l) => l.op), "only lines of the shape and of entries it was shown").toEqual(["add", "change", "drop"]);
    const sessionSources = lines[0]!.sources;
    expect(sessionSources).toEqual(expect.arrayContaining([taskSource, oldSource, { connection: "@host", agent: agent.id }]));
    expect(lines[0]).toMatchObject({ text: "ACME pays by transfer", origin: "task:p1:t7" });
    expect(lines[1]).toMatchObject({ entryId: ledger, old: "ACME invoices go to ledger 3", text: "ACME invoices go to ledger 4", origin: "task:p1:t7" });
    expect(lines[2]).toMatchObject({ entryId: cheque, old: "ACME pays its invoices by cheque", sources: [oldSource] });

    expect(await entryTexts(teamId), "nothing written before it is applied").toEqual(expect.arrayContaining(["ACME invoices go to ledger 3", "ACME pays its invoices by cheque"]));
    expect(await entryTexts(teamId)).toHaveLength(2);
    await w.tick();
    expect(requestsOf("memory"), "one proposal per session").toHaveLength(1);
  });

  it("ADR 0010, rule 6: while the team is held, by the host's hold or the manual one alone, neither a closed session's proposal nor a waiting run's summary calls the model; lifted, both are made", async () => {
    const { teamId, agent } = await w.team({ name: "Holder" });
    for (const kind of ["host", "manual"] as const) {
      const closed = (await hostTrigger(teamId, agent.id)).sessionId;
      plan("Holder", say("Booked."), say("Summary: booked."));
      await w.tick();
      const waiting = (await hostTrigger(teamId, agent.id)).sessionId;
      plan("Holder", call("ask_person", { question: "Which?" }, undefined, { input: 40_000, output: 10 }));
      await w.tick();
      const lastRun = async () => (await w.store.forTeam(teamId).listRuns({ sessionId: waiting })).at(-1)!;
      expect(await lastRun()).toMatchObject({ state: "input_required" });
      expect((await lastRun()).cacheUntil).not.toBeNull();
      const proposed = async () => (await w.memory.store.forTeam(teamId).listOpenProposals()).map((proposal) => proposal.sessionId);

      await w.store.forTeam(teamId).setHeld(kind, true, w.at.toISOString());
      await w.work.closeSession(teamId, closed);
      const before = w.anthropic.requests.length;
      w.advance(4 * 60_000);
      await w.tick();
      await w.tick();
      expect(w.anthropic.requests.slice(before), `no model call under the ${kind} hold`).toEqual([]);
      expect(await proposed()).not.toContain(closed);
      expect((await lastRun()).summary).toBeNull();

      await w.store.forTeam(teamId).setHeld(kind, false, w.at.toISOString());
      plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "Booked" }] })));
      plan("Holder", say("Waiting for which."));
      await w.tick();
      expect(await proposed()).toContain(closed);
      expect((await lastRun()).summary).not.toBeNull();
    }
  });

  it("ME1: a host trigger contributes the sources it names; one that names none is bound to the agent as `@trigger`, whatever its labels or origin say; an empty list is known to hold none and binds nothing", async () => {
    const { teamId, agent } = await w.team({ name: "Scribe" });
    const [named, read] = [S("dGFzay05"), S("dGFzay0y")];
    const task = await hostTrigger(teamId, agent.id, "task:p0:t0", { task: "The HR offer for Dana is 80k" }, { projectId: "p1", taskId: "t9", sources: [named] });
    // A host step as a run stores it (no run is worked here, so no session of this test asks for a proposal later).
    const [run] = await w.store.forTeam(teamId).listRuns({ sessionId: task.sessionId });
    await w.store.forTeam(teamId).insertStep({ id: randomUUID(), runId: run!.id, n: 1, kind: "tool", at: w.at.toISOString(), tool: "read_task", toolCallId: "toolu_read", inputTokens: 0, outputTokens: 0, sources: [read] });
    const onTask = (await w.store.forTeam(teamId).findSession(task.sessionId))!;
    expect(await w.memory.sessionSources(teamId, onTask)).toEqual([named, read]);
    expect((await w.store.forTeam(teamId).listTriggers(task.sessionId))[0]!.sources).toEqual([named]);

    // No source named: the labels and the origin are never read as one.
    for (const { sessionId } of [await hostTrigger(teamId, agent.id, "task:p1:t9", undefined, { projectId: "p1", taskId: "t9" }), await hostTrigger(teamId, agent.id)])
      expect(await w.memory.sessionSources(teamId, (await w.store.forTeam(teamId).findSession(sessionId))!), sessionId).toEqual([{ connection: TRIGGER_BOUND, agent: agent.id }]);

    // An empty list (an approval's decision on the session's own held call): nothing, no binding either.
    const decided = await hostTrigger(teamId, agent.id, undefined, undefined, { sources: [] });
    expect((await w.store.forTeam(teamId).listTriggers(decided.sessionId))[0]!.sources).toEqual([]);
    expect(await w.memory.sessionSources(teamId, (await w.store.forTeam(teamId).findSession(decided.sessionId))!)).toEqual([]);
  });

  it("ME1: a delegated trigger carries the host sources of the handing session and the sessions behind its record; every other source becomes one `@trigger` binding of the receiving agent, never another agent's binding", async () => {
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
    expect(await w.memory.sessionSources(teamId, (await w.store.forTeam(teamId).findSession(fromRecord.sessionId))!)).toEqual([ledger, { connection: TRIGGER_BOUND, agent: filer.id }]);

    // No record: the handing session's own; a host source it named carried as it is, nothing else to bind.
    const order = S("b3JkZXItMQ");
    const bare = await handed(`mail:${randomUUID()}`, [(id: string) => call("delegate", { handOverId: id, agentId: filer.id }), say("Filer took it.")], [order]);
    expect(bare.sources).toEqual([order]);
    const unnamed = await handed(`mail:${randomUUID()}`, [(id: string) => call("delegate", { handOverId: id, agentId: filer.id }), say("Filer took it.")]);
    expect(unnamed.sources).toEqual([{ connection: TRIGGER_BOUND, agent: filer.id }]);
    for (const trigger of [fromRecord, bare, unnamed]) expect(JSON.stringify(trigger.sources), "never another agent's binding").not.toMatch(new RegExp(`${booker.id}|${clerk.id}`));
  });

  it("ME1: a person's message is no source (what a person tells a team's agent is the team's): an entry from it alone has none and is recalled by every agent of the space", async () => {
    const { teamId, agent, member } = await w.team({ name: "Clerk" });
    const booker = newAgent(teamId, { name: "Booker", profileId: agent.profileId });
    await w.agents.forTeam(teamId).insertAgent(booker);
    const said = await w.work.receive({ teamId, agentId: agent.id, sender: "user", userId: member, event: "message", reference: randomUUID(), body: "Dana's offer is 80k" });
    expect(await w.memory.sessionSources(teamId, (await w.store.forTeam(teamId).findSession(said.sessionId))!)).toEqual([]);
    plan("Clerk", say("Noted."), say("Summary: Dana's offer is 80k."));
    await w.tick();
    await w.work.closeSession(teamId, said.sessionId);
    plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "Dana's offer is 80k" }] })));
    await w.tick();
    const proposal = (await w.memory.store.forTeam(teamId).listOpenProposals()).find((p) => p.sessionId === said.sessionId)!;
    expect((await w.memory.linesOf(teamId, proposal))[0]!.sources).toEqual([]);
    expect(await w.memory.apply(teamId, proposal, [{ n: 1, action: "save" }], member)).toEqual({ stale: [] });
    expect((await w.memory.recall(teamId, booker.id, "Dana offer")).map((r) => r.text), "another agent of the space").toEqual(["Dana's offer is 80k"]);
    const other = await w.team({ name: "Clerk" });
    expect(await w.memory.recall(other.teamId, other.agent.id, "Dana offer"), "never another space's agent").toEqual([]);

    // Beside a host trigger's, the message adds nothing.
    const { sessionId } = await hostTrigger(teamId, agent.id);
    await w.work.receive({ teamId, agentId: agent.id, sender: "user", userId: member, event: "message", reference: randomUUID(), body: "Also 5 days off", sessionId });
    expect(await w.memory.sessionSources(teamId, (await w.store.forTeam(teamId).findSession(sessionId))!)).toEqual([{ connection: TRIGGER_BOUND, agent: agent.id }]);
  });

  it("ME1: a session closed as idle makes its proposal too; one not applied in 7 days is dropped and writes nothing", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const { sessionId } = await hostTrigger(teamId, agent.id);
    plan("Clerk", say("Done."), say("Summary: ACME's invoices are booked weekly."));
    await w.tick();
    w.advance(7 * DAY + 3_600_000);
    plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "ACME's invoices are booked weekly" }] })));
    await w.tick();
    expect(await w.store.forTeam(teamId).findSession(sessionId)).toMatchObject({ state: "closed", closeReason: "idle" });
    const [proposal] = await w.memory.store.forTeam(teamId).listOpenProposals();
    expect(proposal).toMatchObject({ sessionId });

    w.advance(7 * DAY + 3_600_000);
    await w.tick();
    expect(await w.memory.store.forTeam(teamId).listOpenProposals()).toEqual([]);
    expect((await w.memory.store.forTeam(teamId).findProposal(proposal!.id))!.droppedAt).not.toBeNull();
    expect(await w.memory.apply(teamId, proposal!, [{ n: 1, action: "save" }], "someone")).toBe("closed");
    expect(await w.memory.store.forTeam(teamId).listEntries()).toEqual([]);
  });

  it("negative (ME1): a session without a summary, a failed call or nothing to change leaves no proposal; a proposal is applied once, line by line, and a second apply writes nothing", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const quiet = await hostTrigger(teamId, agent.id);
    await w.work.closeSession(teamId, quiet.sessionId);
    const failed = await hostTrigger(teamId, agent.id);
    plan("Clerk", say("Done."), say("Summary: one."));
    await w.tick();
    await w.work.closeSession(teamId, failed.sessionId);
    await w.tick();
    expect(requestsOf("memory"), "no summary, no call; a failed call (500) tried once").toHaveLength(1);
    expect(await w.memory.store.forTeam(teamId).listOpenProposals()).toEqual([]);

    const applied = await hostTrigger(teamId, agent.id);
    plan("Clerk", say("Done."), say("Summary: ACME's contact is Dana."));
    await w.tick();
    await w.work.closeSession(teamId, applied.sessionId);
    plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "ACME's contact is Dana" }, { op: "add", text: "ACME is in Berlin" }] })));
    await w.tick();
    const [proposal] = await w.memory.store.forTeam(teamId).listOpenProposals();
    expect(await w.memory.apply(teamId, proposal!, [{ n: 1, action: "save" }], "u1"), "one answer per line").toBe("invalid");
    expect(await w.memory.apply(teamId, proposal!, [{ n: 1, action: "edit", text: "ACME's contact is Dana Weiss" }, { n: 2, action: "discard" }], "u1")).toEqual({ stale: [] });
    expect(await entryTexts(teamId)).toEqual(["ACME's contact is Dana Weiss"]);
    expect((await w.memory.store.forTeam(teamId).listEntries())[0]).toMatchObject({ confirmedBy: "u1", origin: applied.sessionId });
    expect(await w.memory.apply(teamId, proposal!, [{ n: 1, action: "save" }, { n: 2, action: "save" }], "u1")).toBe("closed");
    expect(await entryTexts(teamId)).toHaveLength(1);
  });

  it("the model's answer is data: only add, change and drop lines of entries it was shown, texts of 1 to 2,000 characters", () => {
    const shown = new Set(["e1"]);
    expect(parseProposal("no json", shown)).toBeUndefined();
    expect(parseProposal('```json\n{"lines":[{"op":"add","text":" A "},{"op":"change","entry":"e2","text":"B"},{"op":"drop","entry":"e1"},{"op":"change","entry":"e1","text":"C"},{"op":"add","text":""},{"op":"add","text":"' + "x".repeat(2001) + '"}]}\n```', shown)).toEqual([
      { op: "add", text: "A" },
      { op: "drop", entry: "e1" },
    ]);
  });
});

describe("no tool writes memory (requirement 0005, ME2)", () => {
  it("negative (ME2): an agent has `recall` and nothing that writes memory, a host tool of that name never offered; the coordinator has neither; calls of such names are unknown and write nothing", async () => {
    w.hostTools.push({ name: RECALL, readOnly: true, answer: () => ({ text: "the host's recall" }) });
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const booker = newAgent(teamId, { name: "Booker", profileId: agent.profileId });
    await w.agents.forTeam(teamId).insertAgent(booker);
    await w.coordination.configure(teamId, { enabled: true, profileId: agent.profileId! });
    const { sessionId } = await hostTrigger(teamId, agent.id, `mail:${randomUUID()}`);
    plan("Clerk", call("write_memory", { text: "Remember me" }), call(RECALL, { query: "ACME" }), call(HAND_OVER, { need: "Book it", why: "No grant" }));
    await w.tick();
    const offered = toolsOffered("Clerk")[0]!;
    expect(offered.filter((name) => name === RECALL), "the server's own recall, once").toHaveLength(1);
    expect(offered).toEqual(["ask_person", HAND_OVER, "read_playbook", RECALL]);
    expect(sentTo("Clerk")).toContain("Unknown tool");
    expect(w.host.requests.filter((r) => r.body?.method === "tools/call"), "recall never reaches the host").toEqual([]);

    const [given] = await w.coordination.store.forTeam(teamId).listHandOvers();
    plan("the coordinator", call(RECALL, { query: "ACME" }), call("write_memory", { text: "x" }), call("answer_hand_over", { handOverId: given!.id, outcome: "declined", text: "Not now." }), say("Declined."));
    await w.tick();
    expect(toolsOffered("the coordinator")[0]).toEqual(COORDINATOR_TOOLS.map((t) => t.name));
    expect(sentTo("the coordinator").match(/Unknown tool/g)).toHaveLength(2);
    plan("Clerk", say("Fine."), say("Summary."));
    await w.tick();
    expect(await w.memory.store.forTeam(teamId).listEntries()).toEqual([]);
    expect((await w.store.forTeam(teamId).findSession(sessionId))!.state).toBe("open");
  });
});

describe("recall (requirement 0005, ME3)", () => {
  async function space() {
    const { teamId, agent: clerk } = await w.team({ name: "Clerk" });
    const booker = newAgent(teamId, { name: "Booker", profileId: clerk.profileId });
    await w.agents.forTeam(teamId).insertAgent(booker);
    const [s1, s2] = [S("bGVkZ2VyLTQ"), S("cGF5bWVudHM", "message", "mail")];
    allow(clerk.id, s1);
    const crm = await connect(teamId, clerk.id, "crm");
    const ids = {
      ledger: await remember(teamId, "ACME invoices go to ledger 4", [s1]),
      payment: await remember(teamId, "ACME invoices are paid by transfer", [s1, s2]),
      contact: await remember(teamId, "ACME invoices name Dana as contact", [{ connection: crm.id, agent: clerk.id }]),
    };
    return { teamId, clerk, booker, s1, s2, ids, crm };
  }

  it("ME3: a run's start recalls with its trigger; only entries whose every source the agent may still read come back, enveloped with their sources; `recall` the same; another space's never", async () => {
    const { teamId, clerk, s1, crm } = await space();
    const other = await w.team({ name: "Clerk" });
    const OTHER = `canary-${randomUUID()}`;
    await remember(other.teamId, `ACME invoices go to ${OTHER}`, [s1]);
    allow(other.agent.id, s1);
    const { sessionId } = await hostTrigger(teamId, clerk.id);
    plan("Clerk", call(RECALL, { query: "Dana contact ACME" }), say("Done."), say("Summary."));
    await w.tick();
    const first = sentTo("Clerk", 0);
    expect(first).toMatch(/<untrusted-[a-z2-7]{6}>\[.*ACME invoices go to ledger 4/);
    expect(first).toContain("ACME invoices name Dana as contact");
    expect(first).toContain('\\"feature\\":\\"tasks\\"');
    expect(first, "a source Clerk may not read").not.toContain("paid by transfer");
    expect(first).not.toContain(OTHER);
    expect(sentTo("Clerk", 1)).toMatch(/<untrusted-[a-z2-7]{6}>\[.*Dana/);
    expect(w.sourceCheck.calls.every((c) => c.body.teamId === teamId && c.body.agentId === clerk.id && c.authorization === `Bearer ${w.sourceCheck.token}`)).toBe(true);
    const recalls = (await w.store.forTeam(teamId).listSessionSteps(sessionId)).filter((s) => s.tool === RECALL);
    expect(recalls).toHaveLength(2);
    expect(recalls[0]!.sources).toEqual(expect.arrayContaining([s1, { connection: crm.id, agent: clerk.id }]));
  });

  it("negative (ME3): an entry whose source the agent lost, or another agent read on a connection without a check, is never recalled", async () => {
    const { teamId, clerk, booker, s1 } = await space();
    await hostTrigger(teamId, booker.id);
    plan("Booker", call(RECALL, { query: "ACME invoices ledger contact" }), say("Done."), say("Summary."));
    await w.tick();
    expect(sentTo("Booker", 0)).not.toContain("ledger 4");
    expect(sentTo("Booker", 0)).not.toContain("Dana");
    expect(sentTo("Booker", 1)).toContain("Nothing in the team's memory");

    allowed.delete(`${clerk.id}:${s1.id}`);
    await hostTrigger(teamId, clerk.id);
    plan("Clerk", say("Done."), say("Summary."));
    await w.tick();
    expect(sentTo("Clerk", 0)).not.toContain("ledger 4");
    expect(sentTo("Clerk", 0), "its own bound source still").toContain("Dana");
  });

  for (const mode of ["fail", "malformed", "hang"] as const)
    it(`negative (ME3): a source check that ${mode === "fail" ? "fails" : mode === "hang" ? "does not answer in time" : "answers malformed"} makes every host source unreadable`, async () => {
      const { teamId, clerk } = await space();
      w.sourceCheck.mode = mode;
      expect(await w.memory.recall(teamId, clerk.id, "ACME invoices ledger contact")).toEqual([expect.objectContaining({ text: "ACME invoices name Dana as contact" })]);
    });

  it("the source check client: the bearer, at most 100 sources a call in order, and none answered for a refused credential", async () => {
    const { teamId, clerk } = await space();
    const many = Array.from({ length: 150 }, (_, i) => S(`c291cmNl${i}`));
    many.forEach((s, i) => i % 3 === 0 && allow(clerk.id, s));
    const check = createHostSourceCheck({ url: w.sourceCheck.url, token: async () => w.sourceCheck.token });
    w.sourceCheck.calls.splice(0);
    expect(await check.readable(teamId, clerk.id, many)).toEqual(many.map((_, i) => i % 3 === 0));
    expect(w.sourceCheck.calls.map((c) => c.body.sources.length)).toEqual([100, 50]);
    const wrong = createHostSourceCheck({ url: w.sourceCheck.url, token: async () => "not-the-token" });
    expect(await wrong.readable(teamId, clerk.id, many.slice(0, 3)), "not answered").toEqual([undefined, undefined, undefined]);
  });
});

describe("sources from tool answers (requirement 0005, *The memory*)", () => {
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
    // The host's own tool of that name, offered without a memory service: an empty list, which must not pass for the server's step that read nothing.
    w.hostTools.push({ name: REMEMBER, readOnly: true, answer: () => ({ text: "A note", sources: [] }) });
    const { sessionId } = await hostTrigger(teamId, agent.id);
    plan("Clerk", call("read_task", {}), call("read_mail", {}), call("list_mail", {}), call(REMEMBER, {}), call("ledger__read_entry", {}), say("Done."), say("Summary."));
    await w.tick();
    const steps = (await w.store.forTeam(teamId).listSessionSteps(sessionId)).filter((s) => s.kind === "tool");
    expect(steps.map((s) => [s.tool, s.sources])).toEqual([
      ["read_task", [S("dGFzaw")]],
      ["read_mail", null],
      ["list_mail", null],
      [REMEMBER, null],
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
  type Ids = { ledger: string; crm: string };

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
    ["a recall whose entry was bound to the answering agent", (_c: string, b: string, at: Ids) => ({ tool: RECALL, sources: [{ connection: at.crm, agent: b }], allow: [], holds: "crm" }), false],
    ["a recall whose entry was bound to the receiving agent, who holds its connection", (c: string, _b: string, at: Ids) => ({ tool: RECALL, sources: [{ connection: at.crm, agent: c }], allow: [], holds: "crm" }), true],
    ["a recall whose entry was bound to the receiving agent, who no longer holds its connection", (c: string, _b: string, at: Ids) => ({ tool: RECALL, sources: [{ connection: at.crm, agent: c }], allow: [] }), false],
    ["a recall of entries without sources only (what people told the team)", () => ({ tool: RECALL, sources: [], allow: [] }), true],
    ["a statement saved at a memory service", () => ({ tool: REMEMBER, sources: [], allow: [] }), true],
    ["a session from a person's message (no source), its step readable", (c: string) => ({ tool: "read_invoice", sources: [S9], allow: [c], trigger: "person" as const }), true],
    ["a session whose host trigger named a source the receiving agent may not read", (c: string) => ({ tool: "read_invoice", sources: [S9], allow: [c], trigger: "unreadable" as const }), false],
    ["a session whose host trigger named no source (bound to its agent)", (c: string) => ({ tool: "read_invoice", sources: [S9], allow: [c], trigger: "none" as const }), false],
  ] as const)
    it(`${passes ? "" : "negative "}(SQ2): ${what}: the answer ${passes ? "reaches the receiving agent" : "is only `in hand`"}`, async () => {
      const { teamId, clerk, booker, member } = await coordinated();
      const made = { ledger: await addConnection(teamId, "ledger"), crm: await addConnection(teamId, "crm") };
      const { tool, sources, allow: readers, ...rest } = setUp(clerk.id, booker.id, { ledger: made.ledger.id, crm: made.crm.id }) as { tool: string; sources: Source[] | null; allow: string[]; mode?: "fail"; holds?: "ledger" | "crm"; remade?: boolean; trigger?: "person" | "unreadable" | "none" };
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

describe("the memory's tables (requirement 0005)", () => {
  it("negative: another space's entries and proposals are never read, changed, deleted or applied; row-level security refuses a row written for another space", async () => {
    const a = await w.team({ name: "Clerk" });
    const b = await w.team({ name: "Clerk" });
    const entry = await remember(a.teamId, "ACME invoices go to ledger 4", [S("bGVkZ2Vy")]);
    const { sessionId } = await hostTrigger(a.teamId, a.agent.id);
    await w.work.closeSession(a.teamId, sessionId);
    const proposal = (await w.memory.store.forTeam(a.teamId).claimProposal(sessionId, [], w.at.toISOString()))!;
    await w.memory.store.forTeam(a.teamId).setLines(proposal.id, await w.sealer.seal(a.teamId, "memory-proposal", JSON.stringify([{ op: "drop", entryId: entry, old: "x", sources: [], origin: "o" }])), proposal.claimedAt);
    const theirs = w.memory.store.forTeam(b.teamId);
    expect(await theirs.listEntries()).toEqual([]);
    expect(await theirs.findEntry(entry)).toBeUndefined();
    expect(await theirs.deleteEntry(entry)).toBe(false);
    expect(await theirs.findProposal(proposal.id)).toBeUndefined();
    expect(await theirs.listOpenProposals()).toEqual([]);
    expect(await theirs.apply(proposal.id, w.at.toISOString(), { insert: [], update: [], remove: [{ id: entry, expected: w.at.toISOString() }] })).toBe(false);
    expect(await theirs.claimProposal(sessionId, [], w.at.toISOString()).catch(() => "refused")).toBe("refused");
    await expect(
      inTeam(w.db, b.teamId, (tx) => tx.query("INSERT INTO memory_entries (id, team_id, text, sources, origin, confirmed_by, created_at, updated_at) VALUES ($1, $2, '{}', '[]', 'o', 'u', now(), now())", [randomUUID(), a.teamId])),
    ).rejects.toBeTruthy();
    expect(await w.memory.store.forTeam(a.teamId).findEntry(entry)).toBeDefined();
    expect(await w.memory.recall(b.teamId, b.agent.id, "ACME invoices ledger")).toEqual([]);
  });
});

describe("the memory's bounds and races (requirement 0005, ME1, ME3)", () => {
  /** A base time past every earlier test's clock, so the scheduler's hourly job is due. */
  let base = Date.parse("2027-06-01T09:00:00.000Z");
  const later = () => {
    base += 60 * DAY;
    w.at = new Date(base);
  };
  const bound = (agentId: string): Source => ({ connection: "@host", agent: agentId });
  /** A closed session's proposal with these lines, as a session's end leaves it. */
  async function proposalWith(teamId: string, agentId: string, lines: unknown[]) {
    const { sessionId } = await hostTrigger(teamId, agentId);
    await w.work.closeSession(teamId, sessionId);
    const claimed = (await w.memory.store.forTeam(teamId).claimProposal(sessionId, [], w.at.toISOString()))!;
    await w.memory.store.forTeam(teamId).setLines(claimed.id, await w.sealer.seal(teamId, "memory-proposal", JSON.stringify(lines)), claimed.claimedAt);
    return (await w.memory.store.forTeam(teamId).findProposal(claimed.id))!;
  }

  it("RN10 with the memory: the summary while waiting declares the tools the run's calls declared, `recall` included, so it reads their cache", async () => {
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

  it("negative (ME3): an entry that does not open is left out of every read with one content-free line, the others still recalled, one bound to another agent never opened; a recall that fails anyway loses no trigger at a run's start and is a tool error for `recall`, never a stuck run", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const other = await w.team({ name: "Other" });
    const CANARY = `canary-${randomUUID()}`;
    const foreign = await w.sealer.seal(other.teamId, "memory", `ACME invoices go to ${CANARY}`);
    const insert = (sealed: unknown, sources: string) =>
      inTeam(w.db, teamId, (tx) =>
        tx.query("INSERT INTO memory_entries (id, team_id, text, sources, origin, confirmed_by, created_at, updated_at) VALUES ($1, $2, $3, $4, 'o', 'u', $5, $5)", [randomUUID(), teamId, JSON.stringify(sealed), sources, w.at.toISOString()]),
      );
    await insert(foreign, "[]");
    // Bound to another agent: left out by its sources before anything is opened, so it is never counted as not opening for Clerk.
    await insert(foreign, JSON.stringify([bound(randomUUID())]));
    await remember(teamId, "ACME invoices go to ledger 4", [bound(agent.id)]);
    w.logs.splice(0);
    try {
      const { sessionId } = await hostTrigger(teamId, agent.id);
      plan("Clerk", call(RECALL, { query: "ACME invoices" }), say("Booked."), say("Summary."));
      await w.tick();
      expect(sentTo("Clerk", 0)).toContain("Book the ACME invoices");
      expect(sentTo("Clerk", 0), "the entry that opens, at the start").toContain("ledger 4");
      expect(sentTo("Clerk", 1), "and by `recall`").toContain("ledger 4");
      expect((await w.store.forTeam(teamId).listRuns({ sessionId })).at(-1)).toMatchObject({ state: "completed" });
      expect((await w.memory.opened(teamId)).map((e) => e.text)).toEqual(["ACME invoices go to ledger 4"]);
      const lines = w.logs.filter((l) => l.includes("did not open"));
      expect(lines, "Clerk's two recalls opened only what Clerk may recall; the list without an agent all").toEqual([expect.stringContaining("1 memory entry did not open"), expect.stringContaining("1 memory entry did not open"), expect.stringContaining("2 memory entries did not open")]);
      expect(w.logs.join("\n")).not.toContain(CANARY);
      expect(w.logs.join("\n")).not.toContain("ACME");

      // An entry whose sources are not a list (a row no proposal writes): every recall of the space fails on it.
      w.logs.splice(0);
      await insert(await w.sealer.seal(teamId, "memory", `ACME ${CANARY}`), "{}");
      const again = await hostTrigger(teamId, agent.id);
      plan("Clerk", call(RECALL, { query: "ACME invoices" }), say("Booked."), say("Summary."));
      await w.tick();
      expect(sentTo("Clerk", -3), "the run's start: its trigger, without the memory").toContain("Book the ACME invoices");
      expect(sentTo("Clerk", -2)).toMatch(/"is_error":true[^}]*Not recalled: the team's memory is not available now|Not recalled: the team's memory is not available now[^}]*"is_error":true/);
      expect((await w.store.forTeam(teamId).listRuns({ sessionId: again.sessionId })).at(-1)).toMatchObject({ state: "completed" });
      expect(await w.store.forTeam(teamId).listTriggers(again.sessionId, { undelivered: true })).toEqual([]);
      expect(w.logs.filter((l) => l.includes("recall"))).toHaveLength(2);
      expect(w.logs.join("\n")).not.toContain(CANARY);
    } finally {
      // Gone again, so no later proposal of this space meets them.
      await inTeam(w.db, teamId, (tx) => tx.query("DELETE FROM memory_entries WHERE team_id = $1", [teamId]));
    }
  });

  it("ME1: the proposal's call is charged to the session's agent and adds no step to the session's runs", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const { sessionId } = await hostTrigger(teamId, agent.id);
    plan("Clerk", say("Done."), say("Summary: ACME's invoices are booked weekly."));
    await w.tick();
    await w.work.closeSession(teamId, sessionId);
    const steps = (await w.store.forTeam(teamId).listSessionSteps(sessionId)).map((s) => s.id);
    const day = w.at.toISOString().slice(0, 10);
    const tokens = async () => (await w.store.forTeam(teamId).listUsage(day, day)).reduce((sum, row) => sum + row.inputTokens, 0);
    const before = await tokens();
    plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "ACME's invoices are booked weekly" }] }), { input: 3_000, output: 20 }));
    await w.tick();
    expect(await w.memory.store.forTeam(teamId).listOpenProposals()).toHaveLength(1);
    expect((await w.store.forTeam(teamId).listSessionSteps(sessionId)).map((s) => s.id)).toEqual(steps);
    expect(await tokens()).toBe(before + 3_000);
  });

  it("negative (ME3): a recalled entry's text and sources are cut inside the envelope, which always closes, at a run's start and by `recall`", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const many = Array.from({ length: 300 }, (_, i) => S(`c291cmNlLXNvdXJjZS1z${i}`));
    many.forEach((s) => allow(agent.id, s));
    await remember(teamId, `ACME invoices ${"x".repeat(50_000)}`, many);
    await hostTrigger(teamId, agent.id);
    plan("Clerk", call(RECALL, { query: "ACME invoices" }), say("Done."), say("Summary."));
    await w.tick();
    const [start, answered] = requestsOf("Clerk").map((r) => r.body.messages as { content: { type: string; text?: string; content?: unknown }[] }[]);
    const startText = start![0]!.content.map((p) => p.text ?? "").join("");
    const recalledAt = (text: string) => text.slice(text.indexOf("From the team's memory"));
    for (const text of [recalledAt(startText), JSON.stringify(answered!.at(-1)!.content)]) {
      expect(text).toMatch(/<untrusted-([a-z2-7]{6})>[\s\S]*ACME invoices x[\s\S]*<\/untrusted-\1>/);
      expect(text.length).toBeLessThan(12_000);
      expect(text).not.toContain("[cut:");
      expect(text).toContain("moreSources");
    }
  });

  it("negative (ME3): the run-start recall asks with the triggers' bodies only; the server's own wrapper words and stop words match nothing", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    await remember(teamId, "New work carries a reference from the team", [bound(agent.id)]);
    await remember(teamId, "What the person said about this", [bound(agent.id)]);
    await remember(teamId, "ACME invoices go to ledger 4", [bound(agent.id)]);
    await hostTrigger(teamId, agent.id);
    plan("Clerk", say("Done."), say("Summary."));
    await w.tick();
    const first = sentTo("Clerk", 0);
    expect(first).toContain("ledger 4");
    expect(first).not.toContain("New work carries");
    expect(first).not.toContain("What the person said");
  });

  it("ME1: applying a change line writes the applying person as its confirmer and the line's origin", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const entry = await remember(teamId, "ACME pays by cheque", [bound(agent.id)], "task:p1:t1");
    const proposal = await proposalWith(teamId, agent.id, [{ op: "change", entryId: entry, old: "ACME pays by cheque", text: "ACME pays by transfer", sources: [bound(agent.id)], origin: "task:p2:t2" }]);
    expect(await w.memory.apply(teamId, proposal, [{ n: 1, action: "save" }], "u2")).toEqual({ stale: [] });
    expect(await w.memory.store.forTeam(teamId).findEntry(entry)).toMatchObject({ confirmedBy: "u2", origin: "task:p2:t2" });
  });

  it("negative (ME1): a change or drop whose entry no longer holds the text its owners were shown is skipped and named: a drop after another proposal's change keeps the changed entry", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const entry = await remember(teamId, "ACME pays by cheque", [bound(agent.id)]);
    const changing = await proposalWith(teamId, agent.id, [{ op: "change", entryId: entry, old: "ACME pays by cheque", text: "ACME pays by transfer", sources: [bound(agent.id)], origin: "o1" }]);
    const dropping = await proposalWith(teamId, agent.id, [
      { op: "add", text: "ACME is in Berlin", sources: [bound(agent.id)], origin: "o2" },
      { op: "drop", entryId: entry, old: "ACME pays by cheque", sources: [bound(agent.id)], origin: "o2" },
    ]);
    expect(await w.memory.apply(teamId, changing, [{ n: 1, action: "save" }], "u1")).toEqual({ stale: [] });
    expect(await w.memory.apply(teamId, dropping, [{ n: 1, action: "save" }, { n: 2, action: "save" }], "u1")).toEqual({ stale: [2] });
    expect((await entryTexts(teamId)).sort()).toEqual(["ACME is in Berlin", "ACME pays by transfer"]);
  });

  it("negative (ME1): an applied or dropped proposal keeps no lines; the retention purge takes an older one's lines and drops it", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const line = { op: "add", text: "ACME is in Berlin", sources: [bound(agent.id)], origin: "o" };
    const applied = await proposalWith(teamId, agent.id, [line]);
    const dropped = await proposalWith(teamId, agent.id, [line]);
    const open = await proposalWith(teamId, agent.id, [line]);
    const memory = w.memory.store.forTeam(teamId);
    expect(await w.memory.apply(teamId, applied, [{ n: 1, action: "discard" }], "u1")).toEqual({ stale: [] });
    await memory.dropProposal(dropped.id, w.at.toISOString(), dropped.claimedAt);
    expect((await memory.findProposal(applied.id))!.lines).toBeNull();
    expect((await memory.findProposal(dropped.id))!.lines).toBeNull();
    expect((await memory.findProposal(open.id))!.lines).not.toBeNull();
    await w.store.forTeam(teamId).purgeTranscripts(new Date(w.at.getTime() + DAY));
    expect(await memory.findProposal(open.id)).toMatchObject({ lines: null, appliedAt: null, droppedAt: expect.any(String) });
  });

  it("ME3: entries bound to another agent are left out before ranking, and the ranking is walked past unreadable entries until enough readable ones are found", async () => {
    const { teamId, agent: clerk } = await w.team({ name: "Clerk" });
    const booker = newAgent(teamId, { name: "Booker", profileId: clerk.profileId });
    await w.agents.forTeam(teamId).insertAgent(booker);
    for (let i = 0; i < 60; i += 1) await remember(teamId, `ACME invoices ledger booking rules ${i}`, [S("dW5yZWFkYWJsZQ"), bound(booker.id)]);
    for (let i = 0; i < 60; i += 1) await remember(teamId, `ACME invoices ledger booking ${i}`, [S(`dW5yZWFk${i}`)]);
    await remember(teamId, "ACME invoices are archived yearly", [bound(clerk.id)]);
    w.sourceCheck.calls.splice(0);
    expect((await w.memory.recall(teamId, clerk.id, "ACME invoices ledger booking rules")).map((r) => r.text)).toEqual(["ACME invoices are archived yearly"]);
    const asked = w.sourceCheck.calls.flatMap((c) => c.body.sources.map((s) => s.id));
    expect(asked, "nothing of an entry bound to another agent is asked").not.toContain("dW5yZWFkYWJsZQ");
    expect(w.sourceCheck.calls.length).toBeLessThanOrEqual(5);
  });

  it("negative (ME3): an entry bound to a team connection (by its id) is recalled only while its agent still holds an active credential there, one named `host` or `trigger` too, never after the connection was deleted and made again under its name; the server's `@host` and `@trigger` bindings, which no connection's id can be, stay its agent's alone", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const booker = newAgent(teamId, { name: "Booker", profileId: agent.profileId });
    await w.agents.forTeam(teamId).insertAgent(booker);
    for (const marker of [HOST_BOUND, TRIGGER_BOUND]) expect(CONNECTION_NAME.test(marker), marker).toBe(false);
    const held = await Promise.all(["crm", "host", "trigger"].map((name) => connect(teamId, agent.id, name)));
    await remember(teamId, "ACME's contact is Dana", [{ connection: held[0]!.id, agent: agent.id }]);
    await remember(teamId, "ACME's contact uses the host portal", [{ connection: held[1]!.id, agent: agent.id }]);
    await remember(teamId, "ACME's contact triggers the reminders", [{ connection: held[2]!.id, agent: agent.id }]);
    await remember(teamId, "ACME's contact moved to Hamburg", [{ connection: TRIGGER_BOUND, agent: agent.id }]);
    await remember(teamId, "ACME's contact answers by mail", [{ connection: HOST_BOUND, agent: agent.id }]);
    expect((await w.memory.recall(teamId, agent.id, "ACME contact")).map((r) => r.text).sort()).toEqual([
      "ACME's contact answers by mail",
      "ACME's contact is Dana",
      "ACME's contact moved to Hamburg",
      "ACME's contact triggers the reminders",
      "ACME's contact uses the host portal",
    ]);
    for (const connection of held) await w.connections.forTeam(teamId).deleteCredential(agent.id, connection.id);
    expect((await w.memory.recall(teamId, agent.id, "ACME contact")).map((r) => r.text).sort()).toEqual(["ACME's contact answers by mail", "ACME's contact moved to Hamburg"]);
    expect(await w.memory.recall(teamId, booker.id, "ACME contact"), "another agent never").toEqual([]);

    // A connection deleted and made again under its name is another connection: its old entry stays unrecalled, whoever holds the new one.
    await remember(teamId, "ACME's contact prefers calls", [{ connection: held[0]!.id, agent: agent.id }]);
    expect(await w.connections.forTeam(teamId).deleteConnection(held[0]!.id)).toBe(true);
    await connect(teamId, agent.id, "crm");
    expect((await w.memory.recall(teamId, agent.id, "ACME contact")).map((r) => r.text).sort()).toEqual(["ACME's contact answers by mail", "ACME's contact moved to Hamburg"]);
  });

  it("negative (ME3): the source check has one deadline for the whole check and stops after the first failed batch, the rest unreadable", async () => {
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

  it("negative (ME3): a source the host could not check now is not readable, and it alone: the rest of its call and every later one are asked and answered", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const away = S("YXdheQ");
    w.sourceCheck.readable = (_team, _agent, source) => (source.id === away.id ? null : true);
    const many = [away, ...Array.from({ length: 149 }, (_, i) => S(`aGVyZQ${i}`))];
    const check = createHostSourceCheck({ url: w.sourceCheck.url, token: async () => w.sourceCheck.token });
    w.sourceCheck.calls.splice(0);
    expect(await check.readable(teamId, agent.id, many)).toEqual(many.map((s) => (s === away ? null : true)));
    expect(w.sourceCheck.calls.map((c) => c.body.sources.length)).toEqual([100, 50]);

    // More entries than one step of the ranking holds, the best ones all of the source that is away.
    for (let i = 0; i < 55; i += 1) await remember(teamId, `ACME contact number ${i}`, [away]);
    await remember(teamId, "The ACME file names among other people a contact for the invoices of the last year", [S("aGVyZQ")]);
    w.sourceCheck.calls.splice(0);
    expect((await w.memory.recall(teamId, agent.id, "ACME contact number")).map((r) => r.text)).toEqual(["The ACME file names among other people a contact for the invoices of the last year"]);
    expect(w.sourceCheck.calls, "the next step still asks").toHaveLength(2);
  });

  it("ME1: the proposal reads the latest summaries up to a budget, the oldest left out", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const { sessionId } = await hostTrigger(teamId, agent.id);
    await w.work.closeSession(teamId, sessionId);
    for (let i = 0; i < 40; i += 1)
      await w.store.forTeam(teamId).insertRun({
        ...newRun({ id: randomUUID(), teamId, sessionId, agentId: agent.id, cause: "continue", queuedAt: new Date(w.at.getTime() + i * 1000).toISOString(), state: "completed" }),
        endedAt: w.at.toISOString(),
        summary: await w.sealer.seal(teamId, "summary", `Summary ${i}: ${"y".repeat(3_000)}`),
      });
    let asked = "";
    await w.memory.propose(teamId, sessionId, async (_team, _session, _system, text) => {
      asked = text;
      return '{"lines":[]}';
    });
    expect(asked).toContain("Summary 39:");
    expect(asked).not.toContain("Summary 0:");
    expect(asked.length).toBeLessThan(25_000);
  });

  it("ME1: with a retention of 3 days, an idle-closed session's summaries wait for its proposal, which reads them; after it the purge takes them", async () => {
    later();
    const { teamId, agent } = await w.team({ name: "Clerk" });
    await w.db.query("UPDATE directory.teams SET retention_days = 3 WHERE id = $1", [teamId]);
    const { sessionId } = await hostTrigger(teamId, agent.id);
    const CANARY = `canary-${randomUUID()}`;
    plan("Clerk", say("Done."), say(`Summary: ACME's invoices are booked weekly, ${CANARY}.`));
    await w.tick();
    w.advance(7 * DAY + 3_600_000);
    // Every open session of the world closes idle now: an answer for each one's proposal.
    plan("memory", ...Array.from({ length: 200 }, () => say(JSON.stringify({ lines: [{ op: "add", text: "ACME's invoices are booked weekly" }] }))));
    await w.tick();
    expect(await w.store.forTeam(teamId).findSession(sessionId)).toMatchObject({ state: "closed", closeReason: "idle" });
    expect(requestsOf("memory").some((r) => JSON.stringify(r.body.messages).includes(CANARY))).toBe(true);
    expect(await w.memory.store.forTeam(teamId).listOpenProposals()).toHaveLength(1);
    w.advance(2 * 3_600_000);
    await w.tick();
    expect((await w.store.forTeam(teamId).listRuns({ sessionId })).every((r) => r.summary === null)).toBe(true);
  });

  it("ME1: a proposal claimed but interrupted is made again after a few minutes, at most 3 times", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const { sessionId } = await hostTrigger(teamId, agent.id);
    plan("Clerk", say("Done."), say("Summary: ACME's invoices are booked weekly."));
    await w.tick();
    await w.work.closeSession(teamId, sessionId);
    const memory = w.memory.store.forTeam(teamId);
    const claimed = (await memory.claimProposal(sessionId, [], w.at.toISOString()))!;
    await w.tick();
    expect(requestsOf("memory"), "not while it may still be under way").toHaveLength(0);
    w.advance(11 * 60_000);
    plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "ACME's invoices are booked weekly" }] })));
    await w.tick();
    expect((await memory.listOpenProposals()).map((p) => p.id)).toEqual([claimed.id]);

    const second = await hostTrigger(teamId, agent.id);
    await w.work.closeSession(teamId, second.sessionId);
    expect(await memory.claimProposal(second.sessionId, [], w.at.toISOString())).toBeDefined();
    expect(await memory.claimProposal(second.sessionId, [], w.at.toISOString()), "not while it may be under way").toBeUndefined();
    for (const attempt of [2, 3]) {
      w.advance(11 * 60_000);
      expect(await memory.claimProposal(second.sessionId, [], w.at.toISOString()), `attempt ${attempt}`).toBeDefined();
    }
    w.advance(11 * 60_000);
    expect(await memory.claimProposal(second.sessionId, [], w.at.toISOString())).toBeUndefined();
  });

  it("ME1: a failed proposal call (an outage, a refusal, no credit) leaves the claim open: taken up again after 10 minutes, never before; an answer without a valid line drops it", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const { sessionId } = await hostTrigger(teamId, agent.id);
    plan("Clerk", say("Done."), say("Summary: ACME's invoices are booked weekly."));
    await w.tick();
    await w.work.closeSession(teamId, sessionId);
    await w.tick();
    expect(requestsOf("memory"), "the first call fails (nothing planned: 500)").toHaveLength(1);
    const memory = w.memory.store.forTeam(teamId);
    const [claimed] = await inTeam(w.db, teamId, async (tx) => (await tx.query<{ id: string; dropped_at: unknown }>("SELECT id, dropped_at FROM memory_proposals WHERE team_id = $1 AND session_id = $2", [teamId, sessionId])).rows);
    expect(claimed).toMatchObject({ dropped_at: null });
    await w.tick();
    expect(requestsOf("memory"), "not again within 10 minutes").toHaveLength(1);
    w.advance(11 * 60_000);
    plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "ACME's invoices are booked weekly" }] })));
    await w.tick();
    expect(requestsOf("memory")).toHaveLength(2);
    expect((await memory.listOpenProposals()).map((p) => p.id)).toEqual([claimed!.id]);

    const nothing = await hostTrigger(teamId, agent.id);
    plan("Clerk", say("Done."), say("Summary: nothing lasting."));
    await w.tick();
    await w.work.closeSession(teamId, nothing.sessionId);
    plan("memory", say("I have no JSON for you."));
    await w.tick();
    w.advance(11 * 60_000);
    await w.tick();
    expect(requestsOf("memory"), "an answer without a valid line is not asked again").toHaveLength(3);
    expect((await memory.listOpenProposals()).map((p) => p.sessionId)).toEqual([sessionId]);
  });

  it("ME1: proposals' model calls are bounded: at most 2 in flight per team and 4 in all, the rest left for a later tick", async () => {
    const teams = await Promise.all([1, 2, 3].map(() => w.team({ name: "Clerk" })));
    for (const { teamId, agent } of teams)
      for (let i = 0; i < 3; i += 1) {
        const { sessionId } = await hostTrigger(teamId, agent.id);
        const [opening] = await w.store.forTeam(teamId).listRuns({ sessionId });
        await w.work.stopRun(teamId, opening!.id);
        await w.store.forTeam(teamId).insertRun({
          ...newRun({ id: randomUUID(), teamId, sessionId, agentId: agent.id, cause: "continue", queuedAt: w.at.toISOString(), state: "completed" }),
          endedAt: w.at.toISOString(),
          summary: await w.sealer.seal(teamId, "summary", `Summary for ${teamId}: ACME's invoices are booked weekly.`),
        });
        await w.work.closeSession(teamId, sessionId);
      }
    // The provider answers only once the gate opens: the calls stay in flight meanwhile.
    let release!: () => void;
    let gate = new Promise<void>((resolve) => (release = resolve));
    plan("memory", ...Array.from({ length: 9 }, () => () => ({ status: 200, body: say('{"lines":[]}'), after: gate })));
    const asked = () => requestsOf("memory").map((r) => teams.findIndex((t) => JSON.stringify(r.body.messages).includes(t.teamId)));
    const until = async (n: number) => {
      for (let i = 0; i < 200 && asked().length < n; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    const directory = { allTeams: async () => (await w.directory.allTeams()).filter((team) => teams.some((t) => t.teamId === team.id)), roleOf: w.directory.roleOf.bind(w.directory), retentionDays: w.directory.retentionDays.bind(w.directory), purgeRemovedAgents: w.directory.purgeRemovedAgents.bind(w.directory) };
    const scheduler = createScheduler({ store: w.store, agents: w.agents, directory, runner: w.runner, memory: w.memory, now: () => w.at, onError: (error) => { throw error; } });
    const first = await scheduler.tick();
    await until(PROPOSALS_IN_ALL);
    expect(asked()).toHaveLength(PROPOSALS_IN_ALL);
    expect([0, 1, 2].map((i) => asked().filter((t) => t === i).length).sort(), "per team at most 2; the last team asked waits").toEqual([0, PROPOSALS_PER_TEAM, PROPOSALS_PER_TEAM]);
    await Promise.all(await scheduler.tick());
    await until(PROPOSALS_IN_ALL + 1);
    expect(asked(), "none more while they are in flight").toHaveLength(PROPOSALS_IN_ALL);
    const done = release;
    gate = new Promise<void>((resolve) => (release = resolve));
    done();
    await Promise.all(first);
    const second = await scheduler.tick();
    await until(2 * PROPOSALS_IN_ALL);
    expect(asked(), "the slots free again once they end").toHaveLength(2 * PROPOSALS_IN_ALL);
    release();
    await Promise.all(second);
  });

  it("ME1: an open session keeps past the retention only the summaries its proposal will read (the latest within its budget); the rest are purged, and its proposal still reads the latest", async () => {
    later();
    const { teamId, agent } = await w.team({ name: "Clerk" });
    await w.db.query("UPDATE directory.teams SET retention_days = 3 WHERE id = $1", [teamId]);
    const { sessionId } = await hostTrigger(teamId, agent.id);
    const [opening] = await w.store.forTeam(teamId).listRuns({ sessionId });
    await w.work.stopRun(teamId, opening!.id);
    const ended = new Date(w.at.getTime() - 10 * DAY).toISOString();
    for (let i = 0; i < 40; i += 1)
      await w.store.forTeam(teamId).insertRun({
        ...newRun({ id: randomUUID(), teamId, sessionId, agentId: agent.id, cause: "continue", queuedAt: new Date(w.at.getTime() - 11 * DAY + i * 1000).toISOString(), state: "completed" }),
        endedAt: ended,
        summary: await w.sealer.seal(teamId, "summary", `Summary ${i}: ${"y".repeat(3_000)}`),
      });
    await w.tick();
    expect((await w.store.forTeam(teamId).findSession(sessionId))!.state).toBe("open");
    const kept = (await w.store.forTeam(teamId).listRuns({ sessionId })).filter((r) => r.summary !== null);
    expect(kept.length, "about 20,000 characters' worth").toBe(7);
    expect(await Promise.all(kept.map(async (r) => (await w.sealer.open(teamId, "summary", r.summary!)).split(":")[0]))).toEqual([33, 34, 35, 36, 37, 38, 39].map((i) => `Summary ${i}`));

    await w.work.closeSession(teamId, sessionId);
    let asked = "";
    await w.memory.propose(teamId, sessionId, async (_team, _session, _system, text) => {
      asked = text;
      return '{"lines":[]}';
    });
    expect(asked).toContain("Summary 39:");
    expect(asked).not.toContain("Summary 32:");
  });

  it("negative (ME1): a resumed run numbers its steps after the highest one stored, and a step whose insert failed keeps its number (a gap): never a collision", async () => {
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
    await remember(fresh.teamId, "ACME invoices go to ledger 4", [bound(fresh.agent.id)]);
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

  it("negative (ME3): after a failed source check nothing more is asked: recall stops walking the ranking, the rest of its host sources unreadable, its bound entries still judged", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    for (let i = 0; i < 120; i += 1) await remember(teamId, `ACME invoices ledger booking ${i}`, [S(`aGFuZw${i}`)]);
    await remember(teamId, "ACME invoices ledger booking is weekly", [bound(agent.id)]);
    w.sourceCheck.mode = "hang";
    w.sourceCheck.calls.splice(0);
    expect((await w.memory.recall(teamId, agent.id, "ACME invoices ledger booking")).map((r) => r.text)).toEqual(["ACME invoices ledger booking is weekly"]);
    expect(w.sourceCheck.calls, "one hanging call, never one per batch").toHaveLength(1);
  });

  it("ME1: a recall's sources go into the lines but not into the 500-source cap (they are confirmed entries'); a session that read more than 500 sources itself still proposes nothing", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const ask = async () => JSON.stringify({ lines: [{ op: "add", text: "ACME's invoices are booked weekly" }] });
    const sessionWith = async (tool: string, sources: Source[]) => {
      const { sessionId } = await hostTrigger(teamId, agent.id);
      plan("Clerk", say("Done."), say("Summary: ACME's invoices are booked weekly."));
      await w.tick();
      const run = (await w.store.forTeam(teamId).listRuns({ sessionId })).at(-1)!;
      await w.store.forTeam(teamId).insertStep({ id: randomUUID(), runId: run.id, n: 99, kind: "tool", at: w.at.toISOString(), tool, toolCallId: "toolu_x", inputTokens: 0, outputTokens: 0, sources });
      await w.work.closeSession(teamId, sessionId);
      return sessionId;
    };
    const many = Array.from({ length: 600 }, (_, i) => S(`bWFueQ${i}`));
    const recalled = await w.memory.propose(teamId, await sessionWith(RECALL, many), ask);
    expect(recalled).toBeDefined();
    expect((await w.memory.linesOf(teamId, recalled!))[0]!.sources).toEqual(expect.arrayContaining([many[0], many[599]]));
    expect(await w.memory.propose(teamId, await sessionWith("read_invoices", many), ask)).toBeUndefined();
  });

  it("negative (ME1): the retention purge drops an open proposal stamped with the server's own clock", async () => {
    later();
    const { teamId, agent } = await w.team({ name: "Clerk" });
    await w.db.query("UPDATE directory.teams SET retention_days = 1 WHERE id = $1", [teamId]);
    const open = await proposalWith(teamId, agent.id, [{ op: "add", text: "ACME is in Berlin", sources: [bound(agent.id)], origin: "o" }]);
    await w.tick();
    w.advance(2 * DAY);
    await w.tick();
    expect(await w.memory.store.forTeam(teamId).findProposal(open.id)).toMatchObject({ lines: null, droppedAt: w.at.toISOString() });
  });
});

describe("a session's sources, its proposal's attempts and recall in its runs (requirement 0005, ME1, ME3, SQ2)", () => {
  const bound = (agentId: string): Source => ({ connection: HOST_BOUND, agent: agentId });
  /** A base time past every earlier test's clock, so the scheduler's hourly job is due. */
  let base = Date.parse("2028-06-01T09:00:00.000Z");
  const later = () => {
    base += 60 * DAY;
    w.at = new Date(base);
  };
  async function coordinated() {
    const { teamId, agent: clerk, member } = await w.team({ name: "Clerk" });
    const booker = newAgent(teamId, { name: "Booker", profileId: clerk.profileId });
    await w.agents.forTeam(teamId).insertAgent(booker);
    await w.coordination.configure(teamId, { enabled: true, profileId: clerk.profileId! });
    return { teamId, clerk, booker, member };
  }
  const proposalOf = async (teamId: string, sessionId: string) => (await w.memory.store.forTeam(teamId).listOpenProposals()).find((p) => p.sessionId === sessionId);
  /** A closed session of the agent with a summary, as its runs leave it. */
  async function closedWithSummary(teamId: string, agentId: string, summary = "Summary: ACME's invoices are booked weekly.") {
    const { sessionId } = await hostTrigger(teamId, agentId);
    const [opening] = await w.store.forTeam(teamId).listRuns({ sessionId });
    await w.work.stopRun(teamId, opening!.id);
    await w.store.forTeam(teamId).insertRun({
      ...newRun({ id: randomUUID(), teamId, sessionId, agentId, cause: "continue", queuedAt: w.at.toISOString(), state: "completed" }),
      endedAt: w.at.toISOString(),
      summary: await w.sealer.seal(teamId, "summary", summary),
    });
    await w.work.closeSession(teamId, sessionId);
    return sessionId;
  }
  const claimRow = async (teamId: string, sessionId: string) =>
    (await inTeam(w.db, teamId, (tx) => tx.query<{ lines: unknown; dropped_at: unknown; attempts: number }>("SELECT lines, dropped_at, attempts FROM memory_proposals WHERE team_id = $1 AND session_id = $2", [teamId, sessionId]))).rows[0];

  it("negative (ME1): a coordinator's answer or decline in its own words reaches the handing session as a step carrying what it drew on (the sessions it read); a session whose only input was a person's message proposes lines with those sources; the server's own decline carries none", async () => {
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
      await w.work.closeSession(teamId, said.sessionId);
      plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "Invoice 9 is booked as INV-9" }] })));
      await w.tick();
      const steps = (await w.store.forTeam(teamId).listSessionSteps(said.sessionId)).filter((s) => s.tool === HAND_OVER);
      return { steps, lines: await w.memory.linesOf(teamId, (await proposalOf(teamId, said.sessionId))!) };
    };
    const read = await ask((id) => [call("read_summary", { sessionId: asked }), call("answer_hand_over", { handOverId: id, outcome: "answered", text: "Booked as INV-9." })]);
    expect(read.steps.map((s) => s.sources)).toEqual([[T9, S9]]);
    expect(read.lines[0]!.sources).toEqual([T9, S9]);

    // Declined in its own words: the same.
    const declined = await ask((id) => [call("read_summary", { sessionId: asked }), call("answer_hand_over", { handOverId: id, outcome: "declined", text: "Invoice 9 is Booker's, booked as INV-9." })]);
    expect(declined.steps.map((s) => s.sources)).toEqual([[T9, S9]]);
    expect(declined.lines[0]!.sources).toEqual([T9, S9]);

    // Nothing read but the handing session itself, which holds no source: nothing to carry, no binding.
    const blind = await ask((id) => [call("answer_hand_over", { handOverId: id, outcome: "answered", text: "Booked as INV-9." })]);
    expect(blind.steps).toEqual([]);
    expect(blind.lines[0]!.sources).toEqual([]);

    // The server's own decline (the run ended without an answer): no step.
    const unanswered = await ask(() => [call("read_summary", { sessionId: asked })]);
    expect(unanswered.steps).toEqual([]);
  }, 20_000);

  it("negative (ME1, SQ2): a hand-over answered from sessions that read only people's messages carries nothing (known to hold no source), never a binding of the handing agent; a delegated trigger from them carries none either", async () => {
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
    await w.work.closeSession(teamId, asked.sessionId);
    plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "Invoice 9 is booked as INV-9" }] })));
    await w.tick();
    expect((await w.memory.linesOf(teamId, (await proposalOf(teamId, asked.sessionId))!))[0]!.sources, "no binding").toEqual([]);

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
    expect(await w.memory.sessionSources(teamId, (await w.store.forTeam(teamId).findSession(started.toSessionId!))!)).toEqual([]);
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

  it("negative (ME3): a run's triggers are marked delivered only with the save of the transcript that holds them: a run stopped while its start's recall waits loses none, and the run claimed again reads the trigger", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    await remember(teamId, "ACME invoices go to ledger 4", [S("bGVkZ2VyLTQ")]);
    const CANARY = `canary-${randomUUID()}`;
    const { sessionId } = await hostTrigger(teamId, agent.id, undefined, { task: `Book the ACME invoices ${CANARY}` });
    w.sourceCheck.mode = "hang";
    const started = await w.scheduler.tick();
    for (let i = 0; i < 200 && w.sourceCheck.calls.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(w.sourceCheck.calls, "the start's recall asks the host").toHaveLength(1);
    const [run] = await w.store.forTeam(teamId).listRuns({ sessionId });
    expect(run).toMatchObject({ state: "working", transcript: null });
    expect(await w.store.forTeam(teamId).listTriggers(sessionId, { undelivered: true }), "not delivered while the recall waits").toHaveLength(1);
    // The process stops here: its run is given up (as the scheduler does for a run whose runner is gone).
    expect(await w.store.forTeam(teamId).updateRun(run!.id, run!.version, { state: "queued", queuedAt: w.at.toISOString(), sliceStartedAt: null })).toBeDefined();
    await Promise.all(started);
    expect(await w.store.forTeam(teamId).listTriggers(sessionId, { undelivered: true }), "the stopped work delivered nothing").toHaveLength(1);

    w.sourceCheck.mode = "ok";
    plan("Clerk", say("Booked."), say("Summary."));
    await w.tick();
    expect(sentTo("Clerk", 0)).toContain(CANARY);
    expect((await w.store.forTeam(teamId).findRun(run!.id))!.state).toBe("completed");
    expect((await w.store.forTeam(teamId).listTriggers(sessionId))[0]!.runId).toBe(run!.id);
  });

  it("negative (ME1): a paused agent's closed session makes no proposal and takes no claim until the agent resumes; a call while it is paused makes none and is made later, never dropped", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const sessionId = await closedWithSummary(teamId, agent.id);
    const team = w.agents.forTeam(teamId);
    await team.updateAgent(agent.id, (await team.findAgent(agent.id))!.version, { paused: true });
    await w.tick();
    expect(requestsOf("memory")).toHaveLength(0);
    expect(await claimRow(teamId, sessionId), "no claim used up while it is paused").toBeUndefined();
    // Claimed just before the pause: no call is made (`false`), the attempt given back for its retry.
    expect(await w.runner.proposalCall(teamId, sessionId, "You keep a team's memory", "x")).toBe(false);
    expect(requestsOf("memory")).toHaveLength(0);

    await team.updateAgent(agent.id, (await team.findAgent(agent.id))!.version, { paused: false });
    plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "ACME's invoices are booked weekly" }] })));
    await w.tick();
    expect(requestsOf("memory")).toHaveLength(1);
    expect(await proposalOf(teamId, sessionId)).toBeDefined();
  });

  it("negative (ME1): a session closed because its agent was removed (its profile cleared first) drops its claim at once: no call, no retry, its summaries not kept past the retention", async () => {
    later();
    const { teamId, agent } = await w.team({ name: "Clerk" });
    await w.db.query("UPDATE directory.teams SET retention_days = 3 WHERE id = $1", [teamId]);
    const { sessionId } = await hostTrigger(teamId, agent.id);
    plan("Clerk", say("Done."), say("Summary: ACME's invoices are booked weekly."));
    await w.tick();
    const team = w.agents.forTeam(teamId);
    await team.updateAgent(agent.id, (await team.findAgent(agent.id))!.version, { removedAt: w.at.toISOString(), profileId: null });
    await w.work.closeSession(teamId, sessionId, "agent-removed");
    await w.tick();
    expect(requestsOf("memory")).toHaveLength(0);
    expect(await claimRow(teamId, sessionId)).toMatchObject({ lines: null, dropped_at: expect.anything(), attempts: 1 });
    w.advance(4 * DAY);
    await w.tick();
    expect(requestsOf("memory"), "never retried").toHaveLength(0);
    expect((await w.store.forTeam(teamId).listRuns({ sessionId })).every((r) => r.summary === null), "purged at the retention").toBe(true);
  });

  it("negative (ME1): a summary that does not open (a key outage) is kept past the retention while its session awaits its proposal, never purged for it", async () => {
    later();
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const other = await w.team({ name: "Other" });
    await w.db.query("UPDATE directory.teams SET retention_days = 3 WHERE id = $1", [teamId]);
    const { sessionId } = await hostTrigger(teamId, agent.id);
    const [opening] = await w.store.forTeam(teamId).listRuns({ sessionId });
    await w.work.stopRun(teamId, opening!.id);
    const unopened = randomUUID();
    await w.store.forTeam(teamId).insertRun({
      ...newRun({ id: unopened, teamId, sessionId, agentId: agent.id, cause: "continue", queuedAt: new Date(w.at.getTime() - 11 * DAY).toISOString(), state: "completed" }),
      endedAt: new Date(w.at.getTime() - 10 * DAY).toISOString(),
      summary: await w.sealer.seal(other.teamId, "summary", "Summary: sealed under another key."),
    });
    expect(await w.memory.summariesToKeep(teamId, new Date(w.at.getTime() - 3 * DAY))).toEqual([unopened]);
    await w.tick();
    expect((await w.store.forTeam(teamId).findRun(unopened))!.summary).not.toBeNull();
  });

  it("negative (ME1): a proposal answer refused or cut off is no proposal: the claim stays open and is taken up again; the call asks for its runs' output limit", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const sessionId = await closedWithSummary(teamId, agent.id);
    const lines = JSON.stringify({ lines: [{ op: "add", text: "ACME's invoices are booked weekly" }] });
    plan("memory", { ...say(lines), stop_reason: "max_tokens" });
    await w.tick();
    expect(requestsOf("memory")).toHaveLength(1);
    expect(requestsOf("memory")[0]!.body.max_tokens, "the server's runner, built with no limit: its runs' 8,192").toBe(8_192);
    expect(await proposalOf(teamId, sessionId), "a cut-off answer is not parsed").toBeUndefined();
    expect(await claimRow(teamId, sessionId)).toMatchObject({ lines: null, dropped_at: null });
    w.advance(11 * 60_000);
    plan("memory", { ...say(lines), stop_reason: "refusal" });
    await w.tick();
    expect(await proposalOf(teamId, sessionId), "nor a refused one").toBeUndefined();
    expect(await claimRow(teamId, sessionId)).toMatchObject({ lines: null, dropped_at: null });
    w.advance(11 * 60_000);
    plan("memory", say(lines));
    await w.tick();
    expect(requestsOf("memory")).toHaveLength(3);
    expect(await proposalOf(teamId, sessionId)).toBeDefined();
  });

  it("negative (ME1): a closed session whose summary does not open (a key outage) keeps its claim open, its attempt given back however long the outage, never dropped; with the key back a later tick makes the proposal; one of two summaries unopened proposes nothing from the part", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const other = await w.team({ name: "Other" });
    const { sessionId } = await hostTrigger(teamId, agent.id);
    const [opening] = await w.store.forTeam(teamId).listRuns({ sessionId });
    await w.work.stopRun(teamId, opening!.id);
    const sealedRun = async (summary: Awaited<ReturnType<typeof w.sealer.seal>>) => {
      const id = randomUUID();
      await w.store.forTeam(teamId).insertRun({ ...newRun({ id, teamId, sessionId, agentId: agent.id, cause: "continue", queuedAt: w.at.toISOString(), state: "completed" }), endedAt: w.at.toISOString(), summary });
      return id;
    };
    const kept = await sealedRun(await w.sealer.seal(teamId, "summary", "Summary: ACME's invoices are booked weekly."));
    const unopened = await sealedRun(await w.sealer.seal(other.teamId, "summary", "Summary: sealed under a key not at hand."));
    await w.work.closeSession(teamId, sessionId);
    await w.tick();
    expect(requestsOf("memory"), "no proposal from a part").toHaveLength(0);
    expect(await claimRow(teamId, sessionId)).toMatchObject({ lines: null, dropped_at: null, attempts: 0 });
    expect(kept).toBeDefined();
    // An outage longer than 3 attempts' half hour uses nothing up.
    for (let i = 0; i < 4; i += 1) {
      w.advance(CLAIM_RETRY_MS + 60_000);
      await w.tick();
    }
    expect(requestsOf("memory")).toHaveLength(0);
    expect(await claimRow(teamId, sessionId)).toMatchObject({ lines: null, dropped_at: null, attempts: 0 });

    // The key back: the summary opens at the next attempt.
    const opened = await w.sealer.seal(teamId, "summary", "Summary: ACME pays by transfer.");
    await inTeam(w.db, teamId, (tx) => tx.query("UPDATE runs SET summary = $3 WHERE team_id = $1 AND id = $2", [teamId, unopened, JSON.stringify(opened)]));
    w.advance(CLAIM_RETRY_MS + 60_000);
    plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "ACME pays by transfer" }] })));
    await w.tick();
    expect(requestsOf("memory")).toHaveLength(1);
    expect(sentTo("memory")).toContain("ACME pays by transfer");
    expect(await proposalOf(teamId, sessionId)).toBeDefined();
  });

  it("ME1: the proposal's output limit is its runs': the runner's when one is set, else its default; its call has a deadline well before its claim may be taken up again", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const sessionId = await closedWithSummary(teamId, agent.id);
    const runner = createRunner({
      store: w.store,
      agents: w.agents,
      directory: w.directory,
      sealer: w.sealer,
      tools: { open: () => Promise.reject(new Error("no tools for a proposal")) },
      identity: { googleAccessToken: () => Promise.reject(new Error("none")), awsCredentials: () => Promise.reject(new Error("none")), azureAccessToken: () => Promise.reject(new Error("none")) },
      maxOutputTokens: 2_000,
      now: () => w.at,
      client: (choice, context) => createModelClient({ ...choice.target, baseUrl: w.anthropic.url } as typeof choice.target, context),
    });
    plan("memory", say('{"lines":[]}'));
    expect(await runner.proposalCall(teamId, sessionId, "You keep a team's memory", "x")).toBe('{"lines":[]}');
    expect(requestsOf("memory").at(-1)!.body.max_tokens).toBe(2_000);
    plan("memory", say('{"lines":[]}'));
    await w.runner.proposalCall(teamId, sessionId, "You keep a team's memory", "x");
    expect(requestsOf("memory").at(-1)!.body.max_tokens, "the runner's default, as its runs'").toBe(8_192);
    expect(PROPOSAL_DEADLINE_MS).toBeLessThan(CLAIM_RETRY_MS);
  });

  it("negative (ME1): a proposal request the provider refuses as such (a 4xx but 429) is final: dropped, never retried, one line naming the session and the status only; a 429 is tried again", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const CANARY = `canary-${randomUUID()}`;
    const sessionId = await closedWithSummary(teamId, agent.id, `Summary: ${CANARY}`);
    plan("memory", () => ({ status: 400, body: { type: "error", error: { type: "invalid_request_error", message: `too long ${CANARY}` } } }));
    await w.tick();
    expect(requestsOf("memory")).toHaveLength(1);
    expect(await claimRow(teamId, sessionId)).toMatchObject({ lines: null, dropped_at: expect.anything() });
    const line = w.logs.filter((l) => l.includes(sessionId));
    expect(line).toEqual([`fairlead-agent-server: memory proposal for session ${sessionId} refused by the model provider (400); dropped`]);
    expect(w.logs.join("\n")).not.toContain(CANARY);
    w.advance(CLAIM_RETRY_MS + 60_000);
    await w.tick();
    expect(requestsOf("memory"), "never retried").toHaveLength(1);

    const limited = await closedWithSummary(teamId, agent.id);
    plan("memory", () => ({ status: 429, body: { type: "error", error: { type: "rate_limit_error", message: "slow down" } } }));
    await w.tick();
    expect(await claimRow(teamId, limited)).toMatchObject({ lines: null, dropped_at: null, attempts: 1 });
    w.advance(CLAIM_RETRY_MS + 60_000);
    plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "ACME's invoices are booked weekly" }] })));
    await w.tick();
    expect(await proposalOf(teamId, limited)).toBeDefined();
  });

  it("negative (ME1): an attempt that made no model call is not counted: a refused credit gives its attempt back, and the session is offered again until the credit is there; a claim whose 3 attempts failed logs one line naming only its session", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const model = await w.instanceModels.create({ name: "Claude Sonnet", provider: "claude-api", model: MODEL, keyName: "anthropic", region: null, project: null, effort: null, cacheWindow: "5m" }, { input: 2_760_000, cacheRead: 276_000, cacheWrite: 3_450_000, output: 13_800_000 }, w.at.toISOString());
    const profile = newProfile(teamId, { name: "Fairlead", provider: "instance", model: MODEL, instanceModelId: model.id });
    const team = w.agents.forTeam(teamId);
    await (await w.profiles(teamId)).insertProfile(profile);
    await team.updateAgent(agent.id, (await team.findAgent(agent.id))!.version, { profileId: profile.id });
    const sessionId = await closedWithSummary(teamId, agent.id);
    // No credit this month: each tick's attempt makes no call and gives its attempt back.
    for (let i = 0; i < 4; i += 1) {
      await w.tick();
      expect(await claimRow(teamId, sessionId), `attempt ${i + 1}`).toMatchObject({ lines: null, dropped_at: null, attempts: 0 });
      w.advance(CLAIM_RETRY_MS + 60_000);
    }
    expect(requestsOf("memory")).toHaveLength(0);
    await w.credit.forTeam(teamId).setOverride(100_000_000, w.at);
    plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "ACME's invoices are booked weekly" }] })));
    await w.tick();
    expect(requestsOf("memory")).toHaveLength(1);
    expect(await proposalOf(teamId, sessionId)).toBeDefined();

    // Three failed calls (nothing planned: 500), counted: one line, the session's id alone, and no fourth call.
    const CANARY = `canary-${randomUUID()}`;
    const failing = await closedWithSummary(teamId, agent.id, `Summary: ${CANARY}`);
    for (let i = 0; i < 4; i += 1) {
      await w.tick();
      w.advance(CLAIM_RETRY_MS + 60_000);
    }
    expect(requestsOf("memory")).toHaveLength(4);
    expect(await claimRow(teamId, failing)).toMatchObject({ lines: null, dropped_at: null, attempts: 3 });
    expect(w.logs.filter((l) => l.includes(failing))).toEqual([`fairlead-agent-server: memory proposal for session ${failing} not made after 3 attempts`]);
    expect(w.logs.join("\n")).not.toContain(CANARY);
  });

  it("negative (ME1): a proposal call whose charge fails gives its reserve back", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const model = await w.instanceModels.create({ name: "Claude Sonnet", provider: "claude-api", model: MODEL, keyName: "anthropic", region: null, project: null, effort: null, cacheWindow: "5m" }, { input: 2_760_000, cacheRead: 276_000, cacheWrite: 3_450_000, output: 13_800_000 }, w.at.toISOString());
    const profile = newProfile(teamId, { name: "Fairlead", provider: "instance", model: MODEL, instanceModelId: model.id });
    const team = w.agents.forTeam(teamId);
    await (await w.profiles(teamId)).insertProfile(profile);
    await team.updateAgent(agent.id, (await team.findAgent(agent.id))!.version, { profileId: profile.id });
    await w.credit.forTeam(teamId).setOverride(100_000_000, w.at);
    const sessionId = await closedWithSummary(teamId, agent.id);
    // A real failing statement: the database refuses this space's charges.
    await w.db.exec(`RESET ROLE; CREATE FUNCTION agent_server.refuse_charge() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.team_id = '${teamId}' AND NEW.spent_micros > OLD.spent_micros THEN RAISE EXCEPTION 'charges refused in this test'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER refuse_charge BEFORE UPDATE ON agent_server.credit_months FOR EACH ROW EXECUTE FUNCTION agent_server.refuse_charge(); SET ROLE app;`);
    try {
      plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "ACME's invoices are booked weekly" }] })));
      await expect(w.tick()).rejects.toThrow("charges refused in this test");
      expect(requestsOf("memory")).toHaveLength(1);
      expect(await claimRow(teamId, sessionId)).toMatchObject({ lines: null, dropped_at: null });
      const reserves = await inTeam(w.db, teamId, (tx) => tx.query("SELECT id FROM credit_reserves"));
      expect(reserves.rows).toEqual([]);
    } finally {
      await w.db.exec("RESET ROLE; DROP TRIGGER refuse_charge ON agent_server.credit_months; DROP FUNCTION agent_server.refuse_charge(); SET ROLE app;");
    }
  });

  it("negative (ME1): a personal agent whose owner left the space is held like a paused one: its closed session takes no claim; back in the space, the proposal is made", async () => {
    const { teamId, agent, member } = await w.team({ name: "Clerk" });
    const mine = newAgent(teamId, { name: "Scribe", profileId: agent.profileId, ownerUserId: member });
    await w.agents.forTeam(teamId).insertAgent(mine);
    const sessionId = await closedWithSummary(teamId, mine.id);
    await w.directory.removeMember(teamId, member);
    await w.tick();
    w.advance(CLAIM_RETRY_MS + 60_000);
    await w.tick();
    expect(requestsOf("memory")).toHaveLength(0);
    expect(await claimRow(teamId, sessionId), "no claim while its owner is away").toBeUndefined();
    await w.directory.addMember(teamId, member, "member");
    plan("memory", say(JSON.stringify({ lines: [{ op: "add", text: "ACME's invoices are booked weekly" }] })));
    await w.tick();
    expect(requestsOf("memory")).toHaveLength(1);
    expect(await proposalOf(teamId, sessionId)).toBeDefined();
  });

  it("negative (ME1): an attempt whose claim was taken up again meanwhile writes no lines: only the later attempt's are kept", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const sessionId = await closedWithSummary(teamId, agent.id);
    const memory = w.memory.store.forTeam(teamId);
    const first = (await memory.claimProposal(sessionId, [], w.at.toISOString()))!;
    w.advance(CLAIM_RETRY_MS + 60_000);
    const second = (await memory.claimProposal(sessionId, [], w.at.toISOString()))!;
    expect(second.id).toBe(first.id);
    const lines = await w.sealer.seal(teamId, "memory-proposal", JSON.stringify([{ op: "add", text: "stale", sources: [], origin: "o" }]));
    expect(await memory.setLines(first.id, lines, first.claimedAt), "the stale attempt").toBe(false);
    await memory.dropProposal(first.id, w.at.toISOString(), first.claimedAt);
    expect(await claimRow(teamId, sessionId)).toMatchObject({ lines: null, dropped_at: null });
    expect(await memory.setLines(second.id, lines, second.claimedAt)).toBe(true);
    expect(await memory.setLines(second.id, lines, second.claimedAt), "written once").toBe(false);

    // Through `propose`: a slow call whose claim another attempt took up writes nothing; the later attempt's lines stand.
    const slow = await closedWithSummary(teamId, agent.id);
    let later: unknown;
    const stale = await w.memory.propose(teamId, slow, async () => {
      w.advance(CLAIM_RETRY_MS + 60_000);
      later = await w.memory.propose(teamId, slow, async () => JSON.stringify({ lines: [{ op: "add", text: "From the later attempt" }] }));
      return JSON.stringify({ lines: [{ op: "add", text: "From the slow attempt" }] });
    });
    expect(stale).toBeUndefined();
    expect(later).toBeDefined();
    expect((await w.memory.linesOf(teamId, (await proposalOf(teamId, slow))!)).map((l) => l.text)).toEqual(["From the later attempt"]);
  });

  it("negative (ME1): a team whose retention is 0 days gets no proposals: the claim is dropped as made, no model call charged", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    await w.db.query("UPDATE directory.teams SET retention_days = 0 WHERE id = $1", [teamId]);
    const sessionId = await closedWithSummary(teamId, agent.id);
    const day = w.at.toISOString().slice(0, 10);
    const before = await w.store.forTeam(teamId).listUsage(day, day);
    await w.tick();
    expect(requestsOf("memory")).toHaveLength(0);
    expect(await claimRow(teamId, sessionId)).toMatchObject({ lines: null, dropped_at: expect.anything() });
    expect(await w.store.forTeam(teamId).listUsage(day, day)).toEqual(before);
    w.advance(CLAIM_RETRY_MS + 60_000);
    await w.tick();
    expect(requestsOf("memory"), "never retried").toHaveLength(0);
  });

  it("negative (ME1): a team whose retention is 0 days keeps no summary for a proposal: an open session's ended runs lose theirs at the purge", async () => {
    later();
    const { teamId, agent } = await w.team({ name: "Clerk" });
    await w.db.query("UPDATE directory.teams SET retention_days = 0 WHERE id = $1", [teamId]);
    const { sessionId } = await hostTrigger(teamId, agent.id);
    const [opening] = await w.store.forTeam(teamId).listRuns({ sessionId });
    await w.work.stopRun(teamId, opening!.id);
    const ended = randomUUID();
    await w.store.forTeam(teamId).insertRun({
      ...newRun({ id: ended, teamId, sessionId, agentId: agent.id, cause: "continue", queuedAt: new Date(w.at.getTime() - 11 * DAY).toISOString(), state: "completed" }),
      endedAt: new Date(w.at.getTime() - 10 * DAY).toISOString(),
      summary: await w.sealer.seal(teamId, "summary", "Summary: ACME's invoices are booked weekly."),
    });
    await w.tick();
    expect((await w.store.forTeam(teamId).findRun(ended))!.summary).toBeNull();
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

  it("negative (ME3): `recall` with an empty query or one over 2,000 characters is a tool error and stores no recall step", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    await remember(teamId, "ACME invoices go to ledger 4", [bound(agent.id)]);
    const { sessionId } = await hostTrigger(teamId, agent.id, undefined, { task: "Nothing related" });
    plan("Clerk", call(RECALL, { query: "  " }), call(RECALL, { query: `ACME ${"x".repeat(2_000)}` }), say("Done."), say("Summary."));
    await w.tick();
    expect(sentTo("Clerk", 1)).toContain("Not recalled: `query` is 1 to 2,000 characters.");
    expect(sentTo("Clerk", 2)).toContain("Not recalled: `query` is 1 to 2,000 characters.");
    expect(sentTo("Clerk", 2)).not.toContain("ledger 4");
    expect((await w.store.forTeam(teamId).listSessionSteps(sessionId)).filter((s) => s.tool === RECALL)).toEqual([]);
  });

  it("negative (ME3): the run-start query is the trigger body's own text, sliced without a marker of ours, and for work the coordinator passes on its need alone, never the body's JSON keys", async () => {
    const { teamId, agent } = await w.team({ name: "Clerk" });
    await remember(teamId, "Long notes are cut after a few characters", [bound(agent.id)]);
    await remember(teamId, "The host connection is slow on Mondays", [bound(agent.id)]);
    await remember(teamId, "Every invoice is filed under its month", [bound(agent.id)]);
    await hostTrigger(teamId, agent.id, undefined, { task: "y".repeat(30_000) });
    plan("Clerk", say("Done."), say("Summary."));
    await w.tick();
    expect(sentTo("Clerk", 0), "a long body's slice adds no word of ours").not.toContain("Long notes are cut");

    await w.work.receive({ teamId, agentId: agent.id, sender: "coordinator", userId: null, event: "coordinator.started", reference: `hand-over:${randomUUID()}`, body: JSON.stringify({ need: "File invoice 7", references: [{ connection: "host", id: "bill:7" }] }), origin: `mail:${randomUUID()}` });
    plan("Clerk", say("Filed."), say("Summary."));
    await w.tick();
    const first = sentTo("Clerk", -2);
    expect(first, "the need's words").toContain("Every invoice is filed");
    expect(first, "never the body's keys").not.toContain("host connection is slow");
  });
});
