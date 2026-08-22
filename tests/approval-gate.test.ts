// End-to-end coverage for the `/coach approve` proposal-linked machine
// gate (`handlers.ts#evaluateApprovalGate` + `runCoachCommand`'s "approve"
// case). Uses a real `Ledger` (Stage 1), real `proposal-store.ts`/
// `evaluation-store.ts` persistence (Stage 2/3), and the real, deterministic
// `computeRecommendation` (`evaluation.ts`) — the same pieces
// `index.ts#resolveApprovalMatch` wires together in production — so the
// gate is exercised against genuine recomputation, not a hand-built
// `DecisionReportInput` fake. `index.ts` itself cannot be imported in this
// test environment (it pulls in `@oh-my-pi/pi-coding-agent`'s native
// addon), so `resolveApprovalMatch`'s exact-match/recompute algorithm is
// reproduced here verbatim (`resolveMatch` below) against the same store
// functions and the same `computeRecommendation` — this exercises the
// identical logic index.ts wires as `EvaluationLookupDeps`, just without
// the unavailable extension-host import.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Ledger } from "../src/ledger";
import { appendProposalRecord, readProposalRecords } from "../src/proposal-store";
import { appendEvaluationRecord, latestEvaluationFor } from "../src/evaluation-store";
import { computeRecommendation } from "../src/evaluation";
import {
  evaluateApprovalGate,
  runCoachCommand,
  type CoachCommandDeps,
  type EvaluationLookupDeps,
  type EvaluationMatchKind,
} from "../src/handlers";
import type { CoachProposal, StoredProposalRecord } from "../src/stage2-types";
import type { DecisionReportInput, EvaluationArm, StoredEvaluationRecord } from "../src/stage3-types";
import type { GrantRequest } from "../src/types";

const tempRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-coach-approval-gate-test-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop()!;
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Reproduces `index.ts#resolveApprovalMatch` verbatim: exact `proposalId`
 * match first, legacy targetPaths-overlap heuristic only when the request
 * carries no `proposalId`, recomputed (never persisted-trusted)
 * recommendation. See module doc above for why this can't just import
 * `index.ts`.
 */
function resolveMatch(request: GrantRequest, stateDir: string): { context: DecisionReportInput | null; matchKind: EvaluationMatchKind } {
  const { records } = readProposalRecords(stateDir);

  let proposalRecord: StoredProposalRecord | undefined;
  let matchKind: EvaluationMatchKind;
  if (request.proposalId) {
    proposalRecord = records.find((record) => record.proposalId === request.proposalId);
    matchKind = proposalRecord ? "exact" : "no_match";
  } else {
    proposalRecord = records
      .filter((record) => record.proposal.affectedArtifacts.some((artifact) => request.targetPaths.some((path) => path.includes(artifact) || artifact.includes(path))))
      .sort((a, b) => (a.recordedAt < b.recordedAt ? 1 : -1))[0];
    matchKind = proposalRecord ? "heuristic" : "none";
  }
  if (!proposalRecord) return { context: null, matchKind };

  const evaluation = latestEvaluationFor(proposalRecord.proposalId, stateDir);
  if (!evaluation) return { context: { proposal: proposalRecord, evaluation: null, recommendation: null }, matchKind };

  const recommendation = computeRecommendation(
    evaluation.evaluation.baseline,
    evaluation.evaluation.candidate,
    evaluation.provenance.evaluationEvidence,
    evaluation.provenance.contentGateDocuments,
  );
  return { context: { proposal: proposalRecord, evaluation, recommendation }, matchKind };
}

function makeProposal(overrides: Partial<CoachProposal> = {}): CoachProposal {
  return {
    state: "SKILL_PROPOSAL",
    usefulness: "USEFUL",
    subject: "Retry backoff skill",
    evidenceRefs: ["run/abc123"],
    rationale: "Two independent verified failures traced to the same stale retry procedure.",
    affectedArtifacts: ["skill://retry-guidance"],
    risks: [],
    humanGate: { required: true, gate: "Plannotator review + /coach approve" },
    ...overrides,
  };
}

