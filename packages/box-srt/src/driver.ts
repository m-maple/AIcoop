/**
 * `srt` の箱のドライバー（4.4、5.1.2、D-50）。Anthropic sandbox-runtime の `srt` コマンドで、
 * ホストに入っている Claude Code（5.1.8 の4）を包んで動かす。
 *
 * - 箱を作るとき：`daemon.home` の中（`tmpParent`）に箱の一時フォルダを作り、その箱の srt の設定
 *   （settings.ts）を書く。ホストの `~/.srt-settings.json` は読まず、書き換えない（5.3.8 の1 と同じ考え方）
 * - `exec`：`srt --settings <箱の設定> -- /usr/bin/env -u NO_PROXY -u no_proxy <claude> ...` を子のプロセスで動かす。
 *   srt は箱の中の `NO_PROXY` に `127.0.0.1` を入れるが、箱の中は別のネットワーク名前空間なので、
 *   道具ゲート（`127.0.0.1:<ポート>`）には srt のプロキシを通さないと届かない（D-52、16章 V-5）
 * - 動かせるのは `claude` と、中身の SHA-256 が決まった作業ツリーの台本（D-302 の2）だけ。作業ディレクトリは
 *   書き込めるマウント（作業フォルダ・ホーム）の中だけ
 * - 環境変数は、渡されたものと PATH・LANG だけ。daemon の環境変数は引き継がない。BoxSpec.env と exec の環境変数は、
 *   箱の中のコマンドにだけ（`/usr/bin/env` の引数で）渡し、箱の外で動く srt のプロセスには渡さない（D-216 の7）
 * - 手元の MCP サーバーの箱では、出力の1行（4 MiB）と、読み手に渡す前にためる量（16 MiB）に上限を置き、
 *   ためている途中で超えたら止める（D-216 の4）
 * - 止めるときは、子のプロセスのグループごと止める（SIGTERM、待っても終わらなければ SIGKILL）
 * - 箱ごとに資格プロキシ（proxy.ts、D-54）を開き、srt の `httpProxyPort`・`socksProxyPort` にそのポートを渡す。
 *   箱の環境変数には、仮の札・CA の証明書のパス・git の資格ヘルパー（5.1.8 の5）を入れる
 * - 壊すときは、仮の札を無効にしてプロキシを閉じ、箱の一時フォルダ（設定ファイル・CA の証明書を含む）を消す
 * - 手元の MCP サーバーの箱（`purpose: "mcp_server"`。D-216）：claude は探さず、`spawnStdio` で、この daemon の
 *   node と、読み取り専用のマウント（入れたフォルダ）の中のファイルだけを、標準入出力をつないで動かす。`exec` は断る。
 *   道具ゲートのポートが `null` なら、srt の許可リストにも、資格プロキシの素通しにも入れない
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { rootCertificates } from "node:tls";
import {
  type Box,
  type BoxDriver,
  type BoxSpec,
  type ExecHandle,
  type ExecLine,
  type StdioHandle,
  WORKTREE_SCRIPT_SHA256,
} from "@aicoop/shared";
import { type SrtProxy, type SrtProxyOptions, startSrtProxy } from "./proxy.ts";
import { systemReadPaths } from "./readable.ts";
import { assertSafePath, buildSrtSettings } from "./settings.ts";

/** 箱の中で NO_PROXY を外すのに使う（Linux・macOS のどちらにもある） */
export const ENV_COMMAND = "/usr/bin/env";

/** Linux で srt が使うコマンド（sandbox-runtime の README の Platform-Specific Dependencies） */
export const LINUX_REQUIRED_COMMANDS: readonly string[] = Object.freeze(["bwrap", "socat", "rg"]);
/** macOS で srt が使うコマンド（Seatbelt は OS に入っている） */
export const DARWIN_REQUIRED_COMMANDS: readonly string[] = Object.freeze(["rg"]);

