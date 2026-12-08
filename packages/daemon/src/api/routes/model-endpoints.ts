/**
 * ローカルAPI の道：モデルの接続先（9.2、5.4.9、5.14 の4、D-260・D-266）。形は `@aicoop/shared/api` のとおり。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /model-endpoints` | 登録した接続先と、それを頭にしている役職・鍵の状態（`ListModelEndpointsResponse`） |
 * | `POST /model-endpoints/changes` | 足す・変える・消すの設定の変更を作り、署名を待つ（応答は `POST /config/changes` と同じ） |
 * | `POST /model-endpoints/{id}/check` | 答えるかを確かめる（`CheckModelEndpointResponse`） |
 *
 * どれも PC のブラウザのセッションだけ（`requireLocalSession`。Bearer は 401、中継から来たものは 404）。
 * 保存は `POST /approvals/intent`・`/approvals/assert`（`type: "config_change"`）で署名してから。
 */
import { Hono } from "hono";
import type { Logger } from "pino";
import type { ModelEndpointsService } from "../../model/service.ts";
import { requireLocalSession } from "../auth.ts";
import { jsonBody, withErrors } from "./approvals.ts";

export interface ModelEndpointsRoutesOptions {
  readonly modelEndpoints: ModelEndpointsService;
  readonly logger: Logger;
}

export function modelEndpointsRoutes(options: ModelEndpointsRoutesOptions): Hono {
  const { modelEndpoints } = options;
  const app = new Hono();
  app.use("/model-endpoints", requireLocalSession);
  app.use("/model-endpoints/*", requireLocalSession);

  app.get("/model-endpoints", (c) => c.json(modelEndpoints.list()));
  app.post("/model-endpoints/changes", async (c) =>
    c.json(modelEndpoints.createChange(await jsonBody(c)), 201),
  );
  app.post("/model-endpoints/:id/check", async (c) =>
    c.json(await modelEndpoints.check(c.req.param("id"))),
  );

  return withErrors(app, options.logger);
}
