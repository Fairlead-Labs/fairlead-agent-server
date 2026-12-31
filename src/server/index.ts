import { serve } from "@hono/node-server";
import pg from "pg";
import { CLOUD_KMS_URL, isSecureUrl, KMS_CRYPTO_KEY_PATTERN, metadataAccessToken, metadataIdentityToken } from "../google.js";
import { poolDatabase } from "../db/sql-database.js";
import { cloudKmsKeyWrapper, createTeamIdentity, createWebhookNotifier, DRAIN_MS, localKeyWrapper, migrateDatabase, SERVER_SCHEMA, WEBHOOK_SECRET } from "../index.js";
import { MANAGED_KINDS, type ManagedKind } from "./managed.js";
import { createServer } from "./server.js";
import { hostIdentitySender, hostTokenSender, noSenders } from "./senders.js";

/**
 * The entry point (requirement 0002, HK2–HK7, HK13):
 * the one place the environment is read. A missing or malformed value stops
 * the start, naming the variable and never echoing a value. Nothing here
 * requires a cloud provider: each of the two choices below has a portable
 * way and a Google Cloud way, and exactly one of the two is set.
 * `docs/configuration.md` is the reference.
 *
 * - DATABASE_URL: Postgres.
 * - OIDC_ISSUER and OIDC_AUDIENCE: the provider users sign in at and this
 *   server's audience in its tokens; OIDC_ROLES_CLAIM (default `groups`)
 *   and OIDC_ADMIN_ROLE (default `agent-server-admin`) name the
 *   installation admins; TEAM_CREATION is `admins` (default) or `users`.
 * - The key that wraps the teams' keys: LOCAL_KEY (32 bytes,
 *   base64) or KMS_KEY (a Cloud KMS key; KMS_ENDPOINT /
 *   GCE_METADATA_HOST for a fake).
 * - PUBLIC_URL: this server's own address (the OAuth callback and its
 *   client ID metadata document).
 * - The host (all optional): HOST_MCP_URL, its tools, signed in to with
 *   HOST_MCP_TOKEN or HOST_MCP_AUDIENCE (a Google identity token);
 *   its triggers admitted by HOST_TOKEN or a token of HOST_ISSUER for
 *   HOST_AUDIENCE naming HOST_SUBJECT; its agent caller, admitted only
 *   for its agents' parked hand-overs and recall, by HOST_AGENT_CALLER_TOKEN
 *   (with HOST_TOKEN) or HOST_AGENT_CALLER_SUBJECT (with HOST_ISSUER, the
 *   same audience); HOST_WEBHOOK_URL, told of
 *   the work, signed with HOST_WEBHOOK_SECRET (`whsec_…`) or
 *   HOST_WEBHOOK_AUDIENCE (a Google identity token); HOST_SOURCE_CHECK_URL,
 *   the host's source check for the memory, signed in to with
 *   HOST_SOURCE_CHECK_TOKEN or HOST_SOURCE_CHECK_AUDIENCE (a Google
 *   identity token); HOST_SUBJECTS_URL, asked whom its names stand for
 *   (ADR 0013), signed in to with HOST_SUBJECTS_TOKEN or
 *   HOST_SUBJECTS_AUDIENCE (a Google identity token).
 * - The memory service (optional): MEMORY_URL, signed in to with
 *   MEMORY_TOKEN or MEMORY_AUDIENCE (a Google identity token). Unset, no
 *   team has a memory.
 * - HOST_MANAGES (optional): comma-separated kinds of agents, sessions,
 *   coordinator, directory, connections that the host manages (ADR 0010):
 *   a person's change to one is refused; needs HOST_TOKEN or HOST_ISSUER.
 *   Unset or empty, the host manages nothing.
 * - Deleted accounts (optional, all three or none): ACCOUNT_DELETION_ISSUER,
 *   ACCOUNT_DELETION_AUDIENCE and ACCOUNT_DELETION_SUBJECT, the sign-in
 *   service's identity admitted at `POST /users/deletion-check` and
 *   `POST /users/deleted`.
 * - CORS_ORIGINS (optional): comma-separated https origins whose browsers
 *   may call the API (http only on loopback); none by default.
 * The database is migrated at every start.
 * - TEAM_IDENTITY_PROJECT (optional): the Google Cloud project
 *   holding each team's service account (`ag-<27 hex>@…`), which this
 *   service impersonates for Vertex AI, Bedrock (STS, audience
 *   AWS_STS_AUDIENCE, default sts.amazonaws.com) and Azure (Entra).
 *   Unset, only API-key profiles run; a cloud profile's run ends unfinished.
 * - Instance models (requirement 0006, optional): INSTANCE_MODEL_KEYS, a
 *   JSON list of `{ name, env }` naming each of the installation's API keys
 *   and the variable it is read from; INSTANCE_IDENTITY `google`, the
 *   installation's own identity (the metadata server) for Vertex AI.
 * - Coordinators (requirement 0005, optional): COORDINATOR_LOOP_HOURS, the
 *   loop window (24 unless set), and COORDINATOR_PARKED_HOURS, how long a
 *   hand-over parked with an agent of the host waits (72 unless set); whole
 *   hours from 1 to 720.
 */

