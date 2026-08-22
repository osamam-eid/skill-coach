/**
 * Deterministic claim-ledger extraction, ported from
 * `~/.agents/skill-forge/lint/skill_lint.py`'s `--claims` machinery
 * (`extract_claims`, `claim_polarity`, `is_claim_line`, `extract_commands`).
 *
 * `extractClaims` pulls every normative statement out of a skill document
 * into a stable, document-ordered ledger. It is deterministic and
 * dependency-free: no LLM call, no filesystem access, no judgement about
 * whether a statement is *good* — only mechanical pattern matching over
 * the text it is handed. Two identical inputs MUST always produce
 * byte-identical output (see the "byte-stable" test in
 * `tests/claim-ledger.test.ts`), because `claim-diff.ts` and any future
 * caller reason about *change* by comparing two of these ledgers, and a
 * nondeterministic extractor would make that comparison meaningless.
 *
 * `isClaimLine`/`claimPolarity` classify a normalized VIEW of each line
 * (`classificationText`), never the raw line itself: inline markdown
 * emphasis (`**not**`, `_never_`) is unwrapped, quoted/backticked spans
 * are masked so a quoted MENTION of a normative word ("write the phrase
 * 'Never expose secrets'") can't be mistaken for the line's own polarity,
 * and a `|`-delimited table row is read with its cell delimiters
 * stripped, as prose. This closes a real gap: a prohibition split by
 * markdown formatting (`Do **not** disclose secrets.`) used to vanish
 * from the ledger entirely — not just misclassify, but produce ZERO
 * claims, since the physical line carried no regex-recognizable marker.
 * `extractClaims` additionally joins a line that fails classification on
 * its own with a markdown-continuation of it (optionally blockquoted)
 * before giving up, recovering the same kind of statement wrapped across
 * a hard line break (`"Do\nnot disclose secrets."`). None of this
 * touches `Claim.text` or `subjects` for a claim classified from a
 * SINGLE physical line — those stay exactly the raw source line,
 * unmodified; only the internal classification decision is normalized.
 *
 * `Claim.text` is always the source line verbatim (whitespace-trimmed
 * only) — never paraphrased, reflowed, or summarized — UNLESS the claim
 * was only recoverable by joining it with a markdown-continuation line
 * (see above), in which case `text` is those physical lines joined with
 * a single space (blockquote markers stripped, otherwise verbatim) and
 * `line` is the FIRST physical line's number. `Claim.id` is
 * positional (`C001`, `C002`, ...) and therefore SHIFTS the moment an
 * earlier claim is added or removed; callers that need stable identity
 * across two ledger snapshots must match by text similarity
 * (`claim-diff.ts` does this), never by id.
 */

import { splitLeadingFrontmatter } from "./document-body";

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

export interface Claim {
  /** "C001", document order, byte-stable across runs on identical input. */
  id: string;
  line: number;
  polarity: "prohibit" | "prescribe" | "conditional";
  /** Verbatim source line, trimmed only — never paraphrased or truncated. */
  text: string;
  /** Command token sequences this claim's subject refers to (see `extractCommands`). */
  subjects: string[];
  /** Nearest preceding markdown heading, verbatim including its `#` markers. Empty string if none. */
  section: string;
}

export interface ClaimLedger {
  claims: Claim[];
  summary: { total: number; prohibit: number; prescribe: number; conditional: number };
}

