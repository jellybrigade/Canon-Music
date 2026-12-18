// @vitest-environment jsdom
/**
 * Coverage for `src/pages/ArtistGrid.tsx`'s own geometry.
 *
 * The grid renders the error, skeleton and empty branches *instead of* its scroller, so on a
 * cold start there is nothing to measure until the artists arrive; the geometry has to be read
 * when the grid first appears, or the page collapses to a single column (see known-issues,
 * "Effects and queries must gate on what they use").
 */
vi.mock("@tauri-apps/api/core", async () => (await import("../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../test/mocks/tauri")).eventModule);
vi.mock("../db", () => ({ getDb: vi.fn() }));
vi.mock("../hooks/useArtistImageCache", () => ({
  useArtistImageMap: () => new Map<string, string>(),
}));
vi.mock("../features/enrichment/hooks/useEnrichArtist", () => ({ useEnrichArtist: () => ({ data: null }) }));
vi.mock("../hooks/useSetting", () => ({
  useSetting: (_key: string, def: string) => [def, async () => {}, true],
  useBoolSetting: (_key: string, def: boolean) => [def, async () => {}, true],
}));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../db";
import type { ServerWithCredential } from "../hooks/useServer";
import { stubCardGridLayout } from "../test/cardGrid";
import { resetTauriMocks } from "../test/mocks/tauri";
import { createMigratedTestDb } from "../test/sqlite";
import type { ArtistRow } from "../types/library";
import { ArtistGrid } from "./ArtistGrid";

const SRV: ServerWithCredential = {
  server: {
    id: "srv-a",
    type: "navidrome",
    url: "https://music.example",
    alt_url: null,
    display_name: "Home",
    username: "marcel",
    created_at: "2026-01-01T00:00:00Z",
  } as ServerWithCredential["server"],
  credential: { type: "md5", token: "tok", salt: "salt" } as ServerWithCredential["credential"],
};

// The stubbed viewport and the grid CSS the probe resolves (a test fixture, see stubCardGridLayout).
const WIDTH = 900;
const GRID_CSS = { containerWidth: WIDTH, cardMin: 190, columnGap: 16, rowGap: 24, inset: 20 };
const EXPECTED_COLS = 4;
let gridCss = GRID_CSS;

function artist(name: string): ArtistRow {
  return {
    name,
    album_count: 2,
    artwork_url: null,
    lastfm_image_url: null,
    wikidata_image_url: null,
    navidrome_image_url: null,
    enriched_at: Math.floor(Date.now() / 1000),
  };
}

let queryClient: QueryClient;

function renderGrid(props: { artists: ArtistRow[]; isLoading?: boolean }) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ArtistGrid
        artists={props.artists}
        serverWithCredential={SRV}
        onSelect={() => {}}
        isLoading={props.isLoading ?? false}
      />
    </QueryClientProvider>,
  );
}

/** The column count the grid actually painted, read off the row's own grid template. */
function paintedCols(): number {
  const row = document.querySelector<HTMLElement>(".album-grid-scroller [style*='grid-template-columns']");
  const match = /repeat\((\d+),/.exec(row?.style.gridTemplateColumns ?? "");
  return match ? Number(match[1]) : 0;
}

function paintedRows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(".album-grid-scroller [style*='grid-template-columns']")];
}

beforeAll(() => {
  stubCardGridLayout(() => gridCss);
  // jsdom lays nothing out and has no ResizeObserver, so both sides of the measurement
  // have to be stubbed: a fixed offsetWidth, and an observer that never fires (the point
  // is what the grid computes from its *first* measurement).
  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => WIDTH });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => WIDTH });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
});

beforeEach(async () => {
  resetTauriMocks();
  vi.mocked(getDb).mockResolvedValue((await createMigratedTestDb()) as unknown as Awaited<ReturnType<typeof getDb>>);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  gridCss = GRID_CSS;
});

afterEach(() => {
  cleanup();
  queryClient.clear();
});

describe("ArtistGrid", () => {
  it("fills the window with columns when the artists arrive after the first paint", () => {
    const view = renderGrid({ artists: [], isLoading: true });
    expect(paintedCols()).toBe(0);

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ArtistGrid
          artists={Array.from({ length: 12 }, (_, i) => artist(`Artist ${i}`))}
          serverWithCredential={SRV}
          onSelect={() => {}}
        />
      </QueryClientProvider>,
    );
    expect(paintedCols()).toBe(EXPECTED_COLS);
  });

  it("fills the window with columns when the artists are there from the first paint", () => {
    renderGrid({ artists: Array.from({ length: 12 }, (_, i) => artist(`Artist ${i}`)) });
    expect(paintedCols()).toBe(EXPECTED_COLS);
  });

  it("takes columns, card height and row pitch from what the grid's CSS resolves to", () => {
    // 280px cards, 30px gaps, inset 25 over 900px: two 410px columns, rows 410 + 40 apart.
    gridCss = { containerWidth: WIDTH, cardMin: 280, columnGap: 30, rowGap: 40, inset: 25 };
    renderGrid({ artists: Array.from({ length: 6 }, (_, i) => artist(`Artist ${i}`)) });
    expect(paintedCols()).toBe(2);
    expect(paintedRows().map((row) => row.style.height)).toEqual(["410px", "410px", "410px"]);
    expect(paintedRows().map((row) => row.style.top)).toEqual(["25px", "475px", "925px"]);
  });
});

describe("ArtistGrid portraits", () => {
  it("asks for every portrait at tile size, never the source original", () => {
    const source = "http://commons.wikimedia.org/wiki/Special:FilePath/Slayer.jpg";
    renderGrid({ artists: [{ ...artist("Slayer"), wikidata_image_url: source }, artist("Slowdive")] });
    const sources = [...document.querySelectorAll<HTMLImageElement>(".album-grid-scroller img")].map((img) =>
      img.getAttribute("src"),
    );
    expect(sources).toEqual([`cover://localhost/artist-image/${encodeURIComponent(source)}?size=300`]);
  });
});
