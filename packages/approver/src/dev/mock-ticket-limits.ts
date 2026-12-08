/**
 * 開発用（`?mock`）：依頼の上限（5.14 の4の9、D-280）の偽物。本番のビルドには入らない（mock.ts から読む）。
 *
 * - いまの値は既定（深さ 2・ほかの部署へ 20 件・部署の中 50 件）
 * - 変えるのは設定の変更（差分は偽物）として作り、署名すると（`settle`）値に効かせる
 */
import { TICKET_LIMIT_KEYS, type TicketLimitsView } from "@aicoop/shared/api";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const sha = (c: string) => c.repeat(64);

export function createMockTicketLimits(changes: Map<string, unknown>) {
  let limits: TicketLimitsView = { max_depth: 2, daily_limit: 20, same_group_daily_limit: 50 };
  const pending = new Map<string, TicketLimitsView>();
  let seq = 70;

  const handle = (method: string, path: string, body: unknown): Response | null => {
    if (method === "GET" && path === "/ticket-limits") return json(200, limits);
    if (method === "POST" && path === "/ticket-limits/changes") {
      const next = { ...limits, ...(body as Partial<TicketLimitsView>) };
      const diff = TICKET_LIMIT_KEYS.filter((k) => next[k] !== limits[k])
        .map((k) => `-  ${k}: ${limits[k]}\n+  ${k}: ${next[k]}`)
        .join("\n");
      seq += 1;
      const id = `x_01JQ00000000000000000000${seq}`;
      const summary = {
        files: [
          {
            path: "aicoop.yaml",
            before_sha256: sha("1"),
            after_sha256: sha("2"),
            diff: `--- a/aicoop.yaml\n+++ b/aicoop.yaml\n@@ -102,4 +102,4 @@\n tickets:\n${diff}\n`,
          },
        ],
      };
      changes.set(id, summary);
      pending.set(id, next);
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
      const next = pending.get(id);
      if (next !== undefined) limits = next;
      pending.delete(id);
    },
  };
}
