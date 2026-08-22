/**
 * Deterministic, dependency-free lexical document-quality signals for a
 * skill's frontmatter description and body text.
 *
 * Ported from `~/.agents/skill-forge/lint/skill_lint.py`'s structural/bloat
 * checks (`BLOATED_SKILL`/`BLOAT_WARNING`, `OVER_CONSTRAINED`,
 * `SESSION_LOG_IN_BODY`, `DESCRIPTION_SUMMARIZES_WORKFLOW`) plus a lexical
 * intra-document contradiction lead over a supplied claim ledger. Every
 * function here is pure (no I/O, no exceptions, no randomness) and returns
 * a labeled signal — never a verdict. Like `portability-lint.ts` and
 * `secret-scan.ts`, nothing here throws: an empty/malformed input degrades
 * to "no signal", never an exception, so a caller (`skill-audit.ts`) can
 * always finish an audit row.
 *
 * Motivation (see the skill-forge audit that produced this port):
 * `skill-audit.ts` before this file had no size budget, no directive-
 * density measure, no session-log/accretion detector, and no intra-
 * document contradiction lead — "a large self-conflicting skill may
 * receive no finding if it has trigger text and no overlap/secret/
 * portability marker." These five signals close that gap.
 */

import type { ClaimLedger } from "./claim-ledger";

// ---------------------------------------------------------------------------
// Size budget — BLOATED_SKILL / BLOAT_WARNING equivalent
// ---------------------------------------------------------------------------

const DEFAULT_BUDGET_LINES = 500;
const DEFAULT_WARN_LINES = 300;

export interface SizeBudgetOptions {
  /** Hard ceiling; exceeding this is `level: "error"`. Default 500. */
  budgetLines?: number;
  /** Softer threshold; exceeding this (but not `budgetLines`) is `level: "warn"`. Default 300. */
  warnLines?: number;
}

export interface SizeBudgetResult {
  level: "error" | "warn" | null;
  lineCount: number;
  budgetLines: number;
  warnLines: number;
  detail: string;
}

/** Counts body lines against a configurable budget/warn ceiling. `bodyText` is the skill's body — frontmatter excluded, matching skill-forge's `n_body_lines` semantics exactly. */
export function computeSizeBudget(bodyText: string, options: SizeBudgetOptions = {}): SizeBudgetResult {
  const budgetLines = options.budgetLines ?? DEFAULT_BUDGET_LINES;
  const warnLines = options.warnLines ?? DEFAULT_WARN_LINES;
  const lineCount = bodyText.length === 0 ? 0 : bodyText.split("\n").length;

  if (lineCount > budgetLines) {
    return {
      level: "error",
      lineCount,
      budgetLines,
      warnLines,
      detail: `body is ${lineCount} lines (budget: ${budgetLines}) — split procedures into scripts/references and leave only judgment calls in prose`,
    };
  }
  if (lineCount > warnLines) {
    return {
      level: "warn",
      lineCount,
      budgetLines,
      warnLines,
      detail: `body is ${lineCount} lines (warn threshold: ${warnLines}, budget: ${budgetLines}) — trending toward bloat`,
    };
  }
  return { level: null, lineCount, budgetLines, warnLines, detail: `body is ${lineCount} lines, within budget (${budgetLines})` };
}

// ---------------------------------------------------------------------------
// Directive saturation — OVER_CONSTRAINED equivalent
// ---------------------------------------------------------------------------

const DEFAULT_DIRECTIVE_CEILING = 15;

// Whole-word, case-sensitive matches on the literal uppercase directive
// tokens only (MUST/NEVER/ALWAYS/BANNED/FORBIDDEN) — deliberately narrower
// than skill-forge's Python check (which also counts a leading-capitalized
// "Never"/"Must"): the assignment for this port specifies case-sensitive
// matching on the tokens as written, so an ordinary "you must configure
// this" sentence never contributes to the count, only the shouted
// directive form does. High directive density correlates with skills
// agents partially ignore; the fix is to hookify the invariant instead of
// adding another ALL-CAPS sentence.
const MUST_NOT_PATTERN = /\bMUST NOT\b/g;
const MUST_ALONE_PATTERN = /\bMUST\b(?!\s+NOT\b)/g;
const NEVER_PATTERN = /\bNEVER\b/g;
const ALWAYS_PATTERN = /\bALWAYS\b/g;
const BANNED_PATTERN = /\bBANNED\b/g;
const FORBIDDEN_PATTERN = /\bFORBIDDEN\b/g;

export interface DirectiveSaturationOptions {
  /** Above this count is a concern. Default 15. */
  ceiling?: number;
}

export interface DirectiveSaturationResult {
  count: number;
  ceiling: number;
  concern: boolean;
  detail: string;
}

function countMatches(pattern: RegExp, text: string): number {
  const matches = text.match(pattern);
  return matches === null ? 0 : matches.length;
}

