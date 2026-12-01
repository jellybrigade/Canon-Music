import { type ComponentProps, lazy, useCallback, useMemo } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useAliasesOfCanonical } from "../features/enrichment/hooks/useArtistAliases";
import { parseTracksFilter, tracksPath } from "../lib/routes";
import type { TrackTableFilter } from "../pages/trackTableFilter";

const TrackTableView = lazy(() => import("../pages/TrackTableView").then((m) => ({ default: m.TrackTableView })));

type Props = Omit<ComponentProps<typeof TrackTableView>, "filter" | "onClearFilter">;

/** Turns the URL's loved/artist params into the Tracks view's filter, so a link into it works. */
export function TracksRoute(props: Props) {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { lovedOnly, artistName } = parseTracksFilter(searchParams);
  const { data: aliases, isPending: aliasesPending } = useAliasesOfCanonical(artistName ?? "", {
    enabled: artistName !== null,
  });

  const filter = useMemo<TrackTableFilter>(
    () => ({
      lovedOnly,
      artist: artistName === null ? null : { name: artistName, names: [artistName, ...(aliases ?? [])] },
    }),
    [lovedOnly, artistName, aliases],
  );

  const onClearFilter = useCallback(
    (part: "loved" | "artist") =>
      navigate(
        tracksPath({
          lovedOnly: part === "loved" ? false : lovedOnly,
          artistName: part === "artist" ? null : artistName,
        }),
        { replace: true },
      ),
    [navigate, lovedOnly, artistName],
  );

  return (
    <TrackTableView
      {...props}
      isLoading={props.isLoading || (artistName !== null && aliasesPending)}
      filter={filter}
      onClearFilter={onClearFilter}
    />
  );
}
