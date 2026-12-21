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
const answers: string[] = [];

beforeAll(async () => {
  w = await startWorld();
  issuer = await startFakeOidcIssuer();
  const verify = createOidcVerifier({ issuer: issuer.url, audience: AUDIENCE, rolesClaim: "groups", adminRole: ADMIN_ROLE });
  const apiWith = (identity: boolean) =>
    createApiApp({
      directory: w.directory,
      verify,
      store: w.store,
      agents: w.agents,
      connections: w.connections,
      sealer: w.sealer,
      work: w.work,
      sessionSettings: w.sessionSettings,
      senders: noSenders,
      instance: { models: w.instanceModels, credit: w.credit, keyNames: ["anthropic-eu", "openai-eu"], identity },
      publicUrl: "http://127.0.0.1:9",
      now: () => w.at,
    });
  app = new Hono();
  app.route("/", apiWith(true));
  noIdentity = new Hono();
  noIdentity.route("/", apiWith(false));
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

  it("IM5: a profile on an instance model holds its name and effort only, showing the model; it changes to another live one and back to the team's own key", async () => {
    const root = await person([ADMIN_ROLE]);
    const { teamId, admin, member } = await team();
    const id = (await request(root, "POST", "/instance-models", sonnet())).body.id as string;
    const profile = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { name: "Fairlead", provider: "instance", instanceModelId: id, effort: "medium" });
    expect(profile).toMatchObject({ status: 201, body: { provider: "instance", instanceModelId: id, model: "claude-sonnet-5-5", effort: "medium", hasApiKey: false, cacheWindow: null } });
    expect((await request(member, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { name: "Mine", provider: "instance", instanceModelId: id })).status).toBe(403);
    const renamed = await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${profile.body.id}`, { version: 1, name: "Ours" });
    expect(renamed.body).toMatchObject({ name: "Ours", instanceModelId: id });
    const own = await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${profile.body.id}`, { version: 2, provider: "claude-api", model: "claude-sonnet-5-5", apiKey: "sk-team-own" });
    expect(own.body).toMatchObject({ provider: "claude-api", instanceModelId: null, hasApiKey: true });
    const back = await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${profile.body.id}`, { version: 3, provider: "instance", instanceModelId: id });
    expect(back.body).toMatchObject({ provider: "instance", instanceModelId: id, hasApiKey: false, model: "claude-sonnet-5-5" });
  });

  it("negative (IM5): with an API key, region, project or cache window, or on a retired or unknown model, a profile on an instance model is 400", async () => {
    const root = await person([ADMIN_ROLE]);
    const { teamId, admin } = await team();
    const id = (await request(root, "POST", "/instance-models", sonnet())).body.id as string;
    const base = { name: "Fairlead", provider: "instance", instanceModelId: id };
    for (const extra of [{ apiKey: "sk-x" }, { region: "eu" }, { project: "p" }, { roleArn: "arn:x" }, { endpoint: "https://x.test" }, { cacheWindow: "1h" }, { instanceModelId: randomUUID() }, { instanceModelId: undefined }])
      expect((await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { ...base, ...extra })).status).toBe(400);
    expect((await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { name: "Claude", provider: "claude-api", model: "m", instanceModelId: id })).status).toBe(400);
    await request(root, "POST", `/instance-models/${id}/retire`);
    expect((await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, base)).status).toBe(400);
  });

  it("RM1: installation admins recommend up to three live models, shown to every user; a retired model is recommended no longer. Negative: a fourth is 409, a team admin recommends none", async () => {
    const root = await person([ADMIN_ROLE]);
    const { admin, member } = await team();
    const ids: string[] = [];
    for (const name of ["Fast", "Balanced", "Thorough", "Fourth"]) ids.push((await request(root, "POST", "/instance-models", sonnet({ name }))).body.id as string);
    expect((await request(root, "GET", "/instance-models")).body.instanceModels.find((m: { id: string }) => m.id === ids[0])).toMatchObject({ recommended: false });
    expect(await request(admin, "PATCH", `/instance-models/${ids[0]}`, { version: 1, recommended: true })).toMatchObject({ status: 403 });
    for (const id of ids.slice(0, 3)) expect(await request(root, "PATCH", `/instance-models/${id}`, { version: 1, recommended: true })).toMatchObject({ status: 200, body: { recommended: true, version: 2 } });
    expect((await request(root, "PATCH", `/instance-models/${ids[0]}`, { version: 2, recommended: "yes" })).status).toBe(400);
    expect(await request(root, "PATCH", `/instance-models/${ids[3]}`, { version: 1, recommended: true })).toMatchObject({ status: 409, body: { error: "Three are recommended already" } });
    // Marked already, it is changed as before; a rename keeps the mark.
    expect((await request(root, "PATCH", `/instance-models/${ids[0]}`, { version: 2, recommended: true, name: "Quick" })).body).toMatchObject({ recommended: true, name: "Quick" });
    const recommended = (who: Person) => request(who, "GET", "/instance-models").then((r) => r.body.instanceModels.filter((m: { recommended: boolean }) => m.recommended).map((m: { id: string }) => m.id).sort());
    expect(await recommended(member)).toEqual(ids.slice(0, 3).sort());
    // Retired, its place is free again.
    expect((await request(root, "POST", `/instance-models/${ids[0]}/retire`)).body).toMatchObject({ recommended: false });
    expect((await request(root, "PATCH", `/instance-models/${ids[3]}`, { version: 1, recommended: true })).status).toBe(200);
    expect((await request(root, "PATCH", `/instance-models/${ids[3]}`, { version: 2, recommended: false })).body).toMatchObject({ recommended: false });
    expect(await recommended(member)).toEqual(ids.slice(1, 3).sort());
    for (const id of ids.slice(1)) await request(root, "POST", `/instance-models/${id}/retire`);
  });

  it("RM2: a team's admins recommend up to three of its profiles, shown to every member. Negative: a fourth is 409, a member recommends none, another team's marks do not count", async () => {
    const { teamId, admin, member } = await team();
    const other = await team();
    const own = (name: string, extra: Record<string, unknown> = {}) => ({ name, provider: "claude-api", model: "claude-sonnet-5-5", apiKey: "sk-team-own", ...extra });
    const ids: string[] = [];
    for (const name of ["A", "B", "C"]) {
      const made = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, own(name, { recommended: true }));
      expect(made).toMatchObject({ status: 201, body: { recommended: true } });
      ids.push(made.body.id as string);
    }
    const plain = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, own("D"));
    expect(plain.body).toMatchObject({ recommended: false });
    expect(await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, own("E", { recommended: true }))).toMatchObject({ status: 409, body: { error: "Three are recommended already" } });
    expect(await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${plain.body.id}`, { version: 1, recommended: true })).toMatchObject({ status: 409 });
    expect((await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${plain.body.id}`, { version: 1, recommended: 1 })).status).toBe(400);
    expect((await request(member, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${plain.body.id}`, { version: 1, recommended: false })).status).toBe(403);
    // A recommended profile renamed keeps its mark; unmarked, another takes its place.
    expect((await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${ids[0]}`, { version: 1, name: "A2" })).body).toMatchObject({ recommended: true, name: "A2" });
    expect((await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${ids[0]}`, { version: 2, recommended: false })).body).toMatchObject({ recommended: false });
    expect((await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${plain.body.id}`, { version: 1, recommended: true })).status).toBe(200);
    const listed = (await request(member, "GET", `/teams/${teamId}/profiles`)).body.profiles as { id: string; recommended: boolean }[];
    expect(listed.filter((p) => p.recommended).map((p) => p.id).sort()).toEqual([ids[1], ids[2], plain.body.id].sort());
    expect((await request(other.admin, "POST", `/organizations/${await w.organizationOf(other.teamId)}/profiles`, own("Theirs", { recommended: true }))).status).toBe(201);
  });

  it("RM3: a member choosing a recommended instance model gets the team's profile on it, made once with the model's name", async () => {
    const root = await person([ADMIN_ROLE]);
    const { teamId, admin, member } = await team();
    const id = (await request(root, "POST", "/instance-models", sonnet({ name: "Balanced" }))).body.id as string;
    await request(root, "PATCH", `/instance-models/${id}`, { version: 1, recommended: true });
    const made = await request(member, "POST", `/teams/${teamId}/profiles/recommended`, { instanceModelId: id });
    expect(made).toMatchObject({ status: 201, body: { name: "Balanced", provider: "instance", instanceModelId: id, model: "claude-sonnet-5-5", hasApiKey: false, recommended: false } });
    expect(await request(admin, "POST", `/teams/${teamId}/profiles/recommended`, { instanceModelId: id })).toMatchObject({ status: 200, body: { id: made.body.id } });
    expect((await request(admin, "GET", `/teams/${teamId}/profiles`)).body.profiles).toHaveLength(1);
    // A profile an admin made on the model is the one answered.
    const second = await team();
    const theirs = await request(second.admin, "POST", `/organizations/${await w.organizationOf(second.teamId)}/profiles`, { name: "Ours", provider: "instance", instanceModelId: id });
    expect(await request(second.member, "POST", `/teams/${second.teamId}/profiles/recommended`, { instanceModelId: id })).toMatchObject({ status: 200, body: { id: theirs.body.id, name: "Ours" } });
    await request(root, "POST", `/instance-models/${id}/retire`);
  });

  it("negative (RM3): a model not recommended, retired or unknown is 404 and makes nothing; without credit 409; another team's member 404; the body names nothing else", async () => {
    const root = await person([ADMIN_ROLE]);
    const { teamId, member } = await team();
    const stranger = await person();
    const plain = (await request(root, "POST", "/instance-models", sonnet())).body.id as string;
    const marked = (await request(root, "POST", "/instance-models", sonnet({ name: "Balanced" }))).body.id as string;
    await request(root, "PATCH", `/instance-models/${marked}`, { version: 1, recommended: true });
    const choose = (who: Person, team: string, body: unknown) => request(who, "POST", `/teams/${team}/profiles/recommended`, body);
    expect(await choose(member, teamId, { instanceModelId: plain })).toMatchObject({ status: 404, body: { error: "Instance model not found" } });
    expect((await choose(member, teamId, { instanceModelId: randomUUID() })).status).toBe(404);
    expect((await choose(member, teamId, { instanceModelId: "x" })).status).toBe(400);
    expect((await choose(member, teamId, {})).status).toBe(400);
    expect(await choose(stranger, teamId, { instanceModelId: marked })).toMatchObject({ status: 404, body: { error: "Team not found" } });
    const poor = await person();
    const poorTeam = (await request(poor, "POST", "/teams", { name: "No credit" })).body.id as string;
    expect(await choose(poor, poorTeam, { instanceModelId: marked })).toMatchObject({ status: 409, body: { error: "No model credit" } });
    await request(root, "POST", `/instance-models/${marked}/retire`);
    expect((await choose(member, teamId, { instanceModelId: marked })).status).toBe(404);
    expect((await request(member, "GET", `/teams/${teamId}/profiles`)).body.profiles).toEqual([]);
    await request(root, "POST", `/instance-models/${plain}/retire`);
  });
});