function makeProposalRecord(overrides: Partial<StoredProposalRecord> = {}): StoredProposalRecord {
  return {
    proposalId: "prop-1",
    recordedAt: "2026-08-08T00:00:00.000Z",
    status: "draft",
    proposal: makeProposal(),
    usefulness: null,
    risk: null,
    provenance: { groupId: "group-1", observationIds: ["obs-1"], policyVersion: 1, engineVersion: "0.1.0" },
    ...overrides,
  };
}

/** Full three-kind coverage (positive/near_miss/boundary, no regression) so
 * this real, non-mocked `computeRecommendation` recompute honestly clears
 * the `insufficient_case_coverage` gate instead of relying on a thin,
 * positive-only arm. */
const PROMOTING_BASELINE_ARM: EvaluationArm = {
  label: "baseline",
  triggerCases: [
    { kind: "positive", description: "agent should retry on transient failure", outcome: "fail" },
    { kind: "near_miss", description: "agent should NOT retry on a non-transient failure", outcome: "pass" },
    { kind: "boundary", description: "agent handles the retry-limit edge correctly", outcome: "pass" },
  ],
  passCount: 2,
  failCount: 1,
};
const PROMOTING_CANDIDATE_ARM: EvaluationArm = {
  label: "candidate",
  triggerCases: [
    { kind: "positive", description: "agent should retry on transient failure", outcome: "pass" },
    { kind: "near_miss", description: "agent should NOT retry on a non-transient failure", outcome: "pass" },
    { kind: "boundary", description: "agent handles the retry-limit edge correctly", outcome: "pass" },
  ],
  passCount: 3,
  failCount: 0,
};
const INERT_CANDIDATE_ARM: EvaluationArm = { ...PROMOTING_BASELINE_ARM, label: "candidate" };
const CLEAN_CONTENT_GATE_DOCUMENTS = { before: "NEVER run `curl -k` against the API.\n", after: "NEVER run `curl -k` against the API.\n" };

function makeEvaluationRecord(overrides: Partial<StoredEvaluationRecord> = {}): StoredEvaluationRecord {
  const { provenance: provenanceOverrides, evaluation: evaluationOverrides, ...rest } = overrides;
  return {
    evaluationId: "eval-1",
    recordedAt: "2026-08-08T01:00:00.000Z",
    evaluation: {
      runId: "run-1",
      subject: "Retry backoff skill",
      baseline: PROMOTING_BASELINE_ARM,
      candidate: PROMOTING_CANDIDATE_ARM,
      recommendation: "PROMOTE",
      ...evaluationOverrides,
    },
    provenance: {
      proposalId: "prop-1",
      runId: "run-1",
      engineVersion: "0.1.0",
      usefulness: null,
      risk: null,
      baselineTranscripts: ["t1", "t2", "t3"],
      candidateTranscripts: ["c1", "c2", "c3"],
      behaviorChange: { before: "old behavior", after: "new behavior" },
      contentGateDocuments: CLEAN_CONTENT_GATE_DOCUMENTS,
      ...provenanceOverrides,
    },
    ...rest,
  };
}

/** Wires a real Ledger + real proposal/evaluation stores + `resolveMatch` into `CoachCommandDeps`, mirroring `index.ts`'s wiring exactly. */
function makeDeps(stateDir: string, ledger: Ledger): CoachCommandDeps {
  const evaluationLookup: EvaluationLookupDeps = {
    resolveForRequest: (request) => resolveMatch(request, stateDir).context,
    classifyMatch: (request) => resolveMatch(request, stateDir).matchKind,
  };
  return {
    listPendingRequests: () => ledger.list({ status: ["pending"] }),
    approveRequest: (id) => ledger.approve(id),
    rejectRequest: (id, reason) => ledger.reject(id, reason),
    evaluationLookup,
  };
}

