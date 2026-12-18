import { useQuery } from "@tanstack/react-query";
import { AlertCircle, CheckCircle, ExternalLink, Loader, Search, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { MbArtistCandidate } from "../../../clients/musicbrainz";
import { searchArtists } from "../../../clients/musicbrainz";
import { LoadError } from "../../../components/LoadError";
import { useSetting } from "../../../hooks/useSetting";
import { errorMessage } from "../../../lib/errorMessage";
import { plural } from "../../../lib/plural";
import { SkeletonBar } from "../../../ui/Skeleton";
import { useModalChrome } from "../../../ui/useModalChrome";
import { useOverlayDismiss } from "../../../ui/useOverlayDismiss";
import {
  useAlbumCandidates,
  useAlbumIdentity,
  useConfirmAlbumIdentity,
  useConfirmedArtistMbid,
} from "../hooks/useAlbumIdentity";
import { useArtistIdentity, useIdentifyArtist, useSaveArtistIdentity } from "../hooks/useArtistIdentity";
import { type CheckedCandidate, useTrackCheckedCandidates } from "../hooks/useTrackCheckedCandidates";
import {
  ARTIST_AUTO_SELECT_SETTING,
  DEFAULT_ARTIST_AUTO_SELECT_SCORE,
  parseArtistAutoSelectScore,
  pickConfidentArtist,
} from "../lib/artistAutoSelect";
import type { LocalAlbum } from "../lib/fuzzyMatch";
import { reasonLine } from "../lib/matchReasons";
import { MatchBreakdownPanel } from "./MatchBreakdownPanel";
import "./IdentifyDialog.css";
import { openExternalUrl } from "../../../lib/openExternalUrl";

function MusicBrainzBrowseLink({ kind, id }: { kind: "release-group" | "artist"; id: string }) {
  const url = `https://musicbrainz.org/${kind}/${id}`;
  const open = () => void openExternalUrl(url);
  return (
    <span
      className="identify-candidate-browse"
      role="button"
      tabIndex={0}
      aria-label="Open on MusicBrainz"
      onClick={(e) => {
        e.stopPropagation();
        open();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          open();
        }
      }}
    >
      <ExternalLink size={13} />
    </span>
  );
}

// ── Album variant ──────────────────────────────────────────────────────────────

interface CandidateRowProps {
  row: CheckedCandidate;
  isSelected: boolean;
  isDisabled: boolean;
  isExplained: boolean;
  local: LocalAlbum | null;
  onChoose: () => void;
  onToggleExplain: () => void;
  onRetryTracks: () => void;
}

function CandidateRow({
  row,
  isSelected,
  isDisabled,
  isExplained,
  local,
  onChoose,
  onToggleExplain,
  onRetryTracks,
}: CandidateRowProps) {
  const { candidate: c, score, tagged, breakdown, trackCheck } = row;
  const panelId = `identify-why-${c.id}`;
  const reason = breakdown ? reasonLine(breakdown) : null;
  const canExplain = breakdown !== null && local !== null && (reason !== null || trackCheck === "failed");
  const toggle = (e: { stopPropagation: () => void; preventDefault: () => void }) => {
    e.preventDefault();
    e.stopPropagation();
    onToggleExplain();
  };
  return (
    <div className="identify-candidate-item">
      <button
        className={`identify-candidate${isSelected ? " identify-candidate--selected" : ""}`}
        aria-pressed={isSelected}
        disabled={isDisabled}
        onClick={onChoose}
      >
        <div className="identify-candidate-header">
          <span className="identify-candidate-title">{c.title}</span>
          <span className="identify-candidate-score">{tagged ? "Tagged in files" : `${Math.round(score * 100)}%`}</span>
          {canExplain && (
            <span
              className="identify-candidate-why"
              role="button"
              tabIndex={0}
              aria-expanded={isExplained}
              aria-controls={panelId}
              onClick={toggle}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") toggle(e);
              }}
            >
              Why?
            </span>
          )}
          <MusicBrainzBrowseLink kind="release-group" id={c.id} />
        </div>
        <span className="identify-candidate-meta">
          {c.artistName}
          {c.firstReleaseDate ? ` · ${c.firstReleaseDate.slice(0, 4)}` : ""}
          {c.primaryType ? ` · ${c.primaryType}` : ""}
        </span>
        {(reason || trackCheck === "pending") && (
          <span className="identify-candidate-reason">
            {reason}
            {trackCheck === "pending" ? `${reason ? " · " : ""}comparing tracks…` : ""}
          </span>
        )}
        <span className="identify-candidate-mbid">{c.id}</span>
      </button>
      {isExplained && breakdown && local && (
        <MatchBreakdownPanel
          id={panelId}
          candidate={c}
          breakdown={breakdown}
          local={local}
          trackCheck={trackCheck}
          onRetryTracks={onRetryTracks}
        />
      )}
    </div>
  );
}

