/**
 * 宛先のアドレスの確かめ（D-226 の8）：保留にする前と、保留の再送の直前に、制御サーバーが名前を引き、
 * 届いてはならないアドレス（`isBlockedAddress`。5.1.4）を断る。
 *
 * 保留の再送は、箱の網（srt の資格プロキシ・Gondolin）ではなく、ホストの網から送る。確かめないと、
 * 社内の名前（社内の DNS で `10.x` に引けるもの）やクラウドのメタデータ（`169.254.169.254`）に、
 * オーナーの承認ひとつで届いてしまう。
 *
 * 再送は、確かめたアドレスにつなぐ（`pinnedDispatcher`）。TLS の SNI と `Host` は URL の名前のまま。
 * 確かめたあとで名前の向き先を変える（DNS の rebinding）ことができない。
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { isBlockedAddress } from "@aicoop/shared";
import { Agent } from "undici";

/** 名前を引く（すべてのアドレス）。テストで差し替える */
export type HostLookup = (host: string) => Promise<readonly string[]>;

/** ホストの DNS で引く（IP アドレスならそのまま） */
export async function defaultLookup(host: string): Promise<readonly string[]> {
  if (isIP(host) !== 0) return [host];
  const found = await dnsLookup(host, { all: true, verbatim: true });
  return found.map((a) => a.address);
}

export type DestinationCheck =
  | { readonly ok: true; readonly address: string }
  | { readonly ok: false; readonly reason: "blocked_address" | "lookup_failed" };

/**
 * 名前を引き、届いてはならないアドレスが1つでもあれば `blocked_address`、引けない・1つもなければ
 * `lookup_failed`。通れば最初のアドレス
 */
export async function checkDestination(
  host: string,
  lookup: HostLookup = defaultLookup,
  isBlocked: (ip: string) => boolean = isBlockedAddress,
): Promise<DestinationCheck> {
  const bare = host.replace(/^\[|\]$/g, "");
  let addresses: readonly string[];
  try {
    addresses = isIP(bare) !== 0 ? [bare] : await lookup(bare);
  } catch {
    return { ok: false, reason: "lookup_failed" };
  }
  const first = addresses[0];
  if (first === undefined) return { ok: false, reason: "lookup_failed" };
  if (addresses.some((a) => isBlocked(a))) return { ok: false, reason: "blocked_address" };
  return { ok: true, address: first };
}

export interface PinnedDispatcherOptions {
  /** テスト用：信じる CA を足す（PEM） */
  readonly ca?: string | readonly string[];
}

/**
 * fetch の `dispatcher` に渡すと、名前を引かずに `address` へつなぐ。SNI と `Host` は URL の名前のまま
 * （undici の `connect.lookup` を差し替える）。使い終わったら `close()` する
 */
export function pinnedDispatcher(address: string, options: PinnedDispatcherOptions = {}): Agent {
  const family = isIP(address);
  if (family === 0) throw new TypeError("つなぐ先は IP アドレスで渡してください");
  const lookup = ((_hostname, opts, callback) => {
    if (typeof opts === "object" && opts !== null && opts.all === true) {
      callback(null, [{ address, family }]);
    } else {
      callback(null, address, family);
    }
  }) as LookupFunction;
  return new Agent({
    connect: {
      lookup,
      ...(options.ca !== undefined && {
        ca: typeof options.ca === "string" ? options.ca : [...options.ca],
      }),
    },
  });
}
