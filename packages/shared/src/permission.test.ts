import { describe, expect, it } from "vitest";
import type { RequestTarget } from "./operation.ts";
import {
  effectivePermissions,
  evaluateRequest,
  type GrantInput,
  hostScopeText,
  type PermissionItemInput,
} from "./permission.ts";
import { createServiceCatalog } from "./service.ts";
import { loadBuiltinServices } from "./testing/builtin-services.ts";

const catalog = createServiceCatalog(loadBuiltinServices());
const NOW = new Date("2026-11-28T00:00:00.000Z");

const push = (repo: string): RequestTarget => ({
  method: "POST",
  host: "github.com",
  path: `/${repo}.git/git-receive-pack`,
});
const merge = (repo: string): RequestTarget => ({
  method: "PUT",
  host: "api.github.com",
  path: `/repos/${repo}/pulls/1/merge`,
});
const send: RequestTarget = {
  method: "POST",
  host: "gmail.googleapis.com",
  path: "/gmail/v1/users/me/messages/send",
};

/** 役職の allow・部署の ceiling・一時権限から、判定までを一度に行う */
function judge(
  request: RequestTarget,
  opts: { allow: PermissionItemInput[]; ceiling: PermissionItemInput[]; grants?: GrantInput[] },
) {
  return evaluateRequest(catalog, effectivePermissions({ ...opts, now: NOW }), request);
}

function grant(over: Partial<GrantInput> & Pick<GrantInput, "op">): GrantInput {
  return {
    id: "g_01",
    mode: "allow",
    status: "active",
    startsAt: "2026-11-27T12:00:00.000Z",
    expiresAt: "2026-11-28T12:00:00.000Z",
    ...over,
  };
}

// 有効な許可 E(m)（5.2.4 の2）
describe("effectivePermissions", () => {
  it("役職の allow と部署の ceiling の両方にある操作だけが入る", () => {
    const e = effectivePermissions({
      allow: [{ op: "github.repo.read" }, { op: "web.read" }],
      ceiling: [{ op: "github.repo.read" }],
      now: NOW,
    });
    expect(e.map((p) => p.op)).toEqual(["github.repo.read"]);
  });

  it("パラメーターは両方の制限を持つ（共通部分）", () => {
    const [p] = effectivePermissions({
      allow: [{ op: "github.git.push", params: { repo: ["myorg/app"] } }],
      ceiling: [{ op: "github.git.push", params: { repo: ["myorg/*"] } }],
      now: NOW,
    });
    expect(p?.params).toEqual({ repo: [["myorg/app"], ["myorg/*"]] });
  });

  it.each([
    ["allow", "hold", "hold"],
    ["hold", "allow", "hold"],
    ["allow", "allow", "allow"],
  ] as const)("mode は厳しい方（役職 %s × 上限 %s → %s）", (role, ceil, expected) => {
    const [p] = effectivePermissions({
      allow: [{ op: "gmail.message.send", mode: role }],
      ceiling: [{ op: "gmail.message.send", mode: ceil }],
      now: NOW,
    });
    expect(p?.mode).toBe(expected);
  });

  it("mode を書かなければ allow", () => {
    const [p] = effectivePermissions({
      allow: [{ op: "web.read" }],
      ceiling: [{ op: "web.read" }],
      now: NOW,
    });
    expect(p?.mode).toBe("allow");
  });

  it("上限に同じ操作が2つあれば、それぞれと合わせた項目が入る", () => {
    const e = effectivePermissions({
      allow: [{ op: "github.repo.read" }],
      ceiling: [
        { op: "github.repo.read", params: { repo: ["myorg/*"] } },
        { op: "github.repo.read", params: { repo: ["partner/shared"] } },
      ],
      now: NOW,
    });
    expect(e).toHaveLength(2);
  });

  describe("一時権限", () => {
    it("承認済みで期限内なら、上限と合わせて入る", () => {
      const e = effectivePermissions({
        allow: [],
        ceiling: [{ op: "github.git.push", params: { repo: ["myorg/*"] } }],
        grants: [grant({ op: "github.git.push", params: { repo: ["myorg/new"] } })],
        now: NOW,
      });
      expect(e).toHaveLength(1);
      expect(e[0]?.source).toEqual({ kind: "grant", grantId: "g_01" });
      expect(e[0]?.params).toEqual({ repo: [["myorg/new"], ["myorg/*"]] });
    });

    it.each([
      ["期限が過ぎた", grant({ op: "web.read", expiresAt: "2026-11-27T23:59:59.999Z" })],
      ["期限ちょうど", grant({ op: "web.read", expiresAt: NOW.toISOString() })],
      ["まだ始まっていない", grant({ op: "web.read", startsAt: "2026-11-28T00:00:00.001Z" })],
      ["承認待ち", grant({ op: "web.read", status: "pending_owner" })],
      ["却下された", grant({ op: "web.read", status: "rejected" })],
      ["期限切れの状態", grant({ op: "web.read", status: "expired" })],
      ["期限が読めない", grant({ op: "web.read", expiresAt: "not-a-date" })],
      ["期限がない", grant({ op: "web.read", expiresAt: null })],
    ])("%s一時権限は入らない", (_label, g) => {
      const e = effectivePermissions({
        allow: [],
        ceiling: [{ op: "web.read" }],
        grants: [g],
        now: NOW,
      });
      expect(e).toEqual([]);
    });
  });
});

