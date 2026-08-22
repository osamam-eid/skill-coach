/**
 * Classifies a tool call as a protected mutation (or not).
 *
 * Protected surfaces: every `manage_skill` call, every skill-bearing `learn`
 * call, every `write`/`edit` call whose target resolves inside the OMP
 * agent directory or the current project's `<cwd>/.omp` directory, and any
 * source-mutating `xd://ast_edit` or `xd://lsp` (rename/rename_file/applied
 * code_actions) call whose real target path resolves the same way. Every
 * other `xd://` device (recall, retain, reflect, browser, security_scan,
 * debug, generate_image, MCP-backed tools, ...) is never treated as a
 * filesystem path — only the two source-mutating devices above are
 * interpreted. No network, provider, or config-file access — pure
 * classification over the tool name and its already-decoded input.
 *
 * Additive Stage-4 hardening: `describeShellMutation` (bottom of this file)
 * closes the bash/eval bypass for the same protected surfaces above, minus
 * the exempted extension package directory — see its doc comment.
 */

import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative } from "node:path";
import { canonicalizeTarget, isHardlinkAmbiguous, isProtectedPath, PathGuardError } from "./path-guard.ts";
import type { MutationDescriptor, MutationOperation } from "./types.ts";

export class MutationDescriptorError extends Error {
  readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "MutationDescriptorError";
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

export interface MutationContext {
  cwd: string;
  agentDir: string;
}

const EDIT_HEADER_RE = /^\[(.+?)#[0-9A-Fa-f]{4}\]\s*$/gm;
const EDIT_MOVE_RE = /^MV\s+(.+?)\s*$/gm;
const WRITE_WRAPPER_RE = /^\[(.+)#[0-9A-Fa-f]{4}\]$/s;
const HINDSIGHT_MUTATION_RE =
  /(?:^|_)hindsight_(?:create|update|delete|clear)_(?:directive|mental_model)(?:$|_)/;
const XD_DEVICE_WRITE_RE = /^xd:\/\/([\w.-]+)\/?$/;
const UNSAFE_SCHEME_RE = /^([a-z][a-z0-9+.-]{1,15}):\/\//i;

/**
 * lsp actions whose mutation depends on `apply`, and the shape of that
 * dependency: `rename` mutates unless explicitly previewed (`apply:
 * false`); `code_actions` only mutates when explicitly applied (`apply:
 * true`); `rename_file` always mutates (no non-mutating form).
 */
const LSP_MUTATES_UNLESS_PREVIEWED = new Set(["rename"]);
const LSP_MUTATES_ONLY_WHEN_APPLIED = new Set(["code_actions"]);

function normalizeToolName(toolName: string): string {
  return toolName.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Stable JSON encoding (recursively sorted object keys) for hashing. */
function canonicalStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  const encode = (v: unknown): string => {
    if (v === undefined) return "null";
    if (v === null || typeof v === "number" || typeof v === "boolean") return JSON.stringify(v);
    if (typeof v === "string") return JSON.stringify(v);
    if (typeof v === "bigint") return JSON.stringify(v.toString());
    if (typeof v === "function" || typeof v === "symbol") {
      throw new TypeError(`cannot canonicalize value of type "${typeof v}"`);
    }
    if (Array.isArray(v)) {
      return `[${v.map((item) => encode(item)).join(",")}]`;
    }
    if (typeof v === "object") {
      if (seen.has(v)) throw new TypeError("cannot canonicalize a circular structure");
      seen.add(v);
      const keys = Object.keys(v as Record<string, unknown>).sort();
      const body = keys.map((k) => `${JSON.stringify(k)}:${encode((v as Record<string, unknown>)[k])}`).join(",");
      return `{${body}}`;
    }
    throw new TypeError(`cannot canonicalize value of type "${typeof v}"`);
  };
  return encode(value);
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === `"` || first === `'`) && last === first) return trimmed.slice(1, -1);
  }
  return trimmed;
}

function extractEditTargetPaths(patch: string): string[] {
  const paths: string[] = [];
  for (const match of patch.matchAll(EDIT_HEADER_RE)) {
    const path = match[1]?.trim();
    if (path) paths.push(path);
  }
  for (const match of patch.matchAll(EDIT_MOVE_RE)) {
    const destination = match[1] ? stripMatchingQuotes(match[1]) : "";
    if (destination.length > 0) paths.push(destination);
  }
  return paths;
}

function normalizeWriteTarget(raw: string): string {
  const wrapped = WRITE_WRAPPER_RE.exec(raw.trim());
  return wrapped?.[1]?.trim() || raw.trim();
}

/**
 * Reject targets that use a scheme this module cannot safely resolve as a
 * filesystem path. `conflict://` is always rejected outright (an
 * unresolved merge-conflict marker, never a real target); any other
 * unrecognized `scheme://` prefix is rejected the same way — fail closed
 * rather than letting `canonicalizeTarget` mangle it into a nonsense local
 * path that then silently evaluates as "not protected".
 */
function rejectUnsafeSchemeTargets(toolName: string, rawPaths: string[]): void {
  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("conflict://")) {
      throw new MutationDescriptorError("conflict:// mutation targets cannot be resolved safely");
    }
    const match = UNSAFE_SCHEME_RE.exec(trimmed);
    if (match) {
      throw new MutationDescriptorError(
        `mutation target for tool "${toolName}" uses an unrecognized "${match[1]}://" scheme and cannot be ` +
          "resolved as a filesystem path; failing closed",
      );
    }
  }
}

