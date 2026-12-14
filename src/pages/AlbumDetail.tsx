import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { getCoverArtUrl } from "../clients/navidromeUrls";
import { AlbumGenreEditor } from "../components/AlbumGenreEditor";
import { AlbumGrid } from "../components/AlbumGrid";
import { NO_LOOKED_UP_FACTS, useLookedUpFacts } from "../features/albumFacts/lookedUpFacts";
import { canChooseCover } from "../features/covers/albumCoverOverrides";
import { CoverPickerDialog } from "../features/covers/CoverPickerDialog";
import { useCoverPickerDialogs } from "../features/covers/useCoverPickerDialogs";
import { AlbumIdentifyDialog } from "../features/enrichment/components/IdentifyDialog";
import { useAlbumIdentity } from "../features/enrichment/hooks/useAlbumIdentity";
import { useAutoIdentifyAlbum } from "../features/enrichment/hooks/useAutoIdentifyAlbum";
import { useEnrichAlbum } from "../features/enrichment/hooks/useEnrichAlbum";
import { useEnrichAlbumTracks } from "../features/enrichment/hooks/useEnrichAlbumTracks";
import { useEnrichArtist } from "../features/enrichment/hooks/useEnrichArtist";
import { useSimilarArtistAlbums } from "../features/enrichment/hooks/useSimilarArtistAlbums";
import { useSimilarInLibrary } from "../features/enrichment/hooks/useSimilarInLibrary";
import { usePlayerStore } from "../features/playback/store/player";
import type { CurrentTrack } from "../features/playback/store/playerTypes";
import { usePlaylists } from "../features/playlists/usePlaylists";
import { useStartRadio } from "../features/radio/hooks/useStartRadio";
import { syncAlbumTracks } from "../features/sync/syncTracks";
import { TagDrawer } from "../features/tags/components/TagDrawer";
import { useNormalizeAlbum } from "../features/tags/hooks/useNormalizeAlbum";
import { normalizeAlbum } from "../features/tags/lib/tagNormalize";
import { useAlbumAccent } from "../hooks/useAlbumAccent";
import { useArtistAlbums } from "../hooks/useArtistAlbums";
import { useBitRateBackfill } from "../hooks/useBitRateBackfill";
import { useCoverUrl } from "../hooks/useCoverRevisions";
import { useGenreMappings } from "../hooks/useGenreDisplay";
import { useLoved } from "../hooks/useLoved";
import { useMissingTracksRepair } from "../hooks/useMissingTracksRepair";
import { ALBUM_PLAY_ACTION_SETTING } from "../hooks/usePlayAlbum";
import type { ServerWithCredential } from "../hooks/useServer";
import { readSetting, useBoolSetting, useSetting } from "../hooks/useSetting";
import { useTracks } from "../hooks/useTracks";
import { fetchAlbumTracks } from "../lib/albumTracks";
import { shuffleArray } from "../lib/shuffle";
import { useTrackListSessionStore } from "../store/trackListSessionStore";
import type { AlbumRow, TrackRow } from "../types/library";
import { AlbumBio } from "./album/AlbumBio";
import { AlbumHero } from "./album/AlbumHero";
import { AlbumTagBand } from "./album/AlbumTagBand";
import { AlbumTrackList } from "./album/AlbumTrackList";
import {
  buildDisplayGenres,
  groupGenresBySource,
  trackGenres,
  useRawSourcesByCanonicalId,
  useTrackTagGenres,
  useUnmatchedGenreCount,
} from "./album/albumGenres";
import { refreshAlbumTags } from "./album/refreshAlbumTags";
import { TrackContextMenu } from "./album/TrackContextMenu";
import "./AlbumDetail.css";
import { replayGainFromRow } from "../lib/replayGainRow";

const RELATED_SHELF_LIMIT = 6;

interface Props {
  album: AlbumRow;
  // A track to point at on arrival, e.g. a song picked from Ctrl+K.
  highlightTrackId?: string | null;
  serverWithCredential: ServerWithCredential;
  onClose: () => void;
  onSelectAlbum?: (album: AlbumRow) => void;
  onSelectArtist?: (artistName: string) => void;
  onTagFilter?: (canonicalId: string) => void;
}

interface DrawerState {
  albumId: string;
  trackId?: string;
}

