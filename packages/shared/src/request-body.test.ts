import { describe, expect, it } from "vitest";
import { MAX_MATCH_BODY_BYTES, readJsonFields, readJsonFieldsOf } from "./request-body.ts";

const JSON_TYPE = { "content-type": "application/json" };
const enc = (text: string) => new TextEncoder().encode(text);
const read = (text: string, headers: Record<string, string> = JSON_TYPE) =>
  readJsonFields(headers, enc(text));

// 5.2.3 の10（D-405 の2）：本文の項目で照らすときの本文の読み方
describe("readJsonFields（D-405 の2）", () => {
  it("Content-Type が application/json の、値が文字列だけの JSON のオブジェクトを、項目の名前と値にする", () => {
    expect(read('{"state":"closed"}')).toEqual({ state: "closed" });
    expect(read(' {\n\t"base" : "main" ,\r\n "x_y":"" } ')).toEqual({ base: "main", x_y: "" });
    expect(read("{}")).toEqual({});
    // \u の書き方は、読んだあとの文字で返す
    expect(read('{"\\u0073tate":"cl\\u006fsed"}')).toEqual({ state: "closed" });
  });

  it("Content-Type の大文字・小文字と charset=utf-8 は問わない。名前の大文字・小文字の違うヘッダーでも読む", () => {
    for (const type of [
      "application/json",
      "Application/JSON",
      "application/json; charset=utf-8",
      "application/json;charset=UTF-8",
      'application/json; charset="utf-8"',
    ]) {
      expect(read('{"state":"closed"}', { "content-type": type }), type).toEqual({
        state: "closed",
      });
    }
    expect(read('{"state":"closed"}', { "Content-Type": "application/json" })).toEqual({
      state: "closed",
    });
    expect(read('{"state":"closed"}', { ...JSON_TYPE, "content-encoding": "identity" })).toEqual({
      state: "closed",
    });
  });

  it("拒否側（D-405 の2(b)）：Content-Type がない・JSON でない・ほかのパラメーター・2つある、Content-Encoding があるものは読まない", () => {
    const body = '{"state":"closed"}';
    expect(read(body, {})).toBeNull();
    for (const type of [
      "application/x-www-form-urlencoded",
      "text/plain",
      "application/json-patch+json",
      "application/json; charset=latin1",
      "application/json; boundary=x",
      "application/json, text/plain",
      "",
    ]) {
      expect(read(body, { "content-type": type }), type).toBeNull();
    }
    expect(
      read(body, { "content-type": "application/json", "Content-Type": "text/plain" }),
    ).toBeNull();
    for (const encoding of ["gzip", "br", "deflate", "identity, gzip"]) {
      expect(read(body, { ...JSON_TYPE, "content-encoding": encoding }), encoding).toBeNull();
    }
  });

  it("拒否側（D-405 の2(c)）：JSON のオブジェクトでない・値が文字列でない・入れ子・読めない UTF-8・壊れた JSON は読まない", () => {
    for (const text of [
      "",
      "[]",
      '"closed"',
      "null",
      '{"state":true}',
      '{"state":1}',
      '{"state":null}',
      '{"state":["closed"]}',
      '{"state":{"x":"y"}}',
      '{"state":"closed",}',
      '{"state":"closed"} {}',
      '{"state":"closed"',
      "{'state':'closed'}",
      '{state:"closed"}',
      '{"state":"clo\nsed"}',
    ]) {
      expect(read(text), JSON.stringify(text)).toBeNull();
    }
    expect(
      readJsonFields(JSON_TYPE, new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x22, 0x22, 0x7d])),
    ).toBeNull();
  });

  it("拒否側（D-405 の2(d)）：同じ名前の項目が2つある本文は読まない（\\u で書いた同じ名前も）", () => {
    expect(read('{"state":"open","state":"closed"}')).toBeNull();
    expect(read('{"state":"open","\\u0073tate":"closed"}')).toBeNull();
  });

  it("拒否側（D-405 の2(c)）：64 KiB を超える本文は読まない", () => {
    const pad = "a".repeat(MAX_MATCH_BODY_BYTES);
    expect(read(`{"base":"${pad}"}`)).toBeNull();
    const fits = "a".repeat(MAX_MATCH_BODY_BYTES - '{"base":""}'.length);
    expect(read(`{"base":"${fits}"}`)).toEqual({ base: fits });
  });

  it("__proto__ という名前の項目も、ふつうの項目として返す（オブジェクトの元を変えない）", () => {
    const fields = read('{"__proto__":"x"}');
    expect(fields).not.toBeNull();
    expect(Object.keys(fields ?? {})).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(fields)).not.toBe("x");
  });
});

describe("readJsonFieldsOf（D-405 の3：資格プロキシが本文を読む）", () => {
  const req = (body: string, bodyBytes: number | null, headers = JSON_TYPE) => {
    let reads = 0;
    return {
      headers,
      bodyBytes,
      readBody: async () => {
        reads++;
        return enc(body);
      },
      reads: () => reads,
    };
  };

  it("本文を読んで、readJsonFields と同じに返す", async () => {
    const r = req('{"state":"closed"}', 18);
    expect(await readJsonFieldsOf(r)).toEqual({ state: "closed" });
    expect(r.reads()).toBe(1);
  });

  it("拒否側：Content-Length で 64 KiB を超えると分かれば、読まずに null", async () => {
    const r = req('{"state":"closed"}', MAX_MATCH_BODY_BYTES + 1);
    expect(await readJsonFieldsOf(r)).toBeNull();
    expect(r.reads()).toBe(0);
  });

  it("拒否側：本文を読めない（大きすぎて読むのをやめた・切れた）なら null", async () => {
    expect(
      await readJsonFieldsOf({
        headers: JSON_TYPE,
        bodyBytes: null,
        readBody: async () => {
          throw new Error("本文が大きすぎます");
        },
      }),
    ).toBeNull();
  });
});
