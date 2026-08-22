// Pure, dependency-injected evolution decision engine for the Skill Coach
// extension (Stage 2, slice B).
//
// `decideGroup` turns one aggregated `EvidenceGroup` (produced by
// `evidence.ts`, slice A) plus the judgment inputs a session agent must
// explicitly supply (`shape`/`scope`/`usefulness`/`risk`) into either a
// schema-valid `CoachProposal` (validated internally via the existing,
// frozen `proposal.ts#validateProposal` — the engine never bypasses it) or
// an explicit refusal naming exactly what input is missing.
//
// No OMP runtime access, no filesystem I/O, no provider calls, and no
// runtime import of sibling Stage 2 slice modules — `secret-scan.ts`'s real
// `scanSecrets` arrives only via the injected `DecisionDeps`, so this module
// stays independently testable and independently compilable from slices A
// and C. `src/proposal.ts` and `src/stage2-types.ts` are Stage 1/frozen
// contracts this module is allowed to import and call, just never edit.
//
// Decision order (each rule short-circuits; the fired rule is recorded in
// `ruleApplied` on every `ok: true` result):
//   1. Secret gate — every human-supplied string in `inputs.usefulness` and
//      `inputs.risk` plus `group.keys` and member subjects is scanned; a
//      CRITICAL finding, or a degraded scan (partial-scan errors, even with
//      no CRITICAL finding), is a hard, display-safe refusal that never
//      echoes matched text. REVIEW-only findings never block here — this is
//      not the tool-call guard, which is the actual approval boundary — but
//      are recorded as an advisory `risks` line on any resulting proposal.
//   2. BLOCKED_EVIDENCE — unverified members or a groupless key set. Not
//      actionable: `risk` is always `null` on this result, even when the
//      caller supplied one — a review is meaningless without evidence to
//      review against.
//   3. Evidence threshold — below policy occurrence count and not the
//      single-high-impact exemption => NO_ACTION. Same as above: `risk` is
//      always `null`, never stored.
//   4. Usefulness report gate (plan §9 amendment) — required once a
//      decision could reach usefulness USEFUL; an incomplete
//      `problemSolved`/`workReduction` forces NOT_USEFUL instead of
//      refusing, but an absent report or empty `codeJustification` is
//      treated as a missing report and refused outright.
//   5. Governance risk gate (amendment #2) — required for every remaining
//      path, since every remaining path can reach an actionable proposal
//      state. A candidate must never reach the human gate without an
//      explicit review of whether it conflicts with, breaks, or overrides
//      existing rules, skills, or agent definitions:
//        - `inputs.risk` absent, or its `reviewedArtifacts` empty/all-blank
//          => the review was not performed => refused as
//          `missing_risk_assessment`.
//        - a non-empty `conflicts` list or `breakingChange: true` with a
//          blank `mitigation` => refused as `missing_conflict_mitigation`.
//      A clean assessment (no conflicts, not breaking) changes nothing else
//      about the decision. A conflicted/breaking assessment adds one risk
//      line per conflict (capped, with an overflow summary line past the
//      shared 16-item risks cap) plus one breaking-change line, and swaps
//      `humanGate.gate` to the conflict-confirmation variant.
//   6. Kind -> state mapping, using the dominant observation kind among the
//      group's members (most frequent; ties broken by severity order).
//   7. Every emitted proposal is re-validated via `validateProposal` before
//      being returned; a failure here is an engine bug and throws.

import { validateProposal, type ProposalInput } from "./proposal";
import type { CoachProposal, ObservationKind, ProposalState, ProposalUsefulness, SecretFinding, SecretScanResult } from "./types";
import type {
  DraftDecision,
  EvidenceGroup,
  GovernanceConflict,
  JudgmentInputs,
  PromotionPolicy,
  RiskAssessment,
  StoredObservation,
  UsefulnessReport,
} from "./stage2-types";

export interface DecisionDeps {
  scanSecrets: (text: string) => SecretScanResult;
}

const MAX_SUBJECT_LENGTH = 200;
const MAX_RATIONALE_LENGTH = 2000;
const MAX_LIST_ITEMS = 32;
const PROBLEM_EXCERPT_LENGTH = 300;
// Mirrors proposal.ts's frozen MAX_RISK_COUNT/MAX_SHORT_FIELD_LENGTH caps —
// duplicated locally (same convention as MAX_SUBJECT_LENGTH above) since
// proposal.ts does not export its internal constants.
const MAX_RISK_COUNT = 16;
const MAX_RISK_ITEM_LENGTH = 200;