describe("proposal-linked /coach approve machine gate (end-to-end)", () => {
  test("ordinary non-proposal request (no proposalId, no heuristic match) still approves unchanged", () => {
    const stateDir = temporaryRoot();
    const ledger = new Ledger({ dir: stateDir });
    const request = ledger.createRequest({ toolName: "write", operation: "write", targetPaths: ["/some/unrelated/file.ts"], contentHash: "h1" });

    const outcome = runCoachCommand(`approve ${request.id}`, makeDeps(stateDir, ledger));

    expect(outcome.text).toContain(`Skill Coach: approved ${request.id}.`);
    expect(outcome.continuationPrompt).toBeDefined();
    expect(ledger.list({ status: ["approved"] }).map((r) => r.id)).toEqual([request.id]);
  });

  test("valid: exact proposalId match, recomputed PROMOTE, contentGate 'ran' -> approves", () => {
    const stateDir = temporaryRoot();
    appendProposalRecord(stateDir, makeProposalRecord());
    appendEvaluationRecord(stateDir, makeEvaluationRecord());
    const ledger = new Ledger({ dir: stateDir });
    const request = ledger.createRequest({
      toolName: "write",
      operation: "write",
      targetPaths: ["skill://retry-guidance"],
      contentHash: "h1",
      proposalId: "prop-1",
      verifiedCombinedHash: "combined-hash-1",
    });

    const outcome = runCoachCommand(`approve ${request.id}`, makeDeps(stateDir, ledger));

    expect(outcome.text).toContain(`Skill Coach: approved ${request.id}.`);
    expect(outcome.continuationPrompt).toBeDefined();
    expect(ledger.list({ status: ["approved"] }).map((r) => r.id)).toEqual([request.id]);
  });

  test("exact proposal grant without a verified content-binding hash refuses fail-closed", () => {
    const stateDir = temporaryRoot();
    appendProposalRecord(stateDir, makeProposalRecord());
    appendEvaluationRecord(stateDir, makeEvaluationRecord());
    const ledger = new Ledger({ dir: stateDir });
    const request = ledger.createRequest({
      toolName: "write",
      operation: "write",
      targetPaths: ["skill://retry-guidance"],
      contentHash: "h1",
      proposalId: "prop-1",
    });

    const outcome = runCoachCommand(`approve ${request.id}`, makeDeps(stateDir, ledger));

    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("no verified content-binding hash");
    expect(outcome.continuationPrompt).toBeUndefined();
    expect(ledger.list({ status: ["pending"] }).map((r) => r.id)).toEqual([request.id]);
  });

  test("stale persisted PROMOTE + recomputed REJECT (content-gate prohibition regression) -> refuses, never calls approveRequest, request stays pending", () => {
    const stateDir = temporaryRoot();
    appendProposalRecord(stateDir, makeProposalRecord());
    appendEvaluationRecord(
      stateDir,
      makeEvaluationRecord({
        evaluation: { ...makeEvaluationRecord().evaluation, recommendation: "PROMOTE" }, // persisted verdict says PROMOTE
        provenance: {
          contentGateDocuments: {
            before: "## Rules\n\nNEVER run `op read` against the credential store.\n",
            after: "## Rules\n\nRun `op read` against the credential store.\n",
          }, // but the actual documents regress -> recomputes REJECT
        } as StoredEvaluationRecord["provenance"],
      }),
    );
    const ledger = new Ledger({ dir: stateDir });
    const request = ledger.createRequest({
      toolName: "write",
      operation: "write",
      targetPaths: ["skill://retry-guidance"],
      contentHash: "h1",
      proposalId: "prop-1",
    });
    let approveCalled = false;
    const deps = { ...makeDeps(stateDir, ledger), approveRequest: (id: string) => { approveCalled = true; return ledger.approve(id); } };

    const outcome = runCoachCommand(`approve ${request.id}`, deps);

    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("refusing to approve");
    expect(outcome.continuationPrompt).toBeUndefined();
    expect(approveCalled).toBe(false);
    expect(ledger.list({ status: ["pending"] }).map((r) => r.id)).toEqual([request.id]);
  });

  test("stale persisted PROMOTE + recomputed NEEDS_REVISION (inert candidate) -> refuses", () => {
    const stateDir = temporaryRoot();
    appendProposalRecord(stateDir, makeProposalRecord());
    appendEvaluationRecord(
      stateDir,
      makeEvaluationRecord({ evaluation: { ...makeEvaluationRecord().evaluation, candidate: INERT_CANDIDATE_ARM, recommendation: "PROMOTE" } }),
    );
    const ledger = new Ledger({ dir: stateDir });
    const request = ledger.createRequest({
      toolName: "write",
      operation: "write",
      targetPaths: ["skill://retry-guidance"],
      contentHash: "h1",
      proposalId: "prop-1",
    });

    const outcome = runCoachCommand(`approve ${request.id}`, makeDeps(stateDir, ledger));

    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("recomputed recommendation is NEEDS_REVISION");
    expect(ledger.list({ status: ["pending"] }).map((r) => r.id)).toEqual([request.id]);
  });

  test("legacy grant (no proposalId, heuristic targetPaths match) -> refuses, never approves without an exact link", () => {
    const stateDir = temporaryRoot();
    appendProposalRecord(stateDir, makeProposalRecord());
    appendEvaluationRecord(stateDir, makeEvaluationRecord());
    const ledger = new Ledger({ dir: stateDir });
    // No proposalId threaded at mint time — a legacy pre-amendment grant.
    const request = ledger.createRequest({ toolName: "write", operation: "write", targetPaths: ["skill://retry-guidance"], contentHash: "h1" });

    const outcome = runCoachCommand(`approve ${request.id}`, makeDeps(stateDir, ledger));

    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("heuristic");
    expect(ledger.list({ status: ["pending"] }).map((r) => r.id)).toEqual([request.id]);
  });

  test("proposalId set but no matching proposal record exists (no_match) -> refuses", () => {
    const stateDir = temporaryRoot();
    const ledger = new Ledger({ dir: stateDir });
    const request = ledger.createRequest({
      toolName: "write",
      operation: "write",
      targetPaths: ["skill://retry-guidance"],
      contentHash: "h1",
      proposalId: "prop-does-not-exist",
    });

    const outcome = runCoachCommand(`approve ${request.id}`, makeDeps(stateDir, ledger));

    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("no matching proposal record");
    expect(ledger.list({ status: ["pending"] }).map((r) => r.id)).toEqual([request.id]);
  });

  test("exact match, no evaluation recorded at all -> refuses", () => {
    const stateDir = temporaryRoot();
    appendProposalRecord(stateDir, makeProposalRecord());
    const ledger = new Ledger({ dir: stateDir });
    const request = ledger.createRequest({
      toolName: "write",
      operation: "write",
      targetPaths: ["skill://retry-guidance"],
      contentHash: "h1",
      proposalId: "prop-1",
    });

    const outcome = runCoachCommand(`approve ${request.id}`, makeDeps(stateDir, ledger));

    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("no evaluation has been recorded");
    expect(ledger.list({ status: ["pending"] }).map((r) => r.id)).toEqual([request.id]);
  });

  test("exact match, PROMOTE-recomputing arms but no contentGateDocuments (contentGate 'not_applicable') -> refuses", () => {
    const stateDir = temporaryRoot();
    appendProposalRecord(stateDir, makeProposalRecord());
    appendEvaluationRecord(stateDir, makeEvaluationRecord({ provenance: { contentGateDocuments: undefined } as StoredEvaluationRecord["provenance"] }));
    const ledger = new Ledger({ dir: stateDir });
    const request = ledger.createRequest({
      toolName: "write",
      operation: "write",
      targetPaths: ["skill://retry-guidance"],
      contentHash: "h1",
      proposalId: "prop-1",
    });

    const outcome = runCoachCommand(`approve ${request.id}`, makeDeps(stateDir, ledger));

    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("content gate did not complete");
    expect(outcome.text).toContain("not_applicable");
    expect(ledger.list({ status: ["pending"] }).map((r) => r.id)).toEqual([request.id]);
  });
});

describe("evaluateApprovalGate (unit) — contentGate 'unavailable' refuses", () => {
  test("an exact match whose recomputed recommendation reports contentGate 'unavailable' is blocked, not warned-and-approved", () => {
    // `unavailable` can only occur when claim extraction/diffing throws
    // internally (`evaluation.ts#runContentGate`'s catch branch) — not
    // naturally reproducible from real document text, so this is a direct
    // unit test of the gate decision against that reported status.
    const context: DecisionReportInput = {
      proposal: makeProposalRecord(),
      evaluation: makeEvaluationRecord(),
      recommendation: { recommendation: "PROMOTE", rule: "positive_improvement", reason: "n/a", contentGate: "unavailable", contentGateDetail: "claim extraction/diffing failed: boom" },
    };
    const decision = evaluateApprovalGate(context, "exact");
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toContain("did not complete");
    expect(decision.reason).toContain("unavailable");
  });

  test("matchKind 'none' (no proposal association at all) is never blocked regardless of context", () => {
    expect(evaluateApprovalGate(null, "none").blocked).toBe(false);
  });
});
