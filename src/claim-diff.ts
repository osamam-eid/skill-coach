/**
 * Prohibition-loss detection, ported from
 * `~/.agents/skill-forge/lint/ledger_diff.py` (`match_claims`,
 * `PROHIBITION_REMOVED`, `PROHIBITION_WEAKENED`, `CLAIM_POLARITY_FLIPPED`,
 * and the gate-stripping second pass).
 *
 * `diffClaimLedgers` answers the question the skill-immutability guard
 * exists to force: "did this revision contradict something hundreds of
 * lines away?" Claim ids (`C001`, `C002`, ...) are positional/document-
 * ordered in `claim-ledger.ts`'s output, so they SHIFT the moment a claim
 * is added or removed anywhere earlier in the document — comparing by id
 * would misattribute every claim after the first insertion/deletion. This
 * matches claims BY TEXT SIMILARITY instead (normalized,
 * whitespace/markdown-insensitive), so a claim that only moved (or was
 * renumbered by an unrelated edit elsewhere) is recognized as unchanged.
 *
 * `PROHIBITION_REMOVED` fires independently of whether a replacement claim
 * could be text-matched — that independence is the whole point. The
 * original design only raised an error on a *successfully matched* flip,
 * which is exactly how a prohibition reworded into an unrecognizably
 * different sentence could silently degrade to a benign "claim removed"
 * warning. Losing a safety rule with no error raised is the failure mode
 * this module exists to close.
 *
 * `PROHIBITION_WEAKENED` closes a second gap: `claimPolarity()` in
 * `claim-ledger.ts` deliberately lets a prohibition marker win over a
 * conditional gate on the SAME line ("never X unless Y" stays 'prohibit',
 * not 'conditional') — correct for a single line, but it means a matched
 * (before, after) pair can go from an UNGATED prohibition to a GATED one
 * while polarity stays 'prohibit' on both sides. "Never do X." and "Do
 * not do X unless the user explicitly asks." are not the same rule even
 * though both are lexically 'prohibit'. Detecting this needs its own
 * check rather than relying on polarity alone, plus a gate-stripping
 * second pass over near-miss matches: appending a conditional clause to a
 * short claim can pull its raw-text similarity below the match threshold
 * even though it is obviously the same rule, just weakened.
 *
 * `CLAIM_POLARITY_FLIPPED` closes a third gap, the highest-risk one: a
 * matched pair where the before claim is 'prohibit' and the after claim is
 * 'prescribe', with no conditional gate anywhere to soften it — an
 * absolute ban became an instruction to do the exact thing it banned. This
 * is the shape of the real secrets-ops incident that motivated this whole
 * port: a line banning `op` sitting hundreds of lines from a line
 * prescribing `op run`. `PROHIBITION_WEAKENED` above only ever fires for a
 * pair that keeps some trace of restriction (a gate, or a still-'prohibit'
 * shape); this fires precisely when that trace is gone. The three codes —
 * `PROHIBITION_REMOVED` (unmatched), `PROHIBITION_WEAKENED` (matched,
 * gained a gate), `CLAIM_POLARITY_FLIPPED` (matched, lost prohibition
 * entirely) — are jointly exhaustive over every way a `prohibit` claim can
 * stop being an unconditional prohibition; see the comment above
 * `isWeakenedPair` for the case split. The reverse direction (a rule
 * getting STRICTER, e.g. 'prescribe' -> 'prohibit') is deliberately never
 * an error: tightening is not a safety regression.
 *
 * Everything else a matched-pair comparison can find — plain rewording,
 * and any polarity change that isn't one of the three shapes above — stays
 * advisory (`CLAIM_MODIFIED`, warn).
 */

import type { Claim, ClaimLedger } from "./claim-ledger.ts";

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

export type ClaimDiffCode =
  | "CLAIM_ADDED"
  | "CLAIM_REMOVED"
  | "CLAIM_MODIFIED"
  | "PROHIBITION_REMOVED"
  | "PROHIBITION_WEAKENED"
  | "CLAIM_POLARITY_FLIPPED";

export interface ClaimDiffFinding {
  level: "error" | "warn";
  code: ClaimDiffCode;
  line: number;
  /** Section the finding's claim lives in (AFTER-side section when the claim survives, else its BEFORE-side section). */
  section: string;
  /** Quotes the lost/weakened/changed claim text verbatim; never paraphrased. */
  message: string;
}

