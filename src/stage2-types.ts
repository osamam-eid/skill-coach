// Stage 2 shared contract — evidence aggregation, evolution decision engine,
// and proposal persistence. This file is the ONLY cross-slice interface for
// Stage 2 implementation; slices import types from here and from Stage 1
// modules, never from each other's implementation files.
//
// Same discipline as Stage 1: pure types, no runtime imports beyond sibling
// type-only imports, no OMP/runtime access.

import type { StoredObservation } from "./observation";
import type { CoachProposal, ProposalState, ProposalUsefulness } from "./types";

// ---------------------------------------------------------------------------
// Evidence aggregation (src/evidence.ts — slice A)
// ---------------------------------------------------------------------------

/** Result of reading the append-only observations JSONL store. */
export interface ObservationReadResult {
  /** Successfully parsed, schema-valid records in file order. */
  records: StoredObservation[];
  /** Count of lines skipped because they failed to parse or validate. */
  malformedLineCount: number;
}

/**
 * A group of observations judged to concern the same subject/artifact family.
 * Groups are advisory: a wrong grouping yields a reviewable draft, never an
 * action.
 */
export interface EvidenceGroup {
  /** Deterministic id derived from the sorted member observation ids. */
  groupId: string;
  /** Normalized artifact/subject keys the group was formed around. */
  keys: string[];
  /** Member observation ids, in recorded order. */
  observationIds: string[];
  /** Distinct observation kinds present in the group. */
  kinds: string[];
  /**
   * Independent occurrence count: members with pairwise non-identical
   * evidenceRefs sets. Identical refs = same incident re-reported = 1.
   */
  independentOccurrences: number;
  /** Highest impact among members ("low" < "medium" < "high"). */
  maxImpact: "low" | "medium" | "high";
  /** True only when every member has a non-empty verification statement. */
  allVerified: boolean;
}

// ---------------------------------------------------------------------------
// Usefulness report (amendment, 2026-08-08) — required human-facing evidence
// ---------------------------------------------------------------------------

/**
 * Structured usefulness evaluation supplied by the session agent and shown
 * verbatim (post secret-scan) to the human in `/coach review`. The decision
 * engine refuses to emit usefulness USEFUL unless problemSolved and
 * workReduction are non-empty.
 */
export interface UsefulnessReport {
  /** The exact observed failure, delay, or risk the candidate addresses. */
  problemSolved: string;
  /** What measurably improves: correctness, speed, safety, repeatability. */
  expectedBenefit: string;
  /** Concrete future situations where it triggers, with credible frequency. */
  expectedUses: string;
  /** Manual work eliminated, and the no-skill baseline cost. */
  workReduction: string;
  /**
   * True only when the candidate contains a mechanical, repeatable sequence
   * where code removes reasoning variance. Judgment-only guidance is false.
   */
  codeRecommended: boolean;
  /** Why code is or is not recommended (always required). */
  codeJustification: string;
}
// ---------------------------------------------------------------------------
// Governance risk assessment (amendment, 2026-08-08 #2) — conflict gate
// ---------------------------------------------------------------------------

/** One identified conflict between the candidate and existing guidance. */
export interface GovernanceConflict {
  /** The existing rule, skill, or agent definition in conflict. */
  artifact: string;
  /** What the candidate would break, contradict, or override. */
  description: string;
}

/**
 * Explicit conflict review against existing governance (rules files, skills,
 * agent definitions), supplied by the session agent and rendered verbatim
 * (post secret-scan) to the human. The engine refuses to emit ANY actionable
 * proposal without one: a candidate that would break or override an existing
 * rule must never reach the human gate silently.
 */
export interface RiskAssessment {
  /**
   * Governance artifacts actually reviewed for conflict (rule names, skill
   * names, agent names). Empty = review not performed = assessment missing.
   */
  reviewedArtifacts: string[];
  /** Conflicts found; empty when the review found none. */
  conflicts: GovernanceConflict[];
  /**
   * True when the candidate intentionally changes the behavior of existing
   * guidance (supersede, retire, narrow, broaden) even without a hard
   * contradiction.
   */
  breakingChange: boolean;
  /**
   * Required (non-empty) whenever conflicts is non-empty or breakingChange
   * is true: how the conflict is resolved or why the override is justified.
   */
  mitigation: string;
}

// ---------------------------------------------------------------------------
// Decision engine (src/decision.ts — slice B)
// ---------------------------------------------------------------------------

/** The judgment fields the engine refuses to infer. */
export interface JudgmentInputs {
  /** procedure -> SKILL_PROPOSAL family; fact -> MEMORY_PROPOSAL. */
  shape?: "procedure" | "fact";
  /** task -> MEMORY_PROPOSAL; governance -> RULE_PROPOSAL. */
  scope?: "task" | "governance";
  /** Required for any decision that could reach usefulness USEFUL. */
  usefulness?: UsefulnessReport;
  /** Required for every actionable proposal state (amendment #2). */
  risk?: RiskAssessment;
}

/** Machine-readable constants loaded from references/promotion-policy.json. */
export interface PromotionPolicy {
  createEvidence: {
    independentVerifiedOccurrences: number;
    singleOccurrenceAllowedWhen: string;
  };
  /** The five gate names every promotion is expected to clear (`references/promotion-policy.json`). See `decision-report.ts#assessRequiredGates` for each gate's real, honest enforcement status. */
  requiredGates: readonly string[];
  /** The sixth, conditional gate — required only for code-bearing candidates (`run-workspace.ts#sealRun`'s `isDocOnlyRelPath` classification). */
  codeBearingAdditionalGate: string;
}

export type DecisionRefusalReason =
  | "missing_shape"
  | "missing_scope"
  | "missing_usefulness_report"
  | "missing_risk_assessment"
  | "missing_conflict_mitigation"
  | "secret_finding";

/** Outcome of decideGroup: either a full draft or an explicit refusal. */
export type DraftDecision =
  | {
      ok: true;
      proposal: CoachProposal;
      usefulness: UsefulnessReport | null;
      /** Risk assessment behind the draft; null only for non-actionable states. */
      risk: RiskAssessment | null;
      /** Which deterministic rule fired, for display and tests. */
      ruleApplied: string;
    }
  | {
      ok: false;
      refusal: DecisionRefusalReason;
      /** Display-safe explanation of what input is missing and why. */
      detail: string;
    };

// ---------------------------------------------------------------------------
// Proposal persistence (src/proposal-store.ts — slice A)
// ---------------------------------------------------------------------------

export type StoredProposalStatus = "draft" | "superseded";

/**
 * One appended line in proposals.jsonl. Append-only: a status change appends
 * a new record with the same proposalId and status "superseded" pointing at
 * the replacement; nothing is ever edited in place.
 */
export interface StoredProposalRecord {
  proposalId: string;
  recordedAt: string;
  status: StoredProposalStatus;
  /** Present on "superseded" records: the proposalId replacing this one. */
  supersededBy?: string;
  proposal: CoachProposal;
  usefulness: UsefulnessReport | null;
  risk: RiskAssessment | null;
  provenance: {
    groupId: string;
    observationIds: string[];
    policyVersion: number;
    engineVersion: string;
  };
}

// Convenience re-exports so slices B/C need only this module plus Stage 1
// public types.
export type { CoachProposal, ProposalState, ProposalUsefulness, StoredObservation };