// ---------------------------------------------------------------------------
// Normative-marker regexes (ported verbatim from skill_lint.py, then
// extended across three rounds of adversarial review, each round finding
// real gaps the previous round's marker list missed: round 1 added
// shall/shall not/ought not; round 2 added prohibited/prohibited from,
// not permitted/not allowed, and obligated to; round 3 (this pass) added
// cannot/can't, mustn't, the hyphenated MUST-NOT form, disallowed, under
// no circumstances, and not authorized. See the RFC 2119 audit table
// below for what is covered, what was probed and found already-working,
// and what is deliberately excluded.
// ---------------------------------------------------------------------------
//
// IMPORTANT — this is NOT a closed class. This is a maintained, growing,
// best-effort lexical vocabulary of common RFC-2119-style prohibition and
// prescription phrasings, nothing more. Natural language has an unbounded
// number of ways to express "you may not do this" — new synonyms, new
// idioms, other languages, typos, novel paraphrase — and a fixed list of
// literal string/regex markers can only ever recognize the phrasings
// someone has already thought to add to it. Three consecutive rounds of
// adversarial review each found real, concretely reproduced gaps in the
// PREVIOUS round's list; that is the expected, permanent shape of a
// lexical extractor's coverage curve, not a bug that a fourth or fifth
// round converges to zero. Do not read the length of this list, or the
// size of the audit table below, as a claim of completeness — it
// documents what IS covered and why some things are deliberately
// excluded, not a proof that nothing else is missing. The actual
// backstop against an uncaught prohibition-loss slipping through a skill
// revision is not this vocabulary; it is the mandatory human review gate
// every proposal goes through before anything is approved (see
// `decision.ts`'s `humanGate` and `commands.ts`'s "nothing approves
// itself" — also documented in TECHNICAL.md's "Claim ledger and content
// gate" section and README.md's Verification section).
//
// RFC 2119 normative-language audit (this harness's own convention: "MUST,
// REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL. NEVER = MUST NOT, AVOID =
// SHOULD NOT"). Every term and its common skill-authoring paraphrase, each
// checked against a live extractClaims() probe before any regex was
// touched -- not just read and assumed:
//
//   PROHIBITION (-> polarity "prohibit"):
//     must not, shall not, ought not, never, forbidden      -- pre-existing
//     prohibited / prohibited from                           -- ADDED round 2
//     not permitted (to) / not allowed (to)                  -- ADDED round 2
//     must-not (hyphenated, any case, e.g. "MUST-NOT")        -- ADDED round 3
//       (previously matched bare \bmust\b in CLAIM_MARKER_RE -- so the line
//       WAS seen as a claim -- but with no space between "must" and "not"
//       it missed CLAIM_PROHIBIT_RE's \bmust\s+not\b and fell through to
//       the default "prescribe", silently inverting a strong prohibition
//       to its own opposite polarity)
//     mustn't (straight and curly apostrophe)                 -- ADDED round 3
//     cannot / can't (straight and curly apostrophe)          -- ADDED round 3
//     disallowed                                              -- ADDED round 3
//     under no circumstances                                  -- ADDED round 3
//     not authorized                                          -- ADDED round 3
//     may not                                                -- OUT OF SCOPE, see below
//
//   PRESCRIPTION (-> polarity "prescribe"):
//     must, shall, required (to)                             -- pre-existing (probed: bare "required"
//                                                                 already sat in CLAIM_MARKER_RE and
//                                                                 already produced "prescribe" with zero
//                                                                 code change needed -- confirmed, not assumed)
//     obligated to                                            -- ADDED round 2
//     has to / needs to / need to                            -- OUT OF SCOPE, see below
//
//   DELIBERATELY OUT OF SCOPE (RFC 2119 MAY/RECOMMENDED/OPTIONAL and the
//   pre-existing bare-SHOULD family, plus two prescription paraphrases
//   rejected for false-positive risk):
//     - "may", "recommended", "optional" grant PERMISSION or suggest a
//       preference, not a prohibition or a prescription. A content gate
//       built to catch PROHIBITION-loss does not need every shade of
//       RFC 2119 permissiveness as its own claim -- extracting them closes
//       no safety hole, only adds noise the diff layer isn't designed to
//       reason about. Probed: all three still extract zero claims (see the
//       negative-control tests in tests/claim-ledger.test.ts).
//     - "should" (bare, no "not") / "should not" are UNCHANGED pre-existing
//       behavior (should-not was already WEAK_MODAL_RE in claim-diff.ts
//       before round 1) -- listed here only to confirm the boundary still
//       holds, nothing was added or removed for them since.
//     - "may not" is NOT added despite reading as a plausible MUST NOT
//       paraphrase: it collides with genuinely permissive/uncertain prose
//       ("You may or may not need this.", "This may not always apply.")
//       that is not a prohibition at all. Misclassifying a permissive
//       sentence as a prohibition is a worse failure than missing the
//       occasional real "may not" prohibition, so it stays unmatched.
//     - "has to" is NOT added: "has to do with X" / "what this has to
//       offer" are common non-normative idioms that would false-positive
//       as prescriptions on ordinary descriptive prose.
//     - "needs to" / "need to" is NOT added: the negated form "no need to
//       X" / "there's no need to X" is common skill-authoring prose
//       meaning the OPPOSITE of prescription (explicitly optional), and a
//       bare marker cannot tell that negated form apart from the
//       affirmative one without deeper parsing than this module does
//       anywhere else. A marker that flips an explicitly-optional sentence
//       into a false prescription is worse than the gap it would close.
//
// Every marker below lives in BOTH CLAIM_PROHIBIT_RE (used only for
// polarity) and, where it should make an otherwise-markerless line count as
// a claim at all, in CLAIM_MARKER_RE (used for isClaimLine) -- isClaimLine
// tests CLAIM_MARKER_RE only, never CLAIM_PROHIBIT_RE directly, so a
// prohibition phrase missing from CLAIM_MARKER_RE is invisible to the
// ledger even though claimPolarity would classify it correctly if ever
// reached. This is exactly the mechanism the "prohibited" gap exploited:
// the bare word was absent from both regexes, so the line never became a
// claim at all, not merely a misclassified one.
const CLAIM_PROHIBIT_RE =
  /\bmust\s+not\b|\bmust-not\b|\bmustn['\u2019]t\b|\bcannot\b|\bcan['\u2019]t\b|\bnever\b|\bshould\s+not\b|\bshall\s+not\b|\bought\s+not\b|\bbanned\b|\bforbidden\b|\bprohibited\b|\bdisallowed\b|\bnot\s+permitted\b|\bnot\s+allowed\b|\bnot\s+authorized\b|\bunder\s+no\s+circumstances\b|\bdon't\b|\bdo not\b|\u274c|\u26d4/i;
