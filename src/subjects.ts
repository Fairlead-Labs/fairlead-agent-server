import { randomUUID } from "node:crypto";
import type { TeamSealer } from "./keys.js";
import { askHost, SOURCE_CHECK_BATCH, type HostPort } from "./sources.js";
import type { Question, SettledNames, TeamRunStore } from "./store.js";

/**
 * Whom the memory is about (ADR 0013; requirement 0005, *Subjects*). A name
 * tells nobody apart; an id does. The host settles whom a name stands for,
 * by naming its people and companies with their ids in its answers and
 * triggers, or a person does, asked by the server; until then nothing is
 * saved about them. A name it settled may stand for somebody else in the
 * next answer: the host says so, and the name is asked about again. The kind is the host's word, the id is opaque, and an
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
/** A name that stands for somebody of whom the host cannot say who: `unclear` is opaque and the same for the same one. `among`: the ids of all the host knows by that name; it is clear where the name stands for just these. */
export interface UnclearName {
  name: string;
  unclear: string;
  among?: string[];
}
/** Whom an answer or a trigger of the host names; `unknown` when it cannot say. */
export type HostNames = (Subject | UnclearName)[] | "unknown";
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
const SUBJECTS_MAX = 5_000;
export const SUBJECT_NAME_MAX = 200;
/** At most this many names in one call of the memory, and as many a statement is about. */
export const NAMES_MAX = 20;
/** At most this many a name may be in one entry. */
const AMONG_MAX = 100;

/** Without what cannot be seen (a soft hyphen, a character without width, a filler or an empty braille pattern), and on one line: runs of white space and control characters as one space, trimmed. */
const visible = (text: string) => text.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, "").replace(/[\s\p{Cc}]+/gu, " ").trim();
/** A text as names are looked for in it: visible, in compatibility form and lower case. */
export const textKey = (text: string) => visible(visible(text).normalize("NFKC")).toLowerCase();
/** A name with the last name first the other way round, "Weber, Ada" as "Ada Weber"; any other as it is. */
const firstFirst = (name: string) => name.replace(/^([^,]*[^,\s])\s*,\s*([^,\s][^,]*)$/u, "$2 $1");
/** A name as names are compared: its words alone, as it is found in a text (`holds`), so "Mr. Weber" and "Mr Weber" are one name, of one or of two; one without a word as it is. Never for a text, in which a comma turns nothing round. */
export function nameKey(name: string): string {
  const key = firstFirst(textKey(name));
  return wordsOf(key).trim() || key;
}
/** A name as it comes in, as written but visible; undefined when nothing of it is left or it is none. */
export function nameFrom(value: unknown): string | undefined {
  const name = typeof value === "string" ? visible(value) : "";
  return name.length <= SUBJECT_NAME_MAX && nameKey(name) !== "" ? name : undefined;
}
const isId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const areIds = (value: unknown): value is string[] => Array.isArray(value) && value.every(isId);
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

/** `{ name, kind, id, topic? }` and nothing else; undefined otherwise. */
export function subjectOf(raw: unknown): Subject | undefined {
  if (!isObject(raw)) return undefined;
  const { name: written, topic, ...rest } = raw;
  const [ref, name] = [subjectRefOf(rest), nameFrom(written)];
  return ref && name !== undefined && (topic === undefined || topic === true) ? { name, ...ref, ...(topic ? { topic } : {}) } : undefined;
}

function unclearOf(raw: unknown): UnclearName | undefined {
  if (!isObject(raw)) return undefined;
  const { name: written, unclear, among, ...rest } = raw;
  const name = nameFrom(written);
  const known = among === undefined || (areIds(among) && among.length > 0 && among.length <= AMONG_MAX);
  return name !== undefined && isId(unclear) && known && Object.keys(rest).length === 0 ? { name, unclear, ...(among ? { among } : {}) } : undefined;
}

/** `_meta["fairlead/subjects"]` or a trigger's `subjects`, checked as data: the list when every entry is one, each once, or the word `unknown`; null otherwise. */
export function subjectsOf(raw: unknown): HostNames | null {
  if (raw === "unknown") return raw;
  if (!Array.isArray(raw) || raw.length > SUBJECTS_MAX) return null;
  const entries = new Map<string, Subject | UnclearName>();
  for (const given of raw as unknown[]) {
    const entry = subjectOf(given) ?? unclearOf(given);
    if (!entry) return null;
    entries.set(JSON.stringify(entry), entry);
  }
  return [...entries.values()];
}

