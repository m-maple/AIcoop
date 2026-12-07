/**
 * ローカルAPI の道：手元の MCP サーバーとプラグイン（拡張。9.2、5.3.10、D-220）。形は `@aicoop/shared/api` のとおり。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /extensions` | 登録したものの一覧と状態（`ExtensionsResponse`。資格の中身は出さない） |
 * | `POST /extensions/install` | 入れる（`{ kind, id }`。同時に1つ。応答は `InstallExtensionResponse`） |
 * | `POST /extensions/changes` | 登録・承認・消すの設定の変更を作り、署名を待つ（応答は `POST /config/changes` と同じ） |
 *
 * どれも PC のブラウザのセッションだけ（`requireLocalSession`。Bearer は 401、中継から来たものは 404）。
 * 保存は `POST /approvals/intent`・`/approvals/assert`（`type: "config_change"`）で署名してから。
 */
import { Hono } from "hono";
import type { Logger } from "pino";
import type { ExtensionsService } from "../../extensions/service.ts";
import { actorOf, requireLocalSession } from "../auth.ts";
import { jsonBody, withErrors } from "./approvals.ts";

export interface ExtensionsRoutesOptions {
  readonly extensions: ExtensionsService;
  readonly logger: Logger;
}

export function extensionsRoutes(options: ExtensionsRoutesOptions): Hono {
  const { extensions } = options;
  const app = new Hono();
  app.use("/extensions", requireLocalSession);
  app.use("/extensions/*", requireLocalSession);

  app.get("/extensions", async (c) => c.json(await extensions.view()));
  app.post("/extensions/install", async (c) =>
    c.json(await extensions.install(await jsonBody(c), actorOf(c))),
  );
  app.post("/extensions/changes", async (c) =>
    c.json(await extensions.createChange(await jsonBody(c)), 201),
  );

  return withErrors(app, options.logger);
}
