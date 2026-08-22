/**
 * Dependency-injectable local immutable snapshot store for the Skill Coach.
 *
 * Persists a pre-mutation "baseline" for every target path a protected
 * mutation touches, under `<stateDir>/runs/<requestId>/`, so a rejected or
 * misbehaving change can be inspected or rolled back later. Standalone: no
 * network, provider, or config-file access, and no dependency on the
 * ledger/guard/coach-state modules — the parent extension wires this in.
 *
 * Fails closed on anything it cannot safely capture: symlinks, directories,
 * oversize files, non-UTF8 content, and secret-bearing content are all
 * refused rather than silently persisted. Never persists
 * `MutationDescriptor.scanPayload` or any `SecretFinding` (rule ids used
 * for refusal decisions are diagnostic only, never matched values).
 * Snapshots are immutable: a given `requestId` may be snapshotted exactly
 * once, enforced via exclusive (`wx`) directory/file creation.
 */

import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, writeSync, type Stats } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { canonicalizeTarget, PathGuardError } from "./path-guard.ts";
import { scanSecrets as defaultScanSecrets, type SecretScanResult } from "./secret-scan.ts";
import type { MutationDescriptor, MutationOperation } from "./types.ts";

export class VersionStoreError extends Error {
  readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "VersionStoreError";
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/** Baseline state for one mutation target as recorded in `metadata.json`. */
export type TargetBaseline =
  | { targetPath: string; status: "absent" }
  | { targetPath: string; status: "present"; baselineFile: string; contentHash: string };

/** Decision metadata persisted for one snapshotted request. */
export interface SnapshotRecord {
  requestId: string;
  toolName: string;
  operation: MutationOperation;
  /** Canonicalized target paths, index-aligned with `targets`. */
  targetPaths: string[];
  /** The mutation's own content hash, copied from the descriptor. */
  contentHash: string;
  /** ISO-8601 capture timestamp from the store's clock. */
  timestamp: string;
  targets: TargetBaseline[];
}

/** One target's rollback state: what to restore, or that it must be removed. */
export type RollbackTarget =
  | { targetPath: string; status: "absent" }
  | { targetPath: string; status: "present"; priorContent: string; expectedHash: string };

/** A non-mutating view of a snapshot suitable for driving a rollback. */
export interface RollbackCandidate {
  requestId: string;
  toolName: string;
  operation: MutationOperation;
  timestamp: string;
  targets: RollbackTarget[];
}

/**
 * Optional approval/decision context for {@link VersionStore.snapshot}.
 * Bounded and non-content-bearing — only the grant's own timestamps, never
 * mutation content or scan payloads. Persisted as `decision.json` alongside
 * the immutable baseline record.
 */
export interface SnapshotDecisionInfo {
  createdAt: string;
  approvedAt?: string;
  expiresAt: string;
}

export interface VersionStoreOptions {
  /** Root state directory; snapshots live under `<stateDir>/runs/<requestId>/`. */
  stateDir: string;
  /** Injectable clock for deterministic tests. Defaults to `() => new Date()`. */
  clock?: () => Date;
  /** Injectable secret scanner. Defaults to `secret-scan.ts#scanSecrets`. */
  scanSecrets?: (value: unknown) => SecretScanResult;
  /** Maximum immutable run snapshots retained. Defaults to 100; new snapshots fail closed at the limit. */
  maxRuns?: number;
}

export interface VersionStore {
  /**
   * Capture a pre-mutation baseline for every path in `descriptor.targetPaths`
   * and persist the run directory's bounded artifacts: the candidate
   * identity manifest (`metadata.json`), approval/decision metadata
   * (`decision.json`), and an honest Stage-1 evidence summary
   * (`evidence.json`) that records only the interactive approval channel —
   * never fabricated substantive evidence. Throws {@link VersionStoreError}
   * if any target cannot be safely captured (symlink, directory, oversize,
   * non-UTF8, or secret-bearing).
   *
   * Idempotent for a repeat call with the *same* `requestId` and an
   * identical descriptor (toolName, operation, canonicalized targetPaths,
   * contentHash): the previously persisted, integrity-checked record is
   * returned unchanged and nothing is re-captured or rewritten. A repeat
   * call with a *different* descriptor for the same `requestId`, or a run
   * directory left incomplete/malformed by a prior crash, still throws —
   * snapshots remain fail-closed on any mismatch.
   */
  snapshot(requestId: string, descriptor: MutationDescriptor, decision?: SnapshotDecisionInfo): SnapshotRecord;
  /**
   * Load a previously persisted snapshot as a rollback candidate. Returns
   * `undefined` when no snapshot exists for `requestId`. Never touches the
   * live target paths — only reads files under the snapshot's own run
   * directory.
   */
  loadRollback(requestId: string): RollbackCandidate | undefined;
  /**
   * Record a file-backed run's post-execution verification outcome
   * (`verification.json`), written after `tool_result` finalizes the
   * grant. A no-op for requests with no run directory (e.g. Hindsight
   * pseudo-targets, which are never snapshotted) — those stay
   * unsnapshotted rather than gaining a synthetic run directory here.
   * Idempotent: a second call for an already-recorded `requestId` is a
   * silent no-op, since the ledger already prevents a grant from being
   * finalized twice.
   */
  recordOutcome(requestId: string, outcome: "success" | "failure", finalizedAt: string): void;
}

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const METADATA_FILE_NAME = "metadata.json";
const DECISION_FILE_NAME = "decision.json";
const EVIDENCE_FILE_NAME = "evidence.json";
const VERIFICATION_FILE_NAME = "verification.json";
const MAX_BASELINE_BYTES = 1_048_576; // 1 MiB
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_MAX_RUNS = 100;
/**
 * File-backed operations with local rollback support; remote Hindsight
 * mutations are excluded. `unknown` (destination-aware shell classification's
 * ambiguous outcome) is included: an approved unknown mutation is a real,
 * human-authorized write against local paths and needs its baseline snapshot
 * like any other — excluding it made every approved unknown command fail at
 * snapshot time (regression found in the wild, 2026-08-22).
 */
const MUTATION_OPERATIONS: Record<string, true> = {
  write: true,
  edit: true,
  manage_skill: true,
  learn: true,
  unknown: true,
};

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

function validateRequestId(requestId: string): void {
  if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) {
    throw new VersionStoreError(
      `requestId must be a non-empty string of 1-128 characters from [A-Za-z0-9_-]; got ${JSON.stringify(requestId)}`,
    );
  }
}

