/**
 * 設定の画面の「サービス（HTTP の API）」（5.2.3、5.14 の4の8、D-268〜D-274）の API の形と、ひな形。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /services` | サービス定義（組み込みとオーナーのもの）・使っている役職と部署・鍵の状態（中身は出さない）・ひな形 |
 * | `POST /services/changes` | 足す・変える・消すの設定の変更（`services/<ID>.yaml`）を作り、署名を待つ |
 *
 * どれも PC のブラウザのセッションだけ。承認アプリ（ブラウザ）からも読むので、Node の部品に依存しない。
 */

/** 宛先の scheme（5.2.3 の9、D-269） */
export type ServiceSchemeName = "http" | "https";

/** 宛先がインターネットか、この PC・LAN か（5.2.3 の9、D-269・D-270） */
export type ServiceNetworkName = "internet" | "local";

/** 操作が読むだけか、書くか（5.2.3 の8、D-252） */
export type ServiceOperationAccess = "read" | "write";

/** 操作の札（5.2.3 の5） */
export type ServiceOperationTagName = "reads_external" | "reads_internal" | "sends_external";

/** フォームで選べるメソッド */
export const SERVICE_FORM_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;
export type ServiceFormMethod = (typeof SERVICE_FORM_METHODS)[number];

/** フォームで書ける `match` の1行（`host` は書けない） */
export interface ServiceMatchInput {
  readonly method: readonly ServiceFormMethod[];
  readonly path: string;
}

/** フォームで書ける操作 */
export interface ServiceOperationInput {
  readonly access: ServiceOperationAccess;
  readonly match: readonly ServiceMatchInput[];
  readonly tags?: readonly ServiceOperationTagName[];
}

/**
 * フォームで書けるサービス定義（`id` を除く。D-268 の2・3）。鍵は資格保管庫の `static_token` で、資格の ID は
 * サービスの ID と同じ（5.2.8）。`env`・`header` だけを書く
 */
export interface ServiceEntryInput {
  readonly name?: string;
  readonly hosts: readonly string[];
  readonly port?: number;
  readonly scheme?: ServiceSchemeName;
  readonly network?: ServiceNetworkName;
  readonly secret?: { readonly env: string; readonly header: string };
  readonly operations: Readonly<Record<string, ServiceOperationInput>>;
}

/**
 * `POST /services/changes`：足す・変えるなら `upsert`（`entry` が定義のすべて。ファイルを丸ごと書き直す）、
 * 消すなら `remove`。応答は `POST /config/changes` と同じ（`CreateConfigChangeResponse`）
 */
export type ServiceChangeRequest =
  | { readonly op: "upsert"; readonly id: string; readonly entry: ServiceEntryInput }
  | { readonly op: "remove"; readonly id: string };

/** サービスの鍵の状態（中身は出さない） */
export type ServiceKeyState =
  /** 登録してある（種類も合う） */
  | "ok"
  /** 資格（ID は定義の `secret.id`、なければサービスの ID。D-367）が登録されていない */
  | "missing"
  /** 登録した資格の種類が、定義の `secret.kind` で使えるものと違う */
  | "wrong_kind"
  /** 登録していないので、GitHub CLI（gh）のログインを使う（`gh_cli`。D-81） */
  | "gh_login";

export interface ServiceOperationView {
  /** 操作の名前（`<service>.` を除いたもの） */
  readonly name: string;
  readonly access: ServiceOperationAccess;
  readonly match: readonly {
    readonly method: readonly string[];
    readonly host: string | null;
    readonly path: string;
  }[];
  readonly tags: readonly ServiceOperationTagName[];
}

