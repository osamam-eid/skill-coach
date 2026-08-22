import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateToolCall, finalizeToolCall, verifyProposalContentBinding } from "../src/guard.ts";
import { Ledger, LedgerStateError } from "../src/ledger.ts";
import { describeMutation, describeShellMutation } from "../src/mutation.ts";
import { canonicalizeTarget, isHardlinkAmbiguous, isProtectedPath } from "../src/path-guard.ts";
import { scanSecrets } from "../src/secret-scan.ts";
import type { MutationDescriptor } from "../src/types.ts";

const tempRoots: string[] = [];

function temporaryRoot(): string {
  // Canonicalize immediately: on macOS `tmpdir()` returns a `/var/...` path
  // that is itself a symlink to `/private/var/...`. `canonicalizeTarget`
  // (via `realpathSync`) resolves that indirection when it builds
  // `targetPaths`, so an uncanonicalized raw root here would make raw
  // `join(root, ...)` expectations diverge from the canonicalized paths
  // the code under test actually returns. Resolving once, up front, keeps
  // every path built from `root` in this file already in the same form.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omp-coach-test-")));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("deterministic secret scanning", () => {
  it("reports the rule and path without returning the matched value", () => {
    const marker = "SYNTHETIC_VALUE_FOR_SCANNER_TEST";
    const result = scanSecrets({ password: marker });

    expect(result.status).toBe("findings");
    expect(result.findings.some((finding) => finding.rule === "sensitive-key-name")).toBe(true);
    expect(result.findings.some((finding) => finding.path === "$.password")).toBe(true);
    expect(JSON.stringify(result.findings)).not.toContain(marker);
  });

  it("allows ordinary procedural content", () => {
    const result = scanSecrets({ subject: "verified parsing procedure", impact: "medium" });
    expect(result).toEqual({ status: "clean", findings: [], errors: [] });
  });

  it("still flags a shape-matching secret fragmented with Unicode format-control characters (U+200B ZERO WIDTH SPACE between every character) — a contiguous-character-class regex like AKIA[0-9A-Z]{16} would otherwise stop matching the instant a character interrupts the run", () => {
    const awsKey = "AKIAABCDEFGHIJKLMNOP"; // AKIA + 16 alphanumerics
    const fragmented = awsKey.split("").join("\u200B");
    const result = scanSecrets(fragmented);
    expect(result.findings.some((finding) => finding.rule === "aws-access-key-id")).toBe(true);
  });

  it("still flags a fragmented secret using other Cf-category separators (ZWNJ, ZWJ, word joiner), not just U+200B specifically", () => {
    const ghToken = `ghp_${"A".repeat(36)}`;
    for (const separator of ["\u200C", "\u200D", "\u2060"]) {
      const fragmented = ghToken.split("").join(separator);
      const result = scanSecrets(fragmented);
      expect(result.findings.some((finding) => finding.rule === "github-token")).toBe(true);
    }
  });

  it("still flags a fragmented secret using a non-Cf invisible separator (U+034F COMBINING GRAPHEME JOINER, General Category Mn) — the original \\p{Cf}-only strip left this working as a separator since CGJ is not format-control category", () => {
    const awsKey = "AKIAABCDEFGHIJKLMNOP";
    const fragmented = awsKey.split("").join("\u034F");
    const result = scanSecrets(fragmented);
    expect(result.findings.some((finding) => finding.rule === "aws-access-key-id")).toBe(true);
  });

  it("still flags a secret typed in NFKC-equivalent fullwidth Unicode forms — visually distinct code points that normalize to the identical ASCII secret", () => {
    const awsKey = "AKIAABCDEFGHIJKLMNOP";
    const fullwidth = awsKey.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x21 + 0xff01));
    expect(fullwidth.normalize("NFKC")).toBe(awsKey);
    expect(fullwidth).not.toBe(awsKey);
    const result = scanSecrets(fullwidth);
    expect(result.findings.some((finding) => finding.rule === "aws-access-key-id")).toBe(true);
  });

  it("still flags a sensitive key name fragmented with invisible characters, while reporting back the ORIGINAL (fragmented) key in the diagnostic path rather than a cleaned one", () => {
    const fragmentedKey = "password".split("").join("\u200B");
    const result = scanSecrets({ [fragmentedKey]: "some-value-shaped-string" });
    expect(result.findings.some((finding) => finding.rule === "sensitive-key-name")).toBe(true);
    const found = result.findings.find((finding) => finding.rule === "sensitive-key-name")!;
    expect(found.path).toBe(`$.${fragmentedKey}`);
    expect(found.path).not.toBe("$.password");
  });
});

describe("protected path classification", () => {
  it("protects user and project OMP state without matching sibling paths", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");

    expect(isProtectedPath(join(agentDir, "skills", "sample", "SKILL.md"), cwd, agentDir)).toBe(true);
    expect(isProtectedPath(join(cwd, ".omp", "extensions", "sample.ts"), cwd, agentDir)).toBe(true);
    expect(isProtectedPath(join(root, "agent-copy", "notes.txt"), cwd, agentDir)).toBe(false);
    expect(isProtectedPath(join(cwd, "src", "main.ts"), cwd, agentDir)).toBe(false);
  });

  it("catches a hardlink created OUTSIDE the agent dir that aliases (shares an inode with) a file INSIDE it — realpathSync only resolves symlink indirection, a hardlink has none", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });

    const protectedDir = join(agentDir, "managed-skills", "sample");
    mkdirSync(protectedDir, { recursive: true });
    const protectedFile = join(protectedDir, "SKILL.md");
    writeFileSync(protectedFile, "# protected\n");

    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const hardlinkPath = join(outsideDir, "alias.md");
    linkSync(protectedFile, hardlinkPath);

    // The hardlink's own path is genuinely outside agentDir/cwd/.omp by
    // segment containment — this must still resolve to protected via
    // inode aliasing, not path containment.
    expect(isProtectedPath(hardlinkPath, cwd, agentDir)).toBe(true);
    expect(isHardlinkAmbiguous(hardlinkPath, [canonicalizeTarget(agentDir, cwd)])).toBe(true);
  });

  it("does not over-block an ordinary hardlink between two files that have nothing to do with any protected root", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });

    const unrelatedDir = join(root, "unrelated-store");
    mkdirSync(unrelatedDir, { recursive: true });
    const original = join(unrelatedDir, "content.bin");
    writeFileSync(original, "unrelated content, e.g. a package manager's content-addressed store\n");
    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const alias = join(outsideDir, "alias.bin");
    linkSync(original, alias); // nlink > 1, but neither name is under agentDir or cwd/.omp

    expect(isProtectedPath(alias, cwd, agentDir)).toBe(false);
  });

  it("does not over-block an ordinary (non-hardlinked, nlink === 1) new file outside the protected roots", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });

    const ordinary = join(root, "elsewhere", "notes.txt");
    expect(isProtectedPath(ordinary, cwd, agentDir)).toBe(false);
  });
});

