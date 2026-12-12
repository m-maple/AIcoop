import { describe, expect, it } from "vitest";
import type { ConfigIssue } from "../config-issue.ts";
import { type ConfigFileName, parseConfigFile } from "./schema.ts";

const COMPANY = { id: "c_01JD6V8X3S0Q5W7KQ9M2T4R6YB", name: "サンプル商会" };

function ok<K extends ConfigFileName>(name: K, input: unknown) {
  const result = parseConfigFile(name, input);
  if (!result.ok) throw new Error(JSON.stringify(result.issues, null, 2));
  return result.value;
}

function issues(name: ConfigFileName, input: unknown): ConfigIssue[] {
  const result = parseConfigFile(name, input);
  if (result.ok) throw new Error("エラーになるはずが、読めてしまった");
  return [...result.issues];
}

/** 1つだけ E-013 が出て、その path が期待どおり */
function expectE013(name: ConfigFileName, input: unknown, path: string) {
  const found = issues(name, input);
  expect(found.map((i) => i.code)).toEqual(found.map(() => "E-013"));
  expect(found.map((i) => i.path)).toContain(path);
  for (const i of found) expect(i.source).toBe(name);
  return found.find((i) => i.path === path) as ConfigIssue;
}

// 6.2 aicoop.yaml
describe("6.2 aicoop.yaml", () => {
  it("6.2：書いていないキーは、表の値を既定とする", () => {
    const c = ok("aicoop.yaml", { company: COMPANY });
    expect(c).toEqual({
      company: COMPANY,
      timezone: "Asia/Tokyo",
      daemon: { port: 7070, max_concurrent_boxes: 3 },
      task: { timeout_minutes: 45 },
      anthropic_passthrough_hosts: ["api.anthropic.com"],
      holds: { ttl_hours: 72 },
      grants: { max_hours: 168 },
      // D-277：部署の中の依頼の1日の数（既定 50）
      tickets: { max_depth: 2, daily_limit: 20, same_group_daily_limit: 50 },
      sessions: { max_idle_days: 30 },
      queue: { review_waiting: 5, review_wait_minutes: 120, review_cooldown_hours: 24 },
      audit: { retention_days: 365 },
      relay: { url: "" },
      humans: { daily_limit: 3 },
      runtimes: { local_llm: "" },
      model_endpoints: {},
      notifications: { desktop: true },
      approver: { local_passkey: false, open_on_start: true },
      ceo: { org_changes: "auto_within_ceiling" },
      // D-346 の5：vm の箱のイメージは、既定で制御サーバーが自動で作る
      images: { auto_build: true },
      wishes: { collect: true, auto_review: true, review_count: 20, review_days: 7 },
      // D-372：承認を自動にする設定は、既定ですべてオフ。D-388：外へ送るものを外すのは既定でオン
      auto_approve: {
        holds: false,
        grants: false,
        tool_pins: false,
        org_proposals: false,
        except_external_sends: true,
      },
    });
  });

  it("6.2・D-260：model_endpoints に接続先を書ける（format の既定は anthropic_messages）", () => {
    const c = ok("aicoop.yaml", {
      company: COMPANY,
      model_endpoints: {
        strata: {
          name: "Strata",
          url: "http://127.0.0.1:8080",
          secret: "strata-key",
          context_tokens: 32768,
        },
        lan: { url: "https://llm.home.arpa/anthropic" },
      },
    });
    expect(c.model_endpoints.strata).toEqual({
      name: "Strata",
      url: "http://127.0.0.1:8080",
      format: "anthropic_messages",
      secret: "strata-key",
      context_tokens: 32768,
    });
    expect(c.model_endpoints.lan?.format).toBe("anthropic_messages");
    // 書いていない接続先 constructor を「ある」と取り違えない
    expect(Object.hasOwn(c.model_endpoints, "constructor")).toBe(false);
    expect(c.model_endpoints.constructor).toBeUndefined();
  });

  it.each([
    ["model_endpoints.x.url", { url: "ftp://127.0.0.1/" }],
    ["model_endpoints.x.url", { url: "http://user:pass@127.0.0.1:8080" }],
    ["model_endpoints.x.url", { url: "http://127.0.0.1:8080/?key=abc" }],
    ["model_endpoints.x.url", { url: "http://127.0.0.1:8080/#x" }],
    ["model_endpoints.x.url", { url: "127.0.0.1:8080" }],
    // D-267 の5：Gondolin の allowedInternalHosts でパターンになる * や、_ を含む名前
    ["model_endpoints.x.url", { url: "http://*:8080" }],
    ["model_endpoints.x.url", { url: "https://*.lan" }],
    ["model_endpoints.x.url", { url: "http://gpu_box.lan:8080" }],
    ["model_endpoints.x.url", { url: "http://-gpu.lan:8080" }],
    ["model_endpoints.x.format", { url: "http://127.0.0.1:8080", format: "openai" }],
    ["model_endpoints.x.secret", { url: "http://127.0.0.1:8080", secret: "Key With Space" }],
    ["model_endpoints.x.context_tokens", { url: "http://127.0.0.1:8080", context_tokens: 10 }],
    ["model_endpoints.x", { url: "http://127.0.0.1:8080", api_key: "sk-123" }],
    ["model_endpoints.X", { url: "http://127.0.0.1:8080" }],
  ])("6.10 E-013・D-260：接続先の誤り（%s）は黙って無視しない", (path, entry) => {
    const id = path.split(".")[1] as string;
    expectE013("aicoop.yaml", { company: COMPANY, model_endpoints: { [id]: entry } }, path);
  });

  it("6.2・D-239：ceo.org_changes は既定 auto_within_ceiling（部署の上限の中は承認なし）。approve にすると、すべての案をオーナーが承認する", () => {
    expect(ok("aicoop.yaml", { company: COMPANY }).ceo.org_changes).toBe("auto_within_ceiling");
    const c = ok("aicoop.yaml", { company: COMPANY, ceo: { org_changes: "approve" } });
    expect(c.ceo.org_changes).toBe("approve");
  });

  it.each([
    ["ceo.org_changes", { ceo: { org_changes: "auto" } }],
    ["ceo.org_changes", { ceo: { org_changes: true } }],
    ["ceo.org_changes", { ceo: { org_changes: "" } }],
    ["ceo", { ceo: { orgChanges: "approve" } }],
  ])(
    "6.10 E-013・D-239：ceo の誤り（%s）は黙って無視しない（知らない値で承認なしに倒さない）",
    (path, over) => {
      expectE013("aicoop.yaml", { company: COMPANY, ...over }, path);
    },
  );

  it("6.2・D-286：wishes は既定で集めて自動で見直す（20件か7日）。書いた値を読む", () => {
    expect(ok("aicoop.yaml", { company: COMPANY }).wishes).toEqual({
      collect: true,
      auto_review: true,
      review_count: 20,
      review_days: 7,
    });
    const c = ok("aicoop.yaml", {
      company: COMPANY,
      wishes: { collect: false, auto_review: false, review_count: 1, review_days: 90 },
    });
    expect(c.wishes).toEqual({
      collect: false,
      auto_review: false,
      review_count: 1,
      review_days: 90,
    });
  });

  it.each([
    ["wishes.review_count", { wishes: { review_count: 0 } }],
    ["wishes.review_count", { wishes: { review_count: 101 } }],
    ["wishes.review_count", { wishes: { review_count: 2.5 } }],
    ["wishes.review_days", { wishes: { review_days: 0 } }],
    ["wishes.review_days", { wishes: { review_days: 91 } }],
    ["wishes.collect", { wishes: { collect: "false" } }],
    ["wishes.auto_review", { wishes: { auto_review: 1 } }],
    ["wishes", { wishes: { reviewCount: 5 } }],
  ])("6.10 E-013・D-286：wishes の誤り（%s）は黙って無視しない（拒否側）", (path, over) => {
    expectE013("aicoop.yaml", { company: COMPANY, ...over }, path);
  });

  it("5.8 の9・6.2・D-60：approver.local_passkey は既定 false（PC はパスキーなし）。true にすると PC でもパスキーが要る", () => {
    const c = ok("aicoop.yaml", { company: COMPANY, approver: { local_passkey: true } });
    expect(c.approver.local_passkey).toBe(true);
  });

  it("5.14 の1・6.2・D-341：approver.open_on_start は既定 true（起動したら承認アプリを開く）。false にすると開かない", () => {
    expect(ok("aicoop.yaml", { company: COMPANY }).approver.open_on_start).toBe(true);
    const c = ok("aicoop.yaml", { company: COMPANY, approver: { open_on_start: false } });
    expect(c.approver.open_on_start).toBe(false);
    expect(c.approver.local_passkey).toBe(false);
  });

  it.each([
    ["approver.local_passkey", { approver: { local_passkey: "true" } }],
    ["approver.local_passkey", { approver: { local_passkey: 1 } }],
    ["approver", { approver: { localPasskey: true } }],
    ["approver.open_on_start", { approver: { open_on_start: "false" } }],
    ["approver.open_on_start", { approver: { open_on_start: 0 } }],
    ["approver", { approver: { open_on_startup: false } }],
  ])("6.10 E-013：approver の誤り（%s）は黙って無視しない（拒否側）", (path, over) => {
    expectE013("aicoop.yaml", { company: COMPANY, ...over }, path);
  });

  it("5.8 の16・6.2・D-372：auto_approve は既定ですべて false。種類ごとに true にできる", () => {
    expect(ok("aicoop.yaml", { company: COMPANY }).auto_approve).toEqual({
      holds: false,
      grants: false,
      tool_pins: false,
      org_proposals: false,
      except_external_sends: true,
    });
    const c = ok("aicoop.yaml", { company: COMPANY, auto_approve: { holds: true } });
    expect(c.auto_approve).toEqual({
      holds: true,
      grants: false,
      tool_pins: false,
      org_proposals: false,
      except_external_sends: true,
    });
  });

  it("6.2・D-388 の1：auto_approve.except_external_sends は、書かなければ true（安全な側）。false と書いたときだけ外す", () => {
    const on = ok("aicoop.yaml", { company: COMPANY, auto_approve: { holds: true, grants: true } });
    expect(on.auto_approve.except_external_sends).toBe(true);
    const off = ok("aicoop.yaml", {
      company: COMPANY,
      auto_approve: { holds: true, except_external_sends: false },
    });
    expect(off.auto_approve.except_external_sends).toBe(false);
  });

  it.each([
    ["auto_approve.holds", { auto_approve: { holds: "true" } }],
    ["auto_approve.grants", { auto_approve: { grants: 1 } }],
    ["auto_approve.org_proposals", { auto_approve: { org_proposals: "yes" } }],
    ["auto_approve.except_external_sends", { auto_approve: { except_external_sends: "no" } }],
    ["auto_approve.except_external_sends", { auto_approve: { except_external_sends: 0 } }],
    // D-372 の3：自動にしない種類・知らないキーは書けない（黙ってオンにしない）
    ["auto_approve", { auto_approve: { config_changes: true } }],
    ["auto_approve", { auto_approve: { secret_changes: true } }],
    ["auto_approve", { auto_approve: { all: true } }],
    ["auto_approve", { auto_approve: true }],
  ])("6.10 E-013・D-372：auto_approve の誤り（%s）は黙って無視しない（拒否側）", (path, over) => {
    expectE013("aicoop.yaml", { company: COMPANY, ...over }, path);
  });

  it("5.1.8 の2・6.2・D-346 の5：images.auto_build は既定 true。false にすると自動では作らない", () => {
    expect(ok("aicoop.yaml", { company: COMPANY }).images.auto_build).toBe(true);
    const c = ok("aicoop.yaml", { company: COMPANY, images: { auto_build: false } });
    expect(c.images.auto_build).toBe(false);
  });

  it.each([
    ["images.auto_build", { images: { auto_build: "false" } }],
    ["images.auto_build", { images: { auto_build: 0 } }],
    ["images", { images: { autobuild: false } }],
  ])("6.10 E-013・D-346：images の誤り（%s）は黙って無視しない（拒否側）", (path, over) => {
    expectE013("aicoop.yaml", { company: COMPANY, ...over }, path);
  });

  it("5.8 の8の2・6.2：notifications.desktop を false にすると、制御サーバーの通知を止められる", () => {
    const c = ok("aicoop.yaml", { company: COMPANY, notifications: { desktop: false } });
    expect(c.notifications.desktop).toBe(false);
  });

  it.each([
    ["notifications.desktop", { notifications: { desktop: "false" } }],
    ["notifications.desktop", { notifications: { desktop: 0 } }],
    ["notifications", { notifications: { dekstop: false } }],
  ])("6.10 E-013：notifications の誤り（%s）は黙って無視しない", (path, over) => {
    expectE013("aicoop.yaml", { company: COMPANY, ...over }, path);
  });

  it("6.2：設計書の例をそのまま読める", () => {
    const c = ok("aicoop.yaml", {
      company: COMPANY,
      timezone: "Asia/Tokyo",
      daemon: { home: "~/.aicoop", port: 7070, max_concurrent_boxes: 3 },
      task: { timeout_minutes: 45 },
      anthropic_passthrough_hosts: ["api.anthropic.com"],
      holds: { ttl_hours: 72 },
      grants: { max_hours: 168 },
      tickets: { max_depth: 2, daily_limit: 20, same_group_daily_limit: 50 },
      sessions: { max_idle_days: 30 },
      audit: { retention_days: 365 },
      relay: { url: "" },
      humans: { daily_limit: 3, intake_member: "ceo" },
      runtimes: { local_llm: "" },
      notifications: { desktop: true },
      approver: { local_passkey: false, open_on_start: true },
      ceo: { org_changes: "auto_within_ceiling" },
      wishes: { collect: true, auto_review: true, review_count: 20, review_days: 7 },
    });
    expect(c.daemon.home).toBe("~/.aicoop");
    expect(c.humans.intake_member).toBe("ceo");
  });

  it.each([
    ["daemon.max_concurrent_boxes", { daemon: { max_concurrent_boxes: 0 } }],
    ["daemon.max_concurrent_boxes", { daemon: { max_concurrent_boxes: 17 } }],
    ["daemon.port", { daemon: { port: 70000 } }],
    ["task.timeout_minutes", { task: { timeout_minutes: 0 } }],
    ["holds.ttl_hours", { holds: { ttl_hours: 169 } }],
    ["grants.max_hours", { grants: { max_hours: 721 } }],
    ["tickets.max_depth", { tickets: { max_depth: 6 } }],
    ["tickets.daily_limit", { tickets: { daily_limit: -1 } }],
    ["tickets.same_group_daily_limit", { tickets: { same_group_daily_limit: -1 } }],
    ["tickets.same_group_daily_limit", { tickets: { same_group_daily_limit: 1001 } }],
    ["sessions.max_idle_days", { sessions: { max_idle_days: 366 } }],
    ["audit.retention_days", { audit: { retention_days: 29 } }],
    ["humans.daily_limit", { humans: { daily_limit: 21 } }],
    ["daemon.max_concurrent_boxes", { daemon: { max_concurrent_boxes: 2.5 } }],
    ["daemon.max_concurrent_boxes", { daemon: { max_concurrent_boxes: "3" } }],
    ["queue.review_waiting", { queue: { review_waiting: -1 } }],
    ["queue.review_waiting", { queue: { review_waiting: 1001 } }],
    ["queue.review_wait_minutes", { queue: { review_wait_minutes: 10081 } }],
    ["queue.review_cooldown_hours", { queue: { review_cooldown_hours: 0 } }],
    ["queue.review_cooldown_hours", { queue: { review_cooldown_hours: 169 } }],
    ["queue", { queue: { reviewing: 3 } }],
  ])("6.10 E-013：範囲を外れた値（%s）", (path, over) => {
    expectE013("aicoop.yaml", { company: COMPANY, ...over }, path);
  });

  it("6.10 E-013：範囲のメッセージは日本語で、直し方（上限）といまの値を書く", () => {
    const issue = expectE013(
      "aicoop.yaml",
      { company: COMPANY, daemon: { max_concurrent_boxes: 17 } },
      "daemon.max_concurrent_boxes",
    );
    expect(issue.message).toBe(
      "aicoop.yaml の daemon.max_concurrent_boxes：16以下にしてください（いまの値：17）",
    );
  });

  it("6.10 E-013：company がなければエラー（id は aicoop init が作るので既定値を持たない）", () => {
    const found = issues("aicoop.yaml", {});
    expect(found.map((i) => i.path)).toEqual(["company"]);
    expect(found[0]?.message).toContain("必須です");
  });

  it.each([
    "01JD6V8X3S0Q5W7KQ9M2T4R6YB",
    "c_xxx",
    "t_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
    "{{company_id}}",
  ])("6.10 E-013：company.id が c_ + ULID でない（%s）", (id) => {
    expectE013("aicoop.yaml", { company: { ...COMPANY, id } }, "company.id");
  });

  it("6.10 E-013：company.name が空", () => {
    expectE013("aicoop.yaml", { company: { ...COMPANY, name: "  " } }, "company.name");
  });

  it.each(["Asia/Tokyo", "America/New_York", "Europe/London", "UTC", "Etc/GMT-9"])(
    "6.2：timezone は IANA 形式（%s）を読める",
    (timezone) => {
      expect(ok("aicoop.yaml", { company: COMPANY, timezone }).timezone).toBe(timezone);
    },
  );

  it.each(["Foo/Bar", "JST", "asia/tokyo", "+09:00", "", "Japan"])(
    "6.10 E-013：timezone が IANA 形式でない（%s）",
    (timezone) => {
      expectE013("aicoop.yaml", { company: COMPANY, timezone }, "timezone");
    },
  );

  it.each([
    ["anthropic_passthrough_hosts.0", { anthropic_passthrough_hosts: ["*"] }],
    [
      "anthropic_passthrough_hosts.0",
      { anthropic_passthrough_hosts: ["https://api.anthropic.com"] },
    ],
    ["anthropic_passthrough_hosts", { anthropic_passthrough_hosts: [] }],
    ["relay.url", { relay: { url: "http://relay.example.com" } }],
    ["relay.url", { relay: { url: "relay.example.com" } }],
    ["runtimes.local_llm", { runtimes: { local_llm: "ftp://127.0.0.1" } }],
    ["daemon.home", { daemon: { home: "" } }],
  ])("6.10 E-013：形式の誤り（%s）", (path, over) => {
    expectE013("aicoop.yaml", { company: COMPANY, ...over }, path);
  });

  it("6.2：relay.url は https、runtimes.local_llm は http か https を読める", () => {
    const c = ok("aicoop.yaml", {
      company: COMPANY,
      relay: { url: "https://relay.example.com" },
      runtimes: { local_llm: "http://127.0.0.1:11434" },
    });
    expect(c.relay.url).toBe("https://relay.example.com");
    expect(c.runtimes.local_llm).toBe("http://127.0.0.1:11434");
  });

  it("6.10 E-013：知らないキーは黙って無視しない（打ち間違いには近いキーを示す）", () => {
    const issue = expectE013(
      "aicoop.yaml",
      { company: COMPANY, daemon: { max_concurrent_box: 3 } },
      "daemon",
    );
    expect(issue.message).toContain("max_concurrent_box");
    expect(issue.message).toContain("もしかして：max_concurrent_box → max_concurrent_boxes");
    expect(issue.message).toContain("ここに書けるキー：home、port、max_concurrent_boxes");
  });

  it("6.10 E-013：型が違えば、期待する型を日本語で書く", () => {
    const issue = expectE013("aicoop.yaml", { company: COMPANY, task: "45" }, "task");
    expect(issue.message).toBe(
      'aicoop.yaml の task：キーと値の組で書いてください（いまの値："45"）',
    );
  });
});

