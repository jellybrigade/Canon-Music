// @vitest-environment jsdom

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtistTrackContextMenu } from "./ArtistTrackContextMenu";

afterEach(cleanup);

function renderMenu({
  isLoved,
  onToggleLove = vi.fn(),
  onClose = vi.fn(),
}: {
  isLoved: boolean;
  onToggleLove?: () => void;
  onClose?: () => void;
}) {
  const noop = () => {};
  render(
    <ArtistTrackContextMenu
      x={10}
      y={10}
      isLoved={isLoved}
      onClose={onClose}
      onPlayNow={noop}
      onPlayNext={noop}
      onAddToQueue={noop}
      onStartRadio={noop}
      onToggleLove={onToggleLove}
    />,
  );
}

function menuButton(label: string): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>(".context-menu button")].find(
    (b) => b.textContent === label,
  );
  if (!button) throw new Error(`no menu button "${label}"`);
  return button;
}

describe("ArtistTrackContextMenu", () => {
  it("loves an unloved track and closes", () => {
    const onToggleLove = vi.fn();
    const onClose = vi.fn();
    renderMenu({ isLoved: false, onToggleLove, onClose });
    fireEvent.click(menuButton("Love track"));
    expect(onToggleLove).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("offers to unlove a loved track", () => {
    renderMenu({ isLoved: true });
    expect(menuButton("Unlove track")).toBeTruthy();
    expect(() => menuButton("Love track")).toThrow();
  });
});
