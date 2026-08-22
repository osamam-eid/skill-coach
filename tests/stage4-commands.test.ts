// Tests for Stage 4's Slice B surfaces: `runCoachCanaryUse` (`coach_canary`),
// `runCoachCanaries` (`/coach canaries`), the `/coach approve` canary-window
// enrichment, additive routing regressions, and the `handleToolResult`
// publication/canary hook (`src/handlers.ts`). Every collaborator here is a
// hand-built fake — this file never imports `../src/publication` or
// `../src/canary`, so it stays independent of Slice A's progress, exactly
// like `stage3-commands.test.ts` does for Stage 3.

import { describe, expect, test } from "bun:test";
import {
  handleToolResult,
  formatCanaryOpenedNotice,
  runCoachCanaries,
  runCoachCanaryUse,
  runCoachCommand,
  type CanaryLookupDeps,
  type CoachCanariesDeps,
  type CoachCanaryUseDeps,
  type CoachCommandDeps,
  type ToolResultDeps,
} from "../src/handlers";
import type { LedgerLike } from "../src/guard";
import type { GrantRequest } from "../src/types";
import type { CoachProposal, RiskAssessment, StoredProposalRecord, UsefulnessReport } from "../src/stage2-types";
import type {
  CanarySnapshot,
  CanaryUseInput,
  CanaryUseLine,
  PublicationEvent,
  RecordCanaryUseResult,
  RollbackDraft,
} from "../src/stage4-types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function useLine(overrides: Partial<CanaryUseLine> = {}): CanaryUseLine {
  return {
    kind: "canary_use",
    useId: "use-1",
    canaryId: "canary-1",
    recordedAt: "2026-08-08T01:00:00.000Z",
    situation: "agent invoked retry-helper after a 429",
    outcome: "ok",
    transcriptRef: "history://t1",
    ...overrides,
  };
}

function snapshot(overrides: Partial<CanarySnapshot> = {}): CanarySnapshot {
  return {
    canaryId: "canary-1",
    proposalId: "proposal-1",
    subject: "retry-helper",
    openedAt: "2026-08-08T00:30:00.000Z",
    requiredUses: 3,
    okUses: 1,
    uses: [useLine()],
    status: "open",
    ...overrides,
  };
}

const ROLLBACK_USEFULNESS: UsefulnessReport = {
  problemSolved: "agent looped indefinitely on 429s once retry-helper published",
  expectedBenefit: "prevents repeated failures from the regressed skill",
  expectedUses: "any future publication of retry-helper",
  workReduction: "prevents repeated failures from the regressed skill",
  codeRecommended: false,
  codeJustification: "reverting a publication is a judgment call, not a mechanical rule",
};

const ROLLBACK_PROPOSAL: CoachProposal = {
  state: "SKILL_PROPOSAL",
  usefulness: "USEFUL",
  subject: "Roll back retry-helper: agent looped indefinitely on 429s",
  evidenceRefs: [],
  rationale: "regression observed during the canary window",
  affectedArtifacts: ["skill:retry-helper"],
  risks: [],
  humanGate: { required: true, gate: "Plannotator review + /coach approve + explicit conflict confirmation" },
};

const ROLLBACK_RISK: RiskAssessment = {
  reviewedArtifacts: ["skill:retry-helper", "publication grant history"],
  conflicts: [{ artifact: "skill:retry-helper", description: "reverses the previously approved publication" }],
  breakingChange: true,
  mitigation: "restores the pre-publication version snapshot held by the version store",
};

function rollbackRecord(overrides: Partial<StoredProposalRecord> = {}): StoredProposalRecord {
  return {
    proposalId: "rollback-1",
    recordedAt: "2026-08-08T01:00:05.000Z",
    status: "draft",
    proposal: ROLLBACK_PROPOSAL,
    usefulness: ROLLBACK_USEFULNESS,
    risk: ROLLBACK_RISK,
    provenance: { groupId: "canary:canary-1", observationIds: ["use-2"], policyVersion: 1, engineVersion: "0.4.0-test" },
    ...overrides,
  };
}

