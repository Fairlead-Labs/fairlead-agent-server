import type { PGlite } from "@electric-sql/pglite";
import { randomBytes, randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_SESSION_SETTINGS, dueRuns, newRun, PostgresAgentStore, PostgresConnectionStore, PostgresCreditStore, PostgresRunStore, PostgresSessionSettingsStore, type Run, type Session } from "../src/index.js";
import { inTeam } from "../src/db/sql-database.js";
import { database, directoryTeam, directoryUser, newAgent, newProfile, organizationOf, T0 } from "./support/db.js";

/**
 * The stores on real Postgres semantics (PGlite), as a role row-level
 * security applies to: requirement 0001 (RN1, RN2, RN20) and requirement
 * 0004 (AS1, AS6, AS10, AS14, AS15, AS17, AS21–AS23, HM11, HM13). Every test works in teams of its own.
 */

let db: PGlite;
let runs: PostgresRunStore;
let agents: PostgresAgentStore;
let connections: PostgresConnectionStore;

beforeAll(async () => {
  db = await database();
  runs = new PostgresRunStore(db);
  agents = new PostgresAgentStore(db);
  connections = new PostgresConnectionStore(db);
});

const sealed = { keyId: "k1", sealed: "c2VhbGVk" };
const later = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();

/** A team with one agent and an open session. */
async function teamWithSession(sessionOverrides: Partial<Session> = {}) {
  const teamId = await directoryTeam(db);
  const agent = newAgent(teamId);
  await agents.forTeam(teamId).insertAgent(agent);
  const id = randomUUID();
  const session: Session = {
    id,
    teamId,
    agentId: agent.id,
    state: "open",
    closeReason: null,
    ownerUserIds: [],
    startedByUserId: null,
    createdAt: T0,
    updatedAt: T0,
    lastActivityAt: T0,
    closedAt: null,
    closeAfterRun: false,
    title: null,
    projectId: null,
    projectName: null,
    taskId: null,
    origin: id,
    version: 1,
    ...sessionOverrides,
  };
  await runs.forTeam(teamId).insertSession(session);
  return { teamId, agent, session, team: runs.forTeam(teamId) };
}
const runOf = (s: Pick<Session, "id" | "agentId" | "teamId">, overrides: Partial<Run> = {}): Run => ({
  ...newRun({ id: randomUUID(), teamId: s.teamId, sessionId: s.id, agentId: s.agentId, cause: "trigger", queuedAt: T0 }),
  ...overrides,
});

