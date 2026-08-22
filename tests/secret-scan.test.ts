import { describe, expect, it } from "bun:test";
import { isPlaceholderValue, scanSecrets } from "../src/secret-scan.ts";
import type { Severity } from "../src/types.ts";

describe("scanSecrets: high-confidence rules are always CRITICAL", () => {
  const cases: Array<{ rule: string; value: string }> = [
    { rule: "aws-access-key-id", value: "AKIAABCDEFGHIJKLMNOP" },
    { rule: "aws-secret-access-key", value: `aws_secret_access_key: "${"a".repeat(40)}"` },
    { rule: "github-token", value: `ghp_${"A".repeat(36)}` },
    { rule: "slack-token", value: "xoxb-1234567890-abcdefg" },
    { rule: "private-key-block", value: "-----BEGIN RSA PRIVATE KEY-----" },
    { rule: "google-api-key", value: `AIza${"A".repeat(35)}` },
  ];

  for (const { rule, value } of cases) {
    it(`${rule} => CRITICAL`, () => {
      const result = scanSecrets(value);
      expect(result.status).toBe("findings");
      const matches = result.findings.filter((f) => f.rule === rule);
      expect(matches.length).toBeGreaterThan(0);
      expect(matches.every((f) => f.severity === "CRITICAL")).toBe(true);
    });

    it(`${rule} stays CRITICAL even when the matched value also happens to look placeholder-ish`, () => {
      // High-confidence rules never downgrade, regardless of placeholder shape
      // anywhere near the match — only heuristic rules are eligible for
      // REVIEW -> INFO downgrade.
      const result = scanSecrets(`${value} // TODO placeholder`);
      const matches = result.findings.filter((f) => f.rule === rule);
      expect(matches.length).toBeGreaterThan(0);
      expect(matches.every((f) => f.severity === "CRITICAL")).toBe(true);
    });
  }
});

