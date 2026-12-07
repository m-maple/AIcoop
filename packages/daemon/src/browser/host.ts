/**
 * srt の箱のブラウザが使う、ホストのもの（5.1.8 の7、D-229 の2）。
 *
 * - Chromium：Playwright の置き場（`PLAYWRIGHT_BROWSERS_PATH`、なければ `~/.cache/ms-playwright`。macOS は
 *   `~/Library/Caches/ms-playwright`）の `chromium_headless_shell-*`・`chromium-*`（番号の大きいもの）、
 *   なければ `/usr/lib/chromium/chromium`・`/usr/bin/chromium`・`/opt/google/chrome/chrome`。
 *   snap の Chromium（`/snap/` の下）は bubblewrap の中で動かないので使わない
 * - 起動の台（browser-mcp.cjs）と Playwright MCP（`@playwright/mcp` とその依存）：この制御サーバーの依存のもの
 * - 箱から読めるようにするのは、その Chromium のフォルダ、Playwright MCP とその依存のフォルダ（pnpm の
 *   `node_modules/.pnpm/<名前>@<版>/node_modules`）、起動の台のフォルダ、字体の設定（`/etc/fonts`）だけ
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, posix, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** 起動の台（このモジュールの隣） */
export const BROWSER_LAUNCHER_PATH = fileURLToPath(new URL("./browser-mcp.cjs", import.meta.url));

/** Playwright MCP のパッケージ名（版は package.json で固定する。D-225 の2） */
export const PLAYWRIGHT_MCP_PACKAGE = "@playwright/mcp";

export interface HostBrowser {
  /** 起動の台を動かす Node.js（この制御サーバーのもの。srt の箱から読める。D-51） */
  readonly node: string;
  /** 起動の台（実体のパス） */
  readonly launcher: string;
  /** Playwright MCP の CLI（実体のパス） */
  readonly mcpCli: string;
  /** Chromium の実行ファイル（実体のパス） */
  readonly executablePath: string;
  /** srt の箱から読めるようにするフォルダ */
  readonly readDirs: readonly string[];
}

export type HostBrowserResult =
  | { readonly ok: true; readonly browser: HostBrowser }
  | { readonly ok: false; readonly reason: string };

/** Chromium を探すときに使う、この PC のこと（テストで差し替える） */
export interface ChromiumProbe {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  /** 実行できるふつうのファイルがあるか */
  isFile(path: string): boolean;
  /** フォルダの中の名前（なければ空） */
  list(dir: string): readonly string[];
  /** 実体のパス（なければ null） */
  realpath(path: string): string | null;
}