// 6.3 groups.yaml
describe("6.3 groups.yaml", () => {
  it("6.3：省略したキーに表の既定値を入れる", () => {
    const c = ok("groups.yaml", { groups: { dev: { name: "開発部", box: "vm" } } });
    expect(c.groups.dev).toEqual({
      name: "開発部",
      box: "vm",
      memory_mib: 2048,
      cpus: 2,
      packages: [],
      can_request: [],
      require_review: false,
      ceiling: [],
    });
  });

  it("6.3・D-290：max_runs（部署で同時に動かす数）は 1〜8。書かなければキーがなく、1 として扱う", () => {
    const c = ok("groups.yaml", {
      groups: { dev: { name: "開発部", max_runs: 3 }, sales: { name: "営業部" } },
    });
    expect(c.groups.dev?.max_runs).toBe(3);
    expect(c.groups.sales && "max_runs" in c.groups.sales).toBe(false);
    for (const max_runs of [0, 9, 1.5, "2"]) {
      expectE013(
        "groups.yaml",
        { groups: { dev: { name: "開発部", max_runs } } },
        "groups.dev.max_runs",
      );
    }
  });

  it("6.3・D-307：worktrees（スレッドごとの作業ツリー）は真偽値。書かなければキーがなく、true として扱う", () => {
    const c = ok("groups.yaml", {
      groups: { dev: { name: "開発部", worktrees: false }, sales: { name: "営業部" } },
    });
    expect(c.groups.dev?.worktrees).toBe(false);
    expect(c.groups.sales && "worktrees" in c.groups.sales).toBe(false);
    for (const worktrees of ["no", 0, null]) {
      expectE013(
        "groups.yaml",
        { groups: { dev: { name: "開発部", worktrees } } },
        "groups.dev.worktrees",
      );
    }
  });

  it("6.3・D-175：require_review は真偽値（既定 false）", () => {
    const c = ok("groups.yaml", { groups: { dev: { name: "開発部", require_review: true } } });
    expect(c.groups.dev?.require_review).toBe(true);
  });

  it("6.3・D-53：box を書かなければ srt", () => {
    const c = ok("groups.yaml", { groups: { design: { name: "デザイン部" } } });
    expect(c.groups.design?.box).toBe("srt");
  });

  it("6.3：許可項目の mode の既定は allow", () => {
    const c = ok("groups.yaml", {
      groups: {
        dev: {
          name: "開発部",
          box: "vm",
          ceiling: [
            { op: "github.repo.read", params: { repo: ["myorg/*"] } },
            { op: "github.pr.merge", mode: "hold" },
          ],
        },
      },
    });
    expect(c.groups.dev?.ceiling.map((p) => p.mode)).toEqual(["allow", "hold"]);
  });

  it.each([
    ["groups.dev.box", { name: "開発部", box: "docker" }],
    ["groups.dev.memory_mib", { name: "開発部", box: "vm", memory_mib: 256 }],
    ["groups.dev.memory_mib", { name: "開発部", box: "vm", memory_mib: 16385 }],
    ["groups.dev.cpus", { name: "開発部", box: "vm", cpus: 9 }],
    ["groups.dev.name", { box: "vm" }],
    ["groups.dev.intake_member", { name: "開発部", box: "vm", intake_member: "Dev_Implementer" }],
    ["groups.dev.can_request.0", { name: "開発部", box: "vm", can_request: ["Sales"] }],
    [
      "groups.dev.ceiling.0.mode",
      { name: "開発部", box: "vm", ceiling: [{ op: "web.read", mode: "deny" }] },
    ],
    ["groups.dev.ceiling.0.op", { name: "開発部", box: "vm", ceiling: [{ op: "web" }] }],
    [
      "groups.dev.ceiling.0",
      { name: "開発部", box: "vm", ceiling: [{ op: "web.read", repo: "x" }] },
    ],
    // パッケージ名は image build で apk に渡すので、オプションに見えるものや空白を許さない
    ["groups.dev.packages.0", { name: "開発部", box: "vm", packages: ["--allow-untrusted"] }],
    ["groups.dev.packages.0", { name: "開発部", box: "vm", packages: ["nodejs npm"] }],
  ])("6.10 E-013：%s", (path, group) => {
    expectE013("groups.yaml", { groups: { dev: group } }, path);
  });

  it("6.10 E-013：box の選択肢を日本語で示す", () => {
    const issue = expectE013(
      "groups.yaml",
      { groups: { dev: { name: "開発部", box: "docker" } } },
      "groups.dev.box",
    );
    expect(issue.message).toBe(
      'groups.yaml の groups.dev.box：次のどれかにしてください：vm、srt、none（いまの値："docker"）',
    );
  });

  it.each(["Dev", "dev_team", "-dev", "a".repeat(41), "開発"])(
    "6.5：部署ID は英小文字・数字・ハイフンで1〜40文字（%s はエラー）",
    (id) => {
      const issue = expectE013(
        "groups.yaml",
        { groups: { [id]: { name: "x", box: "vm" } } },
        `groups.${id}`,
      );
      expect(issue.message).toContain("部署ID");
    },
  );

  it("6.5：40文字の部署ID は読める", () => {
    const id = "a".repeat(40);
    expect(
      ok("groups.yaml", { groups: { [id]: { name: "x", box: "vm" } } }).groups[id],
    ).toBeDefined();
  });

  it("6.10 E-013：groups がなければエラー", () => {
    expectE013("groups.yaml", {}, "groups");
  });
});

