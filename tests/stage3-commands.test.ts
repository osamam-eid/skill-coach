// Tests for Stage 3's Slice C surfaces: the plain-language Human Decision
// Report (`src/decision-report.ts`) and its wiring through `runCoachEvaluate`,
// `runCoachEvaluations`, and the `/coach approve` enrichment. Most
// collaborators are hand-built fakes, while lifecycle cases intentionally
// exercise the real validation and evaluation store.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvaluationRecord, readEvaluationRecords } from "../src/evaluation-store";
import { computeRecommendation, validateEvaluation } from "../src/evaluation";
import { scanSecrets } from "../src/secret-scan";
import { assessRequiredGates, describeRecommendation, renderDecisionReport, renderTechnicalDetails, type RequiredGateStatus } from "../src/decision-report";
import {
  recomputeApprovalRecommendation,
  runCoachCommand,
  runCoachEvaluate,
  runCoachEvaluations,
  type CoachCommandDeps,
  type CoachEvaluateDeps,
  type CoachEvaluationsDeps,
  type EvaluationLookupDeps,
} from "../src/handlers";
import { approveRequest, evaluateToolCall } from "../src/guard";
import { Ledger } from "../src/ledger";
import type { GrantRequest, MutationDescriptor } from "../src/types";
import type { CoachProposal, PromotionPolicy, RiskAssessment, StoredProposalRecord, UsefulnessReport } from "../src/stage2-types";
import type {
  ContentGateDocuments,
  DecisionReportInput,
  EvaluationArm,
  EvaluationEvidence,
  EvaluationInput,
  EvaluationValidationResult,
  RecommendationResult,
  StoredEvaluationRecord,
} from "../src/stage3-types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const USEFULNESS: UsefulnessReport = {
  problemSolved: "agents kept forgetting to secret-scan human input before persisting it",
  expectedBenefit: "eliminates that class of leak entirely",
  expectedUses: "every coach_propose and coach_evaluate call — observed weekly",
  workReduction: "removes manual review of each payload; baseline cost ~5min/incident",
  codeRecommended: true,
  codeJustification: "the scan is mechanical and deterministic",
};

const PROPOSAL: CoachProposal = {
  state: "SKILL_PROPOSAL",
  usefulness: "USEFUL",
  subject: "kind_mapping: Add retry-backoff helper",
  evidenceRefs: ["ref-1"],
  rationale: "kind_mapping:repeated_pattern — two verified occurrences of the same failure",
  affectedArtifacts: ["skill:retry-helper", "rule:example-guardrail"],
  risks: [],
  humanGate: { required: true, gate: "Plannotator review + /coach approve" },
};

const RISK_CLEAN: RiskAssessment = {
  reviewedArtifacts: ["skill:retry-helper", "rule:example-guardrail"],
  conflicts: [],
  breakingChange: false,
  mitigation: "",
};

const RISK_CONFLICT: RiskAssessment = {
  reviewedArtifacts: ["skill:retry-helper", "rule:example-guardrail"],
  conflicts: [{ artifact: "rule:example-guardrail", description: "would relax a mandatory review step" }],
  breakingChange: true,
  mitigation: "narrowed scope so the guardrail rule still applies unchanged",
};

function proposalRecord(overrides: Partial<StoredProposalRecord> = {}): StoredProposalRecord {
  return {
    proposalId: "proposal-1",
    recordedAt: "2026-08-08T00:02:00.000Z",
    status: "draft",
    proposal: PROPOSAL,
    usefulness: USEFULNESS,
    risk: RISK_CLEAN,
    provenance: { groupId: "group-foo", observationIds: ["obs-1"], policyVersion: 1, engineVersion: "0.3.0-test" },
    ...overrides,
  };
}

function triggerArm(label: "baseline" | "candidate", outcomes: Array<"pass" | "fail">): EvaluationArm {
  const kinds: Array<"positive" | "near_miss" | "boundary"> = ["positive", "near_miss", "boundary"];
  const triggerCases = outcomes.map((outcome, i) => ({
    kind: kinds[i % kinds.length]!,
    description: `case ${i + 1}`,
    outcome,
  }));
  return {
    label,
    triggerCases,
    passCount: outcomes.filter((o) => o === "pass").length,
    failCount: outcomes.filter((o) => o === "fail").length,
  };
}

function evaluationRecord(overrides: Partial<StoredEvaluationRecord> = {}): StoredEvaluationRecord {
  const baseline = triggerArm("baseline", ["fail", "pass", "pass"]);
  const candidate = triggerArm("candidate", ["pass", "pass", "pass"]);
  return {
    evaluationId: "eval-1",
    recordedAt: "2026-08-08T00:03:00.000Z",
    evaluation: { runId: "run-1", subject: "retry-backoff candidate", baseline, candidate, recommendation: "PROMOTE" },
    provenance: {
      proposalId: "proposal-1",
      runId: "run-1",
      engineVersion: "0.3.0-test",
      usefulness: USEFULNESS,
      risk: RISK_CLEAN,
      baselineTranscripts: ["history://t1", "history://t2", "history://t3"],
      candidateTranscripts: ["history://c1", "history://c2", "history://c3"],
      behaviorChange: { before: "agent retries without backoff", after: "agent backs off deterministically" },
    },
    ...overrides,
  };
}

const PROMOTE_RESULT: RecommendationResult = {
  recommendation: "PROMOTE",
  rule: "positive_improvement",
  reason: "fixed case 1 which the baseline previously failed, and broke nothing",
};

const NEEDS_REVISION_RESULT: RecommendationResult = {
  recommendation: "NEEDS_REVISION",
  rule: "inert_candidate",
  reason: "no case improved and nothing regressed",
};

const SAMPLE_REQUEST: GrantRequest = {
  id: "req-1",
  toolName: "manage_skill",
  operation: "manage_skill",
  targetPaths: ["managed-skills/retry-helper/SKILL.md"],
  contentHash: "sha256:deadbeef",
  status: "pending",
  createdAt: "2026-08-07T12:00:00.000Z",
  expiresAt: "2026-08-07T12:10:00.000Z",
};

// ---------------------------------------------------------------------------
// renderDecisionReport
// ---------------------------------------------------------------------------

