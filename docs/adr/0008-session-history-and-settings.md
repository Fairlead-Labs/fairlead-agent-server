# ADR 0008: A session's history, built at read time, and session settings

- Status: **accepted**, built.
- Requirement: [0004](../requirements/0004-agents-sessions-connections.md)
  (*Session settings*, *Who acted*, *A session's history*, *The sessions
  list*); [0001](../requirements/0001-runs.md) (*Transcripts*).
- Amends [ADR 0001](0001-architecture.md) §3: a sealed transcript is
  returned by an API in one form, a session's history.

## Context

People who read a session see its state, its runs, the last result and the
latest summary, but not what happened in between: what the agent wrote,
which tools it called, who answered what. That story is in the sealed
transcripts, which until now only the runner opened. Showing it raises
three questions: what of a transcript a reader may see, who decides that,
and how a long session is read without opening every transcript at once.
A personal agent's sessions raise a fourth: whether the rest of the team
reads them at all.

## Decision

1. **The history is built at read time** from what is stored: the
   session's activity, its triggers, runs, steps, questions and results,
   and the runs' transcripts, opened under the team's key in the server.
   There is no second copy of the conversation.
2. **Only the story, never the machinery.** Items are people's messages,
   the agent's own text, its tool calls, questions with their answers and
   results. Never the system prompt, the playbooks, a summary's
   instruction, reasoning state, or a host trigger's body: a host trigger
   is shown by its event name, its body being the host's data for the
   agent. A question to the owners is its question item, not a tool call.
3. **Tool details by setting.** A tool call is shown by name. Its input
   and answer, bounded (2,000 and 4,000 characters), only where the
   session setting `toolDetails` lets the reader see them: nobody
   (`names`, the default), every reader (`team`), or the agent's owner
   (`owners`): a personal agent's owner alone, the whole team for a team
   agent. A session's named owners decide who answers its questions, not
   who reads its tools. A tool's answer is what a service
   showed the agent, which a reader may not see at the service.
4. **Settings: an installation default, a team override while allowed.**
   Each setting has a default and `teamOverride` the installation holds,
   in an installation table outside team scope (like its instance models),
   changed by installation admins only. A team's admins override a setting
   in a team table under row-level security while the installation allows
   it; an override stored while it does not is kept and not applied, so
   allowing it again restores the team's choice. A number is then a
   ceiling instead: a team or an agent may still stay below the
   installation's number, since a lower number takes nothing the
   installation meant to withhold. A further setting is one
   more entry in the table of known settings. A setting is one of a list
   of values or a whole number in a range; an agent's cap of active
   sessions is one (`maxActiveSessions`), which an agent may replace with
   its own number, up to the installation's while teams may not change it.
5. **A personal agent's sessions are its owner's alone**, unless a team
   opens them to its members (`personalSessions`, by default `owner`: such
   an agent reads its owner's own things, and what of them reaches the
   team is the owner's to say). Everyone else, a team's admins included,
   gets `404`, as for a session that does not exist, and the list and its
   counts leave them out. The host's triggers are not affected: the host
   is trusted for every team ([ADR 0006](0006-the-host.md)). A personal
   agent's session has exactly its owner as owner, and those owners are
   fixed, so this rule and the questions' addressee never disagree.
6. **Who acted is a fact table.** Starting, messages, answers, stopping,
   closing, owner changes and a host's decisions are recorded with who,
   what and when, never content. They are kept beyond the transcripts'
   retention and kept as long as their session.
7. **Paging by keys, newest page first.** Each item has a key (its time,
   a rank for what usually comes first at one time, its order among its
   kind, its id); a cursor is the oldest key of a page. Transcripts are
   opened newest run first, and only while their run's items can still be
   on the page.
8. **Labels for listing.** The host's title, project and task are plain
   columns on the session, set by the latest trigger naming them, never
   sent to the model.

## Rejected

- **A display copy of the conversation** written beside the transcript: a
  second store of the same content, sealed and purged twice, which can
  drift from what the agent saw.
- **The transcript as it is:** it holds the system prompt, playbooks,
  provider state and the triggers' wrapped bodies, none of which is the
  reader's.
- **Tool details always shown, or never:** always would show a service's
  answers to team members the service does not show them; never would hide
  what an agent did from the people answerable for it.
- **Settings per team only:** an installation could not hold a rule for
  every team. **Per agent or per session:** more places to look for one
  rule; a further scope can be added when needed.
- **Offset paging:** a growing session shifts every page.
- **`403` for a hidden session:** it tells others that a session exists.
- **Activity derived from triggers and questions:** misses stops, closes,
  owner changes and decisions made at the host, and those records' bodies
  are purged.
- **Labels in the trigger body:** the body is the agent's data and sealed;
  the list must filter and search them.

## Consequences

- A history page costs opening the transcripts of the runs it shows.
- Transcripts are returned through one API read, to readers of the
  session; never logged and never in an event.
- Within one millisecond, items are ordered by kind; a run's result and
  the next run made in the same millisecond may swap.
- A runner question's text names the call it is about, input included; it
  is shown to every reader of the session, whatever `toolDetails` says.
