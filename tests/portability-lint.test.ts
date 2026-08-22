import { describe, expect, it } from "bun:test";
import { scanPortability } from "../src/portability-lint.ts";

/** Real (non-structural) portability findings for a scanned value, discarding structural scan errors. */
function findings(value: unknown) {
  return scanPortability(value).findings;
}

/** Builds a right-branching chain `depth` levels deep, used to exercise the max-depth bound. */
function buildChain(depth: number): unknown {
  if (depth === 0) return "leaf";
  return { next: buildChain(depth - 1) };
}

/** Builds a `branchFactor`-ary tree `depth` levels deep, used to exercise the total-node budget. */
function buildWideTree(branchFactor: number, depth: number): unknown {
  if (depth === 0) return "leaf";
  const node: Record<string, unknown> = {};
  for (let i = 0; i < branchFactor; i++) node[`c${i}`] = buildWideTree(branchFactor, depth - 1);
  return node;
}

describe("absolute home path detection", () => {
  it("flags macOS and Linux absolute home paths", () => {
    expect(findings({ note: "config lives at /Users/jdoe/.config/app.yml" })).toEqual([
      { rule: "absolute-home-path", path: "$.note" },
    ]);
    expect(findings({ note: "logs under /home/deploy/app/logs" })).toEqual([
      { rule: "absolute-home-path", path: "$.note" },
    ]);
  });

  it("allows tilde-expansion and templated placeholders (near miss)", () => {
    expect(findings({ note: "config lives at ~/.config/app.yml" })).toEqual([]);
    expect(findings({ note: "config lives at /Users/<username>/.config/app.yml" })).toEqual([]);
  });
});

describe("email address detection", () => {
  it("flags obvious email addresses", () => {
    expect(findings({ contact: "reach the team at engineering@example.com" })).toEqual([
      { rule: "email-address", path: "$.contact" },
    ]);
  });

  it("allows prose mentioning email without an address (near miss)", () => {
    expect(findings({ contact: "no email is on file for this account" })).toEqual([]);
    expect(findings({ contact: "ping user@localhost during the demo" })).toEqual([]);
  });
});

describe("internal/private DNS name detection", () => {
  it("flags hostnames carrying an internal-network label", () => {
    expect(findings({ endpoint: "svc.internal.example.test" })).toEqual([
      { rule: "internal-dns-name", path: "$.endpoint" },
    ]);
    expect(findings({ endpoint: "printer.local" })).toEqual([
      { rule: "internal-dns-name", path: "$.endpoint" },
    ]);
  });

  it("allows ordinary public domains (near miss)", () => {
    expect(findings({ endpoint: "docs.example.com" })).toEqual([]);
    expect(findings({ endpoint: "status page: api.example.org" })).toEqual([]);
  });
});

