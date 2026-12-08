/**
 * 実行の中の社員の要望（5.20、D-282〜D-285・D-287）：report_result の wish、会話の send_wish、
 * CEO の見直しのタスクの list_wishes。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXTERNAL_TEXT_BEGIN, newId } from "@aicoop/shared";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getTask, type Task } from "../db/tasks.ts";
import { getWishReview, insertWish, insertWishReview, listWishRows } from "../db/wishes.ts";
import { CEO_FILES, type CompanyFiles, DEFAULT_ROLES } from "../testing/company-config.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";
import { type FakeModelEndpoint, startFakeModelEndpoint } from "../testing/fake-model-endpoint.ts";
import { createTestRunEnv, type TestRunEnv } from "../testing/run-env.ts";
import { createStartRun } from "./execute.ts";

const startRun = createStartRun({ stopWaitMs: 2000 });

/** テストのためだけの、資格に見える値（本物ではない） */
const FAKE_PAT = "ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1234";

let t: TestRunEnv;
let none: FakeBoxDriver;
let recordedCalls: number;

beforeEach(() => {
  t = createTestRunEnv({ files: CEO_FILES });
  none = new FakeBoxDriver(undefined, "none");
  recordedCalls = 0;
  t.env = {
    ...t.env,
    drivers: { vm: t.driver, none },
    onWishRecorded: () => {
      recordedCalls += 1;
    },
  };
});
afterEach(() => t.cleanup());

function parse(result: CallToolResult): Record<string, unknown> {
  const first = result.content[0];
  return JSON.parse(first?.type === "text" ? first.text : "null");
}

const driverFor = (task: Task) => (task.memberId === "ceo" ? none : t.driver);

async function run(task: Task, claude: FakeClaude) {
  driverFor(task).claude = claude;
  const outcome = await startRun(t.env, { taskId: task.id, config: t.config }).done;
  return { outcome, task: getTask(t.db, task.id) as Task };
}

/** report_result を（wish つきで）呼んで終わる偽の社員。答えと CLAUDE.md と道具の一覧を残す */
function reporting(args: Array<Record<string, unknown>>, seen: Seen): FakeClaude {
  return async (claude) => {
    seen.claudeMd = readFileSync(claude.hostPath("/home/agent/.claude/CLAUDE.md"), "utf8");
    seen.tools = await claude.listTools();
    seen.reportKeys = await reportKeysOf(claude);
    claude.emit(fakeEvents.init("sess-wish"));
    for (const a of args) {
      seen.answers.push(parse(await claude.callTool("report_result", { files: [], ...a })));
    }
    claude.emit(fakeEvents.result());
    return 0;
  };
}

const seenBox = () => ({
  answers: [] as Record<string, unknown>[],
  claudeMd: "",
  tools: [] as string[],
  reportKeys: [] as string[],
});

type Seen = ReturnType<typeof seenBox>;

/** 道具の一覧の report_result の引数の名前（D-282 の7：wish を見せるか） */
async function reportKeysOf(claude: Parameters<FakeClaude>[0]): Promise<string[]> {
  const client = await claude.connectMcp();
  try {
    const { tools } = await client.listTools();
    const schema = tools.find((x) => x.name === "report_result")?.inputSchema;
    return Object.keys(schema?.properties ?? {});
  } finally {
    await client.close();
  }
}

