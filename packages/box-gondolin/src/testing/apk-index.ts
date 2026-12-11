/**
 * テスト用：Alpine の索引（`APKINDEX.tar.gz`）の代わり（D-383）。
 *
 * 本物と同じく、署名の tar（終わりの空のブロックなし）と、`DESCRIPTION`・`APKINDEX` の入った tar を、
 * 別々の gzip にしてつなぐ
 */
import { gzipSync } from "node:zlib";

/** tar の1つの項目（512 バイトの見出しと、512 バイトにそろえた中身） */
function tarEntry(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write(`${(0).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
  header.write("        ", 148, 8, "ascii");
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0);
  content.copy(padded);
  return Buffer.concat([header, padded]);
}

export interface ApkPackage {
  readonly name: string;
  readonly version?: string;
  /** provides（`p:`）。`cmd:jq=1.7` のような形 */
  readonly provides?: readonly string[];
}

/** APKINDEX の中身（パッケージごとに空行で区切る） */
export function apkIndexText(packages: readonly ApkPackage[]): string {
  return packages
    .map((p) =>
      [
        "C:Q1abcdefghijklmnopqrstuvwxyz0123=",
        `P:${p.name}`,
        `V:${p.version ?? "1.0.0-r0"}`,
        "A:x86_64",
        "T:test package",
        ...(p.provides !== undefined && p.provides.length > 0 ? [`p:${p.provides.join(" ")}`] : []),
        "",
      ].join("\n"),
    )
    .join("\n");
}

/** `APKINDEX.tar.gz` の中身。`name` を変えると、APKINDEX のない索引になる */
export function apkIndexTarGz(
  packages: readonly ApkPackage[],
  options: { readonly name?: string; readonly signature?: boolean } = {},
): Buffer {
  const index = Buffer.concat([
    tarEntry("DESCRIPTION", Buffer.from("v3.23.0-0-g0000000000\n")),
    tarEntry(options.name ?? "APKINDEX", Buffer.from(apkIndexText(packages))),
    Buffer.alloc(1024, 0),
  ]);
  const parts =
    options.signature === false
      ? [gzipSync(index)]
      : [
          // 署名の tar は、つなげるために終わりの空のブロックを付けない（abuild-sign と同じ）
          gzipSync(
            tarEntry(".SIGN.RSA.alpine-devel@lists.alpinelinux.org.rsa.pub", Buffer.alloc(256, 7)),
          ),
          gzipSync(index),
        ];
  return Buffer.concat(parts);
}
