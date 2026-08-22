import { describe, expect, test } from "bun:test";
import { decideGroup, type DecisionDeps } from "../src/decision";
import { validateProposal } from "../src/proposal";
import type { CoachObservation, ObservationKind, ProposalState, ScanError, SecretScanResult, Severity } from "../src/types";
import type { EvidenceGroup, GovernanceConflict, JudgmentInputs, PromotionPolicy, RiskAssessment, StoredObservation, UsefulnessReport } from "../src/stage2-types";

const POLICY: PromotionPolicy = {
  createEvidence: { independentVerifiedOccurrences: 2, singleOccurrenceAllowedWhen: "independentOccurrences === 1 && maxImpact === 'high'" },
};

function scanClean(): SecretScanResult {
  return { status: "clean", findings: [], errors: [] };
}

function scanFinding(rule: string, path: string, severity: Severity = "CRITICAL"): SecretScanResult {
  return { status: "findings", findings: [{ rule, path, severity }], errors: [] };
}

function scanDegraded(kind: ScanError["kind"], path?: string): SecretScanResult {
  return { status: "degraded", findings: [], errors: [{ kind, path }] };
}

function noSecrets(): DecisionDeps {
  return { scanSecrets: () => scanClean() };
}

function observation(overrides: Partial<CoachObservation> = {}): CoachObservation {
  return {
    kind: "repeated_pattern",
    subject: "Retry guidance is duplicated across sessions",
    evidenceRefs: ["run/abc123"],
    verification: "Reproduced twice in session transcripts",
    affectedArtifacts: ["skill://retry-guidance"],
    impact: "medium",
    ...overrides,
  };
}

function stored(overrides: Partial<CoachObservation> = {}, id = "obs-1"): StoredObservation {
  return { id, recordedAt: "2026-08-08T00:00:00.000Z", observation: observation(overrides) };
}

function twoMembersOfKind(kind: ObservationKind): StoredObservation[] {
  return [
    stored({ kind, evidenceRefs: ["run/abc123"] }, "obs-1"),
    stored({ kind, evidenceRefs: ["run/def456"] }, "obs-2"),
  ];
}

function group(overrides: Partial<EvidenceGroup> = {}): EvidenceGroup {
  return {
    groupId: "group-1",
    keys: ["skill://retry-guidance"],
    observationIds: ["obs-1", "obs-2"],
    kinds: ["repeated_pattern"],
    independentOccurrences: 2,
    maxImpact: "medium",
    allVerified: true,
    ...overrides,
  };
}

function usefulnessReport(overrides: Partial<UsefulnessReport> = {}): UsefulnessReport {
  return {
    problemSolved: "Agents re-derive the same retry procedure from scratch every session.",
    expectedBenefit: "Faster, consistent retries without re-deriving the procedure each time.",
    expectedUses: "Any session touching flaky network calls, roughly weekly.",
    workReduction: "Removes about 10 minutes of manual retry-logic re-derivation per occurrence.",
    codeRecommended: false,
    codeJustification: "Judgment-only guidance; no mechanical repeatable sequence to encode.",
    ...overrides,
  };
}

/** Minimal clean assessment: reviewed, no conflicts, not breaking — every actionable-path fixture's default. */
function cleanRisk(overrides: Partial<RiskAssessment> = {}): RiskAssessment {
  return {
    reviewedArtifacts: ["~/.omp/agent/RULES.md"],
    conflicts: [],
    breakingChange: false,
    mitigation: "",
    ...overrides,
  };
}

function conflict(overrides: Partial<GovernanceConflict> = {}): GovernanceConflict {
  return {
    artifact: "rule://RULES.md",
    description: "would supersede existing retry guidance",
    ...overrides,
  };
}

const BASE_INPUTS: JudgmentInputs = { usefulness: usefulnessReport(), risk: cleanRisk() };