/**
 * Decode the JSON args object dispatched to an `xd://<device>` call
 * (`content` on a `write` call, or the whole `input` for a hypothetical
 * native tool call). Unparseable/absent payloads fail closed: we cannot
 * tell whether the call mutates a protected path, so we never fall
 * through to "not protected".
 */
function parseXdArgs(toolName: string, device: string, content: unknown): Record<string, unknown> {
  if (isPlainRecord(content)) return content;
  if (typeof content === "string") {
    try {
      const parsed = JSON.parse(content);
      if (isPlainRecord(parsed)) return parsed;
    } catch {
      // falls through to the shared failure below
    }
  }
  throw new MutationDescriptorError(
    `xd://${device} call for tool "${toolName}" has an unparseable JSON payload; failing closed`,
  );
}

/** First path segment run before any glob metacharacter (`* ? { } [ ]`). */
function globLiteralPrefix(pattern: string): string {
  const segments = pattern.split(/[\\/]+/);
  const literal: string[] = [];
  for (const segment of segments) {
    if (/[*?{}[\]]/.test(segment)) break;
    literal.push(segment);
  }
  return literal.join("/");
}

/**
 * Canonicalize each raw target and return the first one that resolves
 * inside a protected directory, or is unresolvable (fail closed).
 * `undefined` means every target is an ordinary, resolvable, non-protected
 * path.
 */
function findProtectedTarget(rawTargets: string[], ctx: MutationContext): string | undefined {
  for (const raw of rawTargets) {
    let canonical: string;
    try {
      canonical = canonicalizeTarget(raw, ctx.cwd);
    } catch {
      return raw;
    }
    if (isProtectedPath(canonical, ctx.cwd, ctx.agentDir)) return canonical;
  }
  return undefined;
}

/**
 * Structural rewrites staged via `xd://ast_edit`. Every call reaching here
 * only *stages* a proposal — see `describeXdDeviceWrite` for why
 * `xd://resolve`/`xd://reject` (the apply/discard step) are not separately
 * classified. A protected target is hard-blocked outright (never a
 * pending/approvable grant): ast-grep's pattern/template payload has no
 * reviewable diff surface for the coach's approval flow, so the only path
 * forward is redoing the change through `write`/`edit`.
 */
function describeAstEditMutation(
  toolName: string,
  device: string,
  content: unknown,
  ctx: MutationContext,
): MutationDescriptor | null {
  const args = parseXdArgs(toolName, device, content);
  const rawPaths = Array.isArray(args.paths)
    ? args.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    : [];
  if (rawPaths.length === 0) {
    throw new MutationDescriptorError(
      `xd://ast_edit call for tool "${toolName}" is missing a "paths" list; failing closed`,
    );
  }

  const literalTargets = rawPaths.map((raw) => {
    const prefix = globLiteralPrefix(raw.trim());
    return prefix.length > 0 ? prefix : ctx.cwd;
  });

  const protectedTarget = findProtectedTarget(literalTargets, ctx);
  if (protectedTarget === undefined) return null;

  throw new MutationDescriptorError(
    `xd://ast_edit targets a protected path ("${protectedTarget}"); structural rewrites cannot be routed ` +
      'through Skill Coach\'s approval flow for protected targets — use the "write"/"edit" tool (the governed ' +
      "edit path) instead.",
  );
}

function isLspActionMutating(action: string, args: Record<string, unknown>): boolean {
  if (action === "rename_file") return true;
  if (LSP_MUTATES_UNLESS_PREVIEWED.has(action)) return args.apply !== false;
  if (LSP_MUTATES_ONLY_WHEN_APPLIED.has(action)) return args.apply === true;
  return false;
}

/**
 * Symbol-aware mutations dispatched via `xd://lsp`: `rename`/`code_actions`
 * (only when actually applied — see `isLspActionMutating`) and
 * `rename_file` (always applies). Every other action (`definition`,
 * `references`, `hover`, `symbols`, `diagnostics`, the raw `request`
 * escape hatch, ...) is read-only or opaque and is intentionally left
 * unclassified (`null`) — parsing the raw LSP protocol payload of
 * `request` is out of scope for a misuse/accidental-mutation boundary.
 */
function describeLspMutation(
  toolName: string,
  device: string,
  content: unknown,
  ctx: MutationContext,
): MutationDescriptor | null {
  const args = parseXdArgs(toolName, device, content);
  const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
  if (!isLspActionMutating(action, args)) return null;

  const file = typeof args.file === "string" ? args.file.trim() : "";
  if (file.length === 0) {
    throw new MutationDescriptorError(
      `xd://lsp "${action}" call for tool "${toolName}" is missing a target "file"; failing closed`,
    );
  }

  const rawTargets = [file];
  if (action === "rename_file") {
    const newName = typeof args.new_name === "string" ? args.new_name.trim() : "";
    if (newName.length === 0) {
      throw new MutationDescriptorError(
        `xd://lsp "rename_file" call for tool "${toolName}" is missing "new_name"; failing closed`,
      );
    }
    rawTargets.push(isAbsolute(newName) ? newName : join(dirname(file), newName));
  }

  const protectedTarget = findProtectedTarget(rawTargets, ctx);
  if (protectedTarget === undefined) return null;

  throw new MutationDescriptorError(
    `xd://lsp "${action}" targets a protected path ("${protectedTarget}"); symbol-aware mutations cannot be ` +
      'routed through Skill Coach\'s approval flow for protected targets — use the "write"/"edit" tool (the ' +
      "governed edit path) instead.",
  );
}

/**
 * Dispatch a `write` call whose `path` is `xd://<device>`. Only the two
 * source-mutating devices are interpreted; every other device (including
 * `xd://resolve`/`xd://reject`) is explicitly handled and returns `null`
 * rather than falling through to generic filesystem-path logic — an
 * `xd://` device name must never be canonicalized as though it were a
 * relative path.
 */
