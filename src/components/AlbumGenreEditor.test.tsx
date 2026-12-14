// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../db", () => ({ getDb: vi.fn() }));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { getDb } from "../db";
import { useDismissibleNoticeStore } from "../store/dismissibleNotice";
import { AlbumGenreEditor, type GenreGroups } from "./AlbumGenreEditor";

afterEach(() => {
  cleanup();
  useDismissibleNoticeStore.getState().dismiss();
});

const genreGroups: GenreGroups = {
  manual: [{ id: "shoegaze", name: "Shoegaze", source: "manual" }],
  file: [],
  lastfm: [],
  musicbrainz: [],
  discogs: [],
  folksonomy: [],
  unsourced: [],
  multiSource: false,
};

describe("AlbumGenreEditor", () => {
  it("says why a genre change could not be saved", async () => {
    vi.mocked(getDb).mockRejectedValue(new Error("database is locked"));
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AlbumGenreEditor
          albumId="a1"
          genreGroups={genreGroups}
          rawSourcesByCanonicalId={new Map()}
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTitle("Remove"));

    await waitFor(() =>
      expect(useDismissibleNoticeStore.getState().notice?.message).toBe(
        "Couldn't save the genre change: database is locked",
      ),
    );
    expect(screen.getByTitle<HTMLButtonElement>("Remove").disabled).toBe(false);
  });
});