/** Counts standalone MUST / MUST NOT / NEVER / ALWAYS / BANNED / FORBIDDEN tokens (whole word, case-sensitive) in `bodyText` against a configurable ceiling. */
export function computeDirectiveSaturation(bodyText: string, options: DirectiveSaturationOptions = {}): DirectiveSaturationResult {
  const ceiling = options.ceiling ?? DEFAULT_DIRECTIVE_CEILING;
  const count =
    countMatches(MUST_NOT_PATTERN, bodyText) +
    countMatches(MUST_ALONE_PATTERN, bodyText) +
    countMatches(NEVER_PATTERN, bodyText) +
    countMatches(ALWAYS_PATTERN, bodyText) +
    countMatches(BANNED_PATTERN, bodyText) +
    countMatches(FORBIDDEN_PATTERN, bodyText);
  const concern = count > ceiling;

  return {
    count,
    ceiling,
    concern,
    detail: concern
      ? `${count} directive tokens (MUST/MUST NOT/NEVER/ALWAYS/BANNED/FORBIDDEN) found (budget: ${ceiling}) — high directive density correlates with skills agents partially ignore; hookify invariants instead`
      : `${count} directive tokens found, within budget (${ceiling})`,
  };
}

// ---------------------------------------------------------------------------
// Accretion — SESSION_LOG_IN_BODY equivalent
// ---------------------------------------------------------------------------

const SESSION_LOG_HEADING_PATTERN = /^#+\s*(session log|changelog|incident log|history)/i;

export interface AccretionHeading {
  line: number;
  heading: string;
  detail: string;
}

/**
 * Finds session-log/changelog/incident-log/history-style headings in the
 * body. `bodyFirstLineNo` lets a caller that already knows the body's
 * offset within the full file (frontmatter stripped) report real file line
 * numbers; defaults to 1 for a caller passing body text in isolation.
 */
export function computeAccretionSignals(bodyText: string, bodyFirstLineNo: number = 1): AccretionHeading[] {
  if (bodyText.length === 0) return [];
  const lines = bodyText.split("\n");
  const signals: AccretionHeading[] = [];

  lines.forEach((raw, offset) => {
    const trimmed = raw.trim();
    if (!SESSION_LOG_HEADING_PATTERN.test(trimmed)) return;
    const line = bodyFirstLineNo + offset;
    signals.push({
      line,
      heading: trimmed,
      detail: `a session-log-style heading ("${trimmed}") was found in the skill body at line ${line} — an incident belongs in a fixture or a reference file, not another paragraph in the skill`,
    });
  });

  return signals;
}

// ---------------------------------------------------------------------------
// Workflow-summary description — complementary to computeTriggerClarity
// ---------------------------------------------------------------------------
//
// `computeTriggerClarity` (skill-audit.ts) checks for the PRESENCE of
// trigger phrasing ("use when / whenever / triggered by"). This checks the
// opposite failure mode: the PRESENCE of a procedural summary. A
// description that summarizes the mechanism ("...dispatches subagent per
// task with code review between tasks") becomes a shortcut agents take
// instead of reading the body — an agent given that exact description
// performed one review where the body specified two. Both checks can fire
// independently on the same description (a description can both lack a
// trigger phrase AND read like a workflow summary).
//
// Scoping correction from a real-skill audit: a description can also hoist
// a TERMINAL COMPLETION INVARIANT ("the run isn't done until a fresh
// verify pass clears it") — a stopping/safety condition, not a procedure
// to execute. `~/my-project/.claude/skills/seed-run/SKILL.md` does this
// deliberately, in the same description that also narrates its pipeline
// ("Drives validate -> dry-run -> canary -> seed -> verify -> ...").
// Because that pipeline narration exists to support the safety invariant
// framing (not as a routing shortcut in place of reading the body), the
// completion-invariant check below is checked FIRST and, when present,
// suppresses the whole-description flag — a deliberate, documented
// decision, not an oversight: splitting the description into per-sentence
// clauses and flagging the pipeline sentence in isolation would defeat the
// purpose of a check whose entire point is not penalizing a skill for
// front-loading a safety-critical stopping condition.

const SEQUENCE_WORDS = ["then", "first", "next", "finally"] as const;
const ARROW_PATTERN = /->|\u2192/g;
const NUMBERED_STEP_PATTERN = /(?<!\d)[1-9]\.\s+\S/g;

// Matches phrasing like "isn't done until", "doesn't stop until", "won't
// be complete until" — an end-state/stopping condition, not a sequence of
// steps to execute. Deliberately loose (a handful of negation forms x a
// handful of completion words) rather than an exhaustive parse: this is a
// lexical exemption, not a semantic one, matching this module's house
// style everywhere else.
const COMPLETION_INVARIANT_PATTERN =
  /\b(?:isn['\u2019]?t|is\s+not|aren['\u2019]?t|are\s+not|wasn['\u2019]?t|was\s+not|won['\u2019]?t|will\s+not|doesn['\u2019]?t|does\s+not|didn['\u2019]?t|did\s+not)\s+(?:considered\s+|really\s+|yet\s+)?(?:done|complete|finished|over|closed)\b[\s\S]{0,100}?\buntil\b/i;

