import { describe, expect, it } from "vitest";
import {
  allowsPlainHttpSecret,
  createServiceCatalog,
  isNamedHostGlob,
  overrideServices,
  parseServiceDefinition,
  parseServiceYaml,
  type ServiceDefinition,
  secretIdOf,
  validateServiceCatalog,
} from "./service.ts";

/** テスト用：必ず読める定義を作る */
function service(input: unknown): ServiceDefinition {
  const result = parseServiceDefinition(input);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.value;
}

const gmailLike = {
  id: "gmail",
  hosts: ["gmail.googleapis.com"],
  secret: { env: "GMAIL_ACCESS_TOKEN", kind: "google_oauth", header: "authorization" },
  operations: {
    "message.read": {
      access: "read",
      match: [{ method: "GET", path: "/gmail/v1/users/me/messages/**" }],
      tags: ["reads_internal"],
    },
    "message.send": {
      access: "write",
      match: [{ method: "POST", path: "/gmail/v1/users/me/messages/send" }],
      tags: ["sends_external"],
      summary: "gmail_message",
    },
  },
};

/** この PC・LAN の API（5.2.3 の9、D-269） */
const localApi = {
  id: "llm",
  hosts: ["127.0.0.1"],
  port: 8080,
  scheme: "http",
  network: "local",
  operations: {
    "models.read": { access: "read", match: [{ method: "GET", path: "/v1/models" }] },
  },
};

const localSecret = { env: "LLM_API_KEY", kind: "static_token", header: "authorization" };

// サービス定義の形式（5.2.3 の2）
describe("parseServiceDefinition", () => {
  it("5.2.3 の形式を読み、省略したキーに既定値を入れる", () => {
    const def = service({
      id: "web",
      hosts: ["*"],
      operations: {
        read: { access: "read", match: [{ method: ["GET", "HEAD"], path: "/**" }] },
      },
    });
    expect(def.params).toEqual({});
    expect(def.secret).toBeNull();
    expect(def.operations.read?.tags).toEqual([]);
    expect(def.operations.read?.access).toBe("read");
  });

  it("method は1つでも配列でも書け、読んだあとは配列にそろう", () => {
    const def = service(gmailLike);
    expect(def.operations["message.read"]?.match[0]?.method).toEqual(["GET"]);
  });

  it("ホスト名は小文字にそろえる", () => {
    const def = service({ ...gmailLike, hosts: ["Gmail.GoogleAPIs.com"] });
    expect(def.hosts).toEqual(["gmail.googleapis.com"]);
  });

  describe("形式の誤りは E-013 として返す", () => {
    const op = (over: Record<string, unknown>) => ({
      ...gmailLike,
      operations: {
        "message.read": { access: "read", match: [{ method: "GET", path: "/x" }], ...over },
      },
    });

    it.each([
      ["id に大文字", { ...gmailLike, id: "Gmail" }],
      ["hosts が空", { ...gmailLike, hosts: [] }],
      ["知らないメソッド", op({ match: [{ method: "FETCH", path: "/x" }] })],
      ["知らないタグ", op({ tags: ["reads_everything"] })],
      ["知らない summary", op({ summary: "fax_message" })],
      ["match が空", op({ match: [] })],
      ["** が途中にあるパス", op({ match: [{ method: "GET", path: "/a/**/b" }] })],
      ["params にないパラメーター", op({ match: [{ method: "GET", path: "/repos/{repo}" }] })],
      [
        "match の host がサービスの hosts にない",
        op({ match: [{ method: "GET", host: "evil.example.com", path: "/x" }] }),
      ],
      ["知らない secret.kind", { ...gmailLike, secret: { ...gmailLike.secret, kind: "password" } }],
      [
        "secret.env が環境変数の名前として不正",
        { ...gmailLike, secret: { ...gmailLike.secret, env: "gmail-token" } },
      ],
      ["操作名に大文字", { ...gmailLike, operations: { "Message.Read": {} } }],
    ])("%s", (_label, input) => {
      const result = parseServiceDefinition(input);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.issues.length).toBeGreaterThan(0);
        expect(result.issues.every((i) => i.code === "E-013")).toBe(true);
      }
    });
  });
});

