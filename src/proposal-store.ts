// Append-only JSONL persistence for Stage 2 evolution-proposal drafts.
//
// Owns exactly one concern: writing and reading already-validated
// `StoredProposalRecord` lines to/from `<stateDir>/proposals.jsonl` with
// the same restrictive-permission discipline as Stage 1's
// `src/coach-state.ts` (0700 directory, 0600 file) and the same
// fsync'd-append/parse-tolerant-read style as `src/ledger.ts`. Does not
// build proposals, decide states, or scan for secrets — that is
// `src/decision.ts` (slice B); this module only persists what it is given
// and reconstructs what was persisted. Status changes are modeled as new
// appended lines (`status: "superseded"`); nothing already on disk is ever
// rewritten, matching `StoredProposalRecord`'s doc contract in
// `stage2-types.ts`.

import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { validateProposal, type ProposalInput } from "./proposal";
import type { StoredProposalRecord, UsefulnessReport } from "./stage2-types";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
export const PROPOSALS_FILE_NAME = "proposals.jsonl";

/**
 * Hard cap on the number of lines `proposals.jsonl` may hold. Unlike
 * `version-store.ts`'s `maxRuns` (a `createVersionStore` option), the
 * append signature here is fixed by the Stage 2 cross-slice contract
 * (`appendProposalRecord(stateDir, record): void`, no options parameter),
 * so the bound is a fixed exported constant rather than a per-instance
 * setting. Mirrors version-store's policy shape: appends past the limit
 * throw (fail closed) instead of silently rotating or dropping history —
 * proposal provenance is a governance record, never disposable.
 */
export const RETENTION_MAX_RECORDS = 5000;

export type ProposalStoreErrorCode = "unknown_proposal_id" | "retention_limit_reached" | "malformed_records_present";

/** Thrown for both expected control-flow failures (unknown id, retention limit) and unexpected storage failures — always fail closed. */
export class ProposalStoreError extends Error {
  readonly code?: ProposalStoreErrorCode;
  readonly cause?: unknown;

