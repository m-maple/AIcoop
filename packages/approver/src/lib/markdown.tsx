/**
 * 5.8 の11の1・D-101・D-209：社員の返事の Markdown を、react-markdown（構文の木 → React の要素）で出す。
 *
 * - 読み方は CommonMark と GFM（remark-gfm：表・取り消し線・チェックリスト・注・URL の自動リンク）。
 *   段落の中の改行は、そのまま改行にする（remark-breaks）。取り消し線は `~~` だけ（`10~20` を消さない）
 * - 出す要素は `ALLOWED` だけ。一覧にない要素は中の文字だけを残す。属性は要素ごとに決めたものだけを写す
 *   （`id`・`class`・`data-*`・`style` は写さない。表のセルの寄せだけは写す）
 * - HTML は読まない（`innerHTML` を使わない。`<script>` も文字のまま）。画像は出さない（読み込むだけで外に知らせる）
 * - リンクは `http`・`https` だけ。新しいタブで開き、行き先の URL を見せる。ほかは `[文字](URL)` の文字のまま
 * - 文字はすべて SafeText で出す（見えない文字・向きを変える文字を印にする）
 */
import { Children, type ComponentProps, type CSSProperties, memo, type ReactNode } from "react";
import ReactMarkdown, { type Components, type ExtraProps, type Options } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { SafeText } from "../components/text.tsx";

/** 構文の木（hast）の節。必要なところだけ */
interface HastNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/** 出す要素（D-209 の2）。`img` は画像にせず文字にするために入れる。`section` などは中の文字だけ残す */
const ALLOWED: readonly string[] = [
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
  "code",
  "hr",
  "br",
  "strong",
  "em",
  "del",
  "a",
  "img",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "input",
  "sup",
];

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
 * URL の属性：`a` と `img` は元の値のまま部品に渡し、部品が決める（リンクにするのは safeHref だけ、
 * 画像は文字にする）。ほかの要素の URL の属性は消す
 */
function urlTransform(url: string, _key: string, node: { readonly tagName: string }) {
  return node.tagName === "a" || node.tagName === "img" ? url : null;
}

/**
 * Markdown の中の HTML（`raw`）を文字にする。段落の外にあるもの（HTML のかたまり）は段落に入れ、
 * 行ごとに改行する（文字がすべて部品を通って SafeText で出るように）
 */
function rawAsText() {
  const walk = (node: HastNode, top: boolean) => {
    if (node.children === undefined) return;
    node.children = node.children.map((child): HastNode => {
      if (child.type !== "raw") {
        walk(child, false);
        return child;
      }
      const value = child.value ?? "";
      if (!top) return { type: "text", value };
      const parts: HastNode[] = [];
      value.split("\n").forEach((line, i) => {
        if (i > 0) parts.push({ type: "element", tagName: "br", properties: {}, children: [] });
        parts.push({ type: "text", value: line });
      });
      return { type: "element", tagName: "p", properties: {}, children: parts };
    });
  };
  return (tree: HastNode) => walk(tree, true);
}

/** 子の文字を SafeText にする。ブロックのあいだの改行だけの文字は捨てる */
function safe(children: ReactNode): ReactNode {
  return Children.map(children, (child) => {
    if (typeof child !== "string") return child;
    if (child.includes("\n") && child.trim() === "") return null;
    return <SafeText text={child} />;
  });
}

function textOf(node: HastNode | undefined): string {
  if (node === undefined) return "";
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(textOf).join("");
}

function Link({ href, children, node }: ComponentProps<"a"> & ExtraProps) {
  const url = href ?? "";
  const ok = safeHref(url);
  const label = textOf(node as HastNode | undefined);
  if (ok === null) {
    // 注の行き来（# で始まる）と、メールアドレスの自動リンクは、リンクにせず文字だけ
    if (url === "" || url.startsWith("#") || url === label || url === `mailto:${label}`) {
      return <>{safe(children)}</>;
    }
    return (
      <>
        [{safe(children)}](
        <SafeText text={url} />)
      </>
    );
  }
  return (
    <>
      <a href={ok} target="_blank" rel="noopener noreferrer">
        {safe(children)}
      </a>
      {label !== ok && (
        <span className="md-url">
          （<SafeText text={ok} />）
        </span>
      )}
    </>
  );
}

