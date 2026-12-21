import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApiApp } from "../../src/server/api.js";
import { createDirectoryApp } from "../../src/server/directory-api.js";
import { createOidcVerifier } from "../../src/server/oidc.js";
import { hostIdentitySender, hostTokenSender, type TriggerSenders } from "../../src/server/senders.js";
import { startFakeMcp, startFakeOidcIssuer, type FakeMcp, type FakeOidcIssuer } from "../../src/testing/index.js";
import { call as toolCall, HOST_TOKEN, say, startWorld, type World } from "../support/world.js";

/**
 * The server's API as the entry point mounts it (requirement 0004,
 * AS1–AS7, AS11; requirement 0002, HK5): a real loopback OIDC issuer,
 * PGlite, the runner over a fake Anthropic API, and fake MCP services with
 * their own authorization servers.
 */

const AUDIENCE = "https://agents.example.test";
const PUBLIC_URL = "http://127.0.0.1:9";
const CANARY = `canary-${randomUUID()}`;
let w: World;
let issuer: FakeOidcIssuer;
let app: Hono;
let services: FakeMcp[] = [];

const appWith = (senders: TriggerSenders, corsOrigins?: string[]) => {
  const verify = createOidcVerifier({ issuer: issuer.url, audience: AUDIENCE, rolesClaim: "groups", adminRole: "agent-server-admin" });
  const composed = new Hono();
  composed.route("/", createApiApp({ directory: w.directory, verify, store: w.store, agents: w.agents, connections: w.connections, sealer: w.sealer, work: w.work, sessionSettings: w.sessionSettings, senders, publicUrl: PUBLIC_URL, now: () => w.at, ...(corsOrigins ? { corsOrigins } : {}) }));
  composed.route("/", createDirectoryApp({ directory: w.directory, verify, teamCreation: "users" }));
  return composed;
};

beforeAll(async () => {
  w = await startWorld();
  issuer = await startFakeOidcIssuer();
  app = appWith(hostTokenSender(HOST_TOKEN));
});
afterAll(async () => {
  await Promise.all(services.map((s) => s.close()));
  await issuer.close();
  await w.close();
});
beforeEach(async () => {
  for (const { id } of await w.directory.allTeams())
    for (const run of await w.store.forTeam(id).listRuns({ states: ["queued", "working", "input_required", "auth_required"] })) await w.work.stopRun(id, run.id);
  w.anthropic.reset();
  w.anthropic.requests.splice(0);
});

interface Person {
  token: string;
  id: string;
}
const responses: string[] = [];
async function request(who: Person | string | undefined, method: string, path: string, body?: unknown, on = app) {
  const token = typeof who === "string" ? who : who?.token;
  const response = await on.request(path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  responses.push(text);
  let parsed: any = text;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    // a text answer
  }
  return { status: response.status, body: parsed };
}
async function person(claims: Record<string, unknown> = {}): Promise<Person> {
  const token = issuer.token({ sub: randomUUID(), aud: AUDIENCE, email: `${randomUUID()}@example.test`, email_verified: true, groups: [], ...claims });
  return { token, id: (await request(token, "GET", "/me")).body.user.id };
}
/** A team with an admin and a member, made through the API. */
async function team() {
  const [admin, member, outsider] = [await person(), await person(), await person()];
  const teamId = (await request(admin, "POST", "/teams", { name: "Finance" })).body.id as string;
  expect((await request(admin, "POST", `/teams/${teamId}/members`, { userId: member.id, role: "member" })).status).toBe(204);
  return { teamId, admin, member, outsider };
}
const claudeProfile = (extra: Record<string, unknown> = {}) => ({ name: "Claude", provider: "claude-api", model: "claude-sonnet-5-5", apiKey: w.anthropic.apiKey, ...extra });
async function service(options: Parameters<typeof startFakeMcp>[0]) {
  const started = await startFakeMcp(options);
  services.push(started);
  return started;
}