// 5.2.3 の8：操作ごとに、読むか書くか（access）を必ず書く（D-252・D-253）
describe("5.2.3 の8：操作の access（D-252・D-253）", () => {
  const withOp = (operation: Record<string, unknown>) => ({
    id: "x",
    hosts: ["api.x.example"],
    params: { repo: 2 },
    operations: { "post.create": operation },
  });
  const issuesOf = (input: unknown) => {
    const result = parseServiceDefinition(input, "services/x.yaml");
    if (result.ok) throw new Error("読めてしまいました");
    return result.issues;
  };

  it("access: read・write を読み、判定に使う形（CompiledOperation）にも入る", () => {
    const def = service({
      ...gmailLike,
      operations: {
        "message.read": gmailLike.operations["message.read"],
        "message.send": gmailLike.operations["message.send"],
      },
    });
    expect(def.operations["message.read"]?.access).toBe("read");
    expect(def.operations["message.send"]?.access).toBe("write");
    const catalog = createServiceCatalog([def]);
    expect(catalog.getOperation("gmail.message.read")?.access).toBe("read");
    expect(catalog.getOperation("gmail.message.send")?.access).toBe("write");
  });

  it("拒否側（D-252 の2）：access のない操作があれば読めず E-013。どの操作に何を書けばよいかを日本語で出す", () => {
    const [issue, ...rest] = issuesOf(
      withOp({ match: [{ method: "POST", path: "/2/tweets" }], tags: ["sends_external"] }),
    );
    expect(rest).toEqual([]);
    expect(issue?.code).toBe("E-013");
    expect(issue?.source).toBe("services/x.yaml");
    expect(issue?.path).toBe("operations.post.create.access");
    expect(issue?.message).toContain("services/x.yaml の operations.post.create.access");
    expect(issue?.message).toContain("access: read");
    expect(issue?.message).toContain("access: write");
    expect(issue?.message).toContain("D-252");
  });

  it("拒否側（D-252 の2）：read・write のほかの値（readonly・大文字・真偽値）は E-013", () => {
    for (const access of ["readonly", "READ", "Write", true, null, ""]) {
      const [issue] = issuesOf(withOp({ access, match: [{ method: "GET", path: "/x" }] }));
      expect(issue?.code, String(access)).toBe("E-013");
      expect(issue?.path, String(access)).toBe("operations.post.create.access");
    }
  });

  it("拒否側（D-253 の1）：github_permissions に write があるのに access: read は E-013", () => {
    const [issue] = issuesOf(
      withOp({
        access: "read",
        match: [{ method: "GET", path: "/repos/{repo}/x" }],
        github_permissions: { metadata: "read", contents: "write" },
      }),
    );
    expect(issue?.code).toBe("E-013");
    expect(issue?.path).toBe("operations.post.create.access");
    expect(issue?.message).toContain("contents");
    expect(issue?.message).toContain("access: write");
    expect(issue?.message).toContain("D-253");
  });

  it("拒否側（D-253 の2）：access: read の match に PUT・PATCH・DELETE があれば E-013（配列の中にあっても）", () => {
    for (const method of ["PUT", "PATCH", "DELETE", ["GET", "DELETE"]]) {
      const [issue] = issuesOf(
        withOp({
          access: "read",
          match: [
            { method: "GET", path: "/a" },
            { method, path: "/b" },
          ],
        }),
      );
      expect(issue?.code, String(method)).toBe("E-013");
      expect(issue?.path, String(method)).toBe("operations.post.create.match.1.method");
      expect(issue?.message, String(method)).toContain("access: write");
      expect(issue?.message, String(method)).toContain("D-253");
    }
  });

  it("D-253 の3：sends_external と access: read（web.read）、read の POST（git fetch）、write の GET だけ、host_limited の read は読める", () => {
    const ok = [
      withOp({
        access: "read",
        match: [{ method: ["GET", "HEAD", "OPTIONS"], path: "/**" }],
        tags: ["reads_external", "sends_external"],
      }),
      withOp({
        access: "read",
        match: [{ method: "POST", path: "/{repo}.git/git-upload-pack" }],
        github_permissions: { contents: "read" },
      }),
      withOp({ access: "write", match: [{ method: "GET", path: "/api/delete" }] }),
      withOp({ access: "read", match: [{ method: "GET", path: "/**" }], host_limited: true }),
      withOp({
        access: "write",
        match: [{ method: "PUT", path: "/repos/{repo}/merge" }],
        github_permissions: { contents: "write" },
        summary: "github_pr_merge",
      }),
    ];
    for (const input of ok) {
      const result = parseServiceDefinition(input);
      expect(result.ok, JSON.stringify(input)).toBe(true);
    }
  });
});