// ルールの判定（5.2.4 の3・4）
describe("evaluateRequest", () => {
  it("一致する操作がなければ deny（no_operation）", () => {
    const d = judge(
      { method: "DELETE", host: "api.github.com", path: "/repos/myorg/app" },
      { allow: [{ op: "github.repo.read" }], ceiling: [{ op: "github.repo.read" }] },
    );
    expect(d).toEqual({ decision: "deny", reason: "no_operation", operation: null });
  });

  it("許可した操作とパラメーターに一致すれば allow で、操作とパラメーターを返す", () => {
    const d = judge(push("myorg/app"), {
      allow: [{ op: "github.git.push", params: { repo: ["myorg/app"] } }],
      ceiling: [{ op: "github.git.push", params: { repo: ["myorg/*"] } }],
    });
    expect(d.decision).toBe("allow");
    if (d.decision === "allow") {
      expect(d.operation.id).toBe("github.git.push");
      expect(d.params).toEqual({ repo: "myorg/app" });
    }
  });

  describe("5.2.4 の受け入れ条件", () => {
    it("役職で許可していても部署の上限にない操作は deny になる", () => {
      const d = judge(push("myorg/app"), {
        allow: [{ op: "github.git.push" }],
        ceiling: [{ op: "github.repo.read" }],
      });
      expect(d).toMatchObject({ decision: "deny", reason: "not_allowed" });
    });

    it("一時権限で足した操作でも、部署の上限にないものは deny になる", () => {
      const d = judge(push("myorg/app"), {
        allow: [],
        ceiling: [{ op: "github.repo.read" }],
        grants: [grant({ op: "github.git.push" })],
      });
      expect(d).toMatchObject({ decision: "deny", reason: "not_allowed" });
    });

    it("役職が allow、部署の上限が hold の操作は hold になる", () => {
      const d = judge(send, {
        allow: [{ op: "gmail.message.send" }],
        ceiling: [{ op: "gmail.message.send", mode: "hold" }],
      });
      expect(d.decision).toBe("hold");
      if (d.decision === "hold") expect(d.operation.id).toBe("gmail.message.send");
    });
  });

  it("P1 完了条件2：許可していないリポジトリへの push は deny になる", () => {
    const d = judge(push("myorg/other"), {
      allow: [{ op: "github.git.push", params: { repo: ["myorg/app"] } }],
      ceiling: [{ op: "github.git.push", params: { repo: ["myorg/*"] } }],
    });
    expect(d).toMatchObject({
      decision: "deny",
      reason: "not_allowed",
      operation: { id: "github.git.push" },
    });
  });

  it("役職のパラメーターが上限より広くても、上限の外は deny（共通部分だけが効く）", () => {
    const d = judge(push("other/app"), {
      allow: [{ op: "github.git.push", params: { repo: ["*"] } }],
      ceiling: [{ op: "github.git.push", params: { repo: ["myorg/*"] } }],
    });
    expect(d).toMatchObject({ decision: "deny", reason: "not_allowed" });
  });

  it("複数の操作に一致したとき、allow が1つでもあれば allow（info/refs は read でも push でもある）", () => {
    const d = judge(
      { method: "GET", host: "github.com", path: "/myorg/app.git/info/refs" },
      { allow: [{ op: "github.repo.read" }], ceiling: [{ op: "github.repo.read" }] },
    );
    expect(d).toMatchObject({ decision: "allow", operation: { id: "github.repo.read" } });
  });

  it("allow がなく hold が1つでもあれば hold", () => {
    const d = judge(merge("myorg/app"), {
      allow: [{ op: "github.pr.merge" }],
      ceiling: [{ op: "github.pr.merge", mode: "hold" }],
    });
    expect(d.decision).toBe("hold");
  });

  it("項目がパラメーターを制限しているのに、リクエストにそのパラメーターがなければ一致しない", () => {
    const d = judge(send, {
      allow: [{ op: "gmail.message.send", params: { repo: ["myorg/*"] } }],
      ceiling: [{ op: "gmail.message.send" }],
    });
    expect(d).toMatchObject({ decision: "deny", reason: "not_allowed" });
  });

  it("S-4：一時権限が有効なあいだは push が通り、期限が過ぎると deny に戻る", () => {
    const ceiling: PermissionItemInput[] = [
      { op: "github.git.push", params: { repo: ["myorg/*"] } },
    ];
    const g = grant({ op: "github.git.push", params: { repo: ["myorg/new"] } });

    const during = evaluateRequest(
      catalog,
      effectivePermissions({ allow: [], ceiling, grants: [g], now: NOW }),
      push("myorg/new"),
    );
    expect(during.decision).toBe("allow");

    const after = evaluateRequest(
      catalog,
      effectivePermissions({
        allow: [],
        ceiling,
        grants: [g],
        now: new Date("2026-11-28T12:00:00.000Z"),
      }),
      push("myorg/new"),
    );
    expect(after).toMatchObject({ decision: "deny", reason: "not_allowed" });
  });

  it("web.read だけの社員が api.github.com を GET しても通らない（GitHub の制限を回り道させない）", () => {
    const d = judge(
      { method: "GET", host: "api.github.com", path: "/repos/myorg/secret/contents/a" },
      { allow: [{ op: "web.read" }], ceiling: [{ op: "web.read" }] },
    );
    expect(d).toMatchObject({ decision: "deny" });
  });

  it("解釈が分かれるパスは、許可があっても deny（no_operation）", () => {
    const d = judge(
      {
        method: "GET",
        host: "api.github.com",
        path: "/repos/myorg/app/../../other/secret/contents/x",
      },
      {
        allow: [{ op: "github.repo.read", params: { repo: ["myorg/app"] } }],
        ceiling: [{ op: "github.repo.read" }],
      },
    );
    expect(d).toEqual({ decision: "deny", reason: "no_operation", operation: null });
  });

  it("11.2：1回のルール判定は5ミリ秒以内", () => {
    const effective = effectivePermissions({
      allow: [
        { op: "github.repo.read" },
        { op: "github.git.push", params: { repo: ["myorg/app"] } },
        { op: "github.pr.create" },
        { op: "web.read" },
      ],
      ceiling: [
        { op: "github.repo.read", params: { repo: ["myorg/*"] } },
        { op: "github.git.push", params: { repo: ["myorg/*"] } },
        { op: "github.pr.create", params: { repo: ["myorg/*"] } },
        { op: "web.read" },
      ],
      now: NOW,
    });
    const n = 1000;
    const start = performance.now();
    for (let i = 0; i < n; i++) evaluateRequest(catalog, effective, push("myorg/app"));
    const perCall = (performance.now() - start) / n;
    expect(perCall).toBeLessThan(5);
  });
});

