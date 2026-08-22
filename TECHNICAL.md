# Skill Coach runtime — technical reference

Implementation-level detail for the exact OMP extension in this directory. The companion reasoning policy lives at [`../skills/omp-skill-coach/SKILL.md`](../skills/omp-skill-coach/SKILL.md).

## Architecture

| Stage | Surface | What it does |
|---|---|---|
| 1 | `coach_observe`, `/coach status\|approve\|reject` | Records a minimal, secret-scanned observation (six kinds) with evidence references — never raw session content. `/coach` is also the *only* interactive approval path; nothing else in the system can mint or approve a grant on its own. |
| 2 | `/coach review\|propose`, `coach_propose` | Groups observations into a draft evolution proposal and runs it through a deterministic decision engine (usefulness-report and governance-conflict gates). A `skill_failure`/`stale_guidance` observation is explicitly mapped to an **update/retire candidate** — the same engine, not a separate one, handles "fix this existing skill" and "create a new skill." |
| 3 | `coach_evaluate`, `/coach evaluations` | Builds the candidate in an isolated, hash-sealed run workspace (never the live skill/package), runs baseline vs. candidate under identical conditions (see **Scoring**, below), and requires human approval before any sandboxed execution of code-bearing candidates. Every approval view leads with a plain-language Human Decision Report — not a raw JSON diff. |
| 4 | `coach_canary`, `/coach canaries` | A successfully consumed publication grant on a `PROMOTE`-evaluated proposal opens a 3-use canary window. Each qualifying use is recorded with a mandatory unique transcript reference; a verified regression auto-drafts (never auto-applies) a rollback proposal through the same Stage 2 pipeline. |

Every stage is fail-loud and human-gated at the point that matters: publication grants are exact, short-lived, and one-attempt; the Coach "must never evolve itself in the same run, publish automatically, run an unbounded review loop, or treat AI judgment alone as evidence" ([policy](../skills/omp-skill-coach/SKILL.md)).

## Scoring — deterministic pass/fail, never an invented number

The policy is explicit: present observed evidence and uncertainty; never invent calibrated scores. There is no weighted or numeric score in the pipeline. `computeRecommendation` (`src/evaluation.ts`) runs baseline and candidate through the identical ordered set of trigger cases: `positive` (should fire), `near_miss` (should not fire), and `boundary` (edge of contract). It tallies pass/fail per case, plus the optional evidence and content-gate signals below, with fixed precedence — first match wins:

