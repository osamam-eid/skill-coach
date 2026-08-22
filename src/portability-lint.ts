/**
 * Deterministic, dependency-free portability/privacy linter.
 *
 * `scanPortability` flags environment-specific values that make a skill or
 * proposal non-portable across machines/tenants (absolute home paths, email
 * addresses, internal/private DNS names, tenant-like identifiers, and
 * hardcoded provider/model selections). Like `secret-scan.ts`, it never
 * throws and never includes matched text in its output — only a rule id and
 * a diagnostic property path.
 *
 * Structural scan failures (circular structure, excessive nesting/size, or
 * an unsupported value shape) are reported separately, as a
 * `PortabilityScanError` in the result's `errors` array, rather than as a
 * synthetic finding — a part of the payload the scanner could not fully
 * inspect is not itself evidence of a real portability problem. Callers
 * that need the old fail-closed-on-anything behavior should treat
 * `findings.length > 0 || errors.length > 0` as "reject"; callers with a
 * deferred/degraded-approval path (see `guard.ts#evaluateToolCall`) can
 * route `errors`-only results there instead of hard-blocking them the way
 * a real `findings` entry is hard-blocked.
 *
 * Target-location fields (`path`, `file`, `targetPaths`) are never scanned
 * or descended into: those hold the destination a mutation is writing to
 * (frequently an absolute path under the user's home directory by design),
 * not user-authored content, so scanning them would reject the very
 * protected destinations this extension exists to guard.
 */

export interface PortabilityFinding {
  /** Identifier of the rule that fired. */
  rule: string;
  /** Diagnostic JSONPath-like location of the offending value. Never the value itself. */
  path: string;
}

/**
 * A structural scan failure (excessive nesting, an oversized container/
 * string, a circular reference, or an unrepresentable leaf) encountered
 * while walking. On its own, never evidence of a portability problem —
 * only of a part of the payload the scanner could not fully inspect.
 */
export interface PortabilityScanError {
  kind: "max-depth-exceeded" | "string-too-long" | "circular-reference" | "max-items-exceeded" | "unsupported-container" | "unsupported-value" | "internal";
  path?: string;
}

export interface PortabilityResult {
  findings: PortabilityFinding[];
  errors: PortabilityScanError[];
}

const MAX_DEPTH = 32;
const MAX_ITEMS_PER_CONTAINER = 500;
const MAX_TOTAL_NODES = 20_000;
const MAX_STRING_LENGTH = 4_000;
// Long strings are scanned in overlapping chunks instead of being rejected:
// a legitimate skill body easily exceeds MAX_STRING_LENGTH, and a hard
// scan-error there made every full-length skill update unconditionally
// unapprovable (observation ba53d1e1, 2026-08-08). The overlap must be at
// least as long as the longest text a single pattern can match across a
// boundary; 512 covers every pattern above with ample margin. Truly
// pathological payloads still fail loud via MAX_SCANNED_STRING_LENGTH.
const STRING_CHUNK_OVERLAP = 512;
const MAX_SCANNED_STRING_LENGTH = 1_000_000;

/** Signals the total-node budget was exceeded; caught at the top level and mapped to a finding. */
class ScanBudgetExceeded extends Error {}

// Keys whose value is a protected destination location, not scannable
// content. Matched by exact key name (case-insensitive), not full path —
// same convention `secret-scan.ts` uses for `SENSITIVE_KEY_NAME`.
const TARGET_LOCATION_KEY = /^(path|file|targetPaths)$/i;

// Absolute macOS (`/Users/<name>/...`) or Linux (`/home/<name>/...`) home
// directory paths. Tilde-expansion (`~/...`) and templated placeholders
// (`/Users/<user>/...`) intentionally do not match: they carry no
// machine-specific segment.
const HOME_PATH_PATTERN = /\/(?:Users|home)\/[A-Za-z0-9_.-]+/;

