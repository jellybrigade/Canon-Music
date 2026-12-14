// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../../test/mocks/tauri")).eventModule);
vi.mock("../../db", () => ({ getDb: vi.fn() }));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { getDb } from "../../db";
import type { ServerWithCredential } from "../../hooks/useServer";
import { resetTauriMocks } from "../../test/mocks/tauri";
import { createMigratedTestDb, type FakeDatabase } from "../../test/sqlite";
import { usePlayerStore } from "../playback/store/player";
import type { CurrentTrack } from "../playback/store/playerTypes";
import { PlaylistDetail } from "./PlaylistDetail";
import type { PlaylistRow } from "./usePlaylists";

const SWC: ServerWithCredential = {
  server: {
    id: "srv-a",
    type: "navidrome",
    url: "https://music.example",
    alt_url: null,
    display_name: "Home",
    username: "marcel",
    created_at: "2026-01-01T00:00:00Z",
  },
  credential: { type: "md5", token: "tok", salt: "salt" },
};

const PLAYLIST: PlaylistRow = {
  id: "srv-a:pl",
  server_id: "srv-a",
  name: "Mix",
  comment: null,
  track_count: 3,
  cover_art_url: null,
  custom_cover_revision: null,
  is_smart: 0,
  rules_json: null,
};

let db: FakeDatabase;
const playQueue = vi.fn();

function seedTrack(position: number, title: string, duration: number) {
  const id = `srv-a:t${position}`;
  db.raw
    .prepare("INSERT INTO tracks (id, server_id, server_type, title, duration) VALUES (?, 'srv-a', 'navidrome', ?, ?)")
    .run(id, title, duration);
  db.raw
    .prepare("INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)")
    .run(PLAYLIST.id, id, position);
}

function renderDetail() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <PlaylistDetail
        playlist={PLAYLIST}
        serverWithCredential={SWC}
        onClose={() => {}}
        onDelete={async () => {}}
        onRename={async () => {}}
      />
    </QueryClientProvider>,
  );
}

function queuedTitles(): string[] {
  const queue = playQueue.mock.lastCall?.[0] as CurrentTrack[] | undefined;
  return queue?.map((track) => track.title) ?? [];
}

async function playAll() {
  const play = screen.getByRole("button", { name: "Play playlist" });
  await waitFor(() => expect(play).toBeEnabled());
  fireEvent.click(play);
}

beforeEach(async () => {
  resetTauriMocks();
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as never);
  db.raw
    .prepare("INSERT INTO playlists (id, server_id, name, track_count) VALUES (?, 'srv-a', 'Mix', 3)")
    .run(PLAYLIST.id);
  seedTrack(0, "Bravo", 300);
  seedTrack(1, "Alpha", 100);
  seedTrack(2, "Charlie", 200);
  playQueue.mockReset();
  usePlayerStore.setState({ playQueue });
});

afterEach(() => {
  cleanup();
});

describe("PlaylistDetail column sort", () => {
  it("plays in playlist order until a column is chosen", async () => {
    renderDetail();
    await playAll();
    expect(queuedTitles()).toEqual(["Bravo", "Alpha", "Charlie"]);
  });

  it("sorts by a clicked column, reverses on a second click, and restores playlist order on a third", async () => {
    renderDetail();
    const title = screen.getByRole("button", { name: "Title" });

    fireEvent.click(title);
    await playAll();
    expect(queuedTitles()).toEqual(["Alpha", "Bravo", "Charlie"]);

    fireEvent.click(screen.getByRole("button", { name: "Title" }));
    await playAll();
    expect(queuedTitles()).toEqual(["Charlie", "Bravo", "Alpha"]);

    fireEvent.click(screen.getByRole("button", { name: "Title" }));
    await playAll();
    expect(queuedTitles()).toEqual(["Bravo", "Alpha", "Charlie"]);
  });

  it("sorts by duration", async () => {
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Duration" }));
    await playAll();
    expect(queuedTitles()).toEqual(["Alpha", "Charlie", "Bravo"]);
  });
});

describe("PlaylistDetail queue", () => {
  it("queues Play All with each track's place in the playlist, so hearing one moves its resume point", async () => {
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Title" }));
    await playAll();
    const queue = playQueue.mock.lastCall?.[0] as CurrentTrack[];
    expect(queue.map((track) => [track.title, track.playlistEntry])).toEqual([
      ["Alpha", { playlistId: PLAYLIST.id, position: 1 }],
      ["Bravo", { playlistId: PLAYLIST.id, position: 0 }],
      ["Charlie", { playlistId: PLAYLIST.id, position: 2 }],
    ]);
  });
});

describe("PlaylistDetail entries not synced yet", () => {
  // jsdom lays nothing out, so the virtualized list renders no rows without a viewport size.
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(2000);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(900);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function seedUnmirroredEntry(position: number) {
    db.raw
      .prepare("INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)")
      .run(PLAYLIST.id, `srv-a:missing${position}`, position);
  }

  it("leaves them out of Play All", async () => {
    seedUnmirroredEntry(3);
    renderDetail();
    await playAll();
    expect(queuedTitles()).toEqual(["Bravo", "Alpha", "Charlie"]);
  });

  it("shows them greyed in their position, and keeps Play All disabled when none is playable", async () => {
    db.raw.prepare("DELETE FROM playlist_tracks").run();
    seedUnmirroredEntry(0);
    renderDetail();
    const row = await screen.findByText("Not synced yet");
    expect(row.closest(".playlist-vrow--unavailable")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Play playlist" })).toBeDisabled();
    fireEvent.click(row);
    expect(playQueue).not.toHaveBeenCalled();
  });
});