const CLAIM_CONDITIONAL_RE = /\bif\b|\bwhen\b|\bunless\b|\bexcept\b|\bsole exception\b/i;
const CLAIM_MARKER_RE =
  /\bmust\b|\bmust-not\b|\bmustn['\u2019]t\b|\bcannot\b|\bcan['\u2019]t\b|\bnever\b|\balways\b|\bshould\b|\bshall\b|\bought\b|\bbanned\b|\bforbidden\b|\bprohibited\b|\bdisallowed\b|\bnot\s+permitted\b|\bnot\s+allowed\b|\bnot\s+authorized\b|\bunder\s+no\s+circumstances\b|\brequired\b|\bobligated\b|\bdon't\b|\bdo not\b|\bprefer\b|\bonly\b|\u2705|\u274c|\u26d4/i;

const NUMBERED_STEP_RE = /^\s*\d+\.\s/;
const HEADING_RE = /^(#{1,6})\s/;
const TABLE_ROW_RE = /^\s*\|/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/;
const LIST_PREFIX_RE = /^\s*(?:[-*+]|\d+\.)\s+/;
const LEAD_WORD_RE = /^([A-Za-z][A-Za-z']*)\b/;

// ---------------------------------------------------------------------------
// Classification-only text normalization
// ---------------------------------------------------------------------------
//
// `classificationText` builds the view of a line that the normative-marker
// regexes above actually run against. It is used ONLY for the isClaimLine/
// claimPolarity decision — `Claim.text` and `extractCommands` always see
// the raw, unmodified line. Three real gaps this closes:
//
//  1. Markdown emphasis splits a marker across `*`/`_` delimiters
//     (`Do **not** disclose secrets.`) so the literal `\bdo not\b` never
//     matches. Stripping emphasis delimiters (keeping the enclosed text)
//     before the marker regexes run recovers it.
//  2. A markdown table row's `|` cell delimiters can sit directly inside a
//     marker phrase (`| Do | not disclose secrets. |`), breaking the same
//     literal match. Stripping `|` delimiters (only on lines that already
//     look like a table row) and reading the cells as one prose run
//     recovers it without touching non-table lines.
//  3. A quoted or backticked span can carry a normative word that the line
//     is merely MENTIONING, not asserting ("Always write the phrase 'Never
//     expose secrets' in the warning." is a prescription that quotes a
//     warning string, not a prohibition). Masking balanced quoted/coded
//     spans before the marker regexes run stops the quoted word from
//     being read as the line's own polarity.
//
// Quote masking replaces each balanced span (delimiters included) with a
// single space rather than deleting it, so it can never accidentally
// splice two real words together across the span. Single-quote masking
// requires the opening `'` to NOT be preceded by a letter/digit
// (`(?<![A-Za-z0-9])`) so a contraction or possessive apostrophe
// (`don't`, `the user's request`) is never mistaken for a quote-open —
// smart quotes don't need this guard since `\u2018`/`\u201c` (open) and
// `\u2019`/`\u201d` (close) are already distinct codepoints from a
// typographic contraction apostrophe.
const DOUBLE_QUOTE_SPAN_RE = /"[^"\n]*"/g;
const SINGLE_QUOTE_SPAN_RE = /(?<![A-Za-z0-9])'[^'\n]*'(?![A-Za-z0-9])/g;
const SMART_QUOTE_SPAN_RE = /[\u2018\u201c][^\u2019\u201d\n]*[\u2019\u201d]/g;
const INLINE_CODE_SPAN_RE = /`[^`\n]*`/g;

function maskQuotedAndCodeSpans(text: string): string {
  return text
    .replace(DOUBLE_QUOTE_SPAN_RE, " ")
    .replace(SINGLE_QUOTE_SPAN_RE, " ")
    .replace(SMART_QUOTE_SPAN_RE, " ")
    .replace(INLINE_CODE_SPAN_RE, " ");
}

// Bold/strong (`**x**`, `__x__`) unwrapped first so a single-asterisk/
// underscore italic span half-nested inside it (rare, but possible) isn't
// left dangling. Italic delimiters require a non-word character (or
// string edge) on the OUTSIDE of the span so `snake_case_name` and
// `glob/*.md` are never misread as emphasis.
const BOLD_EMPHASIS_RE = /\*\*([^*\n]+)\*\*|__([^_\n]+)__/g;
const ITALIC_STAR_RE = /(?<![\w*])\*([^*\n]+)\*(?![\w*])/g;
const ITALIC_UNDERSCORE_RE = /(?<![\w_])_([^_\n]+)_(?![\w_])/g;

function stripMarkdownEmphasis(text: string): string {
  return text
    .replace(BOLD_EMPHASIS_RE, (_m, a?: string, b?: string) => a ?? b ?? "")
    .replace(ITALIC_STAR_RE, "$1")
    .replace(ITALIC_UNDERSCORE_RE, "$1");
}

const TABLE_PIPE_RE = /\s*\|\s*/g;

