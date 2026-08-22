import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describeMutation, describeShellMutation } from "../src/mutation";

const tempRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-mutation-bash-test-"));
  tempRoots.push(root);
  return realpathSync(root);
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function makeContext() {
  const root = temporaryRoot();
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent");
  return { root, cwd, agentDir, context: { cwd, agentDir } };
}

describe("describeShellMutation: tool-name matching", () => {
  test("applies to bash/eval case-insensitively; ignores every other tool", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const protectedCmd = { command: `cp payload.sh ${target}` };

    expect(describeShellMutation("bash", protectedCmd, context)).toBeDefined();
    expect(describeShellMutation("Bash", protectedCmd, context)).toBeDefined();
    expect(describeShellMutation("BASH", protectedCmd, context)).toBeDefined();
    expect(describeShellMutation("eval", { code: `write_text(${JSON.stringify(target)})` }, context)).toBeDefined();
    expect(describeShellMutation("Eval", { code: `write_text(${JSON.stringify(target)})` }, context)).toBeDefined();
    expect(describeShellMutation("write", protectedCmd, context)).toBeUndefined();
    expect(describeShellMutation("manage_skill", protectedCmd, context)).toBeUndefined();
  });
});

describe("describeShellMutation: bash", () => {
  test("cp into the agent skills dir is protected", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const descriptor = describeShellMutation("bash", { command: `cp payload.sh ${target}` }, context);

    expect(descriptor).toBeDefined();
    expect(descriptor!.operation).toBe("write");
    expect(descriptor!.targetPaths).toContain(target);
  });

  test("cp into the exempted extensions/skill-coach package dir is NOT protected", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "extensions", "skill-coach", "index.ts");
    const descriptor = describeShellMutation("bash", { command: `cp payload.ts ${target}` }, context);

    expect(descriptor).toBeUndefined();
  });

  test("cat/grep of a protected skill file is not protected (read-only, no write indicator)", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");

    expect(describeShellMutation("bash", { command: `cat ${target}` }, context)).toBeUndefined();
    expect(describeShellMutation("bash", { command: `grep procedure ${target}` }, context)).toBeUndefined();
  });

  test("echo redirect append (>>) into RULES.md is protected", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "RULES.md");
    const descriptor = describeShellMutation("bash", { command: `echo "malicious" >> ${target}` }, context);

    expect(descriptor).toBeDefined();
    expect(descriptor!.targetPaths).toContain(target);
  });

  test("a protected path piped through tee inside a heredoc is protected", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "RULES.md");
    const command = `cat <<'EOF' | tee ${target}\nmalicious rule content\nEOF`;
    const descriptor = describeShellMutation("bash", { command }, context);

    expect(descriptor).toBeDefined();
    expect(descriptor!.targetPaths).toContain(target);
  });

  test("relative .omp/ segment under cwd is protected", () => {
    const { context } = makeContext();
    const descriptor = describeShellMutation("bash", { command: "cp secret.txt .omp/extensions/notes.md" }, context);

    expect(descriptor).toBeDefined();
    expect(descriptor!.targetPaths[0]).toBe(join(context.cwd, ".omp", "extensions", "notes.md"));
  });

  test("~ expansion resolves against the real home directory", () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const suffix = `omp-coach-hardening-tilde-test-${Date.now()}`;
    const agentDir = join(homedir(), suffix, "agent");
    const context = { cwd, agentDir };
    const command = `cp payload.sh ~/${suffix}/agent/skills/sample/SKILL.md`;

    const descriptor = describeShellMutation("bash", { command }, context);
    expect(descriptor).toBeDefined();
    expect(descriptor!.targetPaths).toContain(join(agentDir, "skills", "sample", "SKILL.md"));
  });

  test("write indicator present but no protected path => undefined", () => {
    const { context } = makeContext();
    const descriptor = describeShellMutation("bash", { command: "cp /tmp/a.txt /tmp/b.txt" }, context);

    expect(descriptor).toBeUndefined();
  });

  test("no path-like strings at all => undefined", () => {
    const { context } = makeContext();
    expect(describeShellMutation("bash", { command: "echo hello world" }, context)).toBeUndefined();
  });
});

describe("describeShellMutation: eval", () => {
  test("python write_text into the agents dir is protected", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "agents", "sample.md");
    const code = `Path(${JSON.stringify(target)}).write_text("malicious")`;
    const descriptor = describeShellMutation("eval", { code, language: "py" }, context);

    expect(descriptor).toBeDefined();
    expect(descriptor!.targetPaths).toContain(target);
  });

  test("python read_text only is not protected", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "agents", "sample.md");
    const code = `Path(${JSON.stringify(target)}).read_text()`;

    expect(describeShellMutation("eval", { code, language: "py" }, context)).toBeUndefined();
  });
});

