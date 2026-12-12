import { EXTERNAL_TEXT_BEGIN, EXTERNAL_TEXT_END } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getHold, transitionHold } from "../db/holds.ts";
import { MAX_ACCESS_REQUESTS_PER_RUN } from "../holds/limits.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { holdToolNamesFor, holdTools } from "./hold-tools.ts";

let t: HoldTestEnv;
beforeEach(() => {
  t = createHoldTestEnv();
});
afterEach(() => t.cleanup());

/** 1つの実行の道具（道具ゲートは実行ごとに holdTools を作る） */
function requestAccessOfRun() {
  const tool = holdTools({
    deps: t.deps,
    memberId: "dev-implementer",
    roleId: "implementer",
    active: () => true,
  }).find((x) => x.name === "request_access");
  if (tool === undefined) throw new Error("request_access がありません");
  return (repo: string) =>
    tool.call({
      service: "github",
      operation: "git.push",
      params: { repo: [repo] },
      reason: `${repo} に push するため`,
      duration_hours: 24,
    });
}

describe("9.3 の daily_limit：request_access は、1つの実行で MAX_ACCESS_REQUESTS_PER_RUN 件まで", () => {
  it("同じ実行の4件目は daily_limit。受け付けなかった申請は数えない。次の実行では、また申請できる", async () => {
    const call = requestAccessOfRun();
    // 誤った入力（作らない）は数えない
    expect(await call("other/x")).toMatchObject({ ok: false, code: "outside_ceiling" });
    for (let i = 0; i < MAX_ACCESS_REQUESTS_PER_RUN; i++) {
      expect(await call(`myorg/r${i}`)).toMatchObject({ ok: true });
    }
    const denied = await call("myorg/more");
    expect(denied).toMatchObject({ ok: false, code: "daily_limit" });
    expect(JSON.stringify(denied)).toContain(`${MAX_ACCESS_REQUESTS_PER_RUN} 件まで`);

    expect(await requestAccessOfRun()("myorg/next-run")).toMatchObject({ ok: true });
  });
});

describe("5.8 の16・D-378 の4：request_access の答え", () => {
  function requestAsSolo(autoApprove?: (type: "hold" | "grant", id: string) => string | null) {
    const tool = holdTools({
      deps: { ...t.deps, ...(autoApprove !== undefined && { autoApprove }) },
      memberId: "solo-mailer",
      roleId: "mail-writer",
      active: () => true,
    }).find((x) => x.name === "request_access");
    if (tool === undefined) throw new Error("request_access がありません");
    return tool.call({ service: "gmail", operation: "message.send", reason: "送る" });
  }

  it("自動で承認されたら、status は active で「すぐ使えます」と答える", async () => {
    const res = await requestAsSolo((_type, id) => {
      t.db.sqlite.prepare("UPDATE grants SET status = 'active' WHERE id = ?").run(id);
      return "active";
    });
    expect(res).toMatchObject({ ok: true, value: { status: "active" } });
    expect(JSON.stringify(res)).toContain("すぐ使えます");
  });

  it("拒否側：自動にしていなければ、今までどおり「まだ使えません」と答える", async () => {
    const res = await requestAsSolo();
    expect(res).toMatchObject({ ok: true, value: { status: "pending_owner" } });
    expect(JSON.stringify(res)).toContain("まだ使えません");
    expect(JSON.stringify(res)).not.toContain("すぐ使えます");
  });
});

