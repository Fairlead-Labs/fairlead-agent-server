# Requirement 0005: Coordinators and a space's memory

- Status: **partly built.** Built: the coordinator's setting, records per
  origin, `hand_over` with its four outcomes, the loop window, the run cap
  and the coordinator's credit (CO1–CO5, HO1–HO5, LP1–LP3), side
  questions and summaries read (SQ1–SQ2), and summaries and progress
  ([requirement 0001](0001-runs.md)). Not built: waking the coordinator at
  a session's end and for a daily review, closing and purging records,
  hand-overs from and to personal agents, and the memory (ME1–ME5).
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
- **In hand (SQ2).** What a session used is read from its runs' tool
  steps: a team connection by name (`<connection>__<tool>`), any other
  tool as the host. A run's sources are the sessions it asked or read and
  the sources of every record it saw (those of the hand-overs delivered to
  it and those it read); `write_record` keeps the run's asked and read
  sessions with the record, never shown. When the coordinator answers a
  hand-over, `answered` or `declined`, and a source is a session of
  another agent that called the host (whose grants per agent the server
  does not know) or a connection the handing agent holds no active
  credential at, the server stores and sends only "in hand: session {id}
  has this; its content is not passed on, …" (a fixed text, not
  enveloped) and tells the coordinator its text was not passed on. A
  session of the handing agent itself is never a reason. The check counts
  every source, whether or not the answer drew on it: it errs towards `in
  hand`; the coordinator can still use what it learned to delegate or
  join.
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
- **Recall.** Each run recalls at its start with its trigger as the query,
  and agents may call `recall { query }` again. An entry is returned only
  when the agent may still read each of its sources, asked of the source's
  service through its check; a source whose service has no check is
  readable only by the agent whose session read it. Recalled entries come
  back in the untrusted envelope, with their sources.
- **People** read the space's entries (the space's admins all; a member
  those they may recall through an agent they may use) and delete them; a
  deleted entry is gone at once from every recall.
- **A memory connection.** A team may mark one connection as its memory;
  it then receives the applied changes and answers `recall`, and the
  server's own tables are not used.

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
| SQ2 | Negative: an answer drawn from a connection the receiving agent lacks, or from another agent's host tools, is passed on only as `in hand`, with no content, `answered` or `declined`, in the run that read it or a later one that sees its record | `test/coordinator.test.ts` |
| LP1 | Negative: an item handed to an agent that held it within the window is declined, the handing run stopped, its owners asked (`loop`), and `coordinator.loop` sent with space, time and count only; hand-overs without references are never the same item; never delegated back to the agent that handed it over, a tool error, with references or without | `test/coordinator.test.ts`, `test/notify.test.ts` |
| LP2 | At the month's cap every hand-over is declined with the cap's text and `coordinator.capped` sent; the next month starts at 0. Negative: a cap below 1, above 10,000 or not an integer 400; a member 403 | `test/coordinator.test.ts`, `test/server/coordinator-api.test.ts` |
| LP3 | The coordinator's model calls are charged to the space's credit, marked `coordinator` in usage | `test/credit.test.ts` |
| ME1 | A session's end makes one proposal (add, change, drop, each with sources and origin); its owners apply it line by line. Negative: a non-owner 403; nothing is written before it is applied; a proposal older than 7 days is dropped and writes nothing | `test/memory.test.ts`, `test/server/memory-api.test.ts` |
| ME2 | Negative: no tool writes memory, the coordinator's included | `test/memory.test.ts` |
| ME3 | Recall at a run's start and by `recall` returns only entries whose every source the agent may still read, enveloped with their sources; a source without a check is readable only by the agent that read it. Negative: an entry whose source the agent lost is never returned; another space's entries never | `test/memory.test.ts` |
| ME4 | People list and delete entries as allowed; a deleted entry is never recalled again. Negative: a member never lists an entry they could not recall through an agent they may use | `test/server/memory-api.test.ts` |
| ME5 | With a memory connection the applied changes go to it and `recall` is answered by it; the server's tables stay empty | `test/memory.test.ts` |
