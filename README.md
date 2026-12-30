# Fairlead agent server (working name)

A multi-team agent server. One installation hosts agents for many teams;
each team brings its own model account (or uses the installation's
instance models) and its own tool connections. The
server works each piece of work as a session with named owners, in short
runs that park in Postgres while they wait, and it asks the owners when it
needs a decision. Tools come only over MCP, apart from a short fixed list
about the work itself: the server has no power of its own.

**Status: private, not released.** The name is a working name. Licence:
Apache-2.0. A first version runs end to end: people sign in, keep spaces,
agents, model profiles and MCP connections through the API, start and steer
work, answer the agents' questions; a host may push triggers and hear of the
work, hold a team (beside an installation admin's own hold), and take over what it manages (agents, starting
sessions, the coordinator setting, the directory, connections), which
people then no longer change here. A space may switch on a coordinator that takes the agents'
hand-overs (also for agents that run at the host, parked until it takes them
or the session's people withdraw them)
and may ask active sessions a side question. An installation may
name a memory service: then agents save what they learn and recall it, by
whom it is about, and people decide what replaces a fact. Usage limits are next
(see *Not built yet*).

## What is here

| Path | What |
| --- | --- |
| `src/runner.ts` | The loop: steps, limits, the slice, waiting on questions, services' tasks and credentials, recovery by step id, summaries, the version check, the injection mark, runner questions |
| `src/work.ts`, `src/scheduler.ts` | Work intake (triggers, answers, owners, stopping, who acted, labels) and the server's own scheduler, which passes a held team by |
| `src/history.ts` | A session's history, built at read time from its activity, triggers, runs, questions and sealed transcripts |
| `src/session-settings.ts` | The session settings: the installation's defaults and whether teams may override them, and the teams' overrides |
| `src/model/` | Model adapters over `fetch`: Anthropic Messages (Claude API, Vertex AI, Bedrock) and OpenAI Responses (OpenAI, Azure); the teams' own cloud identities |
| `src/mcp/` | The MCP client (revision 2026-07-28 and the older 2025-06-18, tasks, JSON or event streams) and OAuth sign-in at a service (discovery, PKCE, client ID metadata documents, registration) |
| `src/tools.ts`, `src/connections.ts` | A run's tools: the host's and the team's own connections with each agent's credential, renewed when refused |
| `src/store.ts`, `src/runs.ts` | Sessions (their labels, status and activity, the list's page), runs, steps, triggers, questions and usage on Postgres; a run read by its id across teams |
| `src/agents.ts`, `src/profiles.ts` | Agents (team and personal) and model profiles, and the runner's view of them; each agent's name, owner and removal in the directory, written here in the same transaction, and the agents a host names |
| `src/instance-models.ts`, `src/credit.ts` | The installation's own models and their prices, the cost of a call; a team's credit, reserved before each call and charged after |
| `src/coordinator.ts` | A space's coordinator: its setting, records per origin, `hand_over` and the coordinator's own tools, the loop window and the run cap, what its run's end declines; the host's own agents (derived from the directory), the hand-overs parked with them, given back or withdrawn |
| `src/sources.ts` | Where what an agent knows comes from: the sources of steps and triggers, what a session drew on, and the host's source check |
| `src/subjects.ts` | Whom the memory is about: what the host names, what a session settled, and the host's word on it |
| `src/memory-service.ts` | The client of the memory service: recall, the agents' `remember`, what people list, decide and delete there |
| `src/notes.ts` | A personal agent's notes, with a memory service: which its owner decides on, their list, and the hand-over of what they share |
| `src/notify.ts` | What the server announces; the host webhook |
| `src/keys.ts` | A key per team, sealing transcripts, summaries and model keys; wrapped by a key service (Cloud KMS) or a local key |
| `src/prompt.ts`, `playbooks/` | The system prompt and the playbooks, English and German |
| `src/directory/` | Users, teams, members, invitations, join codes and agents, in the Postgres schema `directory` that another product may share (agents written by this server alone); deleted users, the teams an account is the only admin of, and each team's retention |
| `src/deletion.ts` | A deleted account, told by the sign-in service: their personal agents in teams (in the directory too) and their owner marks removed, every team's own records kept; a team the directory no longer has emptied |
| `src/migrations.ts`, `src/db/` | The tables with row-level security on `team_id`, applied at every start, and the three read-only views for a host on the same database (its runs, agents, and each team's credit and holds); the SQL port, transactions, team scoping |
| `src/google.ts` | Google Cloud over `fetch`: Cloud KMS, the metadata server's tokens |
| `src/server/` | The HTTP entry point, the only place that reads the environment; `server.ts`, the server wired from options (the package export `./server`, for a host's tests); sign-in by an OIDC provider's token, the directory's API, the API for agents, sessions and connections, the host's triggers, its naming of agents, its agents' routes and a team's hold; `managed.ts`, every changing route's kind and the guard on what the host manages |
| `src/testing/` | Fake Anthropic, OpenAI, MCP, identity, federation, KMS, OIDC, source-check and subjects servers (real HTTP on loopback) |
| `Dockerfile`, `docs/configuration.md` | The container and everything it is configured with |

## Commands

```bash
npm install
npm test          # everything in-process: PGlite for Postgres, fake servers, no network
npm run typecheck
```

Node 24 or newer. GitHub Actions runs both on every pull request and push to
`main` (`.github/workflows/test.yml`); on a pull request it also refuses a
dependency with a known vulnerability of moderate severity or above, and
Dependabot proposes updates weekly, all in one pull request per kind (`.github/dependabot.yml`). To run it: `docs/configuration.md`. It needs a container
runtime and Postgres, no particular cloud.

## Not built yet

- **The rest of the coordinators** ([requirement 0005](docs/requirements/0005-coordinators-and-memory.md)):
  waking at a session's end and a daily review, closing and purging
  records, and hand-overs from and to personal agents.
- **Private sources** in team sessions, and a team's task service.
- **Trigger senders and webhooks per team**, beside the one host; an
  outbox for webhook events.
- An adapter for the host's record of calls (`RunCallLog`).

## Upgrading

What an installation has to know that comes from an earlier version:

- **The server's own memory is gone.** Without `MEMORY_URL` there is no
  memory: no `recall`, no `remember`, no proposal at a session's end, and
  its routes are `404`. Its entries are not carried over. They stay in the
  database, read by nobody, until their team is deleted.
- **The memory goes by whom it is about.** Set `HOST_SUBJECTS_URL`
  ([configuration](docs/configuration.md)): without it nothing is read or
  saved about any person or company. `recall`, `remember` and the recall of
  the host's own agents need `about`.
- **Notes of personal agents that were waiting** for their owner or for the
  service named people by name alone: those lapse, and nothing of them is
  saved.

## Documents

Requirements (what it does, with criteria mapped to tests):

- [0001 Runs](docs/requirements/0001-runs.md)
- [0002 Hosting and keys](docs/requirements/0002-hosting-and-keys.md)
- [0003 The directory](docs/requirements/0003-directory.md)
- [0004 Agents, sessions and connections](docs/requirements/0004-agents-sessions-connections.md)
- [0005 Coordinators and a space's memory](docs/requirements/0005-coordinators-and-memory.md)
- [0006 Instance models and credit](docs/requirements/0006-instance-models-and-credit.md)

Decisions:

- [ADR 0001 The runner as a client of MCP tools](docs/adr/0001-architecture.md)
- [ADR 0002 One container, no cloud provider required](docs/adr/0002-one-container.md)
- [ADR 0003 Users and teams of our own](docs/adr/0003-directory.md)
- [ADR 0004 Open protocols for held actions, run states and MCP](docs/adr/0004-open-protocols.md)
- [ADR 0005 Coordinators per space, summaries and a space's memory](docs/adr/0005-coordinators-summaries-memory.md)
- [ADR 0006 A host trusted for every team](docs/adr/0006-the-host.md)
- [ADR 0007 Instance models paid from a team's credit](docs/adr/0007-instance-models-and-credit.md)
- [ADR 0008 A session's history, built at read time, and session settings](docs/adr/0008-session-history-and-settings.md)
- [ADR 0009 Agents in the shared directory, written by this server](docs/adr/0009-agents-in-the-directory.md) (proposed)
- [ADR 0010 What a host manages, people no longer change here](docs/adr/0010-what-a-host-manages.md) (proposed)
- [ADR 0011 Model profiles are the organization's](docs/adr/0011-organization-profiles.md) (proposed)
- [ADR 0012 A memory service keeps a space's memory](docs/adr/0012-a-memory-service.md)
- [ADR 0013 Whom the memory is about](docs/adr/0013-whom-the-memory-is-about.md)

Also: [configuration](docs/configuration.md) and the
[behaviour evaluation](docs/eval.md).

## Working rules

See `CLAUDE.md`.
