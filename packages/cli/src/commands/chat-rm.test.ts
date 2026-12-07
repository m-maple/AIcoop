import type { ConversationView } from "@aicoop/daemon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeDaemon, startFakeDaemon } from "../testing/fake-daemon.ts";
import { createTestCli, FakeInput, type TestCli } from "../testing/harness.ts";

const A = "v_01JD6V8X3S0Q5W7KQ9M2T4R6YA";
const B = "v_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
const C = "v_01JD6V8X3S0Q5W7KQ9M2T4R6YC";

function conversation(over: Partial<ConversationView> = {}): ConversationView {
  return {
    id: A,
    kind: "direct",
    member_id: "ceo",
    group_id: null,
    title: "CEO との会話",
    thread: `chat-${A}`,
    created_at: "2026-12-01T00:00:00.000Z",
    last_message_at: "2026-12-01T00:00:00.000Z",
    active_turns: 0,
    last_message_id: null,
    unread: false,
    orphaned: false,
    source: null,
    ...over,
  };
}

let cli: TestCli;
let daemon: FakeDaemon;
beforeEach(async () => {
  cli = createTestCli();
  await cli.run(["init", "--template", "sample"]);
  daemon = await startFakeDaemon(cli.home);
  daemon.on("GET /conversations", {
    body: {
      conversations: [
        conversation(),
        conversation({
          id: B,
          member_id: "old-writer",
          title: "解雇した社員との話",
          orphaned: true,
          active_turns: 1,
        }),
        conversation({
          id: C,
          kind: "room",
          member_id: null,
          group_id: "gone",
          title: "消した部署の部屋\u001b[2J",
          orphaned: true,
        }),
      ],
    },
  });
  daemon.on("POST /conversations/delete", (req) => ({
    body: { deleted: (req.body as { ids: string[] }).ids, cancelled: [] },
  }));
});
afterEach(async () => {
  await daemon.close();
  cli.cleanup();
});

const deletes = () =>
  daemon.requests.filter((r) => r.method === "POST" && r.path === "/conversations/delete");

describe("9.1・5.17 の13・D-169：aicoop chat rm", () => {
  it("会話の ID を並べて --yes で消す。--json なら応答をそのまま出す", async () => {
    const r = await cli.run(["chat", "rm", A, B, "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    expect(deletes().map((x) => x.body)).toEqual([{ ids: [A, B] }]);
    expect(r.stdout).toContain("2件の会話を消しました");
    const j = await cli.run(["chat", "rm", A, "--yes", "--json"]);
    expect(JSON.parse(j.stdout)).toEqual({ deleted: [A], cancelled: [] });
  });

  it("--orphaned は相手のいない会話をすべて消す。なければ何もしない", async () => {
    const r = await cli.run(["chat", "rm", "--orphaned", "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    expect(deletes().map((x) => x.body)).toEqual([{ ids: [B, C] }]);
    daemon.on("GET /conversations", { body: { conversations: [conversation()] } });
    const none = await cli.run(["chat", "rm", "--orphaned", "--yes"]);
    expect(none.code).toBe(0);
    expect(none.stdout).toContain("相手のいない会話はありません");
    expect(deletes()).toHaveLength(1);
  });

  it("端末では、題と動いている返事・戻せないことを出して [y/N] で確かめる。y で消す", async () => {
    const stdin = new FakeInput({ tty: true });
    const run = cli.start(["chat", "rm", B, C], { stdin, tty: true });
    for (let i = 0; i < 400 && !run.stderr.text.includes("[y/N]"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const asked = run.stderr.text;
    expect(asked).toContain("解雇した社員との話");
    expect(asked).toContain("動いている返事 1件を止めます");
    expect(asked).toContain("元には戻せません");
    expect(asked).toContain("仕事（タスク）・監査ログ・社員の記憶は残ります");
    // 拒否：題の中の端末の制御文字は、そのまま出さない
    expect(asked).not.toContain("\u001b[2J");
    stdin.type("y\n");
    const r = await run.done;
    expect(r.code, r.stderr).toBe(0);
    expect(deletes()).toHaveLength(1);
  });

  it("拒否：端末で y 以外なら消さない（終了コード 1）", async () => {
    const r = await cli.run(["chat", "rm", A], {
      stdin: new FakeInput({ tty: true, data: "n\n" }),
      tty: true,
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("取りやめました");
    expect(deletes()).toEqual([]);
  });

  it("拒否：端末でなく --yes もなければ、消さずに使い方の誤り（終了コード 2）", async () => {
    const r = await cli.run(["chat", "rm", A], { stdin: new FakeInput({ data: "y\n" }) });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--yes");
    expect(deletes()).toEqual([]);
  });

  it("拒否：ID がない・形の違う ID・ID と --orphaned の両方は、daemon に送らずに使い方の誤り（2）", async () => {
    for (const args of [
      ["chat", "rm", "--yes"],
      ["chat", "rm", "ceo", "--yes"],
      ["chat", "rm", A, "--orphaned", "--yes"],
    ]) {
      const r = await cli.run(args);
      expect(r.code, args.join(" ")).toBe(2);
    }
    expect(deletes()).toEqual([]);
  });

  it("拒否：一覧にない会話の ID は、送らずに失敗（1）", async () => {
    const r = await cli.run(["chat", "rm", "v_01JD6V8X3S0Q5W7KQ9M2T4R6YZ", "--yes"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("v_01JD6V8X3S0Q5W7KQ9M2T4R6YZ");
    expect(deletes()).toEqual([]);
  });

  it('aicoop chat の一覧に、会話の ID と「相手がいません」を出す。chat <社員ID> "<発言>" は今までどおり', async () => {
    const r = await cli.run(["chat"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(A);
    expect(r.stdout).toContain("相手がいません");
    // rm 以外の語は、今までどおり話す相手として読む（存在しない相手との最近の発言）
    const other = await cli.run(["chat", "dev-implementer"]);
    expect(other.code, other.stderr).toBe(0);
  });
});