describe("the runs store (requirement 0001)", () => {
  it("RN1: a session keeps its team and owners (empty = the whole team); owners change by compare-and-set; closed sessions are listed apart", async () => {
    const { team, session } = await teamWithSession({ ownerUserIds: ["u-ada"] });
    expect(await team.findSession(session.id)).toEqual(session);
    const changed = await team.updateSession(session.id, 1, { ownerUserIds: [], updatedAt: T0 });
    expect(changed).toMatchObject({ ownerUserIds: [], version: 2 });
    expect(await team.updateSession(session.id, 1, { ownerUserIds: ["u-bob"] }), "a stale version").toBeUndefined();
    await team.updateSession(session.id, 2, { state: "closed", closeReason: "closed", closedAt: T0 });
    expect(await team.listSessions({ state: "open" })).toEqual([]);
    expect((await team.listSessions({ state: "closed" })).map((s) => s.id)).toEqual([session.id]);
  });

  it("RN2: of two claims of one queued run one wins, starting its slice; one open run per session", async () => {
    const { team, session, teamId, agent } = await teamWithSession();
    const queued = runOf(session);
    await team.insertRun(queued);
    const at = new Date(T0);
    const [a, b] = await Promise.all([team.claim(queued.id, at), team.claim(queued.id, at)]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect((a ?? b)!).toMatchObject({ state: "working", claimedAt: T0, sliceStartedAt: T0 });
    await expect(team.insertRun(runOf(session)), "a second open run of the session").rejects.toMatchObject({ code: "23505" });
    expect(await runs.findRun(queued.id)).toEqual({ id: queued.id, teamId, agentId: agent.id, sessionId: session.id, state: "working", sliceStartedAt: T0 });
  });

  it("HM11: a held team's queued run is not claimed; a second hold keeps the first time; lifted, the run is claimed (ADR 0010, rule 6)", async () => {
    const { team, session } = await teamWithSession();
    const queued = runOf(session);
    await team.insertRun(queued);
    expect(await team.held()).toBeNull();
    expect(await team.setHeld("host", true, T0)).toBe(true);
    expect(await team.holds()).toEqual({ host: T0, manual: null, manualBy: null });
    expect(await team.setHeld("host", true, later(5))).toBe(false);
    expect(await team.holds()).toEqual({ host: T0, manual: null, manualBy: null });
    expect(await team.held()).toBe(T0);
    expect(await team.claim(queued.id, new Date(later(6)))).toBeUndefined();
    expect(await team.findRun(queued.id)).toMatchObject({ state: "queued" });
    expect(await team.setHeld("host", false, later(7))).toBe(true);
    expect(await team.holds()).toEqual({ host: null, manual: null, manualBy: null });
    expect(await team.setHeld("host", false, later(7)), "lifted twice").toBe(false);
    expect(await team.holds()).toEqual({ host: null, manual: null, manualBy: null });
    expect(await team.held()).toBeNull();
    expect(await team.claim(queued.id, new Date(later(8)))).toMatchObject({ state: "working" });
  });

  it("HM13: the host's hold and the manual hold are set and lifted apart; the team is held while either is, since the earlier; a manual hold alone refuses the claim (ADR 0010, rule 6)", async () => {
    const { team, session } = await teamWithSession();
    const queued = runOf(session);
    await team.insertRun(queued);
    expect(await team.holds()).toEqual({ host: null, manual: null, manualBy: null });
    expect(await team.setHeld("manual", true, later(2))).toBe(true);
    expect(await team.holds()).toEqual({ host: null, manual: later(2), manualBy: null });
    expect(await team.held()).toBe(later(2));
    expect(await team.claim(queued.id, new Date(later(3))), "a manual hold alone").toBeUndefined();
    expect(await team.setHeld("host", true, later(4))).toBe(true);
    expect(await team.holds()).toEqual({ host: later(4), manual: later(2), manualBy: null });
    expect(await team.held(), "the earlier of the two").toBe(later(2));
    // Negative: lifting one leaves the other, and the team held.
    expect(await team.setHeld("manual", false, later(5))).toBe(true);
    expect(await team.holds()).toEqual({ host: later(4), manual: null, manualBy: null });
    expect(await team.held()).toBe(later(4));
    expect(await team.claim(queued.id, new Date(later(5))), "the host's hold alone").toBeUndefined();
    const admin = randomUUID();
    expect(await team.setHeld("manual", true, later(6), admin)).toBe(true);
    expect(await team.holds(), "a manual hold names who set it").toEqual({ host: later(4), manual: later(6), manualBy: admin });
    expect(await team.setHeld("manual", true, later(7), randomUUID()), "set again: its first setter kept").toBe(false);
    expect(await team.setHeld("host", false, later(7))).toBe(true);
    expect(await team.holds()).toEqual({ host: null, manual: later(6), manualBy: admin });
    expect(await team.held()).toBe(later(6));
    expect(await team.claim(queued.id, new Date(later(7))), "the manual hold still").toBeUndefined();
    expect(await team.findRun(queued.id)).toMatchObject({ state: "queued" });
    expect(await team.setHeld("manual", false, later(8))).toBe(true);
    expect(await team.holds()).toEqual({ host: null, manual: null, manualBy: null });
    expect(await team.claim(queued.id, new Date(later(8)))).toMatchObject({ state: "working" });
  });

  it("negative (HM11, HM13): one team's holds neither hold, lift nor show for another; row-level security keeps their rows to their team", async () => {
    const a = await teamWithSession();
    const b = await teamWithSession();
    const queued = runOf(b.session);
    await b.team.insertRun(queued);
    await a.team.setHeld("host", true, T0);
    await a.team.setHeld("manual", true, later(1));
    expect(await b.team.held()).toBeNull();
    expect(await b.team.holds()).toEqual({ host: null, manual: null, manualBy: null });
    expect(await b.team.setHeld("host", false, T0)).toBe(false);
    expect(await b.team.holds()).toEqual({ host: null, manual: null, manualBy: null });
    expect(await b.team.setHeld("manual", false, T0)).toBe(false);
    expect(await b.team.holds()).toEqual({ host: null, manual: null, manualBy: null });
    expect(await a.team.holds(), "b's lifts are its own").toEqual({ host: T0, manual: later(1), manualBy: null });
    expect(await b.team.claim(queued.id, new Date(T0))).toMatchObject({ state: "working" });
    expect((await db.query("SELECT team_id FROM team_holds")).rows, "no team bound").toEqual([]);
    expect((await inTeam(db, b.teamId, (tx) => tx.query("SELECT team_id FROM team_holds"))).rows).toEqual([]);
    for (const kind of ["host", "manual"])
      await expect(inTeam(db, b.teamId, (tx) => tx.query("INSERT INTO team_holds (team_id, kind, held_since) VALUES ($1, $2, $3)", [a.teamId, kind, T0])), `a ${kind} hold for another team`).rejects.toThrow(/row-level security/);
    await inTeam(db, b.teamId, (tx) => tx.query("DELETE FROM team_holds WHERE team_id = $1", [a.teamId]));
    expect(await a.team.holds(), "another team's delete reaches nothing").toEqual({ host: T0, manual: later(1), manualBy: null });
    await a.team.setHeld("host", false, T0);
    await a.team.setHeld("manual", false, T0);
  });

  it("AS27: a claim holds the cap in force: the session settings' number for an agent naming none, the team's over the installation's, the agent's own over both, and at most the installation's while it fixes it", async () => {
    const { team, session, teamId, agent } = await teamWithSession();
    const other = await teamWithSession();
    const settings = new PostgresSessionSettingsStore(db);
    const working = async (space: typeof team, s: Session, agentId: string) => {
      const run = runOf({ ...s, id: randomUUID(), agentId });
      await space.insertSession({ ...s, id: run.sessionId, agentId });
      await space.insertRun(run);
      return (await space.claim(run.id, new Date(T0))) !== undefined;
    };
    try {
      await settings.setInstallation({ maxActiveSessions: { default: 1, teamOverride: true } });
      expect((await agents.forTeam(teamId).findAgent(agent.id))!.effective.maxActiveSessions).toBe(1);
      expect(await working(team, session, agent.id)).toBe(true);
      expect(await working(team, session, agent.id), "the installation's 1").toBe(false);
      await settings.forTeam(teamId).set({ maxActiveSessions: 2 }, new Date(T0));
      expect(await working(team, session, agent.id), "the team's 2").toBe(true);
      expect(await working(team, session, agent.id)).toBe(false);
      expect(await working(other.team, other.session, other.agent.id)).toBe(true);
      expect(await working(other.team, other.session, other.agent.id), "the other team keeps the installation's 1").toBe(false);
      const own = await agents.forTeam(teamId).updateAgent(agent.id, agent.version, { maxActiveSessions: 3 });
      expect(own).toMatchObject({ maxActiveSessions: 3, effective: { maxActiveSessions: 3 } });
      expect(await working(team, session, agent.id), "its own 3").toBe(true);
      expect(await working(team, session, agent.id)).toBe(false);
      // Fixed at 4: its own lower 3 still holds, a higher own number does not.
      await settings.setInstallation({ maxActiveSessions: { default: 4, teamOverride: false } });
      expect((await agents.forTeam(teamId).findAgent(agent.id))!).toMatchObject({ maxActiveSessions: 3, effective: { maxActiveSessions: 3 } });
      expect(await working(team, session, agent.id), "its own 3 under a fixed 4").toBe(false);
      expect(await agents.forTeam(teamId).updateAgent(agent.id, agent.version + 1, { maxActiveSessions: 9 })).toMatchObject({ maxActiveSessions: 9, effective: { maxActiveSessions: 4 } });
      expect(await working(team, session, agent.id), "fixed at 4").toBe(true);
      expect(await working(team, session, agent.id), "not its own 9").toBe(false);
    } finally {
      await settings.setInstallation(DEFAULT_SESSION_SETTINGS);
    }
  });

  it("AS15: claims of an agent's queued runs, at once, make at most its cap working; a run waiting on a person or ended frees a place; another agent's runs neither hold nor free one", async () => {
    const { team, session, teamId, agent } = await teamWithSession();
    await agents.forTeam(teamId).updateAgent(agent.id, agent.version, { maxActiveSessions: 2 });
    const sessionFor = async (agentId = agent.id) => {
      const other: Session = { ...session, id: randomUUID(), agentId };
      await team.insertSession(other);
      return other;
    };
    const queued = [runOf(session), runOf(await sessionFor()), runOf(await sessionFor())];
    for (const run of queued) await team.insertRun(run);
    // Another agent of the team at its own cap of 1, working.
    const otherAgent = newAgent(teamId, { maxActiveSessions: 1 });
    await agents.forTeam(teamId).insertAgent(otherAgent);
    const theirs = runOf(await sessionFor(otherAgent.id));
    await team.insertRun(theirs);
    expect(await team.claim(theirs.id, new Date(T0))).toMatchObject({ state: "working" });

    const claimed = await Promise.all(queued.map((run) => team.claim(run.id, new Date(T0))));
    expect(claimed.filter(Boolean), "two of three at the cap of 2, the other agent's working run not counted").toHaveLength(2);
    const waiting = queued[claimed.findIndex((run) => run === undefined)]!;
    expect(await team.findRun(waiting.id)).toMatchObject({ state: "queued" });

    // The other agent's run ending frees nothing for this one.
    await team.updateRun(theirs.id, 2, { state: "completed", endedAt: T0, sliceStartedAt: null });
    expect(await team.claim(waiting.id, new Date(T0))).toBeUndefined();
    // One of this agent's runs waiting on a person frees a place.
    const first = claimed.find(Boolean)!;
    await team.updateRun(first.id, first.version, { state: "input_required", sliceStartedAt: null, waitingOn: { kind: "question", callId: "c1", questionId: randomUUID() } });
    expect(await team.claim(waiting.id, new Date(T0))).toMatchObject({ state: "working" });
  });

  it("RN2: due runs by priority, due date, then age, as many per agent as its cap leaves; a run queued for later (a task's next poll) waits", () => {
    const s = { id: "s", agentId: "a1", teamId: "t" };
    const low = runOf(s, { priority: "low", queuedAt: later(-10) });
    const highLate = runOf(s, { priority: "high", dueOn: "2026-12-01" });
    const highSoon = runOf(s, { priority: "high", dueOn: "2026-11-25" });
    const otherAgent = runOf({ ...s, agentId: "a2" }, { queuedAt: later(5) });
    const busy = runOf({ ...s, agentId: "a3" }, { state: "working" });
    const blocked = runOf({ ...s, agentId: "a3" });
    const one = () => 1;
    expect(dueRuns([low, highLate, highSoon, otherAgent, busy, blocked], new Date(T0), one).map((r) => r.id)).toEqual([highSoon.id]);
    expect(dueRuns([low, otherAgent], new Date(later(5)), one).map((r) => r.id)).toEqual([low.id, otherAgent.id]);
    const caps: Record<string, number> = { a1: 2, a3: 2 };
    expect(dueRuns([low, highLate, highSoon, busy, blocked], new Date(T0), (id) => caps[id]!).map((r) => r.id)).toEqual([highSoon.id, highLate.id, blocked.id]);
  });

  it("RN2: a run's changes by compare-and-set; steps stored in order, a number once", async () => {
    const { team, session } = await teamWithSession();
    const run = runOf(session);
    await team.insertRun(run);
    const changed = await team.updateRun(run.id, 1, { steps: 1, waitingOn: { kind: "credential", callId: "c1", connection: "crm" } });
    expect(changed).toMatchObject({ version: 2, steps: 1, waitingOn: { kind: "credential", connection: "crm" } });
    expect(await team.updateRun(run.id, 1, { steps: 2 })).toBeUndefined();
    await team.insertStep({ id: randomUUID(), runId: run.id, n: 1, kind: "model", at: T0, tool: null, toolCallId: null, inputTokens: 10, outputTokens: 2 });
    await expect(team.insertStep({ id: randomUUID(), runId: run.id, n: 1, kind: "model", at: T0, tool: null, toolCallId: null, inputTokens: 0, outputTokens: 0 })).rejects.toBeTruthy();
    expect((await team.listSteps(run.id)).map((s) => s.n)).toEqual([1]);
  });

  it("AS10: a reference starts work once per agent and sender; triggers are delivered to one run, in order", async () => {
    const { team, session, teamId, agent } = await teamWithSession();
    const trigger = (reference: string, at = T0) => ({ id: randomUUID(), teamId, sessionId: session.id, agentId: agent.id, sender: "host" as const, userId: null, event: "task.assigned", reference, body: sealed, receivedAt: at, runId: null, origin: null, sources: null, instruction: null });
    const first = trigger("r1");
    expect(await team.insertTrigger(first)).toEqual({ stored: "ok" });
    expect(await team.insertTrigger(trigger("r1"))).toMatchObject({ stored: "exists", trigger: { id: first.id } });
    expect(await team.insertTrigger({ ...trigger("r1"), sender: "user", userId: "u1" })).toEqual({ stored: "ok" });
    const second = trigger("r2", later(1));
    await team.insertTrigger(second);
    expect((await team.findTriggerByReference(agent.id, "host", "r1"))?.id).toBe(first.id);
    const run = runOf(session);
    await team.insertRun(run);
    await team.deliverTriggers([first.id], run.id);
    expect((await team.listTriggers(session.id, { undelivered: true })).map((t) => t.reference)).toEqual(["r1", "r2"]);
  });

  it("AS10: a session closes after 7 days idle only without an open run; activity keeps it open", async () => {
    const idle = await teamWithSession({ lastActivityAt: later(-8 * 24 * 60) });
    const busy = await teamWithSession({ lastActivityAt: later(-8 * 24 * 60) });
    await busy.team.insertRun(runOf(busy.session, { state: "input_required" }));
    const touched = await teamWithSession({ lastActivityAt: later(-8 * 24 * 60) });
    await touched.team.touchSession(touched.session.id, T0);
    const before = new Date(later(-7 * 24 * 60));
    expect(await idle.team.closeIdleSessions(before, new Date(T0))).toBe(1);
    expect(await idle.team.findSession(idle.session.id)).toMatchObject({ state: "closed", closeReason: "idle" });
    expect(await busy.team.closeIdleSessions(before, new Date(T0))).toBe(0);
    expect(await touched.team.closeIdleSessions(before, new Date(T0))).toBe(0);
  });

  it("AS14: a session to close after its run closes once it has no open run and no trigger waiting; it is not closed before", async () => {
    const { team, session } = await teamWithSession();
    expect(await team.closeAfterRun(session.id)).toBe(true);
    expect(await team.findSession(session.id)).toMatchObject({ state: "open", closeAfterRun: true });
    const run = runOf(session);
    await team.insertRun(run);
    expect(await team.closeFinishedSessions(new Date(T0)), "its run open").toBe(0);
    await team.updateRun(run.id, 1, { state: "completed", endedAt: T0 });
    const trigger = { id: randomUUID(), teamId: session.teamId, sessionId: session.id, agentId: session.agentId, sender: "host" as const, userId: null, event: "e", reference: randomUUID(), body: sealed, receivedAt: T0, runId: null, origin: null, sources: null, instruction: null };
    await team.insertTrigger(trigger);
    expect(await team.closeFinishedSessions(new Date(T0)), "a trigger waiting").toBe(0);
    await team.deliverTriggers([trigger.id], run.id);
    const untouched = await teamWithSession();
    expect(await team.closeFinishedSessions(new Date(later(1)))).toBe(1);
    expect(await team.findSession(session.id)).toMatchObject({ state: "closed", closeReason: "closed", closedAt: later(1) });
    expect(await untouched.team.closeFinishedSessions(new Date(later(1))), "a session not asked to close").toBe(0);
    expect(await team.closeAfterRun(session.id), "a closed session").toBe(false);
  });

  it("RN20, AS28: transcripts, summaries, results and delivered triggers' bodies and instructions are purged for runs ended before the cutoff; the facts stay; a recent run keeps them", async () => {
    const { team, session, teamId, agent } = await teamWithSession();
    const old = runOf(session, { state: "completed", endedAt: later(-31 * 24 * 60), transcript: sealed, summary: sealed, result: sealed, steps: 4 });
    await team.insertRun(old);
    await team.insertTrigger({ id: randomUUID(), teamId, sessionId: session.id, agentId: agent.id, sender: "host", userId: null, event: "e", reference: "old", body: sealed, receivedAt: T0, runId: null, origin: null, sources: null, instruction: sealed });
    const [t] = await team.listTriggers(session.id);
    await team.deliverTriggers([t!.id], old.id);
    const recent = runOf(session, { state: "completed", endedAt: later(-1), transcript: sealed });
    await team.insertRun(recent);
    expect(await team.purgeTranscripts(new Date(later(-30 * 24 * 60)))).toBe(1);
    expect(await team.findRun(old.id)).toMatchObject({ transcript: null, summary: null, result: null, steps: 4 });
    expect((await team.listTriggers(session.id))[0]).toMatchObject({ body: null, instruction: null });
    expect((await team.findRun(recent.id))!.transcript).toEqual(sealed);
  });

  it("AS10: usage adds up per day, agent and user", async () => {
    const { team, agent } = await teamWithSession();
    await team.addUsage("2026-11-21", agent.id, "u1", { sessions: 1 });
    await team.addUsage("2026-11-21", agent.id, "u1", { runs: 1, inputTokens: 100, outputTokens: 7 });
    await team.addUsage("2026-11-21", agent.id, null, { runs: 1 });
    const rows = await team.listUsage("2026-11-01", "2026-11-30");
    expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({ userId: "u1", sessions: 1, runs: 1, inputTokens: 100, outputTokens: 7 })]));
    expect(rows).toHaveLength(2);
  });

  it("negative (RN2, RN20): another team's sessions, runs, triggers, questions and usage are never listed, found, claimed, changed or purged", async () => {
    const a = await teamWithSession();
    const b = await teamWithSession();
    const run = runOf(a.session, { state: "completed", endedAt: later(-60 * 24 * 60), transcript: sealed });
    await a.team.insertRun(run);
    const queued = runOf({ ...a.session, id: randomUUID() });
    await a.team.insertSession({ ...a.session, id: queued.sessionId });
    await a.team.insertRun(queued);
    await a.team.insertQuestion({ id: randomUUID(), teamId: a.teamId, sessionId: a.session.id, runId: run.id, kind: "agent", cause: null, body: sealed, state: "open", answer: null, answeredBy: null, createdAt: T0, answeredAt: null, version: 1 });
    await a.team.addUsage("2026-11-21", a.agent.id, null, { runs: 1 });
    await a.team.addUsage("2026-11-21", a.agent.id, null, { inputTokens: 10, costMicros: 5 }, randomUUID());
    expect(await b.team.findSession(a.session.id)).toBeUndefined();
    expect(await b.team.findRun(run.id)).toBeUndefined();
    expect(await b.team.listRuns()).toEqual([]);
    expect(await b.team.listQuestions()).toEqual([]);
    expect(await b.team.listUsage("2026-01-01", "2026-12-31")).toEqual([]);
    expect(await b.team.listInstanceUsage("2026-01-01", "2026-12-31")).toEqual([]);
    expect(await b.team.claim(queued.id, new Date(T0))).toBeUndefined();
    expect(await b.team.updateRun(queued.id, 1, { state: "cancelled" })).toBeUndefined();
    expect(await b.team.purgeTranscripts(new Date(T0))).toBe(0);
    expect((await a.team.findRun(run.id))!.transcript).toEqual(sealed);
    // Row-level security on its own: with no team bound, the role reads nothing.
    expect((await db.query("SELECT id FROM runs")).rows).toEqual([]);
    expect((await db.query("SELECT id FROM sessions")).rows).toEqual([]);
    expect((await db.query("SELECT team_id FROM instance_usage")).rows).toEqual([]);
    for (const table of ["credit", "credit_grants", "credit_caps", "credit_months", "credit_reserves"]) expect((await db.query(`SELECT team_id FROM ${table}`)).rows).toEqual([]);
  });
});