// ---- what a name stands for

/** What a written name was settled as in a session: a subject, or null for a person's *not known*. `covers`: the unclear ones a person's answer was about, none for a name a fact brought (`standsFor`). `unread`: the agent has not read what named it, so it cannot have meant that one. */
interface Settled {
  name: string;
  subject: SubjectRef | null;
  topic?: true;
  covers?: string[];
  unread?: true;
}
/** Somebody unclear who has the name; without one it may be any name of the session. `unread`: as of one settled. */
type Unclear = Omit<UnclearName, "name"> & { name?: string; unread?: true };
export type SettledName = Settled | Unclear;
/** One of them as the session keeps it. `by`: the person who said it; null for the host. */
export type Settlement = SettledName & { by: string | null };

/** As written, in compatibility form: "Will" is no name in "it will wait". */
const wordsOf = (text: string) => ` ${(visible(text).normalize("NFKC").match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).join(" ")} `;
/** Whether the text holds the name in whole words, written the same way. */
export const holds = (text: string, name: string) => wordsOf(text).includes(wordsOf(name));
const lastWord = (name: string) => wordsOf(name).trim().split(" ").at(-1);
const idsOf = (one: CurrentSubject | null) => (one ? [one.id, ...one.same] : []);
/** Whether a name holds another of two words or more. */
const within = (name: string, other: string) => wordsOf(other).trim().includes(" ") && holds(name, other);
/** Whether somebody unclear may be meant by the name of this key, by their own. */
const bears = ({ name }: Unclear, key: string) => name === undefined || nameKey(name) === key || within(key, nameKey(name)) || within(nameKey(name), key);
/** Those of the names that the text holds, one of several words whatever its case, without one that is only part of a longer one of `listed` there: "Vogt" in "K. Vogt". */
export function heldApart(text: string, names: readonly string[], listed: readonly string[]): string[] {
  const [words, longer] = [wordsOf(text), listed.map(wordsOf)];
  const [folded, foldedLonger] = [words.toLowerCase(), longer.map((one) => one.toLowerCase())];
  return names.filter((name) => {
    const several = wordsOf(name).trim().includes(" ");
    const own = several ? wordsOf(name).toLowerCase() : wordsOf(name);
    let rest = several ? folded : words;
    if (rest.includes(own)) for (const other of several ? foldedLonger : longer) if (other !== own && other.includes(own)) while (rest.includes(other)) rest = rest.replace(other, " . ");
    return rest.includes(own);
  });
}

/** The words of the text that are one of the names, of one word, whatever their case, each once, as the name is written where it stands there so: they may be no names there. */
export function wordsAmong(text: string, names: readonly string[]): string[] {
  const keys = new Set(names.map(nameKey));
  const found = wordsOf(text).split(" ").filter((word) => keys.has(word.toLowerCase()));
  return [...new Set(found.map((word) => found.find((each) => each.toLowerCase() === word.toLowerCase() && names.includes(each)) ?? found.find((each) => each.toLowerCase() === word.toLowerCase())!))];
}

/** Of a session's people and companies those whose name the text holds apart from the `listed` ones, by the key of each name. */
export function heldOf(text: string, settlements: readonly Settlement[], listed: readonly string[]): string[] {
  const keys = new Set(listed.map(nameKey));
  const others = settlements.flatMap((one) => (one.name === undefined || ("subject" in one && one.topic) || keys.has(nameKey(one.name)) ? [] : [one.name, firstFirst(one.name)]));
  return [...new Set(heldApart(text, others, [...listed, ...listed.map(firstFirst)]).map(nameKey))];
}

const settlementKey = (one: SettledName) => JSON.stringify("unclear" in one ? [one.name && nameKey(one.name), one.unclear, one.among, one.unread] : [textKey(one.name), one.subject?.kind, one.subject?.id, one.topic, one.unread, one.covers]);

/** What the host named, as settled by it. That it cannot say is somebody unclear never seen before, of any name. */
export const hostNames = (given: HostNames): SettledName[] =>
  given === "unknown" ? [{ unclear: randomUUID() }] : given.map((one) => ("unclear" in one ? one : { name: one.name, subject: { kind: one.kind, id: one.id }, ...(one.topic ? { topic: one.topic } : {}) }));

