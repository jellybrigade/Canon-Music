// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../db", () => ({ getDb: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../../../clients/musicbrainz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../clients/musicbrainz")>()),
  searchReleaseGroups: vi.fn(),
  lookupReleaseGroup: vi.fn(),
  lookupRelease: vi.fn(),
}));
vi.mock("../lib/fuzzyMatch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/fuzzyMatch")>();
  return { ...actual, rankCandidates: vi.fn(actual.rankCandidates) };
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import {
  lookupRelease,
  lookupReleaseGroup,
  type MbReleaseDetail,
  type MbReleaseGroupCandidate,
  type MbReleaseGroupDetail,
  MusicBrainzError,
  searchReleaseGroups,
} from "../../../clients/musicbrainz";
import { getDb } from "../../../db";
import { __resetSettingCache } from "../../../hooks/useSetting";
import { createMigratedTestDb, type FakeDatabase } from "../../../test/sqlite";
import { rankCandidates } from "../lib/fuzzyMatch";
import { AlbumIdentifyDialog } from "./IdentifyDialog";

let db: FakeDatabase;
let queryClient: QueryClient;

const candidate = (id: string, title: string): MbReleaseGroupCandidate => ({
  id,
  title,
  firstReleaseDate: "2026-09-01",
  primaryType: "Album",
  secondaryTypes: [],
  artistName: "Some Artist",
  artistMbid: "artist-mbid",
  score: 100,
});

const weakCandidate = (id: string): MbReleaseGroupCandidate => ({
  ...candidate(id, "Something Else Entirely"),
  artistName: "Unrelated Band",
  artistMbid: "other-mbid",
  firstReleaseDate: "1971-01-01",
});

const groupDetail = (id: string): MbReleaseGroupDetail => ({
  id,
  title: "Fresh Album",
  firstReleaseDate: "2026-09-01",
  primaryType: "Album",
  artistName: "Some Artist",
  artistMbid: "artist-mbid",
  genres: [{ name: "shoegaze", count: 3 }],
  tags: [],
  releases: [{ id: `${id}-release`, title: "Fresh Album", date: "2026-09-01", country: "XW", trackCount: 1 }],
});

const releaseDetail = (id: string, releaseGroupId: string): MbReleaseDetail => ({
  id,
  releaseGroupId,
  title: "Fresh Album",
  date: "2026-09-01",
  country: "XW",
  label: "Quiet Label",
  catalogNumber: null,
  barcode: null,
  genres: [],
  tags: [],
  trackCount: 1,
  tracks: null,
});

function renderDialog(onClose = () => {}) {
  render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(AlbumIdentifyDialog, {
        albumId: "srv:al-1",
        serverId: "srv",
        artist: "Some Artist",
        album: "Fresh Album",
        onClose,
      }),
    ),
  );
}

async function readIdentity() {
  return db.select<{ mb_release_group_id: string; label: string | null; combined_genres_json: string | null }[]>(
    "SELECT mb_release_group_id, label, combined_genres_json FROM album_identity WHERE album_id = 'srv:al-1'",
  );
}

beforeEach(async () => {
  __resetSettingCache();
  db = await createMigratedTestDb();
  await db.execute(
    "INSERT INTO servers (id, type, url, display_name, username, created_at) VALUES ('srv', 'navidrome', 'https://srv', 'Srv', 'u', '2026-01-01')",
  );
  await db.execute(
    "INSERT INTO albums (id, server_id, server_type, name, artist) VALUES ('srv:al-1', 'srv', 'navidrome', 'Fresh Album', 'Some Artist')",
  );
  await db.execute(
    "INSERT INTO tracks (id, server_id, server_type, title, album_id) VALUES ('srv:tr-1', 'srv', 'navidrome', 'One', 'srv:al-1')",
  );
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  vi.mocked(invoke).mockResolvedValue([]);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(searchReleaseGroups).mockResolvedValue([candidate("album", "Fresh Album")]);
  vi.mocked(lookupReleaseGroup).mockImplementation(async (id) => groupDetail(id));
  vi.mocked(lookupRelease).mockImplementation(async (id) => releaseDetail(id, "tagged-group"));
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.clearAllMocks();
});

const confirmButton = () => screen.getByRole("button", { name: "Confirm" });

async function findCandidates(): Promise<HTMLButtonElement[]> {
  return waitFor(() => {
    const rows = Array.from(document.querySelectorAll<HTMLButtonElement>(".identify-candidate"));
    expect(rows.length).toBeGreaterThan(0);
    return rows;
  });
}

// Tracks of the best candidates are compared on open; what Confirm asks MusicBrainz is counted after that.
async function settleTrackChecks() {
  await findCandidates();
  await waitFor(() => expect(document.body.textContent).not.toMatch(/comparing tracks/i));
  vi.mocked(lookupRelease).mockClear();
  vi.mocked(lookupReleaseGroup).mockClear();
}

