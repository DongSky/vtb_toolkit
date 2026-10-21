import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  convertFileSrc: (p: string) => `asset://localhost/${encodeURIComponent(p)}`,
}));

import ReviewPanel from "./ReviewPanel";

beforeEach(() => {
  invokeMock.mockReset();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

describe("ReviewPanel", () => {
  it("keeps exports bound to loaded data after editing the directory and seeks highlights", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "config_load") return Promise.resolve({});
      if (cmd === "review_load") return Promise.resolve({
        signals: { total_ms: 60000, window_ms: 10000, density: [1], audio: null },
        highlights: [{ start_ms: 10000, end_ms: 20000, score: 1, reason: "名场面", title: null }],
        video: "/original/video.mp4", clips: [],
      });
      if (cmd === "timestamps_export") return Promise.resolve("/original/timestamps.txt");
      return Promise.resolve(null);
    });
    render(<ReviewPanel />);
    fireEvent.change(screen.getByTestId("review-dir"), { target: { value: "/original" } });
    fireEvent.click(screen.getByTestId("review-load"));
    await screen.findByTestId("review-ts-export");
    fireEvent.change(screen.getByTestId("review-dir"), { target: { value: "/other" } });
    fireEvent.click(screen.getByTestId("review-ts-export"));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("timestamps_export", { dir: "/original" }));
    fireEvent.click(screen.getByRole("button", { name: /名场面/ }));
    const player = screen.getByTestId("review-player") as HTMLVideoElement;
    fireEvent.loadedMetadata(player);
    expect(player.currentTime).toBe(10);
    fireEvent.change(screen.getByLabelText("选区开始（秒）"), { target: { value: "12" } });
    fireEvent.change(screen.getByLabelText("选区结束（秒）"), { target: { value: "18" } });
    fireEvent.click(screen.getByTestId("review-export"));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("clip_export", {
      input: "/original/video.mp4", outputDir: "/original/clips", startMs: 12000, endMs: 18000, reencode: true,
    }));
  });

  it("places short signal arrays at their real window times, not across the entire recording", async () => {
    const ctx = { clearRect: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn() };
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    invokeMock.mockImplementation((cmd: string) => cmd === "review_load" ? Promise.resolve({
      signals: { total_ms: 60000, window_ms: 10000, density: [1, 2], audio: null },
      highlights: [], clips: [], video: null,
    }) : Promise.resolve(null));
    render(<ReviewPanel />);
    fireEvent.change(screen.getByTestId("review-dir"), { target: { value: "/short" } });
    fireEvent.click(screen.getByTestId("review-load"));
    await waitFor(() => expect(ctx.moveTo).toHaveBeenCalled());
    expect(ctx.moveTo.mock.calls[0][0]).toBeCloseTo(880 * 5000 / 60000);
    expect(ctx.lineTo.mock.calls[0][0]).toBeCloseTo(880 * 15000 / 60000);
  });
  it("loads analysis, shows highlights and stats report", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "config_load") return Promise.resolve({});
      if (cmd === "review_load")
        return Promise.resolve({
          signals: {
            window_ms: 10000,
            total_ms: 60000,
            density: [1, 5, 2],
            keyword: null,
            gift: null,
            audio: [0.1, 0.5, 0.2],
          },
          highlights: [
            {
              start_ms: 10000,
              end_ms: 20000,
              score: 0.9,
              reason: "弹幕密度峰值",
              title: "AI标题",
            },
          ],
          clips: ["/x/clips/clip_10s-20s.mp4"],
          video: "/x/rec.flv",
        });
      if (cmd === "stats_report")
        return Promise.resolve({
          danmaku_count: 42,
          unique_chatters: 7,
          sc_total: 30,
          gift_total: 5.5,
          revenue_total: 35.5,
          word_freq: [
            ["草", 20],
            ["哈哈哈", 8],
          ],
          top_chatters: [
            ["观众A", 15],
            ["观众B", 6],
          ],
        });
      return Promise.resolve();
    });
    render(<ReviewPanel />);
    fireEvent.change(screen.getByTestId("review-dir"), {
      target: { value: "/x/out" },
    });
    fireEvent.click(screen.getByTestId("review-load"));

    await waitFor(() =>
      expect(screen.getByTestId("review-canvas")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("review-highlights").textContent).toContain(
      "AI标题",
    );
    expect(screen.getByTestId("review-report").textContent).toContain(
      "弹幕 42 条",
    );
    expect(screen.getByTestId("review-report").textContent).toContain(
      "CNY 35.50",
    );
    // Word cloud + top chatters rendered from previously-ignored fields.
    expect(screen.getByTestId("word-cloud")).toBeInTheDocument();
    expect(screen.getByText("草")).toBeInTheDocument();
    expect(screen.getByTestId("review-top-chatters").textContent).toContain(
      "观众A",
    );
  });

  it("previews a recording before offline analysis via the asset protocol", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "config_load") return Promise.resolve({});
      if (cmd === "review_load")
        return Promise.resolve({
          signals: null,
          highlights: [],
          clips: ["/x/clips/a.mp4"],
          video: "/x/rec.flv",
        });
      return Promise.resolve(null);
    });
    render(<ReviewPanel />);
    fireEvent.change(screen.getByTestId("review-dir"), {
      target: { value: "/x/out" },
    });
    fireEvent.click(screen.getByTestId("review-load"));
    await waitFor(() =>
      expect(screen.getByTestId("review-preview-video")).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId("review-preview-video"));
    const player = screen.getByTestId("review-player") as HTMLVideoElement;
    expect(player.getAttribute("src")).toContain("asset://localhost/");
    // Clicking again closes it.
    fireEvent.click(screen.getByTestId("review-preview-video"));
    expect(screen.queryByTestId("review-player")).not.toBeInTheDocument();
  });

  it("shows load errors", async () => {
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "review_load" ? Promise.reject("目录不存在") : Promise.resolve({}),
    );
    render(<ReviewPanel />);
    fireEvent.change(screen.getByTestId("review-dir"), {
      target: { value: "/nope" },
    });
    fireEvent.click(screen.getByTestId("review-load"));
    await waitFor(() =>
      expect(screen.getByTestId("review-error")).toHaveTextContent(
        "目录不存在",
      ),
    );
  });

  it("renders 打点 + SC timeline entries and exports timestamps", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "config_load") return Promise.resolve({});
      if (cmd === "review_load")
        return Promise.resolve({
          signals: {
            window_ms: 10000,
            total_ms: 60000,
            density: [1, 5, 2],
            keyword: null,
            gift: null,
            audio: null,
          },
          highlights: [],
          clips: [],
          video: null,
        });
      if (cmd === "marker_timeline")
        return Promise.resolve({
          markers: [
            { at_ms: 15000, kind: "manual", source: "hotkey", note: "名场面" },
            { at_ms: 30000, kind: "auto", source: "realtime", note: "弹幕爆发" },
          ],
          events: [
            { at_ms: 5000, kind: "super_chat", label: "SC ¥30 观众A: 加油" },
          ],
        });
      if (cmd === "timestamps_export")
        return Promise.resolve("/x/out/timestamps.txt");
      return Promise.resolve(null);
    });
    render(<ReviewPanel />);
    fireEvent.change(screen.getByTestId("review-dir"), {
      target: { value: "/x/out" },
    });
    fireEvent.click(screen.getByTestId("review-load"));

    await waitFor(() =>
      expect(screen.getByTestId("review-markers")).toBeInTheDocument(),
    );
    const list = screen.getByTestId("review-markers").textContent!;
    expect(list).toContain("名场面");
    expect(list).toContain("SC ¥30");
    // Sorted by time: SC (5s) before manual marker (15s).
    expect(list.indexOf("SC ¥30")).toBeLessThan(list.indexOf("名场面"));

    fireEvent.click(screen.getByTestId("review-ts-export"));
    await waitFor(() =>
      expect(screen.getByTestId("review-export-msg")).toHaveTextContent(
        "时间戳清单已导出",
      ),
    );
    expect(invokeMock).toHaveBeenCalledWith("timestamps_export", {
      dir: "/x/out",
    });
  });

  it("exports editor projects (FCPXML / 剪映 / 素材包)", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "config_load") return Promise.resolve({});
      if (cmd === "review_load")
        return Promise.resolve({
          signals: {
            window_ms: 10000,
            total_ms: 60000,
            density: [1, 5, 2],
            keyword: null,
            gift: null,
            audio: null,
          },
          highlights: [
            {
              start_ms: 10000,
              end_ms: 20000,
              score: 0.9,
              reason: "峰值",
              title: "名场面",
            },
          ],
          clips: [],
          video: "/x/rec.flv",
        });
      if (cmd === "fcpxml_export") return Promise.resolve("/x/out/highlights.fcpxml");
      if (cmd === "jianying_export") return Promise.resolve("/x/out/jianying/s");
      if (cmd === "asset_bundle_export")
        return Promise.resolve({ dir: "/x/out/素材包", files: ["a", "b"] });
      return Promise.resolve(null);
    });
    render(<ReviewPanel />);
    fireEvent.change(screen.getByTestId("review-dir"), {
      target: { value: "/x/out" },
    });
    fireEvent.click(screen.getByTestId("review-load"));
    await waitFor(() =>
      expect(screen.getByTestId("review-fcpxml-export")).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByTestId("review-fcpxml-export"));
    await waitFor(() =>
      expect(screen.getByTestId("review-export-msg")).toHaveTextContent(
        "FCPXML 已导出",
      ),
    );

    fireEvent.click(screen.getByTestId("review-jianying-export"));
    await waitFor(() =>
      expect(screen.getByTestId("review-export-msg")).toHaveTextContent(
        "剪映草稿已导出",
      ),
    );

    fireEvent.click(screen.getByTestId("review-bundle-export"));
    await waitFor(() =>
      expect(screen.getByTestId("review-export-msg")).toHaveTextContent(
        "素材包已导出 (2 个文件)",
      ),
    );
  });

  it("review loads fine when marker timeline is unavailable", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "config_load") return Promise.resolve({});
      if (cmd === "review_load")
        return Promise.resolve({
          signals: {
            window_ms: 10000,
            total_ms: 60000,
            density: [1, 2],
            keyword: null,
            gift: null,
            audio: null,
          },
          highlights: [],
          clips: [],
          video: null,
        });
      if (cmd === "marker_timeline") return Promise.reject("无会话");
      return Promise.resolve(null);
    });
    render(<ReviewPanel />);
    fireEvent.change(screen.getByTestId("review-dir"), {
      target: { value: "/x/out" },
    });
    fireEvent.click(screen.getByTestId("review-load"));
    await waitFor(() =>
      expect(screen.getByTestId("review-canvas")).toBeInTheDocument(),
    );
    expect(screen.queryByTestId("review-markers")).not.toBeInTheDocument();
  });
});
