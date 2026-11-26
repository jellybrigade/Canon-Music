import { describe, expect, it } from "vitest";
import { normalizeForMatch, similarity, stripTrailingBrackets } from "./titleSimilarity";

describe("normalizeForMatch", () => {
  it("folds case and strips diacritics", () => {
    expect(normalizeForMatch("Björk")).toBe("bjork");
    expect(normalizeForMatch("SIGUR RÓS")).toBe("sigur ros");
  });

  it("drops edition noise", () => {
    expect(normalizeForMatch("Nevermind (Deluxe Edition)")).toBe("nevermind");
    expect(normalizeForMatch("OK Computer [Remastered]")).toBe("ok computer");
    expect(normalizeForMatch("Album (2011 Remaster)")).toBe("album");
  });

  it("drops a leading article", () => {
    expect(normalizeForMatch("The Bends")).toBe("bends");
    expect(normalizeForMatch("A Love Supreme")).toBe("love supreme");
  });

  it("drops punctuation and collapses whitespace", () => {
    expect(normalizeForMatch("  Sgt.  Pepper's   Lonely  ")).toBe("sgt peppers lonely");
  });

  it("returns an empty string for input that is entirely punctuation", () => {
    expect(normalizeForMatch("!!!")).toBe("");
  });
});

describe("stripTrailingBrackets", () => {
  it("strips a trailing parenthesized suffix", () => {
    expect(stripTrailingBrackets("Album (Deluxe Edition)")).toBe("Album");
  });

  it("strips a trailing bracketed suffix", () => {
    expect(stripTrailingBrackets("Album [Remastered]")).toBe("Album");
  });

  it("returns null when there is no trailing bracket group", () => {
    expect(stripTrailingBrackets("Album")).toBeNull();
  });

  it("returns null instead of an empty string when the whole title is the bracket group", () => {
    expect(stripTrailingBrackets("(Live)")).toBeNull();
  });

  it("does not strip a bracket group that isn't at the end of the string", () => {
    expect(stripTrailingBrackets("(Live) Album")).toBeNull();
  });

  it("strips from the first opening bracket through the end on multiple trailing groups", () => {
    // Lazy `.*?` still has to reach end-of-string, so it spans both groups, not just the last.
    expect(stripTrailingBrackets("Album (Live) [Remastered]")).toBe("Album");
  });

  it("strips a nested bracket group anchored at the end", () => {
    expect(stripTrailingBrackets("Album (Deluxe [2020] Edition)")).toBe("Album");
  });

  it("allows mismatched bracket/paren delimiters to still close the group", () => {
    expect(stripTrailingBrackets("Album (Live]")).toBe("Album");
  });

  it("returns null when brackets are mismatched but not at the true end", () => {
    expect(stripTrailingBrackets("Album (Live] mismatched")).toBeNull();
  });
});

describe("similarity", () => {
  it("is 1 for identical strings", () => {
    expect(similarity("Kid A", "Kid A")).toBe(1);
  });

  it("is 1 for strings that only differ in normalized noise", () => {
    expect(similarity("The Bends", "Bends (Remastered)")).toBe(1);
  });

  it("is symmetric", () => {
    expect(similarity("Amnesiac", "Amnesia")).toBe(similarity("Amnesia", "Amnesiac"));
  });

  it("is 0 when either side normalizes to empty", () => {
    expect(similarity("", "Kid A")).toBe(0);
    expect(similarity("???", "Kid A")).toBe(0);
  });

  it("decreases monotonically as edits accumulate", () => {
    const one = similarity("abcdefgh", "abcdefgx");
    const two = similarity("abcdefgh", "abcdefxx");
    const three = similarity("abcdefgh", "abcdexxx");
    expect(one).toBeGreaterThan(two);
    expect(two).toBeGreaterThan(three);
  });

  it("stays within 0 and 1 for wildly different lengths", () => {
    const s = similarity("a", "an extremely long album title indeed");
    expect(s).toBeGreaterThanOrEqual(0);
    expect(s).toBeLessThan(0.2);
  });
});
