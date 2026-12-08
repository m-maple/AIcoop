import { describe, expect, it } from "vitest";
import {
  blockedAddressCheck,
  isBlockedAddressFor,
  isDestinationHost,
  isLocalDestination,
  isLoopbackHostName,
  isReservedLoopbackPort,
  type LocalDestination,
  localDestinationOf,
  reserveLoopbackPort,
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

  it("拒否側（D-271）：登録した host:port の名前がインターネットのアドレスに引けたら断る", () => {
    expect(isBlockedAddressFor("8.8.8.8", { host: "strata.lan", port: 8080 }, LIST)).toBe(true);
    expect(isBlockedAddressFor("2001:4860::8888", { host: "strata.lan", port: 8080 }, LIST)).toBe(
      true,
    );
  });

  it("D-271：登録していない宛先なら、インターネットのアドレスはふだんの判定（届いてよい）", () => {
    expect(isBlockedAddressFor("8.8.8.8", { host: "example.com", port: 443 }, [])).toBe(false);
    expect(isBlockedAddressFor("8.8.8.8", { host: "example.com", port: 443 }, LIST)).toBe(false);
    // 同じ名前でもポートが違えば登録した宛先ではない
    expect(isBlockedAddressFor("8.8.8.8", { host: "strata.lan", port: 443 }, LIST)).toBe(false);
  });

  it("blockedAddressCheck は、宛先ごとの判定の関数を返す", () => {
    const check = blockedAddressCheck({ host: "127.0.0.1", port: 8188 }, LIST);
    expect(check("127.0.0.1")).toBe(false);
    expect(check("169.254.169.254")).toBe(true);
    expect(blockedAddressCheck({ host: "127.0.0.1", port: 8189 }, LIST)("127.0.0.1")).toBe(true);
  });

  describe("D-271 の3：ローカルの網にしか出さない宛先（設定に登録したすべての network: local の host:port）", () => {
    const LOCAL_ONLY = [COMFY, STRATA, { host: "llm.lan", port: 8080 }];

    it("拒否側：この箱に渡していない（社員の並びにない）登録した宛先でも、インターネットのアドレスへは出さない", () => {
      expect(isBlockedAddressFor("8.8.8.8", { host: "llm.lan", port: 8080 }, [], LOCAL_ONLY)).toBe(
        true,
      );
      expect(
        isBlockedAddressFor("2001:4860::8888", { host: "llm.lan", port: 8080 }, [], LOCAL_ONLY),
      ).toBe(true);
      expect(
        blockedAddressCheck({ host: "LLM.LAN.", port: 8080 }, [], LOCAL_ONLY)("93.184.216.34"),
      ).toBe(true);
    });

    it("拒否側：社員の並びにない登録した宛先は、ローカルの網のアドレスへも届かない（ふだんの判定）", () => {
      expect(
        isBlockedAddressFor("192.168.1.20", { host: "llm.lan", port: 8080 }, [], LOCAL_ONLY),
      ).toBe(true);
      expect(
        isBlockedAddressFor("127.0.0.1", { host: "127.0.0.1", port: 8188 }, [], LOCAL_ONLY),
      ).toBe(true);
    });

    it("社員の並びにある宛先は、いままでどおりローカルの網のアドレスにだけ届く", () => {
      expect(isBlockedAddressFor("192.168.1.20", STRATA, LIST, LOCAL_ONLY)).toBe(false);
      expect(isBlockedAddressFor("8.8.8.8", STRATA, LIST, LOCAL_ONLY)).toBe(true);
    });

    it("登録していない宛先（ポートが違う・ほかの名前）は、ふだんの判定（インターネットのアドレスへ届く）", () => {
      expect(isBlockedAddressFor("8.8.8.8", { host: "llm.lan", port: 443 }, [], LOCAL_ONLY)).toBe(
        false,
      );
      expect(
        isBlockedAddressFor("8.8.8.8", { host: "example.com", port: 8080 }, [], LOCAL_ONLY),
      ).toBe(false);
    });
  });

  it("D-270 の5：isLoopbackHostName は、ループバックを指す名前（IP アドレス・localhost）だけ", () => {
    for (const host of ["127.0.0.1", "127.1.2.3", "::1", "localhost", "LOCALHOST", "a.localhost"]) {
      expect(isLoopbackHostName(host), host).toBe(true);
    }
    for (const host of ["192.168.1.20", "llm.lan", "localhost.lan", "mylocalhost", "fd00::1"]) {
      expect(isLoopbackHostName(host), host).toBe(false);
    }
  });

  it("localDestinationOf は URL から host:port を作る（既定のポート・IPv6 の角かっこ・大文字）", () => {
    expect(localDestinationOf("http://Strata.LAN:8080/v1")).toEqual(STRATA);
    expect(localDestinationOf("http://192.168.1.20")).toEqual({ host: "192.168.1.20", port: 80 });
    expect(localDestinationOf("https://gpu.lan")).toEqual({ host: "gpu.lan", port: 443 });
    expect(localDestinationOf("http://[fd00::1]:11434")).toEqual({ host: "fd00::1", port: 11434 });
    expect(isLocalDestination(LIST, { host: "[127.0.0.1]", port: 8188 })).toBe(true);
  });

  it.each([
    "http://*:8080",
    "https://*.lan",
    "http://*.*:8080",
    "http://gpu_box.lan:8080",
    "http://-gpu.lan:8080",
    "http://gpu-.lan:8080",
  ])("D-267 の5：localDestinationOf は、* や _ を含むホスト名を null にする：%s", (url) => {
    expect(localDestinationOf(url)).toBeNull();
  });

  it("D-267 の5：isDestinationHost は、IP アドレスと決めた形のホスト名だけを通す", () => {
    for (const host of ["127.0.0.1", "fd00::1", "strata.lan", "localhost", "xn--gpu-x63b.lan"]) {
      expect(isDestinationHost(host), host).toBe(true);
    }
    for (const host of ["*", "*.lan", "a_b.lan", "", "a..b", "Strata.lan", "a b"]) {
      expect(isDestinationHost(host), host).toBe(false);
    }
  });

  it.each(["ftp://strata.lan/", "file:///etc/passwd", "not a url", "http://:8080/"])(
    "localDestinationOf は http・https でない・読めない URL を null にする：%s",
    (url) => {
      expect(localDestinationOf(url)).toBeNull();
    },
  );
});