function validateDescriptor(descriptor: MutationDescriptor): void {
  if (typeof descriptor !== "object" || descriptor === null) {
    throw new VersionStoreError("descriptor must be a non-null object");
  }
  if (typeof descriptor.toolName !== "string" || descriptor.toolName.trim().length === 0) {
    throw new VersionStoreError("descriptor.toolName must be a non-empty string");
  }
  if (typeof descriptor.operation !== "string" || MUTATION_OPERATIONS[descriptor.operation] !== true) {
    throw new VersionStoreError(`descriptor.operation must be one of ${Object.keys(MUTATION_OPERATIONS).join(", ")}`);
  }
  if (!Array.isArray(descriptor.targetPaths) || descriptor.targetPaths.length === 0) {
    throw new VersionStoreError("descriptor.targetPaths must be a non-empty array");
  }
  for (const p of descriptor.targetPaths) {
    if (typeof p !== "string" || p.length === 0) {
      throw new VersionStoreError("descriptor.targetPaths entries must be non-empty strings");
    }
  }
  if (typeof descriptor.contentHash !== "string" || descriptor.contentHash.length === 0) {
    throw new VersionStoreError("descriptor.contentHash must be a non-empty string");
  }
}

type TargetCapture = { targetPath: string; status: "absent" } | { targetPath: string; status: "present"; content: string; contentHash: string };

/**
 * Capture one target's baseline. Detects a symlink at the raw (pre-realpath)
 * location before delegating to `canonicalizeTarget` — which itself resolves
 * symlinks for containment purposes and would otherwise erase the fact that
 * the original path was a symlink.
 */
