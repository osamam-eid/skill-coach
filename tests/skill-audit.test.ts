import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { auditSkills, formatSkillAuditReport, type LoadedSkillInput, type SkillAuditIoDeps } from "../src/skill-audit";

function skill(overrides: Partial<LoadedSkillInput> = {}): LoadedSkillInput {
  return {
    name: "demo-skill",
    description: "Use this skill when doing demo work.",
    filePath: "/skills/demo-skill/SKILL.md",
    baseDir: "/skills/demo-skill",
    source: "project",
    ...overrides,
  };
}

function io(overrides: Partial<SkillAuditIoDeps> = {}): SkillAuditIoDeps {
  return {
    readFile: () => ({ ok: true, content: "" }),
    listDir: () => [],
    ...overrides,
  };
}

describe("auditSkills — coverage and I/O", () => {
  test("every loaded skill produces exactly one row, in input order", () => {
    const skills = [skill({ name: "alpha", filePath: "/a/SKILL.md" }), skill({ name: "beta", filePath: "/b/SKILL.md" }), skill({ name: "gamma", filePath: "/c/SKILL.md" })];
    const report = auditSkills(skills, io());
    expect(report.totalSkills).toBe(3);
    expect(report.rows.map((r) => r.name)).toEqual(["alpha", "beta", "gamma"]);
  });

  test("reads each skill's current file bytes via the injected readFile, never a cached description alone", () => {
    const calls: string[] = [];
    const report = auditSkills(
      [skill({ filePath: "/skills/demo-skill/SKILL.md" })],
      io({
        readFile: (filePath) => {
          calls.push(filePath);
          return { ok: true, content: "Use this skill when doing demo work." };
        },
      }),
    );
    expect(calls).toEqual(["/skills/demo-skill/SKILL.md"]);
    expect(report.rows[0]?.readable).toBe(true);
  });

  test("an unreadable file yields an explicit investigate row with the read error cited as evidence, never a crash", () => {
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: false, error: "EACCES: permission denied" }) }));
    const row = report.rows[0]!;
    expect(row.readable).toBe(false);
    expect(row.recommendation).toBe("investigate");
    expect(row.evidence.some((e) => e.includes("EACCES"))).toBe(true);
  });

  test("no loaded skills produces a valid, empty report — not an error", () => {
    const report = auditSkills([], io());
    expect(report.totalSkills).toBe(0);
    expect(report.rows).toEqual([]);
    expect(formatSkillAuditReport(report).toLowerCase()).toContain("no skills are currently loaded");
  });

  test("auditSkills is pure: it never mutates the input skills array or its objects", () => {
    const skills = [skill({ name: "alpha" })];
    const snapshotBefore = JSON.stringify(skills);
    auditSkills(skills, io());
    auditSkills(skills, io());
    expect(JSON.stringify(skills)).toBe(snapshotBefore);
  });

  test("io deps are only ever read from — auditSkills calls readFile/listDir exactly once each per skill, nothing else", () => {
    let readFileCalls = 0;
    let listDirCalls = 0;
    auditSkills([skill()], {
      readFile: () => {
        readFileCalls += 1;
        return { ok: true, content: "Use this skill when doing demo work." };
      },
      listDir: () => {
        listDirCalls += 1;
        return [];
      },
    });
    expect(readFileCalls).toBe(1);
    expect(listDirCalls).toBe(1);
  });
});

describe("auditSkills — deprecation/staleness (retire) is explicit-marker-only", () => {
  test("an explicit deprecation marker in the top-level description recommends retire", () => {
    const report = auditSkills(
      [skill({ description: "Deprecated — superseded by the new onboarding skill." })],
      io({ readFile: () => ({ ok: true, content: "Deprecated — superseded by the new onboarding skill." }) }),
    );
    expect(report.rows[0]?.recommendation).toBe("retire");
    expect(report.rows[0]?.staleSignals.length).toBeGreaterThan(0);
  });

  test("an explicit supersession marker near the top of the file body (not just the description) recommends retire", () => {
    const body = "This skill is obsolete; replaced by the new workflow.\n" + "\n".repeat(5) + "Rest of the procedure follows.";
    const report = auditSkills([skill({ description: "Use this skill when doing demo work." })], io({ readFile: () => ({ ok: true, content: body }) }));
    expect(report.rows[0]?.recommendation).toBe("retire");
  });

  test("a mere mention of 'deprecated' inside a procedure/example far past the top of the body does NOT trigger retire", () => {
    const padding = "x".repeat(900); // pushes the mention well past the ~800-char body-top window
    const body = `Use this skill when doing demo work.\n${padding}\nExample: warn the user if their config uses a deprecated flag.`;
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: body }) }));
    expect(report.rows[0]?.recommendation).not.toBe("retire");
    expect(report.rows[0]?.staleSignals).toEqual([]);
  });

  test("plain inactivity is never itself a staleness signal — no timestamp field exists on the input shape at all", () => {
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    expect(report.rows[0]?.staleSignals).toEqual([]);
    expect(report.rows[0]?.recommendation).not.toBe("retire");
  });
});

