/**
 * 部署の背景（部屋の絵）の一覧と、どの絵が効くかの決まり（5.18、D-194・D-196〜D-198）。
 *
 * 承認アプリ（ブラウザ）からも `@aicoop/shared/api` で読むので、Node の部品に依存しない。
 *
 * - 絵は承認アプリの `public/backgrounds/<ID>.svg`（D-194）。ID と名前はここで決め、daemon と承認アプリで同じものを使う
 * - 部署ごとに、オーナーの選択と CEO の割り当てを別々に持ち（state.db の `group_backgrounds`）、
 *   効くのは「オーナーの選択 → CEO の割り当て → 既定」の順（D-196）
 * - 既定は D-194 の2（承認アプリの `backgroundFor`）と同じ決まり
 */

/** 背景の一覧（並びは、選ぶ画面の並び。5.18 の1） */
export const BACKGROUNDS = [
  { id: "office", name: "社長室" },
  { id: "dev", name: "開発室" },
  { id: "sales", name: "営業室" },
  { id: "boardroom", name: "役員室" },
  { id: "studio", name: "アトリエ" },
  { id: "library", name: "資料室" },
  { id: "lounge", name: "ラウンジ" },
] as const;

export type BackgroundId = (typeof BACKGROUNDS)[number]["id"];

export const BACKGROUND_IDS: readonly BackgroundId[] = BACKGROUNDS.map((b) => b.id);

/** 背景を決めた者（`default` は、オーナーも CEO も決めていない） */
export type BackgroundSource = "owner" | "ceo" | "default";

/** 背景の ID か（一覧にないもの・形の違うものは false。拒否側に倒す） */
export function isBackgroundId(value: unknown): value is BackgroundId {
  return typeof value === "string" && (BACKGROUND_IDS as readonly string[]).includes(value);
}

/** 背景の名前（社長室など） */
export function backgroundName(id: BackgroundId): string {
  return BACKGROUNDS.find((b) => b.id === id)?.name ?? id;
}

/** dev・sales・役員室・社長室のどれでもない部署に、ID から決まる順で割り当てる */
const OTHERS: readonly BackgroundId[] = ["studio", "library", "lounge"];

/**
 * 既定の背景（D-194 の2）。社長室・ホーム（部署なし）と部署 `ceo` は社長室、`executives` は役員室、
 * ID か名前に dev・開発 があれば開発室、sales・営業 があれば営業室、ほかは ID の文字から決まる。
 * 同じ ID なら、いつも同じ背景になる
 */
export function defaultBackgroundFor(groupId: string | null, groupName?: string): BackgroundId {
  if (groupId === null || groupId === "ceo") return "office";
  if (groupId === "executives") return "boardroom";
  const words = `${groupId} ${groupName ?? ""}`.toLowerCase();
  if (words.includes("dev") || words.includes("開発")) return "dev";
  if (words.includes("sales") || words.includes("営業")) return "sales";
  let sum = 0;
  for (const ch of groupId) sum = (sum * 31 + (ch.codePointAt(0) ?? 0)) % 9973;
  return OTHERS[sum % OTHERS.length] ?? "studio";
}

export interface BackgroundChoices {
  readonly groupId: string | null;
  readonly groupName?: string | undefined;
  /** オーナーの選択（state.db の値。一覧にないものは無いものとして扱う） */
  readonly owner: string | null;
  /** CEO の割り当て */
  readonly ceo: string | null;
}

/** 効いている背景と、決めた者（オーナーの選択 → CEO の割り当て → 既定。D-196 の3） */
export function resolveBackground(choices: BackgroundChoices): {
  readonly background: BackgroundId;
  readonly source: BackgroundSource;
} {
  if (isBackgroundId(choices.owner)) return { background: choices.owner, source: "owner" };
  if (isBackgroundId(choices.ceo)) return { background: choices.ceo, source: "ceo" };
  return {
    background: defaultBackgroundFor(choices.groupId, choices.groupName),
    source: "default",
  };
}

// ---- ローカルHTTP API の形（9.2、D-197） ----

export interface BackgroundChoiceView {
  readonly id: BackgroundId;
  readonly name: string;
}

/** 部署の背景の姿 */
export interface GroupBackgroundView {
  readonly group_id: string;
  readonly group_name: string;
  /** 効いている背景 */
  readonly background: BackgroundId;
  readonly source: BackgroundSource;
  /** オーナーの選択（なければ null） */
  readonly owner: BackgroundId | null;
  /** CEO の割り当て（なければ null。オーナーが選んでいても残る） */
  readonly ceo: BackgroundId | null;
  /** 既定（オーナーも CEO も決めていないときの背景） */
  readonly default: BackgroundId;
}

/** `GET /backgrounds` */
export interface BackgroundsResponse {
  readonly backgrounds: readonly BackgroundChoiceView[];
  /** groups.yaml の部署（`ceo`・`executives` を含む。並びは groups.yaml のまま） */
  readonly groups: readonly GroupBackgroundView[];
}

/** `POST /backgrounds/{group}` の本文。`null` は「CEO に任せる」（オーナーの選択を消す） */
export interface SetGroupBackgroundRequest {
  readonly background: BackgroundId | null;
}

/** `POST /backgrounds/{group}` の応答 */
export interface SetGroupBackgroundResponse {
  readonly group: GroupBackgroundView;
}
