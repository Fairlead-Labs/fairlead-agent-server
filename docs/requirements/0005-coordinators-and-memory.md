# Requirement 0005: Coordinators and a space's memory

- Status: **partly built.** Built: the coordinator's setting, records per
  origin, `hand_over` with its four outcomes, the loop window, the run cap
  and the coordinator's credit (CO1–CO5, HO1–HO5, LP1–LP3), side
  questions and summaries read (SQ1–SQ2), agents of the host (OA1–OA10),
  summaries and progress
  ([requirement 0001](0001-runs.md)), the memory a service keeps (ME1,
  ME2, ME5–ME15, ME18–ME20), the model that answers its questions (ME16, ME17)
  and whom it is about (SU1–SU19). Not built: waking the coordinator at a
  session's end and for a daily review, closing and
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
  agents; the memory service answers what that agent may read, as for any
  agent (no session of it runs here, so nothing is bound to it).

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
  (`_meta["fairlead/sources"]`, see *How the memory is built*), a recall its entries'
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
  binding when nothing is known), so what the handing session saves counts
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

The memory's routes answer from the service (ME8), one that gives no answer
to use with `503 Memory unavailable`; without a service each is `404` (ME1):

| Route | Who | What |
|----|----|----|
| `GET /teams/{team}/memory` | members | `{ service: true, facts, documents, mayDecide, mayDelete, approvesFrom? }`, all the space has, for a member without the facts an admin asked to delete. With `?about=` and up to 100 subjects' ids, comma-separated, only the facts with a statement about one of them, topics included, and no `documents`; anything else there 400. A fact is `{ id, kind, state: "current" \| "held" \| "replaced" \| "rejected" \| "wrong", until, reason: "replaces" \| "injection" \| "payment" \| "access" \| "deleted" \| "decided" \| null, replaces, replacedBy, earlier?: { id, text } \| null, decision, decidedBy, wrongBy, unconfirmed?, confirmed?: { by, at } \| null, reported: { by, at } \| null, deletion: { by, at, until, alone, from? } \| null, createdAt, endedAt, statements: [{ id, text, about: [{ name, kind, id, topic? }], unassigned?, names?, sources, gone?, read?: { quote, day: { date, from: "signature" \| "text" \| "name" } \| null, changed? }, origin, agent, learnedAt }] }`, a document `{ collection, source, name, path, where, version, passages, indexedAt }`. A statement saved before its subjects had ids is about nobody known, `unassigned: true` with an empty `about` and in `names` what it was saved under: no recall finds it, and its fact is reported, decided on and deleted like any other, but not filed under anybody (`stale`). A held fact with the reason `replaces` and `replaces` null contradicts something no longer current: it can be added or rejected only. `decision: "newer"` with `decidedBy` null: no person's, the fact stands in a newer document than the one it replaced. `earlier`: the fact it replaced, null when the service has none to show and, for a member, when that fact is not in this answer, as when somebody asked to delete it. `unconfirmed: true`: a model read it from a document and nobody has confirmed it; `confirmed`: whose word took that mark off. `read` is there on a statement a model read: the passage it stands in, the day that is of with what says so, and `changed: true` once the document no longer says it like that. `reported`: a person said that it is wrong and no admin has decided. `deletion`: an admin asked to delete it; its `from`, for the reader: the day they can approve it from, once both they and whoever asked have been an admin for 7 days, null when whoever asked is none any more, absent when they can now. `mayDecide` is true for admins; `mayDelete` names the facts only the reader's own agents saved, theirs to delete at once; `approvesFrom` is there for an admin of less than 7 days: when they may first answer another one's request to delete |
| `GET /teams/{team}/memory/history?before={seq}` | admins; a member 403 `Team admin required` | `{ events: [{ seq, at, action, agent, person, fact, other, kind, reason, sources, origin, subject? }] }`, newest first and without any text, `action` the service's word for what happened (`saved`, `held`, `wrong`, `confirmed`, `ended`, `newer` …), `subject`, null unless a statement was moved, `{ from, to }` by ids alone; `before` the last `seq` of the page before, not a positive whole number 400 |
| `POST /teams/{team}/memory/facts/{fact}/decision` | admins; a member 403 | `{ decision: "replace" \| "add" \| "reject", replaces, statements }`, all three given and nothing else: `replaces` the old fact the person was shown or null (never with `replace`), `statements` the ids of the held fact's statements they were shown, 1 to 1,000; else 400. `{ outcome: "done" \| "waits" \| "stale" }`, `stale` when the fact is not held any more as it was shown, `waits` when replacing would take out more than 20 facts in 24 hours: it stays held, for another admin |
| `POST /teams/{team}/memory/facts/{fact}/verdict` | members `report` and `confirm`; admins the others too, a member 403 | `{ verdict: "report" \| "confirm" \| "wrong" \| "keep" \| "take_back", statements, restore? }`, `statements` as above. `confirm` takes the mark off a fact nobody has confirmed. `restore`, with `wrong` alone, the id of the fact it replaced as the person was shown it (`earlier`): that one counts again. `{ outcome: "done" \| "waits" \| "stale" }`: `waits` when the admin took out 20 facts in 24 hours, so that this one stays in use, reported, until another admin marks it, and with `restore` nothing is brought back; `stale` with `restore` also when another fact or none would come back by now, and then this one is not marked as wrong either |
| `POST /teams/{team}/memory/facts/{fact}/subject` | admins; a member 403 | `{ statements, from, to: { kind, id } }` and nothing else, `statements` as above: what is filed under the id `from` is about `to`. Both are looked up at the host, for no agent (either not there 409 `Subject not found`, no answer 503 `Host unavailable`), and what is moved is filed under any id that means the same as `from`, so one that was joined is not moved by half. `{ outcome: "done" \| "stale" }`, `stale` and nothing changed also when the fact's statements would then be about different subjects; the name as written stays |
| `POST /teams/{team}/memory/facts/{fact}/deletion` | admins; a member 403 | `{ statements }`. `{ outcome: "deleted" \| "requested" \| "waits" \| "stale", until?, waits? }`: `deleted` at once when the fact was learned in the last 7 days or waits for a decision, within the 20; else `requested`, the fact out of use (with `waits: true` still in use, being beyond the 20) and answered by another admin before `until`, or, where there is no other admin, carried out then; `waits` alone: there is none and it is beyond the 20, so it is only reported |
| `POST /teams/{team}/memory/facts/{fact}/deletion/decision` | admins; a member 403 | `{ approve, statements }`. `{ outcome: "done" \| "stale" }`. Approving one's own request 403 `Another admin approves it`; an admin of less than 7 days 403 `{ error: "Team admin for less than 7 days", from }`, but whoever asked takes it back with `approve: false`. Approving what an admin of less than 7 days asked for 403 `{ error: "Asked by a team admin of less than 7 days", from }`, and what somebody asked for who is no admin any more 403 `Whoever asked is no team admin any more`; both can be declined. `from` is the later one of both days. A request somebody else made meanwhile is not answered: `stale` |
| `DELETE /teams/{team}/memory/facts/{fact}` | whoever's own agents alone saved it, an admin too; anyone else 403 `Not only your own agents saved it`, a member 403 `Marked as wrong by an admin` once it is | 204, the fact gone with every statement; it holds for the statements it was checked on: 409 `Changed meanwhile` when another was added since, or, for a member, an admin marked it as wrong |
| `GET /teams/{team}/memory/proposals` | members | the notes of the reader's own personal agents that wait for them, a list per session, newest first: `{ proposals: [{ id, sessionId, agentId, origin, ownerUserIds, lines: [{ id, n, op: "add", text, about, kind, until, sources, origin, unlisted? }], createdAt, expiresAt, mayApply: true, personal: true }] }`, `id` the session's id, a line's the note's, `about` subjects as in a fact, `unlisted: true` when it was shared before and names somebody it is not about; `expiresAt` the earlier of 7 days after `createdAt` and the team's retention |
| `POST /teams/{team}/memory/proposals/{session}/apply` | the agent's owner; anyone else 404 | `{ lines: [{ n, id, action: "save" \| "discard" \| "edit", text?, until? }] }`, else 400; an edit's `until` the last day or `null` for none, absent the note's own stays. `{ applied: true, stale: [n] }`, `stale` the numbers whose note, by its `id`, no longer waits. An edit that names somebody its note is not about, or takes out everybody it was about: 409 `{ error: "Does not name whom the note is about", lines: [n] }`; one that speaks of somebody by a pronoun where its note is about nobody: 409 `{ error: "Speaks of somebody without a name", lines: [n] }`; the host does not say: 503 `Host unavailable`; either way nothing of the call counts |
| `GET /teams/{team}/memory/model` | members; the host | `{ profileId, agentId }`: the model profile that answers the memory's questions, null for none, and the id its use is charged to, null until the host first chose (*The memory's model*) |
| `PUT /teams/{team}/memory/model` | the host's credential alone, else 401 `Invalid credential` | `{ profileId }` and nothing else, null for none; else 400. The same answer as the read. A profile that is not the organization's 400 `Unknown profile`. Its model must allow 16,000 output tokens: a provider refuses each question to one that allows fewer, 422 below |
| `POST /teams/{team}/memory/answers` | the host's credential alone, else 401 `Invalid credential` | `{ system, text }` and nothing else, each 1 to 50,000 characters, else 400. `{ answer }`, or why there is none: 409 `Team on hold` and 409 `No credit`, no call made; 409 `No model` when none is chosen or usable now, or the provider refused the profile's key, account or model (401, 402, 403, 404); 422 `No answer` when the model refused, was cut off or gave nothing to use, or the provider refused the request itself (any other 4xx but 429); 503 `Model unavailable` when the call failed, took longer than 5 minutes, or this server failed on the way: to be asked again later |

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
on is 409 `The coordinator uses this profile: switch it off first`, and of
the memory's 409 `The memory uses this profile: choose another one first`.
`GET /teams/{team}/agents?include=coordinator` lists the coordinator
first, `kind: "coordinator"`; every other agent route answers 404 for it.
Usage rows carry `coordinator: true` for its calls, `memory: true` for those
of the memory's model. The webhook's events:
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
| `POST /teams/{team}/outside-agents/{agent}/recall` | `{ query, about: [{ kind, id }] }`, nothing else, else `400`: `query` 1–2,000 characters, `about` at most 100, required, empty for nobody, each looked up at the host (not there `409` `Subject not found`, no answer `503` `Host unavailable`). `{ entries: [{ id, text, about: [{ name, kind, id, topic? }], sources, moreSources?, documents?, origin, underReview?, unconfirmed?, note? }], documents, unassigned }`: each text at 2,000 characters and its sources at 2,000 (the rest counted), in an entry's `documents` those of them that the work behind it opened and the memory points to (`{ name, path, where, source }`), the ids in `about` for the host and not for its agent, `underReview: true` when something newer contradicts it, `unconfirmed: true` when a model read it from a document and nobody has confirmed it, which `note` tells the agent; a document is `{ name, path, where, opening, source, unsettled? }`, those of nobody known in `unassigned`. Without a memory service `404` |