export interface WorkflowSummaryResult {
  concern: boolean;
  reasons: string[];
  detail: string;
}

/** Flags a description that reads like an imperative, multi-step procedural summary rather than a trigger condition — never a terminal completion/safety invariant, which is exempted deliberately (see module doc above). */
export function computeWorkflowSummarySignal(description: string): WorkflowSummaryResult {
  const trimmed = description.trim();
  if (trimmed.length === 0) {
    return { concern: false, reasons: [], detail: "no description present — nothing to check for a workflow summary" };
  }

  if (COMPLETION_INVARIANT_PATTERN.test(trimmed)) {
    return {
      concern: false,
      reasons: [],
      detail: "description states a terminal completion invariant (a stopping/safety condition), not a procedural summary — exempted deliberately",
    };
  }

  const reasons: string[] = [];
  const lower = trimmed.toLowerCase();
  const sequenceHits = SEQUENCE_WORDS.filter((word) => new RegExp(`\\b${word}\\b`).test(lower));
  if (sequenceHits.length >= 2) reasons.push(`multiple sequence words (${sequenceHits.join(", ")})`);

  const arrowCount = (trimmed.match(ARROW_PATTERN) ?? []).length;
  if (arrowCount >= 2) reasons.push(`${arrowCount + 1}-step arrow chain`);

  const numberedStepCount = (trimmed.match(NUMBERED_STEP_PATTERN) ?? []).length;
  if (numberedStepCount >= 2) reasons.push("enumerated process steps");

  const concern = reasons.length > 0;
  return {
    concern,
    reasons,
    detail: concern
      ? `description reads like a multi-step procedural summary, not a trigger condition (${reasons.join("; ")}) — agents follow a description that summarizes the workflow and skip reading the skill body`
      : "no multi-step procedural summary detected in the description",
  };
}


// ---------------------------------------------------------------------------
// Intra-document contradiction — advisory only, lexical prefix match
// ---------------------------------------------------------------------------
//
// Compares every `prohibit` claim's `subjects` against every `prescribe`
// claim's `subjects` using word-prefix coverage (mirrors skill-forge's
// `is_prefix_covered`: `"op"` is a prefix of `"op run"`). `conditional`
// claims are excluded on both sides — they already carry explicit
// when/unless scoping in their own text, so pairing them here would just
// re-flag what the author already scoped.
//
// This is deliberately advisory, never a stronger action: a prohibition
// scoped to one specific invocation ("never run `op item get --format
// json`") can lexically prefix-overlap a broader prescription of the same
// command head ("always run `op` to fetch secrets") without being a real
// contradiction — lexical matching provably cannot resolve that scope
// question, only a human (or Tier-2 semantic review) can.

export interface ContradictionSignal {
  prohibitClaimId: string;
  prescribeClaimId: string;
  subject: string;
  detail: string;
}

function isPrefixCovered(shorter: string, longer: string): boolean {
  const shorterWords = shorter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const longerWords = longer.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (shorterWords.length === 0 || longerWords.length === 0) return false;
  if (shorterWords.length > longerWords.length) return false;
  return shorterWords.every((word, i) => longerWords[i] === word);
}

/** Advisory lexical-contradiction leads over one document's own claim ledger. Never automatic action — see module doc above. */
export function computeContradictionSignals(ledger: ClaimLedger): ContradictionSignal[] {
  const signals: ContradictionSignal[] = [];
  const seenPairs = new Set<string>();
  const prohibits = ledger.claims.filter((claim) => claim.polarity === "prohibit");
  const prescribes = ledger.claims.filter((claim) => claim.polarity === "prescribe");

  for (const prohibitClaim of prohibits) {
    for (const prescribeClaim of prescribes) {
      const pairKey = `${prohibitClaim.id}\u0000${prescribeClaim.id}`;
      if (seenPairs.has(pairKey)) continue;

      let sharedSubject: string | null = null;
      outer: for (const subjectA of prohibitClaim.subjects) {
        for (const subjectB of prescribeClaim.subjects) {
          if (isPrefixCovered(subjectA, subjectB)) {
            sharedSubject = subjectA;
            break outer;
          }
          if (isPrefixCovered(subjectB, subjectA)) {
            sharedSubject = subjectB;
            break outer;
          }
        }
      }

      if (sharedSubject === null) continue;
      seenPairs.add(pairKey);
      signals.push({
        prohibitClaimId: prohibitClaim.id,
        prescribeClaimId: prescribeClaim.id,
        subject: sharedSubject,
        detail: `advisory, lexical match only — line ${prohibitClaim.line} (section "${prohibitClaim.section}") prohibits "${prohibitClaim.text}" while line ${prescribeClaim.line} (section "${prescribeClaim.section}") prescribes "${prescribeClaim.text}", both referencing "${sharedSubject}"; investigate before acting — a prohibition scoped to one specific invocation can lexically overlap a broader prescription without being a real contradiction`,
      });
    }
  }

  return signals;
}
