# ADR 0013: Whom the memory is about

- Status: **accepted**.
- Amends: [ADR 0012](0012-a-memory-service.md) (what `recall` and
  `remember` take, what a personal agent's owner may edit),
  [ADR 0006](0006-the-host.md) (what the host is asked).
- Requirements: [0005](../requirements/0005-coordinators-and-memory.md),
  *Subjects*; [0004](../requirements/0004-agents-sessions-connections.md),
  *Work intake*.

## Context

A space's memory holds facts about people and companies. Two of them may
share a name, and one may be written in several ways. A memory that goes
by names files what was learned about one under the other, and tells the
next agent so as if it were true: an offer goes out on somebody else's
terms, or tells one customer about another. Nobody notices, since the
fact reads right.

A model cannot repair that. It guesses from the text it reads, that text
is written by strangers, and a wrong guess looks like a right one.

## Decision

1. **Nothing is read or saved about somebody before it is settled who that
   is.** The host settles it, by giving the name with an id, or a person
   does. Never the model, and never the likeness of two names.
2. **A subject is an opaque id with the name as written**, and a word for
   its kind that the server neither checks nor knows. The host makes the
   ids and knows what they stand for. A subject marked as a topic, a
   project say, is something a fact can be about beside people: it links
   facts and holds none back, nobody is asked about one, and the server
   adds those of the session that stand in a statement.
3. **The host names its subjects** beside a tool's answer
   (`fairlead/subjects`) and in a trigger (`subjects`), checked as data,
   all or none. No other connection's word counts: whoever could name a
   subject could file a statement under anybody.
4. **What a name stands for is kept per session**, sealed. One subject:
   settled. None: a person is asked, once for the session. Two, or one
   beside a person's *not known*: not clear, asked at every call, and the
   answer holds for that call alone, since the next one may mean the other.
   Nothing settled in one session counts in another.
5. **The server asks, not the agent.** The question has a kind of its own
   (`subject`), names the name, the call and its text, and what the name
   stands for in the session already. The run waits, and the call is made
   again once a person answered with a subject or with *not known*. No tool
   of the agent raises or answers one, and an id or address it writes is a
   name like any other.
6. **Whoever may read the session answers.** Who a customer is, is known to
   whoever works with them, not only to the session's owners. A personal
   agent's session is its owner's alone, and so is the question.
7. **The host's word is asked anew before every call of the memory**:
   whether each subject is still there for this team, and which ids stand
   for it now, for two that were found to be one are joined at the host. One
   that is gone is not settled any more, and is asked about again.
8. **Both calls say whom they are about.** `recall` finds facts about those
   it names and facts about nobody, never somebody else's, and that before
   anything is ranked: a fact about another of the same name is not found
   at all, not found further down. A run's start recalls about the subjects
   of its triggers and asks nobody, for no work should wait for a memory
   nobody asked for.
9. **A statement names nobody it does not list.** Listed names would settle
   little if the text could speak of a third: the fact would come back
   whenever the listed one is asked about. The host says which names it
   knows stand in the text, and the model that judges whether a statement
   is known says whether it names somebody else. Either refuses it, and
   the agent hears that it left somebody out, never whom.
10. **Documents count as facts do.** One of which nobody says whom it is
    about is not hidden, since it may be what the work needs, but comes
    apart, as *not assigned to anyone*, and the agent is told to save
    nothing from it before that is settled.
11. **A personal agent's note is settled in the run**, by its owner, while
    they know what the work was about; the host is asked again when the
    note is handed over. An edit may take a name out, and with it whom the
    note is about, but may name nobody new, nor take out everybody: what
    was learned about one person would then be told as true of anybody.
12. **People repair what was filed wrongly.** They read whom each fact is
    about, and the space's admins file one under another subject. Only on
    the statements they were shown, as every other decision.
13. **Everything fails closed.** Without the host's word, or while it does
    not answer, nothing is read or saved about anybody, and nobody is
    asked: an answer could not be checked. What is about nobody is still
    found and saved.
14. **The agent sees no id.** It names people as its text does and hears
    whether that worked. An id in its text could be repeated to anybody it
    writes to, and would invite it to settle a name by one.

## Rejected

- **The agent asking with `ask_person`:** it would have to know that it
  does not know, and would write down an answer in words, which is a name
  again.
- **The host matching names itself, the nearest one winning:** likeness is
  what mixes two people up.
- **An answer for the whole space, or for good:** a name means somebody
  else in the next piece of work.
- **An answer for the session where a name stands for two:** the second
  one's facts would go to the first.
- **Showing the agent the candidates to choose from:** it would guess, and
  read of people its work has nothing to do with.
- **Saving under the bare name and settling later:** until then the fact
  would be recalled as anybody's.
- **Recall over everything, each fact with its names for the model to tell
  apart:** the names are what is alike.
- **Taking a name found in the text into the list by the server's own
  hand:** the agent said whom it meant; what it left out is a sign that
  the statement is not what it thinks.

## Consequences

- An agent's work may wait for a person where the host does not name whom
  its text is about. The better the host names its subjects, the less is
  asked.
- An installation whose host has no word on subjects has a memory of what
  is about nobody only.
- Every call that names somebody costs requests at the host, and while the
  host is away agents work without the memory.
- The names a session settled are kept as long as its transcripts.
- What the host does not know and the judging model misses can still stand
  unlisted in a statement. It is then filed under whom the agent listed,
  never under the other.
- A note whose subject the host has deleted by the time it is handed over is
  dropped: nobody is left it could be about.
