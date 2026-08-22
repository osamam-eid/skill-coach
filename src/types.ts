/**
 * Shared type contracts for the local OMP Skill Coach.
 *
 * These types are pure data shapes with no I/O, no provider calls, and no
 * network access. They are the common vocabulary every other module in this
 * extension speaks.
 */

/**
 * Kinds of observations the coach can record via `coach_observe`. Fixed to
 * the six evidence-only kinds from the Skill Coach plan (Component 4) — do
 * not add ad-hoc kinds without a corresponding plan update.
 */
export type ObservationKind =
  | "verified_solution"
  | "user_correction"
  | "skill_failure"
  | "stale_guidance"
  | "repeated_pattern"
  | "agent_change";

/** Coarse severity of an observation's downstream effect. */
export type ObservationImpact = "low" | "medium" | "high";

/**
 * A single validated `coach_observe` record. Evidence-only: it carries
 * reference strings and short labels, never raw transcript content, secret
 * material, or full tool payloads.
 */
export interface CoachObservation {
  kind: ObservationKind;
  /** Short label for what the observation is about. */
  subject: string;
  /** Reference strings pointing at evidence (e.g. file paths, ids, urls). */
  evidenceRefs: string[];
  /** Human-written statement of how this observation was verified. */
  verification: string;
  /** Artifacts (paths, skill names, etc.) affected by this observation. */
  affectedArtifacts: string[];
  impact: ObservationImpact;
}

/**
 * Coarse confidence tier of a single secret-scan finding. `CRITICAL` marks
 * a high-confidence pattern match (never downgraded, regardless of
 * placeholder-shaped content); `REVIEW` marks a heuristic pattern match
 * that still needs a human look; `INFO` marks a heuristic match whose
 * value is a recognized placeholder (see `secret-scan.ts#isPlaceholderValue`)
 * and therefore does not block on its own.
 */
export type Severity = "CRITICAL" | "REVIEW" | "INFO";

/**
 * A single secret-shaped match from `secret-scan.ts#scanSecrets`. Never
 * carries the matched value itself — only a rule id, a diagnostic
 * JSONPath-like location, and a severity.
 */
export interface SecretFinding {
  /** Identifier of the rule that fired. */
  rule: string;
  /** Diagnostic JSONPath-like location of the offending value. Never the value itself. */
  path: string;
  severity: Severity;
}

/**
 * A structural failure encountered while walking a value for secrets —
 * excessive nesting, a circular reference, an unsupported container
 * (Map/Set), or an unrepresentable leaf (function/symbol/etc). Distinct
 * from a `SecretFinding`: on its own it is never evidence of a secret,
 * only of a part of the payload the scanner could not fully inspect.
 */
export interface ScanError {
  kind: "max-depth-exceeded" | "circular-reference" | "unsupported-container" | "unsupported-value" | "internal";
  path?: string;
}

/**
 * Result of `secret-scan.ts#scanSecrets`. `status` is `"degraded"` iff
 * `errors.length > 0`, regardless of whether findings were also produced
 * — a degraded scan's absence of findings is never proof the payload was
 * clean, only that the parts it could inspect were.
 */
export interface SecretScanResult {
  status: "clean" | "findings" | "degraded";
  findings: SecretFinding[];
  errors: ScanError[];
}

/** The class of tool call a {@link MutationDescriptor} represents. */
export type MutationOperation = "write" | "edit" | "manage_skill" | "learn" | "hindsight" | "unknown";

/**
 * Descriptor produced by `mutation.ts#describeMutation` for a tool call that
 * touches a protected surface (agent dir, project `.omp`, or any skill
 * management/learn call). `null` from `describeMutation` means "not a
 * protected mutation" — there is no in-between "unknown" state represented
 * here; ambiguous cases resolve to a protected descriptor (fail closed).
 */
export interface MutationDescriptor {
  toolName: string;
  operation: MutationOperation;
  /** Canonicalized (or best-effort) target paths this call touches. */
  targetPaths: string[];
  /** Stable hex-encoded sha256 hash of the mutation's meaningful content. */
  contentHash: string;
  /** Raw value to run through `secret-scan.ts#scanSecrets`. Never persisted. */
  scanPayload: unknown;
}

/**
 * Lifecycle states of a {@link GrantRequest}. `consumed` is the terminal
 * success state (`request_finalized` with `outcome: "success"`); `failed`
 * is the terminal failure state (`request_finalized` with
 * `outcome: "failure"`). Both are one-shot: neither can be reserved again.
 * A later identical mutation attempt after a `failed` grant creates a
 * brand-new `pending` request rather than reusing the failed one.
 */
export type GrantStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "reserved"
  | "consumed"
  | "failed";

