import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type CompanyConfig,
  loadConfig,
  newId,
  parseServiceYaml,
  serviceEntryOf,
  serviceYamlFrom,
} from "@aicoop/shared";
import {
  type CreateConfigChangeResponse,
  SERVICE_TEMPLATES,
  type ServiceEntryInput,
} from "@aicoop/shared/api";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApprovalFailure } from "../approvals/errors.ts";
import { createGrant, transitionGrant } from "../db/grants.ts";
import { createHold, transitionHold } from "../db/holds.ts";
import type { StateDb } from "../db/open.ts";
import { setSecret } from "../secrets/store.ts";
import type { ConfigChangeInput } from "../settings/service.ts";
import {
  COMFYUI_SERVICE,
  type CompanyFiles,
  DEFAULT_GROUPS,
  DEFAULT_MEMBERS,
  DEFAULT_ROLES,
  LAN_LLM_SERVICE,
  LOCAL_API_FILES,
  loadTestCompany,
  type Yaml,
} from "../testing/company-config.ts";
import { type FakeClock, memoryDb, type TempDir, tempDir } from "../testing/state-db.ts";
import { createServicesService } from "./service.ts";

/** テストのためだけの鍵（本物ではない） */
const KEY = "sk-lan-TESTKEY-0123456789";

let tmp: TempDir;
let home: string;
let secretsPath: string;
let config: CompanyConfig;
let proposed: ConfigChangeInput[][];
let db: StateDb;
let clock: FakeClock;

function load(files: CompanyFiles): void {
  config = loadTestCompany(home, files);
}

