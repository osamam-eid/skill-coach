import { describe, expect, test } from "bun:test";
import { COACH_COMMAND_HELP, completeCoachSubcommand, formatCoachCreateGuide, formatStatusReport, parseCoachCommand, COACH_PROPOSE_GUIDE_TEXT, type RequestSummary } from "../src/commands";

describe("parseCoachCommand", () => {
  test("empty args show help, not an implicit action", () => {
    expect(parseCoachCommand("")).toEqual({ kind: "help" });
    expect(parseCoachCommand("   ")).toEqual({ kind: "help" });
  });

  test("parses status", () => {
    expect(parseCoachCommand("status")).toEqual({ kind: "status" });
    expect(parseCoachCommand("  status  ")).toEqual({ kind: "status" });
  });

  test("parses approve with a request id", () => {
    expect(parseCoachCommand("approve req-123")).toEqual({ kind: "approve", requestId: "req-123" });
  });

  test("approve without a request id is a usage error, never an implicit grant", () => {
    const result = parseCoachCommand("approve");
    expect(result.kind).toBe("error");
  });

  test("approve ignores trailing tokens beyond the request id", () => {
    expect(parseCoachCommand("approve req-123 extra ignored")).toEqual({
      kind: "approve",
      requestId: "req-123",
    });
  });

  test("parses reject with a request id and optional reason", () => {
    expect(parseCoachCommand("reject req-123")).toEqual({ kind: "reject", requestId: "req-123", reason: undefined });
    expect(parseCoachCommand("reject req-123 duplicate of req-100")).toEqual({
      kind: "reject",
      requestId: "req-123",
      reason: "duplicate of req-100",
    });
  });

  test("reject without a request id is a usage error", () => {
    const result = parseCoachCommand("reject");
    expect(result.kind).toBe("error");
  });

  test("unknown subcommand is reported, not silently accepted", () => {
    expect(parseCoachCommand("frobnicate")).toEqual({ kind: "unknown", raw: "frobnicate" });
  });

  test("explicit help is recognized the same as empty args", () => {
    expect(parseCoachCommand("help")).toEqual({ kind: "help" });
    expect(parseCoachCommand("  help  ")).toEqual({ kind: "help" });
  });

  test("parses audit-skills as its own read-only kind, not status/unknown", () => {
    expect(parseCoachCommand("audit-skills")).toEqual({ kind: "audit-skills" });
    expect(parseCoachCommand("  audit-skills  ")).toEqual({ kind: "audit-skills" });
  });

  test("audit-skills is an exact token match — near-miss spellings stay unknown", () => {
    expect(parseCoachCommand("Audit-Skills")).toEqual({ kind: "unknown", raw: "Audit-Skills" });
    expect(parseCoachCommand("audit_skills")).toEqual({ kind: "unknown", raw: "audit_skills" });
    expect(parseCoachCommand("audit-skills-now")).toEqual({ kind: "unknown", raw: "audit-skills-now" });
  });

  test("approve can never be produced without an explicit human-typed request id", () => {
    for (const args of ["approve", "approve  ", "approve\t"]) {
      const result = parseCoachCommand(args);
      expect(result.kind).not.toBe("approve");
    }
  });

  test("parses create with a description, trimmed", () => {
    expect(parseCoachCommand("create  the skill picks the wrong shell every time  ")).toEqual({
      kind: "create",
      description: "the skill picks the wrong shell every time",
    });
  });

  test("create with no description is a guided kickoff, never a usage error", () => {
    expect(parseCoachCommand("create")).toEqual({ kind: "create", description: "" });
    expect(parseCoachCommand("create   ")).toEqual({ kind: "create", description: "" });
  });

  test("parses act with a finding id and a valid action", () => {
    for (const action of ["update", "merge", "retire", "investigate"] as const) {
      expect(parseCoachCommand(`act abc123def456 ${action}`)).toEqual({
        kind: "act",
        findingId: "abc123def456",
        action,
      });
    }
  });

  test("act with neither a finding id nor an action is a plain usage error, no unknown-action suffix", () => {
    const result = parseCoachCommand("act");
    expect(result).toEqual({ kind: "error", message: "usage: /coach act <finding-id> <update|merge|retire|investigate>" });
  });

  test("act with a finding id but no action is a plain usage error, no unknown-action suffix", () => {
    const result = parseCoachCommand("act abc123def456");
    expect(result).toEqual({ kind: "error", message: "usage: /coach act <finding-id> <update|merge|retire|investigate>" });
  });

  test("act with an unrecognized action is a usage error naming the exact unrecognized token, never silently coerced", () => {
    const result = parseCoachCommand("act abc123def456 bogus");
    expect(result).toEqual({
      kind: "error",
      message: 'usage: /coach act <finding-id> <update|merge|retire|investigate> — unknown action "bogus"',
    });
  });

  test("act can never be produced with a finding id but no valid action", () => {
    for (const args of ["act", "act finding-1", "act finding-1 keep", "act finding-1 delete"]) {
      const result = parseCoachCommand(args);
      expect(result.kind).not.toBe("act");
    }
  });
});

