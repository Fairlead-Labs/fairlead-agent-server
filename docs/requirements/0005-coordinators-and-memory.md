# Requirement 0005: Coordinators and a space's memory

- Status: **partly built.** Built: the coordinator's setting, records per
  origin, `hand_over` with its four outcomes, the loop window, the run cap
  and the coordinator's credit (CO1–CO5, HO1–HO5, LP1–LP3), side
  questions and summaries read (SQ1–SQ2), summaries and progress
  ([requirement 0001](0001-runs.md)), and the server's own memory
  (ME1–ME4). Not built: waking the coordinator at a session's end and for
  a daily review, closing and purging records, hand-overs from and to
  personal agents, and a memory connection (ME5).
- Architecture: [ADR 0005](../adr/0005-coordinators-summaries-memory.md).
- Builds on [requirement 0001](0001-runs.md) (runs and summaries) and
  [requirement 0004](0004-agents-sessions-connections.md) (spaces,
  sessions, work intake, connections).

## The coordinator

- **One per space, off by default.** A space (a team, or a user's personal
  space) has at most one coordinator. Its admins switch it on and off and
  pick its model profile, one of the space's; a personal space's user is
  its admin. While off, nothing below happens: `hand_over` is not offered
  and agents work as they do without one.
- **No power of its own.** The coordinator holds no credential at any
  service and calls no service's tools. Its tools are the server's own
  (below). It appears in the space's agent list as the coordinator, and is
  neither paused, granted nor removed like an agent.
- **Its work is read in its records.** Its sessions and runs are in no
  session or run route, for anyone: not listed, counted, read, written to,
  assigned, closed or stopped, each answering as an unknown id. Its records
  (below) show what it did; switching it off is the way to stop it.
- **What wakes it:** a hand-over, a session of its space ending, a
  hand-over refused by the loop rule, and a daily review at the space's
  morning. Each run starts fresh from the records it needs and what woke
  it; it never carries a growing conversation.

## Origins and records

- **An origin** is what started a piece of work: an object a trigger names
  in its new `origin` (opaque, 1 to 200 printable characters, for example
  a mail thread or a task at the host), or, without one, the session a
  person started or the trigger created. A trigger naming an origin that
  has a record continues that record.
- **A record per origin** holds the open items (what, the agent, the
  session, the status), decisions with their reasons, what waits on whom,
  and what was already sent. It is sealed with the team's key. Only the
  coordinator writes it, by its own tool; the agents' sessions change only
  an item's status, by their outcome.
- **People read records:** the space's admins every record, a member the
  records of origins whose sessions they may read. No one edits a record.
- A record is closed when all its items are done and its sessions closed,
  and purged with the session transcripts' retention.

## Hand-overs

- **Agents do not delegate.** While the space's coordinator is on, every
  agent's run has the server tool `hand_over { need, why, references? }`:
  `need` and `why` are text up to 2,000 characters each, `references` up to
  20 objects (connection and object id) the agent read. The run waits in
  `input_required`, waiting on the coordinator.
- **The coordinator answers each hand-over** with one of:
  - `joined`: the need is already in an open item; the hand-over is added
    to that item and its session told;
  - `started`: a new or continued session for an agent that holds the
    connections the references need, with the need and the references as
    its trigger body;
  - `answered`: an answer from its records or the memory;
  - `declined`: with a reason (no agent holds the grants, the loop rule,
    the run cap).

  The waiting run resumes with that answer as the result of its call.
- **References, never content.** A hand-over and a delegation carry
  object references; the receiving agent reads the objects under its own
  credentials. A text the coordinator passes on is its own words.
- **One level.** The coordinator's `delegate` is its alone; a session it
  started hands over like any other.

## Asking for information

- The coordinator looks in this order: its records and the memory; a
  side question to an active session; a stale session's latest summary.
- **A side question** goes only to a session whose run is `working` or
  whose last model call is within its cache window. It is a separate model
  call made with that session's context as the cache prefix, its question
  added only in that call; the answer is never written to the session's
  transcript, and the session's run is not interrupted. It is charged as
  the coordinator's.
- **A stale session is never asked;** its latest summary is read instead.
  Every run leaves a summary when it ends or waits (requirement 0001).
- **An answer reaches a session only when its agent holds every
  connection** the answering session's run used; otherwise the answer is
  `in hand` with the session's id and no content.

