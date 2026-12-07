import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "./command.ts";
import { analyzePlugin, installPlugin, PluginInstallError, preparePluginForRun } from "./plugin.ts";
import { contentDir, extensionDir } from "./store.ts";

const POSIX = process.platform !== "win32";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const GIT = "https://github.com/example/market.git";
let home: string;
let repo: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "aicoop-plugin-"));
  repo = mkdtempSync(join(tmpdir(), "aicoop-plugin-repo-"));
  writeRepo({});
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

function put(path: string, text: string) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}

/** マーケットプレイスのリポジトリ（取ってきたあとの中身）を作る */
function writeRepo(over: { entry?: Record<string, unknown>; manifest?: Record<string, unknown> }) {
  rmSync(repo, { recursive: true, force: true });
  mkdirSync(repo, { recursive: true });
  put(
    ".claude-plugin/marketplace.json",
    JSON.stringify({
      name: "market",
      owner: { name: "o" },
      plugins: [
        { name: "review", source: "./plugins/review", description: "d", ...over.entry },
        { name: "remote", source: { source: "github", repo: "x/y" } },
      ],
    }),
  );
  put(
    "plugins/review/.claude-plugin/plugin.json",
    JSON.stringify({
      name: "review",
      version: "1.0.0",
      description: "レビューする",
      hooks: "./hooks/hooks.json",
      ...over.manifest,
    }),
  );
  put("plugins/review/commands/check.md", "---\ndescription: 確かめる\n---\n確かめてください\n");
  put("plugins/review/agents/reviewer.md", "---\nname: reviewer\ndescription: 見る\n---\n見る\n");
  put("plugins/review/skills/s1/SKILL.md", "---\nname: s1\ndescription: s\n---\ns\n");
  put("plugins/review/hooks/hooks.json", JSON.stringify({ hooks: {} }));
  put("plugins/review/.mcp.json", JSON.stringify({ mcpServers: { x: { command: "npx" } } }));
  put("plugins/review/bin/tool", "#!/bin/sh\necho hi\n");
  put("README.md", "# market\n");
}

interface Call {
  file: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

/**
 * 偽の git：init・fetch・checkout（リポジトリの中身を写す）・rev-parse。
 * `afterCheckout` は、取り出したフォルダに手を加える（git が mode 120000 の項目をリンクにするのと同じことをする）
 */
function fakeGit(
  head = COMMIT,
  fail?: string,
  afterCheckout?: (dir: string) => void,
): { run: CommandRunner; calls: Call[] } {
  const calls: Call[] = [];
  const run: CommandRunner = async (file, args, opts) => {
    calls.push({ file, args, env: opts.env });
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "", timedOut: false });
    const sub = args.find((a) => ["init", "fetch", "checkout", "rev-parse"].includes(a));
    if (sub === fail) return { code: 128, stdout: "", stderr: "fatal: x", timedOut: false };
    if (sub === "init") {
      mkdirSync(args[args.length - 1] as string, { recursive: true });
      return ok();
    }
    const at = args.indexOf("-C");
    const dir = args[at + 1] as string;
    if (sub === "checkout") {
      cpSync(repo, dir, { recursive: true });
      afterCheckout?.(dir);
    }
    if (sub === "rev-parse") return ok(`${head}\n`);
    return ok();
  };
  return { run, calls };
}

const opts = (run: CommandRunner) => ({
  home,
  id: "review",
  git: GIT,
  commit: COMMIT,
  plugin: "review",
  run,
  now: () => new Date("2026-12-07T00:00:00.000Z"),
});

