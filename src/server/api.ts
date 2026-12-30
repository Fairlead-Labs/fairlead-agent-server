import { randomUUID } from "node:crypto";
import { BlockList, isIP } from "node:net";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { DEFAULT_LIMITS, LIMIT_RANGES, MAX_ACTIVE_SESSIONS_RANGE, UnknownProfileError, type Agent, type AgentChanges, type AgentStore, type OrganizationProfileStore, type RunLimits } from "../agents.js";
import { CONNECTION_NAME, type AgentCredential, type Connection, type ConnectionStore, type OAuthGrant } from "../connections.js";
import { isAgentDescription, isAgentName, type Directory, type DirectoryUser, type TeamRole } from "../directory/index.js";
import { isSecureUrl } from "../google.js";
import type { SealedValue, TeamSealer } from "../keys.js";
import { createMcpClient, McpAuthError } from "../mcp/client.js";
import { authorizationRequest, checkIssuer, clientFor, clientMetadata, discover, exchangeCode, OAuthError, type AuthorizationServer } from "../mcp/oauth.js";
import type { CreditStore } from "../credit.js";
import { CoordinationError, RUNS_PER_MONTH_RANGE, type Coordination, type CoordinationRecord } from "../coordinator.js";
import { hostSourcesOf, recalledEntry, type Memory, type MemoryProposal, type Source } from "../memory.js";
import { isSubjectId, openQuestion, recallIds, subjectRefOf, subjectsOf, type HostSubjects, type SubjectRef } from "../subjects.js";
import { DECISIONS, isDay, MemoryServiceError, VERDICTS, type MemoryDecision, type MemoryFact, type MemoryService, type MemoryVerdict } from "../memory-service.js";
import type { Notes } from "../notes.js";
import { TRANSCRIPT_DAYS } from "../scheduler.js";
import { INSTANCE_PROVIDERS, MAX_RECOMMENDED, type InstanceModel, type InstanceModelChanges, type InstanceModelSettings, type PostgresInstanceModelStore, type Price } from "../instance-models.js";
import { PROFILE_PROVIDERS, type Profile, type ProfileSettings } from "../profiles.js";
import { parseHistoryCursor, sessionHistory } from "../history.js";
import { isSessionSettingValue, SESSION_SETTING_NAMES, teamMayStore, type EffectiveSessionSettings, type InstallationSessionSettings, type PostgresSessionSettingsStore, type TeamSessionSettingChanges } from "../session-settings.js";
import { OPEN_RUN_STATES, SESSION_STATUSES, sessionStatus, type HoldKind, type Question, type Run, type RunStore, type Session, type SessionPageQuery, type SessionStatus, type TeamHolds } from "../store.js";
import { currentSubjects, WorkError, type Work } from "../work.js";
import { noNotifier, type Notifier } from "../notify.js";
import { SignInUnavailableError, type Caller } from "./oidc.js";
import type { DeleteUser } from "../deletion.js";
import type { TriggerSenders } from "./senders.js";
import { managedGuard, type ManagedKind } from "./managed.js";

/**
 * The server's API (requirement 0004, *Managing the server*, *Sessions*,
 * *Work intake*): every call a signed-in user's, judged by their own role in
 * the space it names, where the admins of its organization and of its
 * department act as its admins without being members (requirement 0003,
 * OR6): a team's admins manage its team agents and connections; an organization's admins its model profiles, which its
 * departments' admins and its teams' members read; a personal agent
 * is its owner's alone; every member reads the team's sessions, starts work and
 * answers the questions of sessions they own, and in any they read whom a
 * name stands for (requirement 0005, *Subjects*); under the session setting
 * `personalSessions: owner` a personal agent's sessions are its owner's
 * alone. A space's admins switch its coordinator and every member reads
 * its setting; its records are read, never edited (requirement 0005). The
 * space's memory is read by what each person could recall and changed only
 * by applying a proposal (requirement 0005, ME1, ME4); with a memory service
 * the space's admins decide what waits there and delete facts (ME8). A space
 * the caller is not in is 404. Secrets are write-only. The host's triggers come in by its own
 * credential, and the OAuth callback by its state. A team has two holds,
 * the host's and an installation admin's manual one, each set and lifted
 * by its own side alone; a person's call to what the host
 * manages (ADR 0010) is refused before anything else.
 */

export interface ApiDependencies {
  directory: Directory;
  verify: (token: string) => Promise<Caller | undefined>;
  store: RunStore;
  agents: AgentStore;
  connections: ConnectionStore;
  sealer: TeamSealer;
  work: Work;
  /** The spaces' coordinators (requirement 0005); without it their routes are 404. */
  coordination?: Coordination;
  /** The spaces' memory (requirement 0005, ME1, ME4); without it its routes are 404. */
  memory?: Memory;
  /** A memory service in place of `memory`'s own entries (requirement 0005, ME5, ME8; ADR 0012); needs `memory` for who may read what. */
  memoryService?: MemoryService;
  /** The notes of personal agents waiting for their owners (ME10), with a memory service. */
  notes?: Notes;
  /** The host's word on subjects; without it nobody recalls or files anything about somebody. */
  subjects?: HostSubjects;
  /** The installation's session settings and the teams' overrides (requirement 0004, *Session settings*). */
  sessionSettings: PostgresSessionSettingsStore;
  senders: TriggerSenders;
  /** Who besides the host may act for the host's agents on their parked hand-overs and recall, never naming agents or sending triggers (requirement 0005, OA10); nobody by default. */
  agentCallers?: TriggerSenders;
  /** The installation's models (requirement 0006), the names of its configured keys (never their values) and whether it has a cloud identity. */
  instance?: { models: PostgresInstanceModelStore; credit: CreditStore; keyNames: readonly string[]; identity?: boolean };
  /** The sign-in service's deleted accounts (requirement 0003, *Deleted accounts*): who may ask and tell, and what follows; nobody by default. */
  accountDeletion?: { callers: TriggerSenders; deleteUser: DeleteUser };
  /** The kinds a host manages (ADR 0010; requirement 0002, *What a host manages*): a person's call to a route of one is 403; none by default. */
  managed?: readonly ManagedKind[];
  /** Where a manual hold's change is announced (`hold.set`, `hold.lifted`; ADR 0010, rule 6); nowhere by default. */
  notifier?: Notifier;
  /** This server's public address, for the OAuth callback and its client ID metadata document. */
  publicUrl: string;
  /** Origins whose browsers may call (requirement 0002, HK13); none by default. */
  corsOrigins?: readonly string[];
  now?: () => Date;
  fetch?: typeof fetch;
}

type Env = { Variables: { caller: Caller; user: DirectoryUser } };
type Json = Record<string, unknown>;

const PENDING_MINUTES = 10;
const NAME = (value: unknown, max = 100): value is string => typeof value === "string" && value.trim().length >= 1 && [...value].length <= max;
const WORD = (value: unknown): value is string => typeof value === "string" && /^[\x21-\x7e]{1,200}$/.test(value);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const KEY = /^[\x21-\x7e]{1,4096}$/;

class Invalid extends Error {}
const check = (ok: boolean) => {
  if (!ok) throw new Invalid();
};

const zoneOk = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/** An agent's own limits: only those named, each a number or null for *None*. */
function ownLimitsOf(value: unknown): Partial<RunLimits> {
  check(typeof value === "object" && value !== null);
  const given = value as Record<string, unknown>;
  const limits: Partial<RunLimits> = {};
  for (const key of Object.keys(LIMIT_RANGES) as (keyof RunLimits)[]) {
    if (!(key in given)) continue;
    const v = given[key];
    const [min, max] = LIMIT_RANGES[key];
    check(v === null || (Number.isInteger(v) && (v as number) >= min && (v as number) <= max));
    limits[key] = v as number | null;
  }
  return limits;
}


/** Hosts a profile's address never names: this machine, private and shared networks, link-local (cloud metadata) and local names. */
const PRIVATE_NETWORKS = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const) PRIVATE_NETWORKS.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 127], ["fc00::", 7], ["fe80::", 10]] as const) PRIVATE_NETWORKS.addSubnet(net, bits, "ipv6");
function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const kind = isIP(host);
  // An IPv4-mapped IPv6 address is checked against the IPv4 networks too (Node's BlockList).
  if (kind !== 0) return PRIVATE_NETWORKS.check(host, kind === 4 ? "ipv4" : "ipv6");
  return host === "localhost" || /\.(localhost|local|internal|home\.arpa)\.?$/.test(host) || !host.includes(".");
}

/**
 * An https address with a public host and a path only: no user, query or fragment.
 * ponytail: the host as written, not as it resolves; a public name pointing into a private network passes. Resolve and pin at each call if that matters.
 */
function isPublicHttpsAddress(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname !== "" && !isPrivateHost(url.hostname) && url.username === "" && url.password === "" && url.search === "" && url.hash === "" && !value.includes("#") && !value.includes("?");
  } catch {
    return false;
  }
}

function profileFields(given: Json, base?: ProfileSettings): ProfileSettings {
  const recommended = "recommended" in given ? given["recommended"] : (base?.recommended ?? false);
  check(typeof recommended === "boolean");
  return { ...routeFields(given, base), recommended: recommended as boolean, limits: { ...DEFAULT_LIMITS, ...base?.limits, ...("limits" in given ? ownLimitsOf(given["limits"]) : {}) } };
}

