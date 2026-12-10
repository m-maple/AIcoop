import { describe, expect, test } from "vitest";
import { memoryStorage } from "../testing/fake-api.ts";
import {
  autoOrgProposal,
  grantView,
  HOUR,
  holdView,
  id,
  iso,
  MAIL_HOLD,
  MANAGER_GRANT,
  MANAGER_HOLD,
  MERGE_HOLD,
  MIN,
  NOW,
  orgProposal,
  PUSH_GRANT,
  task,
} from "../testing/fixtures.ts";
import { type BoardInput, classifyBoard, createSeenStore, LANE_IDS } from "./board.ts";

const DAY = 24 * HOUR;

function input(overrides: Partial<BoardInput> = {}): BoardInput {
  return {
    holds: [],
    grants: [],
    tasks: [],
    warnings: 0,
    setupReady: true,
    seen: new Set(),
    now: NOW,
    ...overrides,
  };
}

function ids(lane: readonly { readonly key: string }[]): string[] {
  return lane.map((i) => i.key);
}

describe("5.8 の7 ホームの分類", () => {
  test("あなたの判断待ちは、オーナーの承認を待つ保留と申請だけ。期限が近い順、申請は保留のあと", () => {
    const b = classifyBoard(
      input({
        holds: [holdView(MAIL_HOLD), holdView(MERGE_HOLD), MANAGER_HOLD],
        grants: [PUSH_GRANT, MANAGER_GRANT],
      }),
    );
    expect(ids(b.decide)).toEqual([MERGE_HOLD.id, MAIL_HOLD.id, PUSH_GRANT.id]);
    // 部長のレビュー待ちは、オーナーの手が要らない
    expect(ids(b.waiting)).toEqual(expect.arrayContaining([MANAGER_HOLD.id, MANAGER_GRANT.id]));
    expect(ids(b.act)).toEqual([]);
  });

  test("5.11 の7・D-119：承認を待つ組織の提案も判断待ち。保留・申請のあとに期限が近い順。決まったもの・期限を過ぎたものは入れない", () => {
    const soon = orgProposal({ id: id("o", 2), expires_at: iso(NOW + HOUR) });
    const later = orgProposal({ id: id("o", 3), expires_at: iso(NOW + 10 * HOUR) });
    const b = classifyBoard(
      input({
        holds: [holdView(MAIL_HOLD)],
        orgProposals: [
          later,
          soon,
          orgProposal({ id: id("o", 4), status: "applied" }),
          orgProposal({ id: id("o", 5), expires_at: iso(NOW - MIN) }),
        ],
      }),
    );
    expect(ids(b.decide)).toEqual([MAIL_HOLD.id, soon.id, later.id]);
    expect(b.decide[1]?.kind).toBe("org_proposal");
    expect(b.attention).toBe(3);
    expect(b.decideCount).toBe(3);
  });

  test("D-240 の2：承認なしで効いた案・元に戻した案は、判断待ちにも件数にも入れない", () => {
    const b = classifyBoard(
      input({
        orgProposals: [
          autoOrgProposal(),
          autoOrgProposal({ id: id("o", 6), status: "reverted", reverted_by: "owner:local" }),
        ],
      }),
    );
    expect(b.decide).toEqual([]);
    expect(b.decideCount).toBe(0);
    expect(b.attention).toBe(0);
  });

  test("D-119：判断待ちと対応待ちの件数を分けて持つ", () => {
    const b = classifyBoard(input({ holds: [holdView(MAIL_HOLD)], setupReady: false }));
    expect(b.decideCount).toBe(1);
    expect(b.actCount).toBe(1);
    expect(b.attention).toBe(2);
  });

  test("決まった保留・申請（承認済み・却下など）は、どこにも入れない", () => {
    const b = classifyBoard(
      input({
        holds: [{ ...holdView(MAIL_HOLD), status: "approved" }],
        grants: [grantView({ status: "active" })],
      }),
    );
    for (const lane of LANE_IDS) expect(b[lane]).toEqual([]);
  });

  test("タスクの状態ごとの行き先：作業中・待っているだけ・対応待ち・最近終わったもの", () => {
    const t = (n: number, over: Parameters<typeof task>[0]) => task({ id: id("t", n), ...over });
    const b = classifyBoard(
      input({
        tasks: [
          t(1, { status: "running", ended_at: null }),
          t(2, { status: "starting", ended_at: null }),
          t(3, { status: "queued", started_at: null, ended_at: null }),
          t(4, { status: "waiting_limit", ended_at: null, retry_at: iso(NOW + HOUR) }),
          t(5, { status: "blocked_host_tool", ended_at: null }),
          t(6, { status: "failed", error: "箱が起動しませんでした" }),
          t(7, { status: "timeout" }),
          t(8, { status: "done_without_report" }),
          t(9, { status: "done" }),
          t(10, { status: "cancelled" }),
        ],
      }),
    );
    expect(ids(b.working).sort()).toEqual([id("t", 1), id("t", 2)].sort());
    expect(ids(b.waiting).sort()).toEqual([id("t", 3), id("t", 4)].sort());
    expect(ids(b.act).sort()).toEqual([id("t", 5), id("t", 6), id("t", 7), id("t", 8)].sort());
    expect(ids(b.done)).toEqual([id("t", 9)]);
    // 取り消したものは、オーナーが自分でしたことなので出さない
    expect(JSON.stringify(b)).not.toContain(id("t", 10));
  });

  test("失敗などは、終わってから7日を過ぎたら・確認したら、対応待ちから外す。完了は24時間で外す", () => {
    const b = classifyBoard(
      input({
        tasks: [
          task({ id: id("t", 1), status: "failed", ended_at: iso(NOW - 6 * DAY) }),
          task({ id: id("t", 2), status: "failed", ended_at: iso(NOW - 8 * DAY) }),
          task({ id: id("t", 3), status: "timeout", ended_at: iso(NOW - HOUR) }),
          task({ id: id("t", 4), status: "done", ended_at: iso(NOW - 23 * HOUR) }),
          task({ id: id("t", 5), status: "done", ended_at: iso(NOW - 25 * HOUR) }),
        ],
        seen: new Set([id("t", 3)]),
      }),
    );
    expect(ids(b.act)).toEqual([id("t", 1)]);
    expect(ids(b.done)).toEqual([id("t", 4)]);
  });

  test("終わった時刻が読めない失敗は、作った時刻で数える（読めなければ対応待ちに残す）", () => {
    const b = classifyBoard(
      input({
        tasks: [
          task({
            id: id("t", 1),
            status: "failed",
            ended_at: null,
            created_at: iso(NOW - 9 * DAY),
          }),
          task({ id: id("t", 2), status: "failed", ended_at: "壊れた時刻", created_at: "壊れた" }),
        ],
      }),
    );
    expect(ids(b.act)).toEqual([id("t", 2)]);
  });

  test("準備が済んでいない・設定の警告があれば、対応待ちの先頭に出す", () => {
    const b = classifyBoard(
      input({
        setupReady: false,
        warnings: 2,
        tasks: [task({ id: id("t", 1), status: "failed" })],
      }),
    );
    expect(ids(b.act)).toEqual(["setup", "warnings", id("t", 1)]);
    // 準備の確認が読めない（スマホなど）ときは、出さない
    expect(ids(classifyBoard(input({ setupReady: null })).act)).toEqual([]);
  });

  test("対応待ちのタスクは、新しく終わったものが先。作業中は始めた順、最近終わったものは新しい順", () => {
    const b = classifyBoard(
      input({
        tasks: [
          task({ id: id("t", 1), status: "failed", ended_at: iso(NOW - 3 * HOUR) }),
          task({ id: id("t", 2), status: "failed", ended_at: iso(NOW - 1 * HOUR) }),
          task({
            id: id("t", 3),
            status: "running",
            started_at: iso(NOW - 5 * MIN),
            ended_at: null,
          }),
          task({
            id: id("t", 4),
            status: "running",
            started_at: iso(NOW - 9 * MIN),
            ended_at: null,
          }),
          task({ id: id("t", 5), status: "done", ended_at: iso(NOW - 3 * HOUR) }),
          task({ id: id("t", 6), status: "done", ended_at: iso(NOW - 1 * HOUR) }),
        ],
      }),
    );
    expect(ids(b.act)).toEqual([id("t", 2), id("t", 1)]);
    expect(ids(b.working)).toEqual([id("t", 4), id("t", 3)]);
    expect(ids(b.done)).toEqual([id("t", 6), id("t", 5)]);
  });

  test("同じタスクが2回来ても、1回だけ出す", () => {
    const t = task({ id: id("t", 1), status: "running", ended_at: null });
    expect(ids(classifyBoard(input({ tasks: [t, t] })).working)).toEqual([id("t", 1)]);
  });

  test("オーナーの手が要る件数（判断待ち + 対応待ち）", () => {
    const b = classifyBoard(
      input({ holds: [holdView(MAIL_HOLD)], tasks: [task({ status: "failed" })], warnings: 1 }),
    );
    expect(b.attention).toBe(3);
  });
});

