/**
 * 中継の道（app.ts）を、本物の HTTP と WebSocket（Node.js の `startLocalRelay`）で確かめる。
 * スマホの側は承認アプリと同じトンネル（`@aicoop/shared/relay` の createRelayTunnel）を使う。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRelayTunnel,
  generateRelayKeyPair,
  openEnvelope,
  parseFrame,
  randomBase64url,
  readEnvelope,
  readRelayInner,
  sealEnvelope,
  sha256Base64url,
  sharedRelayKey,
} from "@aicoop/shared/relay";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LocalRelay, startLocalRelay } from "./node.ts";

const CID = "c_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
const PHONE = "d_01JD6V8X3S0Q5W7KQ9M2T4R6YC";
const SECRET = "relay-registration-secret";

let relay: LocalRelay;
let dist: string;

beforeAll(async () => {
  dist = mkdtempSync(join(tmpdir(), "aicoop-relay-"));
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>承認</title>");
  writeFileSync(join(dist, "assets", "a.js"), "console.log(1)");
  relay = await startLocalRelay({ registrationSecret: SECRET, approverDir: dist });
});

afterAll(async () => {
  await relay?.close();
  rmSync(dist, { recursive: true, force: true });
});

function open(path: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${relay.url.replace("http", "ws")}${path}`);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error("つながりませんでした"));
  });
}

function next(ws: WebSocket): Promise<unknown> {
  return new Promise((resolve) => {
    ws.addEventListener("message", (ev) => resolve(parseFrame(String(ev.data))), { once: true });
  });
}

describe("5.9：中継の道（Node.js で、Workers と同じ道と中身を動かす）", () => {
  let companyToken = "";

  it("拒否：合言葉のない・違う会社の登録は 401。合言葉があれば 201 で会社トークン、2回目は 409", async () => {
    const post = (auth?: string, body: unknown = { company_id: CID }) =>
      fetch(`${relay.url}/v1/companies`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
        body: JSON.stringify(body),
      });
    expect((await post()).status).toBe(401);
    expect((await post("Bearer nope")).status).toBe(401);
    expect((await post(`Bearer ${SECRET}`, { company_id: "x" })).status).toBe(400);
    const res = await post(`Bearer ${SECRET}`);
    expect(res.status).toBe(201);
    companyToken = ((await res.json()) as { company_token: string }).company_token;
    expect(companyToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await post(`Bearer ${SECRET}`)).status).toBe(409);
  });

  it("スマホのトンネルの rpc_request が中継を通って PC に届き、PC の rpc_response がスマホの Response になる（中継は中身を見ない）", async () => {
    const pcKeys = generateRelayKeyPair();
    const phoneKeys = generateRelayKeyPair();
    const pc = await open(`/v1/companies/${CID}/pc`);
    const ready = next(pc);
    pc.send(JSON.stringify({ type: "auth", token: companyToken }));
    expect(await ready).toEqual({ type: "ready" });
    const deviceToken = randomBase64url(32);
    pc.send(
      JSON.stringify({
        type: "device_add",
        device_id: PHONE,
        token_sha256: sha256Base64url(deviceToken),
      }),
    );

    const key = sharedRelayKey(pcKeys.privateKey, phoneKeys.publicKey);
    pc.onmessage = (ev) => {
      const env = readEnvelope(parseFrame(String(ev.data)));
      if (env === null) return;
      const req = readRelayInner(openEnvelope(key, env));
      if (req?.type !== "rpc_request") return;
      pc.send(
        JSON.stringify(
          sealEnvelope({
            key,
            from: "pc",
            to: PHONE,
            plaintext: {
              type: "rpc_response",
              id: req.id,
              status: 200,
              body: { path: req.path, got: req.body },
            },
          }),
        ),
      );
    };

    const tunnel = createRelayTunnel({
      relayUrl: relay.url,
      companyId: CID,
      pcPublicKey: pcKeys.publicKey,
      keyPair: phoneKeys,
      identity: { kind: "device", deviceId: PHONE, token: deviceToken },
      connect: (url) => new WebSocket(url) as never,
      timeoutMs: 5000,
    });
    const res = await tunnel.fetch("/api/v1/holds?status=pending_owner");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ path: "/holds?status=pending_owner" });
    const posted = await tunnel.fetch("/api/v1/approvals/intent", {
      method: "POST",
      body: JSON.stringify({ type: "hold", id: "h_1", decision: "approve" }),
    });
    expect(await posted.json()).toEqual({
      path: "/approvals/intent",
      got: { type: "hold", id: "h_1", decision: "approve" },
    });
    tunnel.close();
    pc.close();
  });

  it("拒否：答えが来なければ、届かなかったもの（TypeError）にする", async () => {
    const tunnel = createRelayTunnel({
      relayUrl: relay.url,
      companyId: CID,
      pcPublicKey: generateRelayKeyPair().publicKey,
      keyPair: generateRelayKeyPair(),
      identity: { kind: "device", deviceId: PHONE, token: randomBase64url(32) },
      connect: (url) => new WebSocket(url) as never,
      timeoutMs: 300,
    });
    await expect(tunnel.fetch("/api/v1/status")).rejects.toThrow(TypeError);
    tunnel.close();
  });

  it("Webhook の道：知らないトークンは 404。WebSocket でない接続は 426", async () => {
    const res = await fetch(`${relay.url}/v1/hooks/${CID}/${randomBase64url(32)}`, {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(404);
    expect((await fetch(`${relay.url}/v1/companies/${CID}/pc`)).status).toBe(426);
  });

  it("13章：承認アプリを /app/ で配る（厳しい CSP、枠に入れさせない）。dist の外は 404", async () => {
    const res = await fetch(`${relay.url}/app/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("承認");
    expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect((await fetch(`${relay.url}/app/assets/a.js`)).status).toBe(200);
    expect((await fetch(`${relay.url}/app/%2e%2e/package.json`)).status).toBe(404);
    expect((await fetch(`${relay.url}/app/.env`)).status).toBe(404);
  });
});
