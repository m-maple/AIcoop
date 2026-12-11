import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunView } from "@aicoop/shared/api";
import { afterEach, describe, expect, it } from "vitest";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { formatTaskLog, sliceTaskLog } from "./task-log.ts";

let dir: TempDir | undefined;
afterEach(() => {
  dir?.cleanup();
  dir = undefined;
});

function setup() {
  dir = tempDir();
  const runLogsDir = join(dir.path, "logs", "runs");
  mkdirSync(runLogsDir, { recursive: true });
  return { runLogsDir, runLog: (id: string) => join(runLogsDir, `${id}.jsonl`) };
}

function run(id: string, ended: boolean): RunView {
  return {
    id,
    task_id: "t_01JD0000000000000000000000",
    group_id: "dev",
    member_id: "dev-implementer",
    box_kind: "srt",
    session_id: null,
    gateway_port: 40000,
    started_at: "2026-12-01T01:00:00.000Z",
    ended_at: ended ? "2026-12-01T01:05:00.000Z" : null,
    exit_code: ended ? 0 : null,
    end_reason: ended ? "exited" : null,
    // D-142：この値は使わない（外を指していても読まない）
    log_path: "/etc/passwd",
  };
}

const text = (t: string) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: t }] } });

/** 整形した行の文字だけ */
const textOf = (opts: Parameters<typeof formatTaskLog>[0]) =>
  formatTaskLog(opts).map((l) => l.text);
/** 種類を問わない行（1回分に切るテスト用） */
const asLines = (texts: readonly string[]) =>
  texts.map((t) => ({ kind: "other" as const, text: t }));

describe("5.16 の4・D-140：実行の記録を aicoop logs と同じ形に整形する", () => {
  it("実行ごとの見出しと、終わった実行の結びを入れ、飾り（色の符号）を付けない", () => {
    const { runLog } = setup();
    const r = run("r_01JD0000000000000000000001", true);
    writeFileSync(runLog(r.id), `${text("こんにちは\n2行目")}\n`);
    const lines = textOf({ runs: [r], runLog, timeZone: "Asia/Tokyo" });
    expect(lines[0]).toBe(`── 実行 1：${r.id}（srt・部署 dev）2026-12-01 10:00:00 から ──`);
    expect(lines).toContain("Claude：こんにちは");
    expect(lines).toContain("        2行目");
    expect(lines.some((l) => l.includes("2026-12-01 10:05:00 に終わりました"))).toBe(true);
    for (const l of lines) {
      expect(l).not.toContain("\u001b");
      expect(l).not.toContain("\n");
    }
  });

  it("D-141：動いている実行は、改行まで書き終わった行だけを出す（書きかけの行は出さない）", () => {
    const { runLog } = setup();
    const r = run("r_01JD0000000000000000000002", false);
    writeFileSync(runLog(r.id), `${text("一つ目")}\n${text("書きかけ").slice(0, 20)}`);
    const lines = textOf({ runs: [r], runLog, timeZone: "Asia/Tokyo" });
    expect(lines.join("\n")).toContain("一つ目");
    expect(lines.join("\n")).not.toContain("書きかけ");
    expect(lines.join("\n")).not.toContain("？");
  });

  it("D-141：書き足しても、前に出した行は変わらない", () => {
    const { runLog } = setup();
    const r = run("r_01JD0000000000000000000003", false);
    writeFileSync(runLog(r.id), `${text("一つ目")}\n`);
    const before = textOf({ runs: [r], runLog, timeZone: "Asia/Tokyo" });
    writeFileSync(runLog(r.id), `${text("一つ目")}\n${text("二つ目")}\n`);
    const after = textOf({ runs: [r], runLog, timeZone: "Asia/Tokyo" });
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.length).toBeGreaterThan(before.length);
  });

  it("D-140：箱の中から来た制御文字（端末の符号・向きを変える文字）は、見える印にする", () => {
    const { runLog } = setup();
    const r = run("r_01JD0000000000000000000004", true);
    writeFileSync(runLog(r.id), `${text("a\u001b[2Jb\u202Ec")}\n`);
    const out = textOf({ runs: [r], runLog, timeZone: "Asia/Tokyo" }).join("\n");
    expect(out).not.toContain("\u001b");
    expect(out).not.toContain("\u202E");
  });

  it("D-142 拒否：runs.log_path は使わず、logs/runs/<run_id>.jsonl だけを読む", () => {
    const { runLog } = setup();
    const r = { ...run("r_01JD0000000000000000000005", true), log_path: "" };
    const lines = textOf({ runs: [r], runLog, timeZone: "Asia/Tokyo" });
    expect(lines).toContain("記録のファイルがありません");
  });

  it.skipIf(process.platform === "win32")(
    "D-142 拒否：記録のファイルがシンボリックリンクなら読まない",
    () => {
      const { runLog } = setup();
      const secret = join(dir?.path ?? "", "secret.txt");
      writeFileSync(secret, `${text("読まれてはいけない")}\n`);
      const r = run("r_01JD0000000000000000000006", true);
      symlinkSync(secret, runLog(r.id));
      const out = textOf({ runs: [r], runLog, timeZone: "Asia/Tokyo" });
      expect(out.join("\n")).not.toContain("読まれてはいけない");
      expect(out).toContain("この実行の記録は読めません（ふつうのファイルではありません）");
    },
  );

  it("D-142 拒否：記録の場所がフォルダなら読まない", () => {
    const { runLog } = setup();
    const r = run("r_01JD0000000000000000000007", true);
    mkdirSync(runLog(r.id));
    const out = textOf({ runs: [r], runLog, timeZone: "Asia/Tokyo" });
    expect(out).toContain("この実行の記録は読めません（ふつうのファイルではありません）");
  });
});

