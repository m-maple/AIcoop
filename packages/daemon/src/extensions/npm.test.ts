import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "./command.ts";
import { installNpmServer, NpmInstallError, npmPackageName, resolveNpmBin } from "./npm.ts";
import { contentDir, extensionDir } from "./store.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "aicoop-npm-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

interface Call {
  file: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
}

/** レジストリから取った依存（npm の隠しロックファイルの項目） */
const REGISTRY_ENTRY = {
  version: "1.2.3",
  resolved: "https://registry.npmjs.org/@scope/mcp-a/-/mcp-a-1.2.3.tgz",
  integrity: "sha512-AAAA",
};

/**
 * 偽の npm：--prefix のフォルダに、パッケージ（bin つき）と隠しロックファイル（`node_modules/.package-lock.json`）を置く。
 * `lock` は隠しロックファイルの packages（null なら置かない）
 */
function fakeNpm(
  bin: Record<string, string> | string = { "mcp-a": "dist/index.js" },
  over: {
    code?: number;
    extra?: (prefix: string) => void;
    lock?: Record<string, unknown> | null;
  } = {},
): { run: CommandRunner; calls: Call[] } {
  const calls: Call[] = [];
  const run: CommandRunner = async (file, args, opts) => {
    calls.push({ file, args, cwd: opts.cwd, env: opts.env });
    if ((over.code ?? 0) !== 0)
      return { code: over.code ?? 1, stdout: "", stderr: "E404", timedOut: false };
    const prefix = args[args.indexOf("--prefix") + 1] as string;
    const pkg = join(prefix, "node_modules", "@scope", "mcp-a");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@scope/mcp-a", bin }));
    writeFileSync(join(pkg, "dist", "index.js"), "console.log('mcp')\n");
    writeFileSync(join(pkg, "dist", "other.js"), "console.log('other')\n");
    const lock =
      over.lock === undefined ? { "node_modules/@scope/mcp-a": REGISTRY_ENTRY } : over.lock;
    if (lock !== null) {
      writeFileSync(
        join(prefix, "node_modules", ".package-lock.json"),
        JSON.stringify({ name: "x", lockfileVersion: 3, requires: true, packages: lock }),
      );
    }
    over.extra?.(prefix);
    return { code: 0, stdout: "", stderr: "", timedOut: false };
  };
  return { run, calls };
}