// One placeholder per row the list will show, so it takes its final height before it shows.
function ComparingTracksSkeleton({ rows }: { rows: number }) {
  return (
    <>
      <div className="identify-search-loading" role="status">
        <Loader size={13} className="identify-spinner" />
        <span>Comparing tracks…</span>
      </div>
      <div className="identify-candidates" aria-hidden="true">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="identify-candidate-skeleton">
            <SkeletonBar width="60%" height="var(--space-sm)" />
            <SkeletonBar width="35%" height="var(--space-sm)" />
          </div>
        ))}
      </div>
    </>
  );
}

interface AlbumIdentifyDialogProps {
  albumId: string;
  serverId: string;
  artist: string;
  album: string;
  onClose: () => void;
}

export function AlbumIdentifyDialog({ albumId, serverId, artist, album, onClose }: AlbumIdentifyDialogProps) {
  const { data: savedIdentity } = useAlbumIdentity(albumId);
  const confirmIdentity = useConfirmAlbumIdentity();
  const dismiss = useOverlayDismiss(onClose, { closable: !confirmIdentity.isPending });
  const chrome = useModalChrome(onClose, { closable: !confirmIdentity.isPending });

  // A draft is what the user typed; `null` shows the saved value.
  const [lfmArtistDraft, setLfmArtistDraft] = useState<string | null>(null);
  const [lfmAlbumDraft, setLfmAlbumDraft] = useState<string | null>(null);
  const [rgIdDraft, setRgIdDraft] = useState<string | null>(null);
  const [releaseIdDraft, setReleaseIdDraft] = useState<string | null>(null);
  const [artistMbidDraft, setArtistMbidDraft] = useState<string | null>(null);
  const [chosenId, setChosenId] = useState<string | null>(null);
  // The Last.fm names last used to Search again: search terms, not overrides, unless edited after.
  const [searchedFor, setSearchedFor] = useState<{ artist: string; album: string } | null>(null);

  const lfmArtist = lfmArtistDraft ?? savedIdentity?.lastfm_artist_name ?? "";
  const lfmAlbum = lfmAlbumDraft ?? savedIdentity?.lastfm_album_name ?? "";
  const rgIdText = (rgIdDraft ?? savedIdentity?.mb_release_group_id ?? "").trim();

  const candidatesQuery = useAlbumCandidates({
    albumId,
    serverId,
    artist: searchedFor?.artist || artist,
    album: searchedFor?.album || album,
    isTaggedReleasePreferred: !searchedFor?.artist && !searchedFor?.album,
  });
  const [isShowingWeaker, setIsShowingWeaker] = useState(false);
  const {
    candidates,
    weakerCount,
    isComparing,
    expectedRowCount,
    retry: retryTracks,
  } = useTrackCheckedCandidates(candidatesQuery.data, isShowingWeaker);
  const [explainedId, setExplainedId] = useState<string | null>(null);
  const selectedId = chosenId ?? (rgIdText || null) ?? candidates[0]?.candidate.id ?? null;
  const selectedCandidate = candidates.find((c) => c.candidate.id === selectedId) ?? null;

  function handleSearchAgain() {
    setChosenId(null);
    setExplainedId(null);
    setIsShowingWeaker(false);
    const next = { artist: lfmArtist.trim(), album: lfmAlbum.trim() };
    if (next.artist === searchedFor?.artist && next.album === searchedFor?.album) void candidatesQuery.refetch();
    else setSearchedFor(next);
  }

  function handleChoose(id: string) {
    setChosenId(id);
    setRgIdDraft(null);
  }

  function lastfmOverride(typed: string, searched: string | undefined, saved: string | null | undefined) {
    const trimmed = typed.trim();
    if (trimmed && trimmed === searched) return saved ?? null;
    return trimmed || null;
  }

  // A saved release and artist MBID belong to the saved group; another choice resolves its own.
  const isSavedGroupSelected = selectedId !== null && selectedId === savedIdentity?.mb_release_group_id;
  const releaseIdText = releaseIdDraft ?? (isSavedGroupSelected ? savedIdentity?.mb_release_id : null) ?? "";
  const artistMbidText = artistMbidDraft ?? (isSavedGroupSelected ? savedIdentity?.mb_artist_id : null) ?? "";

  function handleConfirm() {
    if (!selectedId) return;
    confirmIdentity.mutate(
      {
        albumId,
        serverId,
        releaseGroupId: selectedId,
        tagged: selectedCandidate?.tagged ?? null,
        releaseId: releaseIdText.trim() || null,
        artistMbid: artistMbidText.trim() || null,
        lastfmArtistName: lastfmOverride(lfmArtist, searchedFor?.artist, savedIdentity?.lastfm_artist_name),
        lastfmAlbumName: lastfmOverride(lfmAlbum, searchedFor?.album, savedIdentity?.lastfm_album_name),
      },
      { onSuccess: onClose },
    );
  }

  return createPortal(
    <div className="identify-overlay" {...dismiss}>
      <div className="identify-dialog" {...chrome} aria-label="Identify Album">
        <div className="identify-header">
          <h2 className="identify-title">Identify Album</h2>
          <button className="identify-close" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <div className="identify-body">
          <section className="identify-section">
            <h3 className="identify-section-title">MusicBrainz</h3>
            {candidatesQuery.isPending && (
              <div className="identify-search-loading">
                <Loader size={13} className="identify-spinner" />
                <span>Searching…</span>
              </div>
            )}
            {candidatesQuery.isError && (
              <LoadError
                title="Couldn't search MusicBrainz"
                error={candidatesQuery.error}
                onRetry={() => void candidatesQuery.refetch()}
              />
            )}
            {isComparing && <ComparingTracksSkeleton rows={expectedRowCount} />}
            {candidates.length > 0 && (
              <div className="identify-candidates">
                {candidates.map((row) => (
                  <CandidateRow
                    key={row.candidate.id}
                    row={row}
                    isSelected={selectedId === row.candidate.id}
                    isDisabled={confirmIdentity.isPending}
                    isExplained={explainedId === row.candidate.id}
                    local={candidatesQuery.data?.local ?? null}
                    onChoose={() => handleChoose(row.candidate.id)}
                    onToggleExplain={() => setExplainedId((id) => (id === row.candidate.id ? null : row.candidate.id))}
                    onRetryTracks={() => retryTracks(row.candidate.id)}
                  />
                ))}
              </div>
            )}
            {candidatesQuery.isSuccess && !isComparing && candidates.length === 0 && (
              <p className="identify-hint identify-hint--warn">
                {weakerCount > 0
                  ? "No close matches. Search again with other names, enter the MBID below, or show the weaker ones."
                  : "No results found. Search again with other names, or enter the MBID below."}
              </p>
            )}
            {weakerCount > 0 && (
              <button type="button" className="identify-btn" onClick={() => setIsShowingWeaker(true)}>
                {`Show ${weakerCount} weaker ${plural(weakerCount, "match", "matches")}`}
              </button>
            )}
          </section>

          <section className="identify-section">
            <h3 className="identify-section-title">Last.fm strings</h3>
            <p className="identify-hint">
              Override the artist/album name used for Last.fm lookups (e.g. fix typos, alternate titles). Search again
              uses them to search MusicBrainz too.
            </p>
            <label className="identify-field">
              <span>Artist</span>
              <input
                type="text"
                placeholder={artist}
                value={lfmArtist}
                onChange={(e) => setLfmArtistDraft(e.target.value)}
              />
            </label>
            <label className="identify-field">
              <span>Album</span>
              <input
                type="text"
                placeholder={album}
                value={lfmAlbum}
                onChange={(e) => setLfmAlbumDraft(e.target.value)}
              />
            </label>
          </section>

          <section className="identify-section">
            <h3 className="identify-section-title">MusicBrainz IDs</h3>
            <label className="identify-field">
              <span>Release Group MBID</span>
              <input
                type="text"
                placeholder="e.g. 76df3287-6cda-33eb-8e9a-044b5e15ffdd"
                value={rgIdDraft ?? (chosenId || savedIdentity?.mb_release_group_id) ?? ""}
                onChange={(e) => {
                  setRgIdDraft(e.target.value);
                  setChosenId(null);
                }}
              />
            </label>
            <label className="identify-field">
              <span>Release MBID (optional)</span>
              <input
                type="text"
                placeholder="specific pressing MBID"
                value={releaseIdText}
                onChange={(e) => setReleaseIdDraft(e.target.value)}
              />
            </label>
            <label className="identify-field">
              <span>Artist MBID (optional)</span>
              <input
                type="text"
                placeholder="artist MBID"
                value={artistMbidText}
                onChange={(e) => setArtistMbidDraft(e.target.value)}
              />
            </label>
          </section>

          <div className="identify-actions-row">
            <button
              className="identify-btn identify-btn--fetch"
              onClick={handleSearchAgain}
              disabled={candidatesQuery.isFetching}
            >
              {candidatesQuery.isFetching ? <Loader size={14} className="identify-spinner" /> : <Search size={14} />}
              {candidatesQuery.isFetching ? "Searching…" : "Search again"}
            </button>
          </div>

          {confirmIdentity.isError && (
            <p className="identify-hint identify-hint--error" role="alert">
              Couldn't save this match: {errorMessage(confirmIdentity.error)}
            </p>
          )}
        </div>

        <div className="identify-footer">
          <button className="identify-btn" onClick={onClose} disabled={confirmIdentity.isPending}>
            Cancel
          </button>
          <button
            className="identify-btn identify-btn--primary"
            onClick={handleConfirm}
            disabled={!selectedId || confirmIdentity.isPending}
          >
            {confirmIdentity.isPending ? "Saving…" : "Confirm"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ── Artist variant ─────────────────────────────────────────────────────────────

interface ArtistIdentifyDialogProps {
  artistName: string;
  onClose: () => void;
}

export function ArtistIdentifyDialog({ artistName, onClose }: ArtistIdentifyDialogProps) {
  const { data: savedIdentity, isPending: isSavedIdentityPending } = useArtistIdentity(artistName);
  const saveIdentity = useSaveArtistIdentity();
  const dismiss = useOverlayDismiss(onClose, { closable: !saveIdentity.isPending });
  const chrome = useModalChrome(onClose, { closable: !saveIdentity.isPending });

  const [mbArtistId, setMbArtistId] = useState("");
  const [lfmArtist, setLfmArtist] = useState("");
  const [fetchEnabled, setFetchEnabled] = useState(false);
  const [selectedCandidate, setSelectedCandidate] = useState<string | null>(null);
  const [initialLfmArtist, setInitialLfmArtist] = useState("");
  const [lfmArtistUsedForSearch, setLfmArtistUsedForSearch] = useState(false);

  useEffect(() => {
    if (!savedIdentity) return;
    setMbArtistId(savedIdentity.mb_artist_id ?? "");
    const a = savedIdentity.lastfm_artist_name ?? "";
    setLfmArtist(a);
    setInitialLfmArtist(a);
  }, [savedIdentity]);

  const effectiveMbArtistId = selectedCandidate ?? (mbArtistId.trim() || null);

  const { data: searchResults, isLoading: searchLoading } = useQuery({
    queryKey: ["mb-search-artist", artistName],
    queryFn: () => searchArtists(artistName),
    staleTime: 10 * 60 * 1000,
    enabled: !!artistName.trim(),
  });

  // Pre-select an MBID already confirmed via a matched album or prior identify, else a
  // match confident enough to clear the auto-select score; the user still saves it.
  const { data: confirmedArtistMbid, isPending: isConfirmedArtistMbidPending } = useConfirmedArtistMbid(artistName);
  const [hasAutoSelected, setHasAutoSelected] = useState(false);
  const [minAutoSelectScoreRaw, , isMinAutoSelectScoreLoaded] = useSetting(
    ARTIST_AUTO_SELECT_SETTING,
    String(DEFAULT_ARTIST_AUTO_SELECT_SCORE),
  );
  const minAutoSelectScore = parseArtistAutoSelectScore(minAutoSelectScoreRaw);
  useEffect(() => {
    if (hasAutoSelected || selectedCandidate || !searchResults) return;
    if (isSavedIdentityPending || isConfirmedArtistMbidPending || !isMinAutoSelectScoreLoaded) return;
    setHasAutoSelected(true);
    if (savedIdentity?.confirmed_at != null) return;
    const match =
      searchResults.find((c) => c.id === confirmedArtistMbid) ?? pickConfidentArtist(searchResults, minAutoSelectScore);
    if (match) {
      setSelectedCandidate(match.id);
      setMbArtistId(match.id);
      setFetchEnabled(true);
    }
  }, [
    hasAutoSelected,
    savedIdentity,
    isSavedIdentityPending,
    selectedCandidate,
    confirmedArtistMbid,
    isConfirmedArtistMbidPending,
    searchResults,
    minAutoSelectScore,
    isMinAutoSelectScoreLoaded,
  ]);

  const { data: lookupResult, isFetching } = useIdentifyArtist({
    artistName: lfmArtist.trim() || artistName,
    overrideMbArtistId: effectiveMbArtistId,
    enabled: fetchEnabled,
  });

  function handleFetch() {
    setSelectedCandidate(null);
    setLfmArtistUsedForSearch(true);
    setFetchEnabled(true);
  }

  function handleSelectCandidate(c: MbArtistCandidate) {
    setSelectedCandidate(c.id);
    setMbArtistId(c.id);
  }

  function handlePickSearchResult(c: MbArtistCandidate) {
    setSelectedCandidate(c.id);
    setMbArtistId(c.id);
    setFetchEnabled(true);
  }

  async function handleConfirm() {
    const lastfmArtist = lfmArtistUsedForSearch
      ? initialLfmArtist || null
      : lfmArtist.trim() || lookupResult?.mbDetail?.name || null;
    await saveIdentity.mutateAsync({
      artistName,
      mbArtistId: effectiveMbArtistId ?? lookupResult?.mbDetail?.id ?? null,
      lastfmArtistName: lastfmArtist,
    });
    onClose();
  }

  const artistDetail = lookupResult?.mbDetail;
  const isAmbiguous = lookupResult?.mbStatus === "ambiguous";
  const candidates: MbArtistCandidate[] = lookupResult?.mbCandidates ?? [];

  return createPortal(
    <div className="identify-overlay" {...dismiss}>
      <div className="identify-dialog" {...chrome} aria-label="Identify Artist">
        <div className="identify-header">
          <h2 className="identify-title">Identify Artist</h2>
          <button className="identify-close" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <div className="identify-body">
          {/* ── MB Search Results ── */}
          <section className="identify-section">
            <h3 className="identify-section-title">MusicBrainz</h3>
            {searchLoading && (
              <div className="identify-search-loading">
                <Loader size={13} className="identify-spinner" />
                <span>Searching…</span>
              </div>
            )}
            {searchResults && searchResults.length > 0 && (
              <div className="identify-candidates">
                {searchResults.map((c) => (
                  <button
                    key={c.id}
                    className={`identify-candidate${selectedCandidate === c.id ? " identify-candidate--selected" : ""}`}
                    onClick={() => handlePickSearchResult(c)}
                  >
                    <div className="identify-candidate-header">
                      <span className="identify-candidate-title">{c.name}</span>
                      {c.id === confirmedArtistMbid && (
                        <span className="identify-candidate-score">Matches identified album</span>
                      )}
                      {c.id !== confirmedArtistMbid && c.score != null && (
                        <span className="identify-candidate-score">{c.score}%</span>
                      )}
                      <MusicBrainzBrowseLink kind="artist" id={c.id} />
                    </div>
                    {(c.disambiguation ?? c.country) && (
                      <span className="identify-candidate-meta">
                        {[c.disambiguation, c.country].filter(Boolean).join(" · ")}
                      </span>
                    )}
                    <span className="identify-candidate-mbid">{c.id}</span>
                  </button>
                ))}
              </div>
            )}
            {searchResults && searchResults.length === 0 && !searchLoading && (
              <p className="identify-hint identify-hint--warn">No results found. Enter MBID manually below.</p>
            )}
          </section>

          <section className="identify-section">
            <h3 className="identify-section-title">Last.fm override</h3>
            <label className="identify-field">
              <span>Artist name</span>
              <input
                type="text"
                placeholder={artistName}
                value={lfmArtist}
                onChange={(e) => {
                  setLfmArtist(e.target.value);
                  setLfmArtistUsedForSearch(false);
                  setFetchEnabled(false);
                }}
              />
            </label>
          </section>

          <section className="identify-section">
            <h3 className="identify-section-title">MusicBrainz</h3>
            <label className="identify-field">
              <span>Artist MBID</span>
              <input
                type="text"
                placeholder="e.g. 65f4f0c5-ef9e-490c-aee3-909e7ae6b2ab"
                value={mbArtistId}
                onChange={(e) => {
                  setMbArtistId(e.target.value);
                  setSelectedCandidate(null);
                  setFetchEnabled(false);
                }}
              />
            </label>
          </section>

          <div className="identify-actions-row">
            <button className="identify-btn identify-btn--fetch" onClick={handleFetch} disabled={isFetching}>
              {isFetching ? <Loader size={14} className="identify-spinner" /> : <Search size={14} />}
              {isFetching ? "Looking up…" : "Look up"}
            </button>
          </div>

          {lookupResult && !isFetching && (
            <section className="identify-section identify-results">
              <div className="identify-source-row">
                <StatusBadge status={lookupResult.mbStatus} />
                <span className="identify-source-name">MusicBrainz</span>
              </div>

              {isAmbiguous && candidates.length > 0 && (
                <div className="identify-candidates">
                  <p className="identify-hint">
                    {candidates.length === 1 ? "Select to confirm:" : "Multiple matches, select one:"}
                  </p>
                  {candidates.map((c) => (
                    <button
                      key={c.id}
                      className={`identify-candidate${selectedCandidate === c.id ? " identify-candidate--selected" : ""}`}
                      onClick={() => handleSelectCandidate(c)}
                    >
                      <div className="identify-candidate-header">
                        <span className="identify-candidate-title">{c.name}</span>
                        <MusicBrainzBrowseLink kind="artist" id={c.id} />
                      </div>
                      {c.disambiguation && <span className="identify-candidate-meta">{c.disambiguation}</span>}
                      {c.country && <span className="identify-candidate-meta">{c.country}</span>}
                    </button>
                  ))}
                </div>
              )}

              {lookupResult.mbStatus === "found" && artistDetail && (
                <div className="identify-facts">
                  <div className="identify-fact-row">
                    <span className="identify-fact-label">Name</span>
                    <span className="identify-fact-value">{artistDetail.name}</span>
                  </div>
                  {artistDetail.disambiguation && (
                    <div className="identify-fact-row">
                      <span className="identify-fact-label">Disambiguation</span>
                      <span className="identify-fact-value">{artistDetail.disambiguation}</span>
                    </div>
                  )}
                  {artistDetail.country && (
                    <div className="identify-fact-row">
                      <span className="identify-fact-label">Country</span>
                      <span className="identify-fact-value">{artistDetail.country}</span>
                    </div>
                  )}
                  {artistDetail.genres.length > 0 && (
                    <div className="identify-fact-row">
                      <span className="identify-fact-label">Genres</span>
                      <span className="identify-fact-value">
                        {artistDetail.genres
                          .slice(0, 6)
                          .map((g) => g.name)
                          .join(" · ")}
                      </span>
                    </div>
                  )}
                  <div className="identify-fact-row">
                    <span className="identify-fact-label">MBID</span>
                    <span className="identify-fact-value identify-fact-value--mono">{artistDetail.id}</span>
                  </div>
                </div>
              )}

              {lookupResult.mbStatus === "not_found" && (
                <p className="identify-hint identify-hint--warn">No match found. Try entering the MBID directly.</p>
              )}

              {lookupResult.mbStatus === "error" && (
                <p className="identify-hint identify-hint--error">{lookupResult.error}</p>
              )}
            </section>
          )}
        </div>

        <div className="identify-footer">
          <button className="identify-btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="identify-btn identify-btn--primary"
            onClick={() => void handleConfirm()}
            disabled={saveIdentity.isPending}
          >
            {saveIdentity.isPending ? "Saving…" : "Confirm"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ── Shared ─────────────────────────────────────────────────────────────────────

function StatusBadge({ status }: { status: string }) {
  switch (status) {
    case "found":
      return <CheckCircle size={16} className="identify-status identify-status--found" />;
    case "not_found":
      return <XCircle size={16} className="identify-status identify-status--not-found" />;
    case "ambiguous":
      return <AlertCircle size={16} className="identify-status identify-status--ambiguous" />;
    case "error":
      return <XCircle size={16} className="identify-status identify-status--error" />;
    default:
      return null;
  }
}
