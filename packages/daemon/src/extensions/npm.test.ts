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

/** 偽の npm：--prefix のフォルダに、パッケージ（bin つき）を置く */
function fakeNpm(
  bin: Record<string, string> | string = { "mcp-a": "dist/index.js" },
  over: { code?: number; extra?: (prefix: string) => void } = {},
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
