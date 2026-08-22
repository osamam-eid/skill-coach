// Isolated candidate-evaluation workspace lifecycle for the Skill Coach
// (Stage 3, slice B).
//
// Owns exactly: creating/reading `<stateDir>/runs/<runId>/` directories
// (each with a `candidate/` subdirectory for in-progress skill bytes),
// sealing a run by hashing everything under `candidate/` — using the same
// per-file-hash + combined-hash algorithm as `scripts/hash-bundle.ts`'s
// package manifest, so a sealed run's `combinedHash` is directly
// comparable to that script's output — and classifying whether an
// arbitrary absolute path falls inside a *sealed* run's `candidate/`
// directory. That classifier is consumed by the tool-interception layer
// wired in `index.ts` (slice C): it is deliberately narrower and additive
// to `src/mutation.ts`/`src/path-guard.ts` (both frozen), never imports
// them, and never redefines their protected-mutation semantics.
//
// fs discipline mirrors `src/version-store.ts`/`src/coach-state.ts`
// exactly: 0700 directories, 0600 files, fail-loud on unexpected storage
// state (never silently reinterpreted as "unknown"). No LLM calls, no
// network, no secret-scanning — this module persists only hashes and
// structural metadata, never human-authored text (case descriptions,
// subjects, etc. are slice A's concern in `evaluation.ts`/
// `evaluation-store.ts`).
//
// NOTE (reported upstream as a possible contract gap, not fixed here since
// `src/version-store.ts` is frozen): `<stateDir>/runs/` is the SAME
// directory `version-store.ts` already uses for its own request-id-keyed
// mutation snapshots (`<stateDir>/runs/<requestId>/`, see
// `createVersionStore`'s `runsDir`). Both producers write immutable,
// uniquely-named subdirectories into one shared namespace using
// independent id generators (a mutation mints a tool-call `requestId`; a
// run mints a `runId` via `deps.newId()`), with no coordination between
// the two id spaces. In practice both ids are expected to be
// high-entropy/unique, so accidental collision is unlikely, but nothing
// today prevents it structurally, and neither module's exclusive-directory
// creation would produce a friendly error if it happened (version-store
// would throw "snapshot ... already exists with a different descriptor";
// this module throws `run_id_collision`). Consider a dedicated
// `<stateDir>/eval-runs/` directory for run workspaces in a follow-up.

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RunHandle, SealResult } from "./stage3-types";
import { SANDBOX_EXECUTION_REQUEST_TYPE } from "./stage3-types";

export { SANDBOX_EXECUTION_REQUEST_TYPE };

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const RUN_METADATA_FILE_NAME = "run.json";
const CANDIDATE_DIR_NAME = "candidate";
/** Mirrors `version-store.ts`'s `REQUEST_ID_RE`: safe charset only, never path separators or `..`. */
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export type RunWorkspaceErrorCode =
  | "invalid_run_id"
  | "run_id_collision"
  | "unknown_run"
  | "already_sealed"
  | "empty_candidate"
  | "sandbox_approval_required"
  | "corrupt_run_metadata"
  | "unsupported_entry_type";

/** Thrown for both expected control-flow failures (already sealed, empty candidate, missing sandbox approval) and unexpected storage failures — always fail closed. */
export class RunWorkspaceError extends Error {
  readonly code: RunWorkspaceErrorCode;
  readonly cause?: unknown;

  constructor(code: RunWorkspaceErrorCode, message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "RunWorkspaceError";
    this.code = code;
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

interface RunMetadataOpen {
  runId: string;
  createdAt: string;
  state: "open";
}

interface RunMetadataSealed {
  runId: string;
  createdAt: string;
  state: "sealed";
  sealedAt: string;
  files: Record<string, string>;
  combinedHash: string;
  codeBearing: boolean;
}

type RunMetadata = RunMetadataOpen | RunMetadataSealed;


function validateRunId(runId: string): void {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) {
    throw new RunWorkspaceError("invalid_run_id", `run id "${String(runId)}" must match ${RUN_ID_RE}`);
  }
}

function ensureRecursiveDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  chmodSync(dir, DIR_MODE);
}

