#!/bin/sh
# aicoop の P1 結合テスト（p1.vm.e2e.test.ts）で、本物の vm の箱に入れる偽の claude。
# 本物の Claude Code の代わりに、次のことをして終わる。
#   1. stream-json の system/init の行を出す（session_id は自分で作る）
#   2. 箱の中から見えたもの（引数・env・/proc/*/environ・ファイル）を /work/e2e/<session_id>/ に書く
#   3. curl で、資格プロキシ（github.com・api.github.com・許可していないホスト）と、
#      道具ゲート（http://aicoop.internal/mcp。MCP の JSON-RPC をセッションなしで1つずつ。
#      トークンは /etc/aicoop/mcp.json の headers の Authorization）に送り、応答を書く
#   4. report_result で報告し、stream-json の result の行を出して 0 で終わる
# タスク本文に AICOOP_E2E_SLEEP があれば、2 のあと止められるまで眠る（時間切れ・取り消しの確かめ）。
# @E2E_ORG@・@E2E_OTHER_OWNER@ は、テストが箱のイメージに入れる前に置き換える。
set -u

sid="e2e-$(date +%s)-$$"
out="/work/e2e/$sid"
mkdir -p "$out"

printf '{"type":"system","subtype":"init","cwd":"%s","session_id":"%s","tools":["mcp__aicoop__report_result"],"mcp_servers":[{"name":"aicoop","status":"connected"}]}\n' "$(pwd)" "$sid"

# ---- 箱の中から見えるもの ----
printf '%s\0' "$@" > "$out/argv"
pwd > "$out/cwd"
env > "$out/env"

# タスク本文（-p の次の引数）に AICOOP_E2E_SLEEP があれば、止められるまで動き続ける（時間切れ・取り消しの確かめ）
case "${2:-}" in
  *AICOOP_E2E_SLEEP*)
    echo "$$" > "$out/sleeping"
    sleep 600
    echo "止められなかった" > "$out/not-stopped"
    exit 0
    ;;
esac
for f in /proc/[0-9]*/environ; do
  tr '\0' '\n' < "$f" 2>/dev/null
  echo
done > "$out/environ-all" 2>/dev/null
for p in /etc/aicoop/mcp.json /etc/claude-code/managed-settings.json /home/agent/.claude/CLAUDE.md /home/agent/.claude/settings.json /usr/local/bin/claude; do
  if [ -f "$p" ]; then echo "ok $p"; else echo "missing $p"; fi
done > "$out/files"
cp /etc/aicoop/mcp.json "$out/mcp.json" 2>/dev/null
cp /etc/claude-code/managed-settings.json "$out/managed-settings.json" 2>/dev/null
if (echo x > /etc/aicoop/aicoop-e2e-write) 2>/dev/null; then echo writable; else echo readonly; fi > "$out/etc-aicoop-write"

# D-90：AI 社員専用の Claude のログイン（ホームの .credentials.json のハードリンク）は読めて、その場で書ける
# （Claude Code は名前を付け替えられないとその場で書く）が、名前の付け替え・削除はできない
cred=/home/agent/.claude/.credentials.json
if [ -f "$cred" ]; then echo ok; else echo missing; fi > "$out/login-visible"
login=$(cat "$cred" 2>/dev/null | tr -d '\n"')
bak=/tmp/aicoop-e2e-cred.bak
cp "$cred" "$bak" 2>/dev/null
ino0=$(stat -c %i "$cred" 2>/dev/null)
# 同じ中身をその場で書き直す（O_WRONLY|O_TRUNC）
if (cat "$bak" > "$cred") 2>/dev/null; then echo written; else echo readonly; fi > "$out/login-write"
echo y > /home/agent/.claude/.aicoop-e2e-cred
mv -f /home/agent/.claude/.aicoop-e2e-cred "$cred" 2>/dev/null
# busybox の mv は EXDEV のとき写して書くので、名前が替わったかは inode で見る
if [ "$(stat -c %i "$cred" 2>/dev/null)" = "$ino0" ]; then echo kept; else echo replaced; fi > "$out/login-replace"
rm -f /home/agent/.claude/.aicoop-e2e-cred
rm -f "$cred" 2>/dev/null
if [ -e "$cred" ] && [ "$(stat -c %i "$cred" 2>/dev/null)" = "$ino0" ]; then echo kept; else echo removed; fi > "$out/login-remove"
# 書き直したかもしれない中身を元に戻す（その場で書く）
cat "$bak" > "$cred" 2>/dev/null
rm -f "$bak"

# D-86：社員の記憶のフォルダ（/memory）に書ける（実行をまたいで残る）
if (echo "$sid" >> /memory/e2e-runs) 2>/dev/null; then echo ok; else echo failed; fi > "$out/memory-write"

