// @vitest-environment jsdom
vi.mock("@tauri-apps/api/core", async () => (await import("../../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../../test/mocks/tauri")).eventModule);
vi.mock("../../db", () => ({ getDb: vi.fn(async () => db) }));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerWithCredential } from "../../hooks/useServer";
import { stubCardGridLayout } from "../../test/cardGrid";
import { createMigratedTestDb, type FakeDatabase } from "../../test/sqlite";
import { SearchResults } from "./SearchResults";

let db: FakeDatabase;

const serverWithCredential: ServerWithCredential = {
  server: {
    id: "srv-a",
    type: "navidrome",
    url: "https://example.test",
    alt_url: null,
    display_name: "Test",
    username: "u",
    created_at: "2026-01-01",
  },
  credential: { type: "md5", token: "t", salt: "s" },
};

// The grid CSS the probes resolve: a test fixture, see stubCardGridLayout.
const ROW_GAP = 4;
const ALBUM_CARD_MIN = 500;
// jsdom lays nothing out, so every row reports this height.
const MEASURED_ROW_HEIGHT = 900;

const ARRIVAL = { id: "srv-a:al-1", server_id: "srv-a", name: "Arrival", artist: "Abba", artwork_url: null };

function renderResults(albums = [ARRIVAL]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <SearchResults
        albums={albums}
        tracks={[]}
        artists={[]}
        serverWithCredential={serverWithCredential}
        onSelectAlbum={vi.fn()}
        onSelectArtist={vi.fn()}
        onPlayTrack={vi.fn()}
        onStartRadioFromAlbum={vi.fn()}
        onStartRadioFromArtist={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

function albumRows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(".search-album-list [style*='grid-template-columns']")];
}

beforeAll(() => {
  stubCardGridLayout((probe) => ({
    containerWidth: 1200,
    cardMin: probe.closest(".search-album-list") ? ALBUM_CARD_MIN : 200,
    columnGap: ROW_GAP,
    rowGap: ROW_GAP,
    inset: 0,
  }));
  // jsdom has no layout: the virtualizer needs a sized scroller to place any row.
  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 1200 });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get: () => MEASURED_ROW_HEIGHT,
  });
});

beforeEach(async () => {
  db = await createMigratedTestDb();
});

afterEach(() => {
  cleanup();
});

describe("SearchResults", () => {
  it("shows its rows on the first commit, without waiting for an unrelated re-render", () => {
    // Asserted synchronously: the settings and image reads resolve later and re-render the
    // results, which used to be the only thing that ever bound the rows to their scroller.
    renderResults();

    expect(screen.queryByText("Arrival")).not.toBeNull();
  });

  it("lays a section out in the columns its CSS resolves to", () => {
    // 500px cards with 4px gaps over 1200px: two columns.
    renderResults(Array.from({ length: 5 }, (_, i) => ({ ...ARRIVAL, id: `srv-a:al-${i}`, name: `Album ${i}` })));
    expect(albumRows().map((row) => row.querySelectorAll(".search-album-row").length)).toEqual([2, 2, 1]);
  });

  it("starts each row below the measured height of the row above", () => {
    renderResults(Array.from({ length: 5 }, (_, i) => ({ ...ARRIVAL, id: `srv-a:al-${i}`, name: `Album ${i}` })));
    const offsets = albumRows().map((row) => /translateY\((-?[\d.]+)px\)/.exec(row.style.transform)?.[1]);
    expect(offsets.slice(0, 2)).toEqual(["0", String(MEASURED_ROW_HEIGHT + ROW_GAP)]);
  });
});
