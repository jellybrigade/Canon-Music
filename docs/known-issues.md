# Known Issues

Bug classes that shipped once, loaded every session. One line per lesson: `- **Lesson.** cause; fix. grep: pattern`. Cap 99 lines, 220 chars a line (`docShapeGuard.test.ts`); detail lives in code and tests.
Classes a sweep test guards have no entry: see `src/lib/*Guard.test.ts`, `serverScoping`, `sqlEscaping`, `trackIdTables`, `genreIdTables`, `rustTestSchema`. `grep:` runs over non-test `src`.

## Platform / audio
- **Popups self-close on their own clicks.** The opening click reaches the outside listener, and a portaled popup is outside its wrapper; use `useClickOutside`, pass the portal ref. grep: `addEventListener\("mousedown"`
- **Focus-loss compositor crash is upstream `wry`.** Keep the `web-process-terminated` reload, blur stamp, nvidia quirk, hidden-then-show window, smooth scroll off; never touch `set_hardware_acceleration_policy` blind.
- **ALSA underruns under load.** `open_output` asks a fixed 100ms buffer; never `BufferSize::Default` or cpal's `pulseaudio` host (renames the client, so the mixer forgets volume).
- **A player on a dead output never drains.** rodio's `connect_new` can't fail; the error callback sets `output_lost`, checked at play start and by the watcher.
- **Anything the output pulls must never wait.** Every source is a `BufferedSource` (own decoder thread, ring); never decode or `try_seek` in the audio callback. grep: `Decoder::new|sink.append`
- **Build decoders through `open_decoder`.** Seekable, byte length, exact seeks, never coarse: coarse broke MP3 streams and landed VBR 1-17s off; FLAC needs a raw stream's Content-Length. grep: `with_coarse_seek`
- **Rust resources need bounds.** Read-only rusqlite can't own the WAL `-shm` (`library_read` opens READ_WRITE, no CREATE); the cover proxy takes a permit before `spawn_blocking`, cap 16.
- **Two HTTP stacks, two proxy configs and cert stores.** libsoup for API (PAC), reqwest for covers (native roots); a dead PAC stalls `fetch` 25s. Name which client saw an error; `failure_cause` walks it.
- **A LAN scan is lossy, unordered and proxy-blind.** Search twice, group by device uuid, sort, `no_proxy()`; a renderer's identity is `avTransportControlUrl`, not its host; `Url::join`, decode XML escapes.
- **"Something answered" is not "the right thing answered".** `probe_server` counts only 2xx as up, and the first 2xx probe closes the breaker; a diagnosis used only in text decides nothing.
- **WebKit trails Node.** `err.stack` has no message line (`formatLogValue` adds it); `URL.canParse`, `groupBy`, `toSorted`, `findLast` threw on older builds. grep: `canParse|groupBy|toSorted|findLast`
- **WebKitGTK keeps a stale layout until a repaint.** Use `@container`, not `@media (max-height)`; key `overflow-x` lists on their toggle. Not reproducible in jsdom. grep(css): `@media \(m(ax|in)-height`
- **CSS paint traps.** `overflow` clips a `box-shadow` ring (pad every side); `container-type: size` paints over later unpositioned siblings (position them). grep(css): `container-type: size`
- **"Load failed" after ~25s is usually systemd-resolved.** Check `resolvectl status` first; 12s `AbortController`, 3 retries, non-fatal `skippedStages`.

## Build / release
- **A test-only devDependency broke the Windows build.** `better-sqlite3` node-gyp; install with `--ignore-scripts` + `pnpm rebuild esbuild`.
- **Green release page != complete release.** Count assets after `/release`; a release is `latest` before its assets: stay draft until `finalize` uploads `latest.json`, one `draft` job creates it.

