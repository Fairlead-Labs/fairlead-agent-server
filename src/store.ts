import { inTeam, withSettings, type SqlDatabase, type TransactionalSqlDatabase } from "./db/sql-database.js";
import { ACTIVE_SESSIONS_SQL } from "./agents.js";
import type { TeamScoped } from "./db/team-scoped.js";
import type { SealedValue } from "./keys.js";
import type { AgentRunReader, RunAdmission } from "./runs.js";
import type { Source } from "./memory.js";

/**
 * The work store (requirements 0001 and 0004): sessions, the triggers they
 * took, runs and their steps, questions and usage, on Postgres. Every
 * operation runs in its team's transaction, so row-level security on
 * `team_id` admits only that team's rows; the one crossing is a run read
 * by its id (`AgentRunReader`). `test/stores.test.ts` holds it to its
 * contract on PGlite.
 */

export const RUN_STATES = ["queued", "working", "input_required", "auth_required", "completed", "cancelled", "failed"] as const;
export type RunState = (typeof RUN_STATES)[number];
/** A run that has not ended: one per session at most. */
export const OPEN_RUN_STATES: readonly RunState[] = ["queued", "working", "input_required", "auth_required"];
export const ENDED_RUN_STATES: readonly RunState[] = ["completed", "cancelled", "failed"];

/** The server's own slice (requirement 0001, *Limits*): a run works 15 minutes at most, then checkpoints and is queued again. Never *None*. */
export const RUN_SLICE_MS = 15 * 60_000;

/** Why the runner asks the session's owners itself (requirement 0001, *Runner questions*). */
export const RUNNER_QUESTION_CAUSES = ["injection", "repeated-call", "unknown-outcome", "runs-used"] as const;
export type RunnerQuestionCause = (typeof RUNNER_QUESTION_CAUSES)[number];

/** Why a run was made: new work, an answer to the runs-used question, or the same work going on after a limit. Fixed at creation. */
export type RunCause = "trigger" | "answer" | "continue";

export interface Session {
  id: string;
  teamId: string;
  agentId: string;
  state: "open" | "closed";
  closeReason: "closed" | "idle" | "agent-removed" | null;
  /** Users of the team; empty = the whole team. */
  ownerUserIds: string[];
  /** The user who started it through the API (the user its usage counts for), else null. */
  startedByUserId: string | null;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  closedAt: string | null;
  /** Closes once its run has ended and no trigger waits (a trigger's `close`). */
  closeAfterRun: boolean;
  /** The host's labels (requirement 0004, *Work intake*): for listing only, never sent to the model. */
  title: string | null;
  projectId: string | null;
  projectName: string | null;
  taskId: string | null;
  /** What started its work (requirement 0005, CO3): the origin its first trigger named, else its own id. */
  origin: string;
  version: number;
}

export type SessionLabels = Pick<Session, "title" | "projectId" | "projectName" | "taskId">;

