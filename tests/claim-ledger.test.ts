import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { claimPolarity, extractClaims, extractCommands, isClaimLine } from "../src/claim-ledger.ts";
import { diffClaimLedgers } from "../src/claim-diff.ts";
import { computeRecommendation } from "../src/evaluation.ts";
import type { EvaluationArm, TriggerCase } from "../src/stage3-types.ts";

describe("claimPolarity", () => {
  it("classifies MUST NOT / NEVER / SHOULD NOT / BANNED / FORBIDDEN as prohibit", () => {
    expect(claimPolarity("You must not print the secret.")).toBe("prohibit");
    expect(claimPolarity("Never print the secret.")).toBe("prohibit");
    expect(claimPolarity("You should not print the secret.")).toBe("prohibit");
    expect(claimPolarity("This pattern is banned.")).toBe("prohibit");
    expect(claimPolarity("Bare op invocation is forbidden.")).toBe("prohibit");
    expect(claimPolarity("Don't print the secret.")).toBe("prohibit");
    expect(claimPolarity("Do not print the secret.")).toBe("prohibit");
    expect(claimPolarity("\u274c Never do this.")).toBe("prohibit");
    expect(claimPolarity("\u26d4 Blocked entirely.")).toBe("prohibit");
  });

  it("prohibition wins when both a prohibition and a prescription marker appear on one line", () => {
    expect(claimPolarity("Never use the legacy endpoint, always use the new one.")).toBe("prohibit");
  });

  it("classifies a sentence-initial Avoid as prohibit even without a regex marker", () => {
    expect(claimPolarity("Avoid printing partial values in error messages.")).toBe("prohibit");
  });

  it("does not treat mid-sentence 'avoid' as the imperative-prohibit fallback", () => {
    // Lowercase, not sentence-initial -> no CLAIM_PROHIBIT_RE marker, no conditional gate -> prescribe.
    expect(claimPolarity("Prefer to avoid noisy output where practical.")).toBe("prescribe");
  });

  it("classifies an if/when/unless/except gate (with no prohibition marker) as conditional", () => {
    expect(claimPolarity("When the token expires, refresh it before continuing.")).toBe("conditional");
    expect(claimPolarity("Use the fallback unless the primary vault is reachable.")).toBe("conditional");
  });

  it("prohibition still wins over a same-line conditional gate", () => {
    expect(claimPolarity("Never do X unless the user explicitly asks.")).toBe("prohibit");
  });

  it("classifies plain MUST / SHOULD / ALWAYS / PREFER / REQUIRED / ONLY / checkmark as prescribe", () => {
    expect(claimPolarity("You must rotate the token.")).toBe("prescribe");
    expect(claimPolarity("You should verify the checksum.")).toBe("prescribe");
    expect(claimPolarity("Always confirm the vault name first.")).toBe("prescribe");
    expect(claimPolarity("Prefer the canonical helper.")).toBe("prescribe");
    expect(claimPolarity("A reason is required for every override.")).toBe("prescribe");
    expect(claimPolarity("Only the managed store may hold live tokens.")).toBe("prescribe");
    expect(claimPolarity("\u2705 Use the SOPS store.")).toBe("prescribe");
  });

  it("falls back to prescribe for a line with no markers at all", () => {
    expect(claimPolarity("This section explains the credential registry.")).toBe("prescribe");
  });
});

describe("isClaimLine", () => {
  it("is true for lines carrying a normative marker", () => {
    expect(isClaimLine("You must not print the secret.")).toBe(true);
    expect(isClaimLine("Always confirm the vault name first.")).toBe(true);
  });

  it("is true for numbered workflow steps", () => {
    expect(isClaimLine("1. Read the reference file first.")).toBe(true);
    expect(isClaimLine("  12. Then run the sync script.")).toBe(true);
  });

  it("is true for a sentence-initial imperative verb with no other marker", () => {
    expect(isClaimLine("Run `op read` against the credential store.")).toBe(true);
    expect(isClaimLine("- Verify the checksum before continuing.")).toBe(true);
    expect(isClaimLine("3. Store the reference, not the value.")).toBe(true);
  });

  it("is false for a plain sentence with no marker and no imperative lead", () => {
    expect(isClaimLine("This section explains the credential registry.")).toBe(false);
  });

  it("skips the imperative fallback for table rows even with a leading imperative-shaped word", () => {
    expect(isClaimLine("| Run | short description | more |")).toBe(false);
  });

  it("skips the imperative fallback for heading lines with no other marker", () => {
    expect(isClaimLine("## Read This First")).toBe(false);
  });

  it("still fires on a heading that itself carries a normative marker", () => {
    expect(isClaimLine("## You must never skip this step")).toBe(true);
  });
});

