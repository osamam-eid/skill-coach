// Deterministic, dependency-free `/coach audit-skills` engine.
//
// `auditSkills` runs entirely in-process and synchronously: it never sends
// a message, never starts an agent turn, and never touches the ledger,
// guard, proposal store, or any other mutation-capable module in this
// package. Its only inputs are (1) the exact skill rows the caller already
// has in memory (index.ts wires these from `getActiveSkills()`, the
// process-global snapshot `@oh-my-pi/pi-coding-agent` exports for the
// active session — the authoritative set actually loaded, never a fresh
// directory scan) and (2) two narrow, injected,
// read-only I/O callbacks (`readFile`, `listDir`) so this module — and its
// tests — never touch the real filesystem directly. There is no code path
// here that can reach `coach_propose`, `coach_evaluate`, `coach_canary`,
// the ledger, or any grant/mutation machinery: this file only ever builds
// and formats a `SkillAuditReport`.
//
// Every signal this module produces (trigger clarity, overlap, staleness,
// unsafety, portability, verification assets) is a **deterministic
// heuristic**, not a semantic judgment. It is never presented as proof
// that a skill is safe, correct, or high quality — only as a labeled,
// evidence-cited lead for a human to investigate. `staleSignals` in
// particular only ever fires on an explicit deprecation/supersession
// marker found in a skill's own frontmatter `description` or the top of
// its body; the passage of time, low usage, or any other inactivity
// signal is never treated as evidence of staleness (no last-modified/
// last-used timestamp is read anywhere in this file).

import { createHash } from "node:crypto";
import {
  computeAccretionSignals,
  computeContradictionSignals,
  computeDirectiveSaturation,
  computeSizeBudget,
  computeWorkflowSummarySignal,
  type AccretionHeading,
  type ContradictionSignal,
  type DirectiveSaturationResult,
  type SizeBudgetResult,
  type WorkflowSummaryResult,
} from "./document-lint";
import { extractClaims } from "./claim-ledger";
import { splitLeadingFrontmatter } from "./document-body";
import { scanPortability } from "./portability-lint";
import { scanSecrets } from "./secret-scan";

/**
 * Narrow, structural mirror of the REAL loaded OMP `Skill` shape, exported
 * as a value (not just a type) from `@oh-my-pi/pi-coding-agent`'s
 * `extensibility/skills.js` and reachable at the real wiring site
 * (`index.ts`) via `getActiveSkills()` — the process-global snapshot the
 * active session actually loaded. This module never imports that package
 * itself — only mirrors its shape — so it stays independent of OMP's load
 * order and directly unit-testable, matching this package's existing
 * dependency-injection discipline (see `handlers.ts`'s module doc).
 *
 * The real `Skill` type has no `scope` field — only a flat `source` string
 * (e.g. `"user"`, `"project"`, `"managed"`, or a third-party provider name
 * such as `"codex"`/`"claude"`). An earlier version of this module invented
 * a `sourceInfo: {source, scope}` shape that does not exist on the real
 * type and was never reachable through any real OMP context method — that
 * defect broke `/coach audit-skills` in production. Report `source` alone;
 * never fabricate a `scope`.
 */
export interface LoadedSkillInput {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  source: string;
}

/**
 * Narrow, structural mirror of OMP's `ResourceDiagnostic` (duplicate/
 * collision info from resource discovery). Entirely optional: as of this
 * writing `getActiveSkills()` does not expose diagnostics, so
 * the real wiring in `index.ts` never supplies this — it exists so a host
 * that does expose them can pass them straight through without this
 * module changing shape.
 */
export interface SkillDiagnosticInput {
  type: "warning" | "error" | "collision";
  message: string;
  path?: string;
  collision?: {
    resourceType: string;
    name: string;
    winnerPath: string;
    loserPath: string;
    winnerSource?: string;
    loserSource?: string;
  };
}

