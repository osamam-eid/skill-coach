// Stage 4 canary-window lifecycle: recomputing status from the append-only
// `canaries.jsonl` log, validating one reported qualifying use, and
// assembling the rollback proposal a regression triggers.
//
// No stored mutable state: `CanaryStatus` is always recomputed from the
// log lines (`computeSnapshots`), never persisted directly, matching the
// evaluation verdict's trust model (`evaluation-store.ts`). Persistence
// itself (`readCanaryLines`/`appendCanaryLine`) lives in `publication.ts`;
// this module depends on it for I/O and never talks to disk directly (see
// `publication.ts`'s module doc for why the dependency does not go the
// other way). `recordCanaryUse` is the only place a regression can produce
// a rollback draft, and it always routes that draft through the EXISTING
// Stage 2 `validateProposal` (`./proposal`) and `appendProposalRecord`
// (injected) — never a bespoke persistence or validation path.

import { validateProposal, type ProposalInput } from "./proposal";
import type { SecretScanResult } from "./secret-scan";
import { appendCanaryLine, CanaryStoreError, readCanaryLines } from "./publication";
import type {
  CanaryLine,
  CanaryOpenedLine,
  CanarySnapshot,
  CanaryStatus,
  CanaryUseInput,
  CanaryUseLine,
  CanaryValidationError,
  RecordCanaryUseResult,
  RollbackDraft,
  StoredProposalRecord,
} from "./stage4-types";

const MAX_FIELD_LENGTH = 2000;

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

/**
 * Recomputes the status of every canary present in `lines` from scratch.
 * Groups lines by `canaryId`; a `canary_use` line whose `canaryId` has no
 * matching `canary_opened` line is silently ignored (defensive — the
 * append-only writers here never produce that shape). Lifecycle rule:
 * any recorded regression -> permanently "regression_pending" (no
 * un-regress, even if later "ok" uses are somehow recorded); otherwise
 * `okUses >= requiredUses` -> "passed"; otherwise "open".
 */
export function computeSnapshots(lines: CanaryLine[]): CanarySnapshot[] {
  const opened = new Map<string, CanaryOpenedLine>();
  const usesByCanary = new Map<string, CanaryUseLine[]>();

  for (const line of lines) {
    if (line.kind === "canary_opened") {
      opened.set(line.canaryId, line);
      continue;
    }
    const existing = usesByCanary.get(line.canaryId);
    if (existing) existing.push(line);
    else usesByCanary.set(line.canaryId, [line]);
  }

  const snapshots: CanarySnapshot[] = [];
  for (const [canaryId, openedLine] of opened) {
    const uses = usesByCanary.get(canaryId) ?? [];
    const okUses = uses.filter((use) => use.outcome === "ok").length;
    const hasRegression = uses.some((use) => use.outcome === "regression");
    const status: CanaryStatus = hasRegression ? "regression_pending" : okUses >= openedLine.requiredUses ? "passed" : "open";

    snapshots.push({
      canaryId,
      proposalId: openedLine.proposalId,
      subject: openedLine.subject,
      openedAt: openedLine.recordedAt,
      requiredUses: openedLine.requiredUses,
      okUses,
      uses,
      status,
    });
  }
  return snapshots;
}

/** Structurally validated, trimmed `CanaryUseInput`, ready to become a `CanaryUseLine`. */
export interface NormalizedCanaryUse {
  canaryId: string;
  situation: string;
  outcome: "ok" | "regression";
  transcriptRef: string;
  regressionEvidence?: string;
}

/**
 * All-errors-accumulation validation of one reported use against the
 * current snapshot for its `canaryId` (`undefined` when the id does not
 * resolve to any known canary). Checks: `canaryId` is a known, currently
 * "open" canary; `situation`/`transcriptRef` are non-blank and within
 * `MAX_FIELD_LENGTH`; `transcriptRef` is unique within the canary;
 * `outcome` is "ok" or "regression"; `regressionEvidence` is required
 * (non-blank, bounded) exactly when `outcome === "regression"`.
 */
