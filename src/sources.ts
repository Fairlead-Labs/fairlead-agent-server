import type { ConnectionStore } from "./connections.js";
import type { RunStore, Session, Step, Trigger } from "./store.js";

/**
 * Where what an agent knows comes from (requirement 0005, *How the memory is
 * built*): the host's objects as the host's answers and triggers named them
 * (`{ feature, kind, id }`, asked of the host's source check), and for a
 * source without a check (a team connection, a host answer or trigger that
 * named none) the agent whose session read it (`{ connection, agent }`, a
 * team connection named by its id): only that agent may use it, at a team
 * connection only while it still holds an active credential there, so a
 * connection deleted and made again under its name revives nothing. A
 * person's message is no source. What an agent saves carries them (ME6), and
 * they decide whether a hand-over's answer reaches another agent (SQ2).
 */

/** The agents' own tools of the memory (`src/memory-service.ts`), offered only with a memory service. */
export const RECALL = "recall" as const;
export const REMEMBER = "remember" as const;

/** An object the host named in an answer (`_meta["fairlead/sources"]`), checked at the host. */
export interface HostSource {
  feature: string;
  kind: string;
  id: string;
}
/** A source without a check: readable only by the agent that read it (at a team connection, while it holds a credential there). */
export interface BoundSource {
  /** `@host` (an answer that named no sources), `@trigger` (a trigger that named none), or a team connection's id. */
  connection: string;
  agent: string;
}
/** The server's own bindings: no team connection's id (a UUID) starts with `@`, so none is taken for one. Readable by their agent alone, no credential asked. */
export const HOST_BOUND = "@host";
export const TRIGGER_BOUND = "@trigger";
const AGENT_ONLY = new Set([HOST_BOUND, TRIGGER_BOUND]);
export const isAgentOnly = (source: BoundSource) => AGENT_ONLY.has(source.connection);

/** The team connections the agent holds an active credential at, by id (what a binding names). */
export async function heldConnections(connections: ConnectionStore, teamId: string, agentId: string): Promise<Set<string>> {
  const team = connections.forTeam(teamId);
  const ids = new Set((await team.listConnections()).map((c) => c.id));
  return new Set((await team.listCredentials(agentId)).filter((c) => c.state === "active" && ids.has(c.connectionId)).map((c) => c.connectionId));
}

/**
 * What a trigger contributes to its session's sources: a list as given,
 * whoever sent it (a host's on `POST /triggers`, a hand-over's), an empty
 * one known to hold no source (an approval's decision, a hand-over from
 * nothing); none given, it is bound to the agent as `@trigger`.
 */
export function triggerSources(trigger: Pick<Trigger, "sender" | "sources">, agentId: string): Source[] {
  // A choice that may change, kept to this one branch: what a person tells a team's agent is the team's, so a person's message is no source; a statement from it alone has none and is readable by every agent of the space.
  if (trigger.sender === "user") return [];
  if (trigger.sources) return trigger.sources;
  return [{ connection: TRIGGER_BOUND, agent: agentId }];
}
export type Source = HostSource | BoundSource;

export const isHostSource = (source: Source): source is HostSource => "feature" in source;
const sourceKey = (source: Source) => (isHostSource(source) ? `h\u0000${source.feature}\u0000${source.kind}\u0000${source.id}` : `b\u0000${source.connection}\u0000${source.agent}`);
/** Each source once, in the order first seen. */
export function uniqueSources(sources: Iterable<Source>): Source[] {
  const seen = new Map<string, Source>();
  for (const source of sources) if (!seen.has(sourceKey(source))) seen.set(sourceKey(source), source);
  return [...seen.values()];
}

/**
 * What passes from other sessions into a hand-over's answer or a delegated
 * trigger (requirement 0005, *Sources per trigger*): the host's objects as
 * they are, every other source (a binding of any agent) replaced by one
 * `{ connection: binding, agent }` for the agent receiving it, added too when
 * nothing is known (`known` false). Another agent's binding is never carried over.
 */
export function carriedSources(sources: readonly Source[], binding: string, agent: string, known = true): Source[] {
  const host = sources.filter(isHostSource);
  return uniqueSources([...host, ...(!known || host.length < sources.length ? [{ connection: binding, agent }] : [])]);
}

const WORD = /^[a-z][a-z0-9-]{0,39}$/;
const SOURCE_ID = /^[A-Za-z0-9_-]{1,4096}$/;
/** At most this many sources in one answer; more is treated as none named (unknown). */
export const ANSWER_SOURCES_MAX = 200;

/** `_meta["fairlead/sources"]` checked as data: the list when every entry is `{ feature, kind, id }` of lower-case words and a base64url id; null (unknown) otherwise. */
export function hostSourcesOf(raw: unknown): HostSource[] | null {
  if (!Array.isArray(raw) || raw.length > ANSWER_SOURCES_MAX) return null;
  const sources: HostSource[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
    const { feature, kind, id, ...rest } = entry as Record<string, unknown>;
    if (Object.keys(rest).length > 0 || typeof feature !== "string" || typeof kind !== "string" || typeof id !== "string" || !WORD.test(feature) || !WORD.test(kind) || !SOURCE_ID.test(id)) return null;
    sources.push({ feature, kind, id });
  }
  return uniqueSources(sources) as HostSource[];
}

/** The server's own step that says it read nothing: a recall of what people told the team, a statement saved (ADR 0012). */
export const readsNothing = (step: Pick<Step, "tool" | "sources">) => step.sources?.length === 0 && (step.tool === RECALL || step.tool === REMEMBER);

