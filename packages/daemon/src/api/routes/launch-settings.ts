/**
 * ローカルAPI の道：起動したときに開く（9.2、5.14 の4の11、D-343）。形は `@aicoop/shared/api` のとおり。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /launch-settings` | `aicoop.yaml` の `approver.open_on_start` のいまの値（`LaunchSettingsView`） |
 * | `POST /launch-settings/changes` | `{ open_on_start }` でその値だけを変える設定の変更を作り、署名を待つ（応答は `POST /config/changes` と同じ） |
 *
 * どちらも PC のブラウザのセッションだけ（`requireLocalSession`。Bearer は 401、中継から来たものは 404）。
 * 保存は `POST /approvals/intent`・`/approvals/assert`（`type: "config_change"`）で署名してから。
 */
import { Hono } from "hono";
import type { Logger } from "pino";
import type { LaunchSettingsService } from "../../settings/launch-settings.ts";
import { requireLocalSession } from "../auth.ts";
import { jsonBody, withErrors } from "./approvals.ts";

export interface LaunchSettingsRoutesOptions {
  readonly launchSettings: LaunchSettingsService;
  readonly logger: Logger;
}

export function launchSettingsRoutes(options: LaunchSettingsRoutesOptions): Hono {
  const { launchSettings } = options;
  const app = new Hono();
  app.use("/launch-settings", requireLocalSession);
  app.use("/launch-settings/*", requireLocalSession);

  app.get("/launch-settings", (c) => c.json(launchSettings.get()));
  app.post("/launch-settings/changes", async (c) =>
    c.json(launchSettings.createChange(await jsonBody(c)), 201),
  );

  return withErrors(app, options.logger);
}
