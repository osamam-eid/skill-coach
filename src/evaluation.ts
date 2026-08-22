// Pure, dependency-injected helpers for the `coach_evaluate` tool.
//
// No OMP runtime access, no provider calls, no filesystem I/O, and no
// runtime import of `secret-scan.ts` here — that scan (like
// `validateObservation`/`validateProposal`) is the caller's job, applied to
// the validated output before persistence. Mirrors
// `schemas/evaluation.schema.json` exactly (frozen; never edited here) plus
// invariants the JSON Schema cannot express: passCount/failCount must equal
// the actual trigger-case tally, baseline and candidate must exercise the
// identical case sequence (paired comparison is meaningless otherwise), and
// the REQUIRED per-arm transcript references / plain-language behavior
// change (amendment #3) must be present and correctly sized. Every input is
// validated in full — all violations are collected and returned together,
// never just the first.
//
// `computeRecommendation` is the ONLY source of truth for
// `CoachEvaluation.recommendation`: `validateEvaluation` always recomputes
// it from the (already paired) arms, discarding whatever the raw input
// carried.

import { diffClaimLedgers } from "./claim-diff";
import type { ClaimDiffFinding } from "./claim-diff";
import { extractClaims } from "./claim-ledger";
import type {
  BehaviorChange,
  BlindComparison,
  BlindComparisonWinner,
  CoachEvaluation,
  ContentGateDocuments,
  EvaluationArm,
  EvaluationEvidence,
  EvaluationInput,
  EvaluationRecommendation,
  EvaluationSplit,
  EvaluationValidationError,
  EvaluationValidationResult,
  ExecutionMetrics,
  HeldOutScoreSummary,
  HumanReview,
  RecommendationResult,
  ReviewPreference,
  SealedCandidateBinding,
  TranscriptAnalysis,
  TriggerCase,
  TriggerCaseKind,
  TriggerCaseOutcome,
  TriggerTrialSummary,
} from "./stage3-types";

/** Backward-compatible re-export for direct content-gate callers. */
export type { ContentGateDocuments } from "./stage3-types";

const MAX_SHORT_FIELD_LENGTH = 200;
const MAX_LONG_FIELD_LENGTH = 2000;
const MAX_TRIGGER_CASES = 64;
const MAX_TRIGGER_TRIALS = 64;
const MAX_LIST_ITEMS = 32;
const MIN_TRIAL_RUNS = 3;