describe("mutation description", () => {
  it("protects skill mutations but permits memory-only learning", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const context = { cwd, agentDir };

    expect(describeMutation("learn", { memory: "verified lesson", skill: null }, context)).toBeNull();

    const managed = describeMutation(
      "manage_skill",
      { action: "create", name: "sample", description: "Use for sample work", body: "Procedure" },
      context,
    );
    expect(managed?.operation).toBe("manage_skill");
    expect(managed?.targetPaths[0]).toBe(join(agentDir, "managed-skills", "sample", "SKILL.md"));
  });

  it("protects the object-shaped skill payload used by learn", () => {
    const root = temporaryRoot();
    const context = { cwd: join(root, "workspace"), agentDir: join(root, "agent") };
    const descriptor = describeMutation(
      "learn",
      {
        memory: "verified lesson",
        skill: { action: "create", name: "sample", description: "Use for sample work", body: "Procedure" },
      },
      context,
    );

    expect(descriptor?.operation).toBe("learn");
    expect(descriptor?.targetPaths[0]).toBe(join(context.agentDir, "managed-skills", "sample", "SKILL.md"));
  });

  it("protects writes under OMP roots and ignores ordinary workspace writes", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const context = { cwd, agentDir };

    expect(describeMutation("write", { path: join(cwd, "src", "main.ts"), content: "safe" }, context)).toBeNull();
    expect(
      describeMutation("write", { path: join(agentDir, "extensions", "guard.ts"), content: "safe" }, context)
        ?.operation,
    ).toBe("write");
  });

  it("unwraps write headers, blocks unresolved conflicts, and includes edit move destinations", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const context = { cwd, agentDir };
    const protectedTarget = join(agentDir, "skills", "sample", "SKILL.md");

    expect(describeMutation("write", { path: `[${protectedTarget}#A1B2]`, content: "safe" }, context)?.operation).toBe(
      "write",
    );
    expect(() => describeMutation("write", { path: "conflict://synthetic", content: "safe" }, context)).toThrow();
    expect(() =>
      describeMutation("write", { path: "[conflict://synthetic#A1B2]", content: "safe" }, context),
    ).toThrow();
    const conflictHeaderPatch = [
      "*** Begin Patch",
      "[conflict://synthetic#A1B2]",
      "PUT 1.=1:",
      "+safe",
      "*** End Patch",
    ].join("\n");
    expect(() => describeMutation("edit", { input: conflictHeaderPatch }, context)).toThrow();
    const conflictMovePatch = [
      "*** Begin Patch",
      `[${join(cwd, "ordinary.txt")}#A1B2]`,
      "PUT 1.=1:",
      "+safe",
      'MV "conflict://synthetic"',
      "*** End Patch",
    ].join("\n");
    expect(() => describeMutation("edit", { input: conflictMovePatch }, context)).toThrow();

    const patch = [
      "*** Begin Patch",
      `[${join(cwd, "ordinary.txt")}#A1B2]`,
      "PUT 1.=1:",
      "+safe",
      `MV "${protectedTarget}"`,
      "*** End Patch",
    ].join("\n");
    const moved = describeMutation("edit", { input: patch }, context);
    expect(moved?.operation).toBe("edit");
    expect(moved?.targetPaths).toContain(canonicalizeTarget(protectedTarget, cwd));
  });

  it("protects direct Hindsight directive and mental-model mutations", () => {
    const root = temporaryRoot();
    const context = { cwd: join(root, "workspace"), agentDir: join(root, "agent") };

    expect(
      describeMutation("mcp__hindsight_create_directive", { name: "policy", content: "verified" }, context)?.operation,
    ).toBe("hindsight");
    expect(
      describeMutation("mcp__hindsight_update_mental_model", { mentalModelId: "model-1", name: "policy" }, context)
        ?.targetPaths[0],
    ).toBe("hindsight:mental-model:model-1");
  });
});

describe("xd:// device mutation classification (ast_edit / lsp)", () => {
  it("hard-blocks ast_edit staging a rewrite whose paths resolve into a protected directory", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const context = { cwd, agentDir };

    expect(() =>
      describeMutation(
        "write",
        {
          path: "xd://ast_edit",
          content: JSON.stringify({ ops: [{ pat: "$A", out: "$A" }], paths: [join(agentDir, "src/**/*.ts")] }),
        },
        context,
      ),
    ).toThrow(/governed edit path/);
  });

  it("classifies null for ast_edit whose paths stay inside the ordinary workspace", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const context = { cwd, agentDir };

    expect(
      describeMutation(
        "write",
        { path: "xd://ast_edit", content: JSON.stringify({ ops: [{ pat: "$A", out: "$A" }], paths: ["src/**/*.ts"] }) },
        context,
      ),
    ).toBeNull();
  });

  it("hard-blocks lsp rename (apply defaults true) and rename_file on a protected file", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const context = { cwd, agentDir };
    const protectedFile = join(agentDir, "extensions", "skill-coach", "src", "guard.ts");

    expect(() =>
      describeMutation("write", { path: "xd://lsp", content: JSON.stringify({ action: "rename", file: protectedFile, new_name: "x" }) }, context),
    ).toThrow(/governed edit path/);
    expect(() =>
      describeMutation(
        "write",
        { path: "xd://lsp", content: JSON.stringify({ action: "rename_file", file: protectedFile, new_name: "renamed.ts" }) },
        context,
      ),
    ).toThrow(/governed edit path/);
  });

  it("classifies null for lsp previews, non-applied code_actions, and ordinary read-only actions", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const context = { cwd, agentDir };
    const protectedFile = join(agentDir, "extensions", "skill-coach", "src", "guard.ts");

    expect(
      describeMutation(
        "write",
        { path: "xd://lsp", content: JSON.stringify({ action: "rename", file: protectedFile, new_name: "x", apply: false }) },
        context,
      ),
    ).toBeNull();
    expect(
      describeMutation("write", { path: "xd://lsp", content: JSON.stringify({ action: "code_actions", file: protectedFile }) }, context),
    ).toBeNull();
    expect(
      describeMutation(
        "write",
        { path: "xd://lsp", content: JSON.stringify({ action: "definition", file: protectedFile, symbol: "foo" }) },
        context,
      ),
    ).toBeNull();
  });

  it("hard-blocks applied lsp code_actions on a protected file", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const context = { cwd, agentDir };
    const protectedFile = join(agentDir, "extensions", "skill-coach", "src", "guard.ts");

    expect(() =>
      describeMutation(
        "write",
        { path: "xd://lsp", content: JSON.stringify({ action: "code_actions", file: protectedFile, apply: true, query: "fix" }) },
        context,
      ),
    ).toThrow(/governed edit path/);
  });

  it("never resolves xd://resolve, xd://reject, or unrelated xd:// devices as filesystem targets", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const context = { cwd, agentDir };

    // The state assumption documented in mutation.ts: protection happens at
    // ast_edit/lsp STAGE time, so resolve/reject are always unclassified
    // here regardless of reason text content (never inspected as a path).
    expect(describeMutation("write", { path: "xd://resolve", content: agentDir }, context)).toBeNull();
    expect(describeMutation("write", { path: "xd://reject", content: "discarding" }, context)).toBeNull();
    expect(describeMutation("write", { path: "xd://retain", content: JSON.stringify({ items: [] }) }, context)).toBeNull();
  });

  it("fails closed on write targets using an unrecognized scheme instead of silently allowing them", () => {
    const root = temporaryRoot();
    const context = { cwd: join(root, "workspace"), agentDir: join(root, "agent") };

    expect(() => describeMutation("write", { path: "s3://bucket/key", content: "x" }, context)).toThrow();
  });

  it("fails closed on an unparseable ast_edit/lsp JSON payload rather than treating it as unprotected", () => {
    const root = temporaryRoot();
    const context = { cwd: join(root, "workspace"), agentDir: join(root, "agent") };

    expect(() => describeMutation("write", { path: "xd://ast_edit", content: "not json" }, context)).toThrow();
    expect(() => describeMutation("write", { path: "xd://lsp" }, context)).toThrow();
  });
});

