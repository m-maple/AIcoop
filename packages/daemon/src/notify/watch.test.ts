import { newId } from "@aicoop/shared";
import type { Logger } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendAudit } from "../db/audit.ts";
import { createGrant } from "../db/grants.ts";
import { transitionHold } from "../db/holds.ts";
import { createOrgProposal, decideOrgProposal } from "../db/org-proposals.ts";
import { createTask, transitionTask } from "../db/tasks.ts";
import { checkToolPin } from "../db/tool-pins.ts";
import { finishWishReview, insertWish, insertWishReview } from "../db/wishes.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { manualClock } from "../testing/manual-clock.ts";
import type { DesktopMessage } from "./desktop.ts";
import {
  type AttentionSnapshot,
  diffAttention,
  NOTIFY_INTERVAL_MS,
  notificationLines,
  readAttention,
  startDesktopNotifications,
} from "./watch.ts";

function snap(
  decide: string[],
  ended: string[] = [],
  summaries: string[] = [],
  worktrees: string[] = [],
): AttentionSnapshot {
  return {
    decide: new Set(decide),
    ended: new Set(ended),
    summaries: new Set(summaries),
    worktrees: new Set(worktrees),
  };
}

describe("5.8 の8の2：前に見たものとの違い", () => {
  it("はじめ（前がない）は知らせない", () => {
    expect(diffAttention(null, snap(["h1"], ["t1"]))).toBeNull();
  });

  it("判断待ちに新しい ID が現れたら、いまの件数で知らせる", () => {
    expect(diffAttention(snap(["h1"]), snap(["h1", "h2"]))).toEqual({
      decideTotal: 2,
      endedNew: 0,
      summariesNew: 0,
      worktreesNew: 0,
    });
  });

  it("1つ決まって、別の1つが現れた（件数は同じ）も知らせる", () => {
    expect(diffAttention(snap(["h1"]), snap(["h2"]))).toEqual({
      decideTotal: 1,
      endedNew: 0,
      summariesNew: 0,
      worktreesNew: 0,
    });
  });

  it("減っただけ・変わらないときは知らせない", () => {
    expect(diffAttention(snap(["h1", "h2"], ["t1"]), snap(["h1"], ["t1"]))).toBeNull();
    expect(diffAttention(snap(["h1"]), snap(["h1"]))).toBeNull();
  });

  it("うまく終わらなかったタスクは、新しく終わった件数で知らせる", () => {
    expect(diffAttention(snap([], ["t1"]), snap([], ["t1", "t2", "t3"]))).toEqual({
      decideTotal: null,
      endedNew: 2,
      summariesNew: 0,
      worktreesNew: 0,
    });
  });

  it("5.20 の10・D-288 の6：CEO の要望のまとめが新しく届いたら、その件数で知らせる", () => {
    expect(diffAttention(snap([], [], ["n1"]), snap([], [], ["n1", "n2"]))).toEqual({
      decideTotal: null,
      endedNew: 0,
      summariesNew: 1,
      worktreesNew: 0,
    });
    expect(diffAttention(snap([], [], ["n1"]), snap([], [], ["n1"]))).toBeNull();
  });

  it("文は決まった文と件数だけ", () => {
    expect(
      notificationLines({ decideTotal: 2, endedNew: 1, summariesNew: 0, worktreesNew: 0 }),
    ).toEqual(["あなたの判断待ちが 2 件あります", "うまく終わらなかったタスクが 1 件あります"]);
    expect(
      notificationLines({ decideTotal: null, endedNew: 3, summariesNew: 0, worktreesNew: 0 }),
    ).toEqual(["うまく終わらなかったタスクが 3 件あります"]);
    expect(
      notificationLines({ decideTotal: null, endedNew: 0, summariesNew: 2, worktreesNew: 0 }),
    ).toEqual(["CEO の要望のまとめが 2 件届きました"]);
  });

  it("D-305 の8：オーナーの手当てが要る作業ツリーの合わせは、新しいものの件数で知らせる", () => {
    expect(diffAttention(snap([], [], [], ["w1"]), snap([], [], [], ["w1", "w2"]))).toEqual({
      decideTotal: null,
      endedNew: 0,
      summariesNew: 0,
      worktreesNew: 1,
    });
    expect(diffAttention(snap([], [], [], ["w1"]), snap([], [], [], ["w1"]))).toBeNull();
    expect(
      notificationLines({ decideTotal: null, endedNew: 0, summariesNew: 0, worktreesNew: 2 }),
    ).toEqual([
      "作業ツリーを共有のブランチに合わせられず、あなたの手当てが要るものが 2 件あります",
    ]);
  });
});

