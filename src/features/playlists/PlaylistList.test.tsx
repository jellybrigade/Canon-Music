// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ServerWithCredential } from "../../hooks/useServer";
import { useDismissibleNoticeStore } from "../../store/dismissibleNotice";
import { stubCardGridLayout } from "../../test/cardGrid";
import { PlaylistList } from "./PlaylistList";
import type { PlaylistRow } from "./usePlaylists";

function renderWithQueryClient(ui: ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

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

let width = 900;
// The grid CSS the probe resolves: a test fixture, see stubCardGridLayout.
const ROW_GAP = 16;
const GRID_CSS = { cardMin: 160, columnGap: 16, rowGap: ROW_GAP, inset: 16 };
let gridCss = GRID_CSS;
// Taller than any estimate the grid could make, as when a long name wraps onto a second line.
const MEASURED_ROW_HEIGHT = 400;
// jsdom lays nothing out, so a card's art reports this; the rest of the row is its caption.
const ART_HEIGHT = 300;
const CAPTION_HEIGHT = MEASURED_ROW_HEIGHT - ART_HEIGHT;

function playlist(index: number): PlaylistRow {
  return {
    id: `srv-a:pl-${index}`,
    server_id: "srv-a",
    name: `Playlist ${index}`,
    comment: null,
    track_count: 10,
    cover_art_url: null,
    custom_cover_revision: null,
    is_smart: 0,
    rules_json: null,
  };
}

function gridHeight(): number {
  const grid = document.querySelector<HTMLElement>(".playlist-list [style*='position: relative']");
  return grid ? Number.parseFloat(grid.style.height) : Number.NaN;
}

function rowOffsets(): number[] {
  return [...document.querySelectorAll<HTMLElement>(".playlist-list [style*='grid-template-columns']")].map((row) => {
    const match = /translateY\((-?[\d.]+)px\)/.exec(row.style.transform);
    return match ? Number(match[1]) : Number.NaN;
  });
}

let resizeWindow: (nextWidth: number) => void = () => {};

function cardsPerRow(): number[] {
  return [...document.querySelectorAll<HTMLElement>(".playlist-list [style*='grid-template-columns']")].map(
    (row) => row.querySelectorAll(".playlist-card").length,
  );
}

beforeAll(() => {
  stubCardGridLayout(() => ({ containerWidth: width, ...gridCss }));
  // jsdom lays nothing out: a row's height is whatever the page reports, so stub it taller
  // than the card arithmetic would guess and check the next row starts below it.
  class StubResizeObserver {
    constructor(private readonly callback: ResizeObserverCallback) {
      observers.add(this);
    }
    fire() {
      this.callback([], this as unknown as ResizeObserver);
    }
    observe() {}
    unobserve() {}
    disconnect() {
      observers.delete(this);
    }
  }
  const observers = new Set<StubResizeObserver>();
  resizeWindow = (nextWidth) => {
    width = nextWidth;
    act(() => {
      for (const observer of observers) observer.fire();
    });
  };
  globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 2000 });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute("data-index")) return MEASURED_ROW_HEIGHT;
      return this.classList.contains("playlist-card-art") ? ART_HEIGHT : 2000;
    },
  });
});

afterEach(() => {
  cleanup();
  width = 900;
  gridCss = GRID_CSS;
  useDismissibleNoticeStore.setState({ notice: null });
});

function renderList(count = 12) {
  renderWithQueryClient(
    <PlaylistList
      playlists={Array.from({ length: count }, (_, i) => playlist(i))}
      serverWithCredential={SRV}
      onSelect={() => {}}
      onCreatePlaylist={async () => {}}
      onCreateSmartPlaylist={async () => {}}
    />,
  );
}