describe("managing agents, profiles and connections (requirement 0004)", () => {
  it("AS1: a team's admins keep its agents, profiles and connections; a member reads the agents, the team's profiles and the connections; secrets are write-only", async () => {
    const { teamId, admin, member, outsider } = await team();
    const profile = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, claudeProfile({ apiKey: `sk-${CANARY}` }));
    expect(profile).toMatchObject({ status: 201, body: { name: "Claude", hasApiKey: true } });
    const agent = await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk", profileId: profile.body.id, limits: { steps: 50, inputTokens: null }, timeZone: "Europe/Berlin", language: "de" });
    expect(agent).toMatchObject({ status: 201, body: { name: "Clerk", personal: false, limits: { steps: 50, inputTokens: null }, effective: { limits: { steps: 30, inputTokens: 300_000, runsPerTrigger: 10 } }, timeZone: "Europe/Berlin", language: "de" } });
    const connection = await request(admin, "POST", `/teams/${teamId}/connections`, { name: "crm", url: "https://crm.example.test/mcp", auth: "oauth", oauthClient: { clientId: "agents", clientSecret: `cs-${CANARY}` } });
    expect(connection).toMatchObject({ status: 201, body: { name: "crm", oauthClientId: "agents" } });
    expect((await request(member, "GET", `/teams/${teamId}/agents`)).body.agents.map((a: { id: string }) => a.id)).toEqual([agent.body.id]);
    expect((await request(member, "GET", `/teams/${teamId}/connections`)).status).toBe(200);
    expect((await request(member, "GET", `/teams/${teamId}/profiles`)).body.profiles).toEqual([expect.objectContaining({ hasApiKey: true })]);
    expect(JSON.stringify((await request(member, "GET", `/teams/${teamId}/profiles`)).body)).not.toMatch(/"apiKey"/);
    const changed = await request(admin, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 1, playbook: "Book to cost centre 4711." });
    expect(changed).toMatchObject({ status: 200, body: { version: 2, playbook: "Book to cost centre 4711." } });
    // AS25, negative: asking the owners is no setting; a body that switches it off changes nothing and no agent names it.
    const quiet = await request(admin, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 2, askOwners: false });
    expect(quiet.status).toBe(200);
    expect(quiet.body).not.toHaveProperty("askOwners");
    expect((await request(admin, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 1, name: "Stale" })).status).toBe(409);
    expect((await request(admin, "DELETE", `/organizations/${await w.organizationOf(teamId)}/profiles/${profile.body.id}`)).status).toBe(409);
    expect(responses.join("\n")).not.toContain(CANARY);

    // Negative: a member writes nothing of the team's; a non-member sees nothing.
    expect((await request(member, "POST", `/teams/${teamId}/agents`, { name: "Mine?" })).status).toBe(403);
    expect((await request(member, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 2, name: "X" })).status).toBe(403);
    expect((await request(member, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, claudeProfile())).status).toBe(403);
    expect((await request(member, "POST", `/teams/${teamId}/connections`, { name: "x", url: "https://x.example.test/mcp", auth: "key" })).status).toBe(403);
    expect((await request(member, "GET", `/teams/${teamId}/usage`)).status).toBe(403);
    for (const [method, path] of [
      ["GET", `/teams/${teamId}/agents`],
      ["GET", `/teams/${teamId}/agents/${agent.body.id}`],
      ["GET", `/teams/${teamId}/profiles`],
      ["GET", `/teams/${teamId}/connections`],
      ["GET", `/teams/${teamId}/sessions`],
      ["GET", `/teams/${teamId}/questions`],
      ["POST", `/teams/${teamId}/agents/${agent.body.id}/pause`],
      ["POST", `/teams/${teamId}/agents/${agent.body.id}/sessions`],
    ] as const)
      expect((await request(outsider, method, path, method === "POST" ? { message: "hi" } : undefined)).status, `${method} ${path}`).toBe(404);
    expect((await request(undefined, "GET", `/teams/${teamId}/agents`)).status).toBe(401);
  });

  it("negative (AS1): invalid settings are 400: a limit out of range, an unknown time zone, a connection name or address that is not one, another team's profile", async () => {
    const { teamId, admin } = await team();
    const other = await team();
    const foreign = await request(other.admin, "POST", `/organizations/${await w.organizationOf(other.teamId)}/profiles`, claudeProfile());
    for (const body of [
      { name: "A", limits: { steps: 0 } },
      { name: "A", limits: { inputTokens: 1e12 } },
      { name: "A", timeZone: "Mars/Olympus" },
      { name: "" },
      { name: "A", defaultOwnerUserIds: [other.admin.id] },
    ])
      expect((await request(admin, "POST", `/teams/${teamId}/agents`, body)).status, JSON.stringify(body)).toBe(400);
    expect((await request(admin, "POST", `/teams/${teamId}/agents`, { name: "A", profileId: foreign.body.id })).body).toEqual({ error: "Unknown profile" });
    for (const body of [
      { name: "Bad Name", url: "https://x.example.test/mcp", auth: "key" },
      { name: "ask_person", url: "http://x.example.test/mcp", auth: "key" },
      { name: "crm", url: "https://x.example.test/mcp#frag", auth: "key" },
      { name: "crm", url: "https://x.example.test/mcp", auth: "password" },
    ])
      expect((await request(admin, "POST", `/teams/${teamId}/connections`, body)).status, JSON.stringify(body)).toBe(400);
    expect((await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, claudeProfile({ provider: "gemini" }))).status).toBe(400);
  });

  it("AS24: another provider in Anthropic's Messages format is kept with its https address and key; its cache window is none", async () => {
    const { teamId, admin } = await team();
    const other = { name: "Other provider", provider: "anthropic-compatible", model: "example-model-4", endpoint: "https://models.example.net/anthropic", apiKey: `sk-${CANARY}` };
    const made = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, other);
    expect(made).toMatchObject({ status: 201, body: { provider: "anthropic-compatible", model: "example-model-4", endpoint: "https://models.example.net/anthropic", cacheWindow: null, hasApiKey: true } });
    expect(JSON.stringify(made.body)).not.toContain(CANARY);
    for (const endpoint of [
      undefined,
      null,
      "http://models.example.net/anthropic",
      "https://user:pass@models.example.net/anthropic",
      "https://models.example.net/anthropic?x=1",
      "https://models.example.net/anthropic#frag",
      "models.example.net/anthropic",
    ])
      expect((await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { ...other, endpoint })).status, String(endpoint)).toBe(400);
    for (const extra of [{ region: "eu" }, { project: "p" }, { roleArn: "arn:aws:iam::1:role/r" }, { tenantId: "t", clientId: "c" }, { cacheWindow: "1h" }])
      expect((await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { ...other, ...extra })).status, JSON.stringify(extra)).toBe(400);
    expect((await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${made.body.id}`, { version: 1, endpoint: "http://models.example.net/anthropic" })).status).toBe(400);
    expect((await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${made.body.id}`, { version: 1, endpoint: "https://models.example.net/anthropic/" })).body).toMatchObject({ endpoint: "https://models.example.net/anthropic", version: 2 });
    // A pasted request address keeps only the base: `/v1/messages` is the adapter's.
    const pasted = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { ...other, endpoint: "https://models.example.net/anthropic/v1/messages" });
    expect(pasted.body).toMatchObject({ endpoint: "https://models.example.net/anthropic" });
  });

  it("negative (AS24): a stored key never goes to a new address: a provider or address changed without the key again is 400", async () => {
    const { teamId, admin } = await team();
    const other = { name: "Other provider", provider: "anthropic-compatible", model: "example-model-4", endpoint: "https://models.example.net/anthropic", apiKey: `sk-${CANARY}` };
    const claude = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, claudeProfile());
    const turned = { version: 1, provider: "anthropic-compatible", endpoint: "https://elsewhere.example.net/anthropic", cacheWindow: null };
    expect(await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${claude.body.id}`, turned)).toMatchObject({ status: 400, body: { error: "A new address needs its API key" } });
    const made = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, other);
    expect(await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${made.body.id}`, { version: 1, endpoint: "https://elsewhere.example.net/anthropic" })).toMatchObject({
      status: 400,
      body: { error: "A new address needs its API key" },
    });
    expect((await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${made.body.id}`, { version: 1, endpoint: "https://elsewhere.example.net/anthropic", apiKey: "sk-other" })).body).toMatchObject({
      endpoint: "https://elsewhere.example.net/anthropic",
      version: 2,
    });
    expect((await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${claude.body.id}`, { ...turned, apiKey: "sk-other" })).body).toMatchObject({ provider: "anthropic-compatible", version: 2 });
  });

  it("negative (AS24): an address on this machine or a private network is 400, for Azure's too", async () => {
    const { teamId, admin } = await team();
    const other = { name: "Other provider", provider: "anthropic-compatible", model: "example-model-4", apiKey: "sk-x" };
    for (const host of ["localhost:8443", "x.localhost", "127.0.0.1", "10.0.0.5", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "[::1]", "[fd00::1]", "[fe80::1]", "[::ffff:127.0.0.1]", "metadata.google.internal", "printer.local"]) {
      expect((await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { ...other, endpoint: `https://${host}/anthropic` })).status, host).toBe(400);
      expect((await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { name: "Azure", provider: "azure-openai", model: "gpt-6.1", endpoint: `https://${host}`, apiKey: "sk-x" })).status, host).toBe(400);
    }
    expect((await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { name: "Azure", provider: "azure-openai", model: "gpt-6.1", endpoint: "https://res.openai.azure.com", apiKey: "sk-x" })).status).toBe(201);
  });

  it("OR6: an organization's admin and the department's admin act in a team they are no member of as its admins", async () => {
    const { teamId, admin, member, outsider } = await team();
    const { organizationId, departmentId } = (await w.directory.findTeam(teamId))!;
    const [chief, deputy, neighbour] = [await person(), await person(), await person()];
    await w.db.query("INSERT INTO directory.organization_admins (organization_id, user_id, granted_at) VALUES ($1, $2, now())", [organizationId, chief.id]);
    await w.db.query("INSERT INTO directory.department_admins (department_id, user_id, granted_at) VALUES ($1, $2, now())", [departmentId, deputy.id]);
    const elsewhere = randomUUID();
    await w.db.query("INSERT INTO directory.departments (id, organization_id, name, created_at) VALUES ($1, $2, 'Elsewhere', now())", [elsewhere, organizationId]);
    await w.db.query("INSERT INTO directory.department_admins (department_id, user_id, granted_at) VALUES ($1, $2, now())", [elsewhere, neighbour.id]);
    const personal = (await request(member, "POST", `/teams/${teamId}/agents`, { name: "Mine", personal: true })).body;
    for (const who of [chief, deputy]) {
      const made = await request(who, "POST", `/teams/${teamId}/agents`, { name: `Clerk of ${who.id}` });
      expect(made).toMatchObject({ status: 201, body: { ownerUserId: null } });
      expect((await request(who, "PATCH", `/teams/${teamId}/agents/${made.body.id}`, { version: 1, playbook: "Be brief." })).status).toBe(200);
      for (const path of ["agents", "profiles", "sessions", "questions", "session-settings", "connections", "members"]) expect((await request(who, "GET", `/teams/${teamId}/${path}`)).status, path).toBe(200);
      const started = await request(who, "POST", `/teams/${teamId}/agents/${made.body.id}/sessions`, { message: "Book invoice 7." });
      expect(started.status).toBe(201);
      expect((await request(who, "GET", `/teams/${teamId}/sessions/${started.body.sessionId}`)).body).toMatchObject({ ownerUserIds: [who.id], startedByUserId: who.id });
      // Negative: like the team's admins they never edit a member's personal agent, and no membership, so no personal agent of their own, comes of it.
      expect((await request(who, "PATCH", `/teams/${teamId}/agents/${personal.id}`, { version: 1, playbook: "Mine now." })).status).toBe(403);
      expect(await request(who, "POST", `/teams/${teamId}/agents`, { name: "Own", personal: true })).toEqual({ status: 403, body: { error: "Team member required" } });
      expect((await request(admin, "GET", `/teams/${teamId}/members`)).body.members.map((m: { userId: string }) => m.userId)).not.toContain(who.id);
    }

    // Negative: another department's admin, another organization's and an outsider find no team; a grant taken away holds nothing at once.
    const other = await team();
    for (const who of [neighbour, other.admin, outsider])
      for (const path of ["agents", "profiles", "sessions", "questions", "members"]) expect((await request(who, "GET", `/teams/${teamId}/${path}`)).status, path).toBe(404);
    expect((await request(chief, "GET", `/teams/${other.teamId}/agents`)).status).toBe(404);
    await w.db.query("DELETE FROM directory.organization_admins WHERE user_id = $1", [chief.id]);
    await w.db.query("DELETE FROM directory.department_admins WHERE user_id = $1", [deputy.id]);
    for (const who of [chief, deputy]) expect(await request(who, "GET", `/teams/${teamId}/agents`)).toEqual({ status: 404, body: { error: "Team not found" } });
  });

  it("OP1: an organization's admins keep its profiles, which every team of it reads and its agents use; its departments' admins and its teams' members read them", async () => {
    const { teamId, admin, member, outsider } = await team();
    const organizationId = await w.organizationOf(teamId);
    const departmentId = (await w.directory.findTeam(teamId))!.departmentId;
    // A second team in the same department, its admin no organization admin; a department admin outside every team.
    const [sales, deputy] = [await person(), await person()];
    const salesId = (await w.directory.createTeam(sales.id, "Sales", { departmentId })).id;
    await w.db.query("INSERT INTO directory.department_admins (department_id, user_id, granted_at) VALUES ($1, $2, now())", [departmentId, deputy.id]);
    const shared = await request(admin, "POST", `/organizations/${organizationId}/profiles`, claudeProfile({ apiKey: `sk-${CANARY}` }));
    expect(shared.status).toBe(201);
    for (const who of [admin, member, sales, deputy]) {
      const listed = await request(who, "GET", `/organizations/${organizationId}/profiles`);
      expect(listed.body.profiles.map((p: { id: string }) => p.id)).toEqual([shared.body.id]);
      expect(JSON.stringify(listed.body)).not.toContain(CANARY);
    }
    expect((await request(sales, "GET", `/teams/${salesId}/profiles`)).body.profiles).toEqual([expect.objectContaining({ id: shared.body.id, hasApiKey: true })]);
    // The agents of both teams run on the one profile.
    const first = await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk", profileId: shared.body.id });
    const second = await request(sales, "POST", `/teams/${salesId}/agents`, { name: "Seller", profileId: shared.body.id });
    expect([first.status, second.status]).toEqual([201, 201]);
    expect((await request(admin, "DELETE", `/organizations/${organizationId}/profiles/${shared.body.id}`)).body).toEqual({ error: "An agent uses this profile" });

    // Negative: a team's admin who is no organization admin, a department admin and a member change nothing; an outsider reads nothing.
    for (const who of [sales, deputy, member]) {
      expect(await request(who, "POST", `/organizations/${organizationId}/profiles`, claudeProfile())).toMatchObject({ status: 403, body: { error: "Organization admin required" } });
      expect((await request(who, "PATCH", `/organizations/${organizationId}/profiles/${shared.body.id}`, { version: 1, name: "Mine" })).status).toBe(403);
      expect((await request(who, "DELETE", `/organizations/${organizationId}/profiles/${shared.body.id}`)).status).toBe(403);
    }
    for (const [method, path] of [
      ["GET", `/organizations/${organizationId}/profiles`],
      ["POST", `/organizations/${organizationId}/profiles`],
      ["PATCH", `/organizations/${organizationId}/profiles/${shared.body.id}`],
      ["DELETE", `/organizations/${organizationId}/profiles/${shared.body.id}`],
      ["GET", `/organizations/${randomUUID()}/profiles`],
      ["GET", "/organizations/not-an-id/profiles"],
    ] as const)
      expect(await request(outsider, method, path, method === "GET" || method === "DELETE" ? undefined : { ...claudeProfile(), version: 1 }), `${method} ${path}`).toMatchObject({ status: 404 });
    expect((await request(admin, "GET", `/organizations/${organizationId}/profiles`)).body.profiles).toEqual([expect.objectContaining({ name: "Claude", version: 1 })]);

    // Negative: another organization's profile is never named, read, changed or deleted.
    const other = await team();
    const otherOrganization = await w.organizationOf(other.teamId);
    const foreign = await request(other.admin, "POST", `/organizations/${otherOrganization}/profiles`, claudeProfile());
    expect(await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Thief", profileId: foreign.body.id })).toMatchObject({ status: 400, body: { error: "Unknown profile" } });
    expect(await request(admin, "PATCH", `/teams/${teamId}/agents/${first.body.id}`, { version: first.body.version, profileId: foreign.body.id })).toMatchObject({ status: 400, body: { error: "Unknown profile" } });
    expect((await request(admin, "PATCH", `/organizations/${organizationId}/profiles/${foreign.body.id}`, { version: 1, name: "Mine" })).status).toBe(404);
    expect((await request(admin, "DELETE", `/organizations/${organizationId}/profiles/${foreign.body.id}`)).status).toBe(404);
    expect((await request(admin, "GET", `/organizations/${otherOrganization}/profiles`)).status).toBe(404);
  });

  it("AS2: a member keeps their own personal agent on the organization's profiles, which only the organization's admins add, change and delete; the admins never edit the agent, but pause and remove it", async () => {
    const { teamId, admin, member } = await team();
    const teamProfile = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, claudeProfile());
    for (const given of [claudeProfile({ name: "Mine" }), claudeProfile({ personal: true, name: "Mine" })])
      expect(await request(member, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, given)).toMatchObject({ status: 403, body: { error: "Organization admin required" } });
    expect((await request(member, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${teamProfile.body.id}`, { version: 1, model: "x" })).body).toEqual({ error: "Organization admin required" });
    expect((await request(member, "DELETE", `/organizations/${await w.organizationOf(teamId)}/profiles/${teamProfile.body.id}`)).status).toBe(403);
    expect((await request(member, "GET", `/teams/${teamId}/profiles`)).body.profiles.map((p: { id: string }) => p.id)).toEqual([teamProfile.body.id]);
    const agent = await request(member, "POST", `/teams/${teamId}/agents`, { name: "Helper", personal: true, profileId: teamProfile.body.id });
    expect(agent).toMatchObject({ status: 201, body: { personal: true, ownerUserId: member.id, profileId: teamProfile.body.id } });
    expect((await request(admin, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 1, playbook: "Be terse." })).body).toEqual({ error: "Only its owner changes a personal agent" });
    expect((await request(admin, "GET", `/teams/${teamId}/agents/${agent.body.id}/credentials`)).status).toBe(403);
    expect((await request(admin, "POST", `/teams/${teamId}/agents/${agent.body.id}/pause`)).body).toMatchObject({ paused: true });
    expect((await request(member, "POST", `/teams/${teamId}/agents/${agent.body.id}/resume`)).body).toMatchObject({ paused: false });
    expect((await request(admin, "DELETE", `/teams/${teamId}/agents/${agent.body.id}`)).status).toBe(204);
    expect((await request(member, "GET", `/teams/${teamId}/agents/${agent.body.id}`)).status).toBe(404);
  });

  it("negative (AS2): there is no personal space: `POST /me/personal-space` is 404, and a person's own agent lives in a team", async () => {
    const ada = await person();
    expect((await request(ada, "POST", "/me/personal-space")).status).toBe(404);
  });
});

describe("an agent's cap of active sessions (requirement 0004)", () => {
  it("AS13: a new agent names no cap of its own and may hold the session settings' 3 active sessions; a team agent's own cap is set and cleared by a team admin, a personal agent's by its owner", async () => {
    const { teamId, admin, member } = await team();
    const agent = await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk" });
    expect(agent.body).toMatchObject({ maxActiveSessions: null, effective: { maxActiveSessions: 3 } });
    expect(await request(admin, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 1, maxActiveSessions: 5 })).toMatchObject({ status: 200, body: { maxActiveSessions: 5, effective: { maxActiveSessions: 5 }, version: 2 } });
    expect((await request(member, "GET", `/teams/${teamId}/agents/${agent.body.id}`)).body).toMatchObject({ maxActiveSessions: 5 });
    expect(await request(admin, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 2, maxActiveSessions: null })).toMatchObject({ status: 200, body: { maxActiveSessions: null, effective: { maxActiveSessions: 3 } } });
    expect((await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Second", maxActiveSessions: 1 })).body).toMatchObject({ maxActiveSessions: 1 });
    const own = await request(member, "POST", `/teams/${teamId}/agents`, { name: "Helper", personal: true });
    expect(await request(member, "PATCH", `/teams/${teamId}/agents/${own.body.id}`, { version: 1, maxActiveSessions: 2 })).toMatchObject({ status: 200, body: { maxActiveSessions: 2 } });
  });

  it("negative (AS13): a member who is neither a team admin nor the personal agent's owner is 403; a cap below 1, above 100 or not an integer is 400", async () => {
    const { teamId, admin, member } = await team();
    const other = await person();
    expect((await request(admin, "POST", `/teams/${teamId}/members`, { userId: other.id, role: "member" })).status).toBe(204);
    const agent = await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk" });
    const own = await request(member, "POST", `/teams/${teamId}/agents`, { name: "Helper", personal: true });
    expect((await request(member, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 1, maxActiveSessions: 5 })).status).toBe(403);
    expect((await request(other, "PATCH", `/teams/${teamId}/agents/${own.body.id}`, { version: 1, maxActiveSessions: 5 })).status).toBe(403);
    for (const value of [0, -1, 101, 2.5, "3", true])
      expect((await request(admin, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 1, maxActiveSessions: value })).status, JSON.stringify(value)).toBe(400);
    expect((await request(admin, "POST", `/teams/${teamId}/agents`, { name: "A", maxActiveSessions: 0 })).status).toBe(400);
    expect((await request(admin, "GET", `/teams/${teamId}/agents/${agent.body.id}`)).body).toMatchObject({ maxActiveSessions: null, version: 1 });
    expect((await request(member, "GET", `/teams/${teamId}/agents/${own.body.id}`)).body).toMatchObject({ maxActiveSessions: null, version: 1 });
  });
});

describe("limits on the model profile (requirement 0001, *Limits*)", () => {
  it("AS26: a profile holds the limits of a run, the defaults unless named; an agent's are its profile's except where it names a lower one itself, and naming none hands them back", async () => {
    const { teamId, admin, member } = await team();
    const plain = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, claudeProfile());
    expect(plain.body.limits).toEqual({ steps: 30, inputTokens: 300_000, runsPerTrigger: 10 });
    const profile = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, claudeProfile({ name: "Careful", limits: { steps: 12, inputTokens: null } }));
    expect(profile.body.limits).toEqual({ steps: 12, inputTokens: null, runsPerTrigger: 10 });
    const agent = await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk", profileId: profile.body.id });
    expect(agent.body).toMatchObject({ limits: {}, effective: { limits: { steps: 12, inputTokens: null, runsPerTrigger: 10 } } });
    // The profile's limits changed reach the agent at its next read; a limit the change leaves out keeps its stored value.
    expect((await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${profile.body.id}`, { version: 1, limits: { steps: 40, runsPerTrigger: null } })).body.limits).toEqual({ steps: 40, inputTokens: null, runsPerTrigger: null });
    expect((await request(member, "GET", `/teams/${teamId}/agents/${agent.body.id}`)).body.effective.limits).toEqual({ steps: 40, inputTokens: null, runsPerTrigger: null });
    // A change of something else keeps them.
    expect((await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${profile.body.id}`, { version: 2, name: "Careful 2" })).body.limits).toEqual({ steps: 40, inputTokens: null, runsPerTrigger: null });
    const own = await request(admin, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 1, limits: { inputTokens: 5_000, runsPerTrigger: 2 } });
    expect(own.body).toMatchObject({ limits: { inputTokens: 5_000, runsPerTrigger: 2 }, effective: { limits: { steps: 40, inputTokens: 5_000, runsPerTrigger: 2 } } });
    expect(own.body.limits).not.toHaveProperty("steps");
    // The profile is the most an agent gets: a higher number or None of its own is kept and the profile's applies.
    const above = await request(admin, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 2, limits: { steps: 90, inputTokens: 5_000, runsPerTrigger: 2 } });
    expect(above.body).toMatchObject({ limits: { steps: 90 }, effective: { limits: { steps: 40, inputTokens: 5_000, runsPerTrigger: 2 } } });
    expect((await request(admin, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 3, limits: { steps: null, inputTokens: 5_000, runsPerTrigger: 2 } })).body).toMatchObject({ limits: { steps: null }, effective: { limits: { steps: 40, inputTokens: 5_000, runsPerTrigger: 2 } } });
    expect((await request(admin, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 4, limits: { inputTokens: 5_000, runsPerTrigger: 2 } })).status).toBe(200);
    // On another profile its own stay, the rest follow.
    expect((await request(admin, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 5, profileId: plain.body.id })).body.effective.limits).toEqual({ steps: 30, inputTokens: 5_000, runsPerTrigger: 2 });
    expect((await request(admin, "PATCH", `/teams/${teamId}/agents/${agent.body.id}`, { version: 6, limits: {} })).body).toMatchObject({ limits: {}, effective: { limits: { steps: 30, inputTokens: 300_000, runsPerTrigger: 10 } } });
    // Without a profile the defaults.
    expect((await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Bare" })).body.effective.limits).toEqual({ steps: 30, inputTokens: 300_000, runsPerTrigger: 10 });
  });

  it("negative (AS26): a member changes no profile's limits (403); a limit out of range or not a number is 400 and changes nothing; another team's profile lends no limits", async () => {
    const { teamId, admin, member } = await team();
    const other = await team();
    const profile = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, claudeProfile());
    expect((await request(member, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${profile.body.id}`, { version: 1, limits: { steps: 5 } })).status).toBe(403);
    for (const limits of [{ steps: 0 }, { steps: 501 }, { inputTokens: 999 }, { runsPerTrigger: 1.5 }, { steps: "30" }, "none", null]) {
      expect((await request(admin, "PATCH", `/organizations/${await w.organizationOf(teamId)}/profiles/${profile.body.id}`, { version: 1, limits })).status, JSON.stringify(limits)).toBe(400);
      expect((await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, claudeProfile({ limits }))).status, JSON.stringify(limits)).toBe(400);
    }
    expect((await request(admin, "GET", `/teams/${teamId}/profiles`)).body.profiles).toMatchObject([{ limits: { steps: 30, inputTokens: 300_000, runsPerTrigger: 10 }, version: 1 }]);
    const foreign = await request(other.admin, "POST", `/organizations/${await w.organizationOf(other.teamId)}/profiles`, claudeProfile({ limits: { steps: 7 } }));
    expect((await request(admin, "POST", `/teams/${teamId}/agents`, { name: "A", profileId: foreign.body.id })).status).toBe(400);
  });
});

