import { randomUUID } from "node:crypto";
import type { TransactionalSqlDatabase } from "./db/sql-database.js";
import type { Effort, ModelTarget, Usage } from "./model/index.js";

/**
 * Instance models (requirement 0006, ADR 0007): models on the
 * installation's own accounts, which any team may pick, and their prices.
 * Installation records, outside team scope like the directory: only
 * installation admins change them. A model names a configured key by its
 * name; the key's value lives in configuration alone.
 */

export const INSTANCE_PROVIDERS = ["claude-api", "openai", "vertex"] as const;
export type InstanceProvider = (typeof INSTANCE_PROVIDERS)[number];

/** Per million tokens, in micro-euros (millionths of a euro). */
export interface Price {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}
export type PriceRow = Price & { validFrom: string };

export interface InstanceModelSettings {
  name: string;
  provider: InstanceProvider;
  /** The provider's model id. */
  model: string;
  /** A key route: the name of a key in `INSTANCE_MODEL_KEYS`; null on Vertex AI. */
  keyName: string | null;
  /** OpenAI: `eu` for EU data residency, else null; Vertex AI: its location. */
  region: string | null;
  /** Vertex AI: the installation's project. */
  project: string | null;
  effort: Effort | null;
  /** The Anthropic routes' cache window, fixed at creation; null on OpenAI. */
  cacheWindow: "5m" | "1h" | null;
}

export interface InstanceModel extends InstanceModelSettings {
  id: string;
  retiredAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** The price in force when read (before its first row starts, that row). */
  price: PriceRow | null;
}

export type InstanceModelChanges = Partial<Pick<InstanceModelSettings, "name" | "effort" | "keyName">>;

/** The installation's own cloud identity, for an instance model's cloud route (ADR 0007 §3). */
export interface InstanceIdentity {
  googleAccessToken(): Promise<string>;
}

/** A call's cost in micro-euros: each kind of token at its price, rounded up (`input` counts every input token, cached ones included). */
export function costMicros(usage: Usage, price: Price): number {
  const uncached = Math.max(0, usage.input - usage.cachedRead - usage.cacheWrite);
  const total =
    BigInt(uncached) * BigInt(price.input) + BigInt(usage.cachedRead) * BigInt(price.cacheRead) + BigInt(usage.cacheWrite) * BigInt(price.cacheWrite) + BigInt(usage.output) * BigInt(price.output);
  return Number((total + 999_999n) / 1_000_000n);
}

/** The target an instance model's run calls, its key opened from configuration; undefined when the key or identity is not there. */
/** The installation's region (`INSTANCE_MODEL_REGION`): only routes that keep the data there. */
export type InstanceRegion = "eu";
/** Whether a route keeps its data in the region: in `eu` Vertex AI's `eu` or a `europe-` location and OpenAI's EU residency, never the Claude API; with no region, every route. */
export const inRegion = (model: Pick<InstanceModelSettings, "provider" | "region">, region?: InstanceRegion) =>
  region === undefined || (model.provider === "vertex" ? model.region === "eu" || /^europe-[a-z0-9-]+$/.test(model.region ?? "") : model.provider === "openai" && model.region === "eu");

export function instanceTargetOf(model: InstanceModelSettings, keys: ReadonlyMap<string, string>, hasIdentity: boolean, region?: InstanceRegion): ModelTarget | undefined {
  if (!inRegion(model, region)) return undefined;
  const apiKey = model.keyName === null ? undefined : keys.get(model.keyName);
  switch (model.provider) {
    case "claude-api":
      return apiKey === undefined ? undefined : { provider: "claude-api", model: model.model, apiKey };
    case "openai":
      return apiKey === undefined ? undefined : { provider: "openai", model: model.model, apiKey, ...(model.region === "eu" ? { baseUrl: "https://eu.api.openai.com" } : {}) };
    case "vertex":
      return hasIdentity && model.project && model.region ? { provider: "vertex", model: model.model, project: model.project, region: model.region } : undefined;
  }
}

type Row = Record<string, unknown>;
const iso = (value: unknown) => (value === null || value === undefined ? null : new Date(value as string).toISOString());
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COLUMNS = "id, name, provider, model, key_name, region, project, effort, cache_window, retired_at, created_at, updated_at, version";
const PRICE_COLUMNS = "input, cache_read, cache_write, output, valid_from";
/** The newest row in force at $1; before the first row starts (another clock behind), that first row: a call is never free. */
const IN_FORCE_ORDER = "ORDER BY valid_from <= $1 DESC, CASE WHEN valid_from <= $1 THEN valid_from END DESC, valid_from LIMIT 1";
const IN_FORCE = `(SELECT row_to_json(p) FROM (SELECT ${PRICE_COLUMNS} FROM instance_model_prices WHERE model_id = m.id ${IN_FORCE_ORDER}) p) AS price`;

