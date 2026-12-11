/**
 * テスト用：偽の外のサービス（HTTPS）。ホスト名（SNI）ごとに、テスト用の CA で証明書を作って答える。
 * 返す状態・理由句・ヘッダー（同じ名前を重ねてもよい）・本文を、テストから変えられる。
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { createSecureContext, type TLSSocket } from "node:tls";
import forge from "node-forge";

export interface SeenRequest {
  readonly host: string;
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
}

export interface FakeReply {
  readonly status: number;
  readonly statusMessage?: string;
  /** [名前, 値] の並び（Set-Cookie などを重ねられる） */
  readonly headers?: readonly (readonly [string, string])[];
  readonly body?: string;
}

export interface FakeUpstream {
  readonly port: number;
  /** 偽のサービスの証明書を出した CA（本物の公開の CA の代わり） */
  readonly caPem: string;
  readonly seen: SeenRequest[];
  /** 次から返す応答を変える */
  reply(next: FakeReply): void;
  close(): Promise<void>;
}

function rsaKey(): forge.pki.rsa.PrivateKey {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return forge.pki.privateKeyFromPem(privateKey);
}

function serial(): string {
  const bytes = randomBytes(16);
  bytes[0] = ((bytes[0] ?? 0) & 0x3f) | 0x40;
  return bytes.toString("hex");
}

function testCa(): { certPem: string; leafFor(host: string): { key: string; cert: string } } {
  const now = Date.now();
  const notBefore = new Date(now - 3600_000);
  const notAfter = new Date(now + 86_400_000);
  const caKey = rsaKey();
  const ca = forge.pki.createCertificate();
  ca.publicKey = forge.pki.setRsaPublicKey(caKey.n, caKey.e);
  ca.serialNumber = serial();
  ca.validity.notBefore = notBefore;
  ca.validity.notAfter = notAfter;
  const caName = [{ name: "commonName", value: "AIcoop gondolin test CA" }];
  ca.setSubject(caName);
  ca.setIssuer(caName);
  ca.setExtensions([
    { name: "basicConstraints", cA: true, pathLenConstraint: 0, critical: true },
    { name: "keyUsage", keyCertSign: true, cRLSign: true, critical: true },
  ]);
  ca.sign(caKey, forge.md.sha256.create());
  const leafKey = rsaKey();
  const leafKeyPem = forge.pki.privateKeyToPem(leafKey);
  const leaves = new Map<string, { key: string; cert: string }>();
  return {
    certPem: forge.pki.certificateToPem(ca),
    leafFor(host) {
      const cached = leaves.get(host);
      if (cached !== undefined) return cached;
      const cert = forge.pki.createCertificate();
      cert.publicKey = forge.pki.setRsaPublicKey(leafKey.n, leafKey.e);
      cert.serialNumber = serial();
      cert.validity.notBefore = notBefore;
      cert.validity.notAfter = notAfter;
      cert.setSubject([{ name: "commonName", value: host.slice(0, 64) }]);
      cert.setIssuer(caName);
      cert.setExtensions([
        { name: "basicConstraints", cA: false, critical: true },
        { name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true },
        { name: "extKeyUsage", serverAuth: true },
        { name: "subjectAltName", altNames: [{ type: 2, value: host }] },
      ]);
      cert.sign(caKey, forge.md.sha256.create());
      const leaf = { key: leafKeyPem, cert: forge.pki.certificateToPem(cert) };
      leaves.set(host, leaf);
      return leaf;
    },
  };
}

/** SNI のホスト名ごとの証明書で答える、偽の HTTPS のサービス（127.0.0.1 で待つ） */
export async function startFakeUpstream(): Promise<FakeUpstream> {
  const ca = testCa();
  const seen: SeenRequest[] = [];
  let next: FakeReply = { status: 200, body: "upstream-ok" };
  const server: Server = createServer(
    {
      ...ca.leafFor("localhost"),
      SNICallback: (name, cb) => cb(null, createSecureContext(ca.leafFor(name.toLowerCase()))),
    },
    (req, res) => {
      req.resume();
      req.on("end", () => {
        seen.push({
          host: (req.socket as TLSSocket).servername || "",
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
        });
        const flat: string[] = [];
        for (const [name, value] of next.headers ?? []) flat.push(name, value);
        res.writeHead(next.status, next.statusMessage ?? "", flat);
        res.end(next.body ?? "");
      });
    },
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    caPem: ca.certPem,
    seen,
    reply(value) {
      next = value;
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