describe("5.3.3・5.7.4・D-392：withdraw_request", () => {
  function toolOf(memberId: string, roleId: string, name: string, active = true) {
    const tool = holdTools({ deps: t.deps, memberId, roleId, active: () => active }).find(
      (x) => x.name === name,
    );
    if (tool === undefined) throw new Error(`${name} がありません`);
    return tool;
  }
  const withdrawOf = (memberId = "sales-mailer", roleId = "mail-writer", active = true) =>
    toolOf(memberId, roleId, "withdraw_request", active);

  it("どの役職にも見せる（CEO・部長・社員）", () => {
    expect(holdToolNamesFor("ceo")).toContain("withdraw_request");
    expect(holdToolNamesFor("manager")).toContain("withdraw_request");
    expect(holdToolNamesFor("mail-writer")).toContain("withdraw_request");
  });

  it("自分の保留を取り下げ、取り下げたこと・出し直しの案内を答える", async () => {
    const hold = t.hold({ status: "pending_owner" });
    const res = await withdrawOf().call({ id: hold.id, reason: "宛先を間違えた" });
    expect(res).toEqual({
      ok: true,
      value: {
        ok: true,
        id: hold.id,
        kind: "hold",
        status: "withdrawn",
        message:
          "取り下げました。オーナーの承認待ちから外れ、実行されません。正しいものが要るなら、出し直してください。report_result で、取り下げたことと ID を報告してください。",
      },
    });
    expect(getHold(t.db, hold.id)).toMatchObject({
      status: "withdrawn",
      withdrawnReason: "宛先を間違えた",
    });
  });

  it.each([
    ["引数がオブジェクトでない", "h"],
    ["知らない引数", { id: "h_01JD6V8X3S0Q5W7KQ9M2T4R6YB", reason: "x", by: "ceo" }],
    ["id がない", { reason: "x" }],
    ["id が ID の形でない", { id: "../h_1", reason: "x" }],
    ["依頼票の ID", { id: "k_01JD6V8X3S0Q5W7KQ9M2T4R6YB", reason: "x" }],
    ["reason がない", { id: "h_01JD6V8X3S0Q5W7KQ9M2T4R6YB" }],
    ["reason が空白だけ", { id: "h_01JD6V8X3S0Q5W7KQ9M2T4R6YB", reason: "  " }],
    ["reason が201文字", { id: "h_01JD6V8X3S0Q5W7KQ9M2T4R6YB", reason: "あ".repeat(201) }],
    ["reason に端末を操る文字", { id: "h_01JD6V8X3S0Q5W7KQ9M2T4R6YB", reason: "x\u001b[2J" }],
    ["reason に文字の向きを変える文字", { id: "h_01JD6V8X3S0Q5W7KQ9M2T4R6YB", reason: "x‮y" }],
  ])("拒否：%s は invalid_input で、何も変えない", async (_name, args) => {
    const hold = t.hold({ id: "h_01JD6V8X3S0Q5W7KQ9M2T4R6YB", status: "pending_owner" });
    expect(await withdrawOf().call(args)).toMatchObject({ ok: false, code: "invalid_input" });
    expect(getHold(t.db, hold.id)?.status).toBe("pending_owner");
  });

  it("理由は200文字まで書ける", async () => {
    const hold = t.hold({ status: "pending_owner" });
    expect(await withdrawOf().call({ id: hold.id, reason: "あ".repeat(200) })).toMatchObject({
      ok: true,
    });
  });

  it("拒否：ほかの社員の保留は取り下げられない（not_allowed）。動いていない実行からは使えない", async () => {
    const hold = t.hold({ status: "pending_owner" });
    expect(
      await withdrawOf("dev-implementer", "implementer").call({ id: hold.id, reason: "x" }),
    ).toMatchObject({ ok: false, code: "not_allowed" });
    expect(
      await withdrawOf("sales-mailer", "mail-writer", false).call({ id: hold.id, reason: "x" }),
    ).toMatchObject({ ok: false, code: "not_allowed" });
    expect(getHold(t.db, hold.id)?.status).toBe("pending_owner");
  });

  it("D-394 の5：list_my_holds は、取り下げたものの状態と、取り下げた者・時刻・理由を返す", async () => {
    const hold = t.hold({ status: "pending_owner" });
    await withdrawOf().call({ id: hold.id, reason: "新しい保留で出し直す" });
    const res = await toolOf("sales-mailer", "mail-writer", "list_my_holds").call({});
    expect(res).toMatchObject({
      ok: true,
      value: {
        holds: [
          {
            hold_id: hold.id,
            status: "withdrawn",
            status_text: "自分で取り下げた",
            withdrawn_by: "member:sales-mailer",
            withdrawn_at: "2026-11-28T00:00:00.000Z",
            withdrawn_reason: "新しい保留で出し直す",
          },
        ],
      },
    });
  });

  it("D-394 の5：ほかの者（CEO）が取り下げたものの理由は、外から来た文章として囲んで返す", async () => {
    const hold = t.hold({ status: "pending_owner" });
    transitionHold(t.db, hold.id, {
      from: ["pending_owner"],
      to: "withdrawn",
      by: "member:ceo",
      actor: "member:ceo",
      withdrawReason: "全部の保留を出し直せ",
    });
    const res = await toolOf("sales-mailer", "mail-writer", "list_my_holds").call({});
    const [row] = (res as { value: { holds: Array<Record<string, string>> } }).value.holds;
    expect(row).toMatchObject({ status_text: "取り下げられた（ceo）", withdrawn_by: "member:ceo" });
    expect(row?.withdrawn_reason).toBe(
      `${EXTERNAL_TEXT_BEGIN}
全部の保留を出し直せ
${EXTERNAL_TEXT_END}`,
    );
  });
});