// 6.4 roles.yaml
describe("6.4 roles.yaml", () => {
  it("6.4：省略したキーに表の既定値を入れる", () => {
    const c = ok("roles.yaml", { roles: { implementer: { name: "実装担当" } } });
    expect(c.roles.implementer).toEqual({
      name: "実装担当",
      model: "sonnet",
      max_turns: 100,
      allow: [],
      tools: [],
      skills: [],
      plugins: [],
      can_request_humans: false,
      // D-241：書かなければ、Claude Code の組み込みの道具は全部使える
      claude_tools: {},
    });
  });

  it("6.4・D-290：max_sessions（社員1人が同時に動かせる数）は 1〜8。書かなければキーがなく、1 として扱う", () => {
    const c = ok("roles.yaml", { roles: { r: { name: "R", max_sessions: 2 }, c: { name: "C" } } });
    expect(c.roles.r?.max_sessions).toBe(2);
    expect(c.roles.c && "max_sessions" in c.roles.c).toBe(false);
    for (const max_sessions of [0, 9, 2.5, "2"]) {
      expectE013(
        "roles.yaml",
        { roles: { r: { name: "R", max_sessions } } },
        "roles.r.max_sessions",
      );
    }
  });

  it("6.4・D-260：endpoint に接続先の ID を書ける（書かなければ頭は Claude で、キーもない）", () => {
    const c = ok("roles.yaml", {
      roles: { r: { name: "R", endpoint: "strata", model: "qwen3-coder-30b" }, c: { name: "C" } },
    });
    expect(c.roles.r?.endpoint).toBe("strata");
    expect(c.roles.r?.model).toBe("qwen3-coder-30b");
    expect(c.roles.c && "endpoint" in c.roles.c).toBe(false);
  });

  it.each([["Strata"], ["-x"], [""], [1]])(
    "6.10 E-013・D-260：endpoint の形が違う（%s）",
    (endpoint) => {
      expectE013("roles.yaml", { roles: { r: { name: "R", endpoint } } }, "roles.r.endpoint");
    },
  );

  it("6.4・D-241：claude_tools にまとまりごとの true・false を書ける（書いたものだけが残る）", () => {
    const c = ok("roles.yaml", {
      roles: { r: { name: "R", claude_tools: { web_search: false, agent: true } } },
    });
    expect(c.roles.r?.claude_tools).toEqual({ web_search: false, agent: true });
  });

  it.each([
    ["roles.r.claude_tools", { web_serch: false }],
    ["roles.r.claude_tools", { Bash: false }],
    ["roles.r.claude_tools.bash", { bash: "false" }],
    ["roles.r.claude_tools.read", { read: 0 }],
    ["roles.r.claude_tools", ["web_search"]],
  ])("6.10 E-013・D-241：claude_tools の形が違う（%s）", (path, claude_tools) => {
    expectE013("roles.yaml", { roles: { r: { name: "R", claude_tools } } }, path);
  });

  it("6.4・D-218：plugins にプラグインの ID を書ける", () => {
    const c = ok("roles.yaml", { roles: { r: { name: "R", plugins: ["code-review"] } } });
    expect(c.roles.r?.plugins).toEqual(["code-review"]);
  });

  it.each([
    ["roles.r.plugins.0", ["Code Review"]],
    ["roles.r.plugins.0", ["-x"]],
    ["roles.r.plugins", "code-review"],
  ])("6.10 E-013・D-218：plugins の形が違う（%s）", (path, plugins) => {
    expectE013("roles.yaml", { roles: { r: { name: "R", plugins } } }, path);
  });

  it("6.4：設計書の例の書き方を読める", () => {
    const c = ok("roles.yaml", {
      roles: {
        implementer: {
          name: "実装担当",
          model: "sonnet",
          max_turns: 150,
          allow: [{ op: "github.git.push", params: { repo: ["myorg/app"] } }],
          tools: [],
          skills: ["git-workflow"],
        },
        image: { name: "画像担当", allow: [], tools: ["generate_image"] },
        researcher: {
          name: "調査担当",
          tools: ["notion.search", "notion.*"],
          prompt: "roles/r.md",
        },
        ceo: { name: "CEO", model: "opus", allow: [], can_request_humans: true },
      },
    });
    expect(c.roles.implementer?.max_turns).toBe(150);
    expect(c.roles.researcher?.tools).toEqual(["notion.search", "notion.*"]);
  });

  it.each([
    ["roles.r.max_turns", { name: "x", max_turns: 0 }],
    ["roles.r.max_turns", { name: "x", max_turns: 501 }],
    ["roles.r.can_request_humans", { name: "x", can_request_humans: "yes" }],
    // 組み込み道具は自動で付くので書けない。書けるのは generate_image と上流の道具だけ
    ["roles.r.tools.0", { name: "x", tools: ["assign_task"] }],
    ["roles.r.tools.0", { name: "x", tools: ["notion"] }],
    ["roles.r.tools.0", { name: "x", tools: ["Notion.search"] }],
    ["roles.r.skills.0", { name: "x", skills: ["../secrets"] }],
    // --model に渡すので、オプションに見える値は許さない
    ["roles.r.model", { name: "x", model: "--dangerously-skip-permissions" }],
    ["roles.r.model", { name: "x", model: "" }],
    // prompt は prompts/ からの相対パスの md だけ
    ["roles.r.prompt", { name: "x", prompt: "../secrets.json" }],
    ["roles.r.prompt", { name: "x", prompt: "roles/../../secrets.md" }],
    ["roles.r.prompt", { name: "x", prompt: "/etc/passwd.md" }],
    ["roles.r.prompt", { name: "x", prompt: "C:/x.md" }],
    ["roles.r.prompt", { name: "x", prompt: "roles\\x.md" }],
    ["roles.r.prompt", { name: "x", prompt: "roles/x.txt" }],
    ["roles.r.prompt", { name: "x", prompt: "~/x.md" }],
  ])("6.10 E-013：%s", (path, role) => {
    expectE013("roles.yaml", { roles: { r: role } }, path);
  });
});

