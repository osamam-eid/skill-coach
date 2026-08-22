import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAllowInfoRecorder, readAllowInfoCount } from "../src/allow-info.ts";

const tempRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "allow-info-test-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("createAllowInfoRecorder", () => {
  test("appends one JSON line per call and readAllowInfoCount reflects it", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = createAllowInfoRecorder({ stateDir });

    expect(readAllowInfoCount(stateDir)).toBe(0);

    record({ occurredAt: "2026-01-01T00:00:00.000Z", reasonClass: "allow_info", rules: ["generic-api-key-assignment"] });
    record({ occurredAt: "2026-01-01T00:01:00.000Z", reasonClass: "allow_info", rules: ["bearer-token"] });

    expect(readAllowInfoCount(stateDir)).toBe(2);

    const raw = readFileSync(join(stateDir, "allow-info.jsonl"), "utf8");
    const lines = raw.split("\n").filter((line) => line.trim().length > 0);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual({ occurredAt: "2026-01-01T00:00:00.000Z", reasonClass: "allow_info", rules: ["generic-api-key-assignment"] });
  });

  test("sets 0700 directory and 0600 file permissions", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = createAllowInfoRecorder({ stateDir });
    record({ occurredAt: "2026-01-01T00:00:00.000Z", reasonClass: "allow_info", rules: [] });

    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(stateDir, "allow-info.jsonl")).mode & 0o777).toBe(0o600);
  });

  test("never throws when the directory cannot be created or written", () => {
    const root = temporaryRoot();
    // Make a file where the state directory would need to be created, so
    // mkdirSync fails — this must be swallowed, not thrown, per F-A.
    const blockerPath = join(root, "coach");
    Bun.write(blockerPath, "not a directory");
    const record = createAllowInfoRecorder({ stateDir: blockerPath });

    expect(() => record({ occurredAt: "2026-01-01T00:00:00.000Z", reasonClass: "allow_info", rules: [] })).not.toThrow();
    expect(readAllowInfoCount(blockerPath)).toBe(0);
  });
});

describe("readAllowInfoCount", () => {
  test("returns 0 when no file exists yet", () => {
    const stateDir = join(temporaryRoot(), "coach");
    expect(readAllowInfoCount(stateDir)).toBe(0);
  });

  test("bounds the count to the newest N lines, ignoring older ones", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = createAllowInfoRecorder({ stateDir });
    for (let i = 0; i < 10; i++) {
      record({ occurredAt: `2026-01-01T00:0${i}:00.000Z`, reasonClass: "allow_info", rules: [] });
    }
    expect(readAllowInfoCount(stateDir)).toBe(10);
    expect(readAllowInfoCount(stateDir, 3)).toBe(3);
  });

  test("returns 0 rather than throwing when the file cannot be read", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = createAllowInfoRecorder({ stateDir });
    record({ occurredAt: "2026-01-01T00:00:00.000Z", reasonClass: "allow_info", rules: [] });
    chmodSync(join(stateDir, "allow-info.jsonl"), 0o000);
    expect(() => readAllowInfoCount(stateDir)).not.toThrow();
    chmodSync(join(stateDir, "allow-info.jsonl"), 0o600); // restore so afterEach's rmSync can clean up
  });
});
