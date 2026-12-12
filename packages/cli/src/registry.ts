/**
 * コマンドの一覧（9.1 の P1 の行すべて）と、その使い方。
 *
 * 実行する関数は、使うときにだけ読み込む（`--help` や打ち間違いの案内を速く出すため。
 * `@aicoop/daemon` や Gondolin の読み込みには時間がかかる）。
 */
import type { OptionSpec } from "./args.ts";
import type { CommandDef, CommandSection } from "./command.ts";

export const GLOBAL_OPTIONS: readonly OptionSpec[] = [
  {
    name: "home",
    type: "string",
    value: "<dir>",
    description: "設定の置き場所（既定：環境変数 AICOOP_HOME、なければ ~/.aicoop）",
  },
  { name: "no-color", type: "boolean", description: "色を付けない（環境変数 NO_COLOR でも同じ）" },
  { name: "help", short: "h", type: "boolean", description: "使い方を表示する" },
];

const json = (what: string): OptionSpec => ({
  name: "json",
  type: "boolean",
  description: `${what}を JSON で出す（スクリプト向け。色も案内も付けない）`,
});

export const SECTION_TITLES: Readonly<Record<CommandSection, string>> = {
  setup: "はじめる",
  daemon: "制御サーバー",
  secret: "資格",
  work: "仕事",
  approval: "保留・一時権限（見るだけ。承認・却下は承認アプリで）",
  device: "承認アプリの端末",
  record: "記録",
};

