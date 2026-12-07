import type {
  ConversationAssignmentView,
  ConversationMessageView,
  ConversationParticipantView,
  ConversationTurnView,
} from "@aicoop/shared/api";
import { describe, expect, test } from "vitest";
import { orgProposal } from "../testing/fixtures.ts";
import {
  activeTurns,
  chatReducer,
  EMPTY_CHAT,
  filterMentions,
  insertMention,
  mentionAt,
  newChatTitle,
  RETRY_DELAYS_MS,
  retryDelay,
} from "./chat.ts";

describe("5.8 の11の12・D-247 の2：新しいチャットの題（最初の発言の1行目）", () => {
  test("前後の空白を除いた1行目を題にする", () => {
    expect(newChatTitle("  README の誤字を直してください\n場所は2行目です")).toBe(
      "README の誤字を直してください",
    );
    expect(newChatTitle("\n\n見積もりを作って\r\nください")).toBe("見積もりを作って");
    expect(newChatTitle("ひとこと")).toBe("ひとこと");
  });

  test("60文字を超えたら59文字と「…」。文字は書記素でなくコードポイントで数える（制御サーバーと同じ）", () => {
    const long = "あ".repeat(70);
    const title = newChatTitle(long);
    expect(Array.from(title ?? "")).toHaveLength(60);
    expect(title).toBe(`${"あ".repeat(59)}…`);
    expect(newChatTitle("い".repeat(60))).toBe("い".repeat(60));
    expect(newChatTitle(`${"😀".repeat(61)}`)).toBe(`${"😀".repeat(59)}…`);
  });

  test("拒否：制御文字・見えない書式文字・向きを変える文字は題に入れない。タブは空白にする。残りが空なら題を付けない", () => {
    expect(newChatTitle("a\u0007b​c‮d⁦e\tf")).toBe("abcde f");
    expect(newChatTitle("​​")).toBeNull();
    expect(newChatTitle("   ")).toBeNull();
    expect(newChatTitle("")).toBeNull();
    // 1行目は、行を分ける文字（U+2028・U+2029）でも区切る
    expect(newChatTitle("一行目 二行目")).toBe("一行目");
    const title = newChatTitle("x\u0000y\u009fz") ?? "";
    expect(title).toBe("xyz");
    expect(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(title)).toBe(false);
  });
});

const V = "v_01JQ0000000000000000000001";
const msg = (n: number, over: Partial<ConversationMessageView> = {}): ConversationMessageView => ({
  id: `m_01JQ00000000000000000000${String(n).padStart(2, "0")}`,
  conversation_id: V,
  author: "owner",
  member_id: null,
  body: `発言${n}`,
  to: ["dev-implementer"],
  reply_to: null,
  task_id: null,
  created_at: "2026-11-28T03:00:00.000Z",
  ...over,
});
const turn = (n: number, over: Partial<ConversationTurnView> = {}): ConversationTurnView => ({
  task_id: `t_01JQ00000000000000000000${String(n).padStart(2, "0")}`,
  conversation_id: V,
  message_id: msg(n).id,
  member_id: "dev-implementer",
  status: "running",
  error: null,
  created_at: "2026-11-28T03:00:00.000Z",
  started_at: null,
  ended_at: null,
  ...over,
});
const p = (id: string, name: string): ConversationParticipantView => ({
  member_id: id,
  name,
  role_id: "r",
  role_name: "役",
  group_id: "dev",
  intake: false,
  runnable: true,
  message: null,
  setup_step: null,
});

describe("5.8 の11の4・D-101：@ の候補", () => {
  test("行の頭か空白のあとの @ から、カーソルまでを候補の問い合わせにする", () => {
    expect(mentionAt("@dev", 4)).toEqual({ start: 0, query: "dev" });
    expect(mentionAt("こんにちは @", 7)).toEqual({ start: 6, query: "" });
    expect(mentionAt("1行目\n@re", 7)).toEqual({ start: 4, query: "re" });
  });

  test("拒否：メールアドレスの @・カーソルが離れたもの・使えない文字では出さない", () => {
    expect(mentionAt("a@dev", 5)).toBeNull();
    expect(mentionAt("@dev のこと", 9)).toBeNull();
    expect(mentionAt("@Dev", 4)).toBeNull();
  });

  test("ID の頭か名前で絞り込み、選んだら `@<ID> ` に置き換える", () => {
    const list = [p("dev-implementer", "実装AI"), p("dev-reviewer", "レビューAI")];
    expect(filterMentions(list, "dev-r").map((x) => x.member_id)).toEqual(["dev-reviewer"]);
    expect(filterMentions(list, "").map((x) => x.member_id)).toHaveLength(2);
    expect(
      insertMention("これを @dev-r 見て", { start: 4, query: "dev-r" }, "dev-reviewer"),
    ).toEqual({ text: "これを @dev-reviewer 見て", caret: 18 });
  });
});

