import { describe, expect, test } from "bun:test";
import {
  PROPOSAL_STATES,
  PROPOSAL_USEFULNESS_STATES,
  buildStoredProposal,
  formatProposalSummary,
  validateProposal,
  type ProposalInput,
} from "../src/proposal";
import { OBSERVATION_KINDS } from "../src/observation";

function validInput(overrides: Partial<ProposalInput> = {}): ProposalInput {
  return {
    state: "SKILL_PROPOSAL",
    usefulness: "USEFUL",
    subject: "Consolidate duplicate retry guidance",
    evidenceRefs: ["run/abc123", "src/handlers.ts:40-60"],
    rationale: "Two independent verified failures traced to the same stale retry procedure.",
    affectedArtifacts: ["skill://retry-guidance"],
    risks: ["May shadow a more specific existing skill trigger"],
    humanGate: { required: true, gate: "Plannotator review + /coach approve" },
    ...overrides,
  };
}

const NO_MUTATION_STATES = ["NO_ACTION", "BLOCKED_EVIDENCE"] as const;
const MUTATION_STATES = [
  "MEMORY_PROPOSAL",
  "SKILL_PROPOSAL",
  "AGENT_PROPOSAL",
  "RULE_PROPOSAL",
  "CONFIG_OR_SECRET_ACTION",
] as const;

describe("PROPOSAL_STATES", () => {
  test("exposes exactly the seven plan-defined states", () => {
    expect(PROPOSAL_STATES).toEqual([
      "NO_ACTION",
      "MEMORY_PROPOSAL",
      "SKILL_PROPOSAL",
      "AGENT_PROPOSAL",
      "RULE_PROPOSAL",
      "CONFIG_OR_SECRET_ACTION",
      "BLOCKED_EVIDENCE",
    ]);
  });
});

describe("PROPOSAL_USEFULNESS_STATES", () => {
  test("exposes exactly the three usefulness states", () => {
    expect(PROPOSAL_USEFULNESS_STATES).toEqual(["USEFUL", "NOT_USEFUL", "INSUFFICIENT_EVIDENCE"]);
  });
});