export const COMMANDS: readonly CommandDef[] = [
  {
    name: "init",
    section: "setup",
    summary: "~/.aicoop に会社の雛形を作る",
    usage: ["init [--name <会社名>] [--template ceo|sample]", "init --only-missing"],
    description: [
      "設定ファイル（aicoop.yaml・groups.yaml・roles.yaml・members.yaml・triggers.yaml・prompts/）と",
      ".gitignore、data/・logs/・runtime/・state/holds/ を作り、会社の ID を発行します。",
      "既定は CEO だけの会社です。CEO と話しながら、部署・役職・社員を一緒に作っていきます（aicoop ceo）。",
      "すでに設定があるときは、何も上書きせずに止まります。",
    ],
    options: [
      {
        name: "name",
        type: "string",
        value: "<会社名>",
        description:
          "承認アプリに出す会社の名前（既定：わたしの会社。あとで aicoop.yaml で変えられます）",
      },
      {
        name: "template",
        type: "string",
        value: "ceo|sample",
        description:
          "雛形の種類。ceo は CEO だけの会社（既定）、sample は例の会社（開発部・営業部）",
      },
      {
        name: "only-missing",
        type: "boolean",
        description: "すでにあるファイルはそのままにして、足りない雛形のファイルだけを作る",
      },
      { name: "force", type: "boolean", description: "（ありません）", hidden: true },
    ],
    positionals: [],
    examples: [
      { command: 'init --name "サンプル商会"', note: "CEO だけの会社を作る" },
      { command: "init --template sample", note: "例の会社（開発部・営業部）を作る" },
      { command: "init --only-missing", note: "消してしまった雛形のファイルだけを作り直す" },
      { command: "--home ./my-company init", note: "~/.aicoop 以外の場所に作る" },
    ],
    related: ["check", "secret set", "image build", "start"],
    load: () => import("./commands/init.ts"),
  },
  {
    name: "check",
    section: "setup",
    summary: "設定を確かめる（エラー・警告と、動かす準備）",
    usage: ["check [--json]"],
    description: [
      "設定ファイルを読み、エラー（daemon が起動しない）と警告を、ファイル・場所・直し方つきで表示します。",
      "続けて、資格の登録・vm のイメージ・この OS で箱が動くか・daemon が動いているかを確かめます",
      "（この「準備の確認」はエラーにはしません）。",
      "終了コード：エラーがあれば 1、警告だけなら 0。",
    ],
    options: [json("結果")],
    positionals: [],
    examples: [
      { command: "check", note: "設定を変えたら、まずこれ" },
      { command: "check --json | jq '.errors'", note: "エラーだけを取り出す" },
    ],
    related: ["reload", "init", "secret set", "image build"],
    load: () => import("./commands/check.ts"),
  },
  {
    name: "image build",
    section: "setup",
    summary: "vm の箱のイメージを作る",
    usage: ["image build [--group <id>] [--claude-version <版>] [--fallback-latest]"],
    description: [
      "ベースイメージ（Alpine + git・ripgrep・Claude Code）を ~/.aicoop/images/base に作ります。",
      "groups.yaml で packages を書いた vm の部署は、その部署のイメージも作ります。",
      "Linux（KVM）か macOS で動かしてください。Windows では WSL2 の中で動かします。",
    ],
    options: [
      {
        name: "group",
        type: "string",
        value: "<id>",
        description: "この部署のイメージだけを作る（groups.yaml の packages を足したもの）",
      },
      {
        name: "claude-version",
        type: "string",
        value: "<版>",
        description: "入れる Claude Code の版（例：2.1.3。既定：最新）",
      },
      {
        name: "fallback-latest",
        type: "boolean",
        description:
          "--claude-version の版の musl 版が配布元になければ、最新を入れる（制御サーバーが自動で作るときに付ける）",
      },
    ],
    positionals: [],
    examples: [
      { command: "image build", note: "ベースと、packages のある部署のイメージを作る" },
      { command: "image build --group dev", note: "groups.yaml の dev の packages を変えたあと" },
    ],
    related: ["check", "start"],
    load: () => import("./commands/image.ts"),
  },
  {
    name: "daemon",
    section: "daemon",
    summary: "制御サーバーを前面で動かす（Ctrl+C で止める）",
    usage: ["daemon"],
    description: [
      "制御サーバーをこの端末で動かし、ログを標準出力に出します。Ctrl+C で止めます",
      "（動いている実行を止めてから終わります）。ふだんは aicoop start で裏で動かします。",
    ],
    options: [
      {
        name: "background",
        type: "boolean",
        description: "ログを標準出力ではなく ~/.aicoop/logs/ に書く（aicoop start が使う）",
      },
    ],
    positionals: [],
    examples: [{ command: "daemon", note: "ログを見ながら動かす" }],
    related: ["start", "stop", "status"],
    load: () => import("./commands/daemon.ts"),
  },
  {
    name: "start",
    section: "daemon",
    summary: "制御サーバーを裏で起動する",
    usage: ["start [--no-open]", "start --autostart [--no-open]"],
    description: [
      "aicoop daemon を裏で起動し、応答するまで待ちます。ログは ~/.aicoop/logs/ に書かれます。",
      "起動したら、承認アプリを既定のブラウザで開きます（aicoop.yaml の approver.open_on_start: false か",
      "--no-open なら開きません）。ブラウザは macOS は open、Linux は xdg-open、WSL は wslview か Windows の",
      "既定のブラウザ（cmd.exe の start）で開きます。開けなければ URL を出します。",
      "すでに動いていれば、何もしません（開きたいときは aicoop open）。",
      "--autostart は、ログオン時の自動起動（scripts/windows/install.ps1 が登録するタスク）向けです。",
      "設定がなければ何もせず、起動したときの結果を ~/.aicoop/logs/autostart.log に足します。",
    ],
    options: [
      {
        name: "autostart",
        type: "boolean",
        description: "設定がなければ何もしない。結果を logs/autostart.log に足す（自動起動向け）",
      },
      {
        name: "no-open",
        type: "boolean",
        description: "起動したあとで、承認アプリをブラウザで開かない（この1回だけ）",
      },
    ],
    positionals: [],
    examples: [
      { command: "start", note: "起動して、承認アプリを開く" },
      { command: "start --no-open", note: "起動だけする（ブラウザは開かない）" },
      { command: "start --autostart", note: "ログオン時の自動起動から呼ぶ" },
    ],
    related: ["stop", "status", "daemon"],
    load: () => import("./commands/start.ts"),
  },
  {
    name: "stop",
    section: "daemon",
    summary: "制御サーバーを止める",
    usage: ["stop"],
    description: ["動いている実行を止めてから、制御サーバーを止めます。止まるまで待ちます。"],
    options: [],
    positionals: [],
    examples: [{ command: "stop", note: "止める" }],
    related: ["start", "status"],
    load: () => import("./commands/stop.ts"),
  },
  {
    name: "keepalive",
    section: "daemon",
    summary: "WSL のディストリを、制御サーバーが動いているあいだ開いたままにする（自動で動く）",
    usage: ["keepalive"],
    description: [
      "WSL2 の中で、この home の制御サーバーが動いているあいだ待ち、いなくなって30秒たったら終わります。",
      "制御サーバーと、Windows のランチャー・ログオン時の自動起動が、隠した wsl.exe の中で動かすもので、",
      "ふだん打つことはありません。すでに動いていれば、すぐに終わります。WSL2 の外では何もしません。",
    ],
    options: [],
    positionals: [],
    examples: [{ command: "keepalive", note: "制御サーバーが止まるまで待つ" }],
    related: ["start", "status"],
    load: () => import("./commands/keepalive.ts"),
  },
  {
    name: "reload",
    section: "daemon",
    summary: "設定を読み直す",
    usage: ["reload [--json]"],
    description: [
      "設定ファイルを読み直します。エラーがあれば、前の設定のまま変えません。",
      "動いている実行は、始まったときの設定のまま最後まで動きます。",
    ],
    options: [json("結果")],
    positionals: [],
    examples: [{ command: "check && aicoop reload", note: "確かめてから読み直す" }],
    related: ["check", "status"],
    load: () => import("./commands/reload.ts"),
  },
  {
    name: "status",
    section: "daemon",
    summary: "全体の状態（箱・タスク・利用枠・承認待ち・トリガー・警告）",
    usage: ["status [--json]"],
    description: [
      "利用枠で止まっているときは、再開予定時刻を出します（その時刻 + 60秒まで、どのタスクも始めません）。",
      "オーナーの承認待ちがあれば、件数と、承認アプリ（http://localhost:<daemon.port>/app/）を案内します。",
    ],
    options: [json("状態")],
    positionals: [],
    examples: [{ command: "status", note: "いまの状態を見る" }],
    related: ["tasks", "holds", "grants", "start"],
    load: () => import("./commands/status.ts"),
  },
  {
    name: "login",
    section: "secret",
    summary: "公式の Claude Code で、AI 社員専用の Claude のログインをする",
    usage: ["login [--relogin] [--pause]", "login --github [--pause]"],
    description: [
      "AI 社員専用のログインの場所（<home>/claude。既定 ~/.aicoop/claude）を作り、そこを CLAUDE_CONFIG_DIR にして、",
      "公式の claude auth login を、この端末でそのまま動かします。ブラウザで Claude のアカウントにログインすると、",
      "ログインは Claude Code がその場所に保存します。AIcoop はトークンを受け取りません（設計書 D-77・D-89）。",
      "オーナー個人の Claude Code のログイン（~/.claude）とは別のログインなので、AI 社員がトークンを更新しても、",
      "オーナー個人のログインは切れません。AI 社員は、仕事のたびに、このログインを使い、更新もします（D-90）。",
      "すでにログインしていれば、そう伝えて終わります。端末から実行してください。Claude Code（claude コマンド）が要ります。",
      "macOS では、まだ使えません（Claude Code がログインをキーチェーンに置くため）。",
      "--github は、代わりに GitHub CLI の gh auth login（github.com・HTTPS・ブラウザ）を動かします（D-106）。",
      "準備の画面の「ログインの窓を開く」は、Windows の側に窓を開いて aicoop login --pause を動かします（D-105）。",
    ],
    options: [
      {
        name: "relogin",
        type: "boolean",
        description:
          "その場所で claude auth logout を動かしてから、ログインし直す（取り消したとき・ほかのアカウントにするとき）",
      },
      {
        name: "github",
        type: "boolean",
        description:
          "Claude の代わりに、GitHub CLI（gh auth login）で github.com にログインする（トークンは gh が持つ）",
      },
      {
        name: "pause",
        type: "boolean",
        description: "終わったあと Enter を待つ（準備の画面が開いた窓が、すぐ閉じないように）",
      },
    ],
    positionals: [],
    examples: [
      { command: "login", note: "AI 社員専用の Claude のログインをする（最初の1回）" },
      { command: "login --relogin", note: "ログインし直す（疑わしいとき・切れたとき）" },
      { command: "login --github", note: "GitHub CLI で github.com にログインする" },
    ],
    related: ["check", "secret list"],
    load: () => import("./commands/login.ts"),
  },
  {
    name: "secret set",
    section: "secret",
    summary: "資格を登録する（標準入力から読む）",
    usage: ["secret set <id> --kind <kind>", "secret set <id> --kind <kind> < 資格.json"],
    description: [
      "標準入力から資格を読み、~/.aicoop/secrets.json に保存します。中身は画面にもログにも出しません。",
      "端末から実行すると、貼り付けを待ちます（打った文字は画面に出ません）。",
      "static_token は、トークンだけを貼っても受け付けます。",
      "Claude へのログインは資格ではありません。aicoop login を使います（anthropic_oauth は、もう登録できません。D-77）。",
      "GitHub は、ふつうは登録しません：制御サーバーが動く場所で gh auth login すれば、そのログインを使います（資格 github を登録すると、そちらを使います）。",
      "",
      "<kind> と中身",
      '  static_token      {"token": "..."}',
      '  github_app        {"app_id": 123, "installation_id": 456, "private_key": "-----BEGIN ..."}',
      '  google_oauth      {"client_id": "...", "client_secret": "...", "refresh_token": "..."}',
    ],
    options: [
      {
        name: "kind",
        type: "string",
        value: "<kind>",
        description: "static_token・github_app・google_oauth のどれか",
        required: true,
      },
    ],
    positionals: [
      {
        name: "id",
        required: true,
        description: "資格の ID（サービスの ID と同じにする。例：github）",
      },
    ],
    examples: [
      {
        command: "secret set github --kind github_app < github-app.json",
        note: "ファイルから登録する",
      },
    ],
    related: ["secret list", "secret rm", "check"],
    load: () => import("./commands/secret.ts").then((m) => ({ run: m.runSet })),
  },
  {
    name: "secret list",
    section: "secret",
    summary: "資格の ID・種類・更新日時を表示する（中身は出さない）",
    usage: ["secret list [--json]"],
    options: [json("一覧")],
    positionals: [],
    examples: [{ command: "secret list", note: "登録した資格を見る" }],
    related: ["secret set", "secret rm"],
    load: () => import("./commands/secret.ts").then((m) => ({ run: m.runList })),
  },
  {
    name: "secret rm",
    section: "secret",
    summary: "資格を消す",
    usage: ["secret rm <id> [--yes]"],
    description: [
      "端末から実行すると、消してよいか確かめます。スクリプトからは --yes を付けます。",
    ],
    options: [{ name: "yes", short: "y", type: "boolean", description: "確かめずに消す" }],
    positionals: [{ name: "id", required: true, description: "消す資格の ID" }],
    examples: [{ command: "secret rm github", note: "github の資格を消す" }],
    related: ["secret list", "secret set"],
    load: () => import("./commands/secret.ts").then((m) => ({ run: m.runRm })),
  },
  {
    name: "run",
    section: "work",
    summary: "手動で仕事を頼む（タスクを作る）",
    usage: [
      "run <member> --purpose <文> --done-when <文> [--context <文>] [--thread <名>] [--timeout <分>] [--wait]",
    ],
    description: [
      "社員にタスクを作り、順番待ちに入れます。作ったら、すぐにタスクの ID を表示して終わります",
      "（--wait なら、終わるまで待って結果を表示します）。",
    ],
    options: [
      { name: "purpose", type: "string", value: "<文>", description: "目的", required: true },
      {
        name: "done-when",
        type: "string",
        value: "<文>",
        description: "完了の条件（確かめられる形で具体的に）",
        required: true,
      },
      {
        name: "context",
        type: "string",
        value: "<文>",
        description: "背景・知っておいてほしいこと",
      },
      {
        name: "thread",
        type: "string",
        value: "<名>",
        description: "スレッドの名前。同じ名前なら前の会話の続きから（既定：毎回新しい会話）",
      },
      {
        name: "timeout",
        type: "string",
        value: "<分>",
        description: "時間制限（1〜55分。既定：aicoop.yaml の task.timeout_minutes）",
      },
      { name: "wait", type: "boolean", description: "終わるまで待って、結果を表示する" },
      json("作ったタスク"),
    ],
    positionals: [
      { name: "member", required: true, description: "仕事をする社員の ID（members.yaml）" },
    ],
    examples: [
      {
        command:
          'run dev-implementer --purpose "README の誤字を直す" --done-when "PR を出して URL を報告した"',
        note: "開発部の実装AIに頼む",
      },
      {
        command:
          'run sales-researcher --purpose "競合を調べる" --done-when "/work/research/ に md がある" --wait',
        note: "終わるまで待つ",
      },
    ],
    related: ["tasks", "logs", "cancel"],
    load: () => import("./commands/run.ts"),
  },
  {
    name: "ceo",
    section: "work",
    summary: "CEO に頼む（CEO が部署に仕事を振る）",
    usage: ['ceo "<メッセージ>" [--json]'],
    description: [
      "CEO（部署 ceo の社員。設計書 5.11）との会話に発言します（設計書 5.17。aicoop chat ceo と同じ会話）。",
      "CEO は頼みごとを部署に振り、返事でまとめて伝えます。CEO は承認・資格の付与・設定の変更はできません。",
      "CEO が設定にいなければ、エラーになります。",
    ],
    options: [json("作ったタスク")],
    positionals: [
      {
        name: "message",
        required: true,
        description: 'CEO に頼むこと（2000文字まで。空白を含むときは "" で囲む）',
      },
    ],
    examples: [{ command: 'ceo "来週の発表の準備を、部署に振って進めて"', note: "CEO に頼む" }],
    related: ["chat", "tasks", "logs", "run"],
    load: () => import("./commands/ceo.ts"),
  },
  {
    name: "chat",
    section: "work",
    summary: "CEO・社員・部署の部屋と話す（返事を流して出す）",
    usage: [
      "chat [--json]",
      "chat <社員ID|#部署ID|会話ID> [--json]",
      'chat <社員ID|#部署ID|会話ID> "<発言>" [--json]',
      'chat <社員ID|#部署ID> "<発言>" --new [--json]',
      "chat <社員ID> --sessions [--json]",
      'chat <社員ID> --fork <スレッド> "<発言>" [--json]',
    ],
    description: [
      "オーナーと AI の社員1人（CEO を含む）の会話と、部署の部屋で話します（設計書 5.17）。",
      "発言は、その相手のいちばん新しい会話（なければ作る。--new なら新しく作る）に足され、",
      "返事の文と、使っている道具の名前が流れてきます。返事が届いたら終わります。",
      "同じ会話では、社員は前の話の続きから返事をします。Ctrl+C で、そのターンを止めます。",
      "部署の部屋では、@社員ID で呼んだ社員だけが発言を受け取ります（呼ばなければ部署の受け手）。",
      "相手だけを書けば最近の発言を、何も書かなければ会話の一覧を出します。",
      "相手の代わりに会話の ID（v_ で始まる。一覧と --sessions に出ます）を書けば、その会話の続きで話します。",
      "--sessions は、その社員との1対1の会話と、仕事のセッション（トリガー・依頼票・手動の仕事の続き）の一覧です。",
      "--fork は、仕事のセッションの続きから新しい会話を作って話します（元の仕事のセッションには書き込みません）。",
      "会話を作るときは、最初の発言と一緒に送ります（断られたら会話は残りません）。",
    ],
    options: [
      {
        name: "new",
        type: "boolean",
        description:
          "新しい会話を作って話す（前の話を引き継がない。社員と話すときの題は発言の1行目）",
      },
      {
        name: "sessions",
        type: "boolean",
        description: "その社員のセッション（1対1の会話と仕事のセッション）の一覧を出す",
      },
      {
        name: "fork",
        type: "string",
        value: "<スレッド>",
        description:
          "その仕事のセッションの続きから、新しい会話として話す（元には書き込まない。スレッドは --sessions に出ます）",
      },
      json("会話の一覧・発言・返事・セッションの一覧"),
    ],
    positionals: [
      {
        name: "target",
        required: false,
        description:
          "話す相手：社員 ID（例：ceo）、# を付けた部署 ID（例：#dev。部署の部屋）、会話の ID（v_ で始まる）",
      },
      {
        name: "message",
        required: false,
        description: '発言（4000文字まで。空白を含むときは "" で囲む）',
      },
    ],
    examples: [
      { command: 'chat ceo "一緒に会社を作ろう"', note: "CEO と話す" },
      {
        command: 'chat "#dev" "@dev-reviewer この PR を見て"',
        note: "開発部の部屋でレビューAI を呼ぶ",
      },
      { command: "chat ceo", note: "CEO との最近の発言" },
      { command: "chat", note: "会話の一覧" },
      {
        command: "chat dev-implementer --sessions",
        note: "社員の過去のセッション（1対1の会話と仕事のセッション）",
      },
      {
        command: 'chat v_01JD6V8X3S0Q5W7KQ9M2T4R6YB "続きをお願いします"',
        note: "選んだ会話の続きで話す",
      },
      {
        command: 'chat dev-implementer --fork issue-42 "テストも足してください"',
        note: "仕事のセッションから分けて話す",
      },
      {
        command: 'chat dev-implementer "見積もりを作ってください" --new',
        note: "新しいチャット（題は発言の1行目）",
      },
    ],
    related: ["ceo", "chat rm", "tasks", "logs"],
    load: () => import("./commands/chat.ts"),
  },
  {
    name: "chat rm",
    section: "work",
    summary: "会話を消す（相手のいない会話をまとめて消すこともできる）",
    usage: ["chat rm <会話ID>... [--yes] [--json]", "chat rm --orphaned [--yes] [--json]"],
    description: [
      "会話と、その発言・ターンと振った仕事の結びつき・その会話の Claude のセッションの記録を消します（設計書 5.17 の13）。",
      "動いている返事があれば、止めてから消します。元には戻せません。",
      "仕事（タスク）・監査ログ・社員の記憶は残ります。振った仕事は取り消されず、そのまま進みます。",
      "--orphaned は、解雇した社員・消した部署との会話（相手がいない会話）をすべて消します。",
      "会話の ID は aicoop chat の一覧に出ます。端末では [y/N] で確かめ、スクリプトからは --yes を付けます。",
    ],
    options: [
      {
        name: "orphaned",
        type: "boolean",
        description: "相手のいない会話（解雇した社員・消した部署との会話）をすべて消す",
      },
      { name: "yes", type: "boolean", description: "確かめずに消す（端末でないときは必要）" },
      json("結果"),
    ],
    positionals: [
      {
        name: "ids",
        required: false,
        variadic: true,
        description: "消す会話の ID（v_ で始まる。いくつも並べられる。100個まで）",
      },
    ],
    examples: [
      { command: "chat rm v_01JD6V8X3S0Q5W7KQ9M2T4R6YB", note: "その会話を消す" },
      { command: "chat rm --orphaned", note: "相手のいない会話をまとめて消す" },
    ],
    related: ["chat"],
    load: () => import("./commands/chat.ts").then((m) => ({ run: m.runRemove })),
  },
  {
    name: "host-tool",
    section: "work",
    summary: "ホストの道具（ComfyUI など）を起動・停止する",
    usage: ["host-tool start <id> [--json]", "host-tool stop <id> [--json]"],
    description: [
      "host_tools.yaml に登録したホストの道具（設計書 5.12。v1 では comfyui）を起動・停止します。",
      "起動する前に、--listen 127.0.0.1・custom_nodes の中身・ComfyUI-Manager がないことを確かめ、",
      "通らなければ起動しません。start は動き始めるまで待ちます。",
    ],
    options: [json("道具の状態")],
    positionals: [
      { name: "action", required: true, description: "start（起動）か stop（停止）" },
      {
        name: "id",
        required: true,
        description: "道具の ID（host_tools.yaml の tools のキー。例：comfyui）",
      },
    ],
    examples: [
      { command: "host-tool start comfyui", note: "ComfyUI を起動する" },
      { command: "host-tool stop comfyui", note: "ComfyUI を止める" },
    ],
    related: ["status", "ceo"],
    load: () => import("./commands/host-tool.ts"),
  },
  {
    name: "memory show",
    section: "work",
    summary: "社員の記憶（ファイル・MEMORY.md・履歴）を見る",
    usage: ["memory show <member> [--commit <記録>] [--json]"],
    description: [
      "社員の記憶（設計書 D-86。~/.aicoop/data/members/<member>/memory/）の、ファイルの一覧・",
      "索引の MEMORY.md（次の実行の「あなたの記憶」に入る）・履歴（実行の前と後の記録。D-87）を出します。",
      "--commit を付けると、その記録の差分を出します。",
    ],
    options: [
      {
        name: "commit",
        type: "string",
        value: "<記録>",
        description: "その記録（履歴に出る16進数）の差分を出す",
      },
      json("記憶"),
    ],
    positionals: [
      { name: "member", required: true, description: "社員の ID（members.yaml のキー）" },
    ],
    examples: [
      { command: "memory show dev-implementer", note: "実装AIの記憶と履歴を見る" },
      {
        command: "memory show dev-implementer --commit 1a2b3c4d5e6f",
        note: "その記録の差分を見る",
      },
    ],
    related: ["memory reset", "memory restore"],
    load: () => import("./commands/memory.ts").then((m) => ({ run: m.runShow })),
  },
  {
    name: "memory reset",
    section: "work",
    summary: "社員の記憶を消す（履歴に残り、戻せる）",
    usage: ["memory reset <member> [--json]"],
    description: [
      "社員の記憶のフォルダを空にします。消す前の中身を記録してから消すので、aicoop memory restore で戻せます。",
      "その社員が動いているあいだは消せません。",
    ],
    options: [json("結果")],
    positionals: [
      { name: "member", required: true, description: "社員の ID（members.yaml のキー）" },
    ],
    examples: [{ command: "memory reset dev-implementer", note: "実装AIの記憶を消す" }],
    related: ["memory show", "memory restore"],
    load: () => import("./commands/memory.ts").then((m) => ({ run: m.runReset })),
  },
  {
    name: "memory restore",
    section: "work",
    summary: "社員の記憶を、その記録の中身に戻す",
    usage: ["memory restore <member> <記録> [--json]"],
    description: [
      "社員の記憶のフォルダを、履歴の記録（aicoop memory show に出る16進数）の中身に戻します。",
      "戻す前の中身も記録するので、また戻せます。その社員が動いているあいだは戻せません。",
    ],
    options: [json("結果")],
    positionals: [
      { name: "member", required: true, description: "社員の ID（members.yaml のキー）" },
      { name: "commit", required: true, description: "記録（16進数の7〜64文字）" },
    ],
    examples: [
      { command: "memory restore dev-implementer 1a2b3c4d5e6f", note: "その記録の中身に戻す" },
    ],
    related: ["memory show", "memory reset"],
    load: () => import("./commands/memory.ts").then((m) => ({ run: m.runRestore })),
  },
  {
    name: "tasks",
    section: "work",
    summary: "タスクの一覧（新しい順）",
    usage: ["tasks [--status <状態>[,<状態>...]] [--limit <件数>] [--json]"],
    description: [
      "状態：queued（順番待ち）・starting（起動中）・running（実行中）・done（完了）・",
      "done_without_report（報告なしで終了）・failed（失敗）・timeout（時間切れ）・",
      "waiting_limit（利用枠待ち）・blocked_host_tool（道具待ち）・cancelled（取り消し）",
    ],
    options: [
      {
        name: "status",
        type: "string",
        value: "<状態>",
        description: "この状態のタスクだけ（, で区切って複数）",
      },
      {
        name: "limit",
        type: "string",
        value: "<件数>",
        description: "表示する数（1〜500。既定：100）",
      },
      json("一覧"),
    ],
    positionals: [],
    examples: [
      { command: "tasks", note: "最近のタスク" },
      { command: "tasks --status running,queued", note: "動いているもの・待っているもの" },
    ],
    related: ["run", "logs", "status"],
    load: () => import("./commands/tasks.ts"),
  },
  {
    name: "logs",
    section: "work",
    summary: "タスクの実行の記録を表示する",
    usage: ["logs <task_id> [--follow] [--raw]"],
    description: [
      "Claude の発言・道具の呼び出しと結果・エラーを、時刻つきで読みやすく表示します。",
      "--raw なら、Claude Code の stream-json をそのまま出します（jq などに渡すとき）。",
    ],
    options: [
      {
        name: "follow",
        short: "f",
        type: "boolean",
        description: "終わるまで、増えた分を表示し続ける（Ctrl+C で止める）",
      },
      { name: "raw", type: "boolean", description: "stream-json をそのまま出す" },
    ],
    positionals: [{ name: "task_id", required: true, description: "タスクの ID（t_ で始まる）" }],
    examples: [
      { command: "logs t_01JD6V8X3S0Q5W7KQ9M2T4R6YB --follow", note: "動いているタスクを見守る" },
      {
        command: "logs t_01JD6V8X3S0Q5W7KQ9M2T4R6YB --raw | jq -c 'select(.type==\"result\")'",
        note: "結果の行だけ",
      },
    ],
    related: ["tasks", "run", "cancel"],
    load: () => import("./commands/logs.ts"),
  },
  {
    name: "cancel",
    section: "work",
    summary: "タスクを取り消す（動いていれば止める）",
    usage: ["cancel <task_id>"],
    options: [json("取り消したタスク")],
    positionals: [{ name: "task_id", required: true, description: "タスクの ID（t_ で始まる）" }],
    examples: [{ command: "cancel t_01JD6V8X3S0Q5W7KQ9M2T4R6YB", note: "取り消す" }],
    related: ["tasks", "logs"],
    load: () => import("./commands/cancel.ts"),
  },
  {
    name: "holds",
    section: "approval",
    summary: "保留（承認待ちの重い操作）の一覧・詳細",
    usage: [
      "holds [--status <状態>[,<状態>...]] [--limit <件数>] [--json]",
      "holds <hold_id> [--full] [--json]",
    ],
    description: [
      "AI社員の重い操作（メールの送信・PR のマージなど）は、送らずに保留になり、部長のレビューと",
      "オーナーの承認のあとで1回だけ送られます（5.7.1）。ここでは見るだけです。",
      "承認・却下は、承認アプリ（http://localhost:<daemon.port>/app/）でパスキーの署名で行います（P-4）。",
      "",
      "<hold_id> を書くと、要約・部長のコメント・状態・期限・元のリクエスト・再送の結果を出します。",
      "元のリクエストの本文は、先頭だけを出します（--full で全部）。",
      "",
      "状態：pending_manager（部長のレビュー待ち）・pending_owner（オーナーの承認待ち）・",
      "approved（承認済み・送信中）・replayed（送信済み）・replay_failed（送信に失敗）・",
      "rejected（却下）・expired（期限切れ）・withdrawn（取り下げ）",
    ],
    options: [
      {
        name: "status",
        type: "string",
        value: "<状態>",
        description: "この状態の保留だけ（, で区切って複数）",
      },
      {
        name: "limit",
        type: "string",
        value: "<件数>",
        description: "表示する数（1〜500。既定：100）",
      },
      {
        name: "full",
        type: "boolean",
        description: "詳細で、元のリクエストの本文・要約の本文・再送の結果を全部出す",
      },
      json("一覧・詳細"),
    ],
    positionals: [
      { name: "hold_id", required: false, description: "保留の ID（h_ で始まる）。書けば詳細" },
    ],
    examples: [
      { command: "holds --status pending_owner", note: "オーナーの承認を待っているもの" },
      { command: "holds h_01JD6V8X3S0Q5W7KQ9M2T4R6YB", note: "1件の中身を確かめる" },
      { command: "holds h_01JD6V8X3S0Q5W7KQ9M2T4R6YB --full", note: "送る本文を全部見る" },
    ],
    related: ["grants", "status", "pair"],
    load: () => import("./commands/holds.ts"),
  },
  {
    name: "grants",
    section: "approval",
    summary: "一時権限（AI社員の申請を含む）の一覧",
    usage: ["grants [--status <状態>[,<状態>...]] [--limit <件数>] [--json]"],
    description: [
      "AI社員が request_access で申請した一時権限と、その状態です（5.7.3）。ここでは見るだけです。",
      "承認・却下は、承認アプリ（http://localhost:<daemon.port>/app/）でパスキーの署名で行います（P-4）。",
      "",
      "状態：pending_manager（部長のレビュー待ち）・pending_owner（オーナーの承認待ち）・",
      "active（有効）・rejected（却下）・expired（期限切れ）・withdrawn（取り下げ）",
    ],
    options: [
      {
        name: "status",
        type: "string",
        value: "<状態>",
        description: "この状態の一時権限だけ（, で区切って複数）",
      },
      {
        name: "limit",
        type: "string",
        value: "<件数>",
        description: "表示する数（1〜500。既定：100）",
      },
      json("一覧"),
    ],
    positionals: [],
    examples: [
      { command: "grants --status pending_owner", note: "オーナーの承認を待っている申請" },
      { command: "grants --status active", note: "いま効いている一時権限" },
    ],
    related: ["holds", "status", "pair"],
    load: () => import("./commands/grants.ts"),
  },
  {
    name: "pair",
    section: "device",
    summary: "承認アプリの端末を登録する（スマホは QR コード、--local はこの PC のブラウザ）",
    usage: ["pair", "pair --local"],
    description: [
      "aicoop pair：QR コード（中継の承認アプリの URL と1回限りのコード）を出します。スマホで読んで",
      "パスキーを作ると、ここに確認コードと端末の名前が出ます。先に aicoop relay register が要ります。",
      "aicoop pair --local：1回限りのコード（10分で失効）と承認アプリの URL を出します。PC のブラウザで",
      "開いてコードを入れ、パスキーを作ると、ここに確認コードと端末の名前が出ます。",
      "どちらも、スマホ・ブラウザに出た確認コードと同じなら y を押すと、端末が有効になります（それまでは、",
      "その端末でログインも承認もできません）。Ctrl+C で取りやめます。確認コードを見比べるので、端末から実行してください。",
    ],
    options: [
      {
        name: "local",
        type: "boolean",
        description: "この PC のブラウザ（http://localhost）を登録する",
      },
    ],
    positionals: [],
    examples: [
      { command: "pair", note: "スマホを承認アプリの端末にする（中継を使う）" },
      { command: "pair --local", note: "この PC のブラウザを承認アプリの端末にする" },
    ],
    related: ["devices", "devices revoke"],
    load: () => import("./commands/pair.ts"),
  },
  {
    name: "relay register",
    section: "device",
    summary: "中継に会社を登録する（スマホ・プッシュ通知・GitHub の Webhook を使うとき）",
    usage: ["relay register [--secret <合言葉>] [--json]"],
    description: [
      "aicoop.yaml の relay.url の中継に会社を登録し、会社トークンを受け取って state/relay.json に置きます。",
      "制御サーバーがそのまま中継につなぎます。GitHub の Webhook の URL を表示します（秘密は aicoop secret set github-webhook）。",
      "中継が合言葉（REGISTRATION_SECRET）を求めるときは --secret で渡します。",
    ],
    options: [
      {
        name: "secret",
        type: "string",
        value: "<合言葉>",
        description: "中継の会社の登録の合言葉（自分で建てた中継に設定したもの）",
      },
      json("登録の結果"),
    ],
    positionals: [],
    examples: [{ command: "relay register", note: "中継に会社を登録する" }],
    related: ["relay status", "pair"],
    load: () => import("./commands/relay.ts").then((m) => ({ run: m.runRegister })),
  },
  {
    name: "relay status",
    section: "device",
    summary: "中継の登録と、つながっているかを見る",
    usage: ["relay status [--json]"],
    description: ["中継の URL・登録・つながっているか・GitHub の Webhook の URL を出します。"],
    options: [json("中継の状態")],
    positionals: [],
    examples: [{ command: "relay status", note: "中継につながっているか見る" }],
    related: ["relay register", "pair"],
    load: () => import("./commands/relay.ts").then((m) => ({ run: m.runStatus })),
  },
  {
    name: "open",
    section: "device",
    summary: "承認アプリをブラウザで開く（足りなければ、設定の雛形・起動・端末の登録から）",
    usage: ["open", "open --launcher"],
    description: [
      "設定がなければ aicoop init と同じ雛形（会社の名前は「わたしの会社」）を作り、制御サーバーが",
      "動いていなければ裏で起動して、承認アプリ（http://localhost:<daemon.port>/app/）をブラウザで開きます。",
      "端末が1台もなければ、端末の登録から始めます（コードを入れた URL を開きます）。ブラウザでパスキーを作ると",
      "確認コードが出るので、ブラウザの数字と同じなら y を押します（それまで端末は有効になりません）。",
      "ブラウザは macOS は open、Linux は xdg-open、WSL は wslview か Windows の既定のブラウザ（cmd.exe の start）",
      "で開きます。開けなければ URL を出します。",
      "--launcher は Windows のランチャー（scripts/windows/aicoop-launcher.ps1）向けで、1行1つの JSON を出し、",
      "確認コードの答え（yes か no）を標準入力から読みます。",
    ],
    options: [
      {
        name: "launcher",
        type: "boolean",
        description: "ランチャー向けの機械の形（JSON の行）で出す。ブラウザは開かない",
      },
    ],
    positionals: [],
    examples: [
      { command: "open", note: "承認アプリを開く（初めてなら、端末の登録から）" },
      { command: "open --launcher", note: "Windows のスタートメニューの「AIcoop」が使う" },
    ],
    related: ["pair", "start", "init", "devices"],
    load: () => import("./commands/open.ts"),
  },
  {
    name: "devices",
    section: "device",
    summary: "承認アプリの端末の一覧",
    usage: ["devices [--json]", "devices revoke <id> [--yes]"],
    description: ["取り消した端末も、取り消した時刻とともに出します。"],
    options: [json("一覧")],
    positionals: [],
    examples: [{ command: "devices", note: "登録した端末を見る" }],
    related: ["devices revoke", "pair"],
    load: () => import("./commands/devices.ts").then((m) => ({ run: m.runList })),
  },
  {
    name: "devices revoke",
    section: "device",
    summary: "承認アプリの端末を取り消す（なくしたとき）",
    usage: ["devices revoke <id> [--yes]"],
    description: [
      "取り消した端末では、ログインも承認もできなくなります。ログイン中のセッションも、すぐ無効になります。",
      "端末から実行すると、取り消してよいか確かめます。スクリプトからは --yes を付けます。",
    ],
    options: [
      { name: "yes", short: "y", type: "boolean", description: "確かめずに取り消す" },
      json("取り消した端末"),
    ],
    positionals: [{ name: "id", required: true, description: "端末の ID（d_ で始まる）" }],
    examples: [
      { command: "devices revoke d_01JD6V8X3S0Q5W7KQ9M2T4R6YB", note: "なくした端末を取り消す" },
    ],
    related: ["devices", "pair"],
    load: () => import("./commands/devices.ts").then((m) => ({ run: m.runRevoke })),
  },
  {
    name: "audit verify",
    section: "record",
    summary: "監査ログのつながりを確かめる",
    usage: ["audit verify [--json]"],
    description: [
      "state.db の監査ログを最初から最後まで読み、ハッシュのつながりが壊れていないかを確かめます。",
      "daemon が動いていなくても使えます。終了コード：通れば 0、壊れていれば 1。",
    ],
    options: [json("結果")],
    positionals: [],
    examples: [{ command: "audit verify", note: "記録が書き換えられていないかを確かめる" }],
    related: ["status"],
    load: () => import("./commands/audit.ts"),
  },
];

