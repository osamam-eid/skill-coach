// Stage 3 shared contract — candidate evaluation engine, run workspaces, and
// the plain-language Human Decision Report (amendment #3). This file is the
// ONLY cross-slice interface for Stage 3 implementation; slices import types
// from here and from Stage 1/2 modules, never from each other's
// implementation files. Pure types only: no runtime imports, no I/O.

import type { RiskAssessment, StoredProposalRecord, UsefulnessReport } from "./stage2-types";

// ---------------------------------------------------------------------------
// Evaluation records (src/evaluation.ts — slice A)
// Mirrors schemas/evaluation.schema.json exactly; the schema stays frozen.
// ---------------------------------------------------------------------------

export type TriggerCaseKind = "positive" | "near_miss" | "boundary";
export type TriggerCaseOutcome = "pass" | "fail";
export type EvaluationRecommendation = "PROMOTE" | "REJECT" | "NEEDS_REVISION";

export interface TriggerCase {
  kind: TriggerCaseKind;
  /** Short, non-sensitive statement of the case exercised. 1-200 chars. */
  description: string;
  outcome: TriggerCaseOutcome;
}

export interface EvaluationArm {
  label: "baseline" | "candidate";
  /** 1-64 cases; passCount/failCount MUST equal the tally of triggerCases. */
  triggerCases: TriggerCase[];
  passCount: number;
  failCount: number;
}

/** The frozen-schema shape. `recommendation` is ALWAYS recomputed by the
 * engine from the arms; a supplied value is ignored. */
export interface CoachEvaluation {
  runId: string;
  subject: string;
  baseline: EvaluationArm;
  candidate: EvaluationArm;
  recommendation: EvaluationRecommendation;
}

/** Plain-language old-vs-new behavior (amendment #3, REQUIRED input). */
export interface BehaviorChange {
  /** What the agent does today without the skill. 1-2000 chars, non-blank. */
  before: string;
  /** What it will do with the skill. 1-2000 chars, non-blank. */
  after: string;
}

/** Iteration split for a repeated trigger trial: `"train"` cases informed
 * candidate construction; `"held_out"` cases were never used to shape the
 * candidate and are the only cases `computeRecommendation` trusts for the
 * held-out-regression check. */
export type EvaluationSplit = "train" | "held_out";
export type ReviewPreference = "baseline" | "candidate" | "tie";
export type BlindComparisonWinner = "baseline" | "candidate" | "tie";

/** Repeated-run summary for one paired trigger case (amendment #4,
 * evaluation evidence). `caseIndex` indexes into the already-paired
 * `baseline.triggerCases`/`candidate.triggerCases` arrays (same order,
 * enforced by `validateArmPairing`). `expectedTrigger` is what the case is
 * supposed to do (true for a `positive` case, false for a `near_miss`
 * case); `baselineTriggerCount`/`candidateTriggerCount` count how many of
 * `runs` repeated trials actually triggered in each arm, 0-`runs`. */
export interface TriggerTrialSummary {
  caseIndex: number;
  split: EvaluationSplit;
  /** Repeated trials per arm for this case; >= 3. */
  runs: number;
  expectedTrigger: boolean;
  baselineTriggerCount: number;
  candidateTriggerCount: number;
}

/** Nonnegative-integer execution cost for one arm's run. */
export interface ExecutionMetrics {
  durationMs: number;
  totalTokens: number;
  totalToolCalls: number;
  errors: number;
}

export interface HumanReview {
  reviewRef: string;
  preference: ReviewPreference;
  rationale: string;
}

export interface BlindComparison {
  comparisonRef: string;
  winner: BlindComparisonWinner;
  reasoning: string;
}

export interface TranscriptAnalysis {
  baselinePattern: string;
  candidatePattern: string;
  repeatedWork: string[];
  helperCandidates: string[];
  wastedSteps: string[];
}

/** Optional deepened evaluation evidence (amendment #4). Every field below
 * `iteration` is independently optional — absent evidence, or an evidence
 * object supplying only `iteration`, is fully valid; `validateEvaluation`
 * never requires this group. When supplied, every sub-shape is validated
 * in full (field-specific errors, fail closed) before persistence. */
export interface EvaluationEvidence {
  /** Which correction-cycle pass this evaluation belongs to; >= 1. */
  iteration: number;
  previousEvaluationId?: string;
  /** Repeated-run trigger summaries, keyed to paired case indexes. */
  triggerTrials?: TriggerTrialSummary[];
  executionMetrics?: { baseline: ExecutionMetrics; candidate: ExecutionMetrics };
  humanReview?: HumanReview;
  blindComparison?: BlindComparison;
  transcriptAnalysis?: TranscriptAnalysis;
}

