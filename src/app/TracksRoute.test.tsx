// @vitest-environment jsdom
vi.mock("@tauri-apps/api/core", async () => (await import("../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../test/mocks/tauri")).eventModule);
vi.mock("../db", () => ({ getDb: vi.fn() }));

const lovedTrackIds = new Set<string>(["srv-a:n1", "srv-a:a1", "srv-a:o1"]);
vi.mock("../hooks/useLoved", () => ({
  useLoved: () => ({ lovedTrackIds, toggleTrackLove: vi.fn() }),
}));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../db";
import type { AllTrackRow } from "../hooks/useAllTracks";
import type { ServerWithCredential } from "../hooks/useServer";
import { tracksPath } from "../lib/routes";
import { onInvoke, resetTauriMocks } from "../test/mocks/tauri";
import { createMigratedTestDb } from "../test/sqlite";
import { TracksRoute } from "./TracksRoute";

const SRV = {
  server: { id: "srv-a", type: "navidrome", url: "https://m.example", display_name: "Home", username: "m" },
  credential: { type: "md5", token: "t", salt: "s" },
} as unknown as ServerWithCredential;

function row(id: string, title: string, artist: string): AllTrackRow {
  return { id, title, artist, album_id: "srv-a:al", album_artwork_url: null } as AllTrackRow;
}

const TRACKS = [
  row("srv-a:n1", "Loved Nas", "Nas"),
  row("srv-a:n2", "Unloved Nas", "Nas"),
  row("srv-a:a1", "Loved Alias", "Nasir"),
  row("srv-a:o1", "Loved Other", "Other"),
];

function Where() {
  return <span data-testid="where">{useLocation().pathname + useLocation().search}</span>;
}

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <TracksRoute serverWithCredential={SRV} tracks={TRACKS} isLoading={false} onRetry={vi.fn()} />
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const titles = () => Array.from(document.querySelectorAll(".playlist-vrow-title")).map((n) => n.textContent);

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 900 });
});
beforeEach(async () => {
  resetTauriMocks();
  onInvoke("get_loved", () => ({ trackIds: [], albumIds: [], trackAlbumIds: [] }));
  const db = await createMigratedTestDb();
  await db.execute("INSERT INTO artist_aliases (alias_name, canonical_name) VALUES (?, ?)", ["Nasir", "Nas"]);
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
});
afterEach(cleanup);

describe("TracksRoute", () => {
  it("lists exactly the loved tracks of the artist and its aliases from the link", async () => {
    renderAt(tracksPath({ lovedOnly: true, artistName: "Nas" }));
    await waitFor(() => expect(titles()).toEqual(["Loved Nas", "Loved Alias"]));
  });

  it("lists every track with no params", () => {
    renderAt("/tracks");
    expect(titles()).toHaveLength(4);
  });

  it("removing a chip drops only its param from the URL", async () => {
    renderAt(tracksPath({ lovedOnly: true, artistName: "Nas" }));
    await waitFor(() => expect(titles()).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Remove filter Loved" }));
    expect(screen.getByTestId("where").textContent).toBe("/tracks?artist=Nas");
    await waitFor(() => expect(titles()).toEqual(["Loved Nas", "Unloved Nas", "Loved Alias"]));
  });
});
