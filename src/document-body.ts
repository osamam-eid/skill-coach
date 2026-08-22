/**
 * Splits only a valid YAML frontmatter block at the very start of a
 * Markdown document. The body is returned without metadata and retains its
 * source offset so callers can report original file line numbers.
 *
 * A block is only stripped when it is actually YAML-shaped: the region
 * between the opening and closing delimiters must contain at least one
 * unindented `key: value` / `key:` line (conservative YAML key syntax).
 * Content inside a block scalar (`key: |` / `key: >`) is never mistaken
 * for a top-level key, no matter what it contains. A `---`/`---`-delimited
 * region that never resolves to a real key — including deliberately
 * confusing prose like `Never run op read.` — is left untouched as body
 * text, so it still reaches downstream body scanners (claim ledger,
 * secret scan, portability lint, size/directive/accretion checks).
 */
export interface DocumentBody {
  bodyText: string;
  /** Original one-based line number of the first line in `bodyText`. */
  bodyFirstLineNo: number;
}

// Delimiters tolerate trailing horizontal whitespace and a CR (CRLF
// source files) but must otherwise be exactly `---` (open) or `---`/`...`
// (close) at column 0 — no leading indentation, no trailing content.
const OPENING_DELIMITER_RE = /^---[ \t]*\r?$/;
const CLOSING_DELIMITER_RE = /^(?:---|\.\.\.)[ \t]*\r?$/;

// Conservative, unquoted YAML top-level key: starts at column 0 (no
// indentation — indented lines are nested or block-scalar content, never
// a top-level key), a bare identifier of letters/digits/`_`/`-`/`.`, then
// `:` followed by whitespace or end of line. Intentionally narrower than
// real YAML (no quoted/flow keys) — this only ever needs to recognize
// genuine skill frontmatter (`name:`, `description:`, …), never to be a
// full parser.
const YAML_KEY_RE = /^[A-Za-z0-9_.-]+:(?:[ \t]|\r?$)/;

// A block-scalar header (`key: |` / `key: >`, optional chomping
// indicator/comment) is itself a valid top-level key line — but it also
// opens a scalar whose indented content must never be scanned for keys:
// colon-shaped text inside a `description: |` block (e.g. embedded prose
// containing "Note:") is scalar content, not another top-level key.
const BLOCK_SCALAR_HEADER_RE = /^[A-Za-z0-9_.-]+:[ \t]*[|>][+-]?\d*[ \t]*(?:#.*)?\r?$/;

/** True when `lines` (the region strictly between the delimiters) contains at least one real, unindented YAML key — the gate that decides whether a `---`/`---` block is genuine frontmatter or just delimited prose. */
function hasParseableFrontmatterKey(lines: string[]): boolean {
  let inBlockScalar = false;
  for (const line of lines) {
    if (inBlockScalar) {
      // Block-scalar content stays indented (or blank); only a dedent
      // back to column 0 ends it — and that dedented line is then
      // re-checked below as ordinary frontmatter content.
      if (line.length === 0 || /^[ \t]/.test(line)) continue;
      inBlockScalar = false;
    }
    if (BLOCK_SCALAR_HEADER_RE.test(line)) return true;
    if (YAML_KEY_RE.test(line)) return true;
  }
  return false;
}

export function splitLeadingFrontmatter(documentText: string): DocumentBody {
  const lines = documentText.split("\n");
  if (!OPENING_DELIMITER_RE.test(lines[0] ?? "")) {
    return { bodyText: documentText, bodyFirstLineNo: 1 };
  }

  for (let i = 1; i < lines.length; i++) {
    if (!CLOSING_DELIMITER_RE.test(lines[i] as string)) continue;
    if (!hasParseableFrontmatterKey(lines.slice(1, i))) break;
    return {
      bodyText: lines.slice(i + 1).join("\n"),
      bodyFirstLineNo: i + 2,
    };
  }

  return { bodyText: documentText, bodyFirstLineNo: 1 };
}
