#!/usr/bin/env node
// 偽の claude（ドライバーの単体テスト用）。受け取った引数と環境変数の一部を、stdout に1行の JSON で書く。
// 引数に `--sleep` があれば、止められるまで待つ。`--exit <n>` があれば、その終了コードで終わる。
const args = process.argv.slice(2);
const pick = (names) => Object.fromEntries(names.map((n) => [n, process.env[n] ?? null]));
process.stdout.write(
  `${JSON.stringify({
    type: "echo",
    args,
    cwd: process.cwd(),
    env: pick([
      "HOME",
      "NO_PROXY",
      "no_proxy",
      "HTTP_PROXY",
      "CLAUDE_CODE_TMPDIR",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "AICOOP_DAEMON_ONLY",
      "BOX_ENV",
      "EXEC_ONLY",
      "GITHUB_TOKEN",
      "NODE_EXTRA_CA_CERTS",
      "SSL_CERT_FILE",
      "CURL_CA_BUNDLE",
      "REQUESTS_CA_BUNDLE",
      "GIT_SSL_CAINFO",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_KEY_0",
      "GIT_CONFIG_VALUE_0",
    ]),
  })}\n`,
);
process.stderr.write("echo-claude: stderr\n");
if (args.includes("--sleep")) {
  setInterval(() => {}, 1000);
} else {
  const at = args.indexOf("--exit");
  process.exit(at >= 0 ? Number(args[at + 1]) : 0);
}
