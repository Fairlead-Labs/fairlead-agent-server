# ADR 0009: Agents in the shared directory

- Status: **proposed**.
- Amends: [ADR 0003](0003-directory.md) (the directory holds agents),
  [ADR 0006](0006-the-host.md) (the host no longer names its agents over
  HTTP).
- Requirements: [0003](../requirements/0003-directory.md),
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

The third is a copy kept in step over HTTP, although both products use
one database and already share teams, users and members through the
directory. Nothing ties "the same id" together in the database: an
agent's name lives in two tables, and a removal reaches this server only
if a call arrives.

## Decision

1. **Every agent of a team has one row in `directory.agents`**: `id`
   (uuid), `team_id` (→ `directory.teams`), `name`, `description`,
   `owner_user_id` (→ `directory.users`, null for a team's agent),
   `created_at`, `updated_at`, `removed_at`. The id is the agent's
   everywhere. Nothing product-specific: no profile, credential, kind or
   "where it runs".
2. **Each product keeps its own extension, keyed by that id**, as
   products do for `directory.members` today. This server's `agents` row
   (profile, limits, playbook, sessions) exists exactly for the agents it
   runs, with a foreign key to `directory.agents`; a host's row holds its
   credentials and settings. Name and description move to the directory:
   each product reads them there and drops its own columns.
3. **The product that makes an agent writes its directory row**, in the
   same transaction as its own row: this server for the agents it runs
   (and for its coordinator), a host for an agent that connects to it
   from elsewhere. A rename or removal is a write to `directory.agents`
   by either product's role.
4. **An agent of the host is derived, never stored:** a live
   `directory.agents` row of the team that has no row in this server's
   `agents`. The coordinator's roster reads it live; `outside_agents`, the
   host's `PUT` / `DELETE …/outside-agents/{agent}` and the hourly sync
   are dropped.
5. **A removal is seen where it matters, not pushed:** the roster and
   every parked-hand-over read skip a removed agent at once, and the
   scheduler's pass that ends overdue parkings also gives back the
   hand-overs parked with a removed agent (OA5's "its agent removed"),
   within one pass.
6. **The coordinator is an agent of the directory too**, so its id is
   unique and nameable like any other (a host's log can name it). Which
   agent is a team's coordinator stays this server's (`coordinators`); a
   host shows only the agents it has rows for.
7. **Who may act as an agent of the host does not change:** the agent
   only ever signs in at the host, so this server still takes the host's
   word for which agent calls, through the host's agent caller (ADR 0006,
   OA10), now checked against rule 4 instead of `outside_agents`.

## Rejected

- **The host naming its agents over HTTP** (as built for OA1): a second
  copy, a sync to keep it right, and a removal that is late whenever a
  call is lost, for what one shared table answers.
- **This server reading the host's own agent table, or a view of it:**
  the server would depend on one host's schema; the directory is the
  shared, product-neutral contract.
- **A `kind` or "runs here" column in the directory:** product-specific;
  the existence of this server's row says it.
- **Leaving the coordinator out of the directory:** its id would be the
  one agent id not unique across products, and a foreign key from this
  server's `agents` to the directory could not hold for every row.
- **The agent signing in at this server itself** (a token naming this
  server as an audience): works for agents bound to a sign-in, not for
  API keys, and every host would need to hand its agents a second
  credential.

## Consequences

- A host shares one more directory table, with write rights for its role;
  the directory's changelog announces it as a versioned change.
- Migration: this server copies its `agents` (both kinds) into
  `directory.agents`; a host copies its other agents after this server's
  migration, skipping ids already there. `outside_agents` never shipped
  and is dropped from its migration.
- A host's revoke of an agent this server runs is still a call to this
  server first (its sessions close), then the directory row's removal.
- The host's agent caller and its checks stay; only their source of
  truth changes.
