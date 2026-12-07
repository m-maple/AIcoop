/**
 * vm のイメージのブラウザ（5.1.8 の6、D-229 の1）。
 *
 * - `stageBrowserBundle`：イメージの `/opt/aicoop/browser/` に入れるもの（起動の台と、Playwright MCP とその依存の
 *   パッケージ）を、ホストの一時フォルダに組み立てる（リンクは実体にして、`node_modules` を平らにする）
 * - `imageHasBrowser`：イメージの記録（`aicoop-image.json`）の `browser` を読む
 */
import { cpSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { IMAGE_METADATA_FILE } from "@aicoop/box-gondolin";
import { BROWSER_LAUNCHER_PATH, PLAYWRIGHT_MCP_PACKAGE, playwrightMcpPackageDir } from "./host.ts";

/** イメージの記録（`aicoop-image.json`）に `browser: true` があるか。読めなければ false */
export function imageHasBrowser(dir: string): boolean {
  try {
    const meta = JSON.parse(readFileSync(join(dir, IMAGE_METADATA_FILE), "utf8")) as unknown;
    return (
      typeof meta === "object" && meta !== null && (meta as { browser?: unknown }).browser === true
    );
  } catch {
    return false;
  }
}

/**
 * `destDir` に、イメージの `/opt/aicoop/browser/` の中身を作る：`browser-mcp.cjs` と
 * `node_modules/<パッケージ>/`（`@playwright/mcp` と、その dependencies をたどったもの）。
 * 作ったパッケージの名前を返す
 */
export function stageBrowserBundle(destDir: string): string[] {
  mkdirSync(join(destDir, "node_modules"), { recursive: true });
  cpSync(realpathSync(BROWSER_LAUNCHER_PATH), join(destDir, basename(BROWSER_LAUNCHER_PATH)));
  const copied: string[] = [];
  const visit = (name: string, from: string) => {
    if (copied.includes(name)) return;
    const real = realpathSync(from);
    cpSync(real, join(destDir, "node_modules", ...name.split("/")), {
      recursive: true,
      dereference: true,
    });
    copied.push(name);
    const manifest = JSON.parse(readFileSync(join(real, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    // 依存は、そのパッケージを含む node_modules の中にある（pnpm でも npm でも）
    const nodeModules = name.includes("/") ? dirname(dirname(real)) : dirname(real);
    for (const dep of Object.keys(manifest.dependencies ?? {})) {
      visit(dep, join(nodeModules, ...dep.split("/")));
    }
  };
  visit(PLAYWRIGHT_MCP_PACKAGE, playwrightMcpPackageDir());
  return copied;
}
