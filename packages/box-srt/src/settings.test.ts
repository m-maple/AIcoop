import type { BoxSpec } from "@aicoop/shared";
import { describe, expect, it } from "vitest";
import { buildSrtSettings, gatewayAllowEntry, type SrtSettingsInput } from "./settings.ts";

const WORK = "/home/owner/.aicoop/data/groups/design/work";
const HOME = "/home/owner/.aicoop/data/members/design-image/home";
const ETC = "/home/owner/.aicoop/runtime/r_1/etc";
const TMP = "/home/owner/.aicoop/runtime/srt-abc/tmp";

function spec(over: Partial<BoxSpec> = {}): BoxSpec {
  return {
    groupId: "design",
    memberId: "design-image",
    runId: "r_1",
    kind: "srt",
    mounts: [
      { hostPath: WORK, guestPath: WORK, readOnly: false },
      { hostPath: HOME, guestPath: HOME, readOnly: false },
      { hostPath: ETC, guestPath: ETC, readOnly: true },
    ],
    env: {},
    secrets: [],
    network: {
      passthroughHosts: ["api.anthropic.com"],
      gatewayPort: 41234,
      onRequest: async () => ({ action: "forward" }),
    },
    ...over,
  };
}

function input(over: Partial<SrtSettingsInput> = {}): SrtSettingsInput {
  return {
    spec: spec(),
    denyRead: ["/home/owner/.aicoop", "/home/owner"],
    allowRead: ["/home/owner/.local/share/claude/versions"],
    tmpDir: TMP,
    proxyPort: 45678,
    ...over,
  };
}

describe("5.1.4：srt の箱のネットワーク", () => {
  it("許可リストは anthropic_passthrough_hosts と道具ゲート（127.0.0.1:<ポート>）だけ", () => {
    const settings = buildSrtSettings(input());
    expect(settings.network.allowedDomains).toEqual(["api.anthropic.com", "127.0.0.1:41234"]);
    expect(settings.network.deniedDomains).toEqual([]);
    // 箱の中から 127.0.0.1 の任意のポートや Unix ソケットへ直接つながせない
    expect(settings.network.allowLocalBinding).toBe(false);
    expect(settings.network.allowAllUnixSockets).toBe(false);
  });

  it("拒否：ワイルドカード・ポートつき・大文字・空の宛先は素通しにしない", () => {
    for (const host of ["*", "*.anthropic.com", "api.anthropic.com:443", "API.anthropic.com", ""]) {
      expect(() =>
        buildSrtSettings(
          input({
            spec: spec({
              network: { ...spec().network, passthroughHosts: [host] },
            }),
          }),
        ),
      ).toThrow(/宛先/);
    }
  });

  it("拒否：道具ゲートのポートが不正なら作らない", () => {
    for (const port of [0, -1, 65536, 1.5, Number.NaN]) {
      expect(() => gatewayAllowEntry(port)).toThrow(/ポート/);
    }
    expect(gatewayAllowEntry(7071)).toBe("127.0.0.1:7071");
  });
});