/**
 * What a session read: each of its triggers (`triggerSources`), then its
 * runs' tool steps, a step's sources as kept; a step whose sources are
 * unknown or an empty list bound to the agent as `@host`, but one that
 * read nothing (`readsNothing`). `recalled`: the
 * sources of its recall steps, apart.
 * `opened`: of what it read, the host's objects a trigger or an answer
 * named alone; one that names several listed them.
 */
export async function sourcesOfSession(runs: RunStore, teamId: string, session: Pick<Session, "id" | "agentId">): Promise<{ read: Source[]; recalled: Source[]; opened: HostSource[] }> {
  const team = runs.forTeam(teamId);
  const lists: Source[][] = (await team.listTriggers(session.id)).map((trigger) => triggerSources(trigger, session.agentId));
  const recalled: Source[] = [];
  for (const step of await team.listSessionSteps(session.id)) {
    if (step.kind !== "tool" || !step.tool) continue;
    if (step.tool === RECALL) recalled.push(...(step.sources ?? []));
    else if (readsNothing(step)) continue;
    else lists.push(step.sources && step.sources.length > 0 ? step.sources : [{ connection: HOST_BOUND, agent: session.agentId }]);
  }
  const alone = lists.flatMap((list) => (list.length === 1 ? list : []));
  return { read: uniqueSources(lists.flat()), recalled: uniqueSources(recalled), opened: uniqueSources(alone).filter(isHostSource) };
}

// ---- the host's source check

export type ObjectOwner = "team" | "person" | null;

export interface SourceCheck {
  /** May this agent read these objects? In order; any doubt is not true: false, or undefined when the check failed before answering it. */
  readable(teamId: string, agentId: string, sources: readonly HostSource[]): Promise<(boolean | undefined)[]>;
  /** Whose are these objects a personal agent read: the team's (whatever its rules of who reads them), its owner's own, or null when the host can't say. In order; undefined when the check failed. */
  owners(teamId: string, agentId: string, sources: readonly HostSource[]): Promise<ObjectOwner[] | undefined>;
}

/** Without a check, no host source is readable, and nobody knows whose one is. */
export const noSourceCheck: SourceCheck = { readable: async (_team, _agent, sources) => sources.map(() => false), owners: async (_team, _agent, sources) => sources.map(() => null) };

export const SOURCE_CHECK_BATCH = 100;

/** Where the host is asked something: its address and the server's own token there; `timeoutMs` for one whole question. */
export interface HostPort {
  url: string;
  token: () => Promise<string>;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** One question to the host, its answer's fields unchecked; undefined when it gave none. */
export async function askHost({ url, token, fetch: fetchImpl = fetch }: HostPort, body: object, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await fetchImpl(url, { method: "POST", headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json" }, body: JSON.stringify(body), redirect: "error", signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    const answer: unknown = await response.json();
    return typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The host's check (`HOST_SOURCE_CHECK_URL`): `POST { teamId, agentId,
 * sources }`, at most 100 sources a call, answered `{ readable: boolean[] }`
 * in order, the calls one after another under one deadline for the whole
 * check. A failure, the deadline or a malformed answer ends the check: that
 * call's sources and every later one's are undefined (not answered), never
 * readable by mistake, and the caller knows to ask nothing more. The same with `whose: true` asks whose they
 * are, answered `{ owners: ("team" | "person" | null)[] }`; there any failure
 * leaves the whole question unanswered.
 */
export function createHostSourceCheck({ url, token, fetch: fetchImpl = fetch, timeoutMs = 10_000 }: HostPort): SourceCheck {
  /** One call's answers under `field`; undefined when it failed. */
  async function batch<T>(about: { teamId: string; agentId: string; whose?: true }, field: string, isAnswer: (value: unknown) => value is T, sources: readonly HostSource[], signal: AbortSignal): Promise<T[] | undefined> {
    const body = { teamId: about.teamId, agentId: about.agentId, sources: sources.map(({ feature, kind, id }) => ({ feature, kind, id })), ...(about.whose ? { whose: true } : {}) };
    const answers = (await askHost({ url, token, fetch: fetchImpl }, body, signal))?.[field];
    return Array.isArray(answers) && answers.length === sources.length && answers.every(isAnswer) ? answers : undefined;
  }
  return {
    async readable(teamId, agentId, sources) {
      const out: (boolean | undefined)[] = sources.map(() => undefined);
      const signal = AbortSignal.timeout(timeoutMs);
      for (let i = 0; i < sources.length; i += SOURCE_CHECK_BATCH) {
        const answers = await batch({ teamId, agentId }, "readable", (value) => typeof value === "boolean", sources.slice(i, i + SOURCE_CHECK_BATCH), signal);
        if (!answers) break;
        answers.forEach((readable, j) => (out[i + j] = readable));
      }
      return out;
    },
    async owners(teamId, agentId, sources) {
      const out: ObjectOwner[] = [];
      const signal = AbortSignal.timeout(timeoutMs);
      for (let i = 0; i < sources.length; i += SOURCE_CHECK_BATCH) {
        const answers = await batch({ teamId, agentId, whose: true }, "owners", (value) => value === "team" || value === "person" || value === null, sources.slice(i, i + SOURCE_CHECK_BATCH), signal);
        if (!answers) return undefined;
        out.push(...answers);
      }
      return out;
    },
  };
}
