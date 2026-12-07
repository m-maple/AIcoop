/**
 * ローカルAPI の型：手元の MCP サーバーとプラグイン（拡張。5.3.10、9.2、D-215〜D-220）。
 * 承認アプリ（ブラウザ）も読むので、Node.js に依存しない。
 */

/** 拡張の種類 */
export type ExtensionKind = "mcp" | "plugin";

/**
 * 拡張の状態（5.3.10）
 * - `remote`：リモートの上流 MCP（`url`）。入れる・承認はない
 * - `ready`：承認した中身が入っていて、使える
 * - `unapproved`：入れたが、まだ承認していない（`sha256` がない、か入れたものと違う）
 * - `not_installed`：入れていない（承認したハッシュのフォルダがない）
 * - `changed`：承認したハッシュのフォルダの中身が変わった（使わない）
 */
export type ExtensionState = "remote" | "ready" | "unapproved" | "not_installed" | "changed";

/** プラグインの中で動かさない部品（D-219 の2） */
export type DisabledPluginPart = "hooks" | "mcp_servers" | "lsp_servers" | "monitors";

/** プラグインの部品（D-219 の5） */
export interface PluginComponentsView {
  /** `.claude-plugin/plugin.json` の name（なければ null） */
  readonly name: string | null;
  readonly description: string | null;
  readonly version: string | null;
  readonly commands: number;
  readonly agents: number;
  readonly skills: number;
  readonly output_styles: number;
  /** `bin/` のコマンド（箱の中で AI が使う） */
  readonly bin: number;
  /** 含んでいるが、動かさない部品 */
  readonly disabled: readonly DisabledPluginPart[];
}

/** 入れたもの（1つ） */
export interface InstalledExtensionView {
  readonly sha256: string;
  readonly installed_at: string;
  readonly files: number;
  readonly bytes: number;
  /** 手元の MCP サーバー：パッケージの bin の名前 */
  readonly bins?: readonly string[];
  /** プラグイン：部品 */
  readonly components?: PluginComponentsView;
}

/** 手元の MCP サーバーの環境変数（値は設定の文字列。資格は `secret_of` のサービス名だけ） */
export interface McpEnvView {
  readonly name: string;
  /** 文字列の値（`secret_of` なら null） */
  readonly value: string | null;
  /** 資格の仮の札を渡すサービス（文字列なら null） */
  readonly secret_of: string | null;
}

export interface McpServerExtensionView {
  readonly id: string;
  readonly transport: "http" | "stdio";
  /** リモート（`http`） */
  readonly url?: string;
  /** リモートの資格の ID（中身は出さない） */
  readonly secret?: string | null;
  /** 手元（`stdio`） */
  readonly npm?: string;
  readonly bin?: string | null;
  readonly args?: readonly string[];
  readonly env?: readonly McpEnvView[];
  readonly services?: readonly string[];
  /** 承認した中身（なければ null） */
  readonly sha256: string | null;
  readonly state: ExtensionState;
  /** 入れたもの（新しい順） */
  readonly installed: readonly InstalledExtensionView[];
  /** 役職の `tools` でこのサーバーを書いている役職 */
  readonly used_by: readonly string[];
}

export interface PluginExtensionView {
  readonly id: string;
  readonly git: string;
  readonly commit: string;
  /** marketplace.json の中の名前（書いていなければ ID） */
  readonly plugin: string;
  readonly sha256: string | null;
  readonly state: Exclude<ExtensionState, "remote">;
  readonly installed: readonly InstalledExtensionView[];
  /** 役職の `plugins` でこのプラグインを書いている役職 */
  readonly used_by: readonly string[];
}

/** `GET /extensions` */
export interface ExtensionsResponse {
  readonly mcp: readonly McpServerExtensionView[];
  readonly plugins: readonly PluginExtensionView[];
  /** 登録のフォームで選べるサービス（`has_secret`：資格を使うか） */
  readonly services: readonly { readonly id: string; readonly has_secret: boolean }[];
  /** いま入れているもの（同時に1つ） */
  readonly installing: { readonly kind: ExtensionKind; readonly id: string } | null;
}

/** `POST /extensions/install` */
export interface InstallExtensionRequest {
  readonly kind: ExtensionKind;
  readonly id: string;
}

export interface InstallExtensionResponse {
  readonly kind: ExtensionKind;
  readonly id: string;
  readonly installed: InstalledExtensionView;
  /** 入れたものが、設定の `sha256`（承認した中身）と同じか */
  readonly approved: boolean;
}

/** 手元の MCP サーバーの環境変数の値（D-217） */
export type McpEnvInput = string | { readonly secret_of: string };

/** 登録する MCP サーバーの項目（mcp_servers.yaml。6.8） */
export type McpServerEntryInput =
  | { readonly url: string; readonly secret?: string | null }
  | {
      readonly npm: string;
      readonly bin?: string;
      readonly args?: readonly string[];
      readonly env?: Readonly<Record<string, McpEnvInput>>;
      readonly services?: readonly string[];
    };

/** 登録するプラグインの項目（plugins.yaml。6.11） */
export interface PluginEntryInput {
  readonly git: string;
  readonly commit: string;
  readonly plugin?: string;
}

/**
 * `POST /extensions/changes`：設定の変更を作る（署名を待つ。応答は `POST /config/changes` と同じ）。
 * - `register`：項目を足す・書き換える（取ってくる元が変わったら `sha256` を外す）
 * - `approve`：入れたもののハッシュを `sha256` に書く（D-215 の4）
 * - `remove`：項目を消す（役職が使っていれば作れない）
 */
export type ExtensionChangeRequest =
  | {
      readonly op: "register";
      readonly kind: "mcp";
      readonly id: string;
      readonly entry: McpServerEntryInput;
    }
  | {
      readonly op: "register";
      readonly kind: "plugin";
      readonly id: string;
      readonly entry: PluginEntryInput;
    }
  | {
      readonly op: "approve";
      readonly kind: ExtensionKind;
      readonly id: string;
      readonly sha256: string;
    }
  | { readonly op: "remove"; readonly kind: ExtensionKind; readonly id: string };
