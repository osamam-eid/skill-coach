import { describe, expect, test, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEPLOYMENTS_FILE_NAME,
  DeploymentAuditError,
  latestDeploymentRecord,
  readDeploymentRecords,
  recordDeployment,
  type DeploymentAuditEntry,
} from "../src/deployment-audit";

const tempRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-deployment-audit-test-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

const VALID_HASH_A = "a".repeat(64);
const VALID_HASH_B = "b".repeat(64);

function makeEntry(overrides: Partial<DeploymentAuditEntry> = {}): DeploymentAuditEntry {
  return {
    combinedHash: VALID_HASH_A,
    approvedBy: "reviewer",
    note: "hash-pin rotated for reviewed extensions/skill-coach package update",
    ...overrides,
  };
}

let counter = 0;
function deps() {
  return {
    now: () => new Date("2026-08-08T12:00:00.000Z"),
    newId: () => `deploy-${++counter}`,
  };
}

describe("recordDeployment", () => {
  test("creates a 0700 directory and a 0600 file", () => {
    const stateDir = join(temporaryRoot(), "coach");
    recordDeployment(stateDir, makeEntry(), deps());

    const dirInfo = statSync(stateDir);
    expect(dirInfo.isDirectory()).toBe(true);
    expect(dirInfo.mode & 0o777).toBe(0o700);

    const fileInfo = statSync(join(stateDir, DEPLOYMENTS_FILE_NAME));
    expect(fileInfo.mode & 0o777).toBe(0o600);
  });

  test("append-only: file content before an append is a strict prefix of the content after", () => {
    const stateDir = join(temporaryRoot(), "coach");
    recordDeployment(stateDir, makeEntry({ note: "first deployment" }), deps());
    const before = readFileSync(join(stateDir, DEPLOYMENTS_FILE_NAME), "utf8");

    recordDeployment(stateDir, makeEntry({ note: "second deployment" }), deps());
    const after = readFileSync(join(stateDir, DEPLOYMENTS_FILE_NAME), "utf8");

    expect(after.startsWith(before)).toBe(true);
    expect(after.length).toBeGreaterThan(before.length);
  });

  test("assigns deploymentId/recordedAt from injected deps and returns the stored record", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = recordDeployment(stateDir, makeEntry(), deps());

    expect(record.deploymentId.length).toBeGreaterThan(0);
    expect(record.recordedAt).toBe("2026-08-08T12:00:00.000Z");
    expect(record.combinedHash).toBe(VALID_HASH_A);
    expect(record.approvedBy).toBe("reviewer");
  });

  test("persists an optional skillBundleHash when provided, omits it when absent", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const withBundle = recordDeployment(stateDir, makeEntry({ skillBundleHash: VALID_HASH_B }), deps());
    expect(withBundle.skillBundleHash).toBe(VALID_HASH_B);

    const withoutBundle = recordDeployment(stateDir, makeEntry(), deps());
    expect(withoutBundle.skillBundleHash).toBeUndefined();
  });

  test("rejects a malformed combinedHash (fail loud, before touching disk)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    expect(() => recordDeployment(stateDir, makeEntry({ combinedHash: "not-a-hash" }), deps())).toThrow(
      DeploymentAuditError,
    );
    expect(() => recordDeployment(stateDir, makeEntry({ combinedHash: "a".repeat(63) }), deps())).toThrow(
      DeploymentAuditError,
    );
    expect(() => recordDeployment(stateDir, makeEntry({ combinedHash: "A".repeat(64) }), deps())).toThrow(
      DeploymentAuditError,
    );
    expect(readDeploymentRecords(stateDir)).toEqual({ records: [], malformedLineCount: 0 });
  });

  test("rejects a malformed skillBundleHash", () => {
    const stateDir = join(temporaryRoot(), "coach");
    expect(() =>
      recordDeployment(stateDir, makeEntry({ skillBundleHash: "short" }), deps()),
    ).toThrow(DeploymentAuditError);
  });

  test("rejects a blank approvedBy", () => {
    const stateDir = join(temporaryRoot(), "coach");
    expect(() => recordDeployment(stateDir, makeEntry({ approvedBy: "" }), deps())).toThrow(DeploymentAuditError);
    expect(() => recordDeployment(stateDir, makeEntry({ approvedBy: "   " }), deps())).toThrow(DeploymentAuditError);
  });

  test("rejects a blank note and a note over 500 characters", () => {
    const stateDir = join(temporaryRoot(), "coach");
    expect(() => recordDeployment(stateDir, makeEntry({ note: "" }), deps())).toThrow(DeploymentAuditError);
    expect(() => recordDeployment(stateDir, makeEntry({ note: "x".repeat(501) }), deps())).toThrow(
      DeploymentAuditError,
    );
    // exactly 500 is allowed
    expect(() => recordDeployment(stateDir, makeEntry({ note: "x".repeat(500) }), deps())).not.toThrow();
  });
});

