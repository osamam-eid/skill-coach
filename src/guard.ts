/**
 * The fail-closed authority: combines mutation classification, the
 * deterministic secret scan, and the ledger's grant lifecycle into a single
 * allow/pending/blocked decision for a tool call.
 *
 * No network, provider, or config-file access. Every exception raised by a
 * collaborator (secret scan, ledger read/write, path canonicalization) is
 * caught here and converted into a `blocked` decision — this module is
 * where "treat errors as blocked, never pass-through" is actually enforced
 * for the tool-call gate.
 */

import { statSync, type Stats } from "node:fs";
import { dirname, sep, isAbsolute, join, relative } from "node:path";
import { scanSecrets } from "./secret-scan.ts";
import { scanPortability, type PortabilityFinding } from "./portability-lint.ts";
import { LedgerStateError } from "./ledger.ts";
import type { CreateRequestInput, ListFilter } from "./ledger.ts";
import { canonicalizeTarget, isHardlinkAmbiguous } from "./path-guard.ts";
import type { GrantRequest, MutationDescriptor, SecretFinding, TargetIdentity } from "./types";
import type { AllowInfoEvent } from "./allow-info";
import type { ContentGateDocuments, EvaluationArm, EvaluationEvidence, RecommendationResult, StoredEvaluationRecord } from "./stage3-types.ts";

/**
 * Injected collaborators for `verifyProposalContentBinding` (Defect 1
 * fix). Kept optional on `EvaluateContext` and fully dependency-injected
 * (no filesystem access here) so every existing `evaluateToolCall` caller
 * and test that does not wire it is completely unaffected.
 */
export interface ContentBindingDeps {
  /** Newest recorded evaluation for `proposalId`, or `null` if none exists. */
  latestEvaluationFor: (proposalId: string) => StoredEvaluationRecord | null;
  /** The same pure recommendation engine used everywhere else — never trusts a persisted verdict. */
  computeRecommendation: (
    baseline: EvaluationArm,
    candidate: EvaluationArm,
    evidence?: EvaluationEvidence,
    documents?: ContentGateDocuments,
  ) => RecommendationResult;
  /** Re-verifies `content` against the authoritative sealed run workspace at `runId`/`relPath` — never trusts a caller-supplied hash. */
  verifySealedCandidate: (
    runId: string,
    relPath: string,
    content: string,
  ) => { ok: true; fileHash: string; combinedHash: string } | { ok: false; reason: string };
}

export type ContentBindingOutcome =
  | { status: "not_applicable" }
  | { status: "verified"; combinedHash: string }
  | { status: "refused"; reason: string };

/** `targetPath`'s trailing path segments equal `candidateRelPath`'s — the explicit, deterministic mapping from a mutation's live target to a sealed run's `candidate/`-relative path. Neither substring containment nor a basename-only match: the FULL relative suffix (POSIX-normalized) must line up. */
function targetMatchesCandidateRelPath(targetPath: string, candidateRelPath: string): boolean {
  const normalizedTarget = targetPath.split(sep).join("/");
  const normalizedRel = candidateRelPath.split(sep).join("/");
  return normalizedTarget === normalizedRel || normalizedTarget.endsWith(`/${normalizedRel}`);
}

/**
 * Binds a proposal-linked mutation's ACTUAL payload to the proposal's
 * newest qualifying (PROMOTE, completed content gate) evaluation before a
 * grant is minted (Defect 1 fix: "a clean before/after pair can be
 * evaluated while the actual proposal-linked mutation changes different
 * content"). `{status:"not_applicable"}` when there is nothing to bind
 * against (no evaluation for this proposal, or the latest one does not
 * PROMOTE with a completed content gate) — existing approve-time checks
 * already handle blocking those for other reasons. Once a qualifying
 * evaluation exists, verification is REQUIRED, not optional: an
 * evaluation lacking a `sealedCandidate` proof (the caller never bound
 * `contentGateDocuments.after` to a sealed run), a non-`write` operation
 * (patch/edit/AST mutations cannot yield an exact after-image), an
 * ambiguous or mismatched target path, an existing destination that is
 * hardlink-ambiguous (`nlink > 1` — it could alias a different,
 * unreviewed file sharing the same inode as the actual reviewed
 * candidate), or a payload whose bytes do not match the sealed
 * candidate are ALL refused — fail closed, never a guess. Only a
 * `write` operation whose sole target path maps explicitly
 * to the bound `candidateRelPath` and whose actual content byte-matches
 * the re-verified sealed candidate returns `"verified"`.
 */
