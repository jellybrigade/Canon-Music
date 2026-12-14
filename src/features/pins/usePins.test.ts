// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db", () => ({ getDb: vi.fn() }));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { getDb } from "../../db";
import { useDismissibleNoticeStore } from "../../store/dismissibleNotice";
import { createMigratedTestDb, type FakeDatabase } from "../../test/sqlite";
import { useSetPinned } from "./usePins";

let db: FakeDatabase;

beforeEach(async () => {
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as never);
  useDismissibleNoticeStore.setState({ notice: null });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return createElement(QueryClientProvider, { client }, children);
}

describe("saving a pin", () => {
  it("says in the bottom notice why an unpin was refused", async () => {
    vi.spyOn(db, "execute").mockRejectedValue(new Error("database is locked"));
    const { result } = renderHook(() => useSetPinned(), { wrapper });

    await act(() => result.current({ kind: "album", serverId: "s", albumId: "a" }, false));

    expect(useDismissibleNoticeStore.getState().notice?.message).toBe("Couldn't unpin: database is locked");
  });

  it("says in the bottom notice why a pin was refused", async () => {
    vi.spyOn(db, "execute").mockRejectedValue(new Error("database is locked"));
    const { result } = renderHook(() => useSetPinned(), { wrapper });

    await act(() => result.current({ kind: "artist", serverId: "s", artistName: "Wilco" }, true));

    expect(useDismissibleNoticeStore.getState().notice?.message).toBe("Couldn't pin: database is locked");
  });

  it("shows no notice when the pin is saved", async () => {
    const { result } = renderHook(() => useSetPinned(), { wrapper });

    await act(() => result.current({ kind: "album", serverId: "s", albumId: "a" }, false));

    expect(useDismissibleNoticeStore.getState().notice).toBeNull();
  });
});
