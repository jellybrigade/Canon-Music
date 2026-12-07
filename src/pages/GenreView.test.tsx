// @vitest-environment jsdom
vi.mock("../db", () => ({ getDb: vi.fn() }));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import canonTreeData from "../assets/canon-tree.json";
import { getDb } from "../db";
import { bustCanonTreeCache } from "../features/tags/lib/canonicalize";
import { useGenreBrowseSessionStore } from "../features/tags/store/genreBrowseSession";
import { createMigratedTestDb, type FakeDatabase } from "../test/sqlite";
import { GenreView } from "./GenreView";

let db: FakeDatabase;
let queryClient: QueryClient;

const ROCK_CHILDREN = (canonTreeData.nodes as { id: string; parents: string[] }[])
  .filter((node) => node.parents.includes("rock"))
  .map((node) => node.id);

async function seedAlbums(canonicalId: string, count: number, serverId = "s", relation = "direct") {
  for (let i = 0; i < count; i++) {
    const albumId = `${serverId}:${canonicalId}-${i}`;
    await db.execute(`INSERT INTO albums (id, server_id, server_type, name) VALUES (?, ?, 'navidrome', ?)`, [
      albumId,
      serverId,
      albumId,
    ]);
    await db.execute(`INSERT INTO album_genres (album_id, canonical_id, relation, name) VALUES (?, ?, ?, ?)`, [
      albumId,
      canonicalId,
      relation,
      canonicalId,
    ]);
    if (canonicalId !== "rock" && ROCK_CHILDREN.includes(canonicalId)) {
      await db.execute(
        `INSERT INTO album_genres (album_id, canonical_id, relation, name) VALUES (?, 'rock', 'ancestor', 'Rock')`,
        [albumId],
      );
    }
  }
}

const handlers = { onSelectGenre: vi.fn(), onPlayGenre: vi.fn() };

function view(serverId: string): ReactElement {
  return (
    <QueryClientProvider client={queryClient}>
      <GenreView serverId={serverId} {...handlers} />
    </QueryClientProvider>
  );
}

/** Settled once the read lands: the skeleton gives way to the tree, an empty state or an error. */
async function settled(container: HTMLElement) {
  await waitFor(() => expect(container.querySelector(".genre-view__skeleton")).toBeNull());
}

async function mount(serverId = "s") {
  const utils = render(view(serverId));
  await settled(utils.container);
  return utils;
}

const rows = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')];
const names = (container: HTMLElement) => rows(container).map((r) => r.querySelector(".genre-row__name")?.textContent);
const rowNamed = (container: HTMLElement, name: string) => {
  const row = rows(container).find((r) => r.querySelector(".genre-row__name")?.textContent === name);
  if (!row) throw new Error(`no row named ${name}`);
  return row;
};
const countReads = () => db.queryLog.filter((q) => q.sql.includes("COUNT(DISTINCT ag.album_id)")).length;

beforeAll(() => {
  // jsdom measures every element at 0px, which leaves the virtualized list empty.
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 900 });
});

beforeEach(async () => {
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as never);
  bustCanonTreeCache();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useGenreBrowseSessionStore.setState({ section: "genres", expandedKeys: new Set() });
  handlers.onSelectGenre.mockClear();
  handlers.onPlayGenre.mockClear();
});