export function AlbumDetail({
  album,
  highlightTrackId = null,
  serverWithCredential,
  onClose,
  onSelectAlbum,
  onSelectArtist,
  onTagFilter,
}: Props) {
  const { server } = serverWithCredential;
  const { data: tracks, isLoading, error: tracksError } = useTracks(album.id);
  const { lovedTrackIds, toggleTrackLove, lovedAlbumIds, toggleAlbumLove } = useLoved();
  const playQueue = usePlayerStore((s) => s.playQueue);
  const addToQueue = usePlayerStore((s) => s.addToQueue);
  const playNext = usePlayerStore((s) => s.playNext);
  const addManyToQueue = usePlayerStore((s) => s.addManyToQueue);
  const playNextMany = usePlayerStore((s) => s.playNextMany);
  const startRadio = useStartRadio();
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const isPlaying = usePlayerStore((s) => s.isPlaying);

  const queryClient = useQueryClient();
  const { data: playlists, addTrackToPlaylist } = usePlaylists();
  const { data: normalizedTags } = useNormalizeAlbum(album.id);
  useEnrichAlbumTracks(album.id, album.artist ?? "");
  const { data: albumEnrichment } = useEnrichAlbum(album.id, album.artist ?? "", album.name);
  const genreMappings = useGenreMappings();

  const isVariousArtists = (album.artist ?? "").trim().toLowerCase() === "various artists";
  const { data: moreFromArtist } = useArtistAlbums(isVariousArtists ? "" : (album.artist ?? ""), server.id);
  const moreFromArtistAlbums = useMemo(
    () => (moreFromArtist ?? []).filter((a) => a.id !== album.id).slice(0, RELATED_SHELF_LIMIT),
    [moreFromArtist, album.id],
  );
  const { data: artistEnrichment } = useEnrichArtist(isVariousArtists ? "" : (album.artist ?? ""), {
    serverWithCredential,
  });
  const similarArtistNames = useMemo<string[]>(
    () => (artistEnrichment?.similar_json ? (JSON.parse(artistEnrichment.similar_json) as string[]) : []),
    [artistEnrichment?.similar_json],
  );
  const { data: similarInLibrarySet } = useSimilarInLibrary(similarArtistNames, server.id);
  const similarArtistNamesInLibrary = useMemo(
    () => similarArtistNames.filter((n) => similarInLibrarySet?.has(n)),
    [similarArtistNames, similarInLibrarySet],
  );
  // Decorative: an unreadable shelf stays hidden.
  const { data: fansAlsoLikeAlbumsRaw = [] } = useSimilarArtistAlbums(similarArtistNamesInLibrary, server.id);
  const fansAlsoLikeAlbums = useMemo(
    () => fansAlsoLikeAlbumsRaw.slice(0, RELATED_SHELF_LIMIT),
    [fansAlsoLikeAlbumsRaw],
  );

  const trackTagGenresMap = useTrackTagGenres(album.id, genreMappings);

  const { data: albumIdentity, isSuccess: identityLoaded } = useAlbumIdentity(album.id);
  const { data: lookedUpFacts = NO_LOOKED_UP_FACTS } = useLookedUpFacts({
    albumId: album.id,
    serverId: album.server_id,
  });
  const [mbAutoIdentify, , isMbAutoIdentifyLoaded] = useBoolSetting("mb.auto_identify", true);

  const [isTagRefreshing, setIsTagRefreshing] = useState(false);
  const [tagRefreshError, setTagRefreshError] = useState<string | null>(null);

  const doSyncTracks = useCallback(async () => {
    await syncAlbumTracks(serverWithCredential.server, serverWithCredential.credential, album.id);
    useTrackListSessionStore.getState().bumpRefresh();
  }, [album.id, serverWithCredential]);

  useBitRateBackfill(album.id, tracks, doSyncTracks);

  const fetchMissingTracks = useCallback(async () => {
    await fetchAlbumTracks(serverWithCredential.server, serverWithCredential.credential, album.id);
    useTrackListSessionStore.getState().bumpRefresh();
  }, [album.id, serverWithCredential]);
  const missingTracks = useMissingTracksRepair({
    albumId: album.id,
    tracks,
    isLoading,
    error: tracksError,
    fetchTracks: fetchMissingTracks,
  });

  const refreshTags = useCallback(async () => {
    if (isTagRefreshing) return;
    setIsTagRefreshing(true);
    setTagRefreshError(null);
    try {
      await refreshAlbumTags({
        albumId: album.id,
        serverId: album.server_id,
        isAutoIdentifyOn: isMbAutoIdentifyLoaded && mbAutoIdentify,
        queryClient,
        syncTracks: doSyncTracks,
        normalize: normalizeAlbum,
      });
    } catch (err) {
      console.error("AlbumDetail: tag refresh failed", err);
      setTagRefreshError("Refresh failed. Check the server connection and try again.");
    } finally {
      setIsTagRefreshing(false);
    }
  }, [album.id, album.server_id, isTagRefreshing, isMbAutoIdentifyLoaded, mbAutoIdentify, queryClient, doSyncTracks]);
  const [playAction, , isPlayActionLoaded] = useSetting(ALBUM_PLAY_ACTION_SETTING, "replace");

  const { isFetching: autoIdentifyFetching } = useAutoIdentifyAlbum({
    albumId: album.id,
    serverId: album.server_id,
    trackCount: tracks?.length ?? 0,
    existingIdentity: albumIdentity,
  });

  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; track: TrackRow } | null>(null);
  const [drawerState, setDrawerState] = useState<DrawerState | null>(null);
  const coverDialogs = useCoverPickerDialogs<string>(album.id);
  const [showGenreEditor, setShowGenreEditor] = useState(false);
  const albumBio = albumEnrichment?.album_bio ?? null;

  const coverArtUrl = useCoverUrl(album.artwork_url ? getCoverArtUrl(server.id, album.artwork_url, 500) : null);

  const accentColor = useAlbumAccent(album.id, album.accent_color, coverArtUrl, server.id);

  function buildTrackObj(track: TrackRow): CurrentTrack {
    return {
      id: track.id,
      title: track.title,
      artist: track.artist,
      duration: track.duration,
      coverArtUrl,
      artworkRef: album.artwork_url ?? null,
      album: album.name,
      albumId: album.id,
      replayGain: replayGainFromRow(track),
    };
  }

  function handlePlayTrack(track: TrackRow) {
    if (!tracks) return;
    const startIndex = tracks.findIndex((t) => t.id === track.id);
    playQueue(tracks.map(buildTrackObj), startIndex >= 0 ? startIndex : 0);
  }

  async function handlePlayAlbum() {
    if (!tracks || tracks.length === 0) return;
    const trackObjs = tracks.map(buildTrackObj);
    const action = isPlayActionLoaded ? playAction : await readSetting(ALBUM_PLAY_ACTION_SETTING, "replace");
    if (action === "queue_last") {
      addManyToQueue(trackObjs);
    } else if (action === "queue_next") {
      playNextMany(trackObjs);
    } else if (action === "shuffle") {
      void playQueue(shuffleArray(trackObjs), 0);
    } else {
      void playQueue(trackObjs, 0);
    }
  }

  const rawSourcesByCanonicalId = useRawSourcesByCanonicalId(album.id);
  const displayGenres = useMemo(
    () => buildDisplayGenres(normalizedTags, tracks, genreMappings),
    [normalizedTags, tracks, genreMappings],
  );
  const genreGroups = useMemo(() => groupGenresBySource(displayGenres), [displayGenres]);
  const unmatchedCount = useUnmatchedGenreCount(album.id);
  const isAlbumLoved = lovedAlbumIds.has(album.id);

  return (
    <div className="album-detail" style={(accentColor ? { "--album-accent": accentColor } : {}) as React.CSSProperties}>
      <AlbumHero
        album={album}
        coverArtUrl={coverArtUrl}
        albumIdentity={albumIdentity}
        lookedUpFacts={lookedUpFacts}
        showUnidentified={isMbAutoIdentifyLoaded && mbAutoIdentify && identityLoaded && !autoIdentifyFetching}
        tagsComputedAt={normalizedTags?.computed_at ?? null}
        tagRefresh={{
          isRefreshing: isTagRefreshing,
          error: tagRefreshError,
          onRefresh: () => {
            void refreshTags();
          },
        }}
        playAction={playAction}
        canPlay={!!tracks && tracks.length > 0}
        onPlayAlbum={() => void handlePlayAlbum()}
        isLoved={isAlbumLoved}
        onToggleLove={() => toggleAlbumLove(album.id, serverWithCredential)}
        onIdentify={() => coverDialogs.openIdentify(album.id)}
        onChooseCover={canChooseCover(album) ? () => coverDialogs.openPicker(album.id) : undefined}
        onClose={onClose}
        onSelectArtist={onSelectArtist}
      />

      <AlbumTagBand
        displayGenres={displayGenres}
        normalizedTags={normalizedTags}
        rawSourcesByCanonicalId={rawSourcesByCanonicalId}
        unmatchedCount={unmatchedCount}
        showGenreEditor={showGenreEditor}
        onToggleGenreEditor={() => setShowGenreEditor((v) => !v)}
        onOpenGenreEditor={() => setShowGenreEditor(true)}
        onTagFilter={onTagFilter}
        onOpenDrawer={() => setDrawerState({ albumId: album.id })}
      />

      {showGenreEditor && (
        <AlbumGenreEditor
          albumId={album.id}
          genreGroups={genreGroups}
          rawSourcesByCanonicalId={rawSourcesByCanonicalId}
          onTagFilter={onTagFilter}
          onClose={() => setShowGenreEditor(false)}
        />
      )}

      <div className="album-detail-body">
        {albumBio && <AlbumBio bio={albumBio} />}
        <AlbumTrackList
          tracks={tracks}
          isLoading={isLoading}
          tracksError={tracksError}
          missingTracks={missingTracks}
          trackTagGenresMap={trackTagGenresMap}
          genreMappings={genreMappings}
          currentTrackId={currentTrack?.id ?? null}
          highlightTrackId={highlightTrackId}
          isPlaying={isPlaying}
          lovedTrackIds={lovedTrackIds}
          onToggleLove={(trackId) => void toggleTrackLove(trackId, serverWithCredential)}
          onPlayTrack={handlePlayTrack}
          onContextMenu={(e, track) => setContextMenu({ x: e.clientX, y: e.clientY, track })}
        />

        {moreFromArtistAlbums.length > 0 && (
          <section className="album-related-section">
            <h3 className="album-related-title">More from {album.artist}</h3>
            <AlbumGrid
              albums={moreFromArtistAlbums}
              serverWithCredential={serverWithCredential}
              onSelect={(a) => onSelectAlbum?.(a)}
            />
          </section>
        )}

        {fansAlsoLikeAlbums.length > 0 && (
          <section className="album-related-section">
            <h3 className="album-related-title">Fans Also Like</h3>
            <AlbumGrid
              albums={fansAlsoLikeAlbums}
              serverWithCredential={serverWithCredential}
              onSelect={(a) => onSelectAlbum?.(a)}
            />
          </section>
        )}
      </div>

      {contextMenu && (
        <TrackContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          isLoved={lovedTrackIds.has(contextMenu.track.id)}
          overflowGenres={trackGenres(contextMenu.track, trackTagGenresMap, genreMappings).slice(3)}
          playlists={playlists}
          onClose={() => setContextMenu(null)}
          onPlayNow={() => handlePlayTrack(contextMenu.track)}
          onPlayNext={() => playNext(buildTrackObj(contextMenu.track))}
          onAddToQueue={() => addToQueue(buildTrackObj(contextMenu.track))}
          onStartRadio={(mode) => {
            const track = buildTrackObj(contextMenu.track);
            void startRadio({ tracks: [track], mode });
          }}
          onToggleLove={() => void toggleTrackLove(contextMenu.track.id, serverWithCredential)}
          onShowTags={() => setDrawerState({ albumId: album.id, trackId: contextMenu.track.id })}
          onTagFilter={onTagFilter}
          onAddToPlaylist={(pl) => void addTrackToPlaylist(pl, contextMenu.track.id, serverWithCredential)}
        />
      )}

      {drawerState && (
        <TagDrawer albumId={drawerState.albumId} trackId={drawerState.trackId} onClose={() => setDrawerState(null)} />
      )}

      {coverDialogs.identifyTarget === album.id && (
        <AlbumIdentifyDialog
          albumId={album.id}
          serverId={album.server_id}
          artist={album.artist ?? ""}
          album={album.name}
          onClose={coverDialogs.closeIdentify}
        />
      )}
      {coverDialogs.pickerTarget === album.id && (
        <CoverPickerDialog
          album={album}
          serverWithCredential={serverWithCredential}
          onClose={coverDialogs.closePicker}
          onIdentify={coverDialogs.identifyFromPicker}
        />
      )}
    </div>
  );
}