export function verifyProposalContentBinding(
  descriptor: MutationDescriptor,
  proposalId: string,
  deps: ContentBindingDeps,
): ContentBindingOutcome {
  const evaluation = deps.latestEvaluationFor(proposalId);
  if (!evaluation) return { status: "not_applicable" };

  const recommendation = deps.computeRecommendation(
    evaluation.evaluation.baseline,
    evaluation.evaluation.candidate,
    evaluation.provenance.evaluationEvidence,
    evaluation.provenance.contentGateDocuments,
  );
  if (recommendation.recommendation !== "PROMOTE" || recommendation.contentGate !== "ran") {
    return { status: "not_applicable" };
  }

  const sealedCandidate = evaluation.provenance.sealedCandidate;
  if (!sealedCandidate) return { status: "refused", reason: "evaluation_missing_seal_binding" };

  if (descriptor.operation !== "write") return { status: "refused", reason: "unprovable_mutation_operation" };
  if (descriptor.targetPaths.length !== 1) return { status: "refused", reason: "ambiguous_target" };

  const [targetPath] = descriptor.targetPaths;
  if (!targetPath || !targetMatchesCandidateRelPath(targetPath, sealedCandidate.candidateRelPath)) {
    return { status: "refused", reason: "target_path_mismatch" };
  }
  // Round 3, Finding 2 fix: a hardlink can make `targetPath` match
  // `candidateRelPath` by suffix while actually resolving to a
  // DIFFERENT inode than whatever was reviewed and sealed at evaluation
  // time — reject any content-bound write whose destination already
  // exists with more than one link, mirroring the same conservative
  // stance `path-guard.ts#isHardlinkAmbiguous` already takes for
  // self-mutation and exempt-package targets: an ambiguous multi-linked
  // target can never be proven to be the reviewed file, so it is
  // refused rather than guessed at.
  let targetStat: Stats | undefined;
  try {
    targetStat = statSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (targetStat && targetStat.nlink > 1) {
    return { status: "refused", reason: "target_hardlink_ambiguous" };
  }

  const payload = descriptor.scanPayload;
  let content: unknown;
  if (payload && typeof payload === "object" && "content" in payload) content = payload.content;
  if (typeof content !== "string") return { status: "refused", reason: "content_unavailable" };

  const verified = deps.verifySealedCandidate(sealedCandidate.runId, sealedCandidate.candidateRelPath, content);
  if (!verified.ok) return { status: "refused", reason: `content_mismatch:${verified.reason}` };
  if (verified.fileHash !== sealedCandidate.fileHash || verified.combinedHash !== sealedCandidate.combinedHash) {
    return { status: "refused", reason: "evaluation_seal_proof_mismatch" };
  }
  return { status: "verified", combinedHash: sealedCandidate.combinedHash };
}


/**
 * Structural subset of `ledger.ts`'s `Ledger` class. Guard code depends on
 * this interface, not the concrete class, so tests can inject a fake store.
 */
export interface LedgerLike {
  createRequest(input: CreateRequestInput): GrantRequest;
  approve(requestId: string): GrantRequest;
  reject(requestId: string, reason?: string): GrantRequest;
  reserve(requestId: string, toolCallId: string): GrantRequest;
  finalize(toolCallId: string, outcome: "success" | "failure"): GrantRequest;
  list(filter?: ListFilter): GrantRequest[];
  get(requestId: string): GrantRequest | undefined;
}
export interface EvaluateContext {
  ledger: LedgerLike;
  toolCallId: string;
  /**
   * OMP agent directory. Required so `evaluateToolCall` can unconditionally
   * block the coach from mutating its own `omp-skill-coach` managed-skill
   * policy or its own `extensions/skill-coach` package — see
   * `isCoachSelfMutationTarget` below and `precondition.ts`'s module doc
   * for why this compensating control exists.
   */
  agentDir: string;
  /**
   * Explicit link from a mutation's resolved target to a Stage 3 draft
   * proposal's `affectedArtifacts`, threaded through by the caller (see
   * `index.ts#resolveProposalIdForTargets`). Passed through verbatim to
   * `ledger.ts#createRequest` when a fresh request is minted; never
   * consulted for any decision logic here.
   */
  proposalId?: string;
  /**
   * OPTIONAL Defect 1 content-binding verifier (see
   * `verifyProposalContentBinding` above). Absent hosts and tests keep
   * today's exact behavior unchanged. Production (`index.ts`) always
   * wires this so a real proposal-linked `write` mutation is required to
   * prove its payload matches the evaluated candidate before a grant can
   * even be minted.
   */
  contentBinding?: ContentBindingDeps;
  /**
   * OPTIONAL best-effort recorder for the INFO-only secrets-gate allow
   * outcome (F-A): invoked ONLY when the scan for this call found
   * findings and every one of them is INFO severity (a fully clean scan
   * with zero findings is not recorded — there is nothing to summarize).
   * Never allowed to affect the returned `GuardDecision` — a throwing
   * implementation is caught and ignored right where it is called, and
   * its absence is a silent no-op. Production (`index.ts`) wires an
   * implementation that appends one JSONL line to
   * `<agentDir>/coach/allow-info.jsonl`.
   */
  recordAllowInfo?: (event: AllowInfoEvent) => void;
  beforeReserve?: (descriptor: MutationDescriptor, requestId: string) => void;
}

export type GuardDecision =
  | { decision: "allow"; requestId?: string }
  | { decision: "pending"; requestId: string; reason: string }
  | { decision: "blocked"; requestId?: string; reason: string; findings?: Array<SecretFinding | PortabilityFinding> };

function sortedEquals(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

/**
 * True if `targetPath` falls inside any effective coach policy location:
 * `<agentDir>/skills/omp-skill-coach/`,
 * `<agentDir>/managed-skills/omp-skill-coach/`,
 * `<cwd>/.omp/skills/omp-skill-coach/`, or the
 * `<agentDir>/extensions/skill-coach/` package. Segment-based containment,
 * never a string prefix test. Also true when `targetPath` is not itself
 * inside any of those roots but is a HARDLINK sharing an inode with a file
 * that is — `canonicalizeTarget`'s `realpathSync` call only resolves
 * symlink indirection, and a hardlink has none, so this check is not
 * redundant with the containment test above (see
 * `isHardlinkAmbiguous` in path-guard.ts).
 */
function isCoachSelfMutationTarget(targetPath: string, agentDir: string): boolean {
  const cwd = process.cwd();
  const canonicalTarget = canonicalizeTarget(targetPath, cwd);
  const roots = [
    canonicalizeTarget(join(cwd, ".omp", "skills", "omp-skill-coach"), cwd),
    canonicalizeTarget(join(agentDir, "skills", "omp-skill-coach"), cwd),
    canonicalizeTarget(join(agentDir, "managed-skills", "omp-skill-coach"), cwd),
    canonicalizeTarget(join(agentDir, "extensions", "skill-coach"), cwd),
  ];
  const contained = roots.some((root) => {
    const rel = relative(root, canonicalTarget);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
  if (contained) return true;

  // Hardlink indirection: no symlink for `canonicalizeTarget`'s
  // `realpathSync` call to resolve, but `canonicalTarget` may still share
  // an inode with an existing file under one of the four self-mutation
  // roots above — see `isHardlinkAmbiguous`'s doc comment in path-guard.ts.
  return isHardlinkAmbiguous(canonicalTarget, roots);
}

/**
 * Captures `target`'s current filesystem identity for grant-identity
 * binding (round 3, Finding 1 fix): `(dev, ino)` when it already exists,
 * or — when it does not exist yet (an eventual create) — the nearest
 * EXISTING ancestor directory's `(dev, ino)` plus the implicit
 * expectation that the path between that ancestor and `target` remains
 * absent. Mirrors `path-guard.ts#canonicalizeTarget`'s own "walk up to
 * the nearest existing ancestor" approach so a target several levels
 * below a not-yet-created directory tree still binds to something
 * concrete instead of throwing. Any filesystem error other than
 * ENOENT/ENOTDIR propagates — `evaluateToolCall`'s outer try/catch
 * converts it to a `blocked` decision, never a silent "assume absent".
 */
function captureTargetIdentity(target: string): TargetIdentity {
  try {
    const stat = statSync(target);
    return { kind: "existing", dev: stat.dev, ino: stat.ino };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
  }
  let ancestor = dirname(target);
  const maxSteps = target.split(sep).length + 1;
  for (let steps = 0; steps < maxSteps; steps++) {
    try {
      const stat = statSync(ancestor);
      return { kind: "absent", parentDev: stat.dev, parentIno: stat.ino };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  throw new Error(`no existing ancestor found while capturing target identity for "${target}"`);
}

/**
 * Checks `descriptor.targetPaths` against `approved.targetIdentities`
 * (round 3, Finding 1 fix — grant identity binding; round 4, Finding 1
 * fix — fail closed when unverifiable). Closes the approval-window gap
 * left by path-string-only grant matching: an attacker who unlinks the
 * reviewed file and hardlinks a DIFFERENT protected file at the same
 * pathname between approval and consumption no longer silently inherits
 * the stale approval.
 *
 * A grant with NO captured `targetIdentities` — one minted by calling
 * `ledger.ts#Ledger.createRequest` directly rather than through
 * `evaluateToolCall` (no current production or test-harness path does
 * this anymore; see `grant-link.test.ts`), OR an `approved` grant
 * persisted by a pre-this-fix version of the code and later replayed
 * against an upgraded binary — has nothing to re-verify against. That is
 * NOT "nothing to check": it is exactly the ambiguity the whole binding
 * exists to close, so it fails closed as `"unverified"` rather than
 * passing through. Such a grant is permanently unusable and must be
 * re-approved fresh; there is no code path that can ever (re)populate
 * `targetIdentities` on an already-persisted grant.
 *
 * A grant WITH captured identities that no longer covers every current
 * target path (as opposed to having none at all) is a genuine mismatch,
 * reported as `"mismatch"` — distinguished from `"unverified"` because
 * the human-facing message for "this was tampered with" should read
 * differently from "this predates identity capture and can't be
 * trusted".
 */
function checkTargetIdentities(
  descriptor: MutationDescriptor,
  approved: GrantRequest,
): { ok: true } | { ok: false; reason: "mismatch" | "unverified" } {
  const identities = approved.targetIdentities;
  if (!identities) return { ok: false, reason: "unverified" };
  const allMatch = descriptor.targetPaths.every((path) => {
    const expected = identities[path];
    if (!expected) return false;
    const current = captureTargetIdentity(path);
    if (expected.kind === "existing" && current.kind === "existing") {
      return expected.dev === current.dev && expected.ino === current.ino;
    }
    if (expected.kind === "absent" && current.kind === "absent") {
      return expected.parentDev === current.parentDev && expected.parentIno === current.parentIno;
    }
    return false;
  });
  return allMatch ? { ok: true } : { ok: false, reason: "mismatch" };
}

/**
 * Evaluate a tool call against its (possibly null) mutation descriptor.
 *
 * - `descriptor === null` → not a protected mutation → `allow`.
 * - Any target under the coach's own `omp-skill-coach` managed-skill or
 *   `extensions/skill-coach` package → unconditional `blocked`, checked
 *   before any ledger lookup or grant creation — self-mutation is never
 *   approvable, even if an unrelated prior grant happens to match.
 * - `descriptor.scanPayload` is scanned via `secret-scan.ts#scanSecrets`.
 *   Any CRITICAL-severity finding (high-confidence secret shape) →
 *   unconditional `blocked` with reason `secrets_detected_critical`,
 *   checked before any ledger lookup — never approvable, even past a
 *   prior grant. A `degraded` scan (an internal scan error, e.g. max depth
 *   or a circular structure) with no CRITICAL finding, or an unresolved
 *   REVIEW-severity finding (a heuristic match that did not resolve to a
 *   known placeholder), is NOT itself a block: it flows into the normal
 *   grant-matching logic below and — only when that logic is about to
 *   MINT a brand-new grant — tags it `disposition: "SCAN_DEGRADED"` or
 *   `"REVIEW"` respectively, so a human reviews it explicitly exactly
 *   once; a later identical payload replays that same approval like any
 *   other grant, rather than re-prompting forever. Clean or INFO-only
 *   (placeholder-shaped) findings never block and never require special
 *   review; they are only noted (via `reason`) on a newly minted grant.
 * - An existing `approved` grant matching (toolName, operation, targetPaths,
 *   contentHash) is reserved for this `toolCallId` and the call is allowed.
 *   A grant already reserved/consumed by a *different* toolCallId, or one
 *   that was rejected, is `blocked` (replayed/rejected grant). A grant that
 *   has already terminally *failed* is not replayed either — the next
 *   identical attempt falls through to a brand-new `pending` request rather
 *   than reusing it (see `ledger.ts#reserve`, which fails closed on any
 *   attempt to reserve a `failed` grant again).
 *   Immediately before such a grant is reserved, its captured target
 *   filesystem identity (dev, ino) is re-verified against the CURRENT
 *   state of every target path — a pathname swap after approval (e.g.
 *   unlink + hardlink a different file at the same path) is `blocked`
 *   with reason `grant_identity_mismatch` (round 3, Finding 1 fix). A
 *   grant with no captured identity at all — meaning it predates
 *   identity capture or was never minted through this function — is
 *   `blocked` with reason `grant_identity_unverified` rather than
 *   trusted by default (round 4, Finding 1 fix: fail closed on
 *   ambiguity, not fail open for compatibility).
 *   A grant that is missing or whose content no longer matches (mismatched)
 *   causes a fresh approval request to be created and the call to be
 *   `pending`.
 * - Any internal failure (ledger corruption, secret-scan internal error,
 *   unexpected exception) is converted into `blocked`, never thrown.
 *
 * Residual TOCTOU limitation: `descriptor` (and every check this function
 * runs against it) is a snapshot classification. Nothing here — nor
 * anywhere in `path-guard.ts`/`mutation.ts`/`ledger.ts` — holds the target
 * file open across the gap between this function returning `allow` and
 * the tool's actual write executing (that write happens in a layer these
 * files do not control). See the disclosure comment above
 * `canonicalizeTarget` in `path-guard.ts` for the full accounting of what
 * is and is not covered.
 */
export function evaluateToolCall(descriptor: MutationDescriptor | null, ctx: EvaluateContext): GuardDecision {
  if (descriptor === null) return { decision: "allow" };

  try {
    const selfMutation = descriptor.targetPaths.some((p) => isCoachSelfMutationTarget(p, ctx.agentDir));
    if (selfMutation) {
      return { decision: "blocked", reason: "self_mutation_blocked" };
    }
    // Secrets gate: CRITICAL findings are an unconditional, non-approvable
    // block, checked before any ledger interaction. A degraded scan or an
    // unresolved REVIEW finding is not a block — it carries a disposition
    // into the grant-matching flow below, applied only if/when a fresh
    // grant actually needs to be minted (see the bottom of this function).
    const scanResult = scanSecrets(descriptor.scanPayload);
    const criticalFindings = scanResult.findings.filter((f) => f.severity === "CRITICAL");
    if (criticalFindings.length > 0) {
      return { decision: "blocked", reason: "secrets_detected_critical", findings: criticalFindings };
    }
    const reviewFindings = scanResult.findings.filter((f) => f.severity === "REVIEW");
    const infoFindings = scanResult.findings.filter((f) => f.severity === "INFO");
    const secretDegraded = scanResult.status === "degraded";

    // Portability gate: a real finding (a genuinely non-portable value —
    // hardcoded home path, tenant id, etc.) is an unconditional hard block,
    // exactly like a CRITICAL secret. A structural scan failure alone (no
    // real finding — `scanPortability`'s walker hit the same kind of
    // depth/circularity/shape limits `scanSecrets`'s does) is NOT evidence
    // of a portability problem, so it must not hard-block either: it folds
    // into the same degraded-pending disposition secrets use below, never
    // silently passing through as "allow".
    const portabilityResult = scanPortability(descriptor.scanPayload);
    if (portabilityResult.findings.length > 0) {
      return { decision: "blocked", reason: "portability_risk", findings: portabilityResult.findings };
    }
    const portabilityDegraded = portabilityResult.errors.length > 0;

    let secretDisposition: "REVIEW" | "SCAN_DEGRADED" | undefined;
    let secretReason: string | undefined;
    let secretPendingReason = "approval_required";
    if (secretDegraded || portabilityDegraded) {
      secretDisposition = "SCAN_DEGRADED";
      const parts: string[] = [];
      if (secretDegraded) {
        const errorKinds = scanResult.errors.map((e) => e.kind);
        parts.push(`secret scan degraded (${errorKinds.join(", ") || "unknown"})`);
      }
      if (portabilityDegraded) {
        const errorKinds = portabilityResult.errors.map((e) => e.kind);
        parts.push(`portability scan degraded (${errorKinds.join(", ") || "unknown"})`);
      }
      secretReason = `${parts.join("; ")} — findings may be incomplete`;
      secretPendingReason = "secrets_scan_degraded";
    } else if (reviewFindings.length > 0) {
      secretDisposition = "REVIEW";
      secretReason = `secret scan flagged for review: ${reviewFindings.map((f) => `${f.rule}@${f.path}`).join(", ")}`;
      secretPendingReason = "secrets_review_required";
    } else if (infoFindings.length > 0) {
      secretReason = `secret scan matched only placeholder-shaped values: ${infoFindings.map((f) => `${f.rule}@${f.path}`).join(", ")}`;
    }
    // See `EvaluateContext.recordAllowInfo` — true only for the exact
    // "scan ran, found something, but every finding is INFO severity"
    // case (`secretDisposition` stays unset for INFO-only, unlike
    // REVIEW/SCAN_DEGRADED above). A fully clean scan (no findings at
    // all) leaves `infoFindings.length === 0` and is never recorded.
    const isInfoOnlyAllow = secretDisposition === undefined && infoFindings.length > 0;

    const candidates = ctx.ledger.list({ toolName: descriptor.toolName });
    const matches = candidates.filter(
      (r) =>
        r.operation === descriptor.operation &&
        r.contentHash === descriptor.contentHash &&
        sortedEquals(r.targetPaths, descriptor.targetPaths),
    );

    const approved = matches.find((r) => r.status === "approved");
    if (approved) {
      const identityCheck = checkTargetIdentities(descriptor, approved);
      if (!identityCheck.ok) {
        const reason = identityCheck.reason === "unverified" ? "grant_identity_unverified" : "grant_identity_mismatch";
        return { decision: "blocked", requestId: approved.id, reason };
      }
      try {
        ctx.beforeReserve?.(descriptor, approved.id);
        const reserved = ctx.ledger.reserve(approved.id, ctx.toolCallId);
        if (isInfoOnlyAllow) {
          try {
            ctx.recordAllowInfo?.({ occurredAt: new Date().toISOString(), reasonClass: "allow_info", rules: infoFindings.map((f) => f.rule) });
          } catch {
            // Best-effort telemetry — never turns an authorized allow into a blocked/pending decision.
          }
        }
        return { decision: "allow", requestId: reserved.id };
      } catch (err) {
        if (err instanceof LedgerStateError) {
          return { decision: "blocked", requestId: approved.id, reason: `replayed_grant:${err.code}` };
        }
        throw err;
      }
    }

    const rejected = matches.find((r) => r.status === "rejected");
    if (rejected) return { decision: "blocked", requestId: rejected.id, reason: "rejected" };

    const inFlight = matches.find((r) => r.status === "reserved" || r.status === "consumed");
    if (inFlight) return { decision: "blocked", requestId: inFlight.id, reason: "replayed_grant" };

    const pending = matches.find((r) => r.status === "pending");
    if (pending) return { decision: "pending", requestId: pending.id, reason: "awaiting_approval" };

    // Missing or mismatched (content/target changed since any prior grant):
    // request fresh human approval. When this mutation is proposal-linked
    // and a content-binding verifier is wired, prove (or refuse) the
    // binding BEFORE the grant is minted — see `verifyProposalContentBinding`.
    let verifiedCombinedHash: string | undefined;
    if (ctx.proposalId && ctx.contentBinding) {
      const binding = verifyProposalContentBinding(descriptor, ctx.proposalId, ctx.contentBinding);
      if (binding.status === "refused") {
        return { decision: "blocked", reason: `content_binding:${binding.reason}` };
      }
      if (binding.status === "verified") verifiedCombinedHash = binding.combinedHash;
    }
    const created = ctx.ledger.createRequest({
      toolName: descriptor.toolName,
      operation: descriptor.operation,
      targetPaths: descriptor.targetPaths,
      contentHash: descriptor.contentHash,
      proposalId: ctx.proposalId,
      verifiedCombinedHash,
      targetIdentities: Object.fromEntries(descriptor.targetPaths.map((path) => [path, captureTargetIdentity(path)])),
      disposition: secretDisposition,
      reason: secretReason,
    });
    return { decision: "pending", requestId: created.id, reason: secretPendingReason };
  } catch (err) {
    return { decision: "blocked", reason: `internal_error:${(err as Error).message}` };
  }
}

/**
 * Consume a reservation once a guarded tool call has run, on success or
 * failure alike (one authorized attempt). Tool calls that were never
 * guarded (no reservation exists for `toolCallId`) resolve to `allow` as a
 * no-op; a second finalize for an already-consumed call is `blocked`.
 */
export function finalizeToolCall(
  toolCallId: string,
  outcome: "success" | "failure",
  ctx: Pick<EvaluateContext, "ledger">,
): GuardDecision {
  try {
    const finalized = ctx.ledger.finalize(toolCallId, outcome);
    return { decision: "allow", requestId: finalized.id };
  } catch (err) {
    if (err instanceof LedgerStateError) {
      if (err.code === "not_reserved") return { decision: "allow" };
      return { decision: "blocked", reason: `finalize_error:${err.code}` };
    }
    return { decision: "blocked", reason: `internal_error:${(err as Error).message}` };
  }
}

/** Approve a pending grant request. Throws on an invalid state transition. */
export function approveRequest(requestId: string, ctx: Pick<EvaluateContext, "ledger">): GrantRequest {
  return ctx.ledger.approve(requestId);
}

/** Reject a pending grant request. Throws on an invalid state transition. */
export function rejectRequest(requestId: string, reason: string | undefined, ctx: Pick<EvaluateContext, "ledger">): GrantRequest {
  return ctx.ledger.reject(requestId, reason);
}

/** Look up a grant request's current materialized state, if any. */
export function getRequestStatus(requestId: string, ctx: Pick<EvaluateContext, "ledger">): GrantRequest | undefined {
  return ctx.ledger.get(requestId);
}

/** List all currently pending grant requests, oldest first. */
export function listPendingRequests(ctx: Pick<EvaluateContext, "ledger">): GrantRequest[] {
  return ctx.ledger.list({ status: ["pending"] });
}