export interface ServiceView {
  readonly id: string;
  /** 表示名（書いていなければ null） */
  readonly name: string | null;
  /** 組み込みの定義（`fred`・`github`・`gmail`・`kaggle`・`web`。オーナーが上書きしていても true） */
  readonly builtin: boolean;
  /** 効いている定義のファイル（home からの相対パス）。組み込みのままなら null */
  readonly file: string | null;
  /** フォームで変える・消すことができるか（D-268 の3） */
  readonly editable: boolean;
  /** フォームで変えられない理由（変えられるなら null） */
  readonly not_editable_reason: string | null;
  readonly hosts: readonly string[];
  readonly port: number | null;
  readonly scheme: ServiceSchemeName | null;
  readonly network: ServiceNetworkName;
  /** 鍵。鍵を使わなければ null */
  readonly secret: {
    /** 資格の ID（定義の `secret.id`、なければサービスの ID。D-367） */
    readonly id: string;
    readonly env: string;
    readonly kind: string;
    /** 仮の札を入れるヘッダー（クエリに入れる資格なら null） */
    readonly header: string | null;
    /** 仮の札を入れるクエリの項目の名前（ヘッダーに入れる資格なら null。D-366） */
    readonly query: string | null;
    readonly state: ServiceKeyState;
  } | null;
  readonly operations: readonly ServiceOperationView[];
  /** そのサービスの操作を許可に書いている役職（`allow`）と、上限に書いている部署（`ceiling`） */
  readonly used_by: {
    readonly roles: readonly { readonly id: string; readonly name: string }[];
    readonly groups: readonly { readonly id: string; readonly name: string }[];
  };
  /** フォームで変えられるなら、いまの定義をフォームの形にしたもの（変えられなければ null） */
  readonly entry: ServiceEntryInput | null;
}

/** ひな形（D-273） */
export interface ServiceTemplate {
  /** ひな形の ID（足すときの ID の初めの値にもする） */
  readonly id: string;
  readonly label: string;
  /** 何のためのひな形か（画面に出す） */
  readonly description: string;
  readonly entry: ServiceEntryInput;
  /** 気をつけること（画面に出す） */
  readonly notes: readonly string[];
}

/** `GET /services` */
export interface ListServicesResponse {
  readonly services: readonly ServiceView[];
  readonly templates: readonly ServiceTemplate[];
}

/** 同じ操作を `/api/` を前に付けた道でも受ける（ComfyUI の server.py は、どの道も両方で受ける） */
function withApiPrefix(match: readonly ServiceMatchInput[]): ServiceMatchInput[] {
  return [...match, ...match.map((m) => ({ method: m.method, path: `/api${m.path}` }))];
}

/**
 * D-273 の2：ComfyUI の API。道は ComfyUI の `server.py`（2026-12-08 に確かめた）から。
 * `/ws`（WebSocket）・ComfyUI-Manager の道（`/manager/…`）・`/userdata`・`/free`・`POST /history` は入れない。
 * D-273 の4：ComfyUI は1つの状態（履歴・キュー・入力と出力の画像）を PC で持つので、履歴・キュー・画像を読む操作は、
 * ほかの部署・`generate_image` のワークフローとプロンプトも読める。札 `reads_internal` を付ける
 */
