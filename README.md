# OMP Skill Coach

**A governed, human-approved skill-evolution enforcement runtime for [Oh My Pi (OMP)](https://omp.sh/) agents.**

This is the code-bearing extension behind `/coach`: it turns verified work into safe, reusable capabilities — with a fail-closed mutation guard, severity-tiered secret scanning, exact one-use approval grants, and full audit trails. The companion reasoning policy (`omp-skill-coach` SKILL.md) lives separately; this repository is the runtime.

## What it does

| Stage | Command | Behavior |
|---|---|---|
| 1 | `coach_observe`, `/coach status\|approve\|reject` | Records minimal, secret-scanned observations with evidence references. `/coach` is the only interactive approval path. |
| 2 | `/coach review\|propose`, `coach_propose` | Groups observations into draft proposals via a deterministic decision engine (usefulness-report and governance-conflict gates). |
| 3 | `coach_evaluate`, `/coach evaluations` | Builds candidates in isolated, hash-sealed run workspaces; baseline-vs-candidate scoring; human approval before any sandboxed execution. |
| 4 | `coach_canary`, `/coach canaries` | 3-use canary windows after publication; verified regressions auto-draft (never auto-apply) rollback proposals. |

## Safety model

- The Coach cannot mutate its own policy or silently approve itself — self-mutation is unconditionally blocked.
- Package integrity is hash-pinned and checked on every tool call; drift fails closed until a sanctioned restart.
- Secrets, paths, schemas, and proposal evidence are scanned before action. Findings are severity-tiered (see below); matched values are never echoed anywhere.
- Every irreversible step requires an explicit, expiring, one-use, content-bound human approval grant.
- Reports explain themselves: every block or pending approval writes a Markdown explanation under `<agentDir>/coach/blocks/` and opens it via Plannotator.

## What is new in v0.3.0

### Block-explanation reports with agent solve directives
Every block or pending approval writes a structured report — decision, reason, grant id, terminal identity, findings table (rule / severity / path), a per-finding "What each finding means" section with concrete fixes, and the exact recommended action (copy-pasteable `/coach approve <id>` for approvable cases). Blocked reasons carry the same directives inline, including the solve-then-retry loop for fixable content: *apply the fix and retry the identical operation — clean rewrites allow automatically; no bypass exists or is needed.*

### Severity-tiered scanning and approvable degradation
High-confidence credential shapes hard-block unconditionally. Heuristic matches route to exact, expiring `REVIEW` grants. Deterministic placeholder forms (`<API_KEY>`, `${VAR}`, `YOUR_*`, …) downgrade to audited `INFO` allows. Scanner structural failures (deep nesting, circular refs) are no longer fake "secrets": they mint approvable `SCAN_DEGRADED` grants while still scanning every extractable string, so a real credential inside a degraded payload still hard-blocks.

### Destination-aware shell classification
Reading protected paths (`grep -rn "rm" ~/.omp/agent/...`, archiving to `/tmp`) no longer misclassifies as mutation from write-token co-occurrence. Ambiguous commands classify as `unknown` and require approval — never silent-allow, never opaque block.

### Package-integrity watchdog
All integrity failures are self-explanatory: pinned-vs-on-disk hashes, the drifted file list, restart-vs-tamper guidance, and an explanation report — at every call site, including `/coach` commands and tools.

### Disposition metrics
`/coach metrics [days] [--report]`: created-by-disposition and reason-class, approve/reject/expiry outcomes, decision-latency median, and recorded INFO-allow counts (`allow-info.jsonl`) — so false-positive rates of the severity thresholds are measurable, not anecdotal.

### Multi-session attribution
Reports and reasons identify the terminal they came from (resolved Terminal tab title, falling back to session-id/tty), so parallel OMP sessions never leave you guessing which approval belongs where.

## Installation


Install this directory as the OMP extension package at:

```text
~/.omp/agent/extensions/skill-coach
```

Deployment must follow the protected procedure in [TECHNICAL.md](TECHNICAL.md): isolated build, pinned manifest, full verification, independent review, exact human approval, atomic out-of-band copy, then restart every open OMP process. The guard intentionally fails closed between the copy and the restart — that is the tamper check catching its own stale pin.

## The policy layer

[`policy/omp-skill-coach/SKILL.md`](policy/omp-skill-coach/SKILL.md) is the source of truth for the reasoning policy the runtime hash-pins: usefulness gates, classification taxonomy, evaluation protocol, and the two human publication gates.

Installing the policy means copying that file to `~/.omp/agent/managed-skills/omp-skill-coach/SKILL.md`. **Editing `policy/` in this repository changes nothing at runtime** until you copy the updated file into place and re-pin its hash (`bun scripts/hash-bundle.ts ~/.omp/agent/managed-skills/omp-skill-coach/SKILL.md`, then update `APPROVED_COACH_BUNDLE_HASH`). Until both steps run, the guard fails closed against the new bytes — by design.

## Verification
- Combined runtime hash: `fce6e60fea1cad5224c1d2569b77d3971438c845ae5c38c4d11c11f3b3262d63`
- Automated tests: **1204 passed, 0 failed**
- Pre-publication audit: full-tree secret/portability/personal-identifier scan clean; all credential-shaped strings are synthetic test fixtures (AWS documented examples, sequential dummies).

## What is new in v0.3.2

The reasoning policy joined the repository as [`policy/omp-skill-coach/SKILL.md`](policy/omp-skill-coach/SKILL.md), generalized so any memory service can plug in where the examples mention one — making the whole coach self-contained and publicly adoptable.

## Repository map

| Path | Purpose |
|---|---|
| `index.ts` | Extension entry point, OMP command/tool wiring, integrity gate |
| `src/` | Guards, stores, command handlers, audit, evaluation, claim-ledger/content-gate, publication, canary, block reports, metrics |
| `tests/` | Behavioral, safety, integrity, and lifecycle regression coverage |
| `schemas/` | Observation, proposal, and evaluation contracts |
| `references/` | Promotion policy and human-readable pinned manifest |
| `scripts/` | Deterministic bundle hashing |
| `policy/` | Source of truth for the reasoning policy (`omp-skill-coach` SKILL.md) — see The policy layer |
| [TECHNICAL.md](TECHNICAL.md) | Detailed architecture, deployment model, and the one sanctioned process spawn |