/** The names of a text of which the agent is shown the first `budget` characters: one that is not in these is `unread`, an unclear one only where it stands in the rest, since it may be written otherwise. */
export function readOf(names: readonly SettledName[], text: string, budget: number): SettledName[] {
  if (text.length <= budget) return [...names];
  const shown = text.slice(0, budget);
  return names.map((one) => ("unclear" in one ? one.name === undefined || holds(textKey(shown), textKey(one.name)) || !holds(textKey(text), textKey(one.name)) : holds(shown, one.name)) ? one : { ...one, unread: true });
}

/** Whom a caller has to have looked up for `standsFor` of these names: those the names were settled as, and everybody whose answer covers a text, whatever name it was about. */
export function lookedAt(names: readonly string[], settlements: readonly Settlement[]): SubjectRef[] {
  const keys = new Set(names.map(nameKey));
  return settlements.flatMap((one) => ("subject" in one && one.subject && (keys.has(nameKey(one.name)) || one.covers?.length) ? [one.subject] : []));
}

/** Before the id of an unclear one an answer is about only if it can mean nobody but whoever is answered. No id of the host has a space. */
const ONLY = "only ";

/**
 * The unclear ones that each answer of a person was about. None where it may
 * be about another text that was read before: whoever was answered was known
 * by another name, or may be meant, by any id they have, in an unclear one
 * no answer was about. Nor one that may only mean others, nor a text of
 * which nobody says whom it names: it need not hold the name. Those kept as
 * `only` it is about where they can only mean whoever was answered, as if
 * the host had named them there, unless another that was read has the name,
 * a longer or shorter one, or one with the same last word, and does not say
 * whom it may mean.
 */
function answered(settlements: readonly Settlement[], now: (ref: SubjectRef) => CurrentSubject | null): { answer: Settlement; key: string; known: boolean; covers: string[] }[] {
  const out: { answer: Settlement; key: string; known: boolean; covers: string[] }[] = [];
  const texts = settlements.flatMap((one) => ("unclear" in one ? [one] : []));
  const nameless = new Set(texts.flatMap((one) => (one.name === undefined ? [one.unclear] : [])));
  settlements.forEach((answer, at) => {
    if (!("subject" in answer) || !answer.covers?.length) return;
    const [key, subject, covers] = [nameKey(answer.name), answer.subject, answer.covers.filter((id) => !nameless.has(id))];
    if (!subject) return void out.push({ answer, key, known: false, covers });
    const ids = [subject.id, ...idsOf(now(subject))];
    const about = new Set([...covers, ...out.flatMap((one) => (one.known ? one.covers : []))]);
    const before = settlements.slice(0, at);
    const open = before.flatMap((one) => ("unclear" in one && !one.unread && !about.has(one.unclear) && !about.has(`unread ${one.unclear}`) ? [one] : []));
    const another =
      open.some((one) => one.among?.some((id) => ids.includes(id))) ||
      before.some((one) => "subject" in one && one.subject && !one.topic && !one.unread && nameKey(one.name) !== key && ids.includes(one.subject.id));
    const others = ({ among }: Unclear) => among !== undefined && !among.some((id) => ids.includes(id));
    const theirs = ({ among }: Unclear) => among?.every((id) => ids.includes(id)) === true;
    // Any other that may be meant stays unclear for the name itself (`standsFor`); one word of it, a longer name of a word, or one with its last word does not.
    const alone = !open.some(({ name, among }) => !among && name !== undefined && (holds(nameKey(name), key) || holds(key, nameKey(name)) || lastWord(nameKey(name)) === lastWord(key)));
    const those = (test: (one: Unclear) => boolean) => new Set(texts.flatMap((one) => (test(one) ? [one.unclear] : [])));
    const [notTheirs, onlyOthers] = [those((one) => !theirs(one)), those(others)];
    out.push({
      answer,
      key,
      known: true,
      covers: [
        ...(another ? [] : covers.filter((id) => !onlyOthers.has(id))),
        ...(alone ? answer.covers.flatMap((id) => (id.startsWith(ONLY) ? [id.slice(ONLY.length)] : [])).filter((id) => !notTheirs.has(id)) : []),
      ],
    });
  });
  return out;
}

