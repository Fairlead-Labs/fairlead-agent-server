import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { holds, textKey } from "../subjects.js";

/**
 * The host's word on subjects over loopback HTTP, for tests (requirement
 * 0005, *Subjects*): `POST` with the configured bearer, `{ teamId, agentId,
 * subjects }` of at most 100, answered `{ subjects }` in order from the
 * test's `subjects` (an id of its `same` too, null for one not there), or
 * `{ teamId, agentId, text, read? }`, answered `{ named }`, those whose name
 * stands in the text in whole words, `read` or not. `agentId` is absent where no agent asks; one of
 * the test's `removed` is refused (404). `mode` makes it fail (500), answer
 * malformed, or hang (never answer).
 */
export interface FakeSubject {
  name: string;
  kind: string;
  id: string;
  same?: string[];
  with?: string[];
  /** The team it is there for; every one by default. */
  teamId?: string;
}
export interface FakeSubjects {
  /** The address the host is asked at. */
  readonly url: string;
  readonly token: string;
  /** Every call as it came. */
  readonly calls: { authorization: string; body: Record<string, unknown> }[];
  /** Whom the host knows. */
  readonly subjects: FakeSubject[];
  /** The ids of agents the host no longer has. */
  readonly removed: string[];
  /** Names it finds in a text and answers in a form of its own, by the name in the text. */
  forms: Record<string, string>;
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

export async function startFakeSubjects({ token = "subjects-token-of-the-host-00000001" }: { token?: string } = {}): Promise<FakeSubjects> {
  const fake = { token, calls: [], subjects: [], removed: [], forms: {}, mode: "ok" } as unknown as FakeSubjects & { url: string };
  const server = createServer((incoming, outgoing) => {
    void read(incoming).then((raw) => {
      const send = (status: number, payload: unknown) => {
        outgoing.writeHead(status, { "content-type": "application/json" });
        outgoing.end(JSON.stringify(payload));
      };
      const authorization = incoming.headers.authorization ?? "";
      if (incoming.method !== "POST" || authorization !== `Bearer ${token}`) return send(401, { error: "Invalid credential" });
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw);
      } catch {
        return send(400, { error: "Invalid request" });
      }
      const { teamId, agentId, subjects: asked, text } = body ?? {};
      if (typeof teamId !== "string" || (agentId !== undefined && typeof agentId !== "string") || !(typeof text === "string" ? asked === undefined && text.length <= 50_000 : Array.isArray(asked) && asked.length <= 100)) return send(400, { error: "Invalid request" });
      fake.calls.push({ authorization, body });
      if (typeof agentId === "string" && fake.removed.includes(agentId)) return send(404, { error: "Agent not found" });
      if (fake.mode === "hang") return;
      if (fake.mode === "fail") return send(500, { error: "failed" });
      if (fake.mode === "malformed") return send(200, { subjects: "all", named: "none" });
      const there = fake.subjects.filter((one) => one.teamId === undefined || one.teamId === teamId);
      if (typeof text === "string") {
        // One entry a name, with everybody it may be.
        const named = new Map<string, string[]>();
        for (const { name, id, same = [] } of there) if (holds(textKey(text), textKey(name))) named.set(name, [...(named.get(name) ?? []), id, ...same]);
        return send(200, { named: [...named].map(([name, ids]) => ({ name: fake.forms[name] ?? name, ids })) });
      }
      return send(200, {
        subjects: (asked as { kind: string; id: string }[]).map((ref) => {
          const one = there.find((s) => s.kind === ref.kind && (s.id === ref.id || s.same?.includes(ref.id)));
          return one ? { kind: one.kind, id: one.id, same: one.same ?? [], with: one.with ?? [] } : null;
        }),
      });
    });
  });
  // As the source check's fake: an idle connection is closed by the client only.
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/agent-server/subjects`;
  fake.close = () =>
    new Promise((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => (error ? reject(error) : resolve()));
    });
  return fake;
}
