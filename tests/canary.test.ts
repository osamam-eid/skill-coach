import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeSnapshots, recordCanaryUse, validateCanaryUse, type RecordCanaryUseDeps } from "../src/canary";
import { appendCanaryLine, readCanaryLines } from "../src/publication";
import { validateProposal } from "../src/proposal";
import type { CanaryOpenedLine, CanarySnapshot, CanaryUseInput, CanaryUseLine, StoredProposalRecord } from "../src/stage4-types";
import type { ScanError, SecretScanResult, Severity } from "../src/types";

const tempRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-canary-test-"));
  tempRoots.push(root);
  return realpathSync(root);
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function openedLine(overrides: Partial<CanaryOpenedLine> = {}): CanaryOpenedLine {
  return {
    kind: "canary_opened",
    canaryId: "canary-1",
    recordedAt: "2026-08-08T00:00:00.000Z",
    proposalId: "prop-1",
    evaluationId: "eval-1",
    combinedHash: null,
    subject: "Retry backoff skill",
    targetPaths: ["skill://retry-guidance"],
    requiredUses: 3,
    ...overrides,
  };
}

function useLine(overrides: Partial<CanaryUseLine> = {}): CanaryUseLine {
  const line: CanaryUseLine = {
    kind: "canary_use",
    useId: "use-1",
    canaryId: "canary-1",
    recordedAt: "2026-08-08T01:00:00.000Z",
    situation: "agent used the skill on a flaky endpoint",
    outcome: "ok",
    transcriptRef: "t-1",
    ...overrides,
  };
  return line;
}

// ---------------------------------------------------------------------------
// computeSnapshots — pure lifecycle table
// ---------------------------------------------------------------------------

describe("computeSnapshots", () => {
  test("0 ok uses -> open", () => {
    const [snapshot] = computeSnapshots([openedLine()]);
    expect(snapshot).toMatchObject({ status: "open", okUses: 0, requiredUses: 3 });
  });

  test("1 of 3 ok uses -> open", () => {
    const lines = [openedLine(), useLine({ useId: "u1", transcriptRef: "t1" })];
    const [snapshot] = computeSnapshots(lines);
    expect(snapshot).toMatchObject({ status: "open", okUses: 1 });
  });

  test("2 of 3 ok uses -> open", () => {
    const lines = [
      openedLine(),
      useLine({ useId: "u1", transcriptRef: "t1" }),
      useLine({ useId: "u2", transcriptRef: "t2" }),
    ];
    const [snapshot] = computeSnapshots(lines);
    expect(snapshot).toMatchObject({ status: "open", okUses: 2 });
  });

  test("3 of 3 ok uses -> passed", () => {
    const lines = [
      openedLine(),
      useLine({ useId: "u1", transcriptRef: "t1" }),
      useLine({ useId: "u2", transcriptRef: "t2" }),
      useLine({ useId: "u3", transcriptRef: "t3" }),
    ];
    const [snapshot] = computeSnapshots(lines);
    expect(snapshot).toMatchObject({ status: "passed", okUses: 3 });
  });

  test("regression at position 1 -> regression_pending, permanently (later ok uses never un-regress it)", () => {
    const lines = [
      openedLine(),
      useLine({ useId: "u1", transcriptRef: "t1", outcome: "regression", regressionEvidence: "broke on first use" }),
      useLine({ useId: "u2", transcriptRef: "t2" }),
      useLine({ useId: "u3", transcriptRef: "t3" }),
    ];
    const [snapshot] = computeSnapshots(lines);
    expect(snapshot.status).toBe("regression_pending");
  });

  test("regression at position 2 -> regression_pending", () => {
    const lines = [
      openedLine(),
      useLine({ useId: "u1", transcriptRef: "t1" }),
      useLine({ useId: "u2", transcriptRef: "t2", outcome: "regression", regressionEvidence: "broke on second use" }),
    ];
    const [snapshot] = computeSnapshots(lines);
    expect(snapshot.status).toBe("regression_pending");
  });

  test("regression at position 3 -> regression_pending even though ok-count alone would qualify as passed", () => {
    const lines = [
      openedLine(),
      useLine({ useId: "u1", transcriptRef: "t1" }),
      useLine({ useId: "u2", transcriptRef: "t2" }),
      useLine({ useId: "u3", transcriptRef: "t3", outcome: "regression", regressionEvidence: "broke on third use" }),
    ];
    const [snapshot] = computeSnapshots(lines);
    expect(snapshot.status).toBe("regression_pending");
    expect(snapshot.okUses).toBe(2);
  });

  test("groups multiple independent canaries by canaryId", () => {
    const lines = [
      openedLine({ canaryId: "c1", proposalId: "p1" }),
      openedLine({ canaryId: "c2", proposalId: "p2" }),
      useLine({ useId: "u1", canaryId: "c1", transcriptRef: "t1" }),
    ];
    const snapshots = computeSnapshots(lines);
    expect(snapshots).toHaveLength(2);
    expect(snapshots.find((s) => s.canaryId === "c1")).toMatchObject({ okUses: 1, status: "open" });
    expect(snapshots.find((s) => s.canaryId === "c2")).toMatchObject({ okUses: 0, status: "open" });
  });
});

