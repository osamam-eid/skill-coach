// Pure parsing and metadata-only formatting for the `/coach` slash command.
//
// No OMP runtime access here. `index.ts` wires these against
// `ExtensionCommandContext` and the shared ledger/guard modules. Deliberately
// has zero knowledge of grant content or evidence payloads — only
// identifiers and metadata ever flow through `formatStatusReport`, so a
// command handler built on this module cannot leak scanned content even by
// accident.
export interface CoachCompletionItem {
  value: string;
  label: string;
  description: string;
  hint?: string;
}

const COACH_SUBCOMMANDS: ReadonlyArray<Omit<CoachCompletionItem, "value">> = [
  { label: "help", description: "Show the full Skill Coach guide" },
  { label: "create", description: "Start guided creation of a brand-new skill", hint: "<description>" },
  { label: "status", description: "List grant requests awaiting approval" },
  { label: "metrics", description: "Show a rolling disposition metrics report", hint: "[days] [--report]" },
  { label: "review", description: "Review gathered evidence by topic" },
  { label: "propose", description: "Draft a non-actionable proposal", hint: "<group-id> shape=<procedure|fact> scope=<task|governance>" },
  { label: "evaluations", description: "List recorded proposal evaluations", hint: "[proposal-id]" },
  { label: "canaries", description: "List publication monitoring windows", hint: "[open|passed|regression_pending]" },
  { label: "audit-skills", description: "Audit every skill loaded in this session" },
  { label: "act", description: "Open a guided draft workflow for one audit finding", hint: "<finding-id> <update|merge|retire|investigate>" },
  { label: "approve", description: "Approve one exact pending change", hint: "<request-id>" },
  { label: "reject", description: "Reject one pending change", hint: "<request-id> [reason...]" },
];

/** Builds OMP command-picker suggestions while the subcommand itself is being typed. */
export function completeCoachSubcommand(argumentPrefix: string): CoachCompletionItem[] | null {
  if (argumentPrefix.includes(" ")) return null;
  const lower = argumentPrefix.trim().toLowerCase();
  const matches = COACH_SUBCOMMANDS.filter((item) => item.label.startsWith(lower)).map((item) => ({
    ...item,
    value: `${item.label} `,
  }));
  return matches.length > 0 ? matches : null;
}


/** Valid `/coach act` action tokens — a proper subset of skill-audit.ts's `SkillAuditRecommendation` (excludes "keep", which needs no action). */
export type CoachActAction = "update" | "merge" | "retire" | "investigate";

const COACH_ACT_ACTIONS: readonly CoachActAction[] = ["update", "merge", "retire", "investigate"];

export type CoachCommand =
  | { kind: "status" }
  | { kind: "approve"; requestId: string }
  | { kind: "reject"; requestId: string; reason?: string }
  | { kind: "help" }
  | { kind: "audit-skills" }
  | { kind: "create"; description: string }
  | { kind: "act"; findingId: string; action: CoachActAction }
  | { kind: "unknown"; raw: string }
  | { kind: "error"; message: string };

/**
 * Parses `/coach <help|status|review|propose|evaluations|canaries|
 * audit-skills|approve|reject> ...` argument text. Approval and rejection
 * always require an explicit request id supplied by an interactive human
 * command invocation — there is no code path here that can synthesize a
 * request id or grant approval on its own. `audit-skills` never carries
 * arguments or state of its own: it is always the same read-only request.
 */
export function parseCoachCommand(rawArgs: string): CoachCommand {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) return { kind: "help" };

  const [sub, ...rest] = trimmed.split(/\s+/);

  if (sub === "help") return { kind: "help" };

  if (sub === "audit-skills") return { kind: "audit-skills" };

  if (sub === "status") return { kind: "status" };

  if (sub === "approve") {
    const requestId = rest[0];
    if (!requestId) return { kind: "error", message: "usage: /coach approve <request-id>" };
    return { kind: "approve", requestId };
  }

  if (sub === "reject") {
    const requestId = rest[0];
    if (!requestId) return { kind: "error", message: "usage: /coach reject <request-id> [reason...]" };
    const reason = rest.slice(1).join(" ").trim();
    return { kind: "reject", requestId, reason: reason.length > 0 ? reason : undefined };
  }

  if (sub === "create") {
    return { kind: "create", description: rest.join(" ").trim() };
  }

  if (sub === "act") {
    const findingId = rest[0];
    const actionToken = rest[1];
    const isValidAction = (value: string | undefined): value is CoachActAction =>
      value !== undefined && (COACH_ACT_ACTIONS as readonly string[]).includes(value);
    if (!findingId || !isValidAction(actionToken)) {
      const usage = "usage: /coach act <finding-id> <update|merge|retire|investigate>";
      const suffix = findingId && actionToken ? ` — unknown action "${actionToken}"` : "";
      return { kind: "error", message: `${usage}${suffix}` };
    }
    return { kind: "act", findingId, action: actionToken };
  }

  return { kind: "unknown", raw: sub };
}

