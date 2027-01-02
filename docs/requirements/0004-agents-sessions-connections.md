# Requirement 0004: Agents, sessions and connections

- Status: **built**, apart from what *Not built yet* lists.
- Builds on [requirement 0001](0001-runs.md) (runs) and
  [requirement 0003](0003-directory.md) (users and teams).
- Architecture: [ADR 0004](../adr/0004-open-protocols.md) for held actions,
  run states and the MCP revision; [ADR 0005](../adr/0005-coordinators-summaries-memory.md)
  for summaries and progress; [ADR 0008](../adr/0008-session-history-and-settings.md)
  for a session's history and the session settings; [ADR 0009](../adr/0009-agents-in-the-directory.md)
  for agents in the directory and the agents a host names.

## Principles

1. **A host is optional.** The server has its own users, teams and agents
   and runs without any other product. An installation may name one host
   it trusts for every team ([ADR 0006](../adr/0006-the-host.md)).
2. **Any agent, any service.** Services are agent-agnostic and the server is
   service-agnostic: an agent it runs arrives at a service as its own
   identity with its own credential, like any other agent would.
3. **An agent never reaches the server itself.** No tool, playbook or
   instruction gives an agent the server's code, configuration, database or
   keys. Tools come only from connected services, apart from the server's
   short fixed list about the work ([requirement 0005](0005-coordinators-and-memory.md)),
   which reaches nothing else. Every way in gets a negative test.
4. **Whoever enforces an action approves it.** Approving a held action
   belongs to the service that would carry it out. The server owns only its
   agents' questions.
5. **Plans stay outside.** The server records usage and enforces the limits
   it is given. What a limit costs is someone else's product.

## Spaces and agents

- **A space** is where agents work and sessions live: a team
  ([requirement 0003](0003-directory.md)). A person working alone has a
  team with one member; there is no personal space.
- **Every agent lives in exactly one space** and works only there. No
  agent works across spaces.
- **Where an agent is kept.** Its name, description, owner and removal
  are in the directory ([requirement 0003](0003-directory.md), *Agents*),
  which this server alone writes; its profile, limits, playbook and
  settings are here, under the same id. Making, renaming and removing an
  agent write both in one transaction. A removed agent is listed nowhere,
  and deleted for good once removed longer than the team's retention.
- A **team agent** belongs to its team and is configured by its team
  admins (later also by roles with a permission).
- A **personal agent** is owned by one user inside its space. Everyone in
  the team sees it, as an assignee and in its sessions; only its owner
  changes it: its instructions, model, settings, and that it exists. What
  it may reach in a service is at most what its owner may reach; the
  service enforces that at every call.
- **A space's coordinator** ([requirement 0005](0005-coordinators-and-memory.md))
  is an agent of kind `coordinator`: left out of the agents list unless
  asked with `?include=coordinator`, and every other agent route answers
  404 for it, as every session and run route does for its sessions and
  runs, which the sessions list leaves out. Every agent in the list carries
  its `kind`. What the model of a space's memory is charged to is a row of
  the kind `memory` and no agent: in no list, asked or not, and 404 on
  every agent route.
- **Its owner leaving the team** disables it at once: it starts no run, and
  a working run is stopped at its next save. It stays in the team, and
  works again if its owner is invited back. Whether it is disabled is read
  from the directory at each check, never stored, so a membership changed
  by another product sharing the directory takes effect the same way.
  Its team's admins may remove it.
- **Others' work for a personal agent.** Another member may start work for
  someone's personal agent, as a request: the session's one owner is the
  agent's owner, so its questions go to the person who knows the agent.
  Unless the session setting `personalSessions` is `team`, the member who
  asked then does not read that session.
- **Active sessions at most.** Each agent has a cap of sessions active
  at once, 1 to 100. It is the session setting `maxActiveSessions`
  (*Session settings*): the installation's number, 3 unless changed, or
  the team's own while the installation lets teams change it. An agent
  may name its own number in place of the team's (`maxActiveSessions`,
  null for the team's), set by whoever edits the agent: a team agent's
  team admins, a personal agent's owner. While the installation does not
  let teams change the setting, its number is the most any agent gets: a
  lower number of the team's or the agent's still applies, a higher one is
  kept and applied up to the installation's (an agent's 9 under a fixed 4
  is 4, whatever its team's number). An agent reads with the cap in
  force (`effective.maxActiveSessions`). A session is active while its run is
  `working`; a session waiting on a person (`input_required`,
  `auth_required`), an idle one and a closed one do not count, so an
  agent may hold more open sessions than its cap. A trigger is never
  refused for the cap: a run beyond it waits as `queued` (the trigger's
  answer says `queued: true`) until one of the agent's runs stops working,
  then the queued runs start in the queue's order (priority, due date,
  then the oldest), as many as the cap leaves. The claim counts the
  agent's working runs under a lock on the agent, so runs started at once
  never pass the cap. A waiting run is picked up at the scheduler's first
  pass after a place frees, a server's first pass after a start included.
  Several runs of one agent working at once share its credentials: a token
  one of them renewed is taken by the others.
- **Safety controls.** A team admin may stop or pause any agent of the
  team, a personal one included. Editing a personal agent stays its
  owner's.
- A personal agent's questions go to its owner by default.
- **Behaviour:** the playbooks ship with the server and are refined in this
  repository for everyone. An agent's owner adds free-text instructions.
  Team or personal playbooks are a later step.
- **Model profiles** ([ADR 0011](../adr/0011-organization-profiles.md)).
  Profiles are an organization's: its admins add, change and delete them
  (`/organizations/{organization}/profiles`), and every agent of every
  team in it may use them, members' personal agents included; its
  departments' admins and its teams' members read them (never a key),
  a team's members also at `GET /teams/{team}/profiles`; anyone else
  gets 404, a reader's change 403 `Organization admin required`. There
  are no profiles of a team or a member. A team only ever finds its own
  organization's profiles, so no agent uses another organization's
  (400 `Unknown profile`); one profile is deleted only while no agent of
  any of its teams and no team's memory names it. A profile goes with its
  organization.
  A team moved to another organization leaves the old one's profiles with
  the move: its agents have none until one of the new organization's is
  chosen, its memory no model, and its coordinator is switched off.
  (A vendor's app subscription is
  not API access; a profile needs an API address and key, or a cloud
  account of the space.) A profile may instead name one of the
  installation's instance models, with no key of its own
  ([requirement 0006](0006-instance-models-and-credit.md)), which also
  holds the one profile a member makes: on a model the installation
  recommends. An organization's admins mark up to three profiles as recommended.
