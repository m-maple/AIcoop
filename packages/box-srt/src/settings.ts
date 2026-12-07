/**
 * srt（Anthropic sandbox-runtime）に `--settings` で渡す、箱ごとの設定（5.1.4、5.1.7 の4、D-50・D-51）。
 *
 * - ネットワーク：srt 自身のプロキシは使わず、箱の資格プロキシ（proxy.ts）のポートを `httpProxyPort`・
 *   `socksProxyPort` に渡す。箱の中からつなげるのはそのポートだけになる（5.1.4、D-54）。許可リスト
 *   （`anthropic_passthrough_hosts` と道具ゲート）は、srt のネットワークの制限を有効にするために書く
 * - 書き込み：作業フォルダ・ホーム（BoxSpec の書き込めるマウント）と、箱の一時フォルダだけ。
 *   `pinnedFiles`（AI 社員専用の Claude のログインのハードリンク。D-78・D-90）は、マウントのあとに
 *   `allowWrite` へ重ねて入れる（bubblewrap がそのファイルだけの書き込めるマウントを作るので、中身は書けるが、
 *   名前の付け替え・削除は `EBUSY` になる。Claude Code はそのときその場で書くので、ハードリンクの元に戻る）
 * - 読み取り：`/` から禁止し（`denyRead`。`daemon.home` とオーナーのホームも重ねて禁止する）、マウント・一時
 *   フォルダ・渡されたフォルダ（OS の要るもの（readable.ts）・ホストの道具・CA）だけを許す（`allowRead`。D-56）。
 *   sandbox-runtime 0.0.83 は、Linux では `/` の直下の項目のうち `allowRead` が覆わないものをすべて隠し
 *   （`/proc`・`/dev` は箱のもの、`/sys` は読み取り専用）、macOS では Seatbelt で `/` の下を拒否してから許す
 * - 資格は資格プロキシが持ち、この設定ファイルには入れない（D-54）
 *
 * srt はパスにワイルドカード（`*`・`?`・`[`・`]`）があるとパターンとして読むので、そういうパスは使わない（拒否側）。
 * srt の箱はホストのパスをそのまま使う（5.1.7 の4）ので、ホストと箱の中で違うパスのマウントは作れない。
 * キーの名前は sandbox-runtime 0.0.83 の README とスキーマ（`dist/sandbox/sandbox-config.js`）で確かめた。
 */
import { posix } from "node:path";
import type { BoxSpec } from "@aicoop/shared";

export interface SrtSettingsInput {
  readonly spec: BoxSpec;
  /** 読めなくするフォルダ（`daemon.home`・オーナーのホーム。D-51） */
  readonly denyRead: readonly string[];
  /** その中でも読めるようにする、ホストの道具のフォルダ（Claude Code・Node.js・srt） */
  readonly allowRead: readonly string[];
  /** 箱の一時フォルダ（`TMPDIR`。書き込める） */
  readonly tmpDir: string;
  /** 箱の資格プロキシのポート（`127.0.0.1`。D-54） */
  readonly proxyPort: number;
}

/** srt の設定ファイルの中身（使うキーだけ） */
export interface SrtSettings {
  readonly network: {
    readonly allowedDomains: readonly string[];
    readonly deniedDomains: readonly string[];
    readonly httpProxyPort: number;
    readonly socksProxyPort: number;
    readonly allowLocalBinding: false;
    readonly allowAllUnixSockets: false;
  };
  readonly filesystem: {
    readonly denyRead: readonly string[];
    readonly allowRead: readonly string[];
    readonly allowWrite: readonly string[];
    readonly denyWrite: readonly string[];
  };
  readonly allowNestedUserNamespaces: false;
  readonly enableWeakerNestedSandbox: false;
}

