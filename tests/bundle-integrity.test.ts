import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackageManifest, hashBundleFile, PACKAGE_MANIFEST_EXCLUDED_FILES } from "../scripts/hash-bundle.ts";
import { APPROVED_PACKAGE_MANIFEST, verifyBundleFile, verifyCoachBundle, verifyPackageIntegrity } from "../src/bundle-integrity.ts";
const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("reasoning bundle integrity", () => {
  it("accepts only the exact reviewed bytes", () => {
    const root = mkdtempSync(join(tmpdir(), "coach-bundle-test-"));
    roots.push(root);
    const path = join(root, "SKILL.md");
    const content = "# Reviewed policy\n";
    writeFileSync(path, content);
    const hash = createHash("sha256").update(content).digest("hex");

    expect(verifyBundleFile(path, hash)).toEqual({ ok: true, path, hash });
    writeFileSync(path, `${content}changed\n`);
    expect(verifyBundleFile(path, hash)).toEqual({ ok: false, path, reason: "hash_mismatch" });
  });

  it("uses the same deterministic hash in the approval helper", () => {
    const root = mkdtempSync(join(tmpdir(), "coach-bundle-test-"));
    roots.push(root);
    const path = join(root, "SKILL.md");
    writeFileSync(path, "# Reviewed policy\n");

    expect(hashBundleFile(path)).toBe(createHash("sha256").update("# Reviewed policy\n").digest("hex"));
    expect(() => hashBundleFile(root)).toThrow("regular file");
  });

  it("checks the highest-precedence project policy instead of a shadowed managed copy", () => {
    const root = mkdtempSync(join(tmpdir(), "coach-bundle-test-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    const cwd = join(root, "workspace");
    const managed = join(agentDir, "managed-skills", "omp-skill-coach", "SKILL.md");
    const project = join(cwd, ".omp", "skills", "omp-skill-coach", "SKILL.md");
    mkdirSync(join(managed, ".."), { recursive: true });
    mkdirSync(join(project, ".."), { recursive: true });
    writeFileSync(managed, "managed");
    writeFileSync(project, "shadowing project policy");

    const result = verifyCoachBundle(agentDir, cwd);
    expect(result.ok).toBe(false);
    expect(result.path).toBe(project);
  });

  it("fails closed without exposing file content", () => {
    const root = mkdtempSync(join(tmpdir(), "coach-bundle-test-"));
    roots.push(root);
    const path = join(root, "missing.md");
    const result = verifyBundleFile(path, "expected");

    expect(result).toEqual({ ok: false, path, reason: "missing_or_unreadable" });
    expect(JSON.stringify(result)).not.toContain("Reviewed policy");
  });
});

describe("package integrity (index.ts + src/*.ts)", () => {
  function copyLivePackage(destRoot: string): void {
    const liveRoot = join(import.meta.dir, "..");
    writeFileSync(join(destRoot, "index.ts"), readFileSync(join(liveRoot, "index.ts")));
    mkdirSync(join(destRoot, "src"), { recursive: true });
    for (const rel of Object.keys(APPROVED_PACKAGE_MANIFEST)) {
      writeFileSync(join(destRoot, rel), readFileSync(join(liveRoot, rel)));
    }
  }

  it("excludes bundle-integrity.ts from the generated manifest (self-referential fixed point)", () => {
    const manifest = buildPackageManifest(join(import.meta.dir, ".."));
    expect(Object.keys(manifest.files)).not.toContain("src/bundle-integrity.ts");
    expect(PACKAGE_MANIFEST_EXCLUDED_FILES.has("src/bundle-integrity.ts")).toBe(true);
  });

  it("matches the live enforcement package against its pinned approved manifest", () => {
    expect(verifyPackageIntegrity(join(import.meta.dir, ".."))).toEqual({
      ok: true,
      combinedHash: expect.any(String),
    });
  });

  it("reports only the drifted relative path, never file content, on accidental source drift", () => {
    const root = mkdtempSync(join(tmpdir(), "coach-package-test-"));
    roots.push(root);
    copyLivePackage(root);
    expect(verifyPackageIntegrity(root)).toEqual({ ok: true, combinedHash: expect.any(String) });

    const marker = "// TAMPERED-MARKER-DO-NOT-LEAK\n";
    writeFileSync(join(root, "src", "guard.ts"), `${marker}${readFileSync(join(root, "src", "guard.ts"), "utf8")}`);

    const result = verifyPackageIntegrity(root);
    expect(result).toEqual({ ok: false, reason: "hash_mismatch", mismatchedPaths: ["src/guard.ts"] });
    expect(JSON.stringify(result)).not.toContain(marker.trim());
  });

  it("fails closed when the package root is missing or unreadable", () => {
    const result = verifyPackageIntegrity(join(tmpdir(), "coach-package-does-not-exist"));
    expect(result).toEqual({ ok: false, reason: "missing_or_unreadable" });
  });

  it("hashBundleFile stays the single deterministic primitive both the SKILL.md and package manifests build on", () => {
    expect(hashBundleFile(join(import.meta.dir, "..", "index.ts"))).toBe(APPROVED_PACKAGE_MANIFEST["index.ts"]);
  });
});

describe("hashBundleFile: symlink rejection (finding 6 — TOCTOU close)", () => {
  it("refuses to hash a path that is itself a symlink, even when it resolves to a regular file", () => {
    const root = mkdtempSync(join(tmpdir(), "coach-bundle-symlink-test-"));
    roots.push(root);
    const real = join(root, "real.txt");
    writeFileSync(real, "genuine content");
    const link = join(root, "link.txt");
    symlinkSync(real, link);

    // Before the fix, hashBundleFile used statSync+readFileSync, both of
    // which transparently follow symlinks, so this returned the REAL
    // file's hash instead of refusing. The O_NOFOLLOW open must now reject
    // it at open time (ELOOP), closing the window a swapped-mid-scan file
    // (see run-workspace.test.ts's sealRun TOCTOU regression) could abuse.
    expect(() => hashBundleFile(link)).toThrow();
    expect(hashBundleFile(real)).toBe(createHash("sha256").update("genuine content").digest("hex"));
  });
});
