import type { RadioMode } from "../../features/playback/store/playerTypes";
import { StartRadioSubmenu } from "../../features/radio/components/StartRadioSubmenu";
import { ContextMenu } from "../../ui/ContextMenu";

interface Props {
  x: number;
  y: number;
  isLoved: boolean;
  onClose: () => void;
  onPlayNow: () => void;
  onPlayNext: () => void;
  onAddToQueue: () => void;
  onStartRadio: (mode: RadioMode) => void;
  onToggleLove: () => void;
}

export function ArtistTrackContextMenu({
  x,
  y,
  isLoved,
  onClose,
  onPlayNow,
  onPlayNext,
  onAddToQueue,
  onStartRadio,
  onToggleLove,
}: Props) {
  const then = (action: () => void) => () => {
    action();
    onClose();
  };

  return (
    <ContextMenu x={x} y={y} onClose={onClose}>
      <button onClick={then(onPlayNow)}>Play Now</button>
      <button onClick={then(onPlayNext)}>Play Next</button>
      <button onClick={then(onAddToQueue)}>Add to Queue</button>
      <StartRadioSubmenu
        onSelect={(radioMode) => {
          onStartRadio(radioMode);
          onClose();
        }}
      />
      <button onClick={then(onToggleLove)}>{isLoved ? "Unlove track" : "Love track"}</button>
    </ContextMenu>
  );
}