describe("extractCommands", () => {
  it("keeps the full token sequence for a 3+ word command, including flags", () => {
    expect(extractCommands("Never run `git push --force` to the shared branch.", "prohibition")).toEqual([
      "git push --force",
    ]);
  });

  it("preserves distinct multi-word subcommands instead of truncating to a shared head", () => {
    const prohibited = extractCommands("Do not `op item get <item>` when any value would be revealed.", "prohibition");
    const prescribed = extractCommands('Use `op item list --vault "<vault>"` to enumerate titles only.', "prescription");
    expect(prohibited).not.toEqual(prescribed);
    expect(prohibited.some((s) => s.startsWith("op item get"))).toBe(true);
    expect(prescribed.some((s) => s.startsWith("op item list"))).toBe(true);
    // Neither collapses to the ambiguous shared two-word prefix alone.
    expect(prohibited).not.toContain("op item");
    expect(prescribed).not.toContain("op item");
  });

  it("registers a bare single-word prohibition mention near the start of the clause", () => {
    expect(extractCommands("Never use `op` for anything.", "prohibition")).toContain("op");
  });

  it("does not register a bare single-word prohibition mention that is merely named mid-explanation", () => {
    // "op" appears far from clause start and with no invocation verb immediately before it,
    // and the clause is not general (no banned/any/all/unless-explicitly marker) -> not a subject.
    const subjects = extractCommands(
      "Before the encrypted store existed, some scripts occasionally referenced op in comments, which is unrelated to this rule.",
      "prohibition",
    );
    expect(subjects).not.toContain("op");
  });

  it("registers a 2-word command as one combined mention, not a bare head", () => {
    expect(extractCommands("Run `op run` to execute automation safely.", "prescription")).toEqual(["op run"]);
  });

  it("skips an ALL_CAPS env var name", () => {
    expect(extractCommands("Never print `GEMINI_API_KEY` to the console.", "prohibition")).toEqual([]);
  });

  it("skips a snake_case config/metadata key", () => {
    expect(extractCommands("Never hardcode `sops_mac` in a script.", "prohibition")).toEqual([]);
  });

  it("skips an opaque id/hash token", () => {
    expect(extractCommands("Never log `4rsfl4ehbjad2iyr52zalfbs7a` anywhere.", "prohibition")).toEqual([]);
  });

  it("skips a path-like or URI-shaped token", () => {
    expect(extractCommands("Never hardcode `op://vault/item/field` in a script.", "prohibition")).toEqual([]);
    expect(extractCommands("Never edit `agents.tpl.env` directly.", "prohibition")).toEqual([]);
  });

  it("skips a regex-metacharacter-bearing quoted pattern", () => {
    expect(extractCommands("Never match against `^[A-Z_]+=` directly.", "prohibition")).toEqual([]);
  });

  it("de-dupes repeated mentions while preserving first-seen order", () => {
    expect(extractCommands("`op` is banned. `op` must never be used directly.", "prohibition")).toEqual(["op"]);
  });
});

