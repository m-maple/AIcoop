/**
 * この CLI 自身を、別のプロセスで動かすときに使うもの（aicoop start が裏で起こす aicoop daemon、
 * 制御サーバーが WSL の Windows の側に起こす aicoop keepalive。D-112・D-398）。
 */
import { fileURLToPath } from "node:url";

/** bin/aicoop.ts（Node.js に渡して aicoop を動かす） */
export const BIN_PATH = fileURLToPath(new URL("../bin/aicoop.ts", import.meta.url));
