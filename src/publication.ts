// Stage 4 publication detection and append-only canary-log persistence.
//
// Owns two concerns: (1) `detectPublication`, a pure function recognizing
// when a finalized grant constitutes a publication (exact proposalId link
// to a draft proposal whose latest evaluation, RECOMPUTED here from its
// stored baseline/candidate/evidence/contentGateDocuments via
// `computeRecommendation` — never the persisted `evaluation.recommendation`
// verdict, which a storage-format change or hand-edited record could make
// stale — recommends PROMOTE with a completed content gate
// (`contentGate === "ran"`; `"not_applicable"`/`"unavailable"` both refuse
// exactly like a non-PROMOTE verdict, since neither is a completed
// comparison — no fuzzy matching, see `stage4-types.ts#PublicationEvent`);
// (2) the `canaries.jsonl` append-only store, mirroring
// `proposal-store.ts`'s discipline exactly (0700 directory, 0600 file,
// fsync'd append, parse-tolerant read, fixed retention cap covering both
// line kinds). Lifecycle computation over the stored lines (open/passed/
// regression_pending) lives in `canary.ts`, which depends on this module
// for read/append; this module intentionally does NOT depend back on
// `canary.ts` (see `isProposalCanaryOpen` below) to keep the module graph
// acyclic. `computeRecommendation` is imported directly (not injected) —
// it is a pure, deterministic function with no filesystem/clock/id
// dependency, matching `decision-report.ts`/`evaluation-store.ts`'s
// existing direct-import convention for the same function; `evaluation.ts`
// does not import back from this module, so the module graph stays
// acyclic.
//
// `combinedHash` on a `PublicationEvent`/`CanaryOpenedLine` carries the
// grant's `GrantRequest.verifiedCombinedHash` (Defect 1 fix) — the sealed
// run's combined hash, but ONLY once `guard.ts#verifyProposalContentBinding`
// proved the mutation's actual payload byte-matches the evaluated sealed
// candidate at mint time. A proposal-linked grant that reaches finalize
// WITHOUT that proof (a legacy grant pre-dating this fix, or a production
// wiring gap) never publishes at all — `detectPublication` refuses
// (`undefined`) rather than emit an event with a guessed or absent hash.
// This keeps the field either provably correct or entirely absent, never
// a display-only placeholder.

import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { computeRecommendation } from "./evaluation";
import type {
  CanaryLine,
  CanaryOpenedLine,
  CanaryPolicy,
  CanaryUseLine,
  FinalizedGrant,
  PublicationEvent,
  StoredEvaluationRecord,
  StoredProposalRecord,
} from "./stage4-types";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
export const CANARIES_FILE_NAME = "canaries.jsonl";

/** Hard cap on the number of lines `canaries.jsonl` may hold (both kinds combined). Mirrors `proposal-store.ts#RETENTION_MAX_RECORDS`: appends past the limit throw (fail closed) rather than rotate or drop history. */
export const RETENTION_MAX_RECORDS = 5000;

export type CanaryStoreErrorCode = "duplicate_open_canary" | "retention_limit_reached";

/** Thrown for both expected control-flow failures (duplicate open canary, retention limit) and unexpected storage failures — always fail closed. Mirrors `ProposalStoreError` (`proposal-store.ts`) exactly. */
export class CanaryStoreError extends Error {
  readonly code?: CanaryStoreErrorCode;
  readonly cause?: unknown;

