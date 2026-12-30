import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHostSubjects, holds, lookedAt, lookedAtIn, nameKey, readOf, settleNames, settleStatement, standsFor as standsForOf, subjectsOf, textKey, unsettled, type Settlement } from "../src/index.js";
import { startFakeSubjects, type FakeSubjects } from "../src/testing/index.js";

/** Subjects as data, what a name stands for, and the host's port (requirement 0005, SU1–SU4; ADR 0013). */

const ada = { name: "Ada Weber", kind: "person", id: "aWRh" };

describe("a host's list of subjects (requirement 0005, SU1)", () => {
  it("SU1: a list is taken as it is, a topic with its mark; names as written, each entry once", () => {
    const acme = { name: "ACME GmbH", kind: "company", id: "a_c-1" };
    const move = { name: "The move", kind: "project.v2", id: "bW92ZQ", topic: true };
    expect(subjectsOf([ada, acme, move, ada])).toEqual([ada, acme, move]);
    expect(subjectsOf([])).toEqual([]);
    expect(subjectsOf(Array.from({ length: 5_000 }, (_, i) => ({ ...ada, id: `n${i}` })))).toHaveLength(5_000);
  });

  it("SU1: beside subjects a list says which name stands for somebody of whom the host cannot say who, several of a name; the word `unknown` stands in place of a list", () => {
    const list = [ada, { name: "Ada Weber", unclear: "8c1f" }, { name: "Ada Weber", unclear: "77_a-" }];
    expect(subjectsOf([...list, { name: " Ada\u00ad Weber", unclear: "8c1f" }])).toEqual(list);
    // Everybody the host knows by that name, where it says so.
    const known = [{ name: "Ada Weber", unclear: "8c1f", among: ["YWRh"] }, { name: "Ada Weber", unclear: "8c1f", among: Array.from({ length: 100 }, (_, i) => `n${i}`) }];
    expect(subjectsOf(known)).toEqual(known);
    expect(subjectsOf("unknown")).toBe("unknown");
  });

  it("SU1: a name is taken without what cannot be seen in it, and on one line. Negative: one with nothing left is no name", () => {
    for (const name of ["Ada We\u00adber", "\ufeffAda\u200b Weber\u200f", " Ada\r\n\tWeber\n", "Ada\u2028Weber", "Ada\u0000\u0085 Weber"]) expect(subjectsOf([{ ...ada, name }, ada]), JSON.stringify(name)).toEqual([ada]);
    for (const name of ["\u00ad", "\u200b\n\u2060", "\u0000"]) expect(subjectsOf([{ ...ada, name }]), JSON.stringify(name)).toBeNull();
    // Seen by nobody, though Unicode does not count them among the format characters.
    for (const hidden of ["\u034f", "\u115f", "\u17b4", "\u180b", "\u2800", "\u3164", "\ufe0f", "\uffa0", "\u{e0100}"]) {
      expect(subjectsOf([{ ...ada, name: `Ada${hidden} Web${hidden}er${hidden}` }]), hidden.codePointAt(0)!.toString(16)).toEqual([ada]);
      expect(subjectsOf([{ ...ada, name: hidden }])).toBeNull();
    }
  });

  it("negative (SU1): a name is none exactly where nothing is left of it without what is not seen, a set a host can check by itself", () => {
    const wrong: string[] = [];
    for (let code = 0; code <= 0x10ffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const name = String.fromCodePoint(code);
      if ((subjectsOf([{ ...ada, name }]) === null) !== (name.replace(/[\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}\s\u2800]/gu, "") === "")) wrong.push(code.toString(16));
    }
    expect(wrong).toEqual([]);
  });

  it("negative (SU1): one entry that is none, or more than 5,000, and nothing of the list counts", () => {
    const bad: unknown[] = [
      null, "Ada", [ada], {}, { ...ada, name: "" }, { ...ada, name: "  " }, { ...ada, name: "x".repeat(201) }, { ...ada, name: 1 }, { ...ada, kind: "Person" }, { ...ada, kind: `p${"x".repeat(64)}` }, { ...ada, kind: "" },
      { ...ada, id: "a b" }, { ...ada, id: "" }, { ...ada, id: "x".repeat(201) }, { ...ada, id: 7 }, { ...ada, topic: false }, { ...ada, topic: "true" }, { ...ada, email: "ada@example.test" }, { kind: ada.kind, id: ada.id },
      { ...ada, unclear: "x" }, { unclear: "x" }, { name: "Ada", unclear: "" }, { name: "Ada", unclear: "a b" }, { name: "Ada", unclear: true }, { name: "\u00ad", unclear: "x" }, { name: "Ada", unclear: "x", topic: true }, "unknown",
      { name: "Ada", unclear: "x", among: [] }, { name: "Ada", unclear: "x", among: "a" }, { name: "Ada", unclear: "x", among: ["a b"] }, { name: "Ada", unclear: "x", among: null }, { name: "Ada", unclear: "x", among: Array.from({ length: 101 }, (_, i) => `n${i}`) }, { ...ada, among: ["a"] }, { name: "Ada", among: ["a"] },
    ];
    for (const entry of bad) expect(subjectsOf([ada, entry]), JSON.stringify(entry)).toBeNull();
    for (const raw of [undefined, null, ada, "x", "Unknown", Array.from({ length: 5_001 }, (_, i) => ({ ...ada, id: `n${i}` }))]) expect(subjectsOf(raw)).toBeNull();
  });
});

/** As every caller asks: the host's word only on whom `lookedAt` names. */
const standsFor: typeof standsForOf = (name, settlements, now) => standsForOf(name, settlements, (ref) => (lookedAt([name], settlements).some(({ kind, id }) => kind === ref.kind && id === ref.id) ? now(ref) : null));

