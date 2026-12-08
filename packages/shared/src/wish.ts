/**
 * 社員の要望（ハーネスへの要望。5.20、D-282〜D-285）の文の扱い。
 *
 * - 整える：改行・タブを空白にし、制御文字・文字の向きを変える文字・見えない書式の文字を取り除き、
 *   続く空白を1つにして前後を切る（D-283 の1）
 * - 数える：Unicode のコードポイントで100文字まで（D-283 の2）
 * - 空・「特になし」などは、要望なし（D-283 の3）
 * - 資格に見える形を伏せる（D-284 の2）。値を知っている資格の伏せ字は daemon がする
 */

/** 要望の文の上限（コードポイント。5.20 の1・2、D-283 の2） */
export const WISH_MAX_CHARS = 100;

/** 伏せ字（実行の記録と同じ。11.5） */
export const WISH_MASK = "****";

export type WishParse =
  /** 記録する要望（整えたあとの文） */
  | { readonly kind: "wish"; readonly text: string }
  /** 書いていない・空・「特になし」 */
  | { readonly kind: "none" }
  /** 100文字を超えた（整えたあとのコードポイントの数） */
  | { readonly kind: "too_long"; readonly chars: number }
  /** 文字列でない */
  | { readonly kind: "invalid" };

/**
 * D-283 の1：要望の文を整える。
 * 空白に見える字（点字の空白 U+2800）は空白にし、表示しない字（Default_Ignorable_Code_Point：
 * ハングルの埋め字 U+115F・U+1160・U+3164・U+FFA0、異体字の選択子など）は取り除く
 */
export function normalizeWishText(raw: string): string {
  return raw
    .replace(/[\r\n\t\v\f\u0085\u2028\u2029\u2800]/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** 前のかっこ */
const LEADING_BRACKETS = /^[(（「『【[]+/u;
/** 後ろのかっこ・句読点（どの順に並んでいても） */
const TRAILING_MARKS = /[)）」』】\]。．.、，,！!？?…]+$/u;

/** 要望なしとみなす言葉（NFKC・小文字にし、空白・前のかっこ・後ろのかっこと句読点を除いたあとで比べる） */
const NO_WISH_WORDS: ReadonlySet<string> = new Set([
  "特になし",
  "とくになし",
  "特に無し",
  "特にない",
  "とくにない",
  "特に無い",
  "特にないです",
  "特になしです",
  "特にありません",
  "とくにありません",
  "特にございません",
  "なし",
  "無し",
  "なしです",
  "ない",
  "無い",
  "ないです",
  "ありません",
  "ございません",
  "何もない",
  "なにもない",
  "none",
  "nothing",
  "n/a",
  "na",
  "no",
  "nil",
  "-",
  "ー",
  "—",
  "–",
]);

/** D-283 の3：整えた文が、空か「特になし」などか */
export function isNoWish(normalized: string): boolean {
  const word = normalized
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, "")
    .replace(LEADING_BRACKETS, "")
    .replace(TRAILING_MARKS, "");
  return word === "" || NO_WISH_WORDS.has(word);
}

/**
 * 道具の引数の `wish`・`text` を読む（D-283）。
 * 切らない：100文字を超えたら too_long を返し、記録はしない
 */
export function parseWish(value: unknown): WishParse {
  if (value === undefined) return { kind: "none" };
  if (typeof value !== "string") return { kind: "invalid" };
  const text = normalizeWishText(value);
  if (isNoWish(text)) return { kind: "none" };
  const chars = [...text].length;
  if (chars > WISH_MAX_CHARS) return { kind: "too_long", chars };
  return { kind: "wish", text };
}

/** 値を知らない資格に見える形（D-284 の2）。上から順に伏せる */
const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  // 秘密鍵（PEM）。終わりの行がなければ文の終わりまで
  /-----BEGIN [A-Z0-9 ]*KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*KEY-----|$)/g,
  // JWT の形
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  // GitHub のトークン
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  // GitLab のトークン（個人・デプロイ・Runner・パイプラインのきっかけ・CI・OAuth・フィード・受信メール・SCIM）
  /\b(?:glpat|gldt|glrt|glptt|glcbt|gloas|glft|glimt|glsoat)-[A-Za-z0-9_.-]{20,}/g,
  // sk- で始まる鍵（Anthropic・OpenAI など）
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  // Slack のトークン
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  // AWS のアクセスキー
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  // Google の API キー
  /\bAIza[0-9A-Za-z_-]{30,}/g,
];

/** Bearer のあとの長い値 */
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi;

/** 英字と数字が混ざった32文字以上の続き（ハッシュ・ランダムなトークン） */
const LONG_TOKEN = /[A-Za-z0-9_-]{32,}/g;

/** D-284 の2：資格に見える形を `****` に伏せる */
export function maskCredentialLike(text: string): string {
  let out = text;
  for (const pattern of CREDENTIAL_PATTERNS) out = out.replace(pattern, WISH_MASK);
  out = out.replace(BEARER, (_m, prefix: string) => `${prefix}${WISH_MASK}`);
  return out.replace(LONG_TOKEN, (run) =>
    /[A-Za-z]/.test(run) && /[0-9]/.test(run) ? WISH_MASK : run,
  );
}