describe("parseServiceYaml", () => {
  it("YAML の文字列から読む", () => {
    const result = parseServiceYaml(
      "id: web\nhosts: ['*']\nsecret: null\noperations:\n  read:\n    access: read\n    match: [{ method: GET, path: '/**' }]\n",
      "web.yaml",
    );
    expect(result.ok).toBe(true);
  });

  it("YAML として読めなければ E-013 を返し、どのファイルかを書く", () => {
    const result = parseServiceYaml("id: [unclosed", "broken.yaml");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues[0]?.code).toBe("E-013");
      expect(result.issues[0]?.source).toBe("broken.yaml");
    }
  });
});

// 組み込みとオーナーの定義（5.2.3 の1）
describe("overrideServices", () => {
  const builtinGmail = service(gmailLike);
  const builtinWeb = service({
    id: "web",
    hosts: ["*"],
    operations: { read: { access: "read", match: [{ method: "GET", path: "/**" }] } },
  });

  it("同じ id があれば、オーナーの定義が組み込みを丸ごと上書きする", () => {
    const ownerGmail = service({
      ...gmailLike,
      operations: {
        "draft.create": { access: "write", match: [{ method: "POST", path: "/drafts" }] },
      },
    });
    const merged = overrideServices([builtinGmail, builtinWeb], [ownerGmail]);
    expect(merged.map((s) => s.id)).toEqual(["gmail", "web"]);
    // 組み込みの操作は1つも残らない
    expect(Object.keys(merged[0]?.operations ?? {})).toEqual(["draft.create"]);
  });

  it("新しい id は後ろに足す", () => {
    const x = service({
      id: "x",
      hosts: ["api.x.com"],
      operations: {
        "post.create": { access: "write", match: [{ method: "POST", path: "/2/tweets" }] },
      },
    });
    expect(overrideServices([builtinGmail], [x]).map((s) => s.id)).toEqual(["gmail", "x"]);
  });
});

