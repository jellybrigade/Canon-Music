// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import type React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../../../test/mocks/tauri")).eventModule);

import { usePlayerStore } from "../store/player";
import { isProgressJump, useSeekBar } from "./useSeekBar";

describe("isProgressJump", () => {
  const DURATION = 100;

  it("treats one poll's forward advance as playback, not a jump", () => {
    expect(isProgressJump(0.5, 0.502, DURATION)).toBe(false);
  });

  it("treats any backward move as a jump", () => {
    expect(isProgressJump(0.5, 0.1, DURATION)).toBe(true);
  });

  it("treats a forward move larger than a poll as a jump", () => {
    expect(isProgressJump(0.1, 0.6, DURATION)).toBe(true);
  });

  it("treats no movement as playback", () => {
    expect(isProgressJump(0.5, 0.5, DURATION)).toBe(false);
  });
});

describe("useSeekBar", () => {
  const originalSeek = usePlayerStore.getState().seek;

  afterEach(() => {
    cleanup();
    usePlayerStore.setState({ elapsed: 0, seek: originalSeek });
  });

  function mockSeek() {
    const seek = vi.fn((_seconds: number) => Promise.resolve());
    usePlayerStore.setState({ seek });
    return seek;
  }

  function renderBar(duration: number, rect = { left: 100, width: 400 }) {
    const hook = renderHook(() => useSeekBar(duration));
    const bar = document.createElement("div");
    bar.getBoundingClientRect = () => new DOMRect(rect.left, 0, rect.width, 10);
    hook.result.current.barRef.current = bar;
    return hook;
  }

  function click(hook: ReturnType<typeof renderBar>, clientX: number) {
    hook.result.current.sliderProps.onClick({ clientX } as React.MouseEvent<HTMLDivElement>);
  }

  function press(hook: ReturnType<typeof renderBar>, key: string) {
    const preventDefault = vi.fn();
    hook.result.current.sliderProps.onKeyDown({
      key,
      preventDefault,
    } as unknown as React.KeyboardEvent<HTMLDivElement>);
    return preventDefault;
  }

  it("seeks to the clicked fraction of the track", () => {
    const seek = mockSeek();
    const hook = renderBar(200);
    click(hook, 200);
    expect(seek).toHaveBeenCalledTimes(1);
    expect(seek).toHaveBeenCalledWith(50);
  });

  it("clamps a click outside the bar to its start or end", () => {
    const seek = mockSeek();
    const hook = renderBar(200);
    click(hook, 50);
    click(hook, 900);
    expect(seek.mock.calls).toEqual([[0], [200]]);
  });

  it("steps arrow keys by a twentieth of the track, clamped to its ends", () => {
    const seek = mockSeek();
    usePlayerStore.setState({ elapsed: 195 });
    const hook = renderBar(200);
    press(hook, "ArrowRight");
    press(hook, "ArrowUp");
    press(hook, "ArrowLeft");
    press(hook, "ArrowDown");
    expect(seek.mock.calls).toEqual([[200], [200], [185], [185]]);

    usePlayerStore.setState({ elapsed: 4 });
    hook.rerender();
    press(hook, "ArrowLeft");
    expect(seek).toHaveBeenLastCalledWith(0);
  });

  it("jumps to the start on Home and the end on End", () => {
    const seek = mockSeek();
    usePlayerStore.setState({ elapsed: 80 });
    const hook = renderBar(200);
    expect(press(hook, "Home")).toHaveBeenCalledTimes(1);
    expect(press(hook, "End")).toHaveBeenCalledTimes(1);
    expect(seek.mock.calls).toEqual([[0], [200]]);
  });

  it("leaves other keys to the page", () => {
    const seek = mockSeek();
    const hook = renderBar(200);
    expect(press(hook, "Tab")).not.toHaveBeenCalled();
    expect(seek).not.toHaveBeenCalled();
  });

  it("does nothing and reads as disabled while the duration is unknown", () => {
    const seek = mockSeek();
    const hook = renderBar(0);
    click(hook, 300);
    expect(press(hook, "End")).not.toHaveBeenCalled();
    expect(seek).not.toHaveBeenCalled();
    expect(hook.result.current.sliderProps["aria-disabled"]).toBe(true);
    expect(hook.result.current.sliderProps.tabIndex).toBe(-1);
  });

  it("never reports a position past the end of the track", () => {
    usePlayerStore.setState({ elapsed: 245 });
    const { result } = renderHook(() => useSeekBar(243));
    expect(result.current.sliderProps["aria-valuenow"]).toBe(243);
    expect(result.current.sliderProps["aria-valuetext"]).toBe("4:03 of 4:03");
  });
});