describe("scanSecrets: heuristic rules default to REVIEW", () => {
  const cases: Array<{ rule: string; value: unknown }> = [
    { rule: "generic-api-key-assignment", value: "apiKey=abcdefghij1234567890" },
    { rule: "bearer-token", value: "Authorization: Bearer abcdefghij1234567890" },
    {
      rule: "jwt",
      value: "token is eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    },
    { rule: "basic-auth-url", value: "https://user:hunter2password@example.com/path" },
    { rule: "sk-style-secret", value: "sk-abcdefghij1234567890ABCDEFG" },
    { rule: "high-entropy-string", value: "aB3xZ9mK7pQdR2wY8tL1vN4cF6hJ0sU5" },
    { rule: "sensitive-key-name", value: { password: "hunter2CorrectHorseBattery" } },
  ];

  for (const { rule, value } of cases) {
    it(`${rule} => REVIEW`, () => {
      const result = scanSecrets(value);
      expect(result.status).toBe("findings");
      const matches = result.findings.filter((f) => f.rule === rule);
      expect(matches.length).toBeGreaterThan(0);
      expect(matches.every((f) => f.severity === "REVIEW")).toBe(true);
    });
  }
});

describe("scanSecrets: heuristic rules downgrade to INFO for placeholder-shaped values", () => {
  const cases: Array<{ rule: string; value: unknown }> = [
    { rule: "generic-api-key-assignment", value: "apiKey: <API_KEY>" },
    { rule: "generic-api-key-assignment", value: "apiKey=YOUR_API_KEY" },
    { rule: "bearer-token", value: "Authorization: Bearer <TOKEN>" },
    { rule: "basic-auth-url", value: "https://user:<PASSWORD>@example.com/path" },
    { rule: "sk-style-secret", value: "sk-<PLACEHOLDER>" },
    { rule: "sensitive-key-name", value: { apiKey: "<API_KEY>" } },
    { rule: "sensitive-key-name", value: { token: "CHANGEME" } },
    { rule: "sensitive-key-name", value: { secret: "xxxxxxxxxx" } },
  ];

  for (const { rule, value } of cases) {
    it(`${rule} + placeholder value (${JSON.stringify(value)}) => INFO, never blocks`, () => {
      const result = scanSecrets(value);
      const matches = result.findings.filter((f) => f.rule === rule);
      expect(matches.length).toBeGreaterThan(0);
      expect(matches.every((f) => f.severity === "INFO")).toBe(true);
      // An INFO-only result is not itself a "findings that must block" signal
      // for the CRITICAL gate — no CRITICAL finding is present.
      expect(result.findings.some((f) => f.severity === "CRITICAL")).toBe(false);
    });
  }
});

describe("scanSecrets: near-miss placeholders stay REVIEW, never downgraded", () => {
  it("a placeholder token embedded inside a larger real-looking value is NOT treated as a placeholder", () => {
    const result = scanSecrets("apiKey=my-YOUR_API_KEY-abc123");
    const matches = result.findings.filter((f) => f.rule === "generic-api-key-assignment");
    expect(matches.length).toBeGreaterThan(0);
    expect(matches.every((f) => f.severity === "REVIEW")).toBe(true);
  });

  it("sensitive-key-name value containing a placeholder marker as a substring, not the whole value, stays REVIEW", () => {
    const result = scanSecrets({ password: "prefix-CHANGEME-suffix" });
    const matches = result.findings.filter((f) => f.rule === "sensitive-key-name");
    expect(matches.length).toBeGreaterThan(0);
    expect(matches.every((f) => f.severity === "REVIEW")).toBe(true);
  });
});

describe("isPlaceholderValue: grammar table", () => {
  const placeholders = [
    "<API_KEY>",
    "<REDACTED>",
    "<YOUR_TOKEN>",
    "[API_KEY]",
    "[REDACTED]",
    "YOUR_API_KEY",
    "YOUR-TOKEN",
    "INSERT_KEY_HERE",
    "API_KEY_HERE",
    "CHANGEME",
    "CHANGE_ME",
    "CHANGE-ME",
    "xxx",
    "XXXXXXXX",
    "example",
    "dummy",
    "test-token",
    "example_key",
    "$API_KEY",
    "${API_KEY}",
    "{{ api_key }}",
    "'<API_KEY>'",
    '"<API_KEY>"',
  ];
  for (const value of placeholders) {
    it(`"${value}" is a placeholder`, () => {
      expect(isPlaceholderValue(value)).toBe(true);
    });
  }

  const nonPlaceholders = [
    "my-YOUR_API_KEY",
    "sk-livetest-abcdefghijklmnop",
    "AKIAABCDEFGHIJKLMNOP",
    "prefix-CHANGEME-suffix",
    "hunter2CorrectHorseBattery",
    "",
    "exampleValueThatIsActuallyReal12345",
  ];
  for (const value of nonPlaceholders) {
    it(`"${value}" is NOT a placeholder`, () => {
      expect(isPlaceholderValue(value)).toBe(false);
    });
  }
});

describe("scanSecrets: degraded scans still find CRITICAL secrets in scannable siblings", () => {
  it("max-depth-exceeded: a too-deep sibling degrades the scan, but a shallow ghp_ token is still found", () => {
    let deep: unknown = "bottom";
    for (let i = 0; i < 40; i++) deep = { deep };
    const payload = { chain: deep, ghpToken: `ghp_${"A".repeat(36)}` };

    const result = scanSecrets(payload);

    expect(result.status).toBe("degraded");
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.every((e) => e.kind === "max-depth-exceeded")).toBe(true);
    const ghToken = result.findings.filter((f) => f.rule === "github-token");
    expect(ghToken.length).toBeGreaterThan(0);
    expect(ghToken.every((f) => f.severity === "CRITICAL")).toBe(true);
  });

  it("circular-reference: a self-referencing sibling degrades the scan, but a shallow ghp_ token is still found", () => {
    const circular: Record<string, unknown> = { name: "loop" };
    circular.self = circular;
    circular.ghpToken = `ghp_${"B".repeat(36)}`;

    const result = scanSecrets(circular);

    expect(result.status).toBe("degraded");
    expect(result.errors.some((e) => e.kind === "circular-reference")).toBe(true);
    const ghToken = result.findings.filter((f) => f.rule === "github-token");
    expect(ghToken.length).toBeGreaterThan(0);
    expect(ghToken.every((f) => f.severity === "CRITICAL")).toBe(true);
  });

  it("unsupported-container (Map/Set): an unwalkable sibling degrades the scan, but a shallow ghp_ token is still found", () => {
    const payload = {
      mapField: new Map([["a", "1"]]),
      setField: new Set(["b"]),
      ghpToken: `ghp_${"C".repeat(36)}`,
    };

    const result = scanSecrets(payload);

    expect(result.status).toBe("degraded");
    expect(result.errors.filter((e) => e.kind === "unsupported-container").length).toBe(2);
    const ghToken = result.findings.filter((f) => f.rule === "github-token");
    expect(ghToken.length).toBeGreaterThan(0);
    expect(ghToken.every((f) => f.severity === "CRITICAL")).toBe(true);
  });

  it("unsupported-value (function): an unrepresentable sibling degrades the scan, but a shallow ghp_ token is still found", () => {
    const payload = { fn: () => "noop", ghpToken: `ghp_${"D".repeat(36)}` };

    const result = scanSecrets(payload);

    expect(result.status).toBe("degraded");
    expect(result.errors.some((e) => e.kind === "unsupported-value")).toBe(true);
    const ghToken = result.findings.filter((f) => f.rule === "github-token");
    expect(ghToken.length).toBeGreaterThan(0);
    expect(ghToken.every((f) => f.severity === "CRITICAL")).toBe(true);
  });

  it("degraded status holds even when no findings are present at all (errors alone are enough)", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const result = scanSecrets(circular);
    expect(result.status).toBe("degraded");
    expect(result.findings).toEqual([]);
    expect(result.errors.length).toBeGreaterThan(0);
  });
});

describe("scanSecrets: clean input", () => {
  it("ordinary procedural content scans clean with no findings and no errors", () => {
    const result = scanSecrets({ subject: "verified parsing procedure", impact: "medium" });
    expect(result.status).toBe("clean");
    expect(result.findings).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it("never includes the matched value itself in the output", () => {
    const marker = "SYNTHETIC_VALUE_FOR_SCANNER_TEST";
    const result = scanSecrets({ password: marker });
    expect(JSON.stringify(result)).not.toContain(marker);
  });
});

describe("Severity type sanity", () => {
  it("every finding severity is one of the three declared tiers", () => {
    const tiers: Severity[] = ["CRITICAL", "REVIEW", "INFO"];
    const result = scanSecrets({
      aws: "AKIAABCDEFGHIJKLMNOP",
      review: "apiKey=abcdefghij1234567890",
      info: "apiKey: <API_KEY>",
    });
    for (const finding of result.findings) {
      expect(tiers).toContain(finding.severity);
    }
  });
});
