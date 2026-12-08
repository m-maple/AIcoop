import { describe, expect, it } from "vitest";
import {
  blockedAddressCheck,
  isBlockedAddressFor,
  isLocalDestination,
  type LocalDestination,
  localDestinationOf,
} from "./local-destination.ts";

const COMFY: LocalDestination = { host: "127.0.0.1", port: 8188 };
const STRATA: LocalDestination = { host: "strata.lan", port: 8080 };
const LIST = [COMFY, STRATA];

describe("D-267：登録した内向きの宛先（host:port）の例外", () => {
  it("登録した host:port ちょうどなら、ローカルの網のアドレスを通す", () => {
    expect(isBlockedAddressFor("127.0.0.1", { host: "127.0.0.1", port: 8188 }, LIST)).toBe(false);
    expect(isBlockedAddressFor("192.168.1.20", { host: "strata.lan", port: 8080 }, LIST)).toBe(
      false,
    );
    expect(isBlockedAddressFor("10.0.0.5", { host: "STRATA.LAN.", port: 8080 }, LIST)).toBe(false);
    expect(isBlockedAddressFor("100.100.1.2", { host: "strata.lan", port: 8080 }, LIST)).toBe(
      false,
    );
    expect(isBlockedAddressFor("fd00::1", { host: "strata.lan", port: 8080 }, LIST)).toBe(false);
  });

  it.each<[string, string, string, number]>([
    ["ポートが違う（同じ機械のほかのサービス）", "127.0.0.1", "127.0.0.1", 8080],
    ["登録していない名前", "192.168.1.20", "other.lan", 8080],
    [
      "登録した名前でも、リンクローカル（クラウドのメタデータ）に引けた",
      "169.254.169.254",
      "strata.lan",
      8080,
    ],
    ["登録した名前でも、0.0.0.0 に引けた", "0.0.0.0", "strata.lan", 8080],
    ["登録した名前でも、マルチキャストに引けた", "224.0.0.1", "strata.lan", 8080],
    ["登録した名前でも、IPv6 のリンクローカルに引けた", "fe80::1", "strata.lan", 8080],
    ["登録した名前でも、ゾーンIDつきに引けた", "fe80::1%eth0", "strata.lan", 8080],
    ["読めないアドレス", "not-an-ip", "strata.lan", 8080],
  ])("%s は断る", (_label, ip, host, port) => {
    expect(isBlockedAddressFor(ip, { host, port }, LIST)).toBe(true);
  });

  it("登録がなければ、ローカルの網はいつもどおり断る（例外は登録したものだけ）", () => {
    expect(isBlockedAddressFor("127.0.0.1", { host: "127.0.0.1", port: 8188 }, [])).toBe(true);
    expect(isBlockedAddressFor("192.168.1.20", { host: "strata.lan", port: 8080 }, [])).toBe(true);
  });

  it("インターネットのアドレスは、登録のあるなしにかかわらず、ふだんの判定（届いてよい）", () => {
    expect(isBlockedAddressFor("8.8.8.8", { host: "strata.lan", port: 8080 }, LIST)).toBe(false);
    expect(isBlockedAddressFor("8.8.8.8", { host: "example.com", port: 443 }, [])).toBe(false);
  });

  it("blockedAddressCheck は、宛先ごとの判定の関数を返す", () => {
    const check = blockedAddressCheck({ host: "127.0.0.1", port: 8188 }, LIST);
    expect(check("127.0.0.1")).toBe(false);
    expect(check("169.254.169.254")).toBe(true);
    expect(blockedAddressCheck({ host: "127.0.0.1", port: 8189 }, LIST)("127.0.0.1")).toBe(true);
  });

  it("localDestinationOf は URL から host:port を作る（既定のポート・IPv6 の角かっこ・大文字）", () => {
    expect(localDestinationOf("http://Strata.LAN:8080/v1")).toEqual(STRATA);
    expect(localDestinationOf("http://192.168.1.20")).toEqual({ host: "192.168.1.20", port: 80 });
    expect(localDestinationOf("https://gpu.lan")).toEqual({ host: "gpu.lan", port: 443 });
    expect(localDestinationOf("http://[fd00::1]:11434")).toEqual({ host: "fd00::1", port: 11434 });
    expect(isLocalDestination(LIST, { host: "[127.0.0.1]", port: 8188 })).toBe(true);
  });

  it.each(["ftp://strata.lan/", "file:///etc/passwd", "not a url", "http://:8080/"])(
    "localDestinationOf は http・https でない・読めない URL を null にする：%s",
    (url) => {
      expect(localDestinationOf(url)).toBeNull();
    },
  );
});
