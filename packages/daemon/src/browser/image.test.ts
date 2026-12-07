import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IMAGE_METADATA_FILE } from "@aicoop/box-gondolin";
import { afterAll, describe, expect, it } from "vitest";
import { imageHasBrowser, stageBrowserBundle } from "./image.ts";

const root = mkdtempSync(join(tmpdir(), "aicoop-browser-image-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("5.1.8 の6・D-229 の1：vm のイメージに入れるブラウザの束", () => {
  it("起動の台と、@playwright/mcp・playwright・playwright-core を平らな node_modules に置く", () => {
    const dest = join(root, "bundle");
    const copied = stageBrowserBundle(dest);
    expect(copied).toEqual(
      expect.arrayContaining(["@playwright/mcp", "playwright", "playwright-core"]),
    );
    expect(existsSync(join(dest, "browser-mcp.cjs"))).toBe(true);
    expect(existsSync(join(dest, "node_modules", "@playwright", "mcp", "cli.js"))).toBe(true);
    for (const name of ["playwright", "playwright-core"]) {
      expect(existsSync(join(dest, "node_modules", name, "package.json")), name).toBe(true);
    }
    // 束の中だけで Playwright MCP の CLI が読み込める（箱の中と同じ置き方）
    const r = spawnSync(
      process.execPath,
      [join(dest, "node_modules", "@playwright", "mcp", "cli.js"), "--version"],
      { encoding: "utf8", cwd: dest },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/\d+\.\d+\.\d+/);
  });
});

describe("D-229 の1：イメージの記録の browser", () => {
  const write = (name: string, content: string) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, IMAGE_METADATA_FILE), content);
    return dir;
  };

  it("browser: true のときだけ、ブラウザが入っているとみなす（拒否側：ない・読めない・違う値）", () => {
    expect(imageHasBrowser(write("yes", JSON.stringify({ browser: true })))).toBe(true);
    expect(imageHasBrowser(write("old", JSON.stringify({ packages: ["chromium"] })))).toBe(false);
    expect(imageHasBrowser(write("str", JSON.stringify({ browser: "true" })))).toBe(false);
    expect(imageHasBrowser(write("broken", "{"))).toBe(false);
    expect(imageHasBrowser(join(root, "none"))).toBe(false);
    expect(readFileSync(join(root, "yes", IMAGE_METADATA_FILE), "utf8")).toContain("browser");
  });
});
