import { existsSync, readFileSync, statSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import { claimHoldReplay, getHold, type Hold, transitionHold } from "../db/holds.ts";
import { listTasks } from "../db/tasks.ts";
import { setSecret } from "../secrets/store.ts";
import { FRED_FILES, LOCAL_API_FILES, P2_FILES } from "../testing/company-config.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { PUBLIC_TEST_ADDRESS } from "../testing/lookup.ts";
import { QUERY_SECRET_MASK } from "./hold-file.ts";
import {
  MAX_RESPONSE_BYTES,
  memberLocalDestinations,
  recoverReplays,
  replayHold,
} from "./replay.ts";

const OWNER = "owner:d_01JD6V8X3S0Q5W7KQ9M2T4R6YB" as const;

let t: HoldTestEnv;
beforeEach(() => {
  t = createHoldTestEnv();
});
afterEach(() => t.cleanup());

function approved(over: Parameters<HoldTestEnv["hold"]>[0] = {}): Hold {
  const hold = t.hold({ status: "pending_owner", ...over });
  return transitionHold(t.db, hold.id, {
    from: ["pending_owner"],
    to: "approved",
    by: OWNER,
    actor: OWNER,
    decide: true,
  });
}

describe("5.2.6 の2・3：再送", () => {
  it("保存したリクエストに、その場で発行した本物の資格を付けて1回だけ送り、結果を残す", async () => {
    const hold = approved();
    const after = await replayHold(t.deps, hold.id);
    expect(after).toMatchObject({ status: "replayed", responseStatus: 200 });

    const sent = t.services.sent();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      method: "POST",
      url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      body: '{"raw":"VG86IGFAZXhhbXBsZS5jb20NCg0KaGk"}',
    });
    // 実行のときのトークンではなく、いま発行したもの（資格保管庫のリフレッシュトークンから）
    expect(t.services.issued).toHaveLength(1);
    expect(sent[0]?.headers.authorization).toBe(`Bearer ${t.services.issued[0]}`);
    expect(sent[0]?.headers["content-type"]).toBe("application/json");

    const file = t.paths.holdResponseFile(hold.id);
    expect(readFileSync(file, "utf8")).toBe(t.services.sendBody);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(after?.responsePath).toBe(file);
    expect(after?.resolvedAt).toBe("2026-11-28T00:00:00.000Z");
  });

  it("資格のヘッダーは、送ったときの形（auth.template）で付け直す", async () => {
    const hold = approved({
      request: { auth: { header: "authorization", template: "OAuth GONDOLIN_SECRET_****" } },
    });
    await replayHold(t.deps, hold.id);
    expect(t.services.sent()[0]?.headers.authorization).toBe(`OAuth ${t.services.issued[0]}`);
  });

  it("2xx・3xx は replayed、それ以外は replay_failed（自動の再試行はしない）", async () => {
    t.services.sendStatus = 302;
    expect((await replayHold(t.deps, approved().id))?.status).toBe("replayed");
    t.services.sendStatus = 400;
    const failed = await replayHold(t.deps, approved().id);
    expect(failed).toMatchObject({ status: "replay_failed", responseStatus: 400 });
    expect(t.services.sent()).toHaveLength(2);
  });

  it("本文は先頭 1 MiB だけ残す", async () => {
    t.services.sendBody = "x".repeat(MAX_RESPONSE_BYTES + 100);
    const after = await replayHold(t.deps, approved().id);
    expect(readFileSync(after?.responsePath as string).byteLength).toBe(MAX_RESPONSE_BYTES);
  });

  it("結果が出たら、on_hold_resolved のタスク（保留を出したときのスレッド、hold_id）を作る", async () => {
    t.reload({
      ...P2_FILES,
      triggers: [{ id: "r", type: "on_hold_resolved", member: "sales-mailer" }],
    });
    const hold = approved();
    await replayHold(t.deps, hold.id);
    const tasks = listTasks(t.db);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      triggerKind: "on_hold_resolved",
      memberId: "sales-mailer",
      thread: "mail-thread",
      holdId: hold.id,
    });
    expect(t.kicks).toBe(1);
  });

  it("enabled: false のトリガー・ほかの社員のトリガーではタスクを作らない", async () => {
    t.reload({
      ...P2_FILES,
      triggers: [
        { id: "off", type: "on_hold_resolved", member: "sales-mailer", enabled: false },
        { id: "other", type: "on_hold_resolved", member: "dev-implementer" },
      ],
    });
    await replayHold(t.deps, approved().id);
    expect(listTasks(t.db)).toEqual([]);
  });

  describe("拒否：二重に送らない・送ってはいけないものは送らない", () => {
    it("同時に2回呼んでも、送るのは1回だけ", async () => {
      const hold = approved();
      await Promise.all([replayHold(t.deps, hold.id), replayHold(t.deps, hold.id)]);
      expect(t.services.sent()).toHaveLength(1);
      expect(getHold(t.db, hold.id)?.status).toBe("replayed");
    });

    it("承認されていない（却下・部長のレビュー中・オーナーの承認待ち・期限切れ）保留は送らない", async () => {
      for (const status of ["rejected", "pending_manager", "pending_owner", "expired"] as const) {
        const hold = t.hold({
          status: status === "rejected" || status === "expired" ? "pending_owner" : status,
        });
        if (status === "rejected" || status === "expired") {
          transitionHold(t.db, hold.id, {
            from: ["pending_owner"],
            to: status,
            by: "system",
            actor: "system",
          });
        }
        await replayHold(t.deps, hold.id);
        expect(getHold(t.db, hold.id)?.status).toBe(status);
      }
      expect(t.services.calls).toEqual([]);
    });

    it("送った（replayed・replay_failed）保留は、もう一度は送らない", async () => {
      const hold = approved();
      await replayHold(t.deps, hold.id);
      await replayHold(t.deps, hold.id);
      expect(t.services.sent()).toHaveLength(1);
    });

    it("いまの設定で、その社員がその操作を使えなくなっていたら、送らずに replay_failed", async () => {
      const hold = approved();
      t.reload({
        ...P2_FILES,
        groups: {
          ...P2_FILES.groups,
          sales: { name: "営業部", box: "vm", ceiling: [{ op: "gmail.message.read" }] },
        },
      });
      const after = await replayHold(t.deps, hold.id);
      expect(after).toMatchObject({
        status: "replay_failed",
        responseStatus: null,
        responsePath: null,
      });
      expect(t.services.calls).toEqual([]);
    });

    it("拒否側（D-259 の3）：保存したリクエストに、実際のメソッドと違うメソッドを上書きするヘッダーがあれば、送らずに replay_failed", async () => {
      const cases: Record<string, string>[] = [
        { "content-type": "application/json", "x-http-method-override": "DELETE" },
        { "content-type": "application/json", "X-Method-Override": " PATCH " },
      ];
      for (const headers of cases) {
        const after = await replayHold(t.deps, approved({ request: { headers } }).id);
        expect(after, JSON.stringify(headers)).toMatchObject({
          status: "replay_failed",
          responseStatus: null,
        });
      }
      expect(t.services.calls).toEqual([]);
      // 値が実際のメソッド（POST）と同じなら、ヘッダーがないときと同じに送る
      const same = approved({
        request: { headers: { "content-type": "application/json", "x-http-method": "post" } },
      });
      expect((await replayHold(t.deps, same.id))?.status).toBe("replayed");
    });

    it("保存した URL が保留の操作と食い違う・資格を使うサービスへ http・既定でないポートなら送らない", async () => {
      for (const url of [
        "https://gmail.googleapis.com/gmail/v1/users/me/drafts",
        "http://gmail.googleapis.com/gmail/v1/users/me/messages/send",
        "https://gmail.googleapis.com:8443/gmail/v1/users/me/messages/send",
        "https://evil.example.com/gmail/v1/users/me/messages/send",
      ]) {
        const after = await replayHold(t.deps, approved({ request: { url } }).id);
        expect(after?.status, url).toBe("replay_failed");
      }
      expect(t.services.calls).toEqual([]);
    });

    it("資格を発行できなければ送らない（replay_failed）", async () => {
      t.services.offline = true;
      const after = await replayHold(t.deps, approved().id);
      expect(after).toMatchObject({ status: "replay_failed", responseStatus: null });
      expect(t.services.sent()).toHaveLength(0);
    });

    it("通信が途中で失敗したら replay_failed（届いたか分からないので、やり直さない）", async () => {
      const real = t.services.fetch;
      let n = 0;
      const deps = {
        ...t.deps,
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          n += 1;
          if (String(input).endsWith("/messages/send")) throw new TypeError("socket hang up");
          return real(input, init);
        }) as typeof fetch,
      };
      const hold = approved();
      expect((await replayHold(deps, hold.id))?.status).toBe("replay_failed");
      await replayHold(deps, hold.id);
      expect(n).toBe(2); // 資格の発行と、送信の1回だけ
    });
  });

  describe("D-226 の8：再送の直前に宛先の名前を引き直し、確かめたアドレスにつなぐ", () => {
    const stateAudits = () =>
      listAuditLog(t.db)
        .filter((r) => r.kind === "hold.state")
        .map((r) => JSON.parse(r.data) as Record<string, unknown>);

    it("拒否側：承認のあとで宛先が内向きのアドレス（10.x・169.254.169.254・ループバック）に引けるようになったら、送らずに replay_failed、監査ログの hold.state に reason: blocked_address", async () => {
      for (const addresses of [["10.1.2.3"], ["169.254.169.254"], ["127.0.0.1"], ["fd00::1"]]) {
        const hold = approved();
        t.resolve = () => addresses;
        const after = await replayHold(t.deps, hold.id);
        expect(after, addresses.join(",")).toMatchObject({
          status: "replay_failed",
          responseStatus: null,
          responsePath: null,
        });
        expect(stateAudits().at(-1)).toMatchObject({
          from: "approved",
          to: "replay_failed",
          reason: "blocked_address",
        });
      }
      expect(t.services.sent()).toHaveLength(0);
      expect(t.lookups.every((h) => h === "gmail.googleapis.com")).toBe(true);
    });

    it("拒否側：引いたアドレスの1つでも内向きなら送らない", async () => {
      t.resolve = () => [PUBLIC_TEST_ADDRESS, "192.168.0.10"];
      expect((await replayHold(t.deps, approved().id))?.status).toBe("replay_failed");
      expect(t.services.sent()).toHaveLength(0);
    });

    it("D-267：その社員に登録した内向きの宛先（host:port ちょうど）なら、LAN のアドレスでも送る。ほかのポートの登録・メタデータでは送らない", async () => {
      t.resolve = () => ["192.168.1.40"];
      const seenFor: string[] = [];
      const allow = {
        ...t.deps,
        localDestinations: (_config: unknown, memberId: string) => {
          seenFor.push(memberId);
          return [{ host: "gmail.googleapis.com", port: 443 }];
        },
      };
      const hold = approved();
      expect((await replayHold(allow, hold.id))?.status).toBe("replayed");
      expect(seenFor).toEqual([hold.memberId]);

      const otherPort = {
        ...t.deps,
        localDestinations: () => [{ host: "gmail.googleapis.com", port: 8443 }],
      };
      expect((await replayHold(otherPort, approved().id))?.status).toBe("replay_failed");
      t.resolve = () => ["169.254.169.254"];
      expect((await replayHold(allow, approved().id))?.status).toBe("replay_failed");
      expect(t.services.sent()).toHaveLength(1);
    });

    describe("D-269 の5・D-270：ローカルの網のサービスの保留", () => {
      let local: HoldTestEnv;
      beforeEach(() => {
        local = createHoldTestEnv(LOCAL_API_FILES);
        local.resolve = () => ["127.0.0.1"];
      });
      afterEach(() => local.cleanup());

      const comfyHold = (url = "http://127.0.0.1:8188/prompt") => {
        const hold = local.hold({
          memberId: "design-image",
          groupId: "design",
          service: "comfyui",
          operation: "prompt.queue",
          summary: {
            kind: "default",
            operation: "comfyui.prompt.queue",
            member_id: "design-image",
          },
          status: "pending_owner",
          request: { url, auth: null, body: new TextEncoder().encode("{}") },
        });
        return transitionHold(local.db, hold.id, {
          from: ["pending_owner"],
          to: "approved",
          by: OWNER,
          actor: OWNER,
          decide: true,
        });
      };
      // 制御サーバーが渡すもの（daemon/start.ts）と同じ
      const withDestinations = () => ({
        ...local.deps,
        localDestinations: memberLocalDestinations(local.db, local.db.now),
      });

      it("保存した URL のポートと scheme のまま、登録した宛先へ送る", async () => {
        await replayHold(withDestinations(), comfyHold().id);
        expect(local.services.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
          "POST http://127.0.0.1:8188/prompt",
        ]);
      });

      it("拒否側：保存した URL のポート・scheme が、サービスの宛先と違えば送らない", async () => {
        for (const url of [
          "http://127.0.0.1:8189/prompt",
          "http://127.0.0.1/prompt",
          "https://127.0.0.1:8188/prompt",
        ]) {
          const after = await replayHold(withDestinations(), comfyHold(url).id);
          expect(after?.status, url).toBe("replay_failed");
        }
        expect(local.services.calls).toEqual([]);
      });

      it("拒否側：登録した宛先が渡されなければ、ループバックへは送らない", async () => {
        const after = await replayHold(local.deps, comfyHold().id);
        expect(after?.status).toBe("replay_failed");
        expect(local.services.calls).toEqual([]);
      });

      it("拒否側（D-271 の3）：登録した宛先が渡されなくても、登録した LAN の名前がインターネットのアドレスに引けたら送らない（blocked_address）", async () => {
        local.resolve = () => [PUBLIC_TEST_ADDRESS];
        const hold = local.hold({
          memberId: "design-image",
          groupId: "design",
          service: "lanllm",
          operation: "models.read",
          summary: {
            kind: "default",
            operation: "lanllm.models.read",
            member_id: "design-image",
          },
          status: "pending_owner",
          request: {
            method: "GET",
            url: "http://llm.lan:8080/v1/models",
            auth: null,
            body: new Uint8Array(),
          },
        });
        transitionHold(local.db, hold.id, {
          from: ["pending_owner"],
          to: "approved",
          by: OWNER,
          actor: OWNER,
          decide: true,
        });
        // 渡す口（HoldDeps.localDestinations）がなくても、設定に登録した宛先なので公開のアドレスへは出さない
        const after = await replayHold(local.deps, hold.id);
        expect(after?.status).toBe("replay_failed");
        expect(local.services.calls).toEqual([]);
        const audits = listAuditLog(local.db)
          .filter((r) => r.kind === "hold.state")
          .map((r) => JSON.parse(r.data) as Record<string, unknown>);
        expect(audits.at(-1)).toMatchObject({ to: "replay_failed", reason: "blocked_address" });
        // 渡したとき（LAN のアドレスに引ける）も、公開のアドレスなら同じく送らない
        const again = local.hold({
          memberId: "design-image",
          groupId: "design",
          service: "lanllm",
          operation: "models.read",
          summary: {
            kind: "default",
            operation: "lanllm.models.read",
            member_id: "design-image",
          },
          status: "pending_owner",
          request: {
            method: "GET",
            url: "http://llm.lan:8080/v1/models",
            auth: null,
            body: new Uint8Array(),
          },
        });
        transitionHold(local.db, again.id, {
          from: ["pending_owner"],
          to: "approved",
          by: OWNER,
          actor: OWNER,
          decide: true,
        });
        expect((await replayHold(withDestinations(), again.id))?.status).toBe("replay_failed");
        expect(local.services.calls).toEqual([]);
      });

      it("memberLocalDestinations：いまの設定・一時権限で、その社員の宛先を求める。使えなくなった社員・いない社員は空", () => {
        const of = memberLocalDestinations(local.db, local.db.now);
        expect(of(local.config, "design-image")).toEqual([
          { host: "127.0.0.1", port: 8188 },
          { host: "llm.lan", port: 8080 },
        ]);
        expect(of(local.config, "sales-researcher")).toEqual([]);
        expect(of(local.config, "nobody")).toEqual([]);
      });
    });

    it("拒否側：名前が引けなければ送らない（replay_failed）", async () => {
      t.resolve = () => {
        throw new Error("getaddrinfo ENOTFOUND");
      };
      expect((await replayHold(t.deps, approved().id))?.status).toBe("replay_failed");
      expect(t.services.sent()).toHaveLength(0);
    });

    it("送るときは、確かめたアドレスにつなぐ dispatcher を fetch に渡す（URL と Host は元の名前のまま）", async () => {
      const real = t.services.fetch;
      const seen: { url: string; dispatcher: unknown }[] = [];
      const deps = {
        ...t.deps,
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith("/messages/send")) {
            seen.push({ url, dispatcher: (init as { dispatcher?: unknown }).dispatcher });
          }
          return real(input, init);
        }) as typeof fetch,
      };
      expect((await replayHold(deps, approved().id))?.status).toBe("replayed");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
      expect(seen[0]?.dispatcher).toBeDefined();
      expect(t.lookups).toEqual(["gmail.googleapis.com"]);
    });
  });

  describe("5.2.4 の8・D-227 の5：再送の確かめも、本文のある GET を POST として判定する", () => {
    it("web.send の保留（本文のある GET で作ったもの）は、いまの設定で web.send を使えれば送る", async () => {
      const files = {
        ...P2_FILES,
        groups: {
          ...P2_FILES.groups,
          sales: {
            ...P2_FILES.groups?.sales,
            name: "営業部",
            box: "vm" as const,
            ceiling: [{ op: "web.send", mode: "hold" as const }],
          },
        },
        roles: {
          ...P2_FILES.roles,
          "mail-writer": {
            name: "メール作成担当",
            allow: [{ op: "web.send", params: { host: ["forms.example.com"] } }],
          },
        },
      };
      t.reload(files);
      const hold = approved({
        service: "web",
        operation: "send",
        params: {},
        request: {
          method: "GET",
          url: "https://forms.example.com/q",
          headers: { "content-type": "text/plain" },
          body: new TextEncoder().encode("abc"),
          auth: null,
        },
      });
      const after = await replayHold(t.deps, hold.id);
      // 送り先は偽のサービスにないので 404 でもよい。確かめで止まらず、送ったことを見る
      expect(after?.responseStatus).not.toBeNull();
    });
  });
});

