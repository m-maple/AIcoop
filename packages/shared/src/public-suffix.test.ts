import { afterEach, describe, expect, it, vi } from "vitest";
import { hasPublicSuffixBelow, isPublicSuffix, isWildcardDnsName } from "./public-suffix.ts";
import { isNamedHostGlob } from "./service.ts";

// 5.2.3 の7（D-316）：tldts（7.6.5）の規則の木から、下に規則がある名前を作る。版を上げたら、ここで確かめる
describe("D-316：公開の接尾辞の一覧とワイルドカード DNS", () => {
  it("D-316 の1・2：下に規則がある名前（ICANN の部・私的な部の両方）を見つける", () => {
    for (const name of [
      "com",
      "jp",
      "amazonaws.com",
      "compute.amazonaws.com",
      "windows.net",
      "core.windows.net",
      "fastly.net",
      "herokuapp.com",
    ]) {
      expect(hasPublicSuffixBelow(name), name).toBe(true);
    }
  });

  it("拒否側にしすぎない：下に規則のないよくある名前は見つけない", () => {
    for (const name of [
      "example.com",
      "google.com",
      "github.com",
      "boj.or.jp",
      "e-stat.go.jp",
      "gdeltproject.org",
      "s3.amazonaws.com",
    ]) {
      expect(hasPublicSuffixBelow(name), name).toBe(false);
    }
  });

  it("名前そのものが公開の接尾辞か（co.uk・github.io・s3.amazonaws.com・go.jp）", () => {
    for (const name of ["co.uk", "github.io", "s3.amazonaws.com", "go.jp", "com"]) {
      expect(isPublicSuffix(name), name).toBe(true);
    }
    for (const name of ["example.co.uk", "amazonaws.com", "boj.or.jp"]) {
      expect(isPublicSuffix(name), name).toBe(false);
    }
  });

  it("D-316 の3：ワイルドカード DNS とこの PC に引ける名前（lvh.me・localtest.me・localhost）とその下を見つけ、似た名前は見つけない", () => {
    for (const name of [
      "nip.io",
      "1.2.3.4.nip.io",
      "sslip.io",
      "1-2-3-4.sslip.io",
      "xip.io",
      "traefik.me",
      "lvh.me",
      "app.lvh.me",
      "localtest.me",
      "app.localtest.me",
      "localhost",
      "app.localhost",
    ]) {
      expect(isWildcardDnsName(name), name).toBe(true);
    }
    for (const name of [
      "notnip.io",
      "nip.io.example.com",
      "sslip.com",
      "mylvh.me",
      "localhost.example.com",
    ]) {
      expect(isWildcardDnsName(name), name).toBe(false);
    }
  });
});

// D-316 の2（再レビューの指摘）：tldts の中のファイルを読めない・形が違うときは、起動を止めず拒否側に倒す
describe("D-316 の2：公開の接尾辞の木を読めないときは、*. の形をすべて名前で絞ったことにしない", () => {
  afterEach(() => {
    vi.doUnmock("node:module");
    vi.resetModules();
  });

  /** tldts の中のファイルの読み込み（createRequire で読む）を差し替えて、判定の部品を読み込み直す */
  async function loadWith(trie: () => unknown) {
    vi.resetModules();
    vi.doMock("node:module", async (importOriginal) => ({
      ...(await importOriginal<typeof import("node:module")>()),
      createRequire: () => () => trie(),
    }));
    const suffix = await import("./public-suffix.ts");
    const service = await import("./service.ts");
    return {
      hasPublicSuffixBelow: suffix.hasPublicSuffixBelow,
      isNamedHostGlob: service.isNamedHostGlob,
    };
  }

  const broken: Array<[string, () => unknown]> = [
    [
      "ファイルが動いた（読み込めない）",
      () => {
        throw new Error("Cannot find module 'tldts/dist/cjs/src/data/trie.js'");
      },
    ],
    ["形が違う（中身が空）", () => ({})],
    [
      "形が違う（よく知られた規則が見つからない）",
      () => ({
        edgeStart: [0, 0],
        edgeLength: [],
        edgeChild: [],
        labelText: "",
        rulesRoot: 0,
      }),
    ],
    [
      "形が違う（辺の番号が木の外を指す）",
      () => ({ edgeStart: [0, 5], edgeLength: [1], edgeChild: [99], labelText: "x", rulesRoot: 0 }),
    ],
  ];

  it.each(broken)(
    "拒否側：%s なら、例外を投げずに *. の形を断り、名前そのものは通す",
    async (_, load) => {
      // 読み込み（import）そのものは失敗しない：制御サーバー・CLI・修理モードは起動する
      const broke = await loadWith(load);
      expect(() => broke.hasPublicSuffixBelow("example.com")).not.toThrow();
      expect(broke.hasPublicSuffixBelow("example.com")).toBe(true);
      for (const glob of ["*.example.com", "*.boj.or.jp", "*.amazonaws.com"]) {
        expect(broke.isNamedHostGlob(glob), glob).toBe(false);
      }
      for (const glob of ["www.example.com", "www.boj.or.jp"]) {
        expect(broke.isNamedHostGlob(glob), glob).toBe(true);
      }
    },
  );

  it("差し替えなければ（tldts 7.6.5 の本物の木）、*.example.com は名前で絞った形", () => {
    expect(isNamedHostGlob("*.example.com")).toBe(true);
    expect(hasPublicSuffixBelow("example.com")).toBe(false);
  });
});