describe("names (requirement 0005, SU2)", () => {
  it("SU2: names compare by their compatibility form, runs of white space as one, trimmed, in lower case", () => {
    expect(nameKey("  Ａda\u00a0\n WEBER ")).toBe("ada weber");
    // The words alone, as names are found in a text (`holds`).
    for (const name of ["Mr. Müller", "Mr Müller", "Mr. Müller.", "(Mr) Müller"]) expect(nameKey(name), name).toBe("mr müller");
    expect(nameKey("Ada-Weber")).toBe(nameKey("Ada Weber"));
    for (const [one, other] of [["J.P. Weber", "JP Weber"], ["Weber", "Webers"], ["Müller", "Mueller"]] as const) expect(nameKey(one)).not.toBe(nameKey(other));
    expect(nameKey("\u2605"), "a name without a word is itself").toBe("\u2605");
    expect(nameKey("Rene\u00ad\u0301 We\u200bber"), "what cannot be seen makes no other name").toBe(nameKey("René Weber"));
    expect(holds("On Tuesday Ada We\u00adber paid", "Ada Weber")).toBe(true);
    // The last name first is the same name.
    for (const name of ["Weber, Ada", " WEBER ,\u00a0Ada", "Weber,Ada"]) expect(nameKey(name), name).toBe("ada weber");
    expect(nameKey("Weber, Dr. Ada")).toBe("dr ada weber");
    for (const [name, key] of [[",", ","], ["Weber,", "weber"], [", Ada", "ada"], ["Weber, Ada, Bo", "weber ada bo"]] as const) expect(nameKey(name), "no last and first name").toBe(key);
    expect(textKey("Weber, Ada\n has paid"), "a text is no name").toBe("weber, ada has paid");
    expect(holds("On Tuesday \uff21da Weber paid", "Ada Weber"), "in full width").toBe(true);
  });

  const said = (name: string, id: string | null, by: string | null = null, more: object = {}): Settlement => ({ name, subject: id === null ? null : { kind: "person", id }, by, ...more });
  /** What the host answers for an id: another that stands for it, or null. */
  const now = (map: Record<string, string | null>) => (ref: { kind: string; id: string }) => {
    const id = ref.id in map ? map[ref.id]! : ref.id;
    return id === null ? null : { kind: ref.kind, id, same: [], with: [] };
  };

  it("SU3: exactly one subject is settled, however it was written, the one that stands for it now; two that were joined are one", () => {
    expect(standsFor("ada  weber", [said("Ada Weber", "a"), said("Ada Weber", "a"), said("Bo", "b")], now({}))).toEqual({ settled: { kind: "person", id: "a", same: [], with: [] } });
    expect(standsFor("Ada", [said("Ada", "a"), said("Ada", "b")], now({ a: "b" }))).toEqual({ settled: { kind: "person", id: "b", same: [], with: [] } });
    expect(standsFor("Ada", [said("Ada", null, "u")], now({}))).toEqual({ settled: null });
  });

  it("negative (SU3): none, two, one beside a person's *not known*, and one of two the other of which is gone are not settled", () => {
    expect(standsFor("Ada", [said("Ada Weber", "a")], now({}))).toEqual({ given: [], covers: [], nobody: true });
    expect(standsFor("Ada", [said("Ada", "a"), said("ADA", "b")], now({}))).toEqual({ given: [{ kind: "person", id: "a" }, { kind: "person", id: "b" }] });
    expect(standsFor("Ada", [said("Ada", "a"), said("Ada", null, "u")], now({}))).toEqual({ given: [{ kind: "person", id: "a" }] });
    expect(standsFor("Ada", [said("Ada", "a"), said("Ada", "b")], now({ b: null }))).toEqual({ given: [{ kind: "person", id: "a" }] });
    expect(standsFor("Ada", [said("Ada", "a")], now({ a: null }))).toEqual({ given: [], covers: [] });
  });

  it("negative (SU3): one that is gone still counts as one, whatever a person said since: a statement may come from its text", () => {
    const rows = [said("Ada", "gone"), said("Ada", "b", "u")];
    expect(standsFor("Ada", rows, now({ gone: null }))).toEqual({ given: [{ kind: "person", id: "b" }] });
    expect(standsFor("Ada", [said("Ada", "gone"), said("Ada", null, "u")], now({ gone: null }))).toEqual({ given: [], covers: [] });
    expect(standsFor("Ada", [said("Ada", "b", "u"), said("Ada", "later")], now({ later: null }))).toEqual({ given: [{ kind: "person", id: "b" }] });
    // Back again, it is one of two.
    expect(standsFor("Ada", rows, now({}))).toEqual({ given: [{ kind: "person", id: "gone" }, { kind: "person", id: "b" }] });
  });

  it("SU3: a topic is nobody: a name it alone stands for is told apart, and it takes nothing from a person of its name", () => {
    expect(standsFor("The move", [said("The move", "m", null, { topic: true })], now({}))).toBe("topic");
    expect(standsFor("The move", [said("The move", "m", null, { topic: true }), said("The move", "a")], now({}))).toMatchObject({ settled: { id: "a" } });
  });

  /** Somebody of whom the host cannot say who; without a name, the host could not say whom an answer names. */
  const unclear = (id: string, name?: string): Settlement => ({ ...(name ? { name } : {}), unclear: id, by: null });
  const one = { kind: "person", id: "a" };

  it("negative (SU19): a name that somebody unclear has too is not settled, whether the host settled it before or after: it may be another. Nor is any name once the host could not say whom an answer names", () => {
    expect(standsFor("Ada", [said("Ada", "a"), unclear("x", "ADA")], now({}))).toEqual({ given: [one], covers: [] });
    expect(standsFor("Ada", [unclear("x", "Ada"), said("Ada", "a")], now({}))).toEqual({ given: [one], covers: [] });
    expect(standsFor("Ada", [said("Ada", "a"), unclear("u")], now({}))).toEqual({ given: [one], covers: [] });
    expect(standsFor("Ada", [unclear("u"), said("Ada", "a")], now({}))).toEqual({ given: [one], covers: [] });
    expect(standsFor("Ada", [unclear("x", "Ada")], now({}))).toEqual({ given: [], covers: ["x"] });
    expect(standsFor("Ada", [said("Ada", null, "u"), unclear("x", "Ada")], now({}))).toEqual({ given: [], covers: ["x"] });
    expect(standsFor("Ada", [said("Ada", "m", null, { topic: true }), unclear("x", "Ada")], now({})), "no topic alone").toEqual({ given: [], covers: ["x"] });
    expect(standsFor("Ada", [said("Ada", "a"), unclear("x", "Bo")], now({})), "another name's").toMatchObject({ settled: one });
  });

  it("negative (SU20): one the host settled after the call was written is somebody unclear for it, unless it is whom the name stood for already; so is one that is gone, and an answer covers it", () => {
    const late = (id: string, more: object = {}) => said("Ada", id, null, { unread: true, ...more });
    expect(standsFor("Ada", [late("a")], now({}))).toEqual({ given: [], covers: ["person a"] });
    expect(standsFor("Ada", [said("Ada", "a"), late("b")], now({}))).toEqual({ given: [one], covers: ["person b"] });
    expect(standsFor("Ada", [late("b"), said("Ada", "a")], now({ b: null }))).toEqual({ given: [one], covers: ["person b"] });
    expect(standsFor("Ada", [said("Ada", "a"), late("a"), late("b")], now({ b: "a" }))).toMatchObject({ settled: one });
    expect(standsFor("Ada", [said("Ada", "a"), late("b"), said("Ada", "a", "u", { covers: ["person b"] })], now({}))).toMatchObject({ settled: one });
    expect(standsFor("Ada", [late("b"), said("Ada", "a", "u", { covers: ["person b"] })], now({})), "about none it had read").toEqual({ given: [one], covers: [], nobody: true });
    expect(standsFor("Ada", [said("Ada", "a"), late("m", { topic: true })], now({}))).toMatchObject({ settled: one });
    expect(standsFor("Ada", [late("m", { topic: true })], now({})), "a topic it had not read of").toEqual({ given: [], covers: [], nobody: true });
  });

  it("negative (SU21): a name in a text of which the host says who it may be is clear only where that is whom it stands for", () => {
    const among = (...ids: string[]): Settlement => ({ name: "Ada", unclear: "t", among: ids, by: null });
    expect(standsFor("Ada", [said("Ada", "a"), among("a")], now({}))).toMatchObject({ settled: one });
    expect(standsFor("Ada", [said("Ada", "a"), among("a", "b")], now({}))).toEqual({ given: [one], covers: [] });
    expect(standsFor("Ada", [said("Ada", "a"), said("Ada", "m", null, { topic: true }), among("a", "m")], now({})), "a topic is nobody else").toMatchObject({ settled: one });
    expect(standsFor("Ada", [among("a")], now({})), "it settles nothing").toEqual({ given: [], covers: ["t"] });
    expect(standsFor("Ada", [said("Ada", "a"), among("old")], (ref) => ({ ...ref, same: ["old"], with: [] }))).toMatchObject({ settled: one });
    // Settled by a person as somebody the host does not know by that name.
    expect(standsFor("Ada", [unclear("x", "Ada"), said("Ada", "c", "u", { covers: ["x"] }), among("a")], now({}))).toEqual({ given: [{ kind: "person", id: "c" }], covers: [] });
    // Its text is the same and has its word still, but the host knows of a second one by now.
    expect(unsettled([among("a", "b")], [among("a")])).toEqual([among("a", "b")]);
    expect(unsettled([among("a")], [among("a")])).toEqual([]);
  });

  it("negative (SU28): a name in a text that may be the one a name stands for, however it is written there, makes that name unclear unless it can only be that one. Not one that can only be others, nor for a name that stands for nobody", () => {
    const text = (name: string, ...among: string[]): Settlement => ({ name, unclear: "t", among, by: null });
    for (const name of ["Weber, Ada", "Mrs Weber", "A. Weber", "Letter_Weber_Ada.pdf"]) {
      expect(standsFor("Ada Weber", [said("Ada Weber", "a"), text(name, "a", "b")], now({})), name).toEqual({ given: [one], covers: [] });
      expect(standsFor("Ada Weber", [said("Ada Weber", "a"), text(name, "a", "b"), said("Ada Weber", "a", "u", { covers: ["t"] })], now({})), name).toMatchObject({ settled: one });
      expect(standsFor("Ada Weber", [said("Ada Weber", "a"), text(name, "a")], now({})), name).toMatchObject({ settled: one });
    }
    const joined = (ref: { kind: string; id: string }) => ({ kind: ref.kind, id: "a", same: ["old"], with: ["b"] });
    expect(standsFor("Ada Weber", [said("Ada Weber", "a"), text("Mrs Weber", "old", "b")], joined), "by an id that means the same one").toEqual({ given: [one], covers: [] });
    expect(standsFor("Ada Weber", [said("Ada Weber", "a"), text("Mrs Weber", "old", "a")], joined)).toMatchObject({ settled: one });
    for (const other of [text("Weber, Bo", "c"), text("Weber", "firm"), text("Mrs Weber", "b", "c")]) expect(standsFor("Ada Weber", [said("Ada Weber", "a"), other], now({}))).toMatchObject({ settled: one });
    expect(standsFor("Ada Weber", [text("Mrs Weber", "a", "b")], now({}))).toEqual({ given: [], covers: [], nobody: true });
    expect(standsFor("The move", [said("The move", "m", null, { topic: true }), text("Mrs Weber", "m", "b")], now({})), "a topic").toBe("topic");
    expect(standsFor("Ada Weber", [said("Ada Weber", "a"), said("Ada Weber", "m", null, { topic: true }), text("Mrs Weber", "m", "b")], now({})), "a topic of the name").toMatchObject({ settled: one });
  });

  it("negative (SU27): an answer covers the one unclear one that was read, none of several, and one not read only for as long as it is not; the name is settled all the same", () => {
    const late = (id: string): Settlement => ({ ...unclear(id, "Ada"), unread: true });
    const again = (covers: string[]) => said("Ada", "a", "u", { covers });
    expect(standsFor("Ada", [said("Ada", "a"), unclear("x", "Ada"), unclear("y", "Ada")], now({}))).toEqual({ given: [one], covers: [] });
    expect(standsFor("Ada", [unclear("x"), unclear("y", "Ada")], now({}))).toEqual({ given: [], covers: [] });
    expect(standsFor("Ada", [unclear("x"), unclear("y", "Ada"), again([])], now({}))).toEqual({ given: [one], covers: [] });
    expect(standsFor("Ada", [unclear("x"), unclear("y", "Ada"), again(["x"])], now({})), "one is left").toEqual({ given: [one], covers: [] });
    expect(standsFor("Ada", [said("Ada", "a"), late("x")], now({}))).toEqual({ given: [one], covers: ["unread x"] });
    expect(standsFor("Ada", [said("Ada", "a"), unclear("x", "Ada"), late("y")], now({}))).toEqual({ given: [one], covers: ["unread y"] });
    expect(standsFor("Ada", [said("Ada", "a"), late("x"), again(["unread x"])], now({}))).toMatchObject({ settled: one });
    expect(standsFor("Ada", [said("Ada", "a"), late("x"), again(["unread x"]), unclear("x", "Ada")], now({})), "read by now").toEqual({ given: [one], covers: [] });
    expect(standsFor("Ada", [said("Ada", "a"), unclear("x", "Ada"), again(["x"]), late("x")], now({})), "the same text once more").toMatchObject({ settled: one });
    expect(unsettled([unclear("x", "Ada")], [late("x")]), "kept once more when it is read").toHaveLength(1);
  });

  it("negative (SU31): an answer about no unclear one the agent had read, *not known* too, one kept by an earlier version too, and a fact settle nothing: they only add to whom the name may be. Beside the host's word they count as before", () => {
    const [kept, fact] = [(id: string | null, ...covers: string[]) => said("Ada", id, "u", { covers }), said("Ada", "a", null, { covers: [] })];
    for (const covers of [[], ["unread x"], ["person b"], ["from before"]]) {
      expect(standsFor("Ada", [kept("a", ...covers)], now({})), covers.join()).toEqual({ given: [one], covers: [], nobody: true });
      expect(standsFor("Ada", [kept(null, ...covers)], now({})), covers.join()).toEqual({ given: [], covers: [], nobody: true });
    }
    expect(standsFor("Ada", [fact], now({}))).toEqual({ given: [one], covers: [], nobody: true });
    expect(standsFor("Ada", [unclear("x", "Ada"), kept("a", "x"), kept("a")], now({})), "one about a text beside it").toMatchObject({ settled: one });
    expect(standsFor("Ada", [kept("a"), said("Ada", "a")], now({}))).toMatchObject({ settled: one });
    expect(standsFor("Ada", [kept("b"), said("Ada", "a")], now({})), "it may be the other").toEqual({ given: [{ kind: "person", id: "b" }, one] });
    expect(standsFor("Ada", [kept(null), said("Ada", "a")], now({}))).toEqual({ given: [one] });
    // A later unclear one is not covered by an answer that may be about the first text.
    expect(standsFor("Ada", [kept("a"), unclear("x", "Ada")], now({}))).toEqual({ given: [one], covers: [] });
    // A text of which nobody says whom it names need not hold the name.
    expect(standsFor("Ada", [unclear("u")], now({}))).toEqual({ given: [], covers: [] });
    for (const more of [[], [said("Ada", "a")]]) expect(standsFor("Ada", [unclear("u"), kept("a", "u"), ...more], now({}))).toEqual({ given: [one], covers: [] });
    expect(unsettled([said("Ada", "a")], [kept("a"), fact]), "the host's word is kept beside").toHaveLength(1);
    expect(unsettled([fact], [fact])).toEqual([]);
  });

  it("SU27: an answer covers every text that can only mean whoever was answered, by any id they have, whether the name stood for them before or not. Negative: none where it was somebody else or *not known*, nor beside one read that may mean another too, or of which the host does not say whom", () => {
    const text = (id: string, ...among: string[]): Settlement => ({ name: "Ada", unclear: id, among, by: null });
    const joined = (ref: { kind: string; id: string }) => ({ kind: ref.kind, id: ref.id === "old" ? "a" : ref.id, same: ["a", "old"].includes(ref.id) ? ["old"] : [], with: [] });
    const [read, covers] = [[text("t", "a"), text("u", "old"), text("v", "a", "old")], ["only t", "only u", "only v"]];
    const kept = (id: string | null, more: Settlement[] = []) => [...more, ...read, said("Ada", id, "u", { covers })];
    expect(standsFor("Ada", read, joined)).toEqual({ given: [], covers });
    expect(standsFor("Ada", [...read.slice(0, 2), { ...read[2]!, unread: true }], joined), "not read").toEqual({ given: [], covers: ["unread v", "only t", "only u"] });
    for (const before of [[], [said("Ada", "a", null, { covers: [] })], [said("Ada", "a", "u", { covers: [] })]]) {
      expect(standsFor("Ada", [...before, ...read], joined)).toMatchObject({ covers });
      expect(standsFor("Ada", [...kept("a", before), text("w", "a")], joined)).toMatchObject({ settled: one });
    }
    expect(standsFor("Ada", kept("b"), joined)).toMatchObject({ given: [{ kind: "person", id: "b" }] });
    expect(standsFor("Ada", kept(null), joined)).toMatchObject({ given: [] });
    for (const other of [text("w", "a", "b"), unclear("w", "Ada"), unclear("w"), { ...text("w", "a", "b"), name: "Mrs Weber" }, unclear("w", "Ada Weber"), unclear("w", "Mrs ADA")]) expect(standsFor("Ada", kept("a", [other]), joined), JSON.stringify(other)).toHaveProperty("given", [one]);
    const long = (...more: Settlement[]) => [{ ...text("t", "a"), name: "Ada Weber" }, ...more, said("Ada Weber", "a", "u", { covers: ["only t"] })];
    for (const other of ["Weber", "Mrs Weber", "A. WEBER", "Weber, Anna"]) expect(standsFor("Ada Weber", long(unclear("w", other)), joined), other).toHaveProperty("given", [one]);
    for (const other of ["Ada Moss", "Weber GmbH", "support@example.test"]) expect(standsFor("Ada Weber", long(unclear("w", other)), joined), other).toMatchObject({ settled: one });
    // As beside a clear word of the host.
    for (const other of ["support@example.test", "Mrs Weber"]) for (const word of [kept("a", [unclear("w", other)]), [unclear("w", other), said("Ada", "a")]]) expect(standsFor("Ada", word, joined), other).toMatchObject({ settled: one });
    expect(standsFor("Ada", kept("a", [{ ...text("w", "b"), name: "Bo" }]), joined), "another's").toMatchObject({ settled: one });
    expect(standsFor("Ada", [...kept("a"), text("t", "a", "b")], joined), "the host knows more by now").toHaveProperty("given", [one]);
  });

  it("negative (SU29): an answer covers none that was read where the name, one that holds it or it holds, or one the text may mean stood for somebody before: it may be about an earlier text. Where nobody did, it covers the one", () => {
    const [text, may] = [unclear("t", "Ada Weber"), { ...unclear("t", "Ada Weber"), among: ["a", "b"] } as Settlement];
    for (const name of ["Ada Weber", "Weber, Ada", "Dr. Ada Weber", "Ada", "Weber"]) {
      expect(standsFor("Ada Weber", [said(name, "a"), text], now({})), name).toMatchObject({ covers: [] });
      expect(standsFor("Ada Weber", [text, said(name, "a", "u")], now({})), name).toMatchObject({ covers: [] });
    }
    expect(standsFor("Ada Weber", [said("The boss", "a"), may], now({})), "by its id").toEqual({ given: [], covers: ["only t"] });
    expect(standsFor("Ada Weber", [said("The boss", "old"), may, said("Ada Weber", "a", "u", { covers: ["t"] })], (ref) => ({ ...ref, same: ["old"], with: [] })), "by an id that means the same one").toEqual({ given: [one], covers: ["only t"] });
    expect(standsFor("Ada Weber", [said("Ada Weber", "gone"), text], now({ gone: null })), "gone").toEqual({ given: [], covers: [] });
    expect(standsFor("Ada Weber", [said("The boss", "gone"), { ...may, among: ["gone", "b"] } as Settlement], now({ gone: null })), "gone, by its id").toEqual({ given: [], covers: ["only t"] });
    for (const other of [said("Bo Weber", "c"), said("Ada Weber", "m", null, { topic: true }), said("Ada Weber", null, "u")]) expect(standsFor("Ada Weber", [other, may], now({}))).toEqual({ given: [], covers: ["t"] });
    expect(standsFor("Ada Weber", [said("The boss", "a", null, { unread: true }), may], now({})), "not read").toEqual({ given: [], covers: ["t"] });
  });

  it("negative (SU30): while a name stands for nobody an answer covers no text beside another the agent may have meant by it, however it is written there; nor one where whoever was answered was known by another name, or that can only be others", () => {
    const text = (id: string, name: string, ...among: string[]): Settlement => ({ name, unclear: id, ...(among.length > 0 ? { among } : {}), by: null });
    const first = text("t", "Ada Weber", "a", "b");
    for (const other of [text("u", "A. Weber"), text("u", "Mrs Weber", "b", "c")]) expect(standsFor("Ada Weber", [first, other], now({}))).toEqual({ given: [], covers: ["only t"] });
    expect(standsFor("Ada Weber", [text("t", "Ada Weber"), text("u", "Mr Hill", "c")], now({})), "the first may be anybody").toEqual({ given: [], covers: [] });
    expect(standsFor("Ada Weber", [first, text("u", "Mr Hill", "c")], now({})), "others").toEqual({ given: [], covers: ["t"] });
    expect(standsFor("Ada Weber", [first, text("u", "A. Weber"), said("A. Weber", "c", "u", { covers: ["u"] })], now({})), "answered").toEqual({ given: [], covers: ["t"] });
    expect(standsFor("Ada Weber", [first, text("u", "A. Weber"), said("A. Weber", null, "u", { covers: ["u"] })], now({})), "not known").toEqual({ given: [], covers: ["only t"] });

    const answer = (id: string) => said("Ada Weber", id, "u", { covers: ["t"] });
    expect(standsFor("Ada Weber", [text("t", "Weber, Ada"), said("Mrs Weber", "a"), answer("a")], now({}))).toEqual({ given: [one], covers: [] });
    expect(standsFor("Ada Weber", [text("t", "Weber, Ada"), said("Mrs Weber", "old"), answer("a")], (ref) => ({ ...ref, same: ["old"], with: [] })), "by an id that means the same one").toEqual({ given: [one], covers: [] });
    for (const other of [said("Mrs Weber", "b"), said("Mrs Weber", "a", null, { topic: true }), said("Mrs Weber", "a", null, { unread: true })]) expect(standsFor("Ada Weber", [text("t", "Weber, Ada"), other, answer("a")], now({}))).toMatchObject({ settled: one });
    expect(standsFor("Ada Weber", [text("t", "Weber, Ada"), answer("a"), said("Mrs Weber", "a")], now({})), "named after").toMatchObject({ settled: one });
    // Joined at the host since: the answer about the second text may be about whom the first may mean by the old id.
    const joined = (ref: { kind: string; id: string }) => ({ kind: ref.kind, id: ref.id === "old" ? "a" : ref.id, same: ref.id === "h" ? [] : ["old"], with: [] });
    const [old, other] = [text("t", "Ada Weber", "old", "h"), text("u", "Mrs Weber", "a")];
    expect(standsFor("Ada Weber", [old, other], joined)).toEqual({ given: [], covers: ["t"] });
    expect(standsFor("Ada Weber", [old, other, answer("a")], joined)).toEqual({ given: [one], covers: ["only t"] });
    expect(standsFor("Ada Weber", [old, answer("a"), other], joined), "read after").toMatchObject({ settled: one });
    expect(standsFor("Ada Weber", [old, { ...other, unread: true } as Settlement, answer("a")], joined), "not read").toMatchObject({ settled: one });
    // An answer about another name is judged by all ids of whoever was answered, too.
    const mail = [said("The boss", "old"), text("u", "Mrs Weber"), text("t", "Ada Weber"), said("Mrs Weber", "a", "u", { covers: ["u"] })];
    expect(standsFor("Ada Weber", mail, joined)).toEqual({ given: [], covers: [] });
    expect(standsFor("Ada Weber", [first, answer("c")], now({}))).toMatchObject({ covers: ["only t"] });
  });

  it("SU20: a name that stands only beyond what is shown of a text is not read, an unclear one neither. Negative: one that is written otherwise there is", () => {
    const names = [{ name: "Ada Weber", unclear: "x" }, { name: "Bo", unclear: "y" }, { name: "Mrs Hill", unclear: "z" }, { name: "Cy", subject: { kind: "person", id: "c" } }];
    expect(readOf(names, "ada weber wrote. Bo, Cy", 17).map((one) => "unread" in one)).toEqual([false, true, false, true]);
    expect(readOf(names, "ada weber wrote. Bo, Cy", 100)).toEqual(names);
  });

  it("negative (SU27): a longer name that is unclear makes a shorter one of two words or more unclear, not one word of it", () => {
    expect(standsFor("Ada Weber", [said("Ada Weber", "a"), unclear("x", "Dr. ADA Weber")], now({}))).toEqual({ given: [one], covers: [] });
    expect(standsFor("Weber", [said("Weber", "a"), unclear("x", "Dr. Ada Weber")], now({}))).toMatchObject({ settled: one });
  });

  it("negative (SU26): an unclear name of two words or more counts for a longer one that holds it in whole words too. Not a single word, one that is only part of a word, one that can only be whom the longer name stands for, nor for a topic", () => {
    for (const name of ["Dr. Ada Weber", "ADA  Weber (Einkauf)", "Ada Weber-Kunz"]) {
      expect(standsFor(name, [said(name, "a"), unclear("x", "Ada Weber")], now({})), name).toEqual({ given: [one], covers: [] });
      expect(standsFor(name, [unclear("x", "ada weber")], now({})), name).toEqual({ given: [], covers: ["x"] });
      expect(standsFor(name, [said(name, "a"), unclear("x", "Ada Weber"), said(name, "a", "u", { covers: ["x"] })], now({})), name).toMatchObject({ settled: one });
      const among = (...ids: string[]): Settlement => ({ name: "Ada Weber", unclear: "x", among: ids, by: null });
      expect(standsFor(name, [said(name, "a"), among("a")], now({})), name).toMatchObject({ settled: one });
      expect(standsFor(name, [said(name, "a"), among("b")], now({})), name).toEqual({ given: [one], covers: [] });
      expect(standsFor(name, [said(name, "m", null, { topic: true }), unclear("x", "Ada Weber")], now({})), name).toBe("topic");
    }
    expect(standsFor("Ada Weber", [said("Ada Weber", "a"), unclear("x", "Weber"), unclear("y", "Ada")], now({}))).toMatchObject({ settled: one });
    expect(standsFor("Ada Weberling", [said("Ada Weberling", "a"), unclear("x", "Ada Weber")], now({}))).toMatchObject({ settled: one });
  });

  it("SU19: a person's answer covers the unclear ones kept with it: the same subject settles the name, another makes it two. Negative: not one that came later, nor one of an answer about another name; with two of the name an answer covers none", () => {
    const answered = [said("Ada", "a"), unclear("x", "Ada"), said("Ada", "a", "u", { covers: ["x"] })];
    expect(standsFor("Ada", answered, now({}))).toMatchObject({ settled: one });
    expect(standsFor("Ada", [...answered, unclear("x", "Ada")], now({}))).toMatchObject({ settled: one });
    expect(standsFor("Ada", [...answered, unclear("y", "Ada")], now({}))).toEqual({ given: [one], covers: [] });
    expect(standsFor("Ada", [said("Ada", "a"), unclear("x", "Ada"), unclear("y", "Ada"), said("Ada", "a", "u", { covers: ["x"] })], now({})), "it came while the question was open").toEqual({ given: [one], covers: [] });
    expect(standsFor("Ada", [said("Ada", "a"), unclear("x"), said("Bo", "b", "u", { covers: ["x"] })], now({}))).toEqual({ given: [one], covers: [] });
    expect(standsFor("Ada", [said("Ada", "a"), unclear("x", "Ada"), said("Ada", "b", "u", { covers: ["x"] })], now({}))).toEqual({ given: [one, { kind: "person", id: "b" }] });
    expect(standsFor("Ada", [said("Ada", "a"), said("Ada", "b"), unclear("x", "Ada")], now({}))).toEqual({ given: [one, { kind: "person", id: "b" }] });
    expect(standsFor("Ada", [said("Ada", "a"), said("Ada", "b"), unclear("x", "Ada")], now({ b: null })), "one of two is gone").toEqual({ given: [one] });
  });
});

