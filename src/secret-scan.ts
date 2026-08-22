/**
 * Deterministic, dependency-free secret scanner.
 *
 * `scanSecrets` never throws and never includes matched text in its output —
 * only a rule id, a diagnostic property path, and a severity. Any internal
 * failure (a circular structure, excessive nesting, or an unexpected value
 * shape) is reported as a `ScanError` in the result's `errors` array rather
 * than as an exception or a fake finding — callers treat `status ===
 * "degraded"` as "some part of this payload was not fully inspected", never
 * as "no secrets found".
 */

import type { ScanError, SecretFinding, SecretScanResult, Severity } from "./types.ts";

export type { ScanError, SecretFinding, SecretScanResult, Severity } from "./types.ts";

const MAX_DEPTH = 32;

interface StringRule {
  rule: string;
  pattern: RegExp;
  /** Base severity. `CRITICAL` is never downgraded; `REVIEW` may downgrade to `INFO` via `valueGroup`. */
  severity: Severity;
  /**
   * 1-based capture group index holding the candidate secret value tested
   * against {@link isPlaceholderValue} for the REVIEW -> INFO downgrade.
   * Only meaningful when `severity === "REVIEW"`; absent means the rule has
   * no isolable value (the whole match is the "value") and never downgrades.
   */
  valueGroup?: number;
}

