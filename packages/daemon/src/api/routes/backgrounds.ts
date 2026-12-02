/**
 * ローカルAPI の道：部署の背景（9.2、5.18 の4、D-197）。形は `@aicoop/shared/api` の Background… のとおり。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /backgrounds` | 背景の一覧と、groups.yaml の部署ごとの姿（`BackgroundsResponse`） |
 * | `POST /backgrounds/{group}` | オーナーが選ぶ（`{ background }`。null は「CEO に任せる」）。応答は `SetGroupBackgroundResponse` |
 *
 * 見た目だけで安全に関わらないので、CLI の Bearer・PC のブラウザのセッション・中継（スマホ。パスキーで
 * ログインしたセッション）のどれからも受け、署名は要らない（D-197 の4）。認証とクッキーの POST の `Origin` は
 * `authenticate` が確かめる。知らない部署は 404、知らない背景・本文の形の違いは 400 で、何も変えない。
 * 選択が変わったら、監査ログ `background.set`（actor は選んだ者）を書く（D-197 の5）。
 */
import type { ApiError, BackgroundsResponse, SetGroupBackgroundResponse } from "@aicoop/shared/api";
import type { Context, Hono } from "hono";
import type { BackgroundService } from "../../backgrounds/service.ts";
import { actorOf } from "../auth.ts";

export interface BackgroundRoutesOptions {
  readonly backgrounds: BackgroundService;
  /** 本文を JSON として読む（server.ts の readJson） */
  readonly readJson: (c: Context) => Promise<unknown>;
}

const fail = (c: Context, status: 400 | 404, error: ApiError["error"], message: string) =>
  c.json({ error, message } satisfies ApiError, status);

export function registerBackgroundRoutes(api: Hono, options: BackgroundRoutesOptions): void {
  const { backgrounds } = options;

  api.get("/backgrounds", (c) => {
    const body: BackgroundsResponse = backgrounds.view();
    return c.json(body);
  });

  api.post("/backgrounds/:group", async (c) => {
    const body = await options.readJson(c);
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return fail(
        c,
        400,
        "invalid_input",
        "本文は { background } の JSON のオブジェクトにしてください",
      );
    }
    const b = body as Record<string, unknown>;
    const unknown = Object.keys(b).filter((k) => k !== "background");
    if (unknown.length > 0) {
      return fail(
        c,
        400,
        "invalid_input",
        `知らないキーがあります：${unknown.join("、")}（書けるのは background）`,
      );
    }
    if (!Object.hasOwn(b, "background")) {
      return fail(
        c,
        400,
        "invalid_input",
        "background（背景の ID。null は「CEO に任せる」）を書いてください",
      );
    }
    const result = backgrounds.set("owner", c.req.param("group"), b.background, actorOf(c));
    if (!result.ok) {
      return result.reason === "unknown_group"
        ? fail(c, 404, "not_found", result.message)
        : fail(c, 400, "invalid_input", result.message);
    }
    const response: SetGroupBackgroundResponse = { group: result.group };
    return c.json(response);
  });
}
