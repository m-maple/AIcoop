import { describe, expect, it } from "vitest";
import {
  SECRET_GUIDES,
  secretGuideFor,
  secretGuideForKind,
  secretGuideForService,
  secretGuideHint,
  secretTokenLabel,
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

  it("作り方の宛先は https で、サービスの ID・資格の ID・種類は組み込みのサービス定義と合う（定義と案内がずれない。D-367）", () => {
    const builtins = loadBuiltinServices();
    expect(SECRET_GUIDES.length).toBeGreaterThan(0);
    for (const guide of SECRET_GUIDES) {
      expect(new URL(guide.url).protocol, guide.id).toBe("https:");
      const service = builtins.find((d) => d.id === guide.serviceId);
      expect(service?.secret?.kind, guide.id).toBe(guide.kind);
      expect(service?.secret?.id ?? service?.id, guide.id).toBe(guide.id);
      expect(service === undefined ? null : secretGuideForService(service), guide.id).toBe(guide);
    }
  });

  it("D-369 の1：FRED は資格の ID fred-api-key・種類 static_token。鍵を作る場所は https://fredaccount.stlouisfed.org/apikeys の「Request API Key」", () => {
    const guide = secretGuideFor("fred-api-key");
    expect(guide).toMatchObject({
      id: "fred-api-key",
      serviceId: "fred",
      service: "FRED",
      kind: "static_token",
      url: "https://fredaccount.stlouisfed.org/apikeys",
      button: "Request API Key",
      tokenName: "API キー",
    });
    const text = [...(guide?.steps ?? []), guide?.note ?? "", guide?.where ?? ""].join(" ");
    expect(text).toContain("Request API Key");
    expect(text).toContain("32文字");
    expect(text).toContain("無料");
    expect(text).toContain("研究用");
    expect(text).toContain("120回");
    const hint = guide === null ? "" : secretGuideHint(guide);
    expect(hint).toContain("https://fredaccount.stlouisfed.org/apikeys");
    expect(hint).toContain("ID fred-api-key");
    expect(hint).toContain("API キー");
    expect(hint).not.toContain("aicoop secret set");
    expect(hint).toContain("で作った API キーを");
    // サービスの ID では引けない（資格の ID で引く）
    expect(secretGuideFor("fred")).toBeNull();
  });

  it("D-369 の2：サービスの作り方は、サービスの ID・資格の ID・種類がすべて合うときだけ（拒否側：上書きで違う形）", () => {
    const fred = { id: "fred", secret: { id: "fred-api-key", kind: "static_token" } };
    expect(secretGuideForService(fred)?.id).toBe("fred-api-key");
    expect(secretGuideForService({ id: "kaggle", secret: { kind: "static_token" } })?.id).toBe(
      "kaggle",
    );
    expect(secretGuideForService({ ...fred, secret: { kind: "static_token" } })).toBeNull();
    expect(
      secretGuideForService({ ...fred, secret: { id: "fred-api-key", kind: "google_oauth" } }),
    ).toBeNull();
    expect(
      secretGuideForService({ id: "other", secret: { id: "fred-api-key", kind: "static_token" } }),
    ).toBeNull();
    expect(
      secretGuideForService({ id: "kaggle", secret: { id: "kaggle-2", kind: "static_token" } }),
    ).toBeNull();
    expect(secretGuideForService({ id: "fred", secret: null })).toBeNull();
    expect(
      secretGuideForService({ id: "kaggle", secret: { id: null, kind: "static_token" } })?.id,
    ).toBe("kaggle");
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

describe("D-369 の3：貼り付けたものが FRED の API キーの形か（英小文字と数字の32文字）", () => {
  // 本物に見えるキーの形をソースに書かない（実行時に組み立てる）
  const KEY = "0123456789abcdefghijklmnopqrstuv";

  it("英小文字と数字の32文字なら通す（前後の空白は除いて見る）", () => {
    expect(secretTokenProblem("fred-api-key", KEY)).toBeNull();
    expect(
      secretTokenProblem(
        "fred-api-key",
        `  ${KEY}
`,
      ),
    ).toBeNull();
  });

  it.each([
    ["JSON で包んだもの", `{"token":"${KEY}"}`, "JSON"],
    ["api_key= つき", `api_key=${KEY}`, "api_key="],
    ["FRED_API_KEY= つき", `FRED_API_KEY=${KEY}`, "api_key="],
    ["引用符つき", `"${KEY}"`, "引用符"],
    ["大文字", KEY.toUpperCase(), "大文字"],
    ["途中で切れた", KEY.slice(0, -3), "32文字"],
    ["長い", `${KEY}x`, "32文字"],
    ["記号のある", `${KEY.slice(0, -1)}-`, "32文字"],
    ["2つ貼り付けた", `${KEY} ${KEY}`, "空白"],
    ["URL ごと", `https://api.stlouisfed.org/fred/series?api_key=${KEY}`, "api_key="],
  ])("拒否側：%s は、理由を返す（入力した中身は文に入れない）", (_what, input, words) => {
    const problem = secretTokenProblem("fred-api-key", input);
    expect(problem).not.toBeNull();
    expect(problem).toContain(words);
    expect(problem).not.toContain(KEY);
    expect(problem).not.toContain(KEY.toUpperCase());
  });
});

describe("D-369：画面・準備の確認に出す呼び名", () => {
  it("「<サービス> の<呼び名>」。呼び名が英字で始まるときだけ間に空白を入れる", () => {
    const kaggle = secretGuideFor("kaggle");
    const fred = secretGuideFor("fred-api-key");
    expect(kaggle === null ? "" : secretTokenLabel(kaggle)).toBe("Kaggle のトークン");
    expect(fred === null ? "" : secretTokenLabel(fred)).toBe("FRED の API キー");
  });
});
