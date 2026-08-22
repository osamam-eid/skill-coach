// Pure, dependency-injected helpers for the `coach_observe` tool.
//
// No OMP runtime access, no provider calls, no filesystem I/O here — callers
// (index.ts) inject a clock/id factory and perform persistence themselves.
// Mirrors the minimal evidence-only observation shape from the Skill Coach
// plan (Component 4): six observation kinds, evidence references, a
// verification statement, affected artifacts, and an impact level. Never
// stores raw transcript content — only short labels and reference strings.

import type { PortabilityFinding, PortabilityResult, PortabilityScanError } from "./portability-lint";
import type { ScanError, SecretFinding, SecretScanResult } from "./secret-scan";
import type { CoachObservation, ObservationImpact, ObservationKind } from "./types";

/** The exact six observation kinds accepted by `coach_observe` (plan Component 4). */
export const OBSERVATION_KINDS: readonly ObservationKind[] = [
  "verified_solution",
  "user_correction",
  "skill_failure",
  "stale_guidance",
  "repeated_pattern",
  "agent_change",
] as const;

const IMPACT_LEVELS: readonly ObservationImpact[] = ["low", "medium", "high"] as const;

/** Raw, unvalidated input shape accepted from the `coach_observe` tool call. */
export interface ObservationInput {
  kind?: unknown;
  subject?: unknown;
  evidenceRefs?: unknown;
  verification?: unknown;
  affectedArtifacts?: unknown;
  impact?: unknown;
}

export interface ObservationValidationError {
  field: string;
  message: string;
}

export type ObservationValidationResult =
  | { ok: true; value: CoachObservation }
  | { ok: false; errors: ObservationValidationError[] };

const MAX_SHORT_FIELD_LENGTH = 200;
const MAX_LONG_FIELD_LENGTH = 2000;
const MAX_REF_COUNT = 32;
const MAX_ARTIFACT_COUNT = 32;

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

function isStringArray(value: unknown, maxItems: number, maxItemLength: number): value is string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxItems) return false;
  return value.every((item) => isNonEmptyString(item, maxItemLength));
}

/**
 * Validates a raw `coach_observe` payload against the plan's minimal evidence
 * schema. Purely structural — never inspects content for secrets; that is
 * the caller's job via `secret-scan.ts` before persistence.
 */
