/**
 * GitHub 以外の外へ送る操作（5.8 の16、D-388）。`aicoop.yaml` の `auto_approve.except_external_sends` が
 * オンのとき、承認を自動にする設定が、オーナーに残すものを決めるのに使う。
 *
 * サービス定義の `access`（D-252）とタグ `sends_external`（5.2.3 の5）で決める。社員が書いた中身・要約は見ない。
 */
import type { ServiceCatalog } from "./service.ts";

/**
 * GitHub のサービスの ID（組み込みの `services/github.yaml`）。この ID の操作は、外へ送るもの（PR のマージ・
 * コメント・push）も自動のままにする（D-388 の2）。定義を書けるのはオーナーだけ（`services/*.yaml`。CEO の
 * 組織の提案は書けない。D-97）
 */
export const GITHUB_SERVICE_ID = "github";

/**
 * D-388 の2：その操作が「GitHub 以外の外へ送る」ものか。
 * - サービスが github なら false
 * - サービスの定義にない操作は true（知らないものは、送るものとして扱う。P-3）
 * - 書く操作（`access: write`）で、タグ `sends_external` のあるものだけ true。読む操作（`web.read` のように
 *   `sends_external` のタグがあっても `access: read` のもの）と、タグのない書く操作（メールの下書きを作るなど）は false
 */
export function sendsOutsideGitHub(
  catalog: Pick<ServiceCatalog, "getOperation">,
  service: string,
  operation: string,
): boolean {
  if (service === GITHUB_SERVICE_ID) return false;
  const op = catalog.getOperation(`${service}.${operation}`);
  if (op === undefined) return true;
  return op.access === "write" && op.tags.includes("sends_external");
}

/** `<サービス>.<操作>` の ID で `sendsOutsideGitHub` を引く（サービスの ID には点がない） */
export function opSendsOutsideGitHub(
  catalog: Pick<ServiceCatalog, "getOperation">,
  opId: string,
): boolean {
  const dot = opId.indexOf(".");
  if (dot <= 0) return true;
  return sendsOutsideGitHub(catalog, opId.slice(0, dot), opId.slice(dot + 1));
}
