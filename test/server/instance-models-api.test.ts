import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiApp } from "../../src/server/api.js";
import { createDirectoryApp } from "../../src/server/directory-api.js";
import { createOidcVerifier } from "../../src/server/oidc.js";
import { noSenders } from "../../src/server/senders.js";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../src/testing/index.js";
import { startWorld, type World } from "../support/world.js";

/**
 * Instance models through the API (requirement 0006, IM4, IM5): a real
 * loopback OIDC issuer and PGlite; the installation's keys are named
 * `anthropic-eu` and `openai-eu`, their values never in the API.
 */

const AUDIENCE = "https://agents.example.test";
const ADMIN_ROLE = "agent-server-admin";
let w: World;
let issuer: FakeOidcIssuer;
let app: Hono;
/** The same API on an installation without a cloud identity. */
let noIdentity: Hono;
let inEu: Hono;
const answers: string[] = [];

beforeAll(async () => {
  w = await startWorld();
  issuer = await startFakeOidcIssuer();
  const verify = createOidcVerifier({ issuer: issuer.url, audience: AUDIENCE, rolesClaim: "groups", adminRole: ADMIN_ROLE });
  const apiWith = (identity: boolean, region?: "eu") =>
    createApiApp({
      directory: w.directory,
      verify,
      store: w.store,
      agents: w.agents,
      connections: w.connections,
      sealer: w.sealer,
      work: w.work,
      senders: noSenders,
      instance: { models: w.instanceModels, credit: w.credit, keyNames: ["anthropic-eu", "openai-eu"], identity, ...(region ? { region } : {}) },
      publicUrl: "http://127.0.0.1:9",
      now: () => w.at,
    });
  app = new Hono();
  app.route("/", apiWith(true));
  noIdentity = new Hono();
  noIdentity.route("/", apiWith(false));
  inEu = new Hono();
  inEu.route("/", apiWith(true, "eu"));
  app.route("/", createDirectoryApp({ directory: w.directory, verify, teamCreation: "users" }));
});
afterAll(async () => {
  await issuer.close();
  await w.close();
});

