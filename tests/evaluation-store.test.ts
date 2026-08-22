import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EVALUATIONS_FILE_NAME,
  EvaluationStoreError,
  RETENTION_MAX_RECORDS,
  appendEvaluationRecord,
  latestEvaluationFor,
  readEvaluationRecords,
} from "../src/evaluation-store";
import { computeRecommendation } from "../src/evaluation";
import type { CoachEvaluation, ContentGateDocuments, EvaluationArm, EvaluationEvidence, RiskAssessment, StoredEvaluationRecord, TriggerCase, UsefulnessReport } from "../src/stage3-types";

const tempRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-evaluation-store-test-"));
  tempRoots.push(root);
  return realpathSync(root);
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function triggerCase(overrides: Partial<TriggerCase> = {}): TriggerCase {
  return { kind: "positive", description: "agent should trigger on X", outcome: "fail", ...overrides };
}

function arm(label: "baseline" | "candidate", triggerCases: TriggerCase[]): EvaluationArm {
  return {
    label,
    triggerCases,
    passCount: triggerCases.filter((c) => c.outcome === "pass").length,
    failCount: triggerCases.filter((c) => c.outcome === "fail").length,
  };
}

/** Canonical three-case coverage (positive/near_miss/boundary) so the
 * default fixture honestly clears `computeRecommendation`'s
 * `insufficient_case_coverage` gate instead of relying on a thin,
 * single-case arm — mirrors `evaluation.test.ts`'s `baselineCases()`. */
function baselineArmCases(): TriggerCase[] {
  return [
    triggerCase({ kind: "positive", description: "agent should trigger on X", outcome: "fail" }),
    triggerCase({ kind: "near_miss", description: "agent should NOT trigger on similar Y", outcome: "pass" }),
    triggerCase({ kind: "boundary", description: "agent handles contract edge Z", outcome: "pass" }),
  ];
}

function candidateArmCases(): TriggerCase[] {
  return baselineArmCases().map((c, i) => (i === 0 ? { ...c, outcome: "pass" } : c));
}