## Async / lifecycle
- **Fire-and-forget commands owe an event on every exit.** A Rust `Err` without an emit strands a one-shot `listen()`; `await invoke()` on a `thread::spawn` command measures IPC, not work. grep: `await listen`
- **Late listeners miss what was sent.** One app-wide waveform listener keeps every run's chunks; single-writer temp files need TS enforcement (`waveformInFlight`).
- **Resuming after an await checks intent, not state.** `pauseRequestedDuringLoad`, `awaitHostBudget`, `DlnaTarget`'s position epoch and one-at-a-time Pause/Play; a fast path around `next()` skipped its guards.
- **A command that returns early can't be acted on yet.** `audio_play` returns before the sink exists (`reconcile_pause`, start position rides `startSeconds`); a poller diffing out-and-back misses it (`EmptyCallback`).
- **Publish a thread's result under the lock that checks it is still current.** A skip or Stop while a sink was built left it playing; `publish_if_current`. grep: `sink_arc.lock\(\)`
- **An optimistic local write needs the remote answer and an undo.** `toggleLove` and `seek` restore on refusal; `latestWrite` withdraws older ratings and queue saves. Sync spares toggles (`noteLoveWrite`, twice).
- **A file served before its record exists can be cached, swept or lost.** A cover choice is served only to a URL naming its revision; TS runs saves, clears and loads one at a time.
- **Cancel work by batch, not id, and cap it.** `audio_keep_waveforms` keeps the playing and next two tracks; waveforms read the player's own bytes (`StreamTap`), never a transcode per track.
- **Pre-scheduled work must carry its decision.** `gaplessEnqueued` holds `{track, position, wraps, wrapOrder}`; later setting or queue edits withdraw it (`withdrawGaplessHandOff*`, `handOffKey`).
- **Deadlines bound bodies and streams; waits use the monotonic clock.** `boundedFetch` rearms across the body; `fail()`/`finish()` need the `play_id`; transcode length is estimated (`correct_total`); `holdOffHost`.
- **Un-abortable promises and timers write to dead components.** Mounted guards, timers cleared on unmount, set in setup (StrictMode-safe: `renderHook` `reactStrictMode`). grep: `^\s+(void )?setTimeout\(|useRef\(true\)`
- **An in-flight guard must outlive the effect.** Module `Set` keyed by server (`useScrobbleFlush`), one chain for log flushes; an awaited resource escapes cleanup (`useWakeLock`). grep: `^\s{4,}let \w+ = false;`
- **Router callbacks in deps re-arm listeners.** `navigate` changes per location; hold it in a ref. grep: `\}, \[[^]]*(navigate|searchParams|location)`
- **A module promise memo cleared only on success stays poisoned.** Clear in `catch` under a generation check (exception `dbPromise`); a read during invalidation must not cache. grep: `^let .*Promise<`
- **A guard keyed on one error type isn't the broad condition.** `apiPost` retries only idempotent calls; every request and media URL tries the route that last answered; `useConnectionTest` pings both.
- **A reset written in an effect is one commit late.** Store the key with the result, derive `result.key === key ? result : null` (`useTracks`, `useTourEvents`, `usePlaylistResumePoint`) or key the child (`TourCard`).
- **One-shot reports of live state go wrong once it moves.** `useScrobble` now-playing gates on `isPlaying`; `useRadio` needs `hasPlayedRef`; a restored queue isn't news (`useQueueSync` waits for a play).

