import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  ALPINE_INDEX_MAX_BYTES,
  ALPINE_INDEX_MAX_COMPRESSED_BYTES,
  ALPINE_INDEX_TIMEOUT_MS,
  AlpinePackagesMissing,
  alpineIndexUrls,
  alpineSource,
  loadAlpinePackageIndex,
  missingAlpinePackages,
  missingFromIndex,
} from "./alpine-index.ts";
import { apkIndexTarGz } from "./testing/apk-index.ts";

const MAIN = [
  { name: "git" },
  { name: "jq", provides: ["cmd:jq=1.7.1-r0"] },
  { name: "nodejs-current", provides: ["nodejs-lts=24.1.0-r0", "cmd:node=24.1.0-r0"] },
];
const COMMUNITY = [{ name: "go" }, { name: "py3-pip", provides: ["py3-pip-pyc=25.0-r0"] }];

/** Alpine のミラーの代わり（main と community の索引） */
function fakeMirror(overrides: { main?: Buffer | number; community?: Buffer | number } = {}): {
  fetchImpl: (url: string) => Promise<Response>;
  calls: string[];
} {
  const calls: string[] = [];
  const [mainUrl, communityUrl] = alpineIndexUrls("x86_64");
  const fetchImpl = async (url: string) => {
    calls.push(url);
    const body =
      url === mainUrl
        ? (overrides.main ?? apkIndexTarGz(MAIN))
        : url === communityUrl
          ? (overrides.community ?? apkIndexTarGz(COMMUNITY))
          : 404;
    return typeof body === "number"
      ? new Response("not found", { status: body })
      : new Response(new Uint8Array(body));
  };
  return { fetchImpl, calls };
}

describe("D-383：部署の packages を Alpine の索引で確かめる", () => {
  it("Gondolin の既定の Alpine の版の main・community の索引（APKINDEX.tar.gz）を見る", () => {
    const urls = alpineIndexUrls("x86_64");
    expect(urls).toHaveLength(2);
    expect(urls[0]).toMatch(
      /^https:\/\/dl-cdn\.alpinelinux\.org\/alpine\/v\d+\.\d+\/main\/x86_64\/APKINDEX\.tar\.gz$/,
    );
    expect(urls[1]).toMatch(/\/community\/x86_64\/APKINDEX\.tar\.gz$/);
    expect(alpineIndexUrls("aarch64")[0]).toMatch(/\/main\/aarch64\/APKINDEX\.tar\.gz$/);
  });

  it("main・community のどちらかにある名前と、provides の名前は、あるものとする", async () => {
    const { fetchImpl, calls } = fakeMirror();
    expect(
      await missingAlpinePackages({
        arch: "x86_64",
        packages: ["git", "go", "jq", "nodejs-lts", "py3-pip"],
        fetch: fetchImpl,
      }),
    ).toEqual([]);
    expect(calls).toEqual(alpineIndexUrls("x86_64"));
  });

  it("拒否：どちらにもない名前を返す（重なりは1つ、並べ替える）", async () => {
    const { fetchImpl } = fakeMirror();
    expect(
      await missingAlpinePackages({
        arch: "x86_64",
        packages: ["nope", "jq", "imagemagik", "nope"],
        fetch: fetchImpl,
      }),
    ).toEqual(["imagemagik", "nope"]);
  });

  it("拒否：provides の cmd: の名前（node）や、版の付いた名前の一部ではあるものとしない", async () => {
    const { fetchImpl } = fakeMirror();
    expect(
      await missingAlpinePackages({
        arch: "x86_64",
        packages: ["node", "1.7.1-r0", "nodejs"],
        fetch: fetchImpl,
      }),
    ).toEqual(["1.7.1-r0", "node", "nodejs"]);
  });

  it("確かめる名前がなければ、索引を取ってこない", async () => {
    const { fetchImpl, calls } = fakeMirror();
    expect(await missingAlpinePackages({ arch: "x86_64", packages: [], fetch: fetchImpl })).toEqual(
      [],
    );
    expect(calls).toEqual([]);
  });

  it("署名の gzip のない（1つだけの）索引も読める", async () => {
    const { fetchImpl } = fakeMirror({
      main: apkIndexTarGz(MAIN, { signature: false }),
      community: apkIndexTarGz(COMMUNITY, { signature: false }),
    });
    expect(
      await missingAlpinePackages({ arch: "x86_64", packages: ["jq", "go"], fetch: fetchImpl }),
    ).toEqual([]);
  });

  it("拒否：索引を取ってこられなければ失敗する（あるものとして通さない）", async () => {
    const { fetchImpl } = fakeMirror({ community: 503 });
    await expect(
      missingAlpinePackages({ arch: "x86_64", packages: ["jq"], fetch: fetchImpl }),
    ).rejects.toThrow(/HTTP 503/);
  });

  it.each([
    ["gzip でない", Buffer.from("<html>not found</html>")],
    ["APKINDEX のない tar", apkIndexTarGz(COMMUNITY, { name: "OTHER" })],
    ["tar でない gzip", gzipSync(Buffer.from("P:jq\n"))],
  ])("拒否：索引の形が違えば（%s）失敗する", async (_label, body) => {
    const { fetchImpl } = fakeMirror({ community: body });
    await expect(
      missingAlpinePackages({ arch: "x86_64", packages: ["jq"], fetch: fetchImpl }),
    ).rejects.toThrow(/索引/);
  });

  it("拒否：展くと大きすぎる索引は読まない", async () => {
    expect(ALPINE_INDEX_MAX_BYTES).toBe(64 * 1024 * 1024);
    const { fetchImpl } = fakeMirror();
    await expect(
      missingAlpinePackages({
        arch: "x86_64",
        packages: ["jq"],
        fetch: fetchImpl,
        maxIndexBytes: 1024,
      }),
    ).rejects.toThrow(/展けません|大きすぎ/);
  });

  it("ない名前のエラーは、ない名前と Alpine の版を持ち、文にも書く", () => {
    const e = new AlpinePackagesMissing(["nope", "imagemagik"], "v3.23");
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe("AlpinePackagesMissing");
    expect(e.missing).toEqual(["nope", "imagemagik"]);
    expect(e.branch).toBe("v3.23");
    expect(e.message).toContain("v3.23");
    expect(e.message).toContain("nope、imagemagik");
  });
});