describe("a host's naming together with the server's rules (requirement 0005, SU34)", () => {
  const other = { name: "Ida Weber", kind: "person", id: "aWRh2" };
  const people = [ada, other].map(({ kind, id }) => ({ kind, id, same: [], with: [] }));
  const text = "Ada Weber pays by transfer";
  /** What becomes of the statement about Ada Weber, in a session that names her and in which the agent read a text with these names, by the host's answers alone. */
  const saved = (read: { name: string; ids: string[] }[], found = [{ name: ada.name, ids: [ada.id] }], answers = new Map<string, { kind: string; id: string } | null>()) => {
    const settlements: Settlement[] = [{ name: ada.name, subject: { kind: ada.kind, id: ada.id }, by: null }, ...read.map(({ name, ids }) => ({ name, unclear: "t1", among: ids, by: null }))];
    const asked = [...lookedAt([ada.name], settlements), ...lookedAtIn(text, [ada.name], found, settlements), ...[...answers.values()].filter((one) => one !== null)];
    const now = ({ id }: { id: string }) => (asked.some((one) => one.id === id) ? people.find((one) => one.id === id) ?? null : null);
    const whom = settleNames("remember", [ada.name], settlements, answers, now);
    return "subjects" in whom ? settleStatement(text, [ada.name], whom.subjects, found, settlements, now) : whom;
  };

  it("SU34: whom a statement is saved about follows from the host's answers by exported functions alone. Negative: a name that may be another in a text that was read is asked about, one that is not listed or not known refuses it", () => {
    const about = [{ name: ada.name, kind: ada.kind, id: ada.id, same: [] }];
    expect(saved([])).toEqual({ about });
    expect(saved([{ name: ada.name, ids: [ada.id] }])).toEqual({ about });
    const given = [{ kind: ada.kind, id: ada.id }];
    expect(saved([{ name: "Weber", ids: [ada.id, other.id] }])).toMatchObject({ ask: { name: ada.name, given } });
    expect(saved([{ name: "Weber", ids: [ada.id, other.id] }], undefined, new Map([[nameKey(ada.name), given[0]!]]))).toEqual({ about });
    expect(saved([], [{ name: ada.name, ids: [other.id] }]), "the host knows only another by it").toHaveProperty("ask");
    expect(saved([], [{ name: "Weber", ids: [other.id] }])).toHaveProperty("refused");
    expect(saved([], undefined, new Map([[nameKey(ada.name), null]]))).toHaveProperty("refused");
  });

  it("negative (SU35): two spellings that differ in punctuation alone are one name: whoever it may be, a person is asked once for the statement, and the answer saves it, whichever spelling is listed. The second is neither passed over nor one `about` does not list", () => {
    const [x, y] = [{ kind: "person", id: "x" }, { kind: "person", id: "y" }];
    const now = ({ id }: { id: string }) => ({ kind: "person", id, same: [], with: [] });
    const clear = (name: string, subject: typeof x): Settlement => ({ name, subject, by: null });
    const unclear = (name: string, id: string): Settlement => ({ name, unclear: id, among: ["x", "y"], by: null });
    const save = (name: string, settlements: Settlement[], found: { name: string; ids: string[] }[], said?: typeof x) => {
      const whom = settleNames("remember", [name], settlements, new Map(said ? [[nameKey(name), said]] : []), now);
      return "subjects" in whom ? settleStatement(`${name} pays late`, [name], whom.subjects, found, settlements, now) : whom;
    };
    const both = ["Mr. Müller", "Mr Müller"];
    for (const name of both) {
      for (const [what, settlements, given] of [
        ["each somebody else's", [clear("Mr. Müller", x), clear("Mr Müller", y)], [x, y]],
        ["each unclear", [unclear("Mr. Müller", "t1"), unclear("Mr Müller", "t2")], []],
        ["one unclear", [clear("Mr. Müller", x), unclear("Mr Müller", "t2")], [x]],
      ] as const) {
        // The host has each by its own spelling, one entry for both, or knows only the other one.
        for (const found of [both.map((one) => ({ name: one, ids: ["x", "y"] })), [{ name: "Mr. Müller", ids: ["x", "y"] }], [{ name: "Mr. Müller", ids: ["x"] }]]) {
          expect(save(name, [...settlements], found), `${name}, ${what}`).toMatchObject({ ask: { name, given } });
          for (const said of [x, y]) expect(save(name, [...settlements], found, said), `${name}, ${what}, said ${said.id}`).toEqual({ about: [{ name, ...said, same: [] }] });
        }
      }
    }
    // Both listed in one call may be two, as those that differ in a comma.
    expect(settleNames("remember", both, [clear("Mr. Müller", x), clear("Mr Müller", y)], new Map(), now)).toHaveProperty("refused");
    expect(settleNames("remember", both, both.map((name) => clear(name, x)), new Map(), now)).toMatchObject({ subjects: [{ id: "x" }] });
  });
});