describe("kind -> state mapping", () => {
  const rows: Array<{
    kind: ObservationKind;
    inputs: Partial<JudgmentInputs>;
    expectedState: ProposalState;
  }> = [
    { kind: "repeated_pattern", inputs: { shape: "procedure" }, expectedState: "SKILL_PROPOSAL" },
    { kind: "repeated_pattern", inputs: { shape: "fact" }, expectedState: "MEMORY_PROPOSAL" },
    { kind: "verified_solution", inputs: { shape: "procedure" }, expectedState: "SKILL_PROPOSAL" },
    { kind: "verified_solution", inputs: { shape: "fact" }, expectedState: "MEMORY_PROPOSAL" },
    { kind: "skill_failure", inputs: {}, expectedState: "SKILL_PROPOSAL" },
    { kind: "stale_guidance", inputs: {}, expectedState: "SKILL_PROPOSAL" },
    { kind: "user_correction", inputs: { scope: "task" }, expectedState: "MEMORY_PROPOSAL" },
    { kind: "user_correction", inputs: { scope: "governance" }, expectedState: "RULE_PROPOSAL" },
    { kind: "agent_change", inputs: {}, expectedState: "AGENT_PROPOSAL" },
  ];

  for (const row of rows) {
    test(`${row.kind} with ${JSON.stringify(row.inputs)} -> ${row.expectedState}`, () => {
      const members = twoMembersOfKind(row.kind);
      const g = group({ kinds: [row.kind] });
      const inputs: JudgmentInputs = { ...BASE_INPUTS, ...row.inputs };
      const result = decideGroup(g, members, inputs, POLICY, noSecrets());
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.proposal.state).toBe(row.expectedState);
      expect(result.proposal.usefulness).toBe("USEFUL");
      expect(result.ruleApplied.startsWith("kind_mapping:")).toBe(true);
      expect(result.usefulness).not.toBeNull();
      const revalidated = validateProposal(result.proposal);
      expect(revalidated.ok).toBe(true);
    });
  }

  test("skill_failure/stale_guidance mention update in rationale", () => {
    for (const kind of ["skill_failure", "stale_guidance"] as const) {
      const result = decideGroup(group({ kinds: [kind] }), twoMembersOfKind(kind), BASE_INPUTS, POLICY, noSecrets());
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.proposal.rationale.toLowerCase()).toContain("update");
    }
  });

  test("dominant kind picked by frequency, ties broken by severity order", () => {
    // 2x stale_guidance vs 1x agent_change -> stale_guidance wins on frequency.
    const members = [
      stored({ kind: "stale_guidance", evidenceRefs: ["run/a"] }, "obs-1"),
      stored({ kind: "stale_guidance", evidenceRefs: ["run/b"] }, "obs-2"),
      stored({ kind: "agent_change", evidenceRefs: ["run/c"] }, "obs-3"),
    ];
    const result = decideGroup(group(), members, BASE_INPUTS, POLICY, noSecrets());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.state).toBe("SKILL_PROPOSAL");
    expect(result.ruleApplied.startsWith("kind_mapping:stale_guidance")).toBe(true);

    // Tied 1x skill_failure vs 1x agent_change -> skill_failure outranks by severity order.
    const tiedMembers = [
      stored({ kind: "agent_change", evidenceRefs: ["run/a"] }, "obs-1"),
      stored({ kind: "skill_failure", evidenceRefs: ["run/b"] }, "obs-2"),
    ];
    const tiedResult = decideGroup(group(), tiedMembers, BASE_INPUTS, POLICY, noSecrets());
    expect(tiedResult.ok).toBe(true);
    if (!tiedResult.ok) return;
    expect(tiedResult.proposal.state).toBe("SKILL_PROPOSAL");
    expect(tiedResult.ruleApplied.startsWith("kind_mapping:skill_failure")).toBe(true);
  });
});

