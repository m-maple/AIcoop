/**
 * 5.18・D-196〜D-198：部署の背景の割り当て（state.db の group_backgrounds）と、効く順・監査ログ・消えた部署の掃除。
 * API の道は api/routes/backgrounds.test.ts、CEO の道具と本物の daemon は daemon/backgrounds-acceptance.test.ts。
 */
import type { CompanyConfig } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import type { StateDb } from "../db/open.ts";
import { groupBackgrounds } from "../db/schema.ts";
import { CEO_FILES, loadTestCompany } from "../testing/company-config.ts";
import { memoryDb, type TempDir, tempDir } from "../testing/state-db.ts";
import { type BackgroundService, createBackgroundService } from "./service.ts";

let dir: TempDir;
let db: StateDb;
let config: CompanyConfig;
let service: BackgroundService;

beforeEach(() => {
  dir = tempDir();
  ({ db } = memoryDb());
  // 開発部 dev・営業部 sales・役員室 executives・CEO の部署 ceo
  config = loadTestCompany(dir.path, CEO_FILES);
  service = createBackgroundService({ db, config: () => config });
});
afterEach(() => {
  db.close();
  dir.cleanup();
});

function audits() {
  return listAuditLog(db)
    .filter((e) => e.kind === "background.set")
    .map((e) => ({ actor: e.actor, subject: e.subject, data: JSON.parse(e.data) as unknown }));
}

const rows = () => db.orm.select().from(groupBackgrounds).all();

describe("5.18 の2・D-196：一覧と効く順", () => {
  it("groups.yaml の部署（ceo・executives を含む）ごとに、だれも決めていなければ既定", () => {
    const view = service.view();
    expect(view.backgrounds.map((b) => b.id)).toEqual([
      "office",
      "dev",
      "sales",
      "boardroom",
      "studio",
      "library",
      "lounge",
    ]);
    expect(view.groups.map((g) => [g.group_id, g.background, g.source])).toEqual([
      ["dev", "dev", "default"],
      ["sales", "sales", "default"],
      ["executives", "boardroom", "default"],
      ["ceo", "office", "default"],
    ]);
    expect(view.groups.find((g) => g.group_id === "dev")).toEqual({
      group_id: "dev",
      group_name: "開発部",
      background: "dev",
      source: "default",
      owner: null,
      ceo: null,
      default: "dev",
    });
  });

  it("CEO の割り当ては承認なしで効き、オーナーの選択はそれより強い。「CEO に任せる」で CEO の割り当てに戻り、なければ既定", () => {
    const byCeo = service.set("ceo", "dev", "library", "member:ceo");
    expect(byCeo).toMatchObject({ ok: true, changed: true });
    expect(service.group("dev")).toMatchObject({ background: "library", source: "ceo" });

    service.set("owner", "dev", "lounge", "owner:cli");
    expect(service.group("dev")).toMatchObject({
      background: "lounge",
      source: "owner",
      owner: "lounge",
      ceo: "library",
    });

    // オーナーが選んだ部署では、CEO の割り当ては保存するが効かない（D-198 の3）
    const overridden = service.set("ceo", "dev", "studio", "member:ceo");
    expect(overridden).toMatchObject({ ok: true, changed: true });
    expect(service.group("dev")).toMatchObject({
      background: "lounge",
      source: "owner",
      ceo: "studio",
    });

    // CEO に任せる（オーナーの選択を消す）
    service.set("owner", "dev", null, "owner:cli");
    expect(service.group("dev")).toMatchObject({
      background: "studio",
      source: "ceo",
      owner: null,
    });
  });

  it("オーナーの選択だけを消して、CEO の割り当てもなければ行を消し、既定に戻る", () => {
    service.set("owner", "sales", "office", "owner:cli");
    expect(rows()).toHaveLength(1);
    service.set("owner", "sales", null, "owner:cli");
    expect(rows()).toEqual([]);
    expect(service.group("sales")).toMatchObject({ background: "sales", source: "default" });
  });

  it("部署 ceo（社長室・ホーム）と executives（役員室）にも割り当てられる", () => {
    service.set("owner", "ceo", "lounge", "owner:cli");
    service.set("ceo", "executives", "library", "member:ceo");
    expect(service.group("ceo")).toMatchObject({ background: "lounge", source: "owner" });
    expect(service.group("executives")).toMatchObject({ background: "library", source: "ceo" });
  });
});

