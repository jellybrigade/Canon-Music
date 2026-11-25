// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("../../../lib/rateLimiter", () => ({ makeRateLimiter: () => async () => {} }));

const testDb = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../../../db", () => ({ getDb: async () => testDb.current }));

const autoIdentifySetting = vi.hoisted(() => ({ value: true, isLoaded: true }));
vi.mock("../../../hooks/useSetting", () => ({
  useBoolSetting: () => [autoIdentifySetting.value, async () => {}, autoIdentifySetting.isLoaded],
}));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { createMigratedTestDb, type FakeDatabase } from "../../../test/sqlite";
import { useAutoIdentifyAlbum } from "./useAutoIdentifyAlbum";

type Props = Parameters<typeof useAutoIdentifyAlbum>[0];

const ALBUM = "srv:al-1";
const ready: Props = { albumId: ALBUM, serverId: "srv", trackCount: 2, existingIdentity: null };
const searchCalls = () => vi.mocked(tauriFetch).mock.calls.filter(([url]) => String(url).includes("release-group?"));

let db: FakeDatabase;

function renderAutoIdentify(initialProps: Props) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  return renderHook((props: Props) => useAutoIdentifyAlbum(props), { initialProps, wrapper });
}

beforeEach(async () => {
  autoIdentifySetting.value = true;
  autoIdentifySetting.isLoaded = true;
  db = await createMigratedTestDb();
  testDb.current = db;
  await db.execute(
    "INSERT INTO albums (id, server_id, server_type, name, artist) VALUES (?, 'srv', 'navidrome', 'Fresh Album', 'Some Artist')",
    [ALBUM],
  );
  for (const id of ["t-1", "t-2"]) {
    await db.execute(
      "INSERT INTO tracks (id, server_id, server_type, title, album_id) VALUES (?, 'srv', 'navidrome', ?, ?)",
      [id, id, ALBUM],
    );
  }
  vi.mocked(tauriFetch).mockImplementation(
    async () => new Response(JSON.stringify({ "release-groups": [] }), { status: 200 }),
  );
});

afterEach(() => {
  vi.mocked(tauriFetch).mockReset();
});

describe("useAutoIdentifyAlbum", () => {
  it("waits for the album's tracks and its identity row, then searches", async () => {
    const { result, rerender } = renderAutoIdentify({ ...ready, trackCount: 0, existingIdentity: undefined });
    rerender({ ...ready, existingIdentity: undefined });
    rerender({ ...ready, trackCount: 0 });
    expect(tauriFetch).not.toHaveBeenCalled();

    rerender(ready);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.decision).toBe("not_found");
    expect(searchCalls().length).toBeGreaterThan(0);
  });

  it("waits for the auto-identify setting to be read back, and never searches with it off", async () => {
    autoIdentifySetting.isLoaded = false;
    const { result, rerender } = renderAutoIdentify(ready);
    autoIdentifySetting.value = false;
    autoIdentifySetting.isLoaded = true;
    rerender(ready);
    expect(tauriFetch).not.toHaveBeenCalled();

    autoIdentifySetting.value = true;
    rerender(ready);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(searchCalls().length).toBeGreaterThan(0);
  });

  it("tries again on open for an album whose lookup failed a second ago", async () => {
    const lookedUpAt = Math.floor(Date.now() / 1000) - 1;
    await db.execute(
      "INSERT INTO album_identity (album_id, looked_up_at, match_score, auto_matched, lastfm_match_confirmed) VALUES (?, ?, 0, 0, 0)",
      [ALBUM, lookedUpAt],
    );
    const { result } = renderAutoIdentify({
      ...ready,
      existingIdentity: { mb_release_group_id: null, confirmed_at: null },
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(searchCalls().length).toBeGreaterThan(0);
  });

  it("leaves an identified album alone", () => {
    renderAutoIdentify({ ...ready, existingIdentity: { mb_release_group_id: "rg", confirmed_at: 1 } });
    renderAutoIdentify({ ...ready, existingIdentity: { mb_release_group_id: null, confirmed_at: 1 } });

    expect(tauriFetch).not.toHaveBeenCalled();
  });

  it("reports a failed lookup as an error, not as an answer", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(tauriFetch).mockImplementation(async () => new Response("", { status: 400 }));
    const { result } = renderAutoIdentify(ready);

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM album_identity").get()).toEqual({ n: 0 });
  });
});
