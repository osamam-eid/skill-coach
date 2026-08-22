import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkCoachPreconditions,
  evaluateCoachPreconditions,
  extractCoachPreconditionValues,
  readCoachPreconditionValues,
} from "../src/precondition.ts";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function fixtureDir(): string {
  const root = mkdtempSync(join(tmpdir(), "coach-precondition-test-"));
  roots.push(root);
  return root;
}

const SATISFIED_CONFIG = `providers:
  webSearchOrder:
    - exa
checkpoint:
  enabled: true
autolearn:
  enabled: true
  autoContinue: true
edit:
  something: value
memory:
  backend: hindsight
hindsight:
  apiUrl: http://hind:8888
  apiToken: SYNTHETIC_TOKEN_DO_NOT_USE
  bankId: some-bank
`;

describe("evaluateCoachPreconditions (pure, fixture values)", () => {
  it("passes when both named settings are satisfied", () => {
    expect(evaluateCoachPreconditions({ autolearnEnabled: true, memoryBackend: "hindsight" })).toEqual({ ok: true });
  });

  it("fails visibly when autolearn.enabled is missing", () => {
    const result = evaluateCoachPreconditions({ autolearnEnabled: undefined, memoryBackend: "hindsight" });
    expect(result).toEqual({ ok: false, reason: "autolearn.enabled is not set" });
  });

  it("fails visibly when memory.backend is missing", () => {
    const result = evaluateCoachPreconditions({ autolearnEnabled: true, memoryBackend: undefined });
    expect(result).toEqual({ ok: false, reason: "memory.backend is not set" });
  });

  it("fails on a malformed (non-boolean) autolearn.enabled value", () => {
    const result = evaluateCoachPreconditions({ autolearnEnabled: "true", memoryBackend: "hindsight" });
    expect(result).toEqual({ ok: false, reason: "autolearn.enabled is not true" });
  });

  it("fails when autolearn.enabled is explicitly false", () => {
    const result = evaluateCoachPreconditions({ autolearnEnabled: false, memoryBackend: "hindsight" });
    expect(result).toEqual({ ok: false, reason: "autolearn.enabled is not true" });
  });

  it("fails when memory.backend is set to a wrong value", () => {
    const result = evaluateCoachPreconditions({ autolearnEnabled: true, memoryBackend: "mnemopi" });
    expect(result).toEqual({ ok: false, reason: 'memory.backend is not "hindsight"' });
  });

  it("checks autolearn.enabled before memory.backend", () => {
    const result = evaluateCoachPreconditions({ autolearnEnabled: undefined, memoryBackend: "mnemopi" });
    expect(result).toEqual({ ok: false, reason: "autolearn.enabled is not set" });
  });
});

describe("extractCoachPreconditionValues (fixture text, no live config)", () => {
  it("extracts both values from a satisfied fixture", () => {
    expect(extractCoachPreconditionValues(SATISFIED_CONFIG)).toEqual({
      autolearnEnabled: true,
      memoryBackend: "hindsight",
    });
  });

  it("never surfaces unrelated config content (e.g. hindsight.apiToken)", () => {
    const values = extractCoachPreconditionValues(SATISFIED_CONFIG);
    expect(Object.keys(values).sort()).toEqual(["autolearnEnabled", "memoryBackend"]);
    expect(JSON.stringify(values)).not.toContain("SYNTHETIC_TOKEN_DO_NOT_USE");
    expect(JSON.stringify(values)).not.toContain("apiToken");
  });

  it("reports missing when the autolearn section is entirely absent", () => {
    const text = "memory:\n  backend: hindsight\n";
    expect(extractCoachPreconditionValues(text)).toEqual({ autolearnEnabled: undefined, memoryBackend: "hindsight" });
  });

  it("reports missing on a malformed flat-scalar autolearn key (not a mapping)", () => {
    const text = "autolearn: true\nmemory:\n  backend: hindsight\n";
    expect(extractCoachPreconditionValues(text)).toEqual({ autolearnEnabled: undefined, memoryBackend: "hindsight" });
  });

  it("extracts explicit wrong values rather than defaulting them away", () => {
    const text = "autolearn:\n  enabled: false\nmemory:\n  backend: mnemopi\n";
    expect(extractCoachPreconditionValues(text)).toEqual({ autolearnEnabled: false, memoryBackend: "mnemopi" });
  });

  it("ignores comments and blank lines", () => {
    const text = "# top comment\nautolearn:\n  # inline note\n  enabled: true\n\nmemory:\n  backend: hindsight # trailing\n";
    expect(extractCoachPreconditionValues(text)).toEqual({ autolearnEnabled: true, memoryBackend: "hindsight" });
  });
});

describe("readCoachPreconditionValues (temp-file fixtures, never the live config)", () => {
  it("reads a satisfied fixture file", () => {
    const dir = fixtureDir();
    writeFileSync(join(dir, "config.yml"), SATISFIED_CONFIG);
    const result = readCoachPreconditionValues(dir);
    expect(result.error).toBeUndefined();
    expect(result.values).toEqual({ autolearnEnabled: true, memoryBackend: "hindsight" });
  });

  it("fails visibly with a path-only diagnostic when config.yml is missing", () => {
    const dir = fixtureDir();
    const result = readCoachPreconditionValues(dir);
    expect(result.error).toBe(`config.yml not readable at ${join(dir, "config.yml")}`);
    expect(result.values).toEqual({ autolearnEnabled: undefined, memoryBackend: undefined });
  });

  it("never leaks unrelated config content through the error path either", () => {
    const dir = fixtureDir();
    writeFileSync(join(dir, "config.yml"), SATISFIED_CONFIG);
    const result = readCoachPreconditionValues(dir);
    expect(JSON.stringify(result)).not.toContain("SYNTHETIC_TOKEN_DO_NOT_USE");
  });
});

describe("checkCoachPreconditions (end-to-end over fixtures)", () => {
  it("passes for a satisfied fixture config", () => {
    const dir = fixtureDir();
    writeFileSync(join(dir, "config.yml"), SATISFIED_CONFIG);
    expect(checkCoachPreconditions(dir)).toEqual({ ok: true });
  });

  it("fails closed for a missing config file", () => {
    const dir = fixtureDir();
    expect(checkCoachPreconditions(dir)).toEqual({
      ok: false,
      reason: `config.yml not readable at ${join(dir, "config.yml")}`,
    });
  });

  it("fails closed for a malformed autolearn section", () => {
    const dir = fixtureDir();
    writeFileSync(join(dir, "config.yml"), "autolearn: true\nmemory:\n  backend: hindsight\n");
    expect(checkCoachPreconditions(dir)).toEqual({ ok: false, reason: "autolearn.enabled is not set" });
  });

  it("fails closed for a wrong memory.backend value", () => {
    const dir = fixtureDir();
    writeFileSync(join(dir, "config.yml"), "autolearn:\n  enabled: true\nmemory:\n  backend: mnemopi\n");
    expect(checkCoachPreconditions(dir)).toEqual({ ok: false, reason: 'memory.backend is not "hindsight"' });
  });
});
