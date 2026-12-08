/**
 * ローカルAPI の道：社員の要望（9.2、5.20、D-288）。形は `@aicoop/shared/api` のとおり。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /wishes?member=&group=&state=&before=&limit=` | 要望・見直し（CEO のまとめ）・未読の数・設定（`ListWishesResponse`） |
 * | `POST /wishes/review` | いま CEO に見直しを頼む（本文は `{}`。201 で `RequestWishReviewResponse`） |
 * | `POST /wishes/settings` | `aicoop.yaml` の `wishes` の設定の変更を作り、署名を待つ（応答は `POST /config/changes` と同じ） |
 *
 * どれも PC のブラウザのセッションだけ（`requireLocalSession`。Bearer は 401、中継から来たものは 404）。
 * 要望の文と CEO のまとめは社内のことを含みうるので、スマホには出さない（D-288）。
 */
import { Hono } from "hono";
import type { Logger } from "pino";
import type { WishService } from "../../wishes/service.ts";
import { actorOf, requireLocalSession } from "../auth.ts";
import { jsonBody, withErrors } from "./approvals.ts";

export interface WishesRoutesOptions {
  readonly wishes: WishService;
  readonly logger: Logger;
}

export function wishesRoutes(options: WishesRoutesOptions): Hono {
  const { wishes } = options;
  const app = new Hono();
  app.use("/wishes", requireLocalSession);
  app.use("/wishes/*", requireLocalSession);

  app.get("/wishes", (c) =>
    c.json(
      wishes.list({
        member: c.req.query("member"),
        group: c.req.query("group"),
        state: c.req.query("state"),
        before: c.req.query("before"),
        limit: c.req.query("limit"),
      }),
    ),
  );
  app.post("/wishes/review", async (c) =>
    c.json(wishes.requestReview(await jsonBody(c), actorOf(c)), 201),
  );
  app.post("/wishes/settings", async (c) =>
    c.json(wishes.createSettingsChange(await jsonBody(c)), 201),
  );

  return withErrors(app, options.logger);
}