describe("5.2.6 の2・D-366 の8：クエリに入れる資格（FRED）の保留の再送", () => {
  // 本物に見える鍵の形をソースに書かない（実行時に組み立てる）
  const KEY = "fredtest".repeat(4);
  const BASE = "https://api.stlouisfed.org/fred/series/observations";
  let f: HoldTestEnv;
  let sent: { url: string; headers: Record<string, string> }[];
  let reply: (url: string) => Response;

  beforeEach(() => {
    f = createHoldTestEnv(FRED_FILES);
    setSecret(f.paths.secrets, "fred-api-key", "static_token", { token: KEY });
    sent = [];
    reply = () => new Response('{"observations":[]}', { status: 200 });
  });
  afterEach(() => f.cleanup());

  const deps = () => ({
    ...f.deps,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      sent.push({ url: String(input), headers });
      return reply(String(input));
    }) as typeof fetch,
  });

  // D-366 の8：実行のときにドライバーが置き換えると決めたリクエスト（querySecret）は、その仮の札だけが Q
  const Q = QUERY_SECRET_MASK;
  const fredHold = (url: string, querySecret = true) => {
    const hold = f.hold({
      memberId: "intel-researcher",
      groupId: "intel",
      service: "fred",
      operation: "read",
      summary: { kind: "default", operation: "fred.read", member_id: "intel-researcher" },
      status: "pending_owner",
      request: {
        method: "GET",
        url,
        headers: {},
        body: new Uint8Array(),
        auth: null,
        ...(querySecret && { querySecret: true }),
      },
    });
    return transitionHold(f.db, hold.id, {
      from: ["pending_owner"],
      to: "approved",
      by: OWNER,
      actor: OWNER,
      decide: true,
    });
  };

  it("保存した URL の api_key の伏せ字だけを本物にし、ヘッダーには資格を付けずに1回だけ送る", async () => {
    const hold = fredHold(`${BASE}?series_id=DGS10&api_key=${Q}&file_type=json`);
    const after = await replayHold(deps(), hold.id);
    expect(after).toMatchObject({ status: "replayed", responseStatus: 200 });
    expect(sent.map((s) => s.url)).toEqual([
      `${BASE}?series_id=DGS10&api_key=${KEY}&file_type=json`,
    ]);
    expect(sent[0]?.headers.authorization).toBeUndefined();
  });

  it("実行のときと同じ：ほかの仮の札（今までの伏せ字）はほかの項目にあっても本物にせず、そのまま送る", async () => {
    const hold = fredHold(`${BASE}?series_id=GONDOLIN_SECRET_****&api_key=${Q}`);
    const after = await replayHold(deps(), hold.id);
    expect(after?.status).toBe("replayed");
    expect(sent.map((s) => s.url)).toEqual([
      `${BASE}?series_id=GONDOLIN_SECRET_****&api_key=${KEY}`,
    ]);
  });

  it.each([
    ["ほかの仮の札（今までの伏せ字）が api_key にある", `${BASE}?api_key=GONDOLIN_SECRET_****`],
    ["箱がそのまま書いた別の伏せ字の文字が api_key にある", `${BASE}?api_key=${Q}`],
  ])(
    "拒否側（実行のときと同じ）：置き換えると決まっていないリクエストは、%s ときも本物を入れずにそのまま送る",
    async (_what, url) => {
      const hold = fredHold(url, false);
      const after = await replayHold(deps(), hold.id);
      expect(after?.status).toBe("replayed");
      expect(sent.map((s) => s.url)).toEqual([url]);
      expect(JSON.stringify(sent)).not.toContain(KEY);
    },
  );

  it("残す応答の本文の本物の値は伏せ字にする（大文字・小文字を問わない）", async () => {
    reply = (url) =>
      new Response(`{"error":"bad","url":"${url}","echo":"${KEY.toUpperCase()}"}`, {
        status: 400,
      });
    const hold = fredHold(`${BASE}?series_id=DGS10&api_key=${Q}`);
    const after = await replayHold(deps(), hold.id);
    expect(after?.status).toBe("replay_failed");
    const body = readFileSync(f.paths.holdResponseFile(hold.id), "utf8");
    expect(body.toLowerCase()).not.toContain(KEY);
    expect(body).toContain("api_key=****");
    expect(f.logs.join("\n")).not.toContain(KEY);
  });

  it("D-366 の8 の拒否側：1 MiB の切れ目にまたがる本物の値も、切る前に伏せるので一部も残らない", async () => {
    const before = MAX_RESPONSE_BYTES - 10;
    reply = () => new Response(`${"x".repeat(before)}${KEY}${"y".repeat(100)}`, { status: 200 });
    const hold = fredHold(`${BASE}?api_key=${Q}`);
    const after = await replayHold(deps(), hold.id);
    expect(after?.status).toBe("replayed");
    const saved = readFileSync(f.paths.holdResponseFile(hold.id));
    expect(saved.byteLength).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    const body = saved.toString("latin1");
    expect(body.endsWith(KEY.slice(0, 10))).toBe(false);
    expect(body).toBe(`${"x".repeat(before)}****`);
  });

  it.each([
    ["api_key が2つ", `${BASE}?api_key=${Q}&api_key=${Q}`],
    ["API_KEY と api_key", `${BASE}?API_KEY=x&api_key=${Q}`],
    ["伏せ字がほかの項目にもある", `${BASE}?series_id=${Q}&api_key=${Q}`],
    ["伏せ字がほかの項目にだけある", `${BASE}?series_id=${Q}`],
    ["値に前後の文字がある", `${BASE}?api_key=x${Q}`],
    ["置き換えると決まったのに伏せ字がない", `${BASE}?api_key=GONDOLIN_SECRET_****`],
  ])("拒否側：%s なら送らずに replay_failed（本物はどこにも入らない）", async (_what, url) => {
    const hold = fredHold(url);
    const after = await replayHold(deps(), hold.id);
    expect(after?.status).toBe("replay_failed");
    expect(sent).toEqual([]);
    expect(f.logs.join("\n")).not.toContain(KEY);
  });

  it("拒否側：URL にそのまま入らない本物の値なら、送らずに replay_failed（値は出さない）", async () => {
    setSecret(f.paths.secrets, "fred-api-key", "static_token", { token: `${KEY}&x=1` });
    const hold = fredHold(`${BASE}?api_key=${Q}`);
    const after = await replayHold(deps(), hold.id);
    expect(after?.status).toBe("replay_failed");
    expect(sent).toEqual([]);
    expect(f.logs.join("\n")).not.toContain(KEY);
  });
});