export interface SkillAuditIoDeps {
  /**
   * Reads one skill file's current bytes. Never throws: a failed read
   * (permissions, deletion between discovery and audit, etc.) becomes an
   * `{ ok: false }` result, which this module turns into an explicit
   * "investigate" row rather than a crash.
   */
  readFile: (filePath: string) => { ok: true; content: string } | { ok: false; error: string };
  /**
   * Lists immediate entries directly under `dirPath` (name + isDirectory
   * only). Returns `[]` for a missing/unreadable directory. Used only to
   * detect verification-asset directories (`scripts/`, `tests/`,
   * `references/`) alongside a skill — nothing found here is ever opened,
   * parsed, or executed.
   */
  listDir: (dirPath: string) => Array<{ name: string; isDirectory: boolean }>;
}

export type SkillAuditRecommendation = "keep" | "update" | "merge" | "retire" | "investigate";

export interface SkillAuditRow {
  /**
   * Deterministic short id, stable for identical skill metadata plus the
   * recommendation/evidence computed from it (`computeFindingId` below) —
   * NOT random, NOT persisted, and NOT derived from raw file content or
   * raw secret-scan matches (only sanitized rule names ever reach
   * `evidence`). Recomputed fresh on every audit/act call, matching this
   * module's read-only, in-process, no-cache contract.
   */
  id: string;
  name: string;
  source: string;
  filePath: string;
  /** `false` when `readFile` failed for this skill's file. */
  readable: boolean;
  /** Plain-language trigger-clarity signal — never a verdict. */
  triggerClarity: string;
  /** Named, conservative overlap notes against other currently loaded skills (may be empty). */
  overlap: string[];
  /** Explicit deprecation/supersession markers only — inactivity is never a signal here. */
  staleSignals: string[];
  /** Concrete, rule-cited defects (currently: embedded credential-shaped content). */
  unsafeSignals: string[];
  /** Concrete, rule-cited portability defects (e.g. hardcoded absolute home paths). */
  portabilitySignals: string[];
  /** `scripts/`, `tests/`, `references/` directories found directly under this skill's `baseDir`, if any. */
  verificationAssets: string[];
  /** Body-size budget signal (`~/.agents/skill-forge`'s `BLOATED_SKILL`/`BLOAT_WARNING`). `null` when within budget. OPTIONAL for backward compatibility with pre-port callers/fixtures; `auditSkills` always populates it. */
  sizeSignal?: SizeBudgetResult;
  /** Directive-token (MUST/MUST NOT/NEVER/ALWAYS/BANNED/FORBIDDEN) saturation signal. OPTIONAL for backward compatibility; `auditSkills` always populates it. */
  directiveSignal?: DirectiveSaturationResult;
  /** Session-log/changelog/incident-log/history headings found in the body — an incident belongs in a fixture, not another paragraph. */
  accretionSignals?: AccretionHeading[];
  /** Complementary to `triggerClarity`: flags a description that reads like a multi-step procedural summary instead of a trigger condition (never a terminal completion/safety invariant). OPTIONAL for backward compatibility; `auditSkills` always populates it. */
  workflowSummarySignal?: WorkflowSummaryResult;
  /** Advisory, lexical-only intra-document contradiction leads from the real deterministic claim extractor. Never automatic action — see `document-lint.ts`. */
  contradictionSignals?: ContradictionSignal[];
  recommendation: SkillAuditRecommendation;
  /** Concrete citations backing `recommendation` specifically (see the precedence rules below). */
  evidence: string[];
}

export interface SkillAuditReport {
  generatedAt: string;
  totalSkills: number;
  rows: SkillAuditRow[];
  /** Formatted OMP resource diagnostics, when supplied — empty when the caller passed none. */
  diagnostics: string[];
  disclaimer: string;
}

export interface AuditSkillsOptions {
  diagnostics?: SkillDiagnosticInput[];
  /** Injectable clock for a deterministic `generatedAt` in tests. Defaults to `() => new Date()`. */
  now?: () => Date;
  /** Overrides for the document-lint size/directive-density budgets. Defaults match `document-lint.ts`'s own defaults (500/300 line budget, 15-token directive ceiling). */
  documentLint?: { budgetLines?: number; warnLines?: number; directiveCeiling?: number };
}

// ---------------------------------------------------------------------------
// Tokenization + overlap
// ---------------------------------------------------------------------------

