// Pure, dependency-injected helpers for Skill Coach evolution proposals.
//
// No OMP runtime access, no provider calls, no filesystem I/O here — callers
// (index.ts) inject a clock/id factory and perform persistence themselves.
// Mirrors the exact seven proposal states and evidence-only shape from the
// Skill Coach plan (Components 4 and 6): a proposal classifies one or more
// verified observations into an exact next step, records why the evidence
// was judged useful or not, and declares whether a human approval
// checkpoint gates any resulting mutation. Never stores raw transcript
// content or secret material — only short labels and reference strings.

import type {
  CoachProposal,
  HumanGate,
  ProposalState,
  ProposalUsefulness,
} from "./types";

/** The exact seven proposal states accepted by the coach (plan Components 4 and 6). */
export const PROPOSAL_STATES: readonly ProposalState[] = [
  "NO_ACTION",
  "MEMORY_PROPOSAL",
  "SKILL_PROPOSAL",
  "AGENT_PROPOSAL",
  "RULE_PROPOSAL",
  "CONFIG_OR_SECRET_ACTION",
  "BLOCKED_EVIDENCE",
] as const;

/** The exact three evidence-usefulness judgments a proposal may record. */
export const PROPOSAL_USEFULNESS_STATES: readonly ProposalUsefulness[] = [
  "USEFUL",
  "NOT_USEFUL",
  "INSUFFICIENT_EVIDENCE",
] as const;

/**
 * Proposal states that never apply a mutation by themselves. These are the
 * only states allowed to declare `humanGate.required: false`, because there
 * is nothing pending for a human to gate.
 */
const NO_MUTATION_STATES: readonly ProposalState[] = ["NO_ACTION", "BLOCKED_EVIDENCE"] as const;

/** Raw, unvalidated input shape accepted for a coach evolution proposal. */
export interface ProposalInput {
  state?: unknown;
  usefulness?: unknown;
  subject?: unknown;
  evidenceRefs?: unknown;
  rationale?: unknown;
  affectedArtifacts?: unknown;
  risks?: unknown;
  humanGate?: unknown;
}

export interface ProposalValidationError {
  field: string;
  message: string;
}

export type ProposalValidationResult =
  | { ok: true; value: CoachProposal }
  | { ok: false; errors: ProposalValidationError[] };

const MAX_SHORT_FIELD_LENGTH = 200;
const MAX_LONG_FIELD_LENGTH = 2000;
const MAX_REF_COUNT = 32;
const MAX_ARTIFACT_COUNT = 32;
const MAX_RISK_COUNT = 16;

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

/** Array of 1..maxItems non-empty strings, each up to maxItemLength chars. */
function isNonEmptyStringArray(value: unknown, maxItems: number, maxItemLength: number): value is string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxItems) return false;
  return value.every((item) => isNonEmptyString(item, maxItemLength));
}

