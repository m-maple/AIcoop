/**
 * ローカルAPI の道：組織（9.2、5.15・5.11 の7、D-97）。形は `@aicoop/shared/api` の Org… のとおり。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /org` | 組織図とフォームの選択肢（`OrgResponse`） |
 * | `POST /org/changes` | オーナーのフォームの変更（`{ changes }`）。設定の変更 `config_change` を作り、署名を待つ |
 * | `GET /org/proposals?status=` | CEO の組織の提案の一覧（`ListOrgProposalsResponse`） |
 * | `GET /org/proposals/{id}` | 提案の詳細（`OrgProposalView`） |
 * | `POST /org/proposals/{id}/revert` | 承認なしで効いた案を元に戻す（本文なし。`RevertOrgProposalResponse`。D-238） |
 * | `GET /org/cron?schedule=` | cron 式の次の3回の時刻（`OrgCronPreviewResponse`。D-132） |
 *
 * どれも PC のブラウザのセッションだけ（`requireLocalSession`。Bearer は 401、中継から来たものは 404）。
 * 提案の承認・却下は `POST /approvals/intent`（`type: "org_change"`）から。
 */
import type { RevertOrgProposalResponse } from "@aicoop/shared/api";
import { Hono } from "hono";
import type { Logger } from "pino";
import type { OrgService } from "../../org/service.ts";
import { actorOf, requireLocalSession } from "../auth.ts";
import { jsonBody, withErrors } from "./approvals.ts";

export interface OrgRoutesOptions {
  readonly org: OrgService;
  readonly logger: Logger;
}

export function orgRoutes(options: OrgRoutesOptions): Hono {
  const { org } = options;
  const app = new Hono();
  app.use("/org", requireLocalSession);
  app.use("/org/*", requireLocalSession);

  app.get("/org", (c) => c.json(org.view()));
  app.post("/org/changes", async (c) => c.json(org.createOwnerChange(await jsonBody(c)), 201));
  app.get("/org/proposals", (c) => c.json(org.listProposals(c.req.query("status"))));
  app.get("/org/proposals/:id", (c) => c.json(org.getProposal(c.req.param("id"))));
  // D-238：戻すのはオーナーの PC のブラウザから（署名なしの軽い確かめ。D-110 と同じ）
  app.post("/org/proposals/:id/revert", (c) => {
    const body: RevertOrgProposalResponse = {
      proposal: org.revert(c.req.param("id"), actorOf(c)),
    };
    return c.json(body);
  });
  app.get("/org/cron", (c) => c.json(org.cronPreview(c.req.query("schedule"))));

  return withErrors(app, options.logger);
}
