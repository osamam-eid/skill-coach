import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as fsNamespace from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVersionStore, VersionStoreError } from "../src/version-store.ts";
import type { MutationDescriptor } from "../src/types.ts";

const tempRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-version-store-test-"));
  tempRoots.push(root);
  return realpathSync(root);
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function descriptor(targetPaths: string[], overrides: Partial<MutationDescriptor> = {}): MutationDescriptor {
  return {
    toolName: "write",
    operation: "write",
    targetPaths,
    contentHash: "deadbeef",
    scanPayload: { path: targetPaths[0], content: "irrelevant" },
    ...overrides,
  };
}

describe("snapshot: absent targets", () => {
  test("records an absent baseline for a target that does not exist", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const target = join(root, "workspace", "does-not-exist.txt");
    const store = createVersionStore({ stateDir });

    const record = store.snapshot("req-absent-1", descriptor([target]));

    expect(record.targets).toHaveLength(1);
    expect(record.targets[0]).toEqual({ targetPath: target, status: "absent" });
    expect(record.toolName).toBe("write");
    expect(record.operation).toBe("write");
    expect(record.contentHash).toBe("deadbeef");
    expect(typeof record.timestamp).toBe("string");
  });
});

describe("snapshot: existing targets", () => {
  test("captures existing regular-file content and its hash", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const target = join(workspace, "skill.md");
    writeFileSync(target, "# existing skill content\n");

    const store = createVersionStore({ stateDir });
    const record = store.snapshot("req-existing-1", descriptor([target]));

    expect(record.targets).toHaveLength(1);
    const entry = record.targets[0]!;
    expect(entry.status).toBe("present");
    if (entry.status !== "present") throw new Error("unreachable");
    expect(entry.baselineFile).toBe("target-0.baseline");
    expect(entry.contentHash).toHaveLength(64);

    const baselinePath = join(stateDir, "runs", "req-existing-1", entry.baselineFile);
    expect(readFileSync(baselinePath, "utf8")).toBe("# existing skill content\n");
  });

  test("handles multiple targets, mixing present and absent state", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const present = join(workspace, "present.txt");
    const absent = join(workspace, "absent.txt");
    writeFileSync(present, "hello");

    const store = createVersionStore({ stateDir });
    const record = store.snapshot("req-mixed-1", descriptor([present, absent]));

    expect(record.targets).toEqual([
      { targetPath: present, status: "present", baselineFile: "target-0.baseline", contentHash: expect.any(String) },
      { targetPath: absent, status: "absent" },
    ]);
  });

  test("uses the injected clock for the timestamp", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const target = join(root, "workspace", "absent.txt");
    const fixed = new Date("2026-01-01T00:00:00.000Z");
    const store = createVersionStore({ stateDir, clock: () => fixed });

    const record = store.snapshot("req-clock-1", descriptor([target]));
    expect(record.timestamp).toBe(fixed.toISOString());
  });
});

describe("snapshot: permissions", () => {
  test("writes the run directory at 0700 and files at 0600", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const target = join(workspace, "skill.md");
    writeFileSync(target, "content");

    const store = createVersionStore({ stateDir });
    store.snapshot("req-perm-1", descriptor([target]));

    const runDir = join(stateDir, "runs", "req-perm-1");
    expect(statSync(runDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(runDir, "metadata.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(runDir, "target-0.baseline")).mode & 0o777).toBe(0o600);
  });
});

describe("snapshot: idempotency and immutability", () => {
  test("a repeat call with the same requestId and identical descriptor returns the existing record unchanged", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const target = join(root, "workspace", "skill.md");
    const store = createVersionStore({ stateDir });

    const first = store.snapshot("req-once", descriptor([target]));
    const second = store.snapshot("req-once", descriptor([target]));
    expect(second).toEqual(first);
  });

  test("does not re-read or modify a previously written baseline file on an idempotent retry", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const target = join(workspace, "skill.md");
    writeFileSync(target, "version-one");

    const store = createVersionStore({ stateDir });
    const first = store.snapshot("req-immutable", descriptor([target]));
    const firstEntry = first.targets[0]!;
    if (firstEntry.status !== "present") throw new Error("expected a present baseline entry");
    const baselineFile = firstEntry.baselineFile;
    const baselinePath = join(stateDir, "runs", "req-immutable", baselineFile);

    writeFileSync(target, "version-two");
    const second = store.snapshot("req-immutable", descriptor([target]));
    expect(second).toEqual(first);
    expect(readFileSync(baselinePath, "utf8")).toBe("version-one");
  });

  test("refuses a repeat call for the same requestId with a different descriptor", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const target = join(root, "workspace", "skill.md");
    const store = createVersionStore({ stateDir });

    store.snapshot("req-mismatch", descriptor([target]));
    expect(() => store.snapshot("req-mismatch", descriptor([target], { contentHash: "different-hash" }))).toThrow(
      VersionStoreError,
    );
  });

  test("fails closed when the run directory exists but has no completed metadata", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const target = join(root, "workspace", "skill.md");
    mkdirSync(join(stateDir, "runs", "req-partial"), { recursive: true });

    const store = createVersionStore({ stateDir });
    expect(() => store.snapshot("req-partial", descriptor([target]))).toThrow(VersionStoreError);
  });
});