## Loops and cost

- **No hand-back.** An item (by its references; hand-overs without
  references are never the same item) is never delegated to an agent that held it within the window (default 24 hours,
  an installation setting): the hand-over is `declined`, the run that
  handed over is stopped, its owners are told by a question of kind
  `loop`, and the host webhook gets `coordinator.loop` with the space, the
  time and the number of hand-overs, nothing else.
- **Never back to the agent that handed it over.** A `delegate` naming
  the agent that handed the work over, with references or without, is a
  tool error ("choose another agent, or decline"); nothing is started and
  no loop is declared, so the coordinator can still delegate or decline.
- **A run cap per month.** The space's admins set the coordinator's runs
  per month (default 300, 1 to 10,000). At the cap every hand-over is
  `declined` with "the coordinator's limit is reached: do the work
  yourself or ask your owners", and the host webhook gets
  `coordinator.capped`.
- **Credit.** The coordinator's model calls, side questions included, are
  charged to the space's credit like any agent's (requirement 0006),
  marked `coordinator` in usage.

## How it is built

- **The coordinator is an agent row of kind `coordinator`**, one per
  space (a unique index), made with its setting in one write when its
  setting is first saved (two first settings at once: one makes it, the
  other is applied to it as a change), named "Coordinator", with at most
  one active session. Its model profile is deleted only while it is off,
  which leaves it without one; while it is on the delete is 409 naming
  the coordinator. Its setting
  (`coordinators`), records (`coordination_records`, one per origin) and
  hand-overs (`hand_overs`) carry `team_id` under row-level security
  (migration `0014-coordinator`). A record's document and a hand-over's
  need, reason and answer are sealed with the team's key.
- **Its tools** are `read_records { origin? }`, `write_record { origin,
  items?, decisions?, waiting?, sent? }`, `ask_session { sessionId,
  question }`, `read_summary { sessionId }`, `delegate { handOverId,
  agentId?, sessionId? }` and `answer_hand_over { handOverId, outcome:
  answered | declined, text }`, and nothing else: no host tool, no
  connection, no `ask_person`. Its run starts from its prompt and what woke
  it, writes no summary, and an agent's tools of those names are never
  offered.
- **A hand-over wakes it** as a trigger from the sender `coordinator`
  into its open session (or a new one), the hand-over and the origin's
  record as the body.
- **However its run ends** (finished, at its limit, failed, stopped, its
  session closed, switched off), the hand-overs delivered to that run and
  not answered are `declined` and the runs that handed them over resume.
  A hand-over that came in meanwhile goes to its next run, queued at once
  after a finished, limited or failed run; after a stop, a closed session,
  or a run that failed before it took any (no profile, a retired model),
  it is `declined` too. None is left undelivered, and none of this
  reaches the host.
- **`delegate`** joins when `sessionId` is given or an open item holds
  the same references in an open session (never the handing session);
  otherwise it starts or continues a session of the named team agent for
  the record's origin (joined by the server while another agent was named,
  its answer says so), with the trigger body `{ need, references }`, the
  owners those of the handing session. An agent lacking a referenced
  connection is a tool error for the coordinator. Starting work and
  continuing it this way counts against no allowance a host keeps.
- **The loop rule** looks at the item's hand-overs in the window (shared
  references; a hand-over without references has none); a start of an
  agent that handed one of them over or was given one is refused. Joining
  is never refused.
- **The coordinator's words come enveloped.** A waiting run gets
  `answered` and `declined` texts in the untrusted envelope, except the
  server's own fixed texts (the cap, switched off, ended without an
  answer, the loop rule), compared whole.
- **The cap** counts the coordinator's runs made this month (UTC). A
  hand-over at the cap is recorded `declined` and resumes its run at once;
  `coordinator.capped` is sent once a month.
- **Switching it off** declines every open hand-over, resuming those runs,
  and stops the coordinator's runs.
- **`ask_session`** asks a team agent's session (never the
  coordinator's own or a personal agent's) whose newest run is `working`
  or whose `cache_until` is still ahead, on that run's model. The call
  sends the run's system prompt, the tools its last call declared (kept
  with the transcript, so nothing is listed again: a host admits a run's
  listing only while it works) and its messages exactly as its own next
  call would, with no `tool_choice` (a changed one loses the provider's
  messages cache), so the cache reads them; every call still open gets a
  "not answered yet" result in this request only, and the question (in an
  envelope) comes last. Only the turn's text is the answer. Nothing is written to the asked run: no step, no
  transcript, no usage. The call is a step of the coordinator's run (kind
  `model`, tool `ask_session`) and is billed to the coordinator's agent;
  the answer comes back enveloped. A session that is not active, on
  another model than its run's, or whose model, tools or credit is not
  available is not asked: the tool error points to `read_summary`.
