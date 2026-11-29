import { describe, expect, it } from "vitest";
import {
  DARWIN_SYSTEM_ENTRIES,
  DARWIN_SYSTEM_TREES,
  LINUX_SYSTEM_ENTRIES,
  LINUX_SYSTEM_TREES,
  systemReadPaths,
} from "./readable.ts";

/** 偽のホスト：パス → 実体のパス（無いものは載せない）。シンボリックリンクは別の実体を返す */
function host(table: Record<string, string>): (path: string) => string | null {
  return (path) => table[path] ?? null;
}

/** WSL2 の Ubuntu に近いホスト（/bin などは /usr へのリンク、resolv.conf は /mnt/wsl へのリンク） */
const UBUNTU: Record<string, string> = {
  "/usr": "/usr",
  "/bin": "/usr/bin",
  "/sbin": "/usr/sbin",
  "/lib": "/usr/lib",
  "/lib64": "/usr/lib64",
  "/etc": "/etc",
  "/etc/passwd": "/etc/passwd",
  "/etc/group": "/etc/group",
  "/etc/nsswitch.conf": "/etc/nsswitch.conf",
  "/etc/hosts": "/etc/hosts",
  "/etc/ssl": "/etc/ssl",
  "/etc/ca-certificates": "/etc/ca-certificates",
  "/etc/ld.so.cache": "/etc/ld.so.cache",
  "/etc/alternatives": "/etc/alternatives",
  "/etc/resolv.conf": "/mnt/wsl/resolv.conf",
  "/etc/localtime": "/usr/share/zoneinfo/Asia/Tokyo",
};

describe("D-56：srt の箱で、OS と道具が動くのに読めるようにするもの", () => {
  it("Linux：/usr と、/etc の決めた項目だけ。/bin・/lib などのリンクは実体（/usr の中）にまとまる", () => {
    expect(systemReadPaths("linux", host(UBUNTU))).toEqual([
      "/usr",
      "/etc/passwd",
      "/etc/group",
      "/etc/nsswitch.conf",
      "/etc/hosts",
      "/etc/ld.so.cache",
      "/etc/ssl",
      "/etc/ca-certificates",
      "/etc/alternatives",
    ]);
  });

  it("拒否：リンクの実体が許す木の外（WSL2 の /etc/resolv.conf → /mnt/wsl）なら読めるようにしない", () => {
    const paths = systemReadPaths("linux", host(UBUNTU));
    expect(paths.some((p) => p.startsWith("/mnt"))).toBe(false);
    expect(paths).not.toContain("/etc/resolv.conf");
  });

  it("拒否：一覧にない /etc の項目・/ の直下の項目は、ホストにあっても読めるようにしない（知らないものは禁止）", () => {
    const table = {
      ...UBUNTU,
      "/etc/shadow": "/etc/shadow",
      "/etc/hostname": "/etc/hostname",
      "/mnt": "/mnt",
      "/home": "/home",
      "/opt": "/opt",
      "/var": "/var",
      "/srv": "/srv",
      "/root": "/root",
      "/tmp": "/tmp",
    };
    const paths = systemReadPaths("linux", host(table));
    for (const p of [
      "/etc/shadow",
      "/etc/hostname",
      "/mnt",
      "/home",
      "/opt",
      "/var",
      "/srv",
      "/root",
      "/tmp",
      "/etc",
    ]) {
      expect(paths, p).not.toContain(p);
    }
  });

  it("拒否：系の木そのものがリンクで、実体が許す木の外にあるなら読めるようにしない", () => {
    const paths = systemReadPaths(
      "linux",
      host({ ...UBUNTU, "/lib64": "/mnt/c/evil", "/libx32": "/home/owner" }),
    );
    expect(paths).toEqual(
      expect.not.arrayContaining(["/mnt/c/evil", "/home/owner", "/lib64", "/libx32"]),
    );
  });

  it("拒否：/etc の項目がリンクなら、実体が /etc の中でも、その名前のまま許す実体でなければ読めるようにしない", () => {
    const paths = systemReadPaths("linux", host({ ...UBUNTU, "/etc/hosts": "/etc/shadow" }));
    expect(paths).not.toContain("/etc/shadow");
    expect(paths).not.toContain("/etc/hosts");
  });

  it("拒否：/etc そのものがリンクで実体が分からない・木の外なら、/etc の項目は1つも読めるようにしない", () => {
    const table: Record<string, string> = { ...UBUNTU, "/etc": "/mnt/etc" };
    expect(systemReadPaths("linux", host(table)).some((p) => p.startsWith("/etc"))).toBe(false);
  });

  it("拒否：実体を解けない（無い・読めない）ものは読めるようにしない", () => {
    expect(systemReadPaths("linux", () => null)).toEqual([]);
    const throwing = (): string | null => {
      throw new Error("EACCES");
    };
    expect(systemReadPaths("linux", throwing)).toEqual([]);
  });

  it("macOS：/usr・/System と /private/etc の決めた項目（/etc は /private/etc へのリンク）", () => {
    const paths = systemReadPaths(
      "darwin",
      host({
        "/usr": "/usr",
        "/bin": "/bin",
        "/sbin": "/sbin",
        "/System": "/System",
        "/dev": "/dev",
        "/private/etc": "/private/etc",
        "/private/etc/passwd": "/private/etc/passwd",
        "/private/etc/ssl": "/private/etc/ssl",
        "/private/var/select": "/private/var/select",
        "/private/var": "/private/var",
        "/Users": "/Users",
        "/Volumes": "/Volumes",
      }),
    );
    expect(paths).toEqual([
      "/usr",
      "/bin",
      "/sbin",
      "/System",
      "/dev",
      "/private/etc/passwd",
      "/private/etc/ssl",
      "/private/var/select",
    ]);
  });

  it("一覧そのもの：/mnt・/media・/home・/root・/tmp・/var・/opt・/srv・/snap・/Users・/Volumes を含まない", () => {
    const all = [
      ...LINUX_SYSTEM_TREES,
      ...LINUX_SYSTEM_ENTRIES,
      ...DARWIN_SYSTEM_TREES,
      ...DARWIN_SYSTEM_ENTRIES,
    ];
    for (const bad of [
      "/mnt",
      "/media",
      "/home",
      "/root",
      "/tmp",
      "/var",
      "/opt",
      "/srv",
      "/snap",
      "/Users",
      "/Volumes",
      "/run",
    ]) {
      expect(
        all.some((p) => p === bad || p.startsWith(`${bad}/`)),
        bad,
      ).toBe(false);
    }
  });
});
