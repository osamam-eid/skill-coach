// Block-explanation reports — plain-language, evidence-only Markdown reports
// written to disk whenever the mutation guard (`guard.ts`) returns
// `"blocked"` or `"pending"`, plus a small in-memory aggregator that decides
// when to write a new file vs. append to an in-flight one and when to fire
// an (fire-and-forget) opener callback so a human actually sees it.
//
// Pure with one deliberate I/O seam (`writeBlockReport`, `createBlockReporter`):
// no ledger access, no guard re-evaluation, no secret scanning here. This
// module only ever sees the already-decided `BlockReportEvent` — never the
// raw `MutationDescriptor.scanPayload` or any other unknown/raw input, so a
// matched secret's actual value is structurally unreachable from this file:
// the type has no field that could carry it. `findings` only ever carries a
// rule id, an optional severity, and a diagnostic path — never a value.

import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { PackageIntegrityResult } from "./bundle-integrity";
import { buildPackageManifest } from "../scripts/hash-bundle.ts";
import type { MutationOperation, Severity } from "./types";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const DEFAULT_WINDOW_MS = 600_000;
const DEFAULT_MAX_FILES = 100;

/**
 * Everything a block report renders from. Deliberately narrow: it carries
 * only the already-decided outcome of a guard evaluation (`decision`,
 * `reason`, `requestId`), identifying metadata about the call
 * (`toolName`/`operation`/`targetPaths`/`contentHash`), and structured
 * findings (rule/severity/path only, never a matched value). There is no
 * field for `MutationDescriptor.scanPayload` or any other raw/unknown
 * input — a caller cannot accidentally hand this reporter something that
 * could leak a secret value through it.
 */
export interface BlockReportEvent {
  decision: "blocked" | "pending";
  /** Raw guard reason string (e.g. `"secrets_detected_critical"`, `"content_binding:seal_mismatch"`). Never a matched secret value. */
  reason: string;
  requestId?: string;
  toolName: string;
  operation?: MutationOperation;
  targetPaths: string[];
  contentHash?: string;
  findings?: Array<{ rule: string; severity?: Severity; path: string }>;
  /**
   * Value-safe, human-readable hint about which OMP session/terminal this
   * event came from (e.g. `"myproject ~/Developer/myproject · term a1b2c3d4"`),
   * built by {@link buildSessionHint}. Purely cosmetic — never used for any
   * decision — so a caller running without a terminal or a cwd (tests,
   * headless runs) can safely omit it.
   */
  sessionHint?: string;
  /** ISO timestamp of when the guard reached this decision. */
  occurredAt: string;
}

/**
 * Coarse, human-meaningful bucket for a raw guard reason string. This is
 * intentionally the single place that knows how `guard.ts`'s reason
 * vocabulary maps to an explanation — every other function here reasons
 * about the bucket, never the raw string, so a future guard.ts reason this
 * function does not yet recognize fails closed into `"classification_failure"`
 * (an honest "I don't know what this is") rather than silently picking the
 * wrong explainer.
 */
export function reasonClass(reason: string): string {
  if (reason === "self_mutation_blocked") return "self_mutation";
  if (reason === "secrets_detected_critical") return "secrets_critical";
  if (reason === "portability_risk") return "portability";
  if (reason.startsWith("grant_identity_")) return "grant_lifecycle";
  if (reason.startsWith("replayed_grant")) return "grant_lifecycle";
  if (reason === "rejected") return "grant_lifecycle";
  if (reason.startsWith("content_binding")) return "content_binding";
  if (reason.startsWith("internal_error")) return "internal_error";
  if (reason === "secrets_review_required") return "pending_review";
  if (reason === "secrets_scan_degraded") return "pending_degraded";
  if (reason === "approval_required" || reason === "awaiting_approval") return "pending_approval";
  if (reason.startsWith("package_integrity:")) return "package_integrity";
  return "classification_failure";
}

const CLASS_TITLES: Record<string, string> = {
  self_mutation: "Self-mutation attempt",
  secrets_critical: "Credential detected",
  portability: "Portability risk",
  grant_lifecycle: "Approval no longer usable",
  content_binding: "Evaluation binding failed",
  internal_error: "Guard internal error",
  classification_failure: "Unrecognized guard reason",
  pending_review: "Needs human review",
  pending_degraded: "Scan degraded",
  pending_approval: "Awaiting approval",
  package_integrity: "Package integrity check failed",
};

