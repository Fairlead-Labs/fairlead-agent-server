import { createHmac, randomUUID } from "node:crypto";
import type { CreditEvent } from "./credit.js";

/**
 * What the server announces (requirement 0004, *Work intake*; ADR 0006):
 * a new question for a session's owners, an answered one, a run that
 * waits, a run that ended, a coordinator's loop declined or its run cap
 * reached (requirement 0005), a person who takes many facts out of the
 * memory and one who asks to delete one (requirement 0005, ME13, ME14), a team's manual hold set or lifted by an
 * installation admin (ADR 0010, rule 6), and a team's credit at 80 % and 100 % of a pool
 * or its prepaid balance low or empty (requirement 0006). Ids and kinds only, never content: a question's
 * text and its answer are read through the API by the people who may. The
 * destination is a port; the host webhook is one adapter, a webhook per
 * team a later one. Announcing never holds up the work: a destination that
 * fails is tried a few times, then left.
 */

export type WorkEvent =
  | {
      type: "question.created";
      teamId: string;
      agentId: string;
      sessionId: string;
      runId: string;
      questionId: string;
      /** `loop`: the coordinator's loop rule stopped the session's run (requirement 0005, LP1); `subject`: whom a name stands for (requirement 0005, *Subjects*). */
      kind: "agent" | "runner" | "loop" | "subject";
      /** The runner's reason, for a runner question. */
      cause: string | null;
      /** Users; empty = the whole team. */
      ownerUserIds: string[];
    }
  | { type: "question.answered"; teamId: string; agentId: string; sessionId: string; runId: string; questionId: string; kind: "agent" | "runner" | "loop" | "subject" }
  /** `queued` waiting on `credit`: its instance model's pool is used up (requirement 0006). */
  | { type: "run.waiting"; teamId: string; agentId: string; sessionId: string; runId: string; state: "input_required" | "auth_required" | "queued"; waitingOn: string }
  | { type: "run.ended"; teamId: string; agentId: string; sessionId: string; runId: string; state: "completed" | "cancelled" | "failed"; stopReason: string | null }
  /** The coordinator's loop rule declined a hand-over (requirement 0005, LP1): the space, the time and the number of hand-overs of the item in the window, nothing else. */
  | { type: "coordinator.loop"; teamId: string; at: string; handOvers: number }
  /** The coordinator reached its runs for the month (requirement 0005, LP2): once per space and month. */
  | { type: "coordinator.capped"; teamId: string; month: string }
  /** An admin took the `count`th fact out of the space's memory within 24 hours (requirement 0005, ME13): marked as wrong or deleted, on their word alone. */
  | { type: "memory.many_removed"; teamId: string; userId: string; count: number; at: string }
  /** An admin asks to delete a fact (requirement 0005, ME14): another one answers by `until`, or, `alone`, it is carried out then. `approvers`: the other admins, from when each can approve it (null: at once), and whether they can decline it already. */
  | { type: "memory.deletion_requested"; teamId: string; userId: string; alone: boolean; until: string; approvers: { userId: string; from: string | null; declines: boolean }[] }
  /** An installation admin set or lifted a team's manual hold (ADR 0010, rule 6): the team and that admin's directory user; a repeat is not announced, nor the host's own hold. */
  | { type: "hold.set" | "hold.lifted"; teamId: string; hold: "manual"; userId: string }
  | CreditEvent;

export interface Notifier {
  /** Never throws. */
  notify(event: WorkEvent): void;
}

export const noNotifier: Notifier = { notify: () => {} };

/** A Standard Webhooks secret: `whsec_` and at least 24 bytes in base64. */
export const WEBHOOK_SECRET = /^whsec_[A-Za-z0-9+/]{32,}={0,2}$/;

/**
 * The host webhook: each event POSTed as JSON, signed by Standard Webhooks
 * (`webhook-id`, `webhook-timestamp`, `webhook-signature`) or carrying an
 * identity token. Three attempts, a second and four seconds apart.
 */
export function createWebhookNotifier({
  url,
  secret,
  token,
  fetch: fetchImpl = fetch,
  now = () => new Date(),
  delays = [1_000, 4_000],
}: {
  url: string;
  secret?: string;
  token?: () => Promise<string>;
  fetch?: typeof fetch;
  now?: () => Date;
  delays?: number[];
}): Notifier & { delivered(): Promise<void> } {
  const key = secret ? Buffer.from(secret.slice("whsec_".length), "base64") : undefined;
  // ponytail: in-process retries, no outbox; an event is lost when the process stops before `delivered` or the host stays down.
  async function deliver(event: WorkEvent) {
    const id = `msg_${randomUUID()}`;
    const body = JSON.stringify({ at: now().toISOString(), ...event });
    for (let attempt = 0; ; attempt += 1) {
      try {
        const timestamp = Math.floor(now().getTime() / 1000).toString();
        const headers: Record<string, string> = { "Content-Type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp };
        if (key) headers["webhook-signature"] = `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
        if (token) headers["Authorization"] = `Bearer ${await token()}`;
        const response = await fetchImpl(url, { method: "POST", redirect: "error", headers, body });
        await response.body?.cancel();
        if (response.ok) return;
      } catch {
        // tried again below
      }
      const delay = delays[attempt];
      if (delay === undefined) {
        console.error(`fairlead-agent-server: the webhook did not take a ${event.type} event`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  const underWay = new Set<Promise<void>>();
  return {
    notify(event) {
      const delivery = deliver(event).finally(() => underWay.delete(delivery));
      underWay.add(delivery);
    },
    /** Once no event is under way any more: taken, or left after its last attempt. */
    async delivered() {
      while (underWay.size > 0) await Promise.all(underWay);
    },
  };
}