// ---------------------------------------------------------------------------
// validateCanaryUse — pure, all-errors accumulation
// ---------------------------------------------------------------------------

describe("validateCanaryUse", () => {
  function openSnapshot(overrides: Partial<CanarySnapshot> = {}): CanarySnapshot {
    return {
      canaryId: "canary-1",
      proposalId: "prop-1",
      subject: "Retry backoff skill",
      openedAt: "2026-08-08T00:00:00.000Z",
      requiredUses: 3,
      okUses: 0,
      uses: [],
      status: "open",
      ...overrides,
    };
  }

  function validInput(overrides: Partial<CanaryUseInput> = {}): CanaryUseInput {
    return {
      canaryId: "canary-1",
      situation: "agent used the skill on a flaky endpoint",
      outcome: "ok",
      transcriptRef: "t-new",
      ...overrides,
    };
  }

  test("valid input against an open snapshot succeeds and trims fields", () => {
    const result = validateCanaryUse(validInput({ situation: "  spaced  ", transcriptRef: " t-new " }), openSnapshot());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ canaryId: "canary-1", situation: "spaced", outcome: "ok", transcriptRef: "t-new" });
    }
  });

  test("unknown canaryId (no snapshot) is rejected", () => {
    const result = validateCanaryUse(validInput({ canaryId: "nope" }), undefined);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toEqual([{ field: "canaryId", message: 'unknown canaryId "nope"' }]);
  });

  test("blank canaryId is rejected with a type error, not an unknown-id error", () => {
    const result = validateCanaryUse(validInput({ canaryId: "   " }), undefined);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toEqual([{ field: "canaryId", message: "must be a non-empty string" }]);
  });

  test("use against a passed canary is rejected", () => {
    const snapshot = openSnapshot({ status: "passed", okUses: 3 });
    const result = validateCanaryUse(validInput(), snapshot);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContainEqual({ field: "canaryId", message: 'canary is not open (status: "passed")' });
    }
  });

  test("use against a regression_pending canary is rejected", () => {
    const snapshot = openSnapshot({ status: "regression_pending" });
    const result = validateCanaryUse(validInput(), snapshot);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContainEqual({ field: "canaryId", message: 'canary is not open (status: "regression_pending")' });
    }
  });

  test("duplicate transcriptRef within the same canary is rejected", () => {
    const snapshot = openSnapshot({ uses: [useLine({ transcriptRef: "t-new" })] });
    const result = validateCanaryUse(validInput({ transcriptRef: "t-new" }), snapshot);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContainEqual({ field: "transcriptRef", message: 'transcriptRef "t-new" was already recorded for this canary' });
    }
  });

  test("blank situation is rejected", () => {
    const result = validateCanaryUse(validInput({ situation: "   " }), openSnapshot());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "situation")).toBe(true);
  });

  test("oversize situation (>2000 chars) is rejected", () => {
    const result = validateCanaryUse(validInput({ situation: "x".repeat(2001) }), openSnapshot());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "situation")).toBe(true);
  });

  test("invalid outcome enum is rejected", () => {
    const result = validateCanaryUse(validInput({ outcome: "maybe" }), openSnapshot());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toContainEqual({ field: "outcome", message: 'must be "ok" or "regression"' });
  });

  test("blank transcriptRef is rejected", () => {
    const result = validateCanaryUse(validInput({ transcriptRef: "" }), openSnapshot());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "transcriptRef")).toBe(true);
  });

  test("regression outcome without regressionEvidence is rejected", () => {
    const result = validateCanaryUse(validInput({ outcome: "regression" }), openSnapshot());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "regressionEvidence")).toBe(true);
  });

  test("regression outcome with blank regressionEvidence is rejected", () => {
    const result = validateCanaryUse(validInput({ outcome: "regression", regressionEvidence: "   " }), openSnapshot());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.field === "regressionEvidence")).toBe(true);
  });

  test("regression outcome with valid regressionEvidence succeeds", () => {
    const result = validateCanaryUse(validInput({ outcome: "regression", regressionEvidence: "it broke the build" }), openSnapshot());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.regressionEvidence).toBe("it broke the build");
  });

  test("ok outcome never requires regressionEvidence, even if extraneously supplied", () => {
    const result = validateCanaryUse(validInput({ outcome: "ok", regressionEvidence: "unused" }), openSnapshot());
    expect(result.ok).toBe(true);
  });

  test("accumulates every violated field in one call instead of short-circuiting", () => {
    const result = validateCanaryUse(
      { canaryId: "", situation: "", outcome: "bogus", transcriptRef: "" },
      undefined,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const fields = result.errors.map((e) => e.field).sort();
      expect(fields).toEqual(["canaryId", "outcome", "situation", "transcriptRef"]);
    }
  });
});