/** 英小文字・数字・ハイフンのラベルを `.` でつないだホスト名（ワイルドカード・ポートなし） */
const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function buildSrtSettings(input: SrtSettingsInput): SrtSettings {
  const { spec } = input;
  if (spec.kind !== "srt") {
    throw new TypeError(`この箱のドライバーは srt だけを作ります（kind: ${String(spec.kind)}）`);
  }
  if (!Number.isInteger(input.proxyPort) || input.proxyPort < 1 || input.proxyPort > 65535) {
    throw new RangeError("資格プロキシのポートが不正です");
  }

  const writable: string[] = [];
  const readable: string[] = [];
  for (const mount of spec.mounts) {
    assertSafePath(mount.hostPath, "マウントのパス");
    if (mount.guestPath !== mount.hostPath) {
      throw new TypeError(
        "srt の箱のマウントは、ホストと箱の中で同じパスにしてください（srt はパスを付け替えられません。5.1.7 の4）",
      );
    }
    if (mount.readOnly) readable.push(mount.hostPath);
    else writable.push(mount.hostPath);
  }
  if (writable.length === 0) {
    throw new TypeError("srt の箱に、書き込める作業フォルダ・ホームがありません");
  }
  assertSafePath(input.tmpDir, "一時フォルダのパス");
  for (const path of input.denyRead) assertSafePath(path, "読めなくするパス");
  for (const path of input.allowRead) assertSafePath(path, "読めるようにするパス");
  // D-90：名前を付け替えさせないファイルは、書き込めるマウントの中（そのものではない）だけ
  const pinnedFiles = spec.pinnedFiles ?? [];
  for (const path of pinnedFiles) {
    assertSafePath(path, "名前を付け替えさせないファイルのパス");
    if (!writable.some((dir) => path.startsWith(`${dir}/`))) {
      throw new TypeError(
        `名前を付け替えさせないファイル（${JSON.stringify(path)}）が、書き込めるマウントの中にありません`,
      );
    }
  }
  // D-56：許すものが、丸ごと禁止する木や、禁止したフォルダそのもの・その上であってはならない
  for (const path of [...writable, ...readable, input.tmpDir, ...input.allowRead]) {
    assertNotWhole(path, input.denyRead);
  }

  const passthrough = spec.network.passthroughHosts.map((host) => {
    if (!HOSTNAME.test(host)) {
      throw new TypeError(`素通しにする宛先の形が不正です（${JSON.stringify(host)}）`);
    }
    return host;
  });

  return {
    network: {
      // D-216：道具ゲートに届かない箱（null）は、その宛先を許可リストに入れない。空の許可リストでも srt は
      // ネットワークを制限したまま（資格プロキシのポートだけ）にする（sandbox-runtime 0.0.83 の sandbox-manager）
      allowedDomains: unique([
        ...passthrough,
        ...(spec.network.gatewayPort === null ? [] : [gatewayAllowEntry(spec.network.gatewayPort)]),
      ]),
      deniedDomains: [],
      httpProxyPort: input.proxyPort,
      socksProxyPort: input.proxyPort,
      allowLocalBinding: false,
      allowAllUnixSockets: false,
    },
    filesystem: {
      // D-56：ホストのすべてを既定で禁止する。daemon.home・オーナーのホームも重ねて禁止する
      denyRead: unique(["/", ...input.denyRead]),
      allowRead: unique([...writable, ...readable, input.tmpDir, ...input.allowRead]),
      // D-90：pinnedFiles はマウントのあとに重ねる。bubblewrap はそのファイルを書き込めるマウント
      // （`--bind <file> <file>`）にするので、中身は書けるが、rename・unlink は EBUSY になる
      allowWrite: unique([...writable, input.tmpDir, ...pinnedFiles]),
      denyWrite: [],
    },
    allowNestedUserNamespaces: false,
    enableWeakerNestedSandbox: false,
  };
}

/** 道具ゲートの宛先（5.1.4・5.3.1 の3）。srt の許可リストの、IP とポートの書き方 */
export function gatewayAllowEntry(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError("道具ゲートのポートが不正です");
  }
  return `127.0.0.1:${port}`;
}

/**
 * srt に渡してよいパスか：絶対パスで、正規化済み（`.`・`..`・重なった `/`・末尾の `/` がない）、
 * `/` そのものでなく、`~`・ワイルドカード・制御文字を含まない
 */
export function assertSafePath(path: string, what: string): void {
  const ok =
    typeof path === "string" &&
    path.startsWith("/") &&
    path !== "/" &&
    posix.normalize(path) === path &&
    !path.endsWith("/") &&
    !/[*?[\]~]/.test(path) &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を拒否するため
    !/[\u0000-\u001f\u007f]/.test(path);
  if (!ok) throw new TypeError(`${what}が不正です（${JSON.stringify(path)}）`);
}

/**
 * 箱から丸ごと読めるようにしてはならない木（D-56）。中のフォルダ（作業フォルダ・道具のフォルダ）は許せるが、
 * これそのもの・これの上は許さない。`/` は assertSafePath が断る
 */
export const NEVER_WHOLE: readonly string[] = Object.freeze([
  "/mnt",
  "/media",
  "/home",
  "/root",
  "/tmp",
  "/var",
  "/run",
  "/srv",
  "/opt",
  "/snap",
  "/etc",
  "/boot",
  "/lost+found",
  "/Users",
  "/Volumes",
  "/Library",
  "/Applications",
  "/Network",
  "/cores",
  "/private",
  "/private/var",
  "/private/tmp",
  "/private/etc",
]);

function assertNotWhole(path: string, denyRead: readonly string[]): void {
  if (NEVER_WHOLE.some((whole) => isAtOrUnder(whole, path))) {
    throw new TypeError(
      `ホストの ${JSON.stringify(path)} を丸ごと箱から読めるようにはできません（D-56）`,
    );
  }
  if (denyRead.some((denied) => isAtOrUnder(denied, path))) {
    throw new TypeError(
      `箱から読めなくしたフォルダ（daemon.home・オーナーのホーム）を含む ${JSON.stringify(path)} は、禁止のまま読めるようにできません（D-56）`,
    );
  }
}

function isAtOrUnder(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
