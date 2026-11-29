import { describe, expect, it } from "vitest";
import { visibleText } from "./terminal-text.ts";

const ESC = "\x1b";

describe("5.14 の3の4：端末の画面の記録を、見える文字にする", () => {
  it("色・リンク（OSC 8）の符号を除き、列への移動は空白1つにする（語がつながらない）", () => {
    const raw = `${ESC}[1mPaste${ESC}[22m${ESC}[7Gcode${ESC}]8;;https://example.com${ESC}\\ here${ESC}]8;;${ESC}\\\r\n`;
    expect(visibleText(raw)).toBe("Paste code here\n");
  });

  it("カーソルを右へ動かす符号は、その数だけ空白にする", () => {
    expect(visibleText(`a${ESC}[3Cb`)).toBe("a   b");
  });

  it("復帰（CR）は改行にする", () => {
    expect(visibleText("a\rb")).toBe("a\nb");
  });
});