function fail(message: string): never {
  console.error(`fairlead-agent-server: ${message}`);
  process.exit(1);
}

const env = process.env;

const required = (name: string): string => env[name] || fail(`${name} is required`);
const secureUrl = (name: string): string => {
  const value = required(name);
  if (!isSecureUrl(value) || value.includes("#")) fail(`${name} must be an https URL (http only on loopback) without a fragment`);
  return value;
};

const databaseUrl = required("DATABASE_URL");
if (!/^postgres(ql)?:\/\/[^\s]+$/.test(databaseUrl)) fail("DATABASE_URL must be a postgres:// URL");
/** Exactly one of a Google Cloud way and a portable way; answers which, with its value. */
const oneOf = (google: string, portable: string): { google: string } | { portable: string } => {
  const [g, p] = [env[google] || undefined, env[portable] || undefined];
  if (g !== undefined && p !== undefined) fail(`Set either ${google} or ${portable}, not both`);
  if (g !== undefined) return { google: g };
  if (p !== undefined) return { portable: p };
  return fail(`${google} or ${portable} is required`);
};
const sharedToken = (name: string, value: string): string => (/^[\x21-\x7e]{32,512}$/.test(value) ? value : fail(`${name} must be 32 to 512 printable characters without spaces`));

const keyChoice = oneOf("KMS_KEY", "LOCAL_KEY");
if ("google" in keyChoice && !KMS_CRYPTO_KEY_PATTERN.test(keyChoice.google)) fail("KMS_KEY must name a Cloud KMS crypto key (projects/…/locations/…/keyRings/…/cryptoKeys/…)");
const localKey = "portable" in keyChoice ? Buffer.from(keyChoice.portable, "base64") : undefined;
if (localKey && (localKey.length !== 32 || localKey.toString("base64") !== (keyChoice as { portable: string }).portable)) fail("LOCAL_KEY must be 32 bytes in base64");
if (env["KMS_ENDPOINT"] !== undefined) secureUrl("KMS_ENDPOINT");
const publicUrl = secureUrl("PUBLIC_URL").replace(/\/$/, "");
/** An optional pair: neither, or the URL with exactly one of its two ways. */
const optionalOneOf = (url: string, google: string, portable: string) => {
  if (!env[url]) {
    if (env[google] || env[portable]) fail(`${google} and ${portable} need ${url}`);
    return undefined;
  }
  return { url: secureUrl(url), way: oneOf(google, portable) };
};
const hostMcp = optionalOneOf("HOST_MCP_URL", "HOST_MCP_AUDIENCE", "HOST_MCP_TOKEN");
if (hostMcp && "portable" in hostMcp.way) sharedToken("HOST_MCP_TOKEN", hostMcp.way.portable);
if (hostMcp && "google" in hostMcp.way) secureUrl("HOST_MCP_AUDIENCE");
const hostWebhook = optionalOneOf("HOST_WEBHOOK_URL", "HOST_WEBHOOK_AUDIENCE", "HOST_WEBHOOK_SECRET");
if (hostWebhook && "portable" in hostWebhook.way && !WEBHOOK_SECRET.test(hostWebhook.way.portable)) fail("HOST_WEBHOOK_SECRET must be a whsec_ secret (24 or more bytes in base64)");
if (hostWebhook && "google" in hostWebhook.way) secureUrl("HOST_WEBHOOK_AUDIENCE");
const hostSourceCheck = optionalOneOf("HOST_SOURCE_CHECK_URL", "HOST_SOURCE_CHECK_AUDIENCE", "HOST_SOURCE_CHECK_TOKEN");
if (hostSourceCheck && "portable" in hostSourceCheck.way) sharedToken("HOST_SOURCE_CHECK_TOKEN", hostSourceCheck.way.portable);
if (hostSourceCheck && "google" in hostSourceCheck.way) secureUrl("HOST_SOURCE_CHECK_AUDIENCE");
const hostSubjects = optionalOneOf("HOST_SUBJECTS_URL", "HOST_SUBJECTS_AUDIENCE", "HOST_SUBJECTS_TOKEN");
if (hostSubjects && "portable" in hostSubjects.way) sharedToken("HOST_SUBJECTS_TOKEN", hostSubjects.way.portable);
if (hostSubjects && "google" in hostSubjects.way) secureUrl("HOST_SUBJECTS_AUDIENCE");
const memoryService = optionalOneOf("MEMORY_URL", "MEMORY_AUDIENCE", "MEMORY_TOKEN");
if (memoryService && "portable" in memoryService.way) sharedToken("MEMORY_TOKEN", memoryService.way.portable);
if (memoryService && "google" in memoryService.way) secureUrl("MEMORY_AUDIENCE");
const hostToken = env["HOST_TOKEN"] || undefined;
const hostIssuer = env["HOST_ISSUER"] || undefined;
if (hostToken !== undefined && hostIssuer !== undefined) fail("Set either HOST_ISSUER or HOST_TOKEN, not both");
if (hostToken !== undefined) sharedToken("HOST_TOKEN", hostToken);
if (hostIssuer === undefined && (env["HOST_AUDIENCE"] || env["HOST_SUBJECT"])) fail("HOST_AUDIENCE and HOST_SUBJECT need HOST_ISSUER");
const agentCallerToken = env["HOST_AGENT_CALLER_TOKEN"] || undefined;
const agentCallerSubject = env["HOST_AGENT_CALLER_SUBJECT"] || undefined;
if (agentCallerToken !== undefined && hostToken === undefined) fail("HOST_AGENT_CALLER_TOKEN needs HOST_TOKEN");
if (agentCallerSubject !== undefined && hostIssuer === undefined) fail("HOST_AGENT_CALLER_SUBJECT needs HOST_ISSUER");
if (agentCallerToken !== undefined) sharedToken("HOST_AGENT_CALLER_TOKEN", agentCallerToken);
const managesText = (env["HOST_MANAGES"] ?? "").trim();
const managesGiven = managesText === "" ? [] : managesText.split(",").map((entry) => entry.trim());
if (managesGiven.some((kind) => !(MANAGED_KINDS as readonly string[]).includes(kind))) fail(`HOST_MANAGES must list kinds of ${MANAGED_KINDS.join(", ")}, comma-separated`);
const hostManages = MANAGED_KINDS.filter((kind) => managesGiven.includes(kind)) as ManagedKind[];
if (hostManages.length > 0 && hostToken === undefined && hostIssuer === undefined) fail("HOST_MANAGES needs the host's credential (HOST_TOKEN or HOST_ISSUER)");
const deletion = ["ACCOUNT_DELETION_ISSUER", "ACCOUNT_DELETION_AUDIENCE", "ACCOUNT_DELETION_SUBJECT"].filter((name) => env[name]);
if (deletion.length !== 0 && deletion.length !== 3) fail("ACCOUNT_DELETION_ISSUER, ACCOUNT_DELETION_AUDIENCE and ACCOUNT_DELETION_SUBJECT are set together or not at all");
const identityProject = env["TEAM_IDENTITY_PROJECT"] || undefined;
if (identityProject !== undefined && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(identityProject)) fail("TEAM_IDENTITY_PROJECT must be a Google Cloud project id");
const awsAudience = env["AWS_STS_AUDIENCE"] || undefined;
if (awsAudience !== undefined && !/^[\x21-\x7e]{1,200}$/.test(awsAudience)) fail("AWS_STS_AUDIENCE must be an audience string");
const oidcIssuer = secureUrl("OIDC_ISSUER");
if (hostIssuer !== undefined) secureUrl("HOST_ISSUER");
const word = (name: string, fallback?: string): string => {
  const value = env[name] || fallback || fail(`${name} is required`);
  return /^[\x21-\x7e]{1,200}$/.test(value) ? value : fail(`${name} must be 1 to 200 printable characters without spaces`);
};
const oidcAudience = word("OIDC_AUDIENCE");
const rolesClaim = word("OIDC_ROLES_CLAIM", "groups");
const adminRole = word("OIDC_ADMIN_ROLE", "agent-server-admin");
const teamCreation = env["TEAM_CREATION"] || "admins";
if (teamCreation !== "users" && teamCreation !== "admins") fail("TEAM_CREATION must be users or admins");
const instanceKeys = new Map<string, string>();
if (env["INSTANCE_MODEL_KEYS"]) {
  let list: unknown;
  try {
    list = JSON.parse(env["INSTANCE_MODEL_KEYS"]);
  } catch {
    // reported below
  }
  const ok =
    Array.isArray(list) &&
    list.every((entry) => typeof entry === "object" && entry !== null && /^[a-z][a-z0-9-]{0,49}$/.test(String(entry.name)) && /^[A-Z][A-Z0-9_]{0,99}$/.test(String(entry.env)));
  if (!ok || new Set((list as { name: string }[]).map((entry) => entry.name)).size !== (list as unknown[]).length)
    fail("INSTANCE_MODEL_KEYS must be a JSON list of { name, env }: names in lower case, each once, env a variable name");
  for (const entry of list as { name: string; env: string }[]) instanceKeys.set(entry.name, required(entry.env));
}
const instanceIdentity = env["INSTANCE_IDENTITY"] || undefined;
if (instanceIdentity !== undefined && instanceIdentity !== "google") fail("INSTANCE_IDENTITY must be google");
const loopHoursText = env["COORDINATOR_LOOP_HOURS"] || "24";
const coordinatorLoopHours = Number(loopHoursText);
if (!/^\d+$/.test(loopHoursText) || coordinatorLoopHours < 1 || coordinatorLoopHours > 720) fail("COORDINATOR_LOOP_HOURS must be a whole number of hours from 1 to 720");
const parkedHoursText = env["COORDINATOR_PARKED_HOURS"] || "72";
const coordinatorParkedHours = Number(parkedHoursText);
if (!/^\d+$/.test(parkedHoursText) || coordinatorParkedHours < 1 || coordinatorParkedHours > 720) fail("COORDINATOR_PARKED_HOURS must be a whole number of hours from 1 to 720");
const port = Number(env["PORT"] ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65_535) fail("PORT must be a port number");