const CLASS_EXPLAINERS: Record<string, string> = {
  self_mutation:
    "This attempted to modify the coach's own protected policy or code paths. Self-mutation is blocked " +
    "unconditionally — no grant request is ever created for it — because letting the agent alter the rules " +
    "that govern it (or the guard that enforces them) would let something in the same session later approve " +
    "its own escape, defeating the point of having a guard at all.",
  secrets_critical:
    "The scanner found a value that matches a high-confidence secret pattern (API key, token, private key, " +
    "etc.). This is an unconditional block, not a severity call left to a human: publishing or persisting a " +
    "live credential is never something to wait on review for — it is wrong outright, every time.",
  portability:
    "The content referenced an absolute, machine-specific path (for example a hardcoded home directory or " +
    "username). Shipping absolute paths breaks the skill or script the moment it runs on a different machine " +
    "or for a different user.",
  grant_lifecycle:
    "This exact mutation attempt matched an approval-request lifecycle state that is not valid to act on: the " +
    "request behind it was already rejected, already consumed by an earlier attempt, is still in flight, or its " +
    "target/content no longer matches what a human actually approved. Reusing a stale, in-flight, or mismatched " +
    "grant would let an already-decided (or already-superseded) approval authorize a different change than the " +
    "one a human looked at.",
  content_binding:
    "The change could not be cryptographically bound back to the sealed evaluation run it claims to come from " +
    "— the file, run id, or combined hash did not match what the evaluation sealed. Without that binding there " +
    "is no proof the content being written is the exact content a held-out evaluation (or a human) actually " +
    "reviewed.",
  internal_error:
    "The guard failed on an unrelated exception while trying to reach a decision, instead of returning allow, " +
    "block, or pending. This path fails closed on purpose — an internal error is never treated as \"no problem " +
    "found\".",
  classification_failure:
    "The guard returned a block or pending reason this reporter does not recognize. That gap is itself worth " +
    "surfacing: this reporter's reason vocabulary may be out of date, or an upstream change altered the shape " +
    "of a decision this reporter was not updated for. If this appeared right after a Coach deployment while " +
    "other OMP sessions were open, those sessions are still running the previous build — restart them and this " +
    "reason will render with its proper explanation.",
  pending_review:
    "The secret scanner flagged a value as REVIEW — pattern-shaped but not high-confidence enough to hard-block " +
    "outright. It needs a human to look at the actual value once, since only a human can reliably tell a " +
    "placeholder from a live credential here.",
  pending_degraded:
    "The secret or portability scanner could not fully inspect this payload (excessive nesting, a circular " +
    "reference, or an unsupported value shape) and is reporting itself as degraded. A degraded scan's silence " +
    "is not evidence of safety — it means part of the content was never actually checked.",
  pending_approval:
    "This exact mutation already has, or now needs, a human-reviewed approval request in flight. It cannot " +
    "proceed until that specific request is explicitly approved — nothing about a pending request auto-expires " +
    "into an allow.",
  package_integrity:
    "The reviewed enforcement package (`index.ts` plus every `src/*.ts` file) no longer matches the hash this " +
    "process pinned in memory at load time. This is expected right after a sanctioned out-of-band deployment " +
    "— the running process still has the old code loaded and has not yet been restarted to pick up the new, " +
    "reviewed bytes. If no deployment happened, treat this as tampering: something modified the coach's own " +
    "protected source outside the documented procedure, and it must be investigated BEFORE restarting the " +
    "session — a restart would simply start trusting whatever now sits on disk.",
};

const PENDING_APPROVE_COMMAND_CLASSES: Record<string, true> = {
  pending_review: true,
  pending_degraded: true,
  pending_approval: true,
};