// 6.5 members.yaml
describe("6.5 members.yaml", () => {
  it("D-172：社員ID「rm」は使えない（aicoop chat rm と取り違える）", () => {
    const found = expectE013(
      "members.yaml",
      { members: { rm: { name: "x", group: "dev", role: "implementer" } } },
      "members.rm",
    );
    expect(found.message).toContain("「rm」は使えません");
  });

  it("D-172：rm を含むだけの ID（rm-bot など）は使える", () => {
    const c = ok("members.yaml", {
      members: { "rm-bot": { name: "x", group: "dev", role: "implementer" } },
    });
    expect(c.members["rm-bot"]?.name).toBe("x");
  });

  it("6.5：kind を省略すると ai", () => {
    const c = ok("members.yaml", {
      members: { "dev-implementer": { name: "実装AI", group: "dev", role: "implementer" } },
    });
    expect(c.members["dev-implementer"]).toEqual({
      kind: "ai",
      name: "実装AI",
      group: "dev",
      role: "implementer",
    });
  });

  it("6.5：kind: human の社員を読める（P6）", () => {
    const c = ok("members.yaml", {
      members: {
        "a-san": {
          kind: "human",
          name: "Aさん",
          company_id: "c_01JD6V8X3S0Q5W7KQ9M2T4R6YC",
          public_key: "pk-xxx",
        },
      },
    });
    expect(c.members["a-san"]?.kind).toBe("human");
  });

  it.each([
    ["members.m.group", { name: "x", role: "r" }],
    ["members.m.role", { name: "x", group: "g" }],
    ["members.m", { name: "x", group: "g", role: "r", company_id: "c_01JD6V8X3S0Q5W7KQ9M2T4R6YC" }],
    [
      "members.m.public_key",
      { kind: "human", name: "x", company_id: "c_01JD6V8X3S0Q5W7KQ9M2T4R6YC" },
    ],
    ["members.m.company_id", { kind: "human", name: "x", company_id: "x", public_key: "k" }],
    [
      "members.m",
      {
        kind: "human",
        name: "x",
        group: "g",
        company_id: "c_01JD6V8X3S0Q5W7KQ9M2T4R6YC",
        public_key: "k",
      },
    ],
  ])("6.10 E-013：%s", (path, member) => {
    expectE013("members.yaml", { members: { m: member } }, path);
  });

  it("6.10 E-013：kind の選択肢を示す", () => {
    const issue = expectE013(
      "members.yaml",
      { members: { m: { kind: "robot", name: "x" } } },
      "members.m.kind",
    );
    expect(issue.message).toBe(
      'members.yaml の members.m.kind：kind は次のどれかにしてください：ai、human（いまの値："robot"）',
    );
  });

  it("6.10 E-013：知らないキーには、その種類の社員に書けるキーを示す", () => {
    const issue = expectE013(
      "members.yaml",
      { members: { m: { name: "x", group: "g", role: "r", mangaes: "dev" } } },
      "members.m",
    );
    expect(issue.message).toContain("もしかして：mangaes → manages");
  });
});