describe("completeCoachSubcommand", () => {
  test("empty input shows every supported subcommand in help order", () => {
    expect(completeCoachSubcommand("")?.map((item) => item.label)).toEqual([
      "help",
      "create",
      "status",
      "metrics",
      "review",
      "propose",
      "evaluations",
      "canaries",
      "audit-skills",
      "act",
      "approve",
      "reject",
    ]);
  });

  test("shows the create and act hints in the command picker", () => {
    expect(completeCoachSubcommand("create")).toEqual([
      {
        label: "create",
        value: "create ",
        description: "Start guided creation of a brand-new skill",
        hint: "<description>",
      },
    ]);
    expect(completeCoachSubcommand("act")).toEqual([
      {
        label: "act",
        value: "act ",
        description: "Open a guided draft workflow for one audit finding",
        hint: "<finding-id> <update|merge|retire|investigate>",
      },
    ]);
  });

  test("filters case-insensitively and inserts the selected subcommand", () => {
    expect(completeCoachSubcommand("AU")?.map((item) => ({ label: item.label, value: item.value }))).toEqual([
      { label: "audit-skills", value: "audit-skills " },
    ]);
  });

  test("shows required arguments as command-picker hints", () => {
    expect(completeCoachSubcommand("approve")).toEqual([
      {
        label: "approve",
        value: "approve ",
        description: "Approve one exact pending change",
        hint: "<request-id>",
      },
    ]);
  });

  test("stops suggesting subcommands once argument entry begins", () => {
    expect(completeCoachSubcommand("approve ")).toBeNull();
    expect(completeCoachSubcommand("unknown")).toBeNull();
  });
});

describe("formatStatusReport", () => {
  test("reports a friendly message when there is nothing pending", () => {
    expect(formatStatusReport([])).toBe("Skill Coach: no pending grant requests.");
  });

  test("includes identifiers and metadata for each request", () => {
    const summaries: RequestSummary[] = [
      {
        id: "req-1",
        status: "pending",
        toolName: "manage_skill",
        operation: "create",
        targetPaths: ["managed-skills/example/SKILL.md"],
        createdAt: "2026-08-07T12:00:00.000Z",
        expiresAt: "2026-08-07T12:10:00.000Z",
      },
    ];
    const report = formatStatusReport(summaries);
    expect(report).toContain("req-1");
    expect(report).toContain("pending");
    expect(report).toContain("manage_skill:create");
    expect(report).toContain("managed-skills/example/SKILL.md");
    expect(report).toContain("2026-08-07T12:10:00.000Z");
  });

  test("never includes anything beyond the declared metadata fields", () => {
    const summaries: RequestSummary[] = [
      {
        id: "req-2",
        status: "approved",
        toolName: "write",
        operation: "write",
        targetPaths: ["AGENTS.md"],
        createdAt: "2026-08-07T12:00:00.000Z",
        expiresAt: "2026-08-07T12:10:00.000Z",
      },
    ];
    const report = formatStatusReport(summaries);
    // Only the fields on RequestSummary can possibly appear; there is no
    // content/scanPayload field on the type, so this is a structural
    // guarantee, not just a string check. Assert the report is built purely
    // from those fields by reconstructing it and comparing.
    const expected = `[approved] req-2 — write:write → AGENTS.md (expires 2026-08-07T12:10:00.000Z)`;
    expect(report).toBe(expected);
  });
});