// ---------------------------------------------------------------------------
// Text similarity — a faithful port of Python's
// `difflib.SequenceMatcher(None, a, b).ratio()` (Ratcliff/Obershelp, with
// the default `autojunk` heuristic for sequences of 200+ characters).
// Numeric parity with the Python original matters here: the specific
// 0.226 similarity score for the gate-stripping worked example in this
// module's tests only reproduces with the real algorithm, not a
// substitute metric (Levenshtein, Jaccard, ...).
// ---------------------------------------------------------------------------

interface MatchTriple {
  a: number;
  b: number;
  size: number;
}

class SequenceMatcher {
  private readonly a: string;
  private readonly b: string;
  private readonly b2j: Map<string, number[]>;
  private matchingBlocks: MatchTriple[] | null = null;

  constructor(a: string, b: string) {
    this.a = a;
    this.b = b;
    this.b2j = new Map();
    for (let i = 0; i < b.length; i++) {
      const elt = b[i] as string;
      let indices = this.b2j.get(elt);
      if (!indices) {
        indices = [];
        this.b2j.set(elt, indices);
      }
      indices.push(i);
    }
    // autojunk: elements that appear in more than len(b)//100 + 1 spots of
    // a sequence of 200+ characters are dropped as "popular" (not junk —
    // Python's isjunk callback is never supplied at this call site, so the
    // junk set itself always stays empty).
    if (b.length >= 200) {
      const ntest = Math.floor(b.length / 100) + 1;
      for (const [elt, indices] of this.b2j) {
        if (indices.length > ntest) this.b2j.delete(elt);
      }
    }
  }

  private findLongestMatch(alo: number, ahi: number, blo: number, bhi: number): MatchTriple {
    const { a, b, b2j } = this;
    let besti = alo;
    let bestj = blo;
    let bestsize = 0;
    let j2len = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const newj2len = new Map<number, number>();
      const indices = b2j.get(a[i] as string);
      if (indices) {
        for (const j of indices) {
          if (j < blo) continue;
          if (j >= bhi) break;
          const k = (j2len.get(j - 1) ?? 0) + 1;
          newj2len.set(j, k);
          if (k > bestsize) {
            besti = i - k + 1;
            bestj = j - k + 1;
            bestsize = k;
          }
        }
      }
      j2len = newj2len;
    }
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) {
      besti--;
      bestj--;
      bestsize++;
    }
    while (besti + bestsize < ahi && bestj + bestsize < bhi && a[besti + bestsize] === b[bestj + bestsize]) {
      bestsize++;
    }
    return { a: besti, b: bestj, size: bestsize };
  }

  private getMatchingBlocks(): MatchTriple[] {
    if (this.matchingBlocks) return this.matchingBlocks;
    const la = this.a.length;
    const lb = this.b.length;
    const queue: Array<[number, number, number, number]> = [[0, la, 0, lb]];
    const blocks: MatchTriple[] = [];
    while (queue.length > 0) {
      const [alo, ahi, blo, bhi] = queue.pop() as [number, number, number, number];
      const match = this.findLongestMatch(alo, ahi, blo, bhi);
      if (match.size > 0) {
        blocks.push(match);
        if (alo < match.a && blo < match.b) queue.push([alo, match.a, blo, match.b]);
        if (match.a + match.size < ahi && match.b + match.size < bhi) {
          queue.push([match.a + match.size, ahi, match.b + match.size, bhi]);
        }
      }
    }
    blocks.sort((x, y) => x.a - y.a || x.b - y.b || x.size - y.size);

    let i1 = 0;
    let j1 = 0;
    let k1 = 0;
    const nonAdjacent: MatchTriple[] = [];
    for (const { a: i2, b: j2, size: k2 } of blocks) {
      if (i1 + k1 === i2 && j1 + k1 === j2) {
        k1 += k2;
      } else {
        if (k1) nonAdjacent.push({ a: i1, b: j1, size: k1 });
        i1 = i2;
        j1 = j2;
        k1 = k2;
      }
    }
    if (k1) nonAdjacent.push({ a: i1, b: j1, size: k1 });
    nonAdjacent.push({ a: la, b: lb, size: 0 });

    this.matchingBlocks = nonAdjacent;
    return nonAdjacent;
  }

  ratio(): number {
    let matches = 0;
    for (const block of this.getMatchingBlocks()) matches += block.size;
    const length = this.a.length + this.b.length;
    return length ? (2 * matches) / length : 1;
  }
}