describe("a browser on another origin (requirement 0002)", () => {
  const UI = "https://ui.example.test";
  const preflight = (on: Hono, path: string, origin: string) =>
    on.request(path, { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "PATCH", "Access-Control-Request-Headers": "authorization,content-type" } });
  const corsHeaders = (response: Response) => [...response.headers.keys()].filter((name) => name.startsWith("access-control-"));

  it("HK13: a configured origin's preflight is answered, for the agents' API and the directory's alike, and its calls carry the origin", async () => {
    const withCors = appWith(hostTokenSender(HOST_TOKEN), [UI, "https://other-ui.example.test"]);
    for (const path of ["/teams/x/agents/y", "/me"]) {
      const answer = await preflight(withCors, path, UI);
      expect(answer.status, path).toBe(204);
      expect(answer.headers.get("access-control-allow-origin")).toBe(UI);
      expect(answer.headers.get("access-control-allow-methods")).toContain("PATCH");
      expect(answer.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("authorization");
    }
    const ada = await person();
    const read = await withCors.request("/me", { headers: { Origin: UI, Authorization: `Bearer ${ada.token}` } });
    expect(read.status).toBe(200);
    expect(read.headers.get("access-control-allow-origin")).toBe(UI);
  });

  it("negative (HK13): another origin, or any origin while none is configured, gets no CORS header at all", async () => {
    const withCors = appWith(hostTokenSender(HOST_TOKEN), [UI]);
    const ada = await person();
    for (const [on, origin] of [
      [withCors, "https://evil.example.test"],
      [withCors, "http://ui.example.test"],
      [withCors, `${UI}.evil.example.test`],
      [app, UI],
    ] as const) {
      const answer = await preflight(on, "/teams/x/agents/y", origin);
      expect(answer.status, origin).not.toBe(204);
      expect(corsHeaders(answer), origin).toEqual([]);
      const read = await on.request("/me", { headers: { Origin: origin, Authorization: `Bearer ${ada.token}` } });
      expect(read.status).toBe(200);
      expect(corsHeaders(read), origin).toEqual([]);
    }
  });
});

