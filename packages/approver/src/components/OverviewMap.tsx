/**
 * 5.8 の15・D-321〜D-325・D-327：全体図の SVG。並べ方は lib/overview-layout.ts で決め、ここでは描くだけ。
 * - 位置は SVG の属性（x・y・transform）で書く（CSP で style を書けないため。D-324）
 * - 社員の行・部署の見出し・線はリンク。名前は aria-label、全文は <title>（ホバーで出る）
 * - 背景のドラッグとホイールで動かし、Ctrl／⌘＋ホイール（トラックパッドのピンチ）で拡大・縮小（D-325）。
 *   キーボードでは、図の中のリンクに Tab で入ると、そのリンクが見えるように図を動かす。図の中で矢印のキーで動かし、
 *   + と - で拡大・縮小、0 で全体を表示する。どれも枠（div）に直に付ける（マウスとキーを足すだけで、読み上げの対象は
 *   中のリンクとボタン）
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { EndpointKey, Flow, OverviewModel } from "../lib/overview.ts";
import {
  type CardLayout,
  type EdgeLayout,
  fitView,
  LAYOUT,
  type OverviewLayout,
  type RowLayout,
  type View,
  zoomAt,
} from "../lib/overview-layout.ts";
import { revealedString } from "../lib/visible.ts";

const STEP = 1.25;
const PAN = 48;
/** カーソルが離れてから、濃い・薄いを戻すまで（行と行・札と線のあいだを動くときにチカチカさせない） */
const LEAVE_MS = 100;

/** 線の札とリンクの名前（D-328 の3） */
function flowName(flow: Flow, nameOf: (k: EndpointKey) => string): string {
  const ends = `${revealedString(nameOf(flow.from))} から ${revealedString(nameOf(flow.to))} へ`;
  const head = flow.items[0];
  if (flow.items.length === 1 && head !== undefined) {
    return `${revealedString(flow.label)}。${ends}。${head.state.label}`;
  }
  return `${flow.label}。${ends}`;
}

function flowClass(flow: Flow, hot: string | null): string {
  const cls = ["ov-flow", `ov-kind-${flow.kind}`];
  if (flow.active) cls.push("is-active");
  else if (flow.attention) cls.push("is-attention");
  else cls.push("is-waiting");
  if (hot !== null && (hot === flow.key || hot === flow.from || hot === flow.to)) {
    cls.push("is-hot");
  }
  return cls.join(" ");
}

function marker(flow: Flow): string {
  return flow.active
    ? "url(#ov-arrow-active)"
    : flow.attention
      ? "url(#ov-arrow-attention)"
      : "url(#ov-arrow-waiting)";
}

