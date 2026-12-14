// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../../test/mocks/tauri")).coreModule);
vi.mock("../../../db", () => ({ getDb: vi.fn() }));
vi.mock("../../../clients/lastfm", () => ({ fetchAlbumTags: vi.fn(), fetchArtistGenreTags: vi.fn() }));
vi.mock("../lib/canonicalize", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/canonicalize")>()),
  getCanonTree: vi.fn(),
}));
vi.mock("../hooks/useTagMappings", () => ({
  useTagMappings: () => ({ saveMapping: { mutateAsync: saveManualDecision } }),
}));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { fetchAlbumTags, fetchArtistGenreTags } from "../../../clients/lastfm";
import { getDb } from "../../../db";
import { armReplaceAlbumGenres } from "../../../test/albumGenreWrite";
import { createMigratedTestDb, type FakeDatabase } from "../../../test/sqlite";
import { type CanonTree, getCanonTree, sqlNorm } from "../lib/canonicalize";
import { invalidateManualMappings } from "../lib/manualMappings";
import { normalizeAlbum } from "../lib/tagNormalize";
import { UnmatchedSection } from "./TagDrawer";

const ALBUM_ID = "srv-a:alb";

let db: FakeDatabase;

/** Stands in for the Rust write behind `saveMapping`: the decision row, then the cache drop every writer owes. */
async function saveManualDecision({
  rawValue,
  kind,
  canonicalId,
}: {
  rawValue: string;
  kind: string;
  canonicalId: string;
}): Promise<void> {
  db.raw
    .prepare(
      "INSERT INTO tag_mappings (raw_value, kind, canonical_id, source, norm_value) VALUES (?, ?, ?, 'manual', ?)",
    )
    .run(rawValue, kind, canonicalId, sqlNorm(rawValue));
  invalidateManualMappings();
}

const emptyTree: CanonTree = {
  nodes: [],
  byKey: new Map(),
  byId: new Map(),
  nodesByKind: new Map(),
  byKindAndKey: new Map(),
};

beforeEach(async () => {
  invalidateManualMappings();
  db = await createMigratedTestDb();
  armReplaceAlbumGenres(db);
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  vi.mocked(getCanonTree).mockResolvedValue(emptyTree);
  vi.mocked(fetchAlbumTags).mockResolvedValue({ genres: [], moods: [] });
  vi.mocked(fetchArtistGenreTags).mockResolvedValue([]);
  db.raw
    .prepare(
      `INSERT INTO albums (id, server_id, server_type, name, artist) VALUES (?, 'srv-a', 'navidrome', 'Souvlaki', 'Slowdive')`,
    )
    .run(ALBUM_ID);
  db.raw
    .prepare(
      `INSERT INTO tracks (id, server_id, server_type, title, artist, album_id)
       VALUES ('srv-a:t1', 'srv-a', 'navidrome', 'Alison', 'Slowdive', ?)`,
    )
    .run(ALBUM_ID);
  db.raw
    .prepare(
      "INSERT INTO track_tags (track_id, kind, raw_value, source) VALUES ('srv-a:t1', 'genre', 'seen live', 'server')",
    )
    .run();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function unresolvedTags(): string[] {
  return (
    db.raw.prepare("SELECT raw_value FROM album_unresolved_genres WHERE album_id = ?").all(ALBUM_ID) as {
      raw_value: string;
    }[]
  ).map((row) => row.raw_value);
}

describe("unmatched genre decisions", () => {
  it("apply when the album was already being normalized as the decision was saved", async () => {
    await normalizeAlbum(ALBUM_ID);
    expect(unresolvedTags()).toEqual(["seen live"]);

    let releaseLastfm = () => {};
    let reachedLastfm = () => {};
    const runningPastManualRead = new Promise<void>((resolve) => {
      reachedLastfm = resolve;
    });
    vi.mocked(fetchAlbumTags).mockImplementationOnce(async () => {
      reachedLastfm();
      await new Promise<void>((resolve) => {
        releaseLastfm = resolve;
      });
      return { genres: [], moods: [] };
    });
    const running = normalizeAlbum(ALBUM_ID);
    await runningPastManualRead;

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <UnmatchedSection albumId={ALBUM_ID} />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Ignore" }));
    await waitFor(() =>
      expect(db.raw.prepare("SELECT COUNT(*) AS n FROM tag_mappings WHERE raw_value = 'seen live'").get()).toEqual({
        n: 1,
      }),
    );
    releaseLastfm();
    await running;

    await waitFor(() => expect(unresolvedTags()).toEqual([]));
  });
});
