import type { BoxDriver } from "@aicoop/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CHAT_DONE_WHEN } from "../conversations/service.ts";
import { withLaterPhaseMembers } from "../testing/company.ts";
import { startTestDaemon, type TestDaemon, unusedVmDriver } from "../testing/daemon.ts";
import { fakeStartRun } from "../testing/fake-start-run.ts";
import { apiRequest } from "../testing/http.ts";

/** 動かさない箱なしのドライバー（偽の実行を使う） */
const unusedNoneDriver: BoxDriver = {
  kind: "none",
  create: () => Promise.reject(new Error("テストでは CEO を動かしません")),
};

let t: TestDaemon;
const fake = fakeStartRun();
beforeAll(async () => {
  t = await startTestDaemon({
    fake,
    company: { transform: withLaterPhaseMembers },
    daemon: { drivers: { vm: unusedVmDriver, none: unusedNoneDriver } },
  });
});
afterAll(async () => {
  await t.cleanup();
});

const post = (body: unknown, extra: Record<string, unknown> = {}) =>
  t.api({ method: "POST", path: "/ceo/messages", body, ...extra });

describe("9.2・5.11 の4・5.17 の6：POST /ceo/messages（CEO との会話への発言。D-94）", () => {
  it("CEO との会話のターン（chat）を作る。目的はオーナーの頼みごと、背景は囲まない", async () => {
    const res = await post({ message: "来週の発表の準備を、部署に振って進めて" });
    expect(res.status).toBe(201);
    expect(res.json.task).toMatchObject({
      member_id: "ceo",
      group_id: "ceo",
      trigger_kind: "chat",
      priority: 0,
      status: "queued",
      purpose: "来週の発表の準備を、部署に振って進めて",
      done_when: CHAT_DONE_WHEN,
      context: "",
      context_untrusted: false,
      source_task_id: null,
      thread: `chat-${res.json.conversation_id}`,
    });
    expect(res.json.conversation_id).toMatch(/^v_/);
    expect(res.json.message_id).toMatch(/^m_/);
    // 会話に、オーナーの発言として残る
    const conv = await t.api({ path: `/conversations/${res.json.conversation_id}/messages` });
    expect(conv.json.messages).toEqual([
      expect.objectContaining({
        id: res.json.message_id,
        author: "owner",
        body: "来週の発表の準備を、部署に振って進めて",
        to: ["ceo"],
      }),
    ]);
    expect(conv.json.turns).toEqual([
      expect.objectContaining({ task_id: res.json.task.id, member_id: "ceo" }),
    ]);
  });

  it("2回目は、CEO といちばん新しく話した同じ会話に発言する（同じスレッド）", async () => {
    const a = await post({ message: "1つ目" });
    const b = await post({ message: "2つ目" });
    expect(b.json.conversation_id).toBe(a.json.conversation_id);
    expect(b.json.task.thread).toBe(a.json.task.thread);
  });

  it("D-190：CEO との会話を作ったときも監査ログに conversation.create を書く（続けて話すときは作らないので書かない）", async () => {
    const res = await post({ message: "3つ目" });
    expect(res.status).toBe(201);
    const audit = await t.api({ path: "/audit?after=0&limit=1000" });
    const rows = (
      audit.json.entries as Array<{ kind: string; actor: string; subject: string; data: unknown }>
    ).filter((e) => e.kind === "conversation.create");
    expect(rows).toEqual([
      expect.objectContaining({
        subject: res.json.conversation_id,
        actor: "owner:cli",
        data: { kind: "direct", member: "ceo", group: null, by: "owner:cli" },
      }),
    ]);
  });

  it("GET /status の ceo に、CEO の社員を出す", async () => {
    const res = await t.api({ path: "/status" });
    expect(res.json.ceo).toEqual({ member_id: "ceo", name: "CEO AI" });
  });

  it("拒否：トークンがなければ 401", async () => {
    const res = await apiRequest(t.daemon.port, {
      method: "POST",
      path: "/ceo/messages",
      token: null,
      body: { message: "x" },
    });
    expect(res.status).toBe(401);
  });

  it("拒否：空・長すぎる・制御文字・知らないキー・JSON でない本文は 400・415 invalid_input", async () => {
    const bad: unknown[] = [
      {},
      { message: "" },
      { message: "   " },
      { message: 1 },
      { message: "a".repeat(2001) },
      { message: "x\u001b[2J" },
      { message: "x", member: "dev-implementer" },
      { message: "x", context: "外の文章" },
      [],
      "x",
    ];
    for (const body of bad) {
      const res = await post(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error).toBe("invalid_input");
    }
    const text = await t.api({
      method: "POST",
      path: "/ceo/messages",
      rawBody: "message=x",
      headers: { "content-type": "text/plain" },
    });
    expect(text.status).toBe(415);
    expect(text.json.error).toBe("invalid_input");
  });
});

describe("A-4：CEO がいないとき", () => {
  it("拒否：CEO のいない会社では 422 no_ceo（直し方の分かる日本語）で、status の ceo は null", async () => {
    const other = await startTestDaemon({
      daemon: { drivers: { vm: unusedVmDriver, none: unusedNoneDriver } },
    });
    try {
      const res = await other.api({
        method: "POST",
        path: "/ceo/messages",
        body: { message: "頼みます" },
      });
      expect(res.status).toBe(422);
      expect(res.json.error).toBe("no_ceo");
      expect(res.json.message).toMatch(/CEO がいません.*members\.yaml/);
      expect((await other.api({ path: "/status" })).json.ceo).toBeNull();
    } finally {
      await other.cleanup();
    }
  });

  it("拒否：CEO がいても、箱なしのドライバーのない daemon では 422 no_ceo で、status の ceo は null", async () => {
    const other = await startTestDaemon({ company: { transform: withLaterPhaseMembers } });
    try {
      const res = await other.api({
        method: "POST",
        path: "/ceo/messages",
        body: { message: "頼みます" },
      });
      expect(res.status).toBe(422);
      expect(res.json.error).toBe("no_ceo");
      expect(res.json.message).toMatch(/CEO を動かせません/);
      expect((await other.api({ path: "/status" })).json.ceo).toBeNull();
    } finally {
      await other.cleanup();
    }
  });
});
