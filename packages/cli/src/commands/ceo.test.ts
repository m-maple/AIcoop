import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeDaemon, startFakeDaemon } from "../testing/fake-daemon.ts";
import { TASK_ID, taskView } from "../testing/fixtures.ts";
import { createTestCli, type TestCli } from "../testing/harness.ts";

let cli: TestCli;
let daemon: FakeDaemon;
beforeEach(async () => {
  cli = createTestCli();
  await cli.run(["init", "--template", "sample"]);
  daemon = await startFakeDaemon(cli.home);
  daemon.on("POST /ceo/messages", (req) => ({
    status: 201,
    body: {
      task: taskView({
        member_id: "ceo",
        group_id: "ceo",
        purpose: (req.body as { message: string }).message,
      }),
    },
  }));
});
afterEach(async () => {
  await daemon.close();
  cli.cleanup();
});

describe("9.1 aicoop ceo：POST /ceo/messages で CEO に頼む（5.11 の4）", () => {
  it("メッセージを送り、作ったタスクの ID と次の案内を出す", async () => {
    const r = await cli.run(["ceo", "来週の発表の準備を進めて"]);
    expect(r.code, r.stderr).toBe(0);
    const req = daemon.requests.find((x) => x.method === "POST" && x.path === "/ceo/messages");
    expect(req?.authorization).toBe("Bearer test-api-token-0123456789");
    expect(req?.body).toEqual({ message: "来週の発表の準備を進めて" });
    expect(r.stdout).toContain(TASK_ID);
    expect(r.stdout).toContain(`aicoop logs ${TASK_ID}`);
    expect(r.stdout).toContain("来週の発表の準備を進めて");
  });

  it("--json はタスクをそのまま出す", async () => {
    const r = await cli.run(["ceo", "頼みます", "--json"]);
    expect(JSON.parse(r.stdout).member_id).toBe("ceo");
  });

  it("拒否：CEO がいなければ（A-4）、daemon の理由と案内を出して終了コード 1", async () => {
    daemon.on("POST /ceo/messages", {
      status: 422,
      body: { error: "no_ceo", message: "CEO がいません。members.yaml に CEO を足してください" },
    });
    const r = await cli.run(["ceo", "頼みます"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("CEO がいません");
    expect(r.stderr).toContain("▼ [P4]");
  });

  for (const [name, args] of [
    ["メッセージがない", ["ceo"]],
    ["メッセージが空", ["ceo", "  "]],
    ["2000文字を超える", ["ceo", "あ".repeat(2001)]],
  ] as const) {
    it(`拒否：${name}なら API を呼ばずに終了コード 2`, async () => {
      const r = await cli.run([...args]);
      expect(r.code).toBe(2);
      expect(daemon.requests.filter((x) => x.method === "POST")).toHaveLength(0);
    });
  }
});
