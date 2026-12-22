import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { getFanartApiKey, setFanartApiKey } from "../../../clients/fanart";
import {
  getMinTagCount,
  getStoredApiKey as loadLastfmApiKey,
  setApiKey as setLastfmApiKey,
  setMinTagCount,
} from "../../../clients/lastfm";
import { getMinFolksonomyCount, setMinFolksonomyCount } from "../../../clients/musicbrainz";
import { getDb } from "../../../db";
import { useApiKeyField } from "../../../hooks/useApiKeyField";
import { useBoolSetting, useSetting } from "../../../hooks/useSetting";
import { QK } from "../../../lib/queryKeys";
import { ARTIST_AUTO_SELECT_SETTING, DEFAULT_ARTIST_AUTO_SELECT_SCORE } from "../../enrichment/lib/artistAutoSelect";
import { identifyUnidentifiedAlbum } from "../../enrichment/lib/identifyAndSaveAlbum";
import { UNIDENTIFIED_PREDICATE } from "../../enrichment/lib/identityStore";
import { useRapToHipHop } from "../../tags/hooks/useTagMappings";
import { beginPullRun } from "../../tags/lib/pullRun";
import { renormalizeAlbum } from "../../tags/lib/tagNormalize";
import { useTagsStore } from "../../tags/store/tags";
import { warnIfLastfmKeyNeedsPro } from "../lib/lastfmProKey";
import { SettingRow } from "./SettingRow";

interface Props {
  searchQuery: string;
  /** The active server; its unidentified albums are identified before every album's tags refresh. */
  serverId: string | undefined;
  hideTagBadge: boolean;
  setHideTagBadge: (v: boolean) => Promise<void>;
}

function useLastRefreshed() {
  return useQuery({
    queryKey: QK.albumsLastComputedAt(),
    queryFn: async () => {
      const db = await getDb();
      type Row = { last_at: number | null };
      const rows = await db.select<Row[]>("SELECT MAX(computed_at) as last_at FROM albums");
      return rows[0]?.last_at ?? null;
    },
  });
}

