/**
 * テスト用：偽の外のサービス（HTTPS）と、プロキシ越しに話す箱の中のクライアント。
 */
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { createServer as createHttpsServer, type Server } from "node:https";
import { type AddressInfo, isIP, type Socket } from "node:net";
import { createSecureContext, type TLSSocket, connect as tlsConnect } from "node:tls";
import { type BoxCa, createBoxCa } from "../ca.ts";

export interface SeenRequest {
  readonly host: string;
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

export interface FakeUpstream {
  readonly port: number;
  /** 偽のサービスの証明書を出した CA（本物の公開の CA の代わり） */
  readonly caPem: string;
  readonly seen: SeenRequest[];
  /** 次から返す応答を変える */
  reply(
    status: number,
    headers?: Record<string, string>,
    body?: string,
    statusMessage?: string,
  ): void;
  close(): Promise<void>;
}

/** SNI のホスト名ごとの証明書で答える、偽の HTTPS のサービス */
export async function startFakeUpstream(): Promise<FakeUpstream> {
  const ca: BoxCa = createBoxCa();
  const seen: SeenRequest[] = [];
  let response = {
    status: 200,
    headers: {} as Record<string, string>,
    body: "upstream-ok",
    statusMessage: undefined as string | undefined,
  };
  const server: Server = createHttpsServer(
    {
      ...ca.leafFor("localhost"),
      SNICallback: (name, cb) => cb(null, createSecureContext(ca.leafFor(name.toLowerCase()))),
    },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({
          host: (req.socket as TLSSocket).servername || "",
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        if (response.statusMessage === undefined) res.writeHead(response.status, response.headers);
        else res.writeHead(response.status, response.statusMessage, response.headers);
        res.end(response.body);
      });
    },
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    caPem: ca.certPem,
    seen,
    reply(status, headers = {}, body = "", statusMessage = undefined) {
      response = { status, headers, body, statusMessage };
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

export interface ProxyResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** 箱の中の HTTPS のクライアントのように、CONNECT してから TLS で話す */
export async function httpsViaProxy(input: {
  readonly proxyPort: number;
  /** 箱が信じる CA（プロキシの CA。素通しのときは本物のサービスの CA） */
  readonly ca: string;
  readonly host: string;
  readonly port: number;
  readonly method?: string;
  readonly path?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  /** TLS の SNI（既定は host） */
  readonly servername?: string;
}): Promise<ProxyResponse> {
  const socket = await connectTunnel(input.proxyPort, `${input.host}:${input.port}`);
  const tls = await new Promise<TLSSocket>((resolve, reject) => {
    const s = tlsConnect({
      socket,
      host: input.host,
      ...(isIP(input.servername ?? input.host) === 0 && {
        servername: input.servername ?? input.host,
      }),
      ca: input.ca,
      ALPNProtocols: ["http/1.1"],
    });
    s.once("secureConnect", () => resolve(s));
    s.once("error", reject);
  });
  try {
    return await sendOver(tls, input);
  } finally {
    tls.destroy();
  }
}

/** 平文の HTTP のプロキシとして使う（絶対形式のリクエスト） */
export function httpViaProxy(input: {
  readonly proxyPort: number;
  readonly url: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<ProxyResponse> {
  const url = new URL(input.url);
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port: input.proxyPort,
      method: input.method ?? "GET",
      path: input.url,
      headers: { host: url.host, ...input.headers },
      agent: false,
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    req.end(input.body);
  });
}

/** CONNECT する。2xx でなければ、その状態を投げる */
export function connectTunnel(proxyPort: number, authority: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers: { host: authority },
      agent: false,
    });
    req.on("connect", (res, socket) => {
      if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300) resolve(socket);
      else {
        socket.destroy();
        reject(new ConnectRefused(res.statusCode ?? 0));
      }
    });
    req.on("error", reject);
    req.end();
  });
}

export class ConnectRefused extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`CONNECT が ${status} で断られた`);
    this.status = status;
  }
}

function sendOver(
  tls: TLSSocket,
  input: {
    readonly host: string;
    readonly port: number;
    readonly method?: string;
    readonly path?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
): Promise<ProxyResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      createConnection: () => tls,
      method: input.method ?? "GET",
      path: input.path ?? "/",
      headers: {
        host: input.port === 443 ? input.host : `${input.host}:${input.port}`,
        ...input.headers,
      },
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    req.end(input.body);
  });
}