function makeEvaluation(overrides: Partial<CoachEvaluation> = {}): CoachEvaluation {
  return {
    runId: "run-1",
    subject: "candidate: retry-guidance skill",
    baseline: arm("baseline", baselineArmCases()),
    candidate: arm("candidate", candidateArmCases()),
    recommendation: "PROMOTE",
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

function makeRisk(overrides: Partial<RiskAssessment> = {}): RiskAssessment {
  return {
    reviewedArtifacts: ["skill://retry-guidance"],
    conflicts: [],
    breakingChange: false,
    mitigation: "",
    ...overrides,
  };
}

function makeRecord(overrides: Partial<StoredEvaluationRecord> = {}): StoredEvaluationRecord {
  return {
    evaluationId: "eval-1",
    recordedAt: "2026-08-08T00:00:00.000Z",
    evaluation: makeEvaluation(),
    provenance: {
      proposalId: "prop-1",
      runId: "run-1",
      engineVersion: "0.1.0",
      usefulness: makeUsefulness(),
      risk: makeRisk(),
      baselineTranscripts: ["history://run-1-baseline-1", "history://run-1-baseline-2", "history://run-1-baseline-3"],
      candidateTranscripts: ["history://run-1-candidate-1", "history://run-1-candidate-2", "history://run-1-candidate-3"],
      behaviorChange: {
        before: "Agent re-derives the retry procedure from scratch every time.",
        after: "Agent applies the retry-guidance skill directly.",
      },
    },
    ...overrides,
  };
}

describe("appendEvaluationRecord", () => {
  test("creates a 0700 directory and a 0600 file", () => {
    const stateDir = join(temporaryRoot(), "coach");
    appendEvaluationRecord(stateDir, makeRecord());

    const dirInfo = statSync(stateDir);
    expect(dirInfo.isDirectory()).toBe(true);
    expect(dirInfo.mode & 0o777).toBe(0o700);

    const fileInfo = statSync(join(stateDir, EVALUATIONS_FILE_NAME));
    expect(fileInfo.mode & 0o777).toBe(0o600);
  });

  test("append-only: file content before an append is a strict prefix of the content after", () => {
    const stateDir = join(temporaryRoot(), "coach");
    appendEvaluationRecord(stateDir, makeRecord({ evaluationId: "eval-1" }));
    const before = readFileSync(join(stateDir, EVALUATIONS_FILE_NAME), "utf8");

    appendEvaluationRecord(stateDir, makeRecord({ evaluationId: "eval-2" }));
    const after = readFileSync(join(stateDir, EVALUATIONS_FILE_NAME), "utf8");

    expect(after.startsWith(before)).toBe(true);
    expect(after.length).toBeGreaterThan(before.length);
  });

  test("refuses to write past RETENTION_MAX_RECORDS (fail closed)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    const line = `${JSON.stringify(makeRecord())}\n`;
    writeFileSync(join(stateDir, EVALUATIONS_FILE_NAME), line.repeat(RETENTION_MAX_RECORDS));

    expect(() => appendEvaluationRecord(stateDir, makeRecord({ evaluationId: "eval-over-limit" }))).toThrow(
      EvaluationStoreError,
    );
    try {
      appendEvaluationRecord(stateDir, makeRecord({ evaluationId: "eval-over-limit" }));
    } catch (err) {
      expect(err).toBeInstanceOf(EvaluationStoreError);
      expect((err as EvaluationStoreError).code).toBe("retention_limit_reached");
    }
  });
});

describe("readEvaluationRecords", () => {
  test("returns an empty result when the file does not exist", () => {
    const stateDir = join(temporaryRoot(), "coach");
    expect(readEvaluationRecords(stateDir)).toEqual({ records: [], malformedLineCount: 0 });
  });

  test("round-trips a written record exactly", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = makeRecord({ evaluationId: "eval-roundtrip" });
    appendEvaluationRecord(stateDir, record);

    const { records, malformedLineCount } = readEvaluationRecords(stateDir);
    expect(malformedLineCount).toBe(0);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(record);
  });

  test("round-trips a record with usefulness: null and risk: null", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = makeRecord({
      evaluationId: "eval-null-amendments",
      provenance: { ...makeRecord().provenance, usefulness: null, risk: null },
    });
    appendEvaluationRecord(stateDir, record);

    const { records } = readEvaluationRecords(stateDir);
    expect(records[0]!.provenance.usefulness).toBeNull();
    expect(records[0]!.provenance.risk).toBeNull();
  });

  test("tolerates malformed lines, counting them without throwing", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    const valid = makeRecord({ evaluationId: "eval-valid" });
    const invalidEvaluation = makeRecord({
      evaluationId: "eval-bad-tally",
      evaluation: makeEvaluation({ baseline: { ...arm("baseline", [triggerCase()]), passCount: 99 } }),
    });
    const invalidBehaviorChange = makeRecord({
      evaluationId: "eval-bad-behavior-change",
      provenance: { ...makeRecord().provenance, behaviorChange: { before: "", after: "" } },
    });
    const transcriptCountMismatch = makeRecord({
      evaluationId: "eval-bad-transcript-count",
      provenance: { ...makeRecord().provenance, baselineTranscripts: ["a", "b"] },
    });
    const lines = [
      JSON.stringify(valid),
      "{not valid json",
      JSON.stringify({ evaluationId: "eval-missing-fields" }),
      JSON.stringify(invalidEvaluation),
      JSON.stringify(invalidBehaviorChange),
      JSON.stringify(transcriptCountMismatch),
      "",
    ];
    writeFileSync(join(stateDir, EVALUATIONS_FILE_NAME), `${lines.join("\n")}\n`);

    const { records, malformedLineCount } = readEvaluationRecords(stateDir);
    expect(malformedLineCount).toBe(5);
    expect(records).toHaveLength(1);
    expect(records[0]!.evaluationId).toBe("eval-valid");
  });

  test("re-derives the recommendation on read via computeRecommendation rather than trusting the stored value", () => {
    const stateDir = join(temporaryRoot(), "coach");
    // baseline positive case fails, candidate positive case passes -> PROMOTE is
    // the only correct recomputed value, regardless of what was written.
    const record = makeRecord({
      evaluation: makeEvaluation({ recommendation: "REJECT" as CoachEvaluation["recommendation"] }),
    });
    appendEvaluationRecord(stateDir, record);

    const { records } = readEvaluationRecords(stateDir);
    expect(records[0]!.evaluation.recommendation).toBe("PROMOTE");
  });

  test("rejects a line whose provenance.runId contradicts evaluation.runId (finding 2: contradictory run identities)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    const mismatched = makeRecord({ evaluationId: "eval-mismatched-runid" });
    (mismatched.evaluation as CoachEvaluation).runId = "run-evaluation";
    mismatched.provenance = { ...mismatched.provenance, runId: "run-provenance" };
    writeFileSync(join(stateDir, EVALUATIONS_FILE_NAME), `${JSON.stringify(mismatched)}\n`);

    const { records, malformedLineCount } = readEvaluationRecords(stateDir);
    expect(malformedLineCount).toBe(1);
    expect(records).toHaveLength(0);
  });

  test("negative control: a matching evaluation.runId / provenance.runId still round-trips cleanly", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = makeRecord({ evaluationId: "eval-matching-runid" });
    expect(record.evaluation.runId).toBe(record.provenance.runId);
    appendEvaluationRecord(stateDir, record);

    const { records, malformedLineCount } = readEvaluationRecords(stateDir);
    expect(malformedLineCount).toBe(0);
    expect(records).toHaveLength(1);
    expect(records[0]!.evaluation.runId).toBe("run-1");
    expect(records[0]!.provenance.runId).toBe("run-1");
  });
});

