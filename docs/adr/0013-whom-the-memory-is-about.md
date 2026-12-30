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
   its kind that the server neither checks nor knows. The id is unique in
   the team whatever the kind, since a name found in a text comes with ids
   alone. What nobody can see
   in a name, a soft hyphen in a mail's header say, is left out of it: it
   would make one name two. The host makes the
   ids and knows what they stand for. A subject marked as a topic, a
   project say, is something a fact can be about beside people: it links
   facts and holds none back, nobody is asked about one, and the server
   adds those of the session that stand in a statement.
3. **The host names its subjects** beside a tool's answer
   (`fairlead/subjects`) and in a trigger (`subjects`), checked as data,
   all or none. No other connection's word counts: whoever could name a
   subject could file a statement under anybody. It names as well whom it
   cannot tell: a name with somebody unclear behind it, or that it cannot
   say whom an answer names at all.
4. **What a name stands for is kept per session**, sealed. One subject:
   settled. None: a person is asked. Two, or one
   beside a person's *not known*: not clear, asked at every call, since the
   next one may mean the other.
   Nothing settled in one session counts in another.
   **A person's answer settles a name only together with a text it is
   about**, one the agent had read and in which the host says that the name
   is unclear. For the next text the host says so again, and a person is
   asked again. Where the host says nothing of a name, "Vogt" in a comment
   say, the server does not know in which texts it stands: an answer kept
   for the session would file what the next comment says about another Vogt
   under the first. So such an answer holds for its call alone. So
   it is with a text of which nobody can say whom it names: it need not hold
   the name, so no answer is about it. Where texts can
   only mean the one a person names, by the host's word, one answer is about
   them all: it says no more of them than the host's own certain word would,
   and unsettles as little where a text names somebody else of whom the host
   says nothing more, a mailbox or an author say. Not beside a text that has
   the name, or one with the same last word, and may mean another. An answer about no text is
   remembered only as one more whom the name may be, which can add a
   question and never leave one out. A fact out of the memory is no more: it says
   whom it is about, not whom the next text means by the name.
   **Somebody unclear unsettles a name.** One mail settles it by its
   sender's address, the next has the same name beside an address nobody
   knows. Were that not said, the name would stay settled, and what is
   learned from the second mail would be saved about the first one's
   sender. So the name is asked about, in whichever order the two came: the
   unclear one may be somebody else. Where the name stood for nobody before
   and the agent had read of one unclear one, a person's answer is about
   that one, which does not ask twice. Otherwise the answer does not say
   which text the statement came from, for an agent writes "Ada Weber" for
   the "A. Weber" of another mail too. With several unclear ones it may be
   any of them, whatever name each has, unless the host says of both whom
   they may mean and they have nobody in common. Where the name, a longer or
   shorter one, or somebody the text may mean was settled before, it may be
   an earlier text, and so where the person answered is one the session
   knows by another name, or one whom another unclear text may mean, by
   any id they have. And a text that can only mean others is not the
   one. Nor does the agent's own word say it. So the answer holds for that call alone, and every next
   one is asked about: rather a question too many than a statement about the
   wrong one. That the host cannot say whom an answer names, and a list that is
   none, may conceal another of any name, so it unsettles them all.
   The host may know one alone of a name that stands in a text, and still
   the text may mean another: a person said in this session that the name is
   somebody's whom the host does not have by it. The host does not know of
   that answer, so it says whom it knows by the name, one or several, and
   this server compares: only where the name stands for just these is it
   clear.
   A name is its words, whatever their case and punctuation: an agent
   writes "Mr Weber" for "Mr. Weber", so where these are two people the ids
   tell them apart and not the point, and a person is asked. "C++" and "C#"
   are one name too, so a host names them in every text that has them.
   A name in a text may be written longer elsewhere, "Dr. Ada Weber" for
   "Ada Weber". Whoever is unclear by the shorter is unclear by the longer.
   So it is the other way round, for an agent leaves titles out. Not by one
   word alone, or a company "Weber" would unsettle everybody of that family.
   And agents write full names where a text has "Mrs Weber", "A. Weber" or
   a file's name. What those have in common with "Ada Weber" this server
   does not judge: likeness settles nothing, and unsettles nothing either.
   The host says who may be meant, and where the one a name stands for is
   among them, with others, the name is unclear. "Weber, Ada" alone is
   taken for "Ada Weber" here, for it is the same name.
   **What the agent had not read, it cannot have meant.** A call is written
   in one step with others, and the answer to the first may name another of
   the same name; a trigger may do so while a tool runs or a person thinks
   about a question. If that settled the name, a statement about one, whom
   nobody had settled, would be saved about the other, whom the agent had
   never heard of. So each step keeps what was known when it was asked for,
   and whoever the host names later is somebody unclear to its calls. And
   names are kept in one write with the text that brought them: a server
   that stops between the two would leave a name settled by what no agent
   read.
   **What comes without the host's word is asked about.** A fact out of the
   memory brings the ids of its people, and the session keeps them, but they
   settle no name. A document's opening, a person's message, the
   coordinator's words, an error text and an answer or a trigger beside
   which the host left them out bring names alone. The host is asked whom
   these may mean, and where that can be another than the one a name stands
   for, it is somebody unclear once more. The host is told that
   the agent reads the text: a word it may leave out of a statement, a short
   name say, it must not leave out there. That is so in each text anew: in
   one message a person means the customer, in the next the neighbour,
   maybe in the same words, and what was answered for the first says nothing
   of the second. In a chat where two people of one name are known, a person
   is therefore asked again after each new message that names them, when
   something is to be saved.
   The host is not shown what a team's own connection says, and the
   coordinator's words may repeat it. Unless they draw on the host's objects
   alone they are not sent, and may name anybody.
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
   that is gone is not settled any more, and its name is asked about at each
   call from then on: a person's answer since may be about another text than
   the one that has whoever is gone.
