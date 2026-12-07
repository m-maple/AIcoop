/**
 * テスト用：名前の引き方（`HostLookup`。D-226 の8）。テストで本物の DNS を引かないよう、
 * 保留・再送・実行の環境に渡す。
 */

/** 届いてよい（`isBlockedAddress` が false の）外の公開アドレス。テストでは実際にはつながない */
export const PUBLIC_TEST_ADDRESS = "93.184.215.14";

/** どの名前も外の公開アドレスに引けたことにする */
export async function publicTestLookup(_host: string): Promise<readonly string[]> {
  return [PUBLIC_TEST_ADDRESS];
}