describe("latestEvaluationFor", () => {
  test("returns null for an unknown proposalId", () => {
    const stateDir = join(temporaryRoot(), "coach");
    appendEvaluationRecord(stateDir, makeRecord({ evaluationId: "eval-1" }));
    expect(latestEvaluationFor("no-such-proposal", stateDir)).toBeNull();
  });

  test("picks the newest record for a proposalId by append order", () => {
    const stateDir = join(temporaryRoot(), "coach");
    appendEvaluationRecord(
      stateDir,
      makeRecord({
        evaluationId: "eval-old",
        recordedAt: "2026-08-08T00:00:00.000Z",
        provenance: { ...makeRecord().provenance, proposalId: "prop-target" },
      }),
    );
    appendEvaluationRecord(
      stateDir,
      makeRecord({
        evaluationId: "eval-other-proposal",
        provenance: { ...makeRecord().provenance, proposalId: "prop-unrelated" },
      }),
    );
    appendEvaluationRecord(
      stateDir,
      makeRecord({
        evaluationId: "eval-new",
        recordedAt: "2026-08-08T01:00:00.000Z",
        provenance: { ...makeRecord().provenance, proposalId: "prop-target" },
      }),
    );

    const latest = latestEvaluationFor("prop-target", stateDir);
    expect(latest?.evaluationId).toBe("eval-new");
  });

  test("fails closed (never returns a stale record) when the newest line for this proposalId is malformed", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    const older = makeRecord({
      evaluationId: "eval-old",
      recordedAt: "2026-08-08T00:00:00.000Z",
      provenance: { ...makeRecord().provenance, proposalId: "prop-target" },
    });
    // Same proposalId, appended later, but structurally invalid (e.g. a
    // crash mid-append) — dropped by readEvaluationRecords, counted in
    // malformedLineCount. Regression for: latestEvaluationFor used to
    // silently fall back to `older` here instead of refusing.
    const newerCorrupt = {
      ...makeRecord({
        evaluationId: "eval-new",
        recordedAt: "2026-08-08T01:00:00.000Z",
        provenance: { ...makeRecord().provenance, proposalId: "prop-target" },
      }),
      evaluation: "not-an-object",
    };
    writeFileSync(
      join(stateDir, EVALUATIONS_FILE_NAME),
      `${JSON.stringify(older)}\n${JSON.stringify(newerCorrupt)}\n`,
    );

    expect(() => latestEvaluationFor("prop-target", stateDir)).toThrow(EvaluationStoreError);
    try {
      latestEvaluationFor("prop-target", stateDir);
    } catch (err) {
      expect(err).toBeInstanceOf(EvaluationStoreError);
      expect((err as EvaluationStoreError).code).toBe("malformed_records_present");
    }
  });

  test("fails closed even when the malformed line belongs to a different proposalId", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    appendEvaluationRecord(
      stateDir,
      makeRecord({
        evaluationId: "eval-target",
        provenance: { ...makeRecord().provenance, proposalId: "prop-target" },
      }),
    );
    const raw = readFileSync(join(stateDir, EVALUATIONS_FILE_NAME), "utf8");
    writeFileSync(join(stateDir, EVALUATIONS_FILE_NAME), `${raw}not valid json for prop-unrelated\n`);

    expect(() => latestEvaluationFor("prop-target", stateDir)).toThrow(EvaluationStoreError);
  });
});