describe("5.20 の1・D-283・D-284：仕事の report_result の wish", () => {
  it("CLAUDE.md の「仕事の終え方」で毎回頼み、wish を整えて資格に見える形を伏せ、社員・役職・部署・頭・タスク・実行・スレッド・きっかけと記録する", async () => {
    const seen = seenBox();
    const task = t.queueTask({ memberId: "dev-implementer", thread: "release-1" });
    const { outcome } = await run(
      task,
      reporting([{ summary: "直しました", wish: `  鍵 ${FAKE_PAT} を自分で回したい\n` }], seen),
    );
    expect(outcome.status).toBe("done");
    expect(seen.claudeMd).toContain("`wish` には、AIcoop");
    expect(seen.tools).toContain("report_result");
    expect(seen.reportKeys).toEqual(["summary", "files", "wish"]);
    expect(seen.tools).not.toContain("send_wish");
    expect(seen.tools).not.toContain("list_wishes");
    expect(seen.answers[0]?.message).toBe(
      "結果を記録しました。要望も記録しました。ほかに残った作業がなければ、これで仕事を終えてください。",
    );

    const [wish, ...rest] = listWishRows(t.db, { limit: 10 });
    expect(rest).toEqual([]);
    expect(wish).toMatchObject({
      text: "鍵 **** を自分で回したい",
      memberId: "dev-implementer",
      roleId: "implementer",
      groupId: "dev",
      brain: "claude",
      source: "report_result",
      taskId: task.id,
      runId: outcome.runId,
      thread: "release-1",
      triggerKind: "manual",
      reviewId: null,
      seenAt: null,
    });
    expect(JSON.stringify(listWishRows(t.db, { limit: 10 }))).not.toContain(FAKE_PAT);
    expect(t.logs.join("\n")).not.toContain(FAKE_PAT);
    expect(recordedCalls).toBe(1);
  });

  it("101文字の wish は記録せず、文字数を返して書き直しを頼む（拒否側）。結果は記録し、書き直せば記録する", async () => {
    const seen = seenBox();
    const task = t.queueTask({ memberId: "dev-implementer" });
    const { outcome, task: done } = await run(
      task,
      reporting(
        [
          { summary: "直しました", wish: "あ".repeat(101) },
          { summary: "直しました", wish: "い".repeat(100) },
        ],
        seen,
      ),
    );
    expect(outcome.status).toBe("done");
    expect(done.resultSummary).toBe("直しました");
    expect(seen.answers[0]?.message).toContain("101 文字");
    expect(seen.answers[0]?.message).toContain("記録していません");
    expect(seen.answers[1]?.message).toContain("要望も記録しました。");
    expect(listWishRows(t.db, { limit: 10 }).map((w) => w.text)).toEqual(["い".repeat(100)]);
  });

  it("「特になし」・空・wish なしは記録しない。1回の仕事で記録するのは1件まで（拒否側）", async () => {
    const seen = seenBox();
    const task = t.queueTask({ memberId: "dev-implementer" });
    await run(
      task,
      reporting(
        [
          { summary: "a", wish: "特になし" },
          { summary: "b", wish: "" },
          { summary: "c" },
          { summary: "d", wish: "1件目" },
          { summary: "e", wish: "2件目" },
        ],
        seen,
      ),
    );
    expect(seen.answers.slice(0, 3).map((a) => a.message)).toEqual(
      Array(3).fill("結果を記録しました。ほかに残った作業がなければ、これで仕事を終えてください。"),
    );
    expect(seen.answers[4]?.message).toContain("1回の仕事で1件です");
    expect(listWishRows(t.db, { limit: 10 }).map((w) => w.text)).toEqual(["1件目"]);
  });

  it("wish が文字列でなければ記録せず書き直しを頼み、知らない引数（wishes）は invalid_input（拒否側）", async () => {
    const seen = seenBox();
    await run(
      t.queueTask({ memberId: "dev-implementer" }),
      reporting(
        [{ summary: "a", wish: 42 }, { summary: "a", wishes: "x" }, { summary: "ok" }],
        seen,
      ),
    );
    expect(seen.answers[0]?.message).toContain("文字列で書いてください（記録していません）");
    expect(seen.answers[1]?.error).toBe("invalid_input");
    expect(listWishRows(t.db, { limit: 10 })).toEqual([]);
  });

  it("collect: false なら CLAUDE.md で頼まず、wish を渡されても記録しない（拒否側）", async () => {
    t.reloadConfig({ ...CEO_FILES, aicoop: { wishes: { collect: false } } });
    const seen = seenBox();
    await run(
      t.queueTask({ memberId: "dev-implementer" }),
      reporting([{ summary: "a", wish: "記録しないはず" }], seen),
    );
    expect(seen.claudeMd).not.toContain("`wish` には");
    expect(seen.reportKeys).toEqual(["summary", "files"]);
    expect(seen.answers[0]?.message).toBe(
      "結果を記録しました。ほかに残った作業がなければ、これで仕事を終えてください。",
    );
    expect(listWishRows(t.db, { limit: 10 })).toEqual([]);
    expect(recordedCalls).toBe(0);
  });

  it("D-284 の6：要望を書けなくても（state.db のエラー）、report_result はエラーにせず結果を記録し、要望は記録できなかったと答える", async () => {
    t.db.sqlite.exec(
      "CREATE TRIGGER wishes_broken BEFORE INSERT ON wishes BEGIN SELECT RAISE(ABORT, 'テストのために書けなくした'); END;",
    );
    const seen = seenBox();
    const { outcome, task } = await run(
      t.queueTask({ memberId: "dev-implementer" }),
      reporting([{ summary: "直しました", wish: "ログを画面で読みたい" }], seen),
    );
    expect(outcome.status).toBe("done");
    expect(task.resultSummary).toBe("直しました");
    expect(seen.answers[0]?.error).toBeUndefined();
    expect(seen.answers[0]?.message).toBe(
      "結果を記録しました。要望は記録できませんでした（結果は記録しました）。ほかに残った作業がなければ、これで仕事を終えてください。",
    );
    expect(t.logs.join("\n")).toContain("社員の要望を記録できませんでした");
    expect(t.logs.join("\n")).not.toContain("ログを画面で読みたい");
    t.db.sqlite.exec("DROP TRIGGER wishes_broken");
    expect(listWishRows(t.db, { limit: 10 })).toEqual([]);
    expect(recordedCalls).toBe(0);
  });

  it("拒否：会話でないタスクには send_wish を見せず、呼んでも not_allowed で記録しない", async () => {
    const seen = seenBox();
    const task = t.queueTask({ memberId: "dev-implementer" });
    driverFor(task).claude = async (claude) => {
      seen.tools = await claude.listTools();
      claude.emit(fakeEvents.init("sess-no-send"));
      seen.answers.push(parse(await claude.callTool("send_wish", { text: "タスクから送る" })));
      await claude.callTool("report_result", { summary: "直しました", files: [] });
      claude.emit(fakeEvents.result());
      return 0;
    };
    const outcome = await startRun(t.env, { taskId: task.id, config: t.config }).done;
    expect(outcome.status).toBe("done");
    expect(seen.tools).not.toContain("send_wish");
    expect(seen.answers[0]?.error).toBe("not_allowed");
    expect(listWishRows(t.db, { limit: 10 })).toEqual([]);
    expect(recordedCalls).toBe(0);
  });
});

