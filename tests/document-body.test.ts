import { describe, expect, test } from "bun:test";
import { splitLeadingFrontmatter } from "../src/document-body";

describe("splitLeadingFrontmatter — baseline", () => {
  test("a document with no leading '---' is returned whole as body, at line 1", () => {
    const documentText = "Just an ordinary Markdown document.\nSecond line.";
    const result = splitLeadingFrontmatter(documentText);
    expect(result.bodyText).toBe(documentText);
    expect(result.bodyFirstLineNo).toBe(1);
  });

  test("a well-formed frontmatter block is stripped and the body offset points past the closer", () => {
    const content = ["---", 'name: "demo-skill"', 'description: "Use when doing demo work."', "---", "Body starts here."].join("\n");
    const result = splitLeadingFrontmatter(content);
    expect(result.bodyText).toBe("Body starts here.");
    expect(result.bodyFirstLineNo).toBe(5);
  });
});

describe("splitLeadingFrontmatter — delimiter whitespace and CR tolerance", () => {
  test("delimiters with trailing horizontal whitespace are still recognized", () => {
    const content = ["---   ", 'description: "Use when doing demo work."', "---\t", "Body starts here."].join("\n");
    const result = splitLeadingFrontmatter(content);
    expect(result.bodyText).toBe("Body starts here.");
    expect(result.bodyFirstLineNo).toBe(4);
  });

  test("CRLF line endings are handled: delimiters and the key line all carry a trailing CR", () => {
    const content = ["---\r", 'description: "Use when doing demo work."\r', "---\r", "Body starts here.\r", "Second body line.\r"].join("\n");
    const result = splitLeadingFrontmatter(content);
    expect(result.bodyText).toBe("Body starts here.\r\nSecond body line.\r");
    expect(result.bodyFirstLineNo).toBe(4);
  });
});

describe("splitLeadingFrontmatter — CRLF key-only lines (split(\"\\n\") leaves a trailing CR on the key)", () => {
  test("exact repro: a key-only `description:` line ending in CR is recognized as real frontmatter and stripped, body starts at the correct original line", () => {
    const documentText = "---\r\ndescription:\r\n  NEVER run op read.\r\n---\r\nBody unchanged.\r\n";
    const result = splitLeadingFrontmatter(documentText);
    expect(result.bodyText).toBe("Body unchanged.\r\n");
    expect(result.bodyFirstLineNo).toBe(5);
  });

  test("a bare CRLF key with no trailing space or value is still recognized (no CR present is unaffected)", () => {
    const withCr = ["---\r", "description:\r", "---\r", "Body starts here.\r"].join("\n");
    const withoutCr = ["---", "description:", "---", "Body starts here."].join("\n");
    const crResult = splitLeadingFrontmatter(withCr);
    const noCrResult = splitLeadingFrontmatter(withoutCr);
    expect(crResult.bodyText).toBe("Body starts here.\r");
    expect(crResult.bodyFirstLineNo).toBe(4);
    expect(noCrResult.bodyText).toBe("Body starts here.");
    expect(noCrResult.bodyFirstLineNo).toBe(4);
  });

  test("malformed CRLF prose with no colon at all is still never mistaken for a key — the whole document remains body", () => {
    const documentText = "---\r\nNever run op read.\r\n---\r\n";
    const result = splitLeadingFrontmatter(documentText);
    expect(result.bodyText).toBe(documentText);
    expect(result.bodyFirstLineNo).toBe(1);
  });
});

describe("splitLeadingFrontmatter — a block is only stripped when it is actually YAML-shaped", () => {
  test("malformed delimited prose (no colon at all) is never stripped — the whole document, dashes included, remains body", () => {
    const documentText = "---\nNever run op read.\n---";
    const result = splitLeadingFrontmatter(documentText);
    expect(result.bodyText).toBe(documentText);
    expect(result.bodyFirstLineNo).toBe(1);
  });

  test("an indented pseudo-key never counts as a top-level key — the block is left as body", () => {
    const documentText = ["---", "  fake: not a top-level key", "---", "Body would have followed a real frontmatter block."].join("\n");
    const result = splitLeadingFrontmatter(documentText);
    expect(result.bodyText).toBe(documentText);
    expect(result.bodyFirstLineNo).toBe(1);
  });

  test("no closing delimiter at all leaves the whole document as body", () => {
    const documentText = ["---", 'description: "Use when doing demo work."', "", "Never actually closed."].join("\n");
    const result = splitLeadingFrontmatter(documentText);
    expect(result.bodyText).toBe(documentText);
    expect(result.bodyFirstLineNo).toBe(1);
  });
});

describe("splitLeadingFrontmatter — block scalars", () => {
  test("a valid multi-line block scalar (`description: |`) is stripped, and colons inside it are never mistaken for extra keys", () => {
    const content = [
      "---",
      "description: |",
      "  Step one: inspect the target.",
      "  Note: this line has a colon too, but it is scalar content.",
      "---",
      "Body starts here.",
    ].join("\n");
    const result = splitLeadingFrontmatter(content);
    expect(result.bodyText).toBe("Body starts here.");
    expect(result.bodyFirstLineNo).toBe(6);
  });

  test("a folded block scalar (`>`) with a chomping indicator and trailing comment still counts as a valid key", () => {
    const content = ["---", "description: >-  # folded", "  Use when doing demo work.", "---", "Body starts here."].join("\n");
    const result = splitLeadingFrontmatter(content);
    expect(result.bodyText).toBe("Body starts here.");
    expect(result.bodyFirstLineNo).toBe(5);
  });
});

describe("splitLeadingFrontmatter — body is unchanged by unrelated metadata edits", () => {
  test("changing only the frontmatter wording leaves bodyText and bodyFirstLineNo identical", () => {
    const body = "Body starts here.\nSecond body line.";
    const before = ["---", 'description: "Use when doing demo work."', "---", body].join("\n");
    const after = ["---", 'description: "Use when auditing a skill, with completely different wording."', "---", body].join("\n");
    const beforeResult = splitLeadingFrontmatter(before);
    const afterResult = splitLeadingFrontmatter(after);
    expect(beforeResult.bodyText).toBe(body);
    expect(afterResult.bodyText).toBe(body);
    expect(beforeResult.bodyFirstLineNo).toBe(afterResult.bodyFirstLineNo);
  });
});

describe("splitLeadingFrontmatter — line offsets", () => {
  test("bodyFirstLineNo tracks the closer's position across frontmatter blocks of different lengths", () => {
    const short = ["---", "name: a", "---", "Body."].join("\n");
    const long = ["---", "name: a", "description: b", "license: c", "allowed-tools: d", "---", "Body."].join("\n");
    expect(splitLeadingFrontmatter(short).bodyFirstLineNo).toBe(4);
    expect(splitLeadingFrontmatter(long).bodyFirstLineNo).toBe(7);
  });

  test("a `...` closer is honored with the same offset rule as `---`", () => {
    const content = ["---", 'description: "Use when auditing a skill."', "...", "", "## Session log"].join("\n");
    const result = splitLeadingFrontmatter(content);
    expect(result.bodyText).toBe("\n## Session log");
    expect(result.bodyFirstLineNo).toBe(4);
  });
});
