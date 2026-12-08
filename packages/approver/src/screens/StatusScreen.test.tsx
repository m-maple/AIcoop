import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { ok } from "../testing/fake-api.ts";
import { id, status, task } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";
import { waitText } from "./StatusScreen.tsx";

const PENDING = { "GET /holds": ok({ holds: [] }), "GET /grants": ok({ grants: [] }) };

describe("5.6・9.2・D-280：稼働状況の依頼票", () => {
  test("依頼票の状態（点と言葉。D-200）・部署・目的・依頼したタスクへのリンク・部長のコメント", async () => {
    renderApp({
      hash: "#/status",
      routes: {
        ...PENDING,
        "GET /status": ok(status()),
        "GET /tasks": ok({ tasks: [] }),
        "GET /tickets": ok({
          tickets: [
            {
              id: id("k", 1),
              from_group: "dev",
              from_member: "dev-implementer",
              from_task_id: id("t", 30),
              from_thread: "release",
              to_group: "marketing",
              purpose: "リリースの告知文を2案",
              context: "",
              done_when: "md",
              reply_as: "task",
              depth: 1,
              thread: `ticket-${id("k", 1)}`,
              status: "rejected",
              assigned_member: null,
              manager_comment: "今週は手が空いていません",
              direct: false,
              requested_member: null,
              requested_thread: null,
              created_at: "2026-11-28T00:00:00.000Z",
              done_at: "2026-11-28T00:10:00.000Z",
            },
          ],
        }),
      },
    });
    const region = await screen.findByRole("region", { name: "依頼票" });
    await waitFor(() => expect(region.textContent).toContain("リリースの告知文を2案"));
    expect(region.textContent).toContain("却下");
    expect(region.querySelector(".status-dot")).not.toBeNull();
    expect(region.textContent).not.toMatch(/[✕✓▶◷●]/u);
    expect(region.textContent).toContain("部署 dev → marketing");
    expect(region.textContent).toContain("今週は手が空いていません");
    expect(within(region).getByRole("link").getAttribute("href")).toBe(`#/tasks/${id("t", 30)}`);
    expect(region.textContent).not.toContain("直接の依頼");
  });

  test("D-177：直接の依頼（部長のレビューなし）と、レビューに回った依頼元の指定が分かる", async () => {
    const base = {
      from_group: "dev",
      from_member: "dev-implementer",
      from_task_id: id("t", 30),
      from_thread: "release",
      to_group: "marketing",
      context: "",
      done_when: "md",
      reply_as: "file",
      depth: 1,
      manager_comment: null,
      created_at: "2026-11-28T00:00:00.000Z",
      done_at: null,
    };
    renderApp({
      hash: "#/status",
      routes: {
        ...PENDING,
        "GET /status": ok(status()),
        "GET /tasks": ok({ tasks: [] }),
        "GET /tickets": ok({
          tickets: [
            {
              ...base,
              id: id("k", 2),
              purpose: "直接頼んだ告知文",
              thread: "issue-42",
              status: "accepted",
              assigned_member: "marketing-sns",
              direct: true,
              requested_member: "marketing-sns",
              requested_thread: "issue-42",
            },
            {
              ...base,
              id: id("k", 3),
              purpose: "指定つきでレビューに回った依頼",
              thread: `ticket-${id("k", 3)}`,
              status: "pending_review",
              assigned_member: null,
              direct: false,
              requested_member: "marketing-analyst",
              requested_thread: "weekly",
            },
          ],
        }),
      },
    });
    const region = await screen.findByRole("region", { name: "依頼票" });
    await waitFor(() => expect(region.textContent).toContain("直接頼んだ告知文"));
    const items = within(region).getAllByRole("listitem");
    expect(items[0]?.textContent).toContain("直接の依頼（部長のレビューなし）");
    expect(items[0]?.textContent).toContain("続きのスレッド issue-42");
    expect(items[1]?.textContent).not.toContain("直接の依頼");
    expect(items[1]?.textContent).toContain(
      "依頼元の指定：社員 marketing-analyst・スレッド weekly",
    );
  });

  test("D-280：部署の中の依頼（依頼元と宛先が同じ部署）は「部署の中の依頼」と出し、「直接の依頼」の印は付けない", async () => {
    const base = {
      from_member: "sales-researcher",
      from_task_id: id("t", 31),
      from_thread: "weekly",
      context: "",
      done_when: "md",
      reply_as: "file",
      depth: 1,
      manager_comment: null,
      created_at: "2026-11-28T00:00:00.000Z",
      done_at: null,
      status: "accepted",
      direct: true,
      requested_thread: null,
    };
    renderApp({
      hash: "#/status",
      routes: {
        ...PENDING,
        "GET /status": ok(status()),
        "GET /tasks": ok({ tasks: [] }),
        "GET /tickets": ok({
          tickets: [
            {
              ...base,
              id: id("k", 7),
              from_group: "sales",
              to_group: "sales",
              purpose: "仲間に頼んだ見積もり",
              thread: `ticket-${id("k", 7)}`,
              assigned_member: "sales-writer",
              requested_member: "sales-writer",
            },
            {
              ...base,
              id: id("k", 8),
              from_group: "sales",
              to_group: "marketing",
              purpose: "ほかの部署への直接の依頼",
              thread: `ticket-${id("k", 8)}`,
              assigned_member: "marketing-sns",
              requested_member: "marketing-sns",
            },
          ],
        }),
      },
    });
    const region = await screen.findByRole("region", { name: "依頼票" });
    await waitFor(() => expect(region.textContent).toContain("仲間に頼んだ見積もり"));
    const items = within(region).getAllByRole("listitem");
    expect(within(items[0] as HTMLElement).getByText("部署の中の依頼").className).toBe("tag");
    expect(items[0]?.textContent).toContain("部署 sales の中");
    expect(items[0]?.textContent).toContain("受け手 sales-writer");
    expect(items[0]?.textContent).not.toContain("直接の依頼");
    expect(items[0]?.textContent).not.toContain("→");
    expect(items[1]?.textContent).not.toContain("部署の中の依頼");
    expect(items[1]?.textContent).toContain("直接の依頼（部長のレビューなし）");
    expect(items[1]?.textContent).toContain("部署 sales → marketing");
  });

  test("D-187：CEO に回した依頼票は「CEO が振り先を決めています」と出し、決まったあとも CEO に回したことが分かる。コメントは部長のものと書かない", async () => {
    const base = {
      from_group: "dev",
      from_member: "dev-implementer",
      from_task_id: id("t", 30),
      from_thread: "release",
      to_group: "solo",
      context: "",
      done_when: "md",
      reply_as: "file",
      depth: 1,
      direct: false,
      requested_member: null,
      requested_thread: null,
      ceo_routed: true,
      created_at: "2026-11-28T00:00:00.000Z",
    };
    renderApp({
      hash: "#/status",
      routes: {
        ...PENDING,
        "GET /status": ok(status()),
        "GET /tasks": ok({ tasks: [] }),
        "GET /tickets": ok({
          tickets: [
            {
              ...base,
              id: id("k", 4),
              purpose: "受け手のいない部署への依頼",
              thread: `ticket-${id("k", 4)}`,
              status: "pending_ceo",
              assigned_member: null,
              manager_comment: null,
              done_at: null,
            },
            {
              ...base,
              id: id("k", 5),
              purpose: "CEO が振った依頼",
              thread: `ticket-${id("k", 5)}`,
              status: "accepted",
              assigned_member: "solo-writer",
              manager_comment: "書き手に頼みます",
              done_at: null,
            },
            {
              ...base,
              id: id("k", 6),
              purpose: "部長のレビューの依頼",
              to_group: "marketing",
              thread: `ticket-${id("k", 6)}`,
              status: "pending_review",
              assigned_member: null,
              manager_comment: null,
              ceo_routed: false,
              done_at: null,
            },
          ],
        }),
      },
    });
    const region = await screen.findByRole("region", { name: "依頼票" });
    await waitFor(() => expect(region.textContent).toContain("受け手のいない部署への依頼"));
    const items = within(region).getAllByRole("listitem");
    expect(items[0]?.textContent).toContain("CEO が振り先を決めています");
    expect(items[0]?.textContent).toContain("CEO に回した依頼（部長も受け手もいない部署）");
    expect(items[1]?.textContent).toContain("受け手が作業中");
    expect(items[1]?.textContent).toContain("CEO に回した依頼（部長も受け手もいない部署）");
    expect(items[1]?.textContent).toContain("コメント：書き手に頼みます");
    expect(items[1]?.textContent).not.toContain("部長のコメント");
    expect(items[2]?.textContent).toContain("部長のレビュー待ち");
    expect(items[2]?.textContent).not.toContain("CEO");
  });
});