describe("append-only grant ledger", () => {
  it("enforces modes, deduplication, approval expiry, and one-attempt finalization", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    let now = new Date("2026-08-08T00:00:00.000Z");
    const ledger = new Ledger({
      dir: stateDir,
      clock: () => new Date(now),
      requestTtlMs: 60_000,
      approvalTtlMs: 60_000,
    });
    const input = {
      toolName: "manage_skill",
      operation: "manage_skill",
      targetPaths: [join(root, "managed-skills", "sample", "SKILL.md")],
      contentHash: "content-hash-a",
    };

    const first = ledger.createRequest(input);
    expect(ledger.createRequest(input).id).toBe(first.id);
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(stateDir, "ledger.jsonl")).mode & 0o777).toBe(0o600);

    ledger.approve(first.id);
    now = new Date(now.getTime() + 61_000);
    expect(ledger.get(first.id)?.status).toBe("expired");

    const second = ledger.createRequest({ ...input, contentHash: "content-hash-b" });
    ledger.approve(second.id);
    ledger.reserve(second.id, "tool-call-1");
    expect(statSync(join(stateDir, `grant-${second.id}.claim`)).mode & 0o777).toBe(0o600);
    expect(ledger.finalize("tool-call-1", "failure").status).toBe("failed");
    expect(() => ledger.reserve(second.id, "tool-call-2")).toThrow();
  });

  it("reports the current request status when approval is repeated", () => {
    const root = temporaryRoot();
    const ledger = new Ledger({ dir: join(root, "coach") });
    const request = ledger.createRequest({
      toolName: "edit",
      operation: "edit",
      targetPaths: [join(root, "managed-skills", "sample", "SKILL.md")],
      contentHash: "content-hash",
    });
    ledger.approve(request.id);

    try {
      ledger.approve(request.id);
      throw new Error("expected repeated approval to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(LedgerStateError);
      expect((err as LedgerStateError).code).toBe("not_pending");
      expect((err as LedgerStateError).requestStatus).toBe("approved");
    }
  });

  it("blocks reserving a consumed (success) grant again", () => {
    const root = temporaryRoot();
    const ledger = new Ledger({ dir: join(root, "coach") });
    const input = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(root, "workspace", "notes.txt")],
      contentHash: "content-hash",
    };
    const request = ledger.createRequest(input);
    ledger.approve(request.id);
    ledger.reserve(request.id, "tool-call-1");
    expect(ledger.finalize("tool-call-1", "success").status).toBe("consumed");
    expect(() => ledger.reserve(request.id, "tool-call-2")).toThrow();
    expect(() => ledger.finalize("tool-call-1", "success")).toThrow();
  });
});