const corsOrigins = (env["CORS_ORIGINS"] ?? "").trim() === "" ? [] : env["CORS_ORIGINS"]!.split(",").map((entry) => entry.trim());
for (const origin of corsOrigins) {
  let exact = false;
  try {
    exact = isSecureUrl(origin) && new URL(origin).origin === origin;
  } catch {
    // not a URL
  }
  if (!exact) fail("CORS_ORIGINS must be comma-separated https origins (http only on loopback), each without a path");
}

const metadataHost = env["GCE_METADATA_HOST"];
const metadata = metadataHost ? { baseUrl: `http://${metadataHost}` } : {};
// Connections open at the first query, the server's own schema first in their search path.
const pool = new pg.Pool({ connectionString: databaseUrl, max: Number(env["DATABASE_POOL_SIZE"] ?? 5), ...(env["DATABASE_SSL"] === "true" ? { ssl: { rejectUnauthorized: true } } : {}) });
// A lost connection must not end the process, as an 'error' event nobody hears does. The pool drops the connection and
// opens another; of the error only the code is logged, it carries the client.
pool.on("error", ({ code }: NodeJS.ErrnoException) => console.error(`fairlead-agent-server: idle database connection lost${code ? ` (${code})` : ""}`));
pool.on("connect", (client) => {
  // In a transaction the pool does not listen; the pending or next query fails and reports it.
  client.on("error", () => undefined);
  // Queued before the connection's first query; a failure fails that query.
  void client.query(`SET search_path TO ${SERVER_SCHEMA}`).catch(() => undefined);
});
const db = poolDatabase(pool);
const tokenFor = (way: { google: string } | { portable: string }) => ("portable" in way ? async () => way.portable : metadataIdentityToken(way.google, metadata));
const notifier = hostWebhook
  ? createWebhookNotifier({ url: hostWebhook.url, ...("portable" in hostWebhook.way ? { secret: hostWebhook.way.portable } : { token: tokenFor(hostWebhook.way) }) })
  : undefined;