describe("5.8 の4 (3) 稼働状況：箱・タスクの一覧", () => {
  test("箱（動いているもの・上限）とタスクの数、トリガー、警告", async () => {
    renderApp({
      hash: "#/status",
      routes: {
        ...PENDING,
        "GET /status": ok(
          status({
            warnings: [
              { code: "W-002", message: "開発部は web.read で持ち出せます", source: "groups.yaml" },
            ],
          }),
        ),
        "GET /tasks": ok({ tasks: [] }),
      },
    });
    const boxes = await screen.findByRole("region", { name: /箱/ });
    expect(boxes.textContent).toContain("動いている箱：1 / 上限 3");
    expect(boxes.textContent).toContain("dev-implementer");
    expect(
      within(boxes)
        .getByRole("link", { name: id("t", 20) })
        .getAttribute("href"),
    ).toBe(`#/tasks/${id("t", 20)}`);
    const counts = screen.getByRole("region", { name: "状態ごとのタスクの数" });
    expect(counts.textContent).toContain("順番待ち2");
    expect(counts.textContent).toContain("完了5");
    expect(screen.getByRole("region", { name: "設定の警告" }).textContent).toContain(
      "W-002：開発部は web.read で持ち出せます",
    );
    expect(screen.getByText("morning-research")).toBeTruthy();
  });

  test("タスクの一覧：状態（点と言葉。D-200）・社員・目的・報告の要約・ファイル。詳細へのリンク", async () => {
    renderApp({
      hash: "#/status",
      routes: {
        ...PENDING,
        "GET /status": ok(status()),
        "GET /tasks": ok({
          tasks: [task(), task({ id: id("t", 11), status: "failed", error: "start_failed" })],
        }),
      },
    });
    const list = await screen.findByRole("region", { name: /タスクの一覧/ });
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(2));
    const [first, second] = within(list).getAllByRole("listitem");
    expect(first?.textContent).toContain("完了");
    expect(first?.querySelector(".status.tone-ok .status-dot")).not.toBeNull();
    expect(first?.textContent).toContain("README の誤字を直す");
    expect(first?.textContent).toContain("PR #12 を出しました。");
    expect(first?.textContent).toContain("notes/readme.md");
    expect(second?.textContent).toContain("失敗");
    expect(list.textContent).not.toMatch(/[✕✓▶◷●]/u);
    expect(
      within(first as HTMLElement)
        .getAllByRole("link")[0]
        ?.getAttribute("href"),
    ).toBe(`#/tasks/${id("t", 10)}`);
    expect(screen.getByRole("link", { name: "手動のタスクを作る" }).getAttribute("href")).toBe(
      "#/tasks/new",
    );
  });

  test("状態で絞ると、その状態だけを読み直す", async () => {
    const { api } = renderApp({
      hash: "#/status",
      routes: { ...PENDING, "GET /status": ok(status()), "GET /tasks": ok({ tasks: [task()] }) },
    });
    const select = (await screen.findByLabelText("状態で絞る")) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "running" } });
    await waitFor(() =>
      expect(
        api.calls.some((c) => c.path === "/tasks" && c.query.get("status") === "running"),
      ).toBe(true),
    );
  });
});

