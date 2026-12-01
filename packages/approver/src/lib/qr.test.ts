import { describe, expect, test } from "vitest";
import { QUIET_ZONE, qrMatrix } from "./qr.ts";

describe("5.16 の6の1・D-146：QR コードは承認アプリの中で作る", () => {
  test("模様の大きさは QR コードの規格どおり（21 + 4 の倍数）で、周りに4升の余白がある", () => {
    const m = qrMatrix(
      "https://relay.example.test/app/#/pair?relay=1&c=c_01&k=AAAA&code=ABCDE-FGHJK",
    );
    expect((m.size - 21) % 4).toBe(0);
    expect(m.box).toBe(m.size + QUIET_ZONE * 2);
    // 左上の位置合わせの模様（7升の黒い横線）が、余白の分ずれて描かれる
    expect(m.path.startsWith(`M${QUIET_ZONE} ${QUIET_ZONE}h7v1h-7z`)).toBe(true);
  });

  test("同じ文字列なら同じ模様、違えば違う模様", () => {
    expect(qrMatrix("a").path).toBe(qrMatrix("a").path);
    expect(qrMatrix("https://x.test/1").path).not.toBe(qrMatrix("https://x.test/2").path);
  });

  test("path には数字と M・h・v・z のほかの文字が入らない（URL の中身を SVG に書かない）", () => {
    const m = qrMatrix('"><script>alert(1)</script>');
    expect(m.path).toMatch(/^[Mhvz0-9 -]+$/);
  });
});
