import type { AgentStore } from "./agents.js";
import type { Directory } from "./directory/index.js";
import { agentHold, SUMMARY_LEAD_MS, type Runner } from "./runner.js";
import { dueRuns, RUN_SLICE_MS, type Run, type RunStore } from "./store.js";
import type { CreditStore } from "./credit.js";
import { MemoryServiceError } from "./memory-service.js";
import type { Notes } from "./notes.js";
import type { Coordination } from "./coordinator.js";
import type { SqlDatabase } from "./db/sql-database.js";

/**
 * The server's own scheduler (requirement 0001, *Decided*; requirement
 * 0004): each tick, per team, a run whose slice is long over goes back to
 * the queue from its checkpoint (its runner is gone; counted, so that a run
 * lost each time ends), a run waiting on a
 * service's task is queued when its poll is due, a waiting run gets its
 * summary before the cache goes cold, sessions asked to close after their
 * run close once it has ended, and due runs are handed to the runner, per
 * agent as many as its cap of active sessions leaves, none of a paused or
 * disabled agent, none waiting on credit (requirement 0006) while its pools
 * have less left than its call's reserve: a raised budget or cap, a grant
 * or a new month makes it claimable again. A run waiting for a free session is so picked up at the
 * first tick after one stops working, a fresh process's first included. Hourly,
 * transcripts of runs ended longer ago than the team's retention
 * (`directory.teams.retention_days`, 30 days when none is set) are purged,
 * sessions idle for 7 days close, agents removed longer ago than the
 * retention are deleted for good with their sessions and what hangs on them
 * (ADR 0009, rule 8), and the rows of a team the directory no longer has go
 * (rule 9). With a memory service (requirement 0005, ME10), each tick the
 * notes their owners shared are handed over, one pass at a time per team,
 * and hourly those not answered in time are dropped. With the coordinators, each tick
 * a hand-over parked with an agent of the host whose handing run ended is
 * withdrawn, and one past its wait or parked with an agent removed
 * meanwhile goes back to the coordinator (requirement 0005, OA5, OA7).
 *
 * It runs only while the process does. When it next has something to do is in
 * the view `host_next_work` (requirement 0002, HK17): a new reason to run at a
 * later time, without a call to the server, belongs there too.
 */

/** A team's retention when the directory names none. */
export const TRANSCRIPT_DAYS = 30;
export const IDLE_SESSION_DAYS = 7;
const DAY_MS = 86_400_000;
/** A working run this long past its slice has no runner any more. */
const LOST_AFTER_MS = RUN_SLICE_MS + 5 * 60_000;
/** A stopping server's runs get this long for the step they are at; platforms commonly kill it 10 seconds after the signal. */
export const DRAIN_MS = 6_000;
/** A run put back while its step was cut off is not taken before a call under way has arrived where it goes. */
const CUT_OFF_PAUSE_MS = 10_000;

/** Keeps when the last hourly pass ended, for `host_next_work`. */
export const recordHourlyPass = (db: SqlDatabase) => (at: Date) =>
  db.query("INSERT INTO hourly_pass (at) VALUES ($1) ON CONFLICT (one) DO UPDATE SET at = GREATEST(hourly_pass.at, excluded.at)", [at.toISOString()]);

