import { describe, expect, test } from "vitest";
import { operationLabel } from "./labels.ts";

describe("操作の呼び名（承認アプリ）", () => {
  test("D-354：Kaggle の操作に呼び名がある（service が別の列でも引ける）", () => {
    expect(operationLabel("kaggle.read")).toBe("Kaggle を読む");
    expect(operationLabel("kaggle.kernel.push")).toBe("Kaggle へノートブックを送る");
    expect(operationLabel("kernel.push", "kaggle")).toBe("Kaggle へノートブックを送る");
    expect(operationLabel("dataset.push", "kaggle")).toBe("Kaggle へデータセットを送る");
    // service が分からなくても、1つに決まれば呼び名を出す
    expect(operationLabel("kernel.push")).toBe("Kaggle へノートブックを送る");
  });

  test("拒否側：Kaggle を足しても、ほかのサービスの操作の呼び名は変わらず、決まらないものは出さない", () => {
    expect(operationLabel("git.push")).toBe("git push");
    expect(operationLabel("push", "github")).toBeNull();
    expect(operationLabel("read")).toBeNull();
  });
});