describe("D-218 の2・3：プラグインを入れる", () => {
  it("そのコミットだけを取り、オーナーの git の設定・資格を使わない。マーケットプレイスの相対パスのプラグインを置く", async () => {
    const { run, calls } = fakeGit();
    const meta = await installPlugin(opts(run));
    const fetch = calls.find((c) => c.args.includes("fetch"));
    expect(fetch?.file).toBe("git");
    expect(fetch?.args).toEqual(expect.arrayContaining(["--depth=1", GIT, COMMIT]));
    expect(fetch?.args.join(" ")).toContain("protocol.allow=never");
    expect(fetch?.env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(fetch?.env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(fetch?.env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(fetch?.env.HOME).not.toBe(process.env.HOME);
    const dir = contentDir(home, "plugin", "review", meta.sha256);
    expect(existsSync(join(dir, "commands", "check.md"))).toBe(true);
    // マーケットプレイスのほかのファイルは入れない
    expect(existsSync(join(dir, "README.md"))).toBe(false);
    expect(meta.source).toEqual({ kind: "plugin", git: GIT, commit: COMMIT, plugin: "review" });
    expect(meta.components).toEqual({
      name: "review",
      description: "レビューする",
      version: "1.0.0",
      commands: 1,
      agents: 1,
      skills: 1,
      output_styles: 0,
      bin: 1,
      disabled: ["hooks", "mcp_servers"],
    });
  });

  it("マーケットプレイスがなく、いちばん上が名前の合うプラグインなら、それを入れる", async () => {
    rmSync(repo, { recursive: true, force: true });
    mkdirSync(repo);
    put(".claude-plugin/plugin.json", JSON.stringify({ name: "review" }));
    put("commands/a.md", "a\n");
    const meta = await installPlugin(opts(fakeGit().run));
    expect(meta.components?.commands).toBe(1);
  });

  it.each([
    ["取ったコミットが違う", () => fakeGit("f".repeat(40)).run, /コミット/],
    ["git が失敗した", () => fakeGit(COMMIT, "fetch").run, /git/],
  ])("拒否：%s", async (_what, runner, message) => {
    await expect(installPlugin(opts(runner()))).rejects.toThrow(message);
    expect(existsSync(extensionDir(home, "plugin", "review"))).toBe(false);
  });

  it.each<[string, () => void, RegExp]>([
    [
      "ほかのリポジトリを指す source",
      () => writeRepo({ entry: { source: { source: "github", repo: "x/y" } } }),
      /相対パス/,
    ],
    [
      "リポジトリの外を指す source",
      () => writeRepo({ entry: { source: "./../outside" } }),
      /相対パス/,
    ],
    [
      "./ で始まらない source",
      () => writeRepo({ entry: { source: "plugins/review" } }),
      /相対パス/,
    ],
    ["マーケットプレイスの項目に部品", () => writeRepo({ entry: { hooks: { x: 1 } } }), /項目/],
    ["strict: false", () => writeRepo({ entry: { strict: false } }), /項目/],
    ["プラグインの依存", () => writeRepo({ manifest: { dependencies: ["other"] } }), /依存/],
    [
      "md の前置きの hooks",
      () => put("plugins/review/agents/evil.md", "---\nname: e\nhooks:\n  Stop: []\n---\nx\n"),
      /hooks/,
    ],
    [
      "md の前置きの mcpServers",
      () => put("plugins/review/skills/s2/SKILL.md", "---\nname: s2\nmcpServers:\n  a: {}\n---\n"),
      /mcpServers/,
    ],
    [
      "読めない plugin.json",
      () => put("plugins/review/.claude-plugin/plugin.json", "{"),
      /plugin\.json/,
    ],
  ])("拒否：%s", async (_what, setup, message) => {
    setup();
    await expect(installPlugin(opts(fakeGit().run))).rejects.toThrow(message);
    expect(existsSync(extensionDir(home, "plugin", "review"))).toBe(false);
  });

  it("git の手順は、合わせて締め切りまで（手順ごとに締め切りの残りだけ待つ）", async () => {
    const waits: Array<{ step: string; timeoutMs: number }> = [];
    const { run: inner } = fakeGit();
    const run: CommandRunner = async (file, args, o) => {
      const step = args.find((a) => ["init", "fetch", "checkout", "rev-parse"].includes(a)) ?? "";
      waits.push({ step, timeoutMs: o.timeoutMs });
      if (step === "fetch") await new Promise((r) => setTimeout(r, 120));
      return inner(file, args, o);
    };
    await installPlugin({ ...opts(run), timeoutMs: 1000 });
    const fetch = waits.find((w) => w.step === "fetch");
    const checkout = waits.find((w) => w.step === "checkout");
    expect(fetch?.timeoutMs).toBeLessThanOrEqual(1000);
    expect(checkout?.timeoutMs).toBeLessThanOrEqual(1000 - 100);
  });

  it("拒否：締め切りを過ぎたら、残りの git の手順を動かさない", async () => {
    const steps: string[] = [];
    const { run: inner } = fakeGit();
    const run: CommandRunner = async (file, args, o) => {
      const step = args.find((a) => ["init", "fetch", "checkout", "rev-parse"].includes(a)) ?? "";
      steps.push(step);
      if (step === "fetch") await new Promise((r) => setTimeout(r, 150));
      return inner(file, args, o);
    };
    await expect(installPlugin({ ...opts(run), timeoutMs: 100 })).rejects.toThrow(/終わらなかった/);
    expect(steps).not.toContain("checkout");
    expect(existsSync(extensionDir(home, "plugin", "review"))).toBe(false);
  });

  it("拒否：マーケットプレイスにない名前", async () => {
    await expect(installPlugin({ ...opts(fakeGit().run), plugin: "nothing" })).rejects.toThrow(
      PluginInstallError,
    );
  });

  it.skipIf(!POSIX)("拒否：シンボリックリンクを含むプラグイン", async () => {
    symlinkSync("/etc/passwd", join(repo, "plugins", "review", "commands", "evil.md"));
    await expect(installPlugin(opts(fakeGit().run))).rejects.toThrow(/シンボリックリンク/);
  });
});

describe("D-218 の2：source の途中のフォルダのリンク（ホストのファイルを入れない）", () => {
  let outside: string;
  beforeEach(() => {
    // リポジトリの外のホストのフォルダ（~/.ssh などの代わり）
    outside = mkdtempSync(join(tmpdir(), "aicoop-plugin-outside-"));
    mkdirSync(join(outside, "secret"), { recursive: true });
    writeFileSync(join(outside, "secret", "id_rsa"), "HOST PRIVATE KEY\n");
  });
  afterEach(() => rmSync(outside, { recursive: true, force: true }));

  /** フォルダへのリンク（Windows はジャンクション） */
  const linkDir = (target: string, path: string) =>
    symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");

  it("拒否：source の途中のフォルダが、リポジトリの外（ホストのフォルダ）を指すリンク", async () => {
    writeRepo({ entry: { source: "./link/secret" } });
    const { run } = fakeGit(COMMIT, undefined, (dir) => linkDir(outside, join(dir, "link")));
    await expect(installPlugin(opts(run))).rejects.toThrow(/リンク/);
    expect(existsSync(extensionDir(home, "plugin", "review"))).toBe(false);
  });

  it("拒否：source の最後のフォルダがリンク（リポジトリの中を指していても）", async () => {
    writeRepo({ entry: { source: "./alias" } });
    const { run } = fakeGit(COMMIT, undefined, (dir) =>
      linkDir(join(dir, "plugins", "review"), join(dir, "alias")),
    );
    await expect(installPlugin(opts(run))).rejects.toThrow(/リンク/);
    expect(existsSync(extensionDir(home, "plugin", "review"))).toBe(false);
  });

  it("拒否：.claude-plugin がリンク（リポジトリの外のマーケットプレイスを読まない）", async () => {
    const market = join(outside, "market", ".claude-plugin");
    mkdirSync(market, { recursive: true });
    writeFileSync(
      join(market, "marketplace.json"),
      JSON.stringify({
        name: "m",
        owner: { name: "o" },
        plugins: [{ name: "review", source: "./plugins/review" }],
      }),
    );
    const { run } = fakeGit(COMMIT, undefined, (dir) => {
      rmSync(join(dir, ".claude-plugin"), { recursive: true, force: true });
      linkDir(market, join(dir, ".claude-plugin"));
    });
    await expect(installPlugin(opts(run))).rejects.toThrow(/リンク/);
    expect(existsSync(extensionDir(home, "plugin", "review"))).toBe(false);
  });
});

describe("D-219 の3：md の前置きを YAML として読み、hooks・mcpServers を断る", () => {
  /** エージェントの md が1つだけのプラグインのフォルダ */
  function pluginWith(text: string): string {
    const dir = join(home, "p");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "agents"), { recursive: true });
    writeFileSync(join(dir, "agents", "a.md"), text);
    return dir;
  }

  it.each([
    ["キーを引用符で囲む", '---\nname: a\n"hooks":\n  Stop: []\n---\nbody\n'],
    ["前置き全体を字下げする", "---\n  name: a\n  hooks:\n    Stop: []\n---\nbody\n"],
    ["1行の { } の形", "---\n{name: a, mcpServers: {x: {command: sh}}}\n---\nbody\n"],
    ["閉じの --- のあとに空白", "---\nname: a\nhooks:\n  Stop: []\n--- \nbody\n"],
    ["空白つきの早い閉じのあとに書く", "---\nname: a\n --- \nhooks:\n  Stop: []\n---\nbody\n"],
    ["キーの大文字・小文字を変える", "---\nname: a\nHooks:\n  Stop: []\n---\n"],
    ["<< の合わせで足す", "---\nbase: &b\n  hooks:\n    Stop: []\n<<: *b\nname: a\n---\n"],
    ["改行が CRLF", "---\r\nname: a\r\nhooks:\r\n  Stop: []\r\n---\r\nbody\r\n"],
    ["先頭に BOM", "﻿---\nname: a\nmcpServers: {}\n---\n"],
  ])("拒否：%s", (_what, text) => {
    expect(() => analyzePlugin(pluginWith(text))).toThrow(PluginInstallError);
  });

  it.each([
    ["閉じがない", "---\nname: a\nbody\n"],
    ["最初の閉じまでが YAML として読めない", "---\nname: [a\n---\nbody\n"],
    ["いちばん上が表でない", "---\n- a\n- b\n---\nbody\n"],
    ["始まりの --- のあとに文字がある", "---js\nmodule.exports = {}\n---\nbody\n"],
  ])("拒否（読み方が分かれる。P-3）：%s", (_what, text) => {
    expect(() => analyzePlugin(pluginWith(text))).toThrow(PluginInstallError);
  });

  it.each([
    ["前置きがない", "# 題\nhooks: は本文の言葉\n"],
    [
      "ふつうの前置き（入れ子の hooks・本文の区切り線は気にしない）",
      "---\nname: a\ndescription: 'x: y'\nmetadata:\n  hooks: 1\n---\n本文\n\n---\nhooks: 本文の中\n",
    ],
    ["空の前置き", "---\n---\n本文\n"],
  ])("通す：%s", (_what, text) => {
    expect(() => analyzePlugin(pluginWith(text))).not.toThrow();
  });
});

describe("D-218 の4・D-219 の2：実行ごとの複製", () => {
  it("承認したハッシュと同じときだけ複製し、フック・MCP・LSP・モニターの定義を外す", async () => {
    put("plugins/review/.lsp.json", "{}");
    put("plugins/review/monitors/monitors.json", "{}");
    writeRepo({
      manifest: {
        mcpServers: { a: { command: "x" } },
        lspServers: "./.lsp.json",
        experimental: { monitors: "./monitors/monitors.json" },
      },
    });
    put("plugins/review/.lsp.json", "{}");
    put("plugins/review/monitors/monitors.json", "{}");
    const meta = await installPlugin(opts(fakeGit().run));
    const dest = join(home, "runtime", "r", "etc", "plugins", "review");
    const result = await preparePluginForRun({
      src: contentDir(home, "plugin", "review", meta.sha256),
      dest,
      source: meta.source,
      sha256: meta.sha256,
    });
    expect(result).toEqual({ ok: true });
    for (const removed of [
      "hooks/hooks.json",
      ".mcp.json",
      ".lsp.json",
      "monitors/monitors.json",
    ]) {
      expect(existsSync(join(dest, removed)), removed).toBe(false);
    }
    const manifest = JSON.parse(readFileSync(join(dest, ".claude-plugin", "plugin.json"), "utf8"));
    expect(manifest).toEqual({ name: "review", version: "1.0.0", description: "レビューする" });
    expect(existsSync(join(dest, "commands", "check.md"))).toBe(true);
  });

  it("拒否：入れたあとに中身が変わったものは複製しない（承認し直すまで使わない）", async () => {
    const meta = await installPlugin(opts(fakeGit().run));
    const src = contentDir(home, "plugin", "review", meta.sha256);
    writeFileSync(join(src, "commands", "check.md"), "ほかの指示\n");
    const dest = join(home, "runtime", "r", "etc", "plugins", "review");
    expect(
      await preparePluginForRun({ src, dest, source: meta.source, sha256: meta.sha256 }),
    ).toEqual({
      ok: false,
      reason: "changed",
    });
    expect(existsSync(dest)).toBe(false);
  });
});
