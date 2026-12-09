import { describe, expect, it } from "vitest";
import type { BoxKind } from "./box.ts";
import {
  type ActiveBox,
  isUsageBlocked,
  pickTasksToStart,
  type SchedulableTask,
  TRIGGER_KINDS,
  TRIGGER_PRIORITY,
  type UsageGate,
} from "./scheduler.ts";

const NOW = new Date("2026-11-28T09:00:00.000Z");

let counter = 0;
function task(
  groupId: string,
  over: Partial<SchedulableTask> & { kind?: BoxKind } = {},
): SchedulableTask {
  counter++;
  const { kind, ...rest } = over;
  return {
    id: `t_${String(counter).padStart(26, "0")}`,
    groupId,
    boxKind: kind ?? "vm",
    priority: TRIGGER_PRIORITY.cron,
    createdAt: new Date(NOW.getTime() - 60_000 + counter).toISOString(),
    ...rest,
  };
}

function running(groupId: string, boxKind: BoxKind = "vm"): ActiveBox {
  return { groupId, boxKind };
}

function pick(
  queued: SchedulableTask[],
  active: ActiveBox[] = [],
  opts: { max?: number; usage?: UsageGate | null; now?: Date } = {},
): string[] {
  return pickTasksToStart({
    queued,
    active,
    maxConcurrentBoxes: opts.max ?? 3,
    usage: opts.usage ?? null,
    now: opts.now ?? NOW,
  }).map((t) => t.id);
}

describe("5.5.1：トリガーの種類ごとの優先度（小さいほど先）", () => {
  it("表のとおり", () => {
    expect(TRIGGER_PRIORITY).toEqual({
      manual: 0,
      // 5.17・D-92：会話のターンは、オーナーが待っているので手動と同じ
      chat: 0,
      ceo: 1,
      review: 1,
      ticket: 2,
      on_hold_resolved: 2,
      github: 3,
      cron: 4,
      // 5.1.9・D-308：作業ツリーの合わせ直し
      merge: 2,
    });
    expect([...TRIGGER_KINDS].sort()).toEqual(Object.keys(TRIGGER_PRIORITY).sort());
  });
});