describe("what the host is asked (requirement 0005, SU4)", () => {
  let host: FakeSubjects;
  const [TEAM, AGENT] = ["team-1", "agent-1"];
  const port = (more: Partial<Parameters<typeof createHostSubjects>[0]> = {}) => createHostSubjects({ url: host.url, token: async () => host.token, ...more });
  beforeAll(async () => void (host = await startFakeSubjects()));
  afterAll(() => host.close());
  beforeEach(() => {
    host.mode = "ok";
    host.calls.splice(0);
    host.subjects.splice(0, Infinity, { ...ada, same: ["b2xk"], with: ["YWNtZQ"] }, { name: "ACME", kind: "company", id: "YWNtZQ" });
  });

  it("SU4: ids are looked up in batches of 100, in order, with the one that stands for each now, null for one not there; a text is asked for the names in it", async () => {
    const refs = [{ kind: "person", id: "b2xk" }, ...Array.from({ length: 99 }, (_, i) => ({ kind: "person", id: `none${i}` })), { kind: "company", id: "YWNtZQ" }];
    const found = await port().lookup(TEAM, AGENT, refs);
    expect(found).toHaveLength(101);
    expect(found![0]).toEqual({ kind: "person", id: ada.id, same: ["b2xk"], with: ["YWNtZQ"] });
    expect(found!.slice(1, 100).every((one) => one === null)).toBe(true);
    expect(found![100]).toEqual({ kind: "company", id: "YWNtZQ", same: [], with: [] });
    expect(host.calls.map((c) => [c.authorization, c.body["teamId"], c.body["agentId"], (c.body["subjects"] as unknown[]).length])).toEqual([[`Bearer ${host.token}`, TEAM, AGENT, 100], [`Bearer ${host.token}`, TEAM, AGENT, 1]]);
    expect(await port().named(TEAM, AGENT, "Ada Weber left ACME")).toEqual([{ name: "Ada Weber", ids: [ada.id, "b2xk"] }, { name: "ACME", ids: ["YWNtZQ"] }]);
    expect(await port().lookup(TEAM, AGENT, []), "nothing to ask").toEqual([]);
    expect(host.calls).toHaveLength(3);
    // A text the agent reads is marked, one it states is not.
    await port().named(TEAM, AGENT, "Ada Weber left ACME", true);
    expect(host.calls.slice(2).map((c) => c.body)).toEqual([{ teamId: TEAM, agentId: AGENT, text: "Ada Weber left ACME" }, { teamId: TEAM, agentId: AGENT, text: "Ada Weber left ACME", read: true }]);
  });

  it("negative (SU4): a host that fails, hangs, refuses the token or answers anything else gives no answer at all, never part of one", async () => {
    const refs = [{ kind: "person", id: ada.id }];
    for (const mode of ["fail", "malformed", "hang"] as const) {
      host.mode = mode;
      const asked = port(mode === "hang" ? { timeoutMs: 100 } : {});
      expect(await asked.lookup(TEAM, AGENT, refs), mode).toBeUndefined();
      expect(await asked.named(TEAM, AGENT, "Ada Weber"), mode).toBeUndefined();
    }
    host.mode = "ok";
    // One deadline for the whole question, however many calls it takes.
    let calls = 0;
    const slow = port({ timeoutMs: 400, fetch: async (_url, init) => {
      calls += 1;
      const { subjects } = JSON.parse(init!.body as string) as { subjects: { kind: string; id: string }[] };
      await new Promise((resolve) => setTimeout(resolve, 250));
      init!.signal!.throwIfAborted();
      return new Response(JSON.stringify({ subjects: subjects.map((one) => ({ ...one, same: [], with: [] })) }));
    } });
    expect(await slow.lookup(TEAM, AGENT, Array.from({ length: 101 }, (_, i) => ({ kind: "person", id: `p${i}` })))).toBeUndefined();
    expect(calls).toBe(2);
    expect(await port({ token: async () => "another-token-that-is-not-the-hosts" }).lookup(TEAM, AGENT, refs)).toBeUndefined();
    const answering = (answer: unknown) => port({ fetch: async () => new Response(JSON.stringify(answer)) });
    const one = { kind: "person", id: "a", same: [], with: [] };
    for (const subjects of [undefined, {}, [], [one, one], ["a"], [{ ...one, kind: "company" }], [{ ...one, id: "a b" }], [{ ...one, same: undefined }], [{ ...one, with: ["a b"] }], [{ ...one, same: "a" }]])
      expect(await answering({ subjects }).lookup(TEAM, AGENT, refs), JSON.stringify(subjects)).toBeUndefined();
    // Another than asked for, or another's in its place: whom it means is not said.
    const two = [{ kind: "person", id: "a" }, { kind: "person", id: "b" }];
    const plain = (id: string, same: string[] = []) => ({ kind: "person", id, same, with: [] });
    for (const subjects of [[plain("c"), plain("b")], [plain("c", ["d"]), plain("b")], [plain("b"), plain("a")], [null, plain("a")]]) expect(await answering({ subjects }).lookup(TEAM, AGENT, two), JSON.stringify(subjects)).toBeUndefined();
    expect(await answering({ subjects: [plain("c", ["a"]), null] }).lookup(TEAM, AGENT, two)).toEqual([plain("c", ["a"]), null]);
    for (const named of [undefined, {}, [null], [{ name: "Ada" }], [{ name: "Ada", ids: [] }], [{ name: "", ids: ["a"] }], [{ name: "Ada", ids: ["a b"] }], [{ name: "Ada", ids: "a" }]])
      expect(await answering({ named }).named(TEAM, AGENT, "Ada"), JSON.stringify(named)).toBeUndefined();
  });
});