/** Atomically claim `dir` as new. Throws if it already exists (immutability), mirroring `version-store.ts`'s `createExclusiveDir`. */
function createExclusiveDir(dir: string, runId: string): void {
  try {
    mkdirSync(dir, { mode: DIR_MODE });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new RunWorkspaceError("run_id_collision", `run directory for id "${runId}" already exists`);
    }
    throw new RunWorkspaceError("corrupt_run_metadata", `failed to create run directory "${dir}": ${(err as Error).message}`, { cause: err });
  }
  chmodSync(dir, DIR_MODE);
}

function writeMetadata(runDir: string, meta: RunMetadata): void {
  const path = join(runDir, RUN_METADATA_FILE_NAME);
  writeFileSync(path, JSON.stringify(meta, null, 2), { mode: FILE_MODE });
  chmodSync(path, FILE_MODE);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRunMetadata(value: unknown): value is RunMetadata {
  if (!isPlainObject(value)) return false;
  if (typeof value.runId !== "string" || typeof value.createdAt !== "string") return false;
  if (value.state === "open") return true;
  if (value.state === "sealed") {
    return (
      typeof value.sealedAt === "string" &&
      typeof value.combinedHash === "string" &&
      typeof value.codeBearing === "boolean" &&
      isPlainObject(value.files) &&
      Object.values(value.files).every((h) => typeof h === "string")
    );
  }
  return false;
}

function readMetadata(runDir: string): RunMetadata | null {
  const path = join(runDir, RUN_METADATA_FILE_NAME);
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new RunWorkspaceError("corrupt_run_metadata", `run metadata at "${path}" is not valid JSON`, { cause: err });
  }
  if (!isRunMetadata(parsed)) {
    throw new RunWorkspaceError("corrupt_run_metadata", `run metadata at "${path}" has an unexpected shape`);
  }
  return parsed;
}

/**
 * Create a new isolated run workspace: `<stateDir>/runs/<runId>/candidate/`
 * plus a `run.json` metadata file recording `{ runId, createdAt, state:
 * "open" }`. `deps.newId` mints the run id (validated against the same
 * safe-charset rule `version-store.ts` uses for request ids); `deps.now`
 * is the injectable clock. Fails loud (never silently reuses) if the
 * minted id already has a run directory.
 */
export function createRun(stateDir: string, deps: { newId: () => string; now: () => Date }): RunHandle {
  const runId = deps.newId();
  validateRunId(runId);

  const runsDir = join(stateDir, "runs");
  const runDir = join(runsDir, runId);
  const candidateDir = join(runDir, CANDIDATE_DIR_NAME);

  ensureRecursiveDir(stateDir);
  ensureRecursiveDir(runsDir);
  createExclusiveDir(runDir, runId);
  createExclusiveDir(candidateDir, runId);

  const meta: RunMetadataOpen = { runId, createdAt: deps.now().toISOString(), state: "open" };
  writeMetadata(runDir, meta);

  return { runId: meta.runId, runDir, candidateDir: join(runDir, CANDIDATE_DIR_NAME), state: meta.state };
}

/** Reads `<stateDir>/runs/<runId>/run.json`. Returns `null` only when the run id is unknown (no metadata file); malformed metadata for a run id that DOES exist fails loud. */
export function getRun(stateDir: string, runId: string): RunHandle | null {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) return null;
  const runDir = join(stateDir, "runs", runId);
  const meta = readMetadata(runDir);
  if (!meta) return null;
  return { runId: meta.runId, runDir, candidateDir: join(runDir, CANDIDATE_DIR_NAME), state: meta.state };
}

/**
 * Re-reads `<stateDir>/runs/<runId>/run.json` fresh from disk and returns
 * the sealed metadata (`files` + `combinedHash` + `codeBearing`) — the
 * authoritative source `guard.ts#verifyProposalContentBinding` and
 * `verifySealedCandidateContent` (below) bind grant mutations to. `null`
 * for an unknown run id OR a run that has never been sealed (an `"open"`
 * run has no proven bytes to bind against). Never trusts a caller-
 * supplied copy of a seal — every call re-reads the file.
 */