describe("5.8 の7「確認した」はこの端末にだけ覚える", () => {
  test("覚えたものを読み直せる。7日を過ぎたものは忘れる", () => {
    const storage = memoryStorage();
    let now = NOW;
    const store = createSeenStore(storage, () => now);
    store.add(id("t", 1));
    expect(
      createSeenStore(storage, () => now)
        .read()
        .has(id("t", 1)),
    ).toBe(true);
    now = NOW + 8 * DAY;
    expect(
      createSeenStore(storage, () => now)
        .read()
        .has(id("t", 1)),
    ).toBe(false);
  });

  test("壊れた中身・タスクの ID の形でないものは読まない（拒否側）", () => {
    const storage = memoryStorage();
    storage.setItem("aicoop.approver.seen", "{not json");
    expect(createSeenStore(storage, () => NOW).read().size).toBe(0);
    storage.setItem(
      "aicoop.approver.seen",
      JSON.stringify({ "../x": NOW, [id("h", 1)]: NOW, [id("t", 2)]: "x", [id("t", 3)]: NOW }),
    );
    expect([...createSeenStore(storage, () => NOW).read()]).toEqual([id("t", 3)]);
  });

  test("タスクの ID の形でないものは覚えない。覚えるのは500件まで（古いものから捨てる）", () => {
    const storage = memoryStorage();
    let now = NOW;
    const store = createSeenStore(storage, () => now);
    store.add("t_bad");
    expect(store.read().size).toBe(0);
    for (let n = 1; n <= 501; n++) {
      now = NOW + n;
      store.add(id("t", n));
    }
    const seen = store.read();
    expect(seen.size).toBe(500);
    expect(seen.has(id("t", 1))).toBe(false);
    expect(seen.has(id("t", 501))).toBe(true);
  });

  test("ストレージが使えなくても落ちず、開いているあいだは覚える", () => {
    const store = createSeenStore(null, () => NOW);
    store.add(id("t", 1));
    expect([...store.read()]).toEqual([id("t", 1)]);
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    } as unknown as Storage;
    const store2 = createSeenStore(broken, () => NOW);
    store2.add(id("t", 2));
    expect([...store2.read()]).toEqual([id("t", 2)]);
  });
});

