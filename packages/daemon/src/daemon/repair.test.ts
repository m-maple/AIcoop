/**
 * 修理モードの部品（D-135 の2・D-138）：会社の基本の読み方と、E-008 を直すこと。
 */
import { chmodSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../testing/state-db.ts";
import { fixSecretsPermission, readRepairBasics } from "./repair.ts";

const dirs: Array<{ cleanup(): void }> = [];
afterEach(() => {
  for (const d of dirs.splice(0)) d.cleanup();
});

function home(aicoopYaml?: string): string {
  const dir = tempDir();
  dirs.push(dir);
  if (aicoopYaml !== undefined) writeFileSync(join(dir.path, "aicoop.yaml"), aicoopYaml);
  return dir.path;
}

const ID = "c_01JQ0000000000000000000001";

describe("D-135 の2：修理モードの会社の基本", () => {
  it("型に合う項目は aicoop.yaml から読む（ほかの項目に誤りがあっても）", () => {
    const basics = readRepairBasics(
      home(
        `company:\n  id: "${ID}"\n  name: "テスト商会"\ntimezone: "UTC"\ndaemon:\n  port: 7171\n  max_concurrent_boxes: 999\napprover:\n  local_passkey: true\nnot_a_key: 1\n`,
      ),
    );
    expect(basics).toEqual({
      companyId: ID,
      companyName: "テスト商会",
      timezone: "UTC",
      port: 7171,
      localPasskey: true,
    });
  });

  it("書いていない approver は、6.2 の既定（パスキーなし）", () => {
    expect(readRepairBasics(home(`company:\n  id: "${ID}"\n  name: "x"\n`)).localPasskey).toBe(
      false,
    );
  });

  it("拒否側：aicoop.yaml がない・YAML として読めないときは、ポート 7070・Asia/Tokyo、ID とパスキーは分からない", () => {
    for (const h of [home(), home("company: [\n  : :\n"), home("- 1\n- 2\n")]) {
      expect(readRepairBasics(h)).toEqual({
        companyId: null,
        companyName: null,
        timezone: "Asia/Tokyo",
        port: 7070,
        localPasskey: null,
      });
    }
  });

  it("拒否側：型に合わない項目は使わない（ポート 99999・知らない時間帯・ID の形・文字列の true）", () => {
    const basics = readRepairBasics(
      home(
        `company:\n  id: "c_bad"\n  name: ""\ntimezone: "Mars/Olympus"\ndaemon:\n  port: 99999\napprover:\n  local_passkey: "true"\n`,
      ),
    );
    expect(basics).toEqual({
      companyId: null,
      companyName: null,
      timezone: "Asia/Tokyo",
      port: 7070,
      localPasskey: null,
    });
  });
});

describe("D-138：E-008 を直す（secrets.json を 0600 に）", () => {
  const posix = process.platform !== "win32";

  it.skipIf(!posix)("ふつうのファイルなら 0600 にし、前の権限を返す", () => {
    const h = home();
    const path = join(h, "secrets.json");
    writeFileSync(path, "{}\n");
    chmodSync(path, 0o644);
    expect(fixSecretsPermission(path)).toEqual({ ok: true, before: "0644" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it.skipIf(!posix)("拒否：シンボリックリンクなら、リンクの先の権限を変えない", () => {
    const h = home();
    const target = join(h, "elsewhere.json");
    writeFileSync(target, "{}\n");
    chmodSync(target, 0o644);
    const path = join(h, "secrets.json");
    symlinkSync(target, path);
    const result = fixSecretsPermission(path);
    expect(result.ok).toBe(false);
    expect(statSync(target).mode & 0o777).toBe(0o644);
  });

  it("拒否：ないときは直さない", () => {
    expect(fixSecretsPermission(join(home(), "secrets.json"), "linux").ok).toBe(false);
  });

  it("拒否：Windows では直さない（権限を確かめない）", () => {
    const h = home();
    const path = join(h, "secrets.json");
    writeFileSync(path, "{}\n");
    expect(fixSecretsPermission(path, "win32").ok).toBe(false);
  });
});
