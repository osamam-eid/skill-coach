// Property tests for the secrets-gate disposition feature (`guard.ts`'s
// `evaluateToolCall`): a `REVIEW` or `SCAN_DEGRADED` pending grant must obey
// exactly the same grant-safety invariants as any ordinary grant — path
// binding, content binding, one-shot replay protection, and expiry — plus
// two dedicated regressions: an "unknown" shell-classification operation
// must never silently inherit an unrelated operation's approval, and a
// CRITICAL finding must hard-block even when the same payload is also
// scan-degraded.
import { describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateToolCall } from "../src/guard.ts";
import { Ledger } from "../src/ledger.ts";
import type { MutationDescriptor } from "../src/types.ts";

function temporaryRoot(): string {
  // Canonicalize immediately (mirrors tests/security-core.test.ts): macOS
  // `tmpdir()` returns a `/var/...` path that is itself a symlink to
  // `/private/var/...`, and `guard.ts`'s path canonicalization resolves
  // that indirection when it derives `targetPaths`/identities.
  return realpathSync(mkdtempSync(join(tmpdir(), "omp-coach-approval-")));
}

/**
 * Deep nesting, circular references, Map/Set, and function/symbol leaves
 * all degrade BOTH `secret-scan.ts#scanSecrets` and the separate,
 * structurally near-identical `portability-lint.ts#scanPortability` walk —
 * `guard.ts#evaluateToolCall` would hard-block those on the unrelated
 * `portability_risk` gate before ever reaching the secrets-disposition
 * logic under test here. This payload instead exploits the FROZEN dispatch
 * order (`self-mutation -> secrets -> portability -> ledger`): its one
 * property throws on its first-ever read (collapsing that read's scan to
 * `SecretScanResult.status === "degraded"` via `scanSecrets`'s top-level
 * catch, with no findings), then returns an ordinary harmless string on
 * every later read — so the identical payload object comes back CLEAN from
 * `scanPortability`'s later, second read. Each call returns a fresh,
 * independently-stateful instance.
 */
function buildSecretsOnlyDegradedPayload(): unknown {
  let reads = 0;
  return {
    get value(): string {
      reads += 1;
      if (reads === 1) throw new Error("synthetic getter failure (secrets scan only)");
      return "harmless-value";
    },
  };
}

const DISPOSITION_CASES: Array<{ disposition: "REVIEW" | "SCAN_DEGRADED"; buildPayload: () => unknown }> = [
  { disposition: "REVIEW", buildPayload: () => ({ note: "Authorization: Bearer abcdefghij1234567890" }) },
  { disposition: "SCAN_DEGRADED", buildPayload: buildSecretsOnlyDegradedPayload },
];

