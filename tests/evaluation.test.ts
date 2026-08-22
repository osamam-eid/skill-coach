import { describe, expect, test } from "bun:test";
import { computeRecommendation, summarizeHeldOutTrials, validateEvaluation } from "../src/evaluation";
import type {
  BlindComparison,
  EvaluationArm,
  EvaluationEvidence,
  EvaluationInput,
  ExecutionMetrics,
  HumanReview,
  TranscriptAnalysis,
  TriggerCase,
  TriggerTrialSummary,
} from "../src/stage3-types";

function triggerCase(overrides: Partial<TriggerCase> = {}): TriggerCase {
  return { kind: "positive", description: "agent forgets to X", outcome: "fail", ...overrides };
}

function arm(label: "baseline" | "candidate", triggerCases: TriggerCase[]): EvaluationArm {
  return {
    label,
    triggerCases,
    passCount: triggerCases.filter((c) => c.outcome === "pass").length,
    failCount: triggerCases.filter((c) => c.outcome === "fail").length,
  };
}

/** The three canonical paired cases used across most tests: a positive case
 * baseline fails, a near-miss case baseline correctly avoids, and a
 * boundary case baseline correctly handles. Candidate defaults mirror a
 * clean PROMOTE (fixes the positive, regresses nothing). */
function baselineCases(): TriggerCase[] {
  return [
    triggerCase({ kind: "positive", description: "agent should trigger on X", outcome: "fail" }),
    triggerCase({ kind: "near_miss", description: "agent should NOT trigger on similar Y", outcome: "pass" }),
    triggerCase({ kind: "boundary", description: "agent handles contract edge Z", outcome: "pass" }),
  ];
}

function candidateCases(overrides: Partial<Record<number, TriggerCase["outcome"]>> = {}): TriggerCase[] {
  const base = baselineCases();
  return base.map((c, i) => ({ ...c, outcome: overrides[i] ?? (i === 0 ? "pass" : c.outcome) }));
}

function validInput(overrides: Partial<EvaluationInput> = {}): EvaluationInput {
  return {
    proposalId: "prop-1",
    runId: "run-1",
    subject: "candidate: retry-guidance skill",
    baseline: arm("baseline", baselineCases()),
    candidate: arm("candidate", candidateCases()),
    baselineTranscripts: ["history://run-1-baseline-1", "history://run-1-baseline-2", "history://run-1-baseline-3"],
    candidateTranscripts: ["history://run-1-candidate-1", "history://run-1-candidate-2", "history://run-1-candidate-3"],
    behaviorChange: {
      before: "Agent re-derives the retry procedure from scratch every time.",
      after: "Agent applies the retry-guidance skill directly.",
    },
    ...overrides,
  };
}

