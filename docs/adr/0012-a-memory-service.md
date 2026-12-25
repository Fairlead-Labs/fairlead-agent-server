# ADR 0012: A memory service in place of the server's own memory

- Status: **proposed**.
- Amends: [ADR 0005](0005-coordinators-summaries-memory.md) §8 and §9 (who
  writes a space's memory, and what may stand in its place),
  [ADR 0001](0001-architecture.md) §1 (the server's own tools).
- With: [ADR 0006](0006-the-host.md) (the host's source check).
- Requirements: [0005](../requirements/0005-coordinators-and-memory.md),
  [0002](../requirements/0002-hosting-and-keys.md).

## Context

The server's own memory finds an entry by the words it shares with the
query, and grows only as fast as people confirm proposals. A memory that
finds by meaning too, follows links between facts, points to a team's
documents and tells a new fact from a known one needs models, indexes and
a store of its own. That is a service, not a part of a container that
runs agents.

Agents that save by themselves bring back the risk
[ADR 0005](0005-coordinators-summaries-memory.md) names: content an agent
read becomes memory, is recalled later as if it were true, and may reach
an agent that could never have read where it came from.

## Decision

1. **One memory service for the whole installation**, chosen by
   configuration (`MEMORY_URL`) and reached over MCP. Every space's memory
   is then there; the server's own tables stay empty and nothing is
   proposed at a session's end. Without it the server keeps its own memory
   as [ADR 0005](0005-coordinators-summaries-memory.md) describes. The
   server signs in with its own credential and names the team and the
   agent in each call; the service trusts it for both.
2. **A team's agents save themselves**, with the tool `remember`: one
   statement per call. The coordinator has no such tool: it reads no source
   itself. Nor has a personal agent: what a person tells it is theirs, and
   the whole space reads what the memory holds. Nor has any agent
   of a space that keeps no transcripts (a retention of 0 days): it would
   keep here what it chose not to keep.
3. **The server names a statement's sources, never the model.** A
   statement carries everything its session has read or recalled so far,
   and only an agent that may read all of it recalls the statement. The
   model may be wrong about where it learned something, or be told by what
   it read to leave a source out; either would show the statement to
   agents that may not read its source.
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
6. **The agent hears only that it was noted.** Whether the statement was
   saved, known or held may tell of facts it cannot read.
7. **`remember` is not stopped by a suspected injection.** The mark goes
   with the statement, and a person decides there. Stopping the run as
   well would ask a second person the same question. The mark also goes
   with work handed on to another session, since what that session is told
   was written after the suspected read.
8. **People see the whole memory, agents what their sources allow.** The
   memory is the space's: every member reads every statement and document
   pointer, whatever an agent of theirs could recall. Admins alone decide,
   delete and read what happened.
9. **An outage costs a run its memory, never its work**: at a run's start
   it goes on without, and in a tool it is an error answer.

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
- **A personal agent saving, its statements bound to itself:** nobody
  else's work would gain, and the space would read what a member told
  their own agent.
- **People seeing only what an agent they may use could recall:** two
  members would see different memories, a check that fails would empty the
  list, and a contradiction of a fact only some may see could be shown to
  nobody but admins.
- **Comparing a statement only with what its agent may read:** what it
  contradicts would stay beside it, both current, and nobody told.
- **Both memories at once:** a fact would have two places to be corrected
  and deleted in.

## Consequences

- A statement learned late in a long session has many sources, and few
  agents recall it. Beyond 100 the server refuses to save it.
- Personal agents read the space's memory and add nothing to it.
- What an agent read can become memory without a person seeing it, as
  long as it contradicts nothing and no injection was suspected. It is
  recalled in the untrusted envelope, by agents that may read its sources
  anyway, and admins can delete it.
- An answer the coordinator words itself carries the sources of what it
  read, not the mark: a statement saved from it is not suspicious by it.
- A team's retention does not reach what the service keeps: facts stay
  until they are deleted, or the team is.
- Entries of the server's own memory are not carried over when a service
  is configured. They stay in its tables, unread, until the team is
  deleted.
