// @vitest-environment jsdom
vi.mock("@tauri-apps/api/core", async () => (await import("../../../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../../../test/mocks/tauri")).eventModule);
vi.mock("../../../db", () => ({ getDb: vi.fn() }));

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LyricsTabPanel } from "./LyricsTabPanel";

function mount(lyricsError: Error | null, onRetryLyrics = () => {}) {
  render(
    <LyricsTabPanel
      lyricsLines={null}
      lyricsPlain={null}
      lyricsLoading={false}
      lyricsError={lyricsError}
      onRetryLyrics={onRetryLyrics}
      lyricsOffsetMs={0}
      lyricsSearchOpen={false}
      lyricsSearchArtist=""
      lyricsSearchTitle=""
      setLyricsSearchArtist={() => {}}
      setLyricsSearchTitle={() => {}}
      lyricsOverride={null}
      setLyricsOverride={() => {}}
      currentTrackArtist="my bloody valentine"
      currentTrackTitle="Only Shallow"
      onSeek={() => {}}
    />,
  );
}

afterEach(cleanup);

describe("LyricsTabPanel", () => {
  it("says the lyrics services could not be reached instead of claiming there are none", () => {
    const onRetry = vi.fn();
    mount(new TypeError("Load failed"), onRetry);
    expect(screen.getByText("Couldn't reach lyrics services")).toBeTruthy();
    expect(screen.queryByText("No lyrics found.")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("says no lyrics were found when every source answered", () => {
    mount(null);
    expect(screen.getByText("No lyrics found.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
