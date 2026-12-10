/**
 * 5.8 の15の5・6、D-324・D-325：全体図の並べ方と動かし方の計算。外のライブラリを使わず、決まった段
 * （あなた → 社長室・役員室 → 部署）に、決まった大きさの札を並べる純粋な関数。描くのは components/OverviewMap.tsx。
 *
 * - 札の幅・行の高さは決めた値。文字の幅は見積もり（日本語は1文字1em、英数字は0.6em）で切る
 * - 線の端は行（部署あてなら見出し、あなたなら札）の左右の端。相手が右なら右から左へ、横の範囲が重なれば
 *   同じ側の外を回す。横向きに出入りする3次のベジェ曲線
 */
import type {
  EndpointKey,
  Flow,
  OverviewGroup,
  OverviewMember,
  OverviewModel,
} from "./overview.ts";
import { OWNER } from "./overview.ts";
import { hrefOf } from "./router.ts";
import { revealedString } from "./visible.ts";

export const LAYOUT = {
  cardW: 240,
  /** 線の札（幅 labelMaxW まで）が札（カード）の間に収まる幅 */
  gapX: 136,
  gapY: 80,
  margin: 40,
  rowH: 40,
  /** 札の下の余白 */
  pad: 6,
  /** 見出しの高さ（部署は2行の補足） */
  headH: 48,
  groupHeadH: 64,
  /** 1つの札に出す社員（D-324 の4） */
  maxRows: 12,
  /** 1段の部署の札（D-324 の3） */
  maxColumns: 4,
  /** 線の札（文字 11px、幅の上限） */
  labelFont: 11,
  labelMaxW: 120,
  labelH: 20,
} as const;

/** 拡大・縮小の範囲（D-325 の1） */
export const MIN_ZOOM = 0.3;
export const MAX_ZOOM = 2;

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

export type RowLayout =
  | {
      readonly kind: "member";
      readonly key: EndpointKey;
      readonly rect: Rect;
      readonly member: OverviewMember;
      /** 札の幅に切った文字（全文は member） */
      readonly name: string;
      readonly role: string;
      readonly state: string;
      /** 役職の欄（部長は「<部署>の担当」）の全文 */
      readonly roleFull: string;
    }
  | {
      readonly kind: "more";
      readonly key: string;
      readonly rect: Rect;
      readonly text: string;
      readonly href: string;
    }
  | { readonly kind: "empty"; readonly key: string; readonly rect: Rect; readonly text: string };

export type CardKind = "owner" | "ceo" | "executives" | "group" | "orphans";

export interface CardLayout {
  readonly key: string;
  readonly kind: CardKind;
  readonly rect: Rect;
  readonly headH: number;
  readonly title: string;
  readonly titleFull: string;
  readonly meta: readonly string[];
  readonly metaFull: readonly string[];
  readonly href: string | null;
  /** 見出しを線の端にするとき（あなた・部署）の鍵 */
  readonly anchor: EndpointKey | null;
  readonly rows: readonly RowLayout[];
}

export interface EdgeLayout {
  readonly flow: Flow;
  readonly d: string;
  readonly start: Point;
  readonly end: Point;
  readonly label: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly text: string;
  };
}

export interface OverviewLayout {
  readonly width: number;
  readonly height: number;
  readonly cards: readonly CardLayout[];
  /** 組織の線（あなた → CEO → 役員室・部署）。SVG の path の d */
  readonly orgLines: readonly string[];
  readonly edges: readonly EdgeLayout[];
}

// ---- 文字の幅（見積もり） ----

function charUnits(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp === 0x20) return 0.3;
  if (cp < 0x7f) return 0.6;
  // 半角カナ
  if (cp >= 0xff61 && cp <= 0xff9f) return 0.5;
  return 1;
}

export function textWidth(text: string, fontPx: number): number {
  let units = 0;
  for (const ch of text) units += charUnits(ch);
  return units * fontPx;
}

