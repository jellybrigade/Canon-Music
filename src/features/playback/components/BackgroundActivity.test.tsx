// @vitest-environment jsdom
vi.mock("@tauri-apps/api/core", async () => (await import("../../../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../../../test/mocks/tauri")).eventModule);
vi.mock("../../../db", () => ({ getDb: vi.fn() }));
vi.mock("../store/waveformBackfill", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/waveformBackfill")>()),
  stopWaveformBackfill: vi.fn(),
}));
vi.mock("../../tags/lib/pullRun", () => ({ stopPullRuns: vi.fn() }));

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stopPullRuns } from "../../tags/lib/pullRun";
import { useTagsStore } from "../../tags/store/tags";
import { stopWaveformBackfill, useWaveformBackfillStore } from "../store/waveformBackfill";
import { BackgroundActivity } from "./BackgroundActivity";

const activity = () => document.querySelector(".activity");
const jobTexts = () => Array.from(document.querySelectorAll(".activity__job-text")).map((el) => el.textContent);

beforeEach(() => {
  useTagsStore.setState({ pullProgress: null });
  useWaveformBackfillStore.setState({ progress: null });
});

afterEach(() => {
  cleanup();
  vi.mocked(stopPullRuns).mockClear();
  vi.mocked(stopWaveformBackfill).mockClear();
});

describe("BackgroundActivity", () => {
  it("shows nothing while no background work runs", () => {
    render(<BackgroundActivity isDocked />);
    expect(activity()).toBeNull();
  });

  it("says each running job and its progress once", () => {
    useTagsStore.setState({ pullProgress: { done: 431, total: 1627 } });
    render(<BackgroundActivity isDocked />);
    expect(jobTexts()).toEqual(["Fetching metadata 431 / 1627"]);

    act(() => useWaveformBackfillStore.setState({ progress: { done: 3, total: 40 } }));
    expect(jobTexts()).toEqual(["Fetching metadata 431 / 1627", "Extracting waveforms 3 / 40"]);
    expect(activity()?.textContent?.match(/Fetching metadata/g)).toHaveLength(1);
  });

  it("calls a pass that only identifies albums by that name, not metadata", () => {
    useTagsStore.setState({ pullProgress: { done: 0, total: 5, isIdentifyOnly: true } });
    render(<BackgroundActivity isDocked />);
    expect(jobTexts()).toEqual(["Identifying albums 0 / 5"]);
    fireEvent.click(screen.getByRole("button", { name: "Stop identifying albums" }));
    expect(stopPullRuns).toHaveBeenCalledTimes(1);

    act(() => useTagsStore.setState({ pullProgress: { done: 0, total: 308, isIdentifyOnly: false } }));
    expect(jobTexts()).toEqual(["Fetching metadata 0 / 308"]);
  });

  it("stops each job from its own button", () => {
    useTagsStore.setState({ pullProgress: { done: 1, total: 2 } });
    useWaveformBackfillStore.setState({ progress: { done: 3, total: 40 } });
    render(<BackgroundActivity isDocked />);

    fireEvent.click(screen.getByRole("button", { name: "Stop fetching metadata" }));
    expect(stopPullRuns).toHaveBeenCalledTimes(1);
    expect(stopWaveformBackfill).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Stop extracting waveforms" }));
    expect(stopWaveformBackfill).toHaveBeenCalledTimes(1);
  });

  it("floats in the corner only when the player bar is away", () => {
    useTagsStore.setState({ pullProgress: { done: 1, total: 2 } });
    const { rerender } = render(<BackgroundActivity isDocked />);
    expect(document.querySelector(".activity--corner")).toBeNull();
    rerender(<BackgroundActivity isDocked={false} />);
    expect(document.querySelector(".activity--corner")).not.toBeNull();
  });
});
