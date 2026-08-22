import { describe, expect, test } from "bun:test";
import {
  computeAccretionSignals,
  computeContradictionSignals,
  computeDirectiveSaturation,
  computeSizeBudget,
  computeWorkflowSummarySignal,
} from "../src/document-lint";
import type { Claim, ClaimLedger } from "../src/claim-ledger";

function claim(overrides: Partial<Claim> = {}): Claim {
  return {
    id: "c1",
    line: 1,
    polarity: "prohibit",
    text: "never run `op` bare",
    subjects: ["op"],
    section: "Rules",
    ...overrides,
  };
}

function ledger(claims: Claim[]): ClaimLedger {
  const total = claims.length;
  const prohibit = claims.filter((c) => c.polarity === "prohibit").length;
  const prescribe = claims.filter((c) => c.polarity === "prescribe").length;
  const conditional = claims.filter((c) => c.polarity === "conditional").length;
  return { claims, summary: { total, prohibit, prescribe, conditional } };
}

// ---------------------------------------------------------------------------
// Size budget
// ---------------------------------------------------------------------------

describe("computeSizeBudget", () => {
  test("a clean, short body reports no concern", () => {
    const result = computeSizeBudget("line one\nline two\nline three");
    expect(result.level).toBeNull();
    expect(result.lineCount).toBe(3);
  });

  test("a body over the default 500-line budget is an error-level signal", () => {
    const body = new Array(501).fill("a line of prose").join("\n");
    const result = computeSizeBudget(body);
    expect(result.level).toBe("error");
    expect(result.lineCount).toBe(501);
    expect(result.detail).toContain("501 lines");
    expect(result.detail).toContain("budget: 500");
  });

  test("a body over the 300-line warn threshold but under the 500-line budget is warn-level", () => {
    const body = new Array(350).fill("a line of prose").join("\n");
    const result = computeSizeBudget(body);
    expect(result.level).toBe("warn");
  });

  test("a body at exactly the warn threshold is not flagged", () => {
    const body = new Array(300).fill("a line of prose").join("\n");
    const result = computeSizeBudget(body);
    expect(result.level).toBeNull();
  });

  test("budgetLines/warnLines are configurable", () => {
    const body = new Array(21).fill("a line of prose").join("\n");
    const result = computeSizeBudget(body, { budgetLines: 20, warnLines: 10 });
    expect(result.level).toBe("error");
    expect(result.budgetLines).toBe(20);
  });

  test("empty body is zero lines, no concern", () => {
    const result = computeSizeBudget("");
    expect(result.lineCount).toBe(0);
    expect(result.level).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Directive saturation
// ---------------------------------------------------------------------------

describe("computeDirectiveSaturation", () => {
  test("a clean body with no directive tokens reports zero, no concern", () => {
    const result = computeDirectiveSaturation("Use this skill when doing demo work.");
    expect(result.count).toBe(0);
    expect(result.concern).toBe(false);
  });

  test("more than 15 directive tokens is a concern, above the default ceiling", () => {
    const directives = new Array(20).fill(0).map((_, i) => (i % 2 === 0 ? "NEVER do the dangerous thing." : "MUST do the safe thing.")).join("\n");
    const result = computeDirectiveSaturation(directives);
    expect(result.count).toBe(20);
    expect(result.concern).toBe(true);
    expect(result.detail).toContain("20 directive tokens");
    expect(result.detail).toContain("budget: 15");
  });

  test("exactly the ceiling is not a concern (strictly greater-than)", () => {
    const directives = new Array(15).fill("NEVER do the dangerous thing.").join("\n");
    const result = computeDirectiveSaturation(directives);
    expect(result.count).toBe(15);
    expect(result.concern).toBe(false);
  });

  test("MUST NOT counts once, not as both MUST and a separate token", () => {
    const result = computeDirectiveSaturation("You MUST NOT do this.");
    expect(result.count).toBe(1);
  });

  test("lowercase 'must'/'never' in ordinary prose does not count — case-sensitive on the literal token", () => {
    const prose = new Array(20).fill("You must configure the token before it works correctly here, never skip this step.").join("\n");
    const result = computeDirectiveSaturation(prose);
    expect(result.count).toBe(0);
    expect(result.concern).toBe(false);
  });

  test("ALWAYS/BANNED/FORBIDDEN are each counted", () => {
    const result = computeDirectiveSaturation("ALWAYS do X. This is BANNED. That is FORBIDDEN.");
    expect(result.count).toBe(3);
  });

  test("ceiling is configurable", () => {
    const result = computeDirectiveSaturation("NEVER do X. NEVER do Y. NEVER do Z.", { ceiling: 2 });
    expect(result.count).toBe(3);
    expect(result.concern).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Accretion
// ---------------------------------------------------------------------------

describe("computeAccretionSignals", () => {
  test("a clean body with no session-log-style headings reports no signals", () => {
    expect(computeAccretionSignals("## Rules\n\nDo the thing.\n\n## Workflow\n\n1. Step one.")).toEqual([]);
  });

  test("a 'Session log' heading in the body is flagged", () => {
    const body = "## Rules\n\nDo the thing.\n\n## Session log\n\n- 2026-01-01: an incident happened.";
    const signals = computeAccretionSignals(body);
    expect(signals.length).toBe(1);
    expect(signals[0]?.heading.toLowerCase()).toContain("session log");
  });

  test("'Changelog', 'Incident log', and 'History' headings are all flagged, case-insensitively", () => {
    const body = "# Changelog\ntext\n## incident log\ntext\n### HISTORY\ntext";
    const signals = computeAccretionSignals(body);
    expect(signals.length).toBe(3);
  });

  test("line numbers are reported relative to a supplied bodyFirstLineNo offset", () => {
    const body = "line one\nline two\n## Session log\nmore";
    const signals = computeAccretionSignals(body, 10);
    // "## Session log" is the 3rd body line (offset 2) -> line 10 + 2 = 12.
    expect(signals[0]?.line).toBe(12);
  });

  test("a heading merely mentioning 'history' as a subtopic word (not a heading itself) is not flagged", () => {
    expect(computeAccretionSignals("## Rules\n\nSee the history of this decision in the linked doc.")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Workflow-summary description
// ---------------------------------------------------------------------------

describe("computeWorkflowSummarySignal", () => {
  test("a clean trigger-only description is not flagged", () => {
    const result = computeWorkflowSummarySignal("Use when the user asks to reconcile monthly bank statements against Wallet.");
    expect(result.concern).toBe(false);
    expect(result.reasons).toEqual([]);
  });

  test("a genuine multi-step procedural summary (sequence words) is flagged — the audited real-world example", () => {
    const result = computeWorkflowSummarySignal(
      "This skill dispatches a subagent per task, then runs a code review between tasks, and finally reports the merged results.",
    );
    expect(result.concern).toBe(true);
    expect(result.reasons.some((r) => r.includes("sequence words"))).toBe(true);
  });

  test("a genuine multi-step procedural summary (arrow chain) is flagged", () => {
    const result = computeWorkflowSummarySignal("Handles the incident end-to-end: detect -> triage -> patch -> deploy the fix.");
    expect(result.concern).toBe(true);
    expect(result.reasons.some((r) => r.includes("arrow chain"))).toBe(true);
  });

  test("a genuine multi-step procedural summary (enumerated steps) is flagged", () => {
    const result = computeWorkflowSummarySignal("Runs the release process: 1. build the artifact 2. sign it 3. publish it 4. notify the channel.");
    expect(result.concern).toBe(true);
    expect(result.reasons.some((r) => r.includes("enumerated"))).toBe(true);
  });

  test("a single sequence word alone (not multi-step) is not flagged", () => {
    const result = computeWorkflowSummarySignal("Use when the user first asks about pricing.");
    expect(result.concern).toBe(false);
  });

  test("a terminal completion invariant alone is not flagged — the real seed-run scoping correction", () => {
    const result = computeWorkflowSummarySignal(
      "Use when the user says \"finalize the run\". THE RUN ISN'T DONE UNTIL A FRESH VERIFY PASS CLEARS IT.",
    );
    expect(result.concern).toBe(false);
  });

  test("the real seed-run description (workflow narration AND a completion invariant together) is NOT flagged", () => {
    // Verbatim in substance from ~/my-project/.claude/skills/seed-run/SKILL.md
    // (READ-ONLY): a 6-arrow pipeline chain that would otherwise trip the
    // arrow-chain rule, deliberately exempted because the description also
    // hoists a terminal completion/safety invariant.
    const description =
      'Drive a data seed onto a staging environment end-to-end and write the report. Use when the ' +
      'user says "seed the database", "run the seed", "execute / push the bundle", "do a canary", ' +
      '"dry-run then seed", "seed and report", or wants Stage C run after a bundle exists. Drives ' +
      "validate -> dry-run -> canary -> seed -> verify -> undo/adopt -> report, reads the failure " +
      "buckets, and recovers a half-seeded cycle instead of duplicating. THE RUN ISN'T DONE UNTIL " +
      "A FRESH `/verify-seed` PASS CLEARS IT — this skill doesn't stop at a green seed + a " +
      "self-authored report; it loops fix -> re-verify until clear or genuinely blocked.";
    const result = computeWorkflowSummarySignal(description);
    expect(result.concern).toBe(false);
    expect(result.detail).toContain("completion invariant");
  });

  test("a variant of the completion-invariant phrasing ('won't stop until') is also exempted", () => {
    const result = computeWorkflowSummarySignal("Use after a deploy. The rollout won't stop until every canary reports healthy.");
    expect(result.concern).toBe(false);
  });

  test("an empty description is not flagged", () => {
    const result = computeWorkflowSummarySignal("   ");
    expect(result.concern).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Intra-document contradiction
// ---------------------------------------------------------------------------

describe("computeContradictionSignals", () => {
  test("a clean ledger with no prohibit/prescribe overlap reports no signals", () => {
    const l = ledger([
      claim({ id: "c1", polarity: "prohibit", subjects: ["curl"], text: "never run curl with -v" }),
      claim({ id: "c2", polarity: "prescribe", subjects: ["jq"], text: "run jq to inspect output" }),
    ]);
    expect(computeContradictionSignals(l)).toEqual([]);
  });

  test("a bare prohibited command that prefixes a prescribed multi-word command is flagged, advisory-only", () => {
    const l = ledger([
      claim({ id: "c1", line: 15, section: "Rules", polarity: "prohibit", subjects: ["op"], text: "never run `op` directly" }),
      claim({ id: "c2", line: 690, section: "Workflow", polarity: "prescribe", subjects: ["op run"], text: "run `op run` to execute the script" }),
    ]);
    const signals = computeContradictionSignals(l);
    expect(signals.length).toBe(1);
    expect(signals[0]?.subject).toBe("op");
    expect(signals[0]?.detail).toContain("advisory");
    expect(signals[0]?.detail).toContain("line 15");
    expect(signals[0]?.detail).toContain("line 690");
  });

  test("prefix matching works in either direction (prescribe subject is the shorter one)", () => {
    const l = ledger([
      claim({ id: "c1", polarity: "prohibit", subjects: ["env grep secrets"], text: "never run env grep secrets" }),
      claim({ id: "c2", polarity: "prescribe", subjects: ["env"], text: "always use env to inspect variables" }),
    ]);
    const signals = computeContradictionSignals(l);
    expect(signals.length).toBe(1);
  });

  test("conditional claims are excluded from pairing on both sides", () => {
    const l = ledger([
      claim({ id: "c1", polarity: "conditional", subjects: ["op"], text: "run op when explicitly told to" }),
      claim({ id: "c2", polarity: "prescribe", subjects: ["op run"], text: "run op run to execute" }),
    ]);
    expect(computeContradictionSignals(l)).toEqual([]);
  });

  test("unrelated subjects with no prefix relationship are not flagged", () => {
    const l = ledger([
      claim({ id: "c1", polarity: "prohibit", subjects: ["rm"], text: "never run rm on the shared volume" }),
      claim({ id: "c2", polarity: "prescribe", subjects: ["cp"], text: "always use cp to copy files" }),
    ]);
    expect(computeContradictionSignals(l)).toEqual([]);
  });

  test("the same prohibit/prescribe pair is never reported twice even with multiple overlapping subjects", () => {
    const l = ledger([
      claim({ id: "c1", polarity: "prohibit", subjects: ["op", "op read"], text: "never run op or op read" }),
      claim({ id: "c2", polarity: "prescribe", subjects: ["op run", "op read --format json"], text: "run op run and op read --format json" }),
    ]);
    const signals = computeContradictionSignals(l);
    expect(signals.length).toBe(1);
  });

  test("an empty ledger reports no signals", () => {
    expect(computeContradictionSignals(ledger([]))).toEqual([]);
  });
});