describe("D-383 の3：索引の取り方の守り（大きさ・時間・https）", () => {
  it("圧縮されたままで 16 MiB を超える索引は、読み切らずに断る（Content-Length でも、読んだ大きさでも）", async () => {
    expect(ALPINE_INDEX_MAX_COMPRESSED_BYTES).toBe(16 * 1024 * 1024);
    const { fetchImpl } = fakeMirror();
    await expect(
      missingAlpinePackages({
        arch: "x86_64",
        packages: ["jq"],
        fetch: fetchImpl,
        maxCompressedBytes: 64,
      }),
    ).rejects.toThrow(/大きすぎ/);
    const declared = async () =>
      new Response(new Uint8Array(apkIndexTarGz(MAIN)), {
        headers: { "content-length": String(ALPINE_INDEX_MAX_COMPRESSED_BYTES + 1) },
      });
    await expect(
      missingAlpinePackages({ arch: "x86_64", packages: ["jq"], fetch: declared }),
    ).rejects.toThrow(/大きすぎ/);
  });

  it("拒否：https でないところ（リダイレクトの先）から受け取った索引は使わない", async () => {
    const redirected = async () => {
      const res = new Response(new Uint8Array(apkIndexTarGz(MAIN)));
      Object.defineProperty(res, "url", { value: "http://mirror.example/alpine/APKINDEX.tar.gz" });
      return res;
    };
    await expect(
      missingAlpinePackages({ arch: "x86_64", packages: ["jq"], fetch: redirected }),
    ).rejects.toThrow(/https でない/);
  });

  it("拒否：決まった時間（2分）たっても返らなければ、止めて失敗する", async () => {
    expect(ALPINE_INDEX_TIMEOUT_MS).toBe(2 * 60_000);
    const signals: AbortSignal[] = [];
    const hang = (_url: string, init?: { readonly signal?: AbortSignal }) =>
      new Promise<Response>((_, reject) => {
        if (init?.signal) signals.push(init.signal);
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    await expect(
      missingAlpinePackages({ arch: "x86_64", packages: ["jq"], fetch: hang, timeoutMs: 20 }),
    ).rejects.toThrow(/たっても/);
    expect(signals).toHaveLength(1);
  });

  it("止める合図が来たら、索引を取るのをやめる（次の索引も取らない）", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const hang = (url: string, init?: { readonly signal?: AbortSignal }) =>
      new Promise<Response>((_, reject) => {
        calls.push(url);
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        controller.abort();
      });
    await expect(
      loadAlpinePackageIndex({ arch: "x86_64", fetch: hang, signal: controller.signal }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

describe("D-383 の2：索引を1回取って、いくつもの部署の packages を確かめる", () => {
  it("loadAlpinePackageIndex は main・community を1回ずつ取り、missingFromIndex は取らずに確かめる", async () => {
    const { fetchImpl, calls } = fakeMirror();
    const index = await loadAlpinePackageIndex({ arch: "x86_64", fetch: fetchImpl });
    expect(index.arch).toBe("x86_64");
    expect(index.branch).toBe(alpineSource().branch);
    expect(missingFromIndex(index, ["jq", "nope", "jq"])).toEqual(["nope"]);
    expect(missingFromIndex(index, ["go", "nodejs-lts"])).toEqual([]);
    expect(missingFromIndex(index, [])).toEqual([]);
    expect(calls).toEqual(alpineIndexUrls("x86_64"));
  });
});
