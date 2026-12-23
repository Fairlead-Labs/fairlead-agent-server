import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiApp } from "../../src/server/api.js";
import { createDirectoryApp } from "../../src/server/directory-api.js";
import { createOidcVerifier } from "../../src/server/oidc.js";
import { hostTokenSender } from "../../src/server/senders.js";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../src/testing/index.js";
import { newAgent } from "../support/db.js";
import { startWorld, type World } from "../support/world.js";

/**
 * A team's credit through the API (requirement 0006, CR8): the host sets
 * the monthly budget and adds prepaid grants by its own credential; an
 * installation admin overrides the budget and corrects grants; the team's
 * admins set caps; every member reads it. A real loopback OIDC issuer and
 * PGlite.
 */

const AUDIENCE = "https://agents.example.test";
const ADMIN_ROLE = "agent-server-admin";
const HOST = "host-credential-of-the-test-0001";
let w: World;
let issuer: FakeOidcIssuer;
let app: Hono;

beforeAll(async () => {
  w = await startWorld();
  issuer = await startFakeOidcIssuer();
  const verify = createOidcVerifier({ issuer: issuer.url, audience: AUDIENCE, rolesClaim: "groups", adminRole: ADMIN_ROLE });
  app = new Hono();
  app.route(
    "/",
    createApiApp({
      directory: w.directory,
      verify,
      store: w.store,
      agents: w.agents,
      connections: w.connections,
      sealer: w.sealer,
      work: w.work,
      sessionSettings: w.sessionSettings,
      senders: hostTokenSender(HOST),
      instance: { models: w.instanceModels, credit: w.credit, keyNames: ["anthropic-eu"], identity: false },
      publicUrl: "http://127.0.0.1:9",
      now: () => w.at,
    }),
  );
  app.route("/", createDirectoryApp({ directory: w.directory, verify, teamCreation: "users" }));
});
afterAll(async () => {
  await issuer.close();
  await w.close();
});