describe("D-267 の4：aicoop が自分で待ち受けているループバックのポート", () => {
  it("記録したポートへは、登録した宛先でもループバックのアドレスでは届かない。外せば、また届く", () => {
    const list = [
      { host: "127.0.0.1", port: 47_001 },
      { host: "localhost", port: 47_001 },
    ];
    const target = { host: "127.0.0.1", port: 47_001 };
    expect(isBlockedAddressFor("127.0.0.1", target, list)).toBe(false);
    const release = reserveLoopbackPort(47_001);
    try {
      expect(isReservedLoopbackPort(47_001)).toBe(true);
      for (const ip of ["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1"]) {
        expect(isBlockedAddressFor(ip, target, list), ip).toBe(true);
        expect(isBlockedAddressFor(ip, { host: "localhost", port: 47_001 }, list), ip).toBe(true);
      }
    } finally {
      release();
    }
    expect(isReservedLoopbackPort(47_001)).toBe(false);
    expect(isBlockedAddressFor("127.0.0.1", target, list)).toBe(false);
  });

  it("記録したポートでも、LAN のほかの機械（ループバックでない）は、登録どおり届く", () => {
    const list = [{ host: "strata.lan", port: 47_002 }];
    const release = reserveLoopbackPort(47_002);
    try {
      expect(isBlockedAddressFor("192.168.1.20", { host: "strata.lan", port: 47_002 }, list)).toBe(
        false,
      );
      // 名前がループバックに引けたときは断る（DNS で 127.0.0.1 に向けても届かない）
      expect(isBlockedAddressFor("127.0.0.1", { host: "strata.lan", port: 47_002 }, list)).toBe(
        true,
      );
    } finally {
      release();
    }
  });

  it("外す関数は何度呼んでもよく、ほかが記録した分は残る", () => {
    const first = reserveLoopbackPort(47_003);
    const second = reserveLoopbackPort(47_003);
    first();
    first();
    expect(isReservedLoopbackPort(47_003)).toBe(true);
    second();
    expect(isReservedLoopbackPort(47_003)).toBe(false);
  });

  it.each([0, -1, 65_536, 1.5, Number.NaN])("読めないポート %s は記録しない（例外）", (port) => {
    expect(() => reserveLoopbackPort(port)).toThrow();
  });
});
