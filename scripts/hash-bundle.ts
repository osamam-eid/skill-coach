import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Hashes one file's bytes as a single atomic open-once operation: opens
 * with `O_NOFOLLOW` (throws `ELOOP` at open time if `path` is itself a
 * symlink — no separate stat-then-read window in which a regular file
 * could be swapped for a symlink pointing off-sandbox), `fstat`s and
 * `readFileSync`s the SAME fd so the "is this a regular file" check and
 * the content read can never observe two different underlying files.
 * This closes the TOCTOU gap a caller like `run-workspace.ts#sealRun`
 * relies on: it lists candidate files in one pass and hashes each in a
 * later, separate pass, so nothing upstream of this function can protect
 * against the target changing out from under an individual file between
 * those two passes — only an atomic per-file open can.
 */
export function hashBundleFile(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    throw new Error(`bundle path must be a regular file (open failed: ${(err as Error).message})`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("bundle path must be a regular file");
    return createHash("sha256").update(readFileSync(fd)).digest("hex");
  } finally {
    closeSync(fd);
  }
}

export interface PackageManifest {
  /** relative path (POSIX-separated) -> sha256 hex of that file's bytes */
  files: Record<string, string>;
  /** sha256 hex over the sorted `"path:hash\n"` lines of `files` */
  combinedHash: string;
}

/**
 * Files intentionally excluded from the generated package manifest.
 * `src/bundle-integrity.ts` is the file that *performs* package-integrity
 * verification and embeds the approved manifest as literal constants;
 * including it in its own manifest is an impossible self-referential fixed
 * point (the embedded hash is itself part of the bytes being hashed — any
 * value chosen for the constant changes the file, which changes the hash,
 * which requires a new constant, forever). It is excluded here and MUST
 * stay excluded in `src/bundle-integrity.ts`'s own copy of this list.
 */
export const PACKAGE_MANIFEST_EXCLUDED_FILES = new Set(["src/bundle-integrity.ts"]);

/** Sorted `index.ts` + every `src/*.ts` file, minus `PACKAGE_MANIFEST_EXCLUDED_FILES`. */
function listPackageFiles(packageRoot: string): string[] {
  const srcFiles = readdirSync(join(packageRoot, "src"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => `src/${entry.name}`);
  return ["index.ts", ...srcFiles].filter((rel) => !PACKAGE_MANIFEST_EXCLUDED_FILES.has(rel)).sort();
}

/**
 * Build a deterministic manifest of the reviewed enforcement package:
 * `index.ts` plus every `src/*.ts` file except the self-referential
 * exclusion above. This is tamper *evidence* — a drift detector — not a
 * cryptographic trust anchor; see `src/bundle-integrity.ts`.
 */
export function buildPackageManifest(packageRoot: string): PackageManifest {
  const relPaths = listPackageFiles(packageRoot);
  const files: Record<string, string> = {};
  for (const rel of relPaths) files[rel] = hashBundleFile(join(packageRoot, rel));
  const combinedHash = createHash("sha256")
    .update(relPaths.map((rel) => `${rel}:${files[rel]}`).join("\n"), "utf8")
    .digest("hex");
  return { files, combinedHash };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--manifest") {
    const packageRoot = args[1];
    if (!packageRoot) {
      console.error("usage: bun scripts/hash-bundle.ts --manifest <package-root>");
      process.exitCode = 2;
    } else {
      console.log(JSON.stringify(buildPackageManifest(packageRoot), null, 2));
    }
  } else if (!args[0]) {
    console.error("usage: bun scripts/hash-bundle.ts <SKILL.md>\n   or: bun scripts/hash-bundle.ts --manifest <package-root>");
    process.exitCode = 2;
  } else {
    console.log(hashBundleFile(args[0]));
  }
}