/**
 * 見えない文字・向きを変える文字を印にしてから（ほかの画面の SafeText と同じ）、幅に収まらなければ「…」を
 * 付けて切る
 */
export function fitText(text: string, maxPx: number, fontPx: number): string {
  const shown = revealedString(text).replace(/\s+/g, " ").trim();
  if (textWidth(shown, fontPx) <= maxPx) return shown;
  const ell = fontPx;
  let out = "";
  let w = 0;
  for (const ch of shown) {
    const cw = charUnits(ch) * fontPx;
    if (w + cw + ell > maxPx) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

// ---- 札 ----

const BOX_LABELS: Readonly<Record<string, string>> = {
  vm: "仮想マシン（vm）",
  srt: "コンテナ（srt）",
  none: "箱の外（none）",
};

const NAME_FONT = 12.5;
const SMALL_FONT = 11;
const TITLE_FONT = 13;
const TEXT_LEFT = 26;
const TEXT_RIGHT = 12;
const ROLE_MAX = 92;

function memberRow(member: OverviewMember, rect: Rect, roleFull: string): RowLayout {
  const role = fitText(roleFull, ROLE_MAX, SMALL_FONT);
  const nameMax = rect.w - TEXT_LEFT - TEXT_RIGHT - textWidth(role, SMALL_FONT) - 10;
  return {
    kind: "member",
    key: member.key,
    rect,
    member,
    name: fitText(member.name, nameMax, NAME_FONT),
    role,
    roleFull,
    state: fitText(member.stateText, rect.w - TEXT_LEFT - TEXT_RIGHT, SMALL_FONT),
  };
}

interface CardSpec {
  readonly key: string;
  readonly kind: CardKind;
  readonly headH: number;
  readonly title: string;
  readonly meta: readonly string[];
  readonly href: string | null;
  readonly anchor: EndpointKey | null;
  readonly members: readonly OverviewMember[];
  readonly roleOf: (m: OverviewMember) => string;
  /** 社員のいない札の行（あなたの札は行を持たない） */
  readonly emptyText: string | null;
  readonly moreHref: string;
}

function rowsHeight(spec: CardSpec): number {
  const n = spec.members.length;
  const rows = n === 0 ? (spec.emptyText === null ? 0 : 1) : Math.min(n, LAYOUT.maxRows + 1);
  return rows * LAYOUT.rowH;
}

function cardHeight(spec: CardSpec): number {
  return (
    spec.headH +
    rowsHeight(spec) +
    (spec.emptyText === null && spec.members.length === 0 ? 0 : LAYOUT.pad)
  );
}

/** 札を置き、社員の行の場所を `anchors` に書く（出ていない社員は「ほか n 人」の行） */
function placeCard(
  spec: CardSpec,
  x: number,
  y: number,
  anchors: Map<EndpointKey, Anchor>,
): CardLayout {
  const w = LAYOUT.cardW;
  const rect: Rect = { x, y, w, h: cardHeight(spec) };
  const rows: RowLayout[] = [];
  const top = y + spec.headH;
  // D-324 の4：出すのは12人まで。13人目からは「ほか n 人」の行にまとめる
  const overflow = spec.members.length > LAYOUT.maxRows;
  const shown = overflow ? spec.members.slice(0, LAYOUT.maxRows) : spec.members;
  shown.forEach((m, i) => {
    const r: Rect = { x, y: top + i * LAYOUT.rowH, w, h: LAYOUT.rowH };
    rows.push(memberRow(m, r, spec.roleOf(m)));
    anchors.set(m.key, { rect: r, card: spec.key });
  });
  if (overflow) {
    const r: Rect = { x, y: top + LAYOUT.maxRows * LAYOUT.rowH, w, h: LAYOUT.rowH };
    rows.push({
      kind: "more",
      key: `more:${spec.key}`,
      rect: r,
      text: `ほか ${spec.members.length - LAYOUT.maxRows} 人`,
      href: spec.moreHref,
    });
    for (const m of spec.members.slice(LAYOUT.maxRows))
      anchors.set(m.key, { rect: r, card: spec.key });
  }
  if (spec.members.length === 0 && spec.emptyText !== null) {
    rows.push({
      kind: "empty",
      key: `empty:${spec.key}`,
      rect: { x, y: top, w, h: LAYOUT.rowH },
      text: spec.emptyText,
    });
  }
  if (spec.anchor !== null) {
    anchors.set(spec.anchor, { rect: { x, y, w, h: spec.headH }, card: spec.key });
  }
  const textMax = w - 2 * 14;
  return {
    key: spec.key,
    kind: spec.kind,
    rect,
    headH: spec.headH,
    title: fitText(spec.title, textMax, TITLE_FONT),
    titleFull: spec.title,
    meta: spec.meta.map((t) => fitText(t, textMax, SMALL_FONT)),
    metaFull: spec.meta,
    href: spec.href,
    anchor: spec.anchor,
    rows,
  };
}

function groupSpec(g: OverviewGroup): CardSpec {
  const box = BOX_LABELS[g.box] ?? `箱の種類 ${g.box}`;
  const meta = [
    g.managerNames.length > 0 ? `${box}・部長 ${g.managerNames.join("・")}` : box,
    g.queue === null
      ? ""
      : `動いている ${g.queue.running} / 同時に ${g.queue.maxRuns}・待ち ${g.queue.waiting}`,
  ].filter((t) => t !== "");
  return {
    key: g.key,
    kind: "group",
    headH: LAYOUT.groupHeadH,
    title: g.name,
    meta,
    href: g.href,
    anchor: g.key,
    members: g.members,
    roleOf: (m) => m.roleName,
    emptyText: "社員はいません",
    moreHref: hrefOf({ name: "org" }),
  };
}

// ---- 線 ----

interface Anchor {
  readonly rect: Rect;
  readonly card: string;
}

function cubicAt(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  };
}

const r1 = (n: number) => Math.round(n * 10) / 10;

interface Curve {
  readonly d: string;
  readonly p: readonly [Point, Point, Point, Point];
}

function route(a: Anchor, b: Anchor, offset: number): Curve {
  const ay = a.rect.y + a.rect.h / 2 + offset;
  const by = b.rect.y + b.rect.h / 2 + offset;
  const aRight = a.rect.x + a.rect.w;
  const bRight = b.rect.x + b.rect.w;
  let p0: Point;
  let p1: Point;
  let p2: Point;
  let p3: Point;
  if (a.rect === b.rect) {
    // 自分のほかのスレッドへの依頼（D-275）：行の右に小さな輪
    p0 = { x: aRight, y: ay - 8 };
    p3 = { x: aRight, y: ay + 8 };
    p1 = { x: aRight + 48, y: ay - 22 };
    p2 = { x: aRight + 48, y: ay + 22 };
  } else if (a.card === b.card || (a.rect.x < bRight && b.rect.x < aRight)) {
    // 同じ札か、横の範囲が重なる（縦に並ぶ）：同じ側の外を回す
    const right = a.card === b.card || b.rect.x + b.rect.w / 2 >= a.rect.x + a.rect.w / 2;
    const bulge = 40 + Math.min(80, Math.abs(by - ay) * 0.12);
    if (right) {
      const out = Math.max(aRight, bRight) + bulge;
      p0 = { x: aRight, y: ay };
      p3 = { x: bRight, y: by };
      p1 = { x: out, y: ay };
      p2 = { x: out, y: by };
    } else {
      const out = Math.min(a.rect.x, b.rect.x) - bulge;
      p0 = { x: a.rect.x, y: ay };
      p3 = { x: b.rect.x, y: by };
      p1 = { x: out, y: ay };
      p2 = { x: out, y: by };
    }
  } else {
    const toRight = b.rect.x >= aRight;
    p0 = { x: toRight ? aRight : a.rect.x, y: ay };
    p3 = { x: toRight ? b.rect.x : bRight, y: by };
    const k = Math.max(40, Math.abs(p3.x - p0.x) * 0.5);
    const dir = toRight ? 1 : -1;
    p1 = { x: p0.x + dir * k, y: ay };
    p2 = { x: p3.x - dir * k, y: by };
  }
  const d = `M ${r1(p0.x)} ${r1(p0.y)} C ${r1(p1.x)} ${r1(p1.y)} ${r1(p2.x)} ${r1(p2.y)} ${r1(p3.x)} ${r1(p3.y)}`;
  return { d, p: [p0, p1, p2, p3] };
}

function overlaps(a: Rect, b: Rect, pad = 0): boolean {
  return (
    a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad
  );
}

/** 線の上の札の置き場所の候補（t）。真ん中から近い順に。線の端のすぐ近くは避ける */
const LABEL_TS: readonly number[] = (() => {
  const out: number[] = [0.5];
  for (let i = 1; i <= 42; i++) out.push(0.5 + i * 0.01, 0.5 - i * 0.01);
  return out;
})();

/**
 * D-324 の2：線の札を、札（カード）にもほかの線の札にも重ならない線の上の点に置く。どこにも置けなければ
 * 線の真ん中（図の下の一覧に、同じものがある）
 */
function placeLabel(
  curve: Curve,
  w: number,
  avoid: readonly Rect[],
  bounds: { readonly width: number },
): Rect {
  const [p0, p1, p2, p3] = curve.p;
  const at = (t: number): Rect => {
    const m = cubicAt(p0, p1, p2, p3, t);
    const x = Math.min(Math.max(m.x - w / 2, 2), bounds.width - w - 2);
    return { x: r1(x), y: r1(m.y - LAYOUT.labelH / 2), w: r1(w), h: LAYOUT.labelH };
  };
  for (const t of LABEL_TS) {
    const r = at(t);
    if (!avoid.some((o) => overlaps(r, o, 2))) return r;
  }
  return at(0.5);
}

// ---- 全体 ----

export function layoutOverview(model: OverviewModel): OverviewLayout {
  const { cardW, gapX, gapY, margin } = LAYOUT;
  const anchors = new Map<EndpointKey, Anchor>();

  const ownerSpec: CardSpec = {
    key: "owner",
    kind: "owner",
    headH: LAYOUT.headH,
    title: "あなた（オーナー）",
    meta: [
      model.totals.ownerApproval === null
        ? "承認待ちを読めていません"
        : model.totals.ownerApproval > 0
          ? `あなたの承認待ち ${model.totals.ownerApproval}`
          : "承認を待つものはありません",
    ],
    href: hrefOf({ name: "home" }),
    anchor: OWNER,
    members: [],
    roleOf: () => "",
    emptyText: null,
    moreHref: hrefOf({ name: "org" }),
  };
  const ceoSpec: CardSpec | null =
    model.ceo === null
      ? null
      : {
          key: "ceo",
          kind: "ceo",
          headH: LAYOUT.headH,
          title: "社長室",
          meta: ["CEO"],
          href: model.ceo.href,
          // D-323 の1：部署 ceo あての線は社長室の見出しに（部署 ceo の札が別にあれば、そちら）
          anchor: model.ceoRoom,
          members: [model.ceo],
          roleOf: (m) => m.roleName,
          emptyText: null,
          moreHref: hrefOf({ name: "org" }),
        };
  const execSpec: CardSpec | null =
    model.executives === null
      ? null
      : {
          key: "executives",
          kind: "executives",
          headH: LAYOUT.headH,
          title: model.executives.name,
          meta: ["部長（レビュー役）"],
          href: hrefOf({ name: "org" }),
          // D-323 の1：役員室あての部屋の会話・受け手の決まっていない依頼票は、役員室の見出しに
          anchor: model.executives.key,
          members: model.executives.members,
          roleOf: (m) => (m.managesName === null ? m.roleName : `${m.managesName}の担当`),
          emptyText: null,
          moreHref: hrefOf({ name: "org" }),
        };
  const deptSpecs: CardSpec[] = model.groups.map(groupSpec);
  if (model.orphans.length > 0) {
    deptSpecs.push({
      key: "orphans",
      kind: "orphans",
      headH: LAYOUT.headH,
      title: "部署が見つからない社員",
      meta: ["設定の部署にいない社員"],
      href: hrefOf({ name: "org" }),
      anchor: null,
      members: model.orphans,
      roleOf: (m) => m.roleName,
      emptyText: null,
      moreHref: hrefOf({ name: "org" }),
    });
  }

  // D-324 の3：1段に4つまで。段の数に合わせて1段の数をならす
  const deptRows: CardSpec[][] = [];
  if (deptSpecs.length > 0) {
    const rowCount = Math.ceil(deptSpecs.length / LAYOUT.maxColumns);
    const perRow = Math.ceil(deptSpecs.length / rowCount);
    for (let i = 0; i < deptSpecs.length; i += perRow)
      deptRows.push(deptSpecs.slice(i, i + perRow));
  }
  const rowWidth = (n: number) => n * cardW + (n - 1) * gapX;
  const contentW = Math.max(
    cardW,
    execSpec !== null ? 3 * cardW + 2 * gapX : cardW,
    ...deptRows.map((r) => rowWidth(r.length)),
  );
  // D-324 の2：左の外を回る線（膨らみは 40〜120、曲線はその 3/4 まで出る）が図の外に出ず、左の縦の線（幹。
  // x = margin / 2）とも交わらないように、左に余白をとる
  const extraLeft = 96;
  const center = margin + extraLeft + contentW / 2;
  const leftX = center - cardW / 2;

  const cards: CardLayout[] = [];
  const orgLines: string[] = [];
  let y = margin;

  const owner = placeCard(ownerSpec, leftX, y, anchors);
  cards.push(owner);
  y += owner.rect.h + gapY;

  // 社長室・役員室の段
  let parent: CardLayout = owner;
  let rowBottom = owner.rect.y + owner.rect.h;
  if (ceoSpec !== null || execSpec !== null) {
    const ceo = ceoSpec === null ? null : placeCard(ceoSpec, leftX, y, anchors);
    const exec = execSpec === null ? null : placeCard(execSpec, leftX + cardW + gapX, y, anchors);
    const ownerBottom = owner.rect.y + owner.rect.h;
    if (ceo !== null) {
      cards.push(ceo);
      orgLines.push(`M ${center} ${ownerBottom} V ${ceo.rect.y}`);
      parent = ceo;
    }
    if (exec !== null) {
      cards.push(exec);
      const midY = exec.rect.y + exec.headH / 2;
      orgLines.push(
        ceo !== null
          ? `M ${ceo.rect.x + cardW} ${midY} H ${exec.rect.x}`
          : `M ${center} ${ownerBottom} V ${midY} H ${exec.rect.x}`,
      );
    }
    rowBottom = Math.max(
      ceo === null ? 0 : ceo.rect.y + ceo.rect.h,
      exec === null ? 0 : exec.rect.y + exec.rect.h,
    );
    y = rowBottom + gapY;
  }

  // 部署の段。組織の線：親の札の下から横の線へ、段が折り返すときは左の縦の線から
  const parentX = parent.rect.x + cardW / 2;
  const parentBottom = parent.rect.y + parent.rect.h;
  const trunkX = margin / 2;
  const busYs: number[] = [];
  deptRows.forEach((row, i) => {
    const x0 = center - rowWidth(row.length) / 2;
    const placed = row.map((spec, j) => placeCard(spec, x0 + j * (cardW + gapX), y, anchors));
    cards.push(...placed);
    const busY = y - gapY / 2;
    busYs.push(busY);
    const xs = placed.map((c) => c.rect.x + cardW / 2);
    if (i === 0) {
      orgLines.push(`M ${parentX} ${parentBottom} V ${busY}`);
      xs.push(parentX);
    }
    if (deptRows.length > 1) xs.push(trunkX);
    orgLines.push(`M ${Math.min(...xs)} ${busY} H ${Math.max(...xs)}`);
    for (const c of placed) orgLines.push(`M ${c.rect.x + cardW / 2} ${busY} V ${c.rect.y}`);
    y += Math.max(...placed.map((c) => c.rect.h)) + gapY;
  });
  if (busYs.length > 1) orgLines.push(`M ${trunkX} ${busYs[0]} V ${busYs[busYs.length - 1]}`);

  // ---- やりとりの線（D-323）。両端が同じ札どうしの線は、少しずつずらす ----
  const drawn = model.flows.filter((f) => anchors.has(f.from) && anchors.has(f.to));
  const pairCount = new Map<string, number>();
  const pairKey = (f: Flow) => [f.from, f.to].sort().join("|");
  for (const f of drawn) pairCount.set(pairKey(f), (pairCount.get(pairKey(f)) ?? 0) + 1);
  const pairSeen = new Map<string, number>();
  const extraRight = 72;
  const width = margin * 2 + extraLeft + contentW + extraRight;
  // 札（カード）と、置いた線の札を避ける。置く順は線の鍵（種類・両端）の順にし、ほかの線が動き出す・
  // 止まる・並びが変わるだけでは、どの線も場所を変えない（読み直しのたびに札が跳ばない）
  const avoid: Rect[] = cards.map((c) => c.rect);
  const order = [...drawn].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const laid = new Map<Flow, EdgeLayout>();
  for (const flow of order) {
    const a = anchors.get(flow.from) as Anchor;
    const b = anchors.get(flow.to) as Anchor;
    const key = pairKey(flow);
    const n = pairCount.get(key) ?? 1;
    const i = pairSeen.get(key) ?? 0;
    pairSeen.set(key, i + 1);
    const curve = route(a, b, (i - (n - 1) / 2) * 6);
    const text = fitText(flow.label, LAYOUT.labelMaxW - 16, LAYOUT.labelFont);
    const tag = placeLabel(curve, textWidth(text, LAYOUT.labelFont) + 16, avoid, { width });
    avoid.push(tag);
    const [start, , , end] = curve.p;
    laid.set(flow, {
      flow,
      d: curve.d,
      start,
      end,
      label: { x: tag.x, y: tag.y, w: tag.w, text },
    });
  }
  const edges = drawn.map((f) => laid.get(f) as EdgeLayout);

  return {
    width,
    height: y - gapY + margin,
    cards,
    orgLines,
    edges,
  };
}

// ---- 動かし方（D-325） ----

export interface View {
  readonly x: number;
  readonly y: number;
  readonly k: number;
}

export function clampZoom(k: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k));
}

/** 全体を表示：図が枠に入るように縮める（1倍より大きくしない） */
export function fitView(
  size: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
): View {
  const pad = 24;
  const k = clampZoom(
    Math.min(1, (viewport.width - pad) / size.width, (viewport.height - pad) / size.height),
  );
  return {
    x: r1((viewport.width - size.width * k) / 2),
    y: r1(Math.max(pad / 2, (viewport.height - size.height * k) / 2)),
    k,
  };
}

/** 画面の (px, py) の下の点を動かさずに、factor 倍に拡大・縮小する */
export function zoomAt(view: View, factor: number, px: number, py: number): View {
  const k = clampZoom(view.k * factor);
  const s = k / view.k;
  return { x: px - (px - view.x) * s, y: py - (py - view.y) * s, k };
}
