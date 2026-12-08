import { describe, expect, it } from "vitest";
import {
  isNoWish,
  maskCredentialLike,
  normalizeWishText,
  parseWish,
  WISH_MASK,
  WISH_MAX_CHARS,
} from "./wish.ts";

describe("5.20 の3・D-283：要望の文の数え方", () => {
  it("上限は100文字", () => {
    expect(WISH_MAX_CHARS).toBe(100);
  });

  it("改行・タブは空白にし、続く空白を1つにして前後を切る", () => {
    expect(normalizeWishText("  ログを\n\n読む\t道具が  ほしい \r\n")).toBe(
      "ログを 読む 道具が ほしい",
    );
  });

  it("制御文字・文字の向きを変える文字・見えない書式の文字を取り除く", () => {
    expect(normalizeWishText("a\u0007b\u202Ec\u2066d\u200Be\uFEFFf")).toBe("abcdef");
  });

  it("100文字（コードポイント）ちょうどは記録する", () => {
    const text = "あ".repeat(99) + "😀";
    expect([...text].length).toBe(100);
    expect(parseWish(text)).toEqual({ kind: "wish", text });
  });

  it("101文字は too_long（切らない）", () => {
    const text = "い".repeat(101);
    expect(parseWish(text)).toEqual({ kind: "too_long", chars: 101 });
  });

  it("数えるのは整えたあと：前後の空白・改行は数えない", () => {
    const text = `\n  ${"う".repeat(100)}  \n`;
    expect(parseWish(text)).toEqual({ kind: "wish", text: "う".repeat(100) });
  });

  it("見えない文字を足して上限を超えたように見せても、取り除いてから数える", () => {
    const text = "え".repeat(100) + "\u200B".repeat(20);
    expect(parseWish(text)).toEqual({ kind: "wish", text: "え".repeat(100) });
  });

  it("文字列でなければ invalid", () => {
    expect(parseWish(123)).toEqual({ kind: "invalid" });
    expect(parseWish({ text: "a" })).toEqual({ kind: "invalid" });
    expect(parseWish(null)).toEqual({ kind: "invalid" });
  });

  it("書いていなければ none", () => {
    expect(parseWish(undefined)).toEqual({ kind: "none" });
  });
});

describe("5.20 の3・D-283：空・「特になし」は記録しない", () => {
  for (const text of [
    "",
    "   ",
    "\n\t",
    "特になし",
    "特になし。",
    "とくになし",
    "なし",
    "無し",
    "特に無し",
    "特にない",
    "特にありません。",
    "ありません",
    "None",
    "nothing.",
    "N/A",
    "-",
    "ｎｏｎｅ",
    "（特になし）",
  ]) {
    it(`${JSON.stringify(text)} は none`, () => {
      expect(parseWish(text)).toEqual({ kind: "none" });
    });
  }

  it("「特になし」で始まっても、続きがあれば要望", () => {
    expect(isNoWish("特になし。強いて言えばログの検索がほしい")).toBe(false);
    expect(parseWish("ログの検索がほしい（ほかは特になし）")).toEqual({
      kind: "wish",
      text: "ログの検索がほしい（ほかは特になし）",
    });
  });
});

describe("5.20 の4・D-284 の2：資格に見える形を伏せる", () => {
  const cases: [string, string][] = [
    ["GitHub のトークン", `ghp_${"a1B2".repeat(9)}`],
    ["GitHub のトークン（ほかの種類）", `gho_${"Z9y8".repeat(9)}`],
    ["細かい権限の GitHub のトークン", `github_pat_${"11ABCDEFG0".repeat(4)}`],
    ["sk- の鍵", `sk-ant-api03-${"xY9_".repeat(8)}`],
    ["Slack のトークン", "xoxb-1234567890-abcdefghij"],
    ["AWS のアクセスキー", "AKIAABCDEFGHIJKLMNOP"],
    ["Google の API キー", `AIza${"SyA1b2C3d4".repeat(4)}`],
    ["JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N"],
    ["英字と数字が混ざった32文字以上", "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7"],
  ];
  for (const [name, secret] of cases) {
    it(`${name}は ${WISH_MASK} になる（拒否側）`, () => {
      const masked = maskCredentialLike(`鍵は ${secret} です`);
      expect(masked).not.toContain(secret);
      expect(masked).toContain(WISH_MASK);
      expect(masked.startsWith("鍵は ")).toBe(true);
    });
  }

  it("Bearer のあとの長い値を伏せる", () => {
    const masked = maskCredentialLike("Authorization: Bearer abcdefghijklmnop1234 を使いたい");
    expect(masked).toBe(`Authorization: Bearer ${WISH_MASK} を使いたい`);
  });

  it("秘密鍵の始まりから終わりまでを伏せる", () => {
    const masked = maskCredentialLike(
      "-----BEGIN OPENSSH PRIVATE KEY----- b3BlbnNzaC1rZXktdjE -----END OPENSSH PRIVATE KEY----- を渡したい",
    );
    expect(masked).toBe(`${WISH_MASK} を渡したい`);
  });

  it("秘密鍵の終わりがなければ、文の終わりまで伏せる", () => {
    expect(maskCredentialLike("鍵 -----BEGIN RSA PRIVATE KEY----- MIIEow")).toBe(`鍵 ${WISH_MASK}`);
  });

  it("ふつうの文・短い英数字・ID はそのまま", () => {
    const text =
      "git の push を部長の承認なしで使いたい。issue #123 と t_01JABCDEFGHJKMNPQRSTVWXYZ0 を見た。sk-1 は鍵ではない";
    expect(maskCredentialLike(text)).toBe(text);
  });

  it("数字だけ・英字だけの長い続きは伏せない（ハッシュ以外の文を壊さない）", () => {
    const text = `${"1".repeat(40)} ${"abcdefghij".repeat(4)}`;
    expect(maskCredentialLike(text)).toBe(text);
  });
});