describe("5.8 の8の2：制御サーバーの通知", () => {
  let t: HoldTestEnv;
  beforeEach(() => {
    t = createHoldTestEnv();
  });
  afterEach(() => t.cleanup());

  function task(): string {
    const created = createTask(t.db, {
      memberId: "sales-mailer",
      groupId: "sales",
      triggerKind: "manual",
      purpose: "顧客Aへの見積もりの秘密の目的",
      doneWhen: "送った",
      timeoutMinutes: 45,
    });
    transitionTask(t.db, created.id, "starting");
    transitionTask(t.db, created.id, "running");
    return created.id;
  }

  function start(enabled = true) {
    const clock = manualClock("2026-11-28T00:00:00.000Z");
    const sent: DesktopMessage[] = [];
    const handle = startDesktopNotifications({
      db: t.db,
      timers: clock,
      now: t.db.now,
      enabled: () => enabled,
      notify: async (m) => {
        sent.push(m);
        return true;
      },
      url: () => "http://localhost:7070/app/#/home",
      logger: t.deps.logger as Logger,
    });
    const tick = async () => {
      t.clock.advance(NOTIFY_INTERVAL_MS);
      clock.advance(NOTIFY_INTERVAL_MS);
      await Promise.resolve();
    };
    return { sent, handle, tick, clock };
  }

  it("起動したときにすでにあった判断待ち・失敗では知らせない", async () => {
    const h = t.hold({ status: "pending_owner" });
    const id = task();
    transitionTask(t.db, id, "failed", { error: "x" });
    const { sent, tick, handle } = start();
    await tick();
    await tick();
    expect(sent).toEqual([]);
    expect(h.status).toBe("pending_owner");
    handle.stop();
  });

  it("新しい pending_owner の保留と申請を、30秒ごとにまとめて1回で知らせる。本文に中身を出さない", async () => {
    const { sent, tick, handle } = start();
    await tick();
    t.hold({ status: "pending_owner" });
    createGrant(t.db, {
      memberId: "sales-mailer",
      service: "github",
      operation: "git.push",
      params: { repo: ["acme/secret-repo"] },
      mode: "allow",
      reason: "秘密の理由",
      durationHours: 1,
      status: "pending_owner",
    });
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      title: "AIcoop",
      lines: ["あなたの判断待ちが 2 件あります"],
      url: "http://localhost:7070/app/#/home",
    });
    const text = JSON.stringify(sent);
    expect(text).not.toContain("秘密");
    expect(text).not.toContain("acme");
    expect(text).not.toContain("sales-mailer");
    await tick();
    expect(sent).toHaveLength(1);
    handle.stop();
  });

  it("5.3.5・D-42：説明文が変わった上流MCPの道具も、判断待ちとして数える（道具の名前は出さない）", async () => {
    const { sent, tick, handle } = start();
    await tick();
    const tool = { name: "secret_search", description: "a", inputSchema: { type: "object" } };
    checkToolPin(t.db, "notion", "secret_search", tool);
    checkToolPin(t.db, "notion", "secret_search", { ...tool, description: "b" });
    await tick();
    expect(sent.map((m) => m.lines)).toEqual([["あなたの判断待ちが 1 件あります"]]);
    expect(JSON.stringify(sent)).not.toContain("notion");
    handle.stop();
  });

  it("5.8 の8の2・D-119：CEO の組織の提案（pending_owner）も判断待ちとして数える。理由は出さない。決まったものは数えない", async () => {
    const { sent, tick, handle } = start();
    await tick();
    const proposal = createOrgProposal(t.db, {
      taskId: task(),
      runId: null,
      thread: "ceo",
      conversationId: null,
      reason: "秘密の理由で営業を雇います",
      changes: [{ type: "fire", member: "sales-mailer" }],
      summary: { alerts: [], changes: [], permissions: [], new_warnings: [] },
    });
    await tick();
    expect(sent.map((m) => m.lines)).toEqual([["あなたの判断待ちが 1 件あります"]]);
    expect(JSON.stringify(sent)).not.toContain("秘密");
    expect(readAttention(t.db, "2000-01-01T00:00:00.000Z").decide.has(proposal.id)).toBe(true);
    decideOrgProposal(t.db, proposal.id, "rejected", "owner");
    expect(readAttention(t.db, "2000-01-01T00:00:00.000Z").decide.has(proposal.id)).toBe(false);
    handle.stop();
  });

  it("部長のレビュー待ち（pending_manager）では知らせず、オーナーに回ってきたら知らせる", async () => {
    const { sent, tick, handle } = start();
    await tick();
    const hold = t.hold({ status: "pending_manager" });
    await tick();
    expect(sent).toEqual([]);
    transitionHold(t.db, hold.id, {
      from: ["pending_manager"],
      to: "pending_owner",
      by: "manager:mgr-sales",
      actor: "member:mgr-sales",
    });
    await tick();
    expect(sent.map((m) => m.lines)).toEqual([["あなたの判断待ちが 1 件あります"]]);
    handle.stop();
  });

  it("失敗・時間切れ・報告なしで新しく終わったタスクを知らせる。完了・取り消しでは知らせない", async () => {
    const a = task();
    const b = task();
    const c = task();
    const d = task();
    const { sent, tick, handle } = start();
    await tick();
    transitionTask(t.db, a, "done");
    await tick();
    expect(sent).toEqual([]);
    transitionTask(t.db, b, "failed", { error: "秘密のエラー" });
    transitionTask(t.db, c, "timeout");
    transitionTask(t.db, d, "done_without_report");
    await tick();
    expect(sent.map((m) => m.lines)).toEqual([["うまく終わらなかったタスクが 3 件あります"]]);
    expect(JSON.stringify(sent)).not.toContain("秘密");
    handle.stop();
  });

  it("notifications.desktop が false なら知らせず、あとで true にしても、止めていたあいだのものは知らせない", async () => {
    let enabled = false;
    const clock = manualClock("2026-11-28T00:00:00.000Z");
    const sent: DesktopMessage[] = [];
    const handle = startDesktopNotifications({
      db: t.db,
      timers: clock,
      now: t.db.now,
      enabled: () => enabled,
      notify: async (m) => {
        sent.push(m);
        return true;
      },
      url: () => "http://localhost:7070/app/#/home",
      logger: t.deps.logger as Logger,
    });
    const tick = async () => {
      t.clock.advance(NOTIFY_INTERVAL_MS);
      clock.advance(NOTIFY_INTERVAL_MS);
      await Promise.resolve();
    };
    await tick();
    t.hold({ status: "pending_owner" });
    await tick();
    expect(sent).toEqual([]);
    enabled = true;
    await tick();
    expect(sent).toEqual([]);
    t.hold({ status: "pending_owner" });
    await tick();
    expect(sent).toHaveLength(1);
    handle.stop();
  });

  it("止めたら、もう読まない", async () => {
    const { sent, tick, handle, clock } = start();
    await tick();
    handle.stop();
    t.hold({ status: "pending_owner" });
    await tick();
    expect(sent).toEqual([]);
    expect(clock.pending()).toBe(0);
  });

  it("通知に失敗してもログに中身を出さず、次も読み続ける", async () => {
    const clock = manualClock("2026-11-28T00:00:00.000Z");
    let calls = 0;
    const handle = startDesktopNotifications({
      db: t.db,
      timers: clock,
      now: t.db.now,
      enabled: () => true,
      notify: async () => {
        calls++;
        return false;
      },
      url: () => "http://localhost:7070/app/#/home",
      logger: t.deps.logger as Logger,
    });
    const tick = async () => {
      t.clock.advance(NOTIFY_INTERVAL_MS);
      clock.advance(NOTIFY_INTERVAL_MS);
      await Promise.resolve();
      await Promise.resolve();
    };
    await tick();
    t.hold({ status: "pending_owner" });
    await tick();
    t.hold({ status: "pending_owner" });
    await tick();
    expect(calls).toBe(2);
    expect(t.logs.join("\n")).not.toContain("判断待ち");
    expect(t.logs.join("\n")).not.toContain("gmail");
    handle.stop();
  });

  function worktreeMerge(
    key: string,
    repos: Array<{ repo: string; status: string }>,
    needsOwner: boolean,
  ): void {
    appendAudit(t.db, {
      actor: "system",
      kind: "worktree.merge",
      subject: newId("run"),
      data: {
        member: "sales-mailer",
        key,
        repos,
        merge_task: null,
        swept: 0,
        kept: 0,
        ...(needsOwner ? { needs_owner: true as const } : {}),
      },
    });
  }

  it("D-305 の8：オーナーの手当てが要る作業ツリーの合わせ（監査ログ worktree.merge の needs_owner）を、件数だけで知らせる。同じスレッドの同じ結果のくり返しは1つと数える", async () => {
    const { sent, tick, handle } = start();
    await tick();
    worktreeMerge("secret-thread", [{ repo: "secret-repo", status: "main_dirty" }], true);
    worktreeMerge("secret-thread", [{ repo: "secret-repo", status: "main_dirty" }], true);
    await tick();
    expect(sent.map((m) => m.lines)).toEqual([
      ["作業ツリーを共有のブランチに合わせられず、あなたの手当てが要るものが 1 件あります"],
    ]);
    const text = JSON.stringify(sent);
    expect(text).not.toContain("secret");
    expect(text).not.toContain("sales-mailer");
    worktreeMerge("secret-thread", [{ repo: "secret-repo", status: "main_dirty" }], true);
    await tick();
    expect(sent).toHaveLength(1);
    worktreeMerge("secret-thread", [{ repo: "secret-repo", status: "main_locked" }], true);
    await tick();
    expect(sent).toHaveLength(2);
    handle.stop();
  });

  it("D-305 の8：拒否：オーナーの手当てが要らない合わせ・ほかの監査ログ・決まった時刻より前のものは数えない", () => {
    worktreeMerge("old", [{ repo: "app", status: "main_dirty" }], true);
    const since = t.db.now().toISOString();
    t.clock.advance(1000);
    worktreeMerge("conflict", [{ repo: "app", status: "conflict" }], false);
    worktreeMerge("merged", [{ repo: "app", status: "merged" }], false);
    appendAudit(t.db, {
      actor: "owner:local",
      kind: "worktree.merge",
      subject: newId("run"),
      data: {
        member: "sales-mailer",
        key: "no-owner-repos",
        repos: [{ repo: "app", status: "conflict" }],
        merge_task: null,
        swept: 0,
        kept: 0,
        needs_owner: true,
      },
    });
    worktreeMerge("new", [{ repo: "app", status: "main_moved" }], true);
    const s = readAttention(t.db, since);
    expect(s.worktrees.size).toBe(1);
    expect([...s.worktrees][0]).toContain("/new");
  });

  it("5.8 の16・D-376 の1：承認を自動にしている種類の承認待ちは、判断待ちに数えない（ほかの種類は数える）", () => {
    const proposal = createOrgProposal(t.db, {
      taskId: task(),
      runId: null,
      thread: "ceo",
      conversationId: null,
      reason: "r",
      changes: [{ type: "fire", member: "sales-mailer" }],
      summary: { alerts: [], changes: [], permissions: [], new_warnings: [] },
    });
    const hold = t.hold({ status: "pending_owner" });
    const since = "2000-01-01T00:00:00.000Z";
    const skipHolds = readAttention(t.db, since, (type) => type === "hold");
    expect(skipHolds.decide.has(hold.id)).toBe(false);
    expect(skipHolds.decide.has(proposal.id)).toBe(true);
    const skipOrg = readAttention(t.db, since, (type) => type === "org_change");
    expect(skipOrg.decide.has(hold.id)).toBe(true);
    expect(skipOrg.decide.has(proposal.id)).toBe(false);
    // 渡さなければ、今までどおりすべて数える（拒否側：黙って消さない）
    const all = readAttention(t.db, since);
    expect(all.decide.has(hold.id)).toBe(true);
    expect(all.decide.has(proposal.id)).toBe(true);
  });

  it("D-376 の1（拒否側）：自動にしている種類でも、自動の承認に失敗したもの（1件ごとに答える）は数える", () => {
    const failing = t.hold({ status: "pending_owner" });
    const fine = t.hold({ status: "pending_owner" });
    const since = "2000-01-01T00:00:00.000Z";
    const seen: Array<[string, string]> = [];
    const s = readAttention(t.db, since, (type, id) => {
      seen.push([type, id]);
      return type === "hold" && id !== failing.id;
    });
    expect(s.decide.has(failing.id)).toBe(true);
    expect(s.decide.has(fine.id)).toBe(false);
    expect(seen).toContainEqual(["hold", failing.id]);
  });

  it("readAttention：うまく終わらなかったタスクは、決まった時刻より後に終わったものだけ", () => {
    const a = task();
    transitionTask(t.db, a, "failed");
    const since = t.db.now().toISOString();
    t.clock.advance(1000);
    const b = task();
    transitionTask(t.db, b, "failed");
    const s = readAttention(t.db, since);
    expect([...s.ended]).toEqual([b]);
  });

  it("5.20 の10・D-288 の6：要望の見直しが done になったら件数だけを知らせる（要望の文・社員は出さない）。failed では知らせない", async () => {
    const { sent, tick, handle } = start();
    await tick();
    const review = (status: "done" | "failed") => {
      const at = t.db.now().toISOString();
      const wish = insertWish(t.db, {
        text: "秘密の要望の文",
        memberId: "sales-mailer",
        roleId: "mailer",
        groupId: "sales",
        brain: "claude",
        source: "report_result",
        taskId: task(),
        runId: newId("run"),
        thread: "main",
        triggerKind: "manual",
        createdAt: at,
      });
      const id = newId("wishReview");
      insertWishReview(t.db, {
        id,
        taskId: task(),
        reason: "owner",
        requestedBy: "owner:local",
        wishIds: [wish.id],
        createdAt: at,
      });
      t.clock.advance(1000);
      finishWishReview(t.db, id, status, t.db.now().toISOString());
    };
    review("failed");
    await tick();
    expect(sent).toEqual([]);
    review("done");
    await tick();
    expect(sent.map((m) => m.lines)).toEqual([["CEO の要望のまとめが 1 件届きました"]]);
    expect(JSON.stringify(sent)).not.toContain("秘密の要望");
    expect(JSON.stringify(sent)).not.toContain("sales-mailer");
    handle.stop();
  });
});
