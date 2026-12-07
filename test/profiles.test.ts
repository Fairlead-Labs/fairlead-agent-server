import { describe, expect, it } from "vitest";
import { modelTargetOf, type ProfileSettings } from "../src/profiles.js";

const NONE = { effort: null, cacheWindow: null, region: null, project: null, roleArn: null, endpoint: null, tenantId: null, clientId: null, instanceModelId: null, recommended: false, limits: { steps: 30, inputTokens: 300_000, runsPerTrigger: 10 } };

describe("a profile's model target (requirement 0001, *Model profiles*)", () => {
  it("MP-AC1: another provider in Anthropic's Messages format runs at its own address with its key", () => {
    const profile: ProfileSettings = { ...NONE, name: "Other provider", provider: "anthropic-compatible", model: "example-model-4", endpoint: "https://models.example.net/anthropic" };
    expect(modelTargetOf(profile, "sk-other")).toEqual({ provider: "claude-api", model: "example-model-4", apiKey: "sk-other", baseUrl: "https://models.example.net/anthropic" });
  });

  it("MP-AC1, negative: without a key or an address there is no target", () => {
    const profile: ProfileSettings = { ...NONE, name: "Other provider", provider: "anthropic-compatible", model: "example-model-4", endpoint: "https://models.example.net/anthropic" };
    expect(modelTargetOf(profile, undefined)).toBeUndefined();
    expect(modelTargetOf({ ...profile, endpoint: null }, "sk-other")).toBeUndefined();
  });
});
