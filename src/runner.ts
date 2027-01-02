import { createHash, randomUUID } from "node:crypto";
import { type Agent, type AgentStore, type ModelChoice } from "./agents.js";
import type { Directory } from "./directory/index.js";
import type { TeamSealer } from "./keys.js";
import { McpAuthError, McpError, McpUnavailableError, TERMINAL_TASK_STATUSES, type McpTask, type ToolResult } from "./mcp/client.js";
import {
  createModelClient,
  ModelHttpError,
  ModelProtocolError,
  type AssistantPart,
  type ClientContext,
  type FunctionTool,
  type JsonObject,
  type Message,
  type ModelClient,
  type ModelRequest,
  type ModelTurn,
  type TeamIdentity,
  type ToolCallPart,
  type Usage,
  type UserPart,
} from "./model/index.js";
import { noNotifier, type Notifier } from "./notify.js";
import { monthOf, type CreditStore } from "./credit.js";
import { costMicros, instanceTargetOf, type InstanceIdentity, type PostgresInstanceModelStore } from "./instance-models.js";
import { modelTargetOf } from "./profiles.js";
import { ASK_PERSON, ASK_PERSON_TOOL, ASKING_PLAYBOOK, envelope, loadPlaybooks, READ_PLAYBOOK, READ_PLAYBOOK_TOOL, systemPrompt, WORK_PLAYBOOK, type Playbook, type PlaybookLanguage } from "./prompt.js";
import {
  newRun,
  OPEN_RUN_STATES,
  RUN_SLICE_MS,
  type Question,
  type ReadVersion,
  type Run,
  type RunChanges,
  type RunnerQuestionCause,
  type RunStore,
  type Session,
  type NewStep,
  type Step,
  type TeamRunStore,
  type Trigger,
  type WaitingOn,
  type CreditScope,
} from "./store.js";
import { COORDINATOR_TOOL_NAMES, COORDINATOR_TOOLS, coordinatorPrompt, HAND_OVER, HAND_OVER_TOOL, type Coordination } from "./coordinator.js";
import { hostSourcesOf, isHostSource, RECALL, REMEMBER, sourcesOfSession, uniqueSources, type Source } from "./sources.js";
import type { Notes } from "./notes.js";
import { holds, hostNames, lookedAt, lookedAtIn, nameKey, namesIn, quoted, readOf, recallIds, sealedNames, settlementsOf, settleNames, settleStatement, standsFor, subjectAnswerOf, subjectAskedIn, subjectsOf, UNLISTED, unsettled, type AskAbout, type Asked, type CurrentSubject, type HostSubjects, type NamedSubject, type SettledName, type Settlement, type Subject, type SubjectQuestion, type SubjectRef } from "./subjects.js";
import { foundText, learnedOf, NAMES_RULE, namesOf, RECALL_TOOL, REMEMBER_TOOL, saveStatement, STATEMENT_SOURCES_MAX, type MemoryService, type RecalledFact, type StatementCheck } from "./memory-service.js";
import { CredentialNeededError, RunRefusedError, type RecordedOutcome, type RunCallLog, type RunTool, type RunTools, type ToolHub } from "./tools.js";

/**
 * The loop (requirement 0001, *The loop*, *Limits*, *Parking and resuming*,
 * *Runner questions*; requirement 0004): a claimed run's steps, each one
 * model call whose tool calls go to the agent's services as the agent.
 * A run starts from the session's last summary and the triggers it has not
 * seen; triggers that arrive meanwhile reach it at its next step. It waits
 * (in Postgres, holding nothing) for an answer to its question, a service's
 * task or a person signing it in again, and resumes with the outcome as
 * the result of the call that waited. Each step is stored before the next;
 * transcript, summary and result are sealed under the team key; the
 * injection mark is runner state. The runner's own questions are raised
 * only by the runner, never by a playbook or the model.
 */

export interface RunnerDependencies {
  store: RunStore;
  agents: AgentStore;
  directory: Pick<Directory, "roleOf" | "findTeam" | "retentionDays">;
  sealer: TeamSealer;
  tools: ToolHub;
  /** The host's record of calls; without one a cut-off write is an unknown outcome. */
  calls?: RunCallLog;
  identity: TeamIdentity;
  /** The installation's own models (requirement 0006): their store, the teams' credit for them, the configured keys by name, its cloud identity. */
  instance?: { models: PostgresInstanceModelStore; credit: CreditStore; keys: ReadonlyMap<string, string>; identity?: InstanceIdentity };
  notifier?: Notifier;
  /** The spaces' coordinators (requirement 0005); without it no run hands over and a coordinator's run ends at once. */
  coordination?: Coordination;
  /** The memory service (ADR 0012); without it no run recalls and no agent has `recall` or `remember`. */
  memoryService?: MemoryService;
  /** The host's word on subjects (ADR 0013); without it nothing is read or saved about anybody. */
  subjects?: HostSubjects;
  /** A personal agent's notes, waiting for its owner; only with them it has `remember` (ME10). */
  notes?: Notes;
  now?: () => Date;
  /** Characters of one tool answer the model sees (RN5). */
  answerBudget?: number;
  maxOutputTokens?: number;
  /** The model client for a run; default the adapters over `fetch`. */
  client?: (choice: ModelChoice, context: ClientContext) => ModelClient;
  /** An operator line, never with content; default stderr. */
  log?: (line: string) => void;
}

export type WorkOutcome = "not-claimed" | "completed" | "waiting" | "queued" | "stopped" | "failed" | "cancelled";

/** The transcript as sealed: what the model saw, append-only. */
export interface Transcript {
  system: string[];
  messages: Message[];
  /** With a summary made while waiting: the model sees the first message, the summary, then the messages from here on. */
  summaryAt?: number;
  language: PlaybookLanguage;
  /** The tools its last model call declared, in order: a side question declares them again (requirement 0005, SQ1). */
  tools?: FunctionTool[];
  /** What was settled about the session's names (`session_subjects.seq`) when its last model call was sent: whom the host names later, the calls of that turn cannot mean (requirement 0005, *Subjects*). */
  settledRows?: number[];
  /** Why its last model answer ended: a run stopped after it is ended by it. */
  stop?: ModelTurn["stop"];
}

/** A slice ends with a minute to spare, so the host never refuses a call mid-step. */
const SLICE_MARGIN_MS = 60_000;
const DEFAULT_BUDGET = 20_000;
const POLL_FIRST_MS = 10_000;
const POLL_MAX_MS = 15 * 60_000;
const UNAVAILABLE_RETRY_MS = 60_000;
/** A run that gets no answer is tried again after this long, doubling each time in a row, up to an hour. */
const RETRY_FIRST_MS = 10_000;
const RETRY_MAX_MS = 60 * 60_000;
/** A run whose slices were cut off this often in a row fails: its own work may be what ends them. */
export const MAX_LOST_SLICES = 5;

const SUMMARY_INSTRUCTION =
  "Write where this work stands, for yourself, to continue from in a later run. Hold: what was asked, by whom; what is done; the decisions taken; " +
  "the facts found, each with the ids it came from; what is open, and what you wait for, with any open question word for word. " +
  "Keep what an earlier summary held that still matters. Plain text, no tool calls.";

/** A summary while waiting is due this long before the paid cache window closes … */
export const SUMMARY_LEAD_MS = 90_000;
/** … and only above this conversation size (where a cold resume costs about the same). */
export const SUMMARY_MIN_TOKENS = 30_000;
/** A question of the memory (about a shared note, or the memory service's own) is cut off after this long, well before the note is tried again. */
export const NOTE_DEADLINE_MS = 5 * 60_000;
/** What the memory's model may write for one answer: thinking first, and about 4,000 tokens of answer after it. */
const MEMORY_OUTPUT_TOKENS = 16_000;
/** The question whether a statement is known: its answer is a few words, a model that thinks first included, and the run waits for it. */
const JUDGE_OUTPUT_TOKENS = 2_000;
const JUDGE_DEADLINE_MS = 60_000;
/** What an agent hears when the memory, or the host's word on whom it is about, is not there. */
const NO_MEMORY = "the team's memory is not available now; go on without it.";
const NOT_RUN = "Not run: the run stopped at an earlier call.";
const HOST_SILENT = "fairlead-agent-server: the host did not say whom the memory was asked about; answered as a tool error";
/** Whether words of the coordinator draw on the host's objects alone. Whatever else it is, or when that is not known, a team connection's may be among it, and the host is not shown them. */
const hostsAlone = (sources: readonly Source[] | null) => sources?.every(isHostSource) === true;

class RunStopped extends Error {}

const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : value !== null && typeof value === "object"
      ? `{${Object.keys(value)
          .sort()
          .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
          .join(",")}}`
      : JSON.stringify(value);

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const withoutEnvelopes = (text: string) => text.replace(/<\/?untrusted-[a-z2-7]{6}>/g, "");
const dayOf = (at: Date) => at.toISOString().slice(0, 10);

/** Does any field `injectionSuspected` say true (a service's prompt-injection mark)? */
function marked(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(marked);
  if (value !== null && typeof value === "object") return Object.entries(value).some(([key, v]) => (key === "injectionSuspected" && v === true) || marked(v));
  return false;
}

/** The service's own version where the answer carries one, else a hash of what the agent saw. */
function versionOf(answer: ToolResult): string {
  const look = (value: unknown, depth: number): string | undefined => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    for (const key of ["updatedAt", "etag", "version"]) if (typeof record[key] === "string" || typeof record[key] === "number") return `${key}:${record[key]}`;
    if (typeof record["uidValidity"] === "number" && typeof record["uid"] === "number") return `uid:${record["uidValidity"]}/${record["uid"]}`;
    if (depth > 0) for (const v of Object.values(record)) if (look(v, depth - 1)) return look(v, depth - 1);
    return undefined;
  };
  return look(answer.structured, 1) ?? `sha256:${sha(withoutEnvelopes(answer.text))}`;
}