/** Names settled at once, sealed for the session's list. */
export const sealedNames = async (sealer: TeamSealer, teamId: string, names: readonly SettledName[], how: Omit<SettledNames, "names">): Promise<SettledNames> => ({ ...how, names: await sealer.seal(teamId, "subjects", JSON.stringify(names)) });

/** The names of one row; a session from before they were kept may have had anybody. */
export const namesIn = async (sealer: TeamSealer, teamId: string, { names }: Pick<SettledNames, "names">): Promise<SettledName[]> =>
  names === "unknown" ? [{ unclear: "from before" }] : (JSON.parse(await sealer.open(teamId, "subjects", names)) as SettledName[]);

/**
 * Everything settled in a session, in that order. What the host said counts
 * as unread when a trigger carries it, whose names are kept once more when a
 * run takes it, and when its row is not among those `read`, which without
 * them all are.
 */
export async function settlementsOf(runs: Pick<TeamRunStore, "listSettledNames">, sealer: TeamSealer, teamId: string, sessionId: string, read?: readonly number[]): Promise<Settlement[]> {
  const seen = read && new Set(read);
  const rows = await runs.listSettledNames(sessionId);
  const each = await Promise.all(
    rows.map(async (row) => {
      const unread = row.settledBy === null && (row.triggerId !== null || seen?.has(row.seq) === false);
      return (await namesIn(sealer, teamId, row)).map((one): Settlement => ({ ...one, ...(unread ? { unread } : {}), by: row.settledBy }));
    }),
  );
  return each.flat();
}

/** Those of `names` not settled in the same way already, each once. */
export function unsettled(names: readonly SettledName[], settlements: readonly Settlement[]): SettledName[] {
  const known = new Set(settlements.map(settlementKey));
  return names.filter((one) => !known.has(settlementKey(one)) && known.add(settlementKey(one)));
}

/**
 * What a name stands for, by all that was settled in the session, in that
 * order, and what the host has now (null: not there). `settled`: exactly
 * one subject, or null, not known, by the host's word or an answer about an
 * unclear one the agent had read. Any other answer was for its call alone,
 * and a fact is about whom it is about: of a next text of which the host
 * says nothing neither tells, so they only add to whom it may be. `given`: none, several or
 * no more than those, so a person is asked; an earlier one that is gone still counts as one, and so does
 * somebody unclear no answer of a person
 * was about, before or after the subject: one whom the host cannot tell,
 * unless it can only be that same one, or one settled unread, unless it is.
 * A name of several words unclear in a text is so in every longer one that
 * holds it, "Ada Weber" in "Dr. Ada Weber", and the other way round; and
 * however it is written there where it may be, by its `among`, the one this
 * name stands for: "Mrs Weber", "A. Weber".
 * `covers`, what an answer is about, which settles the name with it for the
 * session, else holds for the call alone: the one unclear one the agent had read of, and those it had not,
 * for as long as it has not. None it had read of where the answer may be
 * about another text: where there are several, one of another name counted
 * too unless both have an `among` and share none, or where the name, a
 * longer or shorter one, or one of its `among` stood for somebody already;
 * nor ever one without a name, which need not hold this one. Those left out
 * that say whom they may mean are kept as `only`: where that is just the one
 * who is answered, the answer is about them all.
 * What an answer covers in the end its subject says too (`answered`).
 * `now` has to know everybody of `lookedAt`; of others it is not relied on.
 * `nobody`: nothing settles the name, and it is unclear in no text. `topic`: it stands for nobody,
 * only for a topic.
 */