describe("D-202・D-203：稼働状況のタスクの一覧（まとめた絞り込み・やり直す）と警告から設定へ", () => {
  test("D-202：「うまく終わらなかったもの」「終わっていないもの」は、その状態をまとめて問い合わせる（aicoop tasks --status a,b と同じ）", async () => {
    const { api } = renderApp({
      hash: "#/status",
      routes: { ...PENDING, "GET /status": ok(status()), "GET /tasks": ok({ tasks: [task()] }) },
    });
    const select = (await screen.findByLabelText("状態で絞る")) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "unsuccessful" } });
    await waitFor(() =>
      expect(
        api.calls.some(
          (c) =>
            c.path === "/tasks" &&
            (c.query.get("status") ?? "").split(",").sort().join(",") ===
              "done_without_report,failed,timeout",
        ),
      ).toBe(true),
    );
    fireEvent.change(select, { target: { value: "unfinished" } });
    await waitFor(() =>
      expect(
        api.calls.some(
          (c) =>
            c.path === "/tasks" &&
            (c.query.get("status") ?? "").split(",").sort().join(",") ===
              "blocked_host_tool,queued,running,starting,waiting_limit",
        ),
      ).toBe(true),
    );
  });

  test("D-203：失敗・時間切れ・報告なしの行に「やり直す」（同じ中身の手動のタスクの画面）。完了・動いているものには出さない", async () => {
    renderApp({
      hash: "#/status",
      routes: {
        ...PENDING,
        "GET /status": ok(status()),
        "GET /tasks": ok({
          tasks: [
            task(),
            task({ id: id("t", 11), status: "failed", error: "start_failed" }),
            task({ id: id("t", 12), status: "timeout" }),
            task({ id: id("t", 13), status: "done_without_report" }),
            task({ id: id("t", 14), status: "running", ended_at: null }),
          ],
        }),
      },
    });
    const list = await screen.findByRole("region", { name: /タスクの一覧/ });
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(5));
    const retry = within(list).getAllByRole("link", { name: "やり直す" });
    expect(retry.map((a) => a.getAttribute("href"))).toEqual([
      `#/tasks/new?from=${id("t", 11)}`,
      `#/tasks/new?from=${id("t", 12)}`,
      `#/tasks/new?from=${id("t", 13)}`,
    ]);
  });

  test("D-203：設定の警告から、そのファイルを開いた設定の画面へ。設定の画面で扱えないファイルにはリンクを付けない", async () => {
    renderApp({
      hash: "#/status",
      routes: {
        ...PENDING,
        "GET /status": ok(
          status({
            warnings: [
              { code: "W-002", message: "開発部は web.read で持ち出せます", source: "groups.yaml" },
              { code: "W-009", message: "資格の権限が広すぎます", source: "secrets.json" },
            ],
          }),
        ),
        "GET /tasks": ok({ tasks: [] }),
      },
    });
    const warn = await screen.findByRole("region", { name: "設定の警告" });
    const links = within(warn).getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("#/settings?file=groups.yaml");
    expect(warn.textContent).toContain("資格の権限が広すぎます");
  });
});

