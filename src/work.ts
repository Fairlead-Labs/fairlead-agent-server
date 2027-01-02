import { randomUUID } from "node:crypto";
import type { Agent, AgentStore } from "./agents.js";
import type { Directory } from "./directory/index.js";
import type { TeamSealer } from "./keys.js";
import { noNotifier, type Notifier } from "./notify.js";
import { agentHold } from "./runner.js";
import type { Source } from "./sources.js";
import { hostNames, sealedNames, subjectAskedIn, type CurrentSubject, type HostNames, type HostSubjects, type SubjectRef } from "./subjects.js";
import { dueRuns, newRun, OPEN_RUN_STATES, type ActivityKind, type Question, type Run, type RunStore, type Session, type SessionLabels, type TeamRunStore, type Trigger } from "./store.js";

/**
 * Work intake and the people's side of it (requirement 0004, *Sessions*,
 * *Work intake*): a trigger starts a session or continues one, and queues
 * its run where none is open; an answer resumes the run that waits on it;
 * owners close sessions and stop runs. The API and the host's triggers
 * both come through here; who may call what is the API's to judge. What
 * people do is recorded as the session's activity (*Who acted*).
 */

export class WorkError extends Error {
  /** `fixed`: a personal agent's session keeps its agent's owner as its one owner; `no-subject`: the host has none of that id; `host`: it did not say. */
  constructor(readonly code: "not-found" | "invalid" | "closed" | "forbidden" | "conflict" | "fixed" | "no-subject" | "host") {
    super(`Work: ${code}`);
    this.name = "WorkError";
  }
}

/** The agent a person's look-up at the host is made for: none once it was removed, or the host, which no longer has it, would not answer. */
export const askingAgent = (agent: Agent) => (agent.removedAt === null ? agent.id : undefined);

/** These subjects as the host has them now, for a person's or the host's own call: refused when one is not there, or when the host does not say. */
export async function currentSubjects(host: HostSubjects | undefined, teamId: string, agentId: string | undefined, subjects: readonly SubjectRef[]): Promise<CurrentSubject[]> {
  if (subjects.length === 0) return [];
  const found = await host?.lookup(teamId, agentId, subjects);
  if (!found) throw new WorkError("host");
  return found.map((one) => {
    if (!one) throw new WorkError("no-subject");
    return one;
  });
}

export interface TriggerInput {
  teamId: string;
  agentId: string;
  sender: Trigger["sender"];
  /** The person, for a trigger they sent through the API. */
  userId: string | null;
  event: string;
  reference: string;
  /** Data for the agent (a service's) or the person's message, as text. */
  body: string;
  sessionId?: string;
  ownerUserIds?: string[];
  priority?: Run["priority"];
  dueOn?: string;
  /** Close the session once this trigger's run has ended. */
  close?: boolean;
  /** A host's trigger: the member who acted there (recorded as the session's activity). */
  actorUserId?: string;
  /** The host's labels: a value sets it on the session, null clears it. */
  title?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  taskId?: string | null;
  /** What the work is about (requirement 0005, CO3): opaque, 1–200 printable characters; kept on the trigger and on a session it starts. */
  origin?: string;
  /** What the trigger carries from, for the memory (requirement 0005, *Sources per trigger*): the host's objects (checked as `hostSourcesOf` checks them), a hand-over's record's. */
  sources?: Source[];
  /** Whom and what the host says the trigger is about (requirement 0005, *Subjects*), checked as `subjectsOf` checks them; an empty list says nobody, none that it did not say. */
  subjects?: HostNames;
  /** The host's instruction for this work, written by a person of the team: 1–4,000 characters, not blank, no control character but line breaks. */
  instruction?: string;
}

const EVENT = /^[\x21-\x7e]{1,200}$/;
export const MAX_BODY = 64 * 1024;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const instructionText = (text: string) => [...text].length <= 4_000 && text.trim() !== "" && !/\p{Cc}/u.test(text.replace(/\r?\n/g, ""));
const LABEL_KEYS = ["title", "projectId", "projectName", "taskId"] as const;
/** A title or project name: 1–200 characters after trimming, no control characters. */
const labelText = (value: string) => {
  const text = value.trim();
  return [...text].length >= 1 && [...text].length <= 200 && !/\p{Cc}/u.test(text) ? text : undefined;
};