describe("readDeploymentRecords", () => {
  test("returns an empty result when the file does not exist", () => {
    const stateDir = join(temporaryRoot(), "coach");
    expect(readDeploymentRecords(stateDir)).toEqual({ records: [], malformedLineCount: 0 });
  });

  test("round-trips a written record exactly", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = recordDeployment(stateDir, makeEntry({ skillBundleHash: VALID_HASH_B }), deps());

    const { records, malformedLineCount } = readDeploymentRecords(stateDir);
    expect(malformedLineCount).toBe(0);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(record);
  });

  test("preserves append order across multiple records", () => {
    const stateDir = join(temporaryRoot(), "coach");
    recordDeployment(stateDir, makeEntry({ note: "first" }), deps());
    recordDeployment(stateDir, makeEntry({ note: "second" }), deps());
    recordDeployment(stateDir, makeEntry({ note: "third" }), deps());

    const { records } = readDeploymentRecords(stateDir);
    expect(records.map((r) => r.note)).toEqual(["first", "second", "third"]);
  });

  test("tolerates malformed lines, counting them without throwing", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    const valid = { ...makeEntry(), deploymentId: "deploy-valid", recordedAt: "2026-08-08T12:00:00.000Z" };
    const lines = [
      JSON.stringify(valid),
      "{not valid json",
      JSON.stringify({ deploymentId: "deploy-missing-fields" }),
      JSON.stringify({ ...valid, deploymentId: "deploy-bad-hash", combinedHash: "not-a-hash" }),
      JSON.stringify({ ...valid, deploymentId: "deploy-blank-note", note: "   " }),
      "",
    ];
    writeFileSync(join(stateDir, DEPLOYMENTS_FILE_NAME), `${lines.join("\n")}\n`);

    const { records, malformedLineCount } = readDeploymentRecords(stateDir);
    expect(malformedLineCount).toBe(4);
    expect(records).toHaveLength(1);
    expect(records[0]!.deploymentId).toBe("deploy-valid");
  });
});

describe("latestDeploymentRecord (finding 1: trust-bearing latest lookup)", () => {
  test("returns null when no deployment has ever been recorded", () => {
    const stateDir = join(temporaryRoot(), "coach");
    expect(latestDeploymentRecord(stateDir)).toBeNull();
  });

  test("returns the most recently appended record", () => {
    const stateDir = join(temporaryRoot(), "coach");
    recordDeployment(stateDir, makeEntry({ note: "first" }), deps());
    const latest = recordDeployment(stateDir, makeEntry({ note: "second" }), deps());

    expect(latestDeploymentRecord(stateDir)).toEqual(latest);
  });

  test("throws (never silently returns a possibly-stale record) when any line is malformed — reproduction: a single malformed JSON line", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, DEPLOYMENTS_FILE_NAME), "{not valid json\n");

    // Reproduction confirms the underlying tolerant reader still reports
    // this as {threw: false, records: [], malformedLineCount: 1} —
    // latestDeploymentRecord must not inherit that silence.
    expect(readDeploymentRecords(stateDir)).toEqual({ records: [], malformedLineCount: 1 });
    expect(() => latestDeploymentRecord(stateDir)).toThrow(DeploymentAuditError);
    try {
      latestDeploymentRecord(stateDir);
    } catch (err) {
      expect(err).toBeInstanceOf(DeploymentAuditError);
      expect((err as DeploymentAuditError).code).toBe("malformed_records_present");
    }
  });
});

describe("recordDeployment: self-validation and uniqueness (finding 3)", () => {
  test("refuses to record when deps.newId() returns a blank id, without writing anything", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const badDeps = { now: () => new Date("2026-08-08T12:00:00.000Z"), newId: () => "   " };

    expect(() => recordDeployment(stateDir, makeEntry(), badDeps)).toThrow(DeploymentAuditError);
    try {
      recordDeployment(stateDir, makeEntry(), badDeps);
    } catch (err) {
      expect((err as DeploymentAuditError).code).toBe("self_validation_failed");
    }
    expect(readDeploymentRecords(stateDir)).toEqual({ records: [], malformedLineCount: 0 });
  });

  test("refuses to append a deploymentId that already exists in history", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const fixedIdDeps = { now: () => new Date("2026-08-08T12:00:00.000Z"), newId: () => "deploy-fixed" };
    recordDeployment(stateDir, makeEntry({ note: "first" }), fixedIdDeps);

    expect(() => recordDeployment(stateDir, makeEntry({ note: "second" }), fixedIdDeps)).toThrow(DeploymentAuditError);
    try {
      recordDeployment(stateDir, makeEntry({ note: "second" }), fixedIdDeps);
    } catch (err) {
      expect((err as DeploymentAuditError).code).toBe("duplicate_deployment_id");
    }
    // Only the first, valid record was ever written.
    const { records } = readDeploymentRecords(stateDir);
    expect(records).toHaveLength(1);
    expect(records[0]!.note).toBe("first");
  });

  test("refuses to append a new record when existing history has a malformed line (cannot safely check uniqueness)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, DEPLOYMENTS_FILE_NAME), "{not valid json\n");

    expect(() => recordDeployment(stateDir, makeEntry(), deps())).toThrow(DeploymentAuditError);
  });

  test("negative control: a normal, valid recordDeployment call still succeeds and round-trips", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = recordDeployment(stateDir, makeEntry({ note: "normal deployment" }), deps());
    expect(record.note).toBe("normal deployment");
    expect(readDeploymentRecords(stateDir).records).toEqual([record]);
  });
});