export function OverviewMap({
  model,
  layout,
}: {
  readonly model: OverviewModel;
  readonly layout: OverviewLayout;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  /** 利用者が動かしたら、大きさが変わっても合わせ直さない（D-325 の3） */
  const touched = useRef(false);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const [hotKey, setHot] = useState<string | null>(null);
  const leaveTimer = useRef<number | null>(null);
  // 枠のリスナーは1度だけ付ける。図は ref で読む（読み直しのたびに付け直さない）
  const layoutRef = useRef(layout);
  useLayoutEffect(() => {
    layoutRef.current = layout;
  }, [layout]);

  const fit = useCallback((size?: { readonly width: number; readonly height: number }) => {
    const el = frame.current;
    if (el === null || el.clientWidth === 0 || el.clientHeight === 0) return;
    setView(fitView(size ?? layoutRef.current, { width: el.clientWidth, height: el.clientHeight }));
  }, []);

  // はじめ（描く前に合わせ、開いたときに跳ばない）と、図の大きさが変わったとき（利用者が動かすまで）は、
  // 全体が入るように合わせる
  const { width, height } = layout;
  useLayoutEffect(() => {
    if (!touched.current) fit({ width, height });
  }, [fit, width, height]);

  // 枠の大きさが変わったとき
  useEffect(() => {
    const el = frame.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (!touched.current) fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);

  // ホイール：動かす。Ctrl／⌘ を押しながら（トラックパッドのピンチ）なら拡大・縮小。ページは動かさない
  useEffect(() => {
    const el = frame.current;
    if (el === null) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      touched.current = true;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
      const r = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) {
        const factor = Math.exp(-e.deltaY * unit * 0.002);
        setView((v) => zoomAt(v, factor, e.clientX - r.left, e.clientY - r.top));
      } else {
        const dx = (e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX) * unit;
        const dy = (e.shiftKey && e.deltaX === 0 ? 0 : e.deltaY) * unit;
        setView((v) => ({ ...v, x: v.x - dx, y: v.y - dy }));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const zoomCenter = useCallback((factor: number) => {
    const el = frame.current;
    touched.current = true;
    setView((v) => zoomAt(v, factor, (el?.clientWidth ?? 0) / 2, (el?.clientHeight ?? 0) / 2));
  }, []);
  const reset = useCallback(() => {
    touched.current = false;
    fit();
  }, [fit]);

  // 背景のドラッグ・図の中のキー・Tab で入ったリンクを見せる
  useEffect(() => {
    const el = frame.current;
    if (el === null) return;
    const pan = (dx: number, dy: number) => {
      touched.current = true;
      setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
    };
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || (e.target as Element).closest("a, button") !== null) return;
      drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
      el.setPointerCapture?.(e.pointerId);
    };
    const onMove = (e: PointerEvent) => {
      const d = drag.current;
      if (d === null || d.id !== e.pointerId) return;
      if (e.clientX === d.x && e.clientY === d.y) return;
      drag.current = { id: d.id, x: e.clientX, y: e.clientY };
      pan(e.clientX - d.x, e.clientY - d.y);
    };
    const onUp = (e: PointerEvent) => {
      if (drag.current?.id === e.pointerId) drag.current = null;
    };
    const KEYS: Readonly<Record<string, readonly [number, number]>> = {
      ArrowLeft: [PAN, 0],
      ArrowRight: [-PAN, 0],
      ArrowUp: [0, PAN],
      ArrowDown: [0, -PAN],
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const p = KEYS[e.key];
      if (p !== undefined) pan(p[0], p[1]);
      else if (e.key === "+" || e.key === "=") zoomCenter(STEP);
      else if (e.key === "-") zoomCenter(1 / STEP);
      else if (e.key === "0") reset();
      else return;
      e.preventDefault();
    };
    // ブラウザがページを動かしてフォーカスを見せたあとに測る。札が枠より大きければ、上（左）の端を見せる
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Element;
      window.setTimeout(() => {
        const box = el.getBoundingClientRect();
        const r = target.getBoundingClientRect();
        const m = 24;
        const shift = (lo: number, hi: number, min: number, max: number) =>
          lo < min + m ? min + m - lo : hi > max - m ? Math.max(max - m - hi, min + m - lo) : 0;
        const dx = shift(r.left, r.right, box.left, box.right);
        const dy = shift(r.top, r.bottom, box.top, box.bottom);
        if (dx !== 0 || dy !== 0) pan(dx, dy);
      }, 0);
    };
    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
    el.addEventListener("keydown", onKey);
    el.addEventListener("focusin", onFocusIn);
    return () => {
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
      el.removeEventListener("keydown", onKey);
      el.removeEventListener("focusin", onFocusIn);
    };
  }, [zoomCenter, reset]);

  // 濃い・薄い（D-325 の4）。入るのはすぐ、離れるのは少し待つ。いまの図にない鍵（読み直しで消えた線・
  // 社員）は忘れる
  const enter = useCallback((key: string) => {
    if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current);
    leaveTimer.current = null;
    setHot(key);
  }, []);
  const leave = useCallback(() => {
    if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => {
      leaveTimer.current = null;
      setHot(null);
    }, LEAVE_MS);
  }, []);
  useEffect(
    () => () => {
      if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current);
    },
    [],
  );
  const hover: Hover = (key) => ({
    onMouseEnter: () => enter(key),
    onMouseLeave: leave,
    onFocus: () => enter(key),
    onBlur: leave,
  });

  const live = useMemo(() => {
    const keys = new Set<string>();
    for (const e of layout.edges) keys.add(e.flow.key);
    for (const c of layout.cards) {
      if (c.anchor !== null) keys.add(c.anchor);
      for (const r of c.rows) if (r.kind === "member") keys.add(r.key);
    }
    return keys;
  }, [layout]);
  const hot = hotKey !== null && live.has(hotKey) ? hotKey : null;
  useEffect(() => {
    if (hotKey !== null && !live.has(hotKey)) setHot(null);
  }, [hotKey, live]);

  // つながる線がなければ、図を薄くしない（線のない社員の行に当てるだけで全体を点滅させない）
  const connected = new Set<string>();
  if (hot !== null) {
    for (const { flow: f } of layout.edges) {
      if (f.key === hot || f.from === hot || f.to === hot) {
        connected.add(f.from);
        connected.add(f.to);
      }
    }
  }
  const dim = connected.size > 0;

  return (
    <div className="ov-map">
      <div className="ov-tools">
        <span className="ov-zoom" aria-live="polite">
          {Math.round(view.k * 100)}%
        </span>
        <button type="button" className="button-small" onClick={() => zoomCenter(1 / STEP)}>
          縮小
        </button>
        <button type="button" className="button-small" onClick={() => zoomCenter(STEP)}>
          拡大
        </button>
        <button type="button" className="button-small" onClick={reset}>
          全体を表示
        </button>
      </div>
      <div ref={frame} className="ov-frame">
        {/* biome-ignore lint/a11y/useSemanticElements: 図の中の札と線のまとまり（フォームの fieldset ではない） */}
        <svg
          className={dim ? "ov-svg has-hot" : "ov-svg"}
          width="100%"
          height="100%"
          role="group"
          aria-label="会社の全体図"
        >
          <defs>
            {(["active", "attention", "waiting"] as const).map((k) => (
              <marker
                key={k}
                id={`ov-arrow-${k}`}
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 9 5 L 0 9 z" className={`ov-arrow ov-arrow-${k}`} />
              </marker>
            ))}
          </defs>
          <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
            {layout.orgLines.map((d) => (
              <path key={d} d={d} className="ov-org" />
            ))}
            {/* 線は札（カード）の下を通し、線の札は札の上に置く（D-324 の2） */}
            {layout.edges.map((e) => (
              <EdgeLine
                key={e.flow.key}
                edge={e}
                className={flowClass(e.flow, hot)}
                markerEnd={marker(e.flow)}
                handlers={hover(e.flow.key)}
              />
            ))}
            {layout.cards.map((c) => (
              <Card key={c.key} card={c} hot={hot} connected={connected} hover={hover} />
            ))}
            {layout.edges.map((e) => (
              <EdgeTag
                key={e.flow.key}
                edge={e}
                name={flowName(e.flow, model.nameOf)}
                className={flowClass(e.flow, hot)}
                handlers={hover(e.flow.key)}
              />
            ))}
          </g>
        </svg>
      </div>
    </div>
  );
}

