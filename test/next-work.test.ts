import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SUMMARY_LEAD_MS, SUMMARY_MIN_TOKENS } from "../src/runner.js";
import { createScheduler, inTeam, recordHourlyPass, SERVER_SCHEMA, type Run } from "../src/index.js";
import { newAgent } from "./support/db.js";
import { call, startWorld, type World } from "./support/world.js";

/**
 * When the server next has work (requirement 0002, HK17): the view
 * `host_next_work`, for a host whose platform stops a server nobody calls.
 */

const HOUR = 3_600_000;
const START = new Date("2026-11-21T09:00:00.000Z");
const PASS_DUE = new Date(START.getTime() + 6 * HOUR);

let w: World;
beforeAll(async () => {
  w = await startWorld();
});
afterAll(async () => {
  await w.close();
});
beforeEach(async () => {
  for (const { id } of await w.directory.allTeams())
    for (const run of await w.store.forTeam(id).listRuns({ states: ["queued", "working", "input_required", "auth_required"] })) await w.work.stopRun(id, run.id);
  await w.db.query("DELETE FROM hourly_pass");
  await recordHourlyPass(w.db)(START);
  w.anthropic.reset();
  w.hostTools.splice(0);
  w.at = new Date(START);
});

const dueAt = async () => (await w.db.query<{ due_at: Date }>(`SELECT due_at FROM ${SERVER_SCHEMA}.host_next_work`)).rows[0]!.due_at;
const queue = async (teamId: string, agentId: string) => {
  const { sessionId } = await w.work.receive({ teamId, agentId, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "{}" });
  return (await w.store.forTeam(teamId).listRuns({ sessionId })).at(-1)!;
};
const change = async (run: Run, changes: Partial<Run>) => {
  const runs = w.store.forTeam(run.teamId);
  await runs.updateRun(run.id, (await runs.findRun(run.id))!.version, changes);
};