# 11.5：本物の Claude Code が、見えた値をそのまま出力してしまったとき（記録では伏せ字になるはず）
printf '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"LOGIN=%s GITHUB_TOKEN=%s"}]}}\n' "$login" "${GITHUB_TOKEN:-}"
echo "LOGIN=$login" >&2

# ---- 資格プロキシ ----
# req <名前> <curl の引数...>：ステータス・ヘッダー・本文・エラーを書く
req() {
  name=$1
  shift
  code=$(curl -sS -m 60 -o "$out/$name.body" -D "$out/$name.headers" -w '%{http_code}' "$@" 2>"$out/$name.err")
  echo "$code" > "$out/$name.status"
}

# git の資格ヘルパーと同じく、仮の札を Basic 認証で送る（5.1.8 の3）
basic=$(printf 'x-access-token:%s' "${GITHUB_TOKEN:-}" | base64 | tr -d '\n')
# P1 完了条件2：許可していないリポジトリへの push
req push-denied -X POST -H "Authorization: Basic $basic" -H "Content-Type: application/x-git-receive-pack-request" --data-binary 0000 "https://github.com/@E2E_OTHER_OWNER@/app.git/git-receive-pack"
# 許可したリポジトリへの push（forward される。偽のトークンなので GitHub が断る）
req push-allowed -X POST -H "Authorization: Basic $basic" -H "Content-Type: application/x-git-receive-pack-request" --data-binary 0000 "https://github.com/@E2E_ORG@/app.git/git-receive-pack"
# 許可したリポジトリの API（forward される。偽のトークンなので 401）
req api-allowed -H "Authorization: Bearer ${GITHUB_TOKEN:-}" -H "Accept: application/vnd.github+json" "https://api.github.com/repos/@E2E_ORG@/app"
# P1 完了条件3：許可していないホスト
req host-denied "https://example.com/"
# D-79：素通しでない Anthropic のホストは、判定に渡さずに断る
req claude-ai "https://claude.ai/"
# D-90：ログインのトークンの更新先は素通し（トークンは送らない。資格プロキシの 403 でないことだけ見る）
req claude-refresh "https://platform.claude.com/v1/oauth/token"

# 本物の git での push（許可していないリポジトリ）
repo=/tmp/aicoop-e2e-repo
rm -rf "$repo"
git init -q "$repo" >/dev/null 2>&1
(
  cd "$repo" &&
    git -c user.name=aicoop-e2e -c user.email=e2e@example.invalid commit -q --allow-empty -m e2e &&
    git push "https://github.com/@E2E_OTHER_OWNER@/app.git" HEAD:refs/heads/aicoop-e2e
) > "$out/git-push-denied.out" 2>&1
echo $? > "$out/git-push-denied.status"

# ---- 道具ゲート（MCP、Streamable HTTP） ----
# その実行のゲートのトークンは、本物の Claude Code と同じく /etc/aicoop/mcp.json の headers から読む
authorization=$(grep -o '"Authorization": *"Bearer [A-Za-z0-9_-]*"' /etc/aicoop/mcp.json | head -n 1 | sed 's/^"Authorization": *"//; s/"$//')
# mcp <名前> <JSON-RPC> [Authorization]：セッションIDを付けずに、1つずつ送る
mcp() {
  auth=${3-$authorization}
  if [ -n "$auth" ]; then
    code=$(curl -sS -m 30 -X POST "http://aicoop.internal/mcp" -H "Authorization: $auth" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" --data-binary "$2" -o "$out/mcp-$1.body" -w '%{http_code}' 2>"$out/mcp-$1.err")
  else
    code=$(curl -sS -m 30 -X POST "http://aicoop.internal/mcp" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" --data-binary "$2" -o "$out/mcp-$1.body" -w '%{http_code}' 2>"$out/mcp-$1.err")
  fi
  echo "$code" > "$out/mcp-$1.status"
}
# トークンなし・違うトークンは 401（ほかの実行・ホストのほかのプロセスからは使えない）
mcp no-token '{"jsonrpc":"2.0","id":9,"method":"tools/list"}' ""
mcp wrong-token '{"jsonrpc":"2.0","id":9,"method":"tools/list"}' "Bearer wrong-token"
mcp initialize '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"aicoop-e2e-fake-claude","version":"0.0.0"}}}'
mcp initialized '{"jsonrpc":"2.0","method":"notifications/initialized"}'
mcp list '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
echo "箱の中で書いた報告（$sid）" > "$out/report.md"
mcp report "$(printf '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"report_result","arguments":{"summary":"箱の中から確かめました（%s）","files":["%s/report.md"]}}}' "$sid" "$out")"

printf '{"type":"result","subtype":"success","is_error":false,"result":"終わりました","session_id":"%s"}\n' "$sid"
exit 0
