/**
 * スマホ（中継）からの会話の上限（5.17 の7の3、D-160）。
 *
 * - 発言：端末ごとに、決まった長さ（10分）のあいだに決まった回数（20回）まで。数えるのは受け付けた発言だけ
 * - 取りに行き：端末ごとに同時に決まった本数（4本）まで
 *
 * 覚えるのはこのプロセスのメモリだけ（起動し直せば数え直す）。
 */
import { CONVERSATION_LIMITS } from "@aicoop/shared/api";

export interface RelayChatLimits {
  /** この端末は、いま発言できるか */
  canPost(deviceId: string): boolean;
  /** 発言を受け付けた */
  posted(deviceId: string): void;
  /** 取りに行きを始める。上限なら false（始めない） */
  beginPoll(deviceId: string): boolean;
  endPoll(deviceId: string): void;
}

export interface RelayChatLimitOptions {
  readonly now: () => number;
  readonly windowMs?: number;
  readonly perWindow?: number;
  readonly pollsPerDevice?: number;
}

export function createRelayChatLimits(options: RelayChatLimitOptions): RelayChatLimits {
  const windowMs = options.windowMs ?? CONVERSATION_LIMITS.relayMessagesWindowMs;
  const perWindow = options.perWindow ?? CONVERSATION_LIMITS.relayMessagesPerWindow;
  const pollsPerDevice = options.pollsPerDevice ?? CONVERSATION_LIMITS.relayUpdatesPerDevice;
  const posts = new Map<string, number[]>();
  const polls = new Map<string, number>();

  const recent = (deviceId: string): number[] => {
    const cutoff = options.now() - windowMs;
    const kept = (posts.get(deviceId) ?? []).filter((t) => t > cutoff);
    if (kept.length === 0) posts.delete(deviceId);
    else posts.set(deviceId, kept);
    return kept;
  };

  return {
    canPost: (deviceId) => recent(deviceId).length < perWindow,
    posted(deviceId) {
      posts.set(deviceId, [...recent(deviceId), options.now()]);
    },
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
