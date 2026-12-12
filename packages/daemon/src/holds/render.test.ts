import { describe, expect, it } from "vitest";
import type { GithubPrUpdateSummary } from "./prepare.ts";
import { renderHoldSummary } from "./render.ts";

const update: GithubPrUpdateSummary = {
  kind: "github_pr_update",
  operation: "github.pr.update-base",
  member_id: "dev-implementer",
  change: "base",
  repo: "myorg/app",
  number: 10,
  title: "古い調査の PR",
  state: "open",
  head_ref: "research-old",
  base_ref: "develop",
  new_base_ref: "main",
  warnings: [],
};

// 5.7.1 の2：部長のレビューのタスクに入れる要約
describe("5.7.1 の2・D-406 の5：github_pr_update の要約の文", () => {
  it("取り込み先を変える：リポジトリ・PR・タイトル・いまの状態と、取り込み先の前と後を書く", () => {
    expect(renderHoldSummary(update)).toBe(
      [
        "要約の種類：Pull Request を閉じる・取り込み先を変える（github_pr_update）",
        "すること：取り込み先（マージ先のブランチ）を変える",
        "リポジトリ：myorg/app",
        "PR：#10「古い調査の PR」",
        "いまの状態：open",
        "ブランチ：research-old",
        "取り込み先：develop → main",
      ].join("\n"),
    );
  });

  it("閉じる・開き直す：取り込み先は今のものだけ。注意があれば添える", () => {
    const close = renderHoldSummary({
      ...update,
      operation: "github.pr.close",
      change: "close",
      state: "closed",
      new_base_ref: null,
      warnings: ["この PR はもう閉じています（変わりません）"],
    });
    expect(close).toContain("すること：PR を閉じる");
    expect(close).toContain("取り込み先：develop\n");
    expect(close).toContain("注意：\n- この PR はもう閉じています（変わりません）");
    expect(renderHoldSummary({ ...update, change: "reopen", new_base_ref: null })).toContain(
      "すること：PR を開き直す",
    );
  });
});