/**
 * Filesystem identity captured for one of a `GrantRequest`'s
 * `targetPaths` at request-creation time (round 3, Finding 1 fix — grant
 * identity binding). `"existing"` records the target's own `(dev, ino)`
 * when it already exists; `"absent"` records the nearest EXISTING
 * ancestor directory's `(dev, ino)` when the target does not exist yet
 * (an eventual create), on the theory that a create's real "identity" is
 * really "this directory tree stays absent until the write happens".
 * `guard.ts#evaluateToolCall` re-derives this from the CURRENT
 * filesystem state for every one of a descriptor's `targetPaths`
 * immediately before an `approved` grant is reserved, and refuses the
 * reservation (forcing fresh human approval) on any mismatch — closing
 * the gap where path-string-only grant matching let a pathname swap
 * (e.g. unlink + hardlink a different file at the same path) between
 * approval and consumption silently inherit a stale approval.
 */
export type TargetIdentity =
  | { kind: "existing"; dev: number; ino: number }
  | { kind: "absent"; parentDev: number; parentIno: number };

/**
 * Materialized view of a human-approval request for a protected mutation.
 * This is the read model computed by replaying the ledger's append-only
 * event log; it is never itself the persisted record.
 */
export interface GrantRequest {
  id: string;
  toolName: string;
  operation: string;
  targetPaths: string[];
  contentHash: string;
  status: GrantStatus;
  /** ISO-8601 timestamp the request was created. */
  createdAt: string;
  /** ISO-8601 timestamp after which a pending request or approved grant expires. */
  expiresAt: string;
  approvedAt?: string;
  rejectedAt?: string;
  rejectionReason?: string;
  expiredAt?: string;
  /** Tool call id bound to this grant once reserved. */
  toolCallId?: string;
  reservedAt?: string;
  finalizedAt?: string;
  outcome?: "success" | "failure";
  /**
   * Explicit link to the Stage 3 proposal whose publication minted this
   * grant, set at request-creation time when the mutation's target
   * resolved to a path named in a draft proposal's `affectedArtifacts`
   * (see `guard.ts#EvaluateContext.proposalId`). Absent on grants with no
   * resolvable proposal and on every grant created before this field
   * existed — `/coach approve` falls back to the legacy targetPaths-
   * overlap heuristic (labeled as such) only when this is unset.
   */
  proposalId?: string;
  /**
   * Set at request-creation time, ONLY when `proposalId` resolved to a
   * PROMOTE evaluation with a completed content gate whose
   * `sealedCandidate` proof the mutation's ACTUAL payload was proven to
   * match byte-for-byte at an explicitly bound target path (see
   * `guard.ts#verifyProposalContentBinding`). Carries the sealed run's
   * `combinedHash` (never a caller-supplied value) so `publication.ts`'s
   * `PublicationEvent.combinedHash` can be populated with real proof
   * instead of always `null`. Absent whenever the mutation is not
   * proposal-linked, the link has no qualifying evaluation, the
   * evaluation was never bound to a sealed run, the operation cannot
   * yield an exact after-image (anything but `write`), or the payload did
   * not match — all of those fail closed (no grant is minted for a
   * proven mismatch), so an ordinary `pending` request without this field
   * is either unrelated to a proposal or has not yet been proven, never a
   * silently-approved forgery.
   */
  verifiedCombinedHash?: string;
  /**
   * See the {@link TargetIdentity} doc comment. Keyed by target path
   * string (never by array index — `targetPaths` order is not
   * guaranteed stable across a grant's create-time descriptor and a
   * later retry's descriptor). Set at request-creation time by
   * `guard.ts#evaluateToolCall` for every grant it mints. Optional only
   * because the type must admit records that predate this field's
   * introduction, or any other grant an upgraded binary did not itself
   * mint — NOT because a missing value is safe to skip. An `approved`
   * grant with no `targetIdentities` has nothing to re-verify against,
   * and `guard.ts#checkTargetIdentities` treats that as unverifiable
   * rather than "no check needed": it fails closed with reason
   * `grant_identity_unverified`, exactly as a genuine `(dev, ino)`
   * mismatch fails closed with `grant_identity_mismatch` (round 4,
   * Finding 1 fix). Such a grant can never be reserved again; only a
   * fresh approval, minted with a freshly captured identity, unblocks
   * the retry.
   */
  targetIdentities?: Record<string, TargetIdentity>;
  /**
   * Set at request-creation time by the secrets gate (`guard.ts`) when a
   * mutation's `scanPayload` scanned as `SecretScanResult.status ===
   * "findings"` (REVIEW-only, no CRITICAL) or `"degraded"` (a structural
   * scan error, with no CRITICAL finding either) — either case mints a
   * pending grant instead of failing closed outright, but tags it so a
   * human reviewer knows why. Absent when the scan was clean, INFO-only,
   * or found a CRITICAL match (which blocks outright and mints no grant
   * at all), and on every grant created before this field existed.
   */
  disposition?: "REVIEW" | "SCAN_DEGRADED";
  /**
   * Human-readable detail behind `disposition` — the fired REVIEW rule
   * summaries, or the `ScanError.kind`s that degraded the scan. Diagnostic
   * only; never carries a matched secret value.
   */
  reason?: string;
}

