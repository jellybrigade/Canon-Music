// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

const select = vi.fn();
vi.mock("../../../db", () => ({ getDb: () => Promise.resolve({ select }) }));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { UserTreeNode } from "../hooks/useUserTree";
import { NodeModal, TagTreeTab } from "./TagTreeTab";

afterEach(() => {
  cleanup();
  select.mockReset();
});

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TagTreeTab
        treeNodes={[]}
        supersededCount={0}
        onCreateNode={vi.fn()}
        onEditNode={vi.fn()}
        onDeleteNode={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

describe("TagTreeTab", () => {
  it("says the custom nodes could not be read instead of claiming there are none", async () => {
    select.mockRejectedValue(new Error("database is locked"));
    mount();

    await waitFor(() => expect(screen.getByText("Couldn't load your custom nodes")).toBeInTheDocument());
    expect(screen.queryByText("No custom nodes yet.")).not.toBeInTheDocument();
  });

  it("reads the nodes again on Try again", async () => {
    select.mockRejectedValue(new Error("database is locked"));
    mount();
    await screen.findByText("Couldn't load your custom nodes");
    select.mockResolvedValue([]);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(screen.getByText("No custom nodes yet.")).toBeInTheDocument());
  });

  it("lists and opens for editing a custom node whose stored parents can't be read", async () => {
    const node: UserTreeNode = {
      id: "u1",
      name: "Bedroom Pop",
      type: "genre",
      canonical_key: "bedroom pop",
      parent_ids: "{broken",
    };
    select.mockImplementation((sql: string) => Promise.resolve(sql.includes("user_tree_nodes") ? [node] : []));
    mount();

    await screen.findByText("Bedroom Pop");
    render(<NodeModal editingNode={node} treeNodes={[]} onSave={vi.fn()} onCancel={vi.fn()} />);

    expect(screen.getByDisplayValue("Bedroom Pop")).toBeInTheDocument();
  });
});
