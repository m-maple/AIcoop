#!/usr/bin/env node
/**
 * テスト用の偽の powershell.exe（D-58）。本物の PowerShell・Windows は使わない。
 *
 * - `-EncodedCommand` のスクリプト（UTF-16LE の base64）から、`$psi.FileName`・`$psi.Arguments`・
 *   `$psi.WorkingDirectory` に埋めた値（`D '<base64>'`）を取り出す
 * - Windows のパスの `C:\fake\` を、環境変数 `FAKE_PS_ROOT` のフォルダに読み替える。`node.exe` はこの node にする
 * - 1行目に `AICOOP_WINPID=<このプロセスの PID>` を出し（`FAKE_PS_PID_LINE` があればそれを出す）、
 *   取り出したコマンドを起こして、終了コードを返す
 * - `FAKE_PS_ENV_FILE` があれば、受け取った環境変数の名前を JSON で書く
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const i = args.indexOf("-EncodedCommand");
const script = Buffer.from(args[i + 1] ?? "", "base64").toString("utf16le");
const value = (name) => {
  const m = new RegExp(`\\$psi\\.${name} = D '([A-Za-z0-9+/=]*)'`).exec(script);
  return m === null ? "" : Buffer.from(m[1], "base64").toString("utf8");
};

const root = process.env.FAKE_PS_ROOT ?? "";
const toLocal = (p) => (p.startsWith("C:\\fake\\") ? join(root, ...p.slice(8).split("\\")) : p);

/** Windows のコマンドラインを分ける（C ランタイムの規則） */
function splitCommandLine(line) {
  const out = [];
  let cur = "";
  let quoted = false;
  let any = false;
  for (let k = 0; k < line.length; k++) {
    const ch = line[k];
    if (ch === "\\") {
      let n = 0;
      while (line[k] === "\\") {
        n += 1;
        k += 1;
      }
      if (line[k] === '"') {
        cur += "\\".repeat(Math.floor(n / 2));
        if (n % 2 === 1) cur += '"';
        else quoted = !quoted;
        any = true;
      } else {
        cur += "\\".repeat(n);
        k -= 1;
      }
      any = true;
    } else if (ch === '"') {
      quoted = !quoted;
      any = true;
    } else if ((ch === " " || ch === "\t") && !quoted) {
      if (any) out.push(cur);
      cur = "";
      any = false;
    } else {
      cur += ch;
      any = true;
    }
  }
  if (any) out.push(cur);
  return out;
}

if (process.env.FAKE_PS_ENV_FILE) {
  writeFileSync(process.env.FAKE_PS_ENV_FILE, JSON.stringify(Object.keys(process.env)));
}
process.stdout.write(`${process.env.FAKE_PS_PID_LINE ?? `AICOOP_WINPID=${process.pid}`}\r\n`);

const file = value("FileName");
const command = /\\node\.exe$/i.test(file) ? process.execPath : toLocal(file);
const child = spawn(command, splitCommandLine(value("Arguments")), {
  cwd: toLocal(value("WorkingDirectory")),
  stdio: ["ignore", "inherit", "inherit"],
});
const stop = () => {
  child.kill("SIGKILL");
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
child.on("exit", (code) => process.exit(code ?? 1));
