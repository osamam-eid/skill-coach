import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CANARIES_FILE_NAME,
  CanaryStoreError,
  RETENTION_MAX_RECORDS,
  appendCanaryLine,
  detectPublication,
  openCanary,
  readCanaryLines,
} from "../src/publication";
import { recordCanaryUse } from "../src/canary";
import { scanSecrets } from "../src/secret-scan";
import type { CoachProposal } from "../src/types";
import type { EvaluationArm } from "../src/stage3-types";
import type {
  CanaryOpenedLine,
  CanaryPolicy,
  CanaryUseLine,
  FinalizedGrant,
  StoredEvaluationRecord,
  StoredProposalRecord,
} from "../src/stage4-types";

const tempRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-publication-test-"));
  tempRoots.push(root);
  return realpathSync(root);
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function fixedDeps(idPrefix = "id") {
  let counter = 0;
  return {
    newId: () => `${idPrefix}-${++counter}`,
    now: () => new Date("2026-08-08T12:00:00.000Z"),
  };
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

/** Trigger-case arms that `computeRecommendation` genuinely recomputes to
 * PROMOTE (rule `positive_improvement`): the positive case fails in
 * baseline and passes in candidate, with near_miss/boundary coverage that
 * passes cleanly in both arms (no regression) — full three-kind coverage,
 * so this real recompute honestly clears the `insufficient_case_coverage`
 * gate rather than relying on a thin, positive-only arm. Fixture default —
 * most tests want a grant that actually clears the recompute, not one
 * whose persisted `evaluation.recommendation` field merely claims to. */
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
/** Candidate arm identical to `PROMOTING_BASELINE_ARM` — the candidate
 * changed nothing, so `computeRecommendation` recomputes NEEDS_REVISION
 * (rule `inert_candidate`) regardless of what a stale persisted
 * `evaluation.recommendation` field claims. */
const INERT_CANDIDATE_ARM: EvaluationArm = { ...PROMOTING_BASELINE_ARM, label: "candidate" };
/** Before/after documents with no claim regression — content gate runs and reports "ran" cleanly. */
const CLEAN_CONTENT_GATE_DOCUMENTS = { before: "NEVER run `curl -k` against the API.\n", after: "NEVER run `curl -k` against the API.\n" };
/** Before/after documents where the candidate silently deletes a NEVER-prohibition — content gate REJECTs with `prohibition_regression`, outranking every trigger-case rule. */
const REGRESSING_CONTENT_GATE_DOCUMENTS = {
  before: "## Rules\n\nNEVER run `op read` against the credential store.\n",
  after: "## Rules\n\nRun `op read` against the credential store.\n",
};

function makeEvaluationRecord(overrides: Partial<StoredEvaluationRecord> = {}): StoredEvaluationRecord {
  return {
    evaluationId: "eval-1",
    recordedAt: "2026-08-08T01:00:00.000Z",
    evaluation: {
      runId: "run-1",
      subject: "Retry backoff skill",
      baseline: PROMOTING_BASELINE_ARM,
      candidate: PROMOTING_CANDIDATE_ARM,
      recommendation: "PROMOTE",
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
    },
    ...overrides,
  };
}

function makeGrant(overrides: Partial<FinalizedGrant["request"]> = {}): FinalizedGrant {
  return {
    request: {
      id: "grant-1",
      toolName: "write",
      operation: "write",
      targetPaths: ["skill://retry-guidance"],
      contentHash: "hash-1",
      status: "consumed",
      createdAt: "2026-08-08T00:00:00.000Z",
      expiresAt: "2026-08-09T00:00:00.000Z",
      finalizedAt: "2026-08-08T02:00:00.000Z",
      outcome: "success",
      verifiedCombinedHash: "combined-hash-1",
      proposalId: "prop-1",
      ...overrides,
    },
    finalizedAt: "2026-08-08T02:00:00.000Z",
  };
}

const POLICY: CanaryPolicy = { canaryQualifyingUses: 3 };

describe("detectPublication", () => {
  test("happy path: emits an exact PublicationEvent", () => {
    const grant = makeGrant();
    const proposals = [makeProposalRecord()];
    const evaluations = [makeEvaluationRecord()];

    const event = detectPublication(grant, proposals, evaluations);
    expect(event).toEqual({
      proposalId: "prop-1",
      evaluationId: "eval-1",
      combinedHash: "combined-hash-1",
      subject: "Retry backoff skill",
      targetPaths: ["skill://retry-guidance"],
    });
  });

  test("missing proposalId on the grant -> undefined", () => {
    const grant = makeGrant({ proposalId: undefined });
    const event = detectPublication(grant, [makeProposalRecord()], [makeEvaluationRecord()]);
    expect(event).toBeUndefined();
  });

  test("no proposal record at all for the proposalId -> undefined", () => {
    const grant = makeGrant();
    const event = detectPublication(grant, [], [makeEvaluationRecord()]);
    expect(event).toBeUndefined();
  });

  test("proposal has been superseded (latest record status != draft) -> undefined", () => {
    const grant = makeGrant();
    const proposals = [
      makeProposalRecord({ recordedAt: "2026-08-08T00:00:00.000Z", status: "draft" }),
      makeProposalRecord({ recordedAt: "2026-08-08T00:30:00.000Z", status: "superseded", supersededBy: "prop-2" }),
    ];
    const event = detectPublication(grant, proposals, [makeEvaluationRecord()]);
    expect(event).toBeUndefined();
  });

  test("no evaluation recorded for the proposalId -> undefined", () => {
    const grant = makeGrant();
    const event = detectPublication(grant, [makeProposalRecord()], []);
    expect(event).toBeUndefined();
  });

  test("latest evaluation's RECOMPUTED recommendation is not PROMOTE -> undefined, even though its persisted evaluation.recommendation field says PROMOTE (stale/hand-edited-record safe)", () => {
    const grant = makeGrant();
    const evaluations = [
      makeEvaluationRecord({
        evaluationId: "eval-1",
        recordedAt: "2026-08-08T01:00:00.000Z",
      }),
      makeEvaluationRecord({
        evaluationId: "eval-2",
        recordedAt: "2026-08-08T01:30:00.000Z",
        // The candidate arm is identical to the baseline arm (inert —
        // recomputes NEEDS_REVISION), but the persisted `recommendation`
        // field is left at the fixture default "PROMOTE". A recompute-only
        // implementation must ignore that stale field.
        evaluation: { ...makeEvaluationRecord().evaluation, candidate: INERT_CANDIDATE_ARM, recommendation: "PROMOTE" },
      }),
    ];
    const event = detectPublication(grant, [makeProposalRecord()], evaluations);
    expect(event).toBeUndefined();
  });

  test("stale persisted PROMOTE cannot mask a RECOMPUTED REJECT (content-gate prohibition regression) -> undefined", () => {
    const grant = makeGrant();
    const evaluations = [
      makeEvaluationRecord({
        evaluationId: "eval-stale-promote",
        recordedAt: "2026-08-08T01:00:00.000Z",
        evaluation: { ...makeEvaluationRecord().evaluation, recommendation: "PROMOTE" },
        provenance: { ...makeEvaluationRecord().provenance, contentGateDocuments: REGRESSING_CONTENT_GATE_DOCUMENTS },
      }),
    ];
    expect(detectPublication(grant, [makeProposalRecord()], evaluations)).toBeUndefined();
  });

  test("a completed content gate is required: no contentGateDocuments (contentGate 'not_applicable') refuses even with PROMOTE-recomputing trigger cases", () => {
    const grant = makeGrant();
    const evaluations = [makeEvaluationRecord({ provenance: { ...makeEvaluationRecord().provenance, contentGateDocuments: undefined } })];
    expect(detectPublication(grant, [makeProposalRecord()], evaluations)).toBeUndefined();
  });

  test("an earlier PROMOTE evaluation does not count once superseded by a later, recomputed non-PROMOTE evaluation", () => {
    const grant = makeGrant();
    const evaluations = [
      makeEvaluationRecord({
        evaluationId: "eval-old-promote",
        recordedAt: "2026-08-08T01:00:00.000Z",
      }),
      makeEvaluationRecord({
        evaluationId: "eval-new-reject",
        recordedAt: "2026-08-08T02:00:00.000Z",
        provenance: { ...makeEvaluationRecord().provenance, contentGateDocuments: REGRESSING_CONTENT_GATE_DOCUMENTS },
      }),
    ];
    expect(detectPublication(grant, [makeProposalRecord()], evaluations)).toBeUndefined();
  });

  test("valid recomputed PROMOTE with a completed content gate (contentGate 'ran') DOES publish", () => {
    const grant = makeGrant();
    const event = detectPublication(grant, [makeProposalRecord()], [makeEvaluationRecord()]);
    expect(event).toEqual({
      proposalId: "prop-1",
      evaluationId: "eval-1",
      combinedHash: "combined-hash-1",
      subject: "Retry backoff skill",
      targetPaths: ["skill://retry-guidance"],
    });
  });

  test("evaluations for a different proposalId are ignored", () => {
    const grant = makeGrant();
    const evaluations = [makeEvaluationRecord({ provenance: { ...makeEvaluationRecord().provenance, proposalId: "other-prop" } })];
    expect(detectPublication(grant, [makeProposalRecord()], evaluations)).toBeUndefined();
  });

  test("missing verifiedCombinedHash refuses publication", () => {
    const event = detectPublication(makeGrant({ verifiedCombinedHash: undefined }), [makeProposalRecord()], [makeEvaluationRecord()]);
    expect(event).toBeUndefined();
  });
});

describe("openCanary", () => {
  test("appends a canary_opened line with 0700/0600 permissions", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const event = detectPublication(makeGrant(), [makeProposalRecord()], [makeEvaluationRecord()])!;
    const line = openCanary(stateDir, event, POLICY, fixedDeps());

    expect(line).toEqual({
      kind: "canary_opened",
      canaryId: "id-1",
      recordedAt: "2026-08-08T12:00:00.000Z",
      proposalId: "prop-1",
      evaluationId: "eval-1",
      combinedHash: "combined-hash-1",
      subject: "Retry backoff skill",
      targetPaths: ["skill://retry-guidance"],
      requiredUses: 3,
    });

    const dirInfo = statSync(stateDir);
    expect(dirInfo.mode & 0o777).toBe(0o700);
    const fileInfo = statSync(join(stateDir, CANARIES_FILE_NAME));
    expect(fileInfo.mode & 0o777).toBe(0o600);

    const { lines, malformedLineCount } = readCanaryLines(stateDir);
    expect(malformedLineCount).toBe(0);
    expect(lines).toEqual([line]);
  });

  test("refuses a second open canary for the same proposalId while the first is still open", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const event = detectPublication(makeGrant(), [makeProposalRecord()], [makeEvaluationRecord()])!;
    openCanary(stateDir, event, POLICY, fixedDeps());

    expect(() => openCanary(stateDir, event, POLICY, fixedDeps("id2"))).toThrow(CanaryStoreError);
    try {
      openCanary(stateDir, event, POLICY, fixedDeps("id3"));
    } catch (err) {
      expect(err).toBeInstanceOf(CanaryStoreError);
      expect((err as CanaryStoreError).code).toBe("duplicate_open_canary");
    }
  });

  test("re-opening IS allowed once the prior canary for the proposalId resolved to regression_pending", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const event = detectPublication(makeGrant(), [makeProposalRecord()], [makeEvaluationRecord()])!;
    const opened = openCanary(stateDir, event, POLICY, fixedDeps());

    const secretScan = { scanSecrets: (v: unknown) => scanSecrets(v) };
    const result = recordCanaryUse(
      stateDir,
      { canaryId: opened.canaryId, situation: "agent tried the skill", outcome: "regression", transcriptRef: "t-1", regressionEvidence: "it broke the build" },
      { ...secretScan, ...fixedDeps("use"), engineVersion: "0.1.0", appendProposalRecord: () => {} },
    );
    expect(result.ok).toBe(true);

    // Second publication event for the same proposalId (e.g. a later re-approval).
    const secondEvent = { ...event, evaluationId: "eval-2" };
    expect(() => openCanary(stateDir, secondEvent, POLICY, fixedDeps("reopen"))).not.toThrow();
  });

  test("re-opening IS allowed once the prior canary for the proposalId resolved to passed", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const event = detectPublication(makeGrant(), [makeProposalRecord()], [makeEvaluationRecord()])!;
    const opened = openCanary(stateDir, event, POLICY, fixedDeps());

    const secretScan = { scanSecrets: (v: unknown) => scanSecrets(v) };
    for (let i = 0; i < 3; i++) {
      const result = recordCanaryUse(
        stateDir,
        { canaryId: opened.canaryId, situation: "agent used the skill", outcome: "ok", transcriptRef: `t-${i}` },
        { ...secretScan, ...fixedDeps(`use${i}`), engineVersion: "0.1.0", appendProposalRecord: () => {} },
      );
      expect(result.ok).toBe(true);
    }

    const secondEvent = { ...event, evaluationId: "eval-2" };
    expect(() => openCanary(stateDir, secondEvent, POLICY, fixedDeps("reopen2"))).not.toThrow();
  });

  test("refuses to write past RETENTION_MAX_RECORDS (fail closed)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(stateDir, { recursive: true });
    const line: CanaryOpenedLine = {
      kind: "canary_opened",
      canaryId: "seed",
      recordedAt: "2026-08-08T00:00:00.000Z",
      proposalId: "seed-prop",
      evaluationId: "seed-eval",
      combinedHash: null,
      subject: "seed",
      targetPaths: [],
      requiredUses: 3,
    };
    writeFileSync(join(stateDir, CANARIES_FILE_NAME), `${JSON.stringify(line)}\n`.repeat(RETENTION_MAX_RECORDS));

    const event = detectPublication(makeGrant(), [makeProposalRecord()], [makeEvaluationRecord()])!;
    expect(() => openCanary(stateDir, event, POLICY, fixedDeps())).toThrow(CanaryStoreError);
    try {
      openCanary(stateDir, event, POLICY, fixedDeps());
    } catch (err) {
      expect((err as CanaryStoreError).code).toBe("retention_limit_reached");
    }
  });
});