describe("snapshot: run artifacts", () => {
  test("persists decision.json and an honest evidence.json alongside the immutable manifest", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const target = join(root, "workspace", "skill.md");
    const store = createVersionStore({ stateDir, clock: () => new Date("2026-01-01T00:00:00.000Z") });

    store.snapshot("req-artifacts", descriptor([target]), {
      createdAt: "2025-12-31T23:00:00.000Z",
      approvedAt: "2025-12-31T23:05:00.000Z",
      expiresAt: "2025-12-31T23:15:00.000Z",
    });

    const runDir = join(stateDir, "runs", "req-artifacts");
    const decision = JSON.parse(readFileSync(join(runDir, "decision.json"), "utf8"));
    expect(decision).toMatchObject({
      requestId: "req-artifacts",
      decision: "approved",
      createdAt: "2025-12-31T23:00:00.000Z",
      approvedAt: "2025-12-31T23:05:00.000Z",
      expiresAt: "2025-12-31T23:15:00.000Z",
    });

    const evidence = JSON.parse(readFileSync(join(runDir, "evidence.json"), "utf8"));
    expect(evidence.requestId).toBe("req-artifacts");
    expect(evidence.stage).toBe(1);
    expect(evidence.channel).toBe("interactive_human_approval");
    expect(evidence.statement).toContain("/coach approve");
    expect(evidence.statement).not.toContain("verified");

    expect(statSync(join(runDir, "decision.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(runDir, "evidence.json")).mode & 0o777).toBe(0o600);
  });

  test("recordOutcome writes verification.json after a snapshotted run, and is idempotent", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const target = join(root, "workspace", "skill.md");
    const store = createVersionStore({ stateDir });
    store.snapshot("req-outcome", descriptor([target]));

    store.recordOutcome("req-outcome", "failure", "2026-01-01T00:10:00.000Z");
    const verificationPath = join(stateDir, "runs", "req-outcome", "verification.json");
    const verification = JSON.parse(readFileSync(verificationPath, "utf8"));
    expect(verification).toMatchObject({ requestId: "req-outcome", outcome: "failure", finalizedAt: "2026-01-01T00:10:00.000Z" });
    expect(statSync(verificationPath).mode & 0o777).toBe(0o600);

    // Idempotent: a second call never rewrites the terminal outcome.
    store.recordOutcome("req-outcome", "success", "2026-01-01T00:20:00.000Z");
    const unchanged = JSON.parse(readFileSync(verificationPath, "utf8"));
    expect(unchanged.outcome).toBe("failure");
  });

  test("recordOutcome is a no-op for a requestId with no run directory (e.g. Hindsight pseudo-targets)", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const store = createVersionStore({ stateDir });

    expect(() => store.recordOutcome("req-never-snapshotted", "success", "2026-01-01T00:00:00.000Z")).not.toThrow();
    expect(() => statSync(join(stateDir, "runs", "req-never-snapshotted"))).toThrow();
  });
});

