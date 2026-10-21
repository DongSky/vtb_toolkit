import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useState } from "react";

vi.mock("./youtube/service", () => ({ startYoutubeBridge: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue({}) }));
vi.mock("./components/DanmakuPanel", () => ({ default: () => {
  const [draft, setDraft] = useState("");
  return <input aria-label="chat draft" value={draft} onChange={(e) => setDraft(e.target.value)} />;
} }));
vi.mock("./components/RecorderPanel", () => ({ default: () => <p>Recorder content</p> }));
import App from "./App";

it("retains ongoing panel state when switching away and back", () => {
  render(<App />);
  fireEvent.change(screen.getByLabelText("chat draft"), { target: { value: "未发送的打点备注" } });
  fireEvent.click(screen.getByTestId("tab-recorder"));
  expect(screen.getByText("Recorder content")).toBeVisible();
  expect(screen.getByLabelText("chat draft")).not.toBeVisible();
  fireEvent.click(screen.getByTestId("tab-danmaku"));
  expect(screen.getByLabelText("chat draft")).toBeVisible();
  expect(screen.getByLabelText("chat draft")).toHaveValue("未发送的打点备注");
});
