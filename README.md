# AIcoop

自分のPCの中に「AIの会社」を作り、部署に分かれたAI社員に、営業・開発・マーケティング・デザインの仕事をさせるOSSです。

- AI社員には本物の資格（トークンやパスワード）を一切渡しません。箱（既定はコンテナのような `srt`、強く閉じ込めたい部署は microVM の `vm`）に閉じ込め、外への通信はすべて資格プロキシがルールで判定します。
- メール送信や main へのマージのような外に出る大事な操作は、オーナーが承認してから実行されます（スマホはパスキーで署名。この PC のブラウザは、既定ではパスキーなしで確かめの窓から）。
- 公式の Claude Code を、そのままオーナー本人のサブスクの枠で動かします。

> **状態：P1〜P4（設計書 14章）をコードとテストのうえで作り終えたところです。**
> AI社員は箱（既定の `srt` か、`box: vm` と書いた部署の microVM）の中で公式の Claude Code として動き、外への通信は資格プロキシのルールで判定されます。
> 重い操作は保留され、部長AIのレビューのあと、オーナーが承認アプリ（PC かスマホ）で承認したときだけ1回送られます。
> 中継とスマホからの承認・プッシュ通知・GitHub のトリガー・上流MCP（P3）、部署間の依頼・CEO・ホストの道具（ComfyUI）・`srt` の箱（P4）もできています。
> まだ確かめていないもの：Cloudflare への中継の公開、実際のスマホでのパスキーとプッシュ通知、本物の GitHub の Webhook、本物の ComfyUI、本物の Claude のログインで仕事をさせること（設計書 16章、`docs/development.md`）。P5（仕上げ）はこれからです。

## 設計書

全体の設計は [docs/design.md](docs/design.md) にあります。本書に書いたことはすべて「決定」として扱い、変えるときは第18章「決定の記録」に追記してから本文を直します。

## 使い方（P1）

必要なもの：Node.js 24 LTS、pnpm 11、Linux か macOS、この PC に入れた Claude Code（`claude`）。
既定の箱（`srt`）には、Linux では bubblewrap・socat・ripgrep（Debian・Ubuntu なら `sudo apt install bubblewrap socat ripgrep`）、macOS では ripgrep が要ります。
`box: vm` と書いた部署（microVM）を動かすときだけ、QEMU と、Linux では KVM・イメージを作る道具（`mke2fs`・`cpio`・`lz4`。`sudo apt install qemu-system-x86 e2fsprogs cpio lz4`）が要ります。足りないものは `aicoop check` が教えます。
Claude Code は、制御サーバーと同じ場所に入れます（`curl -fsSL https://claude.ai/install.sh | bash`。`~/.local/bin/claude` に入ります）。Claude へのログインは、あなた自身がこの公式の Claude Code で行います（`claude auth login`、または `claude` を起動して `/login`）。ログインは Claude Code が `~/.claude` に保存し、AIcoop はトークンを受け取りません。AI 社員は、仕事のたびに、そのログインを読めるだけの形で使います（設計書 5.4.1、D-77・D-78）。macOS では、Claude Code がログインをキーチェーンに置くので、まだ AI 社員を動かせません。

Windows では、WSL2 の中で動かします（設計書 4.3。Windows 11 の WSL2 で箱が動くことを確かめました。16章 V-3）。

1. 管理者のターミナルで `wsl --install` を実行し、再起動して、Ubuntu のユーザー名とパスワードを決める
2. Ubuntu の中で、上の apt のパッケージと Node.js 24・pnpm 11・Claude Code を入れる。`vm` の部署を使うなら、`sudo usermod -aG kvm $USER` のあと、Windows 側で `wsl --shutdown` して開き直す
   - **Claude Code も Ubuntu の中に入れる**（`curl -fsSL https://claude.ai/install.sh | bash`）。Windows に入っている `claude` は、WSL の中の制御サーバーからは使えません（準備の画面で「claude コマンドが見つかりません」と出ます）
   - `apt` が `archive.ubuntu.com` で止まるときは、Canonical のサーバーに届いていないことがあります。国内のミラー（`ftp.udx.icscoe.jp`・`ftp.riken.jp` など）に切り替えると入れられます
3. リポジトリは Ubuntu の中（`~/AIcoop` など）に clone する。`/mnt/c/...`（Windows の C ドライブ）は読み書きが遅い。設定の置き場所（`AICOOP_HOME`）も `/mnt/c` に置かない（既定では `chmod 600` が効かず、`secrets.json` の確かめ（E-008）で止まる）
4. （ランチャーを使うなら）`aicoop` コマンドを Ubuntu の `/usr/local/bin` に置き、Windows 側で `scripts/windows/install.ps1` を実行する（下の「Windows のランチャー」）