function captureTarget(raw: string, cwd: string, scan: (value: unknown) => SecretScanResult): TargetCapture {
  const rawResolved = resolve(cwd, raw);
  let rawStat: Stats | undefined;
  try {
    rawStat = lstatSync(rawResolved);
  } catch (err) {
    const code = errnoCode(err);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw new VersionStoreError(`failed to inspect baseline target "${rawResolved}": ${(err as Error).message}`, { cause: err });
    }
  }
  if (rawStat?.isSymbolicLink()) {
    throw new VersionStoreError(`refusing to snapshot symlink baseline target "${rawResolved}"`);
  }

  let targetPath: string;
  try {
    targetPath = canonicalizeTarget(raw, cwd);
  } catch (err) {
    if (err instanceof PathGuardError) {
      throw new VersionStoreError(`failed to canonicalize baseline target "${raw}": ${err.message}`, { cause: err });
    }
    throw err;
  }

  let st: Stats | undefined;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { targetPath, status: "absent" };
    }
    throw new VersionStoreError(`failed to stat baseline target "${targetPath}": ${(err as Error).message}`, { cause: err });
  }

  // Defense in depth: canonicalizeTarget already resolves symlinks away, but
  // a race after the pre-check above must still fail closed rather than
  // silently follow the link.
  if (st.isSymbolicLink()) {
    throw new VersionStoreError(`refusing to snapshot symlink baseline target "${targetPath}"`);
  }
  if (st.isDirectory()) {
    throw new VersionStoreError(`refusing to snapshot directory baseline target "${targetPath}"`);
  }
  if (!st.isFile()) {
    throw new VersionStoreError(`refusing to snapshot non-regular-file baseline target "${targetPath}"`);
  }
  if (st.size > MAX_BASELINE_BYTES) {
    throw new VersionStoreError(
      `refusing to snapshot oversize baseline target "${targetPath}" (${st.size} bytes exceeds ${MAX_BASELINE_BYTES})`,
    );
  }

  const buf = readFileSync(targetPath);
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch (err) {
    throw new VersionStoreError(`refusing to snapshot non-UTF8 baseline target "${targetPath}"`, { cause: err });
  }

  const scanResult = scan(content);
  const criticalFindings = scanResult.findings.filter((f) => f.severity === "CRITICAL");
  if (criticalFindings.length > 0) {
    const rules = [...new Set(criticalFindings.map((f) => f.rule))].join(", ");
    throw new VersionStoreError(`refusing to snapshot secret-bearing baseline target "${targetPath}" (rules: ${rules})`);
  }
  if (scanResult.status === "degraded") {
    const kinds = [...new Set(scanResult.errors.map((e) => e.kind))].join(", ");
    throw new VersionStoreError(
      `refusing to snapshot baseline target "${targetPath}": secret scan degraded (${kinds}) — cannot confirm the content is safe to persist`,
    );
  }
  // REVIEW-only findings never block here: fail-closed baseline capture is
  // reserved for confirmed CRITICAL matches and unscannable content.

  const contentHash = createHash("sha256").update(content, "utf8").digest("hex");
  return { targetPath, status: "present", content, contentHash };
}

function ensureRecursiveDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  chmodSync(dir, DIR_MODE);
}

/** Atomically claim `dir` as new. Throws if it already exists (immutability). */
function createExclusiveDir(dir: string): void {
  try {
    mkdirSync(dir, { mode: DIR_MODE });
  } catch (err) {
    if (errnoCode(err) === "EEXIST") {
      throw new VersionStoreError(`snapshot for request "${dir}" already exists — snapshots are immutable`);
    }
    throw new VersionStoreError(`failed to create snapshot directory "${dir}": ${(err as Error).message}`, { cause: err });
  }
  chmodSync(dir, DIR_MODE);
}