function describeXdDeviceWrite(
  toolName: string,
  device: string,
  content: unknown,
  ctx: MutationContext,
): MutationDescriptor | null {
  if (device === "resolve" || device === "reject") {
    // Protection is enforced at ast_edit/lsp STAGE time (above), where the
    // real target paths are visible. A protected stage attempt is
    // hard-blocked there and therefore never actually staged, so by the
    // time xd://resolve/xd://reject runs there is no independently visible
    // target path here to classify. Documented Stage 1 assumption
    // (misuse/accidental-mutation boundary) — this does NOT defend against
    // an adversarial actor tampering with the ast-grep staging area out of
    // band between calls; see tests/security-core.test.ts for the covered
    // scenario.
    return null;
  }
  if (device === "ast_edit") return describeAstEditMutation(toolName, device, content, ctx);
  if (device === "lsp") return describeLspMutation(toolName, device, content, ctx);
  // Every other xd:// device (recall, retain, reflect, browser,
  // security_scan, debug, generate_image, mcp__*, ...) is not a filesystem
  // write and is never treated as one.
  return null;
}

function isSkillBearingLearn(record: Record<string, unknown> | undefined): boolean {
  if (!record) return false;
  const skill = record.skill;
  if (isPlainRecord(skill)) {
    return typeof skill.name === "string" && skill.name.trim().length > 0;
  }
  return false;
}

function safeCanonicalizeOrRaw(raw: string, cwd: string): string {
  try {
    return canonicalizeTarget(raw, cwd);
  } catch {
    return raw;
  }
}

function skillTargetPath(name: string, ctx: MutationContext): string {
  const normalized = name.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(normalized)) {
    throw new MutationDescriptorError(`invalid managed skill name "${name}"`);
  }
  return join(ctx.agentDir, "managed-skills", normalized, "SKILL.md");
}

function extractSkillPaths(record: Record<string, unknown> | undefined, ctx: MutationContext): string[] {
  if (!record) return [];
  const skillRecord = isPlainRecord(record.skill) ? record.skill : record;
  for (const field of ["path", "skillPath", "skill_path", "file", "filePath"]) {
    const value = skillRecord[field];
    if (typeof value === "string" && value.length > 0) return [safeCanonicalizeOrRaw(value, ctx.cwd)];
  }
  for (const field of ["skill", "skillName", "skill_name", "name"]) {
    const value = skillRecord[field];
    if (typeof value === "string" && value.length > 0) return [skillTargetPath(value, ctx)];
  }
  throw new MutationDescriptorError("skill-bearing mutation is missing a valid skill target");
}

function buildDescriptor(
  toolName: string,
  operation: MutationOperation,
  targetPaths: string[],
  contentSource: unknown,
  input: unknown,
): MutationDescriptor {
  let contentHash: string;
  try {
    contentHash = sha256Hex(canonicalStringify(contentSource));
  } catch (err) {
    throw new MutationDescriptorError(
      `failed to canonicalize mutation content for tool "${toolName}": ${(err as Error).message}`,
      { cause: err },
    );
  }
  return { toolName, operation, targetPaths, contentHash, scanPayload: input };
}

/**
 * Resolve `rawPaths` against `ctx.cwd`, unconditionally protecting the call
 * when none can be resolved (fail closed: an unresolvable write/edit target
 * is treated as protected, never silently passed through).
 */
function buildFileDescriptor(
  toolName: string,
  operation: MutationOperation,
  rawPaths: string[],
  contentSource: unknown,
  input: unknown,
  ctx: MutationContext,
): MutationDescriptor | null {
  if (rawPaths.length === 0) {
    return buildDescriptor(toolName, operation, ["<unresolved-target>"], contentSource, input);
  }
  rejectUnsafeSchemeTargets(toolName, rawPaths);


  let targetPaths: string[];
  try {
    targetPaths = rawPaths.map((raw) => canonicalizeTarget(raw, ctx.cwd));
  } catch (err) {
    if (err instanceof PathGuardError) {
      throw new MutationDescriptorError(
        `failed to canonicalize target path for tool "${toolName}": ${err.message}`,
        { cause: err },
      );
    }
    throw err;
  }

  const protectedCall = targetPaths.some((p) => isProtectedPath(p, ctx.cwd, ctx.agentDir));
  if (!protectedCall) return null;

  return buildDescriptor(toolName, operation, targetPaths, contentSource, input);
}

/**
 * Classify a tool call. Returns `null` when the call is not a protected
 * mutation. Throws {@link MutationDescriptorError} when the call's
 * protection status or content cannot be safely determined — callers MUST
 * treat a thrown error as blocked, never as "not protected".
 */