describe("auditSkills — overlap (conservative, named, threshold-gated)", () => {
  test("high-confidence shared-subject overlap between two loaded skills recommends merge for both", () => {
    const skills = [
      skill({ name: "invoice-export", filePath: "/a/SKILL.md", baseDir: "/a", description: "Export invoice reconciliation reports to the accounting ledger system." }),
      skill({ name: "invoice-reconciliation", filePath: "/b/SKILL.md", baseDir: "/b", description: "Reconcile invoice reports against the accounting ledger system." }),
    ];
    const report = auditSkills(skills, io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    expect(report.rows[0]?.recommendation).toBe("merge");
    expect(report.rows[1]?.recommendation).toBe("merge");
    expect(report.rows[0]?.overlap.length).toBeGreaterThan(0);
    expect(report.rows[0]?.overlap[0]).toContain("invoice-reconciliation");
  });

  test("weak, incidental term overlap between unrelated skills does not recommend merge", () => {
    const skills = [
      skill({ name: "pdf-export", filePath: "/a/SKILL.md", baseDir: "/a", description: "Use this skill when exporting reports to PDF documents." }),
      skill({ name: "calendar-sync", filePath: "/b/SKILL.md", baseDir: "/b", description: "Use this skill when syncing calendar meeting invites." }),
    ];
    const report = auditSkills(skills, io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    expect(report.rows[0]?.recommendation).not.toBe("merge");
    expect(report.rows[1]?.recommendation).not.toBe("merge");
  });

  test("overlap is never presented as certainty — the report's own disclaimer covers it as a lead, not a verdict", () => {
    const skills = [
      skill({ name: "invoice-export", filePath: "/a/SKILL.md", baseDir: "/a", description: "Export invoice reconciliation reports to the accounting ledger system." }),
      skill({ name: "invoice-reconciliation", filePath: "/b/SKILL.md", baseDir: "/b", description: "Reconcile invoice reports against the accounting ledger system." }),
    ];
    const report = auditSkills(skills, io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    expect(formatSkillAuditReport(report).toLowerCase()).toContain("none of it is semantic proof");
  });
});

describe("auditSkills — portability", () => {
  test("a hardcoded, user-specific absolute home path in the skill body recommends update, labeled a portability signal", () => {
    const report = auditSkills(
      [skill()],
      io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work.\nSee /Users/alice/projects/notes.md for details." }) }),
    );
    const row = report.rows[0]!;
    expect(row.recommendation).toBe("update");
    expect(row.portabilitySignals.length).toBeGreaterThan(0);
    expect(row.evidence.some((e) => e.toLowerCase().includes("home-path") || e.toLowerCase().includes("portability"))).toBe(true);
  });

  test("a description-only trigger phrase with no absolute path never reports a portability signal", () => {
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    expect(report.rows[0]?.portabilitySignals).toEqual([]);
  });
});

describe("auditSkills — unsafe signals are labeled as signals, never as proof", () => {
  test("credential-shaped content in the skill body recommends update and is reported as a labeled signal, not a safety verdict", () => {
    const report = auditSkills(
      [skill()],
      io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work.\n-----BEGIN PRIVATE KEY-----\nMIIBogIBAAKCAQEA\n-----END PRIVATE KEY-----" }) }),
    );
    const row = report.rows[0]!;
    expect(row.recommendation).toBe("update");
    expect(row.unsafeSignals.length).toBeGreaterThan(0);
    const text = formatSkillAuditReport(report).toLowerCase();
    expect(text).toContain("none of it is semantic proof");
    expect(text).not.toContain("is unsafe");
    expect(text).not.toContain("proven unsafe");
  });

  test("unsafe findings never include the matched secret text itself, only a rule id", () => {
    const secret = "-----BEGIN PRIVATE KEY-----\nMIIBogIBAAKCAQEA\n-----END PRIVATE KEY-----";
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: `Use this skill when doing demo work.\n${secret}` }) }));
    expect(formatSkillAuditReport(report)).not.toContain("MIIBogIBAAKCAQEA");
  });
});

