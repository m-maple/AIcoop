/**
 * ハッシュのルーター（`#/pending` など）。daemon は `/app/` の静的ファイルだけを配ればよく、
 * サーバー側の道に依存しない。ID は 7.1 の形（接頭辞 + ULID）を確かめてから API に渡す。
 */
import { CONFIG_FILE_PATH_PATTERN } from "@aicoop/shared/api";
import { useEffect, useState } from "react";

export type Route =
  | { readonly name: "home" }
  | { readonly name: "setup" }
  /** D-203：`file` は開いておく設定のファイル（設定の画面で扱えるパスの形のものだけ） */
  | { readonly name: "settings"; readonly file?: string }
  | { readonly name: "pending" }
  | { readonly name: "hold"; readonly id: string }
  | { readonly name: "grant"; readonly id: string }
  /** 5.3.5・D-42：説明文が変わった上流MCPの道具（`<上流のID>.<道具名>`） */
  | { readonly name: "tool-pin"; readonly id: string }
  | { readonly name: "status" }
  | { readonly name: "task"; readonly id: string }
  /** `from`：「やり直す」の元のタスク（5.8 の7）。形が違えば null */
  | { readonly name: "new-task"; readonly from: string | null }
  | { readonly name: "usage" }
  | { readonly name: "audit" }
  | { readonly name: "devices" }
  | { readonly name: "host-tools" }
  | { readonly name: "ceo" }
  /** 5.8 の10・D-102：社長室（CEO との会話） */
  | { readonly name: "office" }
  /** 会話の一覧と、新しい会話 */
  | { readonly name: "chats" }
  /** 1つの会話（`v_...`） */
  | { readonly name: "chat"; readonly id: string }
  /** 相手（社員・部署）といちばん新しく話した会話（なければ最初の発言で作る） */
  | { readonly name: "talk"; readonly target: TalkTarget }
  | { readonly name: "secrets" }
  /** D-88：社員の記憶（一覧と、社員ごと） */
  | { readonly name: "memory" }
  | { readonly name: "memory-member"; readonly member: string }
  /** 5.15・D-117：組織の画面と、CEO の組織の提案の詳細（`o_...`） */
  /** D-203：`hire` は、その部署を選んだ「社員を雇う」フォームを開いておく（部署の ID の形のものだけ） */
  | { readonly name: "org"; readonly hire?: string }
  | { readonly name: "org-proposal"; readonly id: string }
  | {
      readonly name: "pair";
      readonly code: string | null;
      /** スマホの登録（`aicoop pair` の QR コード）なら、会社と PC の公開鍵（D-37） */
      readonly relay: RelayInvite | null;
    }
  /**
   * PC のパスキーなしのログイン（5.8 の9の2、D-61）。`aicoop open` が開く。
   * トークンは base64url の43文字だけ受け取る（形が違えば null）
   */
  | { readonly name: "local-login"; readonly token: string | null }
  | { readonly name: "not-found"; readonly hash: string };

/** 会話の相手（5.8 の10）。ID は設定の ID の形（6.3・6.5） */
export interface TalkTarget {
  readonly kind: "member" | "group";
  readonly id: string;
}

const CONFIG_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** 社員の ID（6.5 の形） */
const MEMBER_ID = /^[a-z0-9-]{1,40}$/;

/** 承認の対象 tool_pin の ID（daemon の形と同じ：上流のID . 道具名） */
const TOOL_PIN_ID = /^[a-z0-9][a-z0-9-]{0,39}\.[A-Za-z0-9_-]{1,64}$/;

/** `aicoop pair` の QR コードの URL に入っているもの（コードのほか） */
export interface RelayInvite {
  readonly companyId: string;
  /** PC の X25519 公開鍵（base64url、43文字） */
  readonly pcPublicKey: string;
}