export const defaultChromiumProbe = (): ChromiumProbe => ({
  platform: process.platform,
  env: process.env,
  home: homedir(),
  isFile(path) {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
  list(dir) {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  realpath(path) {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  },
});

/** Playwright の置き場の中の、ブラウザごとの実行ファイル（新しい形を先に） */
const PLAYWRIGHT_LAYOUTS: ReadonlyArray<{
  readonly prefix: string;
  readonly files: readonly string[];
}> = [
  {
    prefix: "chromium_headless_shell-",
    files: [
      "chrome-headless-shell-linux64/chrome-headless-shell",
      "chrome-linux/headless_shell",
      "chrome-headless-shell-mac-arm64/chrome-headless-shell",
      "chrome-headless-shell-mac-x64/chrome-headless-shell",
      "chrome-mac/headless_shell",
    ],
  },
  {
    prefix: "chromium-",
    files: [
      "chrome-linux64/chrome",
      "chrome-linux/chrome",
      "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
      "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    ],
  },
];

/**
 * Playwright でない Chromium（Linux）。設計書 D-229 の2 の順。Debian の `/usr/bin/chromium` は
 * `/etc/chromium.d` を読んで `/usr/lib/chromium/chromium` を起こすスクリプトで、そのまま使う
 */
export const SYSTEM_CHROMIUM: readonly string[] = Object.freeze([
  "/usr/bin/chromium",
  "/usr/lib/chromium/chromium",
  "/opt/google/chrome/chrome",
]);

function playwrightRoot(probe: ChromiumProbe): string {
  const fromEnv = probe.env.PLAYWRIGHT_BROWSERS_PATH;
  if (typeof fromEnv === "string" && fromEnv !== "" && fromEnv !== "0") return fromEnv;
  return probe.platform === "darwin"
    ? posix.join(probe.home, "Library", "Caches", "ms-playwright")
    : posix.join(probe.home, ".cache", "ms-playwright");
}

/** 5.1.8 の7（D-229 の2）：ホストの Chromium の実体のパス。なければ null */
export function findHostChromium(probe: ChromiumProbe = defaultChromiumProbe()): string | null {
  const usable = (path: string): string | null => {
    if (!probe.isFile(path)) return null;
    const real = probe.realpath(path);
    // snap の Chromium は bubblewrap の中で動かない
    if (real === null || real.startsWith("/snap/")) return null;
    return real;
  };
  const root = playwrightRoot(probe);
  const names = probe.list(root);
  for (const layout of PLAYWRIGHT_LAYOUTS) {
    const revisions = names
      .filter((n) => n.startsWith(layout.prefix) && /^\d+$/.test(n.slice(layout.prefix.length)))
      .sort(
        (a, b) => Number(b.slice(layout.prefix.length)) - Number(a.slice(layout.prefix.length)),
      );
    for (const name of revisions) {
      for (const file of layout.files) {
        const found = usable(posix.join(root, name, file));
        if (found !== null) return found;
      }
    }
  }
  if (probe.platform === "darwin") return null;
  for (const path of SYSTEM_CHROMIUM) {
    const found = usable(path);
    if (found !== null) return found;
  }
  return null;
}

/** パッケージの実体のフォルダと、それを含む node_modules（pnpm では `.pnpm/<名前>@<版>/node_modules`） */
function packageDirs(pkgDir: string): { readonly real: string; readonly nodeModules: string } {
  const real = realpathSync(pkgDir);
  const marker = `${sep}node_modules${sep}`;
  const at = real.lastIndexOf(marker);
  if (at < 0) throw new Error(`パッケージの置き場所が node_modules の中にありません：${real}`);
  return { real, nodeModules: real.slice(0, at + marker.length - 1) };
}

/**
 * Playwright MCP が使う Playwright の版（Chromium の入れ方の案内に書く。D-229 の3）。読めなければ `latest`
 */
export function playwrightVersion(): string {
  try {
    const manifest = JSON.parse(
      readFileSync(join(playwrightMcpPackageDir(), "package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    const version = manifest.dependencies?.playwright;
    return typeof version === "string" && /^[0-9A-Za-z.+-]+$/.test(version) ? version : "latest";
  } catch {
    return "latest";
  }
}

/** この制御サーバーの依存の `@playwright/mcp` のフォルダ（実体のパス） */
export function playwrightMcpPackageDir(): string {
  const require = createRequire(import.meta.url);
  return realpathSync(dirname(require.resolve(`${PLAYWRIGHT_MCP_PACKAGE}/package.json`)));
}

/**
 * Playwright MCP とその依存（dependencies をたどる）の、箱から読めるようにするフォルダ。
 * 依存は、そのパッケージを含む node_modules の中から探す（pnpm でも npm でも同じ）
 */
export function playwrightMcpDirs(): { readonly cli: string; readonly dirs: readonly string[] } {
  const entry = playwrightMcpPackageDir();
  const dirs = new Set<string>();
  const seen = new Set<string>();
  const visit = (pkgDir: string) => {
    const { real, nodeModules } = packageDirs(pkgDir);
    if (seen.has(real)) return;
    seen.add(real);
    dirs.add(nodeModules);
    dirs.add(real);
    const manifest = JSON.parse(readFileSync(join(real, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    for (const dep of Object.keys(manifest.dependencies ?? {})) {
      const next = join(nodeModules, ...dep.split("/"));
      if (existsSync(next)) visit(next);
    }
  };
  visit(entry);
  return { cli: join(packageDirs(entry).real, "cli.js"), dirs: [...dirs] };
}

/**
 * 5.1.8 の7・D-229 の2：srt の箱のブラウザに要るホストのもの。Chromium がなければ使えない理由を返す
 * （実行ではブラウザを出さず、プロンプトで知らせる）
 */
export function locateHostBrowser(
  probe: ChromiumProbe = defaultChromiumProbe(),
): HostBrowserResult {
  if (probe.platform === "win32") {
    return { ok: false, reason: "Windows では srt の箱を使えない" };
  }
  const executablePath = findHostChromium(probe);
  if (executablePath === null) {
    return { ok: false, reason: "この PC（制御サーバーが動く場所）に Chromium が見つからない" };
  }
  let mcp: ReturnType<typeof playwrightMcpDirs>;
  let launcher: string;
  try {
    mcp = playwrightMcpDirs();
    launcher = realpathSync(BROWSER_LAUNCHER_PATH);
  } catch {
    return { ok: false, reason: "ブラウザの道具（Playwright MCP）が見つからない" };
  }
  const fonts = probe.platform === "linux" && existsSync("/etc/fonts") ? ["/etc/fonts"] : [];
  return {
    ok: true,
    browser: {
      node: process.execPath,
      launcher,
      mcpCli: mcp.cli,
      executablePath,
      readDirs: [...new Set([dirname(executablePath), ...mcp.dirs, dirname(launcher), ...fonts])],
    },
  };
}