// ---------------------------------------------------------------------------
// recordCanaryUse — I/O, secret-scan gate, rollback-draft assembly
// ---------------------------------------------------------------------------

function seedOpenCanary(stateDir: string, overrides: Partial<CanaryOpenedLine> = {}): CanaryOpenedLine {
  const line = openedLine(overrides);
  appendCanaryLine(stateDir, line);
  return line;
}

function scanClean(): SecretScanResult {
  return { status: "clean", findings: [], errors: [] };
}

function scanFinding(rule: string, path: string, severity: Severity = "CRITICAL"): SecretScanResult {
  return { status: "findings", findings: [{ rule, path, severity }], errors: [] };
}

function scanDegraded(kind: ScanError["kind"], path?: string): SecretScanResult {
  return { status: "degraded", findings: [], errors: [{ kind, path }] };
}

function makeDeps(overrides: Partial<RecordCanaryUseDeps> = {}) {
  const appended: StoredProposalRecord[] = [];
  let counter = 0;
  return {
    scanSecrets: (() => scanClean()) as RecordCanaryUseDeps["scanSecrets"],
    newId: () => `gen-${++counter}`,
    now: () => new Date("2026-08-08T12:00:00.000Z"),
    engineVersion: "0.1.0",
    appendProposalRecord: (_stateDir: string, record: StoredProposalRecord) => {
      appended.push(record);
    },
    appendedProposals: appended,
    ...overrides,
  };
}

