import type { TeamSealer } from "./keys.js";
import { askHost, SOURCE_CHECK_BATCH, type HostPort } from "./sources.js";
import type { Question, SettledNames, TeamRunStore } from "./store.js";

/**
 * Whom the memory is about (ADR 0013; requirement 0005, *Subjects*). A name
 * tells nobody apart; an id does. The host settles whom a name stands for,
 * by naming its people and companies with their ids in its answers and
 * triggers, or a person does, asked by the server; until then nothing is
 * saved about them. The kind is the host's word, the id is opaque, and an
 * agent sees neither.
 */

export interface SubjectRef {
  kind: string;
  id: string;
}
/** Somebody or something, with the name as written. `topic`: what a fact can be about beside people, a project say; nobody is asked about it. */
export interface Subject extends SubjectRef {
  name: string;
  topic?: true;
}
/** A subject with every other id that means the same one, as the memory service is told of it. */
export interface NamedSubject extends Subject {
  same: string[];
}
/** A subject as the host has it now: the id that stands for it, every other (`same`), and those a recall about it counts as named as well (`with`). */
export interface CurrentSubject extends SubjectRef {
  same: string[];
  with: string[];
}

const KIND = /^[a-z][a-z0-9.-]{0,63}$/;
const ID = /^[A-Za-z0-9_-]{1,200}$/;
/** At most this many in one answer or trigger. */
const SUBJECTS_MAX = 500;
export const SUBJECT_NAME_MAX = 200;

/** A name as names are compared: compatibility form, runs of white space as one, trimmed, lower case. */
export const nameKey = (name: string) => name.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
const isName = (value: unknown): value is string => typeof value === "string" && value.length <= SUBJECT_NAME_MAX && nameKey(value) !== "";
const isId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const isKind = (value: unknown): value is string => typeof value === "string" && KIND.test(value);
/** One of the ids subjects have; what else they are is the host's. */
export const isSubjectId = isId;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** `{ kind, id }` and nothing else; undefined otherwise. */
export function subjectRefOf(raw: unknown): SubjectRef | undefined {
  if (!isObject(raw)) return undefined;
  const { kind, id, ...rest } = raw;
  return isKind(kind) && isId(id) && Object.keys(rest).length === 0 ? { kind, id } : undefined;
}

/** `_meta["fairlead/subjects"]` or a trigger's `subjects`, checked as data: the list when every entry is one, each once; null otherwise. */
export function subjectsOf(raw: unknown): Subject[] | null {
  if (!Array.isArray(raw) || raw.length > SUBJECTS_MAX) return null;
  const subjects = new Map<string, Subject>();
  for (const entry of raw as unknown[]) {
    if (!isObject(entry)) return null;
    const { name, topic, ...rest } = entry;
    const ref = subjectRefOf(rest);
    if (!ref || !isName(name) || !(topic === undefined || topic === true)) return null;
    const subject: Subject = { name, ...ref, ...(topic ? { topic } : {}) };
    subjects.set(JSON.stringify(subject), subject);
  }
  return [...subjects.values()];
}

// ---- what a name stands for

/** What a written name was settled as in a session: a subject, or null for a person's *not known*. `by`: that person; null for the host. */
export interface Settlement {
  name: string;
  subject: SubjectRef | null;
  topic?: true;
  by: string | null;
}

/** As written: "Will" is no name in "it will wait". */
const wordsOf = (text: string) => ` ${(text.normalize("NFC").match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).join(" ")} `;
/** Whether the text holds the name in whole words, written the same way. */
export const holds = (text: string, name: string) => wordsOf(text).includes(wordsOf(name));

type SettledName = Omit<Settlement, "by">;
const settlementKey = ({ name, subject, topic }: SettledName) => JSON.stringify([nameKey(name), subject?.kind, subject?.id, topic]);

/** What the host named, as settled by it. */
export const hostNames = (subjects: readonly Subject[]): SettledName[] => subjects.map(({ name, kind, id, topic }) => ({ name, subject: { kind, id }, ...(topic ? { topic } : {}) }));

/** Names settled at once, sealed for the session's list. */
export const sealedNames = async (sealer: TeamSealer, teamId: string, names: readonly SettledName[], how: Omit<SettledNames, "names">): Promise<SettledNames> => ({ ...how, names: await sealer.seal(teamId, "subjects", JSON.stringify(names)) });

/** Everything settled in a session, in that order; with `triggers`, by those alone. */
export async function settlementsOf(runs: Pick<TeamRunStore, "listSettledNames">, sealer: TeamSealer, teamId: string, sessionId: string, triggers?: readonly string[]): Promise<Settlement[]> {
  const rows = (await runs.listSettledNames(sessionId)).filter((row) => !triggers || triggers.includes(row.triggerId ?? ""));
  return (await Promise.all(rows.map(async (row) => (JSON.parse(await sealer.open(teamId, "subjects", row.names)) as SettledName[]).map((one) => ({ ...one, by: row.settledBy }))))).flat();
}

/** Those of `names` not settled in the same way already. */
export function unsettled(names: readonly SettledName[], settlements: readonly Settlement[]): SettledName[] {
  const known = new Set(settlements.map(settlementKey));
  return names.filter((one) => !known.has(settlementKey(one)));
}

/**
 * What a name stands for, by all that was settled in the session, in that
 * order, and what the host has now (null: not there). `settled`: exactly
 * one subject, or null, not known. `given`: none or several, so a person is
 * asked; an earlier one that is gone still counts as one, unless a person
 * said something since. `topic`: it stands for nobody, only for a topic.
 */
