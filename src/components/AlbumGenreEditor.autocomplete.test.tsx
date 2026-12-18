// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../db", () => ({ getDb: vi.fn() }));
vi.mock("../clients/lastfm", () => ({ fetchAlbumTags: vi.fn(), fetchArtistGenreTags: vi.fn() }));
vi.mock("../features/tags/lib/canonicalize", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../features/tags/lib/canonicalize")>()),
  getCanonTree: vi.fn(),
}));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { fetchAlbumTags, fetchArtistGenreTags } from "../clients/lastfm";
import { getDb } from "../db";
import { type CanonTree, canonicalKey, getCanonTree, type TreeNode } from "../features/tags/lib/canonicalize";
import { invalidateManualMappings } from "../features/tags/lib/manualMappings";
import { createMigratedTestDb, type FakeDatabase } from "../test/sqlite";
import { AlbumGenreEditor, type GenreGroups } from "./AlbumGenreEditor";

const ALBUM_ID = "srv-a:alb";

function genre(id: string, name: string): TreeNode {
  return { id, name, type: "genre", canonical_key: canonicalKey(name), parents: [], sections: ["genres"] };
}

function treeOf(nodes: TreeNode[]): CanonTree {
  const byKey = new Map(nodes.map((n) => [n.canonical_key, n]));
  return {
    nodes,
    byKey,
    byId: new Map(nodes.map((n) => [n.id, n])),
    nodesByKind: new Map([["genre", nodes]]),
    byKindAndKey: new Map([["genre", byKey]]),
  };
}

// Tree order puts the longer names first, as the bundled tree often does.
const TREE = treeOf([
  genre("alternative-rock", "Alternative Rock"),
  genre("rock-and-roll", "Rock and Roll"),
  genre("rock", "Rock"),
  genre("contemporary-rnb", "Contemporary R&B"),
  genre("rnb", "R&B"),
  genre("mpb", "Música popular brasileira"),
]);

const noGenres: GenreGroups = {
  manual: [],
  file: [],
  lastfm: [],
  musicbrainz: [],
  discogs: [],
  folksonomy: [],
  unsourced: [],
  multiSource: false,
};

let db: FakeDatabase;

beforeEach(async () => {
  invalidateManualMappings();
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  vi.mocked(getCanonTree).mockResolvedValue(TREE);
  vi.mocked(fetchAlbumTags).mockResolvedValue({ genres: [], moods: [] });
  vi.mocked(fetchArtistGenreTags).mockResolvedValue([]);
  db.raw
    .prepare(
      `INSERT INTO albums (id, server_id, server_type, name, artist) VALUES (?, 'srv-a', 'navidrome', 'Souvlaki', 'Slowdive')`,
    )
    .run(ALBUM_ID);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderEditor(genreGroups: GenreGroups = noGenres) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AlbumGenreEditor
        albumId={ALBUM_ID}
        genreGroups={genreGroups}
        rawSourcesByCanonicalId={new Map()}
        onClose={() => {}}
      />
    </QueryClientProvider>,
  );
  return screen.getByPlaceholderText("Add genre…");
}

function addedGenreIds(): string[] {
  return (
    db.raw.prepare("SELECT canonical_id FROM album_user_genres WHERE album_id = ?").all(ALBUM_ID) as {
      canonical_id: string;
    }[]
  ).map((row) => row.canonical_id);
}

async function suggestions(): Promise<string[]> {
  const options = await screen.findAllByRole("option");
  return options.map((option) => option.textContent ?? "");
}

describe("AlbumGenreEditor suggestions", () => {
  it("lists the exact genre first, then names starting with the text, then names containing it", async () => {
    fireEvent.change(renderEditor(), { target: { value: "rock" } });

    expect(await suggestions()).toEqual(["Rock", "Rock and Roll", "Alternative Rock"]);
  });

  it("finds a genre by its usual alias and without its accents", async () => {
    const input = renderEditor();
    fireEvent.change(input, { target: { value: "rnb" } });
    expect((await suggestions())[0]).toBe("R&B");

    fireEvent.change(input, { target: { value: "musica popular" } });
    expect(await suggestions()).toEqual(["Música popular brasileira"]);
  });

  it("adds the top suggestion on Enter", async () => {
    const input = renderEditor();
    fireEvent.change(input, { target: { value: "rock" } });
    await suggestions();
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(addedGenreIds()).toEqual(["rock"]));
  });

  it("moves through suggestions with the arrow keys and adds the one picked", async () => {
    const input = renderEditor();
    fireEvent.change(input, { target: { value: "rock" } });
    await suggestions();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(screen.getByRole("option", { selected: true }).textContent).toBe("Rock and Roll");
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(addedGenreIds()).toEqual(["rock-and-roll"]));
  });

  it("adds a suggestion when it is clicked", async () => {
    fireEvent.change(renderEditor(), { target: { value: "rock" } });
    fireEvent.click(await screen.findByRole("option", { name: "Alternative Rock" }));

    await waitFor(() => expect(addedGenreIds()).toEqual(["alternative-rock"]));
  });

  it("shows no suggestions for text cleared before the genre list loaded", async () => {
    let releaseTree: (tree: CanonTree) => void = () => {};
    vi.mocked(getCanonTree).mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseTree = resolve;
        }),
    );
    const input = renderEditor();
    fireEvent.change(input, { target: { value: "rock" } });
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => releaseTree(TREE));

    expect(screen.queryByText("Rock")).toBeNull();
  });
});

describe("AlbumGenreEditor exclusions", () => {
  it("keeps a source's genre off this album when its chip is dismissed", async () => {
    renderEditor({ ...noGenres, file: [{ id: "rock", name: "Rock", source: "file" }] });
    fireEvent.click(screen.getByTitle("Exclude from this album"));

    await waitFor(() =>
      expect(
        db.raw.prepare("SELECT canonical_id FROM album_genre_exclusions WHERE album_id = ?").all(ALBUM_ID),
      ).toEqual([{ canonical_id: "rock" }]),
    );
  });
});
