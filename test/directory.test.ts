import { PGlite } from "@electric-sql/pglite";
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../src/migrations.js";
import { createDirectory, DirectoryError, isAgentDescription, isAgentName, type Directory } from "../src/directory/index.js";

/** Requirement 0003 (D1–D9): the directory on real Postgres semantics (PGlite). */

let db: PGlite;
let at = new Date("2026-11-16T12:00:00.000Z");
let directory: Directory;
const later = (hours: number) => new Date(at.getTime() + hours * 3_600_000);

beforeAll(async () => {
  db = new PGlite();
  await migrateDatabase(db);
  directory = createDirectory(db, { now: () => at });
});

const user = (email: string | null = `${randomUUID()}@example.test`) => directory.signIn({ issuer: "https://id.example.test", subject: randomUUID(), email });
const refused = (code: DirectoryError["code"]) => expect.objectContaining({ name: "DirectoryError", code });

describe("the directory (requirement 0003)", () => {
  it("D1: a user is one issuer and subject, its email following the token's", async () => {
    const subject = randomUUID();
    const first = await directory.signIn({ issuer: "https://id.example.test", subject, email: "ada@example.test" });
    const again = await directory.signIn({ issuer: "https://id.example.test", subject, email: "ada@new.example.test" });
    expect(again).toMatchObject({ id: first.id, email: "ada@new.example.test" });
    expect((await directory.signIn({ issuer: "https://other.example.test", subject, email: "ada@example.test" })).id).not.toBe(first.id);
  });

  it("D2, D3: creating a team makes its creator its admin; members and a user's teams are listed, never another team's", async () => {
    const [ada, bob] = [await user(), await user()];
    const team = await directory.createTeam(ada.id, "  Finance  ");
    const other = await directory.createTeam(bob.id, "Sales");
    expect(team.name).toBe("Finance");
    expect(await directory.members(team.id)).toEqual([expect.objectContaining({ userId: ada.id, role: "admin", email: ada.email })]);
    expect(await directory.teamsOf(ada.id)).toEqual([expect.objectContaining({ id: team.id, name: "Finance", role: "admin" })]);
    expect((await directory.members(other.id)).map((member) => member.userId)).toEqual([bob.id]);
    await directory.renameTeam(team.id, "Finance EU");
    expect((await directory.teamsOf(ada.id))[0]!.name).toBe("Finance EU");
    for (const name of ["", "   ", "x".repeat(101)]) await expect(directory.createTeam(ada.id, name)).rejects.toEqual(refused("invalid"));
    await expect(directory.renameTeam(team.id, "")).rejects.toEqual(refused("invalid"));
    await expect(directory.renameTeam(randomUUID(), "Gone")).rejects.toEqual(refused("not-found"));
    expect(await directory.teamsOf(ada.id)).toHaveLength(1);
  });

  it("D4, D7: roles change and members go, but a team keeps an admin; adding a member twice changes nothing", async () => {
    const [ada, bob] = [await user(), await user()];
    const team = await directory.createTeam(ada.id, "Ops");
    await directory.addMember(team.id, bob.id, "member");
    await directory.addMember(team.id, bob.id, "admin");
    expect(await directory.roleOf(team.id, bob.id)).toBe("member");
    await expect(directory.setRole(team.id, ada.id, "member")).rejects.toEqual(refused("last-admin"));
    await expect(directory.removeMember(team.id, ada.id)).rejects.toEqual(refused("last-admin"));
    expect(await directory.roleOf(team.id, ada.id)).toBe("admin");
    await directory.setRole(team.id, bob.id, "admin");
    await directory.setRole(team.id, ada.id, "member");
    await directory.removeMember(team.id, ada.id);
    expect(await directory.roleOf(team.id, ada.id)).toBeUndefined();
    expect(await directory.teamsOf(ada.id)).toEqual([]);
    await expect(directory.removeMember(team.id, bob.id)).rejects.toEqual(refused("last-admin"));
    await expect(directory.setRole(team.id, ada.id, "admin")).rejects.toEqual(refused("not-found"));
    await expect(directory.addMember(randomUUID(), bob.id, "member")).rejects.toEqual(refused("not-found"));
  });

  it("D4: an admin whose account is deleted keeps no team its admin: the live one may not step down or leave while a live member remains", async () => {
    const [ada, bob, dee] = [await user(), await user(), await user()];
    const team = await directory.createTeam(ada.id, "Desk");
    await directory.addMember(team.id, dee.id, "admin");
    await directory.addMember(team.id, bob.id, "member");
    await directory.markDeleted({ issuer: "https://id.example.test", subject: (await db.query<{ subject: string }>("SELECT subject FROM directory.users WHERE id = $1", [dee.id])).rows[0]!.subject });
    await expect(directory.setRole(team.id, ada.id, "member")).rejects.toEqual(refused("last-admin"));
    await expect(directory.removeMember(team.id, ada.id)).rejects.toEqual(refused("last-admin"));
    expect(await directory.roleOf(team.id, ada.id)).toBe("admin");
    // The deleted admin's own row may go.
    await directory.removeMember(team.id, dee.id);
    expect(await directory.roleOf(team.id, dee.id)).toBeUndefined();
  });

  it("D5: an invitation is accepted once, by the user whose email matches; another email, a revoked or an expired one joins nobody", async () => {
    at = new Date("2026-11-16T12:00:00.000Z");
    const [ada, bob, eve] = [await user(), await user("Bob@Example.test"), await user("eve@example.test")];
    const noEmail = await user(null);
    const team = await directory.createTeam(ada.id, "Legal");
    const invitation = await directory.invite(team.id, { email: "bob@example.TEST", role: "member", expiresAt: later(24) });
    expect(await directory.invitations(team.id)).toEqual([expect.objectContaining({ id: invitation.id, email: "bob@example.test", role: "member" })]);
    await expect(directory.acceptInvitation(invitation.id, eve.id)).rejects.toEqual(refused("not-found"));
    await expect(directory.acceptInvitation(invitation.id, noEmail.id)).rejects.toEqual(refused("not-found"));
    await directory.acceptInvitation(invitation.id, bob.id);
    expect(await directory.roleOf(team.id, bob.id)).toBe("member");
    await expect(directory.acceptInvitation(invitation.id, bob.id)).rejects.toEqual(refused("not-found"));
    expect(await directory.invitations(team.id)).toEqual([]);

    const revoked = await directory.invite(team.id, { email: "eve@example.test", role: "admin", expiresAt: later(24) });
    await directory.revokeInvitation(team.id, revoked.id);
    await expect(directory.acceptInvitation(revoked.id, eve.id)).rejects.toEqual(refused("not-found"));
    const expiring = await directory.invite(team.id, { email: "eve@example.test", role: "admin", expiresAt: later(1) });
    at = later(1);
    await expect(directory.acceptInvitation(expiring.id, eve.id)).rejects.toEqual(refused("not-found"));
    expect(await directory.roleOf(team.id, eve.id)).toBeUndefined();
    // Another team's admin cannot revoke it by its id.
    const other = await directory.createTeam(eve.id, "Other");
    await expect(directory.revokeInvitation(other.id, expiring.id)).rejects.toEqual(refused("not-found"));
    await expect(directory.invite(team.id, { email: "not an email", role: "member", expiresAt: later(24) })).rejects.toEqual(refused("invalid"));
  });

  it("D6, D7: a join code is shown once, stored hashed, and joins with its role until spent, expired or revoked", async () => {
    at = new Date("2026-11-16T12:00:00.000Z");
    const [ada, bob, cy, dee] = [await user(), await user(), await user(), await user()];
    const team = await directory.createTeam(ada.id, "Support");
    const { code, record } = await directory.createJoinCode(team.id, { role: "member", expiresAt: later(24), uses: 2 });
    expect(code).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    const stored = await db.query<{ code_hash: string }>("SELECT code_hash FROM directory.join_codes WHERE id = $1", [record.id]);
    expect(stored.rows[0]!.code_hash).not.toContain(code);
    expect(JSON.stringify(await directory.joinCodes(team.id))).not.toContain(code);

    await expect(directory.join(`${code}x`, bob.id)).rejects.toEqual(refused("not-found"));
    await directory.join(code, bob.id);
    await directory.join(code, bob.id);
    expect(await directory.roleOf(team.id, bob.id)).toBe("member");
    expect((await directory.joinCodes(team.id))[0]!.usesLeft).toBe(1);
    await directory.join(code, cy.id);
    await expect(directory.join(code, dee.id)).rejects.toEqual(refused("not-found"));

    const admins = await directory.createJoinCode(team.id, { role: "admin", expiresAt: later(1), uses: 5 });
    // A member stays a member: a code admits, it does not promote.
    await directory.join(admins.code, bob.id);
    expect(await directory.roleOf(team.id, bob.id)).toBe("member");
    await directory.revokeJoinCode(team.id, admins.record.id);
    await expect(directory.join(admins.code, dee.id)).rejects.toEqual(refused("not-found"));
    const short = await directory.createJoinCode(team.id, { role: "member", expiresAt: later(1), uses: 5 });
    at = later(1);
    await expect(directory.join(short.code, dee.id)).rejects.toEqual(refused("not-found"));
    expect(await directory.roleOf(team.id, dee.id)).toBeUndefined();
    for (const uses of [0, -1, 1.5, 10_001]) await expect(directory.createJoinCode(team.id, { role: "member", expiresAt: later(24), uses })).rejects.toEqual(refused("invalid"));
  });

  it("D8: removing a team removes its members, invitations and codes, and nobody else's", async () => {
    at = new Date("2026-11-16T12:00:00.000Z");
    const ada = await user();
    const [gone, kept] = [await directory.createTeam(ada.id, "Gone"), await directory.createTeam(ada.id, "Kept")];
    const invitation = await directory.invite(gone.id, { email: "x@example.test", role: "member", expiresAt: later(24) });
    const { code } = await directory.createJoinCode(gone.id, { role: "member", expiresAt: later(24), uses: 1 });
    await directory.removeTeam(gone.id);
    expect((await directory.teamsOf(ada.id)).map((team) => team.id)).toEqual([kept.id]);
    await expect(directory.join(code, (await user()).id)).rejects.toEqual(refused("not-found"));
    await expect(directory.acceptInvitation(invitation.id, (await user("x@example.test")).id)).rejects.toEqual(refused("not-found"));
    await expect(directory.removeTeam(gone.id)).rejects.toEqual(refused("not-found"));
  });

  it("D9: the tables are in the schema `directory` with its own ledger, and nowhere else", async () => {
    const { rows } = await db.query<{ table_schema: string; table_name: string }>("SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema = 'directory' ORDER BY table_name");
    expect(rows.map((row) => `${row.table_schema}.${row.table_name}`)).toEqual(["directory.agents", "directory.department_admins", "directory.departments", "directory.invitations", "directory.join_codes", "directory.members", "directory.organization_admins", "directory.organizations", "directory.schema_migrations", "directory.teams", "directory.users"]);
    // The directory's columns name no server table: nothing in it refers outside the schema.
    const { rows: refs } = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM information_schema.referential_constraints r JOIN information_schema.table_constraints t ON t.constraint_name = r.unique_constraint_name WHERE r.constraint_schema = 'directory' AND t.table_schema <> 'directory'",
    );
    expect(refs[0]!.n).toBe(0);
  });

  it("D13: every team is a team, a one-member team too: it carries no kind, and nothing makes a personal space. Negative: no `personalSpace`, no `kind` or `personal_user_id` column", async () => {
    const [ada, bob] = [await user(), await user()];
    const solo = await directory.createTeam(ada.id, "Ada");
    expect(solo).toEqual({ id: solo.id, name: "Ada", createdAt: at.toISOString(), departmentId: expect.any(String), organizationId: expect.any(String) });
    expect(await directory.findTeam(solo.id)).toEqual(solo);
    expect((await directory.teamsOf(ada.id)).find((team) => team.id === solo.id)).toEqual({ ...solo, role: "admin" });
    expect((await directory.allTeams()).find((team) => team.id === solo.id)).toEqual(solo);
    await directory.addMember(solo.id, bob.id, "member");
    // Joined at the same instant: ordered by user id, so compared as a set.
    expect((await directory.members(solo.id)).map((member) => member.userId).sort()).toEqual([ada.id, bob.id].sort());
    expect("personalSpace" in directory).toBe(false);
    const { rows } = await db.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = 'directory' AND table_name = 'teams' ORDER BY column_name");
    expect(rows.map((row) => row.column_name)).toEqual(["created_at", "department_id", "gone_at", "id", "name", "retention_days"]);
  });

  it("OR1: a new team sits in its own organization and department, both named after it, its creator the organization's admin; a team made in a department joins that one's organization", async () => {
    const ada = await user();
    const acme = await directory.createTeam(ada.id, "Acme");
    const org = await db.query<{ name: string }>("SELECT name FROM directory.organizations WHERE id = $1", [acme.organizationId]);
    const dept = await db.query<{ name: string; organization_id: string }>("SELECT name, organization_id FROM directory.departments WHERE id = $1", [acme.departmentId]);
    expect(org.rows).toEqual([{ name: "Acme" }]);
    expect(dept.rows).toEqual([{ name: "Acme", organization_id: acme.organizationId }]);
    expect((await db.query("SELECT user_id FROM directory.organization_admins WHERE organization_id = $1", [acme.organizationId])).rows).toEqual([{ user_id: ada.id }]);
    const bob = await user();
    const sales = await directory.createTeam(bob.id, "Sales", { departmentId: acme.departmentId });
    expect(sales).toMatchObject({ departmentId: acme.departmentId, organizationId: acme.organizationId });
    // Bob is Sales' admin, not the organization's.
    expect((await db.query("SELECT user_id FROM directory.organization_admins WHERE organization_id = $1", [acme.organizationId])).rows).toEqual([{ user_id: ada.id }]);
  });

  it("negative (OR1): an unknown department or one that cannot be an id makes no team", async () => {
    const ada = await user();
    await expect(directory.createTeam(ada.id, "Lost", { departmentId: randomUUID() })).rejects.toEqual(refused("not-found"));
    await expect(directory.createTeam(ada.id, "Lost", { departmentId: "nope" })).rejects.toEqual(refused("not-found"));
    expect(await directory.teamsOf(ada.id)).toEqual([]);
  });

  it("OR2: a team written without a department (another product's insert) gets its own organization and department named after it", async () => {
    const id = randomUUID();
    await db.query("INSERT INTO directory.teams (id, name, created_at) VALUES ($1, 'Written', now())", [id]);
    const team = (await directory.findTeam(id))!;
    expect((await db.query("SELECT name FROM directory.organizations WHERE id = $1", [team.organizationId])).rows).toEqual([{ name: "Written" }]);
    expect((await db.query("SELECT name FROM directory.departments WHERE id = $1", [team.departmentId])).rows).toEqual([{ name: "Written" }]);
  });

  it("OR5: an organization's admin stands as an admin in every team of it, a department's admin in that department's, without membership; a member keeps their role, the higher of the two holding", async () => {
    const [ada, bob, chief, deputy] = [await user(), await user(), await user(), await user()];
    const first = await directory.createTeam(ada.id, "First");
    const second = await directory.createTeam(bob.id, "Second", { departmentId: first.departmentId });
    const elsewhere = randomUUID();
    await db.query("INSERT INTO directory.departments (id, organization_id, name, created_at) VALUES ($1, $2, 'Elsewhere', now())", [elsewhere, first.organizationId]);
    const third = await directory.createTeam(bob.id, "Third", { departmentId: elsewhere });
    const foreign = await directory.createTeam((await user()).id, "Foreign");
    await db.query("INSERT INTO directory.organization_admins (organization_id, user_id, granted_at) VALUES ($1, $2, now())", [first.organizationId, chief.id]);
    await db.query("INSERT INTO directory.department_admins (department_id, user_id, granted_at) VALUES ($1, $2, now())", [first.departmentId, deputy.id]);
    const standings = (userId: string) => Promise.all([first, second, third, foreign].map((team) => directory.standingIn(team.id, userId)));
    expect(await standings(chief.id)).toEqual(["admin", "admin", "admin", undefined]);
    expect(await standings(deputy.id)).toEqual(["admin", "admin", undefined, undefined]);
    expect(await standings(bob.id)).toEqual([undefined, "admin", "admin", undefined]);
    expect(await directory.roleOf(first.id, chief.id), "no membership comes of it").toBeUndefined();
    await directory.addMember(first.id, deputy.id, "member");
    expect(await directory.standingIn(first.id, deputy.id)).toBe("admin");

    // Negative: a grant taken away holds nothing at once, a member's own role stays; an id that cannot be one stands nowhere.
    await db.query("DELETE FROM directory.department_admins WHERE user_id = $1", [deputy.id]);
    await db.query("DELETE FROM directory.organization_admins WHERE user_id = $1", [chief.id]);
    expect(await standings(deputy.id)).toEqual(["member", undefined, undefined, undefined]);
    expect(await standings(chief.id)).toEqual([undefined, undefined, undefined, undefined]);
    expect(await directory.standingIn("nope", chief.id)).toBeUndefined();
    expect(await directory.standingIn(first.id, "nope")).toBeUndefined();
  });

  it("OR7: a team's admins are its own, its department's and its organization's, each since they last became one. Negative: no member, no deleted account, nobody of another team", async () => {
    const [ada, bob, cleo, dan] = [await user(), await user(), await user(), await user()];
    const team = await directory.createTeam(ada.id, "Legal");
    const other = await directory.createTeam(dan.id, "Sales");
    const start = at.toISOString();
    expect(await directory.adminsOf(team.id)).toEqual([{ userId: ada.id, since: start }]);
    await directory.addMember(team.id, bob.id, "member");
    at = later(24);
    await directory.setRole(team.id, bob.id, "admin");
    const promoted = at.toISOString();
    expect(await directory.adminsOf(team.id)).toEqual([{ userId: ada.id, since: start }, { userId: bob.id, since: promoted }]);
    at = later(24);
    await directory.setRole(team.id, bob.id, "admin");
    expect((await directory.adminsOf(team.id))[1], "one already stays one since then").toEqual({ userId: bob.id, since: promoted });
    await directory.setRole(team.id, bob.id, "member");
    expect((await directory.adminsOf(team.id)).map((admin) => admin.userId)).toEqual([ada.id]);
    await directory.setRole(team.id, bob.id, "admin");
    expect((await directory.adminsOf(team.id))[1], "and anew after a break").toEqual({ userId: bob.id, since: at.toISOString() });
    // Another product's own statement, which knows nothing of the date.
    await directory.setRole(team.id, bob.id, "member");
    await db.query("UPDATE directory.members SET role = 'admin' WHERE team_id = $1 AND user_id = $2", [team.id, bob.id]);
    expect(Math.abs(Date.parse((await directory.adminsOf(team.id)).find((admin) => admin.userId === bob.id)!.since) - Date.now())).toBeLessThan(60_000);
    await db.query("INSERT INTO directory.department_admins (department_id, user_id, granted_at) VALUES ($1, $2, $3)", [team.departmentId, cleo.id, "2026-10-01T00:00:00.000Z"]);
    expect((await directory.adminsOf(team.id))[0]).toEqual({ userId: cleo.id, since: "2026-10-01T00:00:00.000Z" });
    await directory.markDeleted({ issuer: cleo.issuer, subject: cleo.subject });
    expect((await directory.adminsOf(team.id)).map((admin) => admin.userId)).not.toContain(cleo.id);
    expect((await directory.adminsOf(other.id)).map((admin) => admin.userId)).toEqual([dan.id]);
    expect(await directory.adminsOf("none")).toEqual([]);
  });

  it("OR3: removing a team removes its organization with its last team, and keeps one that holds another. Negative: a department with a team cannot be deleted", async () => {
    const ada = await user();
    const alone = await directory.createTeam(ada.id, "Alone");
    await directory.removeTeam(alone.id);
    expect((await db.query("SELECT 1 FROM directory.organizations WHERE id = $1", [alone.organizationId])).rows).toEqual([]);
    expect((await db.query("SELECT 1 FROM directory.organization_admins WHERE organization_id = $1", [alone.organizationId])).rows).toEqual([]);
    const first = await directory.createTeam(ada.id, "First");
    const second = await directory.createTeam(ada.id, "Second", { departmentId: first.departmentId });
    await directory.removeTeam(first.id);
    expect((await directory.findTeam(second.id))?.organizationId).toBe(first.organizationId);
    await expect(db.query("DELETE FROM directory.departments WHERE id = $1", [first.departmentId])).rejects.toThrow();
  });

  /** An agent's directory row, as this server's agent store writes it. */
  const agent = async (teamId: string, name: string, more: { owner?: string; removedAt?: Date; at?: Date } = {}) => {
    const id = randomUUID();
    await db.query("INSERT INTO directory.agents (id, team_id, name, owner_user_id, created_at, updated_at, removed_at) VALUES ($1, $2, $3, $4, $5, $5, $6)", [id, teamId, name, more.owner ?? null, more.at ?? at, more.removedAt ?? null]);
    return id;
  };

  it("DA2: one read of a team's agents: live ones oldest first, removed ones when asked, one by id, a person's own by owner, the team's without one", async () => {
    at = new Date("2026-11-16T12:00:00.000Z");
    const ada = await user();
    const team = await directory.createTeam(ada.id, "Finance");
    const clerk = await agent(team.id, "Clerk", { at: new Date("2026-11-16T09:00:00.000Z") });
    const helper = await agent(team.id, "Helper", { owner: ada.id, at: new Date("2026-11-16T10:00:00.000Z") });
    const old = await agent(team.id, "Old", { removedAt: at, at: new Date("2026-11-16T11:00:00.000Z") });
    const ids = async (query?: Parameters<Directory["agents"]>[1]) => (await directory.agents(team.id, query)).map((a) => a.id);
    expect(await ids()).toEqual([clerk, helper]);
    expect(await ids({ removed: true })).toEqual([clerk, helper, old]);
    expect(await ids({ ownerUserId: ada.id })).toEqual([helper]);
    expect(await ids({ ownerUserId: null })).toEqual([clerk]);
    expect(await directory.agents(team.id, { id: helper })).toEqual([
      { id: helper, teamId: team.id, name: "Helper", description: "", ownerUserId: ada.id, createdAt: "2026-11-16T10:00:00.000Z", updatedAt: "2026-11-16T10:00:00.000Z", removedAt: null },
    ]);
    expect(await ids({ id: old })).toEqual([]);
    expect(await ids({ id: old, removed: true })).toEqual([old]);
  });

  it("negative (DA2): another team's id finds none of its agents, whatever agent or owner is named; ids that cannot be one find nothing", async () => {
    const ada = await user();
    const [mine, theirs] = [await directory.createTeam(ada.id, "Mine"), await directory.createTeam(ada.id, "Theirs")];
    const helper = await agent(theirs.id, "Helper", { owner: ada.id });
    const clerk = await agent(theirs.id, "Clerk");
    expect(await directory.agents(mine.id)).toEqual([]);
    expect(await directory.agents(mine.id, { id: helper, removed: true })).toEqual([]);
    expect(await directory.agents(mine.id, { id: clerk })).toEqual([]);
    expect(await directory.agents(mine.id, { ownerUserId: ada.id })).toEqual([]);
    for (const bad of [{ teamId: "not-a-team" }, { teamId: theirs.id, id: "not-an-agent" }, { teamId: theirs.id, ownerUserId: "not-a-user" }])
      expect(await directory.agents(bad.teamId, { ...(bad.id ? { id: bad.id } : {}), ...(bad.ownerUserId ? { ownerUserId: bad.ownerUserId } : {}) }), JSON.stringify(bad)).toEqual([]);
  });

  it("DA3: one validation of an agent for every product: a name of 1 to 100 code points, a description of at most 1,000; a team's removal takes its agents. Negative: 101 code points, an empty name, a long description, an unknown owner or team refused by the table too", async () => {
    expect([isAgentName("x".repeat(100)), isAgentName(" 🦀 ".repeat(1) + "x".repeat(97)), isAgentDescription("é".repeat(1000)), isAgentDescription("🦀".repeat(1000))]).toEqual([true, true, true, true]);
    expect([isAgentName("x".repeat(101)), isAgentName("🦀".repeat(101)), isAgentName("  "), isAgentName(7), isAgentDescription("x".repeat(1001)), isAgentDescription(null)]).toEqual([false, false, false, false, false, false]);
    const ada = await user();
    const team = await directory.createTeam(ada.id, "Finance");
    const insert = (name: string, more: { description?: string; owner?: string; teamId?: string } = {}) =>
      db.query("INSERT INTO directory.agents (id, team_id, name, description, owner_user_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, now(), now())", [randomUUID(), more.teamId ?? team.id, name, more.description ?? "", more.owner ?? null]);
    await insert("🦀".repeat(100), { description: "🦀".repeat(1000) });
    for (const [name, more] of [["🦀".repeat(101), {}], ["", {}], ["Long", { description: "x".repeat(1001) }], ["Owner", { owner: randomUUID() }], ["Team", { teamId: randomUUID() }]] as const)
      await expect(insert(name, more), name.slice(0, 10)).rejects.toBeTruthy();
    const clerk = await agent(team.id, "Clerk");
    await directory.removeTeam(team.id);
    expect((await db.query("SELECT 1 FROM directory.agents WHERE id = $1", [clerk])).rows).toEqual([]);
  });

  it("DA4: removed agents are deleted for good once removed before the cutoff, the team's only; live ones and those removed later stay", async () => {
    at = new Date("2026-11-16T12:00:00.000Z");
    const ada = await user();
    const [team, other] = [await directory.createTeam(ada.id, "Finance"), await directory.createTeam(ada.id, "Other")];
    const live = await agent(team.id, "Live");
    const early = await agent(team.id, "Early", { removedAt: new Date("2026-10-01T00:00:00.000Z") });
    const late = await agent(team.id, "Late", { removedAt: new Date("2026-11-15T00:00:00.000Z") });
    const elsewhere = await agent(other.id, "Elsewhere", { removedAt: new Date("2026-10-01T00:00:00.000Z") });
    expect(await directory.purgeRemovedAgents(team.id, new Date("2026-11-01T00:00:00.000Z"))).toBe(1);
    expect((await directory.agents(team.id, { removed: true })).map((a) => a.id).sort()).toEqual([live, late].sort());
    expect((await directory.agents(other.id, { removed: true })).map((a) => a.id)).toEqual([elsewhere]);
    expect(early).toBeTruthy();
    expect(await directory.purgeRemovedAgents("not-a-team", at)).toBe(0);
  });
});
