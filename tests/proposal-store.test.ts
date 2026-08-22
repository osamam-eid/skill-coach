import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROPOSALS_FILE_NAME,
  ProposalStoreError,
  RETENTION_MAX_RECORDS,
  appendProposalRecord,
  readProposalRecords,
  supersedeProposal,
} from "../src/proposal-store";
import type { CoachProposal, StoredProposalRecord, UsefulnessReport } from "../src/stage2-types";

const tempRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-proposal-store-test-"));
  tempRoots.push(root);
  return realpathSync(root);
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function makeProposal(overrides: Partial<CoachProposal> = {}): CoachProposal {
  return {
    state: "SKILL_PROPOSAL",
    usefulness: "USEFUL",
    subject: "Consolidate duplicate retry guidance",
    evidenceRefs: ["run/abc123", "src/handlers.ts:40-60"],
    rationale: "Two independent verified failures traced to the same stale retry procedure.",
    affectedArtifacts: ["skill://retry-guidance"],
    risks: ["May shadow a more specific existing skill trigger"],
    humanGate: { required: true, gate: "Plannotator review + /coach approve" },
    ...overrides,
  };
}

function makeUsefulness(overrides: Partial<UsefulnessReport> = {}): UsefulnessReport {
  return {
    problemSolved: "Agents kept reinventing retry logic that already failed twice.",
    expectedBenefit: "Faster, correct retries without re-deriving the procedure.",
    expectedUses: "Every task that calls a flaky external API.",
    workReduction: "No more re-deriving backoff/jitter from scratch per session.",
    codeRecommended: false,
    codeJustification: "Judgment-only guidance; no mechanical sequence to codify.",
    ...overrides,
  };
}

function makeRecord(overrides: Partial<StoredProposalRecord> = {}): StoredProposalRecord {
  return {
    proposalId: "prop-1",
    recordedAt: "2026-08-08T00:00:00.000Z",
    status: "draft",
    proposal: makeProposal(),
    usefulness: makeUsefulness(),
    risk: null,
    provenance: { groupId: "group-1", observationIds: ["obs-1", "obs-2"], policyVersion: 1, engineVersion: "0.1.0" },
    ...overrides,
  };
}

describe("appendProposalRecord", () => {
  test("creates a 0700 directory and a 0600 file", () => {
    const stateDir = join(temporaryRoot(), "coach");
    appendProposalRecord(stateDir, makeRecord());

    const dirInfo = statSync(stateDir);
    expect(dirInfo.isDirectory()).toBe(true);
    expect(dirInfo.mode & 0o777).toBe(0o700);

    const fileInfo = statSync(join(stateDir, PROPOSALS_FILE_NAME));
    expect(fileInfo.mode & 0o777).toBe(0o600);
  });

  test("append-only: file content before an append is a strict prefix of the content after", () => {
    const stateDir = join(temporaryRoot(), "coach");
    appendProposalRecord(stateDir, makeRecord({ proposalId: "prop-1" }));
    const before = readFileSync(join(stateDir, PROPOSALS_FILE_NAME), "utf8");

    appendProposalRecord(stateDir, makeRecord({ proposalId: "prop-2" }));
    const after = readFileSync(join(stateDir, PROPOSALS_FILE_NAME), "utf8");

    expect(after.startsWith(before)).toBe(true);
    expect(after.length).toBeGreaterThan(before.length);
  });

  test("refuses to write past RETENTION_MAX_RECORDS (fail closed)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    // Pre-seed the file with RETENTION_MAX_RECORDS lines directly (cheap) instead of
    // calling appendProposalRecord that many times.
    const line = `${JSON.stringify(makeRecord())}\n`;
    writeFileSync(join(stateDir, PROPOSALS_FILE_NAME), line.repeat(RETENTION_MAX_RECORDS));

    expect(() => appendProposalRecord(stateDir, makeRecord({ proposalId: "prop-over-limit" }))).toThrow(ProposalStoreError);
    try {
      appendProposalRecord(stateDir, makeRecord({ proposalId: "prop-over-limit" }));
    } catch (err) {
      expect(err).toBeInstanceOf(ProposalStoreError);
      expect((err as ProposalStoreError).code).toBe("retention_limit_reached");
    }
  });
});