type Hover = (key: string) => {
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onFocus: () => void;
  onBlur: () => void;
};

function cardLabel(c: CardLayout): string {
  switch (c.kind) {
    case "owner":
      return `${c.titleFull}：${c.metaFull.join("・")}`;
    case "group":
      return `${revealedString(c.titleFull)}（部署）`;
    default:
      return `${revealedString(c.titleFull)}（組織の画面）`;
  }
}

function Card({
  card: c,
  hot,
  connected,
  hover,
}: {
  readonly card: CardLayout;
  readonly hot: string | null;
  readonly connected: ReadonlySet<string>;
  readonly hover: Hover;
}) {
  const { x, y, w, h } = c.rect;
  const head = (
    <>
      <rect className="ov-head-hit" x={x} y={y} width={w} height={c.headH} rx={8} />
      <text className="ov-title" x={x + 14} y={y + 22}>
        {c.title}
      </text>
      {c.meta.map((m, i) => (
        <text key={m} className="ov-meta" x={x + 14} y={y + 39 + i * 15}>
          {m}
        </text>
      ))}
      <title>{[revealedString(c.titleFull), ...c.metaFull.map(revealedString)].join("\n")}</title>
    </>
  );
  const anchorHot = c.anchor !== null && (hot === c.anchor || connected.has(c.anchor));
  return (
    <g className={`ov-card ov-card-${c.kind}`}>
      <rect className="ov-box" x={x} y={y} width={w} height={h} rx={8} />
      {c.rows.length > 0 && <path className="ov-rule" d={`M ${x} ${y + c.headH} H ${x + w}`} />}
      {c.href !== null ? (
        <a
          href={c.href}
          aria-label={cardLabel(c)}
          className={anchorHot ? "ov-head is-hot" : "ov-head"}
          {...(c.anchor === null ? {} : hover(c.anchor))}
        >
          {head}
        </a>
      ) : (
        <g className="ov-head">{head}</g>
      )}
      {c.rows.map((r) => (
        <CardRow
          key={r.key}
          row={r}
          prefix={c.kind === "ceo" ? "社長室：" : ""}
          hot={r.kind === "member" && (hot === r.key || connected.has(r.key))}
          hover={hover}
        />
      ))}
    </g>
  );
}

