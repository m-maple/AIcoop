import { describe, expect, it } from "vitest";
import {
  isQuerySecretValue,
  mentionsInRequest,
  placeQuerySecret,
  type QuerySecretInput,
  responseEchoesSecret,
} from "./query-secret.ts";

const PH = "GONDOLIN_SECRET_0123456789abcdef0123456789abcdef0123456789abcdef";
const REAL = "abcdefghijklmnopqrstuvwxyz012345";

function place(target: string, over: Partial<QuerySecretInput> = {}) {
  return placeQuerySecret({
    target,
    headers: {},
    hasBody: false,
    param: "api_key",
    placeholder: PH,
    value: REAL,
    ...over,
  });
}

describe("5.2.1 の6（D-366 の2）：クエリの仮の札を置き換えるとき", () => {
  it("api_key がちょうど1つで、値が仮の札とちょうど同じなら、その値だけが本物になる", () => {
    const out = place(`/fred/series?series_id=DGS10&api_key=${PH}&file_type=json`);
    expect(out).toEqual({
      kind: "inject",
      target: `/fred/series?series_id=DGS10&api_key=${REAL}&file_type=json`,
    });
  });

  it("api_key が最初でも最後でも、ほかの項目の書き方（%xx・+）はそのまま残す", () => {
    expect(place(`/fred/series/search?api_key=${PH}&search_text=japan+yen%20rate`)).toEqual({
      kind: "inject",
      target: `/fred/series/search?api_key=${REAL}&search_text=japan+yen%20rate`,
    });
  });

  it("仮の札がどこにもなければ、何もしない（absent）。ほかの名前の api_key があっても同じ", () => {
    expect(place("/fred/series?series_id=DGS10")).toEqual({ kind: "absent" });
    expect(place("/fred/series?api_key=x&api_key=y")).toEqual({ kind: "absent" });
    expect(place("/fred/series")).toEqual({ kind: "absent" });
  });
});

describe("5.2.1 の6（D-366 の2・3）：拒否される側", () => {
  it("api_key が2つ（同じ名前）", () => {
    expect(place(`/fred/series?api_key=${PH}&api_key=${PH}`)).toEqual({
      kind: "reject",
      why: "duplicate",
    });
    expect(place(`/fred/series?api_key=${PH}&api_key=other`)).toEqual({
      kind: "reject",
      why: "duplicate",
    });
  });

  it("サーバーが同じ名前として読む形（大文字・%xx・.・空白・[]・+）が重なる", () => {
    for (const other of [
      "API_KEY=x",
      "Api_Key=x",
      "api%5Fkey=x",
      "api%5fkey=x",
      "api.key=x",
      "api+key=x",
      "api%20key=x",
      "api_key[]=x",
      "api_key[0]=x",
      "%61pi_key=x",
      "api%255Fkey=x",
      "%20api_key=x",
    ]) {
      expect(place(`/fred/series?${other}&api_key=${PH}`), other).toEqual({
        kind: "reject",
        why: "duplicate",
      });
    }
  });

  it("項目の名前を書いたとおりに書いていない（%xx・大文字）", () => {
    for (const name of ["api%5Fkey", "API_KEY", "api.key", "api_key[]"]) {
      expect(place(`/fred/series?${name}=${PH}`), name).toEqual({
        kind: "reject",
        why: "not_exact",
      });
    }
  });

  it("値が仮の札とちょうど同じでない（前後に文字・%xx・大文字・; で続ける）", () => {
    for (const value of [
      `x${PH}`,
      `${PH}x`,
      `${PH};series_id=DGS10`,
      `${PH.replace("_", "%5F")}`,
      PH.toLowerCase(),
      `${PH}%00`,
      `"${PH}"`,
    ]) {
      expect(place(`/fred/series?api_key=${value}`), value).toEqual({
        kind: "reject",
        why: "not_exact",
      });
    }
  });

  it("api_key がなく、仮の札がほかの項目にだけある", () => {
    expect(place(`/fred/series?series_id=${PH}`)).toEqual({ kind: "reject", why: "not_exact" });
  });

  it("仮の札が、ほかの項目・パス・# のあと にもある（そのまま・%xx・大文字・二重の %xx）", () => {
    for (const target of [
      `/fred/series?series_id=${PH}&api_key=${PH}`,
      `/fred/series?api_key=${PH}&series_id=x${PH}x`,
      `/fred/series?api_key=${PH}&${PH}=1`,
      `/fred/${PH}?api_key=${PH}`,
      `/fred/series?api_key=${PH}&series_id=${PH.replaceAll("_", "%5F")}`,
      `/fred/series?api_key=${PH}&series_id=${PH.replaceAll("_", "%255F")}`,
      `/fred/series?api_key=${PH}&series_id=${PH.toUpperCase()}`,
      `/fred/series?api_key=${PH}&series_id=${PH.replace("GONDOLIN", "%47ONDOLIN")}`,
      `/fred/series?api_key=${PH}#${PH}`,
    ]) {
      expect(place(target), target).toEqual({ kind: "reject", why: "elsewhere" });
    }
  });

  it("仮の札がヘッダーにもある（Authorization の Bearer・Basic の中・ほかのヘッダー・%xx）", () => {
    const target = `/fred/series?api_key=${PH}`;
    const cases: Record<string, string>[] = [
      { authorization: `Bearer ${PH}` },
      { authorization: `Basic ${Buffer.from(`user:${PH}`).toString("base64")}` },
      { "x-api-key": PH },
      { cookie: `k=${PH.replaceAll("_", "%5F")}` },
      { referer: `https://example.com/?k=${PH.toLowerCase()}` },
    ];
    for (const headers of cases) {
      expect(place(target, { headers }), JSON.stringify(Object.keys(headers))).toEqual({
        kind: "reject",
        why: "elsewhere",
      });
    }
  });

  it("仮の札がヘッダーにだけある（クエリの資格はヘッダーでは置き換えない）", () => {
    expect(
      place("/fred/series?series_id=DGS10", { headers: { authorization: `Bearer ${PH}` } }),
    ).toEqual({
      kind: "reject",
      why: "not_exact",
    });
  });

  it("本文がある", () => {
    expect(place(`/fred/series?api_key=${PH}`, { hasBody: true })).toEqual({
      kind: "reject",
      why: "body",
    });
  });

  it("本物の値が URL にそのまま入らない形なら、置き換えない", () => {
    for (const value of [
      "has space in it",
      "abc&api_key=x",
      "abc%41defgh",
      "short",
      "日本語の値ですよね",
    ]) {
      expect(place(`/fred/series?api_key=${PH}`, { value }), value).toEqual({
        kind: "reject",
        why: "unsafe_value",
      });
    }
  });
});