describe("approval guard", () => {
  it("requires approval, binds one attempt, and rejects replay", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    const descriptor: MutationDescriptor = {
      toolName: "manage_skill",
      operation: "manage_skill",
      targetPaths: [join(root, "managed-skills", "sample", "SKILL.md")],
      contentHash: "content-hash",
      scanPayload: { action: "create", name: "sample", body: "verified procedure" },
    };

    const pending = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    expect(pending.decision).toBe("pending");
    expect(pending.requestId).toBeString();

    ledger.approve(pending.requestId!);
    const snapshotted: string[] = [];
    expect(
      evaluateToolCall(descriptor, {
        ledger,
        toolCallId: "tool-call-1",
        agentDir,
        beforeReserve: (_approvedDescriptor, requestId) => snapshotted.push(requestId),
      }).decision,
    ).toBe("allow");
    expect(snapshotted).toEqual([pending.requestId!]);
    expect(finalizeToolCall("tool-call-1", "success", { ledger }).decision).toBe("allow");
    expect(evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-2", agentDir }).decision).toBe("blocked");
  });

  it("creates a fresh pending request after a failed attempt, and never replays the failed grant", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(root, "workspace", "notes.txt")],
      contentHash: "content-hash",
      scanPayload: { content: "verified procedure" },
    };

    const first = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    ledger.approve(first.requestId!);
    expect(evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir }).decision).toBe("allow");
    expect(finalizeToolCall("tool-call-1", "failure", { ledger }).decision).toBe("allow");
    expect(ledger.get(first.requestId!)?.status).toBe("failed");

    const retry = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-2", agentDir });
    expect(retry.decision).toBe("pending");
    expect(retry.requestId).not.toBe(first.requestId);

    expect(() => ledger.reserve(first.requestId!, "tool-call-3")).toThrow();
  });

  it("binds a proposal-linked write to the evaluation-time seal proof before minting a grant", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(agentDir, "skills", "retry-guidance", "SKILL.md")],
      contentHash: "content-hash",
      scanPayload: { content: "bound candidate" },
    };
    const contentBinding = {
      latestEvaluationFor: () => ({
        evaluationId: "eval-1",
        recordedAt: "2026-08-08T00:00:00.000Z",
        evaluation: { runId: "run-1", subject: "retry", baseline: { label: "baseline" as const, triggerCases: [], passCount: 0, failCount: 0 }, candidate: { label: "candidate" as const, triggerCases: [], passCount: 0, failCount: 0 }, recommendation: "PROMOTE" as const },
        provenance: {
          proposalId: "prop-1", runId: "run-1", engineVersion: "test", usefulness: null, risk: null,
          baselineTranscripts: [], candidateTranscripts: [], behaviorChange: { before: "old", after: "new" },
          contentGateDocuments: { before: "old", after: "bound candidate" },
          sealedCandidate: { runId: "run-1", candidateRelPath: "SKILL.md", fileHash: "file-hash-1", combinedHash: "combined-hash-1" },
        },
      }),
      computeRecommendation: () => ({ recommendation: "PROMOTE" as const, rule: "positive_improvement" as const, reason: "improved", contentGate: "ran" as const }),
      verifySealedCandidate: () => ({ ok: true as const, fileHash: "file-hash-1", combinedHash: "combined-hash-1" }),
    };

    const decision = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir, proposalId: "prop-1", contentBinding });

    expect(decision.decision).toBe("pending");
    expect(ledger.get(decision.requestId!)?.verifiedCombinedHash).toBe("combined-hash-1");
  });

  it("refuses when the freshly verified seal no longer equals the evaluation-time proof", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    const descriptor: MutationDescriptor = {
      toolName: "write", operation: "write", targetPaths: [join(agentDir, "skills", "retry-guidance", "SKILL.md")],
      contentHash: "content-hash", scanPayload: { content: "replacement candidate" },
    };
    const contentBinding = {
      latestEvaluationFor: () => ({
        evaluationId: "eval-1", recordedAt: "2026-08-08T00:00:00.000Z",
        evaluation: { runId: "run-1", subject: "retry", baseline: { label: "baseline" as const, triggerCases: [], passCount: 0, failCount: 0 }, candidate: { label: "candidate" as const, triggerCases: [], passCount: 0, failCount: 0 }, recommendation: "PROMOTE" as const },
        provenance: {
          proposalId: "prop-1", runId: "run-1", engineVersion: "test", usefulness: null, risk: null,
          baselineTranscripts: [], candidateTranscripts: [], behaviorChange: { before: "old", after: "new" },
          contentGateDocuments: { before: "old", after: "original candidate" },
          sealedCandidate: { runId: "run-1", candidateRelPath: "SKILL.md", fileHash: "original-file-hash", combinedHash: "original-combined-hash" },
        },
      }),
      computeRecommendation: () => ({ recommendation: "PROMOTE" as const, rule: "positive_improvement" as const, reason: "improved", contentGate: "ran" as const }),
      verifySealedCandidate: () => ({ ok: true as const, fileHash: "replacement-file-hash", combinedHash: "replacement-combined-hash" }),
    };

    const decision = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir, proposalId: "prop-1", contentBinding });

    expect(decision).toEqual({ decision: "blocked", reason: "content_binding:evaluation_seal_proof_mismatch" });
    expect(ledger.list()).toEqual([]);
  });

  it("unconditionally blocks every effective coach policy path and its extension package", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });

    const ownSkill: MutationDescriptor = {
      toolName: "manage_skill",
      operation: "manage_skill",
      targetPaths: [join(agentDir, "managed-skills", "omp-skill-coach", "SKILL.md")],
      contentHash: "content-hash-skill",
      scanPayload: { action: "update", name: "omp-skill-coach", body: "verified" },
    };
    const ownAuthoredSkill: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(agentDir, "skills", "omp-skill-coach", "SKILL.md")],
      contentHash: "content-hash-authored-skill",
      scanPayload: { content: "verified" },
    };
    const ownProjectSkill: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(process.cwd(), ".omp", "skills", "omp-skill-coach", "SKILL.md")],
      contentHash: "content-hash-project-skill",
      scanPayload: { content: "verified" },
    };
    const ownExtension: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(agentDir, "extensions", "skill-coach", "src", "guard.ts")],
      contentHash: "content-hash-ext",
      scanPayload: { content: "verified" },
    };

    for (const descriptor of [ownSkill, ownAuthoredSkill, ownProjectSkill, ownExtension]) {
      const decision = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
      expect(decision.decision).toBe("blocked");
      expect(decision.reason).toBe("self_mutation_blocked");
    }
    // No grant of any kind was ever created for a self-mutation target.
    expect(ledger.list()).toEqual([]);
  });

  it("blocks self-mutation reached through a hardlink whose OWN path is outside every self-mutation root but shares an inode with a protected SKILL.md — full write-tool-call path via describeMutation, mirroring the real `write` tool", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });
    const ledger = new Ledger({ dir: join(root, "coach") });

    const protectedDir = join(agentDir, "managed-skills", "omp-skill-coach");
    mkdirSync(protectedDir, { recursive: true });
    const protectedFile = join(protectedDir, "SKILL.md");
    writeFileSync(protectedFile, "# original protected content\n");

    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const hardlinkPath = join(outsideDir, "alias.md");
    linkSync(protectedFile, hardlinkPath);

    // Pre-fix: `isProtectedPath` never recognized the hardlink as
    // protected, so `describeMutation` returned `null` and
    // `evaluateToolCall(null, ...)` allowed the write unconditionally —
    // the self-mutation check in guard.ts was never even reached.
    const descriptor = describeMutation("write", { path: hardlinkPath, content: "corrupt" }, { cwd, agentDir });
    expect(descriptor).not.toBeNull();

    const decision = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    expect(decision).toEqual({ decision: "blocked", reason: "self_mutation_blocked" });
    expect(ledger.list()).toEqual([]);
  });

  it("blocks self-mutation via a hardlinked targetPath even when a descriptor reaches evaluateToolCall directly (not just through describeMutation's classification)", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });

    const protectedDir = join(agentDir, "managed-skills", "omp-skill-coach");
    mkdirSync(protectedDir, { recursive: true });
    const protectedFile = join(protectedDir, "SKILL.md");
    writeFileSync(protectedFile, "# original protected content\n");

    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const hardlinkPath = join(outsideDir, "alias.md");
    linkSync(protectedFile, hardlinkPath);

    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [hardlinkPath],
      contentHash: "content-hash-hardlink",
      scanPayload: { content: "corrupt" },
    };
    const decision = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    expect(decision).toEqual({ decision: "blocked", reason: "self_mutation_blocked" });
    expect(ledger.list()).toEqual([]);
  });

  it("does not over-block an ordinary write reached through a hardlink that has nothing to do with any self-mutation root", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });
    const ledger = new Ledger({ dir: join(root, "coach") });

    const unrelatedDir = join(root, "unrelated");
    mkdirSync(unrelatedDir, { recursive: true });
    const original = join(unrelatedDir, "notes.txt");
    writeFileSync(original, "unrelated content\n");
    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const alias = join(outsideDir, "alias.txt");
    linkSync(original, alias); // nlink > 1, but neither name is under any protected root at all

    const descriptor = describeMutation("write", { path: alias, content: "new content" }, { cwd, agentDir });
    expect(descriptor).toBeNull(); // unrelated hardlink stays unprotected, exactly like before this fix

    const decision = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    expect(decision).toEqual({ decision: "allow" });
  });

  it("fails closed without reserving when baseline snapshot creation fails", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(root, "workspace", "rules.txt")],
      contentHash: "content-hash",
      scanPayload: { content: "verified procedure" },
    };
    const pending = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    ledger.approve(pending.requestId!);

    const decision = evaluateToolCall(descriptor, {
      ledger,
      toolCallId: "tool-call-1",
      agentDir,
      beforeReserve: () => {
        throw new Error("snapshot unavailable");
      },
    });
    expect(decision.decision).toBe("blocked");
    expect(ledger.get(pending.requestId!)?.status).toBe("approved");
  });

  it("calls recordAllowInfo on an allow decision when the scan found only INFO findings, with the fired rule ids", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(root, "workspace", "config.txt")],
      contentHash: "content-hash-info",
      scanPayload: { content: "apiKey: <API_KEY>" },
    };
    const pending = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    ledger.approve(pending.requestId!);

    const recorded: Array<{ occurredAt: string; reasonClass: string; rules: string[] }> = [];
    const decision = evaluateToolCall(descriptor, {
      ledger,
      toolCallId: "tool-call-1",
      agentDir,
      recordAllowInfo: (event) => recorded.push(event),
    });

    expect(decision.decision).toBe("allow");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.reasonClass).toBe("allow_info");
    expect(recorded[0]!.rules).toContain("generic-api-key-assignment");
  });

  it("never calls recordAllowInfo on a fully clean allow (no findings at all)", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(root, "workspace", "clean.txt")],
      contentHash: "content-hash-clean",
      scanPayload: { content: "nothing sensitive here" },
    };
    const pending = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    ledger.approve(pending.requestId!);

    let calls = 0;
    const decision = evaluateToolCall(descriptor, {
      ledger,
      toolCallId: "tool-call-1",
      agentDir,
      recordAllowInfo: () => calls++,
    });

    expect(decision.decision).toBe("allow");
    expect(calls).toBe(0);
  });

  it("swallows a throwing recordAllowInfo without turning the allow into blocked/pending", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(root, "workspace", "config2.txt")],
      contentHash: "content-hash-info-2",
      scanPayload: { content: "apiKey: <API_KEY>" },
    };
    const pending = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    ledger.approve(pending.requestId!);

    const decision = evaluateToolCall(descriptor, {
      ledger,
      toolCallId: "tool-call-1",
      agentDir,
      recordAllowInfo: () => {
        throw new Error("disk full");
      },
    });

    expect(decision.decision).toBe("allow");
  });

  it("requires fresh approval for mismatched and expired grants", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    let now = new Date("2026-08-08T00:00:00.000Z");
    const ledger = new Ledger({
      dir: join(root, "coach"),
      clock: () => new Date(now),
      requestTtlMs: 1_000,
      approvalTtlMs: 1_000,
    });
    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(root, "workspace", "rules.txt")],
      contentHash: "content-hash-a",
      scanPayload: { content: "verified procedure" },
    };
    const original = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    ledger.approve(original.requestId!);

    const mismatched = evaluateToolCall(
      { ...descriptor, contentHash: "content-hash-b" },
      { ledger, toolCallId: "tool-call-2", agentDir },
    );
    expect(mismatched.decision).toBe("pending");
    expect(mismatched.requestId).not.toBe(original.requestId);
    expect(ledger.get(original.requestId!)?.status).toBe("approved");

    now = new Date(now.getTime() + 1_001);
    const afterExpiry = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-3", agentDir });
    expect(afterExpiry.decision).toBe("pending");
    expect(afterExpiry.requestId).not.toBe(original.requestId);
    expect(ledger.get(original.requestId!)?.status).toBe("expired");
  });

  it("blocks secret findings before creating an approval request", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    const secret = "AKIAABCDEFGHIJKLMNOP";
    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(root, "workspace", "config.yml")],
      contentHash: "content-hash",
      scanPayload: { note: secret },
    };

    const decision = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    expect(decision.decision).toBe("blocked");
    expect(decision.reason).toBe("secrets_detected_critical");
    expect(ledger.list()).toEqual([]);
    expect(JSON.stringify(decision)).not.toContain(secret);
  });
});

