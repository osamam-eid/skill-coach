// Pure(ish) evidence-aggregation layer for Stage 2 of the OMP Skill Coach.
//
// Owns exactly two concerns: (1) reading the append-only
// `observations.jsonl` log written by `coach_observe` (Stage 1) back into
// validated `StoredObservation` records, tolerating malformed lines rather
// than failing the whole read; and (2) grouping those records by
// subject/artifact overlap into advisory `EvidenceGroup`s for the decision
// engine (`src/decision.ts`, slice B) to consume. No OMP runtime access, no
// provider calls, no mutation of any kind — this module never writes
// anything. Filesystem access is limited to a single synchronous read of
// the observations log, mirroring the sync read style already used by
// `src/ledger.ts` and `src/version-store.ts` (as opposed to the async
// writer in `src/coach-state.ts`, which this module does not need).

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OBSERVATIONS_FILE_NAME } from "./coach-state";
import { validateObservation, type ObservationInput, type StoredObservation } from "./observation";
import type { EvidenceGroup, ObservationReadResult } from "./stage2-types";

/** Thrown only for unexpected storage failures — always fail closed. */
export class EvidenceError extends Error {
  readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "EvidenceError";
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Structurally validates one parsed JSONL line against the `StoredObservation`
 * shape (`{ id, recordedAt, observation }`), delegating the embedded
 * observation to `validateObservation` (the same structural gate Stage 1
 * applies before ever persisting a line). Returns `undefined` for anything
 * that doesn't match — the caller counts these as malformed rather than
 * throwing, since a single bad line must never block reading the rest of
 * the log.
 */
function parseStoredObservationLine(parsed: unknown): StoredObservation | undefined {
  if (!isPlainObject(parsed)) return undefined;
  if (typeof parsed.id !== "string" || parsed.id.trim().length === 0) return undefined;
  if (typeof parsed.recordedAt !== "string" || parsed.recordedAt.trim().length === 0) return undefined;
  if (!isPlainObject(parsed.observation)) return undefined;

  const validated = validateObservation(parsed.observation as ObservationInput);
  if (!validated.ok) return undefined;

  return { id: parsed.id, recordedAt: parsed.recordedAt, observation: validated.value };
}

/**
 * Reads and validates every record in `<stateDir>/observations.jsonl`, in
 * append order. A missing file is empty history, not an error. An existing
 * file that cannot be read (permissions, I/O error) throws `EvidenceError`
 * — fail loud rather than silently returning "no evidence". Individual
 * lines that fail to parse as JSON, don't match the `StoredObservation`
 * shape, or carry a structurally invalid `CoachObservation` are skipped and
 * counted in `malformedLineCount`, never thrown for.
 */
export function readObservations(stateDir: string): ObservationReadResult {
  const filePath = join(stateDir, OBSERVATIONS_FILE_NAME);
  if (!existsSync(filePath)) return { records: [], malformedLineCount: 0 };

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new EvidenceError(`failed to read observations file "${filePath}": ${(err as Error).message}`, { cause: err });
  }

  const lines = raw.split("\n").filter((line) => line.trim().length > 0);
  const records: StoredObservation[] = [];
  let malformedLineCount = 0;

  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLineCount++;
      continue;
    }
    const record = parseStoredObservationLine(parsed);
    if (!record) {
      malformedLineCount++;
      continue;
    }
    records.push(record);
  }

  return { records, malformedLineCount };
}

const IMPACT_RANK: Record<"low" | "medium" | "high", number> = { low: 0, medium: 1, high: 2 };

/** Lowercased, trimmed grouping keys for one record: its subject plus every affected artifact. */
function normalizedKeys(record: StoredObservation): string[] {
  const keys = new Set<string>();
  keys.add(record.observation.subject.trim().toLowerCase());
  for (const artifact of record.observation.affectedArtifacts) {
    keys.add(artifact.trim().toLowerCase());
  }
  return [...keys];
}

/** Deterministic short id derived from the sorted member observation ids — same members, same id, regardless of call order. */
function computeGroupId(observationIds: string[]): string {
  const sorted = [...observationIds].sort();
  return createHash("sha256").update(sorted.join("\u0000")).digest("hex").slice(0, 12);
}

/**
 * Groups records by normalized key overlap (lowercased/trimmed
 * `affectedArtifacts` entries plus the lowercased `subject`): any two
 * records sharing at least one key land in the same group, transitively
 * (A~B via a shared artifact, B~C via a shared subject ⇒ one group of
 * A, B, C), via union-find keyed by normalized key.
 *
 * Groups are advisory only — a wrong grouping produces a reviewable draft
 * for `/coach propose`, never an action.
 */
export function groupEvidence(records: StoredObservation[]): EvidenceGroup[] {
  const n = records.length;
  const parent = Array.from({ length: n }, (_, i) => i);

  function find(x: number): number {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  }

  function union(a: number, b: number): void {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  }

  const recordKeys = records.map((r) => normalizedKeys(r));
  const keyToFirstIndex = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    for (const key of recordKeys[i]!) {
      const existing = keyToFirstIndex.get(key);
      if (existing === undefined) {
        keyToFirstIndex.set(key, i);
      } else {
        union(existing, i);
      }
    }
  }

  const indicesByRoot = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const bucket = indicesByRoot.get(root);
    if (bucket) bucket.push(i);
    else indicesByRoot.set(root, [i]);
  }

  const groups: EvidenceGroup[] = [];
  for (const indices of indicesByRoot.values()) {
    const members = indices.map((i) => records[i]!);
    const observationIds = members.map((m) => m.id);
    const kinds = [...new Set(members.map((m) => m.observation.kind))];
    const keys = [...new Set(indices.flatMap((i) => recordKeys[i]!))].sort();

    const distinctRefSets = new Set(members.map((m) => [...m.observation.evidenceRefs].sort().join("\u0000")));
    const independentOccurrences = distinctRefSets.size;

    const maxImpact = members.reduce<"low" | "medium" | "high">(
      (max, m) => (IMPACT_RANK[m.observation.impact] > IMPACT_RANK[max] ? m.observation.impact : max),
      "low",
    );

    const allVerified = members.every((m) => m.observation.verification.trim().length > 0);

    groups.push({
      groupId: computeGroupId(observationIds),
      keys,
      observationIds,
      kinds,
      independentOccurrences,
      maxImpact,
      allVerified,
    });
  }

  return groups;
}