// 5.2.4 の6・D-82：gh のトークンで動くサービスは、owner つきの repo の制限がある許可だけを使う
describe("evaluateRequest（gh のトークンで動くサービス。5.2.4 の6）", () => {
  const GH = { repoBoundServices: new Set(["github"]) };
  const judgeGh = (
    request: RequestTarget,
    opts: { allow: PermissionItemInput[]; ceiling: PermissionItemInput[] },
  ) => evaluateRequest(catalog, effectivePermissions({ ...opts, now: NOW }), request, GH);
  const read = (path: string, host = "api.github.com"): RequestTarget => ({
    method: "GET",
    host,
    path,
  });

  it("5.2.4 の6：owner つきの repo（owner/name・owner/*）で制限した許可は、そのリポジトリにだけ通る", () => {
    const opts = {
      allow: [{ op: "github.repo.read" }, { op: "github.git.push" }],
      ceiling: [
        { op: "github.repo.read", params: { repo: ["myorg/*"] } },
        { op: "github.git.push", params: { repo: ["myorg/app"] } },
      ],
    };
    expect(judgeGh(read("/repos/myorg/app/issues"), opts).decision).toBe("allow");
    expect(judgeGh(push("myorg/app"), opts).decision).toBe("allow");
    // 拒否側：ほかのリポジトリ・ほかの owner
    expect(judgeGh(push("myorg/other"), opts)).toMatchObject({
      decision: "deny",
      reason: "not_allowed",
    });
    expect(judgeGh(read("/repos/evil/app/issues"), opts)).toMatchObject({
      decision: "deny",
      reason: "not_allowed",
    });
  });

  it("5.2.4 の6：repo を制限していない許可は使わない（repo_not_limited）。gh でないときは今までどおり通る", () => {
    const opts = { allow: [{ op: "github.repo.read" }], ceiling: [{ op: "github.repo.read" }] };
    expect(judgeGh(read("/repos/myorg/app"), opts)).toMatchObject({
      decision: "deny",
      reason: "repo_not_limited",
    });
    const plain = evaluateRequest(
      catalog,
      effectivePermissions({ ...opts, now: NOW }),
      read("/repos/myorg/app"),
    );
    expect(plain.decision).toBe("allow");
  });

  it.each([["*"], ["*/*"], ["*/app"], ["my*/app"], ["*org/*"], ["myorg*"]])(
    "5.2.4 の6：owner に * がある repo（%s）の許可は使わない（repo_not_limited）",
    (glob) => {
      const opts = {
        allow: [{ op: "github.pr.create" }],
        ceiling: [{ op: "github.pr.create", params: { repo: [glob] } }],
      };
      expect(
        judgeGh({ method: "POST", host: "api.github.com", path: "/repos/myorg/app/pulls" }, opts),
      ).toMatchObject({ decision: "deny", reason: "repo_not_limited" });
    },
  );

  it("5.2.4 の6：役職と上限の片方でも owner つきなら使う（共通部分なので、その owner の外には出ない）", () => {
    const opts = {
      allow: [{ op: "github.repo.read", params: { repo: ["*"] } }],
      ceiling: [{ op: "github.repo.read", params: { repo: ["myorg/*"] } }],
    };
    expect(judgeGh(read("/repos/myorg/app"), opts).decision).toBe("allow");
    expect(judgeGh(read("/repos/evil/app"), opts).decision).toBe("deny");
  });

  it("5.2.4 の6：制限のない許可と owner つきの許可が両方あれば、owner つきの方で判定する（hold なら hold）", () => {
    const e = effectivePermissions({
      allow: [{ op: "github.pr.merge" }],
      ceiling: [{ op: "github.pr.merge" }],
      grants: [grant({ op: "github.pr.merge", params: { repo: ["myorg/app"] }, mode: "hold" })],
      now: NOW,
    });
    expect(evaluateRequest(catalog, e, merge("myorg/app"), GH).decision).toBe("hold");
    expect(evaluateRequest(catalog, e, merge("myorg/other"), GH)).toMatchObject({
      decision: "deny",
      reason: "repo_not_limited",
    });
  });

  it("5.2.4 の6：gh でないサービス（gmail）は、この決まりの外", () => {
    const opts = { allow: [{ op: "gmail.message.send" }], ceiling: [{ op: "gmail.message.send" }] };
    expect(judgeGh(send, opts).decision).toBe("allow");
  });

  it.each([
    ["/user"],
    ["/user/repos"],
    ["/orgs/myorg/repos"],
    ["/search/code"],
    ["/gists"],
    ["/repos/myorg"],
  ])("5.2.4 の6：リポジトリが分からない API（GET %s）は、どの許可でも no_operation", (path) => {
    const opts = {
      allow: [{ op: "github.repo.read" }],
      ceiling: [{ op: "github.repo.read", params: { repo: ["myorg/*"] } }],
    };
    expect(judgeGh(read(path), opts)).toMatchObject({ decision: "deny", reason: "no_operation" });
  });

  it("5.2.4 の6：GraphQL（POST /graphql）・uploads.github.com は github の操作にならない", () => {
    const opts = {
      allow: [{ op: "github.repo.read" }, { op: "github.pr.create" }],
      ceiling: [
        { op: "github.repo.read", params: { repo: ["myorg/*"] } },
        { op: "github.pr.create", params: { repo: ["myorg/*"] } },
      ],
    };
    expect(
      judgeGh({ method: "POST", host: "api.github.com", path: "/graphql" }, opts),
    ).toMatchObject({ decision: "deny", reason: "no_operation" });
    const up = judgeGh(
      { method: "POST", host: "uploads.github.com", path: "/repos/myorg/app/releases/1/assets" },
      opts,
    );
    expect(up.decision).toBe("deny");
  });

  it("5.2.4 の6：解釈が分かれるパス（%2f・..）で、ほかのリポジトリへ回り込めない", () => {
    const opts = {
      allow: [{ op: "github.repo.read" }],
      ceiling: [{ op: "github.repo.read", params: { repo: ["myorg/*"] } }],
    };
    for (const path of [
      "/repos/myorg/app/../../evil/app",
      "/repos/myorg%2fapp/../evil/x",
      "/repos/myorg/..%2f..%2fevil%2fapp/issues",
      "/repos/myorg/app%2f..%2f..%2fevil/issues",
    ]) {
      expect(judgeGh(read(path), opts).decision, path).toBe("deny");
    }
  });
});

