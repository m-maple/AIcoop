import { X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createBoxCa } from "./ca.ts";

describe("D-54：srt の箱ごとの使い捨ての CA", () => {
  const ca = createBoxCa(new Date("2026-11-29T00:00:00Z"));
  const caCert = new X509Certificate(ca.certPem);

  it("CA は下に CA を作れず（pathLen 0）、有効期限は1日（始まりは1時間前）", () => {
    expect(caCert.ca).toBe(true);
    expect(new Date(caCert.validFrom).toISOString()).toBe("2026-11-28T23:00:00.000Z");
    expect(new Date(caCert.validTo).toISOString()).toBe("2026-11-30T00:00:00.000Z");
    expect(caCert.toLegacyObject().ext_key_usage).toBeUndefined();
  });

  it("ホスト名の証明書は CA が署名し、そのホスト名だけに効く", () => {
    const leaf = new X509Certificate(ca.leafFor("api.github.com").cert);
    expect(leaf.ca).toBe(false);
    expect(leaf.checkIssued(caCert)).toBe(true);
    expect(leaf.verify(caCert.publicKey)).toBe(true);
    expect(leaf.checkHost("api.github.com")).toBe("api.github.com");
    expect(leaf.checkHost("evil.example.com")).toBeUndefined();
    expect(leaf.subjectAltName).toBe("DNS:api.github.com");
  });

  it("IP アドレスの証明書も作れる", () => {
    const leaf = new X509Certificate(ca.leafFor("192.0.2.1").cert);
    expect(leaf.checkIP("192.0.2.1")).toBe("192.0.2.1");
  });

  it("同じホストには同じ証明書を返す。箱ごとに CA は違う", () => {
    expect(ca.leafFor("github.com")).toBe(ca.leafFor("github.com"));
    expect(createBoxCa().certPem).not.toBe(ca.certPem);
  });

  it("拒否：ワイルドカード・大文字・空白などのホスト名では作らない", () => {
    for (const host of ["*.github.com", "GitHub.com", "a b", "", "x/y"]) {
      expect(() => ca.leafFor(host), host).toThrow(/ホスト名/);
    }
  });

  it("CA の証明書に秘密鍵は入らない", () => {
    expect(ca.certPem).not.toContain("PRIVATE KEY");
  });
});