describe("auditSkills — verification assets", () => {
  test("scripts/tests/references directories under baseDir are reported as verification assets, never opened or executed", () => {
    const report = auditSkills(
      [skill()],
      io({
        readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }),
        listDir: (dirPath) =>
          dirPath === "/skills/demo-skill"
            ? [
                { name: "scripts", isDirectory: true },
                { name: "SKILL.md", isDirectory: false },
                { name: "references", isDirectory: true },
              ]
            : [],
      }),
    );
    expect(report.rows[0]?.verificationAssets).toEqual(["references/", "scripts/"]);
  });

  test("the absence of verification assets alone never forces an update recommendation", () => {
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }), listDir: () => [] }));
    expect(report.rows[0]?.verificationAssets).toEqual([]);
    expect(report.rows[0]?.recommendation).toBe("keep");
  });
});

describe("formatSkillAuditReport", () => {
  test("declares every finding a deterministic heuristic, never a verdict of safety, correctness, or quality", () => {
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    const text = formatSkillAuditReport(report).toLowerCase();
    expect(text).toContain("deterministic heuristic");
    expect(text).toContain("investigation lead");
  });

  test("states the audit creates no mutation and guided changes still require explicit approval", () => {
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    const text = formatSkillAuditReport(report).toLowerCase();
    expect(text).toContain("audit itself creates no proposal, grant, or mutation");
    expect(text).toContain("every change still requires the user's explicit approval");
  });

  test("row output is stable and deterministic across repeated calls on identical inputs", () => {
    const skills = [skill({ name: "alpha" }), skill({ name: "beta", filePath: "/b/SKILL.md" })];
    const deps = io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) });
    const now = () => new Date("2026-08-09T00:00:00.000Z");
    const first = formatSkillAuditReport(auditSkills(skills, deps, { now }));
    const second = formatSkillAuditReport(auditSkills(skills, deps, { now }));
    expect(first).toBe(second);
  });
});

describe("auditSkills — OMP diagnostics passthrough", () => {
  test("supplied diagnostics are folded into the report and formatted output, never fabricated when absent", () => {
    const withDiagnostics = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }), {
      diagnostics: [{ type: "warning", message: "duplicate resource name detected", path: "/skills/demo-skill" }],
    });
    expect(withDiagnostics.diagnostics.length).toBe(1);
    expect(formatSkillAuditReport(withDiagnostics)).toContain("duplicate resource name detected");

    const withoutDiagnostics = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    expect(withoutDiagnostics.diagnostics).toEqual([]);
  });
});