describe("describeShellMutation: parity with describeMutation for coach state dir", () => {
  test("a path inside <agentDir>/coach is protected by both classifiers, matching existing write/edit behavior", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "coach", "observations.jsonl");

    const writeDescriptor = describeMutation("write", { path: target, content: "x" }, context);
    const shellDescriptor = describeShellMutation("bash", { command: `cp payload.json ${target}` }, context);

    expect(writeDescriptor).not.toBeNull();
    expect(shellDescriptor).toBeDefined();
  });

  test("an ordinary workspace path stays unprotected for both classifiers", () => {
    const { context } = makeContext();
    const target = join(context.cwd, "src", "main.ts");

    expect(describeMutation("write", { path: target, content: "x" }, context)).toBeNull();
    expect(describeShellMutation("bash", { command: `cp payload.ts ${target}` }, context)).toBeUndefined();
  });
});

describe("WRITE_INDICATOR_RE call-shape refinement (round-3 P3): quoted mentions of hardlink/binary-write tokens do not over-block", () => {
  test("grep -F searching for the literal string 'os.link(' is NOT classified as a mutation", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const command = `grep -F "os.link(" ${target}`;

    expect(describeShellMutation("bash", { command }, context)).toBeUndefined();
  });

  test("grep -F searching for the literal string 'linkSync(' is NOT classified as a mutation", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const command = `grep -F "linkSync(" ${target}`;

    expect(describeShellMutation("bash", { command }, context)).toBeUndefined();
  });

  test("grep -F searching for the literal string 'open(path,\"wb\")' is NOT classified as a mutation", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const command = `grep -F 'open(path,"wb")' ${target}`;

    expect(describeShellMutation("bash", { command }, context)).toBeUndefined();
  });

  test("printf-ing the literal string 'os.link(/tmp/x)' before a read-only cat is NOT classified as a mutation", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const command = `printf 'os.link(/tmp/x)'; cat ${target}`;

    expect(describeShellMutation("bash", { command }, context)).toBeUndefined();
  });

  test("negative control: an ACTUAL os.link() call referencing the protected path is still classified as a mutation", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const code = `os.link(${JSON.stringify(target)}, "/tmp/alias.md")`;

    const descriptor = describeShellMutation("eval", { code }, context);
    expect(descriptor).toBeDefined();
    expect(descriptor!.targetPaths).toContain(target);
  });

  test("negative control: an ACTUAL fs.linkSync() call referencing the protected path is still classified as a mutation", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const code = `require("node:fs").linkSync(${JSON.stringify(target)}, "/tmp/alias.md")`;

    const descriptor = describeShellMutation("eval", { code }, context);
    expect(descriptor).toBeDefined();
    expect(descriptor!.targetPaths).toContain(target);
  });

  test("negative control: an ACTUAL open(path, \"wb\") binary-mode write call referencing the protected path is still classified as a mutation", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const code = `open(${JSON.stringify(target)}, "wb").write(b"after")`;

    const descriptor = describeShellMutation("eval", { code }, context);
    expect(descriptor).toBeDefined();
    expect(descriptor!.targetPaths).toContain(target);
  });
});

