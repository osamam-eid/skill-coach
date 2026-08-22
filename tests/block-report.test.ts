import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPROVED_PACKAGE_MANIFEST } from "../src/bundle-integrity";
import { buildPackageManifest } from "../scripts/hash-bundle";
import { PORTABILITY_RULE_IDS } from "../src/portability-lint";
import { SECRET_RULE_IDS } from "../src/secret-scan";
import {
  createBlockReporter,
  describeIntegrityBlock,
  reasonClass,
  renderBlockReport,
  RULE_EXPLAINERS,
  summarizeFindings,
  writeBlockReport,
  type BlockReportEvent,
} from "../src/block-report";

// Rule ids every scanner can actually emit — imported from the scanners
// themselves (single source of truth, emit sites reference these constants),
// plus the watchdog's package-integrity-drift finding. If a scanner adds a
// rule id without adding it here AND to RULE_EXPLAINERS, the coverage test
// below fails.
const KNOWN_FINDING_RULES = [
  ...SECRET_RULE_IDS,
  ...Object.values(PORTABILITY_RULE_IDS),
  "package-integrity-drift",
];

const tempRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-block-report-test-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  while (tempRoots.length > 0) rmSync(tempRoots.pop()!, { recursive: true, force: true });
});

function baseEvent(overrides: Partial<BlockReportEvent> = {}): BlockReportEvent {
  return {
    decision: "blocked",
    reason: "portability_risk",
    toolName: "write",
    operation: "write",
    targetPaths: ["/tmp/example.skill/SKILL.md"],
    occurredAt: "2026-08-22T17:50:00.123Z",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// reasonClass
// ---------------------------------------------------------------------------

describe("reasonClass", () => {
  test("maps every documented raw reason to its bucket", () => {
    expect(reasonClass("self_mutation_blocked")).toBe("self_mutation");
    expect(reasonClass("secrets_detected_critical")).toBe("secrets_critical");
    expect(reasonClass("portability_risk")).toBe("portability");
    expect(reasonClass("grant_identity_mismatch")).toBe("grant_lifecycle");
    expect(reasonClass("grant_identity_unverified")).toBe("grant_lifecycle");
    expect(reasonClass("replayed_grant")).toBe("grant_lifecycle");
    expect(reasonClass("replayed_grant:not_reserved")).toBe("grant_lifecycle");
    expect(reasonClass("rejected")).toBe("grant_lifecycle");
    expect(reasonClass("content_binding:evaluation_missing_seal_binding")).toBe("content_binding");
    expect(reasonClass("internal_error:boom")).toBe("internal_error");
    expect(reasonClass("secrets_review_required")).toBe("pending_review");
    expect(reasonClass("secrets_scan_degraded")).toBe("pending_degraded");
    expect(reasonClass("approval_required")).toBe("pending_approval");
    expect(reasonClass("awaiting_approval")).toBe("pending_approval");
  });

  test("falls back to classification_failure for any unrecognized reason, including a synthesized classification-failure literal", () => {
    expect(reasonClass("classification_failure")).toBe("classification_failure");
    expect(reasonClass("classification_failed")).toBe("classification_failure");
    expect(reasonClass("some_future_guard_reason_nobody_has_seen_yet")).toBe("classification_failure");
    expect(reasonClass("")).toBe("classification_failure");
  });
});

// ---------------------------------------------------------------------------
// renderBlockReport: per-class explainer + recommended action
// ---------------------------------------------------------------------------

describe("renderBlockReport: per-reasonClass content", () => {
  test("self_mutation points to the TECHNICAL.md out-of-band procedure, not /coach approve", () => {
    const text = renderBlockReport(baseEvent({ reason: "self_mutation_blocked", requestId: "req-should-be-ignored" }));
    expect(text).toContain("Self-mutation attempt");
    expect(text).toContain("TECHNICAL.md");
    expect(text).toContain("There is no `/coach approve` path for a self-mutation target");
    expect(text).not.toContain("/coach approve req-should-be-ignored");
  });

  test("secrets_critical recommends removing the credential and using the secret store", () => {
    const text = renderBlockReport(
      baseEvent({
        reason: "secrets_detected_critical",
        findings: [{ rule: "aws-access-key-id", severity: "CRITICAL", path: "$.content" }],
      }),
    );
    expect(text).toContain("Credential detected");
    expect(text).toMatch(/remove the credential/i);
    expect(text).toMatch(/secret store/i);
  });

  test("portability recommends fixing the absolute path", () => {
    const text = renderBlockReport(baseEvent({ reason: "portability_risk" }));
    expect(text).toContain("Portability risk");
    expect(text).toMatch(/absolute/i);
    expect(text).toMatch(/relative path/i);
  });

  test("content_binding recommends re-running the sealed evaluation", () => {
    const text = renderBlockReport(baseEvent({ reason: "content_binding:evaluation_seal_proof_mismatch" }));
    expect(text).toContain("Evaluation binding failed");
    expect(text).toMatch(/re-run the sealed evaluation/i);
  });

  test("internal_error and classification_failure both recommend simplifying the command or reporting a bug", () => {
    const internalText = renderBlockReport(baseEvent({ reason: "internal_error:TypeError: boom", decision: "blocked" }));
    const classificationText = renderBlockReport(baseEvent({ reason: "totally_unknown_reason" }));
    expect(internalText).toMatch(/simplify the command/i);
    expect(internalText).toMatch(/report this as a bug/i);
    expect(classificationText).toMatch(/simplify the command/i);
    expect(classificationText).toMatch(/report this as a bug/i);
  });

  test("grant_lifecycle explains the stale/consumed/mismatched grant without offering /coach approve on the dead request id", () => {
    const text = renderBlockReport(baseEvent({ reason: "rejected", decision: "blocked", requestId: "dead-request-id" }));
    expect(text).toContain("Approval no longer usable");
    expect(text).toMatch(/retry the original edit/i);
    expect(text).not.toContain("/coach approve dead-request-id");
  });

  test("pending_review interpolates /coach approve <requestId> when present", () => {
    const text = renderBlockReport(
      baseEvent({ decision: "pending", reason: "secrets_review_required", requestId: "req-abc12345", findings: [{ rule: "sk-style-secret", severity: "REVIEW", path: "$.content" }] }),
    );
    expect(text).toContain("Needs human review");
    expect(text).toContain("/coach approve req-abc12345");
  });

  test("pending_degraded interpolates /coach approve <requestId> when present", () => {
    const text = renderBlockReport(baseEvent({ decision: "pending", reason: "secrets_scan_degraded", requestId: "req-xyz98765" }));
    expect(text).toContain("Scan degraded");
    expect(text).toContain("/coach approve req-xyz98765");
  });

  test("pending_approval interpolates /coach approve <requestId> when present", () => {
    const text = renderBlockReport(baseEvent({ decision: "pending", reason: "awaiting_approval", requestId: "req-pending01" }));
    expect(text).toContain("Awaiting approval");
    expect(text).toContain("/coach approve req-pending01");
  });

  test("pending classes fall back to a human-review note (no /coach approve) when requestId is absent", () => {
    const text = renderBlockReport(baseEvent({ decision: "pending", reason: "secrets_review_required" }));
    expect(text).not.toContain("/coach approve");
    expect(text).toMatch(/no request id was captured/i);
  });

  test("every rendered report includes the fixed section headings in order", () => {
    const text = renderBlockReport(
      baseEvent({ findings: [{ rule: "hardcoded-home-path", path: "/tmp/example.skill/SKILL.md" }] }),
    );
    const summaryIdx = text.indexOf("## Summary");
    const protectedIdx = text.indexOf("## What was protected");
    const findingsIdx = text.indexOf("## Findings");
    const whyIdx = text.indexOf("## Why this matters");
    const actionIdx = text.indexOf("## Recommended next action");
    expect(summaryIdx).toBeGreaterThan(-1);
    expect(protectedIdx).toBeGreaterThan(summaryIdx);
    expect(findingsIdx).toBeGreaterThan(protectedIdx);
    expect(whyIdx).toBeGreaterThan(findingsIdx);
    expect(actionIdx).toBeGreaterThan(whyIdx);
  });

  test("omits the Findings and What-was-protected sections entirely when empty, with no filler lines", () => {
    const noFindings = renderBlockReport(baseEvent({ findings: undefined }));
    expect(noFindings).not.toContain("## Findings");
    expect(noFindings).not.toContain("No structured findings were recorded");

    const noTargets = renderBlockReport(baseEvent({ targetPaths: [] }));
    expect(noTargets).not.toContain("## What was protected");
    expect(noTargets).not.toContain("No target paths were recorded");

    const neither = renderBlockReport(baseEvent({ findings: [], targetPaths: [] }));
    expect(neither).not.toContain("## Findings");
    expect(neither).not.toContain("## What was protected");
    // Why-this-matters and Recommended-next-action still render.
    expect(neither).toContain("## Why this matters");
    expect(neither).toContain("## Recommended next action");
  });

  test("the unrecognized-reason fallback tells the reader to restart stale sibling sessions", () => {
    const text = renderBlockReport(baseEvent({ reason: "totally_unknown_reason", targetPaths: [] }));
    expect(text).toMatch(/restart them/i);
    expect(text).toMatch(/previous build/i);
  });

  test("renders a findings table with rule/severity/path when findings are present", () => {
    const text = renderBlockReport(
      baseEvent({
        reason: "secrets_detected_critical",
        findings: [
          { rule: "aws-access-key-id", severity: "CRITICAL", path: "$.content" },
          { rule: "github-token", severity: "CRITICAL", path: "$.args.body" },
        ],
      }),
    );
    expect(text).toContain("| rule | severity | path |");
    expect(text).toContain("| aws-access-key-id | CRITICAL | $.content |");
    expect(text).toContain("| github-token | CRITICAL | $.args.body |");
  });
});

// ---------------------------------------------------------------------------
// Value safety: matched secret values must never appear, only rule names
// ---------------------------------------------------------------------------

describe("renderBlockReport: value safety", () => {
  test("real-looking secret values never appear in rendered text even though the fixture exists in the test", () => {
    // These are realistic-shaped fixture values. They are deliberately NEVER
    // placed into the BlockReportEvent below (BlockReportEvent has no field
    // that could carry a matched value) — only the rule id, severity, and a
    // diagnostic path are. This asserts that structural guarantee holds end
    // to end through rendering.
    const awsKeyFixture = "AKIAIOSFODNN7EXAMPLE";
    const githubTokenFixture = "ghp_1234567890abcdefghijklmnopqrstuvwxyz12";

    const evt = baseEvent({
      reason: "secrets_detected_critical",
      findings: [
        { rule: "aws-access-key-id", severity: "CRITICAL", path: "$.content" },
        { rule: "github-token", severity: "CRITICAL", path: "$.args.body" },
      ],
    });

    const text = renderBlockReport(evt);

    expect(text).not.toContain(awsKeyFixture);
    expect(text).not.toContain(githubTokenFixture);
    expect(text).toContain("aws-access-key-id");
    expect(text).toContain("github-token");
  });

  test("findings without a severity render the BLOCKING label, never crash or leak", () => {
    const text = renderBlockReport(
      baseEvent({
        reason: "secrets_detected_critical",
        findings: [{ rule: "custom-heuristic", path: "$.content" }],
      }),
    );
    expect(text).toContain("| custom-heuristic | BLOCKING | $.content |");
    expect(text).not.toContain("custom-heuristic-value");
  });
});

// ---------------------------------------------------------------------------
// writeBlockReport: filesystem, permissions, retention
// ---------------------------------------------------------------------------

describe("writeBlockReport", () => {
  test("creates the blocks dir at 0700 and the file at 0600", () => {
    const root = temporaryRoot();
    const blocksDir = join(root, "blocks");
    const { path } = writeBlockReport(blocksDir, baseEvent());

    const dirInfo = statSync(blocksDir);
    expect(dirInfo.isDirectory()).toBe(true);
    expect(dirInfo.mode & 0o777).toBe(0o700);

    const fileInfo = statSync(path);
    expect(fileInfo.mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).toContain("## Summary");
  });

  test("filename encodes a UTC-compact timestamp and the reason class", () => {
    const root = temporaryRoot();
    const blocksDir = join(root, "blocks");
    const { path } = writeBlockReport(blocksDir, baseEvent({ occurredAt: "2026-08-22T17:50:00.123Z", reason: "portability_risk" }));
    const fileName = path.split("/").pop()!;
    expect(fileName).toMatch(/^20260822T175000123Z-portability\.md$/);
  });

  test("filename includes an 8-char requestId suffix when a requestId is present", () => {
    const root = temporaryRoot();
    const blocksDir = join(root, "blocks");
    const { path } = writeBlockReport(
      blocksDir,
      baseEvent({ occurredAt: "2026-08-22T17:50:00.123Z", reason: "awaiting_approval", decision: "pending", requestId: "abcdefgh-ijkl-mnop" }),
    );
    const fileName = path.split("/").pop()!;
    expect(fileName).toBe("20260822T175000123Z-pending_approval-abcdefgh.md");
  });

  test("deletes oldest files by name once more than maxFiles exist", () => {
    const root = temporaryRoot();
    const blocksDir = join(root, "blocks");
    const maxFiles = 5;
    for (let i = 0; i < 8; i++) {
      const occurredAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
      writeBlockReport(blocksDir, baseEvent({ occurredAt, reason: "portability_risk" }), maxFiles);
    }
    const remaining = readdirSync(blocksDir).filter((n) => n.endsWith(".md")).sort();
    expect(remaining.length).toBe(maxFiles);
    // The three earliest (i = 0,1,2) must be gone; the five latest remain.
    expect(remaining[0]).toMatch(/^20260101T000003/);
    expect(remaining[remaining.length - 1]).toMatch(/^20260101T000007/);
  });
});

// ---------------------------------------------------------------------------
// createBlockReporter: aggregation, opener, swallowed failures
// ---------------------------------------------------------------------------

describe("createBlockReporter", () => {
  test("two same-key events within the window produce one file, one opener call, and two entries", () => {
    const root = temporaryRoot();
    const blocksDir = join(root, "blocks");
    const opened: string[] = [];
    const reporter = createBlockReporter({ blocksDir: () => blocksDir, opener: (p) => opened.push(p) });

    const first = reporter.report(baseEvent({ reason: "portability_risk", occurredAt: "2026-08-22T17:50:00.000Z" }));
    const second = reporter.report(baseEvent({ reason: "portability_risk", occurredAt: "2026-08-22T17:50:01.000Z" }));

    expect(first.opened).toBe(true);
    expect(second.opened).toBe(false);
    expect(first.path).toBe(second.path);
    expect(opened).toEqual([first.path]);

    const filesInDir = readdirSync(blocksDir).filter((n) => n.endsWith(".md"));
    expect(filesInDir.length).toBe(1);

    const content = readFileSync(first.path!, "utf8");
    // Two occurrences rendered into the same file.
    expect(content.split("## Summary").length - 1).toBe(2);
  });

  test("a different reasonClass produces a second file and a second opener call", () => {
    const root = temporaryRoot();
    const blocksDir = join(root, "blocks");
    const opened: string[] = [];
    const reporter = createBlockReporter({ blocksDir: () => blocksDir, opener: (p) => opened.push(p) });

    const first = reporter.report(baseEvent({ reason: "portability_risk" }));
    const second = reporter.report(baseEvent({ reason: "self_mutation_blocked" }));

    expect(first.path).not.toBe(second.path);
    expect(first.opened).toBe(true);
    expect(second.opened).toBe(true);
    expect(opened.length).toBe(2);
    expect(readdirSync(blocksDir).filter((n) => n.endsWith(".md")).length).toBe(2);
  });

  test("repeating the same requestId under awaiting_approval never opens a new file", () => {
    const root = temporaryRoot();
    const blocksDir = join(root, "blocks");
    const opened: string[] = [];
    const reporter = createBlockReporter({ blocksDir: () => blocksDir, opener: (p) => opened.push(p) });

    const requestId = "req-repeat-1";
    const first = reporter.report(baseEvent({ decision: "pending", reason: "awaiting_approval", requestId }));
    const second = reporter.report(baseEvent({ decision: "pending", reason: "awaiting_approval", requestId }));
    const third = reporter.report(baseEvent({ decision: "pending", reason: "awaiting_approval", requestId }));

    expect(opened).toEqual([first.path]);
    expect(second.path).toBe(first.path);
    expect(third.path).toBe(first.path);
    expect(readdirSync(blocksDir).filter((n) => n.endsWith(".md")).length).toBe(1);
  });

  test("two different requestIds in the same reasonClass never collapse into one file", () => {
    const root = temporaryRoot();
    const blocksDir = join(root, "blocks");
    const reporter = createBlockReporter({ blocksDir: () => blocksDir });

    const a = reporter.report(baseEvent({ decision: "pending", reason: "awaiting_approval", requestId: "req-a" }));
    const b = reporter.report(baseEvent({ decision: "pending", reason: "awaiting_approval", requestId: "req-b" }));

    expect(a.path).not.toBe(b.path);
    expect(readdirSync(blocksDir).filter((n) => n.endsWith(".md")).length).toBe(2);
  });

  test("an expired window (based on event occurredAt, not wall-clock wait) resets the key and starts a fresh file", () => {
    const root = temporaryRoot();
    const blocksDir = join(root, "blocks");
    const opened: string[] = [];
    const reporter = createBlockReporter({ blocksDir: () => blocksDir, opener: (p) => opened.push(p), windowMs: 5_000 });

    const first = reporter.report(baseEvent({ reason: "portability_risk", occurredAt: "2026-08-22T17:50:00.000Z" }));
    // 10s later (occurredAt-driven, no real wait) — past the 5s window.
    const second = reporter.report(baseEvent({ reason: "portability_risk", occurredAt: "2026-08-22T17:50:10.000Z" }));

    expect(second.opened).toBe(true);
    expect(second.path).not.toBe(first.path);
    expect(opened.length).toBe(2);
    expect(readdirSync(blocksDir).filter((n) => n.endsWith(".md")).length).toBe(2);
  });

  test("an event still inside the window (based on occurredAt) does not reset the key", () => {
    const root = temporaryRoot();
    const blocksDir = join(root, "blocks");
    const opened: string[] = [];
    const reporter = createBlockReporter({ blocksDir: () => blocksDir, opener: (p) => opened.push(p), windowMs: 5_000 });

    const first = reporter.report(baseEvent({ reason: "portability_risk", occurredAt: "2026-08-22T17:50:00.000Z" }));
    const second = reporter.report(baseEvent({ reason: "portability_risk", occurredAt: "2026-08-22T17:50:02.000Z" }));

    expect(second.opened).toBe(false);
    expect(second.path).toBe(first.path);
    expect(opened.length).toBe(1);
  });

  test("report() swallows a throwing opener and still returns the written path with opened:false", () => {
    const root = temporaryRoot();
    const blocksDir = join(root, "blocks");
    const reporter = createBlockReporter({
      blocksDir: () => blocksDir,
      opener: () => {
        throw new Error("no display available");
      },
    });

    const result = reporter.report(baseEvent());
    expect(result.opened).toBe(false);
    expect(result.path).toBeDefined();
    expect(readFileSync(result.path!, "utf8")).toContain("## Summary");
  });

  test("report() swallows a writer failure (bad blocksDir) and returns opened:false with no path", () => {
    const root = temporaryRoot();
    // Point blocksDir at a path that cannot be created as a directory
    // because a file already occupies that exact name.
    const blockerFile = join(root, "not-a-dir");
    writeFileSync(blockerFile, "occupied");
    const reporter = createBlockReporter({ blocksDir: () => join(blockerFile, "blocks") });

    let result: { path?: string; opened: boolean } | undefined;
    expect(() => {
      result = reporter.report(baseEvent());
    }).not.toThrow();
    expect(result).toEqual({ opened: false });
  });
});

// ---------------------------------------------------------------------------
// describeIntegrityBlock: package_integrity block-report enrichment
// ---------------------------------------------------------------------------

describe("describeIntegrityBlock", () => {
  test("hash_mismatch with mismatchedPaths produces drift findings and both hashes in the reason suffix", () => {
    const { evt, reasonSuffix } = describeIntegrityBlock(
      { ok: false, reason: "hash_mismatch", mismatchedPaths: ["src/guard.ts", "index.ts"] },
      { inProcessHash: "a".repeat(64), packageRoot: join(import.meta.dir, "..") },
    );

    expect(evt.reason).toBe("package_integrity:hash_mismatch");
    expect(evt.decision).toBe("blocked");
    expect(evt.findings).toEqual([
      { rule: "package-integrity-drift", path: "src/guard.ts" },
      { rule: "package-integrity-drift", path: "index.ts" },
    ]);
    expect(evt.targetPaths).toEqual(["src/guard.ts", "index.ts"]);
    expect(reasonSuffix).toContain("drifted: src/guard.ts, index.ts");
    // pinned (fake) hash and the real live package's recomputed on-disk hash must differ.
    expect(reasonSuffix).toMatch(/pinned aaaaaaaaaaaa vs on-disk [0-9a-f]{12}/);
  });

  test("missing_or_unreadable omits the computed on-disk hash without throwing, even when a packageRoot is given", () => {
    expect(() =>
      describeIntegrityBlock(
        { ok: false, reason: "missing_or_unreadable" },
        { inProcessHash: "deadbeef", packageRoot: join(import.meta.dir, "..") },
      ),
    ).not.toThrow();

    const { evt, reasonSuffix } = describeIntegrityBlock(
      { ok: false, reason: "missing_or_unreadable" },
      { inProcessHash: "deadbeef", packageRoot: join(import.meta.dir, "..") },
    );
    expect(evt.reason).toBe("package_integrity:missing_or_unreadable");
    expect(evt.findings).toBeUndefined();
    expect(evt.targetPaths).toEqual([]);
    expect(reasonSuffix).toContain("pinned deadbeef vs on-disk unavailable");
  });

  test("gracefully omits the on-disk hash (never throws) when buildPackageManifest fails for a bad packageRoot", () => {
    const { reasonSuffix } = describeIntegrityBlock(
      { ok: false, reason: "hash_mismatch", mismatchedPaths: ["index.ts"] },
      { inProcessHash: "deadbeef", packageRoot: join(tmpdir(), "coach-package-does-not-exist-at-all") },
    );
    expect(reasonSuffix).toContain("pinned deadbeef vs on-disk unavailable");
  });

  test("omits both hashes and the pinned/on-disk clause entirely when no inProcessHash or packageRoot is given", () => {
    const { reasonSuffix } = describeIntegrityBlock({ ok: false, reason: "hash_mismatch", mismatchedPaths: ["index.ts"] });
    expect(reasonSuffix).not.toContain("pinned");
    expect(reasonSuffix).toContain("drifted: index.ts");
  });

  test("package_integrity buckets into its own reasonClass, and its explainer mentions both the sanctioned-restart path and tampering", () => {
    const { evt } = describeIntegrityBlock({ ok: false, reason: "hash_mismatch", mismatchedPaths: ["src/guard.ts"] });
    expect(reasonClass(evt.reason)).toBe("package_integrity");
    const text = renderBlockReport(evt);
    expect(text).toContain("Package integrity check failed");
    expect(text).toMatch(/restart/i);
    expect(text).toMatch(/tamper/i);
  });

  test("reasonSuffix itself guides restart-after-sanctioned-deployment vs investigate-before-restart", () => {
    const { reasonSuffix } = describeIntegrityBlock({ ok: false, reason: "hash_mismatch", mismatchedPaths: ["index.ts"] });
    expect(reasonSuffix).toMatch(/restart OMP/i);
    expect(reasonSuffix).toMatch(/tampering/i);
  });
});

// ---------------------------------------------------------------------------
// describeIntegrityBlock + createBlockReporter: end-to-end enrichment on a
// tampered copy of the live package, mirroring index.ts's `integrityGate()`
// without booting the real ExtensionAPI. Setup mirrors
// tests/bundle-integrity.test.ts's `copyLivePackage` + tamper pattern.
// ---------------------------------------------------------------------------

describe("describeIntegrityBlock + createBlockReporter: end-to-end package_integrity enrichment", () => {
  function copyLivePackage(destRoot: string): void {
    const liveRoot = join(import.meta.dir, "..");
    writeFileSync(join(destRoot, "index.ts"), readFileSync(join(liveRoot, "index.ts")));
    mkdirSync(join(destRoot, "src"), { recursive: true });
    for (const rel of Object.keys(APPROVED_PACKAGE_MANIFEST)) {
      writeFileSync(join(destRoot, rel), readFileSync(join(liveRoot, rel)));
    }
  }

  test("a tampered copy of the live package produces an enriched reason with the drifted path, two differing hashes, and a written report", () => {
    // Builds its own before/after manifest hashes via `buildPackageManifest`
    // rather than comparing against the real `APPROVED_PACKAGE_MANIFEST_HASH`
    // pin, so this test stays valid regardless of whether that pin has been
    // refreshed for whatever else has changed in this package tree.
    const root = temporaryRoot();
    copyLivePackage(root);
    const before = buildPackageManifest(root);

    writeFileSync(join(root, "src", "guard.ts"), `// TAMPERED-MARKER\n${readFileSync(join(root, "src", "guard.ts"), "utf8")}`);
    const after = buildPackageManifest(root);
    expect(after.combinedHash).not.toBe(before.combinedHash);

    const result: { ok: false; reason: "hash_mismatch"; mismatchedPaths: string[] } = {
      ok: false,
      reason: "hash_mismatch",
      mismatchedPaths: ["src/guard.ts"],
    };

    const blocksDir = join(root, "blocks");
    const reporter = createBlockReporter({ blocksDir: () => blocksDir });
    const { evt, reasonSuffix } = describeIntegrityBlock(result, {
      inProcessHash: before.combinedHash,
      packageRoot: root,
    });
    const reportPath = reporter.report(evt).path;

    // Mirrors index.ts's integrityGate() suffix composition.
    const enrichedReason = `${evt.reason}${reasonSuffix} Explanation report: ${reportPath}`;

    expect(enrichedReason).toContain("drifted: src/guard.ts");
    const pinnedMatch = enrichedReason.match(/pinned ([0-9a-f]{12}) vs on-disk ([0-9a-f]{12})/);
    expect(pinnedMatch).not.toBeNull();
    expect(pinnedMatch![1]).not.toBe(pinnedMatch![2]);
    expect(pinnedMatch![1]).toBe(before.combinedHash.slice(0, 12));
    expect(pinnedMatch![2]).toBe(after.combinedHash.slice(0, 12));

    expect(reportPath).toBeDefined();
    expect(statSync(reportPath!).isFile()).toBe(true);
    expect(readFileSync(reportPath!, "utf8")).toContain("src/guard.ts");
  });
});

// ---------------------------------------------------------------------------
// summarizeFindings: cap/tail/empty (G1)
// ---------------------------------------------------------------------------

describe("summarizeFindings", () => {
  test("empty/undefined findings render an empty string", () => {
    expect(summarizeFindings(undefined)).toBe("");
    expect(summarizeFindings([])).toBe("");
  });

  test("under the cap, every finding is listed with a basename'd path and no tail", () => {
    const text = summarizeFindings([
      { rule: "aws-access-key-id", path: "$.content" },
      { rule: "github-token", path: "/tmp/example/SKILL.md" },
    ]);
    expect(text).toBe(": aws-access-key-id [BLOCKING] @ $.content; github-token [BLOCKING] @ SKILL.md");
  });

  test("over the default cap of 3, only the first 3 are listed plus a +N more tail", () => {
    const text = summarizeFindings([
      { rule: "r1", path: "/a/one" },
      { rule: "r2", path: "/a/two" },
      { rule: "r3", path: "/a/three" },
      { rule: "r4", path: "/a/four" },
      { rule: "r5", path: "/a/five" },
    ]);
    expect(text).toBe(": r1 [BLOCKING] @ one; r2 [BLOCKING] @ two; r3 [BLOCKING] @ three …+2 more");
  });

  test("a custom cap is honored", () => {
    const text = summarizeFindings(
      [
        { rule: "r1", path: "/a/one" },
        { rule: "r2", path: "/a/two" },
      ],
      1,
    );
    expect(text).toBe(": r1 [BLOCKING] @ one …+1 more");
  });

  test("never leaks anything beyond rule id and path basename", () => {
    const text = summarizeFindings([{ rule: "aws-access-key-id", path: "$.body.secretValue" }]);
    expect(text).not.toContain("AKIA");
    expect(text).toContain("aws-access-key-id");
    expect(text).toContain("secretValue");
  });
});

// ---------------------------------------------------------------------------
// RULE_EXPLAINERS: coverage over every rule a scanner can emit (G2)
// ---------------------------------------------------------------------------

describe("RULE_EXPLAINERS coverage + renderBlockReport 'What each finding means'", () => {
  test("every known scanner rule id has its own (non-generic) explainer entry", () => {
    for (const rule of KNOWN_FINDING_RULES) {
      expect(RULE_EXPLAINERS[rule]).toBeDefined();
      expect(RULE_EXPLAINERS[rule]!.what.length).toBeGreaterThan(0);
      expect(RULE_EXPLAINERS[rule]!.fix.length).toBeGreaterThan(0);
    }
  });

  test("rendering a synthetic finding for every known rule produces a matching explainer bullet", () => {
    const findings = KNOWN_FINDING_RULES.map((rule) => ({ rule, severity: "REVIEW" as const, path: `$.synthetic.${rule}` }));
    const text = renderBlockReport(baseEvent({ reason: "secrets_detected_critical", findings }));
    expect(text).toContain("### What each finding means");
    for (const rule of KNOWN_FINDING_RULES) {
      expect(text).toContain(`- **${rule}** — ${RULE_EXPLAINERS[rule]!.what}`);
      expect(text).toContain(RULE_EXPLAINERS[rule]!.fix);
    }
  });

  test("an unrecognized rule id falls back to a generic explainer instead of crashing", () => {
    const text = renderBlockReport(
      baseEvent({ reason: "secrets_detected_critical", findings: [{ rule: "some-future-rule", severity: "REVIEW", path: "$.x" }] }),
    );
    expect(text).toContain("**some-future-rule**");
    expect(text).toMatch(/no specific explainer yet/i);
  });

  test("no findings means no 'What each finding means' subsection", () => {
    const text = renderBlockReport(baseEvent({ findings: undefined }));
    expect(text).not.toContain("### What each finding means");
  });
});

// ---------------------------------------------------------------------------
// recommendedAction: /coach approve renders as a standalone fenced block (G3)
// ---------------------------------------------------------------------------

describe("renderBlockReport: /coach approve command is a standalone fenced block", () => {
  test("the command appears inside its own ```text fence, never inline", () => {
    const text = renderBlockReport(baseEvent({ decision: "pending", reason: "awaiting_approval", requestId: "req-fenced01" }));
    expect(text).toContain("```text\n/coach approve req-fenced01\n```");
    expect(text).not.toContain("`/coach approve req-fenced01`");
  });
});

// ---------------------------------------------------------------------------
// sessionHint: renders under Summary when present (G4)
// ---------------------------------------------------------------------------

describe("renderBlockReport session hint (terminal identity, location-free)", () => {
  test("Session line shows the terminal hint verbatim and nothing about the cwd", () => {
    const text = renderBlockReport(baseEvent({ sessionHint: "zsh — watch — 80×24" }));
    expect(text).toContain("- Session: `zsh — watch — 80×24`");
    expect(text).not.toContain("/tmp/example.skill/SKILL.md · ");
  });

  test("a term-id fallback hint renders the same way", () => {
    const text = renderBlockReport(baseEvent({ sessionHint: "term a1b2c3d4" }));
    expect(text).toContain("- Session: `term a1b2c3d4`");
  });

  test("renderBlockReport prints a Session line under Summary only when sessionHint is present", () => {
    const withHint = renderBlockReport(baseEvent({ sessionHint: "term a1b2c3d4" }));
    const summaryIdx = withHint.indexOf("## Summary");
    const protectedIdx = withHint.indexOf("## What was protected");
    const sessionIdx = withHint.indexOf("- Session: `term a1b2c3d4`");
    expect(sessionIdx).toBeGreaterThan(summaryIdx);
    expect(sessionIdx).toBeLessThan(protectedIdx);

    const withoutHint = renderBlockReport(baseEvent({ sessionHint: undefined }));
    expect(withoutHint).not.toContain("- Session:");
  });
});
