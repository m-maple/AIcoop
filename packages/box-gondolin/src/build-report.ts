/**
 * `aicoop image build`（制御サーバーが子のプロセスで動かす）から、制御サーバーへ作れなかった訳を渡す決まり
 * （D-383 の5・D-384 の7）。
 *
 * - 終了コード 4：部署の packages に Alpine にない名前がある。ない名前は、標準エラーに決まった始まりの1行（JSON）で出す。
 *   制御サーバーは、その名前を理由として残し、自動ではやり直さない（直すのは groups.yaml）
 * - 終了コード 5：ほかのプロセスが作っている（`images/.build.lock` を取れない）。制御サーバーは失敗に数えない
 *
 * 1行は子の出力から読むので、形をきびしく確かめ、合わなければ使わない
 */

import { ID_PATTERN } from "@aicoop/shared";

export const IMAGE_BUILD_EXIT = { packagesMissing: 4, busy: 5 } as const;

/** ない名前を渡す1行の始まり */
export const PACKAGES_MISSING_PREFIX = "aicoop:image-packages-missing ";

export interface PackagesMissingReport {
  /** Alpine の版（`v3.23` の形） */
  readonly branch: string;
  /** 部署 ID → ない名前 */
  readonly groups: ReadonlyMap<string, readonly string[]>;
}

const MAX_LINE_CHARS = 64 * 1024;
const MAX_GROUPS = 100;
const MAX_NAMES = 100;
const BRANCH = /^(?:v\d{1,3}\.\d{1,3}|edge)$/;
/** groups.yaml の packages と同じ形（長さは 100 字まで） */
const PACKAGE_NAME = /^[a-z0-9][a-z0-9+._-]{0,99}$/;

export function formatPackagesMissing(report: PackagesMissingReport): string {
  return `${PACKAGES_MISSING_PREFIX}${JSON.stringify({
    branch: report.branch,
    groups: Object.fromEntries(report.groups),
  })}`;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 1行を読む。始まり・形が違えば null */
export function parsePackagesMissing(line: string): PackagesMissingReport | null {
  if (line.length > MAX_LINE_CHARS || !line.startsWith(PACKAGES_MISSING_PREFIX)) return null;
  let data: unknown;
  try {
    data = JSON.parse(line.slice(PACKAGES_MISSING_PREFIX.length));
  } catch {
    return null;
  }
  if (!isObject(data) || Object.keys(data).sort().join(",") !== "branch,groups") return null;
  const { branch, groups } = data;
  if (typeof branch !== "string" || !BRANCH.test(branch) || !isObject(groups)) return null;
  const entries = Object.entries(groups);
  if (entries.length === 0 || entries.length > MAX_GROUPS) return null;
  const parsed = new Map<string, readonly string[]>();
  for (const [group, names] of entries) {
    if (!ID_PATTERN.test(group) || !Array.isArray(names)) return null;
    if (names.length === 0 || names.length > MAX_NAMES) return null;
    if (!names.every((n): n is string => typeof n === "string" && PACKAGE_NAME.test(n))) {
      return null;
    }
    parsed.set(group, [...names]);
  }
  return { branch, groups: parsed };
}