export function TagsTab({ searchQuery, serverId, hideTagBadge, setHideTagBadge }: Props) {
  const queryClient = useQueryClient();

  const lastfmKeyField = useApiKeyField({
    load: loadLastfmApiKey,
    save: setLastfmApiKey,
    onSaved: async (key, forget) => {
      void warnIfLastfmKeyNeedsPro(key, forget);
      await queryClient.invalidateQueries({ queryKey: QK.artistEnrichmentAll() });
      await queryClient.invalidateQueries({ queryKey: QK.artistPopularTracksAll() });
      await queryClient.invalidateQueries({ queryKey: QK.artistEssentialAlbumsAll() });
    },
  });
  const fanartKeyField = useApiKeyField({ load: getFanartApiKey, save: setFanartApiKey });

  const [mbAutoIdentify, setMbAutoIdentify] = useBoolSetting("mb.auto_identify", true);
  const [autoRefresh, setAutoRefresh] = useBoolSetting("tags.auto_refresh", true);
  const [enrichTracks, setEnrichTracks] = useBoolSetting("tags.enrich_tracks", true);
  const [stalenessDays, setStalenessDays] = useSetting("tags.staleness_days", "30");
  const [artistAutoSelectScore, setArtistAutoSelectScore] = useSetting(
    ARTIST_AUTO_SELECT_SETTING,
    String(DEFAULT_ARTIST_AUTO_SELECT_SCORE),
  );
  const [skipYearGenres, setSkipYearGenres] = useBoolSetting("tags.skip_year_genres", true);
  const { enabled: rapToHipHop, toggle: toggleRapToHipHop } = useRapToHipHop();

  const { data: minTagCount } = useQuery({
    queryKey: QK.settingsLastfmMinTagCount(),
    queryFn: getMinTagCount,
  });
  const { data: minFolksonomyCount } = useQuery({
    queryKey: QK.settingsMbMinFolksonomy(),
    queryFn: getMinFolksonomyCount,
  });

  const isPullRunning = useTagsStore((s) => s.isPullRunning);
  const { data: lastRefreshedAt, refetch: refetchLastRefreshed } = useLastRefreshed();

  const handleRefreshAll = useCallback(async () => {
    const run = beginPullRun();
    const { report } = run;
    try {
      const db = await getDb();
      const unmatched = serverId
        ? await db.select<{ id: string }[]>(
            `SELECT a.id FROM albums a
             LEFT JOIN album_identity ON album_identity.album_id = a.id
             WHERE a.server_id = ? AND (album_identity.album_id IS NULL OR (${UNIDENTIFIED_PREDICATE}))
             ORDER BY a.name, a.id`,
            [serverId],
          )
        : [];
      if (serverId && unmatched.length > 0) {
        report({ done: 0, total: unmatched.length });
        let done = 0;
        for (const { id } of unmatched) {
          if (run.signal.aborted) break;
          try {
            await identifyUnidentifiedAlbum(db, { albumId: id, serverId });
          } catch (e) {
            console.warn(`MusicBrainz identify of album ${id} failed`, e);
          }
          done += 1;
          report({ done, total: unmatched.length });
        }
        await queryClient.invalidateQueries({ queryKey: QK.albumIdentityAll() });
        await queryClient.invalidateQueries({ queryKey: QK.failedLookupAlbums() });
        await queryClient.invalidateQueries({ queryKey: QK.failedLookupAlbumIds() });
      }
      if (run.signal.aborted) return;

      type FullRow = { id: string; name: string };
      const albums = await db.select<FullRow[]>("SELECT id, name FROM albums ORDER BY name, id");
      report({ done: 0, total: albums.length });
      let normalized = 0;
      for (const album of albums) {
        if (run.signal.aborted) break;
        try {
          await renormalizeAlbum(album.id);
        } catch (e) {
          console.warn("Last.fm sync failed for:", album.name, e);
        }
        normalized += 1;
        report({ done: normalized, total: albums.length });
      }

      await queryClient.invalidateQueries({ queryKey: QK.normalizedTagsAll() });
      void queryClient.invalidateQueries({ queryKey: QK.genreTreeAll() });
      void refetchLastRefreshed();
    } finally {
      run.end();
    }
  }, [serverId, refetchLastRefreshed, queryClient]);

  const fl = searchQuery.toLowerCase().trim();
  const show = (...labels: string[]) => !fl || labels.some((l) => l.toLowerCase().includes(fl));

  return (
    <>
      {show("last.fm", "lastfm", "api key", "tag popularity", "tags") && (
        <section className="settings-section">
          <h3 className="settings-section-title">Last.fm</h3>
          <p className="settings-section-desc">
            Canon keeps tags clean and enriched automatically. Genres are pulled from Last.fm in the background. Nothing
            is written to your files.
          </p>
          <SettingRow title="API key" stacked>
            <input type="text" placeholder="Paste your Last.fm API key" {...lastfmKeyField.inputProps} />
          </SettingRow>
          <SettingRow
            title="Enrich per-track genres"
            description="Fetch track.getTopTags from Last.fm when you open an album. Gives radio finer-grained genre data per track."
          >
            <input type="checkbox" checked={enrichTracks} onChange={(e) => void setEnrichTracks(e.target.checked)} />
          </SettingRow>
          <SettingRow title="Min tag popularity" description="0-100. Lower = more tags included. Raise to cut noise.">
            <input
              type="number"
              min={0}
              max={100}
              step={5}
              value={minTagCount ?? 25}
              onChange={(e) => {
                const v = parseInt(e.target.value, 10);
                if (!Number.isNaN(v) && v >= 0 && v <= 100) {
                  void setMinTagCount(v).then(() => {
                    void queryClient.invalidateQueries({ queryKey: QK.settingsLastfmMinTagCount() });
                  });
                }
              }}
              className="settings-staleness-input"
            />
          </SettingRow>
        </section>
      )}

      {show("musicbrainz", "identify", "folksonomy", "mb", "album") && (
        <section className="settings-section">
          <h3 className="settings-section-title">MusicBrainz</h3>
          <p className="settings-section-desc">
            No API key required. Use the <strong>Identify…</strong> button on any album or artist to confirm MusicBrainz
            IDs. Confirmed identity enriches genres, label, country, and release date.
          </p>
          <SettingRow
            title="Auto-identify albums when opened"
            description="Runs MusicBrainz lookup automatically when you open an album."
          >
            <input
              type="checkbox"
              checked={mbAutoIdentify}
              onChange={(e) => void setMbAutoIdentify(e.target.checked)}
            />
          </SettingRow>
          <SettingRow
            title="Artist auto-select score"
            description="0-100. MusicBrainz match score needed to pick an artist automatically. Skipped when another match scores within 5."
          >
            <input
              type="number"
              min={0}
              max={100}
              step={1}
              value={artistAutoSelectScore}
              onChange={(e) => void setArtistAutoSelectScore(e.target.value)}
              className="settings-staleness-input"
            />
          </SettingRow>
          <SettingRow
            title="Min folksonomy tag votes"
            description="0-100. Minimum vote count for MusicBrainz folksonomy tags."
          >
            <input
              type="number"
              min={0}
              max={100}
              step={1}
              value={minFolksonomyCount ?? 2}
              onChange={(e) => {
                const v = parseInt(e.target.value, 10);
                if (!Number.isNaN(v) && v >= 0 && v <= 100) {
                  void setMinFolksonomyCount(v).then(() => {
                    void queryClient.invalidateQueries({ queryKey: QK.settingsMbMinFolksonomy() });
                  });
                }
              }}
              className="settings-staleness-input"
            />
          </SettingRow>
        </section>
      )}

      {show("fanart", "fanart.tv", "portrait", "artist image", "api key") && (
        <section className="settings-section">
          <h3 className="settings-section-title">Fanart.tv</h3>
          <p className="settings-section-desc">
            Richer artist portraits as a fallback when MusicBrainz / Wikidata has no image. Get a free personal API key
            at fanart.tv.
          </p>
          <SettingRow title="API key" stacked>
            <input type="text" placeholder="Paste your Fanart.tv API key" {...fanartKeyField.inputProps} />
          </SettingRow>
        </section>
      )}

      {show("refresh", "auto", "stale", "metadata", "launch") && (
        <section className="settings-section">
          <h3 className="settings-section-title">Auto-refresh</h3>
          <SettingRow
            title="Auto-refresh metadata on launch"
            description="Re-pulls Last.fm tags for stale albums when Canon starts."
          >
            <input type="checkbox" checked={autoRefresh} onChange={(e) => void setAutoRefresh(e.target.checked)} />
          </SettingRow>
          <SettingRow
            title="Stale after (days)"
            description="Albums not refreshed within this window are re-pulled on next launch."
          >
            <input
              type="number"
              min={1}
              max={9999}
              value={stalenessDays}
              onChange={(e) => void setStalenessDays(e.target.value)}
              className="settings-staleness-input"
            />
          </SettingRow>
          <div className="settings-field settings-field--row">
            <button
              className="settings-btn"
              onClick={() => {
                void handleRefreshAll();
              }}
              disabled={isPullRunning}
              title="Identify unmatched albums on MusicBrainz, then re-pull all Last.fm tags"
            >
              {isPullRunning ? "Refreshing…" : "Refresh all now"}
            </button>
            {lastRefreshedAt && !isPullRunning && (
              <span className="settings-hint">
                Last refreshed {new Date(lastRefreshedAt * 1000).toLocaleDateString()}
              </span>
            )}
          </div>
        </section>
      )}

      {show("mapping", "rap", "hip hop", "genre", "badge", "tag issues", "hide", "year", "decade", "skip") && (
        <section className="settings-section">
          <h3 className="settings-section-title">Display</h3>
          <SettingRow title='Map "Rap" to Hip Hop' description="Treats Rap as an alias for Hip Hop in the genre tree.">
            <input
              type="checkbox"
              checked={rapToHipHop}
              onChange={(e) => {
                void toggleRapToHipHop.mutate(e.target.checked);
              }}
            />
          </SettingRow>
          <SettingRow
            title="Skip year/decade genre tags"
            description='Ignores tags like "1969", "90s", "2000s" during normalization. Takes effect on next refresh.'
          >
            <input
              type="checkbox"
              checked={skipYearGenres}
              onChange={(e) => void setSkipYearGenres(e.target.checked)}
            />
          </SettingRow>
          <SettingRow
            title="Hide tag issues badge"
            description="Suppresses the badge counter on the Tags sidebar item."
          >
            <input type="checkbox" checked={hideTagBadge} onChange={(e) => void setHideTagBadge(e.target.checked)} />
          </SettingRow>
        </section>
      )}
    </>
  );
}
