/**
 * 実行の記録の整形で使う飾り。CLI は端末の色（`cli/src/ui/style.ts`）を、制御サーバー
 * （`GET /tasks/{id}/log`。D-140）は飾りなし（`PLAIN_STYLE`）を渡す。
 */
export interface LogStyle {
  bold(text: string): string;
  dim(text: string): string;
  red(text: string): string;
  green(text: string): string;
  yellow(text: string): string;
  cyan(text: string): string;
  magenta(text: string): string;
}

const same = (text: string) => text;

/** 飾りなし（承認アプリにはただの文字として出す。D-69） */
export const PLAIN_STYLE: LogStyle = {
  bold: same,
  dim: same,
  red: same,
  green: same,
  yellow: same,
  cyan: same,
  magenta: same,
};