/** Aggregated held-out-only trigger-trial correctness, shared by
 * `computeRecommendation`'s reject rule and the decision report's
 * plain-language score line — one source of truth for the number. */
export interface HeldOutScoreSummary {
  baselineScore: number;
  candidateScore: number;
  totalRuns: number;
}

/** Optional before/after authored documents evaluated by the content gate. */
export interface ContentGateDocuments {
  before: string;
  after: string;
}

/**
 * OPTIONAL, caller-supplied binding of `ContentGateDocuments.after` to an
 * exact file inside a sealed `run-workspace.ts` run — the amendment #5
 * (Defect 1) fix for "a clean before/after pair can be evaluated while the
 * actual proposal-linked mutation changes different content." Supplying
 * this proves (never merely claims) that `after` is byte-identical to the
 * sealed candidate bytes at `candidateRelPath` at evaluation time — see
 * `run-workspace.ts#verifySealedCandidateContent`, the only function
 * trusted to perform that proof (always re-reads sealed metadata fresh by
 * `runId`, never a caller-supplied hash). Requires `contentGateDocuments`
 * to also be present — there is nothing to bind without an after-document.
 * Evaluations that omit this field can still be recorded and can still
 * PROMOTE, but `guard.ts#verifyProposalContentBinding` refuses to mint a
 * publication-authorizing grant for them (unprovable, fail closed) once a
 * host wires content-binding verification — see that function's doc.
 */
export interface SealedCandidateBinding {
  /** `run-workspace.ts` sealed run id. */
  runId: string;
  /** Path relative to that run's `candidate/` directory, e.g. `"SKILL.md"`. */
  candidateRelPath: string;
}

/** Immutable proof `runCoachEvaluate` persists once `SealedCandidateBinding`
 * verifies against the authoritative sealed run — `fileHash`/`combinedHash`
 * come from `run-workspace.ts#verifySealedCandidateContent`'s return value,
 * never from the caller. This, not the raw `after` text, is what
 * `guard.ts#verifyProposalContentBinding` trusts at grant-mint time. */
export interface SealedCandidateProof {
  runId: string;
  candidateRelPath: string;
  /** sha256 of the sealed candidate file's bytes at `candidateRelPath` (also `after`'s hash, proven equal). */
  fileHash: string;
  /** The sealed run's combined hash, carried onto `PublicationEvent.combinedHash` once a grant mutation is proven to match. */
  combinedHash: string;
}

/** Raw input accepted by the coach_evaluate tool before validation. */
export interface EvaluationInput {
  proposalId?: unknown;
  runId?: unknown;
  subject?: unknown;
  baseline?: unknown;
  candidate?: unknown;
  /** REQUIRED: one non-blank transcript/run-artifact ref per trigger case,
   * per arm, in case order. Count mismatch or blank ref => refusal. */
  baselineTranscripts?: unknown;
  candidateTranscripts?: unknown;
  /** REQUIRED plain-language behavior change (amendment #3). */
  behaviorChange?: unknown;
  /** OPTIONAL deepened evaluation evidence (amendment #4). Absent entirely
   * is fully valid; see `EvaluationEvidence`. */
  evaluationEvidence?: unknown;
  /** OPTIONAL authored before/after documents for the deterministic content gate. */
  contentGateDocuments?: unknown;
  /** OPTIONAL proof-of-binding for `contentGateDocuments.after` — see `SealedCandidateBinding`. */
  sealedCandidateBinding?: unknown;
}

export interface EvaluationValidationError {
  field: string;
  message: string;
}

export type EvaluationValidationResult =
  | {
      ok: true;
      value: CoachEvaluation;
      proposalId: string;
      baselineTranscripts: string[];
      candidateTranscripts: string[];
      behaviorChange: BehaviorChange;
      /** Present only when the raw input supplied `evaluationEvidence`. */
      evaluationEvidence?: EvaluationEvidence;
      /** Present only when the raw input supplied valid content-gate documents. */
      contentGateDocuments?: ContentGateDocuments;
      /** Present only when the raw input supplied a valid `sealedCandidateBinding` (shape-checked here; the actual proof against the sealed run happens in `runCoachEvaluate`). */
      sealedCandidateBinding?: SealedCandidateBinding;
    }
  | { ok: false; errors: EvaluationValidationError[] };