describe("readProposalRecords", () => {
  test("returns an empty result when the file does not exist", () => {
    const stateDir = join(temporaryRoot(), "coach");
    expect(readProposalRecords(stateDir)).toEqual({ records: [], malformedLineCount: 0 });
  });

  test("round-trips a written record exactly", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = makeRecord({ proposalId: "prop-roundtrip" });
    appendProposalRecord(stateDir, record);

    const { records, malformedLineCount } = readProposalRecords(stateDir);
    expect(malformedLineCount).toBe(0);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(record);
  });

  test("round-trips a record with usefulness: null and no supersededBy", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = makeRecord({ proposalId: "prop-null-usefulness", usefulness: null });
    appendProposalRecord(stateDir, record);

    const { records } = readProposalRecords(stateDir);
    expect(records[0]!.usefulness).toBeNull();
    expect(records[0]!.supersededBy).toBeUndefined();
  });

  test("tolerates malformed lines, counting them without throwing", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    const valid = makeRecord({ proposalId: "prop-valid" });
    const invalidProposal = makeRecord({ proposalId: "prop-bad-proposal", proposal: { ...makeProposal(), state: "NOT_A_STATE" as never } });
    const lines = [
      JSON.stringify(valid),
      "{not valid json",
      JSON.stringify({ proposalId: "prop-missing-fields" }),
      JSON.stringify(invalidProposal),
      "",
    ];
    writeFileSync(join(stateDir, PROPOSALS_FILE_NAME), `${lines.join("\n")}\n`);

    const { records, malformedLineCount } = readProposalRecords(stateDir);
    expect(malformedLineCount).toBe(3);
    expect(records).toHaveLength(1);
    expect(records[0]!.proposalId).toBe("prop-valid");
  });

  test("rejects a superseded-status line with a blank/absent supersededBy (finding 4: missing successor link)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    const missingLink = makeRecord({ proposalId: "prop-superseded-no-link", status: "superseded" });
    const blankLink = makeRecord({ proposalId: "prop-superseded-blank-link", status: "superseded", supersededBy: "   " });
    writeFileSync(
      join(stateDir, PROPOSALS_FILE_NAME),
      `${JSON.stringify(missingLink)}\n${JSON.stringify(blankLink)}\n`,
    );

    const { records, malformedLineCount } = readProposalRecords(stateDir);
    expect(malformedLineCount).toBe(2);
    expect(records).toHaveLength(0);
  });

  test("rejects a draft-status line that carries a supersededBy (finding 4: contradictory status/link combination)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    const contradictory = makeRecord({ proposalId: "prop-draft-with-link", status: "draft", supersededBy: "prop-2" });
    writeFileSync(join(stateDir, PROPOSALS_FILE_NAME), `${JSON.stringify(contradictory)}\n`);

    const { records, malformedLineCount } = readProposalRecords(stateDir);
    expect(malformedLineCount).toBe(1);
    expect(records).toHaveLength(0);
  });

  test("negative control: a well-formed superseded record with a non-blank supersededBy still round-trips", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = makeRecord({ proposalId: "prop-superseded-ok", status: "superseded", supersededBy: "prop-2" });
    appendProposalRecord(stateDir, record);

    const { records, malformedLineCount } = readProposalRecords(stateDir);
    expect(malformedLineCount).toBe(0);
    expect(records).toHaveLength(1);
    expect(records[0]!.supersededBy).toBe("prop-2");
  });
});