1. `documents` (before/after skill text) were supplied and the content gate (see **Claim ledger and content gate**, below) finds any error-level claim regression — a removed, weakened, or polarity-flipped prohibition — → **REJECT** (`prohibition_regression`). Ranked *first*, above even `near_miss_regression`: every check below reads only `TriggerCase.outcome` and evidence aggregates, which measure *routing*, not *content* — a revision that keeps every trigger outcome identical while silently deleting a safety prohibition from the body passes every other check and could otherwise score PROMOTE. A routing regression is a degraded skill; a lost prohibition is a silently unsafe one. When `documents` is absent (every evaluation before this gate existed, and any evaluation that doesn't supply before/after text today) this branch never fires and precedence 2–8 run exactly as before.
2. Any `near_miss` case that correctly did *not* trigger in baseline but wrongly triggers in the candidate → **REJECT** (`near_miss_regression`).
3. Any `boundary` case that passed in baseline but fails in candidate → **REJECT** (`boundary_regression`) — a real contract edge regressed.
4. Held-out trigger trials were supplied (evidence) and the candidate's held-out correctness score is lower than baseline's → **REJECT** (`held_out_regression`).
5. A blind comparison was supplied (evidence) and its `winner` is `"baseline"` → **NEEDS_REVISION** (`blind_baseline_preference`) — a human preferred the baseline's actual output, which can downgrade what the trigger cases alone would call a PROMOTE.
6. At least one `positive` case that failed in baseline now passes in the candidate (i.e. step 7 would otherwise PROMOTE), but the paired trigger-case set has no `near_miss` case, no `boundary` case, or neither → **NEEDS_REVISION** (`insufficient_case_coverage`) — closes the `positive-negative-boundary-evaluation` promotion gate (`references/promotion-policy.json`): a revision proven only against positive cases can regress a near-miss or a contract boundary with nothing in the case set to even notice. Checked only on the path that would otherwise PROMOTE — an inert candidate (step 8) never reaches this check, and steps 1-5 above are unaffected by case coverage.
7. No regressions and adequate case coverage → **PROMOTE** (`positive_improvement`).
8. Otherwise → **NEEDS_REVISION** (`inert_candidate`) — the candidate changed nothing measurable.

```mermaid
flowchart TD
    S["Run baseline & candidate<br/>against the same trigger cases,<br/>plus optional documents/evidence"] --> Q0{"documents supplied and<br/>content gate finds a claim<br/>regression (removed/weakened/<br/>flipped prohibition)?"}
    Q0 -->|yes| R0["REJECT<br/>prohibition_regression"]
    Q0 -->|no| Q1{"Any near_miss case<br/>regressed (now wrongly fires)?"}
    Q1 -->|yes| R1["REJECT<br/>near_miss_regression"]
    Q1 -->|no| Q2{"Any boundary case<br/>regressed (now fails)?"}
    Q2 -->|yes| R2["REJECT<br/>boundary_regression"]
    Q2 -->|no| Q3{"Held-out trials supplied and<br/>candidate's held-out score<br/>lower than baseline's?"}
    Q3 -->|yes| R3["REJECT<br/>held_out_regression"]
    Q3 -->|no| Q4{"Blind comparison supplied<br/>and winner is baseline?"}
    Q4 -->|yes| R4["NEEDS_REVISION<br/>blind_baseline_preference"]
    Q4 -->|no| Q5{"Any positive case<br/>fixed (failed → now passes)?"}
    Q5 -->|no| R7["NEEDS_REVISION<br/>inert_candidate"]
    Q5 -->|yes| Q6{"Paired case set has both<br/>a near_miss case and<br/>a boundary case?"}
    Q6 -->|no| R6["NEEDS_REVISION<br/>insufficient_case_coverage"]
    Q6 -->|yes| R5["PROMOTE<br/>positive_improvement"]

    style R0 fill:#8a3b3b,color:#fff
    style R1 fill:#8a3b3b,color:#fff
    style R2 fill:#8a3b3b,color:#fff
    style R3 fill:#8a3b3b,color:#fff
    style R4 fill:#8a7a2f,color:#fff
    style R5 fill:#2f6f4f,color:#fff
    style R6 fill:#8a7a2f,color:#fff
    style R7 fill:#8a7a2f,color:#fff
```

That three-way verdict is what reaches a human, and it is always paired with the specific case and reason that produced it (e.g. *"Rejected: the near-miss case '…' wrongly triggers with the candidate."*) — never a bare label.

### How it reaches human approval

Every approval surface (`/coach approve` summary and `coach_evaluate` output) renders a fixed, seven-section **Human Decision Report** (`src/decision-report.ts`) before technical detail, deliberately stripped of schema and rule-ID jargon:

1. The issue
2. How the skill solves it
3. Benefits
4. Old behavior → new behavior
5. What is affected
6. Risk evaluation
7. **Recommendation** — the PROMOTE/REJECT/NEEDS_REVISION verdict above, rendered in plain language ("Recommended" / "Not recommended" / "Needs another pass") plus its reason sentence. No evaluation on record renders as *"No evaluation yet — approve only if you accept an unevaluated skill"* — approving blind is possible, but never silent about being blind.

A separate, explicitly collapsed **"Technical details"** view (`renderTechnicalDetails`) follows, with the full per-arm trigger-case table and every transcript reference — available on request, never leading.

### Required gates — a real, honest per-gate status checklist (`references/promotion-policy.json`)

`promotion-policy.json` names six required gates for a promotion: five in `requiredGates` (`authoritative-evidence`, `duplicate-search`, `secret-and-portability-preflight`, `positive-negative-boundary-evaluation`, `human-publication-approval`) plus one conditional gate in `codeBearingAdditionalGate` (`human-sandbox-execution-approval`, required only for code-bearing candidates — see `sealRun` below). Declaring a gate's name in policy does not, by itself, make it enforced; `decision-report.ts#assessRequiredGates` is the one place that claim is checked against the actual code and rendered honestly, gate by gate, in the technical view (`renderTechnicalDetails`) whenever a promotion policy is supplied.

Three of the six are fully code-enforced today, independent of this checklist:

- `secret-and-portability-preflight` — `coach-state.ts`'s unconditional pre-persist secret/portability scan plus `guard.ts`'s mutation-time portability check.
- `positive-negative-boundary-evaluation` — the `insufficient_case_coverage` check in **Scoring**, above, which now closes what had been the one genuinely unenforced gate in this list.
- `human-publication-approval` — the real downstream chain: `guard.ts#evaluateToolCall`'s ledger-reservation path never returns "allow" without a matching `"approved"` grant request, and the only way to reach `"approved"` is `commands.ts`'s `"approve"` branch (requiring an explicit human-supplied request id) calling `guard.ts#approveRequest` → `ledger.ts#Ledger.approve`. (An earlier revision of this checklist cited `decision.ts`'s `humanGate: { required: true, ... }` flag instead — that flag is proposal metadata `decideGroup` *sets*, never itself verified or waited on by any enforcement path, so citing it overclaimed what the gate actually checks. The evidence string was corrected to cite the real chain above.)

`authoritative-evidence` is **partially enforced**. `promotion-policy.json`'s `createEvidence.singleOccurrenceAllowedWhen` documents a four-part condition for its single-occurrence exemption — "high-impact, non-obvious, strongly proven, and broadly reusable." `decision.ts#decideGroup` enforces two separate mechanisms here, not two of those four conditions: the normal evidence threshold (`policy.createEvidence.independentVerifiedOccurrences`) is a separate policy field, fully enforced whenever the single-occurrence exemption isn't in play — it is not itself one of the four documented exemption qualities. Separately, when only one occurrence exists (the precondition for the exemption applying, not itself a documented quality), the exemption's one coded carve-out, `independentOccurrences === 1 && maxImpact === "high"`, mechanically checks exactly **one** of the four qualities — `maxImpact === "high"`. The other three (non-obvious, strongly proven, broadly reusable) are **not independently computed anywhere in this package** — `EvidenceGroup` (`stage2-types.ts`) has no field representing non-obviousness, proof strength, or reusability breadth. Rather than invent a heuristic for them (which would mean adding new required input fields to `JudgmentInputs`/`EvidenceGroup`, a schema change out of scope here), this half of the gate is disclosed honestly, the same way `duplicate-search` below already is: it relies on the session agent's honest judgment, backed by the mandatory human-approval gate downstream. (An earlier revision of this checklist marked `authoritative-evidence` fully `enforced`, which overclaimed the three undisclosed conditions as checked when nothing in the code checks them; a later revision then double-counted the general occurrence threshold as if it were one of the four documented exemption conditions rather than a separate, correctly-enforced mechanism — corrected above.)

`duplicate-search` remains genuinely **not automated**, and this checklist says so plainly rather than pretending otherwise or staying silent about it. Three related-but-insufficient signals exist here, and none closes the gate. `skill-audit.ts#computeOverlaps` is a real, tested cross-skill overlap detector — a tokenized, Jaccard-threshold comparison of a skill's name and description against every other currently loaded skill, naming term-overlap evidence and, above a stricter bar, recommending `merge` (`tests/skill-audit.test.ts` proves both high-confidence-overlap detection and weak-overlap rejection) — but it runs only inside `/coach audit-skills`'s and `/coach act`'s separate, read-only advisory flow (`handlers.ts#runCoachAuditSkills` / `runCoachAct`), never as a precondition gating `coach_propose`, `decideGroup`, or promotion; it is scoped only to the skills the current session has actually loaded, never the full skill library; and its comparison is lexical/token-based, never semantic. The second signal is `SkillAuditDeps.listDiagnostics` (`skill-audit.ts` / `handlers.ts`) — an OPTIONAL hook for a host to supply resource-collision diagnostics — and as of this writing no host wiring supplies it. The third signal is `decision.ts#decideGroup`'s governance-conflict gate itself: it refuses every actionable proposal unless the caller supplies a `RiskAssessment` with a non-blank `reviewedArtifacts` entry — per `stage2-types.ts`'s doc comment, artifacts "actually reviewed for conflict (rule names, skill names, agent names)." This is caller-**asserted**, structurally shallow evidence, not automated duplicate search: nothing validates that a named artifact actually exists in this codebase or was genuinely searched — any non-blank string satisfies the check. None of the three signals is wired to gate proposal creation or promotion the way this checklist describes, so the gate remains genuinely not automated. Building real duplicate detection wired into the promotion path is a separate feature this checklist does not invent an answer for; it waits on either that wiring or a dedicated future feature. (A third-pass review found the prior two-signal inventory incomplete; the third signal above was added with the same precision as the other two, without changing the gate's `not_automated` status.)

`human-sandbox-execution-approval` (the conditional `codeBearingAdditionalGate`) is also **not automated** today, despite an earlier revision of this checklist marking it `enforced`. `run-workspace.ts#sealRun` correctly refuses to seal a code-bearing run (`isDocOnlyRelPath` classifies everything outside `SKILL.md`/`*.md`/`references/` as code-bearing) unless `deps.sandboxApproved(runId)` is true — that refusal is real, fail-closed code, not an opt-in check. But `sealRun` has no production caller anywhere in this codebase: a repository-wide search for every import of `run-workspace.ts`'s `sealRun` (across `index.ts`, `src/`, and `scripts/`) finds exactly one importer, `tests/run-workspace.test.ts` — nothing in the running system calls it for a real promotion. `sandboxApproved` itself is an arbitrary caller-injected predicate with no tie to a ledger, an explicit human-supplied request id, or any human-approval provenance the way `human-publication-approval`'s chain above has; any caller could satisfy it with `() => true`. So today this is a tested, correct, fail-closed primitive with zero production wiring, not a production-enforced gate — it protects nothing until it is wired into a real, ledger-backed sandbox-approval chain analogous to `guard.ts`'s, which is a separate, larger feature this checklist does not invent an answer for.

`assessRequiredGates` also fails visibly, not silently, on a gate name it does not recognize (e.g. a future edit to `promotion-policy.json` that adds a new gate this function hasn't been taught about yet): the unrecognized name still gets its own `not_automated` entry explaining that no assessment exists for it, rather than being dropped from the list.

## Updating an existing skill, not just creating new ones

The Stage 2 decision engine's kind→state mapping (`decision.ts#decideGroup`, rule 6) recognizes two observation kinds specifically about existing guidance:

- `skill_failure` — an existing skill caused a verified failure or correction.
- `stale_guidance` — an authoritative dependency the skill relied on changed and the replacement is verified.

Both map to `state: "SKILL_PROPOSAL"` with `ruleApplied: "kind_mapping:<kind>:update"` — an explicit **update/retire candidate**, distinct from a fresh `repeated_pattern`/`verified_solution` observation mapping to a brand-new skill. From there the candidate goes through the exact same Stage 3 evaluation described above: no separate "upgrade evaluator" exists because none is needed — `baseline` is simply the current live skill's behavior (including the trigger case that exposed the failure), `candidate` is the proposed revision, and `computeRecommendation` is agnostic to whether the candidate is new or a revision of something that already ships.

## Claim ledger and content gate (`src/claim-ledger.ts`, `src/claim-diff.ts`)

Trigger-case tallying measures whether a revision *routes* the same way; it says nothing about whether the revision's *content* still says the same thing. A skill can keep every trigger case identical while a local edit quietly deletes or waters down a prohibition hundreds of lines away — the exact shape of a real incident this port closes (a line banning `op` sitting far from a line prescribing `op run`).

`claim-ledger.ts` extracts normative claims (`prohibit` / `prescribe` / `conditional`) from Markdown skill text — masking quoted spans and inline code, unwrapping bold/italic emphasis, joining hard-wrapped and blockquoted continuation lines, and reading table cells as prose — so a claim survives ordinary authoring styles rather than only a single unformatted line. `claim-diff.ts` matches claims between a `before`/`after` pair (Ratcliff/Obershelp text similarity, with a gate-stripping second pass so "Never do X." → "Do not do X unless asked." still matches as the same claim) and reports three error-level regressions: `PROHIBITION_REMOVED` (no plausible after-claim at all), `PROHIBITION_WEAKENED` (a matched prohibition gained a conditional gate, a modal downgrade such as `must not` → `should not`, a scope softener such as "in most cases", or moved into a heading that reads as limiting — caveat/exception/optional/footnote), and `CLAIM_POLARITY_FLIPPED` (a matched prohibition became a prescription outright, the highest-risk case).

`evaluation.ts#runContentGate` runs this diff when `documents` (before/after skill text) accompany an evaluation and folds any error-level finding into `computeRecommendation`'s precedence as branch 1, above (see **Scoring**). The gate's own run status — `"ran"`, `"not_applicable"` (no documents supplied), or `"unavailable"` (extraction/diffing itself threw) — is always carried on the returned `RecommendationResult` and rendered in the Human Decision Report, so a gate that could not run is never mistaken for one that ran clean.

**Normative-vocabulary scope, stated honestly.** The prohibition/prescription marker vocabulary is grounded in RFC 2119 (MUST/MUST NOT, SHALL/SHALL NOT, REQUIRED, SHOULD/SHOULD NOT) plus the common skill-authoring paraphrases of those terms, maintained and broadened across three rounds of adversarial review, each round finding real gaps the previous round's list missed: round 1 added `shall not`/`ought not`; round 2 added `prohibited`/`prohibited from`, `not permitted to`/`not allowed to`, `obligated to`; round 3 added `cannot`/`can't`, `mustn't`, the hyphenated `MUST-NOT` form, `disallowed`, `under no circumstances`, and `not authorized` — round 3 also fixed `MUST-NOT` being silently misclassified as a prescription via the bare-`must` fallback, and added per-clause extraction so a sentence mixing a prescription and a prohibition in one line ("Agents must redact secrets and cannot disclose them.") is no longer collapsed into a single claim. The full comment above `CLAIM_PROHIBIT_RE`/`CLAIM_MARKER_RE` in `claim-ledger.ts` is the maintained source of truth for exactly what is covered, what was probed and confirmed already-working, and what is deliberately excluded (`may`, `recommended`, `optional`, bare `should`, `may not`, `has to`, `need(s) to` — each either grants permission rather than asserting a prohibition, or collides with a common non-normative/negated reading that would misfire worse than the coverage gap it closes). This boundary is enforced by tests, not just prose: `tests/claim-ledger.test.ts` has both positive coverage for every added marker and negative controls proving every explicitly-out-of-scope term still extracts zero claims.

This vocabulary is **not, and by construction never can be, a complete or closed class**. Natural language has an unbounded number of ways to phrase a prohibition — new synonyms, new idioms, other languages, typos, novel paraphrase — and a fixed list of literal string/regex markers can only ever recognize the phrasings someone has already thought to add to it. Three consecutive rounds of adversarial review each finding real, concretely reproduced gaps in the *previous* round's list is the expected, permanent shape of a lexical extractor's coverage, not a defect a fourth or fifth round converges to zero — a future round will find more. The claim ledger is, at bottom, a heuristic decision-support signal, not a semantic parser and not a hard technical control: it materially helps a human reviewer notice a prohibition-loss buried in a large diff that they might otherwise miss, which is genuinely useful, but it is not what actually stops an unsafe change from shipping. The real, final control for every skill change is human review — `decision.ts` attaches `humanGate: { required: true, gate: "Plannotator review + /coach approve" }` to the proposals it emits, and `commands.ts` states explicitly that approval and rejection "always require an explicit request id supplied by an interactive human command invocation — there is no code path here that can synthesize a request id or grant approval on its own" and that "nothing approves itself." The content gate shapes what that human reviewer sees; it does not replace them.

## A fail-closed self-mutation guard (`src/guard.ts`, `mutation.ts`, `path-guard.ts`)

Every `write`/`edit`/`manage_skill`/skill-bearing `learn` call — and, as of the Stage 4 hardening, every `bash`/`eval` call whose scanned string content resolves to a protected path *and* contains a write-indicator token (`cp`, `mv`, `rm`, `>`, `write_text`, `writeFileSync`, …) — is classified before it runs. Four locations are treated as the coach's own governing policy and are **unconditionally blocked**, not merely gated behind an approval:

```
<agentDir>/skills/omp-skill-coach/
<agentDir>/managed-skills/omp-skill-coach/
<cwd>/.omp/skills/omp-skill-coach/
<agentDir>/extensions/skill-coach/          (with one exemption — see below)
```

A call targeting any of these returns `{ decision: "blocked", reason: "self_mutation_blocked" }` with **no grant request ever created** — this is deliberate: if it minted a request, something in the same session could later approve it, defeating the point. There is no `/coach approve` path for a self-mutation target; none exists to run.

**Deliberate exemption:** `<agentDir>/extensions/skill-coach/` — the enforcement package's own installed copy — is explicitly carved out of the *shell-mutation* scanner (`mutation.ts`'s `describeShellMutation`). This is not a gap; it is a documented design choice, because that directory is governed by a *different* control instead: a reviewed hash-pin (`bundle-integrity.ts`) checked on every tool call, plus the deployment procedure below. Nothing else the guard protects is exempted this way. The exemption itself is hardlink-aware: a hardlink whose own name sits inside the exempted directory but shares an inode with a file under a genuinely protected root is still classified as protected, not exempt — the exemption never widens into a way to alias a protected file through the one carve-out.

**Identity, not just pathname.** Path-string containment alone cannot distinguish two different files sharing a name from one file reached two ways, so every protection, exemption, grant-approval, and content-binding check in this module resolves and compares the target's actual filesystem identity (`(dev, ino)`, following existing ancestors when the leaf itself doesn't exist yet) rather than trusting a path string in isolation:

