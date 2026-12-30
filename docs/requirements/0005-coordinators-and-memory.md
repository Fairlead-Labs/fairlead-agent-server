# Requirement 0005: Coordinators and a space's memory

- Status: **partly built.** Built: the coordinator's setting, records per
  origin, `hand_over` with its four outcomes, the loop window, the run cap
  and the coordinator's credit (CO1–CO5, HO1–HO5, LP1–LP3), side
  questions and summaries read (SQ1–SQ2), agents of the host (OA1–OA10),
  summaries and progress
  ([requirement 0001](0001-runs.md)), the server's own memory
  (ME1–ME4), a memory service in its place (ME5–ME15) and whom it is
  about (SU1–SU18). Not built: waking
  the coordinator at a session's end and for a daily review, closing and
  purging records, and hand-overs from and to personal agents.
- Architecture: [ADR 0005](../adr/0005-coordinators-summaries-memory.md);
  [ADR 0009](../adr/0009-agents-in-the-directory.md) for agents of the host;
  [ADR 0012](../adr/0012-a-memory-service.md) for a memory service;
  [ADR 0013](../adr/0013-whom-the-memory-is-about.md) for whom it is about.
- Builds on [requirement 0001](0001-runs.md) (runs and summaries) and
  [requirement 0004](0004-agents-sessions-connections.md) (spaces,
  sessions, work intake, connections).

## The coordinator

- **One per space, off by default.** A space (a team; there is no
  personal space) has at most one coordinator. Its admins switch it on and
  off and pick its model profile, one of the space's. Where the host
  manages the `coordinator` ([requirement 0002](0002-hosting-and-keys.md),
  *What a host manages*), the host writes the setting with its own
  credential instead, and every member still reads it. While off, nothing
  below happens: `hand_over` is not offered and agents work as they do
  without one.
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

## Agents of the host

- **Agents that run at the host** (signed in there, not run here) take
  part like the space's own. The host names them per team like every
  agent of its teams ([requirement 0004](0004-agents-sessions-connections.md),
  *Agents a host names*), with `runsHere: false`. An agent of the host is
  derived, never stored: a live agent of a team in the directory, without
  an owner, that this server does not run. They are team agents, never
  personal. Each holds the host connection
  alone.
- **Hand-overs, parked.** The coordinator may delegate to such an agent;
  the hand-over then waits here under that agent instead of starting a
  session, and the run that handed it over goes on waiting. The host
  lists the agent's waiting hand-overs and takes one for it, once: the
  hand-over is `started` by that agent, with no session here, and the
  waiting run resumes with it.
- **What is delivered** is the need and the references, never the why or
  the record. The need passes the in-hand rule (SQ2) against that agent,
  judged by what the handing session read; withheld, the server's fixed
  `in hand` text stands in its place and the references still go.
- **Not taken, back to the coordinator.** A hand-over not taken within
  the wait (default 72 hours, an installation setting), declined by the
  agent, or whose agent the host removes (within one scheduler pass) goes back to the coordinator,
  which is woken with it and hears why. It is never parked with that agent
  again. The coordinator off, or at its cap, it is declined as a new
  hand-over would be. The loop rule holds for these agents as for any.
- **Withdrawn, nowhere.** A parked hand-over nobody wants any more is
  `withdrawn`: the agent of the host no longer sees or takes it, and it
  does not go back to the coordinator. Stopping the run that handed it
  over, or closing that session, however it is closed, withdraws it. The
  session's people may withdraw it themselves while it waits (those who
  may close the session); the handing run then resumes with the server's
  text that a person withdrew it, and goes on without it.
- **Shown with its session.** A session's read lists the hand-overs its
  run has parked: the agent of the host, the need, when it was handed
  over and until when it waits.
- **Recall as such an agent.** The host asks `recall` as one of its
  agents; the entries come back whose every source the agent may read, as
  for any agent: the host's sources by the host's source check, an entry
  without sources for every agent, a binding never (no session of it runs
  here).

## How it is built

- **The coordinator is an agent row of kind `coordinator`**, one per
  space (a unique index), with its row in the directory like any agent
  ([requirement 0003](0003-directory.md), *Agents*), made with its setting in one write when its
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
- **Agents of the host** are read live from the directory (`directory.agents`
  of the team, live, no owner) less the ids of this server's `agents`
  rows; nothing of them is stored here, so
  a removal or a new name holds at once in the roster, the lists, the
  take and a session's read. A parked hand-over keeps the agent and the time
  its wait ends on its `hand_overs` row, and the agents that did not
  take it (`not_taken_by`). `delegate` naming such an agent parks the
  hand-over for the wait (`COORDINATOR_PARKED_HOURS`, whole hours from 1
  to 720, 72 unless set); a reference at any connection but `host` is a
  tool error, an agent in `not_taken_by` too, and the loop rule is
  applied first. Parked, it stays open: the coordinator may still answer
  it or pass it on, and whichever comes first ends the parking. The
  coordinator's run ending declines none that are parked (HO5); switching
  it off declines them. Taking is one compare-and-set (parked with that
  agent, the wait not over, still open), so a hand-over is taken once.
  The delivery is checked when it is listed and when it is taken: the
  handing session is the one source session, judged as SQ2 judges a source
  session for a receiving agent with no connection of its own. Each
  scheduler pass gives back what waited past its time, or whose agent was
  removed; the list and the take leave it out from that moment, before
  any pass. Given back, the
  coordinator is woken by a trigger of the event `hand_over` under the
  reference `hand-over:{id}:back:{uuid}`, its body the hand-over's with
  `cameBack` saying why ("came back: {name} declined it", "… did not take
  it within {n} hours", "… was removed"); the agent's own words never
  reach the coordinator. The roster in the coordinator's prompt lists
  these agents with `host` and "not on this server". The waiting run
  reads "started: {name} (not on this server) took it on." A record
  lists a parked hand-over's `parkedAgentId` and `parkedUntil`, and an
  item may name such an agent.
- **Withdrawing** sets the outcome `withdrawn` by one compare-and-set
  (still open and parked; a person's also before its wait ends), with the
  server's text as its answer: "a person withdrew this hand-over; go on
  without it" (the resumed run reads "withdrawn: …", outside any
  envelope), or "the run that handed it over ended". A run stopped or a
  session closed through the server (a person, an agent's removal, a
  deleted account) withdraws what that run parked at once; a handing run
  that ended any other way is left out of the host's list and take, the
  session's read and a person's withdraw from that moment, and the next
  scheduler pass records it withdrawn. A person's withdraw is the
  session's activity `withdrawn` ([requirement 0004](0004-agents-sessions-connections.md),
  *Who acted*). A withdrawn hand-over names no agent, so the loop rule
  never counts it.
