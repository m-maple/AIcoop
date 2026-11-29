/**
 * Cloudflare Workers の入口（`wrangler deploy`。5.9 の1・7）。
 *
 * - Worker：道（`app.ts`）を受け、会社ごとの Durable Object（`CompanyObject`、`idFromName(company_id)`）に渡す
 * - Durable Object：会社ごとの `CompanyRelay`（`core.ts`）と、その会社の WebSocket をすべて持つ
 * - 承認アプリは Workers の静的ファイル（`ASSETS`。`packages/approver/dist`）から `/app/` で配る（13章）
 *
 * 秘密（`wrangler secret put`）：`VAPID_PRIVATE_KEY`、必要なら `REGISTRATION_SECRET`。
 * 設定（`wrangler.toml` の vars）：`VAPID_PUBLIC_KEY`、`VAPID_SUBJECT`。
 *
 * 型は Cloudflare の型定義に頼らず、ここで使う分だけを書く（Node.js の型と混ぜないため）。
 * 本物の Cloudflare では、まだ動かして確かめていない（RL-13）。
 */
import { createRelayApp } from "./app.ts";
import { CompanyRelay, type Connection, type ConnectionKind, type RelayStorage } from "./core.ts";
import { createWebPushSender } from "./push.ts";

interface DurableObjectId {
  toString(): string;
}
interface DurableObjectStub {
  fetch(request: Request): Promise<Response>;
}
interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}
interface DurableObjectState {
  readonly storage: RelayStorage;
}
interface Fetcher {
  fetch(request: Request): Promise<Response>;
}
interface CfWebSocket {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", fn: (ev: { data: unknown }) => void): void;
  addEventListener(type: "close" | "error", fn: () => void): void;
}
declare const WebSocketPair: { new (): { 0: CfWebSocket; 1: CfWebSocket } };

export interface Env {
  readonly COMPANY: DurableObjectNamespace;
  readonly ASSETS?: Fetcher;
  readonly VAPID_PUBLIC_KEY?: string;
  readonly VAPID_PRIVATE_KEY?: string;
  readonly VAPID_SUBJECT?: string;
  readonly REGISTRATION_SECRET?: string;
}

/** Worker から Durable Object へ渡すときの、内側の URL */
const INNER = "https://company.internal";

function stub(env: Env, companyId: string): DurableObjectStub {
  return env.COMPANY.get(env.COMPANY.idFromName(companyId));
}

export default {
  fetch(request: Request, env: Env): Promise<Response> | Response {
    const app = createRelayApp({
      registrationSecret: env.REGISTRATION_SECRET,
      vapidPublicKey: env.VAPID_PUBLIC_KEY,
      assets:
        env.ASSETS === undefined
          ? undefined
          : (path, req) =>
              (env.ASSETS as Fetcher).fetch(new Request(new URL(`/${path}`, req.url), req)),
      companies: {
        async register(cid) {
          const res = await stub(env, cid).fetch(
            new Request(`${INNER}/register/${cid}`, { method: "POST" }),
          );
          return res.status === 201 ? ((await res.json()) as { token: string }) : null;
        },
        async webhook(cid, token, req) {
          const res = await stub(env, cid).fetch(
            new Request(`${INNER}/webhook/${cid}/${encodeURIComponent(token)}`, req),
          );
          return res.status;
        },
        upgrade(cid, kind, id, req) {
          return stub(env, cid).fetch(
            new Request(`${INNER}/upgrade/${cid}/${kind}/${encodeURIComponent(id)}`, req),
          );
        },
      },
    });
    return app.fetch(request, env);
  },
};

/** 会社ごとの Durable Object（`wrangler.toml` の `COMPANY`） */
export class CompanyObject {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private relay: CompanyRelay | null = null;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  private relayFor(companyId: string): CompanyRelay {
    if (this.relay === null) {
      const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = this.env;
      this.relay = new CompanyRelay({
        companyId,
        storage: this.state.storage,
        push:
          VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && VAPID_SUBJECT
            ? createWebPushSender({
                vapid: {
                  publicKey: VAPID_PUBLIC_KEY,
                  privateKey: VAPID_PRIVATE_KEY,
                  subject: VAPID_SUBJECT,
                },
              })
            : null,
        log: (message, data) => console.log(JSON.stringify({ message, ...data })),
      });
    }
    return this.relay;
  }

  async fetch(request: Request): Promise<Response> {
    const parts = new URL(request.url).pathname.split("/").slice(1).map(decodeURIComponent);
    const [op, cid = ""] = parts;
    const relay = this.relayFor(cid);
    if (op === "register") {
      const result = await relay.register();
      return result === null
        ? new Response(null, { status: 409 })
        : new Response(JSON.stringify(result), { status: 201 });
    }
    if (op === "webhook") {
      const status = await relay.webhook(
        parts[2] ?? "",
        request.headers,
        new Uint8Array(await request.arrayBuffer()),
      );
      return new Response(null, { status });
    }
    if (op === "upgrade") {
      const kind = parts[2] as ConnectionKind;
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();
      let conn: Connection | null = null;
      const early: string[] = [];
      server.addEventListener("message", (ev) => {
        const text = typeof ev.data === "string" ? ev.data : "";
        if (conn === null) early.push(text);
        else void relay.message(conn, text);
      });
      server.addEventListener("close", () => {
        if (conn !== null) relay.close(conn);
      });
      void relay
        .open(kind, parts[3] ?? "", {
          send: (t) => server.send(t),
          close: (code, reason) => server.close(code, reason),
        })
        .then((c) => {
          conn = c;
          if (c !== null) for (const t of early.splice(0)) void relay.message(c, t);
        });
      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    }
    return new Response(null, { status: 404 });
  }
}
