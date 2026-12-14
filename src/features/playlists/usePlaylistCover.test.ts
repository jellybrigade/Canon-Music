// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../test/mocks/tauri")).coreModule);

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { invoke, onInvoke, resetTauriMocks } from "../../test/mocks/tauri";
import { usePlaylistCover } from "./usePlaylistCover";
import type { PlaylistRow } from "./usePlaylists";

let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: queryClient }, children);
}

type CoverFields = Pick<PlaylistRow, "id" | "cover_art_url" | "custom_cover_revision">;

function coverCalls() {
  return invoke.mock.calls.filter((call) => call[0] === "get_playlist_cover");
}

beforeEach(() => {
  resetTauriMocks();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  onInvoke("get_playlist_cover", (args) => `data:image/jpeg;base64,${(args as { playlistId: string }).playlistId}`);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
});

describe("usePlaylistCover", () => {
  it("reads a custom cover once per revision, not once per list refresh", async () => {
    const { result, rerender } = renderHook((playlist: CoverFields) => usePlaylistCover(playlist, "srv-a", 300), {
      wrapper,
      initialProps: { id: "srv-a:p", cover_art_url: null, custom_cover_revision: "r1" },
    });
    expect(result.current).toEqual({ url: null, isPending: true });
    await waitFor(() => expect(result.current.url).toBe("data:image/jpeg;base64,srv-a:p"));

    rerender({ id: "srv-a:p", cover_art_url: null, custom_cover_revision: "r1" });
    await Promise.resolve();
    expect(coverCalls()).toHaveLength(1);

    rerender({ id: "srv-a:p", cover_art_url: null, custom_cover_revision: "r2" });
    await waitFor(() => expect(coverCalls()).toHaveLength(2));
    expect(coverCalls()[1]?.[1]).toEqual({ playlistId: "srv-a:p" });
  });

  it("shows the server's cover without reading anything when there is no custom one", () => {
    const { result } = renderHook(
      () => usePlaylistCover({ id: "srv-a:p", cover_art_url: "pl-1", custom_cover_revision: null }, "srv-a", 300),
      { wrapper },
    );
    expect(result.current.isPending).toBe(false);
    expect(result.current.url).toContain("cover://localhost/cover/srv-a/");
    expect(coverCalls()).toHaveLength(0);
  });

  it("falls back to the server's cover when the custom one can't be read", async () => {
    onInvoke("get_playlist_cover", () => {
      throw new Error("read failed");
    });
    const { result } = renderHook(
      () => usePlaylistCover({ id: "srv-a:p", cover_art_url: "pl-1", custom_cover_revision: "r1" }, "srv-a", 300),
      { wrapper },
    );
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.url).toContain("cover://localhost/cover/srv-a/");
  });
});