function recommendedAction(evt: BlockReportEvent, cls: string): string {
  switch (cls) {
    case "self_mutation":
      return (
        "There is no `/coach approve` path for a self-mutation target — none exists to run. Any change to the " +
        "coach's own protected files must go through the documented out-of-band procedure in TECHNICAL.md " +
        "(isolated candidate build, tests, human review of the full diff, and one manual atomic copy performed " +
        "outside this session)."
      );
    case "secrets_critical":
      return (
        "No approval can authorize this exact content — that is deliberate, not an oversight. Apply the Fix " +
        "listed under \"What each finding means\" above (remove the credential; use the project's secret store; " +
        "rotate if it may already be exposed), then simply RETRY the same operation: the retry is re-scanned " +
        "from scratch, and clean content allows itself with no approval step at all."
      );
    case "portability":
      return (
        "No approval can authorize this exact content — that is deliberate, not an oversight. Apply the Fix " +
        "listed under \"What each finding means\" above (replace machine-specific values with portable ones), " +
        "then simply RETRY the same operation: the retry is re-scanned from scratch, and clean content allows " +
        "itself with no approval step at all."
      );
    case "grant_lifecycle":
      return (
        "The approval behind this attempt is no longer usable (rejected, already consumed, still in flight, or " +
        "mismatched). Retry the original edit to create a fresh approval request, then have a human review and " +
        "approve that new request."
      );
    case "content_binding":
      return "Re-run the sealed evaluation for this candidate so the write is backed by a fresh, verifiable seal, then retry.";
    case "internal_error":
    case "classification_failure":
      return (
        "Simplify the command that triggered this (smaller payload, fewer targets) and retry; if it keeps " +
        "failing, report this as a bug, including the request id and tool name above."
      );
    case "package_integrity":
      return (
        "If a human just completed the documented out-of-band deployment procedure in TECHNICAL.md (isolated " +
        "candidate build, human review of the diff, one atomic copy, re-pinned manifest hashes), this is " +
        "expected — restart OMP so this process reloads the updated Coach package. If no deployment happened, " +
        "do NOT restart: investigate the drifted files listed above for tampering first."
      );
    default:
      break;
  }
  if (PENDING_APPROVE_COMMAND_CLASSES[cls]) {
    if (!evt.requestId) {
      return "A human needs to review and approve this pending request; no request id was captured on this event.";
    }
    // Standalone fenced block (never inline backticks) so the command is
    // copyable verbatim from a Plannotator-rendered report.
    return [
      "Run the following command to review and approve this specific pending request:",
      "",
      "```text",
      `/coach approve ${evt.requestId}`,
      "```",
    ].join("\n");
  }
  return (
    "Simplify the command that triggered this (smaller payload, fewer targets) and retry; if it keeps failing, " +
    "report this as a bug, including the request id and tool name above."
  );
}

/**
 * The one-line instruction the BLOCKED AGENT itself should follow to resolve
 * this event — rendered into both the reason string (so the driving model
 * sees it without opening anything) and the report (for the human supervising
 * it). Two honest shapes exist: fixable-content classes get
 * "solve-then-retry" (clean rewrites allow automatically — no bypass exists
 * or is needed), while approval-gated classes point at the exact approve
 * command. Empty for classes where the human must act outside the session
 * (self_mutation, package_integrity) or nothing actionable applies.
 */
export function agentSolveHint(cls: string, requestId?: string): string {
  switch (cls) {
    case "secrets_critical":
      return (
        "Solve it now: remove/redact the flagged credential from your pending content (use the project secret " +
        "store instead), then retry the IDENTICAL operation — clean rewrites allow automatically. Never seek " +
        "a bypass for the original content."
      );
    case "portability":
      return (
        "Solve it now: replace every machine-specific value flagged above with a portable equivalent (relative " +
        "path, ~/ , config/env reference, public hostname), then retry the IDENTICAL operation — clean rewrites " +
        "allow automatically. If no portable form exists, revert the change instead of seeking a bypass."
      );
    case "pending_review":
    case "pending_approval":
    case "pending_degraded":
      return requestId
        ? `Solve path: a human must run /coach approve ${requestId} (or /coach reject); alternatively rewrite the content to be clean and retry to mint a fresh request.`
        : "";
    case "grant_lifecycle":
      return "Solve path: retrying mints a fresh approval request automatically; do not reuse the dead request id.";
    case "content_binding":
      return "Solve path: re-run the sealed evaluation for the corrected candidate, then retry the write against the fresh seal.";
    default:
      return "";
  }
}

/**
 * Per-rule explanation for the "What each finding means" subsection: what
 * the rule detects (`what`) and a concrete fix (`fix`). Covers every rule
 * id `secret-scan.ts`, `portability-lint.ts`, and the watchdog's
 * `package-integrity-drift` finding can emit. An id not listed here (a
 * future or third-party rule) falls back to {@link GENERIC_RULE_EXPLAINER}
 * rather than throwing — this map being incomplete is itself an honest gap,
 * not a crash.
 */
