/**
 * 5.8 の2（P3：スマホ）・D-37：中継を通した端末の登録と、スマホの端末のパスキー（RP は中継のドメイン）。
 */
import { generateRelayKeyPair } from "@aicoop/shared/relay";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { memoryDb } from "../testing/state-db.ts";
import { softAuthenticator } from "../testing/webauthn.ts";
import type { Device } from "./devices.ts";
import { ApprovalFailure } from "./errors.ts";
import type { PairingPeer } from "./pairing.ts";
import { confirmCodeFor } from "./pairing.ts";
import { createApprovalService } from "./service.ts";

const RELAY = "https://relay.example.test";

function harness(relayUrl = RELAY) {
  const { db, clock } = memoryDb();
  const events: string[] = [];
  const activated: Array<{ device: Device; peer: PairingPeer }> = [];
  const service = createApprovalService({
    db,
    logger: pino({ level: "silent" }),
    now: clock.now,
    port: () => 7070,
    company: () => ({ id: "c_01JD6V8X3S0Q5W7KQ9M2T4R6YB", name: "テスト商会" }),
    relayUrl: () => relayUrl,
    targets: () => ({}),
    relayPairing: {
      kind: "relay",
      urlFor: (code) => `${RELAY}/app/#/pair?code=${code}`,
      onOpen: () => events.push("open"),
      onClose: () => events.push("close"),
      onActivated: (device, peer) => activated.push({ device, peer }),
    },
  });
  const pairing = service.relayPairing;
  if (pairing === null) throw new Error("relayPairing がありません");
  return { db, clock, service, pairing, events, activated };
}

const peerOf = (): PairingPeer => ({
  pairId: "AAAAAAAAAAAAAAAAAAAAAA",
  x25519: generateRelayKeyPair().publicKey,
});

async function failure(p: Promise<unknown>): Promise<ApprovalFailure> {
  const error = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ApprovalFailure);
  return error as ApprovalFailure;
}

describe("5.8 の2・D-37：中継のペアリング", () => {
  it("パスキーの RP ID は中継のドメイン、オリジンは relay.url。有効にするとスマホの端末（X25519 の鍵つき）になり、中継に知らせる", async () => {
    const h = harness();
    const peer = peerOf();
    const auth = softAuthenticator({ origin: RELAY });
    const started = h.pairing.start();
    expect(started.url).toBe(`${RELAY}/app/#/pair?code=${started.code}`);
    expect(h.events).toEqual(["open"]);
    const { options } = await h.pairing.options(
      { code: started.code, device_name: "スマホ" },
      peer,
    );
    expect(options).toMatchObject({ rp: { id: "relay.example.test" } });
    const { confirm_code } = await h.pairing.register(
      { code: started.code, response: auth.createCredential(options as never) },
      peer,
    );
    const device = h.pairing.activate(started.code);
    expect(device.kind).toBe("phone");
    expect(h.activated).toHaveLength(1);
    expect(h.activated[0]?.peer).toEqual(peer);
    expect(h.activated[0]?.device.x25519PublicKey).toBe(peer.x25519);
    expect(h.events).toEqual(["open", "close"]);
    // 確認コードは、スマホの X25519 の鍵も含めて作る（鍵を差し替えると数字が変わる）
    const cred = h.activated[0]?.device;
    expect(
      confirmCodeFor(
        started.code.replace("-", ""),
        cred?.webauthnCredentialId ?? "",
        cred?.webauthnPublicKey ?? "",
        peer.x25519,
      ),
    ).toBe(confirm_code);
    expect(
      confirmCodeFor(
        started.code.replace("-", ""),
        cred?.webauthnCredentialId ?? "",
        cred?.webauthnPublicKey ?? "",
        generateRelayKeyPair().publicKey,
      ),
    ).not.toBe(confirm_code);
  });

  it("拒否：同じコードを、はじめの端末と違うペアリングの途中の端末（中継の差し替え）・中継を通さない呼び出しから使えない", async () => {
    const h = harness();
    const peer = peerOf();
    const { code } = h.pairing.start();
    const { options } = await h.pairing.options({ code, device_name: "スマホ" }, peer);
    const response = softAuthenticator({ origin: RELAY }).createCredential(options as never);
    expect((await failure(h.pairing.register({ code, response }, peerOf()))).code).toBe(
      "pairing_invalid",
    );
    expect(
      (await failure(h.pairing.register({ code, response }, { ...peer, x25519: peerOf().x25519 })))
        .code,
    ).toBe("pairing_invalid");
    expect((await failure(h.pairing.register({ code, response }))).code).toBe("pairing_invalid");
    // localhost のペアリングに、中継の端末は使えない
    const local = h.service.pairing.start();
    expect(
      (await failure(h.service.pairing.options({ code: local.code, device_name: "x" }, peer))).code,
    ).toBe("pairing_invalid");
  });

  it("拒否：PC のオリジン（localhost）で作ったパスキーでは、スマホの端末として登録できない", async () => {
    const h = harness();
    const peer = peerOf();
    const { code } = h.pairing.start();
    const { options } = await h.pairing.options({ code, device_name: "スマホ" }, peer);
    const response = softAuthenticator({ origin: "http://localhost:7070" }).createCredential(
      options as never,
    );
    expect((await failure(h.pairing.register({ code, response }, peer))).code).toBe(
      "signature_invalid",
    );
  });

  it("拒否：中継（relay.url）の設定がなければ、スマホのペアリングを始めない", () => {
    const h = harness("");
    expect(() => h.pairing.start()).toThrow(ApprovalFailure);
    expect(h.events).toEqual([]);
  });

  it("拒否：中継に知らせられなければ（onActivated が失敗）、端末を有効にしたままにしない", async () => {
    const { db, clock } = memoryDb();
    const service = createApprovalService({
      db,
      logger: pino({ level: "silent" }),
      now: clock.now,
      port: () => 7070,
      company: () => ({ id: "c_01JD6V8X3S0Q5W7KQ9M2T4R6YB", name: "テスト商会" }),
      relayUrl: () => RELAY,
      targets: () => ({}),
      relayPairing: {
        kind: "relay",
        urlFor: () => RELAY,
        onOpen: () => {},
        onClose: () => {},
        onActivated: () => {
          throw new ApprovalFailure(409, "invalid_state", "中継につながっていません");
        },
      },
    });
    const pairing = service.relayPairing;
    if (pairing === null) throw new Error("relayPairing がありません");
    const peer = peerOf();
    const { code } = pairing.start();
    const { options } = await pairing.options({ code, device_name: "スマホ" }, peer);
    await pairing.register(
      { code, response: softAuthenticator({ origin: RELAY }).createCredential(options as never) },
      peer,
    );
    expect(() => pairing.activate(code)).toThrow(ApprovalFailure);
    expect(service.listDevices().every((d) => d.revoked_at !== null)).toBe(true);
  });
});