/**
 * Display-only projection of a grant request. Deliberately excludes
 * `contentHash`'s source payload and any scan findings' matched text —
 * only identifiers and metadata are ever included.
 */
export interface RequestSummary {
  id: string;
  status: string;
  toolName: string;
  operation: string;
  targetPaths: string[];
  createdAt: string;
  expiresAt: string;
}

export function formatStatusReport(summaries: RequestSummary[]): string {
  if (summaries.length === 0) return "Skill Coach: no pending grant requests.";
  return summaries
    .map(
      (s) =>
        `[${s.status}] ${s.id} — ${s.toolName}:${s.operation} → ${s.targetPaths.join(", ")} (expires ${s.expiresAt})`,
    )
    .join("\n");
}

/** Pure formatting for `/coach create <description>` guided kickoff — no deps, never mutates. */
export function formatCoachCreateGuide(description: string): string {
  const trimmedDescription = description.trim();
  return [
    trimmedDescription.length > 0
      ? `Skill Coach: guided creation requested for: "${trimmedDescription}"`
      : "Skill Coach: guided creation requested, but no description was given yet.",
    "",
    "Guide the user through creating a brand-new skill candidate:",
    "1. If the trigger (when this skill should fire), expected output/artifact, edge cases, or dependencies are unclear, ask for them before building anything — never guess.",
    "2. Build the complete candidate (SKILL.md plus justified references/scripts/tests) only in an isolated scratch/candidate location, never inside a live skill directory.",
    "3. Run paired baseline-versus-candidate evaluation with at least one realistic positive case, one difficult near-miss case, and boundary cases. Record transcript refs, concrete pass/fail evidence, timing/token observations when available, and the plain-language behavior change.",
    "4. Explain exactly why the evaluation recommends promote, revise, or reject; write the candidate, outputs, comparison, and evidence to an ephemeral report and open it with Plannotator in the background.",
    "5. Wait for explicit user approval. Publishing remains a separate exact-hash protected action; this command never publishes or edits a live skill by itself.",
    "This command never creates, edits, merges, retires, or publishes a live skill by itself.",
  ].join("\n");
}

/** Pure guided-lifecycle text shown instead of a bare usage error when `/coach propose` is given no, or unparseable, arguments. */
export const COACH_PROPOSE_GUIDE_TEXT = [
  "Skill Coach: /coach propose needs a specific evidence group id, and none was given (or the arguments could not be parsed).",
  "You do not need to already know a group id to use this:",
  "  1. Run /coach review to see every evidence group gathered so far, in plain language, along with what's still missing.",
  "  2. Pick the group that matches what you want to change.",
  '  3. Run /coach propose <group-id> shape=<procedure|fact> scope=<task|governance>, or — for an actionable draft with real usefulness/risk — let the agent call its coach_propose tool for that group instead.',
  "This never creates or changes anything by itself.",
].join("\n");

