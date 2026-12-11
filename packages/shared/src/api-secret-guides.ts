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
  /** 資格の ID（サービス定義の `secret.id`。書かなければサービスの ID。D-367） */
  readonly id: string;
  /** この資格を使う組み込みのサービスの ID */
  readonly serviceId: string;
  /** 画面に出すサービスの名前 */
  readonly service: string;
  /** 貼り付けるものの呼び名（「トークン」「API キー」） */
  readonly tokenName: string;
  /** 登録する資格の種類 */
  readonly kind: "static_token";
  /** トークンを作る場所（承認アプリでは新しいタブで開く） */
  readonly url: string;
  /** url へのリンクの文字（承認アプリ） */
  readonly linkLabel: string;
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
  serviceId: "kaggle",
  service: "Kaggle",
  tokenName: "トークン",
  kind: "static_token",
  url: "https://www.kaggle.com/settings/api",
  linkLabel: "Kaggle の API の設定を開く",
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

/** D-369：FRED の API キー（資格の ID は fred-api-key。D-367） */
const FRED: SecretGuide = Object.freeze({
  id: "fred-api-key",
  serviceId: "fred",
  service: "FRED",
  tokenName: "API キー",
  kind: "static_token",
  url: "https://fredaccount.stlouisfed.org/apikeys",
  linkLabel: "FRED の API キーのページを開く",
  button: "Request API Key",
  where:
    "FRED のアカウントの「API Keys」のページの「Request API Key」で作った API キー（英小文字と数字の32文字）を貼り付けます",
  steps: Object.freeze([
    "研究用の FRED のアカウントでログインする（なければ、同じページから無料で作れます）",
    "FRED のアカウントの「API Keys」のページを開く",
    "「Request API Key」を押し、使い道（例：社内の経済データの調査）を書いて、規約に同意して送る",
    "すぐに出る API キー（英小文字と数字の32文字）をコピーして、下の「トークン」の欄に貼り付ける",
  ]),
  note: "FRED の API キーは無料で、申し込むとすぐに出ます。研究用のアカウントで作ってください。キーは会社で1つを社員が分けて使い、FRED は1つのキーに1分あたり120回までしか答えません。なくしたり漏れたりしたら、同じページで作り直して、ここで置き換えてください。",
});

/** 作り方を出すサービス（組み込みのサービスのうち、トークンを貼り付けるだけのもの） */
export const SECRET_GUIDES: readonly SecretGuide[] = Object.freeze([KAGGLE, FRED]);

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
 * D-369 の2：サービス定義（サービスの ID・資格の ID・種類）が作り方とすべて合うときだけ、その作り方を返す。
 * オーナーが組み込みを別の形で上書きした・資格を使わない・作り方のないサービスは null
 */
export function secretGuideForService(service: {
  readonly id: string;
  readonly secret: { readonly id?: string | null | undefined; readonly kind: string } | null;
}): SecretGuide | null {
  if (service.secret === null) return null;
  const guide = secretGuideForKind(service.secret.id ?? service.id, service.secret.kind);
  return guide !== null && guide.serviceId === service.id ? guide : null;
}

/**
 * D-358 の3：画面で登録する案内（準備の確認・保留の再送・資格の発行のエラーで使う）。
 * ターミナルのコマンドは書かない
 */
export function secretGuideHint(guide: SecretGuide): string {
  return `${guide.service} の設定（${guide.url}）の「${guide.button}」で作った${spaced(guide.tokenName)}を、承認アプリの資格の画面で ID ${guide.id}・種類 ${guide.kind} として貼り付けてください`;
}

/** 「<サービス> の<呼び名>」（例：Kaggle のトークン・FRED の API キー）。画面・準備の確認に出す */
export function secretTokenLabel(guide: SecretGuide): string {
  return `${guide.service} の${spaced(guide.tokenName)}`;
}

/** 英字・数字で始まる語の前にだけ空白を入れる（「の API キー」「のトークン」） */
function spaced(word: string): string {
  return /^[A-Za-z0-9]/.test(word) ? ` ${word}` : word;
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

const FRED_API_KEY = /^[a-z0-9]{32}$/;
const FRED_RETRY = "API キー（英小文字と数字の32文字）だけを貼り付けてください";

/** D-369 の3：FRED の API キーは英小文字と数字の32文字（FRED がほかの形を断る） */
function fredKeyProblem(text: string): string | null {
  const key = text.trim();
  if (FRED_API_KEY.test(key)) return null;
  if (key.startsWith("{")) return `JSON の形になっています。${FRED_RETRY}`;
  if (key.includes("=")) {
    return `「api_key=」「FRED_API_KEY=」や URL を付けずに、${FRED_RETRY}`;
  }
  if (key.startsWith('"') || key.startsWith("'")) return `引用符を付けずに、${FRED_RETRY}`;
  if (/\s/.test(key)) return `空白や改行が入っています。${FRED_RETRY}`;
  if (/^[A-Za-z0-9]{32}$/.test(key)) {
    return "大文字が入っています。FRED の API キーは英小文字と数字です。出てきた文字のまま貼り付けてください";
  }
  return "FRED の API キーは英小文字と数字の32文字です。途中で切れていないか・余分な文字がないかを確かめて、貼り付け直してください";
}

/**
 * D-358 の4：貼り付けたトークンが、そのサービスのトークンの形として明らかにおかしいとき、その理由（日本語）。
 * 入力した中身は文に入れない。おかしくなければ・作り方のないサービスなら null（ほかの形は制御サーバーに任せる）
 */
export function secretTokenProblem(id: string, token: string): string | null {
  switch (secretGuideFor(id)?.id) {
    case "kaggle":
      return kaggleTokenProblem(token);
    case "fred-api-key":
      return fredKeyProblem(token);
    default:
      return null;
  }
}
