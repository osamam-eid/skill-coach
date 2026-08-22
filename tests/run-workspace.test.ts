import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RunWorkspaceError,
  SANDBOX_EXECUTION_REQUEST_TYPE,
  classifyRunWrite,
  createRun,
  getRun,
  sealRun,
} from "../src/run-workspace";
import { hashBundleFile } from "../scripts/hash-bundle.ts";

const tempRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-run-workspace-test-"));
  tempRoots.push(root);
  return realpathSync(root);
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

let idCounter = 0;
function idSequence(prefix = "run"): () => string {
  idCounter += 1;
  const scoped = idCounter;
  let n = 0;
  return () => {
    n += 1;
    return `${prefix}-${scoped}-${n}`;
  };
}

const fixedNow = () => new Date("2026-08-08T12:00:00.000Z");

/** Fake `hashFile`: deterministic per-content "hash" so tests never touch real sha256, while still varying with file content and path. */
function fakeHashFile(content: Record<string, string>): (path: string) => string {
  return (path: string) => {
    const key = Object.keys(content).find((rel) => path.endsWith(rel));
    if (!key) throw new Error(`fakeHashFile: no fixture for path "${path}"`);
    return `hash:${content[key]}`;
  };
}

function writeCandidateFile(candidateDir: string, relPath: string, content: string): void {
  const abs = join(candidateDir, relPath);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content);
}

describe("createRun / getRun: lifecycle and permissions", () => {
  test("creates an open run with candidate/ subdir and run.json, mode 0700/0600", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const handle = createRun(stateDir, { newId: idSequence(), now: fixedNow });

    expect(handle.state).toBe("open");
    expect(handle.candidateDir).toBe(join(handle.runDir, "candidate"));
    expect(statSync(handle.runDir).mode & 0o777).toBe(0o700);
    expect(statSync(handle.candidateDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(handle.runDir, "run.json")).mode & 0o777).toBe(0o600);
  });

  test("getRun round-trips a freshly created run", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const created = createRun(stateDir, { newId: idSequence(), now: fixedNow });

    const fetched = getRun(stateDir, created.runId);
    expect(fetched).toEqual(created);
  });

  test("getRun returns null for an unknown run id", () => {
    const stateDir = join(temporaryRoot(), "coach");
    createRun(stateDir, { newId: idSequence(), now: fixedNow });

    expect(getRun(stateDir, "does-not-exist")).toBeNull();
  });

  test("each createRun call mints a distinct run directory", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const newId = idSequence();
    const a = createRun(stateDir, { newId, now: fixedNow });
    const b = createRun(stateDir, { newId, now: fixedNow });

    expect(a.runId).not.toBe(b.runId);
    expect(a.runDir).not.toBe(b.runDir);
  });

  test("SANDBOX_EXECUTION_REQUEST_TYPE re-exports the frozen stage3-types constant", () => {
    expect(SANDBOX_EXECUTION_REQUEST_TYPE).toBe("sandbox_execution");
  });
});