export function standsFor(name: string, settlements: readonly Settlement[], now: (ref: SubjectRef) => CurrentSubject | null): { settled: CurrentSubject | null } | { given: SubjectRef[]; covers?: string[]; nobody?: true } | "topic" {
  const key = nameKey(name);
  const all = settlements.flatMap((one) => ("subject" in one && nameKey(one.name) === key ? [one] : []));
  const [people, topics, unread] = [all.filter((one) => !one.topic && !one.unread), all.filter((one) => one.topic && !one.unread), all.filter((one) => !one.topic && one.unread)];
  const live = new Map<string, CurrentSubject>();
  let unknown = false;
  let gone = false;
  people.forEach(({ subject }) => {
    const current = subject && now(subject);
    if (current) live.set(`${current.kind} ${current.id}`, current);
    else if (subject === null) unknown = true;
    else gone = true;
  });
  const [only] = live.values();
  const answers = answered(settlements, now);
  const covered = new Set(answers.flatMap((one) => (one.key === key ? one.covers : [])));
  const elsewhere = new Set(answers.flatMap((one) => (one.known ? one.covers : [])));
  const known = new Set([...(live.size === 1 ? [only!] : []), ...topics.flatMap((one) => (one.subject && now(one.subject)) ?? [])].flatMap(({ id, same }) => [id, ...same]));
  const theirs = new Set([...live.values()].flatMap(({ id, same }) => [id, ...same]));
  const texts = settlements.flatMap((one) => ("unclear" in one && (bears(one, key) || one.among?.some((id) => theirs.has(id))) && !one.among?.every((id) => known.has(id)) ? [one] : []));
  const seen = new Set([...covered, ...texts.flatMap((one) => (one.unread ? [] : [one.unclear]))]);
  // Who is unread has an id of its own, which none of the host's can be.
  const unclear: Unclear[] = [
    ...texts.flatMap((one) => (!one.unread ? [one] : seen.has(one.unclear) ? [] : [{ ...one, unclear: `unread ${one.unclear}` }])),
    ...unread.flatMap(({ name, subject }) => {
      const current = subject && now(subject);
      return !subject || (current && live.has(`${current.kind} ${current.id}`)) ? [] : [{ name, unclear: `${subject.kind} ${subject.id}`, unread: true as const }];
    }),
  ].filter((one) => !covered.has(one.unclear));
  if (people.length === 0 && topics.length > 0 && !unclear.some((one) => one.name !== undefined && nameKey(one.name) === key)) return "topic";
  const named = new Set(settlements.flatMap((one) => ("unclear" in one && one.name !== undefined ? [one.unclear] : [])));
  const settling = people.some((one) => !one.covers || answers.some(({ answer, covers }) => answer === one && covers.some((id) => named.has(id))));
  const one = settling && !gone && live.size + (unknown ? 1 : 0) === 1;
  if (one && unclear.length === 0) return { settled: only ?? null };
  // An agent may write the name for one a text has by another. Whom an answer was about by that other is known: see `answered`.
  const others = settlements.flatMap((one) => ("unclear" in one && !one.unread && !covered.has(one.unclear) && !elsewhere.has(one.unclear) ? [one] : []));
  const read = unclear.filter((one) => !one.unread);
  const several = ({ unclear: id, among }: Unclear) => read.some((one) => one.unclear !== id) || others.some((one) => one.unclear !== id && (!among || !one.among || one.among.some((each) => among.includes(each))));
  const earlier = settlements.flatMap((one) => ("subject" in one && one.subject && !one.topic && !one.unread ? [{ name: nameKey(one.name), id: one.subject.id }] : []));
  const stood = ({ among }: Unclear) => earlier.some((one) => holds(one.name, key) || holds(key, one.name) || among?.includes(one.id));
  const open = new Set(read.flatMap((one) => (one.name === undefined || several(one) || stood(one) ? [one.unclear] : [])));
  const covers = [...new Set(unclear.flatMap((each) => (open.has(each.unclear) ? [] : [each.unclear])))];
  const onlys = settling ? [] : settlements.flatMap((each) => ("unclear" in each && each.name !== undefined && each.among && !each.unread && bears(each, key) && !covers.includes(each.unclear) ? [`${ONLY}${each.unclear}`] : []));
  // Beside a second one an answer kept would leave two all the same, and could hide that one of them is gone.
  return {
    given: [...live.values()].map(({ kind, id }) => ({ kind, id })),
    ...(one || !settling || live.size === 0 ? { covers: [...covers, ...new Set(onlys)] } : {}),
    ...(!settling && unclear.length === 0 ? { nobody: true } : {}),
  };
}

/** Whether the name stands for one of `people` alone, or for no person: another name of theirs is nobody else's. */
export function standsAmong(name: string, settlements: readonly Settlement[], now: (ref: SubjectRef) => CurrentSubject | null, people: readonly SubjectRef[]): boolean {
  const stands = standsFor(name, settlements, now);
  return stands === "topic" || ("settled" in stands && people.some(({ kind, id }) => kind === stands.settled?.kind && id === stands.settled.id));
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
  /** The unclear ones the answer is about, some `only` where they can mean nobody but whoever is answered; without one the agent had read it holds for the call alone (`standsFor`). */
  covers?: string[];
  callId: string;
}