describe("5.1.7 の4・D-51：srt の箱のファイル", () => {
  it("書き込めるのは、作業フォルダ・ホーム・箱の一時フォルダだけ。読み取り専用のマウントは読めるだけ", () => {
    const settings = buildSrtSettings(input());
    expect(settings.filesystem.allowWrite).toEqual([WORK, HOME, TMP]);
    expect(settings.filesystem.allowWrite).not.toContain(ETC);
    expect(settings.filesystem.denyWrite).toEqual([]);
  });

  it("D-56：読み取りは / から禁止し（daemon.home とオーナーのホームも重ねて禁止）、読めるのはマウント・一時フォルダ・渡したフォルダだけ", () => {
    const settings = buildSrtSettings(input());
    expect(settings.filesystem.denyRead).toEqual(["/", "/home/owner/.aicoop", "/home/owner"]);
    expect(settings.filesystem.allowRead).toEqual([
      WORK,
      HOME,
      ETC,
      TMP,
      "/home/owner/.local/share/claude/versions",
    ]);
  });

  it("入れ子の名前空間・弱い入れ子の箱は使わない", () => {
    const settings = buildSrtSettings(input());
    expect(settings.allowNestedUserNamespaces).toBe(false);
    expect(settings.enableWeakerNestedSandbox).toBe(false);
  });

  it("拒否：ホストと箱の中で違うパスのマウントは作らない（srt はパスを付け替えられない）", () => {
    expect(() =>
      buildSrtSettings(
        input({
          spec: spec({ mounts: [{ hostPath: WORK, guestPath: "/work", readOnly: false }] }),
        }),
      ),
    ).toThrow(/同じパス/);
  });

  it("拒否：相対パス・..・~・ワイルドカード・改行を含むパスは使わない（srt がパターンとして読むので）", () => {
    for (const bad of [
      "work",
      "/home/owner/../root",
      "/home/owner/./x",
      "~/x",
      "/home/owner/*",
      "/home/owner/a?b",
      "/home/owner/[x]",
      "/home/owner/a\nb",
      "/home/owner/x/",
      "",
    ]) {
      expect(() =>
        buildSrtSettings(
          input({ spec: spec({ mounts: [{ hostPath: bad, guestPath: bad, readOnly: false }] }) }),
        ),
      ).toThrow(/パス/);
      expect(() => buildSrtSettings(input({ denyRead: [bad] }))).toThrow(/パス/);
      expect(() => buildSrtSettings(input({ allowRead: [bad] }))).toThrow(/パス/);
      expect(() => buildSrtSettings(input({ tmpDir: bad }))).toThrow(/パス/);
    }
  });

  it("拒否：/ は読み書きの許可にしない（ホストのすべてが開いてしまう）", () => {
    expect(() =>
      buildSrtSettings(
        input({ spec: spec({ mounts: [{ hostPath: "/", guestPath: "/", readOnly: false }] }) }),
      ),
    ).toThrow(/パス/);
    expect(() => buildSrtSettings(input({ allowRead: ["/"] }))).toThrow(/パス/);
  });

  it("D-56：/ を禁止にする設定は、渡した禁止の一覧が空でも必ず入る", () => {
    expect(buildSrtSettings(input({ denyRead: [] })).filesystem.denyRead).toEqual(["/"]);
  });

  it("D-56 の拒否：/mnt・/media・/home・/root・/tmp・/var・/opt などの丸ごとは、読める・書けるにしない", () => {
    for (const whole of [
      "/mnt",
      "/media",
      "/home",
      "/root",
      "/tmp",
      "/var",
      "/run",
      "/srv",
      "/opt",
      "/snap",
      "/etc",
      "/boot",
      "/Users",
      "/Volumes",
      "/private",
      "/private/var",
      "/private/etc",
      "/private/tmp",
    ]) {
      expect(() => buildSrtSettings(input({ allowRead: [whole] })), whole).toThrow(/丸ごと/);
      expect(
        () =>
          buildSrtSettings(
            input({
              spec: spec({ mounts: [{ hostPath: whole, guestPath: whole, readOnly: false }] }),
            }),
          ),
        whole,
      ).toThrow(/丸ごと/);
      expect(() => buildSrtSettings(input({ tmpDir: whole })), whole).toThrow(/丸ごと/);
    }
  });

  it("D-56 の拒否：禁止したフォルダ（daemon.home・オーナーのホーム）そのものやその上は、読めるにしない", () => {
    for (const bad of ["/home/owner", "/home/owner/.aicoop"]) {
      expect(() => buildSrtSettings(input({ allowRead: [bad] })), bad).toThrow(/禁止/);
      expect(
        () =>
          buildSrtSettings(
            input({
              spec: spec({
                mounts: [...spec().mounts, { hostPath: bad, guestPath: bad, readOnly: true }],
              }),
            }),
          ),
        bad,
      ).toThrow(/禁止/);
    }
    // 中のフォルダ（作業フォルダ・Claude Code のフォルダ）は許す
    expect(() =>
      buildSrtSettings(input({ allowRead: ["/home/owner/.local/share/claude/versions"] })),
    ).not.toThrow();
  });

  it("D-56：/mnt・/opt などの中のフォルダ（作業フォルダ・道具のフォルダ）は許せる", () => {
    expect(
      buildSrtSettings(input({ allowRead: ["/opt/node", "/mnt/c/Users/owner/work"] })).filesystem
        .allowRead,
    ).toEqual(expect.arrayContaining(["/opt/node", "/mnt/c/Users/owner/work"]));
  });

  it("拒否：書き込めるマウントがなければ作らない", () => {
    expect(() => buildSrtSettings(input({ spec: spec({ mounts: [] }) }))).toThrow(/作業フォルダ/);
  });
});