#### Windows に入れた ComfyUI を使う（任意）

ComfyUI は、Ubuntu の中に入れても、Windows にじかに入れても（portable 版・Desktop 版など）使えます（設計書 5.12 の10、D-57〜D-59）。Windows に入れたものを使うときは：

1. WSL の網の設定を mirrored にする。Windows の `%USERPROFILE%\.wslconfig`（なければ作る）に次を書き、Windows の PowerShell で `wsl --shutdown` を実行してから、Ubuntu を開き直す

   ```ini
   [wsl2]
   networkingMode=mirrored
   ```

   - 既定（NAT）のままでは、WSL の中の aicoop から、Windows の `127.0.0.1` で待ち受ける ComfyUI に届きません
   - ComfyUI は `--listen 127.0.0.1` のままにします。`--listen 0.0.0.0` にはしないでください（LAN の機器からも届いてしまいます）
2. `~/.aicoop/host_tools.yaml` の `comfyui` に `runs_on: windows`・`health`・`custom_nodes_dir`（Windows のパス。`'C:\ComfyUI_windows_portable\ComfyUI\custom_nodes'` のように単一引用符で囲む）・`allowed_custom_nodes` を書く（例は設計書 6.9。`start`・`cwd` は書きません）
3. ComfyUI は、あなたが Windows で起動・停止します。起動するときは `--listen 127.0.0.1` を必ず付けます（portable 版なら `run_nvidia_gpu.bat` の `main.py` の後ろに `--listen 127.0.0.1` を足す）。付いていないと、aicoop は使いません
4. `aicoop check` で「Windows の側の ComfyUI（127.0.0.1）に届きます」と出ることを確かめる

aicoop は、この ComfyUI を起動も停止もしません（aicoop を止めても、ComfyUI はそのまま動きます）。承認アプリの「起動する」「止める」と CEO の起動・停止は使えません。画像を作る前に毎回、起動の引数（`--listen 127.0.0.1`）とカスタムノード（`allowed_custom_nodes` と同じか・ComfyUI-Manager がないか）を確かめ、違えば使いません。ComfyUI が止まっているあいだに頼まれた画像の仕事は、承認アプリのホームの「対応待ち」に「道具待ち」として出て、ComfyUI を起動すると自動で続きます。

#### Windows のランチャー（スタートメニューの「AIcoop」）

ターミナルを開かずに、スタートメニューの「AIcoop」から承認アプリを開けます（設計書 5.14 の1）。ランチャーは WSL の中で `aicoop open --launcher` を窓なしで動かし、承認アプリを既定のブラウザで開きます。はじめて開いたときは、何も聞かずに設定の雛形（会社の名前は「わたしの会社」。あとで変えられます）を作り、制御サーバーを起動して、承認アプリの「準備」の画面を開きます（設計書 D-108）。そこで「ログインの窓を開く」を押すと、Windows の側にターミナルの窓が開き、その中で `aicoop login` が動くので、ブラウザで Claude にログインすれば使い始められます（D-105。窓の中のログインは公式の Claude Code がし、AIcoop はトークンを受け取りません）。GitHub も、使うときに同じボタンでつなげます（D-106）。PC でパスキーを使う設定（`approver.local_passkey: true`）では、はじめにこの PC のブラウザを承認アプリの端末として登録します。ブラウザでパスキーを作ると6桁の確認コードが出るので、メッセージボックスの数字と同じなら「はい」を押します。

まず、Ubuntu の中で `aicoop` を PATH に置きます。ランチャーと自動起動は `wsl -e` で動かすので `~/.bashrc`・`~/.profile` を読みません。`alias` や `~/.local/bin` ではなく、`/usr/local/bin` に置き、node も絶対パスで書きます。

```sh
# Ubuntu の中で（リポジトリが ~/AIcoop にあるとき）
printf '#!/bin/sh\nexec %s %s/AIcoop/packages/cli/bin/aicoop.ts "$@"\n' "$(command -v node)" "$HOME" | sudo tee /usr/local/bin/aicoop >/dev/null
sudo chmod 755 /usr/local/bin/aicoop
pnpm --filter @aicoop/approver build   # 承認アプリを作る（初めてのときと、更新したとき）
```

次に、Windows の PowerShell（管理者でなくてよい）で、リポジトリの `scripts/windows/install.ps1` を実行します。

