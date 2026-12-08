import { X509Certificate } from "node:crypto";
import forge from "node-forge";
import { describe, expect, it } from "vitest";
import { createBoxCa, serialFromBytes } from "./ca.ts";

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

describe("D-54：CA・証明書の通し番号（DER の整数の形）", () => {
  /** その通し番号で自己署名の証明書を作り、Node.js（OpenSSL）で読む */
  function parsedWithSerial(serialHex: string): X509Certificate {
    const keys = forge.pki.rsa.generateKeyPair({ bits: 1024, e: 0x10001 });
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = serialHex;
    cert.validity.notBefore = new Date("2026-11-29T00:00:00Z");
    cert.validity.notAfter = new Date("2026-11-30T00:00:00Z");
    const name = [{ name: "commonName", value: "aicoop test" }];
    cert.setSubject(name);
    cert.setIssuer(name);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    return new X509Certificate(forge.pki.certificateToPem(cert));
  }

  it("拒否：乱数の先頭が 0x00 でも、余分な 0 の詰め物のない正の整数にする（OpenSSL が ILLEGAL_PADDING で読めなくならない）", () => {
    const hex = serialFromBytes(new Uint8Array(16));
    const first = Number.parseInt(hex.slice(0, 2), 16);
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(0x80);
    expect(() => parsedWithSerial(hex)).not.toThrow();
  });

  it("乱数の先頭が 0x80 以上でも、負の値にならない（先頭のバイトは 0x80 未満）", () => {
    const hex = serialFromBytes(new Uint8Array(16).fill(0xff));
    expect(Number.parseInt(hex.slice(0, 2), 16)).toBeLessThan(0x80);
    expect(() => parsedWithSerial(hex)).not.toThrow();
  });

  it("通し番号は16バイト（16進で32文字）で、先頭のバイトのほかは乱数のまま", () => {
    const bytes = Uint8Array.from({ length: 16 }, (_, i) => i * 7);
    const hex = serialFromBytes(bytes);
    expect(hex).toHaveLength(32);
    expect(hex.slice(2)).toBe(Buffer.from(bytes.subarray(1)).toString("hex"));
  });
});
