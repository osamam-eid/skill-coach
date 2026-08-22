// Append-only JSONL persistence for Stage 3 candidate evaluations.
//
// Owns exactly one concern: writing and reading already-validated
// `StoredEvaluationRecord` lines to/from `<stateDir>/evaluations.jsonl`
// with the same restrictive-permission discipline as `src/proposal-store.ts`
// (0700 directory, 0600 file) and the same fsync'd-append/parse-tolerant-read
// style as `src/ledger.ts`. Does not build evaluations, compute
// recommendations, or scan for secrets — that is `src/evaluation.ts` and the
// tool-handler layer; this module only persists what it is given and
// reconstructs what was persisted. Every line is append-only: nothing
// already on disk is ever rewritten.
//
// On read, the embedded `CoachEvaluation` and its required provenance
// (transcripts, behavior change) are re-validated structurally by feeding a
// reconstructed `EvaluationInput` back through `validateEvaluation` — the
// exact same gate applied before the record was ever written. A line that
// fails this re-validation is treated as malformed, never thrown for.
// `provenance.evaluationEvidence` (amendment #4) is OPTIONAL: passed
// through as-is (`undefined` on records written before the amendment, or
// when the evaluation was recorded without evidence) and re-validated the
// same way — its absence is never a parse failure.

import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { validateEvaluation } from "./evaluation";
import type { EvaluationInput, RiskAssessment, SealedCandidateProof, StoredEvaluationRecord, UsefulnessReport } from "./stage3-types";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
export const EVALUATIONS_FILE_NAME = "evaluations.jsonl";

/**
 * Hard cap on the number of lines `evaluations.jsonl` may hold. Mirrors
 * `proposal-store.ts#RETENTION_MAX_RECORDS`: appends past the limit throw
 * (fail closed) instead of silently rotating or dropping history —
 * evaluation provenance is evidence for a publication decision, never
 * disposable.
 */
export const RETENTION_MAX_RECORDS = 5000;

export type EvaluationStoreErrorCode = "retention_limit_reached" | "malformed_records_present";

/** Thrown for both expected control-flow failures (retention limit) and unexpected storage failures — always fail closed. */
export class EvaluationStoreError extends Error {
  readonly code?: EvaluationStoreErrorCode;
  readonly cause?: unknown;