// Deliberately boring and small: excludes words common to nearly every
// skill description in this ecosystem (e.g. "use", "when") so overlap
// scoring is driven by distinctive subject-matter terms, not shared
// boilerplate phrasing. Static lookup table, membership-only -> Record.
const STOPWORDS: Record<string, true> = {
  the: true, a: true, an: true, and: true, or: true, of: true, to: true, in: true, on: true,
  for: true, with: true, when: true, use: true, using: true, used: true, this: true, that: true,
  these: true, those: true, is: true, are: true, your: true, you: true, it: true, its: true,
  as: true, by: true, be: true, from: true, into: true, not: true, no: true, do: true, does: true,
  if: true, then: true, than: true, so: true, such: true, their: true, them: true, they: true,
  one: true, two: true, via: true, per: true, any: true, all: true, every: true, each: true,
  also: true, only: true, can: true, will: true, would: true, should: true, must: true,
  never: true, always: true, before: true, after: true, while: true, during: true, about: true,
  across: true, over: true, under: true, without: true, within: true, instead: true, other: true,
  another: true, same: true, different: true, new: true, current: true, now: true, here: true,
  there: true, what: true, which: true, who: true, whom: true, how: true, why: true, where: true,
  been: true, being: true, was: true, were: true, have: true, has: true, had: true, just: true,
  more: true, most: true, some: true, own: true, out: true, up: true, down: true, off: true,
  at: true, against: true, skill: true, skills: true, agent: true, task: true, may: true,
  still: true, like: true, make: true, made: true, including: true,
};

function tokenize(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 2 && !STOPWORDS[token]);
  return new Set(tokens);
}

// "Reportable" is deliberately looser than "high-confidence" — the row's
// `overlap` field is meant to surface a conservative lead, while only
// `merge` (a stronger recommendation than "investigate this") requires the
// higher bar below.
const REPORT_JACCARD_THRESHOLD = 0.34;
const REPORT_MIN_SHARED_TOKENS = 2;
const MERGE_JACCARD_THRESHOLD = 0.6;
const MERGE_MIN_SHARED_TOKENS = 3;

interface OverlapResult {
  reportable: string[];
  highConfidence: boolean;
  highConfidenceDetails: string[];
}

/** Named, conservative overlap against every OTHER currently loaded skill — never against the whole skill library, since that is never in scope here. */
function computeOverlaps(skill: LoadedSkillInput, all: LoadedSkillInput[]): OverlapResult {
  const mine = tokenize(`${skill.name} ${skill.description}`);
  const reportable: string[] = [];
  const highConfidenceDetails: string[] = [];
  let highConfidence = false;

  for (const other of all) {
    if (other === skill || other.filePath === skill.filePath) continue;
    const theirs = tokenize(`${other.name} ${other.description}`);
    const shared = [...mine].filter((token) => theirs.has(token));
    if (shared.length < REPORT_MIN_SHARED_TOKENS) continue;

    // Union size needs a runtime Set (dynamic per-pair token content), not a
    // static lookup table.
    const union = new Set([...mine, ...theirs]).size;
    const jaccard = union === 0 ? 0 : shared.length / union;
    if (jaccard < REPORT_JACCARD_THRESHOLD) continue;

    const namedShared = shared.slice().sort().slice(0, 5).join(", ");
    const detail = `term-overlap with "${other.name}" (jaccard=${jaccard.toFixed(2)}, shared terms: ${namedShared})`;
    reportable.push(detail);

    if (jaccard >= MERGE_JACCARD_THRESHOLD && shared.length >= MERGE_MIN_SHARED_TOKENS) {
      highConfidence = true;
      highConfidenceDetails.push(detail);
    }
  }

  return { reportable, highConfidence, highConfidenceDetails };
}

// ---------------------------------------------------------------------------
// Trigger clarity
// ---------------------------------------------------------------------------

const TRIGGER_PHRASE_PATTERN = /\buse\s+(?:this\s+)?(?:skill\s+)?when\b|\btrigger(?:ed)?\s+(?:by|when)\b|\bwhenever\b/i;

interface TriggerClarityResult {
  concern: boolean;
  detail: string;
}

