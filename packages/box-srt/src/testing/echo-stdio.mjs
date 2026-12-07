#!/usr/bin/env node
// 偽の手元の MCP サーバー（ドライバーの単体テスト用。D-216）。
// - 起動したら、引数・作業ディレクトリ・環境変数の一部を1行の JSON（type: "hello"）で標準出力に書く
// - 標準入力の1行ごとに、{"type":"echo","line":<その行>} を標準出力に書く
// - 標準エラーにも1行書く
// - `--flood`：改行を出さずに、標準出力へ書き続ける（64 MiB まで）
// - `--many`：1 KiB の行を、標準出力へ書き続ける（64 MiB まで）
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const LIMIT = 64 * 1024 * 1024;

/** 書けるだけ書き、詰まったら待つ（64 MiB まで書いたら終わる） */
function pump(chunk) {
  let written = 0;
  const step = () => {
    while (written < LIMIT) {
      written += chunk.length;
      if (!process.stdout.write(chunk)) {
        process.stdout.once("drain", step);
        return;
      }
    }
    process.exit(0);
  };
  step();
}

if (args.includes("--flood")) {
  pump("a".repeat(1024 * 1024));
} else if (args.includes("--many")) {
  pump(`${"x".repeat(1023)}\n`.repeat(64));
} else {
  const pick = (name) => (Object.hasOwn(process.env, name) ? process.env[name] : null);
  process.stdout.write(
    `${JSON.stringify({
      type: "hello",
      args,
      cwd: process.cwd(),
      env: {
        HOME: pick("HOME"),
        NO_PROXY: pick("NO_PROXY"),
        SERVER_TOKEN: pick("SERVER_TOKEN"),
        LOG_LEVEL: pick("LOG_LEVEL"),
        NODE_EXTRA_CA_CERTS: pick("NODE_EXTRA_CA_CERTS"),
      },
    })}\n`,
  );
  process.stderr.write("echo-stdio: started\n");
  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  rl.on("line", (line) => {
    process.stdout.write(`${JSON.stringify({ type: "echo", line })}\n`);
  });
  rl.on("close", () => process.exit(0));
}
