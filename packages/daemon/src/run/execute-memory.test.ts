/**
 * D-86・D-87：社員の記憶を、実行をまたいで残し、プロンプトに入れ、実行の前と後に記録する。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type TestContext } from "vitest";
import { MemoryHistory } from "../memory/history.ts";
import { type FakeClaude, fakeEvents } from "../testing/fake-box.ts";
import { createTestRunEnv, type TestRunEnv } from "../testing/run-env.ts";
import { createStartRun } from "./execute.ts";

const hasGit = spawnSync("git", ["--version"]).status === 0;
const startRun = createStartRun({ stopWaitMs: 2000 });

let t: TestRunEnv;
beforeEach(() => {
  t = createTestRunEnv();
});
afterEach(() => t.cleanup());

async function runOnce(claude: FakeClaude, memberId = "dev-implementer") {
  t.driver.claude = claude;
  const task = t.queueTask({ memberId });
  const outcome = await startRun(t.env, { taskId: task.id, config: t.config }).done;
  return { task, outcome };
}

/** CLAUDE.md を読み、記憶のフォルダに書いて報告する偽の Claude Code */
function claudeWriting(memory: string | null, seen: { claudeMd?: string }): FakeClaude {
  return async (claude) => {
    claude.emit(fakeEvents.init("sess-1"));
    seen.claudeMd = readFileSync(claude.hostPath("/home/agent/.claude/CLAUDE.md"), "utf8");
    if (memory !== null) writeFileSync(claude.hostPath("/memory/MEMORY.md"), memory);
    await claude.reportResult("やりました", []);
    claude.emit(fakeEvents.result());
    return 0;
  };
}

function sectionOf(md: string, heading: string): string | null {
  const start = md.indexOf(`${heading}\n`);
  if (start < 0) return null;
  const rest = md.slice(start + heading.length + 1);
  const next = rest.search(/\n# /);
  return (next < 0 ? rest : rest.slice(0, next)).trim();
}

function link(ctx: TestContext, target: string, path: string, type: "dir" | "file"): void {
  try {
    symlinkSync(target, path, process.platform === "win32" && type === "dir" ? "junction" : type);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM") ctx.skip();
    throw e;
  }
}

describe("D-86：社員の記憶は実行をまたいで残り、次の実行の「あなたの記憶」に入る", () => {
  it("1回目に書いた MEMORY.md が、掃除（5.4.4）で消えずに、2回目の CLAUDE.md に入る", async () => {
    const first: { claudeMd?: string } = {};
    const r1 = await runOnce(
      claudeWriting("## 索引\n- PR は小さく分ける\n", first),
      "dev-implementer",
    );
    expect(r1.outcome.status).toBe("done");
    expect(sectionOf(first.claudeMd ?? "", "# あなたの記憶")).toBeNull();
    expect(first.claudeMd).toContain("`/memory/MEMORY.md`");

    const second: { claudeMd?: string } = {};
    await runOnce(claudeWriting(null, second), "dev-implementer");
    expect(sectionOf(second.claudeMd ?? "", "# あなたの記憶")).toBe("## 索引\n- PR は小さく分ける");
    const md = second.claudeMd ?? "";
    expect(md.indexOf("# あなたの記憶")).toBeLessThan(md.indexOf("# 使える道具とルール"));
  });

  it("vm の箱には /memory に、その社員の記憶のフォルダだけをマウントする（ほかの社員の記憶は見えない）", async () => {
    await runOnce(claudeWriting(null, {}), "dev-implementer");
    const mounts = t.driver.lastBox.spec.mounts;
    expect(mounts).toContainEqual({
      hostPath: t.paths.memberMemory("dev-implementer"),
      guestPath: "/memory",
      readOnly: false,
    });
    const memoryMounts = mounts.filter(
      (m) => m.hostPath.includes(join("members")) && m.hostPath.endsWith("memory"),
    );
    expect(memoryMounts).toHaveLength(1);
  });

  it("拒否側（D-86 の1）：記憶のフォルダがリンクなら、実行を始めない", async (ctx) => {
    const outside = join(t.tmp.path, "outside");
    mkdirSync(outside, { recursive: true });
    const mem = t.paths.memberMemory("dev-implementer");
    mkdirSync(join(mem, ".."), { recursive: true });
    link(ctx, outside, mem, "dir");
    const { outcome } = await runOnce(claudeWriting(null, {}));
    expect(outcome.status).toBe("failed");
    expect(t.driver.boxes).toHaveLength(0);
  });

  it("拒否側（D-86 の5）：MEMORY.md がリンクなら、リンクの先を CLAUDE.md に入れない", async (ctx) => {
    const secret = join(t.tmp.path, "secrets.json");
    writeFileSync(secret, "ホストの秘密");
    const mem = t.paths.memberMemory("dev-implementer");
    mkdirSync(mem, { recursive: true });
    link(ctx, secret, join(mem, "MEMORY.md"), "file");
    const seen: { claudeMd?: string } = {};
    const { outcome } = await runOnce(claudeWriting(null, seen));
    expect(outcome.status).toBe("done");
    expect(seen.claudeMd).not.toContain("ホストの秘密");
    expect(sectionOf(seen.claudeMd ?? "", "# あなたの記憶")).toContain(
      "リンクなので読みませんでした",
    );
  });

  it("拒否側（D-86 の5）：UTF-8 でない MEMORY.md は、中身を入れない", async () => {
    const mem = t.paths.memberMemory("dev-implementer");
    mkdirSync(mem, { recursive: true });
    writeFileSync(join(mem, "MEMORY.md"), Buffer.from([0x41, 0xff, 0xfe, 0x42]));
    const seen: { claudeMd?: string } = {};
    await runOnce(claudeWriting(null, seen));
    expect(sectionOf(seen.claudeMd ?? "", "# あなたの記憶")).toContain("UTF-8 のテキストでない");
  });
});

describe.skipIf(!hasGit)("D-87：実行の前と後に、記憶を git で記録する", { timeout: 60_000 }, () => {
  it("オーナーが実行のあいだに直したものは「実行の前」、AI が書いたものは「実行のあと」に分かれる", async () => {
    const history = new MemoryHistory(t.paths);
    t.env = { ...t.env, memoryHistory: history };
    const mem = t.paths.memberMemory("dev-implementer");
    mkdirSync(mem, { recursive: true });
    writeFileSync(join(mem, "owner.md"), "オーナーが書いた");
    const { task } = await runOnce(claudeWriting("AI が書いた", {}));
    const log = (await history.log("dev-implementer")) ?? [];
    expect(log.map((c) => c.message.replace(/（.*）/, ""))).toEqual(["実行のあと", "実行の前"]);
    expect(log[0]?.message).toContain(task.id);
    expect(log[0]?.files.map((f) => f.path)).toEqual(["MEMORY.md"]);
    expect(log[1]?.files.map((f) => f.path)).toEqual(["owner.md"]);
  });

  it("D-87 の5：git がなくても、実行は止めない", async () => {
    t.env = { ...t.env, memoryHistory: new MemoryHistory(t.paths, { git: async () => null }) };
    const { outcome } = await runOnce(claudeWriting("AI が書いた", {}));
    expect(outcome.status).toBe("done");
    expect(t.logs.some((l) => l.includes("git がないので"))).toBe(true);
  });
});
