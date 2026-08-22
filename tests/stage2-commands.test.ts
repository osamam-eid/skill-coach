// Tests for the Stage 2 `/coach review` and `/coach propose` surfaces
// (`runCoachReview`, `runCoachPropose`, and their additive routing through
// `runCoachCommand`). Every collaborator here is a hand-built fake — this
// file never imports `../src/evidence`, `../src/proposal-store`, or
// `../src/decision`, so it stays independent of those slices' load order
// and progress, exactly like `handlers.test.ts` does for Stage 1.

import { describe, expect, test } from "bun:test";
import {
  COACH_PROPOSE_GUIDE_TEXT,
} from "../src/commands";
import {
  runCoachCommand,
  runCoachPropose,
  runCoachReview,
  type CoachCommandDeps,
  type CoachProposeDeps,
  type CoachReviewDeps,
} from "../src/handlers";
import type { GrantRequest } from "../src/types";
import type {
  CoachProposal,
  EvidenceGroup,
  JudgmentInputs,
  PromotionPolicy,
  RiskAssessment,
  StoredObservation,
  StoredProposalRecord,
  UsefulnessReport,
} from "../src/stage2-types";

const OBS_A: StoredObservation = {
  id: "obs-1",
  recordedAt: "2026-08-08T00:00:00.000Z",
  observation: {
    kind: "repeated_pattern",
    subject: "flaky retry loop",
    evidenceRefs: ["ref-1"],
    verification: "reproduced twice in CI",
    affectedArtifacts: ["skill:foo"],
    impact: "high",
  },
};

const OBS_B: StoredObservation = {
  id: "obs-2",
  recordedAt: "2026-08-08T00:01:00.000Z",
  observation: {
    kind: "verified_solution",
    subject: "flaky retry loop fix",
    evidenceRefs: ["ref-2"],
    verification: "verified in CI",
    affectedArtifacts: ["skill:foo"],
    impact: "high",
  },
};

const GROUP_FOO: EvidenceGroup = {
  groupId: "group-foo",
  keys: ["skill:foo"],
  observationIds: ["obs-1", "obs-2"],
  kinds: ["repeated_pattern", "verified_solution"],
  independentOccurrences: 2,
  maxImpact: "high",
  allVerified: true,
};

const USEFULNESS: UsefulnessReport = {
  problemSolved: "agents kept retrying a doomed network call without backoff",
  expectedBenefit: "eliminates wasted retries per failure and cuts latency",
  expectedUses: "any tool_call retry path — observed four times this week",
  workReduction: "removes manual backoff patching each time; baseline cost ~10min/incident",
  codeRecommended: true,
  codeJustification: "the backoff sequence is mechanical and benefits from a deterministic helper",
};

const PROPOSAL: CoachProposal = {
  state: "SKILL_PROPOSAL",
  usefulness: "USEFUL",
  subject: "Add backoff helper to retry skill",
  evidenceRefs: ["ref-1", "ref-2"],
  rationale: "two independent, verified, high-impact occurrences",
  affectedArtifacts: ["skill:foo"],
  risks: [],
  humanGate: { required: true, gate: "Plannotator review + /coach approve" },
};

const RISK_CLEAN: RiskAssessment = {
  reviewedArtifacts: ["skill:foo", "rule:example-guardrail"],
  conflicts: [],
  breakingChange: false,
  mitigation: "",
};

const RISK_CONFLICT: RiskAssessment = {
  reviewedArtifacts: ["skill:foo", "rule:example-guardrail"],
  conflicts: [{ artifact: "rule:example-guardrail", description: "would relax a mandatory review step" }],
  breakingChange: true,
  mitigation: "narrowed the new skill's scope so the existing guardrail rule still applies unchanged",
};

const DRAFT_RECORD: StoredProposalRecord = {
  proposalId: "proposal-1",
  recordedAt: "2026-08-08T00:02:00.000Z",
  status: "draft",
  proposal: PROPOSAL,
  usefulness: USEFULNESS,
  risk: RISK_CLEAN,
  provenance: {
    groupId: "group-foo",
    observationIds: ["obs-1", "obs-2"],
    policyVersion: 1,
    engineVersion: "0.2.0-test",
  },
};