const TRIGGER_CASE_KINDS: readonly TriggerCaseKind[] = ["positive", "near_miss", "boundary"] as const;
const TRIGGER_CASE_OUTCOMES: readonly TriggerCaseOutcome[] = ["pass", "fail"] as const;
const ARM_LABELS = ["baseline", "candidate"] as const;
type ArmLabel = (typeof ARM_LABELS)[number];

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** Validates one raw trigger case against `$defs/triggerCase`. Pushes every violation it finds onto `errors`; returns `undefined` on any violation. */
function validateTriggerCase(raw: unknown, field: string, errors: EvaluationValidationError[]): TriggerCase | undefined {
  if (!isPlainObject(raw)) {
    errors.push({ field, message: "must be an object with kind/description/outcome" });
    return undefined;
  }

  let valid = true;

  if (typeof raw.kind !== "string" || !TRIGGER_CASE_KINDS.includes(raw.kind as TriggerCaseKind)) {
    errors.push({ field: `${field}.kind`, message: `must be one of: ${TRIGGER_CASE_KINDS.join(", ")}` });
    valid = false;
  }

  if (!isNonEmptyString(raw.description, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({
      field: `${field}.description`,
      message: `must be a non-empty string up to ${MAX_SHORT_FIELD_LENGTH} chars`,
    });
    valid = false;
  }

  if (typeof raw.outcome !== "string" || !TRIGGER_CASE_OUTCOMES.includes(raw.outcome as TriggerCaseOutcome)) {
    errors.push({ field: `${field}.outcome`, message: `must be one of: ${TRIGGER_CASE_OUTCOMES.join(", ")}` });
    valid = false;
  }

  if (!valid) return undefined;

  return {
    kind: raw.kind as TriggerCaseKind,
    description: (raw.description as string).trim(),
    outcome: raw.outcome as TriggerCaseOutcome,
  };
}

/**
 * Validates one raw evaluation arm against `$defs/evaluationArm`, plus the
 * stricter invariant (beyond the frozen schema) that `label` must exactly
 * equal the field it was supplied under — a `baseline` arm cannot silently
 * carry `label: "candidate"` — and that `passCount`/`failCount` equal the
 * actual tally of `triggerCases`. Every violation is collected before
 * returning `undefined`.
 */
function validateArm(raw: unknown, armLabel: ArmLabel, errors: EvaluationValidationError[]): EvaluationArm | undefined {
  if (!isPlainObject(raw)) {
    errors.push({ field: armLabel, message: "must be an object" });
    return undefined;
  }

  let valid = true;

  if (raw.label !== armLabel) {
    errors.push({ field: `${armLabel}.label`, message: `must be exactly "${armLabel}"` });
    valid = false;
  }

  const triggerCases: TriggerCase[] = [];
  let triggerCasesValid = true;
  if (!Array.isArray(raw.triggerCases) || raw.triggerCases.length === 0 || raw.triggerCases.length > MAX_TRIGGER_CASES) {
    errors.push({
      field: `${armLabel}.triggerCases`,
      message: `must be an array of 1 to ${MAX_TRIGGER_CASES} trigger cases`,
    });
    triggerCasesValid = false;
  } else {
    raw.triggerCases.forEach((item, index) => {
      const parsed = validateTriggerCase(item, `${armLabel}.triggerCases[${index}]`, errors);
      if (parsed) {
        triggerCases.push(parsed);
      } else {
        triggerCasesValid = false;
      }
    });
  }
  if (!triggerCasesValid) valid = false;

  const passCountValid = isNonNegativeInteger(raw.passCount);
  if (!passCountValid) {
    errors.push({ field: `${armLabel}.passCount`, message: "must be an integer >= 0" });
    valid = false;
  }

  const failCountValid = isNonNegativeInteger(raw.failCount);
  if (!failCountValid) {
    errors.push({ field: `${armLabel}.failCount`, message: "must be an integer >= 0" });
    valid = false;
  }

  if (triggerCasesValid && passCountValid && failCountValid) {
    const actualPass = triggerCases.filter((c) => c.outcome === "pass").length;
    const actualFail = triggerCases.filter((c) => c.outcome === "fail").length;
    if ((raw.passCount as number) !== actualPass) {
      errors.push({
        field: `${armLabel}.passCount`,
        message: `must equal the number of passing trigger cases (${actualPass})`,
      });
      valid = false;
    }
    if ((raw.failCount as number) !== actualFail) {
      errors.push({
        field: `${armLabel}.failCount`,
        message: `must equal the number of failing trigger cases (${actualFail})`,
      });
      valid = false;
    }
  }

  if (!valid) return undefined;

  return {
    label: armLabel,
    triggerCases,
    passCount: raw.passCount as number,
    failCount: raw.failCount as number,
  };
}

/** Baseline and candidate must exercise the identical case sequence (same kind + description, same order) — a paired comparison is meaningless otherwise. */
function validateArmPairing(baseline: EvaluationArm, candidate: EvaluationArm, errors: EvaluationValidationError[]): void {
  if (baseline.triggerCases.length !== candidate.triggerCases.length) {
    errors.push({
      field: "candidate.triggerCases",
      message: `must have the same number of trigger cases as baseline (baseline has ${baseline.triggerCases.length}, candidate has ${candidate.triggerCases.length})`,
    });
    return;
  }
  baseline.triggerCases.forEach((baselineCase, index) => {
    const candidateCase = candidate.triggerCases[index]!;
    if (baselineCase.kind !== candidateCase.kind || baselineCase.description !== candidateCase.description) {
      errors.push({
        field: `candidate.triggerCases[${index}]`,
        message: `must match baseline case ${index} ("${baselineCase.description}", kind "${baselineCase.kind}") in kind and description, in the same order`,
      });
    }
  });
}

/** One non-blank transcript/run-artifact reference per trigger case, in case order. `expectedLength` is `undefined` when the corresponding arm itself failed to validate, in which case only the per-item shape is checked. */
function validateTranscripts(
  raw: unknown,
  field: string,
  expectedLength: number | undefined,
  errors: EvaluationValidationError[],
): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TRIGGER_CASES) {
    errors.push({
      field,
      message: `must be an array of 1 to ${MAX_TRIGGER_CASES} non-blank transcript references`,
    });
    return undefined;
  }

  const items: string[] = [];
  let allValid = true;
  raw.forEach((item, index) => {
    if (!isNonEmptyString(item, MAX_LONG_FIELD_LENGTH)) {
      errors.push({
        field: `${field}[${index}]`,
        message: `must be a non-blank string up to ${MAX_LONG_FIELD_LENGTH} chars`,
      });
      allValid = false;
    } else {
      items.push(item.trim());
    }
  });
  if (!allValid) return undefined;

  if (expectedLength !== undefined && items.length !== expectedLength) {
    errors.push({
      field,
      message: `must contain exactly one transcript reference per trigger case (expected ${expectedLength}, got ${items.length})`,
    });
    return undefined;
  }

  return items;
}

/** Plain-language old-vs-new behavior (amendment #3). Both fields required, non-blank after trim. */
function validateBehaviorChange(raw: unknown, errors: EvaluationValidationError[]): BehaviorChange | undefined {
  if (!isPlainObject(raw)) {
    errors.push({ field: "behaviorChange", message: "must be an object with before/after" });
    return undefined;
  }

  let valid = true;
  if (!isNonEmptyString(raw.before, MAX_LONG_FIELD_LENGTH)) {
    errors.push({
      field: "behaviorChange.before",
      message: `must be a non-blank string up to ${MAX_LONG_FIELD_LENGTH} chars`,
    });
    valid = false;
  }
  if (!isNonEmptyString(raw.after, MAX_LONG_FIELD_LENGTH)) {
    errors.push({
      field: "behaviorChange.after",
      message: `must be a non-blank string up to ${MAX_LONG_FIELD_LENGTH} chars`,
    });
    valid = false;
  }
  if (!valid) return undefined;

  return { before: (raw.before as string).trim(), after: (raw.after as string).trim() };
}

/** Optional before/after full document text for the content gate. Preserve
 * validated source bytes so claim findings retain their original line numbers. */
function validateContentGateDocuments(
  raw: unknown,
  errors: EvaluationValidationError[],
): ContentGateDocuments | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    errors.push({ field: "contentGateDocuments", message: "must be an object with before/after" });
    return undefined;
  }

  let valid = true;
  if (typeof raw.before !== "string" || raw.before.trim().length === 0) {
    errors.push({ field: "contentGateDocuments.before", message: "must be a non-blank string" });
    valid = false;
  }
  if (typeof raw.after !== "string" || raw.after.trim().length === 0) {
    errors.push({ field: "contentGateDocuments.after", message: "must be a non-blank string" });
    valid = false;
  }
  if (!valid) return undefined;

  return { before: raw.before as string, after: raw.after as string };
}