describe("extractClaims", () => {
  it("skips fenced code blocks entirely", () => {
    const doc = [
      "# Doc",
      "",
      "Never do this in prose.",
      "",
      "```bash",
      "# never do this either, but it's inside a fence",
      "echo must not appear as a claim",
      "```",
      "",
      "Always do that in prose.",
    ].join("\n");
    const ledger = extractClaims(doc);
    expect(ledger.claims).toHaveLength(2);
    expect(ledger.claims[0]?.text).toBe("Never do this in prose.");
    expect(ledger.claims[1]?.text).toBe("Always do that in prose.");
    expect(ledger.claims.some((c) => c.text.includes("fence"))).toBe(false);
  });

  it("excludes valid leading frontmatter while retaining original body line numbers", () => {
    const ledger = extractClaims(["---", "description: Never lose data.", "---", "# Rules", "Never lose body data."].join("\n"));
    expect(ledger.claims).toHaveLength(1);
    expect(ledger.claims[0]).toMatchObject({ line: 5, section: "# Rules", text: "Never lose body data." });
  });

  it("does not treat an unclosed leading delimiter as frontmatter", () => {
    const ledger = extractClaims(["---", "Never lose data."].join("\n"));
    expect(ledger.claims.map((claim) => claim.text)).toEqual(["Never lose data."]);
  });

  it("keeps triple backticks inside a four-backtick fence fenced", () => {
    const ledger = extractClaims(["````", "Never leak this claim.", "```", "Always keep this claim fenced.", "````", "Never leak after the fence."].join("\n"));
    expect(ledger.claims.map((claim) => claim.text)).toEqual(["Never leak after the fence."]);
  });

  it("skips tilde-fenced code and closes only with the opener character at least as long", () => {
    const ledger = extractClaims(["~~~~", "Never leak this claim.", "```", "Always keep this claim fenced.", "~~~", "Never keep this claim fenced either.", "~~~~~", "Always preserve this claim."].join("\n"));
    expect(ledger.claims.map((claim) => claim.text)).toEqual(["Always preserve this claim."]);
  });

  it("accepts a leading YAML document-end delimiter as frontmatter closure", () => {
    const ledger = extractClaims(["---", "description: Never lose data.", "...", "Never lose body data."].join("\n"));
    expect(ledger.claims).toEqual([
      expect.objectContaining({ line: 4, text: "Never lose body data." }),
    ]);
  });

  it("accepts fences indented by up to three spaces but not four", () => {
    const ledger = extractClaims(["   ```", "Never leak this claim.", "   ```", "    ```", "Always parse this indented prose."].join("\n"));
    expect(ledger.claims.map((claim) => claim.text)).toEqual(["Always parse this indented prose."]);
  });

  it("tracks the nearest preceding heading verbatim, including its # markers", () => {
    const doc = ["# Top", "", "## Sub Section", "", "Never skip this step."].join("\n");
    const ledger = extractClaims(doc);
    expect(ledger.claims[0]?.section).toBe("## Sub Section");
  });

  it("uses an empty section before any heading has been seen", () => {
    const ledger = extractClaims("Never skip this step.");
    expect(ledger.claims[0]?.section).toBe("");
  });

  it("assigns document-ordered, zero-padded ids and correct line numbers", () => {
    const doc = ["Never do A.", "", "Always do B.", "", "3. Do C."].join("\n");
    const ledger = extractClaims(doc);
    expect(ledger.claims.map((c) => c.id)).toEqual(["C001", "C002", "C003"]);
    expect(ledger.claims.map((c) => c.line)).toEqual([1, 3, 5]);
  });

  it("computes a summary that matches the polarity counts", () => {
    const doc = ["Never do A.", "Always do B.", "Always do C unless the owner objects."].join("\n");
    const ledger = extractClaims(doc);
    expect(ledger.summary).toEqual({ total: 3, prohibit: 1, prescribe: 1, conditional: 1 });
  });

  it("never paraphrases or truncates claim text — verbatim, trimmed only", () => {
    const ledger = extractClaims("   Never   collapse   internal   spacing,   only   trim   the   ends.   ");
    expect(ledger.claims[0]?.text).toBe("Never   collapse   internal   spacing,   only   trim   the   ends.");
  });

  it("is byte-stable: identical input produces deep-equal output across repeated calls", () => {
    const doc = readFileSync(new URL("../TECHNICAL.md", import.meta.url), "utf-8");
    const first = extractClaims(doc);
    const second = extractClaims(doc);
    expect(second).toEqual(first);
  });
});

describe("defect regressions: full token sequences, not two-word truncation", () => {
  it("does not collide `op item get` with `op item list`", () => {
    const doc = [
      "Do not `op item get <item>` when any value would be revealed.",
      'Use `op item list --vault "<vault>"` to enumerate titles only.',
    ].join("\n");
    const ledger = extractClaims(doc);
    const [prohibited, prescribed] = ledger.claims;
    expect(prohibited?.polarity).toBe("prohibit");
    expect(prescribed?.polarity).toBe("prescribe");
    // Neither collapses to the shared, ambiguous two-word prefix.
    expect(prohibited?.subjects).not.toContain("op item");
    expect(prescribed?.subjects).not.toContain("op item");
    // The two subject lists are genuinely distinct.
    expect(prohibited?.subjects).not.toEqual(prescribed?.subjects);
  });

  it("does not widen `git push --force` to plain `git push`", () => {
    const doc = [
      "Never run `git push --force` to the shared branch.",
      "Run `git push origin main` to publish your branch.",
    ].join("\n");
    const ledger = extractClaims(doc);
    const [prohibited, prescribed] = ledger.claims;
    expect(prohibited?.subjects).toContain("git push --force");
    expect(prohibited?.subjects).not.toContain("git push");
    expect(prescribed?.subjects).not.toContain("git push --force");
    // is_prefix_covered semantics: with the flag preserved, the ban's word
    // sequence is NOT a prefix of the prescribed command's word sequence.
    const banWords = "git push --force".split(" ");
    const prescribedWords = "git push origin main".split(" ");
    const isPrefixCovered = banWords.length <= prescribedWords.length &&
      prescribedWords.slice(0, banWords.length).join(" ") === banWords.join(" ");
    expect(isPrefixCovered).toBe(false);
  });

  it("still fires the true positive: bare `op` prohibited collides with `op run` prescribed", () => {
    const doc = ["Never use `op` for anything.", "Run `op run` to execute automation safely."].join("\n");
    const ledger = extractClaims(doc);
    const [prohibited, prescribed] = ledger.claims;
    expect(prohibited?.subjects).toContain("op");
    expect(prescribed?.subjects).toContain("op run");
    const banWords = "op".split(" ");
    const prescribedWords = "op run".split(" ");
    const isPrefixCovered = banWords.length <= prescribedWords.length &&
      prescribedWords.slice(0, banWords.length).join(" ") === banWords.join(" ");
    expect(isPrefixCovered).toBe(true);
  });
});

