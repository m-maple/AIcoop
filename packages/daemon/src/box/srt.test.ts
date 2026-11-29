import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { aicoopPaths } from "../paths.ts";
import { srtDriverOptions } from "./srt.ts";

describe("D-51：daemon の srt の箱のドライバーの設定", () => {
  it("拒否：daemon.home とオーナーのホームを箱から読めなくし、箱の一時フォルダは runtime/ に作る", () => {
    const home = join("/home/owner", ".aicoop");
    const options = srtDriverOptions(aicoopPaths(home), "/home/owner");
    expect(options.denyRead).toEqual([aicoopPaths(home).home, "/home/owner"]);
    expect(options.tmpParent).toBe(aicoopPaths(home).runtimeDir);
  });

  it("daemon.home がオーナーのホームの外でも、両方を読めなくする", () => {
    const options = srtDriverOptions(aicoopPaths("/srv/aicoop"), "/home/owner");
    expect(options.denyRead).toContain("/home/owner");
    expect(options.denyRead).toContain(aicoopPaths("/srv/aicoop").home);
  });
});
