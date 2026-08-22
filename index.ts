// Skill Coach — OMP extension entry point (Stage 1-4: executable
// foundation, safety boundary, evidence/proposal drafting, candidate
// evaluation, and publication canary monitoring).
//
// Registers:
//   - `tool_call` / `tool_result` interception for protected mutations
//     (manage_skill, skill-bearing learn, write/edit touching the agent
//     directory or `<cwd>/.omp`), PLUS an additive sealed-run write refusal
//     (Stage 3, `run-workspace.ts#classifyRunWrite`) that blocks any write
//     into a sealed run's `candidate/` directory unconditionally, even past
//     an otherwise-approved grant. `tool_result` additionally runs the
//     Stage 4 publication/canary hook after a SUCCESSFUL finalize only
//     (best-effort, never breaks finalization on failure).
//   - `/coach help|status|review|propose|evaluations|canaries|audit-skills|
//     approve|reject` — complete command guidance, read-only evidence and
//     library-audit surfaces, and the only interactive approval path. Nothing
//     here can mint or approve a grant on its own. `approve` additionally
//     shows the plain-language Human Decision Report (amendment #3) when the
//     target matches an evaluated proposal, or a loud warning when it does not
//     PROMOTE, and warns when the target is still inside an open canary window.
//     `audit-skills` computes synchronously, in-process, against the exact
//     skills loaded in this session (`getActiveSkills()`, the real
//     process-global snapshot exported by `@oh-my-pi/pi-coding-agent`) and
//     each file's current bytes. The command then forwards that read-only
//     report as hidden next-turn context for interactive triage. It never
//     drafts, proposes, approves, or mutates anything automatically, and its
//     heuristic findings are never presented as proof of safety or quality.
//
//     Agent-only tools: `coach_observe`, `coach_propose`, `coach_evaluate`,
//     and `coach_canary`.
//   - `coach_observe` — records a minimal, secret-scanned, six-kind
//     observation with evidence references (never raw content).
//   - `coach_propose` — persists a draft evolution proposal for a group.
//   - `coach_evaluate` — records a baseline-vs-candidate evaluation and its
//     deterministic recommendation; never grants or mutates anything.
//   - `coach_canary` — records one qualifying-use report against an open
//     publication canary; a regression drafts (never applies) a rollback
//     proposal through the existing Stage 2 propose pipeline.
//
// This file is intentionally thin: all decision logic lives in
// `src/handlers.ts` as pure, dependency-injected functions, and all
// plain-language rendering lives in `src/decision-report.ts`. This file's
// only job is wiring those functions to the real `ExtensionAPI` and the
// real sibling core modules (path-guard.ts, mutation.ts, guard.ts,
// ledger.ts, secret-scan.ts, types.ts, precondition.ts,
// bundle-integrity.ts, evaluation.ts, evaluation-store.ts,
// run-workspace.ts). No provider/network calls and no raw session capture
// happen anywhere in this package. The one narrow exception is
// `precondition.ts`, which reads exactly two named keys
// (`autolearn.enabled`, `memory.backend`) from `config.yml` to fail
// visibly before any coach surface runs — see its module doc for why that
// read is deliberately kept this narrow. `bundle-integrity.ts`'s package
// check runs on every tool call (not only protected ones) as tamper
// *evidence* for accidental drift in this package's own source — see its
// module doc for exactly what that does and does not guarantee.