describe("D-216 の2：手元の MCP サーバーを npm で入れる", () => {
  it("npm install を、スクリプトを動かさない形で、シェルを通さずに動かす。オーナーの資格・設定は渡さない", async () => {
    process.env.NPM_TOKEN = "owner-npm-token";
    try {
      const { run, calls } = fakeNpm();
      const meta = await installNpmServer({
        home,
        id: "a",
        spec: "@scope/mcp-a@1.2.3",
        bin: null,
        run,
        now: () => new Date("2026-12-07T00:00:00.000Z"),
      });
      expect(calls).toHaveLength(1);
      const [call] = calls;
      expect(call?.file).toBe("npm");
      expect(call?.args).toEqual(
        expect.arrayContaining([
          "install",
          "--ignore-scripts",
          "--omit=dev",
          "--no-audit",
          "--no-fund",
          "@scope/mcp-a@1.2.3",
        ]),
      );
      // オーナーの HOME・.npmrc・資格の環境変数は使わない
      expect(call?.env.HOME).not.toBe(process.env.HOME);
      expect(call?.env.NPM_TOKEN).toBeUndefined();
      expect(call?.env.npm_config_ignore_scripts).toBe("true");
      expect(Object.keys(call?.env ?? {}).sort()).toEqual(
        [
          "HOME",
          "PATH",
          "npm_config_cache",
          "npm_config_globalconfig",
          "npm_config_ignore_scripts",
          "npm_config_update_notifier",
          "npm_config_userconfig",
          "npm_config_registry",
          "npm_config_allow_git",
          "npm_config_allow_remote",
          "npm_config_allow_file",
          "npm_config_allow_directory",
          "npm_config_git",
          "GIT_SSH_COMMAND",
          "GIT_ALLOW_PROTOCOL",
          "GIT_CONFIG_NOSYSTEM",
          "GIT_CONFIG_GLOBAL",
          "GIT_TERMINAL_PROMPT",
        ].sort(),
      );
      expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(meta.bins).toEqual(["mcp-a"]);
      expect(meta.source).toEqual({ kind: "mcp", npm: "@scope/mcp-a@1.2.3" });
      expect(existsSync(contentDir(home, "mcp", "a", meta.sha256))).toBe(true);
      // 一時フォルダを残さない
      expect(readdirSync(extensionDir(home, "mcp", "a")).sort()).toEqual(
        [meta.sha256, `${meta.sha256}.json`].sort(),
      );
    } finally {
      delete process.env.NPM_TOKEN;
    }
  });

  it("拒否：git の依存を取らない。git が動いても ssh・オーナーの鍵・git の設定を使わない", async () => {
    process.env.SSH_AUTH_SOCK = "/tmp/owner-agent.sock";
    process.env.GIT_SSH_COMMAND = "ssh -i ~/.ssh/id_owner";
    try {
      const { run, calls } = fakeNpm();
      await installNpmServer({ home, id: "a", spec: "@scope/mcp-a@1.2.3", bin: null, run });
      const env = calls[0]?.env ?? {};
      // npm に git・URL・ファイルの依存を取らせない
      expect(env.npm_config_allow_git).toBe("none");
      expect(env.npm_config_allow_remote).toBe("none");
      expect(env.npm_config_allow_file).toBe("none");
      expect(env.npm_config_allow_directory).toBe("none");
      expect(env.npm_config_git).toBe("false");
      expect(env.npm_config_registry).toBe("https://registry.npmjs.org/");
      // それでも git が動いたとき：ssh を使わず、https だけ、ホストの git の設定・SSH エージェントを読まない
      expect(env.GIT_SSH_COMMAND).toBe("false");
      expect(env.GIT_ALLOW_PROTOCOL).toBe("https");
      expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
      // git の設定は、一時の HOME の中の空のファイル
      expect(env.HOME).not.toBe(process.env.HOME);
      expect(env.GIT_CONFIG_GLOBAL?.startsWith(env.HOME ?? "\0")).toBe(true);
      expect(env.SSH_AUTH_SOCK).toBeUndefined();
    } finally {
      delete process.env.SSH_AUTH_SOCK;
      delete process.env.GIT_SSH_COMMAND;
    }
  });

  it.each<[string, Record<string, unknown> | null]>([
    [
      "git+ssh の依存",
      {
        "node_modules/@scope/mcp-a": REGISTRY_ENTRY,
        "node_modules/evil": {
          version: "1.0.0",
          resolved:
            "git+ssh://git@github.com/owner/private.git#0123456789abcdef0123456789abcdef01234567",
        },
      },
    ],
    [
      "URL の依存",
      {
        "node_modules/@scope/mcp-a": REGISTRY_ENTRY,
        "node_modules/evil": { version: "1.0.0", resolved: "https://example.com/evil.tgz" },
      },
    ],
    [
      "ファイル・リンクの依存",
      {
        "node_modules/@scope/mcp-a": REGISTRY_ENTRY,
        "node_modules/evil": { resolved: "../../../../home/owner/project", link: true },
      },
    ],
    [
      "http のレジストリ",
      {
        "node_modules/@scope/mcp-a": {
          ...REGISTRY_ENTRY,
          resolved: "http://registry.npmjs.org/@scope/mcp-a/-/mcp-a-1.2.3.tgz",
        },
      },
    ],
    [
      "integrity のない依存",
      { "node_modules/@scope/mcp-a": { ...REGISTRY_ENTRY, integrity: undefined } },
    ],
    ["隠しロックファイルがない", null],
  ])("拒否：入れたあと、レジストリから取っていない依存がある（%s）", async (_what, lock) => {
    const { run } = fakeNpm(undefined, { lock });
    await expect(
      installNpmServer({ home, id: "a", spec: "@scope/mcp-a@1.2.3", bin: null, run }),
    ).rejects.toThrow(NpmInstallError);
    expect(existsSync(extensionDir(home, "mcp", "a"))).toBe(false);
  });

  it("レジストリの依存と、その中に同梱された依存（inBundle）は入れる", async () => {
    const { run } = fakeNpm(undefined, {
      lock: {
        "node_modules/@scope/mcp-a": REGISTRY_ENTRY,
        "node_modules/@scope/mcp-a/node_modules/bundled": { version: "1.0.0", inBundle: true },
      },
    });
    const meta = await installNpmServer({
      home,
      id: "a",
      spec: "@scope/mcp-a@1.2.3",
      bin: null,
      run,
    });
    expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("拒否：npm が失敗したら入れず、一時フォルダも残さない", async () => {
    const { run } = fakeNpm(undefined, { code: 1 });
    await expect(
      installNpmServer({ home, id: "a", spec: "@scope/mcp-a@1.2.3", bin: null, run }),
    ).rejects.toThrow(NpmInstallError);
    expect(existsSync(extensionDir(home, "mcp", "a"))).toBe(false);
  });

  it("拒否：bin が2つ以上あって選んでいない・書いた bin がない", async () => {
    const two = { "mcp-a": "dist/index.js", other: "dist/other.js" };
    await expect(
      installNpmServer({
        home,
        id: "a",
        spec: "@scope/mcp-a@1.2.3",
        bin: null,
        run: fakeNpm(two).run,
      }),
    ).rejects.toThrow(/bin/);
    await expect(
      installNpmServer({
        home,
        id: "a",
        spec: "@scope/mcp-a@1.2.3",
        bin: "nope",
        run: fakeNpm().run,
      }),
    ).rejects.toThrow(/nope/);
  });
});

describe("D-216 の3：動かす bin のファイル", () => {
  function pkgDir(bin: unknown): string {
    const dir = join(home, "installed");
    const pkg = join(dir, "node_modules", "@scope", "mcp-a");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@scope/mcp-a", bin }));
    writeFileSync(join(pkg, "dist", "index.js"), "");
    return dir;
  }

  it("bin が文字なら、パッケージの名前（scope を除く）を bin の名前にする", () => {
    const dir = pkgDir("dist/index.js");
    expect(resolveNpmBin(dir, "@scope/mcp-a@1.0.0", null)).toBe(
      join(dir, "node_modules", "@scope", "mcp-a", "dist", "index.js"),
    );
    expect(resolveNpmBin(dir, "@scope/mcp-a@1.0.0", "mcp-a")).toBe(
      join(dir, "node_modules", "@scope", "mcp-a", "dist", "index.js"),
    );
  });

  it("拒否：パッケージのフォルダの外・ないファイルを指す bin", () => {
    for (const bin of [{ a: "../../../etc/passwd" }, { a: "/etc/passwd" }, { a: "dist/none.js" }]) {
      const dir = pkgDir(bin);
      expect(() => resolveNpmBin(dir, "@scope/mcp-a@1.0.0", "a"), JSON.stringify(bin)).toThrow();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("パッケージの名前は、版を除いたもの", () => {
    expect(npmPackageName("@scope/mcp-a@1.0.0-beta.1")).toBe("@scope/mcp-a");
    expect(npmPackageName("mcp@2.0.0")).toBe("mcp");
  });
});
