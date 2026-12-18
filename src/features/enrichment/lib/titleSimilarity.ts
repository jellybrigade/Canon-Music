import { normalizeForMatch, stripTrailingBrackets } from "../../../lib/matchText";

/** Normalized Levenshtein similarity: 0 (completely different) → 1 (identical). */
export function similarity(a: string, b: string): number {
  const na = normalizeForMatch(a);
  const nb = normalizeForMatch(b);
  if (na === nb) return 1;
  if (!na || !nb) return 0;
  const la = na.length;
  const lb = nb.length;
  let prev = Array.from({ length: lb + 1 }, (_, i) => i);
  for (let i = 1; i <= la; i++) {
    const curr = new Array<number>(lb + 1);
    curr[0] = i;
    for (let j = 1; j <= lb; j++) {
      const cost = na[i - 1] === nb[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = curr;
  }
  return 1 - prev[lb]! / Math.max(la, lb);
}

export function containsWholeWords(longer: string, shorter: string): boolean {
  return new RegExp(`(^|\\s)${shorter}(\\s|$)`).test(longer);
}

// A title inside a longer one ("Kid A" in "Kid A Mnesia") is a lead, not a match: score it by
// how much of the longer title it covers, so near misses spread out instead of tying.
const CONTAINMENT_FLOOR = 0.4;
const CONTAINMENT_SPAN = 0.5;
const MIN_TITLE_CONTAINMENT_LENGTH = 4;
// A local title equal to the release once a trailing "(...)" is dropped: likely the same
// release, but the suffix may name a different version, so short of an exact match.
const BRACKET_SUFFIX_MATCH = 0.95;

/** Title similarity, crediting whole-word containment by coverage and a dropped trailing bracket suffix. */
export function titleSimilarity(query: string, candidate: string): number {
  const base = similarity(query, candidate);
  const nq = normalizeForMatch(query);
  const nc = normalizeForMatch(candidate);
  const strippedQuery = stripTrailingBrackets(query);
  const strippedCandidate = stripTrailingBrackets(candidate);
  if (
    (strippedQuery && normalizeForMatch(strippedQuery) === nc) ||
    (strippedCandidate && normalizeForMatch(strippedCandidate) === nq)
  ) {
    return Math.max(base, BRACKET_SUFFIX_MATCH);
  }
  const shorter = nq.length <= nc.length ? nq : nc;
  const longer = nq.length <= nc.length ? nc : nq;
  // Whole words only, so a short generic MB title ("Live", "Demo") can't ride on letters
  // that happen to sit inside an unrelated local title.
  if (shorter.length >= MIN_TITLE_CONTAINMENT_LENGTH && containsWholeWords(longer, shorter)) {
    return Math.max(base, CONTAINMENT_FLOOR + CONTAINMENT_SPAN * (shorter.length / longer.length));
  }
  return base;
}
