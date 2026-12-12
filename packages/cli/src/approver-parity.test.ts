/**
 * 5.16 の受け入れ条件・D-155：9.1 の表の「承認アプリでの同じ操作」が、CLI のすべてのコマンドにあることを、
 * コマンドの一覧（registry.ts）から確かめる。
 *
 * - コマンドを足したら、9.1 の表の行と、下の APPROVER の対応（承認アプリの画面の道と API の呼び出し）を足す。
 *   書かないとこのテストが落ちる（D-63「CLI のコマンドを足すときは、承認アプリの同じ操作も一緒に作る」）
 * - 承認アプリの画面の道は `approver/src/lib/router.ts` の `name: "<道>"`、API の呼び出しは
 *   `approver/src/api/client.ts` の `<名前>:` を、ファイルの文字として確かめる（承認アプリを import しない）
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { COMMANDS } from "./registry.ts";

const root = new URL("../../../", import.meta.url);
const read = (relative: string) => readFileSync(new URL(relative, root), "utf8");

/**
 * 承認アプリに同じ操作がない（制御サーバーを起動するもの。5.16 の受け入れ条件）。keepalive は、制御サーバー・
 * ランチャー・自動起動が起こすもので、オーナーは打たない（D-399 の6）
 */
const LAUNCHERS: ReadonlySet<string> = new Set(["daemon", "start", "open", "keepalive"]);

interface Equivalent {
  /** 承認アプリの画面の道（router.ts の Route の name） */
  readonly routes: readonly string[];
  /** 承認アプリの API の呼び出し（client.ts のメソッドの名前） */
  readonly api: readonly string[];
}

/** CLI のコマンド → 承認アプリの同じ操作（9.1 の表の「承認アプリでの同じ操作」の列） */
const APPROVER: Readonly<Record<string, Equivalent>> = {
  init: { routes: ["setup"], api: ["setup", "setupCompany"] },
  check: { routes: ["settings", "home"], api: ["createConfigChange", "status"] },
  "image build": { routes: ["setup"], api: ["startImageBuild", "imageBuild"] },
  stop: { routes: ["settings"], api: ["shutdownInfo", "shutdown", "restart"] },
  reload: { routes: ["settings"], api: ["reload"] },
  status: { routes: ["home", "status"], api: ["status"] },
  login: { routes: ["setup"], api: ["openLoginTerminal", "setup"] },
  "secret set": { routes: ["secrets"], api: ["createSecretChange"] },
  "secret list": { routes: ["secrets"], api: ["listSecrets"] },
  "secret rm": { routes: ["secrets"], api: ["createSecretChange"] },
  run: { routes: ["new-task"], api: ["createTask"] },
  ceo: { routes: ["office", "ceo"], api: ["ceoMessage", "postConversationMessage"] },
  // D-256〜D-258：社員のセッションの画面・分けて話す画面・新しいチャット（D-250）
  chat: {
    routes: ["talk", "chat", "chats", "sessions", "fork", "new-chat"],
    api: [
      "listConversations",
      "postConversationMessage",
      "createConversation",
      "workSessions",
      "forkConversation",
    ],
  },
  "chat rm": { routes: ["chat", "chats"], api: ["deleteConversations"] },
  "host-tool": { routes: ["host-tools"], api: ["startHostTool", "stopHostTool"] },
  "memory show": { routes: ["memory", "memory-member"], api: ["getMemory", "getMemoryCommit"] },
  "memory reset": { routes: ["memory-member"], api: ["resetMemory"] },
  "memory restore": { routes: ["memory-member"], api: ["restoreMemory"] },
  tasks: { routes: ["status"], api: ["listTasks"] },
  cancel: { routes: ["task"], api: ["cancelTask"] },
  holds: { routes: ["pending", "hold"], api: ["listHolds", "getHold"] },
  grants: { routes: ["pending", "grant"], api: ["listGrants"] },
  devices: { routes: ["devices"], api: ["devices"] },
  "devices revoke": { routes: ["devices"], api: ["revokeDevice"] },
  // D-69：タスクの詳細の実行の記録・記録の画面の「つながりを確かめる」
  logs: { routes: ["task"], api: ["taskLog"] },
  "audit verify": { routes: ["audit"], api: ["verifyAudit"] },
  // D-70：端末の画面のスマホ・このPCの登録と中継
  pair: {
    routes: ["devices"],
    api: ["startPairing", "pairingStatus", "activatePairing", "cancelPairing"],
  },
  "relay register": { routes: ["devices"], api: ["registerRelay"] },
  "relay status": { routes: ["devices"], api: ["relay"] },
};

