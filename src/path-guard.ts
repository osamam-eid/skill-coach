/**
 * Filesystem path safety primitives for the Skill Coach.
 *
 * No network, provider, or config-file access here — only pure path algebra
 * plus the minimal `fs.existsSync`/`realpathSync` calls needed to resolve
 * symlinks safely. Containment checks are segment-based, never string
 * prefix, so `~/.omp/agent-backup` is never mistaken for a child of
 * `~/.omp/agent`.
 */

import { existsSync, readdirSync, realpathSync, statSync, type Dirent, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class PathGuardError extends Error {
  readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "PathGuardError";
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

function expandHome(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith(`~${sep}`) || raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  return raw;
}

/**
 * Resolve the OMP agent directory (default `~/.omp/agent`). Honors an
 * `OMP_AGENT_DIR` environment override for testability; never reads any
 * application config file.
 */
export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OMP_AGENT_DIR;
  if (typeof override === "string" && override.trim().length > 0) {
    return resolve(expandHome(override.trim()));
  }
  return join(homedir(), ".omp", "agent");
}

/**
 * Resolve `raw` (relative to `cwd` if not absolute) to a canonical, symlink-
 * resolved absolute path. Safe for targets that do not exist yet: walks up
 * to the nearest existing ancestor, resolves *that* with `realpathSync`,
 * then re-appends the non-existent tail verbatim.
 *
 * Throws {@link PathGuardError} on invalid input or unexpected filesystem
 * errors (e.g. permission denied, symlink loop) — callers must treat a
 * thrown error as "cannot determine safety" and fail closed, never as
 * "not protected".
 */
export function canonicalizeTarget(raw: string, cwd: string): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new PathGuardError("target path must be a non-empty string");
  }
  if (typeof cwd !== "string" || cwd.length === 0) {
    throw new PathGuardError("cwd must be a non-empty string");
  }

  const candidate = resolve(cwd, expandHome(raw));

  let existingAncestor = candidate;
  const trailingSegments: string[] = [];
  // Bound the walk to the number of path segments to guarantee termination.
  const maxSteps = candidate.split(sep).length + 1;
  let steps = 0;
  while (!existsSync(existingAncestor) && steps < maxSteps) {
    const parent = dirname(existingAncestor);
    if (parent === existingAncestor) break; // reached the filesystem root
    trailingSegments.unshift(basename(existingAncestor));
    existingAncestor = parent;
    steps++;
  }

  let real: string;
  try {
    real = existsSync(existingAncestor) ? realpathSync(existingAncestor) : existingAncestor;
  } catch (err) {
    throw new PathGuardError(`failed to canonicalize path "${raw}": ${(err as Error).message}`, { cause: err });
  }

  return trailingSegments.length > 0 ? join(real, ...trailingSegments) : real;
}

/**
 * Residual, honestly stated limitation (Finding 5, dual-family adversarial
 * review round 2): every check in this module — `canonicalizeTarget`,
 * `isProtectedPath`, `isHardlinkAmbiguous` — is a check-then-act boundary,
 * not a transaction. Each call is a pathname/inode SNAPSHOT taken at the
 * instant it runs; nothing here holds an open file descriptor across the
 * gap between "classified as protected/unprotected" and "the tool's
 * actual write syscall executes". A concurrent process CAN swap the
 * on-disk object at `target`'s path (e.g. replace an ordinary file with a
 * hardlink to protected content) in that window, and a write that was
 * correctly classified "not protected" at classification time can still
 * end up mutating protected bytes.
 *
 * This is not a gap in this module's logic — closing it for real requires
 * identity enforcement at the actual file-OPEN boundary (open the target
 * without following symlinks, `fstat` the resulting file descriptor, and
 * verify `(dev, ino)` against the protected-identity set using that SAME
 * descriptor before writing through it), which requires owning the write
 * syscall itself. None of `path-guard.ts`, `mutation.ts`, `guard.ts`, or
 * `ledger.ts` execute the tool call's actual filesystem write — `ledger.ts`
 * only ever writes its OWN append-only grant log, never a caller's target
 * path; the other three are pure classification/decision logic. The real
 * write happens in a layer these four files do not control (the OMP host's
 * tool dispatcher), so there is no atomic check-and-write this module can
 * add. What IS within scope, and is already the architecture: every
 * `evaluateToolCall` invocation re-derives its descriptor from a FRESH
 * `describeMutation`/`describeShellMutation` call against the CURRENT
 * filesystem state for the CURRENT tool call — no descriptor is ever
 * cached or reused across calls — which narrows the window to the
 * synchronous classify-then-decide span rather than eliminating it.
 * Nothing in this codebase claims otherwise. See
 * `tests/security-core.test.ts`'s "TOCTOU" cases for what IS proven: the
 * classification itself is correct at the instant it runs, for both an
 * already-established hardlink (pre-race) and an ordinary unrelated file.
 */

