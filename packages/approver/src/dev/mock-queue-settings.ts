/**
 * 開発用（`?mock`）：同時に動かす数と順番待ち（5.14 の4の10、D-298）の偽物。本番のビルドには入らない（mock.ts から読む）。
 *
 * - いまの値は雛形の既定（箱3・待ち5件・120分・24時間）
 * - 変える変更は設定の変更（差分は偽物）として作り、署名すると（`settle`）いまの値に効かせる
 */
import { QUEUE_SETTING_KEYS, type QueueSettingKey } from "@aicoop/shared/api";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const sha = (c: string) => c.repeat(64);

export function createMockQueueSettings(changes: Map<string, unknown>) {
  const values: Record<QueueSettingKey, number> = {
    max_concurrent_boxes: 3,
    review_waiting: 5,
    review_wait_minutes: 120,
    review_cooldown_hours: 24,
  };
  const pending = new Map<string, () => void>();
  let seq = 80;

  const handle = (method: string, path: string, body: unknown): Response | null => {
    if (method === "GET" && path === "/queue-settings") return json(200, values);
    if (method === "POST" && path === "/queue-settings/changes") {
      const b = (body ?? {}) as Record<string, unknown>;
      const next: Partial<Record<QueueSettingKey, number>> = {};
      for (const key of QUEUE_SETTING_KEYS) {
        if (typeof b[key] === "number") next[key] = b[key] as number;
      }
      const lines = Object.entries(next)
        .map(([k, v]) => `-  ${k}: ${values[k as QueueSettingKey]}\n+  ${k}: ${v}`)
        .join("\n");
      seq += 1;
      const id = `x_01JQ00000000000000000000${seq}`;
      const summary = {
        files: [
          {
            path: "aicoop.yaml",
            before_sha256: sha("1"),
            after_sha256: sha("2"),
            diff: `--- a/aicoop.yaml\n+++ b/aicoop.yaml\n@@ -40,1 +40,1 @@\n${lines}\n`,
          },
        ],
      };
      changes.set(id, summary);
      pending.set(id, () => Object.assign(values, next));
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