- **`read_summary`** answers the newest summary any run of the session
  left, enveloped, or says there is none yet.
- **In hand (SQ2).** What a session used is read from what its runs'
  tool steps stored, never from a tool's name: a team connection's step
  keeps `{ connection, agent }` (the connection by its id), a host step the sources its answer named
  (`_meta["fairlead/sources"]`, see *The memory*), a recall its entries'
  sources. A step whose sources are unknown or an empty list is a reason
  for `in hand`; so is a team connection the receiving agent holds no
  active credential at, a recalled entry bound to another agent (or to the
  receiving agent at a connection it no longer holds), and a host source
  the host's source check does not confirm for the receiving agent (a
  failed check included). Without a source check every host step of
  another agent is. A run's sources are the sessions it asked or read and
  the handing sessions of the hand-overs delivered to it, and of every
  record it saw (those of the hand-overs delivered to it and those it
  read) its sources and the handing sessions of its hand-overs;
  `write_record` keeps the run's asked and read
  sessions with the record, never shown. When the coordinator answers a
  hand-over, `answered` or `declined`, and a source is a session of
  another agent that called the host (whose grants per agent the server
  does not know) or a connection the handing agent holds no active
  credential at, the server stores and sends only "in hand: session {id}
  has this; its content is not passed on, …" (a fixed text, not
  enveloped) and tells the coordinator its text was not passed on. A
  session of the handing agent itself is never a reason. What a source
  session's triggers carried counts too: their host sources through the
  check, a binding only when it is the receiving agent's own (at a
  connection while it still holds it); a person's message carries none.
  The check counts
  every source, whether or not the answer drew on it: it errs towards `in
  hand`; the coordinator can still use what it learned to delegate or
  join.
- **What an answer carries.** A hand-over `answered` or `declined` in
  the coordinator's own words and passed on is stored on the handing
  session as its `hand_over` step with the sources of the sessions its run
  drew on (those the in-hand rule counts), carried as *Sources per
  trigger* says (with the handing agent receiving them, `@host` its
  binding when nothing is known), so the handing session's proposal counts
  them. Known to hold no source (sessions that read only people's
  messages), it carries nothing and no step is stored: the handing session
  is bound to nothing for it. A withheld one and the server's own texts
  carry none.
- **The answer to a `loop` question** goes to the session as a person's
  message.
- **The host** sees none of the coordinator's runs: neither in
  `host_runs` nor `host_agents`, nor as `run.*` events, however its run
  ends; triggers to it are 404.

## The API