function CardRow({
  row: r,
  prefix,
  hot,
  hover,
}: {
  readonly row: RowLayout;
  readonly prefix: string;
  readonly hot: boolean;
  readonly hover: Hover;
}) {
  const { x, y, w, h } = r.rect;
  if (r.kind === "empty") {
    return (
      <text className="ov-empty" x={x + 14} y={y + 24}>
        {r.text}
      </text>
    );
  }
  if (r.kind === "more") {
    return (
      <a href={r.href} aria-label={`${r.text}（組織の画面）`} className="ov-row ov-more">
        <rect className="ov-row-hit" x={x + 1} y={y} width={w - 2} height={h} rx={4} />
        <text className="ov-state" x={x + 26} y={y + 24}>
          {r.text}
        </text>
      </a>
    );
  }
  const m = r.member;
  const tone = m.tone ?? "none";
  const label = `${prefix}${revealedString(m.name)}（${revealedString(r.roleFull)}）：${m.stateText}`;
  return (
    <a
      href={m.href}
      aria-label={label}
      className={hot ? "ov-row is-hot" : "ov-row"}
      {...hover(r.key)}
    >
      <rect className="ov-row-hit" x={x + 1} y={y} width={w - 2} height={h} rx={4} />
      <circle className={`ov-dot tone-${tone}`} cx={x + 15} cy={y + 13} r={3.5} />
      <text className="ov-name" x={x + 26} y={y + 17}>
        {r.name}
      </text>
      <text className="ov-role" x={x + w - 12} y={y + 17} textAnchor="end">
        {r.role}
      </text>
      <text className={m.runnable ? "ov-state" : "ov-state is-off"} x={x + 26} y={y + 32}>
        {r.state}
      </text>
      <title>{label}</title>
    </a>
  );
}

/** 線（押せるが、読み上げでは線の札のリンクだけにする） */
function EdgeLine({
  edge: e,
  className,
  markerEnd,
  handlers,
}: {
  readonly edge: EdgeLayout;
  readonly className: string;
  readonly markerEnd: string;
  readonly handlers: ReturnType<Hover>;
}) {
  return (
    <a href={e.flow.href} className={className} tabIndex={-1} aria-hidden="true" {...handlers}>
      <path className="ov-flow-hit" d={e.d} />
      <path className="ov-flow-line" d={e.d} markerEnd={markerEnd} />
    </a>
  );
}

/** 線の札（線のリンクの名前と、全文の <title>） */
function EdgeTag({
  edge: e,
  name,
  className,
  handlers,
}: {
  readonly edge: EdgeLayout;
  readonly name: string;
  readonly className: string;
  readonly handlers: ReturnType<Hover>;
}) {
  const l = e.label;
  return (
    <a href={e.flow.href} aria-label={name} className={className} {...handlers}>
      <rect
        className="ov-flow-tag"
        x={l.x}
        y={l.y}
        width={l.w}
        height={LAYOUT.labelH}
        rx={LAYOUT.labelH / 2}
      />
      <text className="ov-flow-text" x={l.x + 8} y={l.y + 14}>
        {l.text}
      </text>
      <title>{name}</title>
    </a>
  );
}