const { app, scheduler } = createServer({
  db,
  keyWrapper: localKey
    ? localKeyWrapper(localKey)
    : cloudKmsKeyWrapper({ cryptoKey: (keyChoice as { google: string }).google, accessToken: metadataAccessToken(metadata), baseUrl: env["KMS_ENDPOINT"] || CLOUD_KMS_URL }),
  publicUrl,
  oidc: { issuer: oidcIssuer, audience: oidcAudience, rolesClaim, adminRole },
  teamCreation,
  corsOrigins,
  ...(hostMcp ? { hostMcp: { url: hostMcp.url, token: tokenFor(hostMcp.way) } } : {}),
  ...(hostSourceCheck ? { hostSourceCheck: { url: hostSourceCheck.url, token: tokenFor(hostSourceCheck.way) } } : {}),
  ...(hostSubjects ? { hostSubjects: { url: hostSubjects.url, token: tokenFor(hostSubjects.way) } } : {}),
  ...(memoryService ? { memoryService: { url: memoryService.url, token: tokenFor(memoryService.way) } } : {}),
  senders: hostToken !== undefined ? hostTokenSender(hostToken) : hostIssuer !== undefined ? hostIdentitySender({ issuer: hostIssuer, audience: word("HOST_AUDIENCE"), subject: word("HOST_SUBJECT") }) : noSenders,
  hostManages,
  ...(agentCallerToken !== undefined ? { agentCallers: hostTokenSender(agentCallerToken) } : {}),
  ...(agentCallerSubject !== undefined && hostIssuer !== undefined ? { agentCallers: hostIdentitySender({ issuer: hostIssuer, audience: word("HOST_AUDIENCE"), subject: agentCallerSubject }) } : {}),
  ...(deletion.length === 3
    ? { accountDeletionCallers: hostIdentitySender({ issuer: secureUrl("ACCOUNT_DELETION_ISSUER"), audience: word("ACCOUNT_DELETION_AUDIENCE"), subject: word("ACCOUNT_DELETION_SUBJECT") }) }
    : {}),
  ...(notifier ? { notifier } : {}),
  instanceModelKeys: instanceKeys,
  coordinatorLoopHours,
  coordinatorParkedHours,
  ...(instanceIdentity === "google" ? { instanceIdentity: { googleAccessToken: metadataAccessToken(metadata) } } : {}),
  ...(identityProject !== undefined ? { identity: createTeamIdentity({ project: identityProject, runnerToken: metadataAccessToken(metadata), ...(awsAudience ? { awsAudience } : {}) }) } : {}),
});