function routeFields(given: Json, base?: ProfileSettings): Omit<ProfileSettings, "recommended" | "limits"> {
  const text = (key: keyof ProfileSettings) => {
    const v = key in given ? given[key] : (base?.[key] ?? null);
    check(v === null || (typeof v === "string" && /^[\x21-\x7e]{1,300}$/.test(v)));
    return v as string | null;
  };
  const provider = (given["provider"] ?? base?.provider) as ProfileSettings["provider"];
  check(PROFILE_PROVIDERS.includes(provider));
  const effort = "effort" in given ? given["effort"] : (base?.effort ?? null);
  check(effort === null || ["low", "medium", "high", "xhigh", "max"].includes(effort as string));
  const name = "name" in given ? given["name"] : base?.name;
  check(NAME(name));
  if (provider === "instance") {
    // An instance model's profile holds its name and effort only (requirement 0006): the route is the installation's.
    for (const key of ["apiKey", "region", "project", "roleArn", "endpoint", "tenantId", "clientId", "cacheWindow"]) check(given[key] === undefined || given[key] === null);
    const instanceModelId = given["instanceModelId"] ?? base?.instanceModelId;
    check(typeof instanceModelId === "string" && UUID.test(instanceModelId));
    const none = { region: null, project: null, roleArn: null, endpoint: null, tenantId: null, clientId: null };
    return { name: (name as string).trim(), provider, model: base?.model ?? "", effort: effort as ProfileSettings["effort"], cacheWindow: null, ...none, instanceModelId: instanceModelId as string };
  }
  check(given["instanceModelId"] === undefined || given["instanceModelId"] === null);
  const cacheWindow = "cacheWindow" in given ? given["cacheWindow"] : (base?.cacheWindow ?? null);
  check(cacheWindow === null || cacheWindow === "5m" || cacheWindow === "1h");
  const model = text("model");
  check(model !== null);
  if (provider === "anthropic-compatible") {
    // Another provider's API address, https and nothing but a path (requirement 0004, *Model profiles*); it holds nothing a cloud route uses.
    const endpoint = text("endpoint");
    check(endpoint !== null && isPublicHttpsAddress(endpoint));
    for (const key of ["region", "project", "roleArn", "tenantId", "clientId"] as const) check(text(key) === null);
    check(cacheWindow === null);
    const none = { region: null, project: null, roleArn: null, tenantId: null, clientId: null };
    return { name: (name as string).trim(), provider, model: model!, effort: effort as ProfileSettings["effort"], cacheWindow: null, ...none, endpoint: endpoint!.replace(/(\/v1\/messages)?\/*$/, ""), instanceModelId: null };
  }
  const endpoint = text("endpoint");
  if (provider === "azure-openai") check(endpoint !== null && isPublicHttpsAddress(endpoint));
  return {
    name: (name as string).trim(),
    provider,
    model: model!,
    effort: effort as ProfileSettings["effort"],
    cacheWindow: cacheWindow as ProfileSettings["cacheWindow"],
    region: text("region"),
    project: text("project"),
    roleArn: text("roleArn"),
    endpoint,
    tenantId: text("tenantId"),
    clientId: text("clientId"),
    instanceModelId: null,
  };
}

const RECOMMENDED_FULL = "Three are recommended already";

const MICROS = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 1e12;
function priceOf(given: Json): Price {
  for (const key of ["input", "cacheRead", "cacheWrite", "output"]) check(MICROS(given[key]));
  return { input: given["input"] as number, cacheRead: given["cacheRead"] as number, cacheWrite: given["cacheWrite"] as number, output: given["output"] as number };
}

/** A new instance model's settings: a key route names a configured key, Vertex AI (only with the installation's identity) a project and location; the cache window is the Anthropic routes'. */
function instanceSettingsOf(given: Json, keyNames: readonly string[], identity: boolean): InstanceModelSettings {
  const provider = given["provider"] as InstanceModelSettings["provider"];
  check(NAME(given["name"]) && INSTANCE_PROVIDERS.includes(provider) && WORD(given["model"]));
  const optional = (key: string) => {
    if (given[key] === undefined || given[key] === null) return null;
    check(WORD(given[key]));
    return given[key] as string;
  };
  const [keyName, region, project] = [optional("keyName"), optional("region"), optional("project")];
  const effort = given["effort"] ?? null;
  check(effort === null || ["low", "medium", "high", "xhigh", "max"].includes(effort as string));
  const cacheWindow = given["cacheWindow"] ?? (provider === "openai" ? null : "5m");
  if (provider === "vertex") check(identity && keyName === null && project !== null && region !== null && (cacheWindow === "5m" || cacheWindow === "1h"));
  else check(keyName !== null && keyNames.includes(keyName) && project === null);
  if (provider === "claude-api") check(region === null && (cacheWindow === "5m" || cacheWindow === "1h"));
  if (provider === "openai") check((region === null || region === "eu") && cacheWindow === null);
  return { name: (given["name"] as string).trim(), provider, model: given["model"] as string, keyName, region, project, effort: effort as InstanceModelSettings["effort"], cacheWindow: cacheWindow as InstanceModelSettings["cacheWindow"] };
}

/** A grant's reference: the payer's own id, printable, unique per team. */
const REFERENCE = (value: unknown): value is string => typeof value === "string" && /^[\x21-\x7e]{1,200}$/.test(value);
/** Micro-euros a call may count in: zero to a million euros. */
const AMOUNT = (value: unknown): value is number => Number.isSafeInteger(value) && Math.abs(value as number) <= 1e12;

/** The fields of a body, none but those named. */
const only = (given: Json, keys: readonly string[]) => Object.keys(given).every((key) => keys.includes(key));
const isJson = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** A coordinator setting's changes (requirement 0005), checked alike for a space's admin and the host. */
function coordinatorChanges(given: unknown): { enabled?: boolean; profileId?: string; runsPerMonth?: number } {
  const [min, max] = RUNS_PER_MONTH_RANGE;
  check(isJson(given) && only(given, ["enabled", "profileId", "runsPerMonth"]));
  const g = given as Json;
  check(g["enabled"] === undefined || typeof g["enabled"] === "boolean");
  check(g["profileId"] === undefined || typeof g["profileId"] === "string");
  check(g["runsPerMonth"] === undefined || (Number.isInteger(g["runsPerMonth"]) && (g["runsPerMonth"] as number) >= min && (g["runsPerMonth"] as number) <= max));
  return g;
}

const agentView = (a: Agent) => ({
  id: a.id,
  kind: a.kind,
  name: a.name,
  description: a.description,
  personal: a.ownerUserId !== null,
  ownerUserId: a.ownerUserId,
  profileId: a.profileId,
  limits: a.limits,
  playbook: a.playbook,
  defaultOwnerUserIds: a.defaultOwnerUserIds,
  timeZone: a.timeZone,
  language: a.language,
  paused: a.paused,
  maxActiveSessions: a.maxActiveSessions,
  effective: a.effective,
  createdAt: a.createdAt,
  updatedAt: a.updatedAt,
  version: a.version,
});

/** An instance model as a team sees it: never its key's name or the installation's project. */
const instanceModelView = ({ keyName: _key, project: _project, retiredAt: _retired, version: _version, ...rest }: InstanceModel) => rest;
const profileView = ({ apiKey, organizationId: _organization, ...rest }: Profile) => ({ ...rest, hasApiKey: apiKey !== null });
const connectionView = ({ teamId: _team, oauthClient, ...rest }: Connection) => ({ ...rest, oauthClientId: oauthClient?.clientId ?? null });
const credentialView = (c: AgentCredential, name: string | undefined) => ({ connectionId: c.connectionId, connection: name ?? null, kind: c.kind, state: c.state, scope: c.scope, updatedAt: c.updatedAt });
/** A team's holds (ADR 0010, rule 6): held while either is set, since the earlier of those set; each apart. */
const holdView = (holds: TeamHolds) => {
  const since = [holds.host, holds.manual].filter((at) => at !== null).sort()[0] ?? null;
  return { held: since !== null, since, host: { held: holds.host !== null, since: holds.host }, manual: { held: holds.manual !== null, since: holds.manual, by: holds.manualBy } };
};
const runView = (r: Run) => ({
  id: r.id,
  state: r.state,
  cause: r.cause,
  waitingOn: r.waitingOn?.kind ?? null,
  stopReason: r.stopReason,
  steps: r.steps,
  inputTokens: r.inputTokens,
  outputTokens: r.outputTokens,
  queuedAt: r.queuedAt,
  endedAt: r.endedAt,
});

/** An admin answers another one's request to delete a fact, and has their own approved, only this long after becoming one (requirement 0005, ME14). */
const NEW_ADMIN_MS = 7 * 86_400_000;
/** From so many facts on that one person takes out of the memory within 24 hours, each is announced (ME13). */
const MANY_REMOVED = 10;

export function createApiApp(deps: ApiDependencies): Hono<Env> {
  const { directory, store, agents, connections, sealer, work } = deps;
  const now = deps.now ?? (() => new Date());
  const notifier = deps.notifier ?? noNotifier;
  const fetchImpl = deps.fetch ?? fetch;
  const redirectUri = `${deps.publicUrl}/oauth/callback`;
  const metadataUrl = `${deps.publicUrl}/oauth/client-metadata.json`;
  const managed = new Set(deps.managed ?? []);
  const app = new Hono<Env>();

  // First, before any sign-in: a configured origin's preflight is answered; any other origin gets no CORS header.
  const origins = new Set(deps.corsOrigins ?? []);
  const corsFor = cors({ origin: [...origins], allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE"], allowHeaders: ["Authorization", "Content-Type"], maxAge: 600 });
  if (origins.size > 0) app.use((c, next) => (origins.has(c.req.header("Origin") ?? "") ? corsFor(c, next) : next()));

  app.onError((error, c) => {
    if (error instanceof Invalid) return c.json({ error: "Invalid request" }, 400);
    if (error instanceof UnknownProfileError) return c.json({ error: "Unknown profile" }, 400);
    if (error instanceof CoordinationError) return c.json({ error: "Invalid request" }, 400);
    if (error instanceof MemoryServiceError) {
      deps.memory?.log(`fairlead-agent-server: the memory service gave no answer to use (${error.name})`);
      return c.json({ error: "Memory unavailable" }, 503);
    }
    if (error instanceof WorkError) {
      const [status, text] = ({ "not-found": [404, "Not found"], invalid: [400, "Invalid request"], closed: [409, "Closed"], forbidden: [403, "Not an owner"], conflict: [409, "Changed meanwhile"], fixed: [409, "Owners fixed"], "no-subject": [409, "Subject not found"], host: [503, "Host unavailable"] } as const)[error.code];
      return c.json({ error: text }, status);
    }
    throw error;
  });

  // ---- outside the sign-in: the host's triggers, the OAuth callback and this server's client document

  app.post("/triggers", async (c) => {
    const admitted = await deps.senders.admit(c.req.header("Authorization"));
    if (!admitted) return c.json({ error: "Invalid credential" }, 401);
    const given = (await c.req.json().catch(() => undefined)) as Json | undefined;
    if (!given || typeof given["teamId"] !== "string" || typeof given["agentId"] !== "string" || !WORD(given["event"]) || !WORD(given["reference"])) return c.json({ error: "Invalid request" }, 400);
    if (admitted.teams !== "any" && !admitted.teams.includes(given["teamId"])) return c.json({ error: "Invalid credential" }, 401);
    if (!(await directory.findTeam(given["teamId"]))) return c.json({ error: "Not found" }, 404);
    const owners = given["ownerUserIds"];
    const priority = given["priority"];
    if (owners !== undefined && !(Array.isArray(owners) && owners.every((o) => typeof o === "string"))) return c.json({ error: "Invalid request" }, 400);
    if (priority !== undefined && priority !== "low" && priority !== "medium" && priority !== "high") return c.json({ error: "Invalid request" }, 400);
    if (given["sessionId"] !== undefined && typeof given["sessionId"] !== "string") return c.json({ error: "Invalid request" }, 400);
    if (given["dueOn"] !== undefined && typeof given["dueOn"] !== "string") return c.json({ error: "Invalid request" }, 400);
    if (given["close"] !== undefined && typeof given["close"] !== "boolean") return c.json({ error: "Invalid request" }, 400);
    if (given["actorUserId"] !== undefined && typeof given["actorUserId"] !== "string") return c.json({ error: "Invalid request" }, 400);
    if (given["origin"] !== undefined && typeof given["origin"] !== "string") return c.json({ error: "Invalid request" }, 400);
    if (given["instruction"] !== undefined && typeof given["instruction"] !== "string") return c.json({ error: "Invalid request" }, 400);
    // What the trigger carries from, for the memory: checked exactly as a host answer's `fairlead/sources`.
    const sources = given["sources"] === undefined ? undefined : hostSourcesOf(given["sources"]);
    if (sources === null) return c.json({ error: "Invalid request" }, 400);
    const subjects = given["subjects"] === undefined ? undefined : subjectsOf(given["subjects"]);
    if (subjects === null) return c.json({ error: "Invalid request" }, 400);
    const labels: Record<string, string | null> = {};
    for (const key of ["title", "projectId", "projectName", "taskId"]) {
      const value = given[key];
      if (value === undefined) continue;
      if (value !== null && typeof value !== "string") return c.json({ error: "Invalid request" }, 400);
      labels[key] = value;
    }
    // A person's first message, which a host managing sessions starts their session with (ADR 0010, rule 5): theirs, as if written here.
    const message = given["message"];
    if (message !== undefined) {
      const fine =
        managed.has("sessions") && isJson(message) && only(message, ["userId", "text"]) && typeof message["userId"] === "string" && typeof message["text"] === "string" && message["text"].trim().length >= 1 &&
        ["body", "sources", "subjects", "actorUserId", "sessionId", "instruction"].every((key) => given[key] === undefined);
      if (!fine || !(await directory.standingIn(given["teamId"], message["userId"] as string))) return c.json({ error: "Invalid request" }, 400);
    }
    const result = await work.receive({
      teamId: given["teamId"],
      agentId: given["agentId"],
      ...(isJson(message) ? { sender: "user" as const, userId: message["userId"] as string } : { sender: "host" as const, userId: null }),
      event: given["event"],
      reference: given["reference"],
      body: isJson(message) ? (message["text"] as string) : given["body"] === undefined ? "" : JSON.stringify(given["body"]),
      ...(typeof given["sessionId"] === "string" ? { sessionId: given["sessionId"] } : {}),
      ...(owners !== undefined ? { ownerUserIds: owners as string[] } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(typeof given["dueOn"] === "string" ? { dueOn: given["dueOn"] } : {}),
      ...(given["close"] === true ? { close: true } : {}),
      ...(typeof given["actorUserId"] === "string" ? { actorUserId: given["actorUserId"] } : {}),
      ...(typeof given["origin"] === "string" ? { origin: given["origin"] } : {}),
      ...(typeof given["instruction"] === "string" ? { instruction: given["instruction"] } : {}),
      ...(sources ? { sources } : {}),
      ...(subjects ? { subjects } : {}),
      ...labels,
    });
    return c.json(result, result.duplicate ? 200 : 202);
  });

  /** The sign-in service's own call: only its identity, never the host's credential or a person's token; answers the account named, or a response. */
  const signInServiceCall = async (c: Context) => {
    if (!deps.accountDeletion || !(await deps.accountDeletion.callers.admit(c.req.header("Authorization")))) return { response: c.json({ error: "Invalid credential" }, 401) };
    const given = (await c.req.json().catch(() => undefined)) as Json | undefined;
    if (!given || !WORD(given["issuer"]) || !WORD(given["subject"])) return { response: c.json({ error: "Invalid request" }, 400) };
    return { identity: { issuer: given["issuer"], subject: given["subject"] } };
  };

  // The sign-in service tells of a deleted account.
  app.post("/users/deleted", async (c) => {
    const call = await signInServiceCall(c);
    if (!call.identity) return call.response;
    await deps.accountDeletion!.deleteUser(call.identity);
    return c.body(null, 204);
  });

  // The sign-in service asks, before deleting an account, which teams and organizations it is the only admin of; nothing changes.
  app.post("/users/deletion-check", async (c) => {
    const call = await signInServiceCall(c);
    if (!call.identity) return call.response;
    return c.json({ onlyAdminOf: await directory.onlyAdminOf(call.identity) });
  });

  /**
   * The host's own call for the path's team (ADR 0010, rule 4): checked before the sign-in, any other
   * caller undefined, going on as a person who meets the guard; a team its credential does not cover 401,
   * one the directory lacks 404.
   */
  const hostCall = async (c: Context<Env>) => {
    const admitted = await deps.senders.admit(c.req.header("Authorization"));
    if (!admitted) return undefined;
    const teamId = c.req.param("teamId")!;
    if (admitted.teams !== "any" && !admitted.teams.includes(teamId)) return { response: c.json({ error: "Invalid credential" }, 401) };
    if (!(await directory.findTeam(teamId))) return { response: c.json({ error: "Not found" }, 404) };
    return { teamId };
  };

  /**
   * A team's hold of the caller's kind (ADR 0010, rule 6): exactly `{ held }`; set twice, it keeps the first time; the
   * other kind's is never touched. A manual hold names the installation admin who set it (`by`); each change of it (this
   * call's own write set or lifted it) is announced to the host with the admin who made it, a repeat is not.
   */
  const setHold = async (teamId: string, kind: HoldKind, given: unknown, by?: string) => {
    check(isJson(given) && only(given, ["held"]) && typeof given["held"] === "boolean");
    const held = (given as { held: boolean }).held;
    const team = store.forTeam(teamId);
    const changed = await team.setHeld(kind, held, now().toISOString(), kind === "manual" ? by : undefined);
    if (changed && kind === "manual" && by !== undefined) notifier.notify({ type: held ? "hold.set" : "hold.lifted", teamId, hold: kind, userId: by });
    return holdView(await team.holds());
  };

  // The host's credit for a team (requirement 0006): its monthly budget and prepaid threshold, and prepaid grants. An installation admin's own calls go on below the sign-in.
  const hostFor = async (c: Context<Env>) => {
    const host = await hostCall(c);
    if (!host) return undefined;
    if (host.response) return { response: host.response };
    if (!deps.instance) return { response: c.json({ error: "Not found" }, 404) };
    return { teamId: host.teamId, credit: deps.instance.credit.forTeam(host.teamId) };
  };

  // The host reads its team's credit: the balance a recharge watches and a receipt names.
  app.get("/teams/:teamId/credit", async (c, next) => {
    const host = await hostFor(c);
    if (!host) return next();
    if (host.response) return host.response;
    return c.json(await host.credit.get(now()));
  });

  app.put("/teams/:teamId/credit", async (c, next) => {
    const host = await hostFor(c);
    if (!host) return next();
    if (host.response) return host.response;
    const given = ((await c.req.json().catch(() => undefined)) ?? {}) as Json;
    const micros = (v: unknown) => v === null || (MICROS(v) && (v as number) >= 0);
    const optional = ["lowMicros", "grantMaxMicros"] as const;
    if (!only(given, ["monthlyMicros", ...optional]) || !("monthlyMicros" in given) || !micros(given["monthlyMicros"]) || optional.some((key) => key in given && !micros(given[key])))
      return c.json({ error: "Invalid request" }, 400);
    const more: { lowMicros?: number | null; grantMaxMicros?: number | null } = {};
    for (const key of optional) if (key in given) more[key] = given[key] as number | null;
    await host.credit.setMonthly(given["monthlyMicros"] as number | null, more, now());
    return c.json(await host.credit.get(now()));
  });

  // And the prepaid grants, for whoever manages them in its product.
  app.get("/teams/:teamId/credit/grants", async (c, next) => {
    const host = await hostFor(c);
    if (!host) return next();
    if (host.response) return host.response;
    return c.json({ grants: await host.credit.listGrants() });
  });

  app.post("/teams/:teamId/credit/grants", async (c, next) => {
    const host = await hostFor(c);
    if (!host) return next();
    if (host.response) return host.response;
    const given = ((await c.req.json().catch(() => undefined)) ?? {}) as Json;
    // The host adds what was paid, up to its own largest grant for the team; a correction is an installation admin's.
    if (!only(given, ["amountMicros", "reference"]) || !AMOUNT(given["amountMicros"]) || (given["amountMicros"] as number) <= 0 || !REFERENCE(given["reference"])) return c.json({ error: "Invalid request" }, 400);
    const max = (await host.credit.get(now())).grantMaxMicros;
    // A reference already granted is answered as before, whatever the cap is now: only a new grant is held to it.
    // ponytail: reads every grant of the team; a lookup by reference if grants grow into thousands.
    const before = max === null ? undefined : (await host.credit.listGrants()).find((one) => one.reference === given["reference"]);
    if (before) return c.json(before, 200);
    if (max !== null && (given["amountMicros"] as number) > max) return c.json({ error: "Grant above the team's maximum" }, 400);
    const { grant, created } = await host.credit.grant({ amountMicros: given["amountMicros"] as number, reference: given["reference"] as string, note: null, grantedBy: "host" }, now());
    return c.json(grant, created ? 201 : 200);
  });

  // The host names every agent of the teams it serves (ADR 0009, rule 5; requirement 0004, *Agents a host names*): made with its id, or renamed; removed.
  // Only the host's own credential; any other caller's DELETE goes on to a person's below the sign-in.
  const namingHost = async (c: Context<Env>) => {
    const host = await hostCall(c);
    if (!host) return undefined;
    if (host.response) return { response: host.response };
    return { teamId: host.teamId, agentId: c.req.param("agentId")!, team: agents.forTeam(host.teamId) };
  };
  const NAME_REFUSED = { taken: "Id taken", coordinator: "Agent is the coordinator", removed: "Agent removed", owner: "Owner fixed", "runs-here": "Where it runs is fixed" } as const;

  app.put("/teams/:teamId/agents/:agentId", async (c) => {
    const host = await namingHost(c);
    if (!host) return c.json({ error: "Invalid credential" }, 401);
    if (host.response) return host.response;
    const given = ((await c.req.json().catch(() => undefined)) ?? {}) as Json;
    const description = "description" in given ? given["description"] : "";
    const owner = "ownerUserId" in given ? given["ownerUserId"] : null;
    if (!UUID.test(host.agentId) || !only(given, ["name", "description", "ownerUserId", "runsHere"]) || !isAgentName(given["name"]) || !isAgentDescription(description) || (owner !== null && typeof owner !== "string") || typeof given["runsHere"] !== "boolean")
      return c.json({ error: "Invalid request" }, 400);
    if (owner !== null && !(await directory.roleOf(host.teamId, owner))) return c.json({ error: "Owner not a member" }, 400);
    const named = await host.team.nameAgent({ id: host.agentId, name: given["name"].trim(), description, ownerUserId: owner, runsHere: given["runsHere"] }, now().toISOString());
    if (typeof named === "string") return c.json({ error: NAME_REFUSED[named] }, 409);
    return c.json(named.agent, named.created ? 201 : 200);
  });

  app.delete("/teams/:teamId/agents/:agentId", async (c, next) => {
    const host = await namingHost(c);
    if (!host) return next();
    if (host.response) return host.response;
    const removed = await host.team.removeAgent(host.agentId, now().toISOString());
    if (removed === "coordinator") return c.json({ error: NAME_REFUSED.coordinator }, 409);
    // Its sessions close; what was parked with it goes back to the coordinator at the scheduler's next pass (rule 7).
    if (removed === "removed") for (const session of await store.forTeam(host.teamId).listSessions({ state: "open", agentId: host.agentId })) await work.closeSession(host.teamId, session.id, "agent-removed");
    return c.body(null, 204);
  });

  // A space's coordinator, while the host manages it (ADR 0010, rule 4): the host's credential at the people's path, the body checked as theirs.
  app.put("/teams/:teamId/coordinator", async (c, next) => {
    const host = managed.has("coordinator") ? await hostCall(c) : undefined;
    if (!host) return next();
    if (host.response) return host.response;
    if (!deps.coordination) return c.json({ error: "Not found" }, 404);
    await deps.coordination.configure(host.teamId, coordinatorChanges(await c.req.json().catch(() => undefined)));
    return c.json(await deps.coordination.view(host.teamId));
  });

  // A team's hold (ADR 0010, rule 6): the host sets and lifts its own, whatever it manages; an installation admin's call, the manual hold, goes on below the sign-in.
  app.put("/teams/:teamId/hold", async (c, next) => {
    const host = await hostCall(c);
    if (!host) return next();
    if (host.response) return host.response;
    return c.json(await setHold(host.teamId, "host", await c.req.json().catch(() => undefined)));
  });

  // Agents of the host (requirement 0005, OA3–OA6, OA10): the host, or its agent caller, takes or declines what the coordinator parked with one, and recalls as it.
  const outsideFor = async (c: Context<Env>) => {
    const authorization = c.req.header("Authorization");
    const admitted = (await deps.senders.admit(authorization)) ?? (await deps.agentCallers?.admit(authorization));
    const teamId = c.req.param("teamId")!;
    if (!admitted || (admitted.teams !== "any" && !admitted.teams.includes(teamId))) return { response: c.json({ error: "Invalid credential" }, 401) };
    if (!deps.coordination || !(await directory.findTeam(teamId))) return { response: c.json({ error: "Not found" }, 404) };
    return { teamId, coordination: deps.coordination, agentId: c.req.param("agentId")! };
  };
  /** The call for a live agent of the host in the team (ADR 0009, rule 6); else its refusal. */
  const outsideAgentFor = async (c: Context<Env>) => {
    const host = await outsideFor(c);
    if ("response" in host) return host;
    if (!(await host.coordination.outsideAgent(host.teamId, host.agentId))) return { response: c.json({ error: "Not found" }, 404) };
    return host;
  };

  app.get("/teams/:teamId/outside-agents/:agentId/hand-overs", async (c) => {
    const host = await outsideAgentFor(c);
    if ("response" in host) return host.response;
    return c.json({ handOvers: (await host.coordination.waiting(host.teamId, host.agentId)) ?? [] });
  });

  app.post("/teams/:teamId/outside-agents/:agentId/hand-overs/:handOverId/take", async (c) => {
    const host = await outsideAgentFor(c);
    if ("response" in host) return host.response;
    const taken = await host.coordination.take(host.teamId, host.agentId, c.req.param("handOverId"));
    return taken ? c.json(taken) : c.json({ error: "Not found" }, 404);
  });

  app.post("/teams/:teamId/outside-agents/:agentId/hand-overs/:handOverId/decline", async (c) => {
    const host = await outsideAgentFor(c);
    if ("response" in host) return host.response;
    return (await host.coordination.declineParked(host.teamId, host.agentId, c.req.param("handOverId"))) ? c.body(null, 204) : c.json({ error: "Not found" }, 404);
  });

  app.post("/teams/:teamId/outside-agents/:agentId/recall", async (c) => {
    const host = await outsideAgentFor(c);
    if ("response" in host) return host.response;
    if (!deps.memory) return c.json({ error: "Not found" }, 404);
    const given = ((await c.req.json().catch(() => undefined)) ?? {}) as Json;
    const query = given["query"];
    if (!only(given, deps.memoryService ? ["query", "about"] : ["query"]) || typeof query !== "string" || query.trim().length < 1 || query.length > 2000) return c.json({ error: "Invalid request" }, 400);
    if (deps.memoryService) {
      const about = Array.isArray(given["about"]) && given["about"].length <= 100 ? given["about"].map(subjectRefOf) : [undefined];
      if (about.includes(undefined)) return c.json({ error: "Invalid request" }, 400);
      const { facts, documents, unassigned } = await deps.memoryService.recall(host.teamId, host.agentId, query, recallIds(await currentSubjects(deps.subjects, host.teamId, host.agentId, about as SubjectRef[])));
      const pointer = ({ name, path, where, opening, source, unsettled }: (typeof documents)[number]) => ({ name, path, where, opening, source, ...(unsettled ? { unsettled } : {}) });
      return c.json({
        entries: facts.map(({ fact, text, about, sources, origin, underReview }) => ({ ...recalledEntry({ id: fact, text, sources, origin }), about, ...(underReview ? { underReview } : {}) })),
        documents: documents.map(pointer),
        unassigned: unassigned.map(pointer),
      });
    }
    return c.json({ entries: (await deps.memory.recall(host.teamId, host.agentId, query)).map(recalledEntry) });
  });

  app.get("/oauth/client-metadata.json", (c) => c.json(clientMetadata(metadataUrl, redirectUri)));

  app.get("/oauth/callback", async (c) => {
    const done = (status: 200 | 400, text: string) => c.text(text, status);
    const pending = await connections.takePending(c.req.query("state") ?? "", now());
    if (!pending) return done(400, "This sign-in is unknown or has expired. Start it again.");
    if (c.req.query("error") || !c.req.query("code")) return done(400, "The sign-in was not completed at the service.");
    const flow = JSON.parse(await sealer.open(pending.teamId, "connection-credential", pending.flow)) as {
      server: AuthorizationServer;
      resource: string;
      verifier: string;
      clientId: string;
      clientSecret: string | null;
    };
    try {
      checkIssuer(flow.server, c.req.query("iss"));
      const tokens = await exchangeCode(
        { tokenEndpoint: flow.server.tokenEndpoint, code: c.req.query("code")!, verifier: flow.verifier, clientId: flow.clientId, clientSecret: flow.clientSecret, redirectUri, resource: flow.resource },
        fetchImpl,
        now(),
      );
      const grant: OAuthGrant = { refreshToken: tokens.refreshToken, clientId: flow.clientId, clientSecret: flow.clientSecret, tokenEndpoint: flow.server.tokenEndpoint, issuer: flow.server.issuer, resource: flow.resource };
      const stamp = now().toISOString();
      const team = connections.forTeam(pending.teamId);
      const connection = await team.findConnection(pending.connectionId);
      const agent = await agents.forTeam(pending.teamId).findAgent(pending.agentId);
      if (!connection || !agent || agent.removedAt !== null) return done(400, "The connection or the agent is gone.");
      await team.putCredential({
        teamId: pending.teamId,
        agentId: pending.agentId,
        connectionId: pending.connectionId,
        kind: "oauth",
        secret: await sealer.seal(pending.teamId, "connection-credential", JSON.stringify(grant)),
        access: await sealer.seal(pending.teamId, "connection-credential", tokens.accessToken),
        accessExpiresAt: tokens.expiresAt,
        scope: tokens.scope,
        state: "active",
        createdAt: stamp,
        updatedAt: stamp,
        version: 1,
      });
      await work.reconnected(pending.teamId, pending.agentId, connection.name);
    } catch (error) {
      if (error instanceof OAuthError) return done(400, `The sign-in failed: ${error.message}.`);
      throw error;
    }
    return done(200, "Signed in. You can close this window.");
  });

  // ---- signed in from here on

  app.use(async (c, next) => {
    const [scheme, token] = (c.req.header("Authorization") ?? "").split(" ");
    let caller: Caller | undefined;
    try {
      caller = scheme === "Bearer" && token ? await deps.verify(token) : undefined;
    } catch (error) {
      if (error instanceof SignInUnavailableError) return c.json({ error: "Sign-in unavailable" }, 503);
      throw error;
    }
    if (!caller) return c.json({ error: "Invalid token" }, 401);
    const user = await directory.signIn(caller);
    // A deleted account is never let in again (requirement 0003, *Deleted accounts*).
    if (user.deleted) return c.json({ error: "Invalid token" }, 401);
    c.set("caller", caller);
    c.set("user", user);
    return next();
  });

  // What the host manages is never a person's to change (ADR 0010, rule 3); the directory's routes, mounted after, meet it too.
  app.use(managedGuard(managed));

  const body = async (c: Context<Env>) => ((await c.req.json().catch(() => undefined)) ?? {}) as Json;
  const me = (c: Context<Env>) => c.get("user").id;
  const teamOf = (c: Context<Env>) => c.req.param("teamId")!;
  /** What the caller acts as in the space (its organization's and department's admins as its admins); none is a 404 response. */
  const roleIn = async (c: Context<Env>) => directory.standingIn(teamOf(c), me(c));
  const notFound = (c: Context<Env>, what = "Not found") => c.json({ error: what }, 404);
  const forbidden = (c: Context<Env>, what: string) => c.json({ error: what }, 403);

  /** The agent of the path, if the caller is in its space. */
  async function agentOf(c: Context<Env>) {
    const role = await roleIn(c);
    if (!role) return { response: notFound(c, "Team not found") };
    const agent = await agents.forTeam(teamOf(c)).findAgent(c.req.param("agentId")!);
    // The coordinator is no agent here: neither read, changed, paused, granted, removed nor given work as one (requirement 0005).
    if (!agent || agent.removedAt !== null || agent.kind === "coordinator") return { response: notFound(c, "Agent not found") };
    /** Who edits it: a team agent the team's admins, a personal agent its owner alone. */
    const edits = agent.ownerUserId === null ? role === "admin" : agent.ownerUserId === me(c);
    return { role, agent, edits };
  }

  // ---- agents

  app.get("/teams/:teamId/agents", async (c) => {
    if (!(await roleIn(c))) return notFound(c, "Team not found");
    const include = c.req.query("include");
    check(include === undefined || include === "coordinator");
    return c.json({ agents: (await agents.forTeam(teamOf(c)).listAgents({ coordinator: include === "coordinator" })).map(agentView) });
  });

  app.post("/teams/:teamId/agents", async (c) => {
    const role = await roleIn(c);
    if (!role) return notFound(c, "Team not found");
    const given = await body(c);
    const personal = given["personal"] === true;
    if (!personal && role !== "admin") return forbidden(c, "Team admin required");
    // A personal agent is a member's: an organization's or department's admin outside the team keeps none there.
    if (personal && !(await directory.roleOf(teamOf(c), me(c)))) return forbidden(c, "Team member required");
    check(isAgentName(given["name"]));
    const stamp = now().toISOString();
    const agent: Omit<Agent, "effective"> = {
      id: randomUUID(),
      teamId: teamOf(c),
      kind: "agent",
      name: (given["name"] as string).trim(),
      description: "",
      ownerUserId: personal ? me(c) : null,
      profileId: null,
      limits: {},
      playbook: null,
      defaultOwnerUserIds: [],
      timeZone: "UTC",
      language: "en",
      paused: false,
      maxActiveSessions: null,
      createdAt: stamp,
      updatedAt: stamp,
      removedAt: null,
      version: 1,
    };
    const changes = await agentChanges(c, agent, given);
    await agents.forTeam(teamOf(c)).insertAgent({ ...agent, ...changes });
    return c.json(agentView((await agents.forTeam(teamOf(c)).findAgent(agent.id))!), 201);
  });

  /** The settings a body changes, checked: a profile the agent may use, owners who are members. */
  async function agentChanges(c: Context<Env>, agent: Omit<Agent, "effective">, given: Json): Promise<AgentChanges> {
    const changes: AgentChanges = {};
    if ("name" in given) check(isAgentName(given["name"]));
    if ("name" in given) changes.name = (given["name"] as string).trim();
    if ("description" in given) {
      check(isAgentDescription(given["description"]));
      changes.description = given["description"] as string;
    }
    if ("profileId" in given) {
      const id = given["profileId"];
      check(id === null || typeof id === "string");
      if (id !== null) {
        const profile = await agents.forTeam(teamOf(c)).findProfile(id as string);
        if (!profile) throw new UnknownProfileError();
      }
      changes.profileId = id as string | null;
    }
    if ("limits" in given) changes.limits = ownLimitsOf(given["limits"]);
    if ("playbook" in given) {
      check(given["playbook"] === null || (typeof given["playbook"] === "string" && given["playbook"].length <= 10_000));
      changes.playbook = (given["playbook"] as string | null) || null;
    }
    if ("defaultOwnerUserIds" in given) {
      const owners = given["defaultOwnerUserIds"];
      check(Array.isArray(owners) && owners.length <= 50 && owners.every((o) => typeof o === "string"));
      for (const id of owners as string[]) check((await directory.roleOf(teamOf(c), id)) !== undefined);
      changes.defaultOwnerUserIds = [...new Set(owners as string[])];
    }
    if ("timeZone" in given) {
      check(typeof given["timeZone"] === "string" && zoneOk(given["timeZone"]));
      changes.timeZone = given["timeZone"] as string;
    }
    if ("language" in given) {
      check(given["language"] === "en" || given["language"] === "de");
      changes.language = given["language"] as Agent["language"];
    }
    if ("maxActiveSessions" in given) {
      const [min, max] = MAX_ACTIVE_SESSIONS_RANGE;
      const cap = given["maxActiveSessions"];
      check(cap === null || (Number.isInteger(cap) && (cap as number) >= min && (cap as number) <= max));
      changes.maxActiveSessions = cap as number | null;
    }
    return changes;
  }

  app.get("/teams/:teamId/agents/:agentId", async (c) => {
    const found = await agentOf(c);
    return found.response ?? c.json(agentView(found.agent));
  });

  app.patch("/teams/:teamId/agents/:agentId", async (c) => {
    const found = await agentOf(c);
    if (found.response) return found.response;
    if (!found.edits) return forbidden(c, found.agent.ownerUserId === null ? "Team admin required" : "Only its owner changes a personal agent");
    const given = await body(c);
    check(Number.isInteger(given["version"]));
    const changes = await agentChanges(c, found.agent, given);
    const next = await agents.forTeam(teamOf(c)).updateAgent(found.agent.id, given["version"] as number, { ...changes, updatedAt: now().toISOString() });
    return next ? c.json(agentView(next)) : c.json({ error: "Changed meanwhile" }, 409);
  });

  /** Pausing and removing are safety controls: also a team admin's for a personal agent. */
  const control = (paused: boolean) => async (c: Context<Env>) => {
    const found = await agentOf(c);
    if (found.response) return found.response;
    if (!found.edits && found.role !== "admin") return forbidden(c, "Team admin required");
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const agent = await agents.forTeam(teamOf(c)).findAgent(found.agent.id);
      const next = agent && (await agents.forTeam(teamOf(c)).updateAgent(agent.id, agent.version, { paused, updatedAt: now().toISOString() }));
      if (next) return c.json(agentView(next));
    }
    return c.json({ error: "Changed meanwhile" }, 409);
  };
  app.post("/teams/:teamId/agents/:agentId/pause", control(true));
  app.post("/teams/:teamId/agents/:agentId/resume", control(false));

  app.delete("/teams/:teamId/agents/:agentId", async (c) => {
    const found = await agentOf(c);
    if (found.response) return found.response;
    if (!found.edits && found.role !== "admin") return forbidden(c, "Team admin required");
    const team = agents.forTeam(teamOf(c));
    const agent = (await team.findAgent(found.agent.id))!;
    const removed = await team.updateAgent(agent.id, agent.version, { removedAt: now().toISOString(), profileId: null, updatedAt: now().toISOString() });
    if (!removed) return c.json({ error: "Changed meanwhile" }, 409);
    for (const session of await store.forTeam(teamOf(c)).listSessions({ state: "open", agentId: agent.id })) await work.closeSession(teamOf(c), session.id, "agent-removed");
    return c.body(null, 204);
  });

  // ---- profiles: the organization's, kept by its admins and read by its teams (requirement 0004, *Model profiles*)

  app.get("/teams/:teamId/profiles", async (c) => {
    const role = await roleIn(c);
    if (!role) return notFound(c, "Team not found");
    // Every member's, as their agents use them; secrets are never shown.
    return c.json({ profiles: (await agents.forTeam(teamOf(c)).listProfiles()).map(profileView) });
  });

  const organizationOf = (c: Context<Env>) => c.req.param("organizationId")!;
  /** The caller's place in the path's organization: its admins write, its departments' admins and its teams' members read; anyone else 404. */
  const organizationRole = async (c: Context<Env>) => directory.organizationRoleOf(organizationOf(c), me(c));
  const organizationAdmin = async (c: Context<Env>) => {
    const role = await organizationRole(c);
    if (!role) return { response: notFound(c, "Organization not found") };
    return role === "admin" ? { profiles: agents.forOrganization(organizationOf(c)) } : { response: forbidden(c, "Organization admin required") };
  };

  const profileOf = async (c: Context<Env>): Promise<{ response: Response } | { response?: undefined; profile: Profile; profiles: OrganizationProfileStore }> => {
    const admin = await organizationAdmin(c);
    if (admin.response) return { response: admin.response };
    const profile = await admin.profiles!.findProfile(c.req.param("profileId")!);
    return profile ? { profile, profiles: admin.profiles! } : { response: notFound(c, "Profile not found") };
  };

  const apiKeyOf = async (c: Context<Env>, given: Json): Promise<SealedValue | null | undefined> => {
    if (!("apiKey" in given)) return undefined;
    check(given["apiKey"] === null || (typeof given["apiKey"] === "string" && KEY.test(given["apiKey"])));
    return given["apiKey"] === null ? null : sealer.seal(organizationOf(c), "model-key", given["apiKey"] as string);
  };

  /** A profile on an instance model names a live one, whose model it shows (requirement 0006); kept as it was when the profile already named it. */
  const withInstanceModel = async (settings: ProfileSettings, base?: Profile): Promise<ProfileSettings> => {
    if (settings.provider !== "instance" || (base?.provider === "instance" && base.instanceModelId === settings.instanceModelId)) return settings;
    const model = deps.instance ? await deps.instance.models.find(settings.instanceModelId!, now().toISOString()) : undefined;
    check(model !== undefined && model.retiredAt === null);
    return { ...settings, model: model!.model };
  };

  /** An organization recommends at most as many profiles as the installation models. ponytail: read then written, two admins at once may pass a fourth; a count under a lock if that ever matters. */
  const recommendedFull = async (profiles: OrganizationProfileStore) => (await profiles.listProfiles()).filter((p) => p.recommended).length >= MAX_RECOMMENDED;

  /**
   * A recommended instance model chosen by a member of a team (requirement
   * 0006, RM3): their organization's profile on it, made with the model's
   * name when it has none yet, while the team has credit. No admin is
   * needed: the installation recommended the model, and the profile holds
   * nothing but its name.
   */
  app.post("/teams/:teamId/profiles/recommended", async (c) => {
    const role = await roleIn(c);
    if (!role) return notFound(c, "Team not found");
    const given = await body(c);
    const id = given["instanceModelId"];
    check(typeof id === "string" && UUID.test(id));
    const stamp = now().toISOString();
    const model = await deps.instance?.models.find(id as string, stamp);
    if (!model || model.retiredAt !== null || !model.recommended) return notFound(c, "Instance model not found");
    const organizationId = (await directory.findTeam(teamOf(c)))!.organizationId;
    const profiles = agents.forOrganization(organizationId);
    const existing = (await profiles.listProfiles()).find((p) => p.provider === "instance" && p.instanceModelId === model.id);
    if (existing) return c.json(profileView(existing));
    if (!(await deps.instance!.credit.forTeam(teamOf(c)).get(now())).hasCredit) return c.json({ error: "No model credit" }, 409);
    const none = { effort: null, cacheWindow: null, region: null, project: null, roleArn: null, endpoint: null, tenantId: null, clientId: null };
    // ponytail: two members choosing the same model at once make two profiles; both work, an admin deletes one.
    const profile: Profile = { name: model.name, provider: "instance", model: model.model, ...none, instanceModelId: model.id, recommended: false, limits: { ...DEFAULT_LIMITS }, id: randomUUID(), organizationId, apiKey: null, createdAt: stamp, updatedAt: stamp, version: 1 };
    await profiles.insertProfile(profile);
    return c.json(profileView(profile), 201);
  });

  app.get("/organizations/:organizationId/profiles", async (c) => {
    if (!(await organizationRole(c))) return notFound(c, "Organization not found");
    return c.json({ profiles: (await agents.forOrganization(organizationOf(c)).listProfiles()).map(profileView) });
  });

  app.post("/organizations/:organizationId/profiles", async (c) => {
    const admin = await organizationAdmin(c);
    if (admin.response) return admin.response;
    const given = await body(c);
    const stamp = now().toISOString();
    const settings = await withInstanceModel(profileFields(given));
    if (settings.recommended && (await recommendedFull(admin.profiles!))) return c.json({ error: RECOMMENDED_FULL }, 409);
    const profile: Profile = {
      ...settings,
      id: randomUUID(),
      organizationId: organizationOf(c),
      apiKey: settings.provider === "instance" ? null : ((await apiKeyOf(c, given)) ?? null),
      createdAt: stamp,
      updatedAt: stamp,
      version: 1,
    };
    await admin.profiles!.insertProfile(profile);
    return c.json(profileView(profile), 201);
  });

  app.patch("/organizations/:organizationId/profiles/:profileId", async (c) => {
    const found = await profileOf(c);
    if (found.response) return found.response;
    const given = await body(c);
    check(Number.isInteger(given["version"]));
    const settings = await withInstanceModel(profileFields(given, found.profile), found.profile);
    if (settings.recommended && !found.profile.recommended && (await recommendedFull(found.profiles))) return c.json({ error: RECOMMENDED_FULL }, 409);
    const apiKey = settings.provider === "instance" ? null : await apiKeyOf(c, given);
    // The key is write-only: it goes to no other address than the one it was given for.
    const moved = settings.provider !== found.profile.provider || settings.endpoint !== found.profile.endpoint;
    if (moved && settings.provider !== "instance" && found.profile.apiKey !== null && !apiKey) return c.json({ error: "A new address needs its API key" }, 400);
    const next = await found.profiles.updateProfile(found.profile.id, given["version"] as number, {
      ...settings,
      ...(apiKey !== undefined ? { apiKey } : {}),
      updatedAt: now().toISOString(),
    });
    return next ? c.json(profileView(next)) : c.json({ error: "Changed meanwhile" }, 409);
  });

  app.delete("/organizations/:organizationId/profiles/:profileId", async (c) => {
    const found = await profileOf(c);
    if (found.response) return found.response;
    const outcome = await found.profiles.deleteProfile(found.profile.id);
    if (outcome === "coordinator") return c.json({ error: "The coordinator uses this profile: switch it off first" }, 409);
    return outcome === "in-use" ? c.json({ error: "An agent uses this profile" }, 409) : c.body(null, 204);
  });

  // ---- connections: the team's admins

  const adminOnly = async (c: Context<Env>) => {
    const role = await roleIn(c);
    if (!role) return notFound(c, "Team not found");
    return role === "admin" ? undefined : forbidden(c, "Team admin required");
  };

  const oauthClientOf = async (c: Context<Env>, value: unknown): Promise<Connection["oauthClient"]> => {
    if (value === null || value === undefined) return null;
    check(typeof value === "object");
    const { clientId, clientSecret } = value as Json;
    check(typeof clientId === "string" && clientId.length >= 1 && clientId.length <= 500);
    check(clientSecret === undefined || clientSecret === null || (typeof clientSecret === "string" && KEY.test(clientSecret)));
    return { clientId: clientId as string, clientSecret: typeof clientSecret === "string" ? await sealer.seal(teamOf(c), "connection-credential", clientSecret) : null };
  };

  app.get("/teams/:teamId/connections", async (c) => {
    if (!(await roleIn(c))) return notFound(c, "Team not found");
    return c.json({ connections: (await connections.forTeam(teamOf(c)).listConnections()).map(connectionView) });
  });

  app.post("/teams/:teamId/connections", async (c) => {
    const refused = await adminOnly(c);
    if (refused) return refused;
    const given = await body(c);
    check(typeof given["name"] === "string" && CONNECTION_NAME.test(given["name"]));
    check(typeof given["url"] === "string" && isSecureUrl(given["url"]) && !given["url"].includes("#"));
    check(given["auth"] === "key" || given["auth"] === "oauth");
    const stamp = now().toISOString();
    const connection: Connection = {
      id: randomUUID(),
      teamId: teamOf(c),
      name: given["name"] as string,
      url: given["url"] as string,
      auth: given["auth"] as Connection["auth"],
      oauthClient: given["auth"] === "oauth" ? await oauthClientOf(c, given["oauthClient"]) : null,
      revision: null,
      createdAt: stamp,
      updatedAt: stamp,
      version: 1,
    };
    if ((await connections.forTeam(teamOf(c)).insertConnection(connection)) === "exists") return c.json({ error: "Name taken" }, 409);
    return c.json(connectionView(connection), 201);
  });

  app.patch("/teams/:teamId/connections/:connectionId", async (c) => {
    const refused = await adminOnly(c);
    if (refused) return refused;
    const given = await body(c);
    check(Number.isInteger(given["version"]));
    const changes: Partial<Pick<Connection, "url" | "oauthClient" | "revision" | "updatedAt">> = { updatedAt: now().toISOString() };
    if ("url" in given) {
      check(typeof given["url"] === "string" && isSecureUrl(given["url"]) && !given["url"].includes("#"));
      changes.url = given["url"] as string;
      changes.revision = null;
    }
    if ("oauthClient" in given) changes.oauthClient = await oauthClientOf(c, given["oauthClient"]);
    const next = await connections.forTeam(teamOf(c)).updateConnection(c.req.param("connectionId")!, given["version"] as number, changes);
    return next ? c.json(connectionView(next)) : c.json({ error: "Not found or changed meanwhile" }, 409);
  });

  app.delete("/teams/:teamId/connections/:connectionId", async (c) => {
    const refused = await adminOnly(c);
    if (refused) return refused;
    return (await connections.forTeam(teamOf(c)).deleteConnection(c.req.param("connectionId")!)) ? c.body(null, 204) : notFound(c, "Connection not found");
  });

  // ---- an agent's credentials at the team's connections: whoever edits the agent

  const credentialTarget = async (c: Context<Env>) => {
    const found = await agentOf(c);
    if (found.response) return { response: found.response };
    if (!found.edits) return { response: forbidden(c, found.agent.ownerUserId === null ? "Team admin required" : "Only its owner changes a personal agent") };
    const connection = await connections.forTeam(teamOf(c)).findConnection(c.req.param("connectionId") ?? "");
    return { agent: found.agent, connection };
  };

  app.get("/teams/:teamId/agents/:agentId/credentials", async (c) => {
    const found = await agentOf(c);
    if (found.response) return found.response;
    if (!found.edits) return forbidden(c, "Not this agent's editor");
    const team = connections.forTeam(teamOf(c));
    const names = new Map((await team.listConnections()).map((x) => [x.id, x.name]));
    return c.json({ credentials: (await team.listCredentials(found.agent.id)).map((cred) => credentialView(cred, names.get(cred.connectionId))) });
  });

  app.put("/teams/:teamId/agents/:agentId/credentials/:connectionId", async (c) => {
    const target = await credentialTarget(c);
    if (target.response) return target.response;
    if (!target.connection) return notFound(c, "Connection not found");
    if (target.connection.auth !== "key") return c.json({ error: "This connection signs in by OAuth" }, 409);
    const given = await body(c);
    check(typeof given["key"] === "string" && KEY.test(given["key"]));
    const stamp = now().toISOString();
    await connections.forTeam(teamOf(c)).putCredential({
      teamId: teamOf(c),
      agentId: target.agent.id,
      connectionId: target.connection.id,
      kind: "key",
      secret: await sealer.seal(teamOf(c), "connection-credential", given["key"] as string),
      access: null,
      accessExpiresAt: null,
      scope: null,
      state: "active",
      createdAt: stamp,
      updatedAt: stamp,
      version: 1,
    });
    await work.reconnected(teamOf(c), target.agent.id, target.connection.name);
    return c.body(null, 204);
  });

  app.delete("/teams/:teamId/agents/:agentId/credentials/:connectionId", async (c) => {
    const target = await credentialTarget(c);
    if (target.response) return target.response;
    if (!target.connection) return notFound(c, "Connection not found");
    return (await connections.forTeam(teamOf(c)).deleteCredential(target.agent.id, target.connection.id)) ? c.body(null, 204) : notFound(c, "Credential not found");
  });

  app.post("/teams/:teamId/agents/:agentId/credentials/:connectionId/oauth", async (c) => {
    const target = await credentialTarget(c);
    if (target.response) return target.response;
    if (!target.connection) return notFound(c, "Connection not found");
    const connection = target.connection;
    if (connection.auth !== "oauth") return c.json({ error: "This connection takes a key" }, 409);
    try {
      // The service's challenge names its metadata and scope: asked without a credential.
      let challenge: McpAuthError["challenge"] = {};
      await createMcpClient({ url: connection.url, fetch: fetchImpl })
        .listTools()
        .catch((error: unknown) => {
          if (error instanceof McpAuthError) challenge = error.challenge;
        });
      const found = await discover(connection.url, challenge, fetchImpl);
      const registered = connection.oauthClient && {
        clientId: connection.oauthClient.clientId,
        clientSecret: connection.oauthClient.clientSecret ? await sealer.open(teamOf(c), "connection-credential", connection.oauthClient.clientSecret) : null,
      };
      const client = await clientFor(found.server, { registered, metadataUrl, redirectUri }, fetchImpl);
      // A sign-in after a missing scope (403 insufficient_scope) asks for what the agent held and what was missing.
      const held = (await connections.forTeam(teamOf(c)).findCredential(target.agent.id, connection.id))?.scope;
      const scope = [...new Set([...(found.scope ?? "").split(" "), ...(held ?? "").split(" ")])].filter(Boolean).join(" ") || null;
      const request = authorizationRequest({ ...found, scope }, { clientId: client.clientId, redirectUri });
      const flow = { server: found.server, resource: found.resource, verifier: request.verifier, clientId: client.clientId, clientSecret: client.clientSecret };
      await connections.forTeam(teamOf(c)).insertPending({
        state: request.state,
        teamId: teamOf(c),
        agentId: target.agent.id,
        connectionId: connection.id,
        userId: me(c),
        flow: await sealer.seal(teamOf(c), "connection-credential", JSON.stringify(flow)),
        expiresAt: new Date(now().getTime() + PENDING_MINUTES * 60_000).toISOString(),
      });
      return c.json({ authorizationUrl: request.url }, 201);
    } catch (error) {
      if (error instanceof OAuthError) return c.json({ error: error.message }, 502);
      throw error;
    }
  });

  // ---- sessions

  /**
   * Whether a session is hidden from this reader: the coordinator's from everyone, as an unknown id (requirement 0005, CO5:
   * its records are the view of its work, and switching it off stops it); under `personalSessions: owner` a personal agent's
   * sessions are its owner's alone (requirement 0004, *Session settings*). `seen` caches the agents.
   */
  const hidden = async (teamId: string, session: Session, viewer: string, settings: EffectiveSessionSettings, seen = new Map<string, Agent | undefined>()) => {
    if (!seen.has(session.agentId)) seen.set(session.agentId, await agents.forTeam(teamId).findAgent(session.agentId));
    const agent = seen.get(session.agentId);
    if (agent?.kind === "coordinator") return true;
    if (settings.personalSessions !== "owner") return false;
    const owner = agent?.ownerUserId ?? null;
    return owner !== null && owner !== viewer;
  };

  const sessionOf = async (c: Context<Env>) => {
    const role = await roleIn(c);
    if (!role) return { response: notFound(c, "Team not found") };
    const session = await store.forTeam(teamOf(c)).findSession(c.req.param("sessionId")!);
    const settings = await deps.sessionSettings.forTeam(teamOf(c)).effective();
    if (!session || (await hidden(teamOf(c), session, me(c), settings))) return { response: notFound(c, "Session not found") };
    const owns = session.ownerUserIds.length === 0 || session.ownerUserIds.includes(me(c));
    return { role, session, settings, owns, manages: owns || role === "admin" };
  };

  /** The list's query from the address (requirement 0004, *The sessions list*); any malformed parameter is 400. */
  const pageQuery = (c: Context<Env>, settings: EffectiveSessionSettings): SessionPageQuery => {
    const query: SessionPageQuery = { viewer: me(c), hidePersonal: settings.personalSessions === "owner", state: "open", limit: 10 };
    const given = (name: string) => c.req.query(name);
    const state = given("state");
    if (state !== undefined) {
      check(state === "open" || state === "closed" || state === "all");
      query.state = state as SessionPageQuery["state"];
    }
    const agentId = given("agentId");
    if (agentId !== undefined) {
      check(UUID.test(agentId));
      query.agentId = agentId;
    }
    const projectId = given("projectId");
    if (projectId !== undefined) {
      check(WORD(projectId));
      query.projectId = projectId === "none" ? null : projectId;
    }
    const status = given("status");
    if (status !== undefined) {
      check((SESSION_STATUSES as readonly string[]).includes(status));
      query.status = status as SessionStatus;
    }
    const assignee = given("assignee");
    if (assignee !== undefined) {
      check(assignee === "none" || UUID.test(assignee));
      query.assignee = assignee === "none" ? null : assignee;
    }
    const active = given("active");
    if (active !== undefined) {
      check(UUID.test(active));
      query.active = active;
    }
    const mine = given("mine");
    if (mine !== undefined) {
      check(mine === "true");
      query.mine = true;
    }
    const q = given("q");
    if (q !== undefined) {
      check([...q].length >= 1 && [...q].length <= 200);
      query.q = q;
    }
    const limit = given("limit");
    if (limit !== undefined) {
      check(/^\d{1,3}$/.test(limit) && Number(limit) >= 1 && Number(limit) <= 100);
      query.limit = Number(limit);
    }
    const cursor = given("cursor");
    if (cursor !== undefined) {
      let after: unknown;
      try {
        after = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      } catch {
        throw new Invalid();
      }
      check(Array.isArray(after) && after.length === 2 && typeof after[0] === "string" && !Number.isNaN(Date.parse(after[0])) && typeof after[1] === "string" && UUID.test(after[1]));
      query.after = { lastActivityAt: (after as string[])[0]!, id: (after as string[])[1]! };
    }
    return query;
  };

  app.get("/teams/:teamId/sessions", async (c) => {
    if (!(await roleIn(c))) return notFound(c, "Team not found");
    const query = pageQuery(c, await deps.sessionSettings.forTeam(teamOf(c)).effective());
    const runs = store.forTeam(teamOf(c));
    const page = await runs.listSessionPage(query);
    const latest = await runs.latestActivity(page.sessions.map(({ session }) => session.id));
    const last = page.sessions.at(-1)?.session;
    return c.json({
      sessions: page.sessions.map(({ session, status, run }) => {
        const active = latest.get(session.id) ?? [];
        return { ...session, status, run: run ? runView(run) : null, active: active.slice(0, 4), activeCount: active.length };
      }),
      nextCursor: page.more && last ? Buffer.from(JSON.stringify([last.lastActivityAt, last.id])).toString("base64url") : null,
      total: page.total,
      counts: page.counts,
    });
  });

  app.post("/teams/:teamId/agents/:agentId/sessions", async (c) => {
    const found = await agentOf(c);
    if (found.response) return found.response;
    const given = await body(c);
    check(typeof given["message"] === "string" && given["message"].trim().length >= 1);
    const owners = given["ownerUserIds"];
    check(owners === undefined || (Array.isArray(owners) && owners.every((o) => typeof o === "string")));
    const result = await work.receive({
      teamId: teamOf(c),
      agentId: found.agent.id,
      sender: "user",
      userId: me(c),
      event: "message",
      reference: randomUUID(),
      body: given["message"] as string,
      ...(owners !== undefined ? { ownerUserIds: owners as string[] } : {}),
    });
    return c.json({ sessionId: result.sessionId }, 201);
  });

  app.get("/teams/:teamId/sessions/:sessionId", async (c) => {
    const found = await sessionOf(c);
    if (found.response) return found.response;
    const runs = await store.forTeam(teamOf(c)).listRuns({ sessionId: found.session.id });
    const summarized = runs.filter((r) => r.summary !== null).at(-1);
    const resulted = runs.filter((r) => r.result !== null).at(-1);
    const open = (await store.forTeam(teamOf(c)).listQuestions({ state: "open", sessionId: found.session.id }))[0];
    const active = (await store.forTeam(teamOf(c)).latestActivity([found.session.id])).get(found.session.id) ?? [];
    const record = await recordOfSession(c, found.session, found.settings);
    return c.json({
      ...found.session,
      recordId: record?.id ?? null,
      status: sessionStatus(found.session, runs.find((r) => OPEN_RUN_STATES.includes(r.state))),
      active: active.slice(0, 10),
      runs: runs.map(runView),
      summary: summarized ? await sealer.open(teamOf(c), "summary", summarized.summary!) : null,
      result: resulted ? await sealer.open(teamOf(c), "result", resulted.result!) : null,
      question: open ? await questionView(teamOf(c), open) : null,
      // Requirement 0005, OA9: what its run parked with an agent of the host, for its people to withdraw.
      parkedHandOvers: deps.coordination ? await deps.coordination.parkedOf(teamOf(c), found.session.id) : [],
    });
  });

  app.post("/teams/:teamId/sessions/:sessionId/messages", async (c) => {
    const found = await sessionOf(c);
    if (found.response) return found.response;
    const given = await body(c);
    check(typeof given["message"] === "string" && given["message"].trim().length >= 1);
    await work.receive({ teamId: teamOf(c), agentId: found.session.agentId, sender: "user", userId: me(c), event: "message", reference: randomUUID(), body: given["message"] as string, sessionId: found.session.id });
    return c.body(null, 202);
  });

  app.patch("/teams/:teamId/sessions/:sessionId", async (c) => {
    const found = await sessionOf(c);
    if (found.response) return found.response;
    if (!found.manages) return forbidden(c, "Not an owner");
    const given = await body(c);
    check(Number.isInteger(given["version"]) && Array.isArray(given["ownerUserIds"]) && (given["ownerUserIds"] as unknown[]).every((o) => typeof o === "string"));
    return c.json(await work.changeOwners(teamOf(c), found.session.id, given["version"] as number, given["ownerUserIds"] as string[], me(c)));
  });

  app.post("/teams/:teamId/sessions/:sessionId/close", async (c) => {
    const found = await sessionOf(c);
    if (found.response) return found.response;
    if (!found.manages) return forbidden(c, "Not an owner");
    return c.json(await work.closeSession(teamOf(c), found.session.id, "closed", me(c)));
  });

  // Requirement 0005, OA8: one who may close the session withdraws a hand-over its run parked with an agent of the host.
  app.post("/teams/:teamId/sessions/:sessionId/hand-overs/:handOverId/withdraw", async (c) => {
    const found = await sessionOf(c);
    if (found.response) return found.response;
    if (!found.manages) return forbidden(c, "Not an owner");
    const withdrawn = await deps.coordination?.withdraw(teamOf(c), found.session.id, c.req.param("handOverId"), me(c));
    return withdrawn ? c.body(null, 204) : notFound(c, "Hand-over not found");
  });

  app.post("/teams/:teamId/runs/:runId/stop", async (c) => {
    const role = await roleIn(c);
    if (!role) return notFound(c, "Team not found");
    const run = await store.forTeam(teamOf(c)).findRun(c.req.param("runId")!);
    const session = run && (await store.forTeam(teamOf(c)).findSession(run.sessionId));
    if (!run || !session || (await hidden(teamOf(c), session, me(c), await deps.sessionSettings.forTeam(teamOf(c)).effective()))) return notFound(c, "Run not found");
    if (role !== "admin" && session.ownerUserIds.length > 0 && !session.ownerUserIds.includes(me(c))) return forbidden(c, "Not an owner");
    return c.json(runView(await work.stopRun(teamOf(c), run.id, me(c))));
  });

  // A session's story as items (ADR 0008): a tool call's input and answer where `toolDetails` lets this reader see them.
  app.get("/teams/:teamId/sessions/:sessionId/history", async (c) => {
    const found = await sessionOf(c);
    if (found.response) return found.response;
    const limit = c.req.query("limit") ?? "100";
    check(/^\d{1,3}$/.test(limit) && Number(limit) >= 1 && Number(limit) <= 200);
    const cursor = c.req.query("cursor");
    const before = cursor === undefined ? undefined : parseHistoryCursor(cursor);
    check(cursor === undefined || before !== undefined);
    // `owners`: a personal agent's owner alone; a team agent's owner is the whole team.
    const owner = found.settings.toolDetails === "owners" ? ((await agents.forTeam(teamOf(c)).findAgent(found.session.agentId))?.ownerUserId ?? null) : null;
    const details = found.settings.toolDetails === "team" || (found.settings.toolDetails === "owners" && (owner === null || owner === me(c)));
    return c.json(await sessionHistory({ store, sealer }, teamOf(c), found.session, { limit: Number(limit), before, details }));
  });

  // ---- the coordinator (requirement 0005): its setting, by the space's admins; its records, read only

  /** Whether the reader may read a record: an admin every one; a member one none of whose origin's sessions is hidden from them. */
  const readsRecord = async (c: Context<Env>, role: string, record: CoordinationRecord, settings: EffectiveSessionSettings, owners = new Map<string, Agent | undefined>()) => {
    if (role === "admin") return true;
    for (const session of await store.forTeam(teamOf(c)).listSessions({ origin: record.origin })) if (await hidden(teamOf(c), session, me(c), settings, owners)) return false;
    return true;
  };
  const recordOfSession = async (c: Context<Env>, session: Session, settings: EffectiveSessionSettings) => {
    const record = await deps.coordination?.store.forTeam(teamOf(c)).findRecordByOrigin(session.origin);
    return record && (await readsRecord(c, (await roleIn(c))!, record, settings)) ? record : undefined;
  };

  app.get("/teams/:teamId/coordinator", async (c) => {
    if (!deps.coordination || !(await roleIn(c))) return notFound(c, "Team not found");
    return c.json(await deps.coordination.view(teamOf(c)));
  });

  app.put("/teams/:teamId/coordinator", async (c) => {
    if (!deps.coordination) return notFound(c, "Team not found");
    const refused = await adminOnly(c);
    if (refused) return refused;
    await deps.coordination.configure(teamOf(c), coordinatorChanges(await body(c)));
    return c.json(await deps.coordination.view(teamOf(c)));
  });

  app.get("/teams/:teamId/coordinator/records", async (c) => {
    const role = await roleIn(c);
    if (!deps.coordination || !role) return notFound(c, "Team not found");
    const settings = await deps.sessionSettings.forTeam(teamOf(c)).effective();
    const owners = new Map<string, Agent | undefined>();
    const records = [];
    for (const record of await deps.coordination.store.forTeam(teamOf(c)).listRecords())
      if (await readsRecord(c, role, record, settings, owners)) records.push(await deps.coordination.recordView(teamOf(c), record));
    return c.json({ records });
  });

  app.get("/teams/:teamId/coordinator/records/:recordId", async (c) => {
    const role = await roleIn(c);
    if (!deps.coordination || !role) return notFound(c, "Team not found");
    const record = await deps.coordination.store.forTeam(teamOf(c)).findRecord(c.req.param("recordId"));
    if (!record || !(await readsRecord(c, role, record, await deps.sessionSettings.forTeam(teamOf(c)).effective()))) return notFound(c, "Record not found");
    return c.json(await deps.coordination.recordView(teamOf(c), record));
  });

  // ---- the memory (requirement 0005, ME1, ME4, ME8): entries read and deleted, proposals applied by the session's owners; with a memory service its facts, decided and deleted by admins

  // Everyone in the space sees the whole memory; what an agent recalls is its sources' matter.
  const entryView = ({ id, text, sources, origin, entry }: Awaited<ReturnType<Memory["opened"]>>[number]) => ({ id, text, sources, origin, confirmedBy: entry.confirmedBy, createdAt: entry.createdAt, updatedAt: entry.updatedAt });

  app.get("/teams/:teamId/memory", async (c) => {
    const role = await roleIn(c);
    if (!deps.memory || !role) return notFound(c, "Team not found");
    if (deps.memoryService) {
      // With `about`, the facts about these ids alone; whoever asks knows them from the host.
      const about = c.req.query("about")?.split(",");
      check(about === undefined || (about.length <= 100 && about.every(isSubjectId)));
      const [facts, documents] = await Promise.all([deps.memoryService.facts(teamOf(c), about), about ? undefined : deps.memoryService.documents(teamOf(c))]);
      const settled = role === "admin" ? await settledFrom(c) : undefined;
      const from = settled && later(settled.get(me(c)));
      // What somebody asked to delete, a password say, is no other member's to read on (ME14); an admin reads from when they can approve it.
      const seen = settled ? facts.map((fact) => (fact.deletion ? { ...fact, deletion: { ...fact.deletion, from: approvableFrom(settled, fact.deletion.by, me(c)) } } : fact)) : facts.filter((fact) => fact.deletion === null);
      return c.json({ service: true, facts: seen, ...(documents ? { documents } : {}), mayDecide: role === "admin", mayDelete: (await ownFacts(c, seen)).filter((fact) => mayForget(role, fact)).map((fact) => fact.id), ...(from ? { approvesFrom: from } : {}) });
    }
    return c.json({ entries: (await deps.memory.opened(teamOf(c))).map(entryView) });
  });

  /** Of these facts, those only the person's own agents saved (ME11): theirs to delete. */
  const ownFacts = async (c: Context<Env>, facts: readonly MemoryFact[]) => {
    const own = new Set((await agents.forTeam(teamOf(c)).listAgents()).filter((agent) => agent.ownerUserId === me(c)).map((agent) => agent.id));
    return facts.filter((fact) => fact.statements.length > 0 && fact.statements.every((statement) => own.has(statement.agent)));
  };

  /** What an admin marked as wrong is no member's to delete, their own neither: saved anew it would count again (ME11). */
  const mayForget = (role: TeamRole, fact: MemoryFact) => role === "admin" || fact.state !== "wrong";

  /** The ids of the statements a person was shown, as a body names them. */
  const shownOf = (value: unknown): string[] => {
    check(Array.isArray(value) && value.length >= 1 && value.length <= 1_000 && value.every((id) => typeof id === "string" && UUID.test(id)));
    return value as string[];
  };
  /** The space's admins, and when the first days of each are over (ME14). */
  const settledFrom = async (c: Context<Env>): Promise<ReadonlyMap<string, string>> => new Map((await directory.adminsOf(teamOf(c))).map(({ userId, since }) => [userId, new Date(Date.parse(since) + NEW_ADMIN_MS).toISOString()]));
  /** The day while it is still to come. */
  const later = (from: string | undefined) => (from !== undefined && from > now().toISOString() ? from : undefined);
  /** From when `approver` approves what `asker` asks (ME14): once the first days of both are over, so that nobody makes their own approver, or their own asker. Undefined: now; null: never, one of them is no admin any more. */
  const approvableFrom = (settled: ReadonlyMap<string, string>, asker: string, approver: string) => {
    const [asked, approves] = [settled.get(asker), settled.get(approver)];
    return asked === undefined || approves === undefined ? null : later(asked > approves ? asked : approves);
  };
  /** Announced as the number is reached and with each one after, so that one lost is followed by the next; how often it tells people is the host's matter. */
  const tellOfMany = (c: Context<Env>, counted: number | undefined) => {
    if (counted !== undefined && counted >= MANY_REMOVED) notifier.notify({ type: "memory.many_removed", teamId: teamOf(c), userId: me(c), count: counted, at: now().toISOString() });
  };

  /** The memory service for a call of the space's admins; else its refusal. */
  const adminService = async (c: Context<Env>) => {
    const role = await roleIn(c);
    if (!deps.memoryService || !role) return { response: notFound(c, "Team not found") };
    return role === "admin" ? { service: deps.memoryService } : { response: forbidden(c, "Team admin required") };
  };

  app.get("/teams/:teamId/memory/history", async (c) => {
    const admin = await adminService(c);
    if ("response" in admin) return admin.response;
    const before = c.req.query("before");
    check(before === undefined || /^[1-9]\d{0,14}$/.test(before));
    return c.json({ events: await admin.service.history(teamOf(c), before === undefined ? undefined : Number(before)) });
  });

  // ME8: decided on what the person was shown (the old fact, the statements): changed since, the service answers `stale`.
  app.post("/teams/:teamId/memory/facts/:factId/decision", async (c) => {
    const admin = await adminService(c);
    if ("response" in admin) return admin.response;
    const fact = c.req.param("factId");
    if (!UUID.test(fact)) return notFound(c, "Fact not found");
    const given = await body(c);
    const { decision, replaces } = given;
    check(only(given, ["decision", "replaces", "statements"]) && DECISIONS.includes(decision as MemoryDecision));
    check(replaces === null ? decision !== "replace" : typeof replaces === "string" && UUID.test(replaces));
    const statements = shownOf(given["statements"]);
    // Replacing takes the old fact out, so it counts like marking it (ME13).
    const { counted, ...answer } = await admin.service.decide(teamOf(c), { fact, decision: decision as MemoryDecision, replaces: replaces as string | null, statements, by: me(c) });
    tellOfMany(c, counted);
    return c.json(answer);
  });

  // ME12, ME13: a member's word only reports it, an admin's marks it, keeps it or takes it back.
  app.post("/teams/:teamId/memory/facts/:factId/verdict", async (c) => {
    const role = await roleIn(c);
    if (!deps.memoryService || !role) return notFound(c, "Team not found");
    const fact = c.req.param("factId");
    if (!UUID.test(fact)) return notFound(c, "Fact not found");
    const given = await body(c);
    const { verdict } = given;
    check(only(given, ["verdict", "statements"]) && VERDICTS.includes(verdict as MemoryVerdict));
    const statements = shownOf(given["statements"]);
    if (role !== "admin" && verdict !== "report") return forbidden(c, "Team admin required");
    const { counted, ...answer } = await deps.memoryService.judge(teamOf(c), { fact, verdict: verdict as MemoryVerdict, statements, by: me(c) });
    tellOfMany(c, counted);
    return c.json(answer);
  });

  // SU18: filed under somebody else than it is about; whom it belongs to is looked up as the agent that saved it would have it.
  app.post("/teams/:teamId/memory/facts/:factId/subject", async (c) => {
    const admin = await adminService(c);
    if ("response" in admin) return admin.response;
    const fact = c.req.param("factId");
    if (!UUID.test(fact)) return notFound(c, "Fact not found");
    const given = await body(c);
    const { from } = given;
    const to = subjectRefOf(given["to"]);
    if (!only(given, ["statements", "from", "to"]) || !isSubjectId(from) || !to) throw new Invalid();
    const statements = shownOf(given["statements"]);
    const agent = (await admin.service.facts(teamOf(c), [from])).find((one) => one.id === fact)?.statements.find((one) => statements.includes(one.id))?.agent;
    if (agent === undefined) return c.json({ outcome: "stale" });
    const [now] = await currentSubjects(deps.subjects, teamOf(c), agent, [to]);
    return c.json(await admin.service.reassign(teamOf(c), { fact, statements, from, to: { kind: now!.kind, id: now!.id }, by: me(c) }));
  });

  // ME14, ME15: gone at once while it is new, else with another admin's yes, or after some days when there is no other.
  app.post("/teams/:teamId/memory/facts/:factId/deletion", async (c) => {
    const admin = await adminService(c);
    if ("response" in admin) return admin.response;
    const fact = c.req.param("factId");
    if (!UUID.test(fact)) return notFound(c, "Fact not found");
    const given = await body(c);
    check(only(given, ["statements"]));
    const statements = shownOf(given["statements"]);
    const settled = await settledFrom(c);
    const others = [...settled].filter(([userId]) => userId !== me(c));
    const alone = others.length === 0;
    const { counted, repeated, ...answer } = await admin.service.remove(teamOf(c), { fact, statements, by: me(c), alone });
    tellOfMany(c, counted);
    if (answer.outcome === "requested" && answer.until && !repeated) {
      const approvers = others.map(([userId, own]) => ({ userId, from: approvableFrom(settled, me(c), userId) ?? null, declines: later(own) === undefined }));
      notifier.notify({ type: "memory.deletion_requested", teamId: teamOf(c), userId: me(c), alone, until: answer.until, approvers });
    }
    return c.json(answer);
  });

  app.post("/teams/:teamId/memory/facts/:factId/deletion/decision", async (c) => {
    const admin = await adminService(c);
    if ("response" in admin) return admin.response;
    const fact = c.req.param("factId");
    if (!UUID.test(fact)) return notFound(c, "Fact not found");
    const given = await body(c);
    const { approve } = given;
    check(only(given, ["approve", "statements"]) && typeof approve === "boolean");
    const statements = shownOf(given["statements"]);
    const asker = (await admin.service.facts(teamOf(c))).find((one) => one.id === fact)?.deletion?.by;
    if (asker === undefined) return c.json({ outcome: "stale" });
    const settled = await settledFrom(c);
    const own = settled.get(me(c));
    // Whoever asked takes it back, however new they are; anybody else answers only after their own first days.
    const from = approve ? approvableFrom(settled, asker, me(c)) : asker === me(c) ? undefined : own === undefined ? null : later(own);
    if (from === null) return forbidden(c, own === undefined ? "Team admin required" : "Whoever asked is no team admin any more");
    if (from) return c.json({ error: later(own) ? "Team admin for less than 7 days" : "Asked by a team admin of less than 7 days", from }, 403);
    // For the request just looked at: another's by then is not answered.
    const outcome = await admin.service.settle(teamOf(c), { fact, approve: approve === true, statements, by: me(c), askedBy: asker });
    return outcome === "own" ? forbidden(c, "Another admin approves it") : c.json({ outcome });
  });

  // ME11: what is the person's own goes at once, an admin's own too; everything else as above.
  app.delete("/teams/:teamId/memory/facts/:factId", async (c) => {
    const role = await roleIn(c);
    if (!deps.memoryService || !role) return notFound(c, "Team not found");
    const fact = c.req.param("factId");
    const own = (await ownFacts(c, await deps.memoryService.facts(teamOf(c)))).find((one) => one.id === fact);
    if (!own) return forbidden(c, "Not only your own agents saved it");
    if (!mayForget(role, own)) return forbidden(c, "Marked as wrong by an admin");
    // For the wordings just looked at: another's agent may add one meanwhile, or an admin mark it as wrong.
    const gone = await deps.memoryService.forget(teamOf(c), { fact, by: me(c), statements: own.statements.map((one) => one.id), wrongToo: role === "admin" });
    return gone ? c.body(null, 204) : c.json({ error: "Changed meanwhile" }, 409);
  });

  app.delete("/teams/:teamId/memory/:entryId", async (c) => {
    const role = await roleIn(c);
    if (!deps.memory || !role) return notFound(c, "Team not found");
    const entry = await deps.memory.store.forTeam(teamOf(c)).findEntry(c.req.param("entryId"));
    if (!entry) return notFound(c, "Entry not found");
    // The space's admins delete any entry, whoever confirmed one that one.
    if (role !== "admin" && entry.confirmedBy !== me(c)) return forbidden(c, "Team admin required");
    await deps.memory.store.forTeam(teamOf(c)).deleteEntry(entry.id);
    return c.body(null, 204);
  });

  /** A proposal and its session, when the reader may read that session; `owns`: one of its owners (none: the whole space). */
  const proposalOf = async (c: Context<Env>, proposal: MemoryProposal, settings: EffectiveSessionSettings, seen?: Map<string, Agent | undefined>) => {
    const session = await store.forTeam(teamOf(c)).findSession(proposal.sessionId);
    if (!session || (await hidden(teamOf(c), session, me(c), settings, seen))) return undefined;
    return { session, owns: proposal.ownerUserIds.length === 0 || proposal.ownerUserIds.includes(me(c)) };
  };
  const proposalView = async (c: Context<Env>, proposal: MemoryProposal, session: Session, owns: boolean, retentionDays: number) => {
    let opened;
    try {
      opened = await deps.memory!.linesOf(teamOf(c), proposal);
    } catch {
      // Lines that do not open (their key gone) leave this proposal out, never the list.
      deps.memory!.log("fairlead-agent-server: a memory proposal's lines did not open; left out");
      return undefined;
    }
    const lines = opened.map((line, i) => ({ n: i + 1, ...line }));
    return { id: proposal.id, sessionId: proposal.sessionId, agentId: session.agentId, origin: session.origin, ownerUserIds: proposal.ownerUserIds, lines, createdAt: proposal.createdAt, expiresAt: deps.memory!.expiresAt(proposal, retentionDays), mayApply: owns };
  };
  app.get("/teams/:teamId/memory/proposals", async (c) => {
    const role = await roleIn(c);
    if (!deps.memory || !role) return notFound(c, "Team not found");
    const retentionDays = (await directory.retentionDays(teamOf(c))) ?? TRANSCRIPT_DAYS;
    // With a memory service agents save themselves: nothing is proposed but what the person's own agents noted (ME10).
    if (deps.memoryService) return c.json({ proposals: (await deps.notes?.waiting(teamOf(c), me(c), retentionDays)) ?? [] });
    const settings = await deps.sessionSettings.forTeam(teamOf(c)).effective();
    const seen = new Map<string, Agent | undefined>();
    const proposals = [];
    for (const proposal of await deps.memory.store.forTeam(teamOf(c)).listOpenProposals()) {
      const found = deps.memory.isOpen(proposal, retentionDays) ? await proposalOf(c, proposal, settings, seen) : undefined;
      const view = found && (await proposalView(c, proposal, found.session, found.owns, retentionDays));
      if (view) proposals.push(view);
    }
    return c.json({ proposals });
  });

  app.post("/teams/:teamId/memory/proposals/:proposalId/apply", async (c) => {
    if (!deps.memory || !(await roleIn(c))) return notFound(c, "Team not found");
    // With a memory service a list is a session's notes, and its agent's owner alone decides on them (ME10).
    const session = deps.notes ? await store.forTeam(teamOf(c)).findSession(c.req.param("proposalId")) : undefined;
    const proposal = deps.memoryService ? undefined : await deps.memory.store.forTeam(teamOf(c)).findProposal(c.req.param("proposalId"));
    const found = proposal && (await proposalOf(c, proposal, await deps.sessionSettings.forTeam(teamOf(c)).effective()));
    if (deps.memoryService ? !session || (await agents.forTeam(teamOf(c)).findAgent(session.agentId))?.ownerUserId !== me(c) : !found) return notFound(c, "Proposal not found");
    if (found && !found.owns) return forbidden(c, "Not an owner");
    const given = await body(c);
    check(only(given, ["lines"]) && Array.isArray(given["lines"]) && (given["lines"] as unknown[]).length <= 100);
    // A note's answer names it by its own id: its number may be a later note's by now. An edit may say its last day too.
    const answers = (given["lines"] as Json[]).map((line) => {
      check(typeof line === "object" && line !== null && only(line, session ? ["id", "n", "action", "text", ...(line["action"] === "edit" ? ["until"] : [])] : ["n", "action", "text"]) && (!session || (typeof line["id"] === "string" && UUID.test(line["id"]))) && Number.isInteger(line["n"]) && ["save", "edit", "discard"].includes(line["action"] as string));
      check(line["text"] === undefined || typeof line["text"] === "string");
      const until = line["until"] as string | null | undefined;
      check(until === undefined || until === null || isDay(until));
      return { id: line["id"] as string, n: line["n"] as number, action: line["action"] as "save" | "edit" | "discard", ...(typeof line["text"] === "string" ? { text: line["text"] } : {}), ...(until === undefined ? {} : { until }) };
    });
    const days = (await directory.retentionDays(teamOf(c))) ?? TRANSCRIPT_DAYS;
    const outcome = await (proposal ? deps.memory.apply(teamOf(c), proposal, answers, me(c), days) : deps.notes!.decide(teamOf(c), session!, me(c), answers, days));
    if (outcome === "invalid") return c.json({ error: "Invalid request" }, 400);
    if (outcome === "closed") return c.json({ error: "Closed" }, 409);
    if (outcome === "host") return c.json({ error: "Host unavailable" }, 503);
    if ("unlisted" in outcome) return c.json({ error: "Does not name whom the note is about", lines: outcome.unlisted }, 409);
    return c.json({ applied: true, stale: outcome.stale });
  });

  // ---- questions: listed to the sessions' owners, whom a name stands for to whoever may read the session

  /** A question as whoever may answer it reads it; its agent, and its run's priority and due date (the trigger's), for a host's order. */
  const questionView = async (teamId: string, q: Question) => {
    const runs = store.forTeam(teamId);
    const [session, run, asked] = await Promise.all([runs.findSession(q.sessionId), runs.findRun(q.runId), openQuestion(sealer, q)]);
    return {
      id: q.id,
      sessionId: q.sessionId,
      agentId: session?.agentId ?? null,
      runId: q.runId,
      priority: run?.priority ?? null,
      dueOn: run?.dueOn ?? null,
      kind: q.kind,
      cause: q.cause,
      ...asked,
      state: q.state,
      createdAt: q.createdAt,
      answeredAt: q.answeredAt,
    };
  };

  app.get("/teams/:teamId/questions", async (c) => {
    if (!(await roleIn(c))) return notFound(c, "Team not found");
    const runs = store.forTeam(teamOf(c));
    const settings = await deps.sessionSettings.forTeam(teamOf(c)).effective();
    const owners = new Map<string, Agent | undefined>();
    const mine: Question[] = [];
    for (const q of await runs.listQuestions({ state: "open" })) {
      const session = await runs.findSession(q.sessionId);
      if (!session || (await hidden(teamOf(c), session, me(c), settings, owners))) continue;
      // Whom a name stands for is anybody's to say who may read the session, a personal agent's its owner's alone.
      const anybodys = q.kind === "subject" && owners.get(session.agentId)?.ownerUserId === null;
      if (anybodys || session.ownerUserIds.length === 0 || session.ownerUserIds.includes(me(c))) mine.push(q);
    }
    return c.json({ questions: await Promise.all(mine.map((q) => questionView(teamOf(c), q))) });
  });

  app.post("/teams/:teamId/questions/:questionId/answer", async (c) => {
    if (!(await roleIn(c))) return notFound(c, "Team not found");
    const given = await body(c);
    const subject = given["subject"] === null ? null : subjectRefOf(given["subject"]);
    if (given["subject"] === undefined) check(typeof given["answer"] === "string");
    else check(only(given, ["subject"]) && subject !== undefined);
    const runs = store.forTeam(teamOf(c));
    const question = await runs.findQuestion(c.req.param("questionId")!);
    const session = question && (await runs.findSession(question.sessionId));
    if (session && (await hidden(teamOf(c), session, me(c), await deps.sessionSettings.forTeam(teamOf(c)).effective()))) return notFound(c);
    const answered = await work.answer(teamOf(c), c.req.param("questionId")!, me(c), subject === undefined ? (given["answer"] as string) : { subject });
    return c.json(await questionView(teamOf(c), answered));
  });

  // ---- instance models (requirement 0006): the installation's admins keep them; every signed-in user lists the live ones, never a key's name

  const installationAdmin = (c: Context<Env>) => (c.get("caller").admin ? undefined : forbidden(c, "Installation admin required"));
  const instanceModels = () => deps.instance?.models;
  const instanceModelOf = async (c: Context<Env>) => {
    const refused = installationAdmin(c);
    if (refused) return { response: refused };
    const model = await instanceModels()?.find(c.req.param("modelId")!, now().toISOString());
    if (!model) return { response: notFound(c, "Instance model not found") };
    // A retired model never runs again: nothing about it changes but its history read.
    if (model.retiredAt !== null && c.req.method !== "GET") return { response: c.json({ error: "Instance model retired" }, 409) };
    return { model };
  };

  app.get("/instance-models", async (c) => {
    const models = instanceModels();
    if (!models) return c.json({ instanceModels: [] });
    if (c.get("caller").admin) return c.json({ instanceModels: await models.list({}, now().toISOString()) });
    return c.json({ instanceModels: (await models.list({ live: true }, now().toISOString())).map(instanceModelView) });
  });

  app.post("/instance-models", async (c) => {
    const refused = installationAdmin(c);
    if (refused) return refused;
    const given = await body(c);
    if (!deps.instance) return c.json({ error: "No instance model keys configured" }, 409);
    check(typeof given["price"] === "object" && given["price"] !== null);
    const settings = instanceSettingsOf(given, deps.instance.keyNames, deps.instance.identity === true);
    return c.json(await deps.instance.models.create(settings, priceOf(given["price"] as Json), now().toISOString()), 201);
  });

  app.patch("/instance-models/:modelId", async (c) => {
    const found = await instanceModelOf(c);
    if (found.response) return found.response;
    const given = await body(c);
    check(Number.isInteger(given["version"]));
    const changes: InstanceModelChanges = {};
    if ("name" in given) {
      check(NAME(given["name"]));
      changes.name = (given["name"] as string).trim();
    }
    if ("effort" in given) {
      check(given["effort"] === null || ["low", "medium", "high", "xhigh", "max"].includes(given["effort"] as string));
      changes.effort = given["effort"] as InstanceModel["effort"];
    }
    if ("keyName" in given) {
      check(found.model.provider !== "vertex" && typeof given["keyName"] === "string" && deps.instance!.keyNames.includes(given["keyName"]));
      changes.keyName = given["keyName"] as string;
    }
    if ("recommended" in given) {
      check(typeof given["recommended"] === "boolean");
      changes.recommended = given["recommended"] as boolean;
      // ponytail: read then written, two admins at once may pass a fourth; a count under a lock if that ever matters.
      if (changes.recommended && !found.model.recommended && (await deps.instance!.models.list({ live: true })).filter((m) => m.recommended).length >= MAX_RECOMMENDED)
        return c.json({ error: RECOMMENDED_FULL }, 409);
    }
    const next = await deps.instance!.models.update(found.model.id, given["version"] as number, changes, now().toISOString());
    return next ? c.json(next) : c.json({ error: "Changed meanwhile" }, 409);
  });

  app.post("/instance-models/:modelId/retire", async (c) => {
    const found = await instanceModelOf(c);
    if (found.response) return found.response;
    const retired = await deps.instance!.models.retire(found.model.id, now().toISOString());
    return retired ? c.json(retired) : c.json({ error: "Instance model retired" }, 409);
  });

  app.get("/instance-models/:modelId/prices", async (c) => {
    const found = await instanceModelOf(c);
    if (found.response) return found.response;
    return c.json({ prices: await deps.instance!.models.prices(found.model.id) });
  });

  app.post("/instance-models/:modelId/prices", async (c) => {
    const found = await instanceModelOf(c);
    if (found.response) return found.response;
    const given = await body(c);
    const stamp = now().toISOString();
    const validFrom = given["validFrom"] ?? stamp;
    check(typeof validFrom === "string" && !Number.isNaN(Date.parse(validFrom)) && Date.parse(validFrom) >= Date.parse(stamp));
    if (!(await deps.instance!.models.addPrice(found.model.id, priceOf(given), new Date(validFrom as string).toISOString()))) return c.json({ error: "A price starts then already" }, 409);
    return c.json({ prices: await deps.instance!.models.prices(found.model.id) }, 201);
  });

  // ---- session settings (requirement 0004, ADR 0008): the installation's admins set each default and whether teams may override it; a team's admins override it while they may

  app.get("/session-settings", async (c) => installationAdmin(c) ?? c.json(await deps.sessionSettings.installation()));

  app.put("/session-settings", async (c) => {
    const refused = installationAdmin(c);
    if (refused) return refused;
    const given = (await c.req.json().catch(() => undefined)) as unknown;
    check(
      isJson(given) &&
        only(given, SESSION_SETTING_NAMES) &&
        Object.entries(given).every(([name, one]) => {
          return isJson(one) && only(one, ["default", "teamOverride"]) && isSessionSettingValue(name, one["default"]) && typeof one["teamOverride"] === "boolean";
        }),
    );
    await deps.sessionSettings.setInstallation(given as Partial<InstallationSessionSettings>);
    return c.json(await deps.sessionSettings.installation());
  });

  app.get("/teams/:teamId/session-settings", async (c) => {
    if (!(await roleIn(c))) return notFound(c, "Team not found");
    return c.json(await deps.sessionSettings.forTeam(teamOf(c)).read());
  });

  app.put("/teams/:teamId/session-settings", async (c) => {
    const role = await roleIn(c);
    if (!role) return notFound(c, "Team not found");
    if (role !== "admin") return forbidden(c, "Team admin required");
    const given = (await c.req.json().catch(() => undefined)) as unknown;
    check(isJson(given) && only(given, SESSION_SETTING_NAMES) && Object.entries(given).every(([name, value]) => value === null || isSessionSettingValue(name, value)));
    const team = deps.sessionSettings.forTeam(teamOf(c));
    const view = await team.read();
    // Clearing is always allowed; a value where the installation lets teams override, else only a number up to its own.
    if (Object.entries(given as Json).some(([name, value]) => value !== null && !teamMayStore(view[name as keyof typeof view], value as string | number))) return c.json({ error: "Not overridable" }, 409);
    await team.set(given as TeamSessionSettingChanges, now());
    return c.json(await team.read());
  });

  // ---- a team's hold (ADR 0010, rule 6): its members and installation admins read both holds; an installation admin sets and lifts the manual one, the host its own above

  /** 404 unless the caller is in the team or an installation admin, and the directory has it. */
  const holdRefused = async (c: Context<Env>) =>
    (!(await roleIn(c)) && !c.get("caller").admin) || !(await directory.findTeam(teamOf(c))) ? notFound(c, "Team not found") : undefined;

  app.get("/teams/:teamId/hold", async (c) => (await holdRefused(c)) ?? c.json(holdView(await store.forTeam(teamOf(c)).holds())));

  app.put("/teams/:teamId/hold", async (c) => (await holdRefused(c)) ?? installationAdmin(c) ?? c.json(await setHold(teamOf(c), "manual", await c.req.json().catch(() => undefined), me(c))));

  // ---- credit (requirement 0006): every member reads the team's; an installation admin overrides the budget and adds or corrects grants; the team's admins set caps

  const creditOf = async (c: Context<Env>) => {
    const role = await roleIn(c);
    if (!role && !c.get("caller").admin) return { response: notFound(c, "Team not found") };
    if (!deps.instance || !(await directory.findTeam(teamOf(c)))) return { response: notFound(c, "Team not found") };
    return { role, credit: deps.instance.credit.forTeam(teamOf(c)) };
  };

  app.get("/teams/:teamId/credit", async (c) => {
    const found = await creditOf(c);
    if (found.response) return found.response;
    return c.json(await found.credit.get(now()));
  });

  app.put("/teams/:teamId/credit", async (c) => {
    const found = await creditOf(c);
    if (found.response) return found.response;
    if (!c.get("caller").admin) return forbidden(c, "Installation admin required");
    const given = await body(c);
    check(only(given, ["overrideMicros"]) && "overrideMicros" in given && (given["overrideMicros"] === null || MICROS(given["overrideMicros"])));
    await found.credit.setOverride(given["overrideMicros"] as number | null, now());
    return c.json(await found.credit.get(now()));
  });

  app.get("/teams/:teamId/credit/grants", async (c) => {
    const found = await creditOf(c);
    if (found.response) return found.response;
    if (found.role !== "admin" && !c.get("caller").admin) return forbidden(c, "Team admin required");
    return c.json({ grants: await found.credit.listGrants() });
  });

  app.post("/teams/:teamId/credit/grants", async (c) => {
    const found = await creditOf(c);
    if (found.response) return found.response;
    if (!c.get("caller").admin) return forbidden(c, "Installation admin required");
    const given = await body(c);
    // An admin's grant may correct one (a negative amount), always with a note.
    check(only(given, ["amountMicros", "reference", "note"]) && AMOUNT(given["amountMicros"]) && given["amountMicros"] !== 0 && REFERENCE(given["reference"]) && NAME(given["note"], 500));
    const { grant, created } = await found.credit.grant({ amountMicros: given["amountMicros"] as number, reference: given["reference"] as string, note: (given["note"] as string).trim(), grantedBy: "admin" }, now());
    return c.json(grant, created ? 201 : 200);
  });

  /** A cap's subject in the team: a live agent of it, or one of its members. */
  const capOf = async (c: Context<Env>) => {
    const found = await creditOf(c);
    if (found.response) return found;
    if (found.role !== "admin") return { response: forbidden(c, "Team admin required") };
    const subject = c.req.param("subject");
    const id = c.req.param("subjectId")!;
    if (subject === "agent") {
      const agent = UUID.test(id) ? await agents.forTeam(teamOf(c)).findAgent(id) : undefined;
      if (!agent || agent.removedAt !== null) return { response: notFound(c, "Agent not found") };
    } else if (subject === "user") {
      if (!(await directory.roleOf(teamOf(c), id))) return { response: notFound(c, "Member not found") };
    } else return { response: notFound(c) };
    return { credit: found.credit, subject: subject as "agent" | "user", id };
  };

  app.put("/teams/:teamId/credit/caps/:subject/:subjectId", async (c) => {
    const found = await capOf(c);
    if (found.response) return found.response;
    const given = await body(c);
    check(only(given, ["monthlyMicros"]) && MICROS(given["monthlyMicros"]));
    await found.credit.setCap(found.subject, found.id, given["monthlyMicros"] as number);
    return c.json(await found.credit.get(now()));
  });

  app.delete("/teams/:teamId/credit/caps/:subject/:subjectId", async (c) => {
    const found = await capOf(c);
    if (found.response) return found.response;
    if (!(await found.credit.removeCap(found.subject, found.id))) return notFound(c, "Cap not found");
    return c.body(null, 204);
  });

  // ---- usage: the team's admins; an installation admin sees each team's totals only

  const range = (c: Context<Env>) => {
    const today = now().toISOString().slice(0, 10);
    const from = c.req.query("from") ?? `${today.slice(0, 8)}01`;
    const to = c.req.query("to") ?? today;
    check(DAY.test(from) && DAY.test(to) && from <= to);
    return { from, to };
  };

  app.get("/teams/:teamId/usage", async (c) => {
    const refused = await adminOnly(c);
    if (refused) return refused;
    const { from, to } = range(c);
    const team = store.forTeam(teamOf(c));
    return c.json({ from, to, usage: await team.listUsage(from, to), instanceUsage: await team.listInstanceUsage(from, to) });
  });

  app.get("/usage", async (c) => {
    if (!c.get("caller").admin) return forbidden(c, "Installation admin required");
    const { from, to } = range(c);
    const teams = [];
    for (const team of await directory.allTeams()) {
      const rows = await store.forTeam(team.id).listUsage(from, to);
      const sum = (key: "sessions" | "runs" | "inputTokens" | "outputTokens" | "cachedReadTokens" | "cacheWriteTokens" | "costMicros") => rows.reduce((total, row) => total + row[key], 0);
      teams.push({
        teamId: team.id,
        name: team.name,
        sessions: sum("sessions"),
        runs: sum("runs"),
        inputTokens: sum("inputTokens"),
        outputTokens: sum("outputTokens"),
        cachedReadTokens: sum("cachedReadTokens"),
        cacheWriteTokens: sum("cacheWriteTokens"),
        costMicros: sum("costMicros"),
      });
    }
    return c.json({ from, to, teams });
  });

  return app;
}