export function getSealedRun(stateDir: string, runId: string): SealResult | null {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) return null;
  const runDir = join(stateDir, "runs", runId);
  const meta = readMetadata(runDir);
  if (!meta || meta.state !== "sealed") return null;
  return { runId: meta.runId, files: meta.files, combinedHash: meta.combinedHash, codeBearing: meta.codeBearing };
}

export type SealedCandidateVerification =
  | { ok: true; fileHash: string; combinedHash: string }
  | { ok: false; reason: "unknown_or_unsealed_run" | "unknown_candidate_path" | "candidate_file_unreadable" | "candidate_bytes_tampered" | "content_mismatch" };

/**
 * Proves that `content` is byte-identical to the sealed candidate file at
 * `relPath` inside run `runId` — the Defect 1 binding primitive. Re-reads
 * sealed metadata fresh via {@link getSealedRun} (never a caller-supplied
 * hash) AND re-hashes the ACTUAL on-disk candidate bytes via
 * `deps.hashFile` (production: `scripts/hash-bundle.ts#hashBundleFile`,
 * the exact algorithm `sealRun` hashed with) before trusting either —
 * this catches both a rewritten `run.json` and candidate bytes changed on
 * disk after sealing. Fails closed on any run/path/hash mismatch; never
 * guesses which file `content` might correspond to.
 */
export function verifySealedCandidateContent(
  stateDir: string,
  runId: string,
  relPath: string,
  content: string,
  deps: { hashFile: (path: string) => string },
): SealedCandidateVerification {
  const seal = getSealedRun(stateDir, runId);
  if (!seal) return { ok: false, reason: "unknown_or_unsealed_run" };

  const sealedHash = seal.files[relPath];
  if (sealedHash === undefined) return { ok: false, reason: "unknown_candidate_path" };

  const candidateDir = join(stateDir, "runs", runId, CANDIDATE_DIR_NAME);
  let onDiskHash: string;
  try {
    onDiskHash = deps.hashFile(join(candidateDir, relPath));
  } catch {
    return { ok: false, reason: "candidate_file_unreadable" };
  }
  if (onDiskHash !== sealedHash) return { ok: false, reason: "candidate_bytes_tampered" };

  const contentHash = createHash("sha256").update(content, "utf8").digest("hex");
  if (contentHash !== sealedHash) return { ok: false, reason: "content_mismatch" };

  return { ok: true, fileHash: sealedHash, combinedHash: seal.combinedHash };
}

/** True for a relative candidate path that is documentation-only (never requires sandbox approval): `SKILL.md`, any `*.md`, or anything under `references/`. Everything else — including unrecognized file types — is treated as code-bearing (fail-safe: sandbox approval is the safer default for anything not affirmatively known to be pure documentation). */
function isDocOnlyRelPath(relPath: string): boolean {
  if (relPath === "SKILL.md") return true;
  if (relPath.endsWith(".md")) return true;
  if (relPath === "references" || relPath.startsWith("references/")) return true;
  return false;
}

/** Recursively lists every regular file under `candidateDir`, as sorted POSIX-style relative paths. Refuses (fail loud) on symlinks or other non-file/non-directory entries — candidate bundles are hashed for integrity binding and must not depend on filesystem indirection. */
function listCandidateFilesSorted(candidateDir: string): string[] {
  const results: string[] = [];
  function walk(dir: string, relPrefix: string): void {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const entryRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const entryAbs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(entryAbs, entryRel);
      } else if (entry.isFile()) {
        results.push(entryRel);
      } else {
        throw new RunWorkspaceError("unsupported_entry_type", `candidate entry "${entryRel}" is not a regular file or directory (symlinks are refused)`);
      }
    }
  }
  walk(candidateDir, "");
  results.sort();
  return results;
}

