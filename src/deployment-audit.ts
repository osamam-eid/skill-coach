// Append-only audit trail for sanctioned out-of-band deployments of the
// Skill Coach extension package itself.
//
// Osama's Stage 4 decision keeps `<agentDir>/extensions/skill-coach/`
// exempt from the bash/eval interception added in `mutation.ts` — that
// directory is governed by a *different* control: the reviewed hash-pin
// (`bundle-integrity.ts#verifyPackageIntegrity`/`verifyCoachBundle`) plus a
// restart, applied out-of-band by whoever ships an approved package update.
// This module gives that already-documented procedure a durable, append-
// only record — who approved a given `combinedHash` (and, when the coach
// bundle policy file also moved, its `skillBundleHash`) and why — so the
// exemption is auditable after the fact, not merely assumed-honest. It does
// not verify a hash against disk, gate a deployment, or run any part of the
// hash-pin/restart procedure; it only persists what the deployer already
// decided, mirroring `proposal-store.ts`'s permission and append/read
// discipline (0700 directory, 0600 file, fsync'd append, parse-tolerant
// read) exactly.
//
// No `secret-scan.ts` gate here, deliberately: unlike `coach-state.ts`'s
// observations or `proposal-store.ts`'s proposals — free-form content a
// skill or human could accidentally paste a credential into — every field
// persisted by this module is either a hex digest this module itself
// validates as a hex digest (never arbitrary content) or a short, bounded,
// human-authored note about a deployment decision (e.g. "approved by X for
// release 1.4.0's rotated hash-pin"). There is no free-form payload surface
// here for a secret to hide in, so layering the scanner on top would only
// add friction to a documented, human-run deployment step without closing
// any real gap.

import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
export const DEPLOYMENTS_FILE_NAME = "deployments.jsonl";

const HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_TEXT_LENGTH = 500;

/** Non-storage-failure error codes callers may branch on; absent for unexpected storage failures (message-only). */
export type DeploymentAuditErrorCode = "malformed_records_present" | "duplicate_deployment_id" | "self_validation_failed";

/** Thrown for both invalid entries and unexpected storage failures — always fail closed. */
export class DeploymentAuditError extends Error {
  readonly code?: DeploymentAuditErrorCode;
  readonly cause?: unknown;