describe("host_next_work (requirement 0002, HK17)", () => {
  it("a queued run is due at its turn, a working one from its slice's start until it stops, its process gone or not, a held team's too", async () => {
    const { teamId, agent } = await w.team();
    const run = await queue(teamId, agent.id);
    expect(await dueAt()).toEqual(START);
    await w.store.forTeam(teamId).claim(run.id, new Date(START.getTime() + 1_000));
    expect(await dueAt()).toEqual(new Date(START.getTime() + 1_000));
    await w.store.forTeam(teamId).setHeld("host", true, START.toISOString());
    expect(await dueAt(), "a held team's working run").toEqual(new Date(START.getTime() + 1_000));
    await w.work.stopRun(teamId, run.id);
    expect(await dueAt(), "ended").toEqual(PASS_DUE);
  });

  it("a run queued for a service's next poll is due then; the earliest of two teams' runs counts", async () => {
    const [one, two] = [await w.team(), await w.team()];
    const later = new Date(START.getTime() + 10 * 60_000);
    await change(await queue(one.teamId, one.agent.id), { queuedAt: later.toISOString() });
    expect(await dueAt()).toEqual(later);
    await queue(two.teamId, two.agent.id);
    expect(await dueAt()).toEqual(START);
  });

  it("negative: a run waiting on a person is not due", async () => {
    const { teamId, agent } = await w.team();
    await queue(teamId, agent.id);
    w.anthropic.script(call("ask_person", { question: "Which account?" }));
    await w.tick();
    expect((await w.store.forTeam(teamId).listRuns({ states: ["input_required"] })).length).toBe(1);
    expect(await dueAt()).toEqual(PASS_DUE);
  });

  it("negative: a queued run is not due while its team is held, its agent paused, removed or without its owner, or while it waits on credit; due again once that ends", async () => {
    const { teamId, agent, member } = await w.team();
    const runs = w.store.forTeam(teamId);
    const run = await queue(teamId, agent.id);
    const agents = w.agents.forTeam(teamId);
    const update = async (id: string, changes: Parameters<typeof agents.updateAgent>[2]) => agents.updateAgent(id, (await agents.findAgent(id))!.version, changes);

    for (const kind of ["host", "manual"] as const) {
      await runs.setHeld(kind, true, START.toISOString());
      expect(await dueAt(), `${kind} hold`).toEqual(PASS_DUE);
      await runs.setHeld(kind, false, START.toISOString());
      expect(await dueAt()).toEqual(START);
    }
    await update(agent.id, { paused: true });
    expect(await dueAt(), "paused").toEqual(PASS_DUE);
    await update(agent.id, { paused: false });
    expect(await dueAt()).toEqual(START);

    await change(run, { waitingOn: { kind: "credit", callId: null, scope: "team", needMicros: 5, userId: null } });
    expect(await dueAt(), "waiting on credit").toEqual(PASS_DUE);
    await change(run, { waitingOn: null });
    expect(await dueAt()).toEqual(START);

    await w.db.query("UPDATE directory.agents SET removed_at = now() WHERE id = $1", [agent.id]);
    expect(await dueAt(), "removed").toEqual(PASS_DUE);

    const personal = newAgent(teamId, { profileId: agent.profileId, ownerUserId: member });
    await agents.insertAgent(personal);
    await queue(teamId, personal.id);
    expect(await dueAt(), "its owner in the team").toEqual(START);
    await w.db.query("DELETE FROM directory.members WHERE team_id = $1 AND user_id = $2", [teamId, member]);
    expect(await dueAt(), "its owner left").toEqual(PASS_DUE);
  });

  it("a long conversation waiting on a person is due shortly before its prompt cache goes cold, for its summary; negative: a short one, one with its summary, one of a held team or one whose cache is cold already is not", async () => {
    const { teamId, agent } = await w.team();
    const runs = w.store.forTeam(teamId);
    // Its window is compared with the database's clock.
    const warm = new Date(Date.now() + HOUR);
    const waiting = async (input: number, cacheUntil: Date) => {
      await queue(teamId, agent.id);
      w.anthropic.script(call("ask_person", { question: "Which account?" }, undefined, { input, output: 20 }));
      await w.tick();
      const run = (await runs.listRuns({ states: ["input_required"] })).at(-1)!;
      await change(run, { cacheUntil: cacheUntil.toISOString() });
      return run;
    };
    await recordHourlyPass(w.db)(warm);
    const pass = new Date(warm.getTime() + 6 * HOUR);
    await waiting(SUMMARY_MIN_TOKENS, warm);
    expect(await dueAt(), "short").toEqual(pass);
    await waiting(SUMMARY_MIN_TOKENS + 1, new Date(Date.now() - 1_000));
    expect(await dueAt(), "cold").toEqual(pass);
    const run = await waiting(SUMMARY_MIN_TOKENS + 1, warm);
    expect(await dueAt()).toEqual(new Date(warm.getTime() - SUMMARY_LEAD_MS));
    await runs.setHeld("host", true, START.toISOString());
    expect(await dueAt(), "held").toEqual(pass);
    await runs.setHeld("host", false, START.toISOString());
    await change(run, { summary: await w.sealer.seal(teamId, "summary", "So far.") });
    expect(await dueAt(), "with its summary").toEqual(pass);
  });

  it("a parked hand-over is due when its wait ends; negative: one not parked is not", async () => {
    const { teamId, agent } = await w.team();
    const run = await queue(teamId, agent.id);
    await w.work.stopRun(teamId, run.id);
    const [record, handOver, until] = [randomUUID(), randomUUID(), new Date(START.getTime() + 2 * HOUR)];
    const inOne = (sql: string, params: unknown[]) => inTeam(w.db, teamId, (tx) => tx.query(sql, params));
    await inOne("INSERT INTO coordination_records (id, team_id, origin, state, created_at, updated_at) VALUES ($1, $2, 'o', 'open', now(), now())", [record, teamId]);
    await inOne("INSERT INTO hand_overs (id, team_id, record_id, run_id, session_id, agent_id, refs, body, created_at) VALUES ($1, $2, $3, $4, $5, $6, '[]', '{}', now())", [handOver, teamId, record, run.id, run.sessionId, agent.id]);
    expect(await dueAt()).toEqual(PASS_DUE);
    await inOne("UPDATE hand_overs SET parked_agent_id = $2, parked_until = $3 WHERE id = $1", [handOver, agent.id, until.toISOString()]);
    expect(await dueAt()).toEqual(until);
    await inOne("UPDATE hand_overs SET parked_agent_id = NULL, parked_until = NULL WHERE id = $1", [handOver]);
    expect(await dueAt(), "taken or given back").toEqual(PASS_DUE);
  });

  it("the hourly pass is due six hours after the last, at once without one; the scheduler records each and an older one moves nothing back", async () => {
    await w.db.query("DELETE FROM hourly_pass");
    expect(Math.abs((await dueAt()).getTime() - Date.now())).toBeLessThan(60_000);
    const scheduler = createScheduler({ store: w.store, agents: w.agents, directory: w.directory, runner: w.runner, now: () => w.at, hourlyDone: recordHourlyPass(w.db), onError: (error) => { throw error; } });
    await scheduler.tick();
    expect(await dueAt()).toEqual(PASS_DUE);
    w.advance(30 * 60_000);
    await scheduler.tick();
    expect(await dueAt(), "no hourly pass within the hour").toEqual(PASS_DUE);
    w.advance(30 * 60_000);
    await scheduler.tick();
    expect(await dueAt()).toEqual(new Date(PASS_DUE.getTime() + HOUR));
    await recordHourlyPass(w.db)(START);
    expect(await dueAt()).toEqual(new Date(PASS_DUE.getTime() + HOUR));
  });

  it("one row with one column, read across teams by a role granted only it; negative: that role reads no table and records no pass", async () => {
    const { teamId, agent } = await w.team();
    await queue(teamId, agent.id);
    await w.db.query("RESET ROLE");
    await w.db.query("CREATE ROLE next_work_host NOSUPERUSER");
    await w.db.query(`GRANT USAGE ON SCHEMA ${SERVER_SCHEMA} TO next_work_host`);
    await w.db.query(`GRANT SELECT ON ${SERVER_SCHEMA}.host_next_work TO next_work_host`);
    await w.db.query("SET ROLE next_work_host");
    try {
      expect((await w.db.query(`SELECT * FROM ${SERVER_SCHEMA}.host_next_work`)).rows).toEqual([{ due_at: START }]);
      for (const table of ["runs", "agents", "hand_overs", "team_holds", "hourly_pass", "host_runs"]) await expect(w.db.query(`SELECT 1 FROM ${SERVER_SCHEMA}.${table}`), table).rejects.toThrow(/permission denied/);
      await expect(recordHourlyPass({ query: (sql, params) => w.db.query(sql.replace("hourly_pass (", `${SERVER_SCHEMA}.hourly_pass (`), params) })(START)).rejects.toThrow(/permission denied/);
    } finally {
      await w.db.query("SET ROLE app");
    }
  });
});
