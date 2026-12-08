import { isIP } from "node:net";
import { isBlockedAddress, isLocalNetworkAddress } from "./address.ts";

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
 * - 登録した宛先の名前がインターネットのアドレスに引けたときは、ふだんの判定と同じ（届いてよい）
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
  if (host === "") return null;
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

/**
 * 名前解決のあとのアドレス `ip` が、その宛先に対して届いてはならないか（D-267）。
 * 登録した宛先なら、ローカルの網のアドレスも通す。それ以外は `isBlockedAddress` のまま
 */
export function isBlockedAddressFor(
  ip: string,
  target: DestinationTarget,
  list: readonly LocalDestination[],
): boolean {
  if (!isBlockedAddress(ip)) return false;
  return !(isLocalNetworkAddress(ip) && isLocalDestination(list, target));
}

/** `checkDestination`・`checkedAddress` に渡す形（宛先ごとの判定） */
export function blockedAddressCheck(
  target: DestinationTarget,
  list: readonly LocalDestination[],
): (ip: string) => boolean {
  return (ip) => isBlockedAddressFor(ip, target, list);
}