describe("supersedeProposal", () => {
  test("appends a superseded record copying proposal/usefulness/provenance, leaving the original line intact", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const original = makeRecord({ proposalId: "prop-1" });
    appendProposalRecord(stateDir, original);
    const beforeLineCount = readFileSync(join(stateDir, PROPOSALS_FILE_NAME), "utf8").trim().split("\n").length;

    const fixedNow = new Date("2026-08-08T12:00:00.000Z");
    supersedeProposal(stateDir, "prop-1", "prop-2", { now: () => fixedNow });

    const { records } = readProposalRecords(stateDir);
    expect(records).toHaveLength(beforeLineCount + 1);

    // Original line is untouched.
    expect(records[0]).toEqual(original);

    const supersededRecord = records[1]!;
    expect(supersededRecord.proposalId).toBe("prop-1");
    expect(supersededRecord.status).toBe("superseded");
    expect(supersededRecord.supersededBy).toBe("prop-2");
    expect(supersededRecord.recordedAt).toBe(fixedNow.toISOString());
    expect(supersededRecord.proposal).toEqual(original.proposal);
    expect(supersededRecord.usefulness).toEqual(original.usefulness);
    expect(supersededRecord.provenance).toEqual(original.provenance);
  });

  test("supersedes the most recently appended record when a proposalId has multiple lines", () => {
    const stateDir = join(temporaryRoot(), "coach");
    appendProposalRecord(stateDir, makeRecord({ proposalId: "prop-1", provenance: { groupId: "group-old", observationIds: ["obs-1"], policyVersion: 1, engineVersion: "0.1.0" } }));
    appendProposalRecord(stateDir, makeRecord({ proposalId: "prop-1", provenance: { groupId: "group-new", observationIds: ["obs-1", "obs-2"], policyVersion: 1, engineVersion: "0.1.0" } }));

    supersedeProposal(stateDir, "prop-1", "prop-2", { now: () => new Date("2026-08-08T12:00:00.000Z") });

    const { records } = readProposalRecords(stateDir);
    const supersededRecord = records[records.length - 1]!;
    expect(supersededRecord.provenance.groupId).toBe("group-new");
  });

  test("throws ProposalStoreError with code unknown_proposal_id for an unrecorded id", () => {
    const stateDir = join(temporaryRoot(), "coach");
    appendProposalRecord(stateDir, makeRecord({ proposalId: "prop-1" }));

    expect(() => supersedeProposal(stateDir, "prop-never-recorded", "prop-2", { now: () => new Date() })).toThrow(
      ProposalStoreError,
    );
    try {
      supersedeProposal(stateDir, "prop-never-recorded", "prop-2", { now: () => new Date() });
    } catch (err) {
      expect(err).toBeInstanceOf(ProposalStoreError);
      expect((err as ProposalStoreError).code).toBe("unknown_proposal_id");
    }
  });

  test("fails closed (never supersedes stale data) when the newest line for this proposalId is malformed", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    const older = makeRecord({
      proposalId: "prop-target",
      recordedAt: "2026-08-08T00:00:00.000Z",
      provenance: { groupId: "group-old", observationIds: ["obs-1"], policyVersion: 1, engineVersion: "0.1.0" },
    });
    // Same proposalId, appended later, but structurally invalid (e.g. a
    // crash mid-append) — dropped by readProposalRecords, counted in
    // malformedLineCount. Regression for: supersedeProposal used to
    // silently fall back to `older` here instead of refusing.
    const newerCorrupt = {
      ...makeRecord({
        proposalId: "prop-target",
        recordedAt: "2026-08-08T01:00:00.000Z",
        provenance: { groupId: "group-new", observationIds: ["obs-1", "obs-2"], policyVersion: 1, engineVersion: "0.1.0" },
      }),
      proposal: "not-an-object",
    };
    writeFileSync(
      join(stateDir, PROPOSALS_FILE_NAME),
      `${JSON.stringify(older)}\n${JSON.stringify(newerCorrupt)}\n`,
    );

    expect(() => supersedeProposal(stateDir, "prop-target", "prop-2", { now: () => new Date() })).toThrow(
      ProposalStoreError,
    );
    try {
      supersedeProposal(stateDir, "prop-target", "prop-2", { now: () => new Date() });
    } catch (err) {
      expect(err).toBeInstanceOf(ProposalStoreError);
      expect((err as ProposalStoreError).code).toBe("malformed_records_present");
    }

    // The would-be-stale supersede must never have been appended.
    const { records } = readProposalRecords(stateDir);
    expect(records.filter((r) => r.status === "superseded")).toHaveLength(0);
  });
});