describe("5.20 の受け入れ条件・D-285 の3：頭が接続先の社員の要望は、頭を残して記録する（CEO には渡さない）", () => {
  let fake: FakeModelEndpoint;
  beforeEach(async () => {
    fake = await startFakeModelEndpoint({ models: ["qwen3"] });
  });
  afterEach(async () => fake.close());

  /** 頭が接続先 strata の役職 local と、その社員 dev-local を足す */
  function useLocalMember(): void {
    const files: CompanyFiles = {
      ...CEO_FILES,
      aicoop: {
        model_endpoints: { strata: { name: "Strata", url: fake.origin(), secret: "strata-key" } },
      },
      roles: {
        ...(CEO_FILES.roles ?? DEFAULT_ROLES),
        local: { name: "ローカル担当", allow: [], model: "qwen3", endpoint: "strata" },
      },
      members: {
        ...CEO_FILES.members,
        "dev-local": { name: "ローカルAI", group: "dev", role: "local" },
      },
    };
    t.reloadConfig(files);
    t.setSecret("strata-key", "static_token", { token: "sk-local-TESTKEY-0123456789" });
  }

  it("頭が接続先の社員の会話の send_wish も、brain を endpoint:<ID> として記録する", async () => {
    useLocalMember();
    const task = t.queueTask({
      memberId: "dev-local",
      triggerKind: "chat",
      thread: "chat-v_01J0000000000000000000000L",
      purpose: "要約して",
      doneWhen: "オーナーの発言に、返事の文で答えた",
    });
    const answers: Record<string, unknown>[] = [];
    let tools: string[] = [];
    const { outcome } = await run(task, async (claude) => {
      tools = await claude.listTools();
      claude.emit(fakeEvents.init("local-chat"));
      answers.push(parse(await claude.callTool("send_wish", { text: "長い文脈を一度に読みたい" })));
      claude.emit(fakeEvents.result({ result: "はい" }));
      return 0;
    });
    expect(outcome.status).toBe("done");
    expect(tools).toContain("send_wish");
    expect(answers[0]).toEqual({ ok: true, message: "要望を記録しました。" });
    expect(listWishRows(t.db, { limit: 10 })).toEqual([
      expect.objectContaining({
        text: "長い文脈を一度に読みたい",
        memberId: "dev-local",
        source: "send_wish",
        brain: "endpoint:strata",
      }),
    ]);
  });

  it("頭が接続先の役職の wish は、brain を endpoint:<ID> として記録する", async () => {
    useLocalMember();
    const seen = seenBox();
    const { outcome } = await run(
      t.queueTask({ memberId: "dev-local" }),
      reporting([{ summary: "まとめました", wish: "長い文脈を読みたい" }], seen),
    );
    expect(outcome.status).toBe("done");
    expect(listWishRows(t.db, { limit: 10 })).toEqual([
      expect.objectContaining({
        text: "長い文脈を読みたい",
        memberId: "dev-local",
        roleId: "local",
        brain: "endpoint:strata",
      }),
    ]);
  });
});