```powershell
# Ubuntu の中のリポジトリを、Windows から指す（\\wsl.localhost\<ディストリ>\home\<ユーザー>\AIcoop）
powershell -ExecutionPolicy Bypass -File \\wsl.localhost\Ubuntu\home\<ユーザー>\AIcoop\scripts\windows\install.ps1
# 既定のディストリ・既定のユーザーでないときは -Distro Ubuntu -User <ユーザー> を足す
```

- `-Distro` を付けなければ、WSL の既定のディストリを使います。Docker Desktop を入れた PC では既定が `docker-desktop` になっていることが多いので、そのときは、ほかの Linux が1つだけならそれを選んで知らせます（2つ以上あれば、`-Distro` で指定してもらいます）。

- 入れるもの：ランチャー（`%LOCALAPPDATA%\AIcoop\aicoop-launcher.ps1`）、スタートメニューの「AIcoop」、ログオン時の自動起動のタスク「AIcoop 自動起動」（あれば置き換えます）。
- 自動起動は、WSL の中で `aicoop start --autostart` を動かします。設定（`~/.aicoop/aicoop.yaml`）がなければ何もせず、動いていれば何もせず、そうでなければ起動して `~/.aicoop/logs/autostart.log` に書きます。起動したら、承認アプリを Windows の既定のブラウザで開きます（開かないようにするには、承認アプリの設定の画面の「起動したときに開く」か、`aicoop.yaml` の `approver.open_on_start: false`）。
- WSL は、ディストリにつないだ `wsl.exe` がなくなると数秒でそのディストリを止めます（中で制御サーバーが動いていても）。そこで、制御サーバーは WSL2 の中で動いているあいだ、Windows の `wsl.exe` を1つ窓なしでつないだままにします（中で `aicoop keepalive` が動きます。設計書 D-398〜D-400）。自動起動のタスクとランチャーも、Windows の側から同じものを起こします（どちらも1つにまとまります）。自動起動のタスクが起こしたものが動いているあいだは、タスクが「実行中」になります。制御サーバーがいなくなって30秒たつと終わり、ほかに開いている WSL がなければ、ディストリは WSL の決まりどおり止まります（承認アプリの「止める」は、すぐにディストリごと止めます。D-75）。`aicoop status` の「WSL」の行で、動いているかを確かめられます。前の版の `install.ps1` で入れたときは、もう一度実行すると自動起動のタスクに入ります。
- WSL の中に `aicoop` がなければ、入れ方を出して止まります。何度実行しても同じ状態になります。消すときは `scripts/windows/uninstall.ps1`（WSL の中の `~/.aicoop` は消しません）。

```sh
git clone https://github.com/m-maple/AIcoop.git && cd AIcoop
pnpm install
alias aicoop="node $PWD/packages/cli/bin/aicoop.ts"   # または、リポジトリの中で pnpm aicoop <コマンド>

aicoop init --name "サンプル商会" --template sample   # ~/.aicoop に例の会社（開発部・営業部）の雛形を作る。次にすることが番号つきで出ます
#   （--template を書かなければ CEO だけの会社。aicoop ceo で CEO と話しながら、部署・役職・社員を一緒に作る）
# ~/.aicoop/groups.yaml の your-org を、自分の GitHub のユーザー名か組織名に書き換える
aicoop login                        # 公式の Claude Code で、AI 社員専用のログインをする（~/.aicoop/claude で claude auth login を動かすだけ。トークンは AIcoop に来ない）
sudo apt install gh && gh auth login # GitHub にログインする（GitHub CLI。AIcoop はこのログインを使い、トークンは写さない）
#   （範囲を絞りたいなら、代わりに aicoop secret set github --kind github_app < github-app.json、
#     または fine-grained の個人アクセストークンを --kind static_token で登録する。登録すればそちらを使う）
aicoop check                        # 設定のエラー・警告と、動かす準備を確かめる
aicoop image build                  # box: vm の部署があるときだけ：vm の箱のイメージを作る（数分）
aicoop start                        # 制御サーバーを裏で起動する

aicoop run dev-implementer --purpose "README の誤字を直す" --done-when "PR を出して URL を報告した"
aicoop logs <task_id> --follow      # 実行の様子を見る
aicoop tasks                        # タスクの一覧（aicoop status で全体の状態）
aicoop audit verify                 # 監査ログが書き換えられていないかを確かめる
aicoop stop
```