// 設定の検証のうち、サービス定義どうしに関わるもの（6.10）
describe("validateServiceCatalog", () => {
  it("E-010：web 以外のサービスの hosts に * がある", () => {
    const bad = service({ ...gmailLike, hosts: ["*"] });
    expect(validateServiceCatalog([bad]).map((i) => i.code)).toEqual(["E-010"]);
  });

  it("web の * はエラーにしない", () => {
    const web = service({
      id: "web",
      hosts: ["*"],
      operations: { read: { access: "read", match: [{ method: "GET", path: "/**" }] } },
    });
    expect(validateServiceCatalog([web])).toEqual([]);
  });

  it("E-011：secret を持つサービスどうしで hosts が重なっている", () => {
    const a = service(gmailLike);
    const b = service({ ...gmailLike, id: "gmail2" });
    expect(validateServiceCatalog([a, b]).map((i) => i.code)).toEqual(["E-011"]);
  });

  it("E-011（D-269 の4）：secret を持つサービスのホスト名は、secret を持たないサービスの hosts にも書けない", () => {
    const a = service(gmailLike);
    const b = service({ ...gmailLike, id: "gmail-public", secret: null });
    const issues = validateServiceCatalog([a, b]);
    expect(issues.map((i) => i.code)).toEqual(["E-011"]);
    expect(issues[0]?.message).toContain("gmail.googleapis.com");
  });

  it("E-011（D-269 の4）：ポートが違っても、secret を持つサービスのホスト名はほかのサービスに書けない", () => {
    const keyed = service({ ...localApi, id: "llm", secret: localSecret });
    const comfy = service({ ...localApi, id: "comfy", port: 8188 });
    expect(validateServiceCatalog([keyed, comfy]).map((i) => i.code)).toEqual(["E-011"]);
  });

  it("secret を持たないサービスどうしは、同じホストでポートが違えば並べられる", () => {
    const llm = service({ ...localApi, id: "llm" });
    const comfy = service({ ...localApi, id: "comfy", port: 8188 });
    expect(validateServiceCatalog([llm, comfy])).toEqual([]);
  });

  it("web の * は、secret を持つサービスと重なっているとみなさない", () => {
    const web = service({
      id: "web",
      hosts: ["*"],
      operations: { read: { access: "read", match: [{ method: "GET", path: "/**" }] } },
    });
    expect(validateServiceCatalog([service(gmailLike), web])).toEqual([]);
  });
});

// 5.2.3 の9（D-269・D-272）：宛先のポート・scheme・ローカルの網
describe("5.2.3 の9：サービスの宛先の port・scheme・network（D-269・D-272）", () => {
  it("name・port・scheme・network を読み、書かなければ network は internet", () => {
    const def = service({ ...localApi, name: "ComfyUI" });
    expect(def.name).toBe("ComfyUI");
    expect(def.port).toBe(8080);
    expect(def.scheme).toBe("http");
    expect(def.network).toBe("local");
    const plain = service(gmailLike);
    expect(plain.network).toBe("internet");
    expect(plain.port).toBeUndefined();
    expect(plain.scheme).toBeUndefined();
    expect(plain.name).toBeUndefined();
  });

  it("createServiceCatalog は port・scheme・network を引き継ぐ", () => {
    const [compiled] = createServiceCatalog([service(localApi)]).services;
    expect(compiled?.port).toBe(8080);
    expect(compiled?.scheme).toBe("http");
    expect(compiled?.network).toBe("local");
  });

  const rejected: [string, unknown, string][] = [
    ["network: local で port がない", { ...localApi, port: undefined }, "port"],
    [
      "hosts に * があって port がある",
      { id: "web", hosts: ["*"], port: 8080, operations: localApi.operations },
      "port",
    ],
    [
      "hosts に * があって network: local",
      { id: "web", hosts: ["*"], network: "local", port: 80, operations: localApi.operations },
      "network",
    ],
    [
      "資格があって network: local でないのに scheme: http",
      { ...gmailLike, scheme: "http" },
      "scheme",
    ],
    ["port が範囲の外", { ...localApi, port: 70000 }, "port"],
    ["port が 0", { ...localApi, port: 0 }, "port"],
    ["scheme が http・https のどちらでもない", { ...localApi, scheme: "ftp" }, "scheme"],
    ["network が知らない値", { ...localApi, network: "lan" }, "network"],
    ["name が 61 文字", { ...localApi, name: "あ".repeat(61) }, "name"],
    ["name が空", { ...localApi, name: "" }, "name"],
  ];
  for (const [what, input, path] of rejected) {
    it(`E-013：${what}`, () => {
      const result = parseServiceDefinition(input);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.issues.every((i) => i.code === "E-013")).toBe(true);
      expect(result.issues.some((i) => i.path?.startsWith(path))).toBe(true);
    });
  }

  it("資格があっても network: local なら scheme: http を書ける（D-272）", () => {
    const def = service({ ...localApi, secret: localSecret });
    expect(def.scheme).toBe("http");
    expect(allowsPlainHttpSecret(def)).toBe(true);
  });

  it("allowsPlainHttpSecret は network: local と scheme: http の組のときだけ真", () => {
    expect(allowsPlainHttpSecret(service(gmailLike))).toBe(false);
    expect(allowsPlainHttpSecret(service({ ...localApi, scheme: "https" }))).toBe(false);
    expect(allowsPlainHttpSecret(service({ ...localApi, scheme: undefined }))).toBe(false);
  });
});