describe("sealRun: happy path", () => {
  test("seals a markdown-only run without sandbox approval; files map is sorted and complete", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const handle = createRun(stateDir, { newId: idSequence(), now: fixedNow });
    writeCandidateFile(handle.candidateDir, "SKILL.md", "# skill");
    writeCandidateFile(handle.candidateDir, "references/notes.md", "notes");

    const hashFile = fakeHashFile({ "SKILL.md": "a", "references/notes.md": "b" });
    const result = sealRun(stateDir, handle.runId, { hashFile, sandboxApproved: () => false });

    expect(result.codeBearing).toBe(false);
    expect(Object.keys(result.files).sort()).toEqual(["SKILL.md", "references/notes.md"]);
    expect(result.files["SKILL.md"]).toBe("hash:a");
    expect(result.files["references/notes.md"]).toBe("hash:b");

    const sealed = getRun(stateDir, handle.runId);
    expect(sealed?.state).toBe("sealed");
  });

  test("codeBearing run seals when sandboxApproved returns true", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const handle = createRun(stateDir, { newId: idSequence(), now: fixedNow });
    writeCandidateFile(handle.candidateDir, "SKILL.md", "# skill");
    writeCandidateFile(handle.candidateDir, "scripts/probe.ts", "export {}");

    const hashFile = fakeHashFile({ "SKILL.md": "a", "scripts/probe.ts": "c" });
    let queriedRunId: string | undefined;
    const result = sealRun(stateDir, handle.runId, {
      hashFile,
      sandboxApproved: (runId) => {
        queriedRunId = runId;
        return true;
      },
    });

    expect(result.codeBearing).toBe(true);
    expect(queriedRunId).toBe(handle.runId);
    expect(result.combinedHash).toHaveLength(64);
  });

  test("combinedHash is deterministic across two runs with identical candidate contents and hashes", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const newId = idSequence();
    const runA = createRun(stateDir, { newId, now: fixedNow });
    const runB = createRun(stateDir, { newId, now: fixedNow });
    for (const handle of [runA, runB]) {
      writeCandidateFile(handle.candidateDir, "SKILL.md", "# skill");
      writeCandidateFile(handle.candidateDir, "references/a.md", "a");
    }
    const hashFile = fakeHashFile({ "SKILL.md": "x", "references/a.md": "y" });

    const resultA = sealRun(stateDir, runA.runId, { hashFile, sandboxApproved: () => false });
    const resultB = sealRun(stateDir, runB.runId, { hashFile, sandboxApproved: () => false });

    expect(resultA.combinedHash).toBe(resultB.combinedHash);
    expect(resultA.combinedHash).not.toHaveLength(0);
  });

  test("combinedHash changes when file content (hash) changes", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const newId = idSequence();
    const runA = createRun(stateDir, { newId, now: fixedNow });
    const runB = createRun(stateDir, { newId, now: fixedNow });
    writeCandidateFile(runA.candidateDir, "SKILL.md", "# skill");
    writeCandidateFile(runB.candidateDir, "SKILL.md", "# skill");

    const resultA = sealRun(stateDir, runA.runId, { hashFile: fakeHashFile({ "SKILL.md": "x" }), sandboxApproved: () => false });
    const resultB = sealRun(stateDir, runB.runId, { hashFile: fakeHashFile({ "SKILL.md": "z" }), sandboxApproved: () => false });

    expect(resultA.combinedHash).not.toBe(resultB.combinedHash);
  });
});

describe("sealRun: codeBearing detection", () => {
  function codeBearingOf(files: Record<string, string>): boolean {
    const stateDir = join(temporaryRoot(), "coach");
    const handle = createRun(stateDir, { newId: idSequence(), now: fixedNow });
    for (const [rel, content] of Object.entries(files)) writeCandidateFile(handle.candidateDir, rel, content);
    const result = sealRun(stateDir, handle.runId, { hashFile: fakeHashFile(files), sandboxApproved: () => true });
    return result.codeBearing;
  }

  test("SKILL.md only => not code-bearing", () => {
    expect(codeBearingOf({ "SKILL.md": "a" })).toBe(false);
  });

  test("SKILL.md + references/doc.md => not code-bearing", () => {
    expect(codeBearingOf({ "SKILL.md": "a", "references/doc.md": "b" })).toBe(false);
  });

  test("SKILL.md + scripts/probe.ts => code-bearing", () => {
    expect(codeBearingOf({ "SKILL.md": "a", "scripts/probe.ts": "b" })).toBe(true);
  });

  test("SKILL.md + helper.py (root, not under scripts/) => code-bearing", () => {
    expect(codeBearingOf({ "SKILL.md": "a", "helper.py": "b" })).toBe(true);
  });
});