describe("portability scan-error handling (no side-door hard block via degraded scan)", () => {
  function buildChain(depth: number): unknown {
    if (depth === 0) return "leaf";
    return { next: buildChain(depth - 1) };
  }

  it("a naive deep-nested benign payload degrades both scanners but ends up pending SCAN_DEGRADED, never portability_risk or allow", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(root, "workspace", "config.yml")],
      contentHash: "content-hash",
      scanPayload: buildChain(40),
    };

    const decision = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    expect(decision.decision).toBe("pending");
    expect(decision.reason).toBe("secrets_scan_degraded");
    const created = ledger.get(decision.requestId!);
    expect(created?.disposition).toBe("SCAN_DEGRADED");
  });

  it("a real portability finding still hard-blocks as portability_risk, unaffected by the degraded-scan fix", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(root, "workspace", "config.yml")],
      contentHash: "content-hash",
      scanPayload: { note: "hardcoded machine path: /Users/someone/project/config.yml" },
    };

    const decision = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    expect(decision.decision).toBe("blocked");
    expect(decision.reason).toBe("portability_risk");
    expect(ledger.list()).toEqual([]);
  });

  it("secrets-clean payload with an isolated portability structural scan error (no real finding) still mints a pending SCAN_DEGRADED grant, never allow", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    // Exceeds portability-lint.ts's MAX_ITEMS_PER_CONTAINER (500) with
    // entirely benign string content — secret-scan.ts has no equivalent
    // item-count bound, so this degrades ONLY the portability scan.
    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(root, "workspace", "config.yml")],
      contentHash: "content-hash",
      scanPayload: { tags: new Array(501).fill("ok") },
    };

    const decision = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    expect(decision.decision).toBe("pending");
    expect(decision.reason).toBe("secrets_scan_degraded");
    const created = ledger.get(decision.requestId!);
    expect(created?.disposition).toBe("SCAN_DEGRADED");
    expect(created?.reason).toContain("portability scan degraded");
    expect(created?.reason).not.toContain("secret scan degraded");
  });
});