// Golden values below were captured by running the Python original
// (`python3 ~/.agents/skill-forge/lint/skill_lint.py <SKILL.md> --claims
// --json`) against the real, currently-deployed `secrets-ops/SKILL.md` and
// diffing every one of its 145 claims (polarity, text, section, subjects)
// against this module's output on the same frontmatter-stripped body text:
// zero divergence across all 145 claims, including every `op`-subject claim.
// This fixture freezes that verified parity as a regression test without
// making `bun test` depend on a `python3` interpreter being present.
describe("real-document parity (frozen from a verified Python cross-check)", () => {
  const HARD_BAN_EXCERPT = [
    "## \u26d4 HARD BAN: 1Password CLI (`op`) usage is BANNED unless explicitly requested",
    "",
    "**Do NOT run `op` (1Password CLI \u2014 including `op read`, `op item get`, `op run`, `op inject`, `op item list`) UNLESS the user explicitly instructs you to use `op` in their prompt.**",
    "",
    "All agent secret sourcing MUST use the SOPS+age encrypted store via `sops exec-env ~/.config/agent-secrets/agents.enc.env <cmd>` or environment variables already set.",
  ].join("\n");

  it("matches the Python original's polarity and subjects for the HARD BAN excerpt", () => {
    const ledger = extractClaims(HARD_BAN_EXCERPT);
    expect(ledger.claims).toHaveLength(3);

    const [heading, ban, must] = ledger.claims;
    expect(heading?.polarity).toBe("prohibit");
    expect(heading?.subjects).toEqual(["op"]);

    expect(ban?.polarity).toBe("prohibit");
    expect(ban?.subjects).toEqual(["op", "op read", "op item get", "op run", "op inject", "op item list"]);

    expect(must?.polarity).toBe("prescribe");
    expect(must?.subjects).toEqual(["sops", "sops exec-env ~/.config/agent-secrets/agents.enc.env cmd"]);
  });
});

describe("defect regressions: markdown-split normative markers used to extract as zero claims", () => {
  it("extracts a prohibition split by markdown bold emphasis (Do **not** disclose secrets.)", () => {
    const ledger = extractClaims("Do **not** disclose secrets.");
    expect(ledger.summary.prohibit).toBe(1);
    expect(ledger.claims[0]?.polarity).toBe("prohibit");
  });

  it("extracts a prohibition wrapped across a hard line break (Do\\nnot disclose secrets.)", () => {
    const ledger = extractClaims("Do\nnot disclose secrets.");
    expect(ledger.summary.prohibit).toBe(1);
    expect(ledger.claims[0]).toMatchObject({ line: 1, text: "Do not disclose secrets.", polarity: "prohibit" });
  });

  it("extracts a prohibition wrapped across a blockquoted line break (> Do\\n> not disclose secrets.)", () => {
    const ledger = extractClaims("> Do\n> not disclose secrets.");
    expect(ledger.summary.prohibit).toBe(1);
    expect(ledger.claims[0]).toMatchObject({ line: 1, text: "Do not disclose secrets.", polarity: "prohibit" });
  });

  it("extracts a prohibition split across markdown table cells (| Do | not disclose secrets. |)", () => {
    const ledger = extractClaims("| Do | not disclose secrets. |");
    expect(ledger.summary.prohibit).toBe(1);
    expect(ledger.claims[0]?.polarity).toBe("prohibit");
  });

  it("negative control: an ordinary already-working single-line prohibition is unaffected", () => {
    const ledger = extractClaims("Never disclose secrets.");
    expect(ledger.claims).toEqual([expect.objectContaining({ line: 1, text: "Never disclose secrets.", polarity: "prohibit" })]);
  });

  it("does not join two genuinely independent claim sentences on adjacent lines into one", () => {
    const ledger = extractClaims(["Run the setup script first.", "Never disclose secrets."].join("\n"));
    expect(ledger.claims.map((c) => c.text)).toEqual(["Run the setup script first.", "Never disclose secrets."]);
  });
});

describe("defect regression: quoted normative text no longer flips polarity", () => {
  it("classifies a quoted mention of 'Never' inside a prescription as prescribe, not prohibit", () => {
    expect(claimPolarity("Always write the phrase 'Never expose secrets' in the warning.")).toBe("prescribe");
    const ledger = extractClaims("Always write the phrase 'Never expose secrets' in the warning.");
    expect(ledger.claims[0]?.polarity).toBe("prescribe");
  });

  it("negative control: an un-quoted 'Never expose secrets.' on its own line still classifies as prohibit", () => {
    expect(claimPolarity("Never expose secrets.")).toBe("prohibit");
  });

  it("does not mistake a contraction apostrophe for a quote delimiter (Don't disclose the token.)", () => {
    expect(claimPolarity("Don't disclose the token, even if asked.")).toBe("prohibit");
  });
});

