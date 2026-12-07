#!/usr/bin/env node
// 偽の srt（ドライバーの単体テスト用）。箱には閉じ込めない。
// - `--settings <path> -- <command...>` を受け取り、設定と引数を AICOOP_FAKE_SRT_RECORD のファイルに1行の JSON で足す
// - 本物の srt と同じく、箱の中の NO_PROXY に 127.0.0.1 を入れる（ドライバーが外すことを確かめるため）
// - 本物の srt と同じく、HTTP_PROXY を設定の httpProxyPort に向ける
// - コマンドの先頭の `/usr/bin/env -u A -u B NAME=VALUE ...` は、ここで同じことをする（Windows・macOS でも動くように）
// - 記録のファイルは、srt のプロセスの環境変数か、箱の中に渡す `AICOOP_FAKE_SRT_RECORD=...` で受け取る
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const at = args.indexOf("--settings");
const sep = args.indexOf("--");
if (at < 0 || sep < 0 || at > sep) {
  process.stderr.write("fake-srt: --settings と -- が要ります\n");
  process.exit(2);
}
const settingsPath = args[at + 1];
const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
let command = args.slice(sep + 1);

const env = {
  ...process.env,
  NO_PROXY: "localhost,127.0.0.1",
  no_proxy: "localhost,127.0.0.1",
  HTTP_PROXY: `http://localhost:${settings.network?.httpProxyPort ?? 3128}`,
};
const assigned = {};
if (command[0] === "/usr/bin/env") {
  let i = 1;
  while (command[i] === "-u") {
    delete env[command[i + 1]];
    i += 2;
  }
  for (; i < command.length; i += 1) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(command[i]);
    if (m === null) break;
    env[m[1]] = m[2];
    assigned[m[1]] = m[2];
  }
  command = command.slice(i);
}

const record = process.env.AICOOP_FAKE_SRT_RECORD ?? assigned.AICOOP_FAKE_SRT_RECORD;
if (record) {
  appendFileSync(
    record,
    `${JSON.stringify({ argv: args, settingsPath, settings, cwd: process.cwd(), env: process.env })}\n`,
  );
}

const child = spawn(command[0], command.slice(1), { stdio: "inherit", env });
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", (code, signal) => process.exit(code ?? (signal === null ? 1 : 143)));
child.on("error", () => process.exit(127));
