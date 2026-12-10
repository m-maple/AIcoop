import { describe, expect, it } from "vitest";
import { browserCommand, isOpenableAppUrl, openInBrowser, WINDOWS_CMD } from "./browser.ts";
import type { CliContext, CliDeps } from "./context.ts";

const TOKEN = "Ab0_-".repeat(8).slice(0, 43);
const APP = "http://localhost:7070/app/";

interface Fake {
  readonly platform?: NodeJS.Platform;
  readonly env?: Record<string, string>;
  readonly wsl?: boolean;
  /** PATH にあるコマンド（名前 → 場所） */
  readonly path?: Record<string, string>;
  /** あるファイル */
  readonly files?: readonly string[];
}

function fakeCtx(fake: Fake, launched: unknown[][] = []): CliContext {
  const deps: Partial<CliDeps> = {
    which: (c) => fake.path?.[c] ?? null,
    isWsl: () => fake.wsl ?? false,
    isFile: (p) => (fake.files ?? []).includes(p),
    launchDetached: async (argv, options) => {
      launched.push([argv, options]);
      return true;
    },
  };
  return { platform: fake.platform ?? "linux", env: fake.env ?? {}, deps } as unknown as CliContext;
}

describe("D-342 の1：ブラウザで開いてよい URL（http://localhost:<ポート>/app/ の形だけ）", () => {
  it.each([
    APP,
    "http://localhost:1/app/",
    "http://localhost:65535/app/",
    `${APP}#/local-login?token=${TOKEN}`,
    `${APP}#/pair?code=ABCDE-FGHJK`,
    `${APP}#/settings`,
  ])("通す：%s", (url) => {
    expect(isOpenableAppUrl(url)).toBe(true);
  });

  it.each([
    ["ほかのホスト", "http://example.com:7070/app/"],
    ["127.0.0.1", "http://127.0.0.1:7070/app/"],
    ["localhost の後ろに名前", "http://localhost.example.com:7070/app/"],
    ["利用者の部分", "http://user@localhost:7070/app/"],
    ["https", "https://localhost:7070/app/"],
    ["file", "file:///etc/passwd"],
    ["ポートがない", "http://localhost/app/"],
    ["ポート 0", "http://localhost:0/app/"],
    ["ポート 65536", "http://localhost:65536/app/"],
    ["ポート 99999", "http://localhost:99999/app/"],
    ["先頭が0のポート", "http://localhost:07070/app/"],
    ["6桁のポート", "http://localhost:107070/app/"],
    ["/app/ でない", "http://localhost:7070/api/status"],
    ["/app で終わる", "http://localhost:7070/app"],
    ["& を含む", `${APP}#/x?a=1&calc.exe`],
    ["% を含む", `${APP}%PATH%`],
    ["二重引用符", `${APP}"`],
    ["一重引用符", `${APP}'`],
    ["空白", `${APP}a b`],
    ["改行（途中）", `${APP}a\nb`],
    ["改行（終わり）", `${APP}\n`],
    ["CR", `${APP}\r`],
    ["タブ", `${APP}\t`],
    ["^", `${APP}^`],
    ["括弧", `${APP}(x)`],
    ["!", `${APP}!x!`],
    ["|", `${APP}|calc`],
    ["<", `${APP}<x`],
    [">", `${APP}>x`],
    ["バックスラッシュ", `${APP}\\x`],
    ["バッククォート", `${APP}\`x\``],
    ["$", `${APP}$(x)`],
    [";", `${APP};x`],
    ["全角の文字", `${APP}あ`],
    ["NUL", `${APP}\u0000`],
    ["空", ""],
  ])("断る：%s", (_label, url) => {
    expect(isOpenableAppUrl(url)).toBe(false);
  });
});