## The memory

- **One memory per space, kept by a memory service** that `MEMORY_URL`
  ([configuration](../configuration.md)) names, for every space of the
  installation. Nothing crosses spaces.
- **Without one there is no memory:** agents have neither `recall` nor
  `remember`, a run starts with nothing recalled, and no route of the
  memory exists. What earlier versions kept in this server's tables is
  read by nobody (*How the memory is built*).
- **Recall** asks it, at a run's start and by `recall`, as the agent and
  with the ids of the team connections the agent holds an active
  credential at and of whom it is about (*Subjects*). The agent reads facts
  (id, the names it is about, text, the name, path and `where` of the
  documents it comes from, a note on one that something newer
  contradicts, and on one that a model read from a document and nobody has
  confirmed, to open the document before relying on it) and documents
  (name, path, `where`, `opening`, a note on one
  that has somebody who is not settled), enveloped and within the answer's
  budget, and is told that an opening is only a pointer and the original is
  read with its own tool for it, as is what a fact comes from. Documents of which nobody says whom they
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
- **Not a third time.** The same call a third time in a run, those not run
  since another call of the turn waited left out (by the server's own mark,
  never a service's words), is an error
  answer, never a runner question ([requirement 0001](0001-runs.md)), and
  so is any once the run has used its limits or its time slice.
- **The agent hears `Noted.`** whether the statement was saved, known or
  held; when it could not be handed over, an error answer. Its id comes
  from the run and the call, so a call answered again after an
  interruption saves nothing twice. The step reads nothing: it binds
  nothing to the agent.
- **People** read every fact and document. What replaces a fact, comes
  from a session with a suspected injection or is held by the service for
  another reason waits for the space's admins. Between two facts that a
  model read from documents and nobody has confirmed, the service lets the
  newer document's replace the other by itself; an admin who marks it as
  wrong can have the other back. Once it is deleted, the other counts again
  at once.
- **The memory's model.** The memory service calls no model: the host puts
  its questions to one of the organization's, which it chooses per space.
  Each is one call without tools, in no session, at most 16,000 tokens out
  and 5 minutes, and finished even if the host has gone away meanwhile. It
  is charged to a row of `agents` of the kind `memory` and to no user, from
  the space's credit where the model is the installation's, and no agent's
  cap counts it. The row is made by the host's first choice and stays. It
  is no agent: in no list, every agent route 404, no session, trigger,
  credential or cap, not one of the host's agents, and the host neither
  names nor removes it (`409 Agent is the memory`). Nothing of a question
  or an answer is kept or logged.
- **Deleting.** Admins delete any fact; a member one that only their own
  agents saved.
- **Kept by the service.** A team's
  retention does not reach what the service keeps. A team the directory no
  longer has loses its memory there before its rows here, so a failure is
  tried again by the next hourly pass, and keeps no other team waiting. A
  team this server holds no row of is not named: a host that hands the
  service documents forgets such a team there itself.
- A failure is logged as its kind alone, never what the service or the
  model said.

### Subjects

A name can stand for two people, an id cannot:
nothing is read or saved about somebody before it is settled who that is.

- **A subject** is `{ name, kind, id, topic?: true }`: `name` as written, 1
  to 200 characters, without what cannot be seen in it (a soft hyphen, a
  character without width, a filler, an empty braille pattern) and with
  line breaks, control characters and
  runs of white space as one space; `kind` a word (`[a-z][a-z0-9.-]{0,63}`) this server
  neither checks nor knows; `id` opaque (`[A-Za-z0-9_-]{1,200}`). `topic`
  marks something a fact can be about beside people, a project say; nobody
  is asked about one. Names are compared after that by their words alone, by
  NFKC and in lower case, as they are found in a text: "Mr. Weber" and
  "Mr Weber" are one name, and where it is two people's a person is asked.
  "Weber, Ada", with one comma, is the name "Ada Weber".
  In a text a comma turns nothing round. **An id is unique in a team, whatever its kind:** a person
  and a company never share one, since a name in a text and a recall go by
  ids alone.
- **The host names them** in `_meta["fairlead/subjects"]` of its tools'
  answers and in a trigger's `subjects`: at most 5,000, checked as data, all
  or none. Of any other connection's answer it counts for nothing. A host
  leaves out a name in which nothing is seen, one that is empty without
  `[\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}\s\u2800]`: it is no name,
  so one of these makes the whole list none, and a trigger's a `400`
  however often it is sent.
- **It says too whom it cannot tell.** An entry `{ name, unclear }` is a
  name that stands there for somebody of whom the host cannot say who it
  is; `unclear` is opaque (as an `id`) and the same for the same one. For a
  name in a free text the entry may carry `among`: the ids, 1 to 100, of all
  it may be there, however it is written, one alone too, since the session
  may have learned from a person that the name is another's. `unclear` is
  then of these and of the record the text belongs to. All texts of a record
  that never changes, a mail say, are one, so one answer is about them all;
  of one that can change, a task or a comment, each text has its own. Two
  mails with one subject line are two. One name may have several entries,
  subjects and unclear ones. The word
  `unknown` in place of the list says that the host cannot say whom the
  answer or trigger names: that is somebody unclear, another each time, of
  any name of the session, and since such a text need not hold the name at
  all no answer is ever about it: from then on every name of the session is
  asked about at each call. So is a tool's list that is none; a trigger's is
  `400`. An empty list says that it names nobody; without the field nobody
  said whom it names (below).
- **Per session** the server keeps which name was settled as which subject,
  by whom and when. A name with one subject is settled. One with none is
  asked about. One with two, or with one beside a person's *not known*, is
  not clear: it is asked about at each call. Nothing settled counts in
  another session.
- **An answer settles a name only with a text it covers**: an unclear entry
  (below) that the agent had read. Any other, *not known* too, holds for its
  call alone, also where the name stood for nobody: of a text in which the
  host says nothing about a name this server does not know that it stands
  there, so the next statement may be about somebody else. Such an answer is
  kept all the same, but only as one more whom the name may be: `given`
  shows it, beside the host's word on another the name stands for two, a
  later answer covers no text that may name them, and a statement that has
  the name without listing it is refused.
- **Somebody unclear** makes a name not clear, whether it was settled
  before or is after: it is asked about, `given` showing the subject it
  stands for. Where the agent had read of one unclear one of the name, and
  the name stood for nobody before, the answer is about that one, which
  never asks again; one that comes later does. Of several, or where the
  agent had read of an unclear one of any other name as well, unless both
  entries have an `among` and share no id, or where the name, one that holds it or that it holds, a single word too, or one of the
  entry's `among` was settled as somebody whom the agent had read of, or the
  one answered was known by another name before, may be meant by another
  unclear entry that was read, or is not in the entry's `among`, each time
  by any id that means them now, the answer may be about another text. It covers none of them then, and each of
  the next calls is asked about too. But every entry of
  the name that can only mean the one a person answers, by an `among` in
  which every id means them, the answer is about, whether the name stood for
  them before or not, as if the host had given it with their id there: four
  comments with one name that one alone can bear are one question. Not where
  somebody else is answered, or *not known*, nor where another entry the
  agent had read has the name, a longer or a shorter one, a single word too, or one with the
  same last word ("Mrs Weber", "A. Weber"),
  without an `among`. One of the name whose `among` holds others too, or of
  any name whose `among` holds them and others, is asked about all the same.
  Any other name without an `among`, the mailbox or a comment's author,
  changes nothing. Another
  answered than the one the name stands for, or
  *not known*: two. One with `among` counts only where the name does not
  stand for every one of these alone, by any id that means them: where it
  stands for nobody yet, or for another, it is asked about. One seen again
  with other ids, since the host knows more by now, is looked at anew,
  unless an answer was about it.
- **A longer name holds the shorter.** A name of two words or more that is
  unclear is so in every longer name of a person or company that holds it in
  whole words: "Ada Weber" in "Dr. Ada Weber" and "Ada Weber (Sales)"; and a
  longer one that is unclear makes the shorter so, since the agent may
  leave a title out. A
  single word says nothing of a longer name, nor that of it: a company
  "Weber" does not make "Ada Weber" unclear.
- **However a text writes it.** An unclear entry whose `among` holds the one
  a name stands for, by any id that means them, counts for that name
  whatever its own is: "Mrs Weber", "A. Weber" or a file named
  "Letter_Weber_Ada.pdf" may be the "Ada Weber" of the session, or another.
  Where `among` says only that one, nothing is unclear; where it does not
  say them, the entry is of others. For a name that stands for nobody yet
  the entry counts once it does.
- **Only what the agent had read settles a name for its call.** Whom the
  host names after the model step that wrote the call, in the answer to
  another call of that step or in a trigger that comes while it works or
  waits, the agent cannot have meant: for that call they are somebody
  unclear, unless they are the one the name stands for already. So is one
  unclear the agent had not read of, and the answer covers it only until it
  has. What was
  known at the step is kept with it in the run's transcript, so a restart
  changes nothing. Names are stored in one transaction with the transcript
  that holds what brought them: where the server stops before that, the
  answer was never read and settles nothing. A trigger's names are kept again when a run takes it,
  and settle from then on; those of one that only makes a waiting run due
  are never read and settle nothing. Nor does a name that stands only
  beyond the 20,000 characters the agent is shown of an answer or a
  trigger; an unclear one is unread only where it does stand there, since
  the text may write it otherwise. An answer that covers only what was
  unread settles nothing.
- **Names that come without the host's word.** The people and companies of
  a fact that a recall shows are kept for the session, but settle no name,
  as an answer without a text does: the fact says whom it is about, not whom
  the next text means. Of a document the agent is shown its name and opening, or beside a
  fact its name and path, not whom these name, and so it is with what a person writes (a message, an
  answer), what the coordinator does (work it passes on, its answer to a
  hand-over) and the host's own words in an error, of a task that failed,
  or in an answer or a trigger without the field. The host is asked who the
  names in such a text may be, by the call for a text below with `read:
  true`: with it the host names every word that may be somebody, short names
  and names beside a longer one of the same person too, since nobody is
  asked about one it leaves out; without it, whom the statement names. A
  host that takes no notice of the field answers both alike. One that may
  be somebody else than the one it stands for counts as somebody unclear,
  `among` the ids the host gave, the same one for the same ids in the same
  text of the same message, of the same call of a tool or of the same
  document, alone; each document of a recall is a text of its own. What a person answered for one text says nothing of the next,
  though its words be the same: in a chat in which two people of one name are
  known, a person is asked again after each new message that names them, when
  something is to be saved. While the host does not answer the text counts
  as `unknown`, each one anew; it is waited for once, not again for every
  text a run takes. The coordinator's words are not sent where their
  sources hold anything but the host's objects, or are not known: a team
  connection's may be among them. They count as `unknown` then. What a team
  connection answers, and its errors, are never sent and count for nothing;
  the server's own word on a hand-over names nobody. No more of an error is
  sent than the agent is shown. What a fact left out for length is about is not
  kept, since it is not read. A trigger's instruction is asked about with
  its body, and its `subjects` are for both.
- **The host is asked again** before every call which of the ids still
  stand for somebody there, and for whom now (`HOST_SUBJECTS_URL`,
  [configuration](../configuration.md)): two that were joined count as one,
  and a name one of whose subjects is gone is asked about at each call from
  then on, since a statement may come from a text about that one. An answer about another id than the one asked for in its
  place is none. It is told the agent that asks. Where none does, a person
  moving a fact, and where a person answers a question or edits a note of
  an agent that was removed, `agentId` is absent and the host answers for
  the team.
- **The question** is the server's, of the kind `subject`; no tool raises
  or answers one. The run waits as for `ask_person`, one question after
  another when there are several names, and the same call is made again
  after the answer. `remember` about somebody a person said is not known is
  refused in plain words; `recall` goes on without them and says so. A topic
  among the names is refused too: the agent is told to leave it out. So are
  two names that differ only in which stands first, with a comma, or in
  punctuation, unless
  each was settled as the same one, and a statement that has a name the
  other way than its list, where the host finds another by it. A
  stored answer that is neither a subject nor *not known* is none: the name
  is asked about again.
- **`recall { query, about }`** asks the service about everybody named, by
  every id that means them and those the host counts with them (a person's
  company), 1,000 at most, and finds facts about them and about nobody.
  A run's start does so about the names of the triggers it takes that stand
  for exactly one subject in the whole session, with nobody unclear beside:
  any other is left out and nobody is asked; while the host gives no answer
  the run starts without the memory.
- **A fact about another of a name is not shown.** A person or company of a
  found fact whom the recall did not ask for, by an id that means them (one
  that only counts with them is none), may have a name that stands for
  somebody else in the session, for somebody unclear, or for one a person
  said is not known, or may be one of those a text names in another way.
  The fact is left out then, at a run's start too, and
  so is a second one of a name that nothing but a fact before it brought.
  While the host does not say who is who, two ids are two, and what a
  person answered covers no text. The answer says
  how many facts were left out for that, without a name, and none of their
  sources counts as read.
- **`remember`** tells the service each subject with the name as written and
  every id that means it. The topics the host gave in this session whose
  name stands in the statement in whole words are added, one of a name, 20
  subjects in all.
- **Nobody unlisted.** A person or company of the session, clear or not,
  whose name stands in the statement (one of a single word as written) and
  is not listed refuses it, with an empty `about` and without `HOST_SUBJECTS_URL` too; not one
  that is only part of a longer listed name, nor another name of one who is
  listed. One with an empty `about` that speaks of somebody by a pronoun
  ("She pays cash only", "Sie zahlt nur noch bar"; the personal and
  possessive ones of the third person in English and German, as whole words
  whatever their case) is refused too, since it would be told as anybody's,
  and so is such an edit of a personal agent's note about nobody. The agent
  hears which word it was, and names whom it means, or writes out the
  thing or says it without the word; no person is asked. The owner of a note
  gets a `409` with words of its own. Not seen are a role ("the customer"),
  another language, "it", "sein", which is a verb too, and "whose", "dessen",
  "deren" and "denen", which mostly go with a word before them. The host is asked which names it knows stand in the text
  (`{ teamId, agentId, text }`, without `read`, as for an edit of a note), each with the ids of all it may be, every
  id that means one of them among these: one that has none of a listed
  person or company refuses the statement, unless it has only topics of
  the session, and so does the service's `unlisted`. The agent is told that
  it names somebody `about` does not list, never whom; where names are one
  word, which words of its own text they were, all of them, since they may be
  no names there, spelled as the name where they stand there so: it lists
  them, or writes them in small letters or says it another way. Where names
  of several words are left out as well, it hears that too.
- **One name, two of the session.** Where the ids of one name in the
  statement hold more than one person or company of the session, though the
  session knows each by another spelling, the listed name is asked about at
  each call, `given` showing them. Not where each of them is listed. So is a
  listed name that the host knows only as somebody else's, a person having
  said whose it is, unless they said it for this very call.
- **The agent** names people as its text does and never sees an id. An id or
  an address it writes is a name like any other and settles nothing.
- **Fails closed.** While the host gives no answer, `recall` about somebody
  and any `remember` is an error answer and nobody is asked. Without
  `HOST_SUBJECTS_URL` both take an empty `about` only, and say so, and a
  run's start recalls about nobody.
- **Table.** `session_subjects`, a row per trigger, answer or person that
  settled names, the names and ids sealed with the team's key, `team_id`
  and row-level security (migration `0026-session-subjects`). A session
  that was open before the table was there has a row with the word
  `unknown`: nobody says whom its answers named, so each of its names is
  asked about at each call. Rows are only
  ever added, so two that settle at once lose nothing. A session's rows go
  with it, and all together by the team's retention once its last run and
  its last settled name are older than that: a part of them would make a
  name look clear that is not.

A question of this kind is read as any other, its `text` a plain English
sentence, with `subject: { name, tool, text, given: [{ kind, id }] }`
besides: the call's tool and its text, and what the name stands for in the
session already. In a session's history `subject` also has `answer`, the
subject or null and absent where what is stored is neither, and the item's
own `answer` is null.

| Route | Who | What |
|----|----|----|
| `POST /teams/{team}/questions/{question}/answer` | whoever may read the session; a personal agent's owner alone, else 403 | for a question of kind `subject` `{ subject: { kind, id } }`, or `{ subject: null }` for not known, nothing else; `answer` for this kind, and `subject` for another, 400. The first answer counts, a later one 409 `Closed`. The id is looked up at the host: not there 409 `Subject not found`, no answer 503 `Host unavailable`, the question still open |

### A personal agent's notes

A personal agent works for one person: what it learns may be what they
told it, or come from what only they can read. The space reads its whole memory, so its owner says first what may go there.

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
  the run (*Subjects*), asked of them when the host had not said. A note
  that names people by name alone, as an earlier version kept them, is not
  shown and cannot be shared, and one that was shared is dropped. An edit
  takes out the names it takes out of the text, as whole words written the
  same way. It may name nobody the note is not about, by the host's word on
  the new text or by a name of its session that stands in it, clear or not,
  nor take out everybody it was about: what was learned about
  one would then be told of anybody. Nor may one of a note about nobody
  speak of somebody by a pronoun. Such an edit is refused, and so is any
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

- **Tables.** `steps.sources` keeps each tool step's sources. Steps
  stored before migration `0015-memory`: a tool step named
  `<connection>__…` (the longest connection name of its team that fits) is
  bound to its run's agent at that connection, by its id; every other
  step's sources stay unknown. `memory_entries` and `memory_proposals`
  hold what earlier versions kept, sealed and with row-level security:
  nothing reads or adds to them. They go with their team, a proposal's
  lines at the team's retention, and a deleted account's id is taken out
  of a proposal's owners. Migration `0028-memory-model` admits the kind
  `memory` in `agents`, at most one row per team.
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
  source: what a person tells a team's agent is the team's, so a statement
  drawn only from people's messages has no sources and every agent of the
  space recalls it (a choice that may change). A recall of only
  such facts is no reason for `in hand`.
- **Checked against the host.** Before the coordinator passes on what was
  read, `HOST_SOURCE_CHECK_URL` receives `POST {
  teamId, agentId, sources }` (at most 100 per call) and answers `{
  readable: boolean[] }` in the same order, the calls one after another
  under one deadline (10 s) for the whole check. A failure, the deadline or
  any other answer makes every source of that call and of every later one
  unreadable, and nothing more is asked in that check.
  Without it a host source is never readable. Asked with
  `whose: true` beside them it says whose the objects a personal agent read
  are, whatever agents may read them: `{ owners: ("team" | "person" |
  null)[] }`, `person` for its owner's own, `null` when the host cannot say. There any failure leaves
  the whole question unanswered, which counts as not the team's.
- **Recall.** At each run's start the bodies of its new triggers are the
  query (for work the coordinator passes on, its `need` alone), each sliced
  to the budget with no marker, never the server's own words around them;
  `recall`'s own is 1–2,000 characters, else a tool error and no step. It
  is offered to every agent but the coordinator. Each text comes with at
  most 2,000 characters, and what came back within the answer's budget, so
  the envelope always closes. A recall at a run's start that fails leaves
  the run without the memory, never without its trigger, and a `recall`
  that fails is a tool error; each logs one line with no content.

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
| OA6 | Recall as an agent of the host asks the memory service as that agent and answers what it finds, with its sources and origin. Negative: an empty, long, malformed query 400; an unknown, removed, hosted or another team's agent 404; the service is then asked nothing | `test/server/outside-agents-api.test.ts` |
| OA7 | Stopping the handing run, or closing its session (through the API too), withdraws what it parked: `withdrawn`, the agent of the host neither lists nor takes nor declines it, and the record shows it. Negative: nothing goes back to the coordinator; a handing run ended any other way is never listed or taken from that moment, and the scheduler's pass withdraws it, nothing back | `test/coordinator.test.ts`, `test/server/outside-agents-api.test.ts` |
| OA8 | One who may close the session (an owner, or an admin) withdraws a parked hand-over: `withdrawn`, recorded as their activity, the handing run resumed with "withdrawn: a person withdrew this hand-over; go on without it.", gone from the session's read and the host's list. Negative: a member who may not close the session 403; the host's credential or none 401; a person of another team 404; another team's session or hand-over, another session's, an unknown, taken, declined, withdrawn or past-its-wait one 404; the agent of the host never takes it; nothing back to the coordinator | `test/server/outside-agents-api.test.ts`, `test/coordinator.test.ts` |
| OA9 | A session's read lists its parked hand-overs: id, the agent of the host's id and name, the need as stored, `createdAt`, `until`. Negative: one taken or past its wait is not listed | `test/server/outside-agents-api.test.ts` |
| OA10 | The host's agent caller lists, takes and declines an agent's parked hand-overs and recalls as it, for an agent of the host as OA1 derives it. Negative: it names, changes or removes no agent, at `PUT` and `DELETE /teams/{team}/agents/{agent}` alike, and sends no trigger (`401`); `HOST_AGENT_CALLER_TOKEN` without `HOST_TOKEN` or `HOST_AGENT_CALLER_SUBJECT` without `HOST_ISSUER` stops the start, and the token is never echoed | `test/server/outside-agents-api.test.ts`, `test/server/startup-config.test.ts` |
| SQ1 | A side question to a working or warm session uses its context as the cache prefix, leaves its transcript and run unchanged, and is charged to the coordinator. Negative: a session outside its cache window is never asked, its summary read instead | `test/coordinator.test.ts` (the request's system, tools, first message and `tool_choice` compared with the session's own) |
| SQ2 | Negative: an answer drawn from a connection the receiving agent lacks, or from another agent's host tools whose sources the host's check does not confirm for the receiving agent, is passed on only as `in hand`, with no content, `answered` or `declined`, in the run that read it or a later one that sees its record, or after another agent's hand-over delivered to the same run whose session used such a source; host steps whose every source is confirmed pass, whatever their tool's name; a step that named an empty list of sources is `in hand` | `test/coordinator.test.ts`, `test/sources.test.ts` |
| LP1 | Negative: an item handed to an agent that held it within the window is declined, the handing run stopped, its owners asked (`loop`), and `coordinator.loop` sent with space, time and count only; hand-overs without references are never the same item; never delegated back to the agent that handed it over, a tool error, with references or without | `test/coordinator.test.ts`, `test/notify.test.ts` |
| LP2 | At the month's cap every hand-over is declined with the cap's text and `coordinator.capped` sent; the next month starts at 0. Negative: a cap below 1, above 10,000 or not an integer 400; a member 403 | `test/coordinator.test.ts`, `test/server/coordinator-api.test.ts` |
| LP3 | The coordinator's model calls are charged to the space's credit, marked `coordinator` in usage | `test/credit.test.ts` |
| ME1 | Negative: without a memory service there is no memory: none of its routes answers, an admin's call included, nor the recall of an agent of the host; no agent has `recall` or `remember`, a run's start recalls nothing and a session's end asks no model for anything. What earlier versions kept is read by nobody, another team neither, and stays until the team is deleted, a proposal's lines until its retention | `test/server/sources-api.test.ts`, `test/server/startup-config.test.ts` |
| ME2 | Negative: `remember` is offered only with a memory service, never to the coordinator or in a space that keeps no transcripts, whose call of it is unknown, and a host tool of that name is then never offered; without a service such a tool is the host's, and its answer that names no source is not taken for a step that read nothing | `test/server/memory-service.test.ts`, `test/server/sources-api.test.ts` |
| ME5 | With a memory service a run's start, `recall` and an agent of the host's recall are answered by it, asked as the agent with the connections it holds; facts and documents come enveloped within the budget, the step keeping every source; a fact names the documents it comes from; a run's start asks with its triggers' own text (for work the coordinator passes on, its `need` alone) and never the server's words. Negative: a service that fails, refuses, does not answer in time or answers something else costs a run's start its memory only, is a tool error in `recall` and 503 to the host, one line each without content; a trigger counts as delivered only with the transcript that holds it, however long the recall takes; an empty query or one over 2,000 characters is a tool error with no step, and the service is asked nothing | `test/server/memory-service.test.ts`, `test/sources.test.ts` |
| ME6 | A statement carries everything its session read and recalled, an earlier run's too: the sources a host's trigger or answer names (a trigger's malformed ones 400; an empty list of a trigger's nothing), else a binding to the agent, a team connection's step bound to it whatever its answer; of work the coordinator passes on what the sessions behind it read, of its own words what its run drew on, another agent's binding never; and the session as its origin, and says which of its sources the work opened itself what a person told a team's agent has no source; after a suspected injection, in a session that handed its work on to this one too, it is saved as suspicious and the run goes on, while another write still asks; a call answered again after an interruption gives the same id. Negative: what was only listed or recalled was not opened; sources, an origin or a mark the model names count for nothing; no text, one too long, an unknown kind, names or a day that are none, and more than 100 sources are refused in plain words, with no step and nothing asked | `test/server/memory-service.test.ts`, `test/sources.test.ts`, `test/server/sources-api.test.ts` |
| ME7 | The question whether a statement is known, asked of the service for the space and not as the agent, goes to the coordinator's model while it is on, else or when that gives no answer to the agent's own, without tools, billed to the run; after `stale` or an answer the service refuses, once more. Negative: nothing of the question reaches the agent, which hears the same `Noted.` for saved, known and held; no answer the second time is an error answer, and so are the same call a third time and one after the run used its limits or its slice; the question is no message in the session's history | `test/server/memory-service.test.ts` |
| ME8 | Everyone in the space reads every fact and document of the service, the host's check not asked; admins read the history and decide what is held on the statements they were shown, each named by their user id; a fact saved before its subjects had ids is listed as about nobody known, and can be deleted. Negative: names without that mark, or the mark beside a subject or in a recall, are no answer to use; a member's decision or read of the history 403, an outsider's 404, nothing changed at the service; a malformed decision 400; a failing service 503, never a wrong list | `test/server/memory-service.test.ts` |
| ME9 | A team the directory no longer has, and this server has rows of, loses its memory at the service. Negative: while that fails its rows here stay, so the next hourly pass tries again; the other gone teams are emptied all the same, and another team's memory stays | `test/server/memory-service.test.ts` |
| ME10 | A personal agent's note from work on the space's own objects alone is saved at once, its origin the session's own. Any other waits for the agent's owner, who shares, edits or discards each, in one list per session once it stopped working or cannot go on, seeing its names and last day with it; a shared one is saved with `person:<user>` as its origin, free of what was a person's and of every binding, still under the space's own sources and those nobody can say, under the same id when it is tried again, the model account's refusal included, and after a hold of more than 7 days; an edit says the last day too, and a new day alone changes no name. Negative: a name edited out of the text is not saved, nor kept for a word only spelled like it; no work hides a note for more than a day, or half of a shorter retention; five that get no answer hold up no sixth, and one that never gets a usable one is asked about ever more rarely, while a failure nobody paid for costs 10 minutes however long the note has waited; an answer to an old list decides no note made since; after a person's message or answer, an object of a person's or of nobody known, a tool's answer or a trigger that named none, a team connection's answer or a failed check nothing reaches the service before the owner decides, and the agent hears the same `Noted.`; another member, an admin and another space see none of it and get 404; nothing listed or decided after 7 days; without the host's word on whose the sources are a shared note is not saved; one that does not open holds none behind it back; a removed agent's shared note goes with it, and an account's deletion takes its agents' notes. The question about a shared note is charged to the session's agent, a step of no run, within its runs' output limit; without credit or by a paused agent it is not asked, by a removed one never, and a charge that fails gives its reserve back | `test/server/memory-service.test.ts`, `test/sources.test.ts` |
| ME11 | A person deletes at once a fact that only their own personal agents saved, and reads which those are. Negative: one another agent added to, another member's and an unknown one are not deleted this way (403), by an admin neither, and one another agent added to while it was deleted stays (409); one an admin marked as wrong a member does not delete (403), or it could be saved anew, nor one marked while it was deleted (409) | `test/server/memory-service.test.ts` |
| ME12 | Every member says that a fact is wrong; admins mark it as wrong, keep it or take it back, each on the statements they were shown. Negative: a member's mark 403, an outsider 404, a malformed call 400, nothing asked of the service; no agent has a tool for any of it (ME2) | `test/server/memory-service.test.ts` |
| ME13 | The admin who takes the tenth fact out within 24 hours, marked, deleted or replaced, is announced (`memory.many_removed`) with ids and the number alone, and again with each one after. Negative: not before, not for a report or what waits for another admin | `test/server/memory-service.test.ts` |
| ME14 | An admin's request to delete a fact is announced (`memory.deletion_requested`), once however often it is sent, and another admin answers it; until then only admins read the fact. Negative: a member's request or answer 403; nobody approves their own; an admin of less than 7 days, a promoted member too, neither approves nor declines but takes their own request back; what such an admin asks for, or somebody who is none any more, nobody approves, whether there was one admin before or several and within the 20 or beyond, but it is declined at once; an answer counts only for the request it was checked for; a member's list leaves the fact out, one of their own agents' too | `test/server/memory-service.test.ts` |
| ME15 | Where nobody else stands as an admin in the space the service is told so, and the hourly pass has it delete what is due, saying who the only admin is by then. Negative: once there is another, or somebody else is the only one, nothing is carried out without a yes; a service that cannot be reached is asked once, costs one line and holds up no run; a team it refuses, or fails for, holds up no other team; it is asked again with the next pass | `test/server/memory-service.test.ts` |
| ME16 | The host chooses the model that answers the memory's questions among the organization's profiles, and takes it back; its row is made by the first choice, one per space also when two come at once, and stays; members read it. Negative: a person, the host's agent caller and nobody signed in 401; another organization's or an unknown profile 400, and nothing is made; its profile is not deleted (409); the row is in no list of agents and in no roster, every agent route, a trigger, a cap and a recall as it 404, its naming or removal by the host 409; a team moved to another organization has none chosen | `test/server/memory-model.test.ts`, `test/migrations.test.ts` |
| ME17 | A question of the memory is one call to that model without tools, charged to the memory's row and no user, in no session, marked in the usage. Negative: a person and the host's agent caller 401; a body of another form or over 50,000 characters 400; without a usable model, in a held team or without credit 409 with no call, two at once never reserving more than the credit holds; a provider that refuses the key or the model 409 as well; an answer refused, cut off, empty or unreadable and a request the provider refuses 422, a provider that fails or is too slow and a fault of this server 503; the reserve is charged or given back in each case, also when the host went away; no line holds anything of a question or an answer | `test/server/memory-model.test.ts`, `test/server/memory-service.test.ts` |
| ME18 | A fact that a model read from a document and nobody has confirmed is listed as such to everyone, with the passage and the day of each such statement and, once confirmed, by whom; every member confirms one, on the statements they were shown; agents are told so, and to open the document first, those of the host too. Negative: any other form of these is no answer to use; a service that sends none works; an outsider 404 | `test/server/memory-service.test.ts` |
| ME19 | A fact that replaced another of an older document without a person is listed so, with the one it replaced, and in the history by nobody; an admin who marks it as wrong can have that one back, by the id they were shown. Negative: a member has nothing of a replaced fact somebody asked to delete; `stale` when another would come back by now; `restore` by a member 403, with another verdict or as anything but an id 400, without the service; `newer` is no decision a person makes | `test/server/memory-service.test.ts` |
| ME20 | Of a fact read from a mail every member learns who wrote it, by id, or that no subject did, and the day the mail was sent. Negative: any other form of it is no answer to use | `test/server/memory-service.test.ts` |
| SU1 | A list of subjects is read as data, a name as written but without what cannot be seen in it and on one line, a repeated one once; a name is none exactly where nothing is left of it without `[\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}\s\u2800]`. Negative: an entry that is none (another field, a kind or an id of other characters, a name over 200 or with nothing left, `topic: false`, an unclear one with anything beside its name but `among`, or with an `among` that is no list of 1 to 100 ids) makes the whole list none, and so do more than 5,000 | `test/subjects.test.ts` |
| SU2 | Names compare by their words alone, by NFKC, whatever the white space, case and punctuation and without what cannot be seen, "Weber, Ada" as "Ada Weber"; a text with a comma stays as it is. Negative: two that only look or sound alike never do | `test/subjects.test.ts` |
| SU3 | A name with one subject is settled as the one that stands for it now, two joined at the host counting as one. Negative: none, two, one beside *not known* and one beside one that is gone, whatever a person said since, are not | `test/subjects.test.ts` |
| SU4 | The host is asked in calls of at most 100 under one deadline, and for the names in a text. Negative: a failure, another shape, another number of answers, another kind, another id than the one asked for, answers in another order or none within the time settles nothing at all | `test/subjects.test.ts` |
| SU5 | A name the host gave with one id, in a trigger or a tool's answer, is saved about without asking anybody, a soft hyphen or a line break in it or not; the names are sealed. Negative: another connection's subjects, or a list with one entry that is none, count for nothing; a trigger's malformed `subjects`, or any beside a person's first message, 400; no id is ever sent to a model, no name logged | `test/server/subjects.test.ts` |
| SU6 | A name that is not settled is a question of the kind `subject`, one after another, the run waiting; answered, the same call is made again, and one not run meanwhile counts as no call made. Negative: an answer about a name of which the host said nothing holds for its call alone, nor does any beyond its call where the name stood for two; *not known* is refused, asked about again at the next call, and is not clear beside a subject named later; one gone at the host since is asked about again; an id or address the model writes settles nothing; nobody is asked about a topic | `test/server/subjects.test.ts` |
| SU7 | Whoever may read the session is shown the question and answers it, the first answer counting; the history shows it, until it is purged; its agent just removed, the host is asked for none. Negative: an outsider 404; a personal agent's by anyone but its owner 404 or 403, and never listed to them; a malformed answer, a text, or a subject for another kind 400; one not at the host for this team 409; a host that does not answer 503, the question still open | `test/server/subjects.test.ts` |
| SU8 | Without the host's word what is about nobody is saved. Negative: while the host does not answer, or without its address, nothing about anybody is, and nobody is asked | `test/server/subjects.test.ts`, `test/server/startup-config.test.ts` |
| SU9 | Two that settle names at once lose none. Negative: none are kept with a run that was changed meanwhile; another team reads and writes none of them, through the store or the table | `test/server/subjects.test.ts` |
| SU10 | The settled names go with the team's retention. Negative: never a part of a session's, nor while its run is open | `test/server/subjects.test.ts` |
| SU11 | `recall` asks for whom it is about by every id that means them and those that count with them; a name that is not settled is asked about and the same call made again; one that is not known is left out, and the agent told. Negative: without `about`, or with one that is no list of names, nothing is looked up, nor while the host does not answer; without its word only about nobody | `test/server/subjects.test.ts` |
| SU12 | A run's start recalls about the subjects of the triggers it takes, by id, asking nobody. Negative: not about a name that in the session stands for two, or has somebody unclear beside, whichever trigger or answer said so, nor about one that is gone, nor what an earlier trigger named; not at all while the host does not answer, the trigger kept | `test/server/subjects.test.ts` |
| SU13 | The agent reads whom each fact is about by the names as written, a note on a document that has somebody who is not settled, and the documents of nobody known in a list of their own, from which nothing is to be saved; every document of either list counts as read. Negative: no id of a subject | `test/server/subjects.test.ts` |
| SU14 | The service is told each subject as written, once, with every id that means it; the session's topics that stand in the statement are added, 20 subjects at most. Negative: not one that is only part of a word, one of two of a name, or one that is gone | `test/server/subjects.test.ts` |
| SU15 | Negative: a statement that names somebody `about` does not list, by the host's word or the service's, is refused, the agent hearing no name; so is one that names somebody of the session who is not listed, though the host does not know the name or is not asked, one the host does not check, and one without a list of names; a topic among the ids of a name lists nobody else it may be; a name that may be two of the session is asked about at each call, unless both are listed; of names of one word the agent hears which words of its text they were, that small letters may do, and that somebody of a longer name is left out too | `test/server/subjects.test.ts` |
| SU16 | Whom a personal agent's note is about is settled in the run, by its owner, which is nothing they told the agent, read by them, and looked up again when it is handed over; one the service finds to name somebody else waits for them again and says so; an edit after the agent was removed is checked with the host for none. Negative: held back while the host does not answer, dropped when nobody stands for one any more; an edit that names somebody the note is not about, by the host's word or as one of the session whom the host does not know, or takes out everybody it was about, 409, and 503 while the host does not answer, nothing of the call counting | `test/server/subjects.test.ts` |
| SU17 | An agent of the host recalls about whom the host names; documents of nobody known come apart. Negative: without `about`, or with one that is none, 400; one that is not there 409; a host that does not answer 503; nothing recalled | `test/server/subjects.test.ts` |
| SU18 | People read whom each fact is about, and the facts about some alone; an admin files a fact under another subject the host has, moving it from every id that means the old one, whether the agent that saved it is still there or not. Negative: a member 403, an outsider 404, a malformed call 400, either of them not there 409, no answer 503, a fact not filed like that any more, or whose statements would come apart, `stale`; a word for an event this server does not know hides no history | `test/server/subjects.test.ts` |
| SU19 | A name the host settled that somebody unclear has too is asked about before anything is saved, the question showing whom it stood for. Negative: the same one seen again is asked about again; settled by the host only after the unclear one it is asked about all the same, and so is a new unclear one after the answer, or one that came while the question was open; one with `among` is asked about where the name stands for another or for nobody, not where it stands for just these; `unknown`, or a tool's list that is none, makes every name of the session unclear, each time anew and at every call from then on, since no answer is about such a text, and an answer about one name covers no other, nor settles one it covers no text of; a trigger's counts the same; no `unclear` reaches a model or a person, and it is sealed | `test/subjects.test.ts`, `test/server/subjects.test.ts` |
| SU20 | What the agent had read when it wrote a call settles its names, and one named again meanwhile is nobody else. Negative: whom the host names later, in an answer of the same turn or a trigger that comes while the model writes, a tool runs or another name is asked about, is somebody unclear for the call, after a restart too, for `recall` as for `remember`, and no topic of it is added; a trigger the agent never reads, or a name beyond what it is shown, settles nothing | `test/subjects.test.ts`, `test/server/subjects.test.ts` |
| SU21 | Whom a fact shown by a recall is about, the session learns by id, and a person who is asked is shown them. Negative: a name only a fact brought is asked about, and stands for two once the host gives it somebody else; so is one in a document's name or opening, or in the name or path of one that a fact comes from, once where it was found as well, in what a person or the coordinator writes, or in the host's own error, failed task, or answer or trigger without the field, that the host says may be another, once for the same text where the name stood for nobody before, and again in the next message or document; while the host does not say, every name of the session; not what a topic is, nor a fact left out for length, nor a name the host knows one alone of, or one beside an empty list | `test/subjects.test.ts`, `test/server/subjects.test.ts` |
| SU22 | Negative: a name in a session from before names were kept is asked about, and so is one of a call that waited while the server was exchanged, and nothing is recalled about it at a run's start; an answer that is none is asked for again, the history readable and nothing of it logged; a note about people by name alone is left out, the others beside it shown, and cannot be shared, and a shared one is dropped | `test/migrations.test.ts`, `test/server/subjects.test.ts` |
| SU23 | Negative: a server that stops before the transcript with an answer is stored leaves no name of that answer behind, whether the read is made again and names nobody, or the outcome of a write stays unknown; nor is one stored earlier in the turn, when the question whether a statement is known is paid for, or while a call still waits after a summary. A text read again after a summary, the same as before, which an answer covers, is not asked about twice | `test/server/subjects.test.ts` |
| SU24 | A recall shows facts about those it asked for, whatever else their names stand for, and about nobody. Negative: not one in which a name stands for somebody else in the session, for somebody unclear or for one not known, nor a second one of a name a fact before it brought, nor, while the host does not say who is who, one of two ids; at a run's start as in an answer the agent is told how many, without a name, and their sources do not count as read | `test/server/subjects.test.ts` |
| SU25 | Negative: nothing a team connection answers is sent to the host, nor an error of a call, of a task that failed or of one that is gone; nor are the coordinator's words, in work it passes on or its answer to a hand-over, unless they draw on the host's objects alone, and they make every name of the session unclear then; of an error no more is sent than the agent is shown; a host that does not answer is waited for once by a run that takes several texts, each of which may name anybody | `test/server/subjects.test.ts` |
| SU26 | Negative: a name of two words or more that is unclear in a text makes a longer written one that holds it unclear too: asked about, with no recall about it at a run's start and no fact about it shown. Not where a single word is unclear, nor one that is only part of a word, nor where it can only be the one the longer name stands for; a topic whose name holds it stays a topic | `test/subjects.test.ts`, `test/server/subjects.test.ts` |
| SU27 | Negative: an answer covers no unclear one where the agent had read of several, and settles the name for none of them, unless each can only mean whoever was answered, known by a fact or an answer before or not: it is about them all then, and later such texts are not asked about. Not where somebody else was answered, or *not known*, nor beside one of the name, or with its last word, that may mean another. An unclear one of any other name without whom it may be, a mailbox or an author, changes nothing of that; nor one the agent had not read of when it wrote the call, once it has; nor the same words in the next message; a longer name that is unclear makes the shorter so, but not a single word. A person whom the host has under another name is saved about with the name in the statement once a person said for that call who it is | `test/subjects.test.ts`, `test/server/subjects.test.ts` |
| SU28 | Negative: a name that a text writes another way, last name first, with a title or an initial or in a file's name, is asked about where it may be the one the listed name stands for or another, in the host's word on an answer or on a person's message; nothing is recalled about whom it may be at a run's start, and no fact that names them shown. Not where it can only be that one, or only others: another first name, a company of one word. Three statements about one settled before by the host are asked about each, after one mail, after three, or after a task with two comments | `test/subjects.test.ts`, `test/server/subjects.test.ts` |
| SU29 | One answer covers the one unclear text the agent had read where the name stood for nobody before, and settles the name with it. Negative: where the name, a longer or shorter one, or one the text may mean, by any id, was settled before, it holds for its call alone: a statement from an earlier text is asked about and saved, and the next, from the unclear one, is asked about again, however the text writes the name | `test/subjects.test.ts`, `test/server/subjects.test.ts` |
| SU30 | Negative: in 60,000 sessions drawn at random with fixed seeds, of texts in several spellings and with ids joined at the host, some of whose names the host says nothing about, of facts, answers and statements, and in every session of up to three texts, those with one name of which the host says nothing in some or all, or not whom one names, and facts among them, or of two where the host says whom they may mean, and three statements about two people, nothing is saved about the wrong one without a question, nor in any, those of a known limit too, about one whom the host's certain word would not have settled, given in place of an entry of the same name that can only mean them, a longer name one alone has being set aside there; cases of the known limits of a name written otherwise, and of one the host names in one text and not in another ([ADR 0013](../adr/0013-whom-the-memory-is-about.md)), are set aside and not covered. An answer covers no text beside an unclear one of another name that may have been meant, nor where the one answered was known by another name, nor one of several documents of a recall; the same document is asked about again once the host knows more by the name. Two names that differ in a comma alone are not taken for one in a statement about both | `test/subjects-random.test.ts`, `test/subjects.test.ts`, `test/server/subjects.test.ts` |
| SU31 | Three statements from one text in which the host says whom a short name may be are asked about once. Negative: where the host says nothing of a name (a short one, a first name, a company's, one with an initial), an answer to `remember` or `recall` holds for its call alone, so the next is asked about, whether it comes from another text or the same, and is about whoever a person says then; so it is beside a text of which nobody can say whom it names, an answer of the host, the coordinator's words or a message while the host is silent, with an answer kept as one that covers nothing, and a fact saved about the one settles the name in no later session; beside a full name settled by an address each statement about the short one is asked about | `test/subjects.test.ts`, `test/server/subjects.test.ts` |
| SU32 | Negative: a statement with an empty `about` that speaks of somebody by a pronoun, in English or German, is refused without a question, the agent told which word it was and what to do without a name, and so is such an edit of a note about nobody, in words of its own. Not one that lists whom it means, one in which it is part of a word, nor the verb "sein" | `test/server/subjects.test.ts` |
| SU33 | A text somebody else wrote, a person's message, the coordinator's words, the host's error, a document's name and opening, is sent to the host with `read: true`. Negative: not a statement of the agent, though its words be the same, nor an edit of a note, nor a look-up of ids | `test/subjects.test.ts`, `test/server/subjects.test.ts` |
| SU34 | What becomes of a statement follows from the host's answers by exported functions alone, without a run. Negative: a name that may be another in a text that was read is asked about, one not listed or not known refuses the statement | `test/subjects.test.ts` |
| SU35 | Negative: two spellings that differ in punctuation alone, "Mr. Müller" and "Mr Müller", are one name: where they are two people's, or unclear, a person is asked, and the answer saves the statement, whichever is listed. The second is neither passed over, which would save without a question, nor taken for somebody `about` does not list; both listed in one call are refused, unless each was settled as the same one | `test/subjects.test.ts`, `test/subjects-random.test.ts` |