// Loosely anchored (word boundaries, not full-string) since these values
// are commonly embedded in larger prose/config strings.
const EMAIL_PATTERN =
  /\b[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+\b/;

// Hostnames carrying a private/internal-network label (`internal`, `corp`,
// `intra`, `lan`, `local`, `home`, `private`, `localdomain`), either as the
// TLD-like suffix (`printer.local`) or as a mid-domain marker
// (`svc.internal.example.test`). Public domains without such a label
// (`docs.example.com`) do not match.
const INTERNAL_DNS_MARKERS = "internal|corp|intra|lan|local|home|private|localdomain";
const INTERNAL_DNS_PATTERN = new RegExp(
  `\\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:${INTERNAL_DNS_MARKERS})(?:\\.[a-z]{2,})*\\b`,
  "i",
);

// Fires only when both the *key* names a tenant/account/channel/user
// identifier and the *value* is shaped like an opaque ID (a UUID, or a
// mixed alnum token with no spaces) — natural-language values assigned to
// the same keys (e.g. `userId: "alice"`) are intentionally left alone.
const TENANT_KEY_NAME = /(?:tenant|account|channel|user)[-_]?id$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,}$/;

// Fires only when both the *key* names a provider/model selection and the
// *value* looks like a known vendor name or model-family identifier —
// generic prose ("the best available option") does not match.
const PROVIDER_MODEL_KEY = /(?:provider|model)(?:[-_]?(?:id|name))?$/i;
const PROVIDER_NAME_VALUE =
  /^(openai|anthropic|google|azure-openai|azure|aws-bedrock|bedrock|vertex-ai|vertex|cohere|mistral|groq|grok|xai|deepseek|together-ai|together|replicate|huggingface|ollama)$/i;
const MODEL_NAME_VALUE =
  /\b(?:gpt-[0-9][0-9a-z.-]*|claude-[0-9a-z.-]+|gemini-[0-9a-z.-]+|llama-?[0-9][0-9a-z.-]*|mistral-[0-9a-z.-]+|grok-?[0-9][0-9a-z.-]*|deepseek-[0-9a-z.-]+|command-[a-z0-9.-]+)\b/i;

// Unicode compatibility + invisible-character normalization applied before
// every pattern/shape match in this scanner — string values (short and
// long/chunked), and, per finding 3, key names too.
//
// Two evasion classes beyond the original zero-width-space fix motivate
// this:
//   1. NFKC-equivalent compatibility forms: a fullwidth-typed ASCII
//      character (e.g. U+FF48 "ｈ" in a fullwidth-typed "/home/...") is
//      visually distinct from, but Unicode-compatibility-equivalent to,
//      its ASCII counterpart (`"\uFF48".normalize("NFKC") === "h"`), so a
//      fullwidth-typed copy of a real path/host/email is semantically
//      identical but never matches a literal-character-class regex.
//      `.normalize("NFKC")` folds these to their canonical ASCII form
//      before matching.
//   2. Invisible/default-ignorable code points beyond General Category Cf
//      (format controls: zero-width space/joiners, bidi marks, word
//      joiner): combining marks like U+034F COMBINING GRAPHEME JOINER are
//      General Category Mn (nonspacing mark), not Cf, so the original
//      `\p{Cf}`-only strip left them as a working separator an attacker
//      could still splice between characters of a path/email/hostname.
//      This runtime's regex engine (JavaScriptCore, via Bun) supports the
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

/**
 * Matches string-shaped rules (home paths, emails, internal DNS names)
 * against text that has ALREADY been run through `normalizeForScan`.
 * Callers own normalization so it happens exactly once per string,
 * regardless of whether the string takes the short or chunked-long path
 * below.
 */
/**
 * Every rule id `scanPortability` can emit. Single source of truth: the
 * emit sites below reference these NAMED keys (never array indices), so
 * reordering or inserting a member cannot silently reassign which rule id
 * a check emits. block-report.ts's RULE_EXPLAINERS coverage test asserts an
 * explainer exists for each value — a new rule cannot ship with a bare
 * "unrecognized finding" report.
 */
