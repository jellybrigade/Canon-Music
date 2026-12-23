import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../test/mocks/tauri")).coreModule);

import { onInvoke, resetTauriMocks } from "../test/mocks/tauri";
import { logPreviousExit } from "./previousExit";

beforeEach(() => {
  resetTauriMocks();
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("logPreviousExit", () => {
  it("puts how the last session ended in the app's logs", async () => {
    onInvoke("take_previous_exit", () => "[unix:1] killed by signal 15");
    await logPreviousExit();
    expect(vi.mocked(console.info).mock.calls).toEqual([["Previous session ended:\n[unix:1] killed by signal 15"]]);
  });

  it("logs nothing on a first launch", async () => {
    onInvoke("take_previous_exit", () => null);
    await logPreviousExit();
    expect(console.info).not.toHaveBeenCalled();
  });
});