describe("D-54：srt の箱の資格プロキシ", () => {
  it("資格（secrets）があっても作れる（資格は資格プロキシが持ち、設定ファイルには入れない）", () => {
    const settings = buildSrtSettings(
      input({
        spec: spec({
          secrets: [{ env: "GITHUB_TOKEN", hosts: ["api.github.com"], value: "ghp_REALVALUE" }],
        }),
      }),
    );
    expect(JSON.stringify(settings)).not.toContain("ghp_REALVALUE");
  });

  it("srt 自身のプロキシの代わりに、箱の資格プロキシのポートを HTTP と SOCKS の両方に渡す", () => {
    const settings = buildSrtSettings(input({ proxyPort: 45678 }));
    expect(settings.network.httpProxyPort).toBe(45678);
    expect(settings.network.socksProxyPort).toBe(45678);
  });

  it("拒否：資格プロキシのポートが不正なら作らない", () => {
    for (const port of [0, 65536, 1.5]) {
      expect(() => buildSrtSettings(input({ proxyPort: port }))).toThrow(/ポート/);
    }
  });
  it("拒否：srt 以外の種類の箱は作らない", () => {
    expect(() => buildSrtSettings(input({ spec: spec({ kind: "vm" }) }))).toThrow(/srt/);
  });
});

describe("D-90：中身は書けるが名前を付け替えられないファイル（AI 社員専用の Claude のログインのハードリンク）", () => {
  const CRED = `${HOME}/.claude/.credentials.json`;

  it("pinnedFiles を、ホームのあとに allowWrite へ重ねて入れる（srt はそのファイルを別のマウントにする）。denyWrite には入れない", () => {
    const settings = buildSrtSettings(input({ spec: spec({ pinnedFiles: [CRED] }) }));
    const { allowWrite } = settings.filesystem;
    expect(allowWrite).toContain(HOME);
    expect(allowWrite).toContain(CRED);
    expect(allowWrite.indexOf(CRED)).toBeGreaterThan(allowWrite.indexOf(HOME));
    expect(settings.filesystem.denyWrite).toEqual([]);
  });

  it("なければ denyWrite は空で、allowWrite にファイルは入らない", () => {
    const settings = buildSrtSettings(input());
    expect(settings.filesystem.denyWrite).toEqual([]);
    expect(settings.filesystem.allowWrite).not.toContain(CRED);
  });

  it("拒否：書き込めるマウントの中でないパス・不正なパスは受け付けない", () => {
    for (const path of [
      "/home/owner/.claude/.credentials.json",
      `${ETC}/x.json`,
      `${HOME}/../x`,
      "relative/.credentials.json",
      `${HOME}/*.json`,
      HOME,
    ]) {
      expect(
        () => buildSrtSettings(input({ spec: spec({ pinnedFiles: [path] }) })),
        path,
      ).toThrow();
    }
  });
});
