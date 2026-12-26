import type { AgentStore } from "./agents.js";
import type { Directory } from "./directory/index.js";
import { agentHold, SUMMARY_LEAD_MS, type Runner } from "./runner.js";
import { dueRuns, RUN_SLICE_MS, type Run, type RunStore } from "./store.js";
import type { CreditStore } from "./credit.js";
import type { Memory } from "./memory.js";
import { MemoryServiceError } from "./memory-service.js";
import type { Notes } from "./notes.js";
import type { Coordination } from "./coordinator.js";

/**
 * The server's own scheduler (requirement 0001, *Decided*; requirement
 * 0004): each tick, per team, a run whose slice is long over goes back to
 * the queue from its checkpoint (its runner is gone), a run waiting on a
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
 * (rule 9). With a memory (requirement 0005,
 * ME1), each tick a closed session without a proposal gets its one (one
 * whose claim was interrupted or whose call failed or was not made is taken
 * up again after 10 minutes; none for a team whose retention is 0 days), at
 * most 2 at a time per team and 4 in all, the summaries it
 * will read kept past the retention until then, and hourly proposals older
 * than 7 days are dropped, writing nothing. With the coordinators, each tick
 * a hand-over parked with an agent of the host whose handing run ended is
 * withdrawn, and one past its wait or parked with an agent removed
 * meanwhile goes back to the coordinator (requirement 0005, OA5, OA7).
 */

/** A team's retention when the directory names none. */
export const TRANSCRIPT_DAYS = 30;
export const IDLE_SESSION_DAYS = 7;
const DAY_MS = 86_400_000;
/** A working run this long past its slice has no runner any more. */
const LOST_AFTER_MS = RUN_SLICE_MS + 5 * 60_000;
/** Proposals' model calls in flight at most, per team and in all; the rest wait for a later tick. */
export const PROPOSALS_PER_TEAM = 2;
export const PROPOSALS_IN_ALL = 4;

export function createScheduler({
  store,
  agents,
  directory,
  runner,
  credit,
  memory,
  proposes = true,
  notes,
  coordination,
  goneTeams,
  dueFacts,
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
  /** The spaces' memory; without it no proposal is made. */
  memory?: Memory;
  /** False with a memory service in its place: no new proposal, while the open ones still expire. */
  proposes?: boolean;
  /** The notes of personal agents (ME10): each pass, those their owners shared go to the memory service. */
  notes?: Pick<Notes, "handOver" | "dropExpired">;
  /** The spaces' coordinators: each pass, what was parked with an agent of the host is withdrawn or given back as due. */
  coordination?: Pick<Coordination, "returnUntaken">;
  /** Hourly, empties the teams the directory no longer has (`emptyGoneTeams`); none without it. */
  goneTeams?: () => Promise<unknown>;
  /** Hourly, has the memory service delete what a team's only admin asked it to some days ago (ME15). */
  dueFacts?: (teamId: string, only: string | null) => Promise<unknown>;
  now?: () => Date;
  concurrency?: number;
  onError?: (error: unknown) => void;
}) {
  const working = new Set<string>();
  const proposing = new Set<string>();
  const handingOver = new Set<string>();
  const proposingIn = new Map<string, number>();
  let lastHourly = 0;

  async function team(teamId: string, started: Promise<unknown>[]) {
    const runs = store.forTeam(teamId);
    const at = now();
    // Requirement 0005, OA5, OA7: parked hand-overs whose handing run ended are withdrawn, those not taken in time go back to the coordinator, before its runs are picked.
    await coordination?.returnUntaken(teamId);
    // A held team (ADR 0010, rule 6: the host's hold or the manual one) calls no model: its runs, summaries and memory proposals wait until both are lifted.
    const held = (await runs.held()) !== null;
    const open = await runs.listRuns({ states: ["queued", "working", "input_required", "auth_required"] });
    for (const run of open) {
      if (run.state === "working" && !working.has(run.id) && run.sliceStartedAt && at.getTime() - Date.parse(run.sliceStartedAt) > LOST_AFTER_MS)
        await runs.updateRun(run.id, run.version, { state: "queued", queuedAt: at.toISOString(), sliceStartedAt: null });
      if (run.state === "input_required" && run.waitingOn?.kind === "task" && Date.parse(run.waitingOn.nextPollAt) <= at.getTime()) await runs.updateRun(run.id, run.version, { state: "queued", queuedAt: at.toISOString() });
      if (!held && (run.state === "input_required" || run.state === "auth_required") && run.cacheUntil && Date.parse(run.cacheUntil) - at.getTime() <= SUMMARY_LEAD_MS)
        await runner.summarize(teamId, run.id).catch(onError);
    }
    await runs.closeFinishedSessions(at);
    // ME1: a session's end makes its one proposal (closed, idle or its agent removed: every way a session closes).
    if (memory && proposes && !held) {
      let retention: Promise<number | undefined> | undefined;
      for (const sessionId of await memory.endedSessions(teamId)) {
        if (proposing.size >= PROPOSALS_IN_ALL || (proposingIn.get(teamId) ?? 0) >= PROPOSALS_PER_TEAM) break;
        if (proposing.has(sessionId)) continue;
        proposing.add(sessionId);
        proposingIn.set(teamId, (proposingIn.get(teamId) ?? 0) + 1);
        retention ??= directory.retentionDays(teamId).then((days) => days ?? undefined);
        const days = retention;
        started.push(
          days
            .then((retentionDays) => memory.propose(teamId, sessionId, runner.proposalCall, retentionDays))
            .catch(onError)
            .finally(() => {
              proposing.delete(sessionId);
              const left = (proposingIn.get(teamId) ?? 1) - 1;
              if (left > 0) proposingIn.set(teamId, left);
              else proposingIn.delete(teamId);
            }),
        );
      }
    }
    if (notes && !held && !handingOver.has(teamId)) {
      handingOver.add(teamId);
      started.push(
        notes
          .handOver(teamId, runner.proposalCall)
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
      working.add(run.id);
      started.push(
        runner
          .work(teamId, run.id)
          .catch(onError)
          .finally(() => working.delete(run.id)),
      );
    }
  }

  async function hourly(teamId: string) {
    const at = now();
    const runs = store.forTeam(teamId);
    const days = (await directory.retentionDays(teamId)) ?? TRANSCRIPT_DAYS;
    // With a memory, the summaries a session's proposal will read wait for it (made within 7 days of its close), whatever the retention.
    const before = new Date(at.getTime() - days * DAY_MS);
    await runs.purgeTranscripts(before, { at, ...(memory && proposes && days > 0 ? { keepSummaries: await memory.summariesToKeep(teamId, before) } : {}) });
    await runs.closeIdleSessions(new Date(at.getTime() - IDLE_SESSION_DAYS * DAY_MS), at);
    await memory?.dropExpired(teamId);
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
    return started;
  }

  let timer: NodeJS.Timeout | undefined;
  return {
    tick,
    start(intervalMs = 5_000) {
      const loop = async () => {
        await tick().catch(onError);
        timer = setTimeout(loop, intervalMs);
      };
      timer = setTimeout(loop, 0);
    },
    stop() {
      if (timer) clearTimeout(timer);
    },
  };
}
