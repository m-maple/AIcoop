import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type ChromiumProbe,
  findHostChromium,
  locateHostBrowser,
  playwrightMcpDirs,
  SYSTEM_CHROMIUM,
} from "./host.ts";

/** 偽の PC：files にあるファイルだけがあり、links は実体のパスへの付け替え */
function probe(
  files: readonly string[],
  over: Partial<ChromiumProbe> & { links?: Record<string, string> } = {},
): ChromiumProbe {
  const set = new Set(files);
  const links = over.links ?? {};
  return {
    platform: "linux",
    env: {},
    home: "/home/owner",
    isFile: (p) => set.has(p) || Object.hasOwn(links, p),
    list: (dir) => [
      ...new Set(
        files
          .filter((f) => f.startsWith(`${dir}/`))
          .map((f) => f.slice(dir.length + 1).split("/")[0] as string),
      ),
    ],
    realpath: (p) => (Object.hasOwn(links, p) ? (links[p] as string) : set.has(p) ? p : null),
    ...over,
  };
}

const CACHE = "/home/owner/.cache/ms-playwright";

describe("5.1.8 の7・D-229 の2：srt の箱のブラウザが使うホストの Chromium", () => {
  it("Playwright の置き場の headless shell を、番号の大きいものから選ぶ", () => {
    const found = findHostChromium(
      probe([
        `${CACHE}/chromium_headless_shell-1180/chrome-linux/headless_shell`,
        `${CACHE}/chromium_headless_shell-1200/chrome-headless-shell-linux64/chrome-headless-shell`,
        `${CACHE}/chromium-1200/chrome-linux64/chrome`,
        "/usr/lib/chromium/chromium",
      ]),
    );
    expect(found).toBe(
      `${CACHE}/chromium_headless_shell-1200/chrome-headless-shell-linux64/chrome-headless-shell`,
    );
  });

  it("headless shell がなければ Playwright の chromium、それもなければ OS の Chromium", () => {
    expect(findHostChromium(probe([`${CACHE}/chromium-1190/chrome-linux/chrome`]))).toBe(
      `${CACHE}/chromium-1190/chrome-linux/chrome`,
    );
    expect(findHostChromium(probe(["/opt/google/chrome/chrome", "/usr/bin/chromium"]))).toBe(
      "/usr/bin/chromium",
    );
  });

  it("D-229 の2：OS の Chromium は、設計書の順（/usr/bin/chromium・/usr/lib/chromium/chromium・/opt/google/chrome/chrome）で探す", () => {
    expect(SYSTEM_CHROMIUM).toEqual([
      "/usr/bin/chromium",
      "/usr/lib/chromium/chromium",
      "/opt/google/chrome/chrome",
    ]);
    expect(findHostChromium(probe(["/usr/lib/chromium/chromium", "/usr/bin/chromium"]))).toBe(
      "/usr/bin/chromium",
    );
    expect(findHostChromium(probe(["/usr/lib/chromium/chromium"]))).toBe(
      "/usr/lib/chromium/chromium",
    );
  });

  it("PLAYWRIGHT_BROWSERS_PATH があれば、そこを探す", () => {
    const found = findHostChromium(
      probe(["/srv/pw/chromium_headless_shell-1200/chrome-linux/headless_shell"], {
        env: { PLAYWRIGHT_BROWSERS_PATH: "/srv/pw" },
      }),
    );
    expect(found).toBe("/srv/pw/chromium_headless_shell-1200/chrome-linux/headless_shell");
  });

  it("拒否側：snap の Chromium（実体が /snap/ の下）は使わない。何もなければ null", () => {
    expect(
      findHostChromium(
        probe([], { links: { "/usr/bin/chromium": "/snap/chromium/3000/usr/lib/chromium" } }),
      ),
    ).toBeNull();
    expect(findHostChromium(probe([]))).toBeNull();
    // 番号でない名前・知らない形の置き場は使わない
    expect(
      findHostChromium(probe([`${CACHE}/chromium-tip-of-tree/chrome-linux/chrome`])),
    ).toBeNull();
  });

  it("Chromium がなければ、使えない理由を返す", () => {
    const result = locateHostBrowser(probe([]));
    expect(result).toEqual({
      ok: false,
      reason: "この PC（制御サーバーが動く場所）に Chromium が見つからない",
    });
    expect(locateHostBrowser(probe([], { platform: "win32" })).ok).toBe(false);
  });
});

describe("D-229 の2：Playwright MCP とその依存の置き場所（srt の箱から読めるようにするもの）", () => {
  it("@playwright/mcp と playwright・playwright-core の実体のフォルダと、それを含む node_modules を返す", () => {
    const { cli, dirs } = playwrightMcpDirs();
    expect(existsSync(cli)).toBe(true);
    expect(cli.replaceAll("\\", "/")).toMatch(/\/@playwright\/mcp\/cli\.js$/);
    for (const name of ["playwright", "playwright-core"]) {
      const pkg = dirs.find((d) => existsSync(join(d, "package.json")) && pkgName(d) === name);
      expect(pkg, name).toBeDefined();
    }
    for (const d of dirs) expect(existsSync(d), d).toBe(true);
    // 版は固定（D-225 の2）
    const mcpPkg = JSON.parse(readFileSync(join(cli, "..", "package.json"), "utf8")) as {
      version: string;
    };
    expect(mcpPkg.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

function pkgName(dir: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string }).name;
  } catch {
    return undefined;
  }
}
