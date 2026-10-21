import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const invokeMock = vi.fn();
const listenHandlers: Record<string, (e: { payload: unknown }) => void> = {};

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, cb: (e: { payload: unknown }) => void) => {
    listenHandlers[name] = cb;
    return Promise.resolve(() => delete listenHandlers[name]);
  },
}));

import DanmakuPanel from "./DanmakuPanel";
import RecorderPanel from "./RecorderPanel";
import OfflinePanel from "./OfflinePanel";

beforeEach(() => {
  invokeMock.mockReset();
  localStorage.clear();
  for (const k of Object.keys(listenHandlers)) delete listenHandlers[k];
});

describe("DanmakuPanel", () => {
  it("synchronizes room connections started elsewhere and exposes reconnection state", async () => {
    let rooms: number[] = [];
    invokeMock.mockImplementation((cmd: string) => Promise.resolve(cmd === "danmaku_status" ? rooms : []));
    render(<DanmakuPanel />);
    rooms = [77];
    await act(async () => listenHandlers["danmaku://status"]({ payload: { room_id: 77, connected: false, message: "3s 后重连 (第2次)" } }));
    expect(screen.getByTestId("dm-connected")).toHaveTextContent("77");
    expect(screen.getByTestId("dm-connected")).toHaveTextContent("重连");
  });
  it("connects a room via the danmaku_connect command", async () => {
    invokeMock.mockResolvedValue([]);
    render(<DanmakuPanel />);
    fireEvent.change(screen.getByTestId("dm-room"), {
      target: { value: "12345" },
    });
    fireEvent.click(screen.getByTestId("dm-connect"));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("danmaku_connect", {
        roomId: 12345,
      }),
    );
  });

  it("shows backend errors", async () => {
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "danmaku_connect"
        ? Promise.reject("boom")
        : Promise.resolve([]),
    );
    render(<DanmakuPanel />);
    fireEvent.change(screen.getByTestId("dm-room"), {
      target: { value: "1" },
    });
    fireEvent.click(screen.getByTestId("dm-connect"));
    await waitFor(() =>
      expect(screen.getByTestId("dm-error")).toHaveTextContent("boom"),
    );
  });

  it("renders incoming danmaku events from the event channel", async () => {
    invokeMock.mockResolvedValue([]);
    render(<DanmakuPanel />);
    await waitFor(() => expect(listenHandlers["danmaku://event"]).toBeDefined());
    listenHandlers["danmaku://event"]({
      payload: {
        kind: "danmaku",
        room_id: 1,
        uid: 9,
        username: "测试君",
        text: "初见！",
        timestamp: new Date().toISOString(),
        medal: null,
        guard_level: 0,
        is_admin: false,
        emoticon: null,
      },
    });
    await waitFor(() =>
      expect(screen.getByText("初见！")).toBeInTheDocument(),
    );
  });

  it("打点 button targets the active recording room and toasts on marker events", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "marker_sources") return Promise.resolve(["bilibili:320"]);
      if (cmd === "danmaku_status" || cmd === "danmaku_timer_status")
        return Promise.resolve([]);
      if (cmd === "danmaku_translate_status") return Promise.resolve(null);
      return Promise.resolve(undefined);
    });
    render(<DanmakuPanel />);
    // Button enables once a recording session exists.
    await waitFor(() =>
      expect(screen.getByTestId("dm-marker-add")).toBeEnabled(),
    );
    fireEvent.change(screen.getByTestId("dm-marker-note"), {
      target: { value: "名场面" },
    });
    fireEvent.click(screen.getByTestId("dm-marker-add"));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("marker_add_source", {
        key: "bilibili:320",
        note: "名场面",
      }),
    );

    // Marker event (from any source) shows the toast.
    await waitFor(() => expect(listenHandlers["marker://added"]).toBeDefined());
    listenHandlers["marker://added"]({
      payload: { room_id: 320, kind: "manual", source: "hotkey", note: null },
    });
    await waitFor(() =>
      expect(screen.getByTestId("dm-marker-toast")).toHaveTextContent(
        "已打点 bilibili:320",
      ),
    );
  });

  it("打点 button disabled without an active recording session", async () => {
    invokeMock.mockResolvedValue([]);
    render(<DanmakuPanel />);
    await waitFor(() =>
      expect(screen.getByTestId("dm-marker-add")).toBeDisabled(),
    );
  });

  it("starts auto-translation and attaches translations by tid", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "danmaku_translate_status") return Promise.resolve(null);
      if (cmd === "danmaku_status" || cmd === "danmaku_timer_status")
        return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    render(<DanmakuPanel />);
    await waitFor(() =>
      expect(listenHandlers["danmaku://translation"]).toBeDefined(),
    );
    fireEvent.click(screen.getByTestId("dm-translate-toggle"));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("danmaku_translate_start", {
        options: { target_lang: "ja" },
      }),
    );
    // Event with tid, then its translation arrives.
    listenHandlers["danmaku://event"]({
      payload: {
        kind: "danmaku",
        room_id: 1,
        uid: 9,
        username: "测试君",
        text: "主播好可爱",
        timestamp: new Date().toISOString(),
        medal: null,
        guard_level: 0,
        is_admin: false,
        emoticon: null,
        tid: 5,
      },
    });
    listenHandlers["danmaku://translation"]({
      payload: { tid: 5, translated: "かわいい配信者" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("dm-translated")).toHaveTextContent(
        "かわいい配信者",
      ),
    );
  });

  it("场控: sends a danmaku and toggles auto-thank", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "danmaku_autothank_get")
        return Promise.resolve({
          thank_gift: false,
          thank_guard: false,
          thank_sc: false,
          gift_template: "感谢 {user} 投喂的 {gift} ×{count}！",
          guard_template: "感谢 {user} 开通{level}！",
          sc_template: "感谢 {user} 的SC！",
          min_gift_price: 0,
        });
      if (cmd === "danmaku_translate_status") return Promise.resolve(null);
      if (cmd === "danmaku_status" || cmd === "danmaku_timer_status")
        return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    render(<DanmakuPanel />);
    fireEvent.change(screen.getByTestId("dm-room"), {
      target: { value: "320" },
    });
    fireEvent.click(screen.getByTestId("dm-ctrl-toggle"));
    await waitFor(() =>
      expect(screen.getByTestId("dm-thank-gift")).toBeInTheDocument(),
    );

    fireEvent.change(screen.getByTestId("dm-send-text"), {
      target: { value: "前排" },
    });
    fireEvent.click(screen.getByTestId("dm-send-btn"));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("danmaku_send", {
        roomId: 320,
        text: "前排",
      }),
    );

    fireEvent.click(screen.getByTestId("dm-thank-gift"));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        "danmaku_autothank_set",
        expect.objectContaining({
          config: expect.objectContaining({ thank_gift: true }),
        }),
      ),
    );
  });

  it("场控: starts a timed announcement", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "danmaku_translate_status") return Promise.resolve(null);
      if (cmd === "danmaku_status") return Promise.resolve([]);
      if (cmd === "danmaku_timer_status") return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    render(<DanmakuPanel />);
    fireEvent.change(screen.getByTestId("dm-room"), {
      target: { value: "320" },
    });
    fireEvent.click(screen.getByTestId("dm-ctrl-toggle"));
    fireEvent.change(screen.getByTestId("dm-timer-text"), {
      target: { value: "关注主播喵" },
    });
    fireEvent.click(screen.getByTestId("dm-timer-toggle"));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("danmaku_timer_start", {
        roomId: 320,
        text: "关注主播喵",
        intervalSecs: 300,
      }),
    );
  });

  it("theme selector switches theme and editor saves custom theme", async () => {
    invokeMock.mockResolvedValue([]);
    render(<DanmakuPanel />);
    const select = screen.getByTestId("dm-theme-select") as HTMLSelectElement;
    expect(select.options.length).toBe(3);
    fireEvent.click(screen.getByTestId("dm-edit-theme"));
    fireEvent.click(screen.getByTestId("theme-save"));
    // A new custom theme appears in the selector and is selected.
    await waitFor(() => expect(select.options.length).toBe(4));
    expect(select.value.startsWith("custom:")).toBe(true);
  });
});

