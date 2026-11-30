/**
 * 5.8 の11の1・D-101：社員の返事を、Markdown の一部だけ読んで React の要素として出す。
 *
 * - 読むのは、段落・改行・見出し・箇条書き・番号つき・引用・コードのかたまり・区切り線・インラインのコード・
 *   太字・斜体・`http`・`https` のリンクだけ
 * - HTML は読まない（`innerHTML` を使わない。`<script>` も文字のまま）。画像は出さない（読み込むだけで外に知らせる）
 * - リンクは `http`・`https` だけ。新しいタブで開き、行き先の URL を見せる
 * - 文字は SafeText で出す（見えない文字・向きを変える文字を印にする）
 */
import type { ReactNode } from "react";
import { SafeText } from "../components/text.tsx";

type Block =
  | { readonly kind: "p"; readonly lines: readonly string[] }
  | { readonly kind: "heading"; readonly text: string }
  | { readonly kind: "ul"; readonly items: readonly string[] }
  | { readonly kind: "ol"; readonly start: number; readonly items: readonly string[] }
  | { readonly kind: "quote"; readonly lines: readonly string[] }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "hr" };

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const UL = /^\s{0,3}[-*+]\s+(.*)$/;
const OL = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;

/** ブロックに分ける（入れ子の箇条書きは、平らな項目として読む） */
export function parseBlocks(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  const isBlank = (l: string) => l.trim() === "";
  const startsBlock = (l: string) =>
    FENCE.test(l) || HEADING.test(l) || UL.test(l) || OL.test(l) || QUOTE.test(l) || HR.test(l);

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (isBlank(line)) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence !== null) {
      const mark = fence[1] ?? "```";
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trimStart().startsWith(mark)) {
        body.push(lines[i] ?? "");
        i++;
      }
      i++; // 閉じの行（なければ終わりまで）
      blocks.push({ kind: "code", text: body.join("\n") });
      continue;
    }
    if (HR.test(line)) {
      blocks.push({ kind: "hr" });
      i++;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      blocks.push({ kind: "heading", text: heading[1] ?? "" });
      i++;
      continue;
    }
    if (UL.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = UL.exec(lines[i] ?? "");
        if (m === null) break;
        items.push(m[1] ?? "");
        i++;
      }
      blocks.push({ kind: "ul", items });
      continue;
    }
    const ol = OL.exec(line);
    if (ol !== null) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = OL.exec(lines[i] ?? "");
        if (m === null) break;
        items.push(m[2] ?? "");
        i++;
      }
      blocks.push({ kind: "ol", start: Number(ol[1]), items });
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length) {
        const m = QUOTE.exec(lines[i] ?? "");
        if (m === null) break;
        quoted.push(m[1] ?? "");
        i++;
      }
      blocks.push({ kind: "quote", lines: quoted });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length) {
      const l = lines[i] ?? "";
      if (isBlank(l) || (para.length > 0 && startsBlock(l))) break;
      para.push(l);
      i++;
    }
    blocks.push({ kind: "p", lines: para });
  }
  return blocks;
}

/** リンクにしてよい URL（http・https だけ。空白・山かっこ・引用符を含まない） */
export function safeHref(url: string): string | null {
  if (!/^https?:\/\/[^\s<>"'`]+$/i.test(url)) return null;
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * インラインの読み方。順に：コード、画像（文字のまま）、リンク、太字、斜体、そのままの URL。
 * 1つも当たらなければ文字
 */
const INLINE =
  /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|!\[[^\]\n]*\]\([^)\n]*\)|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*(?=\S)([^*\n]*?\S)\*\*|__(?=\S)([^_\n]*?\S)__|\*(?=[^\s*])([^*\n]*?[^\s*])\*|(https?:\/\/[^\s<>()"'`]*[^\s<>()"'`.,;:!?、。）」』])/g;

function Text({ text }: { readonly text: string }) {
  return text === "" ? null : <SafeText text={text} />;
}

export function inline(text: string, depth = 0): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  const re = new RegExp(INLINE.source, "g");
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const [whole] = m;
    if (m.index > last) out.push(<Text key={key++} text={text.slice(last, m.index)} />);
    last = m.index + whole.length;
    if (m[1] !== undefined) {
      out.push(
        <code key={key++}>
          <SafeText text={(m[2] ?? "").replace(/^ (.*) $/, "$1")} />
        </code>,
      );
    } else if (whole.startsWith("!")) {
      // 画像は出さない（文字のまま）
      out.push(<Text key={key++} text={whole} />);
    } else if (m[3] !== undefined) {
      const href = safeHref(m[4] ?? "");
      if (href === null) {
        out.push(<Text key={key++} text={whole} />);
      } else {
        out.push(
          <span key={key++}>
            <a href={href} target="_blank" rel="noopener noreferrer">
              {depth < 3 ? inline(m[3], depth + 1) : <SafeText text={m[3]} />}
            </a>
            {m[3] !== href && (
              <span className="md-url">
                （<SafeText text={href} />）
              </span>
            )}
          </span>,
        );
      }
    } else if (m[5] !== undefined || m[6] !== undefined) {
      const inner = m[5] ?? m[6] ?? "";
      out.push(
        <strong key={key++}>
          {depth < 3 ? inline(inner, depth + 1) : <SafeText text={inner} />}
        </strong>,
      );
    } else if (m[7] !== undefined) {
      out.push(
        <em key={key++}>{depth < 3 ? inline(m[7], depth + 1) : <SafeText text={m[7]} />}</em>,
      );
    } else if (m[8] !== undefined) {
      const href = safeHref(m[8]);
      out.push(
        href === null ? (
          <Text key={key++} text={whole} />
        ) : (
          <a key={key++} href={href} target="_blank" rel="noopener noreferrer">
            <SafeText text={href} />
          </a>
        ),
      );
    }
  }
  if (last < text.length) out.push(<Text key={key++} text={text.slice(last)} />);
  return out;
}

function Lines({ lines }: { readonly lines: readonly string[] }) {
  return (
    <>
      {lines.map((l, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
        <span key={i}>
          {i > 0 && <br />}
          {inline(l)}
        </span>
      ))}
    </>
  );
}

export function Markdown({ text }: { readonly text: string }) {
  const blocks = parseBlocks(text);
  return (
    <div className="md">
      {blocks.map((b, i) => {
        switch (b.kind) {
          case "p":
            // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
            return <p key={i}>{<Lines lines={b.lines} />}</p>;
          case "heading":
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
              <p key={i} className="md-heading">
                <strong>{inline(b.text)}</strong>
              </p>
            );
          case "ul":
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
              <ul key={i}>
                {b.items.map((item, j) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
                  <li key={j}>{inline(item)}</li>
                ))}
              </ul>
            );
          case "ol":
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
              <ol key={i} start={b.start}>
                {b.items.map((item, j) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
                  <li key={j}>{inline(item)}</li>
                ))}
              </ol>
            );
          case "quote":
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
              <blockquote key={i}>
                <Lines lines={b.lines} />
              </blockquote>
            );
          case "code":
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
              <pre key={i} className="md-code">
                <code>
                  <SafeText text={b.text} />
                </code>
              </pre>
            );
          case "hr":
            // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
            return <hr key={i} />;
        }
        return null;
      })}
    </div>
  );
}

/** オーナー・system の発言：ただの文字（改行だけ保つ） */
export function PlainText({ text }: { readonly text: string }) {
  return (
    <p className="plain-text">
      <SafeText text={text} />
    </p>
  );
}