describe("snapshot: secret refusal", () => {
  test("refuses a baseline whose content is secret-bearing per the default scanner", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const target = join(workspace, "creds.env");
    writeFileSync(target, "AWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP\n");

    const store = createVersionStore({ stateDir });
    expect(() => store.snapshot("req-secret-1", descriptor([target]))).toThrow(VersionStoreError);

    // No partial state left behind on refusal.
    expect(() => statSync(join(stateDir, "runs", "req-secret-1"))).toThrow();
  });

  test("respects an injected scanSecrets implementation", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const target = join(workspace, "note.txt");
    writeFileSync(target, "TOTALLY-FINE-BY-DEFAULT-SCANNER");

    const store = createVersionStore({
      stateDir,
      scanSecrets: () => ({ status: "findings", findings: [{ rule: "custom-rule", path: "$", severity: "CRITICAL" }], errors: [] }),
    });

    expect(() => store.snapshot("req-secret-2", descriptor([target]))).toThrow(VersionStoreError);
  });

  test("a degraded scan (partial-scan errors, no CRITICAL finding) refuses the baseline", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const target = join(workspace, "note.txt");
    writeFileSync(target, "unscannable content");

    const store = createVersionStore({
      stateDir,
      scanSecrets: () => ({ status: "degraded", findings: [], errors: [{ kind: "internal" }] }),
    });

    expect(() => store.snapshot("req-secret-3", descriptor([target]))).toThrow(VersionStoreError);
  });

  test("a REVIEW-only finding does not block the baseline capture", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const target = join(workspace, "note.txt");
    writeFileSync(target, "looks-like-a-bearer-token-maybe");

    const store = createVersionStore({
      stateDir,
      scanSecrets: () => ({ status: "findings", findings: [{ rule: "bearer-token", path: "$", severity: "REVIEW" }], errors: [] }),
    });

    expect(() => store.snapshot("req-secret-4", descriptor([target]))).not.toThrow();
  });

  test("never persists descriptor.scanPayload into snapshot metadata", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const target = join(workspace, "skill.md");
    writeFileSync(target, "plain content");

    const store = createVersionStore({ stateDir });
    store.snapshot(
      "req-no-payload",
      descriptor([target], { scanPayload: { password: "super-secret-value-should-never-be-written" } }),
    );

    const metadataPath = join(stateDir, "runs", "req-no-payload", "metadata.json");
    const raw = readFileSync(metadataPath, "utf8");
    expect(raw).not.toContain("super-secret-value-should-never-be-written");
    expect(raw).not.toContain("scanPayload");
  });
});

describe("snapshot: symlink refusal", () => {
  test("refuses a target that is itself a symlink", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const real = join(workspace, "real.txt");
    writeFileSync(real, "real content");
    const link = join(workspace, "link.txt");
    symlinkSync(real, link);

    const store = createVersionStore({ stateDir });
    expect(() => store.snapshot("req-symlink-1", descriptor([link]))).toThrow(VersionStoreError);
    expect(() => statSync(join(stateDir, "runs", "req-symlink-1"))).toThrow();
  });
});

describe("snapshot: directory and oversize refusal", () => {
  test("refuses a target that is a directory", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const dirTarget = join(root, "workspace", "a-directory");
    mkdirSync(dirTarget, { recursive: true });

    const store = createVersionStore({ stateDir });
    expect(() => store.snapshot("req-dir-1", descriptor([dirTarget]))).toThrow(VersionStoreError);
  });

  test("refuses an oversize target", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const target = join(workspace, "huge.txt");
    writeFileSync(target, "a".repeat(1_048_577));

    const store = createVersionStore({ stateDir });
    expect(() => store.snapshot("req-oversize-1", descriptor([target]))).toThrow(VersionStoreError);
  });

  test("refuses non-UTF8 content", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const target = join(workspace, "binary.bin");
    writeFileSync(target, Buffer.from([0xff, 0xfe, 0xfd, 0x00, 0xc0, 0xc1]));

    const store = createVersionStore({ stateDir });
    expect(() => store.snapshot("req-binary-1", descriptor([target]))).toThrow(VersionStoreError);
  });
});

