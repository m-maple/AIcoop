/**
 * 開発用（`?mock`）：承認を自動にする（5.8 の16、5.14 の4の12、D-372〜D-379）の偽物。本番のビルドには入らない
 * （mock.ts から読む）。
 *
 * - いまの値は「保留と一時権限の申請を自動」。自動で承認したものを数件持つ（決めることの帯と一覧を見るため）
 * - 変える変更は設定の変更（差分は偽物）として作り、署名すると（`settle`）いまの値に効かせる
 * - 止める（`POST /auto-approve/stop`）は、署名なしで4つとも false にする
 */
import {
  AUTO_APPROVE_KINDS,
  AUTO_APPROVE_MAX_PER_HOUR,
  type AutoApprovedItem,
  type AutoApproveKind,
  type AutoApproveSettings,
  type AutoApproveView,
} from "@aicoop/shared/api";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const sha = (c: string) => c.repeat(64);
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const RECENT: readonly AutoApprovedItem[] = [
  {
    approval_id: "a_01JQ0000000000000000000A01",
    subject_type: "hold",
    subject_id: "h_01JQ0000000000000000000A11",
    verified_at: ago(4),
    status: "replayed",
  },
  {
    approval_id: "a_01JQ0000000000000000000A02",
    subject_type: "grant",
    subject_id: "g_01JQ0000000000000000000A12",
    verified_at: ago(18),
    status: "active",
  },
  {
    approval_id: "a_01JQ0000000000000000000A03",
    subject_type: "hold",
    subject_id: "h_01JQ0000000000000000000A13",
    verified_at: ago(65),
    status: "replay_failed",
  },
];

export function createMockAutoApprove(changes: Map<string, unknown>) {
  const settings: Record<AutoApproveKind, boolean> = {
    holds: true,
    grants: true,
    tool_pins: false,
    org_proposals: false,
  };
  const pending = new Map<string, () => void>();
  let seq = 0;

  const view = (): AutoApproveView => ({
    settings: { ...settings },
    last_24h: RECENT.length,
    capped: false,
    max_per_hour: AUTO_APPROVE_MAX_PER_HOUR,
    recent: RECENT,
  });

  const handle = (method: string, path: string, body: unknown): Response | null => {
    if (method === "GET" && path === "/auto-approve") return json(200, view());
    if (method === "POST" && path === "/auto-approve/stop") {
      for (const k of AUTO_APPROVE_KINDS) settings[k] = false;
      return json(200, view());
    }
    if (method === "POST" && path === "/auto-approve/changes") {
      const b = (body ?? {}) as Record<string, unknown>;
      const next = Object.fromEntries(
        AUTO_APPROVE_KINDS.map((k) => [k, b[k] === true]),
      ) as AutoApproveSettings;
      const lines = AUTO_APPROVE_KINDS.filter((k) => next[k] !== settings[k])
        .map((k) => `-  ${k}: ${settings[k]}\n+  ${k}: ${next[k]}`)
        .join("\n");
      seq += 1;
      const id = `x_01JQ0000000000000000000A${String(seq).padStart(2, "0")}`;
      const summary = {
        files: [
          {
            path: "aicoop.yaml",
            before_sha256: sha("3"),
            after_sha256: sha("4"),
            diff: `--- a/aicoop.yaml\n+++ b/aicoop.yaml\n@@ -120,1 +120,1 @@\n${lines}\n`,
          },
        ],
      };
      changes.set(id, summary);
      pending.set(id, () => Object.assign(settings, next));
      return json(201, {
        id,
        summary,
        warnings: [],
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
    }
    return null;
  };

  return {
    handle,
    /** 設定の変更を承認したとき（mock.ts の /approvals/assert・confirm から） */
    settle(id: string): void {
      pending.get(id)?.();
      pending.delete(id);
    },
  };
}