await migrateDatabase(db).catch((error: unknown) => fail(`the database could not be migrated (${error instanceof Error ? error.name : "error"})`));
console.log(`fairlead-agent-server: users sign in at ${oidcIssuer}; teams are created by ${teamCreation}; teams' keys wrapped by ${localKey ? "a local key" : "Cloud KMS"}`);
console.log(`fairlead-agent-server: host tools ${hostMcp ? `at ${hostMcp.url}` : "none"}; host triggers ${hostToken ? "by a bearer token" : hostIssuer ? `by tokens of ${hostIssuer}` : "none"}; host agent caller ${agentCallerToken ? "by a bearer token" : agentCallerSubject ? `by tokens of ${hostIssuer} naming ${agentCallerSubject}` : "none"}; host webhook ${hostWebhook ? hostWebhook.url : "none"}`);
console.log(`fairlead-agent-server: the host manages ${hostManages.join(", ") || "nothing"}`);
console.log(`fairlead-agent-server: host source check ${hostSourceCheck ? hostSourceCheck.url : "none (no answer drawn from another agent's host tools is passed on)"}`);
console.log(`fairlead-agent-server: host subjects ${hostSubjects ? hostSubjects.url : "none (nothing is read or saved about anybody)"}`);
console.log(`fairlead-agent-server: memory ${memoryService ? `at ${memoryService.url}` : "none"}`);
console.log(`fairlead-agent-server: deleted accounts ${deletion.length === 3 ? `told by tokens of ${env["ACCOUNT_DELETION_ISSUER"]}` : "not taken"}`);
console.log(`fairlead-agent-server: browsers from ${corsOrigins.length} origins may call`);
console.log(identityProject === undefined ? "fairlead-agent-server: no team identities (no TEAM_IDENTITY_PROJECT): API-key profiles only" : `fairlead-agent-server: team identities in ${identityProject}`);
console.log(`fairlead-agent-server: instance model keys: ${instanceKeys.size === 0 ? "none" : [...instanceKeys.keys()].join(", ")}; instance identity ${instanceIdentity ?? "none"}`);
console.log(`fairlead-agent-server: coordinator loop window ${coordinatorLoopHours} hours; a hand-over parked with an agent of the host waits ${coordinatorParkedHours} hours`);
scheduler.start();
const server = serve({ fetch: app.fetch, port }, (info) => console.log(`fairlead-agent-server listening on port ${info.port}`));
/** All a stop takes, within the 10 seconds platforms commonly give. */
const STOP_MS = 9_000;
// A platform that stops or replaces the server says so first: its runs go back to the queue, not lost until the scheduler misses them.
process.once("SIGTERM", () => {
  // Requests under way are answered too, for as long as the runs get.
  const answered = new Promise<void>((resolve) => {
    server.close(() => resolve());
    setTimeout(resolve, DRAIN_MS).unref();
  });
  const last = new Promise<void>((resolve) => setTimeout(resolve, STOP_MS).unref());
  void Promise.all([scheduler.shutdown(), answered])
    .catch((error: unknown) => console.error("fairlead-agent-server: stopping:", error instanceof Error ? error.name : "error"))
    // The events announced until now, in the seconds that are left.
    .then(() => Promise.race([notifier?.delivered(), last]))
    .finally(() => {
      console.log("fairlead-agent-server: stopped");
      process.exit(0);
    });
});