/** The question in plain words, for who knows no subjects. */
export const subjectQuestionText = ({ name, tool, text }: Pick<SubjectQuestion, "name" | "tool" | "text">) =>
  tool === "remember"
    ? `Who is "${name}"? The agent wants to save this to the team's memory, and it is not settled whom it is about: ${text}`
    : `Who is "${name}"? The agent wants to look this up in the team's memory, and it is not settled whom it is about: ${text}`;

/** What the server asked in a question of kind `subject`. */
export const subjectAskedIn = async (sealer: TeamSealer, question: Question) => JSON.parse(await sealer.open(question.teamId, "question", question.body)) as SubjectQuestion;

/** A question as people read it: its text, and of kind `subject` what the server asks, without the call it is for. */
export async function openQuestion(sealer: TeamSealer, question: Question): Promise<{ text: string; subject?: Omit<SubjectQuestion, "callId" | "covers"> }> {
  if (question.kind !== "subject") return { text: await sealer.open(question.teamId, "question", question.body) };
  const { callId: _callId, covers: _covers, ...subject } = await subjectAskedIn(sealer, question);
  return { text: subjectQuestionText(subject), subject };
}

/** What a question of kind `subject` was answered: a subject, or null for not known; undefined when it is neither, which is no answer. */
export async function subjectAnswerOf(sealer: TeamSealer, question: Question): Promise<SubjectRef | null | undefined> {
  const written = await sealer.open(question.teamId, "answer", question.answer!);
  try {
    const answer: unknown = JSON.parse(written);
    return answer === null ? null : subjectRefOf(answer);
  } catch {
    // The error would quote it.
    return undefined;
  }
}

// ---- whom a call is about

/** Somebody a call is about. `said`: a person answered for this very call. */
export type Asked = CurrentSubject & { name: string; said: boolean };
/** A name of a call people have to be asked about, as `SubjectQuestion` has it. */
export type AskAbout = Pick<SubjectQuestion, "name" | "given" | "covers">;
/** The names the host found in a text (`HostSubjects.named`). */
export type NamedIn = readonly { name: string; ids: string[] }[];

export const quoted = (names: readonly string[]) => names.map((name) => `"${name}"`).join(", ");
/** Never whom: the agent has it in its own words. */
export const UNLISTED = "it names somebody `about` does not list. List every person and company it names, or leave them out of it.";
/** But a name of one word may be the word and no name: which of its own they are, or the agent could not put it right. */
const unlisted = (text: string, names: readonly string[]) => {
  const words = wordsAmong(text, names);
  if (words.length === 0) return UNLISTED;
  const more = names.some((name) => !words.some((word) => nameKey(word) === nameKey(name))) ? ` Besides, ${UNLISTED}` : "";
  const [are, it] = words.length === 1 ? ["is also the name", "the word, "] : ["are also names", "a word, "];
  const small = words.every((word) => word === word.toLowerCase()) ? "" : "write it in small letters or ";
  return `${words.map((word) => `"${word}"`).join(" and ")} in it ${are} of somebody \`about\` does not list. List them if you mean them. If you mean ${it}${small}say it another way.${more}`;
};

/**
 * Whom the names of a call stand for, by what was settled in the session,
 * what people answered for this very call (`answers`, by `nameKey`) and whom
 * the host has now: `now` has to know everybody of `lookedAt` and of
 * `answers`. Else why not, or the first name to ask people about.
 */