describe("a team's sessions as one page (requirement 0004)", () => {
  const activity = (sessionId: string, userId: string, kind: "message" | "closed", at: string) => ({ id: randomUUID(), sessionId, userId, kind, event: null, at });

  it("AS21, AS23: activity kept in order, the latest per person newest first; labels set and cleared without a version change; a run made keeps when it was made", async () => {
    const { team, session } = await teamWithSession();
    await team.insertActivity(activity(session.id, "u-ada", "message", T0));
    await team.insertActivity(activity(session.id, "u-bo", "message", later(1)));
    await team.insertActivity(activity(session.id, "u-ada", "closed", later(2)));
    expect((await team.listActivity(session.id)).map((a) => [a.userId, a.kind])).toEqual([["u-ada", "message"], ["u-bo", "message"], ["u-ada", "closed"]]);
    expect((await team.latestActivity([session.id])).get(session.id)).toEqual([
      { userId: "u-ada", kind: "closed", at: later(2) },
      { userId: "u-bo", kind: "message", at: later(1) },
    ]);
    await team.labelSession(session.id, { title: "Invoice 7", projectId: "p-1" });
    await team.labelSession(session.id, { projectId: null, taskId: "t-7" });
    expect(await team.findSession(session.id)).toMatchObject({ title: "Invoice 7", projectId: null, projectName: null, taskId: "t-7", version: 1 });
    const run = runOf(session, { queuedAt: later(30), createdAt: T0 });
    await team.insertRun(run);
    expect((await team.findRun(run.id))!.createdAt).toBe(T0);
  });

  it("CO3: a session's and a trigger's origin kept and read, in the list too. Negative: over 200 characters refused by the database; another team never reads its triggers", async () => {
    const { team, session, teamId, agent } = await teamWithSession({ origin: "mail:m1:<thread-7@example.test>" });
    const own = await teamWithSession();
    expect(await team.findSession(session.id)).toMatchObject({ origin: "mail:m1:<thread-7@example.test>" });
    expect((await own.team.findSession(own.session.id))!.origin).toBe(own.session.id);
    const page = await team.listSessionPage({ viewer: "u-ada", hidePersonal: false, state: "all", limit: 100 });
    expect(page.sessions.map(({ session: s }) => s.origin)).toEqual(["mail:m1:<thread-7@example.test>"]);
    const trigger = { id: randomUUID(), teamId, sessionId: session.id, agentId: agent.id, sender: "host" as const, userId: null, event: "e", reference: randomUUID(), body: sealed, receivedAt: T0, runId: null, sources: null, instruction: null };
    await team.insertTrigger({ ...trigger, origin: "task:t-7", sources: [{ feature: "tasks", kind: "task", id: "dC03" }] });
    await team.insertTrigger({ ...trigger, id: randomUUID(), reference: randomUUID(), origin: null });
    expect((await team.listTriggers(session.id)).map((t) => t.origin)).toEqual(["task:t-7", null]);
    expect((await team.listTriggers(session.id)).map((t) => t.sources), "a trigger's sources kept as given").toEqual([[{ feature: "tasks", kind: "task", id: "dC03" }], null]);
    expect(await own.team.listTriggers(session.id)).toEqual([]);
    await expect(team.insertSession({ ...session, id: randomUUID(), origin: "x".repeat(201) }), "the length checked by the database too").rejects.toThrow();
  });

  it("negative (AS17, AS21–AS23): another team's activity, labels, sessions and session settings are never listed, read or changed", async () => {
    const a = await teamWithSession();
    const b = await teamWithSession();
    await a.team.insertActivity(activity(a.session.id, "u-ada", "message", T0));
    expect(await b.team.listActivity(a.session.id)).toEqual([]);
    expect(await b.team.latestActivity([a.session.id])).toEqual(new Map());
    await expect(b.team.insertActivity(activity(a.session.id, "u-bo", "message", T0)), "never names another team's session").rejects.toThrow();
    await b.team.labelSession(a.session.id, { title: "Theirs" });
    expect((await a.team.findSession(a.session.id))!.title).toBeNull();
    const page = await b.team.listSessionPage({ viewer: "u-bo", hidePersonal: false, state: "all", limit: 100 });
    expect(page).toMatchObject({ total: 1, counts: { open: 1, waiting: 0 }, more: false });
    expect(page.sessions.map(({ session }) => session.id)).toEqual([b.session.id]);
    expect((await b.team.listSessionPage({ viewer: "u-ada", hidePersonal: false, state: "all", active: "u-ada", limit: 100 })).sessions).toEqual([]);

    const settings = new PostgresSessionSettingsStore(db);
    await settings.setInstallation(DEFAULT_SESSION_SETTINGS);
    await settings.forTeam(a.teamId).set({ toolDetails: "team" }, new Date(T0));
    expect((await settings.forTeam(a.teamId).read()).toolDetails).toEqual({ value: "team", default: "names", override: "team", overridable: true });
    expect((await settings.forTeam(b.teamId).read()).toolDetails).toEqual({ value: "names", default: "names", override: null, overridable: true });
    // Row-level security on its own: with no team bound, the role reads nothing.
    for (const table of ["session_activity", "team_session_settings"]) expect((await db.query(`SELECT team_id FROM ${table}`)).rows, table).toEqual([]);
  });
});