// 6.6 triggers.yaml
describe("6.6 triggers.yaml", () => {
  const task = { purpose: "目的", done_when: "完了の条件" };

  it("6.6：省略したキーに既定値を入れる", () => {
    const c = ok("triggers.yaml", {
      triggers: [{ id: "t", type: "cron", schedule: "0 8 * * 1-5", member: "m", task }],
    });
    expect(c.triggers[0]).toEqual({
      id: "t",
      type: "cron",
      schedule: "0 8 * * 1-5",
      member: "m",
      enabled: true,
      task: { ...task, context: "", reply_as: "file" },
    });
  });

  it("6.6：triggers.yaml が空なら、トリガーはない", () => {
    expect(ok("triggers.yaml", {}).triggers).toEqual([]);
  });

  it("6.6：設計書の例の3種類を読める", () => {
    const c = ok("triggers.yaml", {
      triggers: [
        {
          id: "sales-morning",
          type: "cron",
          schedule: "0 8 * * 1-5",
          member: "sales-researcher",
          thread: "morning-prospecting",
          task: { purpose: "p", context: "c", done_when: "d" },
        },
        {
          id: "dev-issue",
          type: "github",
          events: ["issues.labeled"],
          filter: { repository: "myorg/app", label: "aicoop" },
          member: "dev-implementer",
          thread: "issue-{{issue.number}}",
          task: { purpose: "p", context: "c", done_when: "d" },
        },
        { id: "mailer-hold-result", type: "on_hold_resolved", member: "sales-mailer" },
      ],
    });
    expect(c.triggers.map((t) => t.type)).toEqual(["cron", "github", "on_hold_resolved"]);
  });

  it.each([
    ["triggers.0.type", { id: "t", type: "manual", member: "m", task }],
    ["triggers.0.schedule", { id: "t", type: "cron", member: "m", task }],
    ["triggers.0.task", { id: "t", type: "cron", schedule: "* * * * *", member: "m" }],
    [
      "triggers.0.task.done_when",
      { id: "t", type: "cron", schedule: "* * * * *", member: "m", task: { purpose: "p" } },
    ],
    [
      "triggers.0.task.reply_as",
      {
        id: "t",
        type: "cron",
        schedule: "* * * * *",
        member: "m",
        task: { ...task, reply_as: "mail" },
      },
    ],
    ["triggers.0.events", { id: "t", type: "github", member: "m", task }],
    ["triggers.0.events", { id: "t", type: "github", events: [], member: "m", task }],
    [
      "triggers.0.events.0",
      { id: "t", type: "github", events: ["issues.closed"], member: "m", task },
    ],
    [
      "triggers.0.filter.repository",
      {
        id: "t",
        type: "github",
        events: ["push"],
        filter: { repository: "app" },
        member: "m",
        task,
      },
    ],
    [
      "triggers.0.filter",
      { id: "t", type: "github", events: ["push"], filter: { repo: "a/b" }, member: "m", task },
    ],
    [
      "triggers.0.enabled",
      { id: "t", type: "cron", schedule: "* * * * *", member: "m", task, enabled: "no" },
    ],
    [
      "triggers.0.timeout_minutes",
      { id: "t", type: "cron", schedule: "* * * * *", member: "m", task, timeout_minutes: 0 },
    ],
    ["triggers.0.member", { id: "t", type: "cron", schedule: "* * * * *", task }],
    [
      "triggers.0.id",
      { id: "Sales Morning", type: "cron", schedule: "* * * * *", member: "m", task },
    ],
    // on_hold_resolved の目的とスレッドは固定（6.6）なので、書いても効かないものは書かせない
    ["triggers.0", { id: "t", type: "on_hold_resolved", member: "m", task }],
    ["triggers.0", { id: "t", type: "on_hold_resolved", member: "m", thread: "x" }],
  ])("6.10 E-013：%s", (path, trigger) => {
    expectE013("triggers.yaml", { triggers: [trigger] }, path);
  });

  it("6.10 E-013：type の選択肢を示す（manual などは設定に書かない）", () => {
    const issue = expectE013(
      "triggers.yaml",
      { triggers: [{ id: "t", type: "manual", member: "m" }] },
      "triggers.0.type",
    );
    expect(issue.message).toContain("cron、github、on_hold_resolved");
  });
});

