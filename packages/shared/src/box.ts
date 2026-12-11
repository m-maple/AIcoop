/**
 * 差し替えのための境界：箱（4.4）。
 *
 * 箱の実装は、このインターフェースを通してだけ使う。Gondolin や srt を直接呼ぶのは、
 * それぞれのドライバー（`packages/box-*`、`packages/daemon/src/box/host.ts`）の中だけにする。
 */
import type { LocalDestination } from "./local-destination.ts";

export type BoxKind = "vm" | "srt" | "none";

/** 箱で動かすもの（D-216） */
export type BoxPurpose = "claude" | "mcp_server";

export interface BoxSpec {
  readonly groupId: string;
  /** この実行で動く社員（箱の中で同時に動くのは1人だけ。5.1.3） */
  readonly memberId: string;
  readonly runId: string;
  readonly kind: BoxKind;
  /**
   * 箱で動かすもの。既定 `claude`（社員の Claude Code。`exec` だけ）。`mcp_server` は手元の MCP サーバー
   * （srt だけ。`spawnStdio` だけ。D-216）。違うほうを呼ぶと、ドライバーは断る
   */
  readonly purpose?: BoxPurpose;
  /** vm のみ */
  readonly memoryMiB?: number;
  /** vm のみ */
  readonly cpus?: number;
  /**
   * vm のみ：使うイメージ（`aicoop image build` で作ったもの）。
   * なければドライバーの既定のイメージを使う（5.1.8）。
   */
  readonly image?: string;
  /** 5.1.7 */
  readonly mounts: readonly Mount[];
  /**
   * 書き込めるマウントの中で、箱の中から中身は読み書きできるが、名前の付け替え（`rename` の元・先）・
   * 削除・同じ名前でのフォルダ・シンボリックリンクの作成をさせないファイル（箱の中のパス。AI 社員専用の
   * Claude のログインのハードリンク。D-78・D-90）。Claude Code は名前を付け替えられないとその場で書くので、
   * 更新したトークンがハードリンクの元（ホストの共有のログイン）に入る
   */
  readonly pinnedFiles?: readonly string[];
  /** 箱の中の環境変数（設定のパスなど）。本物の資格は入れない。資格は `secrets` で渡す */
  readonly env: Readonly<Record<string, string>>;
  /**
   * 本物の資格（5.2.1）。ドライバーは仮の札を作り、箱の中には仮の札だけを環境変数 `env` で渡す。
   * 仮の札は、資格プロキシの判定が `forward` を返したリクエストのヘッダーで、`hosts` 宛てのときだけ本物に置き換わる。
   */
  readonly secrets: readonly BoxSecret[];
  /** 5.1.4 */
  readonly network: NetworkPolicy;
}

export interface Mount {
  readonly hostPath: string;
  readonly guestPath: string;
  readonly readOnly: boolean;
}

export interface BoxSecret {
  /** 箱の中での環境変数の名前（サービス定義の `secret.env`） */
  readonly env: string;
  /** 置き換えてよい宛先（サービス定義の `hosts`） */
  readonly hosts: readonly string[];
  /** 本物の値。ログ・エラーメッセージに出してはならない（5.2.8、11.5） */
  readonly value: string;
  /**
   * 平文の HTTP のヘッダーでも置き換えてよいか（D-272）。`network: local` で `scheme: http` のサービスだけ
   * `true`。それ以外（書かない・`false`）は、今までどおり HTTPS のときだけ置き換える
   */
  readonly allowHttp?: boolean;
  /**
   * 5.2.1 の6（D-366）：書けば、仮の札をヘッダーでは置き換えず、https のクエリのこの名前の項目でだけ、
   * `placeQuerySecret` の決まりで置き換える（決まりに合わなければ `secret_misplaced` で送らない）。
   * 鍵を入れて送ったリクエストの応答は、本物の値を箱へ戻さない（`redirect_refused`）
   */
  readonly queryParam?: string;
}

