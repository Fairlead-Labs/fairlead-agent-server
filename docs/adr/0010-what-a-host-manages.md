# ADR 0010: What a host manages, people no longer change here

- Status: **proposed**.
- Amends: [ADR 0006](0006-the-host.md) (the host's powers: every agent of
  its teams, its own hold of a team, a trigger that carries a person's
  message).
- With: [ADR 0009](0009-agents-in-the-directory.md) (agents in the shared
  directory).
- Requirements: [0002](../requirements/0002-hosting-and-keys.md),
  [0003](../requirements/0003-directory.md),
  [0004](../requirements/0004-agents-sessions-connections.md),
  [0005](../requirements/0005-coordinators-and-memory.md).

## Context

Beside a host, some things have two doors. The host has its own rules for
them: how many agents or members a team may have, how many sessions a
month, a record of every change, a delay before a team is deleted, a
record of every tool call an agent makes. It applies them at its own
door. But the people of its teams hold a sign-in this server accepts, so
the same change can be made through this server's API, past those rules.

An installation without a host has only this server's door, and must keep
it.

## Decision

1. **An installation may list what its host manages:** `HOST_MANAGES`, a
   comma-separated list of kinds. Unset, the host manages nothing and the
   server behaves as without this decision. A kind without a host's
   credential configured stops the start.
2. **The kinds, and how the host does what people no longer do here:**
   - `agents`: making an agent, changing its name or description,
     removing it. The host names agents by id
     ([ADR 0009](0009-agents-in-the-directory.md), rule 5). An agent's
     other settings stay its people's.
   - `sessions`: starting a session by hand. The host sends a trigger,
     which may carry the person's first message, sealed like any
     trigger's body, and names the person as the session's owner.
   - `coordinator`: a space's coordinator setting, written by the host
     with its credential at the same path.
   - `directory`: teams, members, invitations, join codes and personal
     spaces through this server's API. The host writes the directory's
     tables with its own database role
     ([requirement 0003](../requirements/0003-directory.md)).
   - `connections`: a team's own connections and its agents' credentials
     for them. Nobody adds one: the agents reach the host connection
     alone.
3. **One rule and one guard.** Every route that changes something
   belongs to one kind or to none, in one table that a test holds to the
   router: a route without an entry fails it. A person's call to a route
   of a managed kind is answered 403 `Managed by the host`. Reads are
   never managed. `GET /me` lists the managed kinds, so a client can
   leave out what it cannot do.
4. **One path, the host's credential first.** A route the host also
   calls asks first whether the call carries the host's credential, and
   serves it if so; any other caller is a person, signed in as ever, and
   meets the guard. The credit routes already work this way.
5. **The host never acts as a person.** It gets no credential to call
   the API on someone's behalf. Each of its calls names only the people
   it needs (an agent's owner, a session's owners, who asked), and the
   server checks that each is a member of the team, as it does for a
   trigger's owners.
6. **A team's holds.** A team has two holds, each set and lifted only by
   its own side at `PUT /teams/{team}/hold`: the host's hold by the
   host, for its own rules about the team, and the manual hold by an
   installation admin, for example to look into a team. The team is held
   while either is set. The host never lifts a manual hold, and an
   installation admin never lifts the host's: a hold set for one reason
   stays until that reason is gone. A manual hold keeps who set it, and
   each change to it is announced to the host with the admin who made
   that change, so the host can keep the record where its people read
   their team's history. While the team is held, no run of the
   team starts: a run that would waits `queued`, as a run without credit
   does, and goes on when both holds are lifted. No model is called for
   the team either: a waiting run's summary and a closed session's memory
   proposal wait for the lift too. Reading stays possible. A hold is for
   a rule about the whole team, which no single route could carry: a
   message, an answer and a decided approval all start a run.
7. **Everything else stays people's,** judged by this server from their
   own sign-in: every read, the messages of a session, answers to
   questions, memory, model profiles, an agent's settings and pause,
   credit caps, session settings and instance models.

## Rejected

- **Every call through the host, the API closed to people:** the host
  would hold a credential that reads every team's sessions and answers
  every question, transcripts and model keys would pass through it, and
  every route would exist twice. People manage and answer with their own
  sign-in (ADR 0006).
- **The server asking the host before a managed change** (as it asks for
  a source check): the host would have to be reachable from here for
  every change, and its own records would still need a second step
  afterwards.
- **Convention only,** the host's client simply not calling these
  routes: whoever holds a sign-in can.
- **A setting per route:** half of an operation could be closed (making
  agents, but not removing them), and every route would need its own
  test for both states. Kinds close what belongs together.
- **Any host managing everything, without a setting:** a host that only
  sends triggers would close an installation's API.
- **A host route for a session's messages, to stop a team's runs:** a
  person's message would pass through the host, and answers and decided
  approvals would start runs all the same. The hold stops every start
  in one place.
- **One hold that either side sets and lifts:** the host's next push
  would lift a hold an installation admin set to look into a team, and
  an admin's lift would undo the host's rule until the host set it again.

## Consequences

- A leaked host credential, where the host manages agents, makes and
  removes agents in every team, beside sending work to them. A workload
  identity keeps that window under an hour; the configuration reference
  recommends it over a bearer token.
- Without a host, or without the setting, nothing changes: people make
  agents, start sessions and manage their teams through the API.
- [ADR 0006](0006-the-host.md)'s powers grow by three: the agents of
  every team under `agents` (its fifth power ended at the host's own
  agents), its own hold of a team beside its credit, and a trigger's
  message.
- A client reads `GET /me` and hides what the host manages, as it hides
  team creation today.
- `docs/configuration.md` gains `HOST_MANAGES`; requirements 0003, 0004
  and 0005 gain the refusals, each with its test.