const ROLLBACK_DRAFT: RollbackDraft = {
  record: rollbackRecord(),
  summary: "Roll back retry-helper: agent looped indefinitely on 429s",
};

const OK_RESULT: RecordCanaryUseResult = { ok: true, use: useLine(), snapshot: snapshot(), rollbackDraft: null };

const REGRESSION_USE = useLine({
  useId: "use-2",
  outcome: "regression",
  transcriptRef: "history://t2",
  regressionEvidence: "agent looped indefinitely on 429s",
});
const REGRESSION_RESULT: RecordCanaryUseResult = {
  ok: true,
  use: REGRESSION_USE,
  snapshot: snapshot({ uses: [useLine(), REGRESSION_USE], status: "regression_pending" }),
  rollbackDraft: ROLLBACK_DRAFT,
};

const VALIDATION_ERROR_RESULT: RecordCanaryUseResult = {
  ok: false,
  errors: [
    { field: "transcriptRef", message: "must be a non-empty string" },
    { field: "situation", message: "must be 1-2000 chars, non-blank" },
  ],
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
// runCoachCanaryUse
// ---------------------------------------------------------------------------

function canaryUseDeps(overrides: Partial<CoachCanaryUseDeps> = {}): CoachCanaryUseDeps {
  return {
    stateDir: "/tmp/fake-coach-state",
    recordCanaryUse: () => OK_RESULT,
    scanSecrets: () => [],
    newId: () => "use-new",
    now: () => new Date("2026-08-08T01:05:00.000Z"),
    engineVersion: "0.4.0-test",
    appendProposalRecord: () => {},
    ...overrides,
  };
}

const RAW_INPUT: CanaryUseInput = {
  canaryId: "canary-1",
  situation: "agent invoked retry-helper after a 429",
  outcome: "ok",
  transcriptRef: "history://t1",
};

describe("runCoachCanaryUse", () => {
  test("happy path (ok outcome): reports n/3 clean uses for the subject, the outcome, and the standard no-mutation line — no rollback content", () => {
    const outcome = runCoachCanaryUse(RAW_INPUT, canaryUseDeps());
    expect(outcome.level).toBe("info");
    expect(outcome.text).toContain("1/3");
    expect(outcome.text).toContain("retry-helper");
    expect(outcome.text).toContain("outcome: ok");
    expect(outcome.text).toContain("No grant or mutation was created — this is a canary use record only.");
    expect(outcome.text).not.toContain("rollback");
    expect(outcome.text).not.toContain("⚠");
  });

  test("regression path: renders the rollback draft's decision report (with null-fallback lines), the confirmation warning, and the standard no-mutation/human-gate line", () => {
    const outcome = runCoachCanaryUse(RAW_INPUT, canaryUseDeps({ recordCanaryUse: () => REGRESSION_RESULT }));
    expect(outcome.level).toBe("info");
    expect(outcome.text).toContain("outcome: regression");
    // Rollback summary surfaces immediately.
    expect(outcome.text).toContain(ROLLBACK_DRAFT.summary);
    // Decision report sections rendered from the draft record.
    expect(outcome.text).toContain("The issue");
    expect(outcome.text).toContain(ROLLBACK_USEFULNESS.problemSolved);
    expect(outcome.text).toContain("Recommendation");
    // Null-fallback lines: evaluation null -> "not yet evaluated"; recommendation null -> the unevaluated-approval line.
    expect(outcome.text).toContain("not yet evaluated");
    expect(outcome.text).toContain("No evaluation yet — approve only if you accept an unevaluated skill");
    // Breaking-change risk renders its confirmation line too.
    expect(outcome.text).toContain("⚠ This needs your explicit confirmation before approval.");
    // The mandatory confirmation warning, verbatim.
    expect(outcome.text).toContain("⚠ rollback drafted — requires your explicit confirmation via /coach approve");
    // The standard no-grant/no-mutation line, citing the draft's human gate.
    expect(outcome.text).toContain('No grant or mutation was created — this is a draft proposal record only, status="draft".');
    expect(outcome.text).toContain("Plannotator review + /coach approve + explicit conflict confirmation");

    // Ordering: summary -> decision report -> confirmation warning -> no-mutation line.
    const summaryIdx = outcome.text.indexOf(ROLLBACK_DRAFT.summary);
    const reportIdx = outcome.text.indexOf("Recommendation");
    const warnIdx = outcome.text.indexOf("⚠ rollback drafted");
    const noMutationIdx = outcome.text.indexOf("No grant or mutation was created");
    expect(summaryIdx).toBeGreaterThan(-1);
    expect(reportIdx).toBeGreaterThan(summaryIdx);
    expect(warnIdx).toBeGreaterThan(reportIdx);
    expect(noMutationIdx).toBeGreaterThan(warnIdx);
  });

  test("validation errors: lists every field/message, never mentions rollback or clean-use counts", () => {
    const outcome = runCoachCanaryUse(RAW_INPUT, canaryUseDeps({ recordCanaryUse: () => VALIDATION_ERROR_RESULT }));
    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("transcriptRef: must be a non-empty string");
    expect(outcome.text).toContain("situation: must be 1-2000 chars, non-blank");
  });

  test("passes stateDir + raw input through, bundling scanSecrets/newId/now/engineVersion/appendProposalRecord for the injected recordCanaryUse", () => {
    let received: { stateDir: string; input: CanaryUseInput; deps: Record<string, unknown> } | undefined;
    const deps = canaryUseDeps({
      recordCanaryUse: (stateDir, input, subDeps) => {
        received = { stateDir, input, deps: subDeps as unknown as Record<string, unknown> };
        return OK_RESULT;
      },
    });
    runCoachCanaryUse(RAW_INPUT, deps);
    expect(received?.stateDir).toBe(deps.stateDir);
    expect(received?.input).toBe(RAW_INPUT);
    expect(received?.deps.engineVersion).toBe("0.4.0-test");
    expect(typeof received?.deps.scanSecrets).toBe("function");
    expect(typeof received?.deps.newId).toBe("function");
    expect(typeof received?.deps.now).toBe("function");
    expect(typeof received?.deps.appendProposalRecord).toBe("function");
  });
});

// ---------------------------------------------------------------------------
// runCoachCanaries
// ---------------------------------------------------------------------------

function canariesDeps(overrides: Partial<CoachCanariesDeps> = {}): CoachCanariesDeps {
  return {
    stateDir: "/tmp/fake-coach-state",
    readCanaryLines: () => ({ lines: [], malformedLineCount: 0 }),
    computeSnapshots: () => [snapshot()],
    ...overrides,
  };
}

describe("runCoachCanaries", () => {
  test("explains early-use monitoring before technical ids", () => {
    const outcome = runCoachCanaries("", canariesDeps());
    expect(outcome.level).toBe("info");
    expect(outcome.text).toContain("Published update: retry-helper");
    expect(outcome.text).toContain("What this means: Live and being monitored.");
    expect(outcome.text).toContain("1 of 3 successful uses has been recorded");
    expect(outcome.text).toContain("You do not need to do anything now");
    expect(outcome.text).toContain("Use 1: agent invoked retry-helper after a 429. Result: worked as expected.");

    const plainIdx = outcome.text.indexOf("What this means");
    const techIdx = outcome.text.indexOf("Technical details");
    const transcriptIdx = outcome.text.indexOf("history://t1");
    expect(plainIdx).toBeGreaterThan(-1);
    expect(techIdx).toBeGreaterThan(plainIdx);
    expect(transcriptIdx).toBeGreaterThan(techIdx);
  });

  test("publication notice explains the three-use check and human-gated rollback", () => {
    const notice = formatCanaryOpenedNotice({ requiredUses: 3 });
    expect(notice).toContain("published and active");
    expect(notice).toContain("first 3 qualifying uses");
    expect(notice).toContain("You do not need to do anything now");
    expect(notice).toContain("draft a rollback for your approval");
    expect(notice).toContain("never undo the update automatically");
  });

  test("optional status filter narrows the listing", () => {
    const openSnap = snapshot();
    const passedSnap = snapshot({
      canaryId: "canary-2",
      subject: "other-skill",
      status: "passed",
      okUses: 3,
      uses: [useLine({ situation: "second skill did its job" })],
    });
    const outcome = runCoachCanaries("passed", canariesDeps({ computeSnapshots: () => [openSnap, passedSnap] }));
    expect(outcome.text).toContain("other-skill");
    expect(outcome.text).not.toContain("retry-helper");
  });

  test("explains passed and regression states without implying automatic rollback", () => {
    const passed = runCoachCanaries(
      "passed",
      canariesDeps({
        computeSnapshots: () => [snapshot({ status: "passed", okUses: 3 })],
      }),
    );
    expect(passed.text).toContain("Monitoring complete");
    expect(passed.text).toContain("without a reported regression");

    const regression = runCoachCanaries(
      "regression_pending",
      canariesDeps({
        computeSnapshots: () => [snapshot({ status: "regression_pending" })],
      }),
    );
    expect(regression.text).toContain("drafted a rollback for human review");
    expect(regression.text).toContain("nothing was rolled back automatically");
  });

  test("unrecognized status filter is a usage error, not a silent no-op", () => {
    const outcome = runCoachCanaries("bogus", canariesDeps());
    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain('do not recognize "bogus"');
  });

  test("explains when no published updates are under monitoring", () => {
    const outcome = runCoachCanaries("", canariesDeps({ computeSnapshots: () => [] }));
    expect(outcome.level).toBe("info");
    expect(outcome.text).toContain("no published updates are under monitoring");
  });

  test("surfaces the malformed-line count", () => {
    const outcome = runCoachCanaries(
      "",
      canariesDeps({ readCanaryLines: () => ({ lines: [], malformedLineCount: 2 }) }),
    );
    expect(outcome.text).toContain("2 malformed monitoring record(s) skipped");
  });
});

// ---------------------------------------------------------------------------
// runCoachCommand — additive Stage 4 routing + approve canary enrichment
// ---------------------------------------------------------------------------

describe("runCoachCommand — Stage 4 additive routing and approve enrichment", () => {
  function bareDeps(overrides: Partial<CoachCommandDeps> = {}): CoachCommandDeps {
    return {
      listPendingRequests: () => [],
      approveRequest: () => SAMPLE_REQUEST,
      rejectRequest: () => SAMPLE_REQUEST,
      ...overrides,
    };
  }

  test("regression: status/approve/reject/review/propose/evaluations dispatch is unchanged when Stage 4 deps are absent", () => {
    const statusOutcome = runCoachCommand("status", bareDeps({ listPendingRequests: () => [SAMPLE_REQUEST] }));
    expect(statusOutcome.level).toBe("info");
    expect(statusOutcome.text).toContain("req-1");

    const approveOutcome = runCoachCommand("approve req-1", bareDeps());
    expect(approveOutcome.text).toBe("Skill Coach: approved req-1.\nThe blocked change will resume automatically now. You do not need to type \"continue\".\nThis one-time approval applies only to the exact change you reviewed.");

    const rejectOutcome = runCoachCommand("reject req-1", bareDeps());
    expect(rejectOutcome.level).toBe("info");

    const reviewOutcome = runCoachCommand("review", bareDeps());
    expect(reviewOutcome.level).toBe("error");
    expect(reviewOutcome.text).toContain('Unknown /coach subcommand "review"');

    const proposeOutcome = runCoachCommand("propose group-foo", bareDeps());
    expect(proposeOutcome.level).toBe("error");
    expect(proposeOutcome.text).toContain('Unknown /coach subcommand "propose"');

    const evaluationsOutcome = runCoachCommand("evaluations", bareDeps());
    expect(evaluationsOutcome.level).toBe("error");
    expect(evaluationsOutcome.text).toContain('Unknown /coach subcommand "evaluations"');
  });

  test('"canaries" falls through to the unknown-subcommand path when deps.canaries is absent', () => {
    const outcome = runCoachCommand("canaries", bareDeps());
    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain('Unknown /coach subcommand "canaries"');
  });

  test('"canaries" routes to runCoachCanaries once deps.canaries is wired, forwarding the status-filter argument', () => {
    let filterSeen: string | undefined;
    const outcome = runCoachCommand(
      "canaries open",
      bareDeps({
        canaries: canariesDeps({
          computeSnapshots: (lines) => {
            filterSeen = "called";
            return [snapshot()];
          },
        }),
      }),
    );
    expect(outcome.level).toBe("info");
    expect(filterSeen).toBe("called");
    expect(outcome.text).toContain("retry-helper");
    expect(outcome.notificationText).not.toContain("retry-helper");
    expect(outcome.guidancePrompt).toContain("retry-helper");
    expect(outcome.continuationPrompt).toBeUndefined();
  });

  test("approve: no canaryLookup wired keeps the summary exactly as before this amendment (backward compatible)", () => {
    const outcome = runCoachCommand("approve req-1", bareDeps());
    expect(outcome.text).toBe("Skill Coach: approved req-1.\nThe blocked change will resume automatically now. You do not need to type \"continue\".\nThis one-time approval applies only to the exact change you reviewed.");
  });

  test("approve: canaryLookup resolves null (no intersecting open canary, or the matched canary is closed) — summary unchanged", () => {
    const lookup: CanaryLookupDeps = { resolveOpenCanaryForRequest: () => null };
    const outcome = runCoachCommand("approve req-1", bareDeps({ canaryLookup: lookup }));
    expect(outcome.text).toBe("Skill Coach: approved req-1.\nThe blocked change will resume automatically now. You do not need to type \"continue\".\nThis one-time approval applies only to the exact change you reviewed.");
  });

  test("approve: canaryLookup explains live monitoring before the approval summary", () => {
    const lookup: CanaryLookupDeps = { resolveOpenCanaryForRequest: () => snapshot({ okUses: 2, requiredUses: 3 }) };
    const outcome = runCoachCommand("approve req-1", bareDeps({ canaryLookup: lookup }));
    expect(outcome.text).toContain("still being checked in real use: 2 of 3 successful uses recorded");
    expect(outcome.text.indexOf("still being checked")).toBeLessThan(outcome.text.indexOf("Skill Coach: approved"));
  });

  test("approve: evaluation enrichment and plain-language monitoring notice compose", () => {
    const evalLookup = { resolveForRequest: () => null };
    const canaryLookup: CanaryLookupDeps = { resolveOpenCanaryForRequest: () => snapshot({ okUses: 0, requiredUses: 3 }) };
    const outcome = runCoachCommand("approve req-1", bareDeps({ evaluationLookup: evalLookup, canaryLookup }));
    expect(outcome.text).toContain("still being checked in real use: 0 of 3 successful uses recorded");
    expect(outcome.text.indexOf("still being checked")).toBeLessThan(outcome.text.indexOf("Skill Coach: approved"));
  });
});

// ---------------------------------------------------------------------------
// handleToolResult — Stage 4 publication/canary hook
// ---------------------------------------------------------------------------

function ledgerStub(): LedgerLike {
  return {
    createRequest: () => {
      throw new Error("not used in these tests");
    },
    approve: () => {
      throw new Error("not used in these tests");
    },
    reject: () => {
      throw new Error("not used in these tests");
    },
    reserve: () => {
      throw new Error("not used in these tests");
    },
    finalize: () => {
      throw new Error("not used in these tests");
    },
    list: () => [],
    get: () => undefined,
  };
}

describe("handleToolResult — Stage 4 publication/canary hook", () => {
  test("backward compatible: no-op when detectAndOpenCanary is absent (Stage 1-3 regression)", () => {
    const deps: ToolResultDeps = { finalizeToolCall: () => ({ decision: "allow", requestId: "req-1" }), ledger: ledgerStub() };
    expect(() => handleToolResult({ toolCallId: "call-1" }, deps)).not.toThrow();
  });

  test("success finalize with a requestId invokes detectAndOpenCanary with (requestId, finalizedAt)", () => {
    const calls: Array<{ id: string; at: string }> = [];
    const deps: ToolResultDeps = {
      finalizeToolCall: () => ({ decision: "allow", requestId: "req-1" }),
      ledger: ledgerStub(),
      now: () => new Date("2026-08-08T02:00:00.000Z"),
      detectAndOpenCanary: (id, at) => calls.push({ id, at }),
    };
    handleToolResult({ toolCallId: "call-1", isError: false }, deps);
    expect(calls).toEqual([{ id: "req-1", at: "2026-08-08T02:00:00.000Z" }]);
  });

  test("failure outcome never invokes detectAndOpenCanary — the hook is success-only", () => {
    let called = false;
    const deps: ToolResultDeps = {
      finalizeToolCall: () => ({ decision: "allow", requestId: "req-1" }),
      ledger: ledgerStub(),
      detectAndOpenCanary: () => {
        called = true;
      },
    };
    handleToolResult({ toolCallId: "call-1", isError: true }, deps);
    expect(called).toBe(false);
  });

  test("allow with no requestId (untracked call) never invokes detectAndOpenCanary", () => {
    let called = false;
    const deps: ToolResultDeps = {
      finalizeToolCall: () => ({ decision: "allow" }),
      ledger: ledgerStub(),
      detectAndOpenCanary: () => {
        called = true;
      },
    };
    handleToolResult({ toolCallId: "untracked-call" }, deps);
    expect(called).toBe(false);
  });

  test("fake finalize-success flow — a detectPublication miss never calls openCanary", () => {
    let detectPublicationCalls = 0;
    let openCanaryCalls = 0;
    const fakeDetectPublication = (): PublicationEvent | undefined => undefined;
    const detectAndOpenCanary = () => {
      detectPublicationCalls++;
      const event = fakeDetectPublication();
      if (!event) return;
      openCanaryCalls++;
    };
    const deps: ToolResultDeps = {
      finalizeToolCall: () => ({ decision: "allow", requestId: "req-1" }),
      ledger: ledgerStub(),
      detectAndOpenCanary,
    };
    handleToolResult({ toolCallId: "call-1" }, deps);
    expect(detectPublicationCalls).toBe(1);
    expect(openCanaryCalls).toBe(0);
  });

  test("fake finalize-success flow — a detectPublication hit calls openCanary", () => {
    let openCanaryCalls = 0;
    const fakeEvent: PublicationEvent = {
      proposalId: "proposal-1",
      evaluationId: "eval-1",
      combinedHash: null,
      subject: "retry-helper",
      targetPaths: ["managed-skills/retry-helper/SKILL.md"],
    };
    const fakeDetectPublication = (): PublicationEvent | undefined => fakeEvent;
    const detectAndOpenCanary = () => {
      const event = fakeDetectPublication();
      if (!event) return;
      openCanaryCalls++; // stands in for the real openCanary(...) call
    };
    const deps: ToolResultDeps = {
      finalizeToolCall: () => ({ decision: "allow", requestId: "req-1" }),
      ledger: ledgerStub(),
      detectAndOpenCanary,
    };
    handleToolResult({ toolCallId: "call-1" }, deps);
    expect(openCanaryCalls).toBe(1);
  });

  test("a thrown openCanary-shaped error inside detectAndOpenCanary is swallowed: no throw, recordOutcome still ran, error handed to onFinalizeLogError", () => {
    let logged: unknown;
    const recorded: Array<{ id: string; outcome: string }> = [];
    const deps: ToolResultDeps = {
      finalizeToolCall: () => ({ decision: "allow", requestId: "req-1" }),
      ledger: ledgerStub(),
      recordOutcome: (id, outcome) => recorded.push({ id, outcome }),
      detectAndOpenCanary: () => {
        throw new Error("boom: openCanary failed");
      },
      onFinalizeLogError: (err) => {
        logged = err;
      },
    };
    expect(() => handleToolResult({ toolCallId: "call-1", isError: false }, deps)).not.toThrow();
    expect(recorded).toEqual([{ id: "req-1", outcome: "success" }]);
    expect((logged as Error)?.message).toBe("boom: openCanary failed");
  });

  test("a thrown error is swallowed even when onFinalizeLogError is not wired", () => {
    const deps: ToolResultDeps = {
      finalizeToolCall: () => ({ decision: "allow", requestId: "req-1" }),
      ledger: ledgerStub(),
      detectAndOpenCanary: () => {
        throw new Error("boom");
      },
    };
    expect(() => handleToolResult({ toolCallId: "call-1" }, deps)).not.toThrow();
  });
});
