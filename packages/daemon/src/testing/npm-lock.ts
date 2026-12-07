/**
 * 偽の npm 用：本物の npm が入れたあとに置く隠しロックファイル（`node_modules/.package-lock.json`）を書く。
 * どの依存もレジストリから取ったもの（D-216 の2 の確かめに通る形）
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeRegistryLock(prefix: string, names: readonly string[]): void {
  const packages: Record<string, unknown> = {};
  for (const name of names) {
    const base = name.split("/").pop() ?? name;
    packages[`node_modules/${name}`] = {
      version: "1.0.0",
      resolved: `https://registry.npmjs.org/${name}/-/${base}-1.0.0.tgz`,
      integrity: "sha512-AAAA",
    };
  }
  mkdirSync(join(prefix, "node_modules"), { recursive: true });
  writeFileSync(
    join(prefix, "node_modules", ".package-lock.json"),
    JSON.stringify({ name: "x", lockfileVersion: 3, requires: true, packages }),
  );
}