/** 画像は読み込まず、`![説明](URL)` の文字のまま出す */
function Image({ alt, src }: ComponentProps<"img"> & ExtraProps) {
  return (
    <>
      ![
      <SafeText text={alt ?? ""} />
      ](
      <SafeText text={typeof src === "string" ? src : ""} />)
    </>
  );
}

function Heading({ children }: { readonly children?: ReactNode }) {
  return (
    <p className="md-heading">
      <strong>{safe(children)}</strong>
    </p>
  );
}

/** 表のセル：寄せ（`text-align`）だけを写す */
function cellStyle(style: CSSProperties | undefined): CSSProperties | undefined {
  const align = style?.textAlign;
  return align === "left" || align === "center" || align === "right"
    ? { textAlign: align }
    : undefined;
}

const COMPONENTS: Components = {
  p: ({ children }) => <p>{safe(children)}</p>,
  h1: Heading,
  h2: Heading,
  h3: Heading,
  h4: Heading,
  h5: Heading,
  h6: Heading,
  ul: ({ children }) => <ul>{safe(children)}</ul>,
  ol: ({ children, start }) => <ol start={start}>{safe(children)}</ol>,
  li: ({ children }) => <li>{safe(children)}</li>,
  blockquote: ({ children }) => <blockquote>{safe(children)}</blockquote>,
  pre: ({ children }) => <pre className="md-code">{safe(children)}</pre>,
  // コードのかたまりの終わりの改行は、構文の木が足したものなので外す
  code: ({ children }) => (
    <code>
      {Children.map(children, (child) =>
        typeof child === "string" ? <SafeText text={child.replace(/\n$/, "")} /> : child,
      )}
    </code>
  ),
  hr: () => <hr />,
  br: () => <br />,
  strong: ({ children }) => <strong>{safe(children)}</strong>,
  em: ({ children }) => <em>{safe(children)}</em>,
  del: ({ children }) => <del>{safe(children)}</del>,
  sup: ({ children }) => <sup>{safe(children)}</sup>,
  a: Link,
  img: Image,
  table: ({ children }) => (
    <div className="md-table">
      <table>{safe(children)}</table>
    </div>
  ),
  thead: ({ children }) => <thead>{safe(children)}</thead>,
  tbody: ({ children }) => <tbody>{safe(children)}</tbody>,
  tr: ({ children }) => <tr>{safe(children)}</tr>,
  th: ({ children, style }) => <th style={cellStyle(style)}>{safe(children)}</th>,
  td: ({ children, style }) => <td style={cellStyle(style)}>{safe(children)}</td>,
  // チェックリストの印：押せない
  input: ({ type, checked }) =>
    type === "checkbox" ? (
      <input type="checkbox" checked={checked === true} disabled readOnly />
    ) : null,
};

const REMARK_PLUGINS: Options["remarkPlugins"] = [
  [remarkGfm, { singleTilde: false }],
  remarkBreaks,
];
const REHYPE_PLUGINS: Options["rehypePlugins"] = [rawAsText];
const REMARK_REHYPE_OPTIONS: Options["remarkRehypeOptions"] = {
  // 注の見出しは「注」。注から本文へ戻る印（↩）は出さない
  footnoteLabel: "注",
  footnoteBackContent: () => [],
};

export const Markdown = memo(function Markdown({ text }: { readonly text: string }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        remarkRehypeOptions={REMARK_REHYPE_OPTIONS}
        allowedElements={ALLOWED}
        unwrapDisallowed
        urlTransform={urlTransform}
        components={COMPONENTS}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

/** オーナー・system の発言：ただの文字（改行だけ保つ） */
export function PlainText({ text }: { readonly text: string }) {
  return (
    <p className="plain-text">
      <SafeText text={text} />
    </p>
  );
}