  constructor(message: string, options?: { code?: ProposalStoreErrorCode; cause?: unknown }) {
    super(message);
    this.name = "ProposalStoreError";
    if (options?.code !== undefined) this.code = options.code;
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural validation of one `UsefulnessReport` — every field required, string fields typed, `codeRecommended` boolean. Semantic gates (e.g. non-empty `problemSolved`) belong to the decision engine, not storage. */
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
/** Structural validation of one `RiskAssessment` (amendment #2) — reviewedArtifacts/conflicts arrays typed, `breakingChange` boolean, `mitigation` string. Semantic gates (e.g. mitigation required with conflicts) belong to the decision engine, not storage. */
function isRiskAssessment(value: unknown): value is NonNullable<StoredProposalRecord["risk"]> {
  if (!isPlainObject(value)) return false;
  return (
    Array.isArray(value.reviewedArtifacts) &&
    value.reviewedArtifacts.every((entry) => typeof entry === "string") &&
    Array.isArray(value.conflicts) &&
    value.conflicts.every(
      (conflict) =>
        isPlainObject(conflict) &&
        typeof conflict.artifact === "string" &&
        typeof conflict.description === "string",
    ) &&
    typeof value.breakingChange === "boolean" &&
    typeof value.mitigation === "string"
  );
}

/** Structural validation of one `StoredProposalRecord.provenance` block. */
function isProvenance(value: unknown): value is StoredProposalRecord["provenance"] {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.groupId === "string" &&
    Array.isArray(value.observationIds) &&
    value.observationIds.every((id) => typeof id === "string") &&
    typeof value.policyVersion === "number" &&
    typeof value.engineVersion === "string"
  );
}

/**
 * Structurally validates one parsed JSONL line against `StoredProposalRecord`,
 * delegating the embedded `proposal` field to `validateProposal` (the same
 * gate Stage 1 applies before ever persisting a proposal). Returns
 * `undefined` for anything that doesn't match — the caller counts these as
 * malformed rather than throwing.
 */
function parseStoredProposalLine(parsed: unknown): StoredProposalRecord | undefined {
  if (!isPlainObject(parsed)) return undefined;
  if (typeof parsed.proposalId !== "string" || parsed.proposalId.trim().length === 0) return undefined;
  if (typeof parsed.recordedAt !== "string" || parsed.recordedAt.trim().length === 0) return undefined;
  if (parsed.status !== "draft" && parsed.status !== "superseded") return undefined;
  if (parsed.supersededBy !== undefined && typeof parsed.supersededBy !== "string") return undefined;
  // The store's contract is that supersession records always carry a
  // successor link: a corrupt/interrupted write that lands
  // `status: "superseded"` without (or with a blank) `supersededBy` would
  // silently erase that linkage while still passing every other check —
  // reject it as malformed instead. Symmetrically, a "draft" record must
  // never carry a `supersededBy`; that combination can never come from this
  // module's own writers (`appendProposalRecord`/`supersedeProposal`) and
  // signals tampering or corruption just as surely.
  const supersededByBlank = typeof parsed.supersededBy !== "string" || parsed.supersededBy.trim().length === 0;
  if (parsed.status === "superseded" && supersededByBlank) return undefined;
  if (parsed.status === "draft" && parsed.supersededBy !== undefined) return undefined;
  if (!isProvenance(parsed.provenance)) return undefined;

  let usefulness: UsefulnessReport | null;
  if (parsed.usefulness === null) {
    usefulness = null;
  } else if (isUsefulnessReport(parsed.usefulness)) {
    usefulness = parsed.usefulness;
  } else {
    return undefined;
  }
  // Amendment #2 records carry `risk`; records persisted before it lack the
  // key entirely — both map to null rather than counting as malformed.
  let risk: StoredProposalRecord["risk"];
  if (parsed.risk === null || parsed.risk === undefined) {
    risk = null;
  } else if (isRiskAssessment(parsed.risk)) {
    risk = parsed.risk;
  } else {
    return undefined;
  }

  const validatedProposal = validateProposal(parsed.proposal as ProposalInput);
  if (!validatedProposal.ok) return undefined;

  const record: StoredProposalRecord = {
    proposalId: parsed.proposalId,
    recordedAt: parsed.recordedAt,
    status: parsed.status,
    proposal: validatedProposal.value,
    usefulness,
    risk,
    provenance: parsed.provenance,
  };
  if (typeof parsed.supersededBy === "string") record.supersededBy = parsed.supersededBy;
  return record;
}

/** Ensures `<stateDir>` exists and is restricted to the owner (0700). Mirrors `Ledger`'s private helper — see `src/ledger.ts`. */
function ensureStateDirSync(stateDir: string): void {
  try {
    mkdirSync(stateDir, { recursive: true, mode: DIR_MODE });
    chmodSync(stateDir, DIR_MODE);
  } catch (err) {
    throw new ProposalStoreError(`failed to prepare coach state directory "${stateDir}": ${(err as Error).message}`, {
      cause: err,
    });
  }
}

/**
 * Reads and validates every record in `<stateDir>/proposals.jsonl`, in
 * append order. A missing file is empty history, not an error. An existing
 * file that cannot be read throws `ProposalStoreError` — fail loud rather
 * than silently returning "no proposals". Lines that fail to parse as
 * JSON or don't match the `StoredProposalRecord` shape are skipped and
 * counted in `malformedLineCount`, never thrown for.
 */
export function readProposalRecords(stateDir: string): { records: StoredProposalRecord[]; malformedLineCount: number } {
  const filePath = join(stateDir, PROPOSALS_FILE_NAME);
  if (!existsSync(filePath)) return { records: [], malformedLineCount: 0 };

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new ProposalStoreError(`failed to read proposals file "${filePath}": ${(err as Error).message}`, { cause: err });
  }

  const lines = raw.split("\n").filter((line) => line.trim().length > 0);
  const records: StoredProposalRecord[] = [];
  let malformedLineCount = 0;

  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLineCount++;
      continue;
    }
    const record = parseStoredProposalLine(parsed);
    if (!record) {
      malformedLineCount++;
      continue;
    }
    records.push(record);
  }

  return { records, malformedLineCount };
}