describe("loadRollback", () => {
  test("returns undefined when no snapshot exists for the requestId", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const store = createVersionStore({ stateDir });

    expect(store.loadRollback("no-such-request")).toBeUndefined();
  });

  test("reads back present and absent targets without touching live paths", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const present = join(workspace, "present.txt");
    const absent = join(workspace, "absent.txt");
    writeFileSync(present, "original content");

    const store = createVersionStore({ stateDir });
    store.snapshot("req-rollback-1", descriptor([present, absent]));

    // Mutate the live target after snapshotting, as a real mutation would.
    writeFileSync(present, "mutated content");

    const rollback = store.loadRollback("req-rollback-1");
    expect(rollback).toBeDefined();
    expect(rollback!.requestId).toBe("req-rollback-1");
    expect(rollback!.targets).toEqual([
      { targetPath: present, status: "present", priorContent: "original content", expectedHash: expect.any(String) },
      { targetPath: absent, status: "absent" },
    ]);

    // loadRollback must never touch the live file.
    expect(readFileSync(present, "utf8")).toBe("mutated content");
  });

  test("throws when the persisted baseline no longer matches its recorded hash", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const target = join(workspace, "skill.md");
    writeFileSync(target, "original");

    const store = createVersionStore({ stateDir });
    const record = store.snapshot("req-tamper-1", descriptor([target]));
    const recordEntry = record.targets[0]!;
    if (recordEntry.status !== "present") throw new Error("expected a present baseline entry");
    const baselineFile = recordEntry.baselineFile;
    const baselinePath = join(stateDir, "runs", "req-tamper-1", baselineFile);

    // Tamper with the persisted baseline directly (bypassing the store).
    writeFileSync(baselinePath, "tampered", { mode: 0o600 });

    expect(() => store.loadRollback("req-tamper-1")).toThrow(VersionStoreError);
  });

  test("rejects a baseline filename that escapes the immutable run directory", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const target = join(root, "skill.md");
    writeFileSync(target, "original");
    const store = createVersionStore({ stateDir });
    store.snapshot("req-traversal", descriptor([target]));

    const metadataPath = join(stateDir, "runs", "req-traversal", "metadata.json");
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
    metadata.targets[0].baselineFile = "../../outside";
    writeFileSync(metadataPath, JSON.stringify(metadata), { mode: 0o600 });

    expect(() => store.loadRollback("req-traversal")).toThrow("malformed snapshot metadata");
  });
});

describe("input validation", () => {
  test("rejects an unsafe requestId", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const store = createVersionStore({ stateDir });
    const target = join(root, "workspace", "skill.md");

    expect(() => store.snapshot("../escape", descriptor([target]))).toThrow(VersionStoreError);
    expect(() => store.snapshot("", descriptor([target]))).toThrow(VersionStoreError);
    expect(() => store.loadRollback("../escape")).toThrow(VersionStoreError);
  });

  test("rejects a descriptor with no target paths", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const store = createVersionStore({ stateDir });

    expect(() => store.snapshot("req-empty-targets", descriptor([]))).toThrow(VersionStoreError);
  });

  test("accepts the unknown operation from shell classification (approved unknown mutations snapshot normally)", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    mkdirSync(join(root, "workspace"), { recursive: true });
    const target = join(root, "workspace", "script.sh");
    writeFileSync(target, "echo ok");
    const store = createVersionStore({ stateDir });

    const record = store.snapshot("req-unknown-1", descriptor([target], { operation: "unknown" }));

    expect(record.requestId).toBe("req-unknown-1");
    expect(record.targets).toHaveLength(1);
  });
});

describe("snapshot retention", () => {
  test("fails closed instead of deleting rollback history at the configured limit", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const target = join(root, "workspace", "skill.md");
    const store = createVersionStore({ stateDir, maxRuns: 1 });

    store.snapshot("req-retained", descriptor([target]));
    expect(() => store.snapshot("req-over-limit", descriptor([target]))).toThrow("retention limit reached");
    expect(store.loadRollback("req-retained")).toBeDefined();
  });

  test("rejects an invalid retention limit", () => {
    const root = temporaryRoot();
    expect(() => createVersionStore({ stateDir: join(root, "coach"), maxRuns: 0 })).toThrow(VersionStoreError);
  });
});

describe("snapshot: durability", () => {
  test("fsyncs every written artifact and its containing directory before reporting success", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const target = join(workspace, "skill.md");
    writeFileSync(target, "content");
    const store = createVersionStore({ stateDir });

    const spy = spyOn(fsNamespace, "fsyncSync");
    try {
      store.snapshot("req-durable", descriptor([target]));
      // One artifact write (baseline) + decision.json + evidence.json +
      // metadata.json = 4 files, each fsynced on its own fd, plus the
      // containing run directory fsynced once per write so the new
      // directory entry itself is durable, not just the file content —
      // directory fsync is required on POSIX for a new dirent to survive
      // a crash, file fsync alone is not sufficient.
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(8);
    } finally {
      spy.mockRestore();
    }
  });
});