// 6.8 mcp_servers.yaml
describe("6.8 mcp_servers.yaml", () => {
  it("6.8：設計書の例を読み、secret の既定は null", () => {
    const c = ok("mcp_servers.yaml", {
      servers: {
        notion: { url: "https://mcp.notion.com/mcp", secret: "notion" },
        local: { url: "http://127.0.0.1:3000/mcp" },
      },
    });
    expect(c.servers.notion).toEqual({ url: "https://mcp.notion.com/mcp", secret: "notion" });
    expect(c.servers.local).toEqual({ url: "http://127.0.0.1:3000/mcp", secret: null });
  });

  it.each([
    ["servers.notion.url", { url: "http://mcp.notion.com/mcp" }],
    ["servers.notion.url", { url: "mcp.notion.com" }],
    ["servers.notion", { url: "https://mcp.notion.com/mcp", token: "x" }],
  ])("6.10 E-013：%s（資格を載せる通信なので、外へは https だけ）", (path, server) => {
    expectE013("mcp_servers.yaml", { servers: { notion: server } }, path);
  });

  it("6.8・D-216：設計書の例の手元の MCP サーバー（npm）を読み、書いていないキーは既定にする", () => {
    const c = ok("mcp_servers.yaml", {
      servers: {
        "github-local": {
          npm: "@modelcontextprotocol/server-github@2025.4.8",
          bin: "mcp-server-github",
          args: [],
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: { secret_of: "github" }, LOG_LEVEL: "info" },
          services: ["github"],
          sha256: "a".repeat(64),
        },
        plain: { npm: "some-mcp@1.0.0-beta.2" },
      },
    });
    expect(c.servers["github-local"]).toEqual({
      npm: "@modelcontextprotocol/server-github@2025.4.8",
      bin: "mcp-server-github",
      args: [],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: { secret_of: "github" }, LOG_LEVEL: "info" },
      services: ["github"],
      sha256: "a".repeat(64),
    });
    expect(c.servers.plain).toEqual({
      npm: "some-mcp@1.0.0-beta.2",
      bin: null,
      args: [],
      env: {},
      services: [],
      sha256: null,
    });
  });

  it.each([
    ["servers.x", { url: "https://a.example/mcp", npm: "a@1.0.0" }, "url と npm"],
    ["servers.x", {}, "どちらもない"],
    ["servers.x", { npm: "a@1.0.0", secret: "a" }, "npm の項目に secret"],
    ["servers.x", { url: "https://a.example/mcp", services: ["web"] }, "url の項目に services"],
    ["servers.x", { url: "https://a.example/mcp", sha256: "a".repeat(64) }, "url の項目に sha256"],
    ["servers.x.npm", { npm: "a@^1.0.0" }, "版の範囲"],
    ["servers.x.npm", { npm: "a@latest" }, "タグ"],
    ["servers.x.npm", { npm: "a" }, "版なし"],
    ["servers.x.npm", { npm: "-a@1.0.0" }, "オプションに見える名前"],
    ["servers.x.npm", { npm: "a@1.0.0+build" }, "ビルドの印"],
    ["servers.x.npm", { npm: "git+https://example.com/a.git" }, "git の URL"],
    ["servers.x.bin", { npm: "a@1.0.0", bin: "../evil" }, "bin のパス"],
    [
      "servers.x.args",
      { npm: "a@1.0.0", args: Array.from({ length: 33 }, () => "x") },
      "引数が多すぎる",
    ],
    ["servers.x.args.0", { npm: "a@1.0.0", args: [`a${String.fromCharCode(10)}b`] }, "引数の改行"],
    ["servers.x.env.PATH", { npm: "a@1.0.0", env: { PATH: "/tmp" } }, "箱が使う名前"],
    ["servers.x.env.HTTPS_PROXY", { npm: "a@1.0.0", env: { HTTPS_PROXY: "http://x" } }, "プロキシ"],
    [
      "servers.x.env.NODE_OPTIONS",
      { npm: "a@1.0.0", env: { NODE_OPTIONS: "-r x" } },
      "NODE_OPTIONS",
    ],
    ["servers.x.env.AICOOP_X", { npm: "a@1.0.0", env: { AICOOP_X: "1" } }, "AICOOP_ で始まる"],
    ["servers.x.env.lower", { npm: "a@1.0.0", env: { lower: "1" } }, "小文字の名前"],
    ["servers.x.env.A", { npm: "a@1.0.0", env: { A: `a${String.fromCharCode(10)}b` } }, "値の改行"],
    [
      "servers.x.env.A",
      { npm: "a@1.0.0", env: { A: { secret_of: "github", x: 1 } } },
      "知らないキー",
    ],
    ["servers.x.sha256", { npm: "a@1.0.0", sha256: "A".repeat(64) }, "大文字のハッシュ"],
    ["servers.x.services.0", { npm: "a@1.0.0", services: ["Web"] }, "サービスの ID の形"],
  ])("6.10 E-013・D-216・D-217：%s（%s）", (path, server, _what) => {
    expectE013("mcp_servers.yaml", { servers: { x: server } }, path);
  });

  it.each([
    "LD_AUDIT",
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "NODE_REPL_EXTERNAL_MODULE",
    "NPM_CONFIG_REGISTRY",
    "GIT_SSH_COMMAND",
    "GIT_DIR",
    "SSH_AUTH_SOCK",
    "OPENSSL_CONF",
    "OPENSSL_MODULES",
    "SSL_CERT_DIR",
    "XDG_CONFIG_HOME",
    "LC_ALL",
    "CLAUDE_CONFIG_DIR",
    "SRT_DEBUG",
    "TMP",
    "TEMP",
    "LANGUAGE",
    "SHELL",
    "ENV",
    "BASH_ENV",
    "IFS",
    "PWD",
    "USER",
    "LOGNAME",
    "CURL_CA_BUNDLE",
    "_UNDERSCORE",
  ])(
    "6.10 E-013・D-217 の5：箱・Node.js・npm・git・動的リンカー・TLS の動きを変えうる名前 %s は書けない",
    (name) => {
      expectE013(
        "mcp_servers.yaml",
        { servers: { x: { npm: "a@1.0.0", env: { [name]: "1" } } } },
        `servers.x.env.${name}`,
      );
    },
  );

  it.each([
    "GITHUB_PERSONAL_ACCESS_TOKEN",
    "NOTION_TOKEN",
    "LOG_LEVEL",
    "API_BASE_URL",
    "NODEJS_X",
    "GITHUB_TOKEN",
  ])("D-217 の5：サーバーの名前 %s は書ける", (name) => {
    const c = ok("mcp_servers.yaml", { servers: { x: { npm: "a@1.0.0", env: { [name]: "1" } } } });
    expect(c.servers.x).toMatchObject({ env: { [name]: "1" } });
  });
});

