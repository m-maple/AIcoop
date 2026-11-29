/**
 * 承認・保存の確かめ方の言い方（5.8 の3・9）。パスキーの端末は「パスキーで署名」、
 * PC のパスキーなしのセッション（D-62）は「確かめの窓で確定」。
 */
export function signPhrase(passkeyless: boolean): string {
  return passkeyless ? "確かめの窓で確定" : "パスキーで署名";
}