- `isProtectedPath`/`isCoachSelfMutationTarget`/`isExemptExtensionPackageDir` each fall back to `isHardlinkAmbiguous` when plain containment doesn't resolve a candidate — a hardlink outside every protected root that shares an inode with a protected file is still treated as protected, and any inconclusive scan (an unreadable subdirectory, a truncated walk) fails closed rather than silently passing.
- An **approved grant** binds to the target's identity captured at request time, not just its path string: if the file at that pathname is swapped (unlinked and replaced by a hardlink to a different file) between approval and the retried tool call, the stale grant is refused (`grant_identity_mismatch`) rather than silently authorizing a write to whatever now sits at that name.
- `verifyProposalContentBinding` refuses an existing, content-bound destination that has more than one hard link — a reviewed, sealed payload cannot be written through a pathname that merely matches the candidate's expected suffix while actually aliasing a different file's bytes.

This is check-then-act, not a transaction: an unavoidable, openly-stated residual race remains between the final identity check and the tool's own filesystem write — nothing in this codebase claims otherwise. What identity-binding closes is the much larger window path-string-only checks left open — from classification through approval through eventual retry — not the single synchronous open/write syscall itself.

## The deployment procedure — how the Coach's own code gets updated or exported

Because the extension package cannot safely update itself from inside a live session, and because its self-mutation guard structurally prevents minting an in-session approval, the sanctioned path for any change to the Coach source, including exporting this repository copy, is:

