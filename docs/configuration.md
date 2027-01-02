# Configuration

The server is one container (`Dockerfile`) and a Postgres database. It needs
no particular cloud: where it runs, and how its secrets reach it, is the
deployer's choice. All configuration is environment variables, read once at
the start in `src/server/index.ts`. A missing or malformed value stops the
start and names the variable, never its value. The server migrates its
database at every start, then serves the API and runs its scheduler in the
same process.

```bash
docker build -t agent-server .
docker run --env-file agent-server.env -p 3000:3000 agent-server
```

`GET /health` answers 200 once it listens.

## Always

| Variable | What |
| --- | --- |
| `DATABASE_URL` | `postgres://…`. The role needs to create the schemas `agent_server` (the server's tables) and `directory` (users and teams), or own them; nothing is created in `public`. The migrations are in `src/migrations.ts` and `src/directory/migrations.ts`. |
| `DATABASE_SSL` | `true` to connect over TLS with the certificate checked. |
| `DATABASE_POOL_SIZE` | Connections, default 5. |
| `PUBLIC_URL` | This server's own address, https (http only on loopback). OAuth sign-ins at services return to `<PUBLIC_URL>/oauth/callback`, and `<PUBLIC_URL>/oauth/client-metadata.json` is its client ID metadata document. |
| `PORT` | Default 3000. |

## Users

People sign in at an OIDC provider (Keycloak, or any standard one) and call
the server with its access token. The server has no passwords and no
sign-in pages. It accepts tokens signed with RS256, PS256, ES256, EdDSA or
ML-DSA-65 (RFC 9964), the same for identity tokens of the host and the
sign-in service below.

| Variable | What |
| --- | --- |
| `OIDC_ISSUER` | The provider's issuer, exactly as its tokens spell it. Its keys are read from its discovery document at the first call. |
| `OIDC_AUDIENCE` | This server's audience. A token minted for anything else is refused. |
| `OIDC_ROLES_CLAIM` | The claim holding a user's roles as an array, default `groups`. |
| `OIDC_ADMIN_ROLE` | The role that makes an installation admin, default `agent-server-admin`. |
| `TEAM_CREATION` | `admins` (default): only installation admins create teams. `users`: every signed-in user may. |

Users, teams, members, invitations and join codes live in the Postgres
schema `directory` (`src/directory/`), which another product on the same
database may share ([requirement 0003](requirements/0003-directory.md)).

## The key

Set exactly one; both, or neither, stops the start.

| Portable | Google Cloud |
| --- | --- |
| `LOCAL_KEY`: 32 random bytes in base64 | `KMS_KEY`: a Cloud KMS key, `projects/…/locations/…/keyRings/…/cryptoKeys/…` |

## The host (optional)

An installation may name one host it trusts for every team
([ADR 0006](adr/0006-the-host.md)): an MCP service every agent reaches, a
sender of triggers, a webhook told of the work. Each part is optional, and
each has a portable way and a Google Cloud way: set at most one, and a way
without its URL stops the start. Without a host, people start work through
the API and agents reach only their team's own connections.

| Part | Portable | Google Cloud |
| --- | --- | --- |
| `HOST_MCP_URL`: the host's MCP endpoint, called as the run (`Fairlead-Run-Id`, `Fairlead-Run-Step`) | `HOST_MCP_TOKEN`: a bearer token | `HOST_MCP_AUDIENCE`: the audience of a Google identity token, read from the metadata server |
| Triggers at `POST /triggers`; with the same credential the agents of its teams at `PUT` / `DELETE /teams/{team}/agents/{agent}` ([requirement 0004](requirements/0004-agents-sessions-connections.md), *Agents a host names*), its own hold of a team at `PUT /teams/{team}/hold` (requirement 0004, *A team's hold*; an installation admin's manual hold is not its to lift), a team's credit ([requirement 0006](requirements/0006-instance-models-and-credit.md)), a space's coordinator at `PUT /teams/{team}/coordinator` while it manages it, the model of a space's memory and its questions at `/teams/{team}/memory/model` and `/teams/{team}/memory/answers` ([requirement 0005](requirements/0005-coordinators-and-memory.md), *The memory*), and its agents' parked hand-overs and recall at `/teams/{team}/outside-agents/…` ([requirement 0005](requirements/0005-coordinators-and-memory.md), *The host's routes for its agents*) | `HOST_TOKEN`: the bearer token the host sends | `HOST_ISSUER`, `HOST_AUDIENCE`, `HOST_SUBJECT`: the host sends a token of that issuer for that audience, naming that subject (a Google identity token: `https://accounts.google.com`, this server's URL, the host's service account) |
| The host's agent caller: the part of the host serving its agents' tool calls, admitted only to list, take and decline their parked hand-overs and to recall as them ([requirement 0005](requirements/0005-coordinators-and-memory.md), OA10); optional | `HOST_AGENT_CALLER_TOKEN` (with `HOST_TOKEN`): the bearer token it sends | `HOST_AGENT_CALLER_SUBJECT` (with `HOST_ISSUER`, the same `HOST_AUDIENCE`): the subject its tokens name (its service account) |
| `HOST_WEBHOOK_URL`: told of each new question, each answer and each run that waits or ends (ids and kinds, never a question's text) | `HOST_WEBHOOK_SECRET`: a `whsec_` secret; each delivery is signed by Standard Webhooks | `HOST_WEBHOOK_AUDIENCE`: each delivery carries a Google identity token for that audience |
| `HOST_SOURCE_CHECK_URL`: asked whether an agent may still read the host's objects a session drew on ([requirement 0005](requirements/0005-coordinators-and-memory.md), *How the memory is built*): `POST { teamId, agentId, sources }`, at most 100 per call, answered `{ readable: boolean[] }`, and with `whose: true` beside them, whose they are, `{ owners: ("team" \| "person" \| null)[] }` (which notes of a personal agent its owner decides on, with a memory service); 10 seconds for the whole check, and any failure counts as no for that call and every later one, and nothing more is asked in that check. Unset, the coordinator passes on no answer drawn from another agent's host tools | `HOST_SOURCE_CHECK_TOKEN`: a bearer token | `HOST_SOURCE_CHECK_AUDIENCE`: the audience of a Google identity token, read from the metadata server |
| `HOST_SUBJECTS_URL`: asked whom its names stand for ([ADR 0013](adr/0013-whom-the-memory-is-about.md), [requirement 0005](requirements/0005-coordinators-and-memory.md), *Subjects*): `POST { teamId, agentId, subjects: [{ kind, id }] }`, at most 100 per call, answered in order `{ subjects: [null \| { kind, id, same: [id], with: [id] }] }` (`null` one not there for this team, `id` the one that stands for it now, `same` every other id that means it, `with` those a recall about it counts as named as well), and `POST { teamId, agentId, text, read?: true }`, at most 50,000 characters, answered `{ named: [{ name, ids: [id] }] }`, the names of people and companies it knows that stand in the text, one entry a name with the ids of all it may be, every id that means one of them included, `read` where somebody else wrote the text and the agent reads it (every word that may be somebody, short names and names beside a longer one of the same person too) and absent for a statement (whom it names); `agentId` is absent where no agent asks (a person moves a fact to another subject, or decides on what a removed agent left), and the host answers for the team; 10 seconds for each question, and any failure or other answer settles nothing. Unset, the memory is used only for what is about nobody | `HOST_SUBJECTS_TOKEN`: a bearer token | `HOST_SUBJECTS_AUDIENCE`: the audience of a Google identity token, read from the metadata server |

**What the host manages** (optional, [ADR 0010](adr/0010-what-a-host-manages.md)):
`HOST_MANAGES`, a comma-separated list of kinds the host manages, which
people then no longer change through this server's API: a person's call
to such a route is 403 `Managed by the host` ([requirement 0002](requirements/0002-hosting-and-keys.md),
*What a host manages*), and `GET /me` lists them as `managed`. Unset or
empty, the host manages nothing.

| Kind | What people no longer change | How the host does it |
| --- | --- | --- |
| `agents` | Making an agent, its name and description, removing it | `PUT` / `DELETE /teams/{team}/agents/{agent}` |
| `sessions` | Starting a session | A trigger carrying the person's first message, `message: { userId, text }` ([requirement 0004](requirements/0004-agents-sessions-connections.md), *Work intake*) |
| `coordinator` | A space's coordinator setting | `PUT /teams/{team}/coordinator` with its credential |
| `directory` | Teams, members, invitations, join codes | Its own database role on the directory's tables (*A host on the same database*), never `directory.agents` |
| `connections` | A team's connections and its agents' credentials | None: the agents reach the host connection alone |

A kind needs the host's credential (`HOST_TOKEN` or `HOST_ISSUER`); an
unknown kind, an empty entry or a kind without that credential stops the
start. Where the host manages `agents`, a leaked host credential makes
and removes agents in every team: prefer a workload identity to a bearer
token.

**A memory service** (optional, [ADR 0012](adr/0012-a-memory-service.md)):
`MEMORY_URL` is its MCP endpoint, which keeps the memory of every team
([requirement 0005](requirements/0005-coordinators-and-memory.md),
*The memory*). Unset, there is no memory: agents have neither `recall` nor
`remember`, and its routes are 404. Each call takes 30 seconds at most (a service that was asleep first loads its model) and names its team
and agent (`Fairlead-Team`, `Fairlead-Agent`). The server signs in there
with exactly one of `MEMORY_TOKEN`, a bearer token, and `MEMORY_AUDIENCE`,
the audience of a Google identity token read from the metadata server.
Keep `HOST_SOURCE_CHECK_URL` set beside it: it says whose the objects are
that a personal agent read, and without it the agent's owner is asked
about every note. Set `HOST_SUBJECTS_URL` too: without it nothing is read
or saved about any person or company.

What the host itself has to send for that, beside answering there: whom its
tools' answers name, in `_meta["fairlead/subjects"]` of each result, and
whom a trigger names, in `subjects` of `POST /triggers`. Both are a list of
at most 5,000 `{ name, kind, id, topic?: true }` and, for somebody it cannot
tell, `{ name, unclear, among?: [id] }`, or the word `unknown`. A host that
names nobody sends an empty list: without one it is asked who is named in
the text. The README, *What a host sends for the memory*, says which texts
it is sent. An
id is unique in a team whatever its kind, and a name in which nothing is
seen is left out: one entry that is none makes the whole list none, and a
trigger a `400`. Requirement 0005, *Subjects*, has the rules. Where the
host says nothing, people are asked who is meant before anything is saved.

**Deleted accounts** (optional, all three or none): the sign-in service
asks which teams an account is the only admin of at
`POST /users/deletion-check` before it deletes the account, and tells the
server of a deleted account at `POST /users/deleted`
([requirement 0003](requirements/0003-directory.md), *Deleted accounts*),
both admitted by a token of `ACCOUNT_DELETION_ISSUER` (an https URL) for
`ACCOUNT_DELETION_AUDIENCE`, naming `ACCOUNT_DELETION_SUBJECT` (its `sub`, or
a verified `email`), such as a Google identity token of the sign-in
service's service account. Unset, the routes admit nobody.

Bearer tokens are 32 to 512 printable characters without spaces. A team's
own MCP services are configured through the API, not here
([requirement 0004](requirements/0004-agents-sessions-connections.md)).

**Which to choose.** A key service keeps the wrapping key outside the
process and the database: someone who reads the environment and the database
still opens nothing. With `LOCAL_KEY`, whoever reads the
configuration can open every team's model keys and transcripts, so keep it
in your platform's secret store, and keep a copy: without it nothing sealed
opens again. An identity token expires within the hour and names its
caller; a bearer token is valid until you change it. Where a workload
identity exists, prefer it. Other key services and identity providers are
adapters behind the same ports (`KeyWrapper` in `src/keys.ts`, the token
functions in `src/server/index.ts`, the senders in `src/server/senders.ts`).

A local key is made with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

## Optional

| Variable | What |
| --- | --- |
| `CORS_ORIGINS` | Comma-separated origins whose browsers may call the API, each `https://host[:port]` without a path (http only on loopback). Their preflights are answered; any other origin gets no CORS header. Unset, none. |
| `TEAM_IDENTITY_PROJECT` | The Google Cloud project holding a service account per team, for model accounts reached by identity (Vertex AI, Bedrock, Azure) and not by API key. Unset, only API-key profiles run. |
| `AWS_STS_AUDIENCE` | The audience for AWS STS, default `sts.amazonaws.com`. |
| `INSTANCE_MODEL_KEYS` | The installation's own API keys for instance models ([requirement 0006](requirements/0006-instance-models-and-credit.md)): a JSON list of `{ "name": "anthropic-eu", "env": "INSTANCE_KEY_ANTHROPIC_EU" }`, each name lower case and once, each value read from the variable it names (put those in your secret store). An installation admin's instance model names a key by its name; no value is stored, returned or logged. Unset, none. |
| `INSTANCE_IDENTITY` | `google`: instance models on Vertex AI are reached as this service's own identity (the metadata server). Unset, none. |
| `COORDINATOR_LOOP_HOURS` | The coordinators' loop window ([requirement 0005](requirements/0005-coordinators-and-memory.md), LP1): an item is never handed back to an agent that held it within this many hours. A whole number from 1 to 720; unset, 24. |
| `COORDINATOR_PARKED_HOURS` | How long a hand-over the coordinator parked with an agent of the host waits for the host to take it ([requirement 0005](requirements/0005-coordinators-and-memory.md), OA5), then goes back to the coordinator. A whole number from 1 to 720; unset, 72. |
| `KMS_ENDPOINT`, `GCE_METADATA_HOST` | Other addresses for Cloud KMS and the metadata server, for tests. |

## A host on the same database

A host sharing the database reads four views in `agent_server`, and
nothing else of the schema ([ADR 0006](adr/0006-the-host.md) §5). Grant its role
`USAGE` on the schema and `SELECT` on the views it needs, and on
`directory.agents` `SELECT` and nothing else: this server alone writes the
agents ([ADR 0009](adr/0009-agents-in-the-directory.md); requirement 0003,
*Agents*), while the directory's other tables are the host's to write as
well.

| View | Columns |
| --- | --- |
| `host_runs` | `id`, `team_id`, `agent_id`, `state`, `slice_ends_at` (null while the run holds no slice), `step_id` (its latest step, the one a call in progress names), `session_id`, `session_origin` (the session's origin, which a host may store with what the run creates); a coordinator's runs are not listed |
| `host_agents` | `id`, `team_id`, `coordinator` and `memory` (true for a space's coordinator and for its memory's model, which a host shows nowhere): the agents this server runs. An agent's name, description, owner and removal are in `directory.agents` |
| `host_credit` | `team_id`, `monthly_micros` (the budget the host set, null for none; never an installation admin's override), `low_micros`, `grant_max_micros`, `prepaid_micros` (the prepaid balance, 0 without credit), `host_held`, `manual_held`: a row per team with credit or a hold, none for a team with neither (no budget, nothing prepaid, not held). A host compares it before it pushes a team's credit or hold, so it calls only for a change, and reads the prepaid balance there ([requirement 0006](requirements/0006-instance-models-and-credit.md), *The host's view*) |
| `host_next_work` | `due_at`: one row, when the server next has work. Where the platform stops a server nobody calls, the host calls `GET /health` every minute or so while `due_at` is past, so that a stopped server goes on with what is due and a working one is seldom stopped. The platform gives the container 10 seconds or more after `SIGTERM`, in which its runs go back to the queue ([requirement 0002](requirements/0002-hosting-and-keys.md), *Asleep between work*). Unneeded where the server always runs |

A host that boots the server in its own tests imports `createServer` from
the package export `./server`: the API and the runner wired as the entry
point wires them, from options instead of the environment.

## A first run with a Claude API key

No model key goes into the configuration: model keys belong to an
organization and are stored sealed. With the server running and signed in as a user:

1. `POST /teams` with a name (an installation admin, or anyone with
   `TEAM_CREATION=users`). A person working alone has a team with one
   member; the team sits in its own organization (its `organizationId`),
   whose admin its creator is.
2. `POST /organizations/{organization}/profiles` with `{ "name": "Claude", "provider":
   "claude-api", "model": "claude-sonnet-5-5", "apiKey": "…" }`. The key
   is sealed and write-only from then on.
3. `POST /teams/{team}/agents` with a `name` and that `profileId`.
4. `POST /teams/{team}/agents/{agent}/sessions` with a message; read the
   session with `GET /teams/{team}/sessions/{session}` until its run is
   `completed`, and answer its questions under `/teams/{team}/questions`.

## Not yet

- One local key, no rotation.
