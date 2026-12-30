import { inTeam, type SqlDatabase, type TransactionalSqlDatabase } from "./db/sql-database.js";
import type { SealedValue, TeamSealer } from "./keys.js";
import { ENTRY_TEXT_MAX, pronounIn, saveStatement, STATEMENT_SOURCES_MAX, type Learned, type MemoryService } from "./memory-service.js";
import { isHostSource, sourcesOfSession, uniqueSources, type HostSource, type Source, type SourceCheck } from "./sources.js";
import type { RunStore, Session } from "./store.js";
import { heldOf, holds, lookedAt, nameKey, namesOnly, settlementsOf, standsAmong, subjectsOf, type HostSubjects, type Settlement, type Subject, type SubjectRef } from "./subjects.js";

/**
 * What a personal agent learned (requirement 0005, *A personal agent's
 * notes*; ADR 0012 §2), with a memory service. Work that drew on what is the
 * team's alone saves as a team's agent does. Any other may hold what its
 * owner told the agent or what only they can read: its notes wait here,
 * sealed, for the owner alone, who shares, edits or discards each; not
 * answered in 7 days they are dropped. A shared note, kept until then as
 * long as the team keeps anything, goes to the service as
 * its owner's word (`person:<user>`), free of what was personal and of the
 * agent that read it, still under the team's own sources; then its row goes.
 * Whom a note is about was settled when it was made (ADR 0013); the host is
 * asked again who that is by now when the note is handed over.
 */

const DAY_MS = 86_400_000;
/** A note its owner has not answered in this many days is dropped. */
export const NOTE_DAYS = 7;
/** When a shared note the service did not take is due again: after 10 minutes, twice as long for each try before that paid a model for nothing, 5 hours 20 minutes at most. */
const NEXT_TRY = "tried_at + interval '10 minutes' * power(2, least(paid_tries, 5))";
/** Handed over per pass and team, one after another. */
const PER_PASS = 5;

/** A note waiting for its owner, `n` its number in its session's list: free again once the note is gone, so an answer names `id`. */
interface Waiting {
  id: string;
  sessionId: string;
  agentId: string;
  origin: string;
  n: number;
  note: SealedValue;
  sources: Source[];
  createdAt: string;
}
type Row = Record<string, unknown>;
const iso = (value: unknown) => new Date(value as string | Date).toISOString();
/**
 * One model call for a shared note, charged as the session's agent's: the
 * answer's text; `false` when no call was made now (the agent may not run,
 * its model or credit is not available): tried again, not counted;
 * undefined when the call failed (an outage), "" when it was paid for in
 * vain (an answer refused, cut off, unknown or too late): tried again,
 * counted; null when it never can be made (the agent gone or without a
 * model, a request the provider refused as such).
 */
export type NoteCall = (teamId: string, sessionId: string, system: string, text: string) => Promise<string | false | undefined | null>;
/** `unlisted`: shared before, and the service found that it names somebody it is not about. */
interface Note extends Learned<Subject> {
  unlisted?: true;
}
/** The note in its owner's words, without the names they took out of it: one edited out is not to be saved beside them. Its last day as they say, else its own. */
const reworded = ({ unlisted: _unlisted, ...note }: Note, text: string, until = note.until): Note => ({ ...note, text, until, about: note.about.filter(({ name }) => holds(text, name) || !holds(note.text, name)) });
const people = ({ about }: Note) => about.filter((one) => !one.topic);