const COMFYUI_TEMPLATE: ServiceTemplate = {
  id: "comfyui",
  label: "ComfyUI",
  description:
    "この PC の ComfyUI（127.0.0.1:8188）の API。ワークフローを送る・進み具合と結果を見る・画像を取る・画像を上げる・止める",
  entry: {
    name: "ComfyUI",
    hosts: ["127.0.0.1"],
    port: 8188,
    scheme: "http",
    network: "local",
    operations: {
      "prompt.queue": {
        access: "write",
        match: withApiPrefix([{ method: ["POST"], path: "/prompt" }]),
        tags: [],
      },
      "history.read": {
        access: "read",
        match: withApiPrefix([{ method: ["GET"], path: "/history/**" }]),
        tags: ["reads_internal"],
      },
      "view.read": {
        access: "read",
        match: withApiPrefix([
          { method: ["GET"], path: "/view" },
          { method: ["GET"], path: "/view_metadata/*" },
        ]),
        tags: ["reads_internal"],
      },
      "object-info.read": {
        access: "read",
        match: withApiPrefix([{ method: ["GET"], path: "/object_info/**" }]),
        tags: [],
      },
      "queue.read": {
        access: "read",
        match: withApiPrefix([
          { method: ["GET"], path: "/queue" },
          { method: ["GET"], path: "/prompt" },
          { method: ["GET"], path: "/system_stats" },
        ]),
        tags: ["reads_internal"],
      },
      "image.upload": {
        access: "write",
        match: withApiPrefix([
          { method: ["POST"], path: "/upload/image" },
          { method: ["POST"], path: "/upload/mask" },
        ]),
        tags: [],
      },
      "queue.cancel": {
        access: "write",
        match: withApiPrefix([
          { method: ["POST"], path: "/interrupt" },
          { method: ["POST"], path: "/queue" },
        ]),
        tags: [],
      },
    },
  },
  notes: [
    "ホストの道具の generate_image（決めたプリセットだけを送り、送る前に ComfyUI の起動の引数とカスタムノードを確かめる）と違い、社員は prompt.queue で任意のワークフローを送れ、入れたカスタムノード（この PC で動く Python）をそのまま使えます。起動の前の確かめはありません（5.12 の11、D-274）",
    "prompt.queue は mode: hold（オーナーか部長が中身を見てから送る）を勧めます。決めた絵だけを作らせたいなら generate_image を使ってください",
    "この PC の 127.0.0.1 へは srt の部署の社員だけが届きます（vm の箱の中の 127.0.0.1 は箱そのものです）",
    "ComfyUI は履歴・キュー・画像を PC で1つだけ持ちます。history.read・queue.read・view.read を許した社員は、ほかの部署や generate_image のワークフロー・プロンプト・画像も読め、queue.cancel ではほかの部署の仕事を止め・消せ、image.upload では同じ名前の入力の画像を上書きできます（D-273 の4）",
    "部署ごとに分けたいときは、ComfyUI を部署ごとに別のポート（と別の入力・出力のフォルダ）で動かし、別のサービス（例：comfyui-design）として登録してください。1つの ComfyUI を使うなら、history.read・view.read・queue.read・queue.cancel は1つの部署の上限だけに入れてください",
  ],
};

/** D-273 の3：Strata・Ollama・vLLM・LM Studio などの推論の API（Anthropic・OpenAI の形） */
const INFERENCE_TEMPLATE: ServiceTemplate = {
  id: "llm",
  label: "推論の API",
  description:
    "この PC・LAN で動かしているモデルの API（Anthropic・OpenAI の形）を、社員の道具として呼ぶ。社員の頭にするなら「モデルの接続先」に登録してください",
  entry: {
    name: "推論の API",
    hosts: ["127.0.0.1"],
    port: 8080,
    scheme: "http",
    network: "local",
    operations: {
      "models.read": {
        access: "read",
        match: [{ method: ["GET"], path: "/v1/models" }],
        tags: [],
      },
      "messages.create": {
        access: "write",
        match: [
          { method: ["POST"], path: "/v1/messages" },
          { method: ["POST"], path: "/v1/messages/count_tokens" },
        ],
        tags: [],
      },
      "chat.create": {
        access: "write",
        match: [
          { method: ["POST"], path: "/v1/chat/completions" },
          { method: ["POST"], path: "/v1/completions" },
        ],
        tags: [],
      },
      "embeddings.create": {
        access: "write",
        match: [{ method: ["POST"], path: "/v1/embeddings" }],
        tags: [],
      },
    },
  },
  notes: [
    "生成は相手のものを変えませんが、会社のデータを送るので「書く」にしています（D-273 の3）",
    "鍵を付けるなら、資格の画面でサービスの ID と同じ ID の static_token を登録します。鍵のあるサービスのホスト名は、ほかのサービスに書けません（同じ PC の ComfyUI と並べるなら、片方を localhost で書きます。D-269 の4）",
  ],
};

/** D-273：ひな形の一覧（`GET /services` が返す） */
export const SERVICE_TEMPLATES: readonly ServiceTemplate[] = Object.freeze([
  COMFYUI_TEMPLATE,
  INFERENCE_TEMPLATE,
]);
