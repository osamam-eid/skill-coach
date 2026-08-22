/**
 * Stage-1 coach precondition check.
 *
 * Before any coach surface (`/coach`, `coach_observe`, protected-mutation
 * handling) does anything, it must be able to see that its two hard
 * prerequisites hold: `autolearn.enabled === true` and
 * `memory.backend === "hindsight"`. This is a *fail-visible* boundary, not
 * a security boundary — the point is that a missing/misconfigured
 * prerequisite produces a clear "Skill Coach unavailable: <reason>" message
 * instead of the coach silently no-opping or behaving as if memory/autolearn
 * were present when they aren't.
 *
 * Compensating-control context (why this file stays this narrow): the
 * authored-skill tier (`~/.omp/agent/skills/omp-skill-coach/`) is a known
 * harness-blocked item this package cannot create — `bundle-integrity.ts`
 * therefore falls back to the coach-writable managed-skills copy as its
 * lowest-precedence candidate, which is *not* the same integrity guarantee
 * as an authored, human-reviewed bundle and must never be described as
 * such. Because that fallback exists, `guard.ts` unconditionally blocks the
 * coach from mutating its own policy/state through the tools it gates
 * (self-mutation), and this module supplies the third leg: it verifies the
 * runtime is even allowed to run coach surfaces at all. None of the three
 * mechanisms substitutes for the others.
 *
 * No YAML library, no generic config object, no logging of anything beyond
 * the two named values below — reading or returning any other key
 * (`hindsight.apiToken`, `hindsight.bankId`, etc., which live directly next
 * to `memory:` in `config.yml`) is explicitly out of scope for this file.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Raw values for exactly the two settings this precondition depends on. */
export interface CoachPreconditionValues {
  /** Raw `autolearn.enabled` value, or `undefined` if absent/unreadable. */
  autolearnEnabled: unknown;
  /** Raw `memory.backend` value, or `undefined` if absent/unreadable. */
  memoryBackend: unknown;
}

export type CoachPreconditionResult = { ok: true } | { ok: false; reason: string };

const REQUIRED_BACKEND = "hindsight";

/**
 * Pure evaluator: given already-extracted values for the two named
 * settings, decide whether Stage-1 coach surfaces may run. Takes only the
 * two named fields — never a broader config object — so it structurally
 * cannot leak or reason about anything else.
 */
export function evaluateCoachPreconditions(values: CoachPreconditionValues): CoachPreconditionResult {
  if (values.autolearnEnabled !== true) {
    return {
      ok: false,
      reason:
        typeof values.autolearnEnabled === "undefined"
          ? "autolearn.enabled is not set"
          : "autolearn.enabled is not true",
    };
  }
  if (values.memoryBackend !== REQUIRED_BACKEND) {
    return {
      ok: false,
      reason:
        typeof values.memoryBackend === "undefined"
          ? "memory.backend is not set"
          : `memory.backend is not "${REQUIRED_BACKEND}"`,
    };
  }
  return { ok: true };
}

function parseScalar(raw: string): unknown {
  const trimmed = raw.replace(/\s+#.*$/, "").trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "") return undefined;
  return trimmed.replace(/^["']|["']$/g, "");
}

/**
 * Extracts exactly `autolearn.enabled` and `memory.backend` from a raw
 * `config.yml` text body using a minimal line-oriented scan — no YAML
 * parser, no generic parse tree, so nothing beyond these two paths is ever
 * materialized. Only the flat two-level shape OMP's `config.yml` actually
 * uses for these keys is supported (`key:` at column 0, then `  subkey:
 * value` indented once beneath it); any other shape for these two keys
 * (flow-style, differently indented, a scalar top-level key, etc.) is
 * reported as absent rather than guessed at.
 */
export function extractCoachPreconditionValues(configText: string): CoachPreconditionValues {
  let section: string | null = null;
  let autolearnEnabled: unknown;
  let memoryBackend: unknown;

  for (const rawLine of configText.split(/\r?\n/)) {
    if (rawLine.trim().length === 0 || rawLine.trimStart().startsWith("#")) continue;

    const topMatch = /^(\S[^:]*):\s*(.*)$/.exec(rawLine);
    if (topMatch) {
      section = topMatch[1]!.trim();
      continue;
    }

    const subMatch = /^\s+([^:]+):\s*(.*)$/.exec(rawLine);
    if (!subMatch || section === null) continue;

    const key = subMatch[1]!.trim();
    const value = parseScalar(subMatch[2]!);
    if (section === "autolearn" && key === "enabled") {
      autolearnEnabled = value;
    } else if (section === "memory" && key === "backend") {
      memoryBackend = value;
    }
  }

  return { autolearnEnabled, memoryBackend };
}

export interface PreconditionReadResult {
  values: CoachPreconditionValues;
  /** Set only on a read failure; names the file path, never its content. */
  error?: string;
}

/**
 * Reads the agent's `config.yml` and extracts only the two named
 * precondition settings. Never returns or logs the raw file body. A
 * missing/unreadable file yields empty values (which fail the precondition
 * check the same way "unset" does) plus a diagnostic `error` naming only
 * the file path.
 */
export function readCoachPreconditionValues(agentDir: string): PreconditionReadResult {
  const configPath = join(agentDir, "config.yml");
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    return {
      values: { autolearnEnabled: undefined, memoryBackend: undefined },
      error: `config.yml not readable at ${configPath}`,
    };
  }
  return { values: extractCoachPreconditionValues(text) };
}

/**
 * Convenience wrapper wiring the file reader into the pure evaluator. This
 * is what `index.ts` calls to gate `/coach`, `coach_observe`, and protected
 * mutation handling; it is deliberately not itself unit-tested against the
 * live config (see `precondition.test.ts`, which exercises
 * `evaluateCoachPreconditions` and `extractCoachPreconditionValues`
 * directly against fixtures instead).
 */
export function checkCoachPreconditions(agentDir: string): CoachPreconditionResult {
  const { values, error } = readCoachPreconditionValues(agentDir);
  if (error) return { ok: false, reason: error };
  return evaluateCoachPreconditions(values);
}