| Route | Who | What |
|----|----|----|
| `GET /teams/{team}/coordinator` | members | `{ enabled, profileId, runsPerMonth, runsThisMonth, agentId, version }`; before the first setting `enabled: false`, `runsPerMonth: 300`, `agentId: null` |
| `PUT /teams/{team}/coordinator` | admins | any of `{ enabled, profileId, runsPerMonth }`; the same answer. On without a profile, a profile of another space, or a cap outside 1 to 10,000 or not an integer: 400 |
| `GET /teams/{team}/coordinator/records` | members | `{ records }`, those the reader may read |
| `GET /teams/{team}/coordinator/records/{record}` | members | one record: `{ id, origin, state, items: [{ what, agentId?, sessionId?, status, sessionStatus? }], decisions: [{ what, why }], waiting: [{ what, on }], sent: [{ what }], handOvers: [{ id, agentId, sessionId, need, why, references, outcome, answer, toAgentId, toSessionId, createdAt, answeredAt }], createdAt, updatedAt, closedAt }`; 404 when the reader may not read it |
| `GET /teams/{team}/memory` | members | `{ entries: [{ id, text, sources, origin, confirmedBy, createdAt, updatedAt }] }`: admins all, a member those readable by a team agent or one of their own personal agents |
| `DELETE /teams/{team}/memory/{entry}` | admins, or the member who confirmed it | 204; a member's other visible entry 403 `Team admin required`, an entry they cannot see 404 |
| `GET /teams/{team}/memory/proposals` | members | `{ proposals: [{ id, sessionId, agentId, origin, ownerUserIds, lines: [{ n, op, text?, entryId?, old?, sources, origin, entryShown? }], createdAt, expiresAt, mayApply }] }`, the open ones of sessions the reader may read; a change or drop of an entry the reader may not see (the list's rule) shows no `entryId`, `old` or entry sources (a drop no sources or origin) and `entryShown: false`; `expiresAt` the earlier of 7 days after `createdAt` and the team's retention |
| `POST /teams/{team}/memory/proposals/{proposal}/apply` | the session's owners (every member when it has none) | `{ lines: [{ n, action: "save" \| "discard" \| "edit", text? }] }`, every line exactly once, `edit` never on a drop; 200 `{ applied: true, stale: [n] }`, `stale` the change and drop lines skipped because their entry no longer holds the text shown as `old`; a non-owner 403 `Not an owner` (admins too), a malformed body 400, an applied, dropped or expired proposal 409 |

A session's read names its record as `recordId` when the reader may read
it. Every session and run route answers 404 for the coordinator's sessions
and runs, and the sessions list leaves them out. `DELETE
/teams/{team}/profiles/{profile}` of the coordinator's profile while it is
on is 409 `The coordinator uses this profile: switch it off first`. `GET /teams/{team}/agents?include=coordinator` lists the coordinator
first, `kind: "coordinator"`; every other agent route answers 404 for it.
Usage rows carry `coordinator: true` for its calls. The webhook's events:
`coordinator.loop { teamId, at, handOvers }` and `coordinator.capped {
teamId, month }` (`YYYY-MM`); a `loop` question is announced as
`question.created` with `kind: "loop"`.

## The memory

- **One memory per space.** Nothing crosses spaces; a personal space's
  memory is its user's alone.
- **Nothing is written without a person.** When a session ends (closed, or
  idle past its close), the server makes one proposal from its runs'
  summaries: entries to add, to change (old and new text) and to drop, each
  with its sources (connection and object ids the session read) and its
  origin. The session's owners list it, save, edit or discard each line,
  and apply it; a member who owns none of the session cannot. A proposal
  not applied in 7 days is dropped and writes nothing. No tool writes
  memory, the coordinator's included.
- **Recall.** Each run recalls at its start with its triggers' bodies as the query,
  and agents may call `recall { query }` again. An entry is returned only
  when the agent may still read each of its sources, asked of the source's
  service through its check; a source whose service has no check is
  readable only by the agent whose session read it, and at a team
  connection only while it still holds an active credential there.
  Recalled entries come back in the untrusted envelope, with their sources.
- **People** read the space's entries (the space's admins all; a member
  those they may recall through an agent they may use) and delete them; a
  deleted entry is gone at once from every recall.
- **A memory connection.** A team may mark one connection as its memory;
  it then receives the applied changes and answers `recall`, and the
  server's own tables are not used.

### How the memory is built

- **Tables.** `memory_entries` (text sealed with the team's key, sources,
  origin, who confirmed it) and `memory_proposals` (one per session, its
  lines sealed, its owners copied at the session's end, applied or
  dropped), both with `team_id` and row-level security (migration
  `0015-memory`); `steps.sources` keeps each tool step's sources. Steps
  stored before it: a tool step named `<connection>__…` (the longest
  connection name of its team that fits) is bound to its run's agent at
  that connection, by its id; every other step's sources stay unknown. An
  applied or dropped proposal keeps no lines, and the team's retention
  purge takes the lines of proposals older than it (an open one dropped).
- **Sources per step.** A host tool's answer names what it read in
  `_meta["fairlead/sources"]`: a list of at most 200 `{ feature, kind, id }`
  (lower-case names, ids of letters, digits, `_` and `-`); anything else
  counts as no sources. A team connection's step is bound to
  `{ connection, agent }`, the connection named by its id (never its
  name, so a connection deleted and made again under its name is another,
  at which nothing stored before is readable), readable only by that
  agent while it holds an active credential at that connection, from the
  moment the step is stored, whatever its answer (a refused call, a task). A host call's
  sources go on every step of that call: a task's call and its polls, and
  a call made again after it was cut off. A host step without
  valid sources, or with an empty list, is bound as `{ connection: "@host",
  agent }`, readable by that agent alone. The server's own bindings start
  with `@`, which no connection's name can.