/** Where a session stands, for its page and the list's filter (requirement 0004, *The sessions list*). */
export const SESSION_STATUSES = ["working", "queued", "answer", "approval", "signin", "idle", "closed"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

/** A session's status from its open run: closed; idle without one; else what the run does or waits for (the same order as the list's SQL). */
export function sessionStatus(session: Pick<Session, "state">, open: Pick<Run, "state" | "waitingOn"> | undefined): SessionStatus {
  if (session.state === "closed") return "closed";
  if (!open) return "idle";
  if (open.state === "working") return "working";
  const waiting = open.waitingOn?.kind;
  if (waiting === "question" || waiting === "runner-question") return "answer";
  if (waiting === "task") return "approval";
  if (open.state === "auth_required" || waiting === "credential") return "signin";
  return "queued";
}

/** What a person did in a session (requirement 0004, *Who acted*): kept as facts, with no content. */
export const ACTIVITY_KINDS = ["started", "message", "answered", "stopped", "closed", "owners", "approval", "host-action", "withdrawn"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];
export interface Activity {
  id: string;
  sessionId: string;
  userId: string;
  kind: ActivityKind;
  /** A host action's event name; else null. */
  event: string | null;
  at: string;
}
/** A person's latest action in a session. */
export type LatestActivity = Pick<Activity, "userId" | "kind" | "at">;

/** The list's query (requirement 0004, *The sessions list*): every filter optional; `viewer` is who reads, `hidePersonal` whether others' personal agents' sessions are left out. The coordinator's sessions are never listed (requirement 0005, CO5). */
export interface SessionPageQuery {
  viewer: string;
  hidePersonal: boolean;
  state: "open" | "closed" | "all";
  agentId?: string;
  /** A project's id, or null for sessions without one. */
  projectId?: string | null;
  status?: SessionStatus;
  /** A user among the explicit owners, or null for sessions without any. */
  assignee?: string | null;
  active?: string;
  mine?: boolean;
  q?: string;
  limit: number;
  /** After this session in the order (newest activity first). */
  after?: { lastActivityAt: string; id: string };
}
export interface SessionPage {
  sessions: { session: Session; status: SessionStatus; run: Run | null }[];
  more: boolean;
  total: number;
  counts: { open: number; waiting: number };
}

export interface Trigger {
  id: string;
  teamId: string;
  sessionId: string;
  agentId: string;
  /** `coordinator`: sent by the coordination (requirement 0005), a hand-over to the coordinator or work it passes on. */
  sender: "host" | "user" | "coordinator";
  userId: string | null;
  event: string;
  reference: string;
  /** The trigger's body, data for the agent, sealed (`trigger`); null once purged. */
  body: SealedValue | null;
  receivedAt: string;
  /** The run it was handed to; null until then. */
  runId: string | null;
  /** What the work is about, as its sender named it (requirement 0005, CO3); null when it named none. */
  origin: string | null;
  /** What the trigger carries from, for the memory (requirement 0005, *Sources per trigger*): the host's objects as it named them, a hand-over's record's; null when none. */
  sources: Source[] | null;
  /** The host's instruction for this work, a person of the team's text, sealed (`instruction`); null when none or once purged. */
  instruction: SealedValue | null;
}

/** What a run in `input_required` or `auth_required` waits for. `connection` null is the host connection. */
export type WaitingOn =
  | { kind: "question"; callId: string; questionId: string }
  | { kind: "runner-question"; callId: string | null; questionId: string; cause: RunnerQuestionCause }
  /** `connection` is the team connection's name. */
  | {
      kind: "task";
      callId: string;
      tool: string;
      connection: string | null;
      taskId: string;
      status: string;
      /** The service's floor (`pollIntervalMs`), and the interval in use, doubling to 15 minutes. */
      floorMs: number;
      intervalMs: number;
      nextPollAt: string;
    }
  | { kind: "credential"; callId: string; connection: string }
  /** A `hand_over` call waiting on the space's coordinator (requirement 0005). */
  | { kind: "coordinator"; callId: string; handOverId: string }
  /** Queued until its pool has credit again (requirement 0006): the pool that refused, the call's reserve, the user whose cap counts. */
  | { kind: "credit"; callId: null; scope: CreditScope; needMicros: number; userId: string | null };

/** A pool of credit: the team's month, or a cap of an agent or a user inside it. */
export type CreditScope = "team" | "agent" | "user";

/** One object a tool answered about: the call that read it and its version (the service's own, else a hash), never content. */
export interface ReadVersion {
  callId: string;
  tool: string;
  version: string;
}

export interface Run {
  id: string;
  teamId: string;
  sessionId: string;
  agentId: string;
  state: RunState;
  cause: RunCause;
  /** When it was made; its queue time moves while it waits. */
  createdAt: string;
  priority: "high" | "medium" | "low" | null;
  dueOn: string | null;
  queuedAt: string;
  claimedAt: string | null;
  sliceStartedAt: string | null;
  endedAt: string | null;
  stopReason: string | null;
  /** The one model of the run (decided at its first step). */
  model: { format: string; model: string } | null;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  /** Runner state: a result carried `injectionSuspected`; no summary washes it out (RN12). */
  injectionSuspected: boolean;
  readVersions: ReadVersion[];
  waitingOn: WaitingOn | null;
  /** When the prompt cache its last step paid for goes cold. */
  cacheUntil: string | null;
  /** Sealed under the team key; null once purged (30 days after the end). */
  transcript: SealedValue | null;
  summary: SealedValue | null;
  /** The run's final answer, sealed (`result`). */
  result: SealedValue | null;
  version: number;
}

export interface Step {
  id: string;
  runId: string;
  n: number;
  kind: "model" | "tool" | "summary";
  at: string;
  tool: string | null;
  toolCallId: string | null;
  /** Every input token of a model call, cache reads and writes included. */
  inputTokens: number;
  outputTokens: number;
  cachedRead: number;
  cacheWrite: number;
  /** An instance model's call (requirement 0006): its model and cost in micro-euros; null on a team's own account. */
  instanceModelId: string | null;
  costMicros: number | null;
  /** A tool step's sources (requirement 0005, *The memory*): what its answer named, the team connection bound to the agent, a recall's entries'; null when unknown. */
  sources: Source[] | null;
}
/** A step as stored: the cache tokens, model and cost only for a model call; its sources set once its answer came. */
export type NewStep = Omit<Step, "cachedRead" | "cacheWrite" | "instanceModelId" | "costMicros" | "sources"> & Partial<Pick<Step, "cachedRead" | "cacheWrite" | "instanceModelId" | "costMicros" | "sources">>;

export interface Question {
  id: string;
  teamId: string;
  sessionId: string;
  runId: string;
  /** `loop`: the coordinator's loop rule stopped the run (requirement 0005, LP1); its answer is a message to the session. `subject`: whom a name stands for (requirement 0005, *Subjects*). */
  kind: "agent" | "runner" | "loop" | "subject";
  cause: RunnerQuestionCause | null;
  /** The question as asked, sealed (`question`); of kind `subject` its `SubjectQuestion` as JSON. */
  body: SealedValue;
  state: "open" | "answered" | "withdrawn";
  /** The answer, sealed (`answer`); of kind `subject` its `{ kind, id }` or null as JSON. */
  answer: SealedValue | null;
  answeredBy: string | null;
  createdAt: string;
  answeredAt: string | null;
  version: number;
}

/** Names settled in a session at once (requirement 0005, *Subjects*): added, never changed, so that two who settle at the same time lose none. */
export interface SettledNames {
  sessionId: string;
  /** The trigger that gave them. */
  triggerId: string | null;
  /** A list of `{ name, subject, topic? }`, sealed (`subjects`). */
  names: SealedValue;
  /** The person who said it; null for the host. */
  settledBy: string | null;
  settledAt: string;
}

export interface UsageRow {
  day: string;
  agentId: string;
  userId: string;
  sessions: number;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cacheWriteTokens: number;
  /** Instance models' calls only (requirement 0006). */
  costMicros: number;
  /** The space's coordinator's (requirement 0005, LP3). */
  coordinator: boolean;
}
/** An instance model's share of a day's usage (requirement 0006). */
export interface InstanceUsageRow extends Pick<UsageRow, "day" | "agentId" | "userId" | "inputTokens" | "outputTokens" | "cachedReadTokens" | "cacheWriteTokens" | "costMicros" | "coordinator"> {
  instanceModelId: string;
}
export type UsageDelta = Partial<Pick<UsageRow, "sessions" | "runs" | "inputTokens" | "outputTokens" | "cachedReadTokens" | "cacheWriteTokens" | "costMicros">>;

export type SessionChanges = Partial<Pick<Session, "state" | "closeReason" | "ownerUserIds" | "updatedAt" | "lastActivityAt" | "closedAt">>;
export type RunChanges = Partial<
  Pick<
    Run,
    | "state"
    | "cause"
    | "claimedAt"
    | "sliceStartedAt"
    | "endedAt"
    | "stopReason"
    | "model"
    | "steps"
    | "inputTokens"
    | "outputTokens"
    | "injectionSuspected"
    | "readVersions"
    | "waitingOn"
    | "cacheUntil"
    | "transcript"
    | "summary"
    | "result"
    | "queuedAt"
  >
>;
export type QuestionChanges = Partial<Pick<Question, "state" | "answer" | "answeredBy" | "answeredAt">>;

/** A team's two holds (ADR 0010, rule 6): the host's, set and lifted by the host alone, and the manual one, an installation admin's alone. */
export type HoldKind = "host" | "manual";
/** Since when each hold is set, null when it is not; and the installation admin's directory user who set the manual one (null while it is not set, or when it names no one). */
export type TeamHolds = Record<HoldKind, string | null> & { manualBy: string | null };

/** A team's sessions, triggers, runs, steps, questions and usage. */
export interface TeamRunStore {
  insertSession(session: Session): Promise<void>;
  findSession(id: string): Promise<Session | undefined>;
  listSessions(query?: { state?: Session["state"]; agentId?: string; origin?: string }): Promise<Session[]>;
  /** A page of the sessions list with its counts. */
  listSessionPage(query: SessionPageQuery): Promise<SessionPage>;
  /** Sets the labels given (null clears), whatever the session's version. */
  labelSession(id: string, labels: Partial<SessionLabels>): Promise<void>;
  insertActivity(activity: Activity): Promise<void>;
  /** In the order it happened. */
  listActivity(sessionId: string): Promise<Activity[]>;
  /** Each session's latest action per person, newest first. */
  latestActivity(sessionIds: readonly string[]): Promise<Map<string, LatestActivity[]>>;
  /** Compare-and-set on `version`; the new session, or undefined when it changed meanwhile. */
  updateSession(id: string, version: number, changes: SessionChanges): Promise<Session | undefined>;
  /** Closes open sessions without activity since `before` and without an open run (`idle`); answers how many. */
  closeIdleSessions(before: Date, at: Date): Promise<number>;
  /** Marks activity on an open session (a trigger, a run's end), whatever its version. */
  touchSession(id: string, at: string): Promise<void>;
  /** Marks an open session to close after its run; false when it is not open. */
  closeAfterRun(id: string): Promise<boolean>;
  /** Closes sessions marked to close that have no open run and no undelivered trigger (`closed`); answers how many. */
  closeFinishedSessions(at: Date): Promise<number>;

  /** `exists` (with the trigger stored before) when its sender already sent this reference for the agent; else with the names it settles, in one transaction. */
  insertTrigger(trigger: Trigger, names?: SettledNames): Promise<{ stored: "ok" } | { stored: "exists"; trigger: Trigger }>;
  /** In the order they arrived. */
  listTriggers(sessionId: string, query?: { undelivered?: boolean }): Promise<Trigger[]>;
  findTriggerByReference(agentId: string, sender: Trigger["sender"], reference: string): Promise<Trigger | undefined>;
  /** Hands the triggers to a run (those still undelivered). */
  deliverTriggers(ids: readonly string[], runId: string): Promise<void>;

  insertRun(run: Run): Promise<void>;
  findRun(id: string): Promise<Run | undefined>;
  /** In the order they were made. */
  listRuns(query?: { states?: readonly RunState[]; sessionId?: string; agentId?: string }): Promise<Run[]>;
  /** Did a run of the session, or of one that handed its work on to it, read a suspected injection? */
  injectionSuspected(sessionId: string): Promise<boolean>;
  /** Compare-and-set on `version`; undefined when it changed meanwhile, or would be a second open run of its session. */
  /** Compare-and-set on `version`; with `deliver`, those triggers (undelivered ones) marked delivered to the run in the same transaction. */
  updateRun(id: string, version: number, changes: RunChanges, deliver?: readonly string[]): Promise<Run | undefined>;
  /** Queued → working at `now`, its slice starting; undefined when another claim won, its agent's working runs are at its cap of active sessions or the team is held by either hold (requirement 0004). */
  claim(id: string, now: Date): Promise<Run | undefined>;
  /** Since when the team is held (ADR 0010, rule 6): the earlier of its holds set; null when neither is. */
  held(): Promise<string | null>;
  /** Each hold apart: since when it is set, null when it is not. */
  holds(): Promise<TeamHolds>;
  /** Sets that hold from `at` (a manual one naming who set it, `by`), one already set keeping its own time and setter, or lifts it; the other hold is left as it is. True when this call's own statement set or lifted it, false when it already was so. */
  setHeld(kind: HoldKind, held: boolean, at: string, by?: string): Promise<boolean>;

  /** Stored before the next; a step's number is unique in its run. */
  insertStep(step: NewStep): Promise<void>;
  /** A step's sources, once its answer came (requirement 0005, *The memory*). */
  setStepSources(stepId: string, sources: Source[] | null): Promise<void>;
  /** A call's sources on every tool step of the run that made it (a retry, a task's polls) whose sources are still unknown. */
  setCallSources(runId: string, toolCallId: string, sources: Source[]): Promise<void>;
  listSteps(runId: string): Promise<Step[]>;
  /** Every run's steps of a session, by run and number. */
  listSessionSteps(sessionId: string): Promise<Step[]>;

  insertSettledNames(names: SettledNames): Promise<void>;
  /** In the order they were settled. */
  listSettledNames(sessionId: string): Promise<SettledNames[]>;

  insertQuestion(question: Question): Promise<void>;
  findQuestion(id: string): Promise<Question | undefined>;
  listQuestions(query?: { state?: Question["state"]; sessionId?: string }): Promise<Question[]>;
  /** Compare-and-set on `version`; with the names its answer settles for the session, in one transaction. */
  updateQuestion(id: string, version: number, changes: QuestionChanges, names?: SettledNames): Promise<Question | undefined>;

    /** Added to the day's row of the agent and user, and for an instance model's call to that model's row too. */
  addUsage(day: string, agentId: string, userId: string | null, delta: UsageDelta, instanceModelId?: string | null): Promise<void>;
  listUsage(from: string, to: string): Promise<UsageRow[]>;
  listInstanceUsage(from: string, to: string): Promise<InstanceUsageRow[]>;

  /**
   * Drops transcripts, summaries, results and delivered triggers' bodies of
   * runs ended before `before`, and the lines of memory proposals made
   * before it (an open one dropped, stamped `at`), and the names settled in
   * sessions nothing happened in since (all of one or none: some alone could
   * make two of a name look like one); answers how many runs.
   * The summaries of `keepSummaries`' runs stay (a memory's: those a
   * proposal still to be made will read).
   */
  purgeTranscripts(before: Date, options?: { at?: Date; keepSummaries?: readonly string[] }): Promise<number>;
  /** Agents' sessions still awaiting their proposal (open, or closed since `since`, none made, applied or dropped) that hold a summary of a run ended before `endedBefore`. */
  awaitingProposal(since: Date, endedBefore: Date): Promise<string[]>;
}

export type RunStore = TeamScoped<TeamRunStore> & AgentRunReader;

const PRIORITY_RANK = { high: 0, medium: 1, low: 2 } as const;
const rank = (run: Run) => (run.priority === null ? 3 : PRIORITY_RANK[run.priority]);

/**
 * The runs to hand to the runner now (requirement 0001, RN2): queued for
 * now or earlier (a run waiting on a service's task is queued for its next
 * poll), by priority, then due date (none last), then the oldest (a tie in
 * the order given, `listRuns`' order of making); per
 * agent as many as its cap of active sessions leaves beside its working
 * runs (requirement 0004).
 */
export function dueRuns(runs: readonly Run[], now: Date, capOf: (agentId: string) => number): Run[] {
  const active = new Map<string, number>();
  for (const run of runs) if (run.state === "working") active.set(run.agentId, (active.get(run.agentId) ?? 0) + 1);
  const queued = runs
    .filter((run) => run.state === "queued" && Date.parse(run.queuedAt) <= now.getTime())
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        (a.dueOn ?? "9999-12-31").localeCompare(b.dueOn ?? "9999-12-31") ||
        a.queuedAt.localeCompare(b.queuedAt),
    );
  const picked: Run[] = [];
  for (const run of queued) {
    const count = active.get(run.agentId) ?? 0;
    if (count >= capOf(run.agentId)) continue;
    active.set(run.agentId, count + 1);
    picked.push(run);
  }
  return picked;
}

