// Human Decision Report (amendment #3, approved 2026-08-08, Osama) — plain-
// language rendering for the candidate-evaluation approval gate.
//
// Pure formatter: no new judgment, no new stores, no I/O, no OMP access.
// It reads only what the earlier Stage 2/3 gates already forced into
// existence — `UsefulnessReport`, `RiskAssessment`, and a
// `StoredEvaluationRecord`'s recomputed `RecommendationResult` — and
// translates them into the seven fixed-order plain-language sections a
// human approver reads BEFORE any technical record (plan §4.1). Sections
// 1-7 never contain hashes, rule ids, schema state names (e.g.
// "SKILL_PROPOSAL"), or counts-jargon; `renderTechnicalDetails` is the
// separate, explicitly-collapsed view for that.
//
// `/coach approve`'s summary and `coach_evaluate`'s output both call
// `renderDecisionReport` first, then `renderTechnicalDetails` under a
// "Technical details" divider the caller (src/handlers.ts) supplies —
// never leading, always after.

import { summarizeHeldOutTrials } from "./evaluation";
import type { PromotionPolicy } from "./stage2-types";
import type {
  DecisionReportInput,
  EvaluationArm,
  EvaluationEvidence,
  EvaluationRecommendation,
  RiskAssessment,
  SealResult,
} from "./stage3-types";

const NO_USEFULNESS_REPORT = "no usefulness report recorded (pre-amendment proposal)";
const NO_RISK_ASSESSMENT = "no risk assessment recorded (pre-amendment proposal)";
const NOT_YET_EVALUATED = "not yet evaluated";

/**
 * Strips decision-engine jargon from human-facing prose sourced from the
 * proposal rationale: the leading ruleApplied id (with or without the
 * "kind_mapping:" prefix, including "+conflicts"/"+forced_not_useful"
 * suffixes), the "(candidate ...)" classifier parenthetical, and the
 * trailing "conflicts=<n> breaking=<bool>" counters. Occurrence/impact
 * prose is kept — it is meaningful to a human.
 */
