# ADR 0006: A host trusted for every team

- Status: **accepted**, built.
- Requirements: [0002](../requirements/0002-hosting-and-keys.md),
  [0004](../requirements/0004-agents-sessions-connections.md),
  [0006](../requirements/0006-instance-models-and-credit.md).
- Amends [ADR 0002](0002-one-container.md) §6.
- Amended by [ADR 0013](0013-whom-the-memory-is-about.md) (what the host is
  asked and sent), [ADR 0009](0009-agents-in-the-directory.md) and
  [ADR 0010](0010-what-a-host-manages.md) (both proposed): the host names
  every agent of its teams, holds a team (its own hold, beside an
  installation admin's manual one), starts a person's session with
  their first message, and takes over the kinds an installation lists.

## Context

The server is often installed beside one product that holds the teams'
work: their tasks, mail and calendars. That product sends the server its
work, serves the agents' tools, and wants to hear when an agent asks
something. It shares the server's database and directory, so its teams
are the server's teams. Configuring a sender credential, a connection and
a webhook again for each team would repeat, per team, what the
installation already knows.

## Decision

1. **An installation may name one host** in its configuration. The host
   is trusted for every team of the installation, and only for these
   things:
   - **sending triggers** for any team, admitted by the host's own
     credential: a token of a configured OIDC issuer for a configured
     audience and subject (a workload identity, which expires within the
     hour), or a configured bearer token. A trigger's body is data for the
     agent, in the untrusted envelope; the instruction a trigger may carry
     is the text a person of the team set for that work at the host, which
     the agent reads outside the envelope as theirs;
   - **the host connection**, one MCP service every team's agents reach
     with the server's own sign-in, bound to the run
     ([ADR 0001](0001-architecture.md) §2), without a connection per team;
   - **the host webhook**, where the server announces every team's new
     and answered questions and a run that waits or ends, by ids and kinds
     only, signed or carrying an identity token. A question's text and its
     answer never leave through it: the people who may read them do so
     through the API with their own sign-in;
   - **saying whom the memory is about**, where the installation has a
     memory service and names the host's address for it
     ([ADR 0013](0013-whom-the-memory-is-about.md)). It is asked which ids
     still stand for somebody, and which names it knows stand in a text.
     For that it is sent what an agent is about to read that comes without
     whom it names: persons' messages and their answers to an agent, a
     personal agent's session included, the coordinator's words, the names
     and openings of the documents a recall found, and the host's own
     errors, answers and triggers that leave it out; and the statement an
     agent is about to save, or its owner's edit of one. Only the host knows
     whether a name in them may be two of its people, and a name taken for
     the wrong one files what is learned under somebody else. A team
     connection's answers and errors are not sent, and the coordinator's
     words only where they draw on the host's own objects alone;
   - **a team's credit** for instance models: its monthly budget and
     prepaid grants ([ADR 0007](0007-instance-models-and-credit.md)),
     never an override or a correction, which are an installation
     admin's;
   - **speaking for its own agents**, those that run at the host and not
     here ([ADR 0005](0005-coordinators-summaries-memory.md) §3), by the
     same credential as its triggers: taking or declining the hand-overs
     the coordinator parked with them, and recalling as them. The host
     already decides what any agent may read (its source check), so it
     learns through these only what the in-hand rule and recall pass to
     the agent it names;
   - **choosing and asking the model of a space's memory**
     ([ADR 0012](0012-a-memory-service.md), rule 11): each question is
     paid for by the space, as its runs are;
   - **naming every agent of its teams**, its own and those run here
     ([ADR 0009](0009-agents-in-the-directory.md), rule 5);
   - **its own hold of a team**, beside its credit: while set, no run of
     the team starts. An installation admin's manual hold is not the
     host's to lift ([ADR 0010](0010-what-a-host-manages.md), rule 6);
   - **what it manages**, where the installation lists it
     ([ADR 0010](0010-what-a-host-manages.md)): starting a person's
     session by a trigger that carries their first message, and a space's
     coordinator setting, both with this same credential; making,
     renaming and removing agents, the directory's writes and a team's
     connections are then no longer people's through the API.
2. **Every trigger still names its team and agent,** and the server checks
   both: the agent is in that team and working there, a session it names
   is that agent's, owners it names are members. The host chooses which
   team's work it sends, never what an agent may do: grants stay the
   services'.
3. **Senders, connections and destinations are ports.** The host is one
   adapter of each. A credential per team for other senders, connections
   per team and a webhook per team are further adapters of the same ports,
   added later without changing the callers.
4. **A host is optional.** Without one the server runs on its own: people
   start sessions through the API, and teams configure their own
   connections.
5. **A host on the same database reads four views, nothing else.** The
   server's migrations add `agent_server.host_runs` (a run's id, team,
   agent, state, slice end and latest step: what admitting a call as the
   run takes; and its session, to address a trigger to it),
   `agent_server.host_agents` (the id and team of the agents this server
   runs, each space's coordinator and its memory's model marked; owner
   and removal are read in
   `directory.agents`, [ADR 0009](0009-agents-in-the-directory.md)) and
   `agent_server.host_credit` (per team with credit or a hold: the
   monthly budget, threshold and largest grant the host set, the prepaid
   balance, and whether the host's hold and the manual hold are set). The
   installation grants the host's role `SELECT` on them alone. A view
   reads as its owner, so across teams, and holds no content column: no
   transcript, summary, question or setting. The host reads the current
   row at every check, with no cache and no call to the server. It
   compares `host_credit` with what it would push before it pushes a
   team's credit or hold, and reads the prepaid balance there: the server
   is called only for a change, so an installation that scales it to zero
   is not woken to be told what it holds already. The server never
   reads anything of the host's.
   A fourth view, `agent_server.host_next_work`, says when the server next
   has work (one row, `due_at`). On a platform that stops a server nobody
   calls, the host calls it while that time is past, and only then, so an
   idle server sleeps, a stopped one wakes, and a working one is seldom cut
   off. A call a minute does not promise that: where a cut-off run may not
   wait for the next call, the server is kept running all the time. What counts as work is
   the server's to say; the host compares a time.

## Rejected

- **A sender credential per team for the host:** the same trust, set up
  once for every team, with nothing gained.
- **The host's connection configured by each team:** a team admin choosing
  the address would receive the server's own token. The host connection's
  address is the installation's.
- **A read of runs and agents over HTTP:** a credential and an endpoint for
  what the shared database already answers, and a cache whose staleness
  would admit a stopped run.
- **Pushing credit and holds on a timer without comparing:** every push
  is a call, and on an installation that scales the server to zero, a
  start, to store what it already holds.
- **The server reading the host's own records** to learn a team's
  credit or hold: the server would depend on another product's tables.
  The host keeps them and pushes what changed.
- **The host working out from `host_runs` when to call:** it would call for
  runs that cannot go on (a held team's, a paused agent's, one without
  credit) for as long as they wait, and miss a coordinator's.
- **The server calling its own address while it works:** nothing would wake
  it for a run whose process was stopped, or for what falls due while it
  sleeps.
- **Grants on the tables themselves:** the host would read transcripts,
  sealed or not, and every setting; row-level security cannot hide columns.
- **A host that answers questions or acts as a person:** it would be a
  credential that reads and answers every team's sessions. People answer
  with their own sign-in; what a host manages it does with its own
  credential, naming only the people it needs
  ([ADR 0010](0010-what-a-host-manages.md), rule 5).
- **A team's admins naming the host's agents with their own sign-in:**
  every agent the host lets in would need a person to repeat it here, and
  one removed at the host would linger until someone did; the host knows
  them already and speaks for them on every call.

## Consequences

- A leaked host credential sends work to every team, with an instruction
  its agents read as a person's of the team, and holds it; where
  the host manages agents, it makes and removes agents in every team. A workload identity
  keeps that window under an hour; a bearer token lasts until it is
  changed, so the configuration reference recommends the identity.
- The host reads a parked hand-over's need, after the in-hand rule, and
  the memory, as the agent it names: a leaked host credential reads
  them for every team's agents of the host.
- The host may name a second, narrower credential, its agent caller, for
  the part of it that serves its agents' tool calls: it lists, takes and
  declines their parked hand-overs and recalls as them, and nothing else.
  The host's own credential then stays with the part that sends triggers
  and names agents; a leaked agent caller reads what the host's agents
  could read but starts no work and names no agent.
- With a memory service the host reads what people write to agents, a
  personal agent's owner included. An installation that does not want that
  leaves its address for subjects out, and its memory is then about nobody.
- The host webhook learns that a team's question was asked or answered,
  and by which agent in which session, never what was asked: a host shows
  the questions to people by reading the API as them, so only the
  session's owners read the text.
- The views are a contract: their columns change only by a new migration,
  and a host's checks follow.
- A host that compares before it pushes depends on the view's row being
  current: a missing row is a team with no budget, nothing prepaid and
  not held, which is what the server assumes too.