  constructor(message: string, options?: { code?: DeploymentAuditErrorCode; cause?: unknown }) {
    super(message);
    this.name = "DeploymentAuditError";
    if (options?.code !== undefined) this.code = options.code;
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/** Caller-supplied deployment record, before the store assigns an id/timestamp. */
export interface DeploymentAuditEntry {
  /** `PackageIntegrityResult.combinedHash` (`bundle-integrity.ts`) the deployer approved and shipped. */
  combinedHash: string;
  /** `APPROVED_COACH_BUNDLE_HASH` (`bundle-integrity.ts`) when the coach policy bundle also moved in this deployment. */
  skillBundleHash?: string;
  /** Who approved this out-of-band deployment. */
  approvedBy: string;
  /** Why — e.g. which reviewed change this hash-pin corresponds to. */
  note: string;
}

/** One persisted, append-only deployment audit line. */
export interface StoredDeploymentRecord extends DeploymentAuditEntry {
  deploymentId: string;
  /** ISO 8601 timestamp this record was appended. */
  recordedAt: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonBlankBounded(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_TEXT_LENGTH;
}

/** Structural + format validation of one entry before it is ever persisted — see the module doc for why no secret-scan gate sits on top of this. */
function validateEntry(entry: DeploymentAuditEntry): void {
  if (typeof entry.combinedHash !== "string" || !HEX64_RE.test(entry.combinedHash)) {
    throw new DeploymentAuditError(
      `combinedHash must be a 64-character lowercase hex sha256 digest, got ${JSON.stringify(entry.combinedHash)}`,
    );
  }
  if (entry.skillBundleHash !== undefined && !HEX64_RE.test(entry.skillBundleHash)) {
    throw new DeploymentAuditError(
      `skillBundleHash must be a 64-character lowercase hex sha256 digest, got ${JSON.stringify(entry.skillBundleHash)}`,
    );
  }
  if (!isNonBlankBounded(entry.approvedBy)) {
    throw new DeploymentAuditError(`approvedBy must be a non-blank string of at most ${MAX_TEXT_LENGTH} characters`);
  }
  if (!isNonBlankBounded(entry.note)) {
    throw new DeploymentAuditError(`note must be a non-blank string of at most ${MAX_TEXT_LENGTH} characters`);
  }
}

/** Ensures `<stateDir>` exists and is restricted to the owner (0700). Mirrors `proposal-store.ts`'s private helper. */
function ensureStateDirSync(stateDir: string): void {
  try {
    mkdirSync(stateDir, { recursive: true, mode: DIR_MODE });
    chmodSync(stateDir, DIR_MODE);
  } catch (err) {
    throw new DeploymentAuditError(`failed to prepare coach state directory "${stateDir}": ${(err as Error).message}`, {
      cause: err,
    });
  }
}

/**
 * Structurally validates one parsed JSONL line against `StoredDeploymentRecord`.
 * Returns `undefined` for anything that doesn't match — the caller counts
 * these as malformed rather than throwing, matching `proposal-store.ts`'s
 * read-tolerance discipline.
 */
function parseStoredDeploymentLine(parsed: unknown): StoredDeploymentRecord | undefined {
  if (!isPlainObject(parsed)) return undefined;
  if (typeof parsed.deploymentId !== "string" || parsed.deploymentId.trim().length === 0) return undefined;
  if (typeof parsed.recordedAt !== "string" || parsed.recordedAt.trim().length === 0) return undefined;
  if (typeof parsed.combinedHash !== "string" || !HEX64_RE.test(parsed.combinedHash)) return undefined;
  if (
    parsed.skillBundleHash !== undefined &&
    (typeof parsed.skillBundleHash !== "string" || !HEX64_RE.test(parsed.skillBundleHash))
  ) {
    return undefined;
  }
  if (!isNonBlankBounded(parsed.approvedBy)) return undefined;
  if (!isNonBlankBounded(parsed.note)) return undefined;

  const record: StoredDeploymentRecord = {
    deploymentId: parsed.deploymentId,
    recordedAt: parsed.recordedAt,
    combinedHash: parsed.combinedHash,
    approvedBy: parsed.approvedBy,
    note: parsed.note,
  };
  if (typeof parsed.skillBundleHash === "string") record.skillBundleHash = parsed.skillBundleHash;
  return record;
}

/**
 * Reads and validates every record in `<stateDir>/deployments.jsonl`, in
 * append order. A missing file is empty history, not an error. An existing
 * file that cannot be read throws `DeploymentAuditError` — fail loud rather
 * than silently returning "no deployments". Lines that fail to parse as
 * JSON or don't match the `StoredDeploymentRecord` shape are skipped and
 * counted in `malformedLineCount`, never thrown for.
 */
export function readDeploymentRecords(
  stateDir: string,
): { records: StoredDeploymentRecord[]; malformedLineCount: number } {
  const filePath = join(stateDir, DEPLOYMENTS_FILE_NAME);
  if (!existsSync(filePath)) return { records: [], malformedLineCount: 0 };

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new DeploymentAuditError(`failed to read deployments file "${filePath}": ${(err as Error).message}`, {
      cause: err,
    });
  }

  const lines = raw.split("\n").filter((line) => line.trim().length > 0);
  const records: StoredDeploymentRecord[] = [];
  let malformedLineCount = 0;

  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLineCount++;
      continue;
    }
    const record = parseStoredDeploymentLine(parsed);
    if (!record) {
      malformedLineCount++;
      continue;
    }
    records.push(record);
  }

  return { records, malformedLineCount };
}

/**
 * Returns the most recently appended deployment record, or `null` if none
 * has ever been recorded — the trust-bearing "what was most recently
 * deployed" lookup, mirroring `evaluation-store.ts#latestEvaluationFor`
 * and `proposal-store.ts#supersedeProposal`'s throw-on-malformed
 * discipline exactly (this module previously had no such "latest"-style
 * consumer at all — `readDeploymentRecords` alone is tolerant-by-design
 * for pure listing/display, which is fine for that use, but nothing gave
 * a trust-bearing caller a way to safely ask "what's current" without
 * risking a silently stale answer).
 *
 * Throws `DeploymentAuditError` (`code: "malformed_records_present"`)
 * instead of returning a record whenever `deployments.jsonl` has ANY
 * malformed line — never silently. A malformed line could be the
 * genuinely newest entry (e.g. a crash mid-append truncated it);
 * `readDeploymentRecords` already drops that line to keep unrelated reads
 * working, but a caller trusting "the last approved deployment" as an
 * authoritative fact must never silently fall back to an older, possibly
 * superseded record instead of refusing outright.
 */