- **Sources per trigger.** A host trigger contributes the sources it
  names (`sources` on `POST /triggers`, [requirement
  0004](0004-agents-sessions-connections.md): `{ feature, kind, id }`
  exactly as an answer's `_meta["fairlead/sources"]`, else `400`); one that
  names none is bound as `{ connection: "@trigger", agent }`, readable by
  that agent alone; an empty list is known to hold no source and binds
  nothing (the host's `approval.decided`, a decision on the session's own
  held call). Its labels and `origin` are never read as a source. A
  hand-over the coordinator delegates contributes what the handing
  session, the sessions it consulted and those behind its record read:
  their host sources as they are, and every other source (a binding of any
  agent) replaced by one `{ connection: "@trigger", agent }` for the
  receiving agent, added too when nothing is known; known to hold no
  source, the trigger carries an empty list and binds nothing. Another
  agent's binding is never carried over. A person's message contributes no
  source: what a person tells a team's agent is the team's, so an entry
  drawn only from people's messages has no sources and every agent of the
  space recalls it (a choice that may change). A recall of only
  such entries is no reason for `in hand`.
- **The proposal.** When a session of an agent is closed (by a person, by
  its task or idle), the scheduler's next tick asks the session's agent's
  model, with no tools, for JSON lines (`add`, `change`, `drop`) from the
  session's latest summaries (20,000 characters at most, the oldest left
  out) and the 20 readable entries ranked nearest them, charged to the
  agent like any of its calls (its usage and credit) but a step of no run.
  At most 2 proposals' calls are in flight per team and 4 in all; the
  rest wait for a later tick. A team whose retention is 0 days gets no
  proposals: each is dropped as made, with no model call. A paused
  agent's session, and a personal agent's whose owner left the space,
  waits, unclaimed, until the agent may run again; one whose agent is
  removed or has no model is dropped at once. The call asks for the
  output limit its runs ask for, and is cut off after
  5 minutes; an answer the model refused or cut off is a failed call; a
  request the provider refuses as such (a 4xx other than 429) drops the
  proposal, never retried, with one line of no content (the session's id
  and the status). A proposal claimed but not made within 10 minutes (an
  interrupted call, a call that failed: a refusal, an outage, a cut-off
  answer) is taken up again, 3 attempts in all, and one
  line of no content (the session's id) says when the last one failed. An
  attempt that made no model call (the agent held, its model or the credit
  not available, the credit short, or a summary that does not open now:
  no proposal is made from a part of the summaries) is not counted: the session is offered
  again 10 minutes later, within its 7 days. Only the attempt holding the
  claim writes its lines: a slow one whose claim was taken up again
  writes nothing. With the memory
  (and a retention above 0 days), the summaries a session's proposal will read (its latest within the
  20,000 characters) stay past the team's retention until it is made (or 7
  days after the session closed), an open session's too, a summary that
  does not open included; its older summaries go at the retention. An add
  and a change carry all of the session's sources (a change also the
  entry's own) and the origin the session's first trigger named, else the
  session's id; a drop carries only the entry's sources and origin. No
  summary at all, more than 500 sources read (a recall's not counted: its
  entries are confirmed already) or an answer with no valid line: the
  proposal is dropped, never retried. Proposals older than 7 days are
  dropped by the hourly job; the team's retention purge drops those older
  than it, stamped with the server's clock. A proposal past its
  `expiresAt` is neither listed nor applied (`409`), whether or not a
  purge has run.
