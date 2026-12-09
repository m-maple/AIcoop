/// <reference path="./tldts-trie.d.ts" />
/**
 * 5.2.3 の7（D-227 の3・D-316）：ホストの名前が「名前で絞った」と言えるかを決めるための、
 * Public Suffix List（だれでも下に名前を取れる接尾辞の一覧）と、ワイルドカード DNS のサービスの一覧。
 */
import { getPublicSuffix } from "tldts";
import {
  edgeChild,
  edgeLength,
  edgeStart,
  labelText,
  rulesRoot,
} from "tldts/dist/cjs/src/data/trie.js";

/** 名前そのものが公開の接尾辞か（ICANN の部と私的な部の両方。co.uk・github.io・s3.amazonaws.com など） */
export function isPublicSuffix(name: string): boolean {
  return getPublicSuffix(name, { allowPrivateDomains: true, extractHostname: false }) === name;
}

let parents: ReadonlySet<string> | undefined;

/**
 * D-316 の1・2：下に Public Suffix List の規則がある名前の集合（例：`amazonaws.com` の下に `s3.amazonaws.com`、
 * `windows.net` の下に `blob.core.windows.net`）。版を固定した tldts の規則の木を、初めて使うときに1回だけたどる。
 * 木の形が思ったものでなければ、黙って緩めず、例外で止める（P-3）
 */
function suffixParents(): ReadonlySet<string> {
  if (parents !== undefined) return parents;
  const edges = edgeLength.length;
  const offsets = new Uint32Array(edges);
  for (let node = 0, offset = 0; node + 1 < edgeStart.length; node += 1) {
    for (let edge = edgeStart[node] ?? 0; edge < (edgeStart[node + 1] ?? 0); edge += 1) {
      offsets[edge] = offset;
      offset += edgeLength[edge] ?? 0;
    }
  }
  const childrenOf = (node: number): number[] => {
    const from = edgeStart[node] ?? 0;
    const to = edgeStart[node + 1] ?? 0;
    return Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
  };
  const found = new Set<string>();
  // 右（トップレベル）から左へ、ラベルをたどる。子のある節の名前が「下に規則がある名前」
  const stack: Array<{ node: number; labels: readonly string[] }> = [
    { node: rulesRoot, labels: [] },
  ];
  while (stack.length > 0) {
    const { node, labels } = stack.pop() as { node: number; labels: readonly string[] };
    if (labels.length > 32) {
      throw new Error(
        "公開の接尾辞の一覧（tldts）の木が深すぎます。tldts の版を確かめてください（D-316）",
      );
    }
    const children = childrenOf(node);
    if (children.length > 0 && labels.length > 0) found.add([...labels].reverse().join("."));
    for (const edge of children) {
      const start = offsets[edge] ?? 0;
      const label = labelText.slice(start, start + (edgeLength[edge] ?? 0));
      const child = edgeChild[edge];
      if (child === undefined || label === "") continue;
      stack.push({ node: child, labels: [...labels, label] });
    }
  }
  // 木の形の確かめ：よく知られた規則が見つからなければ、tldts の中の形が変わった
  for (const known of ["com", "jp", "amazonaws.com", "windows.net"]) {
    if (!found.has(known)) {
      throw new Error(
        `公開の接尾辞の一覧（tldts）から「${known}」の下の規則が見つかりません。tldts の版を確かめてください（D-316）`,
      );
    }
  }
  parents = found;
  return found;
}

/**
 * D-316 の1：`name` の下（`name` で終わる、より長い名前）に Public Suffix List の規則があるか。
 * あれば `*.<name>` は、だれでも作れる名前（`attacker.s3.amazonaws.com` など）にも届く
 */
export function hasPublicSuffixBelow(name: string): boolean {
  return suffixParents().has(name);
}

/**
 * D-316 の3：どの IP アドレスにも名前が引けるワイルドカード DNS のサービス（Public Suffix List にない）。
 * `1-2-3-4.sslip.io` のように名前に相手の IP アドレスを入れれば、どこへでも届く。一覧は固定で、すべては含まない
 */
export const WILDCARD_DNS_DOMAINS: readonly string[] = [
  "nip.io",
  "sslip.io",
  "xip.io",
  "traefik.me",
];

/** D-316 の3：名前がワイルドカード DNS のサービスの名前そのものか、その下か */
export function isWildcardDnsName(name: string): boolean {
  return WILDCARD_DNS_DOMAINS.some((d) => name === d || name.endsWith(`.${d}`));
}
