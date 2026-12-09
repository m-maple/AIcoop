/**
 * 5.2.3 の7（D-227 の3・D-316）：ホストの名前が「名前で絞った」と言えるかを決めるための、
 * Public Suffix List（だれでも下に名前を取れる接尾辞の一覧）と、ワイルドカード DNS などの名前の一覧。
 */
import { createRequire } from "node:module";
import { getPublicSuffix } from "tldts";

/** 名前そのものが公開の接尾辞か（ICANN の部と私的な部の両方。co.uk・github.io・s3.amazonaws.com など） */
export function isPublicSuffix(name: string): boolean {
  return getPublicSuffix(name, { allowPrivateDomains: true, extractHostname: false }) === name;
}

/**
 * tldts（版は package.json で 7.6.5 に固定）の中の規則の木。tldts の公開の API に規則の一覧がないので、
 * 中のファイルを読む。tldts がファイルを動かしても @aicoop/shared が読み込めるよう、静的には import せず、
 * 初めて判定するときに読み込む（D-316 の2）
 */
const TRIE_MODULE = "tldts/dist/cjs/src/data/trie.js";

/** 下に規則がある名前の集合。null は「読めなかった」（拒否側に倒す）。undefined はまだ読んでいない */
let parents: ReadonlySet<string> | null | undefined;

const isCounts = (v: unknown): v is ArrayLike<number> =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as { length?: unknown }).length === "number" &&
  Array.prototype.every.call(v, (x: unknown) => Number.isInteger(x) && (x as number) >= 0);

/**
 * D-316 の1・2：規則の木から、子のある名前（下に Public Suffix List の規則がある名前。例：`amazonaws.com` の下に
 * `s3.amazonaws.com`、`windows.net` の下に `blob.core.windows.net`）を集める。木の形が思ったものでなければ null
 */
function suffixParentsFrom(trie: unknown): ReadonlySet<string> | null {
  if (typeof trie !== "object" || trie === null) return null;
  const { edgeStart, edgeLength, edgeChild, labelText, rulesRoot } = trie as Record<
    string,
    unknown
  >;
  if (!isCounts(edgeStart) || !isCounts(edgeLength) || !isCounts(edgeChild)) return null;
  if (typeof labelText !== "string" || !Number.isInteger(rulesRoot)) return null;
  const nodes = edgeStart.length - 1;
  const edges = edgeLength.length;
  const root = rulesRoot as number;
  if (nodes < 1 || edgeChild.length !== edges || root < 0 || root >= nodes) return null;
  if (edgeStart[0] !== 0 || edgeStart[nodes] !== edges) return null;
  const offsets: number[] = [];
  for (let node = 0, offset = 0; node < nodes; node += 1) {
    const from = edgeStart[node] as number;
    const to = edgeStart[node + 1] as number;
    if (to < from) return null;
    for (let edge = from; edge < to; edge += 1) {
      offsets[edge] = offset;
      offset += edgeLength[edge] as number;
    }
    if (node === nodes - 1 && offset !== labelText.length) return null;
  }
  const found = new Set<string>();
  // 右（トップレベル）から左へ、ラベルをたどる。子のある節の名前が「下に規則がある名前」
  const stack: Array<{ node: number; labels: readonly string[] }> = [{ node: root, labels: [] }];
  while (stack.length > 0) {
    const { node, labels } = stack.pop() as { node: number; labels: readonly string[] };
    if (labels.length > 32) return null;
    const from = edgeStart[node] as number;
    const to = edgeStart[node + 1] as number;
    if (to > from && labels.length > 0) found.add([...labels].reverse().join("."));
    for (let edge = from; edge < to; edge += 1) {
      const start = offsets[edge] as number;
      const label = labelText.slice(start, start + (edgeLength[edge] as number));
      const child = edgeChild[edge] as number;
      if (label === "" || child >= nodes) return null;
      stack.push({ node: child, labels: [...labels, label] });
    }
  }
  // 木の形の確かめ：よく知られた規則が見つからなければ、tldts の中の形が変わった
  for (const known of ["com", "jp", "amazonaws.com", "windows.net"]) {
    if (!found.has(known)) return null;
  }
  return found;
}

function suffixParents(): ReadonlySet<string> | null {
  if (parents === undefined) {
    try {
      parents = suffixParentsFrom(createRequire(import.meta.url)(TRIE_MODULE));
    } catch {
      // 読み込めない（ファイルが動いた・exports の表で隠された）：起動は止めず、拒否側に倒す
      parents = null;
    }
  }
  return parents;
}

/**
 * D-316 の1：`name` の下（`name` で終わる、より長い名前）に Public Suffix List の規則があるか。
 * あれば `*.<name>` は、だれでも作れる名前（`attacker.s3.amazonaws.com` など）にも届く。
 * 規則の木を読めないときは、どの名前も「ある」とする（`*.` の形をすべて名前で絞ったことにしない。D-316 の2）
 */
export function hasPublicSuffixBelow(name: string): boolean {
  const set = suffixParents();
  return set === null ? true : set.has(name);
}

/**
 * D-316 の3：名前で絞ったことにしない名前の一覧（Public Suffix List にない）。
 * - どの IP アドレスにも名前が引けるワイルドカード DNS（`1-2-3-4.sslip.io` のように名前に相手の IP アドレスを入れれば、
 *   どこへでも届く）：nip.io・sslip.io・xip.io・traefik.me
 * - この PC（127.0.0.1）に引ける名前：lvh.me・localtest.me・localhost（内向きの宛先の判定でも止まるが、名前の形の段で断る）
 * 一覧は固定で、同じ仕組みのサービスをすべては含まない
 */
export const WILDCARD_DNS_DOMAINS: readonly string[] = [
  "nip.io",
  "sslip.io",
  "xip.io",
  "traefik.me",
  "lvh.me",
  "localtest.me",
  "localhost",
];

/** D-316 の3：名前が WILDCARD_DNS_DOMAINS の名前そのものか、その下か */
export function isWildcardDnsName(name: string): boolean {
  return WILDCARD_DNS_DOMAINS.some((d) => name === d || name.endsWith(`.${d}`));
}
