import { describe, expect, it } from "vitest";
import {
  formatPackagesMissing,
  IMAGE_BUILD_EXIT,
  PACKAGES_MISSING_PREFIX,
  parsePackagesMissing,
} from "./build-report.ts";

describe("D-383 の5・D-384 の7：aicoop image build から制御サーバーへ、作れなかった訳を渡す決まり", () => {
  it("終了コードは、Alpine にない名前が 4、ほかのプロセスが作っている（ロック）が 5", () => {
    expect(IMAGE_BUILD_EXIT).toEqual({ packagesMissing: 4, busy: 5 });
  });

  it("ない名前は、決まった始まりの1行（JSON）で書き、そのまま読み戻せる", () => {
    const line = formatPackagesMissing({
      branch: "v3.23",
      groups: new Map([
        ["dev", ["nope", "imagemagik"]],
        ["ops", ["x11"]],
      ]),
    });
    expect(line.startsWith(PACKAGES_MISSING_PREFIX)).toBe(true);
    expect(line).not.toContain("\n");
    const parsed = parsePackagesMissing(line);
    expect(parsed?.branch).toBe("v3.23");
    expect([...(parsed?.groups ?? [])]).toEqual([
      ["dev", ["nope", "imagemagik"]],
      ["ops", ["x11"]],
    ]);
  });

  const valid = { branch: "v3.23", groups: { dev: ["nope"] } };
  const line = (value: unknown) => `${PACKAGES_MISSING_PREFIX}${JSON.stringify(value)}`;

  it.each([
    ["始まりが違う", `x${line(valid)}`],
    ["JSON でない", `${PACKAGES_MISSING_PREFIX}{nope`],
    ["知らないキー", line({ ...valid, extra: 1 })],
    ["版の形が違う", line({ ...valid, branch: "../x" })],
    ["部署がない", line({ ...valid, groups: {} })],
    ["部署 ID の形が違う", line({ ...valid, groups: { "../dev": ["nope"] } })],
    ["名前が配列でない", line({ ...valid, groups: { dev: "nope" } })],
    ["名前が空", line({ ...valid, groups: { dev: [] } })],
    ["名前の形が違う", line({ ...valid, groups: { dev: ["jq;rm -rf /"] } })],
    ["名前が長すぎる", line({ ...valid, groups: { dev: ["a".repeat(101)] } })],
    ["行が長すぎる", line({ ...valid, groups: { dev: ["a".repeat(100)] } }).padEnd(70_000, " ")],
  ])("拒否：形の違う行（%s）は読まない（null）", (_label, text) => {
    expect(parsePackagesMissing(text)).toBeNull();
  });
});