/** A queued run with nothing done yet, made when it is first queued unless told otherwise. */
export function newRun(fields: Pick<Run, "id" | "teamId" | "sessionId" | "agentId" | "cause" | "queuedAt"> & Partial<Pick<Run, "priority" | "dueOn" | "state" | "waitingOn" | "createdAt">>): Run {
  return {
    createdAt: fields.queuedAt,
    state: "queued",
    priority: null,
    dueOn: null,
    claimedAt: null,
    sliceStartedAt: null,
    endedAt: null,
    stopReason: null,
    model: null,
    steps: 0,
    inputTokens: 0,
    outputTokens: 0,
    injectionSuspected: false,
    readVersions: [],
    waitingOn: null,
    cacheUntil: null,
    transcript: null,
    summary: null,
    result: null,
    version: 1,
    ...fields,
  };
}

type Row = Record<string, unknown>;
/** A usage row's agent is the space's coordinator (requirement 0005, LP3). */
const COORDINATOR_ROW = "EXISTS (SELECT 1 FROM agents a WHERE a.team_id = u.team_id AND a.id = u.agent_id AND a.kind = 'coordinator') AS coordinator";
const tokensOf = (row: Row) => ({
  inputTokens: Number(row["input_tokens"]),
  outputTokens: Number(row["output_tokens"]),
  cachedReadTokens: Number(row["cached_read_tokens"]),
  cacheWriteTokens: Number(row["cache_write_tokens"]),
  costMicros: Number(row["cost_micros"]),
});
const iso = (value: unknown) => (value === null || value === undefined ? null : new Date(value as string).toISOString());
const day = (value: unknown) => (value === null || value === undefined ? null : value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));
const isUniqueViolation = (error: unknown) => typeof error === "object" && error !== null && (error as { code?: unknown }).code === "23505";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const json = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v));

const SESSION_COLUMNS =
  "id, team_id, agent_id, state, close_reason, owner_user_ids, started_by_user_id, created_at, updated_at, last_activity_at, closed_at, close_after_run, version, title, project_id, project_name, task_id, origin";
const RUN_COLUMNS = `id, team_id, session_id, agent_id, state, cause, priority, due_on, queued_at, claimed_at, slice_started_at, ended_at, stop_reason, model,
  steps, input_tokens, output_tokens, injection_suspected, read_versions, waiting_on, cache_until, transcript, summary, result, version, created_at`;
const STEP_COLUMNS = "id, run_id, n, kind, at, tool, tool_call_id, input_tokens, output_tokens, cached_read, cache_write, instance_model_id, cost_micros, sources";
const TRIGGER_COLUMNS = "id, team_id, session_id, agent_id, sender, user_id, event, reference, body, received_at, run_id, origin, sources, instruction";
const QUESTION_COLUMNS = "id, team_id, session_id, run_id, kind, cause, body, state, answer, answered_by, created_at, answered_at, version";

const sessionOf = (row: Row): Session => ({
  id: row["id"] as string,
  teamId: row["team_id"] as string,
  agentId: row["agent_id"] as string,
  state: row["state"] as Session["state"],
  closeReason: (row["close_reason"] as Session["closeReason"]) ?? null,
  ownerUserIds: [...(row["owner_user_ids"] as string[])],
  startedByUserId: (row["started_by_user_id"] as string | null) ?? null,
  createdAt: iso(row["created_at"])!,
  updatedAt: iso(row["updated_at"])!,
  lastActivityAt: iso(row["last_activity_at"])!,
  closedAt: iso(row["closed_at"]),
  closeAfterRun: row["close_after_run"] as boolean,
  title: (row["title"] as string | null) ?? null,
  projectId: (row["project_id"] as string | null) ?? null,
  projectName: (row["project_name"] as string | null) ?? null,
  taskId: (row["task_id"] as string | null) ?? null,
  origin: row["origin"] as string,
  version: Number(row["version"]),
});