describe("sessions through the API (requirement 0004)", () => {
  it("AS5: a member starts work, reads its progress and result, continues it; the owners change owners; an owner closes it", async () => {
    const { teamId, admin, member } = await team();
    const profile = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, claudeProfile());
    const agent = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk", profileId: profile.body.id })).body;
    const started = await request(member, "POST", `/teams/${teamId}/agents/${agent.id}/sessions`, { message: "Book invoice 7." });
    expect(started.status).toBe(201);
    const path = `/teams/${teamId}/sessions/${started.body.sessionId}`;
    expect((await request(admin, "GET", path)).body).toMatchObject({ ownerUserIds: [member.id], startedByUserId: member.id, runs: [{ state: "queued", cause: "trigger" }] });
    w.anthropic.script(say("Booked."), say("Invoice 7 booked."));
    await w.tick();
    const read = await request(admin, "GET", path);
    expect(read.body).toMatchObject({ result: "Booked.", summary: "Invoice 7 booked.", runs: [{ state: "completed" }], question: null });
    expect((await request(member, "POST", `${path}/messages`, { message: "And invoice 8." })).status).toBe(202);
    expect((await request(admin, "GET", path)).body.runs.map((r: { state: string }) => r.state)).toEqual(["completed", "queued"]);
    const outsiderOwner = await request(admin, "PATCH", path, { version: read.body.version, ownerUserIds: [admin.id, member.id] });
    expect(outsiderOwner).toMatchObject({ status: 200, body: { ownerUserIds: [admin.id, member.id] } });
    expect((await request(member, "PATCH", path, { version: 1, ownerUserIds: [] })).status).toBe(409);
    expect((await request(member, "POST", `${path}/close`)).body).toMatchObject({ state: "closed" });
    expect((await request(admin, "GET", path)).body.runs.map((r: { state: string }) => r.state)).toEqual(["completed", "cancelled"]);
    expect((await request(member, "POST", `${path}/messages`, { message: "More." })).status).toBe(409);
    expect((await request(admin, "GET", `/teams/${teamId}/usage`)).body.usage).toEqual([expect.objectContaining({ userId: member.id, sessions: 1, runs: 1 })]);
  });

  it("negative (AS5): a member who owns none of a session neither changes its owners, closes it nor answers its question; another team's sessions are 404", async () => {
    const { teamId, admin, member } = await team();
    const other = await person();
    await request(admin, "POST", `/teams/${teamId}/members`, { userId: other.id, role: "member" });
    const profile = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, claudeProfile());
    const agent = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk", profileId: profile.body.id })).body;
    const { sessionId } = (await request(member, "POST", `/teams/${teamId}/agents/${agent.id}/sessions`, { message: "Go." })).body;
    w.anthropic.script(toolCall("ask_person", { question: "Which one?" }));
    await w.tick();
    const path = `/teams/${teamId}/sessions/${sessionId}`;
    const { question } = (await request(member, "GET", path)).body;
    expect(question).toMatchObject({ text: "Which one?", kind: "agent" });
    expect((await request(other, "GET", `/teams/${teamId}/questions`)).body.questions).toEqual([]);
    expect((await request(member, "GET", `/teams/${teamId}/questions`)).body.questions).toEqual([
      expect.objectContaining({ id: question.id, sessionId, agentId: agent.id, text: "Which one?", priority: null, dueOn: null }),
    ]);
    expect((await request(other, "POST", `/teams/${teamId}/questions/${question.id}/answer`, { answer: "This one." })).status).toBe(403);
    expect((await request(other, "PATCH", path, { version: 1, ownerUserIds: [other.id] })).status).toBe(403);
    expect((await request(other, "POST", `${path}/close`)).status).toBe(403);
    const run = (await request(member, "GET", path)).body.runs[0];
    expect((await request(other, "POST", `/teams/${teamId}/runs/${run.id}/stop`)).status).toBe(403);
    const elsewhere = await team();
    expect((await request(elsewhere.admin, "GET", `/teams/${elsewhere.teamId}/sessions/${sessionId}`)).status).toBe(404);
    expect((await request(member, "POST", `/teams/${teamId}/questions/${question.id}/answer`, { answer: "This one." })).body).toMatchObject({ state: "answered" });
    // A team admin stops any run (AS3).
    expect((await request(admin, "POST", `/teams/${teamId}/runs/${run.id}/stop`)).body).toMatchObject({ state: "cancelled" });
  });

  it("AS9: a question names its agent and its run's priority and due date from the trigger; the whole team sees a session without owners", async () => {
    const { teamId, admin, member } = await team();
    const profile = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, claudeProfile());
    const agent = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk", profileId: profile.body.id })).body;
    const trigger = { teamId, agentId: agent.id, event: "task.assigned", reference: `task-${randomUUID()}`, priority: "high", dueOn: "2026-12-01" };
    const { sessionId } = (await request(HOST_TOKEN, "POST", "/triggers", trigger)).body;
    w.anthropic.script(toolCall("ask_person", { question: "Which ledger?" }));
    await w.tick();
    for (const who of [admin, member]) {
      expect((await request(who, "GET", `/teams/${teamId}/questions`)).body.questions).toEqual([
        expect.objectContaining({ sessionId, agentId: agent.id, kind: "agent", text: "Which ledger?", priority: "high", dueOn: "2026-12-01", state: "open" }),
      ]);
    }
  });

  it("AS11: usage per team for its admins; an installation admin sees each team's totals, never its sessions", async () => {
    const { teamId, admin } = await team();
    const root = await person({ groups: ["agent-server-admin"] });
    const all = await request(root, "GET", "/usage");
    expect(all.body.teams).toEqual(expect.arrayContaining([expect.objectContaining({ teamId, sessions: expect.any(Number) })]));
    expect((await request(admin, "GET", "/usage")).status).toBe(403);
    expect((await request(root, "GET", `/teams/${teamId}/sessions`)).status).toBe(404);
    expect((await request(admin, "GET", `/teams/${teamId}/usage?from=2026-11-30&to=2026-11-01`)).status).toBe(400);
  });
});