describe("5.5.4：順番待ちから、いま始めるタスクを選ぶ", () => {
  it("5.1.3 の受け入れ条件：同じ部署のタスクが2つ同時に来たら、2つ目は1つ目が終わってから始まる", () => {
    const a = task("dev");
    const b = task("dev");
    expect(pick([a, b])).toEqual([a.id]);
    // 1つ目が動いているあいだは、2つ目を始めない
    expect(pick([b], [running("dev")])).toEqual([]);
    // 1つ目が終わったら始まる
    expect(pick([b], [])).toEqual([b.id]);
  });

  it("5.1.5 の受け入れ条件：4つの部署に同時にタスクが来たら3つが動き、1つは最初に終わった箱のあとに始まる", () => {
    const tasks = [task("dev"), task("sales"), task("marketing"), task("executives")];
    const first = pick(tasks);
    expect(first).toEqual(tasks.slice(0, 3).map((t) => t.id));

    const waiting = tasks[3] as SchedulableTask;
    // 3つが動いているあいだは始まらない
    expect(pick([waiting], [running("dev"), running("sales"), running("marketing")])).toEqual([]);
    // 1つ（sales）が終わったら始まる
    expect(pick([waiting], [running("dev"), running("marketing")])).toEqual([waiting.id]);
  });

  it("5.1.5 の1：none（CEO）の箱は上限に数えない", () => {
    const ceo = task("ceo", { kind: "none" });
    const active = [running("dev"), running("sales"), running("marketing")];
    expect(pick([ceo], active)).toEqual([ceo.id]);

    // 動いている CEO も数えない
    const dev = task("design");
    expect(pick([dev], [running("ceo", "none"), running("sales"), running("marketing")])).toEqual([
      dev.id,
    ]);
  });

  it("none（CEO）でも、同じ部署で同時に動くのは1つだけ", () => {
    const a = task("ceo", { kind: "none" });
    expect(pick([a], [running("ceo", "none")])).toEqual([]);
    const b = task("ceo", { kind: "none" });
    expect(pick([a, b])).toEqual([a.id]);
  });

  it("5.5.4 の1：優先度の小さい順（あとから来た manual が、先に来た cron より先）", () => {
    const cron = task("dev", { priority: TRIGGER_PRIORITY.cron });
    const manual = task("dev", { priority: TRIGGER_PRIORITY.manual });
    expect(pick([cron, manual])).toEqual([manual.id]);
  });

  it("5.5.4 の1：同じ優先度なら作られた順", () => {
    const later = task("dev", { createdAt: "2026-11-28T08:00:00.002Z" });
    const earlier = task("dev", { createdAt: "2026-11-28T08:00:00.001Z" });
    expect(pick([later, earlier])).toEqual([earlier.id]);
  });

  it("作られた時刻まで同じなら、ID の順（同じミリ秒でも作った順に並ぶ）", () => {
    const at = "2026-11-28T08:00:00.000Z";
    const b = task("dev", { id: "t_01JD6V8X3S0Q5W7KQ9M2T4R6YC", createdAt: at });
    const a = task("dev", { id: "t_01JD6V8X3S0Q5W7KQ9M2T4R6YB", createdAt: at });
    expect(pick([b, a])).toEqual([a.id]);
  });

  it("5.5.4 の2・3：先頭が始められなければ飛ばして次を見る（後ろのタスクが先に始まる）", () => {
    const devHigh = task("dev", { priority: TRIGGER_PRIORITY.manual });
    const devLow = task("dev");
    const sales = task("sales");
    expect(pick([devHigh, devLow, sales], [running("dev")])).toEqual([sales.id]);
  });

  it("5.5.4 の2：起動中の箱が上限に達していたら、vm の箱は始めない", () => {
    const t = task("design");
    expect(pick([t], [running("dev"), running("sales"), running("marketing")])).toEqual([]);
    expect(pick([t], [running("dev")], { max: 1 })).toEqual([]);
  });

  it("1回で選ぶものにも上限と部署の決まりを当てはめる", () => {
    const tasks = [task("dev"), task("dev"), task("sales"), task("marketing"), task("design")];
    expect(pick(tasks, [], { max: 2 })).toEqual([tasks[0]?.id, tasks[2]?.id]);
  });

  it("渡した順番待ちを書き換えない", () => {
    const queued = [task("dev"), task("dev", { priority: 0 })];
    const copy = [...queued];
    pick(queued);
    expect(queued).toEqual(copy);
  });

  it("上限が 1 以上の整数でなければ例外（設定の検証をすり抜けた値で動かない）", () => {
    for (const max of [0, -1, 1.5, Number.NaN]) {
      expect(() => pick([task("dev")], [], { max })).toThrow(RangeError);
    }
  });

  describe("5.5.4 の4：利用枠で止まっているあいだは、どのタスクも始めない", () => {
    const rejected = (resetsAt: string | null): UsageGate => ({ status: "rejected", resetsAt });

    it("再開予定時刻の前は始めない（CEO も同じアカウントなので始めない）", () => {
      const usage = rejected("2026-11-28T10:00:00.000Z");
      expect(pick([task("dev"), task("ceo", { kind: "none" })], [], { usage })).toEqual([]);
    });

    it("5.4.6 の2：再開予定時刻 + 60秒までは始めない", () => {
      const usage = rejected("2026-11-28T08:59:30.000Z");
      expect(pick([task("dev")], [], { usage })).toEqual([]);
      expect(isUsageBlocked(usage, new Date("2026-11-28T09:00:29.999Z"))).toBe(true);
      expect(isUsageBlocked(usage, new Date("2026-11-28T09:00:30.000Z"))).toBe(false);
    });

    it("再開予定時刻 + 60秒を過ぎたら始める", () => {
      const t = task("dev");
      const usage = rejected("2026-11-28T08:58:00.000Z");
      expect(pick([t], [], { usage })).toEqual([t.id]);
    });

    it.each([
      ["再開予定時刻が分からない", null],
      ["再開予定時刻が読めない", "そのうち"],
    ])("%sときは始めない（拒否側に倒す）", (_label, resetsAt) => {
      expect(pick([task("dev")], [], { usage: rejected(resetsAt) })).toEqual([]);
    });

    it.each(["allowed", "allowed_warning"] as const)("状態が %s なら止めない", (status) => {
      const t = task("dev");
      expect(pick([t], [], { usage: { status, resetsAt: null } })).toEqual([t.id]);
    });

    it("D-263 の2：止まっているあいだも、頭が接続先のモデルの社員のタスク（usesClaude: false）は始める", () => {
      const usage = rejected(null);
      const claude = task("dev");
      const local = task("dev", { usesClaude: false });
      const other = task("local", { usesClaude: false });
      // 先に並んだ Claude のタスクは待ち、同じ部署の接続先のタスクの邪魔をしない
      expect(pick([claude, local, other], [], { usage })).toEqual([local.id, other.id]);
      // 部署の箱が動いていれば、接続先のタスクも待つ（5.1.3）・上限も同じ（5.1.5）
      expect(pick([local], [running("dev")], { usage })).toEqual([]);
      expect(pick([local, other], [], { usage, max: 1 })).toEqual([local.id]);
    });

    it("D-263 の2 の拒否側：usesClaude を書いていない・true のタスクは、止まっているあいだは始めない", () => {
      const usage = rejected("2026-11-28T10:00:00.000Z");
      expect(pick([task("dev"), task("dev2", { usesClaude: true })], [], { usage })).toEqual([]);
    });
  });
});