function service() {
  return createServicesService({
    config: () => config,
    db,
    secretsPath,
    settings: {
      proposeConfigChange(changes): CreateConfigChangeResponse {
        proposed.push([...changes]);
        return {
          id: "cc_test",
          summary: { files: [] },
          warnings: [],
          expires_at: "2026-12-08T00:10:00.000Z",
        };
      },
    },
    logger: pino({ level: "silent" }),
  });
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** 変更の中身を重ねて、本物の読み込みで検証する（設定の画面が変更を作るときと同じ） */
function loadWith(path: string, content: string | null) {
  return loadConfig(home, {
    userHome: dirname(home),
    checkSecretsMode: false,
    now: new Date("2026-11-28T00:00:00.000Z"),
    ...(content === null
      ? { removed: new Set([path]) }
      : { overrides: new Map([[path, content]]) }),
  });
}

/** 断られ、変更を作らないこと */
function expectRefused(body: unknown, status: number): ApprovalFailure {
  let caught: unknown;
  try {
    service().createChange(body);
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(ApprovalFailure);
  expect((caught as ApprovalFailure).status, JSON.stringify(body)).toBe(status);
  expect(proposed).toEqual([]);
  return caught as ApprovalFailure;
}

const NEW_API: ServiceEntryInput = {
  name: "画像の検品",
  hosts: ["192.168.1.30"],
  port: 9000,
  scheme: "http",
  network: "local",
  operations: {
    "check.run": { access: "write", match: [{ method: ["POST"], path: "/check" }] },
    "result.read": { access: "read", match: [{ method: ["GET"], path: "/result/*" }] },
  },
};

/** 役職・部署が使っていないサービス（ファイルに書く形） */
const INSPECT_SERVICE = {
  id: "inspect",
  hosts: ["192.168.1.30"],
  port: 9000,
  scheme: "http",
  network: "local",
  operations: {
    "check.run": { access: "write", match: [{ method: "POST", path: "/check" }] },
  },
};

beforeEach(() => {
  tmp = tempDir();
  home = join(tmp.path, ".aicoop");
  secretsPath = join(home, "secrets.json");
  proposed = [];
  ({ db, clock } = memoryDb("2026-12-08T00:00:00.000Z"));
  load({
    ...LOCAL_API_FILES,
    services: { comfyui: COMFYUI_SERVICE, lanllm: LAN_LLM_SERVICE },
  });
});

afterEach(() => {
  tmp.cleanup();
});

describe("5.14 の4の8・D-268：サービスの一覧", () => {
  it("組み込みとオーナーの定義を ID の順に並べ、使っている役職・部署と、ひな形を返す", () => {
    const list = service().list();
    expect(list.services.map((s) => s.id)).toEqual([
      "comfyui",
      "fred",
      "github",
      "gmail",
      "kaggle",
      "lanllm",
      "web",
    ]);
    expect(list.templates).toEqual(SERVICE_TEMPLATES);
    const comfy = list.services.find((s) => s.id === "comfyui");
    expect(comfy).toMatchObject({
      name: "ComfyUI",
      builtin: false,
      file: "services/comfyui.yaml",
      editable: true,
      not_editable_reason: null,
      hosts: ["127.0.0.1"],
      port: 8188,
      scheme: "http",
      network: "local",
      secret: null,
      used_by: {
        roles: [{ id: "designer", name: "画像担当" }],
        groups: [{ id: "design", name: "デザイン部" }],
      },
    });
    expect(comfy?.operations.map((o) => [o.name, o.access])).toEqual([
      ["history.read", "read"],
      ["prompt.queue", "write"],
    ]);
    // フォームに入れる形（ファイルにして読み直すと同じ定義になる）
    const def = config.services.find((s) => s.id === "comfyui");
    if (def === undefined) throw new Error("comfyui がない");
    expect(comfy?.entry).toEqual(serviceEntryOf(def));
  });

  it("D-268 の3：組み込み（上書きしていない）は、フォームで変えない", () => {
    const list = service().list();
    for (const id of ["fred", "github", "gmail", "kaggle", "web"]) {
      const view = list.services.find((s) => s.id === id);
      expect(view, id).toMatchObject({ builtin: true, file: null, editable: false, entry: null });
      expect(view?.not_editable_reason).toContain("組み込み");
    }
  });

  it("鍵の状態：資格がない・static_token・種類の違う資格・gh のログイン。中身は返さない", () => {
    const lanllm = () =>
      service()
        .list()
        .services.find((s) => s.id === "lanllm")?.secret;
    expect(lanllm()).toEqual({
      id: "lanllm",
      env: "LANLLM_KEY",
      kind: "static_token",
      header: "authorization",
      query: null,
      state: "missing",
    });
    setSecret(secretsPath, "lanllm", "google_oauth", {
      client_id: "c",
      client_secret: "s",
      refresh_token: "r",
    });
    expect(lanllm()?.state).toBe("wrong_kind");
    setSecret(secretsPath, "lanllm", "static_token", { token: KEY });
    expect(lanllm()?.state).toBe("ok");
    expect(JSON.stringify(service().list())).not.toContain(KEY);
    // 組み込みの github は gh_cli（資格がなければ gh のログインを使う）
    expect(
      service()
        .list()
        .services.find((s) => s.id === "github")?.secret?.state,
    ).toBe("gh_login");
  });

  it("D-367：fred の鍵は資格の ID fred-api-key で引き、クエリの名前を返す（サービスの ID の資格は見ない）", () => {
    const fred = () =>
      service()
        .list()
        .services.find((s) => s.id === "fred")?.secret;
    expect(fred()).toEqual({
      id: "fred-api-key",
      env: "FRED_API_KEY",
      kind: "static_token",
      header: null,
      query: "api_key",
      state: "missing",
    });
    // 拒否側：サービスの ID（fred）で登録したものは、fred の鍵ではない
    setSecret(secretsPath, "fred", "static_token", { token: KEY });
    expect(fred()?.state).toBe("missing");
    setSecret(secretsPath, "fred-api-key", "google_oauth", {
      client_id: "c",
      client_secret: "s",
      refresh_token: "r",
    });
    expect(fred()?.state).toBe("wrong_kind");
    setSecret(secretsPath, "fred-api-key", "static_token", { token: KEY });
    expect(fred()?.state).toBe("ok");
    expect(JSON.stringify(service().list())).not.toContain(KEY);
  });

  it("D-268 の3：ファイルの名前が ID と違う定義・組み込みを上書きする定義・フォームで書けない項目のある定義は、変えない", () => {
    // github を上書きするので、github の操作を使わない会社にする
    load({
      groups: { sales: DEFAULT_GROUPS.sales as Yaml },
      roles: { researcher: DEFAULT_ROLES.researcher as Yaml },
      members: { "sales-researcher": DEFAULT_MEMBERS["sales-researcher"] as Yaml },
      services: {
        image: COMFYUI_SERVICE,
        github: {
          id: "github",
          hosts: ["api.github.com"],
          secret: { env: "GH_TOKEN", kind: "static_token", header: "authorization" },
          operations: {
            "repo.read": { access: "read", match: [{ method: "GET", path: "/repos/**" }] },
            "git.push": { access: "write", match: [{ method: "POST", path: "/git/**" }] },
            "pr.create": { access: "write", match: [{ method: "POST", path: "/pulls" }] },
          },
        },
        acme: {
          id: "acme",
          hosts: ["api.acme.example"],
          params: { org: 1 },
          operations: {
            "issue.read": {
              access: "read",
              match: [{ method: "GET", path: "/orgs/{org}/issues" }],
            },
          },
        },
      },
    });
    const list = service().list();
    const view = (id: string) => list.services.find((s) => s.id === id);
    expect(view("comfyui")).toMatchObject({
      file: "services/image.yaml",
      editable: false,
      entry: null,
    });
    expect(view("comfyui")?.not_editable_reason).toContain("services/image.yaml");
    expect(view("github")).toMatchObject({
      builtin: true,
      file: "services/github.yaml",
      editable: false,
    });
    expect(view("acme")).toMatchObject({
      file: "services/acme.yaml",
      editable: false,
      entry: null,
    });
    expect(view("acme")?.not_editable_reason).toContain("params");
  });
});

describe("D-268 の1・2：足す・変える（services/<ID>.yaml を丸ごと書く設定の変更。署名を待つ）", () => {
  it("足す：新しいファイル（base_sha256 は null）に、フォームの入力どおりの定義を書く。ほかの設定と重ねて検証が通る", () => {
    const res = service().createChange({ op: "upsert", id: "inspect", entry: NEW_API });
    expect(res.id).toBe("cc_test");
    const [change] = proposed.at(-1) ?? [];
    expect(change).toMatchObject({ path: "services/inspect.yaml", base_sha256: null });
    expect(change?.content).toBe(serviceYamlFrom("inspect", NEW_API));
    const parsed = parseServiceYaml(change?.content ?? "", "services/inspect.yaml");
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    expect(serviceEntryOf(parsed.value)).toEqual({
      ...NEW_API,
      operations: {
        "check.run": { ...NEW_API.operations["check.run"], tags: [] },
        "result.read": { ...NEW_API.operations["result.read"], tags: [] },
      },
    });
    const loaded = loadWith("services/inspect.yaml", change?.content ?? null);
    expect(loaded.ok, JSON.stringify(loaded.ok ? [] : loaded.issues)).toBe(true);
  });

  it("D-273：ひな形をそのまま足せる（ID はひな形の ID）", () => {
    load({ groups: DEFAULT_GROUPS, roles: DEFAULT_ROLES, members: DEFAULT_MEMBERS, services: {} });
    for (const template of SERVICE_TEMPLATES) {
      proposed = [];
      service().createChange({ op: "upsert", id: template.id, entry: template.entry });
      const [change] = proposed.at(-1) ?? [];
      expect(change?.path).toBe(`services/${template.id}.yaml`);
      const loaded = loadWith(change?.path ?? "", change?.content ?? null);
      expect(loaded.ok, JSON.stringify(loaded.ok ? [] : loaded.issues)).toBe(true);
    }
  });

  it("変える：いまのファイル（読み込んだときの SHA-256 を base_sha256 に）を丸ごと書き直す", () => {
    const def = config.services.find((s) => s.id === "comfyui");
    if (def === undefined) throw new Error("comfyui がない");
    const entry: ServiceEntryInput = { ...serviceEntryOf(def), name: "ComfyUI（2台目）" };
    service().createChange({ op: "upsert", id: "comfyui", entry });
    const [change] = proposed.at(-1) ?? [];
    expect(change).toMatchObject({
      path: "services/comfyui.yaml",
      base_sha256: sha256(join(home, "services", "comfyui.yaml")),
    });
    expect(change?.content).toContain("ComfyUI（2台目）");
    const loaded = loadWith("services/comfyui.yaml", change?.content ?? null);
    expect(loaded.ok, JSON.stringify(loaded.ok ? [] : loaded.issues)).toBe(true);
  });

  it("拒否側：組み込みと同じ ID（fred・github・gmail・kaggle・web）は、足すことも上書きすることもできない（422）", () => {
    for (const id of ["fred", "github", "gmail", "kaggle", "web"]) {
      const error = expectRefused({ op: "upsert", id, entry: NEW_API }, 422);
      expect(error.message).toContain("組み込み");
    }
  });

  it("拒否側：ファイルの名前が ID と違う定義・フォームで書けない項目のある定義は、変えない（422）", () => {
    load({
      ...LOCAL_API_FILES,
      services: {
        image: COMFYUI_SERVICE,
        lanllm: LAN_LLM_SERVICE,
        acme: {
          id: "acme",
          hosts: ["api.acme.example"],
          operations: {
            "issue.read": {
              access: "read",
              summary: "gmail_message",
              match: [{ method: "GET", path: "/issues" }],
            },
          },
        },
      },
    });
    expectRefused({ op: "upsert", id: "comfyui", entry: NEW_API }, 422);
    expect(expectRefused({ op: "upsert", id: "acme", entry: NEW_API }, 422).message).toContain(
      "summary",
    );
  });

  it("拒否側：services/<ID>.yaml に別のサービスの定義があるなら、その ID では足さない（422）", () => {
    // services/image.yaml に comfyui があるので、image という ID のサービスは足せない
    load({ ...LOCAL_API_FILES, services: { image: COMFYUI_SERVICE, lanllm: LAN_LLM_SERVICE } });
    const error = expectRefused({ op: "upsert", id: "image", entry: NEW_API }, 422);
    expect(error.message).toContain("comfyui");
  });

  const invalid: [string, unknown][] = [
    ["本文がオブジェクトでない", "x"],
    ["ID の形が違う", { op: "upsert", id: "Comfy_UI", entry: NEW_API }],
    ["ID が長すぎる", { op: "upsert", id: "a".repeat(41), entry: NEW_API }],
    ["op が知らない", { op: "replace", id: "inspect", entry: NEW_API }],
    ["本文に知らないキー", { op: "upsert", id: "inspect", entry: NEW_API, file: "x.yaml" }],
    [
      "entry に知らないキー（params）",
      { op: "upsert", id: "inspect", entry: { ...NEW_API, params: { a: 1 } } },
    ],
    ["entry がない", { op: "upsert", id: "inspect" }],
    [
      "鍵の kind を書く",
      {
        op: "upsert",
        id: "inspect",
        entry: { ...NEW_API, secret: { env: "K", header: "authorization", kind: "github_app" } },
      },
    ],
    [
      "hosts に *",
      {
        op: "upsert",
        id: "inspect",
        entry: { ...NEW_API, hosts: ["*"], network: undefined, port: undefined },
      },
    ],
    [
      "network: local で port がない",
      { op: "upsert", id: "inspect", entry: { ...NEW_API, port: undefined } },
    ],
    ["消すのに entry を書く", { op: "remove", id: "comfyui", entry: NEW_API }],
  ];
  for (const [what, body] of invalid) {
    it(`拒否側：${what} は 400 で、変更を作らない`, () => {
      expectRefused(body, 400);
    });
  }
});

describe("D-268 の4：消す", () => {
  it("使っている役職・部署がなければ、ファイルを消す変更を作る（読み込んだときの SHA-256 で）。消したあとも検証が通る", () => {
    load({
      ...LOCAL_API_FILES,
      services: { comfyui: COMFYUI_SERVICE, lanllm: LAN_LLM_SERVICE, inspect: INSPECT_SERVICE },
    });
    service().createChange({ op: "remove", id: "inspect" });
    expect(proposed).toEqual([
      [
        {
          path: "services/inspect.yaml",
          content: null,
          base_sha256: sha256(join(home, "services", "inspect.yaml")),
        },
      ],
    ]);
    const loaded = loadWith("services/inspect.yaml", null);
    expect(loaded.ok, JSON.stringify(loaded.ok ? [] : loaded.issues)).toBe(true);
  });

  it("拒否側：役職の許可・部署の上限が使っているなら、使っているものを出して断る（422）", () => {
    load({
      ...LOCAL_API_FILES,
      roles: {
        ...DEFAULT_ROLES,
        designer: { name: "画像担当", allow: [{ op: "comfyui.history.read" }] },
      },
      services: { comfyui: COMFYUI_SERVICE, lanllm: LAN_LLM_SERVICE },
    });
    const error = expectRefused({ op: "remove", id: "comfyui" }, 422);
    expect(error.message).toContain("画像担当");
    expect(error.message).toContain("デザイン部");
  });

  it("拒否側：ない ID は 404、組み込みは 422", () => {
    expectRefused({ op: "remove", id: "nothing" }, 404);
    expectRefused({ op: "remove", id: "web" }, 422);
  });

  describe("D-268 の4：そのサービスの操作の保留・一時権限が残っているあいだも消さない", () => {
    beforeEach(() => {
      load({
        ...LOCAL_API_FILES,
        services: { comfyui: COMFYUI_SERVICE, lanllm: LAN_LLM_SERVICE, inspect: INSPECT_SERVICE },
      });
    });
    const hold = () =>
      createHold(db, {
        id: newId("hold", db.now().getTime()),
        runId: newId("run"),
        taskId: newId("task"),
        memberId: "design-image",
        groupId: "design",
        thread: "task-x",
        service: "inspect",
        operation: "check.run",
        params: {},
        requestPath: join(home, "state", "holds", "x.bin"),
        requestBytes: 2,
        summary: { kind: "default" },
        status: "pending_owner",
        expiresAt: "2026-12-09T00:00:00.000Z",
      });
    const grant = () =>
      createGrant(db, {
        memberId: "design-image",
        service: "inspect",
        operation: "check.run",
        params: {},
        mode: "hold",
        reason: "検品する",
        durationHours: 24,
        status: "pending_owner",
      });
    const OWNER = "owner:test" as const;

    it("拒否側：決まっていない保留があれば、その保留を出して断る（422）", () => {
      const h = hold();
      const error = expectRefused({ op: "remove", id: "inspect" }, 422);
      expect(error.message).toContain(h.id);
      expect(error.message).toContain("却下");
    });

    it("拒否側：承認されて再送を待つ保留があっても断る", () => {
      const h = hold();
      transitionHold(db, h.id, {
        from: ["pending_owner"],
        to: "approved",
        by: OWNER,
        actor: OWNER,
        decide: true,
      });
      expect(expectRefused({ op: "remove", id: "inspect" }, 422).message).toContain(h.id);
    });

    it("拒否側：申請中の一時権限・期限の来ていない有効な一時権限があれば断る", () => {
      const pending = grant();
      expect(expectRefused({ op: "remove", id: "inspect" }, 422).message).toContain(pending.id);
      transitionGrant(db, pending.id, {
        from: ["pending_owner"],
        to: "active",
        by: OWNER,
        actor: OWNER,
        decide: true,
        startsAt: "2026-12-08T00:00:00.000Z",
        expiresAt: "2026-12-09T00:00:00.000Z",
      });
      const error = expectRefused({ op: "remove", id: "inspect" }, 422);
      expect(error.message).toContain(pending.id);
      expect(error.message).toContain("期限が来てから");
    });

    it("結果の出た保留・却下した申請・期限の過ぎた一時権限は数えない（消す変更を作る）", () => {
      const h = hold();
      transitionHold(db, h.id, {
        from: ["pending_owner"],
        to: "rejected",
        by: OWNER,
        actor: OWNER,
        decide: true,
      });
      const rejected = grant();
      transitionGrant(db, rejected.id, {
        from: ["pending_owner"],
        to: "rejected",
        by: OWNER,
        actor: OWNER,
        decide: true,
      });
      const old = grant();
      transitionGrant(db, old.id, {
        from: ["pending_owner"],
        to: "active",
        by: OWNER,
        actor: OWNER,
        decide: true,
        startsAt: "2026-12-07T00:00:00.000Z",
        expiresAt: "2026-12-07T12:00:00.000Z",
      });
      // ほかのサービスの保留も数えない
      createHold(db, {
        id: newId("hold", db.now().getTime()),
        runId: newId("run"),
        taskId: newId("task"),
        memberId: "design-image",
        groupId: "design",
        thread: "task-x",
        service: "comfyui",
        operation: "prompt.queue",
        params: {},
        requestPath: join(home, "state", "holds", "y.bin"),
        requestBytes: 2,
        summary: { kind: "default" },
        status: "pending_owner",
        expiresAt: "2026-12-09T00:00:00.000Z",
      });
      clock.set("2026-12-08T01:00:00.000Z");
      service().createChange({ op: "remove", id: "inspect" });
      expect(proposed).toHaveLength(1);
    });
  });
});