describe("COACH_COMMAND_HELP", () => {
  test("documents every /coach subcommand", () => {
    for (const usage of [
      "/coach help",
      "/coach create <description>",
      "/coach status",
      "/coach review",
      "/coach propose <group-id> shape=<procedure|fact> scope=<task|governance>",
      "/coach evaluations [proposal-id]",
      "/coach canaries [open|passed|regression_pending]",
      "/coach audit-skills",
      "/coach act <finding-id> <update|merge|retire|investigate>",
      "/coach approve <request-id>",
      "/coach reject <request-id> [reason...]",
    ]) {
      expect(COACH_COMMAND_HELP).toContain(usage);
    }
  });

  test("documents all four coach agent tools", () => {
    for (const tool of ["coach_observe", "coach_propose", "coach_evaluate", "coach_canary"]) {
      expect(COACH_COMMAND_HELP).toContain(tool);
    }
  });

  test("states audit-skills is read-only", () => {
    expect(COACH_COMMAND_HELP).toContain("Read-only.");
  });

  test("explains the truthful skill lifecycle in order: observe, review, agent-supplied propose, recorded evaluation, pending mutation attempt, one-attempt approval, publish, canary", () => {
    const lower = COACH_COMMAND_HELP.toLowerCase();
    const startIdx = lower.indexOf("describe the problem");
    expect(startIdx).toBeGreaterThan(-1);
    const lifecycle = lower.slice(startIdx);
    const steps = [
      "describe the problem",
      "agent calls coach_observe",
      "/coach review — see evidence",
      "agent calls coach_propose",
      "calls coach_evaluate to record",
      "pending request is created only when",
      "lets that one attempt",
      "/coach canaries tracks",
    ];
    let cursor = -1;
    for (const step of steps) {
      const idx = lifecycle.indexOf(step);
      expect(idx).toBeGreaterThan(cursor);
      cursor = idx;
    }
  });

  test("the propose step states coach_propose supplies the usefulness/risk inputs, not a human typing /coach propose directly", () => {
    const lower = COACH_COMMAND_HELP.toLowerCase();
    expect(lower).toContain("needs the agent's coach_propose call to supply usefulness/risk");
    expect(lower).toContain("is refused, not silently accepted");
  });

  test("a direct /coach propose can only reach a non-actionable result", () => {
    const lower = COACH_COMMAND_HELP.toLowerCase();
    expect(lower).toContain("this can only reach a non-actionable");
  });

  test("coach_evaluate is documented as recording an already-produced result, never as running or testing anything itself", () => {
    const lower = COACH_COMMAND_HELP.toLowerCase();
    expect(lower).toContain("coach_evaluate");
    expect(lower).toContain("it doesn't test anything itself");
  });

  test("a pending grant request is documented as created only by an actual protected mutation attempt, and approve resumes exactly one such attempt", () => {
    const lower = COACH_COMMAND_HELP.toLowerCase();
    expect(lower).toContain("a pending request is created only when");
    expect(lower).toContain("is actually attempted");
    expect(lower).toContain("lets that one attempt");
  });

  test("audit-skills documents read-only in-process analysis followed by guided triage", () => {
    const lower = COACH_COMMAND_HELP.toLowerCase();
    expect(lower).toContain("audits every skill loaded in this session in-process");
    expect(lower).toContain("opens interactive guidance");
    expect(lower).toContain("every finding is a lead to confirm, never proof");
  });
  test("help/bare /coach is documented as opening interactive guidance for the specific lifecycle step, not just dumping this text", () => {
    const lower = COACH_COMMAND_HELP.toLowerCase();
    expect(lower).toContain("same as bare /coach");
    expect(lower).toContain("open interactive guidance that explains this lifecycle");
  });

  test("review and audit-skills are documented as writing an ephemeral report and opening it in Plannotator before explaining it", () => {
    const occurrences = COACH_COMMAND_HELP.split("Plannotator").length - 1;
    expect(occurrences).toBeGreaterThanOrEqual(2);
    expect(COACH_COMMAND_HELP).toContain("writes an ephemeral report and opens it in Plannotator");
  });

  test("create documents complete isolated creation, evaluation, explanation, and review", () => {
    const lower = COACH_COMMAND_HELP.toLowerCase();
    expect(lower).toContain("build and evaluate a brand-new skill");
    expect(lower).toContain("isolated scratch space");
    expect(lower).toContain("positive/near-miss/");
    expect(lower).toContain("explains the recommendation");
    expect(lower).toContain("opens the comparison");
    expect(lower).toContain("never publishes anything by itself");
  });

  test("act documents finding-id resolution, evidence alignment, and no mutation", () => {
    const lower = COACH_COMMAND_HELP.toLowerCase();
    expect(lower).toContain("re-runs the audit");
    expect(lower).toContain("resolves one stable finding");
    expect(lower).toContain("must match the evidence-backed recommendation");
    expect(lower).toContain("never edits, merges, retires, or publishes anything by itself");
  });

  test("audit-skills documents that findings get a stable id", () => {
    expect(COACH_COMMAND_HELP.toLowerCase()).toContain("each finding gets a stable id");
  });
});

