# ADR 0009: Agents in the shared directory, written by this server

- Status: **proposed**.
- Amends: [ADR 0003](0003-directory.md) (the directory holds agents, which
  another product reads and never writes),
  [ADR 0006](0006-the-host.md) (the host names every agent of the teams it
  serves; the `host_agents` view).
- With: [ADR 0010](0010-what-a-host-manages.md) (who may make, rename and
  remove an agent beside a host).
- Requirements: [0003](../requirements/0003-directory.md),
  [0004](../requirements/0004-agents-sessions-connections.md),
  [0005](../requirements/0005-coordinators-and-memory.md) (OA1–OA10).

## Context

An agent is known in up to three places today:

- **this server's `agents`**: the agents it runs, with their profile,
  limits, playbook and sessions, and each team's coordinator
  (`kind = 'coordinator'`);
- **a host product's own agent table**: every agent a team sees there,
  with the credentials that let an agent in (API keys, sign-in bindings);
  an agent this server runs has a row there under the same id;
- **`outside_agents`** (requirement 0005, OA1): a copy of the host's
  agents that this server does not run, written by the host over
  `PUT /teams/{team}/outside-agents/{agent}` on every save and removal,
  and again by an hourly sync, so that the coordinator's roster can name
  them and park work with them.

Both products use one database and already share teams, users and members
through the directory, yet nothing ties "the same id" together there. An
agent's name, its owner and its removal are each kept once per product,
and the products compare them on their checks. A removal reaches this
server only if a call arrives. A removed agent is deleted for good by one
product after a while and kept for good by the other.

## Decision

1. **Every agent of a team has one row in `directory.agents`**: `id`
   (uuid), `team_id` (→ `directory.teams`, deleted with its team), `name`,
   `description`, `owner_user_id` (→ `directory.users`, null for a team's
   agent), `created_at`, `updated_at`, `removed_at`. The id is the agent's
   everywhere. Nothing product-specific: no profile, credential, kind or
   "where it runs".
2. **This server alone writes the table.** Every agent is made, renamed
   and removed through this server: by people through its API, or by a
   host for the teams it serves ([ADR 0010](0010-what-a-host-manages.md)).
   Another product's database role gets `SELECT` on the table and nothing
   else, unlike the directory's other tables, so one validation of a name
   holds for every agent (1 to 100 code points; a description of at most
   1 000 characters).
3. **Whose a personal agent is, is on the row.** `owner_user_id` is set
   when the agent is made and never changes. Each product reads it there
   and keeps no copy; what a personal agent may do stays each product's
   own rule.
4. **Each product keeps only what is its own, keyed by that id.** This
   server's `agents` row (profile, limits, playbook) exists exactly for
   the agents it runs, for a space's coordinator and for its memory's
   model, with a foreign key to `directory.agents`. Another product keeps
   its credentials and
   grants under the id and needs no agent row of its own. Name,
   description, owner and removal are read from the directory, never
   copied.
5. **A host names the agents of its teams by id.**
   `PUT /teams/{team}/agents/{agent}` with the host's credential makes or
   renames an agent: its name and description, its owner (a member of the
   team, which the server checks, or none) and whether this server runs
   it, which is fixed when the agent is made. The host chooses the id, so
   a repeated call changes nothing and no agent is ever half made. An
   agent this server runs gets its `agents` row in the same transaction.
   `DELETE /teams/{team}/agents/{agent}` removes it. These replace
   `PUT` / `DELETE …/outside-agents/{agent}`.
6. **An agent of the host is derived, never stored:** a live
   `directory.agents` row of a team, without an owner, that has no row in
   this server's `agents`. The coordinator's roster reads it live;
   `outside_agents` and the hourly sync are dropped.