/** The labels a trigger names, checked; null clears. */
function labelsOf(input: TriggerInput): Partial<SessionLabels> {
  const labels: Partial<SessionLabels> = {};
  for (const key of LABEL_KEYS) {
    const value = input[key];
    if (value === undefined) continue;
    if (value === null) labels[key] = null;
    else {
      const checked = key === "title" || key === "projectName" ? labelText(value) : EVENT.test(value) ? value : undefined;
      if (checked === undefined) throw new WorkError("invalid");
      labels[key] = checked;
    }
  }
  return labels;
}

export function createWork({
  store,
  agents,
  directory,
  sealer,
  notifier = noNotifier,
  subjects,
  now = () => new Date(),
}: {
  store: RunStore;
  agents: AgentStore;
  directory: Pick<Directory, "roleOf" | "standingIn">;
  sealer: TeamSealer;
  notifier?: Notifier;
  /** The host's word on subjects; without it no question of kind `subject` is answered with one. */
  subjects?: HostSubjects;
  now?: () => Date;
}) {
  const at = () => now().toISOString();

  /** The open run of a session, if any. */
  const openRun = async (runs: TeamRunStore, sessionId: string) => (await runs.listRuns({ sessionId, states: OPEN_RUN_STATES }))[0];

  /** Queues the session's next run unless one is open (a second open run is refused by the database). */
  async function queueRun(runs: TeamRunStore, session: Session, fields: Pick<Run, "priority" | "dueOn">) {
    if (await openRun(runs, session.id)) return;
    await runs
      .insertRun(newRun({ id: randomUUID(), teamId: session.teamId, sessionId: session.id, agentId: session.agentId, cause: "trigger", queuedAt: at(), ...fields }))
      .catch((error: unknown) => {
        if ((error as { code?: unknown }).code !== "23505") throw error;
      });
  }

  /** Whether the session's run waits for a free session: queued, and not among the agent's runs its cap lets start now. */
  async function waitsForCap(runs: TeamRunStore, agent: Agent, sessionId: string) {
    const live = await runs.listRuns({ agentId: agent.id, states: ["queued", "working"] });
    const mine = live.find((run) => run.sessionId === sessionId);
    return mine?.state === "queued" && Date.parse(mine.queuedAt) <= now().getTime() && !dueRuns(live, now(), () => agent.effective.maxActiveSessions).some((run) => run.id === mine.id);
  }

  /** Refuses anyone who is neither a member of the team nor an admin of its organization or department. */
  async function inTeamOrAbove(teamId: string, userIds: readonly string[]) {
    for (const id of userIds) if ((await directory.standingIn(teamId, id)) === undefined) throw new WorkError("invalid");
  }

  /** The owners of a new session: the agent's owner alone for a personal agent, else those named, else its starter, else its default owners. */
  const firstOwners = (agent: Agent, named: string[] | undefined, starter: string | null) =>
    agent.ownerUserId !== null ? [agent.ownerUserId] : (named ?? (starter ? [starter] : [...agent.defaultOwnerUserIds]));

  const record = (runs: TeamRunStore, sessionId: string, userId: string, kind: ActivityKind, when: string, event: string | null = null) =>
    runs.insertActivity({ id: randomUUID(), sessionId, userId, kind, event, at: when });

  /** A run's state changed by compare-and-set, tried again while the runner saves meanwhile. */
  async function changeRun(runs: TeamRunStore, runId: string, change: (run: Run) => Parameters<TeamRunStore["updateRun"]>[2] | undefined): Promise<Run | undefined> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const run = await runs.findRun(runId);
      const changes = run && change(run);
      if (!run || !changes) return undefined;
      const next = await runs.updateRun(run.id, run.version, changes);
      if (next) return next;
    }
    throw new WorkError("conflict");
  }

  let runEnded: ((teamId: string, run: Run, coordinator: boolean) => Promise<void>) | undefined;
  /**
   * A run ended here (stopped, its session closed): handed to the coordination (requirement 0005: a coordinator's, HO5; what a
   * team agent's parked with an agent of the host, OA7) and the host told, never of the coordinator's, which it knows nothing of.
   */
  async function ended(teamId: string, run: Run, stopReason: string) {
    const coordinator = (await agents.forTeam(teamId).findAgent(run.agentId))?.kind === "coordinator";
    await runEnded?.(teamId, run, coordinator);
    if (coordinator) return;
    notifier.notify({ type: "run.ended", teamId, agentId: run.agentId, sessionId: run.sessionId, runId: run.id, state: "cancelled", stopReason });
  }

  async function withdrawQuestions(runs: TeamRunStore, runId: string) {
    for (const question of await runs.listQuestions({ state: "open" })) if (question.runId === runId) await runs.updateQuestion(question.id, question.version, { state: "withdrawn" });
  }

  /** An answer to a question of kind `subject`: the subject as the host has it now, and what is kept of it for the session: where it covers nothing it settles nothing there, but the name may be theirs. */
  async function subjectAnswer(question: Question, agent: Agent, userId: string, given: SubjectRef | null) {
    const { name, covers } = await subjectAskedIn(sealer, question);
    const [now] = await currentSubjects(subjects, question.teamId, askingAgent(agent), given ? [given] : []);
    const subject = now ? { kind: now.kind, id: now.id } : null;
    const names = await sealedNames(sealer, question.teamId, [{ name, subject, covers: covers ?? [] }], { sessionId: question.sessionId, triggerId: null, settledBy: userId, settledAt: at() });
    return { text: JSON.stringify(subject), names };
  }

  return {
    /** The coordination's handler for a run ended here (requirement 0005, HO5, OA7); set once, by the coordination. */
    onRunEnded(handler: (teamId: string, run: Run, coordinator: boolean) => Promise<void>) {
      runEnded = handler;
    },

    /**
     * A trigger in: the session it started or continued, whether its sender
     * had sent this reference before (then nothing new is queued), and
     * whether its session's run waits for a free session (the agent's cap of
     * active sessions). Never refused for the cap. A trigger whose reference
     * is the task the session's open run waits on makes that run due now.
     */
    async receive(input: TriggerInput): Promise<{ sessionId: string; triggerId: string; duplicate: boolean; queued: boolean }> {
      if (!EVENT.test(input.event) || !EVENT.test(input.reference) || Buffer.byteLength(input.body) > MAX_BODY) throw new WorkError("invalid");
      if (input.origin !== undefined && !EVENT.test(input.origin)) throw new WorkError("invalid");
      if (input.instruction !== undefined && !instructionText(input.instruction)) throw new WorkError("invalid");
      if (input.dueOn !== undefined && (!DAY.test(input.dueOn) || Number.isNaN(Date.parse(input.dueOn)))) throw new WorkError("invalid");
      const labels = labelsOf(input);
      if (input.actorUserId !== undefined) await inTeamOrAbove(input.teamId, [input.actorUserId]);
      const agent = await agents.forTeam(input.teamId).findAgent(input.agentId);
      if ((await agentHold(agent, directory)) === "removed") throw new WorkError("not-found");
      // The coordinator takes work only from the coordination (requirement 0005): no person or host gives it any. The memory's row takes none (ME16).
      if (agent!.kind === "memory" || (agent!.kind === "coordinator" && input.sender !== "coordinator")) throw new WorkError("not-found");
      const runs = store.forTeam(input.teamId);
      if (input.ownerUserIds) {
        if (input.ownerUserIds.length > 50) throw new WorkError("invalid");
        await inTeamOrAbove(input.teamId, input.ownerUserIds);
      }

      // A reference its sender sent before starts nothing new.
      const known = await runs.findTriggerByReference(agent!.id, input.sender, input.reference);
      if (known) return { sessionId: known.sessionId, triggerId: known.id, duplicate: true, queued: await waitsForCap(runs, agent!, known.sessionId) };

      let session: Session | undefined;
      if (input.sessionId !== undefined) {
        session = await runs.findSession(input.sessionId);
        if (!session || session.agentId !== agent!.id) throw new WorkError("not-found");
        if (session.state !== "open") throw new WorkError("closed");
      } else {
        const stamp = at();
        const id = randomUUID();
        session = {
          id,
          teamId: input.teamId,
          agentId: agent!.id,
          state: "open",
          closeReason: null,
          ownerUserIds: firstOwners(agent!, input.ownerUserIds, input.userId),
          startedByUserId: input.userId,
          createdAt: stamp,
          updatedAt: stamp,
          lastActivityAt: stamp,
          closedAt: null,
          closeAfterRun: false,
          title: labels.title ?? null,
          projectId: labels.projectId ?? null,
          projectName: labels.projectName ?? null,
          taskId: labels.taskId ?? null,
          origin: input.origin ?? id,
          version: 1,
        };
        // ponytail: two first sends of one reference at once may leave an empty session, closed as idle after 7 days.
        await runs.insertSession(session);
        await runs.addUsage(stamp.slice(0, 10), agent!.id, input.userId, { sessions: 1 });
      }

      const trigger: Trigger = {
        id: randomUUID(),
        teamId: input.teamId,
        sessionId: session.id,
        agentId: agent!.id,
        sender: input.sender,
        userId: input.userId,
        event: input.event,
        reference: input.reference,
        body: await sealer.seal(input.teamId, "trigger", input.body),
        receivedAt: at(),
        runId: null,
        origin: input.origin ?? null,
        // A list given is kept as it is, an empty one known to hold no source (a hand-over's, an approval's decision); none given is unknown.
        sources: input.sources ?? null,
        instruction: input.instruction === undefined ? null : await sealer.seal(input.teamId, "instruction", input.instruction),
      };
      const settled = input.subjects ? await sealedNames(sealer, input.teamId, hostNames(input.subjects), { sessionId: session.id, triggerId: trigger.id, settledBy: null, settledAt: trigger.receivedAt }) : undefined;
      const stored = await runs.insertTrigger(trigger, settled);
      if (stored.stored === "exists")
        return { sessionId: stored.trigger.sessionId, triggerId: stored.trigger.id, duplicate: true, queued: await waitsForCap(runs, agent!, stored.trigger.sessionId) };
      await runs.touchSession(session.id, trigger.receivedAt);
      if (input.sessionId !== undefined) await runs.labelSession(session.id, labels);
      // Its reference is the task the open run waits on: that run's poll is due now, and the trigger,
      // handed to it, only wakes it (the task's outcome is what the run reads).
      const waiting = await openRun(runs, session.id);
      const wakes = waiting?.waitingOn?.kind === "task" && waiting.waitingOn.taskId === input.reference;
      if (input.sender === "user" && input.userId !== null) await record(runs, session.id, input.userId, input.sessionId === undefined ? "started" : "message", trigger.receivedAt);
      else if (input.actorUserId !== undefined) await record(runs, session.id, input.actorUserId, wakes ? "approval" : "host-action", trigger.receivedAt, wakes ? null : input.event);
      if (wakes) {
        await runs.deliverTriggers([trigger.id], waiting.id);
        await changeRun(runs, waiting.id, (r) =>
          (r.state === "input_required" || r.state === "queued") && r.waitingOn?.kind === "task" && r.waitingOn.taskId === input.reference ? { state: "queued", queuedAt: at() } : undefined,
        );
      }
      // A person's message has a run that waits for its next try after an outage tried at once.
      else if (input.sender === "user" && waiting) await changeRun(runs, waiting.id, (r) => (r.state === "queued" && r.retries > 0 && r.waitingOn === null ? { queuedAt: at() } : undefined));
      await queueRun(runs, session, { priority: input.priority ?? null, dueOn: input.dueOn ?? null });
      if (input.close === true) await runs.closeAfterRun(session.id);
      return { sessionId: session.id, triggerId: trigger.id, duplicate: false, queued: await waitsForCap(runs, agent!, session.id) };
    },

    /**
     * An answer to a question by one of its session's owners (any member while the session has none): the run that waits on it goes on, or, for a runner question answered `stop`, ends.
     * A `loop` question's run was stopped by the coordinator's loop rule (requirement 0005): its answer goes to the session as the person's message.
     * A `subject` question is answered with a subject the host has, or null for not known, by whoever may read the session, which is the caller's to judge, a personal agent's by its owner alone; where the name stood for none, the answer holds for the session.
     */
    async answer(teamId: string, questionId: string, userId: string, answer: string | { subject: SubjectRef | null }): Promise<Question> {
      const runs = store.forTeam(teamId);
      const question = await runs.findQuestion(questionId);
      if (!question) throw new WorkError("not-found");
      const session = await runs.findSession(question.sessionId);
      const agent = session && question.kind === "subject" ? await agents.forTeam(teamId).findAgent(session.agentId) : undefined;
      const may = question.kind === "subject" ? agent && (agent.ownerUserId ?? userId) === userId : session && (session.ownerUserIds.length === 0 || session.ownerUserIds.includes(userId));
      if (!session || !may) throw new WorkError("forbidden");
      if (question.state !== "open") throw new WorkError("closed");
      if ((question.kind === "subject") === (typeof answer === "string")) throw new WorkError("invalid");
      const { text, names } = typeof answer === "string" ? { text: answer.trim(), names: undefined } : await subjectAnswer(question, agent!, userId, answer.subject);
      if (question.kind === "runner" ? text !== "continue" && text !== "stop" : text.length < 1 || text.length > 4000) throw new WorkError("invalid");
      const answered = await runs.updateQuestion(question.id, question.version, { state: "answered", answer: await sealer.seal(teamId, "answer", text), answeredBy: userId, answeredAt: at() }, names);
      if (!answered) throw new WorkError("conflict");
      notifier.notify({ type: "question.answered", teamId, agentId: session.agentId, sessionId: session.id, runId: question.runId, questionId: question.id, kind: question.kind });
      const stop = question.kind === "runner" && text === "stop";
      const run = await changeRun(runs, question.runId, (r) =>
        r.state === "input_required" && r.waitingOn && "questionId" in r.waitingOn && r.waitingOn.questionId === question.id
          ? stop
            ? { state: "cancelled", endedAt: at(), stopReason: "stopped-by-owner", waitingOn: null }
            : { state: "queued", queuedAt: at() }
          : undefined,
      );
      if (run && stop) await ended(teamId, run, "stopped-by-owner");
      await record(runs, session.id, userId, "answered", answered.answeredAt!);
      if (question.kind === "loop" && session.state === "open")
        await this.receive({ teamId, agentId: session.agentId, sender: "user", userId, event: "message", reference: randomUUID(), body: text, sessionId: session.id });
      await runs.touchSession(session.id, at());
      return answered;
    },

    /** Stops an open run (`cancelled`); its open question is withdrawn. The runner's next save fails, and the host refuses the run from its next call. `by`: the person who stopped it. */
    async stopRun(teamId: string, runId: string, by?: string): Promise<Run> {
      const runs = store.forTeam(teamId);
      const run = await changeRun(runs, runId, (r) => (OPEN_RUN_STATES.includes(r.state) ? { state: "cancelled", endedAt: at(), stopReason: "stopped", sliceStartedAt: null, waitingOn: null } : undefined));
      if (!run) throw new WorkError((await runs.findRun(runId)) ? "closed" : "not-found");
      await withdrawQuestions(runs, run.id);
      if (by !== undefined) await record(runs, run.sessionId, by, "stopped", run.endedAt!);
      await ended(teamId, run, "stopped");
      return run;
    },

    /** Closes a session: its open run stopped, no more triggers taken. `by`: the person who closed it. */
    async closeSession(teamId: string, sessionId: string, reason: "closed" | "agent-removed" = "closed", by?: string): Promise<Session> {
      const runs = store.forTeam(teamId);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const session = await runs.findSession(sessionId);
        if (!session) throw new WorkError("not-found");
        if (session.state === "closed") return session;
        const open = await openRun(runs, sessionId);
        if (open) await this.stopRun(teamId, open.id).catch(() => undefined);
        const closed = await runs.updateSession(session.id, session.version, { state: "closed", closeReason: reason, closedAt: at(), updatedAt: at() });
        if (closed) {
          if (by !== undefined) await record(runs, closed.id, by, "closed", closed.closedAt!);
          return closed;
        }
      }
      throw new WorkError("conflict");
    },

    /** A team agent's session's owners; a personal agent's keep its owner (`fixed`). `by`: the person who changed them. */
    async changeOwners(teamId: string, sessionId: string, version: number, ownerUserIds: string[], by?: string): Promise<Session> {
      const runs = store.forTeam(teamId);
      const before = await runs.findSession(sessionId);
      if (!before) throw new WorkError("not-found");
      const agent = await agents.forTeam(teamId).findAgent(before.agentId);
      if (agent && agent.ownerUserId !== null) throw new WorkError("fixed");
      if (ownerUserIds.length > 50) throw new WorkError("invalid");
      await inTeamOrAbove(teamId, ownerUserIds);
      const session = await runs.updateSession(sessionId, version, { ownerUserIds: [...new Set(ownerUserIds)], updatedAt: at() });
      if (!session) throw new WorkError("conflict");
      if (by !== undefined) await record(runs, session.id, by, "owners", session.updatedAt);
      return session;
    },

    /** The agent was signed in again at a connection: its runs waiting on that go on. */
    async reconnected(teamId: string, agentId: string, connection: string): Promise<number> {
      const runs = store.forTeam(teamId);
      let resumed = 0;
      for (const run of await runs.listRuns({ agentId, states: ["auth_required"] })) {
        if (run.waitingOn?.kind !== "credential" || run.waitingOn.connection !== connection) continue;
        if (await runs.updateRun(run.id, run.version, { state: "queued", queuedAt: at() })) resumed += 1;
      }
      return resumed;
    },
  };
}

export type Work = ReturnType<typeof createWork>;