describe("tenant/account/channel/user identifier detection", () => {
  it("flags UUID and opaque-token values assigned to identifier keys", () => {
    expect(findings({ tenantId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" })).toEqual([
      { rule: "tenant-like-id", path: "$.tenantId" },
    ]);
    expect(findings({ channel_id: "C0a1b2c3d4e" })).toEqual([
      { rule: "tenant-like-id", path: "$.channel_id" },
    ]);
    expect(findings({ accountId: "acct8x7y6z" })).toEqual([
      { rule: "tenant-like-id", path: "$.accountId" },
    ]);
  });

  it("allows human-readable identifier values and non-identifier keys (near miss)", () => {
    expect(findings({ userId: "alice" })).toEqual([]);
    expect(findings({ tenantName: "acct8x7y6z" })).toEqual([]);
  });
});

describe("hardcoded provider/model selection detection", () => {
  it("flags known provider names and model-family identifiers in config-shaped keys", () => {
    expect(findings({ provider: "anthropic" })).toEqual([
      { rule: "hardcoded-provider-model", path: "$.provider" },
    ]);
    expect(findings({ modelId: "gpt-4o-mini" })).toEqual([
      { rule: "hardcoded-provider-model", path: "$.modelId" },
    ]);
    expect(findings({ aiProvider: "openai" })).toEqual([
      { rule: "hardcoded-provider-model", path: "$.aiProvider" },
    ]);
  });

  it("allows generic prose values and unrelated keys (near miss)", () => {
    expect(findings({ provider: "the currently configured session default" })).toEqual([]);
    expect(findings({ modelYear: "gpt-4o-mini" })).toEqual([]);
  });
});

describe("Unicode format-control character fragmentation resistance", () => {
  it("still flags a home path, email, and internal hostname fragmented with U+200B ZERO WIDTH SPACE between every character — a contiguous-character-class regex would otherwise stop matching the instant a character interrupts the run", () => {
    const fragment = (s: string) => s.split("").join("\u200B");

    expect(findings({ note: fragment("/home/deploy/app/logs") })).toEqual([
      { rule: "absolute-home-path", path: "$.note" },
    ]);
    expect(findings({ contact: fragment("engineering@example.com") })).toEqual([
      { rule: "email-address", path: "$.contact" },
    ]);
    expect(findings({ endpoint: fragment("svc.internal.example.test") })).toEqual([
      { rule: "internal-dns-name", path: "$.endpoint" },
    ]);
  });

  it("still flags a fragmented tenant-like identifier assigned to an identifier key", () => {
    const fragmented = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee".split("").join("\u200B");
    expect(findings({ tenantId: fragmented })).toEqual([{ rule: "tenant-like-id", path: "$.tenantId" }]);
  });

  it("still flags fragmentation using other Cf-category separators (ZWNJ, ZWJ, word joiner), not just U+200B specifically", () => {
    for (const separator of ["\u200C", "\u200D", "\u2060"]) {
      const fragmented = "/home/deploy/app/logs".split("").join(separator);
      expect(findings({ note: fragmented })).toEqual([{ rule: "absolute-home-path", path: "$.note" }]);
    }
  });

  it("still flags a non-Cf invisible separator (U+034F COMBINING GRAPHEME JOINER, General Category Mn) fragmenting a home path — the original \\p{Cf}-only strip left CGJ as a working separator", () => {
    const fragmented = "/home/reviewer/private".split("").join("\u034F");
    expect(findings({ note: fragmented })).toEqual([{ rule: "absolute-home-path", path: "$.note" }]);
  });

  it("still flags a home path typed in NFKC-equivalent fullwidth Unicode forms — visually distinct code points that normalize to the identical ASCII path", () => {
    const original = "/home/reviewer/private";
    const fullwidth = original.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x21 + 0xff01));
    expect(fullwidth.normalize("NFKC")).toBe(original);
    expect(fullwidth).not.toBe(original);
    expect(findings({ note: fullwidth })).toEqual([{ rule: "absolute-home-path", path: "$.note" }]);
  });

  it("still flags a tenant/provider key name fragmented with invisible characters, while reporting back the ORIGINAL (fragmented) key in the diagnostic path", () => {
    const fragmentedTenantKey = "tenantId".split("").join("\u200B");
    const tenantFindings = findings({ [fragmentedTenantKey]: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" });
    expect(tenantFindings).toEqual([{ rule: "tenant-like-id", path: `$.${fragmentedTenantKey}` }]);

    const fragmentedProviderKey = "provider".split("").join("\u200B");
    const providerFindings = findings({ [fragmentedProviderKey]: "anthropic" });
    expect(providerFindings).toEqual([{ rule: "hardcoded-provider-model", path: `$.${fragmentedProviderKey}` }]);
  });

  it("normalizes the COMPLETE raw string before chunking a long value, so an invisible-character run longer than the chunk overlap no longer splits a real finding across chunks and hides it (the exact reported bypass: a 4119-char string with 700 zero-width characters splitting a home path)", () => {
    const prefix = "x".repeat(1700);
    const zeroWidthRun = "\u200B".repeat(700);
    const fragmentedPath = "/home/reviewer" + zeroWidthRun + "/private";
    const suffix = "y".repeat(1700);
    const value = `${prefix} ${fragmentedPath} ${suffix}`;
    expect(value.length).toBeGreaterThan(4000);
    expect(findings({ blob: value })).toEqual([{ rule: "absolute-home-path", path: "$.blob" }]);
  });
});

describe("target-location field exclusion", () => {
  it("never scans or descends into path, file, or targetPaths fields", () => {
    const result = scanPortability({
      path: "/Users/jdoe/project/notes.md",
      file: { home: "/Users/jdoe/other", contact: "person@example.com" },
      targetPaths: ["/Users/jdoe/skills/sample/SKILL.md"],
      note: "ordinary portable prose describing the change",
    });
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([]);
  });
});

describe("portable prose and placeholders", () => {
  it("returns no findings for ordinary configuration-shaped content", () => {
    const result = scanPortability({
      subject: "verified parsing procedure",
      impact: "medium",
      provider: "whichever the session currently selects",
      owner: "the assigned reviewer",
      tags: ["portability", "cleanup"],
    });
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([]);
  });
});

describe("no matched text in output", () => {
  it("reports only rule and path, never the offending value", () => {
    const marker = "SYNTHETIC_MARKER_person@example.com_/Users/jdoe/secretproject";
    const result = scanPortability({ note: marker });
    expect(result.findings.length).toBeGreaterThan(0);
    expect(JSON.stringify(result.findings)).not.toContain(marker);
    expect(JSON.stringify(result.findings)).not.toContain("jdoe");
  });
});

describe("bounded, fail-closed scanning", () => {
  it("fails closed on excessive depth", () => {
    const result = scanPortability(buildChain(40));
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([{ kind: "max-depth-exceeded", path: expect.any(String) }]);
  });

  it("fails closed on an object with too many keys", () => {
    const wide: Record<string, string> = {};
    for (let i = 0; i < 501; i++) wide[`key${i}`] = "value";
    const result = scanPortability(wide);
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([{ kind: "max-items-exceeded", path: "$" }]);
  });

  it("fails closed on an array with too many items", () => {
    const result = scanPortability(new Array(501).fill("value"));
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([{ kind: "max-items-exceeded", path: "$" }]);
  });

  it("fails closed on circular references without throwing", () => {
    const inner: Record<string, unknown> = {};
    inner.self = inner;
    const result = scanPortability({ outer: inner });
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([{ kind: "circular-reference", path: "$.outer.self" }]);
  });

  it("fails closed on unsupported value shapes (functions)", () => {
    const result = scanPortability({ handler: () => {} });
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([{ kind: "unsupported-value", path: "$.handler" }]);
  });

  it("fails closed on unsupported containers (Map/Set)", () => {
    expect(scanPortability({ m: new Map([["a", 1]]) }).errors).toEqual([
      { kind: "unsupported-container", path: "$.m" },
    ]);
    expect(scanPortability({ s: new Set([1, 2]) }).errors).toEqual([
      { kind: "unsupported-container", path: "$.s" },
    ]);
  });

  it("scans long strings in chunks instead of rejecting them: clean long content passes", () => {
    const result = scanPortability({ blob: "x".repeat(5000) });
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it("detects machine-specific content anywhere in a long string", () => {
    const head = "/Users/someone/secret " + "x".repeat(6000);
    expect(findings({ blob: head })).toEqual([{ rule: "absolute-home-path", path: "$.blob" }]);
    const tail = "x".repeat(6000) + " person@example.com";
    expect(findings({ blob: tail })).toEqual([{ rule: "email-address", path: "$.blob" }]);
  });

  it("detects a pattern straddling a chunk boundary via the overlap", () => {
    // Place the match so it crosses the 4000-char chunk edge.
    const straddle = "x".repeat(3990) + " /Users/boundary-user/file " + "y".repeat(4000);
    expect(findings({ blob: straddle })).toEqual([{ rule: "absolute-home-path", path: "$.blob" }]);
  });

  it("deduplicates repeated findings across chunks to one per rule", () => {
    const repeated = ("/Users/a/b " + "x".repeat(2000) + " ").repeat(6);
    expect(findings({ blob: repeated })).toEqual([{ rule: "absolute-home-path", path: "$.blob" }]);
  });

  it("still fails closed on pathologically long strings (over the scan ceiling)", () => {
    const result = scanPortability({ blob: "x".repeat(1_000_001) });
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([{ kind: "string-too-long", path: "$.blob" }]);
  });

  it("fails closed when the total node budget is exceeded by a wide tree", () => {
    const result = scanPortability(buildWideTree(6, 6));
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([{ kind: "internal", path: "$" }]);
  });

  it("never throws regardless of input shape", () => {
    expect(() => scanPortability(undefined)).not.toThrow();
    expect(() => scanPortability(null)).not.toThrow();
    expect(() => scanPortability(42)).not.toThrow();
    expect(() => scanPortability(Symbol("x"))).not.toThrow();
    expect(scanPortability(undefined)).toEqual({ findings: [], errors: [] });
    expect(scanPortability(null)).toEqual({ findings: [], errors: [] });
    expect(scanPortability(42)).toEqual({ findings: [], errors: [] });
  });
});
