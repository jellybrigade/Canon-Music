import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SESSION_STATE_KEYS } from "./sessionStateKeys";

const SRC = join(__dirname, "..");
const REGISTRY = join(__dirname, "sessionStateKeys.ts");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "test" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

// A state key written under its own literal is one the settings backup would export.
describe("session state settings keys", () => {
  const files = sourceFiles(SRC).filter((path) => path !== REGISTRY);

  it("are written only through the registry", () => {
    const stateKeys = Object.values(SESSION_STATE_KEYS).join("|");
    const literalWrite = new RegExp(`INTO settings[^;]*'(${stateKeys})'`);
    const offenders = files.filter((path) => literalWrite.test(readFileSync(path, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("build per-server keys through the registry", () => {
    const offenders = files.filter((path) => /[`"']server\.[a-z_]+\./.test(readFileSync(path, "utf8")));
    expect(offenders).toEqual([]);
  });
});