/** セルの中の `\|` を、区切りと分けるための置き換え（私用の文字） */
const PIPE = "\uE000";

/** 9.1 の表の行：最初の列（コマンド）と、3つ目の列（承認アプリでの同じ操作） */
function table91(): Array<{ readonly commands: string; readonly approver: string }> {
  const design = read("docs/design.md");
  const start = design.indexOf("### 9.1 ");
  const end = design.indexOf("### 9.2 ", start);
  expect(start).toBeGreaterThan(0);
  return design
    .slice(start, end)
    .split("\n")
    .filter((line) => line.startsWith("| `aicoop "))
    .map((line) => {
      // セルの中の \| は区切りではない
      const cells = line
        .replaceAll("\\|", PIPE)
        .split("|")
        .map((c) => c.trim().replaceAll(PIPE, "|"));
      return { commands: cells[1] ?? "", approver: cells[3] ?? "" };
    });
}

/** 9.1 の表で、そのコマンドの行（`aicoop <name>` のあとが空白・`・[・|・閉じの引用符） */
function rowOf(name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\`aicoop ${escaped}(?:[\\s\`\\[]|$)`);
  return table91().find((r) => pattern.test(r.commands));
}

const names = COMMANDS.map((c) => c.name);

describe("5.16 の受け入れ条件・D-155：9.1 の表と承認アプリの同じ操作", () => {
  it("どのコマンドも、9.1 の表に行がある", () => {
    const missing = names.filter((n) => rowOf(n) === undefined);
    expect(missing).toEqual([]);
  });

  it("承認アプリの列が「—」で始まるのは、制御サーバーを起動するもの（daemon・open）と、それが起こすもの（keepalive。D-399 の6）だけ", () => {
    for (const name of names) {
      const row = rowOf(name);
      if (row === undefined) continue;
      if (LAUNCHERS.has(name)) continue;
      expect(row.approver.startsWith("—"), `aicoop ${name}：${row.approver}`).toBe(false);
    }
    expect(rowOf("daemon")?.approver.startsWith("—")).toBe(true);
    expect(rowOf("open")?.approver.startsWith("—")).toBe(true);
    expect(rowOf("keepalive")?.approver.startsWith("—")).toBe(true);
    // start は「起動は —」。同じ行の stop は承認アプリにある
    expect(rowOf("start")?.approver).toMatch(/^起動は —/);
  });

  it("起動するもの以外のコマンドは、どれも承認アプリの対応を書いてある", () => {
    const unmapped = names.filter((n) => !LAUNCHERS.has(n) && APPROVER[n] === undefined);
    expect(unmapped).toEqual([]);
    // 知らないコマンドを書いていない（消したコマンドの対応は、ここからも消す）
    const known = new Set(names);
    expect(Object.keys(APPROVER).filter((n) => !known.has(n))).toEqual([]);
  });

  const router = read("packages/approver/src/lib/router.ts");
  const client = read("packages/approver/src/api/client.ts");

  it.each(Object.entries(APPROVER))("aicoop %s の同じ操作が承認アプリにある", (name, eq) => {
    for (const route of eq.routes) {
      expect(router, `aicoop ${name}：画面の道 ${route}`).toContain(`name: "${route}"`);
    }
    for (const method of eq.api) {
      expect(client, `aicoop ${name}：API の呼び出し ${method}`).toMatch(
        new RegExp(`\\n\\s+${method}: `),
      );
    }
  });
});
