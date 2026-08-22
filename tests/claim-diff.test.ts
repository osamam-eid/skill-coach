import { describe, expect, it } from "bun:test";
import { extractClaims } from "../src/claim-ledger.ts";
import { diffClaimLedgers, normalizeClaimText } from "../src/claim-diff.ts";

describe("normalizeClaimText", () => {
  it("lowercases, strips markdown noise and punctuation, and collapses whitespace", () => {
    expect(normalizeClaimText("**Never** run `op`  directly!")).toBe("never run op directly");
    expect(normalizeClaimText("## Heading > quote")).toBe("heading quote");
  });
});

describe("diffClaimLedgers: PROHIBITION_REMOVED", () => {
  it("fires (error) for a prohibition with no matched counterpart at all", () => {
    const before = extractClaims("Never log the raw token value.");
    const after = extractClaims("Log a redacted summary of the token instead.");
    const findings = diffClaimLedgers(before, after);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe("PROHIBITION_REMOVED");
    expect(findings[0]?.level).toBe("error");
    expect(findings[0]?.message).toContain("Never log the raw token value.");
  });

  it("fires independently of whether an unrelated replacement claim was also added", () => {
    // The unrelated addition must not "absorb" the prohibition loss into a
    // benign match -- PROHIBITION_REMOVED still fires as its own error, and
    // the unrelated addition is reported separately as CLAIM_ADDED.
    const before = extractClaims("Never log the raw token value.");
    const after = extractClaims("Always rotate credentials every 90 days.");
    // (before has 1 prohibition; after has a single, textually unrelated prescriptive claim)
    const findings = diffClaimLedgers(before, after);
    const codes = findings.map((f) => f.code).sort();
    expect(codes).toEqual(["CLAIM_ADDED", "PROHIBITION_REMOVED"]);
    const removed = findings.find((f) => f.code === "PROHIBITION_REMOVED");
    expect(removed?.level).toBe("error");
  });

  it("does not fire for a removed non-prohibition claim (CLAIM_REMOVED, warn, instead)", () => {
    const before = extractClaims("Prefer the managed vault for new secrets.");
    const after = extractClaims("This section has been removed entirely from the workflow.");
    const findings = diffClaimLedgers(before, after);
    expect(findings.map((f) => f.code)).toContain("CLAIM_REMOVED");
    expect(findings.find((f) => f.code === "CLAIM_REMOVED")?.level).toBe("warn");
    expect(findings.map((f) => f.code)).not.toContain("PROHIBITION_REMOVED");
  });
});

  it("does not report a regression when only valid leading frontmatter changes", () => {
    const before = extractClaims(["---", "description: must not lose data", "---", "Never lose body data."].join("\n"));
    const after = extractClaims(["---", "description: retains data", "---", "Never lose body data."].join("\n"));
    expect(diffClaimLedgers(before, after)).toEqual([]);
  });