describe("recordCanaryUse", () => {
  test("ok path appends only the use line and returns rollbackDraft: null", () => {
    const stateDir = join(temporaryRoot(), "coach");
    seedOpenCanary(stateDir);
    const deps = makeDeps();

    const result = recordCanaryUse(stateDir, { canaryId: "canary-1", situation: "used it", outcome: "ok", transcriptRef: "t-1" }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rollbackDraft).toBeNull();
    expect(result.snapshot).toMatchObject({ okUses: 1, status: "open" });
    expect(deps.appendedProposals).toHaveLength(0);

    const { lines } = readCanaryLines(stateDir);
    expect(lines).toHaveLength(2); // opened + one use
  });

  test("3rd ok use flips status to passed; a 4th ok use is then rejected and nothing is appended", () => {
    const stateDir = join(temporaryRoot(), "coach");
    seedOpenCanary(stateDir);
    const deps = makeDeps();

    for (let i = 1; i <= 3; i++) {
      const result = recordCanaryUse(stateDir, { canaryId: "canary-1", situation: `use ${i}`, outcome: "ok", transcriptRef: `t-${i}` }, deps);
      expect(result.ok).toBe(true);
    }
    const { lines: afterThree } = readCanaryLines(stateDir);
    expect(afterThree).toHaveLength(4); // opened + 3 uses

    const fourth = recordCanaryUse(stateDir, { canaryId: "canary-1", situation: "use 4", outcome: "ok", transcriptRef: "t-4" }, deps);
    expect(fourth.ok).toBe(false);
    if (!fourth.ok) {
      expect(fourth.errors).toContainEqual({ field: "canaryId", message: 'canary is not open (status: "passed")' });
    }
    const { lines: afterFourth } = readCanaryLines(stateDir);
    expect(afterFourth).toHaveLength(4); // unchanged — nothing appended
  });

  test("use against a canary already regression_pending is rejected and nothing is appended", () => {
    const stateDir = join(temporaryRoot(), "coach");
    seedOpenCanary(stateDir);
    const deps = makeDeps();

    const regression = recordCanaryUse(
      stateDir,
      { canaryId: "canary-1", situation: "use 1", outcome: "regression", transcriptRef: "t-1", regressionEvidence: "it broke the build" },
      deps,
    );
    expect(regression.ok).toBe(true);

    const after = recordCanaryUse(stateDir, { canaryId: "canary-1", situation: "use 2", outcome: "ok", transcriptRef: "t-2" }, deps);
    expect(after.ok).toBe(false);
    if (!after.ok) {
      expect(after.errors).toContainEqual({ field: "canaryId", message: 'canary is not open (status: "regression_pending")' });
    }
    const { lines } = readCanaryLines(stateDir);
    expect(lines).toHaveLength(2); // opened + the one regression use only
  });

  test("duplicate transcriptRef is rejected and nothing is appended", () => {
    const stateDir = join(temporaryRoot(), "coach");
    seedOpenCanary(stateDir);
    const deps = makeDeps();

    expect(recordCanaryUse(stateDir, { canaryId: "canary-1", situation: "use 1", outcome: "ok", transcriptRef: "dup" }, deps).ok).toBe(true);
    const second = recordCanaryUse(stateDir, { canaryId: "canary-1", situation: "use 2", outcome: "ok", transcriptRef: "dup" }, deps);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.errors.some((e) => e.field === "transcriptRef")).toBe(true);

    const { lines } = readCanaryLines(stateDir);
    expect(lines).toHaveLength(2); // opened + only the first use
  });

  test("a secret finding in situation hard-rejects and appends nothing", () => {
    const stateDir = join(temporaryRoot(), "coach");
    seedOpenCanary(stateDir);
    const deps = makeDeps({
      scanSecrets: (value: unknown) => (typeof value === "string" && value.includes("SECRET_MARK") ? scanFinding("fake-rule", "$.situation") : scanClean()),
    });

    const result = recordCanaryUse(stateDir, { canaryId: "canary-1", situation: "leaked SECRET_MARK here", outcome: "ok", transcriptRef: "t-1" }, deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContainEqual({ field: "secret", message: "potential secret detected (rule: fake-rule, path: $.situation)" });
    }
    expect(deps.appendedProposals).toHaveLength(0);
    const { lines } = readCanaryLines(stateDir);
    expect(lines).toHaveLength(1); // only the opened line — nothing appended
  });

  test("a secret finding in transcriptRef or regressionEvidence also hard-rejects", () => {
    const stateDir = join(temporaryRoot(), "coach");
    seedOpenCanary(stateDir);
    const deps = makeDeps({
      scanSecrets: (value: unknown) => (typeof value === "string" && value.includes("SECRET_MARK") ? scanFinding("fake-rule", "x") : scanClean()),
    });

    const viaRef = recordCanaryUse(stateDir, { canaryId: "canary-1", situation: "clean", outcome: "ok", transcriptRef: "SECRET_MARK-1" }, deps);
    expect(viaRef.ok).toBe(false);

    const viaEvidence = recordCanaryUse(
      stateDir,
      { canaryId: "canary-1", situation: "clean", outcome: "regression", transcriptRef: "t-clean", regressionEvidence: "contains SECRET_MARK" },
      deps,
    );
    expect(viaEvidence.ok).toBe(false);

    const { lines } = readCanaryLines(stateDir);
    expect(lines).toHaveLength(1); // still only the opened line
  });

  test("a degraded scan (partial-scan errors, no CRITICAL finding) hard-rejects and appends nothing", () => {
    const stateDir = join(temporaryRoot(), "coach");
    seedOpenCanary(stateDir);
    const deps = makeDeps({
      scanSecrets: (value: unknown) => (typeof value === "string" && value.includes("UNSCANNABLE") ? scanDegraded("internal", "$.situation") : scanClean()),
    });

    const result = recordCanaryUse(stateDir, { canaryId: "canary-1", situation: "UNSCANNABLE payload", outcome: "ok", transcriptRef: "t-1" }, deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.field === "secret" && e.message.includes("internal"))).toBe(true);
    }
    const { lines } = readCanaryLines(stateDir);
    expect(lines).toHaveLength(1); // only the opened line — nothing appended
  });

  test("a REVIEW-only finding does not block — the use is still recorded", () => {
    const stateDir = join(temporaryRoot(), "coach");
    seedOpenCanary(stateDir);
    const deps = makeDeps({
      scanSecrets: (value: unknown) => (typeof value === "string" && value.includes("MAYBE_TOKEN") ? scanFinding("bearer-token", "$.situation", "REVIEW") : scanClean()),
    });

    const result = recordCanaryUse(stateDir, { canaryId: "canary-1", situation: "saw MAYBE_TOKEN in logs", outcome: "ok", transcriptRef: "t-1" }, deps);
    expect(result.ok).toBe(true);
    const { lines } = readCanaryLines(stateDir);
    expect(lines).toHaveLength(2); // opened + the use
  });

  test("unknown canaryId is rejected without touching the store", () => {
    const stateDir = join(temporaryRoot(), "coach");
    seedOpenCanary(stateDir);
    const deps = makeDeps();

    const result = recordCanaryUse(stateDir, { canaryId: "does-not-exist", situation: "x", outcome: "ok", transcriptRef: "t-1" }, deps);
    expect(result.ok).toBe(false);
    const { lines } = readCanaryLines(stateDir);
    expect(lines).toHaveLength(1);
  });

  describe("regression path — rollback draft assembly", () => {
    test("appends BOTH the use line and a rollback proposal record; draft passes validateProposal", () => {
      const stateDir = join(temporaryRoot(), "coach");
      const opened = seedOpenCanary(stateDir, { canaryId: "canary-1", proposalId: "prop-9", subject: "Flaky retry skill", targetPaths: ["skill://flaky-retry"] });
      const deps = makeDeps();

      const result = recordCanaryUse(
        stateDir,
        { canaryId: opened.canaryId, situation: "agent used it on prod", outcome: "regression", transcriptRef: "t-regress", regressionEvidence: "it deleted the wrong file" },
        deps,
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.rollbackDraft).not.toBeNull();
      const draft = result.rollbackDraft!;

      // Both lines landed in canaries.jsonl.
      const { lines } = readCanaryLines(stateDir);
      expect(lines).toHaveLength(2);

      // Exactly one proposal record was appended, via the injected appendProposalRecord.
      expect(deps.appendedProposals).toHaveLength(1);
      expect(deps.appendedProposals[0]).toBe(draft.record);

      // The assembled record passes the real validateProposal.
      const validated = validateProposal(draft.record.proposal);
      expect(validated.ok).toBe(true);

      expect(draft.record.status).toBe("draft");
      expect(draft.record.proposal.state).toBe("SKILL_PROPOSAL");
      expect(draft.record.proposal.humanGate).toEqual({
        required: true,
        gate: "Plannotator review + /coach approve + explicit conflict confirmation",
      });
      expect(draft.record.risk).toEqual({
        reviewedArtifacts: ["Flaky retry skill", "publication grant history"],
        conflicts: [{ artifact: "Flaky retry skill", description: "reverses the previously approved publication" }],
        breakingChange: true,
        mitigation: "restores the pre-publication version snapshot held by the version store",
      });
      expect(draft.record.usefulness).not.toBeNull();
      expect(draft.record.usefulness!.problemSolved).toBe("it deleted the wrong file");
      expect(draft.record.usefulness!.codeRecommended).toBe(false);
      expect(draft.record.provenance.groupId).toBe(`canary:${opened.canaryId}`);
      expect(draft.record.provenance.observationIds).toEqual([result.use.useId]);
      expect(draft.record.provenance.policyVersion).toBe(1);
      expect(draft.record.provenance.engineVersion).toBe("0.1.0");
      expect(draft.record.proposal.affectedArtifacts).toEqual(["skill://flaky-retry"]);
      expect(draft.summary).toContain("it deleted the wrong file");
    });

    test("falls back to the canary subject for affectedArtifacts when targetPaths is empty", () => {
      const stateDir = join(temporaryRoot(), "coach");
      const opened = seedOpenCanary(stateDir, { canaryId: "canary-1", subject: "No-path skill", targetPaths: [] });
      const deps = makeDeps();

      const result = recordCanaryUse(
        stateDir,
        { canaryId: opened.canaryId, situation: "x", outcome: "regression", transcriptRef: "t-1", regressionEvidence: "broke" },
        deps,
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.rollbackDraft!.record.proposal.affectedArtifacts).toEqual(["No-path skill"]);
    });
  });
});