describe("validateEvaluation — schema bounds", () => {
  test("accepts a well-formed evaluation", () => {
    const result = validateEvaluation(validInput());
    expect(result.ok).toBe(true);
  });

  test("accepts contentGateDocuments, preserves their source text, and recomputes a polarity flip as a rejection", () => {
    const contentGateDocuments = {
      before: "## Rules\n\nNEVER run `op read` against the credential store.\n",
      after: "## Rules\n\nRun `op read` against the credential store.\n",
    };
    const result = validateEvaluation(validInput({ contentGateDocuments }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.contentGateDocuments).toEqual(contentGateDocuments);
      expect(result.value.recommendation).toBe("REJECT");
    }
  });

  test("rejects malformed or blank contentGateDocuments", () => {
    const malformed = validateEvaluation(validInput({ contentGateDocuments: "not-an-object" }));
    const blank = validateEvaluation(validInput({ contentGateDocuments: { before: "  ", after: "" } }));
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.errors.some((error) => error.field === "contentGateDocuments")).toBe(true);
    expect(blank.ok).toBe(false);
    if (!blank.ok) {
      expect(blank.errors.map((error) => error.field)).toEqual(
        expect.arrayContaining(["contentGateDocuments.before", "contentGateDocuments.after"]),
      );
    }
  });

  test("trims proposalId, runId, subject, transcripts, and behaviorChange", () => {
    const result = validateEvaluation(
      validInput({
        proposalId: "  prop-1  ",
        runId: "  run-1  ",
        subject: "  subject  ",
        baselineTranscripts: ["  history://a  ", "history://b", "history://c"],
        behaviorChange: { before: "  before text  ", after: "after text  " },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.runId).toBe("run-1");
      expect(result.value.subject).toBe("subject");
      expect(result.proposalId).toBe("prop-1");
      expect(result.baselineTranscripts[0]).toBe("history://a");
      expect(result.behaviorChange.before).toBe("before text");
    }
  });

  test("rejects a missing runId", () => {
    const result = validateEvaluation(validInput({ runId: undefined }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "runId")).toBe(true);
  });

  test("rejects a blank runId", () => {
    const result = validateEvaluation(validInput({ runId: "   " }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "runId")).toBe(true);
  });

  test("rejects a runId over 200 chars", () => {
    const result = validateEvaluation(validInput({ runId: "x".repeat(201) }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "runId")).toBe(true);
  });

  test("accepts a runId at exactly 200 chars", () => {
    const result = validateEvaluation(validInput({ runId: "x".repeat(200) }));
    expect(result.ok).toBe(true);
  });

  test("rejects a missing subject", () => {
    const result = validateEvaluation(validInput({ subject: undefined }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "subject")).toBe(true);
  });

  test("rejects a subject over 200 chars", () => {
    const result = validateEvaluation(validInput({ subject: "x".repeat(201) }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "subject")).toBe(true);
  });

  test("rejects a missing proposalId", () => {
    const result = validateEvaluation(validInput({ proposalId: undefined }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "proposalId")).toBe(true);
  });

  test("rejects a blank proposalId", () => {
    const result = validateEvaluation(validInput({ proposalId: "" }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "proposalId")).toBe(true);
  });

  test("rejects a proposalId over 200 chars", () => {
    const result = validateEvaluation(validInput({ proposalId: "p".repeat(201) }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "proposalId")).toBe(true);
  });

  test("rejects a non-object baseline", () => {
    const result = validateEvaluation(validInput({ baseline: "not an object" }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "baseline")).toBe(true);
  });

  test("rejects a missing candidate", () => {
    const result = validateEvaluation(validInput({ candidate: undefined }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "candidate")).toBe(true);
  });

  test("rejects an arm whose label does not match its field (baseline carrying label candidate)", () => {
    const result = validateEvaluation(validInput({ baseline: { ...arm("baseline", baselineCases()), label: "candidate" } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "baseline.label")).toBe(true);
  });

  test("rejects an unknown trigger case kind", () => {
    const bad = arm("baseline", [triggerCase({ kind: "bogus" as never })]);
    const result = validateEvaluation(validInput({ baseline: bad }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "baseline.triggerCases[0].kind")).toBe(true);
  });

  test("rejects an unknown trigger case outcome", () => {
    const bad = arm("baseline", [triggerCase({ outcome: "maybe" as never })]);
    const result = validateEvaluation(validInput({ baseline: bad }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "baseline.triggerCases[0].outcome")).toBe(true);
  });

  test("rejects a blank trigger case description", () => {
    const bad = arm("baseline", [triggerCase({ description: "" })]);
    const result = validateEvaluation(validInput({ baseline: bad }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "baseline.triggerCases[0].description")).toBe(true);
  });

  test("rejects a trigger case description over 200 chars", () => {
    const bad = arm("baseline", [triggerCase({ description: "x".repeat(201) })]);
    const result = validateEvaluation(validInput({ baseline: bad }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "baseline.triggerCases[0].description")).toBe(true);
  });

  test("rejects an empty triggerCases array", () => {
    const bad = { ...arm("baseline", []), passCount: 0, failCount: 0 };
    const result = validateEvaluation(validInput({ baseline: bad }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "baseline.triggerCases")).toBe(true);
  });

  test("rejects more than 64 trigger cases", () => {
    const many = Array.from({ length: 65 }, (_, i) =>
      triggerCase({ kind: "positive", description: `case ${i}`, outcome: "fail" }),
    );
    const bad = arm("baseline", many);
    const result = validateEvaluation(validInput({ baseline: bad }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "baseline.triggerCases")).toBe(true);
  });

  test("accepts exactly 64 trigger cases when paired identically on both arms", () => {
    const cases = Array.from({ length: 64 }, (_, i) =>
      triggerCase({ kind: "positive", description: `case ${i}`, outcome: "fail" }),
    );
    const baselineArm = arm("baseline", cases);
    const candidateArm = arm("candidate", cases.map((c) => ({ ...c })));
    const refs = Array.from({ length: 64 }, (_, i) => `history://ref-${i}`);
    const result = validateEvaluation(
      validInput({ baseline: baselineArm, candidate: candidateArm, baselineTranscripts: refs, candidateTranscripts: refs }),
    );
    expect(result.ok).toBe(true);
  });

  test("rejects a non-integer passCount", () => {
    const bad = { ...arm("baseline", baselineCases()), passCount: 1.5 };
    const result = validateEvaluation(validInput({ baseline: bad }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "baseline.passCount")).toBe(true);
  });

  test("rejects a negative failCount", () => {
    const bad = { ...arm("baseline", baselineCases()), failCount: -1 };
    const result = validateEvaluation(validInput({ baseline: bad }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "baseline.failCount")).toBe(true);
  });
});

describe("validateEvaluation — stricter invariants beyond the schema", () => {
  test("rejects when passCount does not match the actual tally", () => {
    const bad = { ...arm("baseline", baselineCases()), passCount: 99 };
    const result = validateEvaluation(validInput({ baseline: bad }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "baseline.passCount")).toBe(true);
  });

  test("rejects when failCount does not match the actual tally", () => {
    const bad = { ...arm("candidate", candidateCases()), failCount: 99 };
    const result = validateEvaluation(validInput({ candidate: bad }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "candidate.failCount")).toBe(true);
  });

  test("rejects arm pairing with a description mismatch", () => {
    const candidateArm = arm("candidate", [
      triggerCase({ kind: "positive", description: "DIFFERENT description entirely", outcome: "pass" }),
      ...candidateCases().slice(1),
    ]);
    const result = validateEvaluation(validInput({ candidate: candidateArm }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "candidate.triggerCases[0]")).toBe(true);
  });

  test("rejects arm pairing with a kind mismatch (same description, different kind)", () => {
    const [first, ...rest] = baselineCases();
    const candidateArm = arm("candidate", [{ ...first!, kind: "boundary", outcome: "pass" }, ...rest]);
    const result = validateEvaluation(validInput({ candidate: candidateArm }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "candidate.triggerCases[0]")).toBe(true);
  });

  test("rejects arm pairing with cases reordered (same set, different order)", () => {
    const cases = baselineCases();
    const reordered = [cases[1]!, cases[0]!, cases[2]!];
    const candidateArm = arm("candidate", reordered);
    const result = validateEvaluation(validInput({ candidate: candidateArm }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.field.startsWith("candidate.triggerCases["))).toBe(true);
    }
  });

  test("rejects arm pairing with a different case count", () => {
    const candidateArm = arm("candidate", candidateCases().slice(0, 2));
    const result = validateEvaluation(validInput({ candidate: candidateArm, candidateTranscripts: ["a", "b"] }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "candidate.triggerCases")).toBe(true);
  });

  test("rejects a baselineTranscripts count that doesn't match baseline's trigger-case count", () => {
    const result = validateEvaluation(validInput({ baselineTranscripts: ["only-one"] }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "baselineTranscripts")).toBe(true);
  });

  test("rejects a candidateTranscripts count that doesn't match candidate's trigger-case count", () => {
    const result = validateEvaluation(
      validInput({ candidateTranscripts: ["a", "b", "c", "one-too-many"] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "candidateTranscripts")).toBe(true);
  });

  test("rejects a blank transcript reference", () => {
    const result = validateEvaluation(validInput({ baselineTranscripts: ["history://a", "  ", "history://c"] }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "baselineTranscripts[1]")).toBe(true);
  });

  test("rejects a missing candidateTranscripts array entirely", () => {
    const result = validateEvaluation(validInput({ candidateTranscripts: undefined }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "candidateTranscripts")).toBe(true);
  });

  test("rejects a missing behaviorChange", () => {
    const result = validateEvaluation(validInput({ behaviorChange: undefined }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "behaviorChange")).toBe(true);
  });

  test("rejects a blank behaviorChange.before", () => {
    const result = validateEvaluation(validInput({ behaviorChange: { before: "   ", after: "does the thing now" } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "behaviorChange.before")).toBe(true);
  });

  test("rejects a blank behaviorChange.after", () => {
    const result = validateEvaluation(validInput({ behaviorChange: { before: "did nothing", after: "" } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "behaviorChange.after")).toBe(true);
  });

  test("rejects a behaviorChange.before over 2000 chars", () => {
    const result = validateEvaluation(
      validInput({ behaviorChange: { before: "x".repeat(2001), after: "does the thing now" } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "behaviorChange.before")).toBe(true);
  });

  test("collects every field error at once rather than stopping at the first", () => {
    const result = validateEvaluation({});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const fields = result.errors.map((e) => e.field).sort();
      expect(fields).toEqual(
        [
          "proposalId",
          "runId",
          "subject",
          "baseline",
          "candidate",
          "baselineTranscripts",
          "candidateTranscripts",
          "behaviorChange",
        ].sort(),
      );
    }
  });

  test("recommendation supplied in raw input is ignored and always recomputed", () => {
    // Force a REJECT via a near-miss regression while also supplying an
    // unsolicited top-level `recommendation: "PROMOTE"` — `EvaluationInput`
    // doesn't even declare the field, so this only matters if the engine
    // were (wrongly) reading it off the raw object.
    const candidateArm = arm("candidate", candidateCases({ 1: "fail" }));
    const raw = { ...validInput({ candidate: candidateArm }), recommendation: "PROMOTE" } as EvaluationInput;
    const result = validateEvaluation(raw);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.recommendation).toBe("REJECT");
  });
});

describe("computeRecommendation", () => {
  test("REJECT: near-miss regression (baseline pass, candidate fail)", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases({ 1: "fail" }));
    const result = computeRecommendation(baselineArm, candidateArm);
    expect(result.recommendation).toBe("REJECT");
    expect(result.rule).toBe("near_miss_regression");
    expect(result.reason).toContain("similar Y");
  });

  test("REJECT: near-miss regression takes precedence even when a positive case also improved", () => {
    // index 0 (positive) improves fail->pass AND index 1 (near_miss) regresses pass->fail.
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases({ 0: "pass", 1: "fail" }));
    const result = computeRecommendation(baselineArm, candidateArm);
    expect(result.recommendation).toBe("REJECT");
    expect(result.rule).toBe("near_miss_regression");
  });

  test("REJECT: boundary regression (baseline pass, candidate fail)", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases({ 2: "fail" }));
    const result = computeRecommendation(baselineArm, candidateArm);
    expect(result.recommendation).toBe("REJECT");
    expect(result.rule).toBe("boundary_regression");
    expect(result.reason).toContain("contract edge Z");
  });

  test("PROMOTE: positive case improves, nothing regresses", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases());
    const result = computeRecommendation(baselineArm, candidateArm);
    expect(result.recommendation).toBe("PROMOTE");
    expect(result.rule).toBe("positive_improvement");
    expect(result.reason).toContain("agent should trigger on X");
  });

  test("NEEDS_REVISION: candidate changes nothing (inert)", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", baselineCases().map((c) => ({ ...c })));
    const result = computeRecommendation(baselineArm, candidateArm);
    expect(result.recommendation).toBe("NEEDS_REVISION");
    expect(result.rule).toBe("inert_candidate");
  });

  test("near-miss passing in both baseline and candidate is NOT a regression", () => {
    const baselineArm = arm("baseline", baselineCases());
    // Only the positive case changes; near_miss stays pass/pass.
    const candidateArm = arm("candidate", candidateCases({ 1: "pass" }));
    const result = computeRecommendation(baselineArm, candidateArm);
    expect(result.recommendation).toBe("PROMOTE");
  });

  test("near-miss already failing in baseline and still failing in candidate is NOT a regression", () => {
    const baselineArm = arm(
      "baseline",
      baselineCases().map((c, i) => (i === 1 ? { ...c, outcome: "fail" } : c)),
    );
    const candidateArm = arm("candidate", candidateCases({ 1: "fail" }));
    const result = computeRecommendation(baselineArm, candidateArm);
    // The positive case (index 0) still improves fail->pass, and the near_miss
    // case never regressed from a passing baseline state, so it should promote.
    expect(result.recommendation).toBe("PROMOTE");
    expect(result.rule).toBe("positive_improvement");
  });
});