export interface SrtDriverOptions {
  /** 箱から読めなくするフォルダ（`daemon.home` とオーナーのホーム。D-51）。ほかも `/` から禁止する（D-56） */
  readonly denyRead: readonly string[];
  /**
   * 箱の一時フォルダ（設定ファイルと `TMPDIR`）を作る親のフォルダ。`denyRead` の中にすると、
   * ほかの箱の一時フォルダは読めない（daemon は `~/.aicoop/runtime/` を渡す）
   */
  readonly tmpParent: string;
  /** `claude` の代わりに動かすコマンドの先頭（既定 `["claude"]`。PATH から探す）。テストでは偽の claude */
  readonly claudeCommand?: readonly string[];
  /** srt を動かすコマンドの先頭（既定：この Node.js で、依存の sandbox-runtime の `dist/cli.js`）。テストでは偽の srt */
  readonly srtCommand?: readonly string[];
  /** ほかに箱から読めるようにするフォルダ */
  readonly allowRead?: readonly string[];
  /** 箱を作る前に PATH にあるか確かめるコマンド（既定：Linux は bwrap・socat・rg、macOS は rg） */
  readonly requiredCommands?: readonly string[];
  /** テスト用：OS を差し替える */
  readonly platform?: NodeJS.Platform;
  /** SIGTERM のあと、SIGKILL にするまで待つ時間（ミリ秒、既定 5000） */
  readonly killWaitMs?: number;
  /** 資格プロキシの判定（`network.onRequest`）・外への送信で例外が起きたときに呼ぶ。ログ用 */
  readonly onProxyError?: (error: unknown) => void;
  /**
   * テスト用：動かしてよい作業ツリーの台本の SHA-256（小文字の16進64字。既定は shared の `WORKTREE_SCRIPT_SHA256`。
   * 形が違えば、どの台本も動かさない。D-302 の2）
   */
  readonly worktreeScriptSha256?: string;
  /** テスト用：資格プロキシの名前の引き方・届いてはならないアドレス・信じる CA を差し替える */
  readonly proxy?: Pick<
    SrtProxyOptions,
    "resolve" | "isBlocked" | "upstreamCa" | "passthroughPort"
  >;
}

/** 箱に CA を信じさせる環境変数（D-54）。NODE_EXTRA_CA_CERTS は足すだけなので CA だけ、ほかは丸ごと差し替えるので束 */
const CA_ONLY_ENV = ["NODE_EXTRA_CA_CERTS"] as const;
const CA_BUNDLE_ENV = [
  "SSL_CERT_FILE",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "GIT_SSL_CAINFO",
] as const;

/** vm のイメージ（box-gondolin の GIT_CONFIG。5.1.8 の3）と同じ資格ヘルパー */
const GIT_CREDENTIAL_HELPER =
  '!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f';

/** daemon の環境変数のうち、srt に引き継ぐもの（コマンドを探すためだけ） */
const INHERITED_ENV = ["PATH", "LANG"] as const;
/** ドライバーが srt のプロセスに入れる一時フォルダの名前（BoxSpec.env・exec の環境変数では変えられない） */
const DRIVER_TMP_ENV: readonly string[] = ["CLAUDE_CODE_TMPDIR", "TMPDIR"];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** D-216 の4：MCP サーバーの出力の1行の長さの上限（文字） */
export const MCP_MAX_LINE_CHARS = 4 * 1024 * 1024;
/** D-216 の4：MCP サーバーの出力を、読み手に渡す前にためておける量（文字） */
export const MCP_MAX_PENDING_CHARS = 16 * 1024 * 1024;
/** kill で止めたコマンドの終了コード（128 + SIGTERM） */
const KILLED_EXIT_CODE = 143;

