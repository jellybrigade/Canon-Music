// @vitest-environment jsdom
vi.mock("../lib/updater", () => ({ checkForUpdate: vi.fn() }));

import type { Update } from "@tauri-apps/plugin-updater";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkForUpdate } from "../lib/updater";
import { useUpdateOffer } from "./useUpdateOffer";

const TEN_MINUTES = 10 * 60 * 1000;

function fakeUpdate(version: string) {
  return { version, close: vi.fn(() => Promise.resolve()) };
}

function offer(update: ReturnType<typeof fakeUpdate>) {
  vi.mocked(checkForUpdate).mockResolvedValueOnce(update as unknown as Update);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(checkForUpdate).mockReset();
  vi.mocked(checkForUpdate).mockResolvedValue(null);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function tick() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
  });
}

describe("useUpdateOffer", () => {
  it("does not offer a version again after Later", async () => {
    const first = fakeUpdate("1.1.0");
    offer(first);
    const { result } = renderHook(() => useUpdateOffer(true, "10"));
    await act(async () => {});
    expect(result.current.pendingUpdate?.version).toBe("1.1.0");

    act(() => result.current.dismissPendingUpdate());
    const again = fakeUpdate("1.1.0");
    offer(again);
    await tick();

    expect(checkForUpdate).toHaveBeenCalledTimes(2);
    expect(result.current.pendingUpdate).toBeNull();
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(again.close).toHaveBeenCalledTimes(1);
  });

  it("offers a newer version after Later on an older one", async () => {
    offer(fakeUpdate("1.1.0"));
    const { result } = renderHook(() => useUpdateOffer(true, "10"));
    await act(async () => {});
    act(() => result.current.dismissPendingUpdate());

    offer(fakeUpdate("1.2.0"));
    await tick();

    expect(result.current.pendingUpdate?.version).toBe("1.2.0");
  });

  it("keeps the shown update and releases a repeat found while it is open", async () => {
    const shown = fakeUpdate("1.1.0");
    offer(shown);
    const { result } = renderHook(() => useUpdateOffer(true, "10"));
    await act(async () => {});

    const repeat = fakeUpdate("1.1.0");
    offer(repeat);
    await tick();

    expect(result.current.pendingUpdate).toBe(shown);
    expect(shown.close).not.toHaveBeenCalled();
    expect(repeat.close).toHaveBeenCalledTimes(1);
  });
});