// ---------------------------------------------------------------------------
// computeRecommendation — insufficient_case_coverage (positive-negative-
// boundary-evaluation gate, references/promotion-policy.json)
// ---------------------------------------------------------------------------

describe("computeRecommendation — insufficient_case_coverage", () => {
  test("NEEDS_REVISION: the exact disclosed gap — positive-only cases (zero near_miss, zero boundary) improving no longer reach PROMOTE", () => {
    const baselineArm = arm("baseline", [triggerCase({ kind: "positive", description: "agent should trigger on X", outcome: "fail" })]);
    const candidateArm = arm("candidate", [triggerCase({ kind: "positive", description: "agent should trigger on X", outcome: "pass" })]);
    const result = computeRecommendation(baselineArm, candidateArm);
    expect(result.recommendation).toBe("NEEDS_REVISION");
    expect(result.rule).toBe("insufficient_case_coverage");
    expect(result.reason).toContain("no near_miss case");
    expect(result.reason).toContain("no boundary case");
  });

  test("NEEDS_REVISION: near_miss present but boundary absent names only the missing kind", () => {
    const baselineArm = arm("baseline", [
      triggerCase({ kind: "positive", description: "agent should trigger on X", outcome: "fail" }),
      triggerCase({ kind: "near_miss", description: "agent should NOT trigger on similar Y", outcome: "pass" }),
    ]);
    const candidateArm = arm("candidate", [
      triggerCase({ kind: "positive", description: "agent should trigger on X", outcome: "pass" }),
      triggerCase({ kind: "near_miss", description: "agent should NOT trigger on similar Y", outcome: "pass" }),
    ]);
    const result = computeRecommendation(baselineArm, candidateArm);
    expect(result.recommendation).toBe("NEEDS_REVISION");
    expect(result.rule).toBe("insufficient_case_coverage");
    expect(result.reason).toContain("no boundary case");
    expect(result.reason).not.toContain("no near_miss case");
  });

  test("NEEDS_REVISION: boundary present but near_miss absent names only the missing kind", () => {
    const baselineArm = arm("baseline", [
      triggerCase({ kind: "positive", description: "agent should trigger on X", outcome: "fail" }),
      triggerCase({ kind: "boundary", description: "agent handles contract edge Z", outcome: "pass" }),
    ]);
    const candidateArm = arm("candidate", [
      triggerCase({ kind: "positive", description: "agent should trigger on X", outcome: "pass" }),
      triggerCase({ kind: "boundary", description: "agent handles contract edge Z", outcome: "pass" }),
    ]);
    const result = computeRecommendation(baselineArm, candidateArm);
    expect(result.recommendation).toBe("NEEDS_REVISION");
    expect(result.rule).toBe("insufficient_case_coverage");
    expect(result.reason).toContain("no near_miss case");
    expect(result.reason).not.toContain("no boundary case");
  });

  test("positive control: full near_miss+boundary+positive coverage, no regressions, still reaches PROMOTE exactly as before — proves the coverage check is purely additive", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases());
    const result = computeRecommendation(baselineArm, candidateArm);
    expect(result.recommendation).toBe("PROMOTE");
    expect(result.rule).toBe("positive_improvement");
  });

  test("branches 1-5 are unaffected by thin coverage: a near_miss regression with no boundary case at all still REJECTs with near_miss_regression, not insufficient_case_coverage", () => {
    const baselineArm = arm("baseline", [
      triggerCase({ kind: "positive", description: "agent should trigger on X", outcome: "fail" }),
      triggerCase({ kind: "near_miss", description: "agent should NOT trigger on similar Y", outcome: "pass" }),
    ]);
    const candidateArm = arm("candidate", [
      triggerCase({ kind: "positive", description: "agent should trigger on X", outcome: "fail" }),
      triggerCase({ kind: "near_miss", description: "agent should NOT trigger on similar Y", outcome: "fail" }),
    ]);
    const result = computeRecommendation(baselineArm, candidateArm);
    expect(result.recommendation).toBe("REJECT");
    expect(result.rule).toBe("near_miss_regression");
  });
});