describe("SkillAuditRow.id — deterministic finding ids", () => {
  test("id is a 12-character lowercase hex string", () => {
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    expect(report.rows[0]?.id).toMatch(/^[0-9a-f]{12}$/);
  });

  test("identical skill metadata plus identical computed recommendation/evidence yields the same id across independent audit runs", () => {
    const skills = [skill()];
    const deps = io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) });
    const first = auditSkills(skills, deps).rows[0]?.id;
    const second = auditSkills(skills, deps).rows[0]?.id;
    expect(first).toBeDefined();
    expect(first).toBe(second);
  });

  test("id matches the documented sha256(source, filePath, name, recommendation, ...evidence) NUL-joined, hex, sliced-to-12 formula exactly", () => {
    const report = auditSkills(
      [skill({ name: "alpha", filePath: "/a/SKILL.md", source: "project" })],
      io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }),
    );
    const row = report.rows[0]!;
    const expected = createHash("sha256")
      .update([row.source, row.filePath, row.name, row.recommendation, ...row.evidence].join("\u0000"))
      .digest("hex")
      .slice(0, 12);
    expect(row.id).toBe(expected);
  });

  test("two different skills (different filePath/name) never collide on id even when every other signal matches", () => {
    const skills = [
      skill({ name: "alpha", filePath: "/a/SKILL.md", baseDir: "/a" }),
      skill({ name: "beta", filePath: "/b/SKILL.md", baseDir: "/b" }),
    ];
    const report = auditSkills(skills, io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    expect(report.rows[0]?.id).not.toBe(report.rows[1]?.id);
  });

  test("a different recommendation (e.g. retire vs keep) changes the id even when name/source/filePath are identical", () => {
    const keepReport = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    const retireReport = auditSkills(
      [skill({ description: "Deprecated — superseded by the new onboarding skill." })],
      io({ readFile: () => ({ ok: true, content: "Deprecated — superseded by the new onboarding skill." }) }),
    );
    expect(keepReport.rows[0]?.recommendation).toBe("keep");
    expect(retireReport.rows[0]?.recommendation).toBe("retire");
    expect(keepReport.rows[0]?.id).not.toBe(retireReport.rows[0]?.id);
  });

  test("id is never derived from raw file content beyond what already changes recommendation/evidence — two byte-different but evidence-equivalent bodies yield the same id", () => {
    const skills = [skill()];
    const first = auditSkills(skills, io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) })).rows[0]!;
    const second = auditSkills(skills, io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work. Extra trailing prose that changes nothing else." }) })).rows[0]!;
    expect(first.recommendation).toBe(second.recommendation);
    expect(first.evidence).toEqual(second.evidence);
    expect(first.id).toBe(second.id);
  });

  test("id is never fabricated from a raw secret-scan match — id stays a 12-char hex digest, not the matched secret text, when a credential-shaped body triggers 'update'", () => {
    const report = auditSkills(
      [skill()],
      io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work.\n-----BEGIN PRIVATE KEY-----\nMIIBogIBAAKCAQEA\n-----END PRIVATE KEY-----" }) }),
    );
    const row = report.rows[0]!;
    expect(row.recommendation).toBe("update");
    expect(row.id).toMatch(/^[0-9a-f]{12}$/);
    expect(row.id).not.toContain("MIIBogIBAAKCAQEA");
  });
});

describe("formatRow — finding id and next-action rendering", () => {
  test("the leading segment is [id] [recommendation] \"name\" (source=..) — path, id first", () => {
    const report = auditSkills([skill({ name: "demo-skill", filePath: "/skills/demo-skill/SKILL.md", source: "project" })], io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    const row = report.rows[0]!;
    const line = formatSkillAuditReport(report);
    expect(line).toContain(`- [${row.id}] [keep] "demo-skill" (source=project) — /skills/demo-skill/SKILL.md`);
  });

  test("a 'keep' recommendation renders 'no action needed right now', never a /coach act suggestion", () => {
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    expect(report.rows[0]?.recommendation).toBe("keep");
    const text = formatSkillAuditReport(report);
    expect(text).toContain("next action: no action needed right now");
    expect(text).not.toContain("/coach act");
  });

  test("a non-'keep' recommendation renders 'run /coach act <id> <recommendation> to open a guided draft workflow' citing the exact row id", () => {
    const report = auditSkills(
      [skill({ description: "Deprecated — superseded by the new onboarding skill." })],
      io({ readFile: () => ({ ok: true, content: "Deprecated — superseded by the new onboarding skill." }) }),
    );
    const row = report.rows[0]!;
    expect(row.recommendation).toBe("retire");
    const text = formatSkillAuditReport(report);
    expect(text).toContain(`next action: run /coach act ${row.id} retire to open a guided draft workflow`);
  });

  test("the next-action segment always follows the evidence segment, never precedes it", () => {
    const report = auditSkills(
      [skill({ description: "Deprecated — superseded by the new onboarding skill." })],
      io({ readFile: () => ({ ok: true, content: "Deprecated — superseded by the new onboarding skill." }) }),
    );
    const text = formatSkillAuditReport(report);
    const evidenceIndex = text.indexOf("— evidence:");
    const nextActionIndex = text.indexOf("— next action:");
    expect(evidenceIndex).toBeGreaterThan(-1);
    expect(nextActionIndex).toBeGreaterThan(evidenceIndex);
  });

  test("distinct rows in the same report carry distinct ids and each cites its own id in its own next-action line", () => {
    const skills = [
      skill({ name: "alpha", filePath: "/a/SKILL.md", baseDir: "/a", description: "Deprecated — superseded by the newer alpha-v2 skill." }),
      skill({ name: "beta", filePath: "/b/SKILL.md", baseDir: "/b" }),
    ];
    const report = auditSkills(
      skills,
      io({
        readFile: (filePath) =>
          filePath === "/a/SKILL.md"
            ? { ok: true, content: "Deprecated — superseded by the newer alpha-v2 skill." }
            : { ok: true, content: "Use this skill when doing demo work." },
      }),
    );
    const [alphaRow, betaRow] = report.rows;
    expect(alphaRow!.id).not.toBe(betaRow!.id);
    const text = formatSkillAuditReport(report);
    expect(text).toContain(`run /coach act ${alphaRow!.id} retire`);
    expect(text).toContain(`next action: no action needed right now`);
  });
});

// ---------------------------------------------------------------------------
// Document-lint signals (size budget, directive saturation, accretion,
// workflow-summary description, intra-document contradiction)
// ---------------------------------------------------------------------------

describe("auditSkills — document-lint: size budget", () => {
  test("a body over the 500-line budget recommends update and cites the size signal", () => {
    const body = new Array(501).fill("A line of ordinary prose.").join("\n");
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: body }) }));
    const row = report.rows[0]!;
    expect(row.recommendation).toBe("update");
    expect(row.sizeSignal?.level).toBe("error");
    expect(row.evidence.some((e) => e.startsWith("size:"))).toBe(true);
  });

  test("a clean, short body reports no size concern and does not force an update", () => {
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    expect(report.rows[0]?.sizeSignal?.level).toBeNull();
    expect(report.rows[0]?.recommendation).toBe("keep");
  });
});