  constructor(message: string, options?: { code?: EvaluationStoreErrorCode; cause?: unknown }) {
    super(message);
    this.name = "EvaluationStoreError";
    if (options?.code !== undefined) this.code = options.code;
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural validation of one `UsefulnessReport` — every field required, string fields typed, `codeRecommended` boolean. Mirrors `proposal-store.ts#isUsefulnessReport` exactly (amendments #1/#2 stay visible at this gate too). */
function isUsefulnessReport(value: unknown): value is UsefulnessReport {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.problemSolved === "string" &&
    typeof value.expectedBenefit === "string" &&
    typeof value.expectedUses === "string" &&
    typeof value.workReduction === "string" &&
    typeof value.codeRecommended === "boolean" &&
    typeof value.codeJustification === "string"
  );
}

function isGovernanceConflict(value: unknown): value is RiskAssessment["conflicts"][number] {
  return isPlainObject(value) && typeof value.artifact === "string" && typeof value.description === "string";
}

/** Structural validation of one `RiskAssessment` (amendment #2), re-displayed verbatim at the evaluation gate. */
function isRiskAssessment(value: unknown): value is RiskAssessment {
  if (!isPlainObject(value)) return false;
  return (
    Array.isArray(value.reviewedArtifacts) &&
    value.reviewedArtifacts.every((artifact) => typeof artifact === "string") &&
    Array.isArray(value.conflicts) &&
    value.conflicts.every(isGovernanceConflict) &&
    typeof value.breakingChange === "boolean" &&
    typeof value.mitigation === "string"
  );
}

/**
 * Structurally validates one parsed JSONL line against
 * `StoredEvaluationRecord`, re-deriving the embedded `evaluation` and its
 * required provenance fields by feeding a reconstructed `EvaluationInput`
 * through `validateEvaluation` — the same gate `coach_evaluate` applies
 * before the record is ever persisted (including tally correctness, arm
 * pairing, transcript counts, and non-blank `behaviorChange`). Returns
 * `undefined` for anything that doesn't match — the caller counts these as
 * malformed rather than throwing.
 */
function parseStoredEvaluationLine(parsed: unknown): StoredEvaluationRecord | undefined {
  if (!isPlainObject(parsed)) return undefined;
  if (typeof parsed.evaluationId !== "string" || parsed.evaluationId.trim().length === 0) return undefined;
  if (typeof parsed.recordedAt !== "string" || parsed.recordedAt.trim().length === 0) return undefined;
  if (!isPlainObject(parsed.evaluation)) return undefined;
  if (!isPlainObject(parsed.provenance)) return undefined;

  const provenance = parsed.provenance;
  if (typeof provenance.proposalId !== "string" || provenance.proposalId.trim().length === 0) return undefined;
  if (typeof provenance.runId !== "string" || provenance.runId.trim().length === 0) return undefined;
  if (typeof provenance.engineVersion !== "string" || provenance.engineVersion.trim().length === 0) return undefined;

  let usefulness: UsefulnessReport | null;
  if (provenance.usefulness === null) {
    usefulness = null;
  } else if (isUsefulnessReport(provenance.usefulness)) {
    usefulness = provenance.usefulness;
  } else {
    return undefined;
  }

  let risk: RiskAssessment | null;
  if (provenance.risk === null) {
    risk = null;
  } else if (isRiskAssessment(provenance.risk)) {
    risk = provenance.risk;
  } else {
    return undefined;
  }

  let sealedCandidate: SealedCandidateProof | undefined;
  if (provenance.sealedCandidate !== undefined) {
    const sc = provenance.sealedCandidate;
    if (
      !isPlainObject(sc) ||
      typeof sc.runId !== "string" || sc.runId.trim().length === 0 ||
      typeof sc.candidateRelPath !== "string" || sc.candidateRelPath.trim().length === 0 ||
      typeof sc.fileHash !== "string" || sc.fileHash.trim().length === 0 ||
      typeof sc.combinedHash !== "string" || sc.combinedHash.trim().length === 0
    ) {
      return undefined;
    }
    sealedCandidate = { runId: sc.runId, candidateRelPath: sc.candidateRelPath, fileHash: sc.fileHash, combinedHash: sc.combinedHash };
  }

  const evaluationInput: EvaluationInput = {
    proposalId: provenance.proposalId,
    runId: parsed.evaluation.runId,
    subject: parsed.evaluation.subject,
    baseline: parsed.evaluation.baseline,
    candidate: parsed.evaluation.candidate,
    baselineTranscripts: provenance.baselineTranscripts,
    candidateTranscripts: provenance.candidateTranscripts,
    behaviorChange: provenance.behaviorChange,
    evaluationEvidence: provenance.evaluationEvidence,
    contentGateDocuments: provenance.contentGateDocuments,
    ...(sealedCandidate !== undefined
      ? { sealedCandidateBinding: { runId: sealedCandidate.runId, candidateRelPath: sealedCandidate.candidateRelPath } }
      : {}),
  };

  const validated = validateEvaluation(evaluationInput);
  if (!validated.ok) return undefined;

  // `evaluation.runId` (validated above) and `provenance.runId` come from
  // the SAME parsed line but are copied independently — nothing before
  // this point checks they agree. A syntactically valid line could claim
  // two different run identities for "the run that was evaluated" vs. "the
  // run this evaluation's provenance is attributed to", which would let a
  // corrupt/forged record bind an evaluation's approval to a run it never
  // actually ran against. Reject rather than silently accepting whichever
  // one a caller happens to trust.
  if (provenance.runId.trim() !== validated.value.runId) return undefined;

  return {
    evaluationId: parsed.evaluationId,
    recordedAt: parsed.recordedAt,
    evaluation: validated.value,
    provenance: {
      proposalId: validated.proposalId,
      runId: provenance.runId,
      engineVersion: provenance.engineVersion,
      usefulness,
      risk,
      baselineTranscripts: validated.baselineTranscripts,
      candidateTranscripts: validated.candidateTranscripts,
      behaviorChange: validated.behaviorChange,
      ...(validated.evaluationEvidence !== undefined ? { evaluationEvidence: validated.evaluationEvidence } : {}),
      ...(validated.contentGateDocuments !== undefined ? { contentGateDocuments: validated.contentGateDocuments } : {}),
      ...(sealedCandidate !== undefined ? { sealedCandidate } : {}),
    },
  };
}

/** Ensures `<stateDir>` exists and is restricted to the owner (0700). Mirrors `proposal-store.ts#ensureStateDirSync` exactly. */
function ensureStateDirSync(stateDir: string): void {
  try {
    mkdirSync(stateDir, { recursive: true, mode: DIR_MODE });
    chmodSync(stateDir, DIR_MODE);
  } catch (err) {
    throw new EvaluationStoreError(
      `failed to prepare coach state directory "${stateDir}": ${(err as Error).message}`,
      { cause: err },
    );
  }
}

/**
 * Reads and validates every record in `<stateDir>/evaluations.jsonl`, in
 * append order. A missing file is empty history, not an error. An existing
 * file that cannot be read throws `EvaluationStoreError` — fail loud rather
 * than silently returning "no evaluations". Lines that fail to parse as
 * JSON or don't match the `StoredEvaluationRecord` shape are skipped and
 * counted in `malformedLineCount`, never thrown for.
 */
export function readEvaluationRecords(stateDir: string): {
  records: StoredEvaluationRecord[];
  malformedLineCount: number;
} {
  const filePath = join(stateDir, EVALUATIONS_FILE_NAME);
  if (!existsSync(filePath)) return { records: [], malformedLineCount: 0 };

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new EvaluationStoreError(`failed to read evaluations file "${filePath}": ${(err as Error).message}`, {
      cause: err,
    });
  }

  const lines = raw.split("\n").filter((line) => line.trim().length > 0);
  const records: StoredEvaluationRecord[] = [];
  let malformedLineCount = 0;

  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLineCount++;
      continue;
    }
    const record = parseStoredEvaluationLine(parsed);
    if (!record) {
      malformedLineCount++;
      continue;
    }
    records.push(record);
  }

  return { records, malformedLineCount };
}