describe("D-37・D-38：スマホの端末のログイン", () => {
  async function pairedPhone() {
    const h = harness();
    const peer = peerOf();
    const auth = softAuthenticator({ origin: RELAY });
    const { code } = h.pairing.start();
    const { options } = await h.pairing.options({ code, device_name: "スマホ" }, peer);
    await h.pairing.register({ code, response: auth.createCredential(options as never) }, peer);
    const device = h.pairing.activate(code);
    return { ...h, auth, device };
  }

  it("中継から来たその端末だけのパスキーを、中継のドメインの RP で出し、確かめる", async () => {
    const h = await pairedPhone();
    const { options } = await h.service.login.options({ deviceId: h.device.id });
    expect(options).toMatchObject({ rpId: "relay.example.test" });
    const result = await h.service.login.verify(
      { response: h.auth.getAssertion(options as never) },
      { deviceId: h.device.id },
    );
    expect(result.device.id).toBe(h.device.id);
  });

  it("拒否：スマホのパスキーは、PC のブラウザのログイン（localhost）では使えない。スマホのチャレンジを PC のブラウザで使えない", async () => {
    const h = await pairedPhone();
    expect((await failure(h.service.login.options())).code).toBe("invalid_state");
    const { options } = await h.service.login.options({ deviceId: h.device.id });
    const response = h.auth.getAssertion(options as never);
    expect((await failure(h.service.login.verify({ response }))).code).toBe("signature_invalid");
  });

  it("拒否：ほかの端末を名乗る中継の呼び出しでは、ログインできない", async () => {
    const h = await pairedPhone();
    const { options } = await h.service.login.options({ deviceId: h.device.id });
    const response = h.auth.getAssertion(options as never);
    expect(
      (
        await failure(
          h.service.login.verify({ response }, { deviceId: "d_01JD6V8X3S0Q5W7KQ9M2T4R6YD" }),
        )
      ).code,
    ).toBe("signature_invalid");
  });
});
