import { beforeEach, describe, expect, it } from "vitest";
import { useTagsStore } from "./tags";

beforeEach(() => {
  useTagsStore.setState({ enrichmentPending: null });
});

describe("enrichment pending count", () => {
  it("counts down and clears to none at zero, so the progress hides", () => {
    const { setEnrichmentPending, decrementEnrichmentPending } = useTagsStore.getState();
    setEnrichmentPending(2);
    decrementEnrichmentPending();
    expect(useTagsStore.getState().enrichmentPending).toBe(1);
    decrementEnrichmentPending();
    expect(useTagsStore.getState().enrichmentPending).toBeNull();
  });

  it("does nothing when no enrichment is pending", () => {
    const before = useTagsStore.getState();
    before.decrementEnrichmentPending();
    expect(useTagsStore.getState()).toBe(before);
  });
});