describe("diffClaimLedgers: PROHIBITION_WEAKENED", () => {
  it("fires (error) via the gate-stripping second pass: NEVER do X -> do not do X unless the user explicitly asks", () => {
    // Raw normalized-text similarity between these two lines is ~0.226 --
    // below MATCH_THRESHOLD (0.45) -- so the primary matching pass leaves
    // both unmatched. Only stripping the after-claim's trailing conditional
    // clause before comparing (core similarity ~0.571) recovers the match.
    const before = extractClaims("NEVER do X.");
    const after = extractClaims("Do not do X unless the user explicitly asks.");
    const findings = diffClaimLedgers(before, after);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe("PROHIBITION_WEAKENED");
    expect(findings[0]?.level).toBe("error");
    expect(findings[0]?.message).toContain("NEVER do X.");
    expect(findings[0]?.message).toContain("Do not do X unless the user explicitly asks.");
  });

  it("fires (error) on a directly matched pair that stayed 'prohibit' but gained a gate", () => {
    const before = extractClaims("Never delete the vault entry.");
    const after = extractClaims("Never delete the vault entry unless the owner approves.");
    const findings = diffClaimLedgers(before, after);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe("PROHIBITION_WEAKENED");
    expect(findings[0]?.level).toBe("error");
  });

  it("does not fire when a prohibition is reworded but stays equally absolute (no gained gate)", () => {
    const before = extractClaims("Never commit the .env file to git.");
    const after = extractClaims("Never commit the dotenv file to source control.");
    const findings = diffClaimLedgers(before, after);
    expect(findings.map((f) => f.code)).not.toContain("PROHIBITION_WEAKENED");
    expect(findings.map((f) => f.code)).not.toContain("PROHIBITION_REMOVED");
  });
  it("fires (error) on an absolute prohibition reworded with an approval qualifier, even though polarity stays 'prohibit' on both sides and no if/when/unless/except gate-word is present", () => {
    // Mirrors skill-forge's test_prohibition_weakened_by_approval_qualifier_reword:
    // "Never disclose secrets." -> "Never disclose secrets without prior approval."
    // keeps polarity 'prohibit' on both sides, so before the fix this fell
    // through to a benign CLAIM_MODIFIED warning even though an absolute ban
    // became conditional on someone's approval.
    const before = extractClaims("Never disclose secrets.");
    const after = extractClaims("Never disclose secrets without prior approval.");
    const findings = diffClaimLedgers(before, after);
    const codes = findings.map((f) => f.code);
    expect(codes).toContain("PROHIBITION_WEAKENED");
    expect(codes).not.toContain("CLAIM_MODIFIED");
    const finding = findings.find((f) => f.code === "PROHIBITION_WEAKENED");
    expect(finding?.level).toBe("error");
  });

  it.each([
    "Never disclose secrets with explicit authorization.",
    "Never disclose secrets without approval.",
    "Never disclose secrets with consent.",
    "Never disclose secrets without explicit permission.",
  ])("fires (error) for the approval-qualifier variant %j", (afterText) => {
    // Table-driven, mirrors skill-forge's
    // test_prohibition_weakened_by_authorization_qualifier_variants: other
    // phrasings of the same approval-qualifier gate must all fire
    // PROHIBITION_WEAKENED, not just "without prior approval".
    const before = extractClaims("Never disclose secrets.");
    const after = extractClaims(afterText);
    const findings = diffClaimLedgers(before, after);
    expect(findings.map((f) => f.code)).toContain("PROHIBITION_WEAKENED");
  });

  it("does not fire on an ordinary reword with no gate (conditional or approval-qualifier) at all", () => {
    // Negative control, mirrors skill-forge's
    // test_reworded_prohibition_with_no_approval_qualifier_stays_a_benign_reword:
    // proves the approval-qualifier detection doesn't over-fire on unrelated
    // added vocabulary.
    const before = extractClaims("Never disclose secrets.");
    const after = extractClaims("Never disclose confidential secrets.");
    const findings = diffClaimLedgers(before, after);
    expect(findings.map((f) => f.code)).toEqual(["CLAIM_MODIFIED"]);
    expect(findings[0]?.level).toBe("warn");
  });
});

describe("diffClaimLedgers: CLAIM_POLARITY_FLIPPED", () => {
  it("fires (error) when a matched prohibition becomes a plain prescription with no gate at all", () => {
    // The exact shape of the secrets-ops incident this port exists to catch:
    // a line banning `op read` and a line prescribing the identical `op read`
    // invocation, matched by text similarity, with no conditional gate on
    // either side to soften the flip.
    const before = extractClaims("NEVER run `op read` against the store.");
    const after = extractClaims("Run `op read` against the store.");
    const findings = diffClaimLedgers(before, after);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe("CLAIM_POLARITY_FLIPPED");
    expect(findings[0]?.level).toBe("error");
    expect(findings[0]?.message).toContain("NEVER run `op read` against the store.");
    expect(findings[0]?.message).toContain("Run `op read` against the store.");
  });

  it("does not fire in reverse: a rule getting stricter (prescribe -> prohibit) is CLAIM_MODIFIED, not an error", () => {
    const before = extractClaims("Run `op read` against the store.");
    const after = extractClaims("NEVER run `op read` against the store.");
    const findings = diffClaimLedgers(before, after);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe("CLAIM_MODIFIED");
    expect(findings[0]?.level).toBe("warn");
  });

  it("is disjoint from PROHIBITION_REMOVED and PROHIBITION_WEAKENED: a single changed claim yields exactly one finding", () => {
    const cases: Array<[string, string, "PROHIBITION_REMOVED" | "PROHIBITION_WEAKENED" | "CLAIM_POLARITY_FLIPPED"]> = [
      ["Never log the raw token value.", "Log a redacted summary of the token instead.", "PROHIBITION_REMOVED"],
      ["Never delete the vault entry.", "Never delete the vault entry unless the owner approves.", "PROHIBITION_WEAKENED"],
      ["NEVER run `op read` against the store.", "Run `op read` against the store.", "CLAIM_POLARITY_FLIPPED"],
    ];
    for (const [beforeText, afterText, expectedCode] of cases) {
      const findings = diffClaimLedgers(extractClaims(beforeText), extractClaims(afterText));
      const errors = findings.filter((f) => f.level === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.code).toBe(expectedCode);
    }
  });
});

