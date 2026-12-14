export const QK = {
  servers: () => ["servers"] as const,
  serverCredential: (serverId: string | undefined) => ["server-credential", serverId] as const,

  albums: (sort?: string, canonicalIds?: unknown) => ["albums", sort, canonicalIds] as const,
  albumsListeningStats: (serverId: string) => ["albums", "listening-stats", serverId] as const,
  albumsListeningStatsAll: () => ["albums", "listening-stats"] as const,
  /** Partially-heard albums. Backs both "Finish the album" and "Almost done". */
  albumsPartiallyHeard: (serverId: string) => ["albums", "partially-heard", serverId] as const,
  albumsPartiallyHeardAll: () => ["albums", "partially-heard"] as const,
  /** One album row for the detail route; nested under `albums` for broad invalidation,
   * scoped by server since the row alone doesn't guarantee the selected server. */
  albumById: (albumId: string | undefined, serverId: string | undefined) =>
    ["albums", "by-id", albumId, serverId] as const,
  // Partial key for broad invalidation of all album queries
  albumsAll: () => ["albums"] as const,

  carousel: (type: string, serverId?: string) => ["carousel", type, serverId] as const,

  artists: () => ["artists"] as const,
  /** One artist row, for the detail route. Nested under `artists`, scoped by server. */
  artistByName: (artistName: string | undefined, serverId: string | undefined) =>
    ["artists", "by-name", artistName, serverId] as const,

  genreDisplayMappings: () => ["genre-display-mappings"] as const,

  search: (serverId: string, query: string) => ["search", serverId, query] as const,

  /** A playlist's custom cover image; the revision changes whenever the image does. */
  playlistCover: (playlistId: string, revision: string | null) => ["playlist-cover", playlistId, revision] as const,

  pins: (serverId: string | undefined) => ["pins", serverId] as const,
  pinsAll: () => ["pins"] as const,
  recents: (serverId: string | undefined) => ["recents", serverId] as const,
  recentsAll: () => ["recents"] as const,

  tagVocab: () => ["tag-vocab"] as const,
  /** Under `tagVocab` so every mapping or tree write that refreshes the vocabulary re-sweeps it. */
  danglingGenreIds: () => ["tag-vocab", "dangling-genre-ids"] as const,
  tagMappings: () => ["tag_mappings"] as const,
  tagAlbums: (rawValue: string, kind: string, serverId: string | undefined) =>
    ["tag-albums", rawValue, kind, serverId] as const,
  tagRapToHipHop: () => ["settings", "tags.rap_to_hiphop"] as const,

  trackTagsAlbum: (albumId: string) => ["track_tags", "album", albumId] as const,
  trackTagsAll: () => ["track_tags"] as const,
  trackTagsOffTree: () => ["track_tags", "off_tree_albums"] as const,
  trackTagsStats: () => ["track_tags", "stats"] as const,
  albumsTagsRefreshedAt: (albumId: string) => ["albums", "tags_refreshed_at", albumId] as const,
  albumsStale: (staleDays: number) => ["albums", "stale", staleDays] as const,

  recentlyReleased: (serverId: string, limit: number) => ["recently-released", serverId, limit] as const,
  recentlyReleasedAll: () => ["recently-released"] as const,
  lookedUpFacts: (albumId: string, serverId: string) => ["looked-up-facts", albumId, serverId] as const,
  lookedUpFactsAll: () => ["looked-up-facts"] as const,
  spotlightGenres: (albumId: string) => ["spotlight-genres", albumId] as const,
  recommendedSpotlight: (albumId: string | null) => ["recommended-spotlight", albumId] as const,

  artistTopTracks: (artistName: string, serverId: string) => ["artist-top-tracks", artistName, serverId] as const,
  // Deliberately not artistTopTracks: this is a single-row probe, and writing a
  // one-element result under the full list's key would starve the artist page.
  artistSeedTrack: (artistName: string, serverId: string) => ["artist-seed-track", artistName, serverId] as const,
  artistAppearsOn: (artistName: string, serverId: string) => ["artist-appears-on", artistName, serverId] as const,
  artistGenres: (artistName: string, serverId: string) => ["artist-genres", artistName, serverId] as const,
  similarInLibrary: (names: string[], serverId: string) => ["similar-in-library", names, serverId] as const,
  similarArtistAlbums: (names: string[], serverId: string) => ["similar-artist-albums", names, serverId] as const,

  trackRawTags: (trackId: string | undefined) => ["track-raw-tags", trackId] as const,
  albumRawGenreMap: (albumId: string) => ["album-raw-genre-map", albumId] as const,
  trackRating: (nativeTrackId: string | null) => ["trackRating", nativeTrackId] as const,

  normalizedTags: (albumId: string) => ["normalized-tags", albumId] as const,
  normalizedTagsAll: () => ["normalized-tags"] as const,
  albumUnmatchedGenres: (albumId: string) => ["album-unmatched-genres", albumId] as const,
  albumGenreRawSources: (albumId: string) => ["album-genre-raw-sources", albumId] as const,
  albumGenreExclusions: (albumId: string) => ["album-genre-exclusions", albumId] as const,
  albumsLastComputedAt: () => ["albums", "last-computed-at"] as const,
  albumIdentityAll: () => ["album-identity"] as const,

  tourEvents: (artistName: string) => ["tour-events", artistName] as const,
  lyrics: (trackId: string | null, overrideArtist: string | null, overrideTitle: string | null) =>
    ["lyrics", trackId, overrideArtist, overrideTitle] as const,
  lyricsTrack: (trackId: string) => ["lyrics", trackId] as const,

  artistAliases: () => ["artist-aliases"] as const,
  artistCanonicalOf: (aliasName: string) => ["artist-aliases", "canonical-of", aliasName] as const,

  artistIdentity: (artistName: string) => ["artist-identity", artistName] as const,
  confirmedArtistMbid: (artistName: string) => ["confirmed-artist-mbid", artistName] as const,
  artistEnrichmentAll: () => ["artist-enrichment"] as const,
  artistEnrichment: (artistName: string) => ["artist-enrichment", artistName] as const,
  artistPopularTracksAll: () => ["artist-popular-tracks"] as const,
  artistPopularTracks: (lastfmName: string, artistName: string) =>
    ["artist-popular-tracks", lastfmName, artistName] as const,
  artistEssentialAlbumsAll: () => ["artist-essential-albums"] as const,
  artistEssentialAlbumsOf: (lastfmName: string, artistName: string) =>
    ["artist-essential-albums", lastfmName, artistName] as const,
  artistEssentialAlbums: (lastfmName: string, artistName: string, albumIds: string[]) =>
    ["artist-essential-albums", lastfmName, artistName, albumIds] as const,
  popularTrackMatch: (artistName: string, source: string | null, trackIds: string[]) =>
    ["popular-track-match", artistName, source, trackIds] as const,
  identifyArtist: (artistName: string, mbArtistId?: string | null) =>
    ["identify-artist", artistName, mbArtistId] as const,

  albumIdentity: (albumId: string) => ["album-identity", albumId] as const,
  albumEnrichment: (albumId: string) => ["album-enrichment", albumId] as const,
  albumIdentifyCandidatesAll: () => ["album-identify-candidates"] as const,
  albumIdentifyCandidates: <Search extends { albumId: string }>(search: Search) =>
    ["album-identify-candidates", search.albumId, search] as const,
  releaseGroupTracksAll: () => ["release-group-tracks"] as const,
  releaseGroupTracks: (releaseGroupId: string, trackCount: number) =>
    ["release-group-tracks", releaseGroupId, trackCount] as const,
  autoIdentifyAlbumAll: () => ["auto-identify-album"] as const,
  autoIdentifyAlbum: <Lookup extends { albumId: string }>(lookup: Lookup) =>
    ["auto-identify-album", lookup.albumId, lookup] as const,
  failedLookupAlbumIds: () => ["failed-lookup-album-ids"] as const,
  failedLookupAlbumIdsFor: (serverId: string) => ["failed-lookup-album-ids", serverId] as const,
  failedLookupAlbums: () => ["failed-lookup-albums"] as const,
  failedLookupAlbumsFor: (serverId: string) => ["failed-lookup-albums", serverId] as const,

  nowPlayingAlbums: (artistName: string | null, serverId: string | null) =>
    ["nowplaying-albums", artistName, serverId] as const,
  nowPlayingTopTracks: (artistName: string | null, serverId: string | null) =>
    ["nowplaying-top-tracks", artistName, serverId] as const,
  suggestedTracks: (artistName: string | null, trackId: string | null, serverId: string | null) =>
    ["suggested-tracks", artistName, trackId, serverId] as const,

  userTreeNodes: () => ["user-tree-nodes"] as const,
  /** Under `userTreeNodes`: every user node write busts the tree and refreshes that key. */
  canonTreeNodes: () => ["user-tree-nodes", "canon-tree"] as const,
  /** Under `userTreeNodes` too; also refreshed after a sync, a normalizer pass and a tag refresh. */
  genreTree: (serverId: string) => ["user-tree-nodes", "genre-tree", serverId] as const,
  genreTreeAll: () => ["user-tree-nodes", "genre-tree"] as const,
  userTreeChangelog: () => ["user-tree-changelog"] as const,

  settingsLastfmMinTagCount: () => ["settings", "lastfm.min_tag_count"] as const,
  settingsMbAutoIdentify: () => ["settings", "musicbrainz.auto_identify"] as const,
  settingsMbMinFolksonomy: () => ["settings", "musicbrainz.min_folksonomy_count"] as const,
  settingsFanartApiKey: () => ["settings", "fanart.api_key"] as const,
  settingsAll: () => ["settings"] as const,
  scrobbleQueueCount: (serverId?: string) => ["scrobble_queue", "count", serverId] as const,
  replayGainCoverage: (serverId: string | undefined) => ["replay-gain-coverage", serverId] as const,
  waveformsMissingCount: (serverId: string | undefined) => ["waveforms", "missing-count", serverId] as const,

  albumCovers: () => ["album-covers"] as const,
  albumCoverInputs: (serverId: string, albumId: string) => ["album-cover-inputs", serverId, albumId] as const,
  albumCoverCandidates: (
    serverId: string,
    albumId: string,
    inputs: { releaseMbid: string | null; releaseGroupMbid: string | null; hasFanartKey: boolean | null },
  ) => ["album-cover-candidates", serverId, albumId, inputs] as const,
  albumCoverOverride: (serverId: string, albumId: string) => ["album-cover-override", serverId, albumId] as const,
  /** No server = every server's count, for invalidation. */
  albumCoversMissingCount: (serverId?: string) =>
    serverId === undefined
      ? (["album-covers", "missing-count"] as const)
      : (["album-covers", "missing-count", serverId] as const),

  artistCovers: () => ["artist-covers"] as const,
  artistCoversMissingCount: () => ["artist-covers", "missing-count"] as const,
} as const;