// 6.11 plugins.yaml
describe("6.11 plugins.yaml（D-218）", () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";

  it("6.11：設計書の例を読み、plugin は任意・sha256 の既定は null", () => {
    const c = ok("plugins.yaml", {
      plugins: {
        "code-review": {
          git: "https://github.com/anthropics/claude-code.git",
          commit,
          plugin: "code-review",
          sha256: "b".repeat(64),
        },
        other: { git: "https://example.com/m.git", commit },
      },
    });
    expect(c.plugins["code-review"]?.sha256).toBe("b".repeat(64));
    expect(c.plugins.other).toEqual({ git: "https://example.com/m.git", commit, sha256: null });
  });

  it("6.11：plugins.yaml が空なら、プラグインはない", () => {
    expect(ok("plugins.yaml", {}).plugins).toEqual({});
  });

  it.each([
    ["plugins.p.git", { git: "http://example.com/m.git", commit }, "http"],
    ["plugins.p.git", { git: "https://u:p@example.com/m.git", commit }, "ユーザー名とパスワード"],
    ["plugins.p.git", { git: "https://example.com/m.git?x=1", commit }, "クエリ"],
    ["plugins.p.git", { git: "ssh://git@example.com/m.git", commit }, "ssh"],
    ["plugins.p.git", { git: "https://127.0.0.1/m.git", commit }, "ループバック"],
    ["plugins.p.commit", { git: "https://example.com/m.git", commit: "0123456" }, "短いコミット"],
    [
      "plugins.p.commit",
      { git: "https://example.com/m.git", commit: commit.toUpperCase() },
      "大文字",
    ],
    ["plugins.p.plugin", { git: "https://example.com/m.git", commit, plugin: "../x" }, "名前の形"],
    ["plugins.p", { git: "https://example.com/m.git", commit, ref: "main" }, "知らないキー"],
  ])("6.10 E-013：%s（%s）", (path, plugin, _what) => {
    expectE013("plugins.yaml", { plugins: { p: plugin } }, path);
  });

  it("6.10 E-013：プラグインの ID の形が違う", () => {
    const found = issues("plugins.yaml", {
      plugins: { "Bad ID": { git: "https://example.com/m.git", commit } },
    });
    expect(found.map((i) => i.code)).toEqual(["E-013"]);
  });
});