function fsyncDirectorySync(dir: string): void {
  let dirFd: number;
  try {
    dirFd = openSync(dir, "r");
  } catch (err) {
    throw new VersionStoreError(`failed to open directory "${dir}" for durability fsync: ${(err as Error).message}`, {
      cause: err,
    });
  }
  try {
    fsyncSync(dirFd);
  } catch (err) {
    throw new VersionStoreError(`failed to fsync directory "${dir}": ${(err as Error).message}`, { cause: err });
  } finally {
    closeSync(dirFd);
  }
}

/**
 * Writes `content` to a brand-new file (`wx` semantics — fails if it
 * already exists) at `FILE_MODE`, then durably flushes it before
 * returning: `fsync`s the file descriptor (bytes on stable storage, not
 * just the page cache) and, separately, `fsync`s the containing
 * directory's own descriptor (POSIX requires this distinct directory
 * fsync to durably persist the new directory ENTRY — a file's own fsync
 * says nothing about whether the entry pointing at it survives a crash).
 * Every artifact this store writes (baselines, decision.json,
 * evidence.json, the metadata.json commit marker, verification.json) goes
 * through this one function, so a crash anywhere after any of those calls
 * returns either finds that artifact durably on disk or never observed a
 * successful return for it.
 */
function writeExclusive(path: string, content: string): void {
  const buf = Buffer.from(content, "utf8");
  let fd: number;
  try {
    fd = openSync(path, "wx", FILE_MODE);
  } catch (err) {
    throw new VersionStoreError(`failed to write snapshot file "${path}": ${(err as Error).message}`, { cause: err });
  }
  try {
    const written = writeSync(fd, buf, 0, buf.length, 0);
    if (written !== buf.length) {
      throw new VersionStoreError(`short write to snapshot file "${path}": wrote ${written} of ${buf.length} bytes`);
    }
    fsyncSync(fd);
  } catch (err) {
    throw err instanceof VersionStoreError
      ? err
      : new VersionStoreError(`failed to write snapshot file "${path}": ${(err as Error).message}`, { cause: err });
  } finally {
    closeSync(fd);
  }
  chmodSync(path, FILE_MODE);
  fsyncDirectorySync(dirname(path));
}

function isTargetBaseline(value: unknown): value is TargetBaseline {
  if (typeof value !== "object" || value === null) return false;
  const baseline = value as Record<string, unknown>;
  if (typeof baseline.targetPath !== "string" || baseline.targetPath.length === 0) return false;
  if (baseline.status === "absent") return true;
  if (baseline.status === "present") {
    return (
      typeof baseline.baselineFile === "string" &&
      /^target-(?:0|[1-9][0-9]*)\.baseline$/.test(baseline.baselineFile) &&
      typeof baseline.contentHash === "string" &&
      /^[0-9a-f]{64}$/.test(baseline.contentHash)
    );
  }
  return false;
}

function isSnapshotRecord(value: unknown): value is SnapshotRecord {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.requestId === "string" &&
    typeof v.toolName === "string" &&
    typeof v.operation === "string" &&
    MUTATION_OPERATIONS[v.operation] === true &&
    Array.isArray(v.targetPaths) &&
    v.targetPaths.every((p) => typeof p === "string") &&
    typeof v.contentHash === "string" &&
    typeof v.timestamp === "string" &&
    Array.isArray(v.targets) &&
    v.targets.every(isTargetBaseline)
  );
}

/** A fully validated, integrity-checked snapshot: its parsed record plus each present target's baseline content, keyed by baseline filename. */
interface CompletedSnapshot {
  record: SnapshotRecord;
  baselineContent: Map<string, string>;
}

/**
 * Read and fully validate a run directory's `metadata.json`, including a
 * hash check of every present target's baseline file. Returns `undefined`
 * only when `metadata.json` itself is absent (an incomplete/never-committed
 * run — `metadata.json` is written last as the commit marker). Any other
 * defect (corrupt JSON, malformed shape, requestId mismatch, missing or
 * tampered baseline file) throws — never silently treated as "no snapshot".
 */