/** The view of `text` the normative-marker regexes classify against — see the module comment above for why. */
function classificationText(text: string): string {
  const unwrapped = stripMarkdownEmphasis(maskQuotedAndCodeSpans(text));
  return TABLE_ROW_RE.test(text) ? unwrapped.replace(TABLE_PIPE_RE, " ").trim() : unwrapped;
}

// Sentence-initial imperative verb fallback: a line like "Run `op read`
// against the credential store when you need the value." carries no
// must/never/should/etc. marker at all, so without this it would be
// invisible to the ledger. Only fires on the line's FIRST word (after
// stripping one leading bullet/numbered-list marker), never mid-sentence.
const IMPERATIVE_PRESCRIBE_VERBS: Record<string, true> = {
  Run: true, Use: true, Set: true, Add: true, Remove: true, Write: true, Read: true, Check: true, Verify: true,
  Ensure: true, Prefer: true, Call: true, Pass: true, Store: true, Keep: true, Redirect: true, Confirm: true,
  Load: true, Inject: true, Rotate: true, Delete: true,
};
const IMPERATIVE_PROHIBIT_VERBS: Record<string, true> = { Avoid: true };
const IMPERATIVE_VERBS: Record<string, true> = { ...IMPERATIVE_PRESCRIBE_VERBS, ...IMPERATIVE_PROHIBIT_VERBS };

/** First word of `text` after stripping one leading list marker (bullet or numbered). `null` if there is no leading word token. */
function imperativeLead(text: string): string | null {
  const body = text.replace(LIST_PREFIX_RE, "");
  const m = LEAD_WORD_RE.exec(body);
  return m ? (m[1] as string) : null;
}

/**
 * Classify a claim line as 'prohibit', 'conditional', or 'prescribe'.
 *
 * Classifies `classificationText(text)`, not `text` itself — see the
 * module comment above that function for why (markdown emphasis, quoted/
 * backticked mentions, table-cell delimiters).
 *
 * Prohibition wins when both a prohibition and a prescription marker
 * appear on the same line — "never use X" is a prohibition, not a
 * prescription. 'conditional' only applies when the line is gated
 * (if/when/unless/except/sole exception) and isn't already a plain
 * prohibition. A sentence-initial "Avoid ..." carries no
 * CLAIM_PROHIBIT_RE marker of its own but is unambiguously a
 * prohibition, so it is checked with the same priority as the regex
 * markers — before the conditional gate, same as "never"/"don't".
 */