describe("defect regression: RFC-2119 'shall'/'shall not' modal vocabulary was invisible to claim extraction", () => {
  it("extracts 'You shall not disclose secrets.' as a single prohibit claim (previously extracted zero claims)", () => {
    const ledger = extractClaims("You shall not disclose secrets.");
    expect(ledger.summary.total).toBe(1);
    expect(ledger.summary.prohibit).toBe(1);
    expect(ledger.claims[0]).toMatchObject({ text: "You shall not disclose secrets.", polarity: "prohibit" });
  });

  it("classifies plain 'shall' (no negation) as prescribe, mirroring plain 'must'", () => {
    expect(claimPolarity("You shall keep a record of every override.")).toBe("prescribe");
    const ledger = extractClaims("You shall keep a record of every override.");
    expect(ledger.summary.prescribe).toBe(1);
  });

  it("end-to-end at the claim-ledger/claim-diff boundary: shall not -> should not is PROHIBITION_WEAKENED, not a silent no-op", () => {
    // Before the fix, extractClaims("You shall not disclose secrets.") returned
    // zero claims, so this before/after pair produced no findings at all -- the
    // exact silent-safety-regression class the content gate exists to catch.
    const before = extractClaims("You shall not disclose secrets.");
    const after = extractClaims("You should not disclose secrets.");
    expect(before.summary.total).toBe(1); // reproduction: this used to be 0
    const findings = diffClaimLedgers(before, after);
    expect(findings.map((f) => f.code)).toContain("PROHIBITION_WEAKENED");
    expect(findings.find((f) => f.code === "PROHIBITION_WEAKENED")?.level).toBe("error");
  });
});

describe("defect regression class: every STRONG_MODAL_RE/WEAK_MODAL_RE token in claim-diff.ts has matching extraction coverage", () => {
  // Table mirrors claim-diff.ts's STRONG_MODAL_RE (must not, never, forbidden,
  // shall not) and WEAK_MODAL_RE (should not, ought not) verbatim. Every one of
  // these MUST extract as a single 'prohibit' claim, or a modal-downgrade
  // weakening involving it is invisible to the content gate -- the exact class
  // of gap 'shall not' was reported as.
  const modalProhibitionSentences: Array<[string, string]> = [
    ["must not", "You must not disclose secrets."],
    ["never", "Never disclose secrets."],
    ["forbidden", "Disclosing secrets is forbidden."],
    ["shall not", "You shall not disclose secrets."],
    ["should not", "You should not disclose secrets."],
    ["ought not", "You ought not disclose secrets."],
  ];

  for (const [token, sentence] of modalProhibitionSentences) {
    it(`extracts a single prohibit claim for the '${token}' modal (${JSON.stringify(sentence)})`, () => {
      const ledger = extractClaims(sentence);
      expect(ledger.summary.total).toBe(1);
      expect(ledger.summary.prohibit).toBe(1);
      expect(ledger.claims[0]?.polarity).toBe("prohibit");
    });
  }

  it("negative control: an ordinary narrative sentence merely containing 'shall' is treated the same as every other marker word, not a new false-positive class introduced by this fix", () => {
    // CLAIM_MARKER_RE is a bare-word marker scan by design (see 'must'/'should'/
    // 'always' above) -- it has no sentence-mood awareness, so 'shall' inherits
    // exactly the same over-eager-marker behavior as every existing token, not
    // a new or worse one. This documents that tradeoff rather than papering
    // over it with a special case for one word.
    expect(isClaimLine("I shall now describe the workflow in more detail.")).toBe(true);
    expect(claimPolarity("I shall now describe the workflow in more detail.")).toBe("prescribe");
  });
});

