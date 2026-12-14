import { invoke } from "@tauri-apps/api/core";
import Database from "@tauri-apps/plugin-sql";
import { runMigrations } from "./migrations";

export type { Database };

let dbPromise: Promise<Database> | null = null;

export function getDb(): Promise<Database> {
  if (!dbPromise) {
    dbPromise = Database.load("sqlite:canon.db").then(async (database) => {
      await runMigrations(database, (block) => invoke("apply_migration_block", { block }));
      return database;
    });
  }
  return dbPromise;
}