describe("AlbumIdentifyDialog candidates", () => {
  it("preselects a lone weak match and saves it, genres and label, on one Confirm click", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([candidate("weak", "Fresh Sessions Volume Two")]);
    const onClose = vi.fn();
    renderDialog(onClose);

    const row = (await findCandidates()).find((r) => r.textContent?.includes("Fresh Sessions Volume Two"));
    expect(row?.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(confirmButton());

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    const [saved] = await readIdentity();
    expect(saved?.mb_release_group_id).toBe("weak");
    expect(saved?.label).toBe("Quiet Label");
    expect(saved?.combined_genres_json).toContain("shoegaze");
  });

  it("lists the tagged release first, preselected, and confirms it without looking it up again", async () => {
    await db.execute("UPDATE albums SET mb_release_id = 'tagged-release' WHERE id = 'srv:al-1'");
    const onClose = vi.fn();
    renderDialog(onClose);

    const rows = await findCandidates();
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("tagged-group");
    expect(rows[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(lookupRelease).toHaveBeenCalledWith("tagged-release");
    await settleTrackChecks();
    fireEvent.click(confirmButton());

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(lookupRelease).not.toHaveBeenCalled();
    expect(lookupReleaseGroup).not.toHaveBeenCalled();
    expect((await readIdentity())[0]?.mb_release_group_id).toBe("tagged-group");
  });

  it("keeps the saved release when the saved group is confirmed again", async () => {
    await db.execute(
      "INSERT INTO album_identity (album_id, mb_release_group_id, mb_release_id, confirmed_at) VALUES ('srv:al-1', 'album', 'saved-release', 1)",
    );
    const onClose = vi.fn();
    renderDialog(onClose);
    await waitFor(() => expect(screen.getByDisplayValue("saved-release")).toBeTruthy());
    await settleTrackChecks();

    fireEvent.click(confirmButton());

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(lookupRelease).toHaveBeenCalledExactlyOnceWith("saved-release");
  });

  it("drops the saved release when another group is chosen", async () => {
    await db.execute(
      "INSERT INTO album_identity (album_id, mb_release_group_id, mb_release_id, confirmed_at) VALUES ('srv:al-1', 'album', 'saved-release', 1)",
    );
    vi.mocked(searchReleaseGroups).mockResolvedValue([
      candidate("album", "Fresh Album"),
      candidate("other", "Fresh Album"),
    ]);
    const onClose = vi.fn();
    renderDialog(onClose);
    await waitFor(() => expect(screen.getByDisplayValue("saved-release")).toBeTruthy());

    fireEvent.click((await findCandidates()).find((r) => r.textContent?.includes("other")) as HTMLElement);
    fireEvent.click(confirmButton());

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(lookupRelease).not.toHaveBeenCalledWith("saved-release");
    expect((await readIdentity())[0]?.mb_release_group_id).toBe("other");
  });

  it("searches again with the typed names, without the tag, and doesn't save them as overrides", async () => {
    await db.execute("UPDATE albums SET mb_release_id = 'tagged-release' WHERE id = 'srv:al-1'");
    const onClose = vi.fn();
    renderDialog(onClose);
    await findCandidates();

    fireEvent.change(screen.getByPlaceholderText("Some Artist"), { target: { value: "Other Artist" } });
    fireEvent.click(screen.getByRole("button", { name: "Search again" }));

    await waitFor(() => expect(searchReleaseGroups).toHaveBeenLastCalledWith("Other Artist", "Fresh Album", null));
    await waitFor(async () =>
      expect((await findCandidates()).some((r) => r.textContent?.includes("tagged-group"))).toBe(false),
    );
    fireEvent.click(confirmButton());

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    const [saved] = await db.select<{ mb_release_group_id: string; lastfm_artist_name: string | null }[]>(
      "SELECT mb_release_group_id, lastfm_artist_name FROM album_identity WHERE album_id = 'srv:al-1'",
    );
    expect(saved).toEqual({ mb_release_group_id: "album", lastfm_artist_name: null });
  });

  it("keeps Confirm disabled with no candidates", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([]);
    renderDialog();

    await screen.findByText(/No results found/);
    expect(confirmButton().hasAttribute("disabled")).toBe(true);
  });

  it("disables Confirm while the choice saves", async () => {
    renderDialog();
    await settleTrackChecks();
    let finishLookup: (detail: MbReleaseGroupDetail) => void = () => {};
    vi.mocked(lookupReleaseGroup).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishLookup = resolve;
        }),
    );

    fireEvent.click(confirmButton());

    const saving = await screen.findByRole("button", { name: "Saving…" });
    expect(saving.hasAttribute("disabled")).toBe(true);
    finishLookup(groupDetail("album"));
    await waitFor(async () => expect(await readIdentity()).toHaveLength(1));
  });

  it("shows a failed lookup on Confirm in the dialog and saves nothing", async () => {
    vi.mocked(lookupReleaseGroup).mockRejectedValue(new MusicBrainzError("release-group/album", 503));
    const onClose = vi.fn();
    renderDialog(onClose);
    await findCandidates();

    fireEvent.click(confirmButton());

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(await readIdentity()).toHaveLength(0);
    expect(confirmButton().hasAttribute("disabled")).toBe(false);
  });

  it("offers Try again after a failed search and lists the candidates it finds", async () => {
    vi.mocked(searchReleaseGroups).mockRejectedValueOnce(new MusicBrainzError("release-group", 503));
    renderDialog();

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

    expect((await findCandidates()).some((r) => r.textContent?.includes("Fresh Album"))).toBe(true);
  });

  it("ranks the search once, however often the selection changes", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([
      candidate("album", "Fresh Album"),
      candidate("other", "Fresh Album"),
    ]);
    renderDialog();
    await findCandidates();
    await settleTrackChecks();
    const ranks = vi.mocked(rankCandidates).mock.calls.length;
    const rows = await findCandidates();

    fireEvent.click(rows[1] as HTMLElement);
    fireEvent.click(rows[0] as HTMLElement);

    expect(rows[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(rankCandidates).toHaveBeenCalledTimes(ranks);
  });
});