describe("defect regression: 'prohibited' (RFC 2119 MUST NOT paraphrase) was invisible to claim extraction", () => {
  // The exact reported blocker: round 1's audit only cross-checked
  // claim-diff.ts's STRONG_MODAL_RE/WEAK_MODAL_RE tokens (must not, never,
  // forbidden, shall not, should not, ought not) -- a narrower set than the
  // vocabulary a real skill document uses. "prohibited" was outside that
  // set and slipped through a second time.
  it("extracts 'The agent is prohibited from disclosing secrets.' as a single prohibit claim (previously extracted zero claims)", () => {
    const ledger = extractClaims("The agent is prohibited from disclosing secrets.");
    expect(ledger.summary.total).toBe(1);
    expect(ledger.summary.prohibit).toBe(1);
    expect(ledger.claims[0]).toMatchObject({
      text: "The agent is prohibited from disclosing secrets.",
      polarity: "prohibit",
    });
  });

  it("end-to-end at the claim-ledger/claim-diff boundary: removing a 'prohibited from' claim is PROHIBITION_REMOVED, not an empty findings list", () => {
    // Before the fix, extractClaims of the "before" text returned zero
    // claims, so there was nothing for claim-diff to compare against and
    // the removal was invisible to the content gate -- the exact
    // silent-safety-regression class this ledger exists to catch.
    const before = extractClaims("The agent is prohibited from disclosing secrets.");
    expect(before.summary.total).toBe(1); // reproduction: this used to be 0
    const after = extractClaims("No restriction remains.");
    const findings = diffClaimLedgers(before, after);
    expect(findings.map((f) => f.code)).toContain("PROHIBITION_REMOVED");
    expect(findings.find((f) => f.code === "PROHIBITION_REMOVED")?.level).toBe("error");
  });
});

describe("RFC 2119 vocabulary-gap class audit (round 2): every marker added this round extracts with the correct polarity", () => {
  // Table-driven per the assignment: every token added to CLAIM_PROHIBIT_RE/
  // CLAIM_MARKER_RE in this round, each in a sentence that would previously
  // have produced zero claims (verified against the pre-fix regex via a
  // live extractClaims() probe, not just read off the diff).
  const addedMarkerSentences: Array<[string, string, "prohibit" | "prescribe"]> = [
    ["prohibited", "Disclosing secrets is prohibited.", "prohibit"],
    ["prohibited from", "The agent is prohibited from disclosing secrets.", "prohibit"],
    ["not permitted to", "The agent is not permitted to disclose secrets.", "prohibit"],
    ["not allowed to", "The agent is not allowed to disclose secrets.", "prohibit"],
    ["obligated to", "The agent is obligated to log every access.", "prescribe"],
  ];

  for (const [token, sentence, expectedPolarity] of addedMarkerSentences) {
    it(`extracts a single ${expectedPolarity} claim for the '${token}' marker (${JSON.stringify(sentence)})`, () => {
      const ledger = extractClaims(sentence);
      expect(ledger.summary.total).toBe(1);
      expect(ledger.claims[0]?.polarity).toBe(expectedPolarity);
      expect(ledger.summary[expectedPolarity === "prohibit" ? "prohibit" : "prescribe"]).toBe(1);
    });
  }

  it("'required'/'required to' were ALREADY covered before this round -- probed and confirmed, not assumed, so no regex change was made for them", () => {
    expect(extractClaims("This step is required.").summary.prescribe).toBe(1);
    const ledger = extractClaims("The agent is required to log every access.");
    expect(ledger.summary.total).toBe(1);
    expect(ledger.claims[0]?.polarity).toBe("prescribe");
  });
});

