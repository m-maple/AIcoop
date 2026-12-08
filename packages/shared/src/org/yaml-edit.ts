/**
 * 組織の変更の YAML の書き換え（5.15 の4・7の7、D-97 の4）。
 *
 * `members.yaml`・`groups.yaml`・`roles.yaml` の、いちばん上の表（`members:` など）の1項目と、
 * `triggers.yaml` の並び（`triggers:`）の、`id` が同じ1項目（D-131）について、
 * 変えるキーの文字の範囲だけを置き換える。コメント・空行・並び・ほかの項目の行は1文字も変えない。
 * - 新しい項目は、その表の最後の項目のあとに足す（表のあとのコメントより前）
 * - 消す項目は、その項目の行だけを消す
 * - 1行で書いた項目（`a: { name: "A", ... }`）は、その値（`{ ... }`）を書き直す
 * - 書いたあとで読み直し、意図した値になったかを確かめる。ならなければ `OrgYamlError`（書かない）
 *
 * いちばん上の表が1行（`members: {}`）か、ないときだけは、`yaml` の Document で書き直す
 * （項目がないので、守るべき並びもない）。
 */
import {
  isMap,
  isScalar,
  isSeq,
  type Node,
  type Pair,
  parseDocument,
  type Scalar,
  type YAMLMap,
} from "yaml";

export class OrgYamlError extends Error {
  override name = "OrgYamlError";
}

export type YamlValue =
  | string
  | number
  | boolean
  | null
  | readonly YamlValue[]
  | { readonly [key: string]: YamlValue | undefined };

/** キーを消す印 */
export const DELETE_KEY: unique symbol = Symbol("delete");
export type YamlPatch = Readonly<Record<string, YamlValue | typeof DELETE_KEY | undefined>>;

function parse(text: string, file: string) {
  const doc = parseDocument(text);
  if (doc.errors.length > 0)
    throw new OrgYamlError(`${file} を yaml として読めないので、書き換えられません`);
  return doc;
}