function relayInvite(q: URLSearchParams): RelayInvite | null {
  if (q.get("relay") !== "1") return null;
  const c = q.get("c") ?? "";
  const k = q.get("k") ?? "";
  if (!/^c_[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(c) || !/^[A-Za-z0-9_-]{43}$/.test(k)) return null;
  return { companyId: c, pcPublicKey: k };
}

/** 7.1：接頭辞 + Crockford の base32 の大文字26文字（先頭は 0〜7） */
function isId(value: string | undefined, prefix: string): value is string {
  return value !== undefined && new RegExp(`^${prefix}_[0-7][0-9A-HJKMNP-TV-Z]{25}$`).test(value);
}

/**
 * ペアリングのコード（daemon の normalizePairingCode と同じ形：Crockford の base32 10文字。
 * ハイフン・小文字は許す）。表示の形 `ABCDE-FGHJK` にそろえる。形が違えば入れない（5.14 の2の3）
 */
function pairCode(value: string | null): string | null {
  if (value === null || value.length > 40) return null;
  const v = value.replace(/-/g, "").toUpperCase();
  if (!/^[0-9A-HJKMNP-TV-Z]{10}$/.test(v)) return null;
  return `${v.slice(0, 5)}-${v.slice(5)}`;
}

export function parseRoute(hash: string): Route {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const [pathPart = "", queryPart = ""] = raw.split("?", 2);
  const path = pathPart.replace(/\/+$/, "");
  const parts = path.split("/").filter((p) => p !== "");
  const notFound: Route = { name: "not-found", hash };
  const [a, b, c, ...rest] = parts;
  if (rest.length > 0) return notFound;

  switch (a) {
    case undefined:
      return { name: "home" };
    case "home":
      return b === undefined ? { name: "home" } : notFound;
    case "pending":
      if (b === undefined) return { name: "pending" };
      if (b === "hold" && isId(c, "h")) return { name: "hold", id: c };
      if (b === "grant" && isId(c, "g")) return { name: "grant", id: c };
      if (b === "tool" && c !== undefined && TOOL_PIN_ID.test(c))
        return { name: "tool-pin", id: c };
      return notFound;
    case "tasks":
      if (c !== undefined) return notFound;
      if (b === "new") {
        const from = new URLSearchParams(queryPart).get("from") ?? undefined;
        return { name: "new-task", from: isId(from, "t") ? from : null };
      }
      if (isId(b, "t")) return { name: "task", id: b };
      return notFound;
    case "office":
      return b === undefined ? { name: "office" } : notFound;
    case "chat":
      if (c !== undefined) return notFound;
      if (b === undefined) return { name: "chats" };
      return isId(b, "v") ? { name: "chat", id: b } : notFound;
    case "talk":
      if ((b === "member" || b === "group") && c !== undefined && CONFIG_ID.test(c)) {
        return { name: "talk", target: { kind: b, id: c } };
      }
      return notFound;
    case "pair":
      if (b !== undefined) return notFound;
      return {
        name: "pair",
        code: pairCode(new URLSearchParams(queryPart).get("code")),
        relay: relayInvite(new URLSearchParams(queryPart)),
      };
    case "local-login": {
      if (b !== undefined) return notFound;
      const token = new URLSearchParams(queryPart).get("token");
      return {
        name: "local-login",
        token: token !== null && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null,
      };
    }
    case "org":
      if (b === undefined) {
        const hire = new URLSearchParams(queryPart).get("hire");
        return hire !== null && CONFIG_ID.test(hire) ? { name: "org", hire } : { name: "org" };
      }
      if (b === "proposals" && isId(c, "o")) return { name: "org-proposal", id: c };
      return notFound;
    case "memory":
      if (b === undefined) return { name: "memory" };
      if (c === undefined && MEMBER_ID.test(b)) return { name: "memory-member", member: b };
      return notFound;
    case "status":
    case "usage":
    case "audit":
    case "devices":
    case "host-tools":
    case "ceo":
    case "setup":
    case "secrets":
      return b === undefined ? { name: a } : notFound;
    case "settings": {
      if (b !== undefined) return notFound;
      // D-203：開いておくファイル。設定の画面で扱えるパスの形でなければ使わない（一覧だけを開く）
      const file = new URLSearchParams(queryPart).get("file");
      return file !== null && CONFIG_FILE_PATH_PATTERN.test(file)
        ? { name: "settings", file }
        : { name: "settings" };
    }
    default:
      return notFound;
  }
}

export function hrefOf(route: Route): string {
  switch (route.name) {
    case "hold":
      return `#/pending/hold/${route.id}`;
    case "grant":
      return `#/pending/grant/${route.id}`;
    case "tool-pin":
      return `#/pending/tool/${route.id}`;
    case "task":
      return `#/tasks/${route.id}`;
    case "chats":
      return "#/chat";
    case "chat":
      return `#/chat/${route.id}`;
    case "talk":
      return `#/talk/${route.target.kind}/${route.target.id}`;
    case "new-task":
      return route.from === null ? "#/tasks/new" : `#/tasks/new?from=${route.from}`;
    case "pair":
      if (route.relay !== null) {
        const q = new URLSearchParams({
          relay: "1",
          c: route.relay.companyId,
          k: route.relay.pcPublicKey,
          ...(route.code === null ? {} : { code: route.code }),
        });
        return `#/pair?${q.toString()}`;
      }
      return route.code === null ? "#/pair" : `#/pair?code=${encodeURIComponent(route.code)}`;
    case "memory-member":
      return `#/memory/${route.member}`;
    case "org-proposal":
      return `#/org/proposals/${route.id}`;
    case "org":
      return route.hire === undefined ? "#/org" : `#/org?hire=${encodeURIComponent(route.hire)}`;
    case "settings":
      return route.file === undefined
        ? "#/settings"
        : `#/settings?file=${encodeURIComponent(route.file)}`;
    case "local-login":
      // トークンは道の書き方に戻さない（履歴・リンクに残さない）
      return "#/local-login";
    case "not-found":
      return "#/pending";
    default:
      return `#/${route.name}`;
  }
}

export function navigate(route: Route): void {
  window.location.hash = hrefOf(route);
}

/** いまの道（`hashchange` で変わる） */
export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener("hashchange", onChange);
    onChange();
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}
