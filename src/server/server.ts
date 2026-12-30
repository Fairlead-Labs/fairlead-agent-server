import { Hono } from "hono";
import { createDirectory, type Directory } from "../directory/index.js";
import type { TransactionalSqlDatabase } from "../db/sql-database.js";
import { PostgresAgentStore } from "../agents.js";
import { PostgresConnectionStore } from "../connections.js";
import { createTeamSealer, PostgresTeamKeyStore, type KeyWrapper } from "../keys.js";
import { noNotifier, type Notifier } from "../notify.js";
import { createRunner, type RunnerDependencies } from "../runner.js";
import { createAccountDeletion, emptyGoneTeams } from "../deletion.js";
import { createScheduler } from "../scheduler.js";
import { PostgresRunStore } from "../store.js";
import { createToolHub } from "../tools.js";
import { createWork } from "../work.js";
import { createCoordination, PostgresCoordinationStore } from "../coordinator.js";
import type { TeamIdentity } from "../model/index.js";
import { PostgresInstanceModelStore, type InstanceIdentity } from "../instance-models.js";
import { PostgresCreditStore } from "../credit.js";
import { PostgresSessionSettingsStore } from "../session-settings.js";
import { createHostSourceCheck, createMemory, noSourceCheck, PostgresMemoryStore } from "../memory.js";
import { createMemoryService } from "../memory-service.js";
import { createHostSubjects } from "../subjects.js";
import { createNotes } from "../notes.js";
import { createApiApp } from "./api.js";
import { createDirectoryApp } from "./directory-api.js";
import { createOidcVerifier } from "./oidc.js";
import type { ManagedKind } from "./managed.js";
import { noSenders, type TriggerSenders } from "./senders.js";

export { migrateDatabase, SERVER_SCHEMA } from "../migrations.js";
export { hostIdentitySender, hostTokenSender, noSenders, type TriggerSenders } from "./senders.js";
export type { Caller } from "./oidc.js";
export { MANAGED_KINDS, type ManagedKind } from "./managed.js";

/**
 * The server wired as its entry point wires it, without reading the
 * environment (requirement 0002, HK15): the package export `./server`, so a
 * host boots the server in its own tests. The entry point
 * (`src/server/index.ts`) reads the environment and calls this.
 */
export interface ServerOptions {
  /** Postgres, migrated (`migrateDatabase`), its connections searching `agent_server` first. */
  db: TransactionalSqlDatabase;
  /** What wraps the teams' keys: `localKeyWrapper` or `cloudKmsKeyWrapper`. */
  keyWrapper: KeyWrapper;
  /** This server's own address: the OAuth callback and its client ID metadata document. */
  publicUrl: string;
  /** The provider people sign in at; roles in `groups`, admins holding `agent-server-admin`, unless named. */
  oidc: { issuer: string; audience: string; rolesClaim?: string; adminRole?: string };
  /** Who creates teams: installation admins (default) or every user. */
  teamCreation?: "users" | "admins";
  /** Origins whose browsers may call; none by default. */
  corsOrigins?: readonly string[];
  /** The host connection: its MCP address and the server's token there. */
  hostMcp?: { url: string; token: () => Promise<string> };
  /** The host's source check (requirement 0005, *The memory*): its address and the server's token there; without it no host source is readable. */
  hostSourceCheck?: { url: string; token: () => Promise<string> };
  /** The host's word on whom its names stand for (ADR 0013): its address and the server's token there; without it nothing is saved about anybody. */
  hostSubjects?: { url: string; token: () => Promise<string> };
  /** A memory service in place of the server's own memory, for every team (ADR 0012): its MCP address and the server's token there; the own memory by default. */
  memoryService?: { url: string; token: () => Promise<string> };
  /** Who may send triggers; nobody by default. */
  senders?: TriggerSenders;
  /** What the host manages (ADR 0010): a person's call to a route of one of these kinds is 403; nothing by default. Needs `senders`. */
  hostManages?: readonly ManagedKind[];
  /** Who besides the host may act for its agents on their parked hand-overs and recall (requirement 0005, OA10); nobody by default. */
  agentCallers?: TriggerSenders;
  /** Who may ask before deleting an account (`POST /users/deletion-check`) and tell of a deleted one (`POST /users/deleted`): the sign-in service's identity (`hostIdentitySender`); nobody by default. */
  accountDeletionCallers?: TriggerSenders;
  /** Where the work is announced; nowhere by default. */
  notifier?: Notifier;
  /** The teams' cloud identities; none by default (API-key profiles only). */
  identity?: TeamIdentity;
  /** The installation's API keys for instance models, by name (requirement 0006); none by default. */
  instanceModelKeys?: ReadonlyMap<string, string>;
  /** The installation's own cloud identity, for an instance model on Vertex AI; none by default. */
  instanceIdentity?: InstanceIdentity;
  /** The coordinator's loop window in hours (requirement 0005, LP1); default 24. */
  coordinatorLoopHours?: number;
  /** How long a hand-over parked with an agent of the host waits, in hours (requirement 0005, OA5); default 72. */
  coordinatorParkedHours?: number;
  /** The model client for a run; default the adapters over `fetch`. */
  client?: RunnerDependencies["client"];
  now?: () => Date;
}

