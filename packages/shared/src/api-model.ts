/**
 * モデルの接続先の画面（5.4.9、5.14 の4、D-260・D-266）の API の形。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /model-endpoints` | 登録した接続先と、それを頭にしている役職・鍵の状態（鍵の中身は出さない） |
 * | `POST /model-endpoints/changes` | 足す・変える・消すの設定の変更（`aicoop.yaml`）を作り、署名を待つ |
 * | `POST /model-endpoints/{id}/check` | 答えるかを確かめる（`GET <url>/v1/models` を1回。D-266） |
 *
 * どれも PC のブラウザのセッションだけ。
 */

/** 接続先の鍵（資格保管庫の `static_token`）の状態。中身は出さない */
export type ModelEndpointKeyState =
  /** 鍵を付けない（`secret` を書いていない） */
  | "none"
  /** 登録してある */
  | "ok"
  /** `secret` の資格が登録されていない */
  | "missing"
  /** 資格の種類が `static_token` でない */
  | "wrong_kind"
  /** 見出しに入れられない文字がある */
  | "bad_format";

/** 接続先を頭にしている役職 */
export interface ModelEndpointRoleView {
  readonly id: string;
  readonly name: string;
  /** その接続先でのモデルの名前（役職の `model`） */
  readonly model: string;
}

export interface ModelEndpointView {
  readonly id: string;
  /** 表示名（書いていなければ null） */
  readonly name: string | null;
  readonly url: string;
  readonly format: "anthropic_messages";
  /** 鍵の資格の ID（書いていなければ null） */
  readonly secret: string | null;
  readonly context_tokens: number | null;
  readonly key: ModelEndpointKeyState;
  readonly roles: readonly ModelEndpointRoleView[];
}

/** `GET /model-endpoints` */
export interface ListModelEndpointsResponse {
  readonly endpoints: readonly ModelEndpointView[];
  /** 鍵に選べる資格（`static_token` の資格の ID） */
  readonly key_secrets: readonly string[];
}

/** 接続先の項目（`aicoop.yaml` の `model_endpoints.<ID>`。`format` は `anthropic_messages` だけなので書かない） */
export interface ModelEndpointEntryInput {
  readonly name?: string;
  readonly url: string;
  /** 鍵の資格（`static_token`）の ID */
  readonly secret?: string;
  readonly context_tokens?: number;
}

/**
 * `POST /model-endpoints/changes`：足す・変えるなら `upsert`（`entry` が項目のすべて。書いていない項目は消す）、
 * 消すなら `remove`。応答は `POST /config/changes` と同じ（`CreateConfigChangeResponse`）
 */
export type ModelEndpointChangeRequest =
  | { readonly op: "upsert"; readonly id: string; readonly entry: ModelEndpointEntryInput }
  | { readonly op: "remove"; readonly id: string };

/** 接続先が答えるかの確かめの結果（D-266 の2） */
export type ModelEndpointCheckView =
  /** 答えた。`missing` は、役職の `model` のうちモデルの一覧にないもの */
  | {
      readonly state: "ok";
      readonly models: readonly string[];
      readonly missing: readonly string[];
    }
  /** 鍵が違う（401・403） */
  | { readonly state: "unauthorized"; readonly status: number }
  /** 鍵の資格がない・`static_token` でない・形が不正 */
  | { readonly state: "no_key" }
  /** 名前がループバック・LAN でないアドレス（インターネット・リンクローカルなど）に引けた */
  | { readonly state: "not_local" }
  /** ループバックの、aicoop 自身がいま待ち受けているポート（制御サーバー・道具ゲート・srt のプロキシ。D-267 の4） */
  | { readonly state: "reserved_port" }
  /** 届かない・答えない・読めない答え */
  | { readonly state: "unreachable"; readonly status?: number };

/** `POST /model-endpoints/{id}/check` */
export interface CheckModelEndpointResponse {
  readonly id: string;
  readonly check: ModelEndpointCheckView;
  readonly checked_at: string;
}