export function createSrtDriver(options: SrtDriverOptions): BoxDriver {
  const platform = options.platform ?? process.platform;
  const killWaitMs = options.killWaitMs ?? 5000;
  const worktreeScriptSha256 = options.worktreeScriptSha256 ?? WORKTREE_SCRIPT_SHA256;
  return {
    kind: "srt",
    async create(spec: BoxSpec): Promise<Box> {
      if (platform === "win32") {
        throw new Error(
          "Windows では srt の箱を使えません。WSL2 の中で aicoop daemon を動かしてください（4.3 の4）",
        );
      }
      const required =
        options.requiredCommands ??
        (platform === "darwin" ? DARWIN_REQUIRED_COMMANDS : LINUX_REQUIRED_COMMANDS);
      const missing = required.filter((name) => findOnPath(name) === null);
      if (missing.length > 0) {
        throw new Error(
          `srt の箱に要るコマンドが見つかりません：${missing.join("・")}。${
            platform === "darwin"
              ? "brew install ripgrep"
              : "sudo apt-get install bubblewrap socat ripgrep（Ubuntu・Debian）"
          } などで入れてください`,
        );
      }
      const purpose = spec.purpose ?? "claude";
      if (purpose !== "claude" && purpose !== "mcp_server") {
        throw new TypeError(`箱で動かすものが不正です（${String(purpose)}）`);
      }
      // D-216：MCP サーバーの箱では claude を動かさないので、探さない
      const claude =
        purpose === "claude"
          ? resolveClaude(options.claudeCommand ?? ["claude"])
          : { argv: [] as string[], readDirs: [] as string[] };
      const srt = options.srtCommand ?? defaultSrtCommand();

      const allowRead = unique([
        // D-56：/ から禁止したうえで、OS と道具が動くのに要るものだけを許す
        ...systemReadPaths(platform, realpathOrNull),
        ...claude.readDirs,
        ...commandDirs(srt),
        ...(options.srtCommand === undefined ? [srtPackageDir()] : []),
        nodePrefix(),
        ...(options.allowRead ?? []),
      ]);

      mkdirSync(options.tmpParent, { recursive: true });
      const root = mkdtempSync(join(options.tmpParent, "srt-"));
      let proxy: SrtProxy | null = null;
      try {
        chmodSync(root, 0o700);
        const tmpDir = join(root, "tmp");
        mkdirSync(tmpDir, { mode: 0o700 });
        // srt 自身の一時フォルダ（srt のプロセスの TMPDIR）。Linux の srt はネットワークの橋のソケットを
        // os.tmpdir() に置き、箱の中へ bind するが、そのあとの /tmp の禁止（D-56）で隠れてしまう。
        // 箱から読めて書けないところに置く（ほかの箱からは daemon.home の中なので読めない）
        const srtTmpDir = join(root, "srt");
        mkdirSync(srtTmpDir, { mode: 0o700 });
        proxy = await startSrtProxy({
          network: spec.network,
          secrets: spec.secrets,
          ...(options.onProxyError === undefined ? {} : { onError: options.onProxyError }),
          ...options.proxy,
        });
        // CA の証明書（秘密鍵は置かない）。箱からは読めるが、書き込めるところの外
        const caDir = join(root, "ca");
        mkdirSync(caDir, { mode: 0o700 });
        const caPath = join(caDir, "aicoop-box-ca.pem");
        const bundlePath = join(caDir, "ca-bundle.pem");
        writeFileSync(caPath, proxy.caCertPem, { mode: 0o600 });
        writeFileSync(bundlePath, `${[proxy.caCertPem.trim(), ...rootCertificates].join("\n")}\n`, {
          mode: 0o600,
        });
        const settings = buildSrtSettings({
          spec,
          denyRead: options.denyRead,
          allowRead: [...allowRead, caDir, srtTmpDir],
          tmpDir,
          proxyPort: proxy.port,
        });
        const settingsPath = join(root, "srt-settings.json");
        writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
        return new SrtBox({
          spec,
          purpose,
          srt,
          claude: claude.argv,
          settingsPath,
          root,
          tmpDir,
          srtTmpDir,
          writable: settings.filesystem.allowWrite.filter((p) => p !== tmpDir),
          killWaitMs,
          proxy,
          boxEnv: boxEnv(proxy.placeholders, caPath, bundlePath),
          worktreeScriptSha256,
        });
      } catch (error) {
        await proxy?.close();
        rmSync(root, { recursive: true, force: true });
        throw error;
      }
    },
  };
}

