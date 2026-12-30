import { randomUUID } from "node:crypto";
import {
  createCoordination,
  PostgresCoordinationStore,
  createModelClient,
  createRunner,
  createScheduler,
  createToolHub,
  createWork,
  PostgresAgentStore,
  PostgresConnectionStore,
  PostgresRunStore,
  type Agent,
  type OrganizationProfileStore,
  type Notifier,
  type RunTool,
  type TeamIdentity,
  type WorkEvent,
  type Coordination,
} from "../../src/index.js";
import { createDirectory, type Directory } from "../../src/directory/index.js";
import { PostgresInstanceModelStore } from "../../src/instance-models.js";
import { PostgresCreditStore } from "../../src/credit.js";
import { PostgresSessionSettingsStore } from "../../src/session-settings.js";
import { startFakeAnthropic, startFakeMcp, startFakeSourceCheck, type FakeAnthropic, type FakeMcp, type FakeSourceCheck, type FakeTool } from "../../src/testing/index.js";
import { createHostSourceCheck } from "../../src/sources.js";
import { createMemoryService, type MemoryService } from "../../src/memory-service.js";
import { emptyGoneTeams } from "../../src/deletion.js";
import { database, newAgent, newProfile, sealerFor } from "./db.js";

/**
 * The server's parts wired as the entry point wires them, on PGlite, a
 * fake Anthropic API and a fake host MCP service; the clock is the test's.
 */

export const MODEL = "claude-sonnet-5-5";
export const HOST_TOKEN = "host-token-of-the-agent-server-0001";

/** Anthropic answers, as the API sends them. */
export const say = (text: string, usage = { input: 1_000, output: 20 }) => ({
  id: `msg_${randomUUID().slice(0, 8)}`,
  type: "message",
  role: "assistant",
  model: MODEL,
  content: [{ type: "text", text }],
  stop_reason: "end_turn",
  stop_details: null,
  usage: { input_tokens: 10, cache_creation_input_tokens: usage.input - 10, cache_read_input_tokens: 0, output_tokens: usage.output },
});
export const call = (name: string, input: Record<string, unknown> = {}, id = `toolu_${randomUUID().replaceAll("-", "").slice(0, 12)}`, usage = { input: 1_000, output: 20 }) => ({
  id: `msg_${randomUUID().slice(0, 8)}`,
  type: "message",
  role: "assistant",
  model: MODEL,
  content: [{ type: "tool_use", id, name, input }],
  stop_reason: "tool_use",
  stop_details: null,
  usage: { input_tokens: 10, cache_creation_input_tokens: usage.input - 10, cache_read_input_tokens: 0, output_tokens: usage.output },
});

export const noIdentity: TeamIdentity = {
  googleAccessToken: () => Promise.reject(new Error("none")),
  awsCredentials: () => Promise.reject(new Error("none")),
  azureAccessToken: () => Promise.reject(new Error("none")),
};

export interface World {
  /** The database, for what a test sets or reads beside the stores. */
  db: Awaited<ReturnType<typeof database>>;
  at: Date;
  advance(ms: number): void;
  directory: Directory;
  store: PostgresRunStore;
  agents: PostgresAgentStore;
  connections: PostgresConnectionStore;
  /** The installation's models; the key `anthropic` is the fake's. */
  instanceModels: PostgresInstanceModelStore;
  credit: PostgresCreditStore;
  /** The installation's and the teams' session settings. */
  sessionSettings: PostgresSessionSettingsStore;
  sealer: ReturnType<typeof sealerFor>;
  anthropic: FakeAnthropic;
  host: FakeMcp;
  /** The host's tools, changeable per test. */
  hostTools: FakeTool[];
  events: WorkEvent[];
  runner: ReturnType<typeof createRunner>;
  work: ReturnType<typeof createWork>;
  /** The coordinators (requirement 0005), their window 24 hours. */
  coordination: Coordination;
  /** With `startWorld({ memory: true })`: the memory service, answering every recall `found`, its client, and the host's source check the coordination asks. */
  memory: FakeMcp;
  memoryService: MemoryService;
  found: () => object | Promise<object>;
  sourceCheck: FakeSourceCheck;
  /** The runner's operator lines, as they would go to stderr. */
  logs: string[];
  scheduler: ReturnType<typeof createScheduler>;
  /** A team with an admin, a member and an agent on a Claude profile. */
  team(overrides?: Partial<Agent>): Promise<{ teamId: string; organizationId: string; admin: string; member: string; agent: Agent }>;
  /** The profiles of the team's organization. */
  profiles(teamId: string): Promise<OrganizationProfileStore>;
  /** The organization a team sits in. */
  organizationOf(teamId: string): Promise<string>;
  /** One scheduler pass, awaiting the runs it started. */
  tick(): Promise<void>;
  close(): Promise<void>;
}