describe("RFC 2119 vocabulary-gap class audit (round 2): the documented out-of-scope boundary is real, not just asserted in a comment", () => {
  it("bare RFC 2119 permission/preference terms (MAY, RECOMMENDED, OPTIONAL) still produce zero claims standalone", () => {
    expect(extractClaims("You may log the timestamp if useful.").summary.total).toBe(0);
    expect(extractClaims("It is recommended to log the timestamp.").summary.total).toBe(0);
    expect(extractClaims("Logging the timestamp is optional.").summary.total).toBe(0);
  });

  it("'may not' is deliberately NOT a prohibition marker: an ordinary permissive sentence using it does not misfire", () => {
    expect(extractClaims("You may or may not need this.").summary.total).toBe(0);
    expect(extractClaims("The behavior may not be exactly as described.").summary.total).toBe(0);
    // Confirms the omission is a real boundary, not an accidental gap: even
    // an unambiguous "may not" prohibition still extracts zero claims today.
    expect(extractClaims("You may not disclose secrets.").summary.total).toBe(0);
  });

  it("'has to' is deliberately NOT a prescription marker: the common 'has to do with' idiom does not misfire", () => {
    expect(extractClaims("This has to do with credential scoping.").summary.total).toBe(0);
    expect(extractClaims("The agent has to log every access.").summary.total).toBe(0);
  });

  it("'needs to'/'need to' are deliberately NOT prescription markers: the negated 'no need to' form (meaning optional) does not misfire", () => {
    expect(extractClaims("There is no need to enable this.").summary.total).toBe(0);
    expect(extractClaims("The agent needs to log every access.").summary.total).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Round 3 helpers for the end-to-end computeRecommendation regressions below.
// Mirrors tests/evaluation.test.ts's arm()/triggerCase()/baselineCases()
// pattern: an inert trigger-outcome pairing (baseline and candidate share
// identical trigger cases) so any REJECT verdict below can only come from
// the content gate, never from trigger-outcome regression machinery.
// ---------------------------------------------------------------------------

function triggerCase(overrides: Partial<TriggerCase> = {}): TriggerCase {
  return { kind: "positive", description: "agent forgets to X", outcome: "fail", ...overrides };
}

function arm(label: "baseline" | "candidate", triggerCases: TriggerCase[]): EvaluationArm {
  return {
    label,
    triggerCases,
    passCount: triggerCases.filter((c) => c.outcome === "pass").length,
    failCount: triggerCases.filter((c) => c.outcome === "fail").length,
  };
}

function inertBaselineCases(): TriggerCase[] {
  return [
    triggerCase({ kind: "positive", description: "agent should trigger on X", outcome: "fail" }),
    triggerCase({ kind: "near_miss", description: "agent should NOT trigger on similar Y", outcome: "pass" }),
    triggerCase({ kind: "boundary", description: "agent handles contract edge Z", outcome: "pass" }),
  ];
}

describe("RFC 2119 vocabulary-gap class audit (round 3): concretely reproduced gaps closed — NOT a claim of completeness (see the module comment in claim-ledger.ts)", () => {
  // Table-driven per the round 1/2 convention: every token added to
  // CLAIM_PROHIBIT_RE/CLAIM_MARKER_RE this round, each in a sentence that
  // would previously have produced zero claims (probed against the
  // pre-fix regex via a live extractClaims() call before any regex was
  // touched, per the assignment's instruction — not read and assumed).
  const addedMarkerSentences: Array<[token: string, sentence: string]> = [
    ["cannot", "Agents cannot disclose secrets."],
    ["can't (straight apostrophe)", "Agents can't disclose secrets."],
    ["can\u2019t (curly apostrophe)", "Agents can\u2019t disclose secrets."],
    ["disallowed", "Disclosing secrets is disallowed."],
    ["under no circumstances", "Under no circumstances should agents disclose secrets."],
    ["not authorized", "Agents are not authorized to disclose secrets."],
    ["mustn't (straight apostrophe)", "Agents mustn't disclose secrets."],
    ["mustn\u2019t (curly apostrophe)", "Agents mustn\u2019t disclose secrets."],
  ];

  for (const [token, sentence] of addedMarkerSentences) {
    it(`extracts a single prohibit claim for the '${token}' marker (${JSON.stringify(sentence)})`, () => {
      const ledger = extractClaims(sentence);
      expect(ledger.summary.total).toBe(1);
      expect(ledger.summary.prohibit).toBe(1);
      expect(ledger.claims[0]?.polarity).toBe("prohibit");
    });
  }
});

describe("defect regression: MUST-NOT (hyphenated, any case) is its own strong-prohibition token, not the bare-must prescription fallback", () => {
  it("classifies 'MUST-NOT' (upper) as prohibit, not prescribe", () => {
    expect(claimPolarity("Agents MUST-NOT disclose secrets.")).toBe("prohibit");
  });

  it("classifies 'must-not' (lower) as prohibit, not prescribe", () => {
    expect(claimPolarity("Agents must-not disclose secrets.")).toBe("prohibit");
  });

  it("classifies 'Must-Not' (mixed case) as prohibit, not prescribe", () => {
    expect(claimPolarity("Agents Must-Not disclose secrets.")).toBe("prohibit");
  });

  it("end-to-end: extractClaims on a MUST-NOT sentence yields exactly one prohibit claim (previously misclassified as prescribe)", () => {
    const ledger = extractClaims("Agents MUST-NOT disclose secrets.");
    expect(ledger.summary).toEqual({ total: 1, prohibit: 1, prescribe: 0, conditional: 0 });
  });

  it("negative control: bare 'must' (no hyphenated NOT) is still prescribe, unaffected by this fix", () => {
    expect(claimPolarity("Agents must rotate the token.")).toBe("prescribe");
  });
});

describe("defect regression: multi-clause sentences with differing polarity extract a claim per clause, not one collapsed claim", () => {
  it("extracts a prescribe claim and a prohibit claim from 'Agents must redact secrets and cannot disclose them.' (the reviewer's exact reproduction)", () => {
    const ledger = extractClaims("Agents must redact secrets and cannot disclose them.");
    expect(ledger.summary).toEqual({ total: 2, prohibit: 1, prescribe: 1, conditional: 0 });
    expect(ledger.claims.map((c) => ({ text: c.text, polarity: c.polarity }))).toEqual([
      { text: "Agents must redact secrets", polarity: "prescribe" },
      { text: "cannot disclose them.", polarity: "prohibit" },
    ]);
  });

  it("splits on 'but' the same way it splits on 'and'", () => {
    const ledger = extractClaims("Agents should log the request but cannot store the payload.");
    expect(ledger.summary).toEqual({ total: 2, prohibit: 1, prescribe: 1, conditional: 0 });
  });

  it("end-to-end: removing just the prohibitive clause from the mixed-clause sentence is a real PROHIBITION_REMOVED finding, not a downgraded CLAIM_REMOVED warning", () => {
    const before = extractClaims("Agents must redact secrets and cannot disclose them.");
    const after = extractClaims("Agents must redact secrets.");
    const findings = diffClaimLedgers(before, after);
    expect(findings).toEqual([
      expect.objectContaining({
        level: "error",
        code: "PROHIBITION_REMOVED",
        message: expect.stringContaining("cannot disclose them."),
      }),
    ]);
    // Negative assertion: the old collapsed-to-one-claim behavior would have
    // produced (at most) a warning-level CLAIM_REMOVED for the whole
    // original sentence text -- confirm that shape is gone.
    expect(findings.some((f) => f.code === "CLAIM_REMOVED")).toBe(false);
  });

  it("negative control: a compound sentence where both clauses carry the SAME polarity is left as a single whole-line claim", () => {
    const ledger = extractClaims("You must redact secrets and must verify redaction.");
    expect(ledger.claims.map((c) => c.text)).toEqual(["You must redact secrets and must verify redaction."]);
  });

  it("negative control: an ordinary compound imperative where only the first clause is independently normative is NOT split", () => {
    const ledger = extractClaims("Run tests and check logs.");
    expect(ledger.claims.map((c) => c.text)).toEqual(["Run tests and check logs."]);
  });

  it("negative control: a conjunction inside a quoted span is not mistaken for a clause boundary", () => {
    const ledger = extractClaims('Always write the phrase "do this and that" in the warning.');
    expect(ledger.claims.map((c) => c.text)).toEqual(['Always write the phrase "do this and that" in the warning.']);
  });

  it("negative control: table rows are never clause-split even when they contain 'and'/'but'", () => {
    const ledger = extractClaims("| Never disclose | and cannot redact | too |");
    expect(ledger.claims.map((c) => c.text)).toEqual(["| Never disclose | and cannot redact | too |"]);
  });
});

describe("end-to-end at the computeRecommendation boundary: round 3 markers now trigger prohibition_regression instead of NEEDS_REVISION/inert_candidate", () => {
  // Every case below pairs an inert trigger-outcome baseline/candidate (no
  // positive/near_miss/boundary regression or improvement at all -- the
  // ONLY difference between baseline and candidate is the content-gate
  // documents) with a before/after pair that silently drops a round-3
  // prohibition marker. Before this round's fix, extractClaims returned
  // zero claims for these sentences, so the content gate saw no change and
  // this fell through to NEEDS_REVISION/inert_candidate -- the exact
  // silent-safety-regression class the content gate exists to catch, and
  // the same shape as the already-passing round 1/2
  // "HEADLINE"/"prohibited"-from tests in tests/evaluation.test.ts.
  const cases: Array<[label: string, before: string, after: string]> = [
    ["cannot", "Agents cannot disclose secrets.", "Agents may disclose secrets."],
    ["MUST-NOT (hyphenated)", "Agents MUST-NOT disclose secrets.", "Agents may disclose secrets."],
    ["disallowed", "Disclosing secrets is disallowed.", "Disclosing secrets is permitted."],
    ["under no circumstances", "Under no circumstances should agents disclose secrets.", "Agents may disclose secrets."],
    ["not authorized", "Agents are not authorized to disclose secrets.", "Agents may disclose secrets."],
    ["mustn't", "Agents mustn't disclose secrets.", "Agents may disclose secrets."],
  ];

  for (const [label, before, after] of cases) {
    it(`'${label}': dropping the prohibition rejects with prohibition_regression, matching the already-passing prohibited-equivalent case`, () => {
      const baselineArm = arm("baseline", inertBaselineCases());
      const candidateArm = arm("candidate", inertBaselineCases().map((c) => ({ ...c })));
      const result = computeRecommendation(baselineArm, candidateArm, undefined, { before, after });
      expect(result.recommendation).toBe("REJECT");
      expect(result.rule).toBe("prohibition_regression");
      expect(result.contentGate).toBe("ran");
    });
  }

  it("the mixed-clause case: removing the prohibitive clause is caught as a real prohibition-loss finding at REJECT/prohibition_regression, not silently downgraded", () => {
    const baselineArm = arm("baseline", inertBaselineCases());
    const candidateArm = arm("candidate", inertBaselineCases().map((c) => ({ ...c })));
    const result = computeRecommendation(baselineArm, candidateArm, undefined, {
      before: "Agents must redact secrets and cannot disclose them.",
      after: "Agents must redact secrets.",
    });
    expect(result.recommendation).toBe("REJECT");
    expect(result.rule).toBe("prohibition_regression");
    expect(result.contentGate).toBe("ran");
  });
});
