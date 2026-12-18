import type { NavidromeCredential } from "../../clients/navidromeUrls";
import type { getDb } from "../../db";
import { keychain } from "../../lib/keychain";
import type { Server } from "../../types/server";

type Database = Awaited<ReturnType<typeof getDb>>;

export interface NewServerFields {
  url: string;
  altUrl: string;
  displayName: string;
  username: string;
}

// Same text as the column's `datetime('now')` default, so servers still sort by when they were added.
function sqliteNow(): string {
  return new Date().toISOString().slice(0, 19).replace("T", " ");
}

/**
 * Stores the credential, then the row, and returns the row as written. Nothing is read back: a read
 * failing after the insert must not undo the credential of a row that exists.
 */
export async function saveNewServer(
  db: Database,
  fields: NewServerFields,
  credential: NavidromeCredential,
): Promise<Server> {
  const server: Server = {
    id: crypto.randomUUID(),
    type: "navidrome",
    url: fields.url.trim().replace(/\/+$/, ""),
    alt_url: fields.altUrl.trim().replace(/\/+$/, "") || null,
    display_name: fields.displayName.trim(),
    username: fields.username.trim(),
    created_at: sqliteNow(),
  };
  await keychain.set(`canon.server.${server.id}`, "credential", JSON.stringify(credential));
  try {
    await db.execute(
      "INSERT INTO servers (id, type, url, alt_url, display_name, username, created_at) VALUES (?, 'navidrome', ?, ?, ?, ?, ?)",
      [server.id, server.url, server.alt_url, server.display_name, server.username, server.created_at],
    );
  } catch (err) {
    // The id is freshly minted, so a failed insert leaves a credential no row will ever reference.
    await keychain.delete(`canon.server.${server.id}`, "credential").catch(() => {});
    throw err;
  }
  return server;
}