- GitHub は、制御サーバーが動く場所（Windows なら WSL の Ubuntu）で `gh auth login` するだけでつながります（設計書 D-81）。AIcoop は使うたびに `gh auth token` でトークンを受け取り、`secrets.json` にも箱にも入れません。gh のトークンはあなたの全部のリポジトリに使えるので、資格プロキシは、許可にリポジトリを `owner/name` か `owner/*` で書いた操作のリクエストにだけ付けます（D-82）。`aicoop check` が、AI に要らない強いスコープ（`delete_repo`・`admin:*` など）を知らせます（D-83）。`workflow` スコープ（`gh auth login` の既定）を外すなら `gh auth refresh -h github.com --remove-scopes workflow`。
- 各コマンドの使い方・例は `aicoop --help`、`aicoop <コマンド> --help`。打ち間違えると「もしかして」が出ます。
- 設定の置き場所は `~/.aicoop`。環境変数 `AICOOP_HOME` か、`--home <dir>` で変えられます。
- 設定を変えたら `aicoop check` で確かめてから `aicoop reload` で読み直します（保存しただけでは反映されません）。
- `--json` を付けると機械向けの出力になります（`check`・`status`・`tasks`・`secret list`・`audit verify` など）。
  色は端末に出すときだけ付きます（`NO_COLOR` か `--no-color` で消せます）。
- 終了コード：`0` 成功、`1` 失敗（設定のエラー・検証の失敗など）、`2` 使い方の誤り、`3` 制御サーバーに接続できない、`130` Ctrl+C で中断。

### 承認アプリ（P2：PC のブラウザ）

外に出る重い操作（メールの送信・main へのマージなど）と、一時権限の申請は、承認アプリで承認・却下します（設計書 5.8）。
承認アプリは制御サーバーが `http://localhost:7070/app/` で配ります（ポートは `aicoop.yaml` の `daemon.port`）。

```sh
pnpm --filter @aicoop/approver build   # 承認アプリを作る（packages/approver/dist/。初めてのときと、更新したとき）
aicoop open                            # 制御サーバーを起こし、この PC のブラウザで承認アプリを開く（パスキーは要りません）
```

- **この PC では、既定でパスキーは要りません**（設計書 5.8 の9、D-60）。`aicoop open`（Windows はスタートメニューの「AIcoop」）が、この PC のあなたのユーザーだけが読めるファイル（`~/.aicoop/runtime/api_token`）を使って、1回限り・5分で切れるログインのリンクを開きます。承認・却下・設定や資格の保存は、確かめの窓で押したときだけ効きます（期限2分・使い回しの防ぎ・表示したあとの中身の変化の確かめは、パスキーのときと同じ）。
- PC でもパスキーを使いたいときは、`aicoop.yaml` に `approver: { local_passkey: true }` を書いて `aicoop reload` し、`aicoop pair --local` で登録します（出た URL をブラウザで開き、コードと端末の名前を入れてパスキーを作り、6桁の数字がターミナルと同じか確かめて y を押します）。
- スマホ（中継。P3）は、この設定にかかわらず、いつもパスキーで登録・ログイン・署名します。