export function describeMutation(
  toolName: string,
  input: unknown,
  ctx: MutationContext,
): MutationDescriptor | null {
  try {
    const norm = normalizeToolName(toolName);
    const record = isPlainRecord(input) ? input : undefined;

    if (norm === "manage_skill") {
      return buildDescriptor(toolName, "manage_skill", extractSkillPaths(record, ctx), input, input);
    }

    if (norm === "learn") {
      if (!isSkillBearingLearn(record)) return null;
      return buildDescriptor(toolName, "learn", extractSkillPaths(record, ctx), input, input);
    }

    if (HINDSIGHT_MUTATION_RE.test(norm)) {
      const id =
        record &&
        ["directiveId", "directive_id", "mentalModelId", "mental_model_id", "id"].find(
          (key) => typeof record[key] === "string" && (record[key] as string).length > 0,
        );
      const targetId = id ? (record![id] as string) : "new";
      const targetKind = norm.includes("mental_model") ? "mental-model" : "directive";
      return buildDescriptor(toolName, "hindsight", [`hindsight:${targetKind}:${targetId}`], input, input);
    }

    if (norm === "write") {
      const rawPath = record && typeof record.path === "string" ? normalizeWriteTarget(record.path) : "";
      const xdMatch = rawPath ? XD_DEVICE_WRITE_RE.exec(rawPath) : null;
      if (xdMatch) {
        return describeXdDeviceWrite(toolName, xdMatch[1]!.toLowerCase(), record?.content, ctx);
      }
      const raw = rawPath ? [rawPath] : [];
      const content = record?.content;
      return buildFileDescriptor(toolName, "write", raw, content, { content }, ctx);
    }

    if (norm === "ast_edit") {
      return describeAstEditMutation(toolName, "ast_edit", input, ctx);
    }

    if (norm === "lsp") {
      return describeLspMutation(toolName, "lsp", input, ctx);
    }

    if (norm === "edit") {
      const patch = record && typeof record.input === "string" ? record.input : "";
      const raw = patch.length > 0 ? extractEditTargetPaths(patch) : [];
      const content = patch
        .split("\n")
        .filter((line) => line.startsWith("+"))
        .map((line) => line.slice(1))
        .join("\n");
      return buildFileDescriptor(toolName, "edit", raw, patch, { content }, ctx);
    }

    return null;
  } catch (err) {
    if (err instanceof MutationDescriptorError) throw err;
    throw new MutationDescriptorError(
      `failed to describe mutation for tool "${toolName}": ${(err as Error).message}`,
      { cause: err },
    );
  }
}

// ---------------------------------------------------------------------------
// Stage 4 hardening: bash/eval shell-mutation interception.
//
// `describeMutation` above only ever sees the *tool call* shape OMP
// dispatches for `write`/`edit`/`manage_skill`/`learn`/hindsight/`xd://`
// devices — a protected-surface mutation issued instead through `bash` or
// `eval` (e.g. `cp secret.md ~/.omp/agent/skills/x/SKILL.md`, or Python's
// `Path(...).write_text(...)`) never reaches any of those branches and
// falls through to `return null` (not protected). `describeShellMutation`
// closes that bypass for the exact same protected-asset set `isProtectedPath`
// already defines (the whole OMP agent directory plus `<cwd>/.omp`), with
// one deliberate carve-out: `<agentDir>/extensions/skill-coach/` (this
// package's own installed copy) stays exempt, because it is governed by a
// *different*, already-documented control — the reviewed hash-pin
// (`bundle-integrity.ts#verifyPackageIntegrity`/`verifyCoachBundle`) plus
// restart deployment procedure, recorded via `deployment-audit.ts`. Nothing
// else currently protected by `isProtectedPath` is newly exempted here.
//
// This is a best-effort heuristic scanner, not a parser: it cannot fully
// understand arbitrary shell or code syntax, so it is deliberately biased
// toward over-blocking. A call is classified protected iff (a) it contains
// at least one path-shaped substring that resolves inside the protected
// set (minus the exemption above), AND (b) the same string contains ANY
// write-indicator token *anywhere* — no proximity requirement between the
// two. A protected path with zero write indicators (e.g. `cat`, `grep`,
// Python's `read_text`) is left unclassified (`undefined`), matching
// `describeMutation`'s "not protected" contract. Unlike `describeMutation`,
// this function never throws: an unresolvable candidate path is simply
// dropped rather than failing the whole call closed — the conservative
// choice that *is* enforced is the co-occurrence rule above (blocking a
// rare read is acceptable; silently missing a write is not), not a demand
// that every substring in an arbitrary command/code string canonicalize.
// ---------------------------------------------------------------------------

const SHELL_TOOL_NAMES: Record<string, true> = { bash: true, eval: true };

/** Hard cap on how much collected string content one call scans, bounding cost for pathological inputs (huge heredocs, embedded file contents, ...). */
const MAX_SHELL_SCAN_CHARS = 200_000;

