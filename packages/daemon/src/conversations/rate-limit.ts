/**
 * スマホ（中継）からの会話の上限（5.17 の7の3、D-160・D-179）。
 *
 * - 取りに行き：端末ごとに同時に決まった本数（4本）まで（daemon の資源を守る）
 * - 発言の回数の上限は置かない（D-179。PC と同じ上限だけ）
 *
 * 覚えるのはこのプロセスのメモリだけ（起動し直せば数え直す）。
 */
import { CONVERSATION_LIMITS } from "@aicoop/shared/api";

export interface RelayChatLimits {
  /** 取りに行きを始める。上限なら false（始めない） */
  beginPoll(deviceId: string): boolean;
  endPoll(deviceId: string): void;
}

export interface RelayChatLimitOptions {
  readonly pollsPerDevice?: number;
}

export function createRelayChatLimits(options: RelayChatLimitOptions = {}): RelayChatLimits {
  const pollsPerDevice = options.pollsPerDevice ?? CONVERSATION_LIMITS.relayUpdatesPerDevice;
  const polls = new Map<string, number>();

  return {
    beginPoll(deviceId) {
      const n = polls.get(deviceId) ?? 0;
      if (n >= pollsPerDevice) return false;
      polls.set(deviceId, n + 1);
      return true;
    },
    endPoll(deviceId) {
      const n = (polls.get(deviceId) ?? 1) - 1;
      if (n <= 0) polls.delete(deviceId);
      else polls.set(deviceId, n);
    },
  };
}