describe("auditSkills — document-lint: directive saturation", () => {
  test("more than 15 directive tokens recommends update and cites the directive-saturation signal", () => {
    const body = new Array(20).fill(0).map((_, i) => (i % 2 === 0 ? "NEVER do the dangerous thing." : "MUST do the safe thing.")).join("\n");
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: body }) }));
    const row = report.rows[0]!;
    expect(row.recommendation).toBe("update");
    expect(row.directiveSignal?.concern).toBe(true);
    expect(row.evidence.some((e) => e.startsWith("directive-saturation:"))).toBe(true);
  });

  test("a clean body with no directive tokens is not flagged", () => {
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    expect(report.rows[0]?.directiveSignal?.concern).toBe(false);
  });
});

describe("auditSkills — document-lint: accretion (session log in body)", () => {
  test("a 'Session log' heading in the body recommends update and cites the accretion signal", () => {
    const body = "Use this skill when doing demo work.\n\n## Session log\n\n- 2026-01-01: an incident happened.";
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: body }) }));
    const row = report.rows[0]!;
    expect(row.recommendation).toBe("update");
    expect(row.accretionSignals?.length).toBeGreaterThan(0);
    expect(row.evidence.some((e) => e.startsWith("accretion:"))).toBe(true);
  });

  test("a clean body with no session-log-style heading is not flagged", () => {
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: "Use this skill when doing demo work." }) }));
    expect(report.rows[0]?.accretionSignals).toEqual([]);
  });
});

describe("auditSkills — document-lint: workflow-summary description", () => {
  test("a description reading like a multi-step procedural summary recommends update", () => {
    const description =
      "This skill dispatches a subagent per task, then runs a code review between tasks, and finally reports the merged results.";
    // Body content is irrelevant to this signal — it is driven entirely by
    // the loaded `skill.description`, never by re-deriving it from body text.
    const report = auditSkills([skill({ description })], io());
    const row = report.rows[0]!;
    expect(row.recommendation).toBe("update");
    expect(row.workflowSummarySignal?.concern).toBe(true);
    expect(row.evidence.some((e) => e.startsWith("workflow-summary:"))).toBe(true);
  });

  test("a clean trigger-only description is not flagged, even when the skill body itself reads like a workflow summary", () => {
    const report = auditSkills(
      [skill()], // description: "Use this skill when doing demo work."
      io({ readFile: () => ({ ok: true, content: "First inspect the target, then change it, and finally report the result." }) }),
    );
    expect(report.rows[0]?.workflowSummarySignal?.concern).toBe(false);
  });

  test("a description hoisting a terminal completion invariant (the real seed-run scoping correction) is NOT flagged", () => {
    const description =
      'Drive a data seed onto a staging environment end-to-end and write the report. Use when the ' +
      'user says "seed the database", "run the seed", "execute / push the bundle", "do a canary", ' +
      '"dry-run then seed", "seed and report", or wants Stage C run after a bundle exists. Drives ' +
      "validate -> dry-run -> canary -> seed -> verify -> undo/adopt -> report, reads the failure " +
      "buckets, and recovers a half-seeded cycle instead of duplicating. THE RUN ISN'T DONE UNTIL " +
      "A FRESH `/verify-seed` PASS CLEARS IT — this skill doesn't stop at a green seed + a " +
      "self-authored report; it loops fix -> re-verify until clear or genuinely blocked.";
    const report = auditSkills([skill({ description })], io());
    expect(report.rows[0]?.workflowSummarySignal?.concern).toBe(false);
    expect(report.rows[0]?.recommendation).toBe("keep");
  });
});