/** Absolute (`/...`) or home-relative (`~` / `~/...`) path-shaped runs. Intentionally liberal — see module doc above. */
const ABS_OR_HOME_PATH_RE = /~(?:\/[^\s"'`)]*)?|\/[^\s"'`)]+/g;

/** Bare relative `.omp` (or `.omp/...`) segments, joined against `cwd` by the caller. */
const RELATIVE_OMP_RE = /(^|[\s"'`(=])(\.omp(?:\/[^\s"'`)]*)?)/g;

/**
 * Destination-aware shell/eval classification ladder (Stage-5 hardening).
 *
 * `describeShellMutation` no longer asks "does a write-ish token appear
 * ANYWHERE in the same haystack as a protected path" (that co-occurrence
 * test misclassified pure reads — `cp ~/.omp/agent/SKILL.md /tmp/x`,
 * `tar -czf /tmp/b.tgz ~/.omp/agent`, `cat ~/.omp/agent/f > /tmp/out` — as
 * writes merely because a write-capable verb and a protected path shared a
 * command string). It now asks, per logical command segment, whether a
 * write-capable verb's *destination argument* — not just any argument —
 * canonicalizes into a protected root. Three-way verdict, first match wins:
 *
 *   1. MUTATING  — a write indicator is bound to a protected destination
 *      (real top-level `>`/`>>` redirect target; `tee`/destination of
 *      `cp`/`mv`/`rsync`/`install`/`ln`; every argument of `rm`/`mkdir`/
 *      `touch`/`chmod`/`chown`/`truncate`; `sed -i`; `dd of=`; `tar`/
 *      `unzip` extraction or archive-creation destinations; `find -delete`
 *      or `-exec <write-verb>`) => `write` descriptor, same as before.
 *   2. READ_ONLY — every segment touching a protected path is a known
 *      read-only form (`cat`/`head`/`tail`/`grep`/`rg`/`ls`/`stat`/`file`/
 *      `wc`/`jq`/`diff`/`du`/`tree`/`find` without `-delete`/write-`-exec`/
 *      `sed` without `-i`) with any redirects/destinations landing OUTSIDE
 *      the protected set, OR the protected path is only ever a *source*
 *      argument to a destination-verb whose actual destination resolves
 *      elsewhere (the `cp`/`tar -czf` cases above) => `undefined`, exactly
 *      like a call that never mentioned a protected path.
 *   3. UNKNOWN   — protected path present but neither 1 nor 2 can be
 *      proven (unrecognized verb, ambiguous flag combination, `eval` code
 *      whose write/read shape can't be determined) => descriptor with
 *      `operation: "unknown"`. The guard mints a blocking, approvable
 *      request for this — never a silent allow, never an unconditional
 *      hard block.
 *
 * Compound-command rule: the command string is split into logical
 * segments on top-level (quote- and paren-aware) `&&`/`||`/`;`/`|`/
 * newline boundaries, plus every `$(...)`/backtick subshell is recursively
 * flattened into its own segments. ANY segment landing on MUTATING makes
 * the whole call MUTATING (defeats `cat safe; rm protected` and
 * `$(rm protected)` evasion): the loop below returns "mutating" the
 * instant it sees one, before ever considering the remaining segments'
 * verdicts. A segment is never trusted as READ_ONLY merely because it
 * *contains* a redirect-looking `>` inside a quoted string — the redirect
 * scanner tracks quote state and only recognizes a real, unquoted `>`/`>>`
 * as an operator, so `echo "Done > stdout"` never contributes a
 * destination candidate from that decoy.
 *
 * This is still a best-effort heuristic scanner, not a shell parser: it
 * cannot execute arbitrary shell grammar, so anything it cannot cleanly
 * prove read-only lands in UNKNOWN rather than being silently allowed —
 * the same "biased toward over-blocking" posture as before, just no
 * longer indiscriminate about which class of call gets escalated all the
 * way to an unconditional `write`.
 */

type ShellVerdict = "mutating" | "read-only" | "unknown" | "none";

/** Verbs whose EVERY non-flag argument is itself a mutation target (no separate "source" role). */
const ALL_ARGS_ARE_TARGETS_VERBS: Record<string, true> = {
  rm: true,
  mkdir: true,
  touch: true,
  chmod: true,
  chown: true,
  truncate: true,
  tee: true,
};

/** Verbs where only the LAST non-flag argument (or an explicit `-t`/`--target-directory=` value) is the destination; earlier arguments are sources being read, not written. */
const LAST_ARG_IS_DEST_VERBS: Record<string, true> = { cp: true, mv: true, rsync: true, install: true, ln: true };

/** Verbs that never write a protected path themselves; a redirect/`tee`/etc. downstream of one is caught independently. */
const BASH_READ_ONLY_VERBS: Record<string, true> = {
  cat: true,
  head: true,
  tail: true,
  grep: true,
  rg: true,
  ls: true,
  stat: true,
  file: true,
  wc: true,
  jq: true,
  diff: true,
  du: true,
  tree: true,
};

/**
 * JS/Python write-primitive call shapes. Mirrors the pre-Stage-5
 * `WRITE_INDICATOR_RE`'s eval-side tokens, minus the bare `replace\(` token
 * (a generic `.replace(` string method call is not a filesystem write —
 * only `os.replace(...)`, the POSIX rename-with-overwrite syscall wrapper,
 * is) and minus every bash coreutils token (bash gets its own
 * verb/destination-aware ladder above, not a presence test).
 */
const EVAL_WRITE_PRIMITIVE_RE =
  /write_text|writeFileSync|writeFile\(|appendFile\(|Bun\.write|\bshutil\b|os\.remove|os\.rename|os\.replace\(|(?<!['"`])os\.link\(|(?<!['"`])linkSync\(|\bunlink\b|\brmtree\b|(?<!['"`])open\([^)]*["'](?=[^"']*[wax+])[rwaxbt+]{1,4}["']/;

/**
 * JS/Python read-only call shapes: presence of one of these (and no write
 * primitive — `EVAL_WRITE_PRIMITIVE_RE` is always checked first) resolves
 * a call to READ_ONLY rather than UNKNOWN. The trailing `open\(` alternative
 * is intentionally bare (no mode-string requirement): `open("path")` and
 * `open("path", "r")` both default to/declare read mode with no separate
 * write-shaped mode string for the write regex's stricter pattern to key
 * off, but by the time this regex runs, any `open(...)` call that DID
 * carry a write-capable mode has already matched `EVAL_WRITE_PRIMITIVE_RE`
 * and returned "mutating" upstream — so every `open(` reaching here is,
 * by elimination, not a write.
 */
const EVAL_READ_PRIMITIVE_RE =
  /read_text|readFileSync|readFile\(|os\.path\.exists|\.exists\(\)|\blistdir\b|\bglob\.glob\b|JSON\.parse\(|(?<!['"`])open\(/;

/** Trailing punctuation a path-shaped regex match can pick up from surrounding prose/shell syntax (closing quotes/parens, sentence punctuation, ...). */
const TRAILING_PATH_PUNCTUATION_RE = /[),;:'"`\]}]+$/;

/**
 * Recursively collect every string leaf reachable from `value` (bounded
 * depth and total size) — deliberately liberal per the module doc: a
 * `bash` call's command lives at `input.command` and an `eval` call's code
 * at `input.code`, but nested fields (e.g. `env` on a `bash` call) are
 * scanned too rather than hardcoding just those two keys.
 */
function collectStrings(value: unknown, out: string[], budget: { remaining: number }, depth = 0): void {
  if (budget.remaining <= 0 || depth > 6) return;
  if (typeof value === "string") {
    if (value.length === 0) return;
    out.push(value);
    budget.remaining -= value.length;
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (budget.remaining <= 0) return;
      collectStrings(item, out, budget, depth + 1);
    }
    return;
  }
  if (isPlainRecord(value)) {
    for (const key of Object.keys(value)) {
      if (budget.remaining <= 0) return;
      collectStrings(value[key], out, budget, depth + 1);
    }
  }
}

/**
 * True if `target` (already canonicalized) falls inside this package's own
 * installed copy (`<agentDir>/extensions/skill-coach/`) — the one carve-out
 * from the protected set this function otherwise shares with
 * `isProtectedPath`. Fails closed (not exempt) if the exemption directory
 * itself cannot be resolved.
 *
 * Mirrors `isProtectedPath`/`isCoachSelfMutationTarget`'s hardlink
 * handling: `target`'s own path living inside the exempt directory is not
 * the end of the story. A hardlink has no path indirection, so a name
 * that lives entirely inside the exempt directory can still share an
 * inode with — and therefore alias the exact on-disk bytes of — a file
 * under one of the OTHER protected roots (e.g. a genuinely protected
 * `skills/omp-skill-coach/SKILL.md`). Left unchecked, that would classify
 * as exempt, `describeShellMutation` would return `undefined`, and the
 * write would silently corrupt the protected file's real content. The
 * hardlink scan below is deliberately scoped to the protected roots MINUS
 * the exempt directory itself (`excludeRoots`) — without that exclusion
 * every file legitimately living inside the exempt directory would
 * trivially "match itself" (it IS under `agentDir`) and the exemption
 * would never hold for anything. Fails closed (revokes the exemption) on
 * a truncated/inconclusive scan too, and if the other protected roots
 * cannot even be resolved to scope the scan.
 */
function isExemptExtensionPackageDir(target: string, agentDir: string, cwd: string): boolean {
  let exemptDir: string;
  try {
    exemptDir = canonicalizeTarget(join(agentDir, "extensions", "skill-coach"), cwd);
  } catch {
    return false;
  }
  const rel = relative(exemptDir, target);
  const withinExemptDir = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  if (!withinExemptDir) return false;

  let resolvedAgentDir: string;
  let projectOmpDir: string;
  try {
    resolvedAgentDir = canonicalizeTarget(agentDir, cwd);
    projectOmpDir = canonicalizeTarget(join(cwd, ".omp"), cwd);
  } catch {
    return false; // can't resolve the other protected roots — fail closed (not exempt)
  }
  if (isHardlinkAmbiguous(target, [resolvedAgentDir, projectOmpDir], [exemptDir])) {
    return false; // aliases a genuinely protected root — exemption revoked
  }
  return true;
}

/**
 * True iff `token` (a raw argument/destination string pulled out of a
 * command segment, quotes already stripped by the caller's tokenizer)
 * contains a path-shaped substring that canonicalizes into the protected
 * set (minus the exempt extension package dir). Reuses the exact same
 * candidate-extraction regexes (`ABS_OR_HOME_PATH_RE`/`RELATIVE_OMP_RE`)
 * the top-level scan uses, so a destination argument is judged protected
 * by precisely the same rule as everything else in this module.
 */
function tokenHasProtectedTarget(token: string, context: { agentDir: string; cwd: string }): boolean {
  const candidates = new Set<string>();
  for (const match of token.matchAll(ABS_OR_HOME_PATH_RE)) {
    const cleaned = match[0].replace(TRAILING_PATH_PUNCTUATION_RE, "");
    if (cleaned.length > 0) candidates.add(cleaned);
  }
  for (const match of token.matchAll(RELATIVE_OMP_RE)) {
    const cleaned = (match[2] ?? "").replace(TRAILING_PATH_PUNCTUATION_RE, "");
    if (cleaned.length > 0) candidates.add(join(context.cwd, cleaned));
  }
  for (const raw of candidates) {
    let canonical: string;
    try {
      canonical = canonicalizeTarget(raw, context.cwd);
    } catch {
      continue;
    }
    if (!isProtectedPath(canonical, context.cwd, context.agentDir)) continue;
    if (isExemptExtensionPackageDir(canonical, context.agentDir, context.cwd)) continue;
    return true;
  }
  return false;
}

/** Quote-aware whitespace tokenizer: quoted spans stay intact as one token, with their quote characters stripped from the result. */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

/** Leading verb (basename of the first non-assignment, non-`sudo`/`env` token) plus its non-flag arguments. */
function leadingVerbAndArgs(segment: string): { verb: string; args: string[]; tokens: string[] } {
  const tokens = tokenizeSegment(segment);
  let idx = 0;
  while (idx < tokens.length && (tokens[idx] === "sudo" || tokens[idx] === "env" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]))) {
    idx++;
  }
  const verbToken = tokens[idx] ?? "";
  const verb = verbToken.split("/").pop() ?? verbToken;
  const args = tokens.slice(idx + 1).filter((t) => !t.startsWith("-"));
  return { verb, args, tokens };
}

/**
 * Scan `segment` for a real, unquoted top-level `>`/`>>` redirect operator
 * and return each one's destination token. A `>` appearing inside a
 * single- or double-quoted span (the classic `echo "Done > stdout"` decoy)
 * is never treated as an operator.
 */
function extractTopLevelRedirectTargets(segment: string): string[] {
  const targets: string[] = [];
  let quote: string | null = null;
  const n = segment.length;
  let i = 0;
  while (i < n) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === ">") {
      let j = i + 1;
      if (segment[j] === ">") j++;
      while (j < n && /\s/.test(segment[j])) j++;
      let token = "";
      let tokenQuote: string | null = null;
      while (j < n) {
        const c = segment[j];
        if (tokenQuote) {
          if (c === tokenQuote) {
            j++;
            break;
          }
          token += c;
          j++;
          continue;
        }
        if (c === "'" || c === '"') {
          tokenQuote = c;
          j++;
          continue;
        }
        if (/\s/.test(c)) break;
        token += c;
        j++;
      }
      if (token.length > 0) targets.push(token);
      i = j;
      continue;
    }
    i++;
  }
  return targets;
}

/** `cp`/`mv`/`rsync`/`install`/`ln`: the destination is `-t DIR`/`--target-directory=DIR` when present, else the last non-flag argument. */
function destinationArgument(segment: string, args: string[]): string | undefined {
  const targetDirLong = segment.match(/--target-directory=(\S+)/);
  if (targetDirLong) return targetDirLong[1];
  const targetDirShort = segment.match(/(?:^|\s)-t\s+(\S+)/);
  if (targetDirShort) return targetDirShort[1];
  return args.length > 0 ? args[args.length - 1] : undefined;
}

/** `tar`: create (`c`) writes its archive-file (`-f`) argument; extract (`x`) writes into `-C DIR`/`--directory=DIR` or `context.cwd`. Anything else (list `t`, unrecognized) is UNKNOWN — a protected mention is present but neither role can be proven. */
function classifyTarSegment(segment: string, context: { agentDir: string; cwd: string }): ShellVerdict {
  const tokens = tokenizeSegment(segment);
  const tarIdx = tokens.findIndex((t) => (t.split("/").pop() ?? t) === "tar");
  if (tarIdx === -1) return "unknown";
  const flagsToken = tokens[tarIdx + 1] ?? "";
  const flags = flagsToken.replace(/^--?/, "");
  const isExtract = flagsToken === "--extract" || flagsToken === "--get" || /x/.test(flags);
  const isCreate = flagsToken === "--create" || /c/.test(flags);
  const hasFileFlag = flagsToken.startsWith("--file=") || /f/.test(flags);

  if (isExtract) {
    const dirLong = segment.match(/--directory=(\S+)/);
    const dirShort = segment.match(/(?:^|\s)-C\s+(\S+)/);
    const dest = dirLong ? dirLong[1] : dirShort ? dirShort[1] : context.cwd;
    return tokenHasProtectedTarget(dest, context) ? "mutating" : "read-only";
  }
  if (isCreate) {
    if (!hasFileFlag) return "unknown";
    const archiveFile = flagsToken.startsWith("--file=") ? flagsToken.slice("--file=".length) : tokens[tarIdx + 2];
    if (!archiveFile) return "unknown";
    return tokenHasProtectedTarget(archiveFile, context) ? "mutating" : "read-only";
  }
  return "unknown";
}

/** `unzip`: destination is `-d DIR` when present, else `context.cwd`. The zip source archive being protected is a read, never a write. */
function classifyUnzipSegment(segment: string, context: { agentDir: string; cwd: string }): ShellVerdict {
  const tokens = tokenizeSegment(segment);
  const dIdx = tokens.findIndex((t) => t === "-d");
  const dest = dIdx !== -1 ? tokens[dIdx + 1] : context.cwd;
  if (!dest) return "unknown";
  return tokenHasProtectedTarget(dest, context) ? "mutating" : "read-only";
}

/** Classifies one logical (already-split) bash command segment. */
function classifyBashSegment(segment: string, context: { agentDir: string; cwd: string }): ShellVerdict {
  for (const target of extractTopLevelRedirectTargets(segment)) {
    if (tokenHasProtectedTarget(target, context)) return "mutating";
  }

  if (!tokenHasProtectedTarget(segment, context)) return "none";

  const { verb, args } = leadingVerbAndArgs(segment);

  if (verb === "dd") {
    const of = segment.match(/\bof=(\S+)/);
    if (of && tokenHasProtectedTarget(of[1], context)) return "mutating";
    return "read-only";
  }
  if (verb === "sed") {
    return /(^|\s)-i\b/.test(segment) ? "mutating" : "read-only";
  }
  if (verb === "tar") return classifyTarSegment(segment, context);
  if (verb === "unzip") return classifyUnzipSegment(segment, context);
  if (verb === "find") {
    if (/-delete\b/.test(segment)) return "mutating";
    const execMatch = segment.match(/-exec\S*\s+(\S+)/);
    if (execMatch) {
      const execVerb = execMatch[1].split("/").pop() ?? execMatch[1];
      if (ALL_ARGS_ARE_TARGETS_VERBS[execVerb] || LAST_ARG_IS_DEST_VERBS[execVerb]) return "mutating";
    }
    return "read-only";
  }
  if (ALL_ARGS_ARE_TARGETS_VERBS[verb]) {
    return args.some((a) => tokenHasProtectedTarget(a, context)) ? "mutating" : "unknown";
  }
  if (LAST_ARG_IS_DEST_VERBS[verb]) {
    const dest = destinationArgument(segment, args);
    if (dest && tokenHasProtectedTarget(dest, context)) return "mutating";
    return "read-only"; // protected mention was a source argument only
  }
  if (BASH_READ_ONLY_VERBS[verb]) return "read-only";
  return "unknown";
}

/**
 * Quote- and paren-aware split of `command` into top-level segments on
 * `&&`/`||`/`;`/`|`/newline boundaries, plus every `$(...)`/backtick
 * subshell body extracted separately for recursive flattening by the
 * caller. Real shell heredoc bodies are NOT specially recognized (best-
 * effort scanner, not a parser) — any newlines inside one are still split
 * as ordinary segment boundaries, which only ever produces additional
 * inert segments (heredoc body text mentioning no protected path), never a
 * missed mutation.
 */
function scanBashSegments(command: string): { segments: string[]; subshells: string[] } {
  const segments: string[] = [];
  const subshells: string[] = [];
  let current = "";
  let quote: string | null = null;
  const n = command.length;
  let i = 0;

  const pushSegment = () => {
    if (current.trim().length > 0) segments.push(current);
    current = "";
  };

  while (i < n) {
    const ch = command[i];

    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      i++;
      continue;
    }
    if (ch === "`") {
      const end = command.indexOf("`", i + 1);
      const stop = end === -1 ? n : end;
      subshells.push(command.slice(i + 1, stop));
      current += command.slice(i, stop === n ? n : stop + 1);
      i = stop === n ? n : stop + 1;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (command[j] === "(") depth++;
        else if (command[j] === ")") depth--;
        j++;
      }
      const inner = command.slice(i + 2, depth === 0 ? j - 1 : j);
      subshells.push(inner);
      current += command.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      pushSegment();
      i += 2;
      continue;
    }
    if (ch === "|" && command[i + 1] === "|") {
      pushSegment();
      i += 2;
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "\n") {
      pushSegment();
      i += 1;
      continue;
    }
    current += ch;
    i++;
  }
  pushSegment();
  return { segments, subshells };
}

/** Recursively flattens `command` and every nested `$(...)`/backtick subshell into a flat list of logical segments, bounding recursion depth. */
function collectAllBashSegments(command: string, depth = 0): string[] {
  if (depth > 6) return [command];
  const { segments, subshells } = scanBashSegments(command);
  let all = segments;
  for (const sub of subshells) {
    all = all.concat(collectAllBashSegments(sub, depth + 1));
  }
  return all;
}

/** Aggregates every segment's verdict: any MUTATING wins outright; else any UNKNOWN wins; else READ_ONLY if every touching segment was provably read-only. */
function classifyBashCommand(command: string, context: { agentDir: string; cwd: string }): ShellVerdict {
  let sawUnknown = false;
  let sawReadOnly = false;
  for (const segment of collectAllBashSegments(command)) {
    const verdict = classifyBashSegment(segment, context);
    if (verdict === "mutating") return "mutating";
    if (verdict === "unknown") sawUnknown = true;
    else if (verdict === "read-only") sawReadOnly = true;
  }
  if (sawUnknown) return "unknown";
  if (sawReadOnly) return "read-only";
  return "unknown"; // a protected path was found somewhere in the haystack but no segment cleanly captured it — conservative fallback, never a silent allow
}

/** `eval`: presence-based (not destination-bound — arbitrary JS/Python isn't shell-tokenizable the same way) over the whole collected code/haystack. */
function classifyEvalHaystack(haystack: string): ShellVerdict {
  if (EVAL_WRITE_PRIMITIVE_RE.test(haystack)) return "mutating";
  if (EVAL_READ_PRIMITIVE_RE.test(haystack)) return "read-only";
  return "unknown";
}

/**
 * Classifies a `bash`/`eval` tool call as a protected shell mutation, or
 * `undefined` when it is not (or cannot be determined to be) one. See the
 * module doc above for the full design rationale; unlike `describeMutation`
 * this never throws.
 */
export function describeShellMutation(
  toolName: string,
  input: unknown,
  context: { agentDir: string; cwd: string },
): MutationDescriptor | undefined {
  const norm = normalizeToolName(toolName);
  if (!SHELL_TOOL_NAMES[norm]) return undefined;

  const strings: string[] = [];
  collectStrings(input, strings, { remaining: MAX_SHELL_SCAN_CHARS });
  if (strings.length === 0) return undefined;
  const haystack = strings.join("\n");

  const rawCandidates = new Set<string>();
  for (const match of haystack.matchAll(ABS_OR_HOME_PATH_RE)) {
    const cleaned = match[0].replace(TRAILING_PATH_PUNCTUATION_RE, "");
    if (cleaned.length > 0) rawCandidates.add(cleaned);
  }
  for (const match of haystack.matchAll(RELATIVE_OMP_RE)) {
    const cleaned = (match[2] ?? "").replace(TRAILING_PATH_PUNCTUATION_RE, "");
    if (cleaned.length > 0) rawCandidates.add(join(context.cwd, cleaned));
  }
  if (rawCandidates.size === 0) return undefined;

  const protectedTargets: string[] = [];
  for (const raw of rawCandidates) {
    let canonical: string;
    try {
      canonical = canonicalizeTarget(raw, context.cwd);
    } catch {
      continue;
    }
    if (!isProtectedPath(canonical, context.cwd, context.agentDir)) continue;
    if (isExemptExtensionPackageDir(canonical, context.agentDir, context.cwd)) continue;
    protectedTargets.push(canonical);
  }
  if (protectedTargets.length === 0) return undefined;

  const verdict: ShellVerdict = norm === "bash" ? classifyBashCommand(haystack, context) : classifyEvalHaystack(haystack);
  if (verdict === "read-only" || verdict === "none") return undefined;

  const operation: MutationOperation = verdict === "mutating" ? "write" : "unknown";
  return buildDescriptor(toolName, operation, protectedTargets, input, input);
}