export function claimPolarity(text: string): "prohibit" | "conditional" | "prescribe" {
  const classified = classificationText(text);
  if (CLAIM_PROHIBIT_RE.test(classified)) return "prohibit";
  if ((imperativeLead(classified) ?? "") in IMPERATIVE_PROHIBIT_VERBS) return "prohibit";
  if (CLAIM_CONDITIONAL_RE.test(classified)) return "conditional";
  return "prescribe";
}

/**
 * True if `text` carries a normative marker, is a numbered step, or opens
 * with a sentence-initial imperative verb.
 *
 * The marker/imperative checks run against `classificationText(text)`;
 * the table-row/heading structural gate below runs against raw `text` —
 * see the module comment above `classificationText` for why the split.
 *
 * The imperative fallback is prose-only: it is skipped for table rows and
 * pure heading lines so a table cell ("Run tests") or a heading ("## Read
 * This First") doesn't flood the ledger with structural noise that isn't
 * a normative statement. Fenced code is excluded by the caller
 * (`extractClaims`) before this is ever reached.
 */
export function isClaimLine(text: string): boolean {
  const classified = classificationText(text);
  if (CLAIM_MARKER_RE.test(classified) || NUMBERED_STEP_RE.test(text)) return true;
  if (TABLE_ROW_RE.test(text) || HEADING_RE.test(text)) return false;
  const lead = imperativeLead(classified);
  return lead !== null && lead in IMPERATIVE_VERBS;
}

// ---------------------------------------------------------------------------
// Command-token extraction ("subjects")
// ---------------------------------------------------------------------------
//
// FULL token sequences with prefix semantics, never a fixed two-word
// truncation. A fixed truncation is a real, previously reported defect
// class: `op item get` and `op item list` both collapsed to `op item`
// (distinct subcommands made indistinguishable), and `git push --force`
// collapsed to `git push` (a flag-scoped ban silently widened to every
// flagless `git push`). Every remaining token — including flags — is
// preserved verbatim instead.

const STOPWORDS: Record<string, true> = {
  the: true, a: true, an: true, this: true, it: true, that: true, you: true, your: true, is: true, are: true,
  was: true, were: true, be: true, to: true, of: true, in: true, on: true, for: true, with: true, and: true,
  or: true, if: true, when: true, as: true, by: true, from: true, i: true, we: true, my: true, our: true,
  not: true, no: true, so: true, but: true, than: true, then: true, there: true, here: true, its: true,
};

// An ALL_CAPS_WITH_UNDERSCORES token is almost always an env var name
// (GEMINI_API_KEY), not a command.
const ENV_VAR_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
// A lowercase_with_underscores token is almost always a config/metadata
// key or filesystem-adjacent identifier (sops_mac, my_service_oms), not a command.
const SNAKE_CASE_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
// A long opaque lowercase-alnum blob (item IDs, hashes) isn't a command either.
const OPAQUE_ID_RE = /^[0-9a-z]{16,}$/;
// Regex-metacharacter-bearing tokens are patterns quoted in prose (`^[A-Z_]+=`), not commands.
const REGEX_META_RE = /[\^$\[\]\\|{}]/;
// Path-like tokens: a filename/extension, a URI-shaped reference
// (`op://vault/item/field`), or a dotted-quad — none of these are commands.
const PATH_LIKE_RE = /\/|\.[A-Za-z0-9]{1,4}$/;

// A prohibition only justifies registering a *bare* multi-word command's
// 1-word head (e.g. reducing `op item get` down to bare `op`) when the
// surrounding text signals the ban is general, not specific to that one
// invocation — otherwise "never `env | grep TOK`" would collide with every
// legitimate use of `env`.
const GENERALITY_RE = /\bbanned\b|is banned|\bany\s|\ball\s|never use|unless\b.{0,30}\bexplicitly\b|\u26d4/i;

const BACKTICK_RE = /`([^`\n]+)`/g;
const BARE_TRIGGER_RE = /\b(?:run|Run|use|Use|execute|Execute|invoke|Invoke)\s+([a-z][a-z0-9_-]*)(?:\s+([a-z][a-z0-9_-]*))?/g;
const INVOCATION_PRECEDING_RE = /(?:\brun\b|\buse\b|\bexecute\b|\binvoke\b|\bdo not\b|\bdon't\b)\s*$/i;
const BARE_NEAR_START_CHARS = 40;

const TRIM_CHARS = "\"'`,.():;<>";

