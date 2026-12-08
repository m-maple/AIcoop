/**
 * ローカルAPI の道：同時に動かす数と順番待ち（9.2、5.14 の4の10、D-298）。形は `@aicoop/shared/api` のとおり。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /queue-settings` | `daemon.max_concurrent_boxes` と `queue` の3つのいまの値（`QueueSettingsView`） |
 * | `POST /queue-settings/changes` | 書いた値だけを変える設定の変更を作り、署名を待つ（応答は `POST /config/changes` と同じ） |
 *
 * どれも PC のブラウザのセッションだけ（`requireLocalSession`。Bearer は 401、中継から来たものは 404）。
 * 保存は `POST /approvals/intent`・`/approvals/assert`（`type: "config_change"`）で署名してから。
 */
import { Hono } from "hono";
import type { Logger } from "pino";
import type { QueueSettingsService } from "../../queue/settings-service.ts";
import { requireLocalSession } from "../auth.ts";
import { jsonBody, withErrors } from "./approvals.ts";

export interface QueueSettingsRoutesOptions {
  readonly queueSettings: QueueSettingsService;
  readonly logger: Logger;
}

export function queueSettingsRoutes(options: QueueSettingsRoutesOptions): Hono {
  const { queueSettings } = options;
  const app = new Hono();
  app.use("/queue-settings", requireLocalSession);
  app.use("/queue-settings/*", requireLocalSession);

  app.get("/queue-settings", (c) => c.json(queueSettings.get()));
  app.post("/queue-settings/changes", async (c) =>
    c.json(queueSettings.createChange(await jsonBody(c)), 201),
  );

  return withErrors(app, options.logger);
}