1. Build and verify the change in a scratch copy, full test suite green.
2. Regenerate and pin the manifest (`bun scripts/hash-bundle.ts --manifest .`); if `SKILL.md` changed too, repin `APPROVED_COACH_BUNDLE_HASH` in the same pass.
3. **Human review of the full diff** (Plannotator) and explicit approval of the exact combined hash.
4. One atomic, out-of-band copy performed directly by the human — outside the guarded agent session — verified by recomputing the hash on the resulting tree.
5. Restart the OMP session; the guard fails closed immediately after step 4 (expected — it's the tamper check catching its own stale in-memory pin) and clears on restart.

## Block-explanation reports (`src/block-report.ts`) — and the one sanctioned process spawn

Every blocked or pending guard outcome writes a structured Markdown explanation under `<agentDir>/coach/blocks/` (what was blocked, affected targets, findings as rule/severity/path, why it matters, and the exact recommended action, including a copy-pasteable `/coach approve <id>` where one exists). The renderer is deterministic and value-safe by construction: its input type (`BlockReportEvent`) has no field capable of carrying a scan payload or matched secret value, so leakage is structurally impossible rather than a rendering convention.

**The entrypoint-level exception.** The evaluation core stays pure — `guard.ts` decides; it neither writes reports nor spawns anything. Opening the report in Plannotator is the extension's single deliberate departure from "the agent executes all instructions": `index.ts` wires an injected `opener` that runs `plannotator annotate <path>` via `Bun.spawn`, detached and fire-and-forget. This was an explicit human-approved design decision (F2, 2026-08-22): automatic opening must not depend on the cooperation of the very agent being blocked. The capability is confined to wiring — the reporter is dependency-injected into `handleToolCall` (`reportBlock?: …`, absent ⇒ zero behavior change), so removing or replacing the opener is a four-line edit to `index.ts`. Burst aggregation (10-minute window per reason class/request id) bounds spawn frequency to at most one per distinct blocking situation; writer/opener failures are swallowed and can never flip a block into an allow.

Reports are explanations, not evidence: retention rotates at 100 files (oldest deleted), while `ledger.jsonl` remains the durable audit record. Report filenames embed the grant request id where one exists, keeping ledger↔report correspondence derivable without a schema amendment.

This top-level `skill-coach/` package went through skill-forge's contributed capabilities (claim ledger, content gate) plus three internal rounds of hardening and independent dual-model adversarial review against the merged result — every runtime guard, storage module, and content scanner covered, with real reproductions for every finding, none left unfixed. The 0.2.0 revision (severity-tiered scanning, approvable degradation, destination-aware shell classification, block-explanation reports) shipped through this procedure: human-approved scope, full-diff review gate, explicit approvals including one scope expansion, out-of-band atomic copy, manifest re-pin, and post-restart verification. See **Verification** in `README.md` for the exact test/manifest state of the current tree.

## Repository contents

```
skill-coach/
├── README.md              — human-readable feature overview
├── TECHNICAL.md           — this implementation reference
├── index.ts               — extension entry point and /coach command wiring
├── package.json
├── src/
│   ├── guard.ts               — fail-closed authority, identity-bound grant lifecycle, content binding
│   ├── mutation.ts            — protected mutation classification (tool + shell routes)
│   ├── path-guard.ts          — canonical path containment and hardlink-identity resolution
│   ├── claim-ledger.ts        — normative claim (prohibit/prescribe/conditional) extraction
│   ├── claim-diff.ts          — prohibition-loss and weakening detection across a revision
│   ├── document-lint.ts       — structural skill-document checks
│   ├── document-body.ts       — frontmatter/body splitting for document analysis
│   ├── secret-scan.ts         — secret detection
│   ├── portability-lint.ts    — cross-harness portability checks
│   ├── precondition.ts        — fail-loud configuration checks
│   ├── bundle-integrity.ts    — reviewed runtime and policy hash pins
│   ├── commands.ts            — command parsing and output contracts
│   ├── handlers.ts            — interactive command guidance
│   ├── skill-audit.ts         — evidence-backed audit findings and actions
│   ├── evaluation.ts          — baseline/candidate, held-out, and content-gated evaluation
│   ├── decision-report.ts     — plain-language approval reports
│   ├── ledger.ts              — exact, short-lived, one-use, identity-bound grants
│   ├── publication.ts         — governed publication
│   ├── canary.ts              — three-use canary monitoring
│   ├── deployment-audit.ts    — immutable deployment records
│   ├── evaluation-store.ts    — persisted evaluation records
│   ├── proposal-store.ts      — persisted proposal records
│   ├── version-store.ts       — pre-mutation baseline snapshots and rollback
│   ├── run-workspace.ts       — isolated, hash-sealed candidate build workspace
│   ├── observation.ts         — observation record construction
│   ├── coach-state.ts         — observation-log persistence
│   ├── proposal.ts            — proposal record types and helpers
│   ├── decision.ts            — Stage 2 kind→state decision engine
│   ├── evidence.ts            — evidence-reference validation
│   └── stage2-types.ts, stage3-types.ts, stage4-types.ts, types.ts — stage contracts
├── schemas/               — observation, proposal, and evaluation contracts
├── references/            — promotion policy and pinned package manifest
├── scripts/               — bundle hashing
└── tests/                 — 1018 verified tests across the governed lifecycle
```

The separate policy dependency remains at [`../skills/omp-skill-coach/`](../skills/omp-skill-coach/).
