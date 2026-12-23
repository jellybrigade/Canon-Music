import { invoke } from "@tauri-apps/api/core";

/** Rust can't write the app's logs, least of all while exiting, so how the last session ended is logged on the next launch. */
export async function logPreviousExit(): Promise<void> {
  try {
    const previousExit = await invoke<string | null>("take_previous_exit");
    if (previousExit) console.info(`Previous session ended:\n${previousExit}`);
  } catch (err) {
    console.warn("Reading how the previous session ended failed", err);
  }
}