describe("the agents store (requirement 0004)", () => {
  it("AS1: agents and profiles inserted, listed, changed by compare-and-set; a removed agent is found but not listed; a named profile is not deleted", async () => {
    const teamId = await directoryTeam(db);
    const team = agents.forTeam(teamId);
    const organization = agents.forOrganization(await organizationOf(db, teamId));
    const profile = newProfile(await organizationOf(db, teamId), { apiKey: sealed });
    await organization.insertProfile(profile);
    const agent = newAgent(teamId, { profileId: profile.id, ownerUserId: await directoryUser(db) });
    await team.insertAgent(agent);
    expect(await team.findAgent(agent.id)).toEqual(agent);
    expect(await team.findProfile(profile.id)).toEqual(profile);
    const paused = await team.updateAgent(agent.id, 1, { paused: true, limits: { steps: null, inputTokens: 5_000, runsPerTrigger: 2 } });
    expect(paused).toMatchObject({ paused: true, version: 2, limits: { steps: null } });
    expect(await team.updateAgent(agent.id, 1, { paused: false })).toBeUndefined();
    expect(await organization.deleteProfile(profile.id)).toBe("in-use");
    await team.updateAgent(agent.id, 2, { removedAt: T0, profileId: null });
    expect(await team.listAgents()).toEqual([]);
    expect((await team.findAgent(agent.id))?.removedAt).toBe(T0);
    expect(await organization.deleteProfile(profile.id)).toBe("deleted");
    expect(await organization.deleteProfile(profile.id)).toBe("not-found");
  });

  it("negative (AS1): an agent never names another organization's profile; another team's agents and another organization's profiles are never found, changed or deleted", async () => {
    const [a, b] = [await directoryTeam(db), await directoryTeam(db)];
    const [orgA, orgB] = [await organizationOf(db, a), await organizationOf(db, b)];
    const profile = newProfile(orgA);
    await agents.forOrganization(orgA).insertProfile(profile);
    const agent = newAgent(a);
    await agents.forTeam(a).insertAgent(agent);
    await expect(agents.forTeam(b).insertAgent(newAgent(b, { profileId: profile.id }))).rejects.toMatchObject({ name: "UnknownProfileError" });
    const own = newAgent(b);
    await agents.forTeam(b).insertAgent(own);
    await expect(agents.forTeam(b).updateAgent(own.id, 1, { profileId: profile.id })).rejects.toMatchObject({ name: "UnknownProfileError" });
    expect(await agents.forTeam(b).findAgent(agent.id)).toBeUndefined();
    expect(await agents.forTeam(b).findProfile(profile.id)).toBeUndefined();
    expect(await agents.forOrganization(orgB).findProfile(profile.id)).toBeUndefined();
    expect(await agents.forOrganization(orgB).updateProfile(profile.id, 1, { name: "Mine" })).toBeUndefined();
    expect(await agents.forTeam(b).updateAgent(agent.id, 1, { paused: true })).toBeUndefined();
    expect(await agents.forOrganization(orgB).deleteProfile(profile.id)).toBe("not-found");
    await expect(agents.forOrganization(orgB).insertProfile(newProfile(orgB, { id: profile.id }))).rejects.toThrow();
    expect((await db.query("SELECT id FROM agents")).rows).toEqual([]);
    expect((await db.query("SELECT id FROM profiles")).rows, "row-level security: no scope bound, nothing read").toEqual([]);
  });

  it("OP2: the teams of one organization share its profiles: an agent of each runs on the same one, and its deletion waits for both", async () => {
    const a = await directoryTeam(db);
    const organizationId = await organizationOf(db, a);
    const departmentId = (await db.query<{ id: string }>("SELECT department_id::text AS id FROM directory.teams WHERE id = $1", [a])).rows[0]!.id;
    const b = randomUUID();
    await db.query("INSERT INTO directory.teams (id, name, created_at, department_id) VALUES ($1, 'Sales', now(), $2)", [b, departmentId]);
    const profile = newProfile(organizationId);
    await agents.forOrganization(organizationId).insertProfile(profile);
    expect((await agents.forTeam(b).listProfiles()).map((p) => p.id)).toEqual([profile.id]);
    const [first, second] = [newAgent(a, { profileId: profile.id }), newAgent(b, { profileId: profile.id })];
    await agents.forTeam(a).insertAgent(first);
    await agents.forTeam(b).insertAgent(second);
    expect((await agents.forTeam(b).findAgent(second.id))?.effective.limits).toEqual(profile.limits);
    await agents.forTeam(a).updateAgent(first.id, 1, { profileId: null });
    expect(await agents.forOrganization(organizationId).deleteProfile(profile.id), "the other team's agent still names it").toBe("in-use");
    await agents.forTeam(b).updateAgent(second.id, 1, { profileId: null });
    expect(await agents.forOrganization(organizationId).deleteProfile(profile.id)).toBe("deleted");
  });

  it("OP4: a team moved to another organization leaves the old one's profiles: its agents without one, its coordinator off, the old profile free to delete. Negative: a move within the organization, and another team's agents, change nothing", async () => {
    const [a, b, elsewhere] = [await directoryTeam(db), randomUUID(), await directoryTeam(db)];
    const [organizationId, otherOrganization] = [await organizationOf(db, a), await organizationOf(db, elsewhere)];
    const departmentOf = async (team: string) => (await db.query<{ id: string }>("SELECT department_id::text AS id FROM directory.teams WHERE id = $1", [team])).rows[0]!.id;
    const move = (team: string, departmentId: string) => db.query("UPDATE directory.teams SET department_id = $2 WHERE id = $1", [team, departmentId]);
    await db.query("INSERT INTO directory.teams (id, name, created_at, department_id) VALUES ($1, 'Sales', now(), $2)", [b, await departmentOf(a)]);
    const profile = newProfile(organizationId);
    await agents.forOrganization(organizationId).insertProfile(profile);
    const [moved, bare, stays, coordinator] = [newAgent(a, { profileId: profile.id }), newAgent(a), newAgent(b, { profileId: profile.id }), newAgent(a, { kind: "coordinator", profileId: profile.id })];
    for (const agent of [moved, bare, coordinator]) await agents.forTeam(a).insertAgent(agent);
    await agents.forTeam(b).insertAgent(stays);
    const setting = () => inTeam(db, a, async (tx) => (await tx.query<{ enabled: boolean; version: number }>("SELECT enabled, version FROM coordinators WHERE team_id = $1", [a])).rows[0]);
    await inTeam(db, a, (tx) => tx.query("INSERT INTO coordinators (team_id, agent_id, enabled, runs_per_month, updated_at, version) VALUES ($1, $2, true, 100, now(), 1)", [a, coordinator.id]));

    // Negative: another department of the same organization keeps every choice.
    const sibling = randomUUID();
    await db.query("INSERT INTO directory.departments (id, organization_id, name, created_at) VALUES ($1, $2, 'Sibling', now())", [sibling, organizationId]);
    await move(a, sibling);
    expect(await agents.forTeam(a).findAgent(moved.id)).toMatchObject({ profileId: profile.id, version: 1 });
    expect(await setting()).toEqual({ enabled: true, version: 1 });

    await move(a, await departmentOf(elsewhere));
    expect(await agents.forTeam(a).findAgent(moved.id)).toMatchObject({ profileId: null, version: 2 });
    expect(await agents.forTeam(a).findAgent(coordinator.id)).toMatchObject({ profileId: null, version: 2 });
    expect(await agents.forTeam(a).findAgent(bare.id)).toMatchObject({ profileId: null, version: 1 });
    expect(await setting()).toEqual({ enabled: false, version: 2 });
    expect(await agents.forTeam(b).findAgent(stays.id)).toMatchObject({ profileId: profile.id, version: 1 });
    await agents.forTeam(b).updateAgent(stays.id, 1, { profileId: null });
    expect(await agents.forOrganization(organizationId).deleteProfile(profile.id)).toBe("deleted");
    // It chooses from its new organization's.
    const theirs = newProfile(otherOrganization);
    await agents.forOrganization(otherOrganization).insertProfile(theirs);
    expect(await agents.forTeam(a).updateAgent(moved.id, 2, { profileId: theirs.id })).toMatchObject({ profileId: theirs.id });
  });
});