const POLICY: PromotionPolicy = {
  createEvidence: { independentVerifiedOccurrences: 2, singleOccurrenceAllowedWhen: "high-impact, non-obvious" },
};

const SAMPLE_REQUEST: GrantRequest = {
  id: "req-1",
  toolName: "manage_skill",
  operation: "manage_skill",
  targetPaths: ["managed-skills/example/SKILL.md"],
  contentHash: "sha256:deadbeef",
  status: "pending",
  createdAt: "2026-08-07T12:00:00.000Z",
  expiresAt: "2026-08-07T12:10:00.000Z",
};

function reviewDeps(overrides: Partial<CoachReviewDeps> = {}): CoachReviewDeps {
  return {
    stateDir: "/tmp/fake-coach-state",
    readObservations: () => ({ records: [OBS_A, OBS_B], malformedLineCount: 0 }),
    groupEvidence: () => [GROUP_FOO],
    readProposalRecords: () => ({ records: [], malformedLineCount: 0 }),
    ...overrides,
  };
}

function proposeDeps(overrides: Partial<CoachProposeDeps> = {}): CoachProposeDeps {
  return {
    ...reviewDeps(),
    decideGroup: () => ({ ok: true, proposal: PROPOSAL, usefulness: USEFULNESS, risk: RISK_CLEAN, ruleApplied: "kind:repeated_pattern+verified_solution" }),
    appendProposalRecord: () => {},
    policy: POLICY,
    scanSecrets: () => [],
    newId: () => "proposal-new",
    now: () => new Date("2026-08-08T00:05:00.000Z"),
    engineVersion: "0.2.0-test",
    ...overrides,
  };
}