- **The host** sees none of the coordinator's runs: neither in
  `host_runs` nor as `run.*` events, however its run ends; triggers to it
  are 404. `host_agents` lists the coordinator marked `coordinator`, so a
  host shows it nowhere; its id is the host's `409` (*Agents a host names*).

## The API

| Route | Who | What |
|----|----|----|
| `GET /teams/{team}/coordinator` | members | `{ enabled, profileId, runsPerMonth, runsThisMonth, agentId, version }`; before the first setting `enabled: false`, `runsPerMonth: 300`, `agentId: null` |
| `PUT /teams/{team}/coordinator` | admins; where the host manages the `coordinator`, the host's credential alone (a person 403 `Managed by the host`) | any of `{ enabled, profileId, runsPerMonth }`, nothing else; the same answer. On without a profile, a profile of another space, or a cap outside 1 to 10,000 or not an integer: 400. The host's call for a space the directory lacks: 404; any other credential, the host's too while it does not manage the `coordinator`, is a person's |
| `GET /teams/{team}/coordinator/records` | members | `{ records }`, those the reader may read |
| `GET /teams/{team}/coordinator/records/{record}` | members | one record: `{ id, origin, state, items: [{ what, agentId?, sessionId?, status, sessionStatus? }], decisions: [{ what, why }], waiting: [{ what, on }], sent: [{ what }], handOvers: [{ id, agentId, sessionId, need, why, references, outcome, answer, toAgentId, toSessionId, parkedAgentId, parkedUntil, createdAt, answeredAt }], createdAt, updatedAt, closedAt }`; 404 when the reader may not read it |
| `GET /teams/{team}/memory` | members | `{ entries: [{ id, text, sources, origin, confirmedBy, createdAt, updatedAt }] }`, every entry |
| `DELETE /teams/{team}/memory/{entry}` | admins, or the member who confirmed it | 204; another member 403 `Team admin required` |
| `GET /teams/{team}/memory/proposals` | members | `{ proposals: [{ id, sessionId, agentId, origin, ownerUserIds, lines: [{ n, op, text?, entryId?, old?, sources, origin }], createdAt, expiresAt, mayApply }] }`, the open ones of sessions the reader may read; `expiresAt` the earlier of 7 days after `createdAt` and the team's retention |
| `POST /teams/{team}/memory/proposals/{proposal}/apply` | the session's owners (every member when it has none) | `{ lines: [{ n, action: "save" \| "discard" \| "edit", text? }] }`, every line exactly once, `edit` never on a drop; 200 `{ applied: true, stale: [n] }`, `stale` the change and drop lines skipped because their entry no longer holds the text shown as `old`; a non-owner 403 `Not an owner` (admins too), a malformed body 400, an applied, dropped or expired proposal 409 |

With a memory service these routes answer from it instead (ME8), a service
that gives no answer to use `503 Memory unavailable`:

| Route | Who | What |
|----|----|----|
| `GET /teams/{team}/memory` | members | `{ service: true, facts, documents, mayDecide, mayDelete, approvesFrom? }`, all the space has, for a member without the facts an admin asked to delete. With `?about=` and up to 100 subjects' ids, comma-separated, only the facts with a statement about one of them, topics included, and no `documents`; anything else there 400. A fact is `{ id, kind, state: "current" \| "held" \| "replaced" \| "rejected" \| "wrong", until, reason: "replaces" \| "injection" \| "payment" \| "access" \| "deleted" \| "decided" \| null, replaces, replacedBy, decision, decidedBy, wrongBy, reported: { by, at } \| null, deletion: { by, at, until, alone, from? } \| null, createdAt, endedAt, statements: [{ id, text, about: [{ name, kind, id, topic? }], sources, origin, agent, learnedAt }] }`, a document `{ collection, source, name, path, where, version, passages, indexedAt }`. A held fact with the reason `replaces` and `replaces` null contradicts something no longer current: it can be added or rejected only. `reported`: a person said that it is wrong and no admin has decided. `deletion`: an admin asked to delete it; its `from`, for the reader: the day they can approve it from, once both they and whoever asked have been an admin for 7 days, null when whoever asked is none any more, absent when they can now. `mayDecide` is true for admins; `mayDelete` names the facts only the reader's own agents saved, theirs to delete at once; `approvesFrom` is there for an admin of less than 7 days: when they may first answer another one's request to delete |
| `GET /teams/{team}/memory/history?before={seq}` | admins; a member 403 `Team admin required` | `{ events: [{ seq, at, action, agent, person, fact, other, kind, reason, sources, origin }] }`, newest first and without any text, `action` the service's word for what happened (`saved`, `held`, `wrong` …); `before` the last `seq` of the page before, not a positive whole number 400 |
| `POST /teams/{team}/memory/facts/{fact}/decision` | admins; a member 403 | `{ decision: "replace" \| "add" \| "reject", replaces, statements }`, all three given and nothing else: `replaces` the old fact the person was shown or null (never with `replace`), `statements` the ids of the held fact's statements they were shown, 1 to 1,000; else 400. `{ outcome: "done" \| "waits" \| "stale" }`, `stale` when the fact is not held any more as it was shown, `waits` when replacing would take out more than 20 facts in 24 hours: it stays held, for another admin |
| `POST /teams/{team}/memory/facts/{fact}/verdict` | members `report`; admins the others too, a member 403 | `{ verdict: "report" \| "wrong" \| "keep" \| "take_back", statements }`, `statements` as above. `{ outcome: "done" \| "waits" \| "stale" }`: `waits` when the admin took out 20 facts in 24 hours, so that this one stays in use, reported, until another admin marks it |
| `POST /teams/{team}/memory/facts/{fact}/subject` | admins; a member 403 | `{ statements, from, to: { kind, id } }` and nothing else, `statements` as above: what is filed under the id `from` is about `to`, which is looked up at the host (not there 409 `Subject not found`, no answer 503 `Host unavailable`). `{ outcome: "done" \| "stale" }`; the name as written stays |
| `POST /teams/{team}/memory/facts/{fact}/deletion` | admins; a member 403 | `{ statements }`. `{ outcome: "deleted" \| "requested" \| "waits" \| "stale", until?, waits? }`: `deleted` at once when the fact was learned in the last 7 days or waits for a decision, within the 20; else `requested`, the fact out of use (with `waits: true` still in use, being beyond the 20) and answered by another admin before `until`, or, where there is no other admin, carried out then; `waits` alone: there is none and it is beyond the 20, so it is only reported |
| `POST /teams/{team}/memory/facts/{fact}/deletion/decision` | admins; a member 403 | `{ approve, statements }`. `{ outcome: "done" \| "stale" }`. Approving one's own request 403 `Another admin approves it`; an admin of less than 7 days 403 `{ error: "Team admin for less than 7 days", from }`, but whoever asked takes it back with `approve: false`. Approving what an admin of less than 7 days asked for 403 `{ error: "Asked by a team admin of less than 7 days", from }`, and what somebody asked for who is no admin any more 403 `Whoever asked is no team admin any more`; both can be declined. `from` is the later one of both days. A request somebody else made meanwhile is not answered: `stale` |
| `DELETE /teams/{team}/memory/facts/{fact}` | whoever's own agents alone saved it, an admin too; anyone else 403 `Not only your own agents saved it`, a member 403 `Marked as wrong by an admin` once it is | 204, the fact gone with every statement; it holds for the statements it was checked on: 409 `Changed meanwhile` when another was added since, or, for a member, an admin marked it as wrong |
| `GET /teams/{team}/memory/proposals` | members | the notes of the reader's own personal agents that wait for them, a list per session in the shape above, newest first: `id` the session's id, each line an `add` with the note's `id`, `about` (subjects as in a fact), `kind` and `until` besides, and `unlisted: true` when it was shared before and names somebody it is not about; `mayApply` and `personal` true |
| `POST /teams/{team}/memory/proposals/{session}/apply` | the agent's owner; anyone else 404 | as above, each line with the note's `id` too (else 400), an edit also with `until?`, the last day or `null` for none; absent, the note's own stays; `stale` the numbers whose note, by its `id`, no longer waits. An edit that names somebody its note is not about, or takes out everybody it was about: 409 `{ error: "Does not name whom the note is about", lines: [n] }`; the host does not say: 503 `Host unavailable`; either way nothing of the call counts |

