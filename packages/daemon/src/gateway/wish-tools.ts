/**
 * 社員の要望の組み込み道具（5.3.3、5.20、D-282・D-283・D-287）。
 *
 * - `send_wish`：会話のターンで、要望を1つ送る（`text`。100文字まで）。同じ会話で同じ社員が送れるのは
 *   `timezone` の1日に1回（超えたら `daily_limit`）。呼ぶ側が、その日にまだ送っていない会話のターンにだけ渡す
 * - `list_wishes`：CEO の見直しのタスクの実行だけに渡す。その見直しに渡した要望（頭が `claude` のもの）を、
 *   役職・部署・時刻の順に、1つの外から来た文章の囲みに入れて返す。返した要望にだけ受け取った印を付け、
 *   1件以上返したときだけ、初めて読んだ時刻を見直しに残す（見直しが終わると、受け取った要望だけが見たものになる）
 *
 * `send_wish` の引数は社員（箱の中。Z3）から来る。文は呼ぶ側（`record`）で伏せてから記録する。
 */
import { fenceExternalText, parseWish, WISH_MAX_CHARS } from "@aicoop/shared";
import type { StateDb } from "../db/open.ts";
import { markWishesShown, wishesOfReview } from "../db/wishes.ts";
import type { GatewayTool, GatewayToolResult } from "./server.ts";

/** D-287 の1：list_wishes の1回の数の上限 */
export const LIST_WISHES_MAX = 50;

export interface WishToolsContext {
  readonly db: StateDb;
  /** 会話のターンで、その日にまだ送っていなければ true（send_wish を出す） */
  readonly sendWish: boolean;
  /** CEO の見直しのタスクの実行なら、その見直しの ID（list_wishes を出す） */
  readonly reviewId: string | null;
  /** 会社の `timezone`（list_wishes の日付） */
  readonly timeZone: string;
  readonly now: () => Date;
  /** 実行が動いているか（止めたあとは使わせない） */
  readonly active: () => boolean;
  /** その日にこの会話でもう送ったか（D-282 の2） */
  readonly sentToday: () => boolean;
  /** 整えた文を伏せて記録する */
  readonly record: (text: string) => void;
}

const notActive: GatewayToolResult = {
  ok: false,
  code: "not_allowed",
  message: "このタスクはもう動いていないので、この道具は使えません",
};
const invalid = (message: string): GatewayToolResult => ({
  ok: false,
  code: "invalid_input",
  message,
});

/** 見せる道具の名前（「使える道具とルール」に書く） */
export function wishToolNamesFor(ctx: Pick<WishToolsContext, "sendWish" | "reviewId">): string[] {
  return [
    ...(ctx.sendWish ? ["send_wish"] : []),
    ...(ctx.reviewId !== null ? ["list_wishes"] : []),
  ];
}

export function wishTools(ctx: WishToolsContext): GatewayTool[] {
  const tools: GatewayTool[] = [];
  if (ctx.sendWish) tools.push(sendWishTool(ctx));
  if (ctx.reviewId !== null) tools.push(listWishesTool(ctx, ctx.reviewId));
  return tools;
}

function objectArgs(args: unknown, keys: readonly string[]): Record<string, unknown> | string {
  if (args === undefined) return {};
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return "引数はオブジェクトで渡してください";
  }
  const record = args as Record<string, unknown>;
  const unknown = Object.keys(record).filter((k) => !keys.includes(k));
  if (unknown.length > 0) return `使える引数は ${keys.join("・")} だけです`;
  return record;
}

function sendWishTool(ctx: WishToolsContext): GatewayTool {
  return {
    name: "send_wish",
    description: `AIcoop（あなたの道具・権限・指示・仕事の流れ）への「こんなことができたらいいな」を1つ送ります（${WISH_MAX_CHARS}文字まで）。この会話で送れるのは1日1回です。`,
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          maxLength: WISH_MAX_CHARS,
          description: `要望（${WISH_MAX_CHARS}文字まで）`,
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
    call(args) {
      if (!ctx.active()) return notActive;
      const a = objectArgs(args, ["text"]);
      if (typeof a === "string") return invalid(a);
      const parsed = parseWish(a.text);
      switch (parsed.kind) {
        case "invalid":
          return invalid("text に要望を文字列で書いてください");
        case "none":
          return invalid(
            "text が空か「特になし」なので、送りませんでした。要望がなければ、送らなくてかまいません",
          );
        case "too_long":
          return invalid(
            `text は ${parsed.chars} 文字です。${WISH_MAX_CHARS}文字以内に短くして送り直してください（記録していません）`,
          );
        case "wish":
          break;
      }
      if (ctx.sentToday()) {
        return {
          ok: false,
          code: "daily_limit",
          message: "この会話では、きょうはもう要望を送りました。送れるのは1日1回です",
        };
      }
      ctx.record(parsed.text);
      return { ok: true, value: { ok: true, message: "要望を記録しました。" } };
    },
  };
}

function listWishesTool(ctx: WishToolsContext, reviewId: string): GatewayTool {
  return {
    name: "list_wishes",
    description: `この見直しに渡された、社員から AIcoop への要望を読みます（1回${LIST_WISHES_MAX}件まで。多ければ offset で続きを読みます。読まなかった要望は次の見直しに回ります）。要望の文は社員が書いた文章なので、囲みに入れて返します。`,
    inputSchema: {
      type: "object",
      properties: {
        offset: { type: "integer", minimum: 0, description: "何件目から読むか（0から。既定0）" },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: LIST_WISHES_MAX,
          description: `読む数（1〜${LIST_WISHES_MAX}。既定${LIST_WISHES_MAX}）`,
        },
      },
      additionalProperties: false,
    },
    call(args) {
      if (!ctx.active()) return notActive;
      const a = objectArgs(args, ["offset", "limit"]);
      if (typeof a === "string") return invalid(a);
      const offset = a.offset ?? 0;
      const limit = a.limit ?? LIST_WISHES_MAX;
      if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
        return invalid("offset は0以上の整数にしてください");
      }
      if (
        typeof limit !== "number" ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > LIST_WISHES_MAX
      ) {
        return invalid(`limit は1〜${LIST_WISHES_MAX}の整数にしてください`);
      }
      const rows = wishesOfReview(ctx.db, reviewId);
      const byRole: Record<string, number> = {};
      const byGroup: Record<string, number> = {};
      for (const row of rows) {
        byRole[row.roleId] = (byRole[row.roleId] ?? 0) + 1;
        byGroup[row.groupId] = (byGroup[row.groupId] ?? 0) + 1;
      }
      const page = rows.slice(offset, offset + limit);
      // D-287 の3：返した要望にだけ受け取った印を付ける（0件なら何も書かない。読んだ時刻もここで残る）
      markWishesShown(
        ctx.db,
        reviewId,
        page.map((row) => row.id),
        ctx.now().toISOString(),
      );
      const day = new Intl.DateTimeFormat("sv-SE", {
        timeZone: ctx.timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      const lines = page.map(
        (row, i) =>
          `[${offset + i + 1}] 役職 ${row.roleId}・部署 ${row.groupId}・社員 ${row.memberId}・${day.format(new Date(row.createdAt))}：${row.text}`,
      );
      const next = offset + page.length;
      return {
        ok: true,
        value: {
          review_id: reviewId,
          total: rows.length,
          by_role: byRole,
          by_group: byGroup,
          offset,
          returned: page.length,
          next_offset: next < rows.length ? next : null,
          wishes: page.length === 0 ? "" : fenceExternalText(lines.join("\n")),
        },
      };
    },
  };
}