export function settleNames(tool: SubjectQuestion["tool"], names: readonly string[], settlements: readonly Settlement[], answers: ReadonlyMap<string, SubjectRef | null>, now: (ref: SubjectRef) => CurrentSubject | null): { subjects: Asked[]; unknown: string[] } | { refused: string } | { ask: AskAbout } {
  const each = [...new Map(names.map((name) => [nameKey(name), name])).values()];
  const twice = each.map((name) => [...new Map(names.filter((one) => nameKey(one) === nameKey(name)).map((one) => [textKey(one), one])).values()]).filter((ways) => ways.length > 1);
  const settled = each.map((name) => {
    const answer = answers.get(nameKey(name));
    const said = answer && now(answer);
    return { name, said: !!said, stands: said || answer === null ? { settled: said ?? null } : standsFor(name, settlements, now) };
  });
  const topic = settled.find(({ stands }) => stands === "topic");
  if (topic) return { refused: `"${topic.name}" is no person and no company. Leave it out of \`about\`.` };
  const unknown = settled.filter(({ stands }) => typeof stands === "object" && "settled" in stands && stands.settled === null).map(({ name }) => name);
  if (unknown.length > 0 && tool === "remember") return { refused: `it is not known who ${quoted(unknown)} is, so nothing is saved about them.` };
  // Two names of one are that one, as first written.
  const subjects = new Map<string, Asked>();
  for (const { name, said, stands } of settled) {
    const ways = twice.find(([way]) => nameKey(way!) === nameKey(name));
    // Settled for one way of writing it, the other may still be somebody else.
    const one = typeof stands === "object" && "settled" in stands ? stands.settled : null;
    const named = (way: string) => settlements.some((each) => "subject" in each && each.subject && !each.topic && !each.unread && textKey(each.name) === textKey(way) && now(each.subject)?.id === one?.id);
    if (ways && !(one && ways.every(named))) return { refused: `${quoted(ways)} may be two different ones: make one call for each.` };
    if (typeof stands === "object" && "given" in stands) return { ask: { name, given: stands.given, ...(stands.covers ? { covers: stands.covers } : {}) } };
    if (one && !subjects.has(`${one.kind} ${one.id}`)) subjects.set(`${one.kind} ${one.id}`, { ...one, name, said });
  }
  return { subjects: [...subjects.values()], unknown };
}

/** Whom of the session a statement may be about, `held` by name; `names` are those of the call, `found` those the host found in it. */
function knownIn(text: string, names: readonly string[], found: NamedIn, settlements: readonly Settlement[]) {
  const ids = new Set(found.flatMap((one) => one.ids));
  const held = heldOf(text, settlements, names);
  const known = settlements.flatMap((one) => ("subject" in one && one.subject && (ids.has(one.subject.id) || (one.topic ? holds(textKey(text), textKey(one.name)) : held.includes(nameKey(one.name)))) ? [{ ...one, subject: one.subject }] : []));
  return { held, known };
}

/** Whom a caller has to have looked up for `settleStatement`. */
export function lookedAtIn(text: string, names: readonly string[], found: NamedIn, settlements: readonly Settlement[]): SubjectRef[] {
  const { held, known } = knownIn(text, names, found, settlements);
  return [...known.map((one) => one.subject), ...lookedAt(held, settlements)];
}

/**
 * Whom and what a statement is about, as the memory service is told: the
 * `people` its `names` were settled as (`settleNames`), and the host's topics
 * of the session that stand in it, one of a name. Why not, when it names
 * somebody `names` do not list, by the names of the session or by what the
 * host found in it; or the name to ask people about, which the host says may
 * be two of the session.
 */
export function settleStatement(text: string, names: readonly string[], people: readonly Asked[], found: NamedIn, settlements: readonly Settlement[], now: (ref: SubjectRef) => CurrentSubject | null): { about: NamedSubject[] } | { refused: string } | { ask: AskAbout } {
  const { held, known } = knownIn(text, names, found, settlements);
  const apart = held.filter((name) => !standsAmong(name, settlements, now, people));
  const topics = new Map<string, Map<string, NamedSubject>>();
  const persons = new Map<string, CurrentSubject>();
  const things: CurrentSubject[] = [];
  for (const one of known) {
    const current = now(one.subject);
    if (!current) continue;
    if (!one.topic) persons.set(`${current.kind} ${current.id}`, current);
    else {
      things.push(current);
      if (!one.unread && holds(textKey(text), textKey(one.name))) topics.set(nameKey(one.name), (topics.get(nameKey(one.name)) ?? new Map<string, NamedSubject>()).set(current.id, { name: one.name, kind: current.kind, id: current.id, same: current.same, topic: true }));
    }
  }
  // A listed name may be somebody's whom the host has by another: a person said so.
  // Where the statement has it written another way than the list, that may be a second one: "James, Walker" the firm beside "Walker James".
  const listed = (name: string) => people.find((each) => nameKey(each.name) === nameKey(name) && (!holds(textKey(text), textKey(name)) || names.every((one) => nameKey(one) !== nameKey(name) || wordsOf(textKey(one)) === wordsOf(textKey(name)))));
  const strange = found.filter((one) => !namesOnly([one], people, things) && !listed(one.name));
  if (apart.length + strange.length > 0) return { refused: unlisted(text, [...settlements.flatMap(({ name }) => (name !== undefined && apart.includes(nameKey(name)) ? [name] : [])), ...strange.map(({ name }) => name)]) };
  for (const { name, ids } of found) {
    const may = [...persons.values()].filter((one) => isAmong(one, ids));
    const those = people.filter((one) => isAmong(one, ids));
    const one = those.find((each) => nameKey(each.name) === nameKey(name)) ?? those[0] ?? listed(name);
    // Where each of them is listed the statement is about them all, and there is nobody to take for another.
    if (one && !one.said && (those.length === 0 || may.some(({ id }) => !people.some((each) => each.id === id)))) return { ask: { name: one.name, given: (those.length === 0 ? [one, ...may] : may).map(({ kind, id }) => ({ kind, id })) } };
  }
  const about: NamedSubject[] = people.map(({ name, kind, id, same }) => ({ name, kind, id, same }));
  for (const ofName of topics.values()) if (ofName.size === 1 && about.length < NAMES_MAX) about.push(...ofName.values());
  return { about };
}