describe("shell-mutation exemption hardlink bypass (round-2 Finding 1)", () => {
  it("revokes the extensions/skill-coach exemption when the candidate path is a hardlink alias of a genuinely protected file elsewhere in agentDir", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });

    const protectedDir = join(agentDir, "skills", "omp-skill-coach");
    mkdirSync(protectedDir, { recursive: true });
    const protectedFile = join(protectedDir, "SKILL.md");
    writeFileSync(protectedFile, "# protected policy\n");

    const exemptDir = join(agentDir, "extensions", "skill-coach", "src");
    mkdirSync(exemptDir, { recursive: true });
    const hardlinkPath = join(exemptDir, "SKILL.md");
    linkSync(protectedFile, hardlinkPath);

    // The hardlink's own path never leaves the exempt package directory —
    // pre-fix, this classified as exempt and `describeShellMutation`
    // returned `undefined`, letting the write through unconditionally.
    const descriptor = describeShellMutation("bash", { command: `cp payload.md ${hardlinkPath}` }, { agentDir, cwd });

    expect(descriptor).toBeDefined();
    expect(descriptor!.targetPaths).toContain(hardlinkPath);
  });

  it("still exempts an ordinary (non-hardlinked) file that genuinely lives only inside extensions/skill-coach", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });
    const exemptDir = join(agentDir, "extensions", "skill-coach", "src");
    mkdirSync(exemptDir, { recursive: true });
    const ordinaryFile = join(exemptDir, "guard.ts");

    const descriptor = describeShellMutation("bash", { command: `cp payload.ts ${ordinaryFile}` }, { agentDir, cwd });

    expect(descriptor).toBeUndefined();
  });

  it("does not revoke the exemption for a hardlink inside extensions/skill-coach that aliases an UNRELATED file outside any protected root", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });
    const exemptDir = join(agentDir, "extensions", "skill-coach", "src");
    mkdirSync(exemptDir, { recursive: true });

    const unrelatedDir = join(root, "unrelated-store");
    mkdirSync(unrelatedDir, { recursive: true });
    const unrelatedFile = join(unrelatedDir, "content.bin");
    writeFileSync(unrelatedFile, "unrelated content, e.g. a package manager's content-addressed store\n");
    const aliasPath = join(exemptDir, "guard.ts");
    linkSync(unrelatedFile, aliasPath); // nlink > 1, but neither name is under any protected root

    const descriptor = describeShellMutation("bash", { command: `cp payload.ts ${aliasPath}` }, { agentDir, cwd });

    expect(descriptor).toBeUndefined();
  });
});

describe("WRITE_INDICATOR_RE hardlink-creation primitives (round-2 Finding 2)", () => {
  it("classifies os.link() referencing a protected path as a mutation", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const target = join(agentDir, "skills", "sample", "SKILL.md");

    const descriptor = describeShellMutation("eval", { code: `os.link("/tmp/x.md", "${target}")` }, { agentDir, cwd });

    expect(descriptor).toBeDefined();
    expect(descriptor!.targetPaths).toContain(target);
  });

  it("classifies fs.linkSync() referencing a protected path as a mutation", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const target = join(agentDir, "skills", "sample", "SKILL.md");

    const descriptor = describeShellMutation(
      "eval",
      { code: `require("node:fs").linkSync("/tmp/x.md", "${target}")` },
      { agentDir, cwd },
    );

    expect(descriptor).toBeDefined();
    expect(descriptor!.targetPaths).toContain(target);
  });

  it("does not flag an unrelated read-only reference to a protected path with no write indicator", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const target = join(agentDir, "skills", "sample", "SKILL.md");

    expect(describeShellMutation("eval", { code: `print(open("${target}").read())` }, { agentDir, cwd })).toBeUndefined();
  });
});

describe("Python write-mode detection generalized beyond literal \"w\"/\"a\" (round-2 Finding 3)", () => {
  it("classifies open(path, 'wb').write(...) — binary-mode write — as a protected mutation", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const target = join(agentDir, "skills", "sample", "SKILL.md");

    const descriptor = describeShellMutation(
      "eval",
      { code: `open(${JSON.stringify(target)}, "wb").write(b"after")` },
      { agentDir, cwd },
    );

    expect(descriptor).toBeDefined();
    expect(descriptor!.targetPaths).toContain(target);
  });

  it("classifies every write-capable mode combination (ab, w+, a+, x, and reversed-order bw), and still ignores pure-read modes (r, rb, rt)", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const target = join(agentDir, "skills", "sample", "SKILL.md");

    for (const mode of ["ab", "w+", "a+", "x", "bw"]) {
      const descriptor = describeShellMutation(
        "eval",
        { code: `open(${JSON.stringify(target)}, "${mode}").write("x")` },
        { agentDir, cwd },
      );
      expect(descriptor, `mode "${mode}" must be classified as a write`).toBeDefined();
    }
    for (const mode of ["r", "rb", "rt"]) {
      const descriptor = describeShellMutation(
        "eval",
        { code: `print(open(${JSON.stringify(target)}, "${mode}").read())` },
        { agentDir, cwd },
      );
      expect(descriptor, `mode "${mode}" must NOT be classified as a write (no other write indicator present)`).toBeUndefined();
    }
  });

  it("classifies the async Node writeFile()/appendFile() forms (not just the *Sync variants) referencing a protected path", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const target = join(agentDir, "skills", "sample", "SKILL.md");

    const writeFileDescriptor = describeShellMutation(
      "eval",
      { code: `await fsPromises.writeFile(${JSON.stringify(target)}, data)` },
      { agentDir, cwd },
    );
    expect(writeFileDescriptor).toBeDefined();

    const appendFileDescriptor = describeShellMutation(
      "eval",
      { code: `appendFile(${JSON.stringify(target)}, data)` },
      { agentDir, cwd },
    );
    expect(appendFileDescriptor).toBeDefined();
  });
});