export function standsFor(name: string, settlements: readonly Settlement[], now: (ref: SubjectRef) => CurrentSubject | null): { settled: CurrentSubject | null } | { given: SubjectRef[] } | "topic" {
  const key = nameKey(name);
  const all = settlements.filter((one) => nameKey(one.name) === key);
  const people = all.filter((one) => !one.topic);
  if (people.length === 0 && all.length > 0) return "topic";
  const said = people.map((one) => one.by !== null).lastIndexOf(true);
  const live = new Map<string, CurrentSubject>();
  let unknown = false;
  let gone = false;
  people.forEach(({ subject }, i) => {
    const current = subject && now(subject);
    if (current) live.set(`${current.kind} ${current.id}`, current);
    else if (subject === null) unknown = true;
    else if (i > said) gone = true;
  });
  const [only] = live.values();
  if (!gone && live.size + (unknown ? 1 : 0) === 1) return { settled: only ?? null };
  return { given: [...live.values()].map(({ kind, id }) => ({ kind, id })) };
}

// ---- the server's question

/** What the server asks a person: whom `name` stands for, for the one call (`callId`) that gave it. */
export interface SubjectQuestion {
  name: string;
  tool: "recall" | "remember";
  /** The statement or the query. */
  text: string;
  /** What the name stands for in the session already. */
  given: SubjectRef[];
  callId: string;
}

/** The question in plain words, for who knows no subjects. */
export const subjectQuestionText = ({ name, tool, text }: SubjectQuestion) =>
  tool === "remember"
    ? `Who is "${name}"? The agent wants to save this to the team's memory, and it is not settled whom it is about: ${text}`
    : `Who is "${name}"? The agent wants to look this up in the team's memory, and it is not settled whom it is about: ${text}`;

/** A question as people read it: its text, and of kind `subject` what the server asks, without the call it is for. */
export async function openQuestion(sealer: TeamSealer, question: Question): Promise<{ text: string; subject?: Omit<SubjectQuestion, "callId"> }> {
  const text = await sealer.open(question.teamId, "question", question.body);
  if (question.kind !== "subject") return { text };
  const asked = JSON.parse(text) as SubjectQuestion;
  const { callId: _callId, ...subject } = asked;
  return { text: subjectQuestionText(asked), subject };
}

/** What a question of kind `subject` was answered: a subject, or null for not known. */
export const subjectAnswerOf = async (sealer: TeamSealer, question: Question) => JSON.parse(await sealer.open(question.teamId, "answer", question.answer!)) as SubjectRef | null;

// ---- the host's word

export interface HostSubjects {
  /** What stands for each now, in order, null for one not there for this team; undefined when the host did not say. */
  lookup(teamId: string, agentId: string, subjects: readonly SubjectRef[]): Promise<(CurrentSubject | null)[] | undefined>;
  /** The names the host knows that stand in the text, each with the ids of all it may be; undefined when the host did not say. */
  named(teamId: string, agentId: string, text: string): Promise<{ name: string; ids: string[] }[] | undefined>;
}

/** The ids a recall about these names: all that mean them, and those that count as named with them. The service takes 1,000; one left out only finds less. */
export const recallIds = (subjects: readonly CurrentSubject[]) => [...new Set(subjects.flatMap(({ id, same, with: along }) => [id, ...same, ...along]))].slice(0, 1_000);

/** Whether everybody the host finds named in the text may be one of these; undefined when it did not say. */
export async function namesOnly(host: HostSubjects, teamId: string, agentId: string, text: string, about: readonly Pick<CurrentSubject, "id" | "same">[]): Promise<boolean | undefined> {
  const listed = new Set(about.flatMap(({ id, same }) => [id, ...same]));
  return (await host.named(teamId, agentId, text))?.every(({ ids }) => ids.some((id) => listed.has(id)));
}

const areIds = (value: unknown): value is string[] => Array.isArray(value) && value.every(isId);

/**
 * The host's word on subjects (`HOST_SUBJECTS_URL`): `POST { teamId,
 * agentId, subjects }`, at most 100 a call, answered `{ subjects: (null | {
 * kind, id, same, with })[] }` in order, or `POST { teamId, agentId, text }`,
 * answered `{ named: { name, ids }[] }`; one deadline for the whole
 * question. A failure, the deadline or an answer of another shape is no
 * answer to any of it.
 */
export function createHostSubjects({ timeoutMs = 10_000, ...host }: HostPort): HostSubjects {
  return {
    async lookup(teamId, agentId, subjects) {
      const out: (CurrentSubject | null)[] = [];
      const signal = AbortSignal.timeout(timeoutMs);
      for (let i = 0; i < subjects.length; i += SOURCE_CHECK_BATCH) {
        const asked = subjects.slice(i, i + SOURCE_CHECK_BATCH).map(({ kind, id }) => ({ kind, id }));
        const answers = (await askHost(host, { teamId, agentId, subjects: asked }, signal))?.["subjects"];
        if (!Array.isArray(answers) || answers.length !== asked.length) return undefined;
        for (const [j, answer] of (answers as unknown[]).entries()) {
          if (answer === null) out.push(null);
          // Joined with another it keeps its kind.
          else if (isObject(answer) && answer["kind"] === asked[j]!.kind && isId(answer["id"]) && areIds(answer["same"]) && areIds(answer["with"])) out.push({ kind: asked[j]!.kind, id: answer["id"], same: answer["same"], with: answer["with"] });
          else return undefined;
        }
      }
      return out;
    },
    async named(teamId, agentId, text) {
      const named = (await askHost(host, { teamId, agentId, text }, AbortSignal.timeout(timeoutMs)))?.["named"];
      if (!Array.isArray(named) || !named.every((one) => isObject(one) && isName(one["name"]) && areIds(one["ids"]) && one["ids"].length > 0)) return undefined;
      return (named as { name: string; ids: string[] }[]).map(({ name, ids }) => ({ name, ids }));
    },
  };
}