describe("evidence threshold boundaries", () => {
  test("2 independent occurrences passes the threshold", () => {
    const result = decideGroup(
      group({ independentOccurrences: 2, maxImpact: "medium" }),
      twoMembersOfKind("agent_change"),
      BASE_INPUTS,
      POLICY,
      noSecrets(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.state).toBe("AGENT_PROPOSAL");
  });

  test("1 low-impact occurrence is blocked as NO_ACTION", () => {
    const result = decideGroup(
      group({ independentOccurrences: 1, maxImpact: "low" }),
      [stored({ kind: "agent_change" })],
      BASE_INPUTS,
      POLICY,
      noSecrets(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.state).toBe("NO_ACTION");
    expect(result.proposal.usefulness).toBe("INSUFFICIENT_EVIDENCE");
    expect(result.ruleApplied).toBe("evidence_threshold");
    expect(result.usefulness).toBeNull();
  });

  test("1 medium-impact occurrence is blocked as NO_ACTION", () => {
    const result = decideGroup(
      group({ independentOccurrences: 1, maxImpact: "medium" }),
      [stored({ kind: "agent_change" })],
      BASE_INPUTS,
      POLICY,
      noSecrets(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.state).toBe("NO_ACTION");
  });

  test("1 high-impact occurrence is exempt and passes through", () => {
    const result = decideGroup(
      group({ independentOccurrences: 1, maxImpact: "high" }),
      [stored({ kind: "agent_change", impact: "high" })],
      BASE_INPUTS,
      POLICY,
      noSecrets(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.state).toBe("AGENT_PROPOSAL");
    expect(result.proposal.usefulness).toBe("USEFUL");
  });
});

describe("missing judgment input refusals", () => {
  test("repeated_pattern without shape refuses missing_shape", () => {
    const result = decideGroup(group(), twoMembersOfKind("repeated_pattern"), BASE_INPUTS, POLICY, noSecrets());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("missing_shape");
    expect(result.detail).toContain("shape");
  });

  test("verified_solution without shape refuses missing_shape", () => {
    const result = decideGroup(
      group({ kinds: ["verified_solution"] }),
      twoMembersOfKind("verified_solution"),
      BASE_INPUTS,
      POLICY,
      noSecrets(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("missing_shape");
  });

  test("user_correction without scope refuses missing_scope", () => {
    const result = decideGroup(
      group({ kinds: ["user_correction"] }),
      twoMembersOfKind("user_correction"),
      BASE_INPUTS,
      POLICY,
      noSecrets(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("missing_scope");
    expect(result.detail).toContain("scope");
  });

  test("skill_failure and agent_change need neither shape nor scope", () => {
    for (const kind of ["skill_failure", "agent_change"] as const) {
      const result = decideGroup(group({ kinds: [kind] }), twoMembersOfKind(kind), BASE_INPUTS, POLICY, noSecrets());
      expect(result.ok).toBe(true);
    }
  });
});

describe("usefulness report gate (plan amendment §9)", () => {
  test("absent usefulness report refuses missing_usefulness_report", () => {
    const result = decideGroup(
      group({ kinds: ["agent_change"] }),
      twoMembersOfKind("agent_change"),
      {},
      POLICY,
      noSecrets(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("missing_usefulness_report");
  });

  test("empty codeJustification is treated as a missing report", () => {
    const inputs: JudgmentInputs = { usefulness: usefulnessReport({ codeJustification: "   " }) };
    const result = decideGroup(
      group({ kinds: ["agent_change"] }),
      twoMembersOfKind("agent_change"),
      inputs,
      POLICY,
      noSecrets(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("missing_usefulness_report");
  });

  test("empty problemSolved forces NOT_USEFUL but still computes state", () => {
    const inputs: JudgmentInputs = { usefulness: usefulnessReport({ problemSolved: "  " }), risk: cleanRisk() };
    const result = decideGroup(
      group({ kinds: ["agent_change"] }),
      twoMembersOfKind("agent_change"),
      inputs,
      POLICY,
      noSecrets(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.state).toBe("AGENT_PROPOSAL");
    expect(result.proposal.usefulness).toBe("NOT_USEFUL");
    expect(result.ruleApplied).toContain("forced_not_useful");
  });

  test("empty workReduction forces NOT_USEFUL but still computes state", () => {
    const inputs: JudgmentInputs = { usefulness: usefulnessReport({ workReduction: "" }), risk: cleanRisk() };
    const result = decideGroup(
      group({ kinds: ["agent_change"] }),
      twoMembersOfKind("agent_change"),
      inputs,
      POLICY,
      noSecrets(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.usefulness).toBe("NOT_USEFUL");
    expect(result.ruleApplied).toContain("forced_not_useful");
  });

  test("codeRecommended true adds the sandbox-approval risk line", () => {
    const inputs: JudgmentInputs = { usefulness: usefulnessReport({ codeRecommended: true }), risk: cleanRisk() };
    const result = decideGroup(
      group({ kinds: ["agent_change"] }),
      twoMembersOfKind("agent_change"),
      inputs,
      POLICY,
      noSecrets(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.risks).toContain("code-bearing candidate requires sandbox approval gate");
  });

  test("codeRecommended false adds no risks", () => {
    const result = decideGroup(
      group({ kinds: ["agent_change"] }),
      twoMembersOfKind("agent_change"),
      BASE_INPUTS,
      POLICY,
      noSecrets(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.risks).toEqual([]);
  });
});

describe("BLOCKED_EVIDENCE", () => {
  test("an unverified member blocks the group", () => {
    const members = [
      stored({ kind: "agent_change", verification: "Confirmed via logs" }, "obs-1"),
      stored({ kind: "agent_change", verification: "" }, "obs-2"),
    ];
    // "" is not a valid CoachObservation.verification per validateObservation, but decideGroup
    // must not assume upstream validation ran — it trusts group.allVerified, computed by evidence.ts.
    const result = decideGroup(group({ allVerified: false }), members, BASE_INPUTS, POLICY, noSecrets());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.state).toBe("BLOCKED_EVIDENCE");
    expect(result.proposal.usefulness).toBe("INSUFFICIENT_EVIDENCE");
    expect(result.ruleApplied).toBe("blocked_evidence");
    expect(result.usefulness).toBeNull();
  });

  test("an empty key set blocks the group", () => {
    const result = decideGroup(
      group({ keys: [], allVerified: true }),
      twoMembersOfKind("agent_change"),
      BASE_INPUTS,
      POLICY,
      noSecrets(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.state).toBe("BLOCKED_EVIDENCE");
  });
});

describe("secret gate", () => {
  test("a finding anywhere in scanned input refuses secret_finding without echoing the match", () => {
    const secretText = "sk-live-super-secret-token-value";
    const deps: DecisionDeps = {
      scanSecrets: (text) => (text.includes(secretText) ? scanFinding("api-key-shape", "usefulness.problemSolved") : scanClean()),
    };
    const inputs: JudgmentInputs = { usefulness: usefulnessReport({ problemSolved: `Leaked credential: ${secretText}` }) };
    const result = decideGroup(group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), inputs, POLICY, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("secret_finding");
    expect(result.detail).not.toContain(secretText);
    expect(result.detail).toContain("api-key-shape");
  });

  test("a finding in a group key also refuses secret_finding", () => {
    const secretText = "AKIA1234567890ABCDEF";
    const deps: DecisionDeps = {
      scanSecrets: (text) => (text.includes(secretText) ? scanFinding("aws-key-shape", "group.keys[0]") : scanClean()),
    };
    const g = group({ keys: [`artifact-${secretText}`] });
    const result = decideGroup(g, twoMembersOfKind("repeated_pattern"), { shape: "procedure", usefulness: usefulnessReport() }, POLICY, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("secret_finding");
    expect(result.detail).not.toContain(secretText);
  });

  test("secret gate runs before BLOCKED_EVIDENCE/threshold short-circuits", () => {
    const secretText = "ghp_deadbeefdeadbeefdeadbeefdeadbeef0000";
    const deps: DecisionDeps = {
      scanSecrets: (text) => (text.includes(secretText) ? scanFinding("gh-token-shape", "subject") : scanClean()),
    };
    const members = [stored({ subject: `Fix: ${secretText}`, kind: "agent_change" })];
    const result = decideGroup(group({ independentOccurrences: 1, maxImpact: "low", allVerified: false }), members, BASE_INPUTS, POLICY, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("secret_finding");
  });

  test("a degraded scan (partial-scan errors, no CRITICAL finding) refuses secret_finding even though nothing was matched", () => {
    const deps: DecisionDeps = {
      scanSecrets: () => scanDegraded("max-depth-exceeded", "usefulness.problemSolved"),
    };
    const result = decideGroup(group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), BASE_INPUTS, POLICY, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("secret_finding");
    expect(result.detail).toContain("max-depth-exceeded");
  });

  test("a REVIEW-only finding does not block — it proceeds and is recorded as an advisory risks line", () => {
    const secretText = "maybe-a-token-1234567890";
    const deps: DecisionDeps = {
      scanSecrets: (text) => (text.includes(secretText) ? scanFinding("bearer-token", "subject", "REVIEW") : scanClean()),
    };
    const members = [stored({ subject: `Investigated: ${secretText}`, kind: "agent_change" }, "obs-1"), stored({ kind: "agent_change" }, "obs-2")];
    const result = decideGroup(group({ kinds: ["agent_change"] }), members, BASE_INPUTS, POLICY, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.risks.some((r) => r.includes("bearer-token"))).toBe(true);
    expect(result.proposal.risks.some((r) => r.includes(secretText))).toBe(false);
  });
});

describe("humanGate invariants", () => {
  test("BLOCKED_EVIDENCE and NO_ACTION always have humanGate.required = false", () => {
    const blocked = decideGroup(group({ allVerified: false }), twoMembersOfKind("agent_change"), BASE_INPUTS, POLICY, noSecrets());
    expect(blocked.ok).toBe(true);
    if (blocked.ok) expect(blocked.proposal.humanGate.required).toBe(false);

    const noAction = decideGroup(
      group({ independentOccurrences: 1, maxImpact: "low" }),
      [stored({ kind: "agent_change" })],
      BASE_INPUTS,
      POLICY,
      noSecrets(),
    );
    expect(noAction.ok).toBe(true);
    if (noAction.ok) expect(noAction.proposal.humanGate.required).toBe(false);
  });

  test("every actionable state has humanGate.required = true", () => {
    const actionableRows: Array<{ kind: ObservationKind; inputs: JudgmentInputs }> = [
      { kind: "repeated_pattern", inputs: { shape: "procedure", usefulness: usefulnessReport(), risk: cleanRisk() } },
      { kind: "repeated_pattern", inputs: { shape: "fact", usefulness: usefulnessReport(), risk: cleanRisk() } },
      { kind: "skill_failure", inputs: { usefulness: usefulnessReport(), risk: cleanRisk() } },
      { kind: "stale_guidance", inputs: { usefulness: usefulnessReport(), risk: cleanRisk() } },
      { kind: "user_correction", inputs: { scope: "task", usefulness: usefulnessReport(), risk: cleanRisk() } },
      { kind: "user_correction", inputs: { scope: "governance", usefulness: usefulnessReport(), risk: cleanRisk() } },
      { kind: "agent_change", inputs: { usefulness: usefulnessReport(), risk: cleanRisk() } },
    ];
    for (const row of actionableRows) {
      const result = decideGroup(group({ kinds: [row.kind] }), twoMembersOfKind(row.kind), row.inputs, POLICY, noSecrets());
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.proposal.humanGate.required).toBe(true);
      expect(result.proposal.humanGate.gate.length).toBeGreaterThan(0);
    }
  });
});

describe("every ok:true result is schema-valid", () => {
  test("validateProposal accepts every proposal decideGroup can emit", () => {
    const scenarios: Array<[EvidenceGroup, StoredObservation[], JudgmentInputs]> = [
      [group({ allVerified: false }), twoMembersOfKind("agent_change"), BASE_INPUTS],
      [group({ keys: [] }), twoMembersOfKind("agent_change"), BASE_INPUTS],
      [group({ independentOccurrences: 1, maxImpact: "low" }), [stored({ kind: "agent_change" })], BASE_INPUTS],
      [group({ independentOccurrences: 1, maxImpact: "high" }), [stored({ kind: "agent_change", impact: "high" })], BASE_INPUTS],
      [group({ kinds: ["repeated_pattern"] }), twoMembersOfKind("repeated_pattern"), { shape: "procedure", usefulness: usefulnessReport(), risk: cleanRisk() }],
      [group({ kinds: ["repeated_pattern"] }), twoMembersOfKind("repeated_pattern"), { shape: "fact", usefulness: usefulnessReport(), risk: cleanRisk() }],
      [group({ kinds: ["user_correction"] }), twoMembersOfKind("user_correction"), { scope: "task", usefulness: usefulnessReport(), risk: cleanRisk() }],
      [group({ kinds: ["user_correction"] }), twoMembersOfKind("user_correction"), { scope: "governance", usefulness: usefulnessReport(), risk: cleanRisk() }],
      [group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), { usefulness: usefulnessReport({ problemSolved: "" }), risk: cleanRisk() }],
      [group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), { usefulness: usefulnessReport({ codeRecommended: true }), risk: cleanRisk() }],
    ];
    for (const [g, members, inputs] of scenarios) {
      const result = decideGroup(g, members, inputs, POLICY, noSecrets());
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      const revalidated = validateProposal(result.proposal);
      expect(revalidated.ok).toBe(true);
    }
  });
});

describe("governance risk gate (amendment #2)", () => {
  test("absent risk assessment refuses missing_risk_assessment", () => {
    const inputs: JudgmentInputs = { usefulness: usefulnessReport() };
    const result = decideGroup(group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), inputs, POLICY, noSecrets());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("missing_risk_assessment");
    expect(result.detail).toContain("reviewedArtifacts");
  });

  test("empty reviewedArtifacts refuses missing_risk_assessment", () => {
    const inputs: JudgmentInputs = { usefulness: usefulnessReport(), risk: cleanRisk({ reviewedArtifacts: [] }) };
    const result = decideGroup(group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), inputs, POLICY, noSecrets());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("missing_risk_assessment");
  });

  test("all-blank reviewedArtifacts refuses missing_risk_assessment", () => {
    const inputs: JudgmentInputs = { usefulness: usefulnessReport(), risk: cleanRisk({ reviewedArtifacts: ["   ", ""] }) };
    const result = decideGroup(group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), inputs, POLICY, noSecrets());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("missing_risk_assessment");
  });

  test("conflict without mitigation refuses missing_conflict_mitigation", () => {
    const inputs: JudgmentInputs = {
      usefulness: usefulnessReport(),
      risk: cleanRisk({ conflicts: [conflict()] }),
    };
    const result = decideGroup(group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), inputs, POLICY, noSecrets());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("missing_conflict_mitigation");
    expect(result.detail).toContain("mitigation");
  });

  test("breakingChange without mitigation refuses missing_conflict_mitigation", () => {
    const inputs: JudgmentInputs = { usefulness: usefulnessReport(), risk: cleanRisk({ breakingChange: true }) };
    const result = decideGroup(group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), inputs, POLICY, noSecrets());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("missing_conflict_mitigation");
  });

  test("conflict with mitigation is ok: conflict risk line, gate text variant, ruleApplied suffix", () => {
    const risk = cleanRisk({
      conflicts: [conflict({ artifact: "rule://RULES.md", description: "would supersede existing retry guidance" })],
      mitigation: "narrowed scope to avoid overlap with the existing rule",
    });
    const inputs: JudgmentInputs = { usefulness: usefulnessReport(), risk };
    const result = decideGroup(group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), inputs, POLICY, noSecrets());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.risk).toEqual(risk);
    expect(
      result.proposal.risks.some(
        (r) => r.includes("conflict with rule://RULES.md") && r.includes("would supersede existing retry guidance") && r.includes("requires explicit human confirmation"),
      ),
    ).toBe(true);
    expect(result.proposal.humanGate.gate).toBe("Plannotator review + /coach approve + explicit conflict confirmation");
    expect(result.ruleApplied.endsWith("+conflicts")).toBe(true);
    expect(result.proposal.rationale).toContain("conflicts=1 breaking=false");
    const revalidated = validateProposal(result.proposal);
    expect(revalidated.ok).toBe(true);
  });

  test("breakingChange with mitigation adds the breaking-change risk line", () => {
    const risk = cleanRisk({ breakingChange: true, mitigation: "documented migration path for existing callers" });
    const inputs: JudgmentInputs = { usefulness: usefulnessReport(), risk };
    const result = decideGroup(group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), inputs, POLICY, noSecrets());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.risks).toContain("breaking change to existing guidance — requires explicit human confirmation");
    expect(result.proposal.humanGate.gate).toBe("Plannotator review + /coach approve + explicit conflict confirmation");
    expect(result.ruleApplied.endsWith("+conflicts")).toBe(true);
    expect(result.proposal.rationale).toContain("conflicts=0 breaking=true");
  });

  test("clean assessment leaves gate text unchanged, adds no extra risk lines, and is stored", () => {
    const result = decideGroup(group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), BASE_INPUTS, POLICY, noSecrets());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.humanGate.gate).toBe("Plannotator review + /coach approve");
    expect(result.proposal.risks).toEqual([]);
    expect(result.ruleApplied.endsWith("+conflicts")).toBe(false);
    expect(result.risk).toEqual(cleanRisk());
  });

  test("a secret in a conflict description refuses secret_finding without echoing the match", () => {
    const secretText = "sk-live-super-secret-token-value";
    const deps: DecisionDeps = {
      scanSecrets: (text) => (text.includes(secretText) ? scanFinding("api-key-shape", "risk.conflicts[0].description") : scanClean()),
    };
    const risk = cleanRisk({
      conflicts: [conflict({ description: `would leak credential: ${secretText}` })],
      mitigation: "handled",
    });
    const inputs: JudgmentInputs = { usefulness: usefulnessReport(), risk };
    const result = decideGroup(group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), inputs, POLICY, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toBe("secret_finding");
    expect(result.detail).not.toContain(secretText);
    expect(result.detail).toContain("api-key-shape");
  });

  test("risk is null on BLOCKED_EVIDENCE even when a risk assessment (with conflicts) was supplied", () => {
    const risk = cleanRisk({ conflicts: [conflict()], mitigation: "would be reviewed if this were actionable" });
    const inputs: JudgmentInputs = { usefulness: usefulnessReport(), risk };
    const result = decideGroup(group({ allVerified: false }), twoMembersOfKind("agent_change"), inputs, POLICY, noSecrets());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.state).toBe("BLOCKED_EVIDENCE");
    expect(result.risk).toBeNull();
  });

  test("risk is null on NO_ACTION even when a risk assessment (with conflicts) was supplied", () => {
    const risk = cleanRisk({ conflicts: [conflict()], mitigation: "would be reviewed if this were actionable" });
    const inputs: JudgmentInputs = { usefulness: usefulnessReport(), risk };
    const result = decideGroup(
      group({ independentOccurrences: 1, maxImpact: "low" }),
      [stored({ kind: "agent_change" })],
      inputs,
      POLICY,
      noSecrets(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.state).toBe("NO_ACTION");
    expect(result.risk).toBeNull();
  });

  test("more conflicts than the 16-item risks cap collapses the overflow into one summary line", () => {
    const conflicts: GovernanceConflict[] = Array.from({ length: 20 }, (_, i) =>
      conflict({ artifact: `rule://RULE_${i}.md`, description: `overrides item ${i}` }),
    );
    const risk = cleanRisk({ conflicts, mitigation: "reviewed and accepted every listed conflict" });
    const inputs: JudgmentInputs = { usefulness: usefulnessReport(), risk };
    const result = decideGroup(group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), inputs, POLICY, noSecrets());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.risks.length).toBe(16);
    expect(result.proposal.risks[15]).toBe("+5 more conflicts — see stored risk assessment");
    const revalidated = validateProposal(result.proposal);
    expect(revalidated.ok).toBe(true);
  });

  test("codeRecommended sandbox line still coexists with conflict lines", () => {
    const risk = cleanRisk({ conflicts: [conflict()], mitigation: "narrowed scope" });
    const inputs: JudgmentInputs = { usefulness: usefulnessReport({ codeRecommended: true }), risk };
    const result = decideGroup(group({ kinds: ["agent_change"] }), twoMembersOfKind("agent_change"), inputs, POLICY, noSecrets());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.risks).toContain("code-bearing candidate requires sandbox approval gate");
    expect(result.proposal.risks.some((r) => r.startsWith("conflict with rule://RULES.md"))).toBe(true);
  });
});