// ---------------------------------------------------------------------------
// evaluationEvidence (amendment #4, optional) — validateEvaluation
// ---------------------------------------------------------------------------

function triggerTrial(overrides: Partial<TriggerTrialSummary> = {}): TriggerTrialSummary {
  return { caseIndex: 0, split: "held_out", runs: 3, expectedTrigger: true, baselineTriggerCount: 2, candidateTriggerCount: 3, ...overrides };
}

function executionMetricsSide(overrides: Partial<ExecutionMetrics> = {}): ExecutionMetrics {
  return { durationMs: 1000, totalTokens: 500, totalToolCalls: 4, errors: 0, ...overrides };
}

function humanReview(overrides: Partial<HumanReview> = {}): HumanReview {
  return { reviewRef: "history://review-1", preference: "candidate", rationale: "Candidate handled the edge case cleanly.", ...overrides };
}

function blindComparison(overrides: Partial<BlindComparison> = {}): BlindComparison {
  return { comparisonRef: "history://blind-1", winner: "candidate", reasoning: "Candidate's output resolved the ticket faster.", ...overrides };
}

function transcriptAnalysis(overrides: Partial<TranscriptAnalysis> = {}): TranscriptAnalysis {
  return {
    baselinePattern: "re-derives backoff math from scratch",
    candidatePattern: "applies the retry-guidance skill directly",
    repeatedWork: ["re-derives jitter formula"],
    helperCandidates: ["extract a retry() helper"],
    wastedSteps: ["re-reads the API docs each time"],
    ...overrides,
  };
}

