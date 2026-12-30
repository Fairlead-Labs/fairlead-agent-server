import type { TeamSealer } from "./keys.js";
import { ASK_PERSON } from "./prompt.js";
import { openQuestion, subjectAnswerOf } from "./subjects.js";
import type { Transcript } from "./runner.js";
import { ENDED_RUN_STATES, type Activity, type Question, type Run, type RunStore, type Session, type Step, type Trigger } from "./store.js";

/**
 * A session's history (requirement 0004, *A session's history*, ADR 0008):
 * its story as items, built at read time from what is stored: who acted,
 * people's messages, a host trigger by its event alone (never its body),
 * runs, the agent's own text and tool calls from the sealed transcripts,
 * questions and results. A tool call's input and answer only where the
 * session settings let this reader see them, bounded. Once a run's
 * transcript is purged, its remaining facts with `purged: true` and no
 * text. Pages from the newest; each page oldest first.
 */

export type HistoryItem = { kind: string; at: string } & Record<string, unknown>;
/** An item's place: time, then what usually comes first at one time, then its order among its kind, then its id. */
export type HistoryKey = [at: string, rank: number, a: number, b: number, id: string];

const TEXT_MAX = 10_000;
const INPUT_MAX = 2_000;
const OUTPUT_MAX = 4_000;
/** Ends with the model's own answer, which is the run's result. */
const ANSWERED = ["final", "refusal", "cut-off"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// ponytail: within one millisecond, items are ordered by kind as below (a trigger before its run, a question before its answer
// before the result); a run's result and the next run made in the same millisecond may swap. A sequence across kinds if that shows.
const RANK = { before: 0, trigger: 1, run: 2, step: 3, question: 4, answered: 5, result: 6, after: 7, closed: 8 } as const;
const ACTIVITY_RANK: Record<Activity["kind"], number> = {
  started: RANK.before,
  message: RANK.before,
  approval: RANK.before,
  "host-action": RANK.before,
  answered: RANK.answered,
  owners: RANK.after,
  stopped: RANK.after,
  withdrawn: RANK.after,
  closed: RANK.closed,
};

const cut = (text: string, max: number) => ({ text: text.length > max ? text.slice(0, max) : text, truncated: text.length > max });
const later = (a: string, b: string) => (a > b ? a : b);

function compare(x: HistoryKey, y: HistoryKey): number {
  for (let i = 0; i < 4; i += 1) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return x[4] < y[4] ? -1 : x[4] > y[4] ? 1 : 0;
}

export const encodeHistoryCursor = (key: HistoryKey) => Buffer.from(JSON.stringify(key)).toString("base64url");

/** A cursor as sent back, checked; undefined when it is not one. */
export function parseHistoryCursor(value: string): HistoryKey | undefined {
  try {
    const key = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(key) || key.length !== 5) return undefined;
    const [at, rank, a, b, id] = key as unknown[];
    if (typeof at !== "string" || !ISO.test(at) || Number.isNaN(Date.parse(at))) return undefined;
    if (![rank, a, b].every((n) => Number.isSafeInteger(n) && (n as number) >= 0) || typeof id !== "string" || id.length > 300) return undefined;
    return key as HistoryKey;
  } catch {
    return undefined;
  }
}

interface Candidate {
  key: HistoryKey;
  make: () => Promise<HistoryItem> | HistoryItem;
}

