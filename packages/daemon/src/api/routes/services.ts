/**
 * ローカルAPI の道：サービス（HTTP の API。9.2、5.2.3、5.14 の4の8、D-268〜D-274）。形は `@aicoop/shared/api` のとおり。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /services` | サービス定義・使っている役職と部署・鍵の状態（中身は出さない）・ひな形（`ListServicesResponse`） |
 * | `POST /services/changes` | 足す・変える・消すの設定の変更（`services/<ID>.yaml`）を作り、署名を待つ（応答は `POST /config/changes` と同じ） |
 *
 * どれも PC のブラウザのセッションだけ（`requireLocalSession`。Bearer は 401、中継から来たものは 404）。
 * 保存は `POST /approvals/intent`・`/approvals/assert`（`type: "config_change"`）で署名してから。
 */
import { Hono } from "hono";
import type { Logger } from "pino";
import type { ServicesService } from "../../services/service.ts";
import { requireLocalSession } from "../auth.ts";
import { jsonBody, withErrors } from "./approvals.ts";

export interface ServicesRoutesOptions {
  readonly services: ServicesService;
  readonly logger: Logger;
}

export function servicesRoutes(options: ServicesRoutesOptions): Hono {
  const { services } = options;
  const app = new Hono();
  app.use("/services", requireLocalSession);
  app.use("/services/*", requireLocalSession);

  app.get("/services", (c) => c.json(services.list()));
  app.post("/services/changes", async (c) => c.json(services.createChange(await jsonBody(c)), 201));

  return withErrors(app, options.logger);
}
