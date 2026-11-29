import type { BoxDriver } from "@aicoop/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withLaterPhaseMembers } from "../testing/company.ts";
import { startTestDaemon, type TestDaemon, unusedVmDriver } from "../testing/daemon.ts";
import { fakeStartRun } from "../testing/fake-start-run.ts";
import { apiRequest } from "../testing/http.ts";
import { CEO_MESSAGE_DONE_WHEN } from "./server.ts";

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

describe("9.2・5.11 の4：POST /ceo/messages（CEO への手動のタスク）", () => {
  it("CEO に manual のタスクを作る。目的はオーナーの頼みごと、背景は囲まない", async () => {
    const res = await post({ message: "来週の発表の準備を、部署に振って進めて" });
    expect(res.status).toBe(201);
    expect(res.json.task).toMatchObject({
      member_id: "ceo",
      group_id: "ceo",
      trigger_kind: "manual",
      priority: 0,
      status: "queued",
      purpose: "来週の発表の準備を、部署に振って進めて",
      done_when: CEO_MESSAGE_DONE_WHEN,
      context: "",
      context_untrusted: false,
      source_task_id: null,
    });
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