/** 名前の前半だけで、まとまりになっているもの（`aicoop secret` → set・list・rm） */
export const GROUPS: Readonly<Record<string, string>> = {
  secret: "資格を登録する・一覧を見る・消す",
  image: "vm の箱のイメージを作る",
  audit: "監査ログを確かめる",
  memory: "社員の記憶を見る・消す・戻す",
};

/** よく打たれる別の言い方と、正しいコマンド（実行はせず、案内だけする） */
export const SYNONYMS: Readonly<Record<string, string>> = {
  ps: "tasks",
  list: "tasks",
  ls: "tasks",
  task: "tasks",
  log: "logs",
  kill: "cancel",
  abort: "cancel",
  verify: "audit verify",
  build: "image build",
  secrets: "secret list",
  setup: "init",
  validate: "check",
  lint: "check",
  info: "status",
  hold: "holds",
  grant: "grants",
  pending: "holds --status pending_owner",
  restart: "stop と aicoop start",
  serve: "daemon",
  "secret ls": "secret list",
  "secret show": "secret list",
  "secret add": "secret set",
  "secret put": "secret set",
  "secret delete": "secret rm",
  "secret remove": "secret rm",
  "secret del": "secret rm",
  "secret unset": "secret rm",
  "image create": "image build",
  "image make": "image build",
  "audit check": "audit verify",
  "audit validate": "audit verify",
  device: "devices",
  pairing: "pair --local",
  unpair: "devices revoke",
  "devices list": "devices",
  "devices ls": "devices",
  "devices show": "devices",
  "devices rm": "devices revoke",
  "devices remove": "devices revoke",
  "devices delete": "devices revoke",
  "devices del": "devices revoke",
  "devices disable": "devices revoke",
};