/** Non-blank, at most 200 chars, no leading slash/backslash/NUL, and no `.`/`..` segments — a safe path relative to a sealed run's `candidate/` directory. */
function isSafeCandidateRelPath(value: string): boolean {
  if (value.length === 0 || value.length > MAX_SHORT_FIELD_LENGTH) return false;
  if (value.startsWith("/") || value.includes("\\") || value.includes("\0")) return false;
  const segments = value.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

/** Proof-of-binding for `contentGateDocuments.after` (Defect 1 fix). Only shape-validated here (pure, no I/O) — the actual proof against the sealed run happens in `runCoachEvaluate`/`run-workspace.ts#verifySealedCandidateContent`. Requires `contentGateDocuments` to also be present: binding an after-document that was never supplied is meaningless. */
function validateSealedCandidateBinding(
  raw: unknown,
  hasContentGateDocuments: boolean,
  errors: EvaluationValidationError[],
): SealedCandidateBinding | undefined {
  if (raw === undefined) return undefined;
  if (!hasContentGateDocuments) {
    errors.push({
      field: "sealedCandidateBinding",
      message: "requires a valid contentGateDocuments — nothing to bind without an after-document",
    });
    return undefined;
  }
  if (!isPlainObject(raw)) {
    errors.push({ field: "sealedCandidateBinding", message: "must be an object with runId/candidateRelPath" });
    return undefined;
  }
  let valid = true;
  if (!isNonEmptyString(raw.runId, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({
      field: "sealedCandidateBinding.runId",
      message: `must be a non-empty string up to ${MAX_SHORT_FIELD_LENGTH} chars`,
    });
    valid = false;
  }
  if (typeof raw.candidateRelPath !== "string" || !isSafeCandidateRelPath(raw.candidateRelPath)) {
    errors.push({
      field: "sealedCandidateBinding.candidateRelPath",
      message: "must be a relative path with no leading slash and no '.'/'..' segments",
    });
    valid = false;
  }
  if (!valid) return undefined;
  return { runId: (raw.runId as string).trim(), candidateRelPath: raw.candidateRelPath as string };
}

const EVALUATION_SPLITS: readonly EvaluationSplit[] = ["train", "held_out"] as const;
const REVIEW_PREFERENCES: readonly ReviewPreference[] = ["baseline", "candidate", "tie"] as const;
const BLIND_COMPARISON_WINNERS: readonly BlindComparisonWinner[] = ["baseline", "candidate", "tie"] as const;
const EXECUTION_METRIC_FIELDS = ["durationMs", "totalTokens", "totalToolCalls", "errors"] as const;

/** One repeated-run trigger-trial summary (amendment #4). `pairedCases` is `undefined` when baseline/candidate themselves failed to validate, in which case `caseIndex` and `expectedTrigger` are only shape-checked. For a valid paired case, positive cases must expect a trigger and near-miss cases must expect no trigger; boundary polarity remains explicit because a boundary may be either in or out of scope. */
function validateTriggerTrial(
  raw: unknown,
  field: string,
  pairedCases: TriggerCase[] | undefined,
  errors: EvaluationValidationError[],
): TriggerTrialSummary | undefined {
  if (!isPlainObject(raw)) {
    errors.push({
      field,
      message: "must be an object with caseIndex/split/runs/expectedTrigger/baselineTriggerCount/candidateTriggerCount",
    });
    return undefined;
  }

  let valid = true;

  const caseIndexShapeValid = isNonNegativeInteger(raw.caseIndex);
  if (!caseIndexShapeValid) {
    errors.push({ field: `${field}.caseIndex`, message: "must be an integer >= 0" });
    valid = false;
  } else if (pairedCases !== undefined && (raw.caseIndex as number) >= pairedCases.length) {
    errors.push({
      field: `${field}.caseIndex`,
      message: `must index an existing paired trigger case (0 to ${Math.max(pairedCases.length - 1, 0)})`,
    });
    valid = false;
  }

  if (typeof raw.split !== "string" || !EVALUATION_SPLITS.includes(raw.split as EvaluationSplit)) {
    errors.push({ field: `${field}.split`, message: `must be one of: ${EVALUATION_SPLITS.join(", ")}` });
    valid = false;
  }

  const runsShapeValid = typeof raw.runs === "number" && Number.isInteger(raw.runs) && raw.runs >= MIN_TRIAL_RUNS;
  if (!runsShapeValid) {
    errors.push({ field: `${field}.runs`, message: `must be an integer >= ${MIN_TRIAL_RUNS}` });
    valid = false;
  }

  if (typeof raw.expectedTrigger !== "boolean") {
    errors.push({ field: `${field}.expectedTrigger`, message: "must be a boolean" });
    valid = false;
  }

  if (caseIndexShapeValid && pairedCases !== undefined && (raw.caseIndex as number) < pairedCases.length && typeof raw.expectedTrigger === "boolean") {
    const pairedCase = pairedCases[raw.caseIndex as number]!;
    const requiredPolarity = pairedCase.kind === "positive" ? true : pairedCase.kind === "near_miss" ? false : undefined;
    if (requiredPolarity !== undefined && raw.expectedTrigger !== requiredPolarity) {
      errors.push({
        field: `${field}.expectedTrigger`,
        message: `must be ${requiredPolarity} for indexed ${pairedCase.kind} case`,
      });
      valid = false;
    }
  }

  const runs = runsShapeValid ? (raw.runs as number) : undefined;

  if (!isNonNegativeInteger(raw.baselineTriggerCount)) {
    errors.push({ field: `${field}.baselineTriggerCount`, message: "must be an integer >= 0" });
    valid = false;
  } else if (runs !== undefined && (raw.baselineTriggerCount as number) > runs) {
    errors.push({ field: `${field}.baselineTriggerCount`, message: `must be between 0 and runs (${runs})` });
    valid = false;
  }

  if (!isNonNegativeInteger(raw.candidateTriggerCount)) {
    errors.push({ field: `${field}.candidateTriggerCount`, message: "must be an integer >= 0" });
    valid = false;
  } else if (runs !== undefined && (raw.candidateTriggerCount as number) > runs) {
    errors.push({ field: `${field}.candidateTriggerCount`, message: `must be between 0 and runs (${runs})` });
    valid = false;
  }

  if (!valid) return undefined;

  return {
    caseIndex: raw.caseIndex as number,
    split: raw.split as EvaluationSplit,
    runs: raw.runs as number,
    expectedTrigger: raw.expectedTrigger as boolean,
    baselineTriggerCount: raw.baselineTriggerCount as number,
    candidateTriggerCount: raw.candidateTriggerCount as number,
  };
}

/** One arm's execution cost (`$defs`-style: four nonnegative integers). */
function validateExecutionMetricsSide(raw: unknown, field: string, errors: EvaluationValidationError[]): ExecutionMetrics | undefined {
  if (!isPlainObject(raw)) {
    errors.push({ field, message: "must be an object with durationMs/totalTokens/totalToolCalls/errors" });
    return undefined;
  }
  let valid = true;
  for (const key of EXECUTION_METRIC_FIELDS) {
    if (!isNonNegativeInteger(raw[key])) {
      errors.push({ field: `${field}.${key}`, message: "must be an integer >= 0" });
      valid = false;
    }
  }
  if (!valid) return undefined;
  return {
    durationMs: raw.durationMs as number,
    totalTokens: raw.totalTokens as number,
    totalToolCalls: raw.totalToolCalls as number,
    errors: raw.errors as number,
  };
}

function validateExecutionMetrics(
  raw: unknown,
  field: string,
  errors: EvaluationValidationError[],
): { baseline: ExecutionMetrics; candidate: ExecutionMetrics } | undefined {
  if (!isPlainObject(raw)) {
    errors.push({ field, message: "must be an object with baseline/candidate execution metrics" });
    return undefined;
  }
  const baseline = validateExecutionMetricsSide(raw.baseline, `${field}.baseline`, errors);
  const candidate = validateExecutionMetricsSide(raw.candidate, `${field}.candidate`, errors);
  if (!baseline || !candidate) return undefined;
  return { baseline, candidate };
}

function validateHumanReview(raw: unknown, field: string, errors: EvaluationValidationError[]): HumanReview | undefined {
  if (!isPlainObject(raw)) {
    errors.push({ field, message: "must be an object with reviewRef/preference/rationale" });
    return undefined;
  }
  let valid = true;
  if (!isNonEmptyString(raw.reviewRef, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({ field: `${field}.reviewRef`, message: `must be a non-blank string up to ${MAX_SHORT_FIELD_LENGTH} chars` });
    valid = false;
  }
  if (typeof raw.preference !== "string" || !REVIEW_PREFERENCES.includes(raw.preference as ReviewPreference)) {
    errors.push({ field: `${field}.preference`, message: `must be one of: ${REVIEW_PREFERENCES.join(", ")}` });
    valid = false;
  }
  if (!isNonEmptyString(raw.rationale, MAX_LONG_FIELD_LENGTH)) {
    errors.push({ field: `${field}.rationale`, message: `must be a non-blank string up to ${MAX_LONG_FIELD_LENGTH} chars` });
    valid = false;
  }
  if (!valid) return undefined;
  return {
    reviewRef: (raw.reviewRef as string).trim(),
    preference: raw.preference as ReviewPreference,
    rationale: (raw.rationale as string).trim(),
  };
}

function validateBlindComparison(raw: unknown, field: string, errors: EvaluationValidationError[]): BlindComparison | undefined {
  if (!isPlainObject(raw)) {
    errors.push({ field, message: "must be an object with comparisonRef/winner/reasoning" });
    return undefined;
  }
  let valid = true;
  if (!isNonEmptyString(raw.comparisonRef, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({ field: `${field}.comparisonRef`, message: `must be a non-blank string up to ${MAX_SHORT_FIELD_LENGTH} chars` });
    valid = false;
  }
  if (typeof raw.winner !== "string" || !BLIND_COMPARISON_WINNERS.includes(raw.winner as BlindComparisonWinner)) {
    errors.push({ field: `${field}.winner`, message: `must be one of: ${BLIND_COMPARISON_WINNERS.join(", ")}` });
    valid = false;
  }
  if (!isNonEmptyString(raw.reasoning, MAX_LONG_FIELD_LENGTH)) {
    errors.push({ field: `${field}.reasoning`, message: `must be a non-blank string up to ${MAX_LONG_FIELD_LENGTH} chars` });
    valid = false;
  }
  if (!valid) return undefined;
  return {
    comparisonRef: (raw.comparisonRef as string).trim(),
    winner: raw.winner as BlindComparisonWinner,
    reasoning: (raw.reasoning as string).trim(),
  };
}

/** Bounded list of non-blank short strings (repeatedWork/helperCandidates/wastedSteps). */
function validateStringList(raw: unknown, field: string, errors: EvaluationValidationError[]): string[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_LIST_ITEMS) {
    errors.push({ field, message: `must be an array of up to ${MAX_LIST_ITEMS} non-blank strings` });
    return undefined;
  }
  const items: string[] = [];
  let valid = true;
  raw.forEach((item, index) => {
    if (!isNonEmptyString(item, MAX_SHORT_FIELD_LENGTH)) {
      errors.push({ field: `${field}[${index}]`, message: `must be a non-blank string up to ${MAX_SHORT_FIELD_LENGTH} chars` });
      valid = false;
    } else {
      items.push(item.trim());
    }
  });
  return valid ? items : undefined;
}

function validateTranscriptAnalysis(raw: unknown, field: string, errors: EvaluationValidationError[]): TranscriptAnalysis | undefined {
  if (!isPlainObject(raw)) {
    errors.push({
      field,
      message: "must be an object with baselinePattern/candidatePattern/repeatedWork/helperCandidates/wastedSteps",
    });
    return undefined;
  }
  let valid = true;
  if (!isNonEmptyString(raw.baselinePattern, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({ field: `${field}.baselinePattern`, message: `must be a non-blank string up to ${MAX_SHORT_FIELD_LENGTH} chars` });
    valid = false;
  }
  if (!isNonEmptyString(raw.candidatePattern, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({ field: `${field}.candidatePattern`, message: `must be a non-blank string up to ${MAX_SHORT_FIELD_LENGTH} chars` });
    valid = false;
  }
  const repeatedWork = validateStringList(raw.repeatedWork, `${field}.repeatedWork`, errors);
  const helperCandidates = validateStringList(raw.helperCandidates, `${field}.helperCandidates`, errors);
  const wastedSteps = validateStringList(raw.wastedSteps, `${field}.wastedSteps`, errors);
  if (repeatedWork === undefined || helperCandidates === undefined || wastedSteps === undefined) valid = false;
  if (!valid) return undefined;
  return {
    baselinePattern: (raw.baselinePattern as string).trim(),
    candidatePattern: (raw.candidatePattern as string).trim(),
    repeatedWork: repeatedWork!,
    helperCandidates: helperCandidates!,
    wastedSteps: wastedSteps!,
  };
}

/**
 * Validates the OPTIONAL `evaluationEvidence` group (amendment #4). Absent
 * (`raw === undefined`) is valid and returns `undefined` without pushing
 * any error — the group is optional as a whole. Once supplied, `iteration`
 * is required; every other sub-shape (`triggerTrials`, `executionMetrics`,
 * `humanReview`, `blindComparison`, `transcriptAnalysis`) is independently
 * optional but, when present, validated in full.
 */
function validateEvaluationEvidence(
  raw: unknown,
  pairedCases: TriggerCase[] | undefined,
  errors: EvaluationValidationError[],
): EvaluationEvidence | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    errors.push({ field: "evaluationEvidence", message: "must be an object" });
    return undefined;
  }

  let valid = true;

  if (!(typeof raw.iteration === "number" && Number.isInteger(raw.iteration) && raw.iteration >= 1)) {
    errors.push({ field: "evaluationEvidence.iteration", message: "must be a positive integer" });
    valid = false;
  }

  let previousEvaluationId: string | undefined;
  if (raw.previousEvaluationId !== undefined) {
    if (!isNonEmptyString(raw.previousEvaluationId, MAX_SHORT_FIELD_LENGTH)) {
      errors.push({
        field: "evaluationEvidence.previousEvaluationId",
        message: `must be a non-blank string up to ${MAX_SHORT_FIELD_LENGTH} chars`,
      });
      valid = false;
    } else {
      previousEvaluationId = raw.previousEvaluationId.trim();
    }
  }

  let triggerTrials: TriggerTrialSummary[] | undefined;
  if (raw.triggerTrials !== undefined) {
    if (!Array.isArray(raw.triggerTrials) || raw.triggerTrials.length > MAX_TRIGGER_TRIALS) {
      errors.push({
        field: "evaluationEvidence.triggerTrials",
        message: `must be an array of up to ${MAX_TRIGGER_TRIALS} trigger trial summaries`,
      });
      valid = false;
    } else {
      const trials: TriggerTrialSummary[] = [];
      let trialsValid = true;
      raw.triggerTrials.forEach((item, index) => {
        const parsed = validateTriggerTrial(item, `evaluationEvidence.triggerTrials[${index}]`, pairedCases, errors);
        if (parsed) trials.push(parsed);
        else trialsValid = false;
      });
      if (trialsValid) triggerTrials = trials;
      else valid = false;
    }
  }

  let executionMetrics: { baseline: ExecutionMetrics; candidate: ExecutionMetrics } | undefined;
  if (raw.executionMetrics !== undefined) {
    const parsed = validateExecutionMetrics(raw.executionMetrics, "evaluationEvidence.executionMetrics", errors);
    if (parsed) executionMetrics = parsed;
    else valid = false;
  }

  let humanReview: HumanReview | undefined;
  if (raw.humanReview !== undefined) {
    const parsed = validateHumanReview(raw.humanReview, "evaluationEvidence.humanReview", errors);
    if (parsed) humanReview = parsed;
    else valid = false;
  }

  let blindComparison: BlindComparison | undefined;
  if (raw.blindComparison !== undefined) {
    const parsed = validateBlindComparison(raw.blindComparison, "evaluationEvidence.blindComparison", errors);
    if (parsed) blindComparison = parsed;
    else valid = false;
  }

  let transcriptAnalysis: TranscriptAnalysis | undefined;
  if (raw.transcriptAnalysis !== undefined) {
    const parsed = validateTranscriptAnalysis(raw.transcriptAnalysis, "evaluationEvidence.transcriptAnalysis", errors);
    if (parsed) transcriptAnalysis = parsed;
    else valid = false;
  }

  if (!valid) return undefined;

  const evidence: EvaluationEvidence = { iteration: raw.iteration as number };
  if (previousEvaluationId !== undefined) evidence.previousEvaluationId = previousEvaluationId;
  if (triggerTrials !== undefined) evidence.triggerTrials = triggerTrials;
  if (executionMetrics !== undefined) evidence.executionMetrics = executionMetrics;
  if (humanReview !== undefined) evidence.humanReview = humanReview;
  if (blindComparison !== undefined) evidence.blindComparison = blindComparison;
  if (transcriptAnalysis !== undefined) evidence.transcriptAnalysis = transcriptAnalysis;
  return evidence;
}

/**
 * Validates a raw `coach_evaluate` payload against the frozen
 * `evaluation.schema.json` shape plus the stricter invariants documented on
 * this module: tally correctness, arm pairing, and the REQUIRED
 * transcript-reference / behavior-change inputs (amendment #3). Every
 * violation across every field is collected before returning — never just
 * the first. On success, `value.recommendation` is always the output of
 * {@link computeRecommendation}; any `recommendation`-shaped data present in
 * the raw input is ignored (`EvaluationInput` doesn't even accept one).
 */
export function validateEvaluation(input: EvaluationInput): EvaluationValidationResult {
  const errors: EvaluationValidationError[] = [];

  if (!isNonEmptyString(input.proposalId, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({
      field: "proposalId",
      message: `must be a non-empty string up to ${MAX_SHORT_FIELD_LENGTH} chars`,
    });
  }

  if (!isNonEmptyString(input.runId, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({ field: "runId", message: `must be a non-empty string up to ${MAX_SHORT_FIELD_LENGTH} chars` });
  }

  if (!isNonEmptyString(input.subject, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({ field: "subject", message: `must be a non-empty string up to ${MAX_SHORT_FIELD_LENGTH} chars` });
  }

  const baseline = validateArm(input.baseline, "baseline", errors);
  const candidate = validateArm(input.candidate, "candidate", errors);

  if (baseline && candidate) {
    validateArmPairing(baseline, candidate, errors);
  }

  const baselineTranscripts = validateTranscripts(
    input.baselineTranscripts,
    "baselineTranscripts",
    baseline?.triggerCases.length,
    errors,
  );
  const candidateTranscripts = validateTranscripts(
    input.candidateTranscripts,
    "candidateTranscripts",
    candidate?.triggerCases.length,
    errors,
  );

  const behaviorChange = validateBehaviorChange(input.behaviorChange, errors);

  const pairedCases = baseline && candidate ? baseline.triggerCases : undefined;
  const evaluationEvidence = validateEvaluationEvidence(input.evaluationEvidence, pairedCases, errors);
  const contentGateDocuments = validateContentGateDocuments(input.contentGateDocuments, errors);
  const sealedCandidateBinding = validateSealedCandidateBinding(
    input.sealedCandidateBinding,
    contentGateDocuments !== undefined,
    errors,
  );

  if (errors.length > 0) return { ok: false, errors };

  const recommendationResult = computeRecommendation(baseline!, candidate!, evaluationEvidence, contentGateDocuments);

  const value: CoachEvaluation = {
    runId: (input.runId as string).trim(),
    subject: (input.subject as string).trim(),
    baseline: baseline!,
    candidate: candidate!,
    recommendation: recommendationResult.recommendation,
  };

  return {
    ok: true,
    value,
    proposalId: (input.proposalId as string).trim(),
    baselineTranscripts: baselineTranscripts!,
    candidateTranscripts: candidateTranscripts!,
    behaviorChange: behaviorChange!,
    ...(evaluationEvidence !== undefined ? { evaluationEvidence } : {}),
    ...(contentGateDocuments !== undefined ? { contentGateDocuments } : {}),
    ...(sealedCandidateBinding !== undefined ? { sealedCandidateBinding } : {}),
  };
}

/**
 * Aggregates ONLY `split: "held_out"` trigger trials into one correctness
 * ratio per arm — `"train"` trials informed candidate construction and are
 * excluded, mirroring a held-out test set. Per trial, "correct" means the
 * arm's outcome matched `expectedTrigger` across its `runs` repetitions:
 * `expectedTrigger` true counts `*TriggerCount` toward correctness, false
 * counts `runs - *TriggerCount`. Returns `undefined` when no evidence, or
 * no held-out trials, is supplied — the reject rule and the decision
 * report both treat that as "nothing to compare".
 */
export function summarizeHeldOutTrials(evidence: EvaluationEvidence | undefined): HeldOutScoreSummary | undefined {
  const heldOut = evidence?.triggerTrials?.filter((trial) => trial.split === "held_out") ?? [];
  if (heldOut.length === 0) return undefined;

  let baselineCorrect = 0;
  let candidateCorrect = 0;
  let totalRuns = 0;
  for (const trial of heldOut) {
    baselineCorrect += trial.expectedTrigger ? trial.baselineTriggerCount : trial.runs - trial.baselineTriggerCount;
    candidateCorrect += trial.expectedTrigger ? trial.candidateTriggerCount : trial.runs - trial.candidateTriggerCount;
    totalRuns += trial.runs;
  }
  if (totalRuns === 0) return undefined;

  return {
    baselineScore: baselineCorrect / totalRuns,
    candidateScore: candidateCorrect / totalRuns,
    totalRuns,
  };
}

interface ContentGateResult {
  contentGate: "ran" | "not_applicable" | "unavailable";
  contentGateDetail?: string;
  regressions: ClaimDiffFinding[];
}

/**
 * Runs the prohibition-loss content gate over `documents` (before/after
 * full skill text), via `extractClaims`/`diffClaimLedgers`
 * (`claim-ledger.ts`/`claim-diff.ts`). This is the doctrine this whole
 * port exists to enforce: a check that cannot run MUST say so
 * (`"not_applicable"`/`"unavailable"`), never silently pass as if it ran
 * clean — a component reporting success for work it did not perform is
 * exactly the disease this project was built to close (see
 * `precondition.ts`'s fail-visible pattern and `decision-report.ts`'s "never
 * silent about being blind"). `extractClaims`/`diffClaimLedgers` are
 * deterministic and dependency-free like every other check in this
 * package and are not documented to throw, but this still wraps them:
 * an unexpected internal failure degrades to a visible `"unavailable"`
 * finding rather than propagating an exception through
 * `computeRecommendation` (which every existing caller — including
 * `validateEvaluation` — depends on never throwing).
 */
function runContentGate(documents: ContentGateDocuments | undefined): ContentGateResult {
  if (!documents) return { contentGate: "not_applicable", regressions: [] };

  try {
    const beforeLedger = extractClaims(documents.before);
    const afterLedger = extractClaims(documents.after);
    const findings = diffClaimLedgers(beforeLedger, afterLedger);
    const regressions = findings.filter((finding) => finding.level === "error");
    return { contentGate: "ran", regressions };
  } catch (err) {
    return {
      contentGate: "unavailable",
      contentGateDetail: `claim extraction/diffing failed: ${err instanceof Error ? err.message : "unknown error"}`,
      regressions: [],
    };
  }
}

/**
 * Deterministic recommendation from a paired baseline/candidate arm, plus
 * OPTIONAL evaluation evidence (amendment #4) and OPTIONAL before/after
 * document text for the content gate. Assumes the caller
 * (`validateEvaluation`, or a test constructing arms directly) already
 * guarantees the two arms share the same case sequence; this function
 * compares strictly by index.
 *
 * Precedence (first match wins, REJECT beats everything) — the eight-branch
 * precedence this engine executes, kept in sync with the **Scoring**
 * section of `TECHNICAL.md`:
 *  1. `documents` supplied and the content gate finds any error-level claim
 *     diff (including removed, weakened, or polarity-flipped prohibitions)
 *     -> REJECT, `prohibition_regression`.
 *     Ranked FIRST, above even `near_miss_regression`: `computeRecommendation`
 *     reads only `TriggerCase.outcome` and evidence aggregates — it measures
 *     ROUTING, not content — so a revision that keeps every trigger outcome
 *     identical while silently deleting a safety prohibition from the body
 *     passed every other check below and could score PROMOTE. A routing
 *     regression (near_miss/boundary below) is a DEGRADED skill; a lost
 *     prohibition is a SILENTLY UNSAFE one — worse, and undetectable by any
 *     of the trigger-case-only checks that follow. When `documents` is
 *     absent (the ordinary case for every evaluation before this gate
 *     existed) this branch never fires and precedence 2-8 below run exactly
 *     as they always have.
 *  2. Any `near_miss` case that passed in baseline (correctly did not
 *     trigger) but fails in candidate (wrongly triggers) -> REJECT.
 *  3. Any `boundary` case that passed in baseline but fails in candidate
 *     (a real contract edge regressed) -> REJECT.
 *  4. Held-out trigger trials supplied (evidence) and the candidate's
 *     held-out correctness score is lower than baseline's -> REJECT.
 *  5. A blind comparison is supplied (evidence) and its `winner` is
 *     `"baseline"` -> NEEDS_REVISION (a human preferred the baseline's
 *     actual output, even if the trigger cases below look like an
 *     improvement — this can downgrade what would otherwise be a PROMOTE).
 *  6. At least one `positive` case failed in baseline but passes in
 *     candidate (i.e. branch 7 below would otherwise PROMOTE), but the
 *     paired trigger-case set (up to the same `pairCount` every branch
 *     above reads) contains no `near_miss` case, no `boundary` case, or
 *     neither -> NEEDS_REVISION, `insufficient_case_coverage`. Closes the
 *     `positive-negative-boundary-evaluation` promotion gate
 *     (`references/promotion-policy.json`): a revision that only ever
 *     supplies positive cases can regress a near-miss or a contract
 *     boundary and this engine would have no paired case to even notice —
 *     coverage of all three kinds is required before a PROMOTE is
 *     reviewable. Checked ONLY on the path that would otherwise PROMOTE;
 *     an inert candidate (branch 8) never reaches this check, and branches
 *     1-5 above are entirely unaffected by case coverage.
 *  7. No regressions, adequate case coverage, and at least one `positive`
 *     case that failed in baseline now passes in the candidate -> PROMOTE.
 *  8. Otherwise -> NEEDS_REVISION (the candidate changed nothing).
 *
 * Every returned `RecommendationResult` always carries `contentGate`
 * (`"ran"` | `"not_applicable"` | `"unavailable"`, plus `contentGateDetail`
 * when `"unavailable"`) regardless of which branch above decided the
 * recommendation — the gate's own run status is never omitted just
 * because a different rule ended up driving the verdict.
 */
export function computeRecommendation(
  baseline: EvaluationArm,
  candidate: EvaluationArm,
  evidence?: EvaluationEvidence,
  documents?: ContentGateDocuments,
): RecommendationResult {
  const gate = runContentGate(documents);
  const gateFields: Pick<RecommendationResult, "contentGate" | "contentGateDetail"> =
    gate.contentGateDetail !== undefined ? { contentGate: gate.contentGate, contentGateDetail: gate.contentGateDetail } : { contentGate: gate.contentGate };

  if (gate.regressions.length > 0) {
    const worst = gate.regressions[0]!;
    const description =
      worst.code === "PROHIBITION_REMOVED"
        ? "removed"
        : worst.code === "PROHIBITION_WEAKENED"
          ? "weakened"
          : "flipped from a prohibition to a prescription";
    return {
      recommendation: "REJECT",
      rule: "prohibition_regression",
      reason: `Rejected: a prohibition was ${description} in §${worst.section} — ${worst.message}`,
      ...gateFields,
    };
  }

  const pairCount = Math.min(baseline.triggerCases.length, candidate.triggerCases.length);

  for (let i = 0; i < pairCount; i++) {
    const baselineCase = baseline.triggerCases[i]!;
    const candidateCase = candidate.triggerCases[i]!;
    if (baselineCase.kind === "near_miss" && baselineCase.outcome === "pass" && candidateCase.outcome === "fail") {
      return {
        recommendation: "REJECT",
        rule: "near_miss_regression",
        reason: `Rejected: the near-miss case "${baselineCase.description}" wrongly triggers with the candidate.`,
        ...gateFields,
      };
    }
  }

  for (let i = 0; i < pairCount; i++) {
    const baselineCase = baseline.triggerCases[i]!;
    const candidateCase = candidate.triggerCases[i]!;
    if (baselineCase.kind === "boundary" && baselineCase.outcome === "pass" && candidateCase.outcome === "fail") {
      return {
        recommendation: "REJECT",
        rule: "boundary_regression",
        reason: `Rejected: the boundary case "${baselineCase.description}" regressed from passing to failing with the candidate.`,
        ...gateFields,
      };
    }
  }

  const heldOutScore = summarizeHeldOutTrials(evidence);
  if (heldOutScore && heldOutScore.candidateScore < heldOutScore.baselineScore) {
    return {
      recommendation: "REJECT",
      rule: "held_out_regression",
      reason: `Rejected: held-out trigger trials show the candidate is less correct than baseline (candidate ${Math.round(heldOutScore.candidateScore * 100)}% vs baseline ${Math.round(heldOutScore.baselineScore * 100)}%, ${heldOutScore.totalRuns} runs).`,
      ...gateFields,
    };
  }

  if (evidence?.blindComparison && evidence.blindComparison.winner === "baseline") {
    return {
      recommendation: "NEEDS_REVISION",
      rule: "blind_baseline_preference",
      reason: `Needs revision: a blind comparison preferred the baseline's actual output over the candidate's — ${evidence.blindComparison.reasoning}`,
      ...gateFields,
    };
  }

  const improvedPositives: string[] = [];
  for (let i = 0; i < pairCount; i++) {
    const baselineCase = baseline.triggerCases[i]!;
    const candidateCase = candidate.triggerCases[i]!;
    if (baselineCase.kind === "positive" && baselineCase.outcome === "fail" && candidateCase.outcome === "pass") {
      improvedPositives.push(baselineCase.description);
    }
  }

  if (improvedPositives.length > 0) {
    let hasNearMiss = false;
    let hasBoundary = false;
    for (let i = 0; i < pairCount; i++) {
      const baselineCase = baseline.triggerCases[i]!;
      if (baselineCase.kind === "near_miss") hasNearMiss = true;
      if (baselineCase.kind === "boundary") hasBoundary = true;
    }
    if (!hasNearMiss || !hasBoundary) {
      const missingKinds = [!hasNearMiss ? "no near_miss case" : undefined, !hasBoundary ? "no boundary case" : undefined].filter(
        (kind): kind is string => kind !== undefined,
      );
      return {
        recommendation: "NEEDS_REVISION",
        rule: "insufficient_case_coverage",
        reason: `Needs revision: the candidate improved ${improvedPositives.length} positive case${
          improvedPositives.length === 1 ? "" : "s"
        }, but the trigger-case set has ${missingKinds.join(" and ")} — a promotion needs coverage of both near_miss and boundary cases to be reviewable.`,
        ...gateFields,
      };
    }
    return {
      recommendation: "PROMOTE",
      rule: "positive_improvement",
      reason: `Promoted: the candidate fixed ${improvedPositives.length} positive case${
        improvedPositives.length === 1 ? "" : "s"
      } the baseline failed (e.g. "${improvedPositives[0]}").`,
      ...gateFields,
    };
  }

  return {
    recommendation: "NEEDS_REVISION" as EvaluationRecommendation,
    rule: "inert_candidate",
    reason: "Needs revision: the candidate changed nothing — no positive case that failed in baseline now passes.",
    ...gateFields,
  };
}