describe("validateProposal", () => {
  test("accepts a well-formed mutation-implying proposal for every mutation state", () => {
    for (const state of MUTATION_STATES) {
      const result = validateProposal(validInput({ state, humanGate: { required: true, gate: "review" } }));
      expect(result.ok).toBe(true);
    }
  });

  test("accepts a well-formed non-mutation proposal with humanGate.required = false", () => {
    for (const state of NO_MUTATION_STATES) {
      const result = validateProposal(
        validInput({ state, usefulness: "NOT_USEFUL", humanGate: { required: false, gate: "No mutation proposed" } }),
      );
      expect(result.ok).toBe(true);
    }
  });

  test("accepts a well-formed non-mutation proposal even when humanGate.required = true", () => {
    const result = validateProposal(
      validInput({ state: "NO_ACTION", humanGate: { required: true, gate: "Optional extra review" } }),
    );
    expect(result.ok).toBe(true);
  });

  test("trims whitespace from string fields", () => {
    const result = validateProposal(
      validInput({
        subject: "  padded subject  ",
        evidenceRefs: [" run/1 ", " run/2 "],
        rationale: "  padded rationale  ",
        affectedArtifacts: [" skill://a "],
        risks: [" some risk "],
        humanGate: { required: true, gate: " trimmed gate " },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.subject).toBe("padded subject");
    expect(result.value.evidenceRefs).toEqual(["run/1", "run/2"]);
    expect(result.value.rationale).toBe("padded rationale");
    expect(result.value.affectedArtifacts).toEqual(["skill://a"]);
    expect(result.value.risks).toEqual(["some risk"]);
    expect(result.value.humanGate.gate).toBe("trimmed gate");
  });

  test("rejects an unknown state", () => {
    const result = validateProposal(validInput({ state: "AUTO_APPLY" }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "state")).toBe(true);
  });

  test("rejects a missing state entirely", () => {
    const input = validInput();
    delete (input as Record<string, unknown>).state;
    const result = validateProposal(input);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "state")).toBe(true);
  });

  test("rejects an unknown usefulness value", () => {
    const result = validateProposal(validInput({ usefulness: "MAYBE" }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "usefulness")).toBe(true);
  });

  test("rejects an empty subject", () => {
    const result = validateProposal(validInput({ subject: "   " }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "subject")).toBe(true);
  });

  test("rejects a subject over the bound", () => {
    const result = validateProposal(validInput({ subject: "x".repeat(201) }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "subject")).toBe(true);
  });

  test("rejects missing evidence — empty evidenceRefs array", () => {
    const result = validateProposal(validInput({ evidenceRefs: [] }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "evidenceRefs")).toBe(true);
  });

  test("rejects missing evidence — evidenceRefs entirely absent", () => {
    const input = validInput();
    delete (input as Record<string, unknown>).evidenceRefs;
    const result = validateProposal(input);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "evidenceRefs")).toBe(true);
  });

  test("rejects non-array evidenceRefs", () => {
    const result = validateProposal(validInput({ evidenceRefs: "run/1" }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "evidenceRefs")).toBe(true);
  });

  test("rejects evidenceRefs beyond the max item count", () => {
    const result = validateProposal(validInput({ evidenceRefs: Array.from({ length: 33 }, (_, i) => `run/${i}`) }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "evidenceRefs")).toBe(true);
  });

  test("rejects an empty affectedArtifacts array", () => {
    const result = validateProposal(validInput({ affectedArtifacts: [] }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "affectedArtifacts")).toBe(true);
  });

  test("rejects a missing rationale", () => {
    const result = validateProposal(validInput({ rationale: "" }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "rationale")).toBe(true);
  });

  test("accepts an empty risks array — absence of risk is valid", () => {
    const result = validateProposal(validInput({ risks: [] }));
    expect(result.ok).toBe(true);
  });

  test("rejects risks beyond the max item count", () => {
    const result = validateProposal(validInput({ risks: Array.from({ length: 17 }, (_, i) => `risk ${i}`) }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "risks")).toBe(true);
  });

  test("rejects a non-string risk item", () => {
    const result = validateProposal(validInput({ risks: [42] }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "risks")).toBe(true);
  });

  test("rejects a missing humanGate", () => {
    const input = validInput();
    delete (input as Record<string, unknown>).humanGate;
    const result = validateProposal(input);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "humanGate")).toBe(true);
  });

  test("rejects a non-object humanGate", () => {
    const result = validateProposal(validInput({ humanGate: "yes" }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "humanGate")).toBe(true);
  });

  test("rejects a humanGate with an unknown extra field", () => {
    const result = validateProposal(
      validInput({ humanGate: { required: true, gate: "review", approvedBy: "someone" } }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "humanGate")).toBe(true);
  });

  test("rejects a humanGate.required that is not boolean", () => {
    const result = validateProposal(validInput({ humanGate: { required: "true", gate: "review" } }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "humanGate.required")).toBe(true);
  });

  test("rejects a humanGate.gate that is empty", () => {
    const result = validateProposal(validInput({ humanGate: { required: true, gate: "" } }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.field === "humanGate.gate")).toBe(true);
  });

  test("fails closed: rejects humanGate.required = false for every mutation-implying state", () => {
    for (const state of MUTATION_STATES) {
      const result = validateProposal(validInput({ state, humanGate: { required: false, gate: "skip review" } }));
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.errors.some((e) => e.field === "humanGate.required")).toBe(true);
    }
  });

  test("collects every field error at once rather than stopping at the first", () => {
    const result = validateProposal({
      state: "NOT_A_STATE",
      usefulness: "NOT_A_VALUE",
      subject: "",
      evidenceRefs: [],
      rationale: "",
      affectedArtifacts: [],
      risks: "not-an-array",
      humanGate: null,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const fields = result.errors.map((e) => e.field);
    expect(fields).toContain("state");
    expect(fields).toContain("usefulness");
    expect(fields).toContain("subject");
    expect(fields).toContain("evidenceRefs");
    expect(fields).toContain("rationale");
    expect(fields).toContain("affectedArtifacts");
    expect(fields).toContain("risks");
    expect(fields).toContain("humanGate");
  });
});

