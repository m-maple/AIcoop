/**
 * 5.8 の15の6・D-325：全体図の図のホバーと描き直し（画面共有越しにチカチカしないこと）
 */
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { type OverviewInput, overviewOf } from "../lib/overview.ts";
import { LAYOUT, layoutOverview } from "../lib/overview-layout.ts";
import { DIRECTORY, task } from "../testing/fixtures.ts";
import { OverviewMap } from "./OverviewMap.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function input(over: Partial<OverviewInput> = {}): OverviewInput {
  return {
    directory: DIRECTORY,
    queue: null,
    activeTasks: [],
    unsuccessful: [],
    holds: [],
    grants: [],
    tickets: [],
    conversations: [],
    ...over,
  };
}

/** あなた → レビューAI の線が1本ある図（実装AI には線がない） */
const WITH_FLOW = input({
  activeTasks: [
    task({ member_id: "dev-reviewer", trigger_kind: "manual", status: "running", ended_at: null }),
  ],
});

function props(i: OverviewInput) {
  const model = overviewOf(i);
  return { model, layout: layoutOverview(model) };
}

function link(root: HTMLElement, label: string): Element {
  const a = Array.from(root.querySelectorAll("a[aria-label]")).find((x) =>
    (x.getAttribute("aria-label") ?? "").startsWith(label),
  );
  if (a === undefined) throw new Error(label);
  return a;
}

const dimmed = (root: HTMLElement) =>
  root.querySelector("svg.ov-svg")?.classList.contains("has-hot") ?? false;

describe("5.8 の15の6・D-325 の4：カーソルを当てたときの濃い・薄い", () => {
  test("線のない社員の行にカーソルを当てても、図を薄くしない", () => {
    const { container } = render(<OverviewMap {...props(WITH_FLOW)} />);
    fireEvent.mouseEnter(link(container, "実装AI"));
    expect(dimmed(container)).toBe(false);
  });

  test("線のある行では、つながる線のほかを薄くする。離れても少しのあいだは戻さず、すぐ隣に入れば薄いまま", () => {
    vi.useFakeTimers();
    const { container } = render(<OverviewMap {...props(WITH_FLOW)} />);
    const reviewer = link(container, "レビューAI");
    fireEvent.mouseEnter(reviewer);
    expect(dimmed(container)).toBe(true);
    fireEvent.mouseLeave(reviewer);
    expect(dimmed(container)).toBe(true);
    // 線の札へ移る（入るのはすぐ）
    fireEvent.mouseEnter(link(container, "あなたの指示"));
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(dimmed(container)).toBe(true);
    fireEvent.mouseLeave(link(container, "あなたの指示"));
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(dimmed(container)).toBe(false);
  });

  test("社員の行の当たり判定は、行の高さいっぱい（行と行のあいだにすき間がない）", () => {
    const p = props(WITH_FLOW);
    const { container } = render(<OverviewMap {...p} />);
    const row = p.layout.cards.flatMap((c) => c.rows).find((r) => r.key === "member:dev-reviewer");
    const hit = link(container, "レビューAI").querySelector("rect.ov-row-hit");
    expect(hit?.getAttribute("y")).toBe(String(row?.rect.y));
    expect(hit?.getAttribute("height")).toBe(String(LAYOUT.rowH));
  });

  test("カーソルを当てていた線が読み直しで消えたら、当てていたことを忘れる（線が戻っても薄くしない）", () => {
    const { container, rerender } = render(<OverviewMap {...props(WITH_FLOW)} />);
    fireEvent.mouseEnter(link(container, "あなたの指示"));
    expect(dimmed(container)).toBe(true);
    rerender(<OverviewMap {...props(input())} />);
    expect(dimmed(container)).toBe(false);
    rerender(<OverviewMap {...props(WITH_FLOW)} />);
    expect(dimmed(container)).toBe(false);
  });
});

describe("5.8 の15の7・D-326：読み直しで描き直すとき", () => {
  test("図を描き直しても、枠のリスナーを付け直さない", () => {
    const { container, rerender } = render(<OverviewMap {...props(WITH_FLOW)} />);
    const frame = container.querySelector(".ov-frame");
    if (frame === null) throw new Error("枠がありません");
    const spy = vi.spyOn(frame, "addEventListener");
    rerender(<OverviewMap {...props(WITH_FLOW)} />);
    rerender(<OverviewMap {...props(input())} />);
    expect(spy).not.toHaveBeenCalled();
  });
});
