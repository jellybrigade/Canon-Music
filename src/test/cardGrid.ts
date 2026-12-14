import { vi } from "vitest";

export interface StubCardGridCss {
  /** Width of the scroller the grid sits in; the probe is this less the inset on both sides. */
  containerWidth: number;
  cardMin: number;
  columnGap: number;
  rowGap: number;
  inset: number;
}

/**
 * jsdom loads no CSS and lays nothing out, so a `CardGridProbe` would resolve to nothing.
 * This answers `getComputedStyle` for probes the way a browser resolves
 * `repeat(auto-fill, minmax(cardMin, 1fr))`. The numbers are the test's own fixture, not the app's CSS.
 */
export function stubCardGridLayout(cssFor: (probe: Element) => StubCardGridCss) {
  const original = window.getComputedStyle.bind(window);
  return vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
    if (!element.classList.contains("card-grid-probe")) return original(element, pseudo);
    const { containerWidth, cardMin, columnGap, rowGap, inset } = cssFor(element);
    const width = Math.max(0, containerWidth - inset * 2);
    const columnCount = Math.max(1, Math.floor((width + columnGap) / (cardMin + columnGap)));
    const track = (width - columnGap * (columnCount - 1)) / columnCount;
    const resolved = {
      gridTemplateColumns: Array.from({ length: columnCount }, () => `${track}px`).join(" "),
      columnGap: `${columnGap}px`,
      rowGap: `${rowGap}px`,
      left: `${inset}px`,
    };
    return resolved as unknown as CSSStyleDeclaration;
  });
}