export interface NetworkPolicy {
  /** Anthropic 宛て（5.2.7）。中身を開かずに素通しする */
  readonly passthroughHosts: readonly string[];
  /**
   * 道具ゲートのポート（5.3.1）。vm では `aicoop.internal:80` を、srt では `127.0.0.1:<ポート>` をここへ向ける。
   * `null` は道具ゲートに届かない箱（手元の MCP サーバーの箱。D-216）。vm のドライバーは `null` を断る
   */
  readonly gatewayPort: number | null;
  /** 資格プロキシ（vm・srt。D-54）。箱から外へ出る HTTP/HTTPS のリクエストごとに呼ばれる */
  readonly onRequest: (req: ProxiedRequest) => Promise<ProxyDecision>;
  /**
   * D-267：オーナーが登録した、ループバック・LAN にある宛先（host:port）で、この箱（役職）が使ってよいもの。
   * その host:port ちょうどにだけ、名前解決のあとのアドレスがローカルの網なら届く（`isBlockedAddressFor`）。
   * 書かなければ空（内向きのアドレスへはどこへも届かない。5.1.4）
   */
  readonly localDestinations?: readonly LocalDestination[];
  /**
   * D-271 の3：設定に登録したすべての `network: local` のサービスの宛先（host:port。社員によらない）。
   * `localDestinations` にないものでも、名前解決のあとのアドレスがインターネットのものなら届かない
   * （`isBlockedAddressFor` の `localOnly`）。渡していない宛先が DNS の書き換えでインターネットへ出ないように。
   * 書かなければ空
   */
  readonly localOnlyDestinations?: readonly LocalDestination[];
}

/** 箱から外へ出ようとしている HTTP/HTTPS のリクエスト */
export interface ProxiedRequest {
  readonly method: string;
  readonly protocol: "http" | "https";
  /** 小文字のホスト名（ポートは含めない） */
  readonly host: string;
  readonly port: number;
  /** パス。クエリ文字列を含む（照合には使わない） */
  readonly path: string;
  /**
   * ヘッダー（名前は小文字）。仮の札はまだ置き換わっていない。
   * ログに書くときは値を伏せ字にする（11.5）。
   */
  readonly headers: Readonly<Record<string, string>>;
  /** 本文のバイト数（分かるときだけ） */
  readonly bodyBytes: number | null;
  /** 本文を読む（保留で保存するときだけ使う。5.2.6） */
  readonly readBody: () => Promise<Uint8Array>;
  /**
   * D-366 の8：判定が forward なら、ドライバーがクエリに本物を入れる仮の札（5.2.1 の6 の決まりで確かめ、
   * 置き換えると決めたときだけ）。保留に保存するとき、これだけを別の伏せ字にして、再送で本物にする
   */
  readonly querySecretPlaceholder?: string;
}

export type ProxyDecision =
  /** そのまま外へ送る。仮の札はこのときだけ本物に置き換わる（5.2.1 の2） */
  | { readonly action: "forward" }
  /** 外へ送らず、この応答を箱へ返す（拒否・保留。5.2.5） */
  | {
      readonly action: "respond";
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      readonly body: string;
    };

export interface ExecLine {
  readonly stream: "stdout" | "stderr";
  readonly line: string;
}

export type ExecHandle = AsyncIterable<ExecLine> & { readonly exitCode: Promise<number> };

/** 標準入出力をつないだまま動かすコマンド（手元の MCP サーバー。D-216） */
export type StdioHandle = ExecHandle & {
  /** 標準入力へ書く（そのまま。改行は書く側が付ける）。終わったあとは捨てる */
  write(chunk: string): void;
};

export interface Box {
  exec(
    cmd: readonly string[],
    opts: { readonly cwd: string; readonly env?: Readonly<Record<string, string>> },
  ): ExecHandle;
  /**
   * 標準入出力をつないだまま1つのコマンドを動かす（`purpose: "mcp_server"` の箱だけ。srt のドライバーだけが持つ。
   * D-216）。標準出力・標準エラーは行ごとに読む
   */
  spawnStdio?(
    cmd: readonly string[],
    opts: { readonly cwd: string; readonly env?: Readonly<Record<string, string>> },
  ): StdioHandle;
  /** 動いているコマンドを止める（時間切れ・取り消し。5.5.5） */
  kill(): Promise<void>;
  /** 箱を壊す（5.1.7）。何度呼んでもよい */
  destroy(): Promise<void>;
}

export interface BoxDriver {
  readonly kind: BoxKind;
  create(spec: BoxSpec): Promise<Box>;
}
