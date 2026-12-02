/**
 * 中継を Node.js で動かす（テストと、手元で試すとき）。Cloudflare の Durable Object の代わりに、
 * 会社ごとの `CompanyRelay` をメモリに持ち、WebSocket は `ws` で受ける。道（`app.ts`）と中継の中身（`core.ts`）は
 * Workers と同じものを使う。
 *
 * 本物の中継は `wrangler deploy`（`worker.ts`）。これは 127.0.0.1 だけで待ち受ける。
 */
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { WebSocketServer } from "ws";
import { createRelayApp } from "./app.ts";
import {
  CompanyRelay,
  type Connection,
  type ConnectionKind,
  type PushSender,
  type RelayStorage,
} from "./core.ts";

/** メモリの storage（Durable Object の storage の代わり） */
export function memoryStorage(): RelayStorage {
  const map = new Map<string, unknown>();
  const clone = <T>(v: T): T => (v === undefined ? v : (structuredClone(v) as T));
  return {
    async get<T>(key: string) {
      return clone(map.get(key) as T | undefined);
    },
    async put(key, value) {
      map.set(key, clone(value));
    },
    async delete(key) {
      return map.delete(key);
    },
    async list<T>({ prefix }: { readonly prefix: string }) {
      const out = new Map<string, T>();
      for (const [k, v] of map) if (k.startsWith(prefix)) out.set(k, clone(v as T));
      return out;
    },
  };
}

export interface LocalRelayOptions {
  /** 0 なら空いているポート */
  readonly port?: number;
  readonly push?: PushSender | null;
  readonly registrationSecret?: string;
  readonly vapidPublicKey?: string;
  /** 承認アプリの dist（なければ /app/ は 503） */
  readonly approverDir?: string;
  readonly now?: () => number;
  /**
   * テスト用：乗っ取られた中継の真似。PC・端末から受けたフレームを、運ぶ前に差し替える（返した順に運ぶ。
   * 空なら捨てる、2つ返せば送り直す）
   */
  readonly intercept?: (frame: {
    readonly kind: ConnectionKind;
    readonly text: string;
  }) => string[];
}

export interface LocalRelay {
  /** `http://127.0.0.1:<port>` */
  readonly url: string;
  readonly port: number;
  company(companyId: string): CompanyRelay;
  close(): Promise<void>;
}

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  // 承認アプリに同梱した文字（D-191）
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

function fileAssets(dir: string) {
  const root = resolve(dir);
  return async (path: string): Promise<Response> => {
    const segments = path.split("/");
    if (segments.some((s) => s === "" || s.startsWith(".") || /[\\:\0]/.test(s))) {
      return new Response("見つかりません", { status: 404 });
    }
    const file = extname(path) === "" ? join(root, "index.html") : join(root, ...segments);
    if (!file.startsWith(root + sep)) return new Response("見つかりません", { status: 404 });
    try {
      const data = await readFile(file);
      return new Response(new Uint8Array(data), {
        headers: { "content-type": TYPES[extname(file)] ?? "application/octet-stream" },
      });
    } catch {
      return new Response("見つかりません", { status: 404 });
    }
  };
}

const UPGRADE = /^\/v1\/companies\/(c_[0-9A-Z]{26})\/(pc|devices\/([^/]+)|pair\/([^/]+))$/;

export async function startLocalRelay(options: LocalRelayOptions = {}): Promise<LocalRelay> {
  const relays = new Map<string, CompanyRelay>();
  const company = (companyId: string): CompanyRelay => {
    let r = relays.get(companyId);
    if (r === undefined) {
      r = new CompanyRelay({
        companyId,
        storage: memoryStorage(),
        push: options.push ?? null,
        ...(options.now !== undefined ? { now: options.now } : {}),
      });
      relays.set(companyId, r);
    }
    return r;
  };

  const app = createRelayApp({
    companies: {
      register: (cid) => company(cid).register(),
      webhook: async (cid, token, request) =>
        company(cid).webhook(token, request.headers, new Uint8Array(await request.arrayBuffer())),
      // Node.js では、WebSocket は下の upgrade で受ける（ここには来ない）
      upgrade: async () => new Response("WebSocket でつないでください", { status: 426 }),
    },
    registrationSecret: options.registrationSecret,
    vapidPublicKey: options.vapidPublicKey,
    assets: options.approverDir === undefined ? undefined : fileAssets(options.approverDir),
  });

  const server: Server = createServer(getRequestListener(app.fetch));
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url ?? "/", "http://relay.invalid").pathname;
    const m = UPGRADE.exec(path);
    if (m === null) {
      socket.destroy();
      return;
    }
    const cid = m[1] as string;
    const kind: ConnectionKind = m[2] === "pc" ? "pc" : m[3] !== undefined ? "device" : "pair";
    const id = decodeURIComponent(m[3] ?? m[4] ?? "");
    wss.handleUpgrade(req, socket, head, (ws) => {
      const relay = company(cid);
      let conn: Connection | null = null;
      const early: string[] = [];
      const pass = (text: string) =>
        options.intercept === undefined ? [text] : options.intercept({ kind, text });
      const sock = {
        send: (text: string) => {
          if (ws.readyState === ws.OPEN) ws.send(text);
        },
        close: (code: number, reason: string) => ws.close(code, reason),
      };
      ws.on("message", (data) => {
        const text = data.toString("utf8");
        if (conn === null) early.push(text);
        else for (const t of pass(text)) void relay.message(conn, t);
      });
      ws.on("close", () => {
        if (conn !== null) relay.close(conn);
      });
      void relay.open(kind, id, sock).then((c) => {
        conn = c;
        if (c === null) return;
        for (const text of early.splice(0)) for (const t of pass(text)) void relay.message(c, t);
      });
    });
  });

  const port = await new Promise<number>((res, rej) => {
    server.once("error", rej);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      const addr = server.address();
      res(typeof addr === "object" && addr !== null ? addr.port : 0);
    });
  });

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    company,
    async close() {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