describe("5.2.1 の6（D-366 の4・5）：本物の値を探す・値の形", () => {
  it("URL・ヘッダーに本物の値があるかを、そのまま・%xx・大文字で探す", () => {
    expect(mentionsInRequest(`/fred/series?api_key=${REAL}`, {}, REAL)).toBe(true);
    expect(mentionsInRequest(`/x?next=${REAL.toUpperCase()}`, {}, REAL)).toBe(true);
    expect(mentionsInRequest(`/x?next=%61${REAL.slice(1)}`, {}, REAL)).toBe(true);
    expect(mentionsInRequest("/x", { referer: `https://a.test/?k=${REAL}` }, REAL)).toBe(true);
    expect(
      mentionsInRequest(
        "/x",
        { authorization: `Basic ${Buffer.from(`u:${REAL}`).toString("base64")}` },
        REAL,
      ),
    ).toBe(true);
    expect(mentionsInRequest(`/fred/series?api_key=${PH}`, { accept: "*/*" }, REAL)).toBe(false);
  });

  it("URL にそのまま入る文字（英数字と . _ ~ -）で8〜512文字だけ", () => {
    expect(isQuerySecretValue(REAL)).toBe(true);
    expect(isQuerySecretValue("A-b_c.d~e")).toBe(true);
    for (const bad of [
      "",
      "short",
      "a b c d e f",
      "abc+defgh",
      "abc%20defg",
      "a".repeat(513),
      "ａｂｃｄｅｆｇｈ",
    ]) {
      expect(isQuerySecretValue(bad), bad).toBe(false);
    }
  });
});

describe("D-366 の4：鍵をクエリに入れて送ったリクエストへの応答を、箱へ返してはならないか", () => {
  const headers: [string, string][] = [["content-type", "application/json"]];
  const ok = { status: 200, statusText: "OK", headers };

  it("ふつうの応答（200・404・304）は返してよい", () => {
    expect(responseEchoesSecret(ok, REAL)).toBe(false);
    expect(responseEchoesSecret({ ...ok, status: 404, statusText: "Not Found" }, REAL)).toBe(false);
    expect(responseEchoesSecret({ ...ok, status: 304, statusText: "Not Modified" }, REAL)).toBe(
      false,
    );
  });

  it("拒否側：3xx（304 を除く）は、Location がなくても・崩れていても・規格にない番号でも返さない", () => {
    for (const status of [300, 301, 302, 303, 305, 306, 307, 308, 399]) {
      const res = { status, statusText: "", headers: [] };
      expect(responseEchoesSecret(res, REAL), String(status)).toBe(true);
    }
    const broken = { status: 302, statusText: "Found", headers: [["location", "::not a url"]] };
    expect(responseEchoesSecret(broken as typeof ok, REAL)).toBe(true);
  });

  it.each([
    ["location", `https://api.stlouisfed.org/fred/series?api_key=${REAL}`],
    ["content-location", `/fred/series?api_key=${REAL}`],
    ["link", `<https://api.stlouisfed.org/fred/series?api_key=${REAL}>; rel="next"`],
    ["set-cookie", `last=${REAL.toUpperCase()}; Path=/`],
    ["x-debug", `api_key%3D${REAL}`],
  ])(
    "拒否側：200 でも、ヘッダー %s に本物の値（大文字・符号にした形も）があれば返さない",
    (name, value) => {
      const many: [string, string][] = [...headers, ["set-cookie", "a=1"], [name, value]];
      expect(responseEchoesSecret({ ...ok, headers: many }, REAL)).toBe(true);
    },
  );

  it("拒否側：理由句・ヘッダーの名前に本物の値があれば返さない", () => {
    expect(responseEchoesSecret({ ...ok, statusText: `bad key ${REAL}` }, REAL)).toBe(true);
    expect(responseEchoesSecret({ ...ok, headers: [[`x-${REAL}`, "1"]] }, REAL)).toBe(true);
  });
});