describe("RecorderPanel", () => {
  it("explains why recording is disabled until an output directory is set", async () => {
    invokeMock.mockResolvedValue([]);
    render(<RecorderPanel />);
    fireEvent.change(screen.getByTestId("rec-platform-url"), { target: { value: "https://www.youtube.com/watch?v=rFZHOHl-L8A" } });
    expect(screen.getByTestId("rec-platform-start")).toBeDisabled();
    expect(screen.getByText("请先在录制页设置输出目录")).toBeVisible();
    fireEvent.change(screen.getByTestId("rec-dir"), { target: { value: "D:/recordings" } });
    expect(screen.getByTestId("rec-platform-start")).toBeEnabled();
    expect(screen.queryByText("请先在录制页设置输出目录")).not.toBeInTheDocument();
  });

  it("starts monitoring with segmentation options", async () => {
    invokeMock.mockResolvedValue([]);
    render(<RecorderPanel />);
    fireEvent.change(screen.getByTestId("rec-room"), {
      target: { value: "42" },
    });
    fireEvent.change(screen.getByTestId("rec-dir"), {
      target: { value: "/tmp/rec" },
    });
    fireEvent.change(screen.getByTestId("rec-segment-mode"), {
      target: { value: "duration" },
    });
    fireEvent.change(screen.getByTestId("rec-segment-value"), {
      target: { value: "600" },
    });
    fireEvent.click(screen.getByTestId("rec-start"));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("recorder_start", {
        options: {
          room_id: 42,
          output_dir: "/tmp/rec",
          segment_mode: "duration",
          segment_value: 600,
        },
      }),
    );
  });

  it("logs recorder lifecycle events", async () => {
    invokeMock.mockResolvedValue([]);
    render(<RecorderPanel />);
    await waitFor(() =>
      expect(listenHandlers["recorder://event"]).toBeDefined(),
    );
    listenHandlers["recorder://event"]({
      payload: { kind: "started", room_id: 42, output_dir: "/tmp/rec/x" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("rec-log").textContent).toContain(
        "房间 42 开始录制",
      ),
    );
    listenHandlers["recorder://event"]({
      payload: {
        kind: "stopped",
        room_id: 42,
        total_bytes: 1048576 * 10,
        segments: 2,
      },
    });
    await waitFor(() =>
      expect(screen.getByTestId("rec-log").textContent).toContain(
        "录制结束（2 段, 10.0 MB）",
      ),
    );
  });
});