/**
 * True if `target` (expected to already be canonicalized, e.g. via
 * {@link canonicalizeTarget}) falls inside the OMP agent directory or the
 * current project's local `<cwd>/.omp` directory. Segment-based containment
 * (via `path.relative`), never a string prefix test — `~/.omp/agent-backup`
 * is never mistaken for a child of `~/.omp/agent`. Also true when `target`
 * sits entirely outside both directories by path but is a HARDLINK sharing
 * an inode with a file inside one of them (see `isHardlinkAmbiguous`
 * below) — a write through such a hardlink mutates the same on-disk bytes
 * as the protected file even though `canonicalizeTarget`'s `realpathSync`
 * call cannot resolve hardlink indirection the way it does symlinks.
 */
export function isProtectedPath(target: string, cwd: string, agentDir: string): boolean {
  const resolvedTarget = canonicalizeTarget(target, cwd);
  const resolvedAgentDir = canonicalizeTarget(agentDir, cwd);
  const projectOmpDir = canonicalizeTarget(join(cwd, ".omp"), cwd);
  const relToAgentDir = relative(resolvedAgentDir, resolvedTarget);
  const withinAgentDir = relToAgentDir === "" || (!relToAgentDir.startsWith("..") && !isAbsolute(relToAgentDir));

  const relToProjectOmp = relative(projectOmpDir, resolvedTarget);
  const withinProjectOmp = relToProjectOmp === "" || (!relToProjectOmp.startsWith("..") && !isAbsolute(relToProjectOmp));

  if (withinAgentDir || withinProjectOmp) return true;

  // Symlink indirection is fully resolved above via `canonicalizeTarget`'s
  // `realpathSync` call — but a HARDLINK has no indirection for
  // `realpathSync` to follow at all: it is a second directory ENTRY for
  // the SAME inode, not a pointer to another path, so a candidate created
  // entirely outside `resolvedAgentDir`/`projectOmpDir` can still share an
  // inode (and therefore the exact same on-disk bytes) with a file living
  // inside one of them. Catch that here, scoped to just these two roots.
  return isHardlinkAmbiguous(resolvedTarget, [resolvedAgentDir, projectOmpDir]);
}
/** Upper bound on directory entries visited per {@link isHardlinkAmbiguous} call, so one ambiguous candidate can never turn into an unbounded filesystem walk. */
const HARDLINK_SCAN_MAX_ENTRIES = 20_000;