describe("sealRun: refusals", () => {
  test("refuses a code-bearing run without sandbox approval (sandbox_approval_required)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const handle = createRun(stateDir, { newId: idSequence(), now: fixedNow });
    writeCandidateFile(handle.candidateDir, "scripts/probe.ts", "export {}");
    const hashFile = fakeHashFile({ "scripts/probe.ts": "c" });

    expect(() => sealRun(stateDir, handle.runId, { hashFile, sandboxApproved: () => false })).toThrow(RunWorkspaceError);
    try {
      sealRun(stateDir, handle.runId, { hashFile, sandboxApproved: () => false });
    } catch (err) {
      expect(err).toBeInstanceOf(RunWorkspaceError);
      expect((err as RunWorkspaceError).code).toBe("sandbox_approval_required");
    }

    // Refused seal must not have advanced run state.
    expect(getRun(stateDir, handle.runId)?.state).toBe("open");
  });

  test("refuses to seal an empty candidate dir (empty_candidate)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const handle = createRun(stateDir, { newId: idSequence(), now: fixedNow });

    try {
      sealRun(stateDir, handle.runId, { hashFile: () => "irrelevant", sandboxApproved: () => true });
      throw new Error("expected sealRun to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(RunWorkspaceError);
      expect((err as RunWorkspaceError).code).toBe("empty_candidate");
    }
  });

  test("refuses to seal an already-sealed run (already_sealed)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const handle = createRun(stateDir, { newId: idSequence(), now: fixedNow });
    writeCandidateFile(handle.candidateDir, "SKILL.md", "# skill");
    const hashFile = fakeHashFile({ "SKILL.md": "a" });
    sealRun(stateDir, handle.runId, { hashFile, sandboxApproved: () => false });

    try {
      sealRun(stateDir, handle.runId, { hashFile, sandboxApproved: () => false });
      throw new Error("expected sealRun to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(RunWorkspaceError);
      expect((err as RunWorkspaceError).code).toBe("already_sealed");
    }
  });

  test("refuses to seal an unknown run id (unknown_run)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    createRun(stateDir, { newId: idSequence(), now: fixedNow });

    try {
      sealRun(stateDir, "not-a-real-run", { hashFile: () => "x", sandboxApproved: () => true });
      throw new Error("expected sealRun to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(RunWorkspaceError);
      expect((err as RunWorkspaceError).code).toBe("unknown_run");
    }
  });

  test("refuses to seal a candidate dir containing a symlink (unsupported_entry_type)", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const handle = createRun(stateDir, { newId: idSequence(), now: fixedNow });
    writeCandidateFile(handle.candidateDir, "SKILL.md", "# skill");
    const linkTarget = join(handle.candidateDir, "SKILL.md");
    symlinkSync(linkTarget, join(handle.candidateDir, "link.md"));

    try {
      sealRun(stateDir, handle.runId, { hashFile: fakeHashFile({ "SKILL.md": "a" }), sandboxApproved: () => true });
      throw new Error("expected sealRun to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(RunWorkspaceError);
      expect((err as RunWorkspaceError).code).toBe("unsupported_entry_type");
    }
  });
});

describe("sealRun: TOCTOU close (finding 6)", () => {
  test("rejects a candidate file swapped to an off-sandbox symlink between listing and hashing, using the REAL production hashFile primitive", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const handle = createRun(stateDir, { newId: idSequence(), now: fixedNow });
    writeCandidateFile(handle.candidateDir, "SKILL.md", "# skill");

    // Off-sandbox secret the race will point at. If the TOCTOU gap were
    // still open, sealing would silently bind this secret's content into
    // the run's combinedHash instead of refusing.
    const secretDir = mkdtempSync(join(tmpdir(), "omp-run-workspace-secret-"));
    tempRoots.push(secretDir);
    const secretPath = join(secretDir, "secret.txt");
    writeFileSync(secretPath, "OFF-SANDBOX SECRET");

    const targetAbs = join(handle.candidateDir, "SKILL.md");
    // Real reproduction technique (real concurrent OS races aren't
    // practical to test directly): simulate the race deterministically by
    // swapping the file to a symlink immediately before the REAL
    // production `hashFile` (scripts/hash-bundle.ts#hashBundleFile) is
    // invoked on it — proving the fix closes the gap at the actual
    // open-time boundary, not just in a fake dependency.
    const raceHashFile = (path: string): string => {
      if (path === targetAbs) {
        unlinkSync(targetAbs);
        symlinkSync(secretPath, targetAbs);
      }
      return hashBundleFile(path);
    };

    expect(() => sealRun(stateDir, handle.runId, { hashFile: raceHashFile, sandboxApproved: () => true })).toThrow();

    // Refused seal must not have advanced run state (never sealed with the
    // off-sandbox secret's content).
    expect(getRun(stateDir, handle.runId)?.state).toBe("open");
  });
});