export function latestDeploymentRecord(stateDir: string): StoredDeploymentRecord | null {
  const { records, malformedLineCount } = readDeploymentRecords(stateDir);
  if (malformedLineCount > 0) {
    throw new DeploymentAuditError(
      `deployments.jsonl has ${malformedLineCount} malformed line(s) — cannot safely determine the most recently recorded deployment (a dropped line could be the newest entry); refusing to trust a possibly-stale record`,
      { code: "malformed_records_present" },
    );
  }
  return records.length > 0 ? records[records.length - 1]! : null;
}

/**
 * Validates and appends one deployment audit record to
 * `<stateDir>/deployments.jsonl`, fsync'd, creating the directory (0700)
 * and file (0600) as needed — mirrors `proposal-store.ts#appendProposalRecord`
 * exactly. Nothing already on disk is ever rewritten (append-only); an
 * invalid `entry` throws before anything is touched on disk.
 */
export function recordDeployment(
  stateDir: string,
  entry: DeploymentAuditEntry,
  deps: { now: () => Date; newId: () => string },
): StoredDeploymentRecord {
  validateEntry(entry);
  ensureStateDirSync(stateDir);
  const filePath = join(stateDir, DEPLOYMENTS_FILE_NAME);

  // Read existing history strictly (fail closed on any malformed line)
  // before minting or writing a new record — a malformed line could hide
  // an existing deploymentId this new record would collide with, and
  // trusting an incomplete read here would risk silently accepting a
  // duplicate id.
  const { records: existing, malformedLineCount } = readDeploymentRecords(stateDir);
  if (malformedLineCount > 0) {
    throw new DeploymentAuditError(
      `deployments.jsonl has ${malformedLineCount} malformed line(s) — refusing to append a new deployment record without first confirming no existing deploymentId would collide`,
      { code: "malformed_records_present" },
    );
  }

  const record: StoredDeploymentRecord = {
    deploymentId: deps.newId(),
    recordedAt: deps.now().toISOString(),
    combinedHash: entry.combinedHash,
    approvedBy: entry.approvedBy,
    note: entry.note,
  };
  if (entry.skillBundleHash !== undefined) record.skillBundleHash = entry.skillBundleHash;

  // Validate the fully-constructed record with the EXACT same parser
  // applied on read, before it is ever written — a record that would
  // itself be rejected as malformed on the very next read (e.g.
  // deps.newId() returned a blank or otherwise invalid id) must never be
  // written as if it had succeeded (self-consistency).
  if (!parseStoredDeploymentLine(record)) {
    throw new DeploymentAuditError(
      `constructed deployment record failed self-validation (deploymentId=${JSON.stringify(record.deploymentId)}) — refusing to write a record that would be rejected as malformed on the next read`,
      { code: "self_validation_failed" },
    );
  }
  if (existing.some((r) => r.deploymentId === record.deploymentId)) {
    throw new DeploymentAuditError(
      `deploymentId "${record.deploymentId}" collides with an existing deployment record — refusing to append a duplicate id`,
      { code: "duplicate_deployment_id" },
    );
  }

  const line = `${JSON.stringify(record)}\n`;
  let fd: number;
  try {
    fd = openSync(filePath, "a", FILE_MODE);
  } catch (err) {
    throw new DeploymentAuditError(`failed to open deployments file "${filePath}": ${(err as Error).message}`, {
      cause: err,
    });
  }

  try {
    writeSync(fd, line, null, "utf8");
    fsyncSync(fd);
  } catch (err) {
    throw new DeploymentAuditError(`failed to append to deployments file "${filePath}": ${(err as Error).message}`, {
      cause: err,
    });
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(filePath, FILE_MODE);
  } catch (err) {
    throw new DeploymentAuditError(
      `failed to set permissions on deployments file "${filePath}": ${(err as Error).message}`,
      { cause: err },
    );
  }

  return record;
}
