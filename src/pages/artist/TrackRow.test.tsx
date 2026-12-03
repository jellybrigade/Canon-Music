// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Server } from "../../types/server";
import type { TopTrack } from "./artistQueries";
import { TrackRow } from "./TrackRow";

afterEach(cleanup);

const server: Server = {
  id: "s1",
  type: "navidrome",
  url: "https://music.example",
  alt_url: null,
  display_name: "Home",
  username: "alice",
  created_at: "2026-01-01",
};

function track(over: Partial<TopTrack>): TopTrack {
  return {
    id: "t1",
    title: "Mother",
    artist: "Idles",
    duration: 228,
    album_name: null,
    album_id: null,
    artwork_url: null,
    play_count: null,
    played_at: null,
    replay_gain_track_gain: null,
    replay_gain_track_peak: null,
    replay_gain_album_gain: null,
    replay_gain_album_peak: null,
    ...over,
  };
}

function renderRow(over: Partial<TopTrack>, lastfmPlaycount?: number) {
  render(
    <TrackRow
      track={track(over)}
      rank={0}
      currentTrack={null}
      isPlaying={false}
      server={server}
      onPlay={() => {}}
      lastfmPlaycount={lastfmPlaycount}
    />,
  );
}

const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;

describe("TrackRow", () => {
  it("shows the library play count beside the length", () => {
    renderRow({ play_count: 30 });
    expect(text(".artist-track-playcount")).toBe("30×");
    expect(text(".artist-track-duration")).toBe("3:48");
  });

  it("shows Last.fm plays beside the length", () => {
    renderRow({ play_count: 30 }, 1200);
    expect(text(".artist-track-playcount")).toBe("1.2K plays");
    expect(text(".artist-track-duration")).toBe("3:48");
  });

  it("shows only the length for a track never played", () => {
    renderRow({ play_count: 0 });
    expect(text(".artist-track-playcount")).toBeNull();
    expect(text(".artist-track-duration")).toBe("3:48");
  });
});
