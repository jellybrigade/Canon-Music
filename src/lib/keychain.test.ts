import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SECRET_STORE_UNAVAILABLE } from "./keychain";

describe("keychain error marker", () => {
  it("matches the marker the Rust keychain puts on its errors", () => {
    const rust = readFileSync(join(__dirname, "../../src-tauri/src/keychain.rs"), "utf8");
    const declared = rust.match(/pub const SECRET_STORE_UNAVAILABLE: &str = "([^"]*)";/)?.[1];

    expect(declared).toBe(SECRET_STORE_UNAVAILABLE);
  });
});