  constructor(message: string, options?: { code?: CanaryStoreErrorCode; cause?: unknown }) {
    super(message);
    this.name = "CanaryStoreError";
    if (options?.code !== undefined) this.code = options.code;
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Structural validation of one `canary_opened` line. */
function parseCanaryOpenedLine(parsed: Record<string, unknown>): CanaryOpenedLine | undefined {
  if (!isNonBlankString(parsed.canaryId)) return undefined;
  if (!isNonBlankString(parsed.recordedAt)) return undefined;
  if (!isNonBlankString(parsed.proposalId)) return undefined;
  if (!isNonBlankString(parsed.evaluationId)) return undefined;
  if (parsed.combinedHash !== null && typeof parsed.combinedHash !== "string") return undefined;
  if (!isNonBlankString(parsed.subject)) return undefined;
  if (!Array.isArray(parsed.targetPaths) || !parsed.targetPaths.every((entry) => typeof entry === "string")) {
    return undefined;
  }
  if (typeof parsed.requiredUses !== "number" || !Number.isInteger(parsed.requiredUses) || parsed.requiredUses <= 0) {
    return undefined;
  }

  return {
    kind: "canary_opened",
    canaryId: parsed.canaryId,
    recordedAt: parsed.recordedAt,
    proposalId: parsed.proposalId,
    evaluationId: parsed.evaluationId,
    combinedHash: parsed.combinedHash as string | null,
    subject: parsed.subject,
    targetPaths: parsed.targetPaths,
    requiredUses: parsed.requiredUses,
  };
}

/** Structural validation of one `canary_use` line. */
function parseCanaryUseLine(parsed: Record<string, unknown>): CanaryUseLine | undefined {
  if (!isNonBlankString(parsed.useId)) return undefined;
  if (!isNonBlankString(parsed.canaryId)) return undefined;
  if (!isNonBlankString(parsed.recordedAt)) return undefined;
  if (!isNonBlankString(parsed.situation)) return undefined;
  if (parsed.outcome !== "ok" && parsed.outcome !== "regression") return undefined;
  if (!isNonBlankString(parsed.transcriptRef)) return undefined;
  if (parsed.regressionEvidence !== undefined && !isNonBlankString(parsed.regressionEvidence)) return undefined;
  if (parsed.outcome === "regression" && parsed.regressionEvidence === undefined) return undefined;

  const line: CanaryUseLine = {
    kind: "canary_use",
    useId: parsed.useId,
    canaryId: parsed.canaryId,
    recordedAt: parsed.recordedAt,
    situation: parsed.situation,
    outcome: parsed.outcome,
    transcriptRef: parsed.transcriptRef,
  };
  if (typeof parsed.regressionEvidence === "string") line.regressionEvidence = parsed.regressionEvidence;
  return line;
}

function parseCanaryLine(parsed: unknown): CanaryLine | undefined {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.kind === "canary_opened") return parseCanaryOpenedLine(record);
  if (record.kind === "canary_use") return parseCanaryUseLine(record);
  return undefined;
}

/** Ensures `<stateDir>` exists and is restricted to the owner (0700). Mirrors `proposal-store.ts#ensureStateDirSync` exactly. */
function ensureStateDirSync(stateDir: string): void {
  try {
    mkdirSync(stateDir, { recursive: true, mode: DIR_MODE });
    chmodSync(stateDir, DIR_MODE);
  } catch (err) {
    throw new CanaryStoreError(`failed to prepare coach state directory "${stateDir}": ${(err as Error).message}`, {
      cause: err,
    });
  }
}

/**
 * Reads and validates every record in `<stateDir>/canaries.jsonl`, in file
 * order (append order). A line that fails to parse as JSON or fails
 * structural validation against either `CanaryOpenedLine` or
 * `CanaryUseLine` is skipped and counted in `malformedLineCount` rather
 * than thrown for — the store degrades gracefully on partial writes or
 * hand-edited files instead of blocking every future read.
 */
export function readCanaryLines(stateDir: string): { lines: CanaryLine[]; malformedLineCount: number } {
  const filePath = join(stateDir, CANARIES_FILE_NAME);
  if (!existsSync(filePath)) return { lines: [], malformedLineCount: 0 };

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new CanaryStoreError(`failed to read canaries file "${filePath}": ${(err as Error).message}`, { cause: err });
  }

  const rawLines = raw.split("\n").filter((line) => line.trim().length > 0);
  const lines: CanaryLine[] = [];
  let malformedLineCount = 0;

  for (const rawLine of rawLines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      malformedLineCount++;
      continue;
    }
    const line = parseCanaryLine(parsed);
    if (!line) {
      malformedLineCount++;
      continue;
    }
    lines.push(line);
  }

  return { lines, malformedLineCount };
}

