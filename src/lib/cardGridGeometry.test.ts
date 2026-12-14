import { describe, expect, it } from "vitest";
import { isSameCardGridGeometry, parseCardGridGeometry } from "./cardGridGeometry";

function style(gridTemplateColumns: string, columnGap = "16px", rowGap = "24px", left = "20px") {
  return { gridTemplateColumns, columnGap, rowGap, left };
}

describe("parseCardGridGeometry", () => {
  it("takes the column count and card width from the resolved tracks", () => {
    expect(parseCardGridGeometry(style("203px 203px 203px 203px"))).toEqual({
      columnCount: 4,
      cardWidth: 203,
      columnGap: 16,
      rowGap: 24,
      inset: 20,
    });
  });

  it("keeps fractional track widths", () => {
    expect(parseCardGridGeometry(style("161.6px 161.6px"))?.cardWidth).toBe(161.6);
  });

  it("is null while the grid is not laid out", () => {
    expect(parseCardGridGeometry(style(""))).toBeNull();
    expect(parseCardGridGeometry(style("none"))).toBeNull();
    expect(parseCardGridGeometry(style("repeat(auto-fill, minmax(190px, 1fr))"))).toBeNull();
  });

  it("reads a `normal` gap as no gap", () => {
    expect(parseCardGridGeometry(style("100px", "normal", "normal", "0px"))).toMatchObject({
      columnGap: 0,
      rowGap: 0,
      inset: 0,
    });
  });
});

describe("isSameCardGridGeometry", () => {
  const geometry = { columnCount: 4, cardWidth: 203, columnGap: 16, rowGap: 24, inset: 20 };

  it("matches equal values and tells changed ones apart", () => {
    expect(isSameCardGridGeometry(geometry, { ...geometry })).toBe(true);
    expect(isSameCardGridGeometry(geometry, { ...geometry, cardWidth: 204 })).toBe(false);
    expect(isSameCardGridGeometry(null, null)).toBe(true);
    expect(isSameCardGridGeometry(geometry, null)).toBe(false);
  });
});
