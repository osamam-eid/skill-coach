import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OBSERVATIONS_FILE_NAME } from "../src/coach-state";
import { EvidenceError, groupEvidence, readObservations } from "../src/evidence";
import type { StoredObservation } from "../src/observation";
import type { ObservationImpact, ObservationKind } from "../src/types";

const tempRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-evidence-test-"));
  tempRoots.push(root);
  return realpathSync(root);
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

/** Writes raw lines (already-serialized or plain garbage strings) directly to `<stateDir>/observations.jsonl`. */
function seedObservationsFile(stateDir: string, lines: string[]): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, OBSERVATIONS_FILE_NAME), `${lines.join("\n")}\n`);
}

function makeObservation(overrides: Partial<StoredObservation> = {}): StoredObservation {
  const { observation: observationOverrides, ...rest } = overrides;
  return {
    id: "obs-1",
    recordedAt: "2026-08-08T00:00:00.000Z",
    ...rest,
    observation: {
      kind: "verified_solution" as ObservationKind,
      subject: "widget rendering",
      evidenceRefs: ["ref-1"],
      verification: "reproduced twice",
      affectedArtifacts: ["skill://widgets"],
      impact: "medium" as ObservationImpact,
      ...(observationOverrides ?? {}),
    },
  };
}

describe("readObservations", () => {
  test("returns an empty result when the file does not exist", () => {
    const stateDir = join(temporaryRoot(), "coach");
    expect(readObservations(stateDir)).toEqual({ records: [], malformedLineCount: 0 });
  });

  test("parses valid lines and skips/counts malformed ones", () => {
    const stateDir = join(temporaryRoot(), "coach");
    const valid1 = makeObservation({ id: "obs-1" });
    const valid2 = makeObservation({ id: "obs-2", observation: { ...makeObservation().observation, subject: "other" } });

    seedObservationsFile(stateDir, [
      JSON.stringify(valid1),
      "not json at all {{{",
      JSON.stringify({ id: "obs-missing-fields" }),
      JSON.stringify({ ...valid2, observation: { ...valid2.observation, kind: "not_a_real_kind" } }),
      JSON.stringify(valid2),
      "",
    ]);

    const result = readObservations(stateDir);
    expect(result.malformedLineCount).toBe(3);
    expect(result.records).toHaveLength(2);
    expect(result.records.map((r) => r.id)).toEqual(["obs-1", "obs-2"]);
  });

  test("throws EvidenceError when the file exists but cannot be read", () => {
    const root = temporaryRoot();
    const stateDir = join(root, "coach");
    mkdirSync(stateDir, { recursive: true });
    // A directory in place of the expected file makes readFileSync fail (EISDIR).
    mkdirSync(join(stateDir, OBSERVATIONS_FILE_NAME));

    expect(() => readObservations(stateDir)).toThrow(EvidenceError);
  });
});

describe("groupEvidence", () => {
  test("groups transitively across shared artifact and subject keys", () => {
    const a = makeObservation({
      id: "obs-a",
      observation: { ...makeObservation().observation, subject: "subject-a", affectedArtifacts: ["skill://shared-artifact"] },
    });
    const b = makeObservation({
      id: "obs-b",
      observation: { ...makeObservation().observation, subject: "subject-b", affectedArtifacts: ["skill://shared-artifact"] },
    });
    const c = makeObservation({
      id: "obs-c",
      observation: { ...makeObservation().observation, subject: "subject-b", affectedArtifacts: ["skill://unrelated"] },
    });
    const unrelated = makeObservation({
      id: "obs-d",
      observation: { ...makeObservation().observation, subject: "totally-unrelated", affectedArtifacts: ["skill://nothing-shared"] },
    });

    const groups = groupEvidence([a, b, c, unrelated]);

    expect(groups).toHaveLength(2);
    const bigGroup = groups.find((g) => g.observationIds.includes("obs-a"))!;
    expect(new Set(bigGroup.observationIds)).toEqual(new Set(["obs-a", "obs-b", "obs-c"]));
    const soloGroup = groups.find((g) => g.observationIds.includes("obs-d"))!;
    expect(soloGroup.observationIds).toEqual(["obs-d"]);
  });

  test("keys are lowercased and trimmed before matching", () => {
    const a = makeObservation({
      id: "obs-a",
      observation: { ...makeObservation().observation, subject: "  Widget Rendering  ", affectedArtifacts: ["Skill://Widgets"] },
    });
    const b = makeObservation({
      id: "obs-b",
      observation: { ...makeObservation().observation, subject: "widget rendering", affectedArtifacts: ["skill://widgets"] },
    });

    const groups = groupEvidence([a, b]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.keys).toContain("widget rendering");
    expect(groups[0]!.keys).toContain("skill://widgets");
  });

  test("independent occurrences: identical evidenceRefs sets collapse to one, differing sets count separately", () => {
    const same1 = makeObservation({ id: "obs-1", observation: { ...makeObservation().observation, evidenceRefs: ["ref-a", "ref-b"] } });
    const same2 = makeObservation({ id: "obs-2", observation: { ...makeObservation().observation, evidenceRefs: ["ref-b", "ref-a"] } }); // same set, different order
    const different = makeObservation({ id: "obs-3", observation: { ...makeObservation().observation, evidenceRefs: ["ref-c"] } });

    const [group] = groupEvidence([same1, same2, different]);
    expect(group!.observationIds).toHaveLength(3);
    expect(group!.independentOccurrences).toBe(2);
  });

  test("maxImpact takes the highest impact among members (low < medium < high)", () => {
    const low = makeObservation({ id: "obs-1", observation: { ...makeObservation().observation, impact: "low" } });
    const high = makeObservation({ id: "obs-2", observation: { ...makeObservation().observation, impact: "high" } });
    const medium = makeObservation({ id: "obs-3", observation: { ...makeObservation().observation, impact: "medium" } });

    const [group] = groupEvidence([low, high, medium]);
    expect(group!.maxImpact).toBe("high");
  });

  test("allVerified is false when any member has a blank verification statement", () => {
    const verified = makeObservation({ id: "obs-1" });
    const blank = makeObservation({ id: "obs-2", observation: { ...makeObservation().observation, verification: "   " } });

    const [allGood] = groupEvidence([verified]);
    expect(allGood!.allVerified).toBe(true);

    const [mixed] = groupEvidence([verified, blank]);
    expect(mixed!.allVerified).toBe(false);
  });

  test("groupId is deterministic for the same member set regardless of grouping-call order", () => {
    const a = makeObservation({ id: "obs-a" });
    const b = makeObservation({ id: "obs-b", observation: { ...makeObservation().observation, subject: "totally different" } });
    // Force a and b into the same group via a shared artifact.
    a.observation.affectedArtifacts = ["skill://shared"];
    b.observation.affectedArtifacts = ["skill://shared"];

    const [group1] = groupEvidence([a, b]);
    const [group2] = groupEvidence([b, a]);

    expect(group1!.groupId).toBe(group2!.groupId);
    expect(group1!.groupId).toMatch(/^[0-9a-f]{12}$/);
  });

  test("returns an empty array for an empty input", () => {
    expect(groupEvidence([])).toEqual([]);
  });
});
