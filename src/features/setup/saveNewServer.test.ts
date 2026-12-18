vi.mock("@tauri-apps/api/core", async () => (await import("../../test/mocks/tauri")).coreModule);

import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke, resetTauriMocks } from "../../test/mocks/tauri";
import { createMigratedTestDb, type FakeDatabase } from "../../test/sqlite";
import { saveNewServer } from "./saveNewServer";

const FIELDS = { url: " http://music.local/ ", altUrl: "", displayName: " Music ", username: " me " };
const CREDENTIAL = { type: "md5", token: "t", salt: "s" } as const;
let db: FakeDatabase;

function credentialCalls(command: string) {
  return invoke.mock.calls.filter(([cmd]) => cmd === command);
}

beforeEach(async () => {
  resetTauriMocks();
  db = await createMigratedTestDb();
});

describe("saveNewServer", () => {
  it("returns the row exactly as stored, without reading it back", async () => {
    const server = await saveNewServer(db as never, FIELDS, CREDENTIAL);

    const stored = db.raw
      .prepare("SELECT id, type, url, alt_url, display_name, username, created_at FROM servers")
      .all();
    expect(stored).toEqual([server]);
    expect(db.selectCount).toBe(0);
    expect(credentialCalls("set_credential")).toHaveLength(1);
    expect(credentialCalls("delete_credential")).toHaveLength(0);
  });

  it("removes the credential when the row cannot be written", async () => {
    db.execute = () => Promise.reject(new Error("database is locked"));

    await expect(saveNewServer(db as never, FIELDS, CREDENTIAL)).rejects.toThrow("database is locked");

    const [setCall] = credentialCalls("set_credential");
    const [deleteCall] = credentialCalls("delete_credential");
    const setService = (setCall?.[1] as { service?: string } | undefined)?.service;
    expect(setService).toBeDefined();
    expect((deleteCall?.[1] as { service?: string } | undefined)?.service).toBe(setService);
  });
});
