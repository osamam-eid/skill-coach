// Best-effort recorder for INFO-only secrets-gate allow outcomes
// (`guard.ts#evaluateToolCall`'s clean-except-for-placeholder-shaped-values
// allow path). Deliberately outside the ledger: this is telemetry about a
// decision that already happened, never itself a decision input, so its
// storage has weaker guarantees than `ledger.ts` on purpose — a write
// failure here must never be visible to the caller, let alone flip an
// allow into a pending/blocked outcome (see `guard.ts`'s call site).
//
// `allow-info.jsonl` lives at `<agentDir>/coach/allow-info.jsonl`, next to
// `ledger.jsonl`, with the same 0700/0600 permissions. Reading is
// retention-bounded at the newest N lines so an unbounded, long-lived file
// can never make a metrics read scan an unbounded amount of disk.

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const FILE_NAME = "allow-info.jsonl";

/** One recorded INFO-only allow outcome. Never carries a matched secret value — only a rule classification. */
export interface AllowInfoEvent {
  /** ISO-8601 timestamp the allow decision was made. */
  occurredAt: string;
  /** Coarse classification of why this was recorded — always `"allow_info"` for this recorder's own call site, kept as a field (not a literal type) so a future caller can record a different bucket without a shape change. */
  reasonClass: string;
  /** The `SecretFinding.rule` ids that fired (all INFO severity). Never the matched values. */
  rules: string[];
}

export type AllowInfoRecorder = (event: AllowInfoEvent) => void;

/**
 * Builds a recorder that best-effort appends one JSON line per call to
 * `<stateDir>/allow-info.jsonl`. Every failure (missing/unwritable
 * directory, read-only filesystem, permission error) is swallowed here —
 * this function never throws — per F-A: an allow-info recording failure
 * must never turn into a blocked/pending decision at the call site.
 */
export function createAllowInfoRecorder(options: { stateDir: string }): AllowInfoRecorder {
  const dir = options.stateDir;
  const file = join(dir, FILE_NAME);
  return (event) => {
    try {
      mkdirSync(dir, { recursive: true, mode: DIR_MODE });
      chmodSync(dir, DIR_MODE);
      appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: FILE_MODE });
      chmodSync(file, FILE_MODE);
    } catch {
      // Best-effort only — see module doc comment.
    }
  };
}

/**
 * Counts recorded allow-info lines, bounded to the newest `newestN` lines
 * on read (default 5000) — older lines beyond that bound are ignored for
 * counting purposes rather than making this read unboundedly expensive as
 * the file grows over the life of an install. Returns 0 for a missing
 * file or any read failure; never throws.
 */
export function readAllowInfoCount(stateDir: string, newestN = 5000): number {
  const file = join(stateDir, FILE_NAME);
  if (!existsSync(file)) return 0;
  try {
    const raw = readFileSync(file, "utf8");
    const lineCount = raw.split("\n").filter((line) => line.trim().length > 0).length;
    return Math.min(lineCount, newestN);
  } catch {
    return 0;
  }
}