export const COACH_COMMAND_HELP = [
  "SKILL COACH",
  "Turns a real problem you hit while using a skill into a safe, reviewed",
  "improvement to that skill. Nothing below can create, change, merge, or",
  "retire a skill by itself — every change still needs your approval.",
  "",
  "COMMANDS",
  "  /coach help  (same as bare /coach)",
  "    Open interactive guidance that explains this lifecycle for what you",
  "    actually want to do right now, instead of just dumping this text.",
  "",
  "  /coach create <description>",
  "    Build and evaluate a brand-new skill in isolated scratch space. Asks",
  "    for missing trigger/output details, runs paired positive/near-miss/",
  "    boundary cases, explains the recommendation, and opens the comparison",
  "    in Plannotator. Never publishes anything by itself.",
  "",
  "  /coach status",
  "    List grant requests waiting for your approval.",
  "",
  "  /coach metrics [days] [--report]",
  "    Read-only rolling-window report: how many changes were created,",
  "    approved, rejected, expired, or consumed (split success/failure) in",
  "    the last N days (default 7), plus a median approval/rejection time",
  "    and how many allow decisions matched only placeholder-shaped values.",
  "    Plain output by default; --report opens it in Plannotator instead.",
  "",
  "  /coach review",
  "    Open interactive guidance for gathered evidence and missing inputs.",
  "    The guided turn writes an ephemeral report and opens it in Plannotator",
  "    (a background review tool) before explaining it to you.",
  "",
  "  /coach propose <group-id> shape=<procedure|fact> scope=<task|governance>",
  "    Draft a proposed change from one evidence group. Saves a draft only.",
  "    Note: typed by you directly, this can only reach a non-actionable",
  "    result and is refused, not silently accepted — an actionable draft",
  "    needs the agent's coach_propose call to supply usefulness/risk.",
  "    Run with no arguments, or an unrecognized argument, for guided help",
  "    finding an evidence group id — you never need to already know one.",
  "",
  "  /coach evaluations [proposal-id]",
  "    Open interactive guidance for recorded test results.",
  "",
  "  /coach canaries [open|passed|regression_pending]",
  "    Open interactive guidance for publication monitoring windows.",
  "",
  "  /coach audit-skills",
  "    Read-only. Audits every skill loaded in this session in-process, then",
  "    opens interactive guidance to triage its heuristic signals (trigger",
  "    clarity, overlap, staleness, unsafe/portability issues, verification",
  "    assets). Every finding is a lead to confirm, never proof of quality.",
  "    Each finding gets a stable id; the guided turn writes an ephemeral",
  "    report and opens it in Plannotator (a background review tool) before",
  "    explaining findings to you.",
  "",
  "  /coach act <finding-id> <update|merge|retire|investigate>",
  "    Re-runs the audit, resolves one stable finding, and opens a guided",
  "    draft workflow. The action must match the evidence-backed recommendation",
  "    unless you choose investigate. Never edits, merges, retires, or publishes anything by itself.",
  "",
  "  /coach approve <request-id>",
  "    Let one exact reviewed pending change go through, once.",
  "",
  "  /coach reject <request-id> [reason...]",
  "    Reject one pending grant request; reason is optional and logged.",
  "",
  "AGENT TOOLS",
  "(the agent calls these itself; you don't type them)",
  "  coach_observe   — records one problem noticed while using a skill.",
  "  coach_propose   — drafts a change with the usefulness/risk inputs an",
  "                    actionable draft requires. Saves a draft only.",
  "  coach_evaluate  — records a baseline-vs-candidate result the agent",
  "                    already produced (it doesn't test anything itself).",
  "  coach_canary    — records one real use of a change during its early",
  "                    monitoring window; drafts a follow-up on regression.",
  "",
  "HOW A CHANGE MOVES FROM PROBLEM TO PUBLISHED",
  "  1. Describe the problem — what happened, what you expected instead.",
  "     (Or start with /coach create if there's no existing skill yet.)",
  "  2. Agent calls coach_observe. Changes nothing yet.",
  "  3. /coach review — see evidence by topic and what's still missing.",
  "  4. Agent calls coach_propose to draft a change. Draft only.",
  "  5. Agent tests the draft, then calls coach_evaluate to record the",
  "     result; check it with /coach evaluations.",
  "  6. You review the draft, evidence, and evaluation.",
  "  7. A pending request is created only when the exact protected change",
  "     is actually attempted (a manage_skill/write/edit call touching a",
  "     guarded path). /coach approve <request-id> lets that one attempt",
  "     through — nothing approves itself.",
  "  8. /coach canaries tracks early real-world use and flags a regression",
  "     automatically.",
  "",
  "/coach audit-skills is a separate read-only entry point: no prior",
  "observation needed, runs immediately, never changes anything. /coach act",
  "starts a guided draft for one of its findings; it still never mutates.",
].join("\n");
