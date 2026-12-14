// @vitest-environment jsdom
import { cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type SearchShortcutOptions, useSearchShortcuts } from "./useSearchShortcuts";

function mount(overrides: Partial<SearchShortcutOptions>) {
  const options: SearchShortcutOptions = {
    searchInputRef: { current: null },
    searchActive: false,
    commandPaletteOpen: false,
    overlayAbove: false,
    toggleCommandPalette: vi.fn(),
    openSearch: vi.fn(),
    leaveSearch: vi.fn(),
    ...overrides,
  };
  renderHook(() => useSearchShortcuts(options));
  return options;
}

afterEach(cleanup);

describe("useSearchShortcuts Ctrl+K", () => {
  it("does not open the palette behind a dialog", () => {
    const options = mount({ overlayAbove: true });
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(options.toggleCommandPalette).not.toHaveBeenCalled();
  });

  it("still closes the palette, which itself owns the keyboard", () => {
    const options = mount({ overlayAbove: true, commandPaletteOpen: true });
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(options.toggleCommandPalette).toHaveBeenCalledTimes(1);
  });

  it("opens the palette with nothing above the app", () => {
    const options = mount({});
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(options.toggleCommandPalette).toHaveBeenCalledTimes(1);
  });
});
