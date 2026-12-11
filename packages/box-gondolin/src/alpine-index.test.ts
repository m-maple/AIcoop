import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  ALPINE_INDEX_MAX_BYTES,
  AlpinePackagesMissing,
  alpineIndexUrls,
  missingAlpinePackages,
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
    ).rejects.toThrow(/索引/);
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