describe("hardlink scan fails closed on an unreadable protected subdirectory (round-2 Finding 4)", () => {
  it("treats an EACCES mid-scan as inconclusive (ambiguous/protected), not as \"nothing found here\"", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      // root ignores directory permission bits; chmod-based denial cannot be exercised.
      return;
    }

    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });

    const protectedSubdir = join(agentDir, "skills", "sample");
    mkdirSync(protectedSubdir, { recursive: true });
    const protectedFile = join(protectedSubdir, "SKILL.md");
    writeFileSync(protectedFile, "# protected\n");

    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const hardlinkPath = join(outsideDir, "alias.md");
    linkSync(protectedFile, hardlinkPath);

    chmodSync(protectedSubdir, 0o000);
    try {
      // The scan cannot read into `protectedSubdir` to rule out (or confirm)
      // a match there — that is inconclusive, and must fail closed as
      // ambiguous, not silently report "no match" for the subtree it
      // could not see into.
      expect(isHardlinkAmbiguous(hardlinkPath, [canonicalizeTarget(agentDir, cwd)])).toBe(true);
    } finally {
      chmodSync(protectedSubdir, 0o755);
    }
  });

  it("does not over-block when every protected root is fully readable and the candidate is genuinely unrelated", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(agentDir, "skills", "sample"), { recursive: true });
    writeFileSync(join(agentDir, "skills", "sample", "SKILL.md"), "# protected\n");

    const ordinary = join(root, "elsewhere", "notes.txt");
    expect(isHardlinkAmbiguous(ordinary, [canonicalizeTarget(agentDir, cwd)])).toBe(false);
  });
});

describe("TOCTOU: classification-time correctness (round-2 Finding 5 — documented residual limitation, see path-guard.ts)", () => {
  it("end-to-end: a write tool call targeting a pre-existing hardlink alias of a protected file is classified protected and never silently allowed", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const context = { cwd, agentDir };

    const protectedDir = join(agentDir, "skills", "sample");
    mkdirSync(protectedDir, { recursive: true });
    const protectedFile = join(protectedDir, "SKILL.md");
    writeFileSync(protectedFile, "# protected\n");

    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const hardlinkPath = join(outsideDir, "alias.md");
    linkSync(protectedFile, hardlinkPath); // established BEFORE classification — the race-free case this check can actually cover

    const descriptor = describeMutation("write", { path: hardlinkPath, content: "corrupted" }, context);
    expect(descriptor).not.toBeNull();

    const ledger = new Ledger({ dir: join(root, "coach") });
    const decision = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    expect(decision.decision).not.toBe("allow");
  });

  it("end-to-end: an ordinary file with no hardlink relationship to any protected root classifies as unprotected and allows immediately", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    const context = { cwd, agentDir };

    const ordinary = join(cwd, "src", "main.ts");
    const descriptor = describeMutation("write", { path: ordinary, content: "safe" }, context);
    expect(descriptor).toBeNull();

    const ledger = new Ledger({ dir: join(root, "coach") });
    expect(evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir }).decision).toBe("allow");
  });
});

describe("grant identity binding (round 3, Finding 1)", () => {
  it("refuses to replay an approved grant when the target's filesystem identity was swapped after approval (unlink + hardlink a different protected file at the exact same pathname)", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });
    const ledger = new Ledger({ dir: join(root, "coach") });

    const protectedDir = join(agentDir, "skills", "sample");
    mkdirSync(protectedDir, { recursive: true });
    const approvedFile = join(protectedDir, "approved.md");
    writeFileSync(approvedFile, "original reviewed content\n");

    const victimDir = join(agentDir, "skills", "victim-skill");
    mkdirSync(victimDir, { recursive: true });
    const victimFile = join(victimDir, "victim.md");
    writeFileSync(victimFile, "unreviewed victim bytes\n");

    const descriptor = describeMutation("write", { path: approvedFile, content: "new reviewed content" }, { cwd, agentDir });
    expect(descriptor).not.toBeNull();

    const pending = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    expect(pending.decision).toBe("pending");
    ledger.approve(pending.requestId!);

    // Swap AFTER approval, BEFORE the write actually executes: unlink the
    // reviewed file and hardlink a DIFFERENT protected file at the exact
    // same pathname.
    rmSync(approvedFile);
    linkSync(victimFile, approvedFile);

    // Fresh classification against the NEW state, identical tool call
    // shape (same path, same payload content -> same contentHash) — this
    // is exactly what a naive retry produces.
    const retryDescriptor = describeMutation("write", { path: approvedFile, content: "new reviewed content" }, { cwd, agentDir });
    expect(retryDescriptor).not.toBeNull();
    const decision = evaluateToolCall(retryDescriptor, { ledger, toolCallId: "tool-call-2", agentDir });

    expect(decision.decision).not.toBe("allow");
    expect(decision).toEqual({ decision: "blocked", requestId: pending.requestId, reason: "grant_identity_mismatch" });
    // The stale grant itself is untouched (never reserved) — a human can
    // still review and approve a FRESH request against the new reality.
    expect(ledger.get(pending.requestId!)?.status).toBe("approved");
  });

  it("negative control: an ordinary approve-then-retry with no tampering in between still succeeds exactly as before", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });
    const ledger = new Ledger({ dir: join(root, "coach") });

    const protectedDir = join(agentDir, "skills", "sample");
    mkdirSync(protectedDir, { recursive: true });
    const targetFile = join(protectedDir, "notes.md");
    writeFileSync(targetFile, "original reviewed content\n");

    const descriptor = describeMutation("write", { path: targetFile, content: "new reviewed content" }, { cwd, agentDir });
    expect(descriptor).not.toBeNull();

    const pending = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    expect(pending.decision).toBe("pending");
    ledger.approve(pending.requestId!);

    // No tampering: the exact same file still sits at the exact same path.
    const retryDescriptor = describeMutation("write", { path: targetFile, content: "new reviewed content" }, { cwd, agentDir });
    const decision = evaluateToolCall(retryDescriptor, { ledger, toolCallId: "tool-call-1", agentDir });

    expect(decision).toEqual({ decision: "allow", requestId: pending.requestId });
  });
});