const KEY_TEXT = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** 1行の値（JSON の文字列は YAML の二重引用符の文字列としても正しい） */
export function flowValue(value: YamlValue): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${(value as readonly YamlValue[]).map(flowValue).join(", ")}]`;
  const entries = Object.entries(value as Record<string, YamlValue | undefined>).filter(
    (e): e is [string, YamlValue] => e[1] !== undefined,
  );
  if (entries.length === 0) return "{}";
  return `{ ${entries.map(([k, v]) => `${KEY_TEXT.test(k) ? k : JSON.stringify(k)}: ${flowValue(v)}`).join(", ")} }`;
}

/** オブジェクトの並び（許可項目など）なら、ブロックの行（`- { ... }`）で書く */
function isObjectList(value: YamlValue): value is readonly { readonly [k: string]: YamlValue }[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((v) => typeof v === "object" && v !== null && !Array.isArray(v))
  );
}

/** 中身のあるオブジェクト（トリガーの task など）なら、ブロックの表で書く */
function isPlainObject(value: YamlValue): value is { readonly [k: string]: YamlValue } {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).some((v) => v !== undefined)
  );
}

/** `key: value` の行（ブロックの並び・表なら複数行）。最後に改行を付ける */
function fieldLines(key: string, value: YamlValue, indent: number): string {
  const pad = " ".repeat(indent);
  if (isObjectList(value)) {
    return `${pad}${key}:\n${value.map((v) => `${pad}  - ${flowValue(v)}\n`).join("")}`;
  }
  if (isPlainObject(value)) {
    return `${pad}${key}:\n${blockLines(value, indent + 2)}`;
  }
  return `${pad}${key}: ${flowValue(value)}\n`;
}

function blockLines(
  value: { readonly [k: string]: YamlValue | undefined },
  indent: number,
): string {
  return Object.entries(value)
    .filter((e): e is [string, YamlValue] => e[1] !== undefined)
    .map(([k, v]) => fieldLines(KEY_TEXT.test(k) ? k : JSON.stringify(k), v, indent))
    .join("");
}

const lineStart = (text: string, pos: number) => text.lastIndexOf("\n", pos - 1) + 1;
const columnOf = (text: string, pos: number) => pos - lineStart(text, pos);

/** 値のノードの終わり（後ろのコメントと改行を含めて、行の終わりまで） */
function nodeEndLine(text: string, node: Node): number {
  const end = node.range?.[2] ?? node.range?.[1];
  if (end === undefined) throw new OrgYamlError("書き換える場所が分かりません");
  if (end > 0 && text[end - 1] === "\n") return end;
  const nl = text.indexOf("\n", end);
  return nl === -1 ? text.length : nl + 1;
}

/**
 * ブロックの表に項目を足す場所：最後の項目の値の行の終わりから、表のキーより深く字下げしたコメントの行
 * （空行をはさんでもよい。雛形の「▼…▲」など、その値に続くもの）までを含め、浅いコメント・次のキーの前で止める。
 * yaml のノードの終わり（range[2]）は、あとに続く浅いコメントと次のキーの字下げまで含むことがあるので使わない
 */
function blockAppendAt(text: string, node: Node, indent: number): number {
  const valueEnd = node.range?.[1];
  if (valueEnd === undefined) throw new OrgYamlError("書き換える場所が分かりません");
  const lineEnd = (pos: number) => {
    const nl = text.indexOf("\n", pos);
    return nl === -1 ? text.length : nl + 1;
  };
  let end = valueEnd > 0 && text[valueEnd - 1] === "\n" ? valueEnd : lineEnd(valueEnd);
  for (let at = end; at < text.length; ) {
    const next = lineEnd(at);
    const line = text.slice(at, next).replace(/\r?\n$/, "");
    at = next;
    if (line.trim() === "") continue;
    const comment = /^( *)#/.exec(line);
    if (comment === null || (comment[1]?.length ?? 0) <= indent) break;
    end = next;
  }
  return end;
}

function rangeOf(node: Node): readonly [number, number] {
  const r = node.range;
  if (!r) throw new OrgYamlError("書き換える場所が分かりません");
  return [r[0], r[1]];
}

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function applyEdits(text: string, edits: readonly Edit[]): string {
  let out = text;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

function keyOf(pair: Pair): string | undefined {
  const k = pair.key;
  return isScalar(k) ? String((k as Scalar).value) : undefined;
}

function findPair(map: YAMLMap, key: string): Pair<Node, Node> | undefined {
  return map.items.find((p) => keyOf(p) === key) as Pair<Node, Node> | undefined;
}

/** 書き換えたあとの、項目の値（読み直して比べる） */
function expectedEntry(
  before: Record<string, unknown> | undefined,
  patch: YamlPatch,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(before ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === DELETE_KEY) delete out[k];
    else out[k] = v;
  }
  return out;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

function verify(
  text: string,
  file: string,
  top: string,
  id: string,
  expected: Record<string, unknown> | undefined,
): void {
  const doc = parseDocument(text);
  if (doc.errors.length > 0)
    throw new OrgYamlError(`${file} を書き換えると yaml として読めなくなるので、書きません`);
  const js = doc.toJS() as Record<string, Record<string, unknown> | null | undefined> | null;
  const got = js?.[top]?.[id];
  if (expected === undefined ? got !== undefined : !same(got, expected)) {
    throw new OrgYamlError(
      `${file} の ${top}.${id} を、意図した値に書き換えられませんでした（書きません）`,
    );
  }
}

/** Document の API で書き直す（いちばん上の表が1行・ないとき） */
function rewriteWithDocument(
  text: string,
  file: string,
  top: string,
  id: string,
  next: Record<string, unknown> | undefined,
): string {
  const doc = parse(text, file);
  if (next === undefined) doc.deleteIn([top, id]);
  else {
    const topNode = doc.get(top, true);
    if (!isMap(topNode) || topNode.flow) doc.set(top, doc.createNode({}));
    const fresh = doc.get(top, true) as YAMLMap;
    fresh.flow = false;
    doc.setIn([top, id], doc.createNode(next));
  }
  return doc.toString({ lineWidth: 0 });
}

/**
 * いちばん上の表 `top` の項目 `id` を足す・変える。`patch` の `undefined` は変えない、`DELETE_KEY` は消す。
 * 新しい項目は `flowEntry` なら1行（`id: { ... }`）、そうでなければブロックで書く。
 */
export function upsertYamlEntry(
  text: string,
  file: string,
  top: string,
  id: string,
  patch: YamlPatch,
  opts: { readonly flowEntry: boolean },
): string {
  const doc = parse(text, file);
  const js = doc.toJS() as Record<string, Record<string, Record<string, unknown>> | null> | null;
  const before = js?.[top]?.[id] ?? undefined;
  const expected = expectedEntry(before, patch);
  const topNode = doc.get(top, true);
  if (!isMap(topNode) || topNode.flow || topNode.items.length === 0) {
    const out = rewriteWithDocument(text, file, top, id, expected);
    verify(out, file, top, id, expected);
    return out;
  }
  const pair = findPair(topNode, id);
  let out: string;
  if (pair === undefined) {
    const first = topNode.items[0] as Pair<Node, Node>;
    const last = topNode.items[topNode.items.length - 1] as Pair<Node, Node>;
    const indent = columnOf(text, rangeOf(first.key)[0]);
    let at = nodeEndLine(text, last.value ?? last.key);
    let prefix = "";
    if (at === text.length && !text.endsWith("\n")) prefix = "\n";
    const keyText = `${" ".repeat(indent)}${id}:`;
    const entries = Object.entries(expected) as [string, YamlValue][];
    const body = opts.flowEntry
      ? `${keyText} ${flowValue(expected as YamlValue)}\n`
      : `${keyText}\n${entries.map(([k, v]) => fieldLines(k, v, indent + 2)).join("")}`;
    // ブロックの表の最後に足す（最後の項目のすぐあと。その先のコメントは残す）
    at = Math.min(at, text.length);
    out = text.slice(0, at) + prefix + body + text.slice(at);
  } else {
    const value = pair.value;
    if (!isMap(value) || value.flow) {
      // 1行の項目：値を書き直す（値がなければ `id:` の後ろに書く）
      const [start, end] = value
        ? rangeOf(value)
        : [rangeOf(pair.key)[1] + 1, rangeOf(pair.key)[1] + 1];
      out = applyEdits(text, [
        { start, end, text: `${value ? "" : " "}${flowValue(expected as YamlValue)}` },
      ]);
    } else {
      out = patchBlockMap(text, value, patch);
    }
  }
  verify(out, file, top, id, expected);
  return out;
}

/** ブロックの表の、書いたキーだけを置き換える・足す・消す */
function patchBlockMap(text: string, map: YAMLMap, patch: YamlPatch): string {
  const edits: Edit[] = [];
  const pairs = map.items as Pair<Node, Node>[];
  const first = pairs[0];
  if (first === undefined) throw new OrgYamlError("書き換える場所が分かりません");
  const indent = columnOf(text, rangeOf(first.key)[0]);
  const last = pairs[pairs.length - 1] as Pair<Node, Node>;
  let appendAt = blockAppendAt(text, last.value ?? last.key, indent);
  let appendPrefix = "";
  if (appendAt === text.length && !text.endsWith("\n")) appendPrefix = "\n";
  appendAt = Math.min(appendAt, text.length);
  let appended = "";
  for (const [key, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    const pair = findPair(map, key);
    if (v === DELETE_KEY) {
      if (pair === undefined) continue;
      const start = lineStart(text, rangeOf(pair.key)[0]);
      const end = nodeEndLine(text, pair.value ?? pair.key);
      edits.push({ start, end, text: "" });
      continue;
    }
    if (pair === undefined) {
      appended += fieldLines(key, v, indent);
      continue;
    }
    const value = pair.value;
    if (value === null || value === undefined) {
      const end = rangeOf(pair.key)[1];
      // `key:` のあとの `:` の後ろに値を書く
      const colon = text.indexOf(":", end);
      edits.push({ start: colon + 1, end: colon + 1, text: ` ${flowValue(v)}` });
      continue;
    }
    const [start, end] = rangeOf(value);
    const original = text.slice(start, end);
    const trailing = /\s*$/.exec(original)?.[0] ?? "";
    if (isMap(value) && !value.flow && isPlainObject(v)) {
      // ブロックの表（task など）は、同じ下げ幅のブロックで丸ごと書き直す
      const col = columnOf(text, start);
      edits.push({
        start: lineStart(text, start),
        end: valueEndLine(text, value),
        text: blockLines(v, col),
      });
    } else if ((isSeq(value) || isMap(value)) && !value.flow && isObjectList(v)) {
      const col = columnOf(text, start);
      const lines = v.map((item) => `- ${flowValue(item)}`).join(`\n${" ".repeat(col)}`);
      edits.push({ start, end, text: `${lines}${trailing}` });
    } else {
      edits.push({ start, end, text: `${flowValue(v)}${trailing}` });
    }
  }
  if (appended !== "")
    edits.push({ start: appendAt, end: appendAt, text: appendPrefix + appended });
  return applyEdits(text, edits);
}

/** いちばん上の表 `top` の項目 `id` を消す（その項目の行だけ）。なければそのまま */
export function deleteYamlEntry(text: string, file: string, top: string, id: string): string {
  const doc = parse(text, file);
  const topNode = doc.get(top, true);
  if (!isMap(topNode)) return text;
  const pair = findPair(topNode, id);
  if (pair === undefined) return text;
  let out: string;
  if (topNode.flow) out = rewriteWithDocument(text, file, top, id, undefined);
  else {
    const start = lineStart(text, rangeOf(pair.key)[0]);
    const end = nodeEndLine(text, pair.value ?? pair.key);
    out = applyEdits(text, [{ start, end, text: "" }]);
  }
  verify(out, file, top, id, undefined);
  return out;
}

/** いちばん上の表の項目が1行（flow）で書かれているか（新しい項目の書き方をそろえる） */
export function entriesAreFlow(text: string, top: string, whenEmpty = false): boolean {
  const doc = parseDocument(text);
  const topNode = doc.get(top, true);
  if (!isMap(topNode) || topNode.items.length === 0) return whenEmpty;
  const value = (topNode.items[0] as Pair<Node, Node>).value;
  return isMap(value) && value.flow === true;
}

/** 値のノードの終わり（後ろのコメントを含めない。行の終わりまで） */
function valueEndLine(text: string, node: Node): number {
  const end = node.range?.[1];
  if (end === undefined) throw new OrgYamlError("書き換える場所が分かりません");
  if (end > 0 && text[end - 1] === "\n") return end;
  const nl = text.indexOf("\n", end);
  return nl === -1 ? text.length : nl + 1;
}

function idOfItem(item: unknown): string | undefined {
  if (!isMap(item)) return undefined;
  const v = item.get("id");
  return typeof v === "string" ? v : undefined;
}

function verifySeq(
  text: string,
  file: string,
  top: string,
  id: string,
  expected: Record<string, unknown> | undefined,
): void {
  const doc = parseDocument(text);
  if (doc.errors.length > 0)
    throw new OrgYamlError(`${file} を書き換えると yaml として読めなくなるので、書きません`);
  const js = doc.toJS() as Record<string, unknown> | null;
  const list = js?.[top];
  if (!Array.isArray(list)) {
    throw new OrgYamlError(
      `${file} の ${top} を、意図した値に書き換えられませんでした（書きません）`,
    );
  }
  const got = list.filter(
    (x) => typeof x === "object" && x !== null && (x as Record<string, unknown>).id === id,
  );
  const ok = expected === undefined ? got.length === 0 : got.length === 1 && same(got[0], expected);
  if (!ok) {
    throw new OrgYamlError(
      `${file} の ${top} の ${id} を、意図した値に書き換えられませんでした（書きません）`,
    );
  }
}

/** 並びのいちばん上の値が1行（`[]`）か、ないとき：Document で書き直す */
function rewriteSeqWithDocument(
  text: string,
  file: string,
  top: string,
  id: string,
  next: Record<string, unknown> | undefined,
): string {
  const doc = parse(text, file);
  const topNode = doc.get(top, true);
  const items = isSeq(topNode)
    ? (topNode.toJSON() as unknown[]).filter((x) => (x as { id?: unknown })?.id !== id)
    : [];
  if (next !== undefined) items.push(next);
  const node = doc.createNode(items);
  if (isSeq(node)) node.flow = items.length === 0;
  doc.set(top, node);
  return doc.toString({ lineWidth: 0 });
}

/**
 * 並びのいちばん上 `top`（`triggers`）の、`id` が同じ項目を足す・変える（D-131）。
 * `patch` の `undefined` は変えない、`DELETE_KEY` は消す。新しい項目は最後の項目のあとにブロックで書く
 */
export function upsertYamlSeqEntry(
  text: string,
  file: string,
  top: string,
  id: string,
  patch: YamlPatch,
): string {
  const doc = parse(text, file);
  const topNode = doc.get(top, true);
  const seq = isSeq(topNode) && !topNode.flow && topNode.items.length > 0 ? topNode : undefined;
  const item = seq?.items.find((x) => idOfItem(x) === id);
  const before =
    item === undefined ? undefined : ((item as YAMLMap).toJSON() as Record<string, unknown>);
  const expected = expectedEntry(before ?? { id }, patch);
  let out: string;
  if (seq === undefined) {
    out = rewriteSeqWithDocument(text, file, top, id, expected);
  } else if (item === undefined) {
    const first = seq.items[0] as Node;
    const last = seq.items[seq.items.length - 1] as Node;
    const firstStart = rangeOf(first)[0];
    const dash = text.lastIndexOf("-", firstStart);
    const indent = columnOf(text, dash < lineStart(text, firstStart) ? firstStart : dash);
    let at = valueEndLine(text, last);
    const prefix = at === text.length && !text.endsWith("\n") ? "\n" : "";
    at = Math.min(at, text.length);
    const { id: _id, ...rest } = expected;
    const body = `${" ".repeat(indent)}- id: ${flowValue(id)}\n${blockLines(rest as Record<string, YamlValue>, indent + 2)}`;
    out = text.slice(0, at) + prefix + body + text.slice(at);
  } else if (!isMap(item) || item.flow) {
    const [start, end] = rangeOf(item as Node);
    const original = text.slice(start, end);
    const trailing = /\s*$/.exec(original)?.[0] ?? "";
    out = applyEdits(text, [
      { start, end, text: `${flowValue(expected as YamlValue)}${trailing}` },
    ]);
  } else {
    out = patchBlockMap(text, item, patch);
  }
  verifySeq(out, file, top, id, expected);
  return out;
}

/** 並びのいちばん上 `top` の、`id` が同じ項目を消す（その項目の行だけ。最後の1つなら `[]`）。なければそのまま */
export function deleteYamlSeqEntry(text: string, file: string, top: string, id: string): string {
  const doc = parse(text, file);
  const topNode = doc.get(top, true);
  if (!isSeq(topNode)) return text;
  const item = topNode.items.find((x) => idOfItem(x) === id) as Node | undefined;
  if (item === undefined) return text;
  let out: string;
  if (topNode.flow) out = rewriteSeqWithDocument(text, file, top, id, undefined);
  else {
    const start = lineStart(text, rangeOf(item)[0]);
    const end = valueEndLine(text, item);
    const edits: Edit[] = [{ start, end, text: "" }];
    if (topNode.items.length === 1) {
      const pair = findPair(doc.contents as YAMLMap, top);
      if (pair === undefined) throw new OrgYamlError("書き換える場所が分かりません");
      const colon = text.indexOf(":", rangeOf(pair.key)[1]);
      edits.push({ start: colon + 1, end: colon + 1, text: " []" });
    }
    out = applyEdits(text, edits);
  }
  verifySeq(out, file, top, id, undefined);
  return out;
}

function verifyTop(
  text: string,
  file: string,
  top: string,
  expected: Record<string, unknown>,
): void {
  const doc = parseDocument(text);
  if (doc.errors.length > 0)
    throw new OrgYamlError(`${file} を書き換えると yaml として読めなくなるので、書きません`);
  const js = doc.toJS() as Record<string, unknown> | null;
  if (!same(js?.[top], expected)) {
    throw new OrgYamlError(
      `${file} の ${top} を、意図した値に書き換えられませんでした（書きません）`,
    );
  }
}

/**
 * いちばん上の設定の表 `top`（`wishes:` など。項目の表ではないもの）のキーを変える・足す（D-288 の4）。
 * `patch` の `undefined` は変えない、`DELETE_KEY` は消す。
 * - ブロックで書いた表は、書いたキーの値の文字だけを置き換え、ないキーは表の最後に足す（ほかの行は変えない）
 * - 1行の表（`wishes: { ... }`）は、その値を書き直す
 * - 値のない表（`wishes:`・`wishes: null`）はその行を、表がなければファイルの最後に、ブロックで書く
 * - 書いたあとで読み直し、意図した値になったかを確かめる。ならなければ `OrgYamlError`（書かない）
 */
export function upsertYamlTopMap(
  text: string,
  file: string,
  top: string,
  patch: YamlPatch,
): string {
  const doc = parse(text, file);
  const js = doc.toJS() as Record<string, unknown> | null;
  const raw = js?.[top];
  if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
    throw new OrgYamlError(`${file} の ${top} が表ではないので、書き換えられません`);
  }
  const before = (raw ?? undefined) as Record<string, unknown> | undefined;
  const expected = expectedEntry(before, patch);
  const pair = isMap(doc.contents) ? findPair(doc.contents, top) : undefined;
  const value = pair?.value;
  const block = `${top}:\n${blockLines(expected as Record<string, YamlValue>, 2)}`;
  let out: string;
  if (pair !== undefined && isMap(value) && !value.flow && value.items.length > 0) {
    out = patchBlockMap(text, value, patch);
  } else if (pair !== undefined && isMap(value)) {
    const [start, end] = rangeOf(value);
    out = applyEdits(text, [{ start, end, text: flowValue(expected as YamlValue) }]);
  } else if (pair !== undefined) {
    const start = lineStart(text, rangeOf(pair.key)[0]);
    const end = nodeEndLine(text, pair.value ?? pair.key);
    out = applyEdits(text, [{ start, end, text: block }]);
  } else {
    const sep = text === "" || text.endsWith("\n") ? "" : "\n";
    out = `${text}${sep}${text === "" ? "" : "\n"}${block}`;
  }
  verifyTop(out, file, top, expected);
  return out;
}
