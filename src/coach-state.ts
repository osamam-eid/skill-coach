// Minimal local persistence for `coach_observe` records.
//
// Owns exactly one concern: writing observation JSONL lines to disk with
// restrictive permissions. Does not know about grants, mutations, or
// protected paths — those live in the sibling core modules (path-guard.ts,
// mutation.ts, ledger.ts, guard.ts).

import { appendFile, chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { scanPortability, type PortabilityFinding, type PortabilityScanError } from "./portability-lint";
import { scanSecrets, type ScanError, type SecretFinding } from "./secret-scan";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
export const OBSERVATIONS_FILE_NAME = "observations.jsonl";

/** Ensures the coach state directory exists and is restricted to the owner (0700). */
export async function ensureCoachStateDir(stateDir: string): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: DIR_MODE });
  await chmod(stateDir, DIR_MODE);
}

/**
 * Raised by `appendObservationLine` when the parsed line trips a CRITICAL
 * secret finding, a degraded secret scan (partial-scan errors, even with no
 * CRITICAL finding), or the portability scan. REVIEW-severity secret
 * findings never trigger this — this is not the tool-call guard, which is
 * the actual approval boundary. Never carries the offending value — only
 * the same `{rule, path}` shape the scanners themselves return, plus the
 * scan-error kinds on a degraded scan.
 */
export class UnscannedObservationRejectedError extends Error {
  constructor(
    public readonly secretFindings: SecretFinding[],
    public readonly portabilityFindings: PortabilityFinding[],
    public readonly secretScanErrors: ScanError[] = [],
    public readonly portabilityScanErrors: PortabilityScanError[] = [],
  ) {
    const secretPart =
      secretFindings.length > 0
        ? secretFindings.map((f) => f.rule).join(", ")
        : secretScanErrors.length > 0
          ? `degraded: ${secretScanErrors.map((e) => e.kind).join(", ")}`
          : "none";
    const portabilityPart =
      portabilityFindings.length > 0
        ? portabilityFindings.map((f) => f.rule).join(", ")
        : portabilityScanErrors.length > 0
          ? `degraded: ${portabilityScanErrors.map((e) => e.kind).join(", ")}`
          : "none";
    super(`refusing to persist observation: failed secret scan (${secretPart}) / portability scan (${portabilityPart})`);
    this.name = "UnscannedObservationRejectedError";
  }
}

/**
 * Appends one observation JSONL line, keeping the log file at 0600.
 *
 * This is the last boundary before content reaches disk, so — unlike
 * `observation.ts#buildStoredObservation`'s scan hooks, which are optional
 * DI so existing/future callers can opt in — the scan here is neither
 * optional nor injected: `scanSecrets`/`scanPortability` are imported
 * directly and run unconditionally against the parsed line on every call.
 * A caller cannot pass a permissive stub scanner to bypass this the way it
 * could with an injected dependency, and `runCoachObserve`'s earlier
 * `deps.scanSecrets` pre-check (handlers.ts) is deliberately *not* the only
 * thing standing between untrusted content and disk: a caller that
 * hand-constructs a `StoredObservation` object literal — bypassing both
 * that pre-check and `buildStoredObservation` entirely, which TypeScript's
 * structural typing cannot prevent — still gets scanned right here, and
 * still gets rejected if the content is secret- or portability-shaped.
 *
 * This does re-scan content `runCoachObserve` already scanned once
 * upstream in the normal path; that redundancy is the point (defense in
 * depth against a future caller that skips the upstream step), not a bug.
 *
 * Not a transaction: `JSON.parse` + scan + write are three separate steps
 * with no rollback if the process dies mid-write, and this module still
 * trusts its caller for everything the scanners don't cover (well-formed
 * JSON, correct `stateDir`, etc.) — nothing in this codebase claims
 * otherwise.
 */
export async function appendObservationLine(stateDir: string, line: string): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    throw new Error(`appendObservationLine: refusing to persist non-JSON content (${(err as Error).message})`);
  }

  const secretScan = scanSecrets(parsed);
  const criticalFindings = secretScan.findings.filter((f) => f.severity === "CRITICAL");
  const secretScanErrors = secretScan.status === "degraded" ? secretScan.errors : [];
  const portabilityScan = scanPortability(parsed);
  if (
    criticalFindings.length > 0 ||
    secretScanErrors.length > 0 ||
    portabilityScan.findings.length > 0 ||
    portabilityScan.errors.length > 0
  ) {
    throw new UnscannedObservationRejectedError(criticalFindings, portabilityScan.findings, secretScanErrors, portabilityScan.errors);
  }

  await ensureCoachStateDir(stateDir);
  const filePath = join(stateDir, OBSERVATIONS_FILE_NAME);
  await appendFile(filePath, `${line}\n`, { mode: FILE_MODE });
  await chmod(filePath, FILE_MODE);
}