export async function startWorld({ memory = false }: { memory?: boolean } = {}): Promise<World> {
  const db = await database();
  const world = { db, at: new Date("2026-11-21T09:00:00.000Z"), logs: [] as string[] } as World;
  const log = (line: string) => void world.logs.push(line);
  const now = () => world.at;
  world.advance = (ms) => {
    world.at = new Date(world.at.getTime() + ms);
  };
  world.directory = createDirectory(db, { now });
  world.store = new PostgresRunStore(db);
  world.agents = new PostgresAgentStore(db);
  world.connections = new PostgresConnectionStore(db);
  world.sealer = sealerFor(db);
  world.instanceModels = new PostgresInstanceModelStore(db);
  world.credit = new PostgresCreditStore(db);
  world.sessionSettings = new PostgresSessionSettingsStore(db);
  world.anthropic = await startFakeAnthropic();
  world.hostTools = [];
  world.host = await startFakeMcp({ tools: world.hostTools, auth: { token: HOST_TOKEN } });
  world.events = [];
  const notifier: Notifier = { notify: (event) => void world.events.push(event) };
  const tools = createToolHub({ host: { url: world.host.url, token: async () => HOST_TOKEN }, connections: world.connections, sealer: world.sealer, now });
  world.work = createWork({ store: world.store, agents: world.agents, directory: world.directory, sealer: world.sealer, notifier, now });
  const check = memory ? (world.sourceCheck = await startFakeSourceCheck()) && createHostSourceCheck({ url: world.sourceCheck.url, token: async () => world.sourceCheck.token, timeoutMs: 500 }) : undefined;
  if (memory) {
    world.found = () => ({ facts: [], documents: [], unassigned: [] });
    world.memory = await startFakeMcp({ tools: [{ name: "recall", answer: async () => ({ text: "", structured: await world.found() }) }] });
    world.memoryService = createMemoryService({ url: world.memory.url, token: async () => "token-at-the-memory-service-00000001", connections: world.connections });
  }
  world.coordination = createCoordination({ store: new PostgresCoordinationStore(db), runs: world.store, agents: world.agents, directory: world.directory, connections: world.connections, sealer: world.sealer, work: world.work, notifier, now, ...(check ? { sourceCheck: check } : {}) });
  world.runner = createRunner({
    store: world.store,
    agents: world.agents,
    directory: world.directory,
    sealer: world.sealer,
    tools,
    identity: noIdentity,
    instance: { models: world.instanceModels, credit: world.credit, keys: new Map([["anthropic", world.anthropic.apiKey]]) },
    notifier,
    coordination: world.coordination,
    ...(memory ? { memoryService: world.memoryService } : {}),
    now,
    log,
    client: (choice, context) => createModelClient(choice.target.provider === "claude-api" ? { ...choice.target, baseUrl: world.anthropic.url } : choice.target, context),
  });
  world.scheduler = createScheduler({ store: world.store, agents: world.agents, directory: world.directory, runner: world.runner, credit: world.credit, coordination: world.coordination, goneTeams: () => emptyGoneTeams(db), now, onError: (error) => { throw error; } });
  world.tick = async () => {
    await Promise.all(await world.scheduler.tick());
  };
  world.team = async (overrides = {}) => {
    const sign = (name: string) => world.directory.signIn({ issuer: "https://id.example.test", subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 6)}@example.test` });
    const [admin, member] = [await sign("ada"), await sign("bob")];
    const team = await world.directory.createTeam(admin.id, "Finance");
    await world.directory.addMember(team.id, member.id, "member");
    const profile = newProfile(team.organizationId, { model: MODEL, apiKey: await world.sealer.seal(team.organizationId, "model-key", world.anthropic.apiKey) });
    await world.agents.forOrganization(team.organizationId).insertProfile(profile);
    const agent = newAgent(team.id, { profileId: profile.id, ...overrides });
    await world.agents.forTeam(team.id).insertAgent(agent);
    return { teamId: team.id, organizationId: team.organizationId, admin: admin.id, member: member.id, agent };
  };
  world.organizationOf = async (teamId) => (await world.directory.findTeam(teamId))!.organizationId;
  world.profiles = async (teamId) => world.agents.forOrganization(await world.organizationOf(teamId));
  world.close = async () => {
    await world.anthropic.close();
    await world.host.close();
    await world.sourceCheck?.close();
    await world.memory?.close();
    await db.close();
  };
  return world;
}

/** The text of every user message the fake model was sent in its `n`th request (0-based; -1 the last). */
export function sentTo(anthropic: FakeAnthropic, n = -1): string {
  const request = anthropic.requests.filter((r) => r.route === "claude-api").at(n)!;
  return JSON.stringify(request.body.messages);
}

export type { RunTool };
