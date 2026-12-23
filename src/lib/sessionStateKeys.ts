// Settings rows that hold session state or per-server caches, not preferences. Writers take their
// keys from here, so the settings backup can leave every one of them out without a list of its own.
export const SESSION_STATE_KEYS = {
  queueState: "queue_state",
  radioActive: "radio_active",
  radioSeed: "radio_seed",
  radioMode: "radio_mode",
  radioLabel: "radio_label",
  // Asked for in setup's last step; cleared once that first full metadata fetch has ended.
  firstMetadataFetch: "enrichment.first_fetch_pending",
  // Written by the Rust genre carry (`TREE_VERSION_KEY` in `genre_carry.rs`).
  genreTreeVersion: "genre_tree_version",
} as const;

const SERVER_SCOPED_PREFIX = "server.";

/** A settings key holding one server's cached answer; never exported, as it names that server's state. */
export function serverScopedSettingKey(name: string, serverId: string): string {
  return `${SERVER_SCOPED_PREFIX}${name}.${serverId}`;
}

export function openSubsonicExtensionsKey(serverId: string): string {
  return serverScopedSettingKey("opensub_extensions", serverId);
}

/** Set while a forced track pass for the server has not finished; the next sync forces one again. */
export function trackPassPendingKey(serverId: string): string {
  return serverScopedSettingKey("track_pass_pending", serverId);
}

const STATE_KEYS: ReadonlySet<string> = new Set(Object.values(SESSION_STATE_KEYS));

export function isSessionStateKey(key: string): boolean {
  return STATE_KEYS.has(key) || key.startsWith(SERVER_SCOPED_PREFIX);
}