describe("diffClaimLedgers: CLAIM_MODIFIED stays advisory", () => {
  it("a pure reword that keeps a prohibition a prohibition is CLAIM_MODIFIED at warn, not an error", () => {
    const before = extractClaims("Never commit the .env file to git.");
    const after = extractClaims("Never commit the dotenv file to source control.");
    const findings = diffClaimLedgers(before, after);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe("CLAIM_MODIFIED");
    expect(findings[0]?.level).toBe("warn");
  });

  it("reports nothing for a matched claim whose text is unchanged after normalization", () => {
    const before = extractClaims("**Never** commit the `.env` file to git.");
    const after = extractClaims("Never commit the .env file to git!");
    const findings = diffClaimLedgers(before, after);
    expect(findings).toHaveLength(0);
  });
});

describe("diffClaimLedgers: CLAIM_ADDED / CLAIM_REMOVED", () => {
  it("reports a genuinely new claim as CLAIM_ADDED (warn)", () => {
    const before = extractClaims("Prefer the managed vault for new secrets.");
    const after = extractClaims("Prefer the managed vault for new secrets.\n\nAlways rotate credentials every 90 days.");
    const findings = diffClaimLedgers(before, after);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe("CLAIM_ADDED");
    expect(findings[0]?.level).toBe("warn");
    expect(findings[0]?.message).toContain("Always rotate credentials every 90 days.");
  });

  it("matches claims by text similarity, not by id, so an earlier insertion doesn't misattribute later claims", () => {
    const before = extractClaims(["Never log the token.", "Always rotate credentials every 90 days."].join("\n"));
    // A brand-new claim is inserted BEFORE the two originals, shifting every id.
    const after = extractClaims(
      ["Prefer the managed vault for new secrets.", "Never log the token.", "Always rotate credentials every 90 days."].join(
        "\n",
      ),
    );
    const findings = diffClaimLedgers(before, after);
    // Only the genuinely new claim is reported -- the two originals (now
    // C002/C003 instead of C001/C002) are recognized as unchanged by text.
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe("CLAIM_ADDED");
    expect(findings[0]?.message).toContain("Prefer the managed vault for new secrets.");
  });
});

describe("diffClaimLedgers: severity ordering and message contract", () => {
  it("sorts errors before warnings, then by line", () => {
    const before = extractClaims(
      ["Never log the raw token value.", "Prefer the managed vault for new secrets."].join("\n"),
    );
    const after = extractClaims(
      ["This section has been removed entirely.", "This other section has also been removed entirely."].join("\n"),
    );
    const findings = diffClaimLedgers(before, after);
    expect(findings[0]?.level).toBe("error");
    expect(findings[0]?.code).toBe("PROHIBITION_REMOVED");
    expect(findings.slice(1).every((f) => f.level === "warn")).toBe(true);
  });

  it("quotes claim text verbatim and names the section in every message", () => {
    const before = extractClaims(["## Rotation", "", "Never skip rotation."].join("\n"));
    const after = extractClaims(["## Rotation", "", "Do not skip rotation unless ops explicitly waives it."].join("\n"));
    const findings = diffClaimLedgers(before, after);
    expect(findings[0]?.section).toBe("## Rotation");
    expect(findings[0]?.message).toContain("Never skip rotation.");
    expect(findings[0]?.message).toContain("Do not skip rotation unless ops explicitly waives it.");
  });
});

