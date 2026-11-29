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

/** A call's reserve, kept on its run until charged or released. */
interface Reserve {
  month: string;
  micros: number;
  agentId: string;
  userId: string | null;
}

export interface TeamCreditStore {
  get(at: Date): Promise<Credit>;
  /** The host's monthly budget and prepaid threshold; undefined leaves a value as it is. */
  setMonthly(monthlyMicros: number | null, lowMicros: number | null | undefined, at: Date): Promise<void>;
  setOverride(overrideMicros: number | null, at: Date): Promise<void>;
  /** A prepaid grant, once per reference: `created` false answers the grant made before. */
  grant(given: Omit<Grant, "id" | "grantedAt">, at: Date): Promise<{ grant: Grant; created: boolean }>;
  listGrants(): Promise<Grant[]>;
  setCap(subject: CreditCap["subject"], subjectId: string, monthlyMicros: number): Promise<void>;
  removeCap(subject: CreditCap["subject"], subjectId: string): Promise<boolean>;
  /** Reserves `micros` for the run's next call against the team's month and the agent's and user's caps; the pool that refused otherwise. */
  reserve(runId: string, reserve: Reserve): Promise<{ ok: true; events: CreditEvent[] } | { ok: false; scope: CreditScope; events: CreditEvent[] }>;
  /** The run's call cost this much: charged to its reserve's month, the reserve released, its usage added, in one transaction. */
  charge(runId: string, costMicros: number, usage: { day: string; userId: string | null; delta: UsageDelta; instanceModelId: string }): Promise<CreditEvent[]>;
  /** Releases a run's reserve left by a call that never returned. */
  release(runId: string): Promise<void>;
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
      const credit = (await tx.query<Row>("SELECT monthly_micros, override_micros, low_micros, prepaid_micros FROM credit WHERE team_id = $1", [this.teamId])).rows[0];
      const granted = (await tx.query("SELECT 1 FROM credit_grants WHERE team_id = $1 LIMIT 1", [this.teamId])).rows.length > 0;
      const months = (await tx.query<Row>("SELECT subject, subject_id, spent_micros, prepaid_micros, reserved_micros FROM credit_months WHERE team_id = $1 AND month = $2", [this.teamId, month])).rows;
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
        hasCredit: limit !== null || granted,
        month,
        resetsAt: nextMonth(month),
        spentMicros: n(team?.["spent_micros"]),
        prepaidSpentMicros: n(team?.["prepaid_micros"]),
        reservedMicros: n(team?.["reserved_micros"]),
        caps: caps.map((cap) => {
          const used = meter(cap["subject"] as string, cap["subject_id"] as string);
          return {
            subject: cap["subject"] as CreditCap["subject"],
            subjectId: cap["subject_id"] as string,
            monthlyMicros: n(cap["monthly_micros"]),
            spentMicros: n(used?.["spent_micros"]),
            reservedMicros: n(used?.["reserved_micros"]),
          };
        }),
      };
    });
  }

  private ensure(tx: SqlDatabase, at: Date) {
    return tx.query("INSERT INTO credit (team_id, updated_at) VALUES ($1, $2) ON CONFLICT (team_id) DO NOTHING", [this.teamId, at.toISOString()]);
  }

  async setMonthly(monthlyMicros: number | null, lowMicros: number | null | undefined, at: Date) {
    await this.tx(async (tx) => {
      await this.ensure(tx, at);
      await tx.query("UPDATE credit SET monthly_micros = $2, low_micros = CASE WHEN $3 THEN $4::bigint ELSE low_micros END, updated_at = $5 WHERE team_id = $1", [
        this.teamId,
        monthlyMicros,
        lowMicros !== undefined,
        lowMicros ?? null,
        at.toISOString(),
      ]);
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
          `UPDATE credit SET prepaid_micros = prepaid_micros + $2, low_notified = low_notified AND (low_micros IS NULL OR prepaid_micros + $2 < low_micros), updated_at = $3 WHERE team_id = $1`,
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
    const credit = (await tx.query<Row>("SELECT monthly_micros, override_micros, prepaid_micros, low_micros, low_notified FROM credit WHERE team_id = $1 FOR UPDATE", [this.teamId])).rows[0];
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
        await tx.query<Row>("SELECT spent_micros, prepaid_micros, reserved_micros, notified FROM credit_months WHERE team_id = $1 AND month = $2 AND subject = $3 AND subject_id = $4 FOR UPDATE", [
          this.teamId,
          month,
          subject,
          subjectId,
        ])
      ).rows[0]!;
      meters.push({ subject, subjectId, cap, spent: n(row["spent_micros"]), prepaidSpent: n(row["prepaid_micros"]), reserved: n(row["reserved_micros"]), notified: n(row["notified"]) });
    }
    const limit = credit ? (nullable(credit["override_micros"]) ?? nullable(credit["monthly_micros"])) : null;
    return { credit, limit, prepaid: n(credit?.["prepaid_micros"]), meters };
  }

  async reserve(runId: string, reserve: Reserve) {
    return this.tx(async (tx) => {
      const pools = await this.pools(tx, reserve.month, reserve.agentId, reserve.userId);
      const events: CreditEvent[] = [];
      const short = pools.credit ? pools.meters.find((m) => left(pools, m) < reserve.micros) : pools.meters[0]!;
      if (short) {
        // At its end: told once a month per pool; an empty prepaid balance each time it refuses.
        const full = short.subject === "team" ? pools.limit !== null && pools.limit > 0 : true;
        if (pools.credit && full && short.notified < 100) {
          await this.notified(tx, reserve.month, short.subject, short.subjectId, 100);
          events.push({ type: "credit.threshold", teamId: this.teamId, month: reserve.month, scope: short.subject, subjectId: short.subject === "team" ? null : short.subjectId, percent: 100 });
        }
        if (short.subject === "team" && (await tx.query("SELECT 1 FROM credit_grants WHERE team_id = $1 LIMIT 1", [this.teamId])).rows.length > 0) events.push({ type: "prepaid.empty", teamId: this.teamId });
        return { ok: false as const, scope: short.subject, events };
      }
      for (const meter of pools.meters)
        await tx.query("UPDATE credit_months SET reserved_micros = reserved_micros + $5 WHERE team_id = $1 AND month = $2 AND subject = $3 AND subject_id = $4", [
          this.teamId,
          reserve.month,
          meter.subject,
          meter.subjectId,
          reserve.micros,
        ]);
      await tx.query("UPDATE runs SET reserve = $3 WHERE team_id = $1 AND id = $2", [this.teamId, runId, JSON.stringify(reserve)]);
      return { ok: true as const, events };
    });
  }

  private notified(tx: SqlDatabase, month: string, subject: string, subjectId: string, percent: number) {
    return tx.query("UPDATE credit_months SET notified = GREATEST(notified, $5) WHERE team_id = $1 AND month = $2 AND subject = $3 AND subject_id = $4", [this.teamId, month, subject, subjectId, percent]);
  }

  /** The run's reserve, taken off it and off the pools it was reserved in. */
  private async takeReserve(tx: SqlDatabase, runId: string): Promise<Reserve | undefined> {
    const row = (await tx.query<{ reserve: Reserve | null }>("UPDATE runs r SET reserve = NULL FROM runs o WHERE r.team_id = $1 AND r.id = $2 AND o.id = r.id AND o.reserve IS NOT NULL RETURNING o.reserve", [this.teamId, runId])).rows[0];
    if (!row?.reserve) return undefined;
    const reserve = row.reserve;
    await tx.query(
      `UPDATE credit_months SET reserved_micros = GREATEST(0, reserved_micros - $3)
        WHERE team_id = $1 AND month = $2 AND ((subject = 'team' AND subject_id = '') OR (subject = 'agent' AND subject_id = $4) OR (subject = 'user' AND subject_id = $5))`,
      [this.teamId, reserve.month, reserve.micros, reserve.agentId, reserve.userId ?? ""],
    );
    return reserve;
  }

  async release(runId: string) {
    await this.tx((tx) => this.takeReserve(tx, runId));
  }

  async charge(runId: string, costMicros: number, usage: { day: string; userId: string | null; delta: UsageDelta; instanceModelId: string }) {
    return this.tx(async (tx) => {
      const reserve = await this.takeReserve(tx, runId);
      if (!reserve) throw new Error("A call on an instance model without a reserve");
      const pools = await this.pools(tx, reserve.month, reserve.agentId, reserve.userId);
      const events: CreditEvent[] = [];
      const team = pools.meters[0]!;
      // The month's budget first, then the prepaid balance (which an estimate too low may take below zero, by one call at most).
      const fromMonth = Math.min(costMicros, Math.max(0, (pools.limit ?? 0) - (team.spent - team.prepaidSpent)));
      const fromPrepaid = costMicros - fromMonth;
      for (const meter of pools.meters) {
        await tx.query("UPDATE credit_months SET spent_micros = spent_micros + $5, prepaid_micros = prepaid_micros + $6 WHERE team_id = $1 AND month = $2 AND subject = $3 AND subject_id = $4", [
          this.teamId,
          reserve.month,
          meter.subject,
          meter.subjectId,
          costMicros,
          meter.subject === "team" ? fromPrepaid : 0,
        ]);
        const [used, limit] = meter.subject === "team" ? [team.spent - team.prepaidSpent + fromMonth, pools.limit] : [meter.spent + costMicros, meter.cap];
        if (limit === null || limit <= 0) continue;
        const percent = used >= limit ? 100 : used * 10 >= limit * 8 ? 80 : 0;
        if (percent > meter.notified) {
          await this.notified(tx, reserve.month, meter.subject, meter.subjectId, percent);
          events.push({ type: "credit.threshold", teamId: this.teamId, month: reserve.month, scope: meter.subject, subjectId: meter.subject === "team" ? null : meter.subjectId, percent: percent as 80 | 100 });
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
      await addUsageIn(tx, this.teamId, usage.day, reserve.agentId, usage.userId, usage.delta, usage.instanceModelId);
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