export function validateObservation(input: ObservationInput): ObservationValidationResult {
  const errors: ObservationValidationError[] = [];

  if (typeof input.kind !== "string" || !OBSERVATION_KINDS.includes(input.kind as ObservationKind)) {
    errors.push({ field: "kind", message: `must be one of: ${OBSERVATION_KINDS.join(", ")}` });
  }

  if (!isNonEmptyString(input.subject, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({
      field: "subject",
      message: `must be a non-empty string up to ${MAX_SHORT_FIELD_LENGTH} chars`,
    });
  }

  if (!isStringArray(input.evidenceRefs, MAX_REF_COUNT, MAX_LONG_FIELD_LENGTH)) {
    errors.push({
      field: "evidenceRefs",
      message: `must be a non-empty array of up to ${MAX_REF_COUNT} strings`,
    });
  }

  if (!isNonEmptyString(input.verification, MAX_LONG_FIELD_LENGTH)) {
    errors.push({
      field: "verification",
      message: `must be a non-empty string up to ${MAX_LONG_FIELD_LENGTH} chars`,
    });
  }

  if (!isStringArray(input.affectedArtifacts, MAX_ARTIFACT_COUNT, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({
      field: "affectedArtifacts",
      message: `must be a non-empty array of up to ${MAX_ARTIFACT_COUNT} strings`,
    });
  }

  if (typeof input.impact !== "string" || !IMPACT_LEVELS.includes(input.impact as ObservationImpact)) {
    errors.push({ field: "impact", message: `must be one of: ${IMPACT_LEVELS.join(", ")}` });
  }

  if (errors.length > 0) return { ok: false, errors };

  const value = {
    kind: input.kind as ObservationKind,
    subject: (input.subject as string).trim(),
    evidenceRefs: (input.evidenceRefs as string[]).map((s) => s.trim()),
    verification: (input.verification as string).trim(),
    affectedArtifacts: (input.affectedArtifacts as string[]).map((s) => s.trim()),
    impact: input.impact as ObservationImpact,
  } as CoachObservation;

  return { ok: true, value };
}

/** A validated observation plus the identifiers needed to persist and display it. */
export interface StoredObservation {
  id: string;
  recordedAt: string;
  observation: CoachObservation;
}

/**
 * Raised by `buildStoredObservation` when `deps.scanSecrets`/`deps.scanPortability`
 * are supplied and either finds a CRITICAL secret, a degraded secret scan
 * (partial-scan errors, even with no CRITICAL finding), or any portability
 * finding. REVIEW-severity secret findings never trigger this — this is not
 * the tool-call guard, which is the actual approval boundary. Never carries
 * the offending value — only the same `{rule, path}` shape the scanners
 * themselves return, plus the scan-error kinds on a degraded scan.
 */
export class ObservationScanRejectedError extends Error {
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
          ? `degraded:${secretScanErrors.map((e) => e.kind).join(",")}`
          : "";
    const portabilityPart =
      portabilityFindings.length > 0
        ? portabilityFindings.map((f) => f.rule).join(", ")
        : portabilityScanErrors.length > 0
          ? `degraded:${portabilityScanErrors.map((e) => e.kind).join(",")}`
          : "";
    super(`observation failed pre-persistence scan: secrets=[${secretPart}] portability=[${portabilityPart}]`);
    this.name = "ObservationScanRejectedError";
  }
}

export interface ObservationRecordDeps {
  newId: () => string;
  now: () => Date;
  /**
   * Optional secret/portability scan hooks. `runCoachObserve` (handlers.ts)
   * today scans `validation.value` itself, externally, via `deps.scanSecrets`,
   * before ever calling this function — that pre-check is what currently
   * keeps secret-shaped content out of a `StoredObservation`. These two are
   * the matching extension point *inside* this function: when a caller
   * supplies them (both, or either), `buildStoredObservation` re-runs the
   * same scans against `observation` itself and throws
   * `ObservationScanRejectedError` instead of returning a record if either
   * finds anything, rather than trusting every current and future caller to
   * remember the external pre-check. Callers that omit them (this file's
   * own pre-existing tests, and any caller that has already scanned
   * upstream) get the original unconditional-build behavior — this stays
   * backward compatible rather than making the scan a hard requirement here.
   *
   * `coach-state.ts#appendObservationLine` is the actual non-bypassable
   * boundary: it re-scans on every write unconditionally (real imports, not
   * injected), specifically because a caller can always hand-construct a
   * `StoredObservation` object literal that skips this function entirely —
   * TypeScript's structural typing cannot prevent that. This extension
   * point exists so a caller that *does* go through `buildStoredObservation`
   * fails fast, with the full finding detail, before ever reaching the
   * disk-write boundary.
   */
  scanSecrets?: (value: unknown) => SecretScanResult;
  scanPortability?: (value: unknown) => PortabilityResult;
}

/**
 * Builds the minimal, non-sensitive record persisted for one observation.
 * Throws `ObservationScanRejectedError` if `deps.scanSecrets`/`deps.scanPortability`
 * are supplied and either finds anything against `observation` — see
 * `ObservationRecordDeps` for why these are optional here but not at the
 * `coach-state.ts` persistence boundary.
 */
export function buildStoredObservation(
  observation: CoachObservation,
  deps: ObservationRecordDeps,
): StoredObservation {
  const secretScan = deps.scanSecrets?.(observation);
  const criticalFindings = secretScan?.findings.filter((f) => f.severity === "CRITICAL") ?? [];
  const secretScanErrors = secretScan?.status === "degraded" ? secretScan.errors : [];
  const portabilityScan = deps.scanPortability?.(observation);
  const portabilityFindings = portabilityScan?.findings ?? [];
  const portabilityScanErrors = portabilityScan?.errors ?? [];
  if (criticalFindings.length > 0 || secretScanErrors.length > 0 || portabilityFindings.length > 0 || portabilityScanErrors.length > 0) {
    throw new ObservationScanRejectedError(criticalFindings, portabilityFindings, secretScanErrors, portabilityScanErrors);
  }

  return {
    id: deps.newId(),
    recordedAt: deps.now().toISOString(),
    observation,
  };
}

/** Renders a display-only, metadata-only summary line — never raw evidence content. */
export function formatObservationSummary(record: StoredObservation): string {
  const { id, recordedAt, observation } = record;
  return `${id} [${recordedAt}] ${observation.kind} impact=${observation.impact} subject="${observation.subject}" artifacts=${observation.affectedArtifacts.join(",")}`;
}
