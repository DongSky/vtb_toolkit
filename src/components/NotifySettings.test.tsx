import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
import NotifySettings from "./NotifySettings";

beforeEach(() => { invoke.mockReset(); invoke.mockResolvedValue({}); });

it("reports failed saves and allows a retry without losing entered settings", async () => {
  invoke.mockImplementation((cmd: string) => cmd === "config_set" ? Promise.reject("disk full") : Promise.resolve({}));
  render(<NotifySettings />);
  await waitFor(() => expect(screen.getByTestId("notify-save")).toBeEnabled());
  fireEvent.change(screen.getByTestId("notify-bark"), { target: { value: "local-test-key" } });
  fireEvent.click(screen.getByTestId("notify-save"));
  expect(await screen.findByRole("alert")).toHaveTextContent("disk full");
  expect(screen.getByTestId("notify-bark")).toHaveValue("local-test-key");
  invoke.mockResolvedValue({});
  fireEvent.click(screen.getByTestId("notify-save"));
  await waitFor(() => expect(screen.getByTestId("notify-save")).toHaveTextContent("已保存"));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("rejects incomplete Telegram settings and malformed webhooks before saving", async () => {
  render(<NotifySettings />);
  await waitFor(() => expect(screen.getByTestId("notify-save")).toBeEnabled());
  fireEvent.change(screen.getByTestId("notify-tg-token"), { target: { value: "token" } });
  fireEvent.click(screen.getByTestId("notify-save"));
  expect(screen.getByRole("alert")).toHaveTextContent("必须同时填写");
  fireEvent.change(screen.getByTestId("notify-tg-chat"), { target: { value: "chat" } });
  fireEvent.change(screen.getByTestId("notify-webhooks"), { target: { value: "file:///test" } });
  fireEvent.click(screen.getByTestId("notify-save"));
  expect(screen.getByRole("alert")).toHaveTextContent("HTTP 或 HTTPS");
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "config_set")).toHaveLength(0);
});
