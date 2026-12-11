import { describe, expect, it } from "vitest";
import {
  SECRET_GUIDES,
  secretGuideFor,
  secretGuideForKind,
  secretGuideHint,
  secretTokenProblem,
} from "./api-secret-guides.ts";
import { loadBuiltinServices } from "./testing/builtin-services.ts";

// 本物に見えるトークンの形をソースに書かない（GitHub の秘密の検出に当たらないように、実行時に組み立てる）
const HEX32 = "0123456789abcdef".repeat(2);
const VALID = `KGAT_${HEX32}`;

describe("D-358：サービスの資格の作り方（資格の画面・決めることの行・準備の確認の案内）", () => {
  it("Kaggle：資格の ID は kaggle・種類は static_token。トークンを作る場所は https://www.kaggle.com/settings/api の「Generate New Token」", () => {
    const guide = secretGuideFor("kaggle");
    expect(guide).toMatchObject({
      id: "kaggle",
      service: "Kaggle",
      kind: "static_token",
      url: "https://www.kaggle.com/settings/api",
      button: "Generate New Token",
    });
    expect(guide?.steps.join("\n")).toContain("Generate New Token");
    expect(guide?.steps.join("\n")).toContain("KGAT_");
    expect(guide?.where).toContain("Generate New Token");
  });

  it("作り方の宛先は https で、サービスの ID と種類は組み込みのサービス定義と合う（定義と案内がずれない）", () => {
    const builtins = loadBuiltinServices();
    expect(SECRET_GUIDES.length).toBeGreaterThan(0);
    for (const guide of SECRET_GUIDES) {
      expect(new URL(guide.url).protocol, guide.id).toBe("https:");
      const service = builtins.find((d) => d.id === guide.id);
      expect(service?.secret?.kind, guide.id).toBe(guide.kind);
    }
  });

  it("D-359：作り方は、研究専用の Kaggle アカウントを使い、価値のあるデータ・ほかの資格を置かないよう勧める", () => {
    const guide = secretGuideFor("kaggle");
    const text = [...(guide?.steps ?? []), guide?.note ?? ""].join(" ");
    expect(text).toContain("研究専用");
    expect(text).toContain("価値のあるデータ");
    expect(text).toContain("Secrets");
  });

  it("D-358 の3：画面での登録の案内（ターミナルのコマンドを含まない）", () => {
    const guide = secretGuideFor("kaggle");
    if (guide === null) throw new Error("kaggle がない");
    const hint = secretGuideHint(guide);
    expect(hint).toContain("https://www.kaggle.com/settings/api");
    expect(hint).toContain("Generate New Token");
    expect(hint).toContain("承認アプリの資格の画面");
    expect(hint).toContain("ID kaggle");
    expect(hint).not.toContain("aicoop secret set");
  });

  it("C1：サービス定義の資格の種類が作り方と合うときだけ、作り方を返す（拒否側：種類が違う・知らない・定義に資格がない）", () => {
    expect(secretGuideForKind("kaggle", "static_token")?.id).toBe("kaggle");
    expect(secretGuideForKind("kaggle", "google_oauth")).toBeNull();
    expect(secretGuideForKind("kaggle", "gh_cli")).toBeNull();
    expect(secretGuideForKind("kaggle", undefined)).toBeNull();
    expect(secretGuideForKind("kaggle", null)).toBeNull();
    expect(secretGuideForKind("github", "static_token")).toBeNull();
  });

  it("拒否側：作り方のないサービス・資格の ID の形でないものは null", () => {
    expect(secretGuideFor("github")).toBeNull();
    expect(secretGuideFor("web")).toBeNull();
    expect(secretGuideFor("")).toBeNull();
    expect(secretGuideFor("Kaggle")).toBeNull();
    expect(secretGuideFor("__proto__")).toBeNull();
    expect(secretGuideFor("constructor")).toBeNull();
  });
});

describe("D-358 の4：貼り付けたものが Kaggle の API トークンの形か（公式の CLI の _validate_access_token_format と同じ見方）", () => {
  it("KGAT_ のあとが16進の32文字なら通す（前後の空白は除いて見る）", () => {
    expect(secretTokenProblem("kaggle", VALID)).toBeNull();
    expect(secretTokenProblem("kaggle", `  ${VALID}\n`)).toBeNull();
    expect(secretTokenProblem("kaggle", `KGAT_${HEX32.toUpperCase()}`)).toBeNull();
  });

  it("KGAT_ で始まらない形は通す（Kaggle がトークンの形を変えても登録できる）", () => {
    expect(secretTokenProblem("kaggle", "kgxx_some-future-token")).toBeNull();
  });

  const legacyKey = HEX32;
  it.each([
    [
      "kaggle.json の中身（古い鍵の JSON）",
      `{"username":"me","key":"${legacyKey}"}`,
      "kaggle.json",
    ],
    ["トークンを JSON で包んだもの", `{"token":"${VALID}"}`, "JSON"],
    ["古い形の鍵（16進の32文字）", legacyKey, "Legacy API Credentials"],
    ["リフレッシュトークン（KGRT_）", `KGRT_${HEX32}`, "KGRT_"],
    ["引用符つき", `"${VALID}"`, "引用符"],
    ["KAGGLE_API_TOKEN= つき", `KAGGLE_API_TOKEN=${VALID}`, "KAGGLE_API_TOKEN="],
    ["途中で切れた KGAT_", VALID.slice(0, -3), "32文字"],
    ["16進でない文字のある KGAT_", `KGAT_${"z".repeat(32)}`, "32文字"],
    ["2つ貼り付けた", `${VALID} ${VALID}`, "32文字"],
    ["空白のある値", "some token", "空白"],
  ])("拒否側：%s は、理由を返す（入力した中身は文に入れない）", (_what, input, words) => {
    const problem = secretTokenProblem("kaggle", input);
    expect(problem).not.toBeNull();
    expect(problem).toContain(words);
    expect(problem).not.toContain(HEX32);
    expect(problem).not.toContain(HEX32.toUpperCase());
  });

  it("作り方のないサービスの資格は見ない（中身の確かめは制御サーバーがする）", () => {
    expect(secretTokenProblem("github", legacyKey)).toBeNull();
    expect(secretTokenProblem("lanllm", '{"a":1}')).toBeNull();
  });
});
