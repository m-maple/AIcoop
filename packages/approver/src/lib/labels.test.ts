import { describe, expect, test } from "vitest";
import { AUDIT_KIND_LABELS, actorLabel, deciderLabel, operationLabel } from "./labels.ts";

describe("操作の呼び名（承認アプリ）", () => {
  test("D-354：Kaggle の操作に呼び名がある（service が別の列でも引ける）", () => {
    expect(operationLabel("kaggle.read")).toBe("Kaggle を読む");
    expect(operationLabel("kaggle.kernel.push")).toBe("Kaggle へノートブックを送る");
    expect(operationLabel("kernel.push", "kaggle")).toBe("Kaggle へノートブックを送る");
    expect(operationLabel("dataset.push", "kaggle")).toBe("Kaggle へデータセットを送る");
    // service が分からなくても、1つに決まれば呼び名を出す
    expect(operationLabel("kernel.push")).toBe("Kaggle へノートブックを送る");
  });

  test("D-406：PR を閉じる・取り込み先を変える操作に呼び名がある（service が別の列でも引ける）", () => {
    expect(operationLabel("github.pr.close")).toBe("PR を閉じる・開き直す");
    expect(operationLabel("pr.update-base", "github")).toBe("PR の取り込み先を変える");
    expect(operationLabel("pr.merge", "github")).toBe("PR のマージ");
  });

  test("拒否側：Kaggle を足しても、ほかのサービスの操作の呼び名は変わらず、決まらないものは出さない", () => {
    expect(operationLabel("git.push")).toBe("git push");
    expect(operationLabel("push", "github")).toBeNull();
    expect(operationLabel("read")).toBeNull();
  });
});

describe("5.8 の16・D-374：自動の承認の記録の呼び名", () => {
  test("actor・decided_by の auto_approve は「自動の承認（設定）」と出す", () => {
    expect(actorLabel("auto_approve")).toBe("自動の承認（設定）");
    expect(deciderLabel("auto_approve")).toBe("自動の承認（設定）");
  });

  test("D-380：監査ログの止めた印と、署名でまたオンにしたことに呼び名がある", () => {
    expect(AUDIT_KIND_LABELS["auto_approve.stop"]).toBe("承認の自動を止めた");
    expect(AUDIT_KIND_LABELS["auto_approve.resume"]).toBe("承認の自動をまたオンにした（署名）");
  });

  test("拒否側：ほかの値は今までどおり（オーナーの端末と取り違えない）", () => {
    expect(actorLabel("owner:auto_approve")).toBe("オーナー（端末 auto_approve）");
    expect(actorLabel("system")).toBe("システム");
  });
});
