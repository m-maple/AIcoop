import { act, renderHook } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { memoryStorage } from "../testing/fake-api.ts";
import {
  conversation,
  holdView,
  id,
  MAIL_HOLD,
  MERGE_HOLD,
  NOW,
  PUSH_GRANT,
  task,
} from "../testing/fixtures.ts";
import { type Board, type BoardInput, classifyBoard } from "./board.ts";
import {
  type AttentionKeys,
  attentionKeys,
  type BrowserNotifier,
  browserNotifier,
  createNotifiedStore,
  diffAttentionKeys,
  noticeLines,
  readNotifyOff,
  useAttentionNotifications,
  useConversationNotifications,
  writeNotifyOff,
} from "./notify.ts";

function board(over: Partial<BoardInput> = {}): Board {
  return classifyBoard({
    holds: [],
    grants: [],
    tasks: [],
    warnings: 0,
    setupReady: true,
    seen: new Set(),
    now: NOW,
    ...over,
  });
}

function keys(decide: string[], act: string[] = []): AttentionKeys {
  return { decide, act };
}

const FAILED = task({ id: id("t", 3), status: "failed", purpose: "秘密の目的", error: "秘密" });

describe("5.8 の8の1：前に見たものとの違い", () => {
  test("判断待ち・対応待ちのキーを取り出す", () => {
    const b = board({ holds: [holdView(MAIL_HOLD)], grants: [PUSH_GRANT], tasks: [FAILED] });
    expect(attentionKeys(b)).toEqual({
      decide: [MAIL_HOLD.id, PUSH_GRANT.id],
      act: [FAILED.id],
    });
  });

  test("準備の残りは知らせない（対応待ちには出るが、キーに入れない）", () => {
    const b = board({ setupReady: false, warnings: 1 });
    expect(b.act.map((i) => i.key)).toEqual(["setup", "warnings"]);
    expect(attentionKeys(b)).toEqual({ decide: [], act: ["warnings"] });
  });

  test("はじめ（前がない）は知らせない", () => {
    expect(diffAttentionKeys(null, keys(["h1"], ["t1"]), new Set())).toBeNull();
  });

  test("新しいものが現れた列だけ、いまの件数で知らせる", () => {
    expect(diffAttentionKeys(keys(["h1"]), keys(["h1", "h2"], []), new Set())).toEqual({
      decide: 2,
      act: null,
      keys: ["h2"],
    });
    expect(diffAttentionKeys(keys(["h1"]), keys(["h1"], ["t1"]), new Set())).toEqual({
      decide: null,
      act: 1,
      keys: ["t1"],
    });
  });

  test("減っただけ・同じなら知らせない。1つ決まって別のものが来たら知らせる", () => {
    expect(diffAttentionKeys(keys(["h1", "h2"]), keys(["h1"]), new Set())).toBeNull();
    expect(diffAttentionKeys(keys(["h1"]), keys(["h1"]), new Set())).toBeNull();
    expect(diffAttentionKeys(keys(["h1"]), keys(["h2"]), new Set())?.decide).toBe(1);
  });

  test("ほかのタブがもう知らせたものは、知らせない", () => {
    expect(diffAttentionKeys(keys([]), keys(["h1"]), new Set(["h1"]))).toBeNull();
    expect(diffAttentionKeys(keys([]), keys(["h1", "h2"]), new Set(["h1"]))).toEqual({
      decide: 2,
      act: null,
      keys: ["h2"],
    });
  });

  test("文は決まった文と件数だけ", () => {
    expect(noticeLines({ decide: 2, act: 1, keys: [] })).toEqual([
      "あなたの判断待ちが 2 件あります",
      "あなたの対応待ちが 1 件あります",
    ]);
  });
});

describe("5.8 の8の1：タブをまたいで二重に知らせない（この端末のストレージ）", () => {
  test("書いたキーは、ほかのタブ（同じストレージ）からも読める。10分で忘れる", () => {
    const storage = memoryStorage();
    let now = NOW;
    const a = createNotifiedStore(storage, () => now);
    const b = createNotifiedStore(storage, () => now);
    a.add(["h1", "t1"]);
    expect([...b.read()].sort()).toEqual(["h1", "t1"]);
    now += 10 * 60_000 + 1;
    expect([...b.read()]).toEqual([]);
  });

  test("壊れた値・形の違うキーは読まない（拒否側）", () => {
    const storage = memoryStorage();
    storage.setItem("aicoop.approver.notified", "{not json");
    expect([...createNotifiedStore(storage, () => NOW).read()]).toEqual([]);
    storage.setItem(
      "aicoop.approver.notified",
      JSON.stringify({ h1: NOW, "<script>": NOW, t2: "x", ["a".repeat(200)]: NOW }),
    );
    expect([...createNotifiedStore(storage, () => NOW).read()]).toEqual(["h1"]);
  });

  test("通知を止めた印は、この端末に覚える", () => {
    const storage = memoryStorage();
    expect(readNotifyOff(storage)).toBe(false);
    writeNotifyOff(storage, true);
    expect(readNotifyOff(storage)).toBe(true);
    writeNotifyOff(storage, false);
    expect(readNotifyOff(storage)).toBe(false);
    expect(readNotifyOff(null)).toBe(false);
  });
});