function computeTriggerClarity(description: string): TriggerClarityResult {
  const trimmed = description.trim();
  if (trimmed.length === 0) {
    return { concern: true, detail: "no description present — trigger condition cannot be determined from metadata alone" };
  }
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
  if (!TRIGGER_PHRASE_PATTERN.test(trimmed)) {
    return {
      concern: true,
      detail: `no explicit "use when / whenever / triggered by" phrase found in the ${wordCount}-word description — the trigger condition may be unclear to a session deciding whether to load this skill`,
    };
  }
  return { concern: false, detail: `explicit trigger phrase present in a ${wordCount}-word description` };
}

// ---------------------------------------------------------------------------
// Stale signals — explicit deprecation/supersession markers ONLY.
// Inactivity (age, last-modified time, usage counts) is never read here and
// is never treated as staleness evidence.
// ---------------------------------------------------------------------------

const STALE_MARKERS = [
  "deprecated",
  "deprecation",
  "retired",
  "no longer maintained",
  "no longer supported",
  "no longer used",
  "superseded by",
  "replaced by",
  "obsolete",
];

/** `bodyTop` is the first ~800 characters of the skill's current file content, or `null` when unreadable — this only ever inspects the top of the body (frontmatter + opening section), never the whole file, matching "explicit top-level/frontmatter description evidence" precisely. */
function computeStaleSignals(description: string, bodyTop: string | null): string[] {
  const signals: string[] = [];
  const lowerDescription = description.toLowerCase();
  for (const marker of STALE_MARKERS) {
    if (lowerDescription.includes(marker)) signals.push(`"${marker}" marker found in the skill description`);
  }
  if (bodyTop !== null) {
    const lowerBodyTop = bodyTop.toLowerCase();
    for (const marker of STALE_MARKERS) {
      if (!lowerBodyTop.includes(marker)) continue;
      if (signals.some((existing) => existing.includes(`"${marker}"`))) continue;
      signals.push(`"${marker}" marker found near the top of the skill body`);
    }
  }
  return signals;
}

// ---------------------------------------------------------------------------
// Verification assets — existence only, nothing here is ever opened or run.
// Static lookup table, membership-only -> Record.
// ---------------------------------------------------------------------------

const VERIFICATION_ASSET_DIR_NAMES: Record<string, true> = {
  scripts: true, tests: true, test: true, references: true, reference: true,
};

// ---------------------------------------------------------------------------
// Duplicate/collision context — informational only, never affects
// `recommendation` (the precedence rules below are exhaustive on their own
// inputs); folded into `evidence` when the caller supplies diagnostics.
// ---------------------------------------------------------------------------

function collisionNotesFor(skill: LoadedSkillInput, diagnostics: SkillDiagnosticInput[]): string[] {
  const notes: string[] = [];
  for (const diagnostic of diagnostics) {
    const collision = diagnostic.collision;
    if (diagnostic.type !== "collision" || !collision || collision.name !== skill.name) continue;
    if (collision.winnerPath === skill.filePath) {
      notes.push(
        `collision: a lower-priority skill also named "${collision.name}" at ${collision.loserPath} was not loaded in its favor`,
      );
    } else if (collision.loserPath === skill.filePath) {
      notes.push(
        `collision: this skill was shadowed by a higher-priority skill also named "${collision.name}" at ${collision.winnerPath} — this file is likely not the one actually active`,
      );
    }
  }
  return notes;
}

// ---------------------------------------------------------------------------
// Recommendation precedence (exhaustive, in order):
//   1. investigate (unreadable) — the file could not be read at all.
//   2. retire — an explicit deprecation/supersession marker was found.
//   3. merge — high-confidence trigger/subject overlap with another loaded skill.
//   4. update — a concrete trigger-clarity, unsafe, portability, size-budget,
//      directive-saturation, accretion (session-log-in-body), or
//      workflow-summary-description defect.
//   5. investigate (contradiction) — an advisory, lexical-only intra-
//      document contradiction lead over the skill's own claim ledger, and
//      nothing more concrete above fired. Deliberately ranked BELOW
//      update, never above it: a prohibition scoped to one specific
//      invocation can lexically prefix-overlap a broader prescription
//      without being a real contradiction (lexical matching cannot
//      resolve that scope question), so this signal alone is a "go look,
//      we're not sure" lead, not a concrete defect — and it is never
//      automatic action either way, matching this module's own read-only
//      charter (see the header doc: NO recommendation value here, "update"
//      included, ever mutates anything — the audit only ever produces a
//      labeled lead for a human).
//   6. keep — none of the above.
// ---------------------------------------------------------------------------