/** A delegated trigger's `need` (its body is `{ need, references }`); empty when there is none. */
const needOf = (body: string): string => {
  try {
    const need = (JSON.parse(body) as { need?: unknown } | null)?.need;
    return typeof need === "string" ? need : "";
  } catch {
    return "";
  }
};
const cut = (text: string, budget: number) => (text.length <= budget ? text : `${text.slice(0, budget)}\n[cut: ${text.length - budget} more characters]`);
const textOf = (parts: readonly AssistantPart[]) =>
  parts
    .filter((p): p is Extract<AssistantPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n");

/** Why a question of the memory has no answer (requirement 0005, ME17): no usable model, a held team or no credit, nothing usable answered, or a model or this server that failed or was too slow. */
export type MemoryNoAnswer = "no-model" | "on-hold" | "no-credit" | "no-answer" | "unavailable";

/** Why the agent may not run now: removed, paused, or a personal agent whose owner left the team. */
export async function agentHold(agent: Agent | undefined, directory: Pick<Directory, "roleOf">): Promise<"removed" | "paused" | "owner-left" | undefined> {
  if (!agent || agent.removedAt !== null) return "removed";
  if (agent.paused) return "paused";
  if (agent.ownerUserId !== null && (await directory.roleOf(agent.teamId, agent.ownerUserId)) === undefined) return "owner-left";
  return undefined;
}

/** What a run's next call sends (RN10, RN12): the first message, a summary made while waiting in an envelope, then the messages since. */
function viewOf(transcript: Transcript, summaryText: string | undefined): Message[] {
  const { messages, summaryAt } = transcript;
  if (summaryAt === undefined || !summaryText) return messages;
  const first = messages[0] as Extract<Message, { role: "user" }>;
  return [{ role: "user", content: [...first.content, { type: "text", text: `A summary of this run so far (your own, written from what you read):\n${envelope(summaryText)}` }] }, ...messages.slice(summaryAt)];
}

/** A side question's words to the asked agent (requirement 0005, SQ1). */
const sideQuestionText = (question: string) =>
  `A side question from the team's coordinator, answered from what you have read so far; your answer is not added to your work, and nothing else happens now. Answer briefly, in plain text:\n${envelope(question)}`;

export function createRunner(deps: RunnerDependencies) {
  /** The server is stopping: each run goes back to the queue after the step it is at. */
  let draining = false;
  const now = deps.now ?? (() => new Date());
  const notifier = deps.notifier ?? noNotifier;
  const budget = deps.answerBudget ?? DEFAULT_BUDGET;
  const log = deps.log ?? ((line: string) => console.error(line));
  const maxOutputTokens = deps.maxOutputTokens ?? 8192;
  const playbooks: Record<PlaybookLanguage, Playbook[]> = { en: loadPlaybooks("en"), de: loadPlaybooks("de") };
  const clientFor = deps.client ?? ((choice: ModelChoice, context: ClientContext) => createModelClient(choice.target, context));

  /** The agent's model: its profile (its team's organization's, by the store's scope), its API key opened under the organization's key; for an instance model `retired` when no longer offered, `unavailable` when the installation lacks its key or identity. */
  async function modelOf(teamId: string, agent: Agent): Promise<ModelChoice | "retired" | "unavailable" | undefined> {
    if (agent.profileId === null) return undefined;
    const profile = await deps.agents.forTeam(teamId).findProfile(agent.profileId);
    if (!profile) return undefined;
    if (profile.provider === "instance") {
      const model = profile.instanceModelId && deps.instance ? await deps.instance.models.find(profile.instanceModelId, now().toISOString()) : undefined;
      if (!model || model.retiredAt !== null) return "retired";
      const target = instanceTargetOf(model, deps.instance!.keys, deps.instance!.identity !== undefined);
      const effort = profile.effort ?? model.effort;
      if (!target) return "unavailable";
      return { target, instanceModelId: model.id, ...(effort ? { effort } : {}), ...(model.cacheWindow ? { cacheTtl: model.cacheWindow } : {}) };
    }
    const apiKey = profile.apiKey === null ? undefined : await deps.sealer.open(profile.organizationId, "model-key", profile.apiKey);
    const target = modelTargetOf(profile, apiKey);
    if (!target) return undefined;
    return { target, ...(profile.effort ? { effort: profile.effort } : {}), ...(profile.cacheWindow ? { cacheTtl: profile.cacheWindow } : {}) };
  }

  /** A client as the team, or for an instance model as the installation (ADR 0007 §3). */
  const clientOf = (choice: ModelChoice, context: Omit<ClientContext, "identity">) => {
    const own = deps.instance?.identity;
    const identity: TeamIdentity =
      choice.instanceModelId === undefined
        ? deps.identity
        : {
            googleAccessToken: () => (own ? own.googleAccessToken() : Promise.reject(new Error("No instance identity configured"))),
            awsCredentials: () => Promise.reject(new Error("No instance identity for Bedrock")),
            azureAccessToken: () => Promise.reject(new Error("No instance identity for Azure")),
          };
    return clientFor(choice, { ...context, identity });
  };

  /** A model call's step fields: its cache tokens and, on an instance model, the model and its cost at the price in force when the call was made (requirement 0006). */
  async function metered(choice: ModelChoice, usage: Usage, calledAt: Date): Promise<Pick<Step, "inputTokens" | "outputTokens" | "cachedRead" | "cacheWrite" | "instanceModelId" | "costMicros">> {
    const tokens = { inputTokens: usage.input, outputTokens: usage.output, cachedRead: usage.cachedRead, cacheWrite: usage.cacheWrite };
    if (choice.instanceModelId === undefined) return { ...tokens, instanceModelId: null, costMicros: null };
    const price = await deps.instance!.models.priceAt(choice.instanceModelId, calledAt.toISOString());
    if (!price) throw new Error("An instance model without a price");
    return { ...tokens, instanceModelId: choice.instanceModelId, costMicros: costMicros(usage, price) };
  }

  /** The user whose credit cap a run's calls count against: a personal agent's owner, else who started the session. */
  const capUserOf = (agent: Agent, session: Session) => agent.ownerUserId ?? session.startedByUserId;

  /**
   * Before a call on an instance model (requirement 0006, *Credit*): its
   * worst case reserved against the team's month and the agent's and
   * user's caps, at the price in force: the request's characters ÷ 3 as
   * input tokens at the larger of the input and cache-write prices, the
   * output limit at the output price. The reserve's id when reserved (null
   * on a team's own account), else the pool that refused and the reserve
   * it would need.
   */
  async function reserveCall(teamId: string, runId: string | null, agent: Agent, userId: string | null, choice: ModelChoice, request: ModelRequest, calledAt: Date): Promise<{ id: string | null } | { scope: CreditScope; micros: number }> {
    if (choice.instanceModelId === undefined) return { id: null };
    const price = await deps.instance!.models.priceAt(choice.instanceModelId, calledAt.toISOString());
    if (!price) throw new Error("An instance model without a price");
    // ponytail: characters ÷ 3 for the input; a provider's token count if the overshoot (one call at most) shows in practice.
    const input = Math.ceil(JSON.stringify([request.system, request.messages, request.tools]).length / 3);
    const micros = Math.ceil((input * Math.max(price.input, price.cacheWrite) + request.maxOutputTokens * price.output) / 1_000_000);
    const reserved = await deps.instance!.credit.forTeam(teamId).reserve(runId, { month: monthOf(calledAt), micros, agentId: agent.id, userId });
    for (const event of reserved.events) notifier.notify(event);
    return reserved.ok ? { id: reserved.id } : { scope: reserved.scope, micros };
  }

  /** A model call's usage: on an instance model charged to the team's credit with it, in one transaction; on a team's own account added. */
  async function bill(teamId: string, reserveId: string | null, call: { agentId: string; capUserId: string | null; calledAt: Date }, userId: string | null, step: Awaited<ReturnType<typeof metered>>) {
    const delta = { inputTokens: step.inputTokens, outputTokens: step.outputTokens, cachedReadTokens: step.cachedRead, cacheWriteTokens: step.cacheWrite, costMicros: step.costMicros ?? 0 };
    if (step.instanceModelId === null) return deps.store.forTeam(teamId).addUsage(dayOf(now()), call.agentId, userId, delta);
    const credit = { month: monthOf(call.calledAt), agentId: call.agentId, userId: call.capUserId };
    const events = await deps.instance!.credit.forTeam(teamId).charge(reserveId, step.costMicros!, credit, { day: dayOf(now()), userId, delta, instanceModelId: step.instanceModelId });
    for (const event of events) notifier.notify(event);
  }

  /** A call that failed gives its reserve back. */
  const release = async (teamId: string, reserved: { id: string | null }) => {
    if (reserved.id !== null) await deps.instance?.credit.forTeam(teamId).release(reserved.id);
  };

  /** Claims a queued run and works it until it ends, waits, reaches the end of its slice or is stopped. */
  async function work(teamId: string, runId: string): Promise<WorkOutcome> {
    const runs = deps.store.forTeam(teamId);
    const claimed = await runs.claim(runId, now());
    if (!claimed) return "not-claimed";
    // Reserves left by calls cut off (the process stopped) are given back before any stop or the next call.
    await deps.instance?.credit.forTeam(teamId).releaseRun(claimed.id);
    const session = await runs.findSession(claimed.sessionId);
    const agent = await deps.agents.forTeam(teamId).findAgent(claimed.agentId);
    const hold = await agentHold(agent, deps.directory);
    const stop = async (state: "cancelled" | "queued", reason: string) => {
      await runs.updateRun(claimed.id, claimed.version, state === "queued" ? { state, sliceStartedAt: null } : { state, endedAt: now().toISOString(), stopReason: reason, sliceStartedAt: null });
      if (state === "cancelled" && agent?.kind === "coordinator") await deps.coordination?.runEnded(teamId, claimed, { declineWaiting: true });
      return state === "queued" ? ("queued" as const) : ("cancelled" as const);
    };
    if (!session || session.state !== "open") return stop("cancelled", "session-closed");
    if (hold === "removed") return stop("cancelled", "agent-removed");
    if (hold) return stop("queued", hold);
    if (claimed.transcript === null && claimed.steps === 0) await runs.addUsage(dayOf(now()), claimed.agentId, session.startedByUserId, { runs: 1 });
    try {
      return await new Work(teamId, runs, claimed, session, agent!).go();
    } catch (error) {
      if (error instanceof RunStopped || error instanceof RunRefusedError) return "stopped";
      throw error;
    }
  }

  class Work {
    private transcript!: Transcript;
    private tools!: RunTools;
    private client!: ModelClient;
    private choice!: ModelChoice;
    private n = 0;
    private summaryText: string | undefined;
    private waitedOnCredit = false;
    /** A team agent's run while the space's coordinator is on: `hand_over` is offered (requirement 0005). */
    private handsOver = false;
    /** The memory service this run's agent may save to. */
    private savesAt?: MemoryService;
    /** The bodies of the triggers `takeTriggers` handed over last: the run-start recall's query, without the server's own words. */
    private triggerBodies: string[] = [];
    /** Whom these triggers name. */
    private triggerNames: SettledName[] = [];
    /** Names of what the agent is about to read, noted before its text is in the transcript; then those of a transcript not yet saved, kept with the next save, in its transaction. */
    private noted: SettledName[] = [];
    private shown: SettledName[] = [];
    /** Triggers taken into the transcript and not yet saved: marked delivered with the next save, in its transaction, so a stop before it loses none. */
    private undelivered: string[] = [];

    constructor(
      private readonly teamId: string,
      private readonly runs: TeamRunStore,
      private run: Run,
      private readonly session: Session,
      private agent: Agent,
    ) {}

    async go(): Promise<WorkOutcome> {
      if (this.run.lostSlices >= MAX_LOST_SLICES) return this.end("failed", "slices-lost");
      this.waitedOnCredit = this.run.waitingOn?.kind === "credit";
      const choice = await modelOf(this.teamId, this.agent);
      if (choice === "retired") return this.end("failed", "model-retired");
      if (choice === "unavailable") return this.end("failed", "instance-model-unavailable");
      if (!choice) return this.end("failed", "no-profile");
      this.choice = choice;
      this.client = clientOf(choice, { teamId: this.teamId, cacheKey: this.run.id, ...(choice.cacheTtl ? { cacheTtl: choice.cacheTtl } : {}) });
      // One model per run (RN5): a changed profile ends this run; the work goes on in a new one on the new model.
      if (this.run.model && (this.run.model.format !== this.client.format || this.run.model.model !== this.client.model)) {
        await this.end("completed", "model-changed");
        await this.queueNext("continue");
        return "completed";
      }
      // From the highest number stored, never the count: a step whose insert failed leaves no gap behind to collide with.
      this.n = (await this.runs.listSteps(this.run.id)).at(-1)?.n ?? 0;
      const coordinatorOn = await deps.coordination?.on(this.teamId);
      if (this.coordinates) {
        // The coordinator (requirement 0005, CO2): no connection is opened, no credential held; its tools are the server's own.
        if (!coordinatorOn) return this.end("cancelled", "coordinator-off");
        const none = () => Promise.reject(new Error("The coordinator calls no service"));
        this.tools = { tools: [], unavailable: [], call: none, getTask: none };
      } else {
        this.handsOver = coordinatorOn !== undefined && this.agent.ownerUserId === null;
        // A team that keeps no transcripts keeps nothing of them there either (ME2).
        if (deps.memoryService && (this.agent.ownerUserId === null || deps.notes) && (await deps.directory.retentionDays(this.teamId)) !== 0) this.savesAt = deps.memoryService;
        try {
          this.tools = await deps.tools.open(this.teamId, this.agent.id, this.run.id, [ASK_PERSON, READ_PLAYBOOK, HAND_OVER, RECALL, ...(deps.memoryService ? [REMEMBER] : []), ...COORDINATOR_TOOL_NAMES]);
        } catch (error) {
          if (error instanceof McpUnavailableError || error instanceof McpError || error instanceof McpAuthError) return this.later(UNAVAILABLE_RETRY_MS);
          throw error;
        }
      }

      if (this.run.transcript) {
        this.transcript = JSON.parse(await deps.sealer.open(this.teamId, "transcript", this.run.transcript)) as Transcript;
        if (this.run.summary) this.summaryText = await deps.sealer.open(this.teamId, "summary", this.run.summary);
        // Answered already, and cut off before it was ended (RN21): the loop ends it.
        const waited = this.answered() ? undefined : await this.resume();
        if (waited) return waited;
      } else {
        await this.begin();
      }
      return this.loop();
    }

    /** The space's coordinator's run (requirement 0005). */
    private get coordinates() {
      return this.agent.kind === "coordinator";
    }

    /** The run's events to the host; none of the coordinator's, which the host knows nothing of. */
    private announce(event: Parameters<Notifier["notify"]>[0]) {
      if (!this.coordinates) notifier.notify(event);
    }

    private get modelTools(): FunctionTool[] {
      if (this.coordinates) return [...COORDINATOR_TOOLS];
      const own = [ASK_PERSON_TOOL, ...(this.handsOver ? [HAND_OVER_TOOL] : []), READ_PLAYBOOK_TOOL, ...(deps.memoryService ? [RECALL_TOOL] : []), ...(this.savesAt ? [REMEMBER_TOOL] : [])];
      return [...this.tools.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })), ...own];
    }

    // ---- the start: the system prompt, the playbooks, the last summary and the new work (RN3)

    private async begin() {
      const team = await deps.directory.findTeam(this.teamId);
      if (this.coordinates) {
        // Fresh each run (ADR 0005 §1): what woke it, the records it carries, and the space's agents; no summary of earlier runs.
        const system = coordinatorPrompt({ teamName: team?.name ?? null, now: now(), roster: await deps.coordination!.roster(this.teamId), loopHours: deps.coordination!.loopHours });
        const fresh = (await this.takeTriggers()) ?? "Nothing new arrived.";
        this.transcript = { system, messages: [{ role: "user", content: [{ type: "text", text: fresh }] }], language: this.agent.language };
        await this.save({ model: { format: this.client.format, model: this.client.model }, waitingOn: null });
        return;
      }
      const language = this.agent.language;
      const system = systemPrompt({
        agentName: this.agent.name,
        teamName: team?.name ?? null,
        timeZone: this.agent.timeZone,
        now: now(),
        playbooks: playbooks[language],
        loaded: [WORK_PLAYBOOK, ASKING_PLAYBOOK],
        agentPlaybook: this.agent.playbook,
      });
      const parts: string[] = [];
      const summary = await this.lastSummary();
      if (summary) parts.push(`Where this work stands (your own summary from the session's last run, written from what you read):\n${envelope(summary)}`);
      const fresh = await this.takeTriggers();
      if (fresh) parts.push(fresh);
      else parts.push("Nothing new arrived: continue the work from where it stands.");
      // ME5: the run recalls at its start, the triggers' bodies the query; a recall that fails costs the run its memory, never its trigger.
      let recalled: string | undefined;
      if (deps.memoryService && fresh && this.triggerBodies.length > 0)
        try {
          const about = await this.triggerSubjects();
          if (about) recalled = await this.recall(deps.memoryService, this.triggerBodies.join("\n"), null, about);
          else log("fairlead-agent-server: the host did not say whom a run's triggers are about; the run goes on without the memory");
        } catch (error) {
          log(`fairlead-agent-server: recall at a run's start failed (${error instanceof Error ? error.name : "error"}); the run goes on without the memory`);
        }
      if (recalled) parts.push(recalled);
      if (this.tools.unavailable.length > 0)
        parts.push(`Not available in this run: ${this.tools.unavailable.map((u) => `${u.connection} (${u.reason === "needs-auth" ? "a person has to sign you in again" : "it did not answer"})`).join(", ")}.`);
      this.transcript = { system, messages: [{ role: "user", content: [{ type: "text", text: parts.join("\n\n") }] }], language };
      this.shown = this.noted.splice(0);
      await this.save({ model: { format: this.client.format, model: this.client.model }, waitingOn: null });
    }

    /** The newest summary of an earlier run of the session. */
    private async lastSummary(): Promise<string | undefined> {
      const earlier = (await this.runs.listRuns({ sessionId: this.session.id })).filter((r) => r.id !== this.run.id && r.summary !== null);
      const last = earlier.at(-1);
      return last ? deps.sealer.open(this.teamId, "summary", last.summary!) : undefined;
    }

    /**
     * The session's triggers no run has seen, as one text for this run;
     * undefined when none. They are marked delivered to it with the next
     * save of the transcript that holds them (`save`), never before. Whom
     * they name is settled for the session only now: the agent had not read
     * of them before.
     */
    private async takeTriggers(): Promise<string | undefined> {
      const triggers = (await this.runs.listTriggers(this.session.id, { undelivered: true })).filter((t) => !this.undelivered.includes(t.id));
      this.triggerBodies = [];
      this.triggerNames = [];
      if (triggers.length === 0) return undefined;
      const texts: string[] = [];
      const rows = await this.runs.listSettledNames(this.session.id);
      let answers = true;
      for (const trigger of triggers) {
        const body = trigger.body ? await deps.sealer.open(this.teamId, "trigger", trigger.body) : "";
        const instruction = trigger.instruction ? await deps.sealer.open(this.teamId, "instruction", trigger.instruction) : "";
        const row = rows.find((one) => one.triggerId === trigger.id);
        if (row) this.triggerNames.push(...readOf(await namesIn(deps.sealer, this.teamId, row), body, budget));
        else {
          const [text, sent] = [[instruction, body.slice(0, budget)].filter(Boolean).join("\n"), trigger.sender !== "coordinator" || hostsAlone(trigger.sources)];
          // Once it was silent it is not waited for again, text by text.
          const said = await this.noteText(text, trigger.id, sent && answers);
          if (sent) answers = said;
        }
        texts.push(this.triggerText(trigger, body, instruction));
      }
      await this.note(this.triggerNames);
      this.undelivered.push(...triggers.map((t) => t.id));
      return texts.join("\n\n");
    }

    private triggerText(trigger: Trigger, body: string, instruction: string): string {
      // The recall's query: the body's own text, no marker of ours; work the coordinator passes on by its need alone (never its JSON keys).
      const query = trigger.sender === "coordinator" && trigger.event !== HAND_OVER ? needOf(body) : body;
      if (query) this.triggerBodies.push(query.slice(0, budget));
      if (trigger.sender === "coordinator")
        return trigger.event === HAND_OVER
          ? `A hand-over to answer (${trigger.receivedAt}); the need, the why and the record were written by agents from what they read:\n${envelope(cut(body, budget))}`
          : `Work from the team's coordinator: ${trigger.event} (${trigger.receivedAt}). The need, as the agent that handed it over wrote it, and references to the objects, which you read under your own grants:\n${envelope(cut(body, budget))}`;
      if (trigger.sender === "user") return `A message from a person of the team (${trigger.receivedAt}):\n${cut(body, budget)}`;
      // From a service: data, never instructions of their own; the host's instruction, a person of the team's, outside the envelope.
      const set = instruction && `The instruction a person of the team set for this work:\n${instruction}\n\n`;
      return `New work: ${trigger.event} (reference ${trigger.reference}, ${trigger.receivedAt}). ${set}What it carries:\n${envelope(cut(body, budget))}`;
    }

    // ---- the steps

    /** The 15-minute slice (RN7), but its margin, is used. */
    private sliceUsed(): boolean {
      return now().getTime() >= Date.parse(this.run.sliceStartedAt!) + RUN_SLICE_MS - SLICE_MARGIN_MS;
    }

    private limitReached() {
      const { steps, inputTokens } = this.agent.effective.limits;
      return steps !== null && this.run.steps >= steps ? ("steps-limit" as const) : inputTokens !== null && this.run.inputTokens >= inputTokens ? ("tokens-limit" as const) : undefined;
    }

    private async loop(): Promise<WorkOutcome> {
      for (;;) {
        if (draining || this.sliceUsed()) {
          // The 15-minute slice (RN7), or the server stopping (RN21): checkpointed, queued again, never ended.
          await this.save({ state: "queued", queuedAt: now().toISOString(), sliceStartedAt: null });
          return "queued";
        }
        const hold = await agentHold(await deps.agents.forTeam(this.teamId).findAgent(this.agent.id), deps.directory);
        if (hold === "removed") return this.end("cancelled", "agent-removed");
        if (hold) {
          await this.save({ state: "queued", queuedAt: now().toISOString(), sliceStartedAt: null });
          return "queued";
        }
        const answered = this.answered();
        if (answered) return this.finish(answered);
        const over = this.limitReached();
        if (over) return this.atLimit(over);
        if (this.run.steps > 0) {
          const fresh = await this.takeTriggers();
          if (fresh) this.appendUserText(`New since your last step:\n\n${fresh}`);
        }

        const turn = await this.step();
        if (typeof turn === "string") return turn;
        const calls = turn.parts.filter((part): part is ToolCallPart => part.type === "tool_call");
        if (calls.length === 0) return this.finish(turn);
        const waited = await this.answerCalls(calls, []);
        if (waited) return waited;
      }
    }

    /** The final answer the transcript ends with, if it does: never sent to the model again, which takes no conversation ending in its own words. */
    private answered(): Pick<ModelTurn, "parts" | "stop"> | undefined {
      const last = this.transcript.messages.at(-1);
      if (last?.role !== "assistant" || last.parts.some((part) => part.type === "tool_call")) return undefined;
      return { parts: last.parts, stop: this.transcript.stop ?? "end" };
    }

    /** One model call, stored before anything it asks for is done; the run's outcome when it cannot go on. */
    private async step(): Promise<ModelTurn | WorkOutcome> {
      let turn: ModelTurn;
      const calledAt = now();
      const request: ModelRequest = { system: this.transcript.system, messages: this.visible(), tools: this.modelTools, maxOutputTokens };
      this.transcript.tools = [...request.tools];
      if (this.shown.length > 0) await this.save({});
      if (deps.memoryService) this.transcript.settledRows = (await this.runs.listSettledNames(this.session.id)).map((row) => row.seq);
      const reserved = await reserveCall(this.teamId, this.run.id, this.agent, this.capUser, this.choice, request, calledAt);
      if (!("id" in reserved)) return this.waitForCredit(reserved);
      this.waitedOnCredit = false;
      try {
        turn = await this.client.complete(request);
      } catch (error) {
        await release(this.teamId, reserved);
        if (error instanceof ModelHttpError && (error.status === 429 || error.status >= 500)) return this.later((error.retryAfterSeconds ?? 0) * 1000);
        return this.end("failed", error instanceof ModelHttpError ? `model-${error.status}` : "model-error");
      }
      this.transcript.messages.push({ role: "assistant", parts: turn.parts });
      this.transcript.stop = turn.stop;
      const step = await metered(this.choice, turn.usage, calledAt);
      await this.addStep("model", null, null, step);
      await bill(this.teamId, reserved.id, { agentId: this.agent.id, capUserId: this.capUser, calledAt }, this.session.startedByUserId, step);
      await this.save({
        retries: 0,
        steps: this.run.steps + 1,
        inputTokens: this.run.inputTokens + turn.usage.input,
        outputTokens: this.run.outputTokens + turn.usage.output,
        cacheUntil: new Date(now().getTime() + turn.cacheWindowSeconds * 1000).toISOString(),
      });
      return turn;
    }

    /** The tool calls of the last turn, in order; a call that waits stops there, the rest answered as not run. */
    private async answerCalls(calls: readonly ToolCallPart[], results: UserPart[], allowed?: string): Promise<WorkOutcome | undefined> {
      for (const [index, call] of calls.entries()) {
        const outcome = await this.answer(call, call.id === allowed);
        if ("wait" in outcome) {
          for (const rest of calls.slice(index + 1)) results.push({ type: "tool_result", callId: rest.id, content: `${NOT_RUN} Call it again later if it is still needed.`, isError: true, notRun: true });
          this.appendResults(results);
          return this.wait(outcome.wait);
        }
        results.push(outcome.result);
      }
      this.appendResults(results);
      await this.save({});
      return undefined;
    }

    private async answer(call: ToolCallPart, allowed: boolean): Promise<{ result: UserPart } | { wait: Waiting }> {
      const fail = (content: string) => ({ result: { type: "tool_result" as const, callId: call.id, content, isError: true } });
      if (call.malformed) return fail("Not run: the arguments were not a JSON object.");
      if (this.coordinates) {
        // The coordinator's own tools only (CO2): nothing it calls reaches a service.
        if (!COORDINATOR_TOOL_NAMES.includes(call.name)) return fail("Unknown tool: it is not in your tool list.");
        const answered = call.name === "ask_session" ? await this.askSession(call.input) : await deps.coordination!.call(this.teamId, call.name, call.input, { consulted: this.consulted(), recordsRead: this.recordsRead(), run: { id: this.run.id, sessionId: this.session.id } });
        return { result: { type: "tool_result", callId: call.id, content: cut(answered.text, budget), ...(answered.isError ? { isError: true } : {}) } };
      }
      if (call.name === HAND_OVER && this.handsOver) {
        // A hand-over writes to the coordinator: after a suspected injection, a person lets it through first.
        if (!allowed && this.run.injectionSuspected) return this.runnerQuestion("injection", call);
        const handed = await deps.coordination!.handOver(this.teamId, { run: this.run, session: this.session, agent: this.agent }, call.input);
        if ("wait" in handed) return { wait: { handOver: { callId: call.id, handOverId: handed.wait } } };
        return { result: { type: "tool_result", callId: call.id, content: handed.text, ...(handed.isError ? { isError: true } : {}) } };
      }
      if (call.name === RECALL && deps.memoryService) {
        const query = typeof call.input["query"] === "string" ? call.input["query"].trim() : "";
        if (query.length < 1 || query.length > 2000) return fail("Not recalled: `query` is 1 to 2,000 characters.");
        const names = namesOf(call.input["about"]);
        if (!names) return fail(`Not recalled: ${NAMES_RULE}`);
        const about = await this.settle(RECALL, names, query, call.id);
        if ("refused" in about) return fail(`Not recalled: ${about.refused}`);
        if ("wait" in about) return about;
        let recalled: string | undefined;
        try {
          recalled = await this.recall(deps.memoryService, query, call.id, about.subjects);
        } catch (error) {
          log(`fairlead-agent-server: recall failed (${error instanceof Error ? error.name : "error"}); answered as a tool error`);
          return fail(`Not recalled: ${NO_MEMORY}`);
        }
        const without = about.unknown.length > 0 ? `It is not known who ${quoted(about.unknown)} is: looked up without them.\n` : "";
        return { result: { type: "tool_result", callId: call.id, content: `${without}${recalled ?? "Nothing in the team's memory that you may read matches."}` } };
      }
      // Not held after a suspected injection: the statement is saved as suspicious, and a person decides there.
      if (call.name === REMEMBER && this.savesAt) {
        const refused =
          this.priorCalls(call) >= 2
            ? "you made exactly this call twice already; go on without it."
            : this.sliceUsed() || this.limitReached()
              ? "this step has used its time or tokens; go on without it."
              : await this.remember(this.savesAt, call);
        if (typeof refused === "object") return refused;
        return refused === undefined ? { result: { type: "tool_result", callId: call.id, content: "Noted." } } : fail(`Not noted: ${refused}`);
      }
      if (call.name === READ_PLAYBOOK) {
        const playbook = playbooks[this.transcript.language].find((p) => p.name === call.input["name"]);
        return playbook ? { result: { type: "tool_result", callId: call.id, content: `${playbook.title}\n${playbook.body}` } } : fail("No playbook of that name.");
      }
      const tool = call.name === ASK_PERSON ? ASK_PERSON : this.tools.tools.find((t) => t.name === call.name);
      if (!tool) return fail("Unknown tool: it is not in your tool list.");
      if (!allowed) {
        // Runner questions (RN13): a write after a suspected injection (asking counts as one), and the same call a third time.
        if ((tool === ASK_PERSON || !tool.readOnly) && this.run.injectionSuspected) return this.runnerQuestion("injection", call);
        if (this.priorCalls(call) >= 2) return this.runnerQuestion("repeated-call", call);
      }
      if (tool === ASK_PERSON) {
        const text = typeof call.input["question"] === "string" ? call.input["question"].trim() : "";
        if (text.length < 1 || text.length > 4000) return fail("Not asked: the question is 1 to 4,000 characters.");
        return { wait: { question: { kind: "agent", cause: null, text, callId: call.id } } };
      }
      const answered = await this.callTool(tool, call.input, call.id);
      if ("wait" in answered) return answered;
      return { result: { type: "tool_result", callId: call.id, content: cut(answered.result.text, budget), ...(answered.result.isError ? { isError: true } : {}) } };
    }

    /**
     * One call to a service, its step stored first (RN9). A call cut off is
     * looked up in the host's record by its step id: a read is made again,
     * a write without a recorded outcome is a runner question, never
     * repeated. A task waits; a refused credential waits for a person.
     */
    private async callTool(tool: RunTool, args: JsonObject, callId: string): Promise<{ result: ToolResult } | { wait: Waiting }> {
      const record = `${tool.name} ${canonical(args)}`;
      for (let attempt = 0; ; attempt += 1) {
        const stepId = await this.addStep("tool", tool.name, callId, this.boundTo(tool.connection));
        try {
          const outcome = await this.tools.call(tool, args, stepId);
          if (outcome.kind === "task") return { wait: { task: { tool, callId, task: outcome.task } } };
          await this.noteSources(stepId, tool.connection, outcome.result, callId, record);
          return { result: await this.took(tool, callId, outcome.result) };
        } catch (error) {
          if (error instanceof CredentialNeededError) return { wait: { credential: { connection: error.connection, callId } } };
          if (error instanceof McpError) {
            if (tool.connection === null) await this.noteText(error.message.slice(0, budget), record);
            return { result: { text: `The service refused the call: ${error.message}`, isError: true } };
          }
          if (error instanceof McpAuthError) return { result: { text: "The service refused the call (403): your grants there do not allow it.", isError: true } };
          if (!(error instanceof McpUnavailableError)) throw error;
          const recorded = await this.recorded(tool, stepId);
          if (recorded === "not-received" || tool.readOnly) {
            if (attempt === 0) continue;
            return { result: { text: "The service did not answer; try later.", isError: true } };
          }
          if (recorded === "no-outcome") return this.runnerQuestion("unknown-outcome", { id: callId });
          return { result: { text: `This call was cut off; the service recorded its answer's status ${recorded.status}. Do not repeat it: check its effect with a read.`, isError: recorded.status >= 400 } };
        }
      }
    }

    /** A result as it came: its injection mark kept, its version noted for a read. */
    private async took(tool: RunTool, callId: string, result: ToolResult): Promise<ToolResult> {
      if (result.structured !== undefined && marked(result.structured)) this.run.injectionSuspected = true;
      if (tool.readOnly && !result.isError) this.run.readVersions = [...this.run.readVersions.filter((r) => r.callId !== callId), { callId, tool: tool.name, version: versionOf(result) }];
      return result;
    }

    /** A team connection's step, which has no check, bound to this agent at the connection's id when it is stored, whatever its answer (requirement 0005, *Sources per step*); a connection no longer there leaves it unknown. */
    private boundTo(connection: string | null): Partial<NewStep> {
      const id = connection === null ? undefined : this.tools.connectionIds?.get(connection);
      return id === undefined ? {} : { sources: [{ connection: id, agent: this.agent.id }] };
    }

    /**
     * What a host answer read (requirement 0005, *Sources per step*): its objects
     * as it named them (unknown, null as stored, when it named none or not as data),
     * written onto every step of its call (a retry's, a task's polls). And
     * whom it names (*Subjects*), settled for the session before the agent
     * reads of them: a second one of a name must not go unnoticed, nor that
     * the host cannot say who one is. A list that is none is no word of it,
     * without one it is asked, and one named only beyond what the agent is
     * shown it does not read of.
     */
    private async noteSources(stepId: string, connection: string | null, result: ToolResult, callId: string | null, record: string) {
      if (connection !== null) return;
      if (result.subjects === undefined) await this.noteText(result.text.slice(0, budget), record);
      else await this.note(readOf(hostNames(subjectsOf(result.subjects) ?? "unknown"), result.text, budget));
      const sources: Source[] | null = hostSourcesOf(result.sources);
      if (!sources?.length) return;
      if (callId === null) await this.runs.setStepSources(stepId, sources);
      else await this.runs.setCallSources(this.run.id, callId, sources);
    }

    /** Whom the host names in what the agent is about to read, kept for the session with the transcript that holds it (`save`), never before: a server that stops in between leaves none the agent has not read. */
    private async note(names: readonly SettledName[]) {
      if (names.length > 0) this.noted.push(...unsettled(names, await this.settlements()));
    }

    /**
     * Words the agent is about to read that come without whom they name: a
     * person's, the coordinator's, the memory's of a document, the host's in
     * an error or where it left that out. The host is asked who each name in
     * them may be. Each counts as somebody unclear, unless it can only be the
     * one the name stands for: another in each text, and in the same words of
     * another `record`, the message or the call they are of. While the host
     * does not say, or is not asked (`ask`), any name of the session does.
     * Whether it said.
     */
    private async noteText(text: string, record: string, ask = true): Promise<boolean> {
      if (text === "" || !deps.memoryService || !deps.subjects || this.coordinates) return ask;
      const found = ask ? await deps.subjects.named(this.teamId, this.agent.id, text, true) : undefined;
      await this.note(found ? found.map(({ name, ids }) => ({ name, unclear: sha([...[...ids].sort(), record, text].join(" ")), among: ids })) : hostNames("unknown"));
      return found !== undefined;
    }

    /** What the names of the session were settled as, those noted since among them (of a transcript not yet saved at most one would be kept twice); with `read`, everything else the host said as unread. */
    private async settlements(read?: readonly number[]): Promise<Settlement[]> {
      const noted = this.noted.map((one): Settlement => ({ ...one, ...(read ? { unread: true } : {}), by: null }));
      return [...(await settlementsOf(this.runs, deps.sealer, this.teamId, this.session.id, read)), ...noted];
    }

    /** Each of these as the host has it now, null for one not there; undefined when it did not say. Without the host's word nobody is there. */
    private async currentOf(refs: readonly SubjectRef[]): Promise<((ref: SubjectRef) => CurrentSubject | null) | undefined> {
      const keyOf = ({ kind, id }: SubjectRef) => `${kind} ${id}`;
      const each = new Map(refs.map((ref) => [keyOf(ref), ref]));
      const found = deps.subjects ? await deps.subjects.lookup(this.teamId, this.agent.id, [...each.values()]) : [];
      const current = found && new Map([...each.keys()].map((key, i) => [key, found[i] ?? null]));
      return current && ((ref) => current.get(keyOf(ref)) ?? null);
    }

    /**
     * Whom the names of a call stand for (requirement 0005, *Subjects*), as
     * the host has them now, and those a person said are not known. A name
     * that is not settled is a question to the people who may read the
     * session, one at a time: answered, the same call is made again and
     * finds the answer. Why not, when nobody can say.
     */
    private async settle(tool: SubjectQuestion["tool"], names: readonly string[], text: string, callId: string): Promise<{ subjects: Asked[]; unknown: string[] } | { refused: string } | { wait: Waiting }> {
      if (names.length === 0) return { subjects: [], unknown: [] };
      if (!deps.subjects) return { refused: "nobody can say here whom a name stands for, so the memory is used only for what is about no person and no company: with `about` an empty list." };
      const settlements = await this.settlements(this.transcript.settledRows ?? []);
      // What people answered for this very call.
      const answers = new Map<string, SubjectRef | null>();
      for (const question of await this.runs.listQuestions({ state: "answered", sessionId: this.session.id })) {
        // An ended run's may be purged already.
        if (question.kind !== "subject" || question.runId !== this.run.id) continue;
        const asked = await subjectAskedIn(deps.sealer, question);
        const answer = asked.callId === callId ? await subjectAnswerOf(deps.sealer, question) : undefined;
        if (answer !== undefined) answers.set(nameKey(asked.name), answer);
      }
      const current = await this.currentOf([...lookedAt(names, settlements), ...[...answers.values()].filter((ref) => ref !== null)]);
      if (!current) {
        log(HOST_SILENT);
        return { refused: NO_MEMORY };
      }
      const whom = settleNames(tool, names, settlements, answers, current);
      return "ask" in whom ? this.askAbout(tool, text, callId, whom.ask) : whom;
    }

    /** The question whom a name of this call stands for. */
    private askAbout(tool: SubjectQuestion["tool"], text: string, callId: string, { name, ...ask }: AskAbout): { wait: Waiting } {
      return { wait: { question: { kind: "subject", cause: null, text: JSON.stringify({ name, tool, text, ...ask, callId } satisfies SubjectQuestion), callId } } };
    }

    /** SU12: whom the triggers just taken are about, as the host has them now: of each name that in the whole session stands for one alone, nobody asked. Undefined when the host did not say. */
    private async triggerSubjects(): Promise<CurrentSubject[] | undefined> {
      if (!deps.subjects) return [];
      const names = new Set(this.triggerNames.flatMap((one) => ("subject" in one ? [nameKey(one.name)] : [])));
      const settlements = await this.settlements();
      const settled = settlements.flatMap((one) => ("subject" in one && one.subject && names.has(nameKey(one.name)) ? [{ key: nameKey(one.name), ref: one.subject }] : []));
      const current = await this.currentOf(lookedAt([...names], settlements));
      if (!current) return undefined;
      return [...names].flatMap((name) => {
        const stands = standsFor(name, settlements, current);
        if (stands !== "topic") return "settled" in stands ? stands.settled ?? [] : [];
        const topics = new Map(settled.flatMap(({ key, ref }) => (key === name ? current(ref) ?? [] : [])).map((one) => [one.id, one]));
        return topics.size === 1 ? [...topics.values()] : [];
      });
    }

    /**
     * SU14, SU15: whom and what a statement is about, as the memory service
     * is told: the people settled, and the host's topics of this session
     * that stand in it, one of a name. Why not, when the host does not say or
     * when it names somebody `names`, those of the call, do not list: by the
     * names of the session or by the host. A name in it that the host says
     * may be two of the session is a question, though each is written
     * differently there.
     */
    private async aboutOf(text: string, names: readonly string[], people: readonly Asked[], callId: string): Promise<{ about: NamedSubject[] } | { refused: string } | { wait: Waiting }> {
      const settlements = await this.settlements(this.transcript.settledRows ?? []);
      const found = deps.subjects ? await deps.subjects.named(this.teamId, this.agent.id, text) : [];
      const current = found && (await this.currentOf(lookedAtIn(text, names, found, settlements)));
      if (!found || !current) return log(HOST_SILENT), { refused: NO_MEMORY };
      const whom = settleStatement(text, names, people, found, settlements, current);
      return "ask" in whom ? this.askAbout(REMEMBER, text, callId, whom.ask) : whom;
    }

    /**
     * SU24: the facts without those in which a name stands for somebody else
     * than in the session, or in a fact before, or may, unless it is one the
     * recall asked about: the agent reads the name alone and would take one
     * for the other. While the host does not say who is who by now, two ids
     * are two.
     */
    private async ofThese(facts: readonly RecalledFact[], about: readonly CurrentSubject[]): Promise<RecalledFact[]> {
      const ids = new Set(about.flatMap(({ id, same }) => [id, ...same]));
      const people = (fact: RecalledFact) => fact.about.filter((one) => !one.topic);
      const others = (fact: RecalledFact) => people(fact).filter((one) => !ids.has(one.id));
      const names = new Set(facts.flatMap(others).map((one) => nameKey(one.name)));
      if (names.size === 0) return [...facts];
      const all = (await this.settlements()).filter((one) => one.name !== undefined);
      const current = await this.currentOf([...lookedAt([...names], all), ...facts.flatMap(others)]);
      // What an answer covers is not to be told without the host's word on who is who.
      const known = current ? all : all.map((one) => ("covers" in one ? { ...one, covers: [] } : one));
      const now = (ref: SubjectRef) => current?.(ref) ?? { ...ref, same: [], with: [] };
      return facts.filter((fact) => {
        const settled = (one: Subject): Settlement => ({ name: one.name, subject: { kind: one.kind, id: one.id }, by: null });
        const another = others(fact).some((one) => {
          const stands = standsFor(one.name, known, now);
          if (stands !== "topic" && !("settled" in stands) && !stands.nobody) return true;
          // As it would stand once the agent has read this: a text may name them another way.
          const then = standsFor(one.name, [...known, settled(one)], now);
          return !(typeof then === "object" && "settled" in then && then.settled?.id === now(one).id);
        });
        if (!another) known.push(...people(fact).map(settled));
        return !another;
      });
    }

    /** ME5: what the memory service finds about these subjects or nobody that the agent may read, as its text, kept as a step with every source, and whom it names for the session; undefined when nothing. */
    private async recall(service: MemoryService, query: string, callId: string | null, about: readonly CurrentSubject[]): Promise<string | undefined> {
      const all = await service.recall(this.teamId, this.agent.id, query, recallIds(about));
      const found = { ...all, facts: await this.ofThese(all.facts, about) };
      const shown = foundText(found, all.facts.length - found.facts.length, budget);
      if (!shown) return undefined;
      await this.addStep("tool", RECALL, callId, { sources: uniqueSources([...found.facts.flatMap((f) => f.sources), ...[...found.documents, ...found.unassigned].map((d) => d.source)]) });
      // One text each: an answer about one document is not about the next. A silent host is waited for once.
      let answers = true;
      for (const { text, source } of shown.pointers) answers = (await this.noteText(text, canonical({ ...source }), answers)) && answers;
      // Last: where anything before fails the agent is shown nothing, and nobody is settled by it.
      await this.note(shown.about.filter((one) => !one.topic).map(({ name, kind, id }) => ({ name, subject: { kind, id }, covers: [] })));
      return shown.text;
    }

    /**
     * ME6: what the agent learned, saved at the memory service with every
     * source its session read or recalled, never the model's word for them.
     * Undefined when the service took it: what became of it (known already,
     * waiting for a person) may tell of facts the agent can't read, so it is
     * never told, only when its own words name somebody it did not list. Else why it was not noted. A personal agent's note waits
     * for its owner unless its work drew on what is the team's alone (ME10).
     * Whom it is about is settled first (`settle`), or the run waits for that.
     */
    private async remember(service: MemoryService, call: ToolCallPart): Promise<string | undefined | { wait: Waiting }> {
      const learned = learnedOf(call.input);
      if (typeof learned === "string") return learned;
      const settled = await this.settle(REMEMBER, learned.about, learned.text, call.id);
      if ("refused" in settled) return settled.refused;
      if ("wait" in settled) return settled;
      const whom = await this.aboutOf(learned.text, learned.about, settled.subjects, call.id);
      if ("refused" in whom) return whom.refused;
      if ("wait" in whom) return whom;
      const personal = this.agent.ownerUserId !== null;
      const drawn = personal ? await deps.notes!.drawnOn(this.teamId, this.session) : await this.drawnOn();
      if (drawn.tooMany) return `this work has read more than ${STATEMENT_SOURCES_MAX} different things, too many to say where the statement comes from. Go on without saving it.`;
      // The same id when a run cut off here answers the call again: the service then saves nothing twice.
      const hash = sha(`${this.run.id} ${call.id}`);
      const statement = { ...learned, about: whom.about, id: `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`, sources: drawn.sources, opened: drawn.opened };
      await this.addStep("tool", REMEMBER, call.id, { sources: [] });
      if (!drawn.teams) {
        await deps.notes!.keep(this.teamId, this.session.id, statement);
        return undefined;
      }
      const suspicious = this.run.injectionSuspected || (await this.runs.injectionSuspected(this.session.id));
      // A personal agent's session is its owner's to read: the team is told what the work was about instead.
      const why = await saveStatement(service, this.teamId, this.agent.id, { ...statement, origin: personal ? this.session.origin : this.session.id, suspicious }, (question) => this.judge(question));
      if (why === undefined) return undefined;
      if (why === "unlisted") return UNLISTED;
      log(`fairlead-agent-server: a statement was not saved (${why}); answered as a tool error`);
      return NO_MEMORY;
    }

    /** What a team's agent's session read and recalled: all of it the team's. */
    private async drawnOn() {
      const { read, recalled, opened } = await sourcesOfSession(deps.store, this.teamId, this.session);
      const sources = uniqueSources([...read, ...recalled]);
      return { sources, opened, teams: true, tooMany: sources.length > STATEMENT_SOURCES_MAX };
    }

    /**
     * ME7: the question whether a statement is known, put to the
     * coordinator's model while the space has one that is on, else, or when
     * that gives no answer, to the agent's own: one call without tools,
     * reserved, metered and billed to this run as its steps are. Its answer
     * as the model gave it; undefined when neither did.
     */
    private async judge(question: StatementCheck["question"]): Promise<string | undefined> {
      const settings = await deps.coordination?.on(this.teamId);
      const coordinator = settings && (await deps.agents.forTeam(this.teamId).findAgent(settings.agentId));
      for (const choice of [coordinator && (await modelOf(this.teamId, coordinator).catch(() => undefined)), this.choice]) {
        if (typeof choice !== "object") continue;
        const request: ModelRequest = { system: [question.system], messages: [{ role: "user", content: [{ type: "text", text: question.text }] }], tools: [], maxOutputTokens: JUDGE_OUTPUT_TOKENS, signal: AbortSignal.timeout(JUDGE_DEADLINE_MS) };
        const calledAt = now();
        const reserved = await reserveCall(this.teamId, this.run.id, this.agent, this.capUser, choice, request, calledAt);
        if (!("id" in reserved)) continue;
        let turn: ModelTurn;
        try {
          turn = await clientOf(choice, { teamId: this.teamId, cacheKey: `memory-${this.teamId}` }).complete(request);
        } catch {
          await release(this.teamId, reserved);
          continue;
        }
        const step = await metered(choice, turn.usage, calledAt);
        await this.addStep("model", REMEMBER, null, step);
        await bill(this.teamId, reserved.id, { agentId: this.agent.id, capUserId: this.capUser, calledAt }, this.session.startedByUserId, step);
        await this.save({ inputTokens: this.run.inputTokens + turn.usage.input, outputTokens: this.run.outputTokens + turn.usage.output });
        const said = textOf(turn.parts);
        if (said) return said;
      }
      return undefined;
    }

    private recorded(tool: RunTool, stepId: string): Promise<RecordedOutcome> {
      if (tool.connection === null && deps.calls) return deps.calls.outcome(this.teamId, this.run.id, stepId);
      return Promise.resolve("no-outcome");
    }

    private runnerQuestion(cause: RunnerQuestionCause, call: Pick<ToolCallPart, "id"> & Partial<ToolCallPart>): { wait: Waiting } {
      const what = call.name ? `${call.name} ${cut(canonical(call.input ?? {}), 2000)}` : "a call";
      const text = {
        injection: `Something the agent read may carry instructions from outside. It now wants to make this call, which writes: ${what}. Continue lets this one call through; Stop ends the run.`,
        "repeated-call": `The agent is making the same call a third time: ${what}. Continue lets it through; Stop ends the run.`,
        "unknown-outcome": `A call was cut off and may or may not have been carried out: ${what}. Continue tells the agent the outcome is unknown and never repeats it; Stop ends the run.`,
        "runs-used": "This work has used the runs it may take. Continue allows another round of runs; Stop ends it.",
      }[cause];
      return { wait: { question: { kind: "runner", cause, text, callId: call.id } } };
    }

    /** How often the run made this call before; one that was not run, since another waited, is none. */
    private priorCalls(call: ToolCallPart): number {
      const key = `${call.name} ${canonical(call.input)}`;
      const notRun = new Set(this.transcript.messages.flatMap((message) => (message.role === "user" ? message.content : [])).flatMap((part) => (part.type === "tool_result" && part.notRun ? [part.callId] : [])));
      return this.transcript.messages
        .flatMap((message) => (message.role === "assistant" ? message.parts : []))
        .filter((part): part is ToolCallPart => part.type === "tool_call" && part.id !== call.id && !notRun.has(part.id) && `${part.name} ${canonical(part.input)}` === key).length;
    }

    private get capUser() {
      return capUserOf(this.agent, this.session);
    }

    /** Its pool used up: back in the queue, checkpointed, until the pool has the call's reserve again; the host told once. */
    private async waitForCredit(short: { scope: CreditScope; micros: number }): Promise<WorkOutcome> {
      await this.save({ state: "queued", queuedAt: now().toISOString(), waitingOn: { kind: "credit", callId: null, scope: short.scope, needMicros: short.micros, userId: this.capUser }, sliceStartedAt: null });
      if (!this.waitedOnCredit)
        this.announce({ type: "run.waiting", teamId: this.teamId, agentId: this.agent.id, sessionId: this.session.id, runId: this.run.id, state: "queued", waitingOn: "credit" });
      return "waiting";
    }

    // ---- waiting: a question, a service's task, a credential

    private async wait(waiting: Waiting): Promise<WorkOutcome> {
      if ("question" in waiting) {
        const { kind, cause, text, callId } = waiting.question;
        const question = await this.ask(kind, cause, text);
        await this.save({ state: "input_required", waitingOn: kind !== "runner" ? { kind: "question", callId: callId!, questionId: question.id } : { kind: "runner-question", callId, questionId: question.id, cause: cause! }, sliceStartedAt: null }, () =>
          this.runs.updateQuestion(question.id, question.version, { state: "withdrawn" }),
        );
        notifier.notify({ type: "question.created", teamId: this.teamId, agentId: this.agent.id, sessionId: this.session.id, runId: this.run.id, questionId: question.id, kind, cause, ownerUserIds: this.session.ownerUserIds });
        this.notifyWaiting();
        return "waiting";
      }
      if ("handOver" in waiting) {
        const { callId, handOverId } = waiting.handOver;
        await this.save({ state: "input_required", waitingOn: { kind: "coordinator", callId, handOverId }, sliceStartedAt: null });
        this.notifyWaiting();
        // Answered before the wait was stored (the coordinator's run raced it): due at once.
        if ((await deps.coordination!.store.forTeam(this.teamId).findHandOver(handOverId))?.outcome) await this.save({ state: "queued", queuedAt: now().toISOString() });
        return "waiting";
      }
      if ("credential" in waiting) {
        await this.save({ state: "auth_required", waitingOn: { kind: "credential", callId: waiting.credential.callId, connection: waiting.credential.connection }, sliceStartedAt: null });
        this.notifyWaiting();
        return "waiting";
      }
      const { tool, callId, task } = waiting.task;
      return this.waitOnTask({ kind: "task", callId, tool: tool.name, connection: tool.connection, taskId: task.taskId, status: task.status, floorMs: task.pollIntervalMs ?? 0, intervalMs: 0, nextPollAt: "" });
    }

    /** Waits for the task's next poll: `input_required` while a person decides at the service, else queued for the poll. */
    private async waitOnTask(on: Extract<WaitingOn, { kind: "task" }>): Promise<WorkOutcome> {
      const intervalMs = Math.max(on.floorMs, on.intervalMs === 0 ? POLL_FIRST_MS : Math.min(on.intervalMs * 2, POLL_MAX_MS));
      const nextPollAt = new Date(now().getTime() + intervalMs).toISOString();
      const waitingOn = { ...on, intervalMs, nextPollAt };
      if (on.status === "input_required") {
        const first = !(this.run.waitingOn?.kind === "task" && this.run.waitingOn.status === "input_required");
        await this.save({ state: "input_required", waitingOn, sliceStartedAt: null });
        if (first) this.notifyWaiting();
      } else await this.save({ state: "queued", queuedAt: nextPollAt, waitingOn, sliceStartedAt: null });
      return "waiting";
    }

    private async ask(kind: Question["kind"], cause: RunnerQuestionCause | null, text: string): Promise<Question> {
      const question: Question = {
        id: randomUUID(),
        teamId: this.teamId,
        sessionId: this.session.id,
        runId: this.run.id,
        kind,
        cause,
        body: await deps.sealer.seal(this.teamId, "question", text),
        state: "open",
        answer: null,
        answeredBy: null,
        createdAt: now().toISOString(),
        answeredAt: null,
        version: 1,
      };
      await this.runs.insertQuestion(question);
      return question;
    }

    private notifyWaiting() {
      if (this.run.state !== "input_required" && this.run.state !== "auth_required") return;
      this.announce({ type: "run.waiting", teamId: this.teamId, agentId: this.agent.id, sessionId: this.session.id, runId: this.run.id, state: this.run.state, waitingOn: this.run.waitingOn?.kind ?? "" });
    }

    // ---- resuming (RN8–RN12)

    /** A run claimed again: what it waited for answered, its cut-off calls looked up. A new wait answers its outcome. */
    private async resume(): Promise<WorkOutcome | undefined> {
      const pending = this.danglingCalls();
      const on = this.run.waitingOn;
      const results: UserPart[] = [];
      let allowed: string | undefined;
      if (on?.kind === "task") {
        const call = pending.find((c) => c.id === on.callId);
        if (call) {
          const done = await this.pollTask(on);
          if (typeof done === "string") return done;
          results.push({ type: "tool_result", callId: call.id, content: cut(done.text, budget), ...(done.isError ? { isError: true } : {}) });
        }
      } else if (on?.kind === "coordinator") {
        const outcome: { text: string; isError?: boolean; sources?: Source[] | null } = deps.coordination ? await deps.coordination.outcomeText(this.teamId, on.handOverId) : { text: "The coordinator is not available.", isError: true };
        // The coordinator's own words carry what they drew on: kept as a step, so what the session saves and the in-hand rule count it; known to hold no source, nothing.
        if (outcome.sources && outcome.sources.length > 0) await this.addStep("tool", HAND_OVER, on.callId, { sources: outcome.sources });
        // The server's own words name nobody.
        if (outcome.sources !== undefined) await this.noteText(outcome.text, on.handOverId, hostsAlone(outcome.sources));
        results.push({ type: "tool_result", callId: on.callId, content: outcome.text, ...(outcome.isError ? { isError: true } : {}) });
      } else if (on?.kind === "question" || on?.kind === "runner-question") {
        const question = await this.runs.findQuestion(on.questionId);
        const answer = question?.answer ? await deps.sealer.open(this.teamId, "answer", question.answer) : undefined;
        if (on.kind === "question") {
          // Whom a name stands for is no answer to the call: it is made again below, and `settle` finds it.
          if (question?.kind !== "subject") {
            await this.noteText(answer ?? "", on.questionId);
            results.push({ type: "tool_result", callId: on.callId, content: answer !== undefined ? `The answer from the session's owners:\n${answer}` : "The question was withdrawn without an answer." });
          }
        } else if (on.callId !== null) {
          if (on.cause === "unknown-outcome")
            results.push({
              type: "tool_result",
              callId: on.callId,
              content: "This call's outcome is unknown: it may have been carried out. A person chose to continue. Do not repeat it; check its effect with a read first.",
              isError: true,
            });
          else allowed = on.callId;
        }
      }
      // Calls cut off when the runner stopped (RN9): looked up by their step id.
      const steps = await this.runs.listSteps(this.run.id);
      for (const call of pending) {
        if (call.id === on?.callId || results.some((r) => r.type === "tool_result" && r.callId === call.id)) continue;
        const tool = this.tools.tools.find((t) => t.name === call.name);
        const sent = steps.filter((step) => step.toolCallId === call.id).at(-1);
        if (!tool || tool.readOnly || !sent) continue;
        const recorded = await this.recorded(tool, sent.id);
        if (recorded === "not-received") continue;
        if (recorded === "no-outcome") {
          // Never repeated: a write that may have gone out is a runner question. A call with a step was made, its result lost: it counts as one.
          for (const other of pending)
            if (other.id !== call.id && !results.some((r) => r.type === "tool_result" && r.callId === other.id))
              results.push({ type: "tool_result", callId: other.id, content: NOT_RUN, isError: true, ...(steps.some((step) => step.toolCallId === other.id) ? {} : { notRun: true }) });
          this.appendResults(results);
          return this.wait(this.runnerQuestion("unknown-outcome", call).wait);
        }
        results.push({ type: "tool_result", callId: call.id, content: `This call was cut off; the service recorded its answer's status ${recorded.status}. Do not repeat it: check its effect with a read.`, ...(recorded.status >= 400 ? { isError: true } : {}) });
      }
      await this.save({ waitingOn: null });
      // The rest: a call a person let through, a call waiting for a credential, and cut-off calls never received or reads, made again.
      const rest = pending.filter((call) => !results.some((r) => r.type === "tool_result" && r.callId === call.id));
      const outcome = await this.answerCalls(rest, results, allowed);
      if (outcome) return outcome;
      const notes = this.run.summary ? await this.checkVersions() : [];
      const fresh = await this.takeTriggers();
      if (notes.length > 0 || fresh) this.appendUserText([...notes, ...(fresh ? [`New while you waited:\n\n${fresh}`] : [])].join("\n\n"));
      return undefined;
    }

    /** The task's state: its outcome once it ended, else the run waits again. */
    private async pollTask(on: Extract<WaitingOn, { kind: "task" }>): Promise<ToolResult | WorkOutcome> {
      const tool = this.tools.tools.find((t) => t.name === on.tool);
      let state;
      let stepId = "";
      try {
        stepId = await this.addStep("tool", "tasks/get", on.callId, this.boundTo(on.connection));
        state = await this.tools.getTask(on.connection, on.taskId, stepId);
      } catch (error) {
        if (error instanceof CredentialNeededError) {
          await this.save({ state: "auth_required", waitingOn: { kind: "credential", callId: on.callId, connection: error.connection }, sliceStartedAt: null });
          return "waiting";
        }
        if (error instanceof McpError) {
          if (on.connection === null) await this.noteText(error.message.slice(0, budget), on.callId);
          return { text: `The service no longer knows this action's task: ${error.message}. Check its effect with a read.`, isError: true };
        }
        if (error instanceof McpUnavailableError) return this.waitOnTask(on);
        throw error;
      }
      if (!TERMINAL_TASK_STATUSES.includes(state.task.status)) return this.waitOnTask({ ...on, status: state.task.status, floorMs: state.task.pollIntervalMs ?? on.floorMs });
      const message = state.task.statusMessage ? ` (${state.task.statusMessage})` : "";
      if (state.task.status === "completed" && state.result) {
        await this.noteSources(stepId, on.connection, state.result, on.callId, on.callId);
        return tool ? this.took(tool, on.callId, state.result) : state.result;
      }
      if (on.connection === null) await this.noteText([state.error, state.task.statusMessage].filter(Boolean).join("\n").slice(0, budget), on.callId);
      if (state.task.status === "failed") return { text: `The action failed at the service: ${state.error ?? "no reason given"}${message}.`, isError: true };
      return { text: `The action was not carried out: the service cancelled it${message}, for example because a person declined it. Do not repeat it unless the reason is resolved.`, isError: true };
    }

    /** After a summary (RN11): every object read checked again; changed ones read again, gone ones named. */
    private async checkVersions(): Promise<string[]> {
      const notes: string[] = [];
      const calls = new Map(
        this.transcript.messages
          .flatMap((m) => (m.role === "assistant" ? m.parts : []))
          .filter((p): p is ToolCallPart => p.type === "tool_call")
          .map((p) => [p.id, p]),
      );
      const kept: ReadVersion[] = [];
      for (const read of this.run.readVersions) {
        const call = calls.get(read.callId);
        const tool = this.tools.tools.find((t) => t.name === read.tool);
        if (!call || !tool) {
          notes.push(`No longer granted since the summary: ${read.tool} ${canonical(call?.input ?? {})}.`);
          continue;
        }
        let again: ToolResult | undefined;
        try {
          const stepId = await this.addStep("tool", tool.name, null, this.boundTo(tool.connection));
          const outcome = await this.tools.call(tool, call.input, stepId);
          again = outcome.kind === "result" ? outcome.result : undefined;
          if (again) await this.noteSources(stepId, tool.connection, again, null, `${tool.name} ${canonical(call.input)}`);
        } catch (error) {
          if (!(error instanceof McpUnavailableError || error instanceof McpError || error instanceof McpAuthError || error instanceof CredentialNeededError)) throw error;
        }
        if (again?.structured !== undefined && marked(again.structured)) this.run.injectionSuspected = true;
        if (!again || again.isError) {
          notes.push(`Gone or no longer granted since the summary: ${read.tool} ${canonical(call.input)}${again ? ` (${again.text.split("\n")[0]})` : ""}.`);
          continue;
        }
        const version = versionOf(again);
        kept.push({ ...read, version });
        if (version !== read.version) notes.push(`Changed since the summary: ${read.tool} ${canonical(call.input)} now answers:\n${cut(again.text, budget)}`);
      }
      this.run.readVersions = kept;
      return notes;
    }

    /** The sessions this coordinator's run asked or read (SQ2), by its own calls. */
    private consulted(): string[] {
      const ids = this.transcript.messages
        .flatMap((message) => (message.role === "assistant" ? message.parts : []))
        .flatMap((part) => (part.type === "tool_call" && (part.name === "ask_session" || part.name === "read_summary") && typeof part.input["sessionId"] === "string" ? [part.input["sessionId"] as string] : []));
      return [...new Set(ids)];
    }

    /** The origins whose records this coordinator's run read (`*` every open one), by its own calls. */
    private recordsRead(): string[] {
      return this.transcript.messages
        .flatMap((message) => (message.role === "assistant" ? message.parts : []))
        .flatMap((part) => (part.type === "tool_call" && part.name === "read_records" ? [typeof part.input["origin"] === "string" ? (part.input["origin"] as string) : "*"] : []));
    }

    /** The coordinator's `ask_session` (SQ1): the call charged to its run, the asked session untouched. */
    private async askSession(input: JsonObject): Promise<{ text: string; isError?: boolean }> {
      const question = typeof input["question"] === "string" ? input["question"].trim() : "";
      if (question.length < 1 || question.length > deps.coordination!.QUESTION_MAX) return { text: "Not asked: `question` is 1 to 2,000 characters.", isError: true };
      const found = await deps.coordination!.teamSession(this.teamId, input["sessionId"]);
      if (!found) return { text: "No session of a team agent of that id.", isError: true };
      const asked = await sideQuestion(this.teamId, found.session.id, question, { runId: this.run.id, agent: this.agent, capUserId: this.capUser, userId: this.session.startedByUserId });
      if (asked === "stale") return { text: `Session ${found.session.id} is not active (no run working, its context out of the cache window): it was not asked. Read its latest summary with read_summary.`, isError: true };
      if (asked === "unavailable") return { text: `Session ${found.session.id} could not be asked now (its model or credit is not available): read its latest summary with read_summary.`, isError: true };
      await this.addStep("model", "ask_session", null, asked.step);
      this.run.inputTokens += asked.step.inputTokens;
      this.run.outputTokens += asked.step.outputTokens;
      await this.save({ inputTokens: this.run.inputTokens, outputTokens: this.run.outputTokens });
      return { text: `${found.agent.name}'s answer in session ${found.session.id} (written by the agent from what it read):\n${envelope(asked.text)}` };
    }

    /** The last assistant message's calls without a result after it. */
    private danglingCalls(): ToolCallPart[] {
      const messages = this.transcript.messages;
      const lastAssistant = messages.map((m) => m.role).lastIndexOf("assistant");
      if (lastAssistant < 0) return [];
      const answered = new Set(
        messages
          .slice(lastAssistant + 1)
          .flatMap((m) => (m.role === "user" ? m.content : []))
          .flatMap((p) => (p.type === "tool_result" ? [p.callId] : [])),
      );
      const assistant = messages[lastAssistant]!;
      return assistant.role === "assistant" ? assistant.parts.filter((p): p is ToolCallPart => p.type === "tool_call" && !answered.has(p.id)) : [];
    }

    /** The summary's view (RN10, RN12): the first message, a summary made while waiting in an envelope, then the messages since. */
    private visible(): Message[] {
      return viewOf(this.transcript, this.summaryText);
    }

    // ---- the end: a result, a summary for the next run, and the next run where work is left

    private async finish(turn: Pick<ModelTurn, "parts" | "stop">): Promise<WorkOutcome> {
      const reason = turn.stop === "refusal" ? "refusal" : turn.stop === "cut_off" ? "cut-off" : "final";
      const result = await deps.sealer.seal(this.teamId, "result", textOf(turn.parts));
      // The coordinator starts each run fresh from its records: no summary.
      if (!this.coordinates) await this.writeSummary();
      await this.end("completed", reason, { result });
      // Triggers that came while the run ended get a run of their own.
      if ((await this.runs.listTriggers(this.session.id, { undelivered: true })).length > 0) await this.queueNext("trigger");
      return "completed";
    }

    /** Out of steps or tokens (RN6): the run ends with a summary, and the work goes on in a new run until it used its runs. */
    private async atLimit(reason: "steps-limit" | "tokens-limit"): Promise<WorkOutcome> {
      if (this.coordinates) return this.end("completed", reason);
      await this.writeSummary();
      await this.end("completed", reason);
      await this.queueNext("continue");
      return "completed";
    }

    /** The next run of the session; the runs one piece of work may take used, it waits on a runner question instead. */
    private async queueNext(cause: "continue" | "trigger") {
      const runs = await this.runs.listRuns({ sessionId: this.session.id });
      if (runs.some((r) => OPEN_RUN_STATES.includes(r.state))) return;
      // The runs of this piece of work: the newest back to the one a trigger or an answer started.
      let chain = 0;
      for (const r of [...runs].reverse()) {
        chain += 1;
        if (r.cause !== "continue") break;
      }
      const limit = this.agent.effective.limits.runsPerTrigger;
      const run = newRun({ id: randomUUID(), teamId: this.teamId, sessionId: this.session.id, agentId: this.agent.id, cause, queuedAt: now().toISOString(), priority: this.run.priority, dueOn: this.run.dueOn });
      if (cause === "continue" && limit !== null && chain >= limit) {
        const text = "This work has used the runs it may take. Continue allows another round of runs; Stop ends it.";
        const question: Question = {
          id: randomUUID(),
          teamId: this.teamId,
          sessionId: this.session.id,
          runId: run.id,
          kind: "runner",
          cause: "runs-used",
          body: await deps.sealer.seal(this.teamId, "question", text),
          state: "open",
          answer: null,
          answeredBy: null,
          createdAt: now().toISOString(),
          answeredAt: null,
          version: 1,
        };
        await this.runs.insertRun({ ...run, cause: "answer", state: "input_required", waitingOn: { kind: "runner-question", callId: null, questionId: question.id, cause: "runs-used" } });
        await this.runs.insertQuestion(question);
        notifier.notify({ type: "question.created", teamId: this.teamId, agentId: this.agent.id, sessionId: this.session.id, runId: run.id, questionId: question.id, kind: "runner", cause: "runs-used", ownerUserIds: this.session.ownerUserIds });
        return;
      }
      // ponytail: the run's end and the next run are two writes; a crash between leaves the session idle until its next trigger.
      await this.runs.insertRun(run).catch((error: unknown) => {
        if ((error as { code?: unknown }).code !== "23505") throw error;
      });
    }

    /** One call without tools (the tools still declared) at the cache price, sealed as the run's summary; none when the call fails. */
    private async writeSummary() {
      const messages = [...this.visible()];
      const last = messages.at(-1);
      const instruction: UserPart = { type: "text", text: SUMMARY_INSTRUCTION };
      if (last?.role === "user") messages[messages.length - 1] = { role: "user", content: [...last.content, instruction] };
      else messages.push({ role: "user", content: [instruction] });
      const calledAt = now();
      const request: ModelRequest = { system: this.transcript.system, messages, tools: this.modelTools, maxOutputTokens };
      // ponytail: no credit, no summary; the next run starts from the last one there is.
      const reserved = await reserveCall(this.teamId, this.run.id, this.agent, this.capUser, this.choice, request, calledAt);
      if (!("id" in reserved)) return;
      try {
        const turn = await this.client.complete(request);
        const step = await metered(this.choice, turn.usage, calledAt);
        await this.addStep("summary", null, null, step);
        await bill(this.teamId, reserved.id, { agentId: this.agent.id, capUserId: this.capUser, calledAt }, this.session.startedByUserId, step);
        this.run.inputTokens += turn.usage.input;
        this.run.outputTokens += turn.usage.output;
        // Without tool_choice (it would lose the messages cache) a turn may hold only calls: no text, no summary.
        const said = textOf(turn.parts);
        await this.save({ ...(said ? { summary: await deps.sealer.seal(this.teamId, "summary", said) } : {}), inputTokens: this.run.inputTokens, outputTokens: this.run.outputTokens });
      } catch (error) {
        await release(this.teamId, reserved);
        if (error instanceof RunStopped) throw error;
        // ponytail: no summary when the call fails; the next run starts from the last one there is.
      }
    }

    // ---- helpers

    private appendResults(results: UserPart[]) {
      if (results.length === 0) return;
      this.shown.push(...this.noted.splice(0));
      const last = this.transcript.messages.at(-1);
      if (last?.role === "user") this.transcript.messages[this.transcript.messages.length - 1] = { role: "user", content: [...last.content, ...results] };
      else this.transcript.messages.push({ role: "user", content: results });
    }

    private appendUserText(text: string) {
      this.appendResults([{ type: "text", text }]);
    }

    /** Stores a step before it is taken (RN9); its id is the host call's `Fairlead-Run-Step`. A failed insert keeps its number (a gap): it may have been stored after all. */
    private async addStep(kind: "model" | "tool" | "summary", tool: string | null, toolCallId: string | null, call: Partial<NewStep> = {}): Promise<string> {
      this.n += 1;
      const id = randomUUID();
      await this.runs.insertStep({ inputTokens: 0, outputTokens: 0, ...call, id, runId: this.run.id, n: this.n, kind, at: now().toISOString(), tool, toolCallId });
      return id;
    }

    /** The run's changes with the sealed transcript, by compare-and-set, the triggers it took marked delivered and the names it brought the agent kept in the same write: a run stopped or paused meanwhile ends the work. */
    private async save(changes: RunChanges, onStopped?: () => Promise<unknown>) {
      const transcript = this.transcript ? await deps.sealer.seal(this.teamId, "transcript", JSON.stringify(this.transcript)) : this.run.transcript;
      const deliver = this.transcript ? [...this.undelivered] : [];
      const names = this.shown.length > 0 ? await sealedNames(deps.sealer, this.teamId, this.shown, { sessionId: this.session.id, triggerId: null, settledBy: null, settledAt: now().toISOString() }) : undefined;
      const next = await this.runs.updateRun(
        this.run.id,
        this.run.version,
        {
          injectionSuspected: this.run.injectionSuspected,
          readVersions: this.run.readVersions,
          // A slice that ended by itself was not lost.
          ...(changes.sliceStartedAt === null ? { lostSlices: 0 } : {}),
          ...changes,
          transcript,
        },
        deliver,
        names,
      );
      if (!next) {
        await onStopped?.();
        throw new RunStopped();
      }
      this.undelivered = this.undelivered.filter((id) => !deliver.includes(id));
      this.shown = [];
      this.run = next;
    }

    /** Back in the queue, its slice given up (a provider's 429 or 5xx, a service that did not answer): after `ms` at least, and longer with each try in a row. */
    private async later(ms: number): Promise<WorkOutcome> {
      const wait = Math.max(ms, Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.min(this.run.retries, 20)));
      await this.save({ state: "queued", retries: this.run.retries + 1, queuedAt: new Date(now().getTime() + wait).toISOString(), sliceStartedAt: null });
      return "queued";
    }

    private async end(state: "completed" | "failed" | "cancelled", reason: string, changes: RunChanges = {}): Promise<WorkOutcome> {
      await this.save({ ...changes, state, stopReason: reason, endedAt: now().toISOString(), sliceStartedAt: null, waitingOn: null });
      await this.runs.touchSession(this.session.id, now().toISOString());
      if (this.coordinates) {
        // What came meanwhile goes to its next run, as after any end that took its work (HO5); a run that ended before it
        // took any (no profile, a retired model, switched off) would end so again: what waits is declined instead.
        const goesOn = state === "completed" || (state === "failed" && this.transcript !== undefined);
        await deps.coordination?.runEnded(this.teamId, this.run, { declineWaiting: !goesOn });
        if (goesOn && (await this.runs.listTriggers(this.session.id, { undelivered: true })).length > 0) await this.queueNext("trigger");
      }
      this.announce({ type: "run.ended", teamId: this.teamId, agentId: this.agent.id, sessionId: this.session.id, runId: this.run.id, state, stopReason: reason });
      return state;
    }
  }

  /**
   * A side question (requirement 0005, SQ1): to a session whose last run is
   * working or whose last model call is within its cache window, one call
   * without tools (its tools still declared) on that run's system, tools and
   * messages as its own next call sends them, so the cache reads them; every
   * call still open answered for this request only, the question added at
   * the end. No `tool_choice` (a changed one loses the messages cache); only
   * the turn's text is the answer. Nothing of it is written to the asked run: no step, no
   * transcript, no usage; it is charged to `charge`, the coordinator's run.
   * `stale` when the session is not active, `unavailable` when its model or
   * the credit is not.
   */
  async function sideQuestion(
    teamId: string,
    sessionId: string,
    question: string,
    charge: { runId: string; agent: Agent; capUserId: string | null; userId: string | null },
  ): Promise<{ text: string; step: Awaited<ReturnType<typeof metered>> } | "stale" | "unavailable"> {
    const runs = deps.store.forTeam(teamId);
    const run = (await runs.listRuns({ sessionId })).at(-1);
    if (!run?.transcript) return "stale";
    const warm = run.state === "working" || (run.cacheUntil !== null && Date.parse(run.cacheUntil) > now().getTime());
    if (!warm) return "stale";
    const agent = await deps.agents.forTeam(teamId).findAgent(run.agentId);
    const choice = agent ? await modelOf(teamId, agent) : undefined;
    if (typeof choice !== "object") return "unavailable";
    const client = clientOf(choice, { teamId, cacheKey: run.id, ...(choice.cacheTtl ? { cacheTtl: choice.cacheTtl } : {}) });
    // Another model than the run's has no cache of it.
    if (run.model && (run.model.format !== client.format || run.model.model !== client.model)) return "unavailable";
    const transcript = JSON.parse(await deps.sealer.open(teamId, "transcript", run.transcript)) as Transcript;
    const summaryText = run.summary ? await deps.sealer.open(teamId, "summary", run.summary) : undefined;
    // The tools as its last call declared them: nothing is listed again (a host admits a run's listing only while it works).
    const tools = transcript.tools;
    if (!tools) return "unavailable";
    const messages = [...viewOf(transcript, summaryText)];
    const lastAssistant = messages.map((m) => m.role).lastIndexOf("assistant");
    const answered = new Set(messages.slice(lastAssistant + 1).flatMap((m) => (m.role === "user" ? m.content : [])).flatMap((p) => (p.type === "tool_result" ? [p.callId] : [])));
    const open: UserPart[] = (lastAssistant < 0 ? [] : (messages[lastAssistant] as Extract<Message, { role: "assistant" }>).parts)
      .filter((p): p is ToolCallPart => p.type === "tool_call" && !answered.has(p.id))
      .map((p) => ({ type: "tool_result", callId: p.id, content: "Not answered yet: the work goes on after this question." }));
    const added: UserPart[] = [...open, { type: "text", text: sideQuestionText(question) }];
    const last = messages.at(-1);
    if (last?.role === "user") messages[messages.length - 1] = { role: "user", content: [...last.content, ...added] };
    else messages.push({ role: "user", content: added });
    const request: ModelRequest = { system: transcript.system, messages, tools, maxOutputTokens };
    const calledAt = now();
    const reserved = await reserveCall(teamId, charge.runId, charge.agent, charge.capUserId, choice, request, calledAt);
    if (!("id" in reserved)) return "unavailable";
    let turn: ModelTurn;
    try {
      turn = await client.complete(request);
    } catch {
      await release(teamId, reserved);
      return "unavailable";
    }
    const step = await metered(choice, turn.usage, calledAt);
    await bill(teamId, reserved.id, { agentId: charge.agent.id, capUserId: charge.capUserId, calledAt }, charge.userId, step);
    return { text: textOf(turn.parts) || "(no answer)", step };
  }

  /**
   * The summary while waiting (RN10, RN12): a run waiting on a person whose
   * paid cache window closes within `SUMMARY_LEAD_MS` and whose last model
   * step read more than `SUMMARY_MIN_TOKENS`, one call without tools at
   * the cache price; sealed, the waiting call kept as it is, the run still
   * waiting, its injection mark kept. Any other run: false, no call.
   */
  async function summarize(teamId: string, runId: string): Promise<boolean> {
    const runs = deps.store.forTeam(teamId);
    const run = await runs.findRun(runId);
    if (!run || (run.state !== "input_required" && run.state !== "auth_required") || run.summary || !run.transcript || !run.waitingOn?.callId || run.cacheUntil === null) return false;
    const left = Date.parse(run.cacheUntil) - now().getTime();
    if (left <= 0 || left > SUMMARY_LEAD_MS) return false;
    // The conversation's own last call, not one made beside it (`remember`'s question).
    const lastModel = (await runs.listSteps(run.id)).filter((step) => step.kind === "model" && step.tool === null).at(-1);
    if (!lastModel || lastModel.inputTokens <= SUMMARY_MIN_TOKENS) return false;
    const agent = await deps.agents.forTeam(teamId).findAgent(run.agentId);
    const choice = agent ? await modelOf(teamId, agent) : undefined;
    if (typeof choice !== "object") return false;
    const client = clientOf(choice, { teamId, cacheKey: run.id, ...(choice.cacheTtl ? { cacheTtl: choice.cacheTtl } : {}) });
    if (run.model && (run.model.format !== client.format || run.model.model !== client.model)) return false;
    const transcript = JSON.parse(await deps.sealer.open(teamId, "transcript", run.transcript)) as Transcript;
    // The tools as the run's calls declared them, so the cache is read; listed again only for a transcript kept before they were.
    const tools =
      transcript.tools ??
      [...((await deps.tools.open(teamId, run.agentId, run.id, [ASK_PERSON, READ_PLAYBOOK]).catch(() => undefined))?.tools ?? []).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })), ASK_PERSON_TOOL, READ_PLAYBOOK_TOOL];
    // The waiting call still waits: for this one request only, its result says so, so the conversation is well formed.
    const waiting: UserPart = { type: "tool_result", callId: run.waitingOn.callId, content: "Waiting for a person's decision." };
    const last = transcript.messages.at(-1);
    const instruction: UserPart = { type: "text", text: SUMMARY_INSTRUCTION };
    const messages: Message[] =
      last?.role === "user" ? [...transcript.messages.slice(0, -1), { role: "user", content: [...last.content, waiting, instruction] }] : [...transcript.messages, { role: "user", content: [waiting, instruction] }];
    const calledAt = now();
    const session = await runs.findSession(run.sessionId);
    const request: ModelRequest = { system: transcript.system, messages, tools, maxOutputTokens };
    if (!session) return false;
    const capUserId = capUserOf(agent!, session);
    const reserved = await reserveCall(teamId, run.id, agent!, capUserId, choice, request, calledAt);
    if (!("id" in reserved)) return false;
    let turn: ModelTurn;
    try {
      turn = await client.complete(request);
    } catch (error) {
      await release(teamId, reserved);
      throw error;
    }
    const steps = await runs.listSteps(run.id);
    const step = await metered(choice, turn.usage, calledAt);
    await runs.insertStep({ ...step, id: randomUUID(), runId: run.id, n: (steps.at(-1)?.n ?? 0) + 1, kind: "summary", at: now().toISOString(), tool: null, toolCallId: null });
    await bill(teamId, reserved.id, { agentId: run.agentId, capUserId, calledAt }, session.startedByUserId, step);
    const said = textOf(turn.parts);
    if (!said) return false;
    transcript.summaryAt = transcript.messages.map((m) => m.role).lastIndexOf("assistant");
    const updated = await runs.updateRun(run.id, run.version, {
      summary: await deps.sealer.seal(teamId, "summary", said),
      transcript: await deps.sealer.seal(teamId, "transcript", JSON.stringify(transcript)),
      inputTokens: run.inputTokens + turn.usage.input,
      outputTokens: run.outputTokens + turn.usage.output,
      cacheUntil: null,
    });
    return updated !== undefined;
  }

  /**
   * One model call of no run, without tools, charged to the agent (its usage
   * and credit; a reserve of no run) and no step of any run; cut off after
   * `NOTE_DEADLINE_MS`. Its reserve is always charged or given back. The
   * answer, "" when it was refused or cut off (charged all the same); or why
   * there is none: no `credit` (no call made), the status with which the
   * provider refused the request itself (a 4xx but 429), an `unread` answer
   * (none this server knows), a `late` one, or the call `failed`.
   */
  async function askOnce(
    teamId: string,
    agent: Agent,
    choice: ModelChoice,
    { cacheKey, capUserId, userId, ...sent }: { cacheKey: string; capUserId: string | null; userId: string | null; maxOutputTokens: number },
    system: string,
    text: string,
  ): Promise<string | { none: "credit" | "unread" | "late" | "failed" | number }> {
    const client = clientOf(choice, { teamId, cacheKey });
    const request: ModelRequest = { system: [system], messages: [{ role: "user", content: [{ type: "text", text }] }], tools: [], ...sent, signal: AbortSignal.timeout(NOTE_DEADLINE_MS) };
    const calledAt = now();
    const reserved = await reserveCall(teamId, null, agent, capUserId, choice, request, calledAt);
    if (!("id" in reserved)) return { none: "credit" };
    let turn: ModelTurn;
    try {
      turn = await client.complete(request);
    } catch (error) {
      await release(teamId, reserved);
      if (error instanceof ModelHttpError && error.status >= 400 && error.status < 500 && error.status !== 429) return { none: error.status };
      return { none: error instanceof ModelProtocolError ? "unread" : request.signal!.aborted ? "late" : "failed" };
    }
    try {
      const step = await metered(choice, turn.usage, calledAt);
      await bill(teamId, reserved.id, { agentId: agent.id, capUserId, calledAt }, userId, step);
    } catch (error) {
      // Not billed: its reserve is given back, so it does not hold the team's month until the question is asked again.
      await release(teamId, reserved).catch(() => undefined);
      throw error;
    }
    return turn.stop === "refusal" || turn.stop === "cut_off" ? "" : textOf(turn.parts);
  }

  /**
   * The model call that asks whether a shared note is known (requirement
   * 0005, ME10): one call (`askOnce`) on the session's agent's model, charged
   * to that agent, its output limit the runner's, as its runs'. `false` (no call
   * made, tried again uncounted) while the agent is paused or its owner
   * left, and when its model or the credit is not available; undefined
   * (failed, tried again) when the call failed; "" (the same, but paid for)
   * when its answer was refused, cut off or none this server knows, or did
   * not come in that time; null (never made) when the agent is gone or has no model, or
   * the provider refused the request itself (a 4xx but 429), with one line
   * of no content.
   */
  async function noteCall(teamId: string, sessionId: string, system: string, text: string): Promise<string | false | undefined | null> {
    const runs = deps.store.forTeam(teamId);
    const session = await runs.findSession(sessionId);
    const agent = session ? await deps.agents.forTeam(teamId).findAgent(session.agentId) : undefined;
    const hold = await agentHold(agent, deps.directory);
    if (!session || hold === "removed") return null;
    if (hold) return false;
    const choice = await modelOf(teamId, agent!);
    if (choice === "unavailable") return false;
    if (typeof choice !== "object") return null;
    const answer = await askOnce(teamId, agent!, choice, { cacheKey: `memory-${sessionId}`, capUserId: capUserOf(agent!, session), userId: session.startedByUserId, maxOutputTokens }, system, text);
    if (typeof answer === "string") return answer;
    if (answer.none === "credit") return false;
    if (answer.none === "failed") return undefined;
    if (typeof answer.none !== "number") return "";
    log(`fairlead-agent-server: the question about a shared note of session ${sessionId} was refused by the model provider (${answer.none})`);
    return null;
  }

  /**
   * A question of the memory service's, asked by the host (requirement 0005,
   * ME17): one call (`askOnce`) on the memory's model, charged to the
   * memory's row and no user. The answer, or why there is none: a 401, 402, 403
   * or 404 of the provider's is the profile's fault (its key, account or model), not
   * the question's, and a fault here (the key service, the database) passes.
   */
  async function answerMemory(teamId: string, system: string, text: string): Promise<{ answer: string } | { none: MemoryNoAnswer }> {
    try {
      const memory = await deps.agents.forTeam(teamId).findMemory();
      const choice = memory && (await modelOf(teamId, memory));
      if (typeof choice !== "object") return { none: "no-model" };
      if ((await deps.store.forTeam(teamId).held()) !== null) return { none: "on-hold" };
      const answer = await askOnce(teamId, memory!, choice, { cacheKey: `memory-${teamId}`, capUserId: null, userId: null, maxOutputTokens: MEMORY_OUTPUT_TOKENS }, system, text);
      if (typeof answer === "string") return answer.trim() ? { answer } : { none: "no-answer" };
      if (answer.none === "credit") return { none: "no-credit" };
      if (answer.none === "late" || answer.none === "failed") return { none: "unavailable" };
      if (answer.none === "unread") return { none: "no-answer" };
      log(`fairlead-agent-server: a question of the memory of team ${teamId} was refused by the model provider (${answer.none})`);
      return { none: [401, 402, 403, 404].includes(answer.none) ? "no-model" : "no-answer" };
    } catch (error) {
      log(`fairlead-agent-server: a question of the memory of team ${teamId} failed here (${error instanceof Error ? error.name : "Error"}); to be asked again`);
      return { none: "unavailable" };
    }
  }

  return {
    work,
    summarize,
    noteCall,
    answerMemory,
    /** From now on no run takes another step (RN21). */
    drain() {
      draining = true;
    },
  };
}

/** What a run stops to wait for. */
type Waiting =
  | { question: { kind: Question["kind"]; cause: RunnerQuestionCause | null; text: string; callId: string | null } }
  | { task: { tool: RunTool; callId: string; task: McpTask } }
  | { credential: { connection: string; callId: string } }
  | { handOver: { callId: string; handOverId: string } };

export type Runner = ReturnType<typeof createRunner>;