/** Array of 0..maxItems non-empty strings, each up to maxItemLength chars. Empty array is valid. */
function isBoundedStringArray(value: unknown, maxItems: number, maxItemLength: number): value is string[] {
  if (!Array.isArray(value) || value.length > maxItems) return false;
  return value.every((item) => isNonEmptyString(item, maxItemLength));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates a raw `humanGate` payload. Structural only — the cross-field
 * "mutation-implying states must gate" rule is enforced by the caller,
 * {@link validateProposal}, once the state itself is known to be valid.
 */
function validateHumanGateShape(value: unknown, errors: ProposalValidationError[]): HumanGate | undefined {
  if (!isPlainObject(value)) {
    errors.push({ field: "humanGate", message: "must be an object with { required, gate }" });
    return undefined;
  }

  const allowedHumanGateKeys: Record<string, true> = { required: true, gate: true };
  const extraKeys = Object.keys(value).filter((key) => !allowedHumanGateKeys[key]);
  if (extraKeys.length > 0) {
    errors.push({ field: "humanGate", message: `unknown field(s): ${extraKeys.join(", ")}` });
  }

  let requiredOk = false;
  if (typeof value.required !== "boolean") {
    errors.push({ field: "humanGate.required", message: "must be a boolean" });
  } else {
    requiredOk = true;
  }

  let gateOk = false;
  if (!isNonEmptyString(value.gate, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({
      field: "humanGate.gate",
      message: `must be a non-empty string up to ${MAX_SHORT_FIELD_LENGTH} chars`,
    });
  } else {
    gateOk = true;
  }

  if (!requiredOk || !gateOk || extraKeys.length > 0) return undefined;

  return {
    required: value.required as boolean,
    gate: (value.gate as string).trim(),
  };
}

/**
 * Validates a raw evolution-proposal payload against the plan's exact
 * seven-state schema. Purely structural — never inspects content for
 * secrets and never echoes anything beyond trimmed copies of the input
 * fields; that keeps this module fail-closed and secret-value-free by
 * construction. Callers run `secret-scan.ts` separately before persistence.
 *
 * Fails closed on two additional invariants beyond field shape:
 *  - `state` must be exactly one of {@link PROPOSAL_STATES}; there is no
 *    "unknown" or freeform fallback.
 *  - Every state other than `NO_ACTION`/`BLOCKED_EVIDENCE` implies a
 *    pending mutation, so `humanGate.required` must be `true` for those
 *    states — a proposal can never claim it may apply itself without human
 *    review.
 */
export function validateProposal(input: ProposalInput): ProposalValidationResult {
  const errors: ProposalValidationError[] = [];

  const stateValid = typeof input.state === "string" && PROPOSAL_STATES.includes(input.state as ProposalState);
  if (!stateValid) {
    errors.push({ field: "state", message: `must be one of: ${PROPOSAL_STATES.join(", ")}` });
  }

  if (
    typeof input.usefulness !== "string" ||
    !PROPOSAL_USEFULNESS_STATES.includes(input.usefulness as ProposalUsefulness)
  ) {
    errors.push({
      field: "usefulness",
      message: `must be one of: ${PROPOSAL_USEFULNESS_STATES.join(", ")}`,
    });
  }

  if (!isNonEmptyString(input.subject, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({
      field: "subject",
      message: `must be a non-empty string up to ${MAX_SHORT_FIELD_LENGTH} chars`,
    });
  }

  if (!isNonEmptyStringArray(input.evidenceRefs, MAX_REF_COUNT, MAX_LONG_FIELD_LENGTH)) {
    errors.push({
      field: "evidenceRefs",
      message: `must be a non-empty array of up to ${MAX_REF_COUNT} strings`,
    });
  }

  if (!isNonEmptyString(input.rationale, MAX_LONG_FIELD_LENGTH)) {
    errors.push({
      field: "rationale",
      message: `must be a non-empty string up to ${MAX_LONG_FIELD_LENGTH} chars`,
    });
  }

  if (!isNonEmptyStringArray(input.affectedArtifacts, MAX_ARTIFACT_COUNT, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({
      field: "affectedArtifacts",
      message: `must be a non-empty array of up to ${MAX_ARTIFACT_COUNT} strings`,
    });
  }

  if (!isBoundedStringArray(input.risks, MAX_RISK_COUNT, MAX_SHORT_FIELD_LENGTH)) {
    errors.push({
      field: "risks",
      message: `must be an array of up to ${MAX_RISK_COUNT} strings (may be empty)`,
    });
  }

  const humanGate = validateHumanGateShape(input.humanGate, errors);

  if (stateValid && humanGate !== undefined) {
    const state = input.state as ProposalState;
    const mutationImplied = !NO_MUTATION_STATES.includes(state);
    if (mutationImplied && !humanGate.required) {
      errors.push({
        field: "humanGate.required",
        message: `must be true for state "${state}"; only ${NO_MUTATION_STATES.join(
          " and ",
        )} may skip the human gate`,
      });
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  const value: CoachProposal = {
    state: input.state as ProposalState,
    usefulness: input.usefulness as ProposalUsefulness,
    subject: (input.subject as string).trim(),
    evidenceRefs: (input.evidenceRefs as string[]).map((s) => s.trim()),
    rationale: (input.rationale as string).trim(),
    affectedArtifacts: (input.affectedArtifacts as string[]).map((s) => s.trim()),
    risks: (input.risks as string[]).map((s) => s.trim()),
    humanGate: humanGate as HumanGate,
  };

  return { ok: true, value };
}

/** A validated proposal plus the identifiers needed to persist and display it. */
export interface StoredProposal {
  id: string;
  recordedAt: string;
  proposal: CoachProposal;
}

export interface ProposalRecordDeps {
  newId: () => string;
  now: () => Date;
}

/** Builds the minimal, non-sensitive record persisted for one proposal. */
export function buildStoredProposal(proposal: CoachProposal, deps: ProposalRecordDeps): StoredProposal {
  return {
    id: deps.newId(),
    recordedAt: deps.now().toISOString(),
    proposal,
  };
}

/** Renders a display-only, metadata-only summary line — never raw evidence content. */
export function formatProposalSummary(record: StoredProposal): string {
  const { proposal } = record;
  return `[${record.id}] ${proposal.state} (${proposal.usefulness}) — ${proposal.subject}`;
}
