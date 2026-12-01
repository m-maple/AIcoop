/**
 * 開発用（`?mock=repair`）：修理モード（5.16 の3、D-135〜D-139）の偽物。本番のビルドには入らない（mock.ts から読む）。
 *
 * はじめは aicoop.yaml の知らないキー（E-013）と secrets.json の権限（E-008）の2つのエラーがある。
 * 設定の画面で aicoop.yaml を保存すると E-013 が、「権限を直す」で E-008 が消え、どちらも消えたら
 * ふつうの画面に戻る。修理モードのあいだ、受けない道は 503 `repair_mode` を返す。
 */
import type { ConfigIssue } from "@aicoop/shared/api";
import { status } from "../testing/fixtures.ts";

function json(code: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: code,
    headers: { "Content-Type": "application/json" },
  });
}

const AICOOP_YAML = `company:
  id: "c_01JQ0000000000000000000001"
  name: "サンプル商会"
timezone: "Asia/Tokyo"
daemon:
  port: 7070
not_a_key: 1
`;

const INITIAL_ERRORS: readonly ConfigIssue[] = [
  {
    code: "E-013",
    source: "aicoop.yaml",
    path: "not_a_key",
    message: "aicoop.yaml の not_a_key：知らないキーです（打ち間違いか、書く場所が違います）",
  },
  {
    code: "E-008",
    source: "secrets.json",
    path: "",
    message:
      "権限が 0644 です。本物の資格が入っているので、自分だけが読み書きできる 0600 にしてください（例：chmod 600 /home/owner/.aicoop/secrets.json）",
  },
];

const ACCEPTED = [
  /^GET \/status$/,
  /^GET \/auth\/me$/,
  /^POST \/auth\/logout$/,
  /^GET \/devices$/,
  /^POST \/approvals\/(?:intent|confirm|assert)$/,
  /^GET \/config\/files(?:\/.+)?$/,
  /^POST \/config\/changes$/,
  /^POST \/reload$/,
  /^GET \/shutdown$/,
  /^POST \/(?:shutdown|restart)$/,
  /^POST \/repair\/secrets-permission$/,
];

const CHANGE_ID = "x_01JQ0000000000000000000019";

export function createMockRepair(
  enabled: boolean,
  changes: Map<string, unknown>,
): (method: string, path: string, body: unknown) => Response | null {
  let errors = enabled ? [...INITIAL_ERRORS] : [];
  /** 署名を待つ変更が直すファイル */
  let pendingPath: string | null = null;
  const active = () => errors.length > 0;

  return (method, path, body) => {
    if (!active()) return null;
    const route = `${method} ${path}`;
    if (!ACCEPTED.some((r) => r.test(route))) {
      return json(503, {
        error: "repair_mode",
        message:
          "設定にエラーがあるので、制御サーバーは修理モードで動いています（AI社員は動いていません）",
      });
    }
    switch (route) {
      case "GET /status":
        return json(
          200,
          status({
            mode: "repair",
            config_errors: errors,
            boxes: { max_concurrent: 0, running: [] },
            triggers: [],
            warnings: [],
            ceo: null,
            host_tools: [],
          }),
        );
      case "GET /config/files/aicoop.yaml":
        return json(200, { path: "aicoop.yaml", content: AICOOP_YAML, sha256: "a".repeat(64) });
      case "POST /config/changes": {
        const file = (body as { files?: Array<{ path: string }> }).files?.[0];
        const target = file?.path ?? "";
        pendingPath = target;
        const summary = {
          files: [
            {
              path: target,
              before_sha256: "a".repeat(64),
              after_sha256: "d".repeat(64),
              diff: `--- a/${target}\n+++ b/${target}\n@@ -5,3 +5,2 @@\n daemon:\n   port: 7070\n-not_a_key: 1\n`,
            },
          ],
        };
        changes.set(CHANGE_ID, summary);
        const remaining = errors.filter((e) => e.source !== target);
        return json(201, {
          id: CHANGE_ID,
          summary,
          warnings: [],
          ...(remaining.length > 0 && { errors: remaining }),
          expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        });
      }
      case "POST /approvals/confirm":
      case "POST /approvals/assert": {
        const payload = (body as { payload?: { type?: string; decision?: string } }).payload;
        if (
          payload?.type === "config_change" &&
          payload.decision === "approve" &&
          pendingPath !== null
        ) {
          const fixed = pendingPath;
          errors = errors.filter((e) => e.source !== fixed);
          pendingPath = null;
        }
        return null;
      }
      case "POST /repair/secrets-permission":
        errors = errors.filter((e) => e.code !== "E-008");
        return json(200, { ok: true, mode: active() ? "repair" : "normal", issues: errors });
      case "POST /reload":
        return json(422, {
          error: "config_invalid",
          message: `設定にエラーがあるので、読み直しませんでした（${errors.length}件。前の設定のまま動いています）`,
          issues: errors,
        });
      default:
        return null;
    }
  };
}
