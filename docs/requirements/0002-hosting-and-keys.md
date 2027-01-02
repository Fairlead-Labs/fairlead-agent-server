# Requirement 0002: Hosting and keys

- Status: **built**.
- Architecture: [ADR 0001](../adr/0001-architecture.md) (§2, §3) and
  [ADR 0002](../adr/0002-one-container.md).
- Reference: [`docs/configuration.md`](../configuration.md).

## Hosting

The server runs anywhere a container runs, on one Postgres database.
Deployers decide where. It answers `GET /health`, the directory's API
([requirement 0003](0003-directory.md)), the API for agents, sessions and
connections and the host's triggers
([requirement 0004](0004-agents-sessions-connections.md)), and runs its
scheduler in the same process.

- The deliverable is a container image (`Dockerfile`) and a configuration
  reference. No deployment code for any cloud lives here.
- The environment is read once, only in `src/server/index.ts`. A missing or
  malformed value stops the start, naming the variable and never its value.
- What depends on a provider is a port with adapters, chosen by
  configuration, exactly one per port. Two set, or none, stops the start.
- **Migrations at the start.** The server migrates its database at every
  start, in one transaction under an advisory lock, each migration recorded
  with a checksum; a migration changed since it was applied, or one this
  version does not know, stops the start and changes nothing. A database that cannot be reached or migrated stops it too,
  naming neither its URL nor its password.
- **Its own schema.** The server's tables and their ledger live in the
  Postgres schema `agent_server`, the directory's in `directory` with a
  ledger of its own ([requirement 0003](0003-directory.md)); nothing goes
  in `public`, so another product's tables there, of any name, are left
  alone. Every connection sets its search path to `agent_server`.
- **A lost database connection.** When the database restarts or closes a
  connection, the server stays up: the call or scheduler pass using it
  fails, the next opens a new one. A lost idle connection is one line, with
  the error's code and nothing else of it. A network that goes silent
  without closing the connection is not detected.
- **Asleep between work.** A run goes on after the call that started it was
  answered, so a platform that stops a server nobody calls may stop one that
  works. The view `agent_server.host_next_work` says when the server next has
  work: one row, `due_at`, never null. A host on the same database reads it
  and, while `due_at` is past, calls `GET /health` every minute or so: that
  wakes a stopped server, whose scheduler goes on from there, and makes a
  stop during work unlikely. It does not rule one out: only a server kept
  running all the time does. One that is stopped puts its runs back in the
  queue first ([requirement 0001](0001-runs.md), RN21), so the next call has
  them go on. `due_at` is the earliest of:
  - the start of a working run's slice, so past until the run stops, a
    coordinator's too; past as well when its process is gone, until the
    scheduler takes the run back 20 minutes after that start;
  - a queued run's turn, a service's next poll included;
  - 90 seconds before the prompt cache of a long conversation waiting on a
    person goes cold, for its summary ([requirement 0001](0001-runs.md),
    RN10), until it is cold;
  - the end of a parked hand-over's wait;
  - six hours after the last hourly pass, which purges and closes what is
    due, or now when there was none.

  Not due is what only a call to this server or the next pass lets go on: a
  queued run of a held team, of an agent paused, removed or without its owner
  in the team, or one waiting on credit; and a run waiting on a person. What
  such a run waits for arrives as a call, which wakes the server; a new
  month's credit, a decision made at another service and a shared note tried
  again wait for the next pass at most.
- **Browsers.** `CORS_ORIGINS` names the origins whose browsers may call
  the API (https, http only on loopback, no path). A preflight from one of
  them is answered before any sign-in, for the agents' API and the
  directory's alike; another origin gets no CORS header. Unset, none.
- **Booting it from a host's tests.** The package export `./server`
  (`createServer`) wires the API and the runner as the entry point does,
  from options, reading no environment; the entry point calls it.

## Sign-in to the host connection

- **The server's sign-in.** Each call to the host's MCP endpoint
  (`HOST_MCP_URL`) carries a bearer token: a Google identity token minted
  for a configured audience (`HOST_MCP_AUDIENCE`), or a token from the
  configuration (`HOST_MCP_TOKEN`). Where a workload identity exists, it is
  the recommendation. A team's own connections sign in with their agents'
  own credentials instead ([requirement 0004](0004-agents-sessions-connections.md)).
