import type { ConversationDirectoryResponse, DirectoryMemberView } from "@aicoop/shared/api";
import { describe, expect, test } from "vitest";
import { conversation, DIRECTORY, task } from "../testing/fixtures.ts";
import { type OverviewInput, overviewOf } from "./overview.ts";
import {
  type CardLayout,
  fitText,
  fitView,
  LAYOUT,
  layoutOverview,
  MAX_ZOOM,
  MIN_ZOOM,
  type Rect,
  textWidth,
  zoomAt,
} from "./overview-layout.ts";

function input(over: Partial<OverviewInput> = {}): OverviewInput {
  return {
    directory: DIRECTORY,
    queue: null,
    activeTasks: [],
    unsuccessful: [],
    holds: [],
    grants: [],
    tickets: [],
    conversations: [],
    ...over,
  };
}

function base(id: string): DirectoryMemberView {
  const m = DIRECTORY.members.find((x) => x.member_id === id);
  if (m === undefined) throw new Error(id);
  return m;
}

/** 部署を n 個（それぞれ社員1人）足した相手の一覧 */
function withGroups(n: number, membersInFirst = 1): ConversationDirectoryResponse {
  const groups = Array.from({ length: n }, (_, i) => ({
    id: `g${i}`,
    name: `部署${i}`,
    box: "srt" as const,
    intake_member: null,
    room: true,
  }));
  const members = groups.flatMap((g, i) =>
    Array.from({ length: i === 0 ? membersInFirst : 1 }, (_, j) => ({
      ...base("dev-implementer"),
      member_id: `${g.id}-m${j}`,
      name: `社員${i}-${j}`,
      group_id: g.id,
    })),
  );
  return {
    groups: [...DIRECTORY.groups.filter((g) => g.id === "ceo" || g.id === "executives"), ...groups],
    members: [...DIRECTORY.members.filter((m) => m.ceo || m.manages !== null), ...members],
    ceo_member_id: "ceo",
  };
}