export const RULE_EXPLAINERS: Record<string, { what: string; fix: string }> = {
  "aws-access-key-id": {
    what: "Matches the shape of an AWS access key ID (`AKIA` followed by 16 characters).",
    fix: "Remove the key from the content and use the project's secret store or an environment variable instead; rotate the key if it may already be exposed.",
  },
  "aws-secret-access-key": {
    what: "Matches an `aws_secret_access_key`-style assignment holding a 40-character secret value.",
    fix: "Remove the secret from the content and use the project's secret store or an environment variable instead; rotate the key if it may already be exposed.",
  },
  "github-token": {
    what: "Matches a GitHub personal-access/OAuth/app token prefix (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`).",
    fix: "Remove the token from the content and use the project's secret store instead; revoke the token if it may already be exposed.",
  },
  "slack-token": {
    what: "Matches a Slack bot/user/app/legacy token prefix (`xoxb-`, `xoxp-`, `xoxa-`, `xoxr-`, `xoxs-`).",
    fix: "Remove the token from the content and use the project's secret store instead; revoke the token if it may already be exposed.",
  },
  "private-key-block": {
    what: "Matches a PEM private-key header (`-----BEGIN ... PRIVATE KEY-----`).",
    fix: "Remove the embedded private-key material entirely; keep keys in a dedicated secret manager or SSH agent, never inline in tracked content.",
  },
  jwt: {
    what: "Matches a JSON Web Token shape (three base64url segments separated by dots).",
    fix: "Remove the token; if it is a live session/auth token, treat it as compromised and invalidate it, then use a secret store instead of embedding it.",
  },
  "generic-api-key-assignment": {
    what: "Matches an `api_key = ...` / `apiKey: ...` style assignment whose value is not an obvious placeholder.",
    fix: "Remove the literal value and reference the key indirectly (environment variable name or secret-store key) instead.",
  },
  "bearer-token": {
    what: "Matches a `Bearer <token>` HTTP Authorization header value.",
    fix: "Remove the literal token and source it from the secret store or an environment variable at request time instead.",
  },
  "basic-auth-url": {
    what: "Matches credentials embedded directly in a URL (`https://user:pass@host/...`).",
    fix: "Remove the inline credentials from the URL; use a credential store or an environment variable the client reads at connect time.",
  },
  "sk-style-secret": {
    what: "Matches an `sk-...` style API secret prefix (OpenAI/Stripe-style key shape).",
    fix: "Remove the literal value and reference it indirectly (environment variable name or secret-store key) instead.",
  },
  "google-api-key": {
    what: "Matches the Google API key pattern (`AIza` followed by 35 characters).",
    fix: "Remove the key from the content and use the project's secret store or an environment variable instead; rotate the key if it may already be exposed.",
  },
  "high-entropy-string": {
    what: "A string long enough and random-looking enough (Shannon entropy above the scanner's threshold) to plausibly be a secret token, even though it matched no specific known pattern.",
    fix: "Confirm whether the value is a real secret; if so remove it and use the secret store, if not replace it with an obviously non-secret placeholder.",
  },
  "sensitive-key-name": {
    what: "The property's key name itself (`password`, `token`, `apiKey`, etc.) signals sensitive content, regardless of the value's shape.",
    fix: "Do not store the literal value under this key in tracked/managed content; reference it indirectly (environment variable name or secret-store key) instead.",
  },
  "absolute-home-path": {
    what: "Matches an absolute, machine-specific home-directory path (`/Users/<name>/...` or `/home/<name>/...`).",
    fix: "Replace the absolute path with a relative path, `~/`, or an environment variable so the content still works on a different machine or user.",
  },
  "email-address": {
    what: "Matches an email address embedded in the content.",
    fix: "Remove the specific email address or replace it with a placeholder/role alias; keep it only if it is intentionally public contact information.",
  },
  "internal-dns-name": {
    what: "Matches a hostname carrying a private/internal-network label (`.internal`, `.corp`, `.intra`, `.lan`, `.local`, `.home`, `.private`, `.localdomain`).",
    fix: "Replace the internal hostname with a placeholder, a configurable value, or a publicly resolvable name.",
  },
  "tenant-like-id": {
    what: "A tenant/account/channel/user-id-shaped key holds an opaque UUID- or token-like value — likely one specific tenant's identifier hardcoded into shared content.",
    fix: "Parameterize the identifier (config value, environment variable, or placeholder) instead of hardcoding one tenant's id.",
  },
  "hardcoded-provider-model": {
    what: "A provider/model selection key is hardcoded to one specific vendor or model name.",
    fix: "Make the provider/model selection configurable instead of hardcoding a specific vendor or model.",
  },
  "package-integrity-drift": {
    what: "This source file's on-disk content no longer matches the hash pinned in the approved package manifest.",
    fix: "If this follows a sanctioned out-of-band deployment, re-pin the manifest hash; otherwise treat the drift as tampering and investigate before restarting.",
  },
};