/**
 * Appends one canary line (either kind) to `<stateDir>/canaries.jsonl`,
 * fsync'd, restricted to 0600/0700, retention-capped at
 * `RETENTION_MAX_RECORDS` total lines. Never rewrites existing content.
 * Low-level primitive shared by `openCanary` (below) and `canary.ts`'s
 * `recordCanaryUse`.
 */
export function appendCanaryLine(stateDir: string, line: CanaryLine): void {
  ensureStateDirSync(stateDir);
  const filePath = join(stateDir, CANARIES_FILE_NAME);

  let existingLineCount = 0;
  if (existsSync(filePath)) {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch (err) {
      throw new CanaryStoreError(`failed to read canaries file "${filePath}": ${(err as Error).message}`, { cause: err });
    }
    existingLineCount = raw.split("\n").filter((entry) => entry.trim().length > 0).length;
  }
  if (existingLineCount >= RETENTION_MAX_RECORDS) {
    throw new CanaryStoreError(
      `canary retention limit reached (${RETENTION_MAX_RECORDS} records); archive or prune "${filePath}" first`,
      { code: "retention_limit_reached" },
    );
  }

  const serialized = `${JSON.stringify(line)}\n`;
  let fd: number;
  try {
    fd = openSync(filePath, "a", FILE_MODE);
  } catch (err) {
    throw new CanaryStoreError(`failed to open canaries file "${filePath}": ${(err as Error).message}`, { cause: err });
  }
  try {
    writeSync(fd, serialized, null, "utf8");
    fsyncSync(fd);
  } catch (err) {
    throw new CanaryStoreError(`failed to append to canaries file "${filePath}": ${(err as Error).message}`, {
      cause: err,
    });
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(filePath, FILE_MODE);
  } catch (err) {
    throw new CanaryStoreError(`failed to set permissions on canaries file "${filePath}": ${(err as Error).message}`, {
      cause: err,
    });
  }
}

/** Picks the record with the newest `recordedAt` from `records`; ties break toward the later array index (mirrors append order = chronological order elsewhere in this codebase). */
function latestByRecordedAt<T extends { recordedAt: string }>(records: T[]): T | undefined {
  let latest: T | undefined;
  let latestTime = Number.NEGATIVE_INFINITY;
  for (const record of records) {
    const time = Date.parse(record.recordedAt);
    if (latest === undefined || time >= latestTime) {
      latest = record;
      latestTime = time;
    }
  }
  return latest;
}

/**
 * Deterministic publication detection. `undefined` when: the grant carries
 * no `proposalId`; no record with that `proposalId` currently has status
 * "draft" (latest record for the id, by `recordedAt`, decides current
 * status — a superseded proposal never (re-)publishes); no evaluation
 * exists for that `proposalId`; the RECOMPUTED recommendation for the
 * LATEST evaluation (by `recordedAt`) — from its stored
 * `baseline`/`candidate`/`evaluationEvidence`/`contentGateDocuments` via
 * `computeRecommendation`, never the persisted `evaluation.recommendation`
 * field — is not "PROMOTE", or its content gate did not complete
 * (`contentGate !== "ran"`; `"not_applicable"` and `"unavailable"` both
 * refuse a publication exactly like a non-PROMOTE verdict); OR (Defect 1
 * fix) the grant itself carries no `verifiedCombinedHash` — a proposal
 * link alone, even to a PROMOTE-recomputing evaluation, is never
 * sufficient: only a grant whose ACTUAL mutation payload was proven at
 * mint time to match the evaluated sealed candidate (see
 * `guard.ts#verifyProposalContentBinding`) may publish. Exact-match only,
 * no fuzzy linking. When a `PublicationEvent` IS returned, `combinedHash`
 * is always that verified hash — never `null`, never guessed.
 */