describe("buildStoredProposal", () => {
  test("attaches an injected id and ISO timestamp without mutating the proposal", () => {
    const result = validateProposal(validInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const fixedDate = new Date("2026-08-08T00:00:00.000Z");
    const record = buildStoredProposal(result.value, {
      newId: () => "proposal-1",
      now: () => fixedDate,
    });

    expect(record.id).toBe("proposal-1");
    expect(record.recordedAt).toBe(fixedDate.toISOString());
    expect(record.proposal).toEqual(result.value);
  });
});

describe("formatProposalSummary", () => {
  test("renders a metadata-only line without leaking evidence or rationale content", () => {
    const result = validateProposal(
      validInput({
        subject: "Visible subject",
        evidenceRefs: ["secret-looking-ref-should-not-leak"],
        rationale: "this rationale text must never appear in the summary line",
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const record = buildStoredProposal(result.value, {
      newId: () => "proposal-2",
      now: () => new Date("2026-08-08T00:00:00.000Z"),
    });
    const summary = formatProposalSummary(record);

    expect(summary).toContain("proposal-2");
    expect(summary).toContain("SKILL_PROPOSAL");
    expect(summary).toContain("USEFUL");
    expect(summary).toContain("Visible subject");
    expect(summary).not.toContain("secret-looking-ref-should-not-leak");
    expect(summary).not.toContain("this rationale text must never appear in the summary line");
  });
});

describe("schema files", () => {
  async function readSchema(name: string): Promise<Record<string, unknown>> {
    const text = await Bun.file(new URL(`../schemas/${name}`, import.meta.url)).text();
    return JSON.parse(text) as Record<string, unknown>;
  }

  test("observation.schema.json parses as draft 2020-12 and mirrors the six observation kinds", async () => {
    const schema = await readSchema("observation.schema.json");
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["kind", "subject", "evidenceRefs", "verification", "affectedArtifacts", "impact"]);

    const props = schema.properties as Record<string, { enum?: string[] }>;
    expect(props.kind.enum).toEqual(OBSERVATION_KINDS as unknown as string[]);
    expect(props.impact.enum).toEqual(["low", "medium", "high"]);
  });

  test("proposal.schema.json parses as draft 2020-12 and agrees with validateProposal's exact enums/required fields", async () => {
    const schema = await readSchema("proposal.schema.json");
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual([
      "state",
      "usefulness",
      "subject",
      "evidenceRefs",
      "rationale",
      "affectedArtifacts",
      "risks",
      "humanGate",
    ]);

    const props = schema.properties as Record<string, { enum?: string[]; required?: string[]; additionalProperties?: boolean }>;
    expect(props.state.enum).toEqual(PROPOSAL_STATES as unknown as string[]);
    expect(props.usefulness.enum).toEqual(PROPOSAL_USEFULNESS_STATES as unknown as string[]);
    expect(props.humanGate.required).toEqual(["required", "gate"]);
    expect(props.humanGate.additionalProperties).toBe(false);
  });

  test("evaluation.schema.json parses as draft 2020-12 with baseline/candidate arms and trigger outcomes", async () => {
    const schema = await readSchema("evaluation.schema.json");
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["runId", "subject", "baseline", "candidate", "recommendation"]);

    const defs = schema.$defs as Record<string, { properties: Record<string, { enum?: string[] }> }>;
    expect(defs.triggerCase.properties.kind.enum).toEqual(["positive", "near_miss", "boundary"]);
    expect(defs.triggerCase.properties.outcome.enum).toEqual(["pass", "fail"]);
    expect(defs.evaluationArm.properties.label.enum).toEqual(["baseline", "candidate"]);

    const props = schema.properties as Record<string, { enum?: string[] }>;
    expect(props.recommendation.enum).toEqual(["PROMOTE", "REJECT", "NEEDS_REVISION"]);
  });
});