describe("PlaylistList", () => {
  it("starts each row of cards below the full height of the row above", async () => {
    renderList();
    await waitFor(() => expect(rowOffsets()[1]).toBe(MEASURED_ROW_HEIGHT + ROW_GAP));
    expect(rowOffsets()[2]).toBe(2 * (MEASURED_ROW_HEIGHT + ROW_GAP));
  });

  it("keeps rows below their measured height through small window resizes", async () => {
    renderList();
    await waitFor(() => expect(rowOffsets()[1]).toBe(MEASURED_ROW_HEIGHT + ROW_GAP));
    // Same column count each step, so no row's height changes and none reports a new size.
    for (const step of [895, 890, 885, 880]) {
      resizeWindow(step);
      expect(rowOffsets()[1]).toBe(MEASURED_ROW_HEIGHT + ROW_GAP);
    }
  });

  it("keeps rows below their measured height when the column count changes", async () => {
    renderList();
    await waitFor(() => expect(rowOffsets()[1]).toBe(MEASURED_ROW_HEIGHT + ROW_GAP));
    resizeWindow(600);
    await waitFor(() => expect(rowOffsets()[1]).toBe(MEASURED_ROW_HEIGHT + ROW_GAP));
    expect(rowOffsets()[2]).toBe(2 * (MEASURED_ROW_HEIGHT + ROW_GAP));
  });

  it("takes its columns from what the grid's CSS resolves to", async () => {
    // 400px cards and 20px gaps inside 900px less a 10px inset: two columns.
    gridCss = { cardMin: 400, columnGap: 20, rowGap: ROW_GAP, inset: 10 };
    renderList(5);
    await waitFor(() => expect(cardsPerRow()).toEqual([2, 2, 1]));
  });

  it("re-estimates every row not on screen when cards grow without the column count changing", async () => {
    renderList(200);
    await waitFor(() => expect(rowOffsets()[1]).toBe(MEASURED_ROW_HEIGHT + ROW_GAP));
    // 900px and 1000px both fit five columns; cards grow from 161px to 181px wide, and their
    // square art with them, so a row's estimate grows to 181px plus the caption measured on screen.
    resizeWindow(1000);
    const totalRows = 40;
    const mountedRows = rowOffsets().length;
    await waitFor(() =>
      expect(gridHeight()).toBe(
        mountedRows * MEASURED_ROW_HEIGHT +
          (totalRows - mountedRows) * (181 + CAPTION_HEIGHT) +
          (totalRows - 1) * ROW_GAP,
      ),
    );
    expect(rowOffsets()[1]).toBe(MEASURED_ROW_HEIGHT + ROW_GAP);
  });

  describe("renaming", () => {
    function startRenaming() {
      const onRename = vi.fn(async () => {});
      renderWithQueryClient(
        <PlaylistList
          playlists={[playlist(0)]}
          serverWithCredential={SRV}
          onSelect={() => {}}
          onCreatePlaylist={async () => {}}
          onCreateSmartPlaylist={async () => {}}
          onRename={onRename}
        />,
      );
      const card = document.querySelector<HTMLElement>("[data-index] button");
      if (!card) throw new Error("no playlist card");
      fireEvent.contextMenu(card);
      fireEvent.click(screen.getByRole("button", { name: "Rename" }));
      const input = document.querySelector<HTMLInputElement>(".playlist-card-info input");
      if (!input) throw new Error("no rename field");
      fireEvent.change(input, { target: { value: "Road trip" } });
      return { onRename, input };
    }

    it("puts the rename field outside the card's button", () => {
      const { input } = startRenaming();
      expect(input.closest("button")).toBeNull();
    });

    // A browser may blur the field as Enter or Escape removes it; both events land before the re-render.
    it("renames once when Enter is followed by the field's blur", () => {
      const { onRename, input } = startRenaming();
      act(() => {
        fireEvent.keyDown(input, { key: "Enter" });
        fireEvent.blur(input);
      });
      expect(onRename).toHaveBeenCalledTimes(1);
    });

    it("keeps the old name when Escape is followed by the field's blur", () => {
      const { onRename, input } = startRenaming();
      act(() => {
        fireEvent.keyDown(input, { key: "Escape" });
        fireEvent.blur(input);
      });
      expect(onRename).not.toHaveBeenCalled();
    });

    it("renames when the field loses focus by a click elsewhere", () => {
      const { onRename, input } = startRenaming();
      fireEvent.blur(input);
      expect(onRename).toHaveBeenCalledTimes(1);
    });
  });

  // A refused rename, delete or create used to go only to the console: the name snapped back,
  // the menu closed and the playlist stayed, with nothing saying why.
  describe("a change the server refuses", () => {
    const refusal = async () => {
      throw new Error("Navidrome is offline");
    };

    function openMenu(props: Partial<Parameters<typeof PlaylistList>[0]>) {
      renderWithQueryClient(
        <PlaylistList
          playlists={[playlist(0)]}
          serverWithCredential={SRV}
          onSelect={() => {}}
          onCreatePlaylist={async () => {}}
          onCreateSmartPlaylist={async () => {}}
          {...props}
        />,
      );
      const card = document.querySelector<HTMLElement>("[data-index] button");
      if (!card) throw new Error("no playlist card");
      fireEvent.contextMenu(card);
    }

    it("says why a rename failed", async () => {
      openMenu({ onRename: refusal });
      fireEvent.click(screen.getByRole("button", { name: "Rename" }));
      const input = document.querySelector<HTMLInputElement>(".playlist-card-info input");
      if (!input) throw new Error("no rename field");
      fireEvent.change(input, { target: { value: "Road trip" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() =>
        expect(useDismissibleNoticeStore.getState().notice?.message).toBe(
          "Couldn't rename Playlist 0: Navidrome is offline",
        ),
      );
    });

    it("says the rules can't be read instead of opening nothing", async () => {
      renderWithQueryClient(
        <PlaylistList
          playlists={[{ ...playlist(0), is_smart: 1, rules_json: "{broken" }]}
          serverWithCredential={SRV}
          onSelect={() => {}}
          onCreatePlaylist={async () => {}}
          onCreateSmartPlaylist={async () => {}}
          onUpdateSmartRules={async () => {}}
        />,
      );
      const card = document.querySelector<HTMLElement>("[data-index] button");
      if (!card) throw new Error("no playlist card");
      fireEvent.contextMenu(card);
      fireEvent.click(screen.getByRole("button", { name: "Edit Smart Rules" }));
      expect(useDismissibleNoticeStore.getState().notice?.message).toBe(
        "Couldn't edit the rules of Playlist 0: its saved rules can't be read",
      );
    });

    it("says why a delete failed", async () => {
      openMenu({ onDelete: refusal });
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      fireEvent.click(screen.getByRole("button", { name: "Delete for real?" }));
      await waitFor(() =>
        expect(useDismissibleNoticeStore.getState().notice?.message).toBe(
          "Couldn't delete Playlist 0: Navidrome is offline",
        ),
      );
    });

    it("says why a create failed and keeps the name typed", async () => {
      openMenu({ onCreatePlaylist: refusal });
      fireEvent.click(screen.getByRole("button", { name: /New Playlist/ }));
      const input = screen.getByPlaceholderText("Playlist name…");
      fireEvent.change(input, { target: { value: "Road trip" } });
      fireEvent.click(screen.getByRole("button", { name: "Create" }));
      await waitFor(() =>
        expect(useDismissibleNoticeStore.getState().notice?.message).toBe(
          "Couldn't create Road trip: Navidrome is offline",
        ),
      );
      expect(screen.getByPlaceholderText("Playlist name…")).toHaveProperty("value", "Road trip");
    });
  });

  it("says a failed read failed, with a way to read again, instead of loading forever", () => {
    const onRetry = vi.fn();
    renderWithQueryClient(
      <PlaylistList
        playlists={undefined}
        loadError="database is locked"
        onRetry={onRetry}
        serverWithCredential={SRV}
        onSelect={() => {}}
        onCreatePlaylist={async () => {}}
        onCreateSmartPlaylist={async () => {}}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("database is locked");
    expect(screen.queryByLabelText("Loading playlists")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
