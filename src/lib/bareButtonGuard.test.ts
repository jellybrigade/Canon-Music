// Guard for known-issues.md: "Partial opt-out of the `input, button` base rule keeps what it forgot."
// `.btn-bare` is the one full opt-out; a component piling `!important` resets on its own button
// forgot `:active` and `:disabled` and drifted from every other bare button.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function css(path: string): string {
  return readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf-8");
}

function ruleBody(text: string, selector: string): string | null {
  const uncommented = text.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const [, selectors, body] of uncommented.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if ((selectors ?? "").split(",").some((candidate) => candidate.trim() === selector)) return body ?? "";
  }
  return null;
}

describe("bare button", () => {
  it("drops everything the base button rule paints", () => {
    const body = ruleBody(css("../styles/base.css"), ".btn-bare");
    expect(body, "base.css defines .btn-bare").not.toBeNull();
    for (const property of ["background", "border", "border-radius", "padding", "box-shadow", "text-align"]) {
      expect(body).toMatch(new RegExp(`(^|[\\s;])${property}:`));
    }
  });

  it("is what the notice banner's buttons use, with no !important resets", () => {
    expect(css("../components/RemoteNoticeBanner.css")).not.toContain("!important");
  });
});
