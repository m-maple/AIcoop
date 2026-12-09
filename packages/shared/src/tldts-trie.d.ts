/**
 * tldts（版は package.json で 7.6.5 に固定）の中の Public Suffix List の規則の木（D-316）。
 * tldts は型を `dist/types` にだけ置くので、読む形をここに書く。版を上げたら、`public-suffix.test.ts` と `service.test.ts` で確かめる
 */
declare module "tldts/dist/cjs/src/data/trie.js" {
  /** 節ごとの印（1：ICANN の部の規則、2：私的な部の規則、0：規則の途中） */
  export const nodeFlags: ArrayLike<number>;
  /** 節ごとの、子への辺の始まり（節 n の辺は edgeStart[n] から edgeStart[n + 1] の手前まで） */
  export const edgeStart: ArrayLike<number>;
  /** 辺ごとのラベルの長さ（ラベルは labelText に辺の順に並ぶ） */
  export const edgeLength: ArrayLike<number>;
  /** 辺ごとの子の節 */
  export const edgeChild: ArrayLike<number>;
  export const labelText: string;
  /** 規則の木の根 */
  export const rulesRoot: number;
}