describe("runCoachReview", () => {
  test("lists evidence groups with missing judgment inputs and renders a draft proposal's full usefulness report and risk assessment", () => {
    const outcome = runCoachReview(reviewDeps({ readProposalRecords: () => ({ records: [DRAFT_RECORD], malformedLineCount: 0 }) }));

    expect(outcome.level).toBe("info");
    expect(outcome.text).toContain("group-foo");
    expect(outcome.text).toContain("shape=procedure|fact");
    expect(outcome.text).toContain("proposal-1");
    expect(outcome.text).toContain("SKILL_PROPOSAL");
    // Full usefulness report — the amendment requires benefit/uses/problem
    // visible, never a bare state label.
    expect(outcome.text).toContain(USEFULNESS.problemSolved);
    expect(outcome.text).toContain(USEFULNESS.expectedBenefit);
    expect(outcome.text).toContain(USEFULNESS.expectedUses);
    expect(outcome.text).toContain(USEFULNESS.workReduction);
    expect(outcome.text).toContain(USEFULNESS.codeJustification);
    // Risk assessment (amendment #2) — reviewedArtifacts and breakingChange
    // are rendered even for a clean assessment (contract §5).
    expect(outcome.text).toContain("Risk assessment:");
    expect(outcome.text).toContain("reviewedArtifacts: skill:foo, rule:example-guardrail");
    expect(outcome.text).toContain("breakingChange: false");
  });

  test("lists the risk assessment requirement among the missing judgment inputs for a group", () => {
    const outcome = runCoachReview(reviewDeps());
    expect(outcome.text).toContain(
      "risk assessment: reviewedArtifacts, conflicts, breakingChange, mitigation (required for any actionable proposal — must not break existing rules/skills/agents silently)",
    );
  });

  test("renders conflicts as `artifact — description` and the mitigation text when the stored draft has conflicts", () => {
    const conflictedDraft: StoredProposalRecord = { ...DRAFT_RECORD, risk: RISK_CONFLICT };
    const outcome = runCoachReview(reviewDeps({ readProposalRecords: () => ({ records: [conflictedDraft], malformedLineCount: 0 }) }));

    expect(outcome.text).toContain("rule:example-guardrail — would relax a mandatory review step");
    expect(outcome.text).toContain("breakingChange: true");
    expect(outcome.text).toContain(`mitigation: ${RISK_CONFLICT.mitigation}`);
  });

  test("renders a pre-amendment draft's null risk with an explicit fallback, never a bare crash or blank", () => {
    const oldDraft: StoredProposalRecord = { ...DRAFT_RECORD, risk: null };
    const outcome = runCoachReview(reviewDeps({ readProposalRecords: () => ({ records: [oldDraft], malformedLineCount: 0 }) }));

    expect(outcome.text).toContain("risk assessment: none recorded (pre-amendment draft)");
  });

  test("flags scope (not shape) as missing for a user_correction group, and reports no draft proposal exists", () => {
    const correctionGroup: EvidenceGroup = { ...GROUP_FOO, groupId: "group-correction", kinds: ["user_correction"] };
    const outcome = runCoachReview(reviewDeps({ groupEvidence: () => [correctionGroup] }));

    expect(outcome.text).toContain("scope=task|governance");
    expect(outcome.text).not.toContain("shape=procedure|fact");
    expect(outcome.text).toContain("No draft proposal yet");
    expect(outcome.text).toContain("/coach propose group-correction");
  });

  test("reports no evidence groups when grouping is empty, without calling readProposalRecords", () => {
    let touched = false;
    const outcome = runCoachReview(
      reviewDeps({
        groupEvidence: () => [],
        readProposalRecords: () => {
          touched = true;
          return { records: [], malformedLineCount: 0 };
        },
      }),
    );

    expect(outcome.level).toBe("info");
    expect(outcome.text).toBe("Skill Coach: no evidence groups yet.");
    expect(touched).toBe(false);
  });

  test("never prints raw evidenceRefs content beyond the ref strings themselves", () => {
    const outcome = runCoachReview(reviewDeps({ readProposalRecords: () => ({ records: [DRAFT_RECORD], malformedLineCount: 0 }) }));
    // The only evidenceRefs surface allowed is the ref string itself
    // (already present via the proposal's own evidenceRefs, e.g. "ref-1");
    // nothing about the observation's raw evidenceRefs array leaks in.
    expect(outcome.text).not.toContain("evidenceRefs");
  });
});