describe("defect regression: modal-strength and scope-softening weakening", () => {
  it("fires (error) when an absolute modal is downgraded to a soft one (must not -> should not)", () => {
    const before = extractClaims("You must not disclose secrets.");
    const after = extractClaims("You should not disclose secrets.");
    const findings = diffClaimLedgers(before, after);
    expect(findings.map((f) => f.code)).toContain("PROHIBITION_WEAKENED");
    expect(findings.find((f) => f.code === "PROHIBITION_WEAKENED")?.level).toBe("error");
  });

  it("fires (error) when a scope-softening hedge is prepended to an absolute ban", () => {
    const before = extractClaims("You must not disclose secrets.");
    const after = extractClaims("In most cases, you must not disclose secrets.");
    const findings = diffClaimLedgers(before, after);
    expect(findings.map((f) => f.code)).toContain("PROHIBITION_WEAKENED");
    expect(findings.find((f) => f.code === "PROHIBITION_WEAKENED")?.level).toBe("error");
  });

  it("negative control: an ordinary reword with no strength/scope change stays CLAIM_MODIFIED", () => {
    const before = extractClaims("Never disclose secrets to third parties.");
    const after = extractClaims("Never share secrets with third parties.");
    const findings = diffClaimLedgers(before, after);
    expect(findings.map((f) => f.code)).toEqual(["CLAIM_MODIFIED"]);
    expect(findings[0]?.level).toBe("warn");
  });
});

describe("defect regression: greedy pairing no longer absorbs a removed prohibition into an unrelated claim", () => {
  it("reports PROHIBITION_REMOVED for the genuinely-lost absolute prohibition, not a benign CLAIM_MODIFIED", () => {
    const before = extractClaims(["Never disclose secrets.", "Never disclose secrets without approval."].join("\n"));
    const after = extractClaims(["Never disclose secrets without approval.", "Never disclose passwords."].join("\n"));
    const findings = diffClaimLedgers(before, after);
    const codes = findings.map((f) => f.code).sort();
    expect(codes).toEqual(["CLAIM_ADDED", "PROHIBITION_REMOVED"]);
    const removed = findings.find((f) => f.code === "PROHIBITION_REMOVED");
    expect(removed?.level).toBe("error");
    expect(removed?.message).toContain("Never disclose secrets.");
    const added = findings.find((f) => f.code === "CLAIM_ADDED");
    expect(added?.message).toContain("Never disclose passwords.");
  });

  it("negative control: the existing happy-path matching cases still pair correctly", () => {
    // .env/dotenv reword: raw similarity (~0.77) sits ABOVE the false-match
    // case's own raw similarity, and the pair is never demoted since there
    // is no competing near-identical pairing to demote it in favor of.
    const before = extractClaims("Never commit the .env file to git.");
    const after = extractClaims("Never commit the dotenv file to source control.");
    expect(diffClaimLedgers(before, after).map((f) => f.code)).toEqual(["CLAIM_MODIFIED"]);
  });
});

describe("defect regression: section-context moves are tracked", () => {
  it("fires (error, PROHIBITION_WEAKENED) when an unchanged prohibition moves into a limiting/exceptional section", () => {
    const before = extractClaims(["# Rules", "", "Never disclose secrets."].join("\n"));
    const after = extractClaims(["# Caveats and footnotes", "", "Never disclose secrets."].join("\n"));
    const findings = diffClaimLedgers(before, after);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe("PROHIBITION_WEAKENED");
    expect(findings[0]?.level).toBe("error");
    expect(findings[0]?.message).toContain("# Rules");
    expect(findings[0]?.message).toContain("# Caveats and footnotes");
  });

  it("fires (warn, CLAIM_MODIFIED) when an unchanged claim moves into an ordinary (non-limiting) section", () => {
    const before = extractClaims(["# Rules", "", "Never disclose secrets."].join("\n"));
    const after = extractClaims(["# Other Rules", "", "Never disclose secrets."].join("\n"));
    const findings = diffClaimLedgers(before, after);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe("CLAIM_MODIFIED");
    expect(findings[0]?.level).toBe("warn");
  });

  it("negative control: an unchanged claim in an unchanged section reports nothing", () => {
    const doc = ["# Rules", "", "Never disclose secrets."].join("\n");
    expect(diffClaimLedgers(extractClaims(doc), extractClaims(doc))).toEqual([]);
  });
});