/**
 * Appends one proposal record to `<stateDir>/proposals.jsonl`, fsync'd,
 * creating the directory (0700) and file (0600) as needed — mirrors
 * `Ledger.appendEvent` in `src/ledger.ts` exactly. Refuses to write past
 * `RETENTION_MAX_RECORDS` lines (fail closed; see that constant's doc).
 */
export function appendProposalRecord(stateDir: string, record: StoredProposalRecord): void {
  ensureStateDirSync(stateDir);
  const filePath = join(stateDir, PROPOSALS_FILE_NAME);

  let existingLineCount = 0;
  if (existsSync(filePath)) {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch (err) {
      throw new ProposalStoreError(`failed to read proposals file "${filePath}": ${(err as Error).message}`, { cause: err });
    }
    existingLineCount = raw.split("\n").filter((line) => line.trim().length > 0).length;
  }
  if (existingLineCount >= RETENTION_MAX_RECORDS) {
    throw new ProposalStoreError(
      `proposal retention limit reached (${RETENTION_MAX_RECORDS} records); archive or prune "${filePath}" first`,
      { code: "retention_limit_reached" },
    );
  }

  const line = `${JSON.stringify(record)}\n`;
  let fd: number;
  try {
    fd = openSync(filePath, "a", FILE_MODE);
  } catch (err) {
    throw new ProposalStoreError(`failed to open proposals file "${filePath}": ${(err as Error).message}`, { cause: err });
  }
  try {
    writeSync(fd, line, null, "utf8");
    fsyncSync(fd);
  } catch (err) {
    throw new ProposalStoreError(`failed to append to proposals file "${filePath}": ${(err as Error).message}`, {
      cause: err,
    });
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(filePath, FILE_MODE);
  } catch (err) {
    throw new ProposalStoreError(`failed to set permissions on proposals file "${filePath}": ${(err as Error).message}`, {
      cause: err,
    });
  }
}

/**
 * Appends a new record with `status: "superseded"` and `supersededBy` set,
 * copying `proposal`/`usefulness`/`provenance` from the most recently
 * appended record with the given `proposalId`. Never rewrites an existing
 * line. Throws `ProposalStoreError` (`code: "unknown_proposal_id"`) if no
 * record with that id has ever been appended, and (`code:
 * "malformed_records_present"`) whenever `proposals.jsonl` has ANY
 * malformed line — never silently. `readProposalRecords` drops malformed
 * lines to keep unrelated reads working, but a dropped line could be the
 * genuinely newest record for exactly this `proposalId` (e.g. a crash
 * mid-append truncated it); superseding from an older, valid record for
 * the same id instead would silently persist a "superseded" copy of stale
 * proposal/usefulness/risk/provenance data rather than refusing outright.
 */
export function supersedeProposal(
  stateDir: string,
  proposalId: string,
  supersededBy: string,
  deps: { now: () => Date },
): void {
  const { records, malformedLineCount } = readProposalRecords(stateDir);
  if (malformedLineCount > 0) {
    throw new ProposalStoreError(
      `proposals.jsonl has ${malformedLineCount} malformed line(s) — cannot safely determine the newest record for proposal "${proposalId}" to supersede (a dropped line could be a newer record for this exact proposal); refusing to supersede possibly-stale data`,
      { code: "malformed_records_present" },
    );
  }
  let latest: StoredProposalRecord | undefined;
  for (const record of records) {
    if (record.proposalId === proposalId) latest = record;
  }
  if (!latest) {
    throw new ProposalStoreError(`unknown proposalId "${proposalId}" — no record has ever been appended for it`, {
      code: "unknown_proposal_id",
    });
  }

  const supersededRecord: StoredProposalRecord = {
    proposalId,
    recordedAt: deps.now().toISOString(),
    status: "superseded",
    supersededBy,
    proposal: latest.proposal,
    usefulness: latest.usefulness,
    risk: latest.risk,
    provenance: latest.provenance,
  };
  appendProposalRecord(stateDir, supersededRecord);
}
