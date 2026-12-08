import { isIP } from "node:net";
import { isBlockedAddress, isLocalNetworkAddress, isLoopbackAddress } from "./address.ts";

/**
 * オーナーが登録した、ループバック・LAN にある宛先（host:port）の例外（D-267）。
 *
 * 箱から内向きのアドレス（`isBlockedAddress`）へは届かないのが原則（5.1.4）。オーナーが登録した宛先
 * （モデルの接続先 D-260。のちに、画面から登録するサービスの API）だけは、それを使ってよい役職の実行に限り、
 * その host:port ちょうどへ、名前解決のあとのアドレスがローカルの網（`isLocalNetworkAddress`）なら通す。
 *
 * - 照らすのは名前解決のあとのアドレス。名前の書き方では通さない
 * - リンクローカル（169.254/16。クラウドのメタデータ）・マルチキャスト・`0.0.0.0` などは、登録しても通さない
 * - ポートが違えば通さない（同じ機械のほかのサービスへは届かない）
 * - ループバックのアドレスで、aicoop がいま待ち受けているポート（制御サーバー・道具ゲート・srt のプロキシ。
 *   `reserveLoopbackPort`）は、登録しても通さない（D-267 の4）
 * - ホスト名は英小文字・数字・ハイフンのラベルを `.` でつないだものか IP アドレスだけ。`*`（Gondolin の
 *   `allowedInternalHosts` ではパターンになる）・`_` などは登録の時点で断る（D-267 の5）
 * - 登録した宛先（host:port ちょうど）へは、ローカルの網のアドレスにだけ届く。名前がインターネットの
 *   アドレスに引けたときも断る（D-271。「この PC・LAN の宛先」として登録したものが、DNS の書き換えで
 *   インターネットへ出ないように）。登録していない宛先は `isBlockedAddress` のまま
 *
 * 資格プロキシ（保留の再送）・srt・vm の箱のドライバーは、`NetworkPolicy.localDestinations` を受け取り、
 * この判定で宛先のアドレスを照らす。モデルの接続先の中継（D-262）も、この判定に「ローカルの網だけ」を重ねて使う。
 */
export interface LocalDestination {
  /** 小文字のホスト名か IP アドレス（IPv6 は角かっこなし。末尾の `.` なし） */
  readonly host: string;
  readonly port: number;
}

/** 照らす相手（リクエストの宛先） */
export interface DestinationTarget {
  readonly host: string;
  readonly port: number;
}

/**
 * 宛先のホスト名の形（D-267 の5）：英小文字・数字・ハイフンのラベルを `.` でつないだもの。box-srt の
 * HOSTNAME と同じ。`*`・`_`・空のラベルは許さない
 */
const DESTINATION_HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** 登録してよい宛先のホストか（そろえたあとの IP アドレスか、決めた形のホスト名） */
export function isDestinationHost(host: string): boolean {
  return isIP(host) !== 0 || DESTINATION_HOSTNAME.test(host);
}

/** ホスト名をそろえる（小文字・IPv6 の角かっこを外す・末尾の `.` を外す） */
export function normalizeDestinationHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h.endsWith(".") && isIP(h) === 0) h = h.slice(0, -1);
  return h;
}

/**
 * http・https の URL から、登録する宛先を作る。読めない URL・ポートの書き方がおかしいものは null
 * （登録のほうで URL の形は確かめてある。ここでは拒否側に倒すだけ）
 */
export function localDestinationOf(url: string): LocalDestination | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const protocol = parsed.protocol;
  if (protocol !== "http:" && protocol !== "https:") return null;
  const host = normalizeDestinationHost(parsed.hostname);
  if (!isDestinationHost(host)) return null;
  const port = parsed.port === "" ? (protocol === "https:" ? 443 : 80) : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

/** その宛先が登録したものか（ホスト名と、ポートがちょうど同じとき） */
export function isLocalDestination(
  list: readonly LocalDestination[],
  target: DestinationTarget,
): boolean {
  const host = normalizeDestinationHost(target.host);
  return list.some((d) => normalizeDestinationHost(d.host) === host && d.port === target.port);
}

// ---- aicoop が自分で待ち受けているループバックのポート（D-267 の4） ----

/** ポート → 待ち受けている数（同じポートを2つが使うことはないが、外し忘れ・二重に外すのに強くする） */
const reservedLoopbackPorts = new Map<number, number>();

/**
 * aicoop がループバックで待ち受けたポートを記録する（制御サーバー・道具ゲート・srt の外側のプロキシ）。
 * 返す関数で外す（何度呼んでもよい）。記録したポートへは、登録した宛先でも届かない
 */
export function reserveLoopbackPort(port: number): () => void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TypeError("ポートの値が不正です");
  }
  reservedLoopbackPorts.set(port, (reservedLoopbackPorts.get(port) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (reservedLoopbackPorts.get(port) ?? 1) - 1;
    if (left <= 0) reservedLoopbackPorts.delete(port);
    else reservedLoopbackPorts.set(port, left);
  };
}

/** aicoop がいまループバックで待ち受けているポートか */
export function isReservedLoopbackPort(port: number): boolean {
  return reservedLoopbackPorts.has(port);
}

/**
 * 名前解決のあとのアドレス `ip` が、その宛先に対して届いてはならないか（D-267・D-271）。
 * - `list`（この箱・この社員が使ってよい登録した宛先）にあれば、ローカルの網のアドレスだけを通す
 *   （インターネットのアドレスも断る。D-271）。ただし、ループバックの aicoop 自身の待ち受けのポートは
 *   通さない（D-267 の6）
 * - `list` になければ `isBlockedAddress` のまま。さらに `localOnly`（設定に登録したすべての
 *   `network: local` の宛先。D-271 の3）にあれば、インターネットのアドレスへも出さない
 *   （渡していない宛先が、DNS の書き換えでインターネットへ出ないように。結果としてどこへも届かない）
 */
export function isBlockedAddressFor(
  ip: string,
  target: DestinationTarget,
  list: readonly LocalDestination[],
  localOnly: readonly LocalDestination[] = [],
): boolean {
  if (isLocalDestination(list, target)) {
    if (!isLocalNetworkAddress(ip)) return true;
    return isLoopbackAddress(ip) && isReservedLoopbackPort(target.port);
  }
  if (isBlockedAddress(ip)) return true;
  return isLocalDestination(localOnly, target) && !isLocalNetworkAddress(ip);
}

/** `checkDestination`・`checkedAddress` に渡す形（宛先ごとの判定） */
export function blockedAddressCheck(
  target: DestinationTarget,
  list: readonly LocalDestination[],
  localOnly: readonly LocalDestination[] = [],
): (ip: string) => boolean {
  return (ip) => isBlockedAddressFor(ip, target, list, localOnly);
}

/**
 * D-270 の5：ループバックを指す名前か（IP アドレスの 127/8・`::1`、`localhost` とその下）。
 * vm の箱の中ではこれらは箱そのもので、この PC には届かない。名前解決でループバックに引ける
 * ほかの名前は、ここでは分からない（箱から届かないだけで、ほかへは出ない）
 */
export function isLoopbackHostName(host: string): boolean {
  const h = normalizeDestinationHost(host);
  if (isIP(h) !== 0) return isLoopbackAddress(h);
  return h === "localhost" || h.endsWith(".localhost");
}