interface LedgerEventBase {
  /** Monotonic ordinal within the ledger file, assigned on append. */
  seq: number;
  /** ISO-8601 timestamp the event was appended. */
  ts: string;
  requestId: string;
}

/**
 * Append-only ledger event. Each line of `coach/ledger.jsonl` is exactly one
 * `LedgerEvent`. GrantRequest is derived by replaying these events in order;
 * the events themselves are the durable source of truth.
 */
export type LedgerEvent =
  | (LedgerEventBase & {
      type: "request_created";
      toolName: string;
      operation: string;
      targetPaths: string[];
      contentHash: string;
      expiresAt: string;
      /** See `GrantRequest.proposalId`. Absent on every event recorded before this field existed. */
      proposalId?: string;
      /** See `GrantRequest.verifiedCombinedHash`. Absent on every event recorded before this field existed. */
      verifiedCombinedHash?: string;
      /** See `GrantRequest.targetIdentities`. Absent on every event recorded before this field existed, and on any grant minted by calling `Ledger.createRequest` directly rather than through `guard.ts#evaluateToolCall`. */
      targetIdentities?: Record<string, TargetIdentity>;
      /** See `GrantRequest.disposition`. Absent on every event recorded before this field existed. */
      disposition?: "REVIEW" | "SCAN_DEGRADED";
      /** See `GrantRequest.reason`. Absent on every event recorded before this field existed. */
      reason?: string;
    })
  | (LedgerEventBase & { type: "request_approved"; expiresAt: string })
  | (LedgerEventBase & { type: "request_rejected"; reason?: string })
  | (LedgerEventBase & { type: "request_reserved"; toolCallId: string })
  | (LedgerEventBase & {
      type: "request_finalized";
      toolCallId: string;
      outcome: "success" | "failure";
    })
  | (LedgerEventBase & { type: "request_expired" });

/**
 * Exact classification of a Skill Coach evolution proposal (plan
 * Components 4 and 6). Every recorded proposal resolves to exactly one of
 * these seven states — there is no unlisted or freeform state.
 */
export type ProposalState =
  | "NO_ACTION"
  | "MEMORY_PROPOSAL"
  | "SKILL_PROPOSAL"
  | "AGENT_PROPOSAL"
  | "RULE_PROPOSAL"
  | "CONFIG_OR_SECRET_ACTION"
  | "BLOCKED_EVIDENCE";

/**
 * Judgment of whether the evidence behind a proposal actually supports it.
 * `INSUFFICIENT_EVIDENCE` means the coach could not reverify the claim
 * against a current authoritative source (e.g. Hind was unreachable) — the
 * plan requires marking comparison BLOCKED rather than applying a proposal
 * on unconfirmed memory alone.
 */
export type ProposalUsefulness = "USEFUL" | "NOT_USEFUL" | "INSUFFICIENT_EVIDENCE";

/**
 * Declares whether a proposal requires a human approval checkpoint before
 * any mutation may proceed, and what that checkpoint is. This is a
 * declaration only — the append-only ledger ({@link LedgerEvent} /
 * {@link GrantRequest}) remains the source of truth for whether a grant was
 * actually issued, approved, or consumed.
 */
export interface HumanGate {
  required: boolean;
  /** Short description of the required checkpoint, e.g. "Plannotator review + /coach approve". */
  gate: string;
}

/**
 * A single validated Skill Coach evolution proposal (plan Components 4 and
 * 6), produced from one or more {@link CoachObservation}s after
 * aggregation. Never itself applies a mutation — that requires a consumed
 * grant recorded in the ledger.
 */
export interface CoachProposal {
  state: ProposalState;
  usefulness: ProposalUsefulness;
  /** Short label for what the proposal is about. */
  subject: string;
  /** Reference strings pointing at the evidence this proposal is based on. */
  evidenceRefs: string[];
  /** Human-written justification for the chosen state and usefulness. */
  rationale: string;
  /** Artifacts (paths, skill names, agent names, rule sections) this proposal would change. */
  affectedArtifacts: string[];
  /** Bounded list of identified risks; may be empty when none were found. */
  risks: string[];
  humanGate: HumanGate;
}