/**
 * ないコマンドと、その理由（実行はせず、案内だけする）。
 * 承認をするコマンドは作らない（9.1・P-4：承認は承認アプリのパスキーの署名だけで行う）
 */
const NO_APPROVAL_COMMAND: readonly string[] = [
  "承認をするコマンドはありません。承認・却下は、承認アプリでパスキーの署名で行います（設計書 9.1・P-4）",
  "承認アプリは、daemon が動いている PC のブラウザで http://localhost:<daemon.port>/app/ を開きます（端末の登録：aicoop pair --local）",
];

/** 保留・一時権限のあとに続けて書かれそうな、承認・却下の言い方（`aicoop holds approve <id>` など） */
const APPROVAL_WORDS = ["approve", "reject", "accept", "deny", "sign", "pass", "decide"] as const;

export const NOT_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  approve: NO_APPROVAL_COMMAND,
  reject: NO_APPROVAL_COMMAND,
  accept: NO_APPROVAL_COMMAND,
  deny: NO_APPROVAL_COMMAND,
  sign: NO_APPROVAL_COMMAND,
  approvals: NO_APPROVAL_COMMAND,
  ...Object.fromEntries(
    ["holds", "grants", "hold", "grant"].flatMap((noun) =>
      APPROVAL_WORDS.map((w) => [`${noun} ${w}`, NO_APPROVAL_COMMAND]),
    ),
  ),
};

export function findCommand(name: string): CommandDef | undefined {
  return COMMANDS.find((c) => c.name === name);
}
