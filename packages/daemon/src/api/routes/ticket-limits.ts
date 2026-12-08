/**
 * ローカルAPI の道：依頼の上限（9.2、5.14 の4の9、D-280）。形は `@aicoop/shared/api` のとおり。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /ticket-limits` | `aicoop.yaml` の `tickets` の3つのいまの値（`TicketLimitsView`） |
 * | `POST /ticket-limits/changes` | 3つの値で `tickets` を書き換える設定の変更を作り、署名を待つ（応答は `POST /config/changes` と同じ） |
 *
 * どちらも PC のブラウザのセッションだけ（`requireLocalSession`。Bearer は 401、中継から来たものは 404）。
 * 保存は `POST /approvals/intent`・`/approvals/assert`（`type: "config_change"`）で署名してから。
 */
import { Hono } from "hono";
import type { Logger } from "pino";
import type { TicketLimitsService } from "../../tickets/limits-service.ts";
import { requireLocalSession } from "../auth.ts";
import { jsonBody, withErrors } from "./approvals.ts";

export interface TicketLimitsRoutesOptions {
  readonly ticketLimits: TicketLimitsService;
  readonly logger: Logger;
}

export function ticketLimitsRoutes(options: TicketLimitsRoutesOptions): Hono {
  const { ticketLimits } = options;
  const app = new Hono();
  app.use("/ticket-limits", requireLocalSession);
  app.use("/ticket-limits/*", requireLocalSession);

  app.get("/ticket-limits", (c) => c.json(ticketLimits.get()));
  app.post("/ticket-limits/changes", async (c) =>
    c.json(ticketLimits.createChange(await jsonBody(c)), 201),
  );

  return withErrors(app, options.logger);
}