const GENERIC_RULE_EXPLAINER: { what: string; fix: string } = {
  what: "This finding's rule id has no specific explainer yet in this reporter.",
  fix: "Review the flagged value directly; treat it as sensitive/non-portable until it is understood, and add an entry to RULE_EXPLAINERS once it is.",
};

/**
 * Builds a short, value-safe one-line summary of up to `cap` findings —
 * `": <rule>[ <SEVERITY>] @ <basename(path)>; …"` — for splicing directly
 * into a terse guard `reason` string so it names *which* finding(s) fired,
 * at what severity, instead of only the reason class. Only ever reads
 * `rule`/`severity`/`path` (never a matched value), and uses `basename(path)`
 * rather than the full diagnostic path to keep the summary short. Returns
 * `""` when there are no findings, so callers can splice it in unconditionally.
 */
export function summarizeFindings(
  findings: Array<{ rule: string; severity?: string; path: string }> | undefined,
  cap: number = 3,
): string {
  if (!findings || findings.length === 0) return "";
  const shown = findings
    .slice(0, Math.max(cap, 0))
    .map((f) =>
      f.severity ? `${f.rule} [${f.severity}] @ ${basename(f.path)}` : `${f.rule} [BLOCKING] @ ${basename(f.path)}`,
    );
  const remaining = findings.length - shown.length;
  const shownPart = shown.join("; ");
  if (remaining <= 0) return `: ${shownPart}`;
  return shownPart ? `: ${shownPart} …+${remaining} more` : `: …+${remaining} more`;
}


/**
 * Renders a fixed-order plain-language Markdown report for one guard event.
 * Never receives, and therefore never renders, anything beyond
 * {@link BlockReportEvent}'s fields — in particular never a matched secret
 * value: `findings` only carries `rule`/`severity`/`path`.
 */
export function renderBlockReport(evt: BlockReportEvent): string {
  const cls = reasonClass(evt.reason);
  const title = CLASS_TITLES[cls] ?? CLASS_TITLES.classification_failure;
  const heading = evt.decision === "blocked" ? "Blocked" : "Pending";
  const lines: string[] = [];

  lines.push(`# ${heading}: ${title}`);
  lines.push("");

  lines.push("## Summary");
  lines.push("");
  lines.push(`- Decision: \`${evt.decision}\``);
  lines.push(`- Reason: \`${evt.reason}\``);
  if (evt.requestId) lines.push(`- Request id: \`${evt.requestId}\``);
  lines.push(`- Tool: \`${evt.toolName}\``);
  if (evt.operation) lines.push(`- Operation: \`${evt.operation}\``);
  if (evt.contentHash) lines.push(`- Content hash: \`${evt.contentHash}\``);
  lines.push(`- Occurred at: ${evt.occurredAt}`);
  if (evt.sessionHint) lines.push(`- Session: \`${evt.sessionHint}\``);
  lines.push("");

  if (evt.targetPaths.length > 0) {
    lines.push("## What was protected");
    lines.push("");
    for (const p of evt.targetPaths) lines.push(`- \`${p}\``);
    lines.push("");
  }

  if (evt.findings && evt.findings.length > 0) {
    lines.push("## Findings");
    lines.push("");
    lines.push("| rule | severity | path |");
    lines.push("| --- | --- | --- |");
    for (const f of evt.findings) {
      lines.push(`| ${f.rule} | ${f.severity ?? "BLOCKING"} | ${f.path} |`);
    }
    lines.push("");
    lines.push("### What each finding means");
    lines.push("");
    for (const f of evt.findings) {
      const explainer = RULE_EXPLAINERS[f.rule] ?? GENERIC_RULE_EXPLAINER;
      lines.push(`- **${f.rule}** — ${explainer.what} Fix: ${explainer.fix} (\`${f.path}\`)`);
    }
    lines.push("");
  }
  lines.push("");

  lines.push("## Why this matters");
  lines.push("");
  lines.push(CLASS_EXPLAINERS[cls] ?? CLASS_EXPLAINERS.classification_failure);
  lines.push("");

  lines.push("## Recommended next action");
  lines.push("");
  lines.push(recommendedAction(evt, cls));
  const solveHint = agentSolveHint(cls, evt.requestId);
  if (solveHint) {
    lines.push("");
    lines.push(`> **Agent directive:** ${solveHint}`);
  }
  lines.push("");
  lines.push("");

  return lines.join("\n");
}