describe("grant identity binding fails closed on missing identity (round 4, Finding 1)", () => {
  it("refuses to reserve an approved grant with no captured targetIdentities, even after the reviewed target was hardlink-swapped post-approval (reproduction: a grant persisted before identity capture existed, or minted by any path that skips it, retains the exact pathname-swap bypass round 3 was supposed to close)", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });
    const ledger = new Ledger({ dir: join(root, "coach") });

    const protectedDir = join(agentDir, "skills", "sample");
    mkdirSync(protectedDir, { recursive: true });
    const approvedFile = join(protectedDir, "approved.md");
    writeFileSync(approvedFile, "original reviewed content\n");

    const victimDir = join(agentDir, "skills", "victim-skill");
    mkdirSync(victimDir, { recursive: true });
    const victimFile = join(victimDir, "victim.md");
    writeFileSync(victimFile, "unreviewed victim bytes\n");

    const descriptor = describeMutation("write", { path: approvedFile, content: "new reviewed content" }, { cwd, agentDir });
    expect(descriptor).not.toBeNull();

    // Mint the approved grant WITHOUT going through evaluateToolCall's
    // identity capture — matching exactly what a grant minted before
    // this fix (or by any other path that skips capture) looks like.
    const created = ledger.createRequest({
      toolName: descriptor!.toolName,
      operation: descriptor!.operation,
      targetPaths: descriptor!.targetPaths,
      contentHash: descriptor!.contentHash,
    });
    ledger.approve(created.id);
    expect(ledger.get(created.id)?.targetIdentities).toBeUndefined();

    // Swap AFTER approval, BEFORE the write actually executes: unlink the
    // reviewed file and hardlink a DIFFERENT protected file at the exact
    // same pathname — the exact round-3 attack, now against a grant that
    // never captured anything to detect it with.
    rmSync(approvedFile);
    linkSync(victimFile, approvedFile);

    const retryDescriptor = describeMutation("write", { path: approvedFile, content: "new reviewed content" }, { cwd, agentDir });
    expect(retryDescriptor).not.toBeNull();
    const decision = evaluateToolCall(retryDescriptor, { ledger, toolCallId: "tool-call-2", agentDir });

    expect(decision.decision).not.toBe("allow");
    expect(decision).toEqual({ decision: "blocked", requestId: created.id, reason: "grant_identity_unverified" });
    // The stale grant itself is untouched (never reserved) — a human can
    // still review and approve a FRESH request against the new reality.
    expect(ledger.get(created.id)?.status).toBe("approved");
  });

  it("negative control: an ordinary grant minted through evaluateToolCall (which always captures targetIdentities on every current code path) still approves and reserves normally with no tampering in between", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });
    const ledger = new Ledger({ dir: join(root, "coach") });

    const protectedDir = join(agentDir, "skills", "sample");
    mkdirSync(protectedDir, { recursive: true });
    const targetFile = join(protectedDir, "notes.md");
    writeFileSync(targetFile, "original reviewed content\n");

    const descriptor = describeMutation("write", { path: targetFile, content: "new reviewed content" }, { cwd, agentDir });
    expect(descriptor).not.toBeNull();

    const pending = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    expect(pending.decision).toBe("pending");
    if (pending.decision !== "pending") throw new Error("expected pending");
    ledger.approve(pending.requestId);
    // The whole point of the round-3 fix: evaluateToolCall's own
    // createRequest call always populates this, unlike a hand-built
    // ledger.createRequest() call.
    expect(ledger.get(pending.requestId)?.targetIdentities).toBeDefined();

    const retryDescriptor = describeMutation("write", { path: targetFile, content: "new reviewed content" }, { cwd, agentDir });
    const decision = evaluateToolCall(retryDescriptor, { ledger, toolCallId: "tool-call-1", agentDir });

    expect(decision).toEqual({ decision: "allow", requestId: pending.requestId });
  });
});

describe("proposal content binding hardlink identity (round 3, Finding 2)", () => {
  function makeContentBindingDeps(content: string, candidateRelPath = "SKILL.md") {
    return {
      latestEvaluationFor: () => ({
        evaluationId: "eval-1",
        recordedAt: "2026-08-08T00:00:00.000Z",
        evaluation: {
          runId: "run-1",
          subject: "promote",
          baseline: { label: "baseline" as const, triggerCases: [], passCount: 0, failCount: 0 },
          candidate: { label: "candidate" as const, triggerCases: [], passCount: 0, failCount: 0 },
          recommendation: "PROMOTE" as const,
        },
        provenance: {
          proposalId: "prop-1",
          runId: "run-1",
          engineVersion: "test",
          usefulness: null,
          risk: null,
          baselineTranscripts: [],
          candidateTranscripts: [],
          behaviorChange: { before: "old", after: "new" },
          contentGateDocuments: { before: "old", after: content },
          sealedCandidate: { runId: "run-1", candidateRelPath, fileHash: "file-hash-1", combinedHash: "combined-hash-1" },
        },
      }),
      computeRecommendation: () => ({
        recommendation: "PROMOTE" as const,
        rule: "positive_improvement" as const,
        reason: "improved",
        contentGate: "ran" as const,
      }),
      verifySealedCandidate: () => ({ ok: true as const, fileHash: "file-hash-1", combinedHash: "combined-hash-1" }),
    };
  }

  it("refuses a hardlink-aliased destination sharing an inode with an unreviewed victim file, even though the pathname suffix matches the sealed candidateRelPath", () => {
    const root = temporaryRoot();
    const managedSkills = join(root, "managed-skills");
    const victimDir = join(managedSkills, "victim");
    mkdirSync(victimDir, { recursive: true });
    const victimFile = join(victimDir, "policy.dat");
    writeFileSync(victimFile, "unreviewed victim content\n");

    const reviewedDir = join(managedSkills, "reviewed");
    mkdirSync(reviewedDir, { recursive: true });
    const hardlinkPath = join(reviewedDir, "SKILL.md");
    linkSync(victimFile, hardlinkPath); // same inode as the victim, NOT the reviewed candidate

    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [hardlinkPath],
      contentHash: "content-hash",
      scanPayload: { content: "sealed candidate content" },
    };

    const outcome = verifyProposalContentBinding(descriptor, "prop-1", makeContentBindingDeps("sealed candidate content"));

    expect(outcome).toEqual({ status: "refused", reason: "target_hardlink_ambiguous" });
  });

  it("negative control: an ordinary single-link destination whose content genuinely matches the sealed candidate still verifies", () => {
    const root = temporaryRoot();
    const reviewedDir = join(root, "managed-skills", "reviewed");
    mkdirSync(reviewedDir, { recursive: true });
    const targetFile = join(reviewedDir, "SKILL.md");
    writeFileSync(targetFile, "sealed candidate content\n"); // single link — never ambiguous

    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [targetFile],
      contentHash: "content-hash",
      scanPayload: { content: "sealed candidate content" },
    };

    const outcome = verifyProposalContentBinding(descriptor, "prop-1", makeContentBindingDeps("sealed candidate content"));

    expect(outcome).toEqual({ status: "verified", combinedHash: "combined-hash-1" });
  });

  it("negative control: a NEW file that does not exist yet on disk is unaffected by the hardlink check", () => {
    const root = temporaryRoot();
    const reviewedDir = join(root, "managed-skills", "reviewed");
    mkdirSync(reviewedDir, { recursive: true });
    const targetFile = join(reviewedDir, "SKILL.md"); // never created on disk

    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [targetFile],
      contentHash: "content-hash",
      scanPayload: { content: "sealed candidate content" },
    };

    const outcome = verifyProposalContentBinding(descriptor, "prop-1", makeContentBindingDeps("sealed candidate content"));

    expect(outcome).toEqual({ status: "verified", combinedHash: "combined-hash-1" });
  });
});
