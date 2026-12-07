import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BrowserUpstream,
  startBrowserUpstream,
  TEST_UPSTREAM_CA,
} from "../testing/browser-upstream.ts";
import { PUBLIC_TEST_ADDRESS } from "../testing/lookup.ts";
import { checkDestination, pinnedDispatcher } from "./address.ts";

describe("D-226 の8：宛先のアドレスの確かめ（checkDestination）", () => {
  const to = (addresses: readonly string[]) => async () => addresses;

  it("外の公開アドレスだけなら通り、最初のアドレスを返す", async () => {
    expect(await checkDestination("forms.example.com", to([PUBLIC_TEST_ADDRESS]))).toEqual({
      ok: true,
      address: PUBLIC_TEST_ADDRESS,
    });
  });

  it("拒否側：内向き（プライベート・メタデータ・ループバック・IPv6 のユニークローカル）が1つでもあれば blocked_address", async () => {
    for (const addresses of [
      ["10.0.0.1"],
      ["169.254.169.254"],
      ["127.0.0.1"],
      ["fd12::1"],
      [PUBLIC_TEST_ADDRESS, "192.168.1.1"],
    ]) {
      expect(await checkDestination("intra.corp.example", to(addresses))).toEqual({
        ok: false,
        reason: "blocked_address",
      });
    }
  });

  it("拒否側：IP アドレスの宛先は引かずにそのまま確かめる（[::1] の括弧も外す）", async () => {
    const never = async () => {
      throw new Error("引いてはならない");
    };
    expect(await checkDestination("169.254.169.254", never)).toMatchObject({
      reason: "blocked_address",
    });
    expect(await checkDestination("[::1]", never)).toMatchObject({ reason: "blocked_address" });
    expect(await checkDestination(PUBLIC_TEST_ADDRESS, never)).toMatchObject({ ok: true });
  });

  it("拒否側：引けない・1つも返らなければ lookup_failed", async () => {
    const failing = async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    };
    expect(await checkDestination("gone.example", failing)).toEqual({
      ok: false,
      reason: "lookup_failed",
    });
    expect(await checkDestination("empty.example", to([]))).toEqual({
      ok: false,
      reason: "lookup_failed",
    });
  });
});

describe("D-226 の8：確かめたアドレスにつなぐ（pinnedDispatcher）", () => {
  let server: Server | null = null;
  let upstream: BrowserUpstream | null = null;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
    await upstream?.close();
    upstream = null;
  });

  it("名前を引かずに確かめたアドレスへつなぎ、Host は URL の名前のまま（引けない名前でも届く）", async () => {
    const hosts: string[] = [];
    server = createServer((req, res) => {
      hosts.push(req.headers.host ?? "");
      res.end("ok");
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const url = `http://rebind.aicoop.test:${port}/x`;

    const dispatcher = pinnedDispatcher("127.0.0.1");
    try {
      const res = await fetch(url, { dispatcher } as RequestInit);
      expect(await res.text()).toBe("ok");
    } finally {
      await dispatcher.close();
    }
    expect(hosts).toEqual([`rebind.aicoop.test:${port}`]);
    // 確かめ：dispatcher がなければ、この名前は引けずに届かない
    await expect(fetch(url)).rejects.toThrow();
  });

  it("https では、SNI と証明書の確かめも URL の名前で行う（テストの CA で *.aicoop.test を確かめる）", async () => {
    upstream = await startBrowserUpstream();
    const dispatcher = pinnedDispatcher("127.0.0.1", { ca: TEST_UPSTREAM_CA });
    try {
      const res = await fetch(upstream.origin("page.aicoop.test"), { dispatcher } as RequestInit);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("テストのページ");
    } finally {
      await dispatcher.close();
    }
    expect(upstream.seen.map((s) => s.host)).toEqual(["page.aicoop.test"]);
  });

  it("拒否側：IP アドレスでないものは渡せない", () => {
    expect(() => pinnedDispatcher("example.com")).toThrow(TypeError);
  });
});