- **The run it is for.** Each call also names the run and the step in two
  headers, `Fairlead-Run-Id` and `Fairlead-Run-Step` (canonical lower-case
  UUIDs). A run holds no credential of its own: nothing is minted, stored,
  handed over or revoked. The host admits the call as the run's
  agent only while the run is working inside its slice. For that the
  server offers a read of a run by its id across teams (`AgentRunReader`,
  six columns, no content). A step id finds a cut-off call's outcome in the
  host's record of calls (the `RunCallLog` port; no adapter is built yet,
  so a cut-off write is a runner question).
- **A host on the same database** reads the run in the view
  `agent_server.host_runs` instead: `id`, `team_id`, `agent_id`, `state`,
  `slice_ends_at`, `step_id` (the run's latest step), `session_id`, `session_origin` (an identifier, never content), no content; and the
  agents this server runs in `agent_server.host_agents`: `id`, `team_id`,
  `coordinator` and `memory` (true for a space's coordinator and for its
  memory's model, which a host shows nowhere) ([ADR 0006](../adr/0006-the-host.md) §5, [ADR 0009](../adr/0009-agents-in-the-directory.md)).
  An agent's name, owner and removal are in `directory.agents`
  ([requirement 0003](0003-directory.md), *Agents*). A team's credit and
  holds are in `agent_server.host_credit`: `team_id`, `monthly_micros`,
  `low_micros`, `grant_max_micros`, `prepaid_micros`, `host_held`,
  `manual_held`, which the host compares before it pushes a team's credit
  or hold ([requirement 0006](0006-instance-models-and-credit.md),
  *The host's view*). The installation grants its role those views and
  `SELECT` on the directory's agents, on this server's schema nothing
  else.
- **What a compromised server holds.** It can act as the agents of the runs
  it works right now at the host, within their grants and slices, and as
  any agent at a team's own connection, within that agent's credential.
  It holds no way to approve, answer or widen anything.

## The server's callers

- **People** call the API with their OIDC token
  ([requirement 0003](0003-directory.md)), each call judged by their own
  roles.
- **The host**, where the installation names one, sends triggers for any
  team with its own credential ([ADR 0006](../adr/0006-the-host.md)): a
  token of a configured OIDC issuer for a configured audience and subject,
  or a configured bearer token (`HOST_ISSUER`, `HOST_AUDIENCE`,
  `HOST_SUBJECT`, or `HOST_TOKEN`). With the same credential it keeps a
  team's credit ([requirement 0006](0006-instance-models-and-credit.md))
  and its own hold of a team ([requirement 0004](0004-agents-sessions-connections.md),
  *A team's hold*), names every agent of a team ([requirement 0004](0004-agents-sessions-connections.md),
  *Agents a host names*), speaks for its own agents ([requirement 0005](0005-coordinators-and-memory.md),
  *Agents of the host*), chooses and asks the model of a space's memory
  (requirement 0005, *The memory*) and, while it manages the coordinator, writes a
  space's coordinator setting ([requirement 0005](0005-coordinators-and-memory.md));
  it may do nothing else through the API, and never acts as a person.
- **The host webhook.** Where one is configured (`HOST_WEBHOOK_URL`), the
  server tells it of each new question, each answer and each run that
  waits or ends, by ids and kinds only (never a question's text), signed by Standard Webhooks (`HOST_WEBHOOK_SECRET`) or carrying a Google
  identity token (`HOST_WEBHOOK_AUDIENCE`).
- **Other trigger senders** with a credential for one team are a later
  adapter of the same port.

A trigger is answered at once; its work is claimed by compare-and-set, so
work sent twice is done once, and one failing run does not stop the rest.

## What a host manages

An installation may list what its host manages
([ADR 0010](../adr/0010-what-a-host-manages.md)): `HOST_MANAGES`, a
comma-separated list of kinds. Unset or empty, the host manages nothing
and the API is as without it. A kind listed without the host's
credential (`HOST_TOKEN` or `HOST_ISSUER`), or an unknown kind, stops the
start.

| Kind | What people no longer change through this API | How the host does it |
|------|-----------------------------------------------|----------------------|
| `agents` | Making an agent (a team's or a personal one), its name and description, removing it. Its other settings and its pause stay people's | It names agents by id ([requirement 0004](0004-agents-sessions-connections.md), *Agents a host names*) |
| `sessions` | Starting a session by hand. A session's messages, owners, close, stop and answers stay people's | A trigger carrying the person's first message ([requirement 0004](0004-agents-sessions-connections.md), *Work intake*) |
| `coordinator` | A space's coordinator setting | Its credential at the same path ([requirement 0005](0005-coordinators-and-memory.md)) |
| `directory` | Teams, members (leaving too), invitations and join codes | It writes the directory's tables with its own database role ([requirement 0003](0003-directory.md)) |
| `connections` | A team's connections and its agents' credentials for them | Nobody adds one: the agents reach the host connection alone |

**One table, one guard.** Every route that changes something (POST, PUT,
PATCH, DELETE) has one entry in `src/server/managed.ts`: a kind, or none
(people's alone, or a caller's who is no person: the host, its agent
caller, the sign-in service). A route whose kind covers only some of its
body's fields (an agent's `PATCH`: `name`, `description`) is managed when
the body names one of them. A person's call to a route of a managed kind
is answered 403 `{ "error": "Managed by the host" }`, before anything
else is checked and whoever the person is, an installation admin too.
Reads are never managed. A route the host also calls checks the host's
credential first and serves it; any other caller is a person, signed in
as ever, who meets the guard. `GET /me` lists the managed kinds,
`managed: [...]` (empty when none), so a client leaves out what it cannot
do.

## Keys

- **A key per team**. 32 random bytes per
  team, made at its first seal and kept wrapped in `team_keys`. It seals
  the team's transcripts, summaries, results, model API keys, triggers'
  bodies and instructions, questions, answers and service credentials
  with AES-256-GCM, bound to the team and the value's purpose, so a
  sealed value opens only for its team and purpose. An unwrapped key is
  cached in the process.
- **What wraps it is a port,** `KeyWrapper` (`wrap`, `unwrap`, each bound to
  the team and key id), the only thing the sealer knows of a key service.
  Two adapters: Cloud KMS (`KMS_KEY`), and a local key (`LOCAL_KEY`, 32
  bytes, AES-256-GCM), with which no service is called.

## Acceptance criteria

| Id | Criterion | Test |
|----|-----------|------|
| HK1 | The repository delivers a container image (`Dockerfile`) and a configuration reference (`docs/configuration.md`). No deployment code for any cloud | the image's start command is the entry point `test/server/startup-config.test.ts` runs |
| HK2 | The server starts with no cloud provider's service configured or reachable: a local key and shared tokens | `test/server/startup-config.test.ts` |
| HK3 | Negative: a missing or malformed value stops the start, naming the variable and never its value | `test/server/startup-config.test.ts` |
| HK4 | The MCP endpoint is signed in to with a Google identity token for a configured audience, or with a bearer token from the configuration; each call names its run and step; the runs store answers a run by its id with no content | `test/server/startup-config.test.ts`, `test/runner.test.ts` (RN3), `test/stores.test.ts` (RN2) |
| HK5 | The host is admitted for any team by its credential: a bearer token, or a token of the configured issuer for the audience naming the host's subject (signed with one of requirement 0003's D10 algorithms, ML-DSA-65 included); a trigger is 202, the same reference again 200. Negative: any other token, subject or audience, another scheme or none is 401 and nothing is worked; a malformed trigger is 400 | `test/server/api.test.ts` |
| HK6 | Negative: both ways configured for one choice (the wrapping key; the host's MCP sign-in, trigger sign-in, webhook signature, source check or subjects sign-in; the memory service's sign-in), or neither where one is required, stops the start; a way without its URL stops it | `test/server/startup-config.test.ts` |
| HK11 | The database is migrated at the start, each migration once and recorded; the server starts with no host at all. Negative: a migration changed after it was applied, an unknown one or a failing one stops it and changes nothing; a database that cannot be reached stops the start, its URL never echoed | `test/migrations.test.ts`, `test/server/startup-config.test.ts` |
| HK12 | The server's tables and ledger are in the schema `agent_server`, the directory's in `directory`, each connection finding the server's own. Negative: another product's tables in `public`, `agents` and `schema_migrations` among them, are neither read nor changed | `test/migrations.test.ts`, `test/server/startup-config.test.ts` |
| HK13 | `CORS_ORIGINS`' origins get their preflights answered and their calls' `Access-Control-Allow-Origin`, on the agents' API and the directory's. Negative: another origin, or any while none is configured, gets no CORS header; a value that is not https (http only on loopback), has a path, a query or an empty entry, or is not a URL stops the start, never echoed | `test/server/api.test.ts`, `test/server/startup-config.test.ts` |
| HK14 | The host views list exactly their columns: `host_runs` id, team, agent, state, slice end, latest step, session, the session's origin; `host_agents` id, team and whether it is the space's coordinator or its memory's model, for every agent this server runs and each of these; `host_credit` team, monthly budget, threshold, largest grant, prepaid balance and the two holds (its rows: requirement 0006, CR12); read across teams. Negative: no content column; a role granted only the views reads no table of the schema | `test/migrations.test.ts` |
| HK15 | The package export `./server` boots the server from options (health, CORS, sign-in, agents, the host's trigger worked to its end), reading no environment | `test/server/server-export.test.ts` |
| HK16 | A lost database connection does not end the server. Negative: an idle one is one line naming at most the error's code, never its text; one lost inside a transaction fails that call alone; the next call gets a new connection | `test/server/startup-config.test.ts` |
| HK17 | `host_next_work` is one row, `due_at`: a working run's slice start until it stops, a queued run's turn, a long waiting conversation's summary, a parked hand-over's end, six hours after the last hourly pass (now without one), the earliest across teams; the scheduler records each hourly pass. Negative: a run waiting on a person or on credit, a queued run of a held team or of an agent paused, removed or without its owner, and a hand-over not parked are not due; a role granted only the view reads no table | `test/next-work.test.ts`, `test/migrations.test.ts`, `test/server/server-export.test.ts` |
| HM1 | `HOST_MANAGES` lists the kinds the host manages, logged at the start; unset, the host manages nothing. Negative: an unknown kind or an empty entry, or a kind without the host's credential, stops the start, the value never echoed; the package export refuses kinds without `senders` | `test/server/startup-config.test.ts`, `test/server/host-manages.test.ts` |
| HM2 | Every route that changes something has exactly one entry in the table of kinds, and every entry is a route: held to the router; every kind names routes | `test/server/host-manages.test.ts` |
| HM3 | Negative: a person's call to every route of a managed kind is 403 `Managed by the host`, the team's admin and an installation admin alike, and changes nothing; a route of no kind is never refused so; with no kinds listed nothing is refused | `test/server/host-manages.test.ts` |
| HM4 | `GET /me` lists the managed kinds; none without a list | `test/server/host-manages.test.ts` |
| HK7 | A team's first seal makes its key, wrapped under an AAD naming team and key; later seals and other processes reuse it; two first seals at once store one key. Negative: a value opens only for its team and purpose, untouched, under its key; a wrapped key moved to another team's row does not unwrap; a refusing key service leaves nothing stored or sealed | `test/keys.test.ts`, `test/server/startup-config.test.ts` |
| HK8 | `KeyWrapper` is the only thing the sealer knows of a key service; Cloud KMS is one adapter | `test/keys.test.ts` |
| HK9 | A local key is another: no service is called, and another process with the same key opens what one sealed | `test/keys.test.ts` |
| HK10 | Negative: another local key opens nothing; a key that is not 32 bytes is refused, at the start too | `test/keys.test.ts`, `test/server/startup-config.test.ts` |

## Later

- Other key services (AWS KMS, Azure Key Vault, Vault Transit) as adapters.
- Rotating a local key; re-wrapping each team's key when an installation
  changes adapter (a command that does not exist yet).
- Trigger senders with a credential for one team, and a webhook per team.