describe("AlbumIdentifyDialog match breakdown", () => {
  const tracksOf = (...titles: string[]) =>
    titles.map((title, i) => ({ disc: 1, position: i + 1, title, lengthSeconds: null }));
  function serveTracklists(byGroup: Record<string, ReturnType<typeof tracksOf>>) {
    vi.mocked(lookupRelease).mockImplementation(async (id) => {
      const groupId = id.replace(/-release$/, "");
      return { ...releaseDetail(id, groupId), tracks: byGroup[groupId] ?? null };
    });
  }

  it("says what keeps a match under 100% and lists the release's tracks the album lacks", async () => {
    serveTracklists({ album: tracksOf("One", "Two") });
    renderDialog();

    await screen.findByText("≠ missing tracks");
    fireEvent.click(screen.getByRole("button", { name: "Why?" }));

    expect(screen.getByText("On the release, not here")).toBeTruthy();
    expect(screen.getByText("2. Two")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Why?" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("ranks the candidate whose tracks match first once the tracks are in, and selects it", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([
      { ...candidate("wrong", "Fresh Album"), score: 100 },
      { ...candidate("right", "Fresh Album"), score: 90 },
    ]);
    serveTracklists({ wrong: tracksOf("Nothing Alike", "Other"), right: tracksOf("One") });
    renderDialog();

    await waitFor(() => expect(document.querySelector(".identify-candidate")?.textContent).toContain("right"));
    expect(document.querySelector(".identify-candidate")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("says when a release's tracks couldn't be read and reads them on Try again", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([candidate("album", "Fresh Album Sessions")]);
    vi.mocked(lookupRelease).mockRejectedValueOnce(new MusicBrainzError("release/album-release", 503));
    serveTracklists({ album: tracksOf("One") });
    renderDialog();

    fireEvent.click(await screen.findByRole("button", { name: "Why?" }));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

    await waitFor(() => expect(screen.queryByText(/Couldn't read this release's tracks/)).toBeNull());
    expect(screen.queryByText(/Tracks not compared/)).toBeNull();
  });

  it("compares only the best four candidates' tracks, and asks again for none on reopen", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue(
      ["a", "b", "c", "d", "e", "f"].map((id) => candidate(id, "Fresh Album")),
    );
    serveTracklists({});
    renderDialog();
    await findCandidates();
    await waitFor(() => expect(lookupReleaseGroup).toHaveBeenCalledTimes(4));
    await settleTrackChecks();

    cleanup();
    renderDialog();
    await findCandidates();

    expect(lookupReleaseGroup).not.toHaveBeenCalled();
  });

  const rowIds = () =>
    Array.from(document.querySelectorAll(".identify-candidate-mbid")).map((element) => element.textContent);

  function deferTracklists(byGroup: Record<string, ReturnType<typeof tracksOf>>) {
    const pending = new Map<string, () => void>();
    vi.mocked(lookupRelease).mockImplementation(
      (id) =>
        new Promise((resolve) => {
          const groupId = id.replace(/-release$/, "");
          pending.set(groupId, () => resolve({ ...releaseDetail(id, groupId), tracks: byGroup[groupId] ?? null }));
        }),
    );
    return async (groupId: string) => {
      await waitFor(() => expect(pending.has(groupId)).toBe(true));
      pending.get(groupId)?.();
    };
  }

  it("shows the list only once every comparison settles, already in its final order", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([
      { ...candidate("wrong", "Fresh Album"), score: 100 },
      { ...candidate("right", "Fresh Album"), score: 90 },
      weakCandidate("faint"),
    ]);
    const finish = deferTracklists({ wrong: tracksOf("Nothing Alike", "Other"), right: tracksOf("One") });
    renderDialog();

    expect(await screen.findByText("Comparing tracks…")).toBeTruthy();
    expect(document.querySelectorAll(".identify-candidate-skeleton")).toHaveLength(2);
    await waitFor(() => expect(lookupRelease).toHaveBeenCalledWith("wrong-release"));
    expect(vi.mocked(lookupReleaseGroup).mock.calls.map(([id]) => id)).toEqual(["wrong"]);
    await finish("wrong");
    await waitFor(() => expect(lookupRelease).toHaveBeenCalledWith("right-release"));
    expect(rowIds()).toEqual([]);
    expect(screen.queryByText(/No results found/)).toBeNull();
    expect(confirmButton().hasAttribute("disabled")).toBe(true);

    await finish("right");

    await waitFor(() => expect(rowIds()).toEqual(["right", "wrong"]));
    expect(screen.queryByText("Comparing tracks…")).toBeNull();
    expect(document.querySelector(".identify-candidate")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("stops comparing once the first candidate's tracks make it a clear winner", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([
      candidate("a", "Fresh Album"),
      ...["b", "c", "d", "e"].map(weakCandidate),
    ]);
    serveTracklists({ a: tracksOf("One") });
    renderDialog();

    await waitFor(() => expect(rowIds()).toEqual(["a"]));
    expect(vi.mocked(lookupReleaseGroup).mock.calls.map(([id]) => id)).toEqual(["a"]);
    fireEvent.click(screen.getByRole("button", { name: "Show 4 weaker matches" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Why?" })[1] as HTMLElement);
    expect(screen.getByText("Tracks not compared: a better match already won.")).toBeTruthy();
  });

  it("hides matches under the floor, compares only the near ones, and shows the rest on request", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([
      candidate("a", "Fresh Album"),
      ...["b", "c", "d", "e"].map(weakCandidate),
    ]);
    serveTracklists({ a: tracksOf("Nothing", "Alike", "At", "All") });
    renderDialog();

    await waitFor(() => expect(rowIds()).toEqual(["a"]));
    expect(vi.mocked(lookupReleaseGroup).mock.calls.map(([id]) => id)).toEqual(["a"]);

    fireEvent.click(screen.getByRole("button", { name: "Show 4 weaker matches" }));

    expect(rowIds()).toEqual(["a", "b", "c", "d", "e"]);
    expect(screen.queryByRole("button", { name: /weaker matches/ })).toBeNull();
    expect(lookupReleaseGroup).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getAllByRole("button", { name: "Why?" })[1] as HTMLElement);
    expect(screen.getByText("Tracks not compared: only the closest name matches are checked.")).toBeTruthy();
  });

  it("compares no tracks when even the best name match is under the comparing floor", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue(
      ["b", "c", "d"].map((id) => candidate(id, "Something Else Entirely")),
    );
    serveTracklists({});
    renderDialog();

    await waitFor(() => expect(rowIds()).toEqual(["b", "c", "d"]));
    expect(lookupReleaseGroup).not.toHaveBeenCalled();
  });

  it("says no close matches, not no results, when only weak ones were found", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([weakCandidate("b")]);
    renderDialog();

    expect(await screen.findByText(/No close matches/)).toBeTruthy();
    expect(screen.queryByText(/No results found/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show 1 weaker match" }));
    expect(rowIds()).toEqual(["b"]);
  });

  it("lists past a failed comparison, and a later Try again rescores that row without moving it", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([
      { ...candidate("failing", "Fresh Album"), score: 100 },
      { ...candidate("steady", "Fresh Album"), score: 90 },
    ]);
    vi.mocked(lookupRelease).mockRejectedValueOnce(new MusicBrainzError("release/failing-release", 503));
    serveTracklists({ failing: tracksOf("Nothing", "Alike", "At", "All"), steady: tracksOf("One") });
    renderDialog();

    await waitFor(() => expect(rowIds()).toEqual(["failing", "steady"]));
    const scoreOf = (index: number) => document.querySelectorAll(".identify-candidate-score")[index]?.textContent ?? "";
    const before = scoreOf(0);
    fireEvent.click(screen.getAllByRole("button", { name: "Why?" })[0] as HTMLElement);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

    await waitFor(() => expect(scoreOf(0)).not.toBe(before));
    expect(Number.parseInt(scoreOf(0), 10)).toBeLessThan(Number.parseInt(scoreOf(1), 10));
    expect(rowIds()).toEqual(["failing", "steady"]);
  });
});