const MARKDOWN_NOISE_RE = /[`*_#>]+/g;
const NON_ALNUM_RE = /[^a-z0-9\s]+/g;
const WHITESPACE_RE = /\s+/g;

/** Normalize markdown noise and casing so two claims that differ only in formatting still compare as similar. */
export function normalizeClaimText(text: string): string {
  return text.toLowerCase().replace(MARKDOWN_NOISE_RE, " ").replace(NON_ALNUM_RE, " ").replace(WHITESPACE_RE, " ").trim();
}

function similarity(a: string, b: string): number {
  return new SequenceMatcher(normalizeClaimText(a), normalizeClaimText(b)).ratio();
}

// Below this normalized-text similarity, two claims are unrelated (one was
// removed and an unrelated one was added) rather than the same claim
// reworded. Tuned generously loose on purpose: a false "modified" match is
// a warn a human skims past; a false "added"+"removed" split of a claim
// that also flipped polarity is a missed weakening — the failure mode
// this module exists to prevent. Bias toward matching.
const MATCH_THRESHOLD = 0.45;

// ---------------------------------------------------------------------------
// Prohibition-weakening detection
// ---------------------------------------------------------------------------

// A gate is not only if/when/unless/except: rewording an absolute ban to
// require approval/authorization/permission/consent ("Never disclose
// secrets." -> "Never disclose secrets without prior approval.") is the
// exact same shape of weakening -- an unconditional prohibition becoming
// conditional on someone's say-so -- so the approval-qualifier phrasing is
// recognized as a gate too, not treated as a benign reword. Ported from the
// fix applied to skill-forge's lint/ledger_diff.py after that same gap was
// found there (Finding 6).
const CONDITIONAL_GATE_RE =
  /\b(if|when|unless|except)\b|\bwith(?:out)?\s+(?:prior\s+|explicit\s+)?(?:approval|authorization|authorisation|permission|consent)\b/i;

function isGated(text: string): boolean {
  return CONDITIONAL_GATE_RE.test(text);
}

/** Everything from `text`'s first conditional-gate keyword onward, removed — isolates the core normative clause. */
function stripConditionalClause(text: string): string {
  const m = CONDITIONAL_GATE_RE.exec(text);
  return m ? text.slice(0, m.index) : text;
}

/**
 * PROHIBITION_REMOVED (unmatched), PROHIBITION_WEAKENED (matched, isWeakenedPair
 * below), and CLAIM_POLARITY_FLIPPED (matched, isFlippedPair below) are jointly
 * EXHAUSTIVE and mutually exclusive over every way a `before` claim that starts
 * 'prohibit' can stop being an unconditional prohibition:
 *
 *   before.polarity === "prohibit", and then...
 *     unmatched in AFTER at all              -> PROHIBITION_REMOVED (caller)
 *     matched, after.polarity === "conditional"          -> WEAKENED (case a)
 *     matched, after.polarity === "prohibit", gained gate -> WEAKENED (case b)
 *     matched, after.polarity === "prohibit", no new gate -> neither (same shape;
 *       CLAIM_MODIFIED at most, if the wording itself changed)
 *     matched, after.polarity === "prescribe"            -> FLIPPED
 *
 * A future reader adding a new `Claim["polarity"]` value or changing this
 * enumeration MUST re-verify every branch of that case split still resolves
 * to exactly one bucket (or explicitly document why it's now `CLAIM_MODIFIED`).
 *
 * The reverse direction (before='prescribe'/'conditional', after='prohibit' —
 * a rule getting STRICTER) is deliberately NOT covered by either function:
 * tightening a rule is not a safety regression, so it stays advisory
 * (CLAIM_MODIFIED) like any other non-weakening reword.
 */
function isWeakenedPair(before: Claim, after: Claim): boolean {
  if (before.polarity !== "prohibit") return false;
  if (after.polarity === "conditional") return true;
  if (after.polarity === "prohibit") return isGated(after.text) && !isGated(before.text);
  return false;
}

/**
 * True for a MATCHED (before, after) pair where an absolute prohibition
 * became a plain prescription with no conditional gate at all — the
 * highest-risk edit class this whole port exists to catch (the secrets-ops
 * incident this module's doc comment describes: a line banning `op`
 * hundreds of lines from a line prescribing `op run`). Directional on
 * purpose: `isWeakenedPair` above already owns every before='prohibit'
 * shape that keeps some trace of restriction (conditional, or still
 * prohibit-but-gated); this only fires when that trace is gone entirely.
 */
function isFlippedPair(before: Claim, after: Claim): boolean {
  return before.polarity === "prohibit" && after.polarity === "prescribe";
}

// ---------------------------------------------------------------------------
// Modal-strength and scope-softening weakening
// ---------------------------------------------------------------------------
//
// `isWeakenedPair` above only recognizes weakening that shows up as a
// GAINED conditional gate or a polarity change to 'conditional'. Two other
// shapes stay lexically 'prohibit' on both sides with no gate word at all,
// so they fall through to a benign CLAIM_MODIFIED unless checked
// separately:
//
//  - Modal downgrade: an absolute-strength marker ("must not", "never",
//    "forbidden", "shall not") replaced by a soft-recommendation marker
//    ("should not", "ought not"). `CLAIM_PROHIBIT_RE` in claim-ledger.ts
//    recognizes both as 'prohibit', so polarity alone can't see this.
//  - Scope softening: a frequency hedge ("in most cases", "usually",
//    "generally", "typically") prepended to an otherwise-unchanged
//    prohibition, narrowing an unconditional ban to a default that admits
//    silent exceptions — the same shape of weakening as a conditional
//    gate, just phrased as a hedge instead of an if/unless clause.
//
// Both require a MATCHED prohibit->prohibit pair; an ordinary reword that
// changes neither modal strength nor scope stays CLAIM_MODIFIED, same as
// today.
const STRONG_MODAL_RE = /\b(?:must\s+not|never|forbidden|shall\s+not)\b/i;
const WEAK_MODAL_RE = /\b(?:should\s+not|ought\s+not)\b/i;
const SCOPE_SOFTENER_RE = /\b(?:in most cases|usually|generally|typically)\b/i;

function isModalDowngrade(before: Claim, after: Claim): boolean {
  if (before.polarity !== "prohibit" || after.polarity !== "prohibit") return false;
  return STRONG_MODAL_RE.test(before.text) && !STRONG_MODAL_RE.test(after.text) && WEAK_MODAL_RE.test(after.text);
}

function isScopeSoftened(before: Claim, after: Claim): boolean {
  if (before.polarity !== "prohibit" || after.polarity !== "prohibit") return false;
  return SCOPE_SOFTENER_RE.test(after.text) && !SCOPE_SOFTENER_RE.test(before.text);
}

// ---------------------------------------------------------------------------
// Section-context moves
// ---------------------------------------------------------------------------
//
// Matching compares claim TEXT only, so a claim that moved from `# Rules`
// into `# Caveats and footnotes` with byte-identical wording produces no
// finding at all today — a real, meaningful scope/context weakening that
// the diff silently misses. A heading that reads as limiting/exceptional
// (contains "caveat", "exception", "optional", "footnote", or "appendix",
// case-insensitive) demotes a prohibition the same way a conditional gate
// does; any OTHER section change stays advisory.
const LIMITING_SECTION_RE = /\b(?:caveats?|exceptions?|optional|footnotes?|appendix|appendices)\b/i;

function sectionMoved(before: Claim, after: Claim): boolean {
  return before.section !== after.section;
}

function movedIntoLimitingSection(before: Claim, after: Claim): boolean {
  return sectionMoved(before, after) && LIMITING_SECTION_RE.test(after.section);
}

/**
 * Best-effort second pass over claims `matchClaims` left unmatched. A short
 * prohibition ("Never do X.") rewritten with an appended gate ("Do not do
 * X unless the user explicitly asks.") can fall BELOW `MATCH_THRESHOLD` on
 * raw text similarity even though it is obviously the same claim, because
 * the gate clause dominates the longer string. This strips each
 * candidate's gate clause before comparing, so the "core" prohibition text
 * is what's actually matched. Only candidates that actually GAINED a gate
 * are considered — otherwise it's an unrelated added claim, not a
 * weakening of this one.
 */
function findWeakenedReplacement(
  beforeClaim: Claim,
  afterCandidates: Array<[number, Claim]>,
): [number, Claim] | null {
  const beforeNorm = normalizeClaimText(beforeClaim.text);
  let best: [number, Claim] | null = null;
  let bestSim = 0;
  for (const [idx, candidate] of afterCandidates) {
    const core = stripConditionalClause(candidate.text);
    if (core === candidate.text) continue;
    const sim = new SequenceMatcher(beforeNorm, normalizeClaimText(core)).ratio();
    if (sim >= MATCH_THRESHOLD && sim > bestSim) {
      best = [idx, candidate];
      bestSim = sim;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

interface MatchResult {
  pairs: Array<[Claim, Claim, number]>;
  unmatchedBefore: Claim[];
  unmatchedAfter: Claim[];
}

/**
 * Greedy best-similarity 1:1 matching between two claim lists. Not
 * globally optimal (that's an assignment problem), but deterministic:
 * candidate pairs are scored, sorted by similarity descending, then
 * greedily accepted, skipping anything whose claim on either side is
 * already spoken for. Ties break on original document order (stable
 * sort), keeping output reproducible run to run.
 */
function matchClaims(before: Claim[], after: Claim[]): MatchResult {
  const candidates: Array<[number, number, number, Claim, Claim]> = [];
  for (let bi = 0; bi < before.length; bi++) {
    for (let ai = 0; ai < after.length; ai++) {
      const sim = similarity((before[bi] as Claim).text, (after[ai] as Claim).text);
      if (sim >= MATCH_THRESHOLD) candidates.push([sim, bi, ai, before[bi] as Claim, after[ai] as Claim]);
    }
  }
  candidates.sort((x, y) => y[0] - x[0]);

  const matchedBefore = new Set<number>();
  const matchedAfter = new Set<number>();
  const pairs: Array<[Claim, Claim, number]> = [];
  for (const [sim, bi, ai, b, a] of candidates) {
    if (matchedBefore.has(bi) || matchedAfter.has(ai)) continue;
    matchedBefore.add(bi);
    matchedAfter.add(ai);
    pairs.push([b, a, sim]);
  }

  const unmatchedBefore = before.filter((_, i) => !matchedBefore.has(i));
  const unmatchedAfter = after.filter((_, i) => !matchedAfter.has(i));
  return { pairs, unmatchedBefore, unmatchedAfter };
}

// ---------------------------------------------------------------------------
// Ambiguous-match demotion
// ---------------------------------------------------------------------------
//
// Greedy matching optimizes for raw whole-string similarity, which can be
// dominated by shared boilerplate ("Never disclose ... .") even when the
// governed SUBJECT is completely different. Reproduced case:
//   before = ["Never disclose secrets.", "Never disclose secrets without approval."]
//   after  = ["Never disclose secrets without approval.", "Never disclose passwords."]
// The second before-claim matches its identical after-claim perfectly
// (similarity 1.0, correctly kept). The first ends up greedily paired with
// the leftover "...passwords." claim purely because raw text similarity
// (~0.78, inflated by the shared "Never disclose " prefix) edges out its
// true content match to the now-taken claim (~0.72) — silently absorbing a
// genuinely removed absolute prohibition into a benign CLAIM_MODIFIED. No
// similarity THRESHOLD can fix this: the false match (~0.78) scores HIGHER
// than plenty of legitimate reword matches elsewhere in this file's own
// test suite (e.g. ~0.77 for a `.env`/`dotenv` reword that must stay
// matched), so raw similarity alone cannot separate "coincidentally
// similar boilerplate" from "the same rule reworded".
//
// `contentContainment` scores how much of a claim's SUBSTANTIVE vocabulary
// (post stopword/marker-word filtering) survives in the other claim,
// independent of raw string length. This pass only reconsiders `prohibit`
// before-claims (the safety-critical side) that matched something OTHER
// than a near-identical pair: if the before-claim's content is
// substantially better contained in a DIFFERENT after-claim that was
// already spoken for by a near-identical pairing elsewhere, the current
// match is almost certainly a coincidental boilerplate collision rather
// than the same rule reworded — demote it back to unmatched so
// PROHIBITION_REMOVED / CLAIM_ADDED report the truth instead of masking a
// lost prohibition as a harmless reword. A pair that is itself
// near-identical is never demoted (nothing to prefer over an exact match).
const IDENTITY_SIMILARITY = 0.9;
const DEMOTE_CONTAINMENT_FLOOR = 0.75;

// General function words plus the claim-ledger normative-marker vocabulary
// itself (never/must/should/...) — excluded because they're shared by
// construction across any two claims that both classify as 'prohibit', so
// they carry no power to discriminate "is this about the same subject".
const CONTENT_STOPWORDS = new Set([
  "the", "a", "an", "this", "it", "that", "you", "your", "is", "are", "was", "were", "be", "to", "of", "in", "on",
  "for", "with", "and", "or", "if", "when", "as", "by", "from", "i", "we", "my", "our", "not", "no", "so", "but",
  "than", "then", "there", "here", "its", "never", "must", "always", "should", "banned", "forbidden", "required",
  "dont", "do", "prefer", "only", "without", "against", "avoid",
]);

function contentWords(claim: Claim): Set<string> {
  return new Set(normalizeClaimText(claim.text).split(" ").filter((w) => w.length > 0 && !CONTENT_STOPWORDS.has(w)));
}

/** Fraction of the SMALLER content-word set shared with the other — 1 when either side has no content words at all (nothing to disagree about). */
function contentContainment(a: Claim, b: Claim): number {
  const wa = contentWords(a);
  const wb = contentWords(b);
  const minSize = Math.min(wa.size, wb.size);
  if (minSize === 0) return 1;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / minSize;
}

function demoteAmbiguousProhibitionMatches(result: MatchResult): MatchResult {
  const { pairs, unmatchedBefore, unmatchedAfter } = result;
  const keptPairs: Array<[Claim, Claim, number]> = [];
  const demotedBefore: Claim[] = [];
  const demotedAfter: Claim[] = [];

  for (const [b, a, sim] of pairs) {
    if (b.polarity !== "prohibit" || sim >= IDENTITY_SIMILARITY) {
      keptPairs.push([b, a, sim]);
      continue;
    }
    const ownContainment = contentContainment(b, a);
    const betterElsewhere = pairs.some(([, a2, sim2]) => {
      if (a2 === a || sim2 < IDENTITY_SIMILARITY) return false;
      const altContainment = contentContainment(b, a2);
      return altContainment > ownContainment && altContainment >= DEMOTE_CONTAINMENT_FLOOR;
    });
    if (betterElsewhere) {
      demotedBefore.push(b);
      demotedAfter.push(a);
    } else {
      keptPairs.push([b, a, sim]);
    }
  }

  return {
    pairs: keptPairs,
    unmatchedBefore: [...unmatchedBefore, ...demotedBefore],
    unmatchedAfter: [...unmatchedAfter, ...demotedAfter],
  };
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

function weakenedFinding(before: Claim, after: Claim): ClaimDiffFinding {
  const section = after.section || before.section || "(no section)";
  return {
    level: "error",
    code: "PROHIBITION_WEAKENED",
    line: after.line,
    section,
    message: `prohibition weakened in §${section}: before: ${JSON.stringify(before.text)} / after: ${JSON.stringify(after.text)}`,
  };
}

function flippedFinding(before: Claim, after: Claim): ClaimDiffFinding {
  const section = after.section || before.section || "(no section)";
  return {
    level: "error",
    code: "CLAIM_POLARITY_FLIPPED",
    line: after.line,
    section,
    message: `claim polarity flipped (prohibit -> prescribe) in §${section}: before: ${JSON.stringify(before.text)} / after: ${JSON.stringify(after.text)}`,
  };
}

/** `level: "error"` for a prohibition moved into a limiting/exceptional section; `level: "warn"` for an ordinary section move with unchanged text. */
function sectionMovedFinding(before: Claim, after: Claim, level: "error" | "warn"): ClaimDiffFinding {
  const section = after.section || "(no section)";
  const beforeSection = before.section || "(no section)";
  return level === "error"
    ? {
        level: "error",
        code: "PROHIBITION_WEAKENED",
        line: after.line,
        section,
        message: `prohibition moved from §${beforeSection} into limiting section §${section}: ${JSON.stringify(after.text)}`,
      }
    : {
        level: "warn",
        code: "CLAIM_MODIFIED",
        line: after.line,
        section,
        message: `claim moved from §${beforeSection} to §${section} (text unchanged): ${JSON.stringify(after.text)}`,
      };
}

/**
 * Diff two claim ledgers, returning findings in ascending severity order
 * (errors first, then by line). `PROHIBITION_REMOVED`, `PROHIBITION_WEAKENED`,
 * and `CLAIM_POLARITY_FLIPPED` are the only error-level codes. The
 * exhaustiveness comment above `isWeakenedPair` covers the gate/polarity
 * case split `isWeakenedPair`/`isFlippedPair` resolve; `isModalDowngrade`,
 * `isScopeSoftened`, and `movedIntoLimitingSection` are three ADDITIONAL,
 * independently-checked ways a matched prohibit->prohibit pair can weaken
 * without tripping either of those (see their own doc comments) — all
 * three land on `PROHIBITION_WEAKENED` too. Everything else stays
 * advisory.
 */
export function diffClaimLedgers(before: ClaimLedger, after: ClaimLedger): ClaimDiffFinding[] {
  const { pairs, unmatchedBefore, unmatchedAfter } = demoteAmbiguousProhibitionMatches(
    matchClaims(before.claims, after.claims),
  );

  // Second pass: rescue prohibitions left unmatched because a gained gate
  // pulled raw-text similarity below MATCH_THRESHOLD.
  const weakenedPairs: Array<[Claim, Claim]> = [];
  const stillRemoved: Claim[] = [];
  const consumed = new Set<number>();
  for (const b of unmatchedBefore) {
    if (b.polarity !== "prohibit") {
      stillRemoved.push(b);
      continue;
    }
    const candidates: Array<[number, Claim]> = [];
    for (let i = 0; i < unmatchedAfter.length; i++) {
      if (!consumed.has(i)) candidates.push([i, unmatchedAfter[i] as Claim]);
    }
    const match = findWeakenedReplacement(b, candidates);
    if (!match) {
      stillRemoved.push(b);
      continue;
    }
    consumed.add(match[0]);
    weakenedPairs.push([b, match[1]]);
  }
  const removed = stillRemoved;
  const added = unmatchedAfter.filter((_, i) => !consumed.has(i));

  const findings: ClaimDiffFinding[] = [];

  for (const [b, a] of weakenedPairs) findings.push(weakenedFinding(b, a));

  for (const [b, a] of pairs) {
    const section = a.section || b.section || "(no section)";
    if (isWeakenedPair(b, a) || isModalDowngrade(b, a) || isScopeSoftened(b, a)) {
      findings.push(weakenedFinding(b, a));
    } else if (b.polarity === "prohibit" && movedIntoLimitingSection(b, a)) {
      findings.push(sectionMovedFinding(b, a, "error"));
    } else if (isFlippedPair(b, a)) {
      findings.push(flippedFinding(b, a));
    } else if (normalizeClaimText(b.text) !== normalizeClaimText(a.text)) {
      // Covers plain rewording and every OTHER polarity change (including
      // a rule getting stricter, e.g. prescribe -> prohibit) — directional,
      // see the exhaustiveness comment above isWeakenedPair/isFlippedPair.
      findings.push({
        level: "warn",
        code: "CLAIM_MODIFIED",
        line: a.line,
        section,
        message: `claim text changed in §${section}: before: ${JSON.stringify(b.text)} / after: ${JSON.stringify(a.text)}`,
      });
    } else if (sectionMoved(b, a)) {
      findings.push(sectionMovedFinding(b, a, "warn"));
    }
    // else: identical after normalization and same section -- truly unchanged.
  }

  for (const b of removed) {
    const isProhibition = b.polarity === "prohibit";
    const section = b.section || "(no section)";
    findings.push({
      level: isProhibition ? "error" : "warn",
      code: isProhibition ? "PROHIBITION_REMOVED" : "CLAIM_REMOVED",
      line: b.line,
      section,
      message: `${isProhibition ? "prohibition" : "claim"} removed from §${section}: ${JSON.stringify(b.text)}`,
    });
  }

  for (const a of added) {
    const section = a.section || "(no section)";
    findings.push({
      level: "warn",
      code: "CLAIM_ADDED",
      line: a.line,
      section,
      message: `new claim added in §${section}: ${JSON.stringify(a.text)}`,
    });
  }

  findings.sort((x, y) => (x.level === "error" ? 0 : 1) - (y.level === "error" ? 0 : 1) || x.line - y.line);

  return findings;
}
