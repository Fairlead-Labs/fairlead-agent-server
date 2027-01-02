import { randomUUID } from "node:crypto";
import { inTeam, type SqlDatabase, type TransactionalSqlDatabase } from "./db/sql-database.js";
import type { TeamScoped } from "./db/team-scoped.js";
import { addUsageIn, type CreditScope, type UsageDelta } from "./store.js";

/**
 * A team's credit for instance models (requirement 0006, ADR 0007 §6):
 * a monthly budget the host sets (an installation admin's override wins),
 * prepaid grants on top, caps per agent and per user inside the month,
 * and the meter of each pool per UTC month. Before every call on an
 * instance model the runner reserves the call's worst case against every
 * pool it draws on, in one transaction holding the team's credit row; the
 * call's actual cost is charged and the reserve released with its usage.
 * A pool's reserved amount is the sum of its live reserves, so a run that
 * ended never holds credit, released or not.
 * The month's budget is spent first, then the prepaid balance. The
 * server never charges anyone.
 */

export interface CreditCap {
  subject: "agent" | "user";
  subjectId: string;
  monthlyMicros: number;
  spentMicros: number;
  reservedMicros: number;
}

export interface Credit {
  /** The host's monthly budget, an installation admin's override, and the one in force (the override if set); null = none. */
  monthlyMicros: number | null;
  overrideMicros: number | null;
  limitMicros: number | null;
  /** The prepaid balance, and below which the host hears `prepaid.low`. */
  prepaidMicros: number;
  lowMicros: number | null;
  /** The most one grant of the host's may add; null = no limit. An installation admin's grants are not held to it. */
  grantMaxMicros: number | null;
  /** Any credit at all: a monthly budget or a prepaid grant. */
  hasCredit: boolean;
  month: string;
  resetsAt: string;
  /** This month: spent in all, the part of it from the prepaid balance, and reserved by calls under way. */
  spentMicros: number;
  prepaidSpentMicros: number;
  reservedMicros: number;
  caps: CreditCap[];
}

export interface Grant {
  id: string;
  amountMicros: number;
  reference: string;
  note: string | null;
  grantedBy: "host" | "admin";
  grantedAt: string;
}

/** What the host hears of a team's credit: ids and kinds, never an amount it did not set. */
export type CreditEvent =
  | { type: "credit.threshold"; teamId: string; month: string; scope: CreditScope; subjectId: string | null; percent: 80 | 100 }
  | { type: "prepaid.low"; teamId: string }
  | { type: "prepaid.empty"; teamId: string };

/** What a call draws on: the month, the agent and the user whose caps count. */
export interface CreditCall {
  month: string;
  agentId: string;
  userId: string | null;
}

/** A call's reserve, kept by its id until charged or released; a run's that ended no longer counts. */
export interface Reserve extends CreditCall {
  micros: number;
}

export interface TeamCreditStore {
  get(at: Date): Promise<Credit>;
  /** The host's monthly budget, prepaid threshold and largest grant; an absent one stays as it is. */
  setMonthly(monthlyMicros: number | null, more: { lowMicros?: number | null; grantMaxMicros?: number | null }, at: Date): Promise<void>;
  setOverride(overrideMicros: number | null, at: Date): Promise<void>;
  /** A prepaid grant, once per reference: `created` false answers the grant made before. */
  grant(given: Omit<Grant, "id" | "grantedAt">, at: Date): Promise<{ grant: Grant; created: boolean }>;
  listGrants(): Promise<Grant[]>;
  setCap(subject: CreditCap["subject"], subjectId: string, monthlyMicros: number): Promise<void>;
  removeCap(subject: CreditCap["subject"], subjectId: string): Promise<boolean>;
  /** Reserves `micros` for one call of the run (null: a call of no run, about a shared note or a question of the memory) against the team's month and the agent's and user's caps: the reserve's id, else the pool that refused. */
  reserve(runId: string | null, reserve: Reserve): Promise<{ ok: true; id: string; events: CreditEvent[] } | { ok: false; scope: CreditScope; events: CreditEvent[] }>;
  /** A call cost this much: charged to the pools it drew on, its reserve (if still there) released, its usage added, in one transaction. */
  charge(reserveId: string | null, costMicros: number, call: CreditCall, usage: { day: string; userId: string | null; delta: UsageDelta; instanceModelId: string }): Promise<CreditEvent[]>;
  /** Releases a call's reserve: one that failed. */
  release(reserveId: string): Promise<void>;
  /** Releases every reserve of a run: calls cut off (the process stopped). */
  releaseRun(runId: string): Promise<void>;
  /** What a call of the agent and user may reserve now: the least of the team's and their caps' headroom. */
  headroom(agentId: string, userId: string | null, at: Date): Promise<number>;
}