/** Parses an ISO timestamp to epoch ms, falling back to the real current time when unparsable. Shared by the filename stamp and the aggregator's window clock so both treat an event's own `occurredAt` as its timing source of truth. */
function eventTimeMs(evt: BlockReportEvent): number {
  const parsed = new Date(evt.occurredAt);
  return Number.isNaN(parsed.getTime()) ? Date.now() : parsed.getTime();
}

function utcCompactTimestamp(evt: BlockReportEvent): string {
  // "2026-08-22T17:50:00.123Z" -> "20260822T175000123Z"
  return new Date(eventTimeMs(evt)).toISOString().replace(/[-:.]/g, "");
}

function ensureBlocksDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  chmodSync(dir, DIR_MODE);
}

/** Deletes the oldest files (by filename, which sorts chronologically thanks to the UTC-compact prefix) until at most `maxFiles` remain. */
function enforceRetention(dir: string, maxFiles: number): void {
  const entries = readdirSync(dir).filter((name) => name.endsWith(".md"));
  if (entries.length <= maxFiles) return;
  entries.sort();
  const excess = entries.length - maxFiles;
  for (const name of entries.slice(0, excess)) {
    rmSync(join(dir, name), { force: true });
  }
}

/**
 * Writes one block-report Markdown file into `blocksDir`, creating the
 * directory (0700) if needed, writing the file at 0600, and enforcing the
 * 100-file (default) retention cap by deleting the oldest files by name.
 */
export function writeBlockReport(blocksDir: string, evt: BlockReportEvent, maxFiles: number = DEFAULT_MAX_FILES): { path: string } {
  ensureBlocksDir(blocksDir);
  const cls = reasonClass(evt.reason);
  const stamp = utcCompactTimestamp(evt);
  const requestSuffix = evt.requestId ? `-${evt.requestId.slice(0, 8)}` : "";
  const fileName = `${stamp}-${cls}${requestSuffix}.md`;
  const path = join(blocksDir, fileName);
  const content = renderBlockReport(evt);
  writeFileSync(path, content, { mode: FILE_MODE });
  chmodSync(path, FILE_MODE);
  enforceRetention(blocksDir, maxFiles);
  return { path };
}

interface AggregationEntry {
  path: string;
  windowStart: number;
  events: BlockReportEvent[];
}

/**
 * Builds the report() closure used by callers (e.g. the tool-call handler)
 * to turn a guard decision into a written, human-visible artifact without
 * spamming a new file (and a new opener call) for every repeat of the same
 * block within a short window.
 *
 * Aggregation key: `reasonClass(reason)` plus `requestId` when present, so
 * two different pending requests in the same reason bucket never collapse
 * into one file, but repeats of the exact same block/pending event do.
 * The first event for a key within `windowMs` writes a new file and calls
 * `opener(path)` once (fire-and-forget, never awaited); later events for
 * the same still-open key append an entry to that same file and do not
 * re-open it. Once `windowMs` has elapsed between the window's first event
 * and a later one, the key resets and that later event starts a brand-new
 * file. The window clock is each event's own `occurredAt` (not wall-clock
 * time at the moment `report()` runs), so aggregation behavior is fully
 * determined by the events passed in — an unparsable `occurredAt` falls
 * back to the real current time.
 *
 * Failures anywhere in `report()` (write, opener, retention) are swallowed
 * — a broken filesystem or a throwing opener must never surface as an
 * exception to the guard's caller.
 */