interface Shown {
  readonly title: string;
  readonly body: string;
  readonly onClick: () => void;
}

function fakeNotifier(permission: "default" | "granted" | "denied" = "granted") {
  const shown: Shown[] = [];
  const notifier: BrowserNotifier = {
    permission: () => permission,
    request: async () => permission,
    show: (n, onClick) => {
      shown.push({ ...n, onClick });
    },
  };
  return { notifier, shown };
}

describe("5.8 の8の1：承認アプリのタブの通知（useAttentionNotifications）", () => {
  function setup(
    opts: {
      permission?: "default" | "granted" | "denied";
      looking?: boolean;
      storage?: Storage;
    } = {},
  ) {
    const { notifier, shown } = fakeNotifier(opts.permission);
    const storage = opts.storage ?? memoryStorage();
    let looking = opts.looking ?? false;
    let opened = 0;
    const hook = renderHook(
      ({ b, ready }: { b: Board; ready: boolean }) =>
        useAttentionNotifications({
          board: b,
          ready,
          notifier,
          storage,
          now: () => NOW,
          isLooking: () => looking,
          onOpen: () => {
            opened++;
          },
        }),
      { initialProps: { b: board(), ready: false } },
    );
    return {
      shown,
      storage,
      update: (b: Board, ready = true) => act(() => hook.rerender({ b, ready })),
      look: (v: boolean) => {
        looking = v;
      },
      opened: () => opened,
    };
  }

  test("開いてはじめに読んだものでは知らせず、そのあと増えたら知らせる。本文に中身を出さない", () => {
    const t = setup();
    // 読み込みの途中（ready でない）は数えない
    t.update(board({ holds: [holdView(MAIL_HOLD)] }), false);
    t.update(board({ holds: [holdView(MAIL_HOLD)] }));
    expect(t.shown).toEqual([]);
    t.update(board({ holds: [holdView(MAIL_HOLD), holdView(MERGE_HOLD)], tasks: [FAILED] }));
    expect(t.shown.map((s) => [s.title, s.body])).toEqual([
      ["AIcoop 承認", "あなたの判断待ちが 2 件あります\nあなたの対応待ちが 1 件あります"],
    ]);
    const text = JSON.stringify(t.shown);
    expect(text).not.toContain("秘密");
    expect(text).not.toContain("dev-implementer");
    expect(text).not.toContain(MERGE_HOLD.id);
  });

  test("押すと、窓を前に出してホームを開く（onOpen）", () => {
    const t = setup();
    t.update(board());
    t.update(board({ grants: [PUSH_GRANT] }));
    t.shown[0]?.onClick();
    expect(t.opened()).toBe(1);
  });

  test("オーナーがこのタブを見ているときは出さない（ほかのタブにも出させない）", () => {
    const storage = memoryStorage();
    const a = setup({ looking: true, storage });
    const b = setup({ looking: false, storage });
    a.update(board());
    b.update(board());
    a.update(board({ grants: [PUSH_GRANT] }));
    b.update(board({ grants: [PUSH_GRANT] }));
    expect(a.shown).toEqual([]);
    expect(b.shown).toEqual([]);
  });

  test("2つのタブが同じものを見つけても、通知は1回", () => {
    const storage = memoryStorage();
    const a = setup({ storage });
    const b = setup({ storage });
    a.update(board());
    b.update(board());
    a.update(board({ grants: [PUSH_GRANT] }));
    b.update(board({ grants: [PUSH_GRANT] }));
    expect(a.shown.length + b.shown.length).toBe(1);
  });

  test("許可がない・この端末で止めたときは出さない", () => {
    for (const permission of ["default", "denied"] as const) {
      const t = setup({ permission });
      t.update(board());
      t.update(board({ grants: [PUSH_GRANT] }));
      expect(t.shown).toEqual([]);
    }
    const storage = memoryStorage();
    writeNotifyOff(storage, true);
    const off = setup({ storage });
    off.update(board());
    off.update(board({ grants: [PUSH_GRANT] }));
    expect(off.shown).toEqual([]);
  });

  test("同じ数のまま読み直しても、二度は知らせない", () => {
    const t = setup();
    t.update(board());
    t.update(board({ grants: [PUSH_GRANT] }));
    t.update(board({ grants: [PUSH_GRANT] }));
    expect(t.shown).toHaveLength(1);
  });
});