for (const { disposition, buildPayload } of DISPOSITION_CASES) {
  describe(`${disposition}-disposition pending grants obey ordinary grant-safety invariants`, () => {
    it(`mints a pending grant tagged disposition="${disposition}" in the first place`, () => {
      const root = temporaryRoot();
      const agentDir = join(root, "agent");
      const ledger = new Ledger({ dir: join(root, "coach") });
      const descriptor: MutationDescriptor = {
        toolName: "write",
        operation: "write",
        targetPaths: [join(agentDir, "skills", "sample", "SKILL.md")],
        contentHash: "content-hash-base",
        scanPayload: buildPayload(),
      };

      const decision = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
      expect(decision.decision).toBe("pending");
      if (decision.decision !== "pending") throw new Error("expected pending");
      const record = ledger.get(decision.requestId);
      expect(record?.disposition).toBe(disposition);
      expect(record?.reason).toBeString();
      rmSync(root, { recursive: true, force: true });
    });

    it("path-bound: an approval for one target is never reused by a different target sharing the same content", () => {
      const root = temporaryRoot();
      const agentDir = join(root, "agent");
      const ledger = new Ledger({ dir: join(root, "coach") });
      const originalPath = join(agentDir, "skills", "sample", "original.md");
      const otherPath = join(agentDir, "skills", "sample", "other.md");

      const original: MutationDescriptor = {
        toolName: "write",
        operation: "write",
        targetPaths: [originalPath],
        contentHash: "content-hash-path-bound",
        scanPayload: buildPayload(),
      };
      const pending = evaluateToolCall(original, { ledger, toolCallId: "tool-call-1", agentDir });
      expect(pending.decision).toBe("pending");
      if (pending.decision !== "pending") throw new Error("expected pending");
      ledger.approve(pending.requestId);

      const differentTarget: MutationDescriptor = { ...original, targetPaths: [otherPath] };
      const decision = evaluateToolCall(differentTarget, { ledger, toolCallId: "tool-call-2", agentDir });

      expect(decision.decision).not.toBe("allow");
      expect(decision.decision).toBe("pending");
      expect(decision.requestId).not.toBe(pending.requestId);
      rmSync(root, { recursive: true, force: true });
    });

    it("content-bound: an approval does not carry over once the payload's content hash changes", () => {
      const root = temporaryRoot();
      const agentDir = join(root, "agent");
      const ledger = new Ledger({ dir: join(root, "coach") });
      const targetPath = join(agentDir, "skills", "sample", "SKILL.md");

      const original: MutationDescriptor = {
        toolName: "write",
        operation: "write",
        targetPaths: [targetPath],
        contentHash: "content-hash-before-edit",
        scanPayload: buildPayload(),
      };
      const pending = evaluateToolCall(original, { ledger, toolCallId: "tool-call-1", agentDir });
      expect(pending.decision).toBe("pending");
      if (pending.decision !== "pending") throw new Error("expected pending");
      ledger.approve(pending.requestId);

      // Simulates a byte-level edit to the same file after the human
      // reviewed and approved the original bytes: same target, same
      // scan-triggering payload, but a genuinely different content hash.
      const editedPayload: MutationDescriptor = { ...original, contentHash: "content-hash-after-edit" };
      const decision = evaluateToolCall(editedPayload, { ledger, toolCallId: "tool-call-2", agentDir });

      expect(decision.decision).not.toBe("allow");
      expect(decision.decision).toBe("pending");
      expect(decision.requestId).not.toBe(pending.requestId);
      rmSync(root, { recursive: true, force: true });
    });

    it("replay-rejected: a consumed grant cannot be replayed by a second tool call for the identical mutation", () => {
      const root = temporaryRoot();
      const agentDir = join(root, "agent");
      const ledger = new Ledger({ dir: join(root, "coach") });
      const descriptor: MutationDescriptor = {
        toolName: "write",
        operation: "write",
        targetPaths: [join(agentDir, "skills", "sample", "SKILL.md")],
        contentHash: "content-hash-replay",
        scanPayload: buildPayload(),
      };

      const pending = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
      expect(pending.decision).toBe("pending");
      if (pending.decision !== "pending") throw new Error("expected pending");
      ledger.approve(pending.requestId);

      const first = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
      expect(first.decision).toBe("allow");
      ledger.finalize("tool-call-1", "success");

      const replay = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-2", agentDir });
      expect(replay).toEqual({ decision: "blocked", requestId: pending.requestId, reason: "replayed_grant" });
      rmSync(root, { recursive: true, force: true });
    });

    it("expiring: an approved grant that outlives its TTL is not replayed — retry mints a fresh pending request", () => {
      const root = temporaryRoot();
      const agentDir = join(root, "agent");
      let now = new Date("2026-08-08T00:00:00.000Z");
      const ledger = new Ledger({
        dir: join(root, "coach"),
        clock: () => new Date(now),
        requestTtlMs: 60_000,
        approvalTtlMs: 1_000,
      });
      const descriptor: MutationDescriptor = {
        toolName: "write",
        operation: "write",
        targetPaths: [join(agentDir, "skills", "sample", "SKILL.md")],
        contentHash: "content-hash-expiring",
        scanPayload: buildPayload(),
      };

      const original = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });
      expect(original.decision).toBe("pending");
      if (original.decision !== "pending") throw new Error("expected pending");
      ledger.approve(original.requestId);

      now = new Date(now.getTime() + 1_001);
      const afterExpiry = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-2", agentDir });

      expect(afterExpiry.decision).toBe("pending");
      expect(afterExpiry.requestId).not.toBe(original.requestId);
      expect(ledger.get(original.requestId)?.status).toBe("expired");
      // The expired record's disposition survives the replay through
      // `materialize` — expiry only changes lifecycle status, never the
      // original secrets-gate diagnostic.
      expect(ledger.get(original.requestId)?.disposition).toBe(disposition);
      rmSync(root, { recursive: true, force: true });
    });
  });
}