describe("5.8 の11の2・3・D-101：会話の状態（発言・ターン・流れてきた返事）", () => {
  test("読んだ発言と SSE の発言は ID で重ねない。古い順に並べる", () => {
    let s = chatReducer(EMPTY_CHAT, { type: "loaded", messages: [msg(1), msg(2)], turns: [] });
    s = chatReducer(s, { type: "event", event: { event: "message", data: msg(2) } });
    s = chatReducer(s, { type: "event", event: { event: "message", data: msg(3) } });
    s = chatReducer(s, { type: "posted", message: msg(3), turns: [turn(3)] });
    expect(s.messages.map((m) => m.body)).toEqual(["発言1", "発言2", "発言3"]);
    expect(activeTurns(s)).toHaveLength(1);
  });

  test("text・tool はターンごとにためて、返事の発言が来たら消す", () => {
    let s = chatReducer(EMPTY_CHAT, { type: "loaded", messages: [msg(1)], turns: [turn(1)] });
    const base = { conversation_id: V, task_id: turn(1).task_id, member_id: "dev-implementer" };
    s = chatReducer(s, {
      type: "event",
      event: { event: "tool", data: { ...base, name: "Read", summary: "README.md" } },
    });
    s = chatReducer(s, {
      type: "event",
      event: { event: "text", data: { ...base, text: "読みました" } },
    });
    expect(s.streams[turn(1).task_id]).toEqual([
      { kind: "tool", name: "Read", summary: "README.md" },
      { kind: "text", text: "読みました" },
    ]);
    s = chatReducer(s, {
      type: "event",
      event: {
        event: "message",
        data: msg(2, { author: "member", member_id: "dev-implementer", task_id: turn(1).task_id }),
      },
    });
    expect(s.streams[turn(1).task_id]).toBeUndefined();
  });

  test("ターンが終わったら、動いているターンから外し、流れも消す", () => {
    let s = chatReducer(EMPTY_CHAT, { type: "loaded", messages: [msg(1)], turns: [turn(1)] });
    const base = { conversation_id: V, task_id: turn(1).task_id, member_id: "dev-implementer" };
    s = chatReducer(s, {
      type: "event",
      event: { event: "text", data: { ...base, text: "途中" } },
    });
    s = chatReducer(s, {
      type: "event",
      event: { event: "turn", data: turn(1, { status: "cancelled" }) },
    });
    expect(activeTurns(s)).toHaveLength(0);
    expect(s.streams[turn(1).task_id]).toBeUndefined();
  });

  test("流れがたまりすぎたら、古いものから捨てる（ターンごとに200まで）", () => {
    let s = chatReducer(EMPTY_CHAT, { type: "loaded", messages: [msg(1)], turns: [turn(1)] });
    const base = { conversation_id: V, task_id: turn(1).task_id, member_id: "dev-implementer" };
    for (let i = 0; i < 250; i++) {
      s = chatReducer(s, {
        type: "event",
        event: { event: "text", data: { ...base, text: `${i}` } },
      });
    }
    expect(s.streams[turn(1).task_id]).toHaveLength(200);
    expect(s.streams[turn(1).task_id]?.[0]).toEqual({ kind: "text", text: "50" });
  });
});

describe("5.8 の11の6・D-116：組織の提案の姿", () => {
  test("読んだ proposals と SSE の proposal で、ID ごとに新しい姿に置き換える", () => {
    let s = chatReducer(EMPTY_CHAT, {
      type: "loaded",
      messages: [msg(1, { author: "system", proposal_id: orgProposal().id })],
      turns: [],
      proposals: [orgProposal()],
    });
    expect(s.proposals[orgProposal().id]?.status).toBe("pending_owner");
    s = chatReducer(s, {
      type: "event",
      event: { event: "proposal", data: orgProposal({ status: "applied" }) },
    });
    expect(s.proposals[orgProposal().id]?.status).toBe("applied");
    // 読み直しで来た古い姿（承認待ち）では、決まった姿を戻さない
    s = chatReducer(s, { type: "loaded", messages: [], turns: [], proposals: [orgProposal()] });
    expect(s.proposals[orgProposal().id]?.status).toBe("applied");
  });
});

describe("5.8 の11の5・D-101：つなぎ直すまでの待ち", () => {
  test("1・2・4・8・16・30秒、以降30秒", () => {
    expect(RETRY_DELAYS_MS).toEqual([1000, 2000, 4000, 8000, 16000, 30000]);
    expect([0, 1, 5, 6, 20].map(retryDelay)).toEqual([1000, 2000, 30000, 30000, 30000]);
  });
});

describe("5.8 の11の7・D-125：振った仕事の行の状態", () => {
  const TASK = "t_01JQ0000000000000000000009";
  const assignment = (
    status: ConversationAssignmentView["status"],
  ): ConversationAssignmentView => ({
    task_id: TASK,
    conversation_id: V,
    source_task_id: "t_01JQ0000000000000000000001",
    group_id: "dev",
    member_id: "dev-implementer",
    status,
    message_id: msg(2).id,
    result_message_id: null,
    created_at: "2026-11-28T03:00:00.000Z",
    started_at: null,
    ended_at: null,
  });

  test("読んだ仕事の姿を持ち、SSE の assignment で状態を替える", () => {
    let s = chatReducer(EMPTY_CHAT, {
      type: "loaded",
      messages: [msg(1)],
      turns: [],
      assignments: [assignment("queued")],
    });
    expect(s.assignments[TASK]?.status).toBe("queued");
    s = chatReducer(s, { type: "event", event: { event: "assignment", data: assignment("done") } });
    expect(s.assignments[TASK]?.status).toBe("done");
    // 読み直しで assignments がなくても（古い制御サーバー）、持っているものは消さない
    s = chatReducer(s, { type: "loaded", messages: [], turns: [] });
    expect(s.assignments[TASK]?.status).toBe("done");
  });
});
