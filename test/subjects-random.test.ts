import { expect, it } from "vitest";
import { lookedAt, standsFor, type Settlement } from "../src/index.js";

/**
 * Whom statements are saved about without a question (requirement 0005, SU30;
 * ADR 0013), in sequences of texts, answers and saves drawn with a fixed
 * seed, judged against who was really meant. The host's word is had on those
 * alone whom a caller looks up (`lookedAt`). Sessions in which one of two known
 * limits saves about the wrong one are set aside there: of these this proves nothing.
 */

/** Of a name this short the host mostly says nothing. */
const SHORT = "Weber";
const FULL = ["Ada Weber", "Weber, Ada", "A. Weber", "Mrs Weber", "Dr. Ada Weber", "Dr Ada Weber"];
/** A longer name that one alone has, of a shorter that others have too. */
const LONGER = "Prof. Ada Weber";
/** Whom the host knows, by every name it has them under. */
const PEOPLE: Record<string, string[]> = { a: [...FULL, SHORT, "Ada M. Weber", LONGER], b: [...FULL, SHORT], c: ["A. Weber", "Mrs Weber", SHORT, "Anna Weber"] };
/** One the host joined with another before: a text may have either id. */
const OLD: Record<string, string> = { a: "old" };
const NAMES = [...FULL, SHORT, "Ada M. Weber", LONGER, "Anna Weber"];
/** The two spellings that are one name to the server: last name first, and without the point. */
const plain = (name: string) => (name === "Weber, Ada" ? "Ada Weber" : name === "Dr Ada Weber" ? "Dr. Ada Weber" : name);
/** Names the server takes for one: the same, or one within the other. */
const alike = (one: string, other: string) => plain(one) === plain(other) || ([one, other].every((name) => plain(name).endsWith("Ada Weber")) && [one, other].some((name) => plain(name) === "Ada Weber"));

interface Text {
  who: string;
  /** None: the host cannot say whom the text names. */
  name?: string;
  /** Who it may be by the host's word; one alone and `clear`: the host is certain. */
  among?: string[];
  clear: boolean;
  /** The host says nothing of the name: this server hears of no name there. */
  silent?: true;
}
/** ADR 0013's known limit: the agent wrote another name than the text has, and the host did not say that the text may mean the one whom that name stands for. */
const limit = ({ name, among, clear }: Text, written: string, about: string) => name !== undefined && (clear ? plain(name) !== plain(written) : !alike(name, written) && ![about, OLD[about]].some((id) => id !== undefined && among?.includes(id)));

/** ADR 0013's known limit: the host said nothing of the name in this text, and named it in another the agent read. A text of which it cannot say whom it names is none of these. */
const unsaid = ({ texts, settlements }: Session, { silent, who }: Text, written: string) =>
  silent === true &&
  // Not once a person, or a fact, said that the name may be theirs.
  !settlements.some((one) => "subject" in one && one.covers && one.subject?.id === who && plain(one.name) === plain(written)) &&
  texts.some((one) => !one.silent && one.name !== undefined && alike(one.name, written));

/** Beside the host's certain word: an answer about "Ada Weber" covers a text of "Prof. Ada Weber" too, which that word would have settled by the longer name alone. */
const longer = ({ texts }: Session, written: string) => texts.some(({ name, among }) => name !== undefined && among !== undefined && plain(name) !== plain(written) && alike(name, written));

/** The mulberry32 generator. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};

interface Session {
  texts: readonly Text[];
  settlements: readonly Settlement[];
  log: readonly string[];
  /** The same limit the other way round: an answer for a statement from a text without the host's word was taken to be about one with it. */
  mixed?: boolean;
}
const EMPTY: Session = { texts: [], settlements: [], log: [] };

/** The agent reads a text; `id`: which of theirs the host has for each. */
function read(at: Session, text: Text, id: (who: string) => string): Session {
  const { who, name, clear, among, silent } = text;
  if (silent) return { ...at, texts: [...at.texts, text], log: [...at.log, `text ${at.texts.length}, of ${who}: "${name}", the host says nothing`] };
  const settled: Settlement = name !== undefined && clear ? { name, subject: { kind: "person", id: id(who) }, by: null } : { ...(name === undefined ? {} : { name }), unclear: `t${at.texts.length}`, ...(among ? { among } : {}), by: null };
  return { ...at, texts: [...at.texts, text], settlements: [...at.settlements, settled], log: [...at.log, `text ${at.texts.length}, of ${who}: ${JSON.stringify(settled)}`] };
}

