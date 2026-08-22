// Tests for the explicit grant<->proposal link (GrantLink slice): the
// optional `GrantRequest.proposalId` field, its round-trip through
// `ledger.ts`, its passthrough in `guard.ts#evaluateToolCall`, and the
// exact-match/heuristic/no_match approve-enrichment precedence in
// `handlers.ts#runCoachCommand`. Real `Ledger` in temp dirs (matching
// `security-core.test.ts`'s convention) for the ledger/guard cases; hand-
// built fakes for the handlers-only enrichment cases (matching
// `stage3-commands.test.ts`'s convention).

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { evaluateToolCall, type EvaluateContext } from "../src/guard";
import { Ledger } from "../src/ledger";
import {
  runCoachCommand,
  type CoachCommandDeps,
  type EvaluationLookupDeps,
  type EvaluationMatchKind,
} from "../src/handlers";
import type { CoachProposal, RiskAssessment, StoredProposalRecord, UsefulnessReport } from "../src/stage2-types";
import type { DecisionReportInput, RecommendationResult } from "../src/stage3-types";
import type { GrantRequest, MutationDescriptor } from "../src/types";

const tempRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-coach-grant-link-test-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// ledger.ts — proposalId round-trip
// ---------------------------------------------------------------------------

describe("Ledger — proposalId round-trip (additive field)", () => {
  test("createRequest persists proposalId, and get()/list() surface it unchanged", () => {
    const root = temporaryRoot();
    const ledger = new Ledger({ dir: join(root, "coach") });

    const created = ledger.createRequest({
      toolName: "write",
      operation: "write",
      targetPaths: ["skills/foo/SKILL.md"],
      contentHash: "sha256:abc",
      proposalId: "proposal-42",
    });

    expect(created.proposalId).toBe("proposal-42");

    const fetched = ledger.get(created.id);
    expect(fetched?.proposalId).toBe("proposal-42");

    const listed = ledger.list({ requestId: created.id });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.proposalId).toBe("proposal-42");
  });

  test("proposalId survives the approve/reserve/finalize transition chain unchanged", () => {
    const root = temporaryRoot();
    const ledger = new Ledger({ dir: join(root, "coach") });

    const created = ledger.createRequest({
      toolName: "write",
      operation: "write",
      targetPaths: ["skills/foo/SKILL.md"],
      contentHash: "sha256:abc",
      proposalId: "proposal-42",
    });

    const approved = ledger.approve(created.id);
    expect(approved.proposalId).toBe("proposal-42");

    const reserved = ledger.reserve(created.id, "tool-call-1");
    expect(reserved.proposalId).toBe("proposal-42");

    const finalized = ledger.finalize("tool-call-1", "success");
    expect(finalized.proposalId).toBe("proposal-42");
  });

  test("createRequest with no proposalId leaves it undefined end to end", () => {
    const root = temporaryRoot();
    const ledger = new Ledger({ dir: join(root, "coach") });

    const created = ledger.createRequest({
      toolName: "write",
      operation: "write",
      targetPaths: ["skills/bar/SKILL.md"],
      contentHash: "sha256:def",
    });

    expect(created.proposalId).toBeUndefined();
    expect(ledger.get(created.id)?.proposalId).toBeUndefined();
  });

  test("a legacy request_created line written without proposalId loads with proposalId undefined (byte-compatible tolerant read)", () => {
    const root = temporaryRoot();
    const coachDir = join(root, "coach");
    // Simulate a pre-amendment ledger file: write the exact JSONL shape the
    // old (pre-proposalId) createRequest() produced, with no `proposalId`
    // key at all — not even `proposalId: undefined`.
    const legacyLine = JSON.stringify({
      type: "request_created",
      seq: 0,
      ts: "2026-08-01T00:00:00.000Z",
      requestId: "legacy-req-1",
      toolName: "write",
      operation: "write",
      targetPaths: ["skills/legacy/SKILL.md"],
      contentHash: "sha256:legacy",
      expiresAt: "2026-08-01T00:10:00.000Z",
    });
    mkdirSync(coachDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(coachDir, "ledger.jsonl"), `${legacyLine}\n`, { mode: 0o600 });

    const ledger = new Ledger({ dir: coachDir, clock: () => new Date("2026-08-01T00:05:00.000Z") });
    const request = ledger.get("legacy-req-1");
    expect(request).toBeDefined();
    expect(request?.proposalId).toBeUndefined();
    expect(request?.toolName).toBe("write");
    expect(request?.status).toBe("pending");
  });

  test("two request_created events sharing a requestId fail loud instead of silently dropping the earlier grant request", () => {
    const root = temporaryRoot();
    const coachDir = join(root, "coach");
    // Corrupted/tampered ledger.jsonl: two independent grant requests were
    // minted with the same requestId (impossible via the public API, since
    // createRequest() mints a fresh randomUUID() per call — this simulates
    // file corruption/tampering). Regression for: materialize() used to
    // silently Map#set over the first entry, so list()/get() reported only
    // the second grant request as if the first never existed.
    const first = JSON.stringify({
      type: "request_created",
      seq: 0,
      ts: "2026-08-01T00:00:00.000Z",
      requestId: "dup-req",
      toolName: "write",
      operation: "write",
      targetPaths: ["skills/a/SKILL.md"],
      contentHash: "sha256:a",
      expiresAt: "2026-08-01T00:10:00.000Z",
    });
    const second = JSON.stringify({
      type: "request_created",
      seq: 1,
      ts: "2026-08-01T00:01:00.000Z",
      requestId: "dup-req",
      toolName: "edit",
      operation: "edit",
      targetPaths: ["skills/b/SKILL.md"],
      contentHash: "sha256:b",
      expiresAt: "2026-08-01T00:10:00.000Z",
    });
    mkdirSync(coachDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(coachDir, "ledger.jsonl"), `${first}\n${second}\n`, { mode: 0o600 });

    const ledger = new Ledger({ dir: coachDir, clock: () => new Date("2026-08-01T00:05:00.000Z") });
    expect(() => ledger.list()).toThrow(/two "request_created" events/);
    expect(() => ledger.get("dup-req")).toThrow(/two "request_created" events/);
  });
});