- **The host's source check.** `HOST_SOURCE_CHECK_URL` receives `POST {
  teamId, agentId, sources }` (at most 100 per call) and answers `{
  readable: boolean[] }` in the same order, the calls one after another
  under one deadline (10 s) for the whole check. A failure, the deadline or
  any other answer makes every source of that call and of every later one
  unreadable; nothing more is asked, in that check or later in the same
  recall (its further candidates): its host sources are then unreadable,
  its bindings still judged. A person's list checks the agents they may
  use at once, each under its own deadline; a failed one leaves that
  agent's host sources unreadable. Sources of entries already unreadable by a binding are never
  asked. Without it a host source is never readable.
- **Recall.** At each run's start the bodies of its new triggers are the
  query (for work the coordinator passes on, its `need` alone), each sliced
  to the budget with no marker, never the server's own words around them; `recall { query }`
  (1–2,000 characters, else a tool error and no step) is offered to every agent but the coordinator.
  Entries bound to another agent are left out before any is opened; the rest are opened and
  ranked in process by shared words (common English and German words and
  the server's trigger wording never count), checked 50 at a time, best
  first, until 8 are readable (200 at most), and returned in the envelope
  with their sources and origin: each text at most 2,000 characters, its
  sources at most 2,000 (the rest counted as `moreSources`), the entries
  within the answer's budget, so the envelope always closes. An entry that
  does not open is left out of every read (recall, the people's list) with
  one line of no content, and so is a proposal whose lines do not open
  from the proposals' list. A recall at a run's start that fails leaves the
  run without the memory, never without its trigger, and a `recall` that
  fails is a tool error; each logs one line with no content.
- **Applying.** Each saved or edited line is written in one transaction
  with the proposal marked applied. A change or drop is written only when
  its entry still holds the text shown as `old`; otherwise it is skipped
  and answered as `stale`. A change writes the applying person as the
  entry's confirmer and the line's origin.

## Summaries and progress

- Long work is a chain of short runs, each starting from the last summary,
  shown to people as one session.
- The server writes the summaries itself, keeps them sealed with the
  team's key, tied to the session and its task, and lets the session's
  owners read and correct them. No copy goes to a task.
- Every object a summary relies on is checked again before a run continues
  from it ([requirement 0001](0001-runs.md), RN14).
- A session's state, its current run's state and its latest summary are
  readable through the API by whoever may read the session.

## Acceptance criteria

"Negative" marks a criterion about what must be refused.

| Id | Criterion | Test |
|----|-----------|------|
| CO1 | A space's admins switch its coordinator on with one of the space's profiles and off; a personal space's user does for theirs; two first settings at once both succeed and make one; its profile is deleted while it is off, leaving it without one. Negative: a member 403; another space's profile 400; a second coordinator in a space impossible; while off no run is offered `hand_over`; its profile's delete while it is on 409 naming the coordinator | `test/server/coordinator-api.test.ts`, `test/coordinator.test.ts` |
| CO2 | The coordinator's runs have only the server's own tools. Negative: no service's tool is listed or callable, the host's included; it holds no credential | `test/coordinator.test.ts` |
| CO3 | A trigger with an `origin` continues that origin's record; without one the session is the origin. Negative: an `origin` empty, over 200 characters or not printable is 400 and starts nothing; another space's origin is never continued | `test/coordinator.test.ts`, `test/server/api.test.ts` |
| CO4 | Records are sealed and written only by the coordinator; admins read all, a member those whose sessions they may read. Negative: no agent tool writes a record; a member reads no record of a session hidden from them (`personalSessions: owner` included); another space's records 404 | `test/coordinator.test.ts`, `test/server/coordinator-api.test.ts` |
| CO5 | Negative: the coordinator's sessions and runs are in no session or run route for a member or an admin (read, history, message, assign, close, stop: 404 as an unknown id) and never listed or counted | `test/server/coordinator-api.test.ts` |
| HO1 | `hand_over` parks the run and resumes it with `joined`, `started`, `answered` or `declined`. Negative: a `need` or `why` over 2,000 characters or more than 20 references is a tool error and parks nothing; a coordinator's reason that starts like a server text still comes enveloped | `test/coordinator.test.ts` |
| HO2 | `started` goes only to an agent holding the connections the references need, and carries references, not content. Negative: an agent without them is never started; no object's content appears in the trigger body | `test/coordinator.test.ts` |
| HO3 | An open item for the same references is `joined`, not started again, and the answer says so when another agent was named | `test/coordinator.test.ts` |
| HO4 | Negative: no agent has `delegate`; a session the coordinator started cannot delegate | `test/coordinator.test.ts` |
| HO5 | However the coordinator's run ends, what was delivered to it and not answered is declined and the handing runs resume; a hand-over that came meanwhile gets its next run after a failed or limited run. Negative: after a stop or a closed session nothing is left waiting; a run failing before it took any queues no run again; the host is told nothing | `test/coordinator.test.ts` |
| SQ1 | A side question to a working or warm session uses its context as the cache prefix, leaves its transcript and run unchanged, and is charged to the coordinator. Negative: a session outside its cache window is never asked, its summary read instead | `test/coordinator.test.ts` (the request's system, tools, first message and `tool_choice` compared with the session's own) |
| SQ2 | Negative: an answer drawn from a connection the receiving agent lacks, or from another agent's host tools whose sources the host's check does not confirm for the receiving agent, is passed on only as `in hand`, with no content, `answered` or `declined`, in the run that read it or a later one that sees its record, or after another agent's hand-over delivered to the same run whose session used such a source; host steps whose every source is confirmed pass, whatever their tool's name; a step that named an empty list of sources is `in hand` | `test/coordinator.test.ts`, `test/memory.test.ts` |
| LP1 | Negative: an item handed to an agent that held it within the window is declined, the handing run stopped, its owners asked (`loop`), and `coordinator.loop` sent with space, time and count only; hand-overs without references are never the same item; never delegated back to the agent that handed it over, a tool error, with references or without | `test/coordinator.test.ts`, `test/notify.test.ts` |
| LP2 | At the month's cap every hand-over is declined with the cap's text and `coordinator.capped` sent; the next month starts at 0. Negative: a cap below 1, above 10,000 or not an integer 400; a member 403 | `test/coordinator.test.ts`, `test/server/coordinator-api.test.ts` |
| LP3 | The coordinator's model calls are charged to the space's credit, marked `coordinator` in usage | `test/credit.test.ts` |
| ME1 | A session's end makes one proposal (add, change, drop, each with sources and origin); its owners apply it line by line. Negative: a non-owner 403; nothing is written before it is applied; a proposal older than 7 days is dropped and writes nothing; a change or drop of an entry changed since is skipped and named `stale`; an applied or dropped proposal keeps no lines. A host trigger contributes the sources it names (malformed ones 400), an empty list nothing (no binding), else it is bound to the agent; a delegated hand-over what its record's sessions read, an answer or decline in the coordinator's own words what its run drew on, known to hold no source nothing (no binding), a withheld one or the server's own text none; a person's message none, its entries every agent's of the space; the proposal reads the latest summaries within its budget, only those kept past the retention until it is made, an open session's too; an interrupted or failed call taken up again (a refused or cut-off answer included), 3 attempts, the last failure logged with the session's id only, an attempt that made no call (a refused credit, a hold, a summary that does not open now) not counted, a slow attempt whose claim was taken up again writing nothing, an answer with no valid line or a request the provider refused as such (a 4xx but 429) not; a paused agent's session and a personal agent's whose owner left wait until it may run, a removed agent's or one without a model is dropped at once; a team whose retention is 0 days gets none, no call made, and keeps no summary for one; the call's output limit its runs'; a summary that does not open is kept for the proposal; a proposal whose lines do not open is left out of the list; a change or drop of an entry the reader may not see is listed without it, and an edit of a drop is 400; a recall's sources not counted toward the cap; at most 2 calls in flight per team and 4 in all; `expiresAt` the earlier of 7 days and the retention, the purge stamped with the server's clock | `test/memory.test.ts`, `test/server/memory-api.test.ts` |
| ME2 | Negative: no tool writes memory, the coordinator's included | `test/memory.test.ts` |
| ME3 | Recall at a run's start and by `recall` returns only entries whose every source the agent may still read, enveloped with their sources; a source without a check is readable only by the agent that read it. Negative: an entry whose source the agent lost is never returned, a team connection's entry not once its agent lost its credential there, nor at a connection deleted and made again under its name (bound by the connection's id), one named `host` or `trigger` too (the server's bindings are `@host` and `@trigger`); a connection's step bound whatever its answer; another space's entries never; the server's own words never match; texts and sources are cut inside the envelope; a failed source check asks nothing more in that recall, and a person's list checks its agents at once; an entry that does not open is left out; a failed recall at a run's start loses no trigger, a failed `recall` is a tool error, an empty query or one over 2,000 characters too, with no step; a resumed run and a summary number their steps after the highest stored, a step whose insert failed keeping its number (a gap); for work the coordinator passes on the query is its `need` alone | `test/memory.test.ts` |
| ME4 | People list and delete entries as allowed; a deleted entry is never recalled again. Negative: a member never lists an entry they could not recall through an agent they may use | `test/server/memory-api.test.ts` |
| ME5 | With a memory connection the applied changes go to it and `recall` is answered by it; the server's tables stay empty | `test/memory.test.ts` |