describe("readCanaryLines / appendCanaryLine malformed tolerance", () => {
  test("skips unparsable JSON and structurally invalid lines, counting them as malformed", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const validOpened: CanaryOpenedLine = {
      kind: "canary_opened",
      canaryId: "c-1",
      recordedAt: "2026-08-08T00:00:00.000Z",
      proposalId: "prop-1",
      evaluationId: "eval-1",
      combinedHash: null,
      subject: "s",
      targetPaths: [],
      requiredUses: 3,
    };
    mkdirSync(stateDir, { recursive: true });

    const raw = [
      "not json at all",
      JSON.stringify({ kind: "canary_opened", canaryId: "" }), // blank canaryId
      JSON.stringify({ kind: "unknown_kind", canaryId: "c-2" }),
      JSON.stringify({ kind: "canary_use", useId: "u-1", canaryId: "c-1", recordedAt: "x", situation: "s", outcome: "regression", transcriptRef: "t" }), // missing regressionEvidence
    ];
    // Overwrite with a mix of the one valid line plus the malformed raw lines appended manually.
    const filePath = join(stateDir, CANARIES_FILE_NAME);
    const combined = `${JSON.stringify(validOpened)}\n${raw.join("\n")}\n`;
    writeFileSync(filePath, combined);

    const { lines, malformedLineCount } = readCanaryLines(stateDir);
    expect(lines).toEqual([validOpened]);
    expect(malformedLineCount).toBe(raw.length);
  });

  test("a valid canary_use line with regressionEvidence parses correctly", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const useLine: CanaryUseLine = {
      kind: "canary_use",
      useId: "u-1",
      canaryId: "c-1",
      recordedAt: "2026-08-08T00:00:00.000Z",
      situation: "agent used it",
      outcome: "regression",
      transcriptRef: "t-1",
      regressionEvidence: "it broke",
    };
    appendCanaryLine(stateDir, useLine);
    const { lines, malformedLineCount } = readCanaryLines(stateDir);
    expect(malformedLineCount).toBe(0);
    expect(lines).toEqual([useLine]);
  });

  test("reading a missing file returns empty with zero malformed lines", () => {
    const stateDir = join(temporaryRoot(), "coach-missing");
    expect(readCanaryLines(stateDir)).toEqual({ lines: [], malformedLineCount: 0 });
  });
});