describe("D-34：CEO に任せたタスク", () => {
  const failed = task({ id: id("t", 50), status: "failed", ended_at: iso(NOW - HOUR) });
  const ceoTask = (over: Parameters<typeof task>[0]) =>
    task({
      id: id("t", 51),
      member_id: "ceo",
      group_id: "ceo",
      trigger_kind: "manual",
      source_task_id: failed.id,
      ended_at: null,
      ...over,
    });

  test("CEO に任せた元のタスクは対応待ちから外れ、CEO のタスクが作業中・待っているだけに入る", () => {
    const queued = classifyBoard(input({ tasks: [failed, ceoTask({ status: "queued" })] }));
    expect(ids(queued.act)).toEqual([]);
    expect(ids(queued.waiting)).toEqual([id("t", 51)]);
    const running = classifyBoard(input({ tasks: [failed, ceoTask({ status: "running" })] }));
    expect(ids(running.working)).toEqual([id("t", 51)]);
  });

  test("CEO のタスクそのものが失敗したら、CEO のタスクが対応待ちに入る（元のタスクは外れたまま）", () => {
    const board = classifyBoard(
      input({ tasks: [failed, ceoTask({ status: "failed", ended_at: iso(NOW - MIN) })] }),
    );
    expect(ids(board.act)).toEqual([id("t", 51)]);
  });

  test("拒否：CEO の assign_task で作ったタスク（トリガー ceo）や、取り消した CEO のタスクでは外さない", () => {
    const assigned = task({
      id: id("t", 52),
      trigger_kind: "ceo",
      source_task_id: failed.id,
      status: "queued",
      ended_at: null,
    });
    expect(ids(classifyBoard(input({ tasks: [failed, assigned] })).act)).toEqual([failed.id]);
    const cancelled = ceoTask({ status: "cancelled" });
    expect(ids(classifyBoard(input({ tasks: [failed, cancelled] })).act)).toEqual([failed.id]);
  });
});

describe("D-335：作業ツリーの手当てをホームの対応待ちに出す", () => {
  const wt = (n: number, at: number) => ({
    id: `wt-${n}`,
    member_id: "dev-coder",
    thread_key: `thread-${n}`,
    branch: `aicoop/dev-coder/thread-${n}`,
    repos: [{ repo: "app", status: "main_dirty" as const, text: "重なります" }],
    task_id: null,
    at: iso(at),
  });

  test("対応待ちに、うまく終わらなかったタスクの前に古い順で入る。件数にも入る", () => {
    const failed = task({ id: id("t", 60), status: "failed", ended_at: iso(NOW - HOUR) });
    const b = classifyBoard(
      input({ tasks: [failed], worktrees: [wt(8, NOW - MIN), wt(7, NOW - 2 * HOUR)] }),
    );
    expect(ids(b.act)).toEqual(["wt-7", "wt-8", failed.id]);
    expect(b.act[0]?.kind).toBe("worktree");
    expect(b.actCount).toBe(3);
    expect(b.attention).toBe(3);
  });

  test("この端末で「確認した」ものは入れない", () => {
    const b = classifyBoard(input({ worktrees: [wt(7, NOW - HOUR)], seen: new Set(["wt-7"]) }));
    expect(ids(b.act)).toEqual([]);
  });

  test("「確認した」は作業ツリーの印も覚える。形の違う印は覚えない（拒否側）", () => {
    const storage = memoryStorage();
    const store = createSeenStore(storage, () => NOW);
    store.add("wt-12");
    store.add("wt-0");
    store.add("wt-12x");
    store.add("wt-../x");
    expect([...createSeenStore(storage, () => NOW).read()]).toEqual(["wt-12"]);
  });
});
