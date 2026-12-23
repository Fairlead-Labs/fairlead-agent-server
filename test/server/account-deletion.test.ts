import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inTeam } from "../../src/db/sql-database.js";
import { createAccountDeletion } from "../../src/deletion.js";
import { createApiApp } from "../../src/server/api.js";
import { createDirectoryApp } from "../../src/server/directory-api.js";
import { createOidcVerifier } from "../../src/server/oidc.js";
import { hostIdentitySender, hostTokenSender } from "../../src/server/senders.js";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../src/testing/index.js";
import { HOST_TOKEN, startWorld, type World } from "../support/world.js";

/**
 * Deleted accounts (requirement 0003, DL1–DL4, DL6): the sign-in service's
 * `POST /users/deleted` and `POST /users/deletion-check`, over a real
 * loopback issuer and PGlite.
 */

const AUDIENCE = "https://agents.example.test";
const DELETION_AUDIENCE = "https://agents.example.test/users/deleted";
const SIGN_IN_SERVICE = "sign-in-service@example.test";
let w: World;
let issuer: FakeOidcIssuer;
let app: Hono;

beforeAll(async () => {
  w = await startWorld();
  issuer = await startFakeOidcIssuer();
  const verify = createOidcVerifier({ issuer: issuer.url, audience: AUDIENCE, rolesClaim: "groups", adminRole: "agent-server-admin" });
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
      coordination: w.coordination,
      sessionSettings: w.sessionSettings,
      senders: hostTokenSender(HOST_TOKEN),
      accountDeletion: {
        callers: hostIdentitySender({ issuer: issuer.url, audience: DELETION_AUDIENCE, subject: SIGN_IN_SERVICE }),
        deleteUser: createAccountDeletion({ db: w.db, directory: w.directory, work: w.work, now: () => w.at }),
      },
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

interface Person {
  subject: string;
  token: string;
  id: string;
}
async function person(): Promise<Person> {
  const subject = randomUUID();
  const token = issuer.token({ sub: subject, aud: AUDIENCE, email: `${subject}@example.test`, email_verified: true, groups: [] });
  return { subject, token, id: (await request(token, "GET", "/me")).body.user.id };
}
const deletion = (subject: string, token = issuer.token({ sub: SIGN_IN_SERVICE, aud: DELETION_AUDIENCE })) => request(token, "POST", "/users/deleted", { issuer: issuer.url, subject });
const rowsIn = async (teamId: string, sql: string) => (await inTeam(w.db, teamId, (tx) => tx.query<Record<string, unknown>>(sql, [teamId]))).rows;
const userRow = async (subject: string) =>
  (await w.db.query<{ email: string | null; deleted_at: Date | null }>("SELECT email, deleted_at FROM directory.users WHERE issuer = $1 AND subject = $2", [issuer.url, subject])).rows[0];

/** A person with a one-member team of their own (a team agent on its profile with a session) and, in a team, a personal agent on the team's profile with an open session, owner marks on a team agent's session and as its default owner. */
async function personWithEverything(admin: Person, teamId: string, teamAgentId: string) {
  const who = await person();
  expect((await request(admin.token, "POST", `/teams/${teamId}/members`, { userId: who.id, role: "member" })).status).toBe(204);
  const solo = (await request(who.token, "POST", "/teams", { name: "Mine" })).body.id as string;
  const soloProfile = await request(who.token, "POST", `/organizations/${await w.organizationOf(solo)}/profiles`, { name: "Mine", provider: "claude-api", model: "claude-sonnet-5-5", apiKey: "sk-test" });
  const soloAgent = await request(who.token, "POST", `/teams/${solo}/agents`, { name: "Mine", profileId: soloProfile.body.id });
  expect((await request(who.token, "POST", `/teams/${solo}/agents/${soloAgent.body.id}/sessions`, { message: "Sort my mail." })).status).toBe(201);
  expect((await request(who.token, "PUT", `/teams/${solo}/session-settings`, { toolDetails: "team" })).status).toBe(200);
  const profile = await request(admin.token, "POST", `/organizations/${await w.organizationOf(teamId)}/profiles`, { name: "Claude", provider: "claude-api", model: "claude-sonnet-5-5", apiKey: "sk-test" });
  const agent = await request(who.token, "POST", `/teams/${teamId}/agents`, { name: "Helper", personal: true, profileId: profile.body.id });
  const session = await request(who.token, "POST", `/teams/${teamId}/agents/${agent.body.id}/sessions`, { message: "Draft the minutes." });
  expect(session.status).toBe(201);
  const teamSession = await request(admin.token, "POST", `/teams/${teamId}/agents/${teamAgentId}/sessions`, { message: "Book invoice 7.", ownerUserIds: [admin.id, who.id] });
  expect(teamSession.status).toBe(201);
  return { who, solo, agentId: agent.body.id as string, profileId: profile.body.id as string, sessionId: session.body.sessionId as string, teamSessionId: teamSession.body.sessionId as string };
}

describe("deleted accounts (requirement 0003)", () => {
  it("DL1–DL3: the sign-in service's identity marks the user deleted; their personal agents in teams and their owner marks go; a team's own records stay, a one-member team's too; another user's stay", async () => {
    const admin = await person();
    const teamId = (await request(admin.token, "POST", "/teams", { name: "Finance" })).body.id as string;
    const teamAgent = await request(admin.token, "POST", `/teams/${teamId}/agents`, { name: "Clerk" });
    const ada = await personWithEverything(admin, teamId, teamAgent.body.id);
    const bob = await personWithEverything(admin, teamId, teamAgent.body.id);
    const defaults = await request(admin.token, "PATCH", `/teams/${teamId}/agents/${teamAgent.body.id}`, { version: teamAgent.body.version, defaultOwnerUserIds: [ada.who.id, bob.who.id] });
    expect(defaults.status).toBe(200);

    expect(await deletion(ada.who.subject)).toMatchObject({ status: 204 });

    // DL1: the row stays, marked, without its email; the person is never let in again.
    expect(await userRow(ada.who.subject)).toMatchObject({ email: null, deleted_at: w.at });
    expect((await request(ada.who.token, "GET", "/me")).status).toBe(401);
    expect((await request(ada.who.token, "GET", `/teams/${teamId}/agents`)).status).toBe(401);
    // Negative (DL2): a team the person alone was in is a team like any: its agents, profiles, sessions and settings stay, and so does its directory row.
    for (const table of ["agents", "sessions", "session_activity", "team_session_settings"])
      expect((await rowsIn(ada.solo, `SELECT 1 FROM ${table} WHERE team_id = $1`)).length, table).toBe(1);
    expect(await (await w.profiles(ada.solo)).listProfiles(), "its organization's profile stays").toHaveLength(1);
    expect((await w.db.query("SELECT 1 FROM directory.teams WHERE id = $1", [ada.solo])).rows).toHaveLength(1);
    expect((await w.directory.agents(ada.solo)).length, "its agent stays in the directory").toBe(1);
    // DL2: the personal agent in the team removed (the directory's mark), its session closed; the team's profile it used stays.
    expect((await w.agents.forTeam(teamId).findAgent(ada.agentId))?.removedAt).not.toBeNull();
    expect(await w.directory.agents(teamId, { id: ada.agentId, removed: true })).toEqual([expect.objectContaining({ ownerUserId: ada.who.id, removedAt: w.at.toISOString() })]);
    expect(await w.directory.agents(teamId, { ownerUserId: ada.who.id }), "listed no more").toEqual([]);
    expect(await w.store.forTeam(teamId).findSession(ada.sessionId)).toMatchObject({ state: "closed", closeReason: "agent-removed" });
    expect(await w.agents.forTeam(teamId).findProfile(ada.profileId)).toBeDefined();
    // DL2: the owner marks dropped.
    expect((await w.store.forTeam(teamId).findSession(ada.teamSessionId))?.ownerUserIds).toEqual([admin.id]);
    expect((await w.agents.forTeam(teamId).findAgent(teamAgent.body.id))?.defaultOwnerUserIds).toEqual([bob.who.id]);

    // Negative: another user's records are untouched.
    expect(await userRow(bob.who.subject)).toMatchObject({ deleted_at: null });
    expect((await request(bob.who.token, "GET", "/me")).status).toBe(200);
    for (const table of ["agents", "session_activity", "team_session_settings"]) expect((await rowsIn(bob.solo, `SELECT 1 FROM ${table} WHERE team_id = $1`)).length, table).toBe(1);
    expect((await w.agents.forTeam(teamId).findAgent(bob.agentId))?.removedAt).toBeNull();
    expect((await w.directory.agents(bob.solo)).length).toBe(1);
    expect(await w.directory.agents(teamId, { ownerUserId: bob.who.id })).toEqual([expect.objectContaining({ id: bob.agentId, removedAt: null })]);
    expect(await w.store.forTeam(teamId).findSession(bob.sessionId)).toMatchObject({ state: "open" });
    expect(await w.agents.forTeam(teamId).findProfile(bob.profileId)).toBeDefined();
    expect((await w.store.forTeam(teamId).findSession(bob.teamSessionId))?.ownerUserIds).toEqual([admin.id, bob.who.id]);

    // DL3: twice is the same, the first time kept.
    const first = w.at;
    w.advance(3_600_000);
    expect((await deletion(ada.who.subject)).status).toBe(204);
    expect(await userRow(ada.who.subject)).toMatchObject({ deleted_at: first });
  });

  it("DL2: they leave every team memory proposal's owners; another's marks untouched", async () => {
    const admin = await person();
    const teamId = (await request(admin.token, "POST", "/teams", { name: "Finance" })).body.id as string;
    const teamAgent = await request(admin.token, "POST", `/teams/${teamId}/agents`, { name: "Clerk" });
    const ada = await personWithEverything(admin, teamId, teamAgent.body.id);
    const bob = await personWithEverything(admin, teamId, teamAgent.body.id);
    const stamp = w.at.toISOString();
    await inTeam(w.db, teamId, (tx) =>
      tx.query("INSERT INTO memory_proposals (id, team_id, session_id, lines, owner_user_ids, created_at, claimed_at) VALUES ($1, $2, $3, NULL, $4, $5, $5)", [randomUUID(), teamId, ada.teamSessionId, [admin.id, ada.who.id, bob.who.id], stamp]),
    );

    expect((await deletion(ada.who.subject)).status).toBe(204);
    expect((await rowsIn(teamId, "SELECT owner_user_ids FROM memory_proposals WHERE team_id = $1"))[0]!["owner_user_ids"]).toEqual([admin.id, bob.who.id]);
  });

  it("DL1: a person the server never saw is marked too, so a product sharing the directory learns of it", async () => {
    const subject = randomUUID();
    expect((await deletion(subject)).status).toBe(204);
    expect(await userRow(subject)).toMatchObject({ email: null, deleted_at: w.at });
  });

  it("negative (DL4): the host's credential, a person's token, a token for another audience or subject, a forged one or none is 401, and nothing is marked; a body without an issuer or subject is 400", async () => {
    const ada = await person();
    for (const token of [
      HOST_TOKEN,
      ada.token,
      issuer.token({ sub: SIGN_IN_SERVICE, aud: AUDIENCE }),
      issuer.token({ sub: "someone@example.test", aud: DELETION_AUDIENCE }),
      issuer.forged({ sub: SIGN_IN_SERVICE, aud: DELETION_AUDIENCE }),
      undefined,
    ])
      expect((await request(token, "POST", "/users/deleted", { issuer: issuer.url, subject: ada.subject })).status).toBe(401);
    expect(await userRow(ada.subject)).toMatchObject({ deleted_at: null });
    expect((await request(ada.token, "GET", "/me")).status).toBe(200);
    const service = issuer.token({ sub: SIGN_IN_SERVICE, aud: DELETION_AUDIENCE });
    for (const body of [{}, { issuer: issuer.url }, { subject: ada.subject }, { issuer: issuer.url, subject: "with space" }])
      expect((await request(service, "POST", "/users/deleted", body)).status).toBe(400);
  });
});

describe("the deletion check (requirement 0003, DL6)", () => {
  const check = (subject: string, token: string | undefined) => request(token, "POST", "/users/deletion-check", { issuer: issuer.url, subject });
  const asked = (subject: string) => check(subject, issuer.token({ sub: SIGN_IN_SERVICE, aud: DELETION_AUDIENCE }));
  /** The directory's rows as a person's deletion would touch them, to show the check changes none. */
  const directoryRows = async () => [
    (await w.db.query("SELECT id, email, deleted_at FROM directory.users ORDER BY id")).rows,
    (await w.db.query("SELECT team_id, user_id, role FROM directory.members ORDER BY team_id, user_id")).rows,
    (await w.db.query("SELECT id, name FROM directory.teams ORDER BY id")).rows,
    (await w.db.query("SELECT id, removed_at FROM directory.agents ORDER BY id")).rows,
  ];

  it("lists each team the user is the only admin of while another member's account is live; a second admin, a team of their own, a deleted other member, a plain membership, an unknown or a deleted user list nothing; nothing changes", async () => {
    const ada = await person();
    const bob = await person();
    const cy = await person();
    const finance = await w.directory.createTeam(ada.id, "Finance");
    await w.directory.addMember(finance.id, bob.id, "member");
    const legal = await w.directory.createTeam(ada.id, "Legal");
    await w.directory.addMember(legal.id, bob.id, "member");
    await w.directory.setRole(legal.id, bob.id, "admin");
    await w.directory.createTeam(ada.id, "Mine");
    const audit = await w.directory.createTeam(ada.id, "Audit");
    await w.directory.addMember(audit.id, cy.id, "member");
    // Cy is the only admin of Desk, with Bob in it, when Cy's account is deleted.
    await w.directory.addMember((await w.directory.createTeam(cy.id, "Desk")).id, bob.id, "member");
    expect((await deletion(cy.subject)).status).toBe(204);
    const before = await directoryRows();

    // Finance alone of the teams: Legal has a second admin, Mine is Ada's alone, Audit's other member is deleted.
    // Its organization with it, and Legal's: Bob is no organization admin.
    const { status, body } = await asked(ada.subject);
    const [team, ...organizations] = (body as { onlyAdminOf: { id: string; name: string }[] }).onlyAdminOf;
    expect([status, team]).toEqual([200, { id: finance.id, name: "Finance" }]);
    expect(organizations.sort((a, b) => a.name.localeCompare(b.name))).toEqual([{ id: finance.organizationId, name: "Finance" }, { id: legal.organizationId, name: "Legal" }]);
    // Negative: Bob, a plain member of Finance and Desk and an admin beside Ada in Legal; Cy, deleted though Desk's only admin; someone never seen.
    expect(await asked(bob.subject)).toEqual({ status: 200, body: { onlyAdminOf: [] } });
    expect(await asked(cy.subject)).toEqual({ status: 200, body: { onlyAdminOf: [] } });
    expect(await asked(randomUUID())).toEqual({ status: 200, body: { onlyAdminOf: [] } });
    // Negative: the check changes nothing, and makes no row for a subject it never saw.
    expect(await directoryRows()).toEqual(before);
    expect((await request(ada.token, "GET", "/me")).status).toBe(200);
  });

  it("DL6: a team whose other admin's account is deleted is listed while a live member remains; an open invitation is no member; a team gone in a product sharing the directory is not listed, one whose deletion is still ahead is", async () => {
    const ada = await person();
    const bob = await person();
    const dee = await person();
    const desk = await w.directory.createTeam(ada.id, "Desk");
    await w.directory.addMember(desk.id, dee.id, "admin");
    await w.directory.addMember(desk.id, bob.id, "member");
    expect((await deletion(dee.subject)).status).toBe(204);
    const invited = await w.directory.createTeam(ada.id, "Invited");
    await w.directory.invite(invited.id, { email: "cy@example.test", role: "member", expiresAt: new Date(w.at.getTime() + 86_400_000) });
    const gone = await w.directory.createTeam(ada.id, "Gone");
    await w.directory.addMember(gone.id, bob.id, "member");
    const closing = await w.directory.createTeam(ada.id, "Closing");
    await w.directory.addMember(closing.id, bob.id, "member");
    await w.db.query("UPDATE directory.teams SET gone_at = $2 WHERE id = $1", [gone.id, new Date(w.at.getTime() - 1)]);
    await w.db.query("UPDATE directory.teams SET gone_at = $2 WHERE id = $1", [closing.id, new Date(w.at.getTime() + 3_600_000)]);

    const { status, body } = await asked(ada.subject);
    expect(status).toBe(200);
    expect((body as { onlyAdminOf: { name: string }[] }).onlyAdminOf.map((team) => team.name).sort()).toEqual(["Closing", "Closing", "Desk", "Desk"]);
  });

  it("DL7: lists an organization whose only live admin the user is while somebody else is in it, by a team or a department's right; negative: with a second live admin, with nobody else, for whoever is no organization admin, and once its teams are gone or moved away", async () => {
    const [ada, bob, cy, dee] = [await person(), await person(), await person(), await person()];
    const organizationOf = async (name: string) => {
      const team = await w.directory.createTeam(ada.id, name);
      await w.directory.addMember(team.id, bob.id, "admin");
      return team;
    };
    const admin = (organizationId: string, userId: string) => w.db.query("INSERT INTO directory.organization_admins (organization_id, user_id, granted_at) VALUES ($1, $2, $3)", [organizationId, userId, w.at]);
    const names = async (subject: string) => ((await asked(subject)).body as { onlyAdminOf: { name: string }[] }).onlyAdminOf.map((one) => one.name).sort();
    const acme = await organizationOf("Acme");
    // Alone in it but for a department's admin, who is in no team.
    const quiet = await w.directory.createTeam(ada.id, "Quiet");
    await w.db.query("INSERT INTO directory.department_admins (department_id, user_id, granted_at) VALUES ($1, $2, $3)", [quiet.departmentId, dee.id, w.at]);
    await w.directory.createTeam(ada.id, "Alone");
    const shared = await organizationOf("Shared");
    await admin(shared.organizationId, cy.id);
    const gone = await organizationOf("Gone");
    await w.db.query("UPDATE directory.teams SET gone_at = $2 WHERE id = $1", [gone.id, new Date(w.at.getTime() - 1)]);

    // Its only team moved to another organization, a department's admin left behind: no team, so gone for the product too.
    const moved = await w.directory.createTeam(ada.id, "Moved");
    await w.db.query("INSERT INTO directory.department_admins (department_id, user_id, granted_at) VALUES ($1, $2, $3)", [moved.departmentId, dee.id, w.at]);
    await w.db.query("UPDATE directory.teams SET department_id = $2 WHERE id = $1", [moved.id, gone.departmentId]);

    // Made in the same moment, so in either order.
    const { onlyAdminOf } = (await asked(ada.subject)).body as { onlyAdminOf: { id: string; name: string }[] };
    expect(onlyAdminOf.sort((a, b) => a.name.localeCompare(b.name))).toEqual([{ id: acme.organizationId, name: "Acme" }, { id: quiet.organizationId, name: "Quiet" }]);
    for (const { subject } of [bob, cy, dee]) expect(await names(subject)).toEqual([]);
    // A second admin whose account is deleted is none.
    expect((await deletion(cy.subject)).status).toBe(204);
    expect(await names(ada.subject)).toEqual(["Acme", "Quiet", "Shared"]);
    await admin(acme.organizationId, bob.id);
    expect(await names(ada.subject)).toEqual(["Quiet", "Shared"]);
  });

  it("negative (DL6): the host's credential, a person's token, a token for another audience or subject, a forged one or none is 401; without the sign-in service configured it is 401 too; a body without an issuer or subject is 400", async () => {
    const ada = await person();
    await w.directory.addMember((await w.directory.createTeam(ada.id, "Finance")).id, (await person()).id, "member");
    for (const token of [
      HOST_TOKEN,
      ada.token,
      issuer.token({ sub: SIGN_IN_SERVICE, aud: AUDIENCE }),
      issuer.token({ sub: "someone@example.test", aud: DELETION_AUDIENCE }),
      issuer.forged({ sub: SIGN_IN_SERVICE, aud: DELETION_AUDIENCE }),
      undefined,
    ])
      expect(await check(ada.subject, token)).toEqual({ status: 401, body: { error: "Invalid credential" } });
    const service = issuer.token({ sub: SIGN_IN_SERVICE, aud: DELETION_AUDIENCE });
    for (const body of [{}, { issuer: issuer.url }, { subject: ada.subject }, { issuer: issuer.url, subject: "with space" }])
      expect(await request(service, "POST", "/users/deletion-check", body)).toEqual({ status: 400, body: { error: "Invalid request" } });

    const unconfigured = createApiApp({
      directory: w.directory,
      verify: createOidcVerifier({ issuer: issuer.url, audience: AUDIENCE, rolesClaim: "groups", adminRole: "agent-server-admin" }),
      store: w.store,
      agents: w.agents,
      connections: w.connections,
      sealer: w.sealer,
      work: w.work,
      sessionSettings: w.sessionSettings,
      senders: hostTokenSender(HOST_TOKEN),
      publicUrl: "http://127.0.0.1:9",
    });
    const response = await unconfigured.request("/users/deletion-check", {
      method: "POST",
      headers: { Authorization: `Bearer ${service}`, "Content-Type": "application/json" },
      body: JSON.stringify({ issuer: issuer.url, subject: ada.subject }),
    });
    expect(response.status).toBe(401);
  });
});