function card(cards: readonly CardLayout[], key: string): CardLayout {
  const c = cards.find((x) => x.key === key);
  if (c === undefined) throw new Error(key);
  return c;
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

describe("5.8 の14の5・D-324：全体図の並べ方", () => {
  test("あなた → 社長室・役員室 → 部署の段に並べ、札は重ならない。あなたと社長室は同じ縦の線の上", () => {
    const l = layoutOverview(overviewOf(input()));
    const owner = card(l.cards, "owner");
    const ceo = card(l.cards, "ceo");
    const exec = card(l.cards, "executives");
    const dev = card(l.cards, "group:dev");
    const sales = card(l.cards, "group:sales");
    expect(owner.rect.y).toBeLessThan(ceo.rect.y);
    expect(ceo.rect.y).toBe(exec.rect.y);
    expect(ceo.rect.y + ceo.rect.h).toBeLessThan(dev.rect.y);
    expect(dev.rect.y).toBe(sales.rect.y);
    expect(owner.rect.x).toBe(ceo.rect.x);
    expect(exec.rect.x).toBeGreaterThan(ceo.rect.x + ceo.rect.w);
    for (const a of l.cards) {
      for (const b of l.cards) {
        if (a !== b) expect(overlaps(a.rect, b.rect)).toBe(false);
      }
      // 図の大きさの中に収まる
      expect(a.rect.x + a.rect.w).toBeLessThanOrEqual(l.width);
      expect(a.rect.y + a.rect.h).toBeLessThanOrEqual(l.height);
    }
    // 札の行：社員の名前・役職・状態
    const row = dev.rows[0];
    expect(row?.kind === "member" && [row.name, row.role, row.state]).toEqual([
      "実装AI",
      "実装",
      "待機中",
    ]);
    // 組織の線：あなた → CEO・CEO → 役員室・部署（2つ）への線
    expect(l.orgLines.length).toBeGreaterThanOrEqual(3);
  });

  test("部署の札は1段に4つまで、多ければ段の数に合わせてならす（D-324 の3）", () => {
    const rowsOf = (n: number) => {
      const l = layoutOverview(overviewOf(input({ directory: withGroups(n) })));
      const ys = new Map<number, number>();
      for (const c of l.cards.filter((x) => x.kind === "group")) {
        ys.set(c.rect.y, (ys.get(c.rect.y) ?? 0) + 1);
      }
      return [...ys.entries()].sort((a, b) => a[0] - b[0]).map(([, count]) => count);
    };
    expect(rowsOf(4)).toEqual([4]);
    expect(rowsOf(5)).toEqual([3, 2]);
    expect(rowsOf(9)).toEqual([3, 3, 3]);
    expect(rowsOf(10)).toEqual([4, 4, 2]);
  });

  test("13人以上の部署は12人と「ほか n 人」の行にし、出ていない社員の線はその行につなぐ（D-324 の4）", () => {
    const dir = withGroups(1, 14);
    const hidden = "g0-m13";
    const model = overviewOf(
      input({
        directory: dir,
        activeTasks: [
          task({ member_id: hidden, group_id: "g0", trigger_kind: "manual", status: "queued" }),
        ],
      }),
    );
    const l = layoutOverview(model);
    const g = card(l.cards, "group:g0");
    expect(g.rows.filter((r) => r.kind === "member")).toHaveLength(12);
    const more = g.rows.at(-1);
    expect(more?.kind).toBe("more");
    expect(more?.kind === "more" && more.text).toBe("ほか 2 人");
    const edge = l.edges.find((e) => e.flow.to === `member:${hidden}`);
    expect(edge).toBeDefined();
    if (more !== undefined && edge !== undefined) {
      expect(edge.end.y).toBeGreaterThan(more.rect.y);
      expect(edge.end.y).toBeLessThan(more.rect.y + more.rect.h);
    }
  });

  test("線は、相手が右にあれば右の端から左の端へ。同じ札の中なら右の外を回る（D-324 の2）", () => {
    const model = overviewOf(
      input({
        tickets: [
          {
            id: "k_01JQ0000000000000000000001",
            from_group: "dev",
            from_member: "dev-implementer",
            from_task_id: "t_01JQ0000000000000000000011",
            from_thread: "x",
            to_group: "sales",
            purpose: "調べもの",
            context: "",
            done_when: "",
            reply_as: "file",
            depth: 1,
            thread: "ticket-1",
            status: "accepted",
            assigned_member: "sales-researcher",
            manager_comment: null,
            direct: false,
            requested_member: null,
            requested_thread: null,
            ceo_routed: false,
            created_at: "2026-11-28T02:00:00.000Z",
            done_at: null,
          },
          {
            id: "k_01JQ0000000000000000000002",
            from_group: "dev",
            from_member: "dev-implementer",
            from_task_id: "t_01JQ0000000000000000000011",
            from_thread: "x",
            to_group: "dev",
            purpose: "見直し",
            context: "",
            done_when: "",
            reply_as: "file",
            depth: 1,
            thread: "ticket-2",
            status: "accepted",
            assigned_member: "dev-reviewer",
            manager_comment: null,
            direct: true,
            requested_member: null,
            requested_thread: null,
            ceo_routed: false,
            created_at: "2026-11-28T02:00:00.000Z",
            done_at: null,
          },
        ],
      }),
    );
    const l = layoutOverview(model);
    const dev = card(l.cards, "group:dev");
    const sales = card(l.cards, "group:sales");
    const across = l.edges.find((e) => e.flow.kind === "ticket");
    expect(across?.start.x).toBe(dev.rect.x + dev.rect.w);
    expect(across?.end.x).toBe(sales.rect.x);
    const inside = l.edges.find((e) => e.flow.kind === "same_group");
    expect(inside?.start.x).toBe(dev.rect.x + dev.rect.w);
    expect(inside?.end.x).toBe(dev.rect.x + dev.rect.w);
    expect(inside?.d.startsWith("M")).toBe(true);
    // 線の札は図の中に収まる
    for (const e of l.edges) {
      expect(e.label.x).toBeGreaterThan(0);
      expect(e.label.x + e.label.w).toBeLessThanOrEqual(l.width);
    }
  });

  test("線の札は、置ける場所があれば、札（カード）にもほかの線の札にも重ねない（D-324 の2）", () => {
    // 部署が4つ並び、いちばん左からいちばん右へ（間の2つの札の上を通る）と、隣どうしの線
    const dir = withGroups(4);
    const model = overviewOf(
      input({
        directory: dir,
        activeTasks: [
          task({ member_id: "g3-m0", group_id: "g3", trigger_kind: "manual", status: "running" }),
          task({
            id: "t_01JQ0000000000000000000099",
            member_id: "g1-m0",
            group_id: "g1",
            trigger_kind: "ceo",
            status: "running",
          }),
        ],
        conversations: [],
        tickets: [
          {
            id: "k_01JQ0000000000000000000001",
            from_group: "g0",
            from_member: "g0-m0",
            from_task_id: "t_01JQ0000000000000000000011",
            from_thread: "x",
            to_group: "g3",
            purpose: "いちばん右の部署への長い依頼の目的",
            context: "",
            done_when: "",
            reply_as: "file",
            depth: 1,
            thread: "ticket-1",
            status: "accepted",
            assigned_member: "g3-m0",
            manager_comment: null,
            direct: false,
            requested_member: null,
            requested_thread: null,
            ceo_routed: false,
            created_at: "2026-11-28T02:00:00.000Z",
            done_at: null,
          },
        ],
      }),
    );
    const l = layoutOverview(model);
    expect(l.edges.length).toBe(3);
    const tags = l.edges.map((e) => ({
      x: e.label.x,
      y: e.label.y,
      w: e.label.w,
      h: LAYOUT.labelH,
    }));
    for (const t of tags) {
      for (const c of l.cards) expect(overlaps(t, c.rect)).toBe(false);
    }
    for (const a of tags) for (const b of tags) if (a !== b) expect(overlaps(a, b)).toBe(false);
  });

  test("線の札と線の位置は、ほかの線が動き出す・止まるだけでは変わらない（D-324 の2）", () => {
    // あなた → レビューAI に、あなたの指示（順番待ち）と会話の2本（札の置き場所を取り合う）
    const conv = conversation({
      id: "v_01JQ0000000000000000000001",
      member_id: "dev-reviewer",
      title: "見直しの相談",
      active_turns: 1,
    });
    const queued = task({
      id: "t_01JQ0000000000000000000081",
      member_id: "dev-reviewer",
      trigger_kind: "manual",
      status: "queued",
      ended_at: null,
    });
    const turn = task({
      id: "t_01JQ0000000000000000000082",
      member_id: "dev-reviewer",
      trigger_kind: "chat",
      thread: conv.thread,
      status: "running",
      ended_at: null,
    });
    const at = (tasks: ReturnType<typeof task>[]) =>
      Object.fromEntries(
        layoutOverview(overviewOf(input({ activeTasks: tasks, conversations: [conv] }))).edges.map(
          (e) => [e.flow.key, { d: e.d, x: e.label.x, y: e.label.y }],
        ),
      );
    // 会話のターンが動き出しても止まっても、どの線も同じ場所
    expect(at([queued, turn])).toEqual(at([queued]));
  });

  test("端の見つからない線（解雇した社員など）は描かない（図の下の一覧には残る）", () => {
    const model = overviewOf(
      input({
        activeTasks: [task({ member_id: "old-writer", trigger_kind: "manual", status: "queued" })],
      }),
    );
    expect(model.items).toHaveLength(1);
    expect(layoutOverview(model).edges).toEqual([]);
  });

  test("CEO がいなければ、あなたから部署へ組織の線を引く", () => {
    const dir: ConversationDirectoryResponse = {
      groups: DIRECTORY.groups.filter((g) => g.id !== "ceo"),
      members: DIRECTORY.members.filter((m) => !m.ceo),
      ceo_member_id: null,
    };
    const l = layoutOverview(overviewOf(input({ directory: dir })));
    expect(l.cards.some((c) => c.kind === "ceo")).toBe(false);
    const owner = card(l.cards, "owner");
    const cx = owner.rect.x + owner.rect.w / 2;
    expect(l.orgLines.some((d) => d.startsWith(`M ${cx} ${owner.rect.y + owner.rect.h}`))).toBe(
      true,
    );
  });
});

describe("5.8 の14の1・D-321 の4：長い文字は札の幅で切る", () => {
  test("日本語は1文字1em、英数字は0.6em で見積もる", () => {
    expect(textWidth("あいう", 10)).toBe(30);
    expect(textWidth("abc", 10)).toBeCloseTo(18);
  });

  test("幅に収まらなければ「…」を付けて切る。収まればそのまま", () => {
    expect(fitText("あいうえおかきくけこ", 60, 12)).toBe("あいうえ…");
    expect(fitText("あいう", 60, 12)).toBe("あいう");
  });

  test("見えない文字・向きを変える文字は印にしてから切る", () => {
    expect(fitText("請求書‮fdp.exe", 400, 12)).toBe("請求書[U+202E]fdp.exe");
  });
});

describe("5.8 の14の6・D-325：動かし方", () => {
  test("全体を表示：図が枠に入るように縮めるが、1倍より大きくせず、0.3倍より小さくしない", () => {
    const small = fitView({ width: 400, height: 300 }, { width: 1000, height: 600 });
    expect(small.k).toBe(1);
    expect(small.x).toBe(300);
    const big = fitView({ width: 2000, height: 1000 }, { width: 1000, height: 600 });
    expect(big.k).toBeGreaterThan(0.4);
    expect(big.k).toBeLessThan(0.5);
    const huge = fitView({ width: 20000, height: 10000 }, { width: 1000, height: 600 });
    expect(huge.k).toBe(MIN_ZOOM);
  });

  test("拡大・縮小は、カーソルの下の点を動かさない。0.3〜2倍に収める", () => {
    const v = zoomAt({ x: 100, y: 50, k: 1 }, 2, 300, 250);
    // 図の上の (200, 200) は、拡大のあとも画面の (300, 250) にある
    expect(v.x + 200 * v.k).toBeCloseTo(300);
    expect(v.y + 200 * v.k).toBeCloseTo(250);
    expect(zoomAt({ x: 0, y: 0, k: 1.5 }, 4, 0, 0).k).toBe(MAX_ZOOM);
    expect(zoomAt({ x: 0, y: 0, k: 0.5 }, 0.1, 0, 0).k).toBe(MIN_ZOOM);
  });

  test("決めた大きさ（札の幅・行の高さ）で並べる", () => {
    const l = layoutOverview(overviewOf(input()));
    const dev = card(l.cards, "group:dev");
    expect(dev.rect.w).toBe(LAYOUT.cardW);
    expect(dev.rows[1]?.rect.y).toBe((dev.rows[0]?.rect.y ?? 0) + LAYOUT.rowH);
  });
});