describe("runCoachPropose", () => {
  test("happy path appends a draft record via the injected store and reports the human gate, never a grant", () => {
    let appended: StoredProposalRecord | undefined;
    let seenStateDir: string | undefined;

    const outcome = runCoachPropose(
      "group-foo shape=procedure",
      proposeDeps({
        appendProposalRecord: (stateDir, record) => {
          seenStateDir = stateDir;
          appended = record;
        },
      }),
    );

    expect(outcome.level).toBe("info");
    expect(appended).toBeDefined();
    expect(appended?.status).toBe("draft");
    expect(appended?.proposalId).toBe("proposal-new");
    expect(appended?.provenance).toEqual({
      groupId: "group-foo",
      observationIds: ["obs-1", "obs-2"],
      policyVersion: 1,
      engineVersion: "0.2.0-test",
    });
    expect(appended?.usefulness).toEqual(USEFULNESS);
    // The decision's risk assessment is persisted onto the stored record too
    // (amendment #2) — never dropped between decideGroup and the store.
    expect(appended?.risk).toEqual(RISK_CLEAN);
    expect(seenStateDir).toBe("/tmp/fake-coach-state");
    expect(outcome.text).toContain("No grant or mutation was created");
    expect(outcome.text).toContain(PROPOSAL.humanGate.gate);
    expect(outcome.text).toContain(USEFULNESS.problemSolved);
  });

  test("renders the risk assessment block for a clean assessment without the conflict-confirmation warning", () => {
    const outcome = runCoachPropose("group-foo shape=procedure", proposeDeps());

    expect(outcome.text).toContain("Risk assessment:");
    expect(outcome.text).toContain("reviewedArtifacts: skill:foo, rule:example-guardrail");
    expect(outcome.text).toContain("conflicts: (none)");
    expect(outcome.text).toContain("breakingChange: false");
    expect(outcome.text).not.toContain("mitigation:");
    expect(outcome.text).not.toContain("⚠ requires explicit conflict confirmation");
  });

  test("renders conflicts, breakingChange, mitigation, and the prominent conflict-confirmation warning when the decision carries a conflicted risk assessment", () => {
    const outcome = runCoachPropose(
      "group-foo shape=procedure",
      proposeDeps({
        decideGroup: () => ({ ok: true, proposal: PROPOSAL, usefulness: USEFULNESS, risk: RISK_CONFLICT, ruleApplied: "rule" }),
      }),
    );

    expect(outcome.text).toContain("rule:example-guardrail — would relax a mandatory review step");
    expect(outcome.text).toContain("breakingChange: true");
    expect(outcome.text).toContain(`mitigation: ${RISK_CONFLICT.mitigation}`);
    expect(outcome.text).toContain("⚠ requires explicit conflict confirmation from the human before any approval");
  });

  test("passes parsed shape/scope, the injected usefulness report and risk assessment, and resolved member observations into decideGroup", () => {
    let seenGroup: EvidenceGroup | undefined;
    let seenMembers: StoredObservation[] | undefined;
    let seenInputs: JudgmentInputs | undefined;

    runCoachPropose(
      "group-foo shape=fact scope=task",
      proposeDeps({
        usefulness: USEFULNESS,
        risk: RISK_CLEAN,
        decideGroup: (group, members, inputs) => {
          seenGroup = group;
          seenMembers = members;
          seenInputs = inputs;
          return { ok: true, proposal: PROPOSAL, usefulness: USEFULNESS, risk: RISK_CLEAN, ruleApplied: "rule" };
        },
      }),
    );

    expect(seenGroup?.groupId).toBe("group-foo");
    expect(seenMembers).toEqual([OBS_A, OBS_B]);
    expect(seenInputs).toEqual({ shape: "fact", scope: "task", usefulness: USEFULNESS, risk: RISK_CLEAN });
  });

  test("unknown group id is rejected with the known ids listed, without calling decideGroup or appendProposalRecord", () => {
    let decided = false;
    let appended = false;

    const outcome = runCoachPropose(
      "no-such-group",
      proposeDeps({
        decideGroup: () => {
          decided = true;
          return { ok: true, proposal: PROPOSAL, usefulness: USEFULNESS, risk: RISK_CLEAN, ruleApplied: "x" };
        },
        appendProposalRecord: () => {
          appended = true;
        },
      }),
    );

    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("no-such-group");
    expect(outcome.text).toContain("group-foo");
    expect(decided).toBe(false);
    expect(appended).toBe(false);
  });

  test("a decideGroup refusal is surfaced verbatim and nothing is persisted", () => {
    let appended = false;
    const outcome = runCoachPropose(
      "group-foo",
      proposeDeps({
        decideGroup: () => ({ ok: false, refusal: "missing_shape", detail: "shape=procedure|fact is required to decide this group" }),
        appendProposalRecord: () => {
          appended = true;
        },
      }),
    );

    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("shape=procedure|fact is required to decide this group");
    expect(appended).toBe(false);
  });

  test("missing group id is a usage error and never reads observations", () => {
    let touched = false;
    const outcome = runCoachPropose(
      "",
      proposeDeps({
        readObservations: () => {
          touched = true;
          return { records: [], malformedLineCount: 0 };
        },
      }),
    );

    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("usage:");
    expect(touched).toBe(false);
  });

  test("an unrecognized shape/scope value is a usage error, not a silent ignore", () => {
    const outcome = runCoachPropose("group-foo shape=bogus", proposeDeps());
    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("shape=bogus");
  });

  test("two observation records sharing the same id are surfaced as an explicit error, never silently resolved to one record via last-write-wins", () => {
    // Regression test for a fixture-discovery-shaped bug (skill-forge
    // round-2 review): `new Map(records.map(r => [r.id, r]))` keeps only
    // the LAST record for a colliding id, so the earlier record's real
    // evidence (a distinct subject and evidenceRef here) never reaches
    // `decideGroup` at all — while the outcome would still read "info" as
    // if the propose call succeeded cleanly on complete evidence.
    const dupFirst: StoredObservation = {
      ...OBS_A,
      id: "obs-dup",
      observation: { ...OBS_A.observation, subject: "issue A (first record)", evidenceRefs: ["ref-first-only"] },
    };
    const dupSecond: StoredObservation = {
      ...OBS_B,
      id: "obs-dup",
      observation: { ...OBS_B.observation, subject: "issue A (second record)", evidenceRefs: ["ref-second-only"] },
    };
    const collidingGroup: EvidenceGroup = { ...GROUP_FOO, observationIds: ["obs-dup", "obs-dup"] };

    let decided = false;
    const outcome = runCoachPropose(
      "group-foo shape=procedure",
      proposeDeps({
        readObservations: () => ({ records: [dupFirst, dupSecond], malformedLineCount: 0 }),
        groupEvidence: () => [collidingGroup],
        decideGroup: () => {
          decided = true;
          return { ok: true, proposal: PROPOSAL, usefulness: USEFULNESS, risk: RISK_CLEAN, ruleApplied: "rule" };
        },
      }),
    );

    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("obs-dup");
    expect(outcome.text).toContain("more than one record");
    // The engine must refuse before ever handing ambiguous/incomplete
    // evidence to the decision engine — never silently proceed on one
    // record's data while pretending both contributed.
    expect(decided).toBe(false);
  });
});

