/**
 * サービスの資格の作り方（5.14 の5、5.8 の14、D-358）。承認アプリの資格の画面・決めることの資格の行と、
 * 準備の確認（`aicoop check`・準備の画面）の案内が、同じものを使う。
 *
 * 承認アプリ（ブラウザ）からも読むので、Node の部品に依存しない（`@aicoop/shared/api` で読み込む）。
 *
 * - オーナーがターミナルを開かずに、どこでトークンを作り、どこに貼り付けるかが分かるようにする
 * - 中身の確かめは制御サーバーがする。ここでは、取り違えやすいもの（古い鍵・JSON）を登録の前に知らせるだけ
 */

/** 作り方を出すサービスの資格 */
export interface SecretGuide {
  /** 資格の ID（= サービスの ID） */
  readonly id: string;
  /** 画面に出すサービスの名前 */
  readonly service: string;
  /** 登録する資格の種類 */
  readonly kind: "static_token";
  /** トークンを作る場所（承認アプリでは新しいタブで開く） */
  readonly url: string;
  /** その場所でトークンを作るボタンの名前（サービスの画面の表記のまま） */
  readonly button: string;
  /** 1行の案内（決めることの行・準備の確認で、リンクを置けないところに出す。URL は含めない） */
  readonly where: string;
  /** 作り方の手順（ただの文字。URL は url に分ける） */
  readonly steps: readonly string[];
  /** 入力欄の下の注意 */
  readonly note: string;
}

const KAGGLE: SecretGuide = Object.freeze({
  id: "kaggle",
  service: "Kaggle",
  kind: "static_token",
  url: "https://www.kaggle.com/settings/api",
  button: "Generate New Token",
  where:
    "Kaggle の設定の「API」の「Generate New Token」で作ったトークン（KGAT_ で始まる）を貼り付けます",
  steps: Object.freeze([
    "研究専用の Kaggle のアカウントでログインする（社員が送ったノートブックは、このアカウントの権限で動きます）",
    "Kaggle の設定の API のページを開く（右上のアイコン → Settings の「API」）",
    "「Generate New Token」を押してトークンを作る",
    "出てきたトークン（KGAT_ で始まる）をコピーして、下の「トークン」の欄に貼り付ける",
  ]),
  note: "研究専用のアカウントを使い、価値のあるデータや、Kaggle の Secrets に入れたほかの資格を置かないでください（D-359）。トークンは作ったときにしか表示されません。なくしたら作り直して、ここで置き換えてください。「Legacy API Credentials」の古い鍵（kaggle.json）は使えません。",
});

/** 作り方を出すサービス（組み込みのサービスのうち、トークンを貼り付けるだけのもの） */
export const SECRET_GUIDES: readonly SecretGuide[] = Object.freeze([KAGGLE]);

/** その資格の ID の作り方（なければ null） */
export function secretGuideFor(id: string): SecretGuide | null {
  return SECRET_GUIDES.find((g) => g.id === id) ?? null;
}

/**
 * C1：サービス定義の資格の種類（`secret.kind`）が作り方と合うときだけ、その作り方を返す。
 * 種類が違う・定義に資格がない・作り方のないサービスは null（作り方を出さない）
 */
export function secretGuideForKind(
  id: string,
  kind: string | null | undefined,
): SecretGuide | null {
  const guide = secretGuideFor(id);
  return guide !== null && guide.kind === kind ? guide : null;
}

/**
 * D-358 の3：画面で登録する案内（準備の確認・保留の再送・資格の発行のエラーで使う）。
 * ターミナルのコマンドは書かない
 */
export function secretGuideHint(guide: SecretGuide): string {
  return `${guide.service} の設定（${guide.url}）の「${guide.button}」で作ったトークンを、承認アプリの資格の画面で ID ${guide.id}・種類 ${guide.kind} として貼り付けてください`;
}

const KAGGLE_ACCESS_TOKEN = /^KGAT_[0-9a-fA-F]{32}$/;
const KAGGLE_LEGACY_KEY = /^[0-9a-fA-F]{32}$/;
const RETRY = "「Generate New Token」で作った KGAT_ で始まるトークンだけを貼り付けてください";

function kaggleTokenProblem(text: string): string | null {
  const token = text.trim();
  const upper = token.toUpperCase();
  if (token.startsWith("{")) {
    return upper.includes("KGAT_")
      ? `JSON の形になっています。${RETRY}`
      : `古い形の鍵（kaggle.json の中身）のようです。これは使えません。${RETRY}`;
  }
  if (KAGGLE_LEGACY_KEY.test(token)) {
    return `古い形の鍵（Legacy API Credentials の key。16進の32文字）のようです。これは使えません。${RETRY}`;
  }
  if (upper.startsWith("KGRT_")) {
    return `リフレッシュトークン（KGRT_ で始まるもの）は使えません。${RETRY}`;
  }
  if (
    token.startsWith('"') ||
    token.startsWith("'") ||
    (token.includes("=") && upper.includes("KGAT_"))
  ) {
    return `引用符や「KAGGLE_API_TOKEN=」を付けずに、${RETRY}`;
  }
  if (upper.startsWith("KGAT") && !KAGGLE_ACCESS_TOKEN.test(token)) {
    return "Kaggle の API トークンは KGAT_ のあとが16進の32文字です。途中で切れていないか・余分な文字がないかを確かめて、貼り付け直してください";
  }
  if (/\s/.test(token)) {
    return `空白や改行が入っています。${RETRY}`;
  }
  return null;
}

/**
 * D-358 の4：貼り付けたトークンが、そのサービスのトークンの形として明らかにおかしいとき、その理由（日本語）。
 * 入力した中身は文に入れない。おかしくなければ・作り方のないサービスなら null（ほかの形は制御サーバーに任せる）
 */
export function secretTokenProblem(id: string, token: string): string | null {
  switch (secretGuideFor(id)?.id) {
    case "kaggle":
      return kaggleTokenProblem(token);
    default:
      return null;
  }
}