8. **Both calls say whom they are about.** `recall` finds facts about those
   it names and facts about nobody, never somebody else's, and that before
   anything is ranked: a fact about another of the same name is not found
   at all, not found further down. A run's start recalls about the subjects
   of its triggers and asks nobody, for no work should wait for a memory
   nobody asked for. So it leaves out every name that stands for two in the
   session or has somebody unclear beside: read in one breath with the
   work, the facts about one would be taken for the other's.
   A fact is often about two: the one asked for, and somebody whose name
   stands for another in this work, or may. The agent reads names alone and
   would take that one for the one it knows. Such a fact is left out, and
   the agent is told how many were, never whom.
9. **A statement names nobody it does not list.** Listed names would settle
   little if the text could speak of a third: the fact would come back
   whenever the listed one is asked about. The names of the session are
   looked for in the text, the host says which names it
   knows stand there, and the model that judges whether a statement
   is known says whether it names somebody else. Each refuses it, and
   the agent hears that it left somebody out, never whom. A name of one word
   may be a word and no name there, "May" say: then it hears which word of
   its own it was, and lists the person or writes it differently. Where the
   host says that a name in the text may be two of the session, whom the
   session knows by different spellings, a person is asked which, unless
   both are listed: the statement is about both then.
   A statement that lists nobody and says "she" is about somebody all the
   same, and would be told to everybody who asks about anybody. It is
   refused by the word alone, in English and German, and no person is asked:
   the agent knows whom it read of. "They" and the German "sie" may be a
   thing; the agent writes it out then.
10. **Documents count as facts do.** One of which nobody says whom it is
    about is not hidden, since it may be what the work needs, but comes
    apart, as *not assigned to anyone*, and the agent is told to save
    nothing from it before that is settled.
11. **A personal agent's note is settled in the run**, by its owner, while
    they know what the work was about; the host is asked again when the
    note is handed over. An edit may take a name out, and with it whom the
    note is about, but may name nobody new, neither whom the host finds in
    it nor anybody of the session, nor take out everybody: what was learned
    about one person would then be told as true of anybody.
12. **People repair what was filed wrongly.** They read whom each fact is
    about, and the space's admins file one under another subject. Only on
    the statements they were shown, as every other decision. The old one
    goes with every id the host says means it, and what would leave a
    fact's statements about different subjects changes nothing: a fact is
    moved whole or not at all. The host is asked for no agent then: none
    asks, and the one that saved the fact may be gone.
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
- **An answer for the session where the host said nothing of the name:** it
  asks once, and saves about the first whatever a later text says of
  another of the name.
- **An answer for every later text in which the name may stand for the same
  two:** the question would be asked less often, and the first message that
  means the other would be saved about the one.
- **Leaving out whom the host cannot tell:** the server would take its
  silence for the word that there is nobody else.
- **Showing the agent the candidates to choose from:** it would guess, and
  read of people its work has nothing to do with.
- **Settling a call's names by all that is known when it runs:** it would
  be about whom the server had heard of, not whom the agent meant.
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
  asked. A name in a text of which it says nothing costs a question at every
  statement and every look-up; said to be unclear, with whom it may be, one
  for the text where the name stood for nobody before.
- An installation whose host has no word on subjects has a memory of what
  is about nobody only.
- Every call that names somebody costs requests at the host, and while the
  host is away agents work without the memory.
- A host that often cannot say whom its answers name makes people answer
  again for names they know. Where it was silent once in a session, or
  could not say once, every name of the session is asked about at each
  statement and look-up from then on: what was not said may be anywhere.