// 5.2.3 の7（D-227 の3）：ホストを「名前で絞った」glob の形
describe("isNamedHostGlob（D-227 の3：送り先のホストを名前で絞ったか）", () => {
  it("example.com・*.example.com・登録できる名前（example.co.uk・user.github.io）は名前で絞った形", () => {
    for (const glob of [
      "example.com",
      "forms.example.com",
      "*.example.com",
      "example.co.uk",
      "*.example.co.uk",
      "user.github.io",
      "forms.aicoop.test",
    ]) {
      expect(isNamedHostGlob(glob), glob).toBe(true);
    }
  });

  it("拒否側：IPv4・IPv6 の形（1.2.3.4・*.2.3.4・0x7f.0.0.1・[::1]）は名前で絞った形ではない", () => {
    for (const glob of ["1.2.3.4", "*.2.3.4", "0x7f.0.0.1", "*.0.1", "10.0.0.1", "[::1]", "::1"]) {
      expect(isNamedHostGlob(glob), glob).toBe(false);
    }
  });

  it("拒否側：公開の接尾辞（co.uk・github.io など、だれでも下に名前を取れるもの）と、その *. は名前で絞った形ではない", () => {
    for (const glob of [
      "*.co.uk",
      "co.uk",
      "*.github.io",
      "github.io",
      "*.com.au",
      "*.s3.amazonaws.com",
    ]) {
      expect(isNamedHostGlob(glob), glob).toBe(false);
    }
  });

  it("拒否側：今までどおり *・*.com・途中の *・ポート・大文字は名前で絞った形ではない", () => {
    for (const glob of ["*", "*.com", "forms.*.com", "example.com:8443", "Example.com", ""]) {
      expect(isNamedHostGlob(glob), glob).toBe(false);
    }
  });

  it("拒否側（D-316 の1）：下に公開の接尾辞の規則がある名前の *.（ICANN・私的の両方）は名前で絞った形ではない", () => {
    for (const glob of [
      // s3.amazonaws.com・*.compute.amazonaws.com などが下にある（* は点をまたぐので attacker.s3.amazonaws.com に届く）
      "*.amazonaws.com",
      "*.compute.amazonaws.com",
      // blob.core.windows.net などが下にある
      "*.windows.net",
      "*.core.windows.net",
      // global.ssl.fastly.net などが下にある
      "*.fastly.net",
      "*.herokuapp.com",
      "*.azurewebsites.net",
    ]) {
      expect(isNamedHostGlob(glob), glob).toBe(false);
    }
  });

  it("D-316 の1：下に規則がある名前でも、*. のない名前そのもの・持ち主の決まった下の名前は名前で絞った形", () => {
    for (const glob of [
      "amazonaws.com",
      "my-bucket.s3.amazonaws.com",
      "*.my-bucket.s3.amazonaws.com",
      "example.blob.core.windows.net",
      // 下に規則のないよくある名前は今までどおり
      "*.google.com",
      "*.github.com",
      "*.boj.or.jp",
      "*.gdeltproject.org",
      "www.e-stat.go.jp",
    ]) {
      expect(isNamedHostGlob(glob), glob).toBe(true);
    }
  });

  it("拒否側（D-316 の3）：ワイルドカード DNS のサービス（nip.io・sslip.io・xip.io・traefik.me）の名前とその下は名前で絞った形ではない", () => {
    for (const glob of [
      "*.nip.io",
      "nip.io",
      "1.2.3.4.nip.io",
      "*.app.nip.io",
      "*.sslip.io",
      "1-2-3-4.sslip.io",
      "*.xip.io",
      "*.traefik.me",
      "10-0-0-1.traefik.me",
      // この PC（127.0.0.1）に引ける名前（再レビューの指摘）
      "*.lvh.me",
      "app.lvh.me",
      "*.localtest.me",
      "*.localhost",
      "app.localhost",
    ]) {
      expect(isNamedHostGlob(glob), glob).toBe(false);
    }
    // 名前が似ているだけのものは今までどおり
    expect(isNamedHostGlob("*.notnip.io")).toBe(true);
  });
});

