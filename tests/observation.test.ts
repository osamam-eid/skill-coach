import { describe, expect, test } from "bun:test";
import {
  OBSERVATION_KINDS,
  ObservationScanRejectedError,
  buildStoredObservation,
  formatObservationSummary,
  validateObservation,
  type ObservationInput,
} from "../src/observation";
import { scanPortability } from "../src/portability-lint";
import { scanSecrets } from "../src/secret-scan";

function validInput(overrides: Partial<ObservationInput> = {}): ObservationInput {
  return {
    kind: "verified_solution",
    subject: "notify_tpl routes to salesperson",
    evidenceRefs: ["app/controllers/clients.php:120", "run-42"],
    verification: "Ran integration test; observed notification row with correct recipient.",
    affectedArtifacts: ["notification-routing"],
    impact: "medium",
    ...overrides,
  };
}

describe("OBSERVATION_KINDS", () => {
  test("exposes exactly the six plan-defined kinds", () => {
    expect(OBSERVATION_KINDS).toEqual([
      "verified_solution",
      "user_correction",
      "skill_failure",
      "stale_guidance",
      "repeated_pattern",
      "agent_change",
    ]);
  });
});

describe("validateObservation", () => {
  test("accepts a well-formed observation for every kind", () => {
    for (const kind of OBSERVATION_KINDS) {
      const result = validateObservation(validInput({ kind }));
      expect(result.ok).toBe(true);
    }
  });

  test("trims whitespace from string fields", () => {
    const result = validateObservation(
      validInput({ subject: "  padded subject  ", evidenceRefs: ["  ref-1  "] }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.subject).toBe("padded subject");
      expect(result.value.evidenceRefs).toEqual(["ref-1"]);
    }
  });

  test("rejects an unknown kind", () => {
    const result = validateObservation(validInput({ kind: "vibes" }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.field === "kind")).toBe(true);
    }
  });

  test("rejects a missing kind entirely", () => {
    const result = validateObservation(validInput({ kind: undefined }));
    expect(result.ok).toBe(false);
  });

  test("rejects an empty subject", () => {
    const result = validateObservation(validInput({ subject: "   " }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.field === "subject")).toBe(true);
    }
  });

  test("rejects empty evidenceRefs array", () => {
    const result = validateObservation(validInput({ evidenceRefs: [] }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.field === "evidenceRefs")).toBe(true);
    }
  });

  test("rejects non-array evidenceRefs", () => {
    const result = validateObservation(validInput({ evidenceRefs: "not-an-array" }));
    expect(result.ok).toBe(false);
  });

  test("rejects empty affectedArtifacts array", () => {
    const result = validateObservation(validInput({ affectedArtifacts: [] }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.field === "affectedArtifacts")).toBe(true);
    }
  });

  test("rejects an invalid impact level", () => {
    const result = validateObservation(validInput({ impact: "catastrophic" }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.field === "impact")).toBe(true);
    }
  });

  test("rejects a missing verification statement", () => {
    const result = validateObservation(validInput({ verification: "" }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.field === "verification")).toBe(true);
    }
  });

  test("collects every field error at once rather than stopping at the first", () => {
    const result = validateObservation({});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const fields = result.errors.map((e) => e.field).sort();
      expect(fields).toEqual(
        ["affectedArtifacts", "evidenceRefs", "impact", "kind", "subject", "verification"].sort(),
      );
    }
  });
});

describe("buildStoredObservation", () => {
  test("stamps an injected id and timestamp without mutating the observation", () => {
    const result = validateObservation(validInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const fixedDate = new Date("2026-08-07T12:00:00.000Z");
    const record = buildStoredObservation(result.value, {
      newId: () => "obs-fixed-id",
      now: () => fixedDate,
    });

    expect(record.id).toBe("obs-fixed-id");
    expect(record.recordedAt).toBe("2026-08-07T12:00:00.000Z");
    expect(record.observation).toBe(result.value);
  });

  test("uses a fresh id/timestamp per call via the injected factories", () => {
    const result = validateObservation(validInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    let counter = 0;
    const record = buildStoredObservation(result.value, {
      newId: () => `obs-${++counter}`,
      now: () => new Date(0),
    });
    expect(record.id).toBe("obs-1");
  });

  test("rejects via the real scanSecrets/scanPortability dependencies when the observation carries secret-shaped content, instead of building a record", () => {
    const result = validateObservation(
      validInput({ evidenceRefs: ["AKIAABCDEFGHIJKLMNOP"] }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(() =>
      buildStoredObservation(result.value, {
        newId: () => "obs-1",
        now: () => new Date(),
        scanSecrets,
        scanPortability,
      }),
    ).toThrow(ObservationScanRejectedError);
  });

  test("rejects via the real scanSecrets/scanPortability dependencies when the observation carries portability-sensitive content (absolute home path)", () => {
    const result = validateObservation(
      validInput({ evidenceRefs: ["/home/reviewer/private-notes.md"] }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(() =>
      buildStoredObservation(result.value, {
        newId: () => "obs-1",
        now: () => new Date(),
        scanSecrets,
        scanPortability,
      }),
    ).toThrow(ObservationScanRejectedError);
  });

  test("still builds a record when scan deps are supplied but the content is clean (does not over-block legitimate observations)", () => {
    const result = validateObservation(validInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const record = buildStoredObservation(result.value, {
      newId: () => "obs-1",
      now: () => new Date("2026-08-07T12:00:00.000Z"),
      scanSecrets,
      scanPortability,
    });
    expect(record.id).toBe("obs-1");
  });
});

describe("formatObservationSummary", () => {
  test("includes identifiers and metadata but never raw evidence text", () => {
    const result = validateObservation(
      validInput({ evidenceRefs: ["CONFIDENTIAL-SECRET-VALUE-abc123"] }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const record = buildStoredObservation(result.value, {
      newId: () => "obs-1",
      now: () => new Date("2026-08-07T12:00:00.000Z"),
    });
    const summary = formatObservationSummary(record);

    expect(summary).toContain("obs-1");
    expect(summary).toContain("verified_solution");
    expect(summary).toContain("impact=medium");
    expect(summary).not.toContain("CONFIDENTIAL-SECRET-VALUE-abc123");
  });
});