/** Deterministic verdict + the single rule that drove it, for display. */
export interface RecommendationResult {
  recommendation: EvaluationRecommendation;
  /** e.g. "prohibition_regression", "near_miss_regression",
   * "boundary_regression", "held_out_regression",
   * "blind_baseline_preference", "insufficient_case_coverage",
   * "positive_improvement", "inert_candidate". */
  rule: string;
  /** Display-safe one-line reason in plain language. */
  reason: string;
  /**
   * Fail-visible status of the `contentGateDocuments`-driven content gate in
   * `computeRecommendation`: `"ran"` — before/after text was supplied and
   * the diff completed; `"not_applicable"` — no documents were supplied
   * (the ordinary case before this gate); `"unavailable"` — documents were
   * supplied but claim extraction/diffing failed internally (see
   * `contentGateDetail`). OPTIONAL on the type only for backward
   * compatibility with pre-gate `RecommendationResult` literals hand-built
   * in existing tests/fixtures; every result `computeRecommendation` itself
   * returns always sets it — it is never silently omitted from a live
   * computation. A gate that cannot run MUST say so, not render as a clean
   * check by omission.
   */
  contentGate?: "ran" | "not_applicable" | "unavailable";
  /** Present only when `contentGate === "unavailable"`: why extraction/diffing failed. */
  contentGateDetail?: string;
}

// ---------------------------------------------------------------------------
// Evaluation persistence (src/evaluation-store.ts — slice A)
// ---------------------------------------------------------------------------

export interface StoredEvaluationRecord {
  evaluationId: string;
  recordedAt: string;
  evaluation: CoachEvaluation;
  provenance: {
    proposalId: string;
    runId: string;
    engineVersion: string;
    /** Verbatim copies from the proposal record (amendments #1/#2 stay
     * visible at this gate). Null when the proposal predates them. */
    usefulness: UsefulnessReport | null;
    risk: RiskAssessment | null;
    /** One ref per trigger case, per arm, in case order. Never blank. */
    baselineTranscripts: string[];
    candidateTranscripts: string[];
    behaviorChange: BehaviorChange;
    /** Absent on records written before content-gate documents existed, or
     * when the evaluation did not supply them. */
    contentGateDocuments?: ContentGateDocuments;
    /** Absent unless `contentGateDocuments` was supplied AND bound via a
     * `sealedCandidateBinding` proven against a sealed run at write time
     * (Defect 1 fix — see `SealedCandidateProof`). Never present without
     * `contentGateDocuments` also present. This, not the raw `after` text,
     * is what `guard.ts#verifyProposalContentBinding` trusts. */
    sealedCandidate?: SealedCandidateProof;
    /** Absent on records written before amendment #4, or when the
     * evaluation was recorded without supplying evidence. */
    evaluationEvidence?: EvaluationEvidence;
  };
}

// ---------------------------------------------------------------------------
// Run workspaces (src/run-workspace.ts — slice B)
// ---------------------------------------------------------------------------

export type RunState = "open" | "sealed";

export interface RunHandle {
  runId: string;
  /** Absolute path of the run directory under <stateDir>/runs/<runId>/. */
  runDir: string;
  /** Absolute path of the candidate subdirectory. */
  candidateDir: string;
  state: RunState;
}

export interface SealResult {
  runId: string;
  /** Per-file sha256 of everything under candidate/, relative paths. */
  files: Record<string, string>;
  /** Combined hash binding the publication grant to evaluated bytes. */
  combinedHash: string;
  /** True when any candidate file is executable code (not SKILL.md/docs). */
  codeBearing: boolean;
}

/** New ledger request type constant for code-bearing sandbox approval.
 * Slice B defines the constant; the value is fixed here so slice C can
 * reference it without a runtime import. */
export const SANDBOX_EXECUTION_REQUEST_TYPE = "sandbox_execution" as const;

// ---------------------------------------------------------------------------
// Human Decision Report (src/decision-report.ts — slice C, amendment #3)
// ---------------------------------------------------------------------------

/** Everything the plain-language renderer needs. Pure formatter input; the
 * renderer adds NO new judgment and reads only already-gated data. */
export interface DecisionReportInput {
  proposal: StoredProposalRecord;
  evaluation: StoredEvaluationRecord | null;
  recommendation: RecommendationResult | null;
}

export type { RiskAssessment, StoredProposalRecord, UsefulnessReport };