describe("D-342 の2・3：OS ごとのブラウザを開くコマンド", () => {
  const url = `${APP}#/local-login?token=${TOKEN}`;

  it("WSL：wslview があればそれで開く", () => {
    const ctx = fakeCtx({ wsl: true, path: { wslview: "/usr/bin/wslview" } });
    expect(browserCommand(ctx, url)).toEqual({ argv: ["wslview", url] });
  });

  it("WSL：wslview がなければ、PATH の cmd.exe で `cmd.exe /d /c start <URL>`（cmd.exe のフォルダで、WSL_INTEROP を替えて）", () => {
    const cmd = "/mnt/c/WINDOWS/system32/cmd.exe";
    const ctx = fakeCtx({ wsl: true, path: { "cmd.exe": cmd } });
    expect(browserCommand(ctx, url)).toEqual({
      argv: [cmd, "/d", "/c", "start", url],
      cwd: "/mnt/c/WINDOWS/system32",
      windowsInterop: true,
    });
  });

  it("WSL：PATH に Windows のフォルダがなければ、/mnt/c/Windows/System32/cmd.exe を使う。それもなければ開かない", () => {
    const withFile = fakeCtx({ wsl: true, files: [WINDOWS_CMD] });
    expect(browserCommand(withFile, url)?.argv).toEqual([WINDOWS_CMD, "/d", "/c", "start", url]);
    expect(browserCommand(fakeCtx({ wsl: true }), url)).toBeNull();
  });

  it("macOS は open", () => {
    const ctx = fakeCtx({ platform: "darwin", path: { open: "/usr/bin/open" } });
    expect(browserCommand(ctx, url)).toEqual({ argv: ["open", url] });
  });

  it("Linux は、画面（DISPLAY・WAYLAND_DISPLAY）があるときだけ xdg-open。画面のないサーバーでは開かない", () => {
    const path = { "xdg-open": "/usr/bin/xdg-open" };
    expect(browserCommand(fakeCtx({ path, env: { DISPLAY: ":0" } }), url)).toEqual({
      argv: ["xdg-open", url],
    });
    expect(browserCommand(fakeCtx({ path, env: { WAYLAND_DISPLAY: "wayland-0" } }), url)).toEqual({
      argv: ["xdg-open", url],
    });
    expect(browserCommand(fakeCtx({ path }), url)).toBeNull();
    expect(browserCommand(fakeCtx({ path, env: { DISPLAY: "" } }), url)).toBeNull();
    expect(browserCommand(fakeCtx({ env: { DISPLAY: ":0" } }), url)).toBeNull();
  });

  it("Windows で直接動かしたときは開かない（今までどおり）", () => {
    const ctx = fakeCtx({
      platform: "win32",
      path: { "cmd.exe": "C:\\Windows\\System32\\cmd.exe" },
    });
    expect(browserCommand(ctx, url)).toBeNull();
  });

  it("拒否側：形の違う URL は、どの OS のコマンドにも渡さない", async () => {
    const all = {
      path: {
        wslview: "/usr/bin/wslview",
        "cmd.exe": "/mnt/c/Windows/System32/cmd.exe",
        open: "/usr/bin/open",
        "xdg-open": "/usr/bin/xdg-open",
      },
      env: { DISPLAY: ":0" },
    };
    for (const fake of [
      { ...all, wsl: true },
      { ...all, wsl: true, path: { "cmd.exe": all.path["cmd.exe"] } },
      { ...all, platform: "darwin" as const },
      all,
    ]) {
      for (const bad of [`${APP}&calc`, "http://example.com:7070/app/", `${APP}\n`]) {
        const launched: unknown[][] = [];
        const ctx = fakeCtx(fake, launched);
        expect(browserCommand(ctx, bad)).toBeNull();
        expect(await openInBrowser(ctx, bad)).toBe(false);
        expect(launched).toEqual([]);
      }
    }
  });

  it("openInBrowser は、シェルを通さず引数の配列と起こす場所を launchDetached に渡す", async () => {
    const launched: unknown[][] = [];
    const ctx = fakeCtx({ wsl: true, files: [WINDOWS_CMD] }, launched);
    expect(await openInBrowser(ctx, APP)).toBe(true);
    expect(launched).toEqual([
      [
        [WINDOWS_CMD, "/d", "/c", "start", APP],
        { cwd: "/mnt/c/Windows/System32", windowsInterop: true },
      ],
    ]);
  });
});