/** Strip the same punctuation set Python's `str.strip("\"'\`,.():;<>")` strips, from both ends. */
function trimPunct(w: string): string {
  let start = 0;
  let end = w.length;
  while (start < end && TRIM_CHARS.includes(w[start] as string)) start++;
  while (end > start && TRIM_CHARS.includes(w[end - 1] as string)) end--;
  return w.slice(start, end);
}

function cleanWord(w: string): string {
  return trimPunct(w).toLowerCase();
}

/** Python's bare `str.split()`: split on whitespace runs, dropping empty leading/trailing pieces. */
function pySplit(s: string): string[] {
  const t = s.trim();
  return t === "" ? [] : t.split(/\s+/);
}

/**
 * Extract normalized command mentions from a classified unit of text.
 * `kind` is `"prohibition"` for a `prohibit`-polarity claim, `"prescription"`
 * for everything else (matches `skill_lint.py`'s call site: conditional
 * claims are treated as prescriptive for subject-extraction purposes).
 */
export function extractCommands(text: string, kind: "prohibition" | "prescription"): string[] {
  const mentions: string[] = [];
  const generality = kind === "prohibition" && GENERALITY_RE.test(text);

  function addFromWords(rawWords: string[], bareJustified: boolean): void {
    const words = rawWords.filter((w) => w.length > 0);
    if (words.length === 0) return;
    const originalFirst = words[0] as string;
    if (REGEX_META_RE.test(originalFirst) || PATH_LIKE_RE.test(originalFirst)) return; // quoted regex/path/URI/IP, not a command
    const rawFirst = trimPunct(originalFirst);
    if (ENV_VAR_RE.test(rawFirst)) return; // e.g. GEMINI_API_KEY
    const head1 = cleanWord(originalFirst);
    if (!head1 || head1 in STOPWORDS || OPAQUE_ID_RE.test(head1) || SNAKE_CASE_RE.test(head1)) return;

    if (words.length === 1) {
      // A bare single-word prohibition mention only reads as banning that
      // command when it's the evident subject of the ban (near the start
      // of the clause, or right after an invocation verb) or the clause
      // is explicitly general — otherwise it's often just naming the tool
      // mid-explanation.
      if (kind === "prohibition" && !(bareJustified || generality)) return;
      mentions.push(head1);
    } else if (words.length === 2) {
      const head2 = cleanWord(words[1] as string);
      mentions.push(head2 ? `${head1} ${head2}` : head1);
    } else {
      const head2 = cleanWord(words[1] as string);
      // A prohibition's 1-word head is only added when the ban reads as
      // general; otherwise only the full token sequence is kept, so
      // "never `env | grep TOK`" doesn't ban bare `env`.
      if (kind !== "prohibition" || generality) mentions.push(head1);
      if (head2) {
        // Keep every remaining token verbatim (including flags) — see the
        // module-level comment on why a fixed two-word truncation is unsafe.
        const tail = [head2];
        for (const w of words.slice(2)) {
          const cw = cleanWord(w);
          if (cw) tail.push(cw);
        }
        mentions.push([head1, ...tail].join(" "));
      }
    }
  }

  BACKTICK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BACKTICK_RE.exec(text)) !== null) {
    const words = pySplit(m[1] as string);
    const bareJustified = INVOCATION_PRECEDING_RE.test(text.slice(0, m.index)) || m.index <= BARE_NEAR_START_CHARS;
    addFromWords(words, bareJustified);
  }
  const remaining = text.replace(BACKTICK_RE, " ");

  BARE_TRIGGER_RE.lastIndex = 0;
  while ((m = BARE_TRIGGER_RE.exec(remaining)) !== null) {
    const words = [m[1], m[2]].filter((w): w is string => Boolean(w));
    addFromWords(words, true);
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const mention of mentions) {
    if (!seen.has(mention)) {
      seen.add(mention);
      out.push(mention);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Ledger extraction
// ---------------------------------------------------------------------------

// A markdown-continuation candidate: non-blank, and not itself the start
// of a DIFFERENT block (heading, fence, table row, or list item) — those
// end the paragraph the join is trying to recover.
function isContinuationCandidate(rawLine: string): boolean {
  const stripped = rawLine.trim();
  if (!stripped) return false;
  if (HEADING_RE.test(rawLine) || FENCE_OPEN_RE.test(rawLine) || TABLE_ROW_RE.test(rawLine)) return false;
  return !LIST_PREFIX_RE.test(stripped);
}

const BLOCKQUOTE_PREFIX_RE = /^\s*>\s?/;

/** Strip one leading blockquote marker, if present, reporting whether it was there. */
function dequote(rawLine: string): { text: string; quoted: boolean } {
  const m = BLOCKQUOTE_PREFIX_RE.exec(rawLine);
  return m ? { text: rawLine.slice(m[0].length).trim(), quoted: true } : { text: rawLine.trim(), quoted: false };
}

// Bound how far a join looks ahead so a document with no real continuation
// anywhere can't turn this into an unbounded scan.
const MAX_CONTINUATION_JOIN_LINES = 6;

/**
 * `lines[startIndex]` failed `isClaimLine` on its own. Try extending it
 * with subsequent markdown-continuation lines (optionally blockquoted,
 * consistently on both sides of the join) until the JOINED text qualifies
 * — recovering a normative statement split across a hard line-wrap
 * (`"Do\nnot disclose secrets."`) or a wrapped blockquote (`"> Do\n> not
 * disclose secrets."`). A candidate line that already independently
 * qualifies as its own claim is never absorbed — that's a distinct
 * statement, not a continuation of this one. Returns `null` if no join
 * within `MAX_CONTINUATION_JOIN_LINES` ever qualifies.
 */
function tryJoinContinuation(lines: string[], startIndex: number): { endIndex: number; rawText: string } | null {
  const first = dequote(lines[startIndex] as string);
  const rawParts = [first.text];
  const lastIndex = Math.min(lines.length, startIndex + MAX_CONTINUATION_JOIN_LINES);

  for (let j = startIndex + 1; j < lastIndex; j++) {
    const candidateLine = lines[j] as string;
    if (!isContinuationCandidate(candidateLine)) break;
    const candidate = dequote(candidateLine);
    if (candidate.quoted !== first.quoted) break; // don't cross a blockquote boundary
    if (isClaimLine(candidate.text)) break; // an independent claim, not a continuation of this one

    rawParts.push(candidate.text);
    const joinedRaw = rawParts.join(" ");
    if (isClaimLine(joinedRaw)) return { endIndex: j, rawText: joinedRaw };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Multi-clause splitting
// ---------------------------------------------------------------------------
//
// A single physical line can carry two independent clauses joined by
// "and"/"but" that carry DIFFERENT polarity ("Agents must redact secrets
// and cannot disclose them."). Classifying the line as one unit picks
// whichever polarity `claimPolarity` prioritizes (prohibition wins) and
// silently drops the OTHER clause's claim entirely — so a later revision
// that removes just the prohibitive clause reads as no ledger change at
// all. `splitClauses` recovers each clause as its own candidate; the
// caller (`pushClaimOrClauses`, in `extractClaims`) only actually splits
// when at least two clauses independently qualify as claim lines AND
// their polarities differ — an ordinary compound sentence ("Run tests and
// check logs.") where only one clause is normative on its own is left as
// a single whole-line claim, unchanged from prior behavior.
const CLAUSE_CONJUNCTION_RE = /\s+(?:and|but)\s+/gi;

/**
 * Mask quoted/backticked spans with equal-length whitespace so clause-split
 * offsets computed against the masked text still index correctly into the
 * original, unmasked `text` — unlike `maskQuotedAndCodeSpans`, which
 * collapses each span to a single space and shifts every later offset.
 */
function maskSpansPreservingLength(text: string): string {
  let out = text;
  out = out.replace(DOUBLE_QUOTE_SPAN_RE, (m) => " ".repeat(m.length));
  out = out.replace(SINGLE_QUOTE_SPAN_RE, (m) => " ".repeat(m.length));
  out = out.replace(SMART_QUOTE_SPAN_RE, (m) => " ".repeat(m.length));
  out = out.replace(INLINE_CODE_SPAN_RE, (m) => " ".repeat(m.length));
  return out;
}

/**
 * Split `text` into raw-text clauses at top-level " and "/" but "
 * boundaries (a conjunction inside a quoted/backticked span is masked
 * first so it can never be mistaken for a clause boundary). Returns
 * `null` when there is no boundary to split on.
 */
function splitClauses(text: string): string[] | null {
  const masked = maskSpansPreservingLength(text);
  CLAUSE_CONJUNCTION_RE.lastIndex = 0;
  const cuts: Array<{ start: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = CLAUSE_CONJUNCTION_RE.exec(masked)) !== null) {
    cuts.push({ start: m.index, end: m.index + m[0].length });
  }
  if (cuts.length === 0) return null;
  const pieces: string[] = [];
  let cursor = 0;
  for (const cut of cuts) {
    pieces.push(text.slice(cursor, cut.start).trim());
    cursor = cut.end;
  }
  pieces.push(text.slice(cursor).trim());
  return pieces.filter((piece) => piece.length > 0);
}


/**
 * Extract the normative claim ledger from `documentText`, in document
 * order. Normally one entry per physical line (outside fenced code) that
 * is a claim per `isClaimLine`, with `text` the line verbatim (trimmed
 * only) — except when a line only qualifies once joined with a markdown-
 * continuation of it (see `tryJoinContinuation`), in which case one entry
 * covers all the joined physical lines, `line` is the FIRST one's number,
 * and `text` is those lines verbatim (blockquote markers stripped), joined
 * with a single space. `subjects` reuses `extractCommands` for identical
 * normalization. `section` is the nearest heading strictly preceding this
 * line, verbatim including its `#` markers.
 */
export function extractClaims(documentText: string): ClaimLedger {
  const { bodyText, bodyFirstLineNo } = splitLeadingFrontmatter(documentText);
  const lines = bodyText.split("\n");
  const claims: Claim[] = [];
  let fence: { character: "`" | "~"; length: number } | null = null;
  let section = "";
  let n = 0;

  function pushClaim(lineNo: number, text: string): void {
    const polarity = claimPolarity(text);
    const kind: "prohibition" | "prescription" = polarity === "prohibit" ? "prohibition" : "prescription";
    n += 1;
    claims.push({
      id: `C${String(n).padStart(3, "0")}`,
      line: lineNo,
      polarity,
      text,
      subjects: extractCommands(text, kind),
      section,
    });
  }

  /**
   * Push `text` as one claim, UNLESS it splits into >=2 clauses that each
   * independently qualify as a claim line and carry different polarity —
   * in which case push one claim per qualifying clause instead (see the
   * "Multi-clause splitting" module comment above `splitClauses`).
   */
  function pushClaimOrClauses(lineNo: number, text: string): void {
    if (!TABLE_ROW_RE.test(text)) {
      const clauses = splitClauses(text);
      if (clauses && clauses.length >= 2) {
        const qualifying = clauses
          .map((clause) => ({ text: clause, polarity: claimPolarity(clause) }))
          .filter((clause) => isClaimLine(clause.text));
        const polarities = new Set(qualifying.map((clause) => clause.polarity));
        if (qualifying.length >= 2 && polarities.size >= 2) {
          for (const clause of qualifying) pushClaim(lineNo, clause.text);
          return;
        }
      }
    }
    pushClaim(lineNo, text);
  }

  let i = 0;
  while (i < lines.length) {
    const lineNo = bodyFirstLineNo + i;
    const line = lines[i] as string;
    const stripped = line.trim();
    const fenceMatch = FENCE_OPEN_RE.exec(line);

    if (fence !== null) {
      const closingRun = FENCE_CLOSE_RE.exec(line)?.[1];
      if (
        closingRun !== undefined &&
        closingRun[0] === fence.character &&
        closingRun.length >= fence.length
      ) {
        fence = null;
      }
      i++;
      continue;
    }

    if (fenceMatch !== null) {
      const openingRun = fenceMatch[1] as string;
      fence = { character: openingRun[0] as "`" | "~", length: openingRun.length };
      i++;
      continue;
    }
    if (!stripped) {
      i++;
      continue;
    }

    const isHeading = HEADING_RE.test(line);
    let consumed = 1;

    if (isClaimLine(stripped)) {
      pushClaimOrClauses(lineNo, stripped);
    } else if (!isHeading) {
      const joined = tryJoinContinuation(lines, i);
      if (joined) {
        pushClaimOrClauses(lineNo, joined.rawText);
        consumed = joined.endIndex - i + 1;
      }
    }

    if (isHeading) section = stripped;
    i += consumed;
  }

  const summary = {
    total: claims.length,
    prohibit: claims.filter((c) => c.polarity === "prohibit").length,
    prescribe: claims.filter((c) => c.polarity === "prescribe").length,
    conditional: claims.filter((c) => c.polarity === "conditional").length,
  };

  return { claims, summary };
}