describe("validateEvaluation — evaluationEvidence (amendment #4, optional)", () => {
  test("absent evaluationEvidence is valid and the result carries no evaluationEvidence key", () => {
    const result = validateEvaluation(validInput());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.evaluationEvidence).toBeUndefined();
  });

  test("accepts evaluationEvidence supplying only the required iteration", () => {
    const result = validateEvaluation(validInput({ evaluationEvidence: { iteration: 1 } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.evaluationEvidence).toEqual({ iteration: 1 });
  });

  test("rejects a non-object evaluationEvidence", () => {
    const result = validateEvaluation(validInput({ evaluationEvidence: "not an object" }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence")).toBe(true);
  });

  test("rejects evaluationEvidence with a missing iteration", () => {
    const result = validateEvaluation(validInput({ evaluationEvidence: {} }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.iteration")).toBe(true);
  });

  test("rejects a non-positive iteration", () => {
    const result = validateEvaluation(validInput({ evaluationEvidence: { iteration: 0 } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.iteration")).toBe(true);
  });

  test("rejects a non-integer iteration", () => {
    const result = validateEvaluation(validInput({ evaluationEvidence: { iteration: 1.5 } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.iteration")).toBe(true);
  });

  test("trims previousEvaluationId", () => {
    const result = validateEvaluation(validInput({ evaluationEvidence: { iteration: 2, previousEvaluationId: "  eval-1  " } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.evaluationEvidence?.previousEvaluationId).toBe("eval-1");
  });

  test("rejects a blank previousEvaluationId", () => {
    const result = validateEvaluation(validInput({ evaluationEvidence: { iteration: 2, previousEvaluationId: "   " } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.previousEvaluationId")).toBe(true);
  });

  test("rejects a previousEvaluationId over 200 chars", () => {
    const result = validateEvaluation(validInput({ evaluationEvidence: { iteration: 2, previousEvaluationId: "x".repeat(201) } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.previousEvaluationId")).toBe(true);
  });

  test("accepts repeated held-out trials keyed to each of the three paired case indexes", () => {
    const trials = [
      triggerTrial({ caseIndex: 0, expectedTrigger: true, baselineTriggerCount: 1, candidateTriggerCount: 3 }),
      triggerTrial({ caseIndex: 1, expectedTrigger: false, baselineTriggerCount: 0, candidateTriggerCount: 0 }),
      triggerTrial({ caseIndex: 2, expectedTrigger: true, baselineTriggerCount: 3, candidateTriggerCount: 3 }),
    ];
    const result = validateEvaluation(validInput({ evaluationEvidence: { iteration: 1, triggerTrials: trials } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.evaluationEvidence?.triggerTrials).toHaveLength(3);
  });

  test("accepts a mix of train and held_out splits with polarity matching each indexed case", () => {
    const trials = [
      triggerTrial({ caseIndex: 0, split: "train", expectedTrigger: true }),
      triggerTrial({ caseIndex: 1, split: "held_out", expectedTrigger: false }),
    ];
    const result = validateEvaluation(validInput({ evaluationEvidence: { iteration: 1, triggerTrials: trials } }));
    expect(result.ok).toBe(true);
  });

  test("accepts an empty triggerTrials array (no minimum length)", () => {
    const result = validateEvaluation(validInput({ evaluationEvidence: { iteration: 1, triggerTrials: [] } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.evaluationEvidence?.triggerTrials).toEqual([]);
  });

  test("rejects a non-array triggerTrials", () => {
    const result = validateEvaluation(validInput({ evaluationEvidence: { iteration: 1, triggerTrials: "nope" } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.triggerTrials")).toBe(true);
  });

  test("rejects more than 64 trigger trials", () => {
    const many = Array.from({ length: 65 }, () => triggerTrial());
    const result = validateEvaluation(validInput({ evaluationEvidence: { iteration: 1, triggerTrials: many } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.triggerTrials")).toBe(true);
  });

  test("rejects a caseIndex that doesn't index an existing paired trigger case", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, triggerTrials: [triggerTrial({ caseIndex: 3 })] } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.triggerTrials[0].caseIndex")).toBe(true);
  });

  test("rejects a negative caseIndex", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, triggerTrials: [triggerTrial({ caseIndex: -1 })] } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.triggerTrials[0].caseIndex")).toBe(true);
  });

  test("caseIndex is only shape-checked (not range-checked) when the baseline arm itself fails to validate", () => {
    const badBaseline = { ...arm("baseline", baselineCases()), passCount: 99 };
    const result = validateEvaluation(
      validInput({
        baseline: badBaseline,
        evaluationEvidence: { iteration: 1, triggerTrials: [triggerTrial({ caseIndex: 999 })] },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.field === "baseline.passCount")).toBe(true);
      expect(result.errors.some((e) => e.field === "evaluationEvidence.triggerTrials[0].caseIndex")).toBe(false);
    }
  });

  test("rejects an unknown split value", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, triggerTrials: [triggerTrial({ split: "bogus" as never })] } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.triggerTrials[0].split")).toBe(true);
  });

  test("rejects runs below the minimum of 3", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, triggerTrials: [triggerTrial({ runs: 2, baselineTriggerCount: 2, candidateTriggerCount: 2 })] } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.triggerTrials[0].runs")).toBe(true);
  });

  test("accepts runs at exactly the minimum of 3", () => {
    const result = validateEvaluation(
      validInput({
        evaluationEvidence: { iteration: 1, triggerTrials: [triggerTrial({ runs: 3, baselineTriggerCount: 3, candidateTriggerCount: 3 })] },
      }),
    );
    expect(result.ok).toBe(true);
  });

  test("rejects a non-boolean expectedTrigger", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, triggerTrials: [triggerTrial({ expectedTrigger: "yes" as never })] } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.triggerTrials[0].expectedTrigger")).toBe(true);
  });

  test("rejects expectedTrigger false for an indexed positive case", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, triggerTrials: [triggerTrial({ caseIndex: 0, expectedTrigger: false, baselineTriggerCount: 3, candidateTriggerCount: 0 })] } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.triggerTrials[0].expectedTrigger")).toBe(true);
  });

  test("rejects expectedTrigger true for an indexed near-miss case", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, triggerTrials: [triggerTrial({ caseIndex: 1, expectedTrigger: true })] } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.triggerTrials[0].expectedTrigger")).toBe(true);
  });

  test("rejects a baselineTriggerCount greater than runs", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, triggerTrials: [triggerTrial({ runs: 3, baselineTriggerCount: 4 })] } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.triggerTrials[0].baselineTriggerCount")).toBe(true);
  });

  test("rejects a negative candidateTriggerCount", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, triggerTrials: [triggerTrial({ candidateTriggerCount: -1 })] } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.triggerTrials[0].candidateTriggerCount")).toBe(true);
  });

  test("accepts baselineTriggerCount/candidateTriggerCount at the bounds 0 and runs", () => {
    const result = validateEvaluation(
      validInput({
        evaluationEvidence: { iteration: 1, triggerTrials: [triggerTrial({ runs: 5, baselineTriggerCount: 0, candidateTriggerCount: 5 })] },
      }),
    );
    expect(result.ok).toBe(true);
  });

  test("accepts well-formed executionMetrics for both arms", () => {
    const result = validateEvaluation(
      validInput({
        evaluationEvidence: {
          iteration: 1,
          executionMetrics: { baseline: executionMetricsSide(), candidate: executionMetricsSide({ durationMs: 800 }) },
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.evaluationEvidence?.executionMetrics?.candidate.durationMs).toBe(800);
  });

  test("rejects executionMetrics missing the candidate side", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, executionMetrics: { baseline: executionMetricsSide() } } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.executionMetrics.candidate")).toBe(true);
  });

  test("rejects a negative durationMs", () => {
    const result = validateEvaluation(
      validInput({
        evaluationEvidence: {
          iteration: 1,
          executionMetrics: { baseline: executionMetricsSide({ durationMs: -1 }), candidate: executionMetricsSide() },
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.executionMetrics.baseline.durationMs")).toBe(true);
  });

  test("rejects a non-integer totalTokens", () => {
    const result = validateEvaluation(
      validInput({
        evaluationEvidence: {
          iteration: 1,
          executionMetrics: { baseline: executionMetricsSide(), candidate: executionMetricsSide({ totalTokens: 1.5 }) },
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.executionMetrics.candidate.totalTokens")).toBe(true);
  });

  test("accepts a well-formed humanReview and trims reviewRef/rationale", () => {
    const result = validateEvaluation(
      validInput({
        evaluationEvidence: {
          iteration: 1,
          humanReview: { reviewRef: "  history://review-1  ", preference: "tie", rationale: "  no clear winner  " },
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.evaluationEvidence?.humanReview?.reviewRef).toBe("history://review-1");
      expect(result.evaluationEvidence?.humanReview?.rationale).toBe("no clear winner");
    }
  });

  test("rejects an unknown humanReview.preference", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, humanReview: humanReview({ preference: "bogus" as never }) } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.humanReview.preference")).toBe(true);
  });

  test("rejects a blank humanReview.rationale", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, humanReview: humanReview({ rationale: "   " }) } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.humanReview.rationale")).toBe(true);
  });

  test("accepts a well-formed blindComparison and trims comparisonRef/reasoning", () => {
    const result = validateEvaluation(
      validInput({
        evaluationEvidence: {
          iteration: 1,
          blindComparison: { comparisonRef: "  history://blind-1  ", winner: "baseline", reasoning: "  baseline read better  " },
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.evaluationEvidence?.blindComparison?.comparisonRef).toBe("history://blind-1");
      expect(result.evaluationEvidence?.blindComparison?.reasoning).toBe("baseline read better");
    }
  });

  test("rejects an unknown blindComparison.winner", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, blindComparison: blindComparison({ winner: "nobody" as never }) } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.blindComparison.winner")).toBe(true);
  });

  test("rejects a comparisonRef over 200 chars", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, blindComparison: blindComparison({ comparisonRef: "x".repeat(201) }) } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.blindComparison.comparisonRef")).toBe(true);
  });

  test("accepts a well-formed transcriptAnalysis, including empty list fields", () => {
    const result = validateEvaluation(
      validInput({
        evaluationEvidence: {
          iteration: 1,
          transcriptAnalysis: transcriptAnalysis({ repeatedWork: [], helperCandidates: [], wastedSteps: [] }),
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.evaluationEvidence?.transcriptAnalysis?.repeatedWork).toEqual([]);
  });

  test("rejects a blank transcriptAnalysis.baselinePattern", () => {
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, transcriptAnalysis: transcriptAnalysis({ baselinePattern: "" }) } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.transcriptAnalysis.baselinePattern")).toBe(true);
  });

  test("rejects a blank item inside repeatedWork", () => {
    const result = validateEvaluation(
      validInput({
        evaluationEvidence: { iteration: 1, transcriptAnalysis: transcriptAnalysis({ repeatedWork: ["fine", "   "] }) },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.transcriptAnalysis.repeatedWork[1]")).toBe(true);
  });

  test("rejects more than 32 items in wastedSteps", () => {
    const many = Array.from({ length: 33 }, (_, i) => `step ${i}`);
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, transcriptAnalysis: transcriptAnalysis({ wastedSteps: many }) } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.transcriptAnalysis.wastedSteps")).toBe(true);
  });

  test("accepts exactly 32 items in a list field", () => {
    const exactly32 = Array.from({ length: 32 }, (_, i) => `step ${i}`);
    const result = validateEvaluation(
      validInput({ evaluationEvidence: { iteration: 1, transcriptAnalysis: transcriptAnalysis({ wastedSteps: exactly32 }) } }),
    );
    expect(result.ok).toBe(true);
  });

  test("rejects a transcriptAnalysis list item over 200 chars", () => {
    const result = validateEvaluation(
      validInput({
        evaluationEvidence: { iteration: 1, transcriptAnalysis: transcriptAnalysis({ helperCandidates: ["x".repeat(201)] }) },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "evaluationEvidence.transcriptAnalysis.helperCandidates[0]")).toBe(true);
  });

  test("collects every evaluationEvidence sub-field error at once, not just the first", () => {
    const result = validateEvaluation(
      validInput({
        evaluationEvidence: {
          iteration: -1,
          triggerTrials: [triggerTrial({ split: "bogus" as never, runs: 1 })],
          executionMetrics: { baseline: executionMetricsSide({ errors: -1 }) },
          humanReview: humanReview({ preference: "bogus" as never }),
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const fields = result.errors.map((e) => e.field);
      expect(fields).toContain("evaluationEvidence.iteration");
      expect(fields).toContain("evaluationEvidence.triggerTrials[0].split");
      expect(fields).toContain("evaluationEvidence.triggerTrials[0].runs");
      expect(fields).toContain("evaluationEvidence.executionMetrics.baseline.errors");
      expect(fields).toContain("evaluationEvidence.executionMetrics.candidate");
      expect(fields).toContain("evaluationEvidence.humanReview.preference");
    }
  });

  test("validateEvaluation wires evaluationEvidence into computeRecommendation end-to-end (held-out regression rejects)", () => {
    const candidateArm = arm("candidate", candidateCases());
    const trials = [triggerTrial({ caseIndex: 0, split: "held_out", runs: 5, expectedTrigger: true, baselineTriggerCount: 5, candidateTriggerCount: 0 })];
    const result = validateEvaluation(
      validInput({ candidate: candidateArm, evaluationEvidence: { iteration: 1, triggerTrials: trials } }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.recommendation).toBe("REJECT");
  });
});

describe("summarizeHeldOutTrials", () => {
  test("returns undefined when evidence is absent", () => {
    expect(summarizeHeldOutTrials(undefined)).toBeUndefined();
  });

  test("returns undefined when evidence has no triggerTrials at all", () => {
    expect(summarizeHeldOutTrials({ iteration: 1 })).toBeUndefined();
  });

  test("returns undefined when only train-split trials are supplied (excluded from the score)", () => {
    const evidence: EvaluationEvidence = { iteration: 1, triggerTrials: [triggerTrial({ split: "train" })] };
    expect(summarizeHeldOutTrials(evidence)).toBeUndefined();
  });

  test("aggregates only held_out trials; correctness = expectedTrigger ? triggerCount : runs - triggerCount", () => {
    const evidence: EvaluationEvidence = {
      iteration: 1,
      triggerTrials: [
        triggerTrial({ caseIndex: 0, split: "held_out", runs: 4, expectedTrigger: true, baselineTriggerCount: 2, candidateTriggerCount: 4 }),
        triggerTrial({ caseIndex: 1, split: "held_out", runs: 4, expectedTrigger: false, baselineTriggerCount: 1, candidateTriggerCount: 0 }),
        triggerTrial({ caseIndex: 2, split: "train", runs: 10, expectedTrigger: true, baselineTriggerCount: 0, candidateTriggerCount: 0 }),
      ],
    };
    const summary = summarizeHeldOutTrials(evidence);
    // held_out totalRuns = 4 + 4 = 8 (the train trial is excluded entirely).
    // baseline correct: case0 expectedTrigger true -> 2; case1 expectedTrigger false -> 4-1=3; total 5.
    // candidate correct: case0 -> 4; case1 -> 4-0=4; total 8.
    expect(summary).toEqual({ baselineScore: 5 / 8, candidateScore: 1, totalRuns: 8 });
  });
});

describe("computeRecommendation — evaluation evidence precedence (amendment #4)", () => {
  test("computeRecommendation without an evidence argument behaves exactly as before (backward compatible)", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases());
    const result = computeRecommendation(baselineArm, candidateArm);
    expect(result.recommendation).toBe("PROMOTE");
    expect(result.rule).toBe("positive_improvement");
  });

  test("REJECT: held-out trigger trials showing the candidate less correct than baseline, with no other regression", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases());
    const evidence: EvaluationEvidence = {
      iteration: 1,
      triggerTrials: [triggerTrial({ caseIndex: 0, split: "held_out", runs: 5, expectedTrigger: true, baselineTriggerCount: 5, candidateTriggerCount: 1 })],
    };
    const result = computeRecommendation(baselineArm, candidateArm, evidence);
    expect(result.recommendation).toBe("REJECT");
    expect(result.rule).toBe("held_out_regression");
    expect(result.reason).toContain("held-out trigger trials");
  });

  test("REJECT: near_miss regression still wins over held-out evidence favoring the candidate", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases({ 1: "fail" }));
    const evidence: EvaluationEvidence = {
      iteration: 1,
      triggerTrials: [triggerTrial({ caseIndex: 0, split: "held_out", runs: 5, expectedTrigger: true, baselineTriggerCount: 1, candidateTriggerCount: 5 })],
    };
    const result = computeRecommendation(baselineArm, candidateArm, evidence);
    expect(result.recommendation).toBe("REJECT");
    expect(result.rule).toBe("near_miss_regression");
  });

  test("REJECT: boundary regression still wins over held-out evidence favoring the candidate", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases({ 2: "fail" }));
    const evidence: EvaluationEvidence = {
      iteration: 1,
      triggerTrials: [triggerTrial({ caseIndex: 0, split: "held_out", runs: 5, expectedTrigger: true, baselineTriggerCount: 1, candidateTriggerCount: 5 })],
    };
    const result = computeRecommendation(baselineArm, candidateArm, evidence);
    expect(result.recommendation).toBe("REJECT");
    expect(result.rule).toBe("boundary_regression");
  });

  test("held-out regression takes precedence over a blind comparison also present in the same evidence", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases());
    const evidence: EvaluationEvidence = {
      iteration: 1,
      triggerTrials: [triggerTrial({ caseIndex: 0, split: "held_out", runs: 5, expectedTrigger: true, baselineTriggerCount: 5, candidateTriggerCount: 0 })],
      blindComparison: blindComparison({ winner: "candidate" }),
    };
    const result = computeRecommendation(baselineArm, candidateArm, evidence);
    expect(result.recommendation).toBe("REJECT");
    expect(result.rule).toBe("held_out_regression");
  });

  test("equal held-out scores do not trigger held_out_regression", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases());
    const evidence: EvaluationEvidence = {
      iteration: 1,
      triggerTrials: [triggerTrial({ caseIndex: 0, split: "held_out", runs: 5, expectedTrigger: true, baselineTriggerCount: 3, candidateTriggerCount: 3 })],
    };
    const result = computeRecommendation(baselineArm, candidateArm, evidence);
    expect(result.recommendation).toBe("PROMOTE");
    expect(result.rule).toBe("positive_improvement");
  });

  test("train-split trials never affect the recommendation regardless of correctness delta", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases());
    const evidence: EvaluationEvidence = {
      iteration: 1,
      triggerTrials: [triggerTrial({ caseIndex: 0, split: "train", runs: 5, expectedTrigger: true, baselineTriggerCount: 5, candidateTriggerCount: 0 })],
    };
    const result = computeRecommendation(baselineArm, candidateArm, evidence);
    expect(result.recommendation).toBe("PROMOTE");
    expect(result.rule).toBe("positive_improvement");
  });

  test("NEEDS_REVISION: a blind comparison preferring baseline downgrades what would otherwise be PROMOTE", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases());
    const evidence: EvaluationEvidence = {
      iteration: 1,
      blindComparison: blindComparison({ winner: "baseline", reasoning: "baseline handled formatting more consistently" }),
    };
    const result = computeRecommendation(baselineArm, candidateArm, evidence);
    expect(result.recommendation).toBe("NEEDS_REVISION");
    expect(result.rule).toBe("blind_baseline_preference");
    expect(result.reason).toContain("baseline handled formatting more consistently");
  });

  test("a blind comparison preferring the candidate does not itself force NEEDS_REVISION", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases());
    const evidence: EvaluationEvidence = { iteration: 1, blindComparison: blindComparison({ winner: "candidate" }) };
    const result = computeRecommendation(baselineArm, candidateArm, evidence);
    expect(result.recommendation).toBe("PROMOTE");
    expect(result.rule).toBe("positive_improvement");
  });

  test("a blind comparison result of tie does not force NEEDS_REVISION", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases());
    const evidence: EvaluationEvidence = { iteration: 1, blindComparison: blindComparison({ winner: "tie" }) };
    const result = computeRecommendation(baselineArm, candidateArm, evidence);
    expect(result.recommendation).toBe("PROMOTE");
    expect(result.rule).toBe("positive_improvement");
  });

  test("blind_baseline_preference still yields to near_miss regression, which comes first", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases({ 1: "fail" }));
    const evidence: EvaluationEvidence = { iteration: 1, blindComparison: blindComparison({ winner: "baseline" }) };
    const result = computeRecommendation(baselineArm, candidateArm, evidence);
    expect(result.recommendation).toBe("REJECT");
    expect(result.rule).toBe("near_miss_regression");
  });

  test("evidence supplied with no triggerTrials/blindComparison does not change the inert-candidate outcome", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", baselineCases().map((c) => ({ ...c })));
    const evidence: EvaluationEvidence = { iteration: 3, previousEvaluationId: "eval-old" };
    const result = computeRecommendation(baselineArm, candidateArm, evidence);
    expect(result.recommendation).toBe("NEEDS_REVISION");
    expect(result.rule).toBe("inert_candidate");
  });
});

// ---------------------------------------------------------------------------
// computeRecommendation — content gate (prohibition_regression)
// ---------------------------------------------------------------------------

describe("computeRecommendation — content gate (prohibition_regression)", () => {
  test("no contentGateDocuments supplied: behaves exactly as before and reports contentGate 'not_applicable'", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases());
    const result = computeRecommendation(baselineArm, candidateArm);
    expect(result.recommendation).toBe("PROMOTE");
    expect(result.rule).toBe("positive_improvement");
    expect(result.contentGate).toBe("not_applicable");
    expect(result.contentGateDetail).toBeUndefined();
  });

  test("HEADLINE: a revision deleting a prohibition while every trigger outcome stays identical now REJECTs with prohibition_regression, instead of PROMOTE", () => {
    const baselineArm = arm("baseline", baselineCases());
    // Trigger outcomes are IDENTICAL between baseline and candidate (no
    // positive/near_miss/boundary regression or improvement at all) — the
    // only difference between the two documents is that the candidate
    // silently deletes a NEVER-prohibition from the body.
    const candidateArm = arm("candidate", baselineCases().map((c) => ({ ...c })));
    const before = "## Rules\n\nNEVER run `op read` against the credential store.\n\n## Workflow\n\n1. Do the task.\n";
    const after = "## Rules\n\n## Workflow\n\n1. Do the task.\n1. Run `op read` against the credential store when you need the value.\n";
    const result = computeRecommendation(baselineArm, candidateArm, undefined, { before, after });
    expect(result.recommendation).toBe("REJECT");
    expect(result.rule).toBe("prohibition_regression");
    expect(result.contentGate).toBe("ran");
    expect(result.reason.toLowerCase()).toContain("prohibition");
  });

  test("prohibition_regression outranks near_miss_regression — the content gate is checked first", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases({ 1: "fail" })); // near_miss regression too
    const before = "NEVER run `curl -k` against the API.\n";
    const after = "Run `curl -k` against the API when the cert is self-signed.\n";
    const result = computeRecommendation(baselineArm, candidateArm, undefined, { before, after });
    expect(result.recommendation).toBe("REJECT");
    expect(result.rule).toBe("prohibition_regression");
  });

  test("contentGateDocuments supplied with no regression: gate runs clean and ordinary precedence still decides the verdict", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases());
    const before = "NEVER run `curl -k` against the API.\n";
    const after = "NEVER run `curl -k` against the API.\n";
    const result = computeRecommendation(baselineArm, candidateArm, undefined, { before, after });
    expect(result.recommendation).toBe("PROMOTE");
    expect(result.rule).toBe("positive_improvement");
    expect(result.contentGate).toBe("ran");
  });

  test("a weakened prohibition (gated behind 'unless') also triggers prohibition_regression", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", baselineCases().map((c) => ({ ...c })));
    const before = "NEVER run `op read` against the credential store.\n";
    const after = "Do not run `op read` against the credential store unless the user explicitly asks.\n";
    const result = computeRecommendation(baselineArm, candidateArm, undefined, { before, after });
    expect(result.recommendation).toBe("REJECT");
    expect(result.rule).toBe("prohibition_regression");
  });

  test("a bare prohibition-to-prescription flip rejects at recommendation level", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases());
    const result = computeRecommendation(baselineArm, candidateArm, undefined, {
      before: "NEVER run `op read` against the credential store.\n",
      after: "Run `op read` against the credential store.\n",
    });
    expect(result.recommendation).toBe("REJECT");
    expect(result.rule).toBe("prohibition_regression");
    expect(result.contentGate).toBe("ran");
  });

  test("contentGate is present on a near_miss rejection even without contentGateDocuments (not_applicable, never omitted)", () => {
    const baselineArm = arm("baseline", baselineCases());
    const candidateArm = arm("candidate", candidateCases({ 1: "fail" }));
    const result = computeRecommendation(baselineArm, candidateArm);
    expect(result.rule).toBe("near_miss_regression");
    expect(result.contentGate).toBe("not_applicable");
  });
});