/**
 * Seals a run: hashes every file under `candidate/` via `deps.hashFile`
 * (inject `scripts/hash-bundle.ts`'s `hashBundleFile` in production; a fake
 * in tests), combines those hashes with the EXACT algorithm
 * `scripts/hash-bundle.ts#buildPackageManifest` uses for its package
 * manifest (sha256 over the sorted `"relPath:hash"` lines, joined by `\n`)
 * so the two are directly comparable, and determines `codeBearing` (see
 * {@link isDocOnlyRelPath}). A code-bearing run REFUSES to seal
 * (`sandbox_approval_required`) unless `deps.sandboxApproved(runId)` is
 * true. On success, rewrites `run.json` to `state: "sealed"` with the seal
 * timestamp, file hashes, combined hash, and `codeBearing` flag.
 */
export function sealRun(
  stateDir: string,
  runId: string,
  deps: { hashFile: (path: string) => string; sandboxApproved: (runId: string) => boolean },
): SealResult {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) {
    throw new RunWorkspaceError("unknown_run", `no run with id "${runId}"`);
  }
  const runDir = join(stateDir, "runs", runId);
  const meta = readMetadata(runDir);
  if (!meta) {
    throw new RunWorkspaceError("unknown_run", `no run with id "${runId}"`);
  }
  if (meta.state === "sealed") {
    throw new RunWorkspaceError("already_sealed", `run "${runId}" is already sealed`);
  }

  const candidateDir = join(runDir, CANDIDATE_DIR_NAME);
  const relPaths = listCandidateFilesSorted(candidateDir);
  if (relPaths.length === 0) {
    throw new RunWorkspaceError("empty_candidate", `run "${runId}" has no files under candidate/`);
  }

  const codeBearing = relPaths.some((rel) => !isDocOnlyRelPath(rel));
  if (codeBearing && !deps.sandboxApproved(runId)) {
    throw new RunWorkspaceError(
      "sandbox_approval_required",
      `run "${runId}" contains code-bearing files and has no recorded sandbox-execution approval`,
    );
  }

  const files: Record<string, string> = {};
  for (const rel of relPaths) {
    files[rel] = deps.hashFile(join(candidateDir, rel));
  }
  const combinedHash = createHash("sha256")
    .update(relPaths.map((rel) => `${rel}:${files[rel]}`).join("\n"), "utf8")
    .digest("hex");

  const sealedMeta: RunMetadataSealed = {
    runId,
    createdAt: meta.createdAt,
    state: "sealed",
    sealedAt: new Date().toISOString(),
    files,
    combinedHash,
    codeBearing,
  };
  writeMetadata(runDir, sealedMeta);

  return { runId, files, combinedHash, codeBearing };
}

/**
 * Classifies whether `absPath` falls inside a SEALED run's `candidate/`
 * directory. Consumed by `index.ts`'s tool-call interception (slice C) as
 * an additive check alongside the existing (frozen) `mutation.ts`/
 * `guard.ts` protected-mutation classification — never replaces it.
 *
 * Lexical containment only (`path.resolve` + `path.relative`, never a
 * string prefix test), so `..` segments anywhere in `absPath` normalize
 * before the containment check and can never be misclassified as "inside"
 * `<stateDir>/runs/`. Open runs, unknown runs, and paths outside
 * `<stateDir>/runs/<runId>/candidate/` (including `run.json` itself) are
 * never protected.
 */
export function classifyRunWrite(absPath: string, stateDir: string): { protected: boolean; reason?: string } {
  const runsDir = resolve(join(stateDir, "runs"));
  const resolvedTarget = resolve(absPath);
  const relToRuns = relative(runsDir, resolvedTarget);

  if (relToRuns === "" || relToRuns.startsWith("..") || isAbsolute(relToRuns)) {
    return { protected: false };
  }

  const segments = relToRuns.split(sep);
  const runId = segments[0];
  if (!runId || segments.length < 2 || segments[1] !== CANDIDATE_DIR_NAME || !RUN_ID_RE.test(runId)) {
    return { protected: false };
  }

  const handle = getRun(stateDir, runId);
  if (!handle || handle.state !== "sealed") {
    return { protected: false };
  }

  return { protected: true, reason: "sealed_run" };
}
