/**
 * 組み込み道具 `request_department`（5.3.3、5.6、9.3）。
 *
 * 見せるのは、部署の `can_request` が空でない社員だけ（CEO を除く）。見せない社員が呼んでも、
 * 道具ゲートの一覧にないので not_allowed になる（5.3.1）。
 */
import { type CompanyConfig, resolveMember } from "@aicoop/shared";
import type { Task } from "../db/tasks.ts";
import type { HoldDeps } from "../holds/deps.ts";
import {
  canRequestDepartment,
  REQUEST_DEPARTMENT_INPUT_SCHEMA,
  requestDepartment,
} from "../tickets/request.ts";
import type { GatewayTool, GatewayToolResult } from "./server.ts";

export interface TicketToolsContext {
  readonly deps: HoldDeps;
  readonly memberId: string;
  /** この実行のタスク（依頼元。深さ・スレッドを決める） */
  readonly task: Task;
  /** Claude Code が動いているあいだだけ true */
  readonly active: () => boolean;
}

/** その社員に見せる依頼票の道具の名前 */
export function ticketToolNamesFor(config: CompanyConfig, memberId: string): string[] {
  return canRequestDepartment(config, memberId) ? ["request_department"] : [];
}

/** 入力のスキーマ。`to` には、その社員の部署の can_request だけを並べる */
function requestDepartmentSchema(config: CompanyConfig, memberId: string) {
  const targets = (resolveMember(config, memberId)?.group.can_request ?? []).map((id) => ({
    id,
    name: config.groups[id]?.name ?? id,
  }));
  return {
    ...REQUEST_DEPARTMENT_INPUT_SCHEMA,
    properties: {
      ...REQUEST_DEPARTMENT_INPUT_SCHEMA.properties,
      to: {
        type: "string",
        enum: targets.map((t) => t.id),
        description: `依頼先の部署ID（${targets.map((t) => `${t.id}：${t.name}`).join("、")}）`,
      },
    },
  } as const;
}

const notActive: GatewayToolResult = {
  ok: false,
  code: "not_allowed",
  message: "このタスクはもう動いていないので、この道具は使えません",
};

export function ticketTools(ctx: TicketToolsContext): GatewayTool[] {
  if (ticketToolNamesFor(ctx.deps.config(), ctx.memberId).length === 0) return [];
  return [
    {
      name: "request_department",
      description:
        "ほかの部署に依頼票を出します。受け手の部署の部長がレビューして受ければ、受け手の社員が仕事をします。結果のファイルは、あなたの部署の /work/inbox/<ticket_id>/ に届きます。資格や権限は渡りません。",
      inputSchema: requestDepartmentSchema(ctx.deps.config(), ctx.memberId),
      call(args) {
        if (!ctx.active()) return notActive;
        const outcome = requestDepartment(
          ctx.deps,
          { memberId: ctx.memberId, task: ctx.task },
          args,
        );
        if (!outcome.ok) return outcome;
        const t = outcome.ticket;
        return {
          ok: true,
          value: {
            ok: true,
            ticket_id: t.id,
            status: t.status,
            thread: t.thread,
            depth: t.depth,
            message: `${
              outcome.reviewed
                ? "依頼票を出しました。受け手の部署の部長のレビューを待っています。"
                : "依頼票を出しました。受け手の部署の社員が仕事を始めます。"
            }結果のファイルは /work/inbox/${t.id}/ に届きます${
              t.replyAs === "task" ? "（届いたら、あなたに続きのタスクが作られます）" : ""
            }。同じ依頼の続きを頼むときは、thread に「${t.thread}」を書いてください。`,
          },
        };
      },
    },
  ];
}