// 5.2.1 の6・5.2.3 の2（D-366・D-367）：クエリに入れる資格と、資格の ID
describe("5.2.3 の2：secret.query と secret.id（D-366・D-367）", () => {
  const fredLike = {
    id: "fred",
    hosts: ["api.stlouisfed.org"],
    secret: { id: "fred-api-key", env: "FRED_API_KEY", kind: "static_token", query: "api_key" },
    operations: {
      read: { access: "read", match: [{ method: "GET", path: "/fred/series/**" }] },
    },
  };

  it("secret.query・secret.id を読み、header は書かなくてよい", () => {
    const def = service(fredLike);
    expect(def.secret).toEqual({
      id: "fred-api-key",
      env: "FRED_API_KEY",
      kind: "static_token",
      query: "api_key",
    });
    expect(createServiceCatalog([def]).services[0]?.secret?.query).toBe("api_key");
  });

  it("資格の ID は secret.id。書かなければサービスの ID（D-367 の1）", () => {
    expect(secretIdOf(service(fredLike))).toBe("fred-api-key");
    expect(secretIdOf(service(gmailLike))).toBe("gmail");
    expect(secretIdOf(service({ ...gmailLike, secret: null }))).toBeNull();
  });

  it.each([
    [
      "header と query の両方",
      { ...fredLike, secret: { ...fredLike.secret, header: "authorization" } },
    ],
    [
      "header も query もない",
      { ...fredLike, secret: { env: "FRED_API_KEY", kind: "static_token" } },
    ],
    [
      "query を static_token でない種類に書いた",
      { ...fredLike, secret: { ...fredLike.secret, kind: "google_oauth" } },
    ],
    ["query を gh_cli に書いた", { ...fredLike, secret: { ...fredLike.secret, kind: "gh_cli" } }],
    ["query に大文字", { ...fredLike, secret: { ...fredLike.secret, query: "API_KEY" } }],
    ["query に [ ]", { ...fredLike, secret: { ...fredLike.secret, query: "api_key[]" } }],
    ["query に .", { ...fredLike, secret: { ...fredLike.secret, query: "api.key" } }],
    ["query に %", { ...fredLike, secret: { ...fredLike.secret, query: "api%5Fkey" } }],
    ["query が空", { ...fredLike, secret: { ...fredLike.secret, query: "" } }],
    ["id に大文字", { ...fredLike, secret: { ...fredLike.secret, id: "Fred-Api-Key" } }],
    ["id に /", { ...fredLike, secret: { ...fredLike.secret, id: "../fred" } }],
    ["id が41文字", { ...fredLike, secret: { ...fredLike.secret, id: "a".repeat(41) } }],
    [
      "query の資格に scheme: http（network: local でも。クエリの置き換えは https だけ。D-366 の1）",
      { ...fredLike, hosts: ["llm.lan"], network: "local", port: 8080, scheme: "http" },
    ],
  ])("拒否側（E-013）：%s", (_label, input) => {
    const result = parseServiceDefinition(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.every((i) => i.code === "E-013")).toBe(true);
  });

  it("拒否側（E-011、D-367 の3）：2つのサービスの資格の ID が同じ（書いた id とサービスの ID の重なりも）", () => {
    const fred = service(fredLike);
    const other = service({ ...fredLike, id: "fred2", hosts: ["api2.example.com"] });
    expect(validateServiceCatalog([fred, other]).map((i) => i.code)).toEqual(["E-011"]);
    const named = service({
      ...fredLike,
      id: "fred3",
      hosts: ["api3.example.com"],
      secret: { ...fredLike.secret, id: "gmail" },
    });
    const issues = validateServiceCatalog([service(gmailLike), named]);
    expect(issues.map((i) => i.code)).toEqual(["E-011"]);
    expect(issues[0]?.message).toContain("gmail");
  });

  it("資格の ID が違えば、ほかの条件が同じでもエラーにしない", () => {
    const fred = service(fredLike);
    const other = service({
      ...fredLike,
      id: "fred2",
      hosts: ["api2.example.com"],
      secret: { ...fredLike.secret, id: "fred2-key" },
    });
    expect(validateServiceCatalog([fred, other])).toEqual([]);
  });
});

