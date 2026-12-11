import type { ProxiedRequest } from "@aicoop/shared";
import { describe, expect, it } from "vitest";
import {
  encodeHoldFile,
  QUERY_SECRET_MASK,
  readHoldFile,
  type SavedHoldRequest,
  savedRequestFrom,
} from "./hold-file.ts";

const FRED_PH = `GONDOLIN_SECRET_${"ab".repeat(24)}`;
const OTHER_PH = `GONDOLIN_SECRET_${"cd".repeat(24)}`;
const OBS = "/fred/series/observations";

function request(path: string, over: Partial<ProxiedRequest> = {}): ProxiedRequest {
  return {
    method: "GET",
    protocol: "https",
    host: "api.stlouisfed.org",
    port: 443,
    path,
    headers: {},
    bodyBytes: 0,
    readBody: async () => new Uint8Array(),
    ...over,
  };
}

describe("5.2.6 の1・D-366 の8：クエリに入れる資格の仮の札の保存", () => {
  it("ドライバーが置き換えると決めた仮の札だけを別の伏せ字にし、ほかの仮の札は今までの伏せ字にする", () => {
    const saved = savedRequestFrom(
      request(`${OBS}?series_id=${OTHER_PH}&api_key=${FRED_PH}`, {
        querySecretPlaceholder: FRED_PH,
      }),
      new Uint8Array(),
      undefined,
    );
    expect(saved.url).toBe(
      `https://api.stlouisfed.org${OBS}?series_id=GONDOLIN_SECRET_****&api_key=${QUERY_SECRET_MASK}`,
    );
    expect(saved.querySecret).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(FRED_PH);
    expect(JSON.stringify(saved)).not.toContain(OTHER_PH);
  });

  it("拒否側：置き換えると決まっていなければ、api_key の仮の札も今までの伏せ字のまま（再送で本物にしない）", () => {
    const saved = savedRequestFrom(
      request(`${OBS}?api_key=${FRED_PH}`),
      new Uint8Array(),
      undefined,
    );
    expect(saved.url).toBe(`https://api.stlouisfed.org${OBS}?api_key=GONDOLIN_SECRET_****`);
    expect(saved.querySecret).toBeUndefined();
  });

  it("拒否側：箱がそのまま書いた別の伏せ字の文字は、置き換えると決まった印にならない", () => {
    const saved = savedRequestFrom(
      request(`${OBS}?api_key=${QUERY_SECRET_MASK}`, { querySecretPlaceholder: FRED_PH }),
      new Uint8Array(),
      undefined,
    );
    expect(saved.querySecret).toBeUndefined();
  });

  it("ファイルに書いて読み戻しても、印（query_secret）が残る。ない印は付かない", () => {
    const base: SavedHoldRequest = {
      method: "GET",
      url: `https://api.stlouisfed.org${OBS}?api_key=${QUERY_SECRET_MASK}`,
      headers: {},
      body: new Uint8Array(),
      auth: null,
    };
    expect(readHoldFile(encodeHoldFile({ ...base, querySecret: true })).querySecret).toBe(true);
    expect(readHoldFile(encodeHoldFile(base)).querySecret).toBeUndefined();
  });

  it("拒否側：印が true でないファイルは、形が違うものとして読まない", () => {
    const head = JSON.stringify({
      format: "aicoop-hold/1",
      method: "GET",
      url: `https://api.stlouisfed.org${OBS}`,
      headers: {},
      body_bytes: 0,
      query_secret: "yes",
    });
    expect(() => readHoldFile(Buffer.from(`${head}\n`, "utf8"))).toThrow(/形が違います/);
  });
});