describe("5.20 の2・D-282：会話のターンの send_wish", () => {
  const chatTask = (thread = "chat-v_01J0000000000000000000000A") =>
    t.queueTask({
      memberId: "dev-implementer",
      triggerKind: "chat",
      thread,
      purpose: "README の直すところを教えて",
      doneWhen: "オーナーの発言に、返事の文で答えた",
    });

  function chatting(
    calls: Array<readonly [string, Record<string, unknown>]>,
    seen: Seen,
  ): FakeClaude {
    return async (claude) => {
      seen.claudeMd = readFileSync(claude.hostPath("/home/agent/.claude/CLAUDE.md"), "utf8");
      seen.tools = await claude.listTools();
      seen.reportKeys = await reportKeysOf(claude);
      claude.emit(fakeEvents.init("chat-sess"));
      for (const [name, args] of calls) seen.answers.push(parse(await claude.callTool(name, args)));
      claude.emit(fakeEvents.result({ result: "はい" }));
      return 0;
    };
  }

  it("その日にまだ送っていない会話のターンだけ send_wish を見せ、「会話の返し方」で頼む。送れば記録し、同じ日の次のターンでは見せず呼べない（拒否側）。次の日にはまた送れる", async () => {
    // 2026-11-28T00:00Z は Asia/Tokyo の 09:00
    const first = seenBox();
    await run(chatTask(), chatting([["send_wish", { text: `鍵 ${FAKE_PAT} を回したい` }]], first));
    expect(first.tools).toContain("send_wish");
    expect(first.claudeMd).toContain("`mcp__aicoop__send_wish` に100文字以内で送ってください");
    expect(first.claudeMd).not.toContain("`wish` には");
    // D-282 の7：会話のターンでは report_result の定義に wish を出さない
    expect(first.reportKeys).toEqual(["summary", "files"]);
    expect(first.answers[0]).toEqual({ ok: true, message: "要望を記録しました。" });
    const [wish] = listWishRows(t.db, { limit: 10 });
    expect(wish).toMatchObject({
      text: "鍵 **** を回したい",
      source: "send_wish",
      triggerKind: "chat",
      thread: "chat-v_01J0000000000000000000000A",
    });

    // 同じ日（Asia/Tokyo の 23:59）
    t.clock.set("2026-11-28T14:59:00.000Z");
    const second = seenBox();
    await run(chatTask(), chatting([["send_wish", { text: "もう1つ" }]], second));
    expect(second.tools).not.toContain("send_wish");
    expect(second.claudeMd).not.toContain("send_wish");
    expect(second.answers[0]?.error).toBe("not_allowed");

    // 別の会話なら、同じ日でも送れる
    const other = seenBox();
    await run(
      chatTask("chat-v_01J0000000000000000000000B"),
      chatting([["send_wish", { text: "別の会話から" }]], other),
    );
    expect(other.answers[0]).toMatchObject({ ok: true });

    // 次の日（Asia/Tokyo の 00:00）
    t.clock.set("2026-11-28T15:00:00.000Z");
    const third = seenBox();
    await run(chatTask(), chatting([["send_wish", { text: "次の日の要望" }]], third));
    expect(third.tools).toContain("send_wish");
    expect(third.answers[0]).toMatchObject({ ok: true });
    expect(listWishRows(t.db, { limit: 10 }).map((w) => w.text)).toEqual([
      "次の日の要望",
      "別の会話から",
      "鍵 **** を回したい",
    ]);
  });

  it("会話のターンで report_result に wish を書いても、記録せず send_wish を案内する（拒否側）", async () => {
    const seen = seenBox();
    await run(
      chatTask(),
      chatting([["report_result", { summary: "はい", files: [], wish: "x" }]], seen),
    );
    expect(seen.answers[0]?.message).toContain("send_wish で送ってください");
    expect(listWishRows(t.db, { limit: 10 })).toEqual([]);
  });
});