describe("D-294 の3・D-298 の3：稼働状況の順番待ち", () => {
  test("待ちか動いているもののある部署を行にし、待ち・動いている数と同時の数・いちばん古い待ちと、待ちのある社員を出す（記号は使わない）", async () => {
    renderApp({
      hash: "#/status",
      routes: {
        ...PENDING,
        "GET /status": ok(status()),
        "GET /tasks": ok({ tasks: [] }),
        "GET /tickets": ok({ tickets: [] }),
      },
    });
    const region = await screen.findByRole("region", { name: "順番待ち" });
    const rows = within(region).getAllByRole("listitem");
    expect(rows).toHaveLength(1);
    const text = rows[0]?.textContent ?? "";
    expect(text).toContain("待ち 2 件");
    expect(text).toContain("部署 dev");
    expect(text).toContain("動いている 1 / 同時に 1・いちばん古い待ち 14 分");
    expect(text).toContain(
      "社員 dev-implementer：待ち 1 件（いちばん古い 3 分）・動いている 1 / 同時に 1",
    );
    expect(text).toContain(
      "社員 dev-reviewer：待ち 1 件（いちばん古い 14 分）・動いている 0 / 同時に 1",
    );
    expect(region.querySelector(".status-dot")).not.toBeNull();
    // 待ちも動いているものもない部署（sales）は出さない
    expect(region.textContent).not.toContain("部署 sales");
    expect(region.textContent).not.toMatch(/[✕✓▶◷●]/u);
  });

  test("待ちも動いているものもなければ「順番待ちはありません」", async () => {
    renderApp({
      hash: "#/status",
      routes: {
        ...PENDING,
        "GET /status": ok({
          ...status(),
          queue: {
            groups: [
              { group_id: "dev", waiting: 0, oldest_wait_minutes: null, running: 0, max_runs: 2 },
            ],
            members: [],
          },
        }),
        "GET /tasks": ok({ tasks: [] }),
        "GET /tickets": ok({ tickets: [] }),
      },
    });
    const region = await screen.findByRole("region", { name: "順番待ち" });
    expect(region.textContent).toContain("順番待ちはありません。");
  });

  test("長い待ちは時間と分で出す", () => {
    expect(waitText(59)).toBe("59 分");
    expect(waitText(60)).toBe("1 時間");
    expect(waitText(135)).toBe("2 時間 15 分");
  });
});
