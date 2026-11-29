/**
 * 8.4 部署間の依頼の流れ（5.6）を、本物の daemon・本物の実行（startRun）・偽の箱で端から端まで通す。
 *
 * 実装AI（開発部）→ request_department（マーケ部、reply_as: task）→ マーケ部長AI（役員室）が
 * review_decision で pass（assign_to）→ SNS担当AI が report_result（files）→ 開発部の
 * /work/inbox/<ticket_id>/ に複製、依頼票は done → 実装AI に返しのタスク
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXTERNAL_TEXT_BEGIN } from "@aicoop/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { aicoopPaths } from "../paths.ts";
import { createStartRun } from "../run/execute.ts";
import { setSecret } from "../secrets/store.ts";
import { TICKET_FILES, writeCompanyFiles } from "../testing/company-config.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";
import { apiRequest, type TestRequest } from "../testing/http.ts";
import { TEST_ANTHROPIC_TOKEN } from "../testing/run-env.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { type DaemonHandle, startDaemon } from "./start.ts";

const TICKET_ID = /k_[0-9A-Z]{26}/;

interface Seen {
  readonly member: string;
  readonly prompt: string;
  readonly notes: Record<string, unknown>;
}

let dir: TempDir;
let daemon: DaemonHandle;
const seen: Seen[] = [];
const promptOf = (cmd: readonly string[]) => cmd[cmd.indexOf("-p") + 1] ?? "";
const textOf = (result: unknown) =>
  JSON.parse(
    ((result as { content: { text: string }[] }).content[0] as { text: string }).text,
  ) as Record<string, unknown>;

const claude: FakeClaude = async (c) => {
  const prompt = promptOf(c.cmd);
  const notes: Record<string, unknown> = {};
  seen.push({ member: c.spec.memberId, prompt, notes });
  c.emit(fakeEvents.init(`sess-${seen.length}`));
  switch (c.spec.memberId) {
    case "dev-implementer": {
      if (prompt.includes("の結果が届いた")) {
        await c.reportResult("告知文を確かめました");
        break;
      }
      notes.tools = await c.listTools();
      notes.ticket = await c.callTool("request_department", {
        to: "marketing",
        purpose: "v1.2 のリリースの告知文を2案",
        context: "新機能：CSV の書き出し",
        done_when: "告知文.md を files で返した",
        reply_as: "task",
      });
      await c.reportResult("マーケ部に依頼しました");
      break;
    }
    case "mgr-marketing": {
      const id = prompt.match(TICKET_ID)?.[0] ?? "";
      notes.review = await c.callTool("review_decision", {
        item_id: id,
        decision: "pass",
        comment: "マーケ部の仕事として受けます",
        assign_to: "marketing-sns",
      });
      await c.reportResult(`${id} を受けました`);
      break;
    }
    case "marketing-sns": {
      const path = c.hostPath("/work/告知文.md");
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "案A：CSV で書き出せるようになりました\n");
      await c.reportResult("2案を書きました", ["告知文.md"]);
      break;
    }
  }
  c.emit(fakeEvents.result());
  return 0;
};

const api = (req: TestRequest) => apiRequest(daemon.port, { token: daemon.token, ...req });

async function waitFor<T>(what: string, get: () => Promise<T | undefined>, ms = 20_000) {
  const started = Date.now();
  for (;;) {
    const value = await get();
    if (value !== undefined) return value;
    if (Date.now() - started > ms) throw new Error(`待ちきれませんでした：${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

beforeAll(async () => {
  dir = tempDir();
  const home = join(dir.path, ".aicoop");
  writeCompanyFiles(home, TICKET_FILES);
  setSecret(aicoopPaths(home).secrets, "anthropic", "anthropic_oauth", {
    token: TEST_ANTHROPIC_TOKEN,
  });
  daemon = await startDaemon({
    home,
    startRun: createStartRun({ stopWaitMs: 2000 }),
    drivers: { vm: new FakeBoxDriver(claude) },
    port: 0,
  });
}, 30_000);

afterAll(async () => {
  await daemon?.stop();
  dir?.cleanup();
});

describe("8.4・5.6：部署間の依頼（依頼票）を本物の daemon で通す", () => {
  it("依頼票 → 部長のレビュー → 受け手の仕事 → 依頼元の inbox に複製 → 返しのタスク", async () => {
    const created = await api({
      method: "POST",
      path: "/tasks",
      body: {
        member: "dev-implementer",
        purpose: "v1.2 をリリースして、告知を頼む",
        done_when: "report_result で報告した",
        thread: "release-v1.2",
      },
    });
    expect(created.status, created.text).toBe(201);

    const done = await waitFor("依頼票の done", async () => {
      const res = await api({ path: "/tickets" });
      const ticket = res.json.tickets[0];
      return ticket?.status === "done" ? ticket : undefined;
    });
    expect(done).toMatchObject({
      from_group: "dev",
      to_group: "marketing",
      assigned_member: "marketing-sns",
      manager_comment: "マーケ部の仕事として受けます",
      reply_as: "task",
      depth: 1,
    });

    const dev = seen.find((s) => s.member === "dev-implementer");
    expect(dev?.notes.tools).toContain("request_department");
    expect(textOf(dev?.notes.ticket)).toMatchObject({ ok: true, status: "pending_review" });
    // 部長は依頼の中身を、外から来た文章として囲んだ本文で読んだ
    const review = seen.find((s) => s.member === "mgr-marketing");
    expect(review?.prompt).toContain(done.id);
    expect(review?.prompt).toContain(EXTERNAL_TEXT_BEGIN);
    expect(textOf(review?.notes.review)).toMatchObject({ ok: true, status: "accepted" });
    // 受け手の背景も囲む（5.6 の4）
    const sns = seen.find((s) => s.member === "marketing-sns");
    expect(sns?.prompt).toContain(EXTERNAL_TEXT_BEGIN);
    expect(sns?.prompt).toContain("新機能：CSV の書き出し");

    // 5.6 の5：開発部の /work/inbox/<ticket_id>/ に複製された
    const inbox = join(aicoopPaths(join(dir.path, ".aicoop")).groupWork("dev"), "inbox", done.id);
    expect(readFileSync(join(inbox, "告知文.md"), "utf8")).toContain("CSV で書き出せる");

    // 5.6 の6：reply_as: task なので、実装AI に同じスレッドで返しのタスク
    const reply = await waitFor("返しのタスクの終わり", async () => {
      const tasks = (await api({ path: "/tasks?status=done" })).json.tasks as Array<{
        member_id: string;
        trigger_kind: string;
        thread: string;
        ticket_id: string | null;
        purpose: string;
      }>;
      return tasks.find((t) => t.member_id === "dev-implementer" && t.trigger_kind === "ticket");
    });
    expect(reply).toMatchObject({
      thread: "release-v1.2",
      ticket_id: done.id,
      purpose: `依頼 ${done.id} の結果が届いた。内容を確かめて作業を続ける`,
    });
  }, 30_000);
});