/**
 * Appends one evaluation record to `<stateDir>/evaluations.jsonl`, fsync'd,
 * creating the directory (0700) and file (0600) as needed — mirrors
 * `proposal-store.ts#appendProposalRecord` exactly. Refuses to write past
 * `RETENTION_MAX_RECORDS` lines (fail closed; see that constant's doc).
 */
export function appendEvaluationRecord(stateDir: string, record: StoredEvaluationRecord): void {
  ensureStateDirSync(stateDir);
  const filePath = join(stateDir, EVALUATIONS_FILE_NAME);

  let existingLineCount = 0;
  if (existsSync(filePath)) {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch (err) {
      throw new EvaluationStoreError(`failed to read evaluations file "${filePath}": ${(err as Error).message}`, {
        cause: err,
      });
    }
    existingLineCount = raw.split("\n").filter((line) => line.trim().length > 0).length;
  }
  if (existingLineCount >= RETENTION_MAX_RECORDS) {
    throw new EvaluationStoreError(
      `evaluation retention limit reached (${RETENTION_MAX_RECORDS} records); archive or prune "${filePath}" first`,
      { code: "retention_limit_reached" },
    );
  }

  const line = `${JSON.stringify(record)}\n`;
  let fd: number;
  try {
    fd = openSync(filePath, "a", FILE_MODE);
  } catch (err) {
    throw new EvaluationStoreError(`failed to open evaluations file "${filePath}": ${(err as Error).message}`, {
      cause: err,
    });
  }
  try {
    writeSync(fd, line, null, "utf8");
    fsyncSync(fd);
  } catch (err) {
    throw new EvaluationStoreError(`failed to append to evaluations file "${filePath}": ${(err as Error).message}`, {
      cause: err,
    });
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(filePath, FILE_MODE);
  } catch (err) {
    throw new EvaluationStoreError(
      `failed to set permissions on evaluations file "${filePath}": ${(err as Error).message}`,
      { cause: err },
    );
  }
}

/**
 * Returns the most recently appended evaluation record for `proposalId`, or
 * `null` if none has ever been recorded — the read helper `/coach approve`
 * uses to enrich its publication-approval summary, and the trust anchor
 * `guard.ts#verifyProposalContentBinding` binds a proposal-linked mutation
 * against.
 *
 * Throws `EvaluationStoreError` (`malformed_records_present`) instead of
 * returning a record whenever `evaluations.jsonl` has ANY malformed line —
 * never silently. A malformed line could be the genuinely newest record
 * for exactly this `proposalId` (e.g. a crash mid-append truncated it);
 * `readEvaluationRecords` already drops that line to keep unrelated reads
 * working, but this "latest" lookup is a security-relevant trust anchor
 * (content-binding verification) — falling back to an older, valid record
 * for the same id would silently trust stale evaluation data instead of
 * refusing outright. Fail closed here, matching this file's other
 * `EvaluationStoreError` throws.
 */
export function latestEvaluationFor(proposalId: string, stateDir: string): StoredEvaluationRecord | null {
  const { records, malformedLineCount } = readEvaluationRecords(stateDir);
  if (malformedLineCount > 0) {
    throw new EvaluationStoreError(
      `evaluations.jsonl has ${malformedLineCount} malformed line(s) — cannot safely determine the newest evaluation for proposal "${proposalId}" (a dropped line could be a newer record for this exact proposal); refusing to trust a possibly-stale record`,
      { code: "malformed_records_present" },
    );
  }
  let latest: StoredEvaluationRecord | null = null;
  for (const record of records) {
    if (record.provenance.proposalId === proposalId) latest = record;
  }
  return latest;
}