- いちばん簡単なのは、ランチャー（Windows はスタートメニューの「AIcoop」、macOS・Linux は `aicoop open`）から開き、出てくる「準備」の画面で上から順に進めることです（設計書 5.14 の3）。会社の名前 → Claude へのログイン（WSL2 なら「ログインの窓を開く」。開いた窓でログインすると、画面が自動で進みます。ほかの OS では、ターミナルで `aicoop login` を実行してから「ログインしたので確かめる」）→ GitHub（同じく「ログインの窓を開く」か、Ubuntu で `gh auth login` してから「確かめ直す」。トークン・GitHub App を貼り付けてもよい）と触ってよいリポジトリ → 箱のイメージ（と、srt の箱に要るもの。Ubuntu の AppArmor の制限があれば、その外し方も出ます）、の順に、ターミナルを開かずに用意できます。設定・資格を変えるものは、どれも確かめの窓（パスキーを使う設定ではパスキーの署名）を通してから保存します。準備の画面は、ナビの「準備」から何度でも開き直せます。
- Claude へのログインは、制御サーバーと同じ場所（Windows なら WSL2 の Ubuntu の中）で `aicoop login` を実行して行います。ログインは AI 社員専用の場所（`~/.aicoop/claude`）に入り、オーナー個人の Claude Code のログイン（`~/.claude`）とは別です。個人のログインはそのまま使え、AI 社員がトークンを更新しても切れません。Windows に入っている Claude Code のログインは使いません。トークンの更新は、箱の中の Claude Code と CEO が自分で行います（設計書 D-89・D-90）。
- 前の版（オーナー個人の `~/.claude` のログインを使っていた版）から上げたときは、`aicoop login` で一度ログインしてください。前のログインは写して移しません（設計書 D-91）。
- 前の版で登録した資格 `anthropic`（`claude setup-token` のトークン）は、もう使いません。`aicoop secret rm anthropic`（か「資格」の画面）で消し、Claude のアカウントの設定で、そのトークンを取り消してください。
- AI 社員の箱の中からは、AI 社員専用のログインのトークン（更新のトークンを含む）が読め、書き換えもできます。乗っ取りが疑わしいときは、Claude のアカウントの設定で Claude Code のログインを取り消し、`aicoop login --relogin` でログインし直してください（設計書 10.2、D-80・D-90）。
- `aicoop open` なら、ここまでを1つで行います（設定がなければ雛形を作り、制御サーバーを起動し、承認アプリを開きます。パスキーを使う設定では、端末がなければコードを入れた URL をブラウザで開いて登録から始めます。ブラウザは macOS は `open`、Linux は `xdg-open`、WSL は `wslview` があればそれで、なければ Windows の `cmd.exe` の `start` で既定のブラウザを開きます。開けなければ URL を出します）。`aicoop start` も、起動したら承認アプリを開きます（`--no-open` で開きません）。
- 開き直すときも `aicoop open` から開きます（ログインのリンクは1回限りなので、ブックマークからは入れません）。パスキーを使う設定では `http://localhost:7070/app/` を開き、パスキーでログインします。`127.0.0.1` ではパスキーを使えないので、`localhost` で開いてください。
- 画面：承認待ち（期限の近いものから）・承認待ちの詳細（要約・部長のコメント・元のリクエスト全体）・稼働状況（手動のタスクもここから）・利用枠・記録（監査ログ）・端末。
- 送信系の承認は、元のリクエスト全体を開いて確かめるまで「承認する」を押せません（10.2「要約だけを見て承認しない」）。
- 承認も却下も、確かめの窓を挟みます（パスキーの端末では、そのあとパスキーで署名します）。期限は2分です。制御サーバーに届いていないときは、最後に受け取った状態を見られますが、承認はできません。
- 端末の一覧と取り消しは、承認アプリの「端末」か、`aicoop devices`・`aicoop devices revoke <id>` で。
- 「設定」で `~/.aicoop` の yaml と `prompts/` の md を書き換え、「資格」で資格を登録・置き換え・削除できます（設計書 5.14）。どちらも、設定の全体の検証（設定）と差分の確認のあと、保存のたびに確かめの窓（パスキーの端末ではパスキーの署名）を通します。この PC のブラウザからだけ使え、資格の中身は画面に出しません。
- 保留と一時権限は、ターミナルでも `aicoop holds`（`aicoop holds <hold_id>` で詳細）・`aicoop grants` で見られます。承認・却下のコマンドはありません（承認は承認アプリからだけ。設計書 P-4）。

## 開発の始め方

必要なもの：Node.js 24 LTS、pnpm 11

```sh
pnpm install
pnpm test          # テストを1回実行
pnpm test:watch    # ファイルの変更を見てテストを実行し続ける（TDDのとき）
pnpm verify        # lint・型チェック・テストをすべて実行（コミット前に必ず）
```

開発はテスト駆動（TDD）で進めます。進め方と、P1 で次に作るものは [docs/development.md](docs/development.md) にあります。

## リポジトリの構成

設計書の第13章のとおりに育てていきます。いまあるのは ✅ のものです。

```text
aicoop/
├── packages/
│   ├── shared/        ✅ 型、設定のスキーマ（zod）と検証、ルールの判定、正規化JSON、ローカルAPI の型
│   ├── daemon/        ✅ 制御サーバー・資格プロキシ・道具ゲート・ローカルAPI・承認の署名の確かめ
│   ├── box-gondolin/  ✅ BoxDriver: vm（ベースイメージも、ここの image.ts で作る）
│   ├── box-srt/       ✅ BoxDriver: srt（既定の箱。資格プロキシも、ここの proxy.ts）
│   ├── cli/           ✅ aicoop コマンド
│   ├── approver/      ✅ 承認アプリ（PWA）
│   └── relay/            中継（Cloudflare Worker。P3）
├── services/          ✅ 組み込みのサービス定義（fred・github・gmail・kaggle・web）
├── templates/         ✅ aicoop init で配る雛形
├── scripts/windows/   ✅ Windows のランチャー・自動起動を入れる PowerShell（install.ps1・uninstall.ps1）
└── docs/              ✅ 設計書・開発の進め方（設計書にない決定の一覧も）
```

- テストは `pnpm verify` で回ります。CI では、ubuntu の KVM で本物の vm の箱を起こして、P1 の完了条件を端から端まで確かめています（`vm e2e (P1, Gondolin, KVM)`）。

## ライセンス

[Apache-2.0](LICENSE)。依存するOSSの表示は [NOTICE](NOTICE) にあります。
