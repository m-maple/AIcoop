import { describe, expect, it } from "vitest";
import { hasPublicSuffixBelow, isPublicSuffix, isWildcardDnsName } from "./public-suffix.ts";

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

  it("D-316 の3：ワイルドカード DNS の名前とその下を見つけ、似た名前は見つけない", () => {
    for (const name of [
      "nip.io",
      "1.2.3.4.nip.io",
      "sslip.io",
      "1-2-3-4.sslip.io",
      "xip.io",
      "traefik.me",
    ]) {
      expect(isWildcardDnsName(name), name).toBe(true);
    }
    for (const name of ["notnip.io", "nip.io.example.com", "sslip.com"]) {
      expect(isWildcardDnsName(name), name).toBe(false);
    }
  });
});