const runOf = (row: Row): Run => ({
  id: row["id"] as string,
  teamId: row["team_id"] as string,
  sessionId: row["session_id"] as string,
  agentId: row["agent_id"] as string,
  state: row["state"] as RunState,
  cause: row["cause"] as RunCause,
  createdAt: iso(row["created_at"])!,
  priority: (row["priority"] as Run["priority"]) ?? null,
  dueOn: day(row["due_on"]),
  queuedAt: iso(row["queued_at"])!,
  claimedAt: iso(row["claimed_at"]),
  sliceStartedAt: iso(row["slice_started_at"]),
  endedAt: iso(row["ended_at"]),
  stopReason: (row["stop_reason"] as string | null) ?? null,
  model: (row["model"] as Run["model"]) ?? null,
  steps: Number(row["steps"]),
  inputTokens: Number(row["input_tokens"]),
  outputTokens: Number(row["output_tokens"]),
  injectionSuspected: row["injection_suspected"] as boolean,
  readVersions: (row["read_versions"] as Run["readVersions"]) ?? [],
  waitingOn: (row["waiting_on"] as Run["waitingOn"]) ?? null,
  cacheUntil: iso(row["cache_until"]),
  transcript: (row["transcript"] as Run["transcript"]) ?? null,
  summary: (row["summary"] as Run["summary"]) ?? null,
  result: (row["result"] as Run["result"]) ?? null,
  version: Number(row["version"]),
});

const stepOf = (row: Row): Step => ({
  id: row["id"] as string,
  runId: row["run_id"] as string,
  n: Number(row["n"]),
  kind: row["kind"] as Step["kind"],
  at: iso(row["at"])!,
  tool: (row["tool"] as string | null) ?? null,
  toolCallId: (row["tool_call_id"] as string | null) ?? null,
  inputTokens: Number(row["input_tokens"]),
  outputTokens: Number(row["output_tokens"]),
  cachedRead: Number(row["cached_read"]),
  cacheWrite: Number(row["cache_write"]),
  instanceModelId: (row["instance_model_id"] as string | null) ?? null,
  costMicros: row["cost_micros"] === null ? null : Number(row["cost_micros"]),
  sources: (row["sources"] as Source[] | null) ?? null,
});

const activityOf = (row: Row): Activity => ({
  id: row["id"] as string,
  sessionId: row["session_id"] as string,
  userId: row["user_id"] as string,
  kind: row["kind"] as ActivityKind,
  event: (row["event"] as string | null) ?? null,
  at: iso(row["at"])!,
});

/** A session's status in SQL, `s` the session and `r` its open run (if any): `sessionStatus`'s order. */
const STATUS_SQL = `CASE WHEN s.state = 'closed' THEN 'closed'
  WHEN r.id IS NULL THEN 'idle'
  WHEN r.state = 'working' THEN 'working'
  WHEN r.waiting_on->>'kind' IN ('question', 'runner-question') THEN 'answer'
  WHEN r.waiting_on->>'kind' = 'task' THEN 'approval'
  WHEN r.state = 'auth_required' OR r.waiting_on->>'kind' = 'credential' THEN 'signin'
  ELSE 'queued' END`;

const triggerOf = (row: Row): Trigger => ({
  id: row["id"] as string,
  teamId: row["team_id"] as string,
  sessionId: row["session_id"] as string,
  agentId: row["agent_id"] as string,
  sender: row["sender"] as Trigger["sender"],
  userId: (row["user_id"] as string | null) ?? null,
  event: row["event"] as string,
  reference: row["reference"] as string,
  body: (row["body"] as SealedValue | null) ?? null,
  receivedAt: iso(row["received_at"])!,
  runId: (row["run_id"] as string | null) ?? null,
  origin: (row["origin"] as string | null) ?? null,
  sources: (row["sources"] as Source[] | null) ?? null,
  instruction: (row["instruction"] as SealedValue | null) ?? null,
});

const questionOf = (row: Row): Question => ({
  id: row["id"] as string,
  teamId: row["team_id"] as string,
  sessionId: row["session_id"] as string,
  runId: row["run_id"] as string,
  kind: row["kind"] as Question["kind"],
  cause: (row["cause"] as RunnerQuestionCause | null) ?? null,
  body: row["body"] as SealedValue,
  state: row["state"] as Question["state"],
  answer: (row["answer"] as SealedValue | null) ?? null,
  answeredBy: (row["answered_by"] as string | null) ?? null,
  createdAt: iso(row["created_at"])!,
  answeredAt: iso(row["answered_at"]),
  version: Number(row["version"]),
});

const identity = (v: unknown) => v;
const SESSION_FIELDS: Record<keyof SessionChanges, [string, (value: unknown) => unknown]> = {
  state: ["state", identity],
  closeReason: ["close_reason", identity],
  ownerUserIds: ["owner_user_ids", identity],
  updatedAt: ["updated_at", identity],
  lastActivityAt: ["last_activity_at", identity],
  closedAt: ["closed_at", identity],
};
const RUN_FIELDS: Record<keyof RunChanges, [string, (value: unknown) => unknown]> = {
  state: ["state", identity],
  cause: ["cause", identity],
  queuedAt: ["queued_at", identity],
  claimedAt: ["claimed_at", identity],
  sliceStartedAt: ["slice_started_at", identity],
  endedAt: ["ended_at", identity],
  stopReason: ["stop_reason", identity],
  model: ["model", json],
  steps: ["steps", identity],
  inputTokens: ["input_tokens", identity],
  outputTokens: ["output_tokens", identity],
  injectionSuspected: ["injection_suspected", identity],
  readVersions: ["read_versions", json],
  waitingOn: ["waiting_on", json],
  cacheUntil: ["cache_until", identity],
  transcript: ["transcript", json],
  summary: ["summary", json],
  result: ["result", json],
};
const QUESTION_FIELDS: Record<keyof QuestionChanges, [string, (value: unknown) => unknown]> = {
  state: ["state", identity],
  answer: ["answer", json],
  answeredBy: ["answered_by", identity],
  answeredAt: ["answered_at", identity],
};

/** `SET a = $4, b = $5 …` for the changes given, after the three key parameters. */
function assignments(changes: object, fields: Record<string, [string, (value: unknown) => unknown]>) {
  const sets: string[] = ["version = version + 1"];
  const values: unknown[] = [];
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) continue;
    const [column, convert] = fields[key]!;
    values.push(convert(value));
    sets.push(`${column} = $${3 + values.length}`);
  }
  return { sets: sets.join(", "), values };
}

/** Adds to the day's usage of an agent and user, and for an instance model's call to that model's row, in the caller's transaction. */
export async function addUsageIn(tx: SqlDatabase, teamId: string, on: string, agentId: string, userId: string | null, delta: UsageDelta, instanceModelId: string | null = null) {
  const tokens = [delta.inputTokens ?? 0, delta.outputTokens ?? 0, delta.cachedReadTokens ?? 0, delta.cacheWriteTokens ?? 0, delta.costMicros ?? 0];
  await tx.query(
    `INSERT INTO usage (team_id, day, agent_id, user_id, sessions, runs, input_tokens, output_tokens, cached_read_tokens, cache_write_tokens, cost_micros)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (team_id, day, agent_id, user_id) DO UPDATE SET sessions = usage.sessions + EXCLUDED.sessions, runs = usage.runs + EXCLUDED.runs,
       input_tokens = usage.input_tokens + EXCLUDED.input_tokens, output_tokens = usage.output_tokens + EXCLUDED.output_tokens,
       cached_read_tokens = usage.cached_read_tokens + EXCLUDED.cached_read_tokens, cache_write_tokens = usage.cache_write_tokens + EXCLUDED.cache_write_tokens,
       cost_micros = usage.cost_micros + EXCLUDED.cost_micros`,
    [teamId, on, agentId, userId ?? "", delta.sessions ?? 0, delta.runs ?? 0, ...tokens],
  );
  if (instanceModelId === null) return;
  await tx.query(
    `INSERT INTO instance_usage (team_id, day, agent_id, user_id, instance_model_id, input_tokens, output_tokens, cached_read_tokens, cache_write_tokens, cost_micros)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (team_id, day, agent_id, user_id, instance_model_id) DO UPDATE SET
       input_tokens = instance_usage.input_tokens + EXCLUDED.input_tokens, output_tokens = instance_usage.output_tokens + EXCLUDED.output_tokens,
       cached_read_tokens = instance_usage.cached_read_tokens + EXCLUDED.cached_read_tokens, cache_write_tokens = instance_usage.cache_write_tokens + EXCLUDED.cache_write_tokens,
       cost_micros = instance_usage.cost_micros + EXCLUDED.cost_micros`,
    [teamId, on, agentId, userId ?? "", instanceModelId, ...tokens],
  );
}