export function validateCanaryUse(
  input: CanaryUseInput,
  snapshot: CanarySnapshot | undefined,
): { ok: true; value: NormalizedCanaryUse } | { ok: false; errors: CanaryValidationError[] } {
  const errors: CanaryValidationError[] = [];

  const canaryIdValid = isNonEmptyString(input.canaryId, MAX_FIELD_LENGTH);
  if (!canaryIdValid) {
    errors.push({ field: "canaryId", message: "must be a non-empty string" });
  } else if (!snapshot) {
    errors.push({ field: "canaryId", message: `unknown canaryId "${input.canaryId}"` });
  } else if (snapshot.status !== "open") {
    errors.push({ field: "canaryId", message: `canary is not open (status: "${snapshot.status}")` });
  }

  if (!isNonEmptyString(input.situation, MAX_FIELD_LENGTH)) {
    errors.push({ field: "situation", message: `must be a non-empty string up to ${MAX_FIELD_LENGTH} chars` });
  }

  const outcomeValid = input.outcome === "ok" || input.outcome === "regression";
  if (!outcomeValid) {
    errors.push({ field: "outcome", message: 'must be "ok" or "regression"' });
  }

  const transcriptRefValid = isNonEmptyString(input.transcriptRef, MAX_FIELD_LENGTH);
  if (!transcriptRefValid) {
    errors.push({ field: "transcriptRef", message: `must be a non-empty string up to ${MAX_FIELD_LENGTH} chars` });
  } else if (snapshot) {
    const trimmedRef = input.transcriptRef.trim();
    const duplicate = snapshot.uses.some((use) => use.transcriptRef.trim() === trimmedRef);
    if (duplicate) {
      errors.push({ field: "transcriptRef", message: `transcriptRef "${trimmedRef}" was already recorded for this canary` });
    }
  }

  let regressionEvidence: string | undefined;
  if (outcomeValid && input.outcome === "regression") {
    if (!isNonEmptyString(input.regressionEvidence, MAX_FIELD_LENGTH)) {
      errors.push({
        field: "regressionEvidence",
        message: `required for outcome "regression": non-empty string up to ${MAX_FIELD_LENGTH} chars`,
      });
    } else {
      regressionEvidence = input.regressionEvidence.trim();
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  const value: NormalizedCanaryUse = {
    canaryId: (input.canaryId as string).trim(),
    situation: (input.situation as string).trim(),
    outcome: input.outcome as "ok" | "regression",
    transcriptRef: (input.transcriptRef as string).trim(),
  };
  if (regressionEvidence !== undefined) value.regressionEvidence = regressionEvidence;
  return { ok: true, value };
}

/**
 * Assembles the rollback `StoredProposalRecord` a verified regression
 * triggers. `openedLine` supplies the published subject/targetPaths;
 * `useId` is the id of the `canary_use` line that reported the
 * regression. Always builds `risk.breakingChange: true` (a rollback
 * always reverses a previously approved publication) and a `humanGate`
 * that additionally names the explicit conflict confirmation the human
 * must give. Fails loud (`CanaryStoreError`, no `code`) if the assembled
 * proposal somehow fails `validateProposal` — this assembler must never
 * silently degrade or truncate its way to a passing shape.
 */
function assembleRollbackDraft(
  openedLine: CanaryOpenedLine,
  useId: string,
  regressionEvidence: string,
  deps: { newId: () => string; now: () => Date; engineVersion: string },
): RollbackDraft {
  const affectedArtifacts = openedLine.targetPaths.length > 0 ? openedLine.targetPaths : [openedLine.subject];
  const rationale = `Roll back ${openedLine.subject}: ${regressionEvidence}`;

  const proposalInput: ProposalInput = {
    state: "SKILL_PROPOSAL",
    usefulness: "USEFUL",
    subject: `Roll back ${openedLine.subject}`,
    evidenceRefs: [`canary:${openedLine.canaryId}`],
    rationale,
    affectedArtifacts,
    risks: ["Reverses a previously approved publication"],
    humanGate: { required: true, gate: "Plannotator review + /coach approve + explicit conflict confirmation" },
  };

  const validated = validateProposal(proposalInput);
  if (!validated.ok) {
    throw new CanaryStoreError(
      `internal error: assembled rollback proposal failed validateProposal: ${validated.errors
        .map((error) => `${error.field}: ${error.message}`)
        .join("; ")}`,
    );
  }

  const record: StoredProposalRecord = {
    proposalId: deps.newId(),
    recordedAt: deps.now().toISOString(),
    status: "draft",
    proposal: validated.value,
    usefulness: {
      problemSolved: regressionEvidence,
      expectedBenefit: "Restores the previously verified behavior and stops the regression from recurring.",
      expectedUses: "Every future situation where the rolled-back skill would otherwise trigger.",
      workReduction: "prevents repeated failures from the regressed skill",
      codeRecommended: false,
      codeJustification: "This is a rollback of a prior publication, not new guidance to codify.",
    },
    risk: {
      reviewedArtifacts: [openedLine.subject, "publication grant history"],
      conflicts: [{ artifact: openedLine.subject, description: "reverses the previously approved publication" }],
      breakingChange: true,
      mitigation: "restores the pre-publication version snapshot held by the version store",
    },
    provenance: {
      groupId: `canary:${openedLine.canaryId}`,
      observationIds: [useId],
      policyVersion: 1,
      engineVersion: deps.engineVersion,
    },
  };

  return {
    record,
    summary: `Rollback proposed for "${openedLine.subject}": ${regressionEvidence}`,
  };
}

/**
 * Records one qualifying-use report against `stateDir`'s canary log.
 * Order of operations: read current lines + recompute snapshots -> validate
 * `input` against the resolved snapshot -> secret-scan `situation`,
 * `transcriptRef`, and `regressionEvidence` -> a CRITICAL finding, or a
 * degraded scan (partial-scan errors, even with no CRITICAL finding),
 * rejects with `field: "secret"` errors and appends nothing; a REVIEW-only
 * finding never blocks here (this is not the tool-call guard, which is the
 * actual approval boundary) -> append the `canary_use` line -> recompute
 * the snapshot -> on outcome "regression", assemble and persist (via
 * `deps.appendProposalRecord`) a rollback draft.
 */
export interface RecordCanaryUseDeps {
  scanSecrets: (value: unknown) => SecretScanResult;
  newId: () => string;
  now: () => Date;
  engineVersion: string;
  appendProposalRecord: (stateDir: string, record: StoredProposalRecord) => void;
}

export function recordCanaryUse(stateDir: string, input: CanaryUseInput, deps: RecordCanaryUseDeps): RecordCanaryUseResult {
  const { lines } = readCanaryLines(stateDir);
  const snapshots = computeSnapshots(lines);
  const canaryIdInput = typeof input.canaryId === "string" ? input.canaryId : undefined;
  const snapshot = canaryIdInput ? snapshots.find((entry) => entry.canaryId === canaryIdInput) : undefined;

  const validated = validateCanaryUse(input, snapshot);
  if (!validated.ok) return { ok: false, errors: validated.errors };

  const { canaryId, situation, outcome, transcriptRef, regressionEvidence } = validated.value;

  const scanResults: SecretScanResult[] = [
    deps.scanSecrets(situation),
    deps.scanSecrets(transcriptRef),
    ...(regressionEvidence !== undefined ? [deps.scanSecrets(regressionEvidence)] : []),
  ];
  const criticalFindings = scanResults.flatMap((r) => r.findings.filter((f) => f.severity === "CRITICAL"));
  if (criticalFindings.length > 0) {
    return {
      ok: false,
      errors: criticalFindings.map((finding) => ({
        field: "secret",
        message: `potential secret detected (rule: ${finding.rule}, path: ${finding.path})`,
      })),
    };
  }
  const degradedResults = scanResults.filter((r) => r.status === "degraded");
  if (degradedResults.length > 0) {
    return {
      ok: false,
      errors: degradedResults.flatMap((r) =>
        r.errors.map((err) => ({
          field: "secret",
          message: `secret scan degraded (${err.kind}${err.path ? ` at ${err.path}` : ""}) — cannot confirm this content is safe`,
        })),
      ),
    };
  }
  // REVIEW-only findings never block here: this is not the tool-call guard,
  // which is the actual approval boundary — proceed and append the use.

  const useId = deps.newId();
  const useLine: CanaryUseLine = {
    kind: "canary_use",
    useId,
    canaryId,
    recordedAt: deps.now().toISOString(),
    situation,
    outcome,
    transcriptRef,
  };
  if (regressionEvidence !== undefined) useLine.regressionEvidence = regressionEvidence;
  appendCanaryLine(stateDir, useLine);

  const { lines: updatedLines } = readCanaryLines(stateDir);
  const updatedSnapshot = computeSnapshots(updatedLines).find((entry) => entry.canaryId === canaryId);
  if (!updatedSnapshot) {
    throw new CanaryStoreError(`internal error: canary "${canaryId}" snapshot missing immediately after its own use append`);
  }

  let rollbackDraft: RollbackDraft | null = null;
  if (outcome === "regression") {
    const openedLine = lines.find((line): line is CanaryOpenedLine => line.kind === "canary_opened" && line.canaryId === canaryId);
    if (!openedLine) {
      throw new CanaryStoreError(`internal error: canary "${canaryId}" has no canary_opened line`);
    }
    rollbackDraft = assembleRollbackDraft(openedLine, useId, regressionEvidence as string, deps);
    deps.appendProposalRecord(stateDir, rollbackDraft.record);
  }

  return { ok: true, use: useLine, snapshot: updatedSnapshot, rollbackDraft };
}
