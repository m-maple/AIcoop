/**
 * テスト用：`aicoop init` の雛形の開発部・営業部を `box: vm` にする（雛形では box を書かず srt。D-53）。
 * 開発部は、雛形のコメントの memory_mib・cpus・packages も外す（雛形のコメントに書いた手順そのもの）。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const VM_LINES = /^( {4})# ((?:box: vm|memory_mib: |cpus: |packages: ).*)$/gm;

export function useVm(home: string): void {
  const path = join(home, "groups.yaml");
  const text = readFileSync(path, "utf8");
  const next = text
    .replace(VM_LINES, "$1$2")
    .replace('    name: "営業部"\n', '    name: "営業部"\n    box: vm\n');
  if (next === text) throw new Error("groups.yaml に box: vm のコメントがありません");
  writeFileSync(path, next);
}