interface Person {
  token: string;
  id: string;
}
async function request(who: Person | undefined, method: string, path: string, body?: unknown, on = app) {
  const response = await on.request(path, {
    method,
    headers: { ...(who ? { Authorization: `Bearer ${who.token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  answers.push(text);
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}
async function person(groups: string[] = []): Promise<Person> {
  const token = issuer.token({ sub: randomUUID(), aud: AUDIENCE, email: `${randomUUID()}@example.test`, email_verified: true, groups });
  return { token, id: (await request({ token, id: "" }, "GET", "/me")).body.user.id };
}
async function team() {
  const [admin, member] = [await person(), await person()];
  const teamId = (await request(admin, "POST", "/teams", { name: "Finance" })).body.id as string;
  await request(admin, "POST", `/teams/${teamId}/members`, { userId: member.id, role: "member" });
  // Credit, so its profiles may name an instance model (requirement 0006, CR5).
  await w.credit.forTeam(teamId).setOverride(5_000_000, w.at);
  return { teamId, admin, member };
}

const PRICE = { input: 2_760_000, cacheRead: 276_000, cacheWrite: 3_450_000, output: 13_800_000 };
const sonnet = (extra: Record<string, unknown> = {}) => ({ name: "Claude Sonnet", provider: "claude-api", model: "claude-sonnet-5-5", keyName: "anthropic-eu", price: PRICE, ...extra });

describe("instance models (requirement 0006)", () => {
  it("IM4: installation admins keep the models and their prices; every signed-in user lists the live ones with their price, never a key's name", async () => {
    const root = await person([ADMIN_ROLE]);
    const { admin, member } = await team();
    const made = await request(root, "POST", "/instance-models", sonnet());
    expect(made).toMatchObject({ status: 201, body: { name: "Claude Sonnet", keyName: "anthropic-eu", cacheWindow: "5m", version: 1, price: { ...PRICE, validFrom: w.at.toISOString() } } });
    const id = made.body.id as string;
    const vertex = await request(root, "POST", "/instance-models", { name: "Claude on Vertex", provider: "vertex", model: "claude-opus-5-5", project: "installation-models", region: "eu", price: PRICE });
    expect(vertex).toMatchObject({ status: 201, body: { keyName: null, project: "installation-models" } });
    const openai = await request(root, "POST", "/instance-models", { name: "Sol", provider: "openai", model: "gpt-6.1-sol", keyName: "openai-eu", region: "eu", price: PRICE });
    expect(openai).toMatchObject({ status: 201, body: { cacheWindow: null, region: "eu" } });

    const renamed = await request(root, "PATCH", `/instance-models/${id}`, { version: 1, name: "Sonnet", effort: "high" });
    expect(renamed.body).toMatchObject({ name: "Sonnet", effort: "high", version: 2 });
    expect((await request(root, "PATCH", `/instance-models/${id}`, { version: 1, name: "Late" })).status).toBe(409);

    w.advance(60_000);
    const later = new Date(w.at.getTime() + 3_600_000).toISOString();
    expect((await request(root, "POST", `/instance-models/${id}/prices`, { ...PRICE, output: PRICE.output * 2, validFrom: later })).status).toBe(201);
    expect((await request(root, "GET", `/instance-models/${id}/prices`)).body.prices.map((p: { validFrom: string }) => p.validFrom)).toEqual([made.body.price.validFrom, later]);

    for (const who of [admin, member]) {
      const listed = await request(who, "GET", "/instance-models");
      const mine = listed.body.instanceModels.find((m: { id: string }) => m.id === id);
      expect(mine).toMatchObject({ name: "Sonnet", provider: "claude-api", model: "claude-sonnet-5-5", price: PRICE });
      expect(mine).not.toHaveProperty("keyName");
      expect(JSON.stringify(listed.body)).not.toMatch(/anthropic-eu|openai-eu|installation-models/);
    }
    expect((await request(root, "POST", `/instance-models/${id}/retire`)).body).toMatchObject({ retiredAt: w.at.toISOString() });
    for (const [method, path, body] of [
      ["POST", `/instance-models/${id}/retire`, undefined],
      ["PATCH", `/instance-models/${id}`, { version: 3, name: "Again" }],
      ["POST", `/instance-models/${id}/prices`, PRICE],
    ] as const)
      expect(await request(root, method, path, body)).toMatchObject({ status: 409, body: { error: "Instance model retired" } });
    expect((await request(root, "GET", `/instance-models/${id}/prices`)).status).toBe(200);
    expect((await request(member, "GET", "/instance-models")).body.instanceModels.map((m: { id: string }) => m.id)).not.toContain(id);
    expect((await request(root, "GET", "/instance-models")).body.instanceModels.map((m: { id: string }) => m.id)).toContain(id);
  });

  it("negative (IM4): a team admin manages nothing; a key not configured, a route's missing project or location, Vertex AI without the installation's identity, a price below zero or one starting in the past is 400", async () => {
    const root = await person([ADMIN_ROLE]);
    const { admin } = await team();
    const id = (await request(root, "POST", "/instance-models", sonnet())).body.id as string;
    for (const [method, path, body] of [
      ["POST", "/instance-models", sonnet()],
      ["PATCH", `/instance-models/${id}`, { version: 1, name: "Mine" }],
      ["POST", `/instance-models/${id}/retire`, undefined],
      ["GET", `/instance-models/${id}/prices`, undefined],
      ["POST", `/instance-models/${id}/prices`, PRICE],
    ] as const)
      expect(await request(admin, method, path, body)).toMatchObject({ status: 403, body: { error: "Installation admin required" } });
    for (const given of [
      sonnet({ keyName: "not-configured" }),
      sonnet({ keyName: undefined }),
      sonnet({ region: "eu" }),
      sonnet({ cacheWindow: "2h" }),
      sonnet({ price: { ...PRICE, output: -1 } }),
      sonnet({ price: { input: 1 } }),
      sonnet({ provider: "bedrock" }),
      { name: "Vertex", provider: "vertex", model: "claude-opus-5-5", region: "eu", price: PRICE },
      { name: "Vertex", provider: "vertex", model: "claude-opus-5-5", project: "p", region: "eu", keyName: "anthropic-eu", price: PRICE },
      { name: "Sol", provider: "openai", model: "gpt-6.1-sol", keyName: "openai-eu", region: "us", price: PRICE },
    ])
      expect((await request(root, "POST", "/instance-models", given)).status).toBe(400);
    const vertex = { name: "Vertex", provider: "vertex", model: "claude-opus-5-5", project: "p", region: "eu", price: PRICE };
    expect((await request(root, "POST", "/instance-models", vertex, noIdentity)).status).toBe(400);
    expect((await request(root, "POST", "/instance-models", vertex)).status).toBe(201);
    expect((await request(root, "POST", `/instance-models/${id}/prices`, { ...PRICE, validFrom: new Date(w.at.getTime() - 1).toISOString() })).status).toBe(400);
    const start = new Date(w.at.getTime() + 60_000).toISOString();
    expect((await request(root, "POST", `/instance-models/${id}/prices`, { ...PRICE, validFrom: start })).status).toBe(201);
    expect(await request(root, "POST", `/instance-models/${id}/prices`, { ...PRICE, validFrom: start })).toMatchObject({ status: 409, body: { error: "A price starts then already" } });
    expect((await request(root, "PATCH", `/instance-models/${id}`, { version: 1, keyName: "not-configured" })).status).toBe(400);
    expect((await request(root, "PATCH", `/instance-models/${randomUUID()}`, { version: 1, name: "X" })).status).toBe(404);
    expect(answers.join("\n")).not.toContain("sk-");
  });

  it("IM9: an installation in eu makes only the routes that keep the data there; negative: the Claude API, OpenAI without EU residency and Vertex AI outside Europe are 400 and named", async () => {
    const root = await person([ADMIN_ROLE]);
    const vertex = (region: string) => ({ name: "Vertex", provider: "vertex", model: "claude-opus-5-5", project: "p", region, price: PRICE });
    const sol = (extra: Record<string, unknown> = {}) => ({ name: "Sol", provider: "openai", model: "gpt-6.1-sol", keyName: "openai-eu", price: PRICE, ...extra });
    for (const given of [vertex("eu"), vertex("europe-west4"), sol({ region: "eu" })]) expect((await request(root, "POST", "/instance-models", given, inEu)).status).toBe(201);
    for (const given of [sonnet(), sol(), vertex("us-east5"), vertex("global")])
      expect(await request(root, "POST", "/instance-models", given, inEu)).toMatchObject({ status: 400, body: { error: "Route outside the installation's region (eu)" } });
  });

  it("IM5: a profile on an instance model holds its name and effort only, showing the model; it changes to another live one and back to the team's own key", async () => {
    const root = await person([ADMIN_ROLE]);
    const { teamId, admin, member } = await team();
    const id = (await request(root, "POST", "/instance-models", sonnet())).body.id as string;
    const profile = await request(admin, "POST", `/teams/${teamId}/profiles`, { name: "Fairlead", provider: "instance", instanceModelId: id, effort: "medium" });
    expect(profile).toMatchObject({ status: 201, body: { provider: "instance", instanceModelId: id, model: "claude-sonnet-5-5", effort: "medium", hasApiKey: false, cacheWindow: null } });
    expect((await request(member, "POST", `/teams/${teamId}/profiles`, { name: "Mine", provider: "instance", instanceModelId: id })).status).toBe(403);
    const renamed = await request(admin, "PATCH", `/teams/${teamId}/profiles/${profile.body.id}`, { version: 1, name: "Ours" });
    expect(renamed.body).toMatchObject({ name: "Ours", instanceModelId: id });
    const own = await request(admin, "PATCH", `/teams/${teamId}/profiles/${profile.body.id}`, { version: 2, provider: "claude-api", model: "claude-sonnet-5-5", apiKey: "sk-team-own" });
    expect(own.body).toMatchObject({ provider: "claude-api", instanceModelId: null, hasApiKey: true });
    const back = await request(admin, "PATCH", `/teams/${teamId}/profiles/${profile.body.id}`, { version: 3, provider: "instance", instanceModelId: id });
    expect(back.body).toMatchObject({ provider: "instance", instanceModelId: id, hasApiKey: false, model: "claude-sonnet-5-5" });
  });

  it("negative (IM5): with an API key, region, project or cache window, or on a retired or unknown model, a profile on an instance model is 400", async () => {
    const root = await person([ADMIN_ROLE]);
    const { teamId, admin } = await team();
    const id = (await request(root, "POST", "/instance-models", sonnet())).body.id as string;
    const base = { name: "Fairlead", provider: "instance", instanceModelId: id };
    for (const extra of [{ apiKey: "sk-x" }, { region: "eu" }, { project: "p" }, { roleArn: "arn:x" }, { endpoint: "https://x.test" }, { cacheWindow: "1h" }, { instanceModelId: randomUUID() }, { instanceModelId: undefined }])
      expect((await request(admin, "POST", `/teams/${teamId}/profiles`, { ...base, ...extra })).status).toBe(400);
    expect((await request(admin, "POST", `/teams/${teamId}/profiles`, { name: "Claude", provider: "claude-api", model: "m", instanceModelId: id })).status).toBe(400);
    await request(root, "POST", `/instance-models/${id}/retire`);
    expect((await request(admin, "POST", `/teams/${teamId}/profiles`, base)).status).toBe(400);
  });
});
