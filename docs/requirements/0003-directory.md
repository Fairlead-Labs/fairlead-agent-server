# Requirement 0003: The directory

- Status: **built**.
- Architecture: [ADR 0003](../adr/0003-directory.md), [ADR 0009](../adr/0009-agents-in-the-directory.md) (agents).
- Code: `src/directory/`, `src/server/directory-api.ts`, `src/server/oidc.ts`, `src/deletion.ts`.

## What it is

People sign in at an OIDC provider the installation is configured with
(Keycloak, or any standard provider). The server keeps who they are, their
teams and their memberships. It has no passwords and no sign-in pages.

- A **user** is an issuer and subject, first seen at their first call with
  a valid token, with the email the token carried.
- An **installation admin** is a user whose token carries the configured
  admin role. The role is read from the token at each call, never stored.
- A **team** has a name. A user may create one if the installation allows
  it (`TEAM_CREATION`; admins always may) and becomes its team admin.
- Every team is a team, whatever its size: a person working alone has a
  team with one member, joined, invited to and changed like any other.
  There is no personal space.
- A **member** is a user in a team with the role `admin` or `member`. A
  team always keeps at least one admin whose account is not deleted.
- People join by **invitation** (a team admin names an email; the user
  whose email matches may accept), by **assignment** (a team admin adds a
  known user), or by a **join code** (a team admin makes one, with a role,
  an expiry and a number of uses; whoever presents it joins). Only the
  code's hash is stored.
- An **agent** of a team has one row in `directory.agents` (*Agents*
  below), whichever product it is used in.
- Every team sits in a **department** of one **organization** (*Organizations*
  below).

## Shared with another product

The directory's tables live in their own Postgres schema, `directory`, and
nothing else of the server lives there. Another product on the same
database may read and write them with its own database role, so a team and
its members exist once for both and need no sync. The contract:

- This repository defines the tables and is the only one that migrates
  them, recording each migration in `directory.schema_migrations`. A change
  to them is a versioned change here, announced in the changelog.
- The package's `./directory` export holds the directory's migrations and
  nothing else (`DIRECTORY_MIGRATIONS`, `migrateDirectory`), so a product
  sharing the tables can build them in its own tests, or check the ledger
  at its start for the version it knows.
- One change is recorded in the server's ledger instead: its migration
  `0016-no-personal-spaces` dropped `teams.kind` and
  `teams.personal_user_id`, because older migrations here and in a sharing
  product name them and a new database applies the directory's list first.
  A database built from `DIRECTORY_MIGRATIONS` alone still has both
  columns, unused (`kind` defaults to `team`); nothing reads them.
- The tables hold users, teams, members, invitations, join codes and
  agents, and nothing product-specific. Each product keeps its own roles beyond
  `admin` / `member`, its permissions and settings in its own tables,
  pointing at `directory.members`.
- A product that keeps a deleted team's rows for a while (deleted, or a
  requested deletion taking effect later) marks it in `teams.gone_at`
  (directory migration `0004-gone-teams`): when it is or will be gone,
  none while it is live. That product writes it; the server deletes its own
  teams' rows instead, and reads it only in the deletion check (*Deleted
  accounts*).
- Whether a user may use a product at all is a role in their token, one per
  product. The directory does not record it.
- Each product has its own database role with rights on the directory and
  on its own tables only. On `directory.agents` another product's role is
  granted `SELECT` and nothing else: this server alone writes agents
  (*Agents*).

## Organizations

Directory migration `0005-organizations` adds two layers above teams:
`directory.organizations` and `directory.departments` (each a name of 1 to
100 code points), `directory.teams.department_id` (required), and the
grants `directory.organization_admins` and `directory.department_admins`
(a user per organization or department). They hold who sits where and who
administers it, nothing product-specific: what an organization or
department admin may do is each product's. On this server they act as an
admin of every team of their organization, or of their department, without
being members: they are listed among no team's members, hold no personal
agent there, and stand nowhere once the grant is gone. A
team's creator who leaves the team stays its organization's admin.

- A team created here sits in its own organization and department, both
  named after it, its creator the organization's admin; created in a named
  department, it joins that department's organization and makes nobody an
  organization admin.