const priceOf = (row: Row): PriceRow => ({
  input: Number(row["input"]),
  cacheRead: Number(row["cache_read"]),
  cacheWrite: Number(row["cache_write"]),
  output: Number(row["output"]),
  validFrom: iso(row["valid_from"])!,
});
const modelOf = (row: Row): InstanceModel => ({
  id: row["id"] as string,
  name: row["name"] as string,
  provider: row["provider"] as InstanceProvider,
  model: row["model"] as string,
  keyName: (row["key_name"] as string | null) ?? null,
  region: (row["region"] as string | null) ?? null,
  project: (row["project"] as string | null) ?? null,
  effort: (row["effort"] as Effort | null) ?? null,
  cacheWindow: (row["cache_window"] as InstanceModel["cacheWindow"]) ?? null,
  retiredAt: iso(row["retired_at"]),
  createdAt: iso(row["created_at"])!,
  updatedAt: iso(row["updated_at"])!,
  version: Number(row["version"]),
  price: row["price"] ? priceOf(row["price"] as Row) : null,
});

export class PostgresInstanceModelStore {
  constructor(private readonly db: TransactionalSqlDatabase) {}

  async list(query: { live?: boolean } = {}, at = new Date().toISOString()): Promise<InstanceModel[]> {
    const { rows } = await this.db.query<Row>(`SELECT ${COLUMNS}, ${IN_FORCE} FROM instance_models m WHERE ($2::boolean IS NOT TRUE OR retired_at IS NULL) ORDER BY created_at, id`, [at, query.live ?? false]);
    return rows.map(modelOf);
  }

  async find(id: string, at = new Date().toISOString()): Promise<InstanceModel | undefined> {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.db.query<Row>(`SELECT ${COLUMNS}, ${IN_FORCE} FROM instance_models m WHERE id = $2`, [at, id]);
    return rows[0] && modelOf(rows[0]);
  }

  /** A new model with its first price, in force from `at`. */
  async create(settings: InstanceModelSettings, price: Price, at: string): Promise<InstanceModel> {
    const id = randomUUID();
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO instance_models (id, name, provider, model, key_name, region, project, effort, cache_window, created_at, updated_at, version) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, 1)`,
        [id, settings.name, settings.provider, settings.model, settings.keyName, settings.region, settings.project, settings.effort, settings.cacheWindow, at],
      );
      await tx.query(`INSERT INTO instance_model_prices (model_id, ${PRICE_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6)`, [id, price.input, price.cacheRead, price.cacheWrite, price.output, at]);
    });
    return (await this.find(id, at))!;
  }

  async update(id: string, version: number, changes: InstanceModelChanges, at: string): Promise<InstanceModel | undefined> {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.db.query<{ id: string }>(
      `UPDATE instance_models SET name = COALESCE($3, name), effort = CASE WHEN $4 THEN $5 ELSE effort END, key_name = CASE WHEN $6 THEN $7 ELSE key_name END, updated_at = $8, version = version + 1
        WHERE id = $1 AND version = $2 AND retired_at IS NULL RETURNING id`,
      [id, version, changes.name ?? null, "effort" in changes, changes.effort ?? null, "keyName" in changes, changes.keyName ?? null, at],
    );
    return rows[0] ? this.find(id, at) : undefined;
  }

  /** Retired for good: undefined when it already was, or is not there. */
  async retire(id: string, at: string): Promise<InstanceModel | undefined> {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.db.query<{ id: string }>(`UPDATE instance_models SET retired_at = $2, updated_at = $2, version = version + 1 WHERE id = $1 AND retired_at IS NULL RETURNING id`, [id, at]);
    return rows[0] ? this.find(id, at) : undefined;
  }

  /** False when a row already starts at `validFrom`. */
  async addPrice(id: string, price: Price, validFrom: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `INSERT INTO instance_model_prices (model_id, ${PRICE_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (model_id, valid_from) DO NOTHING RETURNING model_id`,
      [id, price.input, price.cacheRead, price.cacheWrite, price.output, validFrom],
    );
    return rows.length === 1;
  }

  /** The price in force at `at` (before the first row starts, the first row); undefined only for a model without prices. */
  async priceAt(id: string, at: string): Promise<PriceRow | undefined> {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.db.query<Row>(`SELECT ${PRICE_COLUMNS} FROM instance_model_prices WHERE model_id = $2 ${IN_FORCE_ORDER}`, [at, id]);
    return rows[0] && priceOf(rows[0]);
  }

  async prices(id: string): Promise<PriceRow[]> {
    if (!UUID.test(id)) return [];
    const { rows } = await this.db.query<Row>(`SELECT ${PRICE_COLUMNS} FROM instance_model_prices WHERE model_id = $1 ORDER BY valid_from`, [id]);
    return rows.map(priceOf);
  }
}