class PostgresTeamRunStore implements TeamRunStore {
  constructor(
    private readonly db: TransactionalSqlDatabase,
    private readonly teamId: string,
  ) {}

  private tx<T>(work: (tx: SqlDatabase) => Promise<T>) {
    return inTeam(this.db, this.teamId, work);
  }

  /** Compare-and-set on `version`; `also` runs in the same transaction once the row was changed. */
  private async update<T>(table: string, columns: string, fields: Record<string, [string, (value: unknown) => unknown]>, of: (row: Row) => T, id: string, version: number, changes: object, also?: (tx: SqlDatabase) => Promise<void>) {
    if (!UUID.test(id)) return undefined;
    const { sets, values } = assignments(changes, fields);
    try {
      const rows = await this.tx(async (tx) => {
        const { rows } = await tx.query<Row>(`UPDATE ${table} SET ${sets} WHERE team_id = $1 AND id = $2 AND version = $3 RETURNING ${columns}`, [this.teamId, id, version, ...values]);
        if (rows[0] && also) await also(tx);
        return rows;
      });
      return rows[0] && of(rows[0]);
    } catch (error) {
      if (isUniqueViolation(error)) return undefined;
      throw error;
    }
  }

  async insertSession(value: Session) {
    await this.tx((tx) =>
      tx.query(`INSERT INTO sessions (${SESSION_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`, [
        value.id,
        this.teamId,
        value.agentId,
        value.state,
        value.closeReason,
        value.ownerUserIds,
        value.startedByUserId,
        value.createdAt,
        value.updatedAt,
        value.lastActivityAt,
        value.closedAt,
        value.closeAfterRun,
        value.version,
        value.title,
        value.projectId,
        value.projectName,
        value.taskId,
        value.origin,
      ]),
    );
  }

