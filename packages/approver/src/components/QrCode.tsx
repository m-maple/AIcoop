/**
 * QR コード（5.16 の6の1、D-146）。模様は `lib/qr.ts` が作り、ここでは SVG で描くだけ。
 * 画面の色（暗い表示）にかかわらず読み取れるよう、白地に黒で描く。
 */
import { useMemo } from "react";
import { qrMatrix } from "../lib/qr.ts";

export function QrCode({ text, label }: { readonly text: string; readonly label: string }) {
  const m = useMemo(() => qrMatrix(text), [text]);
  return (
    <svg
      className="qr-code"
      role="img"
      aria-label={label}
      viewBox={`0 0 ${m.box} ${m.box}`}
      shapeRendering="crispEdges"
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect width={m.box} height={m.box} fill="#fff" />
      <path d={m.path} fill="#000" />
    </svg>
  );
}