## Data / SQL / sync
- **A decision stored from inputs still loading is final.** Lookups wait for tracks and `useSetting`'s loaded flag, handlers `readSetting`; `identifyAndSaveAlbum` retries transients. grep: `useSetting\(|useBoolSetting\(`
- **Scores from names alone tie releases sharing them.** Auto-confirm needs artist and title each at `AUTO_CONFIRM_NAME_FLOOR`; cover and bio matches need name equality; a free-text miss isn't "none".
- **Claims stamped on start and cleared on success stick.** Every terminal path decides the flag; refs hold the id, not a boolean. grep: `useRef\(false\)`
- **A request refused because work runs is lost.** `queueIfBusy` reruns once, `runEnrichment` joins the live pass; forced runs keep `forceTrackPass`; tag writers `renormalizeAlbum`. grep: `runSync\(|clearSyncWatermark`
- **Queue invariants hold at every writer.** `normalizeShuffleOrder` before any index (restore too); restore uses state-only `restoreQueue`, `resume()` errors on null `streamUrl`. grep: `shuffleOrder\[.*\]!`
- **A walk that stops at the first known item trusts the order.** `newest` isn't add order, so a quick sync stops only after a page of stored albums, and runs full when none is stored.
- **A paging loop bounded only by the server is unbounded.** `fetchAllAlbums` caps offset; reads feeding a capped list carry the cap (`loadGenreSeedTracks` needs `limit`). grep: `while \(true\)`
- **Data cleared on refetch, or behind a long pass, reads as missing.** Keep loaded entries, drop gone ids; cap bytes; first-sync hearts go before the track pass (`syncFirstLoved`). grep: `\.clear\(\)`
- **Filter in SQL; delete only what landed.** A retried rejected write assumes it never landed (`useScrobbleFlush` re-reads the row); a crash report is deleted on send, not read (`clear_crash_report`).
- **Partial delete from an ordered table needs a renumber.** `playlist_tracks.position` gaps; `resolveResumeIndex` follows ids; `playlist_append_tracks` is one transaction. grep: `MAX\(position\)`
- **Keychain reads: once, and retried.** Pass the credential as a param; a locked store at autostart is transient (retry ladder + Try again). grep: `keychain\.get|get_credential|retry: false`
- **A skip fast-path freezes columns only it writes.** `songExists` probes three ids, an unfinished forced pass stays marked (`trackPassPendingKey`); `healTracksFts` reindexes; resume via `tracks_read_scan`.
- **A server-assigned id is a cache, not an identity.** `planTrackIdRemap` pairs by `file_path` in album, then across (`carryAcrossAlbums`); a stale id listed elsewhere moved. grep: `insertTracksBatch\(|SET id = `
- **Per-statement conflict handling decides per statement.** `OR IGNORE` moved children onto a refused row; `OR REPLACE` resets unnamed columns; tag writers delete the diff. grep: `INSERT OR REPLACE`
- **Errors keep their code.** Every envelope failure throws `SubsonicError`; `checkEnvelope` records 40/44 per server; flush drops 70, breaks on 40/41/50. grep: `throw new Error\(.*error\?\.message`
- **Effects and queries must gate on what they use.** An effect bailing on an unfilled ref never runs (`useMeasuredElement`); local queries don't wait on the network credential; repairs mark the id first.
- **Keys must name their owner.** Scroll memory keyed by sort alone shared offsets (`scrollMemoryKey`); only shared `QK.*` keys can be invalidated or prefetched. grep: `useScrollMemory\(|queryKey: \[`
- **A source that failed hasn't said "none".** Fetchers reject on timeout, 5xx, locked key store, retired key; only every source answering records a miss; `"cleared"` marks cached none. grep: `\.catch\(\(\) => null\)`
- **A permanent refusal retried as an outage loops forever.** Last.fm's Pro-only 403 left 1600 albums due every launch (`getApiKey`: refused key = none); identify misses wait out the staleness window.
- **A write updating one copy leaves others stale.** List every copy of the column: RQ keys, session stores, `refreshAliasReads`, `loadSettings` after import. grep: `UPDATE (albums|artists|tracks) SET`
- **Ties in `ORDER BY`/`GROUP BY` pick arbitrarily.** Every `LIMIT` needs a total order ending on id; `ROW_NUMBER()`/`MIN()` over bare columns; a tagged year dates the edition (`reissueSql`). grep(rs): `GROUP BY`
- **A sum over rows keyed wider than the fact overcounts.** `track_tags` has a row per source; sum over distinct `(track_id, canonical_id, kind)`; damp by every genre carried. grep: `(SUM|COUNT)\((sw|tt)\.`
- **Identifiers need normalized, owner-keyed compares.** `LOWER(TRIM())` both sides, `sqlNorm` = `sqlNormExpression`, spellings (`tagMatchKey`, `getManualMappings`), `creditedArtistKeys`. grep: `REPLACE\(REPLACE\(TRIM`
- **Every mirrored read is scoped by `server_id` from the row.** `purge_server` takes rows and `servers` row as one; caps follow the server filter; Home and genre counts use the active server. grep: `AS MATERIALIZED`
- **Process-wide state answers for servers it never saw.** Key breakers, cover URLs, caches by server; ignore re-opens in a cooldown; a refusal isn't evidence (`TransportStalledError`). grep: `Failures\+\+`
- **A secret outlives its row, and leaks into errors.** Roll back the keychain write; `logger.ts` and `boundedFetch` redact; covers are always `cover://`. grep: `[?&][a-zA-Z_]+=\$\{[^}]*(key|token)`
- **A 2xx body isn't the type you asked for.** `classify_stream_response` checks the head (Subsonic errors ride 200); check redirects before following (`https_only_redirects`). grep(rs): `::load_from_memory|image::load`
- **A stand-in for a missing measurement must be neutral.** No ReplayGain peak means no cap, so every source ends in a limiter (`gain.rs`) and carries its own gain from sample one. grep: `Math\.(min|max)\([^)]*\?\?`
- **An empty read and a broken button look the same.** Play paths use `loadAlbumTracksForPlay` and report failure; refused saves say why in the bottom notice, never only the console. grep: `\.catch\(\(\) => \{?\s*set`
- **A lookup miss skipped with `continue` deletes data.** Deleting a genre clears every `canonical_id` table; missing nodes go to unmapped (`resolveGenreTags`). grep: `DELETE FROM album_genres`
- **Invalid-intermediate multi-writes are Rust transactions.** The TS pool has no connection affinity, migration blocks too (`apply_migration_block`); create smart playlists with their tracks. grep: `"BEGIN"`
- **Row types fail whole reads or miss builders.** A non-`Option` field over a nullable column emptied a view (grep(rs): `^\s+\w+: (String|i64|f64),$`); `replayGainFromRow` is the one builder. grep: `artworkRef:`
- **SQL NULL traps.** `x NOT IN (...)` is never true for NULL (guard `x IS NULL OR`); NULL sorts first (`x IS NULL, x ASC`); text `REPLACE` over JSON hits every string (`genre_carry.rs`).