/** The agent reads a fact out of the memory (as the runner keeps its people): no text a statement comes from. */
function recall(at: Session, who: string, name: string): Session {
  const settled: Settlement = { name, subject: { kind: "person", id: who }, covers: [], by: null };
  return { ...at, settlements: [...at.settlements, settled], log: [...at.log, `a fact about ${who}: "${name}"`] };
}

/** The same, had the host given with its id each it says can only be one. */
const certain = (settlements: readonly Settlement[]) =>
  settlements.map((one): Settlement => {
    const ids = "unclear" in one ? new Set(one.among?.map((id) => Object.keys(OLD).find((who) => OLD[who] === id) ?? id)) : undefined;
    return ids?.size === 1 && one.name !== undefined ? { name: one.name, subject: { kind: "person", id: [...ids][0]! }, ...(one.unread ? { unread: one.unread } : {}), by: null } : one;
  });

/** Whom the name stands for. The host's word is had on those alone whom a caller looks up. */
function stand(written: string, settlements: readonly Settlement[]) {
  const asked = new Set(lookedAt([written], settlements).map(({ id }) => id));
  return standsFor(written, settlements, ({ kind, id }) => {
    const [who, old] = Object.entries(OLD).find((pair) => pair.includes(id)) ?? [id];
    return asked.has(id) ? { kind, id: who!, same: old ? [old] : [], with: [] } : null;
  });
}

/** The agent saves something it has from a text, written about this name, and a person who is asked says `said`. `early`: before it had read the last text. */
function save(at: Session, from: number, written: string, said: string | null, early = false): { after: Session; unasked?: true; wrong?: true } {
  const settlements = early ? [...at.settlements.slice(0, -1), { ...at.settlements.at(-1)!, unread: true as const }] : at.settlements;
  const stands = stand(written, settlements);
  if (stands === "topic") throw new Error("no topic here");
  const log = (what: string) => [...at.log, `from ${from} about "${written}": ${what}`];
  if ("settled" in stands) {
    // Not known: nothing is saved.
    if (stands.settled === null) return { after: { ...at, log: log("not saved") } };
    const { id } = stands.settled;
    // Wrong or not by a known limit: never where the host's certain word in place of whom a text of the same name can only mean would have asked.
    if (id !== at.texts[from]!.who && !longer(at, written)) {
      const then = stand(written, certain(settlements));
      if (!(typeof then === "object" && "settled" in then && then.settled?.id === id)) return { after: { ...at, log: log(`${id}, not by the host's certain word`) }, unasked: true, wrong: true };
    }
    return { after: { ...at, log: log(id) }, unasked: true, ...(id !== at.texts[from]!.who && !at.mixed && !unsaid(at, at.texts[from]!, written) && !limit(at.texts[from]!, written, id) ? { wrong: true } : {}) };
  }
  // As an answer is kept (`subjectAnswer`).
  const covers = stands.covers ?? [];
  const kept: Settlement = { name: written, subject: said === null ? null : { kind: "person", id: said }, covers, by: "u" };
  const mixed = at.mixed || (at.texts[from]!.silent === true && covers.some((id) => at.texts.some((one, n) => id === `t${n}` && one.name !== undefined)));
  return { after: { ...at, mixed, settlements: [...at.settlements, kept], log: log(`asked, ${said}, covers ${JSON.stringify(covers)}`) } };
}

