import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTask, getTask, listTasks, type Task, transitionTask } from "../db/tasks.ts";
import { fakeComfyuiTools } from "../testing/comfyui.ts";
import { HOST_TOOL_FILES } from "../testing/company-config.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { handleBlockedTask, hostToolCeoPurpose, requeueBlocked } from "./blocked.ts";
import type { HostToolManager } from "./manager.ts";

let t: HoldTestEnv;
let running = false;
const hostTools = { isRunning: () => running } as unknown as HostToolManager;
const FILES = {
  ...HOST_TOOL_FILES,
  hostTools: fakeComfyuiTools({ port: 1, dir: "/nonexistent-comfyui" }),
};

beforeEach(() => {
  running = false;
  t = createHoldTestEnv(FILES);
});
afterEach(() => t.cleanup());

const deps = () => ({ ...t.deps, hostTools });

function blocked(thread = "banner"): Task {
  const task = createTask(t.db, {
    memberId: "design-image",
    groupId: "design",
    triggerKind: "cron",
    thread,
    purpose: "バナー",
    doneWhen: "files",
    timeoutMinutes: 45,
  });
  transitionTask(t.db, task.id, "starting");
  transitionTask(t.db, task.id, "running");
  return transitionTask(t.db, task.id, "blocked_host_tool");
}

describe("5.12 の6：道具待ちのタスクと CEO のタスク", () => {
  it("CEO に「ComfyUIの起動が必要（依頼元：<task_id>）」のタスク（トリガー ceo、元のタスクつき）を作る", () => {
    const task = blocked();
    const ceo = handleBlockedTask(deps(), task.id);
    expect(ceo).toMatchObject({
      memberId: "ceo",
      groupId: "ceo",
      triggerKind: "ceo",
      priority: 1,
      purpose: hostToolCeoPurpose("comfyui", task.id),
      sourceTaskId: task.id,
      contextUntrusted: false,
    });
    expect(ceo?.purpose).toBe(`ComfyUIの起動が必要（依頼元：${task.id}）`);
    expect(t.kicks).toBe(1);
  });

  it("同じ道具について、まだ終わっていない CEO のタスクがあれば作らない。終わったあとなら作る", () => {
    const first = handleBlockedTask(deps(), blocked("a").id);
    expect(handleBlockedTask(deps(), blocked("b").id)).toBeNull();
    expect(listTasks(t.db).filter((x) => x.memberId === "ceo")).toHaveLength(1);
    transitionTask(t.db, first?.id as string, "cancelled");
    expect(handleBlockedTask(deps(), blocked("c").id)).not.toBeNull();
  });

  it("拒否：CEO がいない会社では作らない（オーナーが承認アプリから起動する）", () => {
    t.reload({
      ...FILES,
      groups: { design: HOST_TOOL_FILES.groups?.design ?? {} },
      members: { "design-image": { name: "画像AI", group: "design", role: "image" } },
    });
    expect(handleBlockedTask(deps(), blocked().id)).toBeNull();
    expect(listTasks(t.db).filter((x) => x.memberId === "ceo")).toEqual([]);
  });

  it("そのときもう道具が動いていたら、CEO に頼まず、すぐ順番待ちに戻す", () => {
    const task = blocked();
    running = true;
    expect(handleBlockedTask(deps(), task.id)).toBeNull();
    expect(getTask(t.db, task.id)?.status).toBe("queued");
  });

  it("道具待ちでないタスクには何もしない", () => {
    const task = createTask(t.db, {
      memberId: "design-image",
      groupId: "design",
      triggerKind: "manual",
      purpose: "x",
      doneWhen: "y",
      timeoutMinutes: 45,
    });
    expect(handleBlockedTask(deps(), task.id)).toBeNull();
  });

  it("道具が起動したら、道具待ちのタスクを同じスレッド・元の優先度のまま順番待ちに戻す", () => {
    const a = blocked("thread-a");
    const b = blocked("thread-b");
    expect(requeueBlocked(t.deps, "comfyui")).toBe(2);
    for (const task of [a, b]) {
      expect(getTask(t.db, task.id)).toMatchObject({
        status: "queued",
        thread: task.thread,
        priority: 4,
      });
    }
  });
});