interface RecommendationInput {
  readable: boolean;
  staleSignals: string[];
  highConfidenceOverlap: boolean;
  triggerConcern: boolean;
  unsafeSignals: string[];
  portabilitySignals: string[];
  sizeConcern: boolean;
  directiveConcern: boolean;
  accretionSignals: AccretionHeading[];
  workflowSummaryConcern: boolean;
  contradictionSignals: ContradictionSignal[];
}

function decideRecommendation(input: RecommendationInput): SkillAuditRecommendation {
  if (!input.readable) return "investigate";
  if (input.staleSignals.length > 0) return "retire";
  if (input.highConfidenceOverlap) return "merge";
  if (
    input.triggerConcern ||
    input.unsafeSignals.length > 0 ||
    input.portabilitySignals.length > 0 ||
    input.sizeConcern ||
    input.directiveConcern ||
    input.accretionSignals.length > 0 ||
    input.workflowSummaryConcern
  ) {
    return "update";
  }
  if (input.contradictionSignals.length > 0) return "investigate";
  return "keep";
}

interface EvidenceInput {
  readable: boolean;
  readError: string | undefined;
  staleSignals: string[];
  highConfidenceOverlapDetails: string[];
  triggerConcern: boolean;
  triggerDetail: string;
  unsafeSignals: string[];
  portabilitySignals: string[];
  sizeSignal: SizeBudgetResult;
  directiveSignal: DirectiveSaturationResult;
  accretionSignals: AccretionHeading[];
  workflowSummarySignal: WorkflowSummaryResult;
  contradictionSignals: ContradictionSignal[];
}

/** Cites only what actually justifies the chosen recommendation — never a blanket dump of every signal on every row. */
function buildEvidence(recommendation: SkillAuditRecommendation, input: EvidenceInput): string[] {
  switch (recommendation) {
    case "investigate":
      if (!input.readable) return [`unreadable: ${input.readError ?? "unknown read failure"}`];
      return input.contradictionSignals.map((signal) => `contradiction (advisory, lexical-only): ${signal.detail}`);
    case "retire":
      return input.staleSignals;
    case "merge":
      return input.highConfidenceOverlapDetails;
    case "update": {
      const evidence: string[] = [];
      if (input.triggerConcern) evidence.push(`trigger-clarity: ${input.triggerDetail}`);
      evidence.push(...input.unsafeSignals);
      evidence.push(...input.portabilitySignals);
      if (input.sizeSignal.level !== null) evidence.push(`size: ${input.sizeSignal.detail}`);
      if (input.directiveSignal.concern) evidence.push(`directive-saturation: ${input.directiveSignal.detail}`);
      evidence.push(...input.accretionSignals.map((signal) => `accretion: ${signal.detail}`));
      if (input.workflowSummarySignal.concern) evidence.push(`workflow-summary: ${input.workflowSummarySignal.detail}`);
      return evidence;
    }
    case "keep":
      return [
        "no concrete trigger/stale/unsafe/portability/size/directive/accretion/workflow-summary defect, no high-confidence overlap, and no contradiction lead, found among the currently loaded skills",
      ];
  }
}

/**
 * Deterministic short id for one finding, in the same style as
 * `evidence.ts`'s `computeGroupId` (sha256 over NUL-joined fields, hex,
 * sliced to 12 chars). Bounded to identifying metadata plus the already-
 * sanitized `evidence`/`recommendation` this row computed — never raw file
 * content and never a raw secret-scan match (those never reach `evidence`
 * in the first place; see `buildEvidence` above). Same inputs, same id,
 * on every call — nothing here is randomized or persisted.
 */
function computeFindingId(skill: LoadedSkillInput, recommendation: SkillAuditRecommendation, evidence: string[]): string {
  const material = [skill.source, skill.filePath, skill.name, recommendation, ...evidence].join("\u0000");
  return createHash("sha256").update(material).digest("hex").slice(0, 12);
}