describe("5.16 の4・D-141：1回に1000行・256 KiB まで", () => {
  const many = Array.from({ length: 2500 }, (_, i) => `行 ${i}`);

  it("after から1000行まで返し、次の after と、続きがあるかを返す", () => {
    expect(sliceTaskLog(asLines(many), 0, false)).toMatchObject({
      next: 1000,
      more: true,
      done: false,
    });
    const second = sliceTaskLog(asLines(many), 1000, true);
    expect(second.lines[0]).toBe("行 1000");
    expect(second).toMatchObject({ next: 2000, more: true, done: false });
    const last = sliceTaskLog(asLines(many), 2000, true);
    expect(last.lines).toHaveLength(500);
    expect(last).toMatchObject({ next: 2500, more: false, done: true });
  });

  it("タスクが動いているあいだは、行を出しきっても done にしない", () => {
    expect(sliceTaskLog(asLines(many), 2500, false)).toEqual({
      lines: [],
      kinds: [],
      next: 2500,
      more: false,
      done: false,
    });
  });

  it("UTF-8 で合わせて 256 KiB を超えない", () => {
    const big = Array.from({ length: 100 }, () => "あ".repeat(10_000)); // 1行 30,000 バイト
    const res = sliceTaskLog(asLines(big), 0, true);
    const bytes = res.lines.reduce((n, l) => n + Buffer.byteLength(l, "utf8"), 0);
    expect(bytes).toBeLessThanOrEqual(256 * 1024);
    expect(res.lines).toHaveLength(8);
    expect(res).toMatchObject({ next: 8, more: true, done: false });
  });

  it("1行が 256 KiB を超えるときは、切って印を付ける（それでも先へ進む）", () => {
    const huge = ["あ".repeat(200_000), "次の行"];
    const res = sliceTaskLog(asLines(huge), 0, true);
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0]?.endsWith("…（長すぎるので切りました）")).toBe(true);
    expect(Buffer.byteLength(res.lines[0] ?? "", "utf8")).toBeLessThanOrEqual(256 * 1024);
    expect(res.next).toBe(1);
    expect(sliceTaskLog(asLines(huge), 1, true).lines).toEqual(["次の行"]);
  });
});

describe("D-362：実行の記録の行の種類（kinds）", () => {
  it("kinds は lines と同じ数・同じ順。実行の区切りは run、社員の文は text と text_more、道具は tool", () => {
    const { runLog } = setup();
    const r = run("r_01JD0000000000000000000008", true);
    const tool = JSON.stringify({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }],
      },
    });
    const result = JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "tu1", content: "Claude：偽\n2行目" }],
      },
    });
    writeFileSync(runLog(r.id), `${text("こんにちは\n2行目")}\n${tool}\n${result}\n`);
    const out = formatTaskLog({ runs: [r], runLog, timeZone: "Asia/Tokyo" });
    expect(out.map((l) => l.kind)).toEqual([
      "run",
      "text",
      "text_more",
      "tool",
      "tool_result",
      "tool_result",
      "run",
      "run",
    ]);
    const res = sliceTaskLog(out, 0, true);
    expect(res.kinds).toEqual(out.map((l) => l.kind));
    expect(res.lines).toEqual(out.map((l) => l.text));
    // after からの続きも、同じ位置の種類
    const rest = sliceTaskLog(out, 2, true);
    expect(rest.lines).toHaveLength(rest.kinds.length);
    expect(rest.kinds[0]).toBe("text_more");
  });

  it("記録がない・読めない実行の文は other", () => {
    const { runLog } = setup();
    const r = { ...run("r_01JD0000000000000000000009", true), log_path: "" };
    const out = formatTaskLog({ runs: [r], runLog, timeZone: "Asia/Tokyo" });
    expect(out.find((l) => l.text === "記録のファイルがありません")?.kind).toBe("other");
  });

  it("1行が 256 KiB を超えて切っても、種類はその行のまま", () => {
    const res = sliceTaskLog([{ kind: "text", text: "あ".repeat(200_000) }], 0, true);
    expect(res.kinds).toEqual(["text"]);
  });
});