export const PORTABILITY_RULE_IDS = {
  absoluteHomePath: "absolute-home-path",
  emailAddress: "email-address",
  internalDnsName: "internal-dns-name",
  tenantLikeId: "tenant-like-id",
  hardcodedProviderModel: "hardcoded-provider-model",
} as const;


function checkNormalizedStringValue(normalized: string, path: string, out: PortabilityFinding[]): void {
  if (HOME_PATH_PATTERN.test(normalized)) out.push({ rule: PORTABILITY_RULE_IDS.absoluteHomePath, path });
  if (EMAIL_PATTERN.test(normalized)) out.push({ rule: PORTABILITY_RULE_IDS.emailAddress, path });
  if (INTERNAL_DNS_PATTERN.test(normalized)) out.push({ rule: PORTABILITY_RULE_IDS.internalDnsName, path });
}

/**
 * Scans a string longer than MAX_STRING_LENGTH in overlapping chunks so
 * real machine-specific content is still detected without rejecting
 * legitimate long payloads (full skill bodies). Findings are deduplicated
 * per rule for the path, matching the at-most-one-finding-per-rule
 * behavior a single checkNormalizedStringValue call has for one string.
 *
 * `normalized` MUST already be the output of `normalizeForScan` applied to
 * the COMPLETE raw string — chunk boundaries are computed against
 * already-normalized text, never the other way around. Slicing the raw
 * string first and normalizing each chunk independently reopens the exact
 * invisible-character bypass this normalization exists to close: a run of
 * invisible/format-control characters longer than STRING_CHUNK_OVERLAP can
 * land a real secret/path's prefix in one chunk and its suffix in the
 * next, so per-chunk normalization never sees them adjacent and no
 * pattern ever matches. (Reproduced: a 4119-char string with 700
 * zero-width characters splitting a home path produced zero findings
 * under the old chunk-then-normalize order; normalizing first correctly
 * flags it.)
 */
function scanLongString(normalized: string, path: string, out: PortabilityFinding[]): void {
  const found = new Set<string>();
  const step = MAX_STRING_LENGTH - STRING_CHUNK_OVERLAP;
  for (let start = 0; start < normalized.length; start += step) {
    const chunk = normalized.slice(start, start + MAX_STRING_LENGTH);
    const chunkFindings: PortabilityFinding[] = [];
    checkNormalizedStringValue(chunk, path, chunkFindings);
    for (const finding of chunkFindings) {
      if (!found.has(finding.rule)) {
        found.add(finding.rule);
        out.push(finding);
      }
    }
    if (start + MAX_STRING_LENGTH >= normalized.length) break;
  }
}

function checkKeyedValue(key: string, value: unknown, path: string, out: PortabilityFinding[]): void {
  if (typeof value !== "string" || value.length === 0) return;
  const trimmed = normalizeForScan(value).trim();
  if (trimmed.length === 0) return;
  // The key is normalized only for the comparisons below — a comparison
  // copy, never used for the reported `path`, which always carries the
  // original key so diagnostics reflect what the caller actually sent
  // (finding 3: a key name fragmented with invisible characters must
  // still match TENANT_KEY_NAME/PROVIDER_MODEL_KEY).
  const normalizedKey = normalizeForScan(key);

  if (TENANT_KEY_NAME.test(normalizedKey)) {
    const isOpaqueId = UUID_PATTERN.test(trimmed) || (OPAQUE_ID_SHAPE.test(trimmed) && /[0-9]/.test(trimmed) && /[A-Za-z]/.test(trimmed));
    if (isOpaqueId) out.push({ rule: PORTABILITY_RULE_IDS.tenantLikeId, path });
  }

  if (PROVIDER_MODEL_KEY.test(normalizedKey)) {
    if (PROVIDER_NAME_VALUE.test(trimmed) || MODEL_NAME_VALUE.test(trimmed)) {
      out.push({ rule: PORTABILITY_RULE_IDS.hardcodedProviderModel, path });
    }
  }
}