/** A session drawn at random: how many saves asked nobody, and what happened up to the first about the wrong one. */
function drawn(seed: number): { unasked: number; wrong: readonly string[] } {
  const next = random(seed);
  const of = <T>(all: readonly T[]) => all[Math.floor(next() * all.length)]!;
  const idOf = (who: string) => (OLD[who] && next() < 0.5 ? OLD[who] : who);
  // Few names in one session, so that they meet.
  const names = [of(NAMES), of(NAMES), of([...FULL, SHORT])];
  const people = Object.keys(PEOPLE).filter((id) => PEOPLE[id]!.some((name) => names.includes(name)));
  let at = EMPTY;
  let unasked = 0;
  for (let step = 0; step < 9; step += 1) {
    if (at.texts.length === 0 || next() < 0.4) {
      const who = of(people);
      const name = of(PEOPLE[who]!.filter((one) => names.includes(one)));
      if (next() < 0.1) {
        at = recall(at, who, name);
        continue;
      }
      const kind = next() < 0.05 ? "unknown" : next() < (name === SHORT ? 0.7 : 0.1) ? "silent" : of(["clear", "unclear", "among"]);
      const among = Object.keys(PEOPLE).filter((id) => PEOPLE[id]!.includes(name)).map(idOf);
      at = read(at, { who, ...(kind === "unknown" ? {} : { name }), clear: kind === "clear", ...(kind === "among" ? { among } : {}), ...(kind === "silent" ? { silent: true } : {}) }, idOf);
      continue;
    }
    // Written before the agent had read the last text, at times.
    const early = at.texts.length > 1 && !at.texts.at(-1)!.silent && at.settlements.at(-1)?.by === null && !("covers" in at.settlements.at(-1)!) && next() < 0.3;
    const from = Math.floor(next() * (at.texts.length - (early ? 1 : 0)));
    const saved = save(at, from, of(names), next() < 0.1 ? null : at.texts[from]!.who, early);
    at = saved.after;
    if (saved.unasked) unasked += 1;
    if (saved.wrong) return { unasked, wrong: [`seed ${seed}`, ...at.log] };
  }
  return { unasked, wrong: [] };
}

it("negative (SU30): in 60,000 sessions of texts in several spellings, with and without whom they may mean, some of whose names the host says nothing of, of recalled facts, answers and saves nothing is saved about the wrong one without a question, but for the known limits", () => {
  let unasked = 0;
  for (let seed = 0; seed < 60_000; seed += 1) {
    const one = drawn(seed);
    expect(one.wrong).toEqual([]);
    unasked += one.unasked;
  }
  expect(unasked, "saves that asked nobody").toBeGreaterThan(15_000);
}, 120_000);

type Kind = [who: string, id?: string | undefined, among?: string[] | undefined, more?: "silent" | "fact" | "unknown"];
const PLAIN: Kind[] = [["a", "a"], ["a", "old"], ["a"], ["b", "b"], ["b"]];
const SILENT = (["a", "b"] as const).map((who): Kind => [who, undefined, undefined, "silent"]);
const FACTS = (["a", "b"] as const).map((who): Kind => [who, undefined, undefined, "fact"]);
const THREE = ["Mrs Weber", "A. Weber", "Ada Weber"];
it.each([
  ["three texts, clear or not, or that can only mean one, each with a name of its own", 3, THREE, [...PLAIN, ["a", undefined, ["a"]], ["b", undefined, ["b"]]], 5_000],
  ["two texts, with whom they may mean too, each with a name of its own", 2, THREE, [...PLAIN, ...[["a"], ["old"], ["a", "b"], ["old", "b"]].map((among): Kind => ["a", undefined, among]), ...[["b"], ["a", "b"], ["old", "b"]].map((among): Kind => ["b", undefined, among])], 5_000],
  ["three texts with one name, of which the host says nothing in some or in all, or not whom one names, and facts", 3, [SHORT, SHORT, SHORT], [...PLAIN, ...SILENT, ...FACTS, ["a", undefined, ["a"]], ["a", undefined, ["old"]], ["b", undefined, ["b"]], ["b", undefined, undefined, "unknown"]], 500],
] as [string, number, string[], Kind[], number][])("negative (SU30): nor in any session of up to %s, of one of two people, and three saves", (_what, most, names, kinds, least) => {
  let unasked = 0;
  const go = (at: Session, saves: number, before = 0): readonly string[] => {
    for (const [who, id, among, more] of saves < 3 && before < most ? kinds : []) {
      const name = names[before]!;
      const next = more === "fact" ? recall(at, who, name) : read(at, { who, ...(more === "unknown" ? {} : { name }), clear: id !== undefined, ...(among ? { among } : {}), ...(more === "silent" ? { silent: true } : {}) }, () => id!);
      const wrong = go(next, saves, before + 1);
      if (wrong.length > 0) return wrong;
    }
    if (saves === 3) return [];
    for (const [from, { who }] of at.texts.entries())
      for (const name of new Set(names)) {
        const saved = save(at, from, name, who);
        if (saved.unasked) unasked += 1;
        const wrong = saved.wrong ? saved.after.log : go(saved.after, saves + 1, before);
        if (wrong.length > 0) return wrong;
      }
    return [];
  };
  expect(go(EMPTY, 0)).toEqual([]);
  expect(unasked, "saves that asked nobody").toBeGreaterThan(least);
}, 120_000);