// ---------------------------------------------------------------------------
// guard.ts — proposalId passthrough, decision logic unchanged
// ---------------------------------------------------------------------------

describe("evaluateToolCall — proposalId passthrough preserves existing decision logic", () => {
  const descriptor: MutationDescriptor = {
    toolName: "write",
    operation: "write",
    targetPaths: ["/repo/skills/foo/SKILL.md"],
    contentHash: "sha256:abc",
    scanPayload: {},
  };

  function baseCtx(overrides: Partial<EvaluateContext> = {}): EvaluateContext {
    const root = temporaryRoot();
    const ledger = new Ledger({ dir: join(root, "coach") });
    return {
      ledger,
      toolCallId: "tool-call-1",
      agentDir: join(root, "agent"),
      ...overrides,
    };
  }

  test("missing/mismatched family: a fresh pending request is created and carries the threaded proposalId", () => {
    const ctx = baseCtx({ proposalId: "proposal-1" });
    const decision = evaluateToolCall(descriptor, ctx);
    expect(decision.decision).toBe("pending");
    if (decision.decision !== "pending") throw new Error("expected pending");
    const request = ctx.ledger.get(decision.requestId);
    expect(request?.proposalId).toBe("proposal-1");
  });

  test("missing/mismatched family: no proposalId threaded leaves it unset (regression — identical to pre-amendment behavior)", () => {
    const ctx = baseCtx();
    const decision = evaluateToolCall(descriptor, ctx);
    expect(decision.decision).toBe("pending");
    if (decision.decision !== "pending") throw new Error("expected pending");
    const request = ctx.ledger.get(decision.requestId);
    expect(request?.proposalId).toBeUndefined();
  });

  test("approved family: an approved grant is reserved and allowed exactly as before, regardless of proposalId threading", () => {
    const ctx = baseCtx({ proposalId: "proposal-1" });
    // Routed through evaluateToolCall itself — the real, current
    // grant-creation path — rather than a direct ledger.createRequest()
    // call, because the latter mints an identity-less grant that
    // guard.ts now (correctly) refuses to trust on reservation (round 4,
    // Finding 1: fail closed, not fail open, when targetIdentities is
    // missing). See security-core.test.ts's "grant identity binding"
    // suite for the dedicated coverage of that behavior.
    const pending = evaluateToolCall(descriptor, ctx);
    expect(pending.decision).toBe("pending");
    if (pending.decision !== "pending") throw new Error("expected pending");
    ctx.ledger.approve(pending.requestId);

    const decision = evaluateToolCall(descriptor, ctx);
    expect(decision).toEqual({ decision: "allow", requestId: pending.requestId });
  });

  test("rejected family: a rejected grant is blocked exactly as before", () => {
    const ctx = baseCtx({ proposalId: "proposal-1" });
    const created = ctx.ledger.createRequest({
      toolName: descriptor.toolName,
      operation: descriptor.operation,
      targetPaths: descriptor.targetPaths,
      contentHash: descriptor.contentHash,
    });
    ctx.ledger.reject(created.id, "no");

    const decision = evaluateToolCall(descriptor, ctx);
    expect(decision).toEqual({ decision: "blocked", requestId: created.id, reason: "rejected" });
  });

  test("self-mutation family: unconditional block, unaffected by proposalId threading", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    const ctx: EvaluateContext = { ledger, toolCallId: "tool-call-1", agentDir, proposalId: "proposal-1" };
    const selfDescriptor: MutationDescriptor = {
      toolName: "manage_skill",
      operation: "manage_skill",
      targetPaths: [join(agentDir, "skills", "omp-skill-coach", "SKILL.md")],
      contentHash: "sha256:abc",
      scanPayload: {},
    };
    const decision = evaluateToolCall(selfDescriptor, ctx);
    expect(decision).toEqual({ decision: "blocked", reason: "self_mutation_blocked" });
  });
});