- **Another provider.** A profile of provider `anthropic-compatible`
  names another provider that speaks Anthropic's Messages format: its
  API address (`endpoint`, https with a host and a path only, no user,
  query or fragment, a trailing `/` and `/v1/messages` dropped), its
  model and its API key, sent as the Claude API's `x-api-key`. It has no
  cache window, region, project, role or tenant; the request is the
  Claude API's, its cache markers and effort included. The server
  neither checks nor vouches for such a provider: whether it may process
  the space's data is the space's admins' to decide. A model provider's
  redirect is never followed.
- **A key stays with its address.** A profile's address, its own or an
  Azure OpenAI resource's, names a public host as written: never
  `localhost`, a local or internal name, a name without a dot, or an
  address on this machine, a private, shared or link-local network. A
  change of a profile's provider or address with a stored key names the
  key again, else it is 400 `A new address needs its API key`.

## Agents a host names

Where the installation names a host ([ADR 0006](../adr/0006-the-host.md)),
the host names every agent of the teams it serves, by an id it chooses,
with its own credential (`HOST_TOKEN`, or `HOST_ISSUER` / `HOST_AUDIENCE`
/ `HOST_SUBJECT`; `docs/configuration.md`). Neither a person nor the
host's agent caller may.

| Route | Body and answer |
|-------|-----------------|
| `PUT /teams/{team}/agents/{agent}` | `{ name, description?, ownerUserId?, runsHere }`, nothing else: `name` 1 to 100 code points (trimmed), `description` at most 1,000 (none: empty), `ownerUserId` a member of the team (a personal agent) or null or none (the team's), `runsHere` whether this server runs it. Made: `201`; there already: its name and description set, `200`. Both answer `{ id, name, description, ownerUserId, runsHere }` |
| `DELETE /teams/{team}/agents/{agent}` | `204`: removed, once; an unknown id, one removed already or another team's `204` too, nothing changed |

- A repeated `PUT` changes nothing, so an agent is never half made. An
  agent this server runs (`runsHere: true`) gets its agent here in the
  same transaction, with no profile and the defaults otherwise; its team's
  admins, or its owner, set it up through the API. Otherwise the agent has
  the directory's row alone; in a team, without an owner, it is an agent
  of the host ([requirement 0005](0005-coordinators-and-memory.md), OA1).
- Its owner and whether this server runs it are fixed when it is made:
  `409 Owner fixed`, `409 Where it runs is fixed`.
- Refused: an id that is not a UUID or a malformed body `400 Invalid
  request`; an owner who is not a member of the team `400 Owner not a
  member`; another team's agent `409 Id taken`; the space's coordinator
  `409 Agent is the coordinator` and the row of its memory's model `409
  Agent is the memory` (on `DELETE` too); a removed agent `409
  Agent removed` (a removal is final); a team the directory does not have
  `404`; without the host's credential `401`. A `DELETE` without it is a
  person's (*Spaces and agents*: a team admin, or a personal agent's
  owner, removes an agent this server runs; an agent of the host is 404
  to them).
- A removal is the directory's mark. An agent this server runs loses its
  profile and its open sessions close as `agent-removed`; what is parked
  with an agent of the host goes back to the coordinator at the
  scheduler's next pass (requirement 0005, OA5).
- Where the host manages `agents` ([requirement 0002](0002-hosting-and-keys.md),
  *What a host manages*), naming is the host's alone: a person's
  `POST …/agents` (a personal agent too), an agent's `PATCH` naming
  `name` or `description`, and a person's `DELETE` are 403 `Managed by
  the host`. An agent's other settings (profile, limits, playbook, owners,
  time zone, language, cap of active sessions) and its pause stay its
  people's.

## Sessions

- **A session lives in its agent's space.** A team agent's session is
  readable by everyone in the team. A personal agent's sessions are its
  owner's alone (the session setting `personalSessions`, `owner` unless
  changed to `team`): everyone else, the team's
  admins included, gets `404` for the session, its runs, history,
  questions and messages, and the list and its counts leave it out. The
  host's triggers are not affected.
- **Private sources in team sessions** (not built yet). A tool answer a service marks as
  from a private source is shown only to the session's owners; others see
  that something is hidden. This is a guard, not a guarantee: what the
  agent wrote afterwards is not hidden, and it depends on the service's
  mark. The playbooks tell an agent not to carry private content into team
  work unless its user asked.
- **A session can take several pieces of work.** A trigger may name an
  existing session to continue. A session works **one run at a time**, its
  triggers in the order they arrived: a trigger for a session with a
  working run reaches that run at its next step, one for a waiting run
  when it resumes, one for an idle session queues its next run.
- **Ending.** Its owners close a session through the API, a trigger may
  ask to close it after its run (`close`), or it closes after 7 days
  without a trigger or a run. A session asked to close closes once its run
  has ended and no trigger waits; it takes triggers until then. A closed
  session takes no more triggers.
- **Owners** are users of the session's team. The first owners are the ones
  the trigger names, else the person who started it through the API, else
  the agent's default owners. A personal agent's session has exactly its
  agent's owner as owner, whoever started it and whoever the trigger names,
  and its owners are not changed: `PATCH` answers `409 Owners fixed`.
  Answering changes no owner. A session's owners and the team's
  admins change a team agent's session's owners, by its own call. A member who leaves the team
  leaves every session's owners; a session whose last owner left goes back
  to the whole team.
- **Long work is many short runs,** each starting from the last summary
  and shown as one session ([requirement 0005](0005-coordinators-and-memory.md),
  [ADR 0005](../adr/0005-coordinators-summaries-memory.md)). Memory crosses
  sessions only through the space's memory.
- **Progress is readable.** A session's state, its status, its runs'
  states, the last run's result, its latest summary, who acted last and its
  history are in the API for whoever may read the session.
- **Status.** Each session has one status, from its open run, in this
  order: `closed` (the session is closed), `idle` (no open run), `working`,
  `answer` (waiting on a question to its owners), `approval` (waiting on a
  service's task), `signin` (waiting for a credential), else `queued`.
- **Run states** take the A2A and MCP Tasks names
  ([ADR 0004](../adr/0004-open-protocols.md)): `queued`, `working`,
  `input_required`, `auth_required`, `completed`, `cancelled`, `failed`.
  What a run waits for (a question, a service's task, a credential) is a
  field beside the state.

## Session settings

- **Three settings**, each a default the installation holds and whether
  teams may override it (`teamOverride`):
  - `toolDetails` (`names`, `team` or `owners`; default `names`): who reads
    a tool call's input and answer in a session's history: nobody, every
    reader of the session, or the agent's owner (`owners`): a personal
    agent's owner alone, the whole team for a team agent; never a
    session's named owners or the team's admins as such.
    Everyone else sees the tool's name only.
  - `personalSessions` (`team` or `owner`; default `owner`): who reads a
    personal agent's sessions (see *Sessions*).
  - `maxActiveSessions` (a whole number, 1 to 100; default 3): the
    sessions an agent works on at once (see *Active sessions at most*).
- **Overrides.** A team's admins override a setting while the installation
  allows it. While it does not, a stored override is kept but not applied;
  clearing one is always allowed. A setting that is a number is then a
  ceiling: the team may still name a number up to the installation's,
  which applies. A further setting is one more entry in the
  table of known settings (`src/session-settings.ts`).
- **`GET` and `PUT /session-settings`**, installation admins only (else
  `403 Installation admin required`): `{ toolDetails: { default,
  teamOverride }, personalSessions: { default, teamOverride },
  maxActiveSessions: { default, teamOverride } }`. `PUT` takes the
  settings to change, each whole, and keeps the others; an unknown
  setting, value or field is `400`.
- **`GET /teams/:teamId/session-settings`**, any member: per setting `{
  value, default, override, overridable }`, `value` the one in force and
  `default` the installation's. A non-member
  gets `404 Team not found`.
- **`PUT /teams/:teamId/session-settings`**, the team's admins (else `403
  Team admin required`): `{ toolDetails?: value | null, personalSessions?:
  value | null, maxActiveSessions?: value | null }`, null clearing the override; answers the same view. An
  unknown setting or value is `400`; a value for a setting teams may not
  override, other than a number up to the installation's, is `409 Not overridable`, and nothing of that request is
  written.

## Who acted

- **What people did** in a session is kept as facts, with no content: who,
  what and when. The kinds: `started` (a person started it through the
  API), `message` (a person's message), `answered` (a question), `stopped`
  (a run), `closed`, `owners` (changed), `approval`, `host-action` and
  `withdrawn` (a hand-over parked with an agent of the host,
  [requirement 0005](0005-coordinators-and-memory.md), *Agents of the
  host*).
- **At the host.** A host trigger may name `actorUserId`, the member who
  acted there (another value is `400`). A trigger whose reference is the
  task the session's run waits on records `approval`; any other records
  `host-action` with its event name. A reference sent again records
  nothing.
- **Kept as facts.** Activity is not purged with transcripts; it is kept
  as long as its session.
- **Shown.** A session's answer has `active`: each person's latest action
  `{ userId, kind, at }`, newest first, at most 10. A list item has at most
  4 and `activeCount`, the number of people who acted.

## A session's history

- **`GET /teams/:teamId/sessions/:sessionId/history?cursor&limit`** gives
  the session's story as items, for whoever reads the session (ADR 0008).
  `limit` 1 to 200, default 100. The newest page comes first; the items of
  a page are oldest first; `nextCursor` (null on the last page) gives the
  page before. Every item has `kind` and `at`:
  - `activity`: `userId`, `action` (a kind of *Who acted*), and `event` for
    a host action;
  - `message`: a person's message, `userId`, `text`;
  - `event`: a host's or the coordinator's trigger by its event name only
    (the coordinator's `coordinator.started`, `coordinator.joined`,
    `hand_over`), never its body or instruction;
  - `run`: `id`, `n`, `cause`, `state`, `stopReason`, `queuedAt`,
    `endedAt`, at the time it was made;
  - `text`: the agent's own text between its calls, `runId`;
  - `tool`: `runId`, `name`, and where `toolDetails` lets this reader see
    them `input` (its JSON, at most 2,000 characters), `output` (at most
    4,000), `isError`, else `details: "hidden"`;
  - `question`: `id`, `runId`, `text`, `state`, `answer`, `answeredBy`,
    `answeredAt`;
  - `result`: the run's result, `runId`, `text`.
  Texts are cut at 10,000 characters; `truncated` says so on `message`,
  `text`, `tool` and `result`. A question to the owners is its `question`
  item, not a `tool`.
- **Purged.** Once a run's transcript is purged
  ([requirement 0001](0001-runs.md), *Transcripts*), its facts remain
  without text, marked `purged: true`: each tool call by name, its
  messages, questions and result with `text: null`.
- A malformed `limit` or `cursor` is `400`.

## The sessions list

- **`GET /teams/:teamId/sessions`** takes `state=open|closed|all` (default
  `open`), `agentId`, `projectId` (or `none`), `status`, `assignee` (a user
  among the explicit owners, or `none` for none), `active` (a user who
  acted), `mine=true` (the caller is an explicit owner, the agent's owner,
  or acted in it), `q` (in the title, any case, 1 to 200 characters),
  `limit` (1 to 100, default 10) and `cursor`. Any malformed parameter is
  `400`.
- **Answer:** `{ sessions, nextCursor, total, counts: { open, waiting } }`,
  by last activity, newest first. Each item is the session with its
  labels, its `origin`, `status`, its current `run` (the open one, else the newest),
  `active` and `activeCount`. `total` counts every match; `counts` every
  open session the caller reads, and those waiting on a person (`answer`,
  `approval`, `signin`).

## Work intake

- **Triggers are pushed.** A trigger names the team, the agent, what
  happened (an event name), a reference its sender chose (the same
  reference for the same agent starts work once), and optionally a session
  to continue, its owners, a priority, a due date and `close` (close the
  session after this trigger's run). Its body is data for the agent,
  sealed at rest. The server pulls work from nowhere.
- **A trigger's instruction.** A host trigger may carry `instruction`: the
  text a person of the team set for this work at the host (an
  automation's instruction, sent with each of its triggers), 1 to 4,000
  characters, not blank, line breaks (`\n`, `\r\n`) kept and no other
  control character, else `400` and nothing starts. It is sealed at rest
  for its own purpose (never opened as a body) and purged with the body.
  The model reads it outside the envelope, as the instruction a person of
  the team set for the work, before the body, which stays in its envelope
  as data: `New work: {event} (reference {reference}, {received}). The
  instruction a person of the team set for this work:\n{instruction}\n\nWhat
  it carries:\n` and the enveloped body. The history shows the trigger by
  its event, never the instruction; no log line or event holds it.
- **The host's `POST /triggers`** takes `{ teamId, agentId, event,
  reference, body?, sessionId?, ownerUserIds?, priority?, dueOn?, close?,
  actorUserId?, title?, projectId?, projectName?, taskId?, origin?,
  sources?, subjects?, instruction? }`
  (`origin`: what the work is about, for the coordinator's records,
  [requirement 0005](0005-coordinators-and-memory.md); opaque, 1 to 200
  printable characters without spaces, else `400` and nothing starts;
  `sources`: the host's objects the trigger carries from, for the memory,
  at most 200 `{ feature, kind, id }` of lower-case names and ids of
  letters, digits, `_` and `-`, exactly as an answer's
  `_meta["fairlead/sources"]` (requirement 0005, *Sources per trigger*),
  else `400` and nothing starts; an empty list says the trigger carries
  from nothing, as an approval's decision, while leaving `sources` out
  binds the session to the agent; `subjects`: whom and what the trigger is
  about, at most 5,000 `{ name, kind, id, topic?: true }` or `{ name,
  unclear }`, or the word `unknown`, exactly as an answer's
  `_meta["fairlead/subjects"]` (requirement 0005, *Subjects*), else
  `400` and nothing starts; `instruction`: above; `message`: a
  person's first message, below)
  and answers `{ sessionId, triggerId, duplicate, queued }`: `202` for a
  new trigger, `200` for a reference sent before (`duplicate: true`).
- **A person's first message.** Where the host manages `sessions`, people
  do not start sessions through the API; the host starts one with a
  trigger carrying `message: { userId, text }`, nothing else in it:
  `userId` a member of the team, `text` a string not blank after trimming
  (the body's size limit holds). The trigger starts a new session (no
  `sessionId`) and carries no `body`, `sources`, `subjects`, `actorUserId` or
  `instruction`. The text is sealed like any trigger's body. The session
  is the person's as if they had started it here: they are its starter
  and, unless the trigger names `ownerUserIds`, its first owner (a
  personal agent's session its owner's); its history shows the text as
  their message and its activity their `started`; the model reads it as
  a person's message, not as the host's work, and it binds no source. The
  same reference again is `200`, `duplicate: true`. Refused with `400` and nothing
  started: a user who is not a member of the team, an empty text or one
  that is no string, another field in `message`, `message` beside a body,
  sources, subjects, an actor, a session or an instruction, and `message` at all
  while the host does not manage `sessions`. Messages in a session, its
  owners, its close and its runs' stop stay people's.
  `queued` is true while the session's run waits for a free session (the
  agent's cap of active sessions); the run's state is then `queued`, in
  the API and in the host's view `host_runs`.
- **Labels.** `title` and `projectName` (1 to 200 characters, no control
  characters), `projectId` and `taskId` (opaque, 1 to 200 printable
  characters) are labels for listing: the latest trigger naming one sets
  it on the session, null clears it, a malformed one is `400`. They are
  shown in the session and the list, and never sent to the model.
- **Origin.** A trigger keeps the `origin` it names. A session it starts
  takes that origin, else its own id is its origin; a later trigger
  naming another changes the session's no more. The session and the list
  answer it as `origin`.
- **Who may send.** The installation's host, for any team
  ([ADR 0006](../adr/0006-the-host.md)). A credential per team for other
  senders is a later adapter of the same port. People start and continue
  sessions through the API with their own sign-in, as the session's owner;
  where the host manages `sessions`, only continue them.

## A team's hold

A team has two holds ([ADR 0010](../adr/0010-what-a-host-manages.md),
rule 6), whatever the host manages: a rule about the whole team that no
single route could carry, since a trigger, a message, an answer and a
decided approval all start a run. The host's hold is set and lifted by
the host alone, the manual hold by an installation admin alone. The team
is held while either is set.

| Route | Who | Body and answer |
|-------|-----|-----------------|
| `PUT /teams/{team}/hold` | The host's credential: its own hold; an installation admin's sign-in: the manual hold | `{ held }`, a boolean and nothing else, else `400`. Sets or lifts the caller's hold alone, the other left as it is; a second set keeps the first time. Answers `200` with the team's holds, as `GET` |
| `GET /teams/{team}/hold` | The team's members and installation admins | `{ held, since, host: { held, since }, manual: { held, since, by } }`: each hold with when it was set (null when it is not), the manual one with the directory user who set it (null when it is not set or names no one); `held` true while either is set, `since` the earlier time of those set, null when neither is |

- While a team is held, no run of the team starts: the scheduler passes
  it by and a claim is refused, so a run that would start waits `queued`,
  as a run without credit does, and goes on once both holds are lifted.
  No model is called for the team: a waiting run's summary waits too. Triggers, messages, answers and
  decided approvals are taken as ever and leave their runs `queued`; a
  waiting run whose service task is due to be asked again is not asked
  until then. A run already working finishes its slice. Reading stays
  possible. Another team is never held by either hold.
- Refused: a team's admin or member who is no installation admin `403
  Installation admin required`; someone not in the team `404`; no
  credential `401`; the host's credential or an installation admin for a
  team the directory does not have `404`. The host's `{ held: false }`
  never lifts the manual hold, and an installation admin's never lifts
  the host's: the team stays held. A body naming a hold, or anything but
  `held`, is `400`.
- A manual hold names the installation admin who set it (their
  directory user, `held_by`), kept with the hold; a second set keeps the
  first setter; the hold's answer names them (`manual.by`). The host's
  hold names no one. Each time a call's own write sets or lifts the
  manual hold, the host webhook hears `hold.set` or `hold.lifted`
  `{ teamId, hold: "manual", userId }`, the admin who made that change,
  so a host can keep the record in its own log; a repeat, a refused call
  and the host's own hold announce nothing, and two admins changing the
  hold at once each announce only the change their own write made.
- The holds are kept in `team_holds`, one row per team and kind (`host`,
  `manual`) under row-level security, and go with a team the directory
  no longer has. A host on the same database reads both in the view
  `host_credit` ([requirement 0006](0006-instance-models-and-credit.md),
  *Credit*).
- **Questions are the server's,** and every agent may ask: there is no
  setting that turns asking off. `ask_person` is a server tool: the
  server keeps the question sealed, lists it to the session's owners,
  takes the answer and resumes the run. Runner questions go to the owners
  the same way, answered *Continue* or *Stop*. An answer never widens a
  grant or approves an action. `GET /teams/:teamId/questions` lists the
  open questions of the sessions the caller owns (every member's for a
  session without owners), each with its session, agent, kind, text and
  its run's priority and due date (the trigger's), so a host can order
  them beside its own items; `POST …/questions/:id/answer` answers as the
  caller. A question of kind `loop` comes from the coordinator's loop rule
  ([requirement 0005](0005-coordinators-and-memory.md)); its answer goes to
  the session as the caller's message. One of kind `subject` asks whom a name
  stands for (requirement 0005, *Subjects*): whoever may read the session is
  shown it and answers it, a personal agent's owner alone. The host webhook hears of each new question, each answer and
  each run that ends or waits, of a team's manual hold set or lifted (*A team's hold*), and of a team's credit and its coordinator ([requirement
  0006](0006-instance-models-and-credit.md)), by ids and kinds only: never a question's
  text or answer, which people read through the API. A webhook per team
  is a later adapter.
- **Held actions are the service's,** as MCP tasks
  ([ADR 0004](../adr/0004-open-protocols.md)). A service answers a held call
  with a task; the run parks on its id and continues when the task is
  `completed`, `failed` or `cancelled`. The server polls no faster than the
  task's `pollIntervalMs` and never answers its `inputRequests` itself,
  except when told: a trigger whose `reference` is the task's id, sent to
  the session whose open run waits on that task, makes the run due at once
  (a host whose held call was decided says so this way). Such a trigger is
  stored and deduplicated like any other, but only wakes the run: it is
  handed to that run unread, starts no run and adds no message, the task's
  outcome being what the run reads.
  Holding tool calls in the server itself is for later, for services that
  cannot hold.
- **A task service is optional** (not built yet). A team may mark one connection as its
  task service, whose tasks a trigger may name as its `origin`. Without one
  everything works the same, the coordinator's records being the place of
  record.

## Connections

- **The host connection.** Where an installation names one, every agent of
  every team reaches it with the server's own sign-in bound to the run
  ([ADR 0001](../adr/0001-architecture.md) §2, [ADR 0006](../adr/0006-the-host.md)).
  The service decides per agent what it grants.
- **A team's own connections.** A team configures further MCP services by
  address. Per agent and service there is a credential, made at the service
  and stored sealed here: a key the service issued for that agent, or an
  OAuth connection made by a person at the service for that agent. An
  agent sees only the tools of the services it holds a credential for, plus
  the host's.
- **One space, one credential.** A credential is per agent and service, in
  the agent's one space, so no session can call into another space.
- **The MCP revision:** the client speaks 2026-07-28 first (protected
  resource metadata, the `resource` parameter, PKCE, the `iss` check,
  client ID metadata documents where taken, else dynamic registration, the
  stateless transport, answers as JSON or an event stream), and the older
  2025-06-18 revision, with its session, to a service that answers only
  that. The revision used is recorded per connection.
- **Renewal.** An OAuth token refused with 401 is renewed once with its
  refresh token and the call made again. A grant that cannot be renewed, a
  key the service refuses, and a 403 `insufficient_scope` mark the
  credential *needs sign-in*; the run waits in `auth_required`, and the
  next sign-in asks for the scope held plus the one missing.
- A team may mark one connection as its **task service** (not built yet).
- Where the host manages `connections`, a person's change to a team's
  connections or to its agents' credentials for them (adding, changing,
  removing, an OAuth sign-in started) is 403 `Managed by the host`; they
  are still listed. The agents reach the host connection alone.

## Managing the server

There is no UI. Signed-in users manage their spaces, agents, model
profiles and connections through the API, each call judged by the caller's
own roles: a team's admins for its team agents and connections (the
admins of its organization and of its department among them,
[requirement 0003](0003-directory.md), OR6), an organization's admins for its model profiles, an owner for their
personal agent. Where the host manages some of it
([requirement 0002](0002-hosting-and-keys.md), *What a host manages*),
people change the rest. There is no credential that manages every team.
An installation admin sees that a team exists and what it uses, never its
sessions, and may set and lift its manual hold (*A team's hold*).

## Usage and budgets

The server records sessions, runs and model tokens (cache reads and writes
apart) per day, team, agent and the user a session was started for, and
the cost of instance models' calls, also per model
([requirement 0006](0006-instance-models-and-credit.md)), and offers them through the API to the
team's admins; an installation admin sees each team's totals. Limits per team, per agent and per user, which the server
then enforces (at a limit no new run starts, and the session says why), come
next. The safety limits in code (steps, time, delegation depth) are not
configurable upwards.

## Checking behaviour

Tests run on every change. The behaviour evaluation ([`docs/eval.md`](../eval.md))
runs before each release, on the maintainers' model account, and its result
is published with the release. Behaviour changes in between merge on
review.

## Not built yet

- Private sources in team sessions (the service's mark and hiding a tool
  answer from all but the owners).
- A team's task service, and the coordinators' side questions and waking ([requirement 0005](0005-coordinators-and-memory.md)).
- Usage limits per team, agent and user.
- Owners correcting a session's summary (they read it today).
- Trigger senders with a credential for one team, and a webhook per team.
- Delivering webhook events through an outbox: today an event is tried
  three times and then left. A server that is stopped still delivers what
  it can in its last seconds; one that crashes loses what was under way.

## Acceptance criteria

"Negative" marks a criterion about what must be refused. The API tests
(`test/server/api.test.ts`) sign people in at a fake OIDC issuer and play
the services with the fake MCP server over real HTTP.

| Id | Criterion | Test |
|----|-----------|------|
| AS1 | A team's admins keep its agents and connections, its organization's admins the profiles; a member reads the agents, the organization's profiles and the connections; secrets are write-only; agents and profiles are changed by compare-and-set, a removed agent found but not listed, a named profile not deleted. Negative: invalid settings are 400 (a limit out of range, an unknown time zone, a connection name or address that is not one, another organization's profile); another team's agents and another organization's profiles are never found, changed or deleted | `test/server/api.test.ts`, `test/stores.test.ts` |
| AS2 | A member keeps their own personal agent on the organization's profiles; the team's admins never edit it, but pause and remove it; a personal agent whose owner left starts no run and works again once they are back; a personal agent runs on the organization's profiles; a member's own profile from before is removed from a team (its agents left without one). Negative: a member never adds, changes or deletes a profile, `personal` or not | `test/server/api.test.ts`, `test/runner.test.ts`, `test/migrations.test.ts` |
| OP1 | An organization's admins keep its profiles, every team of it reads them and its agents use one; its departments' admins and its teams' members read them. Negative: a team's admin who is no organization admin, a department admin and a member add, change and delete none (403); an outsider, an unknown or malformed organization 404; another organization's profile is never named by an agent (400), changed or deleted | `test/server/api.test.ts` |
| OP2 | The teams of one organization share its profiles: an agent of each runs on one, its deletion waits for both. Negative: a team never inserts or switches an agent to another organization's profile; another organization never finds, changes, deletes or takes the id of one; no scope bound reads none | `test/stores.test.ts` |
| OP4 | A team moved to another organization's department leaves the old one's profiles in the same step: its agents name none, its enabled coordinator is off, the old profile can be deleted, and the new organization's are chosen. Negative: a move within the organization, and another team's agents, change nothing | `test/stores.test.ts` |
| OP3 | Profiles move to their team's organization: API keys cleared, a fourth recommended unmarked, an agent's choice kept; a team the directory lacks loses its profiles. Negative: an unknown profile is refused by its key; a live organization's key is no gone team's, a gone one's is purged | `test/migrations.test.ts`, `test/runner.test.ts` |
| AS3 | A paused agent starts no run and its working run goes back to the queue; resumed, it goes on; a stopped run is cancelled with its question withdrawn | `test/runner.test.ts` |
| AS4 | A held call waits on the service's task, polled no faster than its interval and doubling; its outcome is the call's result; a cancelled task is said so; a task waiting on a person at the service puts the run in `input_required` until it completes | `test/runner.test.ts` |
| AS5 | A member starts work, reads its progress and result and continues it; the owners change owners; an owner closes it. Negative: a member who owns none of a session neither changes its owners, closes it nor answers its question; another team's sessions are 404 | `test/server/api.test.ts` |
| AS6 | A connection's name once per team; one credential per agent and connection; with a key from the service the agent sees its tools as `<connection>__<tool>`; a refused key waits for a person (`auth_required`) and a new key resumes the run. Negative: another team's connections and credentials are never listed, found, changed or deleted | `test/server/api.test.ts`, `test/stores.test.ts` |
| AS7 | OAuth: a person signs the agent in at the service (client ID metadata document, PKCE, `resource`, `iss`); a pending sign-in is taken once, before it expires; a refused token is renewed; a grant that cannot be renewed, or a missing scope, waits for the next sign-in, which asks for the wider scope and resumes the run. Negative: an unknown state, an error from the service or another issuer signs nobody in; a key connection refuses OAuth and the other way round | `test/server/api.test.ts`, `test/stores.test.ts` |
| AS8 | The same reference starts work once; a trigger naming the session starts its next run from the last summary. Negative: another team's agent, a closed session, a malformed event or a body over 64 KiB starts nothing | `test/runner.test.ts` |
| AS9 | `ask_person` keeps the question sealed for the session's owners; only an owner answers; the answer resumes the run with what arrived meanwhile; the list names each question's agent and its run's priority and due date. Negative: neither the question's text nor the answer is in an event | `test/runner.test.ts`, `test/server/api.test.ts` |
| AS10 | Triggers are delivered to one run, in order; a session closes after 7 days idle only without an open run; usage adds up per day, agent and user; the hourly pass purges old transcripts and closes idle sessions | `test/stores.test.ts`, `test/runner.test.ts` |
| HN1 | The host makes an agent of the host with its id (201), the same call again 200, a rename 200; it removes it (204, again 204, an unknown id 204), listed nowhere from then; a removed agent is never named again (409 `Agent removed`) | `test/server/outside-agents-api.test.ts` |
| HN2 | An agent this server runs, named by the host, gets its agent here in the same write, a team's or a member's personal one, listed to people; the host renames it; removed, its sessions close as `agent-removed`. Negative: a change of owner (to another, to none, from none) 409 `Owner fixed`, of where it runs 409 `Where it runs is fixed`, for an agent people made too; nothing changed | `test/server/outside-agents-api.test.ts` |
| HN3 | People's create, rename and remove write the directory's row with this server's; a removed one is not named again by the host | `test/server/outside-agents-api.test.ts`, `test/server/api.test.ts` |
| HN4 | Negative: no credential, a wrong one, a person's token or the host's agent caller is 401 at `PUT`; a `DELETE` without the host's credential is a person's (an agent of the host 404, nothing removed); a malformed body or id 400, a name of 101 code points included (100 accepted); an owner who is not the team's member 400; another team's id 409 `Id taken`, and its `DELETE` there changes nothing; the coordinator's 409 at both; an unknown team 404 | `test/server/outside-agents-api.test.ts` |
| HM6 | Where the host manages `agents`, an agent's other settings and its pause stay people's, and the host names and removes agents. Negative: a person's `POST …/agents` (a personal agent too), a `PATCH` naming `name` or `description` and a `DELETE` are 403 `Managed by the host` and change nothing | `test/server/host-manages.test.ts` |
| HM7 | Where the host manages `sessions`, its trigger with `message: { userId, text }` starts a session that is the person's: sealed, their message in the history and their `started`, the model reading a person's message, no host event; them as owner unless `ownerUserIds` names others; the reference again `200`. Negative: a person's `POST …/sessions` is 403; a user not in the team (another team's member, an unknown one), an empty or non-string text, no user, a non-object, another field, beside a body, sources, an actor, a session or an instruction, or while the host does not manage `sessions`: `400` and nothing started | `test/server/host-manages.test.ts` |
| HM8 | Where the host manages `connections`, a team's connections and its agents' credentials are listed. Negative: adding or changing them is 403 `Managed by the host` | `test/server/host-manages.test.ts` |
| HM9 | `PUT /teams/{team}/hold` by the host sets and lifts the host's hold, by an installation admin the manual hold, a second set keeping its time; members and installation admins read both, `held` and `since` the team's, whatever the host manages (with `hostManages` listing every kind too). Negative: a team's admin or member 403 `Installation admin required`, an outsider 404, no credential 401, a body other than `{ held: boolean }` 400 (one naming a hold included), a team the directory lacks 404; another team's holds are its own | `test/server/host-manages.test.ts` |
| HM10 | While a team is held, a trigger, a message, an answer and a decided approval leave their runs `queued`, no model is called (a waiting run's summary waits too, under either hold alone) and no task polled, the session readable; another team works on; lifted, they go on | `test/server/host-manages.test.ts`; `test/runner.test.ts` › ADR 0010, rule 6 |
| HM11 | A held team's queued run is not claimed, and is once lifted; both holds go with a team the directory no longer has. Negative: one team's holds neither hold, lift nor show for another; row-level security keeps their rows to their team | `test/stores.test.ts`, `test/runner.test.ts` (DA6) |
| HM14 | A manual hold names the installation admin who set it, a second set keeping the first, and the hold's answer says so (`manual.by`); each change a call's own write made is announced to the host webhook as `hold.set` / `hold.lifted` with the team and the user of the admin who made it, the server's entry point handing its notifier to the API. Negative: a repeated set or lift, the host's own set and lift and a refused call announce nothing; the host's hold names no one (the table refuses it); a manual hold from before names no one | `test/server/host-manages.test.ts`, `test/migrations.test.ts` |
| HM13 | A team has two holds, the host's and the manual one, set and lifted apart; it is held while either is set, `since` the earlier; a claim is refused under either alone; a hold from before the two became the host's; a team keeps one hold of each kind. Negative: the host's lift leaves a manual hold and an installation admin's lift the host's, the team held; another team's holds and lifts reach neither; a second hold of a kind, another kind or none is refused by the table; row-level security keeps both to their team | `test/stores.test.ts`, `test/server/host-manages.test.ts`, `test/migrations.test.ts`, `test/runner.test.ts` (DA6) |
| AS11 | Usage per team for its admins; an installation admin sees each team's totals, never its sessions | `test/server/api.test.ts` |
| AS12 | The host webhook: each event (`question.created`, `question.answered`, `run.waiting`, `run.ended`, ids and kinds only) POSTed signed by Standard Webhooks, a failed delivery tried again, three times in all; with an identity, each delivery carries a fresh token instead of a signature | `test/notify.test.ts` |
| AS13 | A new agent names no cap of its own and has the session settings' 3; a team admin sets or clears a team agent's own, its owner a personal agent's, on creating or by `PATCH`. Negative: a member who is neither 403; below 1, above 100 or not an integer 400, nothing changed | `test/server/api.test.ts` |
| AS14 | A trigger naming its session with `close` closes the session once its run has ended and no trigger waits, not before; the answer and the session say so. Negative: `close` that is not a boolean is 400; another agent's session is 404, a closed one 409, and neither is changed | `test/runner.test.ts`, `test/stores.test.ts`, `test/server/api.test.ts` |
| AS15 | A trigger beyond the agent's cap of active sessions is `202` with `queued: true`, its run `queued` until one of the agent's runs stops working, then the oldest starts first; claims at once never pass the cap; a waiting run starts at a fresh scheduler's first pass; two runs of one agent share a renewed OAuth token. Negative: never refused for the cap; the same reference again starts it once; a run waiting on a person does not hold the cap; another agent's run stopping starts nothing for this agent | `test/runner.test.ts`, `test/stores.test.ts`, `test/server/api.test.ts` |
| AS16 | A trigger whose reference is the task the session's open run waits on makes that run due now, whether it waits `input_required` or sits `queued` for a later poll; the next scheduler pass polls the task; the trigger is stored and deduplicated, starts no run and never reaches the model. Negative: a trigger with another reference polls nothing early; a trigger naming another session's task touches neither run | `test/runner.test.ts` |
| AS17 | The installation holds each session setting's default and whether teams may override it; a team's admins override it while allowed; a stored override is kept but not applied while not, except a number up to the installation's; a team reads the installation's default with its own; clearing is always allowed. Negative: only installation admins read and set the installation's (403); only a team's admins its overrides (403); a non-member 404; an unknown setting or value 400; a value while not overridable 409, nothing written; one team's override is not another's | `test/server/sessions-api.test.ts`, `test/stores.test.ts` |
| AS18 | A personal agent's session has exactly its agent's owner as owner, whoever started it and whoever the trigger names; the migration gives existing ones that owner. Negative: its owners are not changed (409 `Owners fixed`), by its owner or a team admin | `test/server/sessions-api.test.ts`, `test/migrations.test.ts` |
| AS19 | By default (`personalSessions: owner`) a personal agent's sessions are its owner's alone. Negative: everyone else, team admins included, gets 404 for the session, its history, messages, owners, closing, its run's stop and its question; the list and its counts leave it out; host triggers are unaffected | `test/server/sessions-api.test.ts` |
| AS20 | A session's history: activity, messages, events, runs, text, tool calls, questions and results, newest page first and oldest first within a page; tool inputs and answers bounded, under `team` to every reader, under `owners` a team agent's to every reader and a personal agent's to its owner alone; a purged run's facts marked `purged`; runs made before keep their earliest time. Negative: under `names` no tool input or answer; under `owners` none of a personal agent's to anyone but its owner, the team's admins and the session's starter included; and never a host trigger's body or instruction; a malformed `limit` or `cursor` 400; a non-member, another team and an unknown session 404 | `test/server/sessions-api.test.ts`, `test/migrations.test.ts` |
| AS21 | Starting, a message, an answer, owners changed, an approval and another action at the host, a stopped run and closing are recorded; a session shows the latest per person, newest first, at most 10, a list item at most 4 and `activeCount`. Negative: an `actorUserId` who is not a member, or not a string, is 400 and starts nothing; a reference sent again records nothing; another team's activity is never read | `test/server/sessions-api.test.ts`, `test/stores.test.ts` |
| AS22 | The list filters by state, agent, project, status, assignee, activity, `mine` and title, newest activity first, paged by cursor, with `total` and `counts`. Negative: a malformed parameter 400; a non-member 404; another team's sessions never listed or counted | `test/server/sessions-api.test.ts`, `test/stores.test.ts` |
| AS23 | The latest trigger naming a title, project or task sets it on the session, null clears it; the project drives its filter; labels never reach the model. Negative: a title or project name empty or over 200 characters, an id that is not one, or a label of another type is 400 and changes nothing; another team's session is never labelled | `test/server/sessions-api.test.ts`, `test/stores.test.ts` |
| AS24 | A profile of another provider in Anthropic's Messages format is kept with its https address and key (write-only) and runs there as the Claude API's format; its trailing `/` and `/v1/messages` are dropped. Negative: no address, `http://`, a user, a query or a fragment, a private, loopback or link-local host or a local name (an Azure resource's too), a cache window, region, project, role or tenant is 400, on a change too; a provider or address changed with a stored key but without the key again is 400 and keeps the profile; a provider's redirect is never followed | `test/server/api.test.ts`, `test/profiles.test.ts`, `test/adapters/conformance.test.ts` |
| AS25 | Every agent may ask its session's owners: `ask_person` and *Asking a person* are in every run, an agent has no setting for it. **Negative:** a body naming `askOwners` changes nothing, no agent answers it, and no column keeps it | `server/api.test.ts`; `migrations.test.ts`; the tool offered: `runner.test.ts` › RN3 |
| AS26 | A model profile holds the limits of a run, the defaults for those a write leaves out; an agent runs under its profile's limits or lower ones it names itself, a higher one or *None* of its own kept and the profile's applied, reads with the limits in force, and naming none hands them back; an agent's limits that equalled the former defaults are migrated to inherited. Negative: a member changes no profile's limits (403); a limit out of range or not a number is 400, nothing changed; another team's profile lends no limits | `test/server/api.test.ts`, `test/runner.test.ts`, `test/migrations.test.ts` |
| AS27 | An agent works at most the session setting `maxActiveSessions`: the team's number over the installation's, the agent's own over both; while the installation fixes it, its number is the most any agent gets, a lower one of the team's or the agent's still applying and an agent's higher one applied up to it, beside a lower number of the team's too; the claim holds the number in force; a cap that equalled the former default is migrated to inherited. Negative: a number below 1, above 100 or not an integer is 400, nothing written; a member sets none (403); a team's number above the fixed one is 409, nothing written; one team's number is not another's | `test/server/sessions-api.test.ts`, `test/stores.test.ts`, `test/migrations.test.ts` |
| AS28 | A host trigger's `instruction` is kept sealed for its own purpose, its line breaks kept, purged with the body; the model reads it outside the envelope as the instruction a person of the team set for the work, the body enveloped; a closing trigger naming its session and origin, with an instruction or without, closes the session after its run. Negative: an instruction empty or blank, over 4,000 characters, with another control character or not a string is 400 and starts nothing; it never opens as a body; a body posing as an instruction stays in the envelope; no log line or event holds it; neither the history nor the session shows it | `test/server/api.test.ts`, `test/runner.test.ts`, `test/stores.test.ts`, `test/server/sessions-api.test.ts` |
| CN1 | The MCP client speaks the current revision first: no `initialize`, the revision, client and capabilities in `_meta`, the routing headers, JSON or an event stream | `test/mcp.test.ts` |
| CN2 | A service that speaks only the older revision is initialized and its session kept, `initialize` and its notification carrying the caller's own headers (a host's run headers), never the routing ones; a forgotten session is begun again; the revision is recorded | `test/mcp.test.ts` |
| CN3 | A held call answers a task, polled with `tasks/get` to its result or its failure; a service's JSON-RPC error is its refusal; no token is 401 with the challenge | `test/mcp.test.ts` |
| CN4 | Discovery from the challenge, PKCE with S256, the resource on both requests, the answer's `iss` checked; a client ID metadata document where taken, else registration. Negative: a wrong verifier, another issuer's answer, a missing `iss` where promised, metadata for another resource and a service without metadata are refused | `test/mcp.test.ts` |