## UI / overlays / navigation
- **Overlay keys must ask "am I on top".** Window `keydown` uses `useOverlayAbove()`, Escape uses `useModalChrome`'s registry; menus don't register. grep: `addEventListener\("keydown"`
- **Backdrop `click` fires on drags.** `useOverlayDismiss` needs mousedown and release on the backdrop and takes `closable`; never `stopPropagation`. grep: `onClick=\{\(e\) => e.stopPropagation`
- **Navigation owns overlay dismissal and history.** `useAppNavigation` runs `dismissOverlays` outside `startTransition`; `goTo` skips same-path pushes; track the first entry via `useNavigationType`. grep: `navigate\(`
- **Same-typed positional ids swap.** Take `{ albumId, trackId }`. grep: `\w*Id: string, \w*Id: string\) =>`
- **Router and saved-row state must resync.** A router value in `useState` never follows (`useCoverPickerDialogs(album.id)`); a copied saved-row field describes that row. grep: `useState\((searchParams|params)`
- **`null` for pending, absent and failed paints one blank.** Name pending, hooks return `error`, views render it first (`LoadError`); a refetch with rows isn't loading; `keepPreviousData` where the old answer is fair.
- **A prerequisite gate has three states.** Pending, failed, absent: use `CredentialGate`/`CredentialNotice`; an error path must not build values that can throw (`pingFailureMessage`). grep: `new URL\(`
- **Partial opt-out of the `input, button` base rule keeps what it forgot.** Box-shadow, radius, `text-align: center`; use `.btn-bare`, no `!important` resets. grep(css): `background: none`
- **CSS geometry traps.** A hit-area halo grows away from neighbours; a pseudo-element overlay breaks on variable shapes; a `display: contents` cell that renders `null` shifts columns. grep(css): `inset: -|subgrid`
- **Callers reaching past a shared entry point skip its rule.** Every radio start goes through `useStartRadio`; Home's "heard" is `TRACK_HEARD_SQL` (offline queue too). grep: `getState\(\).startRadio\(`
- **A shuffle with a constant seed repeats.** Seed per mount (`useVaultPicks`), store the pick per seed (For You); `sampleFromHead` has no unshuffled seed. grep: `seededShuffle\(|sampleFromHead\(`
- **State about one subject dies with it.** Store which option was chosen (`sleepTimerMinutes`); popup sub-modes live in the popup; a prefill is derived until the user types (`Wizard` display name).
- **Narrow columns and `vh` can't show what they hold.** Playback errors get a full-width row (`BottomNotices`); check fixed columns against 560 less the player bar; scroll, don't clip. grep(css): `flex: 0 0 [0-9]+px`
- **Geometry in TS drifts from CSS.** Card grids read it off `CardGridProbe`; pass `paddingStart`/`paddingEnd`; remeasure on new estimates; A-Z scrubbers scan all albums. grep: `CARD_MIN|(GRID|COL|ROW)_GAP`
- **A polled position jumps on seek.** `useSeekBar` drops easing on `isJump`; `useScrobble` sums only steps within wall time. grep: `s\.elapsed\)`

## Testing
- **Time it before theorising.** `pnpm test:run --testTimeout=60000 --reporter=verbose`; over 1500ms needs an explanation. Set distant-timer state directly, not by advancing fake time. grep: `advanceTimersByTime`
- **Shared mock `Response`s and fixed sleeps lie.** A body reads once: `mockImplementation(() => ...)`; use `actUntil()`/`forkTestDb()`, fake timers; absence needs `waitFor`. grep: `setTimeout\(r(esolve)?`
