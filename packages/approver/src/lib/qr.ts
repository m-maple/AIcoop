/**
 * QR コードの模様を、承認アプリの中で作る（5.16 の6の1、D-146）。外のサービス・画像は使わない。
 * `qrcode` で模様（升の行列）を作り、SVG の1本の path にする（`components/QrCode.tsx` が描く）。
 */
import QRCode from "qrcode";

export interface QrMatrix {
  /** 1辺の升の数（周りの余白を含まない） */
  readonly size: number;
  /** 黒い升の SVG の path（1升を1単位。余白の分だけずらしてある） */
  readonly path: string;
  /** 余白を含めた1辺（viewBox） */
  readonly box: number;
}

/** 読み取りのための周りの余白（升の数。規格の4） */
export const QUIET_ZONE = 4;

/** 文字列を QR コードの模様にする。誤り訂正は CLI（`aicoop pair`）と同じ M */
export function qrMatrix(text: string): QrMatrix {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: "M" });
  const size = modules.size;
  const parts: string[] = [];
  for (let row = 0; row < size; row++) {
    let col = 0;
    while (col < size) {
      if (!modules.get(row, col)) {
        col++;
        continue;
      }
      // 横に続く黒い升を1つの長方形にまとめる
      const start = col;
      while (col < size && modules.get(row, col)) col++;
      const w = col - start;
      parts.push(`M${start + QUIET_ZONE} ${row + QUIET_ZONE}h${w}v1h-${w}z`);
    }
  }
  return { size, path: parts.join(""), box: size + QUIET_ZONE * 2 };
}
