---
name: omp-skill-coach
description: "Use when /coach is invoked, when reviewing whether verified work should become reusable guidance, or when creating, updating, merging, splitting, retiring, or evaluating an OMP skill or harness component. Do not use for trivial tasks, unverified ideas, or ordinary memory capture."
---

# OMP Skill Coach

## Purpose

Turn verified experience into useful, measured OMP improvements. A technically correct skill is not enough: it must solve a real observed problem, materially improve the no-skill baseline, be likely to recur, and justify its context and maintenance cost.

This skill provides reasoning policy only. Deterministic observation, secret scanning, grant enforcement, versioning, evaluation, and rollback belong to the local `skill-coach` OMP extension.

## Preconditions

1. Recall and reflect on relevant context from your configured memory service (e.g. Hindsight).
2. Treat recalled memory as context, never proof.
3. Verify every material claim against the current authoritative source.
4. Use only completed work with directly observed verification.
5. Exclude secrets, credentials, confidential payloads, and raw session transcripts.

If your memory service is unavailable or evidence cannot be verified, return `BLOCKED_EVIDENCE`; do not propose publication.

## Usefulness gate

Before drafting a skill, answer all of these:

- What exact observed failure, delay, repeated correction, or risk does it solve?
- What evidence proves the problem happened?
- Does the baseline perform worse without the skill?
- Will the candidate materially improve correctness, repeatability, safety, or deterministic execution?
- Is reuse credible: two independent verified occurrences, or one high-impact non-obvious incident with broad applicability?
- Is a skill simpler and more appropriate than memory-service entries, configuration, a source-code fix, a global rule, or a custom agent?
- Does expected benefit exceed triggering, context, runtime, and maintenance cost?

Return `NOT_USEFUL` when the proposal is generic advice, a documentation summary, a trivial one-off, duplicated guidance, a restatement of global rules, unlikely to recur, or unable to change the result.

No skill is accepted while usefulness is `INSUFFICIENT_EVIDENCE`.

## Classification

Choose exactly one:

- `MEMORY_PROPOSAL`: verified fact, preference, or decision.
- `SKILL_PROPOSAL`: repeatable procedure with credible reuse.
- `AGENT_PROPOSAL`: specialized role needing its own tools, model, or output contract.
- `RULE_PROPOSAL`: cross-task governance or safety invariant.
- `CONFIG_OR_SECRET_ACTION`: environmental value or credential; never place the value in a skill or your memory service.
- `NO_ACTION`: one-off, duplicate, obvious, or not useful.
- `BLOCKED_EVIDENCE`: missing verification or unavailable required context.

## Evolution decision

- **Create:** two independent verified occurrences, or one high-impact non-obvious occurrence with strong proof and broad reuse.
- **Update:** an existing skill caused a verified failure/correction, or an authoritative dependency changed and the replacement is verified.
- **Merge:** two skills overlap in trigger, procedure, and output contract, and one candidate can pass both eval sets.
- **Split:** one skill has distinct trigger families or conflicting procedures that fail independent near-miss tests.
- **Retire:** never automatic; require superseding guidance plus evidence of failure or obsolescence. Inactivity alone is insufficient.
- **No action:** evidence is unverified, confidential, duplicated, one-off, or better represented elsewhere.

## Candidate writing

A candidate must define:

1. Precise positive triggers.
2. Explicit near-misses and exclusions.
3. Inputs, prerequisites, and expected outputs.
4. Ordered procedure with fail-loud behavior.
5. Safety and data-handling boundaries.
6. Observable verification.
7. Failure handling and rollback.
8. Representative examples.

Add executable code only when it improves determinism or removes repeated reasoning. Code-bearing candidates require helper-code review, targeted tests, and sandboxed execution. Never hide network access, filesystem mutation, credential use, or destructive behavior.

## Evaluation

1. Preserve the baseline.
2. Build the candidate in isolated scratch space, never in the live skill/package.
3. Search for existing overlapping skills.
4. Run deterministic secret, privacy, portability, schema, and path checks.
5. For code-bearing candidates, show the code diff and obtain approval before sandbox execution.
6. Run baseline and candidate with identical OMP model/settings, tools, task input, and real skill discovery.
7. Include positive triggers, negative near-misses, and boundary/error cases.
8. Reject any critical regression, secret exposure, unsafe behavior, duplicate, or baseline degradation.
9. Present observed evidence and uncertainty; do not invent calibrated scores.

## Approval and publication

Code-bearing candidates have two human gates:

1. Approval to run generated code in a disposable, restricted sandbox without production credentials or network access.
2. Final approval to publish the exact reviewed content hash.

Instruction-only candidates still require final publication approval. Publication grants are exact, short-lived, and one attempt. After publication, monitor the first three qualifying uses as a canary; propose rollback on a verified regression.

The coach must never evolve itself in the same run, publish automatically, run an unbounded review loop, or treat AI judgment alone as evidence.

## Required output

Return:

- Decision state.
- Real problem and usefulness judgment: `USEFUL`, `NOT_USEFUL`, or `INSUFFICIENT_EVIDENCE`.
- Evidence references and what was directly verified.
- Related memory-service context and current-source verification.
- Proposed action and affected artifacts.
- Baseline failure and expected measurable improvement.
- Security, portability, and maintenance risks.
- Evaluation plan and required human gate.


## Executable support

The governed deterministic implementation lives in the local OMP extension at `~/.omp/agent/extensions/skill-coach/`:

- `references/promotion-policy.json` is the machine-readable state and gate reference.
- `schemas/` contains bounded observation, proposal, and evaluation contracts.
- `scripts/hash-bundle.ts` computes the exact reviewed `SKILL.md` hash without exposing its content.
- `src/` owns secret and portability scanning, protected-mutation classification, immutable snapshots, one-attempt grants, and rollback candidates.
- `tests/` defends positive, near-miss, boundary, expiry, mismatch, and replay behavior.

Stage 1 exposes `coach_observe` and `/coach status|approve|reject`. Session, skill, library, and harness evolution commands remain unavailable until their evidence and evaluation engine is implemented and separately approved.