describe("runCoachCommand — additive review/propose routing", () => {
  function bareDeps(overrides: Partial<CoachCommandDeps> = {}): CoachCommandDeps {
    return {
      listPendingRequests: () => [],
      approveRequest: () => SAMPLE_REQUEST,
      rejectRequest: () => SAMPLE_REQUEST,
      ...overrides,
    };
  }

  test("status/approve/reject dispatch is unchanged (Stage 1 regression) when review/propose deps are absent", () => {
    const statusOutcome = runCoachCommand("status", bareDeps({ listPendingRequests: () => [SAMPLE_REQUEST] }));
    expect(statusOutcome.level).toBe("info");
    expect(statusOutcome.text).toContain("req-1");

    let approvedId: string | undefined;
    const approveOutcome = runCoachCommand(
      "approve req-9",
      bareDeps({
        approveRequest: (id) => {
          approvedId = id;
          return { ...SAMPLE_REQUEST, id, status: "approved" };
        },
      }),
    );
    expect(approvedId).toBe("req-9");
    expect(approveOutcome.level).toBe("info");

    const rejectOutcome = runCoachCommand("reject", bareDeps());
    expect(rejectOutcome.level).toBe("error");
  });

  test('"review"/"propose" fall through to the existing unknown-subcommand path when their deps are not wired', () => {
    const outcome = runCoachCommand("review", bareDeps());
    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain('Unknown /coach subcommand "review"');

    const proposeOutcome = runCoachCommand("propose group-foo", bareDeps());
    expect(proposeOutcome.level).toBe("error");
    expect(proposeOutcome.text).toContain('Unknown /coach subcommand "propose"');
  });

  test('"review" routes to runCoachReview once deps.review is wired', () => {
    const outcome = runCoachCommand("review", bareDeps({ review: reviewDeps() }));
    expect(outcome.level).toBe("info");
    expect(outcome.text).toContain("group-foo");
    expect(outcome.notificationText).not.toContain("group-foo");
    expect(outcome.guidancePrompt).toContain("group-foo");
    expect(outcome.continuationPrompt).toBeUndefined();
  });

  test('"propose" routes to runCoachPropose once deps.propose is wired, forwarding the remaining arguments', () => {
    let appended: StoredProposalRecord | undefined;
    const outcome = runCoachCommand(
      "propose group-foo shape=procedure",
      bareDeps({
        propose: proposeDeps({
          appendProposalRecord: (_stateDir, record) => {
            appended = record;
          },
        }),
      }),
    );
    expect(outcome.level).toBe("info");
    expect(appended?.provenance.groupId).toBe("group-foo");
    expect(outcome.guidancePrompt).toContain("/coach propose");
    expect(outcome.guidancePrompt).toContain("Do not create, edit, merge, retire, approve, reject, publish");
    expect(outcome.continuationPrompt).toBeUndefined();
    expect(outcome.guidanceFailureText).toContain("Do not rerun this command");
    expect(outcome.guidanceFailureText).toContain("state change is already saved");
  });
});

