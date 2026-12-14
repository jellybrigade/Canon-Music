// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../test/mocks/tauri")).coreModule);

import { act, renderHook, waitFor } from "@testing-library/react";
import { invoke, onInvoke, resetTauriMocks } from "../test/mocks/tauri";
import { useCrashReport } from "./useCrashReport";

const clearCalls = () => invoke.mock.calls.filter(([cmd]) => cmd === "clear_crash_report");

beforeEach(() => {
  resetTauriMocks();
  onInvoke("read_crash_report", () => "[unix:1] panicked at src/stream.rs");
});

describe("useCrashReport", () => {
  it("opens Feedback with the crash report found at launch", async () => {
    const onFound = vi.fn();
    const { result } = renderHook(() => useCrashReport(onFound));

    await waitFor(() => expect(result.current.crashReport).toBe("[unix:1] panicked at src/stream.rs"));
    expect(onFound).toHaveBeenCalledTimes(1);
  });

  it("keeps the crash report for the next launch when Feedback closes without sending", async () => {
    const { result } = renderHook(() => useCrashReport(vi.fn()));
    await waitFor(() => expect(result.current.crashReport).not.toBeNull());

    act(() => result.current.dismissCrashReport());

    expect(result.current.crashReport).toBeNull();
    expect(clearCalls()).toHaveLength(0);
  });

  it("deletes the crash report once it was sent", async () => {
    const { result } = renderHook(() => useCrashReport(vi.fn()));
    await waitFor(() => expect(result.current.crashReport).not.toBeNull());

    act(() => result.current.crashReportSent());

    expect(clearCalls()).toEqual([["clear_crash_report", { report: "[unix:1] panicked at src/stream.rs" }]]);
  });

  it("opens nothing when the last session left no crash report", async () => {
    onInvoke("read_crash_report", () => null);
    const onFound = vi.fn();
    renderHook(() => useCrashReport(onFound));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith("read_crash_report"));
    expect(onFound).not.toHaveBeenCalled();
  });
});
