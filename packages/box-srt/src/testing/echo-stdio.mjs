#!/usr/bin/env node
// 偽の手元の MCP サーバー（ドライバーの単体テスト用。D-216）。
// - 起動したら、引数・作業ディレクトリ・環境変数の一部を1行の JSON（type: "hello"）で標準出力に書く
// - 標準入力の1行ごとに、{"type":"echo","line":<その行>} を標準出力に書く
// - 標準エラーにも1行書く
import { createInterface } from "node:readline";

const pick = (name) => (Object.hasOwn(process.env, name) ? process.env[name] : null);
process.stdout.write(
  `${JSON.stringify({
    type: "hello",
    args: process.argv.slice(2),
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