/**
 * Severity order used only to break ties when two or more observation kinds
 * are equally frequent within a group's members. Higher-severity kinds
 * (things that already went wrong) outrank lower-severity ones (positive
 * patterns worth codifying).
 */
const KIND_SEVERITY_ORDER: readonly ObservationKind[] = [
  "skill_failure",
  "user_correction",
  "stale_guidance",
  "agent_change",
  "repeated_pattern",
  "verified_solution",
];

/** Three or more call sites below share this exact truncation formula. */
function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

/** Three or more call sites below share this exact blank-string test. */
function isBlank(value: string): boolean {
  return value.trim().length === 0;
}

/** Collapses whitespace to single spaces and truncates with an ellipsis marker. */
function excerptOneLine(value: string, maxLength: number): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLength) return oneLine;
  return `${oneLine.slice(0, Math.max(0, maxLength - 1))}…`;
}

/** Stable-order union of several string lists, deduped and capped. */
function unionCapped(lists: readonly (readonly string[])[], cap: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const item of list) {
      if (out.length >= cap) return out;
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

function buildSubject(group: EvidenceGroup, members: readonly StoredObservation[]): string {
  const source = group.keys.length > 0 ? group.keys : [...new Set(members.map((m) => m.observation.subject))];
  return truncate(source.join("; "), MAX_SUBJECT_LENGTH);
}

/**
 * Every human-supplied string this decision could persist or display:
 * `group.keys`, member subjects, and (when present) every `UsefulnessReport`
 * and `RiskAssessment` field. Never evidence refs or affected artifacts —
 * those are structured reference strings, not free text, per the assignment
 * contract.
 */
function collectScanTargets(
  group: EvidenceGroup,
  members: readonly StoredObservation[],
  inputs: JudgmentInputs,
): string[] {
  const targets: string[] = [...group.keys, ...members.map((m) => m.observation.subject)];
  const report = inputs.usefulness;
  if (report) {
    targets.push(
      report.problemSolved,
      report.expectedBenefit,
      report.expectedUses,
      report.workReduction,
      report.codeJustification,
    );
  }
  const risk = inputs.risk;
  if (risk) {
    targets.push(...risk.reviewedArtifacts);
    for (const conflict of risk.conflicts) {
      targets.push(conflict.artifact, conflict.description);
    }
    targets.push(risk.mitigation);
  }
  return targets.filter((s) => s.length > 0);
}

function secretRefusalDetail(findings: readonly SecretFinding[]): string {
  const rules = [...new Set(findings.map((f) => f.rule))].join(", ");
  return `Rejected: input failed secret scan (${rules}). Never include credential-shaped values in evidence, subjects, or usefulness-report fields.`;
}

function secretDegradedDetail(errorKinds: readonly string[]): string {
  const kinds = [...new Set(errorKinds)].join(", ");
  return `Rejected: secret scan could not fully scan the input (${kinds}) and cannot confirm it is safe. Simplify the input, or resubmit once the scan can complete cleanly.`;
}

/** One `proposal.risks` line summarizing REVIEW-severity findings — advisory only, never blocks; rule names only, never matched values. */
function reviewFindingsRiskLine(findings: readonly SecretFinding[]): string {
  const rules = [...new Set(findings.map((f) => f.rule))].join(", ");
  return truncate(`secret scan: ${findings.length} advisory finding(s) worth a human look before approval (rules: ${rules})`, MAX_RISK_ITEM_LENGTH);
}

function throwOnInvalidProposal(input: ProposalInput): CoachProposal {
  const result = validateProposal(input);
  if (!result.ok) {
    const detail = result.errors.map((e) => `${e.field}: ${e.message}`).join("; ");
    throw new Error(`decision engine produced an invalid proposal (this is an engine bug): ${detail}`);
  }
  return result.value;
}

function dominantKind(members: readonly StoredObservation[]): ObservationKind {
  const counts = new Map<ObservationKind, number>();
  for (const member of members) {
    counts.set(member.observation.kind, (counts.get(member.observation.kind) ?? 0) + 1);
  }
  let best: ObservationKind = KIND_SEVERITY_ORDER[0];
  let bestCount = -1;
  for (const kind of KIND_SEVERITY_ORDER) {
    const count = counts.get(kind) ?? 0;
    if (count > bestCount) {
      bestCount = count;
      best = kind;
    }
  }
  return best;
}

function buildKindMappingRationale(
  ruleApplied: string,
  mappingNote: string,
  group: EvidenceGroup,
  report: UsefulnessReport,
  forcedNotUseful: boolean,
): string {
  const base = `${ruleApplied} (${mappingNote}) — ${group.independentOccurrences} independent verified occurrence(s), max impact ${group.maxImpact}.`;
  const tail = forcedNotUseful
    ? " Usefulness forced to NOT_USEFUL: supplied report left problemSolved and/or workReduction empty."
    : ` Problem: ${excerptOneLine(report.problemSolved, PROBLEM_EXCERPT_LENGTH)}`;
  return truncate(base + tail, MAX_RATIONALE_LENGTH);
}

const CONFLICT_LINE_SUFFIX = " — requires explicit human confirmation";
const BREAKING_CHANGE_RISK_LINE = `breaking change to existing guidance${CONFLICT_LINE_SUFFIX}`;
const CONFLICT_GATE_TEXT = "Plannotator review + /coach approve + explicit conflict confirmation";
const DEFAULT_GATE_TEXT = "Plannotator review + /coach approve";

/** One `proposal.risks` line for a single governance conflict, capped to MAX_RISK_ITEM_LENGTH. */
function buildConflictLine(conflict: GovernanceConflict): string {
  const prefix = `conflict with ${conflict.artifact}: `;
  const budget = Math.max(0, MAX_RISK_ITEM_LENGTH - prefix.length - CONFLICT_LINE_SUFFIX.length);
  const description = excerptOneLine(conflict.description, budget);
  return truncate(`${prefix}${description}${CONFLICT_LINE_SUFFIX}`, MAX_RISK_ITEM_LENGTH);
}

/**
 * Appends conflict and breaking-change risk lines onto an in-progress
 * `risks` array, respecting the shared MAX_RISK_COUNT cap enforced by
 * `proposal.ts#validateProposal`. When more conflicts exist than remaining
 * capacity allows, the excess is collapsed into a single summary line
 * instead of silently dropping conflicts or exceeding the cap.
 */
function appendConflictRiskLines(risks: string[], risk: RiskAssessment): void {
  const breakingSlot = risk.breakingChange ? 1 : 0;
  const budget = Math.max(0, MAX_RISK_COUNT - risks.length - breakingSlot);
  const conflicts = risk.conflicts;
  if (conflicts.length > 0) {
    const overflow = conflicts.length > budget;
    const fit = overflow ? Math.max(0, budget - 1) : conflicts.length;
    for (const conflict of conflicts.slice(0, fit)) {
      risks.push(buildConflictLine(conflict));
    }
    if (overflow) {
      const remaining = conflicts.length - fit;
      risks.push(truncate(`+${remaining} more conflicts — see stored risk assessment`, MAX_RISK_ITEM_LENGTH));
    }
  }
  if (risk.breakingChange) risks.push(BREAKING_CHANGE_RISK_LINE);
}

export function decideGroup(
  group: EvidenceGroup,
  members: StoredObservation[],
  inputs: JudgmentInputs,
  policy: PromotionPolicy,
  deps: DecisionDeps,
): DraftDecision {
  // Rule 1: secret gate — always runs first, over whatever inputs exist.
  // CRITICAL findings and degraded scans both refuse outright; REVIEW
  // findings never block here (this is not the tool-call guard) but are
  // carried forward as an advisory `risks` line on any resulting proposal.
  const scanTargets = collectScanTargets(group, members, inputs);
  const scanResults: SecretScanResult[] = scanTargets.map((text) => deps.scanSecrets(text));
  const criticalFindings = scanResults.flatMap((r) => r.findings.filter((f) => f.severity === "CRITICAL"));
  if (criticalFindings.length > 0) {
    return { ok: false, refusal: "secret_finding", detail: secretRefusalDetail(criticalFindings) };
  }
  const degradedResults = scanResults.filter((r) => r.status === "degraded");
  if (degradedResults.length > 0) {
    return { ok: false, refusal: "secret_finding", detail: secretDegradedDetail(degradedResults.flatMap((r) => r.errors.map((e) => e.kind))) };
  }
  const reviewFindings = scanResults.flatMap((r) => r.findings.filter((f) => f.severity === "REVIEW"));

  const evidenceRefs = unionCapped(
    members.map((m) => m.observation.evidenceRefs),
    MAX_LIST_ITEMS,
  );
  const affectedArtifacts = unionCapped(
    members.map((m) => m.observation.affectedArtifacts),
    MAX_LIST_ITEMS,
  );
  const subject = buildSubject(group, members);

  // Rule 2: BLOCKED_EVIDENCE — unverifiable or keyless group. Not
  // actionable, so risk is never required or stored here even if supplied.
  if (!group.allVerified || group.keys.length === 0) {
    const reason = !group.allVerified
      ? "one or more members lack a verification statement"
      : "the group has no resolvable evidence keys";
    const proposal = throwOnInvalidProposal({
      state: "BLOCKED_EVIDENCE",
      usefulness: "INSUFFICIENT_EVIDENCE" satisfies ProposalUsefulness,
      subject,
      evidenceRefs,
      rationale: truncate(
        `blocked_evidence: ${reason} (occurrences=${group.independentOccurrences}, impact=${group.maxImpact}).`,
        MAX_RATIONALE_LENGTH,
      ),
      affectedArtifacts,
      risks: [],
      humanGate: { required: false, gate: "not applicable — insufficient evidence to gate" },
    });
    return { ok: true, proposal, usefulness: null, risk: null, ruleApplied: "blocked_evidence" };
  }

  // Rule 3: evidence threshold, with the single-high-impact exemption. Not
  // actionable, so risk is never required or stored here even if supplied.
  const threshold = policy.createEvidence.independentVerifiedOccurrences;
  const highImpactSingleExempt = group.independentOccurrences === 1 && group.maxImpact === "high";
  if (group.independentOccurrences < threshold && !highImpactSingleExempt) {
    const proposal = throwOnInvalidProposal({
      state: "NO_ACTION",
      usefulness: "INSUFFICIENT_EVIDENCE" satisfies ProposalUsefulness,
      subject,
      evidenceRefs,
      rationale: truncate(
        `evidence_threshold: ${group.independentOccurrences} independent verified occurrence(s) below policy threshold of ${threshold} (impact=${group.maxImpact}).`,
        MAX_RATIONALE_LENGTH,
      ),
      affectedArtifacts,
      risks: [],
      humanGate: { required: false, gate: "not applicable — insufficient evidence to gate" },
    });
    return { ok: true, proposal, usefulness: null, risk: null, ruleApplied: "evidence_threshold" };
  }

  // Rule 4: usefulness report gate — required for every remaining path,
  // since every remaining path can reach usefulness USEFUL. An absent
  // report or a blank `codeJustification` are both treated as "missing".
  const rawReport = inputs.usefulness;
  const report = rawReport && !isBlank(rawReport.codeJustification) ? rawReport : null;
  if (!report) {
    return {
      ok: false,
      refusal: "missing_usefulness_report",
      detail:
        "Rejected: this decision could emit usefulness USEFUL; a complete UsefulnessReport " +
        "(problemSolved, expectedBenefit, expectedUses, workReduction, codeRecommended, and a " +
        "non-empty codeJustification) is required before the engine will draft a proposal.",
    };
  }
  const forcedNotUseful = isBlank(report.problemSolved) || isBlank(report.workReduction);

  // Rule 5: governance risk gate (amendment #2) — required for every
  // remaining path, since every remaining path can reach an actionable
  // proposal state. The engine refuses to draft a proposal that could
  // silently break or override an existing rule, skill, or agent
  // definition without an explicit, human-reviewable risk assessment.
  const risk = inputs.risk;
  if (!risk || risk.reviewedArtifacts.length === 0 || risk.reviewedArtifacts.every(isBlank)) {
    return {
      ok: false,
      refusal: "missing_risk_assessment",
      detail:
        "Rejected: this decision could emit an actionable proposal; a RiskAssessment naming at " +
        "least one non-blank entry in reviewedArtifacts (the existing rules, skills, and agent " +
        "definitions actually checked for conflict) is required. The engine refuses to draft a " +
        "proposal that could silently break or override existing guidance.",
    };
  }
  const hasConflicts = risk.conflicts.length > 0;
  if ((hasConflicts || risk.breakingChange) && isBlank(risk.mitigation)) {
    return {
      ok: false,
      refusal: "missing_conflict_mitigation",
      detail:
        "Rejected: the risk assessment found a conflict with existing governance or marked this a " +
        "breaking change, but left mitigation blank. Explain how the conflict is resolved, or why " +
        "the override is justified, before the engine will draft a proposal.",
    };
  }

  // Rule 6: kind -> state mapping on the dominant observation kind.
  const kind = dominantKind(members);
  let state: ProposalState;
  let ruleApplied: string;
  let mappingNote: string;
  switch (kind) {
    case "repeated_pattern":
    case "verified_solution": {
      if (!inputs.shape) {
        return {
          ok: false,
          refusal: "missing_shape",
          detail: `Rejected: dominant kind "${kind}" requires an explicit shape ("procedure" or "fact") input; the engine refuses to infer it.`,
        };
      }
      state = inputs.shape === "procedure" ? "SKILL_PROPOSAL" : "MEMORY_PROPOSAL";
      ruleApplied = `kind_mapping:${kind}:${inputs.shape}`;
      mappingNote = inputs.shape === "procedure" ? "candidate procedure/skill" : "candidate fact/memory";
      break;
    }
    case "skill_failure":
    case "stale_guidance": {
      state = "SKILL_PROPOSAL";
      ruleApplied = `kind_mapping:${kind}:update`;
      mappingNote = "skill update/retire candidate";
      break;
    }
    case "user_correction": {
      if (!inputs.scope) {
        return {
          ok: false,
          refusal: "missing_scope",
          detail: 'Rejected: dominant kind "user_correction" requires an explicit scope ("task" or "governance") input; the engine refuses to infer it.',
        };
      }
      state = inputs.scope === "task" ? "MEMORY_PROPOSAL" : "RULE_PROPOSAL";
      ruleApplied = `kind_mapping:user_correction:${inputs.scope}`;
      mappingNote = inputs.scope === "task" ? "task-scoped correction" : "governance-scoped correction";
      break;
    }
    case "agent_change": {
      state = "AGENT_PROPOSAL";
      ruleApplied = "kind_mapping:agent_change";
      mappingNote = "agent behavior change candidate";
      break;
    }
    default: {
      // Exhaustiveness guard: fail loud rather than silently mis-classify an
      // unrecognized kind (ObservationKind is a closed six-member union).
      const unreachable: never = kind;
      throw new Error(`decision engine: unhandled observation kind ${String(unreachable)}`);
    }
  }

  if (forcedNotUseful) ruleApplied = `${ruleApplied}+forced_not_useful`;

  const risks: string[] = [];
  if (report.codeRecommended) risks.push("code-bearing candidate requires sandbox approval gate");

  const conflictsPresent = hasConflicts || risk.breakingChange;
  if (conflictsPresent) {
    appendConflictRiskLines(risks, risk);
    ruleApplied = `${ruleApplied}+conflicts`;
  }

  if (reviewFindings.length > 0 && risks.length < MAX_RISK_COUNT) {
    risks.push(reviewFindingsRiskLine(reviewFindings));
    ruleApplied = `${ruleApplied}+secret_review`;
  }

  const rationale = truncate(
    `${buildKindMappingRationale(ruleApplied, mappingNote, group, report, forcedNotUseful)} conflicts=${risk.conflicts.length} breaking=${risk.breakingChange}.`,
    MAX_RATIONALE_LENGTH,
  );

  const proposal = throwOnInvalidProposal({
    state,
    usefulness: (forcedNotUseful ? "NOT_USEFUL" : "USEFUL") satisfies ProposalUsefulness,
    subject,
    evidenceRefs,
    rationale,
    affectedArtifacts,
    risks,
    humanGate: { required: true, gate: conflictsPresent ? CONFLICT_GATE_TEXT : DEFAULT_GATE_TEXT },
  });

  return { ok: true, proposal, usefulness: report, risk, ruleApplied };
}