export function detectPublication(
  grant: FinalizedGrant,
  proposals: StoredProposalRecord[],
  evaluations: StoredEvaluationRecord[],
): PublicationEvent | undefined {
  const proposalId = grant.request.proposalId;
  if (typeof proposalId !== "string" || proposalId.trim().length === 0) return undefined;

  const proposal = latestByRecordedAt(proposals.filter((record) => record.proposalId === proposalId));
  if (!proposal || proposal.status !== "draft") return undefined;

  const evaluation = latestByRecordedAt(evaluations.filter((record) => record.provenance.proposalId === proposalId));
  if (!evaluation) return undefined;

  const recommendation = computeRecommendation(
    evaluation.evaluation.baseline,
    evaluation.evaluation.candidate,
    evaluation.provenance.evaluationEvidence,
    evaluation.provenance.contentGateDocuments,
  );
  if (recommendation.recommendation !== "PROMOTE") return undefined;
  if (recommendation.contentGate !== "ran") return undefined;

  const verifiedCombinedHash = grant.request.verifiedCombinedHash;
  if (typeof verifiedCombinedHash !== "string" || verifiedCombinedHash.trim().length === 0) return undefined;

  return {
    proposalId,
    evaluationId: evaluation.evaluationId,
    combinedHash: verifiedCombinedHash,
    subject: proposal.proposal.subject,
    targetPaths: grant.request.targetPaths,
  };
}

/**
 * Whether the most-recently-opened canary for `proposalId` currently
 * resolves to status "open". Mirrors the three-state lifecycle rule owned
 * by `canary.ts#computeSnapshots` (any regression use -> permanently
 * "regression_pending"; `okUses >= requiredUses` with zero regressions ->
 * "passed"; otherwise "open") restricted to one `proposalId`, so
 * `openCanary`'s duplicate-open guard does not need a runtime dependency
 * on `canary.ts` (`canary.ts` already depends on this module for
 * read/append — importing it back here would make the module graph
 * cyclic). Both `publication.test.ts` (reopen-after-regression,
 * reopen-after-passed, blocked-while-open) and `canary.test.ts`'s
 * independent `computeSnapshots` lifecycle table exercise this same rule;
 * any future change to the lifecycle must update both places.
 */
function isProposalCanaryOpen(lines: CanaryLine[], proposalId: string): boolean {
  let latestOpened: CanaryOpenedLine | undefined;
  for (const line of lines) {
    if (line.kind === "canary_opened" && line.proposalId === proposalId) latestOpened = line;
  }
  if (!latestOpened) return false;

  let okUses = 0;
  let hasRegression = false;
  for (const line of lines) {
    if (line.kind !== "canary_use" || line.canaryId !== latestOpened.canaryId) continue;
    if (line.outcome === "regression") hasRegression = true;
    else okUses++;
  }
  if (hasRegression) return false;
  return okUses < latestOpened.requiredUses;
}

/**
 * Opens a new canary window for `event`. Refuses (`CanaryStoreError`,
 * `code: "duplicate_open_canary"`) only when the latest canary already
 * recorded for `event.proposalId` currently resolves to status "open" —
 * a "passed" or "regression_pending" canary never blocks a fresh
 * publication window (a regression's rollback draft is a separate, human
 * gated proposal; nothing here re-opens or mutates the old canary).
 */
export function openCanary(
  stateDir: string,
  event: PublicationEvent,
  policy: CanaryPolicy,
  deps: { newId: () => string; now: () => Date },
): CanaryOpenedLine {
  const { lines: existingLines } = readCanaryLines(stateDir);
  if (isProposalCanaryOpen(existingLines, event.proposalId)) {
    throw new CanaryStoreError(
      `an open canary already exists for proposalId "${event.proposalId}"; report its remaining uses (or let it resolve) before publishing again`,
      { code: "duplicate_open_canary" },
    );
  }

  const line: CanaryOpenedLine = {
    kind: "canary_opened",
    canaryId: deps.newId(),
    recordedAt: deps.now().toISOString(),
    proposalId: event.proposalId,
    evaluationId: event.evaluationId,
    combinedHash: event.combinedHash,
    subject: event.subject,
    targetPaths: event.targetPaths,
    requiredUses: policy.canaryQualifyingUses,
  };
  appendCanaryLine(stateDir, line);
  return line;
}