describe("5.2.6 の2：daemon が途中で落ちても二度送らない（起動のときの後始末）", () => {
  it("送り始めた印のある approved は、送り直さずに replay_failed にする", async () => {
    const hold = approved();
    expect(claimHoldReplay(t.db, hold.id, t.paths.holdResponseFile(hold.id))).toBe(true);
    await recoverReplays(t.deps);
    expect(getHold(t.db, hold.id)).toMatchObject({ status: "replay_failed", responseStatus: null });
    expect(t.services.calls).toEqual([]);
    expect(existsSync(t.paths.holdResponseFile(hold.id))).toBe(false);
  });

  it("承認されたのに送り始めていない approved は、期限の内なら送る。過ぎていたら送らない", async () => {
    const inTime = approved();
    const late = approved({ expiresAt: "2026-11-28T00:00:00.500Z" });
    t.clock.advance(1000);
    await recoverReplays(t.deps);
    expect(getHold(t.db, inTime.id)?.status).toBe("replayed");
    expect(getHold(t.db, late.id)?.status).toBe("replay_failed");
    expect(t.services.sent()).toHaveLength(1);
  });
});

describe("5.2.6 の2・D-405 の4：本文の項目で照らす操作（PR の取り込み先を変える）の再送", () => {
  const FILES = {
    ...P2_FILES,
    groups: {
      ...P2_FILES.groups,
      dev: {
        ...P2_FILES.groups?.dev,
        ceiling: [
          ...((P2_FILES.groups?.dev?.ceiling as unknown[]) ?? []),
          { op: "github.pr.close", params: { repo: ["myorg/*"] }, mode: "hold" },
          { op: "github.pr.update-base", params: { repo: ["myorg/*"] }, mode: "hold" },
        ],
      },
    },
    roles: {
      ...P2_FILES.roles,
      implementer: {
        ...P2_FILES.roles?.implementer,
        allow: [
          ...((P2_FILES.roles?.implementer?.allow as unknown[]) ?? []),
          { op: "github.pr.close" },
          { op: "github.pr.update-base" },
        ],
      },
    },
  };
  const rebase = (body: string, headers: Record<string, string> = {}) =>
    approved({
      memberId: "dev-implementer",
      groupId: "dev",
      thread: "pr-thread",
      service: "github",
      operation: "pr.update-base",
      params: { repo: "myorg/app" },
      request: {
        method: "PATCH",
        url: "https://api.github.com/repos/myorg/app/pulls/7",
        headers: { "content-type": "application/json; charset=utf-8", ...headers },
        body: new TextEncoder().encode(body),
      },
    });

  beforeEach(() => {
    t.reload(FILES);
    t.services.pulls.set("myorg/app#7", {
      title: "古い調査の PR",
      changed_files: 2,
      state: "open",
      head: { sha: "a".repeat(40), ref: "research-old" },
      base: { ref: "develop" },
    });
  });

  it("保存した本文（base だけ）が、いまの設定でも同じ操作に当たれば、本物の資格を付けて1回だけ送る", async () => {
    const after = await replayHold(t.deps, rebase('{"base":"main"}').id);
    expect(after).toMatchObject({ status: "replayed", responseStatus: 200 });
    const sent = t.services.sent();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      method: "PATCH",
      url: "https://api.github.com/repos/myorg/app/pulls/7",
      body: '{"base":"main"}',
    });
    expect(sent[0]?.headers.authorization).toBe("Bearer github_pat_REALTOKEN0123");
  });

  it("拒否側：保存した本文にほかの項目がある・Content-Type が JSON でない・圧縮なら、送らずに replay_failed", async () => {
    const cases: [string, Record<string, string>][] = [
      ['{"base":"main","title":"x"}', {}],
      ['{"title":"x"}', {}],
      ['{"base":"main"}', { "content-type": "text/plain" }],
      ['{"base":"main"}', { "content-encoding": "gzip" }],
    ];
    for (const [body, headers] of cases) {
      const after = await replayHold(t.deps, rebase(body, headers).id);
      expect(after, `${body} ${JSON.stringify(headers)}`).toMatchObject({
        status: "replay_failed",
        responseStatus: null,
      });
    }
    expect(t.services.sent()).toEqual([]);
  });

  it("拒否側：保存した本文が別の操作（閉じる）に当たるなら、保留の操作と食い違うので送らない", async () => {
    const after = await replayHold(t.deps, rebase('{"state":"closed"}').id);
    expect(after).toMatchObject({ status: "replay_failed", responseStatus: null });
    expect(t.services.sent()).toEqual([]);
  });
});