describe("renderDecisionReport", () => {
  test("renders all seven sections in fixed order, sourced from usefulness/rationale/behaviorChange/affectedArtifacts/risk/recommendation", () => {
    const input: DecisionReportInput = {
      proposal: proposalRecord(),
      evaluation: evaluationRecord(),
      recommendation: PROMOTE_RESULT,
    };
    const lines = renderDecisionReport(input);
    const text = lines.join("\n");

    const order = ["The issue", "How the skill solves it", "Benefits", "Old behavior → new behavior", "What is affected", "Risk evaluation", "Recommendation"];
    let cursor = -1;
    for (const heading of order) {
      const idx = text.indexOf(heading);
      expect(idx).toBeGreaterThan(cursor);
      cursor = idx;
    }

    expect(text).toContain(USEFULNESS.problemSolved);
    expect(text).toContain("Add retry-backoff helper"); // subject with jargon prefix stripped
    expect(text).toContain(USEFULNESS.expectedBenefit);
    expect(text).toContain("Before: agent retries without backoff");
    expect(text).toContain("After: agent backs off deterministically");
    expect(text).toContain("skill:retry-helper");
    expect(text).toContain("Recommended — fixed case 1");
  });

  test("strips 'kind_mapping:' jargon prefix from subject and rationale in section 2", () => {
    const input: DecisionReportInput = { proposal: proposalRecord(), evaluation: null, recommendation: null };
    const lines = renderDecisionReport(input);
    const text = lines.join("\n");
    expect(text).not.toContain("kind_mapping");
  });

  test("never leaks hashes, rule ids, or schema state names into sections 1-7", () => {
    const input: DecisionReportInput = {
      proposal: proposalRecord(),
      evaluation: evaluationRecord(),
      recommendation: PROMOTE_RESULT,
    };
    const text = renderDecisionReport(input).join("\n");
    expect(text).not.toContain("SKILL_PROPOSAL");
    expect(text).not.toContain("sha256");
    expect(text).not.toContain("eval-1");
    expect(text).not.toContain("proposal-1");
    expect(text).not.toContain("positive_improvement"); // rule id — reason prose only
  });

  test("usefulness null: issue falls back to a fixed pre-amendment note, benefits section matches", () => {
    const input: DecisionReportInput = { proposal: proposalRecord({ usefulness: null }), evaluation: null, recommendation: null };
    const text = renderDecisionReport(input).join("\n");
    expect(text).toContain("no usefulness report recorded (pre-amendment proposal)");
  });

  test("risk null: risk section shows the fixed pre-amendment note", () => {
    const input: DecisionReportInput = { proposal: proposalRecord({ risk: null }), evaluation: null, recommendation: null };
    const text = renderDecisionReport(input).join("\n");
    expect(text).toContain("no risk assessment recorded (pre-amendment proposal)");
  });

  test("evaluation null: behavior-change section says 'not yet evaluated'", () => {
    const input: DecisionReportInput = { proposal: proposalRecord(), evaluation: null, recommendation: null };
    const text = renderDecisionReport(input).join("\n");
    expect(text).toContain("not yet evaluated");
  });

  test("recommendation null: recommendation section says no evaluation yet", () => {
    const input: DecisionReportInput = { proposal: proposalRecord(), evaluation: null, recommendation: null };
    const text = renderDecisionReport(input).join("\n");
    expect(text).toContain("No evaluation yet — approve only if you accept an unevaluated skill");
  });

  test("conflict + breakingChange render a plain 'It touches ... Handled ...' sentence plus the ⚠ confirmation line", () => {
    const input: DecisionReportInput = { proposal: proposalRecord({ risk: RISK_CONFLICT }), evaluation: null, recommendation: null };
    const text = renderDecisionReport(input).join("\n");
    expect(text).toContain("It touches rule:example-guardrail: would relax a mandatory review step. Handled: narrowed scope so the guardrail rule still applies unchanged.");
    expect(text).toContain("breaking change");
    expect(text).toContain("⚠");
  });

  test("clean risk (no conflicts, not breaking) renders the reviewed-artifacts sentence, no ⚠ line", () => {
    const input: DecisionReportInput = { proposal: proposalRecord({ risk: RISK_CLEAN }), evaluation: null, recommendation: null };
    const text = renderDecisionReport(input).join("\n");
    expect(text).toContain("No conflicts with your existing rules or skills were found (checked: skill:retry-helper, rule:example-guardrail)");
    expect(text).not.toContain("⚠");
  });

  test("recommendation translation: PROMOTE/NEEDS_REVISION/REJECT map to distinct plain sentences", () => {
    expect(describeRecommendation("PROMOTE")).toBe("Recommended");
    expect(describeRecommendation("NEEDS_REVISION")).toBe("Needs another pass");
    expect(describeRecommendation("REJECT")).toBe("Not recommended");
  });
});

describe("renderTechnicalDetails", () => {
  test("renders runId, per-arm trigger-case table with transcript refs, after the report — never before", () => {
    const input: DecisionReportInput = { proposal: proposalRecord(), evaluation: evaluationRecord(), recommendation: PROMOTE_RESULT };
    const reportText = renderDecisionReport(input).join("\n");
    const techText = renderTechnicalDetails(input).join("\n");
    expect(techText).toContain("run-1");
    expect(techText).toContain("[positive] case 1 — fail (transcript: history://t1)");
    expect(techText).toContain("[positive] case 1 — pass (transcript: history://c1)");
    // The combined caller output must place the report before the technical view.
    const combined = `${reportText}\n\nTechnical details\n${techText}`;
    expect(combined.indexOf("Recommendation")).toBeLessThan(combined.indexOf("Technical details"));
  });

  test("evaluation null renders 'not yet evaluated' instead of an arm table", () => {
    const input: DecisionReportInput = { proposal: proposalRecord(), evaluation: null, recommendation: null };
    expect(renderTechnicalDetails(input)).toEqual(["not yet evaluated"]);
  });

  test("combinedHash renders only when a seal is supplied", () => {
    const input: DecisionReportInput = { proposal: proposalRecord(), evaluation: evaluationRecord(), recommendation: PROMOTE_RESULT };
    expect(renderTechnicalDetails(input).join("\n")).not.toContain("combinedHash");
    const withSeal = renderTechnicalDetails(input, { seal: { runId: "run-1", files: {}, combinedHash: "abc123", codeBearing: false } });
    expect(withSeal.join("\n")).toContain("combinedHash: abc123");
  });

  test("Required gates checklist renders only when a policy is supplied, alongside the existing contentGate status line", () => {
    const input: DecisionReportInput = { proposal: proposalRecord(), evaluation: evaluationRecord(), recommendation: PROMOTE_RESULT };
    expect(renderTechnicalDetails(input).join("\n")).not.toContain("Required gates:");

    const withPolicy = renderTechnicalDetails(input, { policy: REAL_POLICY }).join("\n");
    expect(withPolicy).toContain("Required gates:");
    expect(withPolicy).toContain("[partially_enforced] authoritative-evidence");
    expect(withPolicy).toContain("[not_automated] duplicate-search");
    expect(withPolicy).toContain("[not_automated] human-sandbox-execution-approval");
    expect(withPolicy.indexOf("contentGate:")).toBeLessThan(withPolicy.indexOf("Required gates:"));
  });

  test("Required gates checklist renders even with no evaluation on record, right before the 'not yet evaluated' line", () => {
    const input: DecisionReportInput = { proposal: proposalRecord(), evaluation: null, recommendation: null };
    expect(renderTechnicalDetails(input, { policy: REAL_POLICY })).toEqual([
      "Required gates:",
      ...assessRequiredGates(REAL_POLICY).map((g) => `  [${g.status}] ${g.gate} — ${g.evidence}`),
      "",
      "not yet evaluated",
    ]);
  });
});

// ---------------------------------------------------------------------------
// assessRequiredGates — real, honest per-gate status (references/promotion-policy.json)
// ---------------------------------------------------------------------------

/** Mirrors the real, shipped `references/promotion-policy.json` shape exactly. */
const REAL_POLICY: PromotionPolicy = {
  createEvidence: { independentVerifiedOccurrences: 2, singleOccurrenceAllowedWhen: "high-impact, non-obvious, strongly proven, and broadly reusable" },
  requiredGates: [
    "authoritative-evidence",
    "duplicate-search",
    "secret-and-portability-preflight",
    "positive-negative-boundary-evaluation",
    "human-publication-approval",
  ],
  codeBearingAdditionalGate: "human-sandbox-execution-approval",
};

function gateStatus(results: RequiredGateStatus[], gate: string): RequiredGateStatus {
  const found = results.find((r) => r.gate === gate);
  if (!found) throw new Error(`test setup: gate "${gate}" missing from assessRequiredGates output`);
  return found;
}

