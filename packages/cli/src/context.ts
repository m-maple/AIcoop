/**
 * コマンドが外の世界に触れるところ（標準入出力・環境変数・時計・HTTP・プロセス）。
 * テストでは偽物を差し込む（`src/testing/harness.ts`）。
 */
import type { AlpinePackageIndex, BuildImageOptions, BuildImageResult } from "@aicoop/box-gondolin";
import type { BoxDrivers, GhStatus, ImageBuildRunner, ReadinessItem } from "@aicoop/daemon";
import type { DaemonEntry } from "./commands/daemon-entry.ts";

export interface OutputStream {
  write(text: string): void;
  readonly isTTY: boolean;
  /** 端末の幅（分からなければ undefined） */
  readonly columns?: number | undefined;
}

/** 標準入力。端末なら setRawMode で、打った文字を画面に出さずに読める */
export interface InputStream {
  readonly isTTY: boolean;
  setRawMode?(mode: boolean): void;
  /** 届いた分を渡す。戻り値で受け取りをやめる */
  subscribe(onData: (chunk: Buffer) => void, onEnd: () => void): () => void;
}

/** `aicoop start` が裏で起こした daemon */
export interface SpawnedDaemon {
  readonly pid: number;
  /** 終わったら終了コード（シグナルなら null）で解決する */
  readonly exited: Promise<number | null>;
}

export interface CliDeps {
  readonly fetch: typeof fetch;
  readonly now: () => Date;
  readonly sleep: (ms: number) => Promise<void>;
  /** Ctrl+C（SIGINT・SIGTERM）を受けたら呼ぶ。戻り値で登録を外す */
  readonly onInterrupt: (handler: () => void) => () => void;
  /** 制御サーバーの本体（`@aicoop/daemon` の startDaemon と、実行の startRun） */
  readonly loadDaemonEntry: () => Promise<DaemonEntry | null>;
  /** 箱のドライバー（vm は Gondolin） */
  readonly createDrivers: (home: string, platform: NodeJS.Platform) => Promise<BoxDrivers>;
  readonly buildImage: (options: BuildImageOptions) => Promise<BuildImageResult>;
  /**
   * D-383 の2：Alpine の索引（main・community）を1回取ってくる。`aicoop image build` が、作り始める前に
   * すべての部署の packages を確かめるのに使う。止める合図が来たら、取るのをやめる
   */
  readonly loadAlpineIndex: (signal: AbortSignal) => Promise<AlpinePackageIndex>;
  /**
   * D-352 の7：止められて残った作りかけ（名前の pid が生きていないもの）を消す。消した・戻したものを文で返す。
   * `aicoop image build` がロックを取ったあとに呼ぶ
   */
  readonly cleanupImageLeftovers: (home: string) => Promise<readonly string[]>;
  /**
   * 準備の画面（5.14 の3の4）から、`aicoop image build` を子のプロセスで動かす（`aicoop daemon` が daemon に差し込む）。
   * 出力を1行ずつ渡す
   */
  readonly runImageBuild: ImageBuildRunner;
  /** `aicoop daemon --background --home <home>` を裏で起こす。標準出力・標準エラーは logFile へ */
  readonly spawnDaemon: (home: string, logFile: string) => SpawnedDaemon;
  readonly isProcessAlive: (pid: number) => boolean;
  /** PATH から実行ファイルを探す（見つからなければ null） */
  readonly which: (command: string) => string | null;
  /** ファイルが読み書きできるか（/dev/kvm の確認） */
  readonly canAccess: (path: string) => boolean;
  /**
   * システムの小さなファイルを読む（D-109：AppArmor の制限。`/proc/sys/...` など）。なければ・読めなければ null
   */
  readonly readSystemText: (path: string) => string | null;
  /**
   * ブラウザなどを開くコマンド（`xdg-open <url>` など）を、待たずに裏で起こす（aicoop open・aicoop start）。
   * 起こせたら true。シェルは通さない。`cwd` は起こす場所、`windowsInterop` は WSL から Windows のプログラムを
   * 起こすとき（`WSL_INTEROP` を替える。D-342 の2）
   */
  readonly launchDetached: (
    argv: readonly string[],
    options?: { readonly cwd?: string; readonly windowsInterop?: true },
  ) => Promise<boolean>;
  /** ふつうのファイルがあるか（WSL の Windows の cmd.exe を探す。D-342 の2） */
  readonly isFile: (path: string) => boolean;
  /** WSL の中で動いているか（/proc/version に microsoft） */
  readonly isWsl: () => boolean;
  /** `wslinfo --networking-mode` の答え（`nat`・`mirrored` など）。確かめられなければ null（D-57） */
  readonly wslNetworkingMode: () => string | null;
  /**
   * GitHub CLI（gh）のログインの状態（`gh auth status`。D-81・D-83）。アカウント名とスコープだけで、
   * トークンは読まない
   */
  readonly ghStatus: (hostname: string) => Promise<GhStatus>;
  /**
   * 端末の画面を使うコマンドを、端末にそのままつないで動かす（aicoop login の公式の `claude auth login`。D-77）。
   * 入力も出力も記録しない。`env` はこのプロセスの環境変数に重ねる（`CLAUDE_CONFIG_DIR`。D-89）。
   * 終了コード（起こせなければ null）を返す
   */
  readonly runInteractive: (
    argv: readonly string[],
    env?: Readonly<Record<string, string>>,
  ) => Promise<number | null>;
  /**
   * Claude へのログインの項目（準備の確認の `claude:login`。D-77）。AI 社員専用の場所（`home` の `claude/`。D-89）で
   * 公式の Claude Code にログインしたかを、ログインのファイルの中身を開かずに確かめる
   */
  readonly claudeLogin: (home: string) => Promise<ReadinessItem>;
}

export interface CliContext {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  /** OS のホームディレクトリ（`~` の展開に使う） */
  readonly userHome: string;
  readonly stdout: OutputStream;
  readonly stderr: OutputStream;
  readonly stdin: InputStream;
  readonly deps: CliDeps;
}