// 5.2.3 の3・7、5.2.4 の7、D-227：Web へ送る操作 web.send と、宛先のホストのパラメーター
describe("evaluateRequest（web.send とホストの制限。5.2.4 の7、D-227）", () => {
  const post = (host: string, path = "/submit"): RequestTarget => ({ method: "POST", host, path });
  const get = (host: string, method = "GET"): RequestTarget => ({ method, host, path: "/" });

  it("D-227：web.send を書いていない社員のフォームの送信（POST）は deny（not_allowed）", () => {
    const opts = { allow: [{ op: "web.read" }], ceiling: [{ op: "web.read" }, { op: "web.send" }] };
    expect(judge(post("forms.example.com"), opts)).toMatchObject({
      decision: "deny",
      reason: "not_allowed",
      operation: { id: "web.send" },
    });
  });

  it("D-227：PUT・PATCH・DELETE も web.send で、ホストを書いた宛先だけに通る", () => {
    const opts = {
      allow: [{ op: "web.send", mode: "hold" as const, params: { host: ["forms.example.com"] } }],
      ceiling: [{ op: "web.send" }],
    };
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(judge({ method, host: "forms.example.com", path: "/a/b" }, opts)).toMatchObject({
        decision: "hold",
        operation: { id: "web.send" },
      });
      // 拒否側：書いていないホスト
      expect(judge({ method, host: "evil.example.net", path: "/a/b" }, opts)).toMatchObject({
        decision: "deny",
        reason: "not_allowed",
      });
    }
  });

  it("D-227：*.example.com はその下のホストに当たり、似た名前（example.com.evil.net）には当たらない", () => {
    const opts = {
      allow: [{ op: "web.send", params: { host: ["*.example.com"] } }],
      ceiling: [{ op: "web.send" }],
    };
    expect(judge(post("a.example.com"), opts).decision).toBe("allow");
    expect(judge(post("A.Example.COM."), opts).decision).toBe("allow");
    expect(judge(post("example.com.evil.net"), opts)).toMatchObject({
      decision: "deny",
      reason: "not_allowed",
    });
    expect(judge(post("evilexample.com"), opts)).toMatchObject({ decision: "deny" });
  });

  it("D-227：ホストを名前で絞っていない web.send の許可は使わない（host_not_limited）", () => {
    for (const host of [undefined, ["*"], ["*.com"], ["forms.*.com"], ["a.example.com", "*"]]) {
      const opts = {
        allow: [{ op: "web.send", ...(host === undefined ? {} : { params: { host } }) }],
        ceiling: [{ op: "web.send" }],
      };
      expect(judge(post("forms.example.com"), opts), JSON.stringify(host)).toMatchObject({
        decision: "deny",
        reason: "host_not_limited",
        operation: { id: "web.send" },
      });
    }
  });

  it("D-227：役職か上限か一時権限のどれかがホストを名前で絞っていれば使う（共通部分なので、その外には出ない）", () => {
    const opts = {
      allow: [{ op: "web.send" }],
      ceiling: [{ op: "web.send", params: { host: ["forms.example.com"] } }],
    };
    expect(judge(post("forms.example.com"), opts).decision).toBe("allow");
    expect(judge(post("other.example.com"), opts)).toMatchObject({
      decision: "deny",
      reason: "not_allowed",
    });
    const grants = [grant({ op: "web.send", params: { host: ["api.example.org"] } })];
    const viaGrant = { allow: [], ceiling: [{ op: "web.send" }], grants };
    expect(judge(post("api.example.org"), viaGrant).decision).toBe("allow");
    expect(judge(post("forms.example.com"), viaGrant).decision).toBe("deny");
  });

  it("D-227：web.send でも、ほかのサービスの宛先（github.com・api.github.com）には送れない", () => {
    const opts = {
      allow: [{ op: "web.send", params: { host: ["*.github.com", "github.com"] } }],
      ceiling: [{ op: "web.send" }],
    };
    expect(judge(post("github.com", "/session"), opts)).toMatchObject({
      decision: "deny",
      reason: "no_operation",
    });
    expect(judge(post("api.github.com", "/graphql"), opts)).toMatchObject({
      decision: "deny",
      reason: "no_operation",
    });
  });

  it("D-227：web.read は GET・HEAD・OPTIONS だけで、POST は通さない", () => {
    const opts = { allow: [{ op: "web.read" }], ceiling: [{ op: "web.read" }] };
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(judge(get("news.example.com", method), opts).decision, method).toBe("allow");
    }
    expect(judge(post("news.example.com"), opts)).toMatchObject({
      decision: "deny",
      reason: "not_allowed",
    });
  });

  it("5.2.3 の3：params.host はどの操作にも書け、web.read の宛先も絞れる", () => {
    const opts = {
      allow: [{ op: "web.read", params: { host: ["docs.example.com"] } }],
      ceiling: [{ op: "web.read" }],
    };
    expect(judge(get("docs.example.com"), opts).decision).toBe("allow");
    expect(judge(get("other.example.com"), opts)).toMatchObject({
      decision: "deny",
      reason: "not_allowed",
    });
  });

  it("5.2.3 の3：host はパスのパラメーターと別で、判定の結果の params には入らない", () => {
    const opts = {
      allow: [{ op: "github.git.push", params: { repo: ["myorg/app"], host: ["github.com"] } }],
      ceiling: [{ op: "github.git.push" }],
    };
    const result = judge(push("myorg/app"), opts);
    expect(result).toMatchObject({ decision: "allow", params: { repo: "myorg/app" } });
    expect(result.decision !== "deny" && Object.keys(result.params)).toEqual(["repo"]);
    // 拒否側：host の制限に当たらない宛先
    const other = {
      allow: [{ op: "github.repo.read", params: { host: ["api.github.com"] } }],
      ceiling: [{ op: "github.repo.read" }],
    };
    expect(
      judge({ method: "GET", host: "github.com", path: "/myorg/app.git/info/refs" }, other),
    ).toMatchObject({ decision: "deny", reason: "not_allowed" });
  });
});