function readCompletedSnapshot(runDir: string, requestId: string): CompletedSnapshot | undefined {
  const metadataPath = join(runDir, METADATA_FILE_NAME);
  if (!existsSync(metadataPath)) return undefined;

  let raw: string;
  try {
    raw = readFileSync(metadataPath, "utf8");
  } catch (err) {
    throw new VersionStoreError(`failed to read snapshot metadata for request "${requestId}": ${(err as Error).message}`, {
      cause: err,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new VersionStoreError(`corrupt snapshot metadata for request "${requestId}"`, { cause: err });
  }
  if (!isSnapshotRecord(parsed) || parsed.requestId !== requestId) {
    throw new VersionStoreError(`malformed snapshot metadata for request "${requestId}"`);
  }

  const baselineContent = new Map<string, string>();
  for (const t of parsed.targets) {
    if (t.status !== "present") continue;
    const baselinePath = join(runDir, t.baselineFile);
    let content: string;
    try {
      content = readFileSync(baselinePath, "utf8");
    } catch (err) {
      throw new VersionStoreError(
        `failed to read baseline file for target "${t.targetPath}" in request "${requestId}": ${(err as Error).message}`,
        { cause: err },
      );
    }
    const actualHash = createHash("sha256").update(content, "utf8").digest("hex");
    if (actualHash !== t.contentHash) {
      throw new VersionStoreError(
        `baseline integrity check failed for target "${t.targetPath}" in request "${requestId}": stored content does not match recorded hash`,
      );
    }
    baselineContent.set(t.baselineFile, content);
  }

  return { record: parsed, baselineContent };
}

export function createVersionStore(options: VersionStoreOptions): VersionStore {
  if (typeof options?.stateDir !== "string" || options.stateDir.length === 0) {
    throw new VersionStoreError("options.stateDir must be a non-empty string");
  }
  const stateDir = options.stateDir;
  const clock = options.clock ?? (() => new Date());
  const scan = options.scanSecrets ?? defaultScanSecrets;
  const maxRuns = options.maxRuns ?? DEFAULT_MAX_RUNS;
  if (!Number.isInteger(maxRuns) || maxRuns < 1) {
    throw new VersionStoreError("options.maxRuns must be a positive integer");
  }
  const runsDir = join(stateDir, "runs");

  function reuseExistingSnapshot(runDir: string, requestId: string, descriptor: MutationDescriptor): SnapshotRecord {
    const completed = readCompletedSnapshot(runDir, requestId);
    if (!completed) {
      throw new VersionStoreError(
        `run directory for request "${requestId}" exists without a completed snapshot — refusing to reuse or overwrite (fail closed)`,
      );
    }
    const { record: existing } = completed;

    const cwd = process.cwd();
    let candidateTargetPaths: string[];
    try {
      candidateTargetPaths = descriptor.targetPaths.map((raw) => canonicalizeTarget(raw, cwd));
    } catch (err) {
      if (err instanceof PathGuardError) {
        throw new VersionStoreError(
          `failed to canonicalize baseline target for request "${requestId}": ${err.message}`,
          { cause: err },
        );
      }
      throw err;
    }

    const sameDescriptor =
      existing.toolName === descriptor.toolName &&
      existing.operation === descriptor.operation &&
      existing.contentHash === descriptor.contentHash &&
      existing.targetPaths.length === candidateTargetPaths.length &&
      existing.targetPaths.every((p, i) => p === candidateTargetPaths[i]);

    if (!sameDescriptor) {
      throw new VersionStoreError(
        `snapshot for request "${requestId}" already exists with a different descriptor — snapshots are immutable`,
      );
    }

    return existing;
  }

  function snapshot(requestId: string, descriptor: MutationDescriptor, decision?: SnapshotDecisionInfo): SnapshotRecord {
    validateRequestId(requestId);
    validateDescriptor(descriptor);

    const runDir = join(runsDir, requestId);
    if (existsSync(runDir)) {
      return reuseExistingSnapshot(runDir, requestId, descriptor);
    }

    const cwd = process.cwd();
    const captures = descriptor.targetPaths.map((raw) => captureTarget(raw, cwd, scan));
    const timestamp = clock().toISOString();

    const targets: TargetBaseline[] = captures.map((c, i) =>
      c.status === "absent"
        ? { targetPath: c.targetPath, status: "absent" }
        : { targetPath: c.targetPath, status: "present", baselineFile: `target-${i}.baseline`, contentHash: c.contentHash },
    );

    const record: SnapshotRecord = {
      requestId,
      toolName: descriptor.toolName,
      operation: descriptor.operation,
      targetPaths: captures.map((c) => c.targetPath),
      contentHash: descriptor.contentHash,
      timestamp,
      targets,
    };

    ensureRecursiveDir(stateDir);
    ensureRecursiveDir(runsDir);
    const existingRuns = readdirSync(runsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
    if (existingRuns >= maxRuns) {
      throw new VersionStoreError(`snapshot retention limit reached (${maxRuns} runs); archive or remove an old run first`);
    }
    createExclusiveDir(runDir);

    for (let i = 0; i < captures.length; i++) {
      const capture = captures[i]!;
      const target = targets[i]!;
      if (capture.status === "present" && target.status === "present") {
        writeExclusive(join(runDir, target.baselineFile), capture.content);
      }
    }

    const decisionRecord = {
      requestId,
      decision: "approved",
      createdAt: decision?.createdAt,
      approvedAt: decision?.approvedAt,
      expiresAt: decision?.expiresAt,
      capturedAt: timestamp,
    };
    writeExclusive(join(runDir, DECISION_FILE_NAME), JSON.stringify(decisionRecord, null, 2));

    const evidenceRecord = {
      requestId,
      stage: 1,
      channel: "interactive_human_approval",
      statement:
        "Approved via the Skill Coach's interactive /coach approve command after human review of the pending request's identity metadata (tool, operation, target paths, content hash). Stage 1 does not run automated tests or independently verify the mutation's semantic correctness — this record reflects human sign-off on the reviewed metadata, not substantive evidence of correctness.",
      capturedAt: timestamp,
    };
    writeExclusive(join(runDir, EVIDENCE_FILE_NAME), JSON.stringify(evidenceRecord, null, 2));

    // Written last so its presence is the commit marker: a crash between
    // baseline/decision/evidence writes and this line leaves
    // `readCompletedSnapshot`/`loadRollback` reporting "no snapshot" rather
    // than surfacing a partially-written record.
    writeExclusive(join(runDir, METADATA_FILE_NAME), JSON.stringify(record, null, 2));

    return record;
  }

  function loadRollback(requestId: string): RollbackCandidate | undefined {
    validateRequestId(requestId);
    const runDir = join(runsDir, requestId);
    const completed = readCompletedSnapshot(runDir, requestId);
    if (!completed) return undefined;
    const { record, baselineContent } = completed;

    const targets: RollbackTarget[] = record.targets.map((t) =>
      t.status === "absent"
        ? { targetPath: t.targetPath, status: "absent" }
        : {
            targetPath: t.targetPath,
            status: "present",
            priorContent: baselineContent.get(t.baselineFile)!,
            expectedHash: t.contentHash,
          },
    );

    return {
      requestId: record.requestId,
      toolName: record.toolName,
      operation: record.operation,
      timestamp: record.timestamp,
      targets,
    };
  }

  function recordOutcome(requestId: string, outcome: "success" | "failure", finalizedAt: string): void {
    validateRequestId(requestId);
    const runDir = join(runsDir, requestId);
    if (!existsSync(runDir)) return; // never snapshotted (e.g. Hindsight) — stays unsnapshotted
    const verificationPath = join(runDir, VERIFICATION_FILE_NAME);
    if (existsSync(verificationPath)) return; // outcome already recorded — terminal, never rewritten

    const record = { requestId, outcome, finalizedAt, recordedAt: clock().toISOString() };
    try {
      writeExclusive(verificationPath, JSON.stringify(record, null, 2));
    } catch (err) {
      // Benign race: another writer recorded it between the existsSync
      // check above and this write. Anything else still fails closed.
      if (existsSync(verificationPath)) return;
      throw err;
    }
  }

  return { snapshot, loadRollback, recordOutcome };
}
