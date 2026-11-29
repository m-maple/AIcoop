/**
 * ホストの道具が止まっていたタスク（5.12 の6、5.5.3 の blocked_host_tool）。
 *
 * - 実行が終わってタスクが `blocked_host_tool` になったら、CEO にタスク「ComfyUIの起動が必要（依頼元：<task_id>）」を
 *   作る。同じ道具について、まだ終わっていないものがあれば作らない。トリガーは `ceo`（優先度1）、
 *   `source_task_id` は道具待ちのタスク（HT-10）
 * - CEO がいない・この daemon で動かせないときは作らない（承認アプリの対応待ちに出るので、オーナーが起動する）
 * - そのとき道具がもう動いていたら、すぐ順番待ちに戻す
 * - 道具が起動したら、`blocked_host_tool` のタスクを同じスレッドのまま順番待ちに戻す（元の優先度のまま。5.5.1）
 */
import {
  type CompanyConfig,
  isTerminalTaskStatus,
  type ResolvedMember,
  resolveMember,
  timeoutMinutesFor,
} from "@aicoop/shared";
import { createTask, getTask, listTasks, type Task, transitionTask } from "../db/tasks.ts";
import type { HoldDeps } from "../holds/deps.ts";
import type { HostToolManager } from "./manager.ts";

const TOOL_ID = "comfyui";
const TOOL_NAME: Readonly<Record<string, string>> = { comfyui: "ComfyUI" };

export function hostToolCeoPurpose(toolId: string, taskId: string): string {
  return `${TOOL_NAME[toolId] ?? toolId}の起動が必要（依頼元：${taskId}）`;
}

export const HOST_TOOL_CEO_DONE_WHEN =
  "start_host_tool で道具を起動したか、起動しない・できない理由を、report_result で報告した";

export interface BlockedDeps extends HoldDeps {
  readonly hostTools: HostToolManager;
}

function ceoOf(deps: BlockedDeps, config: CompanyConfig): ResolvedMember | undefined {
  for (const id of Object.keys(config.members)) {
    const m = resolveMember(config, id);
    if (m !== undefined && m.role.id === "ceo" && deps.canRun(config, id)) return m;
  }
  return undefined;
}

/** 実行が終わったタスクが道具待ちなら、CEO にタスクを作る（なければ何もしない） */
export function handleBlockedTask(deps: BlockedDeps, taskId: string): Task | null {
  const task = getTask(deps.db, taskId);
  if (task === undefined || task.status !== "blocked_host_tool") return null;
  if (deps.hostTools.isRunning(TOOL_ID)) {
    requeueBlocked(deps, TOOL_ID);
    return null;
  }
  const config = deps.config();
  if (config.hostTools.comfyui?.runs_on === "windows") {
    // D-59：CEO は Windows の ComfyUI を起動できないので、タスクを作らない。
    // 道具待ちのタスクは承認アプリの対応待ちに出て、オーナーが Windows で起動すると戻る
    deps.logger?.info(
      { task: taskId },
      "Windows の ComfyUI に届かないタスクがあります。オーナーが Windows で起動するのを待ちます",
    );
    return null;
  }
  const ceo = ceoOf(deps, config);
  if (ceo === undefined) {
    deps.logger?.warn(
      { task: taskId },
      "ホストの道具が止まっているタスクがありますが、CEO がいないので、起動を頼めません（承認アプリから起動してください）",
    );
    return null;
  }
  const prefix = `${TOOL_NAME[TOOL_ID]}の起動が必要（`;
  const open = listTasks(deps.db).find(
    (t) =>
      t.memberId === ceo.id &&
      t.triggerKind === "ceo" &&
      t.purpose.startsWith(prefix) &&
      !isTerminalTaskStatus(t.status),
  );
  if (open !== undefined) return null;
  const created = createTask(deps.db, {
    memberId: ceo.id,
    groupId: ceo.group.id,
    triggerKind: "ceo",
    thread: null,
    purpose: hostToolCeoPurpose(TOOL_ID, task.id),
    doneWhen: HOST_TOOL_CEO_DONE_WHEN,
    context: "",
    contextUntrusted: false,
    timeoutMinutes: timeoutMinutesFor(config),
    sourceTaskId: task.id,
  });
  deps.logger?.info({ task: created.id, blocked: task.id }, "CEO にホストの道具の起動を頼みました");
  deps.onTaskCreated?.();
  return created;
}

/** 道具が起動したら、道具待ちのタスクを順番待ちに戻す。戻した数 */
export function requeueBlocked(
  deps: Pick<HoldDeps, "db" | "logger" | "onTaskCreated">,
  _toolId: string,
): number {
  let n = 0;
  for (const task of listTasks(deps.db, { status: "blocked_host_tool" })) {
    try {
      transitionTask(deps.db, task.id, "queued");
      n += 1;
    } catch {
      // ちょうど取り消されたなど
    }
  }
  if (n > 0) {
    deps.logger?.info(
      { count: n },
      "ホストの道具が起動したので、道具待ちのタスクを順番待ちに戻しました",
    );
    deps.onTaskCreated?.();
  }
  return n;
}
