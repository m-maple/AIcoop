/**
 * 開発用（`?mock`）：端末の画面のスマホの登録・このPCのパスキーの登録・中継（5.16 の6、D-145〜D-148）の偽物。
 * 本番のビルドには入らない（mock.ts から読む）。
 *
 * - 中継は、はじめは登録がまだ。「中継に登録する」で登録済み・つながっている、になる（合言葉は見ない）
 * - 登録を始めると、3秒たつとパスキーが作られたことにして、確認コードを出す。「同じ」で端末の一覧に足す
 */
import type { DeviceView, PairingKind } from "@aicoop/shared/api";
import { OTHER_DEVICE, THIS_DEVICE } from "../testing/fixtures.ts";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const RELAY_URL = "https://relay.example.com";
const COMPANY = "c_01JD6V8X3S0Q5W7KQ9M2T4R6YB";

interface Pending {
  readonly kind: PairingKind;
  readonly code: string;
  readonly startedAt: number;
  status: "waiting" | "registered" | "activated" | "cancelled";
}

export function createMockPairing() {
  let registered = false;
  let pending: Pending | null = null;
  const added: DeviceView[] = [];
  let seq = 0;

  const relay = () => ({
    configured: true,
    registered,
    connected: registered,
    url: RELAY_URL,
    hook_url: registered ? `${RELAY_URL}/v1/hooks/${COMPANY}/${"x".repeat(43)}` : null,
  });

  const statusOf = (p: Pending) => {
    if (p.status === "waiting" && Date.now() - p.startedAt > 3000) p.status = "registered";
    const shown = p.status === "registered" || p.status === "activated";
    return {
      status: p.status,
      expires_at: new Date(p.startedAt + 10 * 60_000).toISOString(),
      device_name: shown ? (p.kind === "relay" ? "オーナーのスマホ" : "自宅のPC（Chrome）") : null,
      confirm_code: shown ? "482913" : null,
      cancel_reason: p.status === "cancelled" ? "cancelled" : null,
    };
  };

  return (method: string, path: string): Response | null => {
    if (method === "GET" && path === "/relay") return json(200, { relay: relay() });
    if (method === "POST" && path === "/relay/register") {
      if (registered) {
        return json(409, {
          error: "invalid_state",
          message: "この中継には、すでに登録してあります",
        });
      }
      registered = true;
      return json(201, { relay: relay() });
    }
    if (method === "GET" && path === "/devices") {
      return json(200, { devices: [THIS_DEVICE, OTHER_DEVICE, ...added] });
    }
    const start = /^\/pairing\/(local|relay)$/.exec(path);
    if (method === "POST" && start !== null) {
      const kind = start[1] as PairingKind;
      if (kind === "relay" && !registered) {
        return json(409, { error: "invalid_state", message: "中継を使う設定になっていません" });
      }
      if (pending !== null && pending.status !== "activated") pending.status = "cancelled";
      seq++;
      const code = `K7P2Q-X${String(seq).padStart(4, "0")}`;
      pending = { kind, code, startedAt: Date.now(), status: "waiting" };
      const url =
        kind === "relay"
          ? `${RELAY_URL}/app/#/pair?relay=1&c=${COMPANY}&k=${"A".repeat(43)}&code=${code}`
          : `${window.location.origin}${window.location.pathname}#/pair`;
      return json(201, {
        code,
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        url,
      });
    }
    const one = /^\/pairing\/(local|relay)\/([^/]+)(\/activate|\/cancel)?$/.exec(path);
    if (one !== null) {
      const p = pending;
      if (p === null || p.kind !== one[1] || p.code !== decodeURIComponent(one[2] ?? "")) {
        return json(404, { error: "pairing_invalid", message: "ペアリングのコードが違います" });
      }
      if (method === "GET" && one[3] === undefined) return json(200, statusOf(p));
      if (method === "POST" && one[3] === "/cancel") {
        p.status = "cancelled";
        return json(200, { ok: true });
      }
      if (method === "POST" && one[3] === "/activate") {
        if (statusOf(p).status !== "registered") {
          return json(409, { error: "invalid_state", message: "まだパスキーが登録されていません" });
        }
        p.status = "activated";
        const device: DeviceView = {
          id: `d_01JQ00000000000000000000${String(10 + added.length)}`,
          name: p.kind === "relay" ? "オーナーのスマホ" : "自宅のPC（Chrome）",
          kind: p.kind === "relay" ? "phone" : "pc",
          created_at: new Date().toISOString(),
          revoked_at: null,
        };
        added.push(device);
        return json(200, { device });
      }
    }
    return null;
  };
}