export function createNotes({
  db, runs, sealer, service, check, subjects, now = () => new Date(), log = (line) => console.error(line),
}: {
  db: TransactionalSqlDatabase;
  runs: RunStore;
  sealer: TeamSealer;
  service: MemoryService;
  /** The host's word on whose its objects are. */
  check: Pick<SourceCheck, "owners">;
  /** The host's word on whom the notes are about; without it none about anybody is handed over. */
  subjects?: HostSubjects;
  now?: () => Date;
  /** A content-free operator line. */
  log?: (line: string) => void;
}) {
  const tx = <T>(teamId: string, work: (tx: SqlDatabase) => Promise<T>) => inTeam(db, teamId, work);
  /** A note made before this waits no more. */
  const cutoff = (retentionDays: number) => new Date(now().getTime() - Math.min(NOTE_DAYS, retentionDays) * DAY_MS).toISOString();

  /** Whose the host's objects among these are, by object; undefined when the host did not say. */
  async function ownersOf(teamId: string, agentId: string, sources: readonly Source[]): Promise<((source: HostSource) => "team" | "person" | null) | undefined> {
    const host = sources.filter(isHostSource);
    const owners = host.length > 0 ? await check.owners(teamId, agentId, host) : [];
    if (!owners) return undefined;
    const of = new Map(host.map((source, i) => [JSON.stringify([source.feature, source.kind, source.id]), owners[i]!]));
    return (source) => of.get(JSON.stringify([source.feature, source.kind, source.id])) ?? null;
  }

  const seal = (teamId: string, note: Note) => sealer.seal(teamId, "memory-proposal", JSON.stringify(note));
  /** A note as it was made; undefined for one that names somebody without saying who that is, as an earlier version kept them: nobody can share it. */
  async function opened(teamId: string, sealed: SealedValue): Promise<Note | undefined> {
    const note = JSON.parse(await sealer.open(teamId, "memory-proposal", sealed)) as Note;
    return subjectsOf(note.about) ? note : undefined;
  }
  /** Whom a note is about as the host has them now, null for one not there; undefined when it did not say. */
  const current = async (teamId: string, agentId: string | undefined, about: readonly Subject[]) => (about.length === 0 ? [] : await subjects?.lookup(teamId, agentId, about));

  /** Whether a note names nobody else of its session, by what was settled there; undefined when the host did not say who they are by now. */
  async function namesNobodyElse(teamId: string, agentId: string | undefined, { text, about }: Note, settlements: readonly Settlement[], people: readonly SubjectRef[]): Promise<boolean | undefined> {
    const held = heldOf(text, settlements, about.filter((one) => !one.topic).map(({ name }) => name));
    const refs = lookedAt(held, settlements);
    const found = subjects ? await subjects.lookup(teamId, agentId, refs) : [];
    return found && held.every((name) => standsAmong(name, settlements, (ref) => found[refs.findIndex((one) => one.kind === ref.kind && one.id === ref.id)] ?? null, people));
  }

  const drop = (teamId: string, id: string) => tx(teamId, (t) => t.query("DELETE FROM memory_notes WHERE team_id = $1 AND id = $2", [teamId, id]));

  /** One shared note to the service, its row gone once the service took it, or with the agent whose model would be asked. */
  async function give(teamId: string, row: Row, ask: NoteCall): Promise<void> {
    const { id, session_id: sessionId, agent_id: agentId, approved_by: approvedBy } = row as Record<string, string>;
    if (row["agent_gone"]) {
      log("fairlead-agent-server: a shared note was not saved (its agent is gone); dropped");
      return void (await drop(teamId, id!));
    }
    const sources = row["sources"] as Source[];
    const owners = await ownersOf(teamId, agentId!, sources);
    if (!owners) return;
    const kept = await opened(teamId, row["note"] as SealedValue);
    if (!kept) {
      log("fairlead-agent-server: a shared note was not saved (whom it is about was never settled); dropped");
      return void (await drop(teamId, id!));
    }
    const { unlisted: _unlisted, ...note } = kept;
    const found = await current(teamId, agentId!, note.about);
    if (!found) return;
    if (found.includes(null)) {
      // Nobody is there any more it could be about.
      log("fairlead-agent-server: a shared note was not saved (it is about somebody the host no longer has); dropped");
      return void (await drop(teamId, id!));
    }
    const stays = (source: HostSource) => owners(source) !== "person";
    const statement = {
      ...note,
      about: note.about.map((one, i) => ({ ...one, id: found[i]!.id, same: found[i]!.same })),
      id: id!,
      sources: sources.filter((source) => isHostSource(source) && stays(source)),
      opened: (row["opened"] as HostSource[]).filter(stays),
      origin: `person:${approvedBy}`,
      suspicious: await runs.forTeam(teamId).injectionSuspected(sessionId!),
    };
    // A call the model account refuses is no answer either: its key or its credit may be back while the note is kept.
    let paid = false;
    const why = await saveStatement(service, teamId, agentId!, statement, async ({ system, text }) => {
      const answer = await ask(teamId, sessionId!, system, text);
      paid ||= typeof answer === "string";
      return answer || undefined;
    });
    if (why === undefined) return void (await drop(teamId, id!));
    // Its owner decides anew: they alone can say whom it names.
    if (why === "unlisted") await tx(teamId, async (t) => t.query("UPDATE memory_notes SET approved_by = NULL, approved_at = NULL, note = $3 WHERE team_id = $1 AND id = $2", [teamId, id, JSON.stringify(await seal(teamId, { ...note, unlisted: true }))]));
    if (paid) await tx(teamId, (t) => t.query("UPDATE memory_notes SET paid_tries = paid_tries + 1 WHERE team_id = $1 AND id = $2", [teamId, id]));
    log(`fairlead-agent-server: a shared note was not saved (${why}); ${why === "unlisted" ? "its owner is asked again" : "tried again later"}`);
  }

  return {
    /**
     * What the session drew on: `sources`, for a note its owner decides on,
     * those it `opened` itself, and `teams` when it was the team's alone, so that it needs nobody's
     * word: no message or answer of a person, and every object read one the
     * host says is the team's (what it recalled is in the memory already).
     * `tooMany`: more would stay in force than a statement may carry.
     */
    async drawnOn(teamId: string, session: Pick<Session, "id" | "agentId">): Promise<{ sources: Source[]; opened: HostSource[]; teams: boolean; tooMany: boolean }> {
      const team = runs.forTeam(teamId);
      const { read, recalled, opened } = await sourcesOfSession(runs, teamId, session);
      const sources = uniqueSources([...read, ...recalled]);
      const owners = await ownersOf(teamId, session.agentId, sources);
      const told =
        (await team.listTriggers(session.id)).some((trigger) => trigger.sender === "user") || (await team.listQuestions({ state: "answered", sessionId: session.id })).some((question) => question.kind === "agent");
      const teams = !told && read.every((source) => isHostSource(source) && owners?.(source) === "team");
      const stays = teams ? sources : sources.filter((source) => isHostSource(source) && owners?.(source) !== "person");
      return { sources, opened, teams, tooMany: stays.length > STATEMENT_SOURCES_MAX };
    },

    /** Kept for the owner; the same `id` again changes nothing. */
    async keep(teamId: string, sessionId: string, { id, sources, opened, text, about, kind, until }: Learned<Subject> & { id: string; sources: Source[]; opened: HostSource[] }): Promise<void> {
      const note = await seal(teamId, { text, about: about.map(({ name, kind, id, topic }) => ({ name, kind, id, ...(topic ? { topic } : {}) })), kind, until });
      await tx(teamId, (t) =>
        t.query(
          `INSERT INTO memory_notes (id, team_id, session_id, n, note, sources, opened, created_at)
           SELECT $1, $2, $3, coalesce(max(n), 0) + 1, $4, $5, $6, $7 FROM memory_notes WHERE team_id = $2 AND session_id = $3
           ON CONFLICT (id) DO NOTHING`,
          [id, teamId, sessionId, JSON.stringify(note), JSON.stringify(sources), JSON.stringify(opened), now().toISOString()],
        ),
      );
    },

    /**
     * The person's own waiting notes, a list per piece of work, newest
     * first, in the shape of a proposal, all there is to a note with them.
     * Once the agent has stopped working on it, or cannot go on: paused, the
     * team held, or out of credit; and after a day, or half of the time it
     * is kept, whatever keeps it (a model account without quota, say), or
     * its notes would lapse unseen.
     */
    async waiting(teamId: string, userId: string, retentionDays: number) {
      const { rows } = await tx(teamId, (t) =>
        t.query<Row>(
          `SELECT n.id, n.session_id, n.n, n.note, n.sources, n.created_at, s.agent_id, s.origin
             FROM memory_notes n JOIN sessions s ON s.team_id = n.team_id AND s.id = n.session_id JOIN directory.agents d ON d.id = s.agent_id
             JOIN agents a ON a.team_id = n.team_id AND a.id = s.agent_id
            WHERE n.team_id = $1 AND d.owner_user_id::text = $2 AND d.removed_at IS NULL AND n.approved_at IS NULL AND n.created_at > $3
              AND (n.created_at <= $4 OR NOT EXISTS (SELECT 1 FROM runs r WHERE r.team_id = n.team_id AND r.session_id = n.session_id
                AND (r.state = 'working' OR r.state = 'queued' AND NOT a.paused AND r.waiting_on->>'kind' IS DISTINCT FROM 'credit' AND NOT EXISTS (SELECT 1 FROM team_holds h WHERE h.team_id = n.team_id))))
            ORDER BY n.n`,
          [teamId, userId, cutoff(retentionDays), new Date(now().getTime() - Math.min(1, retentionDays / 2) * DAY_MS).toISOString()],
        ),
      );
      const lists = new Map<string, Waiting[]>();
      for (const row of rows) {
        const one: Waiting = { id: row["id"] as string, sessionId: row["session_id"] as string, agentId: row["agent_id"] as string, origin: row["origin"] as string, n: Number(row["n"]), note: row["note"] as SealedValue, sources: row["sources"] as Source[], createdAt: iso(row["created_at"]) };
        lists.set(one.sessionId, [...(lists.get(one.sessionId) ?? []), one]);
      }
      const out = [];
      for (const [sessionId, notes] of lists) {
        const { agentId, origin, createdAt } = notes[0]!;
        try {
          const opening = await Promise.all(
            notes.map(async ({ id, n, note, sources }) => {
              const one = await opened(teamId, note);
              return one && { id, n, op: "add" as const, text: one.text, about: one.about, kind: one.kind, until: one.until, sources, origin, ...(one.unlisted ? { unlisted: one.unlisted } : {}) };
            }),
          );
          const lines = opening.filter((line) => line !== undefined);
          if (lines.length === 0) continue;
          const expiresAt = new Date(Date.parse(createdAt) + Math.min(NOTE_DAYS, retentionDays) * DAY_MS).toISOString();
          out.push({ id: sessionId, sessionId, agentId, origin, ownerUserIds: [userId], lines, createdAt, expiresAt, mayApply: true, personal: true });
        } catch {
          // Notes that do not open (their key gone) leave their list out, never the others.
          log("fairlead-agent-server: a personal agent's notes did not open; left out");
        }
      }
      return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    },

    /** The owner's answers, checked by the caller as theirs to give: a discarded note goes, a shared one waits for its hand-over; the numbers whose note, the one named by `id`, is no longer waiting, or `closed` when none was. Nothing changes when an edit names somebody its note is not about, or takes out everybody it was about, which would make it anybody's (`unlisted`, their numbers), when one speaks of somebody by a pronoun and is about nobody (`nameless`), or when the host, asked for `agentId`, does not say (`host`). */
    async decide(teamId: string, sessionId: string, agentId: string | undefined, userId: string, answers: readonly { id: string; n: number; action: "save" | "edit" | "discard"; text?: string; until?: string | null }[], retentionDays: number): Promise<{ stale: number[] } | { unlisted: number[] } | { nameless: number[] } | "closed" | "invalid" | "host"> {
      const text = (answer: (typeof answers)[number]) => answer.text?.trim() ?? "";
      if (answers.length === 0 || new Set(answers.map((a) => a.n)).size < answers.length || answers.some((a) => a.action === "edit" && (text(a).length < 1 || text(a).length > ENTRY_TEXT_MAX))) return "invalid";
      const open = "team_id = $1 AND session_id = $2 AND id = $3 AND approved_at IS NULL AND created_at > $4";
      const keyOf = (answer: (typeof answers)[number]) => [teamId, sessionId, answer.id, cutoff(retentionDays)];
      const shared = new Map<string, Note>();
      const unlisted: number[] = [];
      const nameless: number[] = [];
      for (const answer of answers) {
        const { rows } = answer.action === "discard" ? { rows: [] } : await tx(teamId, (t) => t.query<{ note: SealedValue }>(`SELECT note FROM memory_notes WHERE ${open}`, keyOf(answer)));
        const note = rows[0] && (await opened(teamId, rows[0].note));
        if (!note) continue;
        const anew = answer.action === "save" ? note : reworded(note, text(answer), answer.until);
        shared.set(answer.id, anew);
        if (anew.text === note.text) continue;
        const found = await current(teamId, agentId, anew.about);
        const named = subjects ? await subjects.named(teamId, agentId, anew.text) : [];
        if (!found || !named) return "host";
        const those = (topic: boolean) => found.flatMap((one, i) => (one && !!anew.about[i]!.topic === topic ? [one] : []));
        const alone = await namesNobodyElse(teamId, agentId, anew, await settlementsOf(runs.forTeam(teamId), sealer, teamId, sessionId), those(false));
        if (alone === undefined) return "host";
        if (!alone || !namesOnly(named, those(false), those(true)) || (people(note).length > 0 && people(anew).length === 0)) unlisted.push(answer.n);
        else if (people(anew).length === 0 && pronounIn(anew.text) !== undefined) nameless.push(answer.n);
      }
      if (unlisted.length > 0) return { unlisted };
      if (nameless.length > 0) return { nameless };
      return tx(teamId, async (t) => {
        const stale: number[] = [];
        for (const answer of answers) {
          const key = keyOf(answer);
          const { rows } = await t.query<{ note: SealedValue }>(answer.action === "discard" ? `DELETE FROM memory_notes WHERE ${open} RETURNING note` : `SELECT note FROM memory_notes WHERE ${open} FOR UPDATE`, key);
          const anew = shared.get(answer.id);
          if (!rows[0] || (answer.action !== "discard" && !anew)) stale.push(answer.n);
          // A waiting note's words never change, so what was checked above is what is kept.
          else if (anew) await t.query(`UPDATE memory_notes SET approved_by = $5, approved_at = $6, note = $7 WHERE ${open}`, [...key, userId, now().toISOString(), JSON.stringify(await seal(teamId, anew))]);
        }
        return stale.length === answers.length ? "closed" : { stale };
      });
    },

    /**
     * The scheduler's part: the shared notes not handed over yet, each
     * until the service took it (`NEXT_TRY`), those not tried yet first, so
     * that none that never get through hold up the others. What is a person's is lifted,
     * and so is every binding to the agent; whose the rest is must be known
     * first, so a host that does not answer holds the note back. The
     * question whether it is known goes to the agent's own model, charged as
     * its work.
     */
    async handOver(teamId: string, ask: NoteCall): Promise<void> {
      const at = now();
      const { rows } = await tx(teamId, (t) =>
        t.query<Row>(
          `UPDATE memory_notes n SET tried_at = $2 FROM sessions s JOIN directory.agents d ON d.id = s.agent_id
            WHERE s.team_id = n.team_id AND s.id = n.session_id
              AND n.id IN (SELECT id FROM memory_notes WHERE team_id = $1 AND approved_at IS NOT NULL AND (tried_at IS NULL OR ${NEXT_TRY} <= $2) ORDER BY tried_at NULLS FIRST, approved_at, session_id, n LIMIT ${PER_PASS} FOR UPDATE SKIP LOCKED)
            RETURNING n.id, n.session_id, n.n, n.note, n.sources, n.opened, n.approved_by, s.agent_id, d.removed_at IS NOT NULL AS agent_gone`,
          [teamId, at.toISOString()],
        ),
      );
      for (const row of rows.sort((a, b) => Number(a["n"]) - Number(b["n"]))) {
        try {
          await give(teamId, row, ask);
        } catch (error) {
          // One note's failure (its key gone, its call not billed) holds none behind it back; it is tried again until it expires.
          log(`fairlead-agent-server: a shared note was not saved (${error instanceof Error ? error.name : "Error"}); tried again later`);
        }
      }
    },

    /** The hourly part: notes past their 7 days (or the team's retention) unanswered are gone, and shared ones nobody took past its retention: their owner was told they are saved. */
    async dropExpired(teamId: string, retentionDays: number): Promise<void> {
      await tx(teamId, (t) => t.query("DELETE FROM memory_notes WHERE team_id = $1 AND (approved_at IS NULL AND created_at <= $2 OR approved_at <= $3)", [teamId, cutoff(retentionDays), new Date(now().getTime() - retentionDays * DAY_MS).toISOString()]));
    },
  };
}

export type Notes = ReturnType<typeof createNotes>;