export function createScheduler({
  store,
  agents,
  directory,
  runner,
  credit,
  notes,
  coordination,
  goneTeams,
  dueFacts,
  hourlyDone,
  now = () => new Date(),
  concurrency = 4,
  onError = (error: unknown) => console.error("fairlead-agent-server: scheduler:", error instanceof Error ? error.name : "error"),
}: {
  store: RunStore;
  agents: AgentStore;
  directory: Pick<Directory, "allTeams" | "roleOf" | "adminsOf" | "retentionDays" | "purgeRemovedAgents">;
  runner: Runner;
  /** The teams' credit for instance models; without it no run waits on credit. */
  credit?: CreditStore;
  /** The notes of personal agents (ME10): each pass, those their owners shared go to the memory service. */
  notes?: Pick<Notes, "handOver" | "dropExpired">;
  /** The spaces' coordinators: each pass, what was parked with an agent of the host is withdrawn or given back as due. */
  coordination?: Pick<Coordination, "returnUntaken">;
  /** Hourly, empties the teams the directory no longer has (`emptyGoneTeams`); none without it. */
  goneTeams?: () => Promise<unknown>;
  /** Hourly, has the memory service delete what a team's only admin asked it to some days ago (ME15). */
  dueFacts?: (teamId: string, only: string | null) => Promise<unknown>;
  /** Told when an hourly pass over every team ended (`recordHourlyPass`). */
  hourlyDone?: (at: Date) => Promise<unknown>;
  now?: () => Date;
  concurrency?: number;
  onError?: (error: unknown) => void;
}) {
  /** The runs under way here: each with its team and its end. */
  const working = new Map<string, { teamId: string; done: Promise<unknown> }>();
  let stopping = false;
  const handingOver = new Set<string>();
  let lastHourly = 0;

  async function team(teamId: string, started: Promise<unknown>[]) {
    const runs = store.forTeam(teamId);
    const at = now();
    // Requirement 0005, OA5, OA7: parked hand-overs whose handing run ended are withdrawn, those not taken in time go back to the coordinator, before its runs are picked.
    await coordination?.returnUntaken(teamId);
    // A held team (ADR 0010, rule 6: the host's hold or the manual one) calls no model: its runs, summaries and shared notes wait until both are lifted.
    const held = (await runs.held()) !== null;
    const open = await runs.listRuns({ states: ["queued", "working", "input_required", "auth_required"] });
    for (const run of open) {
      if (run.state === "working" && !working.has(run.id) && run.sliceStartedAt && at.getTime() - Date.parse(run.sliceStartedAt) > LOST_AFTER_MS)
        await runs.updateRun(run.id, run.version, { state: "queued", queuedAt: at.toISOString(), sliceStartedAt: null, lostSlices: run.lostSlices + 1 });
      if (run.state === "input_required" && run.waitingOn?.kind === "task" && Date.parse(run.waitingOn.nextPollAt) <= at.getTime()) await runs.updateRun(run.id, run.version, { state: "queued", queuedAt: at.toISOString() });
      if (!held && (run.state === "input_required" || run.state === "auth_required") && run.cacheUntil && Date.parse(run.cacheUntil) - at.getTime() <= SUMMARY_LEAD_MS)
        await runner.summarize(teamId, run.id).catch(onError);
    }
    await runs.closeFinishedSessions(at);
    if (notes && !held && !handingOver.has(teamId)) {
      handingOver.add(teamId);
      started.push(
        notes
          .handOver(teamId, runner.noteCall)
          .catch(onError)
          .finally(() => handingOver.delete(teamId)),
      );
    }
    // A held team's runs wait queued, taking no slot from another team's; the claim refuses them too.
    if (held) return;
    const team = agents.forTeam(teamId);
    const caps = new Map((await team.listAgents()).map((agent) => [agent.id, agent.effective.maxActiveSessions]));
    // Runs whose pool is still short are left out before the picking, so they take none of the agent's slots; the reserve at the call stays the guard.
    const candidates: Run[] = [];
    for (const run of await runs.listRuns({ states: ["queued", "working"] }))
      if (!(run.state === "queued" && run.waitingOn?.kind === "credit" && credit && (await credit.forTeam(teamId).headroom(run.agentId, run.waitingOn.userId, at)) < run.waitingOn.needMicros)) candidates.push(run);
    for (const run of dueRuns(candidates, at, (agentId) => caps.get(agentId) ?? 1)) {
      if (working.size >= concurrency) return;
      if (working.has(run.id) || (await agentHold(await team.findAgent(run.agentId), directory)) !== undefined) continue;
      if (stopping) return;
      const done = runner
        .work(teamId, run.id)
        .catch(onError)
        .finally(() => working.delete(run.id));
      working.set(run.id, { teamId, done });
      started.push(done);
    }
  }

  async function hourly(teamId: string) {
    const at = now();
    const runs = store.forTeam(teamId);
    const days = (await directory.retentionDays(teamId)) ?? TRANSCRIPT_DAYS;
    const before = new Date(at.getTime() - days * DAY_MS);
    await runs.purgeTranscripts(before, { at });
    await runs.closeIdleSessions(new Date(at.getTime() - IDLE_SESSION_DAYS * DAY_MS), at);
    await notes?.dropExpired(teamId, days);
    await directory.purgeRemovedAgents(teamId, before);
  }

  /** One pass over every team; answers the runs it started, to await in tests. */
  async function tick(): Promise<Promise<unknown>[]> {
    const started: Promise<unknown>[] = [];
    const due = now().getTime() - lastHourly >= 3_600_000;
    if (due) lastHourly = now().getTime();
    if (due) await goneTeams?.().catch(onError);
    const teams = await directory.allTeams();
    // Beside the pass, one team after the other: a service that is down costs one wait and holds up no run, one that refuses a team none of the others. The rest goes with the next hour.
    // ponytail: a call per team and hour, though few have anything due; the service would have to say which.
    if (due && dueFacts)
      started.push(
        (async () => {
          let failed: unknown;
          for (const { id } of teams) {
            try {
              const admins = await directory.adminsOf(id);
              await dueFacts(id, admins.length === 1 ? admins[0]!.userId : null);
            } catch (error) {
              failed = error;
              if (error instanceof MemoryServiceError && error.reason === "Unavailable") break;
            }
          }
          if (failed !== undefined) throw failed;
        })().catch(onError),
      );
    // ponytail: every team each tick; a queue of teams with work when there are many.
    for (const { id } of teams) {
      try {
        if (due) await hourly(id);
        await team(id, started);
      } catch (error) {
        onError(error);
      }
    }
    if (due) await hourlyDone?.(now()).catch(onError);
    return started;
  }

  let timer: NodeJS.Timeout | undefined;
  return {
    tick,
    start(intervalMs = 5_000) {
      const loop = async () => {
        await tick().catch(onError);
        if (!stopping) timer = setTimeout(loop, intervalMs);
      };
      timer = setTimeout(loop, 0);
    },
    stop() {
      stopping = true;
      if (timer) clearTimeout(timer);
    },
    /**
     * The server is being stopped (RN21): no run starts any more, those under
     * way go back to the queue after the step they are at, and one still at it
     * after `graceMs` is put back as it is last stored, for whichever server
     * runs next. Its slice here can store nothing after that; the process
     * ends right after.
     */
    async shutdown(graceMs = DRAIN_MS) {
      this.stop();
      runner.drain();
      let grace: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all([...working.values()].map(({ done }) => done)), new Promise((resolve) => (grace = setTimeout(resolve, graceMs)))]);
      clearTimeout(grace);
      await Promise.all(
        [...working].map(async ([id, { teamId }]) => {
          const runs = store.forTeam(teamId);
          // Again when the slice stored something in between.
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const run = await runs.findRun(id);
            if (run?.state !== "working" || (await runs.updateRun(id, run.version, { state: "queued", queuedAt: new Date(now().getTime() + CUT_OFF_PAUSE_MS).toISOString(), sliceStartedAt: null }))) return;
          }
        }).map((put) => put.catch(onError)),
      );
    },
  };
}