describe("the host's triggers (requirement 0002)", () => {
  it("HK5: the host's credential admits a trigger for any team: 202, the same reference 200; nothing else is admitted", async () => {
    const { teamId, admin } = await team();
    const agent = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk" })).body;
    const trigger = { teamId, agentId: agent.id, event: "task.assigned", reference: `task-${randomUUID()}`, body: { taskId: "t1" } };
    const first = await request(HOST_TOKEN, "POST", "/triggers", trigger);
    expect(first).toMatchObject({ status: 202, body: { duplicate: false } });
    expect(await request(HOST_TOKEN, "POST", "/triggers", trigger)).toMatchObject({ status: 200, body: { sessionId: first.body.sessionId, duplicate: true } });
    for (const authorization of ["x".repeat(HOST_TOKEN.length), `Basic ${HOST_TOKEN}`, admin.token, ""]) {
      const response = await app.request("/triggers", { method: "POST", headers: { "Content-Type": "application/json", ...(authorization ? { Authorization: authorization.includes(" ") ? authorization : `Bearer ${authorization}` } : {}) }, body: JSON.stringify({ ...trigger, reference: randomUUID() }) });
      expect(response.status).toBe(401);
    }
    expect((await request(HOST_TOKEN, "POST", "/triggers", { ...trigger, event: "two words" })).status).toBe(400);
    expect((await request(HOST_TOKEN, "POST", "/triggers", { ...trigger, reference: randomUUID(), teamId: randomUUID() })).status).toBe(404);
    expect((await request(HOST_TOKEN, "POST", "/triggers", { ...trigger, reference: randomUUID(), agentId: randomUUID() })).status).toBe(404);
    expect((await w.store.forTeam(teamId).listSessions()).map((s) => s.id)).toEqual([first.body.sessionId]);
  });

  it("AS14, AS15: a trigger's answer says whether it waits for a free session; `close` is a boolean closing its session after the run. Negative: never refused for the cap; another agent's session 404, a closed one 409", async () => {
    const { teamId, admin } = await team();
    const agent = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk", maxActiveSessions: 1 })).body;
    const other = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Other" })).body;
    const trigger = () => ({ teamId, agentId: agent.id, event: "task.assigned", reference: randomUUID() });
    const first = await request(HOST_TOKEN, "POST", "/triggers", trigger());
    expect(first).toMatchObject({ status: 202, body: { duplicate: false, queued: false } });
    const [run] = await w.store.forTeam(teamId).listRuns({ sessionId: first.body.sessionId });
    await w.store.forTeam(teamId).claim(run!.id, w.at);
    const second = await request(HOST_TOKEN, "POST", "/triggers", trigger());
    expect(second).toMatchObject({ status: 202, body: { duplicate: false, queued: true } });
    expect((await request(admin, "GET", `/teams/${teamId}/sessions/${second.body.sessionId}`)).body).toMatchObject({ closeAfterRun: false, runs: [{ state: "queued" }] });

    const closing = await request(HOST_TOKEN, "POST", "/triggers", { ...trigger(), sessionId: first.body.sessionId, close: true });
    expect(closing).toMatchObject({ status: 202, body: { sessionId: first.body.sessionId, queued: false } });
    expect((await request(admin, "GET", `/teams/${teamId}/sessions/${first.body.sessionId}`)).body).toMatchObject({ state: "open", closeAfterRun: true });
    for (const close of ["yes", 1, null]) expect((await request(HOST_TOKEN, "POST", "/triggers", { ...trigger(), sessionId: first.body.sessionId, close })).status, JSON.stringify(close)).toBe(400);
    expect((await request(HOST_TOKEN, "POST", "/triggers", { ...trigger(), agentId: other.id, sessionId: first.body.sessionId, close: true })).status).toBe(404);
    await w.work.closeSession(teamId, second.body.sessionId);
    expect((await request(HOST_TOKEN, "POST", "/triggers", { ...trigger(), sessionId: second.body.sessionId, close: true })).status).toBe(409);
  });

  it("CO3: a trigger's `origin` is kept on the trigger and on the session it starts; a session without one is its own origin; both read and listed", async () => {
    const { teamId, admin } = await team();
    const agent = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk" })).body;
    const trigger = (extra: Record<string, unknown> = {}) => ({ teamId, agentId: agent.id, event: "mail.received", reference: randomUUID(), ...extra });
    const origin = `mail:${randomUUID()}:<thread-7@example.test>`;
    const named = await request(HOST_TOKEN, "POST", "/triggers", trigger({ origin }));
    expect(named.status).toBe(202);
    const plain = await request(HOST_TOKEN, "POST", "/triggers", trigger());
    const runs = w.store.forTeam(teamId);
    expect((await runs.listTriggers(named.body.sessionId)).map((t) => t.origin)).toEqual([origin]);
    expect((await runs.listTriggers(plain.body.sessionId)).map((t) => t.origin)).toEqual([null]);
    expect((await request(admin, "GET", `/teams/${teamId}/sessions/${named.body.sessionId}`)).body).toMatchObject({ origin });
    expect((await request(admin, "GET", `/teams/${teamId}/sessions/${plain.body.sessionId}`)).body).toMatchObject({ origin: plain.body.sessionId });
    const listed = (await request(admin, "GET", `/teams/${teamId}/sessions`)).body.sessions as { id: string; origin: string }[];
    expect(Object.fromEntries(listed.map((s) => [s.id, s.origin]))).toEqual({ [named.body.sessionId]: origin, [plain.body.sessionId]: plain.body.sessionId });
    // A trigger continuing a session keeps its own origin; the session keeps the one it started with.
    const other = `task:${randomUUID()}`;
    expect((await request(HOST_TOKEN, "POST", "/triggers", trigger({ sessionId: named.body.sessionId, origin: other }))).status).toBe(202);
    expect((await runs.listTriggers(named.body.sessionId)).map((t) => t.origin)).toEqual([origin, other]);
    expect((await request(admin, "GET", `/teams/${teamId}/sessions/${named.body.sessionId}`)).body).toMatchObject({ origin });
    expect((await request(HOST_TOKEN, "POST", "/triggers", trigger({ origin: "x".repeat(200) }))).status).toBe(202);
  });

  it("negative (CO3): an `origin` empty, over 200 characters, not printable or not a string is 400 and starts nothing", async () => {
    const { teamId, admin } = await team();
    const agent = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk" })).body;
    const started = await request(HOST_TOKEN, "POST", "/triggers", { teamId, agentId: agent.id, event: "e", reference: randomUUID() });
    for (const origin of ["", "x".repeat(201), "thread\u00007", "thread\n7", "two words", "fünf", 7, null, ["a"]]) {
      const reference = randomUUID();
      expect((await request(HOST_TOKEN, "POST", "/triggers", { teamId, agentId: agent.id, event: "e", reference, origin })).status, JSON.stringify(origin)).toBe(400);
      expect((await request(HOST_TOKEN, "POST", "/triggers", { teamId, agentId: agent.id, event: "e", reference, origin, sessionId: started.body.sessionId })).status, JSON.stringify(origin)).toBe(400);
      expect(await w.store.forTeam(teamId).findTriggerByReference(agent.id, "host", reference)).toBeUndefined();
    }
    expect((await w.store.forTeam(teamId).listSessions()).map((s) => s.id)).toEqual([started.body.sessionId]);
    expect(await w.store.forTeam(teamId).listTriggers(started.body.sessionId)).toHaveLength(1);
  });

  it("AS28: a trigger's `instruction` is kept with it, sealed for its own purpose, its line breaks kept; none given is none", async () => {
    const { teamId, admin } = await team();
    const agent = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk" })).body;
    const trigger = (extra: Record<string, unknown> = {}) => ({ teamId, agentId: agent.id, event: "mail.received", reference: randomUUID(), body: { mailboxId: "m1", folder: "INBOX", uid: 7 }, ...extra });
    const instruction = `Sort invoices into Accounting.\nReply to the sender.\r\nNothing else. ${CANARY}`;
    const given = await request(HOST_TOKEN, "POST", "/triggers", trigger({ instruction }));
    expect(given.status).toBe(202);
    const runs = w.store.forTeam(teamId);
    const [stored] = await runs.listTriggers(given.body.sessionId);
    expect(JSON.stringify(stored), "sealed at rest").not.toContain(CANARY);
    expect(await w.sealer.open(teamId, "instruction", stored!.instruction!)).toBe(instruction);
    await expect(w.sealer.open(teamId, "trigger", stored!.instruction!), "never opened as a body").rejects.toThrow();
    const plain = await request(HOST_TOKEN, "POST", "/triggers", trigger());
    expect((await runs.listTriggers(plain.body.sessionId))[0]!.instruction).toBeNull();
    expect((await request(HOST_TOKEN, "POST", "/triggers", trigger({ instruction: "x".repeat(4_000) }))).status).toBe(202);
  });

  it("negative (AS28): an instruction empty or blank, over 4,000 characters, with a control character other than a line break, or not a string is 400 and starts nothing", async () => {
    const { teamId, admin } = await team();
    const agent = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk" })).body;
    const started = await request(HOST_TOKEN, "POST", "/triggers", { teamId, agentId: agent.id, event: "e", reference: randomUUID() });
    for (const instruction of ["", " \n ", "x".repeat(4_001), "Sort\u0000mail", "Sort\tmail", "Sort\rmail", "Sort\u007fmail", "Sort\u009bmail", 7, null, ["Sort mail"], { text: "Sort mail" }]) {
      const reference = randomUUID();
      expect((await request(HOST_TOKEN, "POST", "/triggers", { teamId, agentId: agent.id, event: "e", reference, instruction })).status, JSON.stringify(instruction)).toBe(400);
      expect((await request(HOST_TOKEN, "POST", "/triggers", { teamId, agentId: agent.id, event: "e", reference, instruction, sessionId: started.body.sessionId })).status, JSON.stringify(instruction)).toBe(400);
      expect(await w.store.forTeam(teamId).findTriggerByReference(agent.id, "host", reference)).toBeUndefined();
    }
    expect((await w.store.forTeam(teamId).listSessions()).map((s) => s.id)).toEqual([started.body.sessionId]);
    expect(await w.store.forTeam(teamId).listTriggers(started.body.sessionId)).toHaveLength(1);
  });

  it("HK5: by identity, a token of the configured issuer for the audience naming the host's subject; another subject or audience is 401", async () => {
    const byIdentity = appWith(hostIdentitySender({ issuer: issuer.url, audience: AUDIENCE, subject: "host@example.test" }));
    const { teamId, admin } = await team();
    const agent = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk" })).body;
    const trigger = () => ({ teamId, agentId: agent.id, event: "e", reference: randomUUID() });
    const ok = issuer.token({ sub: "host@example.test", aud: AUDIENCE });
    expect((await request(ok, "POST", "/triggers", trigger(), byIdentity)).status).toBe(202);
    expect((await request(issuer.token({ sub: "other@example.test", aud: AUDIENCE }), "POST", "/triggers", trigger(), byIdentity)).status).toBe(401);
    expect((await request(issuer.token({ sub: "host@example.test", aud: "https://other.example.test" }), "POST", "/triggers", trigger(), byIdentity)).status).toBe(401);
    expect((await request(issuer.forged({ sub: "host@example.test", aud: AUDIENCE }), "POST", "/triggers", trigger(), byIdentity)).status).toBe(401);
    expect((await request(HOST_TOKEN, "POST", "/triggers", trigger(), byIdentity)).status).toBe(401);
  });

  it("HK5: by identity, an issuer signing with ML-DSA-65 (RFC 9964); a token signed by another key is 401", async () => {
    const pq = await startFakeOidcIssuer({ alg: "ML-DSA-65" });
    const byIdentity = appWith(hostIdentitySender({ issuer: pq.url, audience: AUDIENCE, subject: "host@example.test" }));
    const { teamId, admin } = await team();
    const agent = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk" })).body;
    const trigger = () => ({ teamId, agentId: agent.id, event: "e", reference: randomUUID() });
    expect((await request(pq.token({ sub: "host@example.test", aud: AUDIENCE }), "POST", "/triggers", trigger(), byIdentity)).status).toBe(202);
    expect((await request(pq.forged({ sub: "host@example.test", aud: AUDIENCE }), "POST", "/triggers", trigger(), byIdentity)).status).toBe(401);
    await pq.close();
  });
});

