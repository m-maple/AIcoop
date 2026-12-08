import pino from "pino";
import { describe, expect, it } from "vitest";
import type { RecordResult } from "./history.ts";
import { PendingMemoryRecords } from "./pending.ts";

function fakeHistory() {
  const calls: Array<{ memberId: string; message: string }> = [];
  return {
    calls,
    history: {
      record: async (memberId: string, message: string): Promise<RecordResult> => {
        calls.push({ memberId, message });
        return { status: "unchanged" };
      },
    },
  };
}

describe("D-292 の5：記憶の「実行のあと」の記録は、その社員の実行がなくなってから1回する", () => {
  it("近い時刻に終わった2つの実行の印は、どちらも飛ばずに1つの記録になる（最後の実行を外したとき）", async () => {
    const { calls, history } = fakeHistory();
    const pending = new PendingMemoryRecords(history, pino({ level: "silent" }));
    pending.defer("dev-a", "タスク t_1・実行 r_1");
    pending.defer("dev-a", "タスク t_2・実行 r_2");
    // 1つ目を外したとき、同じ社員の実行はまだ動いている
    expect(pending.settle("dev-a", true)).toBeUndefined();
    expect(calls).toEqual([]);
    // 2つ目を外したら、1回だけ記録する
    await pending.settle("dev-a", false);
    expect(calls).toEqual([
      { memberId: "dev-a", message: "実行のあと（タスク t_1・実行 r_1、タスク t_2・実行 r_2）" },
    ]);
    expect(pending.pendingMembers()).toEqual([]);
    // 印がなければ何もしない
    expect(pending.settle("dev-a", false)).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("拒否側：ほかの社員の実行を外しても、この社員の記録はしない。記録に失敗しても例外にしない", async () => {
    const calls: string[] = [];
    const pending = new PendingMemoryRecords(
      {
        record: async (memberId) => {
          calls.push(memberId);
          throw new Error("git が動かない");
        },
      },
      pino({ level: "silent" }),
    );
    pending.defer("dev-a", "タスク t_1・実行 r_1");
    expect(pending.settle("dev-b", false)).toBeUndefined();
    expect(calls).toEqual([]);
    await expect(pending.settle("dev-a", false)).resolves.toBeUndefined();
    expect(calls).toEqual(["dev-a"]);
  });
});
