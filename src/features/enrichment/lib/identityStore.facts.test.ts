import { beforeEach, describe, expect, it } from "vitest";
import { createMigratedTestDb, type FakeDatabase } from "../../../test/sqlite";
import { readAlbumIdentifyFacts } from "./identityStore";

let db: FakeDatabase;

async function insertTrack(id: string, serverId: string, over: { title: string; disc: number | null; track: number }) {
  await db.execute(
    `INSERT INTO tracks (id, server_id, server_type, title, album_id, duration, track_number, disc_number)
     VALUES (?, ?, 'navidrome', ?, 'al-1', 200, ?, ?)`,
    [id, serverId, over.title, over.track, over.disc],
  );
}

beforeEach(async () => {
  db = await createMigratedTestDb();
  await db.execute(
    "INSERT INTO albums (id, server_id, server_type, name, artist) VALUES ('al-1', 'srv', 'navidrome', 'Album', 'Artist')",
  );
});

describe("readAlbumIdentifyFacts", () => {
  it("reads the album's own tracks on its own server, in disc and track order", async () => {
    await insertTrack("t-3", "srv", { title: "Disc Two Opener", disc: 2, track: 1 });
    await insertTrack("t-2", "srv", { title: "Second", disc: 1, track: 2 });
    await insertTrack("t-1", "srv", { title: "First", disc: 1, track: 1 });
    await insertTrack("other-server", "srv-2", { title: "Elsewhere", disc: 1, track: 1 });

    const facts = await readAlbumIdentifyFacts(db as never, { albumId: "al-1", serverId: "srv" });

    expect(facts?.tracks).toEqual([
      { title: "First", durationSeconds: 200, trackNumber: 1, discNumber: 1 },
      { title: "Second", durationSeconds: 200, trackNumber: 2, discNumber: 1 },
      { title: "Disc Two Opener", durationSeconds: 200, trackNumber: 1, discNumber: 2 },
    ]);
  });
});