interface SrtBoxInit {
  readonly spec: BoxSpec;
  /** 箱で動かすもの（D-216） */
  readonly purpose: "claude" | "mcp_server";
  readonly srt: readonly string[];
  readonly claude: readonly string[];
  readonly settingsPath: string;
  readonly root: string;
  readonly tmpDir: string;
  /** srt のプロセスの TMPDIR（橋のソケットを置く。箱の中の TMPDIR は tmpDir） */
  readonly srtTmpDir: string;
  /** 作業ディレクトリにしてよいところ（作業フォルダ・ホーム） */
  readonly writable: readonly string[];
  readonly killWaitMs: number;
  readonly proxy: SrtProxy;
  /** ドライバーが箱に入れる環境変数（仮の札・CA・git の資格ヘルパー）。BoxSpec.env より強い */
  readonly boxEnv: Readonly<Record<string, string>>;
  /** 動かしてよい作業ツリーの台本の SHA-256（D-302 の2） */
  readonly worktreeScriptSha256: string;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * D-302 の2：作業ツリーの台本の形 `/bin/sh -c <台本> aicoop-worktree prepare|finish`（5つちょうど）で、
 * 台本の中身の SHA-256 が決まった値（`sha256`）と一致するものだけ。同じ箱の中で動くので、claude がコマンドの
 * 道具で動かせることより広がらないが、制御サーバーの別の道から別の中身が来ても動かさない（多層の守り）
 */
function isWorktreeScript(cmd: readonly string[], sha256: string): boolean {
  return (
    SHA256_HEX.test(sha256) &&
    cmd.length === 5 &&
    cmd[0] === "/bin/sh" &&
    cmd[1] === "-c" &&
    typeof cmd[2] === "string" &&
    cmd[2] !== "" &&
    !cmd[2].includes("\u0000") &&
    cmd[3] === "aicoop-worktree" &&
    (cmd[4] === "prepare" || cmd[4] === "finish") &&
    createHash("sha256").update(cmd[2], "utf8").digest("hex") === sha256
  );
}

function boxEnv(
  placeholders: Readonly<Record<string, string>>,
  caPath: string,
  bundlePath: string,
): Record<string, string> {
  const env: Record<string, string> = { ...placeholders };
  for (const name of CA_ONLY_ENV) env[name] = caPath;
  for (const name of CA_BUNDLE_ENV) env[name] = bundlePath;
  if (Object.hasOwn(placeholders, "GITHUB_TOKEN")) {
    // 空の helper でほかの資格ヘルパーを消してから、仮の札を返す資格ヘルパーを足す（5.1.8 の3）
    env.GIT_CONFIG_COUNT = "2";
    env.GIT_CONFIG_KEY_0 = "credential.https://github.com.helper";
    env.GIT_CONFIG_VALUE_0 = "";
    env.GIT_CONFIG_KEY_1 = "credential.https://github.com.helper";
    env.GIT_CONFIG_VALUE_1 = GIT_CREDENTIAL_HELPER;
  }
  return env;
}

class SrtBox implements Box {
  readonly #init: SrtBoxInit;
  readonly #children = new Set<ChildProcess>();
  /** kill で止めたもの */
  readonly #killed = new WeakSet<ChildProcess>();
  #destroying: Promise<void> | null = null;

  constructor(init: SrtBoxInit) {
    this.#init = init;
  }