export type CreditStore = TeamScoped<TeamCreditStore>;

export const monthOf = (at: Date) => at.toISOString().slice(0, 7);
const nextMonth = (month: string) => {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 1)).toISOString();
};

type Row = Record<string, unknown>;
interface Meter {
  subject: CreditScope;
  subjectId: string;
  /** A cap's amount; null for the team's pool. */
  cap: number | null;
  spent: number;
  prepaidSpent: number;
  reserved: number;
  notified: number;
}
interface Pools {
  credit: Row | undefined;
  limit: number | null;
  prepaid: number;
  /** The team's first, then the caps that apply. */
  meters: Meter[];
}

/** What a pool has left: the team's month budget left plus the prepaid balance; a cap, what it has left. */
const left = (pools: Pools, meter: Meter) =>
  meter.subject === "team" ? Math.max(0, (pools.limit ?? 0) - (meter.spent - meter.prepaidSpent)) + pools.prepaid - meter.reserved : meter.cap! - meter.spent - meter.reserved;
const n = (value: unknown) => Number(value ?? 0);
const ENDED = "('completed', 'cancelled', 'failed')";
/**
 * Reserves that still count this month: a run's that ended does not, whether or not anything released it; one of no run
 * (about a shared note or a question of the memory) counts for an hour, longer than any call takes.
 */
const LIVE_RESERVES = `SELECT agent_id, user_id, micros FROM credit_reserves cr WHERE cr.team_id = $1 AND cr.month = $2
  AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.team_id = cr.team_id AND r.id = cr.run_id AND r.state IN ${ENDED})
  AND (cr.run_id IS NOT NULL OR cr.reserved_at > now() - interval '1 hour')`;
const reservedOf = (live: Row[], subject: CreditScope | string, subjectId: string) =>
  live.filter((r) => subject === "team" || (subject === "agent" ? r["agent_id"] === subjectId : r["user_id"] === subjectId)).reduce((sum, r) => sum + n(r["micros"]), 0);
const nullable = (value: unknown) => (value === null || value === undefined ? null : Number(value));

class PostgresTeamCreditStore implements TeamCreditStore {
  constructor(
    private readonly db: TransactionalSqlDatabase,
    private readonly teamId: string,
  ) {}

  private tx<T>(work: (tx: SqlDatabase) => Promise<T>) {
    return inTeam(this.db, this.teamId, work);
  }

  async get(at: Date): Promise<Credit> {
    const month = monthOf(at);
    return this.tx(async (tx) => {
      const credit = (await tx.query<Row>("SELECT monthly_micros, override_micros, low_micros, grant_max_micros, prepaid_micros FROM credit WHERE team_id = $1", [this.teamId])).rows[0];
      const granted = (await tx.query("SELECT 1 FROM credit_grants WHERE team_id = $1 LIMIT 1", [this.teamId])).rows.length > 0;
      const months = (await tx.query<Row>("SELECT subject, subject_id, spent_micros, prepaid_micros FROM credit_months WHERE team_id = $1 AND month = $2", [this.teamId, month])).rows;
      const live = (await tx.query<Row>(LIVE_RESERVES, [this.teamId, month])).rows;
      const caps = (await tx.query<Row>("SELECT subject, subject_id, monthly_micros FROM credit_caps WHERE team_id = $1 ORDER BY subject, subject_id", [this.teamId])).rows;
      const meter = (subject: string, id: string) => months.find((m) => m["subject"] === subject && m["subject_id"] === id);
      const team = meter("team", "");
      const [monthly, override] = [nullable(credit?.["monthly_micros"]), nullable(credit?.["override_micros"])];
      const limit = override ?? monthly;
      return {
        monthlyMicros: monthly,
        overrideMicros: override,
        limitMicros: limit,
        prepaidMicros: n(credit?.["prepaid_micros"]),
        lowMicros: nullable(credit?.["low_micros"]),
        grantMaxMicros: nullable(credit?.["grant_max_micros"]),
        hasCredit: limit !== null || granted,
        month,
        resetsAt: nextMonth(month),
        spentMicros: n(team?.["spent_micros"]),
        prepaidSpentMicros: n(team?.["prepaid_micros"]),
        reservedMicros: reservedOf(live, "team", ""),
        caps: caps.map((cap) => {
          const used = meter(cap["subject"] as string, cap["subject_id"] as string);
          return {
            subject: cap["subject"] as CreditCap["subject"],
            subjectId: cap["subject_id"] as string,
            monthlyMicros: n(cap["monthly_micros"]),
            spentMicros: n(used?.["spent_micros"]),
            reservedMicros: reservedOf(live, cap["subject"] as string, cap["subject_id"] as string),
          };
        }),
      };
    });
  }