describe("MutationOperation \"unknown\" descriptors reaching the guard", () => {
  it("an approved write-operation grant is never reused by an unknown-operation descriptor sharing the same target and content — mismatched operation always mints a fresh pending request instead of silently allowing", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    const targetPath = join(agentDir, "skills", "sample", "SKILL.md");

    const writeDescriptor: MutationDescriptor = {
      toolName: "run_shell",
      operation: "write",
      targetPaths: [targetPath],
      contentHash: "content-hash-unknown-op",
      scanPayload: { content: "safe shell command output" },
    };
    const pendingWrite = evaluateToolCall(writeDescriptor, { ledger, toolCallId: "tool-call-1", agentDir });
    expect(pendingWrite.decision).toBe("pending");
    if (pendingWrite.decision !== "pending") throw new Error("expected pending");
    ledger.approve(pendingWrite.requestId);

    // Same tool, same target, same content — but a shell command whose
    // effect could not be confidently classified resolves to "unknown"
    // rather than "write". It must not inherit the "write" grant's
    // approval (an identity/operation mismatch), nor silently allow, nor
    // hard-block outright: it is approvable, just not for free.
    const unknownDescriptor: MutationDescriptor = { ...writeDescriptor, operation: "unknown" };
    const decision = evaluateToolCall(unknownDescriptor, { ledger, toolCallId: "tool-call-2", agentDir });

    expect(decision.decision).not.toBe("allow");
    expect(decision.decision).not.toBe("blocked");
    expect(decision.decision).toBe("pending");
    if (decision.decision !== "pending") throw new Error("expected pending");
    expect(decision.requestId).not.toBe(pendingWrite.requestId);
    expect(ledger.get(decision.requestId)?.operation).toBe("unknown");
    rmSync(root, { recursive: true, force: true });
  });
});

/** Deeply nests a harmless string past `secret-scan.ts`'s MAX_DEPTH (32) — used only where the scan is expected to hard-block on an unrelated CRITICAL finding before portability-lint.ts's own depth handling could ever matter. */
function buildOverDepthValue(levels: number): unknown {
  let value: unknown = "harmless-leaf-value";
  for (let i = 0; i < levels; i++) value = [value];
  return value;
}

describe("secrets gate priority: CRITICAL findings hard-block even inside a degraded scan", () => {
  it("a payload that is both scan-degraded (excess nesting) and wraps a real ghp_ token still hard-blocks as secrets_detected_critical, never SCAN_DEGRADED", () => {
    const root = temporaryRoot();
    const agentDir = join(root, "agent");
    const ledger = new Ledger({ dir: join(root, "coach") });
    const descriptor: MutationDescriptor = {
      toolName: "write",
      operation: "write",
      targetPaths: [join(agentDir, "skills", "sample", "SKILL.md")],
      contentHash: "content-hash-degraded-critical",
      scanPayload: {
        // Reachable, shallow CRITICAL finding...
        credentials: `ghp_${"a".repeat(40)}`,
        // ...alongside an unrelated subtree deep enough to degrade the scan.
        // `secret-scan.ts#walk` must keep scanning this sibling subtree
        // instead of short-circuiting the whole payload as unscannable.
        unrelated: buildOverDepthValue(40),
      },
    };

    const decision = evaluateToolCall(descriptor, { ledger, toolCallId: "tool-call-1", agentDir });

    expect(decision.decision).toBe("blocked");
    expect(decision.reason).toBe("secrets_detected_critical");
    if (decision.decision !== "blocked") throw new Error("expected blocked");
    expect(decision.findings?.some((f) => "rule" in f && f.rule === "github-token")).toBe(true);
    // No grant of any kind — critical findings are never approvable.
    expect(ledger.list()).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });
});
