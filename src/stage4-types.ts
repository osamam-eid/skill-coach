// Stage 4 shared contract — publication detection and canary monitoring.
// The ONLY cross-slice interface for Stage 4; slices import types from here
// and from Stage 1-3 modules, never from each other's implementation files.
// Pure types only: no runtime imports, no I/O.

import type { GrantRequest } from "./types";
import type { StoredProposalRecord } from "./stage2-types";
import type { StoredEvaluationRecord } from "./stage3-types";

// ---------------------------------------------------------------------------
// Publication detection (src/publication.ts — slice A)
// ---------------------------------------------------------------------------

/** A grant that finished its one allowed attempt successfully. */
export interface FinalizedGrant {
  request: GrantRequest;
  finalizedAt: string;
}

/**
 * Deterministic publication event: finalized-success grant whose proposalId
 * matches a draft proposal whose LATEST evaluation recommends PROMOTE.
 * Grants without proposalId never publish (exact linking only).
 */
export interface PublicationEvent {
  proposalId: string;
  evaluationId: string;
  /** Sealed candidate hash from the evaluation's run, when recorded. */
  combinedHash: string | null;
  /** Skill/artifact display name from the proposal subject. */
  subject: string;
  targetPaths: string[];
}

/** Policy constant source: promotion-policy.json canaryQualifyingUses. */
export interface CanaryPolicy {
  canaryQualifyingUses: number;
}

// ---------------------------------------------------------------------------
// Canary store (canaries.jsonl — slice A). Two line kinds, append-only.
// ---------------------------------------------------------------------------

export interface CanaryOpenedLine {
  kind: "canary_opened";
  canaryId: string;
  recordedAt: string;
  proposalId: string;
  evaluationId: string;
  combinedHash: string | null;
  subject: string;
  targetPaths: string[];
  requiredUses: number;
}

export interface CanaryUseLine {
  kind: "canary_use";
  useId: string;
  canaryId: string;
  recordedAt: string;
  /** Plain-language: what situation triggered the skill. 1-2000, non-blank. */
  situation: string;
  outcome: "ok" | "regression";
  /** REQUIRED, non-blank, unique per canary. */
  transcriptRef: string;
  /** REQUIRED when outcome === "regression": plain-language what went wrong. */
  regressionEvidence?: string;
}

export type CanaryLine = CanaryOpenedLine | CanaryUseLine;

/** Recomputed from the log on every read; never stored. */
export type CanaryStatus = "open" | "passed" | "regression_pending";

export interface CanarySnapshot {
  canaryId: string;
  proposalId: string;
  subject: string;
  openedAt: string;
  requiredUses: number;
  okUses: number;
  uses: CanaryUseLine[];
  status: CanaryStatus;
}

// ---------------------------------------------------------------------------
// Use recording input (coach_canary tool — slice B validates via slice A fn)
// ---------------------------------------------------------------------------

export interface CanaryUseInput {
  canaryId?: unknown;
  situation?: unknown;
  outcome?: unknown;
  transcriptRef?: unknown;
  regressionEvidence?: unknown;
}

export interface CanaryValidationError {
  field: string;
  message: string;
}

export type RecordCanaryUseResult =
  | { ok: true; use: CanaryUseLine; snapshot: CanarySnapshot; rollbackDraft: RollbackDraft | null }
  | { ok: false; errors: CanaryValidationError[] };

// ---------------------------------------------------------------------------
// Rollback draft (assembled on regression; filed via existing Stage 2 store)
// ---------------------------------------------------------------------------

/**
 * Everything needed to append a rollback StoredProposalRecord through the
 * EXISTING proposal store plus render it through decision-report. The
 * assembler builds the pieces; persistence and display stay in the existing
 * pipelines. risk.breakingChange is ALWAYS true (reverses an approved
 * publication) so the explicit-confirmation gate always fires.
 */
export interface RollbackDraft {
  record: StoredProposalRecord;
  /** Plain-language summary line for immediate display. */
  summary: string;
}

export type { GrantRequest, StoredProposalRecord, StoredEvaluationRecord };