interface NodeBudget {
  count: number;
}

function walk(
  value: unknown,
  path: string,
  depth: number,
  seen: WeakSet<object>,
  budget: NodeBudget,
  out: PortabilityFinding[],
  errors: PortabilityScanError[],
): void {
  budget.count += 1;
  if (budget.count > MAX_TOTAL_NODES) throw new ScanBudgetExceeded(path);

  if (depth > MAX_DEPTH) {
    errors.push({ kind: "max-depth-exceeded", path });
    return;
  }

  if (typeof value === "string") {
    // MAX_SCANNED_STRING_LENGTH is checked against the RAW length, before
    // normalizing, so pathologically large input never pays the cost of
    // `.normalize("NFKC")` + a full-string regex replace — that budget
    // exists specifically to bound this kind of work.
    if (value.length > MAX_SCANNED_STRING_LENGTH) {
      errors.push({ kind: "string-too-long", path });
      return;
    }
    // Normalize the COMPLETE raw string exactly once, before deciding
    // whether it takes the short or chunked-long path (finding 1) — the
    // short/long threshold and chunk boundaries below are both derived
    // from the NORMALIZED length, not the raw length, since normalization
    // can shrink (invisible-character stripping) or, rarely, grow
    // (NFKC ligature/fraction expansion) a string.
    const normalized = normalizeForScan(value);
    if (normalized.length > MAX_STRING_LENGTH) {
      scanLongString(normalized, path, out);
      return;
    }
    checkNormalizedStringValue(normalized, path, out);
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
      const limit = Math.min(value.length, MAX_ITEMS_PER_CONTAINER);
      for (let i = 0; i < limit; i++) {
        walk(value[i], `${path}[${i}]`, depth + 1, seen, budget, out, errors);
      }
      if (value.length > MAX_ITEMS_PER_CONTAINER) {
        errors.push({ kind: "max-items-exceeded", path });
      }
      return;
    }

    if (value instanceof Map || value instanceof Set) {
      errors.push({ kind: "unsupported-container", path });
      return;
    }

    const keys = Object.keys(value as Record<string, unknown>);
    const limit = Math.min(keys.length, MAX_ITEMS_PER_CONTAINER);
    for (let i = 0; i < limit; i++) {
      const key = keys[i];
      if (TARGET_LOCATION_KEY.test(normalizeForScan(key))) continue;

      const child = (value as Record<string, unknown>)[key];
      const childPath = `${path}.${key}`;
      checkKeyedValue(key, child, childPath, out);
      walk(child, childPath, depth + 1, seen, budget, out, errors);
    }
    if (keys.length > MAX_ITEMS_PER_CONTAINER) {
      errors.push({ kind: "max-items-exceeded", path });
    }
    return;
  }

  // function, symbol, or anything else JSON cannot represent: flag rather
  // than silently ignore.
  errors.push({ kind: "unsupported-value", path });
}

/**
 * Scan an arbitrary value for non-portable, environment-specific content.
 * Never throws. Always returns a {@link PortabilityResult}: `findings` for
 * real portability-sensitive matches, `errors` for structural failures
 * (excess nesting, circular references, unsupported containers/values,
 * oversized strings/containers) encountered while walking. Neither array
 * ever includes the matched text — only a rule id (or error kind) and a
 * diagnostic path.
 */
export function scanPortability(value: unknown): PortabilityResult {
  const findings: PortabilityFinding[] = [];
  const errors: PortabilityScanError[] = [];
  try {
    walk(value, "$", 0, new WeakSet<object>(), { count: 0 }, findings, errors);
  } catch {
    errors.push({ kind: "internal", path: "$" });
  }
  return { findings, errors };
}