- Every message, passed-on work and document of a recall that an agent with
  a memory reads costs a request at the host, and its text goes there
  ([ADR 0006](0006-the-host.md) says which).
- After work or an answer from the coordinator that drew on anything but the
  host's objects, every name of the session is asked about at each statement
  and look-up from then on. Such words need not hold the name at all, and a
  host that names everybody in its own texts does not change it.
- Known limit: whom a team's own connection names in its answers nobody
  says, and the host is not shown them, so a name settled before stays
  settled there. The same holds for an agent's own instructions.
- Known limit: where a topic and a company have one name, or differ in
  punctuation alone, a statement about the company is refused until the host
  has named the company in the session. A statement that has two of one name
  and lists one is saved about that one, after a question; the agent does not
  hear of the other.
- Known limit: of a recalled fact only those it is filed under are kept, not a
  name in its words that the host did not name when it was saved.
- Known limit: a name written another way unsettles one only where the host
  says whom it may be. Beside a sender nobody knows, "A. Weber" leaves
  "Ada Weber" settled, and so does an "A. Weber" of whom the host says that
  it is another, or may only be others: an agent that writes "Ada Weber" for
  that one saves it about the first. The test that draws sessions at random
  (SU30) sets these cases aside, and they are common in it: it proves
  nothing about this limit. And a longer name that is settled does not
  unsettle the shorter: of "Ada Weber", where "Dr. Ada Weber" is another, the host
  has to say that the name may be both.
- Known limit: a name the host names in one text of a session, and says
  nothing about in another, is settled by the first, or by an answer about
  the first, for both: this server does not know that the second has it,
  with other punctuation maybe.
  And an answer to a statement from the second may be taken to be about the
  first.
  SU30 sets these cases aside. Only a host that names every name it knows
  of in its texts, short ones as well, closes this.
- Known limit: of a statement about nobody the server sees a pronoun, not a
  role ("the customer pays cash only"), not another language, nor "it", the
  German "sein", and "whose", "dessen", "deren" or "denen".
- Known limit: a name the host says one alone can bear may still mean
  somebody it does not have, or has separated since: two were one there when
  the agent read a text about each, both texts say the one id, and are not
  read again. One answer covers all such texts, and later ones are not asked
  about.
- Two whose last word is the same, "Mrs Weber" beside "Ada Weber", keep one
  answer from covering all such texts, where the host does not say whom the
  one may be. The last word of a company is often its legal form, which this
  server does not know: beside a "Miller GmbH" like that people are asked
  about "Weber GmbH" at each statement. With an `among` of others alone they are not.
- Known limit: where a fact or an answer brought another spelling of
  somebody, "A. Weber" for "Ada Weber", a statement that has both and lists
  one is refused, for the second may be another. The agent lists both, or
  writes one way.
- Known limit: a session open since before facts settled no name goes on
  taking a name from a fact it recalled then as settled, for what it kept
  looks like the host's word.
- Known limit: the texts of one mail are one, so where it names two people
  of one name that stood for nobody before, an answer about the one is taken
  for the other as well.
- Two that are written differently and have one name but for the comma, a
  firm "James, Walker" and a person "Walker James", cannot be in one
  statement: the agent has to make one for each. So it is with two names
  that differ in punctuation, and with one written
  both ways, unless both were settled as that one.
- Known limit: one whom the host has twice and has not joined is two here.
  An answer that gives the one of the two a text does not have is taken to
  be about another text.
- Known limit: a list of whom an unclear name may be that leaves out the
  right one is false information from the host, and an answer can then cover
  a text about that one.
- Known limit: a note about somebody under a name that a deleted one had too
  can be refused in an edit that writes the name another way. As the note
  lists it, it can be shared.
- Where an agent reads several mails, documents, or a task and its comments,
  with an unclear name, not the same one either, that may mean several or of
  whom the host does not say whom, before it saves anything, or a single one after the name was
  settled, people are asked at each statement about it from then on.
- The names a session settled are kept as long as its transcripts.
- What the host does not know and the judging model misses can still stand
  unlisted in a statement. It is then filed under whom the agent listed, or
  as anybody's where it listed nobody.
- Known limit: a name is found in a text in whole words, one of several
  words whatever their case, one of a single word as written. In "VOGT",
  "Vogts" and "Vogt, Karl" this server finds neither "Vogt" nor "Karl Vogt"
  left out of a statement's list; the host or the judging model may.
- Known limit: a statement with a common word that is also somebody's name
  is refused until the agent lists that person or finds another word.
- Known limit: the host knows one K. Vogt, and a person writes of another,
  whom it does not know. Nobody can tell this server that they are two, and
  what is learned is saved about the first.
- A note whose subject the host has deleted by the time it is handed over is
  dropped: nobody is left it could be about.