describe("5.3.3・5.20 の6・D-287：list_wishes は CEO の見直しのタスクだけ", () => {
  function addWish(text: string, brain = "claude") {
    return insertWish(t.db, {
      text,
      memberId: brain === "claude" ? "dev-implementer" : "dev-local",
      roleId: brain === "claude" ? "implementer" : "local",
      groupId: "dev",
      brain,
      source: "report_result",
      taskId: "t_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
      runId: "r_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
      thread: "main",
      triggerKind: "manual",
      createdAt: t.clock.now().toISOString(),
    });
  }

  function reviewFor(task: Task, wishIds: string[]): string {
    const id = newId("wishReview", t.clock.now().getTime());
    insertWishReview(t.db, {
      id,
      taskId: task.id,
      reason: "owner",
      requestedBy: "owner:local",
      wishIds,
      createdAt: t.clock.now().toISOString(),
    });
    return id;
  }

  /** 道具の一覧と、list_wishes の答えを残して報告する偽の社員（CLAUDE.md の場所は呼ぶ側が渡す） */
  function probing(
    claudeMdPath: (claude: Parameters<FakeClaude>[0]) => string,
    seen: Seen,
    report: Record<string, unknown> = { summary: "ハーネスへの要望のまとめ：なし" },
  ): FakeClaude {
    return async (claude) => {
      seen.claudeMd = readFileSync(claudeMdPath(claude), "utf8");
      seen.tools = await claude.listTools();
      seen.reportKeys = await reportKeysOf(claude);
      claude.emit(fakeEvents.init("ceo-sess"));
      seen.answers.push(parse(await claude.callTool("list_wishes", {})));
      seen.answers.push(parse(await claude.callTool("report_result", { files: [], ...report })));
      claude.emit(fakeEvents.result());
      return 0;
    };
  }
  const boxMd = (claude: Parameters<FakeClaude>[0]) =>
    claude.hostPath("/home/agent/.claude/CLAUDE.md");
  const ceoMd = () => join(t.paths.memberHome("ceo"), ".claude", "CLAUDE.md");

  it("CEO でない社員の実行には list_wishes を見せず、呼んでも not_allowed（拒否側）。読んだことにもならない", async () => {
    const w = addWish("見せない要望");
    const ceoTask = t.queueTask({ memberId: "ceo", triggerKind: "ceo" });
    const reviewId = reviewFor(ceoTask, [w.id]);
    const seen = seenBox();
    await run(t.queueTask({ memberId: "dev-implementer" }), probing(boxMd, seen));
    expect(seen.tools).not.toContain("list_wishes");
    expect(seen.claudeMd).not.toContain("社員の要望の見直し");
    expect(seen.answers[0]?.error).toBe("not_allowed");
    expect(JSON.stringify(seen.answers)).not.toContain("見せない要望");
    expect(getWishReview(t.db, reviewId)?.readAt).toBeNull();
  });

  it("見直しでない CEO のタスクにも list_wishes を見せない（拒否側）。CEO のふつうのタスクの wish は記録する", async () => {
    addWish("見せない要望");
    const seen = seenBox();
    await run(
      t.queueTask({ memberId: "ceo", purpose: "週の計画を立てる" }),
      probing(ceoMd, seen, { summary: "立てました", wish: "部署の予算を見たい" }),
    );
    expect(seen.tools).not.toContain("list_wishes");
    expect(seen.answers[0]?.error).toBe("not_allowed");
    expect(seen.claudeMd).toContain("`wish` には、AIcoop");
    expect(seen.reportKeys).toEqual(["summary", "files", "wish"]);
    expect(listWishRows(t.db, { limit: 10 }).map((w) => [w.memberId, w.text])).toContainEqual([
      "ceo",
      "部署の予算を見たい",
    ]);
  });

  it("CEO の見直しのタスクには list_wishes を見せ、渡した claude の要望だけを囲んで返し、読んだ時刻を残す。このタスクでは wish を頼まず記録しない", async () => {
    const a = addWish("ログを画面で読みたい");
    const local = addWish("接続先の要望", "endpoint:strata");
    const ceoTask = t.queueTask({ memberId: "ceo", triggerKind: "ceo", thread: "harness-wishes" });
    const reviewId = reviewFor(ceoTask, [a.id, local.id]);
    const seen = seenBox();
    const { outcome } = await run(
      ceoTask,
      probing(ceoMd, seen, { summary: "まとめ", wish: "記録しないはず" }),
    );
    expect(outcome.status).toBe("done");
    expect(seen.tools).toContain("list_wishes");
    expect(seen.tools).not.toContain("send_wish");
    expect(seen.claudeMd).toContain("## 社員の要望の見直し");
    expect(seen.claudeMd).not.toContain("`wish` には");
    expect(seen.reportKeys).toEqual(["summary", "files"]);
    expect(seen.answers[0]).toMatchObject({ review_id: reviewId, total: 1 });
    const text = seen.answers[0]?.wishes as string;
    expect(text.startsWith(EXTERNAL_TEXT_BEGIN)).toBe(true);
    expect(text).toContain("ログを画面で読みたい");
    expect(text).not.toContain("接続先の要望");
    expect(getWishReview(t.db, reviewId)?.readAt).not.toBeNull();
    expect(listWishRows(t.db, { limit: 10 }).map((w) => w.text)).not.toContain("記録しないはず");
  });
});
