# 開発の進め方

## テスト駆動のサイクル

1. 設計書（`docs/design.md`）から、作る節の「仕様」と「受け入れ条件」を選ぶ。
2. 受け入れ条件を1つずつテストに書く。`pnpm test:watch` で**失敗するのを確かめる**（Red）。
3. 通る最小の実装を書く（Green）。
4. 緑のまま整える（Refactor）。`pnpm verify` が通ったらコミットする。

テストの名前には設計書の節番号を入れて、「どの決定を守るテストか」を追えるようにする。

## P1 の進み具合

P1 の完了条件は設計書の第14章にある。OSに依存しない部品から先に作り、箱（Gondolin）は Linux（CI の KVM）で確かめる。

### できたもの

`packages/shared`（OSに依存しない純粋なロジック）

- [x] 正規化JSON（5.8 の3の4、5.10 の2、5.3.5 の1）— `canonical-json.ts`
- [x] パスのパターン `*`・`**`・`{name}`（5.2.3 の3・4）— `path-pattern.ts`
- [x] サービス定義のスキーマと、組み込みの5つ（5.2.3、6.7。kaggle は D-353、fred は D-365）、E-010・E-011 — `service.ts`、`services/*.yaml`
- [x] 操作の特定（5.2.4 の1）— `operation.ts`
- [x] 有効な許可 E(m) とルールの判定 allow・hold・deny（5.2.4 の2〜4）— `permission.ts`
- [x] ID：種類の接頭辞＋ULID（7.1）— `ids.ts`
- [x] 監査ログのハッシュの連鎖と、つながりの確認（5.10）— `audit.ts`
- [x] 拒否と保留の返し方（5.2.5）— `decision-response.ts`
- [x] 設定ファイルのスキーマ 6.2〜6.9 と、設定の検証 E-001〜E-014・W-001〜W-003（6.10）— `config/`
- [x] `aicoop init` の雛形 — `templates/`
- [x] プロンプトの組み立て（5.4.3）と、外から来た文章の囲み — `prompt.ts`
- [x] 順番待ちの判定（5.5.1、5.5.4、5.1.3、5.1.5）と、タスクの状態の変化（5.5.3）— `scheduler.ts`、`task-state.ts`
- [x] 箱の境界（4.4）— `box.ts`

`packages/daemon`

- [x] `state.db`（better-sqlite3 + Drizzle、7章）、監査ログの追記・確かめ・保存期間、制御サーバーの再起動（8.6）— `db/`
- [x] `~/.aicoop` の中のパス（6.1）、資格保管庫（5.2.8）、ローカルAPI の形（9.2）— `paths.ts`、`secrets/store.ts`、`api/contract.ts`

`packages/box-gondolin`（CI の `vm integration (Gondolin, KVM)`・`vm image` のジョブで実機を確かめる）

- [x] `vm` の箱のドライバー（4.4、5.1、5.2.1、5.2.7、5.3.1）とベースイメージ（5.1.8）
- [x] 16章の V-1・V-2・V-4・V-6・V-9 を確かめた（結果は設計書の16章）

`packages/daemon`（つづき）と `packages/cli`

- [x] 1件の実行（8.1）：掃除（5.4.4）、CLAUDE.md、管理設定（5.3.8・V-8）、資格の発行（5.2.8）、道具ゲートの `report_result`（5.3.1、5.3.3）、資格プロキシの判定（5.2.4〜5.2.6 の1）、時間制限（5.5.5）、セッションの続き（5.4.5）、利用枠（5.4.6）— `run/`・`gateway/`・`proxy/`・`secrets/issue.ts`
- [x] 制御サーバー本体：順番待ちのループ、`cron`・`manual` トリガー（5.5.1）、ローカルAPI（9.2）、読み直し（6.1）、ログ（11.5）— `daemon/`・`scheduler/`・`triggers/`・`api/server.ts`
- [x] P1 の CLI（9.1）— `packages/cli`
- [x] 乗っ取られた AI 社員の目での見直し（T-13 のホームの掃除、道具ゲートの認証など。PR #13）、WebSearch を使わせない（T-3。PR #16。のちに D-242 で既定で使えるに変え、役職の `claude_tools` で外す形にした）
- [x] P1 の完了条件1〜5 を端から端まで通す結合テスト（偽の箱は `p1.e2e.test.ts`、CI の KVM の本物の箱は `p1.vm.e2e.test.ts`。PR #11）。完了条件6 の V-1・V-2・V-4・V-6・V-8・V-9 は設計書の16章

### 次に作るもの

- [x] P2：パスキーでの承認・`aicoop pair --local`・ログイン・`aicoop devices`（5.8。PR #18）
- [x] P2：保留と再送・部長のレビュー・一時権限（5.2.6、5.7）、S-1・S-4 の受け入れテスト（PR #19）
- [x] P2：承認アプリ（PWA）の画面（PR #22）。要約のハッシュが daemon と一致することも受け入れテストで確かめる（PR #23）
- [x] P2 の完了条件 S-1・S-4（PR #19、`daemon/p2-acceptance.test.ts`）・S-5（PR #25、`daemon/s5-acceptance.test.ts`）を本物の daemon で通す。`aicoop holds`・`aicoop grants`、決まった保留のファイルの片付け、保留・申請の上限（PR #25）
  - [x] 保留・一時権限の申請の数の上限をなくす（設計書 D-404。2026-12-13 のオーナーの言葉「30とか制限はいらないや」。調査の会社の検証役が24時間で30件のマージの保留に達し、`hold_limit` で止まったことの直し）：`holds/limits.ts` を消し、資格プロキシの `hold_limit`・`request_access` の数の `daily_limit`・プロンプトの説明を外した（FN-1〜FN-4）
- [ ] V-7（`rate_limit_event` に使用率が入っているか）：本物のログインで確かめる（設計書 16章）
- [x] PC の画面での準備と設定（設計書 5.14、D-26〜D-30。2026-11-28 にオーナーが決定）
  - [x] ランチャーと `aicoop open`（5.14 の1・2。PR #31）
  - [x] 設定の画面と資格の画面（署名つきの変更。5.14 の4・5・6。daemon は PR #30、承認アプリは PR #32。受け入れ条件は `daemon/settings-acceptance.test.ts`）
  - [x] 準備の画面（Claude へのログイン・GitHub・イメージ。5.14 の3。daemon は PR #33、承認アプリは PR #34。受け入れは `daemon/setup-acceptance.test.ts`）
- [x] GitHub を gh のログインでつなぐ（設計書 5.2.8 の4、5.2.4 の6、D-81〜D-84。2026-11-30 にオーナーが「ログインするだけ」と決定）：資格の種類 `gh_cli`（組み込みの github の既定）、`daemon/secrets/gh-cli.ts`（`gh auth token`・`gh auth status` をシェルなしで動かす）、資格プロキシの `repo_not_limited`、`aicoop check`・準備の画面の gh の項目
  - [ ] オーナーの WSL（Ubuntu）で `sudo apt install gh`・`gh auth login` をして、本物の GitHub に clone・push・PR まで確かめる（gh はまだ入っていない。2026-11-30）
- [x] 承認アプリのホーム（状態の分類。設計書 5.8 の7、D-31。2026-11-29 にオーナーが決定）
- [x] 「CEOに聞いて自動で進める」（設計書 5.8 の7、D-34。CE-14〜CE-19）
- [x] PC のブラウザでパスキーなしで承認する（設計書 5.8 の9、D-60〜D-62。2026-11-29 にオーナーが決定）：`approver.local_passkey`（既定 false）、`POST /auth/local/token`・`GET /auth/local`・`POST /auth/local/login`・`POST /approvals/confirm`、`aicoop open` のトークンつきの URL、承認アプリの `#/local-login` と確かめの窓での確定。スマホ（中継）は、いつもパスキー
  - [ ] オーナーの PC（WSL2 と Windows の既定のブラウザ）で、ランチャーから開いて承認・設定の保存まで確かめる
- [x] 承認アプリの「止める」（設計書 5.16 の2 の一部、D-67・D-74〜D-76）：設定の画面の「制御サーバー」の「止める」、`GET /shutdown`・PC のブラウザのセッションからの `POST /shutdown`、監査ログ `daemon.stop`、WSL2 ならそのディストリだけを `wsl.exe --terminate` で止める（`power/wsl-terminate.ts`）、最後の画面。「起動し直す」「読み直す」は下の P5 の項目（D-111〜D-114）
  - [ ] オーナーの PC で、設定の画面の「止める」で Ubuntu が止まり（`wsl -l -v` で Stopped）、スタートメニューの「AIcoop」から開き直せることを確かめる（QT-5）
- [x] WSL のディストリを、制御サーバーが動いているあいだ開いたままにする（設計書 D-398〜D-401。2026-12-12 にオーナーの PC で、WSL のシェルが閉じて Ubuntu ごと制御サーバーが止まったことの直し）：制御サーバーが窓なしの `wsl.exe` の中で `aicoop keepalive` を起こす（`power/wsl-keepalive.ts`）、`aicoop keepalive`、自動起動のタスクとランチャーも起こす、`aicoop status` の「WSL」の行。下の「WSL のディストリを開いたままにする」の KA-1〜KA-11
  - [x] 制御サーバーが起こすものを、`conhost.exe` を通さず `wsl.exe` をじかに起こすものにする（設計書 D-403。オーナーの PC で、`conhost.exe --headless` を通したものが一度も現れなかったことの直し。Windows の側のスクリプトは変えない）
  - [ ] オーナーの PC で、KA-10 の手順（ターミナルを閉じる・更新のスクリプト・起動し直す・自動起動・ランチャー・止める）を確かめる。確かめたら、しのぎの `sleep infinity` は要らない
  - [ ] 承認アプリの「制御サーバー」の節に「WSL を開いたままにしています」を出す（`GET /status` に足す。D-402 のあとの別の PR。D-401 の1）
- [ ] 役割を中心にした設計原則（設計書 第2章、D-85。2026-12-01 にオーナーが決定）で作るもの
  - [x] 社員の記憶（RP-3、D-86〜D-88）：社員ごとの記憶のフォルダ（`data/members/<member>/memory/`、vm は `/memory`、srt はホストのパス）、`# あなたの記憶`（`MEMORY.md` の先頭の200行・16KB）、CEO の `save_memory`、実行の前と後の git の記録（`state/memory/<member>.git`）、`aicoop memory show|reset|restore`、`/memory` の API、承認アプリの「記憶」の画面（読むだけ）
    - [x] 承認アプリの記憶の画面に「記憶を消す」「この時点に戻す」のボタン（軽い確かめの窓。PC のブラウザだけ。D-110）
    - [ ] 本物の Gondolin（vm の箱）で `/memory` に読み書きできることを、vm の結合テスト（`AICOOP_VM_IT=1`）で確かめる（MM-9）
    - [ ] 本物のログインの Claude Code が、記憶のフォルダに書き、次の実行で「# あなたの記憶」を読んで使うことを確かめる（MM-9）
  - [ ] AI社員専用の Claude のログイン（D-89〜D-91）
- [x] オーナーが Windows で AIcoop を開いて、Claude にログインするだけで使い始められるようにする（2026-12-01 のオーナーの依頼。設計書 5.14、D-105〜D-109）：準備の画面の「ログインの窓を開く」（`POST /setup/claude/login-terminal`・`POST /setup/github/login-terminal`、`daemon/setup/login-terminal.ts`）、`aicoop login --pause`・`--github`、窓を開いたあとの読み直し、最初の起動（ランチャーが何も聞かずに会社を作る）の受け入れテスト、`aicoop check` の AppArmor の制限（`os:userns`）
  - [ ] オーナーの PC で、スタートメニューの「AIcoop」から最初に開き（`~/.aicoop` がない状態）、準備の画面の「ログインの窓を開く」で開いた窓から本物のログインをして、画面が次の段へ進むことを確かめる（LW-7）
- [ ] オーナーが CEO・社員・部署と話す、CEO と話しながら会社を作る（2026-12-01 にオーナーが決定。Orca Bots を会社の組織と権限で作り直す）
  - [x] 会話の daemon と CLI（設計書 5.17、D-92〜D-95）：会話・部署の部屋・発言・ターン（トリガー `chat`）、`--resume` での続き、返事を会話に残す、SSE（`GET /conversations/{id}/events`）、止める、`aicoop chat`、`aicoop ceo` を CEO との会話への発言に。受け入れは `daemon/conversations-flow.test.ts`
  - [x] 承認アプリを PC 向けに作り直し、会話の画面を作る（設計書 5.8 の10〜12、D-100〜D-104）：幅の広い画面（1024px 以上）の3列（サイドバー：社長室・部署の部屋と社員・あなたの判断待ち・仕事・そのほか／真ん中／右の詳細：役職・部署・できる操作・いま動いている仕事・記憶の要約と記憶の画面へのリンク）、会話の画面（Markdown の一部を自前で読む `lib/markdown.tsx`、text・tool の流れ、止める、Enter で送る・@ の候補、SSE のつなぎ直し `lib/conversation-events.ts`）、社長室の始め方の案内（CEO を自動で動かさない）、会話の相手の一覧 `GET /conversations/directory`、最初に開いたときは Claude のログインだけを案内。モックは `dev/mock-chat.ts`（`?mock` で SSE も流れる）。狭い画面とスマホは今までの形
    - [x] サイドバーに組織の画面（5.15、D-66・D-117）を足す。「仕事」の下に「組織」（承認を待つ提案の数）。`GET /conversations/directory`（D-103）は会話の画面用に残し、組織の画面は `GET /org` を使う（D-115）
    - [x] 会話の中の組織の提案のカード（5.8 の11の6、D-116）：⚠ を先に、CEO の書いた理由（外から来うる文章として囲む）、変更の前後、許可の前後、指示書の全文は開け閉め。カードから承認・却下（`org_change`）、SSE の `proposal` で状態が変わる。同じ案を指す2つ目からの発言は状態だけ
    - [x] サイドバーの判断待ちと対応待ちを分けて数える（D-119。実機で、判断待ちのバッジが対応待ちの数を含んでいた）
    - [ ] オーナーの PC の本物のブラウザ（Edge）で、本物の daemon の SSE（15秒の ping・切れたときのつなぎ直し）と、かなの変換中の Enter を確かめる
  - [x] CEO と会社を作る（D-96〜D-99。受け入れは `daemon/org-acceptance.test.ts`）：CEO の組織の提案で部署・役職を新しく作る・変える案（ceiling・箱・allow・tools・skills・やり方の md・採用。増える権限に ⚠）、会話と案を結びつけて「承認待ちの案」を会話に出し、決まったら会話に結果を返す、CEO が会社の今の形を読む道具（`get_org`）、CEO だけの最初の会社（`aicoop init`）と雛形の `prompts/roles/ceo.md`・役職の雛形。T-16・5.15・5.11 の7・10.1 を直す。前提として、5.15 の組織の変更（D-64〜D-66・D-73）がまだできていない（下の「この先」の組織の変更・CEO の組織の提案・組織の画面）ので、その上に作る
  - [x] CEO が部署に振った仕事の流れを会話に出す（設計書 5.17 の11・12、5.11 の3、5.8 の8の1・11、D-121〜D-125）：会話のターンの `assign_task` を会話に結びつけて「頼みました」（`assigned_task_id`）、3秒ごとに仕事の状態を見て SSE の `assignment`、終わったら結果の要点（外から来た文章として600文字まで）、すべて終わったら CEO のターンを1回（オーナーの発言のあと5回まで（D-402 で3回から変えた）・`stop` で次の発言まで止める）、未読（`POST /conversations/{id}/seen`）とサイドバー・会話の一覧の印、会話のブラウザの通知。受け入れは `daemon/assignments-acceptance.test.ts`・`conversations/assignments.test.ts`。モックは社長室で CEO に話すと流れる
    - [ ] オーナーの PC の本物のブラウザで、通知（タブが裏のとき）と未読の印を確かめる
  - [x] スマホ（中継）から会話を読む・書く（設計書 5.17 の7、5.8 の11の10、5.9 の6、9.2、9.4、D-157〜D-162。2026-12-01 にオーナーが決定「スマホから会話を読んだり書いたりしたい。中継サーバー経由でね」）：中継から受ける会話の道（一覧・詳細・発言の一覧・発言・止める・既読・取りに行き `GET /conversations/{id}/updates`）、作る・相手の一覧・SSE・消すは 404 のまま、中継には組織の提案の姿を返さない、取りに行きの上限（端末ごとに同時に4本）、未読の会話の Web Push（`push_hint` の `kind: "conversations"`）、スマホの承認アプリの会話の一覧と会話の画面（取りに行き・Enter は改行）。受け入れは `daemon/mobile-chat-acceptance.test.ts`
    - [ ] 本物のスマホ（iPhone のホーム画面の PWA・Android の Chrome）と本物の中継（Cloudflare）で、会話の読み書き・取りに行きのつなぎ直し・会話の知らせ（押すと会話の一覧）を確かめる。自分で建てた中継は更新しないと会話の知らせが捨てられる（MC-6）
    - [x] オーナーの答え「上限を決める必要はない」（2026-12-01）で、スマホからの発言の回数の上限（10分で20回）と会話の知らせの間隔の上限（30秒に1回）をなくした（D-179・D-180）。同じ会話は、オーナーが見るか発言するまで重ねて知らせない
    - [x] スマホから新しい会話を始める（設計書 5.17 の7・9、5.8 の11の10、5.10、9.2、T-18、D-188〜D-190。2026-12-03 にオーナーが決定「スマホから新しい会話を始められるようにする」）：中継から `POST /conversations` と `GET /conversations/directory` も受ける（SSE・消すは 404 のまま）。中継に返す相手の一覧は最小限の形（`toDirectoryBrief`。許可の要約・部長の担当・準備の段・箱・受け手を除く）。会話を作ったら監査ログ `conversation.create`（actor は作った端末、題は書かない）。スマホの会話の一覧に「新しい会話」（相手を選ぶ・題は任意・作ったら会話の画面へ）。モックは `?mock&phone`。受け入れは `daemon/mobile-chat-acceptance.test.ts`
      - [ ] 本物のスマホと本物の中継で、新しい会話を作って発言できることを確かめる（PN-6）
  - [ ] 返事を文字ごとに流す（`--include-partial-messages`）かは、あとで決める（D-93。いまは `assistant` の行ごと）
  - [x] 部署間の依頼を、部長を通さずに特定の社員・スレッドへ直接頼む（設計書 5.6 の2の1〜5、5.3.3、6.3、7.2、D-173〜D-177。2026-12-01 のオーナーの要望「部長を必ず通すべきではなく、特定のセッションに直接依頼できるようにもしたい」）：`request_department` の `member`・`thread`、部署の `require_review`、`list_request_targets`、依頼票の `direct`・`requested_member`・`requested_thread`（state.db の版10）、承認アプリの依頼票の「直接の依頼」の印（`?mock` にも見本）。DR-1〜
    - [ ] 本物の daemon と本物の Claude Code で、依頼する側が `list_request_targets` を読んでから `member`・`thread` つきで頼み、受け手のセッションの続き（`--resume`）で動くことを確かめる（DR-8）
    - [x] 組織の画面の部署のフォーム・CEO の組織の提案で `require_review` を変えられるようにする（設計書 5.15 の7の1・8、5.11 の3・7、D-182〜D-184。2026-12-03 のオーナーの要望「『必ず部長を通す』を組織の画面から切り替えられるようにする。CEO もそれを決められるようにする。俺が承認したら効くように」）：組織の変更の `group_create`・`group_update` の `require_review`、部署のフォームの「必ず部長を通す」のチェック（説明・部長のいない部署では効かない案内）、組織図と `get_org` の `require_review`、要約の「必ず部長を通す：オフ → オン」とやめる向きの ⚠、`propose_org_change` の入力の形、雛形の `ceo.md`（`?mock` にも見本）。RV-1〜RV-7
      - [ ] 本物の daemon とオーナーの Edge で、部署のフォームから切り替えて承認し、依頼票の扱いが変わることを確かめる（RV-7）
  - [x] 部長も受け手（intake_member）もいない部署への依頼票を、断らずに CEO に回す（設計書 5.6 の2の6、5.11 の3、5.3.3、7.2、D-185〜D-187。2026-12-03 のオーナーの決定「部長も受け手（intake_member）もいない部署への依頼を、CEO に回す」）：依頼票の `pending_ceo` と `ceo_routed`（state.db の版11）、CEO のタスク（トリガー `ceo`・新しいスレッド・`review_subject`・依頼の中身は囲む）、組織の変更の回し直し（`org/reroute.ts`）も CEO へ、CEO の `review_decision`（`pending_ceo` の依頼票だけ。pass で振る・reject で断る）、CEO が決めないまま終わったら却下して依頼元に知らせる、CEO がいない・動かせなければ今までどおり（`no_intake`・却下）、承認アプリの稼働状況の「CEO が振り先を決めています」と `?mock` の見本。受け入れは `tickets/ceo.test.ts`・`org/reroute.test.ts`・`run/execute-ceo.test.ts`
    - [ ] 本物の daemon と本物の Claude Code の CEO で、回ってきた依頼票を読んで `review_decision` で振る・断ることを確かめる（CR-7）
  - [ ] 部署の背景（設計書 5.18、5.3.3、5.10、7.2、9.2、D-196〜D-199。2026-12-03 のオーナーの要望「何種類か背景画像を増やしておいて、CEOが各部署に割り当てられるようにしておいて。もちろんユーザーの俺らも背景を選べるように」）
    - [x] 第1段（daemon・shared・設計書）：背景の一覧と既定の決まり（`shared/src/backgrounds.ts`。`@aicoop/shared/api` からも読める）、state.db の版12 `group_backgrounds`（オーナーの選択と CEO の割り当てを別々に）、`GET /backgrounds`・`POST /backgrounds/{group}`（CLI・PC のブラウザ・中継）、CEO の `set_group_background`（承認なしで効く。オーナーの選択が優先）と `get_org` の `backgrounds`、部署が消えたら読み直し・起動で割り当てを消す、監査ログ `background.set`、雛形の `ceo.md` の1行。受け入れは `daemon/backgrounds-acceptance.test.ts`・`api/routes/backgrounds.test.ts`・`backgrounds/service.test.ts`・`run/execute-ceo.test.ts`
    - [x] 第2段（承認アプリ）：`backgroundFor` を API の割り当て → 既定に差し替える、部署の部屋・社長室・ホームの右の詳細の「背景」の選択（7つの小さな絵・いまの選択の印・「CEO に任せる」）、設定の画面の部署ごとの一覧、`?mock` の見本、監査ログの種類の名前（`lib/labels.ts`）（D-199）。`lib/backgrounds.tsx`（読む・選ぶ）、`components/BackgroundPicker.tsx`・`BackgroundSettings.tsx`（設定の画面には1行で差し込む）、`dev/mock-backgrounds.ts`。受け入れは `components/BackgroundPicker.test.tsx`・`lib/scene.test.ts`。Vite のモックで 1440×900 と 390×844 を見た
    - [ ] 本物の daemon と本物の Claude Code の CEO で、部署を作ったあとに `set_group_background` で背景を割り当てることを確かめる（BG-8）
  - [x] 会話を消す（設計書 5.17 の13、5.8 の11の9、D-165〜D-169。2026-12-01 にオーナーが決定）：`POST /conversations/delete`（まとめて。動いているターンは止めてから。中継からは、スマホの会話をつないだあとも 404）、`chat-<会話ID>` のセッションの行と社員のホームのセッションのファイル（`conversations/session-files.ts`）、監査ログ `conversation.delete`、相手がいない会話（`orphaned`）、`aicoop chat rm <会話ID>...|--orphaned`、承認アプリの「この会話を消す」と会話の一覧の「選んだ会話を消す」（`components/DeleteConversations.tsx`）。モックに相手のいない会話を2つ
    - [ ] オーナーの PC の本物の daemon と Claude Code で、消した会話のセッションのファイル（`data/members/<社員>/home/.claude/projects/*/<セッションID>.jsonl`）が消え、ほかの会話の `--resume` が続くことを確かめる（CD-3）
- [x] 承認アプリの見た目の刷新：土台・ホーム・会話の画面（設計書 5.8 の7・10・11、D-191〜D-195。2026-12-02 のオーナーの方針「画面のAI臭さをなくし、フロンティアモダンなUIに」と、オーナーが選んだデザイン案）：色・文字・押したときの変化の土台（`approver/src/styles.css`。Inter・Geist Mono を `@fontsource` で同梱し、日本語は OS の字体）、背景の部屋の絵（`approver/public/backgrounds/` の7枚と、`lib/scene.ts` の `backgroundFor`）、すりガラスの3列、文字だけのアイコンをやめる（`components/icons.tsx` の線のアイコンと「動かせるか」の点）、サイドバーの並び（ホーム・新しい会話・社長室を上に）、ホームの大きな数字と行、会話の吹き出し・入力欄・組織の提案のカード
  - [x] 背景の絵を選ぶ画面・CEO が部署に絵を割り当てる道具とその保存（D-194 の5。`backgroundFor` を差し替える）：下の「部署の背景」（D-196〜D-199）で作った
  - [x] ほかの画面（稼働状況・承認待ち・組織・設定・準備・タスク・記録・端末など）の作り直しと、記号つきの印（`Badge`・`DeadlineText`）の記号を外す（D-193 の5）：下の「承認アプリの残りの画面」（D-200〜D-203。2026-12-03 のオーナーの言葉「画面のAI臭さをなくし、フロンティアモダンなUIに」「GUIで全て済むように、UX最大化のため、わかりやすい位置、最短経路の操作」）で作った。状態は点と言葉、注意は線のアイコン、一覧は行（`components/Row.tsx`）、面を重ねない、承認待ちの「最近決めたもの」、稼働状況のまとめた絞り込みと「やり直す」、決めたあとの「次の判断待ち」、`#/settings?file=`・`#/org?hire=`、設定のいまの警告、サイドバーの上・上の帯から端末の画面、スマホの上のナビゲーションから中継で使えない画面を外す
    - [ ] オーナーの PC の本物の Edge と本物のスマホで、残りの画面の見え方を確かめる（RS-9）
  - [ ] オーナーの PC の本物の Edge（明るい・暗い）と本物のスマホで、絵・すりガラス・文字の見え方と重さを確かめる（VS-6）
- [x] ホームの会社の構造の図（設計書 5.8 の13、D-208。2026-12-03 のオーナーの依頼「ホームでその会社構造の設定を仮想環境、コンテナ、社員、それぞれがわかるように図で自動で可視化」）：`lib/org-map.ts`（箱の種類の列 → 部署 → 社員。知らない箱の種類と部署の見つからない社員は「種類の分からない箱」の列）と `components/OrgMap.tsx`（この PC →（WSL2）→ 制御サーバーの入れ子。相手の一覧・稼働状況・`GET /shutdown` の `wsl` だけを読む。スマホには出さない）
  - [ ] オーナーの PC の本物の daemon（WSL2）で、ホームの図に WSL2（Ubuntu）と、いまの会社の部署・社員が出ることを確かめる
- [x] 社員の返事の Markdown をライブラリで読む（設計書 5.8 の11の1、D-209。2026-12-04 のオーナーの言葉「|---|---|みたいな表の書き方をしても表にならなかったりしてる」）：`lib/markdown.tsx` を react-markdown・remark-gfm・remark-breaks に置き換え、表・入れ子の箇条書き・取り消し線・チェックリスト・注を出す。出す要素と属性は決めたものだけ、HTML と画像は文字のまま、リンクは `http`・`https` だけ、文字はすべて `SafeText` を通す。承認アプリの JS は gzip で約 200 KB → 約 250 KB
  - [ ] オーナーの PC の本物の Edge と本物のスマホで、社員の返事の表（横に長い表のスクロールも）の見え方を確かめる
- [x] Web を操作する（設計書 5.19、D-225〜D-230。2026-12-07 のオーナーの要望「webを操作したり…できるようにして欲しい…webを操作する権限もプロキシで判断する必要あるかもね」のうち Web の部分）：役職の `tools` の `browser`、箱の中の Playwright MCP（`@playwright/mcp` 0.0.86）と起動の台（`daemon/src/browser/browser-mcp.cjs`）、`mcp.json` の stdio の `browser` と管理設定・`--settings` の `serverCommand`、`web.send`（`host_limited`）と予約のパラメーター `host`・`host_not_limited`、`web.read` の `OPTIONS`、ダウンロードの置き場所（作業フォルダの `browser/<task_id>/`）、vm のイメージの Chromium と束（`aicoop image build`）、srt のホストの Chromium（`browser/host.ts`）、準備の確認の `browser:chromium`・`browser:image`、組織の画面の「ブラウザを使う」と送り先のホストの欄、`get_org` の `role_tools`。結合テストは CI の `srt browser`・`vm browser`（本物の Chromium）
  - [ ] 本物の Claude Code（ログインあり）で、`mcp__browser__*` の道具が出て、stdio の MCP サーバーに環境変数（`HTTPS_PROXY`・`NODE_EXTRA_CA_CERTS`）が渡るか・`${VAR:-}` が展開されるか、管理設定の `serverCommand` で許されるかを確かめる（BR-9）
  - [ ] オーナーの WSL（Ubuntu）で、`npx -y playwright@<版> install --with-deps chromium-headless-shell` のあと、srt の部署でブラウザの仕事をさせる。vm の部署は `aicoop image build` で作り直す（BR-10）
  - [ ] サイトへのログイン（クッキー・パスワード）の方法を決める（設計書 17章の案、D-230 の3）
- [x] CEO の組織の提案のうち、部署の上限の中の案を承認なしで効かせる（設計書 5.11 の7、5.15 の6、D-236〜D-240。2026-12-08 のオーナーの決定「書き換えにいちいち許可が必要なのがめんどくさいと思った」）：承認が要るかの判定 `shared/org/approval.ts`（`ceoOrgApproval`。前後の設定と書くファイルで比べ、迷うものは承認側。役職の `claude_tools` の付け外しも承認なし。D-240 の13）、`aicoop.yaml` の `ceo.org_changes`（`auto_within_ceiling` が既定・`approve`）、state.db の版13（`org_proposals` の `approval`・`approval_reasons`・`applied_files`・`reverted_at`・`reverted_by`）、承認なしの道（今までの書く・読み直す・戻す・後始末を通す。`org/service.ts`）、`POST /org/proposals/{id}/revert`（PC のブラウザだけ）、監査ログの `approval`・`reverted`、`propose_org_change` の答えの `approval`・`approval_reasons`、CEO の「使える道具とルール」の書き分けと雛形の `ceo.md`・`aicoop.yaml`、承認アプリのカードの「効いた（承認なし）」・承認が要る理由・「元に戻す…」と組織の画面の今の設定。受け入れは `daemon/org-auto-acceptance.test.ts`・`shared/org/approval.test.ts`・`api/routes/org.test.ts`・`screens/OrgProposal.test.tsx`・`screens/OrgScreen.test.tsx`
  - [ ] 本物の Claude Code の CEO（ログインあり）で、上限の中の案が承認なしで効き、答えの `status` を読んでオーナーに伝えること、上限を変える案は承認を待つことを確かめる（OA-14）
  - [ ] オーナーの PC の本物の Edge で、会話のカードの「効いた（承認なし）」・「元に戻す…」の窓と、組織の画面の今の設定の見え方を確かめる（OA-14）
- [x] 役職ごとに Claude Code の道具を付け外しする（設計書 5.4.2、5.3.8、5.11 の2、5.15 の7、6.4、10.2、D-241〜D-245。2026-12-08 のオーナーの言葉「とにかく、目指すは『ツールを役職ごとに管理できること』におくべきやな。セキュリティ面は一旦置いておく。また、claude codeのweb searchも許可不許可の項目を作るべきだ。そして、基本オンでいい」）：`roles.yaml` の役職の `claude_tools`（`shared/src/claude-tools.ts`。6つのまとまり、既定は全部オン、知らないまとまり・真偽値でない値は E-013）、外した道具を起動の引数 `--disallowedTools` と管理設定（vm）・`--settings`（srt）の `permissions.deny` の両方に並べる、WebSearch を既定で使えるにする（D-242）、CEO は `web_search` だけを付け外しでき、ほかを書くと E-013（D-243）、組織の画面の役職のフォームの道具の欄（「Claude Code の道具（Web 検索など）」「ブラウザ」「MCP サーバーの道具」「プラグイン」）と CEO・部長のフォーム、`role_create`・`role_update`・CEO の提案・`get_org`・要約（D-244）、プロンプトの「## Claude Code の道具」。結合テスト（vm e2e）は、役職 researcher で外した道具が本物の Claude Code の道具の一覧に出ないことを見る（CT-7）。道具ゲートの検索の道具（Tavily・Brave）は作らない（D-245）
  - [ ] 本物の Claude Code（ログインあり）で、外した道具が本当に使えないこと（呼ぼうとしても断られる）と、外していない WebSearch で検索できることを確かめる（CT-8）
  - [ ] 本物の Claude Code の CEO（`-p`、ログインあり）で、`--allowedTools "mcp__aicoop__*" WebSearch` と `ceo-settings.json` の `permissions.allow` で Web 検索ができ、`web_search: false` で使えなくなることを確かめる（CT-8）

- [x] 手元の MCP サーバーとプラグインを、登録・入れる・承認してから役職の宣言で付け外しする（設計書 5.3.7・5.3.9・5.3.10、6.8・6.11、D-215〜D-223。2026-12-07 のオーナーの要望「webを操作したり、pluginやMCPを使えるようにして欲しい。プロキシで資格を判断するようにすればいけるか？」のうち MCP とプラグイン）：`mcp_servers.yaml` の `npm` の項目（`shared/config/schema.ts`）、`plugins.yaml`、役職の `plugins`、`daemon/extensions/`（中身のハッシュ `tree.ts`・置き場所と確かめ `store.ts`・npm `npm.ts`・git とマーケットプレイス `plugin.ts`・専用の srt の箱 `mcp-box.ts`・標準入出力の Transport `stdio-transport.ts`・道 `service.ts`）、`connectStdioTools`（`gateway/upstream.ts`）、資格プロキシの `allowedHosts`・`via`、`--plugin-dir`、vm の管理設定の `allowManagedHooksOnly`、`Box.spawnStdio`・`BoxSpec.purpose`・`gatewayPort: null`（box-srt・box-gondolin）、`GET /extensions`・`POST /extensions/install`・`POST /extensions/changes`、承認アプリの設定の画面の「MCP サーバーとプラグイン」（`components/ExtensionsSettings.tsx`）と役職のフォームのプラグインのチェック、CEO の `propose_org_change` の `plugins`。受け入れは `daemon/extensions-acceptance.test.ts`・`run/execute-extensions.test.ts`。モックは `dev/mock-extensions.ts`
  - [ ] 本物の npm で、本物の MCP サーバー（例：`@modelcontextprotocol/server-github`）を入れ、承認し、srt の箱で動かして道具を呼ぶ（EX-19）
  - [ ] 本物のマーケットプレイス（git）からプラグインを入れ、本物の Claude Code（ログインあり）で `--plugin-dir` のコマンドが使えることと、V-13 を確かめる（D-223）
  - [ ] OAuth のリモートの上流 MCP（D-222。未決）
  - [ ] Python（uv）の MCP サーバー（D-216 の6。この版では扱わない）
- [x] 会話の画面から、相手に効いている設定のファイルを開いて編集する（設計書 5.8 の11の11、9.2、D-231。2026-12-07 のオーナーの要望「会話ごとに設定ファイルがあると思うけど、それを編集できるような機能をサイトに追加して欲しい」と、その答え「相手に効く設定を会話から開く」）：`memberConfigFilesFor`（`shared`）、相手の一覧の `config_files`（PC だけ。中継には写さない）、設定の画面の編集の部品の切り出し（`ConfigFileEditor.tsx`）、会話の画面の「この相手の設定」（`ConversationSettings.tsx`）
  - [ ] オーナーの PC の本物の daemon と Edge で、会話の画面から役職のやり方の md を開いて保存し、次の発言から効くことを確かめる（CS-5）
- [x] 社員のセッション：過去のセッションを選ぶ・新しいチャット・仕事のセッションから分けて話す（設計書 5.17 の14・5.8 の10の4・10の6・11の12・5.4.5 の7・7.2・9.2、D-246〜D-250。2026-12-08 のオーナーの要望「社員を選んだ時に、過去のセッションを自由に選べるようにして、新規チャットを送ることで個別に依頼も可能、という形にしたい」）：`GET /conversations/work-sessions`・`POST /conversations/fork`（`api/routes/conversations.ts`。中継からは 404）、仕事のセッションの一覧（`conversations/work-sessions.ts`・`db/sessions.ts` の `listMemberSessions`）、分けた会話（`conversations/service.ts` の `fork`。最初の発言 `message` を付ければ、会話を作ることと発言を1つのトランザクションで。新しいチャットの `POST /conversations` も同じ）と state.db の版14（`conversations` の `source_thread`・`source_task_id`・`source_session_id`・`source_forked_at`・`source_group_id`・`source_role_id`）、元のセッションの記録があるか・読めるか（`conversations/session-files.ts` の `sessionFileState`）、まだ分けていない会話のターンの `--resume <元> --fork-session`（`run/claude-command.ts`・`ceo-command.ts`・`srt-command.ts`・`execute.ts`。始める前に元を確かめ直し、違えば分けずに failed。分けるのは1回だけ。init の ID が元と同じなら止めて failed にし、元の記録を起動する前の長さに戻す。元が見つからなければやり直さずに failed）、異動・役職の変更・解雇で、まだ分けていない会話の元を外す（`org/service.ts` の `settleMemberIds`・`db/conversations.ts` の `releasePendingForkSources`。承認なしで効いた案を元に戻すときも）、会話を消すときに元のセッションを消さない（D-165 を改める）、監査ログ `conversation.create` の `source_thread`・`source_task`、`ConversationView` の `source`。承認アプリは、右の詳細の「セッション」と社員のセッションの画面・分けて話す画面・新しいチャット（`components/Sessions.tsx`・`screens/SessionsScreen.tsx`）、1対1の会話の見出しの「セッション」「新しいチャット」と分けた会話の元の表示（`screens/ConversationScreen.tsx`）、道 `#/sessions/<社員>`・`#/sessions/<社員>/<スレッド>`・`#/chat/new/<社員>`（`lib/router.ts`）、新しいチャットの題（`lib/chat.ts` の `newChatTitle`）。受け入れは `conversations/sessions.test.ts`・`conversations/session-files.test.ts`・`api/routes/work-sessions.test.ts`・`run/execute.test.ts`・`daemon/org-acceptance.test.ts`・`screens/SessionsScreen.test.tsx`。モックは `dev/mock-chat.ts`
  - [ ] 本物の Claude Code（ログインあり）で、`-p`・stream-json の `--resume <ID> --fork-session` が init に新しいセッション ID を出し、元のセッションのファイルに書き足さないことを確かめる（SS-5）
  - [ ] オーナーの PC の本物の daemon と本物の Edge で、トリガーの仕事のセッションから分けて話し、元のスレッドの次のトリガーが分けた会話の発言を知らないこと・分けた会話を消しても元のセッションのファイルが残ることを確かめる（SS-9）
- [x] 仕事のセッションのやりとりを読む（設計書 5.17 の14の11・5.8 の11の12の1・4・5.16 の4・9.2、D-360〜D-364。2026-12-11 のオーナーの指摘「CEOなどが頼んだセッションが、それぞれセッションを押せば残ってるわけだけど、それをおしても会話の履歴が見れないんだけど、それはなぜ？バグであれば修正して」）：`GET /conversations/work-sessions/tasks`（`api/routes/conversations.ts`・`conversations/service.ts` の `workSessionTasks`・`conversations/work-sessions.ts` の `listThreadTasks`。中継からは 404）、`GET /tasks/{id}/log` の `kinds`（`shared/src/display/format.ts` の `lines`・`api/task-log.ts`）、承認アプリの「これまでのやりとり」（`components/WorkSessionHistory.tsx`・`components/TaskLog.tsx` の `useTaskLog`）、仕事のセッションの行をどれも押せるようにし、分けられないものは読むだけの画面（`components/Sessions.tsx`・`screens/SessionsScreen.tsx`）。受け入れは `api/routes/work-sessions.test.ts`・`api/task-log.test.ts`・`api/routes/task-log.test.ts`・`display/format.test.ts`・`screens/SessionsScreen.test.tsx`・`screens/marks.test.tsx`。モックは `dev/mock-work-history.ts`（下の「仕事のセッションの記録」）
  - [ ] オーナーの PC の本物の daemon と本物の Edge で、CEO が振った仕事・トリガーの仕事のセッションを開き、やりとりの見え方（社員の文・道具の行・区切り）と、動いている仕事の記録が増えていくことを確かめる（WH-8）
- [x] 承認を自動にする（設計書 5.8 の16・5.8 の14の7・5.14 の4の12・5.10・5.11・6.2・9.2・10.2、D-372〜D-380。2026-12-12 のオーナーの依頼「PRとか承認系はオール自動認証する設定を追加して。危険なのは承知だ。ユーザーの仕事を仕様決定とかにフォーカスするため。」）：`aicoop.yaml` の `auto_approve`（`shared/src/config/schema.ts`・`templates/aicoop.yaml`）、自動の承認（`daemon/src/approvals/auto.ts`。2秒ごとの見回りは `daemon/start.ts`）、設定の画面の道（`settings/auto-approve.ts`・`api/routes/auto-approve.ts`、止めるのは state.db の止めた印 `db/auto-approve-stop.ts`（D-380）と `Settings.applyUnsigned`）、出したその場の承認（`org/service.ts` の `propose`・`holds/access.ts` の `requestAccess`）、知らせから外す（`relay/service.ts`・`notify/watch.ts`）、CEO の節と `get_status`（`shared/src/prompt.ts`・`gateway/ceo-tools.ts`）、承認アプリ（`components/AutoApprove.tsx`。設定の画面の欄と決めることの帯・一覧。自動の承認の1件は `screens/AutoApprovedScreen.tsx`）。受け入れは `approvals/auto.test.ts`・`settings/auto-approve.test.ts`・`api/routes/auto-approve.test.ts`・`daemon/auto-approve-acceptance.test.ts`・`daemon/org-auto-acceptance.test.ts`（D-378）・`holds/access.test.ts`・`gateway/hold-tools.test.ts`・`notify/watch.test.ts`・`run/execute-ceo.test.ts`・`settings/service.test.ts`・`shared/src/audit.test.ts`・`db/auto-approve-stop.test.ts`・`components/AutoApprove.test.tsx`・`screens/OrgProposal.test.tsx`・`screens/ToolPinScreen.test.tsx`。モックは `dev/mock-auto-approve.ts`（下の「承認を自動にする」）
  - [ ] オーナーの PC の本物の daemon と本物の Edge で、設定の画面からオンにして署名し、待っていた保留が送られること・決めることの帯と一覧・スマホの「止める」を確かめる
- [x] サービス定義の操作ごとに、読むか書くか（`access: read`・`access: write`）を必ず書く（設計書 5.2.3 の8、6.7、6.10 の E-013、5.15 の1・3・7の4、5.11 の3・7、5.4.3 の2、9.2、D-252〜D-255。2026-12-08 のオーナーの決定「CEOは構わない。それ以外は、readかwriteか明示しないとできないようにして。」）：`shared/src/service.ts` の操作の `access`（無い・ほかの値は E-013）と食い違いの確かめ（`github_permissions` の `write` と `access: read`、`access: read` と `PUT`・`PATCH`・`DELETE`）、`CompiledOperation.access`、組み込みの `services/*.yaml` の値、`GET /org` の `catalog.operations` と有効な許可の `access`（`org/view.ts`・`org/summary.ts`）、要約の ⚠ の「書く操作」、社員の指示の「種類：読む／書く」と CEO の組織の提案の決まりの1行（`prompt.ts`）、承認アプリの組織図・提案のカードの札「読む」「書く」と、上限・役職の許可の一覧・フォームの選択肢と説明（`lib/org.ts`・`OrgProposalCard.tsx`・`OrgScreen.tsx`・`OrgForms.tsx`）。CEO の承認の判定（`org/approval.ts`）は変えない。受け入れは `shared/src/service.test.ts`・`builtin-services.test.ts`・`config/validate.test.ts`・`org/org.test.ts`・`prompt.test.ts`・`approver/src/lib/org.test.ts`・`screens/OrgScreen.test.tsx`・`screens/OrgProposal.test.tsx`。読み直しの指摘から：要約の変更の項目の `access` と会話の右の詳細の「できる操作」の札（D-254 の5・6。`components/Desk.tsx`）、メソッドを上書きするヘッダーの値が実際のメソッドと違うリクエストは、どの操作にも当てずに断る（D-259。`operation.ts` の `judgedMethod`・`proxy/decide.ts`・`holds/replay.ts`。受け入れは `operation.test.ts`・`proxy/decide.test.ts`・`holds/replay.test.ts`）
  - [ ] オーナーの PC の本物の daemon と本物の Edge で、組織の画面の札・選択肢・説明と、会話の提案のカードの札の見え方を確かめる（RW-7）
- [x] CLI の社員のセッション：`aicoop chat <社員ID> --sessions`・`aicoop chat <会話ID> ["<発言>"]`・`aicoop chat <社員ID> --fork <スレッド> "<発言>"`（設計書 5.17 の14の10・9.1、D-256〜D-258。2026-12-08 のオーナーの決定「できるようにして」）：`commands/chat.ts`・`registry.ts`、会話を作るときは最初の発言と1回で送る（`--new`・相手との会話がないときも）、新しいチャットの題（`shared/src/api.ts` の `newChatTitle`。承認アプリと同じもの）。受け入れは `commands/chat-sessions.test.ts`・`commands/chat.test.ts`・`approver-parity.test.ts`
  - [ ] オーナーの PC の本物の daemon と端末（Windows Terminal・WSL）で、`--sessions` の表の幅と、`--fork` の返事の流れを確かめる（CLS-7）
- [x] Strata などのローカルのモデルを社員の頭にする（設計書 5.4.9、5.1.4、5.11 の7、5.14 の4の7、5.15 の7の5、6.2、6.4、9.2、D-260〜D-267。2026-12-08 のオーナーの決定「claude codeだけじゃなく、strataで配信したモデルのAPIやcomfyUIなどのAPIを追加できるようにして」のうち、社員の頭にする案。ComfyUI などのほかの API は含めない）：`aicoop.yaml` の `model_endpoints` と役職の `endpoint`（`shared/config/schema.ts`・`validate.ts`。W-005・E-013）、頭の判定 `shared/brain.ts`、接続先の役職の Web 検索を外す `claudeToolsForBrain`、登録した内向きの宛先の判定 `shared/local-destination.ts`（D-267。`isBlockedAddressFor`・`localDestinationOf`・`isLocalNetworkAddress`）と箱の網の `NetworkPolicy.localDestinations`（box-gondolin・box-srt の proxy）・資格プロキシの判定と保留の再送（`proxy/decide.ts`・`holds/replay.ts`）、道具ゲートの `/model/v1/messages`・`/model/v1/messages/count_tokens` の中継（`gateway/model-relay.ts`・`model/endpoint.ts`）、実行で話す相手を替える環境変数・ログインと素通しを渡さない・利用枠を読まない（`run/execute.ts`・`managed-settings.ts`・`srt-command.ts`・`runtime-files.ts`）、セッションの頭（state.db の版15 の `sessions.brain`）、順番待ちの `usesClaude`（`shared/scheduler.ts`・`scheduler/scheduler.ts`）とログインなしで話せる会話（`conversations/service.ts`）、CEO の提案の承認の判定と要約（`shared/org/approval.ts`・`summary.ts`・`scope.ts`・`parse.ts`・`render.ts`・`view.ts`。D-264）、`GET /model-endpoints`・`POST /model-endpoints/changes`・`POST /model-endpoints/{id}/check`（`model/service.ts`・`api/routes/model-endpoints.ts`）、`aicoop check` と準備の画面の確かめ（`setup/readiness.ts`・`setup/service.ts`・`cli/readiness.ts`）、承認アプリの設定の画面の「モデルの接続先」（`components/ModelEndpointsSettings.tsx`）と役職のフォームの「頭（考えるモデル）」・組織の画面の「頭：…」（`OrgForms.tsx`・`OrgScreen.tsx`・`lib/org.ts`）、雛形の `aicoop.yaml` の書き方の例。受け入れは `run/execute-endpoint.test.ts`・`gateway/model-relay.test.ts`・`model/endpoint.test.ts`・`model/service.test.ts`・`api/routes/model-endpoints.test.ts`・`setup/readiness.test.ts`・`daemon/org-acceptance.test.ts`・`shared/local-destination.test.ts`・`shared/brain.test.ts`・`org/approval.test.ts`・box の `proxy.test.ts`・`components/ModelEndpointsSettings.test.tsx`・`screens/OrgScreen.test.tsx`。偽の接続先は `testing/fake-model-endpoint.ts`、モックは `dev/mock-model-endpoints.ts`
  - [ ] 本物の箱（vm・srt）と本物の Claude Code で、偽の Anthropic 互換のサーバーを接続先にして、道具ゲートの中継を通って答えが返ること・箱から Anthropic へ届かないことを確かめる（LM-12）
  - [ ] オーナーの PC の本物の daemon と本物の Strata（か Ollama・vLLM）で、接続先の頭の社員に仕事をさせ、道具の呼び出しが通るかを確かめる（LM-12。D-261 の相性）
  - [ ] オーナーの PC の本物の Edge で、設定の画面の「モデルの接続先」と役職のフォームの頭の欄の見え方を確かめる（LM-12）
- [x] 画面から HTTP の API（サービス定義）を登録し、役職ごとに付け外しする（設計書 5.2.1・5.2.3 の9・5.2.4 の1・5.2.6 の1・5.1.4・5.12 の11・5.14 の4の8・6.7・6.10 の E-011・E-013・9.2・10.2、D-268〜D-274。2026-12-08 のオーナーの決定「claude codeだけじゃなく、strataで配信したモデルのAPIやcomfyUIなどのAPIを追加できるようにして」のうち、ComfyUI などのほかの API の部分）：サービス定義の `name`・`port`・`scheme`・`network`（`shared/service.ts`。E-011 を広げ、E-013 で宛先の組み合わせを確かめる）、操作の特定の scheme とポート（`shared/operation.ts`）、ローカルの網のサービスの宛先を使ってよい社員の実行にだけ渡す `localDestinationsOf`・`localDestinationsFor`（`shared/config/company.ts`。`run/execute.ts`・`holds/replay.ts` の `memberLocalDestinations`・`daemon/start.ts`）、登録した宛先はローカルの網のアドレスにだけ届く `isBlockedAddressFor`（`shared/local-destination.ts`。D-271）、http の鍵（`BoxSecret.allowHttp`・box-srt の `proxy.ts`・`secrets/issue.ts`・`proxy/decide.ts`。D-272）、保留の URL の既定でないポート（`holds/hold-file.ts`）、社員への指示の宛先の形（`shared/prompt.ts`）、サービスの出どころ `CompanyConfig.serviceOrigins`（`shared/config/validate.ts`）、フォームとファイル（`shared/service-form.ts`）・API の形とひな形（`shared/api-services.ts` の `SERVICE_TEMPLATES`。D-273）、`GET /services`・`POST /services/changes`（`services/service.ts`・`api/routes/services.ts`）、承認アプリの設定の画面の「サービス（HTTP の API）」（`components/ServicesSettings.tsx`）とホストの道具の画面の違いの説明（D-274）。受け入れは `shared/service.test.ts`・`service-form.test.ts`・`operation.test.ts`・`local-destination.test.ts`・`config/company.test.ts`・`config/validate.test.ts`・`prompt.test.ts`・box-srt の `proxy.test.ts`・`proxy/decide.test.ts`・`holds/replay.test.ts`・`run/execute-srt.test.ts`・`services/service.test.ts`・`api/routes/services.test.ts`・`components/ServicesSettings.test.tsx`・`screens/HostToolsScreen.test.tsx`。モックは `dev/mock-services.ts`
  - [ ] 本物の srt の箱と、偽の HTTP のサーバー（ComfyUI の代わり）を 127.0.0.1 の決めたポートに置き、許可のある社員だけが届き・許可のない社員は届かないこと、http の鍵が置き換わることを確かめる（SV-10）
  - [ ] 本物の vm の箱（Gondolin）で、LAN のアドレスで登録したサービスに届くこと・http の仮の札が置き換わること・127.0.0.1 のサービスには届かないことを確かめる（SV-10）
  - [ ] オーナーの PC の本物の daemon と本物の Edge と本物の ComfyUI で、ひな形から登録し、画像担当の社員がワークフローを送って結果を取れることと、画面の見え方を確かめる（SV-10）
- [x] 社員の要望（ハーネスへの要望）を集め、CEO がときどき見直す（設計書 5.20・5.3.3・5.4.3 の2・5.8 の4 (15)・5.11 の3・6.2・7.2・9.2、D-282〜D-289。2026-12-08 のオーナーの依頼「各セッションに、使うごとにハーネスを進化させて欲しいから『こんなことができたらいいな』を100文字以内で毎回フィードバックさせてまとめ、たまにCEOが見にいくようにして。」）：要望の数え方と伏せ字（`shared/wish.ts`）、`aicoop.yaml` の `wishes`（`shared/config/schema.ts`）、指示の1行と CEO の見直しの決まり（`shared/prompt.ts`）、`report_result` の `wish`（`gateway/report-result.ts`・`gateway/server.ts`）、`send_wish`・`list_wishes`（`gateway/wish-tools.ts`）、実行の中の記録（`run/execute.ts`）、state.db の版17 の `wishes`・`wish_reviews`（`db/migrations.ts`・`db/wishes.ts`）、見直しの起こし方と画面の中身（`wishes/service.ts`・`daemon/start.ts`）、`GET /wishes`・`POST /wishes/review`・`POST /wishes/settings`（`api/routes/wishes.ts`）、通知（`notify/watch.ts`）、`upsertYamlTopMap`（`shared/org/yaml-edit.ts`）、承認アプリの「要望」の画面（`screens/WishesScreen.tsx`）。受け入れは `shared/wish.test.ts`・`config/schema.test.ts`・`prompt.test.ts`・`org/yaml-edit.test.ts`・`db/wishes.test.ts`・`db/open.test.ts`・`gateway/wish-tools.test.ts`・`gateway/server.test.ts`・`run/execute-wish.test.ts`・`wishes/service.test.ts`・`api/routes/wishes.test.ts`・`notify/watch.test.ts`・`screens/WishesScreen.test.tsx`・`lib/router.test.ts`
  - [ ] オーナーの PC の本物の daemon と本物の Claude Code で、仕事の `wish` と会話の `send_wish` が記録され、CEO の見直しのタスクが `list_wishes` を読んでまとめを書くことを確かめる（HW-11）
  - [ ] オーナーの PC の本物の Edge で、「要望」の画面の見え方を確かめる（HW-11）
- [x] 「決めること」の画面（設計書 5.8 の4 (1)・5.8 の7の2・5.8 の10の2・5.8 の14・9.2、D-330〜D-339。2026-12-10 のオーナーの依頼「社長として、自分が決めること・承認することだけを集めたタブを作って」）：承認待ちの一覧（`#/pending`）を「決めること」に改めた（`screens/PendingScreen.tsx`）。並べ方は `lib/decisions.ts` の `buildDecisions`（BoardProvider の `decisions`・`decisionCount`）、行から決める小さな形は `components/ApprovalPanel.tsx` の `compact`、作業ツリーの行は `components/WorktreeRow.tsx`（ホームの対応待ちと同じ。`lib/board.ts` の `worktree`）、ナビゲーションの名前と件数（`App.tsx`）、サイドバーの「決めること」（`components/Desk.tsx`）。作業ツリーの手当ての一覧 `GET /decisions/worktrees`（`daemon/src/decisions/worktrees.ts`・`api/routes/decisions.ts`、型は `shared/src/api-decisions.ts`）。state.db は変えていない。受け入れは `lib/decisions.test.ts`・`lib/board.test.ts`・`screens/PendingScreen.test.tsx`・`screens/HomeScreen.test.tsx`・`components/Desk.test.tsx`・`decisions/worktrees.test.ts`・`api/routes/decisions.test.ts`。モックは `dev/mock.ts`（作業ツリー・資格）と `dev/mock-chat.ts`（W-002 の組織の提案）
  - [ ] オーナーの PC の本物の Edge とスマホで、「決めること」の見え方と、行からの承認（パスキーあり・なし）を確かめる（OD-5）
- [x] 全体図：会社の構造といまの動きを1枚の図にする（設計書 5.8 の15・5.8 の4 (16)・5.8 の10の1・10の2・5.15、D-320〜D-329。2026-12-10 のオーナーの依頼「Supabase のスキーマの図のように会社の構造を自動で図にし、それぞれが動いているか、だれがだれに何を頼んでいるかを出して」）：道 `#/overview`（`lib/router.ts`）、ナビゲーション（狭い画面は「ホーム」の次。PC だけ。`App.tsx`）とサイドバーの「ホーム」の下（`components/Desk.tsx`・`icons.tsx` の `overview`）、図の中身（札・社員の状態・やりとりの線。`lib/overview.ts`）、並べ方と動かし方（`lib/overview-layout.ts`）、SVG の図（`components/OverviewMap.tsx`）、画面（`screens/OverviewScreen.tsx`）、`listTickets` の状態と件数の絞り込み（`api/client.ts`）、見た目（`styles.css` の `.ov-*`）、`?mock` の見本（`dev/mock-overview.ts`。部署・社員・終わっていないタスク・順番待ちを足した）。新しい API と state.db の変更はない。受け入れは `lib/overview.test.ts`・`lib/overview-layout.test.ts`・`screens/OverviewScreen.test.tsx`・`lib/router.test.ts`・`api/client.test.ts`・`screens/marks.test.tsx`
  - [ ] オーナーの PC の本物の Edge と本物の daemon で、部署・社員が多いときの全体図の見え方（線の重なり・線の札の位置・暗い表示）と、ホイール・ドラッグ・Ctrl＋ホイールの動かし方を確かめる（OV-8）

### この先（設計書 14章）

- [ ] P3：中継・スマホの端末の登録・プッシュ通知・`github` トリガー・上流MCP・道具の説明文の固定・スキル
  - [x] `github` トリガー（5.5.1・5.5.2・D-40。GH-1〜）：署名・送り直し・イベント・filter を確かめてタスクにする `handleGithubWebhook`。中継の受け口からつなぐのは中継の作業
  - [x] 上流MCP（5.3.4・D-41。UM-1〜）・道具の説明文の固定（5.3.5・D-42。PIN-1〜）：daemon の側（上流へのクライアント・役職の tools・監査ログ・tool_pins・承認の対象 tool_pin・`GET /tool-pins`・OS の通知）
  - [x] 承認アプリの、説明文が変わった道具の承認待ち・ホームの判断待ち・詳細と承認（PIN-4〜PIN-6）
  - [x] スキル（5.3.6。SK-1〜）：役職の skills だけを実行ごとに複製し、読み取り専用でマウントする（P1 の R-15 で作ったもの）。ハードリンクも渡さないようにした
  - [x] 中継（`packages/relay`：Hono・Durable Objects の Worker と、同じ中身を Node.js で動かすもの）、端末どうしの暗号（`shared/relay`）、Web Push（V-11、D-35・D-36）
  - [x] スマホの端末の登録（`aicoop pair`・QR コード）・スマホからの承認（中継の `rpc_request`）・プッシュ通知の頼み（`push_hint`）・`aicoop relay register`・`relay status`・承認アプリのスマホの形（D-37〜D-39）
  - [x] P3 の完了条件の S-1 をスマホからの承認で通す（`daemon/p3-acceptance.test.ts`。中継は 127.0.0.1 の Node.js、プッシュのサービスは偽物）
  - [x] 中継から来た GitHub の Webhook を、そのまま `handleGithubWebhook`（D-40）に渡す。P3 の完了条件の S-2 をスマホからの承認で通す（`daemon/p3-acceptance.test.ts`）
  - [ ] 本物の Cloudflare（`wrangler deploy`）・本物のスマホ（iPhone・Android のパスキーと Web Push）・本物のプッシュのサービスで確かめる（RL-13）
- [ ] P4：依頼票・CEO（`none`）・ホストの道具（ComfyUI）・`srt` の箱
  - [x] CEO の土台（設計書 5.11、D-33）：箱なしの実行、`assign_task`・`get_status`・`read_task_result`、`POST /ceo/messages`・`aicoop ceo`・承認アプリの「CEOに頼む」
  - [x] 依頼票（5.6、D-45・D-46。TK-1〜）：`request_department`、部長のレビュー（`review_decision` の `assign_to`）、トリガー `ticket`、`/work/inbox/<ticket_id>/` への複製、`reply_as: task`、スレッド、`GET /tickets` と承認アプリの稼働状況
  - [x] ホストの道具（5.12、D-47〜D-49。HT-1〜）：`host_tools.yaml` の ComfyUI の起動前の確認・起動・停止、CEO の `start_host_tool`・`stop_host_tool`、`get_status` の `host_tools`、オーナーの `POST /host-tools/{id}/start|stop`・`aicoop host-tool start|stop <id>`・承認アプリの (7)、`generate_image`（プリセット → `/work/images/<task_id>/`）、`host_tool_not_running` → `blocked_host_tool` → CEO のタスク → 起動で再開
  - [ ] 本物の ComfyUI（GPU）で `generate_image` を確かめる（HT-11）
  - [x] P4 の完了条件 S-3・S-6 を本物の daemon で通す受け入れテスト（`daemon/p4-acceptance.test.ts`。偽の claude・偽の CEO・偽の ComfyUI・偽の SNS・ソフトウェアのパスキー）。デザイン部は設計書の例と同じ srt（P4-1）
  - [x] P4 の完了条件の残り：`srt` の箱と V-5。S-3 のデザイン部を srt にして通し直した（P4-1）
  - [x] `srt` の箱（`packages/box-srt`、D-50〜D-52。SR-1〜）：sandbox-runtime 0.0.83 の `srt` で、ホストの Claude Code を包む。daemon の既定のドライバー（Linux・macOS）。V-5 は WSL2（Ubuntu 26.04）で確かめた（届く。D-52）。CI の `srt integration`
  - [x] 部署の箱の既定を `srt` にし、`srt` の箱にも資格プロキシ（箱ごとの HTTP プロキシ、TLS を開いて判定・仮の札の置き換え）を付けた（D-53〜D-55。SR-11〜）
  - [x] `srt` の箱の読み取りを、既定で禁止して要るものだけ許す（D-56。SR-14。セキュリティレビューの H-4）。WSL2 で `/mnt/c` が読めなくなったことを確かめた
  - [ ] 本物の git・gh・curl で、`srt` の箱から資格プロキシ越しに本物の GitHub に届くことを確かめる（SR-12）
  - [ ] macOS（Seatbelt）で `srt` の箱と V-5 を確かめる（SR-9）
  - [ ] 本物のログインの Claude Code を `srt` の箱で動かし、仕事をさせて確かめる（SR-9）
  - [ ] V-8 の CEO の分：本物の Claude Code で、`--settings` の `permissions.deny` と `--allowedTools` が効き、道具ゲートの道具しか使えないことを確かめる（CE-3）
  - [x] 組織の変更（設計書 5.15 の2〜4、D-65。`shared/org/`。部長の採用・解雇・担当の変更とトリガーのフォームはまだ（D-97 の3）。2026-11-29 にオーナーが決定）：`shared` に変更の型と確かめ（対象にできない社員・部署・役職、雇えない ID、トリガーの参照、受け手）、変更を重ねた設定と要約（有効な許可の前後・新しく出る警告）。`members.yaml`・`groups.yaml` の、変える項目だけの書き換え（`setup/yaml-edit.ts` と同じ考え）。書いたあとの片付け（タスクの取り消し・保留と申請の却下・一時権限の期限切れ・セッションの削除）
  - [x] CEO の組織の提案（設計書 5.11 の7、D-64・D-65・D-96・D-98。`daemon/org/service.ts`。OS の通知とホームの判断待ち・get_status の提案は D-119・D-120 で足した）：`propose_org_change`、`org_proposals`（state.db の版を上げる）、承認の対象 `org_change`（PC のブラウザだけ。中継は 404）、承認のときの要約の作り直しと `stale`、期限切れ、CEO への知らせのタスク、`get_status` の役職・雇えるか・提案、雛形の `prompts/roles/ceo.md`、OS の通知とホームの判断待ち
  - [x] 組織の画面（設計書 5.15、D-66・D-116〜D-120）：`#/org`（組織図と有効な許可・警告、役職、トリガー（読むだけ）、承認を待つ提案と最近決めた提案）、`#/org/proposals/<ID>`（提案のカード）、オーナーのフォーム（社員の採用・異動と変更・解雇、部署・役職の作る・変える・消す。1回に1つの変更、組織の要約と差分を見て承認。`screens/OrgForms.tsx`）。ホーム・承認待ち・サイドバーの判断待ちと、OS の通知に提案を数える。CEO の `get_status` に `org_proposals`。モック（`?mock`）に組織と、社長室の会話の提案
    - [ ] S-8 を本物の daemon で通す受け入れテスト（偽の CEO）。承認アプリの画面は、本物の daemon とオーナーの Edge でまだ確かめていない
    - [x] 部署・役職・トリガーのフォーム（設計書 5.15 の7、D-73・D-126〜D-134。2026-11-29 にオーナーが決定、2026-12-01 に「作って」）。部署・役職の変更は D-96・D-118 のものを使い、部長（`hire`・`update` の `manages`、`fire`）とトリガー（`trigger_create`・`trigger_update`・`trigger_delete`）を同じ変更の型と承認の流れに足した（`shared/org/`、`daemon/org/reroute.ts`、`GET /org/cron`、`screens/OrgMoreForms.tsx`）。部署の部屋の会話は消すのを止めず、残ることを案内する（D-130。会話を消す #84 の D-168 に合わせた）
      - [ ] 本物の daemon とオーナーの Edge で、トリガー・部長のフォームを通して確かめる（OF-10）
      - 内訳：部署・役職・トリガーの変更の型と確かめ（消せないもの・参照されているもの・E-005・E-007・E-013・E-014）、許可の欄（サービスの操作・パスのパラメーターの glob・`mode`・タグ・「⚠ 制限なし」）、影響を受ける社員ごとの有効な許可の前後の要約、`groups.yaml`・`roles.yaml`・`triggers.yaml` の変える項目だけの書き換え（足す・消す）、`GET /org` のフォームの選択肢、cron の次の3回の時刻、部長の雇用・解雇・担当の変更とレビュー待ちの回し直し、`vm` の `packages` を変えたときのイメージの案内
- [ ] P5：CLI と同じことを画面で（設計書 5.16、D-63・D-67〜D-72。2026-11-29 にオーナーが決定）
  - [x] 止める・起動し直す・読み直す（5.16 の2、D-67・D-74〜D-76・D-111〜D-114）：`POST /reload` を PC のブラウザのセッションからも受ける、`POST /restart`（設定のエラーなら止めない。`aicoop daemon` が `aicoop start` と同じ形で新しい制御サーバーを起こす `relauncher`）と `runtime/restart-login.json`（`daemon/restart-login.ts`）、監査ログ `daemon.restart`、設定の画面の「制御サーバー」の3つのボタンと、起動し直すあいだの画面（`components/RestartServer.tsx`）。モックは `dev/mock-control.ts`
    - [ ] オーナーの PC（WSL2）で、設定の画面の「起動し直す」で新しい制御サーバーが裏で起き、画面がつなぎ直してログインし直すことを確かめる（RS-6）
  - [x] 修理モード（5.16 の3、D-68・D-135〜D-139）：エラーのある設定で起動する（`daemon/repair.ts`・`startDaemon` の `activate`）、受ける道を絞る（`api/repair.ts`。ほかは 503 `repair_mode`）、直して読み直したら起動し直さずに動き始める、修理モードの設定の変更はエラーが残っても書ける、E-008 を直すボタン（`POST /repair/secrets-permission`）、`aicoop daemon`・`start`・`open`・`status` の表示、承認アプリのどの画面にも出す知らせと修理の画面（`components/Repair.tsx`・`lib/repair.tsx`）。モックは `?mock=repair`（`dev/mock-repair.ts`）
    - [ ] オーナーの PC（WSL2）で、設定を壊してランチャー・自動起動から開き、画面から直して動き始めることを確かめる（RM-7）
  - [x] 実行の記録と監査ログの確かめ（5.16 の4・5、D-69・D-140〜D-144。LG-15〜）：`GET /tasks/{id}/log`（整形は `@aicoop/shared/display` に移し、CLI と同じものを使う）、`POST /audit/verify`、タスクの詳細の「実行の記録」（`components/TaskLog.tsx`）と記録の画面の「つながりを確かめる」。スマホ（中継）からも読める（`daemon/p3-acceptance.test.ts`）。モックは `dev/mock-log.ts`
    - [ ] オーナーの PC の本物の daemon と本物の Claude Code の記録で、タスクの詳細に記録が流れることを確かめる
  - [x] 端末と中継（5.16 の6、D-70・D-145〜D-149。PD-1〜）：`/pairing/local`・`/pairing/relay`・`/relay` の道を PC のブラウザのセッションからも受ける（中継は 404）、承認アプリの中で作る QR コード（`lib/qr.ts`・`components/QrCode.tsx`）、確認コードの「同じ」・「違う」・「やめる」、このPCのパスキーの登録、中継の登録と状態（`components/PairingPanel.tsx`・`RelayPanel.tsx`、端末の画面）。モックは `dev/mock-pairing.ts`
    - [ ] 本物の daemon・本物の中継・本物のスマホで、端末の画面の QR コードを読んで登録できることを確かめる（PD-6）
  - [x] 箱のイメージの部署と版（5.16 の7、D-71・D-150）：`POST /images/build` の `{group?, claude_version?}`（packages のある vm の部署と、`2.1.3` の形の版だけ）、`GET /setup` の `image_groups`、準備の画面の「作るイメージ」と「Claude Code の版」。CLI の子のプロセスに `--group`・`--claude-version` を渡す
    - [ ] オーナーの PC（WSL2）で、準備の画面から部署を選んでイメージを作り直すことを確かめる（UI2-6）
  - [x] 設定の画面のスキル・プリセット・ファイルの削除（5.14 の4、D-72・D-151〜D-153）：`CONFIG_FILE_PATH_PATTERN` を広げる（`skills/<スキル>/` のテキストのファイル・`host_tools/comfyui/presets/*.json`）、変更の `{ path, delete: true, base_sha256 }`、要約の `after_sha256: null` と `+++ /dev/null` の差分、`loadConfig` の `removed`、必須のファイルは修理モードでも消せない、プリセットは JSON だけ。画面の「このファイルを消す変更を作る」
  - [x] 9.1 の表の「承認アプリでの同じ操作」がすべてあることを、コマンドの一覧（`cli/src/registry.ts`）から確かめるテスト（5.16 の受け入れ条件、D-155。`cli/src/approver-parity.test.ts`）。D-69・D-70 の行（`logs`・`audit verify`・`pair`・`relay register`・`relay status`）も、マージ済みの画面（#87・#88）を実物どおりに確かめる。9.1 の表で承認アプリの同じ操作が足りないコマンドは見つからなかった
  - [x] 不具合：Claude にログインしていないのに、右の詳細で CEO が「動かせます」と出る（D-154）。会話の相手の一覧と参加者の `runnable` に Claude のログインを入れ、`setup_step: "claude"` で準備の画面へ案内する。モックは `?mock=nologin`
- [ ] 本物のログインで仕事をさせての確かめ：V-1 の3、V-4 の仕事中のメモリ、V-7、V-8 のプラグイン・フックの禁止、V-13（`--plugin-dir` のプラグイン。D-223）

## 設計書に記録が必要な決定（未記録）

実装の途中で、設計書に書かれていない判断が必要になったもの。オーナーが決めたら第18章に追記し、本文を直してから、ここから消す。迷ったものは、どれも拒否側（許可が広がらない側）に倒してある。

### 最初の一歩（ルールの判定）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| 1 | 解釈が分かれるパス（`.`・`..` の区切り、`%2e`・`%2f`・`%5c`、`\`、制御文字）の扱い | どの操作にも一致させない → `deny`（`no_operation`） | 外のサーバーがパスを正規化すると、判定したものと違うリソースに届く（例：`/repos/myorg/app/../../other/secret`）。P-3 |
| 2 | `web.read` の `*` が、ループバック・プライベート・リンクローカルのアドレスを含むか | 含まない。vm の箱のドライバーが、名前解決のあとのアドレスで塞ぐ（C-6） | 箱から制御サーバーのAPI・ComfyUI・LAN・クラウドのメタデータへ届かないように |
| 3 | 許可項目がパラメーターを制限しているのに、その操作のパスにそのパラメーターがない | 一致しない → `deny`。設定の検証でも E-001（A-14） | 拒否側に倒す（P-3） |
| 4 | パラメーターの glob の大文字・小文字 | 区別する | GitHub の owner/repo は大文字・小文字を区別しないが、区別しても拒否側に倒れるだけで許可は広がらない |
| 5 | HTTPメソッドの大文字・小文字 | 区別する（`get` は `GET` に一致しない） | 拒否側に倒す |
| 6 | 設定の誤りのメッセージの言語 | zod の日本語ロケール＋独自の日本語（A-1） | 11.7 |

### 土台・境界（PR #1・#5・#6）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| M-1 | `BoxSpec` に `secrets: BoxSecret[]`（環境変数名・宛先・本物の値）と `image?` を足す | 足した | 5.2.1 は「本物の資格を Gondolin の秘密情報の機能に渡す」としているが、4.4 の型に渡し口がない。`env` には仮の札だけを入れる |
| M-2 | `ProxiedRequest`・`ProxyDecision` の形 | `forward` か `respond`（ステータス・ヘッダー・本文） | daemon を Gondolin に依存させない |
| M-3 | home の決め方 | 環境変数 `AICOOP_HOME`、なければ `~/.aicoop` | テストや、複数の会社を試すときに場所を変えたい |
| M-4 | `secrets.json` の形 | `{"version":1,"secrets":{"<id>":{"kind","value","updated_at"}}}` | 5.2.8 に形の決めがない |
| M-5 | ローカルAPI に足したもの | `POST /reload`、`POST /shutdown`、`runtime/daemon.json`（pid・ポート） | 9.1 の `aicoop reload`・`aicoop stop` を API で行う（Windows でもシグナルに頼らず止められる） |
| M-6 | better-sqlite3 のインストールスクリプト | 動かさない（同梱のビルド済みファイルを使う） | Visual Studio の無い Windows で `pnpm install` が失敗する |

### 設定の読み込みと検証（PR #3）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| A-1 | 設定の誤りのメッセージの言語（development.md #6） | `z.locales.ja()` を読むたびに渡す（`z.config()` で全体は切り替えない）＋よく出る誤りは独自の日本語 | 11.7。同じプロセスでほかに zod を使うものへ影響させない |
| A-2 | ID の先頭のハイフン | 許さない（`^[a-z0-9][a-z0-9-]{0,39}$`） | `aicoop run -x` のようにオプションと取り違える |
| A-3 | トリガー・上流MCP・資格の ID の形 | 社員IDと同じ規則 | 6.6・6.8 に定めがない |
| A-4 | CEO が0人 | 許す | CEO は P4 |
| A-5 | E-002 の範囲 | `box: none` を部署 `ceo` 以外に使う、部署 `ceo` が `box: none` でない、も E-002 | 5.1.2 の表「CEOだけ」、5.11 の1 |
| A-6 | E-003 の判定 | 役職の `allow` が空でない、で判定。さらに `srt` の部署の `ceiling` が空でないことも E-003 | 一時権限は ceiling で効くので、ceiling が空でないと実行中に操作が足せてしまう |
| A-7 | E-004 の追加 | `manages` に `executives`・`ceo` は書けない（E-004）。`manager` 以外の `manages` は E-013 | 拒否側に倒す |
| A-8 | E-012 | `executives` が `box: vm` でなければ、部長がいなくてもエラー | 本文の「または」を独立した条件と読んだ |
| A-9 | `humans.intake_member` の確かめ方 | 書いたとき、または人間の社員がいるときだけ E-001 を見る | 既定の `ceo` は P4 までいないので、P1 の会社が必ず E-001 になってしまう |
| A-10 | `daemon.home` の既定 | 書かなければ「実際に読んでいる home」。書けば `~` を展開して比べる | 既定を `~/.aicoop` 固定にすると、ほかの場所の home では必ず E-013 になる |
| A-11 | 必須のファイルがないときのコード | E-013 | 6.10 に当てはまる ID がない |
| A-12 | プロンプトの md がないときのコード | E-001（`company.md` も） | 5.4.3 の必須のファイルを参照しているとみなした |
| A-13 | スキル | `skills/<name>/` がなければ E-001 | 6.10 の E-001 の列挙にはないが、存在しないものの参照 |
| A-14 | 許可項目の `params` | 操作のパスにないパラメーター名は E-001 | 打ち間違い（`repos`）で許可が黙って効かなくなる（判定は #3 のとおり deny のまま） |
| A-15 | `anthropic_passthrough_hosts` | サービスの `hosts` と重なれば E-013。空・`*`・URL も E-013 | 素通しした宛先はルールの判定を通らない |
| A-16 | `timezone` の「IANA形式」 | `Area/Location`（3つまで）か `UTC` だけ。`JST`・`Japan`・`+09:00`・小文字は E-013 | 実行環境が受け付けても IANA の正式な名前でないものは拒否側に |
| A-17 | cron式 | 5項目だけ（秒つきの6項目・`@daily` は E-007）。一度も起きない式（2月31日など）も E-007 | 6.6「5項目のcron式」 |
| A-18 | `enabled: false` のトリガー | これも検証する | 有効にしたときに初めて壊れないように |
| A-19 | github トリガーのテンプレート | 受けるイベントのすべてで使える変数だけ。`*` の変数は `thread` に使えない。`cron` では `{{}}` を使えない。組にならない `{{`・`}}` は E-013 | 外の人がスレッドを選べないようにする。値が決まらない変数を残さない |
| A-20 | `on_hold_resolved` の `task`・`thread` | 書けない（E-013） | 6.6 で固定。書いても効かないものを書かせない |
| A-21 | トリガーの `id` の重なり | E-013 | 6.6「一意」 |
| A-22 | URL の scheme | `relay.url` は https だけ。`mcp_servers` の `url` は https か、ループバックの http。`host_tools` の `health` はループバックの http。`runtimes.local_llm` は http・https | 資格・承認を載せる通信を平文で外へ出さない |
| A-23 | 役職・社員の `prompt` | `prompts/` からの相対パスの `.md` だけ。`..`・絶対パス・`\`・`:`・`~` は E-013 | `prompts/` の外を箱の中に書き出させない |
| A-24 | `prompts/` の中のシンボリックリンク | E-013 | `secrets.json` などを指して、箱の中に持ち込ませない |
| A-25 | `groups.packages` | Alpine のパッケージ名の形だけ（`-` で始まる値・空白は E-013） | `apk add` に渡る |
| A-26 | `roles.model` | `-` で始まる値は E-013 | `--model` に渡る |
| A-27 | `roles.tools` | `generate_image`・`<上流>.<道具>`・`<上流>.*` だけ。組み込み道具の名前（`assign_task` など）は E-013 | 組み込み道具は自動で付く。CEO の道具を書いて得られないように |
| A-28 | `generate_image` | `host_tools.yaml` に `comfyui` がなければ E-001 | ホストの道具の参照とみなした |
| A-29 | 6.9 の表がない部分 | `start`・`cwd`・`health`・`custom_nodes_dir` は必須。`stop` は `SIGTERM`・`SIGINT`・`SIGKILL`（既定 `SIGTERM`）、`start_timeout_seconds` は 1〜600（既定 120）、`allowed_custom_nodes` 既定 `[]`、`presets_dir` は任意 | 6.9 に表がない |
| A-30 | `mcp_servers.yaml` の `secret` / `daemon.port` | `secret` の既定は `null` / `port` は 1〜65535 | 表に既定・範囲がない |
| A-31 | `secrets.json` の権限 | `0600` と完全に一致しなければ E-008（`0400` もエラー）。ファイルがなければよい | 本文のとおり |
| A-32 | `.yml` のファイル | 読まずに E-013（`triggers.yml` など、`services/*.yml` も） | 名前の誤りで設定が黙って効かないのを防ぐ |
| A-33 | `home/services/` で同じ `id` が2つ | E-013 | どちらが効くか決まらない |
| A-34 | `company.id` | `c_` + ULID の形でなければ E-013 | 7.1 |
| A-35 | スキーマの誤りがあるとき | ファイルどうしの検証はしない（そこで止める） | 読めていないファイルを参照して、誤りが連鎖して出るのを防ぐ |
| A-36 | W-001・W-002・W-003 の数え方 | W-001 は（役職, 部署, 項目）ごと。W-002 は部署ごと・送る側の役職ごとに1つで、一時権限は数えない（設定の時点の有効な許可）。W-003 は循環（強連結成分）ごとに1つ | 同じ警告を何度も出さない |
| A-37 | 読んだ結果の `groups`・`roles`・`members`・`mcpServers` | プロトタイプを持たないオブジェクト | `constructor` は ID として正しい形なので、ふつうのオブジェクトだと「書いていない部署 constructor」を「ある」と取り違える（テストで確かめた不具合） |
| A-38 | 雛形の開発部 | `web.read` を入れない（W-002 を避けるため）。そのため `npm install` などはできない。コメントで理由と、足し方を書いた | 開発部はリポジトリ（社内のデータ）を読めるので、Web への GET で持ち出せる |
設計書の表記ゆれ：5.2.8 の1 は「6.10 の E-009」と書いているが、6.10 では `secrets.json` の権限は E-008。E-008 にした。

### ID・監査ログ・プロンプト・順番待ち・state.db（PR #4）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| B-1 | ID の ULID の形 | Crockford の base32 の大文字26文字、先頭は0〜7だけを認める。小文字・知らない接頭辞・`_` の数が違うものは ID ではない | 正規の形を1つにして、取り違えを防ぐ（拒否側） |
| B-2 | 監査ログの hash の内容（5.10 の2） | `prev_hash` + 正規化JSON `{seq, ts, actor, kind, subject, data}`（data は JSON として読んだ値）を UTF-8 で SHA-256、16進の小文字 | seq を入れて削除・入れ替えでつながりが切れるようにする |
| B-3 | data の保存の形 | 必ず正規化JSONで保存し、確かめるときに正規化JSONでなければ改ざんとみなす（`data_invalid`） | 同じ意味の別の書き方への書き換えも見逃さない |
| B-4 | checkpoint 行（5.10 の5） | 末尾に追記。`kind: checkpoint`、`actor: system`、`subject: audit_log`、data は `{from_seq, to_seq, last_hash, last_ts, cutoff, deleted_rows}` だけ。残った最初の行の prev_hash が GENESIS でなければ、`to_seq` = 最初の seq − 1 かつ `last_hash` = その prev_hash の checkpoint が要る。どの checkpoint も `to_seq` < 最初の seq、`last_ts` < `cutoff` ≤ checkpoint の時刻 − 30日、`deleted_rows` = to − from + 1 | 偽の checkpoint で、新しい行の削除や、消していない行の削除をごまかせないようにする |
| B-5 | 保存期間の削除の範囲 | 先頭から続く「cutoff より古い行」だけを消す。つながりが壊れていたら消さない | 改ざんの跡を checkpoint で隠さない |
| B-6 | audit_log の seq | AUTOINCREMENT。`sqlite_sequence` の最後の seq と比べて、末尾の削除を見つける（`last_seq_mismatch`）。消された seq は使い回さない | 鍵なしの連鎖では見つけられない末尾の削除を、素朴なものだけでも見つける |
| B-7 | audit_log の書き換えの禁止 | `BEFORE UPDATE` のトリガーで止める（削除は保存期間のために残す） | 追記だけ（5.10 の1）をコードの誤りからも守る |
| B-8 | task.state の data | `{from, to}` に、決まった理由の符号 `reason`（いまは `daemon_restart` だけ）を足せる。作ったときも `task.state`（`from: null` → `queued`）を書く。error の文章は書かない | 再起動での失敗を見分ける。自由な文章に資格が混ざらないようにする |
| B-9 | タスクの状態の変化（5.5.3 の図に足したもの） | `starting → queued`（8.6 の3）、`starting → failed`（箱の起動に失敗）、`starting`・`running`・`waiting_limit`・`blocked_host_tool → cancelled`（`aicoop cancel`。動いていれば止める） | 図だけでは、再起動・箱の起動の失敗・待っているタスクの取り消しができない |
| B-10 | report_result の記録 | `running` のときだけ書ける。2回目は上書き。summary は1〜4000文字（コードポイントで数える）。files は空でない文字列を50個まで | 5.3.3 の上限。パスが作業ディレクトリ以下かは道具ゲートで確かめる |
| B-11 | 拒否の応答の operation | 操作が決まらないときは JSON の `null`（文字列の `"null"` ではない）。ヘッダーは `X-Aicoop-Decision` と `Content-Type: application/json; charset=utf-8` | 5.2.5 の表の「null」を JSON の値として読んだ |
| B-12 | 外から来た文章の無害化（5.4.3 の4） | 改行を LF に、タブと改行以外の制御文字・書式文字（ゼロ幅・向きの上書き・タグ文字）を取り除く。山かっこに見える文字が（空白・見えない文字・空白に見える字をはさんで）重み3以上続くところは `&lt;`・`&gt;` に、「外から来た文章」（旧字体・互換漢字・間の空白を含む）は `〔囲みの印に似た文字列〕` に書き換える | 印をそのまま使い（設計書のとおり）、中の文章だけで抜けられないようにする。言い換えまでは見つけない |
| B-13 | タスク本文の形の細部（5.4.3 の3） | `## 保留の結果` は結果があるときだけ書く。背景が空なら「（なし）」。目的・完了の条件の続きの行は2文字字下げ。返し方に意味の説明を添える。外から来た文章でない部分の中の囲みの印も無害化する | 見出しの形を崩させない。本文の中の囲みを、組み立てる側が入れたものだけにする |
| B-14 | 保留の結果の中身 | 再送の応答の本文と、部長のコメントは外から来た文章として囲む | 応答は外のサービス、部長も外の文章を読む AI なので |
| B-15 | CLAUDE.md の細部（5.4.3 の1） | 任意の部分は空白だけでも省く。必須の部分は空でも見出しを残す。CRLF は LF にそろえる | Windows で書いた md でも同じ形にする |
| B-16 | 「使える道具とルール」の書き方 | 決して一致しない許可（範囲が空、その操作にないパラメーターの制限）は書かない。パラメーターは実際に効く範囲に縮めて書く。HTTP の形・資格の環境変数（仮の札）・タグの注意も書く。srt では `workDir` で `/work` を置き換える | AI社員が迷わず、実際に使える形で伝える |
| B-17 | 順番待ちの細部 | `none` の部署も同時に1つだけ（上限には数えない）。同じ優先度・同じ時刻なら ID の順。読めない時刻は最後。利用枠が `rejected` で再開予定時刻が分からない・読めないときは、止まったままにする | 5.1.3 を CEO にも当てはめる（セッションの取り合いを防ぐ）。拒否側 |
| B-18 | 列の NULL | 設計書で NULL と書いていない列は NOT NULL。ただし `runs.ended_at`・`end_reason`（終わるまで）、`devices.x25519_public_key`、`tool_pins.approved_at`・`approval_id`（初めて見せたときは承認なし）、`host_tool_state.pid`・`started_at`・`started_by` は NULL 可。`tasks.created_at`・`grants.created_at` は NOT NULL | 実際に値がない時期がある列だけを NULL にする |
| B-19 | state.db を開く条件 | 版の記録がないのに表があるデータベース、この aicoop より新しい版は、触らずにエラー。ファイルで WAL にできなければエラー | 知らないデータベースを書き換えない（拒否側） |
| B-20 | スレッド名・セッションID | 1〜200文字で、制御文字・書式文字・行区切りを含まない。社員ID・部署IDは 6.5 の形を書く前に確かめる | `--resume` の引数やプロンプトに入るので |
### vm の箱（Gondolin）（PR #2）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| C-1 | 仮の札の形 | Gondolin の `unique` 形式 `GONDOLIN_SECRET_<48桁の16進>` | 11.5 の伏せ字の例（`GONDOLIN_SECRET_****`）と同じ形。資格ごとに別の乱数 |
| C-2 | 仮の札を `hosts` 以外へ送ったとき | 置き換えないうえに、Gondolin が通信ごと `403`（text/plain）で止める | 5.2.1 は「置き換わらない（認証エラーになる）」。止める方が拒否側 |
| C-3 | 置き換えるヘッダー | `hosts` 宛てなら、どのヘッダーでも（サービス定義の `secret.header` に限らない） | Gondolin の仕様。`BoxSecret` に `header` がない。宛先は `hosts` で絞られている |
| C-4 | ドライバーが拒否するときの `reason` | 判定の例外・知らない形・不正な status は `proxy_error`。Host ヘッダーと宛先が食い違うものは `invalid_request`（判定に回さない） | 5.2.5 の deny の形で返す。判定したものと届くものを一致させる |
| C-5 | リダイレクト | Gondolin が箱の外で追う（最大10回）。毎回 `onRequest`（判定）を通る。判定の前に本物を仮の札に戻す | Gondolin の仕様。判定に本物を見せない |
| C-6 | 内部アドレス（未決 #2） | 名前解決のあとのアドレスで、`isBlockedAddress` の範囲を塞ぐ（判定が forward でも）。応答は Gondolin の `403`（text/plain） | 箱から制御サーバー・LAN・メタデータに届かないように。読めない値は塞ぐ |
| C-7 | WebSocket | 使わせない | 切り替えたあとの中身を判定できない（P-3） |
| C-8 | 素通し（`passthroughHosts`） | 443 番だけ。ワイルドカード・IP・ポートつき・大文字・`aicoop.internal`・`.internal`/`.local`/`.localhost`・資格の `hosts` と同じ名前は、箱を作らずに失敗 | 素通しは Gondolin がホストで名前解決して直接つなぎ、IP の判定をしない。資格の宛先を素通しにすると判定を通らない |
| C-9 | Gondolin のデバッグログ | `GONDOLIN_DEBUG` があっても出さない | 通信の URL などがログに出るのを防ぐ（11.5） |
| C-10 | 環境変数の名前の重なり | `BoxSpec.env`・`exec` の `env` に `secrets` と同じ名前があれば失敗 | 本物が紛れ込んで仮の札を上書きするのを防ぐ |
| C-11 | 箱の大きさの範囲 | 既定は 2048 MiB・2 CPU（5.1.6）。範囲は memoryMiB 128〜1048576、cpus 1〜256 | 不正な値で VM を作らない |
| C-12 | マウントできない箱の中のパス | `/`、`/data`（Gondolin の FUSE）、`/etc/gondolin`、`/proc`、`/sys`、`/dev`、`/run` とその下。`.`・`..`・空の区切り。ホストのパスは絶対パスのフォルダだけ | Gondolin とカーネルの場所を守る |
| C-13 | exec の終了コード | シグナルで止まったら 128 + シグナル。`kill`・`destroy` で待つのをやめたら 137 | `Promise<number>` で返すため |
| C-14 | kill のしかた | 箱の中で、動いている exec の PID とその子孫に TERM → 2秒後 KILL。止まらなければ 5 秒で待つのをやめる | Gondolin の exec の中断は、箱の中のプロセスを止めない |
| C-15 | イメージの置き場所 | `~/.aicoop/images/base/`、部署ごとは `~/.aicoop/images/groups/<group>/`。中に Gondolin の資産と `aicoop-image.json`（Claude Code の版と SHA-256、パッケージ）。作り直しは別の場所で組み立ててから入れ替える | 6.1 の一覧に `images/`（gitに入れない）を足す必要 |
| C-16 | Claude Code の取り方 | 公式インストーラーと同じ配布元の `latest`（版の指定もできる）の `linux-x64-musl`／`linux-arm64-musl` を、`manifest.json` の SHA-256 で確かめて `/usr/local/bin/claude` に置く。`claude install` は使わない | 公式のバイナリをそのまま使う（15.1 の1）。箱は使い捨てなので更新の仕組みは要らない |
| C-17 | イメージの環境変数 | `USE_BUILTIN_RIPGREP=0`、`DISABLE_AUTOUPDATER=1`、`GIT_TERMINAL_PROMPT=0` | musl 版は箱の中の rg を使う。版はイメージで決める。資格が足りないとき git が止まらない |
| C-18 | git の資格ヘルパーの範囲 | `/etc/gitconfig` の `[credential "https://github.com"]` だけ | github.com 以外に仮の札を出さない（出しても C-2 で止まる） |
6.1 の一覧に `images/`（gitに入れない）を足す必要がある（C-15）。

### 制御サーバー本体（PR #8）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| DM-1 | 二重起動の確かめ方 | `daemon.json` の pid が動いていれば断る。さらに起動の最初に `runtime/daemon.lock`（中身は pid、排他で作る）を取り、止めたら外す。持ち主の pid が動いていない古いものは消して起動する | `daemon.json` は待ち受けのあとに書くので、それより前に2つが同時に起動すると、片方の 8.6 の後始末が、もう片方の動いているタスクを failed にしてしまう |
| DM-2 | シグナルを受けるのはどちらか | daemon の側。`startDaemon` の `handleSignals: true` で SIGINT・SIGTERM を受けて `stop()` し、止まったら登録を外す。`aicoop daemon` は true を渡す（既定は false） | 止め方を `stop()` 1つにまとめる。テストや埋め込みで登録を残さない |
| DM-3 | API の HTTP ステータス | 上の「CLI に向けて」の表のとおり | `contract.ts` にはコードだけがある |
| DM-4 | 確かめる順 | Host → トークン → 本文の上限（64 KiB）→ 道。ない道も、トークンがなければ 401 | 道があるかを、トークンのない者に教えない |
| DM-5 | 許す Host | `127.0.0.1:<port>`・`localhost:<port>` だけ（大文字・小文字は区別しない）。ポートなし・別のポート・`[::1]` は 403 | 9.2 のとおり、拒否側 |
| DM-6 | トークンの形 | 32バイトの乱数の base64url（43文字）、`api_token` は改行なし。`Authorization` は `Bearer` と空白1つとトークン（512文字まで）だけを受ける | 形の揺れを受けない |
| DM-7 | `POST /tasks` の上限 | purpose・done_when は2000文字、context は32000文字。改行・タブ以外の制御文字は 400。知らないキーも 400。`Content-Type: application/json` でなければ 415 | 設計書に上限がない。拒否側 |
| DM-8 | CLI からの操作の監査ログの actor | `owner:cli`（手動のタスク・取り消し・読み直し） | 7.2 の actor は `owner:<device_id>` だが、CLI には端末IDがない。`api_token` を読めるのはPCのオーナー本人 |
| DM-9 | 手動・cron のタスクの `context_untrusted` | false | どちらもオーナーが書いた文章 |
| DM-10 | P1 で動かせる社員 | AI の社員で、動く部署（部長は役員室）の箱の種類にドライバーがあるもの（P1 は vm だけ。いまは vm・srt（Windows 以外）・CEO の none）。ドライバーのない箱・人間・設定にいない社員は、API では 422 `unknown_member`、cron では起こさない（ログに警告） | P1 の範囲で動かせないものを、作ってから失敗させない |
| DM-11 | `github`・`on_hold_resolved` のトリガー | 設定にあっても動かさず、`/status` の triggers では `enabled: false`（ログに警告）。動かせない社員の cron も同じ | `/status` の `enabled` を「この daemon が実際に起こすか」にそろえる |
| DM-12 | cron が遅れたとき | PCが眠っていたなどで遅れたら、遅れた回を1回だけ起こし、次は今より後の回。daemon が止まっていたあいだの回は起こさない | まとめて何度も起こさない |
| DM-13 | 同じ cron のタスクが重なったとき | 前のタスクが終わっていなくても、新しいタスクを作る（順番待ちに並ぶ） | 設計書に決めがない。黙って飛ばすと気づきにくい |
| DM-14 | 実行の記録がないのに starting・running のタスク | その部署は動いているものとして数え、次のタスクを入れない | 5.1.3 を守る側に倒す |
| DM-15 | `startRun` が例外を投げたとき | そのタスクを starting → failed（`error: start_failed`） | 同じ失敗を5秒ごとに繰り返さない |
| DM-16 | 止めるときの待ち | 実行が終わるのを最大60秒（`stopTimeoutMs`）待ち、過ぎたらログに残して閉じる | `aicoop stop` が終わらなくなるのを防ぐ |
| DM-17 | 読み直しで変えられないもの | `daemon.port` の変更は起動し直すまで効かない（ログに警告）。`company.id` が変わっていれば E-013 で読み直さない | 待ち受けは変えられない。`company.id` は「変えてはならない」（6.2） |
| DM-18 | `config.load` の subject | `company.id` | 何の設定かを表す ID |
| DM-19 | ログのファイル名 | `logs/daemon-YYYY-MM-DD.log`（`aicoop.yaml` の timezone の日付）、0600。11.5 の `daemon.log` を日付つきにした | 1日ごとの切り替えを名前で分かるように |
| DM-20 | ログで伏せるもの | キー（authorization・proxy-authorization・cookie・set-cookie・token・api_token・access_token・password・secret・secrets。1段目と2段目）の値、書き出す文字列の中の仮の札（`GONDOLIN_SECRET_****`）・Bearer/Basic/token の値・GitHub のトークンの形・`sk-ant-`・ローカルAPI のトークン | 11.5。資格がほかのキーに混ざっても出さない |
| DM-21 | 古いログの消し方 | daemon のログは名前の日付で、`logs/runs/*.jsonl` は最後に書いた時刻で、30日より前のものを、起動時と1日1回消す | 11.5 |
| DM-22 | 監査ログの保存期間の片付けが失敗したとき（つながりが壊れているなど） | 起動は続け、ログにエラーを残す | 改ざんの跡は消さない（B-5）。起動できなくすると、タスクの取り消しもできなくなる |
| DM-23 | `GET /holds` | `pending_manager`・`pending_owner` のものだけ、新しい順 | 承認を待っているものの一覧 |
| DM-24 | `runtime/` フォルダ | なければ 0700 で作る | `api_token` を置く |
| DM-25 | 取り消す前に終わったとき | `POST /tasks/{id}/cancel` は 409 `invalid_state`（状態つき） | 取り消せていないのに成功と見せない |

### 1件の実行（PR #9）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| R-1 | 資格の ID | サービスの ID と同じ（`github`・`gmail`）。Claude のログインは `anthropic` | 指示のとおり |
| R-2 | 資格の種類とサービスの組み合わせ | 登録した資格の `kind` で扱う。`static_token` はどのサービスにも使える（GitHub の fine-grained PAT など）。`github_app`・`google_oauth` は、サービス定義の `secret.kind` が同じときだけ。`anthropic_oauth` はサービスに使えない。合わなければ `failed` | 5.2.8 の表は種類ごとの扱いだけで、サービスとの組み合わせを決めていない |
| R-3 | GitHub App のトークンのリポジトリ | E(m) の github の項目の `repo` が、すべてワイルドカードなしの値で、同じ owner のときだけ名前で絞る。それ以外（制限のない項目・`*`・複数の owner）は絞らず、資格プロキシの判定で守る | インストールトークンは1つの owner のリポジトリしか名前で指定できない。指示のとおり |
| R-4 | 資格の発行に失敗したとき・未登録のとき | 発行の失敗（HTTP のエラー、通信できない）は `failed`（箱を起こさない）。未登録は渡さずに警告し、CLAUDE.md の「使える道具とルール」の最後に「登録されていない資格」の節を足す | 失敗したまま動かすと、原因の分からない認証エラーになる |
| R-5 | 準備の順番 | 道具ゲートを開く → 実行を作る → 掃除 → 資格 → ファイル → 箱 | `runs.gateway_port` が必須、隔離先 `.aicoop-quarantine/<run_id>/` に run_id が要る |
| R-6 | vm 以外の箱 | `srt` は D-50〜D-52 で作った（SR-1〜）。`none`（CEO）は D-33 で作った（CE-1〜） | 起動のしかたが違う（`none` で `--dangerously-skip-permissions` を付けてはならない。5.4.2、5.11） |
| R-7 | 資格プロキシのポートとプロトコル | 既定でないポート（https の 443、http の 80 以外）と、資格を使うサービスへの http は、どの操作にも当てない（`deny`・`no_operation`） | 5.2.4 はポートを見ない。平文で本物の資格を流さない |
| R-8 | 保留のファイルの形 | 1行目に `{"format":"aicoop-hold/1","method","url","headers","body_bytes"}` の JSON と改行、そのあとに本文。除くヘッダーは `authorization`・`proxy-authorization`・`cookie` と、その資格の `header` | 5.2.6 の1 に形の決めがない |
| R-9 | 保留の要約（P1） | `{kind, method, host, path, body_bytes}` だけ。5.7.1 の表の要約は P2 で作る | 部長のレビューは P2 |
| R-10 | 監査ログの対象と中身 | `proxy.decision`・`box.lifecycle`・`quarantine` の subject は run_id、`gateway.call` は task_id、`hold.state` は hold_id（by は `system`、actor は `member:<id>`）。`proxy.decision` のパスはクエリ・フラグメントを除き2048文字で切る。`quarantine` の paths は作業フォルダからの相対の元の名前 | 5.10 に subject の決めがない |
| R-11 | `report_result` を2回呼んだとき | あとのもので上書きする（どちらも受け付ける） | db の `recordTaskResult` と同じ |
| R-12 | `report_result` の `files` | `/work/...` と相対パスを受け、作業フォルダからの相対パス（`/` 区切り）にそろえ、重複は1つにして記録する。`..` を含むものはすべて不可（外に出なくても）。`\`・制御文字・リンク（とリンクを通るパス）は不可。ディレクトリは可。知らない引数は不可。タスクが動いていなければ `not_allowed` | 9.3 の `invalid_input` を拒否側で |
| R-13 | 道具ゲートの形 | セッションを持たない形（POST ごと）。GET は 405。`Origin` のあるリクエスト（ブラウザ）は 403。受け付ける Host は `aicoop.internal`・`aicoop.internal:80`・`127.0.0.1:<ポート>` | Claude Code がつなぎ直しても状態に左右されない。DNS リバインディングを防ぐ |
| R-14 | 掃除で足したもの | `projects/` の中のリンクとふつうでないファイル、`projects/<project>/memory/`（Claude Code が自動で読む指示ファイル）を消す。作業フォルダの直下は大文字・小文字を区別せずに探し、`CLAUDE.local.md` も隔離する。`.claude`・`projects`・`.claude.json` がリンクならリンクだけを消す（`projects` がリンクならセッションは引き継げない）。ホーム・作業フォルダそのものがリンクなら実行を止める。`.aicoop-quarantine` がリンクなら作り直す。移せなかったものは消す | 5.4.4 の目的（次の実行に仕掛けを残せない）を、リンクで回り道されないように |
| R-15 | スキルの複製 | ふつうのファイルとフォルダだけ。リンクは複製しない。無いスキルは警告して飛ばす | ホストのパスを指すリンクを箱へ持ち込まない |
| R-16 | 結果の決め方の優先 | 取り消し ＞ 時間切れ ＞ 報告あり（`done`）＞ 利用枠（`waiting_limit`）＞ 終了コード0（`done_without_report`）＞ `failed`。時間切れの前に報告していても `timeout`（要約は残る） | 5.5.5 の2 をそのまま読んだ |
| R-17 | 利用枠の見分け方 | `rate_limit_event` の最後の状態が `rejected`、または結果のエラーの文言（`usage limit`・`limit reached`・`hit your limit`）。再開予定時刻が分からないときは1時間後とみなし、`usage_state` にも書く。使用率は0〜1のときだけ記録 | 再開予定時刻が null のままだと、順番待ちが止まりっぱなしになる（`isUsageBlocked`） |
| R-18 | `cancel("daemon_stop")` の、Claude Code が動き出す前 | starting なら `queued` に戻す（8.6 の3 と同じ）。箱を起こす前（queued のまま）なら、そのまま | まだ何もしていないので、頼み直してよい |
| R-19 | 箱の起動に失敗した実行の `runs` | `exit_code` は null、`end_reason` は `exited` | 7.2 の `end_reason` に合う値がない |
| R-20 | 実行の記録（jsonl）の形 | 標準出力の JSON の行はそのまま（伏せ字にして）。標準エラーの行と JSON でない標準出力の行は `{"type":"aicoop_stderr"\ | "aicoop_stdout_text","text":...}` で包む。伏せ字は `****`、仮の札は `GONDOLIN_SECRET_****` | 11.5。jsonl の形を崩さない |
| R-21 | セッションID | `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$` だけを記録し、`--resume` に使う | 箱の中から来る値。オプションに見える値で引数を取り違えない |
| R-22 | Claude のトークンの渡し方 | `BoxSpec.env` ではなく、`claude` の exec の環境変数にだけ渡す。`HOME` と `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` は `BoxSpec.env` | Anthropic は素通し（5.2.7）なので仮の札にはできない。渡す範囲を狭く |
| R-23 | 箱のイメージ | 部署に `packages` があれば部署のイメージが必須（なければ `failed`、`aicoop image build --group` を案内）。なければベースのイメージ、それもなければドライバーの既定 | 5.1.8 の2 |
| R-24 | タスクの終わりの状態を書く時 | 箱を壊し、実行を終えたあと | 箱が残っているうちに、同じ部署の次の実行が始まらないように（5.1.3） |
| R-25 | 時間制限を数え始める時 | Claude Code を起動するとき（running） | 資格の発行から起動までの数秒は、55分＋数秒 ＜ 60分に収まる |

### CLI（PR #10）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| CL-1 | 終了コード | 0 成功（警告だけも 0）、1 失敗（設定のエラー・検証の失敗・操作の失敗・準備ができていない）、2 使い方の誤り、3 daemon に接続できない、130 Ctrl+C。`aicoop image build` だけ、4 部署の packages に Alpine にない名前がある・5 ほかのプロセスが作っている（D-383 の5・D-384 の7。制御サーバーが子の終了コードで見分ける） | スクリプトから「daemon がいない」と「失敗」を分けたい |
| CL-2 | CLI からの監査ログの actor | `owner:cli`（`secret.change`） | CLI はオーナーがホストで打つもの。端末の ID はない |
| CL-3 | `secret set` の入力の形 | `static_token`・`anthropic_oauth` は、印字できる ASCII で空白がなく `{`・`[`・`"` で始まらなければ、トークンだけとして受け付ける。ほかは JSON（D-77：`anthropic_oauth` は、もう登録できない） | `claude setup-token` の出力をそのまま貼れるように。形が違うものは拒否側に倒す |
| CL-4 | `secret set` の誤りの文 | 中身を一切出さない。JSON.parse の文（入力の一部を含む）も使わない。**知らないキーは名前も出さない** | キーの位置にトークンを貼る事故（`{"ghp_...": ""}`）。※ `daemon/src/secrets/store.ts` の `safeKeyName` は40文字までのキー名を出すので、GitHub の古い形のトークン（ちょうど40文字）がそのまま出ます。CLI では先に弾いていますが、store.ts 側も直すのを提案します |
| CL-5 | 端末からの資格の入力 | raw モードで画面に出さずに読む。Enter で終わり、`{` で始めた JSON は括弧が閉じるまで複数行。Backspace・Ctrl+U が効く。Ctrl+C で取りやめ（130、何も保存しない）。上限 64 KiB | 貼り付けで漏らさない。GitHub App の JSON も貼れるように |
| CL-6 | `secret rm` の確かめ | 端末なら `[y/N]`、端末でなければ `--yes` が要る（なければ 2） | 消すと元のトークンがないと戻せない |
| CL-7 | 資格の ID とサービス | 資格の ID はサービスの ID と同じとみなす（`github` のサービス → secrets.json の `github`）。Claude は `anthropic`（5.4.1 の例） | 設計書に対応の決まりがない。`aicoop check` の準備の確認で使う。daemon（D）の資格の引き方と合わせる必要あり |
| CL-8 | `aicoop init` の上書き | 一切しない。`--force` は設けない（付けたら説明して 2）。`--only-missing` で足りない雛形だけを作る。aicoop.yaml がないのに state.db か secrets.json があれば作らない（会社の ID が変わるため） | 設定・会社の ID・資格を消さない |
| CL-9 | home の権限 | `init` が新しく作るときは 0700（Linux・macOS）。すでにあってほかのユーザーが読めるなら注意を出す | 本物の資格と state.db が入る |
| CL-10 | 会社の名前 | 既定「わたしの会社」。改行・制御文字・向きを変える文字は不可、100文字まで | 承認アプリに出す表示名 |
| CL-11 | `check` の「準備の確認」 | Anthropic と、設定で使うサービスの資格（種類も）、雛形の `your-org`、vm のイメージ（ベースと部署ごと、packages の足りないもの）、OS（Windows → WSL2、Linux → /dev/kvm、QEMU とイメージを作る道具 mke2fs・cpio・lz4 が PATH にあるか）、daemon（動いているか、`config_loaded_at` より新しい設定ファイルがあれば reload を案内） | 依頼の項目に、つまずきやすいもの（your-org・KVM・QEMU・読み直し忘れ）を足した |
| CL-12 | `image build` の対象 | 引数なし：ベース（images/base）と、packages のある vm の部署（images/groups/&lt;id&gt;）。`--group` で packages がなければ作らない（ベースを使う）。Windows では作らない。`--claude-version` で版を指定 | 5.1.8 の2。**daemon（D）が images/groups/&lt;id&gt; があればそれを、なければ base を使う前提** |
| CL-13 | `aicoop start` | 子は `aicoop daemon --background --home <home>`（logToStdout: false）。ログが始まる前の失敗は `logs/daemon-console.log`。約30秒待つ。すでに動いていれば 0。設定にエラーがあれば起こさない | 11.5 のログは daemon が書く |
| CL-14 | `aicoop stop` | `POST /shutdown` のあと、API が止まるまで（約2分）、続いてプロセスが消えるまで（約15秒）待つ。動いていなければ 0 | 動いている実行を止めるのに時間がかかる |
| CL-15 | `aicoop daemon` の Ctrl+C | 1回目で `stop()`、2回目で待たずに終わる（130。残った箱は次の起動で片付く。8.6） |  |
| CL-16 | Windows での daemon | vm のドライバーを渡さずに起動し、警告を出す（vm の部署のタスクは失敗する） | 4.3 の4。API や check は使える |
| CL-17 | 「daemon が動いている」の判定 | daemon.json があり、`GET /status` が daemon の形で応答する（ApiError の形の 4xx も「動いている」） | daemon.json が古く、ほかのソフトがそのポートを使っていることがある |
| CL-18 | 表示のタイムゾーン | aicoop.yaml の `timezone` を直接読む。読めなければ 6.2 の既定（Asia/Tokyo）。表では年を省く（`11-28 08:30`）こともある |  |
| CL-19 | `logs` で読むファイル | `log_path` が `~/.aicoop/logs/runs/` の中のふつうのファイルのときだけ読む（外・シンボリックリンクは読まない） | 拒否側に倒す |
| CL-20 | 外から来た文字列の表示 | 目的・要約・ファイル名・実行の記録は、端末に出す前に制御文字（ESC など）と向きを変える文字を消す（`--raw` もパイプ以外では消す） | 箱の中（Z3）の AI が、オーナーの画面を偽れないように |
| CL-21 | `run` | `--timeout` は CLI でも 1〜55 を確かめる。`--wait` は done なら 0、ほかは 1。Ctrl+C は待つのをやめるだけ（130、タスクは取り消さない） | 5.5.5 |
| CL-22 | `tasks --status` | `,` 区切りで複数。日本語の呼び名（実行中など）も受け付ける。`--limit` は 1〜500 |  |
| CL-23 | 打ち間違いの案内 | 編集距離（入れ替えを1回）と NFKC で候補を出す。よくある別の言い方（`ps`→`tasks`、`secret ls`→`secret list`、`restart` など）は、実行せずに正しいコマンドを案内する | 勝手に別のコマンドを動かさない |
| CL-24 | `aicoop login`（9.1 の表にないコマンド） | **廃止（D-77。setup-token を動かさなくなった）**。公式の `claude setup-token` を `script`（Linux は util-linux、macOS は BSD）の擬似端末で動かし、画面はそのまま見せ、記録はメモリだけに持つ。記録から `sk-ant-oatNN-` で始まるトークンを取り出し（色・カーソル・リンクの符号を除き、端末の幅で折り返された行はつなぐ。描き直しは最後のもの）、資格 `anthropic`（`anthropic_oauth`）に保存して `secret.change` を書く。保存のあと画面と端末の履歴を消す。取り出せなければ保存せずに貼り付けを待つ。setup-token が0以外で終われば何も保存しない。登録済みなら `[y/N]`。端末からだけ（でなければ 2）。Windows では WSL2 を案内。init・check・daemon の案内は `aicoop login` に替えた | オーナーの依頼（ログインを1回で、コピーと貼り付けを要らなく）。PC の Claude Code のログイン情報は使い回さない（更新用トークンの取り合い・箱に長く使える資格を渡すことになる）。setup-token の最後の画面（トークンの出し方）は本物のログインでまだ見ていないので、取り出しに失敗しても貼り付けで続けられるようにした |

### 実行まわりの補強（PR #13）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| H-1 | 5.4.4 の掃除の範囲 | ホームの中は `.claude/projects/` 以外すべて消す（ホームの直下の `.bashrc`・`.profile`・`.gitconfig`・`.config/`・`.local/`・`.cache/` なども。`.claude.json` もここで消える）。`.claude` と大文字・小文字だけが違う名前も消す | T-13。Bash の道具は `~/.bashrc`・`~/.zshrc` を読み込み、git は `~/.gitconfig`・`~/.config/git/` を読む。何が読まれるかを数え上げると漏れる。残したい知識は `/work/notes/`（5.4.3 の2） |
| H-2 | `projects/<project>/memory/` | 大文字・小文字を区別せずに消す | 区別しないファイルシステム（macOS）では `MEMORY/` も読まれる |
| H-3 | 道具ゲートの認証（5.3.1） | 実行ごとに 32 バイトの乱数（base64url）のトークン。`Authorization: Bearer <トークン>` を SHA-256 にそろえて時間が一定の比較。Host・Origin の確認（403）のあと、パスの確認の前に見る。ない・違うものは 401 `{"error":"unauthorized"}`（`WWW-Authenticate` は付けない）。`mcp.json` の `mcpServers.aicoop.headers.Authorization` にそのまま書く。ログでは伏せ字 | ホストのほかのプロセスから呼べないように。`${VAR}` の展開は使わない（公式ドキュメントでは、資格らしい変数は url・headers で空に読まれる。`--mcp-config` での展開は書かれていない）。`WWW-Authenticate` を付けると Claude Code が OAuth の発見を始めうる |
| H-4 | 実行が動いていないときの資格プロキシ | Claude Code の exec が動いているあいだだけ判定する。それ以外は 403 `{"aicoop":"deny","operation":null,"reason":"not_allowed"}`、監査ログの `reason` は `run_not_active`。`report_result` も `not_allowed` | 5.1.3 の2「実行が終わったら札は無効」を、箱のドライバーの revoke だけに頼らない（`destroy` の失敗・箱に残ったプロセス）。5.2.5 の reason に新しい値を足さない |
| H-5 | 保留のファイル（R-8 に足す） | 仮の札（`GONDOLIN_SECRET_`）の入ったヘッダーは名前を問わず保存しない。URL の中の仮の札は `GONDOLIN_SECRET_****`。監査ログ `proxy.decision` と保留の要約の `path` の仮の札も伏せ字。本文はそのまま | C-3（どのヘッダーでも置き換わる）。11.5。本文は送るものとして保存する（5.2.1 の3） |
| H-6 | `--resume` に失敗したとき（5.4.5） | 出力（標準エラーでも stream-json の行でも）に `No conversation found with session ID` があり、init がなく、報告なし・取り消しなし・時間切れなし・終了コードが0でないときだけ、同じ箱で `--resume` なしで1回だけやり直す。時間制限は1回目と合わせて数える。見分けられないときは、error に手がかりと直し方 | 5.4.5 の5 の考え方。文言は公式ドキュメント（sessions）。箱の中から偽っても、新しいセッションで1回やり直すだけ |
| H-7 | 制御サーバーの起動時（8.6 に足す） | `runtime/` の中の実行のフォルダ（`r_…`）をすべて消す。ほかのもの（`daemon.json` など）は触らない | 落ちたときに残る（ゲートのトークン入りの `mcp.json` など）。二重起動の確かめのあとなので、動いている実行のものは消さない |
| H-8 | タスクの部署と、社員のいまの部署が違うとき | 箱を起こさずに failed（「部署が変わっています。頼み直してください」）。`RunHandle.groupId` はタスクの部署 | 順番待ちはタスクの部署で「1つの箱で1人」（5.1.3）を数える |
| H-9 | 利用枠の rejected の再開予定時刻（5.4.6、R-17 を広げる） | 実行中の記録でも、分からなければ1時間後。いまから7日より先なら7日後 | 箱の中から偽の rate_limit_event を出されても、会社全体を止めっぱなしにさせない。週の枠より先の再開はない |
| H-10 | 資格の発行の待ち時間（5.2.8） | 30秒（`AbortSignal.timeout`）。過ぎたら failed | 実行を starting のまま止めない |
| H-11 | `report_result` の summary（B-10 に足す） | タブ・改行・復帰以外の制御文字（C0・DEL・C1）と、向きを変える文字（U+061C・U+200E・U+200F・U+202A〜U+202E・U+2066〜U+2069）は `invalid_input` | オーナーの画面（CLI・承認アプリ）にそのまま出る。CLI の無害化と同じ範囲 |

### P1 の結合テストと、そこで見つけたもの（PR #11・#16）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| E-1 | 5.4.2 の環境変数の表 | vm の箱だけ `IS_SANDBOX=1` を足す | 箱の中のコマンドは root で動き、Claude Code は root では `--dangerously-skip-permissions` を断って何も出さずに終わる（本物の Claude Code で見つけた不具合）。root でないユーザーで動かす案は、Gondolin の exec にユーザーを選ぶ口がなく、マウントの権限も変わるので退けた |
| E-2 | 本物の VM の結合テスト | `AICOOP_VM_E2E=1` のときだけ動かす。CI では偽の `claude` のイメージと本物の Claude Code のイメージを毎回作る。forward したリクエストは本物の GitHub に偽のトークンで届く | 完了条件を変更のたびに確かめ続ける |
| E-3 | WebSearch | （D-242 でやめた。設計書に記録済み）前は、箱の中では常に使わせなかった（起動の引数 `--disallowedTools WebSearch` と管理設定の `permissions.deny`）。いまは役職の `claude_tools` の `web_search`（既定 `true`）に従い、外した役職だけ両方に並べる（D-241） | WebSearch は Anthropic の側で動き、素通しの通信の中を通るので、資格プロキシの判定を通らずに外へ文字列を出せる（T-3）。オーナーが、ふつうの Claude と同じく自由に使わせると決めた（10.2 で受け入れる） |

### 端末・パスキーでのログイン・承認の署名（PR #18）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| AP-1 | 端末の登録・取り消しの監査ログ | 種類 `device.state`、data は `{from: null\|"active", to: "active"\|"revoked", by}`、subject は端末ID。名前などは書かない | 5.10 の3の表にない。取り消しは `approval` ではない |
| AP-2 | 署名カウンターの「増加」 | WebAuthn の仕様と @simplewebauthn/server のとおり：保存した値か新しい値が0より大きければ、増えなければ拒否（0 に戻るのも拒否）。両方0（数えない認証器）なら受ける | 同期するパスキー（iCloud キーチェーン・Google パスワードマネージャー）はずっと0。常に増加を求めると使えない。使い回しは nonce と1回限りのチャレンジで防ぐ（テストで確かめた） |
| AP-3 | ペアリングのコード | Crockford の base32 で10文字（50ビット）、`XXXXX-XXXXX`。ハイフン・空白・小文字は許す。違うコード（知らない・壊れた・取り消したもの）が合わせて5回来たら、いまのコードも無効（`too_many_attempts`）。有効なコードは同時に1つ（新しいコードで前のコードは `superseded`）。状態はメモリだけ | 5.8 の2の1に長さ・回数の定めがない |
| AP-4 | 確認コード | SHA-256（正規化JSON `{v:"aicoop-pair-local-1", code, credential_id, public_key}`）の先頭4バイトを 10⁶ で割った余り、6桁 | 「パスキーの公開鍵（とコード）から決まる6桁」 |
| AP-5 | 登録の期限 | コードの10分は `y` まで含む（登録したまま10分たてば、`y` を押しても有効にしない）。登録の確かめに失敗したら、そのチャレンジは捨てる。名前・確認コードを返すのは registered・activated のときだけ | 拒否側 |
| AP-6 | パスキーの作り方 | rpName `AIcoop（会社名）`、userID は SHA-256(`aicoop-owner:` + company_id) の先頭16バイト、residentKey `preferred`、UV `required`、attestation `none`、excludeCredentials は登録済みのすべて（取り消したものも）、方式は EdDSA・ES256・RS256（ML-DSA は入れない）、timeout 2分。応答の id と authenticatorData の資格情報の ID が違えば拒否 | ML-DSA は Node の実験的な機能で、警告が出る。同じ認証器を2回登録させない |
| AP-7 | @simplewebauthn/server が確かめないもの | iframe の中の応答（`crossOrigin: true`・`topOrigin` つき）は自分で拒否。署名の応答の資格情報の ID が、確かめる端末のものかも自分で確かめる | ライブラリは topOrigin のない crossOrigin を通し、資格情報の ID は比べない |
| AP-8 | セッション | 32バイトの乱数（base64url）。サーバーは SHA-256 だけをメモリに持つ（daemon を起動し直すとログアウト）。期限は8時間（延ばさない）。32個まで（古いものから捨てる）。リクエストのたびに端末が有効かを state.db で確かめる。端末を取り消したらすぐ消す | 期限の定めがない |
| AP-9 | クッキーの属性 | `HttpOnly; SameSite=Strict; Path=/api/v1; Max-Age=28800`。`Secure` は付けない | 指示は `Path=/` だったが、クッキーはポートで分かれず、localhost のほかのポートのサーバーにも送られる。送る範囲を API に絞った（承認アプリの動きは変わらない）。http://localhost で配るので Secure は付けられない |
| AP-10 | CSRF | クッキーで来た GET・HEAD 以外は、`Origin` が `http://localhost:<port>` と完全に一致しなければ 403 `forbidden_origin`（新しいエラーコード）。`Sec-Fetch-Site` があれば `same-origin`・`none` だけ（GET でも）。認証なしの POST（ペアリング・ログイン）も `Origin` を確かめる | SameSite=Strict でも、localhost のほかのポートは同じサイトなので、クッキーが送られる |
| AP-11 | 道ごとの認証 | Bearer だけ：`/shutdown`・`/reload`・`/pairing/local*`。クッキーだけ：`/approvals/*`・`/auth/me`・`/auth/logout`。認証なし：`/pairing/options`・`/pairing/register`・`/auth/login/*`・`/app/*`・`/`。そのほか（既存の道、`/devices*`、これから足す道）は両方。`Authorization` があれば Bearer として確かめ、違えばクッキーに切り替えない | 指示のとおり。承認は承認アプリの署名だけ（P-4）。止める・読み直す・登録のコードは CLI だけ |
| AP-12 | 確かめる順（DM-4 を変えた） | Host → 本文の上限 → 認証なしの道 → 認証。認証なしの道は、Hono の道として認証より前に登録する | パスの書き方（%xx など）で、認証の分け方と道が食い違わないように |
| AP-13 | 承認アプリからの操作の actor | タスクの作成・取り消し、端末の取り消しは `owner:<device_id>`（CLI は `owner:cli` のまま） | どの端末がしたかを監査ログに残す |
| AP-14 | 出した payload の覚え方 | daemon のメモリだけ（起動し直すと、出してあった payload は使えない）。64個まで。期限を過ぎても10分は覚えておき、`approval_expired` と答える。assert で1回使ったら（失敗しても）捨てる。出した端末以外のセッションからは `payload_mismatch` | 拒否側。決まった形がない |
| AP-15 | assert で確かめる順とエラー | 形 → nonce（知らないもの：使い済みなら `nonce_used`、でなければ `payload_mismatch`）→ 正規化JSON の完全一致 → 出した端末 → 期限（`expires_at` ちょうどまで受ける）→ 署名 → トランザクションの中で used_nonces の期限切れを消す → nonce → 対象がまだ待っているか（`not_pending`）→ 要約の SHA-256 が payload と同じか（違えば `payload_mismatch`）→ カウンターの比較更新 → used_nonces → approvals → 監査ログ `approval` → `target.apply`。HTTP は `signature_invalid`・`payload_mismatch`・`approval_expired` が 400、`nonce_used`・`not_pending` が 409、`pairing_invalid` が 404 | オーナーが見た要約と、効力を持つものを一致させる |
| AP-16 | `afterApply` | 応答は待たない（`subject_status` は apply のあとの状態）。daemon を止めるときは終わるのを待つ。失敗はログだけで、承認の記録は残す | 保留の再送で応答が遅れないように |
| AP-17 | approvals の保存の形 | `payload` も `assertion` も正規化JSON | あとで同じバイト列で確かめ直せる |
| AP-18 | used_nonces の掃除 | assert のたびに、期限を過ぎた行を消す | 7.2「期限を過ぎたら消す」 |
| AP-19 | 承認アプリの配信 | 認証なし。拡張子のないパスは index.html、拡張子があって無ければ 404。`.` で始まる名前・`\`・`/`（%2f）・`:` などを含む名前・制御文字は 404、realpath で dist の外は 404、16 MiB まで。CSP `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、COOP・CORP `same-origin`、`Cache-Control: no-store`。dist が無ければ 503 の HTML。`127.0.0.1` で開いたら `localhost` へ転送 | パスキーの RP ID は localhost なので、127.0.0.1 の画面では使えない。承認アプリ（P2-c）は inline の script・style を使わないこと |
| AP-20 | ログインの options | 有効な端末がなければ 409 `invalid_state`。チャレンジは2分・1回限り（確かめる前に消す）、16個まで | 拒否側 |
| AP-21 | 端末の名前 | 前後の空白を除いて1〜40文字、制御文字・書式文字・行区切りを含まない | api.ts の「1〜40文字」 |
| AP-22 | CLI の決まり | `pair --local` は端末（TTY）からだけ（`--yes` はない）。承知は `y`・`yes`・`はい` だけ。Ctrl+C（待ち・確かめのどちらでも）はコードを取り消して 130、N は 1。`pair`（`--local` なし）は 2。`devices revoke` は端末なら `[y/N]`、でなければ `--yes` が要る（2）。ない端末・取り消し済みは 1。`approve`・`reject` などは「承認をするコマンドはない」と案内（2） | 確認コードを見比べるのは人。9.1・P-4 |
| AP-23 | 承認アプリからの端末の取り消し | ログインしていればできる（自分の端末も）。パスキーの署名は要らない | 5.8 の4の(6)。なくした端末をすぐ止めるのは守りを強める側。消されても CLI で登録し直せる |

設計書の本文では、5.10 の表に `device.state`（端末の登録・取り消し）、9.2 の表に端末・ペアリング・ログイン・承認アプリの配信の道を足す必要がある。

### 保留と再送・一時権限・部長のレビュー（PR #19）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| HL-1 | state.db 版2 | `holds.resolved_at`（結果が出た時刻）・`grants.manager_comment` を足した | 「前回の実行以降に結果が出たもの」を決めるため。7.2 の grants に部長のコメントの列がない |
| HL-2 | `drafts/send` の保留 | 取ってきた下書きの中身で `messages/send` に固めて保存・再送する（下書きは残る） | 社員は `draft.update` を持つので、ID のまま送ると承認のあとに中身を差し替えられる |
| HL-3 | `pr.merge` の保留 | 本文に取得時の head の `sha` を付ける（指定済みで違えば警告） | 承認のあとの push で中身を変えさせない |
| HL-4 | 下書き・PR を取れないとき | 保留にせず 403 `hold_failed`（DenyReason に追加、プロンプトにも説明） | 中身を確かめられないものを承認に回さない |
| HL-5 | 二重に送らない方法 | 送る前に `response_path` を書く（claim）。起動時、印のある approved は送り直さず `replay_failed`、印のない approved は期限内なら送る | 5.2.6 の2「1回だけ」 |
| HL-6 | 再送の直前の確かめ | いまの設定で判定が deny・操作が食い違う・http・既定でないポートなら送らず `replay_failed` | 設定から外した操作を送らない |
| HL-7 | 資格ヘッダーの形 | 保存時に `Bearer GONDOLIN_SECRET_****` のような形（auth.template）を残し、再送で本物を入れる。なければ `Bearer` | Bearer 以外の資格でも送った形のまま付け直す |
| HL-8 | 結果の範囲 | replayed・replay_failed・rejected・expired すべてを結果とし、タスク本文と on_hold_resolved の対象にする | 却下・期限切れも続きを考えるのに要る |
| HL-9 | on_hold_resolved の完了の条件 | 「保留の結果を確かめ、続きの作業をして、report_result で報告した」 | 6.6 で書けないので固定 |
| HL-10 | 申請中の一時権限の期限 | 申請から `holds.ttl_hours` で expired | 決まらない申請を残さない（拒否側） |
| HL-11 | レビューのタスクのスレッド | 毎回新しい（`task-<task_id>`） | 前のレビューの外の文章を持ち込ませない |
| HL-12 | review_decision の上限 | comment は必須・2000文字・制御文字不可。担当外と無い項目は同じ not_allowed。`k_`（依頼票）も P4 で受け付けるようにした（TK-4） | 9.3 に上限がない |
| HL-13 | request_access の params | 値は文字列か配列。上限の範囲の中か（glob は同じ・`*`・前方一致の `*` の中だけ）。mode は範囲を含む ceiling の項目の厳しい方 | 広さを比べられないものは範囲の外 |
| HL-14 | 承認の対象 | pending_owner で期限内のときだけ。部長のレビュー前はオーナーも決められない | 「部長 → オーナー」の順 |
| HL-15 | API の形 | `HoldView.operation` は `<service>.<operation>`。`HoldView.summary` は要約＋`manager_comment`（describe と同じ）。`GrantView` に `manager_comment`・`summary` を足した。`GET /holds` は status がなければすべての状態 | summary_sha256 のもとを API と describe でそろえる |
| HL-16 | 要約に足したもの | gmail は From・添付ファイル名・警告（同名ヘッダーが複数・Resent-*・読めない文字コード）、pr.merge は head・base・merge_method | 宛先を読み違えて隠されないように |
| HL-17 | タスク本文の保留の結果 | 20件まで、応答の本文は UTF-8 で読めるときだけ先頭4000文字 | プロンプトを大きくしすぎない |

### 承認アプリ（PWA）の画面（PR #22）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| UI-1 | 署名の前の、承認アプリ側の確かめ | payload の type・id・decision が選んだものと同じ、チャレンジ = base64url(SHA-256(正規化JSON(payload)))、summary_sha256 = SHA-256(正規化JSON(表示した要約。保留は `HoldDetailView.summary`、一時権限は `GrantView.summary`))、allowCredentials が空でない。1つでも合わなければ署名しない。要約のない一時権限は承認・却下させない | 中継（P3）を通っても、表示したもの以外に署名しない（P-4、T-4）。拒否側 |
| UI-2 | userVerification | daemon の options に何が書いてあっても `required` にして呼ぶ（ログイン・登録・署名） | 5.8 の2・3。弱める側に倒さない |
| UI-3 | 元のリクエスト全体を開くまで承認を押せない | 要約の種類が gmail_message・social_post・知らない種類・種類なしの保留は、開くまで「承認する」を押せない（却下は押せる）。github_pr_merge・github_pr_update（PR を閉じる・取り込み先を変える。D-406 の5）は促すだけ | 10.2 の「推奨」を、送信系では強めた |
| UI-4 | Gmail の raw | 本文が `{"raw": base64url}` なら、読める形（RFC 2822 のまま。MIME はほどかない）も見せる | Bcc・添付・HTML を承認の前に見られるように |
| UI-5 | 承認・却下できない条件 | 届いていない、期限が過ぎた（読めない期限も過ぎたとみなす）、最新を確かめられていない（控え・前に読めたものを見ている）、pending_owner でない | 5.8 の6 を広げた。拒否側 |
| UI-6 | 署名を送ったあとに届かない・5xx | 「決定が効いたか分からない」と言い、やり直しのボタンを出さずに読み直す | 効いていないのに効いたと思わせない。二重に決めない |
| UI-7 | 端末に残す控え（5.8 の6） | localStorage に `/holds`（要約を除く）・`/grants`（理由を除く）・`/status`・`/usage` だけ。ログアウト・この端末の取り消しで消す。Service Worker は API の応答を控えない | 「最後に受け取った状態」と、中身（メールの本文など）を端末に残さないことの両立 |
| UI-8 | 期限の目立たせ方 | 1時間を切ったら ⚠ と強い枠、6時間を切ったら ◔。並びは期限の近い順、一時権限の申請（承認を待つ期限がない）は保留のあとに古い順 | 5.8 の4 |
| UI-9 | 見えない文字の範囲 | 改行・タブ以外の C0・DEL・C1、向きを変える文字、`\p{Cf}`（ゼロ幅・タグ文字・BOM など）、U+2028・U+2029、ハングルの埋め字など、対にならないサロゲート、単独の CR を `[U+XXXX]` の印に（文字そのものは出さない） | H-11・CL-20 の範囲に足した |
| UI-10 | 新しい版の入れ替え | 知らせるだけ。「読み込み直す」を押したら入れ替える | 承認の途中で勝手に読み込み直さない |
| UI-11 | 確かめの窓 | はじめのフォーカスは「やめる」。Esc で閉じる | Enter だけで決まらない |
| UI-12 | 端末の名前・手動のタスクの入力 | 送る前にも確かめる（名前は1〜40文字で制御文字・書式文字・行区切りなし、タスクは DM-7・B-20・A-2 の形） | 打ち間違いを daemon に送らない |
| UI-13 | 監査ログを新しいものから | `after` を倍々にしてから二分探索で最後の seq を探し、そこから200件ずつ。種類の絞り込みは読み込んだ分の中で | API に「新しい順」「種類」の問い合わせがない |
| UI-14 | 一時権限の詳細 | `GET /grants`（状態の指定なし。既定の100件）から ID で探す | `GET /grants/{id}` がない。古い申請は見つからないことがある |
| UI-16 | 承認待ちの一覧の読み方 | `GET /holds?status=pending_manager,pending_owner`・`GET /grants?status=pending_manager,pending_owner` | status なしはすべての状態で、決まったものが100件を埋めうる |
| UI-15 | `#/pair?code=…` | コードを入れておく（押すのは人） | CLI の URL にコードを足せば手で打たなくてよい（いまの CLI は `#/pair` だけ） |

### P2 の仕上げ：S-5・aicoop holds/grants・片付け・上限（PR #25）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| FN-1 | 保留の出しすぎの上限 | なくした（設計書 D-404。2026-12-13）。`DenyReason` からも `hold_limit` を消し、前の版の監査ログの `reason: "hold_limit"` は文字列のまま読む。以下は前の実装：1つの実行で10件・1人の社員の直近24時間で30件。作ったものを状態を問わず数える（却下・期限切れも）。超えたら 403 deny `reason: hold_limit`（`DenyReason` に足し、「使える道具とルール」にも説明を足した） | 保留1件ごとに部長のレビューのタスク（Claude Code の実行）ができる。乗っ取られた社員に利用枠を使い切らせない。承認アプリを埋めさせない |
| FN-2 | 一時権限の申請の上限 | なくした（設計書 D-404）。`request_access` の答えのコードから `daily_limit` を消した（依頼票・`send_wish` の `daily_limit` はそのまま）。以下は前の実装：1つの実行で3件・1人の社員の直近24時間で10件。超えたら `daily_limit`（実行あたりも同じコード。メッセージで分ける）。実行あたりの数は道具ゲートのメモリで数える | 9.3 に `daily_limit` がある。`grants` 表に実行の ID がない |
| FN-3 | 「1日」の数え方 | 上限をなくしたので使わない（D-404）。前は直近24時間（ちょうど24時間前のものも数える） | `tickets.daily_limit`（timezone の0時から）と違うが、0時をまたいで2倍出せないほうが拒否側。timezone に頼らない |
| FN-4 | 上限を設定にするか | 上限そのものをなくした（D-404。オーナーは上限そのものが要らないと言った）。前は固定の値（`aicoop.yaml` にキーを足していない） | キーを足すのは 6.2 の変更。要るなら `holds.per_run`・`holds.daily_limit` などを足すことを提案 |
| FN-5 | 保留のファイルを残す日数 | 決まってから30日（`resolved_at`、なければ `decided_at`）。まだ決まっていない・`approved`（送る前・送っている途中）のものは消さない。state.db の行は残す。決まった時刻が読めないものも消さない | 11.5 のログの30日にそろえた。送るもの・見せるものを消さない |
| FN-6 | 行のない保留のファイル | `h_<ULID>.bin`・`h_<ULID>.response.bin` の名前で行のないものは、ファイルの時刻から30日で消す。ほかの名前は触らない。消す場所は ID から決め（行のパスは使わない）、リンクはたどらない | 保存してから保留を作るまでに落ちると残る |
| FN-7 | 消したあとの見え方 | `GET /holds/{id}` の `request` は空（method・url が `""`）、`response_text` は null（API の形は変えない）。CLI は「保存したリクエストは残っていません」。30日以上動かなかった社員に届く保留の結果は、応答の本文なしで届く | 承認アプリと形を共有しているので、API の形を変えない |
| FN-8 | `aicoop holds`・`grants` の一覧の形 | 1件を2行（1行目：ID・状態・操作・期限（grants は時間も）の表、2行目：社員と要約・理由）。状態は短い呼び名（承認待ち・部長待ち・送信済みなど）。詳細では長い呼び名 | ID が27桁なので、1行に並べると80桁に収まらない |
| FN-9 | 本文の「先頭だけ」 | 20行・2000文字（要約の本文・元のリクエストの本文・再送の結果）。テキストでない本文は `--full` のときだけ base64。`--full` でも daemon が見せる先頭 256 KiB まで | 設計書に長さの決めがない |
| FN-10 | `aicoop status` の承認待ちの数え方 | `GET /holds`・`GET /grants`（`status=pending_manager,pending_owner`、500件まで）で数える。`StatusResponse` は変えない。`/holds` のない古い daemon では、これまでの「承認待ち N件」だけ | `StatusResponse` は承認アプリと形を共有している。`holds.pending` は部長待ちも含み、一時権限を含まない |
| FN-11 | 止まったままの利用枠の表示 | `rejected` のまま再開予定時刻 + 60秒を過ぎていたら、CLI は「止まっていた（再開予定時刻を過ぎたので、タスクを始めています）・〜に戻る予定でした」と出す。`usage_state` は書き換えない | `usage_state` は次の `rate_limit_event` まで `rejected` のまま。daemon はもうタスクを始めている |
| FN-12 | 承認・却下の打ち間違い | `holds`・`grants`・`hold`・`grant` のあとの `approve`・`reject`・`accept`・`deny`・`sign`・`pass`・`decide` は、引数として読まず、承認アプリの案内で終了コード 2（何も送らない） | 9.1・P-4（AP-22 と同じ） |
| FN-13 | `aicoop run --wait` と利用枠 | `waiting_limit` は終わりの状態ではないので待ち続け、「利用枠待ち（〜に再開する予定）」と出す | 再開すれば同じタスクが done になる |

### ランチャーと aicoop open（PR #31）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| OP-1 | `aicoop open --launcher` の形 | 標準出力に1行1つの JSON（UTF-8、`\n`）。どの行にも `v: 1` と `event`。`progress {message}`・`open {url}`・`confirm {code, device_name}`・`done {url, device: {id, name} \| null}`・`cancelled {message}`・`error {message, hints}`。confirm のあとは標準入力から1行。前後の空白を除いて `yes` の行だけが「はい」で、ほかの行・改行のない終わり・入力の終わり・中断はすべて取り消す。人向けの進み具合は標準エラー（色なし）。終了コードは CL-1 と同じ（いいえは 1、中断は 130） | 5.14 の2の4・D-29。ランチャーに TTY がない。拒否側 |
| OP-2 | 自動起動を WSL の中で動かす仕組み | `aicoop start --autostart` を足した（リポジトリの sh は置かない）。タスクは `conhost.exe --headless wsl.exe --cd ~ [-d <distro>] [-u <user>] -e aicoop start --autostart`（ランチャーも `--cd ~`。Windows のフォルダへ移ろうとして出る警告を避ける）。設定がなければ何もせず（フォルダも作らない）、動いていれば何もせず（ログも書かない）、そうでなければ起動して `logs/autostart.log` に時刻と結果を足す | リポジトリの置き場所に依らず、`aicoop` が PATH にあれば動く。conhost の `--headless` で窓を出さない（いまのタスクと同じ） |
| OP-3 | WSL の中の `aicoop` の置き場所 | `wsl -e` は `.profile` を読まないので、`/usr/local/bin/aicoop`（node を絶対パスで呼ぶ sh）に置く。install.ps1 は `wsl -e sh -c "command -v aicoop"` で確かめ、なければ入れ方を出して止める | ランチャー・自動起動と同じ PATH で確かめる |
| OP-4 | 「有効な端末」 | `GET /devices` の `revoked_at` が null のもの。取り消した端末しかなければ登録から | 5.14 の2の3 |
| OP-5 | 設定が途中まであるとき | aicoop.yaml がないのに、ほかの雛形・state.db・secrets.json があれば、雛形を作らずに止める（エラー） | `aicoop init` と同じ考え（会社の ID が変わる・上書きしない） |
| OP-6 | 端末がなく、TTY でも `--launcher` でもないとき | 登録を始めずに使い方の誤り（2）。端末があれば TTY でなくても `/app/` を出す | 確認コードを見比べる人がいない（`aicoop pair --local` と同じ） |
| OP-7 | 開く URL | `http://localhost:<daemon.json のポート>/app/`、登録は `…/app/#/pair?code=<表示の形のコード>`（daemon の `url` は使わない）。`--launcher` ではブラウザを開かず、ランチャーが開く | パスキーは `localhost` でしか使えない（127.0.0.1 では使えない） |
| OP-8 | ブラウザを開くコマンド | macOS `open`、WSL（/proc/version に microsoft）は `wslview`（なければ開かない）、ほかの Linux は `xdg-open`、Windows で直接動かしたときは開かない。シェルを通さず、URL は引数1つ。開けなくても失敗にせず、URL を出す | 5.14 の1。WSL で xdg-open を使うと、ブラウザのない Linux 側で失敗しうる |
| OP-9 | 承認アプリの `#/pair?code=` | daemon のコードの形（Crockford の base32 10文字。ハイフン・小文字は許す）だけを受け取り、`ABCDE-FGHJK` にそろえて入れる。形が違えば空にする（UI-15 を狭めた）。確認コードの画面の文言を、ランチャーの「はい」でも分かるようにした | 5.14 の2の3。拒否側 |
| OP-10 | 確認コードの形 | 6桁の数字でなければ、聞かずに取り消す（CLI・ランチャーの両方で確かめる）。端末の名前は制御文字・向きを変える文字を除いて出す | 確かめの窓を偽らせない |
| OP-11 | ランチャーの守り | 開くのは `^http://localhost:<port>/app/` で始まる URL だけ（ほかは開かない）。確かめの窓は最前面で、はじめのボタンは「いいえ」。二重起動は Mutex `Local\AIcoop-Launcher`（2つめは「もう開いています」と出して終わる）。JSON を出さずに終わったら、終了コードと標準エラーの最後の8行を見せる | 乗っ取られた WSL の中から、任意のファイル・プログラムを開かせない。Enter だけで「はい」にしない（UI-11 と同じ） |
| OP-12 | install.ps1 の細部 | ランチャーは `%LOCALAPPDATA%\AIcoop\` に写す（リポジトリを直接指さない。更新したら install.ps1 をやり直す）。ショートカットは `%APPDATA%\Microsoft\Windows\Start Menu\Programs\AIcoop.lnk`（最小化で起動）。タスクは今のユーザー・ログオン時・権限は制限つき・5分で打ち切り・重ねて動かさない・電池でも動かす。uninstall.ps1 はランチャーの写しも消す。.ps1 は UTF-8（BOM つき） | 管理者の権限なしで入れる。Windows PowerShell 5.1 は BOM のない .ps1 を ANSI として読み、日本語が化ける |
| OP-13 | install.ps1 のディストリ | `-Distro` がなく、既定のディストリが `docker-desktop`（`^docker-desktop`）なら、ほかのディストリが1つだけのときはそれを使って知らせる。0なら `wsl --install -d Ubuntu` を案内して止め、2つ以上なら `-Distro` を指定してもらって止める（勝手に選ばない）。選ぶ処理は `scripts/windows/distro.ps1`（テストは `packages/cli/src/windows-distro.test.ts`、pwsh があるときだけ）。`scripts/windows/*.ps1` が BOM つきであることもテストで確かめる | Docker Desktop を入れた PC では既定が docker-desktop になっていることが多く、`aicoop` が見つからずに止まっていた（2026-11-29 の試運転） |

### 設定の画面と資格の画面（PR #30・#32）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| ST-1 | 設定の画面で扱えるパス | `CONFIG_FILE_PATH_PATTERN`（`@aicoop/shared/api`）：6.1 の7つの yaml、`services/<ID の形>.yaml`、`prompts/` の下の md（フォルダは2段まで、各段は英数字・`_`・`-` で1〜64文字）。大文字・`.yml`・ほかの拡張子は扱わない | 5.14 の4の1 は「6.1 の yaml と prompts の md」だけ。書き方の揺れ（大文字・`.`・`..`）は拒否側 |
| ST-2 | パスの書き方の確かめ | URL のパスをデコードせずにパターンと照らし、`%` を1つでも含めば「ない」（404）。扱えないパス・シンボリックリンク・ないファイルは、どれも 404 `not_found`（あるかどうかを見せない）。本文の `path` で扱えないものは 400 | `%2e`・`%2f`・`%5c`・`%00` をデコードして読み直すと、確かめと道が食い違いうる |
| ST-3 | シンボリックリンク | home からファイルまでの途中のフォルダとファイルを1つずつ lstat し、リンク（ふつうのファイル・フォルダでないもの）なら一覧に出さず、読み書きしない。書く直前にもう一度確かめる | 5.14 の4の1・受け入れ条件。リンクの指す先を書き換えない |
| ST-4 | 大きさの上限 | 1つのファイル 256 KiB、1回の変更で 20 ファイル、`POST /config/changes` の本文 1 MiB（この道だけ。ほかは 64 KiB のまま）。UTF-8 として読めないファイルは扱わない | 64 KiB では、プロンプトを含む変更に足りない |
| ST-5 | 署名を待つ変更 | daemon のメモリの中だけ（daemon を起動し直すと消える）。作ってから10分で失効。期限内のものは設定・資格を合わせて同時に16件まで（超えたら 409 `invalid_state`）。ID は新しい接頭辞 `x_`（`IdKind` に `change` を足した。7.1 の表にない） | 資格の値を state.db に書かない。payload（2分）と同じくメモリに置く |
| ST-6 | 検証のしかた | `loadConfig` に `overrides`（相対パス → 中身）を渡し、本物のファイルを書かずに、変えたファイルを重ねた全体を検証する。変更を作るときと、署名が通って書く直前の2回 | 6.10 と同じ検証を、一時ディレクトリに写さずに行う。変更に入っていないファイルが、作ったあとで壊れることがある |
| ST-7 | 保存の順と失敗 | 署名が通ったら、`approvals` の記録と同じトランザクションの中で：①ファイルが base_sha256 のままか（違えば 409 `conflict`）②もう一度検証（422 `config_invalid`）③一時ファイルから rename で書く ④読み直す（`aicoop reload` と同じ）。読み直しに失敗したら書いたファイルを元に戻し（新しいファイルは消す。作ったフォルダは残す）422。どれかで失敗したら、`approvals` に記録せず、その変更も捨てる（作り直してもらう） | 5.14 の4の4。失敗した変更を、同じ署名で使い直させない |
| ST-8 | `company.id` の変更 | 変更を作るとき（と、署名のあとに書く前）に、重ねた設定の `company.id` が動いている daemon のものと違えば 422 `config_invalid`（E-013、`aicoop.yaml` の `company.id`）で拒み、変更を作らない。読み直しでも同じく拒む | 6.2「変えてはならない」。書いてから戻すより、早く拒否側に倒す |
| ST-9 | ApiErrorCode `conflict` | 新しく足した（409）。変更を作ったあとで、ファイル・資格が書き換えられたとき（作るときの base_sha256 が違うとき、新しいファイルのつもりがもうあるときも） | 9.2 のエラーの一覧にない |
| ST-10 | 資格の書き換えの確かめ | 変更を作ったときの資格（種類・中身・更新日時）の SHA-256 をメモリに持ち、署名のあとに違えば 409 で書かない | 設定と同じく、あとから来た変更（CLI の `secret set` など）を黙って消さない |
| ST-11 | 要約の形 | 設定：`{files: [{path, before_sha256, after_sha256, diff}]}`（新しいファイルは before_sha256 が null）。資格：`{id, kind, action}`（action は `create`・`replace`・`delete`。削除の kind はいま登録されている種類）。どちらも `kind` の欄（保留の要約の種類）は持たない | 5.14 の5「資格の ID・種類・登録か削除か」。置き換えと登録を分けて見せる |
| ST-12 | 差分 | unified diff（前後3行、Myers）。変更が大きすぎる（編集の距離が2000を超える）ときは、前をすべて消して後をすべて足す差分にする。中身が変わらないファイルの変更は 400 | 計算の時間とメモリを抑える |
| ST-13 | 監査ログ | `config.change`：subject は変更の ID、data は `{change, files: [{path, before_sha256, after_sha256}]}`（中身は書かない。5.10 の表にない行）。資格は CLI と同じ `secret.change` `{secret_id, change: set|rm}`。actor は署名した端末 `owner:<device_id>`。読み直しの `config.load` の actor も、その端末にした | 5.14 の4の5 |
| ST-14 | 状態の呼び名 | 変更の状態は `pending`・`expired`、署名のあとは `applied`（保存した）・`cancelled`（reject で取り消した） | 承認の `subject_status` に返す値。`reject` は「取り消し」 |
| ST-15 | Bearer・中継から | `requireLocalSession`：クッキーのセッションだけ通す。Bearer は 401 `unauthorized`、それ以外（P3 の中継の呼び手）は 404 `not_found`（いまは中継がないので、来ることはない） | 5.14 の6、D-27 |
| ST-16 | 資格の値の受け取り | `{id, kind, value}`。value は種類の形のオブジェクト（`validateSecretValue`）か、`static_token`・`anthropic_oauth` ならトークンだけの文字列（前後の空白を除き、中に空白・全角の文字があれば誤り。CLI と同じ）。本文の知らないキーは、名前も出さずに数だけ言う（D-77：`anthropic_oauth` は、もう登録できない） | 11.5。資格をキーの位置に貼ることがある |
| ST-18 | 書いたファイルの権限 | 0644（一時ファイルを `wx` で作って rename）。`secrets.json` は今までどおり 0600 | 設定（yaml・md）は git で管理する前提のふつうのファイル |
| ST-19 | 承認アプリの道 | `#/settings`（設定）・`#/secrets`（資格）。ナビの最後に「設定」「資格」を足した。ファイルの選択は道に入れない（画面の中の状態） | router の変更を最小にする。パスを道に入れると、確かめる場所が増える |
| ST-20 | 署名の部品の使い回し | 既存の ApprovalPanel・ConfirmDialog を、文言（見出し・ボタン・結果）を渡せるようにして使う。「保存する」が approve、「取り消す」が reject。設定・資格の確かめと署名は `components/ChangeReview.tsx`（`ConfigChangeReview`・`SecretChangeReview`）にまとめ、準備の画面からも使えるようにした | 署名の手順（要約のハッシュの照合を含む）を1か所に保つ |
| ST-21 | 署名の前の要約の照合 | 変更を作ったときの応答の `summary` をそのまま表示し、その正規化JSON の SHA-256 が payload の `summary_sha256` と合わなければ署名しない（保留・一時権限と同じ） | 5.8。daemon と同じ値になることは daemon の受け入れテストで確かめる |
| ST-22 | 署名のあとの失敗 | `conflict`・`config_invalid` は「やり直す」を出さない（変更はもう使えないので、読み直して作り直す）。`config_invalid` の issues は、その場に並べる | ST-7 |
| ST-23 | 編集の形 | 1度に1ファイル（API は20ファイルまで受ける）。中身を変えるまで「確かめる」は押せない。変更を作ったあとは、編集欄を読み取りだけにする（「編集に戻る」で作り直す） | 表示した差分と、保存するものを食い違わせない |
| ST-24 | 新しいファイル | パスを入れて「新しいファイルを作る」。daemon と同じパターンで確かめてから開く（扱えないパスは送らない）。もうあるパスなら、そのファイルを開く | 5.14 の4の1 |
| ST-25 | 資格の入力欄 | 中身の欄はすべて `type="password"`（`autocomplete="off"`、パスワード管理ソフトの保存の印も外す）。React の状態に入れず、「変更を作る」を押したら送る前に欄を空にする（ID の誤りなどで送らないときも空にする）。ID・App ID・Installation ID・クライアント ID はふつうの欄 | 5.14 の5「値を画面に残さない」 |
| ST-26 | 秘密鍵（PEM）の改行 | 1行の欄は改行を落とすので、`-----BEGIN … -----` と `-----END … -----` のあいだを64文字ずつに折り直して送る | GitHub App の .pem を type=password の欄で受けるため |

### 準備の画面（PR #33・#34）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| SU-1 | `GET /setup` の形 | 準備の確認（`aicoop check` と同じ判定。`daemon/src/setup/readiness.ts` に移し、CLI はこれを使って daemon の項目だけ足す）を、`steps`（company・claude・github・image の順。各段階は `ok` と `items`）と `others`（どの段階にも入らない項目。ほかのサービスの資格など）に分ける。company は `company:name`、claude は `secret:anthropic`、github は `secret:github`・`placeholder:your-org`、image は `image:*`・`os:*`。`ready` は4つの段階がすべて済んだとき。ほかに会社の名前・GitHub の資格の種類と部署の上限のリポジトリ・ログインとイメージの状態を返す | 5.14 の3「項目は aicoop check と同じ」 |
| SU-2 | daemon の中で意味のない項目 | `daemon`（制御サーバーが動いているか）・`daemon:reload`（読んだあとにファイルが変わったか）は `GET /setup` に入れない（CLI の `aicoop check` だけ） | 応える daemon は動いている。準備の画面の変更は、保存のたびに読み直す |
| SU-3 | 会社の名前の「済み」 | `company.name` が雛形の「わたしの会社」（`DEFAULT_COMPANY_NAME`、shared に移した）でなければ済み。`aicoop check` の項目には足していない | D-30。check の振る舞いを変えない |
| SU-4 | GitHub の資格の種類 | 準備の画面では、`github` の資格が `static_token` でも済みとする（`acceptStaticToken`）。`aicoop check` は今までどおり `github_app` でなければ知らせる | 資格の発行（`secrets/issue.ts`）は、どのサービスでも static_token をそのまま使う。5.14 の3の3「static_token か github_app」 |
| SU-5 | setup-token の動かし方 | **廃止（D-77。setup-token を動かさなくなった）**。`script` の中で `stty cols 2000 rows 50` にしてから `exec claude setup-token`（`setupTokenArgv` に幅を渡す。shared に移した）。環境変数は daemon のものに `BROWSER=true`（setup-token が自分でブラウザを開かない）と、なければ `TERM=xterm-256color`。claude が PATH になければ `~/.local/bin/claude` を使う。プロセスのグループごと止める（SIGTERM、2秒で SIGKILL）。Windows（win32）と macOS では始めない（`unavailable`。macOS はターミナルの `aicoop login` を案内する） | 標準入力が端末でないと擬似端末の幅が決まらず、URL・トークンが折り返される。自動起動の daemon は .profile を読まない（OP-3）。URL は準備の画面に出す（5.14 の3の2）。macOS の script（BSD）は標準入力が端末でないと「tcgetattr/ioctl: Operation not supported on socket」で終わり、daemon から擬似端末を作れない（CI の macOS で確かめた。node-pty などの部品は足していない） |
| SU-6 | ログイン用の URL の読み取り | **廃止（D-77。setup-token を動かさなくなった）**。画面のリンク（OSC 8）の行き先を先に見て、なければ画面の文字から。`https`・ホストは `claude.ai` か `claude.com`・ポートとユーザー名なし・パスに `/oauth/authorize`・4096文字まで・空白や制御の文字なし、のものだけ。最後に出たもの。60秒出なければ止めて失敗。画面の文字にするとき、列への移動（`ESC[nG`）を空白1つにする（`aicoop login` のトークンの読み取りも同じ） | 承認アプリが開く URL なので拒否側。本物の setup-token（2.1.332）は語のあいだを列への移動で空け、URL を OSC 8 で出す（WSL で確かめた） |
| SU-7 | 貼られたコードの形 | **廃止（D-77。setup-token を動かさなくなった）**。前後の空白を除いて 8〜512 文字、英数字と `-` `_` `.` `~` `#` だけ。制御文字・書式文字・行区切りは別の文で拒む。setup-token には「コード + `\r`」を書く。エラーの文にコードを入れない | 擬似端末への入力なので、制御の符号を入れさせない |
| SU-8 | ログインの成功の条件 | **廃止（D-77。setup-token を動かさなくなった）**。コードを渡してから60秒以内に setup-token が自分で終了コード 0 で終わり、画面からトークンを読み取れたときだけ、資格 `anthropic`（`anthropic_oauth`）の変更（署名を待つ）を作る。0以外・止めた・時間切れ・読み取れない・変更を作れない（上限など）は `login_failed`（422）で、何も作らない。画面の記録は2 MiB まで（古いものから捨てる）、終わったら0で埋めて捨てる | 5.14 の3の2「読み取れなければ失敗」。CL-24（`aicoop login`）は0以外でもトークンがあれば保存するが、こちらは拒否側に倒した。**setup-token の最後の画面（トークンの出し方）は本物でまだ見ていない** |
| SU-9 | ログインの状態と道 | **廃止（D-77。setup-token を動かさなくなった）**。状態は `starting`・`waiting_code`・`exchanging`・`done`・`failed`・`cancelled`・`expired`（メモリだけ）。ID は UUID。終わったものは30分覚える（記録は持たない）。取り消しの道 `POST /setup/claude-login/{id}/cancel` を足した（9.2 の表にない）。daemon を止めるときも取り消す。`POST /setup/claude-login/{id}/code` の本文は `{code}` だけ | 5.14 の3の2「同時に1つ・10分で取り消す」 |
| SU-10 | ApiErrorCode を2つ足した | `unavailable`（409。claude・script がない、Windows、イメージを作る部品がない。入れ方を文に入れる）・`login_failed`（422）（D-77：`login_failed` は消した） | 9.2 のエラーの一覧にない |
| SU-11 | 会社の名前の道 | `POST /setup/company {name}`（9.2 の表にない）。形は `aicoop init --name` と同じ（前後の空白を除いて1〜100文字、制御文字・書式文字・行区切りなし）。`aicoop.yaml` の `company.name` の値だけを置き換えた設定の変更を作る | 5.14 の3の1 |
| SU-12 | リポジトリの道と形 | `POST /setup/github/repositories {repositories}`（9.2 の表にない。1〜20個、重ねたものは1つに）。`isRepositoryPattern`（shared/api）：owner は英数字とハイフン（先頭は英数字、39文字まで）、repo は `*` か英数字と `.` `_` `-`（100文字まで、`.`・`..` は除く）。`your-org` の owner、`*/*`、空白、3区切りは拒む | 5.14 の3の3。拒否側 |
| SU-13 | your-org の書き換え | `groups.yaml` の `groups.<id>.ceiling[].params.repo` のうち、`your-org` を含む値を取り除き、入れたものを足す（同じ並びのほかの値は残す）。flow の並びは flow、block の並びは同じ字下げの block で、その値の範囲だけを置き換える（コメント・並び・ほかの行は1文字も変えない）。コメントの中の your-org と `roles.yaml` は書き換えない。your-org がもうなければ 409 `invalid_state`（設定の画面で書き換える） | 5.14 の3の3「groups.yaml の your-org/* の書き換え」。読み込みで効くのは ceiling（部署の上限）だけ |
| SU-14 | GitHub の資格の登録 | 新しい道は作らず、資格の画面と同じ `POST /secrets/changes`（id `github`、kind `static_token` か `github_app`）で作り、署名する | 5.14 の5「準備の画面の Claude と GitHub の登録も、これと同じ署名を通す」 |
| SU-15 | 箱のイメージ | `POST /images/build`（202。本文なし）・`GET /images/build`（`{build}`）。CLI の `aicoop daemon`（`aicoop start` も）が、`aicoop image build --home <home>` を子のプロセス（`NO_COLOR=1`）で動かすもの（`CliDeps.runImageBuild`）を `startDaemon` の `setup.runImageBuild` に差し込む。差し込みがない daemon・Windows では `unavailable`。段階は `[i/n] …` の行から読み、ログは最後の200行（1行500文字まで、制御の文字を除く）をメモリに。daemon を止めるときは子を止める。監査ログには書かない（`aicoop image build` も書かない。5.10 の表にない）。daemon のログに始めと終わりを書く | 4.4 の境界（Gondolin を daemon から呼ばない）。Gondolin は進み具合を process.stderr に直接書くので、子のプロセスにして行を受け取る |
| SU-16 | 準備の画面への案内 | 承認アプリを開いてログインを確かめたとき（パスキーでログインしたときも）、1回だけ `GET /setup` を読み、`ready` でなく、いまの画面が承認待ちの一覧（はじめの画面）のときだけ `#/setup` に移す。ほかの画面へのリンク（保留の詳細など）で開いたとき・読めないときは移さない | 5.14 の3「ログインしたあと、準備が済んでいなければ」。通知のリンクから承認に向かうのを邪魔しない |
| SU-17 | 承認アプリの道とナビ | `#/setup`。ナビの「設定」の前に「準備」を足した。印は daemon の `steps[].ok`（「✓ 済み」「○ まだ」） | 5.14 の3「何度でも開き直せる」 |
| SU-18 | ログイン用の URL を開くボタン | **廃止（D-77。setup-token を動かさなくなった）**。daemon が返した URL を `isClaudeLoginUrl`（shared/api に移し、daemon と同じもの）で確かめてから、新しいタブ（`rel="noopener noreferrer"`）で開くリンクにする。形が違えばボタンを出さない | 乗っ取られた setup-token・daemon の応答から、ほかの URL を開かせない |
| SU-19 | コードの欄 | **廃止（D-77。setup-token を動かさなくなった）**。ふつうの欄（`type="text"`、自動入力・スペルチェックなし）。React の状態に入れず、「コードを渡す」を押したら送る前に空にする。空・制御文字・512文字を超えるものは送らない（daemon も確かめる） | 1回だけ使うコードで、setup-token の外では使えないので、見えてよいとした |
| SU-20 | GitHub の資格の欄 | 資格の画面と同じ部品（ST-25・ST-26）。ID は `github` に決め、種類は `static_token`・`github_app` だけを選べる | 5.14 の3の3 |
| SU-21 | リポジトリの欄 | 1行に1つ（`,` でも区切る。前後の空白を除き、重ねたものは1つに）。`isRepositoryPattern` で確かめてから送る。your-org がもうなければ欄を出さず、いまのリポジトリと、設定の画面での書き換えを案内する | SU-12・SU-13 |
| SU-22 | イメージの進み具合 | 作っているあいだは、承認アプリの読み直しの間隔（5秒）で `GET /images/build` を読み直す（「進み具合を読み直す」も押せる）。段階と、ログの最後の30行を出す。終わったら準備の確認を読み直す | 5.14 の3の4「進み具合を出す」 |
| SU-23 | 済んだログインの変更 | **廃止（D-77。setup-token を動かさなくなった）**。資格 anthropic の変更を署名したら、「登録しました」を出し、もう一度ログインを始められるようにする。準備の画面を開き直したとき、終わったログインの変更は、資格がもう登録されていれば出さない | 使い終えた変更を、もう一度署名させない |
| SU-24 | コードの渡し方 | **廃止（D-77。setup-token を動かさなくなった）**。コードを書いてから 300 ミリ秒あけて、Enter（`\r`）を別に書く（人が貼ってから Enter を押すのと同じ） | 1回でまとめて書くと、Claude Code 2.1.332 は貼り付けとして扱い、入力欄にコードが出ないまま送られて、受け付けられないことがあった。同じアカウントでも、人が貼れば通った（2026-11-29 の試運転。中身までは見られないので確度は中） |
| SU-25 | Claude がコードを受け付けなかったとき | **廃止（D-77。setup-token を動かさなくなった）**。コードを渡したあとの画面に ✘ の行（`extractSetupTokenError`）が出たら、60秒待たずに止めて失敗にし、Claude の文言（トークンの形は伏せ、300文字まで）を理由に出す。ログにも残す（コード・トークンは出さない） | setup-token は、やり直せるエラーでは終わらずに「Press Enter to retry」で待つので、これまでは60秒後に「終わりませんでした」としか出せず、理由が分からなかった |
| SU-26 | 偽の setup-token | **廃止（D-77。setup-token を動かさなくなった）**。本物（2.1.332）と同じく、受け付けないときは ✘ の行を出して待つ（`reject`）。`FAKE_SETUP_TOKEN_STRICT_ENTER=1` では、コードと Enter が1つの塊で届くと受け付けない（daemon のテストではいつも付ける） | 本物の動きに合わせないと、SU-24・SU-25 の不具合がテストで見えない |
| SU-27 | 失敗したあとの承認アプリ | **廃止（D-77。setup-token を動かさなくなった）**。コードを渡して失敗したら、準備の画面を読み直したときに、制御サーバーで終わった（失敗・取り消し・期限切れ）同じログインの状態に合わせ、入力欄を閉じて「Claude にログインする」を出す | 終わったログインの入力欄が残り、そこへコードを渡して「このログインは失敗しました」と断られていた |

### 承認アプリのホーム（状態の分類）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| HM-1 | 分類の材料 | 承認アプリの中で作る（`lib/board.ts` の `classifyBoard`）。保留・申請は承認待ちの一覧と同じもの、タスクは終わっていない状態（上限500件）と、終わった状態（完了・失敗・時間切れ・報告なし。新しい順に100件）を数秒ごとに読む。7日以内でも、終わったものが100件を超えると古い失敗は出ない | daemon に道を足さずに済む。終わったものを全部は読まない |
| HM-2 | 取り消したタスク | どの列にも出さない | オーナーが自分でしたこと |
| HM-3 | 道具待ち（`blocked_host_tool`） | 対応待ちに出すが、「やり直す」「確認した」は付けない（タスクの詳細へのリンクだけ） | 道具が使えるようになれば、自分で順番待ちに戻る（5.5.3） |
| HM-4 | 「確認した」の覚え方 | `localStorage` の `aicoop.approver.seen`（タスクの ID と押した時刻）。7日で忘れ、500件まで。タスクの ID の形でないものは読まない・書かない。書けないときは開いているあいだだけメモリに覚える。ログアウトしても消さない | 5.8 の7「この端末だけ」。中身（目的など）は残さない |
| HM-5 | 「やり直す」で入れるもの | 社員・目的・完了の条件・背景・スレッド。時間制限は入れない（既定）。**背景が外から来た文章（`context_untrusted`）なら入れず、そう言う** | 外の文章を、ワンクリックでオーナーの書いた背景にしない（拒否側）。道は `#/tasks/new?from=<タスクの ID>`（形が違えば空の画面） |
| HM-6 | 「やり直す」を出す場所 | ホームの対応待ち（失敗・時間切れ・報告なし）と、終わったタスクの詳細（完了・取り消しも） | 完了したものを、もう一度頼むこともある |
| HM-7 | ナビとタブの題名の件数 | ナビの「ホーム」に、判断待ち + 対応待ちの件数。タブの題名も、承認待ちの件数から、この件数に変えた。「承認待ち」の件数はそのまま | 5.8 の7 |
| HM-8 | 準備の確認の読み方 | `GET /setup` は数秒ごとには読まず、開いたときと、ホームを開いたときに読む。準備の画面への案内（SU-16）も、この読んだものを使う（呼び出しを1回にした）。はじめの画面がホームのときも案内する。読めない（スマホ・P3）なら、準備の項目は出さない | 準備の確認はディスクを見る |
| HM-9 | 時刻の読めない失敗 | 終わった時刻・作った時刻のどちらも読めなければ、7日を過ぎたとはせず、対応待ちに残す | 見落とさせない（拒否側） |
| HM-10 | はじめの画面 | `#/`・空は、承認待ちの一覧からホームに変えた。見つからない画面のリンクもホームへ | 5.8 の4 (12) |


### PCへの通知

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| NT-1 | 見えていないタブの読み直し | ホームの分類の材料（保留・申請・終わっていないタスク・終わったタスク・稼働状況）だけ、60秒ごとに読む（`useResource` の `pollWhenHidden`、`usePolling` の4つめの引数）。通知を許していなくても読む。ほかの画面のものと準備の確認（`GET /setup`）は、今までどおり見えていないあいだは読まない | 通知と、タブの題名の件数（HM-7）のため。読むものを絞って、PC の負担を小さくする |
| NT-2 | 「増えた」の判定 | 件数ではなく、判断待ち・対応待ちの項目のキー（保留・申請・タスクの ID、`warnings`）で比べ、前に見ていなかったキーがあれば知らせる。本文の N はいまの件数。準備の残り（`setup`）は比べない。設定の警告は1つのキーなので、警告の数が増えただけでは知らせない | 1つ決まって別の1つが来たとき（件数は同じ）も知らせる。準備の確認は見えていないと読まないうえ、オーナーが自分で進めるもの |
| NT-3 | 比べ始め | 保留・申請・2つのタスクの一覧・稼働状況がすべて読めてから（`BoardValue.complete`）。はじめに読めたものは覚えるだけで、知らせない | 読み込みの途中で件数が増えたように見えて知らせないため（5.8 の8の1） |
| NT-4 | 「オーナーが見ていない」 | `document.visibilityState` が visible でないか、`document.hasFocus()` が false。見ているときは出さない | 最小化・別のタブだけでなく、ほかのアプリの窓の裏にあるときも知らせる |
| NT-5 | タブをまたいだ二重の防ぎ | `localStorage` の `aicoop.approver.notified`（キーと時刻。10分で忘れ、500件まで。キーは英数字・`_`・`-` の64文字までだけ読む）。知らせたキーと、見ているタブが見つけたキーを書き、ほかのタブは書かれたキーでは知らせない。2つのタブが同じ瞬間に読んだときは、2回出ることがある。Notification の `tag` は使わない | `tag` で置き換えると、2回目からの知らせが音もポップアップもなく置き換わるブラウザがある |
| NT-6 | 許可と止め方 | ホームのいちばん下の「PC への通知」：許可がまだなら「通知を許可する」（押したときだけ `Notification.requestPermission`）、許可済みなら「この端末で通知を止める」「通知を再開する」（`localStorage` の `aicoop.approver.notify.off`）、ブロックされていれば直し方の文、Notification がなければ「対応していません」。設定の画面には置かない | 開いただけで許可を求めない（5.8 の8の1）。設定の画面はファイルを書き換える画面なので |
| NT-7 | ブラウザの通知の形 | 題は「AIcoop 承認」、本文は「あなたの判断待ちが N 件あります」「あなたの対応待ちが N 件あります」（増えた列だけ、改行で）。押したら `window.focus()` して `#/home` に移り、通知を閉じる。`new Notification` が投げる（Android の Chrome）ときは何もしない | 5.8 の5 と同じく内容を出さない |
| NT-8 | 制御サーバーの見張り方 | 30秒ごとに state.db を読む（保留・申請・タスクの状態を変える場所には手を入れない）。`pending_owner` の保留と申請の ID、`failed`・`timeout`・`done_without_report` で `ended_at` が「起動した時刻」と「1時間前」の遅いほうより後のタスクの ID を、前に読んだものと比べる。起動して1回目は覚えるだけ。`notifications.desktop: false` のあいだも読み続け、覚えなおす | 状態を変える場所がいくつもあるので、読むだけにして入れ漏れをなくす。30秒の間に増えたものは1回にまとまる。止めていたあいだのものを、あとでまとめて知らせない |
| NT-9 | 制御サーバーの通知の文 | 題は「AIcoop」、本文は「あなたの判断待ちが N 件あります」（判断待ちに新しいものがあれば、いまの件数）と「うまく終わらなかったタスクが N 件あります」（前に読んだときから新しく終わった件数）。ログには、出せなかったことだけを daemon の1回の起動につき1回書く（文・件数・ID は書かない） | daemon には「確認した」がないので、タスクは新しく終わった件数にした。11.5 |
| NT-10 | 出し方の選び方 | macOS は `osascript`、Linux で WSL（/proc/version に microsoft）なら `powershell.exe`（PATH になければ `/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe`）、それもなければ `notify-send`、ほかの Linux は `notify-send`。Windows で直接動かしたとき・ほかの OS は出さない | 依存を足さない。WSL の自動起動（OP-2）は PATH に Windows のフォルダがないことがある |
| NT-11 | Windows のトースト | Windows PowerShell 5.1 から WinRT の `ToastNotificationManager` で出す。送り主は、登録なしで使える Windows PowerShell の AppUserModelID（通知に「Windows PowerShell」と出る）。`activationType="protocol"`・`launch` に `http://localhost:<port>/app/#/home`（押すと既定のブラウザで開く）。スクリプトは決まった形で、題・本文・URL は UTF-8 の base64 にして埋め、PowerShell の中で戻して XML のために escape する。全体は `-EncodedCommand`（UTF-16LE の base64）で渡す。`-NoProfile -NonInteractive -ExecutionPolicy Bypass` | シェルの文字列に何も挟まない。日本語を WSL の引数・コードページで化けさせない。アプリの登録（ショートカットと AppUserModelID）を install.ps1 に足さずに済む |
| NT-12 | WSL の裏の daemon から Windows を呼ぶ | 引き継いだ `WSL_INTEROP` のソケットがなければ（daemon を起こした wsl.exe が終わったとき）、`/run/WSL/1_interop`（init のもの）に替えて起動する | ランチャー・自動起動の wsl.exe は、daemon を裏で起こして先に終わる |
| NT-13 | プロセスの起動 | `child_process.spawn`（`shell: false`、入出力はつながない、`windowsHide`）。20秒で終わらなければ止める。終了コード 0 で成功 | 引数は配列で渡す。止まったままのプロセスを残さない |
| NT-14 | 差し込みとテスト | `startDaemon` の `desktopNotifier` は既定で出さない（`NO_DESKTOP_NOTIFIER`）。`aicoop daemon` が、`@aicoop/daemon` を読み込んだときの `defaultDesktopNotifier` を差し込む（`DaemonEntry.desktopNotifier`）。テストの偽の本体は持たないので、テストで本物の通知のプロセスは起きない | CLAUDE.md の「テストで本物のプロセスを起こさない」。CI の macOS で osascript が動かない |
| NT-15 | 止めるスイッチ | `aicoop.yaml` の `notifications.desktop`（真偽値、既定 true。`z.strictObject`）。読み直し（`aicoop reload`・設定の画面の保存）で効く。承認アプリの設定の画面には専用のスイッチを置かず、aicoop.yaml を書き換える（ホームの説明に書いた） | 設定の画面はファイルの編集なので、既存の署名つきの保存（D-28）をそのまま通す |
| NT-16 | クリックの動き | Windows のトーストは押すとホームを開く。macOS の `display notification` と `notify-send` は、押しても承認アプリを開かない | 依存を足さない（terminal-notifier・D-Bus のアクションなど） |

### CEO（P4 の一部）と CEOに任せる

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| CE-1 | ホストの道具の道具 | （P4 のホストの道具で解消。D-47〜D-49・HT-1〜）以前は `start_host_tool`・`stop_host_tool` を道具の一覧に出さず（呼べば `not_allowed`）、`get_status` の `host_tools` は `{available: false, message}` だった。「使える道具とルール」と雛形の `prompts/roles/ceo.md` にも、まだ使えないと書く | 5.12 はまだない。出して失敗させるより、見せないほうが迷わない |
| CE-2 | 禁止する道具 | 5.11 の2 の7つに、`Glob`・`Grep`・`LS`・`MultiEdit`・`NotebookRead`・`Task`・`Agent` を足す。`ceo-settings.json` の `permissions.deny` と、起動の引数の `--disallowedTools` の両方に並べる。`permissions.allow` は `mcp__aicoop__*` だけ。D-243 の5 で、組み込みの道具は `--tools` で許すもの（`WebSearch` か、なし）だけに絞るようにし、この禁止の並びは二重の守りとして残した | `Grep`・`Glob` もファイルを読める。サブエージェントは別の道具を持ちうる。知らない名前を書いても害はない（拒否側）。許可の要らない道具（`SendMessage`・`CronCreate`・`ToolSearch` など）は、禁止の並びに書いていなければ `-p` でも使えるので、禁止の並びだけでは足りない（D-243 の5） |
| CE-3 | 本物の Claude Code での確かめ | まだしていない。偽の claude（`testing/fake-host-claude.mjs`）で、引数・環境変数・作業ディレクトリ・道具ゲートを確かめただけ。`--print` で許していない道具を使おうとしたときに、確かめずに断るかどうか（`--allowedTools` の効き方）も、本物で確かめる。`--tools "WebSearch"`・`--tools ""` で、CEO の init の道具の一覧が `WebSearch`（とオフならなし）と道具ゲートの道具だけになることも、本物で確かめる（`--tools` があることは、WSL の Claude Code 2.1.332 の `claude --help` で確かめた。2026-12-08） | V-8：本物のログインが要る |
| CE-4 | CEO の環境変数 | `HOME`・`CLAUDE_CONFIG_DIR`（ホームの `.claude`）・`CLAUDE_CODE_OAUTH_TOKEN`・`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`・`DISABLE_TELEMETRY`・`DISABLE_ERROR_REPORTING`・`DISABLE_AUTOUPDATER`。箱なしのドライバーが足すのは `PATH`・`SystemRoot`・`PATHEXT`・`TEMP`・`TMP`・`LANG` だけ。`IS_SANDBOX` は付けない（D-78：`CLAUDE_CODE_OAUTH_TOKEN` は渡さない。ログインは CEO のホームの `.claude/.credentials.json` のハードリンク） | daemon の環境変数（ほかのソフトの資格など）を CEO に見せない。`HOME` だけだと、Claude Code がオーナーの設定を読むかもしれない |
| CE-5 | 箱なしのドライバー（`daemon/src/box/host.ts`） | `claude` だけを exec できる（ほかは例外）。資格・マウントを渡されたら作らない。シェルを通さずに起こし、POSIX ではプロセスのグループごと止める（SIGTERM、5秒で SIGKILL）。claude がなければ終了コード 127。`aicoop daemon` は Windows でも箱なしのドライバーを持つ（vm はない） | 4.4 の境界。CEO はホストで動くので、動かせるものを1つにする |
| CE-6 | `assign_task` の範囲 | 部署 `ceo`・`executives` には振れない（`not_allowed`）。`member` はその部署の AI の社員で、この daemon で動かせる者だけ。1回の実行で20件まで（21件目から `not_allowed`） | 部長は CEO から独立したレビュー役（D-08）。CEO が自分に振り続けるのを防ぐ。乗っ取られた結果を読んで振りすぎるのを止める |
| CE-7 | `assign_task` の背景 | 外から来た文章として囲む（`context_untrusted`。背景が空なら囲まない）。目的・完了の条件は囲まない | CEO は外から来た文章（タスクの結果）を読んで書くので、背景にそれが混ざりうる |
| CE-8 | CEO のスキル | 渡さない（`runtime/<run_id>/` には `etc/mcp.json`・`etc/ceo-settings.json` だけ。どちらも `0600`） | スキルを読む道具（Read）がない。ホストの `~/.claude/skills` も読ませない |
| CE-9 | `POST /ceo/messages` | 本文は `{message}` だけ（1〜2000文字、改行とタブ以外の制御文字は不可、知らないキーは不可）。目的 = message、完了の条件は決まった文、背景は空、スレッドは毎回新しい、時間制限は既定。CEO がいない・動かせない：`422 no_ceo`（新しいエラーのコード）。`GET /status` に `ceo: {member_id, name} \| null` を足した | 9.2 の表に形がない。オーナーの文章なので囲まない |
| CE-10 | 元のタスクの記録 | `tasks.source_task_id`（state.db の版3。索引つき）。`assign_task` では CEO のタスク | `trigger_id` は `triggers.yaml` の ID なので、意味を混ぜない |
| CE-11 | `get_status` の中身 | タスクは ID・部署・社員・トリガー・状態・時刻・`source_task_id` だけ（目的などの文章は出さない）。部署・社員の名前（オーナーの設定）は出す。保留は数だけ | 文章は囲んで返したい（`read_task_result`）。JSON の中の文章は囲めない |
| CE-12 | `read_task_result` の細部 | どの部署のタスクも読める（CEO のタスクも）。記録のときに確かめたパス（R-12）も、読むときにもう一度確かめる（`..`・`.`・空の区切り・絶対パス・`\`・`:`・制御文字は読まない。1区切りずつ lstat し、開いたあとも fstat でふつうのファイルか見る）。テキスト：NUL を含まず、UTF-8 として読める。20KB は 20480 バイトで、テキストでないファイルは数えない。ファイルのパスも囲みの中にだけ書き、外には数（`count`・`included`・`truncated`）だけを出す。**SEC-4 で変えた**：その部署の箱が動いているあいだは読まない。開いたものが確かめたものと同じか（`dev`・`ino`）も見る | パスも箱の中で決められる文字列 |
| CE-13 | 承認アプリの「CEOに頼む」 | ナビゲーションには、`GET /status` の `ceo` が null でないと分かったときだけ出す。画面を直接開いたら、CEO がいないことと、手動のタスクへのリンクを出す。入力は1つ（2000文字まで）。作ったら CEO のタスクの画面へ移る | 5.8 の4 (8)。いない CEO に頼めるように見せない |
| CE-14 | `POST /tasks/{id}/ask-ceo` の形 | 本文は `{}` だけ（キーがあれば 400。CEO に渡す文はオーナーにも変えさせない）。新しく作れば 201・`created: true`、同じものがあれば 200・`created: false`。CEO のタスクは `manual`（優先度0。オーナーが押したので）、完了の条件は決まった文、背景は空、時間制限は既定 | 9.2 の表に形がない |
| CE-15 | 「同じもの」の見分け方 | `source_task_id` が元のタスク、社員が CEO、トリガーが `manual` で、まだ終わっていない（`queued`・`starting`・`running`・`waiting_limit`・`blocked_host_tool`）もの。探すのと作るのを1つのトランザクションで行う。CEO のタスクが終わった（完了・失敗・取り消し）あとなら、もう一度押すと新しく作る | 二度押し・2つのタブで、CEO のタスクを2つ作らない |
| CE-16 | 元のタスクの状態 | 変えない（失敗のまま）。対応待ちから外すのは承認アプリの分類だけ | daemon の状態を変えない（5.8 の7）。CEO が直せなかったときに、元の記録が残る |
| CE-17 | 対応待ちから外す条件 | 承認アプリが読んだタスクの中に、トリガーが `manual` で `source_task_id` がそのタスクで、取り消していないものがあるとき。トリガー `ceo`（CEO の `assign_task` で作ったもの）では外さない。取り消した CEO のタスクは読まない（HM-1 の一覧に入らない）ので、元のタスクは対応待ちに戻る。CEO のタスクが終わったものの100件（HM-1）から落ちると、元のタスクが7日以内なら対応待ちに戻ることがある | CEO の `assign_task` の元は CEO のタスクなので、混ぜると失敗した CEO のタスクが消えてしまう |
| CE-18 | 押したあとの表示 | ボタンのところに「CEO に任せました：CEO のタスク <ID>」（同じものなら「すでに CEO に任せています」）を出し、タスクの一覧を読み直す。CEO のタスクのカードと詳細には「うまくいかなかったタスク <ID> を、CEO に任せたものです」と元へのリンクを出す。元のタスクの詳細で、すでに任せたかは、もう一度押すまで分からない（押しても新しくは作らない） | 詳細の画面で CEO のタスクを探すために、タスクを全部は読まない |
| CE-19 | 元のタスクが CEO のタスクのとき | 断らない（CEO のタスクについても CEO に任せられる）。CEO は `assign_task` で CEO の部署に振れない（CE-6）ので、やり直しは頼めず、報告するだけになる | オーナーが押したときだけ作られるので、ひとりでに繰り返すことはない |

### GitHub トリガー・上流MCP・スキル（P3）

`github` トリガーの受け取りの順と、`*` の変数・Bot・`filter` の見方は設計書 D-40、上流MCPは D-41、道具の説明文の固定は D-42 に記録した。ここにはそれより細かいものを書く。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| GH-1 | 中継との境目 | `DaemonHandle.handleGithubWebhook({ headers, rawBody })`（`triggers/github.ts` の `createGithubWebhookHandler`）。`rawBody` はバイト列（`Uint8Array`）で、文字にしてから渡さない。戻り値は `accepted`（タスクの ID）・`ignored`（理由）・`rejected`（理由）。同期で返す | 署名は受けたバイト列そのもので確かめる。中継は信じず、すべてここで確かめる |
| GH-2 | ヘッダー | 名前の大文字・小文字は問わない。同じ名前が2つ（配列で2つ、大文字・小文字違い）なら捨てる。1つだけの配列は受ける | どちらを確かめたか分からなくならないように |
| GH-3 | 署名の形 | `sha256=` と64桁の16進の小文字だけ。大文字・`sha1=`・前置きなし・前後の空白は捨てる | GitHub が送る形だけ。拒否側に倒す |
| GH-4 | 配達IDの形と保存 | `^[A-Za-z0-9-]{1,64}$`（ほかは `bad_headers`）。署名を確かめたあと、本文を読む前に記録する（JSON でないもの・ping・表にないイベントも記録する）。`audit.retention_days` を過ぎたものは1日1回消す | 消したあとの古い配達の送り直しは止められない（残るリスク。GitHub の署名に時刻が入らないため） |
| GH-5 | 本文の形 | UTF-8 の JSON のオブジェクトだけ（`bad_payload`）。Webhook の Content type は `application/json` にする（form の形は受けない） | 設定の誤りを黙って受けない |
| GH-6 | イベント名 | `X-GitHub-Event` は `^[a-z_]{1,64}$`、`action` が文字ならつなぐ。`ping` は `ignored`（`ping`） | GitHub がフックを作ったときに送る |
| GH-7 | テンプレートの値 | 数は10進の文字、文字はそのまま、ないもの・null・ほかの型は空の文字。`*` の変数は 20000 文字で切って印を付ける。ほかの変数は改行・制御文字・見えない書式文字を空白にして1行にし、200 文字で切る。値の中の `{{ }}` は展開しない（`shared` の `expandTemplate`） | 本文の長さで背景が大きくなりすぎないように。番号・URL・ブランチ名でも、外の人が改行で別の行を作れないように |
| GH-8 | スレッド | 展開して前後の空白を除き、200 文字で切る。空になれば `task-<task_id>` | 7.2 のスレッド名の形 |
| GH-9 | 合うトリガーが複数・作れないとき | 合うものごとに1つずつ作る。社員を動かせない・タスクを作れない（目的が空になったなど）ものはログに残して飛ばす。1つも作れなければ `ignored`（`no_matching_trigger`） | 5.5.2 の7 |
| GH-10 | ログ | 配達ID・イベント名・結果・理由・タスクとトリガーの ID だけ。秘密・署名・本文・題名は書かない。監査ログには、タスクの `task.state` のほかは書かない | 5.10 の表に Webhook の種類がない |
| GH-11 | `/status` の `enabled` | `enabled` で、`relay.url` があり、社員を動かせる github トリガーだけ true（DM-11 を置き換えた） | 「この daemon が実際に起こすか」にそろえる |
| GH-12 | `pull_request.head.ref` | 6.6 の表のとおり `*` ではない（目的・スレッドにも使える）。ただし GH-7 で1行にする | フォークのブランチ名は外の人が決めるが、Git の ref に使える文字は限られる。表を変えるならオーナーが決める |
| UM-1 | 上流の資格の種類 | `static_token` だけ（`Authorization: Bearer <token>`）。資格がない・種類が違う上流には、資格なしでもつながない（ログに警告） | 6.8「kind: static_token」。資格なしで外の人のサーバーに名乗らずにつながない |
| UM-2 | つなぐ・一覧を読む待ち | 15秒。ページは20回・500個まで | 箱を起こす前に待つので、長く止めない |
| UM-3 | リダイレクト | 従わない（`redirect: "error"`、SDK の `same-origin`） | 資格を別の宛先へ送らない |
| UM-4 | `fetch` | 上流へは daemon の本物の fetch を使う（資格の発行のテスト用の `env.fetch` は使わない） | 資格の発行の偽物に、上流の資格を渡さない |
| UM-5 | CEO（none） | 上流MCPにつながない（道具は D-33 のものだけ） | D-33 |
| UM-6 | 引数 | JSON のオブジェクトでなければ上流に送らず `invalid_input` | 9.3 |
| UM-7 | 結果 | `content` と `isError` だけを返す（`structuredContent` などは渡さない）。中身は囲まない | D-41 |
| UM-8 | 呼び出しの途中で説明文が変わったとき | 実行のあいだの一覧は変えない。次の実行で確かめる | D-41（一覧はその実行のあいだ変えない） |
| UM-9 | 監査ログ | 道具ゲートの `gateway.call`（道具名 `<上流のID>__<道具名>`、引数のハッシュ、成否。上流の `isError` は失敗）。説明文の変化そのものは監査ログに書かない（承認の `approval` は残る） | 5.10 の表に種類がない |
| PIN-1 | 承認の `approval_id` | 同じトランザクションで書いた `approvals` の行（`tool_pin`・ID が同じで、いちばん新しいもの） | `ApprovalTarget.apply` に承認の ID が渡らない |
| PIN-2 | 却下したあと | `pending_status: rejected`。`GET /tool-pins` と OS の通知には出さない。承認の対象としては `awaitingOwner: false` | D-42 |
| PIN-3 | OS の通知の数え方 | （上流, 道具, 変わったあとのハッシュ）ごとに1つ。道具の名前は通知に出さない | 5.8 の8 |
| PIN-4 | 承認アプリの画面 | 承認待ちの一覧とホームの「あなたの判断待ち」に「道具の説明が変わった」を出し、詳細（`#/pending/tool/<上流のID>.<道具名>`）で前と後の説明文・入力の形を外から来た文章として並べ、承認・却下する | 5.3.5 の2「承認アプリに知らせる」 |
| PIN-5 | 古い制御サーバー | `GET /tool-pins` が 404 なら、承認待ちはないものとする（エラーを出さない） | P2 の daemon とつないでも画面が壊れない |
| PIN-6 | この端末の控え（cache） | 道具の承認待ちは控えに残さない（届かないときは出さない） | 上流が書いた文章を端末に残さない |
| SK-1 | スキルの中のハードリンク | 複製しない（ログに警告。リンクと同じ扱い） | 名前がほかにもあるファイル（`secrets.json` など）の中身を、箱へ持ち込まない |
| SK-2 | P3 のスキルの範囲 | 5.3.6 の1・2 は P1 で作ってある（`run/runtime-files.ts`、R-15、A-13、V-6、`run/execute.test.ts` の 5.3.6）。P3 では SK-1 だけを足した。CEO には渡さない（CE-8） | 設計書 5.3.6 にほかの仕様がない |


### 中継とスマホ（P3）

設計書に書いたもの（D-35〜D-39）のほかに、実装で決めた細かいこと。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| RL-1 | 中継の会社の登録の道 | `POST /v1/companies`（本文は `{company_id}` だけ）。中継に `REGISTRATION_SECRET` があれば `Authorization: Bearer <合言葉>` を求める（違えば 401）。同じ会社の2回目は 409（会社トークンを作り直させない）。トークンは32バイトの乱数（base64url） | 9.1 に「登録して会社トークンを得る」だけがある。自分で建てた中継を、ほかの人に使わせないため |
| RL-2 | 認証のしかた | WebSocket につないだあと、はじめのフレームで `{type:"auth", token}`。10秒来なければ 4401 で閉じる。PC・端末とも同じ。ペアリングの途中の端末はトークンなし（窓が開いているときだけ `ready`） | ブラウザの WebSocket はヘッダーを付けられない。URL に載せると中継のログに残る |
| RL-3 | AAD | `{v, id, from, to, ts, pub?}` の正規化JSON の UTF-8（D-35） | 宛先・送り手・時刻の書き換えを、暗号の確かめで見つける |
| RL-4 | ペアリングの途中の端末の名前と鍵 | `pair:<16バイトの乱数、base64url 22文字>`。封筒に `pub`（X25519 公開鍵）を付ける。`pub` はこのときだけ付けてよい（ほかの送り手が付けたら形の誤り） | PC はまだその端末の鍵を知らない |
| RL-5 | 送り直しの防ぎ方 | PC：封筒の `nonce` を `used_nonces` に `relay:<nonce>`、期限は封筒の時刻＋25時間。時刻は「24時間＋10分前〜5分先」だけ受ける。スマホ：封筒の ID を2048個まで覚え、同じものは捨てる。答えは自分が出した `rpc_request` の ID とだけ組にする | 中継は24時間まで保管するので、その間の送り直しも止める。state.db の表を足さない |
| RL-6 | 封筒の形の確かめ | 知らないキー・送り手と宛先が同じ・ID が ULID でない・時刻がミリ秒つきの UTC でない・nonce が24バイトでない・暗号文が base64url でないものは、読まずに捨てる | 拒否側 |
| RL-7 | 大きさの上限 | 1フレーム 1 MiB（＋4 KiB）。Webhook の本文 512 KiB（base64url にして 1 MiB に収まる）。Node.js の中継は WebSocket の1メッセージを 2 MiB まで | Workers の WebSocket と Durable Objects の保存に収まる大きさ。GitHub の Webhook はふつう数十 KB |
| RL-8 | 中継が持つもの | 会社トークン・端末トークン・Webhook の URL のトークンは SHA-256（base64url）だけ。比べるのは時間が一定の比較。端末ごとのプッシュの購読、宛先ごとの保管（目次と本文） | 中継の保存が漏れても、なりすませない |
| RL-9 | 暗号の中身の `event` | P3 はペアリングが済んだ知らせ（`paired`）だけ。状態の変化は、承認アプリが `rpc_request` で読み直す（PC のブラウザと同じ間隔） | 差分を送る形を決めずに済む。読み直しは中継に中身を見せない |
| RL-10 | Webhook で PC に渡さないヘッダー | `cookie`・`authorization`・`host`・`connection`・`keep-alive`・`upgrade`・`transfer-encoding`・`cf-*`・`x-forwarded-*`・`x-real-ip`・`true-client-ip`・`forwarded`。64個まで・1つ 8 KiB まで | 接続元の IP など、要らない個人の情報を PC に残さない |
| RL-11 | 中継のペアリングのコードの結び付け | はじめに `/pairing/options` を送ってきた `pair:<id>` と鍵に結び付け、ほかの `pair:<id>`・ほかの鍵・中継を通さない呼び出しからは `pairing_invalid`（違うコードとして数える）。`localhost` のペアリングに中継の呼び手は使えない | 中継が途中で端末を差し替えられないように |
| RL-12 | Webhook の確かめ | 中継の受け口では確かめず、ヘッダーと本文のバイト列をそのまま `handleGithubWebhook`（D-40。署名・配達ID で送り直しを止める）に渡す。中継の本文の上限は 512 KiB（D-40 の 1 MiB より小さい） | 確かめを1か所にまとめる |
| RL-13 | 本物の Cloudflare | `wrangler.toml`・`src/worker.ts` を置いたが、`wrangler deploy` で動かしては確かめていない。Durable Object は WebSocket の休止（hibernation）を使わない（つないでいるあいだは Durable Object が起きている）。型は Cloudflare の型定義を入れず、使う分だけを書いた。`wrangler` は依存に入れず `npx wrangler` で使う | 本物のアカウントを使わない約束。workerd を CI に入れない |
| RL-14 | 中継の鍵の置き場所 | `~/.aicoop/state/relay.json`（0600。`state/` は `.gitignore` に入っている。中身は PC の X25519 秘密鍵・会社トークン・Webhook の URL のトークン）。`relay.url` か `company_id` が違えば使わない（つながない）。壊れていれば中身を出さずにログに残し、つながない | D-39。設定の画面（6.1 の yaml と prompts だけ）にも出ない |
| RL-15 | スマホのセッション | ログインで作り、端末ごとに1つ（新しくログインしたら前のものは消す）。期限は PC と同じ8時間。daemon を起動し直すと消える。ログアウト・端末の取り消しで消す | AP-8 と同じ考え |
| RL-16 | プッシュ通知を頼むとき | 2秒ごとに `pending_owner` の保留と一時権限の申請の ID を読み、前に読んだものに無い ID があれば、有効なスマホの端末（作った順に32台まで）へ `push_hint`。件数はいまの承認待ちの数（9999まで）。中継につながっていなければ送らない（あとから送り直さない） | 11.2 の5秒以内。PC の OS の通知（5.8 の8の2）と同じく、起動したときにあったものでは知らせない |
| RL-17 | 承認アプリ（スマホ）が残すもの | localStorage に、会社の ID・PC の公開鍵・この端末の X25519 鍵ペア・端末の ID と端末トークン。ログアウトでは消さず、`forget` で消す。新しい QR コードを読んだら新しい鍵ペアで登録し直す | パスキーの秘密鍵は認証器の中。鍵ペアを盗まれても、パスキーがなければログインも承認もできない |
| RL-18 | 中継から開いたかの見分け | `https:` で、ホスト名が `localhost`・`127.0.0.1`・`[::1]` でないとき | PC のブラウザは http://localhost で配る |
| RL-19 | 承認アプリのプッシュ通知の購読 | ホームの「このスマホで通知を受け取る」を押したときだけ許可を求め、`/v1/push/vapid-public-key` の鍵で購読を作って `push_subscribe`。Service Worker は本文が「承認待ちが N 件あります」の形のときだけそれを出し、ほかは「承認待ちがあります」。押すとホームを開く | 5.8 の8の1 と同じく、開いただけで許可を求めない。中継が変な文を送っても出さない |
| RL-20 | 中継の CSP | daemon の AP-19 と同じ。`connect-src` に `wss://<中継のホスト>` を足した | 同じオリジンの WebSocket を確実に許すため |
| RL-21 | github トリガーとのつなぎ | `startDaemon` の中で、中継の `webhook` を `handleGithubWebhook({headers, rawBody})` に渡す。結果（受けた・捨てた）は github トリガーがログに残す | D-40 の受け口をそのまま使う |
| RL-22 | `aicoop pair` の終わり方 | `--local` と同じ（`y`・`yes`・`はい` で有効、N で 1、Ctrl+C で 130、端末からでなければ 2）。QR コードは `qrcode` でターミナルに出し、URL も並べて出す | AP-22 と同じ |
| RL-23 | 中継の資格の画面 | 中継の登録・状態は CLI（Bearer）と PC のブラウザのセッション（D-145 で変えた）。スマホ（中継）からは 404 | 設定・資格と同じく、中継の道からは権限の広がる操作をさせない（D-27 の考え） |

### 依頼票とホストの道具（P4）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| TK-1 | `request_department` を見せる社員 | 部署の `can_request` が空でない社員（CEO を除く）。`to` の入力のスキーマには、その部署の `can_request` だけを `enum` で並べる | 5.3.3 の「can_request を持つ部署の社員」。出せる相手を AI に伝える |
| TK-2 | 確かめる順と入力の上限 | 入力の形（`invalid_input`。目的・完了の条件は2000文字、背景は32000文字、制御文字と文字の向きを変える文字は不可、知らないキーは不可）→ `can_request`（`not_allowed`）→ 深さ（`too_deep`）→ 今日の件数（`daily_limit`）→ スレッド（`invalid_input`）→ 受け手（`no_intake`）。受け手の部長・社員をこの daemon で動かせなければ `not_allowed` | 5.6 の1 の表の順。上限は `assign_task`（CE-6）と同じ |
| TK-3 | 「今日」 | `aicoop.yaml` の `timezone` の0時から。数えるのは作った依頼票（状態は問わない）。数えるのと作るのは1つのトランザクション | 5.6 の1。同時に来ても上限を超えない |
| TK-4 | 依頼票のレビュー | `review_decision` の `item_id` に `k_` を受ける。担当（`manages` が依頼先）の `pending_review` だけ。担当外と無いものは同じ `not_allowed`（HL-12）。`pass` で `assign_to` がない・依頼先の部署の AI の社員でないものは `invalid_input`、動かせない社員は `not_allowed`。`reject` の `assign_to` は使わない | 5.6 の3 |
| TK-5 | 依頼票から作るタスク | レビュー：役員室の部長に `review`（優先度1、背景は依頼の中身を囲む、スレッドは毎回新しい。目的に受け手の候補の社員を書く）。受け手：`ticket`（優先度2）、スレッドは依頼票の `thread`（既定 `ticket-<ticket_id>`）、目的は「部署 <依頼元> からの依頼票 <ID>：<目的>」、背景は囲む、`reply_as` は依頼票のもの | 5.6 の2・4。部長が `assign_to` を選べるように |
| TK-6 | 返しのタスク | 依頼を出した社員に `ticket`（優先度2）、スレッドは依頼を出したときのスレッド、`ticket_id` は依頼票。背景（届いたファイルの一覧と受け手の要約、却下の理由など）は囲む。依頼元の社員がいない・動かせないときは作らない | 5.6 の6。受け手の要約は AI社員が書いたもの |
| TK-7 | 依頼票を終えるところ | 実行がタスクを終わりの状態にしたとき（`RunEnvironment.onTaskFinished`）と、1分ごとの見直し（API での取り消し・再起動で終わったものを拾う）。何度呼んでも、`accepted` のものだけを変える | 取り消しは実行を通らないことがある |
| TK-8 | 複製の上限 | 1つ50MiB・合計200MiB。受け手の作業フォルダの中の、リンクを通らないふつうのファイルだけ（`..`・絶対パスなどは読まない）。写せなかったものは、返しのタスクの背景に理由だけを書く | 大きなファイルで PC のディスクを埋めさせない |
| TK-9 | 複製先の守り | 依頼元の `/work/inbox/<ticket_id>/` の途中にリンクやフォルダでないものがあれば、何も写さない。ファイルは無いものだけを作る（`O_EXCL`、POSIX は `O_NOFOLLOW`）。残るリスク：確かめてから書くまでに、依頼元の箱が途中のフォルダをリンクに差し替えると、作業フォルダの外に新しいファイルを1つ作りうる（上書きはしない）。**SEC-2 で変えた**：まず `state/inbox/` に写し、依頼元の箱が動いていないときに届ける | 依頼元の箱は、複製のあいだも動いていることがある |
| HT-1 | `generate_image` を見せる社員 | 役職の `tools` に `generate_image` を持つ社員だけ。持たない社員は一覧に出ず、呼べば `not_allowed`（道具待ちにもならない） | 5.3.3 |
| HT-2 | 起動の前の確認の `--listen` | `--listen 127.0.0.1` か `--listen=127.0.0.1` がちょうど1回。ほかの値の `--listen`（`0.0.0.0`・`localhost`・`127.0.0.1,0.0.0.0` など）があれば不可 | ComfyUI の `--listen` は複数のアドレスをとれる。迷うものは拒否側 |
| HT-3 | `custom_nodes/` の数え方 | D-48。読めなければ起動しない。フォルダがなければ空として数える | 5.12 の3 |
| HT-4 | 起動の待ち方 | `health` を1秒ごとに見る（1回2秒で打ち切り）。`start_timeout_seconds` を過ぎたら止めて `stopped`（理由つき）。起動の途中で終わったら `stopped`（終了コードとログの場所）。同時に2回起動しても1つしか起こさない | 5.12 |
| HT-5 | 外で動いているとき・再起動 | D-48 | 確認を通っていないものを使わない |
| HT-6 | 道具に渡す環境変数 | daemon の環境変数から、名前が `CLAUDE_CODE_OAUTH_TOKEN`・`ANTHROPIC_*`・`AICOOP_*`・`GITHUB_TOKEN`・`GH_TOKEN`・`GITHUB_PAT*`・`*_API_KEY`・`*_SECRET*`・`*_TOKEN`・`*PASSWORD*` のものを除く。標準出力・標準エラーは `logs/host-tool-<id>.log`（`0600`）に足す | GPU のための変数（`CUDA_*` など）は要る。資格は ComfyUI に要らない |
| HT-7 | 起動・停止の監査ログ | `host_tool.state`：プロセスを起こしたとき `start`（操作した者）、止めると決めたとき `stop`。ひとりでに止まったときは `stop`（`system`）。確認に通らなかったときは書かない（承認アプリとログに理由） | 5.10 |
| HT-8 | プリセットの置き換え | D-49。プリセットのファイルは1MiBまで、JSON のオブジェクトだけ。`presets_dir` がなければ `~/.aicoop/host_tools/comfyui/presets`。名前は英数字・`_`・`-` で64文字まで | プロンプトでワークフローの形を変えさせない |
| HT-9 | 道具待ちと、ほかの終わり方 | D-47。順は、取り消し → 利用枠 → 道具待ち → （時間切れ・報告・終了コード） | 利用枠で止まったなら、先に枠を待つ |
| HT-10 | CEO のタスクの「同じもの」 | CEO の、トリガー `ceo` で、目的が「ComfyUIの起動が必要（」で始まり、まだ終わっていないもの | 5.12 の6「まだ終わっていないものがあれば作らない」 |
| HT-11 | 本物の ComfyUI での確かめ | まだしていない。偽の ComfyUI（`testing/fake-comfyui.mjs`。`/system_stats`・`/prompt`・`/history`・`/view` だけ）を本物の起動のしかた（`host_tools.yaml` の `start`）で起こして確かめた。GPU は使っていない | 本物の ComfyUI の API の応答の細部（`history` の形など）は、実機で確かめる |
| HT-12 | 画像の保存先の守り | 呼んだ部署の `/work/images/<task_id>/` の途中にリンクなどがあれば保存しない。ファイルは無いものだけを作る（TK-9 と同じ。残るリスクも同じ） | 呼んだ箱は、保存のあいだも動いている |
| HT-13 | 承認アプリのホストの道具の画面 | 状態（記号と文）・起動した時刻と者（CEO なら社員 ID、オーナーなら「オーナー」）・理由。止まっている・確認に通らなかったときは「起動する」、動いている・起動中は「止める」。`GET /status` を読み直して見せる | 5.8 の4 (7) |
| P4-1 | S-3 の受け入れのデザイン部の箱 | 設計書の例（6.3）と同じ `srt`（はじめは `srt` の箱がなかったので `vm` で通し、D-50 のあとで `srt` にした。受け入れの箱は偽物なので、srt のドライバーそのものは `box-srt` の結合テストで確かめる）。SNS への投稿は、組み込みにないサービス（テストの中の `services/sns.yaml`、`sns.post.create` を `mode: hold`）で、6.3 の例の `x.post.create` の代わりにした | `srt` は別の作業。依頼票・ホストの道具・重い操作の流れは箱の種類によらない |

### Claude のログイン（D-77〜D-80、D-89〜D-91）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| LG-1 | ログインの場所 | **D-89 で改めた**：`daemon.home` の `claude/`（`aicoopClaudeConfigDir`）。`aicoop daemon`・`aicoop login`・`aicoop check` は CLI の `--home` で決め、`startDaemon` は既定を持たない（テストが本物のログインを見ないように）。場所のフォルダがシンボリックリンク・フォルダでない・ほかのユーザーのものなら使わない（`lstat`）。制御サーバーの `CLAUDE_CONFIG_DIR`・OS のホームの `.claude` は、前の形の案内（LG-13）にだけ使う | オーナー個人のログインと分ける。場所を `~/.claude` へのシンボリックリンクにして元に戻すことを許さない |
| LG-2 | ログインしたかの確かめ | `lstat` で、ふつうのファイル・シンボリックリンクでない・同じ uid。そのあとホストの `claude auth status --json` を、`CLAUDE_CONFIG_DIR` を同じ場所にし、`CLAUDE_CODE_OAUTH_TOKEN`・`ANTHROPIC_API_KEY`・`ANTHROPIC_AUTH_TOKEN` などを外して動かす（15秒・64 KiB まで）。`loggedIn: true` かつ `authMethod: "claude.ai"` だけ済み。読めない出力・動かせないは済んでいない。`email` などは捨てる | 中身を開かずに確かめる（D-77）。環境変数のトークンで「ログインしている」と答えさせない |
| LG-3 | 実行の始まりで確かめること | `lstat` の確かめだけ（`claude auth status` は動かさない）。ログインがなければ、箱を起こさずに日本語の理由（ログインの手順つき）で `failed` | 実行ごとにホストの Claude Code を動かさない。期限切れは Claude Code 自身が認証の失敗として出す |
| LG-4 | ハードリンクの作り方 | 掃除（5.4.4）とホームの `CLAUDE.md` のあとで、社員の `.claude` が本物のフォルダかを `lstat` で確かめ、残っている `.credentials.json` を辿らずに消してから `link`。作ったあと inode と dev を比べ、覚えておく（LG-14）。実行の終わり（`#teardown`）に名前だけ消す。D-89 で元は `daemon.home` の中になったので、`EXDEV` は起きにくい | 箱が前の実行で置いたもの（攻撃者のログインなど）を使わせない |
| LG-5 | 箱の中で名前を付け替えさせない方法（`BoxSpec.pinnedFiles`。D-90 で「書けなくする」から改めた） | srt：設定の `allowWrite` に、マウントのあとでこのファイルを足す（`denyWrite` は空）。bubblewrap が `--bind <file> <file>` で重ねるので、`rename`・`unlink` は `EBUSY`、追記・`chmod` は通る（WSL2 の srt 0.0.83 で確かめた）。vm：ホームのマウントを `ShadowProvider`（`writeMode: "deny"`、`denyWriteErrno: EBUSY`、`denySymlinkBypass` は既定の true）で包み、そのパスへの `rename`（どちら向きも。Gondolin は `EXDEV` を返す）・`unlink`・`mkdir`・`rmdir`・`symlink` だけを断る。書き込みの `open`・`chmod` は通す | Claude Code 2.1.332 は `rename` が `EXDEV`・`EPERM`・`EEXIST`・`EBUSY` で失敗するとその場で書く（D-90）。名前を付け替えられると、更新したトークンが共有の場所に戻らない |
| LG-6 | 断る Anthropic のホスト | `anthropic.com`・`claude.ai`・`claude.com` そのものとその下（大文字・末尾の点・ポートは除いて比べる）で、素通しの宛先にないもの。理由は `not_allowed`。srt は CONNECT を `403`、平文の HTTP は本文を読まずに `403`。vm は資格プロキシのフックの最初で `403`。箱（と CEO）の素通しの宛先は、設定の `anthropic_passthrough_hosts` に `platform.claude.com` を足したもの（`boxPassthroughHosts`。D-90。`x.platform.claude.com` などは足さない） | 名前が似ているだけのホスト（`notclaude.ai` など）は、今までどおり判定する。更新先だけを足し、ほかの Anthropic のホストは開けない |
| LG-7 | `aicoop login [--relogin]` | Linux だけ（Windows は WSL2、macOS はまだ使えないと言う）。すでにログインしていれば何もせず 0（`--relogin` を案内）。端末でなければ 2（場所も作らない）。場所のフォルダを `0700` で作り（広ければ絞る。シンボリックリンク・ほかのユーザーのものなら 1）、`CLAUDE_CONFIG_DIR=<home>/claude` を重ねて、`claude`（PATH か `~/.local/bin/claude`）の `auth login` を `stdio: inherit` で動かし（記録しない）、終わったら `claude:login` の項目で確かめる。`--relogin` は先に同じ場所で `auth logout` を動かす | 公式の画面をそのまま使う（D-77）。ログインはオーナー個人の場所に入らない（D-89） |
| LG-8 | 準備の画面の Claude の段階 | `GET /setup` の `claude`（`supported`・`where`（`wsl`・`host`）・`login_command`（D-89 で `aicoop login`）・`legacy_secret`）。「ログインしたので確かめる」は `GET /setup` をやり直すだけ。`/setup/claude-login` の道は消した（404） | ログインの URL・コードを AIcoop が受け渡さない |
| LG-9 | 前の資格 `anthropic` | 準備の確認の `secret:anthropic-legacy`（`ok: false`。準備の段階には入れず「ほかの準備」に出す）。資格の画面では消せるが置き換えられず、種類の選びにも出さない。CLI の `secret set --kind anthropic_oauth` は 2 | 使わないものを残させない。準備は止めない |
| LG-10 | ログの伏せ字 | `sk-ant-` ＋英字2〜8・数字0〜4 ＋ `-` ＋8文字以上の英数字・`_`・`-` を `sk-ant-****` に（実行の記録・タスクの error） | AIcoop はトークンの値を知らない（D-79） |
| LG-11 | まだ確かめていないこと（V-12） | 本物の Claude のログインで：箱の中の Claude Code がハードリンクのログインで動くか、アクセストークンの期限、期限が近づいたときに箱の中・CEO の Claude Code が本当に更新し、共有の場所に戻るか（2.1.332 の JS を読んだ結果のとおりか）、更新のトークンが使うたびに替わるか、ほぼ同時の更新の動き。macOS（キーチェーン） | 偽のログインのファイルで確かめたのは、srt（WSL2、srt 0.0.83）で Claude Code の書き方をまねた書き込みが共有の場所に入る（`rename` は `EBUSY`、その場で書ける、同じ inode）・削除と付け替えはできない・共有の場所そのものとオーナーの ~/.claude は読めない・`claude.ai` に届かないこと、vm（Gondolin の ShadowProvider）で同じこと（単体テストと p1.vm.e2e） |
| LG-12 | CEO の付け替えを戻す（D-90） | CEO（`none`）の実行のあいだ、CEO のホームの `.claude` を `fs.watch` で見張り（100 ミリ秒待ってから）、実行の終わりとやり直しの前にも確かめる。`.credentials.json` がハードリンクを作ったときと別の inode の、同じユーザーのふつうのファイルなら、共有の場所のほうが新しく（mtime）なければ `rename` で共有の場所へ移してから `link` で作り直し、新しければ CEO のものを消して共有の場所の `link` に替える。シンボリックリンク・フォルダ・消えたもの・`EXDEV` は何もしない | 中身を開かずに（名前の付け替えだけで）ファイルを1つにする。ほかの箱が古いトークンで更新して失敗しないよう、実行の終わりまで待たない |
| LG-13 | 前の形からの案内（D-91） | 共有の場所にログインがないとき、`legacyConfigDir`（制御サーバーの `CLAUDE_CONFIG_DIR`（絶対パス）、なければ OS のホームの `.claude`）の `.credentials.json` を `lstat` だけで見て、あれば「前の版は、オーナー個人の Claude Code のログイン（<場所>）を使っていましたが、いまは使いません（設計書 D-91）」を添える | 写して移さない。なぜ止まったかを分かるようにする |
| LG-14 | ログインの失敗のやり直し（D-90） | 報告がなく、取り消し・時間切れ・道具待ちでなく、終了コードが 0 でなく、`result` の文言が `Please run /login`・`Failed to authenticate`・`OAuth token has expired`・`OAuth token revoked`・行頭の `Not logged in`・`Login expired` のどれかを含むとき（`isClaudeLoginFailure`）だけ、CEO の付け替えを戻し、ハードリンクを作り直して（共有の場所がほかの inode になっていても追う）、同じ箱で1回だけやり直す。再開するセッションは、1回目の init で記録したもの、なければ1回目と同じ | 箱の中から来る文字列だが、偽っても1回やり直すだけ。srt は実行のたびに bubblewrap がマウントし直すので、作り直したハードリンクが見える |

### srt の箱（P4）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| SR-1 | sandbox-runtime の版 | `@anthropic-ai/sandbox-runtime` を `0.0.83` に固定（`^` を付けない）。確かめたこと：README とスキーマ（`dist/sandbox/sandbox-config.js`）の `network.allowedDomains`（`127.0.0.1:<ポート>` の IP とポートの書き方）・`allowLocalBinding`・`allowAllUnixSockets`・`filesystem.denyRead`・`allowRead`・`allowWrite`・`denyWrite`・`allowNestedUserNamespaces`・`enableWeakerNestedSandbox`、CLI の `srt --settings <file> -- <command...>`（引数は単一引用符でくくって `bash -c` に渡る）、箱の中の `NO_PROXY` に `127.0.0.1` が入ること、`CLAUDE_CODE_TMPDIR` が箱の中の `TMPDIR` になること、止めた（SIGTERM）コマンドを終了コード 0 で返すこと | 0.0.x は版ごとに中身が変わる。上げるときは結合テスト（`AICOOP_SRT_IT=1`）を通して確かめる |
| SR-2 | ドライバーが断るもの | `kind` が srt でない、不正な資格（環境変数の名前・重なり・空の値・改行・`*` や空の `hosts`。D-54 で「資格がある」を外した）、ホストと箱の中で違うパスのマウント、相対パス・`..`・`~`・ワイルドカード（`*?[]`）・制御文字・末尾の `/`・`/` そのもののパス、読める・書けるにするパスが `/mnt`・`/media`・`/home`・`/root`・`/tmp`・`/var`・`/run`・`/srv`・`/opt`・`/snap`・`/etc`・`/boot`・`/Users`・`/Volumes`・`/private` などの丸ごとか、その上のフォルダ（D-56）、読めるにするパスが `daemon.home`・オーナーのホームそのものかその上（D-56）、`claude` 以外のコマンド、作業フォルダ・ホームの外の作業ディレクトリ、不正な環境変数の名前・値、Windows。断った箱の一時フォルダは残さない | srt はワイルドカードをパターンとして読み、`/` を許すとホストのすべてが開く（拒否側） |
| SR-3 | （D-53 で外した）設定の検証をすり抜けた許可 | srt の箱も資格プロキシを通すので、srt の部署の社員にも vm と同じく E(m) の資格を用意して渡す（E-003 も外した） | srt の通信は資格プロキシを通る（D-54）。ルールの判定は箱の種類によらない |
| SR-4 | Claude Code の `--settings` | `runtime/<run_id>/etc/settings.json`（0600）に、vm の管理設定と同じキーを、MCP の宛先だけ `http://127.0.0.1:<ポート>/*` にして書く。`mcp.json` は CEO と同じ形（`http://127.0.0.1:<ポート>/mcp` と Bearer）。役職の `claude_tools` で外した道具を `--disallowedTools` と `permissions.deny` に並べる（D-241。前は WebSearch をいつも止めていたが、D-242 でやめた） | 5.3.8 の1・5.4.2 の表のとおり。キーは V-8 で確かめたもの |
| SR-5 | srt の箱の `claude` の環境変数 | CEO と同じ（`HOME`・`CLAUDE_CONFIG_DIR` は社員のホーム、`DISABLE_TELEMETRY`・`DISABLE_ERROR_REPORTING`・`DISABLE_AUTOUPDATER`、`CLAUDE_CODE_OAUTH_TOKEN`）。`IS_SANDBOX` は付けない。daemon の環境変数は `PATH`・`LANG` だけを srt に引き継ぐ（D-78：`CLAUDE_CODE_OAUTH_TOKEN` は渡さない。ログインは社員のホームの `.claude/.credentials.json` のハードリンク） | srt の箱の中は root ではない。自動更新はホストの Claude Code を書き換えようとする（書けない） |
| SR-6 | 箱を起こす前の確かめ | Linux は `bwrap`・`socat`・`rg`、macOS は `rg` が PATH にあるか、ホストに `claude` があるかを確かめ、なければ名前を挙げて断る（`failed`：箱（srt）を起動できませんでした）。`aicoop check`・準備の画面でも、srt の部署があれば確かめる（`os:srt`。D-55） | Ubuntu 24.04 以降は `kernel.apparmor_restrict_unprivileged_userns=0` も要る。GitHub の ubuntu-latest では、さらに AppArmor の `bwrap-userns-restrict` を外さないと srt の seccomp の道具が `nested userns is capability-restricted` で失敗した（WSL2 の Ubuntu 26.04 では要らなかった）。どちらも srt が失敗したときの文で分かる。AppArmor の設定は、D-109 で `aicoop check`・準備の画面が確かめるようにした（`os:userns`。LW-6） |
| SR-7 | 止める・壊す | `kill`：srt のプロセスのグループに SIGTERM、5秒で終わらなければ SIGKILL。止めたコマンドの終了コード 0 は 143 にする。`destroy`：止めてから箱の一時フォルダ（設定ファイルと `TMPDIR`）を消す。落ちた制御サーバーの残した `runtime/srt-XXXXXX/` は起動のときに消す | srt は止められたコマンドを 0 で返す（SR-1）。止めたものを成功にしない |
| SR-8 | 生成した画像のパス | srt の箱の `generate_image` は、保存した画像をホストのパス（`<作業フォルダ>/images/<task_id>/...`）で返す | srt の箱はホストのパスで動く（5.1.7 の4）。`/work/...` は箱の中にない |
| SR-9 | まだ確かめていないこと | macOS（Seatbelt）での srt の箱と V-5（D-56 の macOS の読める一覧 `/usr`・`/bin`・`/sbin`・`/System`・`/Library/Developer/CommandLineTools`・`/dev`・`/private/etc` の `passwd`・`group`・`hosts`・`ssl`・`/private/var/select` で、Claude Code・Node.js・git・シェルが動くか、`/Volumes`・`/Users/Shared` が読めないかを含む。CI の macOS は `pnpm verify` だけで、srt の結合テストは動かさない）、本物のログインの Claude Code が srt の箱の中で仕事をすること（ログインなしで、道具ゲートに MCP の `initialize` が届くことまでは確かめた）、`--settings` のキーが本物で効くこと（V-8・CE-3 と同じ） | 開発機は Windows（WSL2）。macOS の実機がない |
| SR-10 | 読めなくしたフォルダへの書き込み | srt は、読めなくしたフォルダを箱の中では空の書ける tmpfs にする。箱の中では書けたように見えるが、ホストには残らない（結合テストでホスト側を確かめる） | srt の仕様（README の Path Syntax (Linux)） |
| SR-11 | 資格プロキシの細かいところ（D-54） | 判定と外への送信には同じ正規化したパス（`URL` で `.`・`..` を解いたもの）を使う。中継で取り除くヘッダー（`Connection` とそこに書いた名前、`Proxy-*`、`Keep-Alive`、`TE`、`Trailer`、`Transfer-Encoding`、`Upgrade`）は判定に見せず外へも送らない。改行・NUL のあるヘッダー・資格の値は断る。判定のために読む本文は 64 MiB まで（保留の上限 10 MiB は判定が見る）。外のサービスの応答を待つのは120秒。TLS の握手は10秒。名前を引いたアドレスのどれかが届かないアドレスなら断り、引けなければ `502`。ホスト名ごとの証明書は256個まで覚える | 判定したものと届くものをずらさない（拒否側）。止まった相手で箱の通信を止めたままにしない |
| SR-12 | まだ確かめていないこと（D-54） | 本物の Claude Code・git・gh・curl・Python が、srt の箱の中で CA の環境変数を読んで、資格プロキシ越しに本物の GitHub・Gmail に届くこと。macOS（Seatbelt）で外のプロキシのポート（`httpProxyPort`）にだけつながること。Go の道具（gh など）が macOS で CA を読むか（srt の `enableWeakerNetworkIsolation` は使わない） | 結合テスト（`srt.integration.test.ts`）では、本物の srt の箱の中の Node.js の `fetch` が、偽の HTTPS のサービスに判定と置き換えを通って届くことまでを確かめる |
| SR-13 | 役員室の箱 | D-53 のあとも、役員室（executives）は `box: vm`（E-012）のまま。雛形の役員室も `box: vm` | オーナーの決定は「部署の既定を srt にし、vm は明示したときだけ」で、E-012 は明示の1つ。役員室も srt にしてよいかは、オーナーに確かめる |
| SR-14 | 読み取りの許可の一覧（D-56、レビューの H-4） | srt の設定の `denyRead` の先頭にいつも `/` を入れる。`allowRead` は、`readable.ts` の一覧（Linux：`/usr`・`/bin`・`/sbin`・`/lib`・`/lib32`・`/lib64`・`/libx32`、`/etc` の `passwd`・`group`・`nsswitch.conf`・`hosts`・`host.conf`・`gai.conf`・`ld.so.cache`・`ld.so.conf`・`ld.so.conf.d`・`ssl`・`ca-certificates`・`pki`・`crypto-policies`・`alternatives`）のうちホストにあるものを実体のパスにしたもの（`/bin` → `/usr/bin` は `/usr` に含まれるので重ねない。実体が、リンクでない一覧の木の外にあるもの・解けないものは入れない。`/etc` の項目はリンクでないときだけ）、Claude Code・Node.js・srt のフォルダ、マウント、一時フォルダ、CA のフォルダ。WSL2 の `/etc/resolv.conf`（→ `/mnt/wsl/resolv.conf`）・`/etc/localtime`（→ `/usr/share/zoneinfo/…`。箱の中の時刻帯は UTC になる）・`/etc/os-release`（→ `/usr/lib/os-release`）は、箱の中の名前では見えない。WSL2 で確かめた：`passwd`・`group` がないと Node.js の `os.userInfo()` と `id` が失敗する。`ld.so.cache` などがなくても Claude Code・git・curl は動いた（ライブラリを `/usr/local/lib` などに入れたホストのために残す） | 残るもの：`/sys` は srt が読み取り専用のまま見せる（ハードウェアとカーネルの情報。ファイルの中身はない。srt の仕様で、`/` を禁止しても外れない）。srt が自分のために書けるようにする `/tmp/claude` は、ホストにあれば箱から読み書きでき、箱どうし・ホストの Claude Code と共有になる（srt の仕様で外せない。箱の中の Claude Code は `CLAUDE_CODE_TMPDIR` で箱の一時フォルダを使う）。`/etc/passwd` からは、ホストのユーザー名が見える。`HOME` の下の `.gitconfig` は srt が書き込みも読み取りも禁止にするので、git は警告を出す（D-56 の前から。SR-12） |

### PC のパスキーなし（D-60〜D-62）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| LP-1 | `aicoop open` が古い制御サーバーにつないだとき | `POST /auth/local/token` が `404`（道がない）か `409`（パスキーが要る設定）なら、これまでのパスキーの流れ（端末の登録・`/app/` を開く）にする。届いたトークンの形（base64url の43文字）が違えば開かずに 1 | 強い側（パスキー）に倒す。形の違うものを URL に入れない |
| LP-2 | トークンの道の確かめの順 | `POST /auth/local/login` は、中継から来たもの（404）→ `Origin`・`Sec-Fetch-Site`（403）→ 本文 → 設定（409）→ トークン（401）の順。`Origin` で断ったときは、トークンを消さない | 中継・ほかのサイトからの要求で、オーナーのトークンを使えなくさせない |
| LP-3 | 承認アプリが開いたときの `/auth/me` | `#/local-login?token=` で開いたときは、ログインが終わるまで `/auth/me` を送らない（ログインの画面がトークンをすぐにアドレスと履歴から消す） | クッキーのない `/auth/me` の 401 が、ログインの結果を消してしまうため |
| LP-4 | パスキーでログインした PC の端末 | パスキーなしの設定でも、パスキーでログインしたセッションは、これまでどおりパスキーで署名する（`confirm` は 401）。承認アプリは、パスキーのセッションに options のない payload が来たら確定しない | 端末の守りを変えない（D-62）。拒否側に倒す |
| LP-5 | 画面の言い方 | パスキーなしのセッションでは、ボタンを「承認する」「保存する」などにし、説明の「パスキーで署名」を「確かめの窓で確定」にする（`lib/sign-words.ts`）。ログインしていない画面は、`GET /auth/local` が `passkey_required: false` なら「承認アプリを開く」（`aicoop open` の案内）、読めなければパスキーのログイン | オーナーにパスキーが要ると思わせない（オーナーの決定） |

### 画面から止める（D-67・D-74〜D-76）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| QT-1 | 決定の番号 | D-74〜D-76 にした。D-57〜D-59 はほかの PR、D-63〜D-73 は PR #64 が使っている | 番号を重ねない |
| QT-2 | どこまで作ったか | D-67 のうち「止める」だけ。`POST /reload` を PC のブラウザから受けること・「読み直す」「起動し直す」（`POST /restart`）は、まだ | オーナーの依頼（メモリを空けるために止めたい）の分だけ |
| QT-3 | ディストリを止めるかの決め方 | 呼び手で決める：PC のブラウザのセッション（パスキーなし・PC の端末）なら止め、CLI の Bearer なら止めない。本文で選ばせない | CLI はそのディストリの中のターミナルで動く。画面からはいつも止める（オーナーの依頼） |
| QT-4 | 差し込みとテスト | `startDaemon` の `distroTerminator` は既定で止めない（`NO_DISTRO_TERMINATOR`）。`aicoop daemon` が `defaultDistroTerminator` を差し込む（`DaemonEntry.distroTerminator`）。テストは偽物で、呼ばれたときに `daemon.json`・`api_token` が消えていることを確かめる | テストで本物のディストリを止めない（NT-14 と同じ） |
| QT-5 | 本物での確かめ | WSL2 の中から、切り離して起こした `wsl.exe` が、起こした node が終わったあとも動き、`WSL_INTEROP` の代わり（`/run/WSL/1_interop`）で Windows に届くことを、存在しないディストリの名前（`--terminate` が「見つからない」で終わる）で確かめた。オーナーのディストリを本当に止めることは確かめていない | オーナーの Ubuntu の状態を変えない |

### 組織の画面と、会話の中の組織の提案のカード（D-116〜D-120）

オーナーの方針（2026-12-01）：「まず CEO と話しながら、一緒に会社を作っていく」「権限の管理もちゃんと」「手間を少なく」。決めたことは D-116〜D-120。細部（下の表）は実装で決めた。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| OG-1 | 決定の番号 | D-116〜D-120 にした。D-110〜D-114 は #77 | 番号を重ねない |
| OG-2 | カードの「決めた知らせ」 | このカードで確定を始めたら（`ApprovalPanel` の `onStart`）、SSE の `proposal` が確定の応答より先に届いても、承認の欄を残して「承認しました」を出す | 実機に近いモックで、知らせが消えて「もう待っていません」だけになった |
| OG-3 | 案の姿の重ね方 | 決まった案を、あとから読んだ承認待ちの姿には戻さない（`lib/chat.ts` の `mergeProposals`） | SSE のあとに古い読み直しの結果が届くことがある。状態は1回だけ変わる |
| OG-4 | 指示書の今の中身 | 社員の「変える」フォームでは、指示書は「変えない・書き換える（全文）・消す」から選ぶ。今の中身は出さない（`GET /org` が返さない） | 中身を読む道を足すと、設定の画面と二重になる。今の中身は設定の画面で読める |
| OG-5 | 部長・トリガー | フォームを出さず、設定の画面へ案内（D-118 の4）。部長の行には「設定の画面で」と書く | daemon がまだ断る（D-97 の3） |
| OG-6 | 起動し直したあとの題名（D-114 の不具合） | タブの題名の件数を、狭い画面のナビゲーションから外枠（`TitleCount`）に移し、待つ画面が閉じたら「AIcoop 承認」に戻す | PC の形（3列）ではナビゲーションがなく、「起動し直しています」のまま残っていた |

### 部署・役職・トリガーのフォーム（D-126〜D-134）

オーナーの方針（2026-11-29 に決め、2026-12-01 に「作って」）：構造を作り変えたり、要らなくなった部署・役職を消したりを画面でしたい。消すときに参照されているもの（社員・トリガー・会話の部署の部屋）があれば、分かりやすく止めるか案内する。決めたことは D-126〜D-134。細部（下の表）は実装で決めた。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| OF-1 | 決定の番号 | D-126〜D-134 を使った | 割り当ての範囲 |
| OF-2 | トリガーの入力の上限 | 目的・背景・完了の条件は8000文字（指示書と同じ）、`filter` の値は200文字、`events` は6個まで、スレッドは200文字（6.6 と同じ）。目的・完了の条件・背景は改行可、スレッド・`filter` は1行 | 6.6 に上限がない。CEO の提案と同じ確かめ（parse.ts）に乗せる |
| OF-3 | 種類に合わないキーの `trigger_update`（cron に `events` など） | 形では断らず、重ねた設定の検証（6.6 の strict のスキーマ、E-013）で断る | 種類はいまのトリガーで決まるので、検証に任せたほうが二重にならない |
| OF-4 | 回し直しの失敗 | 書いて読み直したあと（`onApplied`）に回し直す。失敗してもログに残すだけで、設定の変更は効いたまま | 書いたものを戻すと、ほかの後始末とずれる |
| OF-5 | 回し直した先の部長を、この PC で動かせないとき | それでもレビューのタスクを作る（順番待ちで待つ） | 新しく出たときの依頼票は断るが、すでにある項目は失わない |
| OF-6 | 組織図の「止める…」「有効にする…」 | フォームを出さず、`enabled` だけの変更をすぐ作り、要約と差分を見て承認する | 1つのキーだけの変更で、入力がない |
| OF-7 | トリガーのフォームのはじめの社員 | 部員（CEO・部長でない AI の社員）の先頭。CEO・部長も選べる（最後は検証が決める） | CEO の定時の仕事を作れるようにしておく |
| OF-8 | cron の時刻の読み直し | 打つのが止まってから 300ms で `GET /org/cron` を読む | 1文字ごとに読まない |
| OF-9 | 部屋の会話の数え方 | `conversations` の `kind = room` で `group_id` が同じもの。はじめは「あれば消せない」にしたが、同時に入った会話を消す（#84、D-168）が相手のいない会話を読める・消せるようにしたので、案内だけにした | 会話の表は変えない（会話の削除は別の機能） |
| OF-10 | 確かめていないこと | 本物の daemon とオーナーの Edge で、トリガー・部長のフォームを通していない（受け入れテストは本物の daemon・ソフトウェアのパスキーで通した）。中継から `GET /org/cron` が `404` になることは、`/org/*` と同じ守り（`requireLocalSession`）なので、別のテストは足していない | — |

### 記憶の消す・戻すと、読み直す・起動し直すの画面（D-110〜D-114）

オーナーの依頼（2026-12-01）：承認アプリに残っている「CLI にはあるが画面にない操作」を埋める。「手間を少なく」。細部（下の表）は実装で決めたので、オーナーに確かめる。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| RS-1 | 記憶の消す・戻すの確かめ | 署名も確定の窓（D-62）も使わず、ConfirmDialog だけ（D-110）。パスキーでログインした PC の端末も同じ。スマホ（中継）には出さない | 履歴に残り戻せる。権限を広げない |
| RS-2 | 記憶の消す・戻すの置き場所 | 社員の画面の上に「記憶を消す」、履歴の記録ごとに「差分を見る」の隣に「この時点に戻す」。3列でも狭い画面でも真ん中の画面。右の詳細の「記憶を見る・消す・戻す」のリンクはそのまま | 履歴から選んで戻す（依頼のとおり） |
| RS-3 | `POST /reload`・`/restart`・`/shutdown` の本文の確かめ | 3つとも同じ関数（`requireEmptyBody`）：本文も Content-Type もなければ通し、ほかは `{}` だけ | 今までの CLI は本文なしで送る |
| RS-4 | 起動し直す道を持たないとき | `startDaemon` の `relauncher` がなければ `409`。テストの既定は持たない。`aicoop daemon` は `ctx.deps.spawnDaemon`（`aicoop start` と同じもの）を差し込む | テストで本物の daemon を起こさない（QT-4 と同じ） |
| RS-5 | 起動し直したあとのトークンの受け方 | 新しい daemon は、承認の仕組みを作った直後（待ち受ける前）に読んで消し、`LocalLogin.seed`（ハッシュと期限のまま）で受ける。期限が2分＋5秒より先のもの・リンク・1 KiB を超えるものは使わない | 拒否側に倒す |
| RS-6 | まだ確かめていないこと | 本物の `aicoop daemon` から `spawnDaemon` で起こした新しい daemon が、前の daemon が終わったあとも動き、ポートと鍵を取れること（単体テストは偽の relauncher で、鍵・daemon.json・api_token を消したあとに呼ぶことだけを確かめた）。本物のブラウザ（Edge）で、起動し直すあいだの待ち方とログインし直し | オーナーの PC の状態を変えない |

### セキュリティレビューの直し：作業フォルダの読み書きの差し替え（H-2・H-3）

セキュリティレビュー（`docs/security-review-2026-11-29.md`、PR #59）の H-2・H-3 を塞ぐための決定。TK-9・CE-12 を変える。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| SEC-1 | 箱が動いているあいだ、制御サーバーはその部署の作業フォルダを読み書きしない | 「動いている」は、その部署のタスクを順番待ちから取り出してから、実行が終わって外すまで（daemon の `scheduler.active()`。CEO の `none` は数えない）。`HoldDeps.groupBusy`・`RunEnvironment.groupBusy`・`CeoToolsContext.groupBusy` で渡す。渡されなければ、動いているものとして扱う（拒否側） | 確かめてから開く・作るまでのあいだに、箱の中から途中のフォルダをリンクに差し替えられると、作業フォルダの外（`secrets.json`・`~/.aicoop/services/` など）を読み書きしてしまう。レビューで、本物の `readResultFiles`・`copyTicketFiles` で再現した |
| SEC-2 | 依頼元の `/work/inbox/<ticket_id>/` に届けるもの（TK-9 を変える） | 受け手の結果のファイルと `AICOOP_TICKET.md` は、まず制御サーバーだけが触れる `state/inbox/<部署>/<ticket_id>/` に写す（依頼票はこのときに `done`・`failed`・`rejected` にする）。依頼元の箱が動いていなければその場で、動いていれば1分ごとの見直しか、依頼元の次の実行の掃除のあと（箱を起こす前）に、`/work/inbox/<ticket_id>/` へ届ける。届けたら `state/inbox/` から消す。届け先の途中にリンクなどがあれば、届けずに消す（いままでと同じく何も写さない） | 5.6 の5 は「複製し、依頼票を done にする」。返しのタスク（`reply_as: task`）は依頼元の箱で動くので、始まる前に必ず届く |
| SEC-3 | 見直しでの受け手のファイルの読み取り | 1分ごとの見直し（`settleOpenTickets`）は、受け手の部署の箱が動いているあいだは、受け手のタスクが `done` の依頼票を終えない（受け手の作業フォルダを読まない）。失敗・取り消しの依頼票は読まないので、そのまま終える。実行の終わり（`onTaskFinished`）は箱を壊したあとなので、そのまま読む | SEC-1 |
| SEC-4 | `read_task_result` と、その部署の箱（CE-12 を変える） | タスクの部署の箱が動いているあいだは、ファイルの中身を読まず「その部署の箱が動いているあいだは読みません。終わってから読み直してください」と書く。動いていなくても、開くときに `O_NOFOLLOW` を付け、開いたものの `dev`・`ino` が、1区切りずつ lstat で確かめたものと同じときだけ読む。受け手の結果を写すときの読み取りも同じ | SEC-1。差し替えに強くする重ねの守り。ただし、1区切りずつ確かめている途中で差し替えられたものまで止められるのは、開いた場所を `/proc/self/fd` で確かめられる Linux だけ。macOS・Windows では `dev`・`ino` しか見られず、守りは SEC-1 が頼り（Windows で差し替え続けながら `readResultFiles` を直接呼ぶと、46400回のうち390回は外のファイルを読んだ） |
| SEC-5 | 画像の保存（HT-12）は変えない | `generate_image` は、呼んだ箱が動いているあいだに `/work/images/<task_id>/` へ書く。残るリスク：差し替えに当たると、作業フォルダの外に `<番号>.<拡張子>`（中身は ComfyUI の画像）を1つ作りうる。名前も中身も選べないので、被害は小さい | 箱の中の AI が、その実行のうちに画像を見る（5.12 の5）。止めるには、読み取り専用の場所をマウントするなど、箱の作りを変える必要がある |

### Windows の側の ComfyUI（D-57〜D-59）

オーナーの決定（2026-11-29）：Windows では、Windows にじかに入れた ComfyUI に、WSL2 の中の aicoop が API でつなぐだけで使えるようにする。aicoop は起動も停止もせず、daemon の起動・停止とも連動しない。`host_tools.yaml` の `runs_on: windows`（既定の `local` は今までどおり daemon が起動・停止する）。はじめは aicoop が WSL の相互運用で起動・停止する案で作ったが、オーナーが要らないとしたので外した。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| WH-1 | 実機で確かめたこと（2026-11-29、オーナーの PC。Windows 11 Home、WSL 3.0.5.0、Ubuntu、網は NAT。`.wslconfig` なし） | Windows の `node.exe` で偽の ComfyUI（`testing/fake-comfyui.mjs`）を `127.0.0.1:18188` に起こすと、Windows の側（`curl.exe`）からは `/system_stats` が 200、WSL の側からは ECONNREFUSED（NAT なので届かない。D-57 の理由）。`wslinfo --networking-mode` は `nat` を返し、`wslpath -u 'C:\Users\…'` は `/mnt/c/Users/…` を返した。WSL の中の一時の clone と一時の `AICOOP_HOME` で `aicoop check` を動かし、`runs_on: windows` の設定で「WSL の網の設定が nat です」と直し方が出ることを確かめた | D-57 の前提を確かめた |
| WH-2 | まだ確かめていないこと | (1) mirrored にした WSL から Windows の `127.0.0.1` の ComfyUI に届くこと（オーナーの PC は NAT のまま。`.wslconfig` を変えず、`wsl --shutdown` もしていない）。(2) mirrored にしても、本物の `srt`・`vm` の箱から `127.0.0.1:8188` に届かないこと（単体テストでは、資格プロキシがループバック・`localhost`・`[::1]` を断ることを確かめた）。(3) 本物の ComfyUI（portable・Desktop）の `/system_stats` が `system.argv` を返すこと（返さなければ D-58 の (3) で使えない。拒否側）と GPU | オーナーが mirrored にしたあとで確かめる |
| WH-3 | 状態を見る間隔 | 10秒ごと（`externalPollMs`）に `health` を見る。答えが変わったとき（`stopped` → 答えた、など）と、答えているのに `refused` のとき（オーナーが直したかもしれない）だけ D-58 の確かめをし直す。`running` になったら道具待ちのタスクを戻す。`generate_image` は呼ぶたびに確かめる | ループバックへの小さな GET。カスタムノードのフォルダを毎回読むのは、使うときだけにする |
| WH-4 | 起動・停止を頼まれたとき | API の `POST /host-tools/comfyui/start`・`stop` は 409（`invalid_state`、「Windows で起動・停止してください」）。CEO の `start_host_tool`・`stop_host_tool` は `not_allowed`（同じ理由）。`aicoop host-tool start|stop` は API の答えをそのまま出す。`GET /status` の `host_tools` に `managed: false` を足し、承認アプリは「起動する」「止める」を出さない | オーナーの方針（D-57）。押せないボタンを出さない |
| WH-5 | `generate_image` の確かめの順 | D-58 の (1) → (2) → (3) → (4)。(2) で届かなければ `host_tool_not_running`（道具待ち）。(1)・(3)・(4) に反したら `not_allowed`（理由つき。状態も `refused`） | 届かないときだけ待つ。起動のしかた・ノードが違うときは、待っても直らないので失敗にしてオーナーに見せる |
| WH-6 | `aicoop check`・準備の画面の項目 | `host_tool:comfyui`。`runs_on: windows` のときだけ出し、そのときだけ `wslinfo --networking-mode` を呼ぶ。WSL の中でない・答えがない・`mirrored` でないなら済んでいない（直し方：`.wslconfig` の `networkingMode=mirrored` と `wsl --shutdown`） | 設定ファイルだけでは分からない（6.10 の E・W にしない） |
| WH-7 | `runs_on: windows` の設定の検証 | `health` のホストは `127.0.0.1` だけ（`localhost`・`[::1]` は E-013）。`start`・`cwd`・`stop`・`start_timeout_seconds` は書けば E-013。`runs_on: local` では `start`・`cwd` を書かなければ E-013 | WSL の `localhost` は IPv6 になりうる。使わないキーを黙って無視しない |

### GitHub を gh のログインでつなぐ（D-81〜D-84）

オーナーの決定（2026-11-30）：GitHub をつなぐのは「ログインするだけ」にする（Orca と同じく、gh がそのホストで使うログインを引き継ぐ）。GitHub App の manifest の流れは手間だとして退けた。細部（下の表と D-81〜D-84）は実装で決めたので、オーナーに確かめる。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| GH-1 | gh を使う条件 | サービスの `secret.kind` が `gh_cli`（組み込みの github）で、`secrets.json` に `github` がないときだけ。登録があればそちらを使う（`static_token`・`github_app`）。`aicoop secret set --kind gh_cli` は使い方の誤り（gh のログインを案内） | 写さない。登録した資格を黙って上書きしない |
| GH-2 | gh を呼ぶ時と回数 | 実行の開始・保留の要約・再送のたびに `gh auth token --hostname github.com`（10秒まで、シェルなし、`GH_PROMPT_DISABLED=1` など）。とっておかない。gh を呼ぶのは `aicoop daemon`・`aicoop check` の本物だけで、`startDaemon` の既定は呼ばない（テストで本物の gh を動かさない） | ログアウト・`gh auth refresh` がすぐ効く |
| GH-3 | 取れなかったとき | 登録されていない資格と同じ（箱に渡さず、プロンプトに「登録されていない資格」と書く）。ログには理由の名前（`not_logged_in` など）だけ。gh の出力は書かない | 出力にトークンが混ざりうる |
| GH-4 | 絞り込み（5.2.4 の6） | その実行で gh から取ったサービスだけ、owner に `*` のない `repo` の制限がある許可を使う。使えるものがなければ `repo_not_limited`。役職・上限・一時権限の片方でも owner つきなら使う（共通部分なので、その owner の外に出ない） | gh のトークンには範囲がない |
| GH-5 | スコープ（D-83） | `gh auth status --hostname github.com --json hosts`。`--json` がなければ文字の出力（標準出力と標準エラーの両方）。アカウントは `active: true` のものだけ。`delete_repo`・`admin:*`・`site_admin`・`write:org`・`user`・`delete:packages` は済んでいない（`github:scopes`、GitHub の段）、`workflow` は注意だけ | Ubuntu の apt の gh は古く、`--json` がないことがある |
| GH-6 | 準備の確認の項目 | `secret:github`（gh のログイン）・`github:scopes`・`github:repos`（GitHub の段）・`github:self-trigger`（D-84。ほかの項目） | 段の「済み」を、つながるかと強いスコープで決める |
| GH-7 | 実機で確かめたこと（2026-11-30） | オーナーの WSL（Ubuntu）には gh がまだない（`command -v gh` が空）。Windows の gh 2.102.0 で、空の `GH_CONFIG_DIR` の `gh auth status --json hosts` が `{"hosts":{}}`、偽の `GH_TOKEN` で `state: "error"`・`login: ""`・`tokenSource` の形になることを確かめた（パースの形はこれに合わせた）。成功のときの形（`scopes` の欄）は gh のソースからで、本物のログインでは確かめていない。Windows の gh では、空の `GH_CONFIG_DIR` でも `gh auth token` が OS の資格情報マネージャーからトークンを返した（status は「ログインしていない」と言う）ので、トークンの有無と status が食い違いうる | オーナーの GitHub のログインを使わずに確かめられる範囲 |

### 社員の記憶（D-86〜D-88）

オーナーの決定（2026-12-01）：AI が1つの役割を深く掘れるよう、社員ごとの記憶を実行をまたいで残す（D-85 の「役割は積み上げる」）。細部（下の表）は実装で決めたので、オーナーに確かめる。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| MM-1 | 記憶のフォルダの場所 | `~/.aicoop/data/members/<member>/memory/`（ホームの隣。依頼の例は `~/.aicoop/memory/<member>/`）。箱の中は vm が `/memory`、srt はホストのパスのまま | `data/` は「git に入れない」「解雇しても消さない」（6.1）の決まりがすでにある。ホームの中に置くと、掃除（5.4.4 のホームの直下は `.claude` 以外消す）の例外が要る |
| MM-2 | `# あなたの記憶` の中身 | 空・空白だけなら見出しごと省く。リンク・フォルダ・確かめて開けないものは「（MEMORY.md はリンクなので読みませんでした。…）」、UTF-8 でない・NUL を含むものは「（…ので、中身を入れていません）」と書く。改行・タブのほかの制御文字は取り除く。切ったら、残した行・バイトと全体のバイト数を書く | 何が起きたかを社員自身が分かり、直せる |
| MM-3 | CEO の `save_memory` | `content` だけ。16384 バイトまで、改行・タブのほかの制御文字・書式文字（文字の向きなど）は `invalid_input`。同じフォルダに一時ファイルを作ってから名前を付け替える（`MEMORY.md` がリンクでもリンクの先は書かない）。結果は `{ saved, bytes }` | CEO はファイルの道具を持たない（5.11）。索引だけで足りる |
| MM-4 | git の動かし方 | `--git-dir=state/memory/<member>.git --work-tree=<記憶>`、`-c core.hooksPath=state/memory/.no-hooks`（空）・`core.fsmonitor=false`・`core.attributesFile`・`core.excludesFile`（空のファイル `state/memory/.empty`）・`core.autocrlf=false`・`core.symlinks=true`・`commit.gpgSign=false`・`gc.autoDetach=false`・`user.name=aicoop`。環境変数は `PATH`・`SystemRoot`・`TMPDIR` などだけと、`HOME=state/memory`・`GIT_CONFIG_NOSYSTEM=1`・`GIT_CONFIG_GLOBAL=<空のファイル>`・`GIT_TERMINAL_PROMPT=0`・`LC_ALL=C`。`init --template=<空>`。コミットは `--no-verify` | 箱の書いた `.git/config`・フック、オーナーのグローバルの設定（フィルター）、制御サーバーの `GIT_DIR` などが効かないことをテストで確かめた |
| MM-5 | 記録の文 | 「実行の前（タスク <id>・実行 <id>）」「実行のあと（…）」「オーナーが消す前の記憶」「オーナーが記憶を消しました」「オーナーが戻す前の記憶」「オーナーが記憶を <12桁> に戻しました」 | 履歴で、だれの変更かが分かる |
| MM-6 | 戻し方 | 戻す前の中身を記録 → 記憶のフォルダを空にする → `read-tree <記録>` と `checkout-index --all --force` → 記録。消す・戻す前の記録ができない（git がない・大きすぎる）なら、消さずに断る（422 `unavailable`・500） | 取り返しのつかない消し方をしない |
| MM-7 | API の細部 | `GET /memory` は、設定の AI の社員と、記憶のフォルダが残っている設定にいない社員（`in_config: false`）。知らない社員・形の違う ID は 404。記録の ID は16進数の7〜64文字だけ（`HEAD`・`--…` などは 404・400）。動いているかは、いま動いている箱の社員で見る。修理モードでは受けない（503） | 解雇しても記憶は残る（6.1）ので、見て消せるようにする。git にオプション・参照の名前を渡さない |
| MM-8 | CLI | `aicoop memory show <member> [--commit <記録>] [--json]`・`memory reset <member>`・`memory restore <member> <記録>`。確かめの `[y/N]` は付けない（戻せるので）。端末に出すときは制御文字を取り除く | ほかの CLI と同じ形 |
| MM-9 | まだ確かめていないこと | 本物の Gondolin の `/memory` のマウント（vm の結合テストは KVM の CI か実機）、本物のログインの Claude Code が記憶を書いて次の実行で使うこと。srt の箱で記憶のフォルダに書けて、ほかの社員の記憶が読めないことは WSL2 の結合テスト（`AICOOP_SRT_IT=1`）で確かめた | 本物のログインで claude を動かさない（オーナーの利用枠） |

### 準備の画面のログインの窓（D-105〜D-109）

オーナーの依頼（2026-12-01）：「次にあなたに会うときには、claude にログインするだけで使えるように環境を整備してください」。GitHub のログインは、使うときに後からでよい。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| LW-1 | 決定の番号 | D-105〜D-109 にした。D-96〜D-99 は CEO と会社を作る PR、D-100〜D-104 は承認アプリの PC 向けの作り直しの PR が使う | 番号を重ねない |
| LW-2 | 窓の開き方 | `cmd.exe /d /c start wsl.exe -d <WSL_DISTRO_NAME> -u <os.userInfo().username> --cd ~ -e aicoop login [--github] --pause [--home <home>]` を、`spawn`（`shell: false`・`detached`・`stdio: "ignore"`）で起こす。作業フォルダは `cmd.exe` のあるフォルダ（UNC の警告を出さない）。`WSL_INTEROP` は D-75 と同じ `wslInteropEnv`。引数はすべて `^[A-Za-z0-9._~/:=-]+$`（`SAFE_ARG`）でなければ起こさない。`wsl.exe -e` は `.profile` を読まないので、`aicoop` は `install.ps1` と同じく `/usr/local/bin` などにある前提 | `cmd.exe` の `start` は、先頭が引用符でなければそれを動かすコマンドとして読むので、題の引数が要らない（引用符を `cmd.exe` に渡さない）。Windows 11 の既定のターミナルが Windows ターミナルなら、そこで開く |
| LW-3 | 差し込みとテスト | `startDaemon` の `loginTerminal` は既定で開かない（`NO_LOGIN_TERMINAL`。手順だけを返す）。`aicoop daemon` が `defaultLoginTerminal(home)` を差し込む（`DaemonEntry.loginTerminal`）。テストは偽の `spawn` で、起こすコマンドの引数の並びを確かめる | テストで本物の窓を開かない（QT-4 と同じ） |
| LW-4 | 10秒に1つ | 種類（Claude・GitHub）ごとに、最後に開いた時刻から10秒は `busy`（`409 invalid_state`）。時計が戻ったときは開ける | 二度押しで窓が重ならないように |
| LW-5 | 画面 | `LoginWindowButton`（`SetupScreen.tsx`）。`opened` なら3秒ごとに `GET /setup`（10分まで）、済んだら、Claude は「これで CEO と話せます」と社長室（`#/office`）へのリンク（`setup-claude-done`。D-104）、GitHub は `setup-image-heading` にフォーカス（`h2` に `tabIndex=-1`）。今までの手順の表示と「確かめる」のボタンはそのまま残す | 承認アプリの作り直し（D-100〜D-104）とぶつけない |
| LW-6 | AppArmor の確かめ（`os:userns`） | `ReadinessHost.readText`（daemon は `readSmallText`、CLI は `CliDeps.readSystemText`。どちらも 4 KiB まで、読めなければ null）で、`/proc/sys/kernel/apparmor_restrict_unprivileged_userns`・`/sys/module/apparmor/parameters/enabled`・`/etc/apparmor.d/bwrap-userns-restrict`・`/etc/apparmor.d/disable/bwrap-userns-restrict` だけを読む。srt の部署があり Linux のときだけ。`readText` のないホストでは項目を出さない | コマンド（`bwrap` など）を動かさない。CI（ubuntu-latest）で要った2つの外し方（`ci.yml`）と同じものを案内する |
| LW-7 | 本物での確かめ | 開発機（Windows 11・WSL2 の Ubuntu、2026-12-01）で、WSL の一時フォルダに展開したこのブランチから、本物の `selectLoginTerminal`（`WSL_DISTRO_NAME`・ユーザー名・`cmd.exe` の場所）で選んだ `cmd.exe /d /c start wsl.exe -d Ubuntu -u kaede --cd ~ -e …` を `spawnLoginTerminal` で起こし（`setsid` で切り離した node から。node はすぐ終わる）、Windows ターミナルの窓が開いて、その中の WSL のプロセスが `kaede` で動くことを確かめた。窓の中のコマンドは `aicoop login --pause` でなく `sleep 20` に替えた（本物のログインをしない・オーナーの `~/AIcoop`・`~/.aicoop` に触らない）。20秒で窓は閉じた。オーナーの PC で、本物の `aicoop login --pause` の窓からログインすることは、まだ確かめていない | オーナーの環境を変えない |

### 会話（D-92〜D-95）

オーナーの決定（2026-12-01）：Orca Bots（bot ごとの名前・役目・記憶・スキル、サイドバーと Slack のスレッドの会話、@ で呼び分ける部屋）を、会社の組織と権限の管理つきで作る。まず CEO と話しながら会社を作る。会話は今あるタスク・スレッド・セッションに載せ、箱・資格プロキシ・道具ゲートをそのまま使う（設計書 5.17）。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| CV-1 | 会話とスレッド | 会話ごとに `chat-<会話ID>`。部屋では社員ごとに別のセッション（5.4.5 の（社員, スレッド）） | 既存のセッションの引き継ぎをそのまま使う |
| CV-2 | ターンのタスク | トリガー `chat`（優先度0）、目的は発言、完了の条件は決まった文（`CHAT_DONE_WHEN`）、背景は空、`context_untrusted: false`、時間制限は `task.timeout_minutes` | オーナーが待っている。発言はオーナーが書いた文 |
| CV-3 | 宛先 | `to` → 本文の `@<社員ID>`（行の頭か空白のあと。部屋の社員だけ。メールアドレスの `@` は拾わない）→ 部署の受け手。5人まで。`canRun` と同じ確かめ（422 `unknown_member`） | 部屋で呼んでいない社員の文脈を汚さない |
| CV-4 | ターンの終わり | 終了コード 0 で結果がエラーでなければ `done`。報告がなければ返事の先頭4000文字を `result_summary` に。失敗の判定はほかのタスクと同じ（利用枠・時間切れ・道具待ち） | 会話は返事の文で終わる |
| CV-5 | 返事を残す | 最後の `result` の文（伏せ字・制御文字と向きを変える文字を取り除き、16000文字まで）を `member` の発言に。返事がなく終わったら `system` の発言（「止めました」「失敗しました（理由）」「時間切れで…」「利用枠の上限で…」「ホストの道具が…」） | 何が起きたかを会話の中で分かるように |
| CV-6 | SSE で出すもの | `assistant` の `text` と `tool_use` の名前・要約（`description`・`command`・`file_path`・`path`・`pattern`・`url`・`query` の最初の文字列の1行目）。伏せ字（`createRedactor` と同じ）→ 取り除き → 切る（4000・120文字）の順 | 切ってから伏せると、途中で切れた資格が残る |
| CV-7 | SSE の形 | `event:` と `data:`（JSON）。`?after=<発言ID>` で発言を先に送り、同じ発言は2回送らない。`: ping` は15秒ごと。1つの会話で4本・全体で16本（409） | 一覧を読んでからつなぐまでの取りこぼしをなくす |
| CV-8 | 止める | `POST /conversations/{id}/stop`。動いているターンは `RunHandle.cancel("cancelled")`、順番待ちは `cancelTask` | `aicoop cancel` と同じ |
| CV-9 | CEO に頼む | `POST /ceo/messages` は CEO といちばん新しく話した direct の会話（なければ「CEO との会話」）のターン。応答に `conversation_id`・`message_id` を足した（今までの `task` はそのまま） | D-94。承認アプリの「CEOに頼む」はそのまま動く |
| CV-10 | CLI | `aicoop chat <社員ID\|#部署ID> "<発言>"`：先に SSE につないでから発言し、この発言のターンの流れだけを出す。返事（`message`）は標準出力、途中の文・道具は標準エラー。全部のターンが終わり・利用枠待ち・道具待ちになったら終わる。Ctrl+C は `POST /conversations/{id}/stop` で止めて終了コード 130。会話を作るとき（相手との会話がない・`--new`・`--fork`）は、最初の発言と1回で送ってから `?after=<発言ID>` でつなぐ（D-257。CLS-3） | 返事だけをスクリプトで受けられる |
| CV-11 | 表の版 | state.db の版7（`conversations`・`conversation_messages`・`conversation_turns`）。並行の PR が版を足したら、マージの順で番号を付け直す | 一度出した SQL は書き換えない |

### 振った仕事の流れを会話に出す（D-121〜D-125）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| AS-1 | 決定の番号 | D-121〜D-125 にした。D-116〜D-120 は組織の画面・会話の中の提案のカードの PR が使う | 番号を重ねない |
| AS-2 | 状態の見方 | `conversations/service.ts` の `syncAssignments` を3秒ごと（`ASSIGNMENT_SYNC_INTERVAL_MS`）と `onTaskFinished` で呼ぶ。結果を出していない仕事だけを読み、状態が変わったら `assignment` を流す | 取り消し・起動の失敗・再起動のどれで変わっても拾える |
| AS-3 | 表の版 | state.db の版9（`conversation_assignments`、`conversation_messages.assigned_task_id`、`conversations.seen_message_id`・`wake_paused_at`）。並行の PR が版を足したら、マージの順で番号を付け直す | 一度出した SQL は書き換えない |
| AS-4 | 起こす回数の数え方 | `conversation_assignments.wake_task_id` のターンのうち、元の発言がオーナーの最後の発言より後のもの（発言の ID は作った順） | 時刻の同じミリ秒で迷わない |
| AS-5 | 見えない文字 | 「頼みました」の目的と結果の要点は、`cleanDisplayText` に加えて書式の文字（Cf。ゼロ幅の文字）も除く（`plainText`） | report_result は向きを変える文字を断るが、ゼロ幅の文字は通る |
| AS-6 | 画面 | 仕事の行は `role="group"`「振った仕事」に状態の印と「タスクの詳細」（`#/tasks/<ID>`）。見たと送るのは `isLookingAtTab()` のときだけ（窓の focus・visibilitychange でも送り直す）。会話の一覧は見えていないあいだも読み直す（`pollWhenHidden`） | 見ていないのに既読にしない |
| AS-7 | 起こす回数の上限（D-402） | 2026-12-13 のオーナーの言葉「3回は一旦5回くらいにしておいて」で、3回から5回にした。`@aicoop/shared/api` の `CONVERSATION_LIMITS.wakesPerOwnerMessage` の決まった値のまま（設定にしない）。残す文 `WAKE_LIMIT_TEXT` はこの値から作る。テストは `conversations/assignments.test.ts`（5回目は起こし、6回目は起こさずに文を1回だけ残す） | 「一旦」なので、また変えるときは、この値と D-402 を直す |

### 端末の画面の登録と中継（D-145〜D-149）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| PD-1 | 決定の番号 | D-145〜D-149 にした（この作業に割り当てられた範囲） | 同時に進むほかの PR と番号を重ねない |
| PD-2 | 監査ログの actor | 端末を有効にした者は、`POST /pairing/{local,relay}/{code}/activate` の呼び手（`owner:cli`・`owner:<端末>`・`owner:local`）。`PairingManager.activate(code, actor)`。有効にしたあと中継に知らせられずに取り消すときも同じ actor | 今までは `owner:cli` に固定していた。画面から有効にしたことを記録に残す |
| PD-3 | 状態を読む間隔 | 端末の画面で始めた登録は、1秒ごと（`AppDeps.pairingPollMs`。テストは5ミリ秒）に状態を読む。届かないときも読み続ける。中継の状態は、ほかの画面と同じ間隔（`useResource`） | CLI の `aicoop pair` と同じ1秒。待つのは長くて10分 |
| PD-4 | 画面を離れたときの取り消し | 部品が消えたとき（ほかの画面に移った）と `pagehide`（タブを閉じた・再読み込み）で、有効にしていない登録を `cancel` する。届かなくても10分で失効する | 使わないコードを残さない |
| PD-5 | このPCの登録の URL | `POST /pairing/local` の `url`（`http://localhost:<port>/app/#/pair`）に `?code=<コード>` を足し、「新しいタブで開く」（`target="_blank"`・`rel="noopener noreferrer"`）にする。登録の画面はコードを入れた状態で開く | ほかのブラウザでも開けるよう、URL も文字で出す |
| PD-6 | 本物での確かめ | 本物の daemon・中継・スマホで、端末の画面の QR コードを読んで登録することは、まだ確かめていない（daemon の道は `p3-acceptance.test.ts` の偽のスマホで、画面は偽の API とモックで確かめた） | 本物のスマホ・Cloudflare は RL-13 と同じくまだ |
| PD-7 | 中継の状態の読み方 | 端末の画面で1回だけ読み、スマホの登録の欄と中継の欄の両方に渡す。スマホ（中継から開いたもの）では読まない | 同じ道を2回読まない。スマホでは道がない（404） |
| PD-8 | `isAuthFree` | 401 でもログインの画面へ戻さない道を、`/auth/login/` と `/pairing/options`・`/pairing/register` だけにした（前は `/pairing/` で始まるものすべて） | 端末の画面から始めるペアリングはログインのあとの道なので、セッションが切れたらログインへ戻す |

### 修理モード（D-135〜D-139）

オーナーの決定（2026-11-29、D-68）と依頼（2026-12-01「作って」）：設定を壊しても、画面から直せるようにする。オーナーはスタートメニューの「AIcoop」（`aicoop open --launcher`）とログオン時の自動起動（`aicoop start --autostart`）で使う。細部（下の表）は実装で決めたので、オーナーに確かめる。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| RM-1 | 決定の番号 | D-135〜D-139 にした。並行の PR（組織のフォーム・会話の削除）とは範囲を分けた | 番号を重ねない |
| RM-2 | API の組み立て | 前の確かめ（Host・本文の上限・認証）を `createApiFrame` に出し、ふつう（`createApiApp`）と修理モード（`createRepairApiApp`）で同じものを使う。HTTP のサーバーは要求ごとに今の道を使い（`currentApp`）、読み直しが通ったらふつうの道に替える。503 は認証のあと（認証のない要求は 401 のまま） | 修理モードかどうかを、ログインしていない者に漏らさない。確かめを二重に書かない |
| RM-3 | 動き始めるもの | `startDaemon` の中の `activate`：監査ログ `config.load`（actor は読み直した者）・8.6 の後始末・保留の再送の後始末・ホストの道具・順番待ち・会話・組織・準備・承認の対象。待ち受けたあとのもの（中継・トリガー・順番待ちの開始・期限・通知）は `runActive`。設定の画面の保存では、承認のトランザクションの中で動き始める（better-sqlite3 の入れ子はセーブポイント） | 起動と同じ順で動かす。保存の応答が返ったときには、もう動いている |
| RM-4 | 修理モードの会社の ID | aicoop.yaml の値、なければ監査ログの最後の `config.load` の対象、どれもなければ決まった値（`c_000…`）を承認の payload に入れ、読み直しの会社の ID は確かめない | PC の承認だけで、中継にはつながない |
| RM-5 | 承認アプリ | ログインしたあと `GET /status` を読み終えるまでは「制御サーバーのようすを確かめています…」だけを出す（修理モードで動かない道を読みに行かない）。タブが裏でも長い間隔で読む。読めなければふつうの画面 | 修理モードで 503 のエラーを並べない |
| RM-6 | 残した道 | `startDaemon` は設定のエラーで投げなくなったが、CLI の `aicoop daemon` の「issues を持つエラーなら check の形で出す」は残した（古い本体のため）。`aicoop reload` が修理モードで 422 を受けたときの文は今までどおり（「前の設定のまま」） | 小さく保つ |
| RM-7 | まだ確かめていないこと | 本物の daemon をオーナーの PC（WSL2）で壊した設定から起こし、ランチャー・自動起動から開いて直すこと。E-008 の直しは Linux・macOS の単体テストだけ（Windows の開発機では飛ばす） | オーナーの PC の状態を変えない |

### 会話を消す（D-165〜D-169）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| CD-1 | 決定の番号 | D-165〜D-169 にした（この作業に割り当てられた範囲） | 同時に進むほかの PR と番号を重ねない |
| CD-2 | 消す順 | 先にすべての会話の終わっていないターンを止め（`stop` と同じ `cancelTurns`）、そのあと1つのトランザクションで「まだ終わっていないターンがないか」を確かめてから、会話ごとに行を消して監査ログを書く。セッションのファイルは、トランザクションのあとで消す（消せなくてもログに残すだけ。行はもうないので続きには使われない） | 止めきれなかったときに何も消さない。ファイルはトランザクションで戻せない |
| CD-3 | セッションのファイル | `memberHome(<社員>)/.claude/projects/<プロジェクト>/` の直下の `<ID>.jsonl` と `<ID>/`。ID は `^[A-Za-z0-9-]{1,100}$` だけ（`sessions` の ID の確かめは制御文字だけなので、`../` を含みうる）。ホーム・`.claude`・`projects`・プロジェクトのフォルダは lstat で本物のディレクトリのときだけ見る | 箱の中の者がホームにリンクを置ける（5.4.4 と同じ考え）。本物の Claude Code で、プロジェクトのフォルダの名前とファイルの形はまだ確かめていない |
| CD-4 | 止めたターンの会話への知らせ | 止めると今までどおり「止めました」の system の発言を足すが、すぐに会話ごと消える | `stop` と同じ道を通す |
| CD-5 | SSE のつなぎを閉じる | 消した会話のつなぎは `close()` で閉じる（`deleted` のイベントは足さない）。画面は、つなぎ直しで `404` になる。あわせて、閉じたつなぎを外すとき（`unsubscribe`）に数を二重に減らしていたのを直した（`close()` のあとも同じ） | 画面は消したら一覧へ移る。ほかのタブは読めなくなったことで分かる |
| CD-6 | CLI の `chat rm` | `aicoop chat <語>` は、`chat <語>` というコマンドがあればそれ、なければ今までどおり話す相手として読む（`cli.ts`。続く語を受けないコマンド（`devices`）は、今までどおり打ち間違いとして案内）。社員 ID が `rm` の社員とは `aicoop chat rm` で話せない（承認アプリで話す） | 9.1 のとおり `aicoop chat` の下に置く。`rm` という社員 ID はまずない |
| CD-7 | CLI の確かめ | 一覧（`GET /conversations?limit=500`）で ID があるかを先に確かめ（なければ送らずに 1）、端末なら題・相手・動いている返事の数を出して `[y/N]`。端末でなく `--yes` もなければ 2。引数は可変長（`PositionalSpec.variadic`） | `secret rm`・`devices revoke`（CL-6）と同じ |
| CD-8 | 承認アプリ | 会話の一覧に、選ぶ欄（`<題> を選ぶ`）・「相手がいない会話をすべて選ぶ」（相手のいない会話があるときだけ）・「選んだ会話を消す（N件）」。会話の画面の見出しに「この会話を消す」、相手がいない会話には「読むことと消すことだけができます」。窓は `ConfirmDialog`（はじめのフォーカスは「やめる」） | D-169 |

### 実行の記録と監査ログの確かめ（D-140〜D-144）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| LG-15 | 決定の番号と表の番号 | D-140〜D-144 を使った（この作業に割り当てられた範囲）。接頭辞 LG- は Claude のログイン（LG-1〜LG-14）と同じなので、15 から続けた | 同時に進むほかの PR と番号を重ねない |
| LG-16 | 整形を移した先 | `cli` の `logs/format.ts`・`ui/text.ts`・`ui/time.ts` を `@aicoop/shared/display`（`shared/src/display/`）に移し、CLI の `ui/text.ts`・`ui/time.ts` はそこから出し直すだけにした。端末の色は `LogStyle`（CLI の `Style` と同じ形）で渡し、制御サーバーは `PLAIN_STYLE` | 整形と無害化を1つにする（D-140）。CLI の多くのファイルの import を変えずに済む |
| LG-17 | 記録を毎回最初から整形する | `GET /tasks/{id}/log` は、そのタスクのすべての実行の記録を読み、最初から整形してから `after` で切る（`daemon/src/api/task-log.ts`）。大きな記録（数十 MB）では1回の読み込みが重くなる | 道具の名前を前の行から引くので、途中からは整形できない。記録は30日で消える（DM-21）。重ければ、整形の結果を実行ごとに覚えておく形にする |
| LG-18 | 確かめの「同時に1つ」 | `POST /audit/verify` は制御サーバーの中で同期に（ほかの要求を挟まずに）確かめるので、2つが重なることは今はない。あとで非同期にしても重ならないよう、確かめているあいだの2つ目は `409 invalid_state` にする印を置いた。承認アプリは、結果が出るまでボタンを押せなくする | D-143。重なる道がないので、409 になることはテストしていない |
| LG-19 | 失敗のときの「確かめた行の数」 | 切れているときは `seq`・`reason`・`message` だけを返し、行の数は返さない（`aicoop audit verify --json` と同じ） | 5.16 の5 の「確かめた行の数と、切れていれば最初の行の seq」を、つながっているときは数、切れているときは seq と読んだ |
| LG-20 | 承認アプリの表示 | 記録は `Untrusted`（外から来た文章として囲む。等幅・`pre-wrap`・32rem で巻き取り）に `SafeText` で出す。1回の読み込みで `more` を20回まで続けて読み、残りは次の回に。2秒ごとの読み直しは `usePolling`（見えていないあいだは読まない）。読んでいるあいだは次の読み込みを始めない（StrictMode で効果が2回動くと、同じ `after` で2回読んで行が重なった。モックで見つけた） | D-144 |
| LG-21 | `runs.log_path` | API の `RunView.log_path` は今までどおり返す（CLI の `aicoop logs` が直接読む）。`GET /tasks/{id}/log` だけが、その値を使わない | D-142 |

### P5 の画面の残り（D-150〜D-155）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| UI2-1 | 決定の番号 | D-150〜D-155 にした（この作業に割り当てられた範囲。D-156 は使わない） | 同時に進むほかの PR（D-69・D-70）と番号を重ねない |
| UI2-2 | イメージの版の形 | 制御サーバーは `^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?$`（`CLAUDE_VERSION_PATTERN`）と `latest`。CLI の `--claude-version` の形（桁の上限なし）より狭い。子のプロセスには `--group=<id>`・`--claude-version=<版>` の1つの引数で渡す | 確かめた値だけを、オプションと取り違えない形で渡す |
| UI2-3 | 消したあとのフォルダ | ファイルだけ消し、空になったフォルダ（スキルのフォルダを含む）は残す。スキルをまるごと消すには、役職の `skills` から外してから、ターミナルでフォルダを消す | 検証の結果（役職の skills の参照）を変えない。オーナーに確かめたい |
| UI2-4 | 修理モードで消すとき | 消すときだけ、消さないときの検証ともう一度比べ、新しく出る E- のエラー（コード・ファイル・位置・文が同じものは同じとみなす）があれば 422。書き換え・新しいファイルは今までどおり（D-136） | 必須のファイル・参照されている md を、エラーが残る修理モードで消せないように |
| UI2-5 | ログインの確かめを入れる場所 | 会話の相手の一覧（`GET /conversations/directory`）と会話の参加者だけ。発言（`POST /conversations/{id}/messages`）・`POST /tasks`・トリガーは今までどおり受け、実行の前の確かめで同じ理由で失敗する。箱のドライバーがないときは、その理由を先に出す（`setup_step: null`） | D-102 の流れ（最初の発言で会話を作る）を変えない。ログインは毎回 lstat するだけで軽い |
| UI2-6 | まだ確かめていないこと | 本物の daemon とオーナーの Edge で、準備の画面のイメージ（部署・版）、設定の画面のスキル・プリセットの作る・消す、ログインのないときの右の詳細。イメージは本物の Gondolin では作っていない（偽の作る部品だけ） | オーナーの PC の状態を変えない |
| UI2-7 | 9.1 の表と承認アプリの対応のテスト | `approver/src/lib/router.ts` の道の名前と `api/client.ts` のメソッドの名前を、ファイルの文字として探す（承認アプリを import しない）。9.1 の表は `docs/design.md` を読んで、セルの中の `\|` を区切りにしない | cli のテストから approver（React）を読み込まない |

### 依頼票の直接の依頼（D-173〜D-177）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| DR-1 | 決定の番号 | D-173〜D-177 にした（この作業に割り当てられた範囲 D-173〜D-178 のうち。D-178 は使わない） | 同時に進むほかの PR と番号を重ねない |
| DR-2 | 確かめる順 | 入力の形（`member` は ID の形）→ `can_request`（`not_allowed`）→ 深さ（`too_deep`）→ 社員とスレッドの指定（`invalid_input`）→ 動かせるか（`not_allowed`）→ 1日の件数（`daily_limit`、トランザクションの中）。社員の確かめは `can_request` のあと（出せない部署の社員の有無を探らせない） | 拒否側に倒し、知らせることを最小にする |
| DR-3 | 「スレッドの持ち主」 | `tasks` に（社員, 受け手の部署, スレッド）の行があること。`sessions` の表は見ない（セッションはタスクの実行からしか作られないため）。会話のスレッドは、受け手の部署のだれかがそのスレッドにトリガー `chat` のタスクを持っていれば、だれの指定でも断る（`tickets/threads.ts`） | 同じ名前のスレッドを会話にも使っていたら、迷わず断る |
| DR-4 | レビューのタスクに添える指定 | 社員 ID は目的に書く。スレッド名は `^[A-Za-z0-9._:-]{1,100}$` に合えば目的に、合わなければ背景（外から来た文章として囲む側）に書く | スレッド名は CEO の `assign_task` などで AI が決められる文字なので、目的（囲まない側）に好きな文を入れさせない |
| DR-5 | 一覧の題と件数 | 最初のタスクの目的の1行目、40文字まで（超えたら `…`）、`\p{Cc}\p{Cf}\p{Zl}\p{Zp}` は `?`。社員ごとに5つ、最後に動いた時刻（`ended_at`・`started_at`・`created_at` の新しいもの）が `sessions.max_idle_days` 日のうちのもの。指定（`request_department`）は古いスレッドも受ける | 題だけで選べるようにし、他部署の仕事の中身は流さない。古いスレッドは新しいセッションになる（5.4.5 の5）ので一覧に出さない |
| DR-6 | require_review で部長のいない部署 | 警告（W-）は出さない | 部長のいない部署はもともと直接受けるので、害がない。6.10 の W- の番号をほかの PR と重ねない |
| DR-7 | 組織の画面・組織の提案 | `require_review` は組織の部署のフォーム（5.15 の7）と CEO の組織の提案の項目には、まだ足していない。`groups.yaml` を書き換える組織の変更は、書いていない項目を残す（→ D-182〜D-184 で足した。RV-1〜RV-7） | 今回の範囲を依頼票の道に絞った |
| DR-8 | まだ確かめていないこと | 本物の daemon・本物の Claude Code で、直接の依頼が受け手のセッションの続き（`--resume`）で動くこと。承認アプリの表示は `?mock` とテストだけで確かめた | 本物の資格に触れない作業のため |

### スマホから会話を読む・書く（D-157〜D-162）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| MC-1 | 決定の番号 | D-157〜D-162 にした（この作業に割り当てられた範囲 D-157〜D-164 のうち。D-163・D-164 は使わない） | 同時に進むほかの PR と番号を重ねない |
| MC-2 | 中継から受ける道の分け方 | `/conversations` 全体の `requirePcOwner` をやめ、PC だけの道（`POST /conversations`・`GET /conversations/directory`・`GET /conversations/{id}/events`・`POST /conversations/delete`）に1つずつ付けた。ほかの道はログインした呼び手（Bearer・クッキー・パスキーなし・中継の端末のセッション）を受ける | 足した道を中継に開けてしまわないよう、閉じるものを道ごとに明示する。拒否される側は `mobile-chat-acceptance.test.ts` と `p3-acceptance.test.ts` で確かめる |
| MC-3 | 取りに行きのためる場所 | `conversations/updates.ts`。会話ごとに `subscribe` を1本使い（SSE の上限4本・16本に数える）、カーソルは `<6バイトの乱数の base64url>.<番号>`。来たら0.3秒だけ続きを待つ。大きさは JSON の文字数×3 で見積もる（UTF-8 の上限）。会話を消したらつなぎが閉じ、待っている取りに行きは `reset` で返る（画面は読み直して `404` を出す） | 中継の答えは1回きりなので、答えのあいだに来た出来事を落とさない。同じカーソルで取り直せば同じものが返る（答えが中継で失われても取り直せる） |
| MC-4 | 中継のトンネルの待ち時間 | 承認アプリのトンネルは答えを20秒待つ（`tunnel.ts`）。取りに行きは15秒までにして、その中に収める | 待ちすぎて「届かない」と扱われないため |
| MC-5 | 上限を数える場所 | （発言の回数の上限は D-179 でなくした。いまは取りに行きの同時の本数だけ）`conversations/rate-limit.ts`。このプロセスのメモリだけ（起動し直せば数え直す）。数えるのは中継から来た要求だけで、CLI・PC のブラウザは数えない。時計は daemon の `now` | 盗まれたスマホから利用枠を使い切らせない（D-160）。PC は今までどおり |
| MC-6 | 古い中継との組み合わせ | 中継の `push_hint` の確かめは知らないキーを捨てるので、更新していない中継は `kind` つきの会話の知らせを黙って捨てる（承認待ちの知らせは `kind` を付けないので届く）。中継の `PushSender.send` に `kind` を足し、Web Push の `topic` を `aicoop-pending`・`aicoop-chat` に分けた | 自分で建てた中継（`wrangler deploy`）は、更新するまで会話の知らせが出ない。承認待ちの知らせは壊さない |
| MC-7 | 会話の知らせの見張り | 承認待ちと同じ2秒ごとの見回り（`relay/service.ts`）で、`unreadConversationHeads`（SQL で会話ごとの最後の発言と見た発言を比べる）を読む。前に見た「未読の会話の最後の発言」になかったものが現れたら送る。30秒に1回まで（たまったものは30秒たってから1回）。**D-180 で改めた**：間隔の上限はなくし、重ねて鳴らさない判定を `relay/chat-push.ts`（会話ごとに、知らせたときの `seen_message_id` を覚える）に移した。中継につながっていない・スマホがないときは送らない | 返事と「頼みました」が続けて来ても、何度も鳴らさない。起動したときにあったものでは送らない |
| MC-8 | 中継に見せない組織の提案 | `GET /conversations/{id}/messages` の `proposals` を空に、取りに行きから `proposal` を除く。提案を知らせる `system` の発言の本文（案の ID と CEO の理由の1行目）は残る | 発言の本文は CEO が書いた会話の一部で、CEO は返事の文でも同じことを言える。隠すのは変更の一覧・許可の前後・指示書の全文（T-16） |
| MC-9 | スマホの画面 | 会話の一覧（`PhoneChatList`）は題・1対1か部屋か・最後の発言・未読・動いているターン・相手がいないだけ（相手の一覧を読めないので、相手の名前は出さない）。ナビゲーションの「会話」に未読の会話の数。会話の画面は PC と同じ `ConversationPane` で、見出しのボタンは「会話の一覧」だけ。入力欄は画面の下に貼り付け（`position: sticky`）、Enter は改行。見えていないあいだは一覧を読み直さない（通知はプッシュ）。**D-188 で改めた**：一覧の上に「新しい会話」を足した（PN-5） | D-162 |
| MC-10 | モック | `?mock&phone` で、中継から開いたスマホの真似（取りに行き・作る・相手の一覧・消すは 404・提案の姿なし）。**D-188 で改めた**：作るは受け、相手の一覧は最小限の形（`toDirectoryBrief`）で返す。消すは 404 のまま | 画面を見て確かめるため |

### スマホの発言と会話の知らせの上限をなくす（D-179・D-180）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| RL-1 | 決定の番号 | D-179・D-180 にした（割り当ての D-179〜D-181 のうち。D-181 は使わない） | 同時に進むほかの PR と番号を重ねない |
| RL-2 | `rate_limited`（429）の誤り | `ApiErrorCode` と `ConversationError` から除いた（ほかに使う道がない） | 使わない誤りを型に残さない |
| RL-3 | 会話の知らせの重ねない判定 | `relay/chat-push.ts` の `createChatPushGate`。会話の ID ごとに、知らせたときの `seen_message_id`（なければ空）を覚え、未読でなくなった会話は忘れる。送れなかったら次の見回りでもう一度送る | 見回りの間隔（2秒）のあいだに既読と新しい未読が入れ替わっても落とさない。覚えるのは未読の会話の数（500まで）だけ |
| RL-4 | 中継の Web Push | 回数の上限はもともとない（`relay/core.ts` の `pushHint`）。変えない | 会話の知らせが中継で落ちない |

### スマホから新しい会話を始める（D-188〜D-190）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| PN-1 | 決定の番号 | D-188〜D-190 にした（この作業に割り当てられた範囲） | 同時に進むほかの PR と番号を重ねない |
| PN-2 | 中継に返す相手の一覧の形 | 同じ道 `GET /conversations/directory` で、中継から来たときだけ `toDirectoryBrief`（`@aicoop/shared/api`）で決めた欄を写す。型は `ConversationDirectoryBriefResponse`。PC の形（`DirectoryMemberView`・`DirectoryGroupView`）は最小限の形を広げたもの（`extends`）にしたので、承認アプリの「新しい会話」のフォームは PC とスマホで同じ部品（最小限の形だけを読む）を使う | 欄を足しても中継に漏れない。モック（`?mock&phone`）も同じ関数で写す |
| PN-3 | 社員の `message`（動かせない理由）を中継に返すか | 返す（`setup_step` は返さない） | 会話の参加者（`participants`）で中継にもう返している文で、選ぶときに「いま動かせません」の理由が分かる。準備の画面はスマホにない |
| PN-4 | 監査ログ `conversation.create` の中身 | `{ kind, member, group, by }`（`conversation.delete` と同じ並び）。actor と `by` は `actorOf`（中継なら `owner:<端末ID>`）。経路（中継か PC か）の欄は足さない。「CEO に頼む」で CEO との会話を作ったときも書く。`createConversation` と同じ `writeTransaction` の中で書く | 発言（`conversation_messages.actor`）・`task.state` と同じ書き方にそろえる。端末 ID から端末の種類（スマホか）は端末の一覧で分かる |
| PN-5 | スマホの画面 | 会話の一覧（`PhoneChatList`）の上に「新しい会話」のボタン。押すと、そのときだけ相手の一覧を読み、PC と同じフォーム（`NewConversationForm`。相手の `select`・題・「会話を作る」・「やめる」）を出す。作ったら会話の一覧を読み直して `#/chat/<ID>` へ。会話の画面の見出しは「会話の一覧」だけのまま。案内の文は「会話を消すのは、PC の承認アプリでできます」にした | 一覧を開くたびに中継へ相手の一覧を取りに行かない。スマホの `select` は OS の選ぶ画面になり、狭い幅で崩れない |
| PN-6 | 実物で確かめていないこと | 本物のスマホ（iPhone の PWA・Android の Chrome）と本物の中継で、新しい会話を作って発言するところ。確かめたのは、本物の daemon と 127.0.0.1 の中継（`@aicoop/relay/node`）とソフトウェアのパスキーの受け入れテストと、Vite のモック（`?mock&phone`、幅 375px） | 本物の端末・Cloudflare は手元で動かせない |

### 部長も受け手もいない部署への依頼票を CEO に回す（D-185〜D-187）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| CR-1 | 決定の番号 | D-185〜D-187 にした（この作業に割り当てられた範囲 D-185〜D-187 をすべて使った） | 同時に進むほかの PR と番号を重ねない |
| CR-2 | CEO の決め方の道具 | 新しい道具は足さず、CEO に `review_decision` を見せた（`holdToolNamesFor("ceo")` が `["review_decision"]`、説明文は CEO 向け）。オーナーの文の「assign_task で社員を指定する」は使っていない | `assign_task` は依頼票と結びつかず結果が依頼元に届かない。断る道具もない。`review_decision` の依頼票の pass・reject は、そのまま「振る・断る」で、部長と同じ確かめ・同じ知らせを通る（`holds/review.ts` の `decideTicket` を部長と CEO で共有） |
| CR-3 | 「CEO が動かせる」の判定 | 役職 `ceo` の社員がいて、`canRun`（箱なしのドライバーがある）なら回す（`tickets/ceo.ts` の `ticketCeoFor`）。Claude のログインは見ない | ホストの道具待ち・CEO に聞くと同じ判定。依頼票を出す社員はログインを使って動いているので、新しく出た依頼票の時点ではログインがある。回し直し（画面の組織の変更）でログインがなければ、CEO のタスクが実行の前の確かめで失敗し、D-186 の(4) で却下されて依頼元に届く |
| CR-4 | CEO のタスク | トリガー `ceo`・スレッドなし（`task-<id>`）・`review_subject` に依頼票の ID・`ticket_id` は空・`source_task_id` は空。目的に依頼票の ID・宛先と依頼元の部署・振れる社員（その部署の AI の社員で動かせる者）、背景に依頼の中身（`renderTicket`、部長のレビューと同じ）を囲んで入れる | `ticket_id` を付けると、依頼の深さ（`taskTicketDepth`）や依頼票の終わり方の判定に CEO のタスクが混ざる。`source_task_id` は会話・CEO に聞くの判定に使われている |
| CR-5 | 決めないまま終わったときの見直し | `tickets/finish.ts` の `settleTicketForTask`（実行が終わるたび）と `settleOpenTickets`（1分ごと）。`review_subject` がその依頼票でトリガー `ceo` のタスクが1つも終わっていない状態でなくなったら却下（`by: system`、コメント `CEO_UNDECIDED_COMMENT`） | 部長のレビューのタスクが失敗したときは今も依頼票が残る（今回は変えていない）が、CEO に回したものはオーナーが決める道がなく、依頼元がいつまでも待つため |
| CR-6 | 決まったときの取り消し | CEO が決めたら、同じ依頼票の CEO のタスクのうち `queued`・`waiting_limit`・`blocked_host_tool` のものを取り消す（動いているものはそのまま。その中の `review_decision` は「CEO の判断を待っていません」になる） | 会話のターンで決めたあとに、無駄な実行をしない |
| CR-7 | まだ確かめていないこと | 本物の daemon・本物の Claude Code の CEO が、回ってきた依頼票を読んで `review_decision` で振る・断ること。承認アプリの表示は `?mock` とテストだけで確かめた | 本物の資格に触れない作業のため |
| CR-8 | 回ってきたあとの組織の変更 | `pending_ceo` の依頼票は、あとで部長や受け手ができても回し直さない（CEO がそのまま決める）。CEO を解雇したら、CEO のタスクが動けずに終わり、CR-5 で却下される | 回し直しの道（D-129）は部長の解雇・担当の変更だけなので、範囲を広げなかった |
| CR-9 | 表の版 | state.db の版11（`tickets.ceo_routed`）。並行の PR が版を足したら、マージの順で番号を付け直す | 版は `MIGRATIONS` の順で決まる |

### 「必ず部長を通す」を組織の画面と CEO の提案で（D-182〜D-184）

オーナーの要望（2026-12-03）：「『必ず部長を通す』を組織の画面から切り替えられるようにする。CEO もそれを決められるようにする。（CEO が決めたものは）俺が承認したら効くように」。決めたことは D-182〜D-184。細部（下の表）は実装で決めた。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| RV-1 | 決定の番号 | D-182〜D-184 にした（この作業に割り当てられた範囲） | 同時に進むほかの PR（D-185〜）と番号を重ねない |
| RV-2 | オフにするときの groups.yaml | キーを消さずに `require_review: false` と書く（行の後ろのコメントは残す）。作るときは、オンのときだけ書く（フォームはオフなら送らない。CEO が `false` を書けば `false` と書く） | 変えたことが YAML で見える。既定の `false` の部署の YAML を増やさない |
| RV-3 | ブロックの表に項目を足す場所（`yaml-edit.ts` の `blockAppendAt`） | 最後の項目の値の行の終わりから、表のキーより深く字下げしたコメントの行（空行をはさんでもよい）までを含めて、そのあとに足す。前は yaml のノードの終わり（`range[2]`）を使っていて、あとに浅いコメント（雛形の「# ▼ [P4]」）と次の部署が続くと、次の部署の中に足して断っていた（雛形の営業部に `require_review` を足せなかった） | 雛形の「▼…▲」のコメントの中身をあとで外しても、YAML が壊れない場所に足す |
| RV-4 | 要約の `require_review` | 作る部署でも「なし → オフ／オン」を出す（ほかの項目と同じ）。この版より前に出した、部署を作る CEO の案は、承認のときに作り直した要約に `require_review` の行が増えるので `stale` になる（書かない側に倒れる。72時間で期限が切れる） | 要約の形をそろえる。古い案を通すために要約を分けると、比べ方が二重になる |
| RV-5 | やめる向きの ⚠ の条件 | `group_update` で、前の設定が `true`・後の設定が `false` のときだけ。部長がいるかは、後の設定の `manages` で見る（同じ組で部長を解雇・付け替えたら、それを反映した文になる） | D-184 のとおり。部長のいない部署でも、あとで部長を雇えば効くので ⚠ は出す |
| RV-6 | 組織図・フォームの言葉 | 組織図の部署に「依頼の受け方」（「指定があれば直接受ける」「必ず部長を通す」「必ず部長を通す（部長がいないので効いていません。直接受けます）」）。フォームは「依頼の受け方」の欄にチェック「必ず部長を通す（require_review）」と、オフ・オンの説明、部長がいない部署（作る部署を含む）の ⓘ、オンから外したときの ⚠。要約の表は「オン／オフ」、やめる向きの「後」に ⚠ | オーナーが YAML のキーを知らなくても読めるようにし、キーの名前も添えて設定の画面と結びつける |
| RV-7 | まだ確かめていないこと | 本物の daemon とオーナーの Edge で、フォームから切り替えて承認すること。受け入れテスト（本物の daemon・ソフトウェアのパスキー・偽の箱）と `?mock` の画面（幅 800px と 375px）では確かめた。中継から `POST /org/changes` が `404` になるのは前からの守り（`requireLocalSession`）で、テストは足したが Red にはならなかった | 本物の資格に触れない作業のため |

### 承認アプリの見た目の刷新（D-191〜D-195）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| VS-1 | 決定の番号 | D-191〜D-195 にした（この作業に割り当てられた範囲） | 同時に進むほかの PR と番号を重ねない |
| VS-2 | 文字の同梱 | `@fontsource/inter`・`@fontsource/geist-mono`（5.3.0、SIL OFL 1.1）の latin だけ。Inter は 400・500・600、Geist Mono は 400・500。PWA の控え（precache）には woff2 だけを入れる（`vite.config.ts` の `globPatterns`）。Node.js の中継（`relay/src/node.ts`）の型に `.woff2`・`.woff` を足した | 和文の字体を入れると数 MB になる。CSP は `font-src 'self'` のまま |
| VS-3 | 状態の印 | ホーム・会話・右の詳細・組織の提案のカードは、点と文の `StatusText`（`components/ui.tsx`）。期限はホームの行とカードで短い文の `DeadlineShort`。ほかの画面の `Badge`・`DeadlineText`（記号つき）は CSS の見た目だけそろえ、記号は残した | ほかの画面のテストと、同時に進むほかの作業が触るファイル（稼働状況・組織のフォーム）を大きく変えないため。次の作り直しで外す（D-193 の5） |
| VS-4 | ホームの見出しと件数 | 分類の見出しは「あなたの判断待ち（N件）」のまま（読み上げの名前とテストが使う）。件数の帯は、DOM では文→数字の順に置き、CSS で数字を上に大きく出す（読み上げは「あなたの判断待ち 2件」） | 見た目を見本に合わせ、読み上げの順を変えない |
| VS-5 | 知らせ（system）の発言 | 見本にはない。絵の上でも読めるよう、ごく薄い白の面（明るい表示で白の45%）に載せた。会話が空のときの「まだ発言はありません」も淡い白の面に載せた | 絵の上の灰の文字が読みにくかった（モックの開発部・役員室の絵で確かめた） |
| VS-6 | まだ確かめていないこと | 本物の daemon とオーナーの Edge・本物のスマホ（iPhone のホーム画面の PWA）での見え方と、`backdrop-filter` の重さ。暗い表示は headless Chrome で社長室とホームを見ただけ | 確かめたのは `?mock`・`?mock&phone` を Vite で開いたものだけ |
| VS-7 | PWA の色 | manifest の `theme_color`・`background_color` と `index.html` の `theme-color` を紙の色（`#faf9f6`、暗い表示は `#161614`）にした。アイコン（紺の盾）は変えていない | 画面の色とタイトルバーの色をそろえる。アイコンを変えるかはオーナーに確かめる |
| VS-8 | 宛先の表示 | オーナーの発言の「→ 社員」を「宛先 社員」にした | 記号をやめる（D-193）。意味は同じ |
| VS-9 | 未読の印の色 | 墨の点（D-193 の3）。デザイン案ではオレンジだった | オレンジは「あなたの判断が要る」ものだけにする（D-191 の1）。オーナーに確かめる |
| VS-10 | 1文字のショートカット | デザイン案の「新しい会話 N」は入れていない（D-193 の6） | 読み上げソフトのキーとぶつかる（WCAG 2.1.4）。入れるなら、切り替えられる設定と一緒に |

### 部署の背景（D-196〜D-199）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| BG-1 | 決定の番号 | D-196〜D-199 にした（この作業に割り当てられた範囲をすべて使った。D-199 は第2段の承認アプリの決定で、先に書いた） | 同時に進むほかの PR と番号を重ねない。設計を先に決める |
| BG-2 | 置き場所 | 背景の一覧・既定の決まり・API の型は `shared/src/backgrounds.ts` 1つにまとめ、`@aicoop/shared`（`index.ts`）と `@aicoop/shared/api`（`api.ts` の `export *`）の両方から出す | 承認アプリは `@aicoop/shared/api` だけを読む（ブラウザで Node の部品を読まない）。`backgrounds.ts` は Node に依存しない |
| BG-3 | 既定の決まり | `defaultBackgroundFor` は PR #98 の `backgroundFor`（`approver/src/lib/scene.ts`）と同じ計算（ID の文字の `(sum*31+code)%9973` で `studio`・`library`・`lounge`）。テストも #98 の `scene.test.ts` と同じ例 | 第2段で承認アプリの `backgroundFor` をこちらに差し替えたとき、絵が変わらない |
| BG-4 | 部署 `ceo` のない会社 | 割り当てられるのは groups.yaml にある部署だけなので、部署 `ceo` のない会社（A-4）では社長室・ホームの背景は既定（社長室）のまま選べない | 「知らない部署は断る」「消えた部署の割り当ては消す」と同じ決まりで扱える。CEO のいない会社は珍しい |
| BG-5 | 消えた部署の掃除 | 読み直し（`reloadConfig`。`aicoop reload`・設定の画面の保存・組織の変更の承認のどれも通る）と起動（`activate`）で、いまの groups.yaml にない部署の行を消す。消したことは監査ログには書かず、daemon のログに書く。CEO の道具・API は、いまの groups.yaml（実行の始まりの設定ではない）で部署を確かめる | 部署を消す道が3つあるので、設定が効く1か所で消す。部署を消したこと自体は `config.change`・`config.load` に残る。実行の途中で消えた部署に CEO が割り当てても、行を残さない |
| BG-6 | 同じものを選び直したとき | 何も書かない（監査ログも書かない）。応答は今の姿 | 画面で同じ絵を押し直しても記録が増えない |
| BG-7 | CEO の割り当てを消す道 | 作っていない（CEO は別の背景を割り当て直せる。`null` は `invalid_input`） | 要望にない。オーナーが選べば CEO の割り当ては効かない |
| BG-8 | 実物で確かめていないこと | 本物の Claude Code の CEO が、部署を作ったあとに `set_group_background` を使うか。確かめたのは、本物の daemon・偽の CEO（道具ゲートを本当に呼ぶ）の受け入れテストと、中継の呼び手（`relayEnv`。relay/service.ts と同じ）の道のテスト | 本物の資格に触れない作業のため |
| BG-9 | CLI のコマンド | 足していない（API は CLI の Bearer から受ける）。`approver-parity.test.ts`（D-155）は CLI のコマンドごとに承認アプリの画面を求めるだけで、画面ごとに CLI を求めないので、第2段でも要らない | オーナーの答え（2026-12-03、取りまとめ役から）：「`approver-parity.test.ts` の決まりで要るなら足す」。要らなかった |
| BG-10 | 表の版 | state.db の版12（`group_backgrounds`）。並行の PR が版を足したら、マージの順で番号を付け直す | 版は `MIGRATIONS` の順で決まる |
| BG-11 | 承認アプリの読み方 | `lib/backgrounds.tsx` の `BackgroundsProvider`（会話の相手の一覧と同じく、数秒ごとに読み直す）。選んだら daemon の答え（その部署の姿）を読み直しが済むまで重ねる。スマホ（中継）は読まない。読めなければ（古い daemon の 404 など）既定の絵のまま、選ぶ欄も出さない | 選んだらすぐ背景が変わる。CEO が割り当てたら、次の読み直しで変わる |
| BG-12 | 選ぶ欄の置き場所 | 右の詳細は、部署の部屋と CEO（社長室）の1対1だけに置く（ほかの社員の1対1には置かない）。ホームは右の詳細がないので、見出しの下に置く（幅の広い PC の画面だけ）。設定の画面は `<BackgroundSettings />` を1行で差し込み、狭い PC の画面でも出す（D-199 の5） | 「部署の部屋・社長室・ホーム」（要望）にそろえた。社員との会話で部署の絵を変えると、どの部署の絵かが分かりにくい。設定の画面はほかの作業が作り直すので、独立した部品にした |
| BG-13 | 見た目 | 小さな絵は背景と同じ `scene-<ID>` のクラスで敷く。いまの選択（オーナーの選択か「CEO に任せる」）は `aria-pressed` と黒い輪、効いている絵には線のチェックの印。CSS は `components/BackgroundPicker.css`（`styles.css` を触らない） | インラインの style を使わない（CSP）。ほかの作業の `styles.css` の作り直しとぶつけない |
| BG-14 | 見て確かめたこと・まだのこと | Vite のモック（`?mock`）で、幅 1440×900（部署の部屋・社長室・ホーム・設定の画面）と 390×844（ホームに選ぶ欄が出ない・設定の画面の一覧が崩れない、横にはみ出さない）を見た。本物の daemon とオーナーの Edge では、まだ見ていない | 本物の資格に触れない作業のため |

### 承認アプリの残りの画面（D-200〜D-203）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| RS-1 | 決定の番号 | D-200〜D-203 にした（この作業に割り当てられた D-200〜D-205 のうち。D-204・D-205 は使っていない） | 同時に進むほかの PR と番号を重ねない |
| RS-2 | 状態の印 | `StatusLabel` から `symbol` を外し、`Badge` は `StatusText` と同じ（点と言葉）。期限の `DeadlineText` は文と色だけ。準備の段の「済み・まだ」、中継の「つながっています」、端末の「この端末」、トリガーの「有効」も点と言葉。開け閉めの三角（`details` の印）も CSS で描く線の山形にした | 記号は環境で形が変わり、意味が伝わらない（D-200） |
| RS-3 | 注意の文 | `components/ui.tsx` の `RiskText`（注意の線のアイコンとオレンジ）と `withoutMark`（制御サーバーの文の先頭の「⚠」を表示で外す）。承認アプリが作る「制限なし」の文からも ⚠ を外した（`lib/org.ts` の `UNRESTRICTED_TEXT`、`lib/summary.ts` の `risky`） | 要約そのもの（署名の対象）は変えず、表示だけを変える。CLI・CEO の道具の文はこの変更では変えない |
| RS-4 | 行の一覧 | ホームの行を `components/Row.tsx` に取り出し、稼働状況（タスク・依頼票・箱・トリガー・警告）・承認待ち・組織（提案・トリガー）・端末・記録・ホストの道具で使う。カードの `.card` は面を付けない形にした（ログインの画面・新しい会話の欄も同じ）。開いている組織のフォームだけは白い面に浮かせ（線なし）、変更の確かめは決めるものなので細い縁取り | D-201。行全体で開くものは行がリンク、ボタンを持つ行は題だけがリンク |
| RS-5 | 最近決めたもの | `GET /holds?status=approved,rejected,expired,replayed,replay_failed` と `GET /grants?status=active,rejected,expired` を、承認待ちの読み直しとは別に1回だけ読む（新しい順に30件）。読めなくても目立つ知らせは出さない | 決まったものは変わらないので、読み直さない。承認待ちの邪魔をしない |
| RS-6 | 稼働状況 | 状態ごとの数はボタン（押すとその状態で一覧を絞る）。絞り込みに「終わっていないもの」「うまく終わらなかったもの」。うまく終わらなかった行に「やり直す」。「手動のタスクを作る」は見出しの右 | D-202・D-203 |
| RS-7 | 道に付けた値 | `#/settings?file=` は `CONFIG_FILE_PATH_PATTERN` を通ったものだけを道に入れ、さらに一覧にあるファイルだけを開く（一覧にないものを新しいファイルとして作り始めない）。`#/org?hire=` は部署の ID の形を通ったものだけを道に入れ、雇える部署（CEO・役員室・守られた部署でない）のときだけフォームを開く | D-203 の6。リンクから来た値を信じない |
| RS-8 | スマホの上のナビゲーション | 中継から `404` になる組織・準備・設定・資格・記憶を出さない（前は組織だけを外していた） | 押しても使えないものを並べない（D-201）。中継から呼べない道は画面にも出さない |
| RS-9 | まだ確かめていないこと | 本物の daemon・オーナーの Edge・本物のスマホでの見え方。確かめたのは `?mock`・`?mock&phone` を Vite で開いたもの（headless Chrome を DevTools Protocol で 1440×900 と 390×844 にして撮った。scratchpad の `ui-shots2/`） | 本物の資格に触れない作業のため |
| RS-10 | 部署の背景の欄 | 設定の画面の部署ごとの欄（#99 の `BackgroundPicker.css`）の灰色の面を外し、カーソルを当てたときだけ背景が出る形にした（CSS だけ） | D-201。部品の中身は変えていない |

### 手元の MCP サーバーとプラグイン（D-215〜D-223）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| EX-1 | 決定の番号 | D-215〜D-223 にした（この作業に割り当てられた D-215〜D-224 のうち。D-224 は使っていない） | 同時に進むほかの PR（D-209〜D-214 の Web の操作）と番号を重ねない |
| EX-2 | npm を動かす環境 | 環境変数は PATH・一時の HOME・空の `npm_config_userconfig`・`npm_config_globalconfig`・一時の `npm_config_cache`・`npm_config_ignore_scripts=true`・`npm_config_update_notifier=false`・`npm_config_registry=https://registry.npmjs.org/`・`npm_config_allow_git`/`allow_remote`/`allow_file`/`allow_directory=none`・`npm_config_git=false` と、git 用の `GIT_SSH_COMMAND=false`・`GIT_ALLOW_PROTOCOL=https`・`GIT_CONFIG_NOSYSTEM=1`・`GIT_CONFIG_GLOBAL=<一時の HOME の空のファイル>`・`GIT_TERMINAL_PROMPT=0` だけ（`SSH_AUTH_SOCK` などは引き継がない）。`--prefix <一時フォルダ> --ignore-scripts --omit=dev --no-audit --no-fund --loglevel=error`。3分で止める。入れたあと、隠しロックファイル（`node_modules/.package-lock.json`）の依存が、どれもレジストリから https で取ったもの（`resolved` がレジストリで始まり `integrity` がある）か、その中に同梱されたもの（`inBundle`）かを確かめ、違えば入れない（D-216 の2） | オーナーの `.npmrc` の資格・ssh の鍵・git の設定・daemon の環境変数を使わない。入れるときにコードを動かさない。git・URL・ファイルの依存を入れない |
| EX-3 | 入れたものの上限 | npm は 50,000 項目・500 MiB、プラグインは 2000 項目・50 MiB（D-218 の3）。数はファイル・フォルダ・リンクを合わせたもの | npm は依存が多い。プラグインは文章が主 |
| EX-4 | 動かす bin | パッケージの `package.json` の `bin`。文字なら名前は scope を除いたパッケージ名。パッケージのフォルダの外を指すもの・ふつうのファイルでないものは断る。bin が2つ以上で `bin` を書いていなければ断る | 迷うものは動かさない |
| EX-5 | 動かすコマンド | この daemon の node（`process.execPath`）で bin のファイルを動かす。box-srt の `spawnStdio` は、daemon の node と、読み取り専用のマウントの中のふつうのファイルだけを受ける（`-e` などは断る） | 箱の中で動くものを決まったものだけにする |
| EX-6 | サーバーのホーム | `runtime/<run_id>/mcp/<ID>/`（実行の終わりに runtime ごと消える） | 実行をまたいで状態を残さない |
| EX-7 | 書けない環境変数の名前 | 英大文字で始め、英大文字・数字・`_` で書く（`^[A-Z][A-Z0-9_]{0,63}$`）。`PATH`・`HOME`・`TMPDIR`・`TMP`・`TEMP`・`LANG`・`LANGUAGE`・`SHELL`・`ENV`・`BASH_ENV`・`IFS`・`PWD`・`OLDPWD`・`USER`・`LOGNAME`・CA とプロキシの名前（`RESERVED_MCP_ENV`）と、`LD_`・`DYLD_`・`NODE_`・`NPM_`・`GIT_`・`SSH_`・`OPENSSL_`・`SSL_`・`XDG_`・`LC_`・`AICOOP_`・`CLAUDE_`・`SRT_` で始まるもの（`RESERVED_MCP_ENV_PREFIXES`）は書けない | 箱・Node.js・npm・git・動的リンカー・TLS の動きを変える名前を書かせない（D-217 の5）。書ける名前を決まりで絞る |
| EX-8 | 監査ログ | サーバーの箱の通信の `proxy.decision` に `via: "mcp:<ID>"` を足す。services にないホストは理由 `not_allowed` | 社員の箱の通信と見分ける |
| EX-9 | git の取り方 | `git init` → `fetch --depth=1 --no-tags --no-recurse-submodules <url> <commit>` → `checkout --detach FETCH_HEAD` → `rev-parse HEAD` が書いたコミットか。`-c protocol.allow=never -c protocol.https.allow=always -c credential.helper= -c core.hooksPath=/dev/null`、`GIT_CONFIG_GLOBAL=/dev/null`・`GIT_CONFIG_NOSYSTEM=1`・`GIT_TERMINAL_PROMPT=0`・`GIT_LFS_SKIP_SMUDGE=1`・一時の HOME。コミットで取れないホストでは失敗する | 公開のリポジトリだけを、オーナーの資格を使わずに取る |
| EX-10 | プラグインの部品の数え方 | `commands/`・`agents/`・`output-styles/` の md、`skills/*/SKILL.md`、`bin/` のファイル。動かさない部品は、定義のファイルか `plugin.json` のキーがあるもの。md の前置きは先頭の `---` の中のいちばん上のキー `hooks`・`mcpServers` を見る | 承認する前に、何が入るかをオーナーが読める |
| EX-11 | 登録し直したとき | 取ってくる元（npm の版・git・コミット・名前）が同じなら `sha256` を残し、違えば外す | 引数・環境変数だけを直すときに、承認し直させない。版を変えたら承認し直す（D-215 の6） |
| EX-12 | 消す | 最後の項目を消したら `servers: {}`・`plugins: {}` にする。書いて読み直したら（設定の変更の `onApplied`）`extensions/<mcp\|plugins>/<ID>/` を消す。動いている実行のサーバーは、読み込んだものでそのまま動く | `servers:` だけでは null になり、検証で通らない |
| EX-13 | 入れたものの片付け | 入れるたびに、承認したもの（設定の `sha256`）と入れたばかりのもののほかを消す | 古い中身を残し続けない |
| EX-14 | 役職のフォームの選択肢 | `GET /org`・`get_org` の `catalog.plugins` は `{ id, approved }`（`sha256` があるか）。承認していないものにも付けられるが、「付けても渡りません」と添える | 先に役職に付けておき、あとで承認する順も許す。渡るかは実行の始めに決まる |
| EX-15 | MCP サーバーの箱のドライバー | `RunEnvironment.mcpDriver`（既定は `drivers.srt`）。テストは `FakeMcpBoxDriver`（閉じ込めずに子のプロセスで動かす） | 社員の箱のドライバーと分けて差し替えられるように |
| EX-16 | `allowManagedHooksOnly` | vm の管理設定にだけ書く。srt・CEO の `--settings` には書かない | 管理設定だけのキーで、`--settings` での効き方が分からない。プラグインのフックは渡すものから外してある（D-219 の2） |
| EX-17 | 承認アプリの欄 | 設定の画面の「MCP サーバーとプラグイン」（`ExtensionsSettings.tsx`。設定の画面には1行で差し込む）。修理モード・スマホ（中継）・道のない daemon（404）では出さない。CSS は `ExtensionsSettings.css`（`styles.css` を触らない） | ほかの作業の `styles.css` の作り直しとぶつけない |
| EX-18 | 見て確かめたこと | Vite のモック（`?mock`）で、幅 1440×900（設定の画面の欄・承認の確かめの欄・登録のフォーム・組織の画面の役職のフォームのプラグイン）と 390×844（横にはみ出さない）を見た | — |
| EX-19 | 確かめたこと・まだのこと | WSL2（Ubuntu 26.04）の本物の srt 0.0.83 で、MCP サーバーの箱から道具ゲートに届かない・ほかの作業フォルダと secrets.json を読めない・入れたフォルダに書けない（EROFS）・仮の札が資格プロキシの判定のあとで本物になることを確かめた（`srt.integration.test.ts` の D-216。CI の srt integration でも動く）。本物の npm・本物の git・本物のマーケットプレイス・本物の Claude Code の `--plugin-dir`（V-13）は、まだ確かめていない | 本物の資格・本物の Claude Code に触れない作業のため |
| EX-20 | プラグインの source のリンク | `.claude-plugin` と、`source` の途中・最後のフォルダを1つずつ lstat し、リンク（Windows の junction を含む）があれば断る。そのうえで `realpath(source)` が `realpath(リポジトリ)` の中にあるかを確かめる。git の手順は合わせて3分（手順ごとに残りの時間だけ待つ） | ホストのファイルを入れない（D-218 の2） |
| EX-21 | md の前置き | 先頭（BOM・空行を除く）が `---` だけの行なら前置き。閉じは、字下げ・後ろの空白・`...` も閉じとして探し、最初の閉じまでを YAML（`<<` の合わせを広げる）として読む。いちばん上のキーを、大文字・小文字・`-`・`_`・空白を無視して `hooks`・`mcpServers` と比べる。始まりの `---` のあとに文字がある・閉じがない・YAML として読めない・いちばん上が表でないものは断る | 正規表現で探すと、引用符・字下げ・1行の `{}` で通ってしまう（D-219 の3、P-3） |
| EX-22 | MCP サーバーの出力の上限 | srt の箱（`mcp_server`）の標準出力・標準エラーは、改行までためる途中で 4 MiB を超えたら、ためるのをやめてサーバーを止める。読み手に渡す前にためた出力が 16 MiB を超えても止める。社員の箱（Claude Code）は今までどおり | ためてから確かめると、改行のない出力でメモリを使い切る（D-216 の4） |
| EX-23 | srt の箱の環境変数 | `BoxSpec.env` と `exec`・`spawnStdio` の環境変数は、箱の中のコマンドの引数（`/usr/bin/env -u NO_PROXY -u no_proxy NAME=VALUE ... <コマンド>`）にだけ書き、箱の外で動く srt のプロセスには渡さない。ドライバーが入れる名前（仮の札・CA・一時フォルダ・プロキシ）は上書きさせない。HOME は srt の既定の書けるフォルダに使うので、srt のプロセスにも渡す | ホストの srt・Node.js の動きを、設定の環境変数で変えさせない（D-216 の7） |
| EX-24 | web の `*` | MCP サーバーの `services` に web があっても、ほかのサービスの hosts に名前で書いたホスト（`api.github.com` など）には届かない。そのサービスも `services` に書けば届く。ホストは小文字にして比べる | 社員の箱の判定（6.7）と同じにする（D-217 の2） |
| EX-25 | ハッシュと一覧の覚え | ハッシュはファイルを 1 MiB ずつ非同期で読み、リンクをたどらずに開く（`O_NOFOLLOW`）。調べたあとに大きくなっても上限までしか読まない。一覧の覚えは、項目ごとの相対パス・モード・大きさ・更新時刻・変更時刻（ナノ秒）・ino・リンクの指す先のハッシュ。入れたとき（取ってきたフォルダの覚え）・一覧でハッシュし直したとき・承認で確かめたときに覚える。覚えは daemon のメモリの中だけ。入れたあとは、入れ終えたときの設定から承認したハッシュを読み直して片付ける | 最大 500 MiB を同期で読むと daemon が止まる。一覧を開くたびに全体を読まない。入れているあいだに書かれた承認のフォルダを消さない（D-215 の6） |

### Web を操作する（ブラウザ。D-225〜D-230）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| BR-1 | 決定の番号 | D-225〜D-230 を使った（はじめはその前の番号で書いたが、Markdown の PR #104 と、MCP とプラグインの PR #106（D-215〜D-224）と重なるので付け替えた） | 同時に進むほかの PR と番号を重ねない |
| BR-2 | Playwright MCP の版と依存 | `@playwright/mcp` を `0.0.86` に固定（`^` を付けない。依存の `playwright`・`playwright-core` は `1.66.0-alpha-2026-11-18`）。daemon の dependencies。`index.js` の `createConnection` を起動の台が同じ Node.js の中で呼ぶ（子のプロセスを増やさない。BR-3） | 0.0.x は版ごとに道具と設定が変わる。上げるときは CI の `srt browser`・`vm browser` を通す |
| BR-3 | 起動の台が固めるもの | `browser-mcp.cjs`：`PLAYWRIGHT_MCP_*` の環境変数を消す（設定を上書きできるため）、`isolated: true`・`webmcp: false`・`allowUnrestrictedFileAccess: false`・`capabilities: []`・`extension: false`・`saveSession: false`・`headless: true`・`chromiumSandbox: false`・`contextOptions.ignoreHTTPSErrors: false`、`cdpEndpoint`・`remoteEndpoint`・`userDataDir`・`initPage`・`server`・`secrets` を消す。引数から `--ignore-certificate-errors*`・`--proxy-*`・`--no-proxy-server` を外し、`--disable-quic`・`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`・`--disable-dev-shm-usage`・`--ignore-certificate-errors-spki-list=<CA の SPKI>` を足す。固めた設定で、Playwright MCP の `createConnection`（`@playwright/mcp` の index.js）を呼び、ブラウザは台が `playwright-core` の `chromium.launch` で起こした Chromium の新しいコンテキストを渡す（`isolated` は台の側で守る）。Playwright MCP の既定の起こし方（CLI）は、ブラウザを Unix ソケットで公開する（`browser.bind`）が、srt の箱は seccomp で Unix ソケットを作らせない（`allowAllUnixSockets: false`）ので使わない。stdio の送り口は `playwright-core/lib/utilsBundle` の `StdioServerTransport` | 安全の境界は箱の網だが、設定のファイル（読み取り専用）に何が書かれていても、重ねての対策が効くように |
| BR-4 | 箱の中のプロキシと CA の受け取り方 | srt：`AICOOP_BROWSER_PROXY`（MCP の設定の `env` の `${HTTPS_PROXY:-}`）→ `HTTPS_PROXY` → `https_proxy` → `HTTP_PROXY` → `http_proxy` の順で、`http://<localhost・127.0.0.1・[::1]>:<ポート>` の形だけを使う。CA は `browser.json` の `ca_file`（vm は `/etc/gondolin/mitm/ca.crt`）→ `AICOOP_BROWSER_CA`（`${NODE_EXTRA_CA_CERTS:-}`）→ `NODE_EXTRA_CA_CERTS`。どれもなければ起動しない（終了コード 1） | Claude Code が stdio の MCP サーバーに自分の環境変数を渡すかを公式ドキュメントで確かめられなかったので、`${VAR:-}` の展開と両方で渡す。展開されなかった値（`${...}` のまま）は形が合わないので捨てる |
| BR-5 | MCP の設定と許可 | `mcp.json` の `browser` は `{type: "stdio", command, args}`（srt は `env` も）。vm：`/usr/bin/node /opt/aicoop/browser/browser-mcp.cjs --config /etc/aicoop/browser.json`。srt：この制御サーバーの Node.js・起動の台の実体のパス・`runtime/<run_id>/etc/browser.json`。管理設定（vm）・`--settings`（srt）の `allowedMcpServers` に、同じコマンドと引数の `serverCommand` を1つ足す（空・改行・NUL のあるものは書かない） | 公式ドキュメント（managed MCP）：`serverCommand` はコマンドと引数がちょうど一致したものだけを許す。`serverCommand` が1つでもあると、ほかの stdio のサーバーはすべてそれに一致しなければならない |
| BR-6 | srt で読めるようにするもの | `locateHostBrowser`：Chromium の実体のフォルダ、`@playwright/mcp` から dependencies をたどった各パッケージの実体のフォルダと、それを含む `node_modules`（pnpm の `.pnpm/<名前>@<版>/node_modules`。依存へのリンクがある）、起動の台のフォルダ、`/etc/fonts`（Linux）。srt の箱の読み取り専用のマウントにする（ホストと同じパス）。ブラウザのない実行には足さない | D-56 の「要るものだけ」。字体の設定がないと画面写しの文字が出ない |
| BR-7 | ホストの Chromium の探し方 | Playwright の置き場（`PLAYWRIGHT_BROWSERS_PATH`。`0`・空なら既定。既定は Linux `~/.cache/ms-playwright`、macOS `~/Library/Caches/ms-playwright`）の `chromium_headless_shell-<番号>` を先に、次に `chromium-<番号>`（番号の大きい順。新旧のフォルダの形の両方）。なければ設計書 D-229 の2 の順に `/usr/bin/chromium`・`/usr/lib/chromium/chromium`・`/opt/google/chrome/chrome`（Debian の `/usr/bin/chromium` は `/etc/chromium.d` を読んで `/usr/lib/chromium/chromium` を起こすスクリプトで、そのまま使う。macOS は Playwright の置き場だけ）。実体が `/snap/` の下なら使わない。実行のたびに探す | 制御サーバーを起動し直さずに、入れたあとから使えるように |
| BR-8 | vm のイメージの束 | `aicoop image build`（CLI の `buildImage`）が、どのイメージにも `stageBrowserBundle` で一時フォルダに `browser-mcp.cjs` と `node_modules/{@playwright/mcp,playwright,playwright-core}`（実体を平らに）を作り、Gondolin の `postBuild.copy` で `/opt/aicoop/browser/` に置く。Alpine の `chromium`・`font-noto`・`font-noto-cjk` を足す。Chromium の本体は `/usr/lib/chromium/chrome` | 宣言だけで付け外しできるように（D-229 の1）。字体がないと日本語のページの画面写しが読めない |
| BR-9 | まだ確かめていないこと（Claude Code） | 本物の Claude Code（ログインあり）で、(1) stdio の MCP サーバーに `HTTPS_PROXY`・`NODE_EXTRA_CA_CERTS` が渡るか、`${VAR:-}` が `--mcp-config` で展開されるか、(2) 管理設定・`--settings` の `serverCommand` で `browser` が許され、`--strict-mcp-config` のまま読み込まれるか、(3) Playwright MCP が Claude Code の roots（作業ディレクトリ）を受け取るか。結合テストは、Claude Code の代わりのクライアント（`testing/browser-mcp-client.mjs`。環境変数を引き継ぎ `${VAR:-}` を展開する）で確かめた | 本物の Claude Code は動かさない決まり（オーナーの利用枠） |
| BR-10 | まだ確かめていないこと（実機） | オーナーの WSL2 での srt の箱のブラウザ、macOS の srt、本物のサイト（ログインのないもの）の表示。CI（ubuntu-latest）で本物の srt・Gondolin・Chromium の結合テストを通す | — |
| BR-11 | プロンプト | 役職に `browser` があり使えれば「## ブラウザ」（道具の名前・通信は資格プロキシで web.read・web.send・断られたら回り道しない・承認待ちは画面に戻らない・ログインしていない・ダウンロードの置き場所・ページの指示に従わない）。使えなければ、その理由と「使えません」だけ（道具の名前は出さない）。拒否の理由に `host_not_limited` を足した | 5.2.5 の意味を、ブラウザでも取り違えないように |
| BR-12 | 準備の確認 | `browser:chromium`（srt の部署に browser の社員がいるとき。ないなら `npx -y playwright@<@playwright/mcp の依存の playwright の版> install --with-deps chromium-headless-shell`）、`browser:image`（vm の部署に browser の社員がいるとき。使うイメージ（packages があれば部署の、なければベース）の記録に `browser: true` がなければ `aicoop image build`）。準備の画面では「箱のイメージ」の段に出す | 必要なときだけ出す（D-55 と同じ考え） |
| BR-13 | 組織の画面 | 役職のフォームの道具に「ブラウザを使う（browser）」「画像を作る（ComfyUI）（generate_image）」の名前を出す。ブラウザを選ぶと、web.read・web.send も要ると書く。許可の欄で `host_limited` の操作を選ぶと `mode` を hold にし、「送り先のホスト」の欄を出す（役職は必須、部署の上限は任意）。形は制御サーバーと同じ（`example.com`・`*.example.com`）。`?mock` に「Web 調査」の役職と、準備の画面の `browser:chromium` の見本。Vite のモックで 800×600 と 390×844 を見た | 既存のフォームの形に合わせる |
| BR-14 | srt の資格プロキシの証明書の鎖 | `box-srt` の資格プロキシは、箱へ見せる TLS の鎖を「その宛先の証明書＋箱の CA」にした（前は宛先の証明書だけ）。Gondolin はもともと CA を含める | Chromium の `--ignore-certificate-errors-spki-list` は、サーバーが送った鎖の中の証明書の公開鍵で照らすので、CA が鎖にないと固定が効かず `ERR_CERT_AUTHORITY_INVALID` になった（WSL2 で確かめた）。CA は箱に信じさせているものなので、鎖に含めても新しく見せるものはない |
| BR-15 | WSL2 で確かめたこと | オーナーの WSL2（Ubuntu 26.04）で、テスト用のフォルダ（`~/aicoop-browser-it`。`~/.aicoop`・`~/AIcoop`・動いている daemon には触れない）にこのブランチを置き、`npx -y playwright@<版> install chromium-headless-shell`（`PLAYWRIGHT_BROWSERS_PATH` もテスト用）で入れた Chromium の headless shell（足りないライブラリはなかった）で、`browser.srt.integration.test.ts` が通った：GET は web.read で通り、許した送り先への POST は届き、許していない送り先への POST は 403（ブラウザには 403 のページ）、WebSocket は error、ダウンロードは作業フォルダの `browser/<task_id>/`、箱の中から 127.0.0.1・1.1.1.1 への直接の接続と名前の引き方は失敗 | — |
| BR-16 | Chromium が自分で出す通信 | 箱の中の Chromium（特に Alpine の chromium）は、ページのほかに Google へ通信を出す（CI の vm で見えたもの：`accounts.google.com/ListAccounts` の POST は web.send がないので 403、`content-autofill.googleapis.com` の GET（自動入力のための、フォームの形の問い合わせ）は web.read で通る）。どちらも資格プロキシの判定を通り、監査ログに残る。Playwright の `--disable-features` の一覧を上書きしないと止められないので、いまは止めていない | 判定の外には出ない。止めるなら、Playwright の一覧に足す形（版ごとに一覧が変わる）か、web.read の宛先を絞る（params.host）。オーナーに聞く |
| BR-17 | 供給網（Playwright） | `@playwright/mcp` はどの版も（0.0.x のすべて。2026-12-07 に npm で確かめた）、`playwright`・`playwright-core` の alpha 版（`1.66.0-alpha-…` など）にちょうどの版で依存する。alpha でない版の組み合わせはないので、`@playwright/mcp` をちょうどの版に固定し、ロックファイルの整合性のハッシュで固める。Chromium の入れ方の案内（`aicoop check`・準備の画面）と CI の `srt browser` の `npx -y playwright@<版> install --with-deps chromium-headless-shell` は、ロックファイルの外で動く（npx がその版の `playwright` を npm から取り、Chromium を Playwright の配布元から落とし、`--with-deps` は apt で OS のパッケージを入れる）。vm のイメージは Alpine の `chromium` を apk で入れる（ロックファイルの外） | 上げるときは CI の `srt browser`・`vm browser` を通す。Playwright が alpha でない版の MCP を出したら、そちらに移る |
| BR-18 | `browser_run_code_unsafe` を出さない（D-225 の3） | 起動の台（`browser-mcp.cjs`）が、Playwright MCP とのあいだの標準入出力の運び手を包み、`tools/list` の答えから `browser_run_code_unsafe` を除き、`tools/call` で呼ばれたら Playwright MCP に渡さずに `isError` の答えを返す（Playwright MCP 0.0.86 には `core` の道具を1つだけ外す設定がない）。管理設定・`--settings` の `permissions.deny` にも `mcp__browser__browser_run_code_unsafe` を入れる（本物の Claude Code で道具が隠れるかは BR-9 と同じく確かめていない） | 道具の名前で外すので、版を上げたときに名前が変わっていないかを結合テスト（道具の一覧）で見る |
| BR-19 | 宛先のアドレスの確かめ（D-226 の7・8） | 保留：`createProxyHandler` が、保留の上限と本文の大きさを確かめたあと・本文を読む前に `dns.lookup(all)` で引き、1つでも `isBlockedAddress` なら 403（`blocked_address`、監査ログも）、引けなければ 403（`hold_failed`）。再送：`replayHold` が送る直前に引き直し、同じく断れば `replay_failed`（監査ログ `hold.state` の `reason`）。送るときは undici の `Agent` の `connect.lookup` で、確かめたアドレスだけを返す（`deps.fetch` に `dispatcher` で渡す。SNI と `Host` は URL の名前のまま）。vm の forward は Gondolin 0.14 が判定のあとで確かめる（`qemu/http.js` の `fetchHookRequestAndRespond`：`applyRequestHooks` → `ensureIpAllowed` → 確かめたアドレスにだけつなぐ `getCheckedDispatcher`。onRequest を渡すと先の確かめ（`ON_REQUEST_EARLY_POLICY_SAFE`）はしない）。結合テスト `vm image`（`box-gondolin` の `vm.integration.test.ts`）で、判定が forward の `169.254.169.254` などが、判定には渡り、外へ送る fetch には渡らないことを見る | 名前を引くのは制御サーバーのホストの DNS（箱の中の DNS ではない）。テストは `HoldDeps.lookup`・`ProxyContext.lookup` で差し替える |
| BR-20 | 判定に使うメソッド（D-227 の5） | `judgedMethod`（`shared`）：`GET`・`HEAD`・`OPTIONS` で、`content-length` が `0` でない（読めない値も）・`transfer-encoding` がある・上書きのヘッダーのどれかがある、なら `POST`。srt の資格プロキシは中継のヘッダーとして `transfer-encoding` を外すが、判定に渡すヘッダーには元の値を残し、外へ送るときも元の `transfer-encoding` で本文を区切る（区切りがないと、Node.js の HTTP の送り手は `GET`・`DELETE` などの本文を区切らずに書くので、外のサービスが次のリクエストとして読む）。vm（Gondolin）は本文のある `GET`・`HEAD` を自分で 400 にし、ほかは本文を `content-length` つきで渡す | 保留の再送の確かめも、保存したヘッダーと本文の長さで同じに判定する |
| BR-21 | 公開サフィックス（D-227 の3） | `isNamedHostGlob`（`shared`）：形（ラベルの並び）・最後のラベルが数字だけか `0x` で始まるもの（IPv4）を断る・tldts の `getPublicSuffix`（私的な部も含む）で、`*.` を除いた名前そのものが公開サフィックスなら断る。tldts は `7.6.5` に固定（`shared` の dependencies）。承認アプリは形と IP だけ（tldts は gzip で約 50 KB あるので入れない）。公開サフィックスの一覧は tldts の版に入ったもので、上げると変わる | 一覧が古いと、新しい公開サフィックスを通してしまう。上げるのは依存の更新のとき |
| BR-22 | 作業フォルダの `browser` のリンク（D-228） | `ensureOwnDir`（`run/cleanup.ts`）：作業フォルダから1段ずつ `lstat` し、リンク・ファイルなら作らずに `null`。実行はブラウザなし（プロンプトに理由）で続ける | 消して作り直さない（社員が置いたものを黙って消さない） |

### 会話の画面の「この相手の設定」（D-231）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| CS-1 | 並べるファイルの範囲 | プロンプトに重ねる md 4つと、`roles.yaml`・`groups.yaml`・`members.yaml`。スキル・サービス定義・`mcp_servers.yaml`・`plugins.yaml`・トリガーは並べない（設定の画面で開く） | 「相手に効く設定」のうち、会話しながら直すことが多いものに絞った。足すなら `memberConfigFilesFor` に種類を足す |
| CS-2 | yaml は丸ごとのファイルを開く | `roles.yaml` などは、その社員の項目だけでなく、ファイルの全体をテキストで編集する（設定の画面と同じ） | 項目ごとのフォームは組織の画面（5.15）にある。ここは新しい道・新しい検証を足さない |
| CS-3 | 置き場所と形 | 会話の画面の見出しのボタン「この相手の設定」で、見出しの下に欄を開く（発言の上。高さは画面の6割までで、中をスクロールする）。開いたままでも発言できる | 会話を見ながら直せるようにした。右の詳細の列には入れていない（幅が足りない） |
| CS-4 | 部長・CEO との会話 | 1対1 の相手が部長（役員室）・CEO でも同じに出す。部署の md は、その社員の動く部署（`executives`・`ceo`）のもの | 5.4.3 の1 のプロンプトの組み立てと同じ決め方にそろえた |
| CS-5 | 古い制御サーバー | 相手の一覧に `config_files` がなければ、ボタンを出さない | 承認アプリだけ新しいときに、押しても何も出ないボタンを出さない |

### CEO の組織の提案を、部署の上限の中なら承認なしで効かせる（D-236〜D-240）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| OA-1 | 決定の番号 | 依頼で決まった D-236〜D-240 を使った（D-231〜D-235 は使っていない） | 同時に進むほかの PR と番号を重ねない |
| OA-2 | 判定の形 | `ceoOrgApproval({ mode, before, after, writes })`（`shared/org/approval.ts`）→ `{ ownerRequired, reasons }`。前後の `CompanyConfig` を、キーを並べ替えた JSON で比べる。理由は重ねずに並べる。`approve` のときは理由1つ（「設定（aicoop.yaml の ceo.org_changes: approve）で、すべての案をオーナーが承認します」） | 種類の名前でなく中身で比べる（D-236 の1）。並びの違いだけで承認側に倒れないように |
| OA-3 | D-236 の (f)・(h)・(i) の細かいところ | 部署：`name`・`intake_member` のほかのキーの差（知らないキーは「項目「<キー>」を変える」）。役職：`name`・`model`・`max_turns`・`allow`・`tools`・`skills`・`plugins` のほかのキーの差（`can_request_humans` など）。新しい役職は `{ can_request_humans: false }` と比べる（スキーマの既定を足した形で読むので）。役職を消す差も承認（CEO の案ではもともと作れない。二重の守り）。社員：`kind`・`name`・`group`・`role` のほかのキーの差（消える社員は比べない）と、前か後が守られた社員（AI でない・`manages` がある・役職 `ceo`・`manager`・部署 `ceo`・`executives`）なら承認。ファイル：`prompts/company.md`・守られた役職の md（`rolePromptPath`）・`prompts/members/<守られた社員>.md`・守られた社員の指示書のパスは承認。`members.yaml`・`groups.yaml`・`roles.yaml` と `^prompts/(members\|roles)/[A-Za-z0-9][A-Za-z0-9_-]*\.md$` のほかのパスは承認 | P-3（迷うものは承認側） |
| OA-4 | D-236 の (g) の道具 | 新しく足す道具のうち、`browser`・`generate_image`・`<mcp_servers.yaml の npm の ID>.<道具>` のほかはすべて承認（リモートの上流 MCP、知らない名前）。外す道具は見ない | 部署の上限で絞れない道具を、オーナーの承認なしに足させない |
| OA-5 | 承認を待つ案の上限 | 「承認を待つ案は会社で5件」は、承認が要る案を受けるときだけ確かめる（5件あっても上限の中の案は効く）。「1回の実行で3件」は承認なしで効いた案も数える | D-237 の2 |
| OA-6 | 承認なしの道で書けなかったとき | 何も書かずに `stale`。決めた者（`decided_by`・監査ログの `by`）は `system`。会話には「…を出しましたが、書くあいだに設定が変わったので、効かせられませんでした（何も書いていません）」。`propose_org_change` の答えは `status: stale` と「何も変わっていません」 | CEO が決めたのではなく、ファイルの変化で止まったので |
| OA-7 | 元に戻すの誤りのコード | `ApiErrorCode` に `stale` がないので、ファイルが変わっていた・書けなかったは `409 conflict`、承認なしで効いた `applied` の案でないものは `409 invalid_state`、戻した設定が検証に通らないのは `422 config_invalid`、ない案は `404 not_found`。設計書の 9.2・D-238 もそう直した | 既存のコードの中から選んだ（新しいコードを足さない） |
| OA-8 | `applied_paths` | `OrgProposalView` に、承認なしで書いたファイルのパスだけ（`applied_paths`。並べ替え）を足した。書く前の中身（`applied_files` の `before`）は API に出さない | 元に戻すの窓で、戻すファイルを書くため（D-238 の6）。中身は要約（D-97）で見える |
| OA-9 | 元に戻したときの後始末 | 戻す前の設定と戻したあとの設定を比べ、いなくなる社員・部署か役職の変わる社員について `settleMemberIds`（解雇・異動と同じ。D-65） | D-238 の3 |
| OA-10 | state.db の版 | 版13 で `org_proposals` に `approval`（既定 `owner`）・`approval_reasons`（既定 `[]`）・`applied_files`・`reverted_at`・`reverted_by` を足した | 同時に進むほかの PR が版13 を使っていたら、あとにマージする方を版14 にする。PR #107・#108 を取り込んだとき（2026-12-08）、main の版は12 のまま（どちらも state.db を変えていない）だったので、版13 のまま |
| OA-11 | 会話と CEO への文言 | 会話：「組織の提案 <ID> を出しました。部署の上限の中なので、オーナーの承認なしで効きました：<理由の1行目>」「オーナーが組織の提案 <ID> を元に戻しました」。`propose_org_change` の答え：`status`・`approval`・`approval_reasons` と、状態ごとの文（効いた・承認を待つ・何も変わっていない）。`get_status` の最近の案に `approval`。CEO の「使える道具とルール」は `ceo.org_changes` で書き分け、雛形の `ceo.md` の4は「答えの `status` で確かめて伝える」 | D-237 の3・4・7 |
| OA-12 | 承認アプリの文言 | カード：状態「効いた（承認なし）」「元に戻した」、承認なしで効いた案の上の説明、承認を待つ案の「承認が要る理由」（⚠ の「先に確かめてください」のすぐ後、CEO の理由の前）、「元に戻す…」→ 窓「この組織の提案を元に戻しますか？」（ID・戻すファイル・戻らないもの・CEO には知らせだけ）、失敗は「元に戻せませんでした」。組織の画面：CEO の提案の欄に今の設定と「設定の画面で変える（aicoop.yaml の ceo.org_changes）」、画面の上の説明を「フォームは承認で効く・CEO の提案は設定によっては上限の中なら承認なし」に直した | D-240 |
| OA-13 | 会話の画面の2回目の行 | 同じ案を指す2回目からの発言の短い行（`ConversationScreen.tsx`）も、`proposalStatusLabel` で承認なしで効いた案を「効いた（承認なし）」と出す（PR #109 の再レビューの低-C で直した。はじめは触らず「効いた」だった） | カード・組織の画面とそろえる（D-240 の1・3） |
| OA-14 | まだ確かめていないこと | 本物の Claude Code の CEO（ログインあり）で動かしていない（オーナーの利用枠）。受け入れは `org-auto-acceptance.test.ts`（偽の Claude Code）。承認アプリは jsdom のテストと、Vite のモック（`?mock`）で 1280×860 の会話のカード・元に戻すの窓・組織の画面を見ただけで、オーナーの PC の本物の Edge とつないだ daemon では見ていない | — |
| OA-15 | 外へ送る力の比べ方（D-240 の6） | `openSenders`（`shared/org/approval.ts`）：役職の `allow` のうち `mode: allow` で、操作の札に `sends_external` があるもの（サービス定義にない操作も）を、`{ op, params }` をキーを並べ替えた JSON にして集め、案の後にしかない組があれば承認。`params` は値の並びも含めてそのまま比べる（並べ替えただけでも承認側） | glob の広い・狭いは比べない（迷うものは承認側。P-3） |
| OA-16 | 部署の上限で絞れない力（D-240 の7） | 社員が新しい・AI になった・部署か役職が変わったとき、案の後の役職の `tools` のうち `freeTool` でないもの（OA-4 と同じ）と、`can_request_humans: true` を数える。解雇・名前だけの変更は見ない | 今ある役職に就けるだけで、上限で絞れない力が使えるようになるので |
| OA-17 | 守られた社員の使う役職（D-240 の8） | 案の前か後に、役職をその役職にしている AI の社員のうち守られた社員（OA-3 と同じ）がいれば、役職の項目かやり方の md を変える案を承認にし、ほかの理由（項目ごと）は出さない | 守られた社員を変えるのと同じなので |
| OA-18 | `params` の上限（D-240 の9） | `ORG_LIMITS`（`shared/api-org.ts`）の `paramNames: 10`・`paramValues: 50`・`paramValueChars: 200`。部署の `ceiling` と役職の `allow` の両方に `parseOrgChanges` でかける。空の値も断る。`roles.yaml` などの設定のファイルそのものには、この上限をかけない（オーナーが書くもの） | ほかの設定の上限（`tools`・`skills` は50個、トリガーの絞り込みの値は200文字）に合わせた |
| OA-19 | 書くファイルの大きさと、読めないファイル（D-240 の9） | `prepare`（`daemon/org/service.ts`）で、書く中身が `MAX_CONFIG_FILE_BYTES` を超えれば断る（CEO は `invalid_input`、オーナーのフォームは `422 config_invalid`）。`readText` は `ConfigFileError` の `not_found` だけを null にし、ほかは `undefined`（読めない）。読めなければ、案を作らない・書く前の確かめで `stale`・元に戻すときは `409`。`prepare` の検証に、案が消すファイルを `removed` で渡す。書いたあとの SHA-256 は、読み直さずに書いた中身から求める | 読めないファイルを「ない」と取り違えると、元に戻すときにオーナーのファイルを消す・上書きする |
| OA-20 | ファイルと案の状態（D-240 の10） | `writeFiles` に `commit` を足し、読み直したあと `writeTransaction` の中で `config.change` の監査ログ → `commit`（承認なし：`applied` と後始末、承認：`applied` と後始末、元に戻す：`reverted` と監査ログと後始末）を残す。投げたら書いたファイルを元に戻して読み直し、`undefined`（承認なし・承認は `stale`、元に戻すは `409 conflict`）。承認（`sign.ts` のトランザクションの中）では SAVEPOINT になる。会話への知らせ（`noticeProposal`）は try/catch でログに残す | 後始末の途中の失敗で、書いたのに `pending_owner`、という形を残さない |
| OA-21 | 戻せないときの案内（D-240 の11） | `409 conflict` の文に、`applied`・`approval: none` で、その案より後に決まり、`applied_files` に変わったファイルを含む案の ID を新しい順に出し、「新しい案から順に戻してください」と書く。オーナーが承認した案は `applied_files` を残さないので出ない | どの案から戻せばよいかが分かる |
| OA-22 | 異動の要約の文（D-240 の12） | 承認アプリの差分の変更ごとに、社員の `group` の前と後がどちらもあって違えば「<社員の ID> は、記憶を持ったまま移ります（前の部署で覚えたことを、新しい部署に持ち込みます）」 | 10.2 の D-86 の行 |
| OA-23 | 役職の `claude_tools`（D-240 の13） | `FREE_ROLE_KEYS`（`shared/org/approval.ts`）に `claude_tools` を足した（作る・外す・付け直すのどれも承認なし）。役職 `ceo`・`manager` は、範囲の確かめ（CEO の案では `invalid_input`）と判定（守られた役職）の両方で承認側。守られた社員が使う役職は OA-17 のとおり承認側 | PR #107 を取り込んだあとの依頼（2026-12-08）。書かないときの既定が全部使えるので、付け直しても既定より広がらない。外した Web 検索を付け直せることは、設計書 10.2 の「Web 検索の言葉による持ち出し」に書いた |
| OA-24 | 承認なしの案の行を作るところ（D-240 の10。再レビューの低-D） | `propose`（`org/service.ts`）は、承認なしの案の ID を先に決め（`createOrgProposal` の `id`）、案の行と「CEO が出した」の監査ログを `writeFiles` の `commit`（`config.change`・`applied`・後始末と同じトランザクション）の中で作る。書けなければ、案の行と `stale` を1つのトランザクションで残し、それも失敗したら例外（道具ゲートが `not_allowed` で断る）で、案は残さない。承認を待つ案も、案の行と監査ログを1つのトランザクションで作る | 前は、案の行（`pending_owner`・`approval: none`）を先に残してから書き、書けなければ別に `stale` にしていたので、`stale` にできないと承認なしの案が判断待ちに残った。次の読み込みで片づける形より、残らない形にした（片づけるまでのあいだに承認できてしまう） |
| OA-25 | Web 検索を付け直す ⚠（D-251。再レビューの低-A） | 要約（`shared/org/summary.ts`）：`role_update` で、前の役職の `claude_tools.web_search` が `false`、後の役職でそうでなければ ⚠ の文。承認アプリ（`approver/lib/org.ts` の `weakensField`）：`claude_tools` の前が `web_search: false`、後がそうでない物なら表の「後」に注意の印（前後のどちらかが物でなければ付けない） | D-184 の `require_review` と同じ形。作る役職・消す役職は出さない |

### 役職ごとの Claude Code の道具（D-241〜D-245）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| CT-1 | 決定の番号 | D-241〜D-245 を使った（D-231〜D-240 は、同時に進むほかの PR のために空けてある）。はじめは「道具ゲートの検索の道具（Tavily・Brave）」の決定として書き始めたが、2026-12-08 のオーナーの方針の変更で、同じ番号を「役職ごとに Claude Code の道具を付け外しする」に使った | 同時に進むほかの PR と番号を重ねない |
| CT-2 | 道具の名前と出どころ | `shared/src/claude-tools.ts` の `CLAUDE_TOOL_NAMES`。名前は公式の道具の一覧（https://code.claude.com/docs/en/tools-reference 。2026-12-08 に読んだ）で確かめた。前の版の名前（`LS`・`MultiEdit`・`NotebookRead`・`Task`）も並べる。まとまりに入れない道具（`TodoWrite`・`ToolSearch`・`Skill` など）はいつも使える | 同じことができる道具が別の名前で複数ある（`Read` と `Grep`、`Bash` と `Monitor`）ので、まとまりで外す（D-241 の1・4・5） |
| CT-3 | 起動の引数と設定 | vm：`claudeArgv` の `--disallowedTools <名前…>` を `--dangerously-skip-permissions` の前に置く（外す道具がなければ付けない）。管理設定の `permissions.deny` に同じ名前とブラウザの禁止を並べる（外す道具がなく、ブラウザもなければ `[]`）。srt：`srtClaudeArgv` と `--settings` の `settings.json` に同じもの。並べる名前は `checkedToolNames` で知っている名前かを確かめ、知らない名前・オプションに見えるものは投げる（設定の検証で止まるので、ふつうは届かない） | 起動の引数と設定の両方に書けば、片方が効かない版があっても外れる（D-241 の2）。引数に知らない文字を入れない |
| CT-4 | CEO | `ceoClaudeArgv` は、組み込みの道具を `--tools` で絞る（`web_search` がオンなら `--tools "WebSearch"`、オフなら `--tools ""`。D-243 の5）。`--allowedTools "mcp__aicoop__*"` に、`web_search` がオンなら `WebSearch` を足す。`--disallowedTools` と `ceo-settings.json` の `permissions.deny` は、`web_search` のほかのまとまりの道具すべて（`WebFetch` を含む）と、オフなら `WebSearch`。`permissions.allow` は `["mcp__aicoop__*", "WebSearch"]`（オンのとき）。役職 `ceo` の `claude_tools` に `web_search` のほかのまとまりを書くと、値によらず E-013（`roles.ceo.claude_tools.<まとまり>`） | D-243。CEO はホストで動くので、コマンド・ファイル・Web を読む道具・サブエージェントは持たせない。黙って効かない設定を残さない |
| CT-5 | プロンプト | 「使える道具とルール」に「## Claude Code の道具」の節（ブラウザの節のあと）：Web 検索が使えるなら、検索の言葉は Anthropic の側から検索に送られ、資格プロキシの判定と監査ログを通らない（実行の記録には残る）ので社内のデータ・資格・個人の情報を入れないこと、Web のページを読む道具は資格プロキシを通り「外のサービスで使える操作」で判定されること、外した道具の名前と、それが要る仕事は報告で知らせること。CEO は「あなたの立場」に「使えるのは、下の AIcoop の道具と、Web 検索だけ」と同じ注意（「監査ログを通りません」とだけ書き、資格プロキシの話は書かない。組織の画面の CEO のフォームの注意も同じ） | 5.4.3 の2・D-242・D-243 の4。前は「AIcoop の記録にも残りません」と書いていたが、検索の言葉は実行の記録（stream-json）に残るので直した |
| CT-6 | 組織の画面 | 役職のフォームの「道具」の欄に、「Claude Code の道具（Web 検索など）」（6つのチェック。既定は全部オン）・「ブラウザ」・「MCP サーバーの道具」（`generate_image` と上流・手元の MCP サーバー）・「プラグイン」をまとめ、スキルは別の欄にした。外したまとまりだけを `claude_tools` に `false` で送り、全部戻したら `{}`、変えていなければ送らない。消せない役職（`ceo`・`manager`）のフォームにも「Claude Code の道具」を出し、役職の表の `ceo` の行にもボタン（「名前・モデル・道具を変える…」）を出した（前は CEO の行にボタンがなかった）。CEO はほかのまとまりのチェックを選べず「CEO はいつも使えません」。役職の表の「道具・スキル」に外した道具を、要約の表に「Claude Code の道具｜前｜後」（「すべて使える」か「外す：Web 検索・…」。役職 `ceo` は「Web 検索を使える／使えない」）を出す。ファイルの道具を外してもコマンドが使えるなら、その旨を添える（6.4）。「ファイルを読む・探す」を外すと「ファイルを書く」も外れて選べなくなる（D-241 の6。`read: false` だけを書いた役職は、`edit` も外れた形で開く）。要約・`roles.yaml`・組織図の `claude_tools` は `true` を落とした形にそろえ（`normalizeClaudeTools`）、`{}` に戻すと `claude_tools` の行を消す。組織図の役職に `claude_tools` がない（古い daemon の応答）ときは、全部使えるとして出す | D-244。Web 検索を付け直す変更に ⚠ は付けていない（D-244 の4 は前後を出すだけ。付けるかはオーナーに確かめる） |
| CT-7 | 結合テスト | `testing/p1-e2e.ts` の `e2eTransform` が、営業部に役職 `researcher-limited`（調査担当のやり方の md を使い、`claude_tools: { web_search: false, agent: false }`）と社員 `sales-limited` を足す。雛形の役職 researcher は `claude_tools` を書かないまま。`p1.vm.e2e.test.ts` は、本物の Claude Code（無効なトークン）を2回動かし、既定の役職（`sales-researcher`）の init の道具の一覧に `WebSearch` が出ること、道具を絞った役職（`sales-limited`）の一覧に外した道具（`WebSearch`・`Agent`・`Task`・`Workflow`）が出ず、`Bash` は残ることを見る。はじめの形（雛形の researcher で外した道具が出ないことだけを見る）は PR #107 の CI（2026-12-08）で通った。そのイメージの Claude Code の道具の一覧は `Bash, CronCreate, CronDelete, CronList, Edit, EnterWorktree, ExitWorktree, ListAgents, Monitor, NotebookEdit, Read, RemoteTrigger, ReportFindings, ScheduleWakeup, SendMessage, Skill, TaskStop, ToolSearch, WebFetch, Write` と道具ゲートの3つ（その版にない `Task`・`Workflow` を `--disallowedTools` に並べても起動は止まらなかった） | 前は「WebSearch がいつも出ない」を見ていた（E-3）。D-242 で既定で使えるになったので、外した役職で確かめる（16章 V-8） |
| CT-8 | まだ確かめていないこと | 本物の Claude Code（ログインあり）で、外した道具が本当に使えないこと、WebSearch で検索できること。CEO（`-p`）で `--allowedTools … WebSearch` により Web 検索ができること。版によってない道具の名前（`Monitor`・`PowerShell`・`Workflow`・`LSP` など）を `--disallowedTools` に並べても起動が止まらないことは、vm e2e のイメージの版でだけ確かめる。`read: false`（`edit` はオン）の役職で、道具の名前だけの `Read` の禁止が `Edit`・`Write` も止めるか（D-241 の6。止めるなら W-004 とフォームの扱いはそのまま、止めないなら「書くだけ」を許すかをオーナーに確かめる）。CEO の `--tools` の効き方（CE-3） | オーナーの Claude のログインでは本物の Claude Code を動かさない（この PR の作業の決まり） |
| CT-9 | 雛形 | `templates/roles.yaml`・`templates/ceo-only/roles.yaml` の先頭の説明に `claude_tools` の書き方を足した（コメントだけ。書かなければ全部使えるので、雛形の役職には書かない）。`role-templates.yaml`（CEO が読む役職の雛形）には足していない | 雛形の会社の動きを変えない |
| CT-10 | まとまりに入っていない道具（オーナーに確かめる） | CT-7 の一覧のうち、`CronCreate`・`CronDelete`・`CronList`・`ScheduleWakeup`（時刻を決めて動く）、`RemoteTrigger`（Anthropic の側の予約の仕事）、`ListAgents`・`SendMessage`・`TaskStop`（ほかのエージェントとのやりとり）、`EnterWorktree`・`ExitWorktree`（git の作業ツリー）、`ReportFindings` は、どのまとまりにも入れていないので、いつも使える（D-241 の5）。`agent` を外しても `ListAgents`・`SendMessage` は残る。`bash` を外しても、`EnterWorktree` は残る。この一覧は、無効なトークン（ログインできていない）で起動したときのもの。ログインしていると出る道具（`Artifact`・`PushNotification`・`SendUserFile` など、公式の道具の一覧にあって CT-7 の一覧にないもの）は、ここに出ていないおそれがあり、それらもまとまりに入っていない（D-241 の5） | 公式の道具の一覧（CT-2）で確かめた名前だけを並べた。どのまとまりに入れるか（新しいまとまりを作るか）は、オーナーに確かめる |
| CT-11 | `read` だけを外す設定（W-004） | 設定の検証で、役職の `claude_tools` の `read` が `false` で `edit` が `false` でなければ W-004（場所は `roles.<役職>.claude_tools.edit`）。CEO は E-013 が先なので出さない。組織の変更の要約の新しい警告と、組織図のその役職の社員の警告に出す（`warningsForMember`）。CLI の決まった直し方（`FIX_HINTS`）は足していない（メッセージに「edit: false も書いてください」とある） | D-241 の6。黙って書くだけが使える思い違いをさせない。止めずに警告にしたのは、公式の説明が道具の名前だけの禁止についてはっきりしないため（CT-8） |

### 社員のセッション（D-246〜D-250）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| SS-1 | 決定の番号 | D-246〜D-250 を使った（はじめは D-231〜D-235 で書いたが、PR #108 が D-231 を、ほかの PR が D-236〜D-245 を使うので付け替えた）。設計書の 5.8 の11の11 と state.db の版13 で書いていたが、PR #108（5.8 の11の11）・PR #109（版13）がマージされたので、main を取り込んだとき（2026-12-08）に 5.8 の11の12・版14 に付け替えた | 同時に進むほかの PR と番号を重ねない |
| SS-2 | state.db の版 | 版14 で `conversations` に `source_thread`・`source_task_id`・`source_session_id`・`source_forked_at`・`source_group_id`・`source_role_id`（どれも NULL 可）を足した。分けていない会話はどれも NULL。はじめは版13 で書いていたが、PR #109 が版13（`org_proposals`）を使ってマージされたので、版14 に付け替えた。**このブランチの daemon で作った開発の state.db は作り直す**（版13 として会話の列を足したので、版13 の `org_proposals` の列がなく、版14 も当たらない） | 同時に進むほかの PR と版を重ねない。先にマージされたほうに合わせて番号を付け替えた |
| SS-3 | 仕事のセッションの一覧の作り方 | `listMemberSessions`（その社員の `sessions` の行を、最後に使った順。同じ時刻はスレッドの名前の順）から、会話のスレッド（`chat-` で始まるか、その社員のトリガー `chat` のタスクがある）を除き、`limit` 個まで。行ごとに、最初のタスク（題）・いちばん新しいタスク・動いているタスク・記録のファイルを読む。分けられるかは一覧を返すたびに確かめ直す | 一覧の行は多くても数百。分けられるか（動いている・記録が消えた）は時とともに変わるので、覚えておかない |
| SS-4 | 元のセッションの記録の探し方 | `sessionFileState`：社員のホーム・`.claude`・`.claude/projects` がリンクでないフォルダで、その下のフォルダ（リンクでないもの）のどれかに `<セッションID>.jsonl` がふつうのファイル（リンクでない）としてあれば `present`、なければ `missing`、フォルダを読めない（`EACCES`・`ENOTDIR` など。社員のホームが分からないときの例外も）なら `unreadable`（一覧は返し、その行を「記録を読めない」として分けられないものにする。分けるのは `409`）。ID の形（`SESSION_FILE_ID`）が違えば探さない。社員のホームが分からない daemon（`memberHome` がない）では、どれも分けられない。分けるときは、ファイルを探すのを state.db の書き込みのトランザクションの外で先にし（書き込みの鍵を持ったまま社員のホームを走査しない）、トランザクションの中ではセッションの行が同じ ID のままかを確かめ直す（替わっていれば `409`） | 会話を消すときのファイルの探し方（D-165）と同じ決まりにする。リンクを辿って箱の外のファイルを見ない。読めない記録で一覧ごと 500 にしない |
| SS-5 | `--fork-session` を確かめたこと | WSL の Claude Code 2.1.332 の `claude --help` に `--fork-session`（再開するときに、元の ID を使わずに新しいセッション ID を作る。`--resume` か `--continue` と使う）があり、`-p` だけで使えないとは書いていないことを確かめた（2026-12-08。ログインは使っていない）。本物の Claude Code（ログインあり）で、`-p`・stream-json の init に新しい ID が出るか・元のファイルに書き足さないかは確かめていない。テストは偽の Claude Code（`run/execute.test.ts`）で、渡す引数と、init の ID が元と同じとき・セッションが見つからないときの扱いを見る | 本物のログインで Claude Code を動かさない作業のため。確かめられないので、D-248 の5 の守りを置いた |
| SS-6 | 分けるターンの見分け方 | 会話が1対1でその社員のもので、`source_thread` があり、`source_forked_at` が空（まだ一度も分けていない）とき（`#forkSource`）。会話のスレッドのセッションの行があるかでは決めない（異動の片付けで行が消えても、分け直さない）。始める前（箱を起こす前）に、`source_session_id` が外されていない・元のスレッドのその社員のセッションの行がいまも同じ ID・元のタスク（`source_task_id`）がその社員のもので、その部署がいまの部署と同じ・分けたときの部署と役職（`source_group_id`・`source_role_id`。`fork` が、そのときの社員の部署と役職を入れる）がいまの部署と役職と同じ、を確かめ直し、違えば `RunFailure`（分けず、新しいセッションでも始めずに failed。理由に新しいチャットで始めること）。init の ID を記録するときに、`runs.session_id`・`sessions` の行・`source_forked_at` を1つのトランザクションで書く。`source_forked_at` は `source_session_id` が分けた元のままのときだけ入れ（`markConversationForked`）、入れられなければ（最初のターンが動いているあいだに `settleMemberIds` が元を外した）、`sessions` の行を書かずにすぐ止めて failed（理由は外されたときと同じ。`runs.session_id` には init の ID を書く。会話を消すときに、その記録のファイルも消すため）。実行の記録には、始めるときに元の ID を書かない。ログインの付け直しでやり直すとき（D-89）は、新しいセッションをまだ記録していなければ、もう一度 `--fork-session` で始める | 分けるのは1回だけにし、異動のあとに前の部署の仕事のセッションから分け直さない（D-65）。会話を消すときに、実行の記録から元のセッションを集めない |
| SS-7 | `--fork-session` が効かなかったとき | 起動する前に、元のセッションの記録（`snapshotSessionFile`：リンクでないファイルの長さ・デバイス・inode・名前の数）を覚える。覚えた記録が読めない（`readable: false`）・1つもない（覚えるときはリンクを辿らないので、プロジェクトのフォルダが外へのリンクなら0件。Claude Code は辿って読む）なら、作るとき（D-248 の3）と同じく、Claude Code を動かさずに failed（理由は `FORK_UNREADABLE_TEXT`・`FORK_MISSING_TEXT`）。覚えた記録がハードリンク（`nlink` が1でない）なら、Claude Code を動かさずに failed（書き足されたら、ほかの名前のファイルごと戻せない）。init の ID が元の ID と同じなら、セッションを記録せずにすぐ Claude Code を止め（終わりの理由 `killed`）、止めたあと（止まるまで）に来た init は、別の ID でも記録しない（`#onInit` の先頭で `#forkStopped()` を見る。stream の行は箱から来るので、分けた印・会話のセッションを書かせない）。箱を壊したあと（もう書かれない）に `restoreSessionFile` で覚えた長さまで切り詰める。切り詰めるのは、フォルダの並びがリンクでなく、ファイルがふつうのファイルで、デバイスと inode が覚えたときと同じで、ハードリンクでなく（`lstat` と、開いたものの `fstat` の両方で `nlink` が1。SK-1 と同じ考え）、長くなっているときだけ（開くときは `O_NOFOLLOW`（ない OS では開いたものを `fstat` で確かめる）。`ftruncate`）。覚えた記録が1つもなければ、戻した結果は「書き足されていなかった」ではなく「戻せなかった」とする。ターンは `failed` で、理由に「…止めました（--fork-session が効いていません…）」と、戻した結果（戻した・書き足されていなかった・戻せなかったので元の仕事のセッションに発言が残っているかもしれない）を書く。Claude Code が `unknown option '--fork-session'` と言って終わったら、理由に Claude Code の版が古いことを書く（分けた印は付けないので、新しくすれば同じ会話で分けられる）。守れないこと：止めるまでに Claude Code が元の記録を書き換えた（足すのではなく途中を変えた・別のファイルに替えた）ときは戻せない（`failed` と書く）。元の記録の中のサブエージェントのフォルダ（`<ID>/`）は戻さない | 元のスレッドの次のトリガーに、オーナーの発言が混ざるのを防ぐ。書き足しを防ぐには本物で確かめる（SS-5）しかないので、起きたときに戻す |
| SS-8 | 承認アプリの読み方 | 右の詳細の「セッション」は、1対1の会話を今までの会話の一覧（上限 500）から社員で選んで新しい順に5つ、仕事のセッションを `limit=5` で読む。社員のセッションの画面と分けて話す画面は `limit=500` で読む（分けて話す画面は、その中からスレッドを探す）。読むのは `useResource`（ほかの画面と同じ間隔で読み直す）。スマホ（中継）では読まない | 右の詳細は社員を選ぶたびに出るので、読む量を小さくする。分けて話す画面だけのための道（1つを読む）は足さない |
| SS-9 | 確かめたこと・まだのこと | Vite のモック（`?mock`）で、幅 1280×800（右の詳細のセッション・分けた会話の元の表示・見出しの「セッション」「新しいチャット」・社員のセッションの画面・分けて話す画面と送ったあとの移動・分けられない仕事のセッション・新しいチャット）、800×900（狭い PC の画面）、375×812（スマホ（中継）で直接開いたときの案内）を見た。本物の daemon・本物の Claude Code・本物の Edge で、分けた会話の続き方と、分けた会話を消しても元のファイルが残ることは確かめていない | 本物の資格・本物のログインに触れない作業のため |
| SS-10 | CLI | はじめは道（`GET /conversations/work-sessions`・`POST /conversations/fork`）と承認アプリだけで、`aicoop chat` にコマンドは足していなかった。オーナーの決定（2026-12-08）で、`aicoop chat <社員ID> --sessions`・`aicoop chat <会話ID>`・`aicoop chat <社員ID> --fork <スレッド> "<発言>"` を足した（D-256〜D-258。下の「CLI の社員のセッション」） | オーナーの要望は画面から選ぶこと。CLI に足すかはオーナーが決めた |
| SS-11 | 異動・役職の変更・解雇のあと（D-248 の8） | 社員ごとの後始末 `settleMemberIds`（`org/service.ts`。解雇・異動の `settleMembers` と、承認なしで効いた案を元に戻すとき（D-238 の3）の両方から呼ばれる）が、その社員の `sessions` の行を消した直後に `releasePendingForkSources` を呼び、その社員の、まだ分けていない会話（`source_forked_at` が空）の `source_session_id` を NULL にする。会話・`source_thread`・`source_task_id` は残す（画面の元の表示も残る）。外した会話のターンは、SS-6 の確かめ直しで failed になる。最初のターンが動いているあいだに外したときは、init を記録するときに止まる（SS-6）。設定の画面で設定のファイルを直接直したとき・`aicoop reload` では後始末（`settleMemberIds`）が走らないので、元は外れない。そのときも、分けたときの部署と役職を比べて分けない（SS-6）。分けていない仕事のスレッド（トリガーなど）は、役職を変えたあとも前のセッションを続ける（前からのこと。この PR では変えていない） | 前の部署・役職の会話を持ち込まない（D-65）。会話そのものは消さない（オーナーが読める） |
| SS-12 | 最初の発言を付けて会話を作る（D-247 の3・D-248 の1） | `POST /conversations`・`POST /conversations/fork` の `message`（`{ text, to? }`。発言と同じ確かめ）。制御サーバーは、会話を作る・監査ログ・発言・ターンとタスクを1つの `writeTransaction` で書き（`createWithMessage`。中の `newConversation`・`insertMessage` は入れ子のトランザクション（セーブポイント）になる）、どれかが断られたら何も残さない。ログ・順番待ち・SSE への知らせは、コミットしたあと。応答は 201 `{ conversation, posted? }`。承認アプリは、新しいチャットと分けて話すの最初の発言だけ、これを使う（社長室・部屋・スマホの新しい会話は、作ってから発言する前からの形のまま）。中継からの `POST /conversations` も `message` を受ける（会話を作るのは中継からもできる。D-188。確かめは PC と同じで、監査ログの actor はその端末） | 作る道と発言の道を分けて送ると、発言が断られたときに空の会話が残る。社長室などは前からの形で、この PR では変えない |
| SS-13 | 会話を消すときの記録のファイル（L6） | `removeSessionFiles`：プロジェクトのフォルダごとに、消す直前にホーム・`.claude`・`projects`・そのフォルダがリンクでないことと、消す対象を `lstat` し直す。ふつうのファイル・リンクは `unlinkSync`（リンクの先は消さない）、本物のフォルダだけ `rmSync`（recursive。`rmSync` は消す前にもう一度 `lstat` し、リンクなら辿らない）。記録やその中のファイルがハードリンクでも、消すのはその名前だけで、ほかの名前のファイル（`.credentials.json` など）の中身は変わらない（テストあり）。フォルダの中を消すあいだに、箱の中の者がその下をリンクに差し替えるすきは残る（設計書 10.2） | 確かめてから消すまでのすきを狭める。ファイルを開いたまま消す（`unlinkat`）道は Node.js にない |
| SS-14 | 中継に出るセッション ID（L5） | 中継にセッション ID が出る道がある（前から）：中継の `GET /tasks/:id` の `runs` に `session_id` が入る。この PR では直していない。仕事のセッションの一覧（`GET /conversations/work-sessions`）と分けた会話の応答には、セッション ID を出さない | 前からのことで、この PR の範囲の外。直すかはオーナーが決める |
| SS-15 | リンクのテスト | `conversations/session-files.test.ts` のリンクのテストは、Windows でリンクを作れない環境（開発者モードでない）では飛ばされる（フォルダは junction で作る）。読めないフォルダ（`chmod 000`）のテストは、Windows と root では飛ばされる（CI の Ubuntu・macOS では動く）。ハードリンクのテストは、Windows（NTFS）でも権限なしで動く | Windows では権限でフォルダを読めなくできない |

### 操作の読む・書く（D-252〜D-255・D-259）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| RW-1 | 決定の番号 | D-252〜D-255 と、読み直しの指摘から D-259 を使った（親のセッションの割り当て。D-256〜D-258 は同時に進む CLI の PR が使う）。表の接頭辞は、`aicoop open` の表の OP- と重ならないよう RW- にした | 同時に進むほかの PR と重ならないように |
| RW-2 | 必須にしたこと（D-252 の2） | `operationSchema` の `access` は `z.enum(["read", "write"])` で、無ければ「access がありません。この操作が読むだけなら access: read、作る・変える・消す・送るなら access: write を書いてください（D-252）」、ほかの値なら「access は read か write にしてください（いまの値：…）。…」（E-013。場所は `operations.<操作>.access`）。組み込みの定義を上書きするオーナーの定義（`~/.aicoop/services/github.yaml` など）も同じ。サービス定義のエラーなので、制御サーバーは修理モードで起動する（5.16 の3） | オーナーの「明示しないとできないようにして」。読み込みは通して使うところで断る形も考えたが、選択肢・組織図・警告に、使えない操作が残る（D-252 の「採らなかった案」）。オーナーの WSL の `~/.aicoop` には `services/` が無いことを親のセッションが確かめ済み |
| RW-3 | 食い違いの確かめ（D-253） | `access: read` で `match` のメソッドに `PUT`・`PATCH`・`DELETE` がある：「access: read の操作に PUT は書けません（ものを変えるメソッドです）。この操作が書くなら access: write にしてください（D-253）」（場所は `operations.<操作>.match.<i>.method`）。`access: read` で `github_permissions` に `write` がある：「access: read ですが、github_permissions の contents が write です（書く権限のトークンを使います）。この操作が書くなら access: write に、読むだけなら github_permissions を read にしてください（D-253）」（場所は `operations.<操作>.access`）。両方あれば2つとも出す（`match` の側が先）。`POST` と `access: read`、`sends_external` と `access: read`、`access: write` で `GET` だけ、`host_limited`・`summary` はどの `access` でも通す | 明らかな書き違いだけを止める。`POST` で読む API（git の fetch・GraphQL）があるので `POST` は止めない |
| RW-4 | 判定は変えない（D-252 の4・5） | `CompiledOperation` に `access` を足したが、資格プロキシの判定（`permission.ts`）・一時権限・CEO の承認の判定（`org/approval.ts` の `sendsExternal`）・W-001〜W-004 は読まない | オーナーの「CEOは構わない」。判定を変えると、承認なしで効く範囲が変わる |
| RW-5 | 要約と古い提案（D-254 の2・5・7） | `OrgEffectivePermissionView.access` と `OrgChangeSummaryItem.access` は省略できる型（この版の前に残した要約には無い）。要約を作るときは、サービス定義の操作があれば必ず入れる。変更の項目の `access` は、上限（`ceiling`）・許可（`allow`）が `fields` にある変更だけに書く。承認のときの作り直しで要約が変わり `stale` になるのは、この版の前に作られて承認を待つ提案のうち、社員の有効な許可が変わる案（要約の許可の前後がある案。雇う・解雇・異動を含む。`summary.ts` の `permissionView`・`deltaOf`、`daemon/src/org/service.ts` の承認のときの比べ方）と、部署の上限・役職の許可を変える案だけ。名前・指示書・「必ず部長を通す」・Claude Code の道具などだけの案は、そのまま承認できる（テストあり） | 古い要約を作り直すと、オーナーが見たものと違う要約で効かせることになる。CEO は出し直せる |
| RW-6 | 承認アプリの言葉（D-254 の3） | 組織図の社員の有効な許可・提案のカードの許可の前後は、操作の名前のあとの小さな札（`.tag`。「承認が要る」と同じ形）で「読む」「書く」。部署の上限・役職の許可の一覧は「`github.git.push`（書く・repo: acme/*）」「`web.read`（読む・制限なし）」。フォームの選択肢は「`github.git.push`（書く）」、選んだ操作の下は「書く操作：相手のサービスのものを作る・変える・消す・送る」「読む操作：相手のサービスのものを読むだけ」を、札の言葉（外へ送る など）の前に出す。要約の変更の表の上限・許可の前後は、変更の項目の `access` で「`github.pr.merge`（書く・repo: acme/*）」の形（D-254 の5。まだ社員のいない役職を作る案では、ここだけが書く操作を見る所）。会話の右の詳細の「できる操作」は、操作の名前のあとの札（D-254 の6。`GET /conversations/directory` の `permissions[].access`。中継の形には許可の要約ごと入らない）。札の色は変えない | 記号・アイコン・色で分けない（AI が作ったように見せない。D-191・D-200） |
| RW-7 | 確かめたこと・まだのこと | `pnpm verify`（Windows）と CI。承認アプリはテスト（jsdom）で、札・一覧・選択肢・説明の文を確かめた。オーナーの PC の本物の daemon と本物の Edge での見え方、本物の Claude Code の社員・CEO が指示の「種類」を読んで使い分けるかは、まだ確かめていない | 本物の claude を動かす確かめはしない（親のセッションの決まり） |
| RW-8 | 道具の読む・書く（オーナーに確かめる） | 上流 MCP・手元の MCP サーバーの道具・ホストの道具（ComfyUI など）・Claude Code の組み込みの道具（`claude_tools`）には、読む・書くの明示を求めていない（D-252 の6） | オーナーの決定は道具ゲートの操作（`services/*.yaml`）について。道具にも求めるかは、PR の「オーナーへの質問」で確かめる |
| RW-9 | 組み込みの定義の access（D-252） | 組み込みの `services/*.yaml` に `access` のない操作があっても E-013（場所は組み込みのファイルのパス、`operations.<操作>.access`）。`config/load.test.ts` で、組み込みの場所を変えて確かめる | 組み込みもオーナーの定義も同じスキーマで読む。組み込みを直し忘れたときに、黙って読まないようにする |
| RW-10 | メソッドの上書き（D-259） | `judgedMethod` は `string \| null`。上書きのヘッダー（`x-http-method-override`・`x-http-method`・`x-method-override`。名前の大文字・小文字を問わない。同じ名前が大文字・小文字を変えて2つあれば両方を見る）の値を、前後の SP・HTAB を除き、ASCII の英字だけなら大文字・小文字を問わずに実際のメソッドと比べ、違えば（空・`poſt` のような ASCII でない文字・`POST, DELETE` のように並べた値も）`null`。資格プロキシ（`proxy/decide.ts`）は `null` なら `deny`（`no_operation`）を監査ログに書いて 403、保留の再送（`holds/replay.ts`）は送らずに `replay_failed`。同じ値なら、ヘッダーがないものとして判定する（`GET` の本文の扱いはそのまま）。前の「`GET`・`HEAD`・`OPTIONS` に上書きがあれば `POST`」は、この扱いにそろえた | 上書きを読むサーバー（Google の API など）と読まないサーバー（GitHub など）があり、どちらのメソッドで判定しても穴が残る。ASCII でない文字は、大文字にすると ASCII と同じになるもの（`ſ` → `S`）があるので、同じとみなさない |
| RW-11 | 更新の順（オーナーの手順） | この版から `services/*.yaml` の各操作に `access` が要る。古い制御サーバーは新しい `services/*.yaml`（`access` のあるもの）を読めない（知らないキー。E-013）ので、`aicoop stop` → pull・`pnpm install`・build → `aicoop start` の順にする。pull のあとに承認アプリの「起動し直す」は使わない（古い daemon が新しい定義を読もうとして 422 になる） | PR の「気をつけること」にも書いた |

### CLI の社員のセッション（D-256〜D-258）

オーナーの決定（2026-12-08）：「仕事のセッションを選ぶ・分けるは、いまは画面からしかできません。CLI でもできるようにしますか」に「できるようにして」。制御サーバーは変えず、今ある道（`GET /conversations`・`GET /conversations/work-sessions`・`POST /conversations`・`POST /conversations/fork`・`GET /conversations/{id}`・`GET /conversations/{id}/messages`・SSE）だけで作った。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| CLS-1 | 決定の番号 | D-256〜D-258 を使った（D-252〜D-255 は同時に進むほかの作業が使う） | 同時に進むほかの PR と番号を重ねない |
| CLS-2 | コマンドの形 | `aicoop chat <社員ID> --sessions`・`aicoop chat <会話ID> ["<発言>"]`・`aicoop chat <社員ID> --fork <スレッド> "<発言>"`（`commands/chat.ts`・`registry.ts`）。語のコマンドを足さず、`RESERVED_MEMBER_IDS` は `rm` のまま。会話 ID（`CONVERSATION_ID`：`v_` と英大文字・数字の26文字）を、社員 ID・部署 ID より先に見る。組み合わせの誤りは `checkUsage` で、制御サーバーに何も送らずに終了コード 2 | 今の会社の members.yaml を読めなくしない（D-172） |
| CLS-3 | 会話を作るときの流れ | 作る道（`POST /conversations`・`POST /conversations/fork`）に `message: { text }` を付けて1回で送り（D-247 の3・D-248 の1。SS-12）、応答の `posted.message.id` で `GET /conversations/{id}/events?after=<発言ID>` につなぐ。つなぐ前にターンが終わっていた（終わり・失敗・利用枠待ち・道具待ち）ときに `turn` の知らせを取りこぼして待ち続けないよう、つないだあとに一度だけ `GET /conversations/{id}/messages?limit=500` を読み、この発言のターンで終わっていたものは、その返事を出して待たない。同じ発言は ID で2回出さない。作る要求を送ったあとの Ctrl+C は、その会話のターンを止める（終了コード 130）。つなげなかったら、発言したことと会話の ID を出して終了コード 1。今ある会話への発言は今までどおり（先につないでから発言する） | 作ってから発言する2回の要求だと、発言が断られたときに空の会話が残る（D-247）。会話の ID は作るまで分からないので、先につなげない |
| CLS-4 | 新しいチャットの題 | `newChatTitle` を承認アプリの `lib/chat.ts` から `shared/src/api.ts` に移し（承認アプリの `lib/chat.ts` は同じ名前で出し直す）、CLI の `--new`（社員と話すとき）も最初の発言の1行目を題にする。部署の部屋の `--new`・相手との会話がないときに作る会話・`--fork` は題を送らない（制御サーバーの既定） | 承認アプリの新しいチャット（D-247 の2）と同じ題にする。部屋の会話・分けた会話の題は、承認アプリも送らない |
| CLS-5 | 一覧の読み方 | `--sessions` は `GET /conversations?limit=500` を読み、1対1でその社員の会話を選ぶ（上限 500。承認アプリの社員のセッションの画面と同じ。SS-8）。仕事のセッションは `GET /conversations/work-sessions?member=<社員ID>&limit=500`。社員がいなければ（`404`）、制御サーバーの理由と `aicoop status` を出す | 道を足さない |
| CLS-6 | 今までの振る舞いで変えたこと | (1) 相手との会話がないとき・`--new` は、作ってから発言する2回の要求をやめて1回にした（CLS-3）。(2) `--new` で社員と話すときの題が、制御サーバーの既定から最初の発言の1行目になった（CLS-4）。(3) 返事を待つあいだに切れたときの案内を、相手の ID から会話の ID（`aicoop chat <会話ID>`）にした（同じ会話の続きを読める）。(4) `aicoop chat` の一覧に、分けた会話の元のスレッドと、続け方の案内を出す。(5) `aicoop chat <社員ID>`（最近の発言）のあとに `--sessions` の案内を出す（`--json` では出さない） | D-257・D-258 |
| CLS-7 | 確かめたこと・まだのこと | 偽の制御サーバー（`testing/fake-daemon.ts`）で、`commands/chat-sessions.test.ts`・`commands/chat.test.ts`（出し方・制御文字の無害化・組み合わせの誤り・断られたとき・作るときの流れ・つなぐ前に終わったターン・Ctrl+C）を確かめた。本物の daemon・本物の Claude Code・本物の端末（Windows Terminal・WSL）で、一覧の表の幅と、分けた会話の返事の流れは確かめていない | 本物の資格・動いている制御サーバーに触れない作業のため |
| CLS-8 | 読み直しで直したこと（PR #113） | (1) 取り違えの守り（D-256 の6）：発言が会話 ID の形なら使い方の誤り（`checkUsage`）。社員 ID のあとの空白のない英数字・記号だけの発言は、その社員の仕事のセッションのスレッドと比べ、同じなら使い方の誤り（`refuseThreadAsMessage`。一覧を読めなければ確かめない）。(2) 返事を待つあいだの流れの読みの失敗（制御サーバーが落ちて流れがいきなり切れたなど）は、Ctrl+C でなくても「つながりが切れました」と `aicoop chat <会話ID>` にする（今までは「思いがけないエラー：terminated」で、会話 ID を出さなかった）。(3) 作ったあとの読み直しの失敗も `lostStream` と同じ形。(4) 作る要求の返事を待つあいだは、2回目の Ctrl+C で待たずに終わる（`Promise.race`。捨てた要求の断りは握りつぶす）。(5) `--fork` の `409` に `aicoop chat rm` の案内。(6) `aicoop chat <相手> --json` で会話がないときは空の JSON だけ。(7) 9.1 の表の行を、会話 ID と `--new` を一緒に使えるように読めない形に分けた。テストは `chat.test.ts`・`chat-sessions.test.ts`（流れのいきなりの切断は、偽の制御サーバーの `closeServer` で閉じずに切る。前の実装では「思いがけないエラー」になって落ちることを確かめた） | 読み直しの中2・低7 |

### 接続先のモデルを社員の頭にする（D-260〜D-267）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| LM-1 | 決定の番号 | D-260〜D-267 を使った。D-267（登録した内向きの宛先の例外）は、とりまとめ役の頼みで、モデルの接続先に閉じず、のちのサービスの登録（画面から登録するサービスの API）からも使える形にした。サービスの登録そのものは作っていない | 同時に進むほかの PR と番号を重ねない |
| LM-2 | 実行の環境変数の置き場所 | `model/endpoint.ts` の `modelEndpointEnv` が作り、`run/execute.ts` が実行の環境変数（`execEnv`）と、管理設定（vm。`managedSettings` の `env`）・`--settings`（srt。`srtClaudeSettings` の `env`）の両方に入れる。どちらにも `skipWebFetchPreflight: true` を足す（頭が Claude の役職には足さない）。`ANTHROPIC_BASE_URL` は vm が `http://aicoop.internal/model`（`GATEWAY_HOST`）、srt が `http://127.0.0.1:<ゲートのポート>/model` | D-261 の1。道具の禁止（CT-3）と同じく、片方が効かない版があっても効くように両方に書く |
| LM-3 | ログインと素通しを渡さない | 頭が接続先の役職の実行では、Claude のログインの確かめ・`.credentials.json` のハードリンクを作らず、前の実行の残りのリンクは `removeClaudeLoginLink` で消す。名前を付け替えさせないファイル（`pinnedFiles`）も空。`boxPassthroughHosts` を呼ばず、素通しのホストは `[]`（箱のドライバーの `isUnpassedAnthropicHost` で、anthropic.com・claude.ai・claude.com のどのホストにも届かない）。ログインの失敗の読み取り（`#loginFailed`）と利用枠（`#usageLimit`・`rate_limit_event`）は頭が Claude のときだけ | D-261 の2・3、D-263 の1。接続先の役職の箱に、オーナーのサブスクリプションの資格を置かない |
| LM-4 | 鍵の扱い | 実行の始めに `readEndpointKey` で資格保管庫から読む（`static_token` だけ。見出しに入れられない文字があれば `bad_format`）。ない・種類が違う・形が違うなら、`aicoop secret set <資格> --kind static_token` を案内して failed（鍵の中身は書かない）。読んだ鍵は、その実行の伏せ字（`createRedactor`）に足し、実行の記録・タスクの誤り・ログに出さない。鍵は道具ゲートの中継が付け、箱には入らない | D-261・D-262 の2。11.5 |
| LM-5 | 中継の細かいこと | `gateway/model-relay.ts`：送る見出し・返す見出しは決めたものだけ（ファイルの先頭の表）。本文は 32 MiB まで（超えれば 413）。接続先が何も返さないまま 10分たてば切る（Claude Code の既定の待ち時間にそろえる）。転送（3xx）は 502。名前を引けない・ローカルの網でない・aicoop 自身の待ち受けのポート・届かないときは 502 で、Anthropic の誤りの形（`{ type: "error", error: { type, message } }`）。確かめたアドレスにつなぎ、`Host` と TLS の SNI は登録した名前のまま（`endpointRequestOptions`）。本文の `model` の確かめ（`modelProblem`）は、本文を読んだあと・名前を引く前に行う（断るときは接続先の名前も引かない）。同時の上限（`MODEL_RELAY_CONCURRENCY`＝4）は道具ゲートの中（`gateway/server.ts`）で数え、`/model/` の中継に入ったものだけを数える（401・404・405 は数えない）。応答の `close` で減らす | D-262（の6・7 は 2026-12-08 の読み直し）。DNS の書き換えで、確かめたあとに別のアドレスへつながらないようにする |
| LM-6 | 確かめ（`/v1/models`） | `probeModelEndpoint`：`GET <url>/v1/models` を1回、5秒で打ち切る。宛先の確かめは中継と同じ（`resolveEndpointAddress`）。`aicoop check` と準備の画面（`GET /setup` の「ほかの準備」）は、役職が頭にしている接続先だけを確かめる（使っていない接続先には送らない）。準備の画面の「準備ができたか」には数えず、`aicoop check` の終わりのコードも変えない。設定の画面は「確かめる」を押したときだけ | D-266。準備の画面（`GET /setup`）は開いたときに1回読むだけ（繰り返し読まない）なので、そのたびに確かめても接続先に負担はかけない |
| LM-7 | 設定の変更の作り方 | `model/service.ts`：`upsert` は、`model_endpoints` に項目があれば shared の `upsertYamlEntry`（ブロックの形。`entry` に書いていない項目は消す）、なければ `model_endpoints: {}`・`null` の行を最初の項目のブロックに置き換えるか、ファイルの最後にブロックを足す（ほかの行は変えない）。`remove` は `deleteYamlEntry` のあと、`model_endpoints:` だけが残れば `model_endpoints: {}` にする。どちらも書いたあとで読み直し、意図した値でなければ作らない（400）。役職が頭にしている接続先の `remove` は 422（`config_invalid`）、ない接続先は 404 | D-260 の1・5.14 の4の7。コメントと並びを保つ（設定の画面と同じ） |
| LM-8 | セッションの頭 | state.db の版15 で `sessions.brain`（既定 `claude`）。読めない値は違う頭として扱う（`isBrainKey`）。続きから始めないときは info のログを出して新しいセッションで始める。分けた会話の元の頭が違えば、`FORK_BRAIN_TEXT` で failed（起動しない） | D-263 の3 |
| LM-9 | 順番待ちと会話 | `shared/scheduler.ts` の順番待ちの項目に `usesClaude`（`usesClaudeQuota`。分からない社員は使うとみなす）を足し、Claude の利用枠で止まっているあいだも `usesClaude: false` のタスクは始める。会話（`conversations/service.ts` の `runState`）は、頭が接続先の社員なら Claude のログインがなくても話せる | D-263 の2 |
| LM-10 | 承認アプリ | 役職のフォームの「頭（考えるモデル）」は `GET /org` の `model_endpoints`（ID と名前だけ）から選ぶ。今の頭が登録にない接続先なら「<ID>（登録されていません）」として出し、外せるようにする。接続先を選ぶと Web 検索のチェックを外して選べなくするが、役職の `claude_tools` には書かない（実行のときに外す。Claude に戻せば元のとおり）。役職の表の列「モデル・ターン」を「頭・ターン」にし、「頭：Claude（sonnet）」とターン数の上限を出す。社員の詳細にも「頭：…」。変更の要約の項目 `endpoint` は「頭（モデルの接続先）」で、書いていなければ「Claude」。設定の画面の「モデルの接続先」は、拡張の欄（`ExtensionsSettings`）と同じ作り（行・フォーム・`ConfigChangeReview`）で、確かめた結果は画面を開いているあいだだけ覚える | 5.15 の7の5・5.14 の4の7、D-264・D-265。`claude_tools` に書くと、Claude に戻したときに Web 検索が外れたまま残る |
| LM-11 | 雛形 | `templates/aicoop.yaml` に `model_endpoints` の書き方の例をコメントで足し、`runtimes.local_llm` の説明に「頭にするなら model_endpoints」と足した。雛形の役職には `endpoint` を書かない | 雛形の会社の動きを変えない |
| LM-12 | まだ確かめていないこと | 本物の箱（vm・srt）での中継（テストは偽の箱と偽の Anthropic 互換のサーバー。srt の道具ゲートへの通し方と、vm の `aicoop.internal` の `/model` は、既存の `/mcp` と同じ道なので動くはず）。本物の Claude Code が `ANTHROPIC_BASE_URL` のパス（`/model`）付きの URL に、`/v1/messages` を足して話すこと（公式の説明どおりだが、この PR では動かしていない。オーナーのログインは使わない決まり）。本物の Strata・Ollama・vLLM の `/v1/models` と Messages API の形。D-267 の、Gondolin の `allowedInternalHosts` に IPv6 のホスト名を渡したときの振る舞い。承認アプリの画面の見え方（テストは happy-dom だけ）。**vm の箱の 127.0.0.1**：Gondolin のゲストの中で `127.0.0.1`・`localhost` はゲスト自身のループバックを指し、その通信はゲストの外に出ない（Gondolin の網を通らない）。いまのモデルの接続先は箱の網に渡さず、ホストの側の道具ゲートが中継するので、`127.0.0.1` の接続先はホストの `127.0.0.1` を指す（意図どおり）。のちのサービスの登録が `127.0.0.1:<ポート>` を vm の箱の `localDestinations` に渡しても、ホストのそのポートには届かない（srt の箱は外側のプロキシがホストからつなぐので届く）。vm の箱からホストのサービスを使わせるには、`aicoop.internal` のように Gondolin の `tcp.hosts` で名前をホストのポートへ向けるか、LAN のアドレスで登録する必要がある（本物の Gondolin で確かめていない。のちのサービスの登録で決める） | この PR の作業の決まり（本物の Claude Code は、一時的な HOME と偽のサーバーのときだけ） |
| LM-13 | オーナーに確かめること | (1) インターネットの接続先（クラウドの推論 API など）を許すか（いまはループバック・LAN だけ。D-262 の3）。(2) 接続先の頭の社員の結果・報告・依頼票は、CEO・Claude の頭の部長・社員が読むので Anthropic へ渡りうる（10.2 の表に書いた。CEO に読ませない形はまだない）。(3) CEO の頭を接続先にできるようにするか（D-265）。(4) Anthropic は Claude Code を Claude 以外のモデルにつなぐことを正式には支えていない（D-261 の相性）。(5) LAN の `http` の接続先への通信は暗号化されない（設定の画面に注意を書いた）。(6) ~~同じ機械の制御サーバー・道具ゲートのポートを登録すれば、そこへも送る~~ → 読み直しの指摘で、aicoop 自身が待ち受けているポートは断る作りにした（D-267 の6、LM-14）。(7) srt の箱の外側のプロキシに実行ごとのトークンを付けるか（LM-15）。(8) 頭が接続先の社員を、Claude の社員のいる部署へ異動させる案は承認なしのまま（その社員の記憶が、異動先の作業フォルダを通って Claude の社員に読まれうる。10.2 に書いた）。止めるなら D-264 に足す。(9) 頭が接続先の社員が仕事をした部署の記録（LM-16）は消さないので、ローカルと Claude が混ざった部署では、Claude の社員を入れるたびに承認が要る | 設計書にない判断・残る心配 |
| LM-14 | aicoop 自身の待ち受けのポート（D-267 の6） | shared の `local-destination.ts` の表（制御サーバーのプロセスの中の `Map`。ポート → 数）に、`listenApi`（制御サーバー）・`openGateway`（道具ゲート）・`startSrtProxy`（srt の箱の外側のプロキシ）が、待ち受けを開いたときに記録し（`reserveLoopbackPort`）、閉じたときに外す。`isBlockedAddressFor` は、ループバックのアドレス（`isLoopbackAddress`：127/8・`::1`・その IPv4 射影）でそのポートなら、登録した宛先でも断る。中継・確かめ（`resolveEndpointAddress`）は理由を `reserved_port` にして、言葉を分ける。登録の時点では、`daemon.port` を設定の検証（E-013。ループバックの IP アドレス・`localhost`・`*.localhost` の url だけ）で、いま記録しているポートを承認アプリの登録（`refuseOwnPort`。400）で断る。名前で書いた接続先がループバックに引ける場合は、送るたびの確かめで断る | 箱のドライバー（box-srt）は daemon に依存できないので、表を shared に置いた。表はプロセスの中だけ（ファイルに書かない）。daemon の外のプロセス（承認アプリの開発用のサーバーなど）の待ち受けは数えない |
| LM-15 | srt の箱の外側のプロキシのトークン | 付けない（D-267 の8）。(a) 外側のプロキシが通すのは、その実行の資格プロキシの判定（許可・保留・監査ログ）を通ったものだけで、仮の札を本物に置き換えるのも、箱の中だけが知る実行ごとの仮の札を見たときだけ。ホストのほかのプロセスがつないでも、その社員の許可の範囲で資格なしに送れるだけ（監査ログにはその社員として残る）。(b) 外側のプロキシは、srt（sandbox-runtime）の設定の `httpProxyPort`・`socksProxyPort` にポートだけを渡して使わせている（box-srt の settings.ts）。箱の中の道具がトークンを送るようにするには、srt が箱の中へ渡すプロキシの設定に資格（`user:token@`）を入れる道と、箱の中の Claude Code・git・npm・pip などがすべてプロキシの認証を送ることが要るが、どちらも本物の srt で確かめていない（この PR では本物の箱を動かしていない）。(c) 同じ PC の同じ利用者のプロセスは、もともと `~/.aicoop` の資格保管庫を読める。(d) 箱から、登録した宛先の例外でほかの箱のプロキシへ届く道は、LM-14 で断った | 付けるなら、本物の srt で箱の中の道具がプロキシの認証を送ることを確かめてから（オーナーに確かめる） |
| LM-16 | 案を分けた頭の付け替え（D-264 の5・6） | state.db の版16 で `local_brain_marks`（`kind` が `group`・`member`、`target_id`、最後の `endpoint_id`、`first_at`・`last_at`）。`run/execute.ts` が、頭が接続先の実行を作った直後（箱を起こす前）に `markLocalBrainRun` で部署と社員 ID を書く（形の違う ID・時刻は書かずに例外）。判定は shared の `org/brain-exposure.ts` の `brainExposures(before, after, usage)` に1つにまとめ、`ceoOrgApproval` の理由（`brainExposureReason`）と `summarizeOrgChanges` の ⚠ が同じものを使う。`org/service.ts` の `prepare` が `readLocalBrainUsage` を1回読み、要約と承認の両方に渡す（承認のときの作り直しも同じ）。記録を外す道は作っていない（オーナーが作業フォルダを確かめてから外す道は、要るなら後で）。読み直しの指摘の (2)（解雇してから同じ ID で雇い直す）は、その社員が一度でも動いていれば、daemon では前からある 5.15 の2（`data/members/<ID>/` があれば雇えない）でも断られるが、承認の判定でも見る | 設定の前後だけでは、承認なしの案に分ければ見えないため。記録は承認で消さない（承認のあとに書かれたデータは、オーナーが見ていない） |

### 画面から HTTP の API を登録する（D-268〜D-274）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| SV-1 | 決定の番号 | D-268〜D-274 を使った（D-268 画面からの登録、D-269 宛先のポート・scheme・ローカルの網、D-270 宛先を使ってよい社員の実行にだけ渡す、D-271 登録した宛先はローカルの網のアドレスにだけ届く、D-272 http の宛先と鍵、D-273 ひな形、D-274 ホストの道具の ComfyUI との違い）。表の頭文字は `SV-`（ほかの節で使っていない） | 同時に進むほかの PR と番号を重ねない |
| SV-2 | 登録の形 | 新しい種類の登録を作らず、オーナーのサービス定義（`~/.aicoop/services/<ID>.yaml`）を画面から書く。`POST /services/changes` が `{ op: "upsert", id, entry }`・`{ op: "remove", id }` を受け、`settings.proposeConfigChange` で `services/<ID>.yaml` を丸ごと書く・消す設定の変更（`config_change`）を作る。`base_sha256` は、足すときは null（もうファイルがあれば 409）、変える・消すときは読み込んだときのハッシュ（`CompanyConfig.fileHashes`。その後で書き換えられていれば 409）。設定の全体の検証（E-001・E-011・E-013 など）は、ほかの設定の変更と同じく変更を作るときに通す（422） | D-268 の1。判定・保留・許可の欄・要約・監査ログが、そのまま効く |
| SV-3 | フォームで書けるもの | `shared/service-form.ts` の `parseServiceEntry` が、`entry` のキー（`name`・`hosts`・`port`・`scheme`・`network`・`secret`（`env`・`header`）・`operations`（`access`・`match`（`method`・`path`）・`tags`））だけを受け、ほかのキーは 400。鍵は `kind: static_token` に決め、資格の ID はサービスの ID。`hosts` の `*`・名前の改行と制御文字・パスの `.`・`..` の区切り・`//`・`?`・`#`・空白も断る（パターンとしては読めても、正規化したリクエストのパスに合わないため）。`serviceYamlFrom` は先頭にコメントを付け、書いていない任意の項目は書かない（`tags` の空も書かない）。`hosts` と `match` の各行は1行の形（flow）にする | D-268 の2・3。フォームの中身とファイルの中身が食い違わないように |
| SV-4 | フォームで変えないもの | `GET /services` の各サービスの `editable`・`not_editable_reason`：組み込み（上書きしていても）、ファイルの名前が ID と違う定義（`CompanyConfig.serviceOrigins` の `file` が `services/<ID>.yaml` でない）、`serviceFormUnsupported` が理由を返す定義（`params`・`match.host`・`github_permissions`・`summary`・`host_limited`・`static_token` でない鍵・`hosts` の `*`）。`POST /services/changes` も同じ理由で 422。ほかのサービスの定義が入っている `services/<ID>.yaml` の ID では足さない（422） | D-268 の3。手で書いたファイルの一部だけを書き換える仕組みは作らない |
| SV-5 | 消す | 役職の `allow`・部署の `ceiling` にそのサービスの操作（`<ID>.` で始まる op）があれば 422 で、使っている役職・部署の名前を出す（画面では「消す」を押せない）。手元の MCP サーバーの `services`・`env` の `secret_of` が使っていれば、設定の検証（E-001）で 422。そのサービスの保留（`pending_manager`・`pending_owner`・`approved`）と一時権限（`pending`・期限の来ていない `active`）があっても 422 で、ID を5件まで出す（読み直しで足した。`services/service.ts` の `inFlightOfService`）。ない ID は 404 | D-268 の4・7 |
| SV-6 | 一覧 | 組み込みとオーナーの定義を ID の順に並べ、操作（名前・読む・書く・道・札）、使っている役職と部署、鍵の状態（`ok`・`missing`・`wrong_kind`・`gh_login`。資格保管庫の種類だけを見て、中身は読まない。読めなければ `missing`。鍵のないサービスは `secret: null`）と、ひな形（`SERVICE_TEMPLATES`）を返す。道は PC のブラウザのセッションだけ（`requireLocalSession`。Bearer は 401、中継は 404） | 9.2。鍵の種類の合い方は `secrets/issue.ts` の発行と同じ |
| SV-7 | ひな形の操作の名前 | ComfyUI の `object_info` の道の操作は `object-info.read`（操作の名前に `_` は書けないため。設計書の D-273 も直した）。ComfyUI の `server.py` は、どの道も `/api/` を前に付けた形でも受けるので、両方を並べた | D-273 |
| SV-8 | 承認アプリ | 設定の画面の「サービス（HTTP の API）」（`components/ServicesSettings.tsx`）は、モデルの接続先の欄と同じ作り（行・フォーム・`ConfigChangeReview`）。足すフォームでひな形を選ぶと、宛先と操作が入り、ひな形の説明と注意（D-274 の違い）を出す。操作の道は1行に1つの「メソッド パス」（`GET,HEAD /history/**`）。読む操作の PUT・PATCH・DELETE、ポートのないこの PC・LAN の宛先、`*` の宛先、鍵のあるインターネットの http は、送る前に断る（最後の確かめは制御サーバー）。フォームで変えないオーナーの定義には「ファイルとして開く」（`#/settings?file=<パス>`）を出す。ホストの道具の画面にも、generate_image と API のサービスの違いを1段落で書いた | D-268・D-274。役職への付け外しは、組織の画面の許可の欄（`GET /org` の操作の一覧は `config.catalog` から作るので、登録した操作がそのまま出る） |
| SV-9 | CLI | 足していない。CLI の同じ操作は `services/<ID>.yaml` を書いて `aicoop check`・`aicoop reload`（`approver-parity.test.ts` の対応は変わらない） | D-268 の5 |
| SV-10 | まだ確かめていないこと | 本物の箱（srt・vm）で、ローカルの網のサービスの宛先が許可のある社員の箱にだけ渡り、届くこと（テストは偽の箱と偽のサーバー）。Gondolin の http のヘッダーの仮の札の置き換え（ホスト名で置き換える作りなので置き換わるはず。判定がこのサービスの http だけを通す）。**vm の箱の 127.0.0.1**：ゲストの中の 127.0.0.1 は箱そのもので、ホストの ComfyUI へは届かない（LM-12 のとおり。設定の画面とひな形の注意に書いた）。本物の ComfyUI（`server.py` の道は 2026-12-08 に読んで確かめたが、動かしていない）。承認アプリの画面の見え方（テストは happy-dom だけ） | この PR の作業の決まり（本物の ComfyUI・本物の claude は動かさない） |
| SV-11 | オーナーに確かめること | (1) LAN の機器の自己署名の証明書の https は使えない（信じる CA を足す口を作っていない。D-272 の3）。要るなら後で決める。(2) E-011 を広げた（D-269 の4）ので、鍵のあるサービスのホスト名を、ほかのサービスにも書いている手書きの定義は、この版から設定のエラーになる（組み込み同士は重ならない）。(3) 手元の MCP サーバーの箱と CEO には、ローカルの網の宛先を渡さない（D-270 の4）。(4) ~~ComfyUI のひな形の札は空~~ → 読み直しで、履歴・キュー・画像を読む `history.read`・`queue.read`・`view.read` に `reads_internal` を付けた（ほかの部署のワークフロー・画像を読めるため。D-273 の4、SV-12）。同じ部署のだれかに `sends_external` の操作（`github` の書く操作など）が `mode: allow` であると、W-002（持ち出しの危険）の警告が出る。`prompt.queue` に `sends_external` を付けるかは、カスタムノード次第なのでオーナーが決める（いまは付けない）。(5) 実行の途中で承認された一時権限の操作の宛先は、その実行の箱の網に入らない（次の実行から。D-270 の3）。(6) サービスの `hosts` に IPv6 のアドレスは書けない（今までの `hosts` の形のまま。LAN の IPv6 の機器は名前で登録する）。(7) vm の部署の社員に、この PC の ComfyUI を使わせる道はない（srt の部署にするか、ComfyUI を LAN のアドレスで待たせて、そのアドレスで登録する）。(8) 画面で変えると、ファイルのコメントは消える（差分に出る。D-268 の3）。(9) 1つの ComfyUI を登録すると、部署をまたいで履歴・キュー・画像が見え、`queue.cancel` でほかの部署の仕事を止め・消せる（D-273 の4・D-274 の4）。資格プロキシは、どの部署が送った仕事かを見ない。勧めは、部署ごとに別のポートの ComfyUI を別のサービスとして登録すること（ひな形の注意・10.2 に書いた）。(10) 一時権限を取り消す道がないので、期限の来ていない `active` の一時権限のあるサービスは、期限が来るまで消せない（D-268 の7） | 設計書にない判断・残る心配 |
| SV-12 | 読み直しで直したこと（2026-12-08） | (a) **登録した宛先の判定を、宛先の一覧を通らない道にも効かせた**（D-271 の3）：資格プロキシの判定（`proxy/decide.ts`）が、操作のサービスが `network: local` なら、宛先のホスト・ポートがその実行に渡した `localDestinations` にあることを確かめ、なければ `blocked_address` で断る（実行の途中で承認された一時権限と、手元の MCP サーバーの箱の資格プロキシも通る）。さらに、すべての `network: local` のサービスのホスト・ポート（`localOnlyDestinationsOf`。社員の許可によらない）を「ローカルの網だけ」の一覧（`NetworkPolicy.localOnlyDestinations`）として、`isBlockedAddressFor` の4つ目の引数で渡し、srt の外側のプロキシ・Gondolin の `isIpAllowed`・保留の再送・手元の MCP サーバーの箱で、その名前が公開のアドレスに引けたら断る。(b) 監査ログの `proxy.decision` に `port`・`scheme` を足した（D-269 の7）。(c) vm の箱の実行は、ループバックの名前（127/8・`::1`・`localhost`・`*.localhost`）の宛先を、箱の網（`localDestinations`）と社員への指示から外す（D-270 の5。指示には「この箱からは届きません」と書く）。(d) `localDestinationsOf` が、役職の許可のパスのパラメーター `host` で宛先を絞る（D-270 の6）。(e) サービスを消すのは、保留と一時権限がないときだけ（D-268 の7。SV-5）。(f) ComfyUI のひな形の `history.read`・`queue.read`・`view.read` に `reads_internal` を付け、部署をまたぐことと別のポートの勧めを注意に書いた（D-273 の4・D-274 の4）。(g) 設計書の 5.2.3 の9 の scheme の説明を D-272 と `allowsPlainHttpSecret` に、9.2 の `GET /services` の鍵の状態を実装（`ok`・`missing`・`wrong_kind`・`gh_login`、鍵なしは `secret: null`）に合わせた | 拒否側のテスト：`decide.test.ts`（途中の一時権限・MCP・ポート違い）、`replay.test.ts`、`execute-extensions.test.ts`（MCP の箱）、`execute-srt.test.ts`（vm）、`execute-ceo.test.ts`（CEO）、box-srt・box-gondolin の `proxy.test.ts`（公開のアドレスに引けた名前）、`company.test.ts`（`host` で絞る）、`services/service.test.ts`（保留・一時権限） |

### 部署の中の依頼と連絡できる相手（D-275〜D-281）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| SG-1 | 決定の番号 | D-275〜D-281 を使った（D-275 部署の中の依頼、D-276 宛先とスレッド、D-277 歯止め、D-278 連絡できる相手の一覧、D-279 実行の指示の「連絡できる相手」、D-280 承認アプリの依頼票と依頼の上限、D-281 D-46 を改める）。表の頭文字は `SG-`。`state.db` の表は変えていない（版は 16 のまま） | 同時に進むほかの PR（D-282〜D-289・`state.db` の版17）と重ねない |
| SG-2 | 確かめる順 | 入力の形 → 依頼票の道具を使えるか（`not_allowed`）→ `to` が自分の部署なら部署の中の依頼を使えるか（CEO・役員室・`same_group_daily_limit` が 0 は `not_allowed`）、ほかの部署なら `can_request`（`not_allowed`）→ 深さ（`too_deep`）→ `member`・`thread` のどちらかがあるか（`invalid_input`）→ 社員とスレッドの指定（D-174 と同じ `designationOf`。ほかの部署・役員室・CEO・人間・いない社員、会話のスレッド、知らないスレッドは `invalid_input`）→ いま動いている自分のスレッド自身（`invalid_input`）→ この PC で動かせるか（`not_allowed`）→ 1日の件数（`daily_limit`、トランザクションの中） | 拒否側に倒す。ほかの部署への依頼票と同じ順にし、知らせることを最小にする |
| SG-3 | 記録 | `tickets` の行は `from_group` と `to_group` が同じ、`status: accepted`、`direct: 1`、`requested_member` に受け手、`requested_thread` に指定のスレッド（なければ `ticket-<id>` のスレッド）。部署の中の依頼かを示す列は足さない（`from_group = to_group` で分かる）。1日の件数は `countTicketsFrom` の4つ目の引数（`"same_group"`）で `to_group = from_group` の行だけを数え、ほかの部署への依頼票は `to_group <> from_group` だけを数える | `state.db` を変えずに済ませる |
| SG-4 | 受け手のタスクと返しのタスク | `taskTicketDepth`（深さ）と `settleTicketForTask`（依頼票を終える）の両方で、受け手のタスクを「受け手の部署の、受け手の社員の、依頼票のスレッドのもの」とした。自分のほかのスレッドへの依頼では、依頼元と受け手の社員・部署が同じになるため。受け手のタスクはいつも依頼票のスレッドで作るので、ほかの部署への依頼票の動きは変わらない | D-277 の2。部署だけで見分けると、受け手のタスクの深さが1つ浅くなり、往復が止まらない |
| SG-5 | 道具を見せる社員 | `canUseTicketTools`（`tickets/request.ts`）：`can_request` があるか、部署の中の依頼を使えるか。部署に AI の社員が1人だけでも見せる（自分のほかのスレッドに頼めるため）。雛形の会社の実装AI にも道具が2つ増えたので、`p1.e2e.test.ts`・`p1.vm.e2e.test.ts`・`run/execute.test.ts` の道具の一覧を直した | D-278 の1 |
| SG-6 | 実行の指示 | `contactsFor`（`tickets/targets.ts`）が材料を作り、`shared/prompt.ts` の `ContactsPromptInfo` から「## 連絡できる相手」を書く。道具の一覧（`## AIcoop の道具`）のすぐあと。設定の名前の改行・制御文字は空白にする。いま動かせるかは、実行のときの `checkRunnableMember`。CEO の実行には足さない | D-279 |
| SG-7 | 連絡できる相手の一覧 | `list_request_targets` の4つ目の引数 `currentThread` に、道具ゲートのタスクのスレッドを渡し、自分のスレッドの一覧から除く（`recentThreads` の `excludeThread`）。仲間の行には `self` と `can_run`、ほかの部署の社員の行にも `can_run` を足した。どちらの行にも頭の種類 `brain`（`claude`・`endpoint`。役職の `endpoint` があるか）を足した | D-278 の2〜4 |
| SG-8 | 依頼の上限の画面 | `GET /ticket-limits`・`POST /ticket-limits/changes`（`api/routes/ticket-limits.ts`・`tickets/limits-service.ts`）。本文は3つとも必須の整数で、知らないキー・範囲の外は 400。`aicoop.yaml` の `tickets` は、あるキーの値の文字だけを書き換え、ないキー（前の版の設定）は表の最後にコメントを添えて足し、`tickets` がなければファイルの終わりに足す。1行の表（`tickets: {}`）・値のない `tickets:` は、ブロックの表に書き直す。書いたあとで読み直し、`tickets` が意図した値で、ほかのキーが変わっていないことを確かめる。いまの値と同じなら 400。範囲と既定は `shared/api-tickets.ts` の `TICKET_LIMITS`（設定のスキーマと画面が同じものを使う）。雛形の `templates/aicoop.yaml` にキーを足し、`daily_limit` のコメントを「会社全体で」から「部署ごとに」に直した（実装は前から依頼元の部署ごとに数えている） | D-280 の2 |
| SG-9 | 承認アプリ | 稼働状況の見出しを「依頼票」にし、`from_group = to_group` の行は「部署 X の中」と「部署の中の依頼」の印（「直接の依頼」の印は付けない）。設定の画面に「依頼の上限」（`components/TicketLimitsSettings.tsx`。行・フォーム・`ConfigChangeReview`。404 と中継では出さない）。`?mock` に部署の中の依頼の見本と依頼の上限を置いた | D-280 の1・2。D-191〜D-195・D-200〜D-203 の行と点と言葉の形 |
| SG-10 | CLI | 足していない。CLI では `aicoop.yaml` を書いて `aicoop check`・`aicoop reload` | D-280 の3 |
| SG-11 | まだ確かめていないこと | 本物の Claude Code が「連絡できる相手」を読んで、部署の中の依頼を使い分けること。本物の箱（vm・srt）で、仲間のタスクがその部署の箱で動くこと（テストは偽の箱）。承認アプリの見え方（テストは happy-dom だけ） | この作業の決まり（本物の資格に触れるコマンドは動かさない） |
| SG-12 | オーナーに確かめること | (1) オーナーとの会話のスレッド（`chat-…`）への依頼は、自分のものも仲間のものも断る。会話を写す（`--fork-session`）案は採らなかった（会話を消しても写しが残る・オーナーの言葉が仲間の実行に流れる。D-276 の5）。(2) `same_group_daily_limit` の既定を 50 にした（ほかの部署への 20 より多い。仲間どうしの小さな頼みごとが多いと見た）。(3) 深さは部署の中と外で同じ `max_depth` を分け合う（既定 2 なら、仲間から頼まれた仕事の中でさらにほかの部署へ頼むと深さ2、その先は `too_deep`）。(4) 部署の中の依頼は、`require_review` の部署でも部長のレビューを通らない（ご依頼のとおり。記録は依頼票の一覧と監査ログに残る）。(5) CEO と役員室の社員（部長）は対象外（道具も見せない）。(6) 部署に AI の社員が1人だけでも、依頼票の道具と「連絡できる相手」の節が付く（自分のほかのスレッドに頼めるため）。すべての AI の社員の指示が少し長くなる。(7) 会話のターンの中で出した依頼票の返しのタスク（`reply_as: task`）と却下・失敗の知らせは、会話のスレッドではなく `reply-<ticket_id>` で動かすことにした（SG-15。今までは会話のスレッドで会話のセッションの続きとして動いていた）。結果は会話には流れず、承認アプリの依頼票とタスクで見ることになる。(8) 依頼の上限の画面で、1行の表・値のない `tickets:` をブロックの表に書き直すと、その行のコメントは消える（差分に出る）。(9) 部署の中の往復（`reply_as: task` で返し、返しのタスクからまた頼む）は深さが増えず、1日の件数でしか止まらない。既定の 50 件なら、依頼と返しで約100回の実行のあいだ部署の箱を使い続けうる。優先度を `cron` と同じ4に下げた（SG-14）ので `cron`・`github` は止まらないが、利用枠と部署の箱の占有として 50 が多すぎないか（たとえば 20 にするか）。(10) 部署ごとに部署の中の依頼を止める設定は足していない（「自由に頼める」の方針のため）。止められるのは会社全体の `same_group_daily_limit: 0` だけ。乗っ取りが役職の違う仲間に広がる心配（設計書 10.1 の T-21・10.2）に対し、部署ごとの切り替え（例：`groups.yaml` の `same_group_requests: false`）を足すか。(11) 役員室に `can_request` を手で書いた会社で、部長がほかの部署へ依頼票を出せていたのを止めた（SG-19）。そういう使い方をしていないか | 設計書にない判断・残る心配 |
| SG-13 | 「すぐ始まる」を直す（中1） | 部署の中の依頼の道具の説明・返事・「連絡できる相手」から「すぐに仕事が始まります」を消し、「部署の箱が空いてから始まる（いまはあなたのこの実行が終わってから）。結果を待たずに `report_result` で終え、続きが要るなら `reply_as: task`」にした。返事は部署の中の依頼だけ別の文（ほかの部署への直接の依頼は今までどおり「社員 X が仕事を始めます」）。D-276 の2 の理由の文も、部署の箱が1つずつ動くことにそろえた。部署の中で並べて動かす作業（D-290〜）が入っても合うよう「空いてから」と書き、「いまは…」の括弧だけをそのとき直す | D-275 の7・D-276 の2 |
| SG-14 | 優先度（中2） | `createTask` の入力に任意の `priority` を足し、部署の中の依頼の受け手のタスクと返しのタスク（却下・失敗の知らせを含む）を `SAME_GROUP_TICKET_PRIORITY`（`shared/scheduler.ts`。`TRIGGER_PRIORITY.cron` と同じ4）で作る。トリガーは `ticket` のまま。同じ優先度は作られた順（`pickTasksToStart`）なので、先に来た `cron` は追い越さず、`github`（3）にはいつも負ける。ほかの部署への依頼票のタスクは2のまま。`state.db` の列は前からある `priority` を使う | D-277 の5・6 |
| SG-15 | 会話のスレッドへの返し（低〜中） | `createTicketReplyTask` で、依頼を出したスレッドが `chat-` で始まるか、依頼元の社員のそのスレッドにトリガー `chat` のタスクがあれば、スレッドを `reply-<ticket_id>` にし、背景の頭に「出した依頼」（依頼先・目的・完了の条件）を書く（新しいスレッドには前の文脈がないため）。背景は外から来た文章として囲む。ほかの部署への依頼票も同じ。返しのタスクは受け手のタスク（依頼票のスレッド）と別のスレッドなので、深さは今までどおり依頼票を出したときの深さ | D-276 の6 |
| SG-16 | 仲間が書いた依頼（中3） | 部署の中の依頼の受け手のタスクの目的を「同じ部署の <社員 ID>（<役職の名前>）からの依頼票 k_…：…」にした（依頼元が設定にいなければ社員 ID だけ。役職の名前は1行・40文字まで）。実行のとき、タスクが部署の中の依頼の受け手のタスク（依頼票の `from_group = to_group`、受け手の社員・依頼票のスレッド）なら、`buildTaskPrompt` の `peerRequest` で「返し方」の次に仲間が書いた文であることと判断の仕方を書く。目的と完了の条件は囲まない（囲みの中の指示には従わない決まりなので、仕事が読めなくなる）。設計書 10.1 に T-21、10.2 に行を足した | D-275 の8 |
| SG-17 | 頭の種類（低1） | `list_request_targets` の社員の行に `brain`、「連絡できる相手」の仲間の行に「頭は Claude」「頭は接続先のモデル」を出す。設計書 10.2 の「接続先の社員から Claude へのデータの流れ」に、部署の中の依頼には `can_request`・部長の頭の対策が効かないことを書いた | D-278 の2・3、D-279 の2 |
| SG-18 | 指示の長さ・案内（低2・低3） | 「連絡できる相手」の社員の名前・役職の名前・部署の名前を、1行にして40文字まで（超えたら「…」）にした。部署の中の依頼を使わない設定では、`list_request_targets` の案内を「ほかの部署の社員のスレッド」だけにした | D-279 の3・4 |
| SG-19 | 役員室の社員（低5） | `canRequestDepartment` で、役員室・CEO の部署の社員を外した（役員室に `can_request` を手で書いても道具を見せず、呼んでも `not_allowed`）。設計書 5.3.3 の「役員室の社員を除く」にそろえた | D-281 |
| SG-20 | 改行の形（低4） | 依頼の上限の画面の書き換えで、`aicoop.yaml` が CRLF なら、足す行も CRLF で書く | D-280 の2 |
| SG-21 | 直していない心配（低6・低7） | (1) 部署の中の依頼の結果のファイルは、同じ作業フォルダの中で `/work/inbox/<ticket_id>/` に写すので、往復のたびに同じ部署の作業フォルダに写しが増える（1日の件数 × ファイルの数・大きさ）。消す仕組みはない。(2) 前からのふるまい：保留の結果で動くタスク（`on_hold_resolved`）は依頼票と結びつかない（`ticket_id` がない）ので、依頼票から頼まれた仕事の中で保留を出し、結果のタスクの中で依頼すると、深さが1から数え直しになる（部署の中でも外でも同じ） | 今回の指摘の範囲の外。設計を決めてから直す |

### 社員の要望（ハーネスへの要望。D-282〜D-289）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| HW-1 | 決定の番号 | D-282〜D-289 と state.db の版17 を使った（D-275〜D-281 は PR #116 が使った。#116 は state.db の版を上げていない）。表の頭文字は `HW-`（ほかの節で使っていない） | 同時に進むほかの PR と番号を重ねない |
| HW-2 | 要望の集め方 | 仕事：`report_result` に任意の `wish`（文字列。JSON Schema の `maxLength` 100）。CLAUDE.md の「仕事の終え方」に1行だけ足して毎回頼む（`prompt.ts` の `WISH_REPORT_LINE`）。会話のターン：組み込みの道具 `send_wish`（`gateway/wish-tools.ts`）を、その日（`timezone`）にまだ同じ会話から送っていないターンにだけ見せ、「会話の返し方」に1行足す（`WISH_CHAT_LINE`）。どちらも余分な実行・Stop フックは足さない。数え方・空・「特になし」・超えたときは `shared/wish.ts` の `parseWish`（D-283。見えない字（`Default_Ignorable_Code_Point`・制御文字・書式文字）は数える前に外し、U+2800 は空白にする。「（特になし）。」のように前後のかっこと句読点はどの順でも外して比べる） | オーナーの依頼「毎回」。会話は毎ターン頼むと返事の邪魔になるので1日1回 |
| HW-3 | 超えた・形が違うとき | `report_result`：結果（summary・files）は記録し、要望だけ記録せず、答えに「N 文字で…超えているので記録していません。同じ summary と files で report_result をもう一度呼んでください」を足す（`run/execute.ts` の `#reportWish`）。文字列でない `wish` も同じ。知らない引数（`wishes` など）は今までどおり `invalid_input`。`send_wish`：101文字・空・「特になし」・文字列でないものは `invalid_input`、その日2回目は `daily_limit`。1回の仕事で記録する `report_result` の要望は1件（2回目からは記録せず、そう答える） | 要望の書き損じで、仕事の結果を落とさない |
| HW-4 | 記録と伏せ字 | `wishes`（D-284）。文は、その実行の伏せ字（`createRedactor`：登録した資格・仮の札・Claude のトークン）のあとに `maskCredentialLike`（PEM・JWT・`gh?_`・`github_pat_`・GitLab の `glpat-` など・`sk-`・Slack の `xox?-`・AWS の `AKIA`/`ASIA`・Google の `AIza`・`Bearer <長い値>`・英字と数字の混ざった32文字以上の並び）で `****` にしてから書く。頭は `brainKey`（`claude` か `endpoint:<ID>`。送った実行の頭）。記録したら `onWishRecorded` で見直しの条件を見る | 要望は CEO（Anthropic）とオーナーの画面に出るので、資格に見えるものは残さない（D-284 の2） |
| HW-5 | 見直しの起こし方 | `wishes/service.ts` の `check`：要望を記録したとき・実行が終わったとき（`onTaskFinished`）・1分ごと（保留の期限の見回りと同じ時計）に呼ぶ。`auto_review` が `true`、終わっていない見直しがない、前の見直しから24時間たった、未読（頭が `claude` で見直しに渡していないもの）が1件以上、のすべてがそろい、未読が `review_count` 以上か、前の見直し（なければいちばん古い未読）から `review_days` 日たったら、CEO（役職 `ceo`。この PC で動かせるとき）に、トリガー `ceo`・スレッド `harness-wishes` のタスクを1つ作り、未読を古い順に100件まで渡す。タスクの目的は決まった文（要望の文は入れない） | D-286。CEO を起こしすぎない |
| HW-6 | いま CEO に見てもらう | `POST /wishes/review`（本文 `{}`）。件数・日数・24時間は問わない。断る順：終わっていない見直しがある（409 `review_pending`）→ 未読がない（409 `no_wishes`）→ CEO がいない・動かせない（422 `no_ceo`）。頼んだ人（`owner:<端末>`）を見直しと監査ログ `wish_review.state` に残す | D-286 の4 |
| HW-7 | `list_wishes` と見直しの終わり | CEO の実行のうち、タスクに `pending` の見直しが結びついているものにだけ見せる（`wishReviewOfTask`）。それ以外の実行の道具の一覧に出さず、呼べば `not_allowed`（道具ゲートの知らない道具）。見直しのタスクでは `wish` を頼まず、記録もしない。`list_wishes` は返した要望にだけ `wishes.shown_at` を書き（`markWishesShown`）、1件以上返したときだけ `read_at` を書く。終わりは `check` が見る：`done`・`done_without_report` で `read_at` があれば `done`（`shown_at` がある要望にだけ `seen_at`、ほかは未読に戻す）、ほかは `failed`（渡した要望をすべて未読に戻す）。見直しの一覧には受け取った数（`read_count`）を出す | D-287。読まずに終えた見直し・一部だけ読んだ見直しで、読んでいない要望を見たことにしない |
| HW-8 | 承認アプリ | 「要望」の画面（`#/wishes`、`screens/WishesScreen.tsx`。PC のブラウザだけで、メニューも中継からは出さない）。CEO の見直し（未読の数・自動の条件・終わっていない見直し・「いま CEO に見てもらう」と押せない理由）、CEO のまとめ（見直しの状態ときっかけ・タスクへのリンク・要約を外から来た文章として囲む）、要望の一覧（社員・部署・状態で絞る。さらに古いものを読む）、設定（`aicoop.yaml` の `wishes` の変更を `POST /wishes/settings` で作り、設定の画面と同じ確かめの欄で署名。`shared/org/yaml-edit.ts` の `upsertYamlTopMap` で `wishes` の行だけを書き換え、なければ最後に足す）。モックは `dev/mock-wishes.ts` | D-288。すべて GUI で済む |
| HW-9 | 知らせ | PC への通知（`notify/watch.ts`）に「CEO の要望のまとめが N 件届きました」を足した（件数だけ） | D-288 の6 |
| HW-10 | CEO のまとめの出し方 | D-288 の2 をはじめ「ふつうの文として出す」と書いたが、タスクの画面の AI 社員の報告と同じく、外から来た文章として囲んで出すことにし、設計書も直した | CEO のまとめは社員の要望の文を引いていることがあり、要望の文は箱の中（Z3）から来る |
| HW-11 | まだ確かめていないこと | 本物の Claude Code が `wish` を毎回書くか・会話で `send_wish` を使うか（テストは偽の箱。本物の claude はこの作業の決まりで動かしていない）。本物の CEO が `list_wishes` を読み、`propose_org_change` とまとめを書けるか。承認アプリの画面の見え方（テストは happy-dom だけ） | この作業の決まり |
| HW-12 | オーナーに確かめること | (1) 会話を消しても、その会話から送った要望は消さない（D-284 の5。要望の行は消さない）。消すべきか。(2) 頭が接続先の社員の要望は、オーナーの画面にだけ出す（D-285）。(3) CEO 自身の要望も集める（ふつうの CEO のタスクの `report_result`。見直しのタスクでは頼まない）。(4) 会話の `send_wish` は、同じ会話・同じ社員で `timezone` の1日に1回。(5) 自動の見直しは、件数がそろっても前の見直しから24時間あける。(6) 画面は PC のブラウザだけ（スマホに出さない）。(7) 伏せる形（HW-4）は広めで、40桁の16進（コミットの ID）なども `****` になる。(8) 1回の仕事で記録する `report_result` の要望は1件。(9) CLI は足さない（D-289）。(10) 1つの見直しに渡すのは100件まで（残りは次の見直し）。(11) CEO のまとめを外から来た文章として囲む（HW-10）。(12) 社員の要望は、CEO の承認なしで効く組織の提案につながりうる：プロンプトインジェクションを受けた社員が書いた要望を CEO が提案にすると、上限の中なら承認なしで効く（D-236）。オーナーの方針（上限の中は承認なし。セキュリティより道具の管理を先にする）に合わせて仕組みは変えず、見直しの節で「権限を広げる提案（道具・許可・外へ送る操作）は要望の数と理由を見て慎重に」と頼むだけにした（D-287 の6）。要望の見直しから出た提案だけは承認にするか。(13) 「要望」の画面は PC のブラウザだけだが、見直しのタスクの要約（CEO のまとめ）と会話の `send_wish` の引数（120文字ほどの JSON）は、ほかのタスクと同じく、タスクの画面とログ（スマホ・`aicoop logs` からも）に出る。ほかのタスクと同じ扱いとして受け入れた（D-288 の7）。これでよいか | 設計書にない判断・残る心配 |
| HW-13 | 読み直しで直したこと（PR #117） | (1) `list_wishes` を1回呼ぶと、返した範囲によらず渡した要望がすべて見たものになっていた（`limit: 1` で1回読んで終えても60件が見たもの、`offset: 999` の0件でも `read_at`）。返した要望に `wishes.shown_at` を書き、`done` ではそれにだけ `seen_at` を書き、残りは未読に戻すようにした。`shown_at` は版17の表に足した（版17 はまだ main に入っていないので、版を上げずに版17 の形を変えた。このブランチの古い版17 で作った state.db は開き直せない）。(2) `report_result` の要望を書けないと、結果は記録したのに `report_result` がエラーを返していた。ログに書いて「要望は記録できませんでした（結果は記録しました）」と答える（D-284 の6）。(3) 要望を頼まない実行でも `report_result` の定義に `wish` が出ていた。頼み方が `report` の実行だけに出す（`openGateway` の `reportWish`。D-282 の7）。(4) 「（特になし）。」が要望として記録されていた（かっこを外すのが句読点より先だった）。見えない字（U+3164・U+2800 など）だけの文が記録されていた。GitLab の `glpat-`（20文字）が伏せられていなかった（D-283・D-284）。(5) 「CEO のまとめ」の `failed` の書き添えを、読まずに終わったときと、読んだあとで終わらなかったときで分け、一部だけ読んだ `done` には読んだ数と未読に戻した数を出す（D-288 の2）。(6) テストを足した：settle の `timeout`・`done_without_report`・`waiting_limit`（`pending` のまま）、会話でないタスクの `send_wish`、頭が接続先の社員の `send_wish` の頭、`start.ts` のつなぎ（`onWishRecorded`・`onTaskFinished`・1分ごとの見回り。`daemon/wishes-acceptance.test.ts`） | 読み直しの指摘（中1・中2・低1〜低5） |

### 同時に動かすセッションと順番待ち（D-290〜D-299）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| PQ-1 | 決定の番号 | D-290〜D-299 を使った（D-290 3段の上限、D-291 別々の箱、D-292 枠ごとのホーム、D-293 作業フォルダと届けもの、D-294 順番待ちと順番、D-295 CEO の構造の見直し、D-296 CEO の提案と同時の数、D-297 CEO の目的と行ったり来たりさせないこと、D-298 承認アプリ、D-299 state.db と残る心配）。表の頭文字は `PQ-` | 同時に進むほかの PR（D-275〜D-281・D-282〜D-289）と重ねない |
| PQ-2 | 上限の決め方 | スケジューラ（`shared/scheduler.ts` の `pickTasksToStart`）が、`max_concurrent_boxes`（全体）・`groupMaxRuns`（部署）・`memberMaxSessions`（社員。役職の `max_sessions`）・同じ（社員, スレッド）を同時に見る。どれかで頭打ちのタスクは飛ばし、後ろのタスクを先に始める。既定（1・1）では今までどおり部署で1件ずつ。役職 `ceo`・部署 `ceo` の2以上は E-013 | D-290。拒否側のテスト：同じ（社員, スレッド）は同時に動かない・`max_sessions` を超えたら待つ・全体の上限を守る |
| PQ-3 | 箱 | 実行ごとに箱・資格プロキシ・仮の札・道具ゲートのポート・`runtime/<run_id>/` を分ける（今までどおり。同じ部署で同時に動いても1つの箱にまとめない）。`run/types.ts` の `concurrentRuns` で、同じ部署でほかに動いている実行を数える | D-291（D-03 を保つ）。拒否側のテスト：同じ部署の実行 A の仮の札を、B の資格プロキシに送っても本物にならない（box-srt の `proxy.test.ts`、vm の結合テスト） |
| PQ-4 | 枠のホーム | セッションの枠（`sessions.slot`）：枠1は `home/`、枠 k は `home-<k>/`。空いているいちばん小さい枠を使い、同じスレッドの続きは前と同じ枠で動かす（その枠が使われていれば待つ）。会話を消すときは、`home` と実在する `home-<2〜99>` のフォルダ（リンクは数えない）のセッションのファイルを消す。枠は 1〜99 の整数だけ（0・100・1.5 は断る） | D-292。`--resume` は同じホームのファイルを読むため |
| PQ-5 | 作業フォルダと届けもの | `/work` は共有。掃除の隔離は、その部署でほかの実行が動いていれば `state/quarantine/<部署>/<run_id>/` へ名前の付け替えで移す。依頼票の結果・知らせ（SEC-2）・依頼票を終える（SEC-3）・CEO の `read_task_result`（SEC-4）は、今までどおりその部署の箱が1つもないときだけ。届けものが残っている部署では新しい実行を始めない（`drainHostWork`）。記憶の git の「実行の前」の記録は、同じ社員のほかの実行が動いているあいだは飛ばす。「実行のあと」は、社員ごとに記録待ちの印を付け（`memory/pending.ts`）、順番待ちがその社員の実行をすべて外したとき（`onRunEnded`。次の見直しの前）に1回記録する。ブラウザの置き場所 `browser/<task_id>` は、同じ部署のほかの実行が動いていればホストで作らない（箱の中の Playwright MCP が保存するときに作る）。実行に `concurrentRuns` が渡されなければ、ほかの実行が動いているものとして扱う | D-292 の5・D-293 |
| PQ-6 | 順番待ちの数と順番 | 純粋な計算は `shared/queue.ts`（`queueStats`・`queuePositions`・`threadHeads`・`queueReviewReason`）。待ち時間は `max(created_at, retry_at)` から数え、0 で切る。順番は部署ごとに `compareTasks`（優先度・作られた順・ID）。制御サーバーは `queue/queue.ts`。`GET /status` の `queue`、`GET /tasks`・`GET /tasks/{id}`・`POST /tasks` の `queue_position`（`queued` のときだけ）、CEO の `assign_task` と `request_department` の答えの `queue_position` | D-294 |
| PQ-7 | 構造の見直し | 1分ごとの見回り（`daemon/start.ts` の保留の期限の見回りと同じ所）で `reviewQueues` を呼ぶ。見るのは別のスレッドの待ち（`threadHeads`：同じ（社員, スレッド）の前の待ちか、動いている実行の後ろに並んでいるだけのものを除く）。部署（`ceo`・`executives` と、届けもので止めている部署（スケジューラの `heldGroups()`）を除く）か、その社員の数がしきい値以上か、いちばん古い待ちがしきい値以上なら、CEO にトリガー `ceo`・優先度1・スレッド `queue-review-<部署>` のタスクを作る。待ちは `max(created_at, retry_at, 利用枠が明けた時刻, 制御サーバーの起動時刻)` から数え、数のしきい値でも、利用枠が明けた時刻・起動の時刻より前からの待ちは数えない。利用枠が明けた時刻は、止まっていたのを最後に見た時刻（`QueueUsageWatch`。1分ごと）と、記録の再開予定時刻＋1分の遅いほう（state.db には足さない）。目的は部署の `max_runs` で変える（1なら (a) `max_runs` を上げる案・(b) 部署を分ける案・(c) 何もしない、の3つと「効かない手は案にしない」。2以上なら (a)〜(e)）。背景は数だけ（社員や外の人が書いた文を入れない。`context_untrusted: false`）。作らないとき：しきい値の手前（0 の項目は見ない）・見直しのタスクが終わっていない・前の見直し（部署 `ceo` のタスクだけで数える）を作ってから `review_cooldown_hours` のうち・利用枠で止まっている・CEO がいないか動かせない。CEO の `assign_task` は `queue-review-` で始まるスレッドを断る。CEO の `get_status` に `queue`（全体・部署・社員・しきい値。部署と社員に `waiting_threads`。社員は終わった実行の新しい10件の時間の平均と最長） | D-295。拒否側のテスト：しきい値の手前・間のうち・利用枠が明けた直後・再起動の直後・同じスレッドの並び・held では CEO を起こさない。ほかの部署の同じスレッドのタスクで間をずらせない |
| PQ-8 | CEO の案 | 役職の `max_sessions` は承認なしで効く項目に、部署の `max_runs` は部署の上限としてオーナーの承認を待つ項目に入れた（`org/approval.ts`・`org/scope.ts`）。`get_org` と変更の要約に出す。`propose_org_change` の道具の定義（1〜8 の整数）と説明、CEO の「組織の提案」の節にも `max_sessions`（承認なし。`max_runs` を超えた分は効かない）・`max_runs`（承認を待つ）を書いた。`max_concurrent_boxes` と `queue` は CEO の案では変えられない | D-296。拒否側のテスト：部署の `max_runs` を変える案は承認を待つ |
| PQ-9 | CEO の指示 | 雛形の `roles/ceo.md` の頭に「会社全体の構造の安定と、目的の達成を何より優先する」、「仕事を振る」に構造を順番待ちが続くときだけ変え、行ったり来たりさせない1行を足した。D-206（company.md と合わせて1000字以内）に収めるため、自動で付く指示と重なる行（「承認・資格・設定の変更はできない…」など）を削った（いまは987字）。自動で付く指示（`shared/prompt.ts` の `ceoQueueRules`）に「## 順番待ちと構造の見直し」を足した（`get_status` を持つ CEO だけ） | D-297。**すでにある会社の `prompts/roles/ceo.md` は書き換えない**（自動で付く指示には入る） |
| PQ-10 | 同時の数と順番待ちの設定の画面 | `GET /queue-settings`・`POST /queue-settings/changes`（`api/routes/queue-settings.ts`・`queue/settings-service.ts`）。本文は変える値だけ（1つ以上）で、知らないキー・範囲の外・数でない値は 400、いまのファイルと同じなら 400。`aicoop.yaml` の `daemon.max_concurrent_boxes` と `queue.*` の値の文字だけを書き換え、ないキーは表の最後にコメントを添えて足し、表がなければファイルの終わりに足す。1行の表（中身のある `queue: {…}`）・数でない値は書き換えない（422）。CRLF のファイルには CRLF で足す。書いたあとで読み直して確かめる。範囲と既定は `shared/api-queue.ts` の `QUEUE_SETTING_LIMITS`（設定のスキーマも使う）。#116 の依頼の上限（5.14 の4の9）が先に入ったので、この欄は 5.14 の4の10 にした | D-298 |
| PQ-11 | 承認アプリ | 組織の画面の役職のフォームに「同時に動かせるセッションの数（1〜8）」、部署のフォームに「部署で同時に動かす数（1〜8）」（`ceo` には出さない）、詳細に「同時に n」。設定の画面に「同時に動かす数と順番待ち」（`components/QueueSettings.tsx`。変えた値だけを送る）。稼働状況に「順番待ち」（待ちか動いているもののある部署の行と、待ちのある社員の行。記号は使わず点と言葉）。タスクの画面の状態に「順番待ち（n番目）」。`?mock` に見本を置いた | D-298、D-191〜D-195・D-200〜D-203 |
| PQ-12 | 部署の中の依頼の文（#116 との合わせ） | D-275 の7 の「いまは、あなたのこの実行が終わってから」は、部署の `max_runs` が1のときだけ書く。2以上なら「この部署は同時に n つまで動かせます。空きがなければ順番待ちで待ちます」（実行の指示の「連絡できる相手」と `request_department` の返事）。道具の説明は「同時に動かす数が1の部署では、あなたのこの実行が終わってから」にした | D-294 の6・SG-13 |
| PQ-13 | state.db | `sessions.slot`（INTEGER・既定1・1以上）を足した。版18（`MIGRATIONS` の最後の項目。版17 は先にマージされた PR #117 の `wishes`・`wish_reviews`）。`open.test.ts` の slot の移行のテストは、`STATE_DB_VERSION - 1` ではなく slot の移行の位置で切る | D-299 |
| PQ-14 | まだ確かめていないこと | 本物の Claude Code が、同時に動く実行で作業フォルダを分けて使うこと。CEO が「順番待ちと構造の見直し」を読んで、部署の `max_runs` に合った手を選ぶこと。2つの箱を同時に動かす vm・srt の結合テストは足したが、本物の claude は動かしていない。承認アプリの見え方（テストは happy-dom だけ） | この作業の決まり（本物の資格に触れるコマンドは動かさない） |
| PQ-15 | オーナーに確かめること | (1) 同時のセッションの数は役職ごとだけで、社員ごとには上書きしない（変えたい社員は役職を分ける）。(2) 見直しのしきい値の既定を、待ち5件・いちばん古い待ち120分・間24時間にした。(3) 同時に動く実行は `/work` を共有し、指示で「同じファイルを同時に書き換えない・スレッドごとに `git worktree`」と書くだけ（強制はしない）。(4) 掃除の隔離の行き先が、ひとりのときは作業フォルダの `.aicoop-quarantine/`、ほかの実行が動いているときは `state/quarantine/<部署>/<run_id>/` の2か所になる。(5) 依頼票の結果を届ける・終える・CEO の `read_task_result` は、部署の箱が1つもないときだけなので、部署がずっと忙しいと遅れる（`read_task_result` は断られることがある）。届けものが残る部署では新しい実行を始めないので、詰まりはしない。(6) 行ったり来たりの歯止めは、間（`review_cooldown_hours`。前の見直しは部署 `ceo` のタスクだけで数え、CEO の `assign_task` は `queue-review-` のスレッドを断る）と指示だけで、「前に下げたものを上げるには承認」のような決まりは足していない。(7) `home-<k>/` は `max_sessions` を下げても消さない（会話を消すときはそこも探す）。(8) CEO の同時の数は1に固定（2以上は E-013）。(9) 役員室（`executives`）の `max_runs` も書けるが、CEO の案では変えられない。(10) 順番は部署ごとの目安（前のタスクが社員の上限・同じスレッドで待つと、後ろが先に始まる）。(11) すでにある会社の `prompts/roles/ceo.md` は書き換えない。CEO の目的の1行は、自動で付く指示には入るが、やり方の md に入れたいなら、オーナーが足す。(12) 雛形の ceo.md は、1000字に収めるために、自動で付く指示と重なる行を削った。(13) state.db の版の数（PQ-13。#117 の版17 のあとの版18）。(14) 同時の数を上げると、利用枠を早く使い、メモリを多く使う（`max_concurrent_boxes` × いちばん大きい `memory_mib`）。(15) 見直しの待ちは、利用枠が明けた時刻・制御サーバーの起動時刻より前からは数えない。数のしきい値でも、その前から待っているものは数えない（明けた直後・再起動の直後に一斉に起こさない。その待ちが減らずに続けば、時間のしきい値（既定120分）で頼む。時間のしきい値を 0 にした会社では、その前からの待ちだけでは頼まない）。(16) 利用枠が明けた時刻は state.db に足さず、制御サーバーが止まっていたのを最後に見た時刻（1分ごと）と、記録の再開予定時刻＋1分の遅いほうにした。(17) `max_runs` が1の部署でも見直しのタスクは頼み、選べる手を「`max_runs` を上げる案・部署を分ける案・何もしない」の3つにした（承認なしの手は案にしないよう指示に書く。仕組みで断ってはいない）。(18) 記憶の「実行のあと」の記録は、同じ社員の実行が重なったら、最後の実行が終わったときに1つの記録にまとめる（記録の説明に、まとめた実行の ID を並べる）。(19) 同じ部署のほかの実行が動いているあいだ、ブラウザの置き場所 `browser/<task_id>` は箱の中の Playwright MCP が保存のときに作る（制御サーバーのリンクの確かめはしない。境界は箱） | 設計書にない判断・残る心配 |

### スレッドごとの作業ツリー（D-300〜D-309）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| WT-1 | 決定の番号 | D-300〜D-309 を使った（D-300 目的と単位、D-301 場所・名前・リポジトリの見つけ方、D-302 箱の中の台本、D-303 伝え方、D-304 合わせ方、D-305 合わせられなかったとき、D-306 片付け、D-307 部署ごとに切る、D-308 トリガー `merge` と記録、D-309 費用と残る心配）。state.db の版は変えない（版18 のまま）。表の頭文字は `WT-` | 同時に進むほかの PR（D-310〜）と重ねない |
| WT-2 | 台本 | `daemon/src/run/worktree.sh`（POSIX の sh。dash・busybox の ash・bash で動く形）を `run/worktrees.ts` が読み、`/bin/sh -c <台本> aicoop-worktree prepare\|finish` でその実行の箱の中で動かす。値は環境変数 `AICOOP_WT_WORK`・`_MEMBER`・`_KEY`・`_RUN`・`_ONESHOT`・`_SWEEP`。出力は `run/worktree-output.ts` で形を確かめて読む。鍵・ブランチ・リポジトリのパスの形は `shared/worktree.ts`、指示の節は `shared/prompt.ts` の `worktreeSection` | D-302。テスト：`worktree-script.test.ts`（本物の sh と git で、作る・続けて使う・進める・壊れたものを移す・合わせる・衝突・共有のツリーの状態・毎回新しいスレッド・片付け・フックを動かさない・形の違う値を断る）、`execute-worktrees.test.ts`（偽の箱で、順番・指示・合わせ直しのタスク・取り消し・時間切れ、偽の箱の中で本物の台本を動かして2つのスレッドを同時に） |
| WT-3 | srt の箱のドライバー | `claude` のほかに、`["/bin/sh","-c",<空でない台本>,"aicoop-worktree","prepare"\|"finish"]`（5つちょうど）だけを動かす。断るときの文は「srt の箱で動かせるのは claude と作業ツリーの台本だけです」 | D-302 の2。拒否側のテスト：`sh -c` の別の形・引数の多い少ない・3つ目の印や4つ目が違う・`/bin/bash`・`-e`・NUL |
| WT-4 | 1つずつ動かす | 制御サーバーの中で、作業フォルダ（ホストのパス）ごとに順番を取る（`WORKTREE_SERIAL`）。待っているあいだに取り消し・停止が来たら、順番を返して台本を動かさない。台本の時間切れ・止めるときは `box.kill()`（台本のあいだは Claude Code は動いていない） | D-302 の6・7 |
| WT-5 | 設計書にない細かい判断 | (1) 台本の git には、D-302 の4 のほかに `-c maintenance.auto=false -c core.pager=cat -c commit.gpgsign=false -c merge.ff=true` も付けた（社員が書いた `~/.gitconfig` の署名・`merge.ff=only` で、自動のコミットと合わせが止まらないように）。(2) リポジトリのパスの区切りは `-` でも始まらない（git の引数と取り違えない）。(3) 作業ツリーのフォルダが消えてブランチだけ残っていたら、そのブランチで作り直し、上流にないコミット・変更があれば `created` ではなく `ahead`・`dirty` と伝える。(4) 実行の前の台本の結果を読めなかった実行では、終わりの台本を動かさない（片付けもしない）。(5) 片付けの候補は、名前の順に10個。「使ったセッション」は `last_used_at` が `max_idle_days` の中のもの。(6) 監査ログ `worktree.merge` は、合わせたリポジトリも片付けもない（作業フォルダに git のリポジトリがない）ときは書かない。(7) 実行の記録の行は `{"type":"aicoop_worktrees","phase","ok","reason"?,"repos","skipped"・"unsplit"（prepare）か "swept"・"merge_task"（finish）,"stderr_lines"}`。`reason` は `stopped`・`start_failed`・`timeout`・`no_done`・`nogit`。(8) 合わせ直しのタスクの重なりは、順番待ち（`queued`）のものだけを見る（同じスレッドのタスクは同時に動かないので足りる）。(9) 合わせ直しのタスクを作ったことは `onTaskCreated` でスケジューラに知らせる。(10) 台本は読み込むときに改行を LF にそろえる | 設計書に書いていない、実装の細かいところ |
| WT-6 | srt の箱と、まだ確かめていないこと | srt の箱は、CI の srt-integration ジョブ（`execute-srt.integration.test.ts`）で、本物の sandbox-runtime の中で本物の台本と git を動かし、作る・自動のコミット・共有のブランチへ合わせることを確かめる。sandbox-runtime（0.0.83）は、作業ディレクトリ（`/work` のホストのパス）の直下のリポジトリの `.git/config`・`.git/hooks` への書き込みを、こちらの設定と関係なく断る（その1つ下のリポジトリは断らない）。そのため srt の箱の直下のリポジトリでは、作業ツリーのブランチに上流が入らず、合わせる先はそのとき共有のツリーでチェックアウトしているブランチになる（D-304 の (c)。共有のツリーのブランチを切り替えたことは `main_moved` で気づけない）。sandbox-runtime の `allowGitConfig` は使わない（社員が `.git/config` に `core.hooksPath`・`core.fsmonitor` を書けると、ホストで git を動かしたオーナーにそれが効くため）。まだ確かめていないこと：vm の箱（Gondolin のイメージの busybox と git の版）で本物の台本を動かすこと（vm の結合テストは足していない）。本物の Claude Code が、指示どおり作業ツリーに `cd` して作業すること。承認アプリの見え方（テストは happy-dom だけ） | 箱のテストは Windows では動かない。本物の資格に触れるコマンドは動かさない |
| WT-7 | オーナーに確かめること | (1) 共有のブランチにじかに合わせる代わりに、GitHub に push して Pull Request にする形は入れていない（要るなら別の決定で）。(2) 合わせたあとも作業ツリーと依存を残す（ディスクを使う）。片付けは、使わなくなったスレッドの、きれいで合わせ済みのものだけ。(3) 毎回新しいスレッドの作業ツリーは、台本が取り消し・停止で途中で止まると残り、仕事があればオーナーが `.worktrees/` を見て片付ける（D-309 の6。時間切れ・`done` がないときは合わせ直しのタスクを作るようにした。WT-8）。(4) 合わせ直しのタスクの優先度は2（`on_hold_resolved` と同じ）。(5) CEO も `worktrees` を変える案を出せる（オーナーの承認を待つ）。(6) 自動のコミットは `--no-verify` で、変更が1000を超えるとしない。(7) 合わせる先は作ったときの共有のブランチ（上流）。共有のツリーを別のブランチに切り替えると `main_moved` で合わせず、合わせ直しのタスクになる。ただし srt の箱の、作業フォルダの直下のリポジトリでは上流が入らないので、切り替えたあとのブランチに合わせる（WT-6）。(8) 共有のツリーの状態（`main_*`）でも合わせ直しのタスクを作り、それでも合わせられなければ `failed` でオーナーに知らせる。(9) 1回の台本は5分まで、片付けは1回10個まで。(10) `worktrees` の既定は `true` なので、この変更が入ると、`max_runs` が2以上の部署では作業ツリーを使い始める（同じスレッドの最初の実行で依存の入れ直しが要る）。(11) git の設定にフィルター・merge ドライバー・diff のコマンド・設定の読み込み（`include`）があるリポジトリ、いちばん上の `.gitattributes` でフィルターを使うリポジトリ（Git LFS など）は分けず、今までどおり共有のツリーで作業する（D-302 の9）。そのようなリポジトリを `max_runs` が2以上の部署で使うと、同時に書き換え合いうる。(12) 終わりの台本の結果を読めなかったとき（時間切れなど）は、合わせられたか分からなくても合わせ直しのタスクを作る（利用枠を使う。D-305 の7） | 設計書にない判断・残る心配 |
| WT-8 | PR #121 のレビュー（中4件）の直し | (中1) 片付け（`worktree.sh` の `sweep_one`）は、作業ツリーがスレッドのブランチにいる（`symbolic-ref -q --short HEAD` が `aicoop/<社員>/<鍵>`）ときだけ消す。detached HEAD なら残す（そこにしかないコミットが reflog ごと消えないように）。(中2) 片付けの候補の元を、`prepare` の台本が箱の中で出す `present	<社員ID>/<鍵>` の行（`list_present`。100まで。リンク・`.` で始まるもの・形の違う名前・自分は出さず、`.worktrees` そのものがリンクなら何も出さない）にした。制御サーバーは `worktree-output.ts` で形を確かめ、`worktrees.ts` の `selectSweep`（ファイルを読まない純粋な関数）で終わっていないタスク・最近のセッションを除いて選ぶ。ホストで `.worktrees` を読む `sweepCandidates` は消した。(中3) 台本の `risky`：`git config --get-regexp` で `filter.*.clean・smudge・process`・`merge.*.driver`・`diff.*.textconv・command`・`diff.external`・`include.path`・`includeIf.*.path` を探し（見つかった・読めない（終わりの値が1でない）ならあるとみなす）、いちばん上の `.gitattributes` と共通の git フォルダの `info/attributes` に `filter=` があるか（リンクならあるとみなす）を見る。`prepare` は共有のツリーと（あれば）作業ツリーで、`finish` は合わせる前と片付けの前に、リポジトリと作業ツリーの両方で見る。新しい値 `unsafe_config`（`skip` の理由・`merge` の結果。`shared/worktree.ts`）と、指示・合わせ直しのタスクの文を足した。`g()` に `-c core.attributesFile=/dev/null -c merge.verifySignatures=false -c submodule.recurse=false`、環境変数に `GIT_CONFIG_NOSYSTEM=1`・`GIT_CONFIG_GLOBAL=/dev/null`・`GIT_ATTR_NOSYSTEM=1` を足し、`GIT_CONFIG_PARAMETERS`・`GIT_CONFIG_COUNT`・`GIT_EXTERNAL_DIFF`・`GIT_ATTR_SOURCE` などを消す。`git diff` に `--no-ext-diff --no-textconv`、`status`・`diff` に `--ignore-submodules=all`。(中4) `execute.ts` の `#finishUnreadable`：終わりの台本の結果を読めなかったら、取り消し・停止（`stopped`）でなければ合わせ直しのタスクを作り（背景は `mergeTaskContext` の `failure`）、`merge` のタスクなら `failed`（`mergeUnreadableText`）にする。監査ログ `worktree.merge` に `failure` を書き（`shared/audit.ts`）、実行の記録の行に `merge_task` を足す。テスト：`worktree-script.test.ts`（detached を残す・設定ごとに分けない・LFS の属性・`~/.gitconfig` のフィルターが効かない・`present`・`.worktrees` のリンク・実行のあいだに書かれた設定）、`worktree-output.test.ts`、`worktrees.test.ts`（`selectSweep`・文）、`execute-worktrees.test.ts`（`present` から選ぶ・ホストのリンクを辿らない・時間切れ・`done` なし・`merge` のタスクは `failed`・取り消し）、`prompt-worktree.test.ts` | D-302 の4・9、D-304 の (1)、D-305 の7、D-306 の3、D-309 の3・6 |
| WT-9 | PR #121 のレビュー（低3件）の直し | (低5) 共有のツリーの状態（`main_detached`・`main_moved`・`main_busy`・`main_locked`・`main_diverged`・`main_dirty`）とコマンドを動かす設定（`unsafe_config`）は、合わせ直しのタスクにしない（`shared` の `isWorktreeOwnerStatus`）。合わせ直しのタスクの背景・失敗の理由には、社員が手当てできるものだけを書く。監査ログ `worktree.merge` に `needs_owner: true` を書き、PC への通知（`notify/watch.ts`）で「作業ツリーを共有のブランチに合わせられず、あなたの手当てが要るものが N 件あります」と知らせる（印は `<社員>/<鍵>|<リポジトリ>:<結果>,...`。同じスレッドの同じ結果のくり返しは1つ。制御サーバーが書いたもの（actor `system`）だけを数える）。合わせ直しのタスクで残ったのがオーナーのものだけなら `failed` にしない。重なりの確かめは、終わっていない状態（`queued`・`starting`・`running`・`waiting_limit`・`blocked_host_tool`）をすべて見る（D-305 の3・8）。(低6) srt の箱のドライバーは、台本の中身の SHA-256 が `shared` の `WORKTREE_SCRIPT_SHA256` と一致するときだけ動かす。テスト用の `worktreeScriptSha256` で差し替えられるが、形が SHA-256 でなければ、どの台本も動かさない。daemon の `worktrees.test.ts` で、`WORKTREE_SCRIPT`（改行を LF にそろえたもの）の SHA-256 と一致することを確かめる（D-302 の2）。(低7) 手順 (f) の失敗を分ける：git のロックのファイル（`index.lock`・`HEAD.lock`・合わせる先のブランチの `.lock`・`packed-refs.lock`）があれば `main_locked`、合わせる先のブランチが作業ツリーのブランチに含まれなければ `main_diverged`、それ以外は `main_dirty`、`merge-base` が動かなければ `error`。ロックのファイルは、古くても消さない（D-304 の1の(f)・4） | PR #121 のレビューの低5〜7。決定の番号は足さず、D-302・D-304・D-305・D-309 に追記した。ロックを時間で消さないのは、箱の中からはホストのオーナーの git・ほかの箱の git が動いているかが見えず、`git commit` の編集画面のあいだも `index.lock` が残るため |
| WT-10 | オーナーに確かめること（低3件） | (1) オーナーの手当てが要る合わせは、PC への通知と監査ログの画面だけで知らせ、承認アプリのホームの対応待ちには出していない（API と画面の種類が増えるため）。足すか（→ D-335 で、ホームの対応待ちと「決めること」に出した）。(2) `unsafe_config`（コマンドを動かす git の設定）も、社員が消さない決まりなので、オーナーのものにした（前は合わせ直しのタスクで「消さずに報告して」と頼んでいたが、毎回 failed になるだけだった）。(3) 古いロックのファイルは台本が消さない。オーナーがほかの git が動いていないことを確かめて消す（`main_locked` の通知で気づく）。一定時間より古いものを消す形にするか。(4) オーナーが共有のツリーを直したあとは、そのスレッドの次の実行の終わりに合わせる。もう動かないスレッドは、オーナーが作業ツリーのブランチ（`aicoop/<社員>/<鍵>`）を手で合わせる。「いま合わせる」のボタンを足すか | オーナーの手間（知らせ方・手で直すこと）に関わるので、決めた形で入れたうえで確かめる |

### Web を読む先をサイトの名前で絞る（D-310〜D-315）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| WR-1 | 決定の番号 | D-310〜D-315 を使った（D-310 調べと方針、D-311 Web の操作の宛先は名前の形だけ、D-312 要約と画面に宛先を出す、D-313 W-002 は出し続けて宛先を添える、D-314 CEO への説明、D-315 組織の画面の欄）。レビューの直しで D-316〜D-319 も使った（D-316 公開サフィックスを下に持つ名前・ワイルドカード DNS、D-317 今ある設定は W-006、D-318 空の一覧、D-319 届く宛先だけの文と CEO への説明の訂正）。state.db は変えていない。表の頭文字は `WR-` | 同時に進む PR（D-300〜D-309・state.db の版19）と重ねない |
| WR-2 | 欠けていたところ | 判定（`permission.ts` の `evaluateRequest`）は、もとからどの操作の `params.host` も照合していた（`permission.test.ts` に web.read の host のテストもあった）。資格プロキシ（`proxy/decide.ts` の `createProxyHandler`。vm・srt・ブラウザで同じ）にも足りないところはなく、`decide.test.ts` に「web.read を host で絞った社員は、そのサイトの GET・HEAD・OPTIONS だけが通り、ほかは 403（not_allowed）」を足して確かめた。組織の画面の許可の欄にも、どの操作にも宛先のホストの欄があった（D-230 の2）。欠けていたのは CEO への説明（`gateway/org-tools.ts` の `params`・`get_org`・`tools` の説明と、`prompt.ts` の組織の提案の節）だけで、ほかに、`web.read` の `host` に `*`・`*.com` を書くと「制限なし」が出ないまま実はどこでも読める穴（D-311）と、要約と W-002 の文に宛先が出ないこと（D-312・D-313）があった | D-310 |
| WR-3 | 名前の形の判定 | `service.ts` に `requiresNamedHost(service, op)`（`host_limited` か `hosts` に `*`）と、`CompiledOperation.hostNamed` を足した。設定の検証（`checkPermissionItem`）・一時権限の申請（`holds/access.ts`）・`GET /org` と `get_org` の `host_named`・承認アプリのフォームが同じ印を使う。名前の形は今までの `isNamedHostGlob`（tldts の公開サフィックスを含む）。承認アプリは公開サフィックスを持たないので、`*.go.jp` は制御サーバーの E-013 で断る（D-227 の3 と同じ） | D-311 |
| WR-4 | 要約の文 | `permission.ts` に `hostScopeText`（`isHostNameBound` のときだけ「a・b」。一覧が2つ以上なら、どの一覧の項目も、ほかのすべての一覧の中に収まるものだけ（`hostGlobWithin`：具体的な名前は glob に一致すれば、`*.x` は同じものか上の `*.y` か `*` があれば収まる。途中に `*` のある glob との組で決められなければ残し、届く宛先を隠さない。出すのは名前の形だけ）。1つも残らなければ「なし（どのホストにも届かない）」。「かつ」はやめた。D-319。再レビューの低A）を足し、`org/summary.ts` の `describePermission` で「web.read（外へ送る操作。宛先：www.boj.or.jp・api.gdeltproject.org）」の形にした。役職の allow に入る項目の「制限のない … が入ります」は、`params` があるので今までどおり出ない。部署の上限に制限のない `web.read` を足す案には、今までどおり「部署「x」の上限（ceiling）に、制限のない web.read が入ります」が出る | D-312 |
| WR-5 | W-002 の文 | `validate.ts` の `checkExfiltration` で、外へ送れる操作の名前を「web.read（宛先：a・b）」にした（同じ操作の許可がどれも宛先を名前で絞っているときだけ。複数の許可は「または」でつなぐ）。W-002 を出すかどうかは変えていない | D-313 |
| WR-6 | 承認アプリ | 許可の欄の `web.read` の行の宛先のホストの欄の文と見本（`www.example.com`）を変え、送る前に名前の形を確かめる（`lib/org.ts` の `permissionItems`）。許可のパラメーターの `host` を「宛先のホスト」と出す（`permissionItemText`・`effectiveParamsText`）。見た目の部品は今までのまま（新しい部品・色は足していない） | D-312・D-315 |
| WR-7 | 前の版から上げるとき | `web.read` の `host` に名前の形でない値（`*`・`*.go.jp`・`*.amazonaws.com`・IP など）を書いた設定は、読み直しで W-006 になって起動し、その許可は組織の画面と要約で「制限なし」と出る（D-317）。`web.send` の `host` に `*.amazonaws.com`・`*.windows.net`・`*.nip.io` などを書いた設定は、名前の形の決まりが広がったので E-013（修理モード）になる（D-316 の4）。どの操作でも `host: []` を書いた設定は E-013（D-318）。上げる前に承認を待っていた CEO の案で、宛先を名前で絞った許可が増えるものは、承認のときに作り直した要約の文が変わるので `stale` になる（出し直せば通る） | D-311・D-312・D-316〜D-318 |
| WR-8 | 残したこと | (1) CEO が今ある `web.read` を宛先で絞る（狭める）案も、D-240 の6（外へ送る操作の送り先（`params`）を変える）で承認を待つ。glob の広さを比べられないので、狭める向きだけを承認なしにはしていない。(2) `web` 以外のサービスで `host` に `*` を書いた許可は、今までどおり「制限なし」と出ない（宛先はもとからそのサービスの `hosts` の中）。(3) 本物の Claude Code の CEO が、新しい説明を読んで宛先を絞った案を出すかは確かめていない（テストは偽の CEO） | この作業の範囲 |
| WR-9 | オーナーに確かめること | (1) 宛先を名前で絞った `web.read` でも W-002 を出し続け、文に宛先を添えるだけにした（絞った宛先へは URL で送れるため。D-313）。宛先を絞ったら W-002 を出さない・別の弱い警告にするか。(2) 読む先にも、送り先と同じ公開サフィックスの決まりを当てた（`*.go.jp`・`*.lg.jp` は書けず、`www.e-stat.go.jp` のように1つずつ書く）。読むだけなら `*.go.jp` を許すか。(3) 今ある設定の `web.read` の名前の形でない `host` は、W-006 で起動して「制限なし」と見せ、新しい入力だけ断る形にした（D-317）。この形でよいか（`web.send` の形の誤りは今までどおり E-013。上げたときに `*.amazonaws.com` などを書いた `web.send` の会社は修理モードになる。WR-7）。(4) CEO が今の `web.read` を宛先で狭める案も承認を待つ（WR-8 の1）。狭める向きは承認なしにするか。(5) ワイルドカード DNS とこの PC に引ける名前は `nip.io`・`sslip.io`・`xip.io`・`traefik.me`・`lvh.me`・`localtest.me`・`localhost` の固定の一覧だけを断る（D-316 の3）。足したいサービスがあるか。一覧にない同じ仕組みのサービスや、持ち主が下の名前を自由に作れるドメインの `*.` は、名前の形の判定では見分けられない。(6) 設定の画面のファイルの編集では、W-006 を新しく書き足す変更を 422 で断る（D-317 の6）。今ある W-006 を別の役職・部署へ移すのも「新しく書き足す」として断る。今ある設定の W-006 を直さずに残すこと自体は、今までどおりできる。この形でよいか。(7) tldts の中のファイルを読めないとき、`*.` の形をすべて断る（D-316 の2）。そのときは警告のログを出していない（判定の部品は `shared` でログを持たない）。起動のときに知らせるか | 設計書にない判断・残る心配 |
| WR-10 | 公開サフィックスを下に持つ名前（レビューの中1） | `public-suffix.ts` を足した。tldts（7.6.5 に固定）の中の規則の木（`tldts/dist/cjs/src/data/trie.js`）を初めて判定するときに `createRequire` で読み込んで1回たどり、子のある名前（ICANN・私的の両方。いま約1350）を集合にする。`isNamedHostGlob` は `*.<名前>` の名前がその集合にあれば名前の形でないとする。静的には import しない：読み込めない・木の形が思ったものでない（配列と数の形、辺の番号、`com`・`amazonaws.com` などが見つからない）ときは、例外で起動を止めず、どの名前も「下に規則がある」として `*.` の形をすべて断る（再レビューの低B。`public-suffix.test.ts` で `node:module` を差し替えて確かめる）。tldts の公開の API に規則の一覧がないので、版を固定した中のファイルを読む（版を上げたら `public-suffix.test.ts`・`service.test.ts` で確かめる） | D-316 |
| WR-11 | 今ある設定と新しい入力の分け方（レビューの低2・低4） | 設定の検証（`checkPermissionItem`）は、`web.read` の読めるが名前の形でない `host` を W-006 にし、`host: []` はどの操作でも E-013 にした。新しい入力は、組織の変更では `checkOrgScope` の最後に `checkPermissionHosts`（変更に書いた `ceiling`・`allow` の項目だけを見る）を足し、一時権限の申請は `parseParams` で空の一覧を断る。文は `namedHostProblem`（`service.ts`）で揃えた。`permissionView` は、`web.read` の宛先が名前で絞られていなければ `unrestricted: true` にする。再レビューの低C：`warningsForMember`（`org/view.ts`）に W-006（その社員の役職の `allow` と部署の `ceiling` の分）を足した。設定の画面のファイルの編集は、`settings/service.ts` の `checkOverlay`（変更を作るときと署名のときの両方）で、いまの設定と変えたあとの設定の W-006 を「ファイル・並びの番号を除いた path・文（操作と値）」ごとに数え、増えた分を E-013 にして 422 で断る（`addedLooseHosts`） | D-317・D-318 |

### 決めること（D-330〜D-339）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| OD-1 | 決定の番号 | D-330〜D-339 を使った（D-330 画面と並べるもの、D-331 並び、D-332 行の中身、D-333 行から決める、D-334 作業ツリーの手当ての一覧、D-335 ホームの対応待ち、D-336 スマホ、D-337 ナビゲーションと件数、D-338 会話の質問は入れない、D-339 残る心配）。state.db は変えていない。表の頭文字は `OD-` | 同時に進む組織の図（D-320〜D-329）と重ねない |
| OD-2 | タブの形 | 新しいタブは足さず、承認待ち（`#/pending`）を「決めること」に改めた。上のナビゲーションの名前と件数、サイドバーの「あなたの判断待ち」を「決めること」（押すと `#/pending`）にし、「そのほか」の「承認待ち」を外した。部長のレビュー待ちの欄は外した（ホームの「待っているだけ」に出る）。最近決めたものは、たたんで出す（開いたときに読む） | 同じものを指すタブを2つにしない（D-337） |
| OD-3 | 並べないもの | 要望の見直しのまとめ（D-288）とキューの見直し（D-295）は、オーナーの決定を待って止まるものではない（CEO のまとめ・提案は、組織の提案として来れば並ぶ）ので並べない。うまく終わらなかったタスク・道具待ち・設定の警告・会社の名前・GitHub・箱のイメージは、ホームの対応待ちのまま | D-330 の3 |
| OD-4 | 作業ツリーの手当て | 監査ログ `worktree.merge` から読む `GET /decisions/worktrees` を足した（読むだけ。承認アプリのセッションだけ、Bearer は 401）。（社員, スレッド, リポジトリ）ごとの最後の結果で決めるので、あとで合わせられれば消える。ホームの対応待ちにも出し、「確認した」はこの端末に7日覚える（`createSeenStore` に `wt-<seq>` の形を足した） | D-334・D-335 |
| OD-5 | 確かめていないこと | 本物の Edge とスマホでの見え方、行からの承認（パスキーあり・なし）、本物の daemon の監査ログからの作業ツリーの行 | テストは偽の API |
| OD-6 | オーナーに確かめること | (1) 会話の中で社員・CEO がオーナーに聞いたことは、決まった状態がないので入れていない（D-338）。入れるなら「オーナーに聞く」道具と state.db の状態を足すか。(2) 元のリクエストを確かめる決まりのない保留（PR のマージ・一時権限）は、行から要約だけを見て承認できる（窓には要約の全体を出す。D-333・D-339 の3）。詳細の画面でだけ承認する形にするか。(3) Claude のログインが切れたことは、準備の確認を読み直すまで出ない（アプリを開いたとき・ホームと決めることを開いたとき。D-337 の4・D-339 の2）。制御サーバーから知らせる道を足すか。(4) 作業ツリーの行は、共有のツリーを直しても、そのスレッドが次に動くまで消えない（「確認した」か7日。D-339 の1）。WT-10 の4 の「いま合わせる」のボタンを足すか。(5) 部長のレビュー待ちの欄を外した（ホームの「待っているだけ」で見られる）。決めることにも残すか。(6) `GET /decisions/worktrees` は CLI の Bearer で呼べない（CLI は `aicoop audit` で読める）。CLI にも出すか | 設計書にない判断・残る心配 |
| OD-7 | PR #124 のレビューの低3〜低7 | (低3) 作業ツリーの行の「確認した」は、スマホ（中継）では出さない（`WorktreeRow.tsx`。タスクを開くだけ）。(低4) 決めることの画面で、作業ツリーの手当てを読めなかった知らせは、届かない（`offline`）ときは出さない（上の「最新でない」と重ねない）。(低5) 50件より多いときは新しい50件を古い順に返し、返さなかった数を `omitted` で返して「ほかに n 件」と書く（`omitted` のない前の版の応答は 0）。(低6) サイドバーの「あなたの対応待ち」は、決めることに数えたもの（作業ツリーの手当て、ログイン・資格だけが残る準備）を除いて数える（`lib/decisions.ts` の `actOutsideDecisions`）。準備の確認を読めていないときとスマホは今までどおり数える。(低7) 監査ログに索引は足さず（state.db の版が要る）、`createWorktreeAttention` で結果を30秒控える（時計が戻ったら読み直す）。受け入れは `decisions/worktrees.test.ts`・`lib/decisions.test.ts`・`screens/PendingScreen.test.tsx`・`components/Desk.test.tsx` | D-334 の5・6、D-336、D-337 の6 |

### 起動したら承認アプリを開く（D-340〜D-344）

オーナーの依頼（2026-12-10）：「AIcoop が起動したら、ブラウザ（Chrome など）で localhost のアプリが自動で開いてほしい」。細部（下の表）は実装で決めたので、オーナーに確かめる。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| OS-1 | 決定の番号 | D-340〜D-344 を使った（D-340 いつ・何を開くか、D-341 設定と `--no-open`、D-342 ブラウザの開き方、D-343 設定の画面、D-344 残る心配）。state.db は変えない | — |
| OS-2 | 開くところ | `cli/src/commands/start.ts` の `startOnce` の最後（`openAfterStart`）。制御サーバーを起こしたときだけで、すでに動いていれば開かない。`--autostart` も同じ道を通るので、ログオン時の自動起動のタスク（`install.ps1`）は入れ直さなくてよい（`aicoop` を新しくするだけ） | D-340 の1・2・7 |
| OS-3 | 開く URL | `aicoop open` の URL の決め方を `cli/src/app-url.ts`（`appEntryUrl`）に移し、`open` と `start` で使う。パスキーなしならトークンの `/app/#/local-login?token=…`、パスキーが要る設定で有効な端末があれば `/app/`、なければ開かず「スタートメニューの「AIcoop」か aicoop open で、この PC の端末を登録してください」。開くコマンドがなければトークンを受け取らない（`canOpenBrowser`）。標準出力・`autostart.log` に出すのは `/app/` だけ | D-340 の3〜6 |
| OS-4 | 設定 | `aicoop.yaml` の `approver.open_on_start`（既定 `true`。`shared/src/config/schema.ts`）。雛形（`templates/aicoop.yaml`）にも説明つきで足した。修理モードは `openOnStartInRepair`（`false` と書いてあるときだけ開かない）。`aicoop start --no-open` | D-341 |
| OS-5 | ブラウザの開き方 | `cli/src/browser.ts`：`isOpenableAppUrl`（`^http://localhost:<1〜65535>/app/[A-Za-z0-9/#?=._~-]*$`）を通った URL だけを、どの OS のコマンドにも渡す。WSL は `wslview`、なければ `cmd.exe /d /c start <URL>`（`which("cmd.exe")` か `/mnt/c/Windows/System32/cmd.exe`。`cwd` は cmd.exe のフォルダ、`WSL_INTEROP` は `main.ts` の `wslInteropEnv` で替える）。Linux の `xdg-open` は `DISPLAY`・`WAYLAND_DISPLAY` があるときだけ。`aicoop open` も同じ（WSL で wslview がないと開けなかったのが開けるようになる）。`CliDeps` に `isFile` と、`launchDetached` の `cwd`・`windowsInterop` を足した | D-342。拒否側のテスト（`browser.test.ts`）：ほかのホスト・127.0.0.1・https・ポート 0／65536／先頭0・`&`・`%`・引用符・空白・改行・CR・`^`・括弧・`!`・`\|`・`<`・`>`・`$`・`;`・全角などは、どのコマンドにも渡さない |
| OS-6 | 設定の画面 | `GET /launch-settings`・`POST /launch-settings/changes`（`daemon/src/settings/launch-settings.ts`・`api/routes/launch-settings.ts`）。書き換えは `upsertYamlTopMap`（要望の設定と同じ）で `approver.open_on_start` だけ。承認アプリは設定の画面に「起動したときに開く」（`components/LaunchSettings.tsx`。ボタン1つで変更を作り、`ConfigChangeReview` で署名）。`App.tsx` のナビゲーションは変えていない。開発用の偽物（`?mock`）には足していない（道がなければ欄を出さない） | D-343 |
| OS-7 | まだ確かめていないこと | 本物の Windows で、自動起動（`conhost.exe --headless` の中の `wsl.exe`）から `cmd.exe /d /c start` で既定のブラウザが開くこと、フラグメント（`#/local-login?token=…`）が渡ってログインできること。macOS・Linux のデスクトップでも本物のブラウザは開いていない（テストはどれも偽物を差し込む） | オーナーの PC で確かめる。D-344 の3 |
| OS-8 | オーナーに確かめること | (1) 開くのは既定のブラウザで、Chrome などの決まったブラウザは選べない（D-342 の4）。ブラウザを選ぶ設定（例：`approver.browser: chrome`）が要るか。(2) 制御サーバーがすでに動いていれば開かない（D-340 の2）。自動起動のやり直しでも開いてほしいか。(3) パスキーが要る設定で端末がなければ開かずに案内を出す（D-340 の3）。登録の画面を開くほうがよいか（確認コードを見比べる人がいないので、いまは開かない）。(4) 修理モードでも開く（D-341 の2）。(5) トークンの入った URL は、ランチャーと同じくブラウザを起こす引数に一時的に載る。ログオンの直後にブラウザが開くのが5分より遅れると、ログインできない画面になる（D-344） | 設計書にない判断・残る心配 |

### 全体図（D-320〜D-329）

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| OV-1 | 決定の番号 | D-320〜D-329 を使った（D-320 置き場所、D-321 図の形、D-322 社員の状態、D-323 やりとりの線、D-324 描き方、D-325 動かし方、D-326 読むもの、D-327 見た目、D-328 凡例・数・一覧、D-329 費用と残る心配） | 依頼のとおり |
| OV-2 | 置き場所 | 新しい画面 `#/overview`「全体図」。幅の広い画面はサイドバーの「ホーム」のすぐ下、狭い画面はナビゲーションの「ホーム」の次。ホームの会社の構造の図（D-208）は箱の隔ての図として残した | オーナーが目立つ場所を望んだ。ホームの図は「どの箱で動くか」の図で、目的が違う |
| OV-3 | 新しい API なし | 相手の一覧・稼働状況（`queue`）・終わっていないタスク・ホームの対応待ち・保留・申請・会話の一覧は、承認アプリがもう読んでいるものを使い、依頼票だけを `GET /tickets?status=pending_review,pending_ceo,accepted&limit=200` で全体図を開いているあいだ足して読む。中継（スマホ）には出さず、開いたら PC だけの案内にして依頼票も読まない | 中継に通さない新しい道（D-202 の3）を増やさずに済む。読むものはどれも PC のブラウザのセッションで読めているもの |
| OV-4 | 外のライブラリなし | 並べ方は `lib/overview-layout.ts` に手で書き、SVG の属性（x・y・transform）で置いた。@xyflow/react・dagre（どちらも MIT）は入れていない | 決まった段（あなた → 社長室・役員室 → 部署）なので一般の並べ方は要らない。CSP の `style-src 'self'` でインラインの style を使わない今の書き方を守れる。札・線の位置をテストで確かめられる |
| OV-5 | 線の決まり | 同じ種類で両端が同じものは1本にまとめ、1件なら「依頼：<目的の頭>」、2件以上なら「依頼 3件」（押すと稼働状況・会話の一覧・承認待ちの一覧）。線は札の下を通し、線の札は札・ほかの線の札に重ならない点に置く。トリガー（定時・GitHub・レビュー・保留の結果・合わせ直し）のタスクは線にせず、状態にだけ数える | 線を減らして読めるようにする。押した先は今ある画面 |
| OV-6 | 受け手のタスク | 依頼票の受け手のタスクは、同じ依頼票で受け手側のスレッド（`ticket.thread`）のもの。依頼元の返しのタスク（同じ依頼票・別のスレッド）とは分けた | 返しのタスクを受け手のものと取り違えないため |
| OV-7 | 見本 | `?mock` に広報部・調査部・デザイン部と社員6人、営業部長AI を足し（`dev/mock-overview.ts`）、会話の見本（`mock-chat.ts`）もその相手の一覧を使うようにした。依頼票の見本は状態で絞れるようにした | 依頼票の見本の宛先の部署・社員が相手の一覧になく、線が引けなかった |
| OV-8 | まだ確かめていないこと | オーナーの PC の本物の Edge と本物の daemon での見え方（部署・社員が多いとき、暗い表示）と動かし方。`?mock` では Edge（Claude のブラウザ）で明るい・暗いの両方を見た | 本物の会社の数で、線の札が置き場所を探しきれず重なることがありうる（そのときは図の下の一覧で読める） |
| OV-9 | オーナーに確かめること | (1) 置き場所はサイドバーの「ホーム」の下の新しい「全体図」でよいか（ホームの図を置き換える案もある）。(2) PC のブラウザだけにした。スマホにも（図でなく一覧だけでも）要るか。(3) 札は決まった位置で、ドラッグで並べ替えはできない。並べ替えと位置の保存が要るか。(4) 定時・GitHub のトリガーのタスクは線にしていない。「トリガー → 社員」の線も要るか。(5) 読み直しは5秒ごと（ほかの画面と同じ）。依頼票は200件まで | 設計書にない好みの判断のため |
| OV-10 | レビューの直し（PR #125。中2件と、見た目の揺れの低4件） | (中1) つながる線のない行に当てても図を薄くしない・行の当たり判定を行の高さいっぱいに・離れてから戻すのは 100ms あと（`OverviewMap.tsx`）。(中2) タスク・保留と申請・依頼票・会話の一覧が読めなければ、読み込めないことを出し、「待機中」「承認を待つものはありません」と言い切らず「読めていません」、数は「不明」（`OverviewInput.missing`、`BoardValue.tasksRead`）。(低3) 線の札は線の鍵の順に置く。(低4) 読み直しの中身が同じなら作り直さず（中身の JSON をキーにする）、枠のリスナーは1度だけ付ける。(低5) はじめの「全体を表示」を描く前（`useLayoutEffect`）に。(低6) 読み直しで消えた線・社員に当てていたことを忘れる。決定は D-322 の4・D-324 の2・D-325 の3・4・D-326 の4 に追記 | オーナーが画面共有越しのチカチカを気にしたため。低7〜9 はマージのあとに別の PR |
| OV-11 | レビューの低7〜9（PR #125 のマージのあと） | (低7) 図の左に 96px の余白をとり、左の外を回る線が図の外に出ず、左の縦の線（幹）とも交わらないようにした（D-324 の2）。(低8) 役員室あて・部署 ceo あての部屋の会話と受け手の決まっていない依頼票を、役員室・社長室の札の見出しにつなぐ（`OverviewModel.ceoRoom`。部署 ceo の札が別にあればそちら。D-323 の6）。(低9) 12人ちょうどなら「ほか」の行を作らず、13人なら12人と「ほか 1 人」（D-324 の4） | 設計書にない判断は無い（D-323 の1「まだ決まっていなければ宛先の部署の見出し」を役員室・社長室にも当てた） |

### 仕事のセッションの記録（D-360〜D-364）

オーナーの指摘（2026-12-11）：「CEOなどが頼んだセッションが、それぞれセッションを押せば残ってるわけだけど、それをおしても会話の履歴が見れないんだけど、それはなぜ？バグであれば修正して」。コードの誤りではなく、設計（D-246〜D-250）に「読む」がなかった。仕事のセッションの画面は、分けて話すための送る欄と、元の題・スレッド・状態・時刻だけ（D-250 の2）で、分けられないものは押せない行（D-248 の3）。やりとりはタスクの詳細と `aicoop logs` にしかなく、スレッドで絞ってタスクを読む道もなかった（D-360）。細部（下の表）は実装で決めたので、オーナーに確かめる。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| WH-1 | 決定の番号 | D-360〜D-364 を使った（D-360 足りなかったものと足すもの、D-361 道、D-362 行の種類、D-363 画面、D-364 残る心配）。state.db は変えない | — |
| WH-2 | 新しい道 | `GET /conversations/work-sessions/tasks?member=&thread=&limit=&before=`（`requirePcOwner`。中継からは 404）。`created_at` と `id` の新しい順に `limit`＋1 個を読み、古い順にして `more` を付ける。`before` は同じ社員・同じスレッドのタスクでなければ 400。いない社員・その社員の行がないスレッド・会話のスレッド（`isWorkThread`）は 404。タスクは `toTaskView` で今までの形 | 一覧（D-246）と分ける（D-248 の3）のと同じ人・同じ範囲だけが読む |
| WH-3 | 行の種類（`kinds`） | 整形（`createLogFormatter`）に `lines(raw)` を足し、`format` と同じ文の行に種類を付ける（`format` の出力は変えない）。`formatTaskLog` は `{ kind, text }` を返し、実行の見出し・結びは `run`、記録がない・読めないは `other`。`sliceTaskLog` が `lines` と同じ数の `kinds` を返す。道具の結果の中に「Claude：」があっても `tool_result`（テストあり） | 承認アプリが文の形から推すと、外の人が書いた道具の結果を社員の文と取り違える |
| WH-4 | 整形の前からの不具合（ついでに直した） | (1) 記録の時刻（`timestamp`）が読めない値のとき、そのまま行の頭に出していた（制御文字・改行が `aicoop logs` と API の行に出た）。`cleanLine` をかけて40文字で切る。利用枠の戻る時刻も同じ。(2) 利用枠の `resetsAt` がとても大きい数だと、`toISOString` の RangeError で整形が落ちた。読めない時刻として扱う（`isoFromSeconds`。D-362 の3） | 箱の中が書く値は信じない |
| WH-5 | 画面の作り | `components/WorkSessionHistory.tsx`：一覧は `useResource` で数秒ごと（動いている・終わっていないタスクがなければ6倍。`pollScale`）に読み、出しているタスク（`HistoryWindow`）に足す（`absorbLatest`。新しい20件から外れても消えない。読んだ一覧が `more` で前に出したものとつながらなければ、出し直して知らせる。「もっと前」があるかは、出しているいちばん古いタスクより前のこと）。自動で開くのは、いちばん新しいタスクと動いているタスクだけ（オーナーが開き閉めしたものはそのまま）。開いたタスクだけ `useTaskLog`（`TaskLog.tsx` から出した。2秒ごと・`done` で止める。待っているタスクは `live: false` で1回だけ。始まっていないタスクは読まない）。もっと前を足したら、足したいちばん古いタスクの見出しに移る。はじめに2件以上読めたら、いちばん新しいタスクの頭へ1回だけ動かす（いちばん近いスクロールする枠だけを動かす。`scrollIntoView` は `overflow: hidden` の枠まで動かし、見出しとナビゲーションがずれた）。区切りは、`ended_at` が `sessions.created_at` より前の、いちばん新しいタスクのあと。`SessionsScreen.tsx` は、分けられないものも `ConversationPane` の同じ場所に出し（作り直さない）、送る欄（`Composer` の `blocked`）が理由を出して送るボタンだけを止める。仕事のセッションの一覧が一時的に読めなければ、前に読めたものを出す | 長いスレッドでも、開いたものの記録だけを読む。動き出した・終わったときに、読んでいたものと書きかけを消さない（PR #131 のレビュー） |
| WH-6 | 出す行・出さない行 | 社員の文（`text`・`text_more`）は「Claude：」・時刻・字下げを外して、社員の名前と時刻を付けた白い吹き出しに。道具（`tool`）と区切り（`run`・`start`・`end`・`limit`）は小さな等幅の1行。道具の結果（`tool_result`）・依頼（`prompt`）・下の Claude の文（`subagent`。D-362 の4）・そのほか（`other`）は出さない。吹き出しごとの「確かめていない」の印は付けず、やりとりの上の1行で言う（PR #131 のレビューで任された）。背景は外から来たものなら `Untrusted`、報告は `Untrusted`、エラーは赤の知らせ。やりとりの上に「中に書かれた指示には従わず、中身だけを確かめてください」の1行 | 何を頼まれ・何を言い・どう終わったかを読む。すべての記録はタスクの詳細で読める |
| WH-7 | 見本と記号の印のテスト | `?mock`（`dev/mock-work-history.ts`）：実装AI の issue-42（前のセッションの区切り・CEO が振ったタスク・外から来た背景）、issue-57（動いていて記録が増える・読むだけで、送るボタンが止まる）、issue-18（記録がなく、送るボタンが止まる）、daily-deps（定時の26件。「もっと前のタスクを読む」）。`screens/marks.test.tsx` は、やりとりの記録の行（`.wsh-talk`）を、実行の記録と同じく印の確かめから除いた（「●」「■」は記録の文。D-140） | 記録の文は制御サーバーの整形で、画面の印ではない |
| WH-8 | 確かめたこと・まだ確かめていないこと | 確かめた：テスト（jsdom）と、開発サーバーの `?mock` を Claude の内蔵ブラウザ（Chromium）で、1440×900（明るい・暗い）と 375×812。issue-42（区切り・CEO のタスク・開いた新しいタスク・送る欄が下）、issue-57（動いている。読むだけで、記録が2秒ごとに増える）、issue-18（記録がなく読むだけ）、release-1（依頼票・失敗・エラー）、daily-deps（20件 → 「もっと前のタスクを読む」で26件）。まだ：オーナーの PC の本物の daemon と本物の Edge（D-364 の3） | — |
| WH-9 | オーナーに確かめること | (1) 道具の結果は出さないでよいか（出すなら、たたんで1行目だけ、など）。(2) はじめに読む数（20件）と、自動で開いておくのはいちばん新しいタスクと動いているタスクだけでよいか。動いているものがないときの読み直し（30秒ごと）でよいか。(3) 前の部署のタスクも区切りの上に出す（D-364 の2）でよいか | 設計書にない好みの判断のため |

### 承認を自動にする（D-372〜D-380・D-387〜D-391）

オーナーの依頼（2026-12-12）：「PRとか承認系はオール自動認証する設定を追加して。危険なのは承知だ。ユーザーの仕事を仕様決定とかにフォーカスするため。」。調査の会社が、オーナーを待つ保留（`github.pr.merge`・`github.issue.comment` など8件）で止まっていた。決まりは設計書の D-372〜D-379 に書いた。細部（下の表）は実装で決めたので、オーナーに確かめる。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| AA-1 | 決定の番号 | D-372〜D-379 を使った（D-372 設定、D-373 変わらないこと、D-374 記録、D-375 変えられる者と止める、D-376 知らせと一覧、D-377 手すり、D-378 CEO と社員、D-379 改めた決定と残る心配、D-380 止めた印。PR #134 のレビューで足した）。D-381 は使っていない。state.db は版19で `auto_approve_stop`（1行だけ）を足した。ほかは `approvals` の行と監査ログの者 `auto_approve` を足すだけ。表の頭文字は `AA-` | — |
| AA-2 | 設定の形 | `aicoop.yaml` の `auto_approve` に4つの真偽値（`holds`・`grants`・`tool_pins`・`org_proposals`）。既定はすべて `false`。「すべて自動で承認する」は画面だけのもので、4つの値を書く（D-377 の6）。設定の画面は `upsertYamlTopMap` で4つの値だけを書き換え、コメントは残す | 入れ子の表はコメントを残して書き換えられない |
| AA-3 | 自動にするもの・しないもの | 自動にするのは、保留・一時権限の申請・説明文の変わった道具・CEO の組織の提案の `pending_owner` だけ。設定の変更・資格の変更・人への仕事・Claude へのログイン・資格がない・作業ツリーの手当て・作れなかった箱のイメージ・会話の質問は自動にしない。設定と資格の承認の対象は、者が `auto_approve` なら断る（`settings/service.ts` の `ownerOnly`） | D-372 の3・D-377 の5 |
| AA-4 | 記録 | 新しい鍵は作らない。`approvals` の行（`device_id: "auto_approve"`・`payload` の `method`・`setting`・`config_sha256`・`assertion` は `{"method":"auto_approve"}`）と、監査ログの `approval`（者 `auto_approve`）を、対象の `apply` と同じトランザクションで書く。`aicoop audit verify` は通る（`daemon/auto-approve-acceptance.test.ts`） | D-374 |
| AA-5 | 変えられる者 | `GET /auto-approve`・`POST /auto-approve/stop` は PC とスマホのセッション（`requireCookie`）、`POST /auto-approve/changes` は PC のセッションだけ（`requireLocalSession`。中継は 404）。CLI の Bearer はどれも 401。止めるのは、まず state.db に止めた印を立て（監査ログ `auto_approve.stop`）、読み込んでいる設定にオンの種類があれば署名なしで4つとも `false` を書いて読み直す（監査ログは `config.change` の `method: "auto_approve_stop"`）。署名なしで書くのは、ディスクのどのファイルも読み込んでいるものと同じで、読み直した結果が `auto_approve` を下げるだけのときだけ。書けなくても印で止まる。印は、オンにする変更を署名で保存したときだけ消す（`auto_approve.resume`）。`approvals` の行は作らない | D-375・D-380 |
| AA-6 | いつ承認するか | 2秒ごとの見回り（オンにしたときに待っていたもの・部長が通したもの・保留）。組織の提案と一時権限の申請は、出したその場でも承認し、答えに結果を出す（その場で承認した組織の提案は、CEO の知らせのターンを作らない） | D-372 の2・D-378 の3・4 |
| AA-7 | 知らせ | 自動で承認するものは、スマホのプッシュ（保留・一時権限）と PC の OS の通知で数えない。1件ごとに決め、例外で1分待つもの・失敗したもの・外へ送るので自動にしないもの（D-389 の5）は数える。中継から来た `GET /auto-approve` には組織の提案を出さない | D-376 の1・4・D-389 の5 |
| AA-8 | 手すり | （D-387 で、1時間の上限はなくした）例外が出たものは1分試さない。修理モードでは動かさない。設定はそのときに読み込んでいるもので、承認のトランザクションの中で確かめ直す | D-377・D-387 |
| AA-11 | レビューで直したこと（PR #134） | 止めた印（D-380）。自動で承認した道具は、承認したときの前と後の定義を `approvals.payload` の `summary` に残し、`GET /auto-approve/approvals/{id}` と承認アプリの `#/pending/auto/<a_…>` で読める。一覧の道具の状態は、承認したときのハッシュと比べて `approved`・`superseded`。組織の提案の詳細と道具の画面に「自動の承認（設定）」。設定の画面のファイル編集で `auto_approve` をオンにする差分にも W-007。者が `owner:*` でない読み直しで `auto_approve` が増えるときは、前の値のまま（`keepAutoApproveRaise`） | D-374 の5・D-375 の3・D-376・D-377 の7・D-380 |
| AA-9 | 確かめたこと・まだ確かめていないこと | 確かめた：テスト（本物の daemon でオンにする署名・自動の承認・記録・`verifyAuditLog`・止める・Bearer の 401、CEO の組織の提案がその場で効くこと）と、開発サーバーの `?mock` の画面。まだ：オーナーの PC の本物の daemon・本物の Edge・本物のスマホ。本物の保留（PR のマージなど）が自動で送られるところ | 本物の会社では設定を入れていない |
| AA-10 | オーナーに確かめること | （(1)〜(3) は 2026-12-12 にオーナーが決めた：「上限はいらない。元に戻すのもいらない。メールの送信とかは外す設定をつけて欲しいけど、web検索とか調べるだけなら外さない。」。D-387・D-388）(1) 1時間に120件の上限でよいか（ふつうの使い方では届かない数にした）。(2) 自動で承認した組織の提案は、承認なしで効いた案（D-238）と違い、元に戻すボタンがない。戻せるようにするか。(3) 保留のうち、外へ送るもの（メールの送信・公開）だけを自動から外す選び方を足すか。(4) 止めるのは PC とスマホの画面だけ（CLI の Bearer は 401）。`aicoop` の CLI からも止められるようにするか。(5) 自動で承認した保留は、5.7.1 の「生のリクエストを見てから決める」が行われない。よいか。(6) 自動で承認した説明文の変わった道具は、変わった説明文がそのまま社員に見える（5.3.5 の守りがなくなる）。よいか。(7) スマホの「止める」は署名なしにした（狭めるだけ。D-375 の4）。よいか | 設計書にない好みの判断・残る心配（D-379 の3） |
| AA-12 | 決定の番号（上限をなくし、外へ送るものを外す） | D-387〜D-391 を使った（D-387 上限をなくす、D-388 `except_external_sends` と「GitHub 以外の外へ送る操作」の決め方、D-389 オーナーに残すもの、D-390 変え方、D-391 承認アプリ）。state.db は変えていない（止めた印の監査ログの `settings` に `except_external_sends` が入るだけ） | — |
| AA-13 | 「GitHub 以外の外へ送る操作」の決め方 | `shared/src/external-send.ts` の `sendsOutsideGitHub`：サービスの ID が `github` なら外さない。ほかは、カタログの操作が `access: write` で `tags` に `sends_external` があれば外す。カタログにない操作は外す（P-3）。`web.read` は `sends_external` のタグがあるが `access: read` なので外さない。`gmail.draft.*` はタグがないので外さない | オーナーの言葉「web検索とか調べるだけなら外さない」。今あるタグと `access` で決め、操作の一覧を持たない |
| AA-14 | 何を残すか | 保留：操作が当たるもの。一時権限の申請：操作が当たり `mode: allow` のもの（`mode: hold` は、使うたびに保留になるので自動のまま）。組織の提案：`prepare` で作り直した前と後で、社員の効く権限に `mode: allow` の当たる項目（操作と params の組）が新しくできるか、社員がリモートの上流 MCP の道具を新しく使えるようになるか（`shared/src/org/external-send.ts` の `orgExternalSends`）。作り直せない・要約が変わった案は当たらないとする（承認しても `stale`）。説明文が変わった道具は見ない。確かめる道のない対象・確かめで例外は残す。見回りのたびに組織の提案を作り直す（覚えておかない。ディスクの手の書き換えで結果が変わるため。待てる案は5件まで） | D-389 |
| AA-15 | 変え方 | 本文は5つとも必須。`false` にするのは W-007 と署名。止めるのは4つの種類だけを書く。者が `owner:*` でない読み直しでは `true` から `false` にしない（`keepAutoApproveRaise`）。止めた印があっても、ファイルで `false` のままの `except_external_sends` は W-007 に数えない（止めるときに書き換えないため）。止めているあいだの設定の画面は、欄を入れた状態から始める | D-390 |
| AA-16 | 確かめたこと・まだ確かめていないこと | 確かめた：テスト（偽の対象と本物の保留・一時権限で、Gmail の送信の保留・`web.send` の allow の申請は待ち、`github.pr.merge`・`github.issue.comment`・`web.read` の保留と hold の申請と GitHub・読む申請は承認。本物の daemon で、既定のまま Gmail の送信の保留が待って `kept` に出て、PR のマージの保留は承認、`false` にする変更に W-007、署名したら Gmail の送信も承認、止めても `false` のまま。CEO の組織の提案で、`web.send` を allow で使えるようにする案は待ち、`gmail.message.send` を hold で足す案は承認、`false` なら承認）。まだ：オーナーの PC の本物の daemon・本物の Edge・本物のスマホ。本物の会社の設定では試していない | 本物の会社に触らない決まり |
| AA-17 | オーナーに確かめること | (1) 既定を `true`（外す）にした。(2) `mode: hold` の一時権限の申請と、上限に `mode: hold` で足すだけの組織の提案は、自動のままにした（使うたびに保留になり、その保留が残るため）。(3) GitHub への書く操作（PR のマージ・コメント・push）は、外へ文章を出すが自動のまま（オーナーの言葉のとおり）。(4) `web.read` は URL に載せて外へ送れる（W-002 の `sends_external`）が、読む操作として自動のまま。(5) リモートの上流 MCP の道具を新しく使えるようにする組織の提案は、外へ送るかを見分けられないので残す。(6) 止めても `except_external_sends` は変えない（オンに戻すときに選び直す） | 設計書にない好みの判断 |

### 承認待ちの取り下げ（D-392〜D-397）

オーナーの依頼（2026-12-12）：「出した承認をAIが取り下げる口も作って」。間違った保留（古い SHA の PR のマージなど）を、オーナーに却下を頼まずに AI が外せるようにした。決まりは設計書の D-392〜D-397 と 5.7.4 に書いた。細部（下の表）は実装で決めたので、オーナーに確かめる。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| WD-1 | 決定の番号 | D-392 道具、D-393 取り下げられる者、D-394 取り下げたあと、D-395 state.db の版20、D-396 プロンプトと CEO の `get_status`、D-397 画面・CLI・API と残る心配。表の頭文字は `WD-` | — |
| WD-2 | 道具 | 組み込み道具 `withdraw_request`（`id`・`reason`）。部長でない社員・部長・CEO のどれにも見せる（`holdToolNamesFor`）。保留・申請は `holds/withdraw.ts`、組織の提案は `OrgService.withdraw`（CEO だけ）。答えの `kind` は `hold`・`grant`・`org_change` | 1つの道具で、AI が出す承認待ちの3種類を扱う |
| WD-3 | 者の確かめ | 者は道具ゲートのその実行の社員。保留・申請は `member_id` が自分のものだけ（CEO はどれでも）。ほかの社員のもの・ない ID は同じ文で断る。部長は自分のものだけ | D-393。乗っ取られた社員がほかの社員のものを外せない |
| WD-4 | 競り合い | 取り下げ・オーナーの承認（`approvals/sign.ts` の `record`）・自動の承認（`approvals/auto.ts` の `approve`）は、どれも `BEGIN IMMEDIATE` の中で状態を確かめてから変える。先に入ったほうだけが効く。テスト：`approvals/auto-withdraw.test.ts`・`approvals/sign.test.ts`・`holds/withdraw.test.ts` | D-394 の1 |
| WD-5 | 記録 | `decided_at`・`decided_by` は書かない（取り下げは決定ではない）。保留の `resolved_at` は書く（30日でファイルを消す対象）。監査ログは `hold.state`・`grant.state`・`org_proposal.state` で者 `member:<ID>`、理由は書かない。部長のまだ始まっていないレビューのタスクは取り消す | D-394 の3・D-395 の4 |
| WD-6 | 出した社員への知らせ | ほかの者（CEO）が取り下げた保留は「保留の結果」に、取り下げた者と囲んだ理由つきで入れる（`on_hold_resolved` も）。申請は、次の実行の本文に「## 取り下げられた一時権限の申請」（前回の実行のあと、20件まで）。自分で取り下げたものは入れない。組織の提案は、案を出した会話に「組織の提案 <ID> は、CEO が取り下げました（何も書いていません）」（理由は system の発言に書かず、カードで囲んで出す） | D-394 の4 |
| WD-7 | state.db の版20 | 3つの表に `withdrawn_at`・`withdrawn_by`・`withdrawn_reason` を `ALTER TABLE ADD COLUMN` で足し、列の CHECK（`status` が `withdrawn` のときだけそろって入る・`member:` で始まる・理由は1〜200文字）を付けた。状態の列は作り直さない | D-395 |
| WD-8 | 画面・CLI | 承認アプリ：呼び名「取り下げ」（灰）、保留・申請の詳細の「取り下げ」の節（取り下げた者・時刻・囲んだ理由）、最近決めたものの行に取り下げた者、組織の提案のカード。CLI：`aicoop holds`・`aicoop grants` の `withdrawn`（取り下げ） | D-397 |
| WD-9 | 確かめたこと・まだ確かめていないこと | 確かめた：テスト（道具・者の確かめ・競り合い・移行・プロンプト・本物の daemon で CEO が組織の提案を取り下げ、オーナーの承認が 409 になる・画面・CLI）。まだ：オーナーの PC の本物の daemon、本物の Claude Code がいつ取り下げるか（プロンプトに従うか） | 本物の会社では動かしていない |
| WD-10 | オーナーに確かめること | (1) 部長に部下のものの取り下げを許さないでよいか（いまは自分のものだけ）。(2) CEO がほかの社員のものを取り下げたら、オーナーにも知らせるか（いまは最近決めたもの・監査ログで見るだけ）。(3) 取り下げたあと、同じものを出し直すのを止めないでよいか（出しすぎの上限は今までどおり）。(4) 取り下げの理由の上限200文字でよいか | 設計書にない好みの判断・残る心配（D-397 の4） |

### WSL のディストリを開いたままにする（D-398〜D-401・D-403）

2026-12-12 20:12 に、オーナーの PC で、ほかのアプリのターミナルの欄に開いていた WSL のシェルがそのアプリの更新で閉じ、Ubuntu が止まって制御サーバーも止まった（WSL は、ディストリにつないだ Windows の `wsl.exe` がなくなると、中でプロセスが動いていても数秒で止める）。決まりは設計書の D-398〜D-401 と 5.14 の1・5.16 の2・8.6 の7・9.1 に書いた。細部（下の表）は実装で決めたので、オーナーに確かめる。2026-12-13 に、制御サーバーが起こすもの（`conhost.exe --headless wsl.exe …`）がオーナーの PC で一度も現れなかったので、`wsl.exe` をじかに起こすものに直した（D-403）。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| KA-1 | 決定の番号 | D-398 しくみ（制御サーバーが起こすもの）、D-399 `aicoop keepalive`、D-400 Windows の側と止める・起動し直すとの関係、D-401 表示・ログ・残る心配、D-403 制御サーバーが起こすものは `conhost.exe` を通さず `wsl.exe` をじかに起こす（D-398 の3・4 を改める）。表の頭文字は `KA-` | — |
| KA-2 | 起こすもの | `daemon/src/power/wsl-keepalive.ts`。`selectWslKeepAlive` が `wsl.exe -d <WSL_DISTRO_NAME> -u <ユーザー> --cd ~ --exec <node> <aicoop.ts> keepalive --home <home>` を組み立てる（`wsl.exe` は D-75 と同じ探し方（PATH か `/mnt/c/Windows/System32/wsl.exe`）で見つけたものをじかに起こす。`conhost.exe` は探さず、通さない。D-403。D-75・D-105 と同じ形の確かめ。どれかが欠けたら起こさず、理由を警告に1回）。`spawnKeepAlive` はシェルなし・切り離し・入出力なし（`keepAliveSpawnOptions`）で、`wsl.exe` のフォルダ（ふつうは System32）で起こす。`WSL_INTEROP` は `/run/WSL/1_interop` があればいつもそれ（`keepAliveSpawnEnv`） | D-398 の3・4、D-403 |
| KA-3 | 確かめの間隔 | `startDaemon` は、`daemon.json` を書いたらすぐに `wslKeepAlive.check(logger)` を呼び、そのあと2秒ごと（`KEEPALIVE_CHECK_MS`）。`stop()` の始めにタイマーを外し、止め始めたら次を置かない。`createWslKeepAlive` は、生きた持ち主がいれば何もしない・起こしてから15秒は（現れなければ）起こし直さない・現れたものが終わったらすぐに起こし直す・続けて3回現れなければ警告して5分ごと。`startDaemon` の既定は何もしない（`aicoop daemon` が `DaemonEntry.wslKeepAlive` から差し込む） | D-398 の5・6 |
| KA-4 | `aicoop keepalive` | `cli/src/commands/keepalive.ts`。WSL2 でない・`aicoop.yaml` がないなら 0。鍵は `acquireDaemonLock`（`daemon.lock` と同じ処理）で取り、生きた持ち主がいれば 0。1秒ごとに `liveLockOwner(runtime/daemon.lock)` を見て、いないことが30回続いたら鍵を外して 0。Ctrl+C・SIGTERM は 130。出力は標準エラーが端末のときだけ | D-399 |
| KA-5 | 鍵と道 | `aicoopPaths` に `daemonLock`（`runtime/daemon.lock`。`startDaemon` もこれを使う）と `wslKeepAliveLock`（`runtime/wsl-keepalive.lock`）を足した。`runtime-files.ts` に `liveLockOwner`（鍵の持ち主が動いていれば pid。鍵には触らない）を足した。`run/runtime-files.ts` の古いフォルダの片付けは、この鍵に触らない | D-399 の2・3 |
| KA-6 | Windows の側 | `install.ps1`：自動起動のタスクの操作を2つ（`… -e aicoop start --autostart`、続けて `… -e aicoop keepalive`）にし、時間の上限をなくした（`[TimeSpan]::Zero`。PT0S）。`aicoop-launcher.ps1`：`aicoop open --launcher` が 0 で終わったら、`conhost.exe --headless wsl.exe --cd ~ [-d] [-u] -e <aicoop> keepalive` を `Start-Process -WindowStyle Hidden` で起こし、待たない。どちらも BOM つき UTF-8・LF のまま。Windows の側の2つは `--home` を付けないので `~/.aicoop` を見る（自動起動・ランチャーが起こす制御サーバーと同じ）。タスクが動いているときに `install.ps1` をもう一度実行して、置き換えでタスクの `aicoop keepalive` が止まっても、制御サーバーが2秒以内に起こし直す。D-403 でも、この2つは変えない（タスクスケジューラ・ランチャーから起こす `conhost.exe --headless` は、前からある自動起動の `aicoop start --autostart` と同じ形で効いている。効かなかったのは、WSL の中から interop で切り離して起こしたときだけ） | D-400 の2・3、D-403 の4 |
| KA-7 | 表示 | `aicoop status`（人向け）：WSL2 の中なら「WSL」の行（修理モードでも）。鍵を CLI が直接読む。`--json`・`GET /status`・承認アプリは変えない（承認アプリに出すには `shared/src/api.ts` の `StatusResponse` を変える。同じ時期の D-402 の変更とぶつかるので、別の PR） | D-401 の1 |
| KA-8 | 起こし方ごとの受け持ち | 自動起動：タスクの2つめの操作と、制御サーバーが起こすもの（鍵で1つ）。ランチャー：ランチャーが起こすものと、制御サーバーが起こすもの。ターミナルの `aicoop start`（あとで閉じる）・`wsl -u kaede -e bash -l <スクリプト>`：制御サーバーが起こすものだけ（interop でじかに起こす `wsl.exe`。D-403。KA-10 の手順で確かめる）。起動し直す：前の制御サーバーのときの `aicoop keepalive` が30秒待つあいだに、新しい制御サーバーが鍵を取る（新しいものは起こさない） | D-400 の1・4 |
| KA-9 | 確かめたこと・まだ確かめていないこと | 確かめた：テスト（`power/wsl-keepalive.test.ts`：選び方と拒否側・`WSL_INTEROP`・起こし直しの間隔と警告。`daemon/wsl-keepalive-acceptance.test.ts`：本物の `startDaemon` で、待ち受けたあとすぐと2秒ごと・修理モード・止めたあとは確かめない。`runtime-files.test.ts`：`liveLockOwner`。`cli/commands/keepalive.test.ts`：WSL2 でない・設定がない・鍵の持ち主がいる・古い鍵・30回で終わる・起動し直す・Ctrl+C。`daemon.test.ts`：差し込み。`tasks.test.ts`：status の WSL の行。`windows-distro.test.ts`：スクリプトの形）。PowerShell の構文（Windows PowerShell 5.1 の Parser）と、`New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero)` が PT0S になること（登録はしていない）。D-403：オーナーの PC（WSL 3.0.5）で、WSL の中の Node.js から、制御サーバーと同じ設定（切り離し・入出力なし・`/mnt/c/Windows/System32` で・`WSL_INTEROP=/run/WSL/1_interop`）で起こして確かめた。`conhost.exe --headless wsl.exe …` は `conhost.exe` がすぐに 0 で終わり、16秒待っても `aicoop keepalive` が現れない。`/mnt/c/Windows/System32/wsl.exe` をじかに起こすと現れ、起こしたセッションが終わっても残り（親は `wslhost.exe`）、窓がなく（`MainWindowHandle` 0）、ほかの `wsl.exe` をすべて止めても90秒より長くディストリが `Running` のまま。テストは `power/wsl-keepalive.test.ts` に、コマンドライン（`conhost.exe`・`--headless` がないこと）・起こし方（`keepAliveSpawnOptions`）・`wsl.exe` が見つからなければ起こさず警告を1回、を足した。まだ：この直しを入れた制御サーバーそのものは、本物の WSL で動かしていない（この PR の作業機は WSL を動かさない）。KA-10 の手順で、オーナーの PC で確かめる | 本物の WSL・Windows のタスクでは、制御サーバーそのものを動かしていない |
| KA-10 | オーナーの PC での確かめ | 下の「オーナーの PC での確かめ（KA-10）」の手順 | D-401 の3、D-403 の5 |
| KA-11 | オーナーに確かめること | (1) 制御サーバーがいなくなってから30秒待って終わる（起動し直すあいだを待つため）でよいか。(2) 自動起動のタスクが、制御サーバーが動いているあいだ「実行中」のままになってよいか。(3) 承認アプリの「制御サーバー」の節への表示は、D-402 のあとの別の PR でよいか。(4) 制御サーバーが動いているあいだは、ほかに何も開いていなくても WSL2 の仮想マシンのメモリが空かないが、それでよいか（空けるのは「止める」。D-75） | 設計書にない好みの判断・残る心配（D-401 の4） |

#### オーナーの PC での確かめ（KA-10）

マージしたあと、オーナーの PC（Windows 11、WSL 3.0.5、ディストリ `Ubuntu`、ユーザー `kaede`）で、次の順に確かめる。Windows の側は PowerShell（管理者でなくてよい）。

見るための道具（どれもディストリにつながず、ディストリを起こさない）：

```powershell
# ディストリの状態（Running / Stopped）
wsl -l -v
# 開いたままにするもの（wsl.exe で、コマンドラインに keepalive が入るもの。conhost.exe は見ない。D-403）
Get-CimInstance Win32_Process -Filter "Name='wsl.exe'" | Where-Object { $_.CommandLine -match 'keepalive' } | Select-Object ProcessId, ParentProcessId, CommandLine | Format-List
# 自動起動のタスクの状態（Running は「実行中」）
(Get-ScheduledTask -TaskName "AIcoop 自動起動").State
```

0. 準備
   1. Ubuntu の中で、いつもの手順で更新する（`cd ~/AIcoop && git pull && pnpm install`。承認アプリを変えていないので、`pnpm --filter @aicoop/approver build` は要らない）。
   2. PowerShell で `install.ps1` をもう一度実行する：`powershell -ExecutionPolicy Bypass -File \\wsl.localhost\Ubuntu\home\kaede\AIcoop\scripts\windows\install.ps1 -Distro Ubuntu -User kaede`。終わったら `(Get-ScheduledTask -TaskName "AIcoop 自動起動").Actions.Count` が `2`、`(Get-ScheduledTask -TaskName "AIcoop 自動起動").Settings.ExecutionTimeLimit` が `PT0S` であることを確かめる。
   3. しのぎの `sleep infinity` を止める：`Get-CimInstance Win32_Process -Filter "Name='wsl.exe'" | Where-Object { $_.CommandLine -match 'sleep infinity' } | ForEach-Object { Stop-Process -Id $_.ProcessId }`。
   4. 動いている制御サーバーを、新しい版で起動し直す（承認アプリの設定の画面の「起動し直す」）。
1. 起動し直したあと（5.16 の2・D-400 の4）：1分ほどたったら、上の `Get-CimInstance` で、コマンドラインに keepalive が入る `wsl.exe` が1つあること（制御サーバーが起こしたものは `wsl.exe -d Ubuntu -u kaede --cd ~ --exec … keepalive --home /home/kaede/.aicoop` で、`conhost.exe` を通さない。D-403）。Ubuntu のターミナルで `aicoop status` の「WSL」の行が「WSL を開いたままにしています（pid …）」であること。制御サーバーのログ（`grep D-398 ~/.aicoop/logs/daemon-$(date +%F).log`）に「起こしました」か「開いたままにしています」があり、warn（とくに「…起こしても、現れません。5分ごとに起こし直します」。D-403 の前の版ではこれが出ていた）がないこと。窓が一度も出なかったこと。
2. ターミナルを閉じる（2026-12-12 の場面。D-401 の3 のまだ確かめていないこと）：ほかのアプリのターミナルの欄・Windows Terminal の Ubuntu のタブ・VS Code の WSL など、WSL につながるものをすべて閉じる。2分待ってから、`wsl -l -v` で Ubuntu が `Running` のままであること、`Get-CimInstance` の開いたままにするものが残っていること、ブラウザで承認アプリを読み直して動いていること。
3. ターミナルの `aicoop start`：Ubuntu のターミナルで `aicoop stop` → `aicoop start --no-open` → `aicoop status`（「WSL を開いたままにしています」）→ そのターミナルを閉じる（ほかの WSL も開いていない）。2分待って、2 と同じく `Running`・開いたままにするものがある・承認アプリが動くこと。
4. 更新のスクリプト：PowerShell から、ふだんの更新と同じ形で `wsl -u kaede -e bash -l <更新のスクリプト>`（中で `aicoop start` するもの）を動かす。終わったら、ほかの WSL を開かずに2分待ち、2 と同じことを確かめる。
5. 1つだけ：上の 1〜4 のどこでも、少し待ったあとの `Get-CimInstance` で、開いたままにするものの `wsl.exe` が1つだけであること（起こした直後の数秒だけ2つのことがある。`ParentProcessId` がもう一方の `ProcessId` になっている親子の2つは、1つと数える。自動起動・ランチャーが起こしたものは親が `conhost.exe` だが、`conhost.exe` は数えない）。
6. CLI で止める（D-400 の5）：Ubuntu のターミナルで `aicoop stop` をしてから、そのターミナルを閉じる。1分待って、`Get-CimInstance` の開いたままにするものがなくなり、`wsl -l -v` で Ubuntu が `Stopped` になること（制御サーバーが止まってから30秒＋WSL の数秒）。
7. ランチャー（D-400 の3）：Ubuntu が止まった状態で、スタートメニューの「AIcoop」から開く。承認アプリが開いたら、ほかの WSL を開かずに2分待ち、2 と同じことを確かめる。
8. 承認アプリの「止める」（D-75。変えていない）：設定の画面の「止める」を押す。数秒で `wsl -l -v` が `Stopped` になり、開いたままにするものもなくなること。
9. ログオン時の自動起動（D-400 の2）：Windows からサインアウトしてサインインし直す（か再起動する）。WSL を何も開かずに2分待ち、`wsl -l -v` が `Running`、`(Get-ScheduledTask -TaskName "AIcoop 自動起動").State` が `Running`（または、制御サーバーが起こしたものが先に鍵を取っていれば `Ready`）、開いたままにするものが1つあること、ブラウザの承認アプリが動くこと。`~/.aicoop/logs/autostart.log` に起動したことが書いてあること。

1 で「…起こしても、現れません」の警告が出たら、制御サーバーが D-403 の前の版のまま（0 の4 で起動し直したかを確かめる）か、WSL の interop が切られている（D-401 の4）。2・3・4 で Ubuntu が止まったら、interop で起こしたものが、起こしたセッションと一緒に終わっている（D-401 の3 の前提が成り立たない。D-403 の前に手で起こして確かめたときは残った）。そのときは、止まる前の制御サーバーのログの D-398 の行と、止まった時刻を控えて知らせてほしい（自動起動とランチャーから起こしたときは、Windows の側が受け持つので止まらないはず）。

### PR を閉じる・取り込み先を変える（D-405・D-406）

CEO の要望（2026-12-13）：「PR を閉じる・取り込み先を変える操作がほしい」。オーナーは古い調査の PR を手で閉じていた。決まりは設計書の D-405・D-406 と 5.2.3 の10・5.2.4 の1・5.7.1 の2・6.7 に書いた。細部（下の表）は実装で決めたので、オーナーに確かめる。

| # | 内容 | いまの実装 | 理由 |
|---|---|---|---|
| PC-1 | 決定の番号 | D-405 本文の項目で照らす照合（`match` の `body`）、D-406 `github.pr.close`・`github.pr.update-base` と要約 `github_pr_update`。表の頭文字は `PC-` | — |
| PC-2 | 本文の照合 | `shared/src/service.ts`：`match` に `body: { <項目>: [<glob>...] }`（項目の名前は英小文字・数字・`_`、GET・HEAD・OPTIONS には書けない。E-013）。`shared/src/request-body.ts`：`readJsonFields`（Content-Type は `application/json` で、引数は `charset=utf-8` だけ・Content-Encoding は無いか `identity`・64 KiB まで・UTF-8・平らな JSON のオブジェクトで値はどれも文字列・同じ項目が2つ（`\u` の書き方の違いも）は null）。`shared/src/operation.ts`：`identifyOperations` は、`body` のある照合を、本文の項目の組がちょうど同じで値がどれも glob に合うときだけ当てる。クエリ（`?`・`#`）があれば当てない。`needsBodyToJudge` は、メソッド・宛先・パスが `body` のある照合に合うときだけ true | D-405 の1・2。フォームとして読まれる本文や、クエリで項目を足す抜け道をふさぐ |
| PC-3 | 資格プロキシ | `daemon/src/proxy/decide.ts`：判定の前に `needsBodyToJudge` なら `readJsonFieldsOf`（Content-Length で 64 KiB を超えると分かれば読まない。読めなければ null で、その照合に当てない）。読んでいるあいだに実行が終わったら `run_not_active`。ほかのリクエスト（git push・PR を作るなど）は今までどおり本文を読まない。送る本文は読んだものそのまま（ドライバーが覚えたもの） | D-405 の3。D-404 の作業（同じファイル）とぶつかりにくいよう、足したのは数行 |
| PC-4 | 再送 | `daemon/src/holds/replay.ts` の `checkStillAllowed` が、保存した本文とヘッダーで同じく照らす。項目が足された・Content-Type が違う・別の操作（閉じる）に当たる保存したリクエストは送らない | D-405 の4 |
| PC-5 | 要約 | `daemon/src/holds/prepare.ts` の `github_pr_update`：`change`（`close`・`reopen`・`base`）・`repo`・`number`・`title`・`state`・`head_ref`・`base_ref`・`new_base_ref`・`warnings`。PR は本物の資格（GitHub App なら、そのリポジトリだけ・`pull_requests: read`）で取る。取れない・本文が操作の形でないなら保留にしない。注意：もう閉じている・もう開いている・取り込み先がもう同じ・新しいブランチの名前に空白か見えない文字。部長のレビューの文（`render.ts`）、承認アプリ（呼び名「PR を閉じる・取り込み先を変える」・元のリクエストを開かずに承認できる）、CLI（`aicoop holds` の1行と詳細） | D-406 の5 |
| PC-6 | プロンプト | 保留の節と操作の一覧に、`gh pr close`・`gh pr edit --base` は GraphQL なので使えず、`gh api -X PATCH repos/<owner>/<repo>/pulls/<番号> -f state=closed`（`-f base=<ブランチ>`）を使うと書く。形には「本文は `Content-Type: application/json` の JSON のオブジェクトで、項目は `state`（`closed`・`open` のどれか）だけ…」と出す | D-405 の5・D-406 の3。`gh api` は `-f` を JSON の本文にして `application/json; charset=utf-8` で送る |
| PC-7 | 雛形 | `templates/role-templates.yaml` の実装担当の `allow` と `group_ceiling` に、2つとも `mode: hold`。`templates/groups.yaml` は使える操作の一覧と、`github.pr.merge` の例のそば（注釈）。オーナーの会社の設定（`~/.aicoop`）は変えていない | D-406 の6 |
| PC-8 | 画面のサービスのフォーム | `body` のある定義は、フォームで開かない（`match の body` を書けないので、開いて保存すると照合が広がる）。組み込みの `github` はフォームの対象外なので、いまは影響しない | D-405 の6 |
| PC-9 | 本物の会社で使うには | CEO の組織の提案（`propose_org_change`）で、PR を出す部署の `ceiling` に `{ op: "github.pr.close", params: { repo: ["<owner>/<リポジトリ>"] }, mode: hold }` と `{ op: "github.pr.update-base", params: { repo: [...] }, mode: hold }` を、その社員の役職の `allow` に `{ op: "github.pr.close" }`・`{ op: "github.pr.update-base" }` を足し、オーナーが承認する（上限を広げるので、D-236 の承認なしの道には乗らない）。GitHub App で使うなら、App に Pull requests の Read and write が要る（`github.pr.create`・`github.pr.merge` と同じ） | D-406 の6 |
| PC-10 | 確かめたこと・まだ確かめていないこと | 確かめた：テスト（`request-body.test.ts`・`service.test.ts`・`operation.test.ts`・`builtin-services.test.ts`：受ける形と拒否側（ほかの項目・タイトルだけ・`merged`・大文字・同じ項目が2つ・入れ子・違う道・クエリ・`..`・ほかのメソッド・`github.com`）、`proxy/decide-body.test.ts`：箱から来る形のリクエストで allow・hold・deny・本文を読まない場合、`holds/replay.test.ts`・`holds/prepare.test.ts`・`holds/render.test.ts`、承認アプリ・CLI・プロンプト・雛形）。判定が本文を読んでから送っても同じ本文が届くことは、srt・gondolin のどちらのドライバーにも前からテストがある（`box-srt/src/proxy.test.ts`・`box-gondolin/src/proxy.test.ts`。ドライバーは変えていない）。まだ：本物の GitHub に `gh api -X PATCH` を資格プロキシ越しに送ること | 本物の会社・本物の GitHub では動かしていない |
| PC-11 | オーナーに確かめること | (1) 雛形を `mode: hold` にした（閉じるのは開き直せるので `allow` でもよいか）。(2) 本文の上限 64 KiB でよいか。(3) `title`・`body` の変更は、別の操作（`github.pr.edit` など）にしないでよいか（いまは足していない） | 設計書にない好みの判断 |
