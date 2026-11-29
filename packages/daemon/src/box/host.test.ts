import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Box, BoxSpec, ExecLine } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { createHostDriver, hostProcessEnv } from "./host.ts";

const FAKE_CLAUDE = fileURLToPath(new URL("../testing/fake-host-claude.mjs", import.meta.url));

const spec: BoxSpec = {
  groupId: "ceo",
  memberId: "ceo",
  runId: "r_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
  kind: "none",
  mounts: [],
  env: {},
  secrets: [],
  network: {
    passthroughHosts: [],
    gatewayPort: 1,
    onRequest: async () => ({ action: "respond", status: 403, headers: {}, body: "" }),
  },
};

let dir: TempDir;
let boxes: Box[];
beforeEach(() => {
  dir = tempDir();
  boxes = [];
});
afterEach(async () => {
  for (const box of boxes) await box.destroy();
  dir.cleanup();
});

async function create(options = {}) {
  const box = await createHostDriver({
    claudeCommand: [process.execPath, FAKE_CLAUDE],
    ...options,
  }).create(spec);
  boxes.push(box);
  return box;
}

async function collect(handle: AsyncIterable<ExecLine>): Promise<ExecLine[]> {
  const lines: ExecLine[] = [];
  for await (const line of handle) lines.push(line);
  return lines;
}

function probe(): { argv: string[]; cwd: string; env: Record<string, string> } {
  return JSON.parse(readFileSync(join(dir.path, "fake-claude-probe.json"), "utf8"));
}

describe("5.11・4.4：箱なし（none）のドライバー", () => {
  it("claude をホストのプロセスとして、作業ディレクトリ・環境変数を決めて動かし、出力の行と終了コードを返す", async () => {
    const box = await create();
    const handle = box.exec(["claude", "-p", "AICOOP_FAKE_SLEEP", "--verbose"], {
      cwd: dir.path,
      env: { HOME: "/ceo-home", CLAUDE_CODE_OAUTH_TOKEN: "tok" },
    });
    const reading = collect(handle);
    // 眠っているあいだに止める
    await waitForFile(join(dir.path, "fake-claude-probe.json"));
    await box.kill();
    const code = await handle.exitCode;
    const lines = await reading;
    expect(code).not.toBe(0);
    expect(lines[0]?.stream).toBe("stdout");
    expect(JSON.parse(lines[0]?.line ?? "{}")).toMatchObject({ type: "system", subtype: "init" });
    expect(lines.some((l) => l.stream === "stderr" && l.line.includes("標準エラー"))).toBe(true);
    const seen = probe();
    expect(seen.argv).toEqual(["-p", "AICOOP_FAKE_SLEEP", "--verbose"]);
    expect(seen.env.HOME).toBe("/ceo-home");
    expect(seen.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("tok");
  });

  it("拒否：daemon の環境変数は引き継がない（PATH などの最小限だけ）", async () => {
    process.env.AICOOP_TEST_DAEMON_SECRET = "daemon-only";
    try {
      const env = hostProcessEnv({ A: "1" }, { B: "2" });
      expect(env).toMatchObject({ A: "1", B: "2" });
      expect(env).not.toHaveProperty("AICOOP_TEST_DAEMON_SECRET");
      for (const key of Object.keys(env)) {
        expect(["A", "B", "PATH", "SystemRoot", "PATHEXT", "TEMP", "TMP", "LANG"]).toContain(key);
      }

      const box = await create();
      const handle = box.exec(["claude", "-p", "AICOOP_FAKE_SLEEP"], { cwd: dir.path, env: {} });
      await waitForFile(join(dir.path, "fake-claude-probe.json"));
      await box.kill();
      await handle.exitCode;
      expect(probe().env).not.toHaveProperty("AICOOP_TEST_DAEMON_SECRET");
    } finally {
      delete process.env.AICOOP_TEST_DAEMON_SECRET;
    }
  });

  it("拒否：claude のほかのコマンドは動かせない", async () => {
    const box = await create();
    for (const cmd of [["sh", "-c", "cat secrets.json"], ["node"], []]) {
      expect(() => box.exec(cmd, { cwd: dir.path })).toThrow(/claude だけ/);
    }
  });

  it("拒否：資格・マウントを渡された実行、none 以外の箱は作らない", async () => {
    const driver = createHostDriver({ claudeCommand: [process.execPath, FAKE_CLAUDE] });
    expect(driver.kind).toBe("none");
    await expect(
      driver.create({
        ...spec,
        secrets: [{ env: "GITHUB_TOKEN", hosts: ["github.com"], value: "x" }],
      }),
    ).rejects.toThrow(/資格/);
    await expect(
      driver.create({ ...spec, mounts: [{ hostPath: "/", guestPath: "/", readOnly: false }] }),
    ).rejects.toThrow(/マウント/);
    await expect(driver.create({ ...spec, kind: "vm" })).rejects.toThrow();
  });

  it("claude が見つからなければ、終了コード 127 で終わる", async () => {
    const box = await createHostDriver({
      claudeCommand: [join(dir.path, "no-such-claude")],
    }).create(spec);
    boxes.push(box);
    const handle = box.exec(["claude", "-p", "x"], { cwd: dir.path });
    const lines = await collect(handle);
    expect(await handle.exitCode).toBe(127);
    expect(lines.at(-1)?.line).toMatch(/起動できませんでした/);
  });

  it("destroy したあとは、もう動かせない", async () => {
    const box = await create();
    await box.destroy();
    expect(() => box.exec(["claude", "-p", "x"], { cwd: dir.path })).toThrow();
  });
});

function waitForFile(path: string, ms = 10_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        readFileSync(path);
        return resolve();
      } catch {
        if (Date.now() - started > ms) return reject(new Error(`${path} ができませんでした`));
        setTimeout(tick, 20);
      }
    };
    tick();
  });
}
