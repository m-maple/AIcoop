import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { ok } from "../testing/fake-api.ts";
import { status } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

const PENDING = { "GET /holds": ok({ holds: [] }), "GET /grants": ok({ grants: [] }) };

const comfy = (over: Record<string, unknown> = {}) => ({
  id: "comfyui",
  status: "stopped",
  started_at: null,
  started_by: null,
  message: null,
  managed: true,
  ...over,
});

describe("5.8 の4 (7)・5.12 の2：ホストの道具の画面", () => {
  test("状態（点と言葉。D-200）を出し、止まっていれば「起動する」で POST /host-tools/comfyui/start", async () => {
    const { api } = renderApp({
      hash: "#/host-tools",
      routes: { ...PENDING, "GET /status": ok(status({ host_tools: [comfy()] as never })) },
    });
    const list = await screen.findByRole("list", { name: "ホストの道具の一覧" });
    expect(list.textContent).toContain("止まっている");
    expect(list.textContent).not.toContain("−");
    expect(list.textContent).toContain("ComfyUI");
    api.on("POST /host-tools/comfyui/start", {
      status: 202,
      body: { tool: comfy({ status: "starting" }) },
    });
    fireEvent.click(within(list).getByRole("button", { name: "起動する" }));
    await waitFor(() =>
      expect(
        api.calls.some((c) => c.method === "POST" && c.path === "/host-tools/comfyui/start"),
      ).toBe(true),
    );
    expect(within(list).queryByRole("button", { name: "止める" })).toBeNull();
  });

  test("動いていれば、起動した者と「止める」。CEO が起動したら社員の ID を出す", async () => {
    const { api } = renderApp({
      hash: "#/host-tools",
      routes: {
        ...PENDING,
        "GET /status": ok(
          status({
            host_tools: [
              comfy({
                status: "running",
                started_at: "2026-11-28T00:00:00.000Z",
                started_by: "member:ceo",
              }),
            ] as never,
          }),
        ),
      },
    });
    const list = await screen.findByRole("list", { name: "ホストの道具の一覧" });
    expect(list.textContent).toContain("動いている");
    expect(list.querySelector(".status.tone-ok .status-dot")).not.toBeNull();
    expect(list.textContent).not.toMatch(/[✓✕▶◷−]/u);
    expect(list.textContent).toContain("社員 ceo");
    api.on("POST /host-tools/comfyui/stop", ok({ tool: comfy() }));
    fireEvent.click(within(list).getByRole("button", { name: "止める" }));
    await waitFor(() =>
      expect(
        api.calls.some((c) => c.method === "POST" && c.path === "/host-tools/comfyui/stop"),
      ).toBe(true),
    );
  });

  test("起動前の確認（5.12 の3）に通らなかったら、理由を出す（もう一度起動できる）", async () => {
    renderApp({
      hash: "#/host-tools",
      routes: {
        ...PENDING,
        "GET /status": ok(
          status({
            host_tools: [
              comfy({
                status: "refused",
                message:
                  "custom_nodes に ComfyUI-Manager（ComfyUI-Manager）があります。取り除いてください",
              }),
            ] as never,
          }),
        ),
      },
    });
    const list = await screen.findByRole("list", { name: "ホストの道具の一覧" });
    expect(list.textContent).toContain("起動前の確認に通らなかった");
    expect(list.querySelector(".status.tone-bad .status-dot")).not.toBeNull();
    expect(list.textContent).toContain("ComfyUI-Manager");
    expect(within(list).getByRole("button", { name: "起動する" })).toBeTruthy();
  });

  test("D-57：Windows の側の ComfyUI（managed: false）は「起動する」「止める」を出さず、Windows で起動・停止すると言う", async () => {
    for (const s of ["stopped", "running", "refused"]) {
      const { unmount } = renderApp({
        hash: "#/host-tools",
        routes: {
          ...PENDING,
          "GET /status": ok(
            status({
              host_tools: [
                comfy({
                  status: s,
                  managed: false,
                  message:
                    s === "refused"
                      ? "Windows の ComfyUI が --listen 127.0.0.1 で起動されていません"
                      : null,
                }),
              ] as never,
            }),
          ),
        },
      });
      const list = await screen.findByRole("list", { name: "ホストの道具の一覧" });
      expect(list.textContent).toContain("Windows で起動・停止");
      expect(within(list).queryByRole("button", { name: "起動する" })).toBeNull();
      expect(within(list).queryByRole("button", { name: "止める" })).toBeNull();
      if (s === "refused") {
        expect(list.textContent).toContain("使う前の確かめに通らなかった");
        expect(list.querySelector(".status.tone-bad")).not.toBeNull();
        expect(list.textContent).not.toContain("起動前の確認");
      }
      unmount();
    }
  });

  test("登録がなければ、host_tools.yaml に書くと言う", async () => {
    renderApp({ hash: "#/host-tools", routes: { ...PENDING, "GET /status": ok(status()) } });
    expect(await screen.findByText(/ホストの道具は登録されていません/)).toBeTruthy();
  });
});

describe("D-274：ホストの道具の画面に、ComfyUI の API のサービスとの違いを出す", () => {
  test("generate_image はプリセットだけで、API のサービスは任意のワークフローを送れることを出す", async () => {
    renderApp({
      hash: "#/host-tools",
      routes: { ...PENDING, "GET /status": ok(status({ host_tools: [comfy()] as never })) },
    });
    await screen.findByRole("list", { name: "ホストの道具の一覧" });
    expect(screen.getByText(/決めたプリセットの置き換えだけ/)).toBeTruthy();
    expect(screen.getByText(/任意のワークフローを送れ/)).toBeTruthy();
  });
});