describe("D-290〜D-293：同じ部署・同じ社員で同時に動かす", () => {
  /** 社員とスレッドのあるタスク */
  function work(
    groupId: string,
    memberId: string,
    thread: string | null,
    over: Partial<SchedulableTask> & { kind?: BoxKind } = {},
  ): SchedulableTask {
    return task(groupId, { memberId, thread, ...over });
  }
  function busy(
    groupId: string,
    memberId: string,
    thread: string | null,
    slot = 1,
    boxKind: BoxKind = "vm",
  ): ActiveBox {
    return { groupId, memberId, thread, slot, boxKind };
  }
  function pickWith(
    queued: SchedulableTask[],
    active: ActiveBox[],
    opts: {
      max?: number;
      runs?: Record<string, number>;
      sessions?: Record<string, number>;
      held?: string[];
    } = {},
  ) {
    return pickTasksToStart({
      queued,
      active,
      maxConcurrentBoxes: opts.max ?? 3,
      groupMaxRuns: (g) => opts.runs?.[g] ?? 1,
      memberMaxSessions: (m) => opts.sessions?.[m] ?? 1,
      heldGroups: new Set(opts.held ?? []),
      now: NOW,
    }).map((t) => ({ id: t.id, slot: t.slot }));
  }

  it("5.1.3 の受け入れ条件：max_runs: 2 の部署に3つ来たら2つが動き、3つ目は待つ", () => {
    const a = work("dev", "dev-a", "x");
    const b = work("dev", "dev-b", "y");
    const c = work("dev", "dev-c", "z");
    expect(pickWith([a, b, c], [], { runs: { dev: 2 } }).map((p) => p.id)).toEqual([a.id, b.id]);
    // 1つ動いていれば、あと1つだけ
    expect(pickWith([b, c], [busy("dev", "dev-a", "x")], { runs: { dev: 2 } })).toEqual([
      { id: b.id, slot: 1 },
    ]);
  });

  it("D-290 の5：既定（max_runs も max_sessions も1）なら、今までどおり部署で1件ずつ", () => {
    const a = work("dev", "dev-a", "x");
    const b = work("dev", "dev-b", "y");
    expect(pickWith([a, b], [])).toEqual([{ id: a.id, slot: 1 }]);
    expect(pickWith([b], [busy("dev", "dev-a", "x")])).toEqual([]);
  });

  it("拒否側：max_sessions を超える同じ社員の実行は待つ（部署の max_runs に空きがあっても）", () => {
    const a = work("dev", "dev-a", "x");
    const b = work("dev", "dev-a", "y");
    expect(pickWith([a, b], [], { runs: { dev: 4 } }).map((p) => p.id)).toEqual([a.id]);
    expect(pickWith([b], [busy("dev", "dev-a", "x")], { runs: { dev: 4 } })).toEqual([]);
  });

  it("D-292 の2：max_sessions: 2 なら同じ社員の別のスレッドが別の枠で同時に動く（新しいスレッドは空いているいちばん小さい枠）", () => {
    const a = work("dev", "dev-a", "x");
    const b = work("dev", "dev-a", "y");
    const opts = { runs: { dev: 2 }, sessions: { "dev-a": 2 } };
    expect(pickWith([a, b], [], opts)).toEqual([
      { id: a.id, slot: 1 },
      { id: b.id, slot: 2 },
    ]);
    // 枠1が動いていれば、新しいスレッドは枠2
    expect(pickWith([b], [busy("dev", "dev-a", "x", 1)], opts)).toEqual([{ id: b.id, slot: 2 }]);
    // 枠2が動いていれば、新しいスレッドは枠1
    expect(pickWith([b], [busy("dev", "dev-a", "x", 2)], opts)).toEqual([{ id: b.id, slot: 1 }]);
  });

  it("5.4.5 の6 の拒否側：同じ（社員, スレッド）は、上限に空きがあっても同時に動かさない", () => {
    const opts = { runs: { dev: 4 }, sessions: { "dev-a": 4, "dev-b": 4 } };
    const a = work("dev", "dev-a", "issue-42");
    const b = work("dev", "dev-a", "issue-42");
    expect(pickWith([a, b], [], opts).map((p) => p.id)).toEqual([a.id]);
    expect(pickWith([b], [busy("dev", "dev-a", "issue-42", 1)], opts)).toEqual([]);
    // ほかの社員の同じ名前のスレッドは別のもの
    const c = work("dev", "dev-b", "issue-42");
    expect(pickWith([c], [busy("dev", "dev-a", "issue-42", 1)], opts)).toEqual([
      { id: c.id, slot: 1 },
    ]);
  });

  it("D-292 の2 の拒否側：続きのセッションの枠をほかのスレッドの実行が使っていれば待つ（ほかの枠で始めない）", () => {
    const opts = { runs: { dev: 4 }, sessions: { "dev-a": 4 } };
    const cont = work("dev", "dev-a", "issue-7", { slot: 2 });
    expect(pickWith([cont], [busy("dev", "dev-a", "other", 2)], opts)).toEqual([]);
    expect(pickWith([cont], [busy("dev", "dev-a", "other", 1)], opts)).toEqual([
      { id: cont.id, slot: 2 },
    ]);
    // 同じ回で選んだタスクが使う枠も同じ（枠1は fresh が使うので、cont1 は待つ）
    const fresh = work("dev", "dev-a", "new", { slot: null });
    const cont1 = work("dev", "dev-a", "old", { slot: 1 });
    expect(pickWith([fresh, cont1], [], opts)).toEqual([{ id: fresh.id, slot: 1 }]);
  });

  it("D-292 の4：max_sessions を下げても、上限より大きい枠のセッションは続きから動ける（数は同時に動く数だけ）", () => {
    const cont = work("dev", "dev-a", "issue-7", { slot: 3 });
    const opts = { runs: { dev: 2 }, sessions: { "dev-a": 1 } };
    expect(pickWith([cont], [], opts)).toEqual([{ id: cont.id, slot: 3 }]);
    // 同時に動く数は1なので、ほかに動いていれば待つ
    expect(pickWith([cont], [busy("dev", "dev-a", "x", 1)], opts)).toEqual([]);
  });

  it("5.1.5 の受け入れ条件：max_runs: 4 の1つの部署に4つ来ても、動くのは max_concurrent_boxes の3つまで", () => {
    const tasks = ["a", "b", "c", "d"].map((m) => work("dev", `dev-${m}`, m));
    expect(pickWith(tasks, [], { runs: { dev: 4 }, max: 3 })).toHaveLength(3);
    const other = [busy("sales", "s", "t")];
    expect(pickWith(tasks, other, { runs: { dev: 4 }, max: 3 })).toHaveLength(2);
  });

  it("D-293 の4：届ける・終える仕事が残っている部署では、新しい実行を始めない（ほかの部署は始める）", () => {
    const a = work("dev", "dev-a", "x");
    const b = work("sales", "sales-a", "y");
    expect(pickWith([a, b], [], { held: ["dev"] }).map((p) => p.id)).toEqual([b.id]);
  });

  it("D-290 の4：CEO（none）は部署 ceo の max_runs 1 で1つずつ（箱の上限には数えない）", () => {
    const a = work("ceo", "ceo", "chat-1", { boxKind: "none" });
    const b = work("ceo", "ceo", "chat-2", { boxKind: "none" });
    expect(pickWith([a, b], [], { max: 1 }).map((p) => p.id)).toEqual([a.id]);
    const active = [busy("dev", "x", "y"), busy("ceo", "ceo", "chat-1", 1, "none")];
    expect(pickWith([b], active)).toEqual([]);
  });
});
