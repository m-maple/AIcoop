/**
 * D-86 の3：CEO の記憶。CEO はファイルの道具を持たないので、save_memory で MEMORY.md を書き換える。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CEO_FILES } from "../testing/company-config.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";
import { createTestRunEnv, type TestRunEnv } from "../testing/run-env.ts";
import { createStartRun } from "./execute.ts";

const startRun = createStartRun({ stopWaitMs: 2000 });

let t: TestRunEnv;
let none: FakeBoxDriver;
beforeEach(() => {
  t = createTestRunEnv({ files: CEO_FILES });
  none = new FakeBoxDriver(undefined, "none");
  t.env = { ...t.env, drivers: { vm: t.driver, none } };
});
afterEach(() => t.cleanup());

async function runCeo(claude: FakeClaude) {
  none.claude = claude;
  const task = t.queueTask({ memberId: "ceo", purpose: "週の計画を立てる" });
  return startRun(t.env, { taskId: task.id, config: t.config }).done;
}

function parse(result: CallToolResult): Record<string, unknown> {
  const first = result.content[0];
  return JSON.parse(first?.type === "text" ? first.text : "null");
}

function calling(
  calls: ReadonlyArray<readonly [string, Record<string, unknown>]>,
  results: CallToolResult[],
): FakeClaude {
  return async (claude) => {
    claude.emit(fakeEvents.init("ceo-sess"));
    for (const [name, args] of calls) results.push(await claude.callTool(name, args));
    await claude.reportResult("済");
    claude.emit(fakeEvents.result());
    return 0;
  };
}

describe("D-86 の3：CEO の記憶（save_memory）", () => {
  it("save_memory で書いた MEMORY.md が、次の CEO の実行の「あなたの記憶」に入る", async () => {
    const results: CallToolResult[] = [];
    await runCeo(
      calling([["save_memory", { content: "## 索引\n- 開発部は PR が速い\n" }]], results),
    );
    expect(results[0] && parse(results[0])).toMatchObject({ saved: true });
    expect(readFileSync(join(t.paths.memberMemory("ceo"), "MEMORY.md"), "utf8")).toBe(
      "## 索引\n- 開発部は PR が速い\n",
    );

    let claudeMd = "";
    await runCeo(async (claude) => {
      claudeMd = readFileSync(join(t.paths.memberHome("ceo"), ".claude", "CLAUDE.md"), "utf8");
      await claude.reportResult("済");
      return 0;
    });
    expect(claudeMd).toContain("# あなたの記憶\n\n## 索引\n- 開発部は PR が速い\n");
    expect(claudeMd).toContain("`mcp__aicoop__save_memory`");
  });

  it("拒否側：16KB を超える・制御文字を含む・文字列でない・知らない引数は invalid_input で、記憶を変えない", async () => {
    const results: CallToolResult[] = [];
    await runCeo(
      calling(
        [
          ["save_memory", { content: "x".repeat(16 * 1024 + 1) }],
          ["save_memory", { content: "a\u001b[2Jb" }],
          ["save_memory", { content: 1 }],
          ["save_memory", { content: "x", path: "../../secrets.json" }],
        ],
        results,
      ),
    );
    expect(results.map((r) => parse(r).error)).toEqual([
      "invalid_input",
      "invalid_input",
      "invalid_input",
      "invalid_input",
    ]);
    expect(existsSync(join(t.paths.memberMemory("ceo"), "MEMORY.md"))).toBe(false);
  });
});