export interface AgentServer {
  /** `GET /health`, the host's triggers, the OAuth callback and the API. */
  app: Hono;
  directory: Directory;
  work: ReturnType<typeof createWork>;
  runner: ReturnType<typeof createRunner>;
  /** Not started: `start()` runs it on its timer, `tick()` once. */
  scheduler: ReturnType<typeof createScheduler>;
}

const noIdentity: TeamIdentity = {
  googleAccessToken: () => Promise.reject(new Error("No team identity configured")),
  awsCredentials: () => Promise.reject(new Error("No team identity configured")),
  azureAccessToken: () => Promise.reject(new Error("No team identity configured")),
};

export function createServer(options: ServerOptions): AgentServer {
  const { db } = options;
  // What the host manages it does with its own credential (ADR 0010, rule 4): without one, nobody could.
  if ((options.hostManages ?? []).length > 0 && !options.senders) throw new Error("Managing kinds needs the host's credential (senders)");
  const managed = options.hostManages ?? [];
  const now = options.now ?? (() => new Date());
  const store = new PostgresRunStore(db);
  const agents = new PostgresAgentStore(db);
  const connections = new PostgresConnectionStore(db);
  const directory = createDirectory(db, { now });
  const sealer = createTeamSealer({ store: new PostgresTeamKeyStore(db), wrapper: options.keyWrapper, now });
  const notifier = options.notifier ?? noNotifier;
  const tools = createToolHub({ host: options.hostMcp, connections, sealer, now });
  const instanceModels = new PostgresInstanceModelStore(db);
  const instanceKeys = options.instanceModelKeys ?? new Map<string, string>();
  const credit = new PostgresCreditStore(db);
  const instance = { models: instanceModels, credit, keys: instanceKeys, ...(options.instanceIdentity ? { identity: options.instanceIdentity } : {}) };
  const subjects = options.hostSubjects ? createHostSubjects(options.hostSubjects) : undefined;
  const work = createWork({ store, agents, directory, sealer, notifier, now, ...(subjects ? { subjects } : {}) });
  const sourceCheck = options.hostSourceCheck ? createHostSourceCheck(options.hostSourceCheck) : undefined;
  const memory = createMemory({ store: new PostgresMemoryStore(db), runs: store, connections, sealer, now, ...(sourceCheck ? { check: sourceCheck } : {}) });
  const memoryService = options.memoryService ? createMemoryService({ ...options.memoryService, connections }) : undefined;
  const notes = memoryService ? createNotes({ db, runs: store, sealer, service: memoryService, check: sourceCheck ?? noSourceCheck, ...(subjects ? { subjects } : {}), now }) : undefined;
  const coordination = createCoordination({
    store: new PostgresCoordinationStore(db), runs: store, agents, directory, connections, sealer, work, notifier, now, ...(sourceCheck ? { sourceCheck } : {}),
    ...(options.coordinatorLoopHours !== undefined ? { loopHours: options.coordinatorLoopHours } : {}),
    ...(options.coordinatorParkedHours !== undefined ? { parkedHours: options.coordinatorParkedHours } : {}),
  });
  const runner = createRunner({ store, agents, directory, sealer, tools, identity: options.identity ?? noIdentity, instance, notifier, coordination, memory, ...(memoryService && notes ? { memoryService, notes } : {}), ...(subjects ? { subjects } : {}), now, ...(options.client ? { client: options.client } : {}) });
  const scheduler = createScheduler({ store, agents, directory, runner, credit, memory, proposes: !memoryService, ...(notes ? { notes } : {}), coordination, goneTeams: () => emptyGoneTeams(db, memoryService), ...(memoryService ? { dueFacts: memoryService.forgetDue } : {}), now });
  const verify = createOidcVerifier({ rolesClaim: "groups", adminRole: "agent-server-admin", ...options.oidc });

  const app = new Hono();
  app.get("/health", (c) => c.json({ status: "ok", service: "fairlead-agent-server" }));
  // After the health check: the host's triggers and the OAuth callback, then a signed-in user's calls (requirements 0003, 0004).
  app.route(
    "/",
    createApiApp({ directory, verify, store, agents, connections, sealer, work, coordination, memory, ...(memoryService && notes ? { memoryService, notes } : {}), ...(subjects ? { subjects } : {}), sessionSettings: new PostgresSessionSettingsStore(db), senders: options.senders ?? noSenders, ...(options.agentCallers ? { agentCallers: options.agentCallers } : {}),
      instance: { models: instanceModels, credit, keyNames: [...instanceKeys.keys()], identity: options.instanceIdentity !== undefined },
      ...(options.accountDeletionCallers ? { accountDeletion: { callers: options.accountDeletionCallers, deleteUser: createAccountDeletion({ db, directory, work, now }) } } : {}),
      managed, notifier, publicUrl: options.publicUrl, now, ...(options.corsOrigins ? { corsOrigins: options.corsOrigins } : {}) }),
  );
  app.route("/", createDirectoryApp({ directory, verify, teamCreation: options.teamCreation ?? "admins", managed }));
  return { app, directory, work, runner, scheduler };
}
