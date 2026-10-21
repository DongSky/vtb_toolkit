import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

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

import SubtitlePanel from "./SubtitlePanel";

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  for (const k of Object.keys(listenHandlers)) delete listenHandlers[k];
});

describe("SubtitlePanel", () => {
  it("requires room and model before start", () => {
    render(<SubtitlePanel />);
    expect(screen.getByTestId("sub-start")).toBeDisabled();
  });

  it("starts live subtitles with options", async () => {
    invokeMock.mockResolvedValue(undefined);
    render(<SubtitlePanel />);
    fireEvent.change(screen.getByTestId("sub-room"), {
      target: { value: "77" },
    });
    fireEvent.change(screen.getByTestId("sub-model"), {
      target: { value: "/m/ggml-small.bin" },
    });
    fireEvent.change(screen.getByLabelText("语音识别语种"), { target: { value: "ja" } });
    fireEvent.click(screen.getByTestId("sub-translate"));
    fireEvent.change(screen.getByLabelText("翻译目标语种"), { target: { value: "en" } });
    fireEvent.click(screen.getByTestId("sub-start"));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("live_subtitle_start", {
        requestId: expect.any(String),
        options: {
          room_id: 77,
          model_path: "/m/ggml-small.bin",
          asr_lang: "ja",
          target_lang: "en",
          translate: true,
          llm_provider: undefined,
          llm_base_url: undefined,
          llm_model: undefined,
          hotword_tables: [],
        },
      }),
    );
    // Toggles to stop button.
    expect(screen.getByTestId("sub-stop")).toBeInTheDocument();
  });

  it("renders incoming subtitle segments with translation", async () => {
    render(<SubtitlePanel />);
    await waitFor(() =>
      expect(listenHandlers["subtitle://segment"]).toBeDefined(),
    );
    listenHandlers["subtitle://segment"]({
      payload: {
        room_id: 77,
        start_ms: 12_500,
        end_ms: 15_000,
        text: "こんばんは",
        lang: "ja",
        translated: "晚上好",
      },
    });
    await waitFor(() => {
      expect(screen.getByText("こんばんは")).toBeInTheDocument();
      expect(screen.getByText("晚上好")).toBeInTheDocument();
      expect(screen.getByText("12.5s")).toBeInTheDocument();
    });
  });

  it("shows start errors", async () => {
    invokeMock.mockRejectedValue("model not found");
    render(<SubtitlePanel />);
    fireEvent.change(screen.getByTestId("sub-room"), {
      target: { value: "1" },
    });
    fireEvent.change(screen.getByTestId("sub-model"), {
      target: { value: "/nope.bin" },
    });
    fireEvent.click(screen.getByTestId("sub-start"));
    await waitFor(() =>
      expect(screen.getByTestId("sub-error")).toHaveTextContent(
        "model not found",
      ),
    );
    expect(screen.getByTestId("sub-start")).toBeEnabled();
    expect(screen.getByTestId("sub-start")).toHaveTextContent("开始");
  });

  it("shows the current startup stage and recovers after a timeout", async () => {
    let rejectStart!: (error: string) => void;
    invokeMock.mockImplementation((cmd: string) => cmd === "live_subtitle_start"
      ? new Promise((_, reject) => { rejectStart = reject; })
      : Promise.resolve(undefined));
    render(<SubtitlePanel />);
    fireEvent.change(screen.getByTestId("sub-room"), { target: { value: "77" } });
    fireEvent.change(screen.getByTestId("sub-model"), { target: { value: "/m/ggml-small.bin" } });
    fireEvent.click(screen.getByTestId("sub-start"));
    await waitFor(() => expect(rejectStart).toBeDefined());
    const requestId = invokeMock.mock.calls.find(([cmd]) => cmd === "live_subtitle_start")![1].requestId;
    listenHandlers["subtitle://starting"]({ payload: { request_id: requestId, stage: "加载 Whisper 模型" } });
    await waitFor(() => expect(screen.getByTestId("sub-start")).toHaveTextContent("加载 Whisper 模型"));
    expect(screen.getByTestId("sub-start")).toBeDisabled();
    rejectStart("加载 Whisper 模型超时，请检查网络或模型后重试");
    await waitFor(() => expect(screen.getByTestId("sub-error")).toHaveTextContent("加载 Whisper 模型超时"));
    expect(screen.getByTestId("sub-start")).toBeEnabled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("shows audio failures from an active subtitle task", async () => {
    render(<SubtitlePanel />);
    await waitFor(() => expect(listenHandlers["subtitle://error"]).toBeDefined());
    listenHandlers["subtitle://error"]({ payload: { room_key: "bilibili:77", message: "读取直播音频超时" } });
    await waitFor(() => expect(screen.getByTestId("sub-error")).toHaveTextContent("读取直播音频超时"));
  });
});