// ---- the host's word

/** `agentId`: the agent that asks; undefined where none does, and the host answers for the team. */
export interface HostSubjects {
  /** What stands for each now, in order, null for one not there for this team; undefined when the host did not say. */
  lookup(teamId: string, agentId: string | undefined, subjects: readonly SubjectRef[]): Promise<(CurrentSubject | null)[] | undefined>;
  /** The names the host knows that stand in the text, each with the ids of all it may be; undefined when the host did not say. `read`: somebody else wrote the text and the agent reads it, so every word that may be somebody counts; without it the text is a statement, and what it names. */
  named(teamId: string, agentId: string | undefined, text: string, read?: boolean): Promise<{ name: string; ids: string[] }[] | undefined>;
}

/** The ids a recall about these names: all that mean them, and those that count as named with them. The service takes 1,000; one left out only finds less. */
export const recallIds = (subjects: readonly CurrentSubject[]) => [...new Set(subjects.flatMap(({ id, same, with: along }) => [id, ...same, ...along]))].slice(0, 1_000);

type Ids = Pick<CurrentSubject, "id" | "same">;
/** Whether the ids are one's, by any of those it has. */
export const isAmong = ({ id, same }: Ids, ids: readonly string[]) => [id, ...same].some((each) => ids.includes(each));
/** Whether everybody the host found named in a text may be one of `people`: a name is another's unless one of these has it, or topics alone. */
export function namesOnly(found: readonly { ids: string[] }[], people: readonly Ids[], topics: readonly Ids[]): boolean {
  const things = new Set(topics.flatMap(({ id, same }) => [id, ...same]));
  return found.every(({ ids }) => people.some((one) => isAmong(one, ids)) || ids.every((id) => things.has(id)));
}

/**
 * The host's word on subjects (`HOST_SUBJECTS_URL`): `POST { teamId,
 * agentId, subjects }`, at most 100 a call, answered `{ subjects: (null | {
 * kind, id, same, with })[] }` in order, or `POST { teamId, agentId, text, read?:
 * true }`, answered `{ named: { name, ids }[] }`, `agentId` left out where no
 * agent asks; one deadline for the whole question. A failure, the deadline, an answer of another shape or
 * one that is not about what was asked, in its place, is no answer to any of it.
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
          // Joined with another it keeps its kind, and the id asked for is among its others.
          else if (isObject(answer) && answer["kind"] === asked[j]!.kind && isId(answer["id"]) && areIds(answer["same"]) && areIds(answer["with"]) && [answer["id"], ...answer["same"]].includes(asked[j]!.id)) out.push({ kind: asked[j]!.kind, id: answer["id"], same: answer["same"], with: answer["with"] });
          else return undefined;
        }
      }
      return out;
    },
    async named(teamId, agentId, text, read) {
      const named = (await askHost(host, { teamId, agentId, text, ...(read ? { read } : {}) }, AbortSignal.timeout(timeoutMs)))?.["named"];
      if (!Array.isArray(named) || !named.every((one) => isObject(one) && nameFrom(one["name"]) !== undefined && areIds(one["ids"]) && one["ids"].length > 0)) return undefined;
      return (named as { name: string; ids: string[] }[]).map(({ name, ids }) => ({ name, ids }));
    },
  };
}