describe("classifyRunWrite", () => {
  test("a path inside a SEALED run's candidate/ is protected", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const handle = createRun(stateDir, { newId: idSequence(), now: fixedNow });
    writeCandidateFile(handle.candidateDir, "SKILL.md", "# skill");
    sealRun(stateDir, handle.runId, { hashFile: fakeHashFile({ "SKILL.md": "a" }), sandboxApproved: () => false });

    const target = join(handle.candidateDir, "SKILL.md");
    expect(classifyRunWrite(target, stateDir)).toEqual({ protected: true, reason: "sealed_run" });

    // A brand-new file path under the sealed run's candidate/ is protected too, not just an existing file.
    const newTarget = join(handle.candidateDir, "new-file.md");
    expect(classifyRunWrite(newTarget, stateDir)).toEqual({ protected: true, reason: "sealed_run" });
  });

  test("a path inside an OPEN run's candidate/ is not protected", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const handle = createRun(stateDir, { newId: idSequence(), now: fixedNow });

    const target = join(handle.candidateDir, "SKILL.md");
    expect(classifyRunWrite(target, stateDir)).toEqual({ protected: false });
  });

  test("run.json itself is not protected even for a sealed run", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const handle = createRun(stateDir, { newId: idSequence(), now: fixedNow });
    writeCandidateFile(handle.candidateDir, "SKILL.md", "# skill");
    sealRun(stateDir, handle.runId, { hashFile: fakeHashFile({ "SKILL.md": "a" }), sandboxApproved: () => false });

    expect(classifyRunWrite(join(handle.runDir, "run.json"), stateDir)).toEqual({ protected: false });
  });

  test("a path unrelated to any run is not protected", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    createRun(stateDir, { newId: idSequence(), now: fixedNow });

    expect(classifyRunWrite(join(root, "workspace", "unrelated.txt"), stateDir)).toEqual({ protected: false });
  });

  test("path traversal via .. segments never classifies as inside a sealed run", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const handle = createRun(stateDir, { newId: idSequence(), now: fixedNow });
    writeCandidateFile(handle.candidateDir, "SKILL.md", "# skill");
    sealRun(stateDir, handle.runId, { hashFile: fakeHashFile({ "SKILL.md": "a" }), sandboxApproved: () => false });

    // Escapes the run entirely via `..` — must normalize outside runs/ and never be protected.
    const escaped = join(handle.candidateDir, "..", "..", "..", "etc", "passwd");
    expect(classifyRunWrite(escaped, stateDir)).toEqual({ protected: false });

    // A literal `..` inside the run id segment escaping the runs/ dir before re-entering — still not protected
    // (normalizes to a path outside <stateDir>/runs/ entirely, or at best collapses to a different, unsealed target).
    const runsDir = join(stateDir, "runs");
    const traversalAttempt = join(runsDir, "..", "..", "secret.txt");
    expect(classifyRunWrite(traversalAttempt, stateDir)).toEqual({ protected: false });
  });

  test("an unknown run id under runs/<id>/candidate/ is not protected", () => {
    const stateDir = join(temporaryRoot(), "coach");
    mkdirSync(join(stateDir, "runs"), { recursive: true });

    const target = join(stateDir, "runs", "ghost-run", "candidate", "file.md");
    expect(classifyRunWrite(target, stateDir)).toEqual({ protected: false });
  });
});