describe("5.8 の8の1：ブラウザの Notification を包む", () => {
  test("Notification がなければ unsupported で、何もしない", async () => {
    const n = browserNotifier({});
    expect(n.permission()).toBe("unsupported");
    expect(await n.request()).toBe("unsupported");
    n.show({ title: "x", body: "y" }, () => {});
  });

  test("許可を求めるのは request を呼んだときだけ。出すときは本文と、押したときの処理を渡す", async () => {
    const made: { title: string; options: NotificationOptions | undefined; self: FakeN }[] = [];
    let requested = 0;
    class FakeN {
      static permission: NotificationPermission = "default";
      static async requestPermission(): Promise<NotificationPermission> {
        requested++;
        FakeN.permission = "granted";
        return "granted";
      }
      onclick: (() => void) | null = null;
      closed = false;
      constructor(title: string, options?: NotificationOptions) {
        made.push({ title, options, self: this });
      }
      close() {
        this.closed = true;
      }
    }
    const n = browserNotifier({ Notification: FakeN as unknown as typeof Notification });
    expect(n.permission()).toBe("default");
    expect(requested).toBe(0);
    expect(await n.request()).toBe("granted");
    expect(requested).toBe(1);
    let clicked = 0;
    n.show({ title: "AIcoop 承認", body: "あなたの判断待ちが 1 件あります" }, () => {
      clicked++;
    });
    expect(made[0]?.title).toBe("AIcoop 承認");
    expect(made[0]?.options?.body).toBe("あなたの判断待ちが 1 件あります");
    made[0]?.self.onclick?.();
    expect(clicked).toBe(1);
    expect(made[0]?.self.closed).toBe(true);
  });
});

describe("5.8 の8の1・D-125：会話の通知（useConversationNotifications）", () => {
  const A = id("v", 1);
  const B = id("v", 2);
  const unread = (cid: string, last: number) =>
    conversation({
      id: cid,
      title: "秘密の題",
      member_id: "dev-implementer",
      unread: true,
      last_message_id: id("m", last),
    });
  const readOne = (cid: string, last: number) =>
    conversation({ id: cid, unread: false, last_message_id: id("m", last) });

  function setup(opts: { looking?: boolean; permission?: "granted" | "denied" } = {}) {
    const { notifier, shown } = fakeNotifier(opts.permission);
    const storage = memoryStorage();
    let looking = opts.looking ?? false;
    const opened: (string | null)[] = [];
    const hook = renderHook(
      ({ list }: { list: ReturnType<typeof conversation>[] | undefined }) =>
        useConversationNotifications({
          conversations: list,
          notifier,
          storage,
          now: () => NOW,
          isLooking: () => looking,
          onOpen: (cid) => {
            opened.push(cid);
          },
        }),
      { initialProps: { list: undefined as ReturnType<typeof conversation>[] | undefined } },
    );
    return {
      shown,
      storage,
      opened,
      update: (list: ReturnType<typeof conversation>[]) => act(() => hook.rerender({ list })),
      look: (v: boolean) => {
        looking = v;
      },
    };
  }

  test("開いてはじめの未読では知らせず、新しい発言の未読が増えたら件数だけ。題・名前・中身は出さない", () => {
    const t = setup();
    t.update([unread(A, 1), readOne(B, 2)]);
    expect(t.shown).toEqual([]);
    t.update([unread(A, 1), unread(B, 3)]);
    expect(t.shown.map((s) => [s.title, s.body])).toEqual([
      ["AIcoop 承認", "会話に新しい発言が 2 件あります"],
    ]);
    const text = JSON.stringify(t.shown);
    expect(text).not.toContain("秘密");
    expect(text).not.toContain("dev-implementer");
    expect(text).not.toContain(B);
    // 同じものを読み直しても、二度は知らせない
    t.update([unread(A, 1), unread(B, 3)]);
    expect(t.shown).toHaveLength(1);
  });

  test("押すと、未読の会話が1つならその会話、2つ以上なら null（社長室）を開く", () => {
    const t = setup();
    t.update([readOne(A, 1)]);
    t.update([unread(A, 2)]);
    t.shown[0]?.onClick();
    t.update([unread(A, 2), unread(B, 3)]);
    t.shown[1]?.onClick();
    expect(t.opened).toEqual([A, null]);
  });

  test("拒否：見ているとき・許可がないとき・ほかのタブが知らせたものでは出さない", () => {
    const looking = setup({ looking: true });
    looking.update([readOne(A, 1)]);
    looking.update([unread(A, 2)]);
    expect(looking.shown).toEqual([]);

    const denied = setup({ permission: "denied" });
    denied.update([readOne(A, 1)]);
    denied.update([unread(A, 2)]);
    expect(denied.shown).toEqual([]);

    const other = setup();
    other.update([readOne(A, 1)]);
    createNotifiedStore(other.storage, () => NOW).add([id("m", 2)]);
    other.update([unread(A, 2)]);
    expect(other.shown).toEqual([]);
  });
});