// Regexes are intentionally anchored loosely (word boundaries, not full-string
// anchors) since secrets are commonly embedded inside larger strings (log
// lines, URLs, shell snippets, etc.). REVIEW-tier rules additionally isolate
// a capture group for the candidate secret value itself (as opposed to the
// surrounding "apiKey =" / "Bearer " / etc. decoration) so a placeholder like
// `<API_KEY>` in that exact position can be told apart from a real secret —
// see `isPlaceholderValue`.
const STRING_RULES: StringRule[] = [
  { rule: "aws-access-key-id", pattern: /\bAKIA[0-9A-Z]{16}\b/, severity: "CRITICAL" },
  {
    rule: "aws-secret-access-key",
    pattern: /\baws(?:_|-)?secret(?:_|-)?access(?:_|-)?key\b\s*[:=]\s*['"]?[A-Za-z0-9/+=]{40}['"]?/i,
    severity: "CRITICAL",
  },
  { rule: "github-token", pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/, severity: "CRITICAL" },
  { rule: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, severity: "CRITICAL" },
  { rule: "private-key-block", pattern: /-----BEGIN[ A-Z0-9]*PRIVATE KEY-----/, severity: "CRITICAL" },
  { rule: "jwt", pattern: /\b(eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,})\b/, severity: "REVIEW", valueGroup: 1 },
  {
    rule: "generic-api-key-assignment",
    pattern: /\b(?:api[_-]?key|apikey)\b\s*[:=]\s*(['"]?)([^\s,;'"]{3,})\1/i,
    severity: "REVIEW",
    valueGroup: 2,
  },
  { rule: "bearer-token", pattern: /\bBearer\s+(['"]?)([^\s'"]{3,})\1/i, severity: "REVIEW", valueGroup: 2 },
  { rule: "basic-auth-url", pattern: /:\/\/[^/\s:@]+:([^/\s:@]+)@/, severity: "REVIEW", valueGroup: 1 },
  { rule: "sk-style-secret", pattern: /\bsk-([A-Za-z0-9_<>[\]{}$.-]{3,})/, severity: "REVIEW", valueGroup: 1 },
  { rule: "google-api-key", pattern: /\bAIza[0-9A-Za-z\-_]{35}\b/, severity: "CRITICAL" },
];


/**
 * Every rule id `scanSecrets` can emit: the data-driven STRING_RULES above
 * plus the two special-case emits (entropy heuristic, sensitive key name).
 * Single source of truth — block-report.ts's RULE_EXPLAINERS coverage test
 * asserts an explainer exists for each, so a new rule cannot ship with a
 * bare "unrecognized finding" report.
 */
export const SECRET_RULE_IDS: readonly string[] = [
  ...STRING_RULES.map((r) => r.rule),
  "high-entropy-string",
  "sensitive-key-name",
];
const SENSITIVE_KEY_NAME = /^(password|passwd|pwd|secret|token|api[_-]?keys?|access[_-]?keys?|private[_-]?keys?|client[_-]?secrets?|auth[_-]?tokens?|session[_-]?id|credentials?)$/i;

// Base64/hex-ish token shape used to bound the entropy heuristic to
// plausible secret material rather than arbitrary prose.
const TOKEN_SHAPE = /^[A-Za-z0-9+/_=-]{20,}$/;
const ENTROPY_MIN_LENGTH = 20;
const ENTROPY_THRESHOLD = 4.0;

// Unicode compatibility + invisible-character normalization applied before
// every shape/pattern match in this scanner (string values, and — per
// finding 3 — key names too).
//
// Two evasion classes beyond the original zero-width-space fix motivate
// this:
//   1. NFKC-equivalent compatibility forms: a fullwidth-typed ASCII
//      character (e.g. U+FF21 "Ａ") is visually distinct from, but
//      Unicode-compatibility-equivalent to, its ASCII counterpart
//      (`"\uFF21".normalize("NFKC") === "A"`), so a full-width-typed copy
//      of a real secret is semantically identical but never matches a
//      literal-character-class regex. `.normalize("NFKC")` folds these to
//      their canonical ASCII form before matching.
//   2. Invisible/default-ignorable code points beyond General Category Cf
//      (format controls: zero-width space/joiners, bidi marks, word
//      joiner): combining marks like U+034F COMBINING GRAPHEME JOINER are
//      General Category Mn (nonspacing mark), not Cf, so the original
//      `\p{Cf}`-only strip left them as a working separator an attacker
//      could still splice between characters of a secret. This runtime's
//      regex engine (JavaScriptCore, via Bun) supports the
//      `\p{Default_Ignorable_Code_Point}` Unicode property escape
//      directly (verified), which names exactly this "renders invisibly,
//      carries no information" class — it is a strict superset of `\p{Cf}`
//      and also covers CGJ and variation selectors, without also
//      stripping real, visible combining diacritics (e.g. U+0301
//      COMBINING ACUTE ACCENT) the way a blanket `\p{Mn}` strip would.
//
// Not a claim of covering every conceivable invisible-text technique
// (e.g. RTL-override-driven visual reordering with no ignorable code
// points involved is a distinct, unaddressed class) — only the two
// concretely reproduced against this scanner.
function normalizeForScan(value: string): string {
  return value.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "");
}

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  const len = value.length;
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

// --- Placeholder grammar -----------------------------------------------
//
// Deterministic, conservative table for downgrading a REVIEW-tier heuristic
// finding to INFO. Every pattern is anchored to the ENTIRE (trimmed,
// unwrapped) candidate value — never a substring/containment test — so an
// attacker cannot smuggle a real secret past this by wrapping it in
// placeholder-shaped decoration, and a near-miss like `my-YOUR_API_KEY`
// (a placeholder token embedded in something larger) is deliberately NOT a
// placeholder: it fails every `^...$` anchor below and isn't itself one of
// the enumerated literals either.
const PLACEHOLDER_BRACKET =
  /^(?:<[A-Z][A-Z0-9]*(?:[_-][A-Z0-9]+)*>|\[[A-Z][A-Z0-9]*(?:[_-][A-Z0-9]+)*\])$/;
const PLACEHOLDER_YOUR_PREFIX = /^YOUR[_-][A-Za-z0-9_-]*$/i;
const PLACEHOLDER_HERE_SUFFIX = /^[A-Za-z0-9_-]*_HERE$/i;
const PLACEHOLDER_CHANGEME = /^CHANGE[_-]?ME$/i;
const PLACEHOLDER_X_RUN = /^[xX]{3,}$/;
const PLACEHOLDER_INTERPOLATION: RegExp[] = [
  /^\$\{[A-Za-z_][A-Za-z0-9_.]*\}$/, // ${VAR}
  /^\$[A-Za-z_][A-Za-z0-9_]*$/, // $VAR
  /^\{\{\s*[A-Za-z_][A-Za-z0-9_.]*\s*\}\}$/, // {{ VAR }}
];
// Whole-value literal markers only — enumerated exactly, never matched as a
// substring, so ordinary words that merely contain "example"/"dummy"/etc.
// are not affected.
const PLACEHOLDER_LITERALS: Record<string, true> = {
  example: true,
  dummy: true,
  sample: true,
  placeholder: true,
  fake: true,
  mock: true,
  redacted: true,
  "test-token": true,
  test_token: true,
  testtoken: true,
  "dummy-key": true,
  dummy_key: true,
  dummykey: true,
  "example-key": true,
  example_key: true,
  examplekey: true,
  "example-secret": true,
  example_secret: true,
  examplesecret: true,
  "fake-token": true,
  fake_token: true,
  faketoken: true,
  "mock-token": true,
  mock_token: true,
  mocktoken: true,
  "sample-key": true,
  sample_key: true,
  samplekey: true,
  "n/a": true,
  none: true,
  null: true,
  todo: true,
  tbd: true,
};

/**
 * Whether `raw` (a candidate secret value isolated from its surrounding
 * decoration — a regex value-capture-group match, or a full field value for
 * key-name-driven rules) is a recognized placeholder rather than
 * secret-shaped content. Deterministic and conservative: see the grammar
 * comment above for the exact enumerated forms and the near-miss rule.
 */
export function isPlaceholderValue(raw: string): boolean {
  const unwrapped = normalizeForScan(raw).trim().replace(/^['"]|['"]$/g, "");
  if (unwrapped.length === 0) return false;
  if (PLACEHOLDER_BRACKET.test(unwrapped)) return true;
  if (PLACEHOLDER_YOUR_PREFIX.test(unwrapped)) return true;
  if (PLACEHOLDER_HERE_SUFFIX.test(unwrapped)) return true;
  if (PLACEHOLDER_CHANGEME.test(unwrapped)) return true;
  if (PLACEHOLDER_X_RUN.test(unwrapped)) return true;
  if (PLACEHOLDER_INTERPOLATION.some((re) => re.test(unwrapped))) return true;
  if (PLACEHOLDER_LITERALS[unwrapped.toLowerCase()] === true) return true;
  return false;
}

function scanString(value: string, path: string, findings: SecretFinding[]): void {
  const normalized = normalizeForScan(value);
  for (const rule of STRING_RULES) {
    const match = rule.pattern.exec(normalized);
    if (!match) continue;
    let severity = rule.severity;
    if (severity === "REVIEW" && rule.valueGroup !== undefined) {
      const candidate = match[rule.valueGroup];
      if (candidate !== undefined && isPlaceholderValue(candidate)) severity = "INFO";
    }
    findings.push({ rule: rule.rule, path, severity });
  }
  if (normalized.length >= ENTROPY_MIN_LENGTH && TOKEN_SHAPE.test(normalized) && shannonEntropy(normalized) >= ENTROPY_THRESHOLD) {
    const severity: Severity = isPlaceholderValue(normalized) ? "INFO" : "REVIEW";
    findings.push({ rule: "high-entropy-string", path, severity });
  }
}

function walk(value: unknown, path: string, depth: number, seen: WeakSet<object>, findings: SecretFinding[], errors: ScanError[]): void {
  if (depth > MAX_DEPTH) {
    errors.push({ kind: "max-depth-exceeded", path });
    return;
  }

  if (typeof value === "string") {
    scanString(value, path, findings);
    return;
  }

  if (value === null || value === undefined) return;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return;

  if (typeof value === "object") {
    if (seen.has(value as object)) {
      errors.push({ kind: "circular-reference", path });
      return;
    }
    seen.add(value as object);

    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        walk(value[i], `${path}[${i}]`, depth + 1, seen, findings, errors);
      }
      return;
    }

    // Plain object (or object-like: Map/Set are walked via their enumerable
    // own keys, which is intentionally conservative — empty for Map/Set
    // instances, so their entries are not silently skipped without notice).
    if (value instanceof Map || value instanceof Set) {
      errors.push({ kind: "unsupported-container", path });
      return;
    }

    for (const key of Object.keys(value as Record<string, unknown>)) {
      const child = (value as Record<string, unknown>)[key];
      // The key is normalized only for the comparison below — a
      // comparison copy, never used in the reported `path`, which always
      // carries the original key so diagnostics reflect what the caller
      // actually sent (finding 3: a sensitive key name fragmented with
      // invisible characters must still match SENSITIVE_KEY_NAME).
      const normalizedKey = normalizeForScan(key);
      if (SENSITIVE_KEY_NAME.test(normalizedKey) && typeof child === "string" && child.length > 0) {
        const severity: Severity = isPlaceholderValue(child) ? "INFO" : "REVIEW";
        findings.push({ rule: "sensitive-key-name", path: `${path}.${key}`, severity });
      }
      // Anti-smuggling: this loop always visits every sibling key, even
      // when an earlier key's subtree pushed a ScanError above — a
      // structural failure in one branch never short-circuits scanning of
      // the rest of the object.
      walk(child, `${path}.${key}`, depth + 1, seen, findings, errors);
    }
    return;
  }

  // function, symbol, or anything else JSON cannot represent: flag rather
  // than silently ignore, since such payloads are exactly what a naive
  // scanner would miss.
  errors.push({ kind: "unsupported-value", path });
}

/**
 * Scan an arbitrary value for secret-shaped content. Never throws. Always
 * returns a {@link SecretScanResult}: `findings` for secret-shaped matches
 * (each tagged with a `severity`), `errors` for structural failures (excess
 * nesting, circular references, unsupported containers/values) encountered
 * while walking. `status` is `"degraded"` whenever `errors` is non-empty —
 * regardless of whether `findings` is also non-empty — since a degraded
 * scan's silence about the parts it could not inspect is never proof they
 * were clean. A structural failure in one subtree never stops the walk from
 * continuing into its siblings, so secrets in still-scannable parts of a
 * degraded payload are still found.
 */
export function scanSecrets(value: unknown): SecretScanResult {
  const findings: SecretFinding[] = [];
  const errors: ScanError[] = [];
  try {
    walk(value, "$", 0, new WeakSet<object>(), findings, errors);
  } catch {
    errors.push({ kind: "internal", path: "$" });
  }
  const status: SecretScanResult["status"] = errors.length > 0 ? "degraded" : findings.length > 0 ? "findings" : "clean";
  return { status, findings, errors };
}