describe("the connections store (requirement 0004)", () => {
  async function teamWithConnection() {
    const teamId = await directoryTeam(db);
    const agent = newAgent(teamId);
    await agents.forTeam(teamId).insertAgent(agent);
    const connection = { id: randomUUID(), teamId, name: "crm", url: "https://crm.example.test/mcp", auth: "oauth" as const, oauthClient: null, revision: null, createdAt: T0, updatedAt: T0, version: 1 };
    expect(await connections.forTeam(teamId).insertConnection(connection)).toBe("inserted");
    return { teamId, agent, connection, team: connections.forTeam(teamId) };
  }
  const credential = (teamId: string, agentId: string, connectionId: string) => ({
    teamId,
    agentId,
    connectionId,
    kind: "key" as const,
    secret: sealed,
    access: null,
    accessExpiresAt: null,
    scope: null,
    state: "active" as const,
    createdAt: T0,
    updatedAt: T0,
    version: 1,
  });

  it("AS6: a name once per team; one credential per agent and connection, replaced by a new one; deleting the connection takes its credentials", async () => {
    const { team, teamId, agent, connection } = await teamWithConnection();
    expect(await team.insertConnection({ ...connection, id: randomUUID() })).toBe("exists");
    await team.putCredential(credential(teamId, agent.id, connection.id));
    await team.putCredential({ ...credential(teamId, agent.id, connection.id), kind: "oauth", scope: "read" });
    expect(await team.listCredentials(agent.id)).toEqual([expect.objectContaining({ kind: "oauth", scope: "read" })]);
    const marked = await team.updateCredential(agent.id, connection.id, (await team.findCredential(agent.id, connection.id))!.version, { state: "needs-auth" });
    expect(marked?.state).toBe("needs-auth");
    expect(await team.deleteConnection(connection.id)).toBe(true);
    expect(await team.listCredentials()).toEqual([]);
  });

  it("AS7: a pending sign-in is taken once by its state, across teams, and only before it expires", async () => {
    const { teamId, agent, connection, team } = await teamWithConnection();
    const state = randomBytes(32).toString("base64url");
    await team.insertPending({ state, teamId, agentId: agent.id, connectionId: connection.id, userId: "u1", flow: sealed, expiresAt: later(10) });
    expect(await connections.takePending(state, new Date(T0))).toMatchObject({ teamId, agentId: agent.id });
    expect(await connections.takePending(state, new Date(T0)), "used up").toBeUndefined();
    const expired = randomBytes(32).toString("base64url");
    await team.insertPending({ state: expired, teamId, agentId: agent.id, connectionId: connection.id, userId: "u1", flow: sealed, expiresAt: later(10) });
    expect(await connections.takePending(expired, new Date(later(11)))).toBeUndefined();
    expect(await connections.takePending("short", new Date(T0))).toBeUndefined();
    expect((await db.query("SELECT state FROM oauth_pending")).rows, "no state bound, none read").toEqual([]);
  });

  it("negative (AS6): another team's connections and credentials are never listed, found, changed or deleted; a credential never names another team's agent or connection", async () => {
    const a = await teamWithConnection();
    const b = await teamWithConnection();
    await a.team.putCredential(credential(a.teamId, a.agent.id, a.connection.id));
    expect(await b.team.findConnection(a.connection.id)).toBeUndefined();
    expect((await b.team.listConnections()).map((c) => c.id)).toEqual([b.connection.id]);
    expect(await b.team.findCredential(a.agent.id, a.connection.id)).toBeUndefined();
    expect(await b.team.updateCredential(a.agent.id, a.connection.id, 1, { state: "needs-auth" })).toBeUndefined();
    expect(await b.team.deleteConnection(a.connection.id)).toBe(false);
    await expect(b.team.putCredential(credential(b.teamId, a.agent.id, b.connection.id))).rejects.toBeTruthy();
    await expect(b.team.putCredential(credential(b.teamId, b.agent.id, a.connection.id))).rejects.toBeTruthy();
    expect((await db.query("SELECT team_id FROM agent_credentials")).rows).toEqual([]);
  });
});

