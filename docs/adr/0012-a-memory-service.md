# ADR 0012: A memory service keeps a space's memory

- Status: **accepted**.
- With: [ADR 0005](0005-coordinators-summaries-memory.md) §8–10 (one memory
  per space, read by what its sources allow),
  [ADR 0001](0001-architecture.md) §1 (the server's own tools),
  [ADR 0006](0006-the-host.md) (the host's source check).
- Amended by: [ADR 0013](0013-whom-the-memory-is-about.md) (whom a
  statement and a recall are about, and that a statement names nobody
  else).
- Requirements: [0005](../requirements/0005-coordinators-and-memory.md),
  [0002](../requirements/0002-hosting-and-keys.md).

## Context

Agents should not learn the same thing twice. A memory that finds by
meaning, follows links between facts, points to a team's documents, tells
a new fact from a known one and one person from another of the same name
needs models, indexes and a store of its own. That is a service, not a part of a container that
runs agents.

Agents that save by themselves bring back the risk
[ADR 0005](0005-coordinators-summaries-memory.md) names: content an agent
read becomes memory, is recalled later as if it were true, and may reach
an agent that could never have read where it came from.

## Decision

1. **One memory service for the whole installation**, chosen by
   configuration (`MEMORY_URL`) and reached over MCP. Every space's memory
   is there. Without it there is none: no tool, no recall and no route. The
   server signs in with its own credential and names the team and the
   agent in each call; the service trusts it for both.
2. **Agents save themselves**, with the tool `remember`: one statement per
   call. The coordinator has no such tool: it reads no source itself. Nor
   has any agent of a space that keeps no transcripts (a retention of 0
   days): it would keep here what it chose not to keep. **A personal
   agent's owner decides first**, unless its work drew on what is the
   space's alone: whatever its person told it, whatever only they can read
   and whatever nobody can say whose it is may be theirs, and the whole
   space reads what the memory holds. The host says whose an object is.
   A note its owner shares is the owner's word: it names them, not what it
   came from, and every agent may use it that may read the space's own
   sources of that work.
3. **The server names a statement's sources, never the model.** A
   statement carries everything its session has read or recalled so far,
   and only an agent that may read all of it recalls the statement. The
   model may be wrong about where it learned something, or be told by what
   it read to leave a source out; either would show the statement to
   agents that may not read its source. It also names those of them the
   work opened itself, told from its steps: an answer that names one
   object opened it, one that names several listed them. That decides
   nobody's access. The service needs it to hold back what comes back from
   the source of a deleted fact, without holding whatever was in the same
   list.
4. **What replaces a fact waits for the space's admins**, and so does a
   statement saved in a session with a suspected injection. Whatever else
   the service holds back waits for them too. They decide on what they
   were shown: a statement added since makes the decision `stale`. What is
   new is current at once.
5. **A model of the space answers whether a statement is known.** The
   service words the question from all the space's facts, those the agent
   may not read included: a contradiction of one is put to a person, who
   sees both. Saving therefore asks no source check, and an outage of the
   host's costs no statement. The server
   puts it to the coordinator's model while the coordinator is on, else to
   the agent's own, and hands back the answer as it is. The call is
   metered and billed to the run. The service holds no model account of a
   space.
6. **The agent hears only that it was noted**, or that its own words name
   somebody it did not list. Whether the statement was
   saved, known or held may tell of facts it cannot read. Known limit: an
   agent that recalls its own statement afterwards finds it when it was
   saved and not when it was held, so it can learn that something it may
   not read contradicts it, never what.
7. **`remember` is not stopped by a suspected injection.** The mark goes
   with the statement, and a person decides there. Stopping the run as
   well would ask a second person the same question. The mark also goes
   with work handed on to another session, since what that session is told
   was written after the suspected read.
8. **People see the whole memory, agents what their sources allow.** The
   memory is the space's: every member reads every statement and document
   pointer, whatever an agent of theirs could recall. Admins alone decide
   and read what happened. Every member says that a fact is wrong, and an
   admin confirms it. A person deletes at once what only their own agents
   saved: it may be private, and it is theirs alone. Once an admin marked it
   as wrong a member no longer does: saved anew it would count again.
9. **An outage costs a run its memory, never its work**: at a run's start
   it goes on without, and in a tool it is an error answer.

10. **No admin alone takes the memory apart.** The service keeps the limits:
    what one person marks as wrong, has replaced or deletes in 24 hours, and
    that an older fact is deleted with a second admin's yes. The server says
    who is an admin, whether there is another, and since when: an admin of
    less than 7 days answers nobody's request, or an admin would appoint
    their own approver; and nobody approves what such an admin asked for,
    or somebody who is none any more, or an admin would appoint their own
    asker. Declining takes nothing away and waits for neither. The answer
    names whose request was checked, and the service answers no other. For
    the same reason a request of the only admin is carried out only while
    they still are: the hourly pass says who it is. The directory therefore
    dates the role, by a trigger, so that a product that writes roles itself
    needs to know nothing of it. The host hears of
    many facts taken out, and of a request, as ids and numbers, and tells
    the people it concerns.
11. **The host puts the service's other questions to a model of the
    space**, as when a fact is read from a document: no agent's work asks
    them, so there is no run to bill and no agent's model to ask. The host
    chooses one of the organization's profiles for them and asks it here,
    one call without tools, where the space's credit, its holds and its
    model keys are. It is charged to a row of its own, which is no agent.
    What a model read and nobody has confirmed is shown as such to people
    and agents alike, and every member may confirm it: whoever reads the
    passage can tell, and taking a fact out stays an admin's. Of two such
    facts the service lets the newer document's replace the other without
    a person (rule 4 is for every other contradiction): nobody vouched for
    either, and an admin has the replaced one back with one decision.

## Rejected

- **Several memories in one installation, a connection per team:** people
  and hosts would meet two kinds of memory with different rules, and a
  team's own service would have to be trusted to keep other agents'
  sources apart.
- **The model naming the sources**, as a list or by leaving some out: see
  3.
- **Narrower sources by the server's guess** (the last answers only, or
  those sharing words with the statement): a wrong guess shows a statement
  to an agent that may not read its source. Too many sources only hide it.
- **The session's owners confirming every statement:** what nobody
  confirms is never learned. People look where a mistake costs most: at
  what replaces a fact, and at what a suspected injection touched.
- **The service calling a model itself:** it would need a model account of
  its own, and the space's text would go to a provider the space did not
  choose.
- **A personal agent saving nothing:** what it learns from the space's own
  work is the space's, and its owner is the one person who can say of the
  rest what may be shared.
- **A personal agent saving, its statements bound to itself:** nobody
  else's work would gain, and the space would read what a member told
  their own agent.
- **Asking the owner in the run whether a note may be shared:** the work
  would wait for an answer it does not need. The notes are collected, and
  the owner is asked once, after. Whom a note is about is asked in the run
  ([ADR 0013](0013-whom-the-memory-is-about.md)): afterwards the owner
  would no longer know which of two the work was about.
- **The admins seeing what waits for an owner:** the question itself would
  tell them what it asks permission for.
- **People seeing only what an agent they may use could recall:** two
  members would see different memories, a check that fails would empty the
  list, and a contradiction of a fact only some may see could be shown to
  nobody but admins.
- **Comparing a statement only with what its agent may read:** what it
  contradicts would stay beside it, both current, and nobody told.
- **A memory of the server's own for an installation without a service:**
  it would find by shared words alone, and could tell neither what
  contradicts a fact nor which of two people of one name it is about, so
  it would mix them up. A person confirming each entry does not help: they
  see the name, not whom it stands for. No memory is safer than that one.
- **Both at once:** a fact would have two places to be corrected and
  deleted in.

## Consequences

- A statement learned late in a long session has many sources, and few
  agents recall it. Beyond 100 the server refuses to save it.
- A personal agent's note is judged by what its session had read and been
  told until then: one made before anything personal is saved at once. A
  host that does not say whose its objects are makes its owner decide on
  every note.
- What an owner lifts by sharing is their own claim to it. A source of the
  space's that only some agents may read still binds the shared note.
- What an agent read can become memory without a person seeing it, as
  long as it contradicts nothing and no injection was suspected. It is
  recalled in the untrusted envelope, by agents that may read its sources
  anyway, and admins can delete it.
- An answer the coordinator words itself carries the sources of what it
  read, not the mark: a statement saved from it is not suspicious by it.
- A team's retention does not reach what the service keeps: facts stay
  until they are deleted, or the team is.
- An installation that wants a memory runs one more service.
- Entries that earlier versions of this server kept in its own tables are
  not carried over: they name people by name alone. They stay there,
  unread, until the team is deleted.