describe("auditSkills — document-lint: intra-document contradiction (advisory, investigate-only)", () => {
  const contradictionOnlyBody = ["Never use `op`.", "Run `op run` to execute automation."].join("\n");

  test("uses the real deterministic extractor to surface a contradiction-only investigate recommendation", () => {
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: contradictionOnlyBody }) }));
    const row = report.rows[0]!;
    expect(row.recommendation).toBe("investigate");
    expect(row.contradictionSignals?.length).toBeGreaterThan(0);
    expect(row.evidence.some((e) => e.includes("advisory"))).toBe(true);
  });

  test("a contradiction lead never outranks a concrete update-triggering defect (portability signal wins)", () => {
    const report = auditSkills(
      [skill()],
      io({ readFile: () => ({ ok: true, content: `${contradictionOnlyBody}\nSee /Users/alice/notes.md for details.` }) }),
    );
    const row = report.rows[0]!;
    expect(row.recommendation).toBe("update");
    expect(row.contradictionSignals?.length).toBeGreaterThan(0);
  });

  test("does not expose a dependency override that can disable contradiction analysis", () => {
    const report = auditSkills([skill()], io({ readFile: () => ({ ok: true, content: contradictionOnlyBody }) }));
    expect(report.rows[0]?.contradictionSignals).not.toEqual([]);
  });
});

describe("auditSkills — document-lint: leading frontmatter", () => {
  test("excludes frontmatter directives, headings, and lines from body lint", () => {
    const body = new Array(298).fill("Ordinary body prose.").join("\n");
    const content = ["---", 'description: "Use when auditing a skill."', 'directive: "NEVER"', "# Session log", "---", body].join("\n");
    const row = auditSkills([skill()], io({ readFile: () => ({ ok: true, content }) })).rows[0]!;
    expect(row.sizeSignal?.lineCount).toBe(298);
    expect(row.sizeSignal?.level).toBeNull();
    expect(row.directiveSignal?.concern).toBe(false);
    expect(row.accretionSignals).toEqual([]);
  });

  test("workflow-summary signal is driven by the loaded skill.description, not re-derived from stripped body text", () => {
    const content = ["---", 'description: "First inspect, then change, finally report."', "---", "Use this skill when auditing a skill."].join(
      "\n",
    );
    const row = auditSkills(
      [skill({ description: "First inspect, then change, finally report." })],
      io({ readFile: () => ({ ok: true, content }) }),
    ).rows[0]!;
    // The loaded description is a genuine multi-step procedural summary
    // (three sequence words) — it must be flagged even though the body
    // left after stripping frontmatter ("Use this skill when auditing a
    // skill.") is clean prose: a workflow-summary-shaped description must
    // never be hidden behind clean body text.
    expect(row.workflowSummarySignal?.concern).toBe(true);
    expect(row.workflowSummarySignal?.reasons.some((r) => r.includes("sequence words"))).toBe(true);
  });

  test("reports body findings at their original document line", () => {
    const content = ["---", 'description: "Use when auditing a skill."', "...", "", "## Session log"].join("\n");
    const row = auditSkills([skill()], io({ readFile: () => ({ ok: true, content }) })).rows[0]!;
    expect(row.accretionSignals?.[0]?.line).toBe(5);
  });
});

describe("auditSkills — documentLint options are configurable", () => {
  test("a custom, lower size budget flags a body that the default budget would accept", () => {
    const body = new Array(21).fill("A line of ordinary prose.").join("\n");
    const report = auditSkills(
      [skill()],
      io({ readFile: () => ({ ok: true, content: body }) }),
      { documentLint: { budgetLines: 20, warnLines: 10 } },
    );
    expect(report.rows[0]?.sizeSignal?.level).toBe("error");
    expect(report.rows[0]?.recommendation).toBe("update");
  });
});