- A team inserted without a department (another product's write) gets its
  own organization and department the same way, by a trigger; that product
  names its organization's admins itself.
- Removing a team removes its organization once that holds no team (its
  departments and admin grants with it). A department holding a team
  cannot be deleted.
- The migration gave every existing team its own organization and
  department named after it, the team's admins the organization's admins.
- Teams' answers name their `departmentId` and `organizationId`.

## Agents

Every agent of a team, whichever product it is used in, has one row in
`directory.agents` (migration `0003-agents` of the directory): `id` (a
UUID, the agent's id in every product), `team_id` (deleted with its
team), `name` (1 to 100 code points), `description` (at most 1,000 code
points), `owner_user_id` (a user, for a personal agent; none for a team's
agent), `created_at`, `updated_at` and `removed_at`. Nothing
product-specific: no profile, credential, kind or "where it runs".

- **This server alone writes it**: people through its API (requirement
  0004, *Spaces and agents*), a host for the teams it serves (requirement 0004,
  *Agents a host names*). The owner is set when the agent is made and
  never changes. The table checks the name and description too, so one
  validation holds for every product.
- **Each product keeps only its own, keyed by the id.** This server's
  `agents` row (profile, limits, playbook) exists exactly for the agents
  it runs and for a space's coordinator, which has a row here too, named
  `Coordinator`; it references the directory's row of its own team.
  Name, description, owner and removal are read from the directory,
  never copied.
- **Removal is one mark**, `removed_at`: from that moment the agent is
  listed nowhere. An hour's pass deletes a row removed longer ago than
  the team's retention (*Retention*), with this server's `agents` row,
  the agent's sessions and what hangs on them (runs, steps, triggers,
  questions, session activity, hand-overs, memory proposals). Memory
  entries, coordination records, usage and credit stay; they name the
  agent by its id alone.
- **Reads name their team.** The directory has no row-level security, so
  every read of agents goes through one function that names the team
  (and the owner, for a person's own), and finds nothing of another team
  whatever id is named.

A team the directory no longer has loses its agents with it; the server's
hourly pass then deletes every row it still holds for that team, the
team's key last.

## Deleted accounts

When a person deletes their account at the sign-in service, the sign-in
service tells the server at `POST /users/deleted` with `{ issuer, subject }`.
Only the sign-in service's own identity is admitted: a token of
`ACCOUNT_DELETION_ISSUER` for `ACCOUNT_DELETION_AUDIENCE` naming
`ACCOUNT_DELETION_SUBJECT` (`docs/configuration.md`); unset, nobody is.

- The user's row stays, with `deleted_at` (the first time kept) and without
  its email; a person the server never saw gets such a row too, so every
  product sharing the directory learns of the deletion from it. A deleted
  user is never signed in again.
- Their personal agents in teams are removed (marked in the directory,
  open sessions closed as
  `agent-removed`, credentials deleted); the organization's profiles stay; they leave every session's owners, every memory proposal's
  owners and every agent's default owners. What they did in team sessions stays as facts (requirement 0004,
  *Who acted*), naming a deleted user.
- A team's own records stay, a team they were the only member of too: a
  team is removed as a team, never by an account deletion.
- The directory's rows stay: the user and their memberships.
- Each step is safe to repeat; a call that failed part-way is finished by
  the next one.

Before it deletes an account, the sign-in service asks at
`POST /users/deletion-check`, admitted the same way and with the same body,
which teams and organizations the account is the only admin of. The answer is 200
`{ "onlyAdminOf": [{ "id", "name" }] }`, oldest team first: every team not
gone (its `gone_at` none or still ahead) in which the account is an admin,
no other member whose account is not deleted is an admin, and at least one
such other member exists; an open invitation is no member. A team the
person is alone in is not listed (a team is removed as a team, above), nor
a gone one (nobody can be made its admin there), and an unknown or deleted
account, or one that is only a plain member, gets `[]`.
After the teams come the organizations in the same shape, oldest first:
every one in which the account is an organization admin, no other live
account is one, and another live account is in it, as a member of one of
its teams that is not gone or as an admin of one of its departments. An
organization the person is alone in is not listed, nor one without a team that
is not gone (DL7): the directory cannot tell whether the product still has such
an organization, and one it no longer has would keep the account for ever. So
where a product's organization has no live team left but still a department's
admin, only the product's own dialog holds back its last admin; this check does
not. The same goes for people only the product knows, such as billing managers
in none of its teams.
The check changes nothing, and makes no row for an account the directory
does not know. A sign-in service that asks refuses the deletion while the
list is not empty, so neither a team nor an organization with other people in it is left without an admin.

## Retention

A team's `retention_days` (0 to 36,500; none set: 30) is how long every
product sharing the directory keeps that team's records of finished work.
The server purges a team's transcripts by it (requirement 0001,
*Transcripts*) and deletes the agents removed longer ago (*Agents*). The server never writes it; a product sharing the
directory sets it from its own plans.