/** True if `candidate` (already absolute) is `root` itself or falls inside it — segment-based containment, never a string prefix test. */
function isWithinRoot(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Depth-first search of `root` for a regular file sharing `candidateStat`'s
 * `(dev, ino)` identity. Symlinked entries are never followed — descending
 * through one could walk outside `root` entirely (each entry's own type is
 * read via the `Dirent` returned by `readdirSync`, which reflects the
 * directory entry itself, not what a symlink points at). `budget` is
 * shared and decremented across the whole scan (including across multiple
 * roots in one {@link isHardlinkAmbiguous} call) so the total cost is
 * bounded regardless of how many roots are passed in. `excludeRoots`
 * prunes whole subtrees from the walk (e.g. a caller-defined exemption
 * directory that itself lives inside `root` and would otherwise produce a
 * trivial self-match against the very candidate being scanned for).
 *
 * Fails closed on any I/O error: a `readdirSync`/`statSync` failure part
 * way through the walk (permission denied, entry raced away, ...) means
 * the scan could NOT rule out a match beneath/at that point — that is
 * genuinely inconclusive, not "nothing here", so it is reported as
 * `truncated: true` (the same signal budget exhaustion already uses) and
 * the caller fails closed exactly as it does for a truncated budget scan,
 * rather than silently treating an unreadable directory as empty.
 */
function scanForMatchingInode(
  root: string,
  candidateStat: Stats,
  budget: { remaining: number },
  excludeRoots: string[] = [],
): { matched: boolean; truncated: boolean } {
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    if (excludeRoots.some((ex) => isWithinRoot(dir, ex))) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return { matched: false, truncated: true };
    }
    for (const entry of entries) {
      if (budget.remaining <= 0) return { matched: false, truncated: true };
      budget.remaining--;
      if (entry.isSymbolicLink()) continue; // never follow — see doc comment above
      const entryAbs = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryAbs);
        continue;
      }
      if (!entry.isFile()) continue;
      let entryStat: Stats;
      try {
        entryStat = statSync(entryAbs);
      } catch {
        return { matched: false, truncated: true };
      }
      if (entryStat.dev === candidateStat.dev && entryStat.ino === candidateStat.ino) {
        return { matched: true, truncated: false };
      }
    }
  }
  return { matched: false, truncated: false };
}

/**
 * True if `target` (already canonicalized, e.g. via {@link
 * canonicalizeTarget}) is hard-link-ambiguous with respect to `roots`:
 * either it demonstrably aliases (shares an inode with — i.e. a write
 * through it mutates the exact same on-disk bytes as) an existing regular
 * file somewhere under one of `roots`, or the bounded scan needed to rule
 * that out was cut short — an inconclusive scan can never license "not
 * protected", so a truncated scan fails closed as ambiguous too. `roots`
 * that do not exist on disk are skipped (nothing under them to alias yet).
 *
 * Unlike a filesystem-wide "any hardlinked file is ambiguous" heuristic,
 * this is scoped to the caller's own bounded, enumerable protected-root
 * set — every current caller has one (the OMP agent dir + `<cwd>/.omp`, or
 * the coach's own four self-mutation locations) — so an ordinary hardlink
 * between two files that have nothing to do with any protected root (e.g.
 * a package manager's content-addressed store) is never flagged.
 *
 * `excludeRoots` (optional) prunes named subtrees from the scan before
 * they are ever walked — used by `mutation.ts#isExemptExtensionPackageDir`
 * to check a candidate against the protected set MINUS its own exempt
 * directory, so a file legitimately living inside the exempt directory
 * never trivially "matches itself".
 *
 * Returns `false` when `target` does not exist, is not a regular file, or
 * has a single link (`nlink === 1` — no second name exists for this inode
 * at all, so nothing to scan for).
 */
export function isHardlinkAmbiguous(target: string, roots: string[], excludeRoots: string[] = []): boolean {
  let candidateStat: Stats;
  try {
    candidateStat = statSync(target);
  } catch {
    return false; // doesn't exist (yet) — nothing to alias
  }
  if (!candidateStat.isFile() || candidateStat.nlink <= 1) return false;

  const budget = { remaining: HARDLINK_SCAN_MAX_ENTRIES };
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const result = scanForMatchingInode(root, candidateStat, budget, excludeRoots);
    if (result.matched || result.truncated) return true;
  }
  return false;
}

