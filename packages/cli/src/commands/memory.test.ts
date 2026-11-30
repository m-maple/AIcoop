import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMMANDS } from "../registry.ts";
import { type FakeDaemon, startFakeDaemon } from "../testing/fake-daemon.ts";
import { createTestCli, type TestCli } from "../testing/harness.ts";

let cli: TestCli;
let daemon: FakeDaemon;
beforeEach(async () => {
  cli = createTestCli();
  await cli.run(["init", "--template", "sample"]);
  daemon = await startFakeDaemon(cli.home);
});
afterEach(async () => {
  await daemon.close();
  cli.cleanup();
});

const C1 = "1a2b3c4d5e6f".padEnd(40, "0");
const C2 = "abcdef012345".padEnd(40, "0");

const view = {
  member_id: "dev-implementer",
  dir: "/home/owner/.aicoop/data/members/dev-implementer/memory",
  exists: true,
  running: false,
  entries: [
    { path: "MEMORY.md", kind: "file", bytes: 40 },
    { path: "evil", kind: "link", bytes: 0 },
  ],
  entries_truncated: false,
  index: { text: "# 索引\n- 手順は how.md\u001b[2J\n", note: null, bytes: 40, truncated: false },
  history: [
    {
      commit: C1,
      time: "2026-12-01T10:00:00+09:00",
      message: "実行のあと（タスク t_1）",
      files: [{ path: "MEMORY.md", added: 2, deleted: 0 }],
    },
  ],
};

describe("9.1 aicoop memory（D-88）", () => {
  it("memory show・reset・restore が 9.1 の表のとおりにある", () => {
    const names = COMMANDS.map((c) => c.name);
    expect(names).toEqual(
      expect.arrayContaining(["memory show", "memory reset", "memory restore"]),
    );
  });

  it("show：GET /memory/{member} のファイル・MEMORY.md・履歴を出す。制御文字は取り除く", async () => {
    daemon.on("GET /memory/dev-implementer", { status: 200, body: view });
    const r = await cli.run(["memory", "show", "dev-implementer"]);
    expect(r.code, r.stderr).toBe(0);
    const req = daemon.requests.find((x) => x.path === "/memory/dev-implementer");
    expect(req?.authorization).toBe("Bearer test-api-token-0123456789");
    expect(r.stdout).toContain("- 手順は how.md");
    expect(r.stdout).not.toContain("\u001b[2J");
    expect(r.stdout).toContain("リンク（辿りません）");
    expect(r.stdout).toContain("1a2b3c4d5e6f");
    expect(r.stdout).toContain("実行のあと（タスク t_1）");
  });

  it("show --commit：その記録の差分を出す", async () => {
    daemon.on(`GET /memory/dev-implementer/commits/${C1.slice(0, 12)}`, {
      status: 200,
      body: {
        member_id: "dev-implementer",
        commit: C1,
        patch: "+- 手順は how.md\n",
        truncated: false,
      },
    });
    const r = await cli.run(["memory", "show", "dev-implementer", "--commit", C1.slice(0, 12)]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("+- 手順は how.md");
  });

  it("reset：POST /memory/{member}/reset。戻し方を出す", async () => {
    daemon.on("POST /memory/dev-implementer/reset", {
      status: 200,
      body: { member_id: "dev-implementer", before: C2, after: C1 },
    });
    const r = await cli.run(["memory", "reset", "dev-implementer"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("記憶を消しました");
    expect(r.stdout).toContain(`aicoop memory restore dev-implementer ${C2.slice(0, 12)}`);
  });

  it("restore：POST /memory/{member}/restore に { commit } を送る", async () => {
    daemon.on("POST /memory/dev-implementer/restore", {
      status: 200,
      body: { member_id: "dev-implementer", before: C1, after: C2, restored: C2 },
    });
    const r = await cli.run(["memory", "restore", "dev-implementer", C2.slice(0, 12)]);
    expect(r.code, r.stderr).toBe(0);
    const req = daemon.requests.find((x) => x.path === "/memory/dev-implementer/restore");
    expect(req?.body).toEqual({ commit: C2.slice(0, 12) });
    expect(r.stdout).toContain(`記録 ${C2.slice(0, 12)} に戻しました`);
  });

  it("拒否：社員の ID・記録の ID の形が違えば、daemon を呼ばずに使い方のエラー", async () => {
    for (const args of [
      ["memory", "show", "../x"],
      ["memory", "show", "dev-implementer", "--commit", "HEAD"],
      ["memory", "restore", "dev-implementer", "--hard"],
      ["memory", "restore", "dev-implementer"],
      ["memory", "reset"],
    ]) {
      const r = await cli.run(args);
      expect(r.code, args.join(" ")).not.toBe(0);
    }
    expect(daemon.requests.filter((x) => x.path.startsWith("/memory"))).toEqual([]);
  });

  it("拒否：社員が動いているあいだ（409）は、理由を出して終了コード 1", async () => {
    daemon.on("POST /memory/dev-implementer/reset", {
      status: 409,
      body: {
        error: "invalid_state",
        message: "この社員はいま動いています。終わってから消してください",
      },
    });
    const r = await cli.run(["memory", "reset", "dev-implementer"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("いま動いています");
  });
});
