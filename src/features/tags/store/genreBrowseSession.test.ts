import { beforeEach, describe, expect, it } from "vitest";
import { useGenreBrowseSessionStore } from "./genreBrowseSession";

beforeEach(() => {
  useGenreBrowseSessionStore.setState({ section: "genres", expandedKeys: new Set() });
});

describe("genre browse session", () => {
  it("opens a closed genre and closes an open one", () => {
    const { toggleExpanded } = useGenreBrowseSessionStore.getState();
    toggleExpanded("rock");
    expect([...useGenreBrowseSessionStore.getState().expandedKeys]).toEqual(["rock"]);
    toggleExpanded("rock");
    expect([...useGenreBrowseSessionStore.getState().expandedKeys]).toEqual([]);
  });

  it("keeps what is open in one section while another is shown", () => {
    const { toggleExpanded, setSection } = useGenreBrowseSessionStore.getState();
    toggleExpanded("rock");
    setSection("descriptors");
    setSection("genres");
    expect(useGenreBrowseSessionStore.getState()).toMatchObject({ section: "genres" });
    expect([...useGenreBrowseSessionStore.getState().expandedKeys]).toEqual(["rock"]);
  });

  it("closes every open genre under the given roots and leaves the rest open", () => {
    useGenreBrowseSessionStore.setState({
      expandedKeys: new Set(["rock", "rock\npunk", "atmosphere", "rockabilly"]),
    });
    useGenreBrowseSessionStore.getState().collapseUnder(["rock"]);
    expect([...useGenreBrowseSessionStore.getState().expandedKeys]).toEqual(["atmosphere", "rockabilly"]);
  });
});