function stripJargon(text: string): string {
  return text
    .replace(/^\s*(?:kind_mapping:)?[a-z]+(?:_[a-z]+)+(?::[a-z_]+)*(?:\+[a-z_]+)*\s*/, "")
    .replace(/\(candidate [^)]*\)\s*(?:—\s*)?/gi, "")
    .replace(/\s*conflicts=\d+\s+breaking=(?:true|false)\.?/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Section 1 — The issue
// ---------------------------------------------------------------------------

function renderIssue(input: DecisionReportInput): string {
  const usefulness = input.proposal.usefulness;
  if (!usefulness) return NO_USEFULNESS_REPORT;
  const problem = usefulness.problemSolved.trim();
  if (problem.length > 0) return problem;
  const rationale = stripJargon(input.proposal.proposal.rationale);
  return rationale.length > 0 ? rationale : NO_USEFULNESS_REPORT;
}

// ---------------------------------------------------------------------------
// Section 2 — How the skill solves it
// ---------------------------------------------------------------------------

function renderHowItSolves(input: DecisionReportInput): string {
  const subject = stripJargon(input.proposal.proposal.subject);
  const rationale = stripJargon(input.proposal.proposal.rationale);
  const subjectSentence = subject.length === 0 ? "" : subject.endsWith(".") ? subject : `${subject}.`;
  if (rationale.length === 0) return subjectSentence || "(no description recorded)";
  return subjectSentence.length > 0 ? `${subjectSentence} ${rationale}` : rationale;
}

// ---------------------------------------------------------------------------
// Section 3 — Benefits
// ---------------------------------------------------------------------------

function renderBenefits(input: DecisionReportInput): string[] {
  const usefulness = input.proposal.usefulness;
  if (!usefulness) return [NO_USEFULNESS_REPORT];

  const bullets: string[] = [];
  const benefit = usefulness.expectedBenefit.trim();
  const workReduction = usefulness.workReduction.trim();
  const uses = usefulness.expectedUses.trim();
  if (benefit.length > 0) bullets.push(`- ${benefit}`);
  if (workReduction.length > 0) bullets.push(`- Saves work: ${workReduction}`);
  if (uses.length > 0) bullets.push(`- Will help with: ${uses}`);

  return bullets.length > 0 ? bullets : [NO_USEFULNESS_REPORT];
}

// ---------------------------------------------------------------------------
// Section 4 — Old behavior -> new behavior
// ---------------------------------------------------------------------------

function renderBehaviorChange(input: DecisionReportInput): string[] {
  if (!input.evaluation) return [NOT_YET_EVALUATED];
  const { before, after } = input.evaluation.provenance.behaviorChange;
  return [`Before: ${before}`, `After: ${after}`];
}

// ---------------------------------------------------------------------------
// Section 5 — What is affected
// ---------------------------------------------------------------------------

function renderAffected(input: DecisionReportInput): string[] {
  const artifacts = input.proposal.proposal.affectedArtifacts;
  if (artifacts.length === 0) return ["(none)"];
  return artifacts.map((artifact) => `- ${artifact}`);
}

// ---------------------------------------------------------------------------
// Section 6 — Risk evaluation
// ---------------------------------------------------------------------------

function renderRisk(risk: RiskAssessment | null): string[] {
  if (!risk) return [NO_RISK_ASSESSMENT];

  const lines: string[] = [];
  for (const conflict of risk.conflicts) {
    lines.push(`It touches ${conflict.artifact}: ${conflict.description}. Handled: ${risk.mitigation}.`);
  }
  if (risk.breakingChange) {
    lines.push(`This intentionally changes existing behavior (breaking change). Handled: ${risk.mitigation}.`);
  }

  if (risk.conflicts.length > 0 || risk.breakingChange) {
    lines.push("⚠ This needs your explicit confirmation before approval.");
  } else {
    const checked = risk.reviewedArtifacts.length > 0 ? risk.reviewedArtifacts.join(", ") : "(none)";
    lines.push(`No conflicts with your existing rules or skills were found (checked: ${checked}).`);
  }

  return lines;
}

// ---------------------------------------------------------------------------
// Section 7 — Recommendation
// ---------------------------------------------------------------------------

/** Plain-language verdict word, shared with the `/coach evaluations` listing so both surfaces describe a recommendation the same way. */
export function describeRecommendation(recommendation: EvaluationRecommendation): string {
  switch (recommendation) {
    case "PROMOTE":
      return "Recommended";
    case "REJECT":
      return "Not recommended";
    case "NEEDS_REVISION":
      return "Needs another pass";
  }
}

/** Signed integer for a cost-delta line: `"+12"` or `"-7"` or `"0"`. */
function formatSignedDelta(n: number): string {
  return n > 0 ? `+${n}` : `${n}`;
}

/**
 * Renders the base verdict line plus, when `evaluationEvidence` (amendment
 * #4) was supplied, plain-language explanation of WHY: the held-out
 * trigger score both arms scored, the execution cost delta, any human or
 * blind-comparison preference, and transcript insights. Every added line
 * is derived from evidence the human already approved supplying — no new
 * judgment is introduced here, only formatting of already-gated numbers
 * (`summarizeHeldOutTrials` is the same function `computeRecommendation`
 * used to decide, so the score shown always matches the verdict reason).
 */
function renderRecommendation(input: DecisionReportInput): string[] {
  if (!input.recommendation) return ["No evaluation yet — approve only if you accept an unevaluated skill"];

  const lines = [`${describeRecommendation(input.recommendation.recommendation)} — ${input.recommendation.reason}`];

  const evidence: EvaluationEvidence | undefined = input.evaluation?.provenance.evaluationEvidence;
  if (!evidence) return lines;

  const heldOut = summarizeHeldOutTrials(evidence);
  if (heldOut) {
    lines.push(
      `Held-out trigger score: baseline ${Math.round(heldOut.baselineScore * 100)}% correct vs candidate ${Math.round(heldOut.candidateScore * 100)}% correct (${heldOut.totalRuns} held-out runs).`,
    );
  }

  if (evidence.executionMetrics) {
    const { baseline, candidate } = evidence.executionMetrics;
    lines.push(
      `Cost delta (candidate vs baseline): ${formatSignedDelta(candidate.durationMs - baseline.durationMs)}ms duration, ${formatSignedDelta(candidate.totalTokens - baseline.totalTokens)} tokens, ${formatSignedDelta(candidate.totalToolCalls - baseline.totalToolCalls)} tool calls, ${formatSignedDelta(candidate.errors - baseline.errors)} errors.`,
    );
  }

  if (evidence.humanReview) {
    lines.push(`Human review preferred ${evidence.humanReview.preference} — ${evidence.humanReview.rationale}`);
  }

  if (evidence.blindComparison) {
    lines.push(`Blind comparison preferred ${evidence.blindComparison.winner} — ${evidence.blindComparison.reasoning}`);
  }

  if (evidence.transcriptAnalysis) {
    const insight = evidence.transcriptAnalysis;
    lines.push(`Transcript insight — baseline: ${insight.baselinePattern}`);
    lines.push(`Transcript insight — candidate: ${insight.candidatePattern}`);
    if (insight.repeatedWork.length > 0) lines.push(`- Repeated work the candidate avoids: ${insight.repeatedWork.join("; ")}`);
    if (insight.helperCandidates.length > 0) lines.push(`- Helper opportunities noticed: ${insight.helperCandidates.join("; ")}`);
    if (insight.wastedSteps.length > 0) lines.push(`- Wasted steps the candidate avoids: ${insight.wastedSteps.join("; ")}`);
  }

  return lines;
}

// ---------------------------------------------------------------------------
// Public renderers
// ---------------------------------------------------------------------------

/**
 * Renders the seven plain-language sections in fixed order (plan §4.1).
 * Every line here is safe to show a human who has never seen a proposal
 * record, a schema, or a rule id.
 */
export function renderDecisionReport(input: DecisionReportInput): string[] {
  return [
    "The issue",
    renderIssue(input),
    "",
    "How the skill solves it",
    renderHowItSolves(input),
    "",
    "Benefits",
    ...renderBenefits(input),
    "",
    "Old behavior → new behavior",
    ...renderBehaviorChange(input),
    "",
    "What is affected",
    ...renderAffected(input),
    "",
    "Risk evaluation",
    ...renderRisk(input.proposal.risk),
    "",
    "Recommendation",
    ...renderRecommendation(input),
  ];
}

// ---------------------------------------------------------------------------
// Required-gates status checklist (references/promotion-policy.json)
// ---------------------------------------------------------------------------

/** Real, honest per-gate enforcement status for the human-facing checklist below. `"partially_enforced"` names a gate where SOME of the policy's documented conditions are mechanically checked and others are not — see `authoritative-evidence` below for the one gate that currently needs it. */
export interface RequiredGateStatus {
  gate: string;
  status: "enforced" | "partially_enforced" | "not_automated";
  evidence: string;
}

const FALLBACK_UNRECOGNIZED_GATE_EVIDENCE =
  "No assessment implemented for this gate name in assessRequiredGates — the promotion policy named a gate this function does not recognize. Treat as unverified until this function is updated to cover it; never silently dropped from the checklist.";

/**
 * Real, source-grounded evidence for each of the five named
 * `requiredGates` entries in `references/promotion-policy.json` (the
 * sixth, conditional `codeBearingAdditionalGate`, is
 * `CODE_BEARING_GATE_EVIDENCE` below). Three are fully enforced in code
 * (`secret-and-portability-preflight`, `positive-negative-boundary-
 * evaluation`, `human-publication-approval`); `authoritative-evidence` is
 * `"partially_enforced"` — the normal evidence threshold is a separate,
 * fully-enforced mechanism, and the single-occurrence exemption itself
 * mechanically checks only one of the four qualities the policy documents
 * for it, and the evidence string below says precisely which one and why
 * the other three are not; `duplicate-search` is disclosed as genuinely
 * not automated — three related-but-insufficient signals exist
 * (`skill-audit.ts#computeOverlaps`'s lexical cross-skill overlap
 * detector, the still-unwired `SkillAuditDeps.listDiagnostics` host hook,
 * and `decision.ts#decideGroup`'s caller-asserted `reviewedArtifacts`
 * precondition) and the evidence string below names all three and says
 * precisely why none satisfies this gate. This table is the single place
 * that claim is made or denied; nothing here is invented and nothing is
 * silently omitted.
 */
const KNOWN_GATE_EVIDENCE: Record<string, { status: RequiredGateStatus["status"]; evidence: string }> = {
  "authoritative-evidence": {
    status: "partially_enforced",
    evidence:
      "decision.ts#decideGroup enforces two separate mechanisms, not two of promotion-policy.json's createEvidence.singleOccurrenceAllowedWhen's four documented conditions. First, the normal evidence threshold (policy.createEvidence.independentVerifiedOccurrences) is enforced whenever the single-occurrence exemption isn't in play — this threshold is a separate policy field, not one of the four documented exemption qualities. Second, when independentOccurrences === 1 (the precondition for the exemption applying, not itself one of the four documented qualities), the highImpactSingleExempt carve-out admits the group only if maxImpact === 'high' — mechanically checking exactly ONE of the four qualities createEvidence.singleOccurrenceAllowedWhen documents (\"high-impact, non-obvious, strongly proven, and broadly reusable\"). The other three — non-obvious, strongly proven, and broadly reusable — are NOT independently computed anywhere in this package: EvidenceGroup (stage2-types.ts) has no field representing non-obviousness, proof strength, or reusability breadth. Like duplicate-search below, this half of the gate is disclosed as relying on the session agent's honest judgment, backed by the mandatory human-approval gate downstream — never silently assumed enforced.",
  },
  "duplicate-search": {
    status: "not_automated",
    evidence:
      'Three related-but-insufficient signals exist in this codebase; none satisfies this gate. (1) skill-audit.ts#computeOverlaps runs a tokenized, Jaccard-threshold comparison of a skill\'s name+description against every OTHER currently loaded skill, naming term-overlap detail strings and — above a stricter jaccard/shared-token bar — recommending "merge" (behaviorally tested in tests/skill-audit.test.ts, which proves both high-confidence-overlap detection and weak-overlap rejection). It runs only inside /coach audit-skills\'s and /coach act\'s separate, read-only advisory flow (handlers.ts#runCoachAuditSkills / runCoachAct) — never as a precondition gating coach_propose, decideGroup, or any promotion path — is scoped only to the skills the current session has actually loaded, never the full skill library, and its comparison is lexical/token-based, never semantic. (2) SkillAuditDeps.listDiagnostics (skill-audit.ts / handlers.ts) is an OPTIONAL host-supplied resource-collision diagnostic that, as of this writing, no host wiring supplies. (3) decision.ts#decideGroup\'s governance-conflict gate refuses every actionable proposal unless the caller supplies a RiskAssessment with a non-blank reviewedArtifacts entry — per stage2-types.ts\'s RiskAssessment doc comment, "[g]overnance artifacts actually reviewed for conflict (rule names, skill names, agent names)" — but this is caller-ASSERTED, structurally shallow evidence: nothing validates that a named artifact actually exists or was genuinely searched, and any non-blank string satisfies it. None of the three signals is wired to gate proposal creation or promotion the way this checklist describes, so this remains a disclosed, currently-unautomated gate, not a silently-skipped one; building real duplicate detection wired into the promotion path is a separate feature with its own design questions this checklist does not invent an answer to.',
  },
  "secret-and-portability-preflight": {
    status: "enforced",
    evidence:
      "coach-state.ts runs scanSecrets and scanPortability unconditionally before persisting an observation (throws UnscannedObservationRejectedError on any gap), and guard.ts runs scanPortability before a protected mutation is allowed through.",
  },
  "positive-negative-boundary-evaluation": {
    status: "enforced",
    evidence:
      'evaluation.ts#computeRecommendation\'s "insufficient_case_coverage" check requires at least one paired near_miss case and one paired boundary case in the trigger-case set before the PROMOTE branch may fire; their absence returns NEEDS_REVISION instead, even when a positive case improved.',
  },
  "human-publication-approval": {
    status: "enforced",
    evidence:
      "guard.ts#evaluateToolCall's ledger-reservation path never returns \"allow\" for a mutation until a matching grant request's status is \"approved\" (re-verified against the target's current filesystem identity). The only path that can set a request's status to \"approved\" is guard.ts#approveRequest -> ledger.ts#Ledger.approve, itself reachable only from commands.ts's \"approve\" branch (parseCoachCommand, wired through handlers.ts's runCoachCommand), which requires an explicit human-supplied request id — \"/coach approve\" with no id is rejected before any ledger call. No model tool, evaluation handler, publication handler, or hook calls approveRequest or Ledger.approve on its own. Behaviorally proven end-to-end in tests/security-core.test.ts's \"approval guard\" suite and this file's own real-Ledger approval test.",
  },
};

/** Evidence for the sixth, conditional gate (`codeBearingAdditionalGate`) when it matches the one name this codebase currently recognizes. `sealRun`'s refusal primitive exists and is correct, but is not production-wired — see the evidence string for exactly why this is `not_automated`, not `enforced`. */
const CODE_BEARING_GATE_EVIDENCE = {
  status: "not_automated" as const,
  evidence:
    "run-workspace.ts#sealRun correctly refuses to seal a code-bearing run (isDocOnlyRelPath classifies everything outside SKILL.md/*.md/references/ as code-bearing) unless deps.sandboxApproved(runId) is true — see sealRun's `if (codeBearing && !deps.sandboxApproved(runId))` check, which throws sandbox_approval_required rather than defaulting to allow. But sealRun has no production caller anywhere in this codebase: a repository-wide search for every import of run-workspace.ts's sealRun across index.ts, src/, and scripts/ finds none — the only importer is tests/run-workspace.test.ts. sandboxApproved itself is an arbitrary caller-injected predicate with no tie to a ledger, an explicit human-supplied request id, or any human-approval provenance (contrast human-publication-approval above, where approveRequest is reachable only through commands.ts's explicit-request-id \"approve\" branch); any caller could satisfy it with () => true. So today this is a tested, fail-closed primitive with zero production wiring — nothing in the running system calls it for a real promotion, so it protects nothing yet. Wiring sealRun into a real, ledger-backed sandbox-approval chain analogous to guard.ts's is a separate, larger feature this checklist does not invent an answer for.",
};

/**
 * Real per-gate enforcement status for all six named promotion gates —
 * the five `policy.requiredGates` entries plus `policy.codeBearingAdditionalGate` —
 * for the Human Decision Report's technical view. Pure lookup: no I/O, no
 * new judgment, same policy in always yields the same output. An
 * unrecognized gate name (a future `promotion-policy.json` edit this
 * function hasn't been updated for) surfaces as its own explicit
 * `not_automated` entry with a fail-visible explanation — this codebase's
 * standing doctrine (`precondition.ts`, this module) is never silent about
 * being blind, so an unknown gate is never silently dropped from the list.
 */
export function assessRequiredGates(policy: PromotionPolicy): RequiredGateStatus[] {
  const results: RequiredGateStatus[] = policy.requiredGates.map((gate) => {
    const known = KNOWN_GATE_EVIDENCE[gate];
    return known ? { gate, ...known } : { gate, status: "not_automated", evidence: FALLBACK_UNRECOGNIZED_GATE_EVIDENCE };
  });

  const codeBearingGate = policy.codeBearingAdditionalGate;
  const codeBearingKnown = codeBearingGate === "human-sandbox-execution-approval" ? CODE_BEARING_GATE_EVIDENCE : undefined;
  results.push(
    codeBearingKnown
      ? { gate: codeBearingGate, ...codeBearingKnown }
      : { gate: codeBearingGate, status: "not_automated", evidence: FALLBACK_UNRECOGNIZED_GATE_EVIDENCE },
  );

  return results;
}

/** Optional companion data the technical view can surface when available; sealing happens after an evaluation is recorded, so `SealResult` is never guaranteed to exist yet. `policy` is optional so every existing caller keeps rendering exactly as before when it is omitted. */
export interface TechnicalDetailsOptions {
  seal?: SealResult;
  policy?: PromotionPolicy;
}

function renderArmTable(arm: EvaluationArm, transcripts: string[]): string[] {
  return arm.triggerCases.map((triggerCase, index) => {
    const transcript = transcripts[index] ?? "(missing)";
    return `  [${triggerCase.kind}] ${triggerCase.description} — ${triggerCase.outcome} (transcript: ${transcript})`;
  });
}

/**
 * Renders the collapsed technical view: per-arm trigger-case tables (with
 * their transcript refs), the run id, and the candidate bundle's combined
 * hash once sealed. Always AFTER the plain-language report, under a
 * "Technical details" divider the caller supplies — this function returns
 * only the body lines, not the divider itself, so callers control exactly
 * how the two views are joined.
 */
export function renderTechnicalDetails(input: DecisionReportInput, options: TechnicalDetailsOptions = {}): string[] {
  if (!input.evaluation) {
    return options.policy
      ? ["Required gates:", ...assessRequiredGates(options.policy).map((g) => `  [${g.status}] ${g.gate} — ${g.evidence}`), "", NOT_YET_EVALUATED]
      : [NOT_YET_EVALUATED];
  }

  const { evaluation, provenance } = input.evaluation;
  const lines: string[] = [`runId: ${evaluation.runId}`];

  // Fail-visible: the content gate's run status is always stated, never omitted.
  // A gate that silently does not run must not read as a gate that passed —
  // "not_applicable" and "unavailable" are materially different from "ran".
  const contentGate = input.recommendation?.contentGate ?? "not_applicable";
  lines.push(`contentGate: ${contentGate}`);
  if (input.recommendation?.contentGateDetail) {
    lines.push(`contentGate detail: ${input.recommendation.contentGateDetail}`);
  }

  if (options.policy) {
    lines.push("", "Required gates:", ...assessRequiredGates(options.policy).map((g) => `  [${g.status}] ${g.gate} — ${g.evidence}`));
  }

  lines.push("", "Baseline arm:", ...renderArmTable(evaluation.baseline, provenance.baselineTranscripts));
  lines.push("", "Candidate arm:", ...renderArmTable(evaluation.candidate, provenance.candidateTranscripts));

  if (provenance.evaluationEvidence) {
    const evidence = provenance.evaluationEvidence;
    lines.push("", `evaluationEvidence.iteration: ${evidence.iteration}`);
    if (evidence.previousEvaluationId) {
      lines.push(`evaluationEvidence.previousEvaluationId: ${evidence.previousEvaluationId}`);
    }
    if (evidence.humanReview) {
      lines.push(`evaluationEvidence.humanReview.reviewRef: ${evidence.humanReview.reviewRef}`);
    }
    if (evidence.blindComparison) {
      lines.push(`evaluationEvidence.blindComparison.comparisonRef: ${evidence.blindComparison.comparisonRef}`);
    }
  }

  if (options.seal) {
    lines.push("", `combinedHash: ${options.seal.combinedHash}`);
  }

  return lines;
}