Without a service the history and the facts are 404.

A session's read names its record as `recordId` when the reader may read
it, and lists `parkedHandOvers: [{ id, agentId, agentName, need, createdAt,
until }]`: its hand-overs parked with an agent of the host (`agentId` and
`agentName` that agent's), in the order they came, the need as the handing
agent wrote it, those its people may still withdraw (empty without a
coordination). `POST /teams/{team}/sessions/{session}/hand-overs/{handOver}/withdraw`,
by those who may close the session (its owners, every member when it has
none, the team's admins; else `403 Not an owner`), withdraws one of them:
`204`; one that is not a parked hand-over of that session (another
session's or team's, unknown, taken, answered, declined, given back,
withdrawn, past its wait, its handing run ended) `404 Hand-over not found`.
Like every session route it takes a person's token alone (the host's
credential `401`) and answers `404` for a non-member. Every session and run route answers 404 for the coordinator's sessions
and runs, and the sessions list leaves them out. `DELETE
/teams/{team}/profiles/{profile}` of the coordinator's profile while it is
on is 409 `The coordinator uses this profile: switch it off first`. `GET /teams/{team}/agents?include=coordinator` lists the coordinator
first, `kind: "coordinator"`; every other agent route answers 404 for it.
Usage rows carry `coordinator: true` for its calls. The webhook's events:
`coordinator.loop { teamId, at, handOvers }` and `coordinator.capped {
teamId, month }` (`YYYY-MM`), `memory.many_removed { teamId, userId, count,
at }` when an admin takes the tenth fact out within 24 hours, and with each
one after it, for a host that missed one (how often it tells people is its
own matter), and
`memory.deletion_requested { teamId, userId, alone, until, approvers: [{
userId, from, declines }] }`, `approvers` the other admins, from when each can
approve it (null: at once) and whether they can decline it already; a `loop` question is
announced as `question.created` with `kind: "loop"`.

### The host's routes for its agents

Admitted by the host's credential, the one `POST /triggers` takes
([requirement 0002](0002-hosting-and-keys.md)). They also admit the host's
agent caller, when one is configured (`HOST_AGENT_CALLER_TOKEN` or
`HOST_AGENT_CALLER_SUBJECT`): the part of the host that serves its agents'
tool calls, which may act for them on their parked hand-overs and recall
but never names, changes or removes an agent (requirement 0004, *Agents a
host names*, admits the host's credential alone) and never sends a
trigger. Anything else, a person's token included, is `401 Invalid
credential`. A space that is not a team, an unknown one, and an id that
is no agent of the host there (unknown, removed, owned, run here, or
another team's) is `404`.

| Route | What |
|----|----|
| `GET /teams/{team}/outside-agents/{agent}/hand-overs` | `{ handOvers: [delivery] }`, those waiting for it, in the order they came; a delivery is `{ id, need, inHand, references, origin, createdAt, until }`, `need` the server's `in hand` text when `inHand` |
| `POST /teams/{team}/outside-agents/{agent}/hand-overs/{handOver}/take` | `200` the delivery, the hand-over `started` by the agent; one not waiting for it (another's, taken, answered, withdrawn, past its wait, its handing run ended, unknown) `404` |
| `POST /teams/{team}/outside-agents/{agent}/hand-overs/{handOver}/decline` | `204`, back to the coordinator; one not waiting for it `404` |
| `POST /teams/{team}/outside-agents/{agent}/recall` | `{ query }` (1–2,000 characters, nothing else, else `400`): `{ entries: [{ id, text, sources, moreSources?, origin }] }`, at most 8, each text at 2,000 characters and its sources at 2,000 (the rest counted). With a memory service `{ query, about: [{ kind, id }] }`, at most 100, required, empty for nobody, each looked up at the host (not there `409` `Subject not found`, no answer `503` `Host unavailable`); an entry then has `about: [{ name, kind, id, topic? }]`, whose ids are for the host and not for its agent, and `underReview: true` when something newer contradicts it; beside `entries` come `documents: [{ name, path, where, opening, source, unsettled? }]` and, of nobody known, `unassigned`, of the same shape |

## The memory

- **One memory per space.** Nothing crosses spaces.
- **Nothing is written without a person** (but with a memory service,
  below). When a session ends (closed, or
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
- **People** read every entry of the space, whatever an agent of theirs may
  recall: the sources decide what agents are told, not what the space's
  people see. Its admins delete any entry, whoever confirmed one that one;
  a deleted entry is gone at once from every recall.
- **A memory service** may stand in place of the server's own memory, for
  every space of the installation (*With a memory service*).

### With a memory service

`MEMORY_URL` ([configuration](../configuration.md)) names it. Then:

- **Recall** asks it, at a run's start and by `recall`, as the agent and
  with the ids of the team connections the agent holds an active
  credential at and of whom it is about (*Subjects*). The agent reads facts
  (id, the names it is about, text, a note on one that something newer
  contradicts) and documents (name, path, `where`, `opening`, a note on one
  that has somebody who is not settled), enveloped and within the answer's
  budget, and is told that an opening is only a pointer and the original is
  read with its own tool for it. Documents of which nobody says whom they
  are about come in a list of their own, called *not assigned to anyone*,
  with the word that nothing from them is to be saved before that is
  settled. The step keeps the sources of everything that came back.
- **`remember { text, about, kind, until? }`** is offered to a space's
  agents, a personal one's notes under the rules below (*A personal agent's
  notes*): not to the coordinator, and to none in a space whose retention
  is 0 days. `text` 1 to 2,000 characters, `about` the at most 20
  people and companies it names or is about, by their names of at most 200
  characters, none of them settled by the name alone, and empty when there
  is none (*Subjects*), `kind` one of `practice`,
  `decision`, `fact`, `lesson`, `preference`, `until` a day. Anything else
  in the call counts for nothing.
- **Sources** are everything the session has read and recalled so far, by
  the rules below, whatever the model says. More than 100 and it is refused in plain words. The
  statement also says which of them the work **opened itself** (`opened`):
  the host's objects that a trigger or a host's answer named alone. An
  answer that names several listed them, and what was recalled was opened
  by other work. The service keeps what a deleted fact came from by them,
  while who may read the statement is decided by all its sources. Known
  limit: an answer that opens one object and names others with it (an
  issue and those it links to) counts as a list, and a list of one as
  opened. The origin
  is the session's id. A statement is `suspicious` when any run of the
  session was marked for suspected injection, or any run of a session
  whose work was handed on to it, however many hand-overs back;
  `remember` itself is not held back by that mark.
- **Known or new.** The service words a question from the space's facts,
  those the agent may not read included, so that a contradiction of one
  reaches a person; nothing of it reaches the agent, and the host's source
  check is not asked. The server puts it to the coordinator's model while the
  coordinator is on, and to the agent's own model otherwise or when that
  gives no answer: one call with no tools, at most 2,000 tokens out and 60
  seconds, reserved, metered and billed to the run, a step of it named
  `remember`. The answer goes back as the model gave it. `stale`, or an
  answer the service refuses, and the question is asked once more.
- **Not a third time.** The same call a third time in a run is an error
  answer, never a runner question ([requirement 0001](0001-runs.md)), and
  so is any once the run has used its limits or its time slice.
- **The agent hears `Noted.`** whether the statement was saved, known or
  held; when it could not be handed over, an error answer. Its id comes
  from the run and the call, so a call answered again after an
  interruption saves nothing twice. The step reads nothing: it binds
  nothing to the agent.
- **People** read every fact and document. What replaces a fact, comes from a session with a suspected
  injection or is held by the service for another reason waits for the
  space's admins.
- **Deleting.** Admins delete any fact; a member one that only their own
  agents saved.
- **No proposal is made** and the server's own tables stay empty; a
  proposal still open when the service is configured is dropped after its
  7 days. A team's
  retention does not reach what the service keeps. A team the directory no
  longer has loses its memory there before its rows here, so a failure is
  tried again by the next hourly pass, and keeps no other team waiting. A
  team this server holds no row of is not named: a host that hands the
  service documents forgets such a team there itself.
- A failure is logged as its kind alone, never what the service or the
  model said.

### Subjects

With a memory service. A name can stand for two people, an id cannot:
nothing is read or saved about somebody before it is settled who that is.

- **A subject** is `{ name, kind, id, topic?: true }`: `name` as written, 1
  to 200 characters; `kind` a word (`[a-z][a-z0-9.-]{0,63}`) this server
  neither checks nor knows; `id` opaque (`[A-Za-z0-9_-]{1,200}`). `topic`
  marks something a fact can be about beside people, a project say; nobody
  is asked about one. Names are compared by NFKC, runs of white space as
  one, trimmed, in lower case.
- **The host names them** in `_meta["fairlead/subjects"]` of its tools'
  answers and in a trigger's `subjects`: at most 500, checked as data, all
  or none. Of any other connection's answer it counts for nothing.
- **Per session** the server keeps which name was settled as which subject,
  by whom and when. A name with one subject is settled. One with none is
  asked about, and the answer holds for the session, never for another. One
  with two, or with one beside a person's *not known*, is not clear: it is
  asked about at each call, and the answer holds for that call alone.
- **The host is asked again** before every call which of the ids still
  stand for somebody there, and for whom now (`HOST_SUBJECTS_URL`,
  [configuration](../configuration.md)): two that were joined count as one,
  and a name whose subject is gone is asked about again, unless a person
  answered since.
- **The question** is the server's, of the kind `subject`; no tool raises
  or answers one. The run waits as for `ask_person`, one question after
  another when there are several names, and the same call is made again
  after the answer. `remember` about somebody a person said is not known is
  refused in plain words; `recall` goes on without them and says so. A topic
  among the names is refused too: the agent is told to leave it out.
- **`recall { query, about }`** asks the service about everybody named, by
  every id that means them and those the host counts with them (a person's
  company), 1,000 at most, and finds facts about them and about nobody.
  A run's start does so about the subjects of the triggers it takes, by
  their ids: one that is gone is left out and nobody is asked; while the
  host gives no answer the run starts without the memory.
- **`remember`** tells the service each subject with the name as written and
  every id that means it. The topics the host gave in this session whose
  name stands in the statement in whole words are added, one of a name, 20
  subjects in all.
- **Nobody unlisted.** The host is asked which names it knows of people and
  companies stand in the text (`{ teamId, agentId, text }`), each with the
  ids of all it may be; one of whom none is listed refuses the statement,
  and so does the service's `unlisted`. The agent is told that it names
  somebody `about` does not list, never whom.
- **The agent** names people as its text does and never sees an id. An id or
  an address it writes is a name like any other and settles nothing.
- **Fails closed.** While the host gives no answer, `recall` about somebody
  and any `remember` is an error answer and nobody is asked. Without
  `HOST_SUBJECTS_URL` both take an empty `about` only, and say so, and a
  run's start recalls about nobody.
- **Table.** `session_subjects`, a row per trigger, answer or person that
  settled names, the names and ids sealed with the team's key, `team_id`
  and row-level security (migration `0026-session-subjects`). Rows are only
  ever added, so two that settle at once lose nothing. A session's rows go
  with it, and all together by the team's retention once its last run and
  its last settled name are older than that: a part of them would make a
  name look clear that is not.

A question of this kind is read as any other, its `text` a plain English
sentence, with `subject: { name, tool, text, given: [{ kind, id }] }`
besides: the call's tool and its text, and what the name stands for in the
session already. In a session's history `subject` also has `answer`, the
subject or null, and the item's own `answer` is null.

| Route | Who | What |
|----|----|----|
| `POST /teams/{team}/questions/{question}/answer` | whoever may read the session; a personal agent's owner alone, else 403 | for a question of kind `subject` `{ subject: { kind, id } }`, or `{ subject: null }` for not known, nothing else; `answer` for this kind, and `subject` for another, 400. The first answer counts, a later one 409 `Closed`. The id is looked up at the host: not there 409 `Subject not found`, no answer 503 `Host unavailable`, the question still open |

### A personal agent's notes

With a memory service. A personal agent works for one person: what it
learns may be what they told it, or come from what only they can read. The
space reads its whole memory, so its owner says first what may go there.

- **Saved at once** is a note of work that drew on what is the space's
  alone: every object the session read so far is one the host says is the
  team's, and no person wrote to or answered the agent. Such work knows
  nothing the space could not. The note's origin is the session's own (the
  task, the thread), not the session, which its owner alone may read.
- **Everything else waits for the owner.** A message of a person, the one
  that started the session too; an answered question (but not one of kind
  `subject`, whose answer the agent never hears); an object of a
  person's; one the host cannot say whose it is, or did not answer for; a
  tool's answer or a trigger that named no source; a team connection's
  answer. Whatever is not known to be the space's counts as personal. An
  agent's own instructions do not count: whoever writes them there means
  them for its work, and is told so by the host. Facts it recalled are the
  space's already.
- **The agent hears `Noted.`** either way and works on. What it was judged
  by is what the session had read and been told when it made the note.
- **One list per session,** shown to the agent's owner alone once the agent
  has stopped working on it: no run of the session is working, or queued
  and able to go on. One that cannot (the agent paused, the team held, its
  model credit used up) hides nothing, or the notes would lapse before
  their owner saw them. No work hides a note for more than a day, or half
  of the retention if that is shorter, whatever keeps it: a model account without quota puts a run back in the queue
  again and again. No other member, the admins neither, sees that there is
  a list. What is not answered in 7 days (or the retention, if
  shorter) is dropped, unread and unsaved, and so are the notes of an agent
  that was removed.
- **The owner sees all that would be saved:** the text, the names it is
  about, its kind and its last day. They share each note, edit its text and
  its last day and share it, or discard it. Whom it is about was settled in
  the run (*Subjects*), asked of them when the host had not said. An edit
  takes out the names it takes out of the text, as whole words written the
  same way. It may name nobody the note is not about, by the host's word on
  the new text, nor take out everybody it was about: what was learned about
  one would then be told of anybody. Such an edit is refused, and so is any
  while the host does not answer; nothing of the call counts then. An answer names the note by its own id, not its number in
  the list, so an old list never decides a note made since.
- **A shared note is its owner's word.** Its origin is `person:<user>`, not
  what it was read in. What was personal no longer decides who recalls it,
  and neither does the agent that read it, so every agent of the space may;
  objects of the space's the work also read stay its sources, and so does
  any the host cannot say whose they are.
- **Then as any statement:** the scheduler's next pass asks the host who its
  subjects are by now (one that nobody stands for any more: the note is
  dropped) and whether it is known, through the agent's own model, charged as the session's work, and
  what contradicts a fact or comes from a suspected injection waits for the
  admins. While the service, the model or the host's source check gives no
  answer, or the model's account refuses the call, it is tried again after
  10 minutes; only a try that paid a model for no usable answer (the
  service could not read it, or it was refused, cut off, empty, none this
  server knows, or not there within 5 minutes) doubles the wait before the
  next, to 5 hours 20 minutes at most. Whose its
  sources are is never guessed. One not tried yet goes first, so
  none that never gets through holds up the others. Its owner was told that
  it is saved, so it is kept as long as the space's retention, not 7 days:
  a pause, a hold or used-up credit may last longer. Known limit: past the
  retention it is dropped, and its owner is not told. With its agent
  removed there is no model to ask, and it is dropped. A note the service finds to name somebody it is not
  about goes back to its owner, marked so, for the rest of its 7 days.
- **Table.** `memory_notes`, a row per note, its text sealed with the
  team's key, `team_id` and row-level security (migration
  `0025-memory-notes`); a row goes when it is discarded, dropped or handed
  over, with its session, and with its owner's account.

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
  asked. Without it a host source is never readable. Asked with
  `whose: true` beside them it says whose the objects a personal agent read
  are, whatever agents may read them: `{ owners: ("team" | "person" |
  null)[] }`, `person` for its owner's own, `null` when the host cannot say. There any failure leaves
  the whole question unanswered, which counts as not the team's.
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
| CO1 | A space's admins switch its coordinator on with one of the space's profiles and off; two first settings at once both succeed and make one; its profile is deleted while it is off, leaving it without one; its prompt names its team. Negative: never a personal space's coordinator; a member 403; another space's profile 400; a second coordinator in a space impossible; while off no run is offered `hand_over`; its profile's delete while it is on 409 naming the coordinator | `test/server/coordinator-api.test.ts`, `test/coordinator.test.ts` |
| HM12 | Where the host manages the `coordinator`, the host switches a space's coordinator on and off with its credential at the same path, every member reading it. Negative: a person's write (the space's admin) is 403 `Managed by the host`; the host's body checked as a person's (another space's profile, on without one, a cap of 0, another field: 400); a space the directory lacks 404; another credential, or the host's while it does not manage the `coordinator`, 401 as a person's without a sign-in; another team's admin reads nothing | `test/server/host-manages.test.ts` |
| CO2 | The coordinator's runs have only the server's own tools. Negative: no service's tool is listed or callable, the host's included; it holds no credential | `test/coordinator.test.ts` |
| CO3 | A trigger with an `origin` continues that origin's record; without one the session is the origin. Negative: an `origin` empty, over 200 characters or not printable is 400 and starts nothing; another space's origin is never continued | `test/coordinator.test.ts`, `test/server/api.test.ts` |
| CO4 | Records are sealed and written only by the coordinator; admins read all, a member those whose sessions they may read. Negative: no agent tool writes a record; a member reads no record of a session hidden from them (`personalSessions: owner` included); another space's records 404 | `test/coordinator.test.ts`, `test/server/coordinator-api.test.ts` |
| CO5 | Negative: the coordinator's sessions and runs are in no session or run route for a member or an admin (read, history, message, assign, close, stop: 404 as an unknown id) and never listed or counted | `test/server/coordinator-api.test.ts` |
| HO1 | `hand_over` parks the run and resumes it with `joined`, `started`, `answered` or `declined`. Negative: a `need` or `why` over 2,000 characters or more than 20 references is a tool error and parks nothing; a coordinator's reason that starts like a server text still comes enveloped | `test/coordinator.test.ts` |
| HO2 | `started` goes only to an agent holding the connections the references need, and carries references, not content. Negative: an agent without them is never started; no object's content appears in the trigger body | `test/coordinator.test.ts` |
| HO3 | An open item for the same references is `joined`, not started again, and the answer says so when another agent was named | `test/coordinator.test.ts` |
| HO4 | Negative: no agent has `delegate`; a session the coordinator started cannot delegate | `test/coordinator.test.ts` |
| HO5 | However the coordinator's run ends, what was delivered to it and not answered is declined and the handing runs resume; a hand-over that came meanwhile gets its next run after a failed or limited run. Negative: after a stop or a closed session nothing is left waiting; a run failing before it took any queues no run again; the host is told nothing | `test/coordinator.test.ts` |
| OA1 | An agent of the host is derived: a live directory agent of a team, without an owner, that this server does not run; named, renamed and removed by the host (requirement 0004, HN1), the coordinator's roster lists it with `host` alone while it is live. Negative: a personal agent, one run here, the coordinator and a removed one are none; another team's is unknown there (no read, roster, list, take or recall finds it) and another team's store never finds, parks, takes or unparks its hand-overs; no credential, a wrong one or a person's token 401 | `test/server/outside-agents-api.test.ts`, `test/coordinator.test.ts` |
| OA2 | `delegate` to an agent of the host parks the hand-over under it for the wait, no session started, the handing run still waiting; the record shows it parked; the coordinator's run ending declines nothing parked. Negative: a reference at a team connection, an unknown, removed or other team's agent is a tool error and parks nothing; the loop rule holds for it | `test/coordinator.test.ts` |
| OA3 | The host lists the agent's waiting hand-overs and takes one once: `started` by that agent with no session, the handing run resumed. Negative: another agent's, a taken, answered or unknown one, another team's, one past its wait: never taken | `test/server/outside-agents-api.test.ts`, `test/coordinator.test.ts` |
| OA4 | The delivered need passes the in-hand rule against that agent: passed when the check confirms every host source the handing session read, or it read none. Negative: a host source the check does not confirm (a failed check included), a trigger that named none, a team connection's step, or no source check at all: the need is withheld as `in hand`, the references kept | `test/server/outside-agents-api.test.ts`, `test/coordinator.test.ts` |
| OA5 | Declined by the agent, not taken within the wait (`COORDINATOR_PARKED_HOURS`, 72 unless set) or its agent removed (at the scheduler's next pass), the hand-over goes back to the coordinator, woken with why, and is listed no more (past its wait or removed: before any scheduler pass); one that comes back while the run that parked it is still open stays open when that run ends. Negative: never parked with that agent again (a tool error); declined twice or by another agent, nothing; at the cap declined with the cap's text; a coordinator that cannot be woken, declined with that reason; switched off, declined; a setting outside 1 to 720 whole hours stops the start | `test/coordinator.test.ts`, `test/server/outside-agents-api.test.ts`, `test/server/startup-config.test.ts` |
| OA6 | Recall as an agent of the host answers the entries whose every source it may read (host sources the check confirms for it, entries with none), with their sources and origin. Negative: an entry with a host source the check denies (a failed check included), one bound to another agent, another team's: never; an empty, long, malformed query 400; an unknown, removed or hosted agent 404 | `test/server/outside-agents-api.test.ts` |
| OA7 | Stopping the handing run, or closing its session (through the API too), withdraws what it parked: `withdrawn`, the agent of the host neither lists nor takes nor declines it, and the record shows it. Negative: nothing goes back to the coordinator; a handing run ended any other way is never listed or taken from that moment, and the scheduler's pass withdraws it, nothing back | `test/coordinator.test.ts`, `test/server/outside-agents-api.test.ts` |
| OA8 | One who may close the session (an owner, or an admin) withdraws a parked hand-over: `withdrawn`, recorded as their activity, the handing run resumed with "withdrawn: a person withdrew this hand-over; go on without it.", gone from the session's read and the host's list. Negative: a member who may not close the session 403; the host's credential or none 401; a person of another team 404; another team's session or hand-over, another session's, an unknown, taken, declined, withdrawn or past-its-wait one 404; the agent of the host never takes it; nothing back to the coordinator | `test/server/outside-agents-api.test.ts`, `test/coordinator.test.ts` |
| OA9 | A session's read lists its parked hand-overs: id, the agent of the host's id and name, the need as stored, `createdAt`, `until`. Negative: one taken or past its wait is not listed | `test/server/outside-agents-api.test.ts` |
| OA10 | The host's agent caller lists, takes and declines an agent's parked hand-overs and recalls as it, for an agent of the host as OA1 derives it. Negative: it names, changes or removes no agent, at `PUT` and `DELETE /teams/{team}/agents/{agent}` alike, and sends no trigger (`401`); `HOST_AGENT_CALLER_TOKEN` without `HOST_TOKEN` or `HOST_AGENT_CALLER_SUBJECT` without `HOST_ISSUER` stops the start, and the token is never echoed | `test/server/outside-agents-api.test.ts`, `test/server/startup-config.test.ts` |
| SQ1 | A side question to a working or warm session uses its context as the cache prefix, leaves its transcript and run unchanged, and is charged to the coordinator. Negative: a session outside its cache window is never asked, its summary read instead | `test/coordinator.test.ts` (the request's system, tools, first message and `tool_choice` compared with the session's own) |
| SQ2 | Negative: an answer drawn from a connection the receiving agent lacks, or from another agent's host tools whose sources the host's check does not confirm for the receiving agent, is passed on only as `in hand`, with no content, `answered` or `declined`, in the run that read it or a later one that sees its record, or after another agent's hand-over delivered to the same run whose session used such a source; host steps whose every source is confirmed pass, whatever their tool's name; a step that named an empty list of sources is `in hand` | `test/coordinator.test.ts`, `test/memory.test.ts` |
| LP1 | Negative: an item handed to an agent that held it within the window is declined, the handing run stopped, its owners asked (`loop`), and `coordinator.loop` sent with space, time and count only; hand-overs without references are never the same item; never delegated back to the agent that handed it over, a tool error, with references or without | `test/coordinator.test.ts`, `test/notify.test.ts` |
| LP2 | At the month's cap every hand-over is declined with the cap's text and `coordinator.capped` sent; the next month starts at 0. Negative: a cap below 1, above 10,000 or not an integer 400; a member 403 | `test/coordinator.test.ts`, `test/server/coordinator-api.test.ts` |
| LP3 | The coordinator's model calls are charged to the space's credit, marked `coordinator` in usage | `test/credit.test.ts` |
| ME1 | A session's end makes one proposal (add, change, drop, each with sources and origin); its owners apply it line by line. Negative: a non-owner 403; nothing is written before it is applied; a proposal older than 7 days is dropped and writes nothing; a change or drop of an entry changed since is skipped and named `stale`; an applied or dropped proposal keeps no lines. A host trigger contributes the sources it names (malformed ones 400), an empty list nothing (no binding), else it is bound to the agent; a delegated hand-over what its record's sessions read, an answer or decline in the coordinator's own words what its run drew on, known to hold no source nothing (no binding), a withheld one or the server's own text none; a person's message none, its entries every agent's of the space; the proposal reads the latest summaries within its budget, only those kept past the retention until it is made, an open session's too; an interrupted or failed call taken up again (a refused or cut-off answer included), 3 attempts, the last failure logged with the session's id only, an attempt that made no call (a refused credit, a hold, a summary that does not open now) not counted, a slow attempt whose claim was taken up again writing nothing, an answer with no valid line or a request the provider refused as such (a 4xx but 429) not; a paused agent's session and a personal agent's whose owner left wait until it may run, a removed agent's or one without a model is dropped at once; a team whose retention is 0 days gets none, no call made, and keeps no summary for one; the call's output limit its runs'; a summary that does not open is kept for the proposal; a proposal whose lines do not open is left out of the list; an edit of a drop is 400; a recall's sources not counted toward the cap; at most 2 calls in flight per team and 4 in all; `expiresAt` the earlier of 7 days and the retention, the purge stamped with the server's clock | `test/memory.test.ts`, `test/server/memory-api.test.ts` |
| ME2 | Negative: no tool writes the server's own memory, the coordinator's included; `remember` is offered only with a memory service, never to the coordinator or in a space that keeps no transcripts, whose call of it is unknown, and a host tool of that name is then never offered | `test/memory.test.ts`, `test/server/memory-service.test.ts` |
| ME3 | Recall at a run's start and by `recall` returns only entries whose every source the agent may still read, enveloped with their sources; a source without a check is readable only by the agent that read it. Negative: an entry whose source the agent lost is never returned, a team connection's entry not once its agent lost its credential there, nor at a connection deleted and made again under its name (bound by the connection's id), one named `host` or `trigger` too (the server's bindings are `@host` and `@trigger`); a connection's step bound whatever its answer; another space's entries never; the server's own words never match; texts and sources are cut inside the envelope; a failed source check asks nothing more in that recall, an entry that does not open is left out; a failed recall at a run's start loses no trigger, a failed `recall` is a tool error, an empty query or one over 2,000 characters too, with no step; a resumed run and a summary number their steps after the highest stored, a step whose insert failed keeping its number (a gap); for work the coordinator passes on the query is its `need` alone | `test/memory.test.ts` |
| ME4 | Everyone in the space lists every entry, the host's check not asked; admins delete any, whoever confirmed one that one; a deleted entry is never recalled again. Negative: another member's deletion 403, an outsider 404, another space's entries never | `test/server/memory-api.test.ts` |
| ME5 | With a memory service a run's start, `recall` and an agent of the host's recall are answered by it, asked as the agent with the connections it holds; facts and documents come enveloped within the budget, the step keeping every source; no proposal is made and the server's tables stay empty. Without one nothing changes. Negative: a service that fails, refuses, does not answer in time or answers something else costs a run's start its memory only, is a tool error in `recall` and 503 to the host, one line each without content | `test/server/memory-service.test.ts`, `test/server/startup-config.test.ts` |
| ME6 | A statement carries everything its session read and recalled, an earlier run's too, and the session as its origin, and says which of its sources the work opened itself; what a person told a team's agent has no source; after a suspected injection, in a session that handed its work on to this one too, it is saved as suspicious and the run goes on, while another write still asks; a call answered again after an interruption gives the same id. Negative: what was only listed or recalled was not opened; sources, an origin or a mark the model names count for nothing; no text, one too long, an unknown kind, names or a day that are none, and more than 100 sources are refused in plain words, with no step and nothing asked | `test/server/memory-service.test.ts` |
| ME7 | The question whether a statement is known, asked of the service for the space and not as the agent, goes to the coordinator's model while it is on, else or when that gives no answer to the agent's own, without tools, billed to the run; after `stale` or an answer the service refuses, once more. Negative: nothing of the question reaches the agent, which hears the same `Noted.` for saved, known and held; no answer the second time is an error answer, and so are the same call a third time and one after the run used its limits or its slice; the question is no message in the session's history | `test/server/memory-service.test.ts` |
| ME8 | Everyone in the space reads every fact and document of the service, the host's check not asked; admins read the history and decide what is held on the statements they were shown, each named by their user id. Negative: a member's decision or read of the history 403, an outsider's 404, nothing changed at the service; a malformed decision 400; a failing service 503, never a wrong list; without a service no such route | `test/server/memory-service.test.ts`, `test/server/memory-api.test.ts` |
| ME9 | A team the directory no longer has, and this server has rows of, loses its memory at the service. Negative: while that fails its rows here stay, so the next hourly pass tries again; the other gone teams are emptied all the same, and another team's memory stays | `test/server/memory-service.test.ts` |
| ME10 | A personal agent's note from work on the space's own objects alone is saved at once, its origin the session's own. Any other waits for the agent's owner, who shares, edits or discards each, in one list per session once it stopped working or cannot go on, seeing its names and last day with it; a shared one is saved with `person:<user>` as its origin, free of what was a person's and of every binding, still under the space's own sources and those nobody can say, under the same id when it is tried again, the model account's refusal included, and after a hold of more than 7 days; an edit says the last day too, and a new day alone changes no name. Negative: a name edited out of the text is not saved, nor kept for a word only spelled like it; no work hides a note for more than a day, or half of a shorter retention; five that get no answer hold up no sixth, and one that never gets a usable one is asked about ever more rarely, while a failure nobody paid for costs 10 minutes however long the note has waited; an answer to an old list decides no note made since; after a person's message or answer, an object of a person's or of nobody known, a tool's answer or a trigger that named none, a team connection's answer or a failed check nothing reaches the service before the owner decides, and the agent hears the same `Noted.`; another member, an admin and another space see none of it and get 404; nothing listed or decided after 7 days; without the host's word on whose the sources are a shared note is not saved; one that does not open holds none behind it back; a removed agent's shared note goes with it, and an account's deletion takes its agents' notes | `test/server/memory-service.test.ts` |
| ME11 | A person deletes at once a fact that only their own personal agents saved, and reads which those are. Negative: one another agent added to, another member's and an unknown one are not deleted this way (403), by an admin neither, and one another agent added to while it was deleted stays (409); one an admin marked as wrong a member does not delete (403), or it could be saved anew, nor one marked while it was deleted (409) | `test/server/memory-service.test.ts` |
| ME12 | Every member says that a fact is wrong; admins mark it as wrong, keep it or take it back, each on the statements they were shown. Negative: a member's mark 403, an outsider 404, a malformed call 400, nothing asked of the service; no agent has a tool for any of it (ME2) | `test/server/memory-service.test.ts` |
| ME13 | The admin who takes the tenth fact out within 24 hours, marked, deleted or replaced, is announced (`memory.many_removed`) with ids and the number alone, and again with each one after. Negative: not before, not for a report or what waits for another admin | `test/server/memory-service.test.ts` |
| ME14 | An admin's request to delete a fact is announced (`memory.deletion_requested`), once however often it is sent, and another admin answers it; until then only admins read the fact. Negative: a member's request or answer 403; nobody approves their own; an admin of less than 7 days, a promoted member too, neither approves nor declines but takes their own request back; what such an admin asks for, or somebody who is none any more, nobody approves, whether there was one admin before or several and within the 20 or beyond, but it is declined at once; an answer counts only for the request it was checked for; a member's list leaves the fact out, one of their own agents' too | `test/server/memory-service.test.ts` |
| ME15 | Where nobody else stands as an admin in the space the service is told so, and the hourly pass has it delete what is due, saying who the only admin is by then. Negative: once there is another, or somebody else is the only one, nothing is carried out without a yes; a service that cannot be reached is asked once, costs one line and holds up no run; a team it refuses, or fails for, holds up no other team; it is asked again with the next pass | `test/server/memory-service.test.ts` |
| SU1 | A list of subjects is read as data, a name as written, a repeated one once. Negative: an entry that is none (another field, a kind or an id of other characters, a name empty or over 200, `topic: false`) makes the whole list none, and so do more than 500 | `test/subjects.test.ts` |
| SU2 | Names compare by NFKC, white space and case alone. Negative: two that only look or sound alike never do | `test/subjects.test.ts` |
| SU3 | A name with one subject is settled as the one that stands for it now, two joined at the host counting as one; what a person said after the old one was gone counts. Negative: none, two, one beside *not known* and one of two the other of which is gone are not | `test/subjects.test.ts` |
| SU4 | The host is asked in calls of at most 100 under one deadline, and for the names in a text. Negative: a failure, another shape, another number of answers, another kind or none within the time settles nothing at all | `test/subjects.test.ts` |
| SU5 | A name the host gave with one id, in a trigger or a tool's answer, is saved about without asking anybody; the names are sealed. Negative: another connection's subjects, or a list with one entry that is none, count for nothing; a trigger's malformed `subjects`, or any beside a person's first message, 400; no id is ever sent to a model, no name logged | `test/server/subjects.test.ts` |
| SU6 | A name that is not settled is a question of the kind `subject`, one after another, the run waiting; answered, the same call is made again. An answer holds for the session where the name stood for none. Negative: never for another session, nor beyond its call where it stood for two; *not known* is refused, and is not clear beside a subject named later; one gone at the host since is asked about again; an id or address the model writes settles nothing; nobody is asked about a topic | `test/server/subjects.test.ts` |
| SU7 | Whoever may read the session is shown the question and answers it, the first answer counting; the history shows it, until it is purged. Negative: an outsider 404; a personal agent's by anyone but its owner 404 or 403, and never listed to them; a malformed answer, a text, or a subject for another kind 400; one not at the host for this team 409; a host that does not answer 503, the question still open | `test/server/subjects.test.ts` |
| SU8 | Without the host's word what is about nobody is saved. Negative: while the host does not answer, or without its address, nothing about anybody is, and nobody is asked | `test/server/subjects.test.ts`, `test/server/startup-config.test.ts` |
| SU9 | Two that settle names at once lose none. Negative: another team reads and writes none of them, through the store or the table | `test/server/subjects.test.ts` |
| SU10 | The settled names go with the team's retention. Negative: never a part of a session's, nor while its run is open | `test/server/subjects.test.ts` |
| SU11 | `recall` asks for whom it is about by every id that means them and those that count with them; a name that is not settled is asked about and the same call made again; one that is not known is left out, and the agent told. Negative: without `about`, or with one that is no list of names, nothing is looked up, nor while the host does not answer; without its word only about nobody | `test/server/subjects.test.ts` |
| SU12 | A run's start recalls about the subjects of the triggers it takes, by id, asking nobody. Negative: not about one that is gone, nor what an earlier trigger named; not at all while the host does not answer, the trigger kept | `test/server/subjects.test.ts` |
| SU13 | The agent reads whom each fact is about by the names as written, a note on a document that has somebody who is not settled, and the documents of nobody known in a list of their own, from which nothing is to be saved. Negative: no id of a subject | `test/server/subjects.test.ts` |
| SU14 | The service is told each subject as written, once, with every id that means it; the session's topics that stand in the statement are added. Negative: not one that is only part of a word, one of two of a name, or one that is gone | `test/server/subjects.test.ts` |
| SU15 | Negative: a statement that names somebody `about` does not list, by the host's word or the service's, is refused, the agent hearing no name; so is one the host does not check, and one without a list of names | `test/server/subjects.test.ts` |
| SU16 | Whom a personal agent's note is about is settled in the run, by its owner, read by them, and looked up again when it is handed over; one the service finds to name somebody else waits for them again and says so. Negative: held back while the host does not answer, dropped when nobody stands for one any more; an edit that names somebody the note is not about, or takes out everybody it was about, 409, and 503 while the host does not answer, nothing of the call counting | `test/server/subjects.test.ts` |
| SU17 | An agent of the host recalls about whom the host names; documents of nobody known come apart. Negative: without `about`, or with one that is none, 400; one that is not there 409; a host that does not answer 503; nothing recalled | `test/server/subjects.test.ts` |
| SU18 | People read whom each fact is about, and the facts about some alone; an admin files a fact under another subject the host has. Negative: a member 403, an outsider 404, a malformed call 400, one that is not there 409, no answer 503, a fact not filed like that any more `stale`; a word for an event this server does not know hides no history | `test/server/subjects.test.ts` |