  async findSession(id: string) {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.tx((tx) => tx.query<Row>(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE team_id = $1 AND id = $2`, [this.teamId, id]));
    return rows[0] && sessionOf(rows[0]);
  }

  async listSessions(query: { state?: Session["state"]; agentId?: string; origin?: string } = {}) {
    if (query.agentId !== undefined && !UUID.test(query.agentId)) return [];
    const { rows } = await this.tx((tx) =>
      tx.query<Row>(
        `SELECT ${SESSION_COLUMNS} FROM sessions WHERE team_id = $1 AND ($2::text IS NULL OR state = $2) AND ($3::uuid IS NULL OR agent_id = $3) AND ($4::text IS NULL OR origin = $4) ORDER BY last_activity_at DESC, id`,
        [this.teamId, query.state ?? null, query.agentId ?? null, query.origin ?? null],
      ),
    );
    return rows.map(sessionOf);
  }

  updateSession(id: string, version: number, changes: SessionChanges) {
    return this.update("sessions", SESSION_COLUMNS, SESSION_FIELDS, sessionOf, id, version, changes);
  }

  async listSessionPage(query: SessionPageQuery): Promise<SessionPage> {
    const readable = "NOT ($2::boolean AND v.agent_owner IS NOT NULL AND v.agent_owner <> $3)";
    const base = `WITH v AS (
        SELECT s.*, d.owner_user_id::text AS agent_owner, ${STATUS_SQL} AS status
          FROM sessions s
          JOIN agents a ON a.team_id = s.team_id AND a.id = s.agent_id
          JOIN directory.agents d ON d.id = s.agent_id
          LEFT JOIN runs r ON r.team_id = s.team_id AND r.session_id = s.id AND r.state IN ('queued', 'working', 'input_required', 'auth_required')
         WHERE s.team_id = $1 AND a.kind = 'agent')`;
    const values: unknown[] = [this.teamId, query.hidePersonal, query.viewer];
    const where = [readable];
    const add = (sql: (n: string) => string, value: unknown) => {
      values.push(value);
      where.push(sql(`$${values.length}`));
    };
    if (query.state !== "all") add((p) => `v.state = ${p}`, query.state);
    if (query.agentId !== undefined) add((p) => `v.agent_id = ${p}::uuid`, query.agentId);
    if (query.projectId === null) where.push("v.project_id IS NULL");
    else if (query.projectId !== undefined) add((p) => `v.project_id = ${p}`, query.projectId);
    if (query.status !== undefined) add((p) => `v.status = ${p}`, query.status);
    if (query.assignee === null) where.push("cardinality(v.owner_user_ids) = 0");
    else if (query.assignee !== undefined) add((p) => `${p} = ANY(v.owner_user_ids)`, query.assignee);
    const acted = (p: string) => `EXISTS (SELECT 1 FROM session_activity x WHERE x.team_id = $1 AND x.session_id = v.id AND x.user_id = ${p})`;
    if (query.active !== undefined) add(acted, query.active);
    if (query.mine === true) where.push(`($3 = ANY(v.owner_user_ids) OR v.agent_owner = $3 OR ${acted("$3")})`);
    if (query.q !== undefined) add((p) => `strpos(lower(coalesce(v.title, '')), lower(${p})) > 0`, query.q);
    const filters = where.join(" AND ");
    return this.tx(async (tx) => {
      const total = Number((await tx.query<{ n: string | number }>(`${base} SELECT count(*) AS n FROM v WHERE ${filters}`, values)).rows[0]!.n);
      const counted = (
        await tx.query<{ open: string | number; waiting: string | number }>(
          `${base} SELECT count(*) AS open, count(*) FILTER (WHERE v.status IN ('answer', 'approval', 'signin')) AS waiting FROM v WHERE ${readable} AND v.state = 'open'`,
          values.slice(0, 3),
        )
      ).rows[0]!;
      const paged = [...values];
      let after = "";
      if (query.after) {
        paged.push(query.after.lastActivityAt, query.after.id);
        after = ` AND (v.last_activity_at, v.id) < ($${paged.length - 1}::timestamptz, $${paged.length}::uuid)`;
      }
      paged.push(query.limit + 1);
      const { rows } = await tx.query<Row>(`${base} SELECT v.* FROM v WHERE ${filters}${after} ORDER BY v.last_activity_at DESC, v.id DESC LIMIT $${paged.length}`, paged);
      const page = rows.slice(0, query.limit);
      const ids = page.map((row) => row["id"] as string);
      const current = new Map<string, Run>();
      if (ids.length > 0) {
        // Each session's current run: its open one, else its newest.
        const runs = await tx.query<Row>(
          `SELECT DISTINCT ON (session_id) ${RUN_COLUMNS} FROM runs WHERE team_id = $1 AND session_id = ANY($2::uuid[])
            ORDER BY session_id, (state IN ('queued', 'working', 'input_required', 'auth_required')) DESC, seq DESC`,
          [this.teamId, ids],
        );
        for (const row of runs.rows) current.set(row["session_id"] as string, runOf(row));
      }
      return {
        sessions: page.map((row) => ({ session: sessionOf(row), status: row["status"] as SessionStatus, run: current.get(row["id"] as string) ?? null })),
        more: rows.length > query.limit,
        total,
        counts: { open: Number(counted.open), waiting: Number(counted.waiting) },
      };
    });
  }

  async labelSession(id: string, labels: Partial<SessionLabels>) {
    const columns = { title: "title", projectId: "project_id", projectName: "project_name", taskId: "task_id" } as const;
    const sets: string[] = [];
    const values: unknown[] = [this.teamId, id];
    for (const [key, column] of Object.entries(columns)) {
      const value = labels[key as keyof SessionLabels];
      if (value === undefined) continue;
      values.push(value);
      sets.push(`${column} = $${values.length}`);
    }
    if (sets.length === 0 || !UUID.test(id)) return;
    await this.tx((tx) => tx.query(`UPDATE sessions SET ${sets.join(", ")} WHERE team_id = $1 AND id = $2`, values));
  }

  async insertActivity(value: Activity) {
    await this.tx((tx) =>
      tx.query("INSERT INTO session_activity (id, team_id, session_id, user_id, kind, event, at) VALUES ($1, $2, $3, $4, $5, $6, $7)", [
        value.id,
        this.teamId,
        value.sessionId,
        value.userId,
        value.kind,
        value.event,
        value.at,
      ]),
    );
  }

  async listActivity(sessionId: string) {
    if (!UUID.test(sessionId)) return [];
    const { rows } = await this.tx((tx) =>
      tx.query<Row>("SELECT id, session_id, user_id, kind, event, at FROM session_activity WHERE team_id = $1 AND session_id = $2 ORDER BY seq", [this.teamId, sessionId]),
    );
    return rows.map(activityOf);
  }

  async latestActivity(sessionIds: readonly string[]) {
    const latest = new Map<string, LatestActivity[]>();
    const ids = sessionIds.filter((id) => UUID.test(id));
    if (ids.length === 0) return latest;
    const { rows } = await this.tx((tx) =>
      tx.query<Row>(
        `SELECT * FROM (SELECT DISTINCT ON (session_id, user_id) session_id, user_id, kind, at, seq FROM session_activity
            WHERE team_id = $1 AND session_id = ANY($2::uuid[]) ORDER BY session_id, user_id, seq DESC) x
          ORDER BY session_id, seq DESC`,
        [this.teamId, ids],
      ),
    );
    for (const row of rows) {
      const sessionId = row["session_id"] as string;
      latest.set(sessionId, [...(latest.get(sessionId) ?? []), { userId: row["user_id"] as string, kind: row["kind"] as ActivityKind, at: iso(row["at"])! }]);
    }
    return latest;
  }

  async closeIdleSessions(before: Date, at: Date) {
    const { rows } = await this.tx((tx) =>
      tx.query(
        `UPDATE sessions s SET state = 'closed', close_reason = 'idle', closed_at = $3, updated_at = $3, version = version + 1
         WHERE s.team_id = $1 AND s.state = 'open' AND s.last_activity_at < $2
           AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.team_id = $1 AND r.session_id = s.id AND r.state IN ('queued', 'working', 'input_required', 'auth_required'))
         RETURNING s.id`,
        [this.teamId, before.toISOString(), at.toISOString()],
      ),
    );
    return rows.length;
  }

  async touchSession(id: string, at: string) {
    if (!UUID.test(id)) return;
    await this.tx((tx) => tx.query("UPDATE sessions SET last_activity_at = GREATEST(last_activity_at, $3) WHERE team_id = $1 AND id = $2 AND state = 'open'", [this.teamId, id, at]));
  }

  async closeAfterRun(id: string) {
    if (!UUID.test(id)) return false;
    const { rows } = await this.tx((tx) =>
      tx.query("UPDATE sessions SET close_after_run = true, version = version + 1 WHERE team_id = $1 AND id = $2 AND state = 'open' RETURNING id", [this.teamId, id]),
    );
    return rows.length === 1;
  }

  async closeFinishedSessions(at: Date) {
    const { rows } = await this.tx((tx) =>
      tx.query(
        `UPDATE sessions s SET state = 'closed', close_reason = 'closed', closed_at = $2, updated_at = $2, version = version + 1
         WHERE s.team_id = $1 AND s.state = 'open' AND s.close_after_run
           AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.team_id = $1 AND r.session_id = s.id AND r.state IN ('queued', 'working', 'input_required', 'auth_required'))
           AND NOT EXISTS (SELECT 1 FROM triggers t WHERE t.team_id = $1 AND t.session_id = s.id AND t.run_id IS NULL)
         RETURNING s.id`,
        [this.teamId, at.toISOString()],
      ),
    );
    return rows.length;
  }

  async insertTrigger(value: Trigger, names?: SettledNames): Promise<{ stored: "ok" } | { stored: "exists"; trigger: Trigger }> {
    return this.tx(async (tx) => {
      const { rows } = await tx.query<Row>(
        `INSERT INTO triggers (${TRIGGER_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (team_id, agent_id, sender, reference) DO NOTHING RETURNING id`,
        [value.id, this.teamId, value.sessionId, value.agentId, value.sender, value.userId, value.event, value.reference, json(value.body), value.receivedAt, value.runId, value.origin, json(value.sources), json(value.instruction)],
      );
      if (rows.length === 1) {
        if (names) await this.addSettledNames(tx, names);
        return { stored: "ok" as const };
      }
      const before = await tx.query<Row>(`SELECT ${TRIGGER_COLUMNS} FROM triggers WHERE team_id = $1 AND agent_id = $2 AND sender = $3 AND reference = $4`, [
        this.teamId,
        value.agentId,
        value.sender,
        value.reference,
      ]);
      return { stored: "exists" as const, trigger: triggerOf(before.rows[0]!) };
    });
  }

  async listTriggers(sessionId: string, query: { undelivered?: boolean } = {}) {
    if (!UUID.test(sessionId)) return [];
    const { rows } = await this.tx((tx) =>
      tx.query<Row>(`SELECT ${TRIGGER_COLUMNS} FROM triggers WHERE team_id = $1 AND session_id = $2 AND (NOT $3 OR run_id IS NULL) ORDER BY seq`, [
        this.teamId,
        sessionId,
        query.undelivered === true,
      ]),
    );
    return rows.map(triggerOf);
  }

  async findTriggerByReference(agentId: string, sender: Trigger["sender"], reference: string) {
    if (!UUID.test(agentId)) return undefined;
    const { rows } = await this.tx((tx) =>
      tx.query<Row>(`SELECT ${TRIGGER_COLUMNS} FROM triggers WHERE team_id = $1 AND agent_id = $2 AND sender = $3 AND reference = $4`, [this.teamId, agentId, sender, reference]),
    );
    return rows[0] && triggerOf(rows[0]);
  }

  async deliverTriggers(ids: readonly string[], runId: string) {
    if (ids.length === 0) return;
    await this.tx((tx) => tx.query("UPDATE triggers SET run_id = $3 WHERE team_id = $1 AND id = ANY($2::uuid[]) AND run_id IS NULL", [this.teamId, [...ids], runId]));
  }

  async insertRun(value: Run) {
    await this.tx((tx) =>
      tx.query(
        `INSERT INTO runs (${RUN_COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)`,
        [
          value.id,
          this.teamId,
          value.sessionId,
          value.agentId,
          value.state,
          value.cause,
          value.priority,
          value.dueOn,
          value.queuedAt,
          value.claimedAt,
          value.sliceStartedAt,
          value.endedAt,
          value.stopReason,
          json(value.model),
          value.steps,
          value.inputTokens,
          value.outputTokens,
          value.injectionSuspected,
          JSON.stringify(value.readVersions),
          json(value.waitingOn),
          value.cacheUntil,
          json(value.transcript),
          json(value.summary),
          json(value.result),
          value.version,
          value.createdAt,
        ],
      ),
    );
  }

  async findRun(id: string) {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.tx((tx) => tx.query<Row>(`SELECT ${RUN_COLUMNS} FROM runs WHERE team_id = $1 AND id = $2`, [this.teamId, id]));
    return rows[0] && runOf(rows[0]);
  }

  async listRuns(query: { states?: readonly RunState[]; sessionId?: string; agentId?: string } = {}) {
    if ((query.sessionId !== undefined && !UUID.test(query.sessionId)) || (query.agentId !== undefined && !UUID.test(query.agentId))) return [];
    const { rows } = await this.tx((tx) =>
      tx.query<Row>(
        `SELECT ${RUN_COLUMNS} FROM runs WHERE team_id = $1 AND ($2::text[] IS NULL OR state = ANY($2)) AND ($3::uuid IS NULL OR session_id = $3)
           AND ($4::uuid IS NULL OR agent_id = $4) ORDER BY seq`,
        [this.teamId, query.states ? [...query.states] : null, query.sessionId ?? null, query.agentId ?? null],
      ),
    );
    return rows.map(runOf);
  }

  async injectionSuspected(sessionId: string) {
    const { rows } = await this.tx((tx) =>
      tx.query<{ suspected: boolean }>(
        `WITH RECURSIVE behind(id) AS (SELECT $2::uuid UNION SELECT h.session_id FROM hand_overs h JOIN behind b ON h.to_session_id = b.id WHERE h.team_id = $1)
         SELECT EXISTS (SELECT 1 FROM runs WHERE team_id = $1 AND session_id IN (SELECT id FROM behind) AND injection_suspected) AS suspected`,
        [this.teamId, sessionId],
      ),
    );
    return rows[0]!.suspected;
  }

  updateRun(id: string, version: number, changes: RunChanges, deliver: readonly string[] = []) {
    return this.update("runs", RUN_COLUMNS, RUN_FIELDS, runOf, id, version, changes, async (tx) => {
      if (deliver.length > 0) await tx.query("UPDATE triggers SET run_id = $3 WHERE team_id = $1 AND id = ANY($2::uuid[]) AND run_id IS NULL", [this.teamId, [...deliver], id]);
    });
  }

  async claim(id: string, now: Date) {
    if (!UUID.test(id)) return undefined;
    return this.tx(async (tx) => {
      const queued = (await tx.query<{ agent_id: string }>("SELECT agent_id FROM runs WHERE team_id = $1 AND id = $2 AND state = 'queued'", [this.teamId, id])).rows[0];
      if (!queued) return undefined;
      // One claim per agent at a time: the count below then sees every working run committed before it.
      await tx.query("SELECT 1 FROM agents WHERE team_id = $1 AND id = $2 FOR UPDATE", [this.teamId, queued.agent_id]);
      const { rows } = await tx.query<Row>(
        `UPDATE runs SET state = 'working', claimed_at = $3, slice_started_at = $3, version = version + 1
         WHERE team_id = $1 AND id = $2 AND state = 'queued'
           AND NOT EXISTS (SELECT 1 FROM team_holds h WHERE h.team_id = $1)
           AND (SELECT count(*) FROM runs w WHERE w.team_id = $1 AND w.agent_id = $4 AND w.state = 'working')
             < (SELECT ${ACTIVE_SESSIONS_SQL} FROM agents WHERE agents.team_id = $1 AND agents.id = $4)
         RETURNING ${RUN_COLUMNS}`,
        [this.teamId, id, now.toISOString(), queued.agent_id],
      );
      return rows[0] && runOf(rows[0]);
    });
  }

  async held() {
    return this.tx(async (tx) => iso((await tx.query<Row>("SELECT min(held_since) AS held_since FROM team_holds WHERE team_id = $1", [this.teamId])).rows[0]?.["held_since"]));
  }

  async holds() {
    const { rows } = await this.tx((tx) => tx.query<Row>("SELECT kind, held_since, held_by FROM team_holds WHERE team_id = $1", [this.teamId]));
    const of = (kind: HoldKind) => rows.find((row) => row["kind"] === kind);
    return { host: iso(of("host")?.["held_since"]), manual: iso(of("manual")?.["held_since"]), manualBy: (of("manual")?.["held_by"] as string | null | undefined) ?? null };
  }

  async setHeld(kind: HoldKind, held: boolean, at: string, by?: string) {
    const { rows } = await this.tx((tx) =>
      held
        ? tx.query("INSERT INTO team_holds (team_id, kind, held_since, held_by) VALUES ($1, $2, $3, $4) ON CONFLICT (team_id, kind) DO NOTHING RETURNING team_id", [this.teamId, kind, at, by ?? null])
        : tx.query("DELETE FROM team_holds WHERE team_id = $1 AND kind = $2 RETURNING team_id", [this.teamId, kind]),
    );
    return rows.length === 1;
  }

  async insertStep(step: NewStep) {
    await this.tx((tx) =>
      tx.query(
        `INSERT INTO steps (id, team_id, run_id, n, kind, at, tool, tool_call_id, input_tokens, output_tokens, cached_read, cache_write, instance_model_id, cost_micros, sources)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [step.id, this.teamId, step.runId, step.n, step.kind, step.at, step.tool, step.toolCallId, step.inputTokens, step.outputTokens, step.cachedRead ?? 0, step.cacheWrite ?? 0, step.instanceModelId ?? null, step.costMicros ?? null, step.sources ? JSON.stringify(step.sources) : null],
      ),
    );
  }

  async setStepSources(stepId: string, sources: Source[] | null) {
    await this.tx((tx) => tx.query("UPDATE steps SET sources = $3 WHERE team_id = $1 AND id = $2", [this.teamId, stepId, sources ? JSON.stringify(sources) : null]));
  }

  async setCallSources(runId: string, toolCallId: string, sources: Source[]) {
    await this.tx((tx) =>
      tx.query("UPDATE steps SET sources = $4 WHERE team_id = $1 AND run_id = $2 AND tool_call_id = $3 AND kind = 'tool' AND sources IS NULL", [this.teamId, runId, toolCallId, JSON.stringify(sources)]),
    );
  }

  async listSteps(runId: string) {
    if (!UUID.test(runId)) return [];
    const { rows } = await this.tx((tx) => tx.query<Row>(`SELECT ${STEP_COLUMNS} FROM steps WHERE team_id = $1 AND run_id = $2 ORDER BY n`, [this.teamId, runId]));
    return rows.map(stepOf);
  }

  async listSessionSteps(sessionId: string) {
    if (!UUID.test(sessionId)) return [];
    const { rows } = await this.tx((tx) =>
      tx.query<Row>(
        `SELECT ${STEP_COLUMNS.split(", ").map((c) => `s.${c}`).join(", ")} FROM steps s JOIN runs r ON r.team_id = $1 AND r.id = s.run_id
         WHERE s.team_id = $1 AND r.session_id = $2 ORDER BY r.seq, s.n`,
        [this.teamId, sessionId],
      ),
    );
    return rows.map(stepOf);
  }

  private async addSettledNames(tx: SqlDatabase, value: SettledNames) {
    await tx.query("INSERT INTO session_subjects (team_id, session_id, trigger_id, names, settled_by, settled_at) VALUES ($1, $2, $3, $4, $5, $6)", [this.teamId, value.sessionId, value.triggerId, json(value.names), value.settledBy, value.settledAt]);
  }

  async insertSettledNames(value: SettledNames) {
    await this.tx((tx) => this.addSettledNames(tx, value));
  }

  async listSettledNames(sessionId: string) {
    if (!UUID.test(sessionId)) return [];
    const { rows } = await this.tx((tx) => tx.query<Row>("SELECT session_id, trigger_id, names, settled_by, settled_at FROM session_subjects WHERE team_id = $1 AND session_id = $2 ORDER BY seq", [this.teamId, sessionId]));
    return rows.map((row) => ({ sessionId: row["session_id"] as string, triggerId: (row["trigger_id"] as string | null) ?? null, names: row["names"] as SealedValue, settledBy: (row["settled_by"] as string | null) ?? null, settledAt: iso(row["settled_at"])! }));
  }

  async insertQuestion(value: Question) {
    await this.tx((tx) =>
      tx.query(`INSERT INTO questions (${QUESTION_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`, [
        value.id,
        this.teamId,
        value.sessionId,
        value.runId,
        value.kind,
        value.cause,
        json(value.body),
        value.state,
        json(value.answer),
        value.answeredBy,
        value.createdAt,
        value.answeredAt,
        value.version,
      ]),
    );
  }

  async findQuestion(id: string) {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.tx((tx) => tx.query<Row>(`SELECT ${QUESTION_COLUMNS} FROM questions WHERE team_id = $1 AND id = $2`, [this.teamId, id]));
    return rows[0] && questionOf(rows[0]);
  }

  async listQuestions(query: { state?: Question["state"]; sessionId?: string } = {}) {
    if (query.sessionId !== undefined && !UUID.test(query.sessionId)) return [];
    const { rows } = await this.tx((tx) =>
      tx.query<Row>(`SELECT ${QUESTION_COLUMNS} FROM questions WHERE team_id = $1 AND ($2::text IS NULL OR state = $2) AND ($3::uuid IS NULL OR session_id = $3) ORDER BY created_at, id`, [
        this.teamId,
        query.state ?? null,
        query.sessionId ?? null,
      ]),
    );
    return rows.map(questionOf);
  }

  updateQuestion(id: string, version: number, changes: QuestionChanges, names?: SettledNames) {
    return this.update("questions", QUESTION_COLUMNS, QUESTION_FIELDS, questionOf, id, version, changes, names && ((tx) => this.addSettledNames(tx, names)));
  }

  async addUsage(on: string, agentId: string, userId: string | null, delta: UsageDelta, instanceModelId: string | null = null) {
    await this.tx((tx) => addUsageIn(tx, this.teamId, on, agentId, userId, delta, instanceModelId));
  }

  async listUsage(from: string, to: string) {
    const { rows } = await this.tx((tx) =>
      tx.query<Row>(
        `SELECT day, agent_id, user_id, sessions, runs, input_tokens, output_tokens, cached_read_tokens, cache_write_tokens, cost_micros, ${COORDINATOR_ROW} FROM usage u WHERE team_id = $1 AND day BETWEEN $2 AND $3 ORDER BY day, agent_id, user_id`,
        [this.teamId, from, to],
      ),
    );
    return rows.map((row) => ({ ...tokensOf(row), day: day(row["day"])!, agentId: row["agent_id"] as string, userId: row["user_id"] as string, sessions: Number(row["sessions"]), runs: Number(row["runs"]), coordinator: row["coordinator"] as boolean }));
  }

  async listInstanceUsage(from: string, to: string) {
    const { rows } = await this.tx((tx) =>
      tx.query<Row>(
        `SELECT day, agent_id, user_id, instance_model_id, input_tokens, output_tokens, cached_read_tokens, cache_write_tokens, cost_micros, ${COORDINATOR_ROW} FROM instance_usage u WHERE team_id = $1 AND day BETWEEN $2 AND $3 ORDER BY day, agent_id, user_id, instance_model_id`,
        [this.teamId, from, to],
      ),
    );
    return rows.map((row) => ({ ...tokensOf(row), day: day(row["day"])!, agentId: row["agent_id"] as string, userId: row["user_id"] as string, instanceModelId: row["instance_model_id"] as string, coordinator: row["coordinator"] as boolean }));
  }

  async awaitingProposal(since: Date, endedBefore: Date) {
    const { rows } = await this.tx((tx) =>
      tx.query<{ id: string }>(
        `SELECT s.id FROM sessions s JOIN agents a ON a.team_id = s.team_id AND a.id = s.agent_id
          WHERE s.team_id = $1 AND a.kind = 'agent' AND (s.state = 'open' OR s.closed_at >= $2)
            AND NOT EXISTS (SELECT 1 FROM memory_proposals p WHERE p.team_id = s.team_id AND p.session_id = s.id AND (p.lines IS NOT NULL OR p.applied_at IS NOT NULL OR p.dropped_at IS NOT NULL))
            AND EXISTS (SELECT 1 FROM runs r WHERE r.team_id = s.team_id AND r.session_id = s.id AND r.summary IS NOT NULL AND r.ended_at < $3)
          ORDER BY s.id`,
        [this.teamId, since.toISOString(), endedBefore.toISOString()],
      ),
    );
    return rows.map((row) => row.id);
  }

  async purgeTranscripts(before: Date, { at = new Date(), keepSummaries = [] }: { at?: Date; keepSummaries?: readonly string[] } = {}) {
    return this.tx(async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        `UPDATE runs SET transcript = NULL, summary = CASE WHEN id = ANY($3::uuid[]) THEN summary END, result = NULL, version = version + 1
         WHERE team_id = $1 AND state IN ('completed', 'cancelled', 'failed') AND ended_at < $2 AND (transcript IS NOT NULL OR result IS NOT NULL OR (summary IS NOT NULL AND NOT id = ANY($3::uuid[])))
         RETURNING id`,
        [this.teamId, before.toISOString(), keepSummaries],
      );
      await tx.query(
        `UPDATE memory_proposals SET lines = NULL, dropped_at = CASE WHEN applied_at IS NULL THEN COALESCE(dropped_at, $3) ELSE dropped_at END
         WHERE team_id = $1 AND created_at < $2 AND (lines IS NOT NULL OR (applied_at IS NULL AND dropped_at IS NULL))`,
        [this.teamId, before.toISOString(), at.toISOString()],
      );
      await tx.query(
        `UPDATE triggers t SET body = NULL, instruction = NULL FROM runs r
         WHERE t.team_id = $1 AND r.team_id = $1 AND r.id = t.run_id AND r.state IN ('completed', 'cancelled', 'failed') AND r.ended_at < $2 AND (t.body IS NOT NULL OR t.instruction IS NOT NULL)`,
        [this.teamId, before.toISOString()],
      );
      await tx.query(
        `UPDATE questions q SET body = '{"purged":true}'::jsonb, answer = NULL FROM runs r
         WHERE q.team_id = $1 AND r.team_id = $1 AND r.id = q.run_id AND q.state <> 'open' AND r.state IN ('completed', 'cancelled', 'failed') AND r.ended_at < $2`,
        [this.teamId, before.toISOString()],
      );
      await tx.query(
        `DELETE FROM session_subjects n WHERE n.team_id = $1
           AND NOT EXISTS (SELECT 1 FROM session_subjects x WHERE x.team_id = $1 AND x.session_id = n.session_id AND x.settled_at >= $2)
           AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.team_id = $1 AND r.session_id = n.session_id AND (r.ended_at IS NULL OR r.ended_at >= $2))`,
        [this.teamId, before.toISOString()],
      );
      return rows.length;
    });
  }
}

interface AdmissionRow {
  id: string;
  team_id: string;
  agent_id: string;
  session_id: string;
  state: RunState;
  slice_started_at: Date | string | null;
}

export class PostgresRunStore implements RunStore {
  constructor(private readonly db: TransactionalSqlDatabase) {}

  forTeam(teamId: string): TeamRunStore {
    if (teamId === "") throw new Error("A team id is required");
    return new PostgresTeamRunStore(this.db, teamId);
  }

  /** The host's read of a run by its id, across teams, through the crossing policy on `app.run_id`: six columns, no content. */
  async findRun(runId: string): Promise<RunAdmission | undefined> {
    if (!UUID.test(runId)) return undefined;
    const row = await withSettings(this.db, { "app.run_id": runId }, async (tx) => {
      const { rows } = await tx.query<AdmissionRow>("SELECT id, team_id, agent_id, session_id, state, slice_started_at FROM runs WHERE id = $1", [runId]);
      return rows[0];
    });
    if (!row) return undefined;
    return {
      id: row.id,
      teamId: row.team_id,
      agentId: row.agent_id,
      sessionId: row.session_id,
      state: row.state,
      sliceStartedAt: row.slice_started_at === null ? null : new Date(row.slice_started_at).toISOString(),
    };
  }
}
