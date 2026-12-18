import { describe, expect, it } from "vitest";
import { similarity } from "./titleSimilarity";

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
