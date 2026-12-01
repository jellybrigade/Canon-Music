// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FavoritesColumn } from "./FavoritesColumn";

afterEach(cleanup);

const lovedIds = Array.from({ length: 30 }, (_, i) => `t${i}`);

function renderColumn(limit: number, onSeeAll = vi.fn(), ids = lovedIds) {
  render(
    <FavoritesColumn
      tracks={ids}
      limit={limit}
      onSeeAll={onSeeAll}
      renderRow={(id, rank) => (
        <div key={id} className="fav-row">
          {rank + 1}:{id}
        </div>
      )}
    />,
  );
  return { onSeeAll };
}

const rowCount = () => document.querySelectorAll(".fav-row").length;

describe("FavoritesColumn", () => {
  it("shows only as many rows as Popular does, with the total in the heading", () => {
    renderColumn(5);
    expect(rowCount()).toBe(5);
    expect(screen.getByRole("heading", { name: "Favorites · 30" })).toBeTruthy();
  });

  it("follows Popular when it is expanded", () => {
    renderColumn(10);
    expect(rowCount()).toBe(10);
  });

  it("Show all lists every loved track, Show less folds back", () => {
    renderColumn(5);
    fireEvent.click(screen.getByRole("button", { name: /Show all/ }));
    expect(rowCount()).toBe(30);
    fireEvent.click(screen.getByRole("button", { name: /Show less/ }));
    expect(rowCount()).toBe(5);
  });

  it("ranks rows from 1", () => {
    renderColumn(5);
    expect(document.querySelector(".fav-row")?.textContent).toBe("1:t0");
  });

  it("offers See all in Tracks only past the cap", () => {
    const { onSeeAll } = renderColumn(5);
    fireEvent.click(screen.getByRole("button", { name: /See all in Tracks/ }));
    expect(onSeeAll).toHaveBeenCalledTimes(1);
    cleanup();
    renderColumn(5, vi.fn(), lovedIds.slice(0, 3));
    expect(screen.queryByRole("button", { name: /See all in Tracks/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
    expect(rowCount()).toBe(3);
  });
});