export function createBlockReporter(deps: {
  blocksDir: () => string;
  opener?: (path: string) => void;
  windowMs?: number;
  maxFiles?: number;
}): { report(evt: BlockReportEvent): { path?: string; opened: boolean } } {
  const windowMs = deps.windowMs ?? DEFAULT_WINDOW_MS;
  const maxFiles = deps.maxFiles ?? DEFAULT_MAX_FILES;
  const registry = new Map<string, AggregationEntry>();

  function aggregationKey(evt: BlockReportEvent): string {
    const cls = reasonClass(evt.reason);
    return evt.requestId ? `${cls}\u0000${evt.requestId}` : cls;
  }

  return {
    report(evt: BlockReportEvent): { path?: string; opened: boolean } {
      try {
        const key = aggregationKey(evt);
        const now = eventTimeMs(evt);
        const existing = registry.get(key);

        if (existing && now - existing.windowStart < windowMs) {
          existing.events.push(evt);
          try {
            const combined = existing.events.map(renderBlockReport).join("\n---\n\n");
            writeFileSync(existing.path, combined, { mode: FILE_MODE });
            chmodSync(existing.path, FILE_MODE);
          } catch {
            // Swallow: the first write already happened and was opened;
            // failing to persist a repeat entry must never throw out of
            // report().
          }
          return { path: existing.path, opened: false };
        }

        const blocksDir = deps.blocksDir();
        const { path } = writeBlockReport(blocksDir, evt, maxFiles);
        registry.set(key, { path, windowStart: now, events: [evt] });

        let opened = false;
        if (deps.opener) {
          try {
            deps.opener(path);
            opened = true;
          } catch {
            // Swallow: the report file exists regardless of whether a
            // human-facing opener could be launched for it.
          }
        }
        return { path, opened };
      } catch {
        // Swallow: writer failures (permissions, disk full, etc.) must
        // never throw out of report() and back into the guard's caller.
        return { opened: false };
      }
    },
  };
}

/**
 * Turns an already-failed `verifyPackageIntegrity` result into a
 * self-explanatory `BlockReportEvent` plus a plain-language reason suffix,
 * so a bare `package_integrity:hash_mismatch` / `package_integrity:
 * missing_or_unreadable` reason string does not leave a human guessing
 * whether this is an expected post-deployment restart-pending state or
 * actual tampering.
 *
 * Pure given its inputs: never mutates anything and never touches the
 * ledger, the guard, or any secret-shaped value. The one filesystem read
 * it performs — recomputing the on-disk manifest hash via
 * `buildPackageManifest` — happens only when `opts.packageRoot` is given
 * AND `result.reason === "hash_mismatch"` (`missing_or_unreadable` has no
 * on-disk manifest to recompute), and a failing recompute degrades to
 * omitting the on-disk hash rather than throwing out of this function.
 * `mismatchedPaths` are reported as `package-integrity-drift` findings
 * (relative source paths only, never file content); the two hashes are
 * hashes of *this package's own reviewed source*, not secret-shaped
 * values, so surfacing them is safe.
 */
export function describeIntegrityBlock(
  result: Extract<PackageIntegrityResult, { ok: false }>,
  opts: { inProcessHash?: string; packageRoot?: string; toolName?: string; occurredAt?: string } = {},
): { evt: BlockReportEvent; reasonSuffix: string } {
  const reason = `package_integrity:${result.reason}`;
  const mismatchedPaths = result.reason === "hash_mismatch" ? result.mismatchedPaths : [];

  let onDiskHash: string | undefined;
  if (result.reason === "hash_mismatch" && opts.packageRoot) {
    try {
      onDiskHash = buildPackageManifest(opts.packageRoot).combinedHash;
    } catch {
      onDiskHash = undefined;
    }
  }

  const findings = mismatchedPaths.map((path) => ({ rule: "package-integrity-drift", path }));

  const evt: BlockReportEvent = {
    decision: "blocked",
    reason,
    toolName: opts.toolName ?? "package_integrity_check",
    targetPaths: mismatchedPaths,
    findings: findings.length > 0 ? findings : undefined,
    occurredAt: opts.occurredAt ?? new Date().toISOString(),
  };

  const parts: string[] = [];
  if (opts.inProcessHash || onDiskHash) {
    const pinned = opts.inProcessHash ? opts.inProcessHash.slice(0, 12) : "unknown";
    const onDisk = onDiskHash ? onDiskHash.slice(0, 12) : "unavailable";
    parts.push(`pinned ${pinned} vs on-disk ${onDisk}`);
  }
  if (mismatchedPaths.length > 0) {
    parts.push(`drifted: ${mismatchedPaths.join(", ")}`);
  }
  parts.push(
    "if this follows a sanctioned out-of-band deployment, restart OMP to load the updated Coach package; " +
      "if not, investigate for tampering before restarting",
  );

  return { evt, reasonSuffix: ` — ${parts.join("; ")}.` };
}
