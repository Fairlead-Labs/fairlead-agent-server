import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import { costMicros, instanceTargetOf, PostgresInstanceModelStore, type InstanceModelSettings, type Price } from "../src/instance-models.js";
import { database, T0 } from "./support/db.js";

/** Instance models, their prices, the cost of a call and the installation's region (requirement 0006, IM1, IM2, IM9). */

let db: PGlite;
let models: PostgresInstanceModelStore;
beforeAll(async () => {
  db = await database();
  models = new PostgresInstanceModelStore(db);
});

const later = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
const PRICE: Price = { input: 2_760_000, cacheRead: 276_000, cacheWrite: 3_450_000, output: 13_800_000 };
const SONNET: InstanceModelSettings = { name: "Claude Sonnet", provider: "claude-api", model: "claude-sonnet-5-5", keyName: "anthropic", region: null, project: null, effort: null, cacheWindow: "5m" };

describe("the cost of a call (IM1)", () => {
  it("prices uncached input, cache reads, cache writes and output each at their own price, rounded up to a micro-euro", () => {
    // 1,000 input tokens of which 600 read from the cache and 300 written: 100 uncached.
    const usage = { input: 1_000, cachedRead: 600, cacheWrite: 300, output: 50 };
    const exact = (100 * PRICE.input + 600 * PRICE.cacheRead + 300 * PRICE.cacheWrite + 50 * PRICE.output) / 1_000_000;
    expect(costMicros(usage, PRICE)).toBe(Math.ceil(exact));
    expect(costMicros({ input: 1, cachedRead: 0, cacheWrite: 0, output: 0 }, PRICE)).toBe(3);
    expect(costMicros({ input: 0, cachedRead: 0, cacheWrite: 0, output: 0 }, PRICE)).toBe(0);
  });

  it("stays exact past what a float holds", () => {
    const usage = { input: 9_000_000_000, cachedRead: 0, cacheWrite: 0, output: 9_000_000_000 };
    expect(costMicros(usage, { input: 999_999_999, cacheRead: 0, cacheWrite: 0, output: 999_999_999 })).toBe(Number((18_000_000_000n * 999_999_999n) / 1_000_000n));
  });
});

describe("instance models and prices (IM2)", () => {
  it("made with their first price, changed by compare-and-set, retired for good", async () => {
    const made = await models.create(SONNET, PRICE, T0);
    expect(made).toMatchObject({ ...SONNET, retiredAt: null, version: 1, price: { ...PRICE, validFrom: T0 } });
    expect(await models.find(made.id)).toEqual(made);
    expect(await models.update(made.id, 2, { name: "Other" }, later(1))).toBeUndefined();
    const renamed = await models.update(made.id, 1, { name: "Sonnet", effort: "high" }, later(1));
    expect(renamed).toMatchObject({ name: "Sonnet", effort: "high", version: 2 });
    const retired = await models.retire(made.id, later(2));
    expect(retired).toMatchObject({ retiredAt: later(2), version: 3 });
    expect(await models.retire(made.id, later(3))).toBeUndefined();
    expect((await models.list()).map((m) => m.id)).toContain(made.id);
    expect((await models.list({ live: true })).map((m) => m.id)).not.toContain(made.id);
  });

  it("a price applies from its validFrom, the newest row in force; the history stays; a second row at the same start is refused", async () => {
    const made = await models.create(SONNET, PRICE, T0);
    const dearer = { ...PRICE, output: PRICE.output * 2 };
    await models.addPrice(made.id, dearer, later(60));
    expect(await models.priceAt(made.id, later(59))).toEqual({ ...PRICE, validFrom: T0 });
    expect(await models.priceAt(made.id, later(60))).toEqual({ ...dearer, validFrom: later(60) });
    expect((await models.find(made.id, later(30)))!.price).toEqual({ ...PRICE, validFrom: T0 });
    expect(await models.prices(made.id)).toEqual([
      { ...PRICE, validFrom: T0 },
      { ...dearer, validFrom: later(60) },
    ]);
    // A clock behind the one that stamped the first row still prices the call: never free.
    expect(await models.priceAt(made.id, later(-1))).toEqual({ ...PRICE, validFrom: T0 });
    expect(await models.addPrice(made.id, PRICE, later(60))).toBe(false);
  });
});

describe("the installation's region (IM9)", () => {
  const keys = new Map([["anthropic", "k"], ["openai", "k"]]);
  const openai = (region: string | null): InstanceModelSettings => ({ ...SONNET, provider: "openai", keyName: "openai", region, cacheWindow: null });
  const vertex = (region: string): InstanceModelSettings => ({ ...SONNET, provider: "vertex", keyName: null, project: "p", region });

  it("in eu, Vertex AI's eu or a europe- location and OpenAI's EU residency run; with no region every route does", () => {
    for (const model of [vertex("eu"), vertex("europe-west1"), openai("eu")]) expect(instanceTargetOf(model, keys, true, "eu")).toBeDefined();
    for (const model of [SONNET, openai(null), vertex("us-east5")]) expect(instanceTargetOf(model, keys, true)).toBeDefined();
  });

  it("negative: in eu, the Claude API, OpenAI without EU residency and Vertex AI elsewhere have no target", () => {
    for (const model of [SONNET, openai(null), vertex("us-east5"), vertex("global"), vertex("europeish")]) expect(instanceTargetOf(model, keys, true, "eu")).toBeUndefined();
  });
});
