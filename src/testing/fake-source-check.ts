import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * The host's source check over loopback HTTP, for tests (requirement 0005,
 * *Checked against the host*): `POST` with the configured bearer, `{ teamId, agentId,
 * sources }` of at most 100, answered `{ readable }` in order by the
 * test's `readable` rule; with `whose: true` whose they are, `{ owners }` by
 * its `owner` rule. `mode` makes it fail (500), answer malformed, or
 * hang (never answer), so a test sees each treated as unreadable.
 */
export interface FakeSourceCheckSource {
  feature: string;
  kind: string;
  id: string;
}
export interface FakeSourceCheck {
  /** The check's address. */
  readonly url: string;
  readonly token: string;
  /** Every call as it came. */
  readonly calls: { authorization: string; body: { teamId: string; agentId: string; sources: FakeSourceCheckSource[]; whose?: true } }[];
  /** Whether the agent may read the object; default none. */
  readable: (teamId: string, agentId: string, source: FakeSourceCheckSource) => boolean;
  /** Whose the object is, the team's or the agent's person's; default null, nobody can say. */
  owner: (teamId: string, agentId: string, source: FakeSourceCheckSource) => "team" | "person" | null;
  mode: "ok" | "fail" | "malformed" | "hang";
  close(): Promise<void>;
}

const read = (request: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

export async function startFakeSourceCheck({ token = "source-check-token-of-the-host-0001" }: { token?: string } = {}): Promise<FakeSourceCheck> {
  const fake = { token, calls: [], readable: () => false, owner: () => null, mode: "ok" } as unknown as FakeSourceCheck & { url: string };
  const server = createServer((incoming, outgoing) => {
    void read(incoming).then((raw) => {
      const send = (status: number, payload: unknown) => {
        outgoing.writeHead(status, { "content-type": "application/json" });
        outgoing.end(JSON.stringify(payload));
      };
      const authorization = incoming.headers.authorization ?? "";
      if (incoming.method !== "POST" || authorization !== `Bearer ${token}`) return send(401, { error: "Invalid credential" });
      let body: FakeSourceCheck["calls"][number]["body"];
      try {
        body = JSON.parse(raw);
      } catch {
        return send(400, { error: "Invalid request" });
      }
      if (!Array.isArray(body?.sources) || body.sources.length > 100 || typeof body.teamId !== "string" || typeof body.agentId !== "string") return send(400, { error: "Invalid request" });
      fake.calls.push({ authorization, body });
      if (fake.mode === "hang") return;
      if (fake.mode === "fail") return send(500, { error: "failed" });
      if (fake.mode === "malformed") return send(200, { readable: body.sources.slice(1).map(() => true) });
      const { teamId, agentId, sources, whose } = body;
      return send(200, whose ? { owners: sources.map((source) => fake.owner(teamId, agentId, source)) } : { readable: sources.map((source) => fake.readable(teamId, agentId, source)) });
    });
  });
  // An idle connection is closed by the client only: a server timeout racing the client reusing it (a busy event loop) fails a call with ECONNRESET.
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/agent-server/source-check`;
  fake.close = () =>
    new Promise((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => (error ? reject(error) : resolve()));
    });
  return fake;
}