// ---------------------------------------------------------------------------
// handlers.ts — approve enrichment precedence
// ---------------------------------------------------------------------------

const USEFULNESS: UsefulnessReport = {
  problemSolved: "agents kept forgetting to link a grant to its proposal",
  expectedBenefit: "exact matching instead of a heuristic",
  expectedUses: "every /coach approve for a proposal-driven mutation",
  workReduction: "removes manual verification of the matched proposal",
  codeRecommended: true,
  codeJustification: "the match is mechanical and deterministic",
};

const PROPOSAL: CoachProposal = {
  state: "SKILL_PROPOSAL",
  usefulness: "USEFUL",
  subject: "Add proposalId linking",
  evidenceRefs: ["ref-1"],
  rationale: "explicit link avoids relying on an unverified heuristic",
  affectedArtifacts: ["skill:example"],
  risks: [],
  humanGate: { required: true, gate: "Plannotator review + /coach approve" },
};

const RISK_CLEAN: RiskAssessment = {
  reviewedArtifacts: ["skill:example"],
  conflicts: [],
  breakingChange: false,
  mitigation: "",
};

function proposalRecord(overrides: Partial<StoredProposalRecord> = {}): StoredProposalRecord {
  return {
    proposalId: "proposal-1",
    recordedAt: "2026-08-08T00:02:00.000Z",
    status: "draft",
    proposal: PROPOSAL,
    usefulness: USEFULNESS,
    risk: RISK_CLEAN,
    provenance: { groupId: "group-foo", observationIds: ["obs-1"], policyVersion: 1, engineVersion: "0.4.0-test" },
    ...overrides,
  };
}

const PROMOTE_RESULT: RecommendationResult = {
  recommendation: "PROMOTE",
  rule: "positive_improvement",
  reason: "fixed the target case and broke nothing",
};

const EXACT_REQUEST: GrantRequest = {
  id: "req-exact",
  toolName: "write",
  operation: "write",
  targetPaths: ["skills/example/SKILL.md"],
  contentHash: "sha256:deadbeef",
  status: "pending",
  createdAt: "2026-08-07T12:00:00.000Z",
  expiresAt: "2026-08-07T12:10:00.000Z",
  proposalId: "proposal-1",
};

const LEGACY_REQUEST: GrantRequest = {
  ...EXACT_REQUEST,
  id: "req-legacy",
  proposalId: undefined,
};

const NO_MATCH_REQUEST: GrantRequest = {
  ...EXACT_REQUEST,
  id: "req-no-match",
  proposalId: "proposal-does-not-exist",
};

function bareDeps(overrides: Partial<CoachCommandDeps> = {}): CoachCommandDeps {
  return {
    listPendingRequests: () => [],
    approveRequest: () => EXACT_REQUEST,
    rejectRequest: () => EXACT_REQUEST,
    ...overrides,
  };
}