function auditOneSkill(
  skill: LoadedSkillInput,
  all: LoadedSkillInput[],
  io: SkillAuditIoDeps,
  diagnostics: SkillDiagnosticInput[],
  documentLintOptions: { budgetLines?: number; warnLines?: number; directiveCeiling?: number },
): SkillAuditRow {
  const read = io.readFile(skill.filePath);
  const content = read.ok ? read.content : null;

  const trigger = computeTriggerClarity(skill.description);
  const overlaps = computeOverlaps(skill, all);
  const staleSignals = computeStaleSignals(skill.description, content !== null ? content.slice(0, 800) : null);
  const verificationAssets = io
    .listDir(skill.baseDir)
    .filter((entry) => entry.isDirectory && VERIFICATION_ASSET_DIR_NAMES[entry.name.toLowerCase()])
    .map((entry) => `${entry.name}/`)
    .sort();
  const secretScan = content !== null ? scanSecrets(content) : null;
  const unsafeSignals = secretScan
    ? [
        ...secretScan.findings.map((finding) => `credential-shaped content detected (secret-scan rule=${finding.rule}, severity=${finding.severity})`),
        ...secretScan.errors.map((err) => `secret scan degraded (${err.kind}${err.path ? ` at ${err.path}` : ""}) — content not fully scanned for credentials`),
      ]
    : [];
  const portabilityScan = content !== null ? scanPortability(content) : null;
  const portabilitySignals = portabilityScan
    ? [
        ...portabilityScan.findings.map((finding) => `${finding.rule} detected in skill body`),
        ...portabilityScan.errors.map((err) => `portability scan degraded (${err.kind}${err.path ? ` at ${err.path}` : ""}) — content not fully scanned for portability issues`),
      ]
    : [];

  const documentBody = content !== null ? splitLeadingFrontmatter(content) : { bodyText: "", bodyFirstLineNo: 1 };
  const sizeSignal = computeSizeBudget(documentBody.bodyText, {
    budgetLines: documentLintOptions.budgetLines,
    warnLines: documentLintOptions.warnLines,
  });
  const directiveSignal = computeDirectiveSaturation(documentBody.bodyText, { ceiling: documentLintOptions.directiveCeiling });
  const accretionSignals = computeAccretionSignals(documentBody.bodyText, documentBody.bodyFirstLineNo);
  const workflowSummarySignal = computeWorkflowSummarySignal(skill.description);
  const contradictionSignals = content !== null ? computeContradictionSignals(extractClaims(content)) : [];

  const recommendation = decideRecommendation({
    readable: read.ok,
    staleSignals,
    highConfidenceOverlap: overlaps.highConfidence,
    triggerConcern: trigger.concern,
    unsafeSignals,
    portabilitySignals,
    sizeConcern: sizeSignal.level !== null,
    directiveConcern: directiveSignal.concern,
    accretionSignals,
    workflowSummaryConcern: workflowSummarySignal.concern,
    contradictionSignals,
  });

  const evidence = buildEvidence(recommendation, {
    readable: read.ok,
    readError: read.ok ? undefined : read.error,
    staleSignals,
    highConfidenceOverlapDetails: overlaps.highConfidenceDetails,
    triggerConcern: trigger.concern,
    triggerDetail: trigger.detail,
    unsafeSignals,
    portabilitySignals,
    sizeSignal,
    directiveSignal,
    accretionSignals,
    workflowSummarySignal,
    contradictionSignals,
  });
  evidence.push(...collisionNotesFor(skill, diagnostics));

  return {
    id: computeFindingId(skill, recommendation, evidence),
    name: skill.name,
    source: skill.source,
    filePath: skill.filePath,
    readable: read.ok,
    triggerClarity: trigger.detail,
    overlap: overlaps.reportable,
    staleSignals,
    unsafeSignals,
    portabilitySignals,
    verificationAssets,
    sizeSignal,
    directiveSignal,
    accretionSignals,
    workflowSummarySignal,
    contradictionSignals,
    recommendation,
    evidence,
  };
}