## The API

Every call is a signed-in user's, judged by the caller's own roles:

- `GET /me`: the user, their teams, their open invitations and what the
  host manages (`managed`, [requirement 0002](0002-hosting-and-keys.md),
  *What a host manages*);
- teams: create, rename, remove;
- members: list, assign, change role, remove, leave;
- invitations: create, list, revoke, accept;
- join codes: create, list, revoke, join.

A non-member gets 404 for a team, a member without the admin role 403 for
its writes. Anyone may leave a team, the last admin excepted.

Where the host manages `directory`, every write above (teams, members and
leaving, invitations and accepting one, join codes and joining, a
personal space) is 403 `Managed by the host`, an installation admin's
too; the host writes the directory's tables with its own database role.
The reads stay.

## Acceptance criteria

| Id | Criterion | Test |
|----|-----------|------|
| D1 | A user is found or created by issuer and subject; the same pair is always the same user, its email updated when the token's changes | `test/directory.test.ts` |
| D2 | Creating a team makes its creator its first admin, in one step. Negative: an empty or over-long name is refused | `test/directory.test.ts` |
| D3 | A team's members are listed with their roles; a user's teams are listed. Negative: a team lists no member of another team | `test/directory.test.ts` |
| D4 | A member's role changes and a member is removed; an admin whose account is deleted may be removed. Negative: the last admin can be neither demoted nor removed (409), whoever asks, nor the last admin whose account is live while another admin's account is deleted | `test/directory.test.ts` |
| D5 | An invitation names an email and a role; accepted by the user whose email matches, case-insensitively, it makes them a member and cannot be used again. Negative: another email, a revoked or an expired invitation joins nobody | `test/directory.test.ts` |
| D6 | A join code is shown once and stored as a hash; presenting it joins with its role until its expiry or its uses are spent. Negative: a wrong, expired, spent or revoked code joins nobody; a code never joins as more than the role it was made with | `test/directory.test.ts` |
| D7 | Joining twice changes nothing: one membership per user and team | `test/directory.test.ts` |
| D8 | Removing a team removes its members, invitations and codes | `test/directory.test.ts` |
| D9 | The tables are in the Postgres schema `directory` with their own ledger, and the directory puts none anywhere else; no foreign key leaves the schema | `test/directory.test.ts` |
| D10 | A bearer token of the configured issuer and audience identifies the caller; the admin role is read from the configured claim. Signed with RS256, PS256, ES256, EdDSA or ML-DSA-65 (RFC 9964). Negative: another issuer or audience, an expired token, a bad signature (an ML-DSA-65 one included) are 401; the provider unreachable is 503 | `test/server/directory-api.test.ts`, `test/server/startup-config.test.ts` |
| D11 | The API above. Negative per route: a non-member gets 404 for the team, a member without the admin role 403 for its writes; team creation is 403 when the installation does not allow it | `test/server/directory-api.test.ts` |
| D12 | An installation admin may list and remove any team and is not thereby a member of any | `test/server/directory-api.test.ts` |
| OR1 | A new team sits in its own organization and department named after it, its creator the organization's admin; created in a department it joins that department's organization, its creator no organization admin. Negative: an unknown department, or one that cannot be an id, makes no team | `test/directory.test.ts` |
| OR2 | A team inserted without a department gets its own organization and department named after it | `test/directory.test.ts` |
| OR3 | Removing a team removes its organization with its last team and keeps one holding another. Negative: a department holding a team cannot be deleted | `test/directory.test.ts` |
| OR5 | An organization's admin stands as an admin in each of its teams, a department's admin in that department's, member or not; a member keeps their own role, the higher holding. Negative: no membership comes of it; another department's or organization's team stays closed; a grant taken away holds nothing at once | `test/directory.test.ts` |
| OR7 | Everyone who stands as an admin in a team is listed with since when they last became one, by any writer of the role, another product's too. Negative: no member, no deleted account, nobody of another team | `test/directory.test.ts` |
| OR6 | Through the API such an admin reads and changes the team as its admins do, starts a session as its owner (through the host's trigger too) and is named as who acted. Negative: they make no personal agent there (403 `Team member required`) and never edit a member's; an admin of another department or organization and an outsider get 404, as they do once the grant is gone | `test/server/api.test.ts`, `test/server/host-manages.test.ts` |
| OR4 | The migration gives each existing team its own organization and department named after it, the team's admins (not its members) the organization's admins. Negative: a team's department cannot be cleared | `test/migrations.test.ts` |
| DL1 | `POST /users/deleted` marks the user `deleted_at` (made when unknown) and clears the email; the person's tokens are refused afterwards | `test/server/account-deletion.test.ts` |
| DL2 | The person's personal agents in teams (marked removed in the directory) and their owner marks go, the organization's profiles stay; the directory's rows stay. Negative: a team's own records stay, a team the person was alone in too; another user's records, agents, profiles and sessions are untouched | `test/server/account-deletion.test.ts` |
| DL3 | Twice is the same: `deleted_at` keeps the first time | `test/server/account-deletion.test.ts` |
| DL4 | Only the sign-in service's identity is admitted. Negative: the host's credential, a person's token, a token for another audience or subject, a forged token or none is 401 and marks nobody; a body without an issuer and a subject is 400; one of the three settings alone stops the start | `test/server/account-deletion.test.ts`, `test/server/startup-config.test.ts` |
| DL5 | A team's `retention_days` is the transcripts' cutoff; a team without one keeps 30 days. Negative: a value out of range is refused | `test/runner.test.ts` (AS10) |
| DL6 | `POST /users/deletion-check` lists the teams the account is the only admin of while another member's account is live (a team whose other admin's account is deleted among them, and one whose `gone_at` is still ahead), and changes nothing. Negative: a team with a second admin, a team the person is alone in or with an open invitation only, a team whose other member is deleted, a team whose `gone_at` has passed, a plain membership, an unknown or a deleted account list nothing; the host's credential, a person's token, a token for another audience or subject, a forged token or none is 401, and so is every caller without the setting; a body without an issuer and a subject is 400 | `test/server/account-deletion.test.ts` |
| DL7 | After the teams, `POST /users/deletion-check` lists the organizations whose only live admin the account is while another live account is in them, by a team that is not gone or a department's right. Negative: a second live organization admin, an organization the person is alone in, one whose teams are all gone or moved to another organization, and anyone who is no organization admin list none | `test/server/account-deletion.test.ts` |
| DA1 | The migration copies every agent of this server (a team's coordinator included) into `directory.agents`, a description over 1,000 code points shortened; an owner the directory does not know leaves the agent removed and without an owner; an agent of a team the directory lacks is deleted with its sessions; this server's name, description, owner and removal columns are gone, and `host_agents` keeps its grants. Negative: an `agents` row with no directory row, or with another team's, is refused; a name of 101 code points or a description of 1,001 is refused by the table | `test/migrations.test.ts` |
| DA2 | One read of a team's agents: live ones oldest first, removed ones only when asked, one by id, a person's own by owner, the team's without one. Negative: another team's id finds none of its agents, whatever agent or owner is named; an id that cannot be one finds nothing | `test/directory.test.ts`, `test/coordinator.test.ts` |
| DA3 | One validation for every product: a name of 1 to 100 code points (trimmed), a description of at most 1,000; a team's removal takes its agents. Negative: 101 code points, an empty name, a long description, an unknown owner or team refused, by the table too | `test/directory.test.ts` |
| DA4 | Removed agents removed before a cutoff are deleted for good, the team's only. Negative: live ones and those removed later stay | `test/directory.test.ts` |
| DA5 | The hourly pass deletes an agent removed longer ago than the team's retention, with this server's row, its sessions, runs and steps; memory entries, coordination records and usage stay. Negative: one removed within the retention, and another team's under its own retention, stay | `test/runner.test.ts` |
| DA6 | A team the directory no longer has loses its agents with it, and every other row of the server's at the hourly pass, its key last. Negative: another team's rows stay | `test/runner.test.ts` |
| D13 | Every team is a team, one with one member too: it carries no kind, and others join it like any. Negative: nothing makes a personal space (`POST /me/personal-space` 404); the directory's teams have no `kind` or `personal_user_id`; a database that had personal spaces keeps none of their records or directory rows, every team's kept (migration `0016-no-personal-spaces`) | `test/directory.test.ts`, `test/server/api.test.ts` (AS2), `test/migrations.test.ts` (DS8) |
| HM5 | Where the host manages `directory`, members and invitations are still read. Negative: creating, renaming and removing a team, adding, changing and removing members (leaving too), invitations, join codes and joining are 403 `Managed by the host` and change nothing; where the host manages only other kinds they are people's | `test/server/host-manages.test.ts` |

## Open items

- Transferring a team.
- Assigning a member by email and not by id.
- A changelog of the directory's migrations for another product that
  shares it.
- Without a product sharing the directory, a deleted user's memberships
  stay.
