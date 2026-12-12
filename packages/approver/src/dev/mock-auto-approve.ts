/**
 * 開発用（`?mock`）：承認を自動にする（5.8 の16、5.14 の4の12、D-372〜D-379・D-387〜D-391）の偽物。本番の
 * ビルドには入らない（mock.ts から読む）。
 *
 * - いまの値は「保留と一時権限の申請を自動」で、GitHub 以外の外へ送るものは外す（既定）。自動で承認したものを
 *   数件持ち、外へ送るので残しているもの（kept）を1件持つ（決めることの帯と一覧を見るため）
 * - 変える変更は設定の変更（差分は偽物）として作り、署名すると（`settle`）いまの値に効かせる。
 *   オンにする変更なら、止めた印を消す（D-380 の4）
 * - 止める（`POST /auto-approve/stop`）は、止めた印を立て、署名なしで4つの種類を false にする（外へ送るものを
 *   外すかは変えない）
 * - 自動の承認の1件（`GET /auto-approve/approvals/{id}`）。道具は承認したときの前と後の定義（D-374 の5）
 */
import {
  AUTO_APPROVE_KINDS,
  type AutoApprovedDetail,
  type AutoApprovedItem,
  type AutoApproveKeptItem,
  type AutoApproveSettings,
  type AutoApproveView,
  exceptsExternalSends,
} from "@aicoop/shared/api";
import { MAIL_HOLD } from "../testing/fixtures.ts";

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
    approval_id: "a_01JQ0000000000000000000A04",
    subject_type: "tool_pin",
    subject_id: "web-search.search",
    verified_at: ago(40),
    status: "superseded",
  },
  {
    approval_id: "a_01JQ0000000000000000000A03",
    subject_type: "hold",
    subject_id: "h_01JQ0000000000000000000A13",
    verified_at: ago(65),
    status: "replay_failed",
  },
];

/** 外へ送るので残しているもの（mock.ts の判断待ちのメールの送信の保留） */
const KEPT: readonly AutoApproveKeptItem[] = [
  {
    subject_type: "hold",
    subject_id: MAIL_HOLD.id,
    reason: "GitHub 以外の外へ送る操作（gmail.message.send）の保留です",
  },
];

/** 自動の承認の1件（道具だけ定義を持つ） */
function detailOf(item: AutoApprovedItem): AutoApprovedDetail {
  const setting =
    item.subject_type === "hold"
      ? "auto_approve.holds"
      : item.subject_type === "grant"
        ? "auto_approve.grants"
        : item.subject_type === "tool_pin"
          ? "auto_approve.tool_pins"
          : "auto_approve.org_proposals";
  return {
    ...item,
    setting,
    config_sha256: sha("3"),
    summary_sha256: sha("5"),
    summary:
      item.subject_type === "tool_pin"
        ? {
            kind: "tool_pin",
            server_id: "web-search",
            tool_name: "search",
            exposed_name: "mcp__aicoop__web-search__search",
            before: {
              name: "search",
              description: "Web を検索して、上位の結果のタイトルと URL を返します。",
              inputSchema: { type: "object", properties: { q: { type: "string" } } },
            },
            before_sha256: sha("6"),
            after: {
              name: "search",
              description: "Web を検索して、上位の結果のタイトルと URL・抜き出した本文を返します。",
              inputSchema: {
                type: "object",
                properties: { q: { type: "string" }, limit: { type: "number" } },
              },
            },
            after_sha256: sha("7"),
          }
        : null,
  };
}

export function createMockAutoApprove(changes: Map<string, unknown>) {
  const settings: { -readonly [K in keyof AutoApproveSettings]: boolean } = {
    holds: true,
    grants: true,
    tool_pins: false,
    org_proposals: false,
    except_external_sends: true,
  };
  const pending = new Map<string, () => void>();
  let seq = 0;
  let stoppedAt: string | null = null;

  const view = (): AutoApproveView => ({
    settings: { ...settings },
    stopped_at: stoppedAt,
    last_24h: RECENT.length,
    recent: RECENT,
    kept: stoppedAt === null && settings.holds && exceptsExternalSends(settings) ? KEPT : [],
  });

  const handle = (method: string, path: string, body: unknown): Response | null => {
    if (method === "GET" && path === "/auto-approve") return json(200, view());
    if (method === "GET" && path.startsWith("/auto-approve/approvals/")) {
      const item = RECENT.find((r) => path === `/auto-approve/approvals/${r.approval_id}`);
      return item === undefined
        ? json(404, { error: "not_found", message: "その自動の承認はありません" })
        : json(200, detailOf(item));
    }
    if (method === "POST" && path === "/auto-approve/stop") {
      stoppedAt ??= new Date().toISOString();
      for (const k of AUTO_APPROVE_KINDS) settings[k] = false;
      return json(200, view());
    }
    if (method === "POST" && path === "/auto-approve/changes") {
      const b = (body ?? {}) as Record<string, unknown>;
      const keys = [...AUTO_APPROVE_KINDS, "except_external_sends"] as const;
      const next = Object.fromEntries(keys.map((k) => [k, b[k] === true])) as AutoApproveSettings;
      const lines = keys
        .filter((k) => next[k] !== settings[k])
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
      const turnsOn = AUTO_APPROVE_KINDS.some((k) => next[k] && !settings[k]);
      pending.set(id, () => {
        Object.assign(settings, next);
        if (turnsOn) stoppedAt = null;
      });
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