describe("formatCoachCreateGuide", () => {
  test("with no description, asks the user for the missing detail instead of guessing", () => {
    const text = formatCoachCreateGuide("");
    expect(text.split("\n")[0]).toBe("Skill Coach: guided creation requested, but no description was given yet.");
    expect(text).toContain("ask for them before building anything — never guess");
  });

  test("with a description, echoes it back verbatim (trimmed) instead of silently discarding it", () => {
    const text = formatCoachCreateGuide("  the skill picks the wrong shell every time  ");
    expect(text.split("\n")[0]).toBe('Skill Coach: guided creation requested for: "the skill picks the wrong shell every time"');
  });

  test("always instructs building only in an isolated scratch/candidate location, never a live skill directory", () => {
    for (const description of ["", "some problem"]) {
      expect(formatCoachCreateGuide(description)).toContain(
        "only in an isolated scratch/candidate location, never inside a live skill directory",
      );
    }
  });

  test("always requires positive, difficult near-miss, and boundary evaluation cases", () => {
    const text = formatCoachCreateGuide("some problem");
    expect(text).toContain("positive");
    expect(text).toContain("difficult near-miss");
    expect(text).toContain("boundary cases");
    expect(text).toContain("paired baseline-versus-candidate evaluation");
  });

  test("always states live skill mutation and publication remain separately gated", () => {
    for (const description of ["", "some problem"]) {
      const text = formatCoachCreateGuide(description);
      expect(text).toContain("never creates, edits, merges, retires, or publishes a live skill by itself");
      expect(text).toContain("Publishing remains a separate exact-hash protected action");
      expect(text).toContain("open it with Plannotator in the background");
    }
  });
});

describe("COACH_PROPOSE_GUIDE_TEXT", () => {
  test("explains that no evidence group id is required up front", () => {
    expect(COACH_PROPOSE_GUIDE_TEXT).toContain("needs a specific evidence group id, and none was given");
    expect(COACH_PROPOSE_GUIDE_TEXT).toContain("You do not need to already know a group id to use this:");
  });

  test("points the user at /coach review as the way to discover a group id in plain language", () => {
    expect(COACH_PROPOSE_GUIDE_TEXT).toContain(
      "Run /coach review to see every evidence group gathered so far, in plain language, along with what's still missing.",
    );
  });

  test("states it never creates or changes anything by itself", () => {
    expect(COACH_PROPOSE_GUIDE_TEXT).toContain("This never creates or changes anything by itself.");
  });
});