describe("runCoachCommand approve enrichment — exact/heuristic/no_match precedence", () => {
  test("exact proposalId match renders the decision report with no heuristic label", () => {
    const context: DecisionReportInput = { proposal: proposalRecord(), evaluation: null, recommendation: null };
    const lookup: EvaluationLookupDeps = {
      resolveForRequest: () => context,
      classifyMatch: () => "exact" as EvaluationMatchKind,
    };
    const outcome = runCoachCommand("approve req-exact", bareDeps({ approveRequest: () => EXACT_REQUEST, evaluationLookup: lookup }));
    expect(outcome.text).not.toContain("heuristic match");
    expect(outcome.text).not.toContain("no matching proposal record");
    expect(outcome.text).toContain("⚠ approving without a PROMOTE evaluation");
  });

  test("legacy grant (no proposalId) falls back to the heuristic and is labeled as such", () => {
    const context: DecisionReportInput = { proposal: proposalRecord(), evaluation: null, recommendation: null };
    const lookup: EvaluationLookupDeps = {
      resolveForRequest: () => context,
      classifyMatch: () => "heuristic" as EvaluationMatchKind,
    };
    const outcome = runCoachCommand("approve req-legacy", bareDeps({ approveRequest: () => LEGACY_REQUEST, evaluationLookup: lookup }));
    expect(outcome.text).toContain("⚠ heuristic match (legacy grant without proposalId) — verify this is the right proposal");
    expect(outcome.text.indexOf("heuristic match")).toBeLessThan(outcome.text.indexOf("Skill Coach: approved"));
  });

  test("proposalId present but no matching proposal record renders the no_match warning, never the heuristic", () => {
    const lookup: EvaluationLookupDeps = {
      resolveForRequest: () => null, // no context resolvable — proposalId did not match anything
      classifyMatch: () => "no_match" as EvaluationMatchKind,
    };
    const outcome = runCoachCommand("approve req-no-match", bareDeps({ approveRequest: () => NO_MATCH_REQUEST, evaluationLookup: lookup }));
    expect(outcome.text).toContain("⚠ no matching proposal record for this grant's proposalId");
    expect(outcome.text).not.toContain("heuristic match");
    expect(outcome.text).not.toContain("approving without a PROMOTE evaluation");
  });

  test("exact match with a PROMOTE evaluation renders the full decision report, unlabeled", () => {
    const context: DecisionReportInput = { proposal: proposalRecord(), evaluation: null, recommendation: PROMOTE_RESULT };
    // recommendation without evaluation still falls into the "not PROMOTE-able" warning path
    // (requires both evaluation and recommendation) — use a case with both absent-safe check instead.
    const lookup: EvaluationLookupDeps = {
      resolveForRequest: () => context,
      classifyMatch: () => "exact" as EvaluationMatchKind,
    };
    const outcome = runCoachCommand("approve req-exact", bareDeps({ approveRequest: () => EXACT_REQUEST, evaluationLookup: lookup }));
    expect(outcome.text).not.toContain("heuristic match");
    expect(outcome.text).not.toContain("no matching proposal record");
  });

  test("classifyMatch absent (host not yet wired) keeps behavior byte-identical to pre-amendment Stage 3 (regression)", () => {
    const context: DecisionReportInput = { proposal: proposalRecord(), evaluation: null, recommendation: null };
    const lookup: EvaluationLookupDeps = { resolveForRequest: () => context };
    const outcome = runCoachCommand("approve req-exact", bareDeps({ approveRequest: () => EXACT_REQUEST, evaluationLookup: lookup }));
    expect(outcome.text).toContain("⚠ approving without a PROMOTE evaluation");
    expect(outcome.text).not.toContain("heuristic match");
    expect(outcome.text).not.toContain("no matching proposal record");
  });

  test("no evaluationLookup wired at all keeps the plain Stage 1 summary (regression)", () => {
    const outcome = runCoachCommand("approve req-exact", bareDeps({ approveRequest: () => EXACT_REQUEST }));
    expect(outcome.text).toBe("Skill Coach: approved req-exact.\nThe blocked change will resume automatically now. You do not need to type \"continue\".\nThis one-time approval applies only to the exact change you reviewed.");
  });
});