// 5.2.3 の10：本文の項目で照らす照合（D-405 の1）
describe("5.2.3 の10：match の body（D-405 の1）", () => {
  const withMatch = (match: Record<string, unknown>) => ({
    id: "tracker",
    hosts: ["api.tracker.example"],
    operations: { "ticket.close": { access: "write", match: [match] } },
  });

  it("body: { 項目: [glob...] } を読み、判定に使う形（CompiledMatcher の body）にも入る。書かなければ undefined", () => {
    const def = service(
      withMatch({ method: "PATCH", path: "/tickets/*", body: { state: ["closed", "open"] } }),
    );
    expect(def.operations["ticket.close"]?.match[0]?.body).toEqual({ state: ["closed", "open"] });
    const [compiled] =
      createServiceCatalog([def]).getOperation("tracker.ticket.close")?.matchers ?? [];
    expect(compiled?.body).toEqual({ state: ["closed", "open"] });

    const plain = createServiceCatalog([
      service(withMatch({ method: "PATCH", path: "/tickets/*" })),
    ]);
    expect(plain.getOperation("tracker.ticket.close")?.matchers[0]?.body).toBeUndefined();
  });

  it.each([
    ["body が空のオブジェクト", { method: "PATCH", path: "/t/*", body: {} }],
    ["値の一覧が空", { method: "PATCH", path: "/t/*", body: { state: [] } }],
    ["値が一覧でない", { method: "PATCH", path: "/t/*", body: { state: "closed" } }],
    ["値に空の文字列", { method: "PATCH", path: "/t/*", body: { state: [""] } }],
    ["値に文字列でないもの", { method: "PATCH", path: "/t/*", body: { state: [true] } }],
    ["項目の名前に大文字", { method: "PATCH", path: "/t/*", body: { State: ["closed"] } }],
    ["項目の名前に記号", { method: "PATCH", path: "/t/*", body: { "a.b": ["x"] } }],
    ["項目の名前が _ で始まる", { method: "PATCH", path: "/t/*", body: { __proto__x: ["x"] } }],
    ["本文を運ばないメソッド（GET）", { method: "GET", path: "/t/*", body: { state: ["x"] } }],
    [
      "本文を運ばないメソッドが混じる",
      { method: ["PATCH", "HEAD"], path: "/t/*", body: { state: ["x"] } },
    ],
  ])("拒否側：%s は E-013", (_label, match) => {
    const result = parseServiceDefinition(withMatch(match));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.every((i) => i.code === "E-013")).toBe(true);
  });
});