describe("GenreView", () => {
  it("lists top-level genres with their album counts", async () => {
    await seedAlbums("rock", 3);
    const { container } = await mount();

    expect(names(container)).toEqual(["Rock"]);
    expect(container.querySelector(".genre-row__count")?.textContent).toBe("3 albums");
  });

  it("counts only the active server's albums, and hides a genre only another server has", async () => {
    await seedAlbums("rock", 2);
    await seedAlbums("rock", 5, "other");
    await seedAlbums("shoegaze", 1, "other");
    const { container } = await mount();

    expect(names(container)).toEqual(["Rock"]);
    expect(container.querySelector(".genre-row__count")?.textContent).toBe("2 albums");
  });

  it("opens a genre on click to list its subgenres one level deeper, and closes it again", async () => {
    await seedAlbums("rock", 1);
    await seedAlbums("alternative-rock", 2, "s", "direct");
    const { container } = await mount();

    fireEvent.click(rowNamed(container, "Rock"));
    expect(names(container)).toEqual(["Rock", "Alternative Rock"]);
    expect(rowNamed(container, "Rock").getAttribute("aria-expanded")).toBe("true");
    expect(rowNamed(container, "Alternative Rock").getAttribute("aria-level")).toBe("2");

    fireEvent.click(rowNamed(container, "Rock"));
    expect(names(container)).toEqual(["Rock"]);
  });

  it("expands a fully closed section at every depth, then collapses it from the same button", async () => {
    await seedAlbums("rock", 1);
    await seedAlbums("alternative-rock", 1);
    await seedAlbums("shoegaze", 1);
    const { container } = await mount();
    const toggleAll = () => container.querySelector<HTMLButtonElement>(".genre-section__collapse")!;
    expect(toggleAll().textContent).toBe("Expand all");

    fireEvent.click(toggleAll());
    expect(names(container)).toEqual(["Rock", "Alternative Rock", "Shoegaze"]);
    expect(toggleAll().getAttribute("aria-label")).toBe("Collapse all Genres");

    fireEvent.click(rowNamed(container, "Alternative Rock"));
    expect(toggleAll().textContent).toBe("Collapse all");
    fireEvent.click(toggleAll());
    expect(names(container)).toEqual(["Rock"]);
    expect(toggleAll().getAttribute("aria-label")).toBe("Expand all Genres");
  });

  it("shows no expand or collapse button for a section where no genre has subgenres", async () => {
    await seedAlbums("rock", 1);
    const { container } = await mount();

    expect(names(container)).toEqual(["Rock"]);
    expect(container.querySelector(".genre-section__collapse")).toBeNull();
  });

  it("leaves the expand and collapse button off during a search", async () => {
    await seedAlbums("rock", 1);
    await seedAlbums("alternative-rock", 1);
    const { container } = await mount();

    fireEvent.change(container.querySelector(".genre-search__input")!, { target: { value: "alt" } });

    expect(container.querySelector<HTMLButtonElement>(".genre-section__collapse")?.disabled).toBe(true);
  });

  it("keeps what was open and the section shown when the page is left and opened again", async () => {
    await seedAlbums("rock", 1);
    await seedAlbums("alternative-rock", 1);
    const first = await mount();
    fireEvent.click(rowNamed(first.container, "Rock"));
    first.unmount();

    const { container } = await mount();
    expect(names(container)).toEqual(["Rock", "Alternative Rock"]);
  });

  it("filters the library or plays from a row's buttons without opening the row", async () => {
    await seedAlbums("rock", 1);
    await seedAlbums("alternative-rock", 1);
    const { container } = await mount();
    const rock = rowNamed(container, "Rock");

    fireEvent.click(rock.querySelector('[aria-label="Filter library to this genre"]')!);
    fireEvent.click(rock.querySelector('[aria-label="Shuffle play this genre"]')!);

    expect(handlers.onSelectGenre.mock.calls).toEqual([["rock"]]);
    expect(handlers.onPlayGenre.mock.calls).toEqual([["rock", "Rock"]]);
    expect(names(container)).toEqual(["Rock"]);
  });

  it("mounts only a window of rows however much is open", async () => {
    for (const id of ROCK_CHILDREN) await seedAlbums(id, 1);
    const { container } = await mount();

    fireEvent.click(rowNamed(container, "Rock"));

    // 800px of 40px rows plus the overscan, out of Rock and its 62 subgenres.
    const genresTree = container.querySelector<HTMLElement>('[role="tree"][aria-label="Genres"]')!;
    expect(rows(genresTree)).toHaveLength(28);
  });

  it("reads the counts once per visit, and nothing more while opening genres", async () => {
    await seedAlbums("rock", 1);
    await seedAlbums("alternative-rock", 1);
    const first = await mount();
    expect(countReads()).toBe(1);

    fireEvent.click(rowNamed(first.container, "Rock"));
    fireEvent.click(rowNamed(first.container, "Rock"));
    fireEvent.click(rowNamed(first.container, "Rock"));
    expect(countReads()).toBe(1);

    first.unmount();
    await mount();
    expect(countReads()).toBe(2);
  });

  it("moves through rows with the arrow keys and opens one with Right", async () => {
    await seedAlbums("rock", 1);
    await seedAlbums("alternative-rock", 1);
    await seedAlbums("jazz", 1);
    const { container } = await mount();
    expect(names(container)).toEqual(["Jazz", "Rock"]);

    const jazz = rowNamed(container, "Jazz");
    act(() => jazz.focus());
    fireEvent.keyDown(jazz, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rowNamed(container, "Rock"));

    fireEvent.keyDown(rowNamed(container, "Rock"), { key: "ArrowRight" });
    expect(names(container)).toEqual(["Jazz", "Rock", "Alternative Rock"]);
  });

  it("puts only one row in the tab order", async () => {
    await seedAlbums("rock", 1);
    await seedAlbums("jazz", 1);
    const { container } = await mount();

    expect(rows(container).map((r) => r.tabIndex)).toEqual([0, -1]);
  });

  it("shows a search match under its ancestors, and says when nothing matches", async () => {
    await seedAlbums("rock", 1);
    await seedAlbums("alternative-rock", 1);
    await seedAlbums("shoegaze", 1);
    await seedAlbums("jazz", 1);
    const { container } = await mount();
    const input = container.querySelector<HTMLInputElement>(".genre-search__input")!;

    fireEvent.change(input, { target: { value: "shoegaze" } });
    expect(names(container)).toEqual(["Rock", "Alternative Rock", "Shoegaze"]);

    fireEvent.change(input, { target: { value: "polka" } });
    expect(rows(container)).toHaveLength(0);
    expect(container.textContent).toContain('No genres match "polka"');
  });

  it("lays out one named tree per section, marking the tab's section as the one a narrow window shows", async () => {
    await seedAlbums("rock", 1);
    await seedAlbums("atmosphere", 1);
    await seedAlbums("afrofuturism", 1);
    const { container } = await mount();

    const trees = [...container.querySelectorAll('[role="tree"]')];
    expect(trees.map((t) => t.getAttribute("aria-label"))).toEqual(["Genres", "Descriptors", "Scenes & Movements"]);
    const sections = [...container.querySelectorAll(".genre-section")];
    expect(sections.map((c) => c.classList.contains("genre-section--active"))).toEqual([true, false, false]);
    expect(names(container)).toEqual(["Rock", "Atmosphere", "Afrofuturism"]);

    fireEvent.click(container.querySelector('[role="tab"]:nth-child(2)')!);
    expect(sections.map((c) => c.classList.contains("genre-section--active"))).toEqual([false, true, false]);
  });

  it("searches each section's tree for that section's matches", async () => {
    await seedAlbums("atmosphere", 1);
    await seedAlbums("afrofuturism", 1);
    const { container } = await mount();

    fireEvent.change(container.querySelector(".genre-search__input")!, { target: { value: "afro" } });

    expect(names(container)).toEqual(["Afrofuturism"]);
    const descriptors = container.querySelectorAll(".genre-section")[0];
    expect(descriptors?.textContent).toContain('No genres match "afro"');
  });

  it("marks the shown section as the selected tab", async () => {
    await seedAlbums("rock", 1);
    const { container } = await mount();

    const tabs = [...container.querySelectorAll('[role="tab"]')];
    expect(tabs.map((t) => [t.textContent, t.getAttribute("aria-selected")])).toEqual([["Genres", "true"]]);
    expect(container.querySelector(".genre-section__title")?.textContent).toBe("Genres");
  });

  it("says what to do when no album has a genre yet", async () => {
    const { container } = await mount();

    expect(rows(container)).toHaveLength(0);
    expect(container.querySelector(".empty-state-title")?.textContent).toBe("No genres yet");
  });

  it("shows a failed read as an error with a retry, not an endless loading line", async () => {
    vi.mocked(getDb).mockRejectedValueOnce(new Error("db locked"));
    await seedAlbums("rock", 3);
    const { container } = await mount();

    expect(container.querySelector(".empty-state-hint")?.textContent).toBe("db locked");

    fireEvent.click(container.querySelector(".empty-state-action")!);
    await waitFor(() => expect(names(container)).toEqual(["Rock"]));
  });

  it("drops one server's read error once another server is shown", async () => {
    vi.mocked(getDb).mockRejectedValueOnce(new Error("db locked"));
    await seedAlbums("rock", 3, "t");
    const { container, rerender } = await mount("s");
    expect(container.querySelector(".empty-state-hint")?.textContent).toBe("db locked");

    rerender(view("t"));
    await settled(container);

    expect(container.querySelector(".empty-state-hint")).toBeNull();
    expect(names(container)).toEqual(["Rock"]);
  });
});
