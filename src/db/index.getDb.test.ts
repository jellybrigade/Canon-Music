import { beforeEach, describe, expect, it, vi } from "vitest";

const { load, runMigrations, invoke } = vi.hoisted(() => ({ load: vi.fn(), runMigrations: vi.fn(), invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-sql", () => ({ default: { load } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./migrations", () => ({ runMigrations }));

beforeEach(() => {
  vi.resetModules();
  load.mockReset();
  runMigrations.mockReset();
  invoke.mockReset();
});

describe("getDb", () => {
  it("opens and migrates the database once for every concurrent caller", async () => {
    const database = { name: "canon" };
    load.mockResolvedValue(database);
    runMigrations.mockResolvedValue(undefined);
    const { getDb } = await import("./index");

    const opened = await Promise.all([getDb(), getDb(), getDb()]);

    expect(opened).toEqual([database, database, database]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith("sqlite:canon.db");
    expect(runMigrations).toHaveBeenCalledTimes(1);
    expect(runMigrations).toHaveBeenCalledWith(database, expect.any(Function));
  });

  it("applies each migration block through the Rust transaction command", async () => {
    load.mockResolvedValue({});
    runMigrations.mockResolvedValue(undefined);
    invoke.mockResolvedValue(undefined);
    const { getDb } = await import("./index");
    await getDb();

    const applyBlock = runMigrations.mock.calls[0]?.[1];
    const block = { version: 2, statements: ["SELECT 1"], allowsDuplicateColumn: false };
    await applyBlock(block);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("apply_migration_block", { block });
  });

  it("hands no caller the database before its migrations finish", async () => {
    let finishMigrations = () => {};
    load.mockResolvedValue({});
    runMigrations.mockReturnValue(
      new Promise<void>((resolve) => {
        finishMigrations = resolve;
      }),
    );
    const { getDb } = await import("./index");

    let isOpen = false;
    const opening = getDb().then(() => {
      isOpen = true;
    });
    await vi.waitFor(() => expect(runMigrations).toHaveBeenCalledTimes(1));
    expect(isOpen).toBe(false);

    finishMigrations();
    await opening;
    expect(isOpen).toBe(true);
  });

  it("keeps a failed migration's error for later callers instead of migrating again", async () => {
    load.mockResolvedValue({});
    runMigrations.mockRejectedValue(new Error("disk I/O error"));
    const { getDb } = await import("./index");

    await expect(getDb()).rejects.toThrow("disk I/O error");
    await expect(getDb()).rejects.toThrow("disk I/O error");
    expect(load).toHaveBeenCalledTimes(1);
    expect(runMigrations).toHaveBeenCalledTimes(1);
  });
});
