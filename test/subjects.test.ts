import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHostSubjects, nameKey, standsFor, subjectsOf, type Settlement } from "../src/index.js";
import { startFakeSubjects, type FakeSubjects } from "../src/testing/index.js";

/** Subjects as data, what a name stands for, and the host's port (requirement 0005, SU1–SU4; ADR 0013). */

const ada = { name: "Ada Weber", kind: "person", id: "aWRh" };

describe("a host's list of subjects (requirement 0005, SU1)", () => {
  it("SU1: a list is taken as it is, a topic with its mark; names as written, each entry once", () => {
    const acme = { name: "ACME  GmbH", kind: "company", id: "a_c-1" };
    const move = { name: "The move", kind: "project.v2", id: "bW92ZQ", topic: true };
    expect(subjectsOf([ada, acme, move, ada])).toEqual([ada, acme, move]);
    expect(subjectsOf([])).toEqual([]);
    expect(subjectsOf(Array.from({ length: 500 }, (_, i) => ({ ...ada, id: `n${i}` })))).toHaveLength(500);
  });

  it("negative (SU1): one entry that is none, or more than 500, and nothing of the list counts", () => {
    const bad: unknown[] = [
      null, "Ada", [ada], {}, { ...ada, name: "" }, { ...ada, name: "  " }, { ...ada, name: "x".repeat(201) }, { ...ada, name: 1 }, { ...ada, kind: "Person" }, { ...ada, kind: `p${"x".repeat(64)}` }, { ...ada, kind: "" },
      { ...ada, id: "a b" }, { ...ada, id: "" }, { ...ada, id: "x".repeat(201) }, { ...ada, id: 7 }, { ...ada, topic: false }, { ...ada, topic: "true" }, { ...ada, email: "ada@example.test" }, { kind: ada.kind, id: ada.id },
    ];
    for (const entry of bad) expect(subjectsOf([ada, entry]), JSON.stringify(entry)).toBeNull();
    for (const raw of [undefined, null, ada, "x", Array.from({ length: 501 }, (_, i) => ({ ...ada, id: `n${i}` }))]) expect(subjectsOf(raw)).toBeNull();
  });
});

describe("names (requirement 0005, SU2)", () => {
  it("SU2: names compare by their compatibility form, runs of white space as one, trimmed, in lower case", () => {
    expect(nameKey("  Ａda\u00a0\n WEBER ")).toBe("ada weber");
    expect(nameKey("Ada Weber")).not.toBe(nameKey("Ada-Weber"));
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
    expect(standsFor("Ada", [said("Ada Weber", "a")], now({}))).toEqual({ given: [] });
    expect(standsFor("Ada", [said("Ada", "a"), said("ADA", "b")], now({}))).toEqual({ given: [{ kind: "person", id: "a" }, { kind: "person", id: "b" }] });
    expect(standsFor("Ada", [said("Ada", "a"), said("Ada", null, "u")], now({}))).toEqual({ given: [{ kind: "person", id: "a" }] });
    expect(standsFor("Ada", [said("Ada", "a"), said("Ada", "b")], now({ b: null }))).toEqual({ given: [{ kind: "person", id: "a" }] });
    expect(standsFor("Ada", [said("Ada", "a")], now({ a: null }))).toEqual({ given: [] });
  });

  it("SU3: what a person said once the old one was gone counts alone; one gone since then does not", () => {
    const rows = [said("Ada", "gone"), said("Ada", "b", "u")];
    expect(standsFor("Ada", rows, now({ gone: null }))).toMatchObject({ settled: { id: "b" } });
    expect(standsFor("Ada", [said("Ada", "gone"), said("Ada", null, "u")], now({ gone: null }))).toEqual({ settled: null });
    expect(standsFor("Ada", [said("Ada", "b", "u"), said("Ada", "later")], now({ later: null }))).toEqual({ given: [{ kind: "person", id: "b" }] });
    // Back again, it is one of two.
    expect(standsFor("Ada", rows, now({}))).toEqual({ given: [{ kind: "person", id: "gone" }, { kind: "person", id: "b" }] });
  });

  it("SU3: a topic is nobody: a name it alone stands for is told apart, and it takes nothing from a person of its name", () => {
    expect(standsFor("The move", [said("The move", "m", null, { topic: true })], now({}))).toBe("topic");
    expect(standsFor("The move", [said("The move", "m", null, { topic: true }), said("The move", "a")], now({}))).toMatchObject({ settled: { id: "a" } });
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
    expect(await port({ token: async () => "another-token-that-is-not-the-hosts" }).lookup(TEAM, AGENT, refs)).toBeUndefined();
    const answering = (answer: unknown) => port({ fetch: async () => new Response(JSON.stringify(answer)) });
    const one = { kind: "person", id: "a", same: [], with: [] };
    for (const subjects of [undefined, {}, [], [one, one], ["a"], [{ ...one, kind: "company" }], [{ ...one, id: "a b" }], [{ ...one, same: undefined }], [{ ...one, with: ["a b"] }], [{ ...one, same: "a" }]])
      expect(await answering({ subjects }).lookup(TEAM, AGENT, refs), JSON.stringify(subjects)).toBeUndefined();
    for (const named of [undefined, {}, [null], [{ name: "Ada" }], [{ name: "Ada", ids: [] }], [{ name: "", ids: ["a"] }], [{ name: "Ada", ids: ["a b"] }], [{ name: "Ada", ids: "a" }]])
      expect(await answering({ named }).named(TEAM, AGENT, "Ada"), JSON.stringify(named)).toBeUndefined();
  });
});