  private ensure(tx: SqlDatabase, at: Date) {
    return tx.query("INSERT INTO credit (team_id, updated_at) VALUES ($1, $2) ON CONFLICT (team_id) DO NOTHING", [this.teamId, at.toISOString()]);
  }

  async setMonthly(monthlyMicros: number | null, { lowMicros, grantMaxMicros }: { lowMicros?: number | null; grantMaxMicros?: number | null }, at: Date) {
    await this.tx(async (tx) => {
      await this.ensure(tx, at);
      await tx.query(
        `UPDATE credit SET monthly_micros = $2, low_micros = CASE WHEN $3 THEN $4::bigint ELSE low_micros END,
           grant_max_micros = CASE WHEN $5 THEN $6::bigint ELSE grant_max_micros END, updated_at = $7 WHERE team_id = $1`,
        [this.teamId, monthlyMicros, lowMicros !== undefined, lowMicros ?? null, grantMaxMicros !== undefined, grantMaxMicros ?? null, at.toISOString()],
      );
    });
  }

  async setOverride(overrideMicros: number | null, at: Date) {
    await this.tx(async (tx) => {
      await this.ensure(tx, at);
      await tx.query("UPDATE credit SET override_micros = $2, updated_at = $3 WHERE team_id = $1", [this.teamId, overrideMicros, at.toISOString()]);
    });
  }

  async grant(given: Omit<Grant, "id" | "grantedAt">, at: Date) {
    return this.tx(async (tx) => {
      await this.ensure(tx, at);
      const id = randomUUID();
      const inserted = await tx.query(
        `INSERT INTO credit_grants (id, team_id, amount_micros, reference, note, granted_by, granted_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (team_id, reference) DO NOTHING RETURNING id`,
        [id, this.teamId, given.amountMicros, given.reference, given.note, given.grantedBy, at.toISOString()],
      );
      const created = inserted.rows.length === 1;
      if (created)
        // Back above the threshold, the next fall below it is told again.
        await tx.query(
          `UPDATE credit SET prepaid_micros = prepaid_micros + $2, low_notified = low_notified AND (low_micros IS NULL OR prepaid_micros + $2 < low_micros),
             empty_notified = empty_notified AND prepaid_micros + $2 <= 0, updated_at = $3 WHERE team_id = $1`,
          [this.teamId, given.amountMicros, at.toISOString()],
        );
      const row = (await tx.query<Row>("SELECT id, amount_micros, reference, note, granted_by, granted_at FROM credit_grants WHERE team_id = $1 AND reference = $2", [this.teamId, given.reference])).rows[0]!;
      return { grant: grantOf(row), created };
    });
  }

  async listGrants() {
    const { rows } = await this.tx((tx) => tx.query<Row>("SELECT id, amount_micros, reference, note, granted_by, granted_at FROM credit_grants WHERE team_id = $1 ORDER BY granted_at, seq", [this.teamId]));
    return rows.map(grantOf);
  }

  async setCap(subject: CreditCap["subject"], subjectId: string, monthlyMicros: number) {
    await this.tx((tx) =>
      tx.query(
        `INSERT INTO credit_caps (team_id, subject, subject_id, monthly_micros) VALUES ($1, $2, $3, $4)
         ON CONFLICT (team_id, subject, subject_id) DO UPDATE SET monthly_micros = EXCLUDED.monthly_micros`,
        [this.teamId, subject, subjectId, monthlyMicros],
      ),
    );
  }