describe("OfflinePanel", () => {
  it("requires input/output/model before starting", () => {
    render(<OfflinePanel />);
    expect(screen.getByTestId("off-start")).toBeDisabled();
  });

  it("invokes offline_process and shows progress + done", async () => {
    invokeMock.mockResolvedValue(undefined);
    render(<OfflinePanel />);
    fireEvent.change(screen.getByTestId("off-input"), {
      target: { value: "/rec/full.flv" },
    });
    fireEvent.change(screen.getByTestId("off-output"), {
      target: { value: "/rec/out" },
    });
    fireEvent.change(screen.getByTestId("off-model"), {
      target: { value: "/models/ggml-small.bin" },
    });
    fireEvent.click(screen.getByTestId("off-semantic-highlights"));
    fireEvent.click(screen.getByTestId("off-visual-highlights"));
    fireEvent.click(screen.getByTestId("off-start"));
    await waitFor(() =>
      expect(
        invokeMock.mock.calls.some((c) => c[0] === "offline_process"),
      ).toBe(true),
    );
    const call = invokeMock.mock.calls.find((c) => c[0] === "offline_process")!;
    expect(call[1].options.input).toBe("/rec/full.flv");
    expect(call[1].options.model_path).toBe("/models/ggml-small.bin");
    expect(call[1].options.semantic_highlights).toBe(true);
    expect(call[1].options.visual_highlights).toBe(true);
    expect(call[1].options.ai_pre_roll_secs).toBe(8);
    expect(call[1].options.ai_post_roll_secs).toBe(12);
    expect(call[1].options.visual_sample_secs).toBe(20);
    expect(call[1].options.ai_max_clips).toBe(24);

    listenHandlers["job://progress"]({
      payload: {
        job_id: call[1].options.job_id,
        stage: "Transcribe",
        fraction: 0.5,
        message: "语音识别",
      },
    });
    await waitFor(() =>
      expect(screen.getByTestId("off-progress").textContent).toContain(
        "语音识别 50%",
      ),
    );

    listenHandlers["job://done"]({
      payload: {
        job_id: call[1].options.job_id,
        ok: true,
        message: "done",
        transcript_segments: 12,
        translations: 12,
        highlights: 3,
        clips: 3,
      },
    });
    await waitFor(() =>
      expect(screen.getByTestId("off-done").textContent).toContain(
        "12 段字幕",
      ),
    );
  });
});
