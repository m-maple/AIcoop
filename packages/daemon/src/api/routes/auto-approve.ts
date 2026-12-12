/**
 * ローカルAPI の道：承認を自動にする（9.2、5.8 の16、5.14 の4の12、D-374〜D-376・D-380・D-387〜D-390）。形は `@aicoop/shared/api` のとおり。
 *
 * | 道 | 中身 | 受ける者 |
 * |---|---|---|
 * | `GET /auto-approve` | 設定・止めた印・直近24時間の数・自動で承認したもの・外へ送るので自動にせず残しているもの（kept） | PC のブラウザ・スマホのセッション |
 * | `GET /auto-approve/approvals/{approval_id}` | 自動の承認の1件（道具は承認したときの前と後の定義） | PC のブラウザ・スマホのセッション |
 * | `POST /auto-approve/changes` | `{ holds, grants, tool_pins, org_proposals, except_external_sends }` で `auto_approve` を書き換える設定の変更を作り、署名を待つ | PC のブラウザのセッションだけ |
 * | `POST /auto-approve/stop` | 止めた印を立て、書けたら署名なしで4つの種類を false にして書く（権限を狭めるだけ。`except_external_sends` は変えない。D-375 の4・D-380・D-390 の4） | PC のブラウザ・スマホのセッション |
 *
 * CLI の Bearer はどれも 401（オンにする道も止める道も持たない）。中継から来たオンにする道は 404。
 * 中継から来た読み出しには、組織の提案を出さない（D-336・D-376 の4）。
 * オンにする保存は `POST /approvals/intent`・`/approvals/assert`（`type: "config_change"`）で署名してから。
 */
import { Hono } from "hono";
import type { Logger } from "pino";
import type { AutoApproveSettingsService } from "../../settings/auto-approve.ts";
import { actorOf, relayOriginOf, requireCookie, requireLocalSession } from "../auth.ts";
import { jsonBody, withErrors } from "./approvals.ts";

export interface AutoApproveRoutesOptions {
  readonly autoApprove: AutoApproveSettingsService;
  readonly logger: Logger;
}

export function autoApproveRoutes(options: AutoApproveRoutesOptions): Hono {
  const { autoApprove, logger } = options;
  const app = new Hono();

  app.get("/auto-approve", requireCookie, (c) =>
    c.json(autoApprove.get({ relay: relayOriginOf(c) !== undefined })),
  );
  app.get("/auto-approve/approvals/:id", requireCookie, (c) =>
    c.json(autoApprove.detail(c.req.param("id"), { relay: relayOriginOf(c) !== undefined })),
  );
  app.post("/auto-approve/changes", requireLocalSession, async (c) =>
    c.json(autoApprove.createChange(await jsonBody(c)), 201),
  );
  app.post("/auto-approve/stop", requireCookie, async (c) => {
    await jsonBody(c);
    const by = actorOf(c);
    const view = autoApprove.stop(by);
    logger.info({ by }, "承認を自動にする設定を止めました（止めた印。署名なし。D-375 の4・D-380）");
    return c.json(view);
  });

  return withErrors(app, logger);
}