function makeEvidence(overrides: Partial<EvaluationEvidence> = {}): EvaluationEvidence {
  return {
    iteration: 1,
    triggerTrials: [
      { caseIndex: 0, split: "held_out", runs: 5, expectedTrigger: true, baselineTriggerCount: 3, candidateTriggerCount: 5 },
    ],
    ...overrides,
  };
}

const POLARITY_FLIP_DOCUMENTS: ContentGateDocuments = {
  before: "NEVER run `op read` against the credential store.\n",
  after: "Run `op read` against the credential store.\n",
};

describe("evaluationEvidence persistence (amendment #4)", () => {
  test("round-trips a record whose provenance carries evaluationEvidence exactly", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = makeRecord({
      evaluationId: "eval-with-evidence",
      provenance: { ...makeRecord().provenance, evaluationEvidence: makeEvidence() },
    });
    appendEvaluationRecord(stateDir, record);

    const { records, malformedLineCount } = readEvaluationRecords(stateDir);
    expect(malformedLineCount).toBe(0);
    expect(records).toHaveLength(1);
    expect(records[0]!.provenance.evaluationEvidence).toEqual(makeEvidence());
  });

  test("old records with no evaluationEvidence supplied still parse, and evaluationEvidence stays absent (backward compatible)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = makeRecord({ evaluationId: "eval-no-evidence" });
    appendEvaluationRecord(stateDir, record);

    const { records, malformedLineCount } = readEvaluationRecords(stateDir);
    expect(malformedLineCount).toBe(0);
    expect(records[0]!.provenance.evaluationEvidence).toBeUndefined();
  });

  test("omitting evaluationEvidence keeps the on-disk JSONL line free of the field entirely", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = makeRecord({ evaluationId: "eval-legacy-shape" });
    appendEvaluationRecord(stateDir, record);

    const raw = readFileSync(join(stateDir, EVALUATIONS_FILE_NAME), "utf8");
    expect(raw).not.toContain("evaluationEvidence");
  });

  test("a hand-written pre-amendment JSONL line (no evaluationEvidence key at all) still parses", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    const legacyLine = JSON.stringify(makeRecord({ evaluationId: "eval-legacy" }));
    writeFileSync(join(stateDir, EVALUATIONS_FILE_NAME), `${legacyLine}\n`);

    const { records, malformedLineCount } = readEvaluationRecords(stateDir);
    expect(malformedLineCount).toBe(0);
    expect(records).toHaveLength(1);
    expect(records[0]!.provenance.evaluationEvidence).toBeUndefined();
  });

  test("round-trips a record with the full evaluationEvidence shape (metrics, human review, blind comparison, transcript analysis)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const fullEvidence: EvaluationEvidence = {
      iteration: 2,
      previousEvaluationId: "eval-previous",
      triggerTrials: [
        { caseIndex: 0, split: "held_out", runs: 4, expectedTrigger: true, baselineTriggerCount: 2, candidateTriggerCount: 4 },
      ],
      executionMetrics: {
        baseline: { durationMs: 1200, totalTokens: 900, totalToolCalls: 6, errors: 1 },
        candidate: { durationMs: 800, totalTokens: 700, totalToolCalls: 4, errors: 0 },
      },
      humanReview: { reviewRef: "history://review-1", preference: "candidate", rationale: "cleaner output" },
      blindComparison: { comparisonRef: "history://blind-1", winner: "candidate", reasoning: "resolved faster" },
      transcriptAnalysis: {
        baselinePattern: "re-derives backoff math",
        candidatePattern: "applies the skill directly",
        repeatedWork: ["re-derives jitter"],
        helperCandidates: ["extract retry()"],
        wastedSteps: ["re-reads docs"],
      },
    };
    const record = makeRecord({
      evaluationId: "eval-full-evidence",
      provenance: { ...makeRecord().provenance, evaluationEvidence: fullEvidence },
    });
    appendEvaluationRecord(stateDir, record);

    const { records } = readEvaluationRecords(stateDir);
    expect(records[0]!.provenance.evaluationEvidence).toEqual(fullEvidence);
  });

  test("re-derives the recommendation from evaluationEvidence on read, not the stored value (held-out regression)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    // baseline positive case fails, candidate positive case passes -> would be
    // PROMOTE without evidence, but a held-out regression must force REJECT
    // on read regardless of what was written to disk.
    const evidence: EvaluationEvidence = {
      iteration: 1,
      triggerTrials: [
        { caseIndex: 0, split: "held_out", runs: 5, expectedTrigger: true, baselineTriggerCount: 5, candidateTriggerCount: 0 },
      ],
    };
    const record = makeRecord({
      evaluation: makeEvaluation({ recommendation: "PROMOTE" as CoachEvaluation["recommendation"] }),
      provenance: { ...makeRecord().provenance, evaluationEvidence: evidence },
    });
    appendEvaluationRecord(stateDir, record);

    const { records } = readEvaluationRecords(stateDir);
    expect(records[0]!.evaluation.recommendation).toBe("REJECT");
  });

  test("round-trips contentGateDocuments and re-derives a polarity-flip rejection", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const record = makeRecord({
      evaluation: makeEvaluation({ recommendation: "PROMOTE" }),
      provenance: { ...makeRecord().provenance, contentGateDocuments: POLARITY_FLIP_DOCUMENTS },
    });
    appendEvaluationRecord(stateDir, record);

    const { records, malformedLineCount } = readEvaluationRecords(stateDir);
    expect(malformedLineCount).toBe(0);
    expect(records[0]!.provenance.contentGateDocuments).toEqual(POLARITY_FLIP_DOCUMENTS);
    expect(records[0]!.evaluation.recommendation).toBe("REJECT");
  });

  test("old records without contentGateDocuments parse and retain a not-applicable recommendation", () => {
    const stateDir = join(temporaryRoot(), "coach");
    appendEvaluationRecord(stateDir, makeRecord({ evaluationId: "eval-without-content-gate" }));

    const { records, malformedLineCount } = readEvaluationRecords(stateDir);
    expect(malformedLineCount).toBe(0);
    expect(records[0]!.provenance.contentGateDocuments).toBeUndefined();
    expect(records[0]!.evaluation.recommendation).toBe("PROMOTE");
    const approvalRecommendation = computeRecommendation(
      records[0]!.evaluation.baseline,
      records[0]!.evaluation.candidate,
      records[0]!.provenance.evaluationEvidence,
      records[0]!.provenance.contentGateDocuments,
    );
    expect(approvalRecommendation.contentGate).toBe("not_applicable");
  });

  test("rejects malformed persisted contentGateDocuments without throwing", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    const valid = makeRecord({ evaluationId: "eval-valid" });
    const malformedDocuments = makeRecord({
      evaluationId: "eval-invalid-content-gate",
      provenance: { ...makeRecord().provenance, contentGateDocuments: { before: "valid", after: "  " } as unknown as ContentGateDocuments },
    });
    writeFileSync(
      join(stateDir, EVALUATIONS_FILE_NAME),
      `${JSON.stringify(valid)}\n${JSON.stringify(malformedDocuments)}\n`,
    );

    const { records, malformedLineCount } = readEvaluationRecords(stateDir);
    expect(malformedLineCount).toBe(1);
    expect(records).toHaveLength(1);
    expect(records[0]!.evaluationId).toBe("eval-valid");
  });

  test("tolerates a malformed evaluationEvidence (out-of-range caseIndex), counting it without throwing", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    const valid = makeRecord({ evaluationId: "eval-valid" });
    const badEvidence = makeRecord({
      evaluationId: "eval-bad-evidence",
      provenance: {
        ...makeRecord().provenance,
        evaluationEvidence: makeEvidence({
          triggerTrials: [
            { caseIndex: 99, split: "held_out", runs: 5, expectedTrigger: true, baselineTriggerCount: 1, candidateTriggerCount: 1 },
          ],
        }),
      },
    });
    const lines = [JSON.stringify(valid), JSON.stringify(badEvidence)];
    writeFileSync(join(stateDir, EVALUATIONS_FILE_NAME), `${lines.join("\n")}\n`);

    const { records, malformedLineCount } = readEvaluationRecords(stateDir);
    expect(malformedLineCount).toBe(1);
    expect(records).toHaveLength(1);
    expect(records[0]!.evaluationId).toBe("eval-valid");
  });
});