  async removeCap(subject: CreditCap["subject"], subjectId: string) {
    const { rows } = await this.tx((tx) => tx.query("DELETE FROM credit_caps WHERE team_id = $1 AND subject = $2 AND subject_id = $3 RETURNING subject", [this.teamId, subject, subjectId]));
    return rows.length === 1;
  }

  /** The pools a call of the agent and user draws on this month, each locked: the team's, then its caps; the team's credit row first, so reserves of one team queue. */
  private async pools(tx: SqlDatabase, month: string, agentId: string, userId: string | null): Promise<Pools> {
    const credit = (await tx.query<Row>("SELECT monthly_micros, override_micros, prepaid_micros, low_micros, low_notified, empty_notified FROM credit WHERE team_id = $1 FOR UPDATE", [this.teamId])).rows[0];
    const live = (await tx.query<Row>(LIVE_RESERVES, [this.teamId, month])).rows;
    const caps = (
      await tx.query<Row>("SELECT subject, subject_id, monthly_micros FROM credit_caps WHERE team_id = $1 AND ((subject = 'agent' AND subject_id = $2) OR (subject = 'user' AND subject_id = $3))", [
        this.teamId,
        agentId,
        userId ?? "",
      ])
    ).rows;
    const subjects: [CreditScope, string, number | null][] = [["team", "", null], ...caps.map((cap): [CreditScope, string, number | null] => [cap["subject"] as CreditScope, cap["subject_id"] as string, n(cap["monthly_micros"])])];
    const meters: Meter[] = [];
    for (const [subject, subjectId, cap] of subjects) {
      await tx.query("INSERT INTO credit_months (team_id, month, subject, subject_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [this.teamId, month, subject, subjectId]);
      const row = (
        await tx.query<Row>("SELECT spent_micros, prepaid_micros, notified FROM credit_months WHERE team_id = $1 AND month = $2 AND subject = $3 AND subject_id = $4 FOR UPDATE", [
          this.teamId,
          month,
          subject,
          subjectId,
        ])
      ).rows[0]!;
      meters.push({ subject, subjectId, cap, spent: n(row["spent_micros"]), prepaidSpent: n(row["prepaid_micros"]), reserved: reservedOf(live, subject, subjectId), notified: n(row["notified"]) });
    }
    const limit = credit ? (nullable(credit["override_micros"]) ?? nullable(credit["monthly_micros"])) : null;
    return { credit, limit, prepaid: n(credit?.["prepaid_micros"]), meters };
  }

  async reserve(runId: string | null, reserve: Reserve) {
    return this.tx(async (tx) => {
      // Ended runs' reserves and runless ones past their hour no longer count; dropped here so they do not pile up.
      await tx.query(`DELETE FROM credit_reserves cr USING runs r WHERE cr.team_id = $1 AND r.team_id = cr.team_id AND r.id = cr.run_id AND r.state IN ${ENDED}`, [this.teamId]);
      await tx.query("DELETE FROM credit_reserves WHERE team_id = $1 AND run_id IS NULL AND reserved_at <= now() - interval '1 hour'", [this.teamId]);
      const pools = await this.pools(tx, reserve.month, reserve.agentId, reserve.userId);
      const short = pools.credit ? pools.meters.find((m) => left(pools, m) < reserve.micros) : pools.meters[0]!;
      if (short) {
        // A refusal is no spending: thresholds come from charges alone. An empty prepaid balance is told once until the next grant.
        const events: CreditEvent[] = [];
        if (short.subject === "team" && pools.credit && pools.prepaid <= 0 && pools.credit["empty_notified"] !== true && (await tx.query("SELECT 1 FROM credit_grants WHERE team_id = $1 LIMIT 1", [this.teamId])).rows.length > 0) {
          await tx.query("UPDATE credit SET empty_notified = true WHERE team_id = $1", [this.teamId]);
          events.push({ type: "prepaid.empty", teamId: this.teamId });
        }
        return { ok: false as const, scope: short.subject, events };
      }
      const id = randomUUID();
      await tx.query("INSERT INTO credit_reserves (id, team_id, run_id, month, agent_id, user_id, micros) VALUES ($1, $2, $3, $4, $5, $6, $7)", [
        id,
        this.teamId,
        runId,
        reserve.month,
        reserve.agentId,
        reserve.userId,
        reserve.micros,
      ]);
      return { ok: true as const, id, events: [] };
    });
  }

  private notified(tx: SqlDatabase, month: string, subject: string, subjectId: string, percent: number) {
    return tx.query("UPDATE credit_months SET notified = GREATEST(notified, $5) WHERE team_id = $1 AND month = $2 AND subject = $3 AND subject_id = $4", [this.teamId, month, subject, subjectId, percent]);
  }

  async release(reserveId: string) {
    await this.tx((tx) => tx.query("DELETE FROM credit_reserves WHERE team_id = $1 AND id = $2", [this.teamId, reserveId]));
  }

  async releaseRun(runId: string) {
    await this.tx((tx) => tx.query("DELETE FROM credit_reserves WHERE team_id = $1 AND run_id = $2", [this.teamId, runId]));
  }

  async charge(reserveId: string | null, costMicros: number, call: CreditCall, usage: { day: string; userId: string | null; delta: UsageDelta; instanceModelId: string }) {
    return this.tx(async (tx) => {
      // Charged whether or not its reserve is still there: a claim may have released it while the call ran.
      if (reserveId !== null) await tx.query("DELETE FROM credit_reserves WHERE team_id = $1 AND id = $2", [this.teamId, reserveId]);
      const pools = await this.pools(tx, call.month, call.agentId, call.userId);
      const events: CreditEvent[] = [];
      const team = pools.meters[0]!;
      // The month's budget first, then the prepaid balance (which an estimate too low may take below zero, by one call at most).
      const fromMonth = Math.min(costMicros, Math.max(0, (pools.limit ?? 0) - (team.spent - team.prepaidSpent)));
      const fromPrepaid = costMicros - fromMonth;
      for (const meter of pools.meters) {
        await tx.query("UPDATE credit_months SET spent_micros = spent_micros + $5, prepaid_micros = prepaid_micros + $6 WHERE team_id = $1 AND month = $2 AND subject = $3 AND subject_id = $4", [
          this.teamId,
          call.month,
          meter.subject,
          meter.subjectId,
          costMicros,
          meter.subject === "team" ? fromPrepaid : 0,
        ]);
        const [used, limit] = meter.subject === "team" ? [team.spent - team.prepaidSpent + fromMonth, pools.limit] : [meter.spent + costMicros, meter.cap];
        if (limit === null || limit <= 0) continue;
        const percent = used >= limit ? 100 : used * 10 >= limit * 8 ? 80 : 0;
        if (percent > meter.notified) {
          await this.notified(tx, call.month, meter.subject, meter.subjectId, percent);
          events.push({ type: "credit.threshold", teamId: this.teamId, month: call.month, scope: meter.subject, subjectId: meter.subject === "team" ? null : meter.subjectId, percent: percent as 80 | 100 });
        }
      }
      if (fromPrepaid > 0) {
        const { rows } = await tx.query<Row>(
          `UPDATE credit SET prepaid_micros = prepaid_micros - $2, low_notified = low_notified OR (low_micros IS NOT NULL AND prepaid_micros - $2 < low_micros)
            WHERE team_id = $1 RETURNING low_micros, low_notified, $3::boolean AS was`,
          [this.teamId, fromPrepaid, pools.credit?.["low_notified"] === true],
        );
        const after = rows[0];
        if (after && after["low_notified"] === true && after["was"] !== true) events.push({ type: "prepaid.low", teamId: this.teamId });
      }
      await addUsageIn(tx, this.teamId, usage.day, call.agentId, usage.userId, usage.delta, usage.instanceModelId);
      return events;
    });
  }

  async headroom(agentId: string, userId: string | null, at: Date) {
    return this.tx(async (tx) => {
      const pools = await this.pools(tx, monthOf(at), agentId, userId);
      if (!pools.credit) return 0;
      return Math.min(...pools.meters.map((m) => left(pools, m)));
    });
  }
}

const grantOf = (row: Row): Grant => ({
  id: row["id"] as string,
  amountMicros: n(row["amount_micros"]),
  reference: row["reference"] as string,
  note: (row["note"] as string | null) ?? null,
  grantedBy: row["granted_by"] as Grant["grantedBy"],
  grantedAt: new Date(row["granted_at"] as string).toISOString(),
});

export class PostgresCreditStore implements CreditStore {
  constructor(private readonly db: TransactionalSqlDatabase) {}

  forTeam(teamId: string): TeamCreditStore {
    if (teamId === "") throw new Error("A team id is required");
    return new PostgresTeamCreditStore(this.db, teamId);
  }
}