async function request(token: string | undefined, method: string, path: string, body?: unknown) {
  const response = await app.request(path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}
async function person(groups: string[] = []) {
  const token = issuer.token({ sub: randomUUID(), aud: AUDIENCE, email: `${randomUUID()}@example.test`, email_verified: true, groups });
  return { token, id: (await request(token, "GET", "/me")).body.user.id as string };
}
async function team() {
  const [admin, member] = [await person(), await person()];
  const teamId = (await request(admin.token, "POST", "/teams", { name: "Finance" })).body.id as string;
  await request(admin.token, "POST", `/teams/${teamId}/members`, { userId: member.id, role: "member" });
  const agent = newAgent(teamId);
  await w.agents.forTeam(teamId).insertAgent(agent);
  return { teamId, admin, member, agentId: agent.id };
}

describe("a team's credit (requirement 0006)", () => {
  it("CR8: the host sets the month's budget and threshold and adds grants once per reference; an admin overrides and corrects; the team's admins cap an agent or a member; every member reads it", async () => {
    const root = await person([ADMIN_ROLE]);
    const { teamId, admin, member, agentId } = await team();
    expect((await request(HOST, "PUT", `/teams/${teamId}/credit`, { monthlyMicros: 20_000_000, lowMicros: 5_000_000 })).body).toMatchObject({ monthlyMicros: 20_000_000, limitMicros: 20_000_000, lowMicros: 5_000_000 });
    expect(await request(HOST, "POST", `/teams/${teamId}/credit/grants`, { amountMicros: 50_000_000, reference: "charge-1" })).toMatchObject({ status: 201, body: { amountMicros: 50_000_000, grantedBy: "host" } });
    expect((await request(HOST, "POST", `/teams/${teamId}/credit/grants`, { amountMicros: 50_000_000, reference: "charge-1" })).status).toBe(200);
    expect((await request(root.token, "PUT", `/teams/${teamId}/credit`, { overrideMicros: 30_000_000 })).body).toMatchObject({ monthlyMicros: 20_000_000, overrideMicros: 30_000_000, limitMicros: 30_000_000 });
    expect(await request(root.token, "POST", `/teams/${teamId}/credit/grants`, { amountMicros: -10_000_000, reference: "correction-1", note: "Charged twice" })).toMatchObject({ status: 201, body: { grantedBy: "admin", note: "Charged twice" } });
    expect((await request(admin.token, "PUT", `/teams/${teamId}/credit/caps/agent/${agentId}`, { monthlyMicros: 5_000_000 })).status).toBe(200);
    expect((await request(admin.token, "PUT", `/teams/${teamId}/credit/caps/user/${member.id}`, { monthlyMicros: 2_000_000 })).status).toBe(200);
    const read = await request(member.token, "GET", `/teams/${teamId}/credit`);
    expect(read).toMatchObject({
      status: 200,
      body: { hasCredit: true, limitMicros: 30_000_000, prepaidMicros: 40_000_000, spentMicros: 0, month: "2026-11", resetsAt: "2026-12-01T00:00:00.000Z", caps: [{ subject: "agent", subjectId: agentId }, { subject: "user", subjectId: member.id }] },
    });
    expect((await request(admin.token, "GET", `/teams/${teamId}/credit/grants`)).body.grants.map((g: { reference: string }) => g.reference)).toEqual(["charge-1", "correction-1"]);
    expect((await request(admin.token, "DELETE", `/teams/${teamId}/credit/caps/user/${member.id}`)).status).toBe(204);
    expect((await request(root.token, "PUT", `/teams/${teamId}/credit`, { overrideMicros: null })).body).toMatchObject({ limitMicros: 20_000_000 });
  });

  it("CR11: the host reads its team's credit and caps each grant it adds; a grant above the cap is refused, an installation admin's is not", async () => {
    const root = await person([ADMIN_ROLE]);
    const { teamId } = await team();
    expect((await request(HOST, "PUT", `/teams/${teamId}/credit`, { monthlyMicros: null, grantMaxMicros: 100_000_000 })).body).toMatchObject({ grantMaxMicros: 100_000_000 });
    expect((await request(HOST, "POST", `/teams/${teamId}/credit/grants`, { amountMicros: 100_000_001, reference: "too-much" })).status).toBe(400);
    expect((await request(HOST, "POST", `/teams/${teamId}/credit/grants`, { amountMicros: 100_000_000, reference: "charge-1" })).status).toBe(201);
    expect((await request(root.token, "POST", `/teams/${teamId}/credit/grants`, { amountMicros: 200_000_000, reference: "deal-1", note: "By contract" })).status).toBe(201);
    expect(await request(HOST, "GET", `/teams/${teamId}/credit`)).toMatchObject({ status: 200, body: { prepaidMicros: 300_000_000, grantMaxMicros: 100_000_000 } });
    // The host lists them too, for a product where somebody else than the team's admins manages what was paid.
    expect((await request(HOST, "GET", `/teams/${teamId}/credit/grants`)).body.grants.map((g: { reference: string }) => g.reference)).toEqual(["charge-1", "deal-1"]);
    // A reference already granted answers its first grant even once the cap went below it (a paid charge granted again after a downgrade).
    await request(HOST, "PUT", `/teams/${teamId}/credit`, { monthlyMicros: null, grantMaxMicros: 50_000_000 });
    expect(await request(HOST, "POST", `/teams/${teamId}/credit/grants`, { amountMicros: 100_000_000, reference: "charge-1" })).toMatchObject({ status: 200, body: { reference: "charge-1", amountMicros: 100_000_000 } });
    expect((await request(HOST, "POST", `/teams/${teamId}/credit/grants`, { amountMicros: 100_000_000, reference: "charge-new" })).status).toBe(400);
    expect(await request(HOST, "GET", `/teams/${teamId}/credit`)).toMatchObject({ body: { prepaidMicros: 300_000_000 } });
    await request(HOST, "PUT", `/teams/${teamId}/credit`, { monthlyMicros: null, grantMaxMicros: 100_000_000 });
    // Left out, the cap stays; null lifts it.
    expect((await request(HOST, "PUT", `/teams/${teamId}/credit`, { monthlyMicros: null })).body).toMatchObject({ grantMaxMicros: 100_000_000 });
    expect((await request(HOST, "PUT", `/teams/${teamId}/credit`, { monthlyMicros: null, grantMaxMicros: null })).body).toMatchObject({ grantMaxMicros: null });
    expect((await request(HOST, "POST", `/teams/${teamId}/credit/grants`, { amountMicros: 500_000_000, reference: "charge-2" })).status).toBe(201);
    // Negative: another credential reads nothing, an unknown team is 404, a cap below zero is 400.
    for (const path of ["credit", "credit/grants"]) {
      expect((await request("not-the-host", "GET", `/teams/${teamId}/${path}`)).status).toBe(401);
      expect((await request(HOST, "GET", `/teams/${randomUUID()}/${path}`)).status).toBe(404);
    }
    expect((await request(HOST, "PUT", `/teams/${teamId}/credit`, { monthlyMicros: null, grantMaxMicros: -1 })).status).toBe(400);
  });

  it("negative (CR8): the host sets no override and corrects nothing; a team admin sets no credit and adds no grant; a member sets no cap; no one reads another team's credit; a team without credit makes no profile on an instance model, its organization's admins do", async () => {
    const root = await person([ADMIN_ROLE]);
    const { teamId, admin, member, agentId } = await team();
    const other = await team();
    for (const given of [{ overrideMicros: 1 }, { monthlyMicros: -1 }, { monthlyMicros: 1, extra: true }, {}])
      expect((await request(HOST, "PUT", `/teams/${teamId}/credit`, given)).status).toBe(400);
    for (const given of [{ amountMicros: -1, reference: "r" }, { amountMicros: 0, reference: "r" }, { amountMicros: 1, reference: "r", note: "n" }, { amountMicros: 1, reference: "" }])
      expect((await request(HOST, "POST", `/teams/${teamId}/credit/grants`, given)).status).toBe(400);
    expect((await request("not-the-host", "PUT", `/teams/${teamId}/credit`, { monthlyMicros: 1 })).status).toBe(401);
    expect((await request(HOST, "PUT", `/teams/${randomUUID()}/credit`, { monthlyMicros: 1 })).status).toBe(404);
    expect(await request(admin.token, "PUT", `/teams/${teamId}/credit`, { overrideMicros: 1 })).toMatchObject({ status: 403, body: { error: "Installation admin required" } });
    expect((await request(admin.token, "POST", `/teams/${teamId}/credit/grants`, { amountMicros: 1, reference: "r", note: "mine" })).status).toBe(403);
    expect((await request(root.token, "POST", `/teams/${teamId}/credit/grants`, { amountMicros: 1, reference: "r" })).status).toBe(400);
    expect((await request(member.token, "PUT", `/teams/${teamId}/credit/caps/agent/${agentId}`, { monthlyMicros: 1 })).status).toBe(403);
    expect((await request(member.token, "GET", `/teams/${teamId}/credit/grants`)).status).toBe(403);
    expect((await request(admin.token, "PUT", `/teams/${teamId}/credit/caps/agent/${other.agentId}`, { monthlyMicros: 1 })).status).toBe(404);
    expect((await request(admin.token, "PUT", `/teams/${teamId}/credit/caps/user/${other.member.id}`, { monthlyMicros: 1 })).status).toBe(404);
    expect((await request(admin.token, "PUT", `/teams/${teamId}/credit/caps/team/x`, { monthlyMicros: 1 })).status).toBe(404);
    for (const [method, path] of [
      ["GET", `/teams/${other.teamId}/credit`],
      ["GET", `/teams/${other.teamId}/credit/grants`],
      ["PUT", `/teams/${other.teamId}/credit/caps/agent/${other.agentId}`],
    ] as const)
      expect((await request(admin.token, method, path, method === "PUT" ? { monthlyMicros: 1 } : undefined)).status).toBe(404);
    expect(await request(other.admin.token, "GET", `/teams/${other.teamId}/credit/grants`)).toMatchObject({ status: 200, body: { grants: [] } });

    const model = await w.instanceModels.create(
      { name: "Sonnet", provider: "claude-api", model: "claude-sonnet-5-5", keyName: "anthropic-eu", region: null, project: null, effort: null, cacheWindow: "5m" },
      { input: 1, cacheRead: 1, cacheWrite: 1, output: 1 },
      w.at.toISOString(),
    );
    await w.instanceModels.update(model.id, 1, { recommended: true }, w.at.toISOString());
    expect(await request(admin.token, "POST", `/teams/${teamId}/profiles/recommended`, { instanceModelId: model.id })).toMatchObject({ status: 409, body: { error: "No model credit" } });
    // The organization's profile serves teams with credit and without: each run is paid from its own team's credit.
    expect((await request(admin.token, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { name: "Fairlead", provider: "instance", instanceModelId: model.id })).status).toBe(201);
  });
});