// 6.9 host_tools.yaml
describe("6.9 host_tools.yaml", () => {
  const comfyui = {
    start: ["~/ComfyUI/.venv/bin/python", "main.py", "--listen", "127.0.0.1", "--port", "8188"],
    cwd: "~/ComfyUI",
    health: "http://127.0.0.1:8188/system_stats",
    stop: "SIGTERM",
    start_timeout_seconds: 120,
    custom_nodes_dir: "~/ComfyUI/custom_nodes",
    allowed_custom_nodes: [],
    presets_dir: "~/.aicoop/host_tools/comfyui/presets",
  };

  it("6.9：設計書の例を読める", () => {
    expect(ok("host_tools.yaml", { tools: { comfyui } }).tools.comfyui?.start?.[0]).toBe(
      "~/ComfyUI/.venv/bin/python",
    );
  });

  it("6.9：host_tools.yaml が空なら、ホストの道具はない", () => {
    expect(ok("host_tools.yaml", {}).tools).toEqual({});
  });

  it.each([
    ["tools", { tools: { comfyui, a1111: comfyui } }],
    [
      "tools.comfyui.health",
      { tools: { comfyui: { ...comfyui, health: "http://192.168.0.5:8188/" } } },
    ],
    ["tools.comfyui.stop", { tools: { comfyui: { ...comfyui, stop: "SIGHUP" } } }],
    ["tools.comfyui.start", { tools: { comfyui: { ...comfyui, start: [] } } }],
    [
      "tools.comfyui.start_timeout_seconds",
      { tools: { comfyui: { ...comfyui, start_timeout_seconds: 0 } } },
    ],
  ])("6.10 E-013：%s", (path, input) => {
    expectE013("host_tools.yaml", input, path);
  });

  it("D-57：runs_on を書かなければ local（今までどおり。~/ のパスも書ける）", () => {
    expect(ok("host_tools.yaml", { tools: { comfyui } }).tools.comfyui?.runs_on).toBe("local");
  });

  it.each([
    ["start", { start: undefined }],
    ["cwd", { cwd: undefined }],
  ])("6.10 E-013：runs_on: local では %s が要る", (path, over) => {
    expectE013(
      "host_tools.yaml",
      { tools: { comfyui: { ...comfyui, ...over } } },
      `tools.comfyui.${path}`,
    );
  });

  const windows = {
    runs_on: "windows",
    health: "http://127.0.0.1:8188/system_stats",
    custom_nodes_dir: "C:\\ComfyUI_windows_portable\\ComfyUI\\custom_nodes",
  };

  it("6.9・D-58：runs_on: windows の例を読める（start・cwd は書かない）", () => {
    const tool = ok("host_tools.yaml", { tools: { comfyui: windows } }).tools.comfyui;
    expect(tool?.runs_on).toBe("windows");
    expect(tool?.start).toBeUndefined();
    expect(tool?.custom_nodes_dir).toBe("C:\\ComfyUI_windows_portable\\ComfyUI\\custom_nodes");
  });

  it("D-58：custom_nodes_dir はドライブの直下・小文字のドライブも書ける", () => {
    for (const dir of ["d:\\", "C:\\Program Files\\ComfyUI\\custom_nodes"]) {
      ok("host_tools.yaml", { tools: { comfyui: { ...windows, custom_nodes_dir: dir } } });
    }
  });

  it.each([
    ["start", { start: ["C:\\py\\python.exe", "main.py"] }, "aicoop は起動しない"],
    ["cwd", { cwd: "C:\\ComfyUI" }, "aicoop は起動しない"],
    ["stop", { stop: "SIGTERM" }, "aicoop は止めない"],
    ["start_timeout_seconds", { start_timeout_seconds: 60 }, "aicoop は起動しない"],
    ["custom_nodes_dir", { custom_nodes_dir: "/mnt/c/ComfyUI/custom_nodes" }, "WSL のパス"],
    ["custom_nodes_dir", { custom_nodes_dir: "~/ComfyUI/custom_nodes" }, "~"],
    ["custom_nodes_dir", { custom_nodes_dir: "custom_nodes" }, "相対パス"],
    ["custom_nodes_dir", { custom_nodes_dir: "C:/ComfyUI/custom_nodes" }, "/ の区切り"],
    ["custom_nodes_dir", { custom_nodes_dir: "C:\\ComfyUI\\..\\x" }, ".."],
    ["custom_nodes_dir", { custom_nodes_dir: "C:\\.\\x" }, "."],
    ["custom_nodes_dir", { custom_nodes_dir: "\\\\server\\share\\x" }, "UNC"],
    ["custom_nodes_dir", { custom_nodes_dir: "\\\\?\\C:\\x" }, "\\\\?\\"],
    ["custom_nodes_dir", { custom_nodes_dir: "C:custom_nodes" }, "ドライブの相対パス"],
    ["custom_nodes_dir", { custom_nodes_dir: "C:\\ComfyUI\\" }, "末尾の \\"],
    ["custom_nodes_dir", { custom_nodes_dir: "C:\\Comfy\\\\UI" }, "続いた \\"],
    ["custom_nodes_dir", { custom_nodes_dir: "C:\\Comfy|UI" }, "使えない文字"],
    ["custom_nodes_dir", { custom_nodes_dir: 'C:\\Comfy"UI' }, "引用符"],
    ["custom_nodes_dir", { custom_nodes_dir: "C:\\ComfyUI." }, "末尾の ."],
    ["custom_nodes_dir", { custom_nodes_dir: "C:\\Comfy\tUI" }, "制御文字"],
    ["custom_nodes_dir", { custom_nodes_dir: undefined }, "必須"],
    ["health", { health: "http://localhost:8188/system_stats" }, "localhost（127.0.0.1 だけ）"],
    ["health", { health: "http://[::1]:8188/system_stats" }, "::1"],
    ["runs_on", { runs_on: "wsl" }, "知らない値"],
  ])("6.10 E-013・D-58 の拒否：%s に %j", (path, over, _why) => {
    expectE013(
      "host_tools.yaml",
      { tools: { comfyui: { ...windows, ...over } } },
      `tools.comfyui.${path}`,
    );
  });
});