import { getActiveSkills, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

import { appendObservationLine } from "./src/coach-state";
import { APPROVED_PACKAGE_MANIFEST_HASH, verifyCoachBundle, verifyPackageIntegrity } from "./src/bundle-integrity";
import { checkCoachPreconditions } from "./src/precondition";
import { completeCoachSubcommand } from "./src/commands";
import { createBlockReporter, describeIntegrityBlock } from "./src/block-report";
import {
  handleToolCall,
  handleToolResult,
  formatCanaryOpenedNotice,
  deliverCoachCommandOutcome,
  recomputeApprovalRecommendation,
  runCoachCanaries,
  runCoachCanaryUse,
  runCoachCommand,
  runCoachEvaluate,
  runCoachEvaluations,
  runCoachMetrics,
  runCoachObserve,
  runCoachPropose,
  type CanaryLookupDeps,
  type CoachCanariesDeps,
  type CoachCanaryUseDeps,
  type CoachEvaluateDeps,
  type CoachEvaluationsDeps,
  type CoachMetricsDeps,
  type CoachProposeDeps,
  type CoachReviewDeps,
  type EvaluationLookupDeps,
  type EvaluationMatchKind,
} from "./src/handlers";
import { approveRequest, evaluateToolCall, finalizeToolCall, listPendingRequests, rejectRequest, type ContentBindingDeps } from "./src/guard";
import { createLedger } from "./src/ledger";
import { createAllowInfoRecorder, readAllowInfoCount } from "./src/allow-info";
import { describeMutation, describeShellMutation } from "./src/mutation";
import { resolveAgentDir } from "./src/path-guard";
import { scanSecrets } from "./src/secret-scan";
import { OBSERVATION_KINDS } from "./src/observation";
import { createVersionStore } from "./src/version-store";
import { readObservations, groupEvidence } from "./src/evidence";
import { appendProposalRecord, readProposalRecords } from "./src/proposal-store";
import { decideGroup } from "./src/decision";
import { computeRecommendation, validateEvaluation } from "./src/evaluation";
import { appendEvaluationRecord, latestEvaluationFor, readEvaluationRecords } from "./src/evaluation-store";
import { classifyRunWrite, verifySealedCandidateContent } from "./src/run-workspace";
import { computeSnapshots, recordCanaryUse } from "./src/canary";
import { CanaryStoreError, detectPublication, openCanary, readCanaryLines } from "./src/publication";
import { hashBundleFile } from "./scripts/hash-bundle";
import type { PromotionPolicy, StoredProposalRecord } from "./src/stage2-types";
import type { DecisionReportInput } from "./src/stage3-types";
import type { CanaryOpenedLine, CanaryPolicy, CanarySnapshot, FinalizedGrant } from "./src/stage4-types";
import type { GrantRequest } from "./src/types";

/** Structural guard for the parsed `promotion-policy.json` — never trusts an unchecked cast for config loaded off disk. */
function isPromotionPolicy(value: unknown): value is PromotionPolicy {
  if (typeof value !== "object" || value === null || !("createEvidence" in value)) return false;
  const createEvidence = value.createEvidence;
  if (typeof createEvidence !== "object" || createEvidence === null) return false;
  if (!("independentVerifiedOccurrences" in createEvidence) || typeof createEvidence.independentVerifiedOccurrences !== "number") return false;
  if (!("singleOccurrenceAllowedWhen" in createEvidence) || typeof createEvidence.singleOccurrenceAllowedWhen !== "string") return false;
  if (!("requiredGates" in value) || !Array.isArray(value.requiredGates) || value.requiredGates.length === 0) return false;
  if (!value.requiredGates.every((gate: unknown) => typeof gate === "string" && gate.length > 0)) return false;
  if (!("codeBearingAdditionalGate" in value) || typeof value.codeBearingAdditionalGate !== "string" || value.codeBearingAdditionalGate.length === 0) return false;
  return true;
}

/** Structural guard for the parsed `package.json` — same discipline as {@link isPromotionPolicy}. */
function isPackageJsonWithVersion(value: unknown): value is { version: string } {
  return typeof value === "object" && value !== null && "version" in value && typeof value.version === "string";
}

/** Structural guard for the parsed promotion policy's `canaryQualifyingUses` field — same discipline as {@link isPromotionPolicy}. */
function isCanaryPolicy(value: unknown): value is CanaryPolicy {
  if (typeof value !== "object" || value === null || !("canaryQualifyingUses" in value)) return false;
  return typeof value.canaryQualifyingUses === "number";
}

/**
 * Best-effort link from a mutation's resolved target to the Stage 3 draft
 * proposal that caused it, threaded through as `GrantRequest.proposalId`
 * at mint time (`guard.ts#EvaluateContext.proposalId`). Matches only
 * *draft* proposals — a superseded proposal is never a live publication
 * target — via exact string containment of an `affectedArtifacts` entry
 * inside one of the mutation's target paths, newest draft first. No match
 * leaves `proposalId` unset, which is exactly today's (pre-amendment)
 * behavior: the request falls back to the targetPaths-overlap heuristic at
 * `/coach approve` time.
 */
function resolveProposalIdForTargets(targetPaths: string[], stateDir: string): string | undefined {
  const { records } = readProposalRecords(stateDir);
  const match = records
    .filter((record) => record.status === "draft")
    .filter((record) => record.proposal.affectedArtifacts.some((artifact) => targetPaths.some((path) => path.includes(artifact))))
    .sort((a, b) => (a.recordedAt < b.recordedAt ? 1 : -1))[0];
  return match?.proposalId;
}

/**
 * Resolves a grant request to its Stage 3 proposal for the `/coach
 * approve` decision-report enrichment, plus the match's provenance
 * (`EvaluationMatchKind`). `request.proposalId` (set at mint time by
 * `resolveProposalIdForTargets` above) is tried first for an exact,
 * verified match; a `proposalId` that resolves to no stored proposal is a
 * `"no_match"` warning and never falls back to the heuristic. Only grants
 * with no `proposalId` at all (legacy, pre-amendment) fall back to the
 * original targetPaths-overlap heuristic, labeled `"heuristic"` so the
 * human knows it is unverified. Returns `context: null, matchKind: "none"`
 * when nothing matches at all, which is also the correct behavior for
 * ordinary non-proposal mutations. When a match exists but no evaluation
 * has been recorded yet, `evaluation`/`recommendation` are `null` so the
 * human still sees the missing-evaluation warning. The recommendation
 * itself is never trusted from storage — `CoachEvaluation` only persists
 * the bare verdict, never the display reason, so it is always recomputed
 * from the stored arms (deterministic, so this yields byte-identical
 * output to what was shown at evaluation time).
 */
export function resolveApprovalMatch(request: GrantRequest, stateDir: string): { context: DecisionReportInput | null; matchKind: EvaluationMatchKind } {
  const { records } = readProposalRecords(stateDir);

  let proposalRecord: StoredProposalRecord | undefined;
  let matchKind: EvaluationMatchKind;
  if (request.proposalId) {
    proposalRecord = records.find((record) => record.proposalId === request.proposalId);
    matchKind = proposalRecord ? "exact" : "no_match";
  } else {
    proposalRecord = records
      .filter((record) =>
        record.proposal.affectedArtifacts.some((artifact) =>
          request.targetPaths.some((path) => path.includes(artifact) || artifact.includes(path)),
        ),
      )
      .sort((a, b) => (a.recordedAt < b.recordedAt ? 1 : -1))[0];
    matchKind = proposalRecord ? "heuristic" : "none";
  }
  if (!proposalRecord) return { context: null, matchKind };

  const evaluation = latestEvaluationFor(proposalRecord.proposalId, stateDir);
  if (!evaluation) return { context: { proposal: proposalRecord, evaluation: null, recommendation: null }, matchKind };

  const recommendation = recomputeApprovalRecommendation(evaluation, computeRecommendation);
  return { context: { proposal: proposalRecord, evaluation, recommendation }, matchKind };
}

/**
 * Resolves whether `request.targetPaths` intersects the target paths of a
 * currently OPEN canary (`"passed"`/`"regression_pending"` windows are
 * closed and must never re-warn), for the `/coach approve` canary-window
 * enrichment. Same targetPaths-overlap convention as
 * `resolveApprovalMatch`'s legacy heuristic branch above; the newest
 * matching `canary_opened` line wins when more than one intersects.
 */
function resolveOpenCanaryForRequest(request: GrantRequest, stateDir: string): CanarySnapshot | null {
  const { lines } = readCanaryLines(stateDir);
  const snapshotById = new Map(computeSnapshots(lines).map((snapshot) => [snapshot.canaryId, snapshot]));

  const match = lines
    .filter((line): line is CanaryOpenedLine => line.kind === "canary_opened")
    .filter((opened) => snapshotById.get(opened.canaryId)?.status === "open")
    .filter((opened) => opened.targetPaths.some((path) => request.targetPaths.some((reqPath) => reqPath.includes(path) || path.includes(reqPath))))
    .sort((a, b) => (a.recordedAt < b.recordedAt ? 1 : -1))[0];

  return match ? (snapshotById.get(match.canaryId) ?? null) : null;
}

/**
 * Captures a small, value-safe terminal identifier once at extension-wiring
 * time (never per `tool_call`) for `ToolCallDeps.terminalHint` — the user
 * runs several parallel OMP sessions and needs to know WHICH terminal raised
 * a block. Preference order:
 *
 * 1. The Terminal.app tab TITLE resolved by matching this process's
 *    `TERM_SESSION_ID` against open windows/tabs via a 2-second-timeout
 *    AppleScript query (e.g. `"zsh — watch — 80×24"`) — the only identity a
 *    human can actually pick out in the dock/window list. Sanitized to
 *    alphanumeric before interpolation into the script.
 * 2. `"term <first-8-of-TERM_SESSION_ID>"` when the title lookup fails,
 *    times out, or Terminal scripting is unavailable.
 * 3. `"tty ttysNNN"` from `/dev/stdout`'s link target when there is no
 *    `TERM_SESSION_ID` at all.
 * 4. `undefined` when nothing is capturable (piped/non-interactive output).
 *
 * Deliberately location-free: cwd is NOT part of the hint (product decision
 * 2026-08-22). Failures degrade silently — a cosmetic hint must never delay
 * or break wiring.
 */
function captureTerminalHint(): string | undefined {
  const sessionId = (process.env.TERM_SESSION_ID ?? "").replace(/[^A-Za-z0-9-]/g, "");
  if (sessionId) {
    try {
      const script = [
        'tell application "Terminal"',
        "  repeat with w in windows",
        '    repeat with t in tabs of w',
        "      repeat with s in sessions of t",
        `        if (session id of s) is "${sessionId}" then return name of t`,
        "      end repeat",
        "    end repeat",
        "  end repeat",
        "end tell",
      ].join("\n");
      const probed = spawnSync("osascript", ["-e", script], { timeout: 2000 });
      const title = probed.status === 0 ? probed.stdout.toString().trim() : "";
      if (title) return title.slice(0, 60);
    } catch {
      // osascript missing/blocked — fall through to the id-based hint.
    }
    return `term ${sessionId.slice(0, 8)}`;
  }
  try {
    const ttyPath = readlinkSync("/dev/stdout");
    const ttyName = ttyPath.split("/").pop();
    if (ttyName) return `tty ${ttyName}`;
  } catch {
    // No controlling tty (e.g. output piped to a file) — omit gracefully.
  }
  return undefined;
}

export default function skillCoachExtension(pi: ExtensionAPI): void {
  pi.setLabel("Skill Coach");
  const { z } = pi.zod;

  // One ledger and immutable baseline store per extension instance. State
  // remains under `<agentDir>/coach` with 0700 directories and 0600 files.
  const agentDir = resolveAgentDir();
  const packageRoot = import.meta.dir;
  const ledger = createLedger();
  const coachStateDir = join(agentDir, "coach");
  // Best-effort recorder for INFO-only secrets-gate allow outcomes (F-A) —
  // see `guard.ts#EvaluateContext.recordAllowInfo` and `allow-info.ts`.
  const allowInfoRecorder = createAllowInfoRecorder({ stateDir: coachStateDir });
  const versionStore = createVersionStore({ stateDir: coachStateDir });
  // Captured once per extension instance, never per `tool_call` — see
  // `captureTerminalHint` doc comment above.
  const terminalHint = captureTerminalHint();

  // Block-explanation reporter (`block-report.ts`): fires on every
  // blocked/pending `tool_call` outcome. `opener` best-effort launches
  // Plannotator in the background — `Bun.spawn` throwing synchronously
  // (e.g. the `plannotator` binary is missing) is caught and swallowed so a
  // missing reviewer tool never affects the guard decision or the report
  // file itself, which remains on disk under `<agentDir>/coach/blocks`.
  const blockReporter = createBlockReporter({
    blocksDir: () => join(agentDir, "coach", "blocks"),
    opener: (path) => {
      try {
        Bun.spawn(["plannotator", "annotate", path], { stdout: "ignore", stderr: "ignore" });
      } catch {
        // Plannotator not installed or failed to launch — degrade silently.
      }
    },
  });

  /**
   * Runs `verifyPackageIntegrity` once and, on failure, turns the bare
   * `package_integrity:<reason>` guard reason into a self-explanatory one
   * (pinned vs. on-disk hash, drifted files, and restart-vs-tamper
   * guidance via `describeIntegrityBlock`), writes a block-explanation
   * report through the same `blockReporter` every other guard block uses,
   * and appends the report path. Returns `null` on success. Enrichment
   * failures of any kind (a throwing `describeIntegrityBlock` call or a
   * throwing reporter) degrade to the old bare reason — this must never
   * throw and must never turn a real integrity failure into a false
   * allow.
   */
  function integrityGate(): string | null {
    const packageIntegrity = verifyPackageIntegrity(packageRoot);
    if (packageIntegrity.ok) return null;
    const bareReason = `package_integrity:${packageIntegrity.reason}`;
    try {
      const { evt, reasonSuffix } = describeIntegrityBlock(packageIntegrity, {
        inProcessHash: APPROVED_PACKAGE_MANIFEST_HASH,
        packageRoot,
      });
      const reportPath = blockReporter.report(evt).path;
      return reportPath ? `${evt.reason}${reasonSuffix} Explanation report: ${reportPath}` : `${evt.reason}${reasonSuffix}`;
    } catch {
      return bareReason;
    }
  }

  // Stage 2 evolution-decision constants: loaded once at wiring time and
  // failed loud (extension load throws) rather than deferred to first use —
  // a missing/malformed policy file must never silently degrade to "no
  // policy" for a surface that can persist a proposal draft.
  const promotionPolicyPath = join(packageRoot, "references", "promotion-policy.json");
  let promotionPolicyRaw: unknown;
  try {
    promotionPolicyRaw = JSON.parse(readFileSync(promotionPolicyPath, "utf8"));
  } catch (err) {
    throw new Error(
      `Skill Coach: could not load promotion policy from ${promotionPolicyPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPromotionPolicy(promotionPolicyRaw)) {
    throw new Error(
      `Skill Coach: promotion policy at ${promotionPolicyPath} is missing required "createEvidence", "requiredGates" (a non-empty array of non-empty gate names), or "codeBearingAdditionalGate" (a non-empty string) fields.`,
    );
  }
  const promotionPolicy: PromotionPolicy = promotionPolicyRaw;
  if (!isCanaryPolicy(promotionPolicyRaw)) {
    throw new Error(`Skill Coach: promotion policy at ${promotionPolicyPath} is missing a numeric "canaryQualifyingUses" field.`);
  }
  const canaryPolicy: CanaryPolicy = promotionPolicyRaw;

  const packageJsonPath = join(packageRoot, "package.json");
  const packageJsonRaw: unknown = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  if (!isPackageJsonWithVersion(packageJsonRaw)) {
    throw new Error(`Skill Coach: ${packageJsonPath} is missing a string "version" field.`);
  }
  const engineVersion = packageJsonRaw.version;

  const coachReviewDeps: CoachReviewDeps = {
    stateDir: coachStateDir,
    readObservations,
    groupEvidence,
    readProposalRecords,
  };
  const coachProposeDeps: CoachProposeDeps = {
    ...coachReviewDeps,
    decideGroup,
    appendProposalRecord,
    policy: promotionPolicy,
    scanSecrets,
    newId: () => crypto.randomUUID(),
    now: () => new Date(),
    engineVersion,
  };
  /**
   * Defect 1 fix: re-reads authoritative sealed run metadata AND the
   * actual on-disk candidate bytes (never a caller-supplied hash) before
   * proving `content` byte-identical to the sealed candidate at
   * `runId`/`relPath`. Shared by `coachEvaluateDeps` (persists the proof
   * on the evaluation) and `contentBindingDeps` below (binds a
   * proposal-linked mutation's ACTUAL payload to that proof before a
   * grant is minted).
   */
  const verifySealedCandidate = (runId: string, relPath: string, content: string) =>
    verifySealedCandidateContent(coachStateDir, runId, relPath, content, { hashFile: hashBundleFile });
  const coachEvaluateDeps: CoachEvaluateDeps = {
    stateDir: coachStateDir,
    validateEvaluation,
    computeRecommendation,
    scanSecrets,
    readProposalRecords,
    appendEvaluationRecord,
    newId: () => crypto.randomUUID(),
    now: () => new Date(),
    engineVersion,
    policy: promotionPolicy,
    verifySealedCandidate,
  };
  const contentBindingDeps: ContentBindingDeps = {
    latestEvaluationFor: (proposalId) => latestEvaluationFor(proposalId, coachStateDir),
    computeRecommendation,
    verifySealedCandidate,
  };
  const coachEvaluationsDeps: CoachEvaluationsDeps = {
    stateDir: coachStateDir,
    readEvaluationRecords,
  };
  const evaluationLookupDeps: EvaluationLookupDeps = {
    resolveForRequest: (request) => resolveApprovalMatch(request, coachStateDir).context,
    classifyMatch: (request) => resolveApprovalMatch(request, coachStateDir).matchKind,
  };
  const coachCanaryUseDeps: CoachCanaryUseDeps = {
    stateDir: coachStateDir,
    recordCanaryUse,
    scanSecrets,
    newId: () => crypto.randomUUID(),
    now: () => new Date(),
    engineVersion,
    appendProposalRecord,
  };
  const coachCanariesDeps: CoachCanariesDeps = {
    stateDir: coachStateDir,
    readCanaryLines,
    computeSnapshots,
  };
  const canaryLookupDeps: CanaryLookupDeps = {
    resolveOpenCanaryForRequest: (request) => resolveOpenCanaryForRequest(request, coachStateDir),
  };
  const coachMetricsDeps: CoachMetricsDeps = {
    readLedgerEvents: () => ledger.readEvents(),
    readAllowInfoCount: () => readAllowInfoCount(coachStateDir),
    now: () => new Date(),
  };

  pi.on("tool_call", async (event: { toolName: string; input: unknown; toolCallId: string }, ctx: ExtensionContext) => {
    return handleToolCall(event, ctx.cwd, {
      describeMutation: (toolName, input, ctx) =>
        describeMutation(toolName, input, ctx) ?? describeShellMutation(toolName, input, ctx) ?? null,
      evaluateToolCall: (descriptor, context) => {
        const integrityReason = integrityGate();
        if (integrityReason) {
          return { decision: "blocked" as const, reason: integrityReason };
        }
        if (descriptor !== null) {
          const preconditions = checkCoachPreconditions(agentDir);
          if (!preconditions.ok) {
            return { decision: "blocked" as const, reason: `precondition:${preconditions.reason}` };
          }
          const bundle = verifyCoachBundle(agentDir, ctx.cwd);
          if (!bundle.ok) {
            return { decision: "blocked" as const, reason: `bundle_integrity:${bundle.reason}` };
          }
          const sealedRunHit = descriptor.targetPaths.find((path) => classifyRunWrite(path, coachStateDir).protected);
          if (sealedRunHit) {
            const classification = classifyRunWrite(sealedRunHit, coachStateDir);
            return { decision: "blocked" as const, reason: `sealed_run:${classification.reason ?? "sealed_run"}` };
          }
        }
        const proposalId = descriptor !== null ? resolveProposalIdForTargets(descriptor.targetPaths, coachStateDir) : undefined;
        return evaluateToolCall(descriptor, {
          ...context,
          agentDir,
          proposalId,
          contentBinding: contentBindingDeps,
          recordAllowInfo: allowInfoRecorder,
          beforeReserve: (approvedDescriptor, requestId) => {
            if (approvedDescriptor.operation !== "hindsight") {
              const request = ledger.get(requestId);
              versionStore.snapshot(
                requestId,
                approvedDescriptor,
                request ? { createdAt: request.createdAt, approvedAt: request.approvedAt, expiresAt: request.expiresAt } : undefined,
              );
            }
          },
        });
      },
      resolveAgentDir,
      ledger,
      terminalHint,
      reportBlock: (evt) => blockReporter.report(evt),
    });
  });

  pi.on("tool_result", async (event: { toolCallId: string; isError?: boolean }, ctx: ExtensionContext) => {
    handleToolResult(event, {
      finalizeToolCall,
      ledger,
      recordOutcome: (requestId, outcome, finalizedAt) => versionStore.recordOutcome(requestId, outcome, finalizedAt),
      // Stage 4: after a SUCCESSFUL finalize only, check whether it just
      // published a Stage 3 PROMOTE candidate and, if so, open its canary
      // window. Best-effort: any failure here is caught by
      // `handleToolResult` and handed to `onFinalizeLogError` below rather
      // than propagated — a canary-store problem must never turn an
      // already-committed successful finalize into a thrown error.
      detectAndOpenCanary: (requestId, finalizedAt) => {
        const request = ledger.get(requestId);
        if (!request) return;
        const grant: FinalizedGrant = { request, finalizedAt };
        const { records: proposals } = readProposalRecords(coachStateDir);
        const { records: evaluations } = readEvaluationRecords(coachStateDir);
        const publicationEvent = detectPublication(grant, proposals, evaluations);
        if (!publicationEvent) return;
        try {
          const canary = openCanary(coachStateDir, publicationEvent, canaryPolicy, {
            newId: () => crypto.randomUUID(),
            now: () => new Date(),
          });
          ctx.ui.notify(formatCanaryOpenedNotice(canary), "info");
        } catch (err) {
          // A canary already open for this proposal is expected (e.g. a
          // replayed finalize) and honored silently; every other
          // CanaryStoreError (retention limit, storage failure) rethrows
          // to `onFinalizeLogError` for visibility.
          if (err instanceof CanaryStoreError && err.code === "duplicate_open_canary") return;
          throw err;
        }
      },
      onFinalizeLogError: (err) => {
        console.error(`Skill Coach: publication/canary hook failed — ${err instanceof Error ? err.message : String(err)}`);
      },
    });
  });

  pi.registerCommand("coach", {
    description: "Improve, review, audit, approve, and monitor OMP skills",
    getArgumentCompletions: completeCoachSubcommand,
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const integrityReason = integrityGate();
      if (integrityReason) {
        ctx.ui.notify(`Skill Coach unavailable: ${integrityReason}`, "error");
        return;
      }
      const preconditions = checkCoachPreconditions(agentDir);
      if (!preconditions.ok) {
        ctx.ui.notify(`Skill Coach unavailable: ${preconditions.reason}.`, "error");
        return;
      }
      const bundle = verifyCoachBundle(agentDir);
      if (!bundle.ok) {
        ctx.ui.notify(`Skill Coach unavailable: reasoning bundle ${bundle.reason}.`, "error");
        return;
      }
      const outcome = runCoachCommand(args, {
        listPendingRequests: () => listPendingRequests({ ledger }),
        approveRequest: (requestId) => approveRequest(requestId, { ledger }),
        rejectRequest: (requestId, reason) => rejectRequest(requestId, reason, { ledger }),
        review: coachReviewDeps,
        propose: coachProposeDeps,
        evaluations: coachEvaluationsDeps,
        canaries: coachCanariesDeps,
        evaluationLookup: evaluationLookupDeps,
        canaryLookup: canaryLookupDeps,
        metrics: coachMetricsDeps,
        auditSkills: {
          listLoadedSkills: () =>
            getActiveSkills().map((skill) => ({
              name: skill.name,
              description: skill.description,
              filePath: skill.filePath,
              baseDir: skill.baseDir,
              source: skill.source,
            })),
          readFile: (filePath) => {
            try {
              return { ok: true, content: readFileSync(filePath, "utf-8") };
            } catch (err) {
              return { ok: false, error: err instanceof Error ? err.message : String(err) };
            }
          },
          listDir: (dirPath) => {
            try {
              return readdirSync(dirPath, { withFileTypes: true }).map((entry) => ({
                name: entry.name,
                isDirectory: entry.isDirectory(),
              }));
            } catch {
              return [];
            }
          },
          now: () => new Date(),
        },
      });
      await deliverCoachCommandOutcome(outcome, {
        notify: (text, level) => ctx.ui.notify(text, level),
        sendUserMessage: (text) => pi.sendUserMessage(text),
        sendGuidance: (text) =>
          pi.sendMessage(
            { customType: "skill-coach-guidance", content: text, display: false, attribution: "agent" },
            { deliverAs: "nextTurn", triggerTurn: true },
          ),
        logError: (text) => console.error(text),
      });
    },
  });

  pi.registerTool({
    name: "coach_observe",
    label: "Coach Observe",
    description:
      "Record a minimal, verified Skill Coach learning observation: kind, subject, evidence references, verification, affected artifacts, and impact. Never accepts raw transcript content.",
    parameters: z.object({
      kind: z.enum(OBSERVATION_KINDS as unknown as [string, ...string[]]),
      subject: z.string(),
      evidenceRefs: z.array(z.string()).min(1),
      verification: z.string(),
      affectedArtifacts: z.array(z.string()).min(1),
      impact: z.enum(["low", "medium", "high"]),
    }),
    hidden: false,
    loadMode: "discoverable",
    async execute(_toolCallId, params, signal) {
      const integrityReason = integrityGate();
      if (integrityReason) {
        return {
          content: [{ type: "text", text: `Skill Coach unavailable: ${integrityReason}` }],
          isError: true,
        };
      }
      const preconditions = checkCoachPreconditions(agentDir);
      if (!preconditions.ok) {
        return {
          content: [{ type: "text", text: `Skill Coach unavailable: ${preconditions.reason}.` }],
          isError: true,
        };
      }
      const bundle = verifyCoachBundle(agentDir);
      if (!bundle.ok) {
        return {
          content: [{ type: "text", text: `Skill Coach unavailable: reasoning bundle ${bundle.reason}.` }],
          isError: true,
        };
      }
      if (signal?.aborted) {
        return { content: [{ type: "text", text: "Cancelled" }], isError: true };
      }

      const outcome = await runCoachObserve(params, {
        scanSecrets,
        resolveAgentDir,
        newId: () => crypto.randomUUID(),
        now: () => new Date(),
        persist: (stateDir, jsonLine) => appendObservationLine(stateDir, jsonLine),
      });

      return {
        content: [{ type: "text", text: outcome.text }],
        isError: outcome.isError,
        details: outcome.id ? { id: outcome.id } : undefined,
      };
    },
  });

  pi.registerTool({
    name: "coach_propose",
    label: "Coach Propose",
    description:
      "Persist a draft Skill Coach evolution proposal for one evidence group: runs the deterministic decision engine against the injected policy and, on success, appends a status=\"draft\" proposal record. Never approves, grants, or mutates anything — the human reviews via /coach review and approves separately. Refuses (without storing anything) when shape/scope/usefulness input is missing or a secret-scan finding fires. Every actionable proposal (SKILL_PROPOSAL, MEMORY_PROPOSAL, RULE_PROPOSAL, AGENT_PROPOSAL) additionally REQUIRES a risk assessment reviewing the candidate against existing rules, skills, and agent definitions — a proposal that could break or override existing guidance is never emitted without an explicit conflict/mitigation record surfaced to the human.",
    parameters: z.object({
      groupId: z.string(),
      shape: z.enum(["procedure", "fact"]).optional(),
      scope: z.enum(["task", "governance"]).optional(),
      usefulness: z
        .object({
          problemSolved: z.string(),
          expectedBenefit: z.string(),
          expectedUses: z.string(),
          workReduction: z.string(),
          codeRecommended: z.boolean(),
          codeJustification: z.string(),
        })
        .optional(),
      risk: z
        .object({
          reviewedArtifacts: z.array(z.string()),
          conflicts: z.array(
            z.object({
              artifact: z.string(),
              description: z.string(),
            }),
          ),
          breakingChange: z.boolean(),
          mitigation: z.string(),
        })
        .optional(),
    }),
    hidden: false,
    loadMode: "discoverable",
    async execute(_toolCallId, params, signal) {
      const integrityReason = integrityGate();
      if (integrityReason) {
        return {
          content: [{ type: "text", text: `Skill Coach unavailable: ${integrityReason}` }],
          isError: true,
        };
      }
      const preconditions = checkCoachPreconditions(agentDir);
      if (!preconditions.ok) {
        return {
          content: [{ type: "text", text: `Skill Coach unavailable: ${preconditions.reason}.` }],
          isError: true,
        };
      }
      const bundle = verifyCoachBundle(agentDir);
      if (!bundle.ok) {
        return {
          content: [{ type: "text", text: `Skill Coach unavailable: reasoning bundle ${bundle.reason}.` }],
          isError: true,
        };
      }
      if (signal?.aborted) {
        return { content: [{ type: "text", text: "Cancelled" }], isError: true };
      }

      const argTokens = [
        params.groupId,
        params.shape ? `shape=${params.shape}` : undefined,
        params.scope ? `scope=${params.scope}` : undefined,
      ].filter((token): token is string => token !== undefined);

      const outcome = runCoachPropose(argTokens.join(" "), {
        ...coachProposeDeps,
        usefulness: params.usefulness,
        risk: params.risk,
      });

      return {
        content: [{ type: "text", text: outcome.text }],
        isError: outcome.level === "error",
      };
    },
  });

  pi.registerTool({
    name: "coach_evaluate",
    label: "Coach Evaluate",
    description:
      "Record a baseline-vs-candidate evaluation for a draft Skill Coach proposal: validates both trigger-case arms (paired, tallied), REQUIRED per-arm transcript references, and the REQUIRED plain-language behavior-change (before/after); recomputes the deterministic recommendation from the arms (a supplied value is never trusted); secret-scans every human-authored string; and — only if all of that clears — appends one evaluation record. OPTIONAL evaluationEvidence (iteration, held-out/train trigger trials, execution cost metrics, human/blind review, transcript analysis) deepens the recommendation; OPTIONAL contentGateDocuments preserves before/after authored text for deterministic safety-regression checking during reload and approval. Never approves, grants, or mutates anything.",
    parameters: z.object({
      proposalId: z.string(),
      runId: z.string(),
      subject: z.string(),
      baseline: z.object({
        label: z.literal("baseline"),
        triggerCases: z.array(
          z.object({
            kind: z.enum(["positive", "near_miss", "boundary"]),
            description: z.string(),
            outcome: z.enum(["pass", "fail"]),
          }),
        ),
        passCount: z.number(),
        failCount: z.number(),
      }),
      candidate: z.object({
        label: z.literal("candidate"),
        triggerCases: z.array(
          z.object({
            kind: z.enum(["positive", "near_miss", "boundary"]),
            description: z.string(),
            outcome: z.enum(["pass", "fail"]),
          }),
        ),
        passCount: z.number(),
        failCount: z.number(),
      }),
      baselineTranscripts: z.array(z.string()),
      candidateTranscripts: z.array(z.string()),
      behaviorChange: z.object({
        before: z.string(),
        after: z.string(),
      }),
      contentGateDocuments: z
        .object({
          before: z.string(),
          after: z.string(),
        })
        .optional(),
      sealedCandidateBinding: z
        .object({
          runId: z.string(),
          candidateRelPath: z.string(),
        })
        .optional(),
      evaluationEvidence: z
        .object({
          iteration: z.number(),
          previousEvaluationId: z.string().optional(),
          triggerTrials: z
            .array(
              z.object({
                caseIndex: z.number(),
                split: z.enum(["train", "held_out"]),
                runs: z.number(),
                expectedTrigger: z.boolean(),
                baselineTriggerCount: z.number(),
                candidateTriggerCount: z.number(),
              }),
            )
            .optional(),
          executionMetrics: z
            .object({
              baseline: z.object({
                durationMs: z.number(),
                totalTokens: z.number(),
                totalToolCalls: z.number(),
                errors: z.number(),
              }),
              candidate: z.object({
                durationMs: z.number(),
                totalTokens: z.number(),
                totalToolCalls: z.number(),
                errors: z.number(),
              }),
            })
            .optional(),
          humanReview: z
            .object({
              reviewRef: z.string(),
              preference: z.enum(["baseline", "candidate", "tie"]),
              rationale: z.string(),
            })
            .optional(),
          blindComparison: z
            .object({
              comparisonRef: z.string(),
              winner: z.enum(["baseline", "candidate", "tie"]),
              reasoning: z.string(),
            })
            .optional(),
          transcriptAnalysis: z
            .object({
              baselinePattern: z.string(),
              candidatePattern: z.string(),
              repeatedWork: z.array(z.string()),
              helperCandidates: z.array(z.string()),
              wastedSteps: z.array(z.string()),
            })
            .optional(),
        })
        .optional(),
    }),
    hidden: false,
    loadMode: "discoverable",
    async execute(_toolCallId, params, signal) {
      const integrityReason = integrityGate();
      if (integrityReason) {
        return {
          content: [{ type: "text", text: `Skill Coach unavailable: ${integrityReason}` }],
          isError: true,
        };
      }
      const preconditions = checkCoachPreconditions(agentDir);
      if (!preconditions.ok) {
        return {
          content: [{ type: "text", text: `Skill Coach unavailable: ${preconditions.reason}.` }],
          isError: true,
        };
      }
      const bundle = verifyCoachBundle(agentDir);
      if (!bundle.ok) {
        return {
          content: [{ type: "text", text: `Skill Coach unavailable: reasoning bundle ${bundle.reason}.` }],
          isError: true,
        };
      }
      if (signal?.aborted) {
        return { content: [{ type: "text", text: "Cancelled" }], isError: true };
      }

      const outcome = runCoachEvaluate(params, coachEvaluateDeps);

      return {
        content: [{ type: "text", text: outcome.text }],
        isError: outcome.level === "error",
      };
    },
  });

  pi.registerTool({
    name: "coach_canary",
    label: "Coach Canary",
    description:
      'Record one qualifying-use report against an open Skill Coach publication canary: canaryId, situation (what triggered the skill, plain language), outcome ("ok" | "regression"), a REQUIRED unique transcriptRef, and — for a regression — REQUIRED regressionEvidence (what went wrong, plain language). Three clean uses close the canary (skill fully promoted); any regression drafts a rollback proposal through the existing Stage 2 propose pipeline (status="draft", requires explicit human confirmation via /coach approve) — never applied automatically. Never grants or mutates the target skill itself.',
    parameters: z.object({
      canaryId: z.string(),
      situation: z.string(),
      outcome: z.enum(["ok", "regression"]),
      transcriptRef: z.string(),
      regressionEvidence: z.string().optional(),
    }),
    hidden: false,
    loadMode: "discoverable",
    async execute(_toolCallId, params, signal) {
      const integrityReason = integrityGate();
      if (integrityReason) {
        return {
          content: [{ type: "text", text: `Skill Coach unavailable: ${integrityReason}` }],
          isError: true,
        };
      }
      const preconditions = checkCoachPreconditions(agentDir);
      if (!preconditions.ok) {
        return {
          content: [{ type: "text", text: `Skill Coach unavailable: ${preconditions.reason}.` }],
          isError: true,
        };
      }
      const bundle = verifyCoachBundle(agentDir);
      if (!bundle.ok) {
        return {
          content: [{ type: "text", text: `Skill Coach unavailable: reasoning bundle ${bundle.reason}.` }],
          isError: true,
        };
      }
      if (signal?.aborted) {
        return { content: [{ type: "text", text: "Cancelled" }], isError: true };
      }

      const outcome = runCoachCanaryUse(params, coachCanaryUseDeps);

      return {
        content: [{ type: "text", text: outcome.text }],
        isError: outcome.level === "error",
      };
    },
  });
}