describe("the credit store (requirement 0006)", () => {
  const at = new Date(T0);
  const stores = () => new PostgresCreditStore(db);

  /** A queued run of a new team, for a reserve to be kept on. */
  async function queuedRun() {
    const { teamId, session } = await teamWithSession();
    const run = newRun({ id: randomUUID(), teamId, sessionId: session.id, agentId: session.agentId, cause: "trigger", queuedAt: T0 });
    await runs.forTeam(teamId).insertRun(run);
    return { teamId, run };
  }

  it("CR5: two calls racing for the last credit: exactly one is reserved; the other is refused by the team's pool", async () => {
    const { teamId, run } = await queuedRun();
    const other = newRun({ id: randomUUID(), teamId, sessionId: randomUUID(), agentId: run.agentId, cause: "trigger", queuedAt: T0 });
    const credit = stores().forTeam(teamId);
    await credit.setOverride(150_000, at);
    const reserve = { month: "2026-11", micros: 100_000, agentId: run.agentId, userId: null };
    const results = await Promise.all([credit.reserve(run.id, reserve), credit.reserve(other.id, reserve)]);
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(results.find((r) => !r.ok)).toMatchObject({ scope: "team" });
    expect(await credit.get(at)).toMatchObject({ reservedMicros: 100_000, spentMicros: 0 });
  });

  it("CR7: a grant sent twice counts once; a correction is a negative grant; the ledger lists them in order", async () => {
    const { teamId } = await queuedRun();
    const credit = stores().forTeam(teamId);
    expect(await credit.get(at)).toMatchObject({ hasCredit: false, limitMicros: null, prepaidMicros: 0 });
    const first = await credit.grant({ amountMicros: 25_000_000, reference: "charge-1", note: null, grantedBy: "host" }, at);
    const again = await credit.grant({ amountMicros: 25_000_000, reference: "charge-1", note: null, grantedBy: "host" }, at);
    expect([first.created, again.created]).toEqual([true, false]);
    expect(again.grant).toEqual(first.grant);
    await credit.grant({ amountMicros: -5_000_000, reference: "correction-1", note: "Charged twice", grantedBy: "admin" }, at);
    expect(await credit.get(at)).toMatchObject({ hasCredit: true, prepaidMicros: 20_000_000 });
    expect((await credit.listGrants()).map((g) => [g.reference, g.amountMicros, g.grantedBy])).toEqual([
      ["charge-1", 25_000_000, "host"],
      ["correction-1", -5_000_000, "admin"],
    ]);
  });

  it("negative (CR9): another team's credit, grants, caps and months are never read or changed", async () => {
    const a = await queuedRun();
    const b = await queuedRun();
    const [mine, theirs] = [stores().forTeam(a.teamId), stores().forTeam(b.teamId)];
    await mine.setOverride(1_000_000, at);
    await mine.grant({ amountMicros: 1_000, reference: "r", note: null, grantedBy: "host" }, at);
    await mine.setCap("agent", a.run.agentId, 10);
    expect((await mine.reserve(a.run.id, { month: "2026-11", micros: 5, agentId: a.run.agentId, userId: null })).ok).toBe(true);
    expect(await theirs.get(at)).toMatchObject({ hasCredit: false, limitMicros: null, prepaidMicros: 0, reservedMicros: 0, caps: [] });
    expect(await theirs.listGrants()).toEqual([]);
    expect(await theirs.removeCap("agent", a.run.agentId)).toBe(false);
    // A run of another team keeps its reserve: neither released nor charged from here.
    const reserved = await mine.reserve(a.run.id, { month: "2026-11", micros: 5, agentId: a.run.agentId, userId: null });
    if (!reserved.ok) throw new Error("not reserved");
    await theirs.releaseRun(a.run.id);
    await theirs.release(reserved.id);
    await theirs.charge(reserved.id, 5, { month: "2026-11", agentId: b.run.agentId, userId: null }, { day: "2026-11-01", userId: null, delta: {}, instanceModelId: randomUUID() });
    expect(await mine.get(at)).toMatchObject({ reservedMicros: 10, spentMicros: 0, caps: [expect.objectContaining({ reservedMicros: 10 })] });
    expect(await theirs.get(at)).toMatchObject({ reservedMicros: 0, spentMicros: 5 });
  });

  it("CR10: reserves are kept per call: one released or charged leaves the run's others; a charge whose reserve is gone still charges, once; an ended run's reserve no longer counts", async () => {
    const { teamId, run } = await queuedRun();
    const credit = stores().forTeam(teamId);
    await credit.setOverride(1_000, at);
    const call = { month: "2026-11", agentId: run.agentId, userId: null };
    const usage = { day: "2026-11-01", userId: null, delta: {}, instanceModelId: randomUUID() };
    const [summary, step] = await Promise.all([credit.reserve(run.id, { ...call, micros: 100 }), credit.reserve(run.id, { ...call, micros: 200 })]);
    if (!summary.ok || !step.ok) throw new Error("not reserved");
    expect(await credit.get(at)).toMatchObject({ reservedMicros: 300 });
    // A claim releases what the run held while its summary was still under way; both charges land, nothing released twice.
    await credit.releaseRun(run.id);
    const again = await credit.reserve(run.id, { ...call, micros: 400 });
    if (!again.ok) throw new Error("not reserved");
    await Promise.all([credit.charge(summary.id, 30, call, usage), credit.release(summary.id), credit.charge(step.id, 50, call, usage)]);
    expect(await credit.get(at)).toMatchObject({ reservedMicros: 400, spentMicros: 80 });
    await credit.charge(again.id, 60, call, usage);
    expect(await credit.get(at)).toMatchObject({ reservedMicros: 0, spentMicros: 140 });
    // Never released, but its run ended: it holds nothing.
    expect((await credit.reserve(run.id, { ...call, micros: 500 })).ok).toBe(true);
    const current = (await runs.forTeam(teamId).findRun(run.id))!;
    await runs.forTeam(teamId).updateRun(run.id, current.version, { state: "cancelled", endedAt: T0, stopReason: "stopped" });
    expect(await credit.get(at)).toMatchObject({ reservedMicros: 0 });
    expect((await credit.reserve(randomUUID(), { ...call, micros: 860 })).ok).toBe(true);
  });

  it("CR10: a call of no run (a shared note's question) keeps its reserve whatever runs end, until it is charged or released", async () => {
    const { teamId, run } = await queuedRun();
    const credit = stores().forTeam(teamId);
    await credit.setOverride(1_000, at);
    const call = { month: "2026-11", agentId: run.agentId, userId: null };
    const question = await credit.reserve(null, { ...call, micros: 600 });
    if (!question.ok) throw new Error("not reserved");
    const current = (await runs.forTeam(teamId).findRun(run.id))!;
    await runs.forTeam(teamId).updateRun(run.id, current.version, { state: "cancelled", endedAt: T0, stopReason: "stopped" });
    // The next reserve sweeps ended runs' reserves: the question's stays and counts.
    expect(await credit.reserve(randomUUID(), { ...call, micros: 600 })).toMatchObject({ ok: false, scope: "team" });
    expect(await credit.get(at)).toMatchObject({ reservedMicros: 600 });
    await credit.charge(question.id, 100, call, { day: "2026-11-01", userId: null, delta: {}, instanceModelId: randomUUID() });
    expect(await credit.get(at)).toMatchObject({ reservedMicros: 0, spentMicros: 100 });
  });
});