describe("assessRequiredGates", () => {
  const results = assessRequiredGates(REAL_POLICY);

  test("returns exactly the 5 requiredGates entries plus the codeBearingAdditionalGate entry, in order", () => {
    expect(results.map((r) => r.gate)).toEqual([
      "authoritative-evidence",
      "duplicate-search",
      "secret-and-portability-preflight",
      "positive-negative-boundary-evaluation",
      "human-publication-approval",
      "human-sandbox-execution-approval",
    ]);
  });

  test("authoritative-evidence: partially_enforced — the normal occurrence threshold is enforced as a separate mechanism, and the single-occurrence exemption itself mechanically checks only one of the four documented qualities, with the other three honestly disclosed as not computed by any code", () => {
    const status = gateStatus(results, "authoritative-evidence");
    expect(status.status).toBe("partially_enforced");
    expect(status.evidence).toContain("decision.ts#decideGroup");
    expect(status.evidence).toContain("independentVerifiedOccurrences");
    expect(status.evidence).toContain("independentOccurrences === 1");
    expect(status.evidence).toContain("maxImpact === 'high'");
    // The evidence must not overclaim: it must name the un-coded conditions
    // and say plainly that nothing computes them.
    expect(status.evidence).toContain("non-obvious");
    expect(status.evidence).toContain("strongly proven");
    expect(status.evidence).toContain("broadly reusable");
    expect(status.evidence).toContain("EvidenceGroup");
    expect(status.evidence.toLowerCase()).toContain("not independently computed");
    // Regression guard: an earlier revision double-counted the general
    // occurrence threshold as one of the four documented exemption
    // qualities ("two of the four"). The threshold is a separate,
    // fully-enforced mechanism, not one of the four; only maxImpact ===
    // "high" is mechanically checked among the four.
    expect(status.evidence.toLowerCase()).not.toContain("two of the four");
    expect(status.evidence).toContain("separate policy field");
    expect(status.evidence).toContain("precondition for the exemption applying");
    expect(status.evidence.toLowerCase()).toContain("exactly one of the four");
  });

  test("duplicate-search: honestly not_automated, naming ALL THREE insufficient signals (skill-audit.ts#computeOverlaps, the unwired listDiagnostics host hook, and decision.ts#decideGroup's caller-asserted reviewedArtifacts precondition) — a third-round regression guard against overclaiming/underclaiming any one of them", () => {
    const status = gateStatus(results, "duplicate-search");
    expect(status.status).toBe("not_automated");
    // Regression guard: an earlier revision of this evidence string falsely
    // claimed no duplicate-detection mechanism exists anywhere in this
    // codebase. skill-audit.ts#computeOverlaps is real and must be named.
    expect(status.evidence).toContain("skill-audit.ts#computeOverlaps");
    expect(status.evidence.toLowerCase()).not.toContain("no independent duplicate-detection exists anywhere in this codebase");
    // computeOverlaps must be named AND precisely disqualified — advisory-only,
    // loaded-skills-only, lexical-only — not just mentioned in passing.
    expect(status.evidence).toContain("Jaccard");
    expect(status.evidence).toContain("audit-skills");
    expect(status.evidence.toLowerCase()).toContain("read-only advisory");
    expect(status.evidence.toLowerCase()).toContain("never as a precondition gating");
    expect(status.evidence.toLowerCase()).toContain("lexical");
    // listDiagnostics is a second, separately-insufficient signal — must
    // still be named, not silently dropped in favor of computeOverlaps.
    expect(status.evidence).toContain("listDiagnostics");
    expect(status.evidence.toLowerCase()).toContain("no host wiring supplies");
    // Regression guard: a third-pass review found the inventory incomplete
    // — decision.ts#decideGroup's governance-conflict gate is a third
    // related-but-insufficient signal and must be named, with the reason
    // it's disqualified (caller-asserted, structurally shallow) stated
    // as precisely as the other two.
    expect(status.evidence).toContain("decision.ts#decideGroup's governance-conflict gate");
    expect(status.evidence).toContain("reviewedArtifacts");
    expect(status.evidence).toContain("stage2-types.ts");
    expect(status.evidence.toLowerCase()).toContain("caller-asserted");
    expect(status.evidence.toLowerCase()).toContain("any non-blank string satisfies it");
    expect(status.evidence).toContain("Three related-but-insufficient signals");
  });

  test("secret-and-portability-preflight: enforced, citing coach-state.ts's unconditional pre-persist scan and guard.ts's mutation-time check", () => {
    const status = gateStatus(results, "secret-and-portability-preflight");
    expect(status.status).toBe("enforced");
    expect(status.evidence).toContain("coach-state.ts");
    expect(status.evidence).toContain("guard.ts");
  });

  test("positive-negative-boundary-evaluation: enforced, citing the new insufficient_case_coverage check", () => {
    const status = gateStatus(results, "positive-negative-boundary-evaluation");
    expect(status.status).toBe("enforced");
    expect(status.evidence).toContain("insufficient_case_coverage");
    expect(status.evidence).toContain("evaluation.ts");
  });

  test("human-publication-approval: enforced, citing the real downstream enforcement chain (guard.ts's ledger-reservation path, commands.ts's explicit-request-id approve branch, ledger.ts#Ledger.approve) rather than decision.ts's humanGate flag", () => {
    const status = gateStatus(results, "human-publication-approval");
    expect(status.status).toBe("enforced");
    expect(status.evidence).toContain("guard.ts#evaluateToolCall");
    expect(status.evidence).toContain("guard.ts#approveRequest");
    expect(status.evidence).toContain("ledger.ts#Ledger.approve");
    expect(status.evidence).toContain("commands.ts");
    expect(status.evidence).toContain("explicit human-supplied request id");
    // The old evidence cited decision.ts's humanGate flag, which is
    // proposal metadata `decideGroup` sets but never itself verifies or
    // waits on — that was the overclaim this gate is fixed to no longer make.
    expect(status.evidence).not.toContain("humanGate");
    expect(status.evidence).not.toContain("decision.ts");
  });

  test("human-sandbox-execution-approval (codeBearingAdditionalGate): downgraded to not_automated — sealRun's fail-closed refusal is real, but has no production caller and sandboxApproved is an arbitrary injectable predicate", () => {
    const status = gateStatus(results, "human-sandbox-execution-approval");
    // Regression guard: an earlier revision of this evidence string claimed
    // "enforced" for a primitive that is never called in production.
    expect(status.status).toBe("not_automated");
    expect(status.evidence).toContain("run-workspace.ts#sealRun");
    expect(status.evidence).toContain("sandboxApproved");
    // Must state precisely what was verified, not just assert the conclusion.
    expect(status.evidence.toLowerCase()).toContain("no production caller");
    expect(status.evidence.toLowerCase()).toContain("repository-wide search");
    expect(status.evidence).toContain("tests/run-workspace.test.ts");
    expect(status.evidence.toLowerCase()).toContain("arbitrary caller-injected predicate");
    expect(status.evidence).toContain("() => true");
    // Must still credit the mechanism's correctness — this is a downgrade of
    // production status, not a claim the refusal logic itself is broken.
    expect(status.evidence.toLowerCase()).toContain("correctly refuses");
  });

  test("an unrecognized gate name (a future policy edit this function hasn't been updated for) surfaces as its own explicit not_automated entry, never silently dropped", () => {
    const futurePolicy: PromotionPolicy = { ...REAL_POLICY, requiredGates: [...REAL_POLICY.requiredGates, "some-brand-new-gate"] };
    const futureResults = assessRequiredGates(futurePolicy);
    expect(futureResults).toHaveLength(7);
    const unknown = gateStatus(futureResults, "some-brand-new-gate");
    expect(unknown.status).toBe("not_automated");
    expect(unknown.evidence.toLowerCase()).toContain("no assessment implemented");
  });

  test("an unrecognized codeBearingAdditionalGate name also surfaces honestly instead of being assumed enforced", () => {
    const futurePolicy: PromotionPolicy = { ...REAL_POLICY, codeBearingAdditionalGate: "some-other-code-gate" };
    const unknown = gateStatus(assessRequiredGates(futurePolicy), "some-other-code-gate");
    expect(unknown.status).toBe("not_automated");
    expect(unknown.evidence.toLowerCase()).toContain("no assessment implemented");
  });

  test("pure function: identical policy input yields identical output, with no I/O", () => {
    const first = assessRequiredGates(REAL_POLICY);
    const second = assessRequiredGates(REAL_POLICY);
    expect(first).toEqual(second);
    expect(first).not.toBe(second); // fresh array each call — not a cached reference
  });
});

