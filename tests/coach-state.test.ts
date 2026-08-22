import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendObservationLine, ensureCoachStateDir, OBSERVATIONS_FILE_NAME, UnscannedObservationRejectedError } from "../src/coach-state";

const tempDirs: string[] = [];

async function makeTempStateDir(): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), "skill-coach-test-"));
  tempDirs.push(base);
  return join(base, "coach");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("ensureCoachStateDir", () => {
  test("creates the directory restricted to the owner (0700)", async () => {
    const stateDir = await makeTempStateDir();
    await ensureCoachStateDir(stateDir);

    const info = await stat(stateDir);
    expect(info.isDirectory()).toBe(true);
    expect(info.mode & 0o777).toBe(0o700);
  });

  test("is idempotent across repeated calls", async () => {
    const stateDir = await makeTempStateDir();
    await ensureCoachStateDir(stateDir);
    await ensureCoachStateDir(stateDir);

    const info = await stat(stateDir);
    expect(info.mode & 0o777).toBe(0o700);
  });
});

describe("appendObservationLine", () => {
  test("writes a 0600 JSONL file and appends subsequent lines", async () => {
    const stateDir = await makeTempStateDir();

    await appendObservationLine(stateDir, JSON.stringify({ id: "obs-1" }));
    await appendObservationLine(stateDir, JSON.stringify({ id: "obs-2" }));

    const filePath = join(stateDir, OBSERVATIONS_FILE_NAME);
    const info = await stat(filePath);
    expect(info.mode & 0o777).toBe(0o600);

    const content = await readFile(filePath, "utf8");
    const lines = content.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toEqual({ id: "obs-1" });
    expect(JSON.parse(lines[1])).toEqual({ id: "obs-2" });
  });

  test("creates the state directory on first write if it does not yet exist", async () => {
    const stateDir = await makeTempStateDir();
    await appendObservationLine(stateDir, JSON.stringify({ id: "obs-1" }));

    const dirInfo = await stat(stateDir);
    expect(dirInfo.isDirectory()).toBe(true);
    expect(dirInfo.mode & 0o777).toBe(0o700);
  });

  test("rejects a hand-constructed StoredObservation carrying secret-shaped content, even when buildStoredObservation and any upstream scan step are skipped entirely", async () => {
    const stateDir = await makeTempStateDir();
    const secretShaped = {
      id: "obs-1",
      recordedAt: new Date().toISOString(),
      observation: {
        kind: "verified_solution",
        subject: "test",
        evidenceRefs: ["AKIAABCDEFGHIJKLMNOP"],
        verification: "x",
        affectedArtifacts: ["a"],
        impact: "low",
      },
    };

    await expect(appendObservationLine(stateDir, JSON.stringify(secretShaped))).rejects.toThrow(
      UnscannedObservationRejectedError,
    );

    // Nothing was persisted: reject-before-write, not reject-after-write.
    await expect(stat(join(stateDir, OBSERVATIONS_FILE_NAME))).rejects.toThrow();
  });

  test("rejects a hand-constructed StoredObservation carrying portability-sensitive content (absolute home path) at the same boundary", async () => {
    const stateDir = await makeTempStateDir();
    const portabilityShaped = {
      id: "obs-2",
      recordedAt: new Date().toISOString(),
      observation: {
        kind: "verified_solution",
        subject: "test",
        evidenceRefs: ["/home/reviewer/private-notes.md"],
        verification: "x",
        affectedArtifacts: ["a"],
        impact: "low",
      },
    };

    await expect(appendObservationLine(stateDir, JSON.stringify(portabilityShaped))).rejects.toThrow(
      UnscannedObservationRejectedError,
    );
  });

  test("rejects non-JSON content instead of writing it verbatim", async () => {
    const stateDir = await makeTempStateDir();
    await expect(appendObservationLine(stateDir, "not json")).rejects.toThrow();
  });
});
