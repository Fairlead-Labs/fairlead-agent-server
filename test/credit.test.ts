import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HAND_OVER } from "../src/index.js";
import { newProfile } from "./support/db.js";
import { call, MODEL, say, startWorld, type World } from "./support/world.js";

/** The coordinator's model calls and the space's credit (requirement 0005, LP3; requirement 0006). */

let w: World;
beforeAll(async () => {
  w = await startWorld();
});
afterAll(async () => {
  await w.close();
});

const PRICE = { input: 2_760_000, cacheRead: 276_000, cacheWrite: 3_450_000, output: 13_800_000 };
const SETTINGS = { name: "Claude Sonnet", provider: "claude-api" as const, model: MODEL, keyName: "anthropic", region: null, project: null, effort: null, cacheWindow: "5m" as const };

describe("the coordinator's credit (requirement 0005)", () => {
  it("LP3: the coordinator's model calls are charged to the space's credit like any agent's and marked `coordinator` in usage", async () => {
    const model = await w.instanceModels.create(SETTINGS, PRICE, w.at.toISOString());
    const { teamId, agent } = await w.team({ name: "Clerk" });
    const profile = newProfile(teamId, { name: "Fairlead", provider: "instance", model: MODEL, instanceModelId: model.id });
    await (await w.profiles(teamId)).insertProfile(profile);
    await w.credit.forTeam(teamId).setOverride(100_000_000, w.at);
    const { agentId: coordinatorId } = await w.coordination.configure(teamId, { enabled: true, profileId: profile.id });

    await w.work.receive({ teamId, agentId: agent.id, sender: "host", userId: null, event: "task.assigned", reference: randomUUID(), body: "{}" });
    w.anthropic.script(call(HAND_OVER, { need: "Book invoice 7", why: "No ledger" }));
    await w.tick();
    const [handOver] = await w.coordination.store.forTeam(teamId).listHandOvers();
    w.anthropic.script(call("answer_hand_over", { handOverId: handOver!.id, outcome: "answered", text: "Use 4400." }), say("Answered.", { input: 2_000, output: 40 }));
    await w.tick();

    const usage = await w.store.forTeam(teamId).listUsage("2026-11-01", "2026-11-30");
    const mine = usage.filter((row) => row.agentId === coordinatorId);
    expect(mine).toEqual([expect.objectContaining({ coordinator: true, runs: 1, inputTokens: 3_000, outputTokens: 60 })]);
    expect(mine[0]!.costMicros).toBeGreaterThan(0);
    expect(usage.filter((row) => row.agentId === agent.id).every((row) => row.coordinator === false)).toBe(true);
    const instance = await w.store.forTeam(teamId).listInstanceUsage("2026-11-01", "2026-11-30");
    expect(instance.filter((row) => row.agentId === coordinatorId)).toEqual([expect.objectContaining({ coordinator: true, instanceModelId: model.id, costMicros: mine[0]!.costMicros })]);
    expect((await w.credit.forTeam(teamId).get(w.at)).spentMicros).toBe(usage.reduce((sum, row) => sum + row.costMicros, 0));
  });
});