/**
 * Builds one compact row per entry in `skills`, deterministically, from
 * already-loaded metadata plus a synchronous read of each file's current
 * bytes via `io.readFile`. Never mutates, proposes, approves, or launches
 * an agent turn — this function's only effect is its return value.
 */
export function auditSkills(skills: LoadedSkillInput[], io: SkillAuditIoDeps, options: AuditSkillsOptions = {}): SkillAuditReport {
  const now = options.now ?? (() => new Date());
  const diagnostics = options.diagnostics ?? [];
  const documentLintOptions = options.documentLint ?? {};

  return {
    generatedAt: now().toISOString(),
    totalSkills: skills.length,
    rows: skills.map((skill) => auditOneSkill(skill, skills, io, diagnostics, documentLintOptions)),
    diagnostics: diagnostics.map((diagnostic) => `[${diagnostic.type}] ${diagnostic.message}${diagnostic.path ? ` (${diagnostic.path})` : ""}`),
    disclaimer:
      "Every finding above is a deterministic heuristic signal computed from currently loaded skills' metadata and current file bytes — none of it is semantic proof of safety, correctness, or quality. Treat each row as an investigation lead for a human to confirm, not a verdict.",
  };
}

function formatRow(row: SkillAuditRow): string {
  const segments = [
    `[${row.id}] [${row.recommendation}] "${row.name}" (source=${row.source}) — ${row.filePath}`,
    `trigger: ${row.triggerClarity}`,
    `overlap: ${row.overlap.length > 0 ? row.overlap.join("; ") : "none reportable"}`,
    `stale: ${row.staleSignals.length > 0 ? row.staleSignals.join("; ") : "none"}`,
    `unsafe: ${row.unsafeSignals.length > 0 ? row.unsafeSignals.join("; ") : "none"}`,
    `portability: ${row.portabilitySignals.length > 0 ? row.portabilitySignals.join("; ") : "none"}`,
    `verification assets: ${row.verificationAssets.length > 0 ? row.verificationAssets.join(", ") : "none found"}`,
    `size: ${row.sizeSignal && row.sizeSignal.level !== null ? row.sizeSignal.detail : "within budget"}`,
    `directive-saturation: ${row.directiveSignal && row.directiveSignal.concern ? row.directiveSignal.detail : "within budget"}`,
    `accretion: ${row.accretionSignals && row.accretionSignals.length > 0 ? row.accretionSignals.map((s) => s.detail).join("; ") : "none"}`,
    `workflow-summary: ${row.workflowSummarySignal && row.workflowSummarySignal.concern ? row.workflowSummarySignal.detail : "none"}`,
    `contradiction (advisory): ${row.contradictionSignals && row.contradictionSignals.length > 0 ? row.contradictionSignals.map((s) => s.detail).join("; ") : "none"}`,
  ];
  if (!row.readable) segments.push("readable: false");
  segments.push(`evidence: ${row.evidence.length > 0 ? row.evidence.join(" | ") : "(none)"}`);
  segments.push(
    `next action: ${row.recommendation === "keep" ? "no action needed right now" : `run /coach act ${row.id} ${row.recommendation} to open a guided draft workflow`}`,
  );
  return `- ${segments.join(" — ")}`;
}


/** Renders the full read-only audit result for display or guided interpretation. */
export function formatSkillAuditReport(report: SkillAuditReport): string {
  const header = `Skill Coach: read-only, in-process audit of ${report.totalSkills} skill(s) loaded in this session (generated ${report.generatedAt}).`;

  if (report.totalSkills === 0) {
    return [header, "", "No skills are currently loaded in this session — nothing to audit.", "", report.disclaimer].join("\n");
  }

  const diagnosticsBlock =
    report.diagnostics.length > 0 ? ["", "OMP skill diagnostics:", ...report.diagnostics.map((line) => `  - ${line}`)] : [];

  return [
    header,
    "",
    ...report.rows.map(formatRow),
    ...diagnosticsBlock,
    "",
    report.disclaimer,
    "The audit itself creates no proposal, grant, or mutation. Interactive guidance may interpret this report, but every change still requires the user's explicit approval.",
  ].join("\n");
}