7. **A removal is one mark, `removed_at`, seen where it matters.** From
   that moment the roster, every list and every parked-hand-over read
   skip the agent; the sessions of an agent this server runs close; and
   the scheduler's pass that ends overdue parkings also gives back the
   hand-overs parked with a removed agent (OA5's "its agent removed"),
   within one pass.
8. **A removed agent is deleted for good after its team's retention.**
   Hourly, a row whose `removed_at` is older than the team's retention
   (`directory.teams.retention_days`, 30 days when none is set) is
   deleted, with this server's `agents` row, the agent's sessions and
   what hangs on them: runs, steps, triggers, questions, session
   activity and their hand-overs. Coordination records and the records of
   usage and credit stay; they name the agent by its id alone. Another product's rows under the id go
   by its own foreign key.
9. **A deleted team is deleted here too.** Its agents' directory rows go
   with the team's row. Hourly, this server deletes every row it holds
   for a team the directory no longer has, the team's wrapped key last.
10. **Reads name their team.** The directory has no row-level security
    ([ADR 0003](0003-directory.md)). Each product reads agents through
    one function that names the team, and the owner where a personal
    agent is its owner's alone, with a test that another team's id finds
    nothing.
11. **`agent_server.host_agents` says what the directory does not:** the
    agents this server runs (`id`, `team_id`) and, marked as such, each
    space's coordinator and its memory's model, so that a host can tell
    where an agent runs and leave those two out of what it shows. Owner
    and removal leave
    the view; a host reads them in the directory.
12. **The coordinator is an agent of the directory too**, so its id is
    unique and nameable like any other (a host's log can name it). Which
    agent is a team's coordinator stays this server's (`coordinators`).
    So is the row that a question to the memory's model is charged to.
13. **Who may act as an agent of the host does not change:** the agent
    only ever signs in at the host, so this server still takes the host's
    word for which agent calls, through the host's agent caller (ADR 0006,
    OA10), now checked against rule 6 instead of `outside_agents`.

## Rejected

- **Each product writing the rows of the agents it makes:** two writers
  of one table, two validations of a name, and a role of the host's that
  could rename or remove an agent this server runs.
- **A copy of owner and removal in each product,** compared on every
  check: a state for every way the copies can disagree.
- **The host naming its agents into a table of copies** (as built for
  OA1): a sync to keep it right, and a removal that is late whenever a
  call is lost, for what one shared table answers.
- **This server reading the host's own agent table, or a view of it:**
  the server would depend on one host's schema; the directory is the
  shared, product-neutral contract.
- **A `kind` or "runs here" column in the directory:** product-specific;
  the existence of this server's row says it, and the view shows it to a
  host.
- **An agent row in every product:** a second write when an agent is
  made, and with it an agent that exists on one side only.
- **Leaving the coordinator out of the directory:** its id would be the
  one agent id not unique across products, and a foreign key from this
  server's `agents` to the directory could not hold for every row.
- **Keeping a removed agent's row for good:** its name, description and
  owner would outlive the team's retention.
- **Another product deleting removed agents at its own cutoff:** a second
  schedule and a call, for a number the directory already holds.
- **Row-level security on the table:** the directory has none, members
  are read the same way, and a policy by team would not keep a personal
  agent to its owner.
- **Who made the agent, on the row:** nothing reads it; each product's
  record of changes names the person.
- **The agent signing in at this server itself** (a token naming this
  server as an audience): works for agents bound to a sign-in, not for
  API keys, and every host would need to hand its agents a second
  credential.

## Consequences

- A host shares one more directory table, read-only for its roles; the
  directory's changelog announces it as a versioned change.
- A product whose own limits for a name or description were wider holds
  its agents to this server's.
- Migration: this server copies its `agents` (both kinds) into
  `directory.agents`; a host names its other agents once through the
  `PUT` of rule 5, skipping ids already there, then drops its own agent
  table. `outside_agents` never shipped and is dropped from its
  migration.
- Making an agent is one write here. A host's revoke of an agent ends the
  agent's credentials at the host, then removes it here (its sessions
  close).
- The sessions of an agent deleted for good are gone with it: a session
  never outlives its agent's row.
- [ADR 0006](0006-the-host.md)'s fifth power no longer ends at the
  host's own agents: beside a host that manages agents, it names every
  agent of its teams ([ADR 0010](0010-what-a-host-manages.md)).
- The host's agent caller and its checks stay; only their source of
  truth changes.
