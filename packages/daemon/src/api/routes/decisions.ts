/**
 * ローカルAPI の道：「決めること」（5.8 の14）の材料（9.2）。形は `@aicoop/shared/api` のとおり。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /decisions/worktrees` | 作業ツリーを合わせられず、オーナーの手当てが要るもの（`ListWorktreeAttentionResponse`。D-334） |
 *
 * 承認アプリのセッション（PC のクッキー・パスキーなしのセッション・スマホの中継）だけ（`requireCookie`。
 * CLI の Bearer は 401。CLI は `aicoop audit` で同じ記録を読める）。返すのは制御サーバーが形を確かめた名前と
 * 決まった文だけで、記録の画面（スマホからも読める）と同じ中身なので、スマホにも返す（D-334 の4・D-336）。
 */
import type { ListWorktreeAttentionResponse } from "@aicoop/shared/api";
import { Hono } from "hono";
import type { Logger } from "pino";
import { requireCookie } from "../auth.ts";
import { withErrors } from "./approvals.ts";

export interface DecisionsRoutesOptions {
  readonly worktrees: () => ListWorktreeAttentionResponse;
  readonly logger: Logger;
}

export function decisionsRoutes(options: DecisionsRoutesOptions): Hono {
  const app = new Hono();
  app.use("/decisions/*", requireCookie);
  app.get("/decisions/worktrees", (c) => c.json(options.worktrees()));
  return withErrors(app, options.logger);
}