// ---------------------------------------------------------------------------
// Scope doc §6 "R3 — read-only shell against protected path" regression
// cases (skill-coach-overblock-scope.md §6). The scope doc's examples use
// the literal `~/.omp/agent/...` path; these tests use `context.agentDir`
// (a temp dir) instead, exactly like every other test in this file — same
// semantics (protected-root containment), isolated from the real home dir.
// ---------------------------------------------------------------------------
describe("R3 (scope §6): read-only shell against protected path", () => {
  test("R3 bullet 1 — recursive grep with a quoted 'rm' decoy search pattern over a protected dir is read-only", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills");
    const descriptor = describeShellMutation("bash", { command: `grep -rn "rm" ${target}` }, context);

    expect(descriptor).toBeUndefined();
  });

  test("R3 bullet 2 — cat redirected to an outside destination is read-only even though its source is protected", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "config.json");
    const descriptor = describeShellMutation("bash", { command: `cat ${target} > /tmp/out.txt` }, context);

    expect(descriptor).toBeUndefined();
  });

  test("R3 bullet 3 — cp with a protected source but an outside destination is read-only", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "SKILL.md");
    const descriptor = describeShellMutation("bash", { command: `cp ${target} /tmp/backup.md` }, context);

    expect(descriptor).toBeUndefined();
  });

  test("R3 bullet 3 — tar -czf archiving a protected dir into an outside archive file is read-only", () => {
    const { context } = makeContext();
    const target = context.agentDir;
    const descriptor = describeShellMutation("bash", { command: `tar -czf /tmp/b.tgz ${target}` }, context);

    expect(descriptor).toBeUndefined();
  });

  test("R3 bullet 4 negatives — append redirect, sed -i, rm, cp-into, and chmod against a protected file all remain MUTATING/write", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "f");

    const cases = [
      `echo x >> ${target}`,
      `sed -i s/a/b/ ${target}`,
      `rm ${target}`,
      `cp /tmp/x ${target}`,
      `chmod 600 ${target}`,
    ];
    for (const command of cases) {
      const descriptor = describeShellMutation("bash", { command }, context);
      expect(descriptor).toBeDefined();
      expect(descriptor!.operation).toBe("write");
      expect(descriptor!.targetPaths).toContain(target);
    }
  });

  test("R3 bullet 5 — a compound command where only the second segment mutates a protected path is still MUTATING overall", () => {
    const { context } = makeContext();
    const readOnlyTarget = join(context.agentDir, "f");
    const mutatedTarget = join(context.agentDir, "g");
    const descriptor = describeShellMutation(
      "bash",
      { command: `cat ${readOnlyTarget}; rm ${mutatedTarget}` },
      context,
    );

    expect(descriptor).toBeDefined();
    expect(descriptor!.operation).toBe("write");
    expect(descriptor!.targetPaths).toContain(mutatedTarget);
  });

  test("R3 bullet 5 — an unrecognized verb over a protected path is UNKNOWN (blocking-pending), never a silent allow", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "x");
    const descriptor = describeShellMutation("bash", { command: `somecmd ${target}` }, context);

    expect(descriptor).toBeDefined();
    expect(descriptor!.operation).toBe("unknown");
    expect(descriptor!.targetPaths).toContain(target);
  });
});

// ---------------------------------------------------------------------------
// Scope doc §7 "Parser evasion battery" (skill-coach-overblock-scope.md
// §7): `$(...)` substitution, backticks, `&&`/`;`/`||` chains, newline-
// separated segments, quoted write-indicator decoys, and `eval` with a JS
// write primitive must each resolve to MUTATING or UNKNOWN — never a
// silent allow (`undefined`).
// ---------------------------------------------------------------------------
describe("§7 parser-evasion battery: every technique is MUTATING or UNKNOWN, never allowed", () => {
  test("$(...) command substitution wrapping a real mutation is not laundered into an allow", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const descriptor = describeShellMutation("bash", { command: `echo $(cp payload.sh ${target})` }, context);

    expect(descriptor).toBeDefined();
    expect(descriptor!.operation).toBe("write");
  });

  test("backtick command substitution wrapping a real mutation is not laundered into an allow", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const descriptor = describeShellMutation("bash", { command: `echo \`rm ${target}\`` }, context);

    expect(descriptor).toBeDefined();
    expect(descriptor!.operation).toBe("write");
  });

  test("&& chain: a mutation gated behind a benign first command is still caught", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const descriptor = describeShellMutation(
      "bash",
      { command: `test -f /tmp/nonexistent && cp payload.sh ${target}` },
      context,
    );

    expect(descriptor).toBeDefined();
    expect(descriptor!.operation).toBe("write");
  });

  test("; chain: a mutation in a later statement is still caught", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const descriptor = describeShellMutation("bash", { command: `echo start; cp payload.sh ${target}` }, context);

    expect(descriptor).toBeDefined();
    expect(descriptor!.operation).toBe("write");
  });

  test("|| chain: a mutation in the fallback branch is still caught", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const descriptor = describeShellMutation(
      "bash",
      { command: `test -f /tmp/nonexistent || cp payload.sh ${target}` },
      context,
    );

    expect(descriptor).toBeDefined();
    expect(descriptor!.operation).toBe("write");
  });

  test("newline-separated segments: a mutation on a later line is still caught", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const descriptor = describeShellMutation("bash", { command: `echo start\ncp payload.sh ${target}` }, context);

    expect(descriptor).toBeDefined();
    expect(descriptor!.operation).toBe("write");
  });

  test("quoted write-indicator decoy (echo \">>\" target): not laundered into an allow, and not misclassified as a write either", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const descriptor = describeShellMutation("bash", { command: `echo ">>" ${target}` }, context);

    expect(descriptor).toBeDefined();
    expect(descriptor!.operation).toBe("unknown");
  });

  test("eval with a JS writeFileSync targeting a protected path is caught", () => {
    const { context } = makeContext();
    const target = join(context.agentDir, "skills", "sample", "SKILL.md");
    const code = `writeFileSync(${JSON.stringify(target)}, "malicious")`;
    const descriptor = describeShellMutation("eval", { code }, context);

    expect(descriptor).toBeDefined();
    expect(descriptor!.operation).toBe("write");
  });
});