export async function sessionHistory(
  { store, sealer }: { store: RunStore; sealer: TeamSealer },
  teamId: string,
  session: Session,
  { limit, before, details }: { limit: number; before?: HistoryKey | undefined; details: boolean },
): Promise<{ items: HistoryItem[]; nextCursor: string | null }> {
  const runs = store.forTeam(teamId);
  const [activity, triggers, runList, questions, steps] = await Promise.all([
    runs.listActivity(session.id),
    runs.listTriggers(session.id),
    runs.listRuns({ sessionId: session.id }),
    runs.listQuestions({ sessionId: session.id }),
    runs.listSessionSteps(session.id),
  ]);
  const stepsOf = new Map<string, Step[]>();
  for (const step of steps) stepsOf.set(step.runId, [...(stepsOf.get(step.runId) ?? []), step]);
  const purged = (run: Run) => run.transcript === null && run.steps > 0 && ENDED_RUN_STATES.includes(run.state);

  const pool: Candidate[] = [];
  const add = (candidate: Candidate) => {
    if (!before || compare(candidate.key, before) < 0) pool.push(candidate);
  };
  activity.forEach((act, i) =>
    add({ key: [act.at, ACTIVITY_RANK[act.kind], i, 0, act.id], make: () => ({ kind: "activity", at: act.at, userId: act.userId, action: act.kind, ...(act.event !== null ? { event: act.event } : {}) }) }),
  );
  triggers.forEach((trigger, i) => add({ key: [trigger.receivedAt, RANK.trigger, i, 0, trigger.id], make: () => triggerItem(trigger) }));
  runList.forEach((run, i) => {
    add({
      key: [run.createdAt, RANK.run, i, 0, run.id],
      make: () => ({ kind: "run", at: run.createdAt, id: run.id, n: i + 1, cause: run.cause, state: run.state, stopReason: run.stopReason, queuedAt: run.queuedAt, endedAt: run.endedAt }),
    });
    if (run.endedAt !== null && run.result !== null)
      add({ key: [run.endedAt, RANK.result, i, 0, `${run.id}:result`], make: async () => ({ kind: "result", at: run.endedAt!, runId: run.id, ...cut(await sealer.open(teamId, "result", run.result!), TEXT_MAX) }) });
    else if (run.endedAt !== null && purged(run) && ANSWERED.includes(run.stopReason ?? ""))
      add({ key: [run.endedAt, RANK.result, i, 0, `${run.id}:result`], make: () => ({ kind: "result", at: run.endedAt!, runId: run.id, text: null, purged: true }) });
    if (purged(run)) {
      // The facts left: each call's first step, by name.
      const seen = new Set<string>();
      for (const step of stepsOf.get(run.id) ?? []) {
        // A hand-over's step is stored at its answer, and only for some: no fact of its call.
        if (step.kind !== "tool" || step.toolCallId === null || step.tool === "hand_over" || seen.has(step.toolCallId)) continue;
        seen.add(step.toolCallId);
        add({ key: [step.at, RANK.step, i, step.n, `${run.id}:${step.toolCallId}`], make: () => ({ kind: "tool", at: step.at, runId: run.id, name: step.tool, purged: true }) });
      }
    }
  });
  questions.forEach((question, i) => add({ key: [question.createdAt, RANK.question, i, 0, question.id], make: () => questionItem(question) }));

  // The transcripts, newest run first, opened only while their items may still be on this page.
  for (let i = runList.length - 1; i >= 0; i -= 1) {
    const run = runList[i]!;
    if (run.transcript === null || (before && run.createdAt > before[0])) continue;
    if (pool.length > limit && run.endedAt !== null) {
      const kth = [...pool].sort((x, y) => compare(y.key, x.key))[limit]!;
      if (run.endedAt < kth.key[0]) continue;
    }
    for (const candidate of await transcriptItems(run, i)) add(candidate);
  }

  const newest = pool.sort((x, y) => compare(y.key, x.key)).slice(0, limit + 1);
  const page = newest.slice(0, limit).reverse();
  return {
    items: await Promise.all(page.map((candidate) => candidate.make())),
    nextCursor: newest.length > limit ? encodeHistoryCursor(page[0]!.key) : null,
  };

  async function triggerItem(trigger: Trigger): Promise<HistoryItem> {
    if (trigger.sender !== "user") return { kind: "event", at: trigger.receivedAt, event: trigger.event };
    if (trigger.body === null) return { kind: "message", at: trigger.receivedAt, userId: trigger.userId, text: null, purged: true };
    return { kind: "message", at: trigger.receivedAt, userId: trigger.userId, ...cut(await sealer.open(teamId, "trigger", trigger.body), TEXT_MAX) };
  }

  async function questionItem(question: Question): Promise<HistoryItem> {
    const facts = { kind: "question", at: question.createdAt, id: question.id, runId: question.runId, state: question.state, answeredBy: question.answeredBy, answeredAt: question.answeredAt };
    // A purged question's body is a mark, no longer a sealed value.
    if (!("sealed" in question.body)) return { ...facts, text: null, answer: null, purged: true };
    const { text, subject } = await openQuestion(sealer, question);
    if (subject) {
      const answer = question.answer ? await subjectAnswerOf(sealer, question) : null;
      return { ...facts, text, answer: null, subject: { ...subject, ...(answer === undefined ? {} : { answer }) } };
    }
    return { ...facts, text, answer: question.answer ? await sealer.open(teamId, "answer", question.answer) : null };
  }

  /** A run's text and tool calls: each assistant message at its model step's time, a call at its first step's (never earlier than what came before). */
  async function transcriptItems(run: Run, index: number): Promise<Candidate[]> {
    const transcript = JSON.parse(await sealer.open(teamId, "transcript", run.transcript!)) as Transcript;
    const own = stepsOf.get(run.id) ?? [];
    // Without the memory's questions (ME7), which are no message of the run.
    const models = own.filter((step) => step.kind === "model" && step.tool === null);
    const firstStep = new Map<string, string>();
    for (const step of own) if (step.kind === "tool" && step.toolCallId !== null && step.tool !== "hand_over" && !firstStep.has(step.toolCallId)) firstStep.set(step.toolCallId, step.at);
    const answers = new Map<string, { content: string; isError: boolean }>();
    for (const message of transcript.messages)
      if (message.role === "user")
        for (const part of message.content) if (part.type === "tool_result" && !answers.has(part.callId)) answers.set(part.callId, { content: part.content, isError: part.isError === true });
    const lastAssistant = transcript.messages.map((m) => m.role).lastIndexOf("assistant");
    const resulted = ENDED_RUN_STATES.includes(run.state) && ANSWERED.includes(run.stopReason ?? "");

    const items: Candidate[] = [];
    let floor = run.createdAt;
    let k = 0;
    transcript.messages.forEach((message, m) => {
      if (message.role !== "assistant") return;
      const at = later(models[k]?.at ?? floor, floor);
      k += 1;
      floor = at;
      const text = message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n");
      if (text.trim() !== "" && !(resulted && m === lastAssistant))
        items.push({ key: [at, RANK.step, index, m * 1000, `${run.id}:${m}`], make: () => ({ kind: "text", at, runId: run.id, ...cut(text, TEXT_MAX) }) });
      message.parts.forEach((part, p) => {
        // A question to the owners is its own item.
        if (part.type !== "tool_call" || part.name === ASK_PERSON) return;
        const when = later(firstStep.get(part.id) ?? floor, floor);
        floor = when;
        items.push({
          key: [when, RANK.step, index, m * 1000 + 1 + p, `${run.id}:${part.id}`],
          make: () => {
            if (!details) return { kind: "tool", at: when, runId: run.id, name: part.name, details: "hidden" };
            const input = cut(JSON.stringify(part.input), INPUT_MAX);
            const answer = answers.get(part.id);
            const output = answer ? cut(answer.content, OUTPUT_MAX) : { text: null, truncated: false };
            return { kind: "tool", at: when, runId: run.id, name: part.name, input: input.text, output: output.text, isError: answer?.isError ?? false, truncated: input.truncated || output.truncated };
          },
        });
      });
    });
    return items;
  }
}