describe("5.18 の受け入れ条件・D-196〜D-198：拒否", () => {
  it("拒否：groups.yaml にない部署は unknown_group で、何も残さない", () => {
    for (const id of ["marketing", "", "DEV", "../dev", "dev/x"]) {
      expect(service.set("owner", id, "office", "owner:cli")).toMatchObject({
        ok: false,
        reason: "unknown_group",
      });
      expect(service.set("ceo", id, "office", "member:ceo")).toMatchObject({
        ok: false,
        reason: "unknown_group",
      });
    }
    expect(rows()).toEqual([]);
    expect(audits()).toEqual([]);
  });

  it("拒否：一覧にない背景・形の違う値は unknown_background で、何も残さない", () => {
    for (const bad of ["beach", "Office", "", 3, {}, ["dev"], undefined]) {
      expect(service.set("owner", "dev", bad, "owner:cli")).toMatchObject({
        ok: false,
        reason: "unknown_background",
      });
      expect(service.set("ceo", "dev", bad, "member:ceo")).toMatchObject({
        ok: false,
        reason: "unknown_background",
      });
    }
    // CEO は「選択を消す」（null）を使えない（オーナーだけ）
    expect(service.set("ceo", "dev", null, "member:ceo")).toMatchObject({
      ok: false,
      reason: "unknown_background",
    });
    expect(rows()).toEqual([]);
    expect(audits()).toEqual([]);
  });

  it("拒否：部署の名前の大文字・小文字の違い・前後の空白は別の部署として断る", () => {
    expect(service.set("owner", " dev", "office", "owner:cli")).toMatchObject({ ok: false });
    expect(service.group("Dev")).toBeUndefined();
  });
});

describe("5.10 の3・D-197・D-198：監査ログ background.set", () => {
  it("変わったときに、決めた者の種類・新しい背景・前の背景・操作した者を書く。同じものを選び直したら書かない", () => {
    service.set("ceo", "dev", "library", "member:ceo");
    service.set("owner", "dev", "lounge", "owner:d_phone");
    service.set("owner", "dev", "lounge", "owner:d_phone");
    service.set("owner", "dev", null, "owner:local");
    expect(audits()).toEqual([
      {
        actor: "member:ceo",
        subject: "dev",
        data: { chooser: "ceo", background: "library", previous: null, by: "member:ceo" },
      },
      {
        actor: "owner:d_phone",
        subject: "dev",
        data: { chooser: "owner", background: "lounge", previous: null, by: "owner:d_phone" },
      },
      {
        actor: "owner:local",
        subject: "dev",
        data: { chooser: "owner", background: null, previous: "lounge", by: "owner:local" },
      },
    ]);
  });

  it("同じものを選び直したときは changed: false", () => {
    service.set("ceo", "sales", "studio", "member:ceo");
    expect(service.set("ceo", "sales", "studio", "member:ceo")).toMatchObject({
      ok: true,
      changed: false,
    });
  });
});

describe("5.18 の2・D-196 の5：部署が groups.yaml からなくなったら割り当てを消す", () => {
  it("prune：いまの groups.yaml にない部署の行を消し、消した部署を返す。同じ ID で作り直した部署は既定", () => {
    service.set("owner", "sales", "lounge", "owner:cli");
    service.set("ceo", "sales", "library", "member:ceo");
    service.set("ceo", "dev", "studio", "member:ceo");

    // 営業部を消した設定に読み直した
    const { sales: _removed, ...rest } = CEO_FILES.groups ?? {};
    config = loadTestCompany(dir.path, {
      ...CEO_FILES,
      groups: rest,
      members: Object.fromEntries(
        Object.entries(CEO_FILES.members ?? {}).filter(([, m]) => m.group !== "sales"),
      ),
    });
    expect(service.prune()).toEqual(["sales"]);
    expect(rows().map((r) => r.groupId)).toEqual(["dev"]);
    expect(service.view().groups.map((g) => g.group_id)).not.toContain("sales");

    // 同じ ID で作り直した
    config = loadTestCompany(dir.path, CEO_FILES);
    expect(service.group("sales")).toMatchObject({ background: "sales", source: "default" });
    expect(service.group("dev")).toMatchObject({ background: "studio", source: "ceo" });
  });

  it("消す部署がなければ何も変えない", () => {
    service.set("ceo", "dev", "studio", "member:ceo");
    expect(service.prune()).toEqual([]);
    expect(rows()).toHaveLength(1);
  });
});
