# ADR 0005: Coordinators per space, the server's own summaries, and a space's memory

- Status: **accepted**. Built: the coordinator, its records and
  hand-overs (1–3; waking at a session's end and a daily review not yet),
  the loop and cost bounds (5), the server's own summaries (6; owners
  correcting them is not built yet), progress in the API (7) and
  information cheapest first (4: side questions and summaries read), and
  the memory in the server's own tables (8–10), and agents of the host
  taking part (3, 8).
- Amended by: [ADR 0012](0012-a-memory-service.md) (a memory service in
  place of the server's own memory: 8 and 9).
- Requirements: [0005](../requirements/0005-coordinators-and-memory.md),
  [0004](../requirements/0004-agents-sessions-connections.md).

## Context

Work outlives a model's context. A task worked over days cannot live in one
ever-growing conversation: it would exceed the window, and between turns
the provider's cache goes cold, so every turn pays for the whole history
again.

Work also does not sit in one project. It starts from mail, from a task, or
from a person who simply starts a session, and one request often touches
several projects. Sessions that pass work to each other directly each act
as their own coordinator: two of them take up the same thing, and what one
learned never reaches the other.

Memory has two risks of its own. Content an agent read can be written into
memory and recalled later as if it were true, so memory written without a
person is a path for injected text. And a memory shared by every agent of
a space shows each of them what only one agent's grants reached.

## Decision

1. **One coordinator per space, switched on per space.** A coordinator is
   its own session kind, at most one per space (a team; there is no
   personal space). It is off until the space's admins switch it on and
   pick its model profile. It holds no credential at any service: it reads
   the space's work and delegates, and agents act under their own grants.
   Each of its runs starts fresh from its records and what woke it, and
   ends by writing the records back. Its records are the view of its work:
   its sessions and runs are not shown or steered as sessions, by anyone,
   and switching it off is the way to stop it. However one of its runs
   ends, what was handed to it and not answered is declined, so no agent
   waits on it for ever.
2. **A record per origin.** An origin is what started a piece of work: an
   object at a service that a trigger names (a mail thread, a task), or a
   session a person started. The coordinator keeps one record per origin:
   open items with their agent, session and status; decisions with their
   reasons; what waits on whom; and what was already sent. A later trigger
   or message for the same origin continues its record. People read the
   records; only the coordinator writes them.
3. **Sessions hand over; only the coordinator delegates.** An agent has no
   `delegate`. It calls the server tool `hand_over` with what it needs and
   why, and its run waits. The coordinator reads every open record of its
   space, then joins existing work, starts or continues a session for an
   agent that holds the grants, or answers from its records and the memory.
   A hand-over passes references to objects, never their content: the
   receiving agent reaches them under its own grants. An agent that runs
   at the host, not here, takes part as one of the space's: the host
   names it, and a hand-over delegated to it waits here under it until
   the host takes it for the agent, its need passed on only as the in-hand
   rule allows (decision 4) for that agent. What it does not take within
   a set wait, declines, or what waits for an agent the host removes goes
   back to the coordinator. What nobody waits for any more, its handing
   run stopped or its session closed, or withdrawn by the session's
   people, goes nowhere: the coordinator is not asked again for work its
   requester has given up.
4. **Information, cheapest first.** The coordinator asks, in order:
   - its own records and the memory, at no model cost;
   - an **active** session, by a side question: a separate model call on
     that session's cached context, whose answer is never added to the
     session's transcript;
   - a stale session's latest summary, which every run leaves for pickup
     (decision 6).

   A session that is not active is never asked. An answer reaches another
   session only when that session's agent holds the connections the
   answering session used, and may read the host's objects it read as the
   host's source check confirms; otherwise the coordinator says only that
   the work is in hand.
5. **Bounds on loops and cost.** An item is never handed to an agent that
   held it within a set window: the server refuses the hand-over, stops the
   run, tells the owners, and announces a content-free event (space, time,
   number of hand-overs) to the host. A space's coordinator has a monthly
   cap of runs; at the cap a hand-over is answered "do it yourself or ask
   your owners". The coordinator's model calls are charged to the space's
   credit and marked as the coordinator's, so a host can count them apart.
6. **The server compacts.** Long work is a chain of short runs, each
   starting from the last summary, and shown to people as one session.
   The server writes the summaries itself (not a provider's compaction,
   whose result is opaque or bound to one vendor), keeps them sealed with
   the team's key, tied to the session and its task, and lets the
   session's owners read and correct them. No copy goes to a task. Every
   object a summary relies on is re-checked before a run continues from
   it.
7. **Progress is in the API.** A session's state, its current run's state
   and its latest summary are readable through the API by whoever may read
   the session, so a client can show that work moves on.
8. **One memory per space, and nothing enters the server's own without a
   person.** No agent, the coordinator included, writes it (with a memory
   service agents save themselves, [ADR 0012](0012-a-memory-service.md)). When a session ends,
   the server proposes what its work would change: entries new, changed
   and dropped. The session's owners save, edit or discard each one; what
   is not answered in 7 days is dropped. Every entry names its sources (the
   connection and the objects it came from, the host's objects a trigger
   names) and the origin it was learned in. What a person tells a team's
   agent is the team's: a person's message is no source, and an entry
   drawn only from such messages is recalled by every agent of the space. Each run recalls from the memory at its start, and agents may
   `recall` again; an entry is recalled only by an agent that may still
   reach its sources, checked at the source's service: the host through
   a source check it serves; a connection, which has none, by the agent
   whose session read it alone, while it still holds a credential at that
   same connection (one made again under its name is another).
   What passes from one agent's sessions to another through the
   coordinator (an answer, delegated work) keeps the host's objects as
   sources and is otherwise bound to the agent receiving it; known to hold
   no source (people's messages only), it carries none; another
   agent's binding is never carried over. An agent of the host recalls
   through the host by the same rule. People of the space read
   every entry; its admins delete any, whoever confirmed one that one.
9. **A default memory in the server, replaceable by a memory service.** The
   server implements it in its own tables with row-level security. An
   installation may configure a memory service in its place, for every
   space ([ADR 0012](0012-a-memory-service.md)).
10. **The same rules for every memory:** each entry records its source;
    recalled entries come back in the untrusted envelope; people can read
    and delete every entry; nothing crosses spaces.

## Rejected

- **A coordinator per project:** work outside projects (mail, a person's
  own request, work across projects) has no coordinator, and work on the
  same thing in two projects is never matched.
- **One coordinator over a team's agents and its members' personal
  agents:** to plan their work it would read what personal agents read
  from their users' private sources, and carry it into the team's records.
- **Agents delegating to each other directly:** each session becomes its
  own coordinator; duplicate work and missed information follow.
- **Workstreams as a grouping of their own:** a second concept beside
  projects, named by an agent; a record per origin covers what starts
  work.
- **A withdrawn hand-over back with the coordinator:** it would plan
  work that the session asking for it no longer waits for.
- **Asking a session that is not active:** its cache is cold, so the
  question pays for its whole context again; its summary answers for less.
- **A coordinator as a long conversation with provider compaction:**
  context grows without end, the cache is cold at most wake-ups, and the
  compacted state is opaque or tied to one provider.
- **Summaries kept on the task as well:** a second copy to keep in step,
  visible to the whole project although a summary may draw on private
  sources, and editable there by anyone, so untrusted input to the next
  run.
- **The coordinator, or any agent, writing the server's own memory:**
  content an agent read would become memory without a person ever seeing
  it, and this memory cannot tell what contradicts a fact it holds.
- **A memory per project only:** the same fact is learned again in every
  project.
- **A space's memory open to every agent of the space:** an agent would
  recall what it was never granted.
- **Memory stored in model weights:** an entry can be neither cited,
  deleted nor hidden from an agent that lost its source.
- **Memory only as an outside service:** one more thing for every
  installation to run, for the same limits as a built-in one.
- **A private memory inside the harness:** it would skip the sources'
  permission checks, and outside agents could not use it.

## Consequences

- Recall checks each entry's sources at their service, so a service the
  memory relies on needs a check "may this agent read this object?". The
  host connection offers one; a team's own connection without one makes
  its entries recalled by no agent but the one that read them.
- The server gains tools of its own (`hand_over` for agents; delegating,
  side questions and the records for the coordinator; `recall`; `remember`
  with a memory service); each
  needs a negative test that it reaches nothing beyond the work.
- Every change of the server's own memory waits for a person, so it grows
  only as fast as people confirm it.
- The records, the summaries, the proposals and the progress read need
  tables and API routes, specified in requirement 0005.