describe("an agent's own connections (requirement 0004)", () => {
  const echo = { name: "lookup", readOnly: true, answer: (args: Record<string, unknown>) => ({ text: `found ${String(args["q"])}` }) };

  async function setUp(auth: "key" | "oauth", service: FakeMcp) {
    const { teamId, admin, member } = await team();
    const profile = await request(admin, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, claudeProfile());
    const agent = (await request(admin, "POST", `/teams/${teamId}/agents`, { name: "Clerk", profileId: profile.body.id })).body;
    const connection = (await request(admin, "POST", `/teams/${teamId}/connections`, { name: "crm", url: service.url, auth })).body;
    return { teamId, admin, member, agent, connection, base: `/teams/${teamId}/agents/${agent.id}/credentials/${connection.id}` };
  }
  const runOf = async (teamId: string, sessionId: string) => (await w.store.forTeam(teamId).listRuns({ sessionId })).at(-1)!;

  it("AS6: with a key from the service, the agent sees its tools as crm__*; a refused key waits for a person (auth_required), a new key resumes the run", async () => {
    const crm = await service({ tools: [echo], auth: { token: `crm-key-${CANARY}` } });
    const { teamId, admin, member, agent, base } = await setUp("key", crm);
    expect((await request(admin, "PUT", base, { key: `crm-key-${CANARY}` })).status).toBe(204);
    expect((await request(admin, "GET", `/teams/${teamId}/agents/${agent.id}/credentials`)).body.credentials).toEqual([expect.objectContaining({ connection: "crm", kind: "key", state: "active" })]);
    expect((await request(member, "PUT", base, { key: "x" })).status).toBe(403);
    const { sessionId } = (await request(member, "POST", `/teams/${teamId}/agents/${agent.id}/sessions`, { message: "Find Ada." })).body;
    w.anthropic.script(toolCall("crm__lookup", { q: "Ada" }), say("Ada found."), say("Summary."));
    await w.tick();
    expect(w.anthropic.requests[0]!.body.tools.map((t: { name: string }) => t.name)).toContain("crm__lookup");
    expect(crm.requests.filter((r) => r.body?.method === "tools/call")[0]!.headers["authorization"]).toBe(`Bearer crm-key-${CANARY}`);
    expect((await runOf(teamId, sessionId)).state).toBe("completed");
    expect(responses.join("\n")).not.toContain(`crm-key-${CANARY}`);

    // The key no longer valid: the call waits for a person to sign the agent in again.
    await request(admin, "PUT", base, { key: "wrong-key" });
    await request(member, "POST", `/teams/${teamId}/sessions/${sessionId}/messages`, { message: "Find Bob." });
    w.anthropic.script(say("Nothing reachable."), say("Summary."));
    await w.tick();
    expect(JSON.stringify(w.anthropic.requests.at(-2)!.body.messages)).toContain("crm (a person has to sign you in again)");
    expect((await request(admin, "GET", `/teams/${teamId}/agents/${agent.id}/credentials`)).body.credentials[0].state).toBe("needs-auth");
    await request(admin, "PUT", base, { key: `crm-key-${CANARY}` });
    expect((await request(admin, "GET", `/teams/${teamId}/agents/${agent.id}/credentials`)).body.credentials[0].state).toBe("active");
  });

  it("AS7: OAuth: a person signs the agent in at the service (client ID metadata document, PKCE, resource, iss); the token is renewed when refused; a grant that cannot be renewed waits for the next sign-in, which resumes the run", async () => {
    const crm = await service({ tools: [echo], auth: "oauth", cimd: true });
    const { teamId, admin, member, agent, base } = await setUp("oauth", crm);
    const started = await request(admin, "POST", `${base}/oauth`);
    expect(started.status).toBe(201);
    const authorize = new URL(started.body.authorizationUrl);
    expect(authorize.searchParams.get("client_id")).toBe(`${PUBLIC_URL}/oauth/client-metadata.json`);
    expect(authorize.searchParams.get("resource")).toBe(crm.url);
    expect((await request(undefined, "GET", "/oauth/client-metadata.json")).body).toMatchObject({ client_id: `${PUBLIC_URL}/oauth/client-metadata.json`, redirect_uris: [`${PUBLIC_URL}/oauth/callback`] });
    const back = new URL((await fetch(authorize, { redirect: "manual" })).headers.get("location")!);
    const callback = `/oauth/callback${back.search}`;
    expect(await request(undefined, "GET", callback)).toMatchObject({ status: 200, body: "Signed in. You can close this window." });
    expect((await request(undefined, "GET", callback)).status, "a state is used once").toBe(400);
    expect((await request(admin, "GET", `/teams/${teamId}/agents/${agent.id}/credentials`)).body.credentials).toEqual([expect.objectContaining({ kind: "oauth", state: "active", scope: "read" })]);
    const tokenRequests = () => crm.requests.filter((r) => r.path === "/token").length;
    expect(tokenRequests()).toBe(1);

    // Refused once: renewed with the refresh token, the call made again.
    crm.revoke();
    const { sessionId } = (await request(member, "POST", `/teams/${teamId}/agents/${agent.id}/sessions`, { message: "Find Ada." })).body;
    w.anthropic.script(toolCall("crm__lookup", { q: "Ada" }), say("Ada found."), say("Summary."));
    await w.tick();
    expect(tokenRequests()).toBe(2);
    expect((await runOf(teamId, sessionId)).state).toBe("completed");

    // Mid-run, the grant gone: the call waits for a person; signing in again resumes it.
    let revokeNow = false;
    await request(member, "POST", `/teams/${teamId}/sessions/${sessionId}/messages`, { message: "Find Bob." });
    w.anthropic.script((_r: unknown) => {
      revokeNow = true;
      crm.revoke({ refreshTokens: true });
      return { body: toolCall("crm__lookup", { q: "Bob" }) };
    });
    await w.tick();
    expect(revokeNow).toBe(true);
    expect(await runOf(teamId, sessionId)).toMatchObject({ state: "auth_required", waitingOn: { kind: "credential", connection: "crm" } });
    expect(w.events.at(-1)).toMatchObject({ type: "run.waiting", state: "auth_required" });
    expect((await request(member, "POST", `${base}/oauth`)).status, "only the agent's editors sign it in").toBe(403);
    const signIn = new URL((await request(admin, "POST", `${base}/oauth`)).body.authorizationUrl);
    const returned = new URL((await fetch(signIn, { redirect: "manual" })).headers.get("location")!);
    expect((await request(undefined, "GET", `/oauth/callback${returned.search}`)).status).toBe(200);
    expect((await runOf(teamId, sessionId)).state).toBe("queued");
    w.anthropic.script(say("Bob found."), say("Summary."));
    await w.tick();
    expect((await runOf(teamId, sessionId)).state).toBe("completed");
    expect(JSON.stringify(w.anthropic.requests.at(-2)!.body.messages)).toContain("found Bob");
  });

  it("AS15: two runs of one agent working at once at one OAuth service: the token one renewed is taken by the other, which waits for no one", async () => {
    const crm = await service({ tools: [echo], auth: "oauth", cimd: true });
    const { teamId, admin, member, agent, base } = await setUp("oauth", crm);
    const authorize = new URL((await request(admin, "POST", `${base}/oauth`)).body.authorizationUrl);
    const back = new URL((await fetch(authorize, { redirect: "manual" })).headers.get("location")!);
    expect((await request(undefined, "GET", `/oauth/callback${back.search}`)).status).toBe(200);
    crm.revoke();
    const sessions = [];
    for (const message of ["Find Ada.", "Find Bob."]) sessions.push((await request(member, "POST", `/teams/${teamId}/agents/${agent.id}/sessions`, { message })).body.sessionId as string);
    w.anthropic.script(toolCall("crm__lookup", { q: "Ada" }), toolCall("crm__lookup", { q: "Bob" }), say("Found."), say("Found."), say("Summary."), say("Summary."));
    await w.tick();
    for (const sessionId of sessions) expect((await runOf(teamId, sessionId)).state).toBe("completed");
    const sent = JSON.stringify(w.anthropic.requests.map((r) => r.body.messages));
    expect(sent).toContain("found Ada");
    expect(sent).toContain("found Bob");
    expect(sent).not.toContain("sign you in again");
    expect((await request(admin, "GET", `/teams/${teamId}/agents/${agent.id}/credentials`)).body.credentials[0].state).toBe("active");
  });

  it("AS7: a tool refused for a missing scope (403 insufficient_scope) waits for a person; the next sign-in asks for the wider scope and the call goes through", async () => {
    const writer = { name: "update", scope: "write", answer: () => ({ text: "Updated." }) };
    const crm = await service({ tools: [echo, writer], auth: "oauth", cimd: true });
    const { teamId, admin, member, agent, base } = await setUp("oauth", crm);
    const signIn = async () => {
      const url = new URL((await request(admin, "POST", `${base}/oauth`)).body.authorizationUrl);
      const back = new URL((await fetch(url, { redirect: "manual" })).headers.get("location")!);
      expect((await request(undefined, "GET", `/oauth/callback${back.search}`)).status).toBe(200);
      return url.searchParams.get("scope");
    };
    expect(await signIn()).toBe("read");
    const { sessionId } = (await request(member, "POST", `/teams/${teamId}/agents/${agent.id}/sessions`, { message: "Update Ada." })).body;
    w.anthropic.script(toolCall("crm__update", { id: "ada" }));
    await w.tick();
    expect(await runOf(teamId, sessionId)).toMatchObject({ state: "auth_required", waitingOn: { kind: "credential", connection: "crm" } });
    expect((await request(admin, "GET", `/teams/${teamId}/agents/${agent.id}/credentials`)).body.credentials[0]).toMatchObject({ state: "needs-auth", scope: "read write" });
    expect(await signIn()).toBe("read write");
    w.anthropic.script(say("Ada updated."), say("Summary."));
    await w.tick();
    expect((await runOf(teamId, sessionId)).state).toBe("completed");
    expect(JSON.stringify(w.anthropic.requests.at(-2)!.body.messages)).toContain("Updated.");
  });

  it("negative (AS7): a callback with an unknown state, an error from the service or another issuer signs nobody in; a connection with a key refuses OAuth, and the other way round", async () => {
    const crm = await service({ tools: [echo], auth: "oauth", cimd: true });
    const { admin, base, teamId, agent } = await setUp("oauth", crm);
    expect((await request(undefined, "GET", "/oauth/callback?state=unknown&code=x")).status).toBe(400);
    const started = new URL((await request(admin, "POST", `${base}/oauth`)).body.authorizationUrl);
    const back = new URL((await fetch(started, { redirect: "manual" })).headers.get("location")!);
    back.searchParams.set("iss", "https://evil.example.test");
    expect((await request(undefined, "GET", `/oauth/callback${back.search}`)).body).toContain("another issuer");
    expect((await request(admin, "GET", `/teams/${teamId}/agents/${agent.id}/credentials`)).body.credentials).toEqual([]);
    expect((await request(admin, "PUT", base, { key: "k" })).status).toBe(409);
    const keyed = await setUp("key", await service({ tools: [echo], auth: { token: "t".repeat(40) } }));
    expect((await request(keyed.admin, "POST", `${keyed.base}/oauth`)).status).toBe(409);
  });
});