// 5.15 の3・6.10 の W-002（D-312・D-319）：絞った宛先を文にする
describe("hostScopeText（D-319：宛先の文には届く宛先だけを出す）", () => {
  const text = (...lists: string[][]) => hostScopeText({ params: { host: lists } });

  it("D-312：一覧が1つなら、その名前を「・」でつなぐ", () => {
    expect(text(["www.boj.or.jp", "api.gdeltproject.org"])).toBe(
      "www.boj.or.jp・api.gdeltproject.org",
    );
  });

  it("D-319 の1：具体的な名前だけの一覧があれば、ほかのどの一覧にも一致する名前だけを出す", () => {
    expect(text(["www.boj.or.jp", "api.gdeltproject.org"], ["*.boj.or.jp"])).toBe("www.boj.or.jp");
    // 順番が逆（上限が先）でも同じ
    expect(text(["*.boj.or.jp"], ["www.boj.or.jp", "api.gdeltproject.org"])).toBe("www.boj.or.jp");
    // 一覧が3つ（役職・上限・一時権限）でも、すべてに一致するものだけ
    expect(
      text(
        ["www.boj.or.jp", "stat.boj.or.jp"],
        ["*.boj.or.jp"],
        ["www.boj.or.jp", "api.gdeltproject.org"],
      ),
    ).toBe("www.boj.or.jp");
  });

  it("拒否側（D-319 の1）：どの一覧にも一致する名前が1つもなければ、届かないと書く", () => {
    expect(text(["api.gdeltproject.org"], ["*.boj.or.jp"])).toBe("なし（どのホストにも届かない）");
  });

  it("D-319 の1：*. どうしは、片方がもう片方の下ならせまい方だけを残し、届かない名前は出さない（「かつ」でつながない）", () => {
    // www.e-stat.go.jp は *.or.jp に一致しないので届かない。*.or.jp は *.boj.or.jp より広いので落ちる
    expect(text(["*.boj.or.jp", "www.e-stat.go.jp"], ["*.or.jp"])).toBe("*.boj.or.jp");
    // 同じ *. はそのまま。* だけの一覧（今ある設定の W-006）は、どれも含む
    expect(text(["*.boj.or.jp"], ["*.boj.or.jp"])).toBe("*.boj.or.jp");
    expect(text(["*.boj.or.jp", "www.e-stat.go.jp"], ["*"])).toBe("*.boj.or.jp・www.e-stat.go.jp");
    // 上限の *.example.com の下に、役職の *.a.example.com と *.b.example.com
    expect(text(["*.example.com"], ["*.a.example.com", "*.b.example.com"])).toBe(
      "*.a.example.com・*.b.example.com",
    );
    // *.example.com は example.com 自身を含まない
    expect(text(["example.com", "www.example.com"], ["*.example.com"])).toBe("www.example.com");
  });

  it("拒否側（D-319 の1）：*. どうしで、どちらもほかの下でなければ、届かないと書く", () => {
    expect(text(["*.a.example"], ["*.b.example"])).toBe("なし（どのホストにも届かない）");
    // 名前の上で似ていても、ラベルの区切りが違えば下ではない
    expect(text(["*.ab.example.com"], ["*.b.example.com"])).toBe("なし（どのホストにも届かない）");
  });

  it("拒否側（D-319 の1）：途中に * のある glob（今ある設定の W-006）との組で決められなければ、届く宛先を隠さない", () => {
    // www.*.com は www.a.example.com に一致し、*.example.com も一致する：「なし」と書いてはいけない
    expect(text(["*.example.com"], ["www.*.com"])).toBe("*.example.com");
    // 具体的な名前は照らして決められる
    expect(text(["www.example.com"], ["www.*.com"])).toBe("www.example.com");
    expect(text(["api.example.org"], ["www.*.com"])).toBe("なし（どのホストにも届かない）");
    // 途中に * のある glob そのものは、宛先の文に出さない
    expect(text(["*.example.com"], ["www.*.com", "*"])).toBe("*.example.com");
  });

  it("拒否側：宛先を名前で絞っていなければ null（*・*.amazonaws.com・空の一覧）", () => {
    expect(text(["*"])).toBeNull();
    expect(text(["*.amazonaws.com"])).toBeNull();
    expect(text([])).toBeNull();
    expect(hostScopeText({ params: {} })).toBeNull();
  });
});