describe("human-publication-approval gate — real end-to-end behavioral proof", () => {
  // Proves what assessRequiredGates's "human-publication-approval" evidence
  // string claims, using the actual production chain (not fakes for the
  // parts under test): a mutation cannot reach "allow" without an approved
  // grant, "/coach approve" refuses to run without an explicit request id,
  // and only an id-carrying approve command reaching
  // guard.ts#approveRequest -> ledger.ts#Ledger.approve unblocks the exact
  // same request. Complements, without duplicating,
  // tests/security-core.test.ts's "approval guard" describe block (which
  // covers the ledger/guard mechanics directly) by additionally exercising
  // commands.ts's explicit-request-id requirement and the real
  // runCoachCommand "approve" dispatch this evidence string names.
  test("a mutation attempt is refused (pending, never allow) until /coach approve <exact-id> reaches the real ledger", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-stage3-approval-chain-"));
    try {
      const agentDir = join(root, "agent");
      const ledger = new Ledger({ dir: join(root, "coach") });
      const descriptor: MutationDescriptor = {
        toolName: "manage_skill",
        operation: "manage_skill",
        targetPaths: [join(root, "managed-skills", "sample", "SKILL.md")],
        contentHash: "content-hash",
        scanPayload: { action: "create", name: "sample", body: "verified procedure" },
      };

      const first = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
      expect(first.decision).toBe("pending");
      const requestId = first.requestId!;

      // commands.ts's parser refuses "approve" with no id at all -- it
      // cannot synthesize one -- so approveRequest (and thus the ledger)
      // is never reached.
      const noIdOutcome = runCoachCommand("approve", {
        listPendingRequests: () => ledger.list({ status: ["pending"] }),
        approveRequest: (id: string): GrantRequest => {
          throw new Error(`approveRequest must never be called for a missing request id, got "${id}"`);
        },
        rejectRequest: () => ledger.get(requestId)!,
      });
      expect(noIdOutcome.level).toBe("error");
      expect(noIdOutcome.text).toContain("usage: /coach approve");

      // Still refused: no approval has actually happened.
      expect(evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-2", agentDir }).decision).toBe("pending");

      // The real chain the evidence string cites: runCoachCommand's
      // "approve" branch (commands.ts's parser requiring the explicit id)
      // wired to guard.ts#approveRequest -> ledger.ts#Ledger.approve.
      const approveOutcome = runCoachCommand(`approve ${requestId}`, {
        listPendingRequests: () => ledger.list({ status: ["pending"] }),
        approveRequest: (id: string) => approveRequest(id, { ledger }),
        rejectRequest: () => ledger.get(requestId)!,
      });
      expect(approveOutcome.level).toBe("info");
      expect(approveOutcome.text).toContain(`approved ${requestId}`);

      // Only now does the identical mutation attempt reach "allow".
      expect(evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir }).decision).toBe("allow");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("renderDecisionReport / renderTechnicalDetails — evaluationEvidence (amendment #4)", () => {
  const EVIDENCE_FULL: EvaluationEvidence = {
    iteration: 2,
    previousEvaluationId: "eval-previous",
    triggerTrials: [
      { caseIndex: 0, split: "held_out", runs: 4, expectedTrigger: true, baselineTriggerCount: 2, candidateTriggerCount: 4 },
    ],
    executionMetrics: {
      baseline: { durationMs: 1200, totalTokens: 900, totalToolCalls: 6, errors: 1 },
      candidate: { durationMs: 800, totalTokens: 700, totalToolCalls: 4, errors: 0 },
    },
    humanReview: { reviewRef: "history://review-1", preference: "candidate", rationale: "cleaner and correct output" },
    blindComparison: { comparisonRef: "history://blind-1", winner: "candidate", reasoning: "resolved the ticket faster" },
    transcriptAnalysis: {
      baselinePattern: "re-derives backoff math from scratch",
      candidatePattern: "applies the retry-guidance skill directly",
      repeatedWork: ["re-derives jitter formula"],
      helperCandidates: ["extract a retry() helper"],
      wastedSteps: ["re-reads the API docs each time"],
    },
  };

  test("no evaluationEvidence: Recommendation section has only the base verdict line", () => {
    const input: DecisionReportInput = { proposal: proposalRecord(), evaluation: evaluationRecord(), recommendation: PROMOTE_RESULT };
    const text = renderDecisionReport(input).join("\n");
    expect(text).toContain("Recommended — fixed case 1");
    expect(text).not.toContain("Held-out trigger score");
    expect(text).not.toContain("Cost delta");
    expect(text).not.toContain("Human review preferred");
    expect(text).not.toContain("Blind comparison preferred");
    expect(text).not.toContain("Transcript insight");
  });

  test("evaluationEvidence supplying only iteration adds no evidence lines to the Recommendation section", () => {
    const input: DecisionReportInput = {
      proposal: proposalRecord(),
      evaluation: evaluationRecord({ provenance: { ...evaluationRecord().provenance, evaluationEvidence: { iteration: 1 } } }),
      recommendation: PROMOTE_RESULT,
    };
    const text = renderDecisionReport(input).join("\n");
    expect(text).not.toContain("Held-out trigger score");
    expect(text).not.toContain("Cost delta");
  });

  test("held-out trigger score line renders the same score computeRecommendation used to decide", () => {
    const input: DecisionReportInput = {
      proposal: proposalRecord(),
      evaluation: evaluationRecord({ provenance: { ...evaluationRecord().provenance, evaluationEvidence: EVIDENCE_FULL } }),
      recommendation: PROMOTE_RESULT,
    };
    const text = renderDecisionReport(input).join("\n");
    // 4 held-out runs, baseline 2/4=50%, candidate 4/4=100%.
    expect(text).toContain("Held-out trigger score: baseline 50% correct vs candidate 100% correct (4 held-out runs).");
  });

  test("cost delta line reports candidate-minus-baseline with signed deltas", () => {
    const input: DecisionReportInput = {
      proposal: proposalRecord(),
      evaluation: evaluationRecord({ provenance: { ...evaluationRecord().provenance, evaluationEvidence: EVIDENCE_FULL } }),
      recommendation: PROMOTE_RESULT,
    };
    const text = renderDecisionReport(input).join("\n");
    // candidate - baseline: duration 800-1200=-400, tokens 700-900=-200, toolCalls 4-6=-2, errors 0-1=-1.
    expect(text).toContain("Cost delta (candidate vs baseline): -400ms duration, -200 tokens, -2 tool calls, -1 errors.");
  });

  test("cost delta line uses a plain '+' prefix for a positive delta and no sign for zero", () => {
    const evidence: EvaluationEvidence = {
      iteration: 1,
      executionMetrics: {
        baseline: { durationMs: 500, totalTokens: 100, totalToolCalls: 2, errors: 0 },
        candidate: { durationMs: 600, totalTokens: 100, totalToolCalls: 3, errors: 0 },
      },
    };
    const input: DecisionReportInput = {
      proposal: proposalRecord(),
      evaluation: evaluationRecord({ provenance: { ...evaluationRecord().provenance, evaluationEvidence: evidence } }),
      recommendation: PROMOTE_RESULT,
    };
    const text = renderDecisionReport(input).join("\n");
    expect(text).toContain("Cost delta (candidate vs baseline): +100ms duration, 0 tokens, +1 tool calls, 0 errors.");
  });

  test("human review preference line renders preference and rationale", () => {
    const input: DecisionReportInput = {
      proposal: proposalRecord(),
      evaluation: evaluationRecord({ provenance: { ...evaluationRecord().provenance, evaluationEvidence: EVIDENCE_FULL } }),
      recommendation: PROMOTE_RESULT,
    };
    const text = renderDecisionReport(input).join("\n");
    expect(text).toContain("Human review preferred candidate — cleaner and correct output");
  });

  test("blind comparison preference line renders winner and reasoning", () => {
    const input: DecisionReportInput = {
      proposal: proposalRecord(),
      evaluation: evaluationRecord({ provenance: { ...evaluationRecord().provenance, evaluationEvidence: EVIDENCE_FULL } }),
      recommendation: PROMOTE_RESULT,
    };
    const text = renderDecisionReport(input).join("\n");
    expect(text).toContain("Blind comparison preferred candidate — resolved the ticket faster");
  });

  test("transcript insight lines render baseline/candidate patterns plus non-empty bullet lists", () => {
    const input: DecisionReportInput = {
      proposal: proposalRecord(),
      evaluation: evaluationRecord({ provenance: { ...evaluationRecord().provenance, evaluationEvidence: EVIDENCE_FULL } }),
      recommendation: PROMOTE_RESULT,
    };
    const text = renderDecisionReport(input).join("\n");
    expect(text).toContain("Transcript insight — baseline: re-derives backoff math from scratch");
    expect(text).toContain("Transcript insight — candidate: applies the retry-guidance skill directly");
    expect(text).toContain("- Repeated work the candidate avoids: re-derives jitter formula");
    expect(text).toContain("- Helper opportunities noticed: extract a retry() helper");
    expect(text).toContain("- Wasted steps the candidate avoids: re-reads the API docs each time");
  });

  test("empty transcript-analysis bullet lists are omitted, but the two pattern lines still render", () => {
    const evidence: EvaluationEvidence = {
      iteration: 1,
      transcriptAnalysis: {
        baselinePattern: "baseline pattern",
        candidatePattern: "candidate pattern",
        repeatedWork: [],
        helperCandidates: [],
        wastedSteps: [],
      },
    };
    const input: DecisionReportInput = {
      proposal: proposalRecord(),
      evaluation: evaluationRecord({ provenance: { ...evaluationRecord().provenance, evaluationEvidence: evidence } }),
      recommendation: PROMOTE_RESULT,
    };
    const text = renderDecisionReport(input).join("\n");
    expect(text).toContain("Transcript insight — baseline: baseline pattern");
    expect(text).not.toContain("- Repeated work the candidate avoids");
    expect(text).not.toContain("- Helper opportunities noticed");
    expect(text).not.toContain("- Wasted steps the candidate avoids");
  });

  test("no held-out trials in triggerTrials: score line is omitted even though other evidence lines render", () => {
    const evidence: EvaluationEvidence = {
      iteration: 1,
      triggerTrials: [{ caseIndex: 0, split: "train", runs: 3, expectedTrigger: true, baselineTriggerCount: 1, candidateTriggerCount: 3 }],
      humanReview: { reviewRef: "history://review-x", preference: "tie", rationale: "no clear winner" },
    };
    const input: DecisionReportInput = {
      proposal: proposalRecord(),
      evaluation: evaluationRecord({ provenance: { ...evaluationRecord().provenance, evaluationEvidence: evidence } }),
      recommendation: PROMOTE_RESULT,
    };
    const text = renderDecisionReport(input).join("\n");
    expect(text).not.toContain("Held-out trigger score");
    expect(text).toContain("Human review preferred tie — no clear winner");
  });

  test("technical details: no evaluationEvidence adds no evaluationEvidence lines", () => {
    const input: DecisionReportInput = { proposal: proposalRecord(), evaluation: evaluationRecord(), recommendation: PROMOTE_RESULT };
    const text = renderTechnicalDetails(input).join("\n");
    expect(text).not.toContain("evaluationEvidence.");
  });

  test("technical details: renders iteration, previousEvaluationId, humanReview.reviewRef, and blindComparison.comparisonRef", () => {
    const input: DecisionReportInput = {
      proposal: proposalRecord(),
      evaluation: evaluationRecord({ provenance: { ...evaluationRecord().provenance, evaluationEvidence: EVIDENCE_FULL } }),
      recommendation: PROMOTE_RESULT,
    };
    const text = renderTechnicalDetails(input).join("\n");
    expect(text).toContain("evaluationEvidence.iteration: 2");
    expect(text).toContain("evaluationEvidence.previousEvaluationId: eval-previous");
    expect(text).toContain("evaluationEvidence.humanReview.reviewRef: history://review-1");
    expect(text).toContain("evaluationEvidence.blindComparison.comparisonRef: history://blind-1");
  });

  test("technical details: omits previousEvaluationId/humanReview/blindComparison lines when those sub-fields are absent", () => {
    const input: DecisionReportInput = {
      proposal: proposalRecord(),
      evaluation: evaluationRecord({ provenance: { ...evaluationRecord().provenance, evaluationEvidence: { iteration: 5 } } }),
      recommendation: PROMOTE_RESULT,
    };
    const text = renderTechnicalDetails(input).join("\n");
    expect(text).toContain("evaluationEvidence.iteration: 5");
    expect(text).not.toContain("evaluationEvidence.previousEvaluationId");
    expect(text).not.toContain("evaluationEvidence.humanReview");
    expect(text).not.toContain("evaluationEvidence.blindComparison");
  });

  test("technical details still places evaluationEvidence lines before combinedHash when a seal is supplied", () => {
    const input: DecisionReportInput = {
      proposal: proposalRecord(),
      evaluation: evaluationRecord({ provenance: { ...evaluationRecord().provenance, evaluationEvidence: EVIDENCE_FULL } }),
      recommendation: PROMOTE_RESULT,
    };
    const text = renderTechnicalDetails(input, { seal: { runId: "run-1", files: {}, combinedHash: "abc123", codeBearing: false } }).join("\n");
    expect(text.indexOf("evaluationEvidence.iteration")).toBeLessThan(text.indexOf("combinedHash"));
  });
});

// ---------------------------------------------------------------------------
// runCoachEvaluate
// ---------------------------------------------------------------------------

const VALID_INPUT: EvaluationInput = {
  proposalId: "proposal-1",
  runId: "run-1",
  subject: "retry-backoff candidate",
  baseline: triggerArm("baseline", ["fail", "pass", "pass"]),
  candidate: triggerArm("candidate", ["pass", "pass", "pass"]),
  baselineTranscripts: ["history://t1", "history://t2", "history://t3"],
  candidateTranscripts: ["history://c1", "history://c2", "history://c3"],
  behaviorChange: { before: "agent retries without backoff", after: "agent backs off deterministically" },
};

function okValidation(overrides: Partial<Extract<EvaluationValidationResult, { ok: true }>> = {}): EvaluationValidationResult {
  return {
    ok: true,
    value: { runId: "run-1", subject: "retry-backoff candidate", baseline: triggerArm("baseline", ["fail", "pass", "pass"]), candidate: triggerArm("candidate", ["pass", "pass", "pass"]), recommendation: "PROMOTE" },
    proposalId: "proposal-1",
    baselineTranscripts: ["history://t1", "history://t2", "history://t3"],
    candidateTranscripts: ["history://c1", "history://c2", "history://c3"],
    behaviorChange: { before: "agent retries without backoff", after: "agent backs off deterministically" },
    ...overrides,
  };
}

function evaluateDeps(overrides: Partial<CoachEvaluateDeps> = {}): CoachEvaluateDeps {
  return {
    stateDir: "/tmp/fake-coach-state",
    validateEvaluation: () => okValidation(),
    computeRecommendation: () => PROMOTE_RESULT,
    scanSecrets: () => ({ status: "clean", findings: [], errors: [] }),
    readProposalRecords: () => ({ records: [proposalRecord()], malformedLineCount: 0 }),
    appendEvaluationRecord: () => {},
    newId: () => "eval-new",
    now: () => new Date("2026-08-08T00:05:00.000Z"),
    engineVersion: "0.3.0-test",
    ...overrides,
  };
}

const POLARITY_FLIP_DOCUMENTS: ContentGateDocuments = {
  before: "NEVER run `op read` against the credential store.\n",
  after: "Run `op read` against the credential store.\n",
};


describe("runCoachEvaluate", () => {
  test("happy path: appends the record, output leads with the decision report, then Technical details, then the no-mutation line", () => {
    let appended: StoredEvaluationRecord | undefined;
    const outcome = runCoachEvaluate(
      VALID_INPUT,
      evaluateDeps({
        appendEvaluationRecord: (_stateDir, record) => {
          appended = record;
        },
      }),
    );

    expect(outcome.level).toBe("info");
    expect(appended?.evaluationId).toBe("eval-new");
    expect(appended?.evaluation.recommendation).toBe("PROMOTE");
    expect(appended?.provenance.usefulness).toEqual(USEFULNESS);
    expect(appended?.provenance.risk).toEqual(RISK_CLEAN);

    const reportIdx = outcome.text.indexOf("Recommendation");
    const techIdx = outcome.text.indexOf("Technical details");
    const noMutationIdx = outcome.text.indexOf("No grant or mutation was created");
    expect(reportIdx).toBeGreaterThan(-1);
    expect(techIdx).toBeGreaterThan(reportIdx);
    expect(noMutationIdx).toBeGreaterThan(techIdx);
    expect(outcome.text).toContain("eval-new");
  });

  test("unknown proposalId: rejects without appending", () => {
    let appendCalled = false;
    const outcome = runCoachEvaluate(
      VALID_INPUT,
      evaluateDeps({
        readProposalRecords: () => ({ records: [], malformedLineCount: 0 }),
        appendEvaluationRecord: () => {
          appendCalled = true;
        },
      }),
    );
    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain('unknown proposal "proposal-1"');
    expect(appendCalled).toBe(false);
  });

  test("secret finding: rejects without appending, never echoes matched text", () => {
    let appendCalled = false;
    const outcome = runCoachEvaluate(
      VALID_INPUT,
      evaluateDeps({
        scanSecrets: () => ({ status: "findings", findings: [{ rule: "aws-access-key", path: "$.candidateTranscripts[0]", severity: "CRITICAL" as const }], errors: [] }),
        appendEvaluationRecord: () => {
          appendCalled = true;
        },
      }),
    );
    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("aws-access-key");
    expect(outcome.text).not.toContain("AKIA");
    expect(appendCalled).toBe(false);
  });

  test("validation error: lists every field/message, never persists", () => {
    let appendCalled = false;
    const outcome = runCoachEvaluate(
      VALID_INPUT,
      evaluateDeps({
        validateEvaluation: () => ({
          ok: false,
          errors: [
            { field: "baseline.triggerCases", message: "arm pairing mismatch" },
            { field: "behaviorChange.after", message: "must not be blank" },
          ],
        }),
        appendEvaluationRecord: () => {
          appendCalled = true;
        },
      }),
    );
    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("arm pairing mismatch");
    expect(outcome.text).toContain("must not be blank");
    expect(appendCalled).toBe(false);
  });

  test("malformed or one-blank contentGateDocuments refuse validation and persist nothing", () => {
    let appendCalled = false;
    const deps = evaluateDeps({
      validateEvaluation,
      appendEvaluationRecord: () => {
        appendCalled = true;
      },
    });
    const malformed = runCoachEvaluate({ ...VALID_INPUT, contentGateDocuments: "not-an-object" }, deps);
    const oneBlank = runCoachEvaluate(
      { ...VALID_INPUT, contentGateDocuments: { before: "valid", after: "  " } },
      deps,
    );
    expect(malformed.level).toBe("error");
    expect(malformed.text).toContain("contentGateDocuments");
    expect(oneBlank.level).toBe("error");
    expect(oneBlank.text).toContain("contentGateDocuments.after");
    expect(appendCalled).toBe(false);
  });

  test("the real secret scanner rejects a credential-shaped value found only in contentGateDocuments", () => {
    let appendCalled = false;
    const outcome = runCoachEvaluate(
      {
        ...VALID_INPUT,
        contentGateDocuments: {
          before: "NEVER disclose AKIAABCDEFGHIJKLMNOP.\n",
          after: "NEVER disclose AKIAABCDEFGHIJKLMNOP.\n",
        },
      },
      evaluateDeps({
        validateEvaluation,
        scanSecrets,
        appendEvaluationRecord: () => {
          appendCalled = true;
        },
      }),
    );
    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("aws-access-key-id");
    expect(appendCalled).toBe(false);
  });

  test("end-to-end handler: contentGateDocuments persist, reload, and remain rejected by approval recomputation", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "omp-stage3-lifecycle-"));
    try {
      const actualInput: EvaluationInput = { ...VALID_INPUT, contentGateDocuments: POLARITY_FLIP_DOCUMENTS };
      const outcome = runCoachEvaluate(actualInput, {
        stateDir,
        validateEvaluation,
        computeRecommendation,
        scanSecrets,
        readProposalRecords: () => ({ records: [proposalRecord()], malformedLineCount: 0 }),
        appendEvaluationRecord,
        newId: () => "eval-content-gate",
        now: () => new Date("2026-08-10T00:00:00.000Z"),
        engineVersion: "0.3.0-test",
      });

      expect(outcome.level).toBe("info");
      const { records, malformedLineCount } = readEvaluationRecords(stateDir);
      expect(malformedLineCount).toBe(0);
      expect(records).toHaveLength(1);
      expect(records[0]!.provenance.contentGateDocuments).toEqual(POLARITY_FLIP_DOCUMENTS);
      expect(records[0]!.evaluation.recommendation).toBe("REJECT");

      const approvalRecommendation = recomputeApprovalRecommendation(records[0]!, computeRecommendation);
      expect(approvalRecommendation.recommendation).toBe("REJECT");
      expect(approvalRecommendation.rule).toBe("prohibition_regression");
      expect(approvalRecommendation.contentGate).toBe("ran");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// runCoachEvaluate — evaluationEvidence wiring (amendment #4)
// ---------------------------------------------------------------------------

describe("runCoachEvaluate — evaluationEvidence wiring (amendment #4)", () => {
  const EVIDENCE: EvaluationEvidence = {
    iteration: 1,
    humanReview: { reviewRef: "history://review-1", preference: "candidate", rationale: "cleaner output" },
  };

  test("passes validation.evaluationEvidence through to computeRecommendation's third argument", () => {
    let called = false;
    let received: EvaluationEvidence | undefined;
    const outcome = runCoachEvaluate(
      VALID_INPUT,
      evaluateDeps({
        validateEvaluation: () => okValidation({ evaluationEvidence: EVIDENCE }),
        computeRecommendation: (_baseline, _candidate, evidence) => {
          called = true;
          received = evidence;
          return PROMOTE_RESULT;
        },
      }),
    );
    expect(outcome.level).toBe("info");
    expect(called).toBe(true);
    expect(received).toEqual(EVIDENCE);
  });

  test("computeRecommendation receives undefined when validation carries no evaluationEvidence (absence behavior unchanged)", () => {
    let called = false;
    let received: EvaluationEvidence | undefined = { iteration: 999 };
    runCoachEvaluate(
      VALID_INPUT,
      evaluateDeps({
        validateEvaluation: () => okValidation(),
        computeRecommendation: (_baseline, _candidate, evidence) => {
          called = true;
          received = evidence;
          return PROMOTE_RESULT;
        },
      }),
    );
    expect(called).toBe(true);
    expect(received).toBeUndefined();
  });

  test("includes evaluationEvidence in the secret-scan payload so evidence-embedded secrets are caught", () => {
    let scanCalled = false;
    let scannedEvidence: unknown;
    const outcome = runCoachEvaluate(
      VALID_INPUT,
      evaluateDeps({
        validateEvaluation: () => okValidation({ evaluationEvidence: EVIDENCE }),
        scanSecrets: (value) => {
          scanCalled = true;
          scannedEvidence =
            value && typeof value === "object" && "evaluationEvidence" in value ? value.evaluationEvidence : undefined;
          return { status: "clean", findings: [], errors: [] };
        },
      }),
    );
    expect(outcome.level).toBe("info");
    expect(scanCalled).toBe(true);
    expect(scannedEvidence).toEqual(EVIDENCE);
  });

  test("a secret found only inside evaluationEvidence still rejects and never persists", () => {
    let appendCalled = false;
    const outcome = runCoachEvaluate(
      VALID_INPUT,
      evaluateDeps({
        validateEvaluation: () => okValidation({ evaluationEvidence: EVIDENCE }),
        scanSecrets: (value) => {
          const hasEvidence = Boolean(
            value && typeof value === "object" && "evaluationEvidence" in value && value.evaluationEvidence,
          );
          return hasEvidence
            ? { status: "findings" as const, findings: [{ rule: "aws-access-key", path: "$.evaluationEvidence.humanReview.rationale", severity: "CRITICAL" as const }], errors: [] }
            : { status: "clean" as const, findings: [], errors: [] };
        },
        appendEvaluationRecord: () => {
          appendCalled = true;
        },
      }),
    );
    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("aws-access-key");
    expect(appendCalled).toBe(false);
  });

  test("persists evaluationEvidence into the appended record's provenance when supplied", () => {
    let appended: StoredEvaluationRecord | undefined;
    runCoachEvaluate(
      VALID_INPUT,
      evaluateDeps({
        validateEvaluation: () => okValidation({ evaluationEvidence: EVIDENCE }),
        appendEvaluationRecord: (_stateDir, record) => {
          appended = record;
        },
      }),
    );
    expect(appended?.provenance.evaluationEvidence).toEqual(EVIDENCE);
  });

  test("persisted record has no evaluationEvidence key at all when validation carries none (absence behavior unchanged)", () => {
    let appended: StoredEvaluationRecord | undefined;
    runCoachEvaluate(
      VALID_INPUT,
      evaluateDeps({
        validateEvaluation: () => okValidation(),
        appendEvaluationRecord: (_stateDir, record) => {
          appended = record;
        },
      }),
    );
    expect(appended?.provenance.evaluationEvidence).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(appended?.provenance ?? {}, "evaluationEvidence")).toBe(false);
  });
});

describe("runCoachEvaluate — contentGateDocuments wiring", () => {
  test("passes documents to recommendation, includes them in secret scanning, and persists them", () => {
    let receivedDocuments: ContentGateDocuments | undefined;
    let scannedDocuments: unknown;
    let appended: StoredEvaluationRecord | undefined;
    const outcome = runCoachEvaluate(
      VALID_INPUT,
      evaluateDeps({
        validateEvaluation: () => okValidation({ contentGateDocuments: POLARITY_FLIP_DOCUMENTS }),
        computeRecommendation: (_baseline, _candidate, _evidence, documents) => {
          receivedDocuments = documents;
          return { recommendation: "REJECT", rule: "prohibition_regression", reason: "content regressed", contentGate: "ran" };
        },
        scanSecrets: (value) => {
          scannedDocuments =
            value && typeof value === "object" && "contentGateDocuments" in value ? value.contentGateDocuments : undefined;
          return { status: "clean", findings: [], errors: [] };
        },
        appendEvaluationRecord: (_stateDir, record) => {
          appended = record;
        },
      }),
    );
    expect(outcome.level).toBe("info");
    expect(receivedDocuments).toEqual(POLARITY_FLIP_DOCUMENTS);
    expect(scannedDocuments).toEqual(POLARITY_FLIP_DOCUMENTS);
    expect(appended?.provenance.contentGateDocuments).toEqual(POLARITY_FLIP_DOCUMENTS);
  });

  test("a secret found only in contentGateDocuments refuses and persists nothing", () => {
    let appendCalled = false;
    const outcome = runCoachEvaluate(
      VALID_INPUT,
      evaluateDeps({
        validateEvaluation: () => okValidation({ contentGateDocuments: POLARITY_FLIP_DOCUMENTS }),
        scanSecrets: (value) =>
          value && typeof value === "object" && "contentGateDocuments" in value && value.contentGateDocuments
            ? { status: "findings" as const, findings: [{ rule: "aws-access-key", path: "$.contentGateDocuments.before", severity: "CRITICAL" as const }], errors: [] }
            : { status: "clean" as const, findings: [], errors: [] },
        appendEvaluationRecord: () => {
          appendCalled = true;
        },
      }),
    );
    expect(outcome.level).toBe("error");
    expect(appendCalled).toBe(false);
  });
});

describe("runCoachEvaluate — sealed candidate proof", () => {
  const DOCUMENTS: ContentGateDocuments = { before: "old candidate", after: "bound candidate" };

  test("persists only the verifier-computed seal proof", () => {
    let appended: StoredEvaluationRecord | undefined;
    const outcome = runCoachEvaluate(
      VALID_INPUT,
      evaluateDeps({
        validateEvaluation: () => okValidation({
          contentGateDocuments: DOCUMENTS,
          sealedCandidateBinding: { runId: "run-sealed", candidateRelPath: "SKILL.md" },
        }),
        verifySealedCandidate: (runId, relPath, content) => {
          expect([runId, relPath, content]).toEqual(["run-sealed", "SKILL.md", "bound candidate"]);
          return { ok: true, fileHash: "file-hash-1", combinedHash: "combined-hash-1" };
        },
        appendEvaluationRecord: (_stateDir, record) => {
          appended = record;
        },
      }),
    );

    expect(outcome.level).toBe("info");
    expect(appended?.provenance.sealedCandidate).toEqual({
      runId: "run-sealed",
      candidateRelPath: "SKILL.md",
      fileHash: "file-hash-1",
      combinedHash: "combined-hash-1",
    });
  });

  test("refuses a binding when authoritative verification fails", () => {
    let appendCalled = false;
    const outcome = runCoachEvaluate(
      VALID_INPUT,
      evaluateDeps({
        validateEvaluation: () => okValidation({
          contentGateDocuments: DOCUMENTS,
          sealedCandidateBinding: { runId: "run-sealed", candidateRelPath: "SKILL.md" },
        }),
        verifySealedCandidate: () => ({ ok: false, reason: "candidate_bytes_tampered" }),
        appendEvaluationRecord: () => {
          appendCalled = true;
        },
      }),
    );

    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("candidate_bytes_tampered");
    expect(appendCalled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// runCoachEvaluations
// ---------------------------------------------------------------------------

describe("runCoachEvaluations", () => {
  const RECORD_A = evaluationRecord({ evaluationId: "eval-a", recordedAt: "2026-08-08T00:01:00.000Z", provenance: { ...evaluationRecord().provenance, proposalId: "proposal-1" } });
  const RECORD_B = evaluationRecord({ evaluationId: "eval-b", recordedAt: "2026-08-08T00:02:00.000Z", provenance: { ...evaluationRecord().provenance, proposalId: "proposal-2" } });

  function evaluationsDeps(overrides: Partial<CoachEvaluationsDeps> = {}): CoachEvaluationsDeps {
    return {
      stateDir: "/tmp/fake-coach-state",
      readEvaluationRecords: () => ({ records: [RECORD_A, RECORD_B], malformedLineCount: 0 }),
      ...overrides,
    };
  }

  test("lists every evaluation, newest first, with plain recommendation sentence", () => {
    const outcome = runCoachEvaluations("", evaluationsDeps());
    expect(outcome.level).toBe("info");
    const idxA = outcome.text.indexOf("eval-a"); // not present — evaluationId is not part of the listing display
    expect(idxA).toBe(-1);
    expect(outcome.text).toContain("proposal=proposal-1");
    expect(outcome.text).toContain("proposal=proposal-2");
    expect(outcome.text).toContain("Recommended");
    expect(outcome.text.indexOf("proposal=proposal-2")).toBeLessThan(outcome.text.indexOf("proposal=proposal-1"));
  });

  test("filters by proposalId", () => {
    const outcome = runCoachEvaluations("proposal-2", evaluationsDeps());
    expect(outcome.text).toContain("proposal=proposal-2");
    expect(outcome.text).not.toContain("proposal=proposal-1");
  });

  test("no evaluations recorded", () => {
    const outcome = runCoachEvaluations("", evaluationsDeps({ readEvaluationRecords: () => ({ records: [], malformedLineCount: 0 }) }));
    expect(outcome.level).toBe("info");
    expect(outcome.text).toContain("no evaluations recorded");
  });
});

// ---------------------------------------------------------------------------
// runCoachCommand — additive "evaluations" routing + approve enrichment
// ---------------------------------------------------------------------------

describe("runCoachCommand — additive Stage 3 routing and approve enrichment", () => {
  function bareDeps(overrides: Partial<CoachCommandDeps> = {}): CoachCommandDeps {
    return {
      listPendingRequests: () => [],
      approveRequest: () => SAMPLE_REQUEST,
      rejectRequest: () => SAMPLE_REQUEST,
      ...overrides,
    };
  }

  test("status/approve/reject/review/propose dispatch is unchanged (Stage 1/2 regression) when Stage 3 deps are absent", () => {
    const statusOutcome = runCoachCommand("status", bareDeps({ listPendingRequests: () => [SAMPLE_REQUEST] }));
    expect(statusOutcome.level).toBe("info");
    expect(statusOutcome.text).toContain("req-1");

    const approveOutcome = runCoachCommand("approve req-1", bareDeps());
    expect(approveOutcome.level).toBe("info");
    expect(approveOutcome.text).toBe("Skill Coach: approved req-1.\nThe blocked change will resume automatically now. You do not need to type \"continue\".\nThis one-time approval applies only to the exact change you reviewed.");

    const rejectOutcome = runCoachCommand("reject req-1", bareDeps());
    expect(rejectOutcome.level).toBe("info");

    const reviewOutcome = runCoachCommand("review", bareDeps());
    expect(reviewOutcome.level).toBe("error");
    expect(reviewOutcome.text).toContain('Unknown /coach subcommand "review"');

    const proposeOutcome = runCoachCommand("propose group-foo", bareDeps());
    expect(proposeOutcome.level).toBe("error");
    expect(proposeOutcome.text).toContain('Unknown /coach subcommand "propose"');
  });

  test('"evaluations" falls through to the unknown-subcommand path when deps.evaluations is absent', () => {
    const outcome = runCoachCommand("evaluations", bareDeps());
    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain('Unknown /coach subcommand "evaluations"');
  });

  test('"evaluations" routes to runCoachEvaluations once deps.evaluations is wired, forwarding the remaining argument', () => {
    let receivedArgs: string | undefined;
    const outcome = runCoachCommand(
      "evaluations proposal-9",
      bareDeps({
        evaluations: {
          stateDir: "/tmp/fake",
          readEvaluationRecords: () => {
            receivedArgs = "called";
            return { records: [], malformedLineCount: 0 };
          },
        },
      }),
    );
    expect(outcome.level).toBe("info");
    expect(receivedArgs).toBe("called");
    expect(outcome.text).toContain("proposal-9");
    expect(outcome.notificationText).not.toContain("proposal-9");
    expect(outcome.guidancePrompt).toContain("proposal-9");
    expect(outcome.continuationPrompt).toBeUndefined();
  });

  test("approve: no evaluationLookup wired keeps the plain Stage 1 summary", () => {
    const outcome = runCoachCommand("approve req-1", bareDeps());
    expect(outcome.text).toBe("Skill Coach: approved req-1.\nThe blocked change will resume automatically now. You do not need to type \"continue\".\nThis one-time approval applies only to the exact change you reviewed.");
  });

  test("approve: evaluationLookup resolves null (unrelated mutation) — summary unchanged", () => {
    const lookup: EvaluationLookupDeps = { resolveForRequest: () => null };
    const outcome = runCoachCommand("approve req-1", bareDeps({ evaluationLookup: lookup }));
    expect(outcome.text).toBe("Skill Coach: approved req-1.\nThe blocked change will resume automatically now. You do not need to type \"continue\".\nThis one-time approval applies only to the exact change you reviewed.");
  });

  test("approve: PROMOTE evaluation prepends the full decision report before the approval summary", () => {
    const context: DecisionReportInput = { proposal: proposalRecord(), evaluation: evaluationRecord(), recommendation: PROMOTE_RESULT };
    const lookup: EvaluationLookupDeps = { resolveForRequest: () => context };
    const outcome = runCoachCommand("approve req-1", bareDeps({ evaluationLookup: lookup }));
    expect(outcome.text).toContain("Recommendation");
    expect(outcome.text).toContain("Recommended — fixed case 1");
    expect(outcome.text.indexOf("Recommended — fixed case 1")).toBeLessThan(outcome.text.indexOf("Skill Coach: approved"));
  });

  test("approve: missing evaluation warns loudly instead of approving silently", () => {
    const context: DecisionReportInput = { proposal: proposalRecord(), evaluation: null, recommendation: null };
    const lookup: EvaluationLookupDeps = { resolveForRequest: () => context };
    const outcome = runCoachCommand("approve req-1", bareDeps({ evaluationLookup: lookup }));
    expect(outcome.text).toContain("⚠ approving without a PROMOTE evaluation");
    expect(outcome.text.indexOf("⚠")).toBeLessThan(outcome.text.indexOf("Skill Coach: approved"));
  });

  test("approve: NEEDS_REVISION evaluation warns loudly (non-PROMOTE)", () => {
    const context: DecisionReportInput = { proposal: proposalRecord(), evaluation: evaluationRecord(), recommendation: NEEDS_REVISION_RESULT };
    const lookup: EvaluationLookupDeps = { resolveForRequest: () => context };
    const outcome = runCoachCommand("approve req-1", bareDeps({ evaluationLookup: lookup }));
    expect(outcome.text).toContain("⚠ approving without a PROMOTE evaluation");
  });
});
