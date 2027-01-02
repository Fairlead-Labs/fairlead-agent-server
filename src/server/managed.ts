import type { Context, MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";

/**
 * What a host manages (ADR 0010; requirement 0002, *What a host manages*):
 * an installation lists kinds in `HOST_MANAGES`, and a person's call to a
 * route of a listed kind is answered 403 `Managed by the host`. Reads are
 * never managed.
 */
export const MANAGED_KINDS = ["agents", "sessions", "coordinator", "directory", "connections"] as const;
export type ManagedKind = (typeof MANAGED_KINDS)[number];

/** A route's kind; for a route whose kind covers only some of its body's fields, those fields. */
type Entry = ManagedKind | null | { kind: ManagedKind; fields: readonly string[] };

/**
 * Every route that changes something (POST, PUT, PATCH, DELETE), by method
 * and path as the router registers it, and the kind it belongs to; null:
 * none, people's alone (ADR 0010, rule 7) or a caller's who is no person.
 * A test holds it to the router: a changing route without an entry fails it.
 */
export const CHANGING_ROUTES: Readonly<Record<string, Entry>> = {
  // Callers who are no person: the host, its agent caller, the sign-in service.
  "POST /triggers": null,
  "POST /users/deleted": null,
  "POST /users/deletion-check": null,
  "PUT /teams/:teamId/hold": null, // the host's hold, or an installation admin's manual one: never a managed kind
  "POST /teams/:teamId/outside-agents/:agentId/hand-overs/:handOverId/take": null,
  "POST /teams/:teamId/outside-agents/:agentId/hand-overs/:handOverId/decline": null,
  "POST /teams/:teamId/outside-agents/:agentId/recall": null,
  "PUT /teams/:teamId/memory/model": null,
  "POST /teams/:teamId/memory/answers": null,

  // agents: making an agent, its name and description, removing it; its other settings and its pause stay people's.
  "PUT /teams/:teamId/agents/:agentId": "agents",
  "POST /teams/:teamId/agents": "agents",
  "PATCH /teams/:teamId/agents/:agentId": { kind: "agents", fields: ["name", "description"] },
  "DELETE /teams/:teamId/agents/:agentId": "agents",
  "POST /teams/:teamId/agents/:agentId/pause": null,
  "POST /teams/:teamId/agents/:agentId/resume": null,

  // sessions: starting one by hand; what happens in it stays people's.
  "POST /teams/:teamId/agents/:agentId/sessions": "sessions",
  "POST /teams/:teamId/sessions/:sessionId/messages": null,
  "PATCH /teams/:teamId/sessions/:sessionId": null,
  "POST /teams/:teamId/sessions/:sessionId/close": null,
  "POST /teams/:teamId/sessions/:sessionId/hand-overs/:handOverId/withdraw": null,
  "POST /teams/:teamId/runs/:runId/stop": null,
  "POST /teams/:teamId/questions/:questionId/answer": null,

  // coordinator: a space's setting.
  "PUT /teams/:teamId/coordinator": "coordinator",

  // directory: teams, members, invitations and join codes.
  "POST /teams": "directory",
  "PATCH /teams/:teamId": "directory",
  "DELETE /teams/:teamId": "directory",
  "POST /teams/:teamId/members": "directory",
  "PATCH /teams/:teamId/members/:userId": "directory",
  "DELETE /teams/:teamId/members/:userId": "directory",
  "POST /teams/:teamId/invitations": "directory",
  "DELETE /teams/:teamId/invitations/:id": "directory",
  "POST /invitations/:id/accept": "directory",
  "POST /teams/:teamId/join-codes": "directory",
  "DELETE /teams/:teamId/join-codes/:id": "directory",
  "POST /join": "directory",

  // connections: a team's own, and its agents' credentials for them.
  "POST /teams/:teamId/connections": "connections",
  "PATCH /teams/:teamId/connections/:connectionId": "connections",
  "DELETE /teams/:teamId/connections/:connectionId": "connections",
  "PUT /teams/:teamId/agents/:agentId/credentials/:connectionId": "connections",
  "DELETE /teams/:teamId/agents/:agentId/credentials/:connectionId": "connections",
  "POST /teams/:teamId/agents/:agentId/credentials/:connectionId/oauth": "connections",

  // People's alone: model profiles, memory, session settings, credit, instance models.
  "POST /organizations/:organizationId/profiles": null,
  "POST /teams/:teamId/profiles/recommended": null,
  "PATCH /organizations/:organizationId/profiles/:profileId": null,
  "DELETE /organizations/:organizationId/profiles/:profileId": null,
  "POST /teams/:teamId/memory/proposals/:proposalId/apply": null,
  "POST /teams/:teamId/memory/facts/:factId/decision": null,
  "POST /teams/:teamId/memory/facts/:factId/verdict": null,
  "POST /teams/:teamId/memory/facts/:factId/subject": null,
  "POST /teams/:teamId/memory/facts/:factId/deletion": null,
  "POST /teams/:teamId/memory/facts/:factId/deletion/decision": null,
  "DELETE /teams/:teamId/memory/facts/:factId": null,
  "PUT /session-settings": null,
  "PUT /teams/:teamId/session-settings": null,
  "PUT /teams/:teamId/credit": null,
  "POST /teams/:teamId/credit/grants": null,
  "PUT /teams/:teamId/credit/caps/:subject/:subjectId": null,
  "DELETE /teams/:teamId/credit/caps/:subject/:subjectId": null,
  "POST /instance-models": null,
  "PATCH /instance-models/:modelId": null,
  "POST /instance-models/:modelId/retire": null,
  "POST /instance-models/:modelId/prices": null,
};

/** The kind of a person's call, if it is managed: its route's, by the fields its body names where the kind covers only some. */
async function managedKind(c: Context, managed: ReadonlySet<ManagedKind>): Promise<ManagedKind | undefined> {
  for (const route of matchedRoutes(c)) {
    // Middleware is registered for every method (`ALL`); a route's handler for its own.
    const entry = route.method === c.req.method ? CHANGING_ROUTES[`${route.method} ${route.path}`] : undefined;
    if (!entry) continue;
    const kind = typeof entry === "string" ? entry : entry.kind;
    if (!managed.has(kind)) continue;
    if (typeof entry === "string") return kind;
    // The body is read again by the handler: Hono keeps its text.
    const given = (await c.req.json().catch(() => undefined)) as unknown;
    if (typeof given === "object" && given !== null && entry.fields.some((field) => field in given)) return kind;
  }
  return undefined;
}

/** The guard (ADR 0010, rule 3), mounted after the sign-in, so only a person meets it: a call to a route of a managed kind is 403. */
export function managedGuard(managed: ReadonlySet<ManagedKind>): MiddlewareHandler {
  return async (c, next) => {
    if (managed.size === 0 || c.req.method === "GET") return next();
    return (await managedKind(c, managed)) ? c.json({ error: "Managed by the host" }, 403) : next();
  };
}