  exec(
    cmd: readonly string[],
    opts: { readonly cwd: string; readonly env?: Readonly<Record<string, string>> },
  ): ExecHandle {
    if (this.#destroying !== null) throw new Error("箱はもう壊されています");
    if (this.#init.purpose !== "claude") {
      throw new Error("MCP サーバーの箱では claude を動かせません（spawnStdio を使います。D-216）");
    }
    // D-302 の2：制御サーバーの作業ツリーの台本は、同じ箱の中・同じ設定で、決まった形だけ動かす
    if (isWorktreeScript(cmd, this.#init.worktreeScriptSha256)) {
      return this.#start(cmd, opts, false).handle;
    }
    if (cmd[0] !== "claude") {
      throw new Error("srt の箱で動かせるのは claude と作業ツリーの台本だけです");
    }
    return this.#start([...this.#init.claude, ...cmd.slice(1)], opts, false).handle;
  }

  /**
   * D-216：手元の MCP サーバーを、標準入出力をつないで動かす。動かせるのは、この daemon の node と、
   * 読み取り専用のマウントの中のふつうのファイル（入れたフォルダの bin）だけ
   */
  spawnStdio(
    cmd: readonly string[],
    opts: { readonly cwd: string; readonly env?: Readonly<Record<string, string>> },
  ): StdioHandle {
    if (this.#destroying !== null) throw new Error("箱はもう壊されています");
    if (this.#init.purpose !== "mcp_server") {
      throw new Error(
        "spawnStdio は MCP サーバーの箱（purpose: mcp_server）でだけ使えます（D-216）",
      );
    }
    const [node, script] = cmd;
    if (node === undefined || !isDaemonNode(node)) {
      throw new Error("MCP サーバーの箱で動かせるのは、この daemon の node だけです");
    }
    if (script === undefined || !this.#isReadOnlyFile(script)) {
      throw new Error(
        "MCP サーバーのファイルは、読み取り専用のマウント（入れたフォルダ）の中のふつうのファイルにしてください",
      );
    }
    const started = this.#start([node, ...cmd.slice(1)], opts, true);
    const stdin = started.child.stdin;
    // 書けなくなった（サーバーが終わった）ときのエラーで daemon を落とさない
    stdin?.on("error", () => {});
    return {
      ...started.handle,
      [Symbol.asyncIterator]: started.handle[Symbol.asyncIterator],
      write(chunk: string) {
        if (stdin === null || stdin.destroyed || !stdin.writable) return;
        stdin.write(chunk);
      },
    };
  }

  #start(
    argv: readonly string[],
    opts: { readonly cwd: string; readonly env?: Readonly<Record<string, string>> },
    withStdin: boolean,
  ): { child: ChildProcess; handle: ExecHandle } {
    for (const name of Object.keys(opts.env ?? {})) {
      if (Object.hasOwn(this.#init.proxy.placeholders, name)) {
        throw new Error(`環境変数 ${name} は資格（secrets）と同じ名前なので渡せません`);
      }
    }
    if (!this.#isWorkDir(opts.cwd)) {
      throw new Error("作業ディレクトリは、箱の作業フォルダかホームの中にしてください");
    }
    const { host, inner } = this.#env(opts.env);
    const init = this.#init;
    const [file, ...prefix] = init.srt as [string, ...string[]];
    const child = spawn(
      file,
      [
        ...prefix,
        "--settings",
        init.settingsPath,
        "--",
        ENV_COMMAND,
        "-u",
        "NO_PROXY",
        "-u",
        "no_proxy",
        // D-216 の7：BoxSpec.env と exec の環境変数は、箱の中のコマンドにだけ渡す
        ...inner,
        ...argv,
      ],
      {
        cwd: opts.cwd,
        env: host,
        stdio: [withStdin ? "pipe" : "ignore", "pipe", "pipe"],
        // プロセスのグループを作り、止めるときはグループごと止める
        detached: true,
        shell: false,
      },
    );
    this.#children.add(child);

    // D-216 の4：MCP サーバーの出力は、1行の長さと、読み手に渡す前にためる量に上限を置く（超えたら止める）
    const limited = init.purpose === "mcp_server";
    let overflowed = false;
    const overflow = (why: string) => {
      if (overflowed) return;
      overflowed = true;
      lines.notice({ stream: "stderr", line: why });
      void this.#stop(child);
    };
    const lines = new Lines(
      limited
        ? {
            maxPendingChars: MCP_MAX_PENDING_CHARS,
            onOverflow: () =>
              overflow(
                `MCP サーバーの出力が、読み手に渡す前にためておける量（${MCP_MAX_PENDING_CHARS / 1024 / 1024} MiB）を超えたので、サーバーを止めました（D-216 の4）`,
              ),
          }
        : null,
    );
    let open = 2;
    const closeOne = () => {
      open -= 1;
      if (open === 0) lines.end();
    };
    for (const [stream, name] of [
      [child.stdout, "stdout"],
      [child.stderr, "stderr"],
    ] as const) {
      if (stream === null) {
        closeOne();
        continue;
      }
      if (limited) {
        readBoundedLines(stream, MCP_MAX_LINE_CHARS, {
          line: (line) => {
            if (!overflowed) lines.push({ stream: name, line });
          },
          tooLong: () =>
            overflow(
              `MCP サーバーの出力の1行が長すぎる（${MCP_MAX_LINE_CHARS / 1024 / 1024} MiB を超えた）ので、サーバーを止めました（D-216 の4）`,
            ),
          close: closeOne,
        });
        continue;
      }
      const reader = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
      reader.on("line", (line) => lines.push({ stream: name, line }));
      reader.on("close", closeOne);
    }

    const exitCode = new Promise<number>((resolve) => {
      child.once("error", (error: NodeJS.ErrnoException) => {
        this.#children.delete(child);
        lines.push({
          stream: "stderr",
          line: `srt を起動できませんでした（${error.code ?? error.name}）`,
        });
        lines.end();
        resolve(error.code === "ENOENT" ? 127 : 126);
      });
      child.once("close", (code, signal) => {
        this.#children.delete(child);
        // srt は、止められた（SIGTERM）コマンドの終わりを 0 で返す。止めたものは成功にしない
        if (this.#killed.has(child) && (code === 0 || code === null)) {
          resolve(KILLED_EXIT_CODE);
          return;
        }
        resolve(code ?? (signal === null ? 1 : 128 + signalNumber(signal)));
      });
    });

    return { child, handle: { exitCode, [Symbol.asyncIterator]: () => lines.iterator() } };
  }

  async kill(): Promise<void> {
    await Promise.all([...this.#children].map((child) => this.#stop(child)));
  }

  destroy(): Promise<void> {
    this.#destroying ??= (async () => {
      try {
        await this.kill();
      } finally {
        try {
          this.#init.proxy.revoke();
          await this.#init.proxy.close();
        } finally {
          rmSync(this.#init.root, { recursive: true, force: true });
        }
      }
    })();
    return this.#destroying;
  }

  /** 読み取り専用のマウントの中の、ふつうのファイル（リンクでない）か */
  #isReadOnlyFile(path: string): boolean {
    try {
      assertSafePath(path, "ファイルのパス");
    } catch {
      return false;
    }
    const inside = this.#init.spec.mounts.some(
      (m) => m.readOnly && path.startsWith(`${m.hostPath}/`),
    );
    if (!inside) return false;
    try {
      return lstatSync(path).isFile();
    } catch {
      return false;
    }
  }

  #isWorkDir(cwd: string): boolean {
    try {
      assertSafePath(cwd, "作業ディレクトリ");
    } catch {
      return false;
    }
    return this.#init.writable.some((dir) => cwd === dir || cwd.startsWith(`${dir}/`));
  }

  /**
   * 環境変数を2つに分ける（D-216 の7）。
   * - `host`：srt のプロセス（箱の外で動く node）の環境変数。PATH・LANG ＋ ドライバーの環境変数（仮の札・CA・git の
   *   資格ヘルパー）＋ 箱の HOME ＋ 一時フォルダ。srt はこれを箱の中へも引き継ぐ
   * - `inner`：箱の中のコマンドにだけ渡す `NAME=VALUE`（`/usr/bin/env` の引数）。BoxSpec.env ＋ exec の環境変数。
   *   ドライバーが入れる名前は、BoxSpec.env では上書きできない
   */
  #env(execEnv: Readonly<Record<string, string>> | undefined): {
    host: Record<string, string>;
    inner: string[];
  } {
    const check = (name: string, value: unknown) => {
      if (!ENV_NAME.test(name) || typeof value !== "string" || value.includes("\u0000")) {
        throw new Error(`環境変数 ${JSON.stringify(name)} の名前か値が不正です`);
      }
    };
    const host: Record<string, string> = {};
    for (const name of INHERITED_ENV) {
      const value = process.env[name];
      if (typeof value === "string") host[name] = value;
    }
    for (const [name, value] of Object.entries(this.#init.boxEnv)) {
      check(name, value);
      host[name] = value;
    }
    const driverNames = new Set([...Object.keys(this.#init.boxEnv), ...DRIVER_TMP_ENV]);
    const inner = new Map<string, string>();
    for (const [name, value] of Object.entries(this.#init.spec.env)) {
      check(name, value);
      if (!driverNames.has(name)) inner.set(name, value);
    }
    for (const [name, value] of Object.entries(execEnv ?? {})) {
      check(name, value);
      if (!DRIVER_TMP_ENV.includes(name)) inner.set(name, value);
    }
    // srt は HOME から既定の書ける場所（~/.npm/_logs・~/.claude/debug）を決めるので、箱の HOME を srt にも渡す
    const home = inner.get("HOME");
    if (home !== undefined) host.HOME = home;
    // srt は箱の中の TMPDIR を CLAUDE_CODE_TMPDIR にする（既定の /tmp/claude は箱どうしで共有になる。D-51）
    host.CLAUDE_CODE_TMPDIR = this.#init.tmpDir;
    // srt のプロセス自身の一時フォルダ（D-56）。箱の中の TMPDIR は srt が CLAUDE_CODE_TMPDIR に替える
    host.TMPDIR = this.#init.srtTmpDir;
    return { host, inner: [...inner].map(([name, value]) => `${name}=${value}`) };
  }

  async #stop(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    this.#killed.add(child);
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    signal(child, "SIGTERM");
    const timer = setTimeout(() => signal(child, "SIGKILL"), this.#init.killWaitMs);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** この daemon の node（`process.execPath` か、その実体）か */
function isDaemonNode(path: string): boolean {
  if (path === process.execPath) return true;
  try {
    return path === realpathSync(process.execPath);
  } catch {
    return false;
  }
}

/** ホストの claude を探し、実体のパスと、箱から読めるようにするフォルダを決める */
function resolveClaude(command: readonly string[]): {
  argv: string[];
  readDirs: string[];
} {
  if (command.length === 0 || command.some((part) => typeof part !== "string" || part === "")) {
    throw new TypeError("claude のコマンドが不正です");
  }
  const [head, ...rest] = command as [string, ...string[]];
  const found = isAbsolute(head) ? (isExecutable(head) ? head : null) : findOnPath(head);
  if (found === null) {
    throw new Error(
      "ホストに Claude Code（claude）が見つかりません。srt の箱は、ホストに入れた Claude Code を使います（5.1.8 の4）",
    );
  }
  const real = realpathSync(found);
  return { argv: [real, ...rest], readDirs: [dirname(real), ...commandDirs(rest)] };
}

/** コマンドの中の絶対パスのファイルが入っているフォルダ（実体） */
function commandDirs(parts: readonly string[]): string[] {
  const dirs: string[] = [];
  for (const part of parts) {
    if (!isAbsolute(part)) continue;
    try {
      dirs.push(dirname(realpathSync(part)));
    } catch {
      // 無いファイル。読めるようにするものはない
    }
  }
  return dirs;
}

/** 実体のパス。無い・読めないときは null */
function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** この Node.js の入っているところ（`<prefix>/bin/node` の `<prefix>`）。偽の claude・npm 版の claude が使う */
function nodePrefix(): string {
  return dirname(dirname(realpathSync(process.execPath)));
}

const require = createRequire(import.meta.url);

/** 依存の sandbox-runtime のフォルダ（箱の中で seccomp の道具 `vendor/` を読む） */
function srtPackageDir(): string {
  return dirname(realpathSync(require.resolve("@anthropic-ai/sandbox-runtime/package.json")));
}

function defaultSrtCommand(): string[] {
  return [process.execPath, join(srtPackageDir(), "dist", "cli.js")];
}

/** PATH から実行できるファイルを探す（見つからなければ null） */
export function findOnPath(name: string, path = process.env.PATH ?? ""): string | null {
  if (name.includes("/")) return null;
  for (const dir of path.split(delimiter)) {
    if (dir === "") continue;
    // 相対パスの PATH は使わない（作業ディレクトリしだいで別のものを動かしてしまう）
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function signal(child: ChildProcess, name: NodeJS.Signals): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, name);
    else child.kill(name);
  } catch {
    try {
      child.kill(name);
    } catch {
      // もう終わっている
    }
  }
}

function signalNumber(signal: NodeJS.Signals): number {
  return signal === "SIGKILL" ? 9 : signal === "SIGTERM" ? 15 : signal === "SIGINT" ? 2 : 1;
}

/**
 * 標準出力・標準エラーを1行ずつ読む（D-216 の4）。改行を待ってためている途中で `maxChars` を超えたら、
 * それ以上ためずに `tooLong` を呼び、以後の出力は捨てる
 */
function readBoundedLines(
  stream: Readable,
  maxChars: number,
  on: { line(line: string): void; tooLong(): void; close(): void },
): void {
  const decoder = new StringDecoder("utf8");
  let parts: string[] = [];
  let partChars = 0;
  let dead = false;
  const emit = (line: string) => {
    if (line.length > maxChars) {
      dead = true;
      on.tooLong();
      return;
    }
    on.line(line.endsWith("\r") ? line.slice(0, -1) : line);
  };
  stream.on("data", (chunk: Buffer) => {
    if (dead) return;
    const text = decoder.write(chunk);
    let start = 0;
    for (;;) {
      const at = text.indexOf("\n", start);
      if (at === -1) break;
      const piece = text.slice(start, at);
      const line = parts.length === 0 ? piece : parts.join("") + piece;
      parts = [];
      partChars = 0;
      emit(line);
      if (dead) return;
      start = at + 1;
    }
    const rest = text.slice(start);
    if (rest === "") return;
    partChars += rest.length;
    if (partChars > maxChars) {
      dead = true;
      parts = [];
      on.tooLong();
      return;
    }
    parts.push(rest);
  });
  let closed = false;
  stream.once("close", () => {
    if (closed) return;
    closed = true;
    if (!dead) {
      const rest = parts.join("") + decoder.end();
      if (rest !== "") emit(rest);
    }
    on.close();
  });
}

/** 出力の行を、読み手が来るまでためておく（`limit` があれば、ためる量の上限を超えたら `onOverflow`。D-216 の4） */
class Lines {
  readonly #items: ExecLine[] = [];
  readonly #waiters: ((result: IteratorResult<ExecLine>) => void)[] = [];
  readonly #limit: { readonly maxPendingChars: number; onOverflow(): void } | null;
  #pendingChars = 0;
  #done = false;

  constructor(limit: { readonly maxPendingChars: number; onOverflow(): void } | null = null) {
    this.#limit = limit;
  }

  push(item: ExecLine): void {
    if (this.#done) return;
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return;
    }
    if (this.#limit !== null) {
      this.#pendingChars += item.line.length;
      if (this.#pendingChars > this.#limit.maxPendingChars) {
        this.#limit.onOverflow();
        return;
      }
    }
    this.#items.push(item);
  }

  /** 上限に関わらず足す（止めた理由を知らせる1行） */
  notice(item: ExecLine): void {
    if (this.#done) return;
    const waiter = this.#waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.#items.push(item);
  }

  end(): void {
    if (this.#done) return;
    this.#done = true;
    for (const waiter of this.#waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  iterator(): AsyncIterator<ExecLine> {
    return {
      next: () => {
        const item = this.#items.shift();
        if (item !== undefined) {
          if (this.#limit !== null) this.#pendingChars -= item.line.length;
          return Promise.resolve({ value: item, done: false });
        }
        if (this.#done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.#waiters.push(resolve));
      },
      return: () => {
        this.#items.length = 0;
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}