describe("runCoachCommand — propose guided fallback and review Plannotator gating", () => {
  function bareDeps(overrides: Partial<CoachCommandDeps> = {}): CoachCommandDeps {
    return {
      listPendingRequests: () => [],
      approveRequest: () => SAMPLE_REQUEST,
      rejectRequest: () => SAMPLE_REQUEST,
      ...overrides,
    };
  }

  test("propose with no arguments opens the guided lifecycle explanation, never a bare usage error, and never appends a draft", () => {
    let appended = false;
    const outcome = runCoachCommand(
      "propose",
      bareDeps({
        propose: proposeDeps({
          appendProposalRecord: () => {
            appended = true;
          },
        }),
      }),
    );
    expect(appended).toBe(false);
    expect(outcome.level).toBe("info");
    expect(outcome.text).toBe(COACH_PROPOSE_GUIDE_TEXT);
    expect(outcome.guidancePrompt).toContain("You do not need to already know a group id to use this");
    expect(outcome.continuationPrompt).toBeUndefined();
  });

  test("propose with an unparseable argument (unrecognized token) also opens the guided lifecycle explanation, never appending a draft", () => {
    let appended = false;
    const outcome = runCoachCommand(
      "propose group-foo bogus=x",
      bareDeps({
        propose: proposeDeps({
          appendProposalRecord: () => {
            appended = true;
          },
        }),
      }),
    );
    expect(appended).toBe(false);
    expect(outcome.level).toBe("info");
    expect(outcome.text).toBe(COACH_PROPOSE_GUIDE_TEXT);
  });

  test("propose with a well-formed group id still drafts normally (unaffected by the guided fallback)", () => {
    let appended: StoredProposalRecord | undefined;
    const outcome = runCoachCommand(
      "propose group-foo",
      bareDeps({
        propose: proposeDeps({
          appendProposalRecord: (_stateDir, record) => {
            appended = record;
          },
        }),
      }),
    );
    expect(appended?.provenance.groupId).toBe("group-foo");
    expect(outcome.level).toBe("info");
    expect(outcome.text).not.toBe(COACH_PROPOSE_GUIDE_TEXT);
  });

  test("calling runCoachPropose directly with empty args is unaffected — still a plain usage error, not the guided text", () => {
    const outcome = runCoachPropose("", proposeDeps());
    expect(outcome.level).toBe("error");
    expect(outcome.text).not.toBe(COACH_PROPOSE_GUIDE_TEXT);
    expect(outcome.text).toContain("usage: /coach propose");
  });

  test("review guidance instructs the next turn to write an ephemeral report and launch Plannotator in the background", () => {
    const outcome = runCoachCommand("review", bareDeps({ review: reviewDeps() }));
    expect(outcome.guidancePrompt).toContain("plannotator annotate <path>");
    expect(outcome.guidancePrompt).toContain("as a background process");
    expect(outcome.guidancePrompt).toContain("never run it in the foreground");
  });

  test("propose/evaluations/canaries guidance is NOT gated by Plannotator — only review and audit-skills are", () => {
    const outcome = runCoachCommand(
      "propose group-foo",
      bareDeps({
        propose: proposeDeps({ appendProposalRecord: () => {} }),
      }),
    );
    expect(outcome.guidancePrompt).not.toContain("plannotator annotate");
  });
});